/**
 * top_query_db_time: the single statement with the largest share of app query
 * time (topStatements is ordered by total_exec_time desc). Attribution (low)
 * by default - a dominant query is often a normal hot path. Med only when it
 * also has real per-call cost (a slow mean over at least
 * `topQueryEscalateMinCalls` calls: a plan or index problem, not a one-off
 * script) or dominates with real total time (a 44% share of an idle database,
 * 25 s of exec time in a week, measured, is not a MED). work-pg-analyser#67:
 * a DO block run once for 3.2 s was graded MED by the slow-mean branch alone.
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * `cronNote` is findings.ts's cronHistoricalNote, passed in so this module does
 * not import findings.ts back: a dominant statement that is a cron job whose
 * recent runs are cheap is a finished batch and stays attribution.
 */
export function topQueryFinding(
  a: Analysis,
  cronNote: (a: Analysis, row: SqlRow) => string | null,
): Finding | null {
  const top = a.sql.topStatements[0];
  if (!top || num(top.pct) < THRESHOLDS.topQueryDbTimePct) return null;
  const calls = num(top.calls);
  const oneOff = calls < THRESHOLDS.topQueryEscalateMinCalls;
  const expensive =
    (num(top.mean_ms) >= 50 && !oneOff) ||
    (num(top.pct) >= 3 * THRESHOLDS.topQueryDbTimePct &&
      num(top.total_ms) >= THRESHOLDS.topQueryEscalateMinTotalMs);
  const hist = cronNote(a, top);
  const oneOffNote = oneOff
    ? `It ran ${calls} time${calls === 1 ? "" : "s"} in the statistics window: a one-off (a migration, a script, a manual query), not a recurring cost, unless it is scheduled.`
    : null;
  return {
    severity: expensive && !hist ? "med" : "low",
    category: "Performance",
    // pct is over the app-workload set (sql.ts APP_QUERY: platform
    // housekeeping excluded), not all of pg_stat_statements.
    title: `One query is ${top.pct}% of app query time (${top.calls} calls, ${top.mean_ms}ms mean)`,
    anchor: "#outliers",
    evidence: [String(top.query ?? ""), oneOffNote, hist].filter(Boolean).join(" "),
    ...meta("top_query_db_time"),
  };
}
