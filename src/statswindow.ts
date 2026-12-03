/**
 * Stats windows per counter family (work-pg-analyser#47).
 *
 * Each family of cumulative counters has its own reset, and they are reset
 * independently:
 *   - table counters (pg_stat_user_tables, pg_statio_*, pg_stat_database):
 *     pg_stat_database.stats_reset (pg_stat_reset());
 *   - statements: pg_stat_statements_info.stats_reset
 *     (pg_stat_statements_reset());
 *   - shared I/O (pg_stat_io, pg_stat_bgwriter): their stats_reset
 *     (pg_stat_reset_shared('io' / 'bgwriter')).
 * A live run (2026-12-02) had table counters since initdb (stats_reset NULL)
 * and statements + shared stats reset 15 minutes earlier; one shared window
 * gave the table findings a 15-minute window and the statement findings a
 * 12-day one. Each finding now reads the window of the counters it uses.
 *
 * pg_stat_database.stats_reset NULL means the table counters were never
 * reset by pg_stat_reset() (they run since initdb, or since stats were lost on
 * an unclean stop), so the report cannot date them. tableWindow then falls
 * back to the statement age and marks itself inexact; callers that turn
 * counters into rates (table_write_churn) must not use an inexact window.
 */
import { THRESHOLDS } from "./heuristics.ts";
import type { Analysis } from "./schemas.ts";

/**
 * Parse a Postgres interval text ('16:31:12', '3 days 04:05:06', '1 day',
 * '2 mons 5 days') into fractional days. Returns null when absent/unparseable
 * so callers can distinguish "no window" from "zero window".
 */
export function parseIntervalDays(text: string | null | undefined): number | null {
  if (!text) return null;
  let days = 0;
  let matched = false;
  const yr = text.match(/(\d+)\s+years?/);
  if (yr?.[1]) {
    days += Number(yr[1]) * 365;
    matched = true;
  }
  const mon = text.match(/(\d+)\s+mons?/);
  if (mon?.[1]) {
    days += Number(mon[1]) * 30;
    matched = true;
  }
  const d = text.match(/(\d+)\s+days?/);
  if (d?.[1]) {
    days += Number(d[1]);
    matched = true;
  }
  const hms = text.match(/(\d{1,2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (hms?.[1] && hms[2] && hms[3]) {
    days += (Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3])) / 86400;
    matched = true;
  }
  return matched ? days : null;
}

export type TableWindow = { days: number; exact: boolean } | null;

/** Table-counter window: exact from pg_stat_database.stats_reset, else the
 * statement age as an inexact stand-in, else null. */
export function tableWindow(a: Analysis): TableWindow {
  const t = parseIntervalDays(a.sql.tableStatsResetAge);
  if (t != null) return { days: t, exact: true };
  const s = parseIntervalDays(a.sql.statsResetAge);
  return s == null ? null : { days: s, exact: false };
}

/** pg_stat_statements window (pg_stat_statements_info.stats_reset age). */
export function stmtWindowDays(a: Analysis): number | null {
  return parseIntervalDays(a.sql.statsResetAge);
}

/** Days between a Postgres timestamptz text (a stats_reset, e.g.
 * "2026-12-02 11:59:24.77+00") and the collection time; null when either is
 * missing or unparseable, or the reset is in the future. */
export function windowDaysSince(reset: unknown, collectedAt: unknown): number | null {
  if (reset == null) return null;
  const at = Date.parse(String(collectedAt ?? ""));
  // timestamptz text -> ISO 8601
  const iso = String(reset)
    .replace(" ", "T")
    .replace(/([+-]\d{2})$/, "$1:00");
  const r = Date.parse(iso);
  if (!Number.isFinite(at) || !Number.isFinite(r) || at < r) return null;
  return (at - r) / 86_400_000;
}

/** Shared I/O window: collectedAt minus pg_stat_bgwriter.stats_reset. */
export function ioWindowDays(a: Analysis): number | null {
  return windowDaysSince(a.sql.bgwriter?.[0]?.stats_reset, a.meta?.collectedAt);
}

/** Which MultiXact cache a pg_stat_slru row is: PG15-16 name them
 * "MultiXactMember" / "MultiXactOffset", PG17+ "multixact_member" /
 * "multixact_offset" (verified on 15.20 and 17.11 containers), so compare
 * lower-cased without underscores. null for every other SLRU. */
export function slruKind(name: unknown): "member" | "offset" | null {
  const n = String(name).toLowerCase().replace(/_/g, "");
  return n === "multixactmember" ? "member" : n === "multixactoffset" ? "offset" : null;
}

/** pg_stat_slru window: the shorter of the two MultiXact rows' own windows
 * (pg_stat_reset_slru resets one row at a time, so each carries its own
 * stats_reset; the shorter is the conservative one for a caveat), null when
 * neither has a stats_reset. */
export function slruWindowDays(a: Analysis): number | null {
  const days = (a.sql.slru ?? [])
    .filter((r) => slruKind(r.name) != null)
    .map((r) => windowDaysSince(r.stats_reset, a.meta?.collectedAt))
    .filter((d): d is number => d != null);
  return days.length ? Math.min(...days) : null;
}

/** "~40min" / "~5h" / "~2.3d" (under an hour, minutes: "~0h" says nothing). */
export function fmtWindow(days: number): string {
  if (days * 24 < 1) return `~${Math.max(1, Math.round(days * 1440))}min`;
  return days < 1 ? `~${Math.round(days * 24)}h` : `~${days.toFixed(1)}d`;
}

const short = (d: number | null): d is number => d != null && d < THRESHOLDS.minStatsWindowDays;
const tail = `(< ${THRESHOLDS.minStatsWindowDays}d); re-check after a full workload cycle before acting.`;

/** Low-confidence caveat for findings built on table counters, or null. */
export function tableCaveat(a: Analysis): string | null {
  const w = tableWindow(a);
  if (!w || !short(w.days)) return null;
  return w.exact
    ? `Low confidence: counters have only accumulated for ${fmtWindow(w.days)} ${tail}`
    : `Low confidence: pg_stat_database.stats_reset is unset, so the table counters cannot be dated; the pg_stat_statements window (${fmtWindow(w.days)}) is used in its place ${tail}`;
}

/** Low-confidence caveat for findings built on pg_stat_statements, or null. */
export function stmtCaveat(a: Analysis): string | null {
  const d = stmtWindowDays(a);
  if (!short(d)) return null;
  return `Low confidence: pg_stat_statements has only accumulated for ${fmtWindow(d)} ${tail}`;
}

/** Low-confidence caveat for findings built on pg_stat_slru, or null. */
export function slruCaveat(a: Analysis): string | null {
  const d = slruWindowDays(a);
  if (!short(d)) return null;
  return `Low confidence: pg_stat_slru has only accumulated for ${fmtWindow(d)} ${tail}`;
}

/** Low-confidence caveat for findings built on pg_stat_io / pg_stat_bgwriter, or null. */
export function ioCaveat(a: Analysis): string | null {
  const d = ioWindowDays(a);
  if (!short(d)) return null;
  return `Low confidence: the shared I/O statistics have only accumulated for ${fmtWindow(d)} ${tail}`;
}
