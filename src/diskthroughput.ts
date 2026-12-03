/**
 * Disk throughput against the provisioned gp3 value (work-pg-analyser#59).
 *
 * disk_iops_high compares the LAST sample of the IOPS series with provisioned
 * IOPS. Throughput is a separate limit: a workload of large scans, bulk loads,
 * index builds and VACUUM can use all of a gp3 volume's MiB/s while IOPS sit
 * far below theirs, and the Observability "Disk IO balance" stat folds the two
 * into one number (the lower remaining balance of throughput and IOPS), so it
 * cannot say which one ran out. This reads the two byte-rate trend series
 * ("Disk read (bytes/s)" + "Disk write (bytes/s)", node_disk_*_bytes_total
 * rates, from the history store or Prometheus) and the provisioned
 * `throughput_mibps` of the Management API disk plane.
 *
 * What it compares, and what it does not:
 *   - Units: `throughput_mibps` is MiB/s (AWS documents gp3 throughput in
 *     MiB/s); bytes/s are divided by 1024^2, never 1e6.
 *   - Only the PROVISIONED value is the denominator. Effective throughput is
 *     the lower of the compute size's limit and the provisioned value (Supabase
 *     compute-and-disk docs), but the published per-size numbers are floors
 *     over every instance configuration of a size (the docs table renders
 *     `packages/shared-data/compute-disk-limits.ts`, "the actual limits of a
 *     given project can be higher"), the Management API call that carries the
 *     compute size is not collected, and no API field reports the instance
 *     type. So the compute limit is not checked, and the card says so. This
 *     can only under-report: a lower compute limit puts saturation higher than
 *     shown.
 *   - The series sum EVERY block device the metrics report (data and root
 *     volumes), so the figure can overstate the data volume's own load; the
 *     card says so, and says more when the p95 exceeds what a gp3 volume can do.
 *   - A sample is a mean rate over its interval (a 5m rate window on
 *     Prometheus, the gap between two snapshots on the store path): a burst
 *     shorter than that is invisible.
 *
 * Grading follows the repo's trend rules: sufficient() gates it (never from a
 * single snapshot); on a window longer than recentSignalDays the p95 that
 * decides is the one over that recent stretch (a 90-day window spans compute
 * and disk changes), and a hot stretch that is over is a dated low.
 *
 * Skipped without a provisioned `throughput_mibps` (no-PAT mode has no disk
 * plane; io2 has no such field - its throughput scales with IOPS), or when
 * either series is absent.
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Analysis } from "./schemas.ts";
import { type Point, sufficient, sustainedFrac, trendStat } from "./trendstats.ts";

export const DISK_READ_TITLE = "Disk read (bytes/s)";
export const DISK_WRITE_TITLE = "Disk write (bytes/s)";
const MIB = 1024 * 1024;

/** Read + write in MiB/s at the timestamps both series share, oldest first. */
function readPlusWriteMibps(a: Analysis): Point[] {
  const read = a.trends.find((t) => t.title === DISK_READ_TITLE)?.points ?? [];
  const write = new Map(
    (a.trends.find((t) => t.title === DISK_WRITE_TITLE)?.points ?? []).map((p) => [p.t, p.v]),
  );
  const out: Point[] = [];
  for (const p of read) {
    const w = write.get(p.t);
    if (w != null) out.push({ t: p.t, v: (p.v + w) / MIB });
  }
  return out;
}

const num = (n: number): string => (n >= 10 ? String(Math.round(n)) : n.toFixed(1));

export function diskThroughputFinding(a: Analysis): Finding | null {
  const provisioned = a.disk?.throughputMibps;
  if (!provisioned || provisioned <= 0) return null;
  const all = readPlusWriteMibps(a);
  if (!sufficient(all)) return null;

  const line = provisioned * THRESHOLDS.diskThroughputFrac;
  const win = trendStat(all);
  const last = all[all.length - 1];
  const first = all[0];
  if (!win || !last || !first) return null;

  // Judge the recent stretch when the window is longer than recentSignalDays
  // and that stretch has enough points of its own.
  const recentSec = THRESHOLDS.recentSignalDays * 86400;
  const recentPts =
    win.spanDays > THRESHOLDS.recentSignalDays ? all.filter((p) => last.t - p.t <= recentSec) : all;
  const onRecent = recentPts !== all && sufficient(recentPts);
  const seg = onRecent ? recentPts : all;
  const s = trendStat(seg);
  if (!s) return null;

  const hotNow = s.p95 >= line;
  const hotEarlier = onRecent && !hotNow && win.p95 >= line;
  if (!hotNow && !hotEarlier) return null;

  const pct = (v: number) => Math.round((v / provisioned) * 100);
  const scope = onRecent
    ? `the last ${THRESHOLDS.recentSignalDays}d`
    : `${Math.round(s.spanDays)}d`;
  const title = hotNow
    ? `Disk throughput at ${pct(s.p95)}% of provisioned (p95 ${num(s.p95)}/${provisioned} MiB/s over ${scope})`
    : `Disk throughput reached ${pct(win.p95)}% of provisioned earlier in the window (p95 ${num(win.p95)}/${provisioned} MiB/s over ${Math.round(win.spanDays)}d), not in the last ${THRESHOLDS.recentSignalDays}d (p95 ${num(s.p95)} MiB/s)`;

  const lineShare = Math.round(sustainedFrac(seg, line, ">=") * 100);
  const evidence = [
    `Read + write p95 ${num(s.p95)}, peak ${num(s.max)}, mean ${num(s.mean)} MiB/s over ${seg.length} samples spanning ${Math.round(s.spanDays)} days${onRecent ? ` (the last ${THRESHOLDS.recentSignalDays} days of a ${Math.round(win.spanDays)}-day window; whole-window p95 ${num(win.p95)})` : ""}; ${lineShare}% of samples at or above ${Math.round(THRESHOLDS.diskThroughputFrac * 100)}% of the provisioned ${provisioned} MiB/s.`,
    "The series sums every block device the metrics report (the data and root volumes), so it can overstate the data volume's own load. Each sample is a mean rate over its interval; a shorter burst is not visible.",
    "Compared with the provisioned gp3 throughput only. The compute size's own throughput limit was not checked: Supabase publishes per-size limits as floors that a project's instance can exceed, and pg-analyser does not collect the compute size. Effective throughput is the lower of the two, so a lower compute limit would put saturation higher than shown.",
    s.p95 > provisioned
      ? "The p95 is above the provisioned value. AWS documents that gp3 does not burst, so a data volume cannot exceed it alone: part of this I/O is on another device, or the provisioned value was different earlier in the window."
      : "",
    // The dated low is about the stretch before the recent one, so it checks the whole window.
    volumeChangeNote(a, hotNow ? seg : all),
  ]
    .filter(Boolean)
    .join(" ");

  return {
    severity: hotNow ? "med" : "low",
    category: "Capacity",
    title,
    anchor: "#trends",
    evidence,
    ...meta("disk_throughput_high"),
  };
}

/** The provisioned value is today's; a volume change inside the graded stretch
 * may have moved it, and the disk plane cannot say what it was before. */
function volumeChangeNote(a: Analysis, seg: Point[]): string {
  const raw = a.disk?.lastModifiedAt;
  const at = raw ? Date.parse(raw) / 1000 : Number.NaN;
  const from = seg[0]?.t;
  if (!Number.isFinite(at) || from == null || at < from) return "";
  return `The volume was last modified ${new Date(at * 1000).toISOString().slice(0, 10)}, inside this stretch; the provisioned throughput may have been different before then.`;
}
