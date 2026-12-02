/**
 * Window deltas for the query diff (work-pg-analyser#43).
 *
 * pg_stat_statements counters are cumulative since the last reset, so the mean
 * of a statement barely moves between two runs of a long-lived database: a
 * statement that was 1 ms for a month and 50 ms since the migration still
 * reads ~1.1 ms. For a queryid present in both runs the difference of the two
 * counter readings is the activity in the window between the runs:
 *   delta calls, delta total time, window mean = delta total / delta calls,
 *   delta shared blocks read (queryIoStats rows only).
 * The window mean is what the regression test compares with the baseline's
 * cumulative mean (the history up to run A).
 *
 * Counters stop being comparable when pg_stat_statements was reset (or a
 * statement was evicted and re-entered) between the runs. Three signals, each
 * falling back to the old cumulative-mean comparison and saying so:
 *   - the pg_stat_statements_info reset instant (collectedAt - statsResetAge)
 *     differs between the runs: every statement falls back;
 *   - at least half of the matched statements (and at least 3) show fewer
 *     calls in B than in A: treated as a reset the instant check missed
 *     (e.g. an analysis without statsResetAge); every statement falls back;
 *   - one statement has calls_b < calls_a: that statement alone falls back.
 * A reset followed by MORE calls than the baseline count cannot be told apart
 * from a window by the counters alone; the reset instant is the guard for it.
 */
import { parseIntervalDays } from "./findings.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

/** Fewer calls than this in the window: the window mean is one or two samples. */
export const MIN_WINDOW_CALLS = 5;

const num = (v: unknown): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** One statement's counters as read from a run. null = column not collected. */
export interface Sample {
  query: string;
  calls: number | null;
  totalMs: number | null;
  meanMs: number | null;
  blksRead: number | null;
}

/**
 * Merge topStatements, topByCalls and queryIoStats rows by queryid. calls and
 * total time come from ONE row (topStatements first, then topByCalls, then
 * queryIoStats with total = mean x calls) so their ratio is the statement's
 * own; blocks read come from queryIoStats, which is the only plane with them.
 */
export function samplesByQueryId(sql: Analysis["sql"]): Map<string, Sample> {
  const out = new Map<string, Sample>();
  const ids = (rows: SqlRow[]) => rows.filter((r) => r.queryid != null && String(r.queryid) !== "");
  const io = new Map(ids(sql.queryIoStats).map((r) => [String(r.queryid), r]));
  const seen = new Set<string>();
  const add = (r: SqlRow, fromIo: boolean) => {
    const id = String(r.queryid);
    if (seen.has(id)) return;
    seen.add(id);
    const calls = num(r.calls);
    const mean = num(r.mean_ms);
    const total =
      num(r.total_ms) ?? (fromIo && calls != null && mean != null ? mean * calls : null);
    out.set(id, {
      query: String(r.query ?? ""),
      calls,
      totalMs: total,
      meanMs: mean,
      blksRead: num(io.get(id)?.shared_blks_read),
    });
  };
  for (const r of ids(sql.topStatements)) add(r, false);
  for (const r of ids(sql.topByCalls)) add(r, false);
  for (const r of ids(sql.queryIoStats)) add(r, true);
  return out;
}

export interface WindowStat {
  queryid: string;
  query: string;
  /** Calls in the window. */
  calls: number;
  /** Total execution time in the window. */
  totalMs: number;
  /** delta total / delta calls. */
  windowMeanMs: number;
  /** Baseline cumulative mean (the history up to run A). */
  baselineMeanMs: number | null;
  /** Shared blocks read in the window; null when a run has no queryIoStats row for it. */
  blksRead: number | null;
}

export interface IdleStat {
  queryid: string;
  query: string;
  /** Cumulative calls (identical in both runs). */
  calls: number;
  /** Cumulative total time at run B, when collected. */
  totalMs: number | null;
}

export interface WindowReport {
  basis: "window" | "cumulative" | "unavailable";
  /** Why the window was not used (basis cumulative), or a per-statement fallback count. */
  note: string | null;
  /** Hours between the two runs (collectedAt), null when a stamp does not parse. */
  hours: number | null;
  matched: number;
  /** Statements called in the window, busiest (delta total) first. */
  active: WindowStat[];
  /** Matched statements whose calls did not grow: not called in the window. */
  idle: IdleStat[];
  /** Called, but fewer than MIN_WINDOW_CALLS times: never flagged. */
  lowVolume: number;
  /** Statements that fell back to cumulative means on their own (calls went down). */
  fellBack: number;
  /** queryids to compare by cumulative mean (the pre-window behaviour). */
  cumulativeIds: string[];
}

/** The pg_stat_statements reset instant (ms since epoch), null when unknown. */
function resetInstantMs(a: Analysis): { ms: number; coarse: boolean } | null {
  const days = parseIntervalDays(a.sql.statsResetAge);
  const collected = Date.parse(a.meta.collectedAt);
  if (days == null || !Number.isFinite(collected)) return null;
  // parseIntervalDays counts a month as 30 days and a year as 365, so an age in
  // those units is only good to a few days.
  return { ms: collected - days * 86400_000, coarse: /mon|year/.test(a.sql.statsResetAge ?? "") };
}

function resetBetween(a: Analysis, b: Analysis): boolean {
  const ra = resetInstantMs(a);
  const rb = resetInstantMs(b);
  if (!ra || !rb) return false;
  const tolerance = ra.coarse || rb.coarse ? 3 * 86400_000 : 5 * 60_000;
  return Math.abs(rb.ms - ra.ms) > tolerance;
}

export function windowReport(a: Analysis, b: Analysis): WindowReport {
  const oldS = samplesByQueryId(a.sql);
  const newS = samplesByQueryId(b.sql);
  const hoursRaw = (Date.parse(b.meta.collectedAt) - Date.parse(a.meta.collectedAt)) / 3_600_000;
  const rep: WindowReport = {
    basis: "window",
    note: null,
    hours: Number.isFinite(hoursRaw) ? hoursRaw : null,
    matched: 0,
    active: [],
    idle: [],
    lowVolume: 0,
    fellBack: 0,
    cumulativeIds: [],
  };
  if (oldS.size === 0 && newS.size === 0) return { ...rep, basis: "unavailable" };

  const matched: Array<[string, Sample, Sample]> = [];
  for (const [id, n] of newS) {
    const o = oldS.get(id);
    if (o) matched.push([id, o, n]);
  }
  rep.matched = matched.length;

  const decreased = matched.filter(
    ([, o, n]) => o.calls != null && n.calls != null && n.calls < o.calls,
  );
  const resetInstant = resetBetween(a, b);
  const resetByCalls = decreased.length >= 3 && decreased.length * 2 >= matched.length;
  if (resetInstant || resetByCalls) {
    return {
      ...rep,
      basis: "cumulative",
      cumulativeIds: matched.map(([id]) => id),
      note: resetInstant
        ? "pg_stat_statements was reset between the runs (stats_reset moved), so counters are not comparable"
        : `${decreased.length} of ${matched.length} matched statements have fewer calls in the newer run, which means pg_stat_statements was reset between the runs`,
    };
  }

  for (const [id, o, n] of matched) {
    if (o.calls == null || n.calls == null) {
      rep.cumulativeIds.push(id);
      continue;
    }
    if (n.calls < o.calls) {
      rep.fellBack++;
      rep.cumulativeIds.push(id);
      continue;
    }
    const dCalls = n.calls - o.calls;
    if (dCalls === 0) {
      rep.idle.push({ queryid: id, query: n.query, calls: n.calls, totalMs: n.totalMs });
      continue;
    }
    if (o.totalMs == null || n.totalMs == null || n.totalMs < o.totalMs) {
      // No total time (or it went backwards: a reset of the time counter alone
      // is not possible, so treat it as unusable): this statement keeps the
      // cumulative comparison.
      rep.fellBack++;
      rep.cumulativeIds.push(id);
      continue;
    }
    if (dCalls < MIN_WINDOW_CALLS) {
      rep.lowVolume++;
      continue;
    }
    const dTotal = n.totalMs - o.totalMs;
    rep.active.push({
      queryid: id,
      query: n.query,
      calls: dCalls,
      totalMs: dTotal,
      windowMeanMs: dTotal / dCalls,
      baselineMeanMs: o.meanMs,
      blksRead:
        o.blksRead != null && n.blksRead != null && n.blksRead >= o.blksRead
          ? n.blksRead - o.blksRead
          : null,
    });
  }
  rep.active.sort((x, y) => y.totalMs - x.totalMs);
  rep.idle.sort((x, y) => (y.totalMs ?? 0) - (x.totalMs ?? 0));
  if (rep.fellBack > 0) {
    rep.note = `${rep.fellBack} statement${rep.fellBack === 1 ? "" : "s"} had no usable window (calls went down or no total time) and use cumulative means`;
  }
  return rep;
}
