# pg-analyser heuristics catalog

Evergreen performance/cost heuristics pg-analyser evaluates against a Supabase
project, grounded in Supabase maintainer guidance, the Postgres docs, and
production war stories. This is the source-of-truth reference; `src/heuristics.ts`
encodes the thresholds as typed data and `src/findings.ts` evaluates them.

## Why this exists

The example competitor/reference reports read as polished narratives because
each finding carries a threshold, an explanation, and a concrete fix. pg-analyser
already DETECTS most of these signals; this catalog makes the detection
- **grounded**: every threshold cites a maintainer/docs source, not a guess.
- **evergreen**: thresholds are stable Postgres/Supabase facts, dated so we know
  their vintage.
- **narratable**: each heuristic ships `whyItMatters` + `remediation` +
  `howToVerify` + `docUrl` (the evidence line is built at each push in
  findings.ts) so both the deterministic report and the LLM `narrate` pass are accurate.

## Provenance & the sync model

pg-analyser gets a large amount of upstream sync for FREE: the advisor lints
(`/advisors/{performance,security}`) are fetched LIVE via the Management API on
every run - those are Supabase's own evergreen heuristics, always current.

The heuristics in THIS file are the *supplement* - the compute/disk/memory/
realtime/auth planes the advisors do not cover. Those can go stale, so:

1. **Provenance is always shown** (no network): each heuristic carries a
   `reviewed` date; the report footer states the vintage + notes advisor lints
   are live.
2. **CI drift check** (`scripts/check-inspect-drift.ts` family) fingerprints the
   upstream sources and warns when they move.
3. **Report-time sync check** (`src/sync.ts`, on by default; `--no-sync-check`
   to skip) soft-fails offline: it hashes the vendored advisor lint SQL
   (`src/splinter.sql`) against upstream `supabase/splinter` and reports the
   catalog vintage + age. It annotates staleness when it can reach upstream, and
   silently skips (with a note) when it cannot, so collection stays reproducible.
   The result is stored on `analysis.sync` and rendered in the report footer.

Catalog reviewed: **2026-07**. Thresholds below are stable facts; the review
date tracks when we last confirmed them against upstream.

## Legend

- **Severity**: `high` (act now / availability risk), `med` (address soon /
  clear waste), `low` (hygiene / informational).
- **Status**: `HAVE` (already in findings.ts), `NEW` (add), `PARTIAL` (detected
  but under-explained / needs enrichment).

---

## 1. Query & index performance (Postgres)

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `seq_scan_heavy` | `pg_stat_user_tables` seq_scan >> idx_scan on an application-schema table (`appRows`, not `public`-only); a scan-count floor (`seqScanMinScans` = 100 in the stats window) so a table read ten times is not "heavy", and graded by rows read per scan (`seq_tup_read / seq_scan`) | seq-scan dominant, >= 100 scans; med only when a table averages >= `seqScanMedRowsPerScan` 100,000 rows/scan (or `seq_tup_read` is absent), else low; capped at low, with the low-confidence caveat, when the table-counter window is under `minStatsWindowDays` 7d | med/low | HAVE |
| `index_advisor_rec` | `index_advisor()` (hypopg) returns CREATE INDEX DDL for a top-15 statement by total time; DDL targeting a managed schema (auth/storage/realtime...) is dropped - not the user's tables to index, and those are typically sub-ms lookups hypopg can always shave; evidence quotes calls + mean ms so the reader can weigh it | any DDL on an app schema | med | HAVE (superuser + extension) |
| `index_advisor_signpost` | `index_advisor` and `hypopg` are both installed, but batch analysis over normalized `$1` statements in `pg_stat_statements` returned no DDL recommendations | installed + 0 batch recs | low | HAVE (superuser + extension) |
| `unused_index` | `pg_stat_user_indexes.idx_scan = 0`, non-constraint, application schema; SQL fallback suppressed when the advisor's `unused_index` lint already fired | idx_scan 0 | low | HAVE |
| `duplicate_index` | two indexes with identical column set on a table; SQL fallback suppressed when the advisor's `duplicate_index` lint already fired | any pair | med | HAVE |
| `top_query_db_time` | `pg_stat_statements` top by total_exec_time (share of app-query time, not all DB time); low attribution by default, med only with real per-call cost (mean >= 50 ms over >= 10 calls; a statement run fewer times is a one-off and says so) OR a >= 3x share AND >= 10 min of total exec time in the window - a 44% share of an idle database (25 s in a week, measured) is not a MED. pg_net's worker statements (`net.http_request_queue` pop, `net._http_response` reaper) are platform noise and excluded | >= 10% of DB time | low/med | HAVE |
| `functional_predicate` | WHERE wraps an indexed col in a function (e.g. `left(id::text,n)`) defeats the index -> seq scan | any on large table | med | NEW (best-effort; narrate diagnoses root cause) |
| `query_temp_spill` | a single query's `pg_stat_statements.temp_blks_written` (sorts/hashes spilling to disk); downgraded to low when matched to a `pg_cron` job whose recent 7d runs are cheap (max duration < 1/10 of lifetime mean) | >= `tempSpillBlocks` 12500 blks (~100MB); low for cheap cron jobs, else med | med/low | HAVE |
| `query_disk_reads_high` | a single query in `queryIoStats` serving a high share of its buffer reads from disk (`shared_blks_read / (hit + read)`); downgraded to low when matched to a `pg_cron` job whose recent 7d runs are cheap | `miss_pct` >= `queryDiskMissPct` 40% AND `shared_blks_read` >= `queryDiskMinBlocksRead` 100,000 blks (~800MB); low for cheap cron jobs, else med | med/low | HAVE |
| `query_high_variance` | a query's coefficient of variation (stddev/mean exec time), floored on mean | cv >= `queryCvWarn` 2 AND mean >= `queryCvMinMeanMs` 10ms | low | HAVE |
| `auth_lookup_heavy` | statements Supabase Auth ran (`service = Auth`, from the pg_stat_statements role `supabase_auth_admin`; the `service` column of the top-statement views also reads Storage, Data API for authenticator/anon/authenticated/service_role, Realtime for supabase_realtime_admin, else the role name) as a share of top-by-calls - the signature of `getUser()` on every request | >= `authLookupPctCalls` 25% | low | HAVE |
| `fk_unindexed` | a foreign key whose referencing columns are not a leading prefix of any valid index (`pg_constraint` + `pg_index`, app-scoped); suppressed when the advisor's `unindexed_foreign_keys` lint fired | any | med | HAVE |
| `invalid_index` | `pg_index.indisvalid=false` / `indisready=false` (failed CONCURRENTLY build) - planner-ignored but still write overhead | any | med | HAVE |
| `visibility_map_low` | large app table with a low all-visible page fraction (`relallvisible / relpages`) - index-only scans still hit the heap; vacuum behind | < 80% on a >10MB table | low | HAVE |
| `low_hot_update_ratio` | app-schema table (`hotUpdates`) with heavy UPDATE churn and a low HOT-update fraction (`n_tup_hot_upd / n_tup_upd`), causing index write-amplification and dead heap tuples | `n_tup_upd` >= 50,000 AND HOT ratio < 50% | low | HAVE |
| `table_write_churn` | `pg_stat_user_tables` (`tableChurn`): (n_tup_ins + n_tup_upd + n_tup_del) / n_live_tup / table-counter window days (`tableStatsResetAge` only, never the pg_stat_statements age) on an app table - rows rewritten many times over. Evidence per table: live rows, ins/upd/del, writes per row and per row per day, a delete-and-reinsert note when deletes are within 10% of inserts, a no-op-upsert note when updates are >= 50% of writes. The SQL prefilters at >= 5 cumulative writes per row whatever the window. With `pg_stat_database.stats_reset` NULL the window is unknown: lists tables at >= 35 cumulative writes per live row (5/day x 7 days), low, no rate. Not low_hot_update_ratio (mostly-HOT updates still rewrite rows). Real case (12-day window): 153 writes/row (12.7/day) on a refreshed 1.1M-row table, 90/row (7.5/day) and 72/row (6.0/day) on two updated tables | >= `churnPerRowPerDay` 5 writes per live row per day AND (>= `churnMinLiveRows` 10,000 live rows AND >= `churnMinBytes` 8 MB, or >= `churnMinTotalWrites` 1,000,000 writes); med at >= `churnMedMultiple` 4x the line unless the stats window is short | low/med | HAVE |
| `wal_heavy_statement` | one statement's share of `pg_stat_statements.wal_bytes` (write-amplification -> replication lag, backup size, pg_wal growth) | >= `walHeavyPct` 40% | low | HAVE |
| `queue_poll_pressure` | `SELECT ... FOR UPDATE [SKIP LOCKED]` / `FOR SHARE` statement (including 160-char truncated tails) dominating calls or execution time in `pg_stat_statements` | >= 20% of calls (`pct_calls`) or >= 20% of exec time (`pct`) | low | HAVE |
| `recursive_cte_heavy` | top statement in `pg_stat_statements` (`topStatements` / `queryIoStats`) using `WITH RECURSIVE` | any in top statements | low | HAVE |
| `jit_overhead` | PG15+ `pg_stat_statements` statement (`jitTopStatements`) spending a large share of total execution time in JIT compilation | `pct_jit` >= 30% AND `total_ms` >= 1000 | low | HAVE |
| `client_backend_writes_high` | PG16+ `pg_stat_io` (`ioByBackend`): client backends' share of shared-buffer relation writes (object `relation`, context `normal`) against background writer + checkpointer, with `pg_stat_bgwriter.maxwritten_clean` and the bgwriter GUCs as evidence. No upstream number: the docs say only that large numbers of client-backend writes could indicate misconfigured shared buffers or checkpointer | share >= `ioClientWriteFrac` 20% AND >= `ioClientWriteMinBlocks` 500,000 blocks written by client backends; med at >= `ioClientWriteMedFrac` 40%; capped at low on a short stats window | low/med | HAVE |
| `statements_evicted` | `pg_stat_statements_info.dealloc > 0` (statement table full and evicting entries, making query rankings a partial sample; raising `pg_stat_statements.max` requires Supabase Support on hosted projects) | `dealloc` > 0 | low | HAVE |
| `advisor_performance` | live Management API `/advisors/performance` or self-hosted `splinter.sql` performance lints grouped by lint title (enriched from `src/lints.ts` with fallback metadata); counter-derived lints (`unused_index`) are capped at low on a short stats window (< `minStatsWindowDays` 7d) | per-lint (`ERROR` -> high, `WARN` -> med, `INFO` -> low; short window -> low) | high/med/low | HAVE |

Notes:
- Duplicate indexes: each copy is maintained on every write for zero read
  benefit. Supabase advisor `duplicate_index` also flags these; the native check
  is a cheap, always-available cross-check. Drop one with
  `DROP INDEX CONCURRENTLY IF EXISTS ...` (no table lock).
- Functional-predicate is the `design_template_pages` class: `left(id::text, n)`
  in a WHERE stops the planner from using the PK index -> full scan. Fix: match
  on `id` directly, or add an expression index on `left(id::text, n)` if a prefix
  match is genuinely required. Deterministic detection is best-effort (parse
  `pg_stat_statements.query`); the LLM `narrate` pass explains the root cause.

Sources: Supabase Query Optimization docs; `supabase/cli` inspect queries.

---

## 2. RLS & security (Supabase + Postgres) - highest ROI plane

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `rls_initplan` | policy `USING/WITH CHECK` calls `auth.uid()`/`auth.jwt()`/`auth.role()` bare (the native check, `src/rls.ts`; the advisor's lint also covers `current_setting()`) (not wrapped in a subselect); suppressed when the advisor's `auth_rls_initplan` lint already fired (the "all wrapped" positive is gated on it too) | any policy | med | HAVE |
| `rls_col_unindexed` | app-schema RLS policy column with an index-servable compare shape (`policyColumnIndexable`) that does not lead any valid index (`pg_index.indisvalid`, any index method - not btree only); drops leading columns of unindexed FKs (owned by `fk_unindexed`) and skips tables with catalog `reltuples` in `0..999` (< `rlsUnindexedMinRows` 1000 rows) | unindexed policy column on table >= 1000 est rows (or unanalyzed), not an unindexed FK lead | med | HAVE |
| `multiple_permissive_policies` | 2+ permissive policies for the same role + action on a table | any table | med | HAVE (via advisor) |
| `policy_exists_rls_disabled` | policy defined but RLS not enabled on the table | any | high | HAVE (via advisor) |
| `rls_no_role_target` | app-schema RLS policy whose `pg_policies.roles` includes `public` (i.e. created with no `TO <role>` clause, so Postgres evaluates it for every role) | `roles` includes `public` (no `TO` clause) | low | HAVE |
| `rls_self_reference` | policy `USING`/`WITH CHECK` subqueries its OWN table (deparsed text, `referencesOwnTable`) in a shape that recurses: the policy is `FOR SELECT`/`FOR ALL` (either clause), OR it is write-only and some SELECT/ALL policy on the same table contains any subquery. Verified on PG 17.11 by running every shape - see AGENTS.md 2026-09-03 | recursing shape | high | HAVE |
| `rls_self_reference_latent` | write-only (INSERT/UPDATE/DELETE) self-referencing policy whose table has only subquery-free SELECT policies, or none. Does not recurse today, but: with no SELECT policy the inner lookup sees zero rows (a `NOT EXISTS` duplicate check is a silent no-op - measured), and any subquery later added to a SELECT policy breaks every write with 42P17 | non-recursing shape | low | HAVE |
| `rls_cross_table` | app-schema RLS policy with a direct table dependency in `rlsPolicyDeps` (`dep_kind = 'table'`, querying another table without a `SECURITY DEFINER` helper) | any direct table dep; med when the referenced table has RLS enabled (`dep_rls = true`), else low | med/low | HAVE |
| `rls_volatile_function` | app-schema RLS policy calling a volatile user function (`rlsPolicyDeps` `dep_kind = 'function'` and `dep_volatility = 'v'`, evaluated per row and never cached) | any volatile function in policy | med | HAVE |
| `rls_restrictive_only` | app-schema table that has `RESTRICTIVE` RLS policies (`rlsPolicies`) but zero `PERMISSIVE` policies (default-deny lockout of every non-bypass role) | `restr > 0` AND `perm = 0` | med | HAVE |
| `rls_update_no_withcheck` | app-schema `UPDATE` or `ALL` RLS policy with no explicit `WITH CHECK` expression (Postgres silently reuses `USING` as the write check) | `cmd` in (`UPDATE`, `ALL`) AND `with_check` null/empty | low | HAVE |
| `public_schema_create` | `PUBLIC` retains `CREATE` on schema `public` (`aclexplode` grantee 0) - any role can create objects there (privilege-escalation surface); modern Postgres revokes it | any | med | HAVE |
| `privileged_custom_role` | `pg_roles` (`privilegedRoles`): a `rolcanlogin` role with `rolsuper`, `rolbypassrls` or `rolreplication` whose name is not platform-managed (`src/managedroles.ts`: Supabase Studio's `SUPABASE_ROLES` + `support_ro_` prefix + `postgres` + every `pg_*`). Evidence per role: attributes, `rolconnlimit` (-1 = none; a superuser's limit is never enforced, so it is not offered as a gap), role-level `statement_timeout` from `pg_db_role_setting` (all databases or this one; absent says nothing about a database-level or postgresql.conf value; 0 = disabled). The role this run connected as is marked | any such role | high when a non-connecting role is a superuser, med otherwise, low when the only match is the connecting role | MED/HIGH | HAVE |
| `cron_job_unusual_owner` | `cron.job.username` (`cronJobs`, `jobid` + `username` columns) neither `postgres` nor a platform-managed role. Lists jobid, jobname and owner only (never the command); notes an owner that is also in `privilegedRoles`. `cron.job` is row-level secured (a role without superuser/BYPASSRLS sees only its own jobs), so the list can be partial | any such job | low | HAVE |
| `extension_table_anon_writable` | pg_depend `deptype = 'e'` table (`extensionAnonTables`), `relrowsecurity` off, where `has_table_privilege('anon', ..., INSERT/UPDATE/DELETE/TRUNCATE)`; the role is joined from `pg_roles` so a database without `anon` returns no rows. Two routes, named per table in the evidence: REST (the table's schema is in PostgREST's `db_schema`, else the default `public, graphql_public`, and anon has USAGE on it) and GraphQL (work-pg-analyser#63: pg_graphql installed in `pg_extension`, `graphql_public` exposed, anon has USAGE on the schema, the schema is on PostgREST's `db_extra_search_path` (Management API `/v1/projects/{ref}/postgrest`, else the assumed default `public, extensions`), the table has the shape pg_graphql lists (`graphql_shape`: relkind `r`, a valid GraphQL name, a primary key or a `primary_key_columns` comment directive, a column anon can SELECT), and anon holds INSERT, UPDATE or DELETE; pg_graphql builds no TRUNCATE mutation). pg_graphql's rule is read from its 1.6.2 source (`sql/load_sql_context.sql`: tables of schemas with `has_schema_privilege(current_user, ns, 'USAGE')` that are on `current_schemas(false)`, relkind r/v/m/f; `graphql.rs`: primary key and a selectable column before any field, mutations from INSERT/UPDATE/DELETE privileges) and measured on supabase/postgres 17.11.0.018 + PostgREST v14.18: with PostGIS relocated to `extensions` by the docs' route, anon keeps `arwdDxtm` on `extensions.spatial_ref_sys`, REST answers 406 PGRST106 and a GraphQL insert answers `affectedCount` 1 with `db-extra-search-path = public,extensions` but does not reach the table with `public`; `REVOKE USAGE ON SCHEMA extensions FROM anon, authenticated` (as postgres) turns the GraphQL fields into `Unknown type Mutation`; pg_net's `net` tables are unlogged with no primary key, so they are never GraphQL-reachable. The hosted default of `db_extra_search_path` (`public, extensions`) was read from three hosted projects on 2026-12-03 (the docs do not state it). Evidence: extension, owner, privileges, route, the ACL grantors of anon's/PUBLIC's write privileges (`aclexplode`; none = inherited through a membership). A REVOKE run by a role that is not the grantor is a no-op (measured on supabase/postgres 17.11: `no privileges could be revoked`; the grants came from `supabase_admin`'s default privileges on schema public) | any such table | med | HAVE |
| `rpc_raises_serialization_failure` | plpgsql functions (`rpcSerializationFns`, `src/rpcretrysql.ts`, both SQL tiers, catalog read only) in the project's Data API exposed schemas (PostgREST `db_schema`, else the default `public, graphql_public`, and the evidence says "assumed") whose source, SQL comments removed, contains a RAISE of 40001 in a form the PL/pgSQL manual lists (https://www.postgresql.org/docs/current/plpgsql-errors-and-messages.html, read 2026-12-03): `USING ERRCODE = '40001'` or `= 'serialization_failure'` (also a dollar-quoted code), `RAISE [EXCEPTION] SQLSTATE '40001'`, `RAISE [EXCEPTION] serialization_failure`; the NOTICE, WARNING, INFO, LOG and DEBUG levels do not abort and are skipped. A code held in a variable is not readable from text. Skipped: SQL-language functions (they cannot RAISE), procedures (the PostgREST functions page, read 2026-12-03: "Stored Procedures are not supported"), trigger functions (not served over /rpc), managed schemas (`appschema.ts`). EXECUTE is `has_schema_privilege(USAGE)` and `has_function_privilege(EXECUTE)` for `anon`, `authenticated`, `service_role`, joined from `pg_roles` so a missing role is false, not an error; a function none of the three can run is dropped (a custom role named in a JWT is not checked). `has_handler` = the source has an `EXCEPTION ... WHEN` block. The database's `pg_stat_database` `xact_commit` / `xact_rollback` / `stats_reset` age ride on each row. Never the function body. Mechanism (supabase-lab rpc-serialization-retry RUNLOG, local containers, PostgREST pinned by digest, n = 3 per arm): PostgREST 12.2.12, 13.0.8, 14.18 (hasql-transaction 1.0.1.4: unbounded retry of 40001, no delay) never answered a function that raises 40001 (no answer in 5 s, 9 of 9), the attempt counter was still rising 120 s after the client left, the role's 3 s `statement_timeout` did not end it, two orphaned loops held a pool of 2 and an unrelated request got `504 PGRST003` (9 of 9), 957 log bytes per attempt (ERROR, CONTEXT, STATEMENT; 2.1 to 3.1 MB/s), 1 MultiXactId per attempt when another transaction holds FOR SHARE / FOR KEY SHARE on the same rows (7,139 to 7,733 per second; none for a lone caller); 16.0 and 16.6 (hasql-transaction 1.2.1) answer HTTP 500 code `40001` once (PostgREST pull request 4222, release v16.0). `P0001` (400), `PT402`, a caught error re-raised as `PT409` (409) and `40P01` raised by a function answered once on all five versions; a genuine SERIALIZABLE / REPEATABLE READ conflict is retried on 12 to 14 and ends when the conflict clears. Custom `PTxyz` status: PostgREST errors page ("raise an exception of the `PTxyz` type", read 2026-12-03). The platform's PostgREST build is not collected and the card says so; a managed project and its gateway were not run. Container check (supabase/postgres 17.11.0.018, 28 functions and 1 procedure in `public`, `api`, `internal` and `revoked_sch`, every case called and its SQLSTATE read with `\set VERBOSITY verbose`): the ten spellings above all raised `40001` and all returned (including a multi-line body); `P0001`, `40002` behind a commented-out 40001 RAISE, `PT409`, `40P01`, a bare `RAISE;` in a handler, a NOTICE and a WARNING carrying the code, a SQL-language function, a trigger function, a procedure and a function revoked from all four roles were not returned; a block that catches the 40001 and raises `PT409` returned with `has_handler` true; after `REVOKE ... FROM PUBLIC, anon` the row read `anon_exec` f, `auth_exec` t, `service_exec` t, after `FROM PUBLIC, anon, authenticated` only `service_exec` t; a function in a schema `anon` lacks USAGE on was not returned until `GRANT USAGE`; with the three role names swapped for ones that do not exist the query returned 0 rows without an error; a role holding only `pg_monitor` and `pg_read_all_data` got the same 17 rows as `postgres`. Known false positives: a quoted `'SERIALIZATION_FAILURE'` in upper case matches (the pattern is case-insensitive) though PL/pgSQL answers `unrecognized exception condition` for it (checked), and a string literal containing "raise serialization_failure". Known false negatives: a `--` inside a string literal drops the rest of its line, a `;` inside a string literal ends the statement early, a call chain (an exposed function calling a private one that raises) and a trigger on an exposed table are not followed | any listed function that `anon` or `authenticated` can EXECUTE and whose source has no `EXCEPTION ... WHEN` block: high; med when only `service_role` can, or every such function has a handler block (a handler may catch the raise: the lab re-raised it as `PT409` and it answered once). The grade says who can call it, never that a loop was observed; `xact_rollback` against `xact_commit` is quoted as corroboration (one failed attempt is one rollback, measured: 54,403 entries, 54,403 log lines, 54,404 rollbacks) and never changes it | high/med | HAVE | Fix: raise `P0001` or a `PTxyz` code (e.g. `PT409`) for a business "try again", or catch and return a result; keep 40001 only for a genuine serialization conflict. End a running loop with `pg_terminate_backend` |
| `data_api_exposed_surface` | relations in PostgREST's exposed schemas (`/v1/projects/{ref}/postgrest` `db_schema`, else Supabase's default `public, graphql_public`) that `anon` or `authenticated` can read or write (`dataApiGrants`, `has_table_privilege` incl. PUBLIC grants), with RLS state | any such relation | low | HAVE |
| `data_api_exposed_unused` | exposed relations with no `/rest/v1/<name>` request below status 400 in `edge_logs` over `dataApiUsageDays` (7) one-day logs queries; `rpc/` and the root are ignored; GraphQL and direct connections are not counted | any | low | HAVE |
| `data_api_name_probes` | names under `/rest/v1/` that only ever got 4xx: existing relations answering 401/403 (the code leaks existence) and missing names answering 404; a 401 on an unknown name is a failed key, not counted | >= `dataApiProbeMinNames` (10) names | low | HAVE |
| `managed_schema_no_pk` | ordinary table in `auth` or `storage` (`managedNoPk`) missing a primary key (managed tables always ship with a PK, so constraints/indexes were dropped) | any table in `auth`/`storage` without PK | high | HAVE |
| `advisor_security` | live Management API `/advisors/security` or self-hosted `splinter.sql` security lints grouped by lint title; trigger functions (`secdefTriggerFns`) are excluded from the `anon`/`authenticated` `SECURITY DEFINER` executable lints (triggers cannot be called over RPC) | per-lint (`ERROR` -> high, `WARN` -> med, `INFO` -> low) | high/med/low | HAVE |

Concrete numbers (Supabase RLS docs, official 100K-row test table):
- **Wrap `auth.uid()` in `(select auth.uid())`**: promotes the call to an
  InitPlan (once per query, cached) instead of once per row. Official test:
  `auth.uid() = user_id` 179ms -> `(select auth.uid()) = user_id` **9ms**.
  Supabase calls this "the single highest-impact change you can make to most
  policies." Advisor lint: `auth_rls_initplan`.
- **Index the policy column**: `(select auth.uid()) = user_id` only stays fast
  if `user_id` is indexed. Official test: 171ms -> **<0.1ms** with the index
  (>100x). Community benchmarks: unindexed RLS is 20-40x slower at 100K rows.
- **Multiple permissive policies compound**: Postgres runs EACH permissive
  policy for the same role+action on every row and ORs them. Consolidate into
  one policy combining conditions with OR.
- **Policy joins**: rewrite `auth.uid() in (select user_id from tm where
  tm.team_id = t.team_id)` (join per row) as `team_id in (select team_id from tm
  where user_id = (select auth.uid()))` (set lookup). Measured 380ms -> 22ms on
  a 200K-row table.
- **SECURITY DEFINER helper** breaks the RLS cascade/recursion when a policy
  reads another RLS-protected table. Keep it `LANGUAGE sql STABLE`, in a private
  schema, `SET search_path = ''`, `REVOKE EXECUTE` from anon/authenticated.
- **Add `TO authenticated`** so the `anon` role is excluded cheaply without
  running the rest of the policy.

Sources: Supabase RLS Performance & Best Practices docs; agent-skills
`security-rls-performance.md`; GaryAustin1/RLS-Performance benchmarks.

---

## Report display gating (presentation-only)

Point-in-time snapshot sections carry no signal at rest, so the report gates
them on data / thresholds rather than always rendering an empty or noise table
(the full corpus is always in `analysis.json` regardless):

- **Role connection usage** - always shown when collected (the per-role
  breakdown answers where connections go even when no role is near its
  limit); `role_conn_high` fires at 80%.
- **Transaction-ID wraparound** - shown when a table or the database reaches
  `freezeBlockedAge` (200M XID age) or a table's `pct_wraparound` reaches
  `txidWarnPct` (20%).
- **Exclusive locks** - the query filters `locktype = 'relation'` + strong modes
  (AccessExclusive/Exclusive/ShareRowExclusive). The old `mode='ExclusiveLock'`-
  only form also matched the `virtualxid`/`transactionid` lock every backend
  (incl. pg-analyser's own diagnostic connections) holds, so it was never empty and
  showed the tool auditing itself. Section shown only when a real relation lock
  exists at collection.
- **Blocking chains / long-running queries / replication slots** - shown only
  when non-empty at collection.
- **API request volume** - rolled up to per-service totals + the peak bucket
  (the raw per-interval series is too granular).
- **Infra metrics** - a scrape-status line + link to the metrics guide, not the
  raw point-in-time table (a single scrape is not a trend).

All of the above are overridable by the review overlay (`overlay.ts`); the gates
only decide the default.

## 3. Connections & pooler (Supavisor / pgbouncer)

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `direct_conn_high` | direct connections / `max_connections` | >= 70% | med | HAVE |
| `role_conn_high` | a role's connections / its `conn_limit` | >= 80% | med | HAVE |
| `pooler_clients_waiting` | `pgbouncer_pools_client_waiting_connections` per pool, with `client_maxwait_seconds` and `server_login_connections` (src/poolerwait.ts) | > 0 | med when ANY waiting pool has a maxwait >= 1 s or no maxwait sample (graded per pool); low only when every waiting pool has a maxwait under 1 s (a server connection being opened) | HAVE |
| `connections_ceiling` | peak `pg_stat_database_num_backends` (trend) vs `max_connections` (pg_settings) | peak >= 80% of max | high | HAVE (trend) |
| `idle_in_txn_open` | a backend in `idle in transaction` at collection time (`pg_stat_activity` max state age) - pins locks + xmin horizon | >= `idleInTxnAgeS` 300s | med | HAVE |
| `blocking_locks` | point-in-time `pg_locks` blocking chain (`not bl.granted` on `transactionid`) at collection time | any blocking chain | high | HAVE |
| `long_running` | point-in-time non-idle `client backend` query (active or idle in transaction) in `pg_stat_activity` (`longRunning`) running > 5 minutes at collection time | age > 5 min | med | HAVE |
| `notify_queue_filling` | `pg_notification_queue_usage()` (`notifyQueue`): the fraction of the LISTEN/NOTIFY queue held by notifications not yet processed by every listening session. NOTIFY docs: transactions calling NOTIFY fail at commit when the queue is full (8 GB in a standard installation), no cleanup can take place while a session that ran LISTEN sits in a transaction, and from half full the log carries warnings that point at that session. Reproduced on PG 17 (`max_notify_queue_pages` 64 to reach the thresholds quickly): a session that ran only `LISTEN` + `BEGIN` shows in pg_stat_activity as `idle in transaction` with NULL `backend_xmin` and `backend_xid` (so `xminHolders` cannot see it); 8 x 7,000-byte NOTIFYs moved usage to 0.125; the log read `WARNING: NOTIFY queue is 50% full / DETAIL: The server process with PID <pid> is among those with the oldest transactions. / HINT: The NOTIFY queue cannot be emptied until that process ends its current transaction.`; usage returned to 0 as soon as the listener committed. Which session listens is not visible over SQL (`pg_listening_channels()` is per session), so the evidence offers the oldest open transaction (`xact_start`) as a candidate and counts sessions hidden from the role (rows with `<insufficient privilege>`) | `pg_notification_queue_usage()` >= `notifyQueueMedFrac` 0.5 (med), >= `notifyQueueHighFrac` 0.9 (high) | med/high | HAVE |
| `txn_pooler_prepared_stmts` | txn-mode pool (port 6543) + prepared statements | pool_mode=transaction | low | NEW (informational) |

Notes:
- Transaction mode (6543) does NOT support prepared statements; session mode
  (5432) does. Symptom: `prepared statement "..." does not exist` / `already
  exists`. Fix: `pgbouncer=true` (Prisma) / `prepare:false` / statement cache 0
  (asyncpg/SQLAlchemy). "Max client connections reached" = exceeded the pool
  limit for the compute add-on.
- Serverless: transaction mode + `connection_limit=1`, scale cautiously.

Sources: Supabase Supavisor docs; Prisma troubleshooting docs; supavisor FAQ;
supabase/supabase#39227, supavisor#595 (connection leak).

---

## 4. Vacuum, bloat & transaction-ID wraparound (Postgres)

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `autovacuum_overdue` | dead tuples past the per-table autovacuum trigger, app schemas only, with a dead-row floor (`autovacuumOverdueMinDeadRows` = 1000) - a managed 200-row table a few dozen rows past its trigger between naptime ticks is autovacuum working, not falling behind; capped at low on a short stats window (< `minStatsWindowDays` 7d) | overdue AND >= 1000 dead; low on a short stats window (< 7d), else med | med/low | HAVE |
| `autovacuum_disabled_table` | `pg_class.reloptions` (`autovacuumDisabled`): an app-schema table or materialized view with `autovacuum_enabled=false`, or whose TOAST relation has `toast.autovacuum_enabled=false` (each relation has its own switch, `relfrozenxid` and `autovacuum_freeze_max_age`, a per-table reloption beating the GUC). Docs (CREATE TABLE storage parameters): "If false, this table will not be autovacuumed, except to prevent transaction ID wraparound" - so no routine dead-row cleanup and no ANALYZE on the usual thresholds, and the anti-wraparound run starts only past `autovacuum_freeze_max_age`. Reproduced on PG 17 (naptime 3 s, 15,000 dead rows): the disabled table kept `autovacuum_count` 0 and `autoanalyze_count` 0 across three naptimes while an enabled twin was vacuumed and analyzed; after 150,000 transactions pushed `age(relfrozenxid)` past its own `autovacuum_freeze_max_age` (100,000) it was autovacuumed anyway (count 0 -> 5, dead rows 15,000 -> 0, one autoanalyze). Whether the switch is deliberate (a staging table vacuumed on a schedule) is not visible: an active pg_cron job whose command names VACUUM and the table caps the dead-row reason at low, and the evidence says so. The same data feeds `autovacuum_overdue`: tables of its overdue set that have autovacuum off are named as the cause, and when every counted table is one the title says so instead of "vacuum not keeping up" | total size (table + TOAST + indexes) >= `autovacuumDisabledMinBytes` 100 MB; med when the table's own dead rows are past its autovacuum trigger AND >= `autovacuumOverdueMinDeadRows` 1000 (unless a scheduled VACUUM names it), or `age(relfrozenxid)` of a relation with autovacuum off is past `autovacuumDisabledFreezeFrac` 50% of its `autovacuum_freeze_max_age`; else low | low/med | HAVE |
| `dead_tuple_ratio` | `n_dead_tup` vs `n_live_tup` | dead >= ~2x live -> AV not keeping up (`deadTupleLiveMultiple` is defined but unused) | med | NEW |
| `table_bloat` | reclaimable waste bytes (measured via `pgstattuple_approx` on heap + TOAST when installed on superuser tier; the `pg_stats` estimate when there is no measurement OR the worst measured table is under `bloatMinBytes`, skipping tables that were measured) | >= `bloatMinBytes` 50MB; med at >= `bloatMedBytes` 500MB AND (for the `pg_stats` estimate) `bloat_x` >= `bloatMedRatio` 1.5 | low/med | HAVE | Evidence adds `n_dead_tup` and the dropped-column count (`pg_attribute.attisdropped`) of the table: with ~0 dead tuples VACUUM cannot return the space, only a rewrite (pg_repack / VACUUM FULL, or on server_version >= 19 the built-in REPACK (CONCURRENTLY)) does, and DROP COLUMN leaves the column's bytes in every old row until then. Rewrite headroom (work-pg-analyser#57, `rewriteHeadroom` in src/sizegap.ts): when the data volume's free bytes are known (Management API `fs_avail_bytes`, else the latest `Disk size (bytes)` and `Disk used (%)` trend samples) and the table's `pg_total_relation_size` is (`total_relation_bytes` on both bloat queries, else biggestTables), the evidence compares them. A rewrite (VACUUM FULL, CLUSTER, REPACK, pg_repack) copies the table and every index before releasing the old files (PostgreSQL docs, routine vacuuming 24.1.2 and REPACK: "free disk space at least equal to the sum of the table size and the index sizes"; pg_repack documents about twice that). Free bytes under that sum: the title reads "free disk space first, then <tool>" and the fix leads with freeing space; the evidence says "would not fit even after compaction" only when free bytes are also under table + indexes minus the reclaimable figure, else "may not fit". No free-space figure or no table size: the card is unchanged |
| `txid_wraparound` | `age(relfrozenxid)` toward the 2B ceiling | age >= `freezeBlockedAge` 200M (high at or under the wrap-warn distance, `freezeWarnRemaining` 40M on PG14-18 and `freezeWarnRemainingPg19` 100M on PG19 via `wrapWarnRemaining()`, or with a horizon holder); `txidWarnPct` 20% / `txidHighPct` 40% only for old snapshots without a remaining column | med/high | HAVE |
| `wraparound_projected` | `Transaction-ID age (max)` trend series (`sufficient()`-gated) rising toward `XID_CEILING` (`2^31 - 1,000,000`) | projected to ceiling within <= `2 * freezeProjectionDays` 180d (high <= `freezeProjectionDays` 90d, else med) | high/med | HAVE (trend) |
| `wraparound_log_warning` | server-log freeze warnings (`freezeLog`, superuser `pg_read_file`; stderr and csvlog). Two kinds: the wrap warning (`must be vacuumed within N transactions` / `before N more MultiXactIds are used`, varsup.c / multixact.c, inside 40M of the wrap limit on PG14-18, 100M on PG19) and the VACUUM cutoff warning (`cutoff for removing and freezing tuples is far in the past` / `cutoff for freezing multixacts is far in the past` on PG16+, `oldest xmin` / `oldest multixact is far in the past` on PG15 and earlier; vacuum.c, horizon older than `autovacuum_freeze_max_age`) | wrap warning: any (high). Cutoff warning alone: high only when the measured remaining of the same kind (xid for xmin, multixact for multixact) is at or under the wrap-warn distance (`wrapWarnRemaining()`: 40M on PG14-18, 100M on PG19; 40M when the version is unknown), else med (med also when the age was not measured); the title states the signal and the evidence names the holders SQL found | high/med | HAVE |
| `xmin_horizon_blocked` | a long-running / idle-in-txn session, slot or standby (not a prepared xact: that is `prepared_xact_old`) pins the xmin horizon, blocking vacuum | any non-prepared holder >= `xminHolderAge` 50M XIDs (high when `maxAge` >= `freezeBlockedAge` 200M, else med) | high/med | HAVE |
| `prepared_xact_old` | orphaned prepared 2PC transaction in `pg_prepared_xacts` (`preparedXacts`) holding an XID age and pinning the xmin horizon | `xid_age` > 0 (high >= `xminHolderAge` 50M XIDs, else med) | high/med | HAVE |
| `freeze_blocked_no_holder` | transaction-ID age >= `freezeBlockedAge` (200M) with no explaining holder >= `xminHolderAge` (50M) across `replicationSlots`, `preparedXacts`, `xminHolders`, or `replicationXmin` (and none of those planes errored) | `maxAge` >= 200M AND 0 holders | high | HAVE |
| `multixact_wraparound` | `mxid_age(relminmxid)` toward multixact's OWN 2B ceiling (heavy row locking; separate from txid) | mxid age >= `freezeBlockedAge` 200M (high at or under the wrap-warn distance: 40M remaining on PG14-18, 100M on PG19); 20% / 40% only for old snapshots | med/high | HAVE |
| `multixact_slru_misses` | `pg_stat_slru` (`slru`; rows `MultiXactMember` / `MultiXactOffset` on PG15-16, `multixact_member` / `multixact_offset` on PG17+): miss ratio `blks_read / (blks_read + blks_hit)` and `blks_read` per day over that row's own `stats_reset` (`slruWindowDays`), on either MultiXact cache. Signal only: the counters cannot tell MultiXacts created faster than the cache pages roll over from old MultiXacts that rows still reference, so the evidence adds two figures that point at one or the other: MultiXact creation derived from zeroed offset pages x 2,048 (BLCKSZ / sizeof(MultiXactOffset), `multixact.c`; measured 2% under the true count on PG17.11) and the oldest `relminmxid` age from `multixactWraparound`. Cache sizes quoted from `pg_settings` on PG17+ (`multixact_member_buffers` 32, `multixact_offset_buffers` 16 by default, server start only); PG16 and earlier are fixed at 16 member / 8 offset pages. Discriminator (signal-only): `fkParentUpdates` (FK parent tables with `n_tup_upd` totals, one query) lists, as "Candidates, not a diagnosis", up to 5 app FK parents at >= `slruFkParentMinUpdatesPerDay` 1,000 UPDATEs a day over the table-counter window (`tableStatsResetAge`; cumulative only when that is NULL); it never changes the severity and cannot say the UPDATEs hit the rows the keys lock. The cause named on the card is the lab-measured one (local Docker, PG15 and PG17, 64 clients): a row that many transactions share-lock (FK child insert = `FOR KEY SHARE` on the parent row, `ri_triggers.c`) that is also UPDATEd. MultiXact creation alone was cheap (140k to 320k a minute, no member reads); with the parent-row UPDATE batch p50 was 2.6 to 4x the no-lock control, ~93% of active backends on `LWLock:BufferContent`, SLRU waits 1% to 24%, a cliff between 32 and 64 clients. Savepoints give one MultiXact per locking transaction either way (subtransaction-cache hits only) and are not named as a source. Remediation: update a side table, spread over more parent rows or drop the FK (each roughly halved batch time; one UPDATE in 100 transactions was still enough), keep `FOR SHARE` off rows that are also updated, freeze old MultiXacts, and treat raising `multixact_member_buffers` / `multixact_offset_buffers` (PG17+, server start) as partial (16x removed member reads in 15 of 15 runs, 15 to 20% of the median latency back); on a managed platform ask the provider (not asserted unavailable) | both on either cache: ratio >= `slruMissMedPct` 10% AND >= `slruReadsMedPerDay` 1,000,000 reads/day -> med; >= `slruMissLowPct` 5% AND >= `slruReadsLowPerDay` 100,000/day -> low. Needs >= `slruMinReads` 10,000 reads and a `stats_reset`; a window under `minStatsWindowDays` 7 caps at low. The lines are ours (Postgres documents none) and not calibrated against a healthy fleet | low/med | HAVE |
| `sequence_exhaustion` | app-schema sequence in `pg_sequences` (`sequenceExhaustion`) approaching its `max_value` ceiling | >= 70% of `max_value` (high >= `sequenceExhaustionHighPct` 90%, else med) | high/med | HAVE |
| `never_autovacuumed` | app table (>= 10k rows) with `last_autovacuum` AND `last_vacuum` both null - no visibility map / stale planner stats. "Never" is bounded by the cumulative-stats window: an unclean restart / recovery / explicit reset wipes every table's timestamps, so the title says "no vacuum on record in the ~Nd stats window" when the window is known | any | low | HAVE |
| `stale_table_stats` | table >= 10 MB (`staleStatsMinBytes`) reporting `n_live_tup = 0` - or near-zero live rows (`< reltuples / 1000` when `reltuples >= 1,000,000`, `staleStatsNearZeroFrac` / `staleStatsNearZeroMinEst`) - with NO vacuum or analyze timestamp on record (`maintained` not true (a row from an older analysis.json without the column counts as unmaintained) in biggestTables). A stats reset clears the counters and all four timestamps together, and any later VACUUM/ANALYZE re-counts live rows (measured PG 17.11), so this is the reset signature; an emptied-and-vacuumed table keeps its timestamps and is NOT flagged. Evidence carries dead rows, `pg_class.reltuples` and the stats-window age - reltuples alone is not decisive (a page-skipping vacuum leaves it as an extrapolation). Under a table-counter window shorter than `minStatsWindowDays` 7d the evidence adds the low-confidence caveat; severity stays low (it is always low, and the finding reports the reset itself, so a short window must not hide it) | 0 live (or < reltuples/1000 when reltuples >= 1M), unmaintained, >= 10 MB | low | HAVE |

Concrete facts:
- **Cumulative statistics have a window.** Postgres resets every `pg_stat_*`
  counter - and every `last_vacuum`/`last_analyze` timestamp - when it starts
  from an unclean shutdown, a crash, a base backup or point-in-time recovery
  (docs: monitoring-stats, "Statistics Collection Configuration"); pg_upgrade
  before v18 does not carry them either. `src/statswindow.ts` dates each counter
  family separately (work-pg-analyser#47): table counters by
  pg_stat_database.stats_reset (else the pg_stat_statements age, marked
  inexact), statement findings by pg_stat_statements_info, pg_stat_io findings
  by pg_stat_bgwriter.stats_reset; every counter-derived finding is relative to
  its own window, and `never`/`0 live rows` claims must be read as
  "since then". Measured 2026-09-03 on a hosted project: a 10-day window made
  20+ busy tables read as "never vacuumed".
- Supabase's own heuristic: if live vs dead differ by **more than 2x**, autovacuum
  likely did not start or did not complete. Default `autovacuum_vacuum_scale_
  factor` is 20% - too high for big tables; lower per-table to 0.05.
- XIDs are 32-bit (~4.2B space, ~2.1B usable). Near **2B unfrozen**, Postgres
  HALTS new writes to prevent corruption. The anti-wraparound autovacuum canNOT
  be terminated (`must be a superuser to terminate superuser process`) and drives
  CPU + disk I/O to ~100% until done.
- The most common reason autovacuum can't succeed: a long-running or idle-in-
  transaction session pins `oldest xmin`, so dead tuples can't be removed and
  bloat + XID age climb together. Watch `pg_stat_activity` for old
  `xact_start` / `idle in transaction`. pg-analyser already flags
  `idle_in_transaction_session_timeout = 0` and long-running queries; the NEW
  check correlates "old txn present AND dead tuples rising" into one finding.
- Bloat reclaim: `pg_repack` rebuilds online (brief final lock); `VACUUM FULL`
  needs an exclusive lock the whole time. War story: at high XID age the anti-
  wraparound AV blocks pg_repack's final ACCESS EXCLUSIVE swap - be ready to
  kill AV during the swap.

Sources: Supabase Postgres Bloat blog; Supabase high-CPU-autovacuum
troubleshooting; PG docs (routine vacuuming); trigger.dev xmin-horizon
war story; dev.to 2B-XID war story; AWS XID-wraparound blog.

---

## 5. Compute (CPU & memory)

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `cpu_saturated` | sustained CPU-util fraction (trend; `sufficient()`-gated: >=12 pts over >=3d) | >=50% of window at >=80% util | high | HAVE (trend) |
| `cpu_oversized` | low CPU-util p95 over the window since the last compute change (`lastComputeChange`, inferred from `max_connections` steps in `DB connections` / `Connection ceiling (%)`) with memory headroom to step down (downsize candidate) | CPU p95 <= `cpuOversizePct` 20% over >= `cpuOversizeMinDays` 14d since last compute change, AND memory p95 <= `cpuOversizeMaxMemP95Pct` 40% (when memory series is present) | low | HAVE (trend) |
| `mem_saturated` | sustained memory-used% fraction (trend) | >=30% of window at >=85% | med | HAVE (trend) |
| `load_high` | `node_load1/5/15` vs vCPU count | load1 > vCPUs | med | NEW |
| `mem_pressure` | `node_memory_MemAvailable_bytes / MemTotal` | avail < ~10% | med | NEW |
| `mem_pressure_paging` | `node_vmstat_pgmajfault` / `pswpin` rate (needs >=2 snapshots / a Prometheus), graded by the FRACTION of samples at/above the rate thresholds - not the window mean, which a few 500/s spikes lift past 20/s while the median is 0.4 (measured). Title quotes fraction, median and peak per signal | >= 25% of the window above 20 faults/s or 2 swap-in pages/s = sustained (med); >= 5% = episodic (low) | med/low | HAVE (trend) |
| `psi_saturation` | sustained `node_pressure_{cpu,memory,io}_waiting_seconds_total` rate as a stall % (needs >=2 snapshots / a Prometheus) | sustained stall >= 20% on any resource | med | HAVE (trend) |
| `oom_kill` | `node_vmstat_oom_kill` rate | any nonzero over the window | high | HAVE (trend) |
| `scrape_down` | Prometheus target `up` gauge below `scrapeUpExpected` (alert-only: evaluated in `src/alerts.ts`, not emitted by `findings.ts`) | `up` < `scrapeUpExpected` 1 | high | HAVE (alert-only, `src/alerts.ts`) |

Notes:
- **No swap-OCCUPANCY finding (deliberate).** Swap is tiny (~1GB) and the kernel
  parks cold anon pages there, so a full-but-idle swap is normal/healthy. The
  real memory-pressure signal is the RATE - a sustained swap-IN or major-fault
  rate means the working set is spilling out of RAM to disk. That is
  `mem_pressure_paging`, and it needs time series - both a MemAvailable snapshot
  and the coarse project status can read healthy while a small instance pages
  its working set to disk.
- Compute sizes Nano..2XL can BURST CPU; Large and above have predictable (no
  burst) performance. High mem -> swapping -> disk I/O (each project has 1GB
  swap). Cache-as-memory is healthy; swap is not.
- Memory config sanity (see section 7) often explains mem pressure before a
  compute upgrade is warranted - assess software-constrained vs hardware-
  constrained first.

Sources: Supabase Compute & Disk docs; Supabase High Disk I/O docs.

---

## 6. Storage & disk I/O

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `disk_full` | used / (used+avail) | >= 80% | med | HAVE |
| `disk_oversized` | provisioned volume far above the true footprint (used minus reclaimable = bloat + unused indexes + slot-pinned WAL) - a downsize candidate, the disk analogue of `cpu_oversized`; enriched with the grow-only autoscale policy + the org `disk_modifications` entitlement | used <= 40% AND >= 20GB unused | low | HAVE |
| `db_size_unaccounted` | `pg_database_size(current_database())` minus the sum of `pg_relation_size` over all four forks (main, fsm, vm, init) of every relation that has storage (`sizeGap`, both SQL tiers): relkind r, i, S, t, m (views, composite types, foreign tables and partitioned tables/indexes have none: `pg_relation_filenode()` is NULL, checked on PG 17.11), shared catalogs excluded (their files are in global/, not in pg_database_size), TOAST and its index counted as their own relations (summing `pg_total_relation_size` per table would count them twice), temp relations included (their `t<backend>_<filenode>` files are in the directory). Healthy gap: `pg_internal.init` + `PG_VERSION` + `pg_filenode.map`, 161,459 bytes on a fresh PG 17.11 database and the same with 120,415 pg_class rows (the init file caches the system catalogs only). Superuser tier with `pg_ls_dir` + `pg_stat_file` (`rolePrivileges.ls_dir` probe; the `postgres` role on hosted Supabase is denied them and gets one `sqlPrivileges` note): `orphanFiles` lists `base/<db oid>`, maps each numeric filenode (segment `.N` and `_fsm`/`_vm`/`_init` stripped) with `pg_filenode_relation(0, filenode)` and counts files with data that map to no relation (candidates: the uncommitted new file of a VACUUM FULL / CLUSTER / REINDEX / CREATE INDEX also matches none, reproduced with a table created inside a transaction that had not committed: its 14 MB file was in the gap while the transaction was open; `rewrites_running` counts `pg_stat_progress_cluster` + `pg_stat_progress_create_index` rows), separately counts files whose names are not relation files (an extension's own files, e.g. PGroonga's `pgrn*`), and counts temp files. Empty files are skipped: a dropped relation's first segment stays at zero length until the next checkpoint (md.c `mdunlink`; reproduced on PG 17.11, gone after CHECKPOINT). Default tablespace only: `other_tablespace_relations` says how many relations were not covered. Evidence names which of these apply: pgroonga in the extensions inventory, the scan's counts and largest files with their modification times, a `startup = recovery` restart in `restartLog` (or "none in the scanned span", or "not collected"), and says so when the scan could not run; it asserts no cause. Reproduced on PG 17.11: a copy of a 62 MB heap file named with an unused filenode plus a segment-named copy and two stray `pgrn*` files raised the gap from 161,459 to 134,013,139 bytes, exactly 161,459 + 129,351,680 + 4,500,000 | gap >= `sizeGapMinBytes` 1 GiB AND >= `sizeGapMinFrac` 10% of the database (low); med at >= `sizeGapMedBytes` 10 GiB or >= `sizeGapMedFrac` 30%. The floor is ~6,600x the measured healthy gap; the two med lines are chosen, not measured | low/med | HAVE | Fix: do not delete files by hand (an apparent orphan can be a rewrite in progress); cleanup is a provider/support operation, or a dump and restore / logical migration |
| `checksum_failure` | `pg_stat_database.checksum_failures` > 0 - on-disk corruption caught by the checksum layer (any mode, no extension) | any nonzero | high | HAVE |
| `index_corruption` | amcheck `bt_index_check` raised on an app B-tree index (opt-in `--amcheck`; superuser + amcheck installed) | any | high | HAVE |
| `collation_version_mismatch` | recorded vs actual collation version (PG15+; PG14 has neither `datcollversion` nor `pg_database_collation_actual_version`, verified on 14.25): `pg_database.datcollversion` vs `pg_database_collation_actual_version(oid)` per database (templates included; a NULL recorded version is "not tracked", never a mismatch - template0 records none on a Debian-based image), and `pg_collation.collversion` vs `pg_collation_actual_version(oid)` for collation objects with `collversion IS NOT NULL` (PG17 reports an actual version for the `default` pseudo-collation whose recorded one is always NULL, so a bare IS DISTINCT FROM flags it on every PG17 server). Dependents: indexes on a NAMED collation come from `pg_depend` (refclassid `pg_collation`); indexes on the DATABASE DEFAULT collation have no `pg_depend` row (verified PG17), so `collationDefaultIndexes` reads `pg_index.indcollation` for oid 100 (run only when the connected database's own version differs; partial-index predicates, CHECK constraints and partition bounds on text are not counted). Counts are for the connected database; another database is named without a count. Server log (`collationLog`, same filtered read as restarts and cancellations; texts identical in REL_15 to REL_18 `postinit.c` / `pg_locale.c`): `database "x" has a collation version mismatch`, `collation "x" has version mismatch`, the two "no actual version" lines; the database-level warning is logged for every new connection to a mismatched database (this tool's own included), so the count is connections and never raises the grade. Evidence also carries standby status, `data_checksums`, amcheck hits in the same run, and the fact that a mismatched template1 makes plain CREATE DATABASE fail (`dbcommands.c`, verified PG15 and PG17). A differing version string is not proof the order changed (glibc's version is a proxy per the ALTER COLLATION notes): the finding says "verify with amcheck", never "corrupt". Remediation order: bt_index_check on dependent B-tree indexes, `REINDEX INDEX CONCURRENTLY`, only then `ALTER DATABASE ... REFRESH COLLATION VERSION` / `ALTER COLLATION ... REFRESH VERSION` (which only rewrite the recorded version) | any recorded version that differs from the actual one; med when a text B-tree index of the connected database depends on it (default collation or a mismatched collation object), low when nothing there depends on it, only another database or template differs, or only the log shows it (`collationLogMinLines` 1) | low/med | HAVE (PG15+; log optional) |
| `heap_corruption` | amcheck `verify_heapam` returned corruption rows for a table (opt-in `--amcheck heap`) | any | high | HAVE |
| `server_log_corruption_signature` | server-log lines (`corruptionLog`, counted per UTC day, family, SQLSTATE and relation; never the STATEMENT or message text) in one of the data-corruption families: `uncommitted xmin N needs to be frozen`, `found xmin/xmax/update xid/multixact ... from before relfrozenxid/relminmxid`, `could not access status of transaction`, `invalid page in block`, `page verification failed`, `could not read block(s) ... in file`, TOAST `missing/unexpected chunk`, `index ... contains unexpected zero/corrupted page`, or any line with SQLSTATE XX001/XX002 where the log carries it (csvlog, jsonlog, `%e` in a stderr prefix). XX000 alone is not counted (it is the default code of any ERROR). Texts from the PostgreSQL source (REL_14/16/17: heapam.c, slru.c, bufmgr.c, bufpage.c, md.c, heaptoast.c, nbtpage.c), each reproduced on a postgres:17 container. The same event in several log destinations counts once; the analyser's own sessions are skipped. A clean amcheck does not clear it: verify_heapam did not report a hint-committed tuple whose xmin pg_xact records as aborted, while VACUUM (FREEZE) raised the xmin error | any line | high | HAVE (superuser log read) |
| `disk_iops_high` | derived read+write IOPS / provisioned | >= 80% | med | HAVE (trend) |
| `disk_throughput_high` | p95 of read + write MiB/s (the `Disk read (bytes/s)` + `Disk write (bytes/s)` trend series, joined on timestamp, summed over every block device) against the provisioned gp3 `throughput_mibps` of the Management API disk plane (absent for io2 and in no-PAT mode, then no finding). The compute size's own limit is NOT compared (see the notes below); the card says so. Evidence names the sum-over-devices and mean-rate-per-sample caveats, p95 above 100% (a gp3 data volume does not burst), and a volume modified inside the graded stretch | p95 >= `diskThroughputFrac` 80%, gated by `sufficient()`; judged on the last `recentSignalDays` 14d when the window is longer and that stretch has its own `sufficient()` points | med; low and dated when only earlier in the window | HAVE (trend; `src/diskthroughput.ts`) |
| `bloat_estimate_suspect` | app table whose HEAP bytes per live row (total minus indexes minus TOAST - both already reported in biggestTables) exceed 8 KB while the pg_stats bloat estimator says ~un-bloated (< 1.5x): the estimator's blind spot, nudge to pgstattuple. Row count is the larger of n_live_tup and `pg_class.reltuples` - inside a short stats window n_live_tup only counts inserts since the reset (measured: a monthly partition at 4,141 live vs 109,527 reltuples read as 59 KB/row). A heap tuple cannot span the 8 kB page and values over ~2 KB are TOASTed, so > 8 KB/row of heap is dead/free space or a stale n_live_tup, never inline data. Indexes and TOAST are excluded precisely so a 768-dim vector table (3 KB/row TOAST + an ANN index rivalling the heap) reads as explained, not suspect | >= 8 KB/row heap, est < 1.5x, >= 1000 rows, >= 50 MB heap | low | HAVE |
| `vector_index_halfvec` note | `pct_of_table` in vectorIndexes is over `pg_table_size` (heap + TOAST, no indexes); the main fork alone read a 2 GB ivfflat as "1714% of table" beside a 4.7 GB total for the same table | - | - | - |
| `disk_io_budget_depleted` | small instance bursting then throttled to baseline | sustained at baseline under load | med | NEW |
| `ebs_balance_low` | `aws_ec2_ebsiobalance_percent_minimum` / `aws_ec2_ebsbyte_balance_percent_minimum` (CloudWatch-backed source only), graded episodically on `recentSignalDays` = 14d | dip <= `ebsBalancePct` 20%; high only if low now (<= 20%) or the last dip is in the last 14d and the whole series has >= 2 episodes; one healed episode with its dip in the last 14d is med; a healed dip > 14d old is low | high/med/low | HAVE (trend) |
| `disk_expanded` | provisioned volume size stepped up in `Disk size (bytes)` (`projectDataDisk`: step >= `diskResizeStepFrac` 20% or >= `diskResizeMinAbsoluteBytes` 2 GiB); lists every expansion step with timestamps | any resize step in window | low | HAVE (trend) |
| `disk_fill_projection` | used BYTES (size in force at each point x used %, continuous across an auto-expansion while the % drops at each resize), projected from CURRENT usage at the slope of the last 14d (`diskFillRecentDays`, when that segment passes `sufficient()`; else the whole window). A whole-window line anchored on its own fitted end read ~33 days where the recent rate from actual usage read ~22 on an accelerating project. When every past expansion fired with used % in 85-95% (`diskAutoscaleTriggerBand`), the card leads with the next expansion (`~N days, at ~90%`) and the step sizes, and keeps days-to-full as the no-autoscale worst case. Evidence quotes both rates. Horizon capped to ~3x observed span | on track to full within <=120d | med when autoscale is inferred; else high (<=30d) / med | HAVE (trend) |
| `storage_concentration` | largest table (`biggestTables[0]`) accounts for a large share of total database size (`dbSizeBytes`); attributes TOAST share (when >= 50%), index share, and quotes catalog `est_rows` when `live_rows = 0` after a stats reset | `total_bytes / dbSizeBytes` >= `storageConcentrationFrac` 25% | low | HAVE |
| `index_heavy_table` | large table in `biggestTables` whose indexes make up a large fraction of its total size, capped to the top `indexHeavyMaxFindings` (3) tables by `index_bytes` | `total_bytes` >= `indexHeavyMinBytes` 1 GiB AND `index_bytes / total_bytes` >= `indexHeavyFrac` 40% | low | HAVE |
| `unlogged_table` | app-schema table with `relpersistence = 'u'` (`unloggedTables`) - not WAL-logged and truncated on crash or failover | any unlogged app table | med | HAVE |
| `toast_cache_cold` | `pg_statio_user_tables` TOAST cache-hit ratio `toast_blks_hit / (hit+read)` with meaningful read volume - an out-of-line column re-read from disk on every scan (large JSON/blob/vector de-toasting; per-relation IO the global cache-hit ratio hides) | hit <= 95% AND toast_blks_read >= 50000 (~400MB); capped at low, with the low-confidence caveat, when the table-counter window is under `minStatsWindowDays` 7d | med/low | HAVE (original; Postgres storage-toast) |
| `replication_slot_lost` | `pg_replication_slots` row with `wal_status = 'lost'` (required WAL was recycled; slot cannot resume) | `wal_status = 'lost'` | high | HAVE |
| `wal_retained_inactive_slot` | inactive replication slot retaining WAL | any | high | HAVE |
| `wal_slot_lag` | active slot retained WAL | >= 1GB | med | HAVE |
| `wal_slot_growing` | `Slot WAL retained (max, bytes)` trend series (`sufficient()`-gated) rising while point-in-time `wal_slot_lag` (< 1 GiB) has not fired | rising slope >= `slotWalGrowthMinBytesPerDay` 256 MB/day | med | HAVE (trend) |
| `wal_archival_backlog` | `pg_ls_archive_statusdir_wal_pending_count` (trend) | sustained avg >= 1 pending | high | HAVE (trend) |

Per-compute disk limits (Supabase Compute & Disk docs; gp3 default 3,000 IOPS /
125 MB/s baseline; effective = min(compute-supported, provisioned-disk)):

| compute | baseline IOPS | max IOPS | baseline MB/s | max MB/s |
|---|---|---|---|---|
| Nano | 250 | 11,800 | 5 | 261 |
| Micro | 500 | 11,800 | 11 | 261 |
| Small | 1,000 | 11,800 | 22 | 261 |
| Medium | 2,000 | 11,800 | 39 | 261 |
| Large | 3,600 | 20,000 | 79 | 594 |
| XL | 6,000 | 20,000 | 149 | 594 |
| 2XL | 12,000 | 20,000 | 297 | 594 |
| 4XL | 20,000 | 20,000 | 594 | 594 |
| 8XL | 40,000 | 40,000 | 1,188 | 1,188 |
| 12XL | 50,000 | 50,000 | 1,781 | 1,781 |
| 16XL | 80,000 | 80,000 | 2,375 | 2,375 |
| 24XL | 120,000 | 120,000 | 3,750 | 3,750 |
| 48XL | 240,000 | 240,000 | 5,000 | 5,000 |

Every number in that table is a per-size FLOOR, not a project's cap. The
docs page renders it from the Supabase repo's `packages/shared-data/
compute-disk-limits.ts`, which takes, per compute size, the minimum over every
instance configuration the size can run on (`instance-disk-limits.ts`, values
from the AWS EBS-optimized tables, "last verified 2026-10-23"; read 2026-12-03)
and says "the actual limits of a given project can be higher". Example: Large
is 79 baseline / 594 max MB/s on one configuration and 81 / 1,250 on others;
Medium's baseline throughput floor is 39 (the 43 here before 2026-12-03 was
the t-series value). The Management API does not report the instance type, and
pg-analyser does not collect the compute size (`billing/addons`
`compute_instance` variant), so `disk_throughput_high` compares only against the
provisioned value and says the compute limit was not checked. That direction is
safe: effective throughput is the lower of the compute limit and the
provisioned value (compute-and-disk docs), so the finding can only under-report.
Not implemented, needs the exact instance type or a measured plateau: a
`disk_throughput_overprovisioned` finding (provisioned throughput above what the
instance can push). The floor alone cannot say the excess is unusable.

Notes:
- Disk IO Budget: Nano..Medium burst above baseline for a while, then throttle
  to baseline once the budget is spent -> response times up, CPU up (IO wait),
  autovacuum/backups disrupted, instance may become unresponsive. Larger compute
  (4XL+) has consistent disk performance.
- Cloud limits disk modifications to ~4 in a rolling 24h window.

Sources: Supabase Compute & Disk docs; Manage Disk IOPS / Throughput usage docs;
High Disk I/O troubleshooting.

---

## 7. Postgres config & memory tuning

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `cache_hit_low` | `blks_hit / (blks_hit + blks_read)`, gated on `cacheHitMinBlocks` = 12,500 heap blocks (~100 MB) accessed since stats reset; capped at low on a short stats window (< `minStatsWindowDays` 7d) | < 99% with >= `cacheHitMinBlocks` 12500 blocks accessed; low on a short stats window (< 7d), else med | med/low | HAVE Evidence (PG16+, `ioByBackend`): client-backend hit ratio in pg_stat_io context `normal` and the bulkread share of relation reads; graded low (not med) when that ratio meets `cacheHitPct` over >= `cacheHitMinBlocks` accesses, since then the low heap ratio is bulk traffic. Never dropped |
| `statement_timeout_off` | `statement_timeout = 0` (unlimited - a runaway query runs forever). Supabase sets 120s global + per-role, so 0 is unusual; a real guardrail on self-hosted PG | =0 | low | HAVE |
| `idle_in_txn_timeout_off` | `idle_in_transaction_session_timeout = 0` - an abandoned open txn pins locks + the xmin horizon (blocks autovacuum). Owns the idle case (kept separate from statement_timeout_off); `lock_timeout=0` is NOT flagged (sane global default) | =0 | low | HAVE |
| `statement_timeout_headroom` | `pg_stat_statements` (`timeoutRisk`) joined to the EFFECTIVE `statement_timeout` of the role that ran the statement (role+database, role, database, all roles, then server; 0 skipped) - statements whose slowest execution came close to it. A cancelled statement never reaches pg_stat_statements, so these are the near-misses. Server-log cancellations (`timeoutLog`, counted per day and role, never query text) are folded into the evidence and the title when readable and >= 5; with no log the finding still works. Real case: a refresh at 41-48 s of a 60 s role timeout | `max_exec_time` >= `timeoutRiskMaxFrac` 75% of the timeout AND calls >= `timeoutRiskMinCalls` 5; med when mean >= `timeoutRiskMeanFrac` 50% of it or the log shows >= `timeoutCancelMin` 5 cancellations (fewer are neither folded in nor graded); a short stats window caps every pg_stat_statements-based grade at low, only log cancellations keep med | low/med | HAVE (pg_stat_statements; log optional) |
| `statement_timeout_cancellations` | log-only sibling: >= `timeoutCancelMin` 5 `canceling statement due to statement timeout` lines (SQLSTATE 57014) over the scanned log with no near-miss row in pg_stat_statements - the cancelled statements are invisible there. Counts per day and role only | >= 5 cancellations; med on >= 3 days or >= `timeoutCancelMedCount` 24 | low/med | HAVE (superuser log read) |
| `session_timeout_broad` | `transaction_timeout` (exists from PG 17) or `idle_session_timeout` (from PG 14; both checked on PG 13/14/15/17 containers: absent from `pg_settings` where the version lacks them) in `pg_db_role_setting` rows for this database or all databases (`sessionTimeouts`: database, all roles, role, role in database) and the server value when it comes from postgresql.conf / ALTER SYSTEM / the command line. Docs (runtime-config-client): both "terminate any session"; reproduced on PG 17: `FATAL: terminating connection due to transaction timeout` (SQLSTATE 25P04) and `FATAL: terminating connection due to idle-session timeout` (57P05) with the client connection lost, not just the statement cancelled. Settings apply at login (ALTER ROLE page): role-in-database beats role beats database beats all-roles, so on PG 17 a `role in database` idle_session_timeout of 1 min on postgres overrode the database-level 3 s for that role while another role got 3 s; a setting on a NOLOGIN role is never applied and is ignored. Not visible: a session-level SET, and a server-level value masked in the analyser's own session by a database or role setting | a value > 0 and below `transactionTimeoutBroadMs` / `idleSessionTimeoutBroadMs` (10 min) set at database, all-roles or server level, or on `postgres`, `service_role` or `supabase_admin` (role or role-in-database, login roles only) | med | HAVE |
| `lock_table_headroom` | relations in application schemas (`lockRelations`: tables, partitioned tables, indexes, sequences, views, matviews, foreign tables, and a TOAST table plus its index per table that has one) that a whole-schema `DROP ... CASCADE`, `pg_restore --single-transaction`, `psql -1` restore or ownership change would lock in ONE transaction, against the NOMINAL lock-table slots `max_locks_per_transaction x (MaxBackends + max_prepared_transactions)` (`lockCapacity`). MaxBackends is not a setting and is rebuilt: `max_connections` + autovacuum workers (`autovacuum_worker_slots` from PG18) + `max_worker_processes` + `max_wal_senders` + 1 (launcher; PG <= 16) or 2 (launcher and slot-sync worker; PG17+), from `lock.c` NLOCKENTS and `postinit.c` InitializeMaxBackends (PG14 to master, read 2026-12-03). Evidence names both numbers, the formula and its parts, the per-kind breakdown, the count with the managed schemas, the `pg_dump` per-table ACCESS SHARE lock and the context of the setting (`postmaster` = restart). The count is a floor on use (a DROP also takes object locks on row types, constraints and defaults) and the nominal size is not a hard line, so the percentage is a ratio to documented capacity. Measured on PG 17, `max_connections` 20 (2,752 nominal slots): `DROP SCHEMA ... CASCADE` over 600 tables with a bigserial key and text/jsonb columns (3,000 counted relations, 109%) failed with 53200; dropping the same tables one by one in one transaction failed at the 547th (2,735 relations, 99%) with 4,925 lock-table entries held (9 per table: 5 relation locks + 4 object locks), 1.8x nominal; `pg_dump -s` on 6,600 tables failed the same way. Nominal vs the last table that fit: 688 -> 1,604, 1,376 -> 2,750, 2,752 -> 4,926 (plain tables locked ACCESS EXCLUSIVE). Remediation: raise the setting before the operation (server start; Supabase: CLI-only, restarts) or split the work (`pg_restore --transaction-size`, PG17+ client). Grades on application schemas (`NON_APP_SCHEMAS`), not the managed ones | relations / nominal slots >= `lockTableMedFrac` 50% (about 2x headroom to the measured failure point) med, >= `lockTableLowFrac` 25% low | med/low | HAVE (both SQL tiers) |
| `lock_table_exhausted` | server log (`locktable.ts`, same filtered read as the restart and timeout lines; superuser tier, readable logs): SQLSTATE 53200 `out of shared memory` with the HINT to increase `max_locks_per_transaction` (regular lock table) or `max_pred_locks_per_transaction` (predicate-lock table), counted per day and role from the HINT line (stderr), the record (csvlog: `sql_state_code` + `hint` fields; jsonlog: `state_code` + `hint`). Hint wording by version: PG15 unquoted `increase max_locks_per_transaction.`, PG17+ `increase "max_locks_per_transaction".` (seen verbatim in all three formats). One error written to several log destinations (same timestamp and pid) counts once. Never reads the STATEMENT line (it carries table names). With `log_error_verbosity = terse` no hint is logged and nothing is counted. Real case: one `DROP SCHEMA` over 300 tables on `max_locks_per_transaction` 10, counted from 3 log files as 1 | any hinted error in the scanned log (title names the counts and the hint; it reports history, not whether the setting was raised since) | high | HAVE (superuser log read) |
| `pred_lock_headroom` | `pg_locks` `mode = 'SIReadLock'` (`predLocks`): distinct lock targets against the nominal predicate-lock target slots `max_pred_locks_per_transaction x (MaxBackends + max_prepared_transactions)` (`predicate.c` NPREDICATELOCKTARGETENTS; both hash tables are fixed-size, the lock-row table holds 2x), and rows against 2x; the tighter ratio grades. Evidence adds relation/page/tuple split, the promotion settings (`max_pred_locks_per_relation`, `_per_page`) and whether serializable is the server default, set at database/role level (`pg_db_role_setting`), or only requested per transaction. A point-in-time read of the load at collection. Measured on PG 17 (`max_connections` 10, `max_pred_locks_per_transaction` 10 = 330 target slots): a serializable read-write transaction scanning 329 tables held 329 SIReadLocks and the 330th failed with 53200 and the `max_pred_locks_per_transaction` hint | max(targets / N, rows / 2N) >= `lockTableMedFrac` 50% med, >= `lockTableLowFrac` 25% low; nothing with no SIReadLock rows | med/low | HAVE (both SQL tiers) |
| `work_mem_blast` | worst-case `work_mem x max_connections x parallel` vs RAM estimated from `shared_buffers` (~25%) - a broad OOM risk from a high global work_mem; graded on observed peak connections (snapshot client backends or the `DB connections` trend peak) | worst case >= est RAM (`workMemBlastFrac` 1.0); low when observed peak connections (> 0) keep `work_mem x peak x parallel` under estimated RAM, else med | med/low | HAVE |
| `maintenance_work_mem_low` | RAM-RELATIVE (Supabase tier-scales it, so a small value on a small instance is correct): flagged only when < `maintWorkMemMinFrac` 3% of est RAM AND est RAM >= `maintWorkMemMinRamGb` 8GB (and < `maintWorkMemOkMb` 1024MB) | see thresholds | low | HAVE |
| `checkpoint_completion_low` | `checkpoint_completion_target` so low it bunches checkpoint I/O (spiky flushes); Postgres default 0.9 | < `checkpointCompletionMin` 0.7 | low | HAVE |
| `config_pending_restart` | `pg_settings.pending_restart` (`configState`, both tiers; any role can read it) - a reload found a changed value in the configuration files for a parameter that only applies at server start (guc.c ProcessConfigFileInternal sets GUC_PENDING_RESTART; view-pg-settings: "changed in the configuration file but needs a restart"). The running value stays until the next restart. The value the next start loads is read from `pg_file_settings` (`fileSettings`, superuser tier, gated by the `rolePrivileges` `file_settings` probe like hbaRules): the last entry per name in seqno order, or, when the name left every file (a NULL-name row `parameter "X" cannot be changed without restarting the server`), `boot_val`. On the PAT tier the direction is unknown and the card says so. Title names the parameters; evidence per parameter: running value, file value and file:line, higher/lower. Signal only: it does not say who edited the files. Reproduced on postgres:17-alpine 17.11 and 15.19 (include file emptied + `pg_reload_conf()`: shared_buffers, max_connections and max_worker_processes went pending, the planner and memory parameters fell back to `boot_val`) | any parameter pending; med when one of shared_buffers, wal_buffers, max_connections, max_worker_processes, max_locks_per_transaction, max_prepared_transactions would be LOWER at the next restart | low/med | HAVE |
| `config_file_errors` | `pg_file_settings` rows with `error IS NOT NULL` (superuser tier). `applied = false` with no error is an entry a later one overrides (docs, view-pg-file-settings) and is never reported; a postmaster-parameter row `setting could not be applied` that matches a pending_restart name, and the NULL-name `cannot be changed without restarting` rows, are the pending restart again and are left to `config_pending_restart`. A syntax error, an unrecognized parameter name or an include file that cannot be opened stops the load before anything is applied (reload: "no changes were applied", previous values stay, later edits elsewhere are ignored); an invalid value is skipped alone ("unaffected changes were applied"). Either way the same files make a postmaster start fail (guc.c: "During postmaster startup, any error is fatal"; `postgres -C` on 17.11: `FATAL: configuration file ... contains errors`). Evidence is file basename, line and `name = setting` only; the SQL cuts quoted paths in the error text to their basename and does not copy values of parameters whose name suggests a credential or command | any error row; med when it is file-level (syntax / unrecognized name / unopenable include), low when only invalid values | low/med | HAVE |
| `config_sized_params_default` | instance-sized parameters at their stock value: `setting = boot_val` (compared as numbers, same unit) for effective_cache_size, work_mem, maintenance_work_mem, max_wal_size, random_page_cost, checkpoint_completion_target, max_parallel_workers_per_gather, max_parallel_workers, max_parallel_maintenance_workers, max_worker_processes, on an instance whose RAM estimate (shared_buffers x 4, as the other config findings) is >= 8 GB. A stock value still written in a file counts (an emptied include file left initdb's `max_wal_size = 1GB` line in the base file). Stock values, docs 19 current: shared_buffers 128MB, work_mem 4MB, maintenance_work_mem 64MB, effective_cache_size 4GB, max_wal_size 1GB, random_page_cost 4.0, checkpoint_completion_target 0.9, max_parallel_workers_per_gather 2, max_parallel_maintenance_workers 2, max_parallel_workers 8, max_worker_processes 8 (runtime-config-resource / -query / -wal); the finding reads boot_val from the server, not these. Postmaster-context parameters keep running values after such a reload, so shared_buffers stays sized and anchors the RAM estimate. Signal only: two states fit (config no longer read, or only shared_buffers ever tuned) and the data cannot tell them apart; after a RESTART the instance reads all-stock with a 128MB shared_buffers, estimated RAM falls under the gate and nothing fires | >= `sizedDefaultsMinParams` 3 of the 10 at stock AND estimated RAM >= `sizedDefaultsMinRamGb` 8 | med | HAVE |
| `track_io_timing_off` | `track_io_timing = off` - no per-query I/O timing (blinds pg_stat_statements + pg-analyser's own I/O analysis); negligible overhead on tsc-clocksource hosts | =off | low | HAVE |
| `autovacuum_freeze_tuning` | `pg_settings` `autovacuum = off` (tables never freeze) or `autovacuum_freeze_max_age` raised above `freezeBlockedAge` (200M, delaying freeze autovacuum) | `autovacuum = off` (high) or `autovacuum_freeze_max_age` > 200M (med) | high/med | HAVE |
| `lock_wave` | retrospective server-log parse (superuser + probe-gated): a burst of "still waiting for ...Lock" + timeout-cancellation lines = a lock-queue cascade (DDL queued behind readers, then readers queued behind the DDL). Worst 10-min window drives severity; a deadlock line alone is >=MED. Requires LOCK EVIDENCE in the window (a wait, a lock-timeout cancel or a deadlock) - statement-timeout cancels count as cascade victims only then; a cancel-only burst is `statement_timeout_burst`. Evidence names the span of matched events and the bytes scanned (the newest tails), since a quiet tail is not an unscanned one. When pg-analyser's own session (`application_name` matching the analyser) is involved as a waiter or holder, the cascade is graded LOW. Events whose timestamps don't parse fold into one bucket spanning the whole scan; the 10-minute thresholds can't grade it, so it is capped at LOW and titled without a from-to range. PRIVACY: only parsed counts + literal-free reconstructed sample phrases are stored, never raw log text | HIGH: lock evidence AND (cancels>=50, or maxWait>=60s & waits>=10); MED: lock evidence AND (waits>=10 / cancels>=10 / any deadlock); LOW when pg-analyser's own session is involved or timestamps are unparseable | high/med/low | HAVE |
| `statement_timeout_burst` | same log parse: >= 10 `canceling statement due to statement timeout` lines in a 10-min window with NO lock line at all - statements running past their fuse (Supabase roles: anon 3s, authenticated 8s), a batch job, a cold cache, an I/O stall. Measured: 74 cancels in two minutes, zero waits, previously titled a HIGH lock cascade. Evidence names the role-level statement_timeout values in force | MED >= 50 cancels; LOW >= 10 | med/low | HAVE |
| `restart_shutdown_cut_off` | server log (`restartlog.ts`, fed by a server-side filtered read of every uncompressed log file, newest first, up to 256 MB; the lock-wave tails as fallback): each startup paired with the stop before it. An immediate-mode stop is reported as recovery by design (it skips the shutdown checkpoint). MED when a `received ... shutdown request` is followed by a start that ran crash recovery (`shutdown was interrupted` / `not properly shut down`); LOW when the shutdown checkpoint finished but `database system is shut down` was never logged and the next start was clean. Names a `pg_stat_checkpointer.stats_reset` within 10 min of a listed restart. Signal only: the log cannot say what stopped the server. Whether the cut-off loses the stats is version-dependent (17.4/17.11 kept them for the postmaster-only shape, 18.6 lost them) | any cut-off stop | med/low | HAVE |
| `restart_crash_recovery` | same parse: crash recovery with no shutdown request in the preceding 30 min of scanned text - a backend crash, the OOM killer, or a stop logged in an older unscanned file. Every restart card, and the "No restart in the scanned server log" line, names the newest contiguous UTC stretch (a gap over 6 h between matched lines splits it), the count of older fragments, and the bytes the scan covered. The no-restart line also names a `pg_stat_checkpointer.stats_reset` that falls in a gap inside that window (the restart behind it is in unreadable log text); a reset older than every readable line is left unmentioned. When the postmaster's child-exit line sits within 5 min before the start (`was terminated by signal N: <name>` or `exited with exit code N`, `LogChildExit` in `postmaster.c`, same text in REL_15 and REL_17; verified on 15.20 and 17.11 with kill -SEGV / -9 / -QUIT), the evidence adds the signal or exit code, the process kind (`server process` split into walsender when the reported text starts with a replication command and autovacuum worker on an `autovacuum: ` prefix, else backend; other processes by their logged noun phrase) and the first word of the `Failed process was running` text, kept ONLY when it is a replication command or utility keyword (never the statement, a table name or a comment). The text is the process's LAST reported statement (an idle backend reports its previous one; a multi-statement string is reported whole). Signal 9 is named as the OOM killer's signal and any kill -9's alike, decided by neither. Only the first crash of a reinitialisation cycle is logged. Startup lines within 2 min are one startup unless a crash line sits between them or a line kind repeats (a startup logs `was interrupted` and `not properly shut down` once each), so a crash loop seconds apart is one restart per cycle, each with its own cause. A crash line no start claims (the text ends after it, or the start is in an unread file) is its own restart, verdict `crash_start_unseen`, time of the crash line, `startup` null; the card says the text does not show whether the server restarted or ran crash recovery | any | med | HAVE |
| `lock_forensics` | observability posture (mirrors `track_io_timing_off`): (1) `log_lock_waits=off` so lock waits leave no log trail; (2) no session/role-scoped `lock_timeout` (checked via `pg_roles.rolconfig`) so a blocked migration waits indefinitely. Guardrail advice is session/role-scoped ONLY - a cluster-wide `lock_timeout` is never recommended (settled design). `deadlock_timeout > 5s` is a one-line note in the same card, not its own finding. Positive when `log_lock_waits=on` | see signal | low | HAVE |
| `contention_episode` | metrics-side retrospective (needs Prometheus/Grafana): a synchronized burst of transaction rollbacks + active backends + share-lock counts = a mass-cancellation event. Separate native-resolution scan (`--incident-scan-days`, default 7) because the 30d trend panels average a 10-min event away. Hot buckets gated on `max(absFloor, k x median-over-nonzero)` so a chatty baseline does not fire; adjacent hot buckets merge into episodes | HIGH: >=2 correlated series & rollbackTotal>=100; MED: >=2 series; LOW: single series | high/med/low | HAVE |
| `live_lock_contention` | point-in-time: wait-event samples taken during collection catch active backends waiting on a `Lock` RIGHT NOW (not retrospective - use `lock_wave`/`contention_episode` for after-the-fact). Sampling count via `PG_ANALYSER_WAIT_SAMPLES` (default 5, 0 disables) | `Lock` in >=2 of the samples | med | HAVE |
| `work_mem_spill` | `pg_stat_database_temp_bytes_total` rising (sorts/hashes spill to disk) | rate >= 1MB/s (trend) | med | HAVE |
| `checkpoint_pressure` | `pg_stat_bgwriter_checkpoints_req_total` vs `_timed_total` rate (trend), using only points after the checkpointer's `stats_reset` so a long window doesn't blend two regimes. Evidence quotes the `max_wal_size` / `checkpoint_timeout` in force | requested >= 30% of checkpoints -> raise max_wal_size | med | HAVE (trend) |
| `checkpoint_pressure_counters` | cumulative `pg_stat_checkpointer` (`pg_stat_bgwriter` pre-17) timed vs requested since `stats_reset`. Fires when there are no trends or the post-reset trend segment is too short (`sufficient()`). max_wal_size is reload-level, so the CLI applies the fix with a reload (CLI v2 checks the parameter context; only "Restart: Yes" parameters restart) | requested >= 30% and >= 10 checkpoints | med (>= 50%) / low | HAVE |
| `shared_buffers_ratio` | `shared_buffers` vs RAM | not ~25% (warn > 40%) | low | NEW |
| `deadlocks` | `pg_stat_database_deadlocks_total` | >= 5 cumulative | low | HAVE |

Config guidance (general Postgres tuning; Supabase sets sane defaults per
compute tier, so treat these as sanity checks, not prescriptions):
- `shared_buffers` ~25% RAM, do not exceed ~40% (starves OS cache).
- `effective_cache_size` ~50-75% RAM (planner hint; does not allocate).
- `work_mem`: too low -> sorts/hash joins spill to disk (temp files); too high x
  many connections -> OOM. Rough ceiling: `max_connections * (1-2MB + work_mem)`.
  Tune per-session for heavy queries rather than globally. Concrete starting
  point when spilling: bump the offending role/session toward `16MB`-`64MB`.
- `statement_timeout`: Supabase ships per-role defaults (`anon` 3s,
  `authenticated` 8s; `postgres`/custom roles only bounded by the 2min global
  cap). A global `0` therefore leaves postgres/custom roles uncapped. Set an
  explicit cap: interactive/API roles `30s`-`60s`, analytics/batch `2min`-`5min`
  (source: Supabase timeouts guide).
- `idle_in_transaction_session_timeout`: default `2min` for most roles,
  `5min`-`10min` for long batch/ETL roles; stops abandoned txns pinning xmin.
- `maintenance_work_mem`: low -> slow `CREATE INDEX` / `VACUUM`.
- Cache-hit target > 99%; below that, requests hit disk (raise via more RAM /
  better indexing, not just shared_buffers).

Sources: Supabase High Disk I/O (cache) docs; general PG memory/connection
tuning references.

---

## 8. Auth (GoTrue)

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `auth_rate_limited` | 429s on `/auth/v1/*` (token bucket, cap 30) | any sustained | med | NEW |
| `auth_5xx` | 500 on `/auth/v1/*` (usually a DB trigger/function on `auth.users`) | any | high | NEW |
| `auth_email_default_smtp` | built-in email provider (2 emails/hr cap) | using default SMTP | low | NEW (config) |
| `auth_email_autoconfirm` | GoTrue `mailer_autoconfirm = true` (signups auto-confirmed without verifying the address) | enabled | med | HAVE |
| `auth_mfa_disabled` | no `mfa_*_verify_enabled` factor enabled project-wide (fields present); suppressed when the advisor's `auth_insufficient_mfa_options` lint already fired | none enabled | low | HAVE |
| `auth_weak_password_policy` | `password_min_length < 8` OR `password_hibp_enabled = false`; the HIBP part is suppressed when the advisor's `auth_leaked_password_protection` lint fired (min-length is ours - the advisor doesn't check it), so a PAT run doesn't double-report | len < `passwordMinLength` 8 (med) / HIBP off (low) | med/low | HAVE |
| `auth_anonymous_users` | `external_anonymous_users_enabled = true` (awareness - confirm RLS + rate limits) | enabled | low | HAVE |
| `auth_long_jwt` | access-token TTL `jwt_exp` above the 1h default | > `jwtExpMaxSec` 3600s | low | HAVE |

Rate-limit quotas (Supabase Auth rate-limit docs; token-bucket cap 30, per IP
unless noted; some customizable in Authentication > Rate Limits):
- Token refresh `/auth/v1/token`: **1800/hr per IP**.
- Verify `/auth/v1/verify`: **360/hr per IP**.
- OTP send: 30/hr project-wide (customizable); 60s window per user.
- Email sends (signup/recover/user): built-in SMTP only **2 emails/hr** - a
  custom SMTP provider is required to raise it.
- MFA challenge/verify: 15/hr per IP. Anonymous sign-ins: 30/hr per IP.

Status codes: 429 = rate-limited (handle with exponential backoff; `conflict`
often means too many concurrent refreshes); 500 = auth server degraded, most
often a misbehaving trigger/function/view on the `auth` schema. Behind a proxy,
set `Sb-Forwarded-For` so rate limiting keys on the end-user IP, not the server.
JWT signing keys let you validate JWTs in-app (offload GoTrue user lookup;
reported 15ms -> <2ms per authenticated request).

Sources: Supabase Auth Rate Limits docs; Auth Error Codes docs; Supabase JWT
Signing Keys.

---

## 9. Realtime

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `realtime_conns_near_limit` | concurrent connections vs plan cap | >= 80% | med | NEW |
| `realtime_msgs_near_limit` | messages/sec vs plan cap | >= 80% | med | NEW |
| `realtime_channels_per_conn` | channels on one connection | >= 80 (cap 100) | low | NEW |
| `realtime_postgres_changes` | `realtime_postgres_changes_total_subscriptions` > 0 | any at scale | low | HAVE (nudge) |

Plan caps (Supabase Realtime Limits docs):

| plan | concurrent conns | msgs/sec | channel joins/sec | channels/conn |
|---|---|---|---|---|
| Free | 200 | 100 | 100 | 100 |
| Pro | 500 | 500 | 500 | 100 |
| Pro (no cap) / Team | 10,000 | 2,500 | 2,500 | 100 |

Limit-breach WebSocket errors: `too_many_connections`, `too_many_channels`,
`too_many_joins`, `tenant_events` (msgs/sec exceeded -> disconnect + auto-
reconnect when throughput drops). Postgres-changes payload > limit truncates to
fields <= 64 bytes.

Broadcast vs Postgres Changes: Supabase recommends **Broadcast** for scale/
security; `postgres_changes` acquires a logical replication slot and polls it,
appending subscription IDs per WAL record - it does NOT scale as well. A high
`realtime_postgres_changes_total_subscriptions` on a busy project is a nudge to
migrate to `realtime.broadcast_changes()` triggers. Note: `postgres_changes`
also runs your RLS policies for authorization, so section 2 applies here too.

Sources: Supabase Realtime Limits / Subscribing to DB Changes / Architecture
docs.

---

## 10. Edge Functions

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `fn_5xx` | serverErr / requests per function | >= 10% (high >= 20%) | med/high | HAVE |
| `fn_cold_start` | invocation wall time / cold-start latency | > 500ms cold | low | NEW (if signal available) |
| `fn_client_err` | clientErr / requests (4xx - app bug or bad input) | >= 20% | low | NEW |

Notes: cold start > 500ms suggests insufficient warm workers. Track p95 latency
> 1s and error rate > 1% as SLA triggers. Signals come from
`functions.combined-stats` (already aggregated per function in collect.ts:
requests/success/clientErr/serverErr/avg/max exec ms).

Sources: production war stories; Supabase system-design best-practices.

---

## 11. PostgREST / Storage / Backups

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `pg_update_available` | `current_app_version != latest_app_version` | mismatch | low | HAVE |
| `pg_minor_behind` | `pg_settings.server_version` behind the latest community minor release for its major line (`src/pgversions.ts`, no-PAT only when `upgrade` plane is absent; provider's available upgrade target is not checked) | >= 1 minor behind (med >= 10 minors, else low) | med/low | HAVE |
| `archiver_failing` | `pg_stat_archiver.failed_count > 0` and most recent archive attempt failed (`last_archived_time is null` or `last_failed_time > last_archived_time`) | `archiver_failing = true` | high | HAVE |
| `pitr_absent` | no-PAT + superuser sees no live WAL archiving (`archive_mode` off, or on with `archived_count = 0`); gated to no-PAT so it never contradicts `backups.pitr_enabled` | not archiving | low | HAVE |
| `public_bucket` | a bucket is public | any (security note, cross-ref advisor) | low | HAVE |

Notes: PITR / backup posture and public-bucket exposure are informational
hygiene, not perf - surfaced low-severity so the "what to check" story is
complete without alarming.

Sources: Supabase Backups / Storage docs; live advisors for the security angle.

---

## 12. Security configuration (network / SSL / pg_hba)

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `network_restrictions_open` | `dbAllowedCidrs`/`dbAllowedCidrsV6` empty or contains `0.0.0.0/0` or `::/0` (Postgres port reachable from any IP) | no allowlist or open CIDR | med | HAVE |
| `ssl_not_enforced` | `sslEnforcement.currentConfig.database = false` (server accepts unencrypted connections) | SSL enforcement off | med | HAVE |
| `hba_weak_auth` | `pg_hba_file_rules` trust/password/ident rule for a non-loopback, non-replication address (superuser --db-url only) | any such rule | med | HAVE |

These are pg-analyser-ORIGINAL Security findings derived from Management-API config
planes (network-restrictions, ssl-enforcement) plus a superuser `pg_hba_file_rules`
check - not advisor-lint passthrough. `hba_weak_auth` needs a TRUE superuser
(`supabase_admin`) and fires only on a real auth bypass (a non-`scram-sha-256`
rule from a non-loopback address), NOT on host-vs-hostssl (Supabase terminates
TLS at the proxy, so its standard pg_hba is all `host ... scram-sha-256`).
The `hbaRules` query is only ATTEMPTED on the superuser SQL tier
(`runner.source === "superuser"` in collect.ts): the PAT read-only user is
always denied `pg_hba_file_rules` (42501), so PAT-mode audits skip it silently
rather than logging a warn+note per run. Present whenever a superuser --db-url
is (no-PAT or PAT+--db-url) AND the role can execute `pg_hba_file_rules`: the
`rolePrivileges` probe skips it for a `postgres`-role connstring with one
`sqlPrivileges` note.

Sources: Supabase Network Restrictions / SSL Enforcement docs; PG docs pg_hba.conf.

---

## 13. Extensions & scheduled jobs (pgvector, pg_cron)

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `pgvector_unindexed` | a `vector` column with no ANN (ivfflat/hnsw) index; columns without declared dimensions (`atttypmod = -1`) are dropped unless a top-level query runs a distance operator (`<->`, `<=>`, `<#>`, `<+>`, `<~>`, `<%>`) against the table; enriched with dimension + storage strategy + out-of-line flag (EXTENDED vectors >~500 dims are TOASTed -> exact scans de-toast from disk; remediation names HNSW / halfvec / SET STORAGE PLAIN) | any with declared dimensions, or dimensionless with a distance query on the table | med | HAVE |
| `vector_index_economics` | existing full-precision (`fp32`) `hnsw`/`ivfflat` index in `vectorIndexes` dominating storage when `pgvector >= 0.7.0` (`halfvec` available; a major.minor comparison, so 1.x counts, and an uncollected version is treated as unavailable; one parser, `pgvectorAtLeast`, shared with the iterative-scan gate) | `pct_of_db` >= 10% OR (`pct_of_table` >= 100% AND `index_bytes` >= `vectorIndexEconMinBytes` 1 GiB) | low | HAVE |
| `filtered_vector_query` | statement (`vectorStatements`, then `topStatements` / `queryIoStats`) combining a pgvector distance operator with a `WHERE` filter and naming a table that carries an hnsw/ivfflat index in `vectorIndexes` (the same named-table gate as `vector_query_no_index_shape`: `<->` and `<#>` are also pg_trgm and PostGIS operators, so a statement on an unrelated table is not counted, work-pg-analyser#72); evidence adds the iterative-scan remedy (`SET hnsw.iterative_scan = relaxed_order`, or `strict_order`) when the named table has a global (non-partial) HNSW index and the installed pgvector is >= 0.8.0, the upgrade note below it, and a not-collected note when the version is unknown; an ivfflat table gets a pointer to `ivfflat.iterative_scan` (documented, not measured). `pg_stat_statements` normalises LIMIT, so short answers show only as rows per call | any statement on an indexed table | low | HAVE |
| `vector_query_no_index_shape` | statement text (`vectorStatements`, 1000-char text, blocks per call; the 160-char top-N planes are the fallback) that computes the pgvector distance for every row before `ORDER BY ... LIMIT`: a `MATERIALIZED` CTE whose select list returns the distance with no `ORDER BY`/`LIMIT` inside, a keyword-less CTE of the same body that is read more than once (`shared_cte`: Postgres materializes it; the reads are counted in FROM/JOIN position after its definition, a CTE that reads a real table of its own name is not a read, and RECURSIVE statements are not judged), a subquery that returns it with a top-level `OFFSET` (stored as `OFFSET $n`, so 0 and any other value read alike), or an `ORDER BY` on a constant minus the distance (also through an output alias, defined in the same select list or by a subquery or CTE the ordered query reads from, unless that source does its own `ORDER BY`/`LIMIT`). Not flagged: the bare distance and an alias of it, `NOT MATERIALIZED` CTEs and keyword-less CTEs read once (inlined) unless an `OFFSET` anywhere in their body fences them (then they match the subquery shape), a CTE with `ORDER BY ... LIMIT` inside, a CTE read twice that returns the vector column with the distance computed outside it (a different shape), and `ORDER BY` the bare distance `DESC` (a seq scan too, not covered). The plans behind each form are in AGENTS.md, "2026-12-04 additions". Gated on a hnsw/ivfflat index on a table the statement names (`vectorIndexes`, 50 largest) of at least `vectorShapeMinTableBytes` 8 MiB; a table whose size was not collected passes and the evidence says so | any matching statement | low; med when a statement has >= `vectorShapeMinCalls` 10 calls and reads >= `vectorShapeReadFrac` 0.5 of the table's blocks per call, and the pg_stat_statements window is not short | HAVE |
| `hnsw_partial_never_scanned` | `vectorIndexes` row with `method = hnsw`, a `WHERE` predicate in its definition and `idx_scan` 0; lists the indexes, bytes, the counter window and what the counter cannot say (index age; DROP + CREATE, CREATE CONCURRENTLY + rename, a single-table reset and crash recovery zero it, REINDEX does not), the generic-plan note, and any no-index-shape statements on the same table | any | low; med when the never-scanned bytes are >= `partialHnswUnusedMedBytes` 1 GiB over an exact table-counter window (`pg_stat_database.stats_reset` set) >= `minStatsWindowDays`; a short, unknown or inexact (pg_stat_statements-age fallback) window stays low | HAVE |
| `extensions_outdated` | installed extension behind `pg_available_extensions.default_version` | any | low | HAVE |
| `cron_job_failing` | `cron.job_run_details` failed runs in the last 7 days | failed_runs > 0 | med | HAVE |
| `cron_job_overrun` | active `pg_cron` job (`cronJobs`) whose 7-day `max_duration_s` meets or exceeds its schedule cadence (`parseCronIntervalSeconds`); annotates `AccessShareLock` / `REFRESH MATERIALIZED VIEW` DDL-queue collision when a job (> 60s) references a top table | `max_duration_s` >= schedule interval | med | HAVE |
| `cron_statement_timeout_off` | active `pg_cron` job whose command sets `statement_timeout` to `0` (`SET [LOCAL] statement_timeout = 0`), running unbounded regardless of database/role defaults | `SET statement_timeout = 0` in job command | low | HAVE |
| `cron_history_unpruned` | `cron.job_run_details` in `biggestTables` past the size floor (`pg_cron` never prunes its own run log; row count uses `max(live_rows, est_rows)`) | `total_bytes` >= `cronHistoryMaxBytes` 50 MB | low | HAVE |
| `pg_cron_review` | pg_cron installed but no run-detail visibility (fallback nudge) | pg_cron present + 0 cron jobs seen | low | HAVE |

Notes: the pg_cron plane is the ETL/automation health the advisor can't see; a
failed scheduled job is a real (often silent) outage. pgvector without an ANN
index forces an exact full scan on every similarity search. Both run as pure SQL,
so they work in no-PAT mode too. The vector statement shapes are a TEXT match on
the stored statement, graded down to attribution unless the blocks per call
corroborate a full read; only EXPLAIN shows the plan. Measured in a local Docker
lab (pgvector 0.8.7, PostgreSQL 17.12, 100,000 x 384 rows): the no-index shapes
used no index in 8 of 8 loads and ran 16.5-21.9x the plain query's median; the
keyword MATERIALIZED is not the cause. A missing `cron.*` schema is an expected absence
(logged debug "plane absent", not a warn) on a DB without pg_cron.

Sources: Supabase pgvector / AI & Vectors docs; pg_cron docs; supabase/cli
inspect SQL.

---

## 14. Read replicas (primary view + `--replica-db-url`)

Two sources (work-pg-analyser#53). The primary's `pg_stat_replication` is read
on both SQL tiers; its state, LSN, lag and `reply_time` columns are NULL unless
the role is a superuser or a member of `pg_read_all_stats` (`pg_monitor`
includes it; `pg_read_all_data` does not - checked on PostgreSQL 17.11), so
hidden rows are counted in one collection note and never read as "no replica".
Each repeatable `--replica-db-url` connstring is probed over its own
`DirectSqlRunner` (read-only because every replica query is a SELECT; the session itself is not set read-only; the connstring is never stored, only an ordinal
label and the host). Recovery functions and `pg_stat_database_conflicts` work
for any role; the startup process wait event needs `pg_read_all_stats`.

| id | signal | threshold | sev | status |
|---|---|---|---|---|
| `replica_replay_lag` | primary `pg_stat_replication` (`replicationStandbys`): `replay_lag` and `pg_wal_lsn_diff(current WAL position, replay_lsn)` per physical standby (state `backup` and logical subscribers skipped), split into not-sent / not-flushed / not-replayed so the stage that holds the bytes is named. The lag columns revert to NULL on a fully replayed idle system, and a standby whose replay is stuck keeps its last lag sample until new WAL arrives (a paused replica showed 0.08 s of replay_lag against 12.7 MiB unreplayed, then 34.5 s against 89 MB once more WAL was written), so the time and byte grades are independent. The standby reports at most every `wal_receiver_status_interval` (10 s), so the byte gap can include that much in-flight WAL. One sample: med is the ceiling. A replica with `recovery_min_apply_delay` is named as lagging by design | `replicaLagLowSeconds` 10 / `replicaLagMedSeconds` 60 (twice the default `max_standby_streaming_delay`); `replicaLagLowBytes` 128 MiB / `replicaLagMedBytes` 1 GiB (default `max_wal_size`) | low/med | HAVE (superuser or pg_read_all_stats) |
| `replica_replay_stalled` | replica `pg_last_wal_receive_lsn` vs `pg_last_wal_replay_lsn` sampled twice, `PG_ANALYSER_REPLICA_SAMPLE_MS` (3 s) apart, plus `pg_is_wal_replay_paused()` and the startup process wait event. Paused with WAL received behind the replay LSN: med (any backlog; a replica paused at a parameter-change record sat 56 bytes behind); paused with nothing waiting: low; not paused, backlog >= `replicaStallMinBacklogBytes` and the replay LSN did not move: med, with the conflict-wait alternative named (`max_standby_streaming_delay`, -1 = forever; wait event `RecoveryConflict*`). NOT judged from `pg_last_xact_replay_timestamp()` age: on an idle primary it grows without any fault (26 s -> 3,600 s in the fixtures), and an idle primary leaves received = replayed | backlog >= 1 MiB (under it is a record straddling a flush boundary); paused needs no floor | low/med | HAVE (replica connstring) |
| `replica_recovery_conflicts` | replica `pg_stat_database_conflicts` of the connected database: counts per type (snapshot, lock, bufferpin, deadlock, tablespace, active_logicalslot) over the `pg_stat_database.stats_reset` window. Names the replica's `hot_standby_feedback` and delay settings. Measured on 17.11 (`max_standby_streaming_delay` 1 s): a repeatable-read query + a primary DELETE and VACUUM cancelled the query with `confl_snapshot` 1; with `hot_standby_feedback` on the same sequence did not cancel (the primary's VACUUM reported 20,000 dead rows not yet removable), but a VACUUM that truncated the table's tail cancelled it again through `confl_lock`, so feedback addresses cleanup conflicts only | any cancel is low; med at >= `replicaConflictMedPerDay` 24 a day over a window of >= `replicaConflictMinWindowDays` 1 day; unknown window = low, no rate | low/med | HAVE (replica connstring) |
| `replica_settings_diverge` | primary vs replica `pg_settings` for `effective_cache_size`, `work_mem`, `random_page_cost`, `shared_buffers`, with `source`: the replica's value and source next to the primary's, the replica's `temp_bytes` over its own stats window when `work_mem` differs. `maintenance_work_mem` is collected but not compared (VACUUM, ANALYZE, CREATE INDEX are refused during recovery, hot-standby docs). A different instance size can explain `shared_buffers` / `effective_cache_size`; the card says it reports the difference, not which side is right | low; med when the replica is on the compiled-in default (`source = 'default'`) for >= `replicaDefaultsMed` 2 of the differing settings where the primary's is set | low/med | HAVE (replica connstring) |
| `replica_hot_standby_params_low` | primary vs replica running values of `max_connections`, `max_prepared_transactions`, `max_locks_per_transaction`, `max_wal_senders`, `max_worker_processes`: the five the hot-standby docs (Administrator's Overview) say must be no smaller on a standby than on the primary. Measured on 17.11: a replica started with `max_connections` 50 against 100 aborted with `FATAL: recovery aborted because of insufficient parameter settings`; a running replica with `max_locks_per_transaction` 64 paused recovery (`WARNING: hot standby is not possible because of insufficient parameter settings ... recovery has paused ... If recovery is unpaused, the server will shut down`) when the primary restarted at 128, `pg_stat_replication` on the primary kept showing it `streaming` with a 56-byte gap, and the replica's startup wait event read `IPC:RecoveryPause` | replica value < primary value on any of the five | high | HAVE (replica connstring) |

---

## Cross-cutting: severity & narration contract

Each heuristic in `src/heuristics.ts` carries: `id`, `plane`, `whyItMatters`,
`remediation`, `howToVerify`, optional `sql`, `docUrl`, optional `refs` /
`changelogUrl`, and `reviewed`. Severity, title and evidence are set at each
push, in `findings.ts` or in the detector module it calls (`rolesignals.ts`,
`rpcretry.ts`, `maintsignals.ts`, `poolerwait.ts`, `topquery.ts`, `freezelog.ts`,
`slru.ts`, `sizegap.ts` and the others). `deriveFindings` attaches the registry fields to every
`Finding` (via `meta(id)`) so:
- the deterministic report can show what/why/how inline (no LLM),
- the `narrate` LLM pass has grounded, cited facts to synthesize from (it must
  not invent thresholds - it cites these),
- the sync check can report each heuristic's `reviewed` vintage.

## Source index

- Supabase RLS Performance & Best Practices; Row Level Security; Query
  Optimization; Database Advisors.
- Supabase Compute & Disk; Manage Disk IOPS / Disk Throughput usage; High Disk
  I/O troubleshooting.
- Supabase Supavisor; Prisma troubleshooting; supavisor FAQ.
- Supabase Postgres Bloat (blog); High-CPU autovacuum troubleshooting; PG docs
  routine vacuuming.
- Supabase Auth Rate Limits; Auth Error Codes; JWT Signing Keys.
- Supabase Realtime Limits / Subscribing to DB Changes / Architecture.
- Supabase Network Restrictions / SSL Enforcement; PG docs pg_hba.conf.
- Supabase AI & Vectors (pgvector); pg_cron docs; Supabase Cron.
- PG docs hot standby (query conflicts, Administrator's Overview), monitoring-stats
  (`pg_stat_replication`, `pg_stat_database_conflicts`, wait events), runtime-config-replication,
  functions-admin (recovery information and control).
- Supabase GoTrue auth config (MFA / password policy / anonymous sign-ins / JWT).
- supabase/cli inspect SQL (github.com/supabase/cli apps/cli-go/internal/inspect);
  supabase/splinter (vendored splinter.sql).
- War stories: trigger.dev xmin-horizon; dev.to 2B-XID; GaryAustin1/RLS-
  Performance; supabase/supabase#39227.
