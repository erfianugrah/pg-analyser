import { describe, expect, test } from "bun:test";
import { computeDiff, renderDiffText } from "../src/diff.ts";
import type { Analysis } from "../src/schemas.ts";

function base(ref = "r", collectedAt = "2026-01-01T00:00:00Z"): Analysis {
  return {
    meta: {
      ref,
      name: "n",
      region: "eu",
      status: "ACTIVE_HEALTHY",
      pgVersion: "17",
      createdAt: "x",
      collectedAt,
      sbperfVersion: "t",
      sqlSource: "read-only",
      logProbe: null,
    },
    health: [],
    disk: null,
    pgConfig: null,
    pooler: null,
    backups: null,
    upgrade: null,
    functions: [],
    functionStats: [],
    buckets: [],
    security: null,
    dataApi: null,
    advisors: { performance: [], security: [] },
    apiCounts: [],
    sql: {
      dbSize: null,
      cacheHitPct: null,
      indexHitPct: null,
      cacheBlocksAccessed: null,
      statementsDealloc: null,
      tableStatsResetAge: null,
      statsResetAge: null,
      pgSettings: [],
      topStatements: [],
      topByCalls: [],
      queryIoStats: [],
      biggestTables: [],
      indexStats: [],
      duplicateIndexes: [],
      rlsUnindexed: [],
      seqScanHeavy: [],
      bloat: [],
      trafficProfile: [],
      tableIoStats: [],
      deadTuples: [],
      txidWraparound: [],
      databaseFreezeAge: [],
      multixactWraparound: [],
      neverVacuumed: [],
      fkUnindexed: [],
      dataApiGrants: [],
      invalidIndexes: [],
      managedNoPk: [],
      topByWal: [],
      visibilityMap: [],
      hotUpdates: [],
      tableChurn: [],
      configState: [],
      fileSettings: [],
      timeoutRisk: [],
      vectorStatements: [],
      collationDb: [],
      collationObjects: [],
      collationDefaultIndexes: [],
      lockCapacity: [],
      lockRelations: [],
      predLocks: [],
      publicSchemaCreate: [],
      secdefTriggerFns: [],
      replicationSlots: [],
      preparedXacts: [],
      xminHolders: [],
      replicationXmin: [],
      replicationStandbys: [],
      replicaGucs: [],
      antiWraparoundVacuums: [],
      rlsPolicies: [],
      rlsPolicyDeps: [],
      connections: [],
      roleStats: [],
      roleConfig: [],
      privilegedRoles: [],
      extensionAnonTables: [],
      rpcSerializationFns: [],
      longRunning: [],
      locks: [],
      blocking: [],
      storageUsage: [],
      extensions: [],
      unindexedVectors: [],
      vectorIndexes: [],
      ioByBackend: [],
      bgwriter: [],
      slru: [],
      fkParentUpdates: [],
      jitTopStatements: [],
      checkpointer: [],
      sequenceExhaustion: [],
      walArchiving: [],
      hbaRules: [],
      authAudit: [],
      authMfa: [],
      cronJobs: [],
      waitSamples: [],
      lockWave: null,
      freezeLog: null,
      restartLog: null,
      timeoutLog: null,
      corruptionLog: null,
      collationLog: null,
      lockTableLog: null,
      dbSizeBytes: null,
      bloatExact: [],
      indexAdvisor: [],
      unloggedTables: [],
      checksumFailures: [],
      walDirSize: [],
      sizeGap: [],
      orphanFiles: [],
      amcheckIndex: [],
      amcheckHeap: [],
    },
    metrics: { available: false, samples: [] },
    trends: [],
    contentionEpisodes: [],
    replicas: [],
    sync: null,
    narrative: null,
    errors: [],
  };
}

describe("computeDiff - findings delta", () => {
  test("a new finding appears", () => {
    const a = base();
    const b = base();
    b.sql.cacheHitPct = 80; // triggers a cache-hit finding
    const d = computeDiff(a, b);
    expect(d.findings.appeared.some((f) => f.title.includes("Cache hit"))).toBe(true);
    expect(d.findings.resolved).toHaveLength(0);
  });

  test("a resolved finding is reported", () => {
    const a = base();
    a.sql.cacheHitPct = 80;
    const b = base();
    b.sql.cacheHitPct = 99.9;
    const d = computeDiff(a, b);
    expect(d.findings.resolved.some((f) => f.title.includes("Cache hit"))).toBe(true);
    expect(d.findings.appeared).toHaveLength(0);
  });

  test("same finding with a moved value is NOT appeared+resolved (number-normalized key)", () => {
    const a = base();
    a.sql.cacheHitPct = 80;
    const b = base();
    b.sql.cacheHitPct = 85; // still below target, same finding, different number
    const d = computeDiff(a, b);
    expect(d.findings.appeared).toHaveLength(0);
    expect(d.findings.resolved).toHaveLength(0);
    // both are "med" so it's unchanged (value delta shows via scalars)
    expect(d.findings.unchanged).toBeGreaterThanOrEqual(1);
  });

  test("severity change is reported as changed, not appeared+resolved", () => {
    // network restriction open (med) -> use security plane to flip severity is
    // hard; instead use a disk-fill projection whose severity depends on days.
    // Simpler: assert the changed bucket exists via a crafted pair on advisors.
    const a = base();
    a.advisors.security = [{ name: "rls_disabled", title: "RLS disabled", level: "WARN" }];
    const b = base();
    b.advisors.security = [{ name: "rls_disabled", title: "RLS disabled", level: "ERROR" }];
    const d = computeDiff(a, b);
    expect(d.findings.changed.some((c) => c.from === "med" && c.to === "high")).toBe(true);
    expect(d.findings.appeared).toHaveLength(0);
    expect(d.findings.resolved).toHaveLength(0);
  });
});

// Realistic shape: pg_stat_statements counters are cumulative, so run B's calls
// and total_ms include everything in run A. mean_ms is total / calls, rounded.
const stmt = (queryid: string, calls: number, totalMs: number, query = "select 1") => ({
  queryid,
  calls,
  total_ms: totalMs,
  mean_ms: Math.round((totalMs / calls) * 100) / 100,
  query,
});
const withStmts = (rows: ReturnType<typeof stmt>[], collectedAt = "2026-01-01T00:00:00Z") => {
  const a = base("r", collectedAt);
  a.sql.topStatements = rows;
  return a;
};

describe("computeDiff - query regressions (by queryid, window deltas)", () => {
  test("the WINDOW mean decides: a month of 1 ms then 50 ms barely moves the cumulative mean", () => {
    // A: 100k calls at 1 ms = 100 s. Window: 1000 calls at 50 ms = 50 s.
    // B cumulative mean = 150 s / 101k = 1.49 ms (x1.49 - under the 1.5x line).
    const a = withStmts([stmt("111", 100_000, 100_000)]);
    const b = withStmts([stmt("111", 101_000, 150_000)], "2026-01-02T00:00:00Z");
    const d = computeDiff(a, b);
    expect(d.queryWindow.basis).toBe("window");
    expect(d.regressions).toHaveLength(1);
    const r = d.regressions[0]!;
    expect(r.basis).toBe("window");
    expect(r.calls).toBe(1000);
    expect(r.fromMeanMs).toBeCloseTo(1, 5);
    expect(r.toMeanMs).toBeCloseTo(50, 5);
    expect(r.windowTotalMs).toBe(50_000);
    expect(r.factor).toBeCloseTo(50, 5);
    expect(d.improvements).toHaveLength(0);
    expect(d.queryIdUnavailable).toBe(false);
    expect(d.queryWindow.hours).toBe(24);
  });

  test("a query that got faster in the window is an improvement", () => {
    // A: 1000 calls at 40 ms. Window: 1000 calls at 4 ms.
    const a = withStmts([stmt("222", 1000, 40_000)]);
    const b = withStmts([stmt("222", 2000, 44_000)]);
    const d = computeDiff(a, b);
    expect(d.improvements).toHaveLength(1);
    expect(d.improvements[0]?.toMeanMs).toBeCloseTo(4, 5);
    expect(d.regressions).toHaveLength(0);
  });

  test("calls that did not grow are reported as not called in the window, never as a change", () => {
    const a = withStmts([stmt("5", 27_026, 75_444_012.6, "select count(*), count(x) from t")]);
    const b = withStmts([stmt("5", 27_026, 75_444_012.6, "select count(*), count(x) from t")]);
    const d = computeDiff(a, b);
    expect(d.queryWindow.idle.map((i) => i.queryid)).toEqual(["5"]);
    expect(d.queryWindow.idle[0]?.calls).toBe(27_026);
    expect(d.queryWindow.active).toHaveLength(0);
    expect(d.regressions).toHaveLength(0);
    expect(d.improvements).toHaveLength(0);
    const txt = renderDiffText(d);
    expect(txt).toContain("Not called in the window");
    expect(txt).toContain("27,026 calls total");
  });

  test("window carries delta calls, delta total and delta blocks read (queryIoStats)", () => {
    const a = withStmts([stmt("7", 100, 1000)]);
    a.sql.queryIoStats = [{ queryid: "7", calls: 100, mean_ms: 10, shared_blks_read: 5000 }];
    const b = withStmts([stmt("7", 600, 26_000)]);
    b.sql.queryIoStats = [{ queryid: "7", calls: 600, mean_ms: 43.33, shared_blks_read: 125_000 }];
    const w = computeDiff(a, b).queryWindow.active[0]!;
    expect(w.calls).toBe(500);
    expect(w.totalMs).toBe(25_000);
    expect(w.windowMeanMs).toBe(50);
    expect(w.blksRead).toBe(120_000);
    expect(renderDiffText(computeDiff(a, b))).toContain("+120,000 blocks read");
  });

  test("a statement called fewer than MIN_WINDOW_CALLS times is counted, not compared", () => {
    // 2 calls in the window, both slow: one slow call must not read as a regression.
    const a = withStmts([stmt("8", 1000, 1000)]);
    const b = withStmts([stmt("8", 1002, 5000)]);
    const d = computeDiff(a, b);
    expect(d.queryWindow.lowVolume).toBe(1);
    expect(d.regressions).toHaveLength(0);
  });

  test("pg_stat_statements reset between the runs (reset instant moved): cumulative fallback, says so", () => {
    const a = withStmts([stmt("9", 100_000, 100_000)]);
    a.sql.statsResetAge = "10 days 00:00:00";
    // B was reset 2 days before it ran, then the statement ran 2000 calls at 90 ms
    const b = withStmts([stmt("9", 2000, 180_000)], "2026-01-02T00:00:00Z");
    b.sql.statsResetAge = "2 days 00:00:00";
    const d = computeDiff(a, b);
    expect(d.queryWindow.basis).toBe("cumulative");
    expect(d.queryWindow.note).toContain("reset between the runs");
    expect(d.regressions[0]?.basis).toBe("cumulative");
    expect(d.regressions[0]?.fromMeanMs).toBe(1);
    expect(d.regressions[0]?.toMeanMs).toBe(90);
    const txt = renderDiffText(d);
    expect(txt).toContain("not available");
    expect(txt).toContain("cumulative means");
  });

  test("same reset instant on both sides keeps the window", () => {
    const a = withStmts([stmt("10", 1000, 1000)]);
    a.sql.statsResetAge = "10 days 00:00:00";
    const b = withStmts([stmt("10", 2000, 51_000)], "2026-01-02T00:00:00Z");
    b.sql.statsResetAge = "11 days 00:00:00";
    expect(computeDiff(a, b).queryWindow.basis).toBe("window");
  });

  test("most matched statements with fewer calls = reset the instant check missed", () => {
    const rows = (k: number) => ["a", "b", "c", "d"].map((id) => stmt(id, 1000 * k, 1000 * k * 5));
    const a = withStmts(rows(5));
    const b = withStmts(rows(1));
    const d = computeDiff(a, b);
    expect(d.queryWindow.basis).toBe("cumulative");
    expect(d.queryWindow.note).toContain("4 of 4 matched statements have fewer calls");
  });

  test("one statement with fewer calls (evicted and re-entered) falls back alone", () => {
    const a = withStmts([stmt("x", 5000, 5000), stmt("y", 1000, 1000), stmt("z", 1000, 1000)]);
    const b = withStmts([stmt("x", 100, 20_000), stmt("y", 2000, 51_000), stmt("z", 2000, 2000)]);
    const d = computeDiff(a, b);
    expect(d.queryWindow.basis).toBe("window");
    expect(d.queryWindow.fellBack).toBe(1);
    expect(d.queryWindow.note).toContain("1 statement had no usable window");
    const byId = new Map(d.regressions.map((r) => [r.queryid, r]));
    expect(byId.get("x")?.basis).toBe("cumulative"); // 1 ms -> 200 ms cumulative
    expect(byId.get("y")?.basis).toBe("window"); // 1 ms -> 50 ms in the window
    expect(byId.has("z")).toBe(false); // 1 ms in the window, unchanged
  });

  test("an old analysis with no calls column compares cumulative means as before", () => {
    const a = base();
    a.sql.topStatements = [{ queryid: "111", mean_ms: 10, query: "select 1" }];
    const b = base();
    b.sql.topStatements = [{ queryid: "111", mean_ms: 40, query: "select 1" }];
    const d = computeDiff(a, b);
    expect(d.regressions).toHaveLength(1);
    expect(d.regressions[0]?.basis).toBe("cumulative");
    expect(d.regressions[0]?.factor).toBeCloseTo(4, 5);
  });

  test("topByCalls rows (total_ms, no queryIoStats) are matched too", () => {
    const a = base();
    a.sql.topByCalls = [{ queryid: "42", calls: 1000, total_ms: 1000, mean_ms: 1, query: "q" }];
    const b = base();
    b.sql.topByCalls = [
      { queryid: "42", calls: 3000, total_ms: 101_000, mean_ms: 33.67, query: "q" },
    ];
    const d = computeDiff(a, b);
    expect(d.regressions[0]?.toMeanMs).toBe(50);
  });

  test("no queryid on either side -> query diff unavailable", () => {
    const a = base();
    a.sql.topStatements = [{ mean_ms: 10, calls: 100, query: "select 1" }];
    const b = base();
    b.sql.topStatements = [{ mean_ms: 40, calls: 100, query: "select 1" }];
    const d = computeDiff(a, b);
    expect(d.queryIdUnavailable).toBe(true);
    expect(d.queryWindow.basis).toBe("unavailable");
    expect(d.regressions).toHaveLength(0);
  });

  test("sub-millisecond queries are ignored (noise floor)", () => {
    const a = withStmts([stmt("333", 1000, 100)]);
    const b = withStmts([stmt("333", 2000, 600)]);
    expect(computeDiff(a, b).regressions).toHaveLength(0);
  });
});

describe("renderDiffText", () => {
  test("renders headers, deltas, and scalars", () => {
    const a = base("proj", "2026-01-01T00:00:00Z");
    a.sql.topStatements = [stmt("9", 50, 500, "select foo")];
    const b = base("proj", "2026-01-02T00:00:00Z");
    b.sql.cacheHitPct = 70;
    b.sql.topStatements = [stmt("9", 150, 3500, "select foo")];
    const txt = renderDiffText(computeDiff(a, b));
    expect(txt).toContain("pg-analyser diff: proj");
    expect(txt).toContain("NEW");
    expect(txt).toContain("SLOWER");
    expect(txt).toContain("Query activity in the window");
    expect(txt).toContain("+100 calls");
    expect(txt).toContain("Scalars:");
  });

  test("clean diff says no change", () => {
    const txt = renderDiffText(computeDiff(base(), base()));
    expect(txt).toContain("no change");
  });
});
