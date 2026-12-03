/**
 * Lock-table headroom (work-pg-analyser#54).
 *
 * Postgres keeps every heavyweight lock in a shared-memory table sized at server
 * start (SQLSTATE 53200, "out of shared memory", HINT "You might need to
 * increase max_locks_per_transaction"). One transaction can hold far more than
 * max_locks_per_transaction locks as long as the whole server's locks fit, so
 * the failures come from single transactions that touch many objects: a
 * DROP SCHEMA ... CASCADE, a --single-transaction restore, pg_dump (an ACCESS
 * SHARE lock on every dumped table), an ownership change across many tables.
 * The serializable predicate-lock table (SIReadLock) is a second, separate pool
 * with its own setting and the same error text.
 *
 * Three signals, three findings:
 *   lock_table_headroom   - the relations a whole-schema single-transaction
 *                           operation would lock, against the nominal slots
 *                           (QUERIES.lockCapacity + lockRelations)
 *   lock_table_exhausted  - the error itself in the server log, counted by
 *                           parseLockTableLog (superuser tier, readable logs)
 *   pred_lock_headroom    - SIReadLock rows in pg_locks against the predicate-
 *                           lock slots (QUERIES.predLocks)
 *
 * Nominal slots, from the source (lock.c NLOCKENTS, predicate.c
 * NPREDICATELOCKTARGETENTS, identical on PG 14-master; read 2026-12-03):
 *   max_locks_per_transaction x (MaxBackends + max_prepared_transactions)
 * and MaxBackends (postinit.c InitializeMaxBackends) is max_connections plus
 * autovacuum workers (autovacuum_worker_slots from PG18), max_worker_processes,
 * max_wal_senders and the special workers: +1 (the autovacuum launcher) up to
 * PG16, +2 (launcher and slot-sync worker) from PG17. The docs page states only
 * "per server process or prepared transaction"; MaxBackends is not a setting,
 * so it is rebuilt here from its parts. A missing part gives no capacity, never
 * a guess.
 *
 * The regular lock table is NOT a hard line at the nominal size: the hash is not
 * fixed-size, sizing adds a 10% margin, and it draws on free shared memory.
 * Measured on PG 17 with max_connections 20: 2,752 nominal slots, 4,925 entries
 * held before the failure (a DROP of tables with a bigserial key and a TOAST
 * column holds 9 per table: 5 relation locks and 4 object locks). The
 * predicate-lock target table is fixed-size and failed at 329 of 330. So the
 * relation count graded here is a floor on lock use and a ratio to the nominal
 * size, and the finding says so.
 *
 * Every reader skips when its plane is absent (an analysis.json from before the
 * plane): an empty plane is "not measured".
 *
 * PRIVACY: the log parser keeps counts per day and per role. The STATEMENT line
 * of the failed statement (a LOCK TABLE naming every table, a DROP SCHEMA) is
 * never read.
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import { csvColumns, parseCsvFields, RE_CSV_START } from "./locklog.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

export type LockTableLogSummary = NonNullable<Analysis["sql"]["lockTableLog"]>;

const MAX_DAYS = 31;
const MAX_USERS = 10;

const cell = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");
const pct = (frac: number): number => Math.round(frac * 100);
const size = (bytes: number): string =>
  bytes < 1e6 ? `${fmt(bytes / 1e3)} kB` : `${fmt(bytes / 1e6)} MB`;

// --- capacity ---------------------------------------------------------------

/** MaxBackends, rebuilt from its settings; null when any part is missing. */
export function maxBackends(r: SqlRow): number | null {
  const ver = cell(r.server_version_num);
  const conn = cell(r.max_connections);
  const workers =
    ver != null && ver >= 180000 ? cell(r.autovacuum_worker_slots) : cell(r.autovacuum_max_workers);
  const bg = cell(r.max_worker_processes);
  const senders = cell(r.max_wal_senders);
  if (ver == null || conn == null || workers == null || bg == null || senders == null) return null;
  return conn + workers + bg + senders + specialWorkers(ver);
}

/** The launcher (all versions) and, from PG17, the slot-sync worker. */
const specialWorkers = (ver: number): number => (ver >= 170000 ? 2 : 1);

export type Slots = {
  slots: number;
  perXact: number;
  backends: number;
  prepared: number;
  /** "N x (B + P)" in words, with MaxBackends spelled out. */
  formula: string;
};

function slotsFor(r: SqlRow, setting: string): Slots | null {
  const perXact = cell(r[setting]);
  const backends = maxBackends(r);
  const prepared = cell(r.max_prepared_transactions);
  const ver = cell(r.server_version_num);
  if (perXact == null || backends == null || prepared == null || ver == null || perXact <= 0)
    return null;
  const workersName = ver >= 180000 ? "autovacuum_worker_slots" : "autovacuum_max_workers";
  const workers = ver >= 180000 ? cell(r.autovacuum_worker_slots) : cell(r.autovacuum_max_workers);
  const special =
    ver >= 170000 ? "2 (autovacuum launcher and slot-sync worker)" : "1 (autovacuum launcher)";
  return {
    slots: perXact * (backends + prepared),
    perXact,
    backends,
    prepared,
    formula: `${setting} ${fmt(perXact)} x (MaxBackends ${fmt(backends)} + max_prepared_transactions ${fmt(prepared)}), where MaxBackends = max_connections ${fmt(cell(r.max_connections) ?? 0)} + ${workersName} ${fmt(workers ?? 0)} + max_worker_processes ${fmt(cell(r.max_worker_processes) ?? 0)} + max_wal_senders ${fmt(cell(r.max_wal_senders) ?? 0)} + ${special}`,
  };
}

/** Nominal shared lock-table slots: max_locks_per_transaction x (MaxBackends + prepared). */
export const lockSlots = (r: SqlRow): Slots | null => slotsFor(r, "max_locks_per_transaction");

/** Nominal predicate-lock TARGET slots (the lock table behind it holds twice as many entries). */
export const predSlots = (r: SqlRow): Slots | null => slotsFor(r, "max_pred_locks_per_transaction");

// --- relations --------------------------------------------------------------

export type RelationCounts = {
  tables: number;
  indexes: number;
  sequences: number;
  views: number;
  matviews: number;
  foreign: number;
  /** Tables with a TOAST table; each has exactly one TOAST index as well. */
  toast: number;
  /** Everything a whole-scope drop locks: the above, TOAST counted twice. */
  locked: number;
};

/**
 * Counts for one scope ("app" = user schemas, "all" = every schema but the
 * system catalogs and temp tables). Rows come from QUERIES.lockRelations:
 * (scope, relkind, n); relkind 't' = tables that own a TOAST table. A partition
 * is a table, a partitioned index an index.
 */
export function relationCounts(rows: SqlRow[], scope: "app" | "all"): RelationCounts {
  const by = new Map<string, number>();
  for (const r of rows) {
    if (r.scope !== scope) continue;
    const k = String(r.relkind);
    by.set(k, (by.get(k) ?? 0) + (cell(r.n) ?? 0));
  }
  const g = (...k: string[]): number => k.reduce((s, x) => s + (by.get(x) ?? 0), 0);
  const c = {
    tables: g("r", "p"),
    indexes: g("i", "I"),
    sequences: g("S"),
    views: g("v"),
    matviews: g("m"),
    foreign: g("f"),
    toast: g("t"),
  };
  return {
    ...c,
    locked: c.tables + c.indexes + c.sequences + c.views + c.matviews + c.foreign + c.toast * 2,
  };
}

function breakdown(c: RelationCounts): string {
  return [
    `${fmt(c.tables)} tables`,
    c.indexes ? `${fmt(c.indexes)} indexes` : null,
    c.sequences ? `${fmt(c.sequences)} sequences` : null,
    c.toast ? `${fmt(c.toast)} TOAST tables and their indexes` : null,
    c.views ? `${fmt(c.views)} views` : null,
    c.matviews ? `${fmt(c.matviews)} materialized views` : null,
    c.foreign ? `${fmt(c.foreign)} foreign tables` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

const grade = (frac: number): "med" | "low" | null =>
  frac >= THRESHOLDS.lockTableMedFrac ? "med" : frac >= THRESHOLDS.lockTableLowFrac ? "low" : null;

// --- log --------------------------------------------------------------------

// The hint, in every wording seen: PG15 `increase max_locks_per_transaction.`,
// PG17+ `increase "max_locks_per_transaction".`, csv `increase ""max_...""`,
// json `increase \"max_...\"`. The same alternation is in sql.ts
// LOCK_TABLE_PATTERN (the server-side filter).
const RE_HINT = /You might need to increase .{0,4}max_(pred_)?locks_per_transaction/;
// stderr: the hint is its own line, tagged HINT: (the error line carries no hint).
const RE_STDERR_HINT =
  /\bHINT:\s+You might need to increase .{0,4}max_(pred_)?locks_per_transaction/;
const RE_TS = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?)/;
const RE_PID = /\[(\d+)\]/;
const RE_PREFIX_USER = /([A-Za-z0-9_.$-]+)@[A-Za-z0-9_.$-]+\s+(?:\[[^\]]*\]\s+)?HINT\b/;

type Hit = { kind: "locks" | "pred"; ts: string | null; pid: string | null; user: string | null };

function hitOf(raw: string): Hit | null {
  const kindOf = (m: RegExpExecArray | null): "locks" | "pred" | null =>
    m ? (m[1] ? "pred" : "locks") : null;
  const t = raw.trimStart();
  if (t.startsWith("{")) {
    // jsonlog: one object per line
    try {
      const o = JSON.parse(t) as Record<string, unknown>;
      if (o.state_code !== "53200") return null;
      const kind = kindOf(RE_HINT.exec(String(o.hint ?? "")));
      if (!kind) return null;
      return {
        kind,
        ts: String(o.timestamp ?? "").slice(0, 23) || null,
        pid: o.pid != null ? String(o.pid) : null,
        user: typeof o.user === "string" && o.user ? o.user.slice(0, 63) : null,
      };
    } catch {
      return null;
    }
  }
  if (RE_CSV_START.test(raw)) {
    // csvlog: sql_state_code is column 13, hint column 16. The record may
    // continue on the next line (a multi-line context), but not before the hint.
    const f = parseCsvFields(raw);
    if (csvColumns(f) == null || f[12] !== "53200") return null;
    const kind = kindOf(RE_HINT.exec(f[15] ?? ""));
    if (!kind) return null;
    return {
      kind,
      ts: RE_TS.exec(raw)?.[1] ?? null,
      pid: f[3] ?? null,
      user: csvColumns(f)?.user ?? null,
    };
  }
  const kind = kindOf(RE_STDERR_HINT.exec(raw));
  if (!kind) return null;
  return {
    kind,
    ts: RE_TS.exec(raw)?.[1] ?? null,
    pid: RE_PID.exec(raw)?.[1] ?? null,
    user: RE_PREFIX_USER.exec(raw)?.[1] ?? null,
  };
}

/**
 * Count lock-table and predicate-lock-table exhaustion errors in log text
 * (stderr, csvlog or jsonlog, any mix). One count per error: the hint line in
 * stderr, the record in csv and json. The same error written to several log
 * destinations (same timestamp and pid) counts once. Returns null when there is
 * none; collect.ts then records a zero with the scan coverage ("looked, found
 * none"), not an absent plane.
 */
export function parseLockTableLog(
  text: string,
  coverage: LockTableLogSummary["coverage"],
): LockTableLogSummary | null {
  if (!text) return null;
  const perDay = new Map<string, number>();
  const perUser = new Map<string, number>();
  const seen = new Set<string>();
  let locks = 0;
  let pred = 0;
  for (const raw of text.split("\n")) {
    if (!raw.includes("increase")) continue;
    const h = hitOf(raw);
    if (!h) continue;
    if (h.ts && h.pid) {
      const key = `${h.ts}|${h.pid}|${h.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    if (h.kind === "locks") locks++;
    else pred++;
    const day = h.ts?.slice(0, 10) ?? "unknown";
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
    if (h.user) perUser.set(h.user, (perUser.get(h.user) ?? 0) + 1);
  }
  const total = locks + pred;
  if (total === 0) return null;
  return {
    total,
    locks,
    predLocks: pred,
    days: [...perDay]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1))
      .slice(0, MAX_DAYS)
      .map(([day, count]) => ({ day, count })),
    users: [...perUser]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_USERS)
      .map(([user, count]) => ({ user, count })),
    coverage,
  };
}

// --- findings ---------------------------------------------------------------

function headroomFinding(a: Analysis): Finding | null {
  const cap = a.sql.lockCapacity?.[0];
  const rels = a.sql.lockRelations ?? [];
  if (!cap || rels.length === 0) return null;
  const s = lockSlots(cap);
  if (!s) return null;
  const app = relationCounts(rels, "app");
  const all = relationCounts(rels, "all");
  const frac = app.locked / s.slots;
  const sev = grade(frac);
  if (!sev) return null;
  const ctx = String(cap.max_locks_context ?? "postmaster");
  // 2x the counted relations: a drop of the measured table shape held ~1.8
  // lock-table entries per counted relation.
  const suggest = Math.ceil((2 * app.locked) / Math.max(1, s.backends + s.prepared));
  const evidence = [
    `Application schemas hold ${fmt(app.locked)} relations that a whole-schema DROP ... CASCADE, a single-transaction restore or an ownership change across them would lock in one transaction: ${breakdown(app)}${all.locked > app.locked ? ` (${fmt(all.locked)} with the managed schemas)` : ""}. pg_dump takes an ACCESS SHARE lock on each of the ${fmt(app.tables)} tables it dumps.`,
    `Nominal lock-table slots: ${fmt(s.slots)} = ${s.formula}. max_locks_per_transaction is an average, so one transaction may exceed it while the whole table has room; it can only change at server start (pg_settings.context ${ctx}).`,
    `The count is a floor on lock use: a DROP also takes object locks on each table's row types, constraints and column defaults. The nominal size is not a hard line either (the server adds a margin and draws on free shared memory), so read the percentage as a ratio to the documented capacity, not as the point of failure. Other transactions use the same table at the same time.`,
    `Sizing for 2x the counted relations: max_locks_per_transaction = ${fmt(suggest)} (${fmt(suggest * (s.backends + s.prepared))} nominal slots).`,
  ].join(" ");
  return {
    severity: sev,
    category: "Capacity",
    title: `${fmt(app.locked)} relations in application schemas would take ${pct(frac)}% of the lock table (${fmt(s.slots)} slots) if one transaction dropped, restored or re-owned them`,
    anchor: "#lockcapacity",
    evidence,
    ...meta("lock_table_headroom"),
  };
}

function exhaustedFinding(a: Analysis): Finding | null {
  const log = a.sql.lockTableLog;
  if (!log || log.total <= 0) return null;
  const cap = a.sql.lockCapacity?.[0];
  const ls = cap ? lockSlots(cap) : null;
  const ps = cap ? predSlots(cap) : null;
  const hints = [
    log.locks > 0 ? `max_locks_per_transaction (${fmt(log.locks)})` : null,
    log.predLocks > 0 ? `max_pred_locks_per_transaction (${fmt(log.predLocks)})` : null,
  ].filter(Boolean);
  const days = log.days.length;
  const how =
    log.coverage.method === "grep"
      ? `${log.coverage.bytesScanned != null ? `${size(log.coverage.bytesScanned)} of ` : ""}the uncompressed server log files${log.coverage.truncated ? " (stopped at the read budget; older errors are not counted)" : ""}`
      : "the newest tails of the server log files";
  const users = log.users.length
    ? ` Roles in the log lines: ${log.users.map((u) => `${u.user} (${fmt(u.count)})`).join(", ")}.`
    : "";
  const evidence = [
    `The server log records ${fmt(log.total)} SQLSTATE 53200 "out of shared memory" error(s) with the hint to increase ${hints.join(" and ")}, on ${days} day${days === 1 ? "" : "s"} (${log.days
      .slice(0, 5)
      .map((d) => `${d.day}: ${fmt(d.count)}`)
      .join(", ")}), counted from ${how}.${users}`,
    "The log names the pool that ran out and when, not which statement or how many objects it needed; the failed statement is not read.",
    log.locks > 0 && ls ? `Nominal lock-table slots: ${fmt(ls.slots)} = ${ls.formula}.` : null,
    log.predLocks > 0
      ? `The predicate-lock hint comes from serializable transactions (SIReadLock)${ps ? `; nominal predicate-lock slots ${fmt(ps.slots)} = ${ps.formula}` : ""}.`
      : null,
    "With log_error_verbosity = terse the hint line is not logged and these errors are not counted.",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    severity: "high",
    category: "Capacity",
    title: `${fmt(log.total)} "out of shared memory" ${log.total === 1 ? "error" : "errors"} in the server log, hint ${hints.join(" and ")}`,
    anchor: "#lockcapacity",
    evidence,
    ...meta("lock_table_exhausted"),
  };
}

function predFinding(a: Analysis): Finding | null {
  const cap = a.sql.lockCapacity?.[0];
  const p = a.sql.predLocks?.[0];
  if (!cap || !p) return null;
  const s = predSlots(cap);
  if (!s) return null;
  const rows = cell(p.siread_rows) ?? 0;
  const targets = cell(p.targets) ?? 0;
  if (rows <= 0) return null;
  // Two fixed-size tables: distinct lock targets against N, (target, transaction)
  // rows against 2N (predicate.c PredicateLockShmemSize). The tighter one binds.
  const fracTargets = targets / s.slots;
  const fracRows = rows / (2 * s.slots);
  const frac = Math.max(fracTargets, fracRows);
  const sev = grade(frac);
  if (!sev) return null;
  const iso = String(cap.default_isolation ?? "");
  const overrides = String(cap.isolation_overrides ?? "").trim();
  const ovNote = overrides ? ` Overrides in pg_db_role_setting: ${overrides}.` : "";
  const isoLine =
    iso === "serializable"
      ? `default_transaction_isolation is serializable server-wide.${ovNote}`
      : /serializable/i.test(overrides)
        ? `default_transaction_isolation is ${iso || "unknown"} server-wide, with serializable set at a narrower level.${ovNote}`
        : `default_transaction_isolation is ${iso || "unknown"} server-wide with no serializable default: the application requests serializable per transaction.${ovNote}`;
  const evidence = [
    `pg_locks shows ${fmt(rows)} SIReadLock rows on ${fmt(targets)} distinct lock targets (${fmt(cell(p.relation_locks) ?? 0)} relation, ${fmt(cell(p.page_locks) ?? 0)} page and ${fmt(cell(p.tuple_locks) ?? 0)} tuple locks), a point-in-time read.`,
    `Nominal predicate-lock target slots: ${fmt(s.slots)} = ${s.formula}; rows are limited to twice that (${fmt(2 * s.slots)}). Targets use ${pct(fracTargets)}% and rows ${pct(fracRows)}%.`,
    isoLine,
    `Before the table fills, the server promotes tuple and page locks to a relation lock (max_pred_locks_per_relation ${fmt(cell(cap.max_pred_locks_per_relation) ?? 0)}, max_pred_locks_per_page ${fmt(cell(cap.max_pred_locks_per_page) ?? 0)}), which makes serialization failures more frequent; at the limit a transaction fails with 53200 and the max_pred_locks_per_transaction hint. SIReadLocks also outlive their transaction while overlapping read-write transactions run, so a snapshot can include locks of committed transactions.`,
  ].join(" ");
  return {
    severity: sev,
    category: "Capacity",
    title: `Serializable transactions hold ${pct(frac)}% of the predicate-lock table (${fmt(targets)} lock targets, ${fmt(rows)} rows, of ${fmt(s.slots)} target slots)`,
    anchor: "#lockcapacity",
    evidence,
    ...meta("pred_lock_headroom"),
  };
}

/** The report's "Lock-table capacity" rows (item / value); empty when the settings plane is absent. */
export function lockCapacityRows(a: Analysis): SqlRow[] {
  const cap = a.sql.lockCapacity?.[0];
  if (!cap) return [];
  const rows: SqlRow[] = [];
  const ls = lockSlots(cap);
  rows.push({
    item: "Nominal lock-table slots",
    value: ls ? `${fmt(ls.slots)} = ${ls.formula}` : "not computable: a setting was unreadable",
  });
  const rels = a.sql.lockRelations ?? [];
  if (rels.length) {
    const app = relationCounts(rels, "app");
    const all = relationCounts(rels, "all");
    rows.push({
      item: "Relations a whole-schema operation locks (application schemas)",
      value: `${fmt(app.locked)}: ${breakdown(app)}${ls ? `; ${pct(app.locked / ls.slots)}% of nominal` : ""}`,
    });
    rows.push({
      item: "Same, with the managed schemas",
      value: `${fmt(all.locked)}${ls ? `; ${pct(all.locked / ls.slots)}% of nominal` : ""}`,
    });
  }
  const ps = predSlots(cap);
  const p = a.sql.predLocks?.[0];
  if (ps)
    rows.push({
      item: "Nominal predicate-lock target slots",
      value: `${fmt(ps.slots)} = ${ps.formula}`,
    });
  if (p)
    rows.push({
      item: "SIReadLock rows now (distinct targets)",
      value: `${fmt(cell(p.siread_rows) ?? 0)} (${fmt(cell(p.targets) ?? 0)})`,
    });
  const iso = String(cap.default_isolation ?? "");
  const ov = String(cap.isolation_overrides ?? "").trim();
  if (iso) rows.push({ item: "default_transaction_isolation", value: ov ? `${iso}; ${ov}` : iso });
  const log = a.sql.lockTableLog;
  if (log)
    rows.push({
      item: "53200 errors in the server log",
      value: `${fmt(log.total)} (max_locks_per_transaction ${fmt(log.locks)}, max_pred_locks_per_transaction ${fmt(log.predLocks)})`,
    });
  return rows;
}

/** All three lock-table findings that the analysis supports (each skips when its plane is absent). */
export function lockTableFindings(a: Analysis): Finding[] {
  return [headroomFinding(a), exhaustedFinding(a), predFinding(a)].filter(
    (f): f is Finding => f != null,
  );
}
