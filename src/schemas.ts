import { z } from "zod";

/**
 * Zod schemas for every external response we consume, plus the composed
 * `Analysis` object the report renders from. Unknown keys are stripped by
 * default (non-strict objects), so upstream additions won't break parsing -
 * but a shape change to a field we DO use fails loud at the boundary.
 */

// --- Management API responses ---

export const Project = z.object({
  id: z.string(),
  name: z.string(),
  region: z.string(),
  status: z.string(),
  created_at: z.string(),
  organization_id: z.string().optional(),
  database: z.object({ version: z.string() }).optional(),
});
export type Project = z.infer<typeof Project>;

export const Organization = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string().optional(),
});
export type Organization = z.infer<typeof Organization>;

// GET /v1/organizations/{slug}/entitlements. We only read feature.key +
// hasAccess; config/type vary by feature and are not needed. Non-strict so
// upstream adding feature keys never breaks the parse.
export const Entitlements = z.object({
  entitlements: z.array(
    z.object({
      feature: z.object({ key: z.string() }),
      hasAccess: z.boolean(),
    }),
  ),
});
export type Entitlements = z.infer<typeof Entitlements>;

export const ServiceHealth = z.object({
  name: z.string(),
  healthy: z.boolean(),
  status: z.string(),
});
export const HealthList = z.array(ServiceHealth);

export const DiskConfig = z.object({
  attributes: z.object({
    size_gb: z.number(),
    iops: z.number().optional(),
    type: z.string().optional(),
    throughput_mibps: z.number().optional(),
  }),
  // When the volume was last resized (grow-only autoscale or a manual change).
  last_modified_at: z.string().optional(),
});

// GET /v1/projects/{ref}/config/disk/autoscale. Autoscale is GROW-ONLY: the
// volume expands by growth_percent in min_increment_gb steps up to max_size_gb
// and never shrinks, so reclaiming over-provisioned space always needs an
// explicit resize. All three fields are explicitly nullable in the spec.
export const DiskAutoscaleConfig = z.object({
  growth_percent: z.number().nullable(),
  min_increment_gb: z.number().nullable(),
  max_size_gb: z.number().nullable(),
});
export type DiskAutoscaleConfig = z.infer<typeof DiskAutoscaleConfig>;

export const DiskUtil = z.object({
  timestamp: z.string().optional(),
  metrics: z.object({
    fs_size_bytes: z.number(),
    fs_avail_bytes: z.number(),
    fs_used_bytes: z.number(),
  }),
});

export const PoolerConfig = z.array(
  z.object({
    database_type: z.string().optional(),
    db_port: z.number().optional(),
    pool_mode: z.string().optional(),
    default_pool_size: z.number().nullable().optional(),
    max_client_conn: z.number().nullable().optional(),
  }),
);

export const PgConfig = z.record(z.string(), z.unknown());

export const Backups = z.object({
  pitr_enabled: z.boolean().optional(),
  walg_enabled: z.boolean().optional(),
  backups: z.array(z.unknown()).optional(),
});

export const EdgeFunction = z.object({
  id: z.string().optional(),
  slug: z.string(),
  name: z.string().optional(),
  status: z.string().optional(),
  version: z.number().optional(),
});
export const EdgeFunctions = z.array(EdgeFunction);

/** Raw functions.combined-stats response (per-time-bucket rows). */
export const FunctionStatsResponse = z.object({
  result: z.array(z.record(z.string(), z.unknown())).nullable().optional(),
  error: z.unknown().nullable().optional(),
});

/** Aggregated per-function invocation usage over the collected interval. */
export const FunctionUsage = z.object({
  slug: z.string(),
  requests: z.number(),
  success: z.number(),
  clientErr: z.number(),
  serverErr: z.number(),
  avgExecMs: z.number(),
  maxExecMs: z.number(),
});
export type FunctionUsage = z.infer<typeof FunctionUsage>;

export const StorageBucket = z.object({
  id: z.string().optional(),
  name: z.string(),
  public: z.boolean().optional(),
});
export const StorageBuckets = z.array(StorageBucket);

export const UpgradeEligibility = z.object({
  eligible: z.boolean(),
  current_app_version: z.string().optional(),
  latest_app_version: z.string().optional(),
});

// --- Security config planes (Management API) ---
// GoTrue auth config. Only the security-relevant fields are declared; unknown
// keys are stripped (non-strict), so the ~90-field response parses cleanly and
// upstream additions never break us. Field names verified against the live
// OpenAPI spec (AuthConfigResponse) - a wrong name would silently no-op a check.
export const AuthConfig = z.object({
  disable_signup: z.boolean().optional(),
  external_anonymous_users_enabled: z.boolean().optional(),
  jwt_exp: z.number().optional(),
  mailer_autoconfirm: z.boolean().optional(),
  mfa_totp_enroll_enabled: z.boolean().optional(),
  mfa_totp_verify_enabled: z.boolean().optional(),
  mfa_phone_verify_enabled: z.boolean().optional(),
  mfa_web_authn_verify_enabled: z.boolean().optional(),
  password_hibp_enabled: z.boolean().optional(),
  password_min_length: z.number().optional(),
  // The API returns explicit null (not absent) when no character-class
  // requirement is set, so this must be nullable, not merely optional -
  // otherwise the whole authConfig plane is dropped on such a project.
  password_required_characters: z.string().nullable().optional(),
  security_captcha_enabled: z.boolean().optional(),
  refresh_token_rotation_enabled: z.boolean().optional(),
  security_update_password_require_reauthentication: z.boolean().optional(),
});
export type AuthConfig = z.infer<typeof AuthConfig>;

// GET /v1/projects/{ref}/network-restrictions. An empty/absent dbAllowedCidrs
// (or the wide-open 0.0.0.0/0) means the database is reachable from any IP.
export const NetworkRestrictions = z.object({
  entitlement: z.string().optional(),
  config: z
    .object({
      dbAllowedCidrs: z.array(z.string()).optional(),
      dbAllowedCidrsV6: z.array(z.string()).optional(),
    })
    .optional(),
  status: z.string().optional(),
});
export type NetworkRestrictions = z.infer<typeof NetworkRestrictions>;

// GET /v1/projects/{ref}/ssl-enforcement. currentConfig.database=false means
// unencrypted DB connections are accepted.
export const SslEnforcement = z.object({
  currentConfig: z.object({ database: z.boolean() }),
  appliedSuccessfully: z.boolean().optional(),
});
export type SslEnforcement = z.infer<typeof SslEnforcement>;

// GET /v1/projects/{ref}/api-keys?reveal=true. With reveal=true this body
// carries live secret keys: parse failures must never echo it (see
// parseApiKeys). api_key may be null/absent for some key types; those entries
// are dropped by the caller.
export const ProjectApiKeys = z.array(
  z.object({ name: z.string(), api_key: z.string().nullish() }),
);

export const Advisor = z.object({
  name: z.string(),
  title: z.string(),
  level: z.string(),
  facing: z.string().optional(),
  categories: z.array(z.string()).optional(),
  description: z.string().optional(),
  detail: z.string().optional(),
  remediation: z.string().nullable().optional(),
});
export type Advisor = z.infer<typeof Advisor>;
// The REST API wraps findings under `lints`; the CLI JSON uses `results`.
// Accept either, but fail loud if NEITHER is present (a shape change we must see).
export const AdvisorResponse = z
  .object({
    lints: z.array(Advisor).optional(),
    results: z.array(Advisor).optional(),
  })
  .refine((d) => d.lints !== undefined || d.results !== undefined, {
    message: "advisor response has neither `lints` nor `results`",
  })
  .transform((d) => (d.lints ?? d.results) as Advisor[]);

export const ApiCounts = z.object({
  result: z
    .array(
      z.object({
        timestamp: z.string(),
        total_auth_requests: z.number().optional(),
        total_realtime_requests: z.number().optional(),
        total_rest_requests: z.number().optional(),
        total_storage_requests: z.number().optional(),
      }),
    )
    .default([]),
});

/** read-only SQL runner returns a bare array of row objects. */
export const SqlRows = z.array(z.record(z.string(), z.unknown()));
export type SqlRow = Record<string, unknown>;

/**
 * GET /v1/projects/{ref}/postgrest, db_schema and db_extra_search_path only
 * (z.object strips jwt_secret). The live spec lists db_extra_search_path as a
 * required string (checked 2026-12-03); it is nullable/optional here so a
 * response without it reads as "not known", never as an empty path.
 */
export const PostgrestConfig = z.object({
  db_schema: z.string(),
  db_extra_search_path: z.string().nullable().optional(),
});

/** GET /v1/projects/{ref}/analytics/endpoints/logs: 200 with result, or 200 with error. */
export const LogsResponse = z.object({
  result: SqlRows.nullable().optional(),
  error: z.unknown().optional(),
});

/** One Data API path's edge_logs counts over the queried windows. */
export const DataApiPathUsage = z.object({
  path: z.string(),
  requests: z.number(),
  ok: z.number(),
  denied: z.number(),
  missing: z.number(),
  lastSeen: z.string().nullable(),
});
export type DataApiPathUsage = z.infer<typeof DataApiPathUsage>;

// --- composed Analysis (the report input) ---

export const MetricSample = z.object({
  name: z.string(),
  labels: z.record(z.string(), z.string()),
  value: z.number(),
});
export type MetricSample = z.infer<typeof MetricSample>;

export const TrendPoint = z.object({ t: z.number(), v: z.number() });
export const TrendSeries = z.object({
  title: z.string(),
  unit: z.string(),
  points: z.array(TrendPoint),
});
export type TrendSeries = z.infer<typeof TrendSeries>;

/** On-by-default upstream sync check result (see sync.ts). */
export const SyncStatus = z.object({
  catalogReviewed: z.string(),
  ageDays: z.number(),
  stale: z.boolean(),
  upstreamChecked: z.boolean(),
  advisorSqlDrifted: z.boolean().nullable(),
  note: z.string(),
});
export type SyncStatus = z.infer<typeof SyncStatus>;

/**
 * One read replica probed over --replica-db-url (replicas.ts). The connstring is
 * never stored: `label` is an ordinal and `host` the connstring's host only.
 * Timestamps and LSNs are text; counters are numbers.
 */
export const ReplicaSnapshot = z.object({
  label: z.string(),
  host: z.string().nullable(),
  collectedAt: z.string(),
  /** null = the first probe failed (unreachable, auth); see errors. */
  inRecovery: z.boolean().nullable(),
  serverVersion: z.string().nullable(),
  /** pg_is_wal_replay_paused(): a pause has been requested. */
  paused: z.boolean().nullable(),
  /** wait_event_type:wait_event of the startup (replay) process; null when hidden. */
  startupWait: z.string().nullable(),
  /** Gap between the two samples, in ms. */
  sampleGapMs: z.number(),
  /** Received / replayed LSNs, one entry per sample, oldest first. */
  samples: z.array(
    z.object({
      receiveLsn: z.string().nullable(),
      replayLsn: z.string().nullable(),
      replayTsAgeS: z.number().nullable(),
    }),
  ),
  /** pg_stat_database_conflicts for the connected database. */
  conflicts: z
    .object({
      tablespace: z.number(),
      lock: z.number(),
      snapshot: z.number(),
      bufferpin: z.number(),
      deadlock: z.number(),
      activeLogicalslot: z.number(),
    })
    .nullable(),
  /** pg_stat_database temp files + the stats window they cover. */
  stats: z
    .object({
      tempFiles: z.number(),
      tempBytes: z.number(),
      windowDays: z.number().nullable(),
      statsReset: z.string().nullable(),
    })
    .nullable(),
  settings: z.array(
    z.object({
      name: z.string(),
      setting: z.string(),
      unit: z.string().nullable(),
      source: z.string().nullable(),
      bootVal: z.string().nullable(),
    }),
  ),
  errors: z.array(z.string()),
});
export type ReplicaSnapshot = z.infer<typeof ReplicaSnapshot>;

export const Analysis = z.object({
  meta: z.object({
    ref: z.string(),
    name: z.string(),
    region: z.string(),
    status: z.string(),
    pgVersion: z.string().nullable(),
    createdAt: z.string(),
    collectedAt: z.string(),
    sbperfVersion: z.string(),
    // Which SQL tier produced the diagnostics. Defaulted for back-compat with
    // analysis.json written before the superuser tier existed.
    sqlSource: z.enum(["read-only", "superuser"]).default("read-only"),
    // False in no-PAT mode: no Supabase Management API was available, so
    // advisors came from self-hosted splinter, SQL from a superuser --db-url,
    // trends from Grafana; provisioning/backups/metrics/analytics were skipped.
    // Optional/absent == PAT mode (back-compat + consumers test `=== false`).
    managementApi: z.boolean().optional(),
    // Wall-clock collection time (ms). Optional metadata for the report footer +
    // operational logging; absent in analysis.json written before it existed.
    collectionMs: z.number().optional(),
    // Where the trend series came from, so the report can label the Resource
    // snapshot (and note that CloudWatch-only panels like EBS burst-balance are
    // absent from the non-CloudWatch sources). "prometheus" = a Prometheus/
    // Grafana TSDB, "store" = the pg-analyser SQLite history store, "import" = an
    // imported CSV/JSON series. Absent = no trends (single run).
    trendSource: z.enum(["prometheus", "store", "import"]).optional(),
    // Result of the superuser log-directory probe (Check 1 of the lock-
    // contention plan). Three facts gate whether retrospective log parsing is
    // meaningful: readable at all, retention span of the newest files, and
    // which node pg_read_file routed to (a pooler may route off the node that
    // logged an incident). Null when not attempted (read-only tier / paused DB).
    logProbe: z
      .object({
        readable: z.boolean(),
        nodeAddr: z.string().nullable(),
        newestFile: z.string().nullable(),
        oldestFile: z.string().nullable(),
        spanHours: z.number().nullable(),
        files: z.number(),
      })
      .nullable()
      .default(null),
  }),
  health: HealthList,
  disk: z
    .object({
      sizeGb: z.number().nullable(),
      iops: z.number().nullable(),
      type: z.string().nullable(),
      throughputMibps: z.number().nullable(),
      usedBytes: z.number().nullable(),
      availBytes: z.number().nullable(),
      // When the volume was last resized. Optional/defaulted for back-compat.
      lastModifiedAt: z.string().nullable().default(null),
      // Grow-only autoscale policy (null when not configured / not fetched).
      autoscale: z
        .object({
          growthPercent: z.number().nullable(),
          minIncrementGb: z.number().nullable(),
          maxSizeGb: z.number().nullable(),
        })
        .nullable()
        .default(null),
      // Org entitlement: can this plan modify disk without a compute upgrade?
      // null = unknown (no PAT, or entitlement lookup skipped/failed).
      modifiable: z.boolean().nullable().default(null),
    })
    .nullable(),
  pgConfig: z.record(z.string(), z.unknown()).nullable(),
  pooler: PoolerConfig.nullable(),
  backups: Backups.nullable(),
  upgrade: UpgradeEligibility.nullable(),
  functions: EdgeFunctions,
  functionStats: z.array(FunctionUsage),
  buckets: StorageBuckets,
  // Security config planes (auth / network / SSL). Null in no-PAT mode (no
  // Management API); nullable + defaulted for back-compat with analysis.json
  // written before this plane existed. Each sub-plane is independently nullable
  // (a single endpoint can 403 on a restricted PAT without nulling the rest).
  security: z
    .object({
      auth: AuthConfig.nullable(),
      networkRestrictions: NetworkRestrictions.nullable(),
      sslEnforcement: SslEnforcement.nullable(),
    })
    .nullable()
    .default(null),
  advisors: z.object({
    performance: z.array(Advisor),
    security: z.array(Advisor),
  }),
  // Data API surface (work-pg-analyser#15). schemas: PostgREST's exposed
  // schemas (null: not fetched, e.g. no PAT). extraSearchPath: PostgREST's
  // db_extra_search_path, the schemas pg_graphql sees on a Data API request
  // (work-pg-analyser#63; absent or null: not known). usage: per-path
  // edge_logs counts over `days` (null: not fetched or the logs query failed).
  // Defaulted for back-compat with analysis.json written before this plane
  // existed.
  dataApi: z
    .object({
      schemas: z.array(z.string()).nullable(),
      extraSearchPath: z.array(z.string()).nullable().optional(),
      usage: z.array(DataApiPathUsage).nullable(),
      days: z.number(),
    })
    .nullable()
    .default(null),
  apiCounts: ApiCounts.shape.result,
  sql: z.object({
    dbSize: z.string().nullable(),
    // Database size in bytes - lets findings attribute disk usage to the
    // largest tables as a fraction of the whole. Defaulted for back-compat.
    dbSizeBytes: z.number().nullable().default(null),
    cacheHitPct: z.number().nullable(),
    indexHitPct: z.number().nullable(),
    // Total heap blocks accessed since stats reset - the activity floor that
    // gates the cache-hit finding/positive. Defaulted for back-compat.
    cacheBlocksAccessed: z.number().nullable().default(null),
    statsResetAge: z.string().nullable(),
    // Per-table counter reset window (pg_stat_database) - distinct from the
    // pg_stat_statements reset above. Unused-index / dead-tuple / cache-hit
    // signals are relative to this. Defaulted null for back-compat.
    tableStatsResetAge: z.string().nullable().default(null),
    // pg_stat_statements_info.dealloc: cumulative count of entries evicted since
    // reset. > 0 means the pg_stat_statements table hit its max and the top-N /
    // outliers are a lossy sample. Defaulted for back-compat.
    statementsDealloc: z.number().nullable().default(null),
    pgSettings: SqlRows,
    topStatements: SqlRows,
    topByCalls: SqlRows,
    // Per-query I/O + latency-stability depth. Defaulted for back-compat.
    queryIoStats: SqlRows.default([]),
    // index_advisor CREATE INDEX recommendations for heavy statements. Populated
    // ONLY when the superuser SQL tier is used AND index_advisor + hypopg are
    // installed (pg-analyser never CREATEs them). Empty otherwise. Back-compat default.
    indexAdvisor: SqlRows.default([]),
    // Unlogged tables in app schemas (relpersistence='u') - not crash-safe,
    // truncated on failover. Both tiers. Back-compat default.
    unloggedTables: SqlRows.default([]),
    biggestTables: SqlRows,
    // Measured (pgstattuple_approx) reclaimable space on the biggest tables -
    // populated ONLY when the extension is installed + superuser SQL. Empty
    // otherwise (findings fall back to the pg_stats estimate). Back-compat default.
    bloatExact: SqlRows.default([]),
    // Version-gated planes: empty unless the server major supports them
    // (pg_stat_io PG16+, pgss jit_* fields PG15+, checkpointer view split at
    // PG17 - both checkpointer variants alias one shape). Back-compat defaults.
    ioByBackend: SqlRows.default([]),
    // pg_stat_bgwriter (buffers_clean, maxwritten_clean, buffers_alloc). Back-compat default.
    bgwriter: SqlRows.default([]),
    // pg_stat_slru (PG13+): per-SLRU hit/read/zeroed counters, each row with its
    // own stats_reset; multixact_slru_misses reads the two MultiXact rows.
    slru: SqlRows.default([]),
    // Foreign-key parent tables with their UPDATE totals (multixact_slru_misses
    // evidence: candidates for a share-locked row that is also updated).
    // Back-compat default: an older analysis.json adds no candidates line.
    fkParentUpdates: SqlRows.default([]),
    jitTopStatements: SqlRows.default([]),
    checkpointer: SqlRows.default([]),
    indexStats: SqlRows,
    duplicateIndexes: SqlRows,
    rlsUnindexed: SqlRows,
    seqScanHeavy: SqlRows,
    bloat: SqlRows,
    trafficProfile: SqlRows,
    // Per-table I/O breakdown (pg_statio_user_tables): heap/idx/TOAST blocks
    // read vs cached + hit ratios. Powers per-relation IO attribution and the
    // TOAST cache-cold finding. Internal composed field; defaulted for
    // back-compat with analysis.json written before the query existed.
    tableIoStats: SqlRows.default([]),
    deadTuples: SqlRows,
    txidWraparound: SqlRows,
    // Database-level transaction-ID age (includes catalogs). Back-compat default.
    databaseFreezeAge: SqlRows.default([]),
    // Multixact-ID wraparound (separate 2B ceiling from txid). Back-compat default.
    multixactWraparound: SqlRows.default([]),
    // Tables never (auto)vacuumed with meaningful rows. Back-compat default.
    neverVacuumed: SqlRows.default([]),
    // Foreign keys with no covering index (slow cascades / lock escalation).
    fkUnindexed: SqlRows.default([]),
    // Tables / views anon or authenticated can read or write (has_table_privilege,
    // PUBLIC grants included), every non-system schema; the finding filters to
    // the exposed ones. Back-compat default.
    dataApiGrants: SqlRows.default([]),
    // Invalid / not-ready indexes (failed CONCURRENTLY builds). Back-compat.
    invalidIndexes: SqlRows.default([]),
    // Managed-schema (auth/storage) base tables missing a primary key - a
    // schema-tamper / auth-takeover integrity signal. Back-compat default.
    managedNoPk: SqlRows.default([]),
    // Top WAL-generating statements (pg_stat_statements.wal_bytes). Back-compat.
    topByWal: SqlRows.default([]),
    // Large app tables with a low all-visible page fraction (index-only-scan
    // readiness / vacuum lag). Back-compat default.
    visibilityMap: SqlRows.default([]),
    // High-update app tables with a low HOT-update ratio (index write-
    // amplification + bloat). Back-compat default.
    hotUpdates: SqlRows.default([]),
    // Table write churn (writes per live row per day) and statements near their
    // effective statement_timeout (work-pg-analyser#46). Back-compat defaults:
    // an older analysis.json lacks both, so the findings skip.
    tableChurn: SqlRows.default([]),
    timeoutRisk: SqlRows.default([]),
    // Statements with a pgvector distance operator, longer text and blocks per
    // call (src/vectorshapes.ts). Back-compat default: absent = not measured.
    vectorStatements: SqlRows.default([]),
    // Collation version drift (work-pg-analyser#52), PG15+ only (empty below
    // it and on an older analysis.json): every database's recorded vs actual
    // collation version, collation objects whose recorded version differs, and
    // the indexes on the database default collation (read only when the
    // connected database differs). See collation.ts. Back-compat defaults.
    collationDb: SqlRows.default([]),
    collationObjects: SqlRows.default([]),
    collationDefaultIndexes: SqlRows.default([]),
    // Lock-table headroom (work-pg-analyser#54): the settings behind the nominal
    // lock-table slots (one row), relation counts by scope and relkind, and
    // SIReadLock counts (one row). Back-compat defaults: absent = not measured.
    lockCapacity: SqlRows.default([]),
    lockRelations: SqlRows.default([]),
    predLocks: SqlRows.default([]),
    // Whether the PUBLIC role can CREATE in schema public. Back-compat default.
    publicSchemaCreate: SqlRows.default([]),
    // SECURITY DEFINER trigger functions (excluded from the RPC-exec lints).
    secdefTriggerFns: SqlRows.default([]),
    replicationSlots: SqlRows,
    // Prepared transactions holding XIDs. Back-compat default.
    preparedXacts: SqlRows.default([]),
    // Backends holding old xmin or xid. Back-compat default.
    xminHolders: SqlRows.default([]),
    // Standby replicas via hot_standby_feedback. Back-compat default.
    replicationXmin: SqlRows.default([]),
    // Standbys seen from the primary (pg_stat_replication: state, lag stages)
    // and the primary's own values of the replica-relevant GUCs, read only when
    // --replica-db-url is given (work-pg-analyser#53). Back-compat defaults.
    replicationStandbys: SqlRows.default([]),
    replicaGucs: SqlRows.default([]),
    // Forced anti-wraparound autovacuum workers in flight. Back-compat default.
    antiWraparoundVacuums: SqlRows.default([]),
    rlsPolicies: SqlRows,
    // RLS policy dependency graph (pg_depend): which tables/functions each
    // policy's expressions reference. Powers the self-reference / cross-table /
    // volatile-function findings. Back-compat default.
    rlsPolicyDeps: SqlRows.default([]),
    connections: SqlRows,
    roleStats: SqlRows,
    // Role-scoped GUC overrides (pg_roles.rolconfig): whether a role carries a
    // session lock_timeout / statement_timeout. Feeds lock_forensics. Internal
    // composed field; back-compat default.
    roleConfig: SqlRows.default([]),
    // Custom LOGIN roles with SUPERUSER / BYPASSRLS / REPLICATION, and extension-
    // member tables anon can write with RLS off (work-pg-analyser#58 H2).
    // Back-compat defaults: an older analysis.json lacks both, so the findings skip.
    privilegedRoles: SqlRows.default([]),
    extensionAnonTables: SqlRows.default([]),
    // plpgsql functions in application schemas whose source raises SQLSTATE 40001,
    // with who can EXECUTE them (work-pg-analyser#66, src/rpcretrysql.ts). The
    // function body is never collected. Back-compat default: absent = not measured.
    rpcSerializationFns: SqlRows.default([]),
    longRunning: SqlRows,
    locks: SqlRows,
    blocking: SqlRows,
    storageUsage: SqlRows,
    // Extension inventory + pgvector index health. Defaulted for back-compat
    // with analysis.json written before these queries existed (an internal
    // composed field, not an external API response - the no-.default rule is
    // about masking upstream API shape drift, which does not apply here).
    extensions: SqlRows.default([]),
    unindexedVectors: SqlRows.default([]),
    // Existing ANN (hnsw/ivfflat) index inventory + storage economics.
    // Defaulted for back-compat with analysis.json predating the query.
    vectorIndexes: SqlRows.default([]),
    // WAL-archiving state (pg_stat_archiver + archive_mode) - the SQL proxy for
    // PITR when the Management API backups plane is absent. Defaulted for
    // back-compat with analysis.json written before the query existed.
    walArchiving: SqlRows.default([]),
    // Sequences (esp. int4/serial) approaching their max value - a live
    // exhaustion risk on high-insert tables. Defaulted for back-compat.
    sequenceExhaustion: SqlRows.default([]),
    // Cluster-wide page-checksum failure counters (pg_stat_database). Both
    // modes; nonzero = on-disk corruption. Defaulted for back-compat.
    checksumFailures: SqlRows.default([]),
    // pg_wal directory size (superuser only). Feeds disk-footprint math.
    // Empty when not superuser / not granted pg_monitor. Back-compat default.
    walDirSize: SqlRows.default([]),
    // Database size vs the sum of its relations' forks (both SQL tiers) and the
    // file-level view of the gap (superuser + pg_ls_dir only). One row each;
    // empty when not collected. src/sizegap.ts. Back-compat default.
    sizeGap: SqlRows.default([]),
    orphanFiles: SqlRows.default([]),
    // amcheck integrity results (opt-in, superuser + extension gated). One row
    // per corruption hit; empty means "not run" OR "ran clean". Back-compat.
    amcheckIndex: SqlRows.default([]),
    amcheckHeap: SqlRows.default([]),
    // Host-based auth rules (pg_hba_file_rules) - the SQL proxy for SSL
    // enforcement when the Management API ssl-enforcement plane is absent.
    hbaRules: SqlRows.default([]),
    // Lost or pending configuration (work-pg-analyser#56). configState: pg_settings
    // rows that are pending a restart or instance-sized, with source / boot_val
    // (both tiers). fileSettings: pg_file_settings rows with an error or for a
    // pending parameter (superuser tier only; empty on the PAT tier). Back-compat
    // defaults: an older analysis.json lacks both, so the findings skip.
    configState: SqlRows.default([]),
    fileSettings: SqlRows.default([]),
    // Auth adoption (auth schema) + scheduled-job health (pg_cron). SQL-derived
    // so both modes get them; defaulted for back-compat.
    authAudit: SqlRows.default([]),
    authMfa: SqlRows.default([]),
    cronJobs: SqlRows.default([]),
    // Maintenance signals (work-pg-analyser#58 H1, src/maintsql.ts): tables with
    // autovacuum switched off, transaction_timeout / idle_session_timeout as set
    // per database / role / server, and the LISTEN/NOTIFY queue. OPTIONAL, not
    // defaulted: an analysis.json from before the planes lacks them (the
    // findings skip), and a plane that failed or was not reachable at collection
    // is [] with a collection note, like every other SQL plane.
    autovacuumDisabled: SqlRows.optional(),
    sessionTimeouts: SqlRows.optional(),
    notifyQueue: SqlRows.optional(),
    // ASH-lite wait-event samples (Check 6): an array of point-in-time
    // histograms taken ~500ms apart during collection. Repeated 'Lock' waits =
    // live contention during the run. Back-compat default.
    waitSamples: z.array(SqlRows).default([]),
    // Retrospective lock-wave summary from the server logs (Check 1, superuser +
    // probe-gated). PRIVACY: parsed counts + reconstructed literal-free sample
    // phrases only - never raw log text. Null when not attempted / not readable.
    lockWave: z
      .object({
        coverage: z.object({
          from: z.string().nullable(),
          to: z.string().nullable(),
          files: z.number(),
          bytesScanned: z.number(),
        }),
        buckets: z.array(
          z.object({
            minute: z.string(),
            waiting: z.number(),
            maxWaitMs: z.number(),
            acquired: z.number(),
            cancelsLock: z.number(),
            cancelsStmt: z.number(),
            cancelsUser: z.number(),
            deadlocks: z.number(),
            // Who waited for what (<= 20 per bucket). Optional so analysis.json
            // written before wait events were kept still parses. Lock metadata
            // and session labels only - never statement text.
            events: z
              .array(
                z.object({
                  minute: z.string(),
                  kind: z.enum(["waiting", "acquired"]),
                  mode: z.string(),
                  relid: z.number().nullable(),
                  relation: z.string().nullable(),
                  pid: z.number(),
                  holders: z.array(z.number()),
                  queue: z.array(z.number()),
                  waitMs: z.number(),
                  appName: z.string().nullable(),
                  userName: z.string().nullable(),
                  holderApps: z.array(z.string()),
                }),
              )
              .optional(),
          }),
        ),
        topRelations: z.array(
          z.object({ relid: z.number(), name: z.string().nullable(), hits: z.number() }),
        ),
        samples: z.array(z.string()),
      })
      .nullable()
      .default(null),
    freezeLog: z
      .object({
        mustVacuumWithin: z.number().nullable(),
        // Added with the PG16 wording + multixact variants (work-pg-analyser#51).
        // optional(), not default(0): a snapshot stored before then never counted
        // them, so "absent" is "not recorded", not "none seen".
        mustVacuumMultixactsBefore: z.number().nullable().optional(),
        oldestXminWarnings: z.number(),
        oldestMultixactWarnings: z.number().optional(),
        antiWraparoundVacuums: z.number(),
        relations: z.array(z.string()),
        samples: z.array(z.string()),
      })
      .nullable()
      .default(null),
    // Statement-timeout cancellations counted per day from the same server-log
    // read (stmttimeout.ts). Counts and role names only - never query text.
    timeoutLog: z
      .object({
        total: z.number(),
        /** Newest days first, date as logged (server timezone). */
        days: z.array(z.object({ day: z.string(), count: z.number() })),
        /** Roles from the log line (csvlog user_name or a %u@%d prefix); empty when the format has none. */
        users: z.array(z.object({ user: z.string(), count: z.number() })),
        coverage: z.object({
          method: z.enum(["grep", "tail"]),
          files: z.number().optional(),
          bytesScanned: z.number().optional(),
          truncated: z.boolean().optional(),
        }),
      })
      .nullable()
      .default(null),
    // Data-corruption signatures counted from the same server-log read
    // (corruptionlog.ts, work-pg-analyser#55): families, per-day counts, relation
    // names. Counts and identifiers only - never a log line, message or query text.
    corruptionLog: z
      .object({
        /** Lines counted (the same event in stderr, csvlog and jsonlog counts once). */
        total: z.number(),
        /** Most lines first. first/last are UTC "YYYY-MM-DD HH:MM:SS", or "unknown" when the line has no timestamp. */
        families: z.array(
          z.object({ id: z.string(), count: z.number(), first: z.string(), last: z.string() }),
        ),
        /** UTC day, newest first. */
        days: z.array(z.object({ day: z.string(), count: z.number() })),
        /** SQLSTATE where the log line carries it (csvlog, jsonlog, or %e in a stderr prefix). */
        codes: z.array(z.object({ code: z.string(), count: z.number() })),
        /** Relation named by the message or its vacuum CONTEXT; collect.ts adds the schema.table for file paths and TOAST tables. */
        relations: z.array(z.object({ name: z.string(), count: z.number() })),
        coverage: z.object({
          method: z.enum(["grep", "tail"]),
          files: z.number().optional(),
          bytesScanned: z.number().optional(),
          truncated: z.boolean().optional(),
        }),
      })
      .nullable()
      .default(null),
    // Collation version warnings counted from the same server-log read
    // (collation.ts). Counts, database and collation names and version strings
    // only - never log text. Every new connection to a mismatched database logs
    // one database-level warning, so the counts are connections, not events.
    collationLog: z
      .object({
        databaseWarnings: z.number(),
        collationWarnings: z.number(),
        /** "has no actual (collation) version, but a version was recorded" lines. */
        noActualVersion: z.number(),
        databases: z.array(z.object({ name: z.string(), count: z.number() })),
        collations: z.array(z.object({ name: z.string(), count: z.number() })),
        /** Distinct recorded/actual pairs from the DETAIL text, in order first seen, capped. */
        versions: z.array(
          z.object({
            scope: z.enum(["database", "collation"]),
            recorded: z.string(),
            actual: z.string(),
          }),
        ),
        firstDay: z.string().nullable(),
        lastDay: z.string().nullable(),
        coverage: z.object({
          method: z.enum(["grep", "tail"]),
          files: z.number().optional(),
          bytesScanned: z.number().optional(),
          truncated: z.boolean().optional(),
        }),
      })
      .nullable()
      .default(null),
    // Lock-table exhaustion errors (SQLSTATE 53200, hint max_locks_per_transaction
    // or max_pred_locks_per_transaction) counted per day from the same server-log
    // read (locktable.ts). Counts and role names only - never the statement.
    lockTableLog: z
      .object({
        total: z.number(),
        /** Errors whose hint names max_locks_per_transaction. */
        locks: z.number(),
        /** Errors whose hint names max_pred_locks_per_transaction. */
        predLocks: z.number(),
        /** Busiest days first, date as logged (server timezone). */
        days: z.array(z.object({ day: z.string(), count: z.number() })),
        users: z.array(z.object({ user: z.string(), count: z.number() })),
        coverage: z.object({
          method: z.enum(["grep", "tail"]),
          files: z.number().optional(),
          bytesScanned: z.number().optional(),
          truncated: z.boolean().optional(),
        }),
      })
      .nullable()
      .default(null),
    // Restart history from the same server-log tails (restartlog.ts): each
    // startup paired with the stop before it. Timestamps + enums only.
    restartLog: z
      .object({
        total: z.number(),
        restarts: z.array(
          z.object({
            at: z.string(),
            stopAt: z.string().nullable(),
            stopMode: z.enum(["fast", "smart", "immediate"]).nullable(),
            shutdownCheckpoint: z.enum(["none", "started", "completed"]),
            shutDownLogged: z.boolean(),
            // null: a crash line with no start line after it in the scanned
            // text (verdict crash_start_unseen); older analysis.json always
            // carried a value.
            startup: z.enum(["clean", "recovery"]).nullable(),
            verdict: z.enum([
              "clean",
              "clean_stop_unseen",
              "stop_cut_off_clean_start",
              "stop_cut_off_recovered",
              "crash",
              "crash_start_unseen",
            ]),
            // The child-exit line the postmaster logged just before this start
            // (restartlog.ts CrashCause); absent on older analysis.json.
            crash: z
              .object({
                at: z.string(),
                process: z.string(),
                signal: z.number().nullable(),
                signalName: z.string().nullable(),
                exitCode: z.number().nullable(),
                kind: z.string(),
                command: z.string().nullable(),
              })
              .optional(),
          }),
        ),
        // UTC span of the matched lines, and what the scan read: a filtered
        // read of whole uncompressed files ("grep") or the lock-wave tails
        // ("tail", the fallback). truncated = stopped at the byte budget.
        coverage: z
          .object({
            from: z.string(),
            to: z.string(),
            files: z.number().optional(),
            bytesScanned: z.number().optional(),
            method: z.enum(["grep", "tail"]).optional(),
            truncated: z.boolean().optional(),
            lines: z.number().optional(),
            segments: z.array(z.object({ from: z.string(), to: z.string() })).optional(),
          })
          .optional(),
      })
      .nullable()
      .default(null),
  }),
  metrics: z.object({
    available: z.boolean(),
    samples: z.array(MetricSample),
  }),
  trends: z.array(TrendSeries),
  // Replicas probed over --replica-db-url (replicas.ts). Back-compat default.
  replicas: z.array(ReplicaSnapshot).default([]),
  // Contention episodes from the native-resolution Prometheus incident scan
  // (Check 2 of the lock-contention plan). Separate from `trends` (which is the
  // downsampled 30d pass); empty when no Prometheus is configured or no burst
  // was found. Back-compat default.
  contentionEpisodes: z
    .array(
      z.object({
        from: z.number(),
        to: z.number(),
        series: z.array(z.string()),
        rollbackTotal: z.number(),
        peakActive: z.number(),
      }),
    )
    .default([]),
  // Upstream sync check; nullable + defaulted for back-compat with analysis.json
  // written before the check existed.
  sync: SyncStatus.nullable().default(null),
  // LLM narrative (Markdown) from `narrate`; embedded in report.html on demand.
  narrative: z.string().nullable().default(null),
  errors: z.array(z.object({ source: z.string(), message: z.string() })),
});
export type Analysis = z.infer<typeof Analysis>;
