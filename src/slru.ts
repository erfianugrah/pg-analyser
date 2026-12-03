/**
 * MultiXact SLRU cache misses (work-pg-analyser#58).
 *
 * A MultiXact ID stands in for a row's xmax when more than one transaction
 * locks the row at once; the member list lives in pg_multixact and is read
 * through two small SLRU caches, offsets and members. pg_stat_slru counts the
 * lookups served from the cache (blks_hit) and the pages read from the SLRU
 * file (blks_read, the OS cache included) per cache, since that row's own
 * stats_reset. QUERIES.slru carries the rows; the names differ by version
 * (PG15-16 MultiXactMember / MultiXactOffset, PG17+ multixact_member /
 * multixact_offset, verified on 15.20 and 17.11), see slruKind.
 *
 * The rule reports the signal only: miss ratio and reads per day on either
 * cache. The counters cannot tell MultiXacts created faster than the cache
 * pages roll over from old MultiXacts that rows still reference, so the
 * evidence puts two figures next to the misses that point at one or the other:
 *  - creation: every 8 kB offset page holds BLCKSZ / sizeof(MultiXactOffset) =
 *    2,048 MultiXact offsets (multixact.c, MULTIXACT_OFFSETS_PER_PAGE) and one
 *    page is zeroed per boundary the counter crosses, so zeroed offset pages x
 *    2,048 is about the number of MultiXacts created (measured 2026-12-03 on
 *    PG 17.11: 17 zeroed pages for 35,569 created, 11 for 23,019, both 2%
 *    under). It also counts pages zeroed while replaying WAL, so on a standby
 *    or after crash recovery it overstates what this node created.
 *  - age: the oldest relminmxid age already collected for multixact_wraparound.
 * The cache sizes are PG17+ server-start settings (multixact_member_buffers,
 * default 32 pages, and multixact_offset_buffers, 16); PG16 and earlier have
 * fixed sizes (16 member, 8 offset pages: NUM_MULTIXACTMEMBER_BUFFERS and
 * NUM_MULTIXACTOFFSET_BUFFERS in multixact.h, REL_15 and REL_16). The
 * remediation says to ask a managed platform about them; it does not claim
 * they are unavailable.
 *
 * Skips on an analysis.json without the plane, when no MultiXact row has a
 * stats_reset (no window, no rate), and when no cache has read at least
 * THRESHOLDS.slruMinReads pages (a rate from a handful of reads is noise).
 * A counter window under minStatsWindowDays caps the finding at low.
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Analysis, SqlRow } from "./schemas.ts";
import { fmtWindow, slruCaveat, slruKind, windowDaysSince } from "./statswindow.ts";

export { slruKind };

/** BLCKSZ / sizeof(MultiXactOffset) with the default 8 kB block: MultiXact IDs
 * recorded per offset page. */
const OFFSETS_PER_PAGE = 2048;
/** A rate is never computed over less than an hour of counters. */
const MIN_WINDOW_DAYS = 1 / 24;

const num = (v: unknown): number => {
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

type Cache = {
  /** The row's name as reported (version-specific spelling). */
  name: string;
  kind: "member" | "offset";
  reads: number;
  hits: number;
  zeroed: number;
  missPct: number;
  windowDays: number;
  readsPerDay: number;
  sev: "med" | "low" | null;
};

function readCache(r: SqlRow, collectedAt: unknown): Cache | null {
  const kind = slruKind(r.name);
  if (!kind) return null;
  const window = windowDaysSince(r.stats_reset, collectedAt);
  if (window == null) return null;
  const windowDays = Math.max(window, MIN_WINDOW_DAYS);
  const reads = num(r.blks_read);
  const hits = num(r.blks_hit);
  const total = reads + hits;
  const missPct = total > 0 ? (100 * reads) / total : 0;
  const readsPerDay = reads / windowDays;
  const sev =
    reads < THRESHOLDS.slruMinReads
      ? null
      : missPct >= THRESHOLDS.slruMissMedPct && readsPerDay >= THRESHOLDS.slruReadsMedPerDay
        ? "med"
        : missPct >= THRESHOLDS.slruMissLowPct && readsPerDay >= THRESHOLDS.slruReadsLowPerDay
          ? "low"
          : null;
  return {
    name: String(r.name),
    kind,
    reads,
    hits,
    zeroed: num(r.blks_zeroed),
    missPct,
    windowDays: window,
    readsPerDay,
    sev,
  };
}

const settingOf = (a: Analysis, name: string): string | null => {
  const v = (a.sql.pgSettings ?? []).find((r) => r.name === name)?.setting;
  return v == null ? null : String(v);
};

/** What is known about the cache sizes, or "" when the server version is not
 * known and no size setting was collected. */
function sizeNote(a: Analysis): string {
  const member = settingOf(a, "multixact_member_buffers");
  const offset = settingOf(a, "multixact_offset_buffers");
  if (member != null && offset != null)
    return ` Cache sizes: multixact_member_buffers=${member} and multixact_offset_buffers=${offset} (8 kB pages, server-start settings).`;
  const major = Number(String(settingOf(a, "server_version") ?? "").split(".")[0]);
  if (Number.isFinite(major) && major > 0 && major < 17)
    return " Cache sizes: fixed at 16 member and 8 offset pages (8 kB each) on PG16 and earlier; the size settings start at PG17.";
  return "";
}

function ageNote(a: Analysis): string {
  const rows = a.sql.multixactWraparound ?? [];
  const age = Math.max(0, ...rows.map((r) => num(r.mxid_age)));
  if (age <= 0)
    return " Oldest relminmxid age: no relminmxid age rows were collected, so the age of the MultiXacts rows still reference is not known here.";
  const pct = Math.max(0, ...rows.map((r) => num(r.pct_wraparound)));
  return ` Paired with the existing age figure: the oldest relminmxid age ${fmt(age)} (${pct}% of the 2 billion ceiling, see multixact_wraparound).`;
}

export function multixactSlruFinding(a: Analysis): Finding | null {
  const caches = (a.sql.slru ?? [])
    .map((r) => readCache(r, a.meta?.collectedAt))
    .filter((c): c is Cache => c != null);
  const hits = caches
    .filter((c) => c.sev != null)
    .sort(
      (p, q) =>
        (q.sev === "med" ? 1 : 0) - (p.sev === "med" ? 1 : 0) || q.readsPerDay - p.readsPerDay,
    );
  const worst = hits[0];
  if (!worst) return null;

  const caveat = slruCaveat(a);
  const severity = worst.sev === "med" && !caveat ? "med" : "low";

  const line = (c: Cache): string =>
    `${c.name}: ${fmt(c.reads)} reads of ${fmt(c.reads + c.hits)} accesses (${c.missPct.toFixed(1)}% miss), ${fmtM(c.readsPerDay)} reads/day over the ${fmtWindow(c.windowDays)} counter window${c.windowDays < MIN_WINDOW_DAYS ? " (rate taken over a 1 h minimum window)" : ""}`;
  const ordered = [...caches].sort(
    (p, q) => (p.kind === "member" ? -1 : 0) - (q.kind === "member" ? -1 : 0),
  );
  const offset = caches.find((c) => c.kind === "offset");
  const created =
    offset && offset.zeroed > 0
      ? ` MultiXact creation, derived: ${fmt(offset.zeroed)} offset pages zeroed x ${fmt(OFFSETS_PER_PAGE)} per page is about ${fmtM(offset.zeroed * OFFSETS_PER_PAGE)} MultiXacts over the window (${fmtM((offset.zeroed * OFFSETS_PER_PAGE) / Math.max(offset.windowDays, MIN_WINDOW_DAYS))} a day; the count also includes pages zeroed while replaying WAL).`
      : "";

  const evidence = [
    `${ordered.map(line).join("; ")}.`,
    created,
    ageNote(a),
    sizeNote(a),
    " A read happens when the MultiXact a lookup asks for is not among the cached pages: with many MultiXacts created, recent pages roll out of the cache, and old MultiXacts that rows still reference are not cached either. The counters do not say which; the creation figure and the relminmxid age above point at one or the other.",
    caveat ? ` ${caveat}` : "",
  ]
    .join("")
    .replace(/\s+/g, " ")
    .trim();

  return {
    severity,
    category: "Performance",
    title: `MultiXact SLRU cache misses: ${worst.missPct.toFixed(1)}% of ${worst.name} accesses read the page from the SLRU file (${fmtM(worst.readsPerDay)} reads/day)`,
    evidence,
    anchor: "#multixact",
    ...meta("multixact_slru_misses"),
  };
}
