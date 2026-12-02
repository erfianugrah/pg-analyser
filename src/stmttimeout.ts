/**
 * Statements close to (or past) their statement_timeout (work-pg-analyser#46).
 *
 * Two signals, one story:
 *   - QUERIES.timeoutRisk (pg_stat_statements joined to the EFFECTIVE timeout of
 *     the role that ran the statement): statements whose slowest execution came
 *     within a fraction of the fuse. A cancelled statement never reaches
 *     pg_stat_statements, so this plane sees only the near-misses.
 *   - the server log ("canceling statement due to statement timeout", SQLSTATE
 *     57014 query_canceled), counted per day by parseTimeoutLog: the cancellations
 *     themselves, the stronger signal, available only when log files are readable
 *     (superuser tier, logging_collector on).
 *
 * Effective timeout, per the ALTER ROLE page: a database-and-role setting beats a
 * role setting, which beats a database setting, which beats an all-roles
 * setting; postgresql.conf is the fallback. The SQL applies that order (see the
 * query comment); it cannot see a session-level SET or a function-level SET.
 *
 * PRIVACY: the log parser keeps counts per day and per role only. The STATEMENT
 * line that follows an ERROR line (the query text) is never read.
 *
 * Both readers skip when the plane is absent (analysis.json from before the
 * plane) - an empty plane is "nothing near its timeout", an absent one is
 * "not measured", and only the first may say anything.
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import { analyserAppName, csvColumns, parseCsvFields, RE_CSV_START } from "./locklog.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

export type TimeoutLogSummary = NonNullable<Analysis["sql"]["timeoutLog"]>;

const MAX_DAYS = 31;
const MAX_USERS = 10;

const RE_CANCEL = /canceling statement due to statement timeout/;
// The ERROR line, not the STATEMENT line that repeats the query text after it:
// a query that quotes the phrase must not count as a cancellation.
const RE_ERROR = /\bERROR\b/;
const RE_DAY = /(\d{4}-\d{2}-\d{2})[ T]\d{2}:/;
// log_line_prefix with %u@%d (the common form) puts "role@database" before ERROR.
const RE_PREFIX_USER = /([A-Za-z0-9_.$-]+)@[A-Za-z0-9_.$-]+\s+(?:\[[^\]]*\]\s+)?ERROR\b/;

/**
 * Count statement-timeout cancellations in log text (csvlog or stderr, any mix).
 * Returns null when there is no such line; collect.ts then records a zero count
 * with the scan coverage, which says "looked and found none" and not "no logs".
 */
export function parseTimeoutLog(
  text: string,
  coverage: TimeoutLogSummary["coverage"],
): TimeoutLogSummary | null {
  if (!text) return null;
  const perDay = new Map<string, number>();
  const perUser = new Map<string, number>();
  let total = 0;
  const own = analyserAppName();
  for (const raw of text.split("\n")) {
    if (!RE_CANCEL.test(raw) || !RE_ERROR.test(raw)) continue;
    let user: string | null = null;
    if (RE_CSV_START.test(raw)) {
      const cols = csvColumns(parseCsvFields(raw));
      // The analyser's own sessions (amcheck probes run under their own
      // statement_timeout) are not the workload; app is known only when the
      // whole record is on this line.
      if (cols?.app === own) continue;
      user = cols?.user ?? null;
    } else {
      user = RE_PREFIX_USER.exec(raw)?.[1] ?? null;
    }
    total++;
    const day = RE_DAY.exec(raw)?.[1] ?? "unknown";
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
    if (user) perUser.set(user, (perUser.get(user) ?? 0) + 1);
  }
  if (total === 0) return null;
  return {
    total,
    days: [...perDay]
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .slice(0, MAX_DAYS)
      .map(([day, count]) => ({ day, count })),
    users: [...perUser]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_USERS)
      .map(([user, count]) => ({ user, count })),
    coverage,
  };
}

const cell = (v: unknown): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");
const fmtMs = (ms: number): string =>
  ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${fmt(ms)} ms`;

const SRC_TEXT: Record<string, string> = {
  server: "the server setting",
  database: "a database-level setting",
  role: "a role-level setting",
  "role in database": "a role-in-database setting",
  "all roles": "an all-roles setting",
};

function logEvidence(log: TimeoutLogSummary): string {
  const days = log.days.length;
  const worst = [...log.days].sort((a, b) => b.count - a.count)[0];
  const users = log.users.length
    ? ` Roles in the log lines: ${log.users.map((u) => `${u.user} (${fmt(u.count)})`).join(", ")}.`
    : "";
  const span = days === 1 ? "on 1 day" : `across ${days} day(s)`;
  const busiest = worst && days > 1 ? ` (busiest ${worst.day}: ${fmt(worst.count)})` : "";
  const how =
    log.coverage.method === "grep"
      ? `${log.coverage.bytesScanned != null ? `${fmt(log.coverage.bytesScanned / 1e6)} MB of ` : ""}the uncompressed server log files${log.coverage.truncated ? " (stopped at the read budget; older cancellations are not counted)" : ""}`
      : "the newest tails of the server log files";
  return `The server log records ${fmt(log.total)} statement-timeout cancellation(s) ${span}${busiest}, counted from ${how}. A cancelled statement never reaches pg_stat_statements, so this is the stronger signal.${users}`;
}

/**
 * The headroom / cancellation finding. One finding or none, two ids:
 *   statement_timeout_headroom      - pg_stat_statements rows near their timeout
 *                                     (log cancellations folded in as evidence)
 *   statement_timeout_cancellations - only the log shows cancellations
 */
export function timeoutRiskFinding(a: Analysis, winCaveat: string | null): Finding | null {
  const log = a.sql.timeoutLog;
  const cancels = log && log.total >= THRESHOLDS.timeoutCancelMin ? log : null;

  const rows = a.sql.timeoutRisk
    .map((r: SqlRow) => ({
      r,
      calls: cell(r.calls),
      mean: cell(r.mean_ms),
      max: cell(r.max_ms),
      timeout: cell(r.timeout_ms),
    }))
    .filter(
      (x) =>
        x.calls != null &&
        x.mean != null &&
        x.max != null &&
        x.timeout != null &&
        x.timeout > 0 &&
        x.calls >= THRESHOLDS.timeoutRiskMinCalls &&
        x.max >= THRESHOLDS.timeoutRiskMaxFrac * x.timeout,
    )
    .sort((p, q) => (q.max ?? 0) / (q.timeout ?? 1) - (p.max ?? 0) / (p.timeout ?? 1));

  if (rows.length === 0) {
    if (!cancels) return null;
    const busy = cancels.days.length >= 3 || cancels.total >= THRESHOLDS.timeoutCancelMedCount;
    return {
      severity: busy ? "med" : "low",
      category: "Performance",
      title: `${fmt(cancels.total)} statements were cancelled by statement_timeout (server log, ${cancels.days.length} day${cancels.days.length === 1 ? "" : "s"})`,
      anchor: "#timeoutrisk",
      evidence: logEvidence(cancels),
      ...meta("statement_timeout_cancellations"),
    };
  }

  const worst = rows[0]!;
  const nearMean = rows.filter(
    (x) => (x.mean ?? 0) >= THRESHOLDS.timeoutRiskMeanFrac * (x.timeout ?? Infinity),
  );
  // med: a statement that is slow on EVERY call (mean at half the fuse) is one
  // slow day from cancellation; cancellations in the log prove it already
  // happens. A short stats window caps the max-based grade at low (max since a
  // recent reset says little), but not the log's evidence.
  const strong = nearMean.length > 0 || cancels != null;
  const severity = strong && (cancels != null || !winCaveat) ? "med" : "low";

  const lines = rows.slice(0, 5).map((x) => {
    const src = SRC_TEXT[String(x.r.timeout_src)] ?? String(x.r.timeout_src);
    const who = x.r.role ? `role ${String(x.r.role)}` : "unknown role";
    const fn = x.r.rpc_fn ? ` via ${String(x.r.rpc_fn)}` : "";
    return `${String(x.r.query ?? "")}${fn}: ${fmt(x.calls ?? 0)} calls, mean ${fmtMs(x.mean ?? 0)}, max ${fmtMs(x.max ?? 0)} against a ${fmtMs(x.timeout ?? 0)} statement_timeout (${Math.round(((x.max ?? 0) / (x.timeout ?? 1)) * 100)}% of it; ${who}, from ${src})`;
  });
  const evidence = [
    `${rows.length > 5 ? `Closest 5 of ${rows.length}: ` : ""}${lines.join("; ")}.`,
    cancels ? logEvidence(cancels) : null,
    "The timeout is the effective one for that role (role-in-database, then role, then database, then all roles, then postgresql.conf); a session-level or function-level SET is not visible here.",
    winCaveat,
  ]
    .filter(Boolean)
    .join(" ");
  const pct = Math.round(((worst.max ?? 0) / (worst.timeout ?? 1)) * 100);
  return {
    severity,
    category: "Performance",
    title: `${rows.length}${a.sql.timeoutRisk.length >= 20 ? "+" : ""} ${rows.length === 1 ? "statement has" : "statements have"} run to ${pct}% of its statement_timeout (${fmtMs(worst.max ?? 0)} of ${fmtMs(worst.timeout ?? 0)})${cancels ? `; ${fmt(cancels.total)} cancellations in the log` : ""}`,
    anchor: "#timeoutrisk",
    evidence,
    ...meta("statement_timeout_headroom"),
  };
}
