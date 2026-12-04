import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitReport, sweepOutcome } from "../src/index.ts";
import type { Overlay } from "../src/overlay.ts";
import { contentsPages, fillContentsPages } from "../src/report/pdfpages.ts";
import {
  NAV_GROUPS,
  navGroups,
  render,
  renderIndex,
  renderOrgIndex,
  renderSummary,
  sqlUnreachable,
} from "../src/report/render.ts";
import { SWEEP_SECTION_IDS } from "../src/report/sweepsections.ts";
import type { Analysis } from "../src/schemas.ts";

function fixture(overrides: Partial<Analysis> = {}): Analysis {
  const base: Analysis = {
    meta: {
      ref: "testref",
      name: "test-project",
      region: "eu-central-1",
      status: "ACTIVE_HEALTHY",
      pgVersion: "17.6.1.104",
      createdAt: "2026-01-01T00:00:00Z",
      collectedAt: "2026-07-02T00:00:00Z",
      sbperfVersion: "0.1.0",
      sqlSource: "read-only",
      logProbe: null,
    },
    health: [
      { name: "db", healthy: true, status: "ACTIVE_HEALTHY" },
      { name: "realtime", healthy: false, status: "UNHEALTHY" },
    ],
    disk: {
      sizeGb: 8,
      iops: 3000,
      type: "gp3",
      throughputMibps: 125,
      usedBytes: 972496896,
      availBytes: 7444385792,
      lastModifiedAt: null,
      modifiable: null,
      autoscale: null,
    },
    pgConfig: { max_connections: 60, shared_buffers: "256MB" },
    pooler: [{ database_type: "PRIMARY", db_port: 6543, pool_mode: "transaction" }],
    backups: { pitr_enabled: false, walg_enabled: true, backups: [] },
    upgrade: { eligible: true, current_app_version: "v1", latest_app_version: "v2" },
    functions: [],
    functionStats: [],
    buckets: [],
    security: null,
    dataApi: null,
    advisors: {
      performance: [
        { name: "x", title: "Multiple Permissive Policies", level: "WARN", detail: "detail here" },
      ],
      security: [],
    },
    apiCounts: [{ timestamp: "2026-07-01T06:00:00", total_rest_requests: 2 }],
    sql: {
      dbSize: "20 MB",
      cacheHitPct: 100,
      indexHitPct: 99.9,
      cacheBlocksAccessed: null,
      statementsDealloc: null,
      tableStatsResetAge: null,
      statsResetAge: "8 days 01:02:03",
      pgSettings: [
        { name: "max_connections", setting: "60", unit: null },
        { name: "idle_in_transaction_session_timeout", setting: "0", unit: "ms" },
      ],
      topStatements: [{ total_ms: 50983.4, calls: 135, pct: 88.2, query: "SELECT ..." }],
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
      rlsPolicies: [
        { table: "public.pastes", policyname: "view own", cmd: "SELECT", unwrapped_auth: true },
      ],
      rlsPolicyDeps: [],
      connections: [{ state: "idle", connections: 3 }],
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
    metrics: {
      available: true,
      samples: [{ name: "node_load1", labels: { service_type: "db" }, value: 0.42 }],
    },
    trends: [],
    contentionEpisodes: [],
    replicas: [],
    sync: null,
    narrative: null,
    errors: [],
  };
  return { ...base, ...overrides };
}

function tagBalance(html: string): boolean {
  const void_ = new Set(["meta", "br", "hr", "img", "input", "link"]);
  const stack: string[] = [];
  const re = /<(\/?)([a-z0-9]+)[^>]*?(\/?)>/gi;
  let m: RegExpExecArray | null;
  m = re.exec(html);
  while (m !== null) {
    const [, close, tag, selfClose] = m;
    const t = tag!.toLowerCase();
    if (t === "!doctype" || void_.has(t) || selfClose) {
      // ignore
    } else if (close) {
      const idx = stack.lastIndexOf(t);
      if (idx === -1) return false;
      stack.length = idx;
    } else {
      stack.push(t);
    }
    m = re.exec(html);
  }
  return stack.length === 0;
}

describe("render", () => {
  test("checksum row reflects data_checksums=off (not a vacuous 'clean')", () => {
    const a = fixture();
    a.sql.checksumFailures = [{ checksum_failures: 0, checksum_last_failure: null }];
    a.sql.pgSettings = [{ name: "data_checksums", setting: "off", unit: "" }];
    const off = render(a);
    expect(off).toContain("corruption detection unavailable");
    expect(off).not.toContain('<span class="badge ok">clean</span>');
    a.sql.pgSettings = [{ name: "data_checksums", setting: "on", unit: "" }];
    expect(render(a)).toContain("clean");
  });

  test("cron capability chip is not 'all healthy' when a job overruns its cadence", () => {
    const a = fixture();
    a.sql.extensions = [{ name: "pg_cron", installed: "1.6" }];
    a.sql.cronJobs = [
      {
        jobname: "nightly-refresh",
        schedule: "*/5 * * * *",
        active: true,
        failed_runs: 0,
        runs_7d: 100,
        max_duration_s: 400,
        avg_duration_s: 200,
      },
    ];
    const html = render(a);
    expect(html).toMatch(/overrun/i);
    expect(html).not.toMatch(/Scheduled jobs.*all healthy/s);
  });

  test("edge functions distinguish no-PAT skipped from genuinely clean", () => {
    const a = fixture();
    a.functions = [];
    a.meta.managementApi = false;
    expect(render(a)).toContain("not collected (no Management API");
    a.meta.managementApi = true;
    expect(render(a)).toContain("none deployed");
  });

  test("cache-hit vitals tile carries the low-confidence label on a short stats window", () => {
    const a = fixture();
    a.sql.cacheHitPct = 50;
    a.sql.tableStatsResetAge = "12:00:00"; // 12h < 7d
    expect(render(a)).toContain("50% (low confidence)");
    a.sql.tableStatsResetAge = "30 days";
    expect(render(a)).not.toContain("50% (low confidence)");
  });

  test("checked-and-clean status rows: sequences + query-stats evictions", () => {
    const a = fixture();
    a.sql.sequenceExhaustion = [];
    a.sql.statementsDealloc = 0;
    const html = render(a);
    expect(html).toContain("no int4 sequence near its ceiling");
    expect(html).toContain("top-N complete");
  });

  test("RLS-unindexed evidence renders ALL schemas (convention: report is the full auditable record)", () => {
    const a = fixture();
    a.sql.rlsUnindexed = [
      { schema: "cron", table: "cron.job", column: "username" },
      { schema: "public", table: "public.docs", column: "owner_id" },
    ];
    const html = render(a).replace(/<wbr>/g, ""); // strip break-opportunity markers
    // Evidence shows every schema (incl. platform-managed cron); only the
    // finding + positive are app-scoped. This keeps the report the complete
    // record while the "application" positive avoids contradicting it.
    expect(html).toContain("public.docs");
    expect(html).toContain("cron.job");
  });

  test("managed-schema missing-PK: renders the Security finding card AND the evidence drill", () => {
    const a = fixture();
    a.sql.managedNoPk = [
      { schema: "auth", table: "auth.users", est_rows: 50000 },
      { schema: "storage", table: "storage.objects", est_rows: 12000 },
    ];
    const html = render(a).replace(/<wbr>/g, "");
    // Ranked finding card (title + online-rebuild remediation DDL).
    expect(html).toContain("missing a primary key");
    expect(html).toContain("CREATE UNIQUE INDEX CONCURRENTLY");
    // Evidence drill section + its rows.
    expect(html).toContain('id="managednopk"');
    expect(html).toContain("auth.users");
    expect(html).toContain("storage.objects");
  });

  test("lock-table headroom: the finding card and its lock-capacity drill render together, and only then", () => {
    const quiet = render(fixture());
    expect(quiet).not.toContain('id="lockcapacity"');
    const a = fixture();
    a.sql.lockCapacity = [
      {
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
      },
    ];
    a.sql.lockRelations = [
      { scope: "app", relkind: "r", n: 600 },
      { scope: "app", relkind: "i", n: 600 },
      { scope: "app", relkind: "S", n: 600 },
      { scope: "app", relkind: "t", n: 600 },
    ];
    const html = render(a).replace(/<wbr>/g, "");
    expect(html).toContain(
      "3,000 relations in application schemas would take 109% of the lock table",
    );
    expect(html).toContain('id="lockcapacity"');
    expect(html).toContain("Nominal lock-table slots");
    expect(tagBalance(html)).toBe(true);
  });

  test("capabilities strip: shows optional features either way (absent -> explicit, not hidden)", () => {
    // Empty fixture: no pg_cron extension, no buckets, no auth rows.
    const html = render(fixture());
    expect(html).toContain("Capabilities");
    expect(html).toContain("not installed"); // pg_cron
    expect(html).toContain("none configured"); // storage buckets
    expect(html).toContain("auth schema not present"); // auth

    // Present: pg_cron installed with a job, a bucket, and auth users.
    const a = fixture();
    a.sql.extensions = [{ name: "pg_cron", version: "1.6" }];
    a.sql.cronJobs = [{ jobname: "nightly", failed_runs: 0, runs_7d: 7 }];
    a.buckets = [{ id: "b1", name: "avatars", public: false }];
    a.sql.authAudit = [{ total_users: 42, confirmed_users: 40, active_30d: 10 }];
    a.sql.authMfa = [{ mfa_users: 5 }];
    const html2 = render(a);
    expect(html2).toContain("1 job");
    expect(html2).toContain("all healthy");
    expect(html2).toContain("1 bucket");
    expect(html2).toContain("42 users");
    expect(html2).toContain("5 MFA-enrolled");
  });

  test("metrics status counts parsed samples, not distinct family names", () => {
    const a = fixture();
    a.metrics.samples.push({ name: "node_load1", labels: { cpu: "0" }, value: 0.43 });
    const html = render(a);
    expect(html).toContain("2 metric samples captured this run");
    expect(html).not.toContain("2 metric families captured this run");
  });

  test("emits the always-on section headings", () => {
    const html = render(fixture());
    for (const h of [
      "Findings",
      "Evidence",
      "Capabilities",
      "Infrastructure",
      "Advisors - performance",
      "Query outliers",
      "Index usage",
      "Estimated bloat",
      "Read/write profile",
      "Connections",
      "Infra metrics",
    ]) {
      expect(html).toContain(h);
    }
  });

  describe("contents sidebar", () => {
    // Every section anchor the renderer emits: id'd h2 headings, evidence
    // drills (<details id>), and the embedded narrative block.
    const sectionIds = (html: string): string[] => {
      const body = html.slice(html.indexOf("<main"));
      return [
        ...body.matchAll(
          /<h2 id="([^"]+)"|<details open id="([^"]+)"|<div class=narrative id="([^"]+)"/g,
        ),
      ].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
    };
    const navHtml = (html: string): string =>
      html.match(/<nav class=rnav[\s\S]*?<\/nav>/)?.[0] ?? "";
    const navHrefs = (html: string): string[] =>
      [...navHtml(html).matchAll(/href="#([^"]+)"/g)].map((m) => m[1] ?? "");
    const rich = (): Analysis => {
      const a = fixture({ narrative: "## Deep dive\nLooks fine." });
      a.sql.longRunning = [{ pid: 1, duration: "00:10:00", query: "select 1" }];
      a.sql.fkUnindexed = [
        { schema: "public", table: "public.t", constraint: "c", definition: "d" },
      ];
      a.errors = [{ source: "sql:bloat", message: "boom" }];
      return a;
    };

    // Sidebar groups as rendered: heading label -> member hrefs, in order.
    const navOutline = (html: string): [string, string[]][] =>
      [
        ...navHtml(html).matchAll(
          /<details open class=g><summary>([^<]*)<\/summary><ol>([\s\S]*?)<\/ol><\/details>/g,
        ),
      ].map((m) => [
        (m[1] ?? "").replaceAll("&amp;", "&"),
        [...(m[2] ?? "").matchAll(/href="#([^"]+)"/g)].map((h) => h[1] ?? ""),
      ]);
    const groupLabels = NAV_GROUPS.map((g) => g.label);

    test("one entry per rendered section; groups in map order, members in document order", () => {
      for (const [a, opts] of [
        [fixture(), {}],
        [rich(), { narrative: true }],
        [rich(), {}],
      ] as const) {
        const html = render(a, opts);
        const ids = sectionIds(html);
        expect(ids.length).toBeGreaterThan(10);
        // Same set of anchors as the body, each exactly once.
        expect([...navHrefs(html)].sort()).toEqual([...ids].sort());
        const outline = navOutline(html);
        // Group headings follow NAV_GROUPS order (a subsequence of it).
        const labels = outline.map(([l]) => l);
        expect(labels).toEqual(groupLabels.filter((l) => labels.includes(l)));
        expect(labels[0]).toBe("Overview");
        for (const [label, hrefs] of outline) {
          // Within a group, entries keep document order...
          expect(hrefs).toEqual(ids.filter((id) => hrefs.includes(id)));
          // ...and every member belongs to that group in the map.
          const group = NAV_GROUPS.find((g) => g.label === label);
          for (const id of hrefs)
            expect({ id, ok: (group?.ids as readonly string[]).includes(id) }).toEqual({
              id,
              ok: true,
            });
        }
      }
    });

    test("groups with no rendered entries do not appear", () => {
      const all = navOutline(render(fixture())).map(([l]) => l);
      expect(all).toContain("Platform services");
      const overlay: Overlay = {
        hide: new Set(["functions", "storage", "auth", "cron", "apivol"]),
        notes: {},
      };
      const html = render(fixture(), { overlay });
      expect(navOutline(html).map(([l]) => l)).not.toContain("Platform services");
      expect(navHtml(html)).not.toContain("<summary>Platform services<");
      expect(navGroups([{ id: "metrics", label: "Infra metrics", count: null }])).toEqual([
        { label: "Collection", entries: [{ id: "metrics", label: "Infra metrics", count: null }] },
      ]);
    });

    test("an unmapped id lands in a trailing Other group instead of vanishing", () => {
      const groups = navGroups([
        { id: "brand-new-section", label: "Brand new", count: "2" },
        { id: "summary", label: "Executive summary", count: null },
        { id: "another-new", label: "Another", count: null },
      ]);
      expect(groups.map((g) => g.label)).toEqual(["Overview", "Other"]);
      expect(groups[1]?.entries.map((e) => e.id)).toEqual(["brand-new-section", "another-new"]);
    });

    test("every section id the renderer can emit is mapped to exactly one group", async () => {
      // Scan the renderer source, not a rendered report: most sections are
      // data-gated, so no single fixture renders them all. A new h2/drill/
      // narrative anchor fails here until it is classified in NAV_GROUPS.
      const src = await Bun.file(`${import.meta.dir}/../src/report/render.ts`).text();
      const emitted = new Set(
        [
          ...src.matchAll(
            /<h2 id="([\w-]+)"|\bdrill\(\s*"([\w-]+)"|<div class=narrative id="([\w-]+)"/g,
          ),
        ].map((m) => m[1] ?? m[2] ?? m[3] ?? ""),
      );
      // The support-sweep drills are built in report/sweepsections.ts and named
      // by its id list (typecheck ties that list to NAV_GROUPS through `drill`).
      for (const id of SWEEP_SECTION_IDS) emitted.add(id);
      expect(emitted.size).toBeGreaterThan(40);
      const mapped = NAV_GROUPS.flatMap((g) => [...g.ids] as string[]);
      expect(mapped.length).toBe(new Set(mapped).size); // no id in two groups
      const unmapped = [...emitted].filter((id) => !mapped.includes(id));
      expect(unmapped).toEqual([]);
      const stale = mapped.filter((id) => !emitted.has(id));
      expect(stale).toEqual([]);
    });

    test("every sidebar href resolves to exactly one element id", () => {
      const html = render(rich(), { narrative: true });
      for (const id of navHrefs(html)) {
        const n = [...html.matchAll(new RegExp(`\\bid="${id}"`, "g"))].length;
        expect({ id, n }).toEqual({ id, n: 1 });
      }
    });

    test("conditional sections appear only when rendered; labels drop notes, keep counts", () => {
      const plain = navHrefs(render(fixture()));
      expect(plain).not.toContain("longrunning");
      expect(plain).not.toContain("notes");
      const html = render(rich());
      const hrefs = navHrefs(html);
      expect(hrefs).toContain("longrunning");
      expect(hrefs).toContain("fkunindexed");
      expect(hrefs).toContain("notes"); // collection notes gained a stable id
      const nav = navHtml(html);
      expect(nav).toContain(">Query outliers<");
      expect(nav).not.toContain("top 5 by share"); // drill note stays out
      expect(nav).toMatch(/Collection notes<\/span><span class=n>1</);
    });

    test("hidden overlay section drops out of the sidebar", () => {
      const overlay: Overlay = { hide: new Set(["outliers"]), notes: {} };
      expect(navHrefs(render(fixture(), { overlay }))).not.toContain("outliers");
    });

    test("sidebar is hidden in print and the report stays tag-balanced", () => {
      const html = render(rich(), { narrative: true });
      expect(html).toMatch(/@media print\{[^}]*nav\.rnav\{display:none\}/);
      expect(tagBalance(html)).toBe(true);
    });

    describe("printed contents", () => {
      const tocHtml = (html: string): string =>
        html.match(/<nav class=ptoc[\s\S]*?<\/nav>/)?.[0] ?? "";
      const tocOutline = (html: string): [string, string[]][] =>
        [
          ...tocHtml(html).matchAll(
            /<div class=g><div class=gl>([^<]*)<\/div><ol>([\s\S]*?)<\/ol><\/div>/g,
          ),
        ].map((m) => [
          (m[1] ?? "").replaceAll("&amp;", "&"),
          [...(m[2] ?? "").matchAll(/href="#([^"]+)"/g)].map((h) => h[1] ?? ""),
        ]);

      test("sits before the body, print-only: hidden on screen, shown in print", () => {
        const html = render(rich(), { narrative: true });
        const at = html.indexOf("<nav class=ptoc");
        expect(at).toBeGreaterThan(-1);
        expect(at).toBeLessThan(html.indexOf("<main"));
        expect(html).toMatch(/\n\s*nav\.ptoc\{display:none\}/);
        expect(html).toMatch(/@media print\{(?:[^{}]*\{[^{}]*\})*?\s*nav\.ptoc\{display:block/);
        expect(tagBalance(html)).toBe(true);
      });

      test("follows the report header on page 1 instead of forcing a page break before it", () => {
        // A break-before left page 1 holding only the two-line header.
        const html = render(rich(), { narrative: true });
        const rule = html.match(/nav\.ptoc\{display:block[^}]*\}/)?.[0] ?? "";
        expect(rule).not.toBe("");
        expect(rule).not.toContain("break-before");
        expect(rule).toContain("break-after:page");
      });

      test("same groups and entries as the sidebar: one per section, NAV_GROUPS order", () => {
        for (const [a, opts] of [
          [fixture(), {}],
          [rich(), { narrative: true }],
          [kitchenSink(), {}],
        ] as const) {
          const html = render(a, opts);
          const outline = tocOutline(html);
          expect(outline.length).toBeGreaterThan(3);
          expect(outline).toEqual(navOutline(html));
          const labels = outline.map(([l]) => l);
          expect(labels).toEqual(groupLabels.filter((l) => labels.includes(l)));
          const hrefs = outline.flatMap(([, h]) => h);
          expect([...hrefs].sort()).toEqual([...sectionIds(html)].sort());
        }
      });

      test("entries have an empty page slot; finding counts are muted '(n)' elsewhere, and fill by id", () => {
        const html = render(kitchenSink(), { narrative: true });
        const toc = tocHtml(html);
        const entries = [...toc.matchAll(/<li><a href="#([^"]+)">([\s\S]*?)<\/a><\/li>/g)];
        expect(entries.length).toBeGreaterThan(40);
        for (const [, , inner] of entries) {
          expect(inner).toMatch(/<span class=d><\/span><span class=pg><\/span>$/);
        }
        // Counts render as "(n)" in span.c, before the leader, never in the slot.
        expect(toc).toMatch(
          /<span class=c>\(\d+\)<\/span><span class=d><\/span><span class=pg><\/span>/,
        );
        const filled = fillContentsPages(
          html,
          new Map(entries.map(([, id], i) => [id as string, i + 2])),
        );
        const f = tocHtml(filled);
        expect(f).not.toContain("<span class=pg></span>");
        expect(f).toMatch(
          /<span class=c>\(\d+\)<\/span><span class=d><\/span><span class=pg>\d+<\/span>/,
        );
        expect(f).not.toMatch(/<span class=pg>\(/);
        expect(contentsPages(filled).size).toBe(entries.length);
      });

      test("every printed link resolves to exactly one element id", () => {
        const html = render(kitchenSink(), { narrative: true });
        const hrefs = [...tocHtml(html).matchAll(/href="#([^"]+)"/g)].map((m) => m[1] ?? "");
        expect(hrefs.length).toBeGreaterThan(40);
        for (const id of hrefs) {
          const n = [...html.matchAll(new RegExp(`\\bid="${id}"`, "g"))].length;
          expect({ id, n }).toEqual({ id, n: 1 });
        }
      });
    });

    test("heading levels give the PDF outline two tiers: group h1 > section h2", () => {
      const html = render(kitchenSink());
      const body = html.slice(html.indexOf("<main"));
      // Group headings are h1, never h2.
      expect(body).not.toContain("<h2 class=ghead");
      expect([...body.matchAll(/<h1 class=ghead>/g)].length).toBe(NAV_GROUPS.length);
      // Every evidence drill title is a real h2 (Chromium builds the outline
      // from heading elements only), and the old span form is gone.
      const drills = [...body.matchAll(/<details open id="[^"]+"><summary>(<[^>]+>)/g)];
      expect(drills.length).toBeGreaterThan(20);
      for (const m of drills) expect(m[1]).toBe("<h2 class=h2>");
      expect(body).not.toContain("<span class=h2>");
      // Finding cards stay one level below their section.
      expect(body).toMatch(/<div class=fhead>[\s\S]*?<h3>/);
    });
  });

  test("no-PAT header: collapses ref (ref) and drops unknown region/status", () => {
    const html = render(
      fixture({
        meta: {
          ...fixture().meta,
          name: "testref", // no-PAT with no profile name -> name falls back to ref
          ref: "testref",
          region: "unknown",
          status: "unknown",
          managementApi: false,
        },
      }),
    );
    const metaLine = html.match(/<div class=meta>[\s\S]*?<\/div>/)?.[0] ?? "";
    expect(metaLine).toContain("<code>testref</code>");
    expect(metaLine).not.toContain("(testref)"); // no "ref (ref)" duplication
    expect(metaLine).not.toContain("unknown"); // region + status placeholders dropped
    expect(metaLine).not.toContain("status <code>");
  });

  test("no-PAT header: keeps a derived region and a real name", () => {
    const html = render(
      fixture({
        meta: {
          ...fixture().meta,
          name: "prod-api",
          ref: "testref",
          region: "ap-southeast-1", // derived from the connstring
          status: "unknown",
          managementApi: false,
        },
      }),
    );
    const metaLine = html.match(/<div class=meta>[\s\S]*?<\/div>/)?.[0] ?? "";
    expect(metaLine).toContain("<code>prod-api</code> (testref)");
    expect(metaLine).toContain("ap-southeast-1");
    expect(metaLine).not.toContain("status <code>"); // status still unknown -> dropped
  });

  test("gates point-in-time snapshot sections on data", () => {
    // section anchor ids (robust vs heading text, which can collide with
    // positives like "Transaction-ID wraparound headroom is healthy")
    const gated = [
      'id="roles"',
      'id="txid"',
      'id="slots"',
      'id="walarchiving"',
      'id="hba"',
      'id="longrunning"',
      'id="locks"',
      'id="blocking"',
    ];
    // empty fixture -> none of the snapshot sections render
    const empty = render(fixture());
    for (const h of gated) expect(empty).not.toContain(h);

    // with data / above threshold -> each renders
    const a = fixture();
    a.sql.locks = [
      {
        pid: 1,
        relation: "public.t",
        mode: "AccessExclusiveLock",
        granted: true,
        age: "00:01",
        query: "ALTER TABLE t",
      },
    ];
    a.sql.blocking = [
      {
        blocked_pid: 2,
        blocked_query: "SELECT 1",
        blocking_pid: 1,
        blocking_query: "ALTER TABLE t",
      },
    ];
    a.sql.longRunning = [{ pid: 3, age: "00:10", query: "SELECT pg_sleep(600)" }];
    a.sql.replicationSlots = [{ slot_name: "s1", active: false, retained_wal_bytes: 1073741824 }];
    a.sql.walArchiving = [
      { archive_mode: "on", archived_count: 42, last_archived_wal: "0001", failed_count: 0 },
    ];
    a.sql.hbaRules = [
      { type: "host", database: "all", user_name: "all", address: "0.0.0.0/0", auth_method: "md5" },
    ];
    a.sql.roleStats = [{ role: "authenticated", connections: 45, conn_limit: 60 }];
    a.sql.txidWraparound = [
      { schema: "public", table: "public.big", xid_age: 5e8, pct_wraparound: 25 },
    ];
    const full = render(a);
    for (const h of gated) expect(full).toContain(h);
  });

  test("role connection table renders even when no role nears its limit", () => {
    const a = fixture();
    a.sql.roleStats = [
      { role: "authenticator", connections: 14, conn_limit: 60 },
      { role: "postgres", connections: 1, conn_limit: 60 },
    ];
    const html = render(a);
    expect(html).toContain("Role connection usage");
    expect(html).toContain("authenticator");
  });

  test("pooler config renders a section when a pooler is configured", () => {
    const a = fixture();
    a.pooler = [
      { database_type: "PRIMARY", db_port: 6543, pool_mode: "transaction", default_pool_size: 15 },
    ];
    const html = render(a);
    expect(html).toContain('id="pooler"');
    expect(html).toContain("transaction");
  });

  test("pooler section omitted when no pooler is configured", () => {
    const a = fixture();
    a.pooler = null;
    expect(render(a)).not.toContain('id="pooler"');
  });

  test("query outliers render an inline-SVG bar chart", () => {
    const html = render(fixture());
    expect(html).toContain("table class=chart");
    expect(html).toContain("<svg class=bar");
  });

  test("findings summary includes a severity bar when findings exist", () => {
    const html = render(fixture());
    expect(html).toContain('class="sevbar"');
  });

  test("sync status is tool provenance - never rendered in the report", () => {
    // The sync check (catalog vintage + vendored-splinter drift) describes
    // pg-analyser's own currency, not the audited database, so it lives in
    // analysis.json + logs and must NOT leak into the customer-facing report.
    const html = render(
      fixture({
        sync: {
          catalogReviewed: "2026-07",
          ageDays: 2,
          stale: false,
          upstreamChecked: true,
          advisorSqlDrifted: true,
          note: "Heuristics catalog vintage 2026-07 (current). Upstream advisor lint SQL changed since it was vendored - re-review src/splinter.sql.",
        },
      }),
    );
    expect(html).not.toContain("Heuristics sync:");
    expect(html).not.toContain("catalog vintage");
  });

  test("default report carries Supabase branding (favicon + logo + green accent)", () => {
    const html = render(fixture());
    expect(html).toContain("data:image/svg+xml,");
    expect(html).toContain("class=brandhead");
    expect(html).toContain("--accent:#3ECF8E");
    expect(html).not.toContain("#3056d3"); // old hardcoded blue gone
  });

  test("a custom brand overrides accent + logo (white-label)", () => {
    const html = render(fixture(), {
      brand: {
        name: "Acme",
        accent: "#ff00aa",
        ink: "#880055",
        logoSvg: "<svg id=acmelogo></svg>",
        faviconSvg: "<svg id=acmelogo></svg>",
      },
    });
    expect(html).toContain("--accent:#ff00aa");
    expect(html).toContain("--link:#880055");
    expect(html).toContain("<svg id=acmelogo></svg>");
    expect(html).not.toContain("#3ECF8E");
  });

  test("executive summary always present; narrative embeds only with the flag", () => {
    // deterministic executive summary is always rendered
    expect(render(fixture())).toContain('id="summary"');
    expect(render(fixture())).toContain("Executive summary");
    const withNar = fixture({ narrative: "## Deep dive\nLooks fine." });
    expect(render(withNar)).not.toContain("class=narrative"); // no flag -> prose not embedded
    const html = render(withNar, { narrative: true });
    expect(html).toContain("class=narrative");
    expect(html).toContain("Deep dive");
    // flag on but no narrative -> deterministic summary only, no narrative div
    expect(render(fixture(), { narrative: true })).not.toContain("class=narrative");
  });

  test("renders advisor finding with level badge", () => {
    const html = render(fixture());
    expect(html).toContain("Multiple Permissive Policies");
    expect(html).toContain('class="lvl WARN"');
  });

  test("advisor detail renders inline markdown: code spans + docs link, not raw", () => {
    const html = render(
      fixture({
        advisors: {
          performance: [
            {
              name: "x",
              title: "Auth RLS Initialization Plan",
              level: "WARN",
              detail:
                "Table \\`public.foo\\` has a policy that re-evaluates auth. See [docs](https://supabase.com/docs/guides/database/postgres/row-level-security).",
            },
          ],
          security: [],
        },
      }),
    );
    expect(html).toContain("<code>public.foo</code>");
    expect(html).toContain(
      '<a href="https://supabase.com/docs/guides/database/postgres/row-level-security" rel="noreferrer">docs</a>',
    );
    // no raw backticks or literal markdown link syntax leaked into the cell
    expect(html).not.toContain("`public.foo`");
    expect(html).not.toContain("[docs](https://");
  });

  test("empty SQL sections show 'none found' not a broken table", () => {
    const html = render(fixture());
    expect(html).toContain("none found");
  });

  test("audit flow: TL;DR verdict -> findings -> evidence (pyramid)", () => {
    // Scope to the body: the contents sidebar repeats section labels before it.
    const html = render(fixture()).split("<main>")[1] ?? "";
    const tldrIdx = html.indexOf("class=tldr");
    const findIdx = html.indexOf('id="findings"');
    const evidenceIdx = html.indexOf('id="evidence"');
    const outlierIdx = html.indexOf("Query outliers");
    expect(tldrIdx).toBeGreaterThan(-1);
    expect(tldrIdx).toBeLessThan(findIdx); // TL;DR leads
    expect(findIdx).toBeLessThan(evidenceIdx); // then findings
    expect(evidenceIdx).toBeLessThan(outlierIdx); // then substantiating evidence
    expect(html).toContain("RLS"); // the unwrapped-auth finding surfaces
    expect(html).toContain("class=priorities"); // top-priority links present
    expect(html).toContain('class="finding'); // per-finding deep-dive blocks
  });

  test("findings deep-dive shows What/Why/Fix/Verify labels + evidence link", () => {
    const html = render(fixture());
    expect(html).toContain("for every row"); // consequence prose present
    expect(html).toContain("<div class=flabel>Why it matters</div>"); // explicit why leg
    expect(html).toContain("<div class=flabel>Fix</div>"); // remediation label
    expect(html).toContain("<div class=flabel>Verify</div>"); // verification label
    expect(html).toContain("Evidence &#8595;"); // evidence jump link
  });

  test("degraded banner shows for non-healthy status", () => {
    const html = render(fixture({ meta: { ...fixture().meta, status: "INACTIVE" } }));
    expect(html).toContain("banner bad");
    expect(html).toContain('not "clean"');
  });

  test("no-PAT (healthy): no top alert banner; caveat is a header chip + footer note", () => {
    const html = render(
      fixture({ meta: { ...fixture().meta, status: "unknown", managementApi: false } }),
    );
    // methodology is NOT a top alert banner
    expect(html).not.toContain("banner bad");
    expect(html).not.toContain("banner warn");
    // compact chip up top
    const metaLine = html.match(/<div class=meta>[\s\S]*?<\/div>/)?.[0] ?? "";
    expect(metaLine).toContain("<code>no-PAT</code>");
    // detail lives in the footer
    expect(html).toContain("Management-API planes");
    expect(html).toContain('not "clean"');
  });

  test("no-PAT with a non-superuser --db-url role says so instead of 'superuser SQL'", () => {
    // work-pg-analyser#16: a temporary read-only role (pg_monitor +
    // pg_read_all_data) records an sqlPrivileges note.
    const meta = { ...fixture().meta, status: "unknown", managementApi: false };
    const ro = render(
      fixture({ meta, errors: [{ source: "sqlPrivileges", message: "not a superuser" }] }),
    );
    expect(ro).toContain("SQL over --db-url (not a superuser");
    expect(ro).not.toContain("superuser SQL (--db-url)");
    expect(render(fixture({ meta }))).toContain("superuser SQL (--db-url)");
  });

  test("no-PAT + unreachable DB: still a top alert banner", () => {
    const a = fixture({ meta: { ...fixture().meta, status: "unknown", managementApi: false } });
    a.errors = [{ source: "sql:dbSize", message: "connection refused" }];
    const html = render(a);
    expect(html).toContain("banner bad");
    expect(html).toContain("database was unreachable");
  });

  test("unreachable DB with trend-only findings: verdict says checks did not run", () => {
    // A network-restricted DB refuses every SQL plane but Grafana trends still
    // yield findings; the verdict must not read like a complete audit.
    const a = fixture({ sql: { ...fixture().sql, cacheHitPct: 92 } });
    a.meta = { ...a.meta, status: "unknown", managementApi: false };
    a.errors = [{ source: "sql:dbSize", message: "address not in tenant allow_list" }];
    const html = render(a);
    const verdict = html.match(/class="verdict[^"]*">([^<]*)/)?.[1] ?? "";
    expect(verdict).toContain("some checks could not run");
  });

  test("sqlUnreachable names the dbSize probe error, null when it succeeded", () => {
    const a = fixture();
    expect(sqlUnreachable(a)).toBeNull();
    a.errors = [{ source: "sql:dbSize", message: "address not in tenant allow_list" }];
    expect(sqlUnreachable(a)).toBe("address not in tenant allow_list");
  });

  test("deduped collection notes collapse repeats", () => {
    const html = render(
      fixture({
        errors: [
          { source: "sql:dbSize", message: "connection timeout" },
          { source: "sql:cacheHit", message: "connection timeout" },
        ],
      }),
    );
    expect(html).toContain("2x");
  });

  test("empty advisors show 'no findings'", () => {
    const html = render(fixture({ advisors: { performance: [], security: [] } }));
    expect(html).toContain("no findings");
  });

  test("flags unhealthy service + version drift + sub-99 cache", () => {
    const html = render(fixture({ sql: { ...fixture().sql, cacheHitPct: 92 } }));
    expect(html).toContain('class="badge bad">realtime');
    expect(html).toContain("available</span>");
    expect(html).toContain("below 99%");
  });

  test("renders SVG sparklines when trends present", () => {
    const html = render(
      fixture({
        trends: [
          {
            title: "CPU load (1m)",
            unit: "",
            points: [
              { t: 1, v: 0.5 },
              { t: 2, v: 0.9 },
            ],
          },
        ],
      }),
    );
    expect(html).toContain("Resource snapshot");
    expect(html).toContain("<svg viewBox");
  });

  test("omits trends section when no trend data", () => {
    expect(render(fixture())).not.toContain("Resource snapshot");
  });

  test("omits the lock-wait log section when no lockWave collected", () => {
    expect(render(fixture())).not.toContain("Lock-wait log");
  });

  test("renders the lock-wait log section from retrospective buckets, separate from the live Exclusive locks snapshot", () => {
    const html = render(
      fixture({
        sql: {
          ...fixture().sql,
          lockWave: {
            coverage: {
              from: "2026-07-15 18:15",
              to: "2026-07-15 18:25",
              files: 1,
              bytesScanned: 4_000_000,
            },
            buckets: [
              {
                minute: "2026-07-15 18:20",
                waiting: 4,
                maxWaitMs: 2939,
                acquired: 4,
                cancelsLock: 0,
                cancelsStmt: 0,
                cancelsUser: 0,
                deadlocks: 7,
              },
            ],
            topRelations: [],
            samples: [],
          },
        },
      }),
    );
    expect(html).toContain("Lock-wait log");
    expect(html).toContain('id="lockwave"');
    expect(html).toContain("2026-07-15 18:20");
    // The evidence link on the finding must resolve to a section that actually
    // exists in the page - not the unrelated live-snapshot #locks anchor.
    expect(html).toContain('href="#lockwave"');
  });

  test("storage buckets render with access + usage", () => {
    const html = render(
      fixture({
        buckets: [{ name: "avatars", public: true }],
        sql: {
          ...fixture().sql,
          storageUsage: [{ bucket_id: "avatars", objects: 12, size: "3 MB" }],
        },
      }),
    );
    expect(html).toContain("avatars");
    expect(html).toContain("public");
    expect(html).toContain("3 MB");
  });

  test("produces balanced HTML tags", () => {
    expect(tagBalance(render(fixture()))).toBe(true);
  });

  test("is self-contained (no external asset refs)", () => {
    const html = render(fixture());
    expect(html).not.toMatch(/<(script|link)[^>]+(src|href)=["']https?:/);
  });
});

describe("render overlay", () => {
  test("emitReport honors an explicit overlay file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pg-analyser-emit-"));
    const overlayPath = join(dir, "overlay.json");
    await Bun.write(overlayPath, JSON.stringify({ hide: ["outliers"] }));
    await emitReport(fixture(), join(dir, "report"), overlayPath);
    const html = await Bun.file(join(dir, "report", "report.html")).text();
    expect(html).not.toContain('id="outliers"');
  });

  test("overlay hides a section", () => {
    const base = render(fixture());
    expect(base).toContain('id="outliers"');
    const overlay: Overlay = { hide: new Set(["outliers"]), notes: {} };
    const html = render(fixture(), { overlay });
    expect(html).not.toContain('id="outliers"');
    // sibling section unaffected
    expect(html).toContain('id="calls"');
  });

  test("overlay appends a section note as rendered markdown", () => {
    const overlay: Overlay = { hide: new Set(), notes: { outliers: "**cron only**" } };
    const html = render(fixture(), { overlay });
    const seg = html.slice(html.indexOf('id="outliers"'), html.indexOf('id="calls"'));
    expect(seg).toContain("<strong>cron only</strong>");
  });

  test("overlay top note renders after the exec summary", () => {
    const overlay: Overlay = { hide: new Set(), notes: { top: "reviewed today" } };
    const html = render(fixture(), { overlay });
    expect(html).toContain("overlay-note");
    expect(html).toContain("reviewed today");
  });

  test("no overlay leaves output identical to default", () => {
    expect(render(fixture(), { overlay: { hide: new Set(), notes: {} } })).toBe(render(fixture()));
  });
});

describe("renderSummary", () => {
  test("healthy project -> ok verdict, no issues", () => {
    const clean = fixture({
      advisors: { performance: [], security: [] },
      upgrade: null,
      sql: {
        dbSize: "20 MB",
        cacheHitPct: 100,
        indexHitPct: 100,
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
    });
    const html = renderSummary(clean);
    expect(html).toContain("Healthy - no issues found");
    expect(html).not.toContain("needs attention");
  });

  test("high finding -> singular subject-verb agreement", () => {
    const a = fixture();
    a.functionStats = [
      {
        slug: "boom",
        requests: 5,
        success: 0,
        clientErr: 0,
        serverErr: 5,
        avgExecMs: 1,
        maxExecMs: 1,
      },
    ];
    const html = renderSummary(a);
    expect(html).toContain("1 issue needs attention now");
    expect(html).toContain("boom");
    expect(html).not.toContain("1 issue need attention");
  });

  test("is standalone: no SQL evidence tables or drill anchors", () => {
    const html = renderSummary(fixture());
    expect(html).not.toContain("pg_stat_statements");
    expect(html).not.toContain("#txid");
    expect(html).toContain("At a glance");
  });
});

describe("renderOrgIndex", () => {
  test("one row per org, linking its own index, with project counts + rollup", () => {
    const html = renderOrgIndex(
      [
        { name: "ErfiCorp", dir: "erficorp", projects: 3, high: 1, med: 2, low: 4, errors: 0 },
        { name: "Side Org", dir: "side-org", projects: 1, high: 0, med: 0, low: 1, errors: 1 },
      ],
      "2026-07-03T00:00:00Z",
    );
    expect(html).toContain('href="erficorp/index.html"');
    expect(html).toContain("ErfiCorp");
    expect(html).toContain("2 organizations");
    expect(html).toContain("4 projects");
    expect(html).toContain("1 / 2 / 4");
    expect(html).toContain('class="lvl ERROR">1</span>'); // Side Org error count
  });
});

describe("renderIndex", () => {
  test("links each project with status + findings counts", () => {
    const html = renderIndex(
      [
        {
          name: "proj-a",
          ref: "aaa",
          status: "ACTIVE_HEALTHY",
          high: 0,
          med: 2,
          low: 5,
          dir: "aaa",
        },
        {
          name: "proj-b",
          ref: "bbb",
          status: "INACTIVE",
          high: 0,
          med: 0,
          low: 0,
          dir: "bbb",
          error: "unreachable",
        },
      ],
      "2026-07-02T00:00:00Z",
    );
    expect(html).toContain('href="aaa/report.html"');
    expect(html).toContain("proj-a");
    expect(html).toContain("0 / 2 / 5");
    expect(html).toContain("unreachable"); // failed project shows its error
    expect(html).toContain("2 projects");
  });

  test("no-PAT rows render a neutral status, not a red 'unknown' badge", () => {
    const html = renderIndex(
      [{ name: "cust-db", ref: "ccc", status: "unknown", high: 1, med: 0, low: 3, dir: "ccc" }],
      "2026-07-02T00:00:00Z",
    );
    expect(html).not.toContain('class="badge bad">unknown'); // no misleading red badge
    expect(html).toContain("1 / 0 / 3");
  });

  test("rows are sorted worst-first (errors, then high/med/low, then name)", () => {
    const html = renderIndex(
      [
        { name: "clean", ref: "a", status: "ACTIVE_HEALTHY", high: 0, med: 0, low: 1, dir: "a" },
        { name: "hot", ref: "b", status: "ACTIVE_HEALTHY", high: 3, med: 0, low: 0, dir: "b" },
        { name: "broken", ref: "c", status: "?", high: 0, med: 0, low: 0, dir: "c", error: "x" },
        { name: "warm", ref: "d", status: "ACTIVE_HEALTHY", high: 0, med: 4, low: 0, dir: "d" },
      ],
      "2026-07-02T00:00:00Z",
    );
    const order = ["broken", "hot", "warm", "clean"].map((n) => html.indexOf(`>${n}</a>`));
    // every name present and in strictly increasing document position
    expect(order.every((p) => p >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((x, y) => x - y));
  });
});

describe("trend source label + EBS caveat", () => {
  function withTrends(source: Analysis["meta"]["trendSource"], titles: string[]): Analysis {
    const a = fixture();
    a.meta.trendSource = source;
    a.trends = titles.map((title) => ({
      title,
      unit: "%",
      points: [
        { t: 1, v: 10 },
        { t: 2, v: 20 },
      ],
    }));
    return a;
  }

  test("labels a Prometheus/Grafana source and omits the EBS note when EBS panels exist", () => {
    const html = render(withTrends("prometheus", ["CPU utilization (%)", "EBS IOPS balance (%)"]));
    expect(html).toContain("Source: from Prometheus/Grafana.");
    expect(html).not.toContain("CloudWatch-scraping Prometheus");
  });

  test("labels the history store and shows the EBS caveat when EBS panels are absent", () => {
    const html = render(withTrends("store", ["CPU utilization (%)", "Memory used (%)"]));
    expect(html).toContain("Source: from the metrics history store");
    expect(html).toContain("CloudWatch-scraping Prometheus");
  });

  test("imported trends are labelled but do NOT get the CloudWatch/EBS caveat", () => {
    const html = render(withTrends("import", ["Custom metric"]));
    expect(html).toContain("Source: from imported series");
    expect(html).not.toContain("CloudWatch-scraping Prometheus");
  });

  test("no trends -> no Resource snapshot section at all", () => {
    const html = render(fixture({ trends: [] }));
    expect(html).not.toContain("Resource snapshot");
  });

  test("no trends but a recorded 'trends' collection error -> section stays, names why", () => {
    // Measured on a live report: an expired Grafana session cookie (or a
    // profile region with no Grafana entry) skipped trends silently - the
    // Resource snapshot section vanished entirely, with the actual reason
    // buried in the unrelated Collection notes table further down the page.
    const html = render(
      fixture({
        trends: [],
        errors: [
          {
            source: "trends",
            message:
              "datasource redirected (HTTP 302 to SSO login) - the session cookie/token is missing or expired for this datasource - trends skipped",
          },
        ],
      }),
    );
    expect(html).toContain("Resource snapshot");
    expect(html).toContain("session cookie/token is missing or expired");
  });
});

describe("finding-card formatting", () => {
  test("UI:/API: markers render as a labelled fsteps list, not inline prose", () => {
    const a = fixture();
    // network_restrictions_open carries trailing "UI: ... API: ..." markers.
    a.security = {
      auth: null,
      networkRestrictions: { config: { dbAllowedCidrs: ["0.0.0.0/0"] } },
      sslEnforcement: null,
    } as unknown as typeof a.security;
    const html = render(a);
    expect(html).toContain("ul class=fsteps");
    expect(html).toContain("<span class=fstep>UI</span>");
    expect(html).toContain("<span class=fstep>API</span>");
    // the API endpoint is monospaced inside the API step, not left inline in prose
    expect(html).toMatch(/<span class=fstep>API<\/span> <code>[^<]*network-restrictions\/apply/);
  });

  test("backtick spans in finding text become <code>", () => {
    const a = fixture();
    // cache_hit_low remediation references `supabase inspect db cache` in howToVerify
    a.sql.cacheHitPct = 50;
    a.sql.cacheBlocksAccessed = 10_000_000;
    a.sql.tableStatsResetAge = "30 days";
    const html = render(a);
    expect(html).toContain("<code>supabase inspect db cache</code>");
  });
});

describe("horizon-blocker section is about blockers", () => {
  test("a backend at xmin_age 0 does not conjure the section", () => {
    // Measured on a live fleet: every healthy project has active backends whose
    // snapshot xmin equals the current XID. They hold nothing back.
    const a = fixture();
    a.sql.xminHolders = [
      { pid: 3039111, backend_type: "client backend", state: "active", xmin_age: 0, xid_age: null },
    ];
    expect(render(a)).not.toContain('id="xmin"');
  });

  test("a backend with a real hold does", () => {
    const a = fixture();
    a.sql.xminHolders = [{ pid: 42, xmin_age: 300_000_000, xid_age: null }];
    const html = render(a);
    expect(html).toContain('id="xmin"');
    expect(html).toContain("42");
  });
});

describe("sweepOutcome", () => {
  test("unreachable DB reads PARTIAL and carries the reason as the index row error", () => {
    const a = fixture();
    a.errors = [{ source: "sql:dbSize", message: "address not in tenant allow_list" }];
    const o = sweepOutcome(a);
    expect(o.head(3)).toStartWith("PARTIAL - SQL unreachable (address not in tenant allow_list)");
    expect(o.head(3)).toContain("3 findings");
    expect(o.row.error).toBe("SQL unreachable: address not in tenant allow_list");
  });

  test("reachable DB keeps the plain ok line and no row error", () => {
    const o = sweepOutcome(fixture());
    expect(o.head(1)).toBe("ok - 1 finding");
    expect(o.row.error).toBeUndefined();
  });
});

const GIB = 1024 ** 3;

/**
 * Fill the five support-sweep planes (work-pg-analyser#61) with shapes captured
 * on throwaway PG 17 containers (see the detector tests), enough for each
 * detector's finding to fire and its drill-down to render. Made-up names.
 */
function addSweepPlanes(a: Analysis): void {
  const s = a.sql;
  const logCoverage = { method: "grep" as const, files: 2, bytesScanned: 32_000_000 };
  s.collationDb = [
    {
      database: "app",
      is_current: true,
      provider: "c",
      locale: "en_US.utf8",
      recorded: "2.31",
      actual: "2.36",
      in_recovery: false,
    },
    {
      database: "template1",
      is_current: false,
      provider: "c",
      locale: "en_US.utf8",
      recorded: "2.36",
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
  s.collationObjects = [
    {
      collation: "pg_catalog.en_US",
      provider: "c",
      recorded: "2.31",
      actual: "2.36",
      indexes: 1,
      btree_indexes: 1,
      unique_indexes: 0,
      other_objects: 1,
      sample: "public.docs_title_idx",
      total_mismatched: 1,
      total_with_dependents: 1,
    },
  ];
  s.collationDefaultIndexes = [
    {
      index: "public.docs_pkey",
      table: "public.docs",
      am: "btree",
      is_unique: true,
      bytes: 1_000_000,
      total: 2,
      total_btree: 2,
      total_unique: 1,
    },
    {
      index: "public.docs_title_idx",
      table: "public.docs",
      am: "btree",
      is_unique: false,
      bytes: 500_000,
      total: 2,
      total_btree: 2,
      total_unique: 1,
    },
  ];
  s.collationLog = {
    databaseWarnings: 2,
    collationWarnings: 1,
    noActualVersion: 0,
    databases: [{ name: "app", count: 2 }],
    collations: [{ name: "en_US", count: 1 }],
    versions: [{ scope: "database", recorded: "2.31", actual: "2.36" }],
    firstDay: "2026-07-01",
    lastDay: "2026-07-01",
    coverage: logCoverage,
  };
  s.corruptionLog = {
    total: 6,
    families: [
      {
        id: "uncommitted_xmin",
        count: 4,
        first: "2026-07-01 05:48:01",
        last: "2026-07-01 09:00:00",
      },
      { id: "clog_access", count: 2, first: "2026-07-01 05:49:53", last: "2026-07-01 05:49:53" },
    ],
    days: [{ day: "2026-07-01", count: 6 }],
    codes: [{ code: "XX001", count: 4 }],
    relations: [{ name: "public.t6", count: 4 }],
    coverage: logCoverage,
  };
  s.configState = [
    {
      name: "max_connections",
      setting: "240",
      unit: null,
      source: "configuration file",
      boot_val: "100",
      pending_restart: true,
      context: "postmaster",
    },
    {
      name: "shared_buffers",
      setting: "524288",
      unit: "8kB",
      source: "configuration file",
      boot_val: "16384",
      pending_restart: true,
      context: "postmaster",
    },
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
  s.fileSettings = [
    {
      seqno: 2,
      file: "postgresql.conf",
      line: 65,
      name: "max_connections",
      setting: "100",
      applied: false,
      error: "setting could not be applied",
    },
  ];
  s.sizeGap = [
    {
      db_bytes: 40 * GIB,
      relation_bytes: 35 * GIB,
      relations: 245,
      other_tablespace_relations: 0,
    },
  ];
  s.orphanFiles = [
    {
      dir_files: 343,
      temp_files: 0,
      orphan_files: 2,
      orphan_filenodes: 2,
      orphan_bytes: 129_351_680,
      orphan_oldest: "2026-07-01 05:51:24+00",
      orphan_newest: "2026-07-01 05:51:24+00",
      orphan_top: "999999 64675840 bytes, 999998.1 64675840 bytes",
      other_files: 1,
      other_bytes: 4096,
      other_top: "pgrn0001 4096 bytes",
      rewrites_running: 0,
    },
  ];
  // 10 days of counters before the fixture's collectedAt: 54% member misses at 3M reads a day.
  const reset = "2026-06-22 00:00:00.000000+00";
  s.slru = [
    {
      name: "multixact_member",
      blks_hit: 25_000_000,
      blks_read: 30_000_000,
      blks_zeroed: 21_000,
      blks_written: 20_000,
      stats_reset: reset,
    },
    {
      name: "multixact_offset",
      blks_hit: 40_000_000,
      blks_read: 20_000_000,
      blks_zeroed: 12_000,
      blks_written: 11_000,
      stats_reset: reset,
    },
    {
      name: "transaction",
      blks_hit: 9_000_000_000,
      blks_read: 5,
      blks_zeroed: 100,
      blks_written: 90,
      stats_reset: reset,
    },
  ];
  s.fkParentUpdates = [
    {
      schema: "public",
      table: "public.accounts",
      child_tables: 3,
      updates: 2_500_000,
      hot_updates: 2_400_000,
      live_rows: 21_700,
    },
  ];
}

/**
 * Synthetic "kitchen sink": every data-gated evidence section populated, so one
 * render exercises (nearly) every section id the report can emit. All names are
 * made up.
 */
function kitchenSink(): Analysis {
  const a = fixture({
    trends: [
      {
        title: "CPU utilisation (%)",
        unit: "%",
        points: [
          { t: 1_780_000_000, v: 12 },
          { t: 1_780_086_400, v: 18 },
        ],
      },
      { title: "Disk used (%)", unit: "%", points: [{ t: 1_780_086_400, v: 41 }] },
    ],
    security: {
      networkRestrictions: { config: { dbAllowedCidrs: ["0.0.0.0/0"] } },
      sslEnforcement: { currentConfig: { database: false } },
      auth: { mailer_autoconfirm: true, password_min_length: 6, jwt_exp: 7200 },
    } as unknown as Analysis["security"],
    functions: [{ id: "f1", slug: "hello-fn", status: "ACTIVE" }] as Analysis["functions"],
    functionStats: [
      {
        slug: "hello-fn",
        requests: 120,
        success: 118,
        clientErr: 1,
        serverErr: 1,
        avgExecMs: 40,
        maxExecMs: 900,
      },
    ] as Analysis["functionStats"],
    buckets: [{ id: "b1", name: "avatars", public: true }] as Analysis["buckets"],
    errors: [
      { source: "sql:bloat", message: "boom" },
      { source: "sql:somethingElse", message: "boom" },
    ],
  });
  a.advisors.security = [
    { name: "rls_disabled_in_public", title: "RLS Disabled", level: "ERROR", detail: "t" },
  ];
  const s = a.sql;
  const q = "SELECT a_column, b_column FROM app_schema.some_table WHERE id = $1";
  s.topStatements = Array.from({ length: 7 }, (_, i) => ({
    total_ms: 5000 - i * 100,
    calls: 10 + i,
    pct: 30 - i,
    query: `${q} -- variant ${i}`,
    queryid: 100 + i,
  }));
  s.topByCalls = [{ calls: 9000, pct_calls: 70.1, total_ms: 1200, query: q, queryid: 1 }];
  s.queryIoStats = [{ query: q, queryid: 1, calls: 10, mean_ms: 5, temp_written: "1 MB" }];
  s.topByWal = [{ query: q, queryid: 1, wal: "3 MB", wal_bytes: 3_000_000 }];
  s.jitTopStatements = [{ query: q, queryid: 1, jit_ms: 30, total_ms: 60, jit_pct: 50 }];
  s.trafficProfile = [{ table: "app.t1", reads: 10, writes: 900, ratio: 0.01 }];
  s.rlsPolicies.push({ table: "app.t2", policyname: "p2", cmd: "ALL", unwrapped_auth: false });
  s.rlsUnindexed = [{ schema: "app", table: "app.t2", column: "owner_id" }];
  s.rlsPolicyDeps = [{ table: "app.t2", policy: "p2", dep: "app.t3", dep_rls: true }];
  s.biggestTables = [{ schema: "app", table: "app.t1", size: "2 GB", total_bytes: 2e9 }];
  s.indexStats = [{ schema: "app", table: "app.t1", index: "t1_idx", size: "1 MB", scans: 0 }];
  s.duplicateIndexes = [{ schema: "app", indexes: "a_idx, b_idx", size: "1 MB" }];
  s.seqScanHeavy = [{ schema: "app", table: "app.t1", seq_scan: 5000, idx_scan: 2 }];
  s.fkUnindexed = [{ schema: "app", table: "app.t2", constraint: "fk1", definition: "d" }];
  s.invalidIndexes = [{ schema: "app", index: "bad_idx", table: "app.t1" }];
  s.managedNoPk = [{ schema: "auth", table: "auth.thing" }];
  s.visibilityMap = [{ schema: "app", table: "app.t1", pct_all_visible: 3 }];
  s.bloatExact = [{ name: "app.t1", reclaimable: "10 MB", reclaimable_bytes: 1e7 }];
  s.tableIoStats = [{ schema: "app", table: "app.t1", heap_hit_pct: 80, toast_hit_pct: 20 }];
  s.deadTuples = [{ schema: "app", table: "app.t1", dead: 50000, overdue: true }];
  s.neverVacuumed = [{ schema: "app", table: "app.t4", rows: 20000 }];
  s.hotUpdates = [{ schema: "app", table: "app.t1", hot_pct: 2, updates: 90000 }];
  s.tableChurn = [
    {
      schema: "app",
      table: "app.t1",
      live_rows: 21700,
      inserts: 20000,
      updates: 1940000,
      hot_updates: 1700000,
      deletes: 0,
      total_bytes: 40000000,
      writes_per_row: 90.3,
    },
  ];
  s.autovacuumDisabled = [
    {
      schema: "app",
      table: "app.t1",
      total_bytes: 240 * 1024 * 1024,
      main_off: true,
      toast_off: false,
      dead_rows: 30000,
      autovacuum_at: 12050,
    },
  ];
  s.sessionTimeouts = [
    {
      scope: "database",
      name: "transaction_timeout",
      role: null,
      role_can_login: null,
      value: "5s",
      value_ms: 5000,
    },
  ];
  s.notifyQueue = [{ queue_usage: 0.62, max_pages: "1048576", block_size: "8192" }];
  s.timeoutRisk = [
    {
      queryid: "9",
      role: "api_role",
      calls: 1800,
      mean_ms: 44100,
      max_ms: 48200,
      timeout_ms: 60000,
      timeout_src: "role",
      rpc_fn: null,
      query: "select app.refresh_events()",
    },
  ];
  s.txidWraparound = [{ table: "app.t1", xid_age: 1_700_000_000, remaining: 400_000_000 }];
  s.databaseFreezeAge = [{ datname: "postgres", xid_age: 1_700_000_000, remaining: 4e8 }];
  s.multixactWraparound = [{ schema: "app", table: "app.t1", mxid_age: 9e8 }];
  s.sequenceExhaustion = [{ schema: "app", sequence: "app.t1_id_seq", pct: 91 }];
  s.replicationSlots = [{ slot_name: "slot_a", slot_type: "logical", xmin_age: 5 }];
  s.preparedXacts = [{ gid: "g1", database: "postgres", xid_age: 100 }];
  s.checkpointer = [{ timed: 10, requested: 90 }];
  s.ioByBackend = [{ backend_type: "client backend", reads: 10, writes: 2 }];
  s.walArchiving = [{ archive_mode: "on", archived_count: 5, last_archived_wal: "0001" }];
  s.roleStats = [{ role: "authenticator", active: 3, limit: 60 }];
  s.longRunning = [{ pid: 1, duration: "00:10:00", query: "select 1" }];
  s.locks = [{ pid: 2, relation: "app.t1", mode: "AccessExclusiveLock", query: "alter" }];
  s.lockWave = {
    coverage: {
      from: "2026-07-01T00:00:00Z",
      to: "2026-07-01T01:00:00Z",
      files: 1,
      bytesScanned: 9,
    },
    buckets: [
      {
        minute: "2026-07-01T00:10",
        waiting: 4,
        maxWaitMs: 900,
        acquired: 4,
        cancelsLock: 0,
        cancelsStmt: 0,
        cancelsUser: 0,
        deadlocks: 0,
      },
    ],
    topRelations: [],
    samples: [],
  };
  s.blocking = [{ blocked_pid: 3, blocking_pid: 2, blocked_query: "a", blocking_query: "b" }];
  s.authAudit = [{ total_users: 100, confirmed_users: 90, active_30d: 40 }];
  s.authMfa = [{ mfa_users: 4 }];
  s.extensions = [{ name: "pg_cron", installed: "1.6" }];
  s.cronJobs = [
    { jobname: "nightly", schedule: "0 3 * * *", active: true, failed_runs: 0, runs_7d: 7 },
  ];
  s.hbaRules = [{ type: "host", address: "10.0.0.0/8", user_name: "all", auth_method: "trust" }];
  addSweepPlanes(a);
  return a;
}

describe("body order follows NAV_GROUPS", () => {
  const body = (html: string): string => html.slice(html.indexOf("<main"));
  const ids = (html: string): string[] =>
    [
      ...body(html).matchAll(
        /<h2 id="([^"]+)"|<details open id="([^"]+)"|<div class=narrative id="([^"]+)"/g,
      ),
    ].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
  const mapOrder = NAV_GROUPS.flatMap((g) => [...g.ids] as string[]);

  test("section anchors appear in the body in NAV_GROUPS order", () => {
    for (const a of [kitchenSink(), fixture()]) {
      const got = ids(render(a));
      expect(got.length).toBeGreaterThan(10);
      expect(got).toEqual(mapOrder.filter((id) => got.includes(id)));
    }
    // The kitchen sink renders (nearly) every section the map knows.
    // Sections that render only when their own data or finding is present
    // (standbys seen or a replica probed; a lock-table finding fired).
    const conditional = new Set(["replicas", "lockcapacity"]);
    const sinkIds = ids(render(kitchenSink()));
    expect(mapOrder.filter((id) => !sinkIds.includes(id) && !conditional.has(id))).toEqual([]);
  });

  test("each non-empty group gets one visible body heading, in map order, before its sections", () => {
    const html = render(kitchenSink());
    const b = body(html);
    const heads = [...b.matchAll(/<h1 class=ghead[^>]*>([^<]*)<\/h1>/g)].map((m) =>
      (m[1] ?? "").replaceAll("&amp;", "&"),
    );
    expect(heads).toEqual(NAV_GROUPS.map((g) => g.label));
    // Every group's first rendered section comes after its heading and before
    // the next group's heading.
    NAV_GROUPS.forEach((g, i) => {
      const at = b.indexOf(`>${g.label.replaceAll("&", "&amp;")}</h1>`);
      const next = NAV_GROUPS[i + 1];
      const end = next ? b.indexOf(`>${next.label.replaceAll("&", "&amp;")}</h1>`) : b.length;
      for (const id of g.ids) {
        const p = b.indexOf(`id="${id}"`);
        if (p === -1) continue;
        expect({ id, inside: p > at && p < end }).toEqual({ id, inside: true });
      }
    });
  });

  test("an empty group renders no body heading", () => {
    const overlay: Overlay = {
      hide: new Set(["functions", "storage", "auth", "cron", "apivol"]),
      notes: {},
    };
    const b = body(render(fixture(), { overlay }));
    expect(b).not.toContain(">Platform services</h1>");
    expect(body(render(fixture()))).toContain(">Platform services</h1>");
  });

  test("no detail lost: section ids, table rows, findings and charts match the pre-regroup render", () => {
    // Golden counts recorded from the renderer before the body was regrouped
    // (commit c32cb68) for this exact fixture. Reordering and restyling must
    // not change any of them.
    const html = render(kitchenSink(), {});
    const b = body(html);
    expect([...ids(html)].sort()).toEqual(KITCHEN_SINK_IDS);
    expect((b.match(/<tr[\s>]/g) ?? []).length).toBe(KITCHEN_SINK_COUNTS.tr);
    expect((b.match(/class="finding /g) ?? []).length).toBe(KITCHEN_SINK_COUNTS.findings);
    expect((b.match(/<svg[\s>]/g) ?? []).length).toBe(KITCHEN_SINK_COUNTS.svg);
    expect((b.match(/more rows<\/p>/g) ?? []).length).toBe(KITCHEN_SINK_COUNTS.moreRows);
  });
});
// Recorded at c32cb68 (before the body regroup) by rendering kitchenSink().
const KITCHEN_SINK_IDS = [
  "adv-perf",
  "adv-sec",
  "apivol",
  "auth",
  "avdisabled",
  "bloat",
  "bloatexact",
  "blocking",
  "calls",
  "capabilities",
  "checkpointer",
  "collation",
  "config",
  "configstate",
  "connections",
  "corruptionlog",
  "cron",
  "deadtuples",
  "dupidx",
  "evidence",
  "extensions",
  "findings",
  "fkunindexed",
  "functions",
  "hba",
  "healthy",
  "hotupdates",
  "infra",
  "invalididx",
  "iobackend",
  "jit",
  "locks",
  "lockwave",
  "longrunning",
  "managednopk",
  "metrics",
  "multixact",
  "nevervacuumed",
  "notes",
  "notifyq",
  "outliers",
  "pooler",
  "queryio",
  "rls",
  "rlsdeps",
  "rlsunindexed",
  "roles",
  "seccfg",
  "seqscan",
  "sequences",
  "sesstimeouts",
  "sizegap",
  "slots",
  "slru",
  "storage",
  "summary",
  "tablechurn",
  "tableio",
  "tables",
  "timeoutrisk",
  "traffic",
  "trends",
  "txid",
  "unused",
  "visibilitymap",
  "walarchiving",
  "walbystatement",
  "xmin",
];
const KITCHEN_SINK_COUNTS = { tr: 196, findings: 42, svg: 8, moreRows: 1 };

describe("support-sweep drill sections (work-pg-analyser#61)", () => {
  const present = (html: string, id: string): boolean => html.includes(`<details open id="${id}">`);
  /** The HTML of one drill section ("" when absent). */
  const sectionOf = (html: string, id: string): string => {
    const at = html.indexOf(`<details open id="${id}">`);
    return at === -1 ? "" : html.slice(at, html.indexOf("</details>", at));
  };
  // The row text each section must carry (so a rename or a dropped plane fails here).
  const ROWS: Record<(typeof SWEEP_SECTION_IDS)[number], string[]> = {
    collation: [
      "MISMATCH",
      "not tracked",
      "pg_catalog.en_US",
      "public.docs_pkey",
      "2 database-level warning lines",
    ],
    corruptionlog: [
      "uncommitted xmin N needs to be frozen",
      "could not access status of transaction N",
      "XX001",
      "public.t6",
    ],
    configstate: [
      "max_connections",
      "shared_buffers",
      "postgresql.conf",
      "setting could not be applied",
    ],
    sizegap: [
      "pg_database_size",
      "Not accounted for by any relation",
      "13% of the database",
      "999999",
      "pgrn0001",
    ],
    slru: ["multixact_member", "54.5", "public.accounts"],
  };

  test("absent from a report whose planes are empty", () => {
    const html = render(fixture());
    for (const id of SWEEP_SECTION_IDS) expect(present(html, id)).toBe(false);
  });

  test("absent when the planes hold only healthy rows: no finding cites them", () => {
    const a = fixture();
    const s = a.sql;
    s.collationDb = [
      {
        database: "app",
        is_current: true,
        provider: "c",
        locale: "en_US.utf8",
        recorded: "2.36",
        actual: "2.36",
        in_recovery: false,
      },
    ];
    s.configState = [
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
    s.sizeGap = [
      {
        db_bytes: 84_743_859,
        relation_bytes: 84_582_400,
        relations: 245,
        other_tablespace_relations: 0,
      },
    ];
    s.slru = [
      {
        name: "multixact_member",
        blks_hit: 1_000_000,
        blks_read: 0,
        blks_zeroed: 0,
        blks_written: 0,
        stats_reset: "2026-06-22 00:00:00.000000+00",
      },
    ];
    const html = render(a);
    for (const id of SWEEP_SECTION_IDS) expect(present(html, id)).toBe(false);
  });

  test("each section renders its rows, once, with balanced tags; the finding card links to it", () => {
    const html = render(kitchenSink()).replace(/<wbr>/g, "");
    expect(tagBalance(html)).toBe(true);
    for (const id of SWEEP_SECTION_IDS) {
      expect({ id, n: html.split(`id="${id}"`).length - 1 }).toEqual({ id, n: 1 });
      expect({ id, linked: html.includes(`<a href="#${id}">Evidence`) }).toEqual({
        id,
        linked: true,
      });
      const section = sectionOf(html, id);
      for (const text of ROWS[id])
        expect({ id, text, found: section.includes(text) }).toEqual({ id, text, found: true });
    }
  });

  test("a finding's evidence link never points past the sections that render", () => {
    // Every Evidence anchor of the sink resolves to an element id in the page.
    const html = render(kitchenSink());
    for (const m of html.matchAll(/<a href="#([\w-]+)">Evidence/g)) {
      const id = m[1] ?? "";
      expect({ id, n: html.split(`id="${id}"`).length - 1 }).toEqual({ id, n: 1 });
    }
  });

  test("planes render only the tables they hold", () => {
    // Only the server-log summaries: no database table, no scan table.
    const a = fixture();
    a.sql.collationLog = kitchenSink().sql.collationLog;
    const log = sectionOf(render(a), "collation");
    expect(log).toContain("Server log, read from");
    expect(log).not.toContain("Databases: the collation version");
    expect(log).not.toContain("none found");
    // Only the size gap: the file scan is named as not collected, never an empty table.
    const b = fixture();
    b.sql.sizeGap = kitchenSink().sql.sizeGap;
    const gap = sectionOf(render(b), "sizegap");
    expect(gap).toContain("pg_database_size");
    expect(gap).toContain("needs pg_ls_dir");
    expect(gap).not.toContain("File scan of the database directory");
    expect(gap).not.toContain("none found");
  });

  test("values from the database are escaped", () => {
    const a = kitchenSink();
    a.sql.corruptionLog!.relations[0]!.name = "<img src=x onerror=alert(1)>";
    a.sql.fileSettings[0]!.file = "<script>alert(2)</script>";
    a.sql.collationObjects[0]!.sample = "<b>idx</b>";
    const html = render(a);
    for (const raw of ["<img src=x", "<script>alert(2)", "<b>idx</b>"])
      expect(html).not.toContain(raw);
    expect(html).toContain("&lt;img src=x");
  });

  test("grouped in the contents: platform sections beside config, maintenance ones beside wraparound", () => {
    const groupOf = (id: string) =>
      NAV_GROUPS.find((g) => (g.ids as readonly string[]).includes(id))?.label;
    expect(groupOf("collation")).toBe("Platform & config");
    expect(groupOf("configstate")).toBe("Platform & config");
    expect(groupOf("sizegap")).toBe("Platform & config");
    expect(groupOf("slru")).toBe("Maintenance");
    expect(groupOf("corruptionlog")).toBe("Maintenance");
    const html = render(kitchenSink());
    const side = html.match(/<nav class=rnav[\s\S]*?<\/nav>/)?.[0] ?? "";
    const print = html.match(/<nav class=ptoc[\s\S]*?<\/nav>/)?.[0] ?? "";
    for (const id of SWEEP_SECTION_IDS) {
      expect(side).toContain(`href="#${id}"`);
      expect(print).toContain(`href="#${id}"`);
    }
  });
});

describe("read replicas section", () => {
  test("absent without standbys or probed replicas; hidden walsenders alone do not conjure it", () => {
    expect(render(fixture())).not.toContain('id="replicas"');
    const a = fixture();
    a.sql.replicationStandbys = [{ application_name: "walreceiver", state: null }];
    expect(render(a)).not.toContain('id="replicas"');
  });

  test("standbys from the primary and a probed replica render, and the card links to it", () => {
    const a = fixture();
    a.sql.replicationStandbys = [
      {
        application_name: "walreceiver",
        state: "streaming",
        sync_state: "async",
        slot_type: null,
        replay_lag_s: 90,
        behind_bytes: 1000,
        unsent_bytes: 0,
        unflushed_bytes: 0,
        unreplayed_bytes: 1000,
        reply_age_s: 2,
      },
    ];
    a.sql.replicaGucs = [
      { name: "max_connections", setting: "100", unit: null, source: "configuration file" },
    ];
    a.replicas = [
      {
        label: "replica-1",
        host: "replica.example.test:5432",
        collectedAt: "2026-12-03T00:00:00Z",
        inRecovery: true,
        serverVersion: "17.11",
        paused: true,
        startupWait: "IPC:RecoveryPause",
        sampleGapMs: 3000,
        samples: [
          { receiveLsn: "0/970E830", replayLsn: "0/970E7F8", replayTsAgeS: 1 },
          { receiveLsn: "0/970E830", replayLsn: "0/970E7F8", replayTsAgeS: 4 },
        ],
        conflicts: null,
        stats: null,
        settings: [
          { name: "max_connections", setting: "50", unit: null, source: "default", bootVal: "100" },
        ],
        errors: [],
      },
    ];
    const html = render(a);
    expect(html).toContain('id="replicas"');
    expect(html).toContain("Read replicas");
    expect(html).toContain("replica-1");
    expect(html).toContain("IPC:RecoveryPause");
    expect(html).toContain("56 B"); // received but not replayed
    expect(html).toContain("1m30s"); // the standby's replay lag
    expect(html).toContain("replay is paused on replica-1");
    expect(html).toContain('href="#replicas"');
  });
});
