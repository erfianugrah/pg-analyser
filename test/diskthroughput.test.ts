import { describe, expect, test } from "bun:test";
import { diskThroughputFinding } from "../src/diskthroughput.ts";
import { HEURISTICS, THRESHOLDS } from "../src/heuristics.ts";
import { buildPanels } from "../src/prometheus.ts";
import type { Analysis } from "../src/schemas.ts";
import { computeTrends } from "../src/trends.ts";

const DAY = 86400;
const MIB = 1048576;
const T0 = 1_700_000_000;

type Disk = NonNullable<Analysis["disk"]>;

const disk = (over: Partial<Disk> = {}): Disk => ({
  sizeGb: 100,
  iops: 3000,
  type: "gp3",
  throughputMibps: 125,
  usedBytes: 1,
  availBytes: 9,
  lastModifiedAt: null,
  modifiable: null,
  autoscale: null,
  ...over,
});

/** One sample every 6 hours; `mibps(i, t)` is the series value in MiB/s. */
function series(
  title: string,
  days: number,
  mibps: (i: number, t: number) => number,
  stepSec = DAY / 4,
) {
  const n = Math.floor((days * DAY) / stepSec) + 1;
  return {
    title,
    unit: "bytes",
    points: Array.from({ length: n }, (_, i) => {
      const t = T0 + i * stepSec;
      return { t, v: mibps(i, t) * MIB };
    }),
  };
}

const READ = "Disk read (bytes/s)";
const WRITE = "Disk write (bytes/s)";

/** An Analysis carrying only what the finding reads. */
const withDisk = (d: Disk | null, trends: ReturnType<typeof series>[]): Analysis =>
  ({ disk: d, trends }) as unknown as Analysis;

describe("diskThroughputFinding", () => {
  test("med when p95 of read+write sits at 80% or more of provisioned over the window", () => {
    // 121 samples; 12 of them (10%) at 60 + 50 = 110 MiB/s of 125, the rest 15 + 5.
    const hot = (i: number) => i % 10 === 0;
    const a = withDisk(disk(), [
      series(READ, 30, (i) => (hot(i) ? 60 : 15)),
      series(WRITE, 30, (i) => (hot(i) ? 50 : 5)),
    ]);
    const f = diskThroughputFinding(a);
    expect(f?.severity).toBe("med");
    expect(f?.category).toBe("Capacity");
    expect(f?.anchor).toBe("#trends");
    expect(f?.heuristicId).toBe("disk_throughput_high");
    expect(f?.title).toContain("Disk throughput");
    expect(f?.title).toContain("88% of provisioned");
    expect(f?.title).toContain("110/125 MiB/s");
    expect(f?.evidence).toContain("peak 110");
  });

  test("a short burst above the line is not sustained: p95 below 80% gives nothing", () => {
    // 3% of samples at 120 of 125, the rest at 20 -> p95 is 20.
    const a = withDisk(disk(), [
      series(READ, 30, (i) => (i % 33 === 0 ? 100 : 15)),
      series(WRITE, 30, (i) => (i % 33 === 0 ? 20 : 5)),
    ]);
    expect(diskThroughputFinding(a)).toBeNull();
  });

  test("the read and write series are summed, neither alone reaches the line", () => {
    const a = withDisk(disk(), [series(READ, 30, () => 60), series(WRITE, 30, () => 50)]);
    expect(diskThroughputFinding(a)?.severity).toBe("med");
  });

  test("the 80% boundary is inclusive and the unit is MiB/s, not MB/s", () => {
    const at = withDisk(disk(), [series(READ, 30, () => 60), series(WRITE, 30, () => 40)]);
    expect(diskThroughputFinding(at)?.severity).toBe("med"); // exactly 100 MiB/s of 125
    // 100 MB/s (1e6 bytes) is 95.4 MiB/s = 76% of 125 MiB/s: under the line.
    const flat = (title: string, bytesPerSec: number) => ({
      title,
      unit: "bytes",
      points: Array.from({ length: 121 }, (_, i) => ({ t: T0 + (i * DAY) / 4, v: bytesPerSec })),
    });
    const mb = withDisk(disk(), [flat(READ, 60e6), flat(WRITE, 40e6)]);
    expect(diskThroughputFinding(mb)).toBeNull();
  });

  test("silent without enough data (single snapshot, a day of points)", () => {
    expect(
      diskThroughputFinding(
        withDisk(disk(), [
          { title: READ, unit: "bytes", points: [{ t: T0, v: 200 * MIB }] },
          { title: WRITE, unit: "bytes", points: [{ t: T0, v: 200 * MIB }] },
        ]),
      ),
    ).toBeNull();
    const day = withDisk(disk(), [
      series(READ, 1, () => 100, 600),
      series(WRITE, 1, () => 100, 600),
    ]);
    expect(diskThroughputFinding(day)).toBeNull(); // 145 points but 1 day (< 3)
  });

  test("silent without a provisioned throughput: no disk plane, io2, or field absent", () => {
    const t = [series(READ, 30, () => 200), series(WRITE, 30, () => 200)];
    expect(diskThroughputFinding(withDisk(null, t))).toBeNull();
    expect(
      diskThroughputFinding(withDisk(disk({ type: "io2", throughputMibps: null }), t)),
    ).toBeNull();
    expect(diskThroughputFinding(withDisk(disk({ throughputMibps: null }), t))).toBeNull();
  });

  test("silent when one of the two series is missing", () => {
    expect(diskThroughputFinding(withDisk(disk(), [series(READ, 30, () => 200)]))).toBeNull();
    expect(diskThroughputFinding(withDisk(disk(), [series(WRITE, 30, () => 200)]))).toBeNull();
  });

  test("only timestamps present in both series are summed", () => {
    const r = series(READ, 30, () => 120);
    const w = series(WRITE, 30, () => 120);
    // Write series sampled at different instants: no shared timestamp, nothing to sum.
    const shifted = { ...w, points: w.points.map((p) => ({ ...p, t: p.t + 7 })) };
    expect(diskThroughputFinding(withDisk(disk(), [r, shifted]))).toBeNull();
  });

  test("a hot stretch that ended before the last 14 days is low and dated, not med", () => {
    // 30 days: the first 15 days at 110 MiB/s of 125, then 20 MiB/s.
    const total = (t: number) => (t < T0 + 15 * DAY ? 110 : 20);
    const a = withDisk(disk(), [
      series(READ, 30, (_, t) => total(t) - 10),
      series(WRITE, 30, () => 10),
    ]);
    const f = diskThroughputFinding(a);
    expect(f?.severity).toBe("low");
    expect(f?.title).toMatch(/earlier in the window/);
    expect(f?.title).toContain(`${THRESHOLDS.recentSignalDays}d`);
  });

  test("a regression confined to the last 14 days is med and graded on that stretch", () => {
    // 60 days at 20 MiB/s, then 115 MiB/s over the final 2 days. The whole-window
    // p95 is 20 (under 4% of samples are hot), so only the recent stretch (8 of
    // 57 samples hot) can fire it.
    const lastT = T0 + 60 * DAY;
    const total = (t: number) => (t > lastT - 2 * DAY ? 115 : 20);
    const a = withDisk(disk(), [
      series(READ, 60, (_, t) => total(t) - 15),
      series(WRITE, 60, () => 15),
    ]);
    const f = diskThroughputFinding(a);
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("last 14d");
    expect(f?.title).toContain("92% of provisioned");
  });

  test("evidence states what was and was not compared", () => {
    const f = diskThroughputFinding(
      withDisk(disk(), [series(READ, 30, () => 60), series(WRITE, 30, () => 50)]),
    );
    const ev = f?.evidence ?? "";
    expect(ev).toContain("every block device");
    expect(ev).toContain("compute size");
    expect(ev).toContain("not checked");
    expect(ev).toContain("the last 14 days of a 30-day window");
    // A window no longer than the recent stretch is graded whole.
    const short = diskThroughputFinding(
      withDisk(disk(), [series(READ, 10, () => 60), series(WRITE, 10, () => 50)]),
    );
    expect(short?.severity).toBe("med");
    expect(short?.title).toContain("over 10d");
    expect(short?.evidence).toContain("spanning 10 days;");
    expect(short?.evidence).not.toContain("whole-window");
  });

  test("above 100% of provisioned the card says a gp3 data volume cannot do that alone", () => {
    const f = diskThroughputFinding(
      withDisk(disk(), [series(READ, 30, () => 100), series(WRITE, 30, () => 60)]),
    );
    expect(f?.title).toContain("128% of provisioned");
    expect(f?.evidence).toMatch(/does not burst|cannot exceed/);
  });

  test("a volume change inside the graded stretch is named, since the limit may have differed", () => {
    const modified = new Date((T0 + 20 * DAY) * 1000).toISOString();
    const f = diskThroughputFinding(
      withDisk(disk({ lastModifiedAt: modified }), [
        series(READ, 30, () => 60),
        series(WRITE, 30, () => 50),
      ]),
    );
    expect(f?.evidence).toContain(modified.slice(0, 10));
    const quiet = diskThroughputFinding(
      withDisk(disk({ lastModifiedAt: new Date((T0 - 40 * DAY) * 1000).toISOString() }), [
        series(READ, 30, () => 60),
        series(WRITE, 30, () => 50),
      ]),
    );
    expect(quiet?.evidence).not.toContain("last modified");
    // A dated low is about the earlier stretch: a change inside the whole window counts.
    const early = (t: number) => (t < T0 + 15 * DAY ? 110 : 20);
    const low = diskThroughputFinding(
      withDisk(disk({ lastModifiedAt: new Date((T0 + 5 * DAY) * 1000).toISOString() }), [
        series(READ, 30, (_, t) => early(t) - 10),
        series(WRITE, 30, () => 10),
      ]),
    );
    expect(low?.severity).toBe("low");
    expect(low?.evidence).toContain("last modified");
  });
});

describe("wiring", () => {
  test("the catalogue entry names the real threshold, not a literal", () => {
    expect(THRESHOLDS.diskThroughputFrac).toBe(0.8);
    expect(HEURISTICS.disk_throughput_high?.plane).toBe("Storage");
  });

  test("the Prometheus path charts the same two series the store derives", () => {
    const byTitle = new Map(buildPanels("").map((p) => [p.title, p.query]));
    expect(byTitle.get(READ)).toBe("sum(rate(node_disk_read_bytes_total[5m]))");
    expect(byTitle.get(WRITE)).toBe("sum(rate(node_disk_written_bytes_total[5m]))");
    const scoped = new Map(
      buildPanels('supabase_project_ref="abc"').map((p) => [p.title, p.query]),
    );
    expect(scoped.get(READ)).toContain('supabase_project_ref="abc"');
  });

  test("the store derives both titles from the two counter families", () => {
    const s = (name: string, value: number) => ({ name, labels: { device: "nvme1n1" }, value });
    const snap = (ts: number, r: number, w: number) => ({
      ts,
      samples: [s("node_disk_read_bytes_total", r), s("node_disk_written_bytes_total", w)],
      scalars: {},
    });
    const out = computeTrends([snap(1000, 0, 0), snap(1100, 100 * MIB * 100, 50 * MIB * 100)]);
    const r = out.find((t) => t.title === READ);
    const w = out.find((t) => t.title === WRITE);
    expect(r?.points[0]?.v).toBeCloseTo(100 * MIB);
    expect(w?.points[0]?.v).toBeCloseTo(50 * MIB);
  });
});
