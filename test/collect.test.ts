import { describe, expect, test } from "bun:test";
import { collect } from "../src/collect.ts";
import { deriveFindings } from "../src/findings.ts";
import { makeLogger } from "../src/log.ts";
import {
  REPLICA_CONFLICTS_SQL,
  REPLICA_GUCS_SQL,
  REPLICA_PROBE_SQL,
  REPLICA_RECOVERY_SQL,
  REPLICATION_STANDBYS_SQL,
} from "../src/replicas.ts";
import { QUERIES } from "../src/sql.ts";
import advisorsPerf from "./fixtures/api/advisors-performance.json";
import apiCounts from "./fixtures/api/api-counts.json";
import backupsUnused from "./fixtures/api/disk.json"; // reused only for shape presence
import disk from "./fixtures/api/disk.json";
import diskUtil from "./fixtures/api/disk-util.json";
import health from "./fixtures/api/health.json";
import pooler from "./fixtures/api/pooler.json";
import project from "./fixtures/api/project.json";
import upgrade from "./fixtures/api/upgrade.json";
import { fakeTransport, jsonResponse, textResponse } from "./helpers.ts";

const METRICS = `node_load1{service_type="db"} 0.5
pg_stat_database_num_backends{server="localhost:5432"} 4
go_goroutines 42
node_memory_Dirty_bytes 1024
`;

function fullRoutes(overrides: Record<string, () => Response> = {}) {
  return (path: string, init?: RequestInit): Response => {
    const clean = path.split("?")[0]!;
    if (overrides[clean]) return overrides[clean]!();
    if (clean.endsWith("/health")) return jsonResponse(health);
    if (clean.endsWith("/config/disk")) return jsonResponse(disk);
    if (clean.endsWith("/config/disk/util")) return jsonResponse(diskUtil);
    if (clean.endsWith("/config/disk/autoscale"))
      return jsonResponse({ growth_percent: 50, min_increment_gb: 4, max_size_gb: 200 });
    if (clean.endsWith("/config/database/postgres")) return jsonResponse({});
    if (clean.endsWith("/config/database/pooler")) return jsonResponse(pooler);
    if (clean.endsWith("/database/backups"))
      return jsonResponse({ pitr_enabled: false, walg_enabled: true, backups: [] });
    if (clean.endsWith("/upgrade/eligibility")) return jsonResponse(upgrade);
    if (clean.endsWith("/config/auth")) return jsonResponse({ jwt_exp: 3600 });
    if (clean.endsWith("/network-restrictions"))
      return jsonResponse({ config: { dbAllowedCidrs: ["10.0.0.0/8"] } });
    if (clean.endsWith("/ssl-enforcement"))
      return jsonResponse({ currentConfig: { database: true }, appliedSuccessfully: true });
    if (clean.endsWith("/functions")) return jsonResponse([]);
    if (clean.endsWith("/storage/buckets")) return jsonResponse([]);
    if (clean.endsWith("/advisors/performance")) return jsonResponse(advisorsPerf);
    if (clean.endsWith("/advisors/security")) return jsonResponse({ lints: [] });
    if (clean.includes("usage.api-counts")) return jsonResponse(apiCounts);
    if (clean.endsWith("/postgrest"))
      return jsonResponse({
        db_schema: "public, api",
        db_extra_search_path: "public, extensions",
        max_rows: 1000,
        jwt_secret: "must-not-be-kept",
      });
    if (clean.endsWith("/analytics/endpoints/logs"))
      return jsonResponse({
        result: [
          {
            path: "/rest/v1/todos",
            requests: 5,
            ok: 5,
            denied: 0,
            missing: 0,
            last_seen: "2026-12-01T00:00:00",
          },
        ],
      });
    if (clean.endsWith("/database/query/read-only")) {
      const q = String(JSON.parse((init?.body as string) ?? "{}").query ?? "");
      if (q.includes("cache_hit_pct")) return jsonResponse([{ cache_hit_pct: "99.50" }]);
      if (q.includes("pg_database_size")) return jsonResponse([{ db_size: "20 MB" }]);
      return jsonResponse([]);
    }
    if (clean === "/v1/projects/ref") return jsonResponse(project);
    if (clean === "/v1/organizations")
      return jsonResponse([
        { id: "exampleorgbbbbbbbbbb", name: "Example Org", slug: "example-org" },
      ]);
    if (clean.endsWith("/entitlements"))
      return jsonResponse({
        entitlements: [{ feature: { key: "instances.disk_modifications" }, hasAccess: true }],
      });
    return textResponse("not found", 404);
  };
}

const okMetrics = () => textResponse(METRICS);

describe("collect", () => {
  test("composes a full validated Analysis", async () => {
    const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false });

    expect(a.meta.name).toBe("example-project");
    expect(a.advisors.performance).toHaveLength(2);
    expect(a.advisors.security).toHaveLength(0);
    expect(a.sql.cacheHitPct).toBe(99.5);
    expect(a.sql.dbSize).toBe("20 MB");
    expect(a.disk?.iops).toBe(3000);
    expect(a.metrics.available).toBe(true);
    // Full corpus captured - even non-allowlisted families (go runtime, the
    // long-tail node_memory_* fields) are stored, not just the display slice.
    const names = new Set(a.metrics.samples.map((s) => s.name));
    expect(names.has("go_goroutines")).toBe(true);
    expect(names.has("node_memory_Dirty_bytes")).toBe(true);
    expect(a.metrics.samples).toHaveLength(4);
    expect(a.errors).toHaveLength(0);
    // Data API plane (work-pg-analyser#15): schemas parsed, the JWT secret the
    // endpoint also returns is never kept; usage merged over every daily window.
    expect(a.dataApi?.schemas).toEqual(["public", "api"]);
    // PostgREST's search path (work-pg-analyser#63): what pg_graphql sees through it
    expect(a.dataApi?.extraSearchPath).toEqual(["public", "extensions"]);
    expect(JSON.stringify(a)).not.toContain("must-not-be-kept");
    expect(a.dataApi?.usage).toEqual([
      {
        path: "/rest/v1/todos",
        requests: 35,
        ok: 35,
        denied: 0,
        missing: 0,
        lastSeen: "2026-12-01T00:00:00",
      },
    ]);
    expect(backupsUnused).toBeDefined();
  });

  test("paused projects skip per-function analytics calls", async () => {
    let statsCalls = 0;
    const routes = fullRoutes({
      "/v1/projects/ref": () => jsonResponse({ ...project, status: "INACTIVE" }),
      "/v1/projects/ref/functions": () => jsonResponse([{ id: "fn1", slug: "hello" }]),
      "/v1/projects/ref/analytics/endpoints/functions.combined-stats": () => {
        statsCalls++;
        return jsonResponse({ result: [] });
      },
    });
    const t = fakeTransport({ onMgmt: routes, onMetrics: okMetrics });
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false });
    expect(statsCalls).toBe(0);
    expect(a.functionStats).toEqual([]);

    const activeRoutes = fullRoutes({
      "/v1/projects/ref/functions": () => jsonResponse([{ id: "fn1", slug: "hello" }]),
      "/v1/projects/ref/analytics/endpoints/functions.combined-stats": () => {
        statsCalls++;
        return jsonResponse({ result: [] });
      },
    });
    const active = fakeTransport({ onMgmt: activeRoutes, onMetrics: okMetrics });
    await collect("ref", active, "0.0.0-test", { syncCheck: false });
    expect(statsCalls).toBe(1);
  });

  test("an INACTIVE project short-circuits DB-dependent planes with one note", async () => {
    const inactive = { ...project, status: "INACTIVE" };
    const t = fakeTransport({
      onMgmt: fullRoutes({ "/v1/projects/ref": () => jsonResponse(inactive) }),
      onMetrics: okMetrics,
    });
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false });

    // ONE summary note, not a per-plane warn for each of the ~19 SQL queries.
    const dbNotes = a.errors.filter((e) => e.source === "database");
    expect(dbNotes).toHaveLength(1);
    expect(dbNotes[0]?.message).toContain("INACTIVE");
    // No SQL plane failures were recorded (the queries were never attempted).
    expect(a.errors.some((e) => e.source.startsWith("sql:"))).toBe(false);

    // The read-only SQL endpoint and the metrics scrape were never hit.
    expect(t.calls.mgmt.some((p) => p.includes("query/read-only"))).toBe(false);
    expect(t.calls.metrics).toHaveLength(0);
    expect(a.metrics.available).toBe(false);

    // DB/service-dependent Management planes were skipped too...
    for (const seg of [
      "/health",
      "/config/disk/util",
      "/upgrade/eligibility",
      "/ssl-enforcement",
      "/storage/buckets",
    ]) {
      expect(t.calls.mgmt.some((p) => p.split("?")[0]!.endsWith(seg))).toBe(false);
    }
    // ...but static platform-metadata planes still ran (project meta + advisors).
    expect(a.meta.name).toBe("example-project");
    expect(a.meta.status).toBe("INACTIVE");
    expect(a.advisors.performance).toHaveLength(2);
    expect(t.calls.mgmt.some((p) => p.endsWith("/config/database/pooler"))).toBe(true);
  });

  test("PAT mode: Management /storage/buckets wins over the SQL fallback", async () => {
    const t = fakeTransport({
      onMgmt: fullRoutes({
        "/v1/projects/ref/storage/buckets": () =>
          jsonResponse([{ id: "from-api", name: "from-api", public: false }]),
      }),
      onMetrics: okMetrics,
    });
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false });
    // Management value present -> SQL bucketList fallback is not consulted.
    expect(a.buckets).toEqual([{ id: "from-api", name: "from-api", public: false }]);
  });

  test("captures per-source failures without throwing", async () => {
    const t = fakeTransport({
      onMgmt: fullRoutes({ "/v1/projects/ref/config/disk": () => textResponse("boom", 500) }),
      onMetrics: okMetrics,
    });
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false });
    expect(a.disk).toBeNull();
    expect(a.errors.map((e) => e.source)).toContain("disk");
    expect(a.meta.name).toBe("example-project"); // still produced
  });

  test("marks metrics unavailable when the endpoint 404s", async () => {
    const t = fakeTransport({ onMgmt: fullRoutes() }); // no onMetrics -> 404
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false });
    expect(a.metrics.available).toBe(false);
    expect(a.metrics.samples).toHaveLength(0);
  });

  test("defaults sqlSource to read-only (PAT runner)", async () => {
    const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false });
    expect(a.meta.sqlSource).toBe("read-only");
  });

  test("an injected SqlRunner runs the query set and sets sqlSource", async () => {
    const seen: string[] = [];
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        seen.push(q);
        return [];
      },
    };
    const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(a.meta.sqlSource).toBe("superuser");
    // the diagnostic queries went through the injected runner, not the API
    expect(seen.some((q) => q.includes("pg_stat_statements"))).toBe(true);
    // and the read-only SQL endpoint was NOT hit
    expect(t.calls.mgmt.some((p) => p.includes("query/read-only"))).toBe(false);
  });

  test("a mixed-case pg_stat_statements schema reaches the pgss planes quoted", async () => {
    const seen: string[] = [];
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        seen.push(q);
        return q === QUERIES.pgssSchema ? [{ schema: "Stats" }] : [];
      },
    };
    const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
    await collect("ref", t, "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    // every plane that reads the extension's views went out schema-qualified AND quoted
    const pgss = seen.filter((q) => /\.pg_stat_statements/.test(q));
    expect(pgss.length).toBeGreaterThan(0);
    for (const q of pgss) expect(q).toContain('"Stats".pg_stat_statements');
  });

  test("a recovering backend (EAUTHQUERY) short-circuits to ONE note, not a warn per plane", async () => {
    const seen: string[] = [];
    const runner = {
      source: "superuser" as const,
      // Every connection - including the `select 1` preflight - fails the way
      // Supavisor reports an offline tenant backend mid-recovery.
      run: async (q: string) => {
        seen.push(q);
        throw new Error(
          "(EAUTHQUERY) authentication query failed: connection to database not available",
        );
      },
    };
    const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    // Only the preflight probe ran; the ~40 diagnostic planes were skipped.
    expect(seen).toEqual(["select 1"]);
    // Exactly ONE database note, and no per-plane sql:* failure notes.
    const dbNotes = a.errors.filter((e) => e.source === "database");
    expect(dbNotes.length).toBe(1);
    expect(dbNotes[0]?.message).toMatch(/not accepting connections/i);
    expect(a.errors.some((e) => e.source.startsWith("sql:"))).toBe(false);
    // splinter advisors were skipped too (no runMulti call fan-out on a dead DB).
    expect(a.errors.some((e) => e.source === "advisors:splinter")).toBe(false);
  });

  test("a non-recovery SQL error is NOT masked - planes still surface it individually", async () => {
    const runner = {
      source: "superuser" as const,
      run: async () => {
        // e.g. bad password - a real misconfiguration the user must see per-plane.
        throw new Error('password authentication failed for user "supabase_admin"');
      },
    };
    const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    // The preflight did NOT short-circuit; the planes ran and failed loudly.
    expect(a.errors.some((e) => e.source.startsWith("sql:"))).toBe(true);
    // No spurious "not accepting connections" database note.
    expect(a.errors.some((e) => e.source === "database")).toBe(false);
  });

  test("a missing optional relation is NOT a collection note (debug 'plane absent', not warn)", async () => {
    const lines: string[] = [];
    const logger = makeLogger({ level: "debug", json: true, sink: (l) => lines.push(l) });
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (q.includes("storage.buckets"))
          throw new Error('relation "storage.buckets" does not exist');
        return [];
      },
    };
    const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
    const a = await collect("ref", t, "0.0.0-test", {
      syncCheck: false,
      sqlRunner: runner,
      logger,
    });
    // An absent OPTIONAL relation is not a failure, so it does NOT become a
    // collection note (which would read like something went wrong)...
    expect(a.errors.some((e) => e.source === "sql:bucketList")).toBe(false);
    // ...it is only a debug "plane absent", never a warn "plane failed".
    const notes = lines.map((l) => JSON.parse(l)).filter((o) => o.source === "sql:bucketList");
    expect(notes.find((o) => o.msg === "plane failed")).toBeUndefined();
    expect(notes.find((o) => o.msg === "plane absent")?.level).toBe("debug");
  });

  test("an expired/missing Grafana session is a soft 'trends skipped', NOT a warn 'plane failed'", async () => {
    const realFetch = globalThis.fetch;
    // A datasource behind SSO 302-redirects an unauthenticated range query to
    // the IdP; fetchTrends surfaces it as "session cookie/token is missing or
    // expired". This must degrade like the region-has-no-Grafana skip.
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://accounts.google.com/o/oauth2/v2/auth" },
      })) as unknown as typeof fetch;
    try {
      const lines: string[] = [];
      const logger = makeLogger({ level: "debug", json: true, sink: (l) => lines.push(l) });
      const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
      const a = await collect("ref", t, "0.0.0-test", {
        syncCheck: false,
        logger,
        prometheusUrl: "https://grafana.example/api/datasources/proxy/uid/x",
        prometheusCookie: "grafana_session=stale",
      });
      // The run still completes with empty trends, not a thrown error.
      expect(a.trends).toEqual([]);
      // Recorded as a collection note worded as a skip (so the report shows it)...
      const note = a.errors.find((e) => e.source === "trends");
      expect(note?.message).toContain("trends skipped");
      // ...but logged at INFO "trends skipped", never WARN "plane failed".
      const events = lines.map((l) => JSON.parse(l)).filter((o) => o.source === "trends");
      expect(events.find((o) => o.msg === "plane failed")).toBeUndefined();
      expect(events.find((o) => o.msg === "trends skipped")?.level).toBe("info");
      // The contention-episode scan (fetchIncidentSeries) shares this exact
      // Grafana auth path and throws the identical message - it must degrade
      // the same way, not read as a WARN "plane failed" for the same stale cookie.
      const contentionNote = a.errors.find((e) => e.source === "contention");
      expect(contentionNote?.message).toContain("contention scan skipped");
      const contentionEvents = lines
        .map((l) => JSON.parse(l))
        .filter((o) => o.source === "contention");
      expect(contentionEvents.find((o) => o.msg === "plane failed")).toBeUndefined();
      expect(contentionEvents.find((o) => o.msg === "contention scan skipped")?.level).toBe("info");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("one bad Grafana panel is isolated, logged, and recorded - the rest of trends still collects", async () => {
    // Measured on a live report: a single panel querying a metric family the
    // datasource doesn't have aborted the WHOLE trends fetch. It must instead
    // be logged (visible in the CLI, not silently dropped) and recorded as a
    // collection note, while every other panel's data still comes through.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/api/v1/query?"))
        return new Response(JSON.stringify({ status: "success", data: { result: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      if (u.includes("pg_database_size_bytes"))
        return new Response(
          JSON.stringify({ status: "error", errorType: "bad_data", error: "unknown metric" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      return new Response(
        JSON.stringify({ status: "success", data: { result: [{ values: [[1, "1"]] }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    try {
      const lines: string[] = [];
      const logger = makeLogger({ level: "debug", json: true, sink: (l) => lines.push(l) });
      const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
      const a = await collect("ref", t, "0.0.0-test", {
        syncCheck: false,
        logger,
        prometheusUrl: "http://prom.example",
      });
      // Every other panel still made it through.
      expect(a.trends.length).toBeGreaterThan(0);
      expect(a.trends.some((s) => s.title === "Database size")).toBe(false);
      // Logged (CLI-visible), not silent.
      const events = lines.map((l) => JSON.parse(l)).filter((o) => o.msg === "trend panel failed");
      expect(events).toHaveLength(1);
      expect(events[0]?.level).toBe("warn");
      expect(events[0]?.panel).toBe("Database size");
      // Recorded as a collection note so the report can name it too.
      const note = a.errors.find(
        (e) => e.source === "trends" && e.message.includes("Database size"),
      );
      expect(note?.message).toMatch(/query error.*unknown metric/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("cronJobs is gated on the pg_cron extension - never fired (nor noted) when absent", async () => {
    let cronQueried = false;
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (q.includes("cron.job")) {
          cronQueried = true;
          throw new Error('relation "cron.job" does not exist');
        }
        return []; // extensions query returns [] -> pg_cron not installed
      },
    };
    const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(cronQueried).toBe(false); // detected via the inventory, not fire-and-catch
    expect(a.errors.some((e) => e.source === "sql:cronJobs")).toBe(false);
    expect(a.sql.cronJobs).toEqual([]);
  });

  test("threads --interval through to the analytics endpoints", async () => {
    const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
    await collect("ref", t, "0.0.0-test", { syncCheck: false, interval: "3day" });
    const apiCall = t.calls.mgmt.find((p) => p.includes("usage.api-counts"));
    expect(apiCall).toContain("interval=3day");
  });

  test("defaults the analytics interval to 1day", async () => {
    const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
    await collect("ref", t, "0.0.0-test", { syncCheck: false });
    const apiCall = t.calls.mgmt.find((p) => p.includes("usage.api-counts"));
    expect(apiCall).toContain("interval=1day");
  });

  test("throws when the required project endpoint fails", async () => {
    const t = fakeTransport({
      onMgmt: fullRoutes({ "/v1/projects/ref": () => textResponse("nope", 403) }),
    });
    await expect(collect("ref", t, "0.0.0-test", { syncCheck: false })).rejects.toThrow(
      /cannot read project/,
    );
  });

  describe("no-PAT mode (transport === null)", () => {
    const perfLint = {
      name: "unindexed_foreign_keys",
      title: "Unindexed FK",
      level: "INFO",
      categories: ["PERFORMANCE"],
    };
    const secLint = {
      name: "rls_disabled_in_public",
      title: "RLS disabled",
      level: "ERROR",
      categories: ["SECURITY"],
    };
    const superuserRunner = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (q.includes("cache_hit_pct")) return [{ cache_hit_pct: "99.00" }];
        if (q.includes("pg_database_size")) return [{ db_size: "10 MB" }];
        if (q.includes("from storage.buckets"))
          return [{ id: "avatars", name: "avatars", public: true }];
        if (q.includes("from pg_stat_archiver"))
          return [{ archive_mode: "on", archived_count: 42, failed_count: 0 }];
        if (q.includes("from pg_settings"))
          return [
            { name: "max_connections", setting: "100", unit: null },
            { name: "work_mem", setting: "2048", unit: "kB" },
          ];
        return [];
      },
      // splinter: leading setup statements -> [], the lint SELECT is largest
      runMulti: async () => [[], [perfLint, secLint]] as never,
    };

    test("runs on a superuser runner alone: SQL + splinter advisors, no Management planes", async () => {
      const a = await collect("myref", null, "0.0.0-test", {
        syncCheck: false,
        sqlRunner: superuserRunner,
      });
      // meta derived without the Management API
      expect(a.meta.managementApi).toBe(false);
      expect(a.meta.name).toBe("myref");
      expect(a.meta.sqlSource).toBe("superuser");
      // Management-only planes absent (not errored per-plane; one summary note)
      expect(a.disk).toBeNull();
      expect(a.pooler).toBeNull();
      expect(a.metrics.available).toBe(false);
      expect(a.errors.map((e) => e.source)).toContain("management");
      expect(a.errors.some((e) => e.source === "disk")).toBe(false);
      // splinter fills BOTH advisor planes
      expect(a.advisors.performance.map((l) => l.name)).toEqual(["unindexed_foreign_keys"]);
      expect(a.advisors.security.map((l) => l.name)).toEqual(["rls_disabled_in_public"]);
      // SQL diagnostics still ran through the superuser runner
      expect(a.sql.dbSize).toBe("10 MB");
      expect(a.sql.cacheHitPct).toBe(99);
      // Tier-1 SQL fill-ins: buckets from storage.buckets, pgConfig from
      // pg_settings - planes the Management API only proxies, reachable over
      // the superuser connstring.
      expect(a.buckets).toEqual([{ id: "avatars", name: "avatars", public: true }]);
      expect(a.pgConfig).toEqual({ max_connections: "100", work_mem: "2048" });
      // WAL-archiving proxy row flows through to analysis.sql (PITR inference).
      expect(a.sql.walArchiving).toEqual([
        { archive_mode: "on", archived_count: 42, failed_count: 0 },
      ]);
    });

    test("throws when neither a PAT transport nor a SQL runner is available", async () => {
      await expect(collect("myref", null, "0.0.0-test", { syncCheck: false })).rejects.toThrow(
        /no PAT.*no superuser SQL runner|nothing to collect/,
      );
    });
  });
});

describe("amcheck integrity gating (opt-in, superuser + extension only)", () => {
  // A superuser runner that: reports amcheck installed/absent via the extensions
  // query, lists one btree target, and THROWS on bt_index_check for a corrupt
  // index (amcheck raises rather than returning rows).
  function amcheckRunner(opts: {
    installed: boolean;
    corruptOids?: string[];
    timeoutOids?: string[];
    withMulti?: boolean;
  }) {
    const base = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (/from pg_extension\b/.test(q))
          return opts.installed ? [{ name: "amcheck", installed: "1.3", latest: "1.3" }] : [];
        if (q.includes("amname = 'btree'")) return [{ oid: "16385", index: "public.idx_a" }];
        if (q.includes("bt_index_check")) {
          const oid = q.match(/bt_index_check\((\d+)/)?.[1];
          if (opts.corruptOids?.includes(oid ?? "")) throw new Error("index tuple out of order");
          return [];
        }
        if (q.includes("verify_heapam")) return [{ table: "public.t", blkno: 3, msg: "bad tuple" }];
        return [];
      },
    };
    if (!opts.withMulti) return base;
    return {
      ...base,
      runMulti: async (q: string) => {
        if (q.includes("bt_index_check")) {
          const oid = q.match(/bt_index_check\((\d+)/)?.[1];
          if (opts.timeoutOids?.includes(oid ?? ""))
            throw new Error("canceling statement due to statement timeout");
          if (opts.corruptOids?.includes(oid ?? "")) throw new Error("index tuple out of order");
          return [[], []];
        }
        return [[]];
      },
    };
  }
  const t = () => fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });

  test("not requested -> amcheck never runs (no note, empty results)", async () => {
    const a = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      sqlRunner: amcheckRunner({ installed: true }),
    });
    expect(a.errors.some((e) => e.source === "amcheck")).toBe(false);
    expect(a.sql.amcheckIndex).toHaveLength(0);
  });

  test("requested but extension not installed -> clean note, no crash", async () => {
    const a = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      amcheck: true,
      sqlRunner: amcheckRunner({ installed: false }),
    });
    const note = a.errors.find((e) => e.source === "amcheck");
    expect(note?.message).toContain("supabase_admin");
    expect(a.sql.amcheckIndex).toHaveLength(0);
  });

  test("requested + installed + clean index -> runs, no corruption findings", async () => {
    const a = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      amcheck: true,
      sqlRunner: amcheckRunner({ installed: true }),
    });
    expect(a.errors.some((e) => e.source === "amcheck")).toBe(false);
    expect(a.sql.amcheckIndex).toHaveLength(0);
  });

  test("requested + installed + corrupt index -> corruption hit captured", async () => {
    const a = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      amcheck: true,
      sqlRunner: amcheckRunner({ installed: true, corruptOids: ["16385"] }),
    });
    expect(a.sql.amcheckIndex).toHaveLength(1);
    expect(String(a.sql.amcheckIndex[0]?.index)).toBe("public.idx_a");
    expect(String(a.sql.amcheckIndex[0]?.message)).toContain("out of order");
  });

  test("a per-index timeout is recorded as a SKIP note, not a corruption hit", async () => {
    const a = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      amcheck: true,
      sqlRunner: amcheckRunner({ installed: true, timeoutOids: ["16385"], withMulti: true }),
    });
    expect(a.sql.amcheckIndex).toHaveLength(0); // a timeout is NOT corruption
    const note = a.errors.find((e) => e.source === "amcheck");
    expect(note?.message).toContain("exceeded");
    expect(note?.message).toContain("NOT a corruption");
  });

  test("corruption via the runMulti path is still captured", async () => {
    const a = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      amcheck: true,
      sqlRunner: amcheckRunner({ installed: true, corruptOids: ["16385"], withMulti: true }),
    });
    expect(a.sql.amcheckIndex).toHaveLength(1);
    expect(String(a.sql.amcheckIndex[0]?.message)).toContain("out of order");
  });

  test("heap check only runs under --amcheck=heap", async () => {
    const idxOnly = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      amcheck: true,
      sqlRunner: amcheckRunner({ installed: true }),
    });
    expect(idxOnly.sql.amcheckHeap).toHaveLength(0);
    const withHeap = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      amcheck: "heap",
      sqlRunner: amcheckRunner({ installed: true }),
    });
    expect(withHeap.sql.amcheckHeap.length).toBeGreaterThan(0);
  });

  test("read-only tier ignores --amcheck entirely (superuser-only)", async () => {
    const readonly = {
      source: "read-only" as const,
      run: async (q: string) =>
        /from pg_extension\b/.test(q) ? [{ name: "amcheck", installed: "1.3" }] : [],
    };
    const a = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      amcheck: true,
      sqlRunner: readonly,
    });
    expect(a.errors.some((e) => e.source === "amcheck")).toBe(false);
    expect(a.sql.amcheckIndex).toHaveLength(0);
  });
});

describe("logDirProbe (superuser log-directory three-fact probe)", () => {
  const t = () => fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });

  test("read-only (PAT) tier never attempts the probe", async () => {
    const readonly = { source: "read-only" as const, run: async () => [] };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: readonly });
    expect(a.meta.logProbe).toBeNull();
  });

  test("superuser + readable -> records span + node", async () => {
    const runner = {
      source: "superuser" as const,
      run: async (q: string) =>
        /pg_ls_logdir\(\)/.test(q)
          ? [
              {
                node_addr: "10.0.0.7",
                name: "pg-2.log",
                size: 4096,
                modification: "2026-07-15T18:00:00Z",
              },
              {
                node_addr: "10.0.0.7",
                name: "pg-1.log",
                size: 8192,
                modification: "2026-07-15T17:00:00Z",
              },
            ]
          : [],
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(a.meta.logProbe?.readable).toBe(true);
    expect(a.meta.logProbe?.nodeAddr).toBe("10.0.0.7");
    expect(a.meta.logProbe?.newestFile).toBe("pg-2.log");
    expect(a.meta.logProbe?.spanHours).toBeCloseTo(1, 1);
    expect(a.meta.logProbe?.files).toBe(2);
  });

  test("readable logs -> lockWave parsed, relids resolved, NO raw query text stored", async () => {
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (/pg_ls_logdir\(\)/.test(q))
          return [
            {
              node_addr: "10.0.0.7",
              name: "postgresql.csv",
              size: 5000,
              modification: "2026-07-15T18:15:00Z",
            },
          ];
        if (/pg_read_file/.test(q))
          return [
            {
              chunk: `2026-07-15 18:15:46.123 UTC,,,1,,,,,,LOG,00000,"process 1 still waiting for ShareLock on relation 12345 of database 5 after 90000.000 ms",,,,"UPDATE accounts SET token='sk_live_SECRET' WHERE ssn='123-45-6789'"`,
            },
          ];
        if (/from pg_class where oid = any/.test(q))
          return [{ relid: 12345, name: "public.orders" }];
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(a.sql.lockWave).not.toBeNull();
    expect(a.sql.lockWave?.buckets[0]?.waiting).toBe(1);
    expect(a.sql.lockWave?.topRelations[0]?.name).toBe("public.orders");
    // PRIVACY: no query text / secret / PII from the raw log line may survive.
    const blob = JSON.stringify(a.sql.lockWave);
    expect(blob).not.toContain("sk_live_SECRET");
    expect(blob).not.toContain("123-45-6789");
    expect(blob).not.toContain("UPDATE accounts");
  });

  test("lockWave events carry resolved relation names and the waiter's application_name, still no query text", async () => {
    const f = Array(26).fill("");
    f[0] = "2026-10-09 00:22:10.100 UTC";
    f[1] = "postgres";
    f[3] = "123";
    f[11] = "LOG";
    f[12] = "00000";
    f[13] =
      '"process 123 still waiting for AccessShareLock on relation 12345 of database 5 after 1000.058 ms"';
    f[14] = '"Process holding the lock: 456. Wait queue: 123."';
    f[19] = `"SELECT token FROM accounts WHERE ssn='123-45-6789'"`;
    f[22] = "pg-analyser";
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (/pg_ls_logdir\(\)/.test(q))
          return [
            {
              node_addr: "10.0.0.7",
              name: "postgresql.csv",
              size: 5000,
              modification: "2026-10-09T00:30:00Z",
            },
          ];
        if (/pg_read_file/.test(q)) return [{ chunk: f.join(",") }];
        if (/from pg_class where oid = any/.test(q))
          return [{ relid: 12345, name: "public.orders" }];
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    const e = a.sql.lockWave?.buckets[0]?.events?.[0];
    expect(e?.relation).toBe("public.orders");
    expect(e?.appName).toBe("pg-analyser");
    expect(e?.holders).toEqual([456]);
    const blob = JSON.stringify(a.sql.lockWave);
    expect(blob).not.toContain("123-45-6789");
    expect(blob).not.toContain("SELECT token");
  });

  test("data-corruption lines in the filtered log read become corruptionLog, with schema.table names and no query text (work-pg-analyser#55)", async () => {
    const lines = [
      "2026-12-03 05:48:01.321 UTC [53] XX001 postgres@postgres ERROR:  uncommitted xmin 743 needs to be frozen",
      '2026-12-03 05:48:01.321 UTC [53] XX001 postgres@postgres CONTEXT:  while scanning block 0 of relation "public.t6"',
      "2026-12-03 05:49:22.380 UTC [40] XX001 postgres@postgres ERROR:  invalid page in block 0 of relation base/5/16393",
      "2026-12-03 05:49:22.380 UTC [40] XX001 postgres@postgres STATEMENT:  select * from accounts where ssn='123-45-6789'",
    ].join("\n");
    const seen: string[] = [];
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        seen.push(q);
        if (/pg_ls_logdir\(\)/.test(q))
          return [
            {
              node_addr: "10.0.0.7",
              name: "postgresql.log",
              size: 5000,
              modification: "2026-12-03T06:00:00Z",
            },
          ];
        if (/pg_read_file/.test(q)) return [{ chunk: lines }];
        if (/relfilenode = any/.test(q))
          return [{ k: "f", id: "16393", db: "5", name: "public.t1" }];
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    const log = a.sql.corruptionLog;
    expect(log?.coverage.method).toBe("grep");
    expect(log?.total).toBe(2);
    expect(log?.families.map((f) => f.id).sort()).toEqual(["invalid_page", "uncommitted_xmin"]);
    expect(log?.relations.map((r) => r.name).sort()).toEqual([
      "public.t1 (base/5/16393)",
      "public.t6",
    ]);
    expect(JSON.stringify(a.sql.corruptionLog)).not.toContain("123-45-6789");
    // the filtered read carries the new patterns, so these lines reach the parser at all
    expect(
      seen.some((q) => q.includes("needs to be frozen") && q.includes("regexp_split_to_table")),
    ).toBe(true);
  });

  test("a log scan that finds no corruption line records a zero with its coverage; a failed name lookup keeps the raw path and leaves a note", async () => {
    const mk = (chunk: string, failNames: boolean) => ({
      source: "superuser" as const,
      run: async (q: string) => {
        if (/pg_ls_logdir\(\)/.test(q))
          return [
            {
              node_addr: "10.0.0.7",
              name: "postgresql.log",
              size: 5000,
              modification: "2026-12-03T06:00:00Z",
            },
          ];
        if (/pg_read_file/.test(q)) return [{ chunk }];
        if (/relfilenode = any/.test(q) && failNames) throw new Error("boom");
        return [];
      },
    });
    const clean = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      sqlRunner: mk(
        "2026-12-03 05:00:00.000 UTC [7] LOG:  checkpoint complete: wrote 10 buffers",
        false,
      ),
    });
    expect(clean.sql.corruptionLog?.total).toBe(0);
    expect(clean.sql.corruptionLog?.coverage.method).toBe("grep");

    const broken = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      sqlRunner: mk(
        "2026-12-03 05:49:22.380 UTC [40] ERROR:  invalid page in block 0 of relation base/5/16393",
        true,
      ),
    });
    expect(broken.sql.corruptionLog?.relations).toEqual([{ name: "base/5/16393", count: 1 }]);
    expect(broken.errors.some((e) => e.source === "corruptionNames")).toBe(true);
  });

  test("a failing server-log tail read leaves a collection note, not a silent null", async () => {
    // Measured: a run took ~9x longer than usual and lockWave came back null
    // with no note - the failure only reached a debug log line.
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (/pg_ls_logdir\(\)/.test(q))
          return [
            {
              node_addr: "10.0.0.7",
              name: "postgresql.csv",
              size: 5000,
              modification: "2026-10-09T00:30:00Z",
            },
          ];
        if (/^select pg_read_file/.test(q))
          throw new Error("canceling statement due to statement timeout");
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(a.sql.lockWave).toBeNull();
    const note = a.errors.find((e) => e.source === "lockWave");
    expect(note?.message).toContain("statement timeout");
  });

  test("superuser + permission denied -> readable=false + one note, no throw", async () => {
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (/pg_ls_logdir\(\)/.test(q))
          throw new Error("permission denied for function pg_ls_logdir");
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(a.meta.logProbe?.readable).toBe(false);
    expect(
      a.errors.some((e) => e.source === "logDirProbe" && /not readable/i.test(e.message)),
    ).toBe(true);
  });
});

describe("sqlPrivileges (non-superuser --db-url, e.g. the postgres role)", () => {
  const t = () => fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
  const logRows = [
    {
      node_addr: "10.0.0.7",
      name: "postgresql.csv",
      size: 5000,
      modification: "2026-07-15T18:15:00Z",
    },
  ];

  test("denied pg_hba_file_rules + pg_read_file -> neither is attempted, ONE note names the role", async () => {
    const seen: string[] = [];
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        seen.push(q);
        if (q === QUERIES.rolePrivileges)
          return [{ role: "postgres", superuser: false, hba_rules: false, read_file: false }];
        if (/pg_ls_logdir\(\)/.test(q)) return logRows;
        if (/pg_read_file|pg_hba_file_rules/.test(q))
          throw new Error("permission denied for function");
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(seen.some((q) => q === QUERIES.hbaRules)).toBe(false);
    expect(seen.some((q) => q !== QUERIES.rolePrivileges && /pg_read_file\(/.test(q))).toBe(false);
    const notes = a.errors.filter((e) => e.source === "sqlPrivileges");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.message).toContain("postgres");
    expect(a.errors.some((e) => e.source === "hbaRules" || e.source === "sql:hbaRules")).toBe(
      false,
    );
    expect(a.errors.some((e) => e.source === "lockWave")).toBe(false);
    // the listing itself still works for this role, so the probe facts stay
    expect(a.meta.logProbe?.readable).toBe(true);
  });

  test("granted -> both planes run as before, no privileges note", async () => {
    const seen: string[] = [];
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        seen.push(q);
        if (q === QUERIES.rolePrivileges)
          return [{ role: "supabase_admin", superuser: true, hba_rules: true, read_file: true }];
        if (/pg_ls_logdir\(\)/.test(q)) return logRows;
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(seen.some((q) => q === QUERIES.hbaRules)).toBe(true);
    expect(seen.some((q) => q !== QUERIES.rolePrivileges && /pg_read_file\(/.test(q))).toBe(true);
    expect(a.errors.some((e) => e.source === "sqlPrivileges")).toBe(false);
  });

  test("probe fails or returns nothing -> fall back to attempting both (old behaviour)", async () => {
    const seen: string[] = [];
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        seen.push(q);
        if (q === QUERIES.rolePrivileges) throw new Error("boom");
        return [];
      },
    };
    await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(seen.some((q) => q === QUERIES.hbaRules)).toBe(true);
  });

  test("read-only (PAT) tier never runs the probe", async () => {
    const seen: string[] = [];
    const readonly = {
      source: "read-only" as const,
      run: async (q: string) => {
        seen.push(q);
        return [];
      },
    };
    await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: readonly });
    // The probe is the query under test; other planes may call has_function_privilege
    // themselves (QUERIES.rpcSerializationFns does, for the EXECUTE grants).
    expect(seen.some((q) => q === QUERIES.rolePrivileges)).toBe(false);
  });

  // work-pg-analyser#56: pg_file_settings is superuser-only by default; a
  // pg_monitor role has SELECT on the view but not EXECUTE on the function.
  test("denied pg_file_settings -> fileSettings not attempted, configState still read, ONE note", async () => {
    const seen: string[] = [];
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        seen.push(q);
        if (q === QUERIES.rolePrivileges)
          return [
            {
              role: "monitor",
              superuser: false,
              hba_rules: true,
              read_file: true,
              file_settings: false,
            },
          ];
        if (q === QUERIES.configState)
          return [
            {
              name: "work_mem",
              setting: "4096",
              unit: "kB",
              source: "default",
              boot_val: "4096",
              pending_restart: false,
              context: "user",
            },
          ];
        if (/pg_file_settings/.test(q)) throw new Error("permission denied for function");
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(seen.some((q) => q === QUERIES.fileSettings)).toBe(false);
    expect(seen.some((q) => q === QUERIES.configState)).toBe(true);
    expect(a.sql.fileSettings).toEqual([]);
    expect(a.sql.configState).toHaveLength(1);
    const notes = a.errors.filter((e) => e.source === "sqlPrivileges");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.message).toContain("pg_file_settings");
    expect(a.errors.some((e) => e.source === "sql:fileSettings")).toBe(false);
  });

  test("granted pg_file_settings -> fileSettings is read into the analysis, no privileges note", async () => {
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (q === QUERIES.rolePrivileges)
          return [
            {
              role: "supabase_admin",
              superuser: true,
              hba_rules: true,
              read_file: true,
              file_settings: true,
            },
          ];
        if (q === QUERIES.fileSettings)
          return [
            {
              seqno: 13,
              file: "sized.conf",
              line: 13,
              name: null,
              setting: null,
              applied: false,
              error: "syntax error",
            },
          ];
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(a.sql.fileSettings).toHaveLength(1);
    expect(a.errors.some((e) => e.source === "sqlPrivileges")).toBe(false);
  });

  test("read-only (PAT) tier reads configState but never fileSettings", async () => {
    const seen: string[] = [];
    const readonly = {
      source: "read-only" as const,
      run: async (q: string) => {
        seen.push(q);
        return [];
      },
    };
    await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: readonly });
    expect(seen.some((q) => q === QUERIES.configState)).toBe(true);
    expect(seen.some((q) => q === QUERIES.fileSettings)).toBe(false);
  });

  // work-pg-analyser#57: the size gap runs on both tiers, the file scan only
  // for a role that can execute pg_ls_dir and pg_stat_file.
  test("no pg_ls_dir privilege -> the file scan is skipped with a note, the size gap still runs", async () => {
    const seen: string[] = [];
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        seen.push(q);
        if (q === QUERIES.rolePrivileges)
          return [
            { role: "postgres", superuser: false, hba_rules: true, read_file: true, ls_dir: false },
          ];
        if (q === QUERIES.sizeGap)
          return [
            { db_bytes: 100, relation_bytes: 90, relations: 3, other_tablespace_relations: 0 },
          ];
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(seen.some((q) => q === QUERIES.orphanFiles)).toBe(false);
    expect(a.sql.orphanFiles).toEqual([]);
    expect(a.sql.sizeGap[0]?.db_bytes).toBe(100);
    const notes = a.errors.filter((e) => e.source === "sqlPrivileges");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.message).toContain("pg_ls_dir");
    expect(notes[0]?.message).not.toContain("pg_hba_file_rules");
  });

  test("superuser with pg_ls_dir -> the file scan runs and is stored", async () => {
    const seen: string[] = [];
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        seen.push(q);
        if (q === QUERIES.rolePrivileges)
          return [
            {
              role: "supabase_admin",
              superuser: true,
              hba_rules: true,
              read_file: true,
              ls_dir: true,
            },
          ];
        if (q === QUERIES.orphanFiles) return [{ dir_files: 12, orphan_files: 0 }];
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(seen.some((q) => q === QUERIES.orphanFiles)).toBe(true);
    expect(a.sql.orphanFiles[0]?.dir_files).toBe(12);
    expect(a.errors.some((e) => e.source === "sqlPrivileges")).toBe(false);
  });

  test("read-only (PAT) tier runs the size gap but never the file scan", async () => {
    const seen: string[] = [];
    const readonly = {
      source: "read-only" as const,
      run: async (q: string) => {
        seen.push(q);
        return [];
      },
    };
    await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: readonly });
    expect(seen.some((q) => q === QUERIES.sizeGap)).toBe(true);
    expect(seen.some((q) => q === QUERIES.orphanFiles)).toBe(false);
  });
});

describe("fetchDataApiUsage", () => {
  test("retries a failed window once, then merges paths across windows", async () => {
    const { fetchDataApiUsage } = await import("../src/dataapi.ts");
    let calls = 0;
    const m = {
      logsQuery: async () => {
        calls++;
        if (calls === 1) throw new Error("544 Request timed out");
        return [
          {
            path: "/rest/v1/a",
            requests: 2,
            ok: 1,
            denied: 1,
            missing: 0,
            last_seen: `2026-12-0${calls}`,
          },
        ];
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: structural fake of Management
    const u = await fetchDataApiUsage(m as any, "ref", 2, new Date(), 0);
    expect(calls).toBe(3);
    expect(u).toEqual([
      { path: "/rest/v1/a", requests: 4, ok: 2, denied: 2, missing: 0, lastSeen: "2026-12-03" },
    ]);
  });
  test("a window failing twice fails the plane (no partial history)", async () => {
    const { fetchDataApiUsage } = await import("../src/dataapi.ts");
    const m = {
      logsQuery: async () => {
        throw new Error("down");
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: structural fake of Management
    await expect(fetchDataApiUsage(m as any, "ref", 2, new Date(), 0)).rejects.toThrow("down");
  });
});

describe("serverMajor fallback (2026-12-01)", () => {
  test("a failed pgSettings plane probes server_version_num; a PG17 server gets the PG17 checkpointer query", async () => {
    const queries: string[] = [];
    const base = fullRoutes();
    const routes = (path: string, init?: RequestInit) => {
      const clean = path.split("?")[0] ?? "";
      if (clean.endsWith("/database/query/read-only")) {
        const q = String(JSON.parse((init?.body as string) ?? "{}").query ?? "");
        queries.push(q);
        if (q.includes("from pg_settings"))
          return textResponse("53300 remaining connection slots", 400);
        if (q.includes("server_version_num")) return jsonResponse([{ v: 170006 }]);
      }
      return base(path, init);
    };
    const t = fakeTransport({ onMgmt: routes, onMetrics: okMetrics });
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false });
    expect(queries.some((q) => q.includes("server_version_num"))).toBe(true);
    expect(queries.some((q) => q.includes("pg_stat_checkpointer"))).toBe(true);
    expect(queries.some((q) => q.includes("checkpoints_timed"))).toBe(false);
    expect(a.errors.some((e) => e.source === "sql:checkpointer")).toBe(false);
  });
});

describe("collation version drift planes (work-pg-analyser#52)", () => {
  const t = () => fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
  const dbRows = (recorded: string) => [
    {
      database: "postgres",
      is_current: true,
      provider: "c",
      locale: "en_US.utf8",
      recorded,
      actual: "2.36",
      in_recovery: false,
    },
    {
      database: "template0",
      is_current: false,
      provider: "c",
      locale: "en_US.utf8",
      recorded: null,
      actual: "2.36",
      in_recovery: false,
    },
  ];
  const indexRows = [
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
  const runnerFor = (major: string, recorded: string, seen: string[]) => ({
    source: "superuser" as const,
    run: async (q: string) => {
      seen.push(q);
      if (q === QUERIES.pgSettings) return [{ name: "server_version", setting: major }];
      if (q === QUERIES.collationDatabases) return dbRows(recorded);
      if (q === QUERIES.collationDefaultIndexes) return indexRows;
      return [];
    },
  });

  test("PG14 has no database-level version: neither collation plane is attempted", async () => {
    const seen: string[] = [];
    const a = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      sqlRunner: runnerFor("14.25", "2.31", seen),
    });
    expect(seen).not.toContain(QUERIES.collationDatabases);
    expect(seen).not.toContain(QUERIES.collationObjects);
    expect(seen).not.toContain(QUERIES.collationDefaultIndexes);
    expect(a.sql.collationDb).toEqual([]);
    expect(a.errors.some((e) => e.source.includes("collation"))).toBe(false);
  });

  test("PG17 with matching versions reads the two cheap planes and skips the index plane", async () => {
    const seen: string[] = [];
    const a = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      sqlRunner: runnerFor("17.6", "2.36", seen),
    });
    expect(seen).toContain(QUERIES.collationDatabases);
    expect(seen).toContain(QUERIES.collationObjects);
    expect(seen).not.toContain(QUERIES.collationDefaultIndexes);
    expect(a.sql.collationDb).toHaveLength(2);
    expect(a.sql.collationDefaultIndexes).toEqual([]);
  });

  test("a mismatch on the connected database reads the default-collation indexes", async () => {
    const seen: string[] = [];
    const a = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      sqlRunner: runnerFor("17.6", "2.31", seen),
    });
    expect(seen).toContain(QUERIES.collationDefaultIndexes);
    expect(a.sql.collationDefaultIndexes).toHaveLength(1);
    const { deriveFindings } = await import("../src/findings.ts");
    const f = deriveFindings(a).find((x) => x.heuristicId === "collation_version_mismatch");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain('database "postgres"');
  });

  test("a failing collation plane becomes a collection note, not a throw", async () => {
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (q === QUERIES.pgSettings) return [{ name: "server_version", setting: "17.6" }];
        if (q === QUERIES.collationObjects) throw new Error("could not open collator for locale");
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(a.errors.some((e) => e.source === "sql:collationObjects")).toBe(true);
    expect(a.sql.collationObjects).toEqual([]);
  });

  const logRunner = (grep: string | null) => ({
    source: "superuser" as const,
    run: async (q: string) => {
      if (/pg_ls_logdir\(\)/.test(q))
        return [
          {
            node_addr: "10.0.0.7",
            name: "postgresql.log",
            size: 5000,
            modification: "2026-12-03T05:50:00Z",
          },
        ];
      if (/string_agg/.test(q)) return [{ chunk: grep }];
      if (/^select pg_read_file/.test(q))
        return [
          {
            chunk: [
              '2026-12-03 05:48:08.018 UTC [131] WARNING:  database "app" has a collation version mismatch',
              "2026-12-03 05:48:08.018 UTC [131] DETAIL:  The database was created using collation version 2.31, but the operating system provides version 2.36.",
              "2026-12-03 05:48:08.018 UTC [131] STATEMENT:  select secret_value from vault",
            ].join("\n"),
          },
        ];
      return [];
    },
  });

  test("the filtered log read supplies the collation counts, with no statement text", async () => {
    const a = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      sqlRunner: logRunner(
        [
          '2026-12-03 05:48:08.018 UTC [131] WARNING:  database "app" has a collation version mismatch',
          '2026-12-03 05:48:08.071 UTC [138] WARNING:  database "app" has a collation version mismatch',
          '2026-12-04 05:48:08.071 UTC [140] WARNING:  collation "en_US" has version mismatch',
        ].join("\n"),
      ),
    });
    expect(a.sql.collationLog?.coverage.method).toBe("grep");
    expect(a.sql.collationLog?.databaseWarnings).toBe(2);
    expect(a.sql.collationLog?.collationWarnings).toBe(1);
    expect(JSON.stringify(a.sql.collationLog)).not.toContain("secret_value");
  });

  test("a filtered read that found no warning records a zero count with its coverage", async () => {
    const a = await collect("ref", t(), "0.0.0-test", {
      syncCheck: false,
      sqlRunner: logRunner(null),
    });
    expect(a.sql.collationLog?.coverage.method).toBe("grep");
    expect(a.sql.collationLog?.databaseWarnings).toBe(0);
  });
});

describe("lock-table planes and the 53200 log scan (work-pg-analyser#54)", () => {
  const t = () => fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
  const capRow = {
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
  // Real stderr lines of a postgres:17 server whose single-transaction DROP SCHEMA ran out of lock-table slots.
  const logChunk = [
    '2026-12-03 05:48:02.538 UTC [103] HINT:  You might need to increase "max_locks_per_transaction".',
    '2026-12-03 05:48:09.598 UTC [110] HINT:  You might need to increase "max_locks_per_transaction".',
    '2026-12-03 05:50:57.901 UTC [178] HINT:  You might need to increase "max_pred_locks_per_transaction".',
  ].join("\n");
  const logRows = [
    {
      node_addr: "10.0.0.7",
      name: "postgresql.log",
      size: 5000,
      modification: "2026-12-03T06:00:00Z",
    },
  ];

  test("both SQL tiers run the three planes and the analysis carries their rows", async () => {
    for (const source of ["read-only", "superuser"] as const) {
      const seen: string[] = [];
      const runner = {
        source,
        run: async (q: string) => {
          seen.push(q);
          if (q === QUERIES.lockCapacity) return [capRow];
          if (q === QUERIES.lockRelations) return [{ scope: "app", relkind: "r", n: "12" }];
          if (q === QUERIES.predLocks)
            return [
              {
                siread_rows: "0",
                targets: "0",
                relation_locks: "0",
                page_locks: "0",
                tuple_locks: "0",
              },
            ];
          return [];
        },
      };
      const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
      expect(seen).toContain(QUERIES.lockCapacity);
      expect(seen).toContain(QUERIES.lockRelations);
      expect(seen).toContain(QUERIES.predLocks);
      expect(a.sql.lockCapacity[0]?.max_locks_per_transaction).toBe("64");
      expect(a.sql.lockRelations).toHaveLength(1);
      expect(a.sql.predLocks).toHaveLength(1);
    }
  });

  test("the server-side log filter's lines are counted per hint, with the scan coverage", async () => {
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (q === QUERIES.lockCapacity) return [capRow];
        if (/pg_ls_logdir\(\)/.test(q)) return logRows;
        if (q.includes("regexp_split_to_table")) return [{ chunk: logChunk }];
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(a.sql.lockTableLog?.total).toBe(3);
    expect(a.sql.lockTableLog?.locks).toBe(2);
    expect(a.sql.lockTableLog?.predLocks).toBe(1);
    expect(a.sql.lockTableLog?.coverage.method).toBe("grep");
    const f = deriveFindings(a).find((x) => x.heuristicId === "lock_table_exhausted");
    expect(f?.severity).toBe("high");
  });

  test("a scan that read the log and found none records a zero, not an absent plane", async () => {
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (/pg_ls_logdir\(\)/.test(q)) return logRows;
        if (q.includes("regexp_split_to_table")) return [{ chunk: null }];
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(a.sql.lockTableLog?.total).toBe(0);
    expect(a.sql.lockTableLog?.coverage.files).toBe(1);
    expect(deriveFindings(a).some((x) => x.heuristicId === "lock_table_exhausted")).toBe(false);
  });

  test("the read-only tier never reads the log: no lockTableLog", async () => {
    const runner = { source: "read-only" as const, run: async () => [] };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(a.sql.lockTableLog).toBeNull();
  });
});

describe("read replicas (work-pg-analyser#53)", () => {
  const primaryRows = (q: string) => {
    if (q === REPLICATION_STANDBYS_SQL)
      return [
        {
          application_name: "walreceiver",
          state: "streaming",
          sync_state: "async",
          slot_type: null,
          replay_lag_s: 90,
          behind_bytes: 0,
        },
        // a second walsender the role cannot read
        { application_name: "other", state: null },
      ];
    if (q === REPLICA_GUCS_SQL)
      return [
        {
          name: "max_locks_per_transaction",
          setting: "128",
          unit: null,
          source: "configuration file",
        },
      ];
    return [];
  };
  const replicaRunner = (q: string) => {
    if (q === REPLICA_RECOVERY_SQL) return [{ in_recovery: true }];
    if (q === REPLICA_PROBE_SQL)
      return [
        {
          in_recovery: true,
          server_version: "17.11",
          paused: true,
          receive_lsn: "0/970E830",
          replay_lsn: "0/970E7F8",
          replay_ts_age_s: 5,
          startup_wait: "IPC:RecoveryPause",
        },
      ];
    if (q === REPLICA_CONFLICTS_SQL) return [];
    if (q === REPLICA_GUCS_SQL)
      return [
        {
          name: "max_locks_per_transaction",
          setting: "64",
          unit: null,
          source: "default",
          boot_val: "64",
        },
      ];
    return [];
  };

  test("probes the replica, reads the primary's standby rows and GUCs, and derives the findings", async () => {
    const seen: string[] = [];
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        seen.push(q);
        return primaryRows(q);
      },
    };
    let closed = false;
    const replica = {
      label: "replica-1",
      host: "replica.example.test:5432",
      runner: {
        source: "superuser" as const,
        run: async (q: string) => replicaRunner(q),
        close: async () => {
          closed = true;
        },
      },
    };
    const prev = process.env.PG_ANALYSER_REPLICA_SAMPLE_MS;
    process.env.PG_ANALYSER_REPLICA_SAMPLE_MS = "500";
    try {
      const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
      const a = await collect("ref", t, "0.0.0-test", {
        syncCheck: false,
        sqlRunner: runner,
        replicas: [replica],
      });
      expect(a.replicas).toHaveLength(1);
      expect(a.replicas[0]?.label).toBe("replica-1");
      expect(a.replicas[0]?.paused).toBe(true);
      expect(a.replicas[0]?.samples).toHaveLength(2);
      expect(a.sql.replicationStandbys).toHaveLength(2);
      expect(a.sql.replicaGucs).toHaveLength(1);
      expect(closed).toBe(true);
      // a walsender whose details are NULL for this role is noted, not read as "no replica"
      expect(a.errors.find((e) => e.source === "sql:replicationStandbys")?.message).toContain(
        "pg_read_all_stats",
      );
      // no connstring anywhere in the analysis
      expect(JSON.stringify(a)).not.toContain("postgres://");
      const f = deriveFindings(a);
      expect(f.map((x) => x.heuristicId)).toEqual(
        expect.arrayContaining([
          "replica_hot_standby_params_low",
          "replica_replay_stalled",
          "replica_replay_lag",
        ]),
      );
      expect(f.find((x) => x.heuristicId === "replica_hot_standby_params_low")?.severity).toBe(
        "high",
      );
    } finally {
      if (prev === undefined) delete process.env.PG_ANALYSER_REPLICA_SAMPLE_MS;
      else process.env.PG_ANALYSER_REPLICA_SAMPLE_MS = prev;
    }
  });

  test("without replicas the primary GUCs are not read and replicas is empty; the standby plane still runs", async () => {
    const seen: string[] = [];
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        seen.push(q);
        return [];
      },
    };
    const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
    const a = await collect("ref", t, "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(a.replicas).toEqual([]);
    expect(seen).toContain(REPLICATION_STANDBYS_SQL);
    expect(seen).not.toContain(REPLICA_GUCS_SQL);
  });

  test("an unreachable replica is a collection note, never a failed run", async () => {
    const runner = { source: "superuser" as const, run: async () => [] };
    const replica = {
      label: "replica-1",
      host: null,
      runner: {
        source: "superuser" as const,
        run: async (): Promise<never> => {
          throw new Error("connect ECONNREFUSED");
        },
      },
    };
    const t = fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
    const a = await collect("ref", t, "0.0.0-test", {
      syncCheck: false,
      sqlRunner: runner,
      replicas: [replica],
    });
    expect(a.replicas[0]?.inRecovery).toBeNull();
    expect(a.errors.find((e) => e.source === "replica:replica-1")?.message).toContain(
      "ECONNREFUSED",
    );
  });
});

describe("FK parents with UPDATE totals (multixact_slru_misses candidates)", () => {
  const t = () => fakeTransport({ onMgmt: fullRoutes(), onMetrics: okMetrics });
  const parent = {
    schema: "app",
    table: "app.accounts",
    child_tables: 2,
    updates: 1_500_000,
    hot_updates: 0,
    live_rows: 5,
  };

  test("both SQL tiers run the plane and the analysis carries its rows", async () => {
    for (const source of ["read-only", "superuser"] as const) {
      const seen: string[] = [];
      const runner = {
        source,
        run: async (q: string) => {
          seen.push(q);
          return q === QUERIES.fkParentUpdates ? [parent] : [];
        },
      };
      const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
      expect(seen).toContain(QUERIES.fkParentUpdates);
      expect(a.sql.fkParentUpdates).toHaveLength(1);
      expect(a.sql.fkParentUpdates[0]?.table).toBe("app.accounts");
    }
  });

  test("a failing plane is one collection note and no rows, not a failed run", async () => {
    const runner = {
      source: "superuser" as const,
      run: async (q: string) => {
        if (q === QUERIES.fkParentUpdates) throw new Error("boom");
        return [];
      },
    };
    const a = await collect("ref", t(), "0.0.0-test", { syncCheck: false, sqlRunner: runner });
    expect(a.sql.fkParentUpdates).toEqual([]);
    expect(a.errors.some((e) => e.source === "sql:fkParentUpdates")).toBe(true);
  });
});
