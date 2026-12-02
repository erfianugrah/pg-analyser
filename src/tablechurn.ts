/**
 * Table write churn (work-pg-analyser#46): rows rewritten many times over.
 *
 * QUERIES.tableChurn carries pg_stat_user_tables counters (n_tup_ins / upd /
 * hot_upd / del against n_live_tup). The finding divides the writes by live rows
 * and by the stats window, because the counters are cumulative since the last
 * stats reset and a number without its window is not a rate.
 *
 * Two patterns say what is being rewritten:
 *   - deletes ~ inserts: the table is emptied and refilled (a refresh that
 *     deletes and re-inserts the same rows on every run);
 *   - updates dominate: the same rows are written again and again, often with
 *     identical values (a no-op upsert).
 * Neither can be proven from counters; the card names both and the check that
 * tells them apart. low_hot_update_ratio does not see this: updates that are
 * mostly HOT still rewrite the row and make dead tuples.
 *
 * The window is the TABLE counters' own (pg_stat_database.stats_reset), never
 * the pg_stat_statements age that statsWindowDays falls back to: the two are
 * reset separately, and a pgss reset 15 minutes before a run turned 155 writes
 * per row over ~12 days into "3,700 per row per day" on a live database
 * (2026-12-02). stats_reset NULL (never reset since initdb, or cleared by a
 * crash) leaves the window unknown: the finding then judges the cumulative
 * writes per row against the per-day line times a week and claims no rate.
 * Skips when the plane is absent (older analysis.json).
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

const cell = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");
const fmtM = (n: number): string =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(1)}M`
    : n >= 1e3
      ? `${(n / 1e3).toFixed(0)}k`
      : String(Math.round(n));

/** Deletes within this share of the inserts read as "emptied and refilled". */
const DELETE_REINSERT_TOLERANCE = 0.1;
/** Updates at or over this share of all writes read as "same rows rewritten". */
const UPDATE_DOMINANT_SHARE = 0.5;
const MAX_TABLES = 5;

type Churn = {
  table: string;
  live: number;
  ins: number;
  upd: number;
  hot: number;
  del: number;
  perRowPerDay: number;
  perRow: number;
};

/** days null = window unknown: compare the cumulative writes per row with
 * churnPerRowPerDay x minStatsWindowDays instead of a rate. */
function readRow(r: SqlRow, days: number | null): Churn | null {
  const live = cell(r.live_rows);
  const ins = cell(r.inserts);
  const upd = cell(r.updates);
  const del = cell(r.deletes);
  const writes = ins + upd + del;
  const bytes = cell(r.total_bytes);
  // Floors: a table of a few thousand rows that is rewritten constantly is a
  // queue or a state table, not a finding; so is a small one on disk.
  const big =
    (live >= THRESHOLDS.churnMinLiveRows && bytes >= THRESHOLDS.churnMinBytes) ||
    writes >= THRESHOLDS.churnMinTotalWrites;
  if (!big) return null;
  const perRow = writes / Math.max(live, 1);
  const perRowPerDay = days == null ? Number.NaN : perRow / days;
  if (days == null) {
    if (perRow < THRESHOLDS.churnPerRowPerDay * THRESHOLDS.minStatsWindowDays) return null;
  } else if (perRowPerDay < THRESHOLDS.churnPerRowPerDay) return null;
  return {
    table: String(r.table ?? ""),
    live,
    ins,
    upd,
    hot: cell(r.hot_updates),
    del,
    perRowPerDay,
    perRow,
  };
}

function pattern(c: Churn): string {
  const writes = c.ins + c.upd + c.del;
  const parts: string[] = [];
  if (c.ins > 0 && Math.abs(c.del - c.ins) / c.ins <= DELETE_REINSERT_TOLERANCE) {
    parts.push(
      `deletes (${fmtM(c.del)}) are within ${Math.round(DELETE_REINSERT_TOLERANCE * 100)}% of inserts (${fmtM(c.ins)}): the table is emptied and refilled, which reads as a refresh that deletes and re-inserts rows that did not change`,
    );
  }
  if (writes > 0 && c.upd / writes >= UPDATE_DOMINANT_SHARE) {
    parts.push(
      `updates dominate (${fmtM(c.upd)} updates on ${fmt(c.live)} live rows, ${c.hot > 0 ? `${Math.round((100 * c.hot) / c.upd)}% HOT` : "none HOT"}): the same rows are rewritten, so check for no-op upserts - a BEFORE UPDATE trigger that skips unchanged rows, or IS DISTINCT FROM in ON CONFLICT DO UPDATE ... WHERE`,
    );
  }
  return parts.length ? ` - ${parts.join("; ")}` : "";
}

/**
 * winDays: the table counters' window in days (parseIntervalDays of
 * sql.tableStatsResetAge), null when pg_stat_database.stats_reset is NULL.
 * winCaveat: the short-window caveat for THAT window, or null.
 */
export function tableChurnFinding(
  a: Analysis,
  winDays: number | null,
  winCaveat: string | null,
): Finding | null {
  if (a.sql.tableChurn.length === 0) return null;
  if (winDays != null && winDays <= 0) return null;
  // Rates over a stats window under an hour are meaningless; one hour is the floor.
  const days = winDays == null ? null : Math.max(winDays, 1 / 24);
  const hits = a.sql.tableChurn
    .map((r) => readRow(r, days))
    .filter((c): c is Churn => c != null)
    .sort((p, q) => (days == null ? q.perRow - p.perRow : q.perRowPerDay - p.perRowPerDay));
  if (hits.length === 0) return null;

  const worst = hits[0]!;
  const severity =
    days != null &&
    !winCaveat &&
    worst.perRowPerDay >= THRESHOLDS.churnPerRowPerDay * THRESHOLDS.churnMedMultiple
      ? "med"
      : "low";
  const rate = (c: Churn): string =>
    days == null ? "" : `, ${c.perRowPerDay.toFixed(1)} per row per day`;
  const lines = hits
    .slice(0, MAX_TABLES)
    .map(
      (c) =>
        `${c.table}: ${fmt(c.live)} live rows, ${fmtM(c.ins)} inserts / ${fmtM(c.upd)} updates / ${fmtM(c.del)} deletes = ${fmt(c.perRow)} writes per live row${rate(c)}${pattern(c)}`,
    );
  const windowLine =
    winDays == null
      ? `pg_stat_database.stats_reset is NULL, so the table counters run since the statistics were last cleared (initdb, or a crash), which this report cannot date; no per-day rate is claimed, and tables are listed when they reach ${THRESHOLDS.churnPerRowPerDay * THRESHOLDS.minStatsWindowDays} writes per live row (${THRESHOLDS.churnPerRowPerDay} a day for a week). Counters (n_live_tup is an estimate): `
      : `Over the ${winDays < 1 ? `${Math.round(winDays * 24)}h` : `${winDays.toFixed(1)} days`} stats window (table counters since pg_stat_database.stats_reset; n_live_tup is an estimate): `;
  const evidence = [
    `${windowLine}${lines.join("; ")}.`,
    hits.length > MAX_TABLES ? `${hits.length - MAX_TABLES} more table(s) over the line.` : null,
    "Every rewrite writes a new row version, WAL and index entries and leaves a dead tuple for vacuum, so write volume is paid per rewrite whether or not a value changed.",
    winCaveat,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    severity,
    category: "Performance",
    title: `${hits.length}${a.sql.tableChurn.length >= 20 ? "+" : ""} ${hits.length === 1 ? "table is" : "tables are"} rewritten many times over (worst: ${worst.perRow >= 10 ? fmt(worst.perRow) : worst.perRow.toFixed(1)} writes per live row${days == null ? "; stats window unknown" : `, ${worst.perRowPerDay.toFixed(1)} per row per day`})`,
    anchor: "#tablechurn",
    evidence,
    ...meta("table_write_churn"),
  };
}
