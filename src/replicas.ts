/**
 * Read replicas (work-pg-analyser#53). Two sources, both optional:
 *
 *   - the PRIMARY's own view: pg_stat_replication, one row per walsender. State,
 *     LSNs, lag columns and reply_time are NULL unless the role is a superuser
 *     or a member of pg_read_all_stats (pg_monitor includes it); pg_read_all_data
 *     is not enough (checked on PostgreSQL 17.11). The PAT read-only tier gets
 *     whatever its role is allowed; hidden rows are counted and noted, never read
 *     as "no replica".
 *   - the REPLICA itself, over repeatable --replica-db-url connstrings: recovery
 *     state sampled twice a few seconds apart, pg_stat_database_conflicts,
 *     temp-file counters and the settings that differ between a primary and its
 *     standby. The connstring is never stored: the snapshot carries an ordinal
 *     label and the host.
 *
 * The finding builders are pure over the Analysis. Each reports a signal and
 * asserts a cause only where the data discriminates between causes: a stall is
 * judged from the received vs replayed LSN, never from the age of the last
 * replayed commit (that age grows on an idle primary, where nothing is wrong).
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Analysis, ReplicaSnapshot, SqlRow } from "./schemas.ts";
import { DirectSqlRunner, type SqlRunner } from "./sqlrunner.ts";

// ---------------------------------------------------------------------------
// SQL (all read-only SELECTs)
// ---------------------------------------------------------------------------

/**
 * Standbys as the primary sees them. `cur` is the WAL position the lag is
 * measured against: pg_current_wal_lsn() raises on a standby, so a cascading
 * standby uses its receive position instead. The three stage gaps add up to
 * behind_bytes: unsent (sender side), unflushed (sent, not yet flushed by the
 * standby) and unreplayed (flushed, not yet replayed). sent_lsn is the
 * primary's own; flush_lsn and replay_lsn are what the standby last reported,
 * so unreplayed is the standby's backlog at its last reply. slot_type separates
 * logical subscribers; state 'backup' is a pg_basebackup connection.
 */
export const REPLICATION_STANDBYS_SQL = /* sql */ `
  with cur as (
    select case when pg_is_in_recovery() then pg_last_wal_receive_lsn() else pg_current_wal_lsn() end as lsn
  )
  select
    r.application_name,
    r.state,
    r.sync_state,
    s.slot_type,
    extract(epoch from r.write_lag)::float8 as write_lag_s,
    extract(epoch from r.flush_lag)::float8 as flush_lag_s,
    extract(epoch from r.replay_lag)::float8 as replay_lag_s,
    pg_wal_lsn_diff(cur.lsn, r.replay_lsn)::float8 as behind_bytes,
    pg_wal_lsn_diff(cur.lsn, r.sent_lsn)::float8 as unsent_bytes,
    pg_wal_lsn_diff(r.sent_lsn, r.flush_lsn)::float8 as unflushed_bytes,
    pg_wal_lsn_diff(r.flush_lsn, r.replay_lsn)::float8 as unreplayed_bytes,
    extract(epoch from now() - r.reply_time)::float8 as reply_age_s,
    extract(epoch from now() - r.backend_start)::float8 as connected_s
  from pg_stat_replication r
  cross join cur
  left join pg_replication_slots s on s.active_pid = r.pid
  order by coalesce(pg_wal_lsn_diff(cur.lsn, r.replay_lsn), 0) desc, r.application_name`;

/** First probe: is this server a standby at all? A primary is skipped. */
export const REPLICA_RECOVERY_SQL = "select pg_is_in_recovery() as in_recovery";

/**
 * One recovery sample. pg_is_wal_replay_paused() raises on a primary, hence the
 * CASE (the first probe already skipped primaries). startup_wait is the replay
 * process's wait event (RecoveryWalStream = waiting for WAL, RecoveryPause,
 * RecoveryConflictSnapshot, RecoveryApplyDelay); pg_stat_activity hides it from
 * roles without pg_read_all_stats, which leaves it NULL.
 */
export const REPLICA_PROBE_SQL = /* sql */ `
  select
    pg_is_in_recovery() as in_recovery,
    current_setting('server_version') as server_version,
    case when pg_is_in_recovery() then pg_is_wal_replay_paused() end as paused,
    pg_last_wal_receive_lsn()::text as receive_lsn,
    pg_last_wal_replay_lsn()::text as replay_lsn,
    extract(epoch from now() - pg_last_xact_replay_timestamp())::float8 as replay_ts_age_s,
    (select wait_event_type || ':' || wait_event from pg_stat_activity where backend_type = 'startup' limit 1) as startup_wait`;

/**
 * Cancelled-query counters of the connected database, with the temp-file
 * counters and the window both share (pg_stat_database.stats_reset). confl_active_logicalslot
 * exists from PostgreSQL 16, so it is read through to_jsonb.
 */
export const REPLICA_CONFLICTS_SQL = /* sql */ `
  select
    c.datname,
    c.confl_tablespace::float8 as tablespace,
    c.confl_lock::float8 as lock,
    c.confl_snapshot::float8 as snapshot,
    c.confl_bufferpin::float8 as bufferpin,
    c.confl_deadlock::float8 as deadlock,
    coalesce((to_jsonb(c) ->> 'confl_active_logicalslot')::float8, 0) as active_logicalslot,
    d.temp_files::float8 as temp_files,
    d.temp_bytes::float8 as temp_bytes,
    d.stats_reset::text as stats_reset,
    extract(epoch from now() - d.stats_reset)::float8 / 86400 as window_days
  from pg_stat_database_conflicts c
  join pg_stat_database d on d.datid = c.datid
  where c.datname = current_database()`;

/**
 * Settings read on the primary AND on every replica. The five max_* ones are
 * the hot-standby sizing parameters of the PostgreSQL docs (Administrator's
 * Overview); the planner and memory ones are what a replica left on defaults
 * gets wrong; the delays and feedback explain conflicts and lag;
 * recovery_min_apply_delay marks a deliberately delayed replica.
 */
export const REPLICA_GUCS_SQL = /* sql */ `
  select name, setting, unit, source, boot_val, pending_restart
  from pg_settings
  where name in (
    'hot_standby_feedback', 'max_standby_streaming_delay', 'max_standby_archive_delay',
    'recovery_min_apply_delay', 'effective_cache_size', 'work_mem', 'random_page_cost',
    'shared_buffers', 'maintenance_work_mem', 'max_connections', 'max_worker_processes',
    'max_wal_senders', 'max_locks_per_transaction', 'max_prepared_transactions'
  )
  order by name`;

// ---------------------------------------------------------------------------
// formatting + parsing helpers
// ---------------------------------------------------------------------------

const num = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (v == null || v === "" ? null : String(v));

const fmtInt = (n: number): string => Math.round(n).toLocaleString("en-US");

function fmtBytes(b: number): string {
  if (b < 1024) return `${Math.round(b)} B`;
  const u = ["KiB", "MiB", "GiB", "TiB"];
  let v = b / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${u[i]}`;
}

/** Seconds as the evidence reads them: 4.4 s, 34.5 s, 1m01s, 2h05m. */
function fmtLag(s: number): string {
  if (s < 1) return `${Math.round(s * 1000)} ms`;
  if (s < 10) return `${s.toFixed(1)} s`;
  if (s < 60) return `${s.toFixed(1)} s`;
  if (s < 3600) {
    const m = Math.floor(s / 60);
    return `${m}m${String(Math.round(s - m * 60)).padStart(2, "0")}s`;
  }
  const h = Math.floor(s / 3600);
  return `${h}h${String(Math.round((s - h * 3600) / 60)).padStart(2, "0")}m`;
}

/** A millisecond GUC value: 30000 -> "30 s", -1 -> "-1". */
function fmtDelayMs(ms: number): string {
  if (ms < 0) return String(ms);
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${ms / 1000} s`;
  if (ms < 3_600_000) return `${ms / 60_000}min`;
  return `${ms / 3_600_000}h`;
}

/** "X/Y" hex LSN -> bytes as a bigint; null for anything else. */
export function lsnBytes(lsn: string | null | undefined): bigint | null {
  if (!lsn) return null;
  const m = /^([0-9A-Fa-f]+)\/([0-9A-Fa-f]+)$/.exec(lsn);
  if (!m) return null;
  return (BigInt(`0x${m[1]}`) << 32n) + BigInt(`0x${m[2]}`);
}

// Same unit table as findings.ts gucBytes (not imported: findings.ts imports this module).
const MEM_UNIT_BYTES: Record<string, number> = {
  B: 1,
  kB: 1024,
  MB: 1024 * 1024,
  GB: 1024 * 1024 * 1024,
  "8kB": 8 * 1024,
  "16kB": 16 * 1024,
  "32kB": 32 * 1024,
};

type Guc = { setting: string; unit: string | null; source: string | null };

/** Comparable number: bytes for memory units, the plain number otherwise. */
function gucNumber(g: Guc): number | null {
  const v = num(g.setting);
  if (v == null) return null;
  const mult = g.unit ? MEM_UNIT_BYTES[g.unit] : undefined;
  return mult != null ? v * mult : v;
}

function fmtGuc(g: Guc): string {
  const n = gucNumber(g);
  const val =
    g.unit && MEM_UNIT_BYTES[g.unit] != null && n != null
      ? fmtBytes(n)
      : `${g.setting}${g.unit ?? ""}`;
  return g.source ? `${val} (${g.source})` : val;
}

const primaryGuc = (a: Analysis, name: string): Guc | null => {
  const r = (a.sql.replicaGucs ?? []).find((x) => String(x.name) === name);
  return r ? { setting: String(r.setting), unit: str(r.unit), source: str(r.source) } : null;
};

const replicaGuc = (s: ReplicaSnapshot, name: string): Guc | null => {
  const r = s.settings.find((x) => x.name === name);
  return r ? { setting: r.setting, unit: r.unit, source: r.source } : null;
};

/** Replicas that were reached and are in recovery: the only ones judged. */
const standbys = (a: Analysis): ReplicaSnapshot[] =>
  (a.replicas ?? []).filter((s) => s.inRecovery === true);

const HOT_STANDBY_PARAMS = [
  "max_connections",
  "max_worker_processes",
  "max_wal_senders",
  "max_locks_per_transaction",
  "max_prepared_transactions",
] as const;

/** The planner and memory settings a standby needs the primary's values for. */
const DIVERGE_GUCS = [
  "effective_cache_size",
  "work_mem",
  "random_page_cost",
  "shared_buffers",
] as const;

type Lower = { name: string; replica: string; primary: string };

/** Hot-standby sizing parameters where the replica is below the primary. */
function lowerParams(a: Analysis, s: ReplicaSnapshot): Lower[] {
  const out: Lower[] = [];
  for (const name of HOT_STANDBY_PARAMS) {
    const p = primaryGuc(a, name);
    const r = replicaGuc(s, name);
    if (!p || !r) continue;
    const pn = gucNumber(p);
    const rn = gucNumber(r);
    if (pn != null && rn != null && rn < pn)
      out.push({ name, replica: r.setting, primary: p.setting });
  }
  return out;
}

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

// ---------------------------------------------------------------------------
// primary side: replica_replay_lag
// ---------------------------------------------------------------------------

type Standby = {
  name: string;
  state: string;
  sync: string;
  lagS: number | null;
  writeS: number | null;
  flushS: number | null;
  behind: number | null;
  unsent: number | null;
  unflushed: number | null;
  unreplayed: number | null;
  replyAge: number | null;
  connected: number | null;
  grade: "med" | "low" | null;
};

/** Standby rows whose details are visible; backups and logical subscribers are not standbys. */
function readStandbys(rows: SqlRow[]): Standby[] {
  const out: Standby[] = [];
  for (const r of rows) {
    const state = str(r.state);
    if (state == null || state === "backup" || r.slot_type === "logical") continue;
    const s: Standby = {
      name: str(r.application_name) ?? "(unnamed)",
      state,
      sync: str(r.sync_state) ?? "?",
      lagS: num(r.replay_lag_s),
      writeS: num(r.write_lag_s),
      flushS: num(r.flush_lag_s),
      behind: num(r.behind_bytes),
      unsent: num(r.unsent_bytes),
      unflushed: num(r.unflushed_bytes),
      unreplayed: num(r.unreplayed_bytes),
      replyAge: num(r.reply_age_s),
      connected: num(r.connected_s),
      grade: null,
    };
    s.grade = gradeStandby(s);
    out.push(s);
  }
  return out;
}

/** Time grade and byte grade are independent: a stuck standby keeps its last lag sample, an idle one reverts it to NULL. */
function gradeStandby(s: Standby): "med" | "low" | null {
  let g: "med" | "low" | null = null;
  if (s.lagS != null) {
    if (s.lagS >= THRESHOLDS.replicaLagMedSeconds) g = "med";
    else if (s.lagS >= THRESHOLDS.replicaLagLowSeconds) g = "low";
  }
  if (s.behind != null) {
    if (s.behind >= THRESHOLDS.replicaLagMedBytes) g = "med";
    else if (s.behind >= THRESHOLDS.replicaLagLowBytes && g == null) g = "low";
  }
  return g;
}

/** One note when pg_stat_replication lists walsenders this role cannot read; null otherwise. */
export function hiddenStandbyNote(rows: SqlRow[]): string | null {
  const hidden = rows.filter((r) => r.state == null).length;
  if (hidden === 0) return null;
  return `pg_stat_replication lists ${hidden} replication connection${hidden === 1 ? "" : "s"} whose state, LSNs and lag are NULL for this role (they need a superuser or membership of pg_read_all_stats, which pg_monitor includes), so standby lag was not assessed`;
}

function stageText(s: Standby): string {
  const parts = [
    ["unsent", s.unsent, "not yet sent by the primary"],
    ["unflushed", s.unflushed, "sent but not yet flushed by the standby"],
    ["unreplayed", s.unreplayed, "flushed on the standby but not replayed"],
  ] as const;
  const known = parts.filter((p) => p[1] != null);
  if (known.length === 0 || !s.behind || s.behind <= 0) return "";
  const split = known.map((p) => `${fmtBytes(p[1] ?? 0)} ${p[2]}`).join(", ");
  const top = [...known].sort((x, y) => (y[1] ?? 0) - (x[1] ?? 0))[0];
  const share = top && top[1] != null ? top[1] / s.behind : 0;
  const lead =
    top && share >= 0.5
      ? top[0] === "unreplayed"
        ? " Most of it is WAL the standby has flushed but not replayed, so the delay is on the standby's replay side (a conflict wait, a pause, recovery_min_apply_delay, standby I/O or CPU), not in sending."
        : top[0] === "unsent"
          ? " Most of it is WAL the primary has not sent, so the delay is on the sending side (sender throughput or the network)."
          : " Most of it is WAL sent but not yet flushed by the standby (its disk or the network)."
      : "";
  return ` (${split}).${lead}`;
}

function standbyLine(s: Standby): string {
  const lag =
    s.lagS != null
      ? `replay_lag ${fmtLag(s.lagS)}${s.writeS != null && s.flushS != null ? ` (write ${fmtLag(s.writeS)}, flush ${fmtLag(s.flushS)})` : ""}`
      : "replay_lag is NULL (the lag columns revert to NULL on a fully replayed idle system)";
  const behind =
    s.behind != null
      ? `${fmtBytes(Math.max(s.behind, 0))} behind the primary's current WAL position`
      : "bytes behind not readable";
  const tail = [
    s.replyAge != null ? `last reply ${fmtLag(s.replyAge)} ago` : null,
    s.connected != null ? `connected ${fmtLag(s.connected)} ago` : null,
  ]
    .filter(Boolean)
    .join(", ");
  return `${s.name} (${s.state}, ${s.sync}): ${lag}; ${behind}${stageText(s) || "."}${tail ? ` ${tail}.` : ""}`;
}

/** Replicas that set recovery_min_apply_delay: replay is held back on purpose. */
function delayedReplicas(a: Analysis): string[] {
  const out: string[] = [];
  for (const s of standbys(a)) {
    const g = replicaGuc(s, "recovery_min_apply_delay");
    const ms = g ? num(g.setting) : null;
    if (ms != null && ms > 0)
      out.push(`${s.label} sets recovery_min_apply_delay = ${fmtDelayMs(ms)}`);
  }
  return out;
}

export function replicaLagFinding(a: Analysis): Finding | null {
  const rows = a.sql.replicationStandbys ?? [];
  const lagging = readStandbys(rows)
    .filter((s) => s.grade != null)
    .sort(
      (p, q) =>
        (q.grade === "med" ? 1 : 0) - (p.grade === "med" ? 1 : 0) ||
        (q.lagS ?? -1) - (p.lagS ?? -1) ||
        (q.behind ?? -1) - (p.behind ?? -1),
    );
  const worst = lagging[0];
  if (!worst) return null;
  const severity = lagging.some((s) => s.grade === "med") ? "med" : "low";
  const wParts = [
    worst.lagS != null ? `replay lag ${fmtLag(worst.lagS)}` : null,
    worst.behind != null && worst.behind > 0 ? `${fmtBytes(worst.behind)} behind` : null,
  ]
    .filter(Boolean)
    .join(", ");
  const n = lagging.length;
  const delayed = delayedReplicas(a);
  const evidence = [
    lagging.slice(0, 5).map(standbyLine).join(" "),
    n > 5 ? `${n - 5} more standby(s) over the line.` : null,
    "This is one sample at collection time. The standby reports its positions at most every wal_receiver_status_interval (10 s by default), so the byte gap can include up to that much in-flight WAL, and replay_lag is the measured delay before recent WAL became visible on an asynchronous standby; a standby whose replay is stuck keeps its last lag sample until new WAL arrives.",
    delayed.length
      ? `${delayed.join("; ")}, which holds replay back by design: that lag is not a fault.`
      : null,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    severity,
    category: "Performance",
    title: `${n} ${plural(n, "standby is", "standbys are")} behind on replay (worst: ${worst.name}, ${wParts})`,
    anchor: "#replicas",
    evidence,
    ...meta("replica_replay_lag"),
  };
}

// ---------------------------------------------------------------------------
// replica side
// ---------------------------------------------------------------------------

const CONFLICT_TYPES = [
  [
    "snapshot",
    "snapshot",
    "old snapshots: WAL replay had to remove row versions the query could still see",
  ],
  ["lock", "lock", "locks: replay of an Access Exclusive lock taken on the primary (LOCK, DDL)"],
  ["bufferpin", "bufferpin", "pinned buffers"],
  ["deadlock", "deadlock", "deadlocks with replay"],
  ["tablespace", "tablespace", "a tablespace dropped on the primary"],
  ["activeLogicalslot", "active_logicalslot", "logical slots invalidated on the standby"],
] as const;

export function replicaConflictsFinding(a: Analysis): Finding | null {
  const hits: { s: ReplicaSnapshot; total: number; perDay: number | null; med: boolean }[] = [];
  for (const s of standbys(a)) {
    const c = s.conflicts;
    if (!c) continue;
    const total =
      c.tablespace + c.lock + c.snapshot + c.bufferpin + c.deadlock + c.activeLogicalslot;
    if (total <= 0) continue;
    const win = s.stats?.windowDays ?? null;
    // A rate is read only from a window of at least a day: one cancel in the
    // first hour after a reset would otherwise read as "24 a day".
    const perDay =
      win != null && win >= THRESHOLDS.replicaConflictMinWindowDays ? total / win : null;
    const med = perDay != null && perDay >= THRESHOLDS.replicaConflictMedPerDay;
    hits.push({ s, total, perDay, med });
  }
  if (hits.length === 0) return null;
  const total = hits.reduce((n, h) => n + h.total, 0);
  const lines = hits.map(({ s, total: t, perDay }) => {
    const c = s.conflicts as NonNullable<ReplicaSnapshot["conflicts"]>;
    const counts = CONFLICT_TYPES.map(([k, label]) => [label, c[k]] as const)
      .filter(([, v]) => v > 0)
      .sort((x, y) => y[1] - x[1])
      .map(([label, v]) => `${label} ${fmtInt(v)}`)
      .join(", ");
    const win = s.stats?.windowDays ?? null;
    const window =
      win == null
        ? "the stats window is unknown (pg_stat_database.stats_reset is NULL), so no rate is claimed"
        : win < THRESHOLDS.replicaConflictMinWindowDays
          ? `over ${fmtLag(win * 86400)} since stats_reset, a window under a day, so no rate is claimed`
          : `over ${win.toFixed(1)} days since stats_reset${perDay != null ? `, ${perDay.toFixed(1)} a day` : ""}`;
    const fb = replicaGuc(s, "hot_standby_feedback");
    const sd = replicaGuc(s, "max_standby_streaming_delay");
    const ad = replicaGuc(s, "max_standby_archive_delay");
    const knobs = [
      fb ? `hot_standby_feedback is ${fb.setting}` : null,
      sd && num(sd.setting) != null
        ? `max_standby_streaming_delay ${fmtDelayMs(Number(sd.setting))}`
        : null,
      ad && num(ad.setting) != null
        ? `max_standby_archive_delay ${fmtDelayMs(Number(ad.setting))}`
        : null,
    ]
      .filter(Boolean)
      .join(", ");
    return `${s.label}: ${fmtInt(t)} ${plural(t, "query", "queries")} cancelled in the connected database (${counts}), ${window}${knobs ? `; ${knobs} on this replica` : ""}.`;
  });
  const types = new Set(
    hits.flatMap(({ s }) =>
      CONFLICT_TYPES.filter(
        ([k]) => (s.conflicts as NonNullable<ReplicaSnapshot["conflicts"]>)[k] > 0,
      ).map(([, label, why]) => `${label} = ${why}`),
    ),
  );
  const feedbackOn = hits.some(({ s }) => replicaGuc(s, "hot_standby_feedback")?.setting === "on");
  const feedbackOff = hits.some(
    ({ s }) => replicaGuc(s, "hot_standby_feedback")?.setting === "off",
  );
  const snapshotSeen = hits.some(({ s }) => (s.conflicts?.snapshot ?? 0) > 0);
  const advice = snapshotSeen
    ? feedbackOn
      ? "hot_standby_feedback is on, so PostgreSQL's remedy for cleanup conflicts is already on: snapshot cancels with it on point at the feedback connection dropping between reconnects, or at counters that predate the setting; check backend_xmin in pg_stat_replication on the primary."
      : `${feedbackOff ? "hot_standby_feedback is off: " : "hot_standby_feedback was not read: "}PostgreSQL's first remedy for cleanup conflicts is turning it on, which prevents VACUUM from removing rows a standby query can still see, at the cost of delayed dead-row cleanup on the primary; the alternative is a larger max_standby_streaming_delay, which delays replay instead.`
    : null;
  const evidence = [
    lines.join(" "),
    `Types: ${[...types].join("; ")}.`,
    advice,
    "Counters are cumulative for the connected database since the stats reset and are the replica's own (they are not replicated).",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    severity: hits.some((h) => h.med) ? "med" : "low",
    category: "Performance",
    title: `${fmtInt(total)} ${plural(total, "query", "queries")} cancelled by conflict with recovery on ${hits.length === 1 ? (hits[0] as { s: ReplicaSnapshot }).s.label : `${hits.length} replicas`}`,
    anchor: "#replicas",
    evidence,
    ...meta("replica_recovery_conflicts"),
  };
}

export function replicaStalledFinding(a: Analysis): Finding | null {
  type Hit = {
    s: ReplicaSnapshot;
    kind: "paused" | "paused_idle" | "stuck";
    backlog: bigint;
    r1: bigint;
    c1: bigint;
  };
  const hits: Hit[] = [];
  for (const s of standbys(a)) {
    if (s.samples.length < 2) continue;
    const first = s.samples[0];
    const last = s.samples[s.samples.length - 1];
    const r0 = lsnBytes(first?.replayLsn);
    const r1 = lsnBytes(last?.replayLsn);
    const c1 = lsnBytes(last?.receiveLsn);
    if (r1 == null || c1 == null) continue;
    const backlog = c1 > r1 ? c1 - r1 : 0n;
    const advanced = r0 != null ? r1 - r0 : null;
    if (s.paused === true) {
      hits.push({ s, kind: backlog > 0n ? "paused" : "paused_idle", backlog, r1, c1 });
    } else if (
      backlog >= BigInt(THRESHOLDS.replicaStallMinBacklogBytes) &&
      advanced != null &&
      advanced === 0n
    ) {
      hits.push({ s, kind: "stuck", backlog, r1, c1 });
    }
  }
  const worst = hits.find((h) => h.kind !== "paused_idle") ?? hits[0];
  if (!worst) return null;
  const gapS = (h: Hit): string => {
    const s = h.s.sampleGapMs / 1000;
    return Number.isInteger(s) ? `${s} s` : `${s.toFixed(1)} s`;
  };
  const lines = hits.map((h) => {
    const s = h.s;
    const bytes = fmtBytes(Number(h.backlog));
    const lsns = `receive LSN ${s.samples[s.samples.length - 1]?.receiveLsn}, replay LSN ${s.samples[s.samples.length - 1]?.replayLsn}`;
    const wait = s.startupWait ? ` The startup process wait event is ${s.startupWait}.` : "";
    const lower = lowerParams(a, s);
    const lowerTxt = lower.length
      ? ` ${lower.map((l) => `${l.name} is ${l.replica} here against ${l.primary} on the primary`).join("; ")}: a hot standby pauses recovery for exactly that reason (PostgreSQL hot standby docs), though a manual pause looks the same from SQL.`
      : "";
    if (h.kind === "paused") {
      return `${s.label}: pg_is_wal_replay_paused() is true and ${bytes} received but not replayed (${lsns}); the replay LSN did not move over ${gapS(h)}.${wait}${lowerTxt} While paused no further changes are applied and the replica serves one frozen snapshot; pg_wal_replay_resume() lifts a pause.`;
    }
    if (h.kind === "paused_idle") {
      return `${s.label}: pg_is_wal_replay_paused() is true; nothing is waiting to be replayed right now (${lsns}), but WAL written on the primary from now on will not be applied until replay is resumed.${wait}${lowerTxt}`;
    }
    const sd = replicaGuc(s, "max_standby_streaming_delay");
    const conflictWait = s.startupWait?.includes("RecoveryConflict")
      ? " That wait event is a recovery conflict resolution: a standby query is holding replay back."
      : "";
    const delayTxt =
      sd && num(sd.setting) != null
        ? ` Replay can wait on a conflicting standby query; max_standby_streaming_delay is ${fmtDelayMs(Number(sd.setting))} here${Number(sd.setting) < 0 ? ", which means without limit" : ""}.`
        : " Replay can wait on a conflicting standby query until max_standby_streaming_delay passes.";
    return `${s.label} is not paused, yet ${bytes} received but not replayed (${lsns}) and the replay LSN did not move over ${gapS(h)}.${wait}${conflictWait}${delayTxt}${lowerTxt}`;
  });
  const n = hits.length;
  const title =
    worst.kind === "paused"
      ? `replay is paused on ${n === 1 ? worst.s.label : `${n} replicas`} with ${fmtBytes(Number(worst.backlog))} of received WAL not replayed`
      : worst.kind === "paused_idle"
        ? `replay is paused on ${n === 1 ? worst.s.label : `${n} replicas`} (nothing waiting yet)`
        : `replay did not advance on ${n === 1 ? worst.s.label : `${n} replicas`} over ${gapS(worst)} with ${fmtBytes(Number(worst.backlog))} of received WAL waiting`;
  const evidence = [
    lines.join(" "),
    "Judged from the received and replayed LSNs sampled twice, not from the age of the last replayed commit: that age keeps growing on an idle primary, where nothing is wrong. The primary still lists the standby as streaming, and its replay_lag can sit at a stale low value until new WAL arrives.",
  ].join(" ");
  return {
    severity: hits.some((h) => h.kind !== "paused_idle") ? "med" : "low",
    category: "Performance",
    title,
    anchor: "#replicas",
    evidence,
    ...meta("replica_replay_stalled"),
  };
}

export function replicaSettingsFinding(a: Analysis): Finding | null {
  type Diff = { name: string; p: Guc; r: Guc; atDefault: boolean };
  const per: { s: ReplicaSnapshot; diffs: Diff[]; defaults: number }[] = [];
  for (const s of standbys(a)) {
    const diffs: Diff[] = [];
    for (const name of DIVERGE_GUCS) {
      const p = primaryGuc(a, name);
      const r = replicaGuc(s, name);
      if (!p || !r) continue;
      const pn = gucNumber(p);
      const rn = gucNumber(r);
      if (pn == null || rn == null || pn === rn) continue;
      diffs.push({ name, p, r, atDefault: r.source === "default" && p.source !== "default" });
    }
    if (diffs.length) per.push({ s, diffs, defaults: diffs.filter((d) => d.atDefault).length });
  }
  if (per.length === 0) return null;
  const total = per.reduce((n, x) => n + x.diffs.length, 0);
  const med = per.some((x) => x.defaults >= THRESHOLDS.replicaDefaultsMed);
  const lines = per.map(({ s, diffs, defaults }) => {
    const rows = diffs
      .map((d) => `${d.name}: primary ${fmtGuc(d.p)}, replica ${fmtGuc(d.r)}`)
      .join("; ");
    const dflt =
      defaults > 0
        ? ` On ${s.label} the replica is on the compiled-in default for ${defaults} of these where the primary's value is set.`
        : "";
    const spills =
      s.stats && s.stats.tempBytes > 0 && diffs.some((d) => d.name === "work_mem")
        ? ` This replica has written ${fmtBytes(s.stats.tempBytes)} in ${fmtInt(s.stats.tempFiles)} temp ${plural(s.stats.tempFiles, "file", "files")} ${s.stats.windowDays != null ? `over ${s.stats.windowDays.toFixed(1)} days` : "since its statistics were last reset (window unknown)"} (its own pg_stat_database counters); a lower work_mem can make sorts and hashes spill to temp files, but the counters do not show which setting caused them.`
        : "";
    return `${s.label} - ${rows}.${dflt}${spills}`;
  });
  const names = [...new Set(per.flatMap((x) => x.diffs.map((d) => d.name)))];
  const who =
    per.length === 1 ? (per[0] as { s: ReplicaSnapshot }).s.label : `${per.length} replicas`;
  return {
    severity: med ? "med" : "low",
    category: "Performance",
    title: `${total} planner/memory settings differ between the primary and ${who} (${names.join(", ")})`,
    anchor: "#replicas",
    evidence: [
      lines.join(" "),
      "A replica of another instance size can legitimately differ in shared_buffers and effective_cache_size; this reports the difference, not which side is right. maintenance_work_mem is not compared: VACUUM, ANALYZE and CREATE INDEX cannot run during recovery.",
    ].join(" "),
    ...meta("replica_settings_diverge"),
  };
}

export function replicaParamsFinding(a: Analysis): Finding | null {
  const per = standbys(a)
    .map((s) => ({ s, lower: lowerParams(a, s) }))
    .filter((x) => x.lower.length > 0);
  if (per.length === 0) return null;
  const names = [...new Set(per.flatMap((x) => x.lower.map((l) => l.name)))];
  const lines = per.flatMap(({ s, lower }) =>
    lower.map((l) => `${l.name} is ${l.replica} on ${s.label} against ${l.primary} on the primary`),
  );
  const paused = per.filter(({ s }) => s.paused === true).map(({ s }) => s.label);
  const evidence = [
    `${lines.join("; ")}.`,
    "PostgreSQL requires max_connections, max_prepared_transactions, max_locks_per_transaction, max_wal_senders and max_worker_processes to be no smaller on a standby than on the primary. A hot standby that replays WAL recording a higher primary value logs a warning and pauses recovery (it shuts down if the pause is lifted; a standby that is not hot shuts down at once), and a standby started with a lower value aborts startup with 'recovery aborted because of insufficient parameter settings'.",
    paused.length
      ? `Right now replay is paused on ${paused.join(", ")} (pg_is_wal_replay_paused()), which fits that pause but cannot be told apart from a manual pg_wal_replay_pause() by SQL alone.`
      : null,
    "Both values are the running settings read at collection time.",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    severity: "high",
    category: "Capacity",
    title: `${per.length} ${plural(per.length, "replica", "replicas")} below the primary on hot-standby settings (${names.join(", ")})`,
    anchor: "#replicas",
    evidence,
    ...meta("replica_hot_standby_params_low"),
  };
}

/**
 * Evidence-drill tables for the report: standbys as the primary sees them, each
 * probed replica, and the compared settings side by side. Pre-formatted rows.
 */
export function replicaTables(a: Analysis): {
  standbys: SqlRow[];
  replicas: SqlRow[];
  settings: SqlRow[];
} {
  const standbyRows = readStandbys(a.sql.replicationStandbys ?? []).map((s) => ({
    application_name: s.name,
    state: s.state,
    sync_state: s.sync,
    replay_lag: s.lagS != null ? fmtLag(s.lagS) : "NULL",
    behind: s.behind != null ? fmtBytes(Math.max(s.behind, 0)) : "-",
    not_sent: s.unsent != null ? fmtBytes(s.unsent) : "-",
    not_flushed: s.unflushed != null ? fmtBytes(s.unflushed) : "-",
    not_replayed: s.unreplayed != null ? fmtBytes(s.unreplayed) : "-",
    last_reply: s.replyAge != null ? `${fmtLag(s.replyAge)} ago` : "-",
  }));
  const snaps = a.replicas ?? [];
  const replicaRows = snaps.map((s) => {
    const last = s.samples[s.samples.length - 1];
    const rc = lsnBytes(last?.receiveLsn);
    const rp = lsnBytes(last?.replayLsn);
    const c = s.conflicts;
    return {
      replica: s.label,
      host: s.host ?? "-",
      in_recovery: s.inRecovery == null ? "unreachable" : String(s.inRecovery),
      replay_paused: s.paused == null ? "-" : String(s.paused),
      startup_wait: s.startupWait ?? "-",
      received_not_replayed:
        rc != null && rp != null ? fmtBytes(Number(rc > rp ? rc - rp : 0n)) : "-",
      conflicts: c
        ? `snapshot ${c.snapshot}, lock ${c.lock}, bufferpin ${c.bufferpin}, deadlock ${c.deadlock}, tablespace ${c.tablespace}`
        : "-",
      temp_written: s.stats ? fmtBytes(s.stats.tempBytes) : "-",
      stats_window:
        s.stats?.windowDays != null ? `${s.stats.windowDays.toFixed(1)} days` : "unknown",
    };
  });
  const names = [
    ...HOT_STANDBY_PARAMS,
    ...DIVERGE_GUCS,
    "maintenance_work_mem",
    "hot_standby_feedback",
    "max_standby_streaming_delay",
    "max_standby_archive_delay",
    "recovery_min_apply_delay",
  ];
  const settingRows: SqlRow[] = [];
  for (const name of names) {
    const p = primaryGuc(a, name);
    const row: SqlRow = { setting: name, primary: p ? fmtGuc(p) : "-" };
    let any = p != null;
    for (const s of snaps) {
      const r = replicaGuc(s, name);
      if (r) any = true;
      row[s.label] = r ? fmtGuc(r) : "-";
    }
    if (any) settingRows.push(row);
  }
  return { standbys: standbyRows, replicas: replicaRows, settings: settingRows };
}

/** Every replica finding; each builder skips on an analysis.json that predates its plane. */
export function replicaFindings(a: Analysis): Finding[] {
  return [
    replicaParamsFinding(a),
    replicaStalledFinding(a),
    replicaLagFinding(a),
    replicaConflictsFinding(a),
    replicaSettingsFinding(a),
  ].filter((f): f is Finding => f != null);
}

// ---------------------------------------------------------------------------
// collection
// ---------------------------------------------------------------------------

export interface ReplicaTarget {
  label: string;
  host: string | null;
}

/** Ordinal labels and the host of each connstring; credentials and database never leave this function. */
export function replicaTargets(urls: string[]): (ReplicaTarget & { url: string })[] {
  return urls.map((url, i) => {
    let host: string | null = null;
    try {
      const u = new URL(url);
      host = u.hostname ? `${u.hostname}${u.port ? `:${u.port}` : ""}` : null;
    } catch {
      host = null;
    }
    return { url, label: `replica-${i + 1}`, host };
  });
}

export interface ReplicaSource extends ReplicaTarget {
  runner: SqlRunner & { close?: () => Promise<void> };
}

/** DirectSqlRunner per --replica-db-url. */
export function replicaSources(urls: string[]): ReplicaSource[] {
  return replicaTargets(urls).map((t) => ({
    label: t.label,
    host: t.host,
    runner: new DirectSqlRunner(t.url),
  }));
}

export interface ReplicaOpts {
  /** Gap between the two recovery samples; PG_ANALYSER_REPLICA_SAMPLE_MS (min 500) or 3000. */
  sampleGapMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export function replicaSampleGapMs(): number {
  const n = Number(process.env.PG_ANALYSER_REPLICA_SAMPLE_MS ?? 3000);
  return Number.isFinite(n) && n >= 500 ? Math.round(n) : 3000;
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Probe one replica. Never throws: every failure lands in `errors`. A server
 * that is not in recovery (a primary, or a promoted standby) is recorded and
 * left alone; findings skip it.
 */
export async function collectReplica(
  runner: SqlRunner,
  target: ReplicaTarget,
  opts: ReplicaOpts = {},
): Promise<ReplicaSnapshot> {
  const gap = opts.sampleGapMs ?? replicaSampleGapMs();
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const snap: ReplicaSnapshot = {
    label: target.label,
    host: target.host,
    collectedAt: (opts.now ?? (() => new Date()))().toISOString(),
    inRecovery: null,
    serverVersion: null,
    paused: null,
    startupWait: null,
    sampleGapMs: gap,
    samples: [],
    conflicts: null,
    stats: null,
    settings: [],
    errors: [],
  };
  try {
    const first = (await runner.run(REPLICA_RECOVERY_SQL))[0];
    snap.inRecovery = first?.in_recovery === true;
    if (!snap.inRecovery) return snap;
  } catch (err) {
    snap.errors.push(`recovery probe: ${msg(err)}`);
    return snap;
  }
  try {
    const p0 = (await runner.run(REPLICA_PROBE_SQL))[0];
    await sleep(gap);
    const p1 = (await runner.run(REPLICA_PROBE_SQL))[0];
    for (const p of [p0, p1]) {
      if (!p) continue;
      snap.samples.push({
        receiveLsn: str(p.receive_lsn),
        replayLsn: str(p.replay_lsn),
        replayTsAgeS: num(p.replay_ts_age_s),
      });
    }
    const last = p1 ?? p0;
    if (last) {
      snap.serverVersion = str(last.server_version);
      snap.paused = typeof last.paused === "boolean" ? last.paused : null;
      snap.startupWait = str(last.startup_wait);
    }
  } catch (err) {
    snap.errors.push(`recovery state: ${msg(err)}`);
  }
  try {
    const c = (await runner.run(REPLICA_CONFLICTS_SQL))[0];
    if (c) {
      snap.conflicts = {
        tablespace: num(c.tablespace) ?? 0,
        lock: num(c.lock) ?? 0,
        snapshot: num(c.snapshot) ?? 0,
        bufferpin: num(c.bufferpin) ?? 0,
        deadlock: num(c.deadlock) ?? 0,
        activeLogicalslot: num(c.active_logicalslot) ?? 0,
      };
      snap.stats = {
        tempFiles: num(c.temp_files) ?? 0,
        tempBytes: num(c.temp_bytes) ?? 0,
        windowDays: num(c.window_days),
        statsReset: str(c.stats_reset),
      };
    }
  } catch (err) {
    snap.errors.push(`conflicts: ${msg(err)}`);
  }
  try {
    snap.settings = (await runner.run(REPLICA_GUCS_SQL)).map((r) => ({
      name: String(r.name),
      setting: String(r.setting),
      unit: str(r.unit),
      source: str(r.source),
      bootVal: str(r.boot_val),
    }));
  } catch (err) {
    snap.errors.push(`settings: ${msg(err)}`);
  }
  return snap;
}

/** Collection notes for the report: unreachable replicas, failed planes, a server that is not a standby. */
export function replicaNotes(snaps: ReplicaSnapshot[]): { source: string; message: string }[] {
  const out: { source: string; message: string }[] = [];
  for (const s of snaps) {
    const source = `replica:${s.label}`;
    if (s.inRecovery === false)
      out.push({
        source,
        message: `${s.label}${s.host ? ` (${s.host})` : ""} is not in recovery (a primary or a promoted standby), so it was skipped`,
      });
    for (const e of s.errors) out.push({ source, message: e });
  }
  return out;
}

/** Probe every replica in parallel (the sample gaps overlap) and close their connections. */
export async function collectReplicas(
  sources: ReplicaSource[],
  opts: ReplicaOpts = {},
): Promise<ReplicaSnapshot[]> {
  return Promise.all(
    sources.map((s) =>
      collectReplica(s.runner, s, opts).finally(() => s.runner.close?.().catch(() => {})),
    ),
  );
}
