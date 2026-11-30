import { describe, expect, test } from "bun:test";
import { parsePrometheus } from "../src/metrics.ts";

const SAMPLE = `# HELP node_load1 1m load average.
# TYPE node_load1 gauge
node_load1{supabase_project_ref="abc",service_type="db"} 0.42
node_vmstat_pgmajfault{supabase_project_ref="abc"} 1.98199931e+08
pg_stat_database_num_backends{supabase_project_ref="abc",server="localhost:5432"} 6
go_gc_duration_seconds{quantile="0"} NaN
node_filesystem_avail_bytes{device="/dev/nvme0n1",mountpoint="/data"} 7.444385792e+09
bare_metric_no_labels 123
`;

describe("parsePrometheus", () => {
  test("parses labelled + bare metrics", () => {
    const s = parsePrometheus(SAMPLE);
    const load = s.find((x) => x.name === "node_load1");
    expect(load?.value).toBe(0.42);
    expect(load?.labels.service_type).toBe("db");
  });

  test("parses scientific notation", () => {
    const s = parsePrometheus(SAMPLE);
    expect(s.find((x) => x.name === "node_vmstat_pgmajfault")?.value).toBe(198199931);
  });

  test("drops non-finite (NaN) samples", () => {
    const s = parsePrometheus(SAMPLE);
    expect(s.find((x) => x.name === "go_gc_duration_seconds")).toBeUndefined();
  });

  test("handles bare metric with no labels", () => {
    const s = parsePrometheus(SAMPLE);
    const bare = s.find((x) => x.name === "bare_metric_no_labels");
    expect(bare?.value).toBe(123);
    expect(bare?.labels).toEqual({});
  });

  test("skips comment lines", () => {
    const s = parsePrometheus(SAMPLE);
    expect(s.every((x) => !x.name.startsWith("#"))).toBe(true);
  });
});

describe("real fixture", () => {
  test("parses a captured 40KB metrics sample without throwing", async () => {
    const text = await Bun.file(`${import.meta.dir}/fixtures/metrics-sample.txt`).text();
    const s = parsePrometheus(text);
    expect(s.length).toBeGreaterThan(50);
    // every sample has a finite value + a name
    expect(s.every((x) => Number.isFinite(x.value) && x.name.length > 0)).toBe(true);
  });
});

describe("fixture anonymisation", () => {
  // A recapture must not reintroduce per-project infrastructure identifiers.
  test("metrics-sample.txt carries no AWS instance ids, private DNS names or real UUIDs", async () => {
    const text = await Bun.file(`${import.meta.dir}/fixtures/metrics-sample.txt`).text();
    expect(text).not.toMatch(/\bi-(?!0{16}a\b)[0-9a-f]{17}\b/);
    expect(text).not.toMatch(/\bip-\d+-\d+-\d+-\d+\.(?!example\.internal)/);
    expect(text).not.toMatch(/\bvol(?!0{16}[12]\b)[0-9a-f]{17}\b/);
    expect(text).not.toMatch(/compute\.internal|amazonaws\.com|arn:aws/);
    const uuids = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [];
    for (const u of uuids) expect(u).toBe("00000000-0000-0000-0000-000000000000");
  });
});
