import { describe, expect, test } from "bun:test";
import {
  logGrepQuery,
  logTailQuery,
  PGSS_KEYS,
  QUERIES,
  RESTART_LINE_PATTERN,
  relationNamesQuery,
  withPgssSchema,
} from "../src/sql.ts";

const WRITE = /\b(insert|update|delete|drop|alter|truncate|create|grant|revoke)\b/i;

describe("perf query set is read-only", () => {
  for (const [name, sql] of Object.entries(QUERIES)) {
    test(`${name} is a read-only SELECT/CTE with no write keywords`, () => {
      const head = sql.trim().toLowerCase();
      expect(head.startsWith("select") || head.startsWith("with")).toBe(true);
      // Strip single-quoted string literals before scanning: some queries carry
      // DDL/txn keywords inside literals (e.g. the outliers noise-filter patterns
      // and the NOT_APP_STATEMENT regex), which are data, not operations.
      const withoutLiterals = sql.replace(/'(?:[^']|'')*'/g, "''");
      expect(withoutLiterals).not.toMatch(WRITE);
    });
  }

  test("covers the monitor- best-practice diagnostics", () => {
    const keys = Object.keys(QUERIES);
    for (const k of [
      "topStatements",
      "indexStats",
      "seqScanHeavy",
      "deadTuples",
      "cacheHit",
      "bloat",
      "trafficProfile",
      "locks",
      "blocking",
      "longRunning",
    ]) {
      expect(keys).toContain(k);
    }
  });

  test("tableStatsResetAge reads the per-table counter reset from pg_stat_database", () => {
    expect(QUERIES.tableStatsResetAge).toBeDefined();
    expect(QUERIES.tableStatsResetAge).toContain("pg_stat_database");
    expect(QUERIES.tableStatsResetAge).toContain("stats_reset");
    // distinct from the pg_stat_statements window
    expect(QUERIES.tableStatsResetAge).not.toContain("pg_stat_statements");
  });

  test("vectorStatements keeps distance-operator statements, squeezes vector literals, cuts at 1000 chars", () => {
    const q = QUERIES.vectorStatements;
    expect(PGSS_KEYS).toContain("vectorStatements");
    expect(q).toContain("extensions.pg_stat_statements");
    expect(q).toContain("<(=>|->|#>|");
    expect(q).toContain("blks_per_call");
    expect(q).toContain(", 1000)");
    expect(q).toContain("'[..]'");
    expect(withPgssSchema("public").vectorStatements).toContain('"public".pg_stat_statements');
  });

  test("jitTopStatements counts all four JIT compile phases", () => {
    // Review 2026-11-30 F11: inlining + optimization were missing and are often
    // the larger part (PG17 probe: 37.1 + 30.3 ms vs 0.5 + 29.5 ms).
    for (const col of [
      "jit_generation_time",
      "jit_inlining_time",
      "jit_optimization_time",
      "jit_emission_time",
    ]) {
      expect(QUERIES.jitTopStatements.split(col).length - 1).toBe(3); // jit_ms, pct_jit, order by
    }
  });

  test("ioByBackend splits relation I/O by context; the PG18 variant adds block columns", () => {
    // work-pg-analyser#42: the plain sums mixed WAL / temp writes into "writes".
    for (const col of [
      "rel_normal_writes",
      "rel_normal_hits",
      "rel_bulkread_reads",
      "wal_writes",
      "temp_writes",
    ]) {
      expect(QUERIES.ioByBackend).toContain(`as ${col}`);
      expect(QUERIES.ioByBackend18).toContain(`as ${col}`);
    }
    expect(QUERIES.ioByBackend).not.toContain("read_bytes");
    expect(QUERIES.ioByBackend18).toContain("sum(write_bytes)");
    expect(QUERIES.ioByBackend18).toContain("as rel_normal_write_blocks");
    // a row with no backend of a type must not sort NULL first
    expect(QUERIES.ioByBackend).toContain("coalesce(sum(read_time), 0)");
  });

  test("slru reads pg_stat_slru, the view every supported version has", () => {
    expect(QUERIES.slru).toContain("pg_stat_slru");
    for (const col of ["blks_hit", "blks_read", "blks_zeroed", "stats_reset"])
      expect(QUERIES.slru).toContain(col);
    // PG15-16 name the rows MultiXactMember/Offset, PG17+ multixact_member/offset:
    // the query must not filter on one spelling.
    expect(QUERIES.slru).not.toMatch(/name\s*(=|in|like)/i);
  });

  test("pgSettings carries the PG17+ multixact cache sizes", () => {
    expect(QUERIES.pgSettings).toContain("multixact_member_buffers");
    expect(QUERIES.pgSettings).toContain("multixact_offset_buffers");
  });

  test("bgwriter reads the cleaning counters every supported version has", () => {
    expect(QUERIES.bgwriter).toContain("pg_stat_bgwriter");
    expect(QUERIES.bgwriter).toContain("maxwritten_clean");
    expect(QUERIES.bgwriter).toContain("buffers_clean");
  });

  test("bloat rows carry dropped-column and dead-tuple counts (work-pg-analyser#44)", () => {
    for (const q of [QUERIES.bloat, QUERIES.bloatExact]) {
      expect(q).toContain("attisdropped");
      expect(q).toContain("n_dead_tup");
    }
  });

  test("longRunning excludes non-client backends (walsenders / autovacuum)", () => {
    expect(QUERIES.longRunning).toContain("backend_type = 'client backend'");
  });

  test("platform-noise denylist filters Realtime's publication poll", () => {
    // the outliers / latency-variance queries must exclude pg_publication[_tables]
    expect(QUERIES.queryIoStats).toContain("not ilike all");
    expect(QUERIES.topStatements).toContain("not ilike all");
    // the pattern list itself carries the pg_publication entry
    expect(QUERIES.topStatements).toContain("%pg_publication%");
    // and the replication-slot management calls (slot-ensure)
    expect(QUERIES.topStatements).toContain("%replication_slot%");
  });

  test("seqScanHeavy coalesces a null idx_scan to 0 (no blank cells / 100% pct)", () => {
    expect(QUERIES.seqScanHeavy).toContain("coalesce(idx_scan, 0) as idx_scan");
    expect(QUERIES.seqScanHeavy).toContain("seq_scan + coalesce(idx_scan, 0)");
  });

  test("walArchiving computes archiver_failing (last failure newer than last success)", () => {
    expect(QUERIES.walArchiving).toContain("archiver_failing");
    expect(QUERIES.walArchiving).toContain("last_failed_time > last_archived_time");
  });

  test("statsResetAge also captures dealloc (eviction count)", () => {
    expect(QUERIES.statsResetAge).toContain("dealloc");
  });

  test("sequenceExhaustion reads pg_sequences, app-scoped, above a usage floor", () => {
    expect(QUERIES.sequenceExhaustion).toContain("from pg_sequences");
    expect(QUERIES.sequenceExhaustion).toContain("pct_used");
    expect(QUERIES.sequenceExhaustion).toContain("0.70");
  });

  test("cronJobs collects run duration (overrun detection)", () => {
    expect(QUERIES.cronJobs).toContain("max_duration_s");
    expect(QUERIES.cronJobs).toContain("avg_duration_s");
  });

  test("cronJobs collects (truncated) command text for DDL-collision matching", () => {
    expect(QUERIES.cronJobs).toContain("left(j.command, 200) as command");
    expect(QUERIES.cronJobs).toContain(
      "group by j.jobid, j.jobname, j.username, j.schedule, j.active, j.command",
    );
  });

  test("index evidence cap raised to substantiate large advisor lists", () => {
    expect(QUERIES.indexStats).toContain("limit 100");
  });

  test("hbaRules includes the netmask column (address is ambiguous alone)", () => {
    expect(QUERIES.hbaRules).toContain("netmask");
  });

  test("configState reads pending and instance-sized parameters, never the file location", () => {
    expect(QUERIES.configState).toContain("pending_restart");
    expect(QUERIES.configState).toContain("boot_val");
    expect(QUERIES.configState).toContain("'shared_buffers'");
    expect(QUERIES.configState).toContain("'effective_cache_size'");
    // sourcefile / sourceline are masked below pg_read_all_settings and not needed
    expect(QUERIES.configState).not.toContain("sourcefile");
  });

  test("fileSettings keeps basenames and name=setting only, and is probed with the rest", () => {
    const q = QUERIES.fileSettings;
    expect(q).toContain("regexp_replace(f.sourcefile, '^.*/', '')");
    expect(q).toContain("regexp_replace(f.error");
    expect(q).toContain("'<redacted>'");
    expect(q).toContain("f.error is not null or s.pending_restart");
    expect(q).toContain("limit 200");
    expect(QUERIES.rolePrivileges).toContain("pg_show_all_file_settings()");
  });

  test("connections split by backend_type (walsender not conflated with client)", () => {
    expect(QUERIES.connections).toContain("backend_type");
    expect(QUERIES.connections).toContain("group by state, backend_type");
  });

  test("pgSettings allowlist includes lock-forensics GUCs", () => {
    expect(QUERIES.pgSettings).toContain("log_lock_waits");
    expect(QUERIES.pgSettings).toContain("deadlock_timeout");
  });

  test("roleConfig reads pg_roles.rolconfig", () => {
    expect(QUERIES.roleConfig).toContain("rolconfig");
    expect(QUERIES.roleConfig).toContain("from pg_roles");
  });

  test("waitEventSample buckets active backends by wait_event_type", () => {
    expect(QUERIES.waitEventSample).toContain("wait_event_type");
    expect(QUERIES.waitEventSample).toContain("state = 'active'");
    expect(QUERIES.waitEventSample).toContain("pid <> pg_backend_pid()");
  });
});

describe("log-tail / relation-name query builders (sanitized inlining)", () => {
  test("logTailQuery allowlists the filename and inlines integer offsets", () => {
    const q = logTailQuery("postgresql.csv.8.gz", 10_000_000, 4_000_000);
    expect(q).toContain("pg_read_file");
    expect(q).toContain("'postgresql.csv.8.gz'");
    expect(q).toContain("6000000"); // size - chunk
    expect(q).toContain("4000000");
    // read-only
    expect(q.trim().toLowerCase().startsWith("select")).toBe(true);
  });

  test("logGrepQuery reads a window and returns only restart-relevant lines", () => {
    const q = logGrepQuery("postgresql.csv.1", 16_000_000, 16_000_000);
    expect(q.trim().toLowerCase().startsWith("select")).toBe(true);
    expect(q).toContain("'postgresql.csv.1', 16000000, 16000000");
    // filtered server-side, so only matching lines cross the wire
    expect(q).toContain("regexp_split_to_table");
    expect(q).toContain("shutdown request");
    expect(q).toContain("not properly shut down");
    expect(q).toContain("checkpoint complete");
  });

  test("the grep filter admits the crash-attribution lines and still drops ordinary ones", () => {
    // Verbatim from a postgres:17.11 container (stderr and csvlog), 2026-12-03.
    const re = new RegExp(RESTART_LINE_PATTERN);
    for (const line of [
      "2026-12-03 05:48:31.064 UTC [1] LOG:  server process (PID 203) was terminated by signal 11: Segmentation fault",
      "2026-12-03 05:48:31.064 UTC [1] DETAIL:  Failed process was running: START_REPLICATION 0/1000000 TIMELINE 1",
      "2026-12-03 05:48:57.994 UTC [1] LOG:  server process (PID 282) exited with exit code 2",
      '2026-12-03 05:50:15.765 UTC,,,1,,6b110310.1,7,,2026-12-03 05:50:08 UTC,,0,LOG,00000,"server process (PID 66) was terminated by signal 11: Segmentation fault","Failed process was running: select 1",,,,,,,,"","postmaster",,0',
    ])
      expect(re.test(line)).toBe(true);
    expect(re.test("2026-12-03 05:48:31.064 UTC [9] LOG:  connection received: host=[local]")).toBe(
      false,
    );
    // the pattern is inlined in a single-quoted SQL literal
    expect(RESTART_LINE_PATTERN).not.toContain("'");
  });

  test("logGrepQuery applies the same filename allowlist", () => {
    const q = logGrepQuery("../../etc/passwd'; drop table x; --", 0, 50);
    expect(q).not.toContain("/etc/");
    expect(q).not.toContain("'; drop");
    expect(q).not.toMatch(/passwd';/);
  });

  test("logTailQuery strips injection + path-traversal chars from the filename", () => {
    const q = logTailQuery("../../etc/passwd'; drop table x; --", 100, 50);
    // No slash (no directory traversal), no quote (no string break-out), no
    // semicolon/space (no statement chaining). A bare '..' with no slash cannot
    // traverse, so it is harmless once slashes are gone.
    expect(q).not.toContain("/etc/");
    expect(q).not.toContain("'; drop");
    expect(q).not.toContain(";");
    // the inlined filename is a single quoted token of allowlisted chars only
    expect(q).toContain("'....etcpasswddroptablex--'");
  });

  test("relationNamesQuery only inlines integer relids", () => {
    const q = relationNamesQuery([12345, 678, Number.NaN]);
    expect(q).toContain("array[12345,678]::oid[]");
    const empty = relationNamesQuery([]);
    expect(empty).toContain("array[0]::oid[]");
  });
});

describe("anti-wraparound autovacuum detection", () => {
  test("filters pg_stat_activity to autovacuum workers doing wraparound work", () => {
    const q = QUERIES.antiWraparoundVacuums.toLowerCase();
    expect(q).toContain("pg_stat_activity");
    expect(q).toContain("autovacuum worker");
    // Measured on PostgreSQL 18.4: an anti-wraparound worker's query text ends
    // with "(to prevent wraparound)".
    expect(q).toContain("to prevent wraparound");
  });
});

describe("pgss schema resolution (self-hosted pg_stat_statements)", () => {
  test("probe reads the extension namespace", () => {
    expect(QUERIES.pgssSchema).toContain("pg_extension");
    expect(QUERIES.pgssSchema).toContain("extnamespace");
  });

  test("default schema rewrites nothing (hosted Supabase path unchanged)", () => {
    expect(withPgssSchema("extensions")).toEqual({});
    expect(withPgssSchema(undefined)).toEqual({});
  });

  test("non-default schema rewrites exactly the pgss planes, quoted", () => {
    const out = withPgssSchema("public");
    for (const k of PGSS_KEYS) {
      expect(out[k]).toBeDefined();
      expect(out[k]).toContain('"public".pg_stat_statements');
      expect(out[k]).not.toContain("extensions.pg_stat_statements");
    }
    // statsResetAge reads the _info view - the prefix replace must carry it
    expect(out.statsResetAge).toContain('"public".pg_stat_statements_info');
    // non-pgss planes are untouched
    expect("dbSize" in out).toBe(false);
    expect("locks" in out).toBe(false);
  });

  test("a mixed-case schema is inlined as a quoted identifier (no case-folding)", () => {
    const out = withPgssSchema("Stats");
    for (const k of PGSS_KEYS) {
      expect(out[k]).toContain('"Stats".pg_stat_statements');
      expect(out[k]).not.toMatch(/(^|[^"])Stats\.pg_stat_statements/);
    }
  });

  test("rejects a non-identifier schema (inlined, no bind params)", () => {
    expect(withPgssSchema('public"; drop table x; --')).toEqual({});
    expect(withPgssSchema("")).toEqual({});
  });
});

test("unindexedVectors attributes expression ANN indexes via pg_depend (indkey 0)", () => {
  expect(QUERIES.unindexedVectors).toContain("pg_depend");
  expect(QUERIES.unindexedVectors).toContain("refobjsubid = a.attnum");
});

test("fkUnindexed slices the ZERO-based indkey array ([0:N-1], wiki form)", () => {
  expect(QUERIES.fkUnindexed).toContain("[0:cardinality(con.conkey)-1]");
  expect(QUERIES.fkUnindexed).not.toContain("[1:cardinality(con.conkey)]");
  // partial/expression indexes cannot serve the FK enforcement scan
  expect(QUERIES.fkUnindexed).toContain("indpred is null");
  expect(QUERIES.fkUnindexed).toContain("indexprs is null");
});

describe("top statement views carry the executing service", () => {
  test("topStatements, topByCalls, queryIoStats and topByWal tag supabase_auth_admin rows as Auth", () => {
    for (const k of ["topStatements", "topByCalls", "queryIoStats", "topByWal"] as const) {
      expect(QUERIES[k]).toMatch(/supabase_auth_admin/);
      expect(QUERIES[k]).toMatch(/as service/);
    }
  });

  test("the platform roles map to Auth, Storage, Realtime and Data API; any other role is its own name", () => {
    for (const k of ["topStatements", "topByCalls", "queryIoStats", "topByWal"] as const) {
      const q = QUERIES[k];
      expect(q).toContain("when 'supabase_auth_admin' then 'Auth'");
      expect(q).toContain("when 'supabase_storage_admin' then 'Storage'");
      expect(q).toContain("when 'supabase_realtime_admin' then 'Realtime'");
      for (const r of ["authenticator", "anon", "authenticated", "service_role"]) {
        expect(q).toContain(`when '${r}' then 'Data API'`);
      }
      expect(q).toContain("else r.rolname end from pg_roles r where r.oid = userid");
    }
  });

  test("supabase_admin is not labelled Realtime (it is shared with platform automation)", () => {
    expect(QUERIES.topStatements).not.toContain("when 'supabase_admin'");
  });
});

describe("role signal planes", () => {
  test("privilegedRoles lists only login roles with a bypass attribute, minus the managed list", () => {
    const q = QUERIES.privilegedRoles;
    expect(q).toContain("r.rolcanlogin");
    expect(q).toContain("r.rolsuper or r.rolbypassrls or r.rolreplication");
    expect(q).toContain("'supabase_realtime_admin'");
    expect(q).toContain("like 'pg\\_%'");
    expect(q).toContain("like 'support\\_ro\\_%'");
    // the role's own timeout, all-databases row or this database's, the latter first
    expect(q).toContain("pg_db_role_setting");
    expect(q).toContain(
      "s.setdatabase in (0, (select oid from pg_database where datname = current_database()))",
    );
    expect(q).toContain("order by s.setdatabase desc");
    expect(q).toContain("statement\\_timeout=%");
  });

  test("extensionAnonTables joins pg_roles by name (no error without anon) and keys on deptype e", () => {
    const q = QUERIES.extensionAnonTables;
    expect(q).toContain("join pg_roles r on r.rolname = 'anon'");
    expect(q).toContain("d.deptype = 'e'");
    expect(q).toContain("not c.relrowsecurity");
    expect(q).toContain("'INSERT, UPDATE, DELETE, TRUNCATE'");
    expect(q).toContain("aclexplode(c.relacl)");
    expect(q).toContain("a.grantee in (0, r.oid)");
  });

  test("extensionAnonTables carries the pg_graphql reach conditions (work-pg-analyser#63)", () => {
    const q = QUERIES.extensionAnonTables;
    // pg_graphql 1.6.2 load_sql_context.sql: schemas_with_privilege is
    // has_schema_privilege(current_user, ns, 'USAGE'); the REST path needs it too
    expect(q).toContain("has_schema_privilege(r.oid, n.oid, 'USAGE') as anon_usage");
    expect(q).toContain("from pg_extension g where g.extname = 'pg_graphql'");
    expect(q).toContain("as graphql_installed");
    // the table list: relkind r (a partitioned parent, p, is not in it), a valid
    // GraphQL name, a primary key (or the primary_key_columns directive) and a
    // column the role can SELECT
    expect(q).toContain("as graphql_shape");
    expect(q).toContain("c.relkind = 'r'");
    expect(q).toContain("i.indisprimary");
    expect(q).toContain("primary_key_columns");
    expect(q).toContain("has_column_privilege(r.oid, c.oid, a.attnum, 'SELECT')");
    // the rows are still filtered to a write privilege and RLS off, in every
    // schema: the exposed list and the search path are applied in JS
    expect(q).toContain("not c.relrowsecurity");
    expect(q).not.toContain("search_path");
  });

  test("cronJobs carries jobid and username", () => {
    expect(QUERIES.cronJobs).toContain("j.jobid,");
    expect(QUERIES.cronJobs).toContain("j.username,");
    expect(QUERIES.cronJobs).toContain("group by j.jobid, j.jobname, j.username,");
  });
});
