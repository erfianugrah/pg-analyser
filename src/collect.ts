import { currentDbFlagged, parseCollationLog } from "./collation.ts";
import { detectEpisodes } from "./contention.ts";
import { nameCorruptionRelations, parseCorruptionLog } from "./corruptionlog.ts";
import { fetchDataApiUsage } from "./dataapi.ts";
import { parseFreezeLog } from "./freezelog.ts";
import { THRESHOLDS } from "./heuristics.ts";
import { parseLockLog } from "./locklog.ts";
import { parseLockTableLog } from "./locktable.ts";
import { type Logger, log } from "./log.ts";
import { Management } from "./management.ts";
import { parsePrometheus } from "./metrics.ts";
import { fetchIncidentSeries, fetchTrends } from "./prometheus.ts";
import {
  collectReplicas,
  hiddenStandbyNote,
  REPLICA_GUCS_SQL,
  REPLICATION_STANDBYS_SQL,
  type ReplicaSource,
  replicaNotes,
} from "./replicas.ts";
import { parseRestartLog } from "./restartlog.ts";
import { isUnwrappedAuth } from "./rls.ts";
import { type Analysis, type DataApiPathUsage, MetricSample, type SqlRow } from "./schemas.ts";
import { collectSplinterLints } from "./splinter.ts";
import { logGrepQuery, logTailQuery, QUERIES, relationNamesQuery, withPgssSchema } from "./sql.ts";
import { ManagementSqlRunner, type SqlRunner } from "./sqlrunner.ts";
import { parseTimeoutLog } from "./stmttimeout.ts";
import { computeSyncStatus } from "./sync.ts";
import type { Transport } from "./transport.ts";

type CollectError = { source: string; message: string };

/** Collect every plane for a project into one validated Analysis object. */
export async function collect(
  ref: string,
  transport: Transport | null,
  version: string,
  opts: {
    prometheusUrl?: string;
    prometheusToken?: string;
    prometheusCookie?: string;
    prometheusMatcher?: string;
    trendDays?: number;
    incidentScanDays?: number;
    interval?: string;
    sqlRunner?: SqlRunner;
    syncCheck?: boolean;
    // No-PAT fallbacks: the human project name (from a --profile db entry) and
    // the AWS region (derived from the connstring). The Management API supplies
    // both in PAT mode; without it these are the only source, so a no-PAT
    // report can still show a real name/region instead of "ref (ref) - unknown".
    name?: string;
    region?: string;
    // Logger to use for this collection. Defaults to the process-wide `log`.
    // A multi-project sweep injects a quieter (warn-floor) logger so routine
    // per-plane INFO doesn't clutter the progress bar; single runs use info.
    logger?: Logger;
    // amcheck data-integrity checks (opt-in). false/undefined = off (default);
    // true = bt_index_check on app B-tree indexes (light, AccessShareLock);
    // "heap" = also verify_heapam over the biggest app tables (HEAVY - reads
    // every page). Requires superuser SQL + amcheck already installed; pg-analyser
    // never CREATEs the extension.
    amcheck?: boolean | "heap";
    // Read replicas to probe over their own connections (--replica-db-url;
    // work-pg-analyser#53). collect() closes them when the probe is done.
    replicas?: ReplicaSource[];
  } = {},
): Promise<Analysis> {
  // No-PAT mode: transport == null. No Supabase Management API at all - a
  // superuser SQL runner (--db-url) is then REQUIRED, advisors come from the
  // self-hosted splinter lints, trends from Grafana (if configured). Every
  // Management plane is skipped rather than attempted-and-401'd.
  const m = transport ? new Management(transport) : null;
  const noPat = m === null;
  const errors: CollectError[] = [];
  const startedAt = performance.now();
  const clog = (opts.logger ?? log).child({ ref, mode: noPat ? "no-pat" : "pat" });
  clog.info("collect start", { interval: opts.interval ?? "1day" });
  if (noPat && !opts.sqlRunner) {
    throw new Error(
      "no PAT (SUPABASE_ACCESS_TOKEN unset) and no superuser SQL runner: nothing to collect. " +
        "Provide a Personal Access Token, or a --db-url connstring for no-PAT db-url mode.",
    );
  }
  if (noPat) {
    errors.push({
      source: "management",
      message:
        "no PAT: Supabase Management API planes skipped (advisors via splinter, SQL via superuser --db-url, trends via Grafana if configured). Compute/disk provisioning, backups, pooler config, metrics and edge/API analytics are unavailable in this mode.",
    });
  }
  // Default SQL tier is the PAT read-only runner; --db-url injects a superuser
  // DirectSqlRunner. In no-PAT mode the injected superuser runner is the only
  // data source (guarded above).
  const runner: SqlRunner = opts.sqlRunner ?? new ManagementSqlRunner(m as Management, ref);
  // Timeframe for the analytics endpoints (API counts + edge-function stats).
  // The metrics scrape is point-in-time and SQL is cumulative-since-reset, so
  // this is the only query window Supabase lets us pick (max ~7 days).
  const interval = opts.interval ?? "1day";

  // Upstream sync check (on by default, soft-fail). Kicked off concurrently with
  // the plane fetches; computeSyncStatus never throws (offline -> skipped note).
  const syncP: Promise<Analysis["sync"]> =
    opts.syncCheck === false ? Promise.resolve(null) : computeSyncStatus();

  const safe = async <T>(source: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    const done = clog.time("plane", { source });
    try {
      const r = await fn();
      done({ ok: true });
      return r;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      done({ ok: false });
      const expectedAbsence = /(relation|schema) "[^"]+" does not exist/i.test(message);
      // A Grafana/Prometheus datasource that redirects to an SSO login
      // (expired/missing session cookie) or hands back an HTML login page is
      // simply UNAVAILABLE for this project, not a real failure (a profile
      // region that does not resolve never gets here: it is a ConfigError
      // before the sweep, see grafanaProfileProblems).
      // Still record it as a collection note (so the report shows trends were
      // skipped) but demote the log from WARN "plane failed" to a quiet INFO -
      // an expired cookie mid-sweep shouldn't read like something broke. Covers
      // BOTH Prometheus-backed planes sharing this auth path: "trends"
      // (fetchTrends) and "contention" (fetchIncidentSeries) - the same expired
      // cookie throws the identical message from either.
      const grafanaAuthUnavailable =
        (source === "trends" || source === "contention") &&
        /session cookie\/token is missing or expired|an HTML login page/i.test(message);
      if (expectedAbsence) {
        // Optional feature simply not present on this DB (pg_cron, storage, the
        // vector type, ... on a non-Supabase / extension-less database). The
        // finding + positive derivation already handle empty data, so this is a
        // debug log and NOT a collection note - surfacing "relation X does not
        // exist" in the report reads like a failure when nothing went wrong.
        clog.debug("plane absent", { source, error: message });
      } else if (grafanaAuthUnavailable) {
        const skipped = source === "trends" ? "trends skipped" : "contention scan skipped";
        errors.push({ source, message: `${message} - ${skipped}` });
        clog.info(skipped, { source, error: message });
      } else {
        errors.push({ source, message });
        clog.warn("plane failed", { source, error: message });
      }
      return fallback;
    }
  };

  // Run a Management-API plane, or return its fallback unchanged in no-PAT mode
  // (no transport -> the plane is simply absent, no error recorded per-plane).
  const mgmt = <T>(source: string, fn: (mm: Management) => Promise<T>, fallback: T): Promise<T> =>
    m ? safe(source, () => fn(m), fallback) : Promise.resolve(fallback);

  // project meta is required in PAT mode; in no-PAT mode there is no Management
  // API to read it from, so meta is derived from the ref + SQL tier instead.
  const project = m
    ? await m.project(ref).catch((err) => {
        throw new Error(`cannot read project ${ref}: ${err instanceof Error ? err.message : err}`);
      })
    : null;

  // A paused / not-yet-up project has no live database or metrics endpoint:
  // every SQL query hits a connection timeout (544) and the metrics scrape has
  // no service_role, so fanning out all ~19 DB-dependent planes just yields a
  // per-plane warn each (and burns the connection-timeout wall-clock). When a
  // PAT-mode project is not ACTIVE_HEALTHY, skip those planes and record ONE
  // note instead. Platform-metadata planes (config/backups/advisors/pooler)
  // don't need a live DB and are still collected. In no-PAT mode (project is
  // null) the superuser --db-url points at a live DB, so dbServing stays true.
  const dbServing = !project || project.status === "ACTIVE_HEALTHY";
  if (!dbServing) {
    errors.push({
      source: "database",
      message: `project status is ${project?.status} (not ACTIVE_HEALTHY): the database and metrics endpoint are not serving, so SQL diagnostics, the metrics scrape and per-function analytics were skipped. Platform metadata (config, backups, advisors) was still collected.`,
    });
    clog.warn("database not serving - skipping SQL + metrics planes", {
      status: project?.status,
    });
  }

  // Management planes that proxy the live database / running services also fail
  // on a paused project; gate them on dbServing too so an inactive project
  // emits no spurious per-plane warns. Static platform metadata planes (disk,
  // pgConfig, pooler, backups, advisors, ...) don't need a live DB and stay on
  // the plain `mgmt`.
  const mgmtLive = <T>(source: string, fn: (mm: Management) => Promise<T>, fallback: T) =>
    dbServing ? mgmt(source, fn, fallback) : Promise.resolve(fallback);

  // A backend that is UP but NOT ACCEPTING CONNECTIONS: a standby mid-recovery
  // (Postgres 57P03 cannot_connect_now / "the database system is not accepting
  // connections" / "Hot standby mode is disabled"), a restart/restore replaying
  // WAL, or startup/shutdown. Through Supabase's Supavisor pooler this same
  // state surfaces as EAUTHQUERY "connection to database not available" (the
  // pooler can't run its per-connection auth query against the offline tenant).
  // Transient - the DB is recovering, not misconfigured; every SQL plane would
  // otherwise fail identically at connect time.
  const isDbUnavailable = (msg: string): boolean =>
    /\bEAUTHQUERY\b|connection to database not available|not accepting connections|the database system is (starting up|shutting down|in recovery)|Hot standby mode is disabled|\b57P03\b|cannot_connect_now/i.test(
      msg,
    );

  // Superuser SQL preflight. In no-PAT / --db-url mode `dbServing` is derived
  // only from project status (a null project -> true), so a recovering backend
  // would let all ~40 SQL planes + splinter fan out and each fail identically
  // with the pooler's EAUTHQUERY - ~43 per-plane warns for one root cause. Probe
  // once with `select 1`; if the DB reports it is not accepting connections,
  // skip the SQL planes and record ONE note (the SQL-tier analogue of the
  // dbServing short-circuit for paused PAT-mode projects). A non-recovery error
  // (bad creds, network) is NOT masked - let the planes surface it individually.
  let sqlServing = dbServing;
  if (dbServing && runner.source === "superuser") {
    try {
      await runner.run("select 1");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isDbUnavailable(message)) {
        sqlServing = false;
        errors.push({
          source: "database",
          message:
            'the database is not accepting connections - it is recovering / restarting / restoring (Postgres 57P03 cannot_connect_now, surfaced through the pooler as EAUTHQUERY "connection to database not available"). SQL diagnostics and splinter advisors were skipped; retry once the project is ACTIVE_HEALTHY.',
        });
        clog.warn("database not accepting connections - skipping SQL planes", { error: message });
      } else {
        clog.debug("sql preflight probe failed (non-recovery); planes will surface it", {
          error: message,
        });
      }
    }
  }

  // Which superuser-only functions the --db-url role can execute. The tier flag
  // only says "a connstring was given"; the role inside it is often `postgres`,
  // which is denied pg_hba_file_rules and pg_read_file. Skip those planes with
  // ONE note instead of a warn per plane. A failed or empty probe leaves both
  // true, so an unexpected catalogue keeps the old attempt-and-note behaviour.
  let canHbaRules = true;
  let canReadFile = true;
  let canFileSettings = true;
  let canLsDir = true;
  if (sqlServing && runner.source === "superuser") {
    try {
      const row = (await runner.run(QUERIES.rolePrivileges))[0];
      if (row) {
        canHbaRules = row.hba_rules !== false;
        canReadFile = row.read_file !== false;
        canFileSettings = row.file_settings !== false;
        canLsDir = row.ls_dir !== false;
        if (!canHbaRules || !canReadFile || !canFileSettings || !canLsDir) {
          const skipped = [
            !canHbaRules ? "the pg_hba weak-auth check (pg_hba_file_rules)" : null,
            !canReadFile
              ? "server-log reads (lock waves, freeze and restart history; pg_read_file)"
              : null,
            !canFileSettings
              ? "the configuration-file check (pg_file_settings: file errors and pending values)"
              : null,
            !canLsDir
              ? "the data-directory file scan (orphan and non-relation files; pg_ls_dir)"
              : null,
          ].filter(Boolean);
          errors.push({
            source: "sqlPrivileges",
            message: `the --db-url role "${String(row.role)}" is not a superuser, so ${skipped.join(" and ")} were skipped; connect as supabase_admin for them`,
          });
        }
      }
    } catch (err) {
      clog.debug("privilege probe failed; superuser-only planes will be attempted", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Resolve where pg_stat_statements is installed before fanning out: hosted
  // Supabase puts it in `extensions`, self-hosted Postgres usually in
  // `public`. The pgss planes are schema-qualified, so a wrong schema
  // silently empties ALL of them via safe() (self-hosted DB, 2026-08-10: 251 pgss
  // rows present, topStatements empty). Probe once, rewrite, merge.
  let sqlQ: Record<keyof typeof QUERIES, string> = QUERIES;
  if (sqlServing) {
    const pgssRows = await safe("sql:pgssSchema", () => runner.run(QUERIES.pgssSchema), []);
    const first = pgssRows[0];
    const schema = first && typeof first.schema === "string" ? first.schema : undefined;
    sqlQ = { ...QUERIES, ...withPgssSchema(schema) };
  }

  // Read replicas (work-pg-analyser#53): each replica is probed over its own
  // connection while the primary's planes run (the two-sample gap overlaps);
  // the primary contributes its standby rows and, when replicas were given, its
  // own values of the settings the replicas are compared against.
  const replicasP = collectReplicas(opts.replicas ?? []);
  const standbysP = Promise.all([
    sqlServing
      ? safe("sql:replicationStandbys", () => runner.run(REPLICATION_STANDBYS_SQL), [])
      : Promise.resolve([]),
    sqlServing && opts.replicas?.length
      ? safe("sql:replicaGucs", () => runner.run(REPLICA_GUCS_SQL), [])
      : Promise.resolve([]),
  ]);

  const sql = (key: keyof typeof QUERIES) =>
    sqlServing ? safe(`sql:${key}`, () => runner.run(sqlQ[key]), []) : Promise.resolve([]);

  const [
    health,
    disk,
    diskUtil,
    diskAutoscale,
    pgConfig,
    pooler,
    backups,
    upgrade,
    authConfig,
    networkRestrictions,
    sslEnforcement,
    functions,
    buckets,
    perfAdvisors,
    secAdvisors,
    apiCounts,
    dataApiConfig,
    dataApiUsage,
    dbSizeRows,
    cacheHitRows,
    statsResetRows,
    tableStatsResetRows,
    pgSettings,
    topStatements,
    topByCalls,
    queryIoStats,
    unloggedTables,
    biggestTables,
    indexStats,
    duplicateIndexes,
    rlsUnindexed,
    seqScanHeavy,
    bloat,
    trafficProfile,
    tableIoStats,
    deadTuples,
    txidWraparound,
    databaseFreezeAge,
    multixactWraparound,
    sequenceExhaustion,
    neverVacuumed,
    fkUnindexed,
    dataApiGrants,
    invalidIndexes,
    managedNoPk,
    topByWal,
    visibilityMap,
    hotUpdates,
    tableChurn,
    timeoutRisk,
    vectorStatements,
    lockCapacity,
    lockRelations,
    predLocks,
    publicSchemaCreate,
    secdefTriggerFns,
    replicationSlots,
    preparedXacts,
    xminHolders,
    replicationXmin,
    antiWraparoundVacuums,
    rlsPolicies,
    rlsPolicyDeps,
    connections,
    roleStats,
    roleConfig,
    privilegedRoles,
    extensionAnonTables,
    rpcSerializationFns,
    longRunning,
    locks,
    blocking,
    storageUsage,
    extensions,
    unindexedVectors,
    vectorIndexes,
    bucketList,
    walArchiving,
    checksumFailures,
    hbaRules,
    fileSettings,
    configState,
    walDirSize,
    sizeGap,
    orphanFiles,
    authAudit,
    authMfa,
    metricsText,
  ] = await Promise.all([
    mgmtLive("health", (mm) => mm.health(ref), []),
    mgmt("disk", (mm) => mm.disk(ref), null),
    mgmtLive("diskUtil", (mm) => mm.diskUtil(ref), null),
    // Autoscale policy is static platform metadata (works on a paused project),
    // so plain mgmt() - it is null in no-PAT mode (no Management API).
    mgmt("diskAutoscale", (mm) => mm.diskAutoscale(ref), null),
    mgmt("pgConfig", (mm) => mm.pgConfig(ref), null),
    mgmt("pooler", (mm) => mm.pooler(ref), null),
    mgmt("backups", (mm) => mm.backups(ref), null),
    mgmtLive("upgrade", (mm) => mm.upgrade(ref), null),
    mgmt("authConfig", (mm) => mm.authConfig(ref), null),
    mgmt("networkRestrictions", (mm) => mm.networkRestrictions(ref), null),
    mgmtLive("sslEnforcement", (mm) => mm.sslEnforcement(ref), null),
    mgmt("functions", (mm) => mm.functions(ref), []),
    mgmtLive("buckets", (mm) => mm.buckets(ref), []),
    mgmt("advisors:performance", (mm) => mm.advisors(ref, "performance"), []),
    mgmt("advisors:security", (mm) => mm.advisors(ref, "security"), []),
    mgmt("apiCounts", (mm) => mm.apiCounts(ref, interval), []),
    // Data API surface (work-pg-analyser#15): exposed schemas and the extra
    // search path (#63) are config (works paused); per-path edge_logs usage is
    // a live logs read.
    mgmt("dataApiConfig", (mm) => mm.postgrestConfig(ref), null),
    mgmtLive(
      "dataApiUsage",
      (mm) => fetchDataApiUsage(mm, ref, THRESHOLDS.dataApiUsageDays),
      null as DataApiPathUsage[] | null,
    ),
    sql("dbSize"),
    sql("cacheHit"),
    sql("statsResetAge"),
    sql("tableStatsResetAge"),
    sql("pgSettings"),
    sql("topStatements"),
    sql("topByCalls"),
    sql("queryIoStats"),
    // Unlogged tables (relpersistence='u') - core catalog, both tiers.
    sql("unloggedTables"),
    sql("biggestTables"),
    sql("indexStats"),
    sql("duplicateIndexes"),
    sql("rlsUnindexed"),
    sql("seqScanHeavy"),
    sql("bloat"),
    sql("trafficProfile"),
    sql("tableIoStats"),
    sql("deadTuples"),
    sql("txidWraparound"),
    sql("databaseFreezeAge"),
    sql("multixactWraparound"),
    sql("sequenceExhaustion"),
    sql("neverVacuumed"),
    sql("fkUnindexed"),
    sql("dataApiGrants"),
    sql("invalidIndexes"),
    sql("managedNoPk"),
    sql("topByWal"),
    sql("visibilityMap"),
    sql("hotUpdates"),
    sql("tableChurn"),
    sql("timeoutRisk"),
    sql("vectorStatements"),
    sql("lockCapacity"),
    sql("lockRelations"),
    sql("predLocks"),
    sql("publicSchemaCreate"),
    sql("secdefTriggerFns"),
    sql("replicationSlots"),
    sql("preparedXacts"),
    sql("xminHolders"),
    sql("replicationXmin"),
    sql("antiWraparoundVacuums"),
    sql("rlsPolicies"),
    sql("rlsPolicyDeps"),
    sql("connections"),
    sql("roleStats"),
    sql("roleConfig"),
    sql("privilegedRoles"),
    sql("extensionAnonTables"),
    sql("rpcSerializationFns"),
    sql("longRunning"),
    sql("locks"),
    sql("blocking"),
    sql("storageUsage"),
    sql("extensions"),
    sql("unindexedVectors"),
    sql("vectorIndexes"),
    sql("bucketList"),
    sql("walArchiving"),
    // Checksum failures read from pg_stat_database - no superuser needed, runs
    // in both modes.
    sql("checksumFailures"),
    // pg_hba_file_rules requires a true superuser (supabase_admin); the PAT
    // read-only user is denied it (42501). Only attempt it on the superuser
    // SQL tier - otherwise it warns + records a note on every PAT run.
    runner.source === "superuser" && canHbaRules ? sql("hbaRules") : Promise.resolve([]),
    // pg_file_settings is superuser-only by default (docs, view-pg-file-settings):
    // same gate as hbaRules, including the rolePrivileges probe. configState
    // (pg_settings) needs no privilege and runs in both modes.
    runner.source === "superuser" && canFileSettings ? sql("fileSettings") : Promise.resolve([]),
    sql("configState"),
    // pg_ls_waldir() needs superuser / pg_monitor; the PAT read-only user lacks
    // it. Gate to the superuser tier so it never warns on a PAT run. (sql()
    // already no-ops when the preflight found the DB not accepting connections.)
    runner.source === "superuser" ? sql("walDirSize") : Promise.resolve([]),
    // The size gap is plain size functions (no privilege), so both tiers run it.
    // Its file-level view lists the data directory with pg_ls_dir / pg_stat_file,
    // superuser-only by default: gate on the tier and on the privilege probe.
    sql("sizeGap"),
    runner.source === "superuser" && canLsDir ? sql("orphanFiles") : Promise.resolve([]),
    sql("authAudit"),
    sql("authMfa"),
    transport && dbServing
      ? safe(
          "metrics",
          async () => {
            const res = await transport.metrics(ref);
            if (!res.ok) throw new Error(`metrics -> ${res.status}`);
            return await res.text();
          },
          null,
        )
      : Promise.resolve(null),
  ]);

  // Capture the FULL scrape - every family the endpoint serves, no curation.
  // The complete corpus is the product (node_exporter + postgres_exporter +
  // pgbouncer + supavisor + gotrue + realtime + postgREST + ...). The report
  // shows only endpoint availability + the sample count, and the history store
  // keeps everything so any metric is trendable / analyzable later. Nothing is
  // dropped at collection.
  const samples = metricsText ? parsePrometheus(metricsText).map((s) => MetricSample.parse(s)) : [];
  // Auth + schema for an auth'd datasource (Grafana proxy / auth'd Prometheus or
  // Prometheus). Flag-provided (opts) wins; else the PG_ANALYSER_PROMETHEUS_*
  // env. token = service-account bearer; cookie = browser session (SSO-fronted
  // Grafana); matcher = project-label template for a non-default scraper schema.
  const promUrl = opts.prometheusUrl ?? process.env.PG_ANALYSER_PROMETHEUS_URL;
  const promToken = opts.prometheusToken ?? process.env.PG_ANALYSER_PROMETHEUS_TOKEN;
  const promCookie = opts.prometheusCookie ?? process.env.PG_ANALYSER_PROMETHEUS_COOKIE;
  const promMatcher = opts.prometheusMatcher ?? process.env.PG_ANALYSER_PROMETHEUS_MATCHER;
  // Trend query window (days). Grafana/Prometheus is a TSDB, so this can be well
  // past the ~7-day analytics cap - the dashboards go to 90d. Profile/opts wins,
  // then PG_ANALYSER_TREND_DAYS, then 30. Not internal - just a knob, so it's config.
  const envDays = Number(process.env.PG_ANALYSER_TREND_DAYS);
  const trendDays =
    opts.trendDays && opts.trendDays > 0
      ? opts.trendDays
      : Number.isFinite(envDays) && envDays > 0
        ? envDays
        : 30;
  const trends = promUrl
    ? await safe(
        "trends",
        () =>
          fetchTrends(promUrl, trendDays, ref, {
            token: promToken,
            cookie: promCookie,
            matcher: promMatcher,
            // One bad panel (a metric family this datasource doesn't have, a
            // malformed query) no longer aborts every other panel's otherwise-
            // good data - queryWindow isolates it and calls this instead. Log
            // it (visible in the CLI, not silently dropped) and record it as a
            // collection note so the report names which panel and why.
            onPanelError: (panel, message) => {
              clog.warn("trend panel failed", { panel, error: message });
              errors.push({ source: "trends", message });
            },
          }),
        [],
      )
    : [];

  // Contention-episode scan (Check 2): a SEPARATE native-resolution pass over a
  // short window (default 7d) - the downsampled trends above cannot see a
  // minutes-long mass-cancellation burst. Same Prometheus config; skipped when
  // no Prometheus is configured.
  const envIncidentDays = Number(process.env.PG_ANALYSER_INCIDENT_SCAN_DAYS);
  const incidentDays =
    opts.incidentScanDays && opts.incidentScanDays > 0
      ? opts.incidentScanDays
      : Number.isFinite(envIncidentDays) && envIncidentDays > 0
        ? envIncidentDays
        : 7;
  const contentionEpisodes = promUrl
    ? await safe(
        "contention",
        async () =>
          detectEpisodes(
            await fetchIncidentSeries(promUrl, incidentDays, ref, {
              token: promToken,
              cookie: promCookie,
              matcher: promMatcher,
            }),
          ),
        [],
      )
    : [];

  // Per-function invocation stats depend on the functions list (need each id),
  // so they run after the parallel batch. Best-effort per function. They are
  // also live-service calls, so a paused project skips them with the others.
  const functionStats: Analysis["functionStats"] = [];
  for (const fn of dbServing ? functions : []) {
    if (!m || !fn.id) continue;
    const id = fn.id;
    const resp = await safe(
      `functionStats:${fn.slug}`,
      () => m.functionStats(ref, id, interval),
      null,
    );
    const rows = resp?.result ?? [];
    if (!rows?.length) continue;
    const sum = (k: string) => rows.reduce((s, r) => s + Number(r[k] ?? 0), 0);
    const requests = sum("request_count");
    const weightedAvg =
      requests > 0
        ? rows.reduce(
            (s, r) => s + Number(r.avg_execution_time ?? 0) * Number(r.request_count ?? 0),
            0,
          ) / requests
        : 0;
    functionStats.push({
      slug: fn.slug,
      requests,
      success: sum("success_count"),
      clientErr: sum("client_err_count"),
      serverErr: sum("server_err_count"),
      avgExecMs: Math.round(weightedAvg),
      maxExecMs: rows.reduce((mx, r) => Math.max(mx, Number(r.max_execution_time ?? 0)), 0),
    });
  }

  // No-PAT fill-ins from SQL for planes the Management API would otherwise own.
  // Both are pure Postgres state the Management API is merely proxying, so a
  // superuser --db-url reaches them directly. In PAT mode the Management value
  // wins; these only fill the gap when the API plane is absent/empty.
  //  - pgConfig: /config/database/postgres returns the user-overridable GUC
  //    subset; pg_settings is the superset we already collect. Shape is a bare
  //    name -> value record either way.
  //  - buckets: /storage/buckets reads storage.buckets; bucketList is that table.
  const pgConfigResolved =
    pgConfig ??
    (pgSettings.length
      ? Object.fromEntries(pgSettings.map((r) => [String(r.name), r.setting]))
      : null);
  const bucketsResolved = buckets.length
    ? buckets
    : bucketList.map((r) => ({
        id: r.id == null ? undefined : String(r.id),
        name: String(r.name),
        public: typeof r.public === "boolean" ? r.public : undefined,
      }));

  const dbSize = (dbSizeRows[0]?.db_size as string | undefined) ?? null;
  const rawDbBytes = dbSizeRows[0]?.db_size_bytes;
  const dbSizeBytes =
    rawDbBytes == null || !Number.isFinite(Number(rawDbBytes)) ? null : Number(rawDbBytes);

  // Exact reclaimable space via pgstattuple_approx - run ONLY when the extension
  // is already installed AND we have superuser SQL. pg-analyser never CREATEs it (a
  // write); the read-only PAT user can't exec it either. Cheap on well-vacuumed
  // tables (approx skips all-visible pages); safe() records a note and findings
  // fall back to the pg_stats estimate on any error/absence.
  const hasPgstattuple = extensions.some((r) => String(r.name) === "pgstattuple");
  const bloatExact =
    hasPgstattuple && runner.source === "superuser"
      ? await safe("sql:bloatExact", () => runner.run(QUERIES.bloatExact), [])
      : [];

  // Version-gated planes. server_version comes from the pgSettings fan-out;
  // each plane's columns/views only exist at or after a major, and on an older
  // server the query would hard-error (42703/42P01) rather than fold into the
  // expected-absence path.
  // When the pgSettings plane failed (a transient error), ask the server
  // directly: defaulting to 0 sent a PG17 server the pre-17 checkpointer query
  // (42703) and silently skipped the jit and pg_stat_io planes (2026-12-01).
  let serverMajor = Number(
    String(pgSettings.find((r) => r.name === "server_version")?.setting ?? "0").split(".")[0],
  );
  if (!serverMajor && sqlServing) {
    const v = await safe("sql:serverVersion", () => runner.run(QUERIES.serverVersionNum), []);
    serverMajor = Math.floor(Number(v[0]?.v ?? 0) / 10000);
  }
  // pg_stat_io (per-backend-type I/O) landed in PG16; PG18 counts operations,
  // not blocks, so it gets the variant with *_blocks columns.
  const ioByBackend =
    serverMajor >= 16
      ? await safe(
          "sql:ioByBackend",
          () => runner.run(serverMajor >= 18 ? QUERIES.ioByBackend18 : QUERIES.ioByBackend),
          [],
        )
      : [];
  // pg_stat_bgwriter exists in every supported version (the cleaning counters
  // kept their names when PG17 moved the checkpoint ones out).
  const bgwriter = sqlServing
    ? await safe("sql:bgwriter", () => runner.run(QUERIES.bgwriter), [])
    : [];
  // pg_stat_slru exists from PG13 (PG15 is the oldest supported here), is a
  // plain view any role can read, and has no extension dependency.
  const slru = sqlServing ? await safe("sql:slru", () => runner.run(QUERIES.slru), []) : [];
  // FK parents with UPDATE totals: the candidates line of multixact_slru_misses.
  // Catalog + pg_stat_user_tables only, so any role reads it.
  const fkParentUpdates = sqlServing
    ? await safe("sql:fkParentUpdates", () => runner.run(QUERIES.fkParentUpdates), [])
    : [];
  // pg_stat_statements jit_* fields landed in PG15; the plane is pgss-based so
  // it goes through the schema-rewritten map like the other pgss planes.
  const jitTopStatements =
    serverMajor >= 15
      ? await safe("sql:jitTopStatements", () => runner.run(sqlQ.jitTopStatements), [])
      : [];
  // Checkpointer counters moved from pg_stat_bgwriter to pg_stat_checkpointer
  // (renamed columns) in PG17; both variants alias to one output shape.
  const checkpointer = sqlServing
    ? await safe(
        "sql:checkpointer",
        () => runner.run(serverMajor >= 17 ? QUERIES.checkpointer : QUERIES.checkpointerPre17),
        [],
      )
    : [];

  // Collation version drift (work-pg-analyser#52). pg_database.datcollversion
  // and pg_database_collation_actual_version() exist from PG15 (PG14 errors
  // with "column datcollversion does not exist"), so both planes wait for a
  // known major >= 15 and stay empty below it. The default-collation index
  // plane prices every index of the database, so it runs only when the
  // connected database's own recorded version differs.
  const collationDb =
    serverMajor >= 15
      ? await safe("sql:collationDb", () => runner.run(QUERIES.collationDatabases), [])
      : [];
  const collationObjects =
    serverMajor >= 15
      ? await safe("sql:collationObjects", () => runner.run(QUERIES.collationObjects), [])
      : [];
  const collationDefaultIndexes = currentDbFlagged(collationDb)
    ? await safe(
        "sql:collationDefaultIndexes",
        () => runner.run(QUERIES.collationDefaultIndexes),
        [],
      )
    : [];

  // index_advisor CREATE INDEX recommendations - run ONLY on the superuser tier
  // AND when index_advisor + its hypopg dependency are already installed. pg-analyser
  // never CREATEs them (a write), and the read-only PAT user can't exec the
  // advisor function. Runs index_advisor server-side via LATERAL over the top-N
  // heavy statements (see QUERIES.indexAdvisor); safe() records a note on any
  // error and findings simply omit the recommendation. Empty otherwise.
  const hasIndexAdvisor =
    extensions.some((r) => String(r.name) === "index_advisor") &&
    extensions.some((r) => String(r.name) === "hypopg");
  const indexAdvisor =
    hasIndexAdvisor && runner.source === "superuser" && sqlServing
      ? await safe("sql:indexAdvisor", () => runner.run(sqlQ.indexAdvisor), [])
      : [];
  // index_advisor is installed but yielded nothing: it recommends only single-
  // column btree indexes and cannot type the generic $1 params that
  // pg_stat_statements normalizes queries into, so batch analysis over the
  // statement cache usually comes up empty. Record a note so a reader knows the
  // right tool is the per-query dashboard advisor (which has real literals), not
  // that the workload is provably well-indexed.
  if (hasIndexAdvisor && runner.source === "superuser" && sqlServing && indexAdvisor.length === 0) {
    errors.push({
      source: "index_advisor",
      message:
        "index_advisor is installed but produced no index recommendations from the normalized pg_stat_statements queries - generic $1 parameters usually can't be typed for batch analysis. Run it per-query with real literal values via the dashboard Query Performance report (Advisors > Query Performance), or select * from index_advisor('<query with real values>'). This is an input limitation, not proof the workload is optimally indexed.",
    });
  }

  // Scheduled-job health reads cron.job / cron.job_run_details directly, which
  // ERROR if pg_cron isn't installed. Rather than fire-and-catch (a spurious
  // "relation cron.job does not exist" note on every DB without pg_cron), gate
  // on the extension inventory we already collected - the proper way to detect
  // an optional feature. Most DBs don't run pg_cron; absence is normal.
  // Org entitlement: can this plan modify disk without a compute upgrade? (The
  // grow-only-autoscale counterpart - answers whether an over-provisioned
  // volume can even be resized down on this org's plan.) PAT-only; two calls
  // (org slug lookup + entitlements), so gated on having a project + org id.
  const diskModifiable =
    m && project?.organization_id
      ? await safe(
          "entitlements",
          async () => {
            const orgs = await m.organizations();
            const slug = orgs.find((o) => o.id === project.organization_id)?.slug;
            if (!slug) return null;
            const ent = await m.orgEntitlements(slug);
            const dm = ent.entitlements.find(
              (e) => e.feature.key === "instances.disk_modifications",
            );
            return dm ? dm.hasAccess : null;
          },
          null as boolean | null,
        )
      : null;

  const hasPgCron = extensions.some((r) => String(r.name) === "pg_cron");
  const cronJobs = hasPgCron
    ? await safe("sql:cronJobs", () => runner.run(QUERIES.cronJobs), [])
    : [];

  // Maintenance signals (work-pg-analyser#58 H1): three small read-only planes
  // (maintsql.ts), both tiers.
  const [autovacuumDisabled, sessionTimeouts, notifyQueue] = await Promise.all([
    sql("autovacuumDisabled"),
    sql("sessionTimeouts"),
    sql("notifyQueue"),
  ]);

  // amcheck integrity checks - opt-in, superuser SQL only, and only when the
  // extension is ALREADY installed (pg-analyser never CREATEs it - a write). Index
  // check calls bt_index_check per index (it RAISES on corruption, so a thrown
  // error is the hit); the heavier heap check (verify_heapam) is row-returning
  // and gated behind --amcheck=heap.
  const amcheckIndex: SqlRow[] = [];
  let amcheckHeap: SqlRow[] = [];
  // sqlServing-gated too: with the DB not accepting connections `extensions` is
  // empty, so an ungated block would push a misleading "amcheck not installed"
  // note when the real reason is the recovery short-circuit above.
  if (opts.amcheck && runner.source === "superuser" && sqlServing) {
    const hasAmcheck = extensions.some((r) => String(r.name) === "amcheck");
    if (!hasAmcheck) {
      errors.push({
        source: "amcheck",
        message:
          "amcheck requested but the extension is not installed. On Supabase, amcheck is bundled but supautils-gated as 'unsafe', so the regular postgres role cannot create it - connect as the true superuser (supabase_admin) and run CREATE EXTENSION amcheck once, then re-run with --amcheck. pg-analyser never installs extensions itself.",
      });
    } else {
      const targets = await safe(
        "sql:btreeIndexTargets",
        () => runner.run(QUERIES.btreeIndexTargets),
        [],
      );
      // Bound EACH bt_index_check with a per-index statement_timeout so one
      // multi-GB index (targets are size-DESC, so the biggest runs first) can't
      // hang the whole run. Sent as a single simple-query message (SET + check)
      // so the timeout binds to the SAME pooled connection. Default 300s/index,
      // override with PG_ANALYSER_AMCHECK_TIMEOUT (e.g. '20min' to actually finish a
      // huge index). A timeout is a SKIP (recorded as a note), NOT corruption.
      const amcheckTimeout = (process.env.PG_ANALYSER_AMCHECK_TIMEOUT ?? "300s").replace(
        /[^0-9a-z ]/gi,
        "",
      );
      const runM = runner.runMulti?.bind(runner);
      clog.info("amcheck index scan starting", {
        indexes: targets.length,
        perIndexTimeout: amcheckTimeout,
      });
      let amcheckTimedOut = 0;
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i] as SqlRow;
        const oid = Number(t.oid);
        if (!Number.isFinite(oid)) continue;
        clog.debug("amcheck index", { at: i + 1, of: targets.length, index: String(t.index) });
        try {
          if (runM) {
            await runM(
              `set statement_timeout='${amcheckTimeout}'; select bt_index_check(${oid}::regclass, false)`,
            );
          } else {
            await runner.run(`select bt_index_check(${oid}::regclass, false)`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/statement timeout|canceling statement due to statement timeout|57014/i.test(msg)) {
            amcheckTimedOut++;
            errors.push({
              source: "amcheck",
              message: `amcheck skipped ${String(t.index)}: exceeded ${amcheckTimeout} (index too large to verify within the bound - raise PG_ANALYSER_AMCHECK_TIMEOUT to check it). NOT a corruption result.`,
            });
          } else {
            amcheckIndex.push({ index: String(t.index), message: msg });
          }
        }
      }
      clog.info("amcheck index scan", {
        indexes: targets.length,
        hits: amcheckIndex.length,
        timedOut: amcheckTimedOut,
      });
      if (opts.amcheck === "heap") {
        amcheckHeap = await safe("sql:amcheckHeap", () => runner.run(QUERIES.amcheckHeap), []);
      }
    }
  }
  const rawCacheHit = cacheHitRows[0]?.cache_hit_pct;
  const cacheHitPct = rawCacheHit == null ? null : Number(rawCacheHit);
  const rawBlksAccessed = cacheHitRows[0]?.heap_blks_accessed;
  const cacheBlocksAccessed =
    rawBlksAccessed == null || !Number.isFinite(Number(rawBlksAccessed))
      ? null
      : Number(rawBlksAccessed);
  const rawIndexHit = cacheHitRows[0]?.index_hit_pct;
  const indexHitPct = rawIndexHit == null ? null : Number(rawIndexHit);
  const statsResetAge = (statsResetRows[0]?.stats_age as string | undefined) ?? null;
  const rawDealloc = statsResetRows[0]?.dealloc;
  const statementsDealloc =
    rawDealloc == null || !Number.isFinite(Number(rawDealloc)) ? null : Number(rawDealloc);
  const tableStatsResetAge = (tableStatsResetRows[0]?.stats_age as string | undefined) ?? null;

  // The hosted advisors/performance endpoint currently 400s on the splinter
  // storage-buckets lint (42601, prepared-statement path). With a superuser
  // --db-url we run splinter ourselves over the simple-query protocol.
  // Classify RLS policies in JS from the captured qual/with_check (unit-tested,
  // case-correct) rather than an embedded regex.
  const rlsClassified = rlsPolicies.map((r) => ({
    ...r,
    unwrapped_auth: isUnwrappedAuth(r.qual as string | null, r.with_check as string | null),
  }));

  // Fill any advisor plane the hosted endpoint didn't provide from the
  // self-hosted splinter lints (run once, split by category). This is the
  // FALLBACK in PAT mode (the hosted advisors/performance endpoint 400s on the
  // storage-buckets lint) and the PRIMARY advisor source in no-PAT mode (both
  // planes empty -> both filled).
  let performanceAdvisors = perfAdvisors;
  let securityAdvisors = secAdvisors;
  if (
    sqlServing &&
    (performanceAdvisors.length === 0 || securityAdvisors.length === 0) &&
    runner.runMulti
  ) {
    const all = await safe("advisors:splinter", () => collectSplinterLints(runner), []);
    if (performanceAdvisors.length === 0)
      performanceAdvisors = all.filter((l) => (l.categories ?? []).includes("PERFORMANCE"));
    if (securityAdvisors.length === 0)
      securityAdvisors = all.filter((l) => (l.categories ?? []).includes("SECURITY"));
  }

  // Wait-event sampling (Check 6, ASH-lite): a few point-in-time histograms
  // ~500ms apart. Both tiers (pg_stat_activity is readable read-only). Default
  // 5 samples; PG_ANALYSER_WAIT_SAMPLES=0 disables it (skips the ~2.5s it adds).
  // One try/catch for the whole loop so a failure records ONE note, not five.
  const envWaitSamples = Number(process.env.PG_ANALYSER_WAIT_SAMPLES);
  const nWaitSamples = Number.isFinite(envWaitSamples) ? envWaitSamples : 5;
  const waitSamples: SqlRow[][] = [];
  if (sqlServing && nWaitSamples > 0) {
    try {
      for (let i = 0; i < nWaitSamples; i++) {
        waitSamples.push(await runner.run(QUERIES.waitEventSample));
        if (i < nWaitSamples - 1) await Bun.sleep(500);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      clog.debug("wait-event sampling failed", { error: message });
    }
  }

  // Superuser log-directory probe (Check 1): three facts that gate whether
  // retrospective log parsing is meaningful - readable at all, retention span,
  // and which node pg_read_file routed to. Gated exactly like hbaRules
  // (superuser only: pg_ls_logdir has EXECUTE revoked from PUBLIC on hosted
  // Supabase, so the read-only user can never succeed). A permission/other
  // failure records ONE note and readable=false, never a throw.
  let logProbe: Analysis["meta"]["logProbe"] = null;
  let probeRows: SqlRow[] = [];
  if (sqlServing && runner.source === "superuser") {
    try {
      const rows = await runner.run(QUERIES.logDirProbe);
      probeRows = rows;
      if (rows.length === 0) {
        logProbe = {
          readable: true,
          nodeAddr: null,
          newestFile: null,
          oldestFile: null,
          spanHours: null,
          files: 0,
        };
        errors.push({
          source: "logDirProbe",
          message: "server log directory is empty; retrospective lock-wave detection unavailable",
        });
      } else {
        const times = rows
          .map((r) => new Date(String(r.modification)).getTime())
          .filter((n) => Number.isFinite(n))
          .sort((a, b) => a - b);
        const spanHours =
          times.length >= 2 ? (times[times.length - 1]! - times[0]!) / 3_600_000 : 0;
        logProbe = {
          readable: true,
          nodeAddr: (rows[0]?.node_addr as string | null) ?? null,
          newestFile: (rows[0]?.name as string | undefined) ?? null,
          oldestFile: (rows[rows.length - 1]?.name as string | undefined) ?? null,
          spanHours: Math.round(spanHours * 10) / 10,
          files: rows.length,
        };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logProbe = {
        readable: false,
        nodeAddr: null,
        newestFile: null,
        oldestFile: null,
        spanHours: null,
        files: 0,
      };
      errors.push({
        source: "logDirProbe",
        message:
          "server log files not readable over SQL; retrospective lock-wave detection unavailable in this mode",
      });
      clog.debug("logDirProbe failed (expected off the superuser tier)", { error: message });
    }
  }

  // Retrospective lock-wave parse (Check 1). Only when the probe found readable
  // logs. Reads bounded tails (<=4 MB/file, <=20 MB/run), newest-first, ONE
  // run() per chunk (each inherits the 120s guard). Skips compressed (.gz)
  // rotations - pg_read_file returns raw bytes it cannot decompress. PRIVACY:
  // the raw log text lives only in this local scope; only the parsed,
  // literal-free LockWaveSummary is stored in analysis.json.
  let lockWave: Analysis["sql"]["lockWave"] = null;
  let freezeLog: Analysis["sql"]["freezeLog"] = null;
  let restartLog: Analysis["sql"]["restartLog"] = null;
  let timeoutLog: Analysis["sql"]["timeoutLog"] = null;
  let corruptionLog: Analysis["sql"]["corruptionLog"] = null;
  let collationLog: Analysis["sql"]["collationLog"] = null;
  let lockTableLog: Analysis["sql"]["lockTableLog"] = null;
  if (logProbe?.readable && probeRows.length > 0 && canReadFile) {
    const CHUNK = 4_000_000;
    const RUN_BUDGET = 20_000_000;
    const textFiles = probeRows.filter((r) => /\.(csv|log)$/i.test(String(r.name)));
    const chunks: string[] = [];
    let total = 0;
    const tailStart = Date.now();
    try {
      for (const f of textFiles) {
        if (total >= RUN_BUDGET) break;
        const size = Number(f.size) || 0;
        const want = Math.min(CHUNK, size, RUN_BUDGET - total);
        if (want <= 0) continue;
        const res = await runner.run(logTailQuery(String(f.name), size, want));
        const chunk = res[0]?.chunk;
        if (typeof chunk === "string" && chunk.length > 0) {
          chunks.push(chunk);
          total += want;
        }
      }
      if (chunks.length > 0) {
        const text = chunks.join("\n");
        const summary = parseLockLog(text, {
          from: null,
          to: null,
          files: chunks.length,
          bytesScanned: total,
        });
        // Coverage window = span of the timestamped buckets actually parsed.
        const mins = summary.buckets
          .map((b) => b.minute)
          .filter((m) => m !== "window")
          .sort();
        summary.coverage.from = mins[0] ?? null;
        summary.coverage.to = mins[mins.length - 1] ?? null;
        // Resolve relids -> schema.table (same superuser session).
        // Event relids (<= 20 per bucket) resolve in the same query so the
        // who-waited-for-what lines name the table, not just an oid.
        const relids = [
          ...new Set([
            ...summary.topRelations.map((r) => r.relid),
            ...summary.buckets.flatMap((b) =>
              (b.events ?? []).flatMap((e) => (e.relid != null ? [e.relid] : [])),
            ),
          ]),
        ].slice(0, 200);
        if (relids.length > 0) {
          try {
            const names = await runner.run(relationNamesQuery(relids));
            const nameByOid = new Map(names.map((n) => [Number(n.relid), String(n.name)]));
            summary.topRelations = summary.topRelations.map((r) => ({
              ...r,
              name: nameByOid.get(r.relid) ?? null,
            }));
            for (const b of summary.buckets)
              for (const e of b.events ?? [])
                if (e.relid != null) e.relation = nameByOid.get(e.relid) ?? null;
          } catch {
            /* names are best-effort; relids stay unresolved */
          }
        }
        lockWave = summary;
        freezeLog = parseFreezeLog(text);
        timeoutLog = parseTimeoutLog(text, {
          method: "tail",
          files: chunks.length,
          bytesScanned: total,
        });
        corruptionLog = parseCorruptionLog(text, {
          method: "tail",
          files: chunks.length,
          bytesScanned: total,
        });
        collationLog = parseCollationLog(text, {
          method: "tail",
          files: chunks.length,
          bytesScanned: total,
        });
        lockTableLog = parseLockTableLog(text, {
          method: "tail",
          files: chunks.length,
          bytesScanned: total,
        });
        const tailRestarts = parseRestartLog(text);
        if (tailRestarts)
          restartLog = {
            ...tailRestarts,
            coverage: {
              ...tailRestarts.coverage,
              files: chunks.length,
              bytesScanned: total,
              method: "tail",
            },
          };
      }
    } catch (err) {
      // A note, not just a debug line: without it the lock-wave section of the
      // report is simply absent and a slow failure (a statement timeout per
      // chunk) is indistinguishable from "no lock events".
      const secs = Math.round((Date.now() - tailStart) / 1000);
      clog.debug("log read failed", { error: String(err) });
      errors.push({
        source: "lockWave",
        message: `server-log tail read failed after ${secs}s (lock-wave, freeze and restart tail skipped): ${String(err).slice(0, 200)}`,
      });
    }

    // Restart history needs more than the tails: a busy database fills 4 MB
    // in hours (measured on one project: ~11 MB of tail spanning
    // 3.40 h of lock events = 3.29 MB/h, an upper bound), and restarts are
    // days apart. Read every UNCOMPRESSED file newest-first in 16 MB windows,
    // filtered server-side (logGrepQuery), so only the stop/start/checkpoint
    // lines, the statement-timeout cancellations and the lock-table hint lines
    // (53200) cross the wire. 256 MB lasts ~78 h at that rate. .gz rotations
    // stay unreadable (pg_read_file cannot decompress). Replaces the tail
    // result when it finds anything; a failure falls back to the tail result.
    const WINDOW = 16_000_000;
    const BUDGET = 256_000_000;
    const parts: string[] = [];
    let read = 0;
    let filesRead = 0;
    let truncated = false;
    outer: for (const f of probeRows.filter((r) => !/\.gz$/i.test(String(r.name)))) {
      const size = Number(f.size) || 0;
      let any = false;
      for (let end = size; end > 0; end -= WINDOW) {
        if (read >= BUDGET) {
          truncated = true;
          break outer;
        }
        const off = Math.max(0, end - WINDOW);
        try {
          const res = await runner.run(logGrepQuery(String(f.name), off, end - off));
          const c = res[0]?.chunk;
          if (typeof c === "string" && c.length > 0) parts.push(c);
          read += end - off;
          any = true;
        } catch (err) {
          clog.debug("restart log scan failed", { file: String(f.name), error: String(err) });
          break;
        }
      }
      if (any) filesRead++;
    }
    // Statement-timeout cancellations from the same filtered read. A scan that
    // read files and found none is a recorded zero (with its coverage), not an
    // absent plane; a scan that read nothing leaves the tail result in place.
    if (filesRead > 0) {
      const cov = { method: "grep" as const, files: filesRead, bytesScanned: read, truncated };
      timeoutLog = parseTimeoutLog(parts.join("\n"), cov) ?? {
        total: 0,
        days: [],
        users: [],
        coverage: cov,
      };
      corruptionLog = parseCorruptionLog(parts.join("\n"), cov) ?? {
        total: 0,
        families: [],
        days: [],
        codes: [],
        relations: [],
        coverage: cov,
      };
      collationLog = parseCollationLog(parts.join("\n"), cov) ?? {
        databaseWarnings: 0,
        collationWarnings: 0,
        noActualVersion: 0,
        databases: [],
        collations: [],
        versions: [],
        firstDay: null,
        lastDay: null,
        coverage: cov,
      };
      lockTableLog = parseLockTableLog(parts.join("\n"), cov) ?? {
        total: 0,
        locks: 0,
        predLocks: 0,
        days: [],
        users: [],
        coverage: cov,
      };
    }
    corruptionLog = await safe(
      "corruptionNames",
      () => nameCorruptionRelations(runner, corruptionLog),
      corruptionLog,
    );
    const grepRestarts = parts.length ? parseRestartLog(parts.join("\n")) : null;
    if (grepRestarts)
      restartLog = {
        ...grepRestarts,
        coverage: {
          ...grepRestarts.coverage,
          files: filesRead,
          bytesScanned: read,
          method: "grep",
          truncated,
        },
      };
  }

  const [replicationStandbys, replicaGucs] = await standbysP;
  const replicas = await replicasP;
  const hiddenNote = hiddenStandbyNote(replicationStandbys);
  if (hiddenNote) errors.push({ source: "sql:replicationStandbys", message: hiddenNote });
  errors.push(...replicaNotes(replicas));

  const collectionMs = Math.round(performance.now() - startedAt);
  const analysis: Analysis = {
    meta: {
      ref,
      name: project?.name ?? opts.name ?? ref,
      collectionMs,
      region: project?.region ?? opts.region ?? "unknown",
      status: project?.status ?? "unknown",
      // PAT gives the platform version; no-PAT falls back to server_version from
      // pg_settings (SQL), so the report shows a version either way.
      pgVersion:
        project?.database?.version ??
        (pgSettings.find((r) => r.name === "server_version")?.setting as string | undefined) ??
        null,
      createdAt: project?.created_at ?? "",
      collectedAt: new Date().toISOString(),
      sbperfVersion: version,
      sqlSource: runner.source,
      managementApi: !noPat,
      logProbe,
      // Trends here can only have come from Prometheus/Grafana (the store/import
      // fill happens later, at report time). Only claim a source if it yielded data.
      trendSource: promUrl && trends.length ? "prometheus" : undefined,
    },
    health,
    disk: disk
      ? {
          sizeGb: disk.attributes.size_gb,
          iops: disk.attributes.iops ?? null,
          type: disk.attributes.type ?? null,
          throughputMibps: disk.attributes.throughput_mibps ?? null,
          usedBytes: diskUtil?.metrics.fs_used_bytes ?? null,
          availBytes: diskUtil?.metrics.fs_avail_bytes ?? null,
          lastModifiedAt: disk.last_modified_at ?? null,
          modifiable: diskModifiable,
          autoscale: diskAutoscale
            ? {
                growthPercent: diskAutoscale.growth_percent,
                minIncrementGb: diskAutoscale.min_increment_gb,
                maxSizeGb: diskAutoscale.max_size_gb,
              }
            : null,
        }
      : null,
    pgConfig: pgConfigResolved,
    pooler,
    backups,
    upgrade,
    functions,
    functionStats,
    buckets: bucketsResolved,
    // Security config planes - absent entirely in no-PAT mode (no Management
    // API). In PAT mode each sub-plane is whatever mgmt() resolved (null on a
    // per-endpoint 403/beta-gate, the parsed config otherwise).
    security: noPat ? null : { auth: authConfig, networkRestrictions, sslEnforcement },
    advisors: { performance: performanceAdvisors, security: securityAdvisors },
    dataApi: noPat
      ? null
      : {
          schemas: dataApiConfig?.schemas ?? null,
          extraSearchPath: dataApiConfig?.extraSearchPath ?? null,
          usage: dataApiUsage,
          days: THRESHOLDS.dataApiUsageDays,
        },
    apiCounts,
    sql: {
      dbSize,
      dbSizeBytes,
      cacheHitPct: Number.isFinite(cacheHitPct) ? cacheHitPct : null,
      indexHitPct: indexHitPct != null && Number.isFinite(indexHitPct) ? indexHitPct : null,
      cacheBlocksAccessed,
      statsResetAge,
      statementsDealloc,
      tableStatsResetAge,
      pgSettings,
      topStatements,
      topByCalls,
      queryIoStats,
      indexAdvisor,
      unloggedTables,
      biggestTables,
      bloatExact,
      ioByBackend,
      bgwriter,
      slru,
      fkParentUpdates,
      jitTopStatements,
      checkpointer,
      indexStats,
      duplicateIndexes,
      rlsUnindexed,
      seqScanHeavy,
      bloat,
      trafficProfile,
      tableIoStats,
      deadTuples,
      txidWraparound,
      databaseFreezeAge,
      multixactWraparound,
      sequenceExhaustion,
      neverVacuumed,
      fkUnindexed,
      dataApiGrants,
      invalidIndexes,
      managedNoPk,
      topByWal,
      visibilityMap,
      hotUpdates,
      tableChurn,
      timeoutRisk,
      vectorStatements,
      collationDb,
      collationObjects,
      collationDefaultIndexes,
      lockCapacity,
      lockRelations,
      predLocks,
      publicSchemaCreate,
      secdefTriggerFns,
      replicationSlots,
      preparedXacts,
      xminHolders,
      replicationXmin,
      replicationStandbys,
      replicaGucs,
      antiWraparoundVacuums,
      rlsPolicies: rlsClassified,
      rlsPolicyDeps,
      connections,
      roleStats,
      roleConfig,
      privilegedRoles,
      extensionAnonTables,
      rpcSerializationFns,
      longRunning,
      locks,
      blocking,
      storageUsage,
      extensions,
      unindexedVectors,
      vectorIndexes,
      walArchiving,
      checksumFailures,
      walDirSize,
      sizeGap,
      orphanFiles,
      amcheckIndex,
      amcheckHeap,
      hbaRules,
      fileSettings,
      configState,
      authAudit,
      authMfa,
      cronJobs,
      autovacuumDisabled,
      sessionTimeouts,
      notifyQueue,
      waitSamples,
      lockWave,
      freezeLog,
      restartLog,
      timeoutLog,
      corruptionLog,
      collationLog,
      lockTableLog,
    },
    metrics: { available: metricsText != null, samples },
    trends,
    replicas,
    contentionEpisodes,
    sync: await syncP,
    narrative: null,
    errors,
  };

  // Tool-provenance signal (catalog vintage + vendored-splinter drift). Logged
  // here and persisted to analysis.json; deliberately NOT rendered in the
  // report - it describes pg-analyser's currency, not the audited database.
  if (analysis.sync)
    clog.info("sync check", {
      catalogReviewed: analysis.sync.catalogReviewed,
      stale: analysis.sync.stale,
      upstreamChecked: analysis.sync.upstreamChecked,
      advisorSqlDrifted: analysis.sync.advisorSqlDrifted,
    });

  clog.info("collect done", {
    collectionMs,
    errors: errors.length,
    metrics: analysis.metrics.available,
    trends: trends.length,
    samples: samples.length,
  });
  return analysis;
}
