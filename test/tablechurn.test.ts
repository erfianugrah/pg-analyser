import { describe, expect, test } from "bun:test";
import type { Analysis, SqlRow } from "../src/schemas.ts";
import { tableChurnFinding } from "../src/tablechurn.ts";

const withChurn = (tableChurn: SqlRow[]) => ({ sql: { tableChurn } }) as unknown as Analysis;

// Shapes from a 12-day stats window: a refresh that deletes and re-inserts a
// large table on every run, and two tables whose rows are updated ~70-90 times.
const refill: SqlRow = {
  table: "app.events",
  live_rows: 1_100_000,
  inserts: 84_600_000,
  updates: 0,
  hot_updates: 0,
  deletes: 83_500_000,
  total_bytes: 900_000_000,
};
const upserted: SqlRow = {
  table: "app.profiles",
  live_rows: 21_700,
  inserts: 20_000,
  updates: 1_940_000,
  hot_updates: 1_700_000,
  deletes: 0,
  total_bytes: 40_000_000,
};
const upserted2: SqlRow = {
  table: "app.devices",
  live_rows: 13_800,
  inserts: 13_800,
  updates: 990_000,
  hot_updates: 0,
  deletes: 0,
  total_bytes: 30_000_000,
};

describe("tableChurnFinding", () => {
  test("the three observed shapes fire over a 12 day window, worst first, with the pattern named", () => {
    const f = tableChurnFinding(withChurn([upserted2, refill, upserted]), 12, null);
    expect(f?.heuristicId).toBe("table_write_churn");
    // 153 writes per row / 12 days = 12.7 per day: under 4x the line (20), so low
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("3 tables are rewritten many times over");
    expect(f?.title).toContain("153 writes per live row, 12.7 per row per day");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("Over the 12.0 days stats window");
    expect(ev.indexOf("app.events")).toBeLessThan(ev.indexOf("app.profiles"));
    expect(ev).toContain("1,100,000 live rows, 84.6M inserts / 0 updates / 83.5M deletes");
    expect(ev).toContain("deletes (83.5M) are within 10% of inserts (84.6M)");
    expect(ev).toContain("refresh that deletes and re-inserts");
    expect(ev).toContain("updates dominate (1.9M updates on 21,700 live rows, 88% HOT)");
    expect(ev).toContain("IS DISTINCT FROM in ON CONFLICT DO UPDATE ... WHERE");
    expect(ev).toContain("none HOT");
    expect(f?.docUrl).toBe("https://erfi.dev/reference/postgres-redundant-writes/");
  });

  test("med at 4x the line, but only on a window long enough to trust", () => {
    const hot = { ...upserted2, updates: 5_000_000 }; // 363 per row, 30 per day over 12 days
    expect(tableChurnFinding(withChurn([hot]), 12, null)?.severity).toBe("med");
    expect(tableChurnFinding(withChurn([hot]), 12, "Low confidence: short window")?.severity).toBe(
      "low",
    );
  });

  test("a table under the line, or too small, stays out", () => {
    // 3 writes per row per day over 12 days
    const calm = { ...upserted, updates: 800_000, hot_updates: 0 };
    expect(tableChurnFinding(withChurn([calm]), 12, null)).toBeNull();
    // churny but tiny: few rows, small on disk, few total writes
    const tiny: SqlRow = {
      table: "app.queue_state",
      live_rows: 300,
      inserts: 300,
      updates: 90_000,
      hot_updates: 90_000,
      deletes: 0,
      total_bytes: 200_000,
    };
    expect(tableChurnFinding(withChurn([tiny]), 12, null)).toBeNull();
    // enough rows, but under 8 MB: only the 1M-write floor can admit it
    const small = { ...upserted, total_bytes: 2_000_000, updates: 800_000 };
    expect(
      tableChurnFinding(withChurn([{ ...small, updates: 1_940_000 }]), 12, null),
    ).not.toBeNull();
    expect(tableChurnFinding(withChurn([{ ...small, updates: 900_000 }]), 12, null)).toBeNull();
  });

  test("the same counters read as a rate only against their window", () => {
    // 90 writes per row: 7.5 per day over 12 days fires, 1.8 per day over 50 days does not
    expect(tableChurnFinding(withChurn([upserted]), 12, null)).not.toBeNull();
    expect(tableChurnFinding(withChurn([upserted]), 50, null)).toBeNull();
  });

  test("no plane: skipped, never a claim", () => {
    expect(tableChurnFinding(withChurn([]), 12, null)).toBeNull();
  });

  test("table counters never reset (window unknown): cumulative writes per row, low, no per-day rate", () => {
    // pg_stat_database.stats_reset NULL while pg_stat_statements was reset 15 min
    // earlier: the table counters are not 15 minutes old, so no rate is claimed.
    const f = tableChurnFinding(withChurn([refill, upserted]), null, null);
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("153 writes per live row; stats window unknown");
    expect(f?.title).not.toContain("per row per day");
    expect(f?.evidence).toContain("pg_stat_database.stats_reset is NULL");
    // under the cumulative line (5/day x 7 days = 35 per row): out
    const mild = { ...upserted, updates: 300_000 }; // ~15 per row
    expect(tableChurnFinding(withChurn([mild]), null, null)).toBeNull();
  });

  test("a 20-row result is a floor: the count says 20+", () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ ...upserted, table: `app.t${i}` }));
    expect(tableChurnFinding(withChurn(rows), 12, null)?.title).toContain("20+ tables");
  });
});
