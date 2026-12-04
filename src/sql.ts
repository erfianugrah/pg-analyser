import { NON_APP_SCHEMAS_SQL } from "./appschema.ts";
import { SIZED_PARAMS } from "./configstate.ts";
import { gucMsSql, MAINT_QUERIES } from "./maintsql.ts";
import { managedRoleSql } from "./managedroles.ts";
import { RPC_QUERIES } from "./rpcretrysql.ts";

/**
 * The perf diagnostic query set. Sourced from the Supabase Postgres
 * best-practices `monitor-` rules and the Supabase RLS performance guide.
 *
 * All read-only, run via the Management API read-only SQL runner (as
 * supabase_read_only_user). pg_stat_statements lives in the `extensions`
 * schema on hosted Supabase, but self-hosted Postgres installs it wherever
 * search_path pointed at CREATE EXTENSION time (typically `public`). The
 * pgss planes below are schema-qualified, so collect resolves the real
 * schema once via the `pgssSchema` probe and rewrites them with
 * withPgssSchema() - a bare `extensions.` reference silently empties every
 * pgss plane on a self-hosted DB (seen 2026-08-10).
 */

// The hosted-Supabase location; also the fallback when the probe can't run.
export const PGSS_DEFAULT_SCHEMA = "extensions";

// The QUERIES keys that reference extensions.pg_stat_statements[_info] and
// must be rewritten when the extension lives elsewhere.
export const PGSS_KEYS = [
  "statsResetAge",
  "topStatements",
  "topByCalls",
  "queryIoStats",
  "indexAdvisor",
  "topByWal",
  "jitTopStatements",
  "timeoutRisk",
  "vectorStatements",
] as const;

// Rewrite the pgss planes for a resolved extension schema. The schema comes
// from pg_extension on the target DB - validate it as a plain identifier
// before inlining (the SQL here takes no bind params); anything else falls
// back to the hosted default. Inline it QUOTED: the probe returns nspname
// verbatim, and an unquoted `Stats.pg_stat_statements` case-folds to `stats`
// and fails every pgss plane into a collection note.
export function withPgssSchema(
  schema: string | undefined,
): Partial<Record<(typeof PGSS_KEYS)[number], string>> {
  const s = schema && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema) ? schema : PGSS_DEFAULT_SCHEMA;
  if (s === PGSS_DEFAULT_SCHEMA) return {};
  const ident = `"${s.replaceAll('"', '""')}"`;
  const out: Partial<Record<(typeof PGSS_KEYS)[number], string>> = {};
  for (const k of PGSS_KEYS) {
    out[k] = QUERIES[k].replaceAll("extensions.pg_stat_statements", `${ident}.pg_stat_statements`);
  }
  return out;
}

// Platform / Studio / introspection queries that swamp pg_stat_statements but
// are not the user's workload. Excluded from the outliers view (footnoted).
// Two layers: substring matches (catalog/introspection/dashboard reads) here,
// and a statement-type prefix filter (DDL / transaction-control / migrations)
// in NOT_APP_STATEMENT below - together they keep the outliers view to actual
// application SELECT/INSERT/UPDATE/DELETE workload.
const PLATFORM_NOISE = [
  "%pg_timezone_names%",
  "%pg_available_extensions%",
  "%pgbouncer%",
  "%pg_backup_%",
  "%pg_stat_statements%",
  "%information_schema%",
  "%pg_class%",
  "%pg_namespace%",
  "%pg_attribute%",
  "%pg_proc%",
  "%pg_catalog%",
  "%pg_get_%",
  // Migrations (Supabase's own tracking schema + generic migration tables).
  "%supabase_migrations%",
  "%schema_migrations%",
  // Dashboard / Studio / ORM introspection reads of the system catalogs.
  "%pg_stat_%",
  "%pg_roles%",
  "%pg_database%",
  "%pg_settings%",
  "%pg_indexes%",
  "%pg_tables%",
  "%pg_type%",
  "%pg_index%",
  "%pg_constraint%",
  "%pg_description%",
  "%pg_depend%",
  "%pg_enum%",
  "%current_setting%",
  "%set_config%",
  // Supabase-internal service schemas (not the user's app tables).
  "%realtime.%",
  "%_realtime.%",
  "%graphql.%",
  "%pgrst%",
  // Realtime's own publication poll (pg_publication_tables / pg_publication) -
  // a platform service query, not app workload; without this it can slip into
  // the outliers / latency-variance views once Realtime is enabled.
  "%pg_publication%",
  // Replication-slot management (create/drop logical slot) - platform / Realtime
  // plumbing, not app workload; keeps the slot-ensure call out of the outliers.
  "%replication_slot%",
  // pg_net's background worker: the request-queue pop and the response-table
  // reaper run every second whether or not the app calls net.http_*(). On an
  // idle database they were 66% of "database time" (measured) - platform
  // housekeeping, not a tuning target. The app's own net.http_post(...) calls
  // reference neither table and stay visible.
  "%net.http_request_queue%",
  "%net._http_response%",
]
  .map((p) => `'${p}'`)
  .join(",");

// The app-workload predicate every pg_stat_statements view uses. PostgREST's
// request queries ARE the Data API workload, and each one is
// `WITH pgrst_source AS (...)` that also contains pg_catalog.count(...) and
// current_setting('response.headers', ...) - so %pgrst%, %pg_catalog% and
// %current_setting% above dropped every Data API query from the top lists.
// PostgREST's own schema-cache / config reads have no pgrst_source and stay out.
const APP_QUERY = `(query not ilike all (array[${PLATFORM_NOISE}]) or query ilike '%pgrst_source%')`;

// The RPC function a PostgREST request calls. The function name sits after the
// parameter list, past the 160-char query text cut, so it is extracted from the
// full text into its own column. PostgREST quotes the call as "schema"."fn"(
// and aliases its result as pgrst_call; the greedy argument match ends at
// ') pgrst_call', so nested casts and functions do not truncate the match.
// pg_catalog.count(...) is unquoted and has no pgrst_call alias, so it never matches.
export const RPC_FN_SQL = `case when query ilike '%pgrst_source%' then substring(query from '("[^"]+"\\."[^"]+")\\(.*\\)\\s+pgrst_call') end`;

// Which service or role ran the statement, from the pg_stat_statements userid.
// Auth (GoTrue) connects as supabase_auth_admin and Storage as
// supabase_storage_admin; their statements carry no schema prefix, so the text
// alone reads like app queries. PostgREST connects as `authenticator` and
// switches into the JWT's role (anon / authenticated / service_role) per
// request (Supabase roles guide), so those four are the Data API.
// supabase_realtime_admin is the nologin owner of the realtime.* functions
// (supabase/realtime schema SQL). Realtime's own connection is supabase_admin
// (Supabase timeouts guide: "Used by Realtime and for project configuration"),
// shared with upgrades and automations, so it is NOT labelled Realtime: a label
// would claim a cause the userid cannot tell apart. Every other role is shown
// by its own name, which is how app roles and monitoring roles (a datadog or
// exporter role, say) appear; NULL only when the role no longer exists.
const SERVICE_BY_ROLE: Record<string, string> = {
  supabase_auth_admin: "Auth",
  supabase_storage_admin: "Storage",
  supabase_realtime_admin: "Realtime",
  authenticator: "Data API",
  anon: "Data API",
  authenticated: "Data API",
  service_role: "Data API",
};
const SERVICE_SQL = `(select case r.rolname ${Object.entries(SERVICE_BY_ROLE)
  .map(([role, service]) => `when '${role}' then '${service}'`)
  .join(" ")} else r.rolname end from pg_roles r where r.oid = userid)`;

// Statement types that are not ongoing application workload: transaction
// control, DDL, migrations, session/admin commands. A POSIX regex anchored at
// the statement start, so it matches the verb without false-flagging a table
// whose name merely contains one of these words. Kept as a single string so it
// reads as one exclusion; the words appear only inside this quoted literal, not
// as operations (the read-only-query test strips literals before scanning).
const NOT_APP_STATEMENT =
  "^\\s*(begin|commit|rollback|savepoint|release|set|show|reset|discard|" +
  "create|alter|drop|comment|grant|revoke|truncate|vacuum|analyze|reindex|" +
  "cluster|copy|explain|deallocate|listen|notify|prepare|checkpoint|lock)\\M";

/**
 * The pg_stat_io per-backend-type query (see QUERIES.ioByBackend). `extraCols`
 * is spliced after the last column, starting with a comma.
 */
function ioByBackendSql(extraCols: string): string {
  return /* sql */ `
    select
      backend_type,
      sum(reads) as reads,
      round(sum(read_time)::numeric, 1) as read_ms,
      sum(writes) as writes,
      round(sum(write_time)::numeric, 1) as write_ms,
      sum(writebacks) as writebacks,
      sum(extends) as extends,
      sum(hits) as hits,
      sum(evictions) as evictions,
      sum(fsyncs) as fsyncs,
      round(sum(fsync_time)::numeric, 1) as fsync_ms,
      sum(reads) filter (where object = 'relation') as rel_reads,
      sum(reads) filter (where object = 'relation' and context = 'normal') as rel_normal_reads,
      sum(hits) filter (where object = 'relation' and context = 'normal') as rel_normal_hits,
      sum(writes) filter (where object = 'relation' and context = 'normal') as rel_normal_writes,
      round((sum(write_time) filter (where object = 'relation' and context = 'normal'))::numeric, 1) as rel_normal_write_ms,
      sum(evictions) filter (where object = 'relation' and context = 'normal') as rel_normal_evictions,
      sum(fsyncs) filter (where object = 'relation' and context = 'normal') as rel_normal_fsyncs,
      sum(reads) filter (where object = 'relation' and context = 'bulkread') as rel_bulkread_reads,
      sum(hits) filter (where object = 'relation' and context = 'bulkread') as rel_bulkread_hits,
      sum(writes) filter (where object = 'relation' and context = 'bulkwrite') as rel_bulkwrite_writes,
      sum(writes) filter (where object = 'relation' and context = 'vacuum') as rel_vacuum_writes,
      sum(writes) filter (where object = 'wal') as wal_writes,
      sum(fsyncs) filter (where object = 'wal') as wal_fsyncs,
      sum(writes) filter (where object = 'temp relation') as temp_writes${extraCols}
    from pg_stat_io
    group by backend_type
    order by coalesce(sum(read_time), 0) + coalesce(sum(write_time), 0) desc`;
}

export const QUERIES = {
  // Where the pg_stat_statements extension is installed (its extnamespace).
  // Hosted Supabase: `extensions`; self-hosted: usually `public`. Empty when
  // the extension is not installed - the pgss planes then fail as before and
  // safe() records the note.
  pgssSchema: /* sql */ `
    select n.nspname as schema
    from pg_extension e
    join pg_namespace n on n.oid = e.extnamespace
    where e.extname = 'pg_stat_statements'`,

  dbSize: /* sql */ `
    select
      pg_size_pretty(pg_database_size(current_database())) as db_size,
      pg_database_size(current_database()) as db_size_bytes`,

  // Table + index cache-hit ratio. Only meaningful relative to how long stats
  // have accumulated (see statsResetAge) - a fresh reset shows a misleading 100%.
  cacheHit: /* sql */ `
    select
      round(sum(heap_blks_hit) * 100.0
        / nullif(sum(heap_blks_hit + heap_blks_read), 0), 2) as cache_hit_pct,
      -- total heap blocks touched since stats reset. The cache-hit RATIO is
      -- meaningless on a tiny/idle DB (cold-start reads dominate), so findings
      -- gate on this volume before flagging a low ratio.
      sum(heap_blks_hit + heap_blks_read) as heap_blks_accessed,
      (select round(sum(idx_blks_hit) * 100.0
        / nullif(sum(idx_blks_hit + idx_blks_read), 0), 2)
       from pg_statio_user_indexes) as index_hit_pct
    from pg_statio_user_tables`,

  // How long pg_stat_statements has been accumulating. Cache-hit % and the
  // outliers/calls views are only interpretable against this window.
  statsResetAge: /* sql */ `
    select (now() - stats_reset)::text as stats_age, dealloc
    from extensions.pg_stat_statements_info`,

  // How long the PER-TABLE / per-index counters (pg_stat_database) have been
  // accumulating. This is a DIFFERENT reset from pg_stat_statements_info above:
  // unused-index, dead-tuple, and cache-hit signals are all relative to THIS
  // window, so a recent reset makes them low-confidence.
  tableStatsResetAge: /* sql */ `
    select (now() - stats_reset)::text as stats_age
    from pg_stat_database
    where datname = current_database()`,

  // Perf-relevant server settings - the API config endpoint returns {} on many
  // projects, so read them from pg_settings directly.
  pgSettings: /* sql */ `
    select name, setting, unit
    from pg_settings
    where name in (
      'max_connections', 'shared_buffers', 'effective_cache_size', 'work_mem',
      'maintenance_work_mem', 'statement_timeout', 'lock_timeout',
      'idle_in_transaction_session_timeout', 'random_page_cost',
      'max_parallel_workers', 'max_parallel_workers_per_gather', 'server_version',
      -- tuning-finding inputs (see findings.ts config section): checkpoint
      -- pacing, planner stats depth, I/O timing capture, prefetch concurrency,
      -- WAL compression, and whether page checksums are on.
      'checkpoint_completion_target', 'max_wal_size', 'checkpoint_timeout',
      -- background-writer pacing (client_backend_writes_high evidence)
      'bgwriter_lru_maxpages', 'bgwriter_lru_multiplier', 'bgwriter_delay',
      'default_statistics_target',
      'track_io_timing', 'effective_io_concurrency', 'wal_compression',
      'data_checksums',
      -- lock-observability posture (lock_forensics finding): whether lock waits
      -- are logged at all, and the wait threshold before one is logged.
      'log_lock_waits', 'deadlock_timeout',
      -- transaction-ID freeze tuning (autovacuum_freeze_tuning finding):
      -- autovacuum on/off and max_age thresholds for both txid and multixact.
      'autovacuum', 'autovacuum_freeze_max_age', 'autovacuum_multixact_freeze_max_age',
      'vacuum_freeze_min_age', 'vacuum_freeze_table_age',
      'autovacuum_max_workers', 'autovacuum_naptime', 'autovacuum_vacuum_cost_delay',
      'autovacuum_vacuum_cost_limit',
      'hot_standby_feedback',
      -- MultiXact SLRU cache sizes (multixact_slru_misses evidence): server-start
      -- settings that exist from PG17; PG16 and earlier have fixed sizes.
      'multixact_member_buffers', 'multixact_offset_buffers'
    )
    order by name`,

  // Lost or pending configuration (work-pg-analyser#56, src/configstate.ts).
  // Both tiers: pending_restart is visible to every role (guc_funcs.c fills it
  // without a privilege check), as are source / boot_val / context; only
  // sourcefile and sourceline are masked below pg_read_all_settings, and this
  // does not select them. The instance-sized parameters come with their stock
  // value (boot_val, same unit as setting) so the finding can say what they fell
  // back to.
  configState: /* sql */ `
    select name, setting, unit, source, boot_val, pending_restart, context
    from pg_settings
    where pending_restart
       or name in (${SIZED_PARAMS.map((n) => `'${n}'`).join(", ")})
    order by name`,

  // Superuser tier only (pg_file_settings is superuser-readable by default;
  // gated on rolePrivileges.file_settings like hbaRules). Rows with an error,
  // plus every entry of a parameter that is pending a restart (the last entry
  // in seqno order is what the next start loads). file is the basename and the
  // quoted path inside an error message is cut to its basename, so no
  // directory layout leaves the database; the value of a parameter whose name
  // suggests a credential or a command line is not copied.
  fileSettings: /* sql */ `
    select
      f.seqno,
      regexp_replace(f.sourcefile, '^.*/', '') as file,
      f.sourceline as line,
      f.name,
      case
        when f.name ~* '(conninfo|password|passphrase|command|secret|token|_key)' then '<redacted>'
        else f.setting
      end as setting,
      f.applied,
      regexp_replace(f.error, '"[^"]*/', '"', 'g') as error
    from pg_file_settings f
    left join pg_settings s on s.name = lower(f.name)
    where f.error is not null or s.pending_restart
    order by f.seqno
    limit 200`,

  // Role-scoped GUC overrides (pg_roles.rolconfig). Both runners can read
  // pg_roles. Used by lock_forensics to check whether a migration role sets a
  // session-scoped lock_timeout (the settled-design guardrail), and to verify
  // per-role statement_timeout claims rather than asserting the platform default.
  roleConfig: /* sql */ `
    select rolname as role, rolconfig
    from pg_roles
    where rolconfig is not null`,

  // Custom (not platform-managed) LOGIN roles that bypass permission checks:
  // SUPERUSER, BYPASSRLS or REPLICATION (work-pg-analyser#58 H2). The managed
  // list is src/managedroles.ts. statement_timeout is the role's own setting
  // from pg_db_role_setting, all databases (setdatabase 0) or this one, the
  // latter winning (ALTER ROLE page); pg_roles.rolconfig carries only the
  // all-databases rows. Absence says nothing about a database-level or
  // postgresql.conf value. is_current marks the role this run connected as.
  privilegedRoles: /* sql */ `
    select
      r.rolname as role,
      r.rolsuper as superuser,
      r.rolbypassrls as bypassrls,
      r.rolreplication as replication,
      r.rolconnlimit as conn_limit,
      (
        select split_part(c, '=', 2)
        from pg_db_role_setting s
        cross join lateral unnest(s.setconfig) c
        where s.setrole = r.oid
          and s.setdatabase in (0, (select oid from pg_database where datname = current_database()))
          and c like 'statement\\_timeout=%'
        order by s.setdatabase desc
        limit 1
      ) as statement_timeout,
      r.rolname = current_user as is_current
    from pg_roles r
    where r.rolcanlogin
      and (r.rolsuper or r.rolbypassrls or r.rolreplication)
      and not ${managedRoleSql("r.rolname")}
    order by r.rolsuper desc, r.rolname
    limit 50`,

  // Extension-member tables (pg_depend deptype 'e', the member-of-extension
  // dependency) that anon can write with RLS off. All schemas: the exposed set
  // is known only in JS (Management API db_schema, else the default), so
  // rolesignals.ts filters. The role comes from pg_roles by name, so a
  // database without anon returns no rows instead of raising (has_table_privilege
  // errors on a missing role; same shape as dataApiGrants). grantors are the
  // ACL grantors of anon's or PUBLIC's write privileges (aclexplode grantee 0 =
  // PUBLIC): REVOKE removes only grants made by the role that runs it.
  // pg_graphql path (work-pg-analyser#63): pg_graphql 1.6.2's
  // sql/load_sql_context.sql builds its schema from the tables of schemas the
  // role has USAGE on (has_schema_privilege) that are also on the request's
  // search_path, relkind r/v/m/f only (a partitioned parent, p, is absent);
  // graphql.rs then needs a primary key (the index or a primary_key_columns
  // comment directive), a valid GraphQL name and a column the role can SELECT
  // before it builds any field, and adds insert / update / delete mutations
  // from the matching privileges. anon_usage, graphql_installed and
  // graphql_shape carry those SQL-visible conditions; the search_path side
  // is PostgREST's db_extra_search_path, which only the Management API knows,
  // so rolesignals.ts applies it.
  extensionAnonTables: /* sql */ `
    select
      n.nspname as schema,
      c.relname as name,
      e.extname as extension,
      pg_get_userbyid(c.relowner) as owner,
      array_to_string(array_remove(array[
        case when has_table_privilege(r.oid, c.oid, 'INSERT') then 'INSERT' end,
        case when has_table_privilege(r.oid, c.oid, 'UPDATE') then 'UPDATE' end,
        case when has_table_privilege(r.oid, c.oid, 'DELETE') then 'DELETE' end,
        case when has_table_privilege(r.oid, c.oid, 'TRUNCATE') then 'TRUNCATE' end
      ], null), ',') as anon_privs,
      (
        select array_to_string(array_agg(distinct pg_get_userbyid(a.grantor)), ',')
        from aclexplode(c.relacl) a
        where a.grantee in (0, r.oid)
          and a.privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
      ) as grantors,
      has_schema_privilege(r.oid, n.oid, 'USAGE') as anon_usage,
      exists (select 1 from pg_extension g where g.extname = 'pg_graphql') as graphql_installed,
      (
        c.relkind = 'r'
        and c.relname ~ '^[_A-Za-z][_0-9A-Za-z]*$'
        and (
          exists (select 1 from pg_index i where i.indrelid = c.oid and i.indisprimary)
          or position('primary_key_columns' in coalesce(obj_description(c.oid, 'pg_class'), '')) > 0
        )
        and exists (
          select 1 from pg_attribute a
          where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
            and has_column_privilege(r.oid, c.oid, a.attnum, 'SELECT')
        )
      ) as graphql_shape
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_depend d
      on d.classid = 'pg_class'::regclass and d.objid = c.oid and d.objsubid = 0 and d.deptype = 'e'
    join pg_extension e on d.refclassid = 'pg_extension'::regclass and e.oid = d.refobjid
    join pg_roles r on r.rolname = 'anon'
    where c.relkind in ('r', 'p')
      and not c.relrowsecurity
      and has_table_privilege(r.oid, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')
      and n.nspname not in ('pg_catalog', 'information_schema')
    order by 1, 2
    limit 100`,

  // waitEventSample: one point-in-time histogram of what active backends are
  // waiting on. Sampled a few times ~500ms apart during collection (ASH-lite):
  // repeated wait_event_type='Lock' is live contention happening DURING the run.
  // Both tiers (pg_stat_activity is readable by the read-only user too).
  waitEventSample: /* sql */ `
    select coalesce(wait_event_type, 'Running') as wait_event_type, count(*)::int as n
    from pg_stat_activity
    where state = 'active' and pid <> pg_backend_pid()
    group by 1`,

  // NOTE: the bounded log-tail read and relation-name resolution are PARAMETERIZED
  // by a filename / relid list, but SqlRunner.run() takes no bind params, so they
  // are built by logTailQuery() / relationNamesQuery() below (values are strictly
  // sanitized before inlining). They are superuser-only (pg_read_file) and each
  // chunk is its own run() call so it inherits the 120s session guard.

  // logDirProbe: three facts before any log parse attempt -
  //  (a) is a log directory readable at all (pg_ls_logdir has EXECUTE revoked
  //      from PUBLIC on hosted Supabase, so this only ever runs as a true
  //      superuser - gate on runner.source === 'superuser' in collect),
  //  (b) what time span the newest files cover (retention - rotation on the
  //      image may keep hours, not days), and
  //  (c) which node we are on (inet_server_addr) - a transaction pooler may
  //      route pg_read_file off the node that logged an incident.
  logDirProbe: /* sql */ `
    select
      inet_server_addr()::text as node_addr,
      d.name, d.size, d.modification
    from pg_ls_logdir() d
    order by d.modification desc
    limit 10`,

  // Page-checksum failure counters (pg_stat_database, cluster-wide row). A
  // NON-ZERO checksums_failures is on-disk corruption caught by the checksum
  // layer - a CRITICAL, actionable integrity signal available in BOTH modes
  // with no extension. checksums_last_failure dates the most recent hit.
  // Columns exist from PG12+; datname IS NULL is the shared/cluster aggregate.
  checksumFailures: /* sql */ `
    select
      coalesce(sum(checksum_failures), 0) as checksum_failures,
      max(checksum_last_failure)::text as checksum_last_failure
    from pg_stat_database`,

  // pg_wal directory size (superuser). WAL lives on the data volume, so a large
  // pg_wal is provisioned disk NOT reflected in pg_database_size - it feeds the
  // disk over-provisioning / true-footprint math. pg_ls_waldir() needs a
  // superuser or a role granted pg_monitor; safe() degrades to [] otherwise.
  walDirSize: /* sql */ `
    select
      sum(size)::bigint as wal_bytes,
      pg_size_pretty(sum(size)) as wal_size,
      count(*) as wal_segments
    from pg_ls_waldir()`,

  // Database size not accounted for by relations (src/sizegap.ts,
  // db_size_unaccounted). pg_database_size() counts every file in the database
  // directory; this sums all four forks of every relation kind that has storage
  // (r table, i index, S sequence, t TOAST table, m matview - the rest have no
  // file, checked with pg_relation_filenode()). Shared catalogs are left out:
  // their files are in global/, not in pg_database_size. TOAST tables and
  // indexes are summed as their own relations, so nothing counts twice. Runs on
  // both SQL tiers (sizes need no privilege); a healthy gap is the 161 KB of
  // pg_internal.init + PG_VERSION + pg_filenode.map. other_tablespace_relations
  // counts relations whose files are outside base/<db oid>, which the superuser
  // file scan does not list.
  sizeGap: /* sql */ `
    select
      pg_database_size(current_database()) as db_bytes,
      coalesce(sum(
          pg_relation_size(c.oid, 'main') + pg_relation_size(c.oid, 'fsm')
        + pg_relation_size(c.oid, 'vm') + pg_relation_size(c.oid, 'init')), 0)::bigint as relation_bytes,
      count(*) as relations,
      (select count(*)
         from pg_class x
         join pg_database d on d.datname = current_database()
        where x.relkind in ('r', 'i', 'S', 't', 'm')
          and not x.relisshared
          and coalesce(nullif(x.reltablespace, 0), d.dattablespace) <> 1663) as other_tablespace_relations
    from pg_class c
    where c.relkind in ('r', 'i', 'S', 't', 'm') and not c.relisshared`,

  // File-level view of the same gap (superuser: pg_ls_dir / pg_stat_file are
  // superuser-only by default - collect.ts gates it on the rolePrivileges
  // probe). Lists base/<db oid>, maps each numeric filenode (segment .N and
  // _fsm/_vm/_init suffixes stripped) with pg_filenode_relation(0, filenode):
  // NULL = no relation owns it. Empty files are skipped (a dropped relation's
  // first segment stays at zero length until the next checkpoint), temp files
  // (t<backend>_<filenode>, which pg_filenode_relation cannot map) are only
  // counted, and PG_VERSION / pg_filenode.map / pg_internal.init are the three
  // standard non-relation files. Everything else with a non-numeric name is an
  // extension's own file (e.g. PGroonga's pgrn*). rewrites_running: the new
  // file of a rewrite or index build that has not committed also matches no
  // relation. Default tablespace only. Read-only; pg_stat_file uses missing_ok
  // so a file dropped mid-scan is not an error.
  orphanFiles: /* sql */ `
    with dbdir as (
      select 'base/' || oid::text as dir
      from pg_database
      where datname = current_database()
    ),
    files as (
      select
        f.name,
        dbdir.dir || '/' || f.name as path,
        case
          when f.name ~ '^[0-9]{1,10}(_(fsm|vm|init))?([.][0-9]+)?$'
            then substring(f.name from '^[0-9]+')::bigint
        end as filenode,
        f.name ~ '^t[0-9]+_[0-9]+(_(fsm|vm|init))?([.][0-9]+)?$' as is_temp,
        (f.name in ('PG_VERSION', 'pg_filenode.map')
          or f.name ~ '^pg_internal[.]init([.][0-9]+)?$') as is_known
      from dbdir
      cross join lateral pg_ls_dir(dbdir.dir, true, false) as f(name)
    ),
    orphans as (
      select f.name, s.size, s.modification
      from files f
      left join lateral pg_stat_file(f.path, true) s on true
      where f.filenode is not null
        and f.filenode <= 4294967295
        and coalesce(s.size, 0) > 0
        and pg_filenode_relation(0, f.filenode::oid) is null
    ),
    others as (
      select f.name, s.size
      from files f
      left join lateral pg_stat_file(f.path, true) s on true
      where f.filenode is null and not f.is_temp and not f.is_known
    )
    select
      (select count(*) from files) as dir_files,
      (select count(*) from files where is_temp) as temp_files,
      (select count(*) from orphans) as orphan_files,
      (select count(distinct substring(name from '^[0-9]+')) from orphans) as orphan_filenodes,
      (select coalesce(sum(size), 0) from orphans)::bigint as orphan_bytes,
      (select min(modification)::text from orphans) as orphan_oldest,
      (select max(modification)::text from orphans) as orphan_newest,
      (select string_agg(name || ' ' || size || ' bytes', ', ' order by size desc)
         from (select name, size from orphans order by size desc limit 5) t) as orphan_top,
      (select count(*) from others) as other_files,
      (select coalesce(sum(size), 0) from others)::bigint as other_bytes,
      (select string_agg(name || ' ' || coalesce(size, 0) || ' bytes', ', ' order by size desc nulls last)
         from (select name, size from others order by size desc nulls last limit 5) t) as other_top,
      (select count(*) from pg_stat_progress_cluster)
        + (select count(*) from pg_stat_progress_create_index) as rewrites_running`,

  // amcheck targets: valid app-schema B-tree indexes, biggest first (capped).
  // collect.ts calls bt_index_check(oid, false) per row - a thrown error is a
  // corruption hit. Superuser + amcheck-installed + opt-in only (see collect).
  btreeIndexTargets: /* sql */ `
    select
      i.indexrelid::text as oid,
      n.nspname || '.' || c.relname as index
    from pg_index i
    join pg_class c on c.oid = i.indexrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_am am on am.oid = c.relam
    where i.indisvalid and am.amname = 'btree'
      and n.nspname not in (${NON_APP_SCHEMAS_SQL})
    order by pg_relation_size(i.indexrelid) desc
    limit 100`,

  // amcheck heap verification (verify_heapam) over the biggest N app tables.
  // Row-returning (one row per corruption), so it runs as a normal query -
  // unlike bt_index_check which raises. HEAVY (reads every page of each target
  // table); gated to opt-in --amcheck=heap + superuser + amcheck installed.
  amcheckHeap: /* sql */ `
    with targets as (
      select c.oid, n.nspname || '.' || c.relname as "table"
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'm')
        and n.nspname not in (${NON_APP_SCHEMAS_SQL})
      order by pg_total_relation_size(c.oid) desc
      limit 5
    )
    select t."table", v.blkno, v.offnum, v.attnum, v.msg as message
    from targets t
    cross join lateral verify_heapam(t.oid, on_error_stop => false, check_toast => true) v`,

  // App workload only - platform/introspection noise filtered out. queryid is
  // pg_stat_statements' stable per-normalized-query identity (survives literal
  // changes; resets on pg_stat_statements_reset()) - it keys `pg-analyser diff`'s
  // query-level regression detection, so the same statement is matched across
  // snapshots even when its truncated text collides with another's.
  topStatements: /* sql */ `
    select
      queryid::text as queryid,
      round(total_exec_time::numeric, 1) as total_ms,
      calls,
      round(mean_exec_time::numeric, 2) as mean_ms,
      round((100 * total_exec_time / nullif(sum(total_exec_time) over (), 0))::numeric, 1) as pct,
      ${RPC_FN_SQL} as rpc_fn,
      ${SERVICE_SQL} as service,
      left(regexp_replace(query, '\\s+', ' ', 'g'), 160) as query
    from extensions.pg_stat_statements
    where ${APP_QUERY}
      and query !~* '${NOT_APP_STATEMENT}'
    order by total_exec_time desc
    limit 20`,

  // Same workload, ranked by call count - surfaces chatty N+1 / hot-path
  // statements that are individually cheap but dominate round-trips.
  topByCalls: /* sql */ `
    select
      queryid::text as queryid,
      calls,
      round(total_exec_time::numeric, 1) as total_ms,
      round(mean_exec_time::numeric, 2) as mean_ms,
      round((100 * calls / nullif(sum(calls) over (), 0))::numeric, 1) as pct_calls,
      ${RPC_FN_SQL} as rpc_fn,
      ${SERVICE_SQL} as service,
      left(regexp_replace(query, '\\s+', ' ', 'g'), 160) as query
    from extensions.pg_stat_statements
    where ${APP_QUERY}
      and query !~* '${NOT_APP_STATEMENT}'
    order by calls desc
    limit 20`,

  // Per-query I/O + latency-stability depth from pg_stat_statements - the signal
  // top-by-time/calls misses: work_mem SPILL (temp_blks_written), disk-heavy
  // reads (shared_blks miss %), and latency INSTABILITY (stddev/mean = coeff of
  // variation). Ranks by the worst axis so one query can surface for any of them;
  // findings read the per-row values. calls>=20 keeps one-off maintenance out.
  queryIoStats: /* sql */ `
    select
      queryid::text as queryid,
      calls,
      rows,
      round((rows::numeric / nullif(calls, 0))::numeric, 1) as rows_per_call,
      round(mean_exec_time::numeric, 2) as mean_ms,
      round(stddev_exec_time::numeric, 2) as stddev_ms,
      round((stddev_exec_time / nullif(mean_exec_time, 0))::numeric, 2) as cv,
      -- stall-victim signal: a max/mean spread >> 1 is a tail-latency stall
      -- (lock queue, I/O, cold cache). Corroborates lock_wave/contention_episode.
      round(max_exec_time::numeric, 2) as max_ms,
      round((max_exec_time / nullif(mean_exec_time, 0))::numeric, 1) as stall_ratio,
      temp_blks_written,
      pg_size_pretty(temp_blks_written * 8192::bigint) as temp_written,
      shared_blks_read,
      round((shared_blks_read * 100.0
        / nullif(shared_blks_hit + shared_blks_read, 0))::numeric, 1) as miss_pct,
      -- cache-pollution weight: reads x miss-fraction. Ranks a query by the
      -- VOLUME of cold reads it pulls in and evicts, not just its miss %; a
      -- high value is a query reading a lot into shared_buffers that doesn't
      -- stay cached (the "cache bully" the global hit ratio can't localise).
      round(shared_blks_read
        * (shared_blks_read::numeric
           / nullif(shared_blks_hit + shared_blks_read, 0)))::bigint as eviction_impact,
      ${RPC_FN_SQL} as rpc_fn,
      ${SERVICE_SQL} as service,
      left(regexp_replace(query, '\\s+', ' ', 'g'), 160) as query
    from extensions.pg_stat_statements
    where ${APP_QUERY}
      and query !~* '${NOT_APP_STATEMENT}'
      and calls >= 20
    order by temp_blks_written desc, shared_blks_read desc, stddev_exec_time desc
    limit 20`,

  // Every app statement that carries a pgvector distance operator (<=> <-> <#>
  // <+> <~> <%>), by total time: the text source of vector_query_no_index_shape
  // and filtered_vector_query (src/vectorshapes.ts). The top-N planes cut the text
  // at 160 chars, which hides the ORDER BY of a CTE-wrapped search, and rank by
  // time, calls or I/O, so a vector statement can miss all three. Here the text
  // is cut at 1000 chars after a quoted vector literal ('[0.1,0.2,...]', which
  // pg_stat_statements leaves in the text when ORDER BY repeats a select-list
  // expression) is squeezed to '[..]'. blks_per_call is shared hit + read blocks
  // per call, for comparison with the table's own blocks (a full read). The
  // operators are also PostGIS and pg_trgm operators: the finding keeps only
  // statements that name a table with an hnsw/ivfflat index. Read-only SELECT,
  // runs on both tiers like the other pgss planes.
  vectorStatements: /* sql */ `
    select
      queryid::text as queryid,
      calls,
      round(total_exec_time::numeric, 1) as total_ms,
      round(mean_exec_time::numeric, 2) as mean_ms,
      round((rows::numeric / nullif(calls, 0))::numeric, 1) as rows_per_call,
      round(((shared_blks_hit + shared_blks_read)::numeric / nullif(calls, 0))::numeric, 0) as blks_per_call,
      ${RPC_FN_SQL} as rpc_fn,
      left(regexp_replace(regexp_replace(query, '''\\[[-0-9eE.,+ ]*\\]''', '''[..]''', 'g'), '\\s+', ' ', 'g'), 1000) as query
    from extensions.pg_stat_statements
    where ${APP_QUERY}
      and query !~* '${NOT_APP_STATEMENT}'
      and query ~ '<(=>|->|#>|\\+>|~>|%>)'
    order by total_exec_time desc
    limit 20`,

  // Statements close to their role's effective statement_timeout
  // (work-pg-analyser#46). A cancelled statement never reaches
  // pg_stat_statements, so what is visible here are the near-misses. The
  // effective timeout follows Postgres' precedence for session defaults
  // (ALTER ROLE page): role+database, then role, then database, then ALL
  // roles (pg_db_role_setting rows; setrole / setdatabase 0 = all), then the
  // server value from pg_settings (unit ms). The value text is converted to
  // ms here (bare number = ms; us/ms/s/min/h/d) so the 50% cut and the
  // ordering run server-side; a value that does not parse is skipped, as is 0
  // (disabled). Only the current database's statements. A per-session SET or a
  // function-level SET (pg_proc.proconfig) is not visible to this query. The
  // 50% / calls >= 5 cuts are looser than or equal to the finding's lines
  // (THRESHOLDS.timeoutRiskMaxFrac / timeoutRiskMinCalls), which are applied in
  // findings; keep them in step.
  timeoutRisk: /* sql */ `
    with cfg as (
      select setrole, setdatabase,
        (select substring(c from '^[^=]*=(.*)$')
           from unnest(setconfig) c
          where lower(split_part(c, '=', 1)) = 'statement_timeout'
          limit 1) as v
      from pg_db_role_setting
    ), st as (
      select userid, dbid, queryid, calls, mean_exec_time, max_exec_time, query
      from extensions.pg_stat_statements
      where ${APP_QUERY}
        and query !~* '${NOT_APP_STATEMENT}'
        and calls >= 5
        and dbid = (select oid from pg_database where datname = current_database())
    ), eff as (
      select st.*,
        coalesce(o.v, (select setting from pg_settings where name = 'statement_timeout')) as raw,
        case
          when o.v is null then 'server'
          when o.setrole <> 0 and o.setdatabase <> 0 then 'role in database'
          when o.setrole <> 0 then 'role'
          when o.setdatabase <> 0 then 'database'
          else 'all roles'
        end as src
      from st
      left join lateral (
        select c.v, c.setrole, c.setdatabase
        from cfg c
        where c.v is not null
          and c.setrole in (st.userid, 0)
          and c.setdatabase in (st.dbid, 0)
        order by (c.setrole <> 0 and c.setdatabase <> 0) desc,
                 (c.setrole <> 0) desc,
                 (c.setdatabase <> 0) desc
        limit 1
      ) o on true
    ), ms as (
      select eff.*,
        ${gucMsSql("raw")} as timeout_ms
      from eff
    )
    select
      queryid::text as queryid,
      (select rolname from pg_roles where oid = userid) as role,
      calls,
      round(mean_exec_time::numeric, 2) as mean_ms,
      round(max_exec_time::numeric, 2) as max_ms,
      round(timeout_ms, 0) as timeout_ms,
      src as timeout_src,
      round((max_exec_time / timeout_ms)::numeric, 3) as max_frac,
      round((mean_exec_time / timeout_ms)::numeric, 3) as mean_frac,
      ${RPC_FN_SQL} as rpc_fn,
      left(regexp_replace(query, '\\s+', ' ', 'g'), 160) as query
    from ms
    where timeout_ms > 0
      and max_exec_time >= 0.5 * timeout_ms
    order by max_exec_time / timeout_ms desc
    limit 20`,

  // index_advisor recommendations for the heaviest statements. Runs Supabase's
  // own index_advisor (backed by hypopg) server-side via LATERAL over the top-N
  // pg_stat_statements entries, so the (untruncated) query text never leaves
  // Postgres - no client-side string embedding / escaping. index_advisor
  // supports generic $1 params; when a param's type is indiscernible it returns
  // a note in `errors` rather than raising, and we keep only rows that yielded
  // at least one CREATE INDEX. GATED in collect.ts: superuser SQL tier AND both
  // index_advisor + hypopg already installed (pg-analyser never CREATEs an extension).
  // Same PLATFORM_NOISE / NOT_APP_STATEMENT scoping as the outliers view.
  indexAdvisor: /* sql */ `
    with cand as (
      select queryid, query, total_exec_time, calls, mean_exec_time
      from extensions.pg_stat_statements
      where ${APP_QUERY}
        and query !~* '${NOT_APP_STATEMENT}'
        and calls >= 5
      order by total_exec_time desc
      limit 15
    )
    select
      c.queryid::text as queryid,
      ia.index_statements,
      ia.errors,
      round(c.total_exec_time::numeric, 1) as total_ms,
      c.calls,
      round(c.mean_exec_time::numeric, 2) as mean_ms,
      left(regexp_replace(c.query, '\\s+', ' ', 'g'), 200) as query
    from cand c
    cross join lateral index_advisor(c.query) ia
    where coalesce(array_length(ia.index_statements, 1), 0) >= 1
    order by c.total_exec_time desc`,

  // Unlogged tables in application schemas (relpersistence='u'). An unlogged
  // table is not WAL-logged, so it is NOT crash-safe: its contents are TRUNCATED
  // after any unclean shutdown, crash, OR failover, and it is absent from read
  // replicas / PITR. Legit for scratch/cache data, a silent data-loss trap
  // otherwise. Core catalog only - runs in BOTH tiers (no superuser needed).
  unloggedTables: /* sql */ `
    select
      n.nspname || '.' || c.relname as table,
      pg_size_pretty(pg_total_relation_size(c.oid)) as size,
      pg_total_relation_size(c.oid) as total_bytes,
      c.reltuples::bigint as est_rows
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r'
      and c.relpersistence = 'u'
      and n.nspname not in (${NON_APP_SCHEMAS_SQL})
    order by pg_total_relation_size(c.oid) desc
    limit 20`,

  biggestTables: /* sql */ `
    select
      s.schemaname as schema,
      s.schemaname || '.' || s.relname as table,
      pg_size_pretty(pg_total_relation_size(s.relid)) as total_size,
      pg_size_pretty(pg_indexes_size(s.relid)) as index_size,
      pg_total_relation_size(s.relid) as total_bytes,
      pg_indexes_size(s.relid) as index_bytes,
      -- TOAST relation (out-of-line storage for oversized values) isolated, so a
      -- table dominated by large blobs / JSON / vectors is visible as such
      -- rather than hidden in the total. Includes the TOAST index.
      case when c.reltoastrelid <> 0 then pg_total_relation_size(c.reltoastrelid) else 0 end as toast_bytes,
      -- pretty size only when the TOAST relation actually holds data. Postgres
      -- always creates a TOAST relation for a TOAST-able column, so an empty one
      -- is ~1-2 pages (<= 16KB); showing "8192 bytes" on every table is noise.
      case when c.reltoastrelid <> 0 and pg_total_relation_size(c.reltoastrelid) > 16384
        then pg_size_pretty(pg_total_relation_size(c.reltoastrelid)) end as toast_size,
      s.n_live_tup as live_rows,
      -- For the stale-stats check. A stats reset clears n_live_tup AND all four
      -- vacuum/analyze timestamps (verified PG17), and any later VACUUM or
      -- ANALYZE repopulates n_live_tup from its own count. So "0 live rows with
      -- a vacuum/analyze on record" is a genuinely empty table (bloat), while
      -- "0 live rows and NO maintenance on record" is the reset signature.
      -- reltuples (catalog, survives a reset; -1 = never vacuumed/analyzed) and
      -- dead rows are carried as evidence - reltuples alone is not decisive,
      -- a vacuum that skipped all-visible pages leaves it as an extrapolation.
      s.n_dead_tup as dead_rows,
      c.reltuples::bigint as est_rows,
      coalesce(s.last_vacuum, s.last_autovacuum, s.last_analyze, s.last_autoanalyze) is not null
        as maintained
    from pg_stat_user_tables s
    join pg_class c on c.oid = s.relid
    order by pg_total_relation_size(s.relid) desc
    limit 20`,

  // All indexes ranked by size, with scan counts and an unused flag. A large,
  // rarely-scanned index is as interesting as a never-scanned one - so this
  // supersedes a bare unused-only list. unused excludes PK/unique constraints.
  indexStats: /* sql */ `
    select
      n.nspname as schema,
      n.nspname || '.' || c.relname as index,
      tn.nspname || '.' || tc.relname as table,
      pg_size_pretty(pg_relation_size(i.indexrelid)) as index_size,
      pg_relation_size(i.indexrelid) as index_bytes,
      ui.idx_scan as scans,
      case when ui.idx_scan = 0
        and i.indexrelid not in (select conindid from pg_constraint where contype in ('p', 'u'))
        then true else false end as unused
    from pg_stat_user_indexes ui
    join pg_index i on ui.indexrelid = i.indexrelid
    join pg_class c on ui.indexrelid = c.oid
    join pg_namespace n on c.relnamespace = n.oid
    join pg_class tc on tc.oid = i.indrelid
    join pg_namespace tn on tn.oid = tc.relnamespace
    -- Exclude Postgres-internal + Supabase-managed schemas (single source of
    -- truth: NON_APP_SCHEMAS in appschema.ts, drift-synced to splinter.sql) so
    -- managed indexes never crowd the user's own out of the row cap.
    where n.nspname not in (${NON_APP_SCHEMAS_SQL})
    order by pg_relation_size(i.indexrelid) desc
    limit 100`,

  // Duplicate indexes: two or more indexes with an identical definition on the
  // same table (normalized by stripping the index name from indexdef). Each
  // copy is maintained on every write for zero read benefit. Derived from the
  // Supabase splinter `duplicate_index` lint - runs over the read-only endpoint
  // so it fires even when the hosted advisor 400s and there is no --db-url.
  duplicateIndexes: /* sql */ `
    select
      n.nspname as schema,
      n.nspname || '.' || c.relname as table,
      array_to_string(array_agg(pi.indexname order by pi.indexname), ', ') as indexes,
      count(*) as copies
    from pg_indexes pi
    join pg_namespace n on n.nspname = pi.schemaname
    join pg_class c on pi.tablename = c.relname and n.oid = c.relnamespace
    where n.nspname not in (${NON_APP_SCHEMAS_SQL})
      and c.relkind in ('r', 'm')
    group by n.nspname, c.relname, replace(pi.indexdef, pi.indexname, '')
    having count(*) > 1
    order by 1, 2
    limit 30`,

  // RLS policy columns without a covering index. An RLS policy filters every row
  // by the columns in its USING/WITH CHECK expression; if such a column is not
  // the leading column of some index, each policy check does a seq scan.
  // Supabase's official 100K-row test: 171ms -> <0.1ms once the policy column is
  // indexed. Referenced columns are matched by word-boundary against the table's
  // real attributes (so auth.uid()/functions don't false-match); indexed = the
  // column leads at least one valid index.
  rlsUnindexed: /* sql */ `
    with pol as (
      select
        c.oid as table_oid,
        n.nspname as schema,
        c.relname as tbl,
        coalesce(pg_get_expr(p.polqual, p.polrelid), '') || ' ' ||
          coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') as expr
      from pg_policy p
      join pg_class c on c.oid = p.polrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname not in ('pg_catalog', 'information_schema')
    ),
    refs as (
      select distinct pol.schema, pol.table_oid, pol.tbl, a.attname as col
      from pol
      join pg_attribute a
        on a.attrelid = pol.table_oid and a.attnum > 0 and not a.attisdropped
      where pol.expr ~ ('\\y' || a.attname || '\\y')
    ),
    indexed as (
      select distinct i.indrelid as table_oid,
        (select attname from pg_attribute
         where attrelid = i.indrelid and attnum = i.indkey[0]) as col
      from pg_index i
      where i.indisvalid and i.indkey[0] <> 0
    )
    select
      refs.schema as schema,
      refs.schema || '.' || refs.tbl as table,
      refs.col as column,
      -- catalog row estimate (survives a stats reset; -1 = never analyzed) so
      -- findings can skip tables too small for an index to matter
      c.reltuples::bigint as est_rows
    from refs
    join pg_class c on c.oid = refs.table_oid
    left join indexed ix on ix.table_oid = refs.table_oid and ix.col = refs.col
    where ix.col is null
    order by 1, 2, 3
    limit 50`,

  seqScanHeavy: /* sql */ `
    select
      schemaname as schema,
      schemaname || '.' || relname as table,
      seq_scan,
      seq_tup_read,
      coalesce(idx_scan, 0) as idx_scan,
      n_live_tup as live_rows,
      case when seq_scan > 0
        then round((seq_scan::numeric / nullif(seq_scan + coalesce(idx_scan, 0), 0)) * 100, 1)
        else 0 end as seq_scan_pct
    from pg_stat_user_tables
    where seq_scan > coalesce(idx_scan, 0)
      and n_live_tup > 1000
      -- app-object scope (see indexStats); managed tables aren't user-actionable
      and schemaname not in (${NON_APP_SCHEMAS_SQL})
    order by seq_scan desc
    limit 20`,

  // Estimated table bloat (wasted bytes) via the classic pg_stats-based
  // estimation. Rough (statistics-driven) but the standard first-pass signal
  // for reclaimable space. Adapted from the Supabase CLI's bloat inspect query.
  bloat: /* sql */ `
    with constants as (select current_setting('block_size')::numeric as bs, 23 as hdr, 4 as ma),
    bloat_info as (
      select ma, bs, schemaname, tablename,
        (datawidth + (hdr + ma - (case when hdr % ma = 0 then ma else hdr % ma end)))::numeric as datahdr,
        (maxfracsum * (nullhdr + ma - (case when nullhdr % ma = 0 then ma else nullhdr % ma end))) as nullhdr2
      from (
        select schemaname, tablename, hdr, ma, bs,
          sum((1 - null_frac) * avg_width) as datawidth,
          max(null_frac) as maxfracsum,
          hdr + (select 1 + count(*) / 8 from pg_stats s2
                 where null_frac <> 0 and s2.schemaname = s.schemaname and s2.tablename = s.tablename) as nullhdr
        from pg_stats s, constants
        where schemaname not in ('pg_catalog', 'information_schema')
        group by 1, 2, 3, 4, 5
      ) as foo
    ),
    table_bloat as (
      select schemaname, tablename, cc.relpages, bs, cc.oid as relid,
        ceil((cc.reltuples * ((datahdr + ma - (case when datahdr % ma = 0 then ma else datahdr % ma end)) + nullhdr2 + 4)) / (bs - 20::float)) as otta
      from bloat_info
      join pg_class cc on cc.relname = bloat_info.tablename
      join pg_namespace nn on cc.relnamespace = nn.oid and nn.nspname = bloat_info.schemaname
    )
    select
      schemaname || '.' || tablename as name,
      round(case when otta = 0 then 0.0 else relpages / otta::numeric end, 1) as bloat_x,
      pg_size_pretty(case when relpages < otta then 0 else (bs * (relpages - otta)::bigint)::bigint end) as waste,
      (case when relpages < otta then 0 else (bs * (relpages - otta)::bigint)::bigint end) as waste_bytes,
      -- Why the estimate can be large with nothing for vacuum to do: the pg_stats
      -- estimate sizes the table from its LIVE columns, so the bytes of a dropped
      -- column (still in every old row until a rewrite) read as waste, and free
      -- space vacuum already recovered but cannot return to the OS does too.
      -- dead_tuples ~ 0 with waste > 0 means only a table rewrite reclaims it.
      (select count(*) from pg_attribute a
        where a.attrelid = table_bloat.relid and a.attisdropped) as dropped_cols,
      (select s.n_dead_tup from pg_stat_all_tables s where s.relid = table_bloat.relid) as dead_tuples,
      (select s.n_live_tup from pg_stat_all_tables s where s.relid = table_bloat.relid) as live_tuples,
      -- heap + TOAST + every index: the "table size plus the index sizes" a
      -- rewrite (VACUUM FULL, CLUSTER, REPACK, pg_repack) needs free as a copy
      -- (work-pg-analyser#57, src/sizegap.ts rewriteHeadroom)
      pg_total_relation_size(table_bloat.relid) as total_relation_bytes
    from table_bloat
    where relpages > otta
      -- Ignore tiny tables: the pg_stats estimator divides by an estimated
      -- optimal page count, so on a small table a rounding artifact reads as a
      -- huge bloat_x (e.g. 500x on a 300KB table) - pure noise, and there is
      -- nothing worth reclaiming anyway. 10MB floor kills the false positives.
      and relpages * bs >= 10 * 1024 * 1024
    order by waste_bytes desc
    limit 20`,

  // EXACT reclaimable space via pgstattuple_approx - run ONLY when the
  // pgstattuple extension is already installed and we have superuser SQL (see
  // collect.ts; the read-only user can't exec it, and pg-analyser never CREATEs an
  // extension - that would be a write). This replaces the noisy pg_stats
  // ESTIMATE with measured dead-tuple + free-space bytes on the biggest heap
  // tables. `_approx` uses the visibility map to skip all-visible pages, so it
  // is cheap on a well-vacuumed table; the top-N-then-scan shape (limit BEFORE
  // the lateral) ensures pgstattuple runs on just those N tables, not all.
  // Ranked by heap + TOAST (pg_table_size), and the TOAST relation is measured
  // too (work-pg-analyser#45): large values live there, and a real table had
  // 15.9 GB free in its TOAST against 9.0 GB in the heap.
  bloatExact: /* sql */ `
    with big as (
      select c.oid, c.reltoastrelid, n.nspname, c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where c.relkind = 'r'
        and n.nspname not in ('pg_catalog', 'information_schema')
        and pg_table_size(c.oid) >= 100 * 1024 * 1024
      order by pg_table_size(c.oid) desc
      limit 5
    ), measured as (
      select big.*, s.table_len, s.dead_tuple_percent, s.dead_tuple_len,
        s.approx_free_percent, s.approx_free_space,
        t.table_len as toast_len,
        (t.dead_tuple_len + t.approx_free_space)::bigint as toast_reclaimable
      from big
      cross join lateral pgstattuple_approx(big.oid) s
      -- called in a select list behind the WHERE, so a TOAST-less table
      -- (reltoastrelid 0) never reaches pgstattuple_approx (in FROM it did:
      -- "could not open relation with OID 0"); OFFSET 0 keeps the subquery
      -- from being flattened, which would call the function once per column
      left join lateral (
        select (x.s).table_len, (x.s).dead_tuple_len, (x.s).approx_free_space
        from (select pgstattuple_approx(big.reltoastrelid) as s
              where big.reltoastrelid <> 0 offset 0) x
      ) t on true
    )
    select
      nspname || '.' || relname as name,
      table_len as total_bytes,
      round(dead_tuple_percent::numeric, 1) as dead_pct,
      dead_tuple_len as dead_bytes,
      round(approx_free_percent::numeric, 1) as free_pct,
      approx_free_space as free_bytes,
      (dead_tuple_len + approx_free_space)::bigint as heap_reclaimable_bytes,
      toast_len as toast_bytes,
      toast_reclaimable as toast_reclaimable_bytes,
      (dead_tuple_len + approx_free_space + coalesce(toast_reclaimable, 0))::bigint as reclaimable_bytes,
      pg_size_pretty((dead_tuple_len + approx_free_space + coalesce(toast_reclaimable, 0))::bigint) as reclaimable,
      -- pgstattuple counts a dropped column's bytes as LIVE tuple data, so
      -- reclaimable is a floor on what a rewrite frees when dropped_cols > 0.
      (select count(*) from pg_attribute a where a.attrelid = measured.oid and a.attisdropped) as dropped_cols,
      (select st.n_dead_tup from pg_stat_all_tables st where st.relid = measured.oid) as dead_tuples,
      (select st.n_live_tup from pg_stat_all_tables st where st.relid = measured.oid) as live_tuples,
      -- heap + TOAST + every index (see bloat): what a rewrite's copy can need
      pg_total_relation_size(measured.oid) as total_relation_bytes
    from measured
    order by reclaimable_bytes desc`,

  // Read-heavy vs write-heavy profile per table (blocks read vs write tuples).
  // Informs index/partitioning strategy. Adapted from the CLI's traffic-profile
  // (itself from Crunchy Data's read-vs-write analysis).
  trafficProfile: /* sql */ `
    with tl as (
      select s.schemaname, s.relname,
        si.heap_blks_read + si.idx_blks_read as blocks_read,
        s.n_tup_ins + s.n_tup_upd + s.n_tup_del as write_tuples,
        c.relpages * (s.n_tup_ins + s.n_tup_upd + s.n_tup_del)
          / (case when c.reltuples = 0 then 1 else c.reltuples end) as blocks_write
      from pg_stat_user_tables s
      join pg_statio_user_tables si on s.relid = si.relid
      join pg_class c on c.oid = s.relid
      where (s.n_tup_ins + s.n_tup_upd + s.n_tup_del) > 0
        and (si.heap_blks_read + si.idx_blks_read) > 0
    )
    select
      schemaname || '.' || relname as table,
      blocks_read,
      write_tuples,
      round(blocks_write::numeric) as blocks_write,
      case when blocks_write * 5 > blocks_read
        then (case when blocks_read = 0 then 'write-only'
          else round(blocks_write::numeric / nullif(blocks_read, 0)::numeric, 1)::text || ':1 write-heavy' end)
      when blocks_read > blocks_write * 5
        then (case when blocks_write = 0 then 'read-only'
          else '1:' || round(blocks_read::numeric / nullif(blocks_write::numeric, 0), 1)::text || ' read-heavy' end)
      else '1:1 balanced' end as profile
    from tl
    order by (blocks_read + blocks_write) desc
    limit 20`,

  // Per-table I/O attribution from pg_statio_user_tables: heap / index / TOAST
  // blocks read-from-disk vs served-from-cache, with computed cache-hit ratios.
  // pg-analyser-ORIGINAL (no upstream inspect equivalent) - the layer the global
  // cache-hit ratio lacks: WHICH relation is disk-bound, and specifically
  // whether the cost is de-toasting an out-of-line column that can't stay
  // cached (low toast_hit_pct + high toast_blks_read - the classic large-
  // blob / large-vector IO trap). Ratios are NULL when that tier had no access
  // (0/0 is "not exercised", not "0% cached"). App-scoped + ordered by total
  // disk reads so the IO-bound tables surface first. Counters are cumulative
  // since the last stats reset (findings gate on statsResetAge, like cache-hit).
  tableIoStats: /* sql */ `
    select
      schemaname as schema,
      schemaname || '.' || relname as table,
      heap_blks_read,
      heap_blks_hit,
      idx_blks_read,
      idx_blks_hit,
      coalesce(toast_blks_read, 0) as toast_blks_read,
      coalesce(toast_blks_hit, 0) as toast_blks_hit,
      case when heap_blks_read + heap_blks_hit > 0
        then round(100.0 * heap_blks_hit / (heap_blks_read + heap_blks_hit), 1)
        end as heap_hit_pct,
      case when coalesce(idx_blks_read, 0) + coalesce(idx_blks_hit, 0) > 0
        then round(100.0 * idx_blks_hit / (idx_blks_read + idx_blks_hit), 1)
        end as idx_hit_pct,
      case when coalesce(toast_blks_read, 0) + coalesce(toast_blks_hit, 0) > 0
        then round(100.0 * toast_blks_hit / (toast_blks_read + toast_blks_hit), 1)
        end as toast_hit_pct
    from pg_statio_user_tables
    where schemaname not in (${NON_APP_SCHEMAS_SQL})
      and (heap_blks_read + heap_blks_hit
           + coalesce(idx_blks_read, 0) + coalesce(idx_blks_hit, 0)
           + coalesce(toast_blks_read, 0) + coalesce(toast_blks_hit, 0)) > 0
    order by (heap_blks_read + coalesce(idx_blks_read, 0)
              + coalesce(toast_blks_read, 0)) desc
    limit 20`,

  // Autovacuum-behind, threshold-aware. Rather than a fixed dead-tuple cutoff,
  // compute each table's actual autovacuum trigger (per-table reloptions, else
  // the cluster default) and flag tables whose dead tuples already exceed it
  // (`overdue` = autovacuum is due but hasn't caught up). Adapted from the
  // Supabase CLI's vacuum-stats inspect query.
  deadTuples: /* sql */ `
    with opts as (
      select c.oid, c.relname, n.nspname,
        array_to_string(c.reloptions, '') as relopts,
        c.reltuples, s.n_live_tup, s.n_dead_tup, s.last_autovacuum
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join pg_stat_user_tables s on s.relid = c.oid
      where n.nspname not in ('pg_catalog', 'information_schema')
    ), settings as (
      select nspname, relname, reltuples, n_live_tup, n_dead_tup, last_autovacuum,
        case when relopts like '%autovacuum_vacuum_threshold%'
          then substring(relopts, '.*autovacuum_vacuum_threshold=([0-9.]+).*')::int
          else current_setting('autovacuum_vacuum_threshold')::int end as av_t,
        case when relopts like '%autovacuum_vacuum_scale_factor%'
          then substring(relopts, '.*autovacuum_vacuum_scale_factor=([0-9.]+).*')::real
          else current_setting('autovacuum_vacuum_scale_factor')::real end as av_s
      from opts
    )
    select
      nspname as schema,
      nspname || '.' || relname as table,
      n_live_tup as live_rows,
      n_dead_tup as dead_rows,
      round(av_t + av_s * reltuples) as autovacuum_at,
      case when (av_t + av_s * reltuples) < n_dead_tup then 'yes' else 'no' end as overdue,
      to_char(last_autovacuum, 'YYYY-MM-DD HH24:MI') as last_autovacuum
    from settings
    where n_dead_tup > 0
    order by (case when (av_t + av_s * reltuples) < n_dead_tup then 0 else 1 end), n_dead_tup desc
    limit 20`,

  // Per-role connection usage vs each role's limit (rolconnlimit, else the
  // cluster max). Surfaces a single role exhausting its own connection budget.
  roleStats: /* sql */ `
    select
      rolname as role,
      (select count(*) from pg_stat_activity a where a.usename = r.rolname) as connections,
      case when rolconnlimit = -1
        then current_setting('max_connections')::int
        else rolconnlimit end as conn_limit
    from pg_roles r
    where rolcanlogin
    order by connections desc
    limit 20`,

  // RLS policies re-evaluating auth.* per row (should be wrapped: (select auth.uid())).
  // Supabase benchmarks: 94-99% latency improvement when wrapped.
  // Raw policy expressions; the unwrapped-auth classification is done in JS
  // (see rls.ts / collect.ts) so it is unit-tested and case-correct. Capturing
  // qual/with_check/roles also lets the report emit exact ALTER POLICY fixes.
  rlsPolicies: /* sql */ `
    select
      schemaname || '.' || tablename as table,
      policyname,
      permissive,
      cmd,
      array_to_string(roles, ',') as roles,
      qual,
      with_check
    from pg_policies
    where schemaname not in ('pg_catalog', 'information_schema')
    order by 1, 2`,

  // RLS policy dependency graph (pg_depend normal deps): which OTHER tables
  // and which functions each policy's USING/WITH CHECK expressions reference.
  // Powers two findings splinter can't reach (it reads pg_policies text, not
  // the dependency graph):
  //   - cross-table reference: dep on another table (the referenced table's
  //     own RLS applies to the invoker's subquery, so both tables pay; the fix
  //     is a security definer helper in a private schema)
  //   - volatile function: dep on a VOLATILE user function (re-evaluates per
  //     row; can never InitPlan/index-cache)
  // Self-reference (infinite recursion) is NOT detectable here: empirically
  // verified on PG17, a policy's 'n' deps are ALL column-level (refobjsubid =
  // attnum), so a plain own-column compare and an own-table subquery produce
  // identical dep rows (the only refobjsubid=0 table dep is the AUTO polrelid
  // one). Self-reference is detected textually from pg_policies.qual instead
  // (see rls.ts). Also verified: a SECURITY DEFINER wrapper hides the
  // underlying table dep - the policy then depends only on the function - so a
  // cross-table dep's existence already means "no definer wrapper".
  // pg_catalog function deps (casts/operators) are excluded; auth.* helpers are
  // kept (they are STABLE + non-definer, so the volatile/sec-def columns tell
  // the story).
  rlsPolicyDeps: /* sql */ `
    with pol as (
      select
        p.oid as policy_oid,
        p.polname,
        p.polrelid,
        p.polpermissive,
        p.polcmd,
        n.nspname as schema,
        c.relname as tbl
      from pg_policy p
      join pg_class c on c.oid = p.polrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname not in ('pg_catalog', 'information_schema')
    ),
    deps as (
      select d.objid as policy_oid, d.refobjid, d.refclassid
      from pg_depend d
      where d.classid = 'pg_policy'::regclass
        and d.deptype = 'n'
    ),
    table_refs as (
      select distinct
        pol.schema, pol.tbl, pol.polname, pol.polpermissive, pol.polcmd,
        'table'::text as dep_kind,
        rn.nspname || '.' || rc.relname as dep,
        rc.relrowsecurity as dep_rls,
        null::text as dep_volatility,
        null::boolean as dep_sec_def
      from pol
      join deps on deps.policy_oid = pol.policy_oid
        and deps.refclassid = 'pg_class'::regclass
      join pg_class rc on rc.oid = deps.refobjid and rc.relkind in ('r', 'p')
      join pg_namespace rn on rn.oid = rc.relnamespace
      where rc.oid <> pol.polrelid
        and rn.nspname not in ('pg_catalog', 'information_schema')
    ),
    func_refs as (
      select distinct
        pol.schema, pol.tbl, pol.polname, pol.polpermissive, pol.polcmd,
        'function'::text as dep_kind,
        fn.nspname || '.' || pr.proname as dep,
        null::boolean as dep_rls,
        pr.provolatile::text as dep_volatility,
        pr.prosecdef as dep_sec_def
      from pol
      join deps on deps.policy_oid = pol.policy_oid
        and deps.refclassid = 'pg_proc'::regclass
      join pg_proc pr on pr.oid = deps.refobjid
      join pg_namespace fn on fn.oid = pr.pronamespace
      where fn.nspname <> 'pg_catalog'
    )
    select
      schema || '.' || tbl as table,
      polname as policy,
      case when polpermissive then 'PERMISSIVE' else 'RESTRICTIVE' end as permissive,
      case polcmd when 'r' then 'SELECT' when 'a' then 'INSERT' when 'w' then 'UPDATE'
        when 'd' then 'DELETE' else 'ALL' end as cmd,
      dep_kind,
      dep,
      dep_rls,
      dep_volatility,
      dep_sec_def
    from (
      select * from table_refs
      union all
      select * from func_refs
    ) x
    order by 1, 2, dep_kind, dep
    limit 200`,

  storageUsage: /* sql */ `
    select
      bucket_id,
      count(*) as objects,
      pg_size_pretty(coalesce(sum((metadata->>'size')::bigint), 0)) as size
    from storage.objects
    group by bucket_id
    order by coalesce(sum((metadata->>'size')::bigint), 0) desc`,

  // Auth footprint from the auth schema (GoTrue's tables). PAT mode gets auth
  // POLICY from /config/auth; this gives auth ADOPTION - readable via SQL in
  // both modes, so no-PAT gets an auth picture too. Counts only, no PII. Errors
  // harmlessly to [] on a non-Supabase Postgres (no auth schema).
  authAudit: /* sql */ `
    select
      count(*) as total_users,
      count(*) filter (where confirmed_at is not null) as confirmed_users,
      count(*) filter (where last_sign_in_at > now() - interval '30 days') as active_30d
    from auth.users`,

  // MFA enrolment is a SEPARATE query on purpose: auth.mfa_factors is created by
  // a GoTrue migration and can be absent (verified against the supabase/postgres
  // image, which ships auth.users but not mfa_factors). Postgres resolves every
  // referenced relation at parse time - even inside a CASE guarded by
  // to_regclass - so folding it into authAudit would let one missing table nuke
  // the whole auth summary. Split -> a missing mfa_factors only loses this count.
  authMfa: /* sql */ `
    select count(distinct user_id) as mfa_users
    from auth.mfa_factors
    where status = 'verified'`,

  // Scheduled-job (pg_cron) health - the ETL/automation plane. cron.job is the
  // schedule; cron.job_run_details is the run log. Surfaces jobs whose recent
  // runs FAILED (a real automation outage the pg_cron nudge can't see). Guarded
  // by the cron schema existing (safe() -> [] when pg_cron isn't installed).
  cronJobs: /* sql */ `
    select
      j.jobid,
      j.jobname,
      j.username,
      j.schedule,
      j.active,
      -- Command text (truncated for privacy): lets the DDL-collision annotation
      -- match a long job against the top-N tables it holds AccessShareLock on.
      left(j.command, 200) as command,
      count(r.*) filter (where r.status = 'failed') as failed_runs,
      count(r.*) as runs_7d,
      max(r.end_time)::text as last_run,
      -- Run duration (7d): a job whose runtime approaches/exceeds its own
      -- schedule cadence overlaps itself - invisible to failed_runs.
      round(avg(extract(epoch from (r.end_time - r.start_time)))
        filter (where r.end_time is not null))::int as avg_duration_s,
      round(max(extract(epoch from (r.end_time - r.start_time)))
        filter (where r.end_time is not null))::int as max_duration_s
    from cron.job j
    left join cron.job_run_details r
      on r.jobid = j.jobid and r.start_time > now() - interval '7 days'
    group by j.jobid, j.jobname, j.username, j.schedule, j.active, j.command
    order by failed_runs desc, j.jobname`,

  // Storage bucket inventory. The Supabase Storage API reads this same table;
  // over a superuser --db-url it is the no-PAT source for the bucket list that
  // PAT mode gets from /storage/buckets. Errors harmlessly (safe() -> []) on a
  // non-Supabase Postgres with no storage schema.
  bucketList: /* sql */ `
    select id, name, public
    from storage.buckets
    order by name`,

  // Transaction-ID wraparound headroom. age(relfrozenxid) climbing toward 2.1B
  // means autovacuum is falling behind on freezing; at the ceiling the DB force-
  // stops writes. Scoped to non-system schemas (user-actionable); pct is against
  // a 2B practical ceiling (autovacuum_freeze_max_age escalates well before).
  // Ranks on greatest(main_table_age, toast_age) since a TOAST relation can be
  // the oldest and block the main table's freeze. remaining = transactions left
  // before the 2^31 - 1000000 wraparound ceiling (the operator runbook's denominator).
  txidWraparound: /* sql */ `
    select
      n.nspname as schema,
      n.nspname || '.' || c.relname as table,
      greatest(age(c.relfrozenxid), age(t.relfrozenxid)) as xid_age,
      age(t.relfrozenxid) as toast_age,
      (2146483648 - greatest(age(c.relfrozenxid), age(t.relfrozenxid)))::bigint as remaining,
      round(100 * greatest(age(c.relfrozenxid), age(t.relfrozenxid))::numeric / 2000000000, 1) as pct_wraparound
    from pg_class c
    left join pg_class t on c.reltoastrelid = t.oid
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'm')
      and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
      and greatest(age(c.relfrozenxid), age(t.relfrozenxid)) > 0
    order by greatest(age(c.relfrozenxid), age(t.relfrozenxid)) desc
    limit 20`,

  // Sequence exhaustion: sequences approaching their max value. int4/serial
  // sequences cap at 2^31-1 (~2.1B) - a live risk class on high-insert tables
  // (bulk imports, hot append). A bigint/bigserial sequence caps at ~9.2e18 so
  // its pct is ~0 and it never surfaces here. Scoped to app schemas. Companion
  // to the txid/multixact wraparound checks (the other 'a counter hits a
  // ceiling' failure class). pg_sequences is PG10+, readable without superuser.
  sequenceExhaustion: /* sql */ `
    select
      schemaname as schema,
      schemaname || '.' || sequencename as sequence,
      last_value,
      max_value,
      round((last_value::numeric / nullif(max_value, 0)) * 100, 1) as pct_used
    from pg_sequences
    where last_value is not null
      and max_value > 0
      and (last_value::numeric / max_value) >= 0.70
      and schemaname not in (${NON_APP_SCHEMAS_SQL})
    order by (last_value::numeric / nullif(max_value, 0)) desc
    limit 20`,

  // Database-level transaction-ID wraparound: the authoritative measure because
  // it includes catalogs (pg_catalog tables vacuum'd by autovacuum on behalf of
  // the whole database, driving datfrozenxid forward). Per-table freeze age is
  // actionable (vacuum that table) but per-table rows can't see catalog-age,
  // which is why a logical slot's catalog_xmin ages FIRST. remaining =
  // transactions left before the 2^31 - 1000000 wraparound ceiling.
  databaseFreezeAge: /* sql */ `
    select
      datname,
      age(datfrozenxid) as xid_age,
      mxid_age(datminmxid) as mxid_age,
      (2146483648 - age(datfrozenxid))::bigint as remaining
    from pg_database
    order by age(datfrozenxid) desc`,

  // Replication slots + retained WAL + xmin holders. An INACTIVE slot pins WAL
  // forever and can fill the disk; a lagging active slot signals a slow
  // downstream consumer. Physical slots hold xmin/catalog_xmin (proxies for
  // unconfirmed snapshots); logical slots hold catalog_xmin (needed to confirm
  // logical decoding progress). wal_status = reserved/extended/unreserved/lost.
  // Empty on projects with no logical replication / read replicas / CDC.
  replicationSlots: /* sql */ `
    select
      slot_name,
      slot_type,
      active,
      active_pid,
      wal_status,
      coalesce(pg_size_pretty(
        pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)
      ), '-') as retained_wal,
      pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) as retained_wal_bytes,
      xmin,
      catalog_xmin,
      age(xmin) as xmin_age,
      age(catalog_xmin) as catalog_xmin_age
    from pg_replication_slots
    order by pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) desc nulls last`,

  // WAL archiving state - the PROXY for PITR when the Management API's backups
  // plane is absent (no-PAT). PITR = physical backups + continuous WAL shipping
  // (WAL-G -> S3); archive_mode on + a non-zero archived_count means WAL is
  // actually being archived, the mechanism PITR relies on. This is an INFERENCE
  // about the DB, NOT the platform add-on flag (last_archived_time can be stale
  // on an idle project even with PITR on, since Supabase skips WAL backups when
  // there is no activity - so we key on archive_mode + archived_count, not age).
  // pg_stat_archiver is a single-row view readable without superuser.
  walArchiving: /* sql */ `
    select
      current_setting('archive_mode') as archive_mode,
      current_setting('wal_level') as wal_level,
      archived_count,
      last_archived_wal,
      last_archived_time::text as last_archived_time,
      case when last_archived_time is null then null
        else extract(epoch from (now() - last_archived_time))::int end as last_archived_age_s,
      failed_count,
      last_failed_time::text as last_failed_time,
      -- Currently failing: at least one failure AND the most recent attempt
      -- failed (last failure newer than the last success, or nothing archived).
      -- A failure that already recovered (last success newer) is NOT flagged.
      case when failed_count > 0
        and (last_archived_time is null or last_failed_time > last_archived_time)
        then true else false end as archiver_failing
    from pg_stat_archiver`,

  // Host-based auth rules (pg_hba_file_rules). The no-PAT proxy for the
  // ssl-enforcement plane: a `host`/`hostnossl` TCP rule with a non-reject auth
  // method means the DB layer admits UNENCRYPTED connections.
  // Needs a TRUE superuser: verified against the Supabase postgres image, the
  // `postgres` role is NOT superuser (no pg_read_all_settings) and is DENIED;
  // only `supabase_admin` (rolsuper) can read it. So this populates only when
  // --db-url is the supabase_admin connstring; other roles degrade to [] via
  // safe() - which is exactly why the finding is gated to no-PAT.
  // PARTIAL signal only - Supabase terminates TLS at the pooler/proxy, so this
  // reflects DB-layer pg_hba, not the platform SSL toggle. Evidence + a hedged
  // low finding, used only when the authoritative plane is absent. database and
  // user_name are text[]; flatten for display.
  // What the --db-url role may actually do, checked once before the planes that
  // need more than pg_monitor. A `postgres`-role connstring (not a true
  // superuser on hosted Supabase) can list the log directory and read pg_ls_waldir (pg_monitor) but
  // is denied pg_hba_file_rules and pg_read_file (42501). has_function_privilege
  // is true for a superuser, so supabase_admin passes all three (pg_file_settings
  // is a view over pg_show_all_file_settings(); a pg_monitor role has SELECT on
  // the view but not EXECUTE on the function, checked on 17.11).
  rolePrivileges: /* sql */ `
    select
      current_user as role,
      (select rolsuper from pg_roles where rolname = current_user) as superuser,
      has_function_privilege('pg_catalog.pg_hba_file_rules()', 'execute') as hba_rules,
      has_function_privilege('pg_catalog.pg_read_file(text, bigint, bigint)', 'execute') as read_file,
      has_function_privilege('pg_catalog.pg_show_all_file_settings()', 'execute') as file_settings,
      -- the two functions orphanFiles calls (superuser-only by default; the docs
      -- say each overload is granted separately, so probe the exact ones used)
      (has_function_privilege('pg_catalog.pg_ls_dir(text, boolean, boolean)', 'execute')
        and has_function_privilege('pg_catalog.pg_stat_file(text, boolean)', 'execute')) as ls_dir`,

  hbaRules: /* sql */ `
    select
      type,
      array_to_string(database, ',') as database,
      array_to_string(user_name, ',') as user_name,
      address,
      netmask,
      auth_method
    from pg_hba_file_rules
    where type in ('host', 'hostssl', 'hostnossl')
    order by line_number`,

  connections: /* sql */ `
    select
      coalesce(state, '(none)') as state,
      backend_type,
      count(*) as connections,
      max(extract(epoch from (now() - state_change))::int) as max_state_age_s
    from pg_stat_activity
    where pid <> pg_backend_pid()
    -- split by backend_type so a walsender (Realtime) that sits in state='active'
    -- for the life of its slot is a labelled 'walsender' row, not conflated with
    -- a client backend running an 11-day query (a false hair-on-fire signal).
    group by state, backend_type
    order by connections desc`,

  // POINT-IN-TIME snapshots (state at collection, not a trend). Usually empty;
  // findings only fire when they catch something real.
  // Queries running > 5 minutes right now.
  longRunning: /* sql */ `
    select
      pid,
      age(now(), query_start)::text as duration,
      state,
      left(regexp_replace(query, '\\s+', ' ', 'g'), 120) as query
    from pg_stat_activity
    where query <> '' and state <> 'idle'
      and pid <> pg_backend_pid()
      -- Only real application backends. A walsender (Realtime's
      -- START_REPLICATION worker), autovacuum worker, or the logical
      -- replication launcher sits in state='active' for its whole lifetime by
      -- design - counting those as "a query running > 5 min" is a false
      -- positive on every Realtime-enabled project.
      and backend_type = 'client backend'
      and age(now(), query_start) > interval '5 minutes'
    order by age(now(), query_start) desc
    limit 20`,

  // Sessions currently holding an exclusive lock (self excluded).
  // Point-in-time strong table locks that can block others. We deliberately
  // filter locktype = 'relation': the upstream/Heroku-derived form used only
  // mode = 'ExclusiveLock', which also matches the virtualxid/transactionid
  // ExclusiveLock EVERY active backend holds on its own transaction - including
  // this tool's sibling diagnostic connections - so the section was never empty
  // and mostly showed pg-analyser auditing itself. Real relation-level locks (the
  // AccessExclusive DDL takes, or explicit LOCK TABLE) are what block queries.
  locks: /* sql */ `
    select
      a.pid,
      coalesce(c.relname, '-') as relation,
      l.mode,
      l.granted,
      age(now(), a.query_start)::text as age,
      left(regexp_replace(a.query, '\\s+', ' ', 'g'), 100) as query
    from pg_stat_activity a
    join pg_locks l on l.pid = a.pid
    left join pg_class c on l.relation = c.oid
    where l.locktype = 'relation'
      and l.mode in ('AccessExclusiveLock', 'ExclusiveLock', 'ShareRowExclusiveLock')
      and a.pid <> pg_backend_pid()
      and a.query <> '<insufficient privilege>'
    order by a.query_start
    limit 20`,

  // Blocking chains: which session is blocked by which (both statements shown).
  blocking: /* sql */ `
    select
      bl.pid as blocked_pid,
      left(regexp_replace(a.query, '\\s+', ' ', 'g'), 80) as blocked_query,
      kl.pid as blocking_pid,
      left(regexp_replace(ka.query, '\\s+', ' ', 'g'), 80) as blocking_query,
      age(now(), ka.query_start)::text as blocking_age
    from pg_locks bl
    join pg_stat_activity a on bl.pid = a.pid
    join pg_locks kl on bl.transactionid = kl.transactionid and bl.pid <> kl.pid
    join pg_stat_activity ka on kl.pid = ka.pid
    where not bl.granted
    limit 20`,

  // Installed extensions vs the latest version the platform makes available.
  // Always safe (pg_extension + pg_available_extension_versions are core
  // catalogs). Powers a report inventory + an "extension behind latest" nudge
  // that works in the PAT read-only tier too, where the vendored splinter
  // extension_versions_outdated lint can't run. Also surfaces pg_cron/pg_net
  // presence so the report can nudge on scheduled-job / async-queue health.
  extensions: /* sql */ `
    select
      e.extname as name,
      e.extversion as installed,
      av.default_version as latest,
      (e.extversion <> av.default_version) as outdated
    from pg_extension e
    left join pg_available_extensions av on av.name = e.extname
    where e.extname not in ('plpgsql')
    order by e.extname`,

  // The inverse of unindexedVectors: the ANN indexes that DO exist, with their
  // storage economics. pgvector ANN indexes are large - an HNSW over a big
  // table routinely rivals or exceeds the heap size, and the index is pure
  // overhead if the workload could run at half precision. Columns: method
  // (hnsw/ivfflat), size vs parent table and vs the whole database, the
  // indexed column's declared dimensions (null for expression indexes, e.g.
  // (embedding::halfvec(384)) - indkey is 0 there), the full index definition
  // (reveals the opclass + a halfvec cast), and usage counters so an ANN
  // index nobody queries is visible too. Always safe: zero rows without
  // pgvector.
  vectorIndexes: /* sql */ `
    select
      n.nspname as schema,
      t.relname as table,
      a.attname as column,
      nullif(a.atttypmod, -1) as dimensions,
      am.amname as method,
      ic.relname as index,
      pg_relation_size(ic.oid) as index_bytes,
      pg_size_pretty(pg_relation_size(ic.oid)) as index_size,
      -- pg_table_size = heap + TOAST (+ FSM/VM), no indexes. Wide vectors are
      -- TOASTed, so the heap main fork alone would make a 2 GB index read as
      -- "1700% of table" next to a 4.7 GB total for the same table.
      pg_table_size(t.oid) as table_bytes,
      round(pg_relation_size(ic.oid) * 100.0
        / nullif(pg_table_size(t.oid), 0), 1) as pct_of_table,
      round(pg_relation_size(ic.oid) * 100.0
        / nullif(pg_database_size(current_database()), 0), 1) as pct_of_db,
      s.idx_scan,
      pg_get_indexdef(i.indexrelid) as definition
    from pg_index i
    join pg_class ic on ic.oid = i.indexrelid
    join pg_am am on am.oid = ic.relam
    join pg_class t on t.oid = i.indrelid
    join pg_namespace n on n.oid = t.relnamespace
    left join pg_attribute a
      on a.attrelid = t.oid and a.attnum = i.indkey[0] and a.attnum > 0
    left join pg_stat_user_indexes s on s.indexrelid = ic.oid
    where am.amname in ('hnsw', 'ivfflat')
      and n.nspname not in (${NON_APP_SCHEMAS_SQL})
    order by pg_relation_size(ic.oid) desc
    limit 50`,

  // pgvector columns with no approximate-nearest-neighbour index (ivfflat or
  // hnsw). Always safe: if pgvector isn't installed the 'vector' type doesn't
  // exist so t.typname='vector' matches nothing (zero rows), and the ANN index
  // AMs simply aren't present. A vector column queried by distance without an
  // ANN index does an exact scan of every row - the classic pgvector slow path.
  // Enriched with dimension (atttypmod = raw dims for vector), column storage
  // strategy (attstorage), and an out_of_line flag: the vector type defaults to
  // EXTENDED storage, so any vector wider than the ~2KB TOAST threshold (>~500
  // float32 dims) is stored out-of-line and de-toasted from disk on every exact
  // scan - compounding the no-ANN-index slow path (the large-vector IO trap).
  unindexedVectors: /* sql */ `
    select
      n.nspname as schema,
      c.relname as table,
      a.attname as column,
      nullif(a.atttypmod, -1) as dimensions,
      case a.attstorage
        when 'p' then 'plain'
        when 'e' then 'extended'
        when 'm' then 'main'
        when 'x' then 'external'
        else a.attstorage::text end as storage,
      case when a.attstorage <> 'p'
        and nullif(a.atttypmod, -1) is not null
        and (4 * a.atttypmod + 8) > 2000
        then true else false end as out_of_line
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_type t on t.oid = a.atttypid
    where t.typname = 'vector'
      and c.relkind = 'r'
      and a.attnum > 0
      and not a.attisdropped
      and n.nspname not in ('pg_catalog', 'information_schema')
      and not exists (
        select 1
        from pg_index i
        join pg_class ic on ic.oid = i.indexrelid
        join pg_am am on am.oid = ic.relam
        where i.indrelid = c.oid
          and am.amname in ('ivfflat', 'hnsw')
          and a.attnum = any (i.indkey)
      )
      -- Expression ANN indexes (e.g. (embedding::halfvec(384))) carry indkey 0
      -- for every key, so the check above can't attribute them to a column and
      -- false-positives (all three halfvec HNSW indexes on a self-hosted Postgres fired
      -- here 2026-08-11). Attribute them via pg_depend: an expression index
      -- depends on every column its expression references.
      and not exists (
        select 1
        from pg_depend d
        join pg_class ic on ic.oid = d.objid and ic.relkind in ('i', 'I')
        join pg_am am on am.oid = ic.relam
        where d.classid = 'pg_class'::regclass
          and d.refclassid = 'pg_class'::regclass
          and d.refobjid = c.oid
          and d.refobjsubid = a.attnum
          and am.amname in ('ivfflat', 'hnsw')
      )
    order by n.nspname, c.relname, a.attname`,

  // Foreign keys whose referencing columns have NO covering index. An unindexed
  // FK forces a sequential scan of the child table on every parent UPDATE/DELETE
  // (to find referencing rows) and escalates locks - slow cascades + contention.
  // A covering index = the FK columns are a leading prefix of some valid index.
  // App-scoped. Standard check (Postgres wiki "unindexed foreign keys").
  // GOTCHA (2026-08-11): indkey casts to a ZERO-based array ([0:1]={1,2}), so
  // the prefix slice must be [0:cardinality-1] as on the wiki - a 1-based slice
  // compares the FK against the index's SECOND column (or {} for a single-col
  // index), which flagged every FK as unindexed. Expression/partial indexes are
  // excluded: indkey 0 keys can't prefix-match and a partial index can't serve
  // the FK enforcement scan of every child row.
  // Data API surface (work-pg-analyser#15): every relation in an app schema
  // with what the anon and authenticated roles can do on it, PUBLIC grants
  // included (has_table_privilege). Relations with no grant stay in: a name
  // that exists answers 401/403 to a caller and a missing one 404, so the
  // finding needs both to tell an existence leak from a probe. The finding
  // keeps the schemas PostgREST exposes. The roles are joined from pg_roles by
  // name, so a database without them returns no rows instead of failing
  // (has_table_privilege('anon', ...) errors on a missing role).
  // Version fallback when the pgSettings plane failed (collect.ts serverMajor).
  serverVersionNum: /* sql */ `select current_setting('server_version_num')::int as v`,

  dataApiGrants: /* sql */ `
    select
      n.nspname as schema,
      c.relname as name,
      c.relkind::text as kind,
      c.relrowsecurity as rls,
      bool_or(r.rolname = 'anon' and has_table_privilege(r.oid, c.oid, 'SELECT')) as anon_read,
      bool_or(r.rolname = 'anon' and has_table_privilege(r.oid, c.oid, 'INSERT, UPDATE, DELETE')) as anon_write,
      bool_or(r.rolname = 'authenticated' and has_table_privilege(r.oid, c.oid, 'SELECT')) as auth_read,
      bool_or(r.rolname = 'authenticated' and has_table_privilege(r.oid, c.oid, 'INSERT, UPDATE, DELETE')) as auth_write
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    cross join pg_roles r
    where r.rolname in ('anon', 'authenticated')
      and c.relkind in ('r', 'p', 'v', 'm', 'f')
      and n.nspname not in (${NON_APP_SCHEMAS_SQL})
    group by n.nspname, c.relname, c.relkind, c.relrowsecurity
    order by 1, 2
    limit 2000`,

  fkUnindexed: /* sql */ `
    select
      n.nspname as schema,
      n.nspname || '.' || c.relname as "table",
      con.conname as constraint,
      pg_get_constraintdef(con.oid) as definition
    from pg_constraint con
    join pg_class c on c.oid = con.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    where con.contype = 'f'
      and n.nspname not in (${NON_APP_SCHEMAS_SQL})
      and not exists (
        select 1 from pg_index i
        where i.indrelid = con.conrelid
          and i.indisvalid
          and i.indpred is null
          and i.indexprs is null
          and (i.indkey::smallint[])[0:cardinality(con.conkey)-1] @> con.conkey
      )
    order by 1, 2
    limit 30`,

  // Invalid / not-ready indexes: a CREATE INDEX CONCURRENTLY that failed leaves
  // an index that is not used by the planner but still costs writes + disk. It
  // must be dropped and rebuilt. App-scoped.
  invalidIndexes: /* sql */ `
    select
      n.nspname as schema,
      n.nspname || '.' || c.relname as index,
      tn.nspname || '.' || tc.relname as "table",
      not i.indisvalid as invalid,
      not i.indisready as not_ready
    from pg_index i
    join pg_class c on c.oid = i.indexrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_class tc on tc.oid = i.indrelid
    join pg_namespace tn on tn.oid = tc.relnamespace
    where (not i.indisvalid or not i.indisready)
      and n.nspname not in (${NON_APP_SCHEMAS_SQL})
    order by 1
    limit 30`,

  // Managed-schema integrity: base tables in the Supabase-MANAGED schemas
  // (auth, storage) that have NO primary-key constraint. Every table GoTrue and
  // Storage ship carries a PK, so any row here means the managed schema was
  // tampered with - a botched manual migration, or the auth-schema-takeover
  // privilege-escalation path (a role dropping constraints/indexes off the
  // auth.* and storage.* tables). This is the deliberate INVERSE of every SQL
  // finding, which EXCLUDES managed schemas via NON_APP_SCHEMAS: the advisor's
  // no_primary_key lint is app-scoped and can never flag auth.users losing its
  // PK, so nothing else catches this class. relkind='r' only (partitioned
  // parents and views legitimately differ); catalog-only, both tiers, no
  // extension. Returns [] on a non-Supabase Postgres (no auth/storage schema).
  managedNoPk: /* sql */ `
    select
      n.nspname as schema,
      n.nspname || '.' || c.relname as "table",
      c.reltuples::bigint as est_rows
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r'
      and n.nspname in ('auth', 'storage')
      and not exists (
        select 1 from pg_constraint k
        where k.conrelid = c.oid and k.contype = 'p'
      )
    order by c.reltuples desc
    limit 30`,

  // Multixact-ID wraparound: a SEPARATE 2B ceiling from txid (relminmxid), hit
  // by heavy row-locking (SELECT FOR SHARE/UPDATE, FK checks). The companion to
  // txidWraparound; a table can be safe on xid age yet aging on mxid.
  // Ranks on greatest(main_table_mxid_age, toast_mxid_age) for the same reason
  // as txidWraparound. remaining = transactions left before the 2^31 - 1000000
  // wraparound ceiling.
  multixactWraparound: /* sql */ `
    select
      n.nspname as schema,
      n.nspname || '.' || c.relname as "table",
      greatest(mxid_age(c.relminmxid), mxid_age(t.relminmxid)) as mxid_age,
      mxid_age(t.relminmxid) as toast_mxid_age,
      (2146483648 - greatest(mxid_age(c.relminmxid), mxid_age(t.relminmxid)))::bigint as remaining,
      round(100 * greatest(mxid_age(c.relminmxid), mxid_age(t.relminmxid))::numeric / 2000000000, 1) as pct_wraparound
    from pg_class c
    left join pg_class t on c.reltoastrelid = t.oid and t.relminmxid <> '0'::xid
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'm')
      and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
      and c.relminmxid <> '0'::xid
      and greatest(mxid_age(c.relminmxid), mxid_age(t.relminmxid)) > 0
    order by greatest(mxid_age(c.relminmxid), mxid_age(t.relminmxid)) desc
    limit 20`,

  // Prepared transactions: 2PC transactions that remain after the coordinator
  // crashes or abandons them. Each holds an XID and can block freeze. Usually
  // empty (Supabase projects rarely use 2PC); any row here is stale/orphaned.
  preparedXacts: /* sql */ `
    select
      gid,
      database,
      owner,
      prepared::text as prepared,
      age(transaction) as xid_age
    from pg_prepared_xacts
    order by age(transaction) desc
    limit 20`,

  // Backends holding old xmin or xid (snapshot/transaction-blocking holders).
  // Not narrowed to active clients - a WALSENDER or idle-in-transaction backend
  // holding an ancient xmin is exactly the thing we're looking for. The
  // collecting session is excluded so the query doesn't report itself at age 0.
  xminHolders: /* sql */ `
    select
      pid,
      datname,
      usename,
      state,
      backend_type,
      age(backend_xmin) as xmin_age,
      age(backend_xid) as xid_age,
      extract(epoch from (now() - xact_start))::bigint as xact_age_s,
      left(regexp_replace(query, '\\s+', ' ', 'g'), 120) as query
    from pg_stat_activity
    where (backend_xmin is not null or backend_xid is not null)
      and pid <> pg_backend_pid()
    order by greatest(age(backend_xmin), age(backend_xid)) desc nulls last
    limit 10`,

  // Forced anti-wraparound autovacuum in flight. Postgres launches these even
  // when autovacuum is nominally off, and the worker's pg_stat_activity query
  // text ends with "(to prevent wraparound)" (upstream routine-vacuuming docs;
  // wording confirmed on a live 18.4 cluster). This is the both-tier signal
  // that the freeze mechanism is ALREADY trying: if the age is still climbing
  // while this runs, something is pinning the horizon rather than autovacuum
  // being behind. Normally empty - a worker only exists while it vacuums.
  antiWraparoundVacuums: /* sql */ `
    select
      pid,
      datname,
      extract(epoch from (now() - xact_start))::bigint as running_s,
      left(regexp_replace(query, '\\s+', ' ', 'g'), 120) as query
    from pg_stat_activity
    where backend_type = 'autovacuum worker'
      and query like '%to prevent wraparound%'
    order by xact_start
    limit 10`,

  // Standby replicas via hot_standby_feedback (holding backend_xmin on the
  // primary). Empty when no replication or hot_standby_feedback is off.
  replicationXmin: /* sql */ `
    select
      application_name,
      state,
      sync_state,
      age(backend_xmin) as xmin_age
    from pg_stat_replication
    where backend_xmin is not null
    order by age(backend_xmin) desc nulls last`,

  // Tables never autovacuumed AND never manually vacuumed, with meaningful row
  // counts. A table autovacuum has never touched has never had its visibility
  // map / statistics maintained - index-only scans can't kick in and the planner
  // works off stale estimates. App-scoped; 10k-row floor keeps noise out.
  neverVacuumed: /* sql */ `
    select
      schemaname as schema,
      schemaname || '.' || relname as "table",
      n_live_tup as live_rows,
      n_dead_tup as dead_rows,
      n_mod_since_analyze as mods_since_analyze
    from pg_stat_user_tables
    where last_autovacuum is null
      and last_vacuum is null
      and n_live_tup >= 10000
      and schemaname not in (${NON_APP_SCHEMAS_SQL})
    order by n_live_tup desc
    limit 20`,

  // Top WAL-generating statements (pg_stat_statements.wal_bytes) - write-
  // amplification attribution the by-time/by-calls views miss. A single
  // statement dominating WAL drives replication lag, backup size, and pg_wal
  // growth on the data volume. App workload only (same noise filters).
  topByWal: /* sql */ `
    select
      queryid::text as queryid,
      round(wal_bytes) as wal_bytes,
      pg_size_pretty(wal_bytes::bigint) as wal,
      calls,
      round((100 * wal_bytes / nullif(sum(wal_bytes) over (), 0))::numeric, 1) as pct_wal,
      ${RPC_FN_SQL} as rpc_fn,
      ${SERVICE_SQL} as service,
      left(regexp_replace(query, '\\s+', ' ', 'g'), 160) as query
    from extensions.pg_stat_statements
    where ${APP_QUERY}
      and query !~* '${NOT_APP_STATEMENT}'
      and wal_bytes > 0
    order by wal_bytes desc
    limit 20`,

  // JIT compile time vs execution time, per statement (pg_stat_statements jit
  // fields, PG15+). JIT pays for itself on long analytics; on short OLTP
  // queries the compile time is pure overhead charged to every call. Compile
  // time = generation + inlining + optimization + emission (all four are
  // pg_stat_statements columns since PG15; inlining and optimization are
  // often the larger part, review 2026-11-30 F11). Gated on server_version >= 15 at collect time - on PG14 and earlier
  // the columns do not exist and the query would 42703. App workload only.
  jitTopStatements: /* sql */ `
    select
      queryid::text as queryid,
      calls,
      round(total_exec_time::numeric, 1) as total_ms,
      round((jit_generation_time + jit_inlining_time + jit_optimization_time + jit_emission_time)::numeric, 1) as jit_ms,
      round((100 * (jit_generation_time + jit_inlining_time + jit_optimization_time + jit_emission_time)
        / nullif(total_exec_time, 0))::numeric, 1) as pct_jit,
      left(regexp_replace(query, '\\s+', ' ', 'g'), 160) as query
    from extensions.pg_stat_statements
    where jit_functions > 0
      and ${APP_QUERY}
      and query !~* '${NOT_APP_STATEMENT}'
    order by (jit_generation_time + jit_inlining_time + jit_optimization_time + jit_emission_time) desc
    limit 10`,

  // Checkpoint counters, PG17+ shape: the checkpointer stats moved out of
  // pg_stat_bgwriter into pg_stat_checkpointer in PG17, with renamed columns.
  // Aliased back to the pre-17 names so findings and history see one shape.
  // Requested (not timed) checkpoints mean WAL filled max_wal_size before
  // checkpoint_timeout fired - the undersized-max_wal_size signal.
  checkpointer: /* sql */ `
    select
      num_timed as timed,
      num_requested as requested,
      round(write_time::numeric, 1) as write_ms,
      round(sync_time::numeric, 1) as sync_ms,
      buffers_written,
      stats_reset::text as stats_reset
    from pg_stat_checkpointer`,

  // Same counters, pre-17 shape (pg_stat_bgwriter). collect picks the variant
  // by server major version.
  checkpointerPre17: /* sql */ `
    select
      checkpoints_timed as timed,
      checkpoints_req as requested,
      round(checkpoint_write_time::numeric, 1) as write_ms,
      round(checkpoint_sync_time::numeric, 1) as sync_ms,
      buffers_checkpoint as buffers_written,
      stats_reset::text as stats_reset
    from pg_stat_bgwriter`,

  // SLRU cache counters (pg_stat_slru, PG13+; stats_reset per row). All rows,
  // not only the MultiXact ones: the row NAMES differ by version (PG15-16
  // MultiXactMember / MultiXactOffset, PG17+ multixact_member /
  // multixact_offset; verified on 15.20 and 17.11 containers), so slru.ts
  // matches them after lower-casing and dropping underscores. blks_read counts
  // reads from the SLRU file (the OS cache included), blks_hit hits in the
  // SLRU's own buffers (docs: monitoring-stats, pg_stat_slru).
  slru: /* sql */ `
    select
      name,
      blks_hit,
      blks_read,
      blks_zeroed,
      blks_written,
      stats_reset::text as stats_reset
    from pg_stat_slru
    order by name`,

  // Foreign-key parent tables that are also UPDATEd (multixact_slru_misses
  // candidates). A child INSERT takes FOR KEY SHARE on the parent row, so
  // concurrent child inserts on one parent row create a MultiXact there; a
  // measured lab penalty needed the same parent row to be UPDATEd as well.
  // One row per parent table with the number of distinct referencing tables
  // and the table-counter UPDATE totals (cumulative since the stats reset; the
  // finding divides by the window). App schemas only; a 1,000-update floor
  // keeps lookup tables out. A foreign key to a partitioned table is cloned
  // onto each partition, so the parent shows up per leaf partition (the table
  // whose rows are locked and updated); a self-reference counts itself as a
  // referencing table. Checked on PG 15.20 and 17.11 scratch clusters.
  fkParentUpdates: /* sql */ `
    select
      pn.nspname as schema,
      pn.nspname || '.' || pc.relname as "table",
      count(distinct con.conrelid)::int as child_tables,
      s.n_tup_upd as updates,
      s.n_tup_hot_upd as hot_updates,
      s.n_live_tup as live_rows
    from pg_constraint con
    join pg_class pc on pc.oid = con.confrelid
    join pg_namespace pn on pn.oid = pc.relnamespace
    join pg_stat_user_tables s on s.relid = pc.oid
    where con.contype = 'f'
      and pn.nspname not in (${NON_APP_SCHEMAS_SQL})
      and s.n_tup_upd >= 1000
    group by pn.nspname, pc.relname, s.n_tup_upd, s.n_tup_hot_upd, s.n_live_tup
    order by s.n_tup_upd desc
    limit 10`,

  // Per-backend-type I/O (pg_stat_io, PG16+): who does the reads, writes and
  // fsyncs - client backends vs checkpointer vs bgwriter vs autovacuum. Time
  // columns are 0 unless track_io_timing is on (the config finding nudges
  // that). Gated on server_version >= 16 at collect time. All values are
  // cumulative since stats_reset; single-run value is the SHARE between
  // backend types, the deltas come from the history store.
  // The unprefixed sums add every object (relation, temp relation, wal) and
  // context, so a client backend's WAL writes and temp-file writes land in the
  // same "writes" column as its shared-buffer writes. The rel_* columns split
  // out relation I/O by context (normal = through shared buffers, bulkread /
  // bulkwrite / vacuum = ring buffers outside them) and wal_* / temp_writes the
  // rest, so the buffer-cleaning question ("do backends write what bgwriter and
  // the checkpointer should?") reads rel_normal_writes alone. The extra columns
  // are absent in analysis.json files written before 2026-12-02; findings
  // skip when they are.
  ioByBackend: ioByBackendSql(""),
  // PG18+: reads/writes count I/O OPERATIONS and one operation can span several
  // blocks (measured on 18.7 and 19: a 140 MB sequential scan = 687 bulkread
  // operations for 17,664 blocks; read_bytes / write_bytes carry the size), so
  // this variant adds *_blocks columns = bytes / 8192 for the ratios that are
  // divided by block-counted hits. PG16/17 are assumed to count one block per
  // relation operation (op_bytes = BLCKSZ; recalled, not run on 16/17), which
  // is what iostats.ts falls back to when the *_blocks columns are absent.
  ioByBackend18: ioByBackendSql(`,
      round((sum(read_bytes) filter (where object = 'relation'))::numeric / 8192) as rel_read_blocks,
      round((sum(read_bytes) filter (where object = 'relation' and context = 'normal'))::numeric / 8192) as rel_normal_read_blocks,
      round((sum(read_bytes) filter (where object = 'relation' and context = 'bulkread'))::numeric / 8192) as rel_bulkread_read_blocks,
      round((sum(write_bytes) filter (where object = 'relation' and context = 'normal'))::numeric / 8192) as rel_normal_write_blocks`),

  // Background-writer counters (pg_stat_bgwriter, every supported version):
  // buffers_clean is what it wrote, maxwritten_clean how many times it stopped
  // a cleaning scan because it hit bgwriter_lru_maxpages. On PG17+ the
  // checkpoint and backend-write counters moved out of this view, but these
  // three columns stayed. stats_reset is the bgwriter's own, which can differ
  // from pg_stat_io's.
  bgwriter: /* sql */ `
    select
      buffers_clean,
      maxwritten_clean,
      buffers_alloc,
      stats_reset::text as stats_reset
    from pg_stat_bgwriter`,

  // Visibility-map readiness: large app tables whose all-visible page fraction
  // (pg_class.relallvisible / relpages) is low. The VM gates index-only scans
  // and is maintained by vacuum, so a low ratio on a big table means index-only
  // scans can't skip heap fetches (slower reads) and vacuum is behind on it. No
  // extension needed. 10MB floor (relpages > 1280 8KB pages) keeps noise out.
  visibilityMap: /* sql */ `
    select
      n.nspname as schema,
      n.nspname || '.' || c.relname as "table",
      c.relpages,
      c.relallvisible,
      round(100.0 * c.relallvisible / nullif(c.relpages, 0), 1) as visible_pct
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r'
      and c.relpages > 1280
      and n.nspname not in (${NON_APP_SCHEMAS_SQL})
      and (c.relallvisible::numeric / nullif(c.relpages, 0)) < 0.8
    order by c.relpages desc
    limit 20`,

  // Low HOT-update ratio: high-update app tables where few UPDATEs were HOT
  // (heap-only tuple). HOT ratio = n_tup_hot_upd / n_tup_upd; a non-HOT update
  // adds a new entry to EVERY index on the table (index write-amplification +
  // bloat) and leaves a dead heap tuple for vacuum. HOT is skipped when an
  // updated column is covered by a non-summarizing index OR the page had no
  // free room (fillfactor). Both
  // columns exist since PG8.3 (portable across every audited version; the
  // PG16+ n_tup_newpage_upd disambiguator is deliberately omitted to avoid a
  // version floor). App-scoped; a 50k-update churn floor keeps low-write tables
  // out, and the <0.5 cut surfaces only genuine offenders. fillfactor is read
  // from reloptions (default 100 when unset) to steer the remediation.
  hotUpdates: /* sql */ `
    select
      n.nspname as schema,
      n.nspname || '.' || c.relname as "table",
      s.n_tup_upd as updates,
      s.n_tup_hot_upd as hot_updates,
      round(100.0 * s.n_tup_hot_upd / nullif(s.n_tup_upd, 0), 1) as hot_pct,
      coalesce(
        substring(array_to_string(c.reloptions, ',') from 'fillfactor=([0-9]+)'),
        '100') as fillfactor
    from pg_stat_user_tables s
    join pg_class c on c.oid = s.relid
    join pg_namespace n on n.oid = c.relnamespace
    where s.n_tup_upd >= 50000
      and (s.n_tup_hot_upd::numeric / nullif(s.n_tup_upd, 0)) < 0.5
      and n.nspname not in (${NON_APP_SCHEMAS_SQL})
    order by s.n_tup_upd desc
    limit 20`,

  // Table write churn (work-pg-analyser#46): rows rewritten many times over.
  // pg_stat_user_tables counters are cumulative since the stats reset, so the
  // finding divides by the stats window. Floors here (10k live rows or 1M
  // total writes) keep tiny queue/state tables out; the finding applies its
  // own lines (THRESHOLDS.churn*). n_live_tup is the stats collector's
  // estimate. App schemas only.
  tableChurn: /* sql */ `
    select
      n.nspname as schema,
      n.nspname || '.' || c.relname as "table",
      s.n_live_tup as live_rows,
      s.n_tup_ins as inserts,
      s.n_tup_upd as updates,
      s.n_tup_hot_upd as hot_updates,
      s.n_tup_del as deletes,
      pg_total_relation_size(c.oid) as total_bytes,
      round((s.n_tup_ins + s.n_tup_upd + s.n_tup_del)::numeric
        / greatest(s.n_live_tup, 1), 1) as writes_per_row
    from pg_stat_user_tables s
    join pg_class c on c.oid = s.relid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname not in (${NON_APP_SCHEMAS_SQL})
      and (s.n_tup_ins + s.n_tup_upd + s.n_tup_del)::numeric / greatest(s.n_live_tup, 1) >= 5
      and (s.n_live_tup >= 10000 or s.n_tup_ins + s.n_tup_upd + s.n_tup_del >= 1000000)
    order by writes_per_row desc
    limit 20`,

  // Collation version drift (work-pg-analyser#52), PG15+ only: datcollversion
  // and pg_database_collation_actual_version() do not exist on PG14 (verified:
  // 'column datcollversion does not exist' on 14.25). One row per database,
  // templates included: template0 records NO version (NULL) on a stock
  // Debian-based image, so NULL recorded means "not tracked", never a
  // mismatch. datlocale (PG17+) / daticulocale (PG15-16) are read through
  // to_jsonb so one text works on every version. is_current + in_recovery
  // keep the evidence honest: the dependent-index planes below read only the
  // connected database, and on a standby the recorded version came from the
  // primary.
  collationDatabases: /* sql */ `
    select
      d.datname as database,
      d.datname = current_database() as is_current,
      d.datlocprovider::text as provider,
      coalesce(to_jsonb(d) ->> 'datlocale', to_jsonb(d) ->> 'daticulocale', d.datcollate) as locale,
      d.datcollversion as recorded,
      pg_database_collation_actual_version(d.oid) as actual,
      pg_is_in_recovery() as in_recovery
    from pg_database d
    order by d.datname`,

  // Collation OBJECTS of the connected database whose recorded version differs
  // from the one the OS or ICU provides now, with what depends on each. A NULL
  // recorded version is skipped: the server itself warns only when one is
  // recorded (pg_locale.c), and PG17 reports a version for the 'default'
  // pseudo-collation (oid 100) whose recorded version is always NULL - a bare
  // IS DISTINCT FROM would flag it on every PG17 server. An ICU library change
  // flags every ICU collation (806 on a Debian image), so rows are ordered by
  // dependents and capped; total_mismatched / total_with_dependents are window
  // counts taken before the cap. pg_depend rows with refclassid pg_collation:
  // indexes depend on the collations of their key columns (objsubid 0), tables
  // on their columns' (objid = table); indexes on the DATABASE DEFAULT
  // collation have no row at all (see collationDefaultIndexes).
  collationObjects: /* sql */ `
    with mism as (
      select c.oid,
             n.nspname || '.' || c.collname as collation,
             c.collprovider::text as provider,
             c.collversion as recorded,
             pg_collation_actual_version(c.oid) as actual
      from pg_collation c
      join pg_namespace n on n.oid = c.collnamespace
      where c.collversion is not null
        and c.collversion is distinct from pg_collation_actual_version(c.oid)
    )
    select
      m.collation, m.provider, m.recorded, m.actual,
      x.indexes, x.btree_indexes, x.unique_indexes, x.other_objects, x.sample,
      count(*) over () as total_mismatched,
      count(*) filter (where x.indexes + x.other_objects > 0) over () as total_with_dependents
    from mism m
    cross join lateral (
      select
        count(*) filter (where c.relkind in ('i', 'I')) as indexes,
        count(*) filter (where c.relkind in ('i', 'I') and am.amname = 'btree') as btree_indexes,
        count(*) filter (where c.relkind in ('i', 'I') and ix.indisunique) as unique_indexes,
        count(*) filter (where c.relkind is null or c.relkind not in ('i', 'I')) as other_objects,
        array_to_string((array_agg(cn.nspname || '.' || c.relname
          order by (am.amname = 'btree') desc, cn.nspname, c.relname)
          filter (where c.relkind in ('i', 'I')))[1:5], ', ') as sample
      from (
        select distinct d.classid, d.objid
        from pg_depend d
        where d.refclassid = 'pg_collation'::regclass and d.refobjid = m.oid
      ) dd
      left join pg_class c on dd.classid = 'pg_class'::regclass and c.oid = dd.objid
      left join pg_namespace cn on cn.oid = c.relnamespace
      left join pg_index ix on ix.indexrelid = c.oid
      left join pg_am am on am.oid = c.relam
    ) x
    order by x.btree_indexes desc, x.indexes desc, x.other_objects desc, m.collation
    limit 25`,

  // Indexes whose key columns use the DATABASE DEFAULT collation (oid 100):
  // they depend on datcollversion, and pg_depend has no row for that (verified
  // on PG17: an index on a default-collation text column has none, one on a
  // COLLATE "en_US" column has one). pg_index.indcollation holds one collation
  // per key column, 0 for a type that has none, so 100 = any(...) finds text
  // keys and lower(text) expressions. Read only when the connected database's
  // own version differs (collect.ts), because it prices every index of a large
  // database. Managed schemas (auth, storage) are included on purpose: a
  // unique index on auth.users.email is exactly what a changed sort order
  // damages. B-tree first (the only method amcheck can verify), then by size.
  // Partial-index predicates, CHECK constraints and range-partition bounds on
  // text depend on the collation too and are not listed.
  collationDefaultIndexes: /* sql */ `
    select
      n.nspname || '.' || c.relname as "index",
      n.nspname || '.' || t.relname as "table",
      am.amname as am,
      i.indisunique as is_unique,
      pg_relation_size(c.oid) as bytes,
      count(*) over () as total,
      count(*) filter (where am.amname = 'btree') over () as total_btree,
      count(*) filter (where i.indisunique) over () as total_unique
    from pg_index i
    join pg_class c on c.oid = i.indexrelid
    join pg_class t on t.oid = i.indrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_am am on am.oid = c.relam
    where 100 = any (i.indcollation::oid[])
      and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
    order by (am.amname = 'btree') desc, pg_relation_size(c.oid) desc
    limit 25`,

  // Whether the PUBLIC pseudo-role can CREATE objects in schema public. grantee
  // 0 = PUBLIC in aclexplode. Modern Postgres (15+) revokes this by default, but
  // older / migrated / manually-granted databases still allow any role to create
  // objects in public - a privilege-escalation surface worth flagging. No
  // special privilege needed to read.
  publicSchemaCreate: /* sql */ `
    select
      nspname as schema,
      exists (
        select 1 from aclexplode(nspacl) a
        where a.grantee = 0 and a.privilege_type = 'CREATE'
      ) as public_create
    from pg_namespace
    where nspname = 'public'`,

  // SECURITY DEFINER trigger functions, formatted exactly like splinter's
  // lint detail (`schema.name(identity args)`). The anon/authenticated
  // "can execute a SECURITY DEFINER function" lints gate only on prosecdef +
  // EXECUTE, so they count these too - but a trigger function cannot be called
  // over RPC (verified PG17: "trigger functions can only be called as
  // triggers"), so findings drop them from those two lints. Catalog read only.
  secdefTriggerFns: /* sql */ `
    select n.nspname || '.' || p.proname
      || '(' || pg_get_function_identity_arguments(p.oid) || ')' as fn
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where p.prosecdef
      and p.prorettype in ('trigger'::regtype, 'event_trigger'::regtype)`,

  // Maintenance-signal planes (work-pg-analyser#58 H1): src/maintsql.ts.
  ...MAINT_QUERIES,

  // RPC functions that raise SQLSTATE 40001 (work-pg-analyser#66): src/rpcretrysql.ts.
  ...RPC_QUERIES,

  // Lock-table headroom (work-pg-analyser#54), three planes read by
  // locktable.ts. lockCapacity: the settings behind the nominal slot counts
  // max_locks_per_transaction / max_pred_locks_per_transaction x (MaxBackends +
  // max_prepared_transactions) - MaxBackends is not a setting, so its parts
  // come back (autovacuum_worker_slots exists from PG18, autovacuum_max_workers
  // before; the absent one is NULL) - plus the isolation defaults (server
  // setting, and any database-in-this-database or role setting from
  // pg_db_role_setting). pg_settings and pg_db_role_setting are readable by
  // every role, so both SQL tiers run it.
  lockCapacity: /* sql */ `
    select
      current_setting('server_version_num')::int as server_version_num,
      max(setting) filter (where name = 'max_locks_per_transaction') as max_locks_per_transaction,
      max(context) filter (where name = 'max_locks_per_transaction') as max_locks_context,
      max(setting) filter (where name = 'max_connections') as max_connections,
      max(setting) filter (where name = 'max_prepared_transactions') as max_prepared_transactions,
      max(setting) filter (where name = 'max_pred_locks_per_transaction') as max_pred_locks_per_transaction,
      max(setting) filter (where name = 'max_pred_locks_per_relation') as max_pred_locks_per_relation,
      max(setting) filter (where name = 'max_pred_locks_per_page') as max_pred_locks_per_page,
      max(setting) filter (where name = 'autovacuum_max_workers') as autovacuum_max_workers,
      max(setting) filter (where name = 'autovacuum_worker_slots') as autovacuum_worker_slots,
      max(setting) filter (where name = 'max_worker_processes') as max_worker_processes,
      max(setting) filter (where name = 'max_wal_senders') as max_wal_senders,
      max(setting) filter (where name = 'default_transaction_isolation') as default_isolation,
      max(setting) filter (where name = 'log_error_verbosity') as log_error_verbosity,
      (select string_agg(
          (case
            when s.setrole <> 0 and s.setdatabase <> 0 then 'role ' || r.rolname || ' in this database'
            when s.setrole <> 0 then 'role ' || r.rolname
            when s.setdatabase <> 0 then 'this database'
            else 'all roles'
          end) || ': ' || split_part(c.cfg, '=', 2), '; ')
        from pg_db_role_setting s
        left join pg_roles r on r.oid = s.setrole
        cross join lateral unnest(s.setconfig) as c(cfg)
        where c.cfg like 'default_transaction_isolation=%'
          and s.setdatabase in (0, (select oid from pg_database where datname = current_database()))
      ) as isolation_overrides
    from pg_settings
    where name in (
      'max_locks_per_transaction', 'max_connections', 'max_prepared_transactions',
      'max_pred_locks_per_transaction', 'max_pred_locks_per_relation', 'max_pred_locks_per_page',
      'autovacuum_max_workers', 'autovacuum_worker_slots', 'max_worker_processes',
      'max_wal_senders', 'default_transaction_isolation', 'log_error_verbosity')`,

  // lockRelations: the relations a whole-scope drop, restore or ownership change
  // would lock, by relkind and scope. 'all' = every schema but the system
  // catalogs (pg_catalog, information_schema, pg_toast) and temp relations;
  // 'app' = the same minus the managed schemas (NON_APP_SCHEMAS). relkind 't'
  // counts the tables that own a TOAST table (reltoastrelid <> 0, attributed to
  // the owner's schema): each has exactly one TOAST table and one TOAST index
  // (verified on PG 17: 640 toast tables, 640 toast indexes).
  lockRelations: /* sql */ `
    select s.scope, c.relkind::text as relkind, count(*)::bigint as n
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    cross join (values ('all'), ('app')) as s(scope)
    where c.relkind in ('r', 'p', 'm', 'v', 'f', 'i', 'I', 'S')
      and c.relpersistence <> 't'
      and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
      and (s.scope = 'all' or n.nspname not in (${NON_APP_SCHEMAS_SQL}))
    group by s.scope, c.relkind
    union all
    select s.scope, 't' as relkind, count(*)::bigint as n
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    cross join (values ('all'), ('app')) as s(scope)
    where c.reltoastrelid <> 0
      and c.relpersistence <> 't'
      and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
      and (s.scope = 'all' or n.nspname not in (${NON_APP_SCHEMAS_SQL}))
    group by s.scope`,

  // predLocks: serializable predicate locks (SIReadLock) held right now. One
  // pg_locks row per (lock target, transaction); the target table is fixed at
  // N slots and the row table at 2N (predicate.c PredicateLockShmemSize), so the
  // distinct targets and the rows are both returned. pg_locks is readable by
  // every role and shows the whole server's locks.
  predLocks: /* sql */ `
    select
      count(*)::bigint as siread_rows,
      (select count(*) from (
        select distinct locktype, database, relation, page, tuple
        from pg_locks where mode = 'SIReadLock') t)::bigint as targets,
      count(*) filter (where locktype = 'relation')::bigint as relation_locks,
      count(*) filter (where locktype = 'page')::bigint as page_locks,
      count(*) filter (where locktype = 'tuple')::bigint as tuple_locks
    from pg_locks
    where mode = 'SIReadLock'`,
} as const;

export type QueryKey = keyof typeof QUERIES;

/**
 * Bounded tail read of one server-log file. Superuser only (pg_read_file).
 * `filename` comes from logDirProbe (pg_ls_logdir) and is STRICTLY allowlisted
 * to [A-Za-z0-9._-] before inlining (log filenames only); offsets are integers.
 * Reads the last `chunk` bytes via a size-based offset (no negative offsets).
 * SqlRunner.run() takes no bind params, so the sanitized values are inlined.
 * The caller caps chunk at <=4 MB and total bytes/run at <=20 MB, one run() per
 * chunk (each inherits the 120s session guard).
 */
export function logTailQuery(filename: string, size: number, chunk: number): string {
  const safe = filename.replace(/[^A-Za-z0-9._-]/g, "");
  const off = Math.max(0, Math.floor(size - chunk));
  const len = Math.max(0, Math.floor(chunk));
  return `select pg_read_file((select setting from pg_settings where name='log_directory') || '/' || '${safe}', ${off}, ${len}) as chunk`;
}

/** The stop/start lines restartlog.ts classifies (plus `checkpoint complete`,
 * which also gives the scan a dense timestamp trail for its coverage span) and
 * the postmaster's child-exit lines it uses for crash attribution: the exit
 * line (LogChildExit) and, in stderr format, its DETAIL line on the next one. */
export const RESTART_LINE_PATTERN =
  "shutdown request|checkpoint starting: shutdown|checkpoint complete|database system is shut down|database system was shut down at|shutdown was interrupted|database system was interrupted|not properly shut down|was terminated by signal|exited with exit code|Failed process was running";

/** The statement-timeout cancellation line (SQLSTATE 57014 query_canceled),
 * parsed by stmttimeout.ts. Same text locklog.ts counts in the lock-wave tails. */
export const TIMEOUT_CANCEL_PATTERN = "canceling statement due to statement timeout";

/** The collation version warnings collation.ts counts. Texts are the same in
 * REL_15 to REL_18 (postinit.c CheckMyDatabase, pg_locale.c
 * pg_newlocale_from_collation): `database "x" has a collation version mismatch`
 * (WARNING), `collation "x" has version mismatch` (WARNING) and the two "has no
 * actual (collation) version, but a version was recorded" lines. The DETAIL
 * line that carries the two versions is NOT fetched: the database-level warning
 * is logged once per new connection to a mismatched database, and a second
 * matching line per connection would double what crosses the wire on a busy
 * server (the catalog planes carry the versions; a csvlog or jsonlog record
 * holds the DETAIL on the same line anyway). */
export const COLLATION_LINE_PATTERN =
  "collation version mismatch|has version mismatch|has no actual (collation )?version";

/**
 * The data-corruption signatures corruptionlog.ts counts (work-pg-analyser#55),
 * as one POSIX regex for the server-side filter: the message families (texts
 * from the Postgres source, listed in corruptionlog.ts), the SQLSTATE
 * XX001 data_corrupted / XX002 index_corrupted where the line carries it
 * (csvlog column, jsonlog state_code, or a %e in a stderr log_line_prefix -
 * required to sit before the severity label so a STATEMENT line, which repeats
 * the prefix, does not cross the wire), and the vacuum CONTEXT line that names
 * the table for a heap error. XX000 is not a filter term: it is the default
 * code of any ERROR, so only a known message makes it evidence.
 * test/corruptionlog.test.ts runs real captured lines through it.
 */
export const CORRUPTION_LINE_PATTERN =
  'needs to be frozen|from before (relfrozenxid|relminmxid|xid cutoff|multi freeze cutoff)|contains update XID|could not access status of transaction|invalid page in block|page verification failed|could not read blocks? [0-9]+|missing chunk number|unexpected chunk (number|size)|contains (unexpected zero|corrupted) page|,(ERROR|FATAL|PANIC|WARNING),XX00[12],|"state_code":"XX00[12]"|XX00[12] [^:]*(ERROR|FATAL|PANIC|WARNING):|while (scanning|vacuuming|cleaning up|truncating) (block|relation|index)';

/** The lock-table exhaustion hint (SQLSTATE 53200), parsed by locktable.ts:
 * `increase max_locks_per_transaction` (PG15), `increase "max_locks_per_transaction"`
 * (PG17+), `increase ""max_...""` (csvlog) and `increase \"max_...\"` (jsonlog),
 * for the regular lock table and the predicate-lock table. Anchored on the hint
 * wording so a line that only names the setting is not fetched. */
export const LOCK_TABLE_PATTERN = "increase .{0,4}max_(pred_)?locks_per_transaction";

/**
 * Filtered read of one window of a server-log file for restart lines,
 * statement-timeout cancellations, data-corruption signatures, collation
 * version warnings and lock-table exhaustion hints. Same
 * allowlist and integer inlining as logTailQuery; the filter runs server-side
 * so only matching lines cross the wire (a 16 MB window returns a few KB).
 * A line split across two windows is lost - restart lines are a handful per
 * restart, so the caller accepts that rather than overlapping windows.
 */
export function logGrepQuery(filename: string, offset: number, len: number): string {
  const safe = filename.replace(/[^A-Za-z0-9._-]/g, "");
  const off = Math.max(0, Math.floor(offset));
  const n = Math.max(0, Math.floor(len));
  return `select string_agg(l, E'\\n') as chunk from regexp_split_to_table(pg_read_file((select setting from pg_settings where name='log_directory') || '/' || '${safe}', ${off}, ${n}), E'\\n') as l where l ~ '${RESTART_LINE_PATTERN}|${TIMEOUT_CANCEL_PATTERN}|${CORRUPTION_LINE_PATTERN}|${COLLATION_LINE_PATTERN}|${LOCK_TABLE_PATTERN}'`;
}

/** Resolve relids (integer OIDs) to schema.table names in the same superuser session. */
export function relationNamesQuery(relids: number[]): string {
  const ids = relids.filter((n) => Number.isInteger(n)).join(",");
  return `select oid::bigint as relid, relnamespace::regnamespace || '.' || relname as name from pg_class where oid = any(array[${ids || "0"}]::oid[])`;
}
