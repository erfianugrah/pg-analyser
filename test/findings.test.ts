import { describe, expect, test } from "bun:test";
import {
  countDepletionEpisodes,
  cronHistoricalNote,
  cronJobForStatement,
  deriveFindings,
  derivePositives,
  parseCronIntervalSeconds,
  parseIntervalDays,
  policyColumnIndexable,
  statsWindowDays,
} from "../src/findings.ts";
import { type Analysis, Analysis as AnalysisSchema, type SqlRow } from "../src/schemas.ts";
import { QUERIES } from "../src/sql.ts";

function base(): Analysis {
  return {
    meta: {
      ref: "r",
      name: "n",
      region: "eu",
      status: "ACTIVE_HEALTHY",
      pgVersion: "17",
      createdAt: "x",
      collectedAt: "x",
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

describe("stats-window confidence (parseIntervalDays / statsWindowDays)", () => {
  test("parses Postgres interval text to fractional days", () => {
    expect(parseIntervalDays("1 day")).toBeCloseTo(1, 5);
    expect(parseIntervalDays("16:31:12")).toBeCloseTo((16 * 3600 + 31 * 60 + 12) / 86400, 5);
    expect(parseIntervalDays("3 days 04:05:06")).toBeCloseTo(
      3 + (4 * 3600 + 5 * 60 + 6) / 86400,
      5,
    );
    expect(parseIntervalDays("2 mons 5 days")).toBeCloseTo(65, 5);
  });
  test("returns null for absent / unparseable input", () => {
    expect(parseIntervalDays(null)).toBeNull();
    expect(parseIntervalDays("")).toBeNull();
    expect(parseIntervalDays("not an interval")).toBeNull();
  });
  test("statsWindowDays prefers the per-table reset, falls back to statements age", () => {
    const a = base();
    a.sql.tableStatsResetAge = "5 days";
    a.sql.statsResetAge = "40 days";
    expect(statsWindowDays(a)).toBeCloseTo(5, 5);
    a.sql.tableStatsResetAge = null;
    expect(statsWindowDays(a)).toBeCloseTo(40, 5);
    a.sql.statsResetAge = null;
    expect(statsWindowDays(a)).toBeNull();
  });
});

describe("counter-finding low-confidence caveat", () => {
  function withUnusedIndex(): Analysis {
    const a = base();
    a.sql.indexStats = [
      { schema: "public", table: "public.x", index: "public.i2", unused: true, index_bytes: 4096 },
    ];
    return a;
  }
  test("short stats window attaches a low-confidence caveat to the unused-index finding", () => {
    const a = withUnusedIndex();
    a.sql.tableStatsResetAge = "16:00:00"; // 16h < 7d
    const f = deriveFindings(a).find((x) => x.anchor === "#unused");
    expect(f?.evidence).toContain("Low confidence");
    expect(f?.evidence).toContain("16h");
  });
  test("a long stats window attaches no caveat", () => {
    const a = withUnusedIndex();
    a.sql.tableStatsResetAge = "30 days";
    const f = deriveFindings(a).find((x) => x.anchor === "#unused");
    expect(f).toBeDefined();
    expect(f?.evidence ?? "").not.toContain("Low confidence");
  });
  test("the caveat reaches the authoritative advisor unused_index card (not just the SQL fallback)", () => {
    const a = base();
    a.sql.tableStatsResetAge = "12:00:00"; // 12h < 7d
    a.advisors.performance = [{ name: "unused_index", title: "Unused Index", level: "INFO" }];
    // advisor card wins (SQL #unused fallback suppressed); it must carry the caveat
    const adv = deriveFindings(a).find(
      (x) => x.category === "Performance" && x.dashUrl?.includes("advisors"),
    );
    expect(adv?.evidence).toContain("Low confidence");
  });
  test("a structural advisor lint (duplicate_index) does NOT get the counter caveat", () => {
    const a = base();
    a.sql.tableStatsResetAge = "12:00:00";
    a.advisors.performance = [{ name: "duplicate_index", title: "Duplicate Index", level: "INFO" }];
    const adv = deriveFindings(a).find(
      (x) => x.category === "Performance" && x.dashUrl?.includes("advisors"),
    );
    expect(adv?.evidence ?? "").not.toContain("Low confidence");
  });
});

describe("stale-stats contradiction finding", () => {
  test("0 live rows on a multi-MB table flags stale statistics", () => {
    const a = base();
    a.sql.biggestTables = [
      {
        table: "public.orders",
        total_size: "17 GB",
        total_bytes: 17 * 1024 ** 3,
        live_rows: 0,
        dead_rows: 0,
        est_rows: 120_000_000, // catalog still knows the rows exist
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "stale_table_stats");
    expect(f?.title).toContain("Table statistics look stale");
    expect(f?.title).toContain("1 table shows 0 live rows"); // singular verb agreement
    expect(f?.evidence).toContain("public.orders");
  });
  test("a tiny 0-row table does NOT trip it (below the byte floor)", () => {
    const a = base();
    a.sql.biggestTables = [
      { table: "public.tiny", total_size: "8 kB", total_bytes: 8192, live_rows: 0 },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "stale_table_stats")).toBe(false);
  });
});

describe("low HOT-update ratio finding", () => {
  test("a high-update app table with a low HOT ratio flags, naming the worst offender + fillfactor", () => {
    const a = base();
    a.sql.hotUpdates = [
      {
        schema: "public",
        table: "public.sessions",
        updates: 2_000_000,
        hot_updates: 200_000,
        hot_pct: 10,
        fillfactor: "100",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "low_hot_update_ratio");
    expect(f?.severity).toBe("low");
    expect(f?.category).toBe("Performance");
    expect(f?.title).toContain("HOT-update ratio");
    expect(f?.evidence).toContain("public.sessions");
    expect(f?.evidence).toContain("10%");
    expect(f?.evidence).toContain("fillfactor 100");
  });
  test("no hotUpdates rows => no finding", () => {
    expect(deriveFindings(base()).some((x) => x.heuristicId === "low_hot_update_ratio")).toBe(
      false,
    );
  });
});

describe("countDepletionEpisodes + episodic EBS framing", () => {
  test("counts distinct dip episodes, not points below threshold", () => {
    const pts = [{ v: 100 }, { v: 5 }, { v: 4 }, { v: 100 }, { v: 3 }, { v: 100 }];
    expect(countDepletionEpisodes(pts, 20)).toBe(2);
    expect(countDepletionEpisodes([{ v: 100 }, { v: 99 }], 20)).toBe(0);
  });
  test("EBS finding is episodic (when/how-often/current), not present-tense min", () => {
    const a = base();
    const DAY = 86400;
    // dips below 20% twice, recovers to 99% at the end.
    const vals = [100, 100, 5, 100, 100, 4, 99];
    a.trends = [
      {
        title: "EBS IOPS balance (%)",
        unit: "%",
        points: vals.map((v, i) => ({ t: i * DAY, v })),
      },
    ];
    const f = deriveFindings(a).find((x) => x.title.startsWith("EBS burst balance"));
    expect(f?.title).toContain("depleted 2x");
    expect(f?.title).toContain("currently 99%");
    // recovered + recurred -> still high (>=2 episodes)
    expect(f?.severity).toBe("high");
  });
});

describe("review-7 batch: pg-minor / cron-history / bloat cross-check / memory", () => {
  test("pg_minor_behind fires in no-PAT from server_version, suppressed in PAT mode", () => {
    const a = base();
    a.upgrade = null; // no-PAT
    a.sql.pgSettings = [{ name: "server_version", setting: "15.1 (Ubuntu 15.1-1)", unit: "" }];
    const f = deriveFindings(a).find((x) => x.heuristicId === "pg_minor_behind");
    expect(f?.title).toContain("15.1");
    expect(f?.title).toContain("behind");
    // The comparison is against the community release; without the upgrade
    // plane nobody checked what the provider can actually upgrade to.
    expect(f?.title).toContain("community");
    expect(f?.evidence).toContain("not checked");
    // with the Management upgrade plane present, the no-PAT complement is suppressed
    a.upgrade = {
      current_app_version: "x",
      latest_app_version: "x",
    } as unknown as typeof a.upgrade;
    expect(deriveFindings(a).some((x) => x.heuristicId === "pg_minor_behind")).toBe(false);
  });
  test("cron_history_unpruned fires on a large job_run_details", () => {
    const a = base();
    a.sql.biggestTables = [
      {
        schema: "cron",
        table: "cron.job_run_details",
        total_size: "120 MB",
        total_bytes: 120 * 1024 ** 2,
        live_rows: 5000,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "cron_history_unpruned");
    expect(f?.title).toContain("cron.job_run_details");
  });
  test("cron_history_unpruned reports the catalog estimate, not a reset '0 rows', when live_rows was wiped", () => {
    // Measured on a live report: the same table was ALSO flagged by
    // stale_table_stats as "0 live rows... the signature of pg_stat counters
    // that were reset", quoting a catalog estimate of 385,895 rows - yet this
    // finding's own title still said "0 rows" as if that were a real count,
    // directly contradicting the neighbouring finding on the same data.
    const a = base();
    a.sql.biggestTables = [
      {
        schema: "cron",
        table: "cron.job_run_details",
        total_size: "87 MB",
        total_bytes: 87 * 1024 ** 2,
        live_rows: 0,
        dead_rows: 0,
        est_rows: 385895,
        maintained: false,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "cron_history_unpruned");
    expect(f?.title).toContain("385,895 rows");
    expect(f?.title).not.toContain("0 rows");
  });
  test("bloat_estimate_suspect flags huge bytes/row the estimator calls un-bloated", () => {
    const a = base();
    a.sql.biggestTables = [
      {
        schema: "public",
        table: "public.widget_events",
        total_size: "300 MB",
        total_bytes: 300 * 1024 ** 2,
        live_rows: 20000,
      },
    ];
    a.sql.bloat = [
      { name: "public.widget_events", bloat_x: 1.4, waste: "1 MB", waste_bytes: 1024 ** 2 },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "bloat_estimate_suspect");
    expect(f?.title).toContain("public.widget_events");
    // when the estimator DID catch bloat (high bloat_x), we defer to it -> no cross-check
    a.sql.bloat = [
      { name: "public.widget_events", bloat_x: 3.0, waste: "200 MB", waste_bytes: 200 * 1024 ** 2 },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "bloat_estimate_suspect")).toBe(false);
  });
});

describe("cron overrun", () => {
  test("parseCronIntervalSeconds handles the common schedule shapes", () => {
    expect(parseCronIntervalSeconds("*/5 * * * *")).toBe(300);
    expect(parseCronIntervalSeconds("* * * * *")).toBe(60);
    expect(parseCronIntervalSeconds("0 * * * *")).toBe(3600);
    expect(parseCronIntervalSeconds("0 */2 * * *")).toBe(7200);
    expect(parseCronIntervalSeconds("0 0 * * *")).toBe(86400);
    expect(parseCronIntervalSeconds("30 seconds")).toBe(30);
    expect(parseCronIntervalSeconds("5 minutes")).toBe(300);
  });
  test("returns null for schedules it cannot confidently reduce", () => {
    expect(parseCronIntervalSeconds("0 0 1 * *")).toBeNull(); // monthly
    expect(parseCronIntervalSeconds("15,45 * * * *")).toBeNull(); // multi-value
    expect(parseCronIntervalSeconds("nonsense")).toBeNull();
  });
  test("an active job whose max run >= its cadence fires cron_job_overrun (MED)", () => {
    const a = base();
    a.sql.cronJobs = [
      {
        jobname: "refresh-dash",
        schedule: "*/5 * * * *",
        active: true,
        failed_runs: 0,
        max_duration_s: 388,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "cron_job_overrun");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("refresh-dash");
    expect(f?.title).toContain("388s run vs 300s");
  });
  test("a job comfortably inside its cadence does NOT fire", () => {
    const a = base();
    a.sql.cronJobs = [
      {
        jobname: "quick",
        schedule: "*/5 * * * *",
        active: true,
        failed_runs: 0,
        max_duration_s: 12,
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "cron_job_overrun")).toBe(false);
  });
  test("an unparseable schedule is skipped even with a long run", () => {
    const a = base();
    a.sql.cronJobs = [
      {
        jobname: "monthly",
        schedule: "0 0 1 * *",
        active: true,
        failed_runs: 0,
        max_duration_s: 999999,
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "cron_job_overrun")).toBe(false);
  });
});

describe("archiver failure / sequence exhaustion / statement eviction", () => {
  test("a currently-failing archiver fires HIGH and suppresses the WAL-active positive", () => {
    const a = base();
    a.backups = null; // no-PAT: PITR proxy path
    a.sql.walArchiving = [
      {
        archive_mode: "on",
        archived_count: 100,
        failed_count: 3,
        last_failed_time: "2026-07-15 09:00:00+00",
        archiver_failing: true,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "archiver_failing");
    expect(f?.severity).toBe("high");
    expect(f?.title).toContain("failing");
    // the "active" positive must NOT appear while failing
    expect(derivePositives(a).some((p) => p.title.includes("WAL archiving is active"))).toBe(false);
  });
  test("a recovered archiver (archiver_failing false) does NOT fire, positive returns", () => {
    const a = base();
    a.backups = null;
    a.sql.walArchiving = [
      { archive_mode: "on", archived_count: 100, failed_count: 2, archiver_failing: false },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "archiver_failing")).toBe(false);
    expect(derivePositives(a).some((p) => p.title.includes("WAL archiving is active"))).toBe(true);
  });
  test("sequence exhaustion: HIGH past the escalation line, MED below", () => {
    const a = base();
    a.sql.sequenceExhaustion = [
      { schema: "public", sequence: "public.orders_id_seq", pct_used: 93.2 },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "sequence_exhaustion");
    expect(f?.severity).toBe("high");
    expect(f?.title).toContain("public.orders_id_seq");
    a.sql.sequenceExhaustion = [{ schema: "public", sequence: "public.s", pct_used: 74 }];
    expect(deriveFindings(a).find((x) => x.heuristicId === "sequence_exhaustion")?.severity).toBe(
      "med",
    );
  });
  test("nonzero dealloc fires the statements-evicted finding", () => {
    const a = base();
    a.sql.statementsDealloc = 1200;
    const f = deriveFindings(a).find((x) => x.heuristicId === "statements_evicted");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("1200");
    a.sql.statementsDealloc = 0;
    expect(deriveFindings(a).some((x) => x.heuristicId === "statements_evicted")).toBe(false);
  });
});

describe("replication-slot WAL growth (trend)", () => {
  const DAY = 86400;
  // 12 points over ~11 days, +300 MB/day (clears the 256 MB/day floor).
  const risingSlot = Array.from({ length: 12 }, (_, i) => ({
    t: i * DAY,
    v: 100e6 + i * 300e6,
  }));
  test("a rising active-slot retention series fires wal_slot_growing", () => {
    const a = base();
    a.trends = [{ title: "Slot WAL retained (max, bytes)", unit: "bytes", points: risingSlot }];
    const f = deriveFindings(a).find((x) => x.heuristicId === "wal_slot_growing");
    expect(f?.title).toContain("climbing");
    expect(f?.title).toContain("MB/day");
  });
  test("a flat-but-high series does NOT fire the growth finding", () => {
    const a = base();
    a.trends = [
      {
        title: "Slot WAL retained (max, bytes)",
        unit: "bytes",
        points: Array.from({ length: 12 }, (_, i) => ({ t: i * DAY, v: 800e6 })),
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "wal_slot_growing")).toBe(false);
  });
  test("suppressed when the point-in-time >1GiB lag finding already fired", () => {
    const a = base();
    a.trends = [{ title: "Slot WAL retained (max, bytes)", unit: "bytes", points: risingSlot }];
    a.sql.replicationSlots = [{ slot_name: "s", active: true, retained_wal_bytes: 2 * 1024 ** 3 }];
    const found = deriveFindings(a);
    expect(found.some((x) => x.heuristicId === "wal_slot_growing")).toBe(false);
    expect(found.some((x) => x.anchor === "#slots" && x.title.includes("lagging"))).toBe(true);
  });
  test("too few points (thin store) -> no finding", () => {
    const a = base();
    a.trends = [
      {
        title: "Slot WAL retained (max, bytes)",
        unit: "bytes",
        points: risingSlot.slice(0, 3),
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "wal_slot_growing")).toBe(false);
  });
});

describe("disk resize-aware projection", () => {
  const DAY = 86400;
  const series = (title: string, vals: number[]) => ({
    title,
    unit: title.includes("%") ? "%" : "bytes",
    points: vals.map((v, i) => ({ t: i * DAY, v })),
  });

  test("a volume expansion emits disk_expanded; 'Disk stable' reads the post-resize size", () => {
    const a = base();
    // 60% of 50 GB, then 20% of 150 GB: 30 GB used on both sides of the resize.
    const pct = [...Array(10).fill(60), 20, ...Array(9).fill(20)];
    const size = [...Array(10).fill(50e9), ...Array(10).fill(150e9)];
    a.trends = [series("Disk used (%)", pct), series("Disk size (bytes)", size)];
    const f = deriveFindings(a);
    const exp = f.find((x) => x.heuristicId === "disk_expanded");
    expect(exp?.title).toContain("auto-expanded");
    expect(exp?.title).toContain("GB");
    // Used bytes are flat across the resize, so "stable" is true - but it must
    // quote the volume in force now, never the pre-resize 60%.
    const stable = derivePositives(a).find((p) => p.title.startsWith("Disk stable"));
    expect(stable?.title).toContain("(20%)");
    expect(stable?.title).not.toContain("60%");
  });

  test("a resize one day before the end does not blank a projection the bytes support", () => {
    // Measured on a live report: used bytes run 912.9 -> 914.5 -> 916.2 GiB
    // straight through a volume step (used bytes do not jump at a resize, only
    // the % does). Segmenting after the step left 2.7 days, under the
    // sufficiency floor, and suppressed a valid ~27-day projection.
    const a = base();
    const GiB = 2 ** 30;
    const used = Array.from({ length: 20 }, (_, i) => (40 + i * 2) * GiB); // +2 GiB/day
    const size = [...Array(19).fill(100 * GiB), 150 * GiB]; // step on the last day
    const pct = used.map((u, i) => (u / (size[i] as number)) * 100);
    a.trends = [series("Disk used (%)", pct), series("Disk size (bytes)", size)];
    const f = deriveFindings(a);
    expect(f.some((x) => x.heuristicId === "disk_expanded")).toBe(true);
    const fill = f.find((x) => x.title.startsWith("Data disk filling"));
    // 78 GiB used of 150 GiB at 2 GiB/day -> ~36 days, against the NEW size.
    expect(fill?.title).toContain("of 150.0 GB");
    expect(fill?.title).toMatch(/~3[5-7] days to full/);
  });

  test("accelerating growth projects at the recent rate from today's usage, quoting both rates", () => {
    // Measured shape: weekly growth doubled over 90 days, and a single 90-day
    // line (anchored on its own fitted end) read ~33 days where the recent
    // rate from actual usage read ~22.
    const a = base();
    // GiB, because the report's "GB" is bytesGb()'s 1024^3.
    const GiB = 2 ** 30;
    const used = Array.from(
      { length: 60 },
      (_, i) => (i < 46 ? 100 + i : 145 + (i - 45) * 3) * GiB,
    );
    const size = Array(60).fill(300 * GiB);
    const pct = used.map((u) => (u / (300 * GiB)) * 100);
    a.trends = [series("Disk used (%)", pct), series("Disk size (bytes)", size)];
    const f = deriveFindings(a).find((x) => x.heuristicId === "disk_fill_projection");
    // 187 GB used of 300 GB at 3 GB/day -> ~38 days (the 59-day line says far more).
    expect(f?.title).toMatch(/~3[6-9] days to full/);
    expect(f?.evidence).toContain("3.0 GB/day over the last 14d");
    expect(f?.evidence).toMatch(/GB\/day over 59d/);
  });

  test("autoscale steps at ~90% headline the next expansion, not days to 100%", () => {
    const a = base();
    // used +2 GB/day from 60 GB; volume steps 100 -> 150 -> 200 GB each time
    // used crosses 90% of the size in force.
    const used: number[] = [];
    const size: number[] = [];
    let cap = 100;
    for (let d = 0; d <= 45; d++) {
      const u = 60 + 2 * d;
      if (u >= 0.9 * cap) cap += 50;
      used.push(u * 2 ** 30);
      size.push(cap * 2 ** 30);
    }
    const pct = used.map((u, i) => (u / (size[i] as number)) * 100);
    a.trends = [series("Disk used (%)", pct), series("Disk size (bytes)", size)];
    const f = deriveFindings(a).find((x) => x.heuristicId === "disk_fill_projection");
    // 150 GB used of 200 GB; next trigger at 90% = 180 GB -> 15 days at 2 GB/day.
    expect(f?.title).toMatch(/next auto-expansion in ~1[4-6] days/);
    expect(f?.title).toContain("~90%");
    // grows instead of filling: a billed step, not an outage
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("+50.0 GB");
    expect(f?.evidence).toMatch(/full in ~2[4-6] days if autoscale did not grow it/);
  });

  test("steady rising disk projects in absolute bytes", () => {
    const a = base();
    // 15 pts / 14d, constant 100 GB volume, used rising 50% -> ~85%.
    const pct = Array.from({ length: 15 }, (_, i) => 50 + i * 2.5);
    const size = Array(15).fill(100e9);
    a.trends = [series("Disk used (%)", pct), series("Disk size (bytes)", size)];
    const f = deriveFindings(a).find((x) => x.title.startsWith("Data disk filling"));
    expect(f?.title).toContain("GB of");
    expect(f?.title).toContain("days to full");
  });

  test("a large drop in used bytes ends the fit: pre-drop growth is not projected", () => {
    // Shape: a volume filled at ~10 GiB/day, then most of the data was dropped
    // and space reclaimed on the last day. The pre-drop rate says nothing about
    // the workload that remains, and one post-drop point cannot carry a fit.
    // Dense points (6h apart, like a Grafana export) so one drop sample does
    // not flip the recent least-squares slope negative on its own.
    const a = base();
    const GiB = 2 ** 30;
    const STEP = DAY / 4;
    const used = [...Array.from({ length: 80 }, (_, i) => (100 + i * 2.5) * GiB), 15 * GiB];
    const at = (vals: number[], title: string) => ({
      title,
      unit: title.includes("%") ? "%" : "bytes",
      points: vals.map((v, i) => ({ t: i * STEP, v })),
    });
    const size = Array(81).fill(400 * GiB);
    const pct = used.map((u) => (u / (400 * GiB)) * 100);
    a.trends = [at(pct, "Disk used (%)"), at(size, "Disk size (bytes)")];
    expect(deriveFindings(a).some((x) => x.heuristicId === "disk_fill_projection")).toBe(false);
  });

  test("after a large drop the projection uses only the post-drop segment", () => {
    const a = base();
    const GiB = 2 ** 30;
    // 10 days at +10 GiB/day, drop to 20 GiB, then 15 days at +1 GiB/day.
    const used = [
      ...Array.from({ length: 10 }, (_, i) => (100 + i * 10) * GiB),
      ...Array.from({ length: 15 }, (_, i) => (20 + i) * GiB),
    ];
    const size = Array(25).fill(60 * GiB);
    const pct = used.map((u) => (u / (60 * GiB)) * 100);
    a.trends = [series("Disk used (%)", pct), series("Disk size (bytes)", size)];
    const f = deriveFindings(a).find((x) => x.heuristicId === "disk_fill_projection");
    // 34 GiB used of 60 GiB at 1 GiB/day -> ~26 days; the pre-drop 10 GiB/day
    // would have said ~3.
    expect(f?.title).toMatch(/~2[5-7] days to full/);
    expect(f?.evidence).toContain("dropped");
  });

  test("no-PAT: an over-provisioned volume is read from the trend series", () => {
    // a.disk comes from the Management API and is null without a PAT; the
    // Grafana size + used-% series carry the same two numbers.
    const a = base();
    const GiB = 2 ** 30;
    const pct = Array(15).fill(6);
    const size = Array(15).fill(2000 * GiB);
    a.trends = [series("Disk used (%)", pct), series("Disk size (bytes)", size)];
    const f = deriveFindings(a).find((x) => x.heuristicId === "disk_oversized");
    expect(f?.title).toContain("2000 GB volume, 6% used");
    expect(f?.evidence).toContain("trend");
  });

  test("steady non-filling disk -> 'Disk stable' with absolute bytes", () => {
    const a = base();
    const pct = Array(15).fill(30);
    const size = Array(15).fill(100e9);
    a.trends = [series("Disk used (%)", pct), series("Disk size (bytes)", size)];
    const p = derivePositives(a).find((x) => x.title.startsWith("Disk stable"));
    expect(p?.title).toContain("GB of");
    expect(p?.title).toContain("(30%)");
  });
});

describe("meaningful-negative positives", () => {
  test("empty-but-collected replication slots and topByWal render as positives", () => {
    const a = base(); // both [] and no errors
    const titles = derivePositives(a).map((p) => p.title);
    expect(titles).toContain("No replication slots retaining WAL");
    expect(titles).toContain("No WAL-heavy statements in the window");
  });
  test("a not-collected plane does NOT render as a false positive", () => {
    const a = base();
    a.errors = [
      { source: "sql:replicationSlots", message: "boom" },
      { source: "sql:topByWal", message: "boom" },
    ];
    const titles = derivePositives(a).map((p) => p.title);
    expect(titles).not.toContain("No replication slots retaining WAL");
    expect(titles).not.toContain("No WAL-heavy statements in the window");
  });
});

describe("deriveFindings", () => {
  test("clean project -> no findings", () => {
    expect(deriveFindings(base())).toHaveLength(0);
  });

  test("unwrapped RLS auth policies surface as a Performance finding", () => {
    const a = base();
    a.sql.rlsPolicies = [
      { table: "public.x", policyname: "p1", cmd: "SELECT", unwrapped_auth: true },
      { table: "public.x", policyname: "p2", cmd: "UPDATE", unwrapped_auth: true },
      { table: "public.x", policyname: "p3", cmd: "INSERT", unwrapped_auth: false },
    ];
    const f = deriveFindings(a).find((x) => x.anchor === "#rls");
    expect(f?.category).toBe("Performance");
    expect(f?.title).toContain("2 RLS");
  });

  test("RLS self-reference (policy subqueries own table) -> high Security finding", () => {
    const a = base();
    // Deparsed pg_policies output captured live on PG17
    a.sql.rlsPolicies = [
      {
        table: "public.org_user",
        policyname: "p_self",
        permissive: "PERMISSIVE",
        cmd: "SELECT",
        roles: "authenticated",
        qual: "(org_id IN ( SELECT org_user_1.org_id                   +\n    FROM org_user org_user_1))",
        unwrapped_auth: false,
      },
      {
        table: "public.org_user",
        policyname: "p_plain",
        permissive: "PERMISSIVE",
        cmd: "SELECT",
        roles: "authenticated",
        qual: "(user_id = '00000000-0000-0000-0000-000000000001'::uuid)",
        unwrapped_auth: false,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "rls_self_reference");
    expect(f?.severity).toBe("high");
    expect(f?.title).toContain("1 RLS");
    expect(f?.evidence).toContain("public.org_user.p_self");
    expect(f?.evidence).not.toContain("p_plain");
  });

  test("RLS cross-table dep: med when referenced table has RLS, low otherwise", () => {
    const a = base();
    a.sql.rlsPolicyDeps = [
      {
        table: "public.profiles",
        policy: "p_cross",
        dep_kind: "table",
        dep: "public.teams",
        dep_rls: true,
      },
      // security-definer wrapper -> function dep only, must NOT be counted
      {
        table: "public.profiles",
        policy: "p_definer",
        dep_kind: "function",
        dep: "private.has_team",
        dep_volatility: "s",
        dep_sec_def: true,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "rls_cross_table");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("1 RLS");
    expect(f?.title).toContain("double policy evaluation");
    // non-RLS referenced table -> low
    a.sql.rlsPolicyDeps[0] = { ...a.sql.rlsPolicyDeps[0], dep_rls: false };
    const g = deriveFindings(a).find((x) => x.heuristicId === "rls_cross_table");
    expect(g?.severity).toBe("low");
    expect(g?.title).toContain("security definer helper");
  });

  test("RLS volatile function dep -> med Performance; stable/definer not flagged", () => {
    const a = base();
    a.sql.rlsPolicyDeps = [
      {
        table: "public.profiles",
        policy: "p_vol",
        dep_kind: "function",
        dep: "public.my_flag",
        dep_volatility: "v",
        dep_sec_def: false,
      },
      {
        table: "public.profiles",
        policy: "p_stable",
        dep_kind: "function",
        dep: "public.my_stable",
        dep_volatility: "s",
        dep_sec_def: false,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "rls_volatile_function");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("1 RLS");
    expect(f?.evidence).toContain("my_flag");
    expect(f?.evidence).not.toContain("my_stable");
  });

  test("RESTRICTIVE-only table -> med Security lockout finding", () => {
    const a = base();
    a.sql.rlsPolicies = [
      {
        table: "public.restr",
        policyname: "p_rest",
        permissive: "RESTRICTIVE",
        cmd: "DELETE",
        roles: "authenticated",
        qual: "false",
        unwrapped_auth: false,
      },
      // a second table with both kinds -> NOT flagged
      {
        table: "public.ok",
        policyname: "p_perm",
        permissive: "PERMISSIVE",
        cmd: "SELECT",
        roles: "authenticated",
        qual: "true",
        unwrapped_auth: false,
      },
      {
        table: "public.ok",
        policyname: "p_restr",
        permissive: "RESTRICTIVE",
        cmd: "SELECT",
        roles: "authenticated",
        qual: "x = 1",
        unwrapped_auth: false,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "rls_restrictive_only");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("1 table has");
    expect(f?.evidence).toContain("public.restr");
    expect(f?.evidence).not.toContain("public.ok");
  });

  test("policy with no TO clause (roles public) -> low Performance finding", () => {
    const a = base();
    a.sql.rlsPolicies = [
      {
        table: "public.profiles",
        policyname: "p_noto",
        permissive: "PERMISSIVE",
        cmd: "ALL",
        roles: "public",
        qual: "true",
        with_check: "true",
        unwrapped_auth: false,
      },
      {
        table: "public.profiles",
        policyname: "p_scoped",
        permissive: "PERMISSIVE",
        cmd: "SELECT",
        roles: "authenticated",
        qual: "true",
        unwrapped_auth: false,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "rls_no_role_target");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("p_noto");
    expect(f?.evidence).not.toContain("p_scoped");
  });

  test("UPDATE/ALL policy without WITH CHECK -> low Security finding", () => {
    const a = base();
    a.sql.rlsPolicies = [
      {
        table: "public.x",
        policyname: "p_upd",
        permissive: "PERMISSIVE",
        cmd: "UPDATE",
        roles: "authenticated",
        qual: "(true)",
        unwrapped_auth: false,
      },
      {
        table: "public.x",
        policyname: "p_upd_ok",
        permissive: "PERMISSIVE",
        cmd: "UPDATE",
        roles: "authenticated",
        qual: "(true)",
        with_check: "(true)",
        unwrapped_auth: false,
      },
      // SELECT-only policy without with_check is normal -> not flagged
      {
        table: "public.x",
        policyname: "p_sel",
        permissive: "PERMISSIVE",
        cmd: "SELECT",
        roles: "authenticated",
        qual: "(true)",
        unwrapped_auth: false,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "rls_update_no_withcheck");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("1 RLS");
    expect(f?.evidence).toContain("p_upd");
    expect(f?.evidence).not.toContain("p_upd_ok");
    expect(f?.evidence).not.toContain("p_sel");
  });

  test("low cache hit flagged", () => {
    const a = base();
    a.sql.cacheHitPct = 92;
    expect(deriveFindings(a).some((f) => f.title.includes("Cache hit ratio 92%"))).toBe(true);
  });

  test("cache hit NOT flagged on a tiny/idle DB (below the access-volume floor)", () => {
    // Real-world footgun: a 20MB nearly-idle project reports ~59% cache hit,
    // which is cold-start noise, not a tuning problem. Gate on block volume.
    const a = base();
    a.sql.cacheHitPct = 59;
    a.sql.cacheBlocksAccessed = 500; // well under the floor
    expect(deriveFindings(a).some((f) => f.title.includes("Cache hit ratio"))).toBe(false);
    // ...and no false "healthy cache" praise either at low volume
    a.sql.cacheHitPct = 99.9;
    expect(derivePositives(a).some((p) => p.title.includes("Cache hit"))).toBe(false);
  });

  test("cache hit flagged once the DB has done enough block access", () => {
    const a = base();
    a.sql.cacheHitPct = 92;
    a.sql.cacheBlocksAccessed = 5_000_000; // well over the floor
    expect(deriveFindings(a).some((f) => f.title.includes("Cache hit ratio 92%"))).toBe(true);
  });

  test("finding: idle-in-transaction backend past the age threshold", () => {
    const a = base();
    a.sql.connections = [
      { state: "active", connections: 3, max_state_age_s: 2 },
      { state: "idle in transaction", connections: 1, max_state_age_s: 900 },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "idle_in_txn_open");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("Idle-in-transaction backend open 15 min");
  });

  test("finding: idle-in-transaction ignored when short-lived / plain idle", () => {
    const a = base();
    a.sql.connections = [
      { state: "idle in transaction", connections: 1, max_state_age_s: 30 },
      { state: "idle", connections: 6, max_state_age_s: 63568 },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "idle_in_txn_open")).toBe(false);
  });

  test("per-query temp spill -> med Performance finding naming the query", () => {
    const a = base();
    a.sql.queryIoStats = [
      {
        queryid: "1",
        calls: 500,
        temp_blks_written: 50000,
        temp_written: "390 MB",
        query: "select * from big order by x",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "query_temp_spill");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("spilling to disk");
    expect(f?.evidence).toContain("select * from big");
  });

  test("per-query temp spill NOT flagged below the block floor", () => {
    const a = base();
    a.sql.queryIoStats = [{ queryid: "1", calls: 500, temp_blks_written: 100, query: "q" }];
    expect(deriveFindings(a).some((x) => x.heuristicId === "query_temp_spill")).toBe(false);
  });

  test("per-query latency variance -> low finding; trivial-fast query ignored", () => {
    const a = base();
    a.sql.queryIoStats = [{ queryid: "1", calls: 300, cv: 4, mean_ms: 40, query: "select slow()" }];
    const f = deriveFindings(a).find((x) => x.heuristicId === "query_high_variance");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("unstable latency");
    // high CV but sub-10ms mean -> not worth flagging
    a.sql.queryIoStats = [{ queryid: "1", calls: 300, cv: 8, mean_ms: 0.4, query: "q" }];
    expect(deriveFindings(a).some((x) => x.heuristicId === "query_high_variance")).toBe(false);
  });

  test("advisors grouped: plain-English title, scale in evidence, catalogued fix", () => {
    const a = base();
    a.advisors.performance = [
      { name: "unindexed_foreign_keys", title: "Unindexed foreign keys", level: "INFO" },
      { name: "unindexed_foreign_keys", title: "Unindexed foreign keys", level: "INFO" },
    ];
    const f = deriveFindings(a).find((x) => x.category === "Performance" && x.sql);
    // plain-English title from the lint catalog (not the raw lint title)
    expect(f?.title).toBe("Foreign keys without a covering index");
    // the group count is surfaced as scale in "what's happening"
    expect(f?.evidence).toContain("Affects 2 objects");
    // a description with no trailing punctuation is sentence-terminated before
    // the object-count so it doesn't run on ("...row. Affects 2 objects").
    a.advisors.performance = [
      {
        name: "auth_rls_initplan",
        title: "Auth RLS Initialization Plan",
        level: "WARN",
        description: "Calls are re-evaluated for each row",
      },
      {
        name: "auth_rls_initplan",
        title: "Auth RLS Initialization Plan",
        level: "WARN",
        description: "Calls are re-evaluated for each row",
      },
    ];
    const g = deriveFindings(a).find((x) => x.evidence?.includes("Affects 2 objects"));
    expect(g?.evidence).toContain("each row. Affects 2 objects");
    expect(g?.evidence).not.toContain("row Affects");
    // concrete, copy-pasteable fix instead of "open the advisor"
    expect(f?.sql).toContain("CREATE INDEX CONCURRENTLY");
    expect(f?.dashUrl).toContain("/advisors/performance");
  });

  test("unused indexes: application schemas counted, Supabase-managed excluded", () => {
    const a = base();
    a.sql.indexStats = [
      { schema: "auth", table: "auth.users", index: "auth.i1", unused: true }, // managed -> excluded
      { schema: "storage", table: "storage.objects", index: "storage.i5", unused: true }, // managed
      { schema: "public", table: "public.x", index: "public.i2", unused: true }, // app
      { schema: "app1", table: "app1.matches", index: "app1.i4", unused: true }, // custom app schema
      { schema: "public", table: "public.x", index: "public.i3", unused: false },
    ];
    const f = deriveFindings(a).find((x) => x.anchor === "#unused");
    // public.i2 + app1.i4 (auth/storage dropped); wording is schema-neutral
    expect(f?.title).toContain("2 unused indexes");
    expect(f?.title).not.toContain("in public");
  });

  test("cold TOAST cache -> med Performance de-toasting finding", () => {
    const a = base();
    a.sql.tableIoStats = [
      // meaningful disk reads + low TOAST hit ratio = de-toasting from disk
      {
        schema: "public",
        table: "public.embeddings",
        toast_blks_read: 900000,
        toast_hit_pct: 11.5,
      },
    ];
    const f = deriveFindings(a).find((x) => x.anchor === "#tableio");
    expect(f?.severity).toBe("med");
    expect(f?.category).toBe("Performance");
    expect(f?.title).toContain("de-toasting");
    expect(f?.title).toContain("11.5%");
  });

  test("TOAST cache-cold below the read-volume floor does not fire", () => {
    const a = base();
    a.sql.tableIoStats = [
      // low hit ratio but trivial read volume -> no finding
      { schema: "public", table: "public.small", toast_blks_read: 100, toast_hit_pct: 5 },
    ];
    expect(deriveFindings(a).some((x) => x.anchor === "#tableio")).toBe(false);
  });

  test("advisor unused_index lint suppresses the SQL fallback (no double-report)", () => {
    const a = base();
    a.advisors.performance = [{ name: "unused_index", title: "Unused Index", level: "INFO" }];
    a.sql.indexStats = [{ schema: "app1", table: "app1.t", index: "app1.i", unused: true }];
    const perf = deriveFindings(a).filter((x) => x.category === "Performance");
    // exactly one unused-index card - the advisor's, not the SQL fallback
    expect(perf.filter((x) => x.anchor === "#unused")).toHaveLength(0);
    expect(perf.some((x) => x.anchor === "#adv-perf")).toBe(true);
  });

  test("duplicate indexes -> med Performance finding (managed schema excluded)", () => {
    const a = base();
    a.sql.duplicateIndexes = [
      { schema: "public", table: "public.x", indexes: "i1, i2", copies: 2 },
      { schema: "auth", table: "auth.y", indexes: "i3, i4", copies: 2 },
    ];
    const f = deriveFindings(a).find((x) => x.anchor === "#dupidx");
    expect(f?.severity).toBe("med");
    expect(f?.category).toBe("Performance");
    expect(f?.title).toContain("1 table has duplicate indexes");
    expect(f?.title).not.toContain("public");
  });

  test("RLS policy columns without an index -> med Performance finding", () => {
    const a = base();
    a.sql.rlsUnindexed = [
      { schema: "public", table: "public.docs", column: "owner_id" },
      { schema: "public", table: "public.docs", column: "team_id" },
      { schema: "storage", table: "storage.objects", column: "bucket_id" },
    ];
    const f = deriveFindings(a).find((x) => x.anchor === "#rlsunindexed");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("2 RLS policy columns lack an index for the policy predicate");
    expect(f?.evidence).toContain("public.docs.owner_id");
  });

  test("swap occupancy does NOT produce a finding (static swap-used is not pressure)", () => {
    const a = base();
    a.metrics.samples = [
      { name: "node_memory_SwapTotal_bytes", labels: {}, value: 1_000_000_000 },
      { name: "node_memory_SwapFree_bytes", labels: {}, value: 20_000_000 },
    ];
    expect(deriveFindings(a).some((x) => x.title.includes("Swap"))).toBe(false);
  });

  test("cumulative deadlocks past the floor -> low Performance finding", () => {
    const a = base();
    a.metrics.samples = [
      { name: "pg_stat_database_deadlocks_total", labels: { datname: "postgres" }, value: 6 },
      { name: "pg_stat_database_deadlocks_total", labels: { datname: "app" }, value: 1 },
    ];
    const f = deriveFindings(a).find((x) => x.title.includes("deadlocks"));
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("7 deadlocks");
    a.metrics.samples = [
      { name: "pg_stat_database_deadlocks_total", labels: { datname: "postgres" }, value: 2 },
    ];
    expect(deriveFindings(a).some((x) => x.title.includes("deadlocks"))).toBe(false);
  });

  test("work_mem spill from temp-file rate trend -> Performance finding", () => {
    const a = base();
    a.trends = [{ title: "Temp file bytes/s", unit: "bytes", points: [{ t: 1, v: 5_000_000 }] }];
    const f = deriveFindings(a).find((x) => x.title.includes("spilling to disk"));
    expect(f?.category).toBe("Performance");
    a.trends = [{ title: "Temp file bytes/s", unit: "bytes", points: [{ t: 1, v: 1000 }] }];
    expect(deriveFindings(a).some((x) => x.title.includes("spilling to disk"))).toBe(false);
  });

  test("realtime postgres_changes subscriptions -> low nudge", () => {
    const a = base();
    a.metrics.samples = [
      { name: "realtime_postgres_changes_total_subscriptions", labels: {}, value: 12 },
    ];
    const f = deriveFindings(a).find((x) => x.title.includes("postgres_changes"));
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("12 active subscriptions");
  });

  test("connections near max -> Capacity finding", () => {
    const a = base();
    a.sql.pgSettings = [{ name: "max_connections", setting: "60", unit: null }];
    a.sql.connections = [{ state: "active", connections: 50 }];
    const f = deriveFindings(a).find((x) => x.anchor === "#connections");
    expect(f?.category).toBe("Capacity");
    expect(f?.title).toContain("83%");
  });

  test("connection counts ignore auxiliary + background workers (they never consume max_connections slots)", () => {
    const a = base();
    a.sql.pgSettings = [{ name: "max_connections", setting: "60", unit: null }];
    // 30 client backends + 8 always-on background processes (checkpointer,
    // walwriter, ...) - 38/60 would trip the threshold if summed raw, but only
    // the 30 client backends draw from max_connections (50% < 70%).
    a.sql.connections = [
      { state: "idle", backend_type: "client backend", connections: 30, max_state_age_s: 100 },
      { state: "(none)", backend_type: "checkpointer", connections: 1, max_state_age_s: null },
      { state: "(none)", backend_type: "walwriter", connections: 1, max_state_age_s: null },
      { state: "(none)", backend_type: "background writer", connections: 1, max_state_age_s: null },
      { state: "(none)", backend_type: "archiver", connections: 1, max_state_age_s: null },
      {
        state: "(none)",
        backend_type: "autovacuum launcher",
        connections: 1,
        max_state_age_s: null,
      },
      {
        state: "(none)",
        backend_type: "logical replication launcher",
        connections: 1,
        max_state_age_s: null,
      },
      { state: "(none)", backend_type: "pg_cron launcher", connections: 1, max_state_age_s: null },
      { state: "idle", backend_type: "pg_net 0.20.3 worker", connections: 1, max_state_age_s: 5 },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "direct_conn_high")).toBe(false);
    // The positive line reports the client-backend figure (50%), not the raw
    // row sum (63%).
    expect(derivePositives(a).some((p) => p.title === "Connections at 50% of max (30/60)")).toBe(
      true,
    );
  });

  test("timeout-off findings name role-level overrides as evidence", () => {
    const a = base();
    a.sql.pgSettings = [
      { name: "idle_in_transaction_session_timeout", setting: "0", unit: null },
      { name: "statement_timeout", setting: "0", unit: null },
    ];
    a.sql.roleConfig = [
      { role: "supabase_auth_admin", rolconfig: ["idle_in_transaction_session_timeout=90000"] },
      { role: "authenticator", rolconfig: ["statement_timeout=15000", "lock_timeout=15000"] },
    ];
    const fs = deriveFindings(a);
    const iit = fs.find((x) => x.heuristicId === "idle_in_txn_timeout_off");
    expect(iit?.evidence).toContain("supabase_auth_admin");
    expect(iit?.evidence).toContain("idle_in_transaction_session_timeout=90000");
    expect(iit?.evidence).not.toContain("statement_timeout");
    const st = fs.find((x) => x.heuristicId === "statement_timeout_off");
    expect(st?.evidence).toContain("authenticator (statement_timeout=15000)");
    expect(st?.evidence).not.toContain("lock_timeout");
  });

  test("timeout-off findings carry no evidence when no role override exists", () => {
    const a = base();
    a.sql.pgSettings = [
      { name: "idle_in_transaction_session_timeout", setting: "0", unit: null },
      { name: "statement_timeout", setting: "0", unit: null },
    ];
    a.sql.roleConfig = [{ role: "authenticator", rolconfig: ["lock_timeout=15000"] }];
    const fs = deriveFindings(a);
    expect(fs.find((x) => x.heuristicId === "idle_in_txn_timeout_off")?.evidence).toBeUndefined();
    expect(fs.find((x) => x.heuristicId === "statement_timeout_off")?.evidence).toBeUndefined();
  });

  test("disk IOPS headroom flagged from trend rates", () => {
    const a = base();
    a.disk = {
      sizeGb: 8,
      iops: 3000,
      type: "gp3",
      throughputMibps: 125,
      usedBytes: 1,
      availBytes: 9,
      lastModifiedAt: null,
      modifiable: null,
      autoscale: null,
    };
    a.trends = [
      { title: "Disk read IOPS", unit: "", points: [{ t: 1, v: 1800 }] },
      { title: "Disk write IOPS", unit: "", points: [{ t: 1, v: 900 }] },
    ];
    const f = deriveFindings(a).find((x) => x.title.includes("Disk IOPS"));
    expect(f?.category).toBe("Capacity");
    expect(f?.title).toContain("90% of provisioned (2700/3000)");
  });

  test("disk IOPS not flagged when well under provisioned", () => {
    const a = base();
    a.disk = {
      sizeGb: 8,
      iops: 3000,
      type: "gp3",
      throughputMibps: 125,
      usedBytes: 1,
      availBytes: 9,
      lastModifiedAt: null,
      modifiable: null,
      autoscale: null,
    };
    a.trends = [{ title: "Disk read IOPS", unit: "", points: [{ t: 1, v: 100 }] }];
    expect(deriveFindings(a).some((x) => x.title.includes("Disk IOPS"))).toBe(false);
  });

  test("disk throughput: derived read+write MiB/s against the provisioned gp3 value", () => {
    const a = base();
    a.disk = {
      sizeGb: 8,
      iops: 3000,
      type: "gp3",
      throughputMibps: 125,
      usedBytes: 1,
      availBytes: 9,
      lastModifiedAt: null,
      modifiable: null,
      autoscale: null,
    };
    const MIB = 1048576;
    const mk = (title: string, mibps: number) => ({
      title,
      unit: "bytes",
      points: Array.from({ length: 121 }, (_, i) => ({
        t: 1_700_000_000 + i * 21600,
        v: mibps * MIB,
      })),
    });
    a.trends = [mk("Disk read (bytes/s)", 60), mk("Disk write (bytes/s)", 50)];
    const f = deriveFindings(a).find((x) => x.heuristicId === "disk_throughput_high");
    expect(f?.severity).toBe("med");
    expect(f?.category).toBe("Capacity");
    expect(f?.title).toContain("88% of provisioned");
    expect(f?.remediation).toBeTruthy();
    expect(f?.whyItMatters).toBeTruthy();
    expect(f?.docUrl).toContain("supabase.com");
    // Throughput does not trip the IOPS card and vice versa.
    expect(deriveFindings(a).some((x) => x.title.includes("Disk IOPS"))).toBe(false);
    a.trends = [mk("Disk read (bytes/s)", 10), mk("Disk write (bytes/s)", 10)];
    expect(deriveFindings(a).some((x) => x.heuristicId === "disk_throughput_high")).toBe(false);
  });

  test("txid wraparound flagged high past 40%", () => {
    const a = base();
    a.sql.txidWraparound = [
      { schema: "public", table: "public.events", xid_age: 900000000, pct_wraparound: 45 },
      { schema: "public", table: "public.small", xid_age: 100, pct_wraparound: 0 },
    ];
    const f = deriveFindings(a).find((x) => x.anchor === "#txid");
    expect(f?.severity).toBe("high");
    expect(f?.category).toBe("Capacity");
    expect(f?.title).toContain("45%");
  });

  test("txid wraparound med between 20-40%, none below 20%", () => {
    const a = base();
    a.sql.txidWraparound = [{ schema: "public", table: "public.x", pct_wraparound: 25 }];
    expect(deriveFindings(a).find((x) => x.anchor === "#txid")?.severity).toBe("med");
    a.sql.txidWraparound = [{ schema: "public", table: "public.x", pct_wraparound: 12 }];
    expect(deriveFindings(a).some((x) => x.anchor === "#txid")).toBe(false);
  });

  test("wraparound_log_warning through deriveFindings: cutoff warning is med, names the slot, and the holder planes gate the wording", () => {
    const a = base();
    a.sql.freezeLog = {
      mustVacuumWithin: null,
      mustVacuumMultixactsBefore: null,
      oldestXminWarnings: 7,
      oldestMultixactWarnings: 0,
      antiWraparoundVacuums: 0,
      relations: [],
      samples: [],
    };
    a.sql.databaseFreezeAge = [{ xid_age: 250_000_000, remaining: 1_896_483_648 }];
    a.sql.replicationSlots = [
      { slot_name: "cdc_slot", slot_type: "logical", active: true, xmin_age: 240_000_000 },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "wraparound_log_warning");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("held back far in the past");
    expect(f?.evidence).toContain("cdc_slot");
    // A failed holder plane must not read as "no holder".
    a.sql.replicationSlots = [];
    a.errors = [{ source: "sql:xminHolders", message: "denied" }];
    const g = deriveFindings(a).find((x) => x.heuristicId === "wraparound_log_warning");
    expect(g?.evidence).toContain("did not all run");
    // The wrap warning itself stays high.
    a.sql.freezeLog.mustVacuumWithin = 30_000_000;
    expect(
      deriveFindings(a).find((x) => x.heuristicId === "wraparound_log_warning")?.severity,
    ).toBe("high");
  });

  test("inactive replication slot retaining WAL -> high Capacity finding", () => {
    const a = base();
    a.sql.replicationSlots = [
      { slot_name: "cdc", slot_type: "logical", active: false, retained_wal_bytes: 5_000_000 },
    ];
    const f = deriveFindings(a).find((x) => x.anchor === "#slots");
    expect(f?.severity).toBe("high");
    expect(f?.title).toContain("1 inactive replication slot");
  });

  test("active slot lagging >1GB -> med; small lag ignored", () => {
    const a = base();
    a.sql.replicationSlots = [
      { slot_name: "rep", slot_type: "physical", active: true, retained_wal_bytes: 2_147_483_648 },
    ];
    expect(deriveFindings(a).find((x) => x.anchor === "#slots")?.severity).toBe("med");
    a.sql.replicationSlots = [
      { slot_name: "rep", slot_type: "physical", active: true, retained_wal_bytes: 1000 },
    ];
    expect(deriveFindings(a).some((x) => x.anchor === "#slots")).toBe(false);
  });

  test("edge function high 5xx rate -> Performance finding", () => {
    const a = base();
    a.functionStats = [
      {
        slug: "boom",
        requests: 4,
        success: 0,
        clientErr: 0,
        serverErr: 4,
        avgExecMs: 500,
        maxExecMs: 900,
      },
      {
        slug: "hello",
        requests: 18,
        success: 10,
        clientErr: 8,
        serverErr: 0,
        avgExecMs: 470,
        maxExecMs: 2600,
      },
    ];
    const fns = deriveFindings(a).filter((x) => x.anchor === "#functions");
    expect(fns).toHaveLength(1);
    expect(fns[0]?.severity).toBe("high");
    expect(fns[0]?.title).toContain("boom");
    expect(fns[0]?.title).toContain("100% 5xx");
  });

  test("edge function low sample or clean -> no finding", () => {
    const a = base();
    a.functionStats = [
      {
        slug: "rare",
        requests: 2,
        success: 0,
        clientErr: 0,
        serverErr: 2,
        avgExecMs: 1,
        maxExecMs: 1,
      },
      {
        slug: "ok",
        requests: 100,
        success: 100,
        clientErr: 0,
        serverErr: 0,
        avgExecMs: 1,
        maxExecMs: 1,
      },
    ];
    expect(deriveFindings(a).some((x) => x.anchor === "#functions")).toBe(false);
  });

  test("autovacuum finding fires only on overdue tables", () => {
    const a = base();
    a.sql.deadTuples = [
      { table: "public.a", dead_rows: 9000, autovacuum_at: 500, overdue: "yes" },
      { table: "public.b", dead_rows: 10, autovacuum_at: 500, overdue: "no" },
    ];
    const f = deriveFindings(a).find((x) => x.anchor === "#deadtuples");
    expect(f?.category).toBe("Capacity");
    expect(f?.title).toContain("1 table past the autovacuum");
    a.sql.deadTuples = [{ table: "public.b", dead_rows: 10, autovacuum_at: 500, overdue: "no" }];
    expect(deriveFindings(a).some((x) => x.anchor === "#deadtuples")).toBe(false);
  });

  test("role near its connection limit -> Capacity finding", () => {
    const a = base();
    a.sql.roleStats = [
      { role: "authenticator", connections: 48, conn_limit: 60 },
      { role: "postgres", connections: 2, conn_limit: 60 },
    ];
    const f = deriveFindings(a).find((x) => x.anchor === "#roles");
    expect(f?.title).toContain("authenticator");
    expect(f?.title).toContain("80%");
    expect(deriveFindings(a).filter((x) => x.anchor === "#roles")).toHaveLength(1);
  });

  test("estimated bloat flagged over 50MB, med over 500MB", () => {
    const a = base();
    a.sql.bloat = [{ name: "public.big", bloat_x: 3.1, waste: "120 MB", waste_bytes: 125829120 }];
    const f = deriveFindings(a).find((x) => x.anchor === "#bloat");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("public.big");
    a.sql.bloat = [{ name: "public.huge", bloat_x: 5, waste: "800 MB", waste_bytes: 838860800 }];
    expect(deriveFindings(a).find((x) => x.anchor === "#bloat")?.severity).toBe("med");
    a.sql.bloat = [{ name: "public.tiny", bloat_x: 2, waste: "1 MB", waste_bytes: 1048576 }];
    expect(deriveFindings(a).some((x) => x.anchor === "#bloat")).toBe(false);
  });

  test("estimate is labelled as an estimate; churn note names the hot-write source", () => {
    const a = base();
    a.sql.bloat = [
      { name: "public.churned", bloat_x: 4.1, waste: "7 GB", waste_bytes: 7_600_000_000 },
    ];
    a.sql.topByCalls = [
      {
        queryid: "1",
        calls: 3_000_000,
        query: 'UPDATE "public"."churned" SET "n" = "n" + $1 WHERE "id" = $2',
      },
    ];
    const f = deriveFindings(a).find((x) => x.anchor === "#bloat");
    expect(f?.title).toContain("estimated reclaimable");
    expect(f?.title).toContain("pg_stats estimate");
    expect(f?.evidence).toContain("3,000,000 UPDATE calls");
  });

  test("exact pgstattuple bloat is preferred over the estimate, labelled measured", () => {
    const a = base();
    // Estimate says one thing; the measured pgstattuple row should win.
    a.sql.bloat = [{ name: "public.est", bloat_x: 2, waste: "120 MB", waste_bytes: 125_829_120 }];
    a.sql.bloatExact = [
      { name: "public.churned", reclaimable_bytes: 900_000_000, reclaimable: "858 MB" },
    ];
    const f = deriveFindings(a).find((x) => x.anchor === "#bloat");
    expect(f?.title).toContain("public.churned");
    expect(f?.title).toContain("measured via pgstattuple");
    expect(f?.severity).toBe("med"); // 858MB > 500MB med threshold
    expect(deriveFindings(a).filter((x) => x.anchor === "#bloat")).toHaveLength(1);
  });

  test("storage concentration: largest table flagged as a share of the DB", () => {
    const a = base();
    a.sql.dbSizeBytes = 60_000_000_000;
    a.sql.biggestTables = [
      {
        schema: "public",
        table: "public.dominant",
        total_size: "33 GB",
        index_size: "15 GB",
        total_bytes: 33_000_000_000,
        index_bytes: 15_000_000_000,
        live_rows: 60_000_000,
      },
    ];
    const f = deriveFindings(a).find((x) => x.title.includes("of the database"));
    expect(f?.category).toBe("Capacity");
    expect(f?.title).toContain("public.dominant is 55% of the database");
    expect(f?.evidence).toContain("indexes");
  });

  test("storage concentration does NOT fire below the 25% threshold", () => {
    const a = base();
    a.sql.dbSizeBytes = 100_000_000_000;
    a.sql.biggestTables = [
      {
        table: "public.small",
        total_size: "10 GB",
        index_size: "1 GB",
        total_bytes: 10_000_000_000,
        index_bytes: 1_000_000_000,
        live_rows: 1,
      },
    ];
    expect(deriveFindings(a).some((x) => x.title.includes("of the database"))).toBe(false);
  });

  test("index-heavy tables flagged (>=40% indexes, >=1GB), capped at 3, worst-first", () => {
    const a = base();
    a.sql.dbSizeBytes = 500_000_000_000; // avoid tripping storage_concentration
    const mk = (name: string, totalGb: number, idxFrac: number) => ({
      table: name,
      total_size: `${totalGb} GB`,
      index_size: `${Math.round(totalGb * idxFrac)} GB`,
      total_bytes: totalGb * 1_000_000_000,
      index_bytes: Math.round(totalGb * idxFrac) * 1_000_000_000,
      live_rows: 1,
    });
    a.sql.biggestTables = [
      mk("public.a", 10, 0.5), // 5GB idx
      mk("public.b", 8, 0.6), // 4.8GB idx
      mk("public.c", 6, 0.45), // 2.7GB idx
      mk("public.d", 4, 0.45), // 1.8GB idx - should be capped out
      mk("public.small", 0.5, 0.9), // under 1GB floor -> ignored
    ];
    const heavy = deriveFindings(a).filter((x) => x.title.includes("index-heavy"));
    expect(heavy).toHaveLength(3);
    // Worst-first by absolute index size: a (5GB) before b (4.8GB) before c (2.7GB).
    expect(heavy[0]?.title).toContain("public.a");
    expect(heavy.some((x) => x.title.includes("public.d"))).toBe(false);
    expect(heavy.some((x) => x.title.includes("public.small"))).toBe(false);
  });

  test("point-in-time blocking + long-running fire when non-empty", () => {
    const a = base();
    a.sql.blocking = [{ blocked_pid: 1, blocking_pid: 2 }];
    a.sql.longRunning = [{ pid: 3, duration: "00:06:00" }];
    const f = deriveFindings(a);
    const blk = f.find((x) => x.anchor === "#blocking");
    const lr = f.find((x) => x.anchor === "#longrunning");
    expect(blk?.severity).toBe("high");
    expect(lr?.severity).toBe("med");
    expect(lr?.title).toContain("1 query running > 5 min");
  });

  test("pooler clients-waiting finding uses the current metric name", () => {
    const a = base();
    a.metrics.samples = [
      { name: "pgbouncer_pools_client_waiting_connections", labels: { db: "a" }, value: 4 },
      { name: "pgbouncer_pools_client_waiting_connections", labels: { db: "b" }, value: 1 },
    ];
    const f = deriveFindings(a).find((x) => x.title.includes("waiting on the pooler"));
    expect(f?.category).toBe("Capacity");
    expect(f?.title).toContain("4 clients");
  });

  // work-pg-analyser#67: a hosted run caught 1 storage client waiting with
  // maxwait 0 while its pool had a server connection logging in - a connection
  // being opened, not a queue. PgBouncer SHOW POOLS: maxwait is how long the
  // oldest client in the queue has waited, in seconds.
  const pool = (name: string, value: number, user = "supabase_storage_admin") => ({
    name,
    labels: { database: "postgres", user },
    value,
  });
  test("pooler_clients_waiting: maxwait 0 with a server logging in is low, not med", () => {
    const a = base();
    a.metrics.samples = [
      pool("pgbouncer_pools_client_waiting_connections", 1),
      pool("pgbouncer_pools_client_maxwait_seconds", 0),
      pool("pgbouncer_pools_server_login_connections", 1),
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "pooler_clients_waiting");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("under 1 s");
    expect(f?.evidence).toContain("supabase_storage_admin");
    expect(f?.evidence).toContain("logging in");
  });

  test("pooler_clients_waiting: a client queued for seconds stays med", () => {
    const a = base();
    a.metrics.samples = [
      pool("pgbouncer_pools_client_waiting_connections", 3, "authenticator"),
      pool("pgbouncer_pools_client_maxwait_seconds", 4, "authenticator"),
      pool("pgbouncer_pools_client_waiting_connections", 1),
      pool("pgbouncer_pools_client_maxwait_seconds", 0),
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "pooler_clients_waiting");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("3 clients");
    expect(f?.evidence).toContain("oldest 4 s");
  });

  test("pooler_clients_waiting: no maxwait on the scrape keeps the old med grade", () => {
    const a = base();
    a.metrics.samples = [pool("pgbouncer_pools_client_waiting_connections", 2)];
    const f = deriveFindings(a).find((x) => x.heuristicId === "pooler_clients_waiting");
    expect(f?.severity).toBe("med");
  });

  // Grading looked at the pools that had a maxwait sample
  // only, so a waiting pool with no maxwait (unknown wait) next to a pool with
  // maxwait 0 read as "every wait under a second" and graded low, while the
  // same unknown pool alone graded med. Grade per pool.
  test("pooler_clients_waiting: a waiting pool with no maxwait beside a maxwait-0 pool stays med", () => {
    const a = base();
    a.metrics.samples = [
      pool("pgbouncer_pools_client_waiting_connections", 2, "authenticator"),
      pool("pgbouncer_pools_client_waiting_connections", 1),
      pool("pgbouncer_pools_client_maxwait_seconds", 0),
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "pooler_clients_waiting");
    expect(f?.severity).toBe("med");
    expect(f?.title).not.toContain("under 1 s");
    expect(f?.evidence).toContain("authenticator");
    expect(f?.evidence).toContain("no maxwait");
  });

  test("pooler_clients_waiting: every waiting pool with a maxwait under 1 s is low", () => {
    const a = base();
    a.metrics.samples = [
      pool("pgbouncer_pools_client_waiting_connections", 2, "authenticator"),
      pool("pgbouncer_pools_client_maxwait_seconds", 0, "authenticator"),
      pool("pgbouncer_pools_client_waiting_connections", 1),
      pool("pgbouncer_pools_client_maxwait_seconds", 0),
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "pooler_clients_waiting");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("under 1 s");
  });

  test("idle-in-transaction disabled flagged", () => {
    const a = base();
    a.sql.pgSettings = [{ name: "idle_in_transaction_session_timeout", setting: "0", unit: "ms" }];
    expect(deriveFindings(a).some((f) => f.title.includes("idle_in_transaction"))).toBe(true);
  });

  test("positives: healthy cache + wrapped+indexed RLS + PITR emitted", () => {
    const a = base();
    a.sql.cacheHitPct = 99.6;
    a.sql.rlsPolicies = [
      { table: "public.x", policyname: "p1", cmd: "SELECT", unwrapped_auth: false },
    ];
    a.sql.rlsUnindexed = [];
    a.sql.indexStats = [{ schema: "public", table: "public.x", index: "public.i", unused: false }];
    a.backups = { pitr_enabled: true };
    const p = derivePositives(a).map((x) => x.title);
    expect(p.some((t) => t.includes("Cache hit ratio 99.6%"))).toBe(true);
    expect(p.some((t) => t.includes("All 1 RLS policy wraps auth"))).toBe(true);
    expect(p.some((t) => t.includes("All application RLS policy columns are indexed"))).toBe(true);
    expect(p.some((t) => t.includes("No unused indexes"))).toBe(true);
    expect(p.some((t) => t.includes("PITR"))).toBe(true);
  });

  test("positives: WAL-archiving proxy fires only in no-PAT mode, worded as inference", () => {
    // No-PAT: backups plane absent, superuser SQL sees active WAL archiving.
    const a = base();
    a.backups = null;
    a.sql.walArchiving = [{ archive_mode: "on", archived_count: 1234, failed_count: 0 }];
    const p = derivePositives(a).map((x) => x.title);
    expect(p.some((t) => t.includes("Continuous WAL archiving is active"))).toBe(true);
    // Inference wording only - it must NOT claim the PITR add-on flag.
    expect(p.some((t) => t === "Point-in-time recovery (PITR) is enabled")).toBe(false);
  });

  test("positives: WAL-archiving proxy suppressed when the backups plane is present (PAT)", () => {
    // PAT mode owns the authoritative flag; the SQL proxy must not double-emit
    // or contradict it. pitr_enabled:false + archive_mode on -> no proxy claim.
    const a = base();
    a.backups = { pitr_enabled: false };
    a.sql.walArchiving = [{ archive_mode: "on", archived_count: 999, failed_count: 0 }];
    const p = derivePositives(a).map((x) => x.title);
    expect(p.some((t) => t.includes("WAL archiving"))).toBe(false);
    expect(p.some((t) => t.includes("PITR"))).toBe(false);
  });

  test("positives: WAL-archiving proxy silent when archive_mode is off", () => {
    const a = base();
    a.backups = null;
    a.sql.walArchiving = [{ archive_mode: "off", archived_count: 0, failed_count: 0 }];
    expect(derivePositives(a).some((x) => x.title.includes("WAL archiving"))).toBe(false);
  });

  test("finding: pitr_absent fires in no-PAT when WAL archiving is not live", () => {
    const a = base();
    a.backups = null;
    a.sql.walArchiving = [{ archive_mode: "off", archived_count: 0 }];
    const f = deriveFindings(a).map((x) => x.title);
    expect(f.some((t) => t.includes("No continuous WAL archiving detected"))).toBe(true);
  });

  test("finding: pitr_absent remediation targets generic self-hosted Postgres (no-PAT)", () => {
    const a = base();
    a.backups = null;
    a.meta.managementApi = false;
    a.sql.walArchiving = [{ archive_mode: "off", archived_count: 0 }];
    const f = deriveFindings(a).find((x) => x.title.includes("No continuous WAL archiving"));
    expect(f?.remediation).toContain("archive_command");
    expect(f?.remediation).toContain("off-site");
    expect(f?.remediation).not.toContain("Pro+");
    expect(f?.remediation).not.toContain("Dashboard");
    expect(f?.docUrl).toContain("continuous-archiving");
  });

  test("finding: pitr_absent on a hosted project (PAT, backups plane failed) points at the PITR add-on, not archive_command", () => {
    const a = base();
    a.backups = null; // managementApi undefined = PAT mode; the plane returned null
    a.sql.walArchiving = [{ archive_mode: "off", archived_count: 0 }];
    const f = deriveFindings(a).find((x) => x.title.includes("No continuous WAL archiving"));
    expect(f).toBeDefined();
    expect(f?.remediation).toContain("PITR add-on");
    expect(f?.remediation).not.toContain("archive_command");
    expect(f?.remediation).not.toContain("archive_mode");
    expect(f?.howToVerify ?? "").not.toContain("archive_mode=on");
  });

  test("finding: pitr_absent suppressed when the backups plane is present (PAT)", () => {
    const a = base();
    a.backups = { pitr_enabled: false };
    a.sql.walArchiving = [{ archive_mode: "off", archived_count: 0 }];
    expect(deriveFindings(a).some((x) => x.title.includes("WAL archiving"))).toBe(false);
  });

  test("finding: hba_weak_auth fires on trust auth from a non-loopback address", () => {
    const a = base();
    a.sql.hbaRules = [
      {
        type: "host",
        database: "all",
        user_name: "all",
        address: "10.0.0.0",
        auth_method: "trust",
      },
    ];
    const f = deriveFindings(a).map((x) => x.title);
    expect(f.some((t) => t.includes("weak/no authentication"))).toBe(true);
  });

  test("finding: hba_weak_auth silent on standard Supabase scram host rules (no noise)", () => {
    const a = base();
    // The real-world Supabase default: all host rules use scram-sha-256.
    a.sql.hbaRules = [
      {
        type: "host",
        database: "all",
        user_name: "all",
        address: "0.0.0.0",
        auth_method: "scram-sha-256",
      },
      {
        type: "host",
        database: "all",
        user_name: "all",
        address: "::",
        auth_method: "scram-sha-256",
      },
    ];
    expect(deriveFindings(a).some((x) => x.title.includes("weak/no authentication"))).toBe(false);
  });

  test("finding: hba_weak_auth ignores loopback trust and replication rules", () => {
    const a = base();
    a.sql.hbaRules = [
      {
        type: "host",
        database: "all",
        user_name: "all",
        address: "127.0.0.1",
        auth_method: "trust",
      },
      { type: "host", database: "all", user_name: "all", address: "::1", auth_method: "trust" },
      {
        type: "host",
        database: "replication",
        user_name: "all",
        address: "0.0.0.0",
        auth_method: "trust",
      },
    ];
    expect(deriveFindings(a).some((x) => x.title.includes("weak/no authentication"))).toBe(false);
  });

  test("positives: nothing asserted on a degraded/unreachable project", () => {
    const a = base();
    a.sql.cacheHitPct = 99.9;
    a.meta.status = "INACTIVE";
    expect(derivePositives(a)).toHaveLength(0);
    const b = base();
    b.sql.cacheHitPct = 99.9;
    b.errors = [{ source: "sql:dbSize", message: "unreachable" }];
    expect(derivePositives(b)).toHaveLength(0);
  });

  test("positives: a finding and its positive are mutually exclusive", () => {
    const a = base();
    a.sql.cacheHitPct = 92; // below target -> finding, not a positive
    expect(deriveFindings(a).some((f) => f.title.includes("Cache hit ratio 92%"))).toBe(true);
    expect(derivePositives(a).some((p) => p.title.includes("Cache hit"))).toBe(false);
  });

  test("findings sorted high -> low severity", () => {
    const a = base();
    a.advisors.security = [{ name: "x", title: "Critical thing", level: "ERROR" }];
    a.sql.cacheHitPct = 95; // med
    a.sql.indexStats = [{ schema: "public", table: "public.x", index: "public.i", unused: true }]; // low
    const sev = deriveFindings(a).map((f) => f.severity);
    expect(sev).toEqual(
      [...sev].sort((x, y) => ({ high: 0, med: 1, low: 2 })[x] - { high: 0, med: 1, low: 2 }[y]),
    );
  });

  test("memory-pressure finding fires on sustained major-fault / swap-in rate", () => {
    const pts = (v: number) => [
      { t: 1, v },
      { t: 2, v },
      { t: 3, v },
    ];
    // below threshold -> no finding (avg 5 faults/s, 0 swap-in)
    const calm = base();
    calm.trends = [
      { title: "Major page faults/s", unit: "", points: pts(5) },
      { title: "Swap-in pages/s", unit: "", points: pts(0) },
    ];
    expect(deriveFindings(calm).some((f) => f.title.includes("Memory pressure"))).toBe(false);

    // sustained above threshold -> med Capacity finding, names the rate
    const hot = base();
    hot.trends = [
      { title: "Major page faults/s", unit: "", points: pts(34) },
      { title: "Swap-in pages/s", unit: "", points: pts(7) },
    ];
    const f = deriveFindings(hot).find((x) => x.title.includes("Memory pressure"));
    expect(f).toBeDefined();
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("major faults/s");
  });

  test("PSI saturation finding fires on sustained stall %, names the resource", () => {
    const pts = (v: number) => [
      { t: 1, v },
      { t: 2, v },
    ];
    const calm = base();
    calm.trends = [{ title: "CPU stall (PSI %)", unit: "%", points: pts(5) }];
    expect(deriveFindings(calm).some((f) => f.title.includes("Resource saturation"))).toBe(false);

    const hot = base();
    hot.trends = [
      { title: "CPU stall (PSI %)", unit: "%", points: pts(45) },
      { title: "I/O stall (PSI %)", unit: "%", points: pts(30) },
      { title: "Memory stall (PSI %)", unit: "%", points: pts(2) },
    ];
    const f = deriveFindings(hot).find((x) => x.title.includes("Resource saturation"));
    expect(f).toBeDefined();
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("CPU");
    expect(f?.title).toContain("I/O");
    expect(f?.title).not.toContain("memory"); // below threshold, omitted
  });

  test("OOM-kill finding fires on any nonzero rate", () => {
    const zero = base();
    zero.trends = [{ title: "OOM kills/s", unit: "", points: [{ t: 1, v: 0 }] }];
    expect(deriveFindings(zero).some((f) => f.title.includes("OOM killer"))).toBe(false);

    const killed = base();
    killed.trends = [{ title: "OOM kills/s", unit: "", points: [{ t: 1, v: 0.01 }] }];
    const f = deriveFindings(killed).find((x) => x.title.includes("OOM killer"));
    expect(f).toBeDefined();
    expect(f?.severity).toBe("high");
  });

  test("EBS-balance finding fires only when the series exists (absent != 0%)", () => {
    // series absent -> must NOT fire (a missing series is not 0% balance)
    const noSeries = base();
    noSeries.trends = [];
    expect(deriveFindings(noSeries).some((f) => f.title.includes("EBS burst balance"))).toBe(false);

    // healthy balance present -> no finding
    const healthy = base();
    healthy.trends = [{ title: "EBS IOPS balance (%)", unit: "%", points: [{ t: 1, v: 95 }] }];
    expect(deriveFindings(healthy).some((f) => f.title.includes("EBS burst balance"))).toBe(false);

    // depleting balance present -> high Capacity finding
    const low = base();
    low.trends = [
      {
        title: "EBS IOPS balance (%)",
        unit: "%",
        points: [
          { t: 1, v: 60 },
          { t: 2, v: 12 },
        ],
      },
    ];
    const f = deriveFindings(low).find((x) => x.title.includes("EBS burst balance"));
    expect(f).toBeDefined();
    expect(f?.severity).toBe("high");
    expect(f?.title).toContain("IOPS");
  });
});

describe("trend findings graded on the recent window, not stale history", () => {
  const DAY = 86400;
  // 90 daily points: `old` for the first 60 days, `recent` for the last 30.
  const split = (old: number, recent: number) =>
    Array.from({ length: 90 }, (_, i) => ({ t: i * DAY, v: i < 60 ? old : recent }));

  test("paging that stopped weeks ago is low and dated, not 'working set paging'", () => {
    // Shape: sustained paging on a smaller instance, none after a compute
    // upgrade. The 90d fraction (67%) is past the sustained line on its own.
    const a = base();
    a.trends = [
      { title: "Major page faults/s", unit: "", points: split(50, 0) },
      { title: "Swap-in pages/s", unit: "", points: split(0, 0) },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "mem_pressure_paging");
    expect(f?.severity).toBe("low");
    expect(f?.title).not.toContain("working set paging");
    expect(f?.title).toContain("none in the last 14d");
    expect(f?.title).toContain("1970-03-01"); // last point above threshold (day 59)
  });

  test("card13: one recent hot sample under the episodic share is not 'none in the last 14d'", () => {
    // Shape: paging stopped weeks ago, but one sample above threshold landed
    // inside the last 14d. 4 samples/day over 90d (360 points): the recent
    // window holds 57 points, so 1 hot sample is 1.75%, under pagingEpisodicFrac.
    const a = base();
    const SIX_H = DAY / 4;
    const pts = Array.from({ length: 360 }, (_, i) => ({ t: i * SIX_H, v: i < 240 ? 50 : 0 }));
    pts[340] = { t: 340 * SIX_H, v: 50 };
    a.trends = [{ title: "Major page faults/s", unit: "", points: pts }];
    const f = deriveFindings(a).find((x) => x.heuristicId === "mem_pressure_paging");
    expect(f?.severity).toBe("low");
    expect(f?.title).not.toContain("none in the last 14d");
    expect(f?.title).toContain("1 sample above threshold in the last 14d");
    expect(f?.title).toContain("below the episodic share (2%)");
    expect(f?.title).toContain(new Date(340 * SIX_H * 1000).toISOString().slice(0, 10));
  });

  test("card18: major faults and swap-in at one timestamp count as one hot sample", () => {
    const a = base();
    const SIX_H = DAY / 4;
    const mf = Array.from({ length: 360 }, (_, i) => ({ t: i * SIX_H, v: i < 240 ? 50 : 0 }));
    const si = Array.from({ length: 360 }, (_, i) => ({ t: i * SIX_H, v: i < 240 ? 2048 : 0 }));
    mf[340] = { t: 340 * SIX_H, v: 50 };
    si[340] = { t: 340 * SIX_H, v: 2048 };
    a.trends = [
      { title: "Major page faults/s", unit: "", points: mf },
      { title: "Swap-in pages/s", unit: "", points: si },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "mem_pressure_paging");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("1 sample above threshold in the last 14d");
    expect(f?.title).not.toContain("2 samples above threshold in the last 14d");
  });

  test("paging that continues into the recent window keeps its grade", () => {
    const a = base();
    a.trends = [{ title: "Major page faults/s", unit: "", points: split(50, 50) }];
    const f = deriveFindings(a).find((x) => x.heuristicId === "mem_pressure_paging");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("working set paging");
    // The grade's basis (the recent window) is in the title, not only the 90d share.
    expect(f?.title).toContain("100% of the last 14d");
  });

  test("a single healed EBS depletion weeks ago is low", () => {
    const a = base();
    const pts = Array.from({ length: 90 }, (_, i) => ({ t: i * DAY, v: i === 20 ? 0 : 99 }));
    a.trends = [{ title: "EBS IOPS balance (%)", unit: "%", points: pts }];
    const f = deriveFindings(a).find((x) => x.heuristicId === "ebs_balance_low");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("currently 99%");
  });

  test("an estimated bloat near 1x is low, however many bytes it is", () => {
    // pg_stats estimate of 1.1x on a large table: ~1 GB "reclaimable" is
    // inside the estimator's noise, not a pg_repack case.
    const a = base();
    a.sql.bloat = [
      { name: "public.events", bloat_x: "1.1", waste: "962 MB", waste_bytes: "1008779264" },
    ];
    expect(deriveFindings(a).find((x) => x.heuristicId === "table_bloat")?.severity).toBe("low");
    a.sql.bloat = [
      { name: "public.events", bloat_x: "2.4", waste: "962 MB", waste_bytes: "1008779264" },
    ];
    expect(deriveFindings(a).find((x) => x.heuristicId === "table_bloat")?.severity).toBe("med");
  });

  test("disk_oversized does not tell the reader to shrink the volume in settings", () => {
    // Supabase docs: a disk can be increased but not decreased; it right-sizes
    // to 1.2x the database size during a project upgrade.
    const a = base();
    a.trends = [
      { title: "Disk used (%)", unit: "%", points: split(6, 6) },
      { title: "Disk size (bytes)", unit: "bytes", points: split(2000 * 2 ** 30, 2000 * 2 ** 30) },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "disk_oversized");
    expect(f?.remediation).not.toContain("size_gb");
    expect(f?.remediation).toContain("project upgrade");
    expect(f?.docUrl).toContain("reducing-disk-size");
  });

  test("the cache-hit positive names a short stats window", () => {
    const a = base();
    a.sql.cacheHitPct = 99.6;
    a.sql.statsResetAge = "1 day 15:00:52";
    const p = derivePositives(a).find((x) => x.title.startsWith("Cache hit ratio"));
    expect(p?.title).toContain("stats window");
  });

  test("'CPU well-provisioned' describes the recent window, not a 90d average", () => {
    // Shape: a quiet first two months, then 70-90% busy in the last two weeks.
    // The 90d mean (~40%) had read "well-provisioned" for an instance that
    // was running hot.
    const a = base();
    const pts = Array.from({ length: 90 }, (_, i) => ({
      t: i * DAY,
      v: i < 76 ? 30 : 70 + (i % 3) * 10,
    }));
    a.trends = [{ title: "CPU utilization (%)", unit: "%", points: pts }];
    expect(derivePositives(a).some((p) => p.title.startsWith("CPU well-provisioned"))).toBe(false);
    // Steady moderate load still earns it, scoped to the recent window.
    a.trends = [{ title: "CPU utilization (%)", unit: "%", points: split(40, 40) }];
    const p = derivePositives(a).find((x) => x.title.startsWith("CPU well-provisioned"));
    expect(p?.title).toContain("last 14d");
  });

  test("a healed EBS depletion inside the recent window stays med", () => {
    const a = base();
    const pts = Array.from({ length: 90 }, (_, i) => ({ t: i * DAY, v: i === 85 ? 0 : 99 }));
    a.trends = [{ title: "EBS IOPS balance (%)", unit: "%", points: pts }];
    const f = deriveFindings(a).find((x) => x.heuristicId === "ebs_balance_low");
    expect(f?.severity).toBe("med");
  });
});

describe("trend-driven capacity findings (data-aware)", () => {
  const DAY = 86400;
  // n points evenly spaced over spanDays, values start..end linearly.
  const series = (n: number, spanDays: number, start: number, end: number) =>
    Array.from({ length: n }, (_, i) => ({
      t: Math.floor((i * spanDays * DAY) / (n - 1)),
      v: start + (i * (end - start)) / (n - 1),
    }));

  test("CPU sustained high -> cpu_saturated (high); a single snapshot does NOT fire", () => {
    const hot = base();
    hot.trends = [{ title: "CPU utilization (%)", unit: "%", points: series(15, 10, 85, 88) }];
    const f = deriveFindings(hot).find((x) => x.title.includes("CPU sustained high"));
    expect(f?.severity).toBe("high");

    // same values but only 3 points -> insufficient history -> dormant
    const thin = base();
    thin.trends = [{ title: "CPU utilization (%)", unit: "%", points: series(3, 10, 85, 88) }];
    expect(deriveFindings(thin).some((x) => x.title.includes("CPU sustained"))).toBe(false);
  });

  test("CPU idle over a long window -> cpu_oversized (downsize)", () => {
    const idle = base();
    idle.trends = [{ title: "CPU utilization (%)", unit: "%", points: series(15, 15, 8, 12) }];
    const f = deriveFindings(idle).find((x) => x.title.includes("consistently idle"));
    expect(f?.severity).toBe("low");

    // idle but only 5 days of history -> not confident enough to suggest downsize
    const short = base();
    short.trends = [{ title: "CPU utilization (%)", unit: "%", points: series(15, 5, 8, 12) }];
    expect(deriveFindings(short).some((x) => x.title.includes("consistently idle"))).toBe(false);
  });

  // 60 daily points; the implied max_connections (DB connections / ceiling %)
  // steps from 160 to 240 at changeDay - a compute change on Supabase.
  const sized = (changeDay: number, cpu: (d: number) => number, mem: (d: number) => number) => {
    const days = Array.from({ length: 60 }, (_, d) => d);
    const pt = (f: (d: number) => number) => days.map((d) => ({ t: d * DAY, v: f(d) }));
    const a = base();
    a.trends = [
      { title: "CPU utilization (%)", unit: "%", points: pt(cpu) },
      { title: "Memory used (%)", unit: "%", points: pt(mem) },
      { title: "DB connections", unit: "", points: pt(() => 40) },
      {
        title: "Connection ceiling (%)",
        unit: "%",
        points: pt((d) => (40 / (d < changeDay ? 160 : 240)) * 100),
      },
    ];
    return a;
  };
  const idleCard = (a: ReturnType<typeof base>) =>
    deriveFindings(a).find((x) => x.title.includes("consistently idle"));

  test("cpu_oversized grades only the current compute size", () => {
    // busy before the change (whole-window p95 40%), idle after -> fires on the segment
    const f = idleCard(
      sized(
        20,
        (d) => (d < 20 ? 40 : 5),
        () => 20,
      ),
    );
    expect(f?.title).toContain("since the last compute change");
    expect(f?.title).toContain("memory p95 20%");
    expect(f?.title).not.toContain("over-provisioned");
  });

  test("cpu_oversized stays quiet when memory has no headroom for a smaller size", () => {
    expect(
      idleCard(
        sized(
          20,
          () => 5,
          () => 70,
        ),
      ),
    ).toBeUndefined();
  });

  test("cpu_oversized stays quiet when the current size is younger than the minimum window", () => {
    expect(
      idleCard(
        sized(
          50,
          () => 5,
          () => 20,
        ),
      ),
    ).toBeUndefined();
  });

  test("Memory sustained high -> mem_saturated", () => {
    const m = base();
    m.trends = [{ title: "Memory used (%)", unit: "%", points: series(15, 10, 90, 92) }];
    expect(deriveFindings(m).some((x) => x.title.includes("Memory sustained high"))).toBe(true);
  });

  test("Disk filling fast -> projection fires; slow fill (beyond trust horizon) does NOT", () => {
    const fast = base();
    fast.trends = [{ title: "Disk used (%)", unit: "%", points: series(15, 10, 50, 80) }];
    const f = deriveFindings(fast).find((x) => x.title.includes("Data disk filling"));
    expect(f).toBeDefined();
    expect(f?.severity).toBe("high"); // ~7 days to full
    expect(f?.title).toContain("days to full");

    // rising, but so slowly that 100% is ~490 days out (>> 3x the 10d span) -> suppressed
    const slow = base();
    slow.trends = [{ title: "Disk used (%)", unit: "%", points: series(15, 10, 50, 51) }];
    expect(deriveFindings(slow).some((x) => x.title.includes("filling"))).toBe(false);
  });
});

describe("trend-driven tuning findings", () => {
  const DAY = 86400;
  const flat = (n: number, spanDays: number, v: number) =>
    Array.from({ length: n }, (_, i) => ({ t: Math.floor((i * spanDays * DAY) / (n - 1)), v }));

  test("checkpoint pressure fires when requested checkpoints dominate, not when timed", () => {
    const hot = base();
    hot.trends = [
      { title: "Requested checkpoints/s", unit: "", points: flat(15, 10, 0.5) },
      { title: "Timed checkpoints/s", unit: "", points: flat(15, 10, 0.5) },
    ];
    expect(deriveFindings(hot).some((f) => f.title.includes("Checkpoint pressure"))).toBe(true);

    const calm = base();
    calm.trends = [
      { title: "Requested checkpoints/s", unit: "", points: flat(15, 10, 0.05) },
      { title: "Timed checkpoints/s", unit: "", points: flat(15, 10, 1) },
    ];
    expect(deriveFindings(calm).some((f) => f.title.includes("Checkpoint pressure"))).toBe(false);
  });

  test("WAL archival backlog fires on sustained pending files", () => {
    const a = base();
    a.trends = [{ title: "WAL files pending archival", unit: "", points: flat(15, 10, 3) }];
    const f = deriveFindings(a).find((x) => x.title.includes("WAL archival falling behind"));
    expect(f?.severity).toBe("high");
  });

  test("connections ceiling fires when peak nears max_connections (from pgSettings)", () => {
    const near = base();
    near.sql.pgSettings = [{ name: "max_connections", setting: "100" }];
    near.trends = [{ title: "DB connections", unit: "", points: flat(15, 10, 90) }];
    expect(deriveFindings(near).some((f) => f.title.includes("Connections near ceiling"))).toBe(
      true,
    );

    const fine = base();
    fine.sql.pgSettings = [{ name: "max_connections", setting: "100" }];
    fine.trends = [{ title: "DB connections", unit: "", points: flat(15, 10, 40) }];
    expect(deriveFindings(fine).some((f) => f.title.includes("Connections near ceiling"))).toBe(
      false,
    );
  });
});

describe("securityConfigFindings", () => {
  function withSec(sec: NonNullable<Analysis["security"]>): Analysis {
    const a = base();
    a.security = sec;
    return a;
  }
  const emptySec = {
    auth: null,
    networkRestrictions: null,
    sslEnforcement: null,
  } as NonNullable<Analysis["security"]>;

  test("no-PAT (security null) -> no security-config findings", () => {
    expect(deriveFindings(base()).some((f) => f.anchor === "#seccfg")).toBe(false);
  });

  test("empty network restrictions -> med finding, reachable from any IP", () => {
    const a = withSec({ ...emptySec, networkRestrictions: { config: {} } });
    const f = deriveFindings(a).find((x) => x.heuristicId === "network_restrictions_open");
    expect(f?.category).toBe("Security");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("any IP");
  });

  test("0.0.0.0/0 allowlist -> still flagged as open", () => {
    const a = withSec({
      ...emptySec,
      networkRestrictions: { config: { dbAllowedCidrs: ["0.0.0.0/0"] } },
    });
    expect(deriveFindings(a).some((f) => f.heuristicId === "network_restrictions_open")).toBe(true);
  });

  test("restricted CIDRs -> no finding, positive instead", () => {
    const a = withSec({
      ...emptySec,
      networkRestrictions: { config: { dbAllowedCidrs: ["10.0.0.0/8"] } },
    });
    expect(deriveFindings(a).some((f) => f.heuristicId === "network_restrictions_open")).toBe(
      false,
    );
    expect(
      derivePositives(a).some((p) => p.title.includes("network restrictions are configured")),
    ).toBe(true);
  });

  test("ssl enforcement off -> med finding; on -> positive", () => {
    const off = withSec({ ...emptySec, sslEnforcement: { currentConfig: { database: false } } });
    expect(deriveFindings(off).some((f) => f.heuristicId === "ssl_not_enforced")).toBe(true);
    const on = withSec({ ...emptySec, sslEnforcement: { currentConfig: { database: true } } });
    expect(deriveFindings(on).some((f) => f.heuristicId === "ssl_not_enforced")).toBe(false);
    expect(derivePositives(on).some((p) => p.title.includes("SSL enforcement is on"))).toBe(true);
  });

  test("email auto-confirm -> med; MFA absent among known fields -> low", () => {
    const a = withSec({
      ...emptySec,
      auth: { mailer_autoconfirm: true, mfa_totp_verify_enabled: false },
    });
    const f = deriveFindings(a);
    expect(f.find((x) => x.heuristicId === "auth_email_autoconfirm")?.severity).toBe("med");
    expect(f.find((x) => x.heuristicId === "auth_mfa_disabled")?.severity).toBe("low");
  });

  test("MFA enabled -> no MFA finding, positive instead", () => {
    const a = withSec({ ...emptySec, auth: { mfa_totp_verify_enabled: true } });
    expect(deriveFindings(a).some((f) => f.heuristicId === "auth_mfa_disabled")).toBe(false);
    expect(derivePositives(a).some((p) => p.title.includes("MFA factor is enabled"))).toBe(true);
  });

  test("weak password policy (short min length) -> med", () => {
    const a = withSec({
      ...emptySec,
      auth: { password_min_length: 6, password_hibp_enabled: false },
    });
    const f = deriveFindings(a).find((x) => x.heuristicId === "auth_weak_password_policy");
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("min length 6");
  });

  test("HIBP-off alone (min length OK) fires our finding in no-PAT (no advisor lint)", () => {
    const a = withSec({
      ...emptySec,
      auth: { password_min_length: 8, password_hibp_enabled: false },
    });
    const f = deriveFindings(a).find((x) => x.heuristicId === "auth_weak_password_policy");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("HIBP");
  });

  test("HIBP-off is NOT double-reported when the advisor's lint already fired", () => {
    const a = withSec({
      ...emptySec,
      auth: { password_min_length: 8, password_hibp_enabled: false },
    });
    a.advisors.security = [
      {
        name: "auth_leaked_password_protection",
        title: "Leaked Password Protection Disabled",
        level: "WARN",
      },
    ];
    // advisor owns HIBP; min length is fine -> our finding suppressed entirely.
    expect(deriveFindings(a).some((x) => x.heuristicId === "auth_weak_password_policy")).toBe(
      false,
    );
  });

  test("short min length still fires ours even when the advisor flagged HIBP (distinct signal)", () => {
    const a = withSec({
      ...emptySec,
      auth: { password_min_length: 6, password_hibp_enabled: false },
    });
    a.advisors.security = [{ name: "auth_leaked_password_protection", title: "x", level: "WARN" }];
    const f = deriveFindings(a).find((x) => x.heuristicId === "auth_weak_password_policy");
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("min length 6");
    expect(f?.evidence).not.toContain("HIBP");
  });

  test("no-MFA is NOT double-reported when the advisor's insufficient-MFA lint fired", () => {
    const a = withSec({
      ...emptySec,
      auth: { mfa_totp_verify_enabled: false, mfa_phone_verify_enabled: false },
    });
    a.advisors.security = [
      { name: "auth_insufficient_mfa_options", title: "Insufficient MFA Options", level: "WARN" },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "auth_mfa_disabled")).toBe(false);
  });

  test("anonymous users + long jwt -> low findings", () => {
    const a = withSec({
      ...emptySec,
      auth: { external_anonymous_users_enabled: true, jwt_exp: 7200 },
    });
    const f = deriveFindings(a);
    expect(f.find((x) => x.heuristicId === "auth_anonymous_users")?.severity).toBe("low");
    const jwt = f.find((x) => x.heuristicId === "auth_long_jwt");
    expect(jwt?.severity).toBe("low");
    expect(jwt?.title).toContain("120 min");
  });

  test("MFA fields entirely absent -> no MFA finding (can't assert)", () => {
    const a = withSec({ ...emptySec, auth: { jwt_exp: 3600 } });
    expect(deriveFindings(a).some((f) => f.heuristicId === "auth_mfa_disabled")).toBe(false);
  });
});

describe("extension health findings", () => {
  test("outdated extension -> low finding with version evidence", () => {
    const a = base();
    a.sql.extensions = [
      { name: "pg_stat_statements", installed: "1.10", latest: "1.10", outdated: false },
      { name: "postgis", installed: "3.3.2", latest: "3.4.0", outdated: true },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "extensions_outdated");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("postgis 3.3.2->3.4.0");
  });

  test("unindexed pgvector column -> med finding", () => {
    const a = base();
    a.sql.unindexedVectors = [{ schema: "public", table: "docs", column: "embedding" }];
    const f = deriveFindings(a).find((x) => x.heuristicId === "pgvector_unindexed");
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("public.docs.embedding");
  });

  test("unindexed pgvector: dimension + out-of-line (TOAST) surfaced in evidence", () => {
    const a = base();
    a.sql.unindexedVectors = [
      {
        schema: "public",
        table: "docs",
        column: "embedding",
        dimensions: 1536,
        storage: "extended",
        out_of_line: true,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "pgvector_unindexed");
    expect(f?.evidence).toContain("public.docs.embedding (1536d, TOASTed)");
    expect(f?.evidence).toContain("de-toast from disk");
  });

  test("pg_cron installed, no run visibility -> review nudge", () => {
    const a = base();
    a.sql.extensions = [{ name: "pg_cron", installed: "1.6", latest: "1.6", outdated: false }];
    expect(deriveFindings(a).some((x) => x.heuristicId === "pg_cron_review")).toBe(true);
  });

  test("failing cron jobs -> med finding naming them; supersedes the nudge", () => {
    const a = base();
    a.sql.extensions = [{ name: "pg_cron", installed: "1.6", latest: "1.6", outdated: false }];
    a.sql.cronJobs = [
      { jobname: "nightly-etl", schedule: "0 2 * * *", active: true, failed_runs: 3, runs_7d: 7 },
      { jobname: "cleanup", schedule: "*/5 * * * *", active: true, failed_runs: 0, runs_7d: 2016 },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "cron_job_failing");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("1 scheduled job");
    expect(f?.evidence).toContain("nightly-etl");
    // run visibility exists -> the generic nudge must NOT also fire
    expect(deriveFindings(a).some((x) => x.heuristicId === "pg_cron_review")).toBe(false);
  });

  test("healthy cron jobs -> no finding", () => {
    const a = base();
    a.sql.extensions = [{ name: "pg_cron", installed: "1.6", latest: "1.6", outdated: false }];
    a.sql.cronJobs = [
      { jobname: "cleanup", schedule: "*/5 * * * *", active: true, failed_runs: 0, runs_7d: 2016 },
    ];
    expect(deriveFindings(a).some((x) => x.anchor === "#cron")).toBe(false);
    expect(deriveFindings(a).some((x) => x.heuristicId === "pg_cron_review")).toBe(false);
  });

  test("no extension data -> no extension findings", () => {
    expect(deriveFindings(base()).some((f) => f.anchor === "#extensions")).toBe(false);
  });
});

describe("disk over-provisioning (downsize candidate)", () => {
  function withDisk(sizeGb: number, usedBytes: number, autoscale = false): Analysis {
    const a = base();
    a.disk = {
      sizeGb,
      iops: 3000,
      type: "gp3",
      throughputMibps: 125,
      usedBytes,
      availBytes: sizeGb * 1024 ** 3 - usedBytes,
      lastModifiedAt: null,
      modifiable: null,
      autoscale: autoscale ? { growthPercent: 50, minIncrementGb: 4, maxSizeGb: 500 } : null,
    };
    return a;
  }

  test("large volume, low used fraction -> disk_oversized (low)", () => {
    const a = withDisk(200, 10 * 1024 ** 3); // 200 GB, 10 GB used (5%)
    const f = deriveFindings(a).find((x) => x.heuristicId === "disk_oversized");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("over-provisioned");
  });

  test("autoscale note appears when grow-only autoscale is configured", () => {
    const a = withDisk(200, 10 * 1024 ** 3, true);
    const f = deriveFindings(a).find((x) => x.heuristicId === "disk_oversized");
    expect(f?.evidence).toContain("grow-only");
  });

  test("true-footprint math nets out reclaimable bloat + unused indexes", () => {
    const a = withDisk(200, 50 * 1024 ** 3); // 50 GB used
    a.sql.bloat = [{ name: "public.t", waste_bytes: 5 * 1024 ** 3 }];
    a.sql.indexStats = [
      {
        schema: "public",
        index: "public.idx",
        table: "public.t",
        unused: true,
        index_bytes: 2 * 1024 ** 3,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "disk_oversized");
    expect(f?.evidence).toContain("reclaimable");
    expect(f?.evidence).toContain("true footprint");
  });

  test("small volume with natural slack does NOT fire (min-waste floor)", () => {
    const a = withDisk(8, 1 * 1024 ** 3); // 8 GB, 1 GB used - only 7 GB waste
    expect(deriveFindings(a).some((x) => x.heuristicId === "disk_oversized")).toBe(false);
  });

  test("nearly-full disk fires disk_full, not disk_oversized", () => {
    const a = withDisk(100, 90 * 1024 ** 3);
    const ids = deriveFindings(a).map((x) => x.heuristicId);
    expect(ids).toContain("disk_full");
    expect(ids).not.toContain("disk_oversized");
  });
});

describe("data integrity", () => {
  test("non-zero page-checksum failures -> high finding", () => {
    const a = base();
    a.sql.checksumFailures = [
      { checksum_failures: 3, checksum_last_failure: "2026-07-01T00:00:00Z" },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "checksum_failure");
    expect(f?.severity).toBe("high");
    expect(f?.evidence).toContain("2026-07-01");
  });

  test("zero checksum failures -> no finding", () => {
    const a = base();
    a.sql.checksumFailures = [{ checksum_failures: 0, checksum_last_failure: null }];
    expect(deriveFindings(a).some((x) => x.heuristicId === "checksum_failure")).toBe(false);
  });

  test("amcheck index/heap corruption rows -> high findings", () => {
    const a = base();
    a.sql.amcheckIndex = [{ index: "public.idx", message: "item order invariant violated" }];
    a.sql.amcheckHeap = [{ table: "public.t", message: "tuple points past end" }];
    const ids = deriveFindings(a)
      .filter((f) => f.severity === "high")
      .map((f) => f.heuristicId);
    expect(ids).toContain("index_corruption");
    expect(ids).toContain("heap_corruption");
  });
});

describe("config tuning (static GUC findings)", () => {
  const guc = (name: string, setting: string, unit: string | null = null) => ({
    name,
    setting,
    unit,
  });

  test("work_mem worst case exceeding estimated RAM -> work_mem_blast", () => {
    const a = base();
    // shared_buffers 256MB (unit 8kB) -> est RAM ~1GB; work_mem 64MB x 200 conns = huge
    a.sql.pgSettings = [
      guc("shared_buffers", String((256 * 1024 * 1024) / (8 * 1024)), "8kB"),
      guc("work_mem", String(64 * 1024), "kB"),
      guc("max_connections", "200"),
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "work_mem_blast");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("med");
  });

  test("work_mem_blast grades on observed connections, not only the configured ceiling", () => {
    // Shape: a platform-default max_connections (480 on a 64 GB instance)
    // with 32 MB work_mem crosses RAM only at the ceiling; ~85 observed
    // backends stay far under it.
    const a = base();
    a.sql.pgSettings = [
      guc("shared_buffers", String((16 * 1024 ** 3) / (8 * 1024)), "8kB"), // ~64 GB RAM
      guc("work_mem", String(32 * 1024), "kB"),
      guc("max_connections", "480"),
      guc("max_parallel_workers_per_gather", "8"),
    ];
    a.sql.connections = [
      { state: "idle", backend_type: "client backend", connections: "83" },
      { state: "active", backend_type: "client backend", connections: "2" },
    ];
    const low = deriveFindings(a).find((x) => x.heuristicId === "work_mem_blast");
    expect(low?.severity).toBe("low");
    expect(low?.title).toContain("max_connections");
    expect(low?.evidence).toContain("85");
    // A trend peak near the ceiling is real exposure again.
    a.trends = [
      {
        title: "DB connections",
        unit: "",
        points: [
          { t: 1, v: 120 },
          { t: 2, v: 450 },
        ],
      },
    ];
    expect(deriveFindings(a).find((x) => x.heuristicId === "work_mem_blast")?.severity).toBe("med");
  });

  test("statement_timeout=0 -> statement_timeout_off; idle owned by its own finding; lock ignored", () => {
    const a = base();
    a.sql.pgSettings = [
      guc("statement_timeout", "0"),
      guc("idle_in_transaction_session_timeout", "0"),
      guc("lock_timeout", "0"),
    ];
    const ids = deriveFindings(a).map((f) => f.heuristicId);
    expect(ids).toContain("statement_timeout_off");
    // idle_in_transaction is owned by the dedicated finding, not double-reported.
    expect(ids).toContain("idle_in_txn_timeout_off");
    expect(ids).not.toContain("timeout_unbounded");
    // lock_timeout=0 is the sane global default - never flagged.
    expect(ids.filter((i) => i === "statement_timeout_off")).toHaveLength(1);
  });

  test("statement_timeout set (Supabase 120s) -> no statement_timeout_off", () => {
    const a = base();
    a.sql.pgSettings = [guc("statement_timeout", "120000", "ms")];
    expect(deriveFindings(a).some((x) => x.heuristicId === "statement_timeout_off")).toBe(false);
  });

  test("track_io_timing off -> finding", () => {
    const a = base();
    a.sql.pgSettings = [guc("track_io_timing", "off")];
    expect(deriveFindings(a).some((x) => x.heuristicId === "track_io_timing_off")).toBe(true);
  });

  test("maintenance_work_mem is RAM-relative: low on a big instance -> finding", () => {
    const big = base();
    // shared_buffers 2GB -> est RAM ~8GB; maintenance_work_mem 64MB is <3% -> fire.
    big.sql.pgSettings = [
      guc("shared_buffers", String((2 * 1024 * 1024 * 1024) / (8 * 1024)), "8kB"),
      guc("maintenance_work_mem", String(64 * 1024), "kB"),
    ];
    expect(deriveFindings(big).some((x) => x.heuristicId === "maintenance_work_mem_low")).toBe(
      true,
    );
  });

  test("maintenance_work_mem already >= 1GB on a huge instance -> NO finding (advice tops out at 1GB)", () => {
    const huge = base();
    // shared_buffers 64GB -> est RAM ~256GB; 2GB maint is <3% of RAM but already above
    // the 256MB-1GB range the remediation recommends, so "raise it" would be wrong.
    huge.sql.pgSettings = [
      guc("shared_buffers", String((64 * 1024 * 1024 * 1024) / (8 * 1024)), "8kB"),
      guc("maintenance_work_mem", String(2 * 1024 * 1024), "kB"),
    ];
    expect(deriveFindings(huge).some((x) => x.heuristicId === "maintenance_work_mem_low")).toBe(
      false,
    );
  });

  test("maintenance_work_mem correct-for-tier on a small instance -> NO finding", () => {
    const small = base();
    // shared_buffers 256MB -> est RAM ~1GB (Micro); 64MB maint is correct, not low.
    small.sql.pgSettings = [
      guc("shared_buffers", String((256 * 1024 * 1024) / (8 * 1024)), "8kB"),
      guc("maintenance_work_mem", String(64 * 1024), "kB"),
    ];
    expect(deriveFindings(small).some((x) => x.heuristicId === "maintenance_work_mem_low")).toBe(
      false,
    );
  });

  test("low checkpoint_completion_target -> finding", () => {
    const a = base();
    a.sql.pgSettings = [guc("checkpoint_completion_target", "0.5")];
    expect(deriveFindings(a).some((x) => x.heuristicId === "checkpoint_completion_low")).toBe(true);
  });

  test("healthy settings -> none of the tuning findings", () => {
    const a = base();
    a.sql.pgSettings = [
      guc("shared_buffers", String((256 * 1024 * 1024) / (8 * 1024)), "8kB"),
      guc("work_mem", String(4 * 1024), "kB"),
      guc("max_connections", "60"),
      guc("statement_timeout", "120000"),
      guc("idle_in_transaction_session_timeout", "60000"),
      guc("lock_timeout", "30000"),
      guc("maintenance_work_mem", String(256 * 1024), "kB"),
      guc("checkpoint_completion_target", "0.9"),
      guc("track_io_timing", "on"),
    ];
    const tuningIds = [
      "work_mem_blast",
      "statement_timeout_off",
      "track_io_timing_off",
      "maintenance_work_mem_low",
      "checkpoint_completion_low",
    ];
    const ids = deriveFindings(a).map((f) => f.heuristicId);
    for (const id of tuningIds) expect(ids).not.toContain(id);
  });
});

describe("index & vacuum depth (Tier B)", () => {
  test("unindexed foreign keys -> med finding (suppressed when advisor covers it)", () => {
    const a = base();
    a.sql.fkUnindexed = [
      {
        schema: "public",
        table: "public.orders",
        constraint: "orders_user_fk",
        definition: "FOREIGN KEY (user_id) REFERENCES users(id)",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "fk_unindexed");
    expect(f?.severity).toBe("med");

    a.advisors.performance = [
      { name: "unindexed_foreign_keys", level: "INFO", title: "x" } as never,
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "fk_unindexed")).toBe(false);
  });

  test("invalid indexes -> med finding", () => {
    const a = base();
    a.sql.invalidIndexes = [
      {
        schema: "public",
        index: "public.idx_bad",
        table: "public.t",
        invalid: true,
        not_ready: false,
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "invalid_index")).toBe(true);
  });

  test("multixact wraparound crosses warn then high", () => {
    const warn = base();
    warn.sql.multixactWraparound = [{ table: "public.t", pct_wraparound: 20 }];
    expect(
      deriveFindings(warn).find((f) => f.heuristicId === "multixact_wraparound")?.severity,
    ).toBe("med");
    const high = base();
    high.sql.multixactWraparound = [{ table: "public.t", pct_wraparound: 40 }];
    expect(
      deriveFindings(high).find((f) => f.heuristicId === "multixact_wraparound")?.severity,
    ).toBe("high");
  });

  // The wrap warning starts 40M before the limit on PG14-18 and 100M on PG19
  // (work-pg-analyser#60), so 80M remaining is warning territory on PG19 only.
  test("txid wraparound at 80M remaining is high on PG19 and med on PG17", () => {
    const at = (version: string) => {
      const a = base();
      a.sql.pgSettings = [{ name: "server_version", setting: version }];
      a.sql.txidWraparound = [
        { table: "public.t", xid_age: 2_146_483_648 - 80_000_000, remaining: 80_000_000 },
      ];
      return deriveFindings(a).find((f) => f.heuristicId === "txid_wraparound");
    };
    expect(at("19.0 (Debian 19.0-1)")?.severity).toBe("high");
    expect(at("19.0 (Debian 19.0-1)")?.evidence).toContain("Postgres is logging warnings");
    expect(at("17.6")?.severity).toBe("med");
    expect(at("17.6")?.evidence ?? "").not.toContain("Postgres is logging warnings");
  });

  test("multixact wraparound at 80M remaining is high on PG19 and med on PG17", () => {
    const at = (version: string) => {
      const a = base();
      a.sql.pgSettings = [{ name: "server_version", setting: version }];
      a.sql.multixactWraparound = [
        { table: "public.t", mxid_age: 2_146_483_648 - 80_000_000, remaining: 80_000_000 },
      ];
      return deriveFindings(a).find((f) => f.heuristicId === "multixact_wraparound");
    };
    expect(at("19.0")?.severity).toBe("high");
    expect(at("19.0")?.evidence).toContain("Postgres is logging warnings");
    expect(at("17.6")?.severity).toBe("med");
  });

  test("never-vacuumed tables -> low finding", () => {
    const a = base();
    a.sql.neverVacuumed = [
      {
        schema: "public",
        table: "public.events",
        live_rows: 500000,
        dead_rows: 0,
        mods_since_analyze: 500000,
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "never_autovacuumed")).toBe(true);
  });

  test("WAL-dominant statement -> low finding above threshold only", () => {
    const below = base();
    below.sql.topByWal = [
      {
        queryid: "1",
        wal_bytes: 100,
        wal: "100 bytes",
        calls: 10,
        pct_wal: 30,
        query: "update t set x=1",
      },
    ];
    expect(below.sql.topByWal[0]).toBeDefined();
    expect(deriveFindings(below).some((x) => x.heuristicId === "wal_heavy_statement")).toBe(false);

    const above = base();
    above.sql.topByWal = [
      {
        queryid: "1",
        wal_bytes: 999,
        wal: "5 GB",
        calls: 1000,
        pct_wal: 55,
        query: "update t set x=1",
      },
    ];
    const f = deriveFindings(above).find((x) => x.heuristicId === "wal_heavy_statement");
    expect(f?.title).toContain("55% of WAL");
  });
});

describe("visibility map & public-schema privilege (Tier C)", () => {
  test("low all-visible ratio on large tables -> low finding", () => {
    const a = base();
    a.sql.visibilityMap = [
      {
        schema: "public",
        table: "public.big",
        relpages: 100000,
        relallvisible: 20000,
        visible_pct: 20,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "visibility_map_low");
    expect(f?.severity).toBe("low");
  });

  test("PUBLIC CREATE on schema public -> med Security finding", () => {
    const a = base();
    a.sql.publicSchemaCreate = [{ schema: "public", public_create: true }];
    const f = deriveFindings(a).find((x) => x.heuristicId === "public_schema_create");
    expect(f?.severity).toBe("med");
    expect(f?.category).toBe("Security");
  });

  test("PUBLIC without CREATE -> no finding", () => {
    const a = base();
    a.sql.publicSchemaCreate = [{ schema: "public", public_create: false }];
    expect(deriveFindings(a).some((x) => x.heuristicId === "public_schema_create")).toBe(false);
  });

  test("disk_oversized notes when the org cannot modify disk", () => {
    const a = base();
    a.disk = {
      sizeGb: 200,
      iops: 3000,
      type: "gp3",
      throughputMibps: 125,
      usedBytes: 10 * 1024 ** 3,
      availBytes: 190 * 1024 ** 3,
      lastModifiedAt: null,
      modifiable: false,
      autoscale: null,
    };
    const f = deriveFindings(a).find((x) => x.heuristicId === "disk_oversized");
    expect(f?.evidence).toContain("cannot modify disk");
  });
});

describe("lock_forensics (lock-observability posture)", () => {
  function withGucs(
    over: Partial<Record<"log_lock_waits" | "lock_timeout" | "deadlock_timeout", string>>,
    roleConfig: string[][] = [],
  ): Analysis {
    const a = base();
    a.sql.pgSettings = [
      { name: "log_lock_waits", setting: over.log_lock_waits ?? "off", unit: null },
      { name: "lock_timeout", setting: over.lock_timeout ?? "0", unit: "ms" },
      { name: "deadlock_timeout", setting: over.deadlock_timeout ?? "1000", unit: "ms" },
    ];
    a.sql.roleConfig = roleConfig.map((c, i) => ({ role: `r${i}`, rolconfig: c }));
    return a;
  }

  test("log_lock_waits=off + no role lock_timeout -> finding naming both axes", () => {
    const f = deriveFindings(withGucs({})).find((x) => x.heuristicId === "lock_forensics");
    expect(f).toBeDefined();
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toMatch(/log_lock_waits/);
    expect(f?.evidence).toMatch(/lock_timeout/);
  });

  test("log_lock_waits=on + role-scoped lock_timeout -> positive, no finding", () => {
    const a = withGucs({ log_lock_waits: "on" }, [["lock_timeout=3s"]]);
    expect(deriveFindings(a).find((x) => x.heuristicId === "lock_forensics")).toBeUndefined();
    expect(derivePositives(a).some((p) => /lock-wait logging/i.test(p.title))).toBe(true);
  });

  test("log_lock_waits=off but role-scoped lock_timeout present -> only the log axis fires", () => {
    const f = deriveFindings(withGucs({}, [["lock_timeout=3s"]])).find(
      (x) => x.heuristicId === "lock_forensics",
    );
    expect(f).toBeDefined();
    expect(f?.evidence).toMatch(/log_lock_waits/);
    expect(f?.evidence).not.toMatch(/no session\/role-scoped lock_timeout/);
  });

  test("deadlock_timeout > 5s appends a note to the card", () => {
    // log on + no guardrail -> finding fires on the guardrail axis; the >5s
    // deadlock_timeout note is appended into the same card's evidence.
    expect(
      deriveFindings(withGucs({ log_lock_waits: "on", deadlock_timeout: "8000" })).find(
        (x) => x.heuristicId === "lock_forensics",
      )?.evidence,
    ).toMatch(/deadlock_timeout/);
  });
});

describe("contention_episode (correlation-gated severity)", () => {
  function withEpisode(series: string[], rollbackTotal: number, peakActive = 0): Analysis {
    const a = base();
    a.contentionEpisodes = [
      { from: 1_752_000_000, to: 1_752_000_600, series, rollbackTotal, peakActive },
    ];
    return a;
  }

  test("two correlated series + rollbackTotal>=100 -> HIGH", () => {
    const f = deriveFindings(withEpisode(["rollbacks", "activeBackends"], 312, 40)).find(
      (x) => x.heuristicId === "contention_episode",
    );
    expect(f?.severity).toBe("high");
    expect(f?.title).toMatch(/Contention episode/);
    expect(f?.evidence).toMatch(/Native-resolution scan/);
  });

  test("two correlated series but rollbackTotal<100 -> MED", () => {
    const f = deriveFindings(withEpisode(["rollbacks", "accessShare"], 40)).find(
      (x) => x.heuristicId === "contention_episode",
    );
    expect(f?.severity).toBe("med");
  });

  test("single-series burst never exceeds LOW (chatty-app guard)", () => {
    const f = deriveFindings(withEpisode(["rollbacks"], 5000)).find(
      (x) => x.heuristicId === "contention_episode",
    );
    expect(f?.severity).toBe("low");
  });

  test("no episodes -> no finding", () => {
    expect(
      deriveFindings(base()).find((x) => x.heuristicId === "contention_episode"),
    ).toBeUndefined();
  });
});

describe("cron DDL-collision annotation (Check 4)", () => {
  function withCronTable(command: string): Analysis {
    const a = base();
    a.sql.extensions = [{ name: "pg_cron", installed: "1.6" }];
    a.sql.cronJobs = [
      {
        jobname: "nightly-refresh",
        schedule: "*/5 * * * *",
        active: true,
        command,
        failed_runs: 0,
        runs_7d: 100,
        avg_duration_s: 200,
        max_duration_s: 400,
      },
    ];
    a.sql.biggestTables = [
      {
        table: "public.orders_mv",
        total_bytes: 5_000_000_000,
        index_bytes: 1_000_000_000,
        live_rows: 1_000_000,
      },
    ];
    return a;
  }

  test("long job touching a top-N table annotates the overrun finding", () => {
    const f = deriveFindings(withCronTable("REFRESH MATERIALIZED VIEW public.orders_mv")).find(
      (x) => x.heuristicId === "cron_job_overrun",
    );
    expect(f?.evidence).toMatch(/AccessShareLock on `public\.orders_mv`/);
    expect(f?.evidence).toMatch(/queue all new readers/i);
  });

  test("REFRESH MATERIALIZED VIEW without CONCURRENTLY on a top-N table is called out", () => {
    const f = deriveFindings(withCronTable("REFRESH MATERIALIZED VIEW public.orders_mv")).find(
      (x) => x.heuristicId === "cron_job_overrun",
    );
    expect(f?.evidence).toMatch(/without CONCURRENTLY/i);
  });

  test("a job not touching any top-N table adds no collision note", () => {
    const f = deriveFindings(withCronTable("SELECT cleanup_old_rows()")).find(
      (x) => x.heuristicId === "cron_job_overrun",
    );
    expect(f?.evidence ?? "").not.toMatch(/AccessShareLock/);
  });
});

describe("stall-victim note on the unstable-latency card (Check 5)", () => {
  test("high stall_ratio + large max_ms appends the stall signature + caveat", () => {
    const a = base();
    a.sql.queryIoStats = [
      {
        queryid: "1",
        calls: 100,
        mean_ms: 50,
        stddev_ms: 120,
        cv: 2.4,
        max_ms: 6000,
        stall_ratio: 120,
        query: "select 1",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "query_high_variance");
    expect(f?.evidence).toMatch(/stall signature/i);
    expect(f?.evidence).toMatch(/completed executions/i);
  });

  test("modest spread -> no stall note", () => {
    const a = base();
    a.sql.queryIoStats = [
      {
        queryid: "1",
        calls: 100,
        mean_ms: 50,
        stddev_ms: 120,
        cv: 2.4,
        max_ms: 300,
        stall_ratio: 6,
        query: "select 1",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "query_high_variance");
    expect(f?.evidence ?? "").not.toMatch(/stall signature/i);
  });

  test("card12r3: 20 rows/call (474 calls) suppresses stall signature, grades ms/row", () => {
    const a = base();
    a.sql.queryIoStats = [
      {
        queryid: "1",
        calls: 474,
        // synthetic fixture: rows = calls * rows_per_call
        rows: 9480,
        rows_per_call: 20,
        mean_ms: 420,
        stddev_ms: 1000,
        cv: 2.4,
        max_ms: 7700,
        stall_ratio: 18.3,
        query: "select 1",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "query_high_variance");
    // Multi-row statement: batch-size variance can explain the max/mean spread.
    // Pre-redo expectation restored (not refitted to a non-integer average).
    expect(f?.evidence ?? "").not.toMatch(/stall signature/i);
    expect(f?.evidence).toMatch(/batch-size variance/);
    expect(f?.evidence).toMatch(/21\.00ms\/row mean/);
  });

  test("card12r3: calls=2 rows=10 is multi-row: ms/row graded, no stall named", () => {
    const a = base();
    a.sql.queryIoStats = [
      {
        queryid: "1",
        calls: 2,
        rows: 10,
        rows_per_call: 5,
        mean_ms: 300,
        stddev_ms: 4000,
        cv: 2.4,
        max_ms: 6000,
        stall_ratio: 20,
        query: "select 1",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "query_high_variance");
    // total 600ms over 10 rows = 60ms/row. Integer rows_per_call (5) is a rounded
    // average, not proof of constant batches: no stall claim.
    expect(f?.evidence ?? "").toMatch(/60\.00ms\/row mean/);
    expect(f?.evidence ?? "").not.toMatch(/stall signature/i);
    expect(f?.evidence).toMatch(/batch-size variance/);
  });

  test("card12r3: calls=2 rows=1 (rows < calls) is multi-row: ms/row graded, no stall named", () => {
    const a = base();
    a.sql.queryIoStats = [
      {
        queryid: "1",
        calls: 2,
        rows: 1,
        rows_per_call: 0.5,
        mean_ms: 300,
        stddev_ms: 4000,
        cv: 2.4,
        max_ms: 6000,
        stall_ratio: 20,
        query: "select 1",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "query_high_variance");
    // total 600ms over 1 row = 600ms/row.
    expect(f?.evidence ?? "").toMatch(/600\.00ms\/row mean/);
    expect(f?.evidence ?? "").not.toMatch(/stall signature/i);
    expect(f?.evidence).toMatch(/batch-size variance/);
  });

  test("card12r3: integer rows_per_call=5 is not proof of constant batches: no stall named", () => {
    const a = base();
    a.sql.queryIoStats = [
      {
        queryid: "1",
        calls: 200,
        // synthetic fixture: rows = calls * rows_per_call
        rows: 1000,
        rows_per_call: 5,
        mean_ms: 150,
        stddev_ms: 400,
        cv: 2.7,
        max_ms: 7000,
        stall_ratio: 46.7,
        query: "select 1",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "query_high_variance");
    // rows_per_call is a rounded average: 5 does not mean every call moved 5 rows.
    // Multi-row -> ms/row graded (150*200/1000 = 30.00ms/row), no stall claim.
    expect(f?.evidence ?? "").toMatch(/30\.00ms\/row mean/);
    expect(f?.evidence ?? "").not.toMatch(/stall signature/);
    expect(f?.evidence).toMatch(/batch-size variance/);
  });

  test("rows_per_call <= 1 keeps stall signature", () => {
    const a = base();
    a.sql.queryIoStats = [
      {
        queryid: "1",
        calls: 100,
        // synthetic fixture: rows = calls * rows_per_call
        rows: 100,
        rows_per_call: 1,
        mean_ms: 50,
        stddev_ms: 120,
        cv: 2.4,
        max_ms: 6000,
        stall_ratio: 120,
        query: "select 1",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "query_high_variance");
    expect(f?.evidence ?? "").toMatch(/stall signature/i);
    expect(f?.evidence ?? "").not.toMatch(/batch-size variance/);
  });

  test("rows_per_call undefined (legacy data) keeps stall signature", () => {
    const a = base();
    a.sql.queryIoStats = [
      {
        queryid: "1",
        calls: 50,
        mean_ms: 80,
        stddev_ms: 200,
        cv: 2.5,
        max_ms: 8000,
        stall_ratio: 100,
        query: "select 1",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "query_high_variance");
    // undefined rows/calls (legacy) -> totalRows 0 -> not multi-row -> stall kept
    expect(f?.evidence ?? "").toMatch(/stall signature/i);
  });
});

describe("live_lock_contention (wait-event sampling, Check 6)", () => {
  const lock = [{ wait_event_type: "Lock", n: 3 }];
  const running = [{ wait_event_type: "Running", n: 1 }];

  test("Lock in >=2 samples -> MED", () => {
    const a = base();
    a.sql.waitSamples = [lock, running, lock, lock, running];
    const f = deriveFindings(a).find((x) => x.heuristicId === "live_lock_contention");
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toMatch(/point-in-time/);
  });

  test("Lock in a single sample -> no finding", () => {
    const a = base();
    a.sql.waitSamples = [lock, running, running, running, running];
    expect(deriveFindings(a).find((x) => x.heuristicId === "live_lock_contention")).toBeUndefined();
  });

  test("no samples -> no finding", () => {
    expect(
      deriveFindings(base()).find((x) => x.heuristicId === "live_lock_contention"),
    ).toBeUndefined();
  });
});

describe("lock_wave (retrospective log cascade)", () => {
  function withLockWave(
    buckets: Partial<import("../src/locklog.ts").LockWaveBucket>[],
    rel?: string,
  ) {
    const a = base();
    a.sql.lockWave = {
      coverage: {
        from: "2026-07-15 18:15",
        to: "2026-07-15 18:25",
        files: 1,
        bytesScanned: 4_000_000,
      },
      buckets: buckets.map((b) => ({
        minute: "2026-07-15 18:20",
        waiting: 0,
        maxWaitMs: 0,
        acquired: 0,
        cancelsLock: 0,
        cancelsStmt: 0,
        cancelsUser: 0,
        deadlocks: 0,
        ...b,
      })),
      topRelations: rel ? [{ relid: 12345, name: rel, hits: 9 }] : [],
      samples: [],
    };
    return a;
  }

  test("50+ cancels in a window -> HIGH with coverage + relation", () => {
    const f = deriveFindings(
      withLockWave(
        [
          {
            minute: "2026-07-15 18:20",
            cancelsLock: 30,
            cancelsStmt: 25,
            waiting: 9,
            maxWaitMs: 90000,
          },
        ],
        "public.orders",
      ),
    ).find((x) => x.heuristicId === "lock_wave");
    expect(f?.severity).toBe("high");
    expect(f?.title).toMatch(/public\.orders/);
    expect(f?.evidence).toMatch(
      /events seen 2026-07-15 18:15 to 2026-07-15 18:25 in the newest 4 MB of 1 log file/,
    );
    // Evidence lives in its own retrospective section (log-derived buckets),
    // distinct from the live point-in-time "Exclusive locks" (#locks) snapshot.
    expect(f?.anchor).toBe("#lockwave");
  });

  test("a deadlock outside the winning window is not dropped - surfaced as 'more deadlock(s) elsewhere'", () => {
    const f = deriveFindings(
      withLockWave([
        // Winning window: scores higher (extra waiting), so classifyLockWave
        // picks this one; its own deadlocks (5) are the "in this window" count.
        { minute: "2026-07-15 18:20", waiting: 2, deadlocks: 5 },
        // A separate, isolated incident 70 minutes later - well outside the
        // 10-minute sliding window, so it never merges into the winner and
        // scores lower (no extra waiting), so it never wins either.
        { minute: "2026-07-15 19:30", deadlocks: 2 },
      ]),
    ).find((x) => x.heuristicId === "lock_wave");
    expect(f?.title).toMatch(/^Lock-wait cascade 2026-07-15 18:20-2026-07-15 18:20:/);
    expect(f?.evidence).toContain("5 deadlock(s) in this window.");
    expect(f?.evidence).toContain(
      "2 more deadlock(s) elsewhere in the scanned window (see evidence).",
    );
  });

  test("10 waits -> MED", () => {
    const f = deriveFindings(withLockWave([{ waiting: 10 }])).find(
      (x) => x.heuristicId === "lock_wave",
    );
    expect(f?.severity).toBe("med");
  });

  test("a deadlock alone -> MED even below wait/cancel thresholds", () => {
    const f = deriveFindings(withLockWave([{ deadlocks: 1 }])).find(
      (x) => x.heuristicId === "lock_wave",
    );
    expect(f?.severity).toBe("med");
    expect(f?.anchor).toBe("#lockwave");
  });

  test("a quiet scanned window -> no finding (but coverage was honest)", () => {
    const f = deriveFindings(withLockWave([{ waiting: 1, cancelsLock: 0 }])).find(
      (x) => x.heuristicId === "lock_wave",
    );
    expect(f).toBeUndefined();
  });

  test("no lockWave collected -> no finding", () => {
    expect(deriveFindings(base()).find((x) => x.heuristicId === "lock_wave")).toBeUndefined();
  });

  test("a 'window' (unparseable-timestamp) bucket never renders the literal 'window-window' title", () => {
    // Measured on a live report: every matching log line's timestamp failed to
    // parse, so all events folded into the "window" bucket and the title read
    // "Lock-wait cascade window-window: 0 waits up to 0s, 26 timeout cancellations".
    const f = deriveFindings(
      withLockWave([{ minute: "window", cancelsLock: 1, cancelsStmt: 25 }]),
    ).find((x) => x.heuristicId === "lock_wave");
    expect(f?.title).not.toContain("window-window");
    expect(f?.title).toContain("(unparseable timestamps in this log excerpt)");
    // The evidence line must not contradict the title by claiming no events.
    expect(f?.evidence).not.toMatch(/^no lock\/timeout events/);
  });

  test("statement-timeout-only burst -> statement_timeout_burst (not lock_wave), names the role timeouts", () => {
    const a = withLockWave([
      { minute: "2026-09-03 03:05", cancelsStmt: 49 },
      { minute: "2026-09-03 03:06", cancelsStmt: 25 },
    ]);
    a.sql.roleConfig = [
      { role: "anon", rolconfig: ["statement_timeout=3s"] },
      { role: "authenticated", rolconfig: ["statement_timeout=8s"] },
      { role: "postgres", rolconfig: ["search_path=public"] },
    ];
    const f = deriveFindings(a);
    expect(f.some((x) => x.heuristicId === "lock_wave")).toBe(false);
    const b = f.find((x) => x.heuristicId === "statement_timeout_burst");
    expect(b?.severity).toBe("med");
    expect(b?.title).toContain(
      "74 statements cancelled by statement_timeout (no lock waits logged)",
    );
    expect(b?.title).not.toContain("Lock-wait cascade");
    expect(b?.evidence).toContain("anon=3s, authenticated=8s");
    expect(b?.evidence).toContain("not a lock-queue cascade");
    expect(b?.anchor).toBe("#lockwave");
  });
});

describe("new coverage findings (stage 2/3)", () => {
  test("top_query_db_time: fires >= threshold; low unless expensive, escalates to med", () => {
    const a = base();
    // cheap hot path: big share but sub-50ms mean, < 3x threshold -> low
    a.sql.topStatements = [{ queryid: "1", pct: 15, calls: 999, mean_ms: 2, query: "select 1" }];
    const lo = deriveFindings(a).find((x) => x.heuristicId === "top_query_db_time");
    expect(lo?.severity).toBe("low");
    // pct is over app statements (platform housekeeping excluded), not the
    // whole of pg_stat_statements - the title must say so.
    expect(lo?.title).toContain("15% of app query time");
    // expensive dominant query: slow mean -> med
    a.sql.topStatements = [{ queryid: "1", pct: 15, calls: 10, mean_ms: 800, query: "select 1" }];
    const hi = deriveFindings(a).find((x) => x.heuristicId === "top_query_db_time");
    expect(hi?.severity).toBe("med");
    // dominant share of an IDLE database (measured: pg_net reaper, 44%, 25 s total in
    // a week, 0.04 ms mean) -> stays low; the same share with real total time -> med
    a.sql.topStatements = [
      { queryid: "1", pct: 44.1, calls: 565_871, mean_ms: 0.04, total_ms: 24_931, query: "delete" },
    ];
    expect(deriveFindings(a).find((x) => x.heuristicId === "top_query_db_time")?.severity).toBe(
      "low",
    );
    a.sql.topStatements = [
      {
        queryid: "1",
        pct: 44.1,
        calls: 565_871,
        mean_ms: 0.04,
        total_ms: 6_500_000,
        query: "delete",
      },
    ];
    expect(deriveFindings(a).find((x) => x.heuristicId === "top_query_db_time")?.severity).toBe(
      "med",
    );
  });

  // work-pg-analyser#67: a hosted run graded a DO block that ran once (3.2 s)
  // MED as the biggest tuning target. A slow mean over a handful of calls is a
  // one-off (migration, manual script), not a recurring cost.
  test("top_query_db_time: a slow statement run once stays low", () => {
    const a = base();
    a.sql.topStatements = [
      { queryid: "1", pct: 14.1, calls: 1, mean_ms: 3248.69, total_ms: 3248.69, query: "do $x$" },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "top_query_db_time");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("ran 1 time");
  });

  test("top_query_db_time: below threshold -> no finding", () => {
    const a = base();
    a.sql.topStatements = [{ queryid: "1", pct: 5, calls: 10, mean_ms: 800, query: "q" }];
    expect(deriveFindings(a).some((x) => x.heuristicId === "top_query_db_time")).toBe(false);
  });

  test("query_disk_reads_high: fires on high miss% + enough reads", () => {
    const a = base();
    a.sql.queryIoStats = [
      { queryid: "1", calls: 50, mean_ms: 10, miss_pct: 60, shared_blks_read: 200000, query: "q" },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "query_disk_reads_high");
    expect(f?.severity).toBe("med");
  });

  test("query_disk_reads_high: high miss% but trivially few reads -> no finding", () => {
    const a = base();
    a.sql.queryIoStats = [
      { queryid: "1", calls: 50, mean_ms: 10, miss_pct: 90, shared_blks_read: 10, query: "q" },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "query_disk_reads_high")).toBe(false);
  });

  test("public_bucket: Security finding listing public buckets only", () => {
    const a = base();
    a.buckets = [
      { name: "avatars", public: true },
      { name: "private", public: false },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "public_bucket");
    expect(f?.category).toBe("Security");
    expect(f?.title).toContain("1 public storage bucket");
    expect(f?.evidence).toBe("avatars");
  });

  test("unlogged_table: Capacity durability finding, aggregated", () => {
    const a = base();
    a.sql.unloggedTables = [
      { table: "app.cache", total_bytes: 1000 },
      { table: "app.scratch", total_bytes: 500 },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "unlogged_table");
    expect(f?.category).toBe("Capacity");
    expect(f?.title).toContain("2 unlogged tables");
  });

  test("index_advisor_rec: emits one finding per query with the CREATE INDEX DDL", () => {
    const a = base();
    a.sql.indexAdvisor = [
      {
        queryid: "1",
        index_statements: ["CREATE INDEX ON public.book USING btree (title)"],
        errors: [],
        query: "select id from book where title = $1",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "index_advisor_rec");
    expect(f?.category).toBe("Performance");
    expect(f?.evidence).toContain("CREATE INDEX ON public.book USING btree (title)");
  });

  test("index_advisor_rec: a row with no CREATE INDEX (only errors) -> no finding", () => {
    const a = base();
    a.sql.indexAdvisor = [
      {
        queryid: "1",
        index_statements: [],
        errors: ["could not determine type of $1"],
        query: "q",
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "index_advisor_rec")).toBe(false);
  });

  test("managed_schema_no_pk: high-severity integrity finding when auth/storage tables lost their PK", () => {
    const a = base();
    a.sql.managedNoPk = [
      { schema: "auth", table: "auth.users", est_rows: 50000 },
      { schema: "auth", table: "auth.identities", est_rows: 50000 },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "managed_schema_no_pk");
    expect(f?.severity).toBe("high");
    expect(f?.category).toBe("Security");
    expect(f?.title).toContain("2 managed-schema tables");
    expect(f?.evidence).toContain("auth.users");
    expect(f?.anchor).toBe("#managednopk");
  });

  test("managed_schema_no_pk: no finding when managed schemas are intact", () => {
    const a = base();
    expect(deriveFindings(a).some((x) => x.heuristicId === "managed_schema_no_pk")).toBe(false);
  });
});

describe("anti-wraparound autovacuum in flight", () => {
  test("annotates the freeze finding: the mechanism is already running", () => {
    const a = base();
    a.sql.txidWraparound = [
      { schema: "public", table: "public.t", xid_age: 250_000_000, remaining: 1_896_483_648 },
    ];
    a.sql.antiWraparoundVacuums = [
      {
        pid: 4242,
        datname: "postgres",
        running_s: 900,
        query: "autovacuum: VACUUM public.t (to prevent wraparound)",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "txid_wraparound");
    expect(f).toBeDefined();
    expect(f?.evidence ?? "").toContain("forced anti-wraparound autovacuum");
  });

  test("says nothing when no forced worker is running", () => {
    const a = base();
    a.sql.txidWraparound = [
      { schema: "public", table: "public.t", xid_age: 250_000_000, remaining: 1_896_483_648 },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "txid_wraparound");
    expect(f?.evidence ?? "").not.toContain("forced anti-wraparound");
  });
});

describe("pgvector / query-shape findings (2026-08 vectors)", () => {
  test("vector_index_economics: big fp32 ANN index + halfvec available -> low finding", () => {
    const a = base();
    a.sql.extensions = [{ name: "vector", installed: "0.8.6", latest: "0.8.6", outdated: false }];
    a.sql.vectorIndexes = [
      {
        schema: "public",
        table: "messages",
        column: "embedding",
        dimensions: 384,
        method: "hnsw",
        index: "messages_embedding_hnsw",
        index_bytes: 1_093_000_000,
        index_size: "1043 MB",
        table_bytes: 2_400_000_000,
        pct_of_table: 45.5,
        pct_of_db: 24.9,
        idx_scan: 1000,
        definition:
          "CREATE INDEX messages_embedding_hnsw ON public.messages USING hnsw (embedding vector_cosine_ops)",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "vector_index_economics");
    expect(f?.severity).toBe("low");
    expect(f?.category).toBe("Capacity");
    expect(f?.evidence).toContain("messages_embedding_hnsw");
    expect(f?.evidence).toContain("24.9% of db");
  });

  test("vector_index_economics: a small index larger than its small table is not 'dominating storage'", () => {
    // Measured: a 4.8 MB index on a 4.6 MB table (105% of table, 0.0% of db)
    // was titled "dominating storage". pct_of_table alone needs a size floor.
    const a = base();
    a.sql.extensions = [{ name: "vector", installed: "0.8.6", latest: "0.8.6", outdated: false }];
    const idx = (bytes: number, pctDb: number) => ({
      schema: "public",
      table: "docs",
      column: "embedding",
      dimensions: 1536,
      method: "hnsw",
      index: "docs_embedding_hnsw",
      index_bytes: bytes,
      index_size: "x",
      table_bytes: bytes / 1.05,
      pct_of_table: 105.3,
      pct_of_db: pctDb,
      idx_scan: 10,
      definition:
        "CREATE INDEX docs_embedding_hnsw ON public.docs USING hnsw (embedding vector_cosine_ops)",
    });
    a.sql.vectorIndexes = [idx(4_900_000, 0)];
    expect(deriveFindings(a).some((x) => x.heuristicId === "vector_index_economics")).toBe(false);
    // The same ratio on a multi-GB index is worth halving.
    a.sql.vectorIndexes = [idx(3 * 2 ** 30, 2.1)];
    expect(deriveFindings(a).some((x) => x.heuristicId === "vector_index_economics")).toBe(true);
  });

  test("vector_index_economics: halfvec index already -> no finding", () => {
    const a = base();
    a.sql.extensions = [{ name: "vector", installed: "0.8.6", latest: "0.8.6", outdated: false }];
    a.sql.vectorIndexes = [
      {
        schema: "public",
        table: "messages",
        column: null,
        dimensions: null,
        method: "hnsw",
        index: "messages_embedding_halfvec_hnsw",
        index_bytes: 626_000_000,
        index_size: "597 MB",
        table_bytes: 2_400_000_000,
        pct_of_table: 26.1,
        pct_of_db: 15.1,
        idx_scan: 500,
        definition:
          "CREATE INDEX messages_embedding_halfvec_hnsw ON public.messages USING hnsw ((embedding::halfvec(384)) halfvec_cosine_ops)",
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "vector_index_economics")).toBe(false);
  });

  test("vector_index_economics: pgvector < 0.7 -> suppressed (no halfvec)", () => {
    const a = base();
    a.sql.extensions = [{ name: "vector", installed: "0.6.2", latest: "0.8.6", outdated: true }];
    a.sql.vectorIndexes = [
      {
        schema: "public",
        table: "docs",
        column: "embedding",
        dimensions: 384,
        method: "hnsw",
        index: "docs_embedding_hnsw",
        index_bytes: 2_000_000_000,
        index_size: "1907 MB",
        table_bytes: 3_000_000_000,
        pct_of_table: 66.7,
        pct_of_db: 40.0,
        idx_scan: 10,
        definition:
          "CREATE INDEX docs_embedding_hnsw ON public.docs USING hnsw (embedding vector_cosine_ops)",
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "vector_index_economics")).toBe(false);
  });

  // work-pg-analyser#73: the version gate read /^0\.(\d+)/, so 1.x looked like "no halfvec".
  describe("vector_index_economics: halfvec gate by installed pgvector version", () => {
    const economics = (installed: string | null) => {
      const a = base();
      a.sql.extensions =
        installed === null ? [] : [{ name: "vector", installed, latest: "0.8.7", outdated: false }];
      a.sql.vectorIndexes = [
        {
          schema: "public",
          table: "docs",
          column: "embedding",
          dimensions: 384,
          method: "hnsw",
          index: "docs_embedding_hnsw",
          index_bytes: 2_000_000_000,
          index_size: "1907 MB",
          table_bytes: 3_000_000_000,
          pct_of_table: 66.7,
          pct_of_db: 40.0,
          idx_scan: 10,
          definition:
            "CREATE INDEX docs_embedding_hnsw ON public.docs USING hnsw (embedding vector_cosine_ops)",
        },
      ];
      return deriveFindings(a).some((x) => x.heuristicId === "vector_index_economics");
    };
    test.each([
      ["0.6.2", false],
      ["0.7.0", true],
      ["0.8.7", true],
      ["1.0.0", true],
      ["1.2", true],
      [null, false],
    ] as [string | null, boolean][])("pgvector %s -> finding %p", (installed, expected) => {
      expect(economics(installed)).toBe(expected);
    });
  });

  test("filtered_vector_query: distance op + WHERE with ANN indexes present -> low advisory", () => {
    const a = base();
    a.sql.vectorIndexes = [
      {
        schema: "public",
        table: "messages",
        method: "hnsw",
        index: "m_hnsw",
        index_bytes: 100,
        pct_of_db: 0.1,
        pct_of_table: 0.1,
        definition: "...",
      },
    ];
    a.sql.topStatements = [
      {
        queryid: "1",
        query: "SELECT id FROM messages WHERE source = $1 ORDER BY embedding <=> $2 LIMIT 10",
        mean_ms: 8400,
        calls: 100,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "filtered_vector_query");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("embedding <=>");
  });

  test("vector shape findings are wired into deriveFindings (src/vectorshapes.ts)", () => {
    const a = base();
    a.sql.vectorIndexes = [
      {
        schema: "public",
        table: "items",
        column: "embedding",
        method: "hnsw",
        index: "items_hnsw",
        index_bytes: 200 * 1024 * 1024,
        index_size: "200 MB",
        table_bytes: 160 * 1024 * 1024,
        idx_scan: 0,
        definition:
          "CREATE INDEX items_hnsw ON public.items USING hnsw (embedding vector_cosine_ops)",
      },
    ];
    a.sql.vectorStatements = [
      {
        queryid: "7",
        calls: 400,
        total_ms: 9000,
        mean_ms: 22,
        blks_per_call: 20000,
        query:
          "with x as materialized (select id, embedding <=> $1 as d from items) select id from x order by d limit $2",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "vector_query_no_index_shape");
    expect(f?.severity).toBe("med");
    expect(f?.category).toBe("Performance");
    expect(f?.docUrl).toBeTruthy();
  });

  test("filtered_vector_query: no ANN indexes -> suppressed (pgvector_unindexed covers it)", () => {
    const a = base();
    a.sql.topStatements = [
      {
        queryid: "1",
        query: "SELECT id FROM docs WHERE ns = $1 ORDER BY v <=> $2 LIMIT 5",
        mean_ms: 100,
        calls: 5,
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "filtered_vector_query")).toBe(false);
  });

  test("queue_poll_pressure: SKIP LOCKED poll dominating calls -> low finding", () => {
    const a = base();
    a.sql.topByCalls = [
      {
        queryid: "7",
        query:
          "SELECT id FROM jobs WHERE done IS NULL ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED",
        calls: 75000,
        mean_ms: 1190,
        pct_calls: 45.2,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "queue_poll_pressure");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("45.2% of calls");
    expect(f?.evidence).toContain("75000 calls");
  });

  test("queue_poll_pressure: lock wait without SKIP LOCKED -> no finding", () => {
    const a = base();
    a.sql.topByCalls = [
      { queryid: "7", query: "UPDATE t SET x = 1 WHERE id = $1", calls: 99999, pct_calls: 60 },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "queue_poll_pressure")).toBe(false);
  });

  test("recursive_cte_heavy: WITH RECURSIVE in top statements -> low advisory", () => {
    const a = base();
    a.sql.topStatements = [
      {
        queryid: "9",
        query:
          "WITH RECURSIVE walk AS (SELECT id, target FROM edges WHERE source = $1 UNION ALL SELECT e.id, e.target FROM edges e JOIN walk w ON e.source = w.target) SELECT * FROM walk",
        mean_ms: 2300,
        calls: 400,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "recursive_cte_heavy");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("recursive-CTE");
  });
});

test("queue_poll_pressure: truncated 160-char pgss text cut inside the locking clause still matches", () => {
  const a = base();
  // live shape from a self-hosted Postgres: "... ORDER BY ts DESC NULLS LAST LIMIT $1 FOR UP"
  a.sql.topStatements = [
    {
      queryid: "3",
      query:
        "SELECT session_key, ordinal, content FROM messages WHERE embedding IS NULL AND content IS NOT NULL AND content <> $2 ORDER BY ts DESC NULLS LAST LIMIT $1 FOR UP",
      calls: 75000,
      mean_ms: 1190,
      pct: 81.0,
    },
  ];
  const f = deriveFindings(a).find((x) => x.heuristicId === "queue_poll_pressure");
  expect(f?.severity).toBe("low");
});

test("queue_poll_pressure: same queryid in topByCalls (low share) and topStatements (high share) still fires", () => {
  const a = base();
  // live self-hosted Postgres shape: topByCalls copy has pct_calls 9.5 / pct 0.0,
  // topStatements copy has pct 81.0 - the qualifying row must survive dedup.
  a.sql.topByCalls = [
    {
      queryid: "3",
      query: "SELECT id FROM m WHERE embedding IS NULL LIMIT $1 FOR UPDATE SKIP ",
      calls: 88362,
      pct_calls: 9.5,
      pct: 0.0,
    },
  ];
  a.sql.topStatements = [
    {
      queryid: "3",
      query: "SELECT id FROM m WHERE embedding IS NULL LIMIT $1 FOR UPDATE SKIP ",
      calls: 88362,
      pct: 81.0,
    },
  ];
  const f = deriveFindings(a).find((x) => x.heuristicId === "queue_poll_pressure");
  expect(f?.severity).toBe("low");
});

describe("checkpoint + jit counters (version-gated planes)", () => {
  test("checkpoint_pressure_counters: requested share >= 30% fires, scaled severity", () => {
    const a = base();
    a.sql.checkpointer = [
      {
        timed: 40,
        requested: 60,
        write_ms: 120000,
        sync_ms: 45000,
        buffers_written: 500000,
        stats_reset: "2026-08-01",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "checkpoint_pressure_counters");
    expect(f?.severity).toBe("med"); // 60% >= 50%
    expect(f?.title).toContain("60%");
    expect(f?.evidence).toContain("timed=40 requested=60");
    expect(f?.evidence).not.toContain("currently");
  });

  test("checkpoint_pressure_counters quotes the max_wal_size in force", () => {
    const a = base();
    a.sql.checkpointer = [
      {
        timed: 40,
        requested: 60,
        write_ms: 1,
        sync_ms: 1,
        buffers_written: 1,
        stats_reset: "2026-08-01",
      },
    ];
    a.sql.pgSettings = [
      { name: "max_wal_size", setting: "4096", unit: "MB" },
      { name: "checkpoint_timeout", setting: "300", unit: "s" },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "checkpoint_pressure_counters");
    expect(f?.evidence).toContain("currently max_wal_size=4096MB, checkpoint_timeout=300s");
  });

  test("checkpoint_pressure_counters: mostly timed -> no finding; idle db -> no finding", () => {
    const a = base();
    a.sql.checkpointer = [
      {
        timed: 90,
        requested: 10,
        write_ms: 1,
        sync_ms: 1,
        buffers_written: 5,
        stats_reset: "2026-08-01",
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "checkpoint_pressure_counters")).toBe(
      false,
    );
    const b = base();
    b.sql.checkpointer = [
      {
        timed: 0,
        requested: 4,
        write_ms: 0,
        sync_ms: 0,
        buffers_written: 0,
        stats_reset: "2026-08-01",
      },
    ];
    expect(deriveFindings(b).some((x) => x.heuristicId === "checkpoint_pressure_counters")).toBe(
      false,
    );
  });

  test("checkpoint_pressure_counters: suppressed when the post-reset trend segment is sufficient (windowed rate wins)", () => {
    const a = base();
    a.sql.checkpointer = [
      {
        timed: 10,
        requested: 90,
        write_ms: 1,
        sync_ms: 1,
        buffers_written: 5,
        stats_reset: "2026-08-01 00:00:00.000000+00",
      },
    ];
    const resetT = Date.parse("2026-08-01T00:00:00Z") / 1000; // the reference timestamp, independent of the parser under test;
    const pts = Array.from({ length: 15 }, (_, i) => ({ t: resetT + (i + 1) * 86400, v: 0.1 }));
    a.trends = [
      { title: "Requested checkpoints/s", unit: "", points: pts },
      { title: "Timed checkpoints/s", unit: "", points: pts.map((p) => ({ ...p, v: 0.05 })) },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "checkpoint_pressure_counters")).toBe(
      false,
    );
  });

  test("checkpoint_pressure_counters: NOT suppressed when the trend window spans the reset (insufficient post-reset segment)", () => {
    // Measured on a live report: a 90-day trend window spanning a restart that
    // reset pg_stat_checkpointer blended 18 days of a since-ended regime into
    // today's reading, diluting the share below the firing threshold entirely
    // and hiding real current pressure (a raw counter of 62.6% read as a
    // blended 28.2% trend average, which fired nothing). A trend series
    // merely EXISTING must not suppress the cleaner, always-since-the-reset
    // counter reading when the post-reset slice of it is too thin to trust.
    const a = base();
    a.sql.checkpointer = [
      {
        timed: 10,
        requested: 90,
        write_ms: 1,
        sync_ms: 1,
        buffers_written: 5,
        stats_reset: "2026-08-01 00:00:00.000000+00",
      },
    ];
    const resetT = Date.parse("2026-08-01T00:00:00Z") / 1000; // the reference timestamp, independent of the parser under test;
    // All points land BEFORE the reset - a stale, now-superseded regime.
    const pts = Array.from({ length: 15 }, (_, i) => ({ t: resetT - (i + 1) * 86400, v: 0.01 }));
    a.trends = [
      { title: "Requested checkpoints/s", unit: "", points: pts },
      { title: "Timed checkpoints/s", unit: "", points: pts.map((p) => ({ ...p, v: 0.09 })) },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "checkpoint_pressure_counters");
    expect(f?.title).toContain("90%");
  });

  test("jit_overhead: >=30% jit share on a meaningful statement -> low finding", () => {
    const a = base();
    a.sql.jitTopStatements = [
      {
        queryid: "5",
        calls: 5000,
        total_ms: 60000,
        jit_ms: 24000,
        pct_jit: 40,
        query: "SELECT ... wide expression ...",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "jit_overhead");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("40% jit of 60000ms");
  });

  test("jit_overhead: trivial total time -> suppressed (noise floor)", () => {
    const a = base();
    a.sql.jitTopStatements = [
      { queryid: "5", calls: 2, total_ms: 50, jit_ms: 40, pct_jit: 80, query: "SELECT tiny" },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "jit_overhead")).toBe(false);
  });
});

describe("report-review fixes (2026-09-03): rules that overreached their evidence", () => {
  test("stale_table_stats: an emptied table (0 live rows, vacuum/analyze on record) is NOT called a stats reset", () => {
    const a = base();
    // Bulk-deleted queue table: autovacuum has run, so n_live_tup was re-counted
    // to 0 by VACUUM itself - that is emptiness + bloat, not blank counters.
    a.sql.biggestTables = [
      {
        schema: "net",
        table: "net._http_response",
        total_size: "146 MB",
        total_bytes: 152_223_744,
        live_rows: 0,
        dead_rows: 0,
        est_rows: 2946, // reltuples is an extrapolation after a page-skipping vacuum
        maintained: true,
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "stale_table_stats")).toBe(false);
  });

  test("stale_table_stats: 0 live rows with NO vacuum/analyze on record fires, evidence carries dead rows + reltuples", () => {
    const a = base();
    a.sql.biggestTables = [
      {
        schema: "public",
        table: "public.ledger",
        total_size: "184 MB",
        total_bytes: 192_856_064,
        live_rows: 0,
        dead_rows: 345, // DML resumed after the reset - does not disqualify
        est_rows: 334_480,
        maintained: false,
      },
    ];
    let f = deriveFindings(a).find((x) => x.heuristicId === "stale_table_stats");
    expect(f?.title).toContain("1 table shows 0 live rows");
    expect(f?.evidence).toContain("345 dead");
    expect(f?.evidence).toContain("no vacuum or analyze on record");
    expect(f?.evidence).toContain("pg_class.reltuples) is 334,480");
    expect(f?.evidence).not.toContain("recently");
    (a.sql.biggestTables[0] as Record<string, unknown>).est_rows = -1;
    f = deriveFindings(a).find((x) => x.heuristicId === "stale_table_stats");
    expect(f?.evidence).toContain("unknown (never vacuumed or analyzed)");
  });

  test("stale_table_stats: near-zero live rows against a huge reltuples (post-reset inserts only) also fires", () => {
    const a = base();
    // Synthetic shape after an unclean restart: n_live_tup counts only the
    // inserts since the reset while reltuples still holds the old estimate.
    a.sql.biggestTables = [
      {
        schema: "public",
        table: "public.events",
        total_size: "50 GB",
        total_bytes: 53_687_091_200,
        live_rows: 250,
        dead_rows: 120_000,
        est_rows: 40_000_000,
        maintained: false,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "stale_table_stats");
    expect(f?.title).toContain("near-zero live rows");
    expect(f?.evidence).toContain("250 reported live rows");
    // A table whose live count is a real fraction of reltuples is NOT stale.
    (a.sql.biggestTables[0] as Record<string, unknown>).live_rows = 30_000_000;
    expect(deriveFindings(a).some((x) => x.heuristicId === "stale_table_stats")).toBe(false);
  });

  test("bloat_estimate_suspect: TOAST + index bytes are excluded - a vector table is explained, not suspect", () => {
    const a = base();
    a.sql.dbSizeBytes = 500_000_000_000;
    // Real shape from a 768-dim pgvector table: 4.7 GB total = 2.3 GB TOAST +
    // 2.3 GB ivfflat index + ~131 MB heap over 558k rows (~246 B/row of heap).
    a.sql.biggestTables = [
      {
        schema: "public",
        table: "public.documents",
        total_size: "4774 MB",
        total_bytes: 5_005_606_912,
        index_bytes: 2_428_960_768,
        toast_bytes: 2_438_840_320,
        live_rows: 558_809,
      },
    ];
    a.sql.bloat = [{ name: "public.documents", bloat_x: 1.0, waste_bytes: 0 }];
    expect(deriveFindings(a).some((x) => x.heuristicId === "bloat_estimate_suspect")).toBe(false);
  });

  test("bloat_estimate_suspect: a genuinely fat heap (no TOAST, small indexes) still fires, quoting heap KB/row", () => {
    const a = base();
    a.sql.dbSizeBytes = 500_000_000_000;
    a.sql.biggestTables = [
      {
        schema: "public",
        table: "public.fat",
        total_size: "10 GB",
        total_bytes: 10_000_000_000,
        index_bytes: 100_000_000,
        toast_bytes: 8192,
        live_rows: 100_000, // ~99 KB/row of heap
      },
    ];
    a.sql.bloat = [{ name: "public.fat", bloat_x: 1.1, waste_bytes: 0 }];
    const f = deriveFindings(a).find((x) => x.heuristicId === "bloat_estimate_suspect");
    expect(f?.title).toContain("public.fat");
    expect(f?.title).toContain("of heap excluding indexes + TOAST");
  });

  test("autovacuum_overdue: a managed-schema table or a tiny dead-row count does not fire", () => {
    const a = base();
    // realtime.subscription: 105 dead rows past a 78-row trigger, vacuumed this minute.
    a.sql.deadTuples = [
      {
        schema: "realtime",
        table: "realtime.subscription",
        live_rows: 107,
        dead_rows: 105,
        autovacuum_at: 78,
        overdue: "yes",
      },
      {
        schema: "public",
        table: "public.small",
        dead_rows: 120,
        autovacuum_at: 60,
        overdue: "yes",
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "autovacuum_overdue")).toBe(false);
    // An app table with a real backlog still fires.
    a.sql.deadTuples = [
      {
        schema: "public",
        table: "public.big",
        dead_rows: 632_567,
        autovacuum_at: 500,
        overdue: "yes",
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "autovacuum_overdue")).toBe(true);
  });

  test("a counter finding flagged low-confidence (short stats window) is graded low", () => {
    // A card whose own evidence says "Low confidence ... re-check before
    // acting" must not outrank findings the data supports.
    const a = base();
    a.sql.deadTuples = [
      {
        schema: "public",
        table: "public.big",
        dead_rows: 632_567,
        autovacuum_at: 500,
        overdue: "yes",
      },
    ];
    a.sql.statsResetAge = "1 day 15:00:52";
    const short = deriveFindings(a).find((x) => x.heuristicId === "autovacuum_overdue");
    expect(short?.evidence).toContain("Low confidence");
    expect(short?.severity).toBe("low");
    a.sql.statsResetAge = "30 days";
    const long = deriveFindings(a).find((x) => x.heuristicId === "autovacuum_overdue");
    expect(long?.severity).toBe("med");
  });

  test("autovacuum_overdue: a table with autovacuum switched off is named as the cause (work-pg-analyser#58)", () => {
    const a = base();
    const off = {
      schema: "public",
      table: "public.events",
      total_bytes: 240 * 1024 * 1024,
      main_off: true,
      toast_off: false,
      live_rows: 60_000,
      dead_rows: 30_000,
      autovacuum_at: 12_050,
      main_age: 9_000_000,
      toast_age: 9_000_000,
      main_freeze_max_age: 200_000_000,
      toast_freeze_max_age: 200_000_000,
      last_autovacuum: null,
    };
    const overdueRow = (table: string) => ({
      schema: "public",
      table,
      dead_rows: 30_000,
      autovacuum_at: 12_050,
      overdue: "yes",
    });
    a.sql.autovacuumDisabled = [off];
    a.sql.deadTuples = [overdueRow("public.events")];
    const f = deriveFindings(a);
    const all = f.find((x) => x.heuristicId === "autovacuum_overdue");
    expect(all?.title).toContain("autovacuum is switched off on all of them");
    expect(all?.title).not.toContain("vacuum not keeping up");
    expect(all?.evidence).toContain("public.events");
    // the standalone finding covers the same table once, as its own card
    expect(f.filter((x) => x.heuristicId === "autovacuum_disabled_table")).toHaveLength(1);

    a.sql.deadTuples = [overdueRow("public.events"), overdueRow("public.orders")];
    const mixed = deriveFindings(a).find((x) => x.heuristicId === "autovacuum_overdue");
    expect(mixed?.title).toContain("vacuum not keeping up");
    expect(mixed?.evidence).toContain("1 of the 2 tables");

    // planes from before the detectors, or an empty one: nothing new
    a.sql.autovacuumDisabled = undefined;
    const old = deriveFindings(a);
    expect(old.find((x) => x.heuristicId === "autovacuum_overdue")?.evidence).toBeUndefined();
    expect(old.some((x) => x.heuristicId === "autovacuum_disabled_table")).toBe(false);
  });

  test("session_timeout_broad and notify_queue_filling come from their planes and skip without them", () => {
    const a = base();
    const none = deriveFindings(a);
    expect(none.some((x) => x.heuristicId === "session_timeout_broad")).toBe(false);
    expect(none.some((x) => x.heuristicId === "notify_queue_filling")).toBe(false);
    a.sql.sessionTimeouts = [
      {
        scope: "database",
        name: "transaction_timeout",
        role: null,
        role_can_login: null,
        value: "5s",
        value_ms: 5000,
      },
    ];
    a.sql.notifyQueue = [{ queue_usage: 0.93, max_pages: "1048576", block_size: "8192" }];
    const f = deriveFindings(a);
    expect(f.find((x) => x.heuristicId === "session_timeout_broad")?.severity).toBe("med");
    expect(f.find((x) => x.heuristicId === "notify_queue_filling")?.severity).toBe("high");
  });

  test("seq_scan_heavy: a table scanned a handful of times is not 'heavy'", () => {
    const a = base();
    a.sql.seqScanHeavy = [
      {
        schema: "public",
        table: "public.metrics_small",
        seq_scan: 10,
        idx_scan: 0,
        live_rows: 51_513,
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "seq_scan_heavy")).toBe(false);
    a.sql.seqScanHeavy = [
      {
        schema: "public",
        table: "public.tags",
        seq_scan: 148_486,
        idx_scan: 1_475,
        live_rows: 4_456,
      },
      {
        schema: "public",
        table: "public.metrics_small",
        seq_scan: 10,
        idx_scan: 0,
        live_rows: 51_513,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "seq_scan_heavy");
    expect(f?.title).toContain("1 table sequential-scan heavy");
  });

  test("seq_scan_heavy names its tables and grades by rows read per scan", () => {
    // The card had no evidence line - the tables were only in the drill-down -
    // and graded med on scan COUNT alone, though a frequent scan of a small
    // table is often the cheapest plan.
    const a = base();
    a.sql.seqScanHeavy = [
      {
        schema: "public",
        table: "public.lookup",
        seq_scan: 500,
        seq_tup_read: 500 * 2_000,
        idx_scan: 0,
        live_rows: 2_000,
      },
    ];
    const small = deriveFindings(a).find((x) => x.heuristicId === "seq_scan_heavy");
    expect(small?.evidence).toContain("public.lookup");
    expect(small?.evidence).toContain("2,000 rows per scan");
    expect(small?.severity).toBe("low");
    a.sql.seqScanHeavy = [
      {
        schema: "public",
        table: "public.events",
        seq_scan: 500,
        seq_tup_read: 500 * 3_000_000,
        idx_scan: 10,
        live_rows: 3_000_000,
      },
    ];
    const big = deriveFindings(a).find((x) => x.heuristicId === "seq_scan_heavy");
    expect(big?.severity).toBe("med");
    // Rows without seq_tup_read (older analysis.json) keep the old grade.
    a.sql.seqScanHeavy = [
      { schema: "public", table: "public.legacy", seq_scan: 500, idx_scan: 0, live_rows: 9_000 },
    ];
    expect(deriveFindings(a).find((x) => x.heuristicId === "seq_scan_heavy")?.severity).toBe("med");
  });

  test("index_advisor_rec: DDL targeting a managed schema is dropped; app DDL keeps calls + mean in evidence", () => {
    const a = base();
    a.sql.indexAdvisor = [
      {
        queryid: "1",
        index_statements: ["CREATE INDEX ON auth.mfa_amr_claims USING btree (session_id)"],
        errors: [],
        calls: 3_036_971,
        mean_ms: 0.04,
        query: "SELECT ... FROM mfa_amr_claims WHERE session_id = $1",
      },
      {
        queryid: "2",
        index_statements: ['CREATE INDEX ON "public"."book" USING btree (title)'],
        errors: [],
        calls: 1200,
        mean_ms: 88.5,
        query: "select id from book where title = $1",
      },
    ];
    const recs = deriveFindings(a).filter((x) => x.heuristicId === "index_advisor_rec");
    expect(recs).toHaveLength(1);
    expect(recs[0]?.evidence).toContain("public");
    expect(recs[0]?.evidence).not.toContain("mfa_amr_claims");
    expect(recs[0]?.evidence).toContain("1,200 calls, 88.50 ms mean");
  });

  test("mem_pressure_paging: title says the rates are window averages", () => {
    const a = base();
    const day = 86_400;
    const pts = (v: number) => Array.from({ length: 4 }, (_, i) => ({ t: i * 10 * day, v }));
    a.trends = [
      { title: "Major page faults/s", unit: "", points: pts(89) },
      { title: "Swap-in pages/s", unit: "", points: pts(123) },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "mem_pressure_paging");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("major faults/s >= 20 for 100% of the window");
    expect(f?.title).toContain("over 30d");
  });

  test("positives: WAL-archiving proxy no longer claims PITR recoverability outright", () => {
    const a = base();
    a.backups = null;
    a.sql.walArchiving = [{ archive_mode: "on", archived_count: 7560, failed_count: 0 }];
    const t =
      derivePositives(a).find((x) => x.title.includes("Continuous WAL archiving"))?.title ?? "";
    expect(t).not.toContain("PITR-style recoverability");
    expect(t).toContain("only visible with a PAT");
  });
});

describe("rls_self_reference: only the shapes that actually recurse are HIGH (verified PG 17.11)", () => {
  const pol = (
    table: string,
    name: string,
    cmd: string,
    qual: string | null,
    wc: string | null,
  ) => ({
    table,
    policyname: name,
    permissive: "PERMISSIVE",
    cmd,
    roles: "anon,authenticated",
    qual,
    with_check: wc,
    unwrapped_auth: false,
  });
  const selfWc =
    "(NOT (EXISTS ( SELECT 1 FROM signups w WHERE (lower(w.email) = lower(signups.email)))))";

  test("INSERT-only self-reference with NO select policy -> latent LOW, says the check is a no-op", () => {
    const a = base();
    a.sql.rlsPolicies = [pol("public.signups", "anyone can sign up", "INSERT", null, selfWc)];
    const f = deriveFindings(a);
    expect(f.some((x) => x.heuristicId === "rls_self_reference")).toBe(false);
    const l = f.find((x) => x.heuristicId === "rls_self_reference_latent");
    expect(l?.severity).toBe("low");
    expect(l?.title).toContain("no-op");
    expect(l?.evidence).toContain("no SELECT policy - inner lookup returns nothing");
  });

  test("INSERT-only self-reference + subquery-free SELECT policy -> latent LOW, warns it breaks later", () => {
    const a = base();
    a.sql.rlsPolicies = [
      pol("public.signups", "read", "SELECT", "true", null),
      pol("public.signups", "anyone can sign up", "INSERT", null, selfWc),
    ];
    const f = deriveFindings(a);
    expect(f.some((x) => x.heuristicId === "rls_self_reference")).toBe(false);
    const l = f.find((x) => x.heuristicId === "rls_self_reference_latent");
    expect(l?.title).toContain("breaks with 42P17");
    expect(l?.title).not.toContain("no-op");
  });

  test("INSERT-only self-reference + a SELECT policy that subqueries ANOTHER table -> HIGH (recurses)", () => {
    const a = base();
    a.sql.rlsPolicies = [
      pol(
        "public.signups",
        "read",
        "SELECT",
        "(EXISTS ( SELECT 1 FROM other o WHERE (o.id = signups.id)))",
        null,
      ),
      pol("public.signups", "anyone can sign up", "INSERT", null, selfWc),
    ];
    const f = deriveFindings(a);
    const h = f.find((x) => x.heuristicId === "rls_self_reference");
    expect(h?.severity).toBe("high");
    expect(h?.evidence).toContain("anyone can sign up");
    expect(f.some((x) => x.heuristicId === "rls_self_reference_latent")).toBe(false);
  });

  test("FOR ALL policy whose WITH CHECK self-references -> HIGH (fails on INSERT even with USING true)", () => {
    const a = base();
    a.sql.rlsPolicies = [
      pol(
        "public.e",
        "e_all",
        "ALL",
        "true",
        "(NOT (EXISTS ( SELECT 1 FROM e x WHERE (x.id = e.id))))",
      ),
    ];
    expect(deriveFindings(a).find((x) => x.heuristicId === "rls_self_reference")?.severity).toBe(
      "high",
    );
  });

  test("a string literal mentioning select does not count as a subquery in the SELECT policy", () => {
    const a = base();
    a.sql.rlsPolicies = [
      pol("public.w", "read", "SELECT", "(note <> 'select from w'::text)", null),
      pol(
        "public.w",
        "ins",
        "INSERT",
        null,
        "(NOT (EXISTS ( SELECT 1 FROM w x WHERE (x.id = w.id))))",
      ),
    ];
    const f = deriveFindings(a);
    expect(f.some((x) => x.heuristicId === "rls_self_reference")).toBe(false);
    expect(f.some((x) => x.heuristicId === "rls_self_reference_latent")).toBe(true);
  });
});

describe("never_autovacuumed: bounded by the stats window, not 'never'", () => {
  const rows = [
    {
      schema: "public",
      table: "public.events",
      live_rows: 6_511_438,
      dead_rows: 632_567,
      mods_since_analyze: 546_418,
    },
  ];
  test("with a known stats window the title says 'no vacuum on record in the ~Nd stats window'", () => {
    const a = base();
    a.sql.neverVacuumed = rows;
    a.sql.statsResetAge = "10 days 08:39:53.441478"; // cluster-wide wipe 10d ago
    const f = deriveFindings(a).find((x) => x.heuristicId === "never_autovacuumed");
    expect(f?.title).toContain("no vacuum on record in the ~10d stats window");
    expect(f?.title).not.toContain("never");
    expect(f?.evidence).toContain("Cumulative statistics started 10.4 days ago");
  });
  test("with no window information it falls back to 'never been vacuumed'", () => {
    const a = base();
    a.sql.neverVacuumed = rows;
    a.sql.statsResetAge = null;
    a.sql.tableStatsResetAge = null;
    const f = deriveFindings(a).find((x) => x.heuristicId === "never_autovacuumed");
    expect(f?.title).toContain("never been vacuumed");
    expect(f?.evidence).toBeUndefined();
  });
  test("stale_table_stats evidence carries the window and stops asserting the table is non-empty", () => {
    const a = base();
    a.sql.statsResetAge = "10 days 08:39:53";
    a.sql.biggestTables = [
      {
        schema: "net",
        table: "net._http_response",
        total_size: "146 MB",
        total_bytes: 152_223_744,
        live_rows: 0,
        dead_rows: 0,
        est_rows: 2946,
        maintained: false,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "stale_table_stats");
    expect(f?.evidence).toContain("cumulative statistics started 10.4 days ago");
    expect(f?.evidence).not.toContain("not of an emptied table");
    expect(f?.evidence).toContain("ANALYZE it");
  });
});

describe("report-review fixes (2026-09-04)", () => {
  test("paging: spiky series (mean over threshold, median near zero) is episodic LOW, not sustained MED", () => {
    // Measured: 201 samples, 13% >= 20 faults/s (peak 507), median 0.36 -> mean 23.
    const a = base();
    const pts = Array.from({ length: 200 }, (_, i) => ({
      t: i * 3 * 3600,
      v: i % 100 < 13 ? 300 : 0.3,
    }));
    a.trends = [
      { title: "Major page faults/s", unit: "", points: pts },
      { title: "Swap-in pages/s", unit: "", points: pts.map((p) => ({ t: p.t, v: 0 })) },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "mem_pressure_paging");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("Episodic paging");
    expect(f?.title).toContain("13% of the window");
    expect(f?.title).toContain("peak 300");
  });

  test("paging: under a twentieth of the window above threshold -> no finding even if the mean is high", () => {
    const a = base();
    const pts = Array.from({ length: 200 }, (_, i) => ({ t: i * 3600, v: i < 4 ? 2000 : 0.1 })); // 2% of samples
    a.trends = [
      { title: "Major page faults/s", unit: "", points: pts },
      { title: "Swap-in pages/s", unit: "", points: pts.map((p) => ({ t: p.t, v: 0 })) },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "mem_pressure_paging")).toBe(false);
  });

  test("bloat_estimate_suspect: a partition whose n_live_tup only counts post-reset inserts is judged by reltuples", () => {
    // Measured: 264 MB heap-ish, live 4,141 (since the reset), reltuples 109,527 -> read as 59 KB/row.
    const a = base();
    a.sql.dbSizeBytes = 500_000_000_000;
    a.sql.biggestTables = [
      {
        schema: "public",
        table: "public.ledger_2026_08",
        total_size: "264 MB",
        total_bytes: 276_824_064,
        index_bytes: 27_262_976,
        toast_bytes: 163_840,
        live_rows: 4_141,
        est_rows: 109_527,
        maintained: false,
      },
    ];
    a.sql.bloat = [{ name: "public.ledger_2026_08", bloat_x: 1.1, waste_bytes: 0 }];
    expect(deriveFindings(a).some((x) => x.heuristicId === "bloat_estimate_suspect")).toBe(false);
  });

  test("storage_concentration: when TOAST dominates the biggest table, the evidence leads with it", () => {
    const a = base();
    a.sql.dbSizeBytes = 7_247_757_312;
    a.sql.biggestTables = [
      {
        schema: "public",
        table: "public.attachments",
        total_size: "1939 MB",
        index_size: "24 MB",
        toast_size: "1913 MB",
        total_bytes: 2_033_303_552,
        index_bytes: 25_231_360,
        toast_bytes: 2_005_917_696,
        live_rows: 2_407,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "storage_concentration");
    expect(f?.evidence).toContain("1913 MB of it is TOAST (99%)");
    expect(f?.evidence).toContain("indexes");
  });
});

describe("review-pass rule fixes: accuracy against a real no-PAT run shape", () => {
  const DAY = 86400;

  test("pgvector: a column with no declared dimensions is not flagged unless a distance query touches its table", () => {
    const a = base();
    a.sql.unindexedVectors = [
      {
        schema: "app",
        table: "cube_samples",
        column: "samples",
        dimensions: null,
        storage: "extended",
        out_of_line: false,
      },
    ];
    // only an INSERT touches it -> a float-array store, and no ANN index could be built anyway
    a.sql.topByCalls = [
      {
        queryid: "1",
        calls: 1000,
        query: "insert into app.cube_samples(k, samples) values($1, $2::vector)",
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "pgvector_unindexed")).toBe(false);
    // a distance-ordered query on the table -> flagged, with the declare-dimensions step
    a.sql.topStatements = [
      {
        queryid: "2",
        calls: 10,
        query: "select k from app.cube_samples order by samples <-> $1 limit 5",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "pgvector_unindexed");
    expect(f?.evidence).toContain("declared without dimensions");
    expect(f?.evidence).toContain("vector(<n>)");
  });

  test("pgvector: a dimensioned column is flagged as before; dimensionless siblings drop out of the count", () => {
    const a = base();
    a.sql.unindexedVectors = [
      {
        schema: "app",
        table: "docs",
        column: "embedding",
        dimensions: 384,
        storage: "extended",
        out_of_line: false,
      },
      {
        schema: "app",
        table: "cube_samples",
        column: "samples",
        dimensions: null,
        storage: "extended",
        out_of_line: false,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "pgvector_unindexed");
    expect(f?.title).toContain("1 pgvector column without");
    expect(f?.evidence).toContain("app.docs.embedding (384d)");
    expect(f?.evidence).not.toContain("cube_samples");
  });

  test("policyColumnIndexable: dynamic compares count, constants / IS NULL / other-table refs do not", () => {
    expect(policyColumnIndexable(["(uid() = user_id)"], "public.notes", "user_id")).toBe(true);
    expect(
      policyColumnIndexable(["(user_id = (select auth.uid()))"], "public.notes", "user_id"),
    ).toBe(true);
    expect(
      policyColumnIndexable(
        ["(team_id IN ( SELECT team_id FROM memberships WHERE (memberships.user_id = uid())))"],
        "public.notes",
        "team_id",
      ),
    ).toBe(true);
    expect(
      policyColumnIndexable(
        ["((visibility = 'organization'::text) AND is_member(org_id))"],
        "app.projects",
        "visibility",
      ),
    ).toBe(false);
    expect(
      policyColumnIndexable(
        ["((user_id = uid()) AND (logout_at IS NULL))"],
        "public.sessions",
        "logout_at",
      ),
    ).toBe(false);
    // same-named column appearing only as another table's column inside a subquery
    expect(
      policyColumnIndexable(
        [
          "(EXISTS ( SELECT 1 FROM owners WHERE ((owners.id = claims.owner_id) AND (owners.user_id = uid()))))",
        ],
        "public.claims",
        "user_id",
      ),
    ).toBe(false);
    expect(policyColumnIndexable([], "public.claims", "user_id")).toBeNull();
  });

  test("rls_col_unindexed: drops FK-lead columns, constant/IS NULL predicates and tiny tables; keeps the rest", () => {
    const a = base();
    a.sql.rlsUnindexed = [
      { schema: "public", table: "public.claims", column: "owner_id", est_rows: 50_000 },
      { schema: "public", table: "public.projects", column: "visibility", est_rows: 50_000 },
      { schema: "public", table: "public.sessions", column: "logout_at", est_rows: 50_000 },
      { schema: "public", table: "public.notes", column: "user_id", est_rows: 120 },
      { schema: "public", table: "public.reports", column: "user_id", est_rows: 50_000 },
      { schema: "public", table: "public.fresh", column: "user_id", est_rows: -1 },
    ];
    a.sql.fkUnindexed = [
      {
        schema: "public",
        table: "public.claims",
        constraint: "claims_owner_id_fkey",
        definition: "FOREIGN KEY (owner_id) REFERENCES owners(id) ON DELETE CASCADE",
      },
    ];
    a.sql.rlsPolicies = [
      {
        table: "public.projects",
        policyname: "p",
        cmd: "SELECT",
        qual: "((visibility = 'organization'::text) AND is_member(org_id))",
        with_check: null,
      },
      {
        table: "public.sessions",
        policyname: "p",
        cmd: "UPDATE",
        qual: "((user_id = uid()) AND (logout_at IS NULL))",
        with_check: "(user_id = uid())",
      },
      {
        table: "public.notes",
        policyname: "p",
        cmd: "SELECT",
        qual: "(uid() = user_id)",
        with_check: null,
      },
      {
        table: "public.reports",
        policyname: "p",
        cmd: "SELECT",
        qual: "(uid() = user_id)",
        with_check: null,
      },
      {
        table: "public.fresh",
        policyname: "p",
        cmd: "SELECT",
        qual: "(user_id = uid())",
        with_check: null,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "rls_col_unindexed");
    expect(f?.title).toContain("2 RLS policy columns");
    expect(f?.evidence).toContain("public.reports.user_id");
    expect(f?.evidence).toContain("public.fresh.user_id");
    expect(f?.evidence).not.toContain("claims");
    expect(f?.evidence).not.toContain("visibility");
    expect(f?.evidence).not.toContain("logout_at");
    expect(f?.evidence).not.toContain("notes");
  });

  test("cronJobForStatement pairs a top-level call with the cron command that runs it", () => {
    const a = base();
    a.sql.cronJobs = [
      {
        jobname: "step",
        schedule: "*/2 * * * *",
        active: true,
        command: " set statement_timeout = 0; select app.backfill_step(); ",
        runs_7d: 5040,
        max_duration_s: 0,
      },
      {
        jobname: "off",
        schedule: "* * * * *",
        active: false,
        command: "select app.other()",
        runs_7d: 0,
        max_duration_s: 0,
      },
    ];
    expect(cronJobForStatement(a, "select app.backfill_step()")?.jobname).toBe("step");
    expect(cronJobForStatement(a, "select app.other()")).toBeNull();
    expect(cronJobForStatement(a, "select 1")).toBeNull();
  });

  test("a dominant / spilling statement that is a cron job with cheap recent runs is dated, not escalated", () => {
    const a = base();
    a.sql.statsResetAge = "47 days 00:46:38";
    a.sql.pgSettings = [{ name: "work_mem", setting: "16384", unit: "kB" }];
    a.sql.cronJobs = [
      {
        jobname: "step",
        schedule: "*/2 * * * *",
        active: true,
        command: " set statement_timeout = 0; select app.backfill_step(); ",
        runs_7d: 5040,
        max_duration_s: 0,
      },
    ];
    a.sql.topStatements = [
      {
        queryid: "1",
        pct: 84.9,
        calls: 18537,
        mean_ms: 30926.64,
        total_ms: 5.7e8,
        query: "select app.backfill_step()",
      },
    ];
    a.sql.queryIoStats = [
      {
        queryid: "1",
        calls: 18537,
        mean_ms: 30926.64,
        temp_blks_written: 741857389,
        temp_written: "5660 GB",
        query: "select app.backfill_step()",
      },
    ];
    const f = deriveFindings(a);
    const top = f.find((x) => x.heuristicId === "top_query_db_time");
    expect(top?.severity).toBe("low");
    expect(top?.evidence).toContain('pg_cron job "step"');
    expect(top?.evidence).toContain("~47d statement window");
    const spill = f.find((x) => x.heuristicId === "query_temp_spill");
    expect(spill?.severity).toBe("low");
    expect(spill?.evidence).toContain("About 313 MB of temp per call against work_mem 16 MB");
    expect(spill?.evidence).toContain("raising work_mem alone will not absorb that");
    // recent runs still slow -> no dating note, severity as before
    (a.sql.cronJobs[0] as Record<string, unknown>).max_duration_s = 40;
    expect(cronHistoricalNote(a, a.sql.topStatements[0] as Record<string, unknown>)).toBeNull();
    expect(deriveFindings(a).find((x) => x.heuristicId === "top_query_db_time")?.severity).toBe(
      "med",
    );
    // an unfinished run (null max) never reads as "finished in <= 0s"
    (a.sql.cronJobs[0] as Record<string, unknown>).max_duration_s = null;
    expect(cronHistoricalNote(a, a.sql.topStatements[0] as Record<string, unknown>)).toBeNull();
  });

  test("cron commands that disable statement_timeout are named; the positive carries the caveat", () => {
    const a = base();
    a.sql.pgSettings = [{ name: "statement_timeout", setting: "120000", unit: "ms" }];
    a.sql.cronJobs = [
      {
        jobname: "step",
        schedule: "*/2 * * * *",
        active: true,
        command: " set statement_timeout = 0; select app.backfill_step(); ",
        runs_7d: 1,
        max_duration_s: 0,
      },
      {
        jobname: "nightly",
        schedule: "45 3 * * *",
        active: true,
        command: "SET statement_timeout TO '0'; select app.refresh();",
        runs_7d: 1,
        max_duration_s: 0,
      },
      {
        jobname: "bounded",
        schedule: "0 * * * *",
        active: true,
        command: "set statement_timeout = '30min'; select app.rollup();",
        runs_7d: 1,
        max_duration_s: 0,
      },
      {
        jobname: "inactive",
        schedule: "0 * * * *",
        active: false,
        command: "set statement_timeout = 0; select app.old();",
        runs_7d: 0,
        max_duration_s: 0,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "cron_statement_timeout_off");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("2 scheduled jobs disable statement_timeout");
    expect(f?.evidence).toContain('"step" (*/2 * * * *)');
    expect(f?.evidence).toContain('"nightly"');
    expect(f?.evidence).not.toContain("bounded");
    expect(f?.evidence).not.toContain("inactive");
    const pos = derivePositives(a).find((p) =>
      p.title.startsWith("statement_timeout is configured"),
    );
    expect(pos?.title).toContain("2 scheduled jobs switch it off");
    a.sql.cronJobs = [];
    expect(derivePositives(a).some((p) => p.title === "statement_timeout is configured")).toBe(
      true,
    );
  });

  test("storage_concentration quotes the catalog estimate when the live-row counter was reset", () => {
    const a = base();
    a.sql.dbSizeBytes = 50e9;
    a.sql.dbSize = "47 GB";
    a.sql.biggestTables = [
      {
        schema: "app",
        table: "app.events",
        total_size: "23 GB",
        index_size: "14 GB",
        total_bytes: 25e9,
        index_bytes: 15e9,
        toast_bytes: 0,
        live_rows: "0",
        dead_rows: "0",
        est_rows: "96082136",
        maintained: false,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "storage_concentration");
    expect(f?.evidence).toContain("~96,082,136 rows (catalog estimate");
    expect(f?.evidence).toContain("statistics were reset");
    expect(f?.evidence).not.toContain("0 live rows");
  });

  test("disk_expanded lists every step when the volume grew twice in the window", () => {
    const a = base();
    const series = (title: string, vals: number[]) => ({
      title,
      unit: title.includes("%") ? "%" : "bytes",
      points: vals.map((v, i) => ({ t: 1_700_000_000 + i * DAY, v })),
    });
    const pct = [...Array(8).fill(85), 50, 50, 25, ...Array(9).fill(25)];
    const size = [...Array(8).fill(63e9), 106e9, 106e9, ...Array(10).fill(211e9)];
    a.trends = [series("Disk used (%)", pct), series("Disk size (bytes)", size)];
    const f = deriveFindings(a).find((x) => x.heuristicId === "disk_expanded");
    expect(f?.title).toContain("2 times in the window");
    expect(f?.title).toContain("58.7 GB -> 98.7 GB -> 196.5 GB");
    expect(f?.evidence).toMatch(
      /Expansions at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC, \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\./,
    );
  });
});

describe("restart history from the server log", () => {
  const ev = (over: Partial<NonNullable<Analysis["sql"]["restartLog"]>["restarts"][number]>) => ({
    at: "2024-09-28 22:21:00",
    stopAt: "2024-09-28 22:20:30",
    stopMode: "fast" as const,
    shutdownCheckpoint: "started" as const,
    shutDownLogged: false,
    startup: "recovery" as const,
    verdict: "stop_cut_off_recovered" as const,
    ...over,
  });

  test("a cut-off stop is a med finding naming the restart and the matching stats reset", () => {
    const a = base();
    a.sql.restartLog = {
      total: 2,
      restarts: [
        ev({}),
        ev({
          at: "2024-09-20 01:00:00",
          stopAt: "2024-09-20 00:59:00",
          shutdownCheckpoint: "completed",
          shutDownLogged: true,
          startup: "clean",
          verdict: "clean",
        }),
      ],
    };
    a.sql.checkpointer = [
      {
        timed: 1,
        requested: 1,
        write_ms: 1,
        sync_ms: 1,
        buffers_written: 1,
        stats_reset: "2024-09-28 22:20:00.000000+00",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "restart_shutdown_cut_off");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("1 of 2 restarts");
    expect(f?.evidence).toContain("2024-09-28 22:20:30");
    expect(f?.evidence).toContain("pg_stat_checkpointer.stats_reset");
    expect(derivePositives(a).some((p) => /restarts .* shut down cleanly/.test(p.title))).toBe(
      false,
    );
  });

  test("crash recovery with no shutdown request is its own finding", () => {
    const a = base();
    a.sql.restartLog = {
      total: 1,
      restarts: [
        ev({ stopAt: null, stopMode: null, shutdownCheckpoint: "none", verdict: "crash" }),
      ],
    };
    const f = deriveFindings(a).find((x) => x.heuristicId === "restart_crash_recovery");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("no shutdown request");
    expect(deriveFindings(a).some((x) => x.heuristicId === "restart_shutdown_cut_off")).toBe(false);
  });

  test("a crash start carries the logged process, signal and command in its evidence", () => {
    const a = base();
    a.sql.restartLog = {
      total: 2,
      restarts: [
        ev({
          at: "2026-12-03 05:48:31",
          stopAt: null,
          stopMode: null,
          shutdownCheckpoint: "none",
          verdict: "crash",
          crash: {
            at: "2026-12-03 05:48:31",
            process: "server process",
            signal: 11,
            signalName: "Segmentation fault",
            exitCode: null,
            kind: "walsender",
            command: "START_REPLICATION",
          },
        }),
        ev({
          at: "2026-12-04 01:00:00",
          stopAt: null,
          stopMode: null,
          shutdownCheckpoint: "none",
          verdict: "crash",
        }),
      ],
    };
    const f = deriveFindings(a).find((x) => x.heuristicId === "restart_crash_recovery");
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain(
      "signal 11 (Segmentation fault) in a walsender, last reported command START_REPLICATION",
    );
    // the unattributed start is still listed
    expect(f?.evidence).toContain("2026-12-04 01:00:00");
  });

  // work-pg-analyser#62: a crash line whose start is not in the scanned text.
  const unseenCrash = (over: Record<string, unknown> = {}) =>
    ev({
      at: "2026-12-03 05:48:31",
      stopAt: null,
      stopMode: null,
      shutdownCheckpoint: "none",
      startup: null,
      verdict: "crash_start_unseen",
      crash: {
        at: "2026-12-03 05:48:31",
        process: "server process",
        signal: 9,
        signalName: "Killed",
        exitCode: null,
        kind: "backend",
        command: null,
      },
      ...over,
    });

  test("a crash with no restart line after it is a finding that says what the text does not show", () => {
    const a = base();
    a.sql.restartLog = { total: 1, restarts: [unseenCrash()] };
    const f = deriveFindings(a).find((x) => x.heuristicId === "restart_crash_recovery");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("1 child-process crash with no restart line after it");
    expect(f?.title).not.toContain("ran crash recovery");
    expect(f?.evidence).toContain("signal 9 (Killed) in a backend");
    expect(f?.evidence).toContain(
      "whether the server restarted or ran crash recovery is not shown",
    );
    // not a clean-restart positive either
    expect(derivePositives(a).some((p) => p.title.includes("clean shutdown"))).toBe(false);
  });

  test("an unseen-start crash next to a crash-recovery start extends the same card", () => {
    const a = base();
    a.sql.restartLog = {
      total: 2,
      restarts: [
        ev({ stopAt: null, stopMode: null, shutdownCheckpoint: "none", verdict: "crash" }),
        unseenCrash(),
      ],
    };
    const cards = deriveFindings(a).filter((x) => x.heuristicId === "restart_crash_recovery");
    expect(cards).toHaveLength(1);
    expect(cards[0]?.title).toContain("ran crash recovery 1 time");
    expect(cards[0]?.title).toContain("plus 1 child-process crash with no restart line after it");
    expect(cards[0]?.evidence).toContain("2024-09-28 22:21:00");
    expect(cards[0]?.evidence).toContain("2026-12-03 05:48:31");
  });

  test("a restart summary with a null startup (crash start not seen) parses; older values still do", () => {
    const raw = JSON.parse(JSON.stringify(base()));
    raw.sql.restartLog = { total: 2, restarts: [unseenCrash(), ev({ verdict: "crash" })] };
    const parsed = AnalysisSchema.parse(raw);
    expect(parsed.sql.restartLog?.restarts[0]?.startup).toBeNull();
    expect(parsed.sql.restartLog?.restarts[1]?.startup).toBe("recovery");
  });

  test("a restart summary from before crash attribution (no crash field) parses", () => {
    const raw = JSON.parse(JSON.stringify(base()));
    raw.sql.restartLog = {
      total: 1,
      restarts: [
        ev({ stopAt: null, stopMode: null, shutdownCheckpoint: "none", verdict: "crash" }),
      ],
    };
    const parsed = AnalysisSchema.parse(raw);
    expect(parsed.sql.restartLog?.restarts[0]?.crash).toBeUndefined();
  });

  test("all-clean restarts are a positive, not a finding", () => {
    const a = base();
    a.sql.restartLog = {
      total: 2,
      restarts: [
        ev({
          shutdownCheckpoint: "completed",
          shutDownLogged: true,
          startup: "clean",
          verdict: "clean",
        }),
        ev({
          stopAt: null,
          stopMode: null,
          shutdownCheckpoint: "none",
          startup: "clean",
          verdict: "clean_stop_unseen",
        }),
      ],
    };
    expect(deriveFindings(a).some((x) => x.heuristicId?.startsWith("restart_"))).toBe(false);
    expect(
      derivePositives(a).some((p) =>
        p.title.includes("2 restarts in the scanned server log started from a clean shutdown"),
      ),
    ).toBe(true);
  });

  test("a stop whose checkpoint finished but never logged 'is shut down' is noted, not called clean", () => {
    const a = base();
    a.sql.restartLog = {
      total: 1,
      restarts: [
        ev({
          shutdownCheckpoint: "completed",
          startup: "clean",
          verdict: "stop_cut_off_clean_start",
        }),
      ],
    };
    const f = deriveFindings(a).find((x) => x.heuristicId === "restart_shutdown_cut_off");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("checkpoint finished");
    expect(derivePositives(a).some((p) => p.title.includes("clean shutdown"))).toBe(false);
  });
});

describe("restart history coverage", () => {
  test("zero restarts in the scan is a positive that names the span and what was read", () => {
    const a = base();
    a.sql.restartLog = {
      total: 0,
      restarts: [],
      coverage: {
        from: "2024-09-28 05:00:00",
        to: "2024-10-01 09:19:00",
        files: 3,
        bytesScanned: 200_000_000,
        method: "grep",
        truncated: true,
      },
    };
    const p = derivePositives(a).find((x) => x.title.startsWith("No restart"));
    expect(p?.title).toContain("2024-09-28 05:00 to 2024-10-01 09:19 UTC");
    expect(p?.title).toContain("200 MB of 3 uncompressed log file(s)");
    expect(deriveFindings(a).some((x) => x.heuristicId?.startsWith("restart_"))).toBe(false);
  });

  test("restart cards quote the restart scan's own coverage", () => {
    const a = base();
    a.sql.restartLog = {
      total: 1,
      restarts: [
        {
          at: "2024-09-28 22:21:00",
          stopAt: "2024-09-28 22:20:30",
          stopMode: "fast",
          shutdownCheckpoint: "started",
          shutDownLogged: false,
          startup: "recovery",
          verdict: "stop_cut_off_recovered",
        },
      ],
      coverage: {
        from: "2024-09-28 05:00:00",
        to: "2024-10-01 09:19:00",
        files: 3,
        bytesScanned: 200_000_000,
        method: "grep",
        truncated: false,
      },
    };
    const f = deriveFindings(a).find((x) => x.heuristicId === "restart_shutdown_cut_off");
    expect(f?.evidence).toContain("2024-09-28 05:00 to 2024-10-01 09:19 UTC");
  });
});

describe("restart card wording follows the parsed facts", () => {
  test("an immediate stop says recovery is by design and uses 'an'", () => {
    const a = base();
    a.sql.restartLog = {
      total: 1,
      restarts: [
        {
          at: "2024-10-01 09:40:52",
          stopAt: "2024-10-01 09:40:52",
          stopMode: "immediate",
          shutdownCheckpoint: "none",
          shutDownLogged: true,
          startup: "recovery",
          verdict: "stop_cut_off_recovered",
        },
      ],
      coverage: {
        from: "2024-10-01 09:40:52",
        to: "2024-10-01 09:41:07",
        files: 1,
        bytesScanned: 90_554,
        method: "grep",
        truncated: false,
      },
    };
    const f = deriveFindings(a).find((x) => x.heuristicId === "restart_shutdown_cut_off");
    expect(f?.title).toContain("after an immediate shutdown request");
    expect(f?.evidence).toContain("skips the shutdown checkpoint");
    expect(f?.evidence).not.toContain("never logged");
    expect(f?.evidence).toContain("91 KB of 1 uncompressed log file(s)");
  });
});

describe("restart scan span with gaps", () => {
  test("names each covered stretch instead of one start-to-end span", () => {
    const a = base();
    a.sql.restartLog = {
      total: 0,
      restarts: [],
      coverage: {
        from: "2024-02-26 01:05:00",
        to: "2024-10-01 10:00:00",
        files: 4,
        bytesScanned: 74_025_159,
        method: "grep",
        truncated: false,
        lines: 900,
        segments: [
          { from: "2024-02-26 01:05:00", to: "2024-02-26 03:00:00" },
          { from: "2024-09-30 22:00:00", to: "2024-10-01 10:00:00" },
        ],
      },
    };
    const p = derivePositives(a).find((x) => x.title.startsWith("No restart"));
    expect(p?.title).toContain(
      "2024-09-30 22:00 to 2024-10-01 10:00 UTC continuously, plus 1 earlier fragment(s) back to 2024-02-26",
    );
    expect(p?.title).not.toContain("2024-02-26 01:05 to 2024-10-01 10:00");
  });
});

describe("restart coverage line stays readable and names an uncovered reset", () => {
  const cov = {
    from: "2024-07-17 13:50:00",
    to: "2024-10-01 10:10:00",
    files: 4,
    bytesScanned: 75_000_000,
    method: "grep" as const,
    truncated: false,
    lines: 712,
    segments: [
      { from: "2024-07-17 13:50:00", to: "2024-07-17 17:15:00" },
      { from: "2024-07-19 22:40:00", to: "2024-07-19 22:40:00" },
      { from: "2024-09-07 20:25:00", to: "2024-09-07 23:55:00" },
      { from: "2024-09-29 12:25:00", to: "2024-10-01 10:10:00" },
    ],
  };

  test("leads with the newest stretch and summarises older fragments", () => {
    const a = base();
    a.sql.restartLog = { total: 0, restarts: [], coverage: cov };
    const p = derivePositives(a).find((x) => x.title.startsWith("No restart"));
    expect(p?.title).toContain("2024-09-29 12:25 to 2024-10-01 10:10 UTC continuously");
    expect(p?.title).toContain("plus 3 earlier fragment(s) back to 2024-07-17");
    expect(p?.title).not.toContain("2024-07-19 22:40");
  });

  test("a stats_reset outside every covered stretch is named", () => {
    const a = base();
    a.sql.restartLog = { total: 0, restarts: [], coverage: cov };
    a.sql.checkpointer = [
      {
        timed: 1,
        requested: 1,
        write_ms: 1,
        sync_ms: 1,
        buffers_written: 1,
        stats_reset: "2024-09-28 22:20:00.000000+00",
      },
    ];
    const p = derivePositives(a).find((x) => x.title.startsWith("No restart"));
    expect(p?.title).toContain(
      "pg_stat_checkpointer.stats_reset 2024-09-28 22:20 UTC falls outside the covered log",
    );
  });
});

describe("a stats_reset older than all readable log is not flagged", () => {
  test("predating log retention is normal and stays quiet", () => {
    const a = base();
    a.sql.restartLog = {
      total: 0,
      restarts: [],
      coverage: {
        from: "2024-08-26 20:45:00",
        to: "2024-10-01 10:08:00",
        lines: 10,
        segments: [{ from: "2024-08-26 20:45:00", to: "2024-10-01 10:08:00" }],
      },
    };
    a.sql.checkpointer = [
      {
        timed: 1,
        requested: 1,
        write_ms: 1,
        sync_ms: 1,
        buffers_written: 1,
        stats_reset: "2023-06-26 09:40:00.000000+00",
      },
    ];
    const p = derivePositives(a).find((x) => x.title.startsWith("No restart"));
    expect(p?.title).not.toContain("falls outside");
  });
});

describe("lock_wave: who waited for what, own-session and own-collection flags", () => {
  type Ev = import("../src/locklog.ts").LockWaveEvent;
  const ev = (o: Partial<Ev>): Ev => ({
    minute: "2026-10-09 00:22",
    kind: "waiting",
    mode: "AccessShareLock",
    relid: 30919,
    relation: "public.orders",
    pid: 123,
    holders: [456],
    queue: [123, 789],
    waitMs: 1000.058,
    appName: "PostgREST 12.2",
    userName: "authenticator",
    holderApps: [],
    ...o,
  });
  function cascade(events: Ev[], meta?: { collectedAt: string; collectionMs?: number }) {
    const a = base();
    if (meta) {
      a.meta.collectedAt = meta.collectedAt;
      a.meta.collectionMs = meta.collectionMs;
    }
    a.sql.lockWave = {
      coverage: { from: "2026-10-09 00:00", to: "2026-10-09 01:30", files: 1, bytesScanned: 4e6 },
      buckets: [
        {
          minute: "2026-10-09 00:22",
          waiting: 12,
          maxWaitMs: 11_600,
          acquired: 2,
          cancelsLock: 0,
          cancelsStmt: 0,
          cancelsUser: 0,
          deadlocks: 0,
          events,
        },
      ],
      topRelations: [{ relid: 30919, name: "public.orders", hits: 12 }],
      samples: [],
    };
    return deriveFindings(a).find((x) => x.heuristicId === "lock_wave");
  }

  test("evidence names who waited for what: pid, app, user, mode, relation, holders, queue, wait", () => {
    const f = cascade([ev({})]);
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("pid 123");
    expect(f?.evidence).toContain("PostgREST 12.2");
    expect(f?.evidence).toContain("authenticator");
    expect(f?.evidence).toContain("AccessShareLock on public.orders");
    expect(f?.evidence).toContain("held by 456");
    expect(f?.evidence).toContain("queue 123, 789");
    expect(f?.evidence).toContain("1.0 s");
    expect(f?.evidence).not.toContain("involves pg-analyser");
  });

  test("an unresolved relation shows its oid; missing DETAIL says the holder is not in the log", () => {
    const f = cascade([ev({ relation: null, holders: [], queue: [] })]);
    expect(f?.evidence).toContain("relation oid 30919");
    expect(f?.evidence).toContain("holder not logged");
  });

  test("a waiter running as pg-analyser -> low, named in title and evidence", () => {
    const f = cascade([ev({ appName: "pg-analyser" })]);
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("involves pg-analyser's own session");
    expect(f?.evidence).toContain("involves pg-analyser's own session");
  });

  test("a holder running as pg-analyser -> low", () => {
    const f = cascade([ev({ holderApps: ["pg-analyser"] })]);
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("involves pg-analyser's own session");
  });

  test("the configured PG_ANALYSER_APPLICATION_NAME counts as the analyser too", () => {
    const prev = process.env.PG_ANALYSER_APPLICATION_NAME;
    process.env.PG_ANALYSER_APPLICATION_NAME = "audit-nightly";
    try {
      const f = cascade([ev({ appName: "audit-nightly" })]);
      expect(f?.severity).toBe("low");
      expect(f?.title).toContain("own session");
    } finally {
      if (prev === undefined) delete process.env.PG_ANALYSER_APPLICATION_NAME;
      else process.env.PG_ANALYSER_APPLICATION_NAME = prev;
    }
  });

  test("a window overlapping this run's collection gets an evidence note (severity unchanged)", () => {
    // collected 00:27:30, took 600 s -> collection window 00:17:30 to 00:27:30
    const f = cascade([ev({})], { collectedAt: "2026-10-09T00:27:30.000Z", collectionMs: 600_000 });
    expect(f?.evidence).toContain("overlaps this audit's own collection");
    expect(f?.severity).toBe("med");
    expect(f?.title).not.toContain("own session");
  });

  test("a window well before the collection gets no overlap note", () => {
    const f = cascade([ev({})], { collectedAt: "2026-10-10T12:00:00.000Z", collectionMs: 600_000 });
    expect(f?.evidence).not.toContain("overlaps this audit's own collection");
  });

  test("no events (older analysis.json) -> finding still renders, no who-waited block", () => {
    const f = cascade([]);
    expect(f?.title).toMatch(/^Lock-wait cascade/);
    expect(f?.evidence).not.toContain("pid ");
  });

  test("the evidence lists at most 20 events", () => {
    const f = cascade(Array.from({ length: 20 }, (_, i) => ev({ pid: 1000 + i })));
    expect(f?.evidence?.match(/pid 10\d\d/g)?.length).toBe(20);
  });
});

describe("SECURITY DEFINER exec lints skip trigger functions", () => {
  const lint = (fn: string) => ({
    name: "anon_security_definer_function_executable",
    title: "Public Can Execute SECURITY DEFINER Function",
    level: "WARN",
    description: "Detects `SECURITY DEFINER` functions that are callable without signing in.",
    detail: `Function \`${fn}\` can be executed by the \`anon\` role as a \`SECURITY DEFINER\` function via \`/rest/v1/rpc/x\`.`,
  });

  test("trigger functions are dropped from the count and named in the evidence", () => {
    const a = base();
    a.advisors.security = [
      lint("public.stamp_modified()"),
      lint("public.set_owner()"),
      lint("public.do_thing(p_id uuid)"),
    ];
    a.sql.secdefTriggerFns = [{ fn: "public.stamp_modified()" }, { fn: "public.set_owner()" }];
    const f = deriveFindings(a).find(
      (x) => x.title === "Anonymous users can run an owner-privileged function",
    );
    expect(f).toBeDefined();
    expect(f?.evidence).not.toContain("Affects");
    expect(f?.evidence).toContain("2 trigger functions not counted");
  });

  test("a lint made only of trigger functions produces no finding", () => {
    const a = base();
    a.advisors.security = [lint("public.stamp_modified()")];
    a.sql.secdefTriggerFns = [{ fn: "public.stamp_modified()" }];
    expect(
      deriveFindings(a).find(
        (x) => x.title === "Anonymous users can run an owner-privileged function",
      ),
    ).toBeUndefined();
  });
});

describe("auth_lookup_heavy (getUser() per request shows as Auth's own statements)", () => {
  const authRow = (table: string, pct: number) => ({
    queryid: table,
    calls: 28000,
    pct_calls: pct,
    service: "Auth",
    query: `SELECT ${table}.id FROM ${table} WHERE ${table}.user_id = $1`,
  });

  test("Auth lookups at >= 25% of calls -> one low finding naming getClaims()", () => {
    const a = base();
    a.sql.topByCalls = [
      authRow("sessions", 9.5),
      authRow("mfa_amr_claims", 9.4),
      authRow("identities", 9.3),
      authRow("mfa_factors", 9.3),
      authRow("users", 9.2),
      { queryid: "app", calls: 1000, pct_calls: 2, service: null, query: "select 1 from orders" },
    ];
    const f = deriveFindings(a).filter((x) => x.heuristicId === "auth_lookup_heavy");
    expect(f).toHaveLength(1);
    expect(f[0]?.severity).toBe("low");
    expect(f[0]?.title).toContain("46.7%");
    expect(f[0]?.remediation).toMatch(/getClaims\(\)/);
  });

  test("Auth below the threshold, or no service column -> no finding", () => {
    const a = base();
    a.sql.topByCalls = [authRow("users", 9.2), authRow("sessions", 9.5)];
    expect(deriveFindings(a).some((x) => x.heuristicId === "auth_lookup_heavy")).toBe(false);
    const b = base();
    b.sql.topByCalls = [
      { queryid: "x", calls: 5, pct_calls: 90, query: "SELECT users.id FROM users" },
    ];
    expect(deriveFindings(b).some((x) => x.heuristicId === "auth_lookup_heavy")).toBe(false);
  });
});

describe("Data API surface (work-pg-analyser#15)", () => {
  const grant = (schema: string, name: string, o: Partial<Record<string, boolean>> = {}) => ({
    schema,
    name,
    kind: "r",
    rls: o.rls ?? true,
    anon_read: o.anon_read ?? false,
    anon_write: o.anon_write ?? false,
    auth_read: o.auth_read ?? false,
    auth_write: o.auth_write ?? false,
  });
  const path = (p: string, ok: number, denied = 0, missing = 0) => ({
    path: p,
    requests: ok + denied + missing,
    ok,
    denied,
    missing,
    lastSeen: "2026-12-01T00:00:00",
  });
  const ids = (a: Analysis) =>
    deriveFindings(a).filter((f) => f.heuristicId?.startsWith("data_api_"));

  test("inventory counts only exposed schemas and relations with a grant", () => {
    const a = base();
    a.dataApi = { schemas: ["public"], usage: null, days: 7 };
    a.sql.dataApiGrants = [
      grant("public", "todos", { anon_read: true, auth_write: true }),
      grant("public", "audit", { auth_read: true, rls: false }),
      grant("public", "revoked"),
      grant("private", "secrets", { anon_read: true }),
    ];
    const f = ids(a);
    expect(f.map((x) => x.heuristicId)).toEqual(["data_api_exposed_surface"]);
    expect(f[0]!.title).toBe("2 relations are reachable through the Data API (1 readable by anon)");
    expect(f[0]!.evidence).toContain("1 of the tables have RLS off");
    expect(f[0]!.evidence).not.toContain("secrets");
  });

  test("unknown schema config falls back to Supabase's default and says so", () => {
    const a = base();
    a.sql.dataApiGrants = [grant("public", "todos", { anon_read: true })];
    const f = ids(a);
    expect(f[0]!.evidence).toContain("assumed to be Supabase's default");
  });

  test("unused: exposed relations with no successful request; rpc and root paths ignored", () => {
    const a = base();
    a.dataApi = {
      schemas: ["public"],
      days: 7,
      usage: [
        path("/rest/v1/todos", 10),
        path("/rest/v1/rpc/audit", 3),
        path("/rest/v1/", 2),
        path("/rest/v1/jobs", 0, 4),
      ],
    };
    a.sql.dataApiGrants = [
      grant("public", "todos", { anon_read: true }),
      grant("public", "audit", { auth_read: true }),
      grant("public", "jobs", { auth_read: true }),
    ];
    const u = ids(a).find((x) => x.heuristicId === "data_api_exposed_unused")!;
    expect(u.title).toBe(
      "2 of 3 exposed relations served no successful Data API request in 7 days",
    );
    expect(u.evidence).toStartWith("public.audit, public.jobs.");
  });

  test("no Data API traffic at all gets its own title", () => {
    const a = base();
    a.dataApi = { schemas: ["public"], days: 7, usage: [] };
    a.sql.dataApiGrants = [grant("public", "todos", { anon_read: true })];
    expect(ids(a).find((x) => x.heuristicId === "data_api_exposed_unused")!.title).toBe(
      "No successful Data API request in 7 days, yet 1 relation is exposed",
    );
  });

  test("probes: 401 on an existing name leaks existence, 404 is a missing name, 401 on an unknown name is a failed key", () => {
    const a = base();
    const usage = [
      path("/rest/v1/api_tokens", 0, 2),
      path("/rest/v1/user_keys", 0, 2),
      path("/rest/v1/ghost", 0, 3),
    ];
    for (let i = 0; i < 9; i++) usage.push(path(`/rest/v1/probe_${i}`, 0, 0, 1));
    a.dataApi = { schemas: ["public"], days: 7, usage };
    a.sql.dataApiGrants = [
      grant("public", "todos", { anon_read: true }),
      grant("public", "api_tokens"),
      grant("public", "user_keys"),
    ];
    const p = ids(a).find((x) => x.heuristicId === "data_api_name_probes")!;
    expect(p.title).toBe(
      "11 table names requested through the Data API got only error answers (2 of them exist)",
    );
    expect(p.evidence).toContain("api_tokens, user_keys");
    expect(p.evidence).not.toContain("ghost");
  });

  test("below the probe threshold there is no probe finding", () => {
    const a = base();
    a.dataApi = { schemas: ["public"], days: 7, usage: [path("/rest/v1/nope", 0, 0, 1)] };
    a.sql.dataApiGrants = [grant("public", "todos", { anon_read: true })];
    expect(ids(a).some((x) => x.heuristicId === "data_api_name_probes")).toBe(false);
  });
});

describe("pg_stat_io: client backend writes + ordinary-query cache ratio", () => {
  // Shape of a real PG19 run (counts rounded): client backends wrote 96M
  // blocks through shared buffers against 91M for the background writer and
  // 43M for the checkpointer, and the bgwriter stopped at its page cap 671k times.
  const ioRows = (over: Record<string, unknown> = {}): SqlRow[] => [
    {
      backend_type: "client backend",
      reads: 2_035_000_000,
      writes: 112_000_000,
      hits: 20_700_000_000,
      rel_reads: 2_035_000_000,
      rel_normal_reads: 1_597_000_000,
      rel_normal_hits: 19_540_000_000,
      rel_normal_writes: 96_000_000,
      rel_normal_write_ms: 6_716_168.2,
      rel_normal_fsyncs: 0,
      rel_bulkread_reads: 438_000_000,
      wal_fsyncs: 5_400_000,
      ...over,
    },
    { backend_type: "background writer", writes: 91_000_000, rel_normal_writes: 91_000_000 },
    { backend_type: "checkpointer", writes: 43_000_000, rel_normal_writes: 43_000_000 },
    { backend_type: "autovacuum worker", writes: 49_000_000, rel_normal_writes: 11_000_000 },
  ];
  const withIo = (rows: SqlRow[] = ioRows()) => {
    const a = base();
    a.sql.ioByBackend = rows;
    a.sql.bgwriter = [
      { buffers_clean: 91_000_000, maxwritten_clean: 671_249, buffers_alloc: 1_900_000_000 },
    ];
    a.sql.pgSettings = [
      { name: "shared_buffers", setting: "196608", unit: "8kB" },
      { name: "bgwriter_lru_maxpages", setting: "100", unit: null },
      { name: "bgwriter_lru_multiplier", setting: "2", unit: null },
      { name: "bgwriter_delay", setting: "200", unit: "ms" },
    ];
    return a;
  };
  const writes = (a: Analysis) =>
    deriveFindings(a).find((x) => x.heuristicId === "client_backend_writes_high");

  test("client share of normal-context relation writes fires, with the discriminating evidence", () => {
    const f = writes(withIo());
    expect(f?.severity).toBe("med"); // 96 / (96 + 91 + 43) = 41.7%
    expect(f?.title).toContain("42%");
    expect(f?.title).toContain("bgwriter at its page cap");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("client backends 96,000,000, background writer 91,000,000");
    expect(ev).toContain("checkpointer 43,000,000");
    expect(ev).toContain("other backend types 11,000,000 (not in the share)");
    expect(ev).toContain("maxwritten_clean 671,249");
    expect(ev).toContain("bgwriter_lru_maxpages=100");
    expect(ev).toContain("bgwriter_lru_multiplier=2");
    expect(ev).toContain("bgwriter_delay=200ms");
    expect(ev).toContain("at most 500 buffers/s");
    expect(ev).toContain("shared_buffers 1.5 GB");
    expect(ev).toContain("1.9 h");
    // relation fsyncs were 0 (the client's 5.4M fsyncs are WAL): never claimed
    expect(ev).not.toContain("fsyncs of their own");
    expect(f?.docUrl).toBe("https://www.postgresql.org/docs/current/monitoring-stats.html");
  });

  test("the share uses relation/normal writes, not the all-object writes column", () => {
    // client 'writes' (WAL + temp + relation) is huge, but its relation share is tiny
    const rows = ioRows({ writes: 900_000_000, rel_normal_writes: 2_000_000 });
    expect(writes(withIo(rows))).toBeUndefined();
  });

  test("low share, low volume, absent bgwriter cap -> grades and titles follow the data", () => {
    // 22% is over the 20% line but under the 40% med line
    const low = withIo(ioRows({ rel_normal_writes: 40_000_000 }));
    low.sql.bgwriter = [{ buffers_clean: 91_000_000, maxwritten_clean: 0 }];
    const f = writes(low);
    expect(f?.severity).toBe("low");
    expect(f?.title).not.toContain("page cap");
    expect(f?.evidence).toContain("it was not capped");
    // under the volume floor: a quiet database never trips it
    const quiet = withIo([
      { backend_type: "client backend", rel_normal_writes: 400_000 },
      { backend_type: "background writer", rel_normal_writes: 100 },
    ]);
    expect(writes(quiet)).toBeUndefined();
  });

  test("an analysis from before the rel_* columns, or without pg_stat_io, skips the finding", () => {
    const old = withIo([
      { backend_type: "client backend", reads: 10, writes: 96_000_000 },
      { backend_type: "background writer", writes: 91_000_000 },
    ]);
    expect(writes(old)).toBeUndefined();
    expect(writes(withIo([]))).toBeUndefined();
  });

  test("PG18 *_blocks columns win over the operation counts", () => {
    const rows = ioRows({ rel_normal_writes: 10, rel_normal_write_blocks: 96_000_000 });
    expect(writes(withIo(rows))?.title).toContain("42%");
  });

  test("GUCs missing from an older analysis are named as not collected, with the defaults", () => {
    const a = withIo();
    a.sql.pgSettings = [];
    const ev = writes(a)?.evidence ?? "";
    expect(ev).toContain("were not collected in this analysis");
    expect(ev).toContain("defaults are 100 / 2.0 / 200ms");
  });

  test("a short shared-stats window caps it at low and carries the caveat", () => {
    const a = withIo();
    // the shared I/O window (pg_stat_bgwriter.stats_reset), not the table one
    a.meta.collectedAt = "2026-12-02T12:00:00Z";
    a.sql.bgwriter = [{ ...a.sql.bgwriter[0], stats_reset: "2026-12-01 10:00:00+00" }];
    const f = writes(a);
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("Low confidence");
  });

  test("cache_hit_low quotes the client normal-context ratio and the bulkread share", () => {
    const a = withIo(ioRows());
    a.sql.cacheHitPct = 41.3;
    a.sql.cacheBlocksAccessed = 16_894_769_101;
    const f = deriveFindings(a).find((x) => x.heuristicId === "cache_hit_low");
    expect(f?.title).toContain("41.3%");
    // 19.54e9 hits / (19.54e9 + 1.597e9 reads)
    expect(f?.evidence).toContain("92.4% hit");
    expect(f?.evidence).toContain("went through the bulkread ring buffer");
    // 92.4% of ordinary reads is still under the 99% target: stays med
    expect(f?.severity).toBe("med");
  });

  test("cache_hit_low drops to low when ordinary queries meet the target", () => {
    const a = withIo(ioRows({ rel_normal_hits: 99_000_000_000, rel_normal_reads: 500_000_000 }));
    a.sql.cacheHitPct = 41.3;
    a.sql.cacheBlocksAccessed = 16_894_769_101;
    const f = deriveFindings(a).find((x) => x.heuristicId === "cache_hit_low");
    expect(f).toBeDefined(); // never dropped: the heap ratio is the finding's own signal
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("Ordinary queries meet the target");
  });

  test("cache_hit_low without pg_stat_io rows keeps its old grade and has no evidence", () => {
    const a = base();
    a.sql.cacheHitPct = 41.3;
    a.sql.cacheBlocksAccessed = 16_894_769_101;
    const f = deriveFindings(a).find((x) => x.heuristicId === "cache_hit_low");
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toBeUndefined();
  });

  test("PG18: bulkread share is counted in blocks, not read operations", () => {
    const rows = ioRows({
      rel_read_blocks: 5_000_000_000,
      rel_bulkread_read_blocks: 3_300_000_000,
      rel_normal_read_blocks: 1_660_000_000,
    });
    const a = withIo(rows);
    a.sql.cacheHitPct = 41.3;
    a.sql.cacheBlocksAccessed = 16_894_769_101;
    const f = deriveFindings(a).find((x) => x.heuristicId === "cache_hit_low");
    expect(f?.evidence).toContain("66% of all relation reads");
  });
});

describe("table_bloat evidence: dead tuples and dropped columns", () => {
  const estimate = (extra: Record<string, unknown>): Analysis => {
    const a = base();
    a.sql.bloat = [
      {
        name: "public.docs",
        bloat_x: 4.0,
        waste: "9231 MB",
        waste_bytes: 9_679_888_384,
        ...extra,
      },
    ];
    return a;
  };
  const bloat = (a: Analysis) => deriveFindings(a).find((x) => x.heuristicId === "table_bloat");

  test("0 dead tuples + a dropped column: says vacuum will not reclaim it, a rewrite will", () => {
    const f = bloat(estimate({ dropped_cols: 1, dead_tuples: 0, live_tuples: 3_520_551 }));
    const ev = f?.evidence ?? "";
    expect(f?.severity).toBe("med");
    expect(ev).toContain("n_dead_tup 0 against 3,520,551 live");
    expect(ev).toContain("1 dropped column (pg_attribute.attisdropped)");
    expect(ev).toContain("VACUUM has nothing left to clean");
    expect(ev).toContain("pg_repack");
    expect(ev).toContain("ACCESS EXCLUSIVE");
    expect(ev).toContain("cannot separate dropped-column bytes from free space");
    expect(f?.remediation).toContain("only a rewrite gives it back");
    // no server_version collected: no version-specific REPACK advice
    expect(ev).not.toContain("REPACK (CONCURRENTLY)");
  });

  test("measured title names the rewrite tool for the server version (work-pg-analyser#48)", () => {
    const a = base();
    a.sql.bloatExact = [
      {
        name: "public.events",
        reclaimable_bytes: 2_000_000_000,
        reclaimable: "1907 MB",
        dead_tuples: 0,
        live_tuples: 3_520_551,
      },
    ];
    expect(bloat(a)?.title).toContain("pg_repack");
    expect(bloat(a)?.evidence).toContain("against 3,520,551 live");
    a.sql.pgSettings = [{ name: "server_version", setting: "19.0" }];
    expect(bloat(a)?.title).toContain("REPACK (CONCURRENTLY)");
    expect(bloat(a)?.title).not.toContain("pg_repack");
  });

  test("a table measured under the line is not reported from its pg_stats estimate (work-pg-analyser#48)", () => {
    const a = base();
    a.sql.bloatExact = [
      {
        name: "public.events",
        reclaimable_bytes: 20_000_000,
        reclaimable: "19 MB",
        dead_tuples: 0,
      },
    ];
    a.sql.bloat = [
      { name: "public.events", waste_bytes: 9_000_000_000, waste: "8583 MB", bloat_x: 3 },
    ];
    expect(bloat(a)).toBeUndefined();
    // an unmeasured table keeps its estimate
    a.sql.bloat.push({
      name: "public.other",
      waste_bytes: 600_000_000,
      waste: "572 MB",
      bloat_x: 2,
    });
    expect(bloat(a)?.title).toContain("public.other");
  });

  test("bloatExact SQL carries live_tuples", () => {
    expect(QUERIES.bloatExact).toContain("as live_tuples");
  });

  test("Postgres 19+: the rewrite advice names the built-in REPACK (CONCURRENTLY)", () => {
    const a = estimate({ dropped_cols: 0, dead_tuples: 0, live_tuples: 3_520_551 });
    a.sql.pgSettings = [{ name: "server_version", setting: "19.0 (Debian 19.0-1.pgdg12+1)" }];
    expect(bloat(a)?.evidence).toContain("REPACK (CONCURRENTLY)");
    a.sql.pgSettings = [{ name: "server_version", setting: "18.3" }];
    expect(bloat(a)?.evidence).not.toContain("REPACK (CONCURRENTLY)");
  });

  test("many dead tuples, no dropped column: no 'vacuum is useless' claim", () => {
    const f = bloat(estimate({ dropped_cols: 0, dead_tuples: 900_000, live_tuples: 1_000_000 }));
    const ev = f?.evidence ?? "";
    expect(ev).toContain("n_dead_tup 900,000 against 1,000,000 live");
    expect(ev).not.toContain("dropped column");
    expect(ev).not.toContain("nothing left to clean");
  });

  test("dead tuples AND a dropped column: vacuum helps for the dead part only", () => {
    const f = bloat(estimate({ dropped_cols: 2, dead_tuples: 900_000, live_tuples: 1_000_000 }));
    expect(f?.evidence).toContain("2 dropped columns");
    expect(f?.evidence).toContain("dropped-column bytes only go with a rewrite");
  });

  test("an analysis without the new columns, or an index row (NULL stats): no note, no churn claim", () => {
    expect(bloat(estimate({}))?.evidence).toBeUndefined();
    expect(
      bloat(estimate({ dropped_cols: 0, dead_tuples: null, live_tuples: null }))?.evidence,
    ).toBe(undefined);
  });

  test("measured (pgstattuple) bloat carries the floor note when a column was dropped", () => {
    const a = base();
    a.sql.bloatExact = [
      {
        name: "public.docs",
        reclaimable_bytes: 2_000_000_000,
        reclaimable: "1907 MB",
        dropped_cols: 1,
        dead_tuples: 0,
      },
    ];
    const f = bloat(a);
    expect(f?.title).toContain("measured via pgstattuple");
    expect(f?.evidence).toContain("reclaimable figure is a floor");
    expect(f?.evidence).toContain("n_dead_tup 0");
  });

  test("measured bloat splits heap and TOAST when the TOAST relation was measured (work-pg-analyser#45)", () => {
    const a = base();
    // shape of a real run: heap 12.9 GB with 9.0 GB free, TOAST 25.3 GB with 15.9 GB free
    a.sql.bloatExact = [
      {
        name: "public.events",
        total_bytes: 12_865_183_744,
        heap_reclaimable_bytes: 8_967_106_512,
        toast_bytes: 25_308_389_376,
        toast_reclaimable_bytes: 15_918_935_580,
        reclaimable_bytes: 24_886_042_092,
        reclaimable: "23 GB",
        dropped_cols: 0,
        dead_tuples: 0,
      },
    ];
    const f = bloat(a);
    expect(f?.title).toContain("~23 GB reclaimable on public.events");
    expect(f?.evidence).toContain("heap 8,552 MB of 12,269 MB");
    expect(f?.evidence).toContain("TOAST 15,181 MB of 24,136 MB");
  });

  test("measured bloat from an analysis without the TOAST columns: no split claim", () => {
    const a = base();
    a.sql.bloatExact = [
      {
        name: "public.docs",
        reclaimable_bytes: 2_000_000_000,
        reclaimable: "1907 MB",
        dead_tuples: 0,
      },
    ];
    expect(bloat(a)?.evidence).not.toContain("TOAST");
  });
});

describe("table_bloat rewrite headroom (work-pg-analyser#57)", () => {
  const GiB = 1024 ** 3;
  const bloat = (a: Analysis) => deriveFindings(a).find((x) => x.heuristicId === "table_bloat");
  const diskWith = (availGiB: number) => ({
    sizeGb: 100,
    iops: null,
    type: null,
    throughputMibps: null,
    usedBytes: (100 - availGiB) * GiB,
    availBytes: availGiB * GiB,
    lastModifiedAt: null,
    autoscale: null,
    modifiable: null,
  });
  const measured = {
    name: "public.events",
    reclaimable_bytes: 20 * GiB,
    reclaimable: "20 GB",
    total_relation_bytes: 30 * GiB,
    dead_tuples: 0,
  };

  test("free space under table + indexes: the title and the fix say free space first", () => {
    const a = base();
    a.disk = diskWith(15);
    a.sql.bloatExact = [measured];
    const f = bloat(a);
    expect(f?.title).toContain("measured via pgstattuple; free disk space first, then pg_repack)");
    expect(f?.evidence).toContain("Rewrite headroom: 15.0 GB free on the data volume");
    expect(f?.evidence).toContain("30.0 GB here");
    expect(f?.remediation?.startsWith("Free disk space first")).toBe(true);
    // the catalogued fix is kept after the lead
    expect(f?.remediation).toContain("Reclaim online with pg_repack");
  });

  test("enough free space: a covering note, title and fix unchanged", () => {
    const a = base();
    a.disk = diskWith(80);
    a.sql.bloatExact = [measured];
    const f = bloat(a);
    expect(f?.title).toContain("measured via pgstattuple; pg_repack)");
    expect(f?.title).not.toContain("free disk space first");
    expect(f?.evidence).toContain("covers the table plus its indexes");
    expect(f?.remediation?.startsWith("Reclaim online")).toBe(true);
  });

  test("the pg_stats estimate path follows the same rule, free space from the disk trend series", () => {
    const a = base();
    const t = Date.parse("2026-12-02T10:00:00Z") / 1000;
    a.trends = [
      { title: "Disk size (bytes)", unit: "bytes", points: [{ t, v: 100 * GiB }] },
      { title: "Disk used (%)", unit: "%", points: [{ t, v: 85 }] },
    ] as unknown as Analysis["trends"];
    a.sql.bloat = [
      {
        name: "public.docs",
        bloat_x: 4,
        waste: "9231 MB",
        waste_bytes: 9_679_888_384,
        total_relation_bytes: 30 * GiB,
      },
    ];
    const f = bloat(a);
    expect(f?.title).toContain(
      "pg_stats estimate - verify, then free disk space first, then pg_repack)",
    );
    expect(f?.evidence).toContain("latest disk trend sample 2026-12-02 10:00 UTC");
  });

  test("no free-space figure or no table size: the card is exactly what it was", () => {
    const a = base();
    a.sql.bloatExact = [measured];
    const f = bloat(a);
    expect(f?.title).toBe(
      "~20 GB reclaimable on public.events (measured via pgstattuple; pg_repack)",
    );
    expect(f?.evidence ?? "").not.toContain("Rewrite headroom");
    const b = base();
    b.disk = diskWith(15);
    b.sql.bloatExact = [{ ...measured, total_relation_bytes: undefined }];
    expect(bloat(b)?.evidence ?? "").not.toContain("Rewrite headroom");
  });
});

describe("db_size_unaccounted through deriveFindings", () => {
  test("a planted-gap analysis yields the finding; a healthy one does not", () => {
    const a = base();
    a.sql.sizeGap = [
      {
        db_bytes: 20 * 1024 ** 3,
        relation_bytes: 17 * 1024 ** 3,
        relations: 300,
        other_tablespace_relations: 0,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "db_size_unaccounted");
    expect(f?.severity).toBe("low");
    a.sql.sizeGap = [
      {
        db_bytes: 84_743_859,
        relation_bytes: 84_582_400,
        relations: 248,
        other_tablespace_relations: 0,
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "db_size_unaccounted")).toBe(false);
  });

  test("an analysis.json without the planes parses with empty defaults", () => {
    const raw = JSON.parse(JSON.stringify(base()));
    delete raw.sql.sizeGap;
    delete raw.sql.orphanFiles;
    const a = AnalysisSchema.parse(raw);
    expect(a.sql.sizeGap).toEqual([]);
    expect(a.sql.orphanFiles).toEqual([]);
    expect(deriveFindings(a).some((x) => x.heuristicId === "db_size_unaccounted")).toBe(false);
  });
});

describe("Analysis back-compat: planes added 2026-12-02", () => {
  test("an analysis.json without sql.bgwriter and the rel_* columns parses, and the new findings skip", () => {
    const raw = JSON.parse(JSON.stringify(base()));
    delete raw.sql.bgwriter;
    raw.sql.ioByBackend = [
      { backend_type: "client backend", reads: 1, writes: 96_000_000, hits: 3 },
      { backend_type: "background writer", writes: 91_000_000 },
    ];
    raw.sql.cacheHitPct = 41.3;
    raw.sql.cacheBlocksAccessed = 16_894_769_101;
    const a = AnalysisSchema.parse(raw);
    expect(a.sql.bgwriter).toEqual([]);
    const f = deriveFindings(a);
    expect(f.some((x) => x.heuristicId === "client_backend_writes_high")).toBe(false);
    expect(f.find((x) => x.heuristicId === "cache_hit_low")?.evidence).toBeUndefined();
  });
});

describe("timeout headroom and write churn wiring (work-pg-analyser#46)", () => {
  test("deriveFindings emits both from their planes", () => {
    const a = base();
    a.sql.tableStatsResetAge = "12 days";
    a.sql.timeoutRisk = [
      {
        queryid: "1",
        role: "api_role",
        calls: 1800,
        mean_ms: 44_100,
        max_ms: 48_200,
        timeout_ms: 60_000,
        timeout_src: "role",
        rpc_fn: null,
        query: "select app.refresh_events()",
      },
    ];
    a.sql.tableChurn = [
      {
        table: "app.events",
        live_rows: 1_100_000,
        inserts: 84_600_000,
        updates: 0,
        hot_updates: 0,
        deletes: 83_500_000,
        total_bytes: 900_000_000,
      },
    ];
    const f = deriveFindings(a);
    expect(f.some((x) => x.heuristicId === "statement_timeout_headroom")).toBe(true);
    expect(f.some((x) => x.heuristicId === "table_write_churn")).toBe(true);
  });

  test("an analysis.json from before the planes parses and both findings skip", () => {
    const raw = JSON.parse(JSON.stringify(base()));
    delete raw.sql.tableChurn;
    delete raw.sql.timeoutRisk;
    delete raw.sql.timeoutLog;
    raw.sql.tableStatsResetAge = "12 days";
    const a = AnalysisSchema.parse(raw);
    expect(a.sql.tableChurn).toEqual([]);
    expect(a.sql.timeoutRisk).toEqual([]);
    expect(a.sql.timeoutLog).toBeNull();
    const f = deriveFindings(a);
    expect(f.some((x) => x.heuristicId === "statement_timeout_headroom")).toBe(false);
    expect(f.some((x) => x.heuristicId === "statement_timeout_cancellations")).toBe(false);
    expect(f.some((x) => x.heuristicId === "table_write_churn")).toBe(false);
  });
});

describe("collation version drift wiring (work-pg-analyser#52)", () => {
  test("deriveFindings emits collation_version_mismatch from its planes", () => {
    const a = base();
    a.sql.collationDb = [
      {
        database: "postgres",
        is_current: true,
        provider: "c",
        locale: "en_US.utf8",
        recorded: "2.31",
        actual: "2.36",
        in_recovery: false,
      },
    ];
    a.sql.collationDefaultIndexes = [
      {
        index: "public.users_email_key",
        table: "public.users",
        am: "btree",
        is_unique: true,
        bytes: 1_000_000,
        total: 1,
        total_btree: 1,
        total_unique: 1,
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "collation_version_mismatch");
    expect(f?.severity).toBe("med");
    expect(f?.remediation).toContain("REFRESH");
    expect(f?.remediation).toContain("does not check or rebuild anything");
    expect(f?.docUrl).toContain("sql-altercollation");
  });

  test("an analysis.json from before the planes parses and the finding skips", () => {
    const raw = JSON.parse(JSON.stringify(base()));
    delete raw.sql.collationDb;
    delete raw.sql.collationObjects;
    delete raw.sql.collationDefaultIndexes;
    delete raw.sql.collationLog;
    const a = AnalysisSchema.parse(raw);
    expect(a.sql.collationDb).toEqual([]);
    expect(a.sql.collationObjects).toEqual([]);
    expect(a.sql.collationDefaultIndexes).toEqual([]);
    expect(a.sql.collationLog).toBeNull();
    expect(deriveFindings(a).some((x) => x.heuristicId === "collation_version_mismatch")).toBe(
      false,
    );
  });

  test("a healthy server has no finding", () => {
    const a = base();
    a.sql.collationDb = [
      {
        database: "postgres",
        is_current: true,
        provider: "c",
        locale: "en_US.utf8",
        recorded: "2.36",
        actual: "2.36",
        in_recovery: false,
      },
    ];
    expect(deriveFindings(a).some((x) => x.heuristicId === "collation_version_mismatch")).toBe(
      false,
    );
  });
});

describe("findings read the window of their own counter family (work-pg-analyser#47)", () => {
  const timeoutRow: SqlRow = {
    queryid: "1",
    role: "api_role",
    calls: 1800,
    mean_ms: 44_100,
    max_ms: 48_200,
    timeout_ms: 60_000,
    timeout_src: "role",
    rpc_fn: null,
    query: "select app.refresh_events()",
  };
  const headroom = (tableAge: string | null, stmtAge: string | null) => {
    const a = base();
    a.sql.tableStatsResetAge = tableAge;
    a.sql.statsResetAge = stmtAge;
    a.sql.timeoutRisk = [timeoutRow];
    return deriveFindings(a).find((x) => x.heuristicId === "statement_timeout_headroom");
  };

  test("statement_timeout_headroom is capped by a fresh pg_stat_statements, not by old table counters", () => {
    const f = headroom("12 days", "00:15:00");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("pg_stat_statements has only accumulated");
  });

  test("statement_timeout_headroom is not capped by fresh table counters when pg_stat_statements is old", () => {
    expect(headroom("02:00:00", "12 days")?.severity).toBe("med");
  });

  test("client_backend_writes_high is capped by a fresh shared-stats reset, not by old table counters", () => {
    const a = base();
    a.meta.collectedAt = "2026-12-02T12:15:00Z";
    a.sql.tableStatsResetAge = "12 days";
    a.sql.statsResetAge = "12 days";
    a.sql.ioByBackend = [
      { backend_type: "client backend", writes: 96_000_000, rel_normal_writes: 96_000_000 },
      { backend_type: "background writer", writes: 91_000_000, rel_normal_writes: 91_000_000 },
      { backend_type: "checkpointer", writes: 43_000_000, rel_normal_writes: 43_000_000 },
    ];
    a.sql.bgwriter = [
      {
        buffers_clean: 91_000_000,
        maxwritten_clean: 671_249,
        buffers_alloc: 1,
        stats_reset: "2026-12-02 12:00:00+00",
      },
    ];
    const f = deriveFindings(a).find((x) => x.heuristicId === "client_backend_writes_high");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("shared I/O statistics have only accumulated");
  });
});

describe("lost or pending configuration (work-pg-analyser#56)", () => {
  const gs = (
    name: string,
    setting: string,
    unit: string | null,
    source: string,
    boot_val: string,
    pending_restart: boolean,
    context: string,
  ): SqlRow => ({ name, setting, unit, source, boot_val, pending_restart, context });

  test("an include file emptied after a reload: pending restart + sized parameters at stock reach deriveFindings", () => {
    const a = base();
    a.sql.configState = [
      gs("shared_buffers", "524288", "8kB", "configuration file", "16384", true, "postmaster"),
      gs("max_connections", "240", null, "configuration file", "100", true, "postmaster"),
      gs("effective_cache_size", "524288", "8kB", "default", "524288", false, "user"),
      gs("work_mem", "4096", "kB", "default", "4096", false, "user"),
      gs("maintenance_work_mem", "65536", "kB", "default", "65536", false, "user"),
      gs("random_page_cost", "4", null, "default", "4", false, "user"),
    ];
    a.sql.fileSettings = [
      {
        seqno: 2,
        file: "postgresql.conf",
        line: 65,
        name: "max_connections",
        setting: "100",
        applied: false,
        error: "setting could not be applied",
      },
      {
        seqno: 3,
        file: "postgresql.conf",
        line: 129,
        name: "shared_buffers",
        setting: "128MB",
        applied: false,
        error: "setting could not be applied",
      },
    ];
    const f = deriveFindings(a);
    const pending = f.find((x) => x.heuristicId === "config_pending_restart");
    expect(pending?.severity).toBe("med");
    expect(pending?.title).toContain("lowers shared_buffers (4GB -> 128MB)");
    const sized = f.find((x) => x.heuristicId === "config_sized_params_default");
    expect(sized?.title).toBe("4 instance-sized parameters are at stock defaults");
    // the pending restart rows are not also reported as broken files
    expect(f.some((x) => x.heuristicId === "config_file_errors")).toBe(false);
  });

  test("an analysis.json from before the planes parses and the findings skip", () => {
    const raw = JSON.parse(JSON.stringify(base()));
    delete raw.sql.configState;
    delete raw.sql.fileSettings;
    const a = AnalysisSchema.parse(raw);
    expect(a.sql.configState).toEqual([]);
    expect(a.sql.fileSettings).toEqual([]);
    const f = deriveFindings(a);
    for (const id of [
      "config_pending_restart",
      "config_file_errors",
      "config_sized_params_default",
    ])
      expect(f.some((x) => x.heuristicId === id)).toBe(false);
  });
});

describe("lock-table findings (work-pg-analyser#54)", () => {
  const settings: SqlRow = {
    server_version_num: 170011,
    max_locks_per_transaction: "64",
    max_locks_context: "postmaster",
    max_connections: "20",
    max_prepared_transactions: "0",
    max_pred_locks_per_transaction: "64",
    max_pred_locks_per_relation: "-2",
    max_pred_locks_per_page: "2",
    autovacuum_max_workers: "3",
    autovacuum_worker_slots: null,
    max_worker_processes: "8",
    max_wal_senders: "10",
    default_isolation: "read committed",
    log_error_verbosity: "default",
    isolation_overrides: null,
  };
  const cov = { method: "grep" as const, files: 3, bytesScanned: 64_206, truncated: false };

  test("deriveFindings carries the three findings when their planes say so", () => {
    const a = base();
    a.sql.lockCapacity = [
      { ...settings, max_pred_locks_per_transaction: "10", max_connections: "10" },
    ];
    a.sql.lockRelations = [
      { scope: "app", relkind: "r", n: 600 },
      { scope: "app", relkind: "i", n: 600 },
      { scope: "app", relkind: "S", n: 600 },
      { scope: "app", relkind: "t", n: 600 },
    ];
    a.sql.predLocks = [
      { siread_rows: 200, targets: 200, relation_locks: 200, page_locks: 0, tuple_locks: 0 },
    ];
    a.sql.lockTableLog = {
      total: 1,
      locks: 1,
      predLocks: 0,
      days: [{ day: "2026-12-03", count: 1 }],
      users: [],
      coverage: cov,
    };
    const f = deriveFindings(a);
    const by = (id: string) => f.find((x) => x.heuristicId === id);
    // 3,000 relations on 64 x 33 = 2,112 slots
    expect(by("lock_table_headroom")?.severity).toBe("med");
    expect(by("lock_table_exhausted")?.severity).toBe("high");
    // 200 of 330 predicate-lock target slots
    expect(by("pred_lock_headroom")?.severity).toBe("med");
    // every one links to the report's lock-capacity section and carries its catalogue entry
    for (const id of ["lock_table_headroom", "lock_table_exhausted", "pred_lock_headroom"]) {
      expect(by(id)?.anchor).toBe("#lockcapacity");
      expect(by(id)?.remediation).toBeTruthy();
      expect(by(id)?.howToVerify).toBeTruthy();
    }
  });

  test("an analysis.json from before the planes parses with empty planes and no lock-table finding", () => {
    const raw = JSON.parse(JSON.stringify(base()));
    delete raw.sql.lockCapacity;
    delete raw.sql.lockRelations;
    delete raw.sql.predLocks;
    delete raw.sql.lockTableLog;
    const a = AnalysisSchema.parse(raw);
    expect(a.sql.lockCapacity).toEqual([]);
    expect(a.sql.lockRelations).toEqual([]);
    expect(a.sql.predLocks).toEqual([]);
    expect(a.sql.lockTableLog).toBeNull();
    const f = deriveFindings(a);
    expect(f.some((x) => /^(lock_table_|pred_lock_)/.test(x.heuristicId ?? ""))).toBe(false);
  });

  test("a quiet database (few relations, no errors, no SIReadLocks) has none of them", () => {
    const a = base();
    a.sql.lockCapacity = [settings];
    a.sql.lockRelations = [
      { scope: "app", relkind: "r", n: 40 },
      { scope: "app", relkind: "i", n: 60 },
    ];
    a.sql.predLocks = [
      { siread_rows: 0, targets: 0, relation_locks: 0, page_locks: 0, tuple_locks: 0 },
    ];
    a.sql.lockTableLog = { total: 0, locks: 0, predLocks: 0, days: [], users: [], coverage: cov };
    expect(
      deriveFindings(a).some((x) => /^(lock_table_|pred_lock_)/.test(x.heuristicId ?? "")),
    ).toBe(false);
  });
});

describe("RPC functions that raise SQLSTATE 40001 (work-pg-analyser#66)", () => {
  const fn = {
    schema: "public",
    fn: "public.rs_raise_40001()",
    lang: "plpgsql",
    anon_exec: true,
    auth_exec: true,
    service_exec: true,
    has_handler: false,
    xact_commit: null,
    xact_rollback: null,
    stats_age: null,
  };
  const find = (a: Analysis) =>
    deriveFindings(a).find((f) => f.heuristicId === "rpc_raises_serialization_failure");

  test("deriveFindings carries the finding with its catalogued card", () => {
    const a = base();
    a.sql.rpcSerializationFns = [fn];
    const f = find(a);
    expect(f?.severity).toBe("high");
    expect(f?.title).toContain("can raise SQLSTATE 40001");
    expect(f?.remediation).toContain("PT409");
    expect(f?.docUrl).toContain("postgrest");
  });

  test("an empty plane produces nothing", () => {
    expect(find(base())).toBeUndefined();
  });
});

// work-pg-analyser#50: seq_scan_heavy, toast_cache_cold and stale_table_stats
// read table counters like unused_index / cache_hit_low / autovacuum_overdue,
// so they carry the same short-window caveat; the first two are also capped
// at low. stale_table_stats is always low and reports the reset itself, so it
// gets the caveat text only.
describe("table-counter findings on a short stats window (work-pg-analyser#50)", () => {
  const CAVEAT = "Low confidence: counters have only accumulated for";
  const bigSeqScan = [
    {
      schema: "public",
      table: "public.events",
      seq_scan: 500,
      seq_tup_read: 500 * 3_000_000,
      idx_scan: 10,
      live_rows: 3_000_000,
    },
  ];
  const coldToast = [
    { schema: "public", table: "public.embeddings", toast_blks_read: 900000, toast_hit_pct: 11.5 },
  ];
  const staleTable = [
    {
      schema: "public",
      table: "public.ledger",
      total_size: "184 MB",
      total_bytes: 192_856_064,
      live_rows: 0,
      dead_rows: 345,
      est_rows: 334_480,
      maintained: false,
    },
  ];
  const withWindow = (window: string | null, fill: (a: Analysis) => void): Analysis => {
    const a = base();
    a.sql.tableStatsResetAge = window;
    fill(a);
    return a;
  };
  const card = (a: Analysis, id: string) => deriveFindings(a).find((f) => f.heuristicId === id);

  test("seq_scan_heavy: a table-counter window under 7 days adds the caveat and caps med at low", () => {
    const seq = (a: Analysis) => {
      a.sql.seqScanHeavy = bigSeqScan;
    };
    const short = card(withWindow("12:00:00", seq), "seq_scan_heavy");
    expect(short?.severity).toBe("low");
    expect(short?.evidence).toContain(`${CAVEAT} ~12h`);
    expect(short?.evidence).toContain("public.events");
    const long = card(withWindow("30 days", seq), "seq_scan_heavy");
    expect(long?.severity).toBe("med");
    expect(long?.evidence).not.toContain("Low confidence");
    // No known window: unchanged (the card cannot say the window is short).
    expect(card(withWindow(null, seq), "seq_scan_heavy")?.severity).toBe("med");
  });

  test("seq_scan_heavy: an undatable table window (stats_reset unset) falls back to the statement age and says so", () => {
    const a = withWindow(null, (x) => {
      x.sql.seqScanHeavy = bigSeqScan;
      x.sql.statsResetAge = "06:00:00";
    });
    const f = card(a, "seq_scan_heavy");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("pg_stat_database.stats_reset is unset");
  });

  test("toast_cache_cold: a short table-counter window adds the caveat and caps med at low", () => {
    const toast = (a: Analysis) => {
      a.sql.tableIoStats = coldToast;
    };
    const short = card(withWindow("12:00:00", toast), "toast_cache_cold");
    expect(short?.severity).toBe("low");
    expect(short?.evidence).toContain(`${CAVEAT} ~12h`);
    expect(short?.evidence).toContain("MB read from its TOAST relation");
    const long = card(withWindow("30 days", toast), "toast_cache_cold");
    expect(long?.severity).toBe("med");
    expect(long?.evidence).not.toContain("Low confidence");
  });

  test("stale_table_stats: still fires on a short window, stays low, and carries the caveat text", () => {
    const stale = (a: Analysis) => {
      a.sql.biggestTables = staleTable;
    };
    const short = card(withWindow("12:00:00", stale), "stale_table_stats");
    expect(short).toBeDefined();
    expect(short?.severity).toBe("low");
    expect(short?.evidence).toContain(`${CAVEAT} ~12h`);
    // The reset signature itself is kept, not hidden by the caveat.
    expect(short?.evidence).toContain("no vacuum or analyze on record");
    expect(short?.title).toContain("1 table shows 0 live rows");
    const long = card(withWindow("30 days", stale), "stale_table_stats");
    expect(long?.severity).toBe("low");
    expect(long?.evidence).not.toContain("Low confidence");
  });
});
