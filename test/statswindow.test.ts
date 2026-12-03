import { describe, expect, test } from "bun:test";
import type { Analysis, SqlRow } from "../src/schemas.ts";
import {
  fmtWindow,
  ioWindowDays,
  stmtCaveat,
  stmtWindowDays,
  tableCaveat,
  tableWindow,
} from "../src/statswindow.ts";

// Each counter family has its own reset (work-pg-analyser#47): table counters
// (pg_stat_database.stats_reset), statements (pg_stat_statements_info) and the
// shared I/O stats (pg_stat_bgwriter.stats_reset, reset with pg_stat_io by
// pg_stat_reset_shared). A live run on 2026-12-02 had table counters from
// initdb (stats_reset NULL), statements and shared stats reset 15 minutes
// earlier, and the single shared window mixed them up.
const COLLECTED = "2026-12-02T12:15:00Z";
const mk = (sql: Record<string, unknown>) =>
  ({ meta: { collectedAt: COLLECTED }, sql: { bgwriter: [], ...sql } }) as unknown as Analysis;

describe("per-family stats windows", () => {
  test("table window is exact when pg_stat_database.stats_reset is set", () => {
    const w = tableWindow(mk({ tableStatsResetAge: "12 days", statsResetAge: "00:15:00" }));
    expect(w?.exact).toBe(true);
    expect(w?.days).toBeCloseTo(12, 5);
  });

  test("table window falls back to the statement age, marked inexact", () => {
    const w = tableWindow(mk({ tableStatsResetAge: null, statsResetAge: "40 days" }));
    expect(w?.exact).toBe(false);
    expect(w?.days).toBeCloseTo(40, 5);
    expect(tableWindow(mk({ tableStatsResetAge: null, statsResetAge: null }))).toBeNull();
  });

  test("statement window is the pg_stat_statements age only", () => {
    expect(
      stmtWindowDays(mk({ tableStatsResetAge: "12 days", statsResetAge: "00:15:00" })),
    ).toBeCloseTo(15 / 1440, 5);
    expect(stmtWindowDays(mk({ tableStatsResetAge: "12 days", statsResetAge: null }))).toBeNull();
  });

  test("io window is collectedAt minus pg_stat_bgwriter.stats_reset", () => {
    const a = mk({ bgwriter: [{ stats_reset: "2026-12-02 12:00:00+00" } as SqlRow] });
    expect(ioWindowDays(a)).toBeCloseTo(15 / 1440, 4);
    expect(ioWindowDays(mk({}))).toBeNull();
    expect(ioWindowDays(mk({ bgwriter: [{ stats_reset: null } as SqlRow] }))).toBeNull();
  });

  test("caveats follow their own family", () => {
    const a = mk({ tableStatsResetAge: "12 days", statsResetAge: "00:15:00" });
    expect(tableCaveat(a)).toBeNull();
    expect(stmtCaveat(a)).toContain("pg_stat_statements");
    expect(stmtCaveat(mk({ tableStatsResetAge: "1 day", statsResetAge: "12 days" }))).toBeNull();
  });

  test("an inexact table window says the table counters cannot be dated", () => {
    const c = tableCaveat(mk({ tableStatsResetAge: null, statsResetAge: "00:15:00" }));
    expect(c).toContain("pg_stat_database.stats_reset is unset");
    expect(c).toContain("pg_stat_statements");
  });
});

describe("fmtWindow", () => {
  test("minutes under an hour, hours under a day, days after", () => {
    expect(fmtWindow(34 / 1440)).toBe("~34min");
    expect(fmtWindow(0)).toBe("~1min");
    expect(fmtWindow(5 / 24)).toBe("~5h");
    expect(fmtWindow(2.34)).toBe("~2.3d");
  });
});
