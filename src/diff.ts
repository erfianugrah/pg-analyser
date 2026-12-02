/**
 * Compare two Analyses (a baseline and a current run) into a structured diff:
 * which findings appeared / resolved / changed severity, which tracked queries
 * regressed (matched by pg_stat_statements queryid), and how the headline
 * scalars moved. Pure - the CLI loads the two Analyses (from two report dirs or
 * the two most recent history-store snapshots) and renders the result.
 *
 * This is the "did my migration/index/tuning change actually help?" answer: it
 * reuses the deterministic deriveFindings pass on both sides, so a diff is
 * exactly the report's own ranking applied twice and subtracted.
 */

import {
  type IdleStat,
  MIN_WINDOW_CALLS,
  samplesByQueryId,
  type WindowReport,
  type WindowStat,
  windowReport,
} from "./diffwindow.ts";
import { type Category, deriveFindings, type Finding, type Severity } from "./findings.ts";
import type { Analysis } from "./schemas.ts";

/** Factor by which a query's mean exec time must grow to count as a regression. */
const REGRESSION_FACTOR = 1.5;
/** Ignore sub-millisecond queries - noise, and the factor explodes near zero. */
const REGRESSION_FLOOR_MS = 1;

export interface FindingDelta {
  appeared: Finding[];
  resolved: Finding[];
  changed: Array<{ title: string; category: Category; from: Severity; to: Severity }>;
  unchanged: number;
}

export interface QueryChange {
  queryid: string;
  query: string;
  /** Baseline cumulative mean (history up to run A). */
  fromMeanMs: number;
  /** basis "window": the mean over the window between the runs; "cumulative": run B's cumulative mean. */
  toMeanMs: number;
  factor: number;
  /** basis "window": calls in the window; "cumulative": run B's cumulative calls. */
  calls: number;
  basis: "window" | "cumulative";
  /** Window basis only: total time and shared blocks read in the window. */
  windowTotalMs?: number;
  windowBlksRead?: number | null;
}

export interface ScalarDelta {
  label: string;
  from: number | null;
  to: number | null;
  unit: string;
}

export interface AnalysisDiff {
  refA: string;
  refB: string;
  collectedA: string;
  collectedB: string;
  findings: FindingDelta;
  regressions: QueryChange[];
  improvements: QueryChange[];
  /** True when neither side carried a queryid (query-level diff unavailable). */
  queryIdUnavailable: boolean;
  /** Per-statement window activity between the two runs (work-pg-analyser#43). */
  queryWindow: WindowReport;
  scalars: ScalarDelta[];
}

/**
 * Stable identity for a finding across runs: category + heuristic id + the
 * title with all numbers normalized to '#'. Normalizing digits means the SAME
 * finding whose measured value moved ("Cache hit 92%" -> "88%") collapses to
 * one key, so it shows as a value change (via scalars), never as a spurious
 * resolve+appear pair. Distinct advisor lints share a heuristic id but differ
 * in title, so the title component keeps them apart.
 */
function stableKey(f: Finding): string {
  const title = f.title.replace(/\d[\d.,]*/g, "#");
  return `${f.category}|${f.heuristicId ?? ""}|${title}`;
}

function diffFindings(a: Analysis, b: Analysis): FindingDelta {
  const oldF = new Map(deriveFindings(a).map((f) => [stableKey(f), f]));
  const newF = new Map(deriveFindings(b).map((f) => [stableKey(f), f]));
  const appeared: Finding[] = [];
  const resolved: Finding[] = [];
  const changed: FindingDelta["changed"] = [];
  let unchanged = 0;
  for (const [k, f] of newF) if (!oldF.has(k)) appeared.push(f);
  for (const [k, f] of oldF) if (!newF.has(k)) resolved.push(f);
  for (const [k, nf] of newF) {
    const of = oldF.get(k);
    if (!of) continue;
    if (of.severity !== nf.severity)
      changed.push({ title: nf.title, category: nf.category, from: of.severity, to: nf.severity });
    else unchanged++;
  }
  return { appeared, resolved, changed, unchanged };
}

/**
 * Regressions / improvements by queryid. For a statement with usable counters
 * in both runs the comparison is the WINDOW mean (delta total / delta calls)
 * against the baseline's cumulative mean; cumulative means barely move on a
 * long-lived database. Statements with no usable window (reset between the
 * runs, calls went down, no total time) keep the old comparison of the two
 * cumulative means - see diffwindow.ts for the rules.
 */
function diffQueries(
  a: Analysis,
  b: Analysis,
): {
  regressions: QueryChange[];
  improvements: QueryChange[];
  unavailable: boolean;
  window: WindowReport;
} {
  const window = windowReport(a, b);
  if (window.basis === "unavailable")
    return { regressions: [], improvements: [], unavailable: true, window };
  const regressions: QueryChange[] = [];
  const improvements: QueryChange[] = [];
  const classify = (change: QueryChange) => {
    if (change.toMeanMs < REGRESSION_FLOOR_MS && change.fromMeanMs < REGRESSION_FLOOR_MS) return;
    if (change.factor >= REGRESSION_FACTOR) regressions.push(change);
    else if (change.factor <= 1 / REGRESSION_FACTOR) improvements.push(change);
  };
  const ratio = (from: number, to: number) => (from > 0 ? to / from : Number.POSITIVE_INFINITY);

  for (const w of window.active) {
    if (w.baselineMeanMs == null) continue;
    classify({
      queryid: w.queryid,
      query: w.query,
      fromMeanMs: w.baselineMeanMs,
      toMeanMs: w.windowMeanMs,
      factor: ratio(w.baselineMeanMs, w.windowMeanMs),
      calls: w.calls,
      basis: "window",
      windowTotalMs: w.totalMs,
      windowBlksRead: w.blksRead,
    });
  }
  const oldS = samplesByQueryId(a.sql);
  const newS = samplesByQueryId(b.sql);
  for (const id of window.cumulativeIds) {
    const o = oldS.get(id);
    const n = newS.get(id);
    if (!o || !n || o.meanMs == null || n.meanMs == null) continue;
    classify({
      queryid: id,
      query: n.query,
      fromMeanMs: o.meanMs,
      toMeanMs: n.meanMs,
      factor: ratio(o.meanMs, n.meanMs),
      calls: n.calls ?? 0,
      basis: "cumulative",
    });
  }
  regressions.sort((x, y) => y.factor - x.factor);
  improvements.sort((x, y) => x.factor - y.factor);
  return { regressions, improvements, unavailable: false, window };
}

function diffScalars(a: Analysis, b: Analysis): ScalarDelta[] {
  const fa = deriveFindings(a);
  const fb = deriveFindings(b);
  const count = (f: Finding[], s: Severity) => f.filter((x) => x.severity === s).length;
  return [
    { label: "High findings", from: count(fa, "high"), to: count(fb, "high"), unit: "" },
    { label: "Med findings", from: count(fa, "med"), to: count(fb, "med"), unit: "" },
    { label: "Low findings", from: count(fa, "low"), to: count(fb, "low"), unit: "" },
    { label: "Cache hit (table)", from: a.sql.cacheHitPct, to: b.sql.cacheHitPct, unit: "%" },
    { label: "Cache hit (index)", from: a.sql.indexHitPct, to: b.sql.indexHitPct, unit: "%" },
  ];
}

/** Compute the full diff of a baseline Analysis `a` against a current one `b`. */
export function computeDiff(a: Analysis, b: Analysis): AnalysisDiff {
  const q = diffQueries(a, b);
  return {
    refA: a.meta.ref,
    refB: b.meta.ref,
    collectedA: a.meta.collectedAt,
    collectedB: b.meta.collectedAt,
    findings: diffFindings(a, b),
    regressions: q.regressions,
    improvements: q.improvements,
    queryIdUnavailable: q.unavailable,
    queryWindow: q.window,
    scalars: diffScalars(a, b),
  };
}

const SEV_MARK: Record<Severity, string> = { high: "[H]", med: "[M]", low: "[L]" };

/** Render a diff as a plain-text report for the terminal / CI logs. */
export function renderDiffText(d: AnalysisDiff): string {
  const L: string[] = [];
  L.push(`pg-analyser diff: ${d.refA} @ ${d.collectedA}  ->  ${d.refB} @ ${d.collectedB}`);
  L.push("");

  const { appeared, resolved, changed, unchanged } = d.findings;
  if (!appeared.length && !resolved.length && !changed.length) {
    L.push(`Findings: no change (${unchanged} unchanged)`);
  } else {
    L.push(
      `Findings: +${appeared.length} new  -${resolved.length} resolved  ~${changed.length} severity-changed  =${unchanged} unchanged`,
    );
    for (const f of appeared) L.push(`  + NEW      ${SEV_MARK[f.severity]} ${f.title}`);
    for (const f of resolved) L.push(`  - RESOLVED ${SEV_MARK[f.severity]} ${f.title}`);
    for (const c of changed)
      L.push(`  ~ CHANGED  ${SEV_MARK[c.from]}->${SEV_MARK[c.to]} ${c.title}`);
  }
  L.push("");

  L.push(...renderQueryText(d));
  L.push("");

  L.push("Scalars:");
  for (const s of d.scalars) {
    const from = s.from == null ? "-" : `${s.from}${s.unit}`;
    const to = s.to == null ? "-" : `${s.to}${s.unit}`;
    const arrow = s.from != null && s.to != null && s.from !== s.to ? "  (changed)" : "";
    L.push(`  ${s.label.padEnd(20)} ${from} -> ${to}${arrow}`);
  }
  return L.join("\n");
}

const SHOWN_WINDOW_ROWS = 10;

const fmtMs = (ms: number): string =>
  ms >= 3_600_000
    ? `${(ms / 3_600_000).toFixed(1)}h`
    : ms >= 1000
      ? `${(ms / 1000).toFixed(1)}s`
      : `${Math.round(ms * 100) / 100}ms`;
const fmtInt = (n: number): string => Math.round(n).toLocaleString("en-US");
const fmtHours = (h: number | null): string =>
  h == null ? "an unknown span" : h >= 48 ? `${(h / 24).toFixed(1)} days` : `${h.toFixed(1)}h`;

function renderQueryText(d: AnalysisDiff): string[] {
  const L: string[] = [];
  const w = d.queryWindow;
  if (d.queryIdUnavailable) {
    L.push("Query regressions: n/a (no queryid captured - re-run analyze to enable)");
    return L;
  }

  if (w.basis === "window") {
    L.push(
      `Query activity in the window (${fmtHours(w.hours)} between the runs; pg_stat_statements counter deltas, ${fmtInt(w.matched)} statements in both runs):`,
    );
  } else {
    L.push(`Query activity in the window: not available - ${w.note}.`);
    L.push("  Falling back to the cumulative means of both runs, which move slowly.");
  }
  if (w.basis === "window" && w.note) L.push(`  note: ${w.note}`);
  if (w.basis === "window") {
    L.push(
      `  ${fmtInt(w.active.length)} called >= ${MIN_WINDOW_CALLS}x in the window, ${fmtInt(w.lowVolume)} called fewer times (not compared), ${fmtInt(w.idle.length)} not called at all`,
    );
    for (const s of w.active.slice(0, SHOWN_WINDOW_ROWS)) L.push(`  ${windowLine(s)}`);
    if (w.active.length > SHOWN_WINDOW_ROWS)
      L.push(`  ... ${w.active.length - SHOWN_WINDOW_ROWS} more called statements`);
    if (w.idle.length) {
      L.push(
        `Not called in the window (calls did not grow; ${fmtInt(w.idle.length)}, by cumulative time):`,
      );
      for (const s of w.idle.slice(0, SHOWN_WINDOW_ROWS)) L.push(`  ${idleLine(s)}`);
      if (w.idle.length > SHOWN_WINDOW_ROWS)
        L.push(`  ... ${w.idle.length - SHOWN_WINDOW_ROWS} more`);
    }
  }
  L.push("");

  const basis = w.basis === "window" ? "window mean vs baseline mean" : "cumulative mean";
  if (!d.regressions.length && !d.improvements.length) {
    L.push(`Query regressions: none (matched queries within +/-50% mean exec time, ${basis})`);
  } else {
    L.push(`Query changes (matched by queryid, ${basis}):`);
    for (const r of d.regressions) L.push(`  SLOWER x${r.factor.toFixed(1)}  ${changeLine(r)}`);
    for (const r of d.improvements)
      L.push(`  FASTER x${(1 / r.factor).toFixed(1)}  ${changeLine(r)}`);
  }
  return L;
}

function windowLine(s: WindowStat): string {
  const base = s.baselineMeanMs != null ? ` (baseline mean ${fmtMs(s.baselineMeanMs)})` : "";
  const blks = s.blksRead != null ? `, +${fmtInt(s.blksRead)} blocks read` : "";
  return `+${fmtInt(s.calls)} calls  ${fmtMs(s.totalMs)}  window mean ${fmtMs(s.windowMeanMs)}${base}${blks}  ${trunc(s.query)}`;
}

function idleLine(s: IdleStat): string {
  return `${fmtInt(s.calls)} calls total${s.totalMs != null ? `, ${fmtMs(s.totalMs)}` : ""}  ${trunc(s.query)}`;
}

function changeLine(r: QueryChange): string {
  if (r.basis === "cumulative")
    return `${r.fromMeanMs}ms -> ${r.toMeanMs}ms  (${r.calls} calls total, cumulative)  ${trunc(r.query)}`;
  const blks = r.windowBlksRead != null ? `, +${fmtInt(r.windowBlksRead)} blocks read` : "";
  return `${fmtMs(r.fromMeanMs)} baseline -> ${fmtMs(r.toMeanMs)} in the window  (${fmtInt(r.calls)} calls${r.windowTotalMs != null ? `, ${fmtMs(r.windowTotalMs)} total` : ""}${blks})  ${trunc(r.query)}`;
}

function trunc(s: string, n = 70): string {
  return s.length > n ? `${s.slice(0, n - 1)}...` : s;
}
