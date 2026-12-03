/**
 * Maintenance signals (work-pg-analyser#58, part H1): three small detectors
 * and one cause-naming helper, each reading a plane from maintsql.ts.
 *
 *   autovacuum_disabled_table  tables whose autovacuum is switched off by
 *                              storage parameter (reloptions)
 *   session_timeout_broad      transaction_timeout / idle_session_timeout set
 *                              where they end every role's sessions
 *   notify_queue_filling       LISTEN/NOTIFY queue usage
 *   overdueAutovacuumOff()     names disabled tables among the
 *                              autovacuum_overdue ones, the discriminator the
 *                              dead-tuple counter alone lacks
 *
 * Each rule reports a signal and asserts only what its columns can tell apart:
 * a switched-off table is a fact (reloptions), a possibly-deliberate one is
 * said to be undecidable from the data; the listener behind a filling NOTIFY
 * queue is NOT visible over SQL, so the oldest open transaction is offered as
 * a candidate and the server-log warning that names the process is pointed at.
 *
 * Every plane is optional (an analysis.json from before the plane lacks it):
 * absent means "not measured" and the rule says nothing.
 */
import { isAppSchema } from "./appschema.ts";
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

const cell = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const flag = (v: unknown): boolean => v === true || v === "t" || v === "true" || v === 1;
const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");
const trim1 = (n: number): string => String(Math.round(n * 10) / 10);

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;
const fmtBytes = (n: number): string =>
  n >= GIB ? `${(n / GIB).toFixed(1)} GB` : `${fmt(n / MIB)} MB`;

/** 5000 -> "5 s", 180000 -> "3 min", 5400000 -> "1.5 h". */
function fmtDur(ms: number): string {
  if (ms < 1000) return `${fmt(ms)} ms`;
  if (ms < 60_000) return `${trim1(ms / 1000)} s`;
  if (ms < 3_600_000) return `${trim1(ms / 60_000)} min`;
  return `${trim1(ms / 3_600_000)} h`;
}

const list = (names: string[], max = 5): string =>
  names.length > max
    ? `${names.slice(0, max).join(", ")} and ${names.length - max} more`
    : names.join(", ");

// ---------------------------------------------------------------------------
// autovacuum switched off per table
// ---------------------------------------------------------------------------

interface DisabledRel {
  table: string;
  schema: string;
  totalBytes: number;
  mainOff: boolean;
  toastOff: boolean;
  dead: number | null;
  trigger: number | null;
  mainAge: number | null;
  toastAge: number | null;
  mainFreeze: number | null;
  toastFreeze: number | null;
  lastAutovacuum: string | null;
}

function disabledRels(a: Analysis): DisabledRel[] {
  return (a.sql.autovacuumDisabled ?? []).map((r) => ({
    table: String(r.table ?? ""),
    schema: String(r.schema ?? String(r.table ?? "").split(".")[0] ?? ""),
    totalBytes: cell(r.total_bytes) ?? 0,
    mainOff: flag(r.main_off),
    toastOff: flag(r.toast_off),
    dead: cell(r.dead_rows),
    trigger: cell(r.autovacuum_at),
    mainAge: cell(r.main_age),
    toastAge: cell(r.toast_age),
    mainFreeze: cell(r.main_freeze_max_age),
    toastFreeze: cell(r.toast_freeze_max_age),
    lastAutovacuum: r.last_autovacuum == null ? null : String(r.last_autovacuum),
  }));
}

/**
 * A scheduled VACUUM that names the table: an active pg_cron job whose command
 * has the word vacuum and the bare table name. Command text is truncated to 200
 * characters by the cronJobs plane, so a long job can be missed; that only
 * keeps the finding at its higher grade.
 */
function vacuumJobFor(a: Analysis, table: string): SqlRow | undefined {
  const rel = table.split(".").pop() ?? "";
  if (!rel) return undefined;
  const named = new RegExp(`\\b${rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  return (a.sql.cronJobs ?? []).find((j) => {
    const cmd = String(j.command ?? "");
    return j.active !== false && /\bvacuum\b/i.test(cmd) && named.test(cmd);
  });
}

/**
 * For the autovacuum_overdue finding: which of its overdue rows are tables
 * with autovacuum switched off. "Past the autovacuum trigger" on such a table
 * is the setting, not autovacuum falling behind, and lowering the scale factor
 * does nothing for it. `allOff` is true when every counted row is one.
 * Only the main table's switch explains the main table's dead rows (the TOAST
 * relation has its own counters), and size does not matter here.
 */
export function overdueAutovacuumOff(
  a: Analysis,
  overdueRows: SqlRow[],
): { allOff: boolean; note: string | null } {
  const off = new Set(
    disabledRels(a)
      .filter((r) => r.mainOff)
      .map((r) => r.table),
  );
  const hit = overdueRows.map((r) => String(r.table ?? "")).filter((t) => off.has(t));
  if (hit.length === 0) return { allOff: false, note: null };
  const allOff = hit.length === overdueRows.length;
  const note = allOff
    ? `Autovacuum is switched off (autovacuum_enabled=false) on every table counted here (${list(hit)}): it skips them except to prevent transaction ID wraparound, so they sit past their dead-tuple trigger because of the setting, not because autovacuum is behind, and lowering the scale factor does not apply to them. Re-enable it (RESET autovacuum_enabled) or vacuum them on a schedule.`
    : `${hit.length} of the ${overdueRows.length} tables counted here ${hit.length === 1 ? "has" : "have"} autovacuum switched off (autovacuum_enabled=false): ${list(hit)}. For ${hit.length === 1 ? "that table" : "those tables"} autovacuum skips them except to prevent transaction ID wraparound, so the cause is the setting, not autovacuum falling behind.`;
  return { allOff, note };
}

const AV_NOTE =
  'Autovacuum skips these relations "except to prevent transaction ID wraparound" (CREATE TABLE storage parameters), so they get no routine dead-row cleanup and no ANALYZE on the usual thresholds; the anti-wraparound autovacuum starts only once age(relfrozenxid) passes autovacuum_freeze_max_age. Manual VACUUM and ANALYZE still work. Switching autovacuum off can be deliberate (a staging table vacuumed on a schedule); the data here cannot show whether it is.';

export function autovacuumDisabledFinding(a: Analysis): Finding | null {
  const raw = a.sql.autovacuumDisabled ?? [];
  const rels = disabledRels(a)
    .filter((r) => isAppSchema(r.schema) && r.totalBytes >= THRESHOLDS.autovacuumDisabledMinBytes)
    .sort((p, q) => q.totalBytes - p.totalBytes);
  if (rels.length === 0) return null;

  const graded = rels.map((r) => {
    const job = vacuumJobFor(a, r.table);
    const deadPast =
      r.mainOff &&
      r.dead != null &&
      r.trigger != null &&
      r.dead >= THRESHOLDS.autovacuumOverdueMinDeadRows &&
      r.dead > r.trigger;
    const frac = THRESHOLDS.autovacuumDisabledFreezeFrac;
    const ageOf = (off: boolean, age: number | null, limit: number | null) =>
      off && age != null && limit != null && limit > 0 ? { age, limit, ratio: age / limit } : null;
    const main = ageOf(r.mainOff, r.mainAge, r.mainFreeze);
    const toast = ageOf(r.toastOff, r.toastAge, r.toastFreeze);
    const worstAge = [main, toast]
      .filter(<T>(x: T | null): x is T => x != null)
      .sort((p, q) => q.ratio - p.ratio)[0];
    const freezeHalf = worstAge != null && worstAge.ratio > frac;
    const med = freezeHalf || (deadPast && !job);
    return { r, job, deadPast, worstAge, freezeHalf, med };
  });
  const severity = graded.some((g) => g.med) ? "med" : "low";

  const lines = graded.slice(0, 5).map(({ r, job, worstAge }) => {
    const which =
      r.mainOff && r.toastOff
        ? "autovacuum off on the table and its TOAST relation"
        : r.mainOff
          ? "autovacuum off on the table"
          : "autovacuum off on its TOAST relation";
    const parts = [fmtBytes(r.totalBytes), which];
    if (r.mainOff && r.dead != null && r.trigger != null) {
      parts.push(`${fmt(r.dead)} dead rows against an autovacuum trigger of ${fmt(r.trigger)}`);
    }
    if (worstAge) {
      parts.push(
        `age(relfrozenxid) ${fmt(worstAge.age)} of the ${fmt(worstAge.limit)} autovacuum_freeze_max_age`,
      );
    }
    parts.push(
      r.lastAutovacuum ? `last autovacuum ${r.lastAutovacuum}` : "no autovacuum on record",
    );
    if (job) {
      parts.push(`a scheduled VACUUM ("${String(job.jobname)}", ${String(job.schedule)}) names it`);
    }
    return `${r.table} (${parts.join("; ")})`;
  });

  const evidence = [
    `${rels.length > 5 ? `Largest 5 of ${rels.length}: ` : ""}${lines.join("; ")}.`,
    AV_NOTE,
    raw.length >= 50 ? "The query lists at most 50 tables, largest first." : null,
  ]
    .filter(Boolean)
    .join(" ");
  const floor = `${fmt(THRESHOLDS.autovacuumDisabledMinBytes / MIB)} MB`;
  return {
    severity,
    category: "Capacity",
    title: `${rels.length} ${rels.length === 1 ? "table over" : "tables over"} ${floor} ${rels.length === 1 ? "has" : "have"} autovacuum switched off (autovacuum_enabled=false)`,
    anchor: "#avdisabled",
    evidence,
    ...meta("autovacuum_disabled_table"),
  };
}

// ---------------------------------------------------------------------------
// transaction_timeout / idle_session_timeout where they reach every role
// ---------------------------------------------------------------------------

/** Roles whose sessions are the platform's and the owner's own: a limit on one
 * of them ends admin sessions and service connections, not one application's. */
const SERVICE_ROLES = new Set(["postgres", "service_role", "supabase_admin"]);

const SCOPE_TEXT: Record<string, string> = {
  server:
    "server-level (postgresql.conf, ALTER SYSTEM or the command line: all roles in all databases)",
  database:
    "database-level (ALTER DATABASE ... SET: every role connecting to this database without a role-level or role-in-database setting of its own)",
  "all roles":
    "all-roles (ALTER ROLE ALL SET: every role without a database-level, role-level or role-in-database setting of its own)",
  role: "role-level",
  "role in database": "role-in-database",
};

interface TimeoutSetting {
  scope: string;
  name: string;
  role: string | null;
  value: string;
  ms: number;
}

function flaggedTimeouts(a: Analysis): TimeoutSetting[] {
  const out: TimeoutSetting[] = [];
  for (const r of a.sql.sessionTimeouts ?? []) {
    const name = String(r.name ?? "");
    const ms = cell(r.value_ms);
    const limit =
      name === "transaction_timeout"
        ? THRESHOLDS.transactionTimeoutBroadMs
        : name === "idle_session_timeout"
          ? THRESHOLDS.idleSessionTimeoutBroadMs
          : null;
    if (limit == null || ms == null || ms <= 0 || ms >= limit) continue;
    const scope = String(r.scope ?? "");
    const role = r.role == null ? null : String(r.role);
    const wide = scope === "server" || scope === "database" || scope === "all roles";
    const service =
      (scope === "role" || scope === "role in database") &&
      role != null &&
      SERVICE_ROLES.has(role) &&
      r.role_can_login !== false &&
      r.role_can_login !== "f";
    if (!wide && !service) continue;
    out.push({ scope, name, role, value: String(r.value ?? ""), ms });
  }
  return out;
}

const WHAT_HAPPENS: Record<string, string> = {
  transaction_timeout:
    'transaction_timeout ends the SESSION when a transaction (explicit, or the implicit one around a single statement) spans longer than the limit: the server sends FATAL (SQLSTATE 25P04, "terminating connection due to transaction timeout", reproduced on PG 17) and closes the connection, not just the statement cancelled as statement_timeout does.',
  idle_session_timeout:
    'idle_session_timeout ends a session that sat idle outside a transaction for longer than the limit: FATAL, SQLSTATE 57P05, "terminating connection due to idle-session timeout" (reproduced on PG 17). The Postgres docs advise being wary of it on connections made through connection-pooling software or other middleware, which may not react well to unexpected connection closure.',
};

export function sessionTimeoutFinding(a: Analysis): Finding | null {
  const rows = flaggedTimeouts(a);
  if (rows.length === 0) return null;
  const names = [...new Set(rows.map((r) => r.name))];
  const describe = (r: TimeoutSetting): string => {
    const who = r.role ? ` for role ${r.role}` : "";
    const scope = SCOPE_TEXT[r.scope] ?? r.scope;
    return `${r.name} ${fmtDur(r.ms)} (${r.value || "?"}): ${scope}${who}`;
  };
  const first = rows[0]!;
  const where =
    first.scope === "server"
      ? "server level"
      : first.scope === "database"
        ? "database level"
        : first.scope === "all roles"
          ? "all-roles level"
          : `role ${first.role}`;
  const title =
    rows.length === 1
      ? `${first.name} is ${fmtDur(first.ms)} at ${where} and ends the session, not just the statement`
      : `${rows.length} settings of ${names.join(" / ")} under ${fmtDur(Math.max(THRESHOLDS.transactionTimeoutBroadMs, THRESHOLDS.idleSessionTimeoutBroadMs))} reach every role or a service role`;
  const evidence = [
    `${rows.slice(0, 6).map(describe).join("; ")}${rows.length > 6 ? `; and ${rows.length - 6} more` : ""}.`,
    names
      .map((n) => WHAT_HAPPENS[n])
      .filter(Boolean)
      .join(" "),
    "These are settings applied at login (sessions started after the change), resolved as role-in-database over role over database over all-roles (ALTER ROLE page), so a database-level or all-roles value reaches every role without a role-level or role-in-database setting of its own; a session-level SET is not visible here.",
  ].join(" ");
  return {
    severity: "med",
    category: "Performance",
    title,
    anchor: "#sesstimeouts",
    evidence,
    ...meta("session_timeout_broad"),
  };
}

// ---------------------------------------------------------------------------
// LISTEN/NOTIFY queue
// ---------------------------------------------------------------------------

export function notifyQueueFinding(a: Analysis): Finding | null {
  const row = (a.sql.notifyQueue ?? [])[0];
  if (!row) return null;
  const usage = cell(row.queue_usage);
  if (usage == null || usage < THRESHOLDS.notifyQueueMedFrac) return null;
  const pct = trim1(usage * 100);
  const pages = cell(row.max_pages);
  const block = cell(row.block_size) ?? 8192;
  const capacity = pages != null && pages > 0 ? ` (capacity ${fmtBytes(pages * block)})` : "";

  const pid = cell(row.oldest_pid);
  const age = cell(row.oldest_xact_s);
  const hidden = cell(row.hidden_sessions) ?? 0;
  const who = [
    row.oldest_role ? `role ${String(row.oldest_role)}` : null,
    row.oldest_state ? String(row.oldest_state) : null,
    `open for ${age != null ? fmtDur(age * 1000) : "?"}`,
  ]
    .filter(Boolean)
    .join(", ");
  const oldest =
    pid != null && age != null
      ? `The oldest open transaction visible in pg_stat_activity is pid ${pid} (${who}). It is not visible over SQL which session is listening (pg_listening_channels() reports only the calling session), so this is the oldest open transaction, a candidate and not a proven listener; the server log's "NOTIFY queue is N% full" warning (written from half full) names the process holding the queue.`
      : hidden > 0
        ? `No open transaction is visible to this role, but ${fmt(hidden)} other session(s) are hidden from it (pg_read_all_stats or pg_monitor would show them), so the one holding the queue may be among those. The server log's "NOTIFY queue is N% full" warning (written from half full) names the process holding the queue.`
        : `No open transaction is visible in pg_stat_activity. The server log's "NOTIFY queue is N% full" warning (written from half full) names the process holding the queue when there is one.`;
  const evidence = [
    `pg_notification_queue_usage() reads ${pct}% of the queue${capacity}. Notifications stay queued until every listening session has processed them, and when the queue is full transactions that call NOTIFY fail at commit.`,
    oldest,
  ].join(" ");
  return {
    severity: usage >= THRESHOLDS.notifyQueueHighFrac ? "high" : "med",
    category: "Performance",
    title: `LISTEN/NOTIFY queue is ${pct}% full (NOTIFY commits fail when it is full)`,
    anchor: "#notifyq",
    evidence,
    ...meta("notify_queue_filling"),
  };
}
