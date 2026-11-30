import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BenchOptions, runBench } from "../src/bench.ts";
import { HistoryStore } from "../src/store.ts";

// A fake pgbench (no database, no network): answers --version and writes a
// per-transaction log next to --log-prefix like the real one does.
const FAKE_PGBENCH = `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "--version" ]; then echo "pgbench (PostgreSQL) 16.0"; exit 0; fi
done
prefix=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--log-prefix" ]; then prefix="$2"; fi
  shift
done
if [ -n "$prefix" ]; then
  printf '0 1 1000 0 1175850568 1\\n0 2 2000 0 1175850568 2\\n' > "$prefix.4242"
fi
echo "tps = 100.0 (without initial connection time)"
`;

let dir: string;
let oldEnv: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "bench-order-"));
  const bin = join(dir, "pgbench");
  writeFileSync(bin, FAKE_PGBENCH);
  chmodSync(bin, 0o755);
  oldEnv = process.env.PG_ANALYSER_PGBENCH;
  process.env.PG_ANALYSER_PGBENCH = bin;
});

afterAll(() => {
  if (oldEnv === undefined) delete process.env.PG_ANALYSER_PGBENCH;
  else process.env.PG_ANALYSER_PGBENCH = oldEnv;
  rmSync(dir, { recursive: true, force: true });
});

const opts = (over: Partial<BenchOptions> = {}): BenchOptions => ({
  dbUrl: "postgres://u:p@localhost:5432/db",
  ref: "r",
  scripts: [],
  builtin: "tpcb-like",
  scale: 1,
  init: false,
  yes: true,
  clients: 1,
  timeS: 1,
  warmupS: 0,
  runs: 1,
  protocol: "simple",
  resetStats: true,
  json: false,
  ...over,
});

describe("bench --reset-stats ordering", () => {
  test("pg_settings capture runs BEFORE pg_stat_statements_reset, so it is outside the window", async () => {
    const queries: string[] = [];
    const runner = {
      run: async (q: string) => {
        queries.push(q);
        return q.includes("pg_settings") ? [{ name: "work_mem", setting: "4MB" }] : [];
      },
      close: async () => {},
    };
    const store = HistoryStore.open(":memory:");
    await runBench(opts(), store, () => runner as never);
    const reset = queries.findIndex((q) => q.includes("pg_stat_statements_reset"));
    const gucs = queries.map((q, i) => (q.includes("pg_settings") ? i : -1)).filter((i) => i >= 0);
    expect(reset).toBeGreaterThanOrEqual(0);
    expect(gucs.length).toBe(2); // before + after
    // the "before" capture precedes the reset; nothing is captured between reset and the runs
    expect(gucs[0]).toBeLessThan(reset);
  });
});
