# pg-analyser

Supabase performance + health analysis tool. Fetches advisors, SQL diagnostics,
config, and metrics for a project and renders a self-contained HTML + PDF report.
Three source tiers: PAT-only (Management API + read-only SQL - zero DB
credentials), superuser `--db-url` (deep SQL: WAL-dir size, pg_hba, exact bloat,
amcheck integrity - AUGMENTS the PAT), and no-PAT (`--db-url` + Grafana alone).
The maximal-coverage fleet command is `full --all --db-config <json>` (PAT
enumerates + serves API/metrics; matched projects upgrade to superuser SQL).

## Stack

- Runtime: **Bun** + TypeScript (strict, `noUncheckedIndexedAccess`)
- Validation: **zod 4** - every external response is parsed at the boundary
- Lint/format: **biome 2**
- PDF: **headless Chromium** shelled out via `--print-to-pdf` (system binary discovered on PATH; no Playwright dep, so the compiled binary stays standalone)
- Tests: `bun test`

## Commands

| Command | Purpose |
|---|---|
| `bun run src/index.ts analyze --ref <ref>` | fetch all planes -> `analysis.json` |
| `bun run src/index.ts report <dir>` | `analysis.json` -> `report.html` (combined technical + business pyramid) |
| `bun run src/index.ts summary <dir>` | `analysis.json` -> `summary.html` (optional standalone plain-language one-pager) |
| `bun run src/index.ts pdf <dir>` | `analysis.json` -> `report.pdf` |
| `bun run src/index.ts narrate <dir>` | `analysis.json` -> `narrative.md` (LLM pass; needs `PG_ANALYSER_LLM_*`) |
| `bun run src/index.ts import-trends <dir> <file...>` | merge external CSV/JSON series into `analysis.trends` (vendor-neutral; no dashboard coupling) |
| `bun run src/index.ts diff <dirA> <dirB>` | findings delta + per-query (queryid) regressions between two runs |
| `bun run src/index.ts diff --ref <ref>` | same, over the two most recent history-store snapshots |
| `bun run src/index.ts check <dir> --fail-on <sev>` | CI gate: exit nonzero if findings breach the threshold (`--category`, `--new-since`) |
| `bun run src/index.ts bench --db-url <c> [-f x.sql\|-b tpcb-like]` | pgbench with methodology guardrails (client-saturation check, warmup + N runs, exact percentiles from `-l`, pg_settings snapshot) -> bench_runs in the history store. `--list` / `--show <id>` / `--compare <a> <b>` read it. Docs: docs/bench-design.md |
| `bun run src/index.ts full --ref <ref>` | analyze + report + pdf |
| `bun run src/index.ts full --ref <r1>,<r2> ...` / `--ref-file <f>` | audit a subset of projects -> combined org/project index (PAT-only). `--ref` repeatable + comma/space lists; `--ref-file` reads a .txt/.csv (ref-shaped tokens only) |
| `bun run src/index.ts full --all [--org <organization_id>]` | audit every project -> `index.html`. Projects whose ref matches a connstring (`--db-config` / `--db-url` / `PG_ANALYSER_DB_URL` / auto-loaded `pg-analyser.databases.json`) are AUTO-UPGRADED to the superuser SQL tier (PAT still serves API planes + metrics) - the maximal-coverage fleet command: `full --all --db-config <json> [--amcheck]` |
| `bun run src/index.ts alerts-init [--ref <ref>] [--dir <d>]` | generate the Prometheus alert pack; no PAT or database required |
| `bun run src/index.ts full --profile <file.json>` | no-PAT sweep: force-no-PAT + per-region Grafana + target DBs, all in one gitignored JSON -> per-DB reports + index. REPEATABLE: chain `--profile a.json --profile b.json` into ONE combined index, each DB keeping its own mode (PAT vs no-PAT) + Grafana + trend window |
| `bun run src/index.ts full --db-url <connstr>` | superuser SQL tier (augments the PAT, or SOLE source in no-PAT mode); repeatable / `--db-config <file>` for a multi-DB sweep |
| `bun run src/index.ts analyze --ref <ref> --db-url <c> --amcheck[ heap]` | opt-in data-integrity: `bt_index_check` on app B-tree indexes (light); `heap` adds `verify_heapam` (heavy). Superuser + amcheck-installed only; never CREATEs the extension |
| `bun run src/index.ts snapshot --ref <ref>` | collect + append to the SQLite history store (cron this) |
| `bun run src/index.ts export-prometheus <dir> [--ref <ref>]` | history store -> OpenMetrics for promtool backfill |
| `bun run src/index.ts scrape-init --ref <ref>` | write the (alternate) Prometheus+Grafana stack |
| `bun run check` | biome format + lint (write) |
| `bun run typecheck` | `tsc --noEmit` |
| `bun run check:alerts` | advisory warning unless PG_ANALYSER_ALERTS_STRICT=1: every heuristic alerted-or-excluded, every alert metric corpus-confirmed or declared |
| `bun run check:api` | assert endpoints still exist in the upstream OpenAPI spec |
| `bun run check:inspect` | warn when upstream CLI inspect SQL drifts from our derived baseline |
| `bun run check:lints` | warn when splinter lints drift from the src/lints.ts fix catalog |
| `bun run check:schemas` | warn when the app-schema denylist (src/appschema.ts) drifts from splinter.sql's unused_index exclusions |
| `bun run check:docurls` | warn when a finding's layered doc references (Supabase docUrl + Postgres/AWS refs + changelogUrl) 404 or redirect to a renamed path |
| `bun test` | run tests |
| `bun run build` | compile a standalone `pg-analyser` binary (`scripts/build.ts`; bakes the git commit into `--version` / `meta.sbperfVersion` and warns when run inside the checkout at another commit) |

PDF needs a system Chrome/Chromium on PATH (`chromium`, `google-chrome`, ...), a macOS app bundle (`/Applications` or `~/Applications`: Google Chrome, Chromium), or `PG_ANALYSER_CHROME=/path/to/chrome`. `analyze`/`report` need no browser. In a sweep a PDF failure is a warning (`- no PDF (...)` on the progress line), not a FAILED database: analysis.json and report.html are already written, and `pg-analyser pdf <dir>` renders it later.

## Auth

Set `SUPABASE_ACCESS_TOKEN` (Personal Access Token), or run `supabase login` and
pg-analyser reads `~/.supabase/access-token` automatically. Hits `api.supabase.com`
and the `<ref>.supabase.co` metrics endpoint (the monitoring_metrics secret,
with service_role fallback, auto-fetched with reveal=true and cached in memory;
scrape-init is the exception and writes it into its generated, gitignored
prometheus.yml). The `Transport` interface exists mainly
so tests can inject a fake; there is one impl (`DirectTransport`).

**No-PAT mode** (`collect(ref, null, ...)`): with NO PAT resolvable but a
superuser `--db-url` (or `PG_ANALYSER_DB_URL` / `pg-analyser.databases.json`), `collect`
runs transport-free - `loadConfigOptional()` returns null instead of throwing,
every Management-API plane is skipped (returns its fallback, one summary
collection note - NOT per-plane 401 spam), advisors come from the self-hosted
splinter lints (`collectSplinterLints` fills BOTH performance and security), SQL
from the injected `DirectSqlRunner`, trends from Grafana if `PG_ANALYSER_PROMETHEUS_*`
is set. `meta.managementApi=false` produces a `mode no-PAT` header chip and a
footer stating what was NOT collected (provisioning/backups/pooler/metrics/
analytics); there is no no-PAT top banner unless the DB is unreachable. This
is the no-PAT path (continued below).

**No-PAT SQL fill-ins** (the Management API only PROXIES Postgres for a subset
of planes, so a superuser `--db-url` reaches that data directly):
- **buckets** <- `storage.buckets` (`bucketList` query) - the same table the
  Storage API reads. Rendered, so no-PAT reports show the bucket inventory.
- **pgConfig** <- `pg_settings` (the GUC superset we already collect;
  `/config/database/postgres` is a subset). The report's "PG tuning params"
  section and findings (including statement_timeout_burst) read it.
  The `pgSettings` allowlist also feeds the static GUC-tuning findings
  (`configTuningFindings`): work_mem blast radius, maintenance_work_mem,
  checkpoint_completion_target, track_io_timing off and autovacuum freeze
  tuning. Unbounded
  statement/idle-in-transaction timeouts are handled in deriveFindings(), not
  configTuningFindings(). maintenance_work_mem is
  RAM-RELATIVE (Supabase tier-scales it, so a small value on a small instance
  is correct - only flagged when <3% of est RAM on a >=8GB box); lock_timeout=0
  is intentionally NOT flagged (a cluster-wide lock_timeout cancels legit waits).
- **WAL directory size** <- `pg_ls_waldir()` (`walDirSize` query, SUPERUSER-
  gated like hbaRules - the PAT read-only user is denied it). WAL lives on the
  data volume, so this is provisioned disk not in pg_database_size; shown in the
  infra section only. reclaimableDiskBytes deliberately excludes the pg_wal
  directory from the disk over-provisioning true-footprint calculation.
- **checksum failures** <- `pg_stat_database.checksum_failures` (`checksumFailures`
  query, BOTH modes, no extension). Nonzero = on-disk corruption caught by the
  checksum layer -> high finding `checksum_failure`. Rendered as a status row.
- **amcheck integrity** <- `bt_index_check` / `verify_heapam` (opt-in `--amcheck`;
  SUPERUSER + amcheck-installed only; never CREATEs it). Index check calls
  bt_index_check per app B-tree index (it RAISES on corruption, so a thrown
  error is the hit); the heavier heap check (verify_heapam, reads every page)
  is row-returning and gated behind `--amcheck heap`. -> high findings
  `index_corruption` / `heap_corruption`. NOTE (verified vs supabase/postgres
  supautils.conf): amcheck is BUNDLED on Supabase but in the "unsafe" set and
  NOT in `supautils.privileged_extensions`, so the regular `postgres` role
  cannot `CREATE EXTENSION amcheck` - only the true superuser (`supabase_admin`)
  can. The collect note names this so a user does not try it as `postgres` and
  get stuck. (pg_visibility is on the same blocklist, which is why
  `visibility_map_low` uses pg_class.relallvisible, not the extension.)
- **PITR proxy** <- `pg_stat_archiver` + `archive_mode` (`walArchiving` query).
  Positive when archive_mode on/always + archived_count>0 ("Continuous WAL
  archiving is active"); low finding `pitr_absent` when not. INFERENCE, not the
  add-on flag - keyed on archive_mode+count, NOT last_archived_time age (idle
  projects skip WAL backups even with PITR on). Gated to no-PAT so it never
  contradicts the authoritative `backups.pitr_enabled`.
- **pg_hba weak-auth** <- `pg_hba_file_rules` (`hbaRules` query, needs a TRUE
  superuser - `supabase_admin`, NOT the `postgres` role, verified vs the
  supabase/postgres image). Med finding `hba_weak_auth` when a trust/password/
  ident rule exists for a NON-loopback, non-replication address (a real auth
  bypass). NOT an SSL check: Supabase's standard pg_hba is all
  `host ... scram-sha-256` with TLS terminated at the proxy, so host-vs-hostssl
  is noise that matches every project (this was the retune after a real run).
  GATED to the superuser SQL tier in collect.ts (`runner.source === "superuser"`):
  the PAT read-only user (`supabase_read_only_user`) is always denied
  `pg_hba_file_rules` with 42501, so attempting it in PAT mode can never succeed
  and only spams a warn+note on every run. It runs whenever a superuser --db-url
  is present (no-PAT OR PAT+--db-url); a PAT alone never triggers it. The tier
  flag can't see the role INSIDE the connstring, so `rolePrivileges`
  (has_function_privilege on pg_hba_file_rules and pg_read_file) runs once
  after the preflight: a `postgres`-role --db-url skips hbaRules and the
  server-log tail/restart reads with ONE `sqlPrivileges` note naming the role
  (2026-11-23). pg_ls_logdir and pg_ls_waldir still run for it
  (pg_monitor). A failed or empty probe falls back to attempting both.
  Temporary read-only role (work-pg-analyser#16, emulated 2026-12-01 on
  `supabase/postgres:17.11.0.004`): a login role in `pg_monitor` +
  `pg_read_all_data` gets every SQL plane the `supabase_admin` run gets -
  all `pg_stat_statements` rows with full query text (147 of 147) - except
  `pg_hba_file_rules` (skipped with the `sqlPrivileges` note) and server-log
  reads (`pg_read_file`; that container logs to stderr, so log reads were
  unavailable to both roles and are untested here). The report footer then
  says "SQL over --db-url (not a superuser ...)" instead of "superuser SQL".
  Not checked: the grants and lifetime of a platform-issued temporary role;
  the emulated no-PAT run took 2.2 s, so expiry matters mainly for long
  `--all` sweeps.
- **Genuinely NOT reachable via SQL** (platform/infra, correctly left null/[]):
  service health, disk provisioning (size/IOPS/type), pooler CONFIG (Supavisor),
  GoTrue authConfig, network restrictions (cloud firewall), edge functions,
  api/function analytics (Logflare), node_exporter host + component metrics.

**Two settled design questions** (don't re-litigate):
- **Project display name in no-PAT**: NOT derivable via SQL - the friendly name
  is platform metadata, not stored in the DB. We auto-derive `ref` + `region`
  from the connstring (dbtargets.ts); `name` is optional in the profile and
  falls back to `ref`. Put `name` in the profile JSON only if you want the label.
- **changelogUrl is curated, NOT LLM-driven, on purpose**: the per-finding
  changelog links are hardcoded because an LLM picking changelog URLs would
  fabricate them - exactly what narrate's grounding forbids. Current curated set
  (all verified 200 against supabase.com/changelog): pg_graphql exposure lints
  (45329, lints.ts); connection findings direct_conn_high/connections_ceiling
  (32755, session-mode-6543 deprecation); network_restrictions_open (20522,
  Supavisor network restrictions); pg_cron cron_job_failing/pg_cron_review
  (19298, cron.job direct-update restriction); plus the auto-derived PG-release
  URL on pg_update_available. `test/heuristics.test.ts` asserts every
  changelogUrl matches the changelog/release URL shape. Expand the catalog to
  add coverage (find the entry at supabase.com/changelog, verify it 200s, wire
  it to the finding's heuristic); never make it dynamic. The `diff` command
  (run-to-run changelog) is likewise deterministic by design - a diff must be exact.

The no-PAT path: a DB connstring + optional Grafana cookie, no PAT -
equivalent to `supabase inspect db` plus ranked findings, splinter advisors, and
trends. `--all` still needs a PAT (it enumerates projects via the Management
API); the explicit `--db-url` / `pg-analyser.databases.json` sweep (`doAllDbs`) is the
no-PAT multi-DB path. The db-url SQL + splinter are drift-synced by
`check:inspect` + `check:lints` + `check:schemas` (all advisory) - this mode's
sync guarantee the way `check:api` is for PAT mode.

**Profile** (`--profile <file.json>`, `profile.ts`): the whole no-PAT
config in ONE gitignored JSON - `{ noPat, grafana: { hostTemplate, datasourceUid,
matcher, regions: { <region>: { cookie, uid?, host? } } }, databases: [...] }`.
`full --profile <f>` forces no-PAT (`profile.noPat`, default true), makes
`databases[]` the sweep targets, and always routes through `doAllDbs`.
**`--profile` is REPEATABLE**: chaining several profiles produces ONE combined
index, and each target carries its OWNING profile (`SweepTarget.profile`) so a
chained DB keeps its own mode, regional Grafana, and trend window. In a mixed
run (some PAT profiles, some no-PAT) the PAT still resolves for the PAT profiles
while `doAllDbs` passes a `null` transport per-target for the no-PAT ones - the
progress banner reads `mixed - PAT for N, no-PAT for M`. `PG_ANALYSER_NO_PAT` is
forced globally ONLY when EVERY chained profile is no-PAT (otherwise the PAT
profiles could not reach the Management API). Each
regional Grafana is a separate ALB (per-region session cookie), so trends are
resolved PER PROJECT: `regionFromConnstring` derives the region from the
connstring, `resolveGrafana` maps it to that region's host/uid/cookie (host from
`hostTemplate.{region}` or a per-region override), and only `{ref}` stays
templated in the matcher. A region absent from the map, a key that is not an AWS
region name, or an entry with no host/uid is a ConfigError before the sweep
(`grafanaProfileProblems`; until 2026-11-09 it was a collection note found
after the sweep line said ok). A database meant to run without trends goes in
a separate profile with no grafana block. `grafana.regions` is keyed by AWS region
ONLY - one Grafana target (host/uid/cookie) per region PER PROFILE, because the
key is the region string itself, not a (region, org) pair. Two databases that
share an AWS region but need DIFFERENT Grafana instances/cookies (e.g. two
customer orgs both in `ap-southeast-1`) can't both live under one
`regions.ap-southeast-1` entry in a single profile - the second write just
overwrites the first (or is a duplicate-key error, depending on your JSON
tooling). Split them into separate profile files instead (one profile per
distinct Grafana target, even if the region string repeats across files) and
chain them with repeated `--profile` flags - `SweepTarget.profile` keeps each
target's Grafana resolution scoped to its OWNING profile, so the same region
string in two files never collides. Runnable example of the split:
`pg-analyser.org-a.profile.example.json` + `pg-analyser.org-b.profile.example.json`
(both keyed on `ap-southeast-1`, different cookies). Nothing internal is baked into the repo:
hosts, UIDs, cookies and connstrings all live in the gitignored profile
(`pg-analyser.profile.json` / `pg-analyser.*.profile.json`; keep `.example`). Supersedes
`pg-analyser.databases.json` for the multi-org case (it's a superset); overlays are a
separate presentation layer and untouched.

### SQL tiers (PAT vs superuser)

SQL diagnostics run through a `SqlRunner` (`sqlrunner.ts`):
- **PAT (default)** - `ManagementSqlRunner` -> the read-only SQL endpoint
  (`supabase_read_only_user`). No password; audits a project you only
  have a PAT for.
- **Superuser (`--db-url` or `PG_ANALYSER_DB_URL`)** - `DirectSqlRunner` runs each
  query directly over a Postgres connstring (e.g. Supabase's `supabase_admin`
  pooler connstring, or ANY Postgres) via `Bun.SQL` (`prepare:false` for
  transaction-pooler safety). Full access: real inspect, all schemas, multiple/
  non-Supabase DBs, and can `pg_stat_statements_reset()` to window queries.
  AUGMENTS the PAT when one is present (API planes + metrics still use the PAT
  transport). With NO PAT it is the SOLE data source - see "No-PAT mode" above.
  The connstring is a secret - read from flag/env, never written to
  analysis.json (only `meta.sqlSource`).

## Architecture (bounded contexts)

```
src/
  config.ts      zod env -> Config (access token)
  log.ts         zero-dep structured logger (NOT pino - worker-thread
                 transports don't survive `bun build --compile`). stderr only
                 (stdout reserved for report/JSON); PG_ANALYSER_LOG_LEVEL +
                 PG_ANALYSER_LOG=json; .child() binds fields, .time() emits
                 durationMs. collect() logs per-plane timing + a summary and
                 records meta.collectionMs (shown in the report header).
                 collect() takes opts.logger (defaults to the process `log`);
                 multi-project sweeps (doAllDbs/doAll) inject a warn-floor
                 logger via sweepLogger() so routine per-plane INFO doesn't
                 clutter the progress bar - an explicit PG_ANALYSER_LOG_LEVEL wins.
                 bindProgress() lets the makeProgress bar and the logger
                 cooperate on a TTY: the sink erases the bar's un-terminated
                 line before each log line and repaints after, so WARN/ERROR
                 never smear the animation. A missing OPTIONAL relation/schema
                 (pg_cron/storage/auth on a DB that lacks it) is logged as a
                 debug "plane absent", not a warn, and records NO collection
                 note for that expected absence.
  apikeys.ts     apiKeysPath (reveal=true) + metricsSecretKey (monitoring_metrics
                 preferred, service_role fallback) shared by transport + scraper
  dataapi.ts     Data API surface (work-pg-analyser#15): fetchDataApiUsage (7
                 one-day /analytics/endpoints/logs queries, one retry each; any
                 window failing twice fails the plane, never a partial history),
                 dataApiSurface + dataApiFindings (exposed / unused / names with
                 no success: existing ones answering 401/403, unknown ones 404,
                 finding at >= 10). Exposed schemas come from Management.postgrestSchemas
                 (no PAT: Supabase's default assumed and said in the finding),
                 whose zod schema keeps db_schema only: the endpoint also returns
                 the legacy JWT secret, never store or print that response.
  transport.ts   Transport interface + DirectTransport (auth + retry). fetchRetry
                 times out EACH attempt via AbortSignal.timeout:
                 PG_ANALYSER_HTTP_TIMEOUT_MS, default 120000, 0 disables (Bun's
                 fetch documents no timeout; measured 1.3.14: a silent socket
                 rejects after 300s). A timeout is not retried. Retry-After is
                 honoured up to 30s (longer -> normal backoff), and a retried
                 response's body is cancelled so the socket is released.
  management.ts  typed, zod-parsed Management API wrapper (incl. diskAutoscale +
                 orgEntitlements for the disk over-provisioning context)
  sqlrunner.ts   SQL execution tiers behind one interface: ManagementSqlRunner
                 (PAT read-only runner, default) + DirectSqlRunner (superuser
                 --db-url via Bun.SQL - full access, any/multiple PG). collect
                 injects one; meta.sqlSource records which. Connstring NEVER stored.
                 ManagementSqlRunner caps queries in flight at 6
                 (PG_ANALYSER_SQL_CONCURRENCY): each read-only call opens a
                 connection, and ~55 at once exhausted a 60-connection instance
                 (53300) on 2026-12-01; same wall time (~60 s) after the cap.
                 collect probes server_version_num when the pgSettings plane
                 fails, so version-gated planes (checkpointer, jit, pg_stat_io)
                 never fall back to version 0.
  splinter.ts    self-hosted Performance Advisor: runs the vendored splinter.sql
                 (src/splinter.sql, Apache-2.0) over a superuser --db-url via
                 the simple-query protocol, as a fallback when the hosted
                 advisors/performance endpoint 400s (the 42601 lint bug).
  dbtargets.ts   multi-DB: parse repeatable --db-url + --db-config (gitignored
                 pg-analyser.databases.json); refFromConnstring auto-derives the
                 Supabase ref (pooler role.ref / db.<ref> host). `full` sweeps
                 targets -> per-DB reports + index; `snapshot` records each.
                 singleTargetFor: with a single --ref, analyze/snapshot/full
                 refuse a lone target whose derived or configured ref differs
                 (an ambient .env connstring once filed another project's SQL
                 under --ref); a connstring with no derivable ref takes --ref
                 and passes; multi-ref runs never use a lone target.
  sql.ts         the perf query set - superset of `supabase inspect db`:
                 pg_stat_statements (by time + calls, WITH queryid for cross-
                 snapshot query identity that powers `diff`; PLUS queryIoStats -
                 per-query temp-file spill / disk-read miss / latency variance),
                 index-stats, bloat, extension inventory (+ pgvector ANN-index
                 health, pg_cron nudge), traffic-profile, threshold-aware vacuum,
                 txid wraparound, replication slots, role-stats, point-in-time
                 locks/blocking/long-running/idle-in-txn, cache-hit (volume-
                 gated) + stats-reset age, RLS audit, auth adoption (authAudit +
                 separate authMfa), pg_cron job-run health (cronJobs). Health-
                 check expansion (2026-07) added: checksumFailures
                 (pg_stat_database checksum corruption), walDirSize
                 (pg_ls_waldir, superuser), fkUnindexed (FK columns with no
                 covering index - leading-prefix check), invalidIndexes (failed
                 CONCURRENTLY builds), multixactWraparound (relminmxid's own 2B
                 ceiling, companion to txid), neverVacuumed (tables autovacuum
                 never touched), topByWal (pg_stat_statements.wal_bytes write-
                 amplification attribution), visibilityMap (relallvisible/relpages
                 index-only-scan readiness), publicSchemaCreate (PUBLIC CREATE on
                 schema public via aclexplode), and amcheck targets
                 (btreeIndexTargets + amcheckHeap, opt-in). Coverage adds
                 (2026-07): unloggedTables (relpersistence='u' in app schemas -
                 not crash-safe, truncated on failover; both tiers) and
                 indexAdvisor (Supabase's index_advisor run server-side via
                 LATERAL over the top-N heavy pg_stat_statements entries -
                 concrete CREATE INDEX DDL; superuser tier AND index_advisor +
                 hypopg already installed, gated like bloatExact, pg-analyser never
                 CREATEs them). Incident-class expansion (2026-08-11, each
                 grounded in a measured incident on a live self-hosted pgvector
                 DB): vectorIndexes (EXISTING hnsw/ivfflat inventory with index-
                 vs-table-vs-db size economics + index definition, feeding
                 vector_index_economics halfvec-candidate finding; inverse of
                 unindexedVectors), plus three pure pgss-text heuristics
                 (filtered_vector_query, queue_poll_pressure, recursive_cte_heavy)
                 and version-gated planes ioByBackend (pg_stat_io, PG16+;
                 rel_* context split + PG18 *_blocks variant, read by
                 iostats.ts: client_backend_writes_high and the cache_hit_low
                 evidence; `bgwriter` = pg_stat_bgwriter maxwritten_clean), jitTopStatements (pgss jit_* fields,
                 PG15+, feeding jit_overhead) and checkpointer/checkpointerPre17
                 (counters moved pg_stat_bgwriter -> pg_stat_checkpointer in
                 PG17; both alias one shape; feeds checkpoint_pressure_counters,
                 the fallback for the trends-based checkpoint_pressure: that one
                 fits only trend points after the counters' stats_reset, and the
                 counters finding fires when that segment is too short to
                 trust). Same 2026-08-11 batch:
                 pgssSchema probe + withPgssSchema rewrite (self-hosted pgss
                 lives in `public`, not `extensions` - without the probe every
                 pgss plane silently empties via safe()'s expected-absence). Wraparound forensics (2026-08) adds FOUR holder
                 planes: replicationSlots, preparedXacts (2PC xid horizon),
                 xminHolders (pg_stat_activity backends; pg_stat_activity's own
                 permissions govern query visibility, not SQL-side masking),
                 replicationXmin (standby hot_standby_feedback).
                 databaseFreezeAge is separate and uses XID_CEILING =
                 2^31 - 1,000,000 (2146483648), not 2^31.
                 antiWraparoundVacuums records mitigation already in flight.
                 Also freezeLog (pg_read_file server-log warnings, freezelog.ts).
                 All are READ-ONLY SELECT queries. Remediation mentions DROP
                 REPLICATION SLOT, ROLLBACK PREPARED, pg_terminate_backend for
                 the user to execute - pg-analyser never writes. The auth/
                 cron/queryIoStats queries run in BOTH modes (pure SQL) - part of
                 keeping no-PAT at feature parity with PAT. bloat carries a 10MB
                 table-size floor (the pg_stats estimator throws absurd bloat_x
                 on tiny tables - pure noise). biggestTables also returns
                 total_bytes/index_bytes (for storage attribution). bloatExact
                 (pgstattuple_approx) is EXACT reclaimable space, run only when
                 the extension is already installed + superuser SQL (collect.ts
                 gates it; pg-analyser never CREATEs an extension - that's a write);
                 findings prefer it over the estimate, else label the estimate.
                 tableIoStats (pg_statio_user_tables) is per-table IO
                 attribution - heap/idx/TOAST blocks read-from-disk vs cache-hit
                 ratios; pg-analyser-ORIGINAL (no upstream inspect equivalent), the
                 layer the GLOBAL cache-hit ratio lacks. A low toast_hit_pct +
                 high toast_blks_read is de-toasting an out-of-line column from
                 disk every scan (the large-blob / large-vector IO trap) ->
                 finding `toast_cache_cold`. biggestTables isolates toast_bytes
                 (pg_total_relation_size(reltoastrelid)) so a TOAST-dominated
                 table is visible. unindexedVectors carries dimension
                 (atttypmod) + storage strategy (attstorage) + an out_of_line
                 flag (EXTENDED vectors >~500 dims are TOASTed).
                 The app-object-inventory queries (index-stats, duplicate-
                 indexes, seq-scan-heavy, table-io-stats) exclude Postgres-
                 internal + Supabase-managed schemas IN SQL via `NON_APP_SCHEMAS_SQL` (appschema.ts,
                 the same denylist findings/narrate scope by), so a project with
                 many managed (e.g. `auth`) indexes can't crowd the user's own
                 out of the row cap - a real bug seen in the field: 27 auth + 3
                 public indexes hit the LIMIT 30 and hid 7 unused public indexes
                 the advisor did flag. rlsUnindexed deliberately does NOT exclude
                 `storage` (bucket-access RLS policies are user-authored).
  metrics.ts     Prometheus text parser (collect captures
                 the FULL scrape, nothing curated; the HTML shows
                 only endpoint availability + parsed sample count)
  collect.ts     orchestrate all planes -> validated Analysis (per-source errors
                 captured); captures the COMPLETE metrics corpus (334 TYPE lines
                 (298 unique families) in the 2026-11-30 live capture
                 families, no curation) - the corpus is the product. Short-
                 circuits DB-dependent planes for a non-serving project: a PAT-
                 mode project whose status != ACTIVE_HEALTHY (paused/INACTIVE/
                 coming-up) has no live DB or metrics endpoint, so every SQL
                 query 544s (connection timeout) and no metrics secret key is fetched.
                 dbServing (`!project || status==="ACTIVE_HEALTHY"`) gates all
                 SQL, the metrics scrape, and the five Management planes that
                 proxy live services (health/diskUtil/upgrade/sslEnforcement/
                 buckets, via `mgmtLive`), recording ONE `database` note instead
                 of ~24 per-plane warns (and dropping a ~16s run to ~2s). Static
                 platform-metadata planes (disk/pgConfig/pooler/backups/
                 authConfig/network-restrictions/functions/advisors/apiCounts)
                 still run - they work on a paused project. functionStats is
                 also gated on dbServing, so a paused project makes no
                 per-function analytics calls and records the single database
                 note. No-PAT superuser mode
                 keeps dbServing true (the --db-url points at a live DB). Also
                 fetches diskAutoscale (grow-only policy) + resolves the org
                 `instances.disk_modifications` entitlement (organizations() ->
                 slug -> orgEntitlements(); PAT-only, -> disk.modifiable), and
                 runs the opt-in amcheck integrity block (superuser + amcheck
                 installed): per-index bt_index_check (thrown error = corruption
                 hit) + optional verify_heapam under --amcheck heap.
  check.ts       CI gate: evaluateGate turns deriveFindings into a pass/fail by
                 severity (--fail-on), optional --category scope + --new-since
                 baseline (gate only on NEWLY-appeared findings). CLI exits 1 on
                 breach. Pure; reuses deriveFindings + diff so the gate sees
                 exactly what the report ranks.
  diff.ts        computeDiff(baseline, current): findings appeared/resolved/
                 severity-changed (keyed on a number-normalized title so a moved
                 value isn't a spurious resolve+appear pair) + query regressions
                 matched by pg_stat_statements queryid (>=1.5x mean-exec-time =
                 regression; the WINDOW mean between the runs, not the
                 cumulative mean, when counters are comparable - diffwindow.ts:
                 delta calls/total/blocks read, idle statements, reset
                 fallback) + headline scalar deltas. renderDiffText for CLI.
  statswindow.ts per-family stats windows and caveats (work-pg-analyser#47):
                 tableWindow (exact from pg_stat_database.stats_reset, else
                 the pgss age marked inexact), stmtWindowDays, ioWindowDays
                 (pg_stat_bgwriter.stats_reset); tableCaveat / stmtCaveat /
                 ioCaveat feed table-, pgss- and pg_stat_io-based findings.
  bloatnote.ts   table_bloat evidence: n_dead_tup + dropped columns and what
                 they mean for the fix (vacuum vs rewrite; on server_version
                 >= 19 also the built-in REPACK (CONCURRENTLY)), plus the
                 heap/TOAST split of a measured row.
  heuristics.ts  evergreen THRESHOLDS + per-finding metadata (whyItMatters,
                 howToVerify, remediation, optional sql, docUrl) attached to each
                 Finding by meta(); the deterministic report's what/why/how/verify.
  lints.ts       per-splinter-lint fix catalog keyed by bare lint name ->
                 {plainTitle, whatToDo, sql?, howToVerify}; makes advisor findings
                 a one-stop shop (concrete fix, not "go to the Advisor"). Kept in
                 sync with splinter.sql by scripts/check-lints-drift.ts.
  appschema.ts   isAppSchema()/appRows(): decides which schemas are the USER's
                 tables vs Postgres-internal / Supabase-managed. `NON_APP_SCHEMAS`
                 mirrors the exclusion set in splinter.sql's unused_index lint, so
                 findings.ts and the narrate digest scope index/RLS/vacuum signals
                 to the SAME objects the advisor does - never flagging a managed
                 index (e.g. `auth`), never missing a custom app schema (e.g.
                 `app1`). Replaced the old `schema==="public"` heuristic that
                 silently under-reported every project not living in `public`.
                 Fail-open (an unknown schema is treated as app). Drift-synced to
                 splinter.sql by scripts/check-schemas-drift.ts (superset
                 invariant: NON_APP_SCHEMAS must contain every schema splinter
                 excludes; extras are fine). Also exports `NON_APP_SCHEMAS_SQL`
                 (the denylist as a SQL `IN (...)` fragment) so the sql.ts
                 inventory queries apply the SAME scope server-side.
  (security)     collect also pulls three security-config Management planes -
                 config/auth (GoTrue: MFA/password/signup/anon/jwt_exp),
                 network-restrictions (DB IP allowlist), ssl-enforcement - into
                 analysis.security (null in no-PAT mode). findings.ts's
                 securityConfigFindings() turns these into pg-analyser-ORIGINAL
                 Security findings (network open to any IP, SSL off, email auto-
                 confirm, no MFA, weak password policy, anon sign-ins, long JWT) -
                 the first Security findings that aren't advisor-lint passthrough.
                 Field names verified against the live OpenAPI spec; endpoints
                 registered in check-api-drift.
  findings.ts    deriveFindings/derivePositives: the deterministic ranking pass.
                 Turns the raw Analysis (advisors + SQL + metrics + trends) into
                 ordered Finding[] (Performance/Security/Capacity, high/med/low)
                 and Positive[] ("what's looking good"), each enriched by meta()
                 from heuristics.ts. Includes the phase-2 tuning findings and the
                 TREND-DRIVEN capacity suggestions (disk/CPU/memory projections),
                 all data-aware via trendstats.sufficient() so a 2-point store
                 series never claims "sustained over 30d". Also: storage
                 attribution (largest table as a share of DB size, index-heavy
                 tables capped worst-first) so the disk story names its dominant
                 consumer; and a churn link - writeTargets() matches high-
                 frequency UPDATE/DELETE statements to a bloated/dead-tuple table
                 and annotates the bloat finding with the likely cause (e.g. a
                 hot counter update), the cross-cutting read the cards lack.
                 SQL-derived index/RLS findings + positives scope via appRows
                 (application schemas), NOT `public` only. The unused/duplicate
                 index SQL findings are FALLBACKS: suppressed when the advisor's
                 own `unused_index`/`duplicate_index` lint already fired (the
                 advisor's richer catalogued card wins), so the same objects are
                 never reported twice. The "No unused indexes" positive is
                 likewise gated on the advisor not having reported any. The
                 fk_unindexed finding is likewise suppressed when the advisor's
                 unindexed_foreign_keys lint fired. Health-check expansion
                 findings (2026-07): disk_oversized (over-provisioned volume
                 downsize candidate - the disk analogue of cpu_oversized, with
                 true-footprint = used minus reclaimable, gated on a min-waste
                 floor so tiny volumes never trip it; enriched with the
                 disk_modifications entitlement + grow-only autoscale note),
                 checksum_failure, index_corruption/heap_corruption (amcheck),
                 fk_unindexed, invalid_index, multixact_wraparound,
                 never_autovacuumed, wal_heavy_statement, visibility_map_low,
                 public_schema_create, top_query_db_time (the single statement
                 with the largest share of total exec time - wires the dead
                 topQueryDbTimePct threshold; attribution/low by default, med
                 on real per-call cost over >= 10 calls OR on share >=3x the
                 threshold plus >=600s total time; src/topquery.ts),
                 query_disk_reads_high (per-query cache-miss - the complement to
                 the global cache-hit ratio), public_bucket (public storage
                 bucket, Security awareness), unlogged_table (durability),
                 index_advisor_rec (exact CREATE INDEX from index_advisor;
                 managed-schema DDL dropped, evidence quotes calls + mean ms).
                 Review pass (2026-09-03): stale_table_stats gates on "0 live
                 rows and no vacuum/analyze on record"; never_autovacuumed and
                 stale_table_stats name the stats window; bloat_estimate_suspect
                 divides heap bytes only; autovacuum_overdue is app-scoped with
                 a 1000 dead-row floor; seq_scan_heavy has a 100-scan floor;
                 rls_self_reference is split into the recursing shapes (high)
                 and rls_self_reference_latent (low) - see the 2026-09-03
                 verified facts for the measured conditions.
                 Review pass (2026-09-09): pgvector_unindexed skips
                 dimensionless columns unless a distance query touches the
                 table; rls_col_unindexed dedups FK-lead columns, requires an
                 index-servable compare shape and a catalog row floor;
                 statement cards are dated against the cron run log
                 (cronHistoricalNote); cron_statement_timeout_off is new;
                 storage_concentration quotes est_rows over a reset counter;
                 disk_expanded lists every step - see the 2026-09-09 verified
                 facts.
                 Wraparound forensics (2026-08) adds SEVEN new findings:
                 txid_wraparound (table/database-attributed, escalates to high
                 when a holder is present; title states writes are refused at
                 <=3M remaining), xmin_horizon_blocked (worst non-prepared
                 holder by age), prepared_xact_old (per-2PC high/med by holder
                 age), replication_slot_lost (wal_status='lost'), wraparound_log_warning
                 (Postgres server-log evidence), wraparound_projected (days to
                 ceiling from trends), freeze_blocked_no_holder (no explaining
                 xmin when age is blocked, corruption risk). Also configTuningFindings
                 (exported fn) for static GUC sanity: autovacuum_freeze_max_age
                 (freeze readiness context) + work_mem/maintenance_work_mem
                 RAM-relative/checkpoint_completion/track_io_timing. Unbounded
                 statement/idle-in-transaction timeouts live in deriveFindings().
                 gucBytes()
                 converts pg_settings value+unit to bytes for memory checks.
  trendstats.ts  trend-analysis primitives (slope/growth, sustained-fraction,
                 peak, linear projection) behind sufficient() gating; the shapes
                 the capacity findings + trend-health positives reason over.
  rls.ts         isUnwrappedAuth: flags an RLS policy that calls auth.uid()/
                 jwt()/role() WITHOUT a scalar sub-select wrapper (per-row re-eval
                 -> the 94-99% latency win from wrapping). Case-insensitive to
                 match how Postgres stores a wrapped policy back.
  report/render  Analysis -> self-contained HTML: a technical + business audit
                 pyramid (verdict + deterministic/LLM Executive summary ->
                 Resource snapshot 30-day charts -> Healthy observations ->
                 Findings as observation/Why it matters/Fix/Verify -> Evidence
                 drill-down). fillTrendsFromStore joins
                 the history store on every render path (report/pdf/emitReport).
                 The Resource snapshot labels its provenance via meta.trendSource
                 (prometheus/store/import - set by collect for Grafana, by
                 fillTrendsFromStore for the store, by import-trends) and, when
                 an infra source yields no EBS burst-balance panels, notes those
                 are CloudWatch-only (not on the metrics endpoint / store) so a
                 missing panel isn't misread as healthy.
                 render(a,{narrative}) embeds the narrative; renderNarrativePage
                 is the standalone narrative.html.
  report/sweepsections  drill-downs for the 2026-12-03 detector planes
                 (work-pg-analyser#61): collation, corruptionlog,
                 configstate, sizegap, slru. Each renders only when a finding
                 anchored at its id exists (several planes - pg_stat_slru, the
                 size gap, the config state - have rows on every healthy
                 server) and its planes hold rows; the detectors' anchors point
                 at these ids (collation.ts, corruptionlog.ts, configstate.ts,
                 sizegap.ts, slru.ts). render.ts lends it `drill`, sqlTable,
                 esc and bytes (no import cycle) and lists the ids in
                 NAV_GROUPS; not in HIDEABLE_SECTIONS, like lockcapacity.
  ../extensions/ pg-analyser.pi.ts - pi tool wrapper (analyze/full/report/pdf/summary
                 + narrate_prompt/narrate_import copy-paste round-trip, pi as LLM).
  report/markdown minimal, HTML-escaping Markdown->HTML for the narrate subset
                 (headings/lists/bold/code/fenced/links); NOT a general parser
  brand.ts       report branding: Supabase default (official mark + green) +
                 loadBrand precedence (--brand > PG_ANALYSER_BRAND > ./pg-analyser.brand.json
                 > default); partial-override merge, logoPath/faviconPath inlined.
                 render(a,{brand}) / renderSummary/Index/NarrativePage(...,brand)
                 apply the favicon, header logo, and --accent/--link colours.
                 pg-analyser.brand.json is gitignored (the tracked example is
                 sbperf.brand.json.example).
  overlay.ts     ref-keyed review overlay (hide drill sections + append markdown
                 notes), loaded with loadBrand-style precedence (--overlay >
                 PG_ANALYSER_OVERLAY > ./pg-analyser.overlays/<ref>.json >
                 ./sbperf.overlays/<ref>.json > ~/.pg-analyser/overlays/<ref>.json >
                 ~/.sbperf/overlays/<ref>.json > empty) and merged at render
                 time via the drill() choke-point. Presentation-only: never
                 touches analysis.json or the narrate input. Hideable ids are
                 the HIDEABLE_SECTIONS allowlist, not every drill() id.
                 Overlays gitignored (keep
                 .example).
  report/pdf     HTML -> PDF via headless Chromium --print-to-pdf (no Playwright
                 dep; system Chrome discovered on PATH or PG_ANALYSER_CHROME).
                 --generate-pdf-document-outline turns the group h1 / section h2
                 headings into PDF bookmarks; the print-only contents page
                 (nav.ptoc, same navGroups() data as the sidebar) gives
                 clickable internal links, each `Title (count) ..... page` with a
                 dot leader. Chromium has no target-counter(), so htmlToPdf
                 renders twice: pass 1 prints empty page slots, pdfpages.ts
                 maps the PDF's named destinations to page numbers (pure TS,
                 no deps), fillContentsPages() injects them and the page is
                 re-printed until no entry moves (cap 3 passes; usually 2).
                 Parse failure or a failed later pass logs a warning and keeps
                 the numberless PDF; it never fails the PDF.
  narrate.ts     LLM pass over the corpus + enriched findings -> narrative.md.
                 Grounded: hands the model the ranked findings (with catalogued
                 remediation + doc URL), positives, and a BOUNDED evidence digest
                 (not the whole corpus); system prompt forbids inventing facts.
                 OpenAI-compatible client (OpenAI / local llama-server / ...),
                 injectable for tests; PG_ANALYSER_LLM_BASE_URL + _MODEL (+ _API_KEY).
                 buildNarrativeInput is the SOLE digest projection (feeds both
                 the direct-LLM path and the `narrate --print-prompt` pi round-
                 trip). Evidence carries: query outliers/frequent/IO, biggest
                 tables, NAMED unused indexes (unusedIndexesTop), dead-tuple /
                 autovacuum lag, per-table write profile, outdated extensions,
                 connections, roles, trends. Index/RLS/dead-tuple/write-profile
                 rows are scoped app-only (appRows / schema-prefix) - see the
                 Conventions note on app scoping; the collected report
                 evidence uses per-query scoping: the main index/IO queries
                 exclude managed schemas, while biggestTables, bloat, traffic
                 and RLS drill-downs can include them.
  sync.ts        on-by-default soft-fail upstream sync check -> analysis.sync:
                 catalog vintage/age + vendored splinter.sql vs upstream hash;
                 logged and persisted, deliberately not rendered in the report.
                 --no-sync-check to skip.
  freezelog.ts   Pure server-log parser for Postgres freeze warnings (2026-08).
                 parseFreezeLog: reads pg_read_file output, extracts must-vacuum-within
                 intervals + oldest-xmin warnings + anti-wraparound vacuum events,
                 returns null if no evidence or on collection error. Bounded sampling
                 of matching lines for evidence. No side effects; superuser
                 only (pg_ls_logdir/pg_read_file are denied to the PAT tier).
  restartlog.ts  Pure server-log restart classifier (2026-10-01) ->
                 analysis.sql.restartLog. Pairs each startup line with the stop
                 before it (30 min) and classifies: clean / clean_stop_unseen /
                 stop_cut_off_clean_start / stop_cut_off_recovered / crash /
                 crash_start_unseen (a postmaster child-crash line with no
                 start line after it in the text: `startup` null, `at` = the
                 crash line; work-pg-analyser#62). Startup lines are grouped
                 into one restart only within 2 min AND with no crash line
                 between them AND no repeated line kind, so crash loops
                 seconds apart stay separate restarts; the restart_crash_
                 recovery card text lives in restartlog.ts (crashRecoveryCard).
                 Sorts by timestamp; converts a numeric log offset ("+08") to
                 UTC. Timestamps + enums only, newest 20 kept, plus the UTC
                 coverage of every matched line as contiguous segments (a gap
                 over 6 h splits; newest 8 kept) - one from-to span had
                 claimed seven months off 74 MB of rotated files on a
                 project that restarted inside that span. Input: collect.ts reads
                 the newest 10 log-directory entries (.gz rotations among them are dropped after the listing, so fewer may be read) newest-first in 16 MB windows
                 through logGrepQuery (filtered server-side, so only stop/start/
                 checkpoint lines cross the wire), up to 256 MB (~78 h at a
                 measured 3.29 MB/h); falls back to the lock-wave tails. .gz
                 rotations are unreadable over SQL. Feeds restart_shutdown_
                 cut_off, restart_crash_recovery, the all-clean positive and a
                 "No restart in the scanned server log (span)" line. Verified
                 end to end on a local PG 18.6 cluster (clean + immediate stop).
  (2026-12-03)   Support-sweep detector modules, each a pure finding builder
                 wired by one call in deriveFindings (facts under "2026-12-03
                 additions"): collation.ts collation_version_mismatch;
                 corruptionlog.ts server_log_corruption_signature (third
                 logGrepQuery alternative); locktable.ts lock_table_headroom /
                 lock_table_exhausted / pred_lock_headroom (drill
                 #lockcapacity); configstate.ts config_pending_restart /
                 config_file_errors / config_sized_params_default; sizegap.ts
                 db_size_unaccounted + table_bloat rewrite headroom;
                 maintsignals.ts + maintsql.ts autovacuum_disabled_table /
                 session_timeout_broad / notify_queue_filling; rolesignals.ts +
                 managedroles.ts privileged_custom_role /
                 cron_job_unusual_owner / extension_table_anon_writable
                 (SERVICE_SQL now labels Data API, Realtime and every other
                 role by name); slru.ts multixact_slru_misses; restartlog.ts
                 crash attribution; replicas.ts replica_replay_lag /
                 replica_replay_stalled / replica_recovery_conflicts /
                 replica_settings_diverge / replica_hot_standby_params_low
                 (repeatable --replica-db-url, analyze and single-database
                 full only, connstring never stored); diskthroughput.ts
                 disk_throughput_high; freezelog.ts now owns
                 wraparound_log_warning.
  vectorshapes.ts pgvector findings from collected data (2026-12-04): the pure
                 text matcher `noIndexShapes` (MATERIALIZED CTE / keyword-less
                 CTE read twice / OFFSET subquery / ORDER BY a constant minus
                 the distance, also through a subquery or CTE alias), then
                 `vector_query_no_index_shape`, `hnsw_partial_never_scanned` and
                 the `filtered_vector_query` finding (moved here from findings.ts,
                 now with the version-gated iterative-scan advice), returned by
                 `vectorShapeFindings` and wired by one call. Reads
                 `vectorStatements` (own plane: 1000-char text, blocks per call;
                 the 160-char top-N planes are the fallback) and
                 `vectorIndexes`. Facts: "2026-12-04 additions".
  store.ts       SQLite history store (bun:sqlite): `snapshot` appends full
                 Analysis + denormalized metric_samples/sql_scalars; keyed by
                 ref at ~/.pg-analyser/history.db; prune to retention. Also holds
                 bench_runs (pg-analyser bench history; independent of snapshots)
  bench.ts       `bench` - pgbench wrapper with methodology guardrails: binary
                 discovery via PG_ANALYSER_PGBENCH/PATH (findChrome-style), client
                 load preflight + mid-run taint detection, warmup + N measured
                 runs with tps-spread stability check, exact p50/p95/p99 parsed
                 from the -l per-transaction log (field 3 = microseconds;
                 skipped/failed counted separately), pg_settings snapshot per
                 run (--compare diffs GUCs next to the perf delta), optional
                 --reset-stats (superuser, soft-fail). Pure helpers (log
                 parser, percentiles, spread, guc diff) unit-tested; live
                 pgbench runs are manual-verification only, like Chromium PDF
  trends.ts      pure computeTrends: gauges (1 pt/snapshot) + counter-derived
                 rates (CPU util %, IOPS, throughput) across >=2 snapshots, with
                 read-time downsampling to ~300 pts/panel (Grafana-style). It
                 loads all unpruned snapshots for the ref; --trend-days and
                 auto-scoping re-queries belong to the Prometheus path, not this
                 store path.
  prometheus.ts  optional trend panels pulled from a Prometheus/Grafana that
                 scrapes the metrics endpoint (--prometheus[-token|-cookie|
                 -matcher]); scoped to one project ref. Alternate trend source to
                 the store; `report` prefers --prometheus when both exist.
  profile.ts     --profile <file.json>: the whole no-PAT profile config in
                 one gitignored JSON (force-no-PAT + region-mapped Grafana creds,
                 per-region ALB cookie, + target databases). resolveGrafana maps
                 each project's region (from its connstring) to that region's
                 host/uid/cookie; full --profile sweeps databases[] via doAllDbs.
                 --profile is REPEATABLE: chained profiles -> one combined
                 index, each SweepTarget carrying its owning profile so per-DB
                 mode (PAT/no-PAT) + Grafana + trendDays are preserved.
  promexport.ts  history store -> OpenMetrics (timestamped) for `export-prometheus`;
                 promtool backfills a Prometheus TSDB -> retroactive Grafana
  scraper.ts     generate a going-forward Prometheus+Grafana stack (alternate
                 trend source; `report` prefers --prometheus over the store);
                 also emits + mounts the alerts.ts rule pack
  alerts.ts      Prometheus alerting rules generated from the SAME catalogue that
                 ranks findings. A finding earns a rule only if its signal is
                 already a buildPanels() panel AND its threshold survives a
                 PromQL range window; every non-alerted heuristic needs a
                 per-id EXCLUSIONS entry so unclassifiedHeuristics() stays
                 empty. PLANE_EXCLUSIONS documents the plane-level reason but
                 does not replace that entry. File writing lives in
                 index.ts doAlertsInit and scraper.ts writeScraper.
                 Docs: docs/alerts.md
  importtrends.ts vendor-neutral trend import: parse external CSV (wide: time +
                 series columns, "Title [unit]" headers) / JSON (TrendSeries[] or
                 {t,v}/[t,v] points; ISO or epoch s/ms) -> merge into
                 analysis.trends (same-title replaces). For bringing your own
                 30-day history (e.g. a Grafana CSV export) into the report
                 WITHOUT coupling the public tool to any dashboard.
  index.ts       CLI
```

## Conventions

- **A rule may report a signal; it may only assert a cause the data can
  discriminate.** Findings are deterministic, so a "hallucinated" finding is
  never invented data - it is a rule turning one ambiguous signal into a causal
  claim ("counters were reset", "infinite recursion", "can't explain"). Before
  writing the title, list every state that produces the signal and either add
  the column that tells them apart (biggestTables gained `dead_rows`,
  `est_rows`, `maintained` for exactly this) or word the title as the signal.
  When the discriminator is a Postgres semantics question, answer it on a
  throwaway `postgres:17-alpine` container in the same session - three
  "obvious" answers were wrong on 2026-09-03 (see verified facts). To review a
  generated report: check `meta.sbperfVersion` against package.json first,
  trace each disputed number to its analysis.json row or trend series, then
  read the rule in findings.ts for the inference it adds on top.
- **Derive checks from upstream source; never depend on the CLI at runtime.**
  pg-analyser stays API-first (Management API + read-only/superuser SQL + the metrics
  endpoint) so it syncs with upstream and doesn't inherit the CLI's release lag.
  But when writing a diagnostic, PORT the actual query from the canonical source
  rather than hand-rolling: `supabase/cli` `apps/cli-go/internal/inspect/*/*.sql`
  for inspect-style diagnostics, and `supabase/splinter` (`splinter.sql`, already
  vendored) for advisor lints. Hand-rolled reimplementations drift and get subtly
  wrong - e.g. the RLS unwrapped-auth check false-flagged correctly-wrapped
  policies until it was aligned to how Postgres actually stores the expression.
  Only write ORIGINAL checks where upstream has a real gap AND the Postgres docs
  justify it (e.g. the txid-wraparound check the CLI's vacuum-stats lacks).
  We do NOT vendor the inspect queries verbatim (they use `LIKE ANY($1)` bind
  params the PAT read-only endpoint can't bind, and our findings need raw columns
  the CLI wraps in `pg_size_pretty()`). Instead `scripts/check-inspect-drift.ts`
  fingerprints each upstream inspect query in `scripts/inspect-baseline.json` and
  WARNS (advisory) when upstream changes, so you re-review the derived query in
  `sql.ts`. When you adapt a new inspect query, add it to that script's MANIFEST
  and run `PG_ANALYSER_INSPECT_UPDATE=1 bun run check:inspect` to record the baseline.


- Every API response has a zod schema in `schemas.ts`. **Never use `.default([])`
  to paper over a shape mismatch** - it silently masks upstream changes. Use
  `.refine()` to fail loud, then let `collect.ts`'s per-source `safe()` wrapper
  record it as a collection note. (Learned the hard way: the advisors REST
  endpoint wraps findings under `lints`, not `results`.) Corollary on
  optionality: an API field that is EXPLICITLY sent as `null` (not omitted)
  must be `.nullable()`, not just `.optional()` - `.optional()` alone rejects
  null and throws, which drops the WHOLE plane via `safe()`. E.g.
  `AuthConfig.password_required_characters` is null (not absent) when no
  character-class requirement is set; it was `.string().optional()` and
  silently lost every such project's GoTrue security findings until made
  `.string().nullable().optional()`. `.nullable()` here is the real shape, not
  papering over a mismatch - the field genuinely IS null.
- **App-schema scoping (`src/appschema.ts`), not `public`-only.** "Which schema
  is the user's?" is decided by `isAppSchema()`/`appRows()` - a denylist of
  Postgres-internal + Supabase-managed schemas mirrored from splinter.sql's
  `unused_index` lint - NOT by `schema === "public"`. The old public-only
  heuristic silently reported ZERO unused/duplicate/unindexed-RLS objects for
  any project that keeps its tables in a custom schema (e.g. `app1`), while the
  advisor path (splinter, schema-aware) correctly flagged them - the two
  diverged. `scripts/check-schemas-drift.ts` enforces a SUPERSET invariant
  (NON_APP_SCHEMAS must contain every schema splinter excludes; extra defensive
  entries are fine) so the denylist can't drift more-permissive than the
  advisor. When adding a schema-scoped signal, filter with `appRows` (or, when
  the row has only a qualified `schema.table` string and no schema column,
  `isAppSchema(table.split(".")[0])`).
- **Advisor findings are authoritative; the SQL-derived index findings are
  fallbacks.** deriveFindings suppresses the SQL `unused_index`/`duplicate_index`
  findings (and the "No unused indexes" positive) when the advisor's own lint of
  that name already fired - the advisor's catalogued card (plain title + concrete
  fix from lints.ts) is richer, and emitting both double-reports the same
  objects. The SQL path exists for when advisors are unavailable (hosted
  endpoint 400s AND no superuser --db-url to run splinter). Keep new
  SQL-vs-advisor overlaps mutually exclusive the same way (guard on the lint
  `name` present in `a.advisors.performance`). The same rule now covers MORE than
  the index findings - all verified dedups (guard against the named lint before
  emitting):
  - `unused_index` / `duplicate_index` / `fk_unindexed` -> `a.advisors.performance`
    (`unused_index` / `duplicate_index` / `unindexed_foreign_keys`).
  - `rls_initplan` -> `a.advisors.performance` (`auth_rls_initplan`); the "all RLS
    policies wrap auth" positive is gated on the same lint so it can't contradict
    the advisor.
  - `auth_weak_password_policy` (HIBP part) -> `a.advisors.security`
    (`auth_leaked_password_protection`); the min-length part stays ours (the
    advisor doesn't check it). `auth_mfa_disabled` -> `a.advisors.security`
    (`auth_insufficient_mfa_options`). These use a `secLints` set built from
    `a.advisors.security` (splinter carries no auth lints, so in no-PAT mode our
    GoTrue-config findings are the sole source - hence fallback, not removal).
  Non-overlapping advisor lints (`rls_enabled_no_policy`,
  `multiple_permissive_policies`, `extension_in_public`,
  `auth_db_connections_absolute`) have NO pg-analyser finding, so nothing to dedup;
  `rls_col_unindexed` is pg-analyser-original (no advisor equivalent).
- **App scoping is per query and per narrate field, not universal.**
  buildNarrativeInput scopes index/RLS/dead-tuple/write-profile evidence to
  application schemas, but biggestTables and bloat are unfiltered. The report's
  main index/IO queries exclude managed schemas, while biggestTables, bloat,
  traffic and RLS drill-downs can include them. The digest is the input to a
  RECOMMENDATION layer - feeding it managed-table
  internals invites the model to turn platform-internal state into a fake
  action item ("vacuum your refresh_tokens table") the user can't act on. If
  narrate ever becomes observability-description rather than advice, revisit
  its scoping (one-liner per field); until
  then app-only is the correct default.
- Generated reports contain live query text - `reports/` is gitignored.
- Scraper dirs contain a live credential in `prometheus.yml` - gitignored.
- **Public mirror: tracked files and commit messages carry only public,
  generic names** (no label schemes, hostnames, datasource ids, or
  customer/project names; such terms are blocked locally via
  `confidential_terms`). The `scrape-init` Grafana dashboard
  (`src/scraper.ts`) is generated from `buildPanels()` and keyed on the native
  `supabase_project_ref` label, so it works on any Prometheus; other dashboard
  exports stay gitignored.

## Verified upstream facts (Supabase, 2026-07)

2026-12-04 additions (pgvector query shapes; src/vectorshapes.ts, the
`vectorStatements` plane; measured in a local Docker lab on
`pgvector/pgvector:0.8.7-pg17` = PostgreSQL 17.12 + pgvector 0.8.7, 100,000 x
384 rows, 8 loads of the dataset, plus a 40,000 x 16 EXPLAIN check of the shapes
the lab did not run):

- **Which shapes lose the HNSW index.** The distance computed for every row
  before `ORDER BY ... LIMIT`: a `MATERIALIZED` CTE whose select list returns the
  distance (S2), a subquery returning it with `OFFSET 0` (S5), `ORDER BY 1 -
  (a <=> b) DESC` (S7): no index in 8 of 8 loads, 20,000-20,112 shared blocks against
  778-810, medians 21.55-27.76 / 17.21-21.63 / 12.3-16.24 ms against 1.06-1.6
  ms for the plain query (16.5-21.9x for S2 per load, warm cache, host load 12-22
  on 10 CPUs). The keyword is not the cause: a MATERIALIZED CTE with ORDER BY and
  LIMIT inside (S6), NOT MATERIALIZED (S3), a plain subquery (S4) and a bare
  distance with a WHERE threshold (S8) used the index. EXPLAIN on a 40,000-row
  table added: the output-alias form (`SELECT 1 - (a <=> q) AS s ... ORDER BY s
  DESC`) and the parenthesised expression are seq scans like S7; `OFFSET 5` fences
  like `OFFSET 0`; a keyword-less CTE referenced once is inlined (index) and
  referenced twice is materialized (seq scan; matched as `shared_cte` since
  2026-12-04, see the next entry); a similarity column
  in the select list with the bare distance in ORDER BY keeps the index, and so
  does a `1 - distance` threshold in WHERE; a filtered MATERIALIZED CTE used the
  filter column's B-tree. The pgvector README's own iterative-scan CTE (ORDER BY
  the alias with LIMIT inside) kept the index.
- **Second EXPLAIN pass for the two unmatched shapes (work-pg-analyser#70,
  2026-12-04).** Image `pgvector/pgvector:0.8.7-pg17` (PostgreSQL 17.12), a
  40,000 x 16 table, `hnsw (e vector_cosine_ops)`, ANALYZE, plain EXPLAIN with a
  literal query vector (plans only, nothing timed). A subquery that returns
  `1 - (e <=> q) AS s`, outer `ORDER BY s DESC`: Seq Scan + Sort, also with the
  qualified key `x.s`, with an outer `WHERE s > 0.5`, and through a CTE read once.
  The same subquery returning the bare `e <=> q AS d` with `ORDER BY d`: Index
  Scan, also with an outer `WHERE d < 0.5`, joined to another table, and through a
  CTE read once or read once from a subquery of the main query. `ORDER BY d DESC`
  on the bare alias is a Seq Scan + Sort (descending distance, a shape the
  matcher does not cover). A `1 - dist` alias whose subquery does its own
  `ORDER BY e <=> q LIMIT 100`: Index Scan inside, the outer sort sees 100 rows.
  A keyword-less CTE returning the distance and read twice (self join, scalar
  subquery, UNION ALL, comma join, a chain read by a later CTE and the main
  query, and a `1 - dist` body): CTE Scan over a Seq Scan every time; the same
  body NOT MATERIALIZED and read twice: Nested Loop over an Index Scan; read twice
  with `ORDER BY e <=> q LIMIT 100` inside: Index Scan inside the CTE. A CTE
  read twice that returns the vector column, with the distance computed in the
  outer ORDER BY, is also CTE Scan over Seq Scan; it is a different shape and not
  matched. `noIndexShapes` matches the losing forms (`shared_cte`, and the
  subquery/CTE alias through `order_by_expression`) and leaves the others unmatched.
- **pg_stat_statements text.** Constants become `$n` (`OFFSET 0` -> `offset
  $2`, `1 - (x <=> y)` -> `$1 - (x <=> $2)`), so the stored text cannot tell
  OFFSET 0 from OFFSET 20. When ORDER BY repeats a select-list expression that
  carries a quoted vector literal, the repeated copy keeps the literal in the
  stored text (observed on 17.12); `QUERIES.vectorStatements` squeezes
  `'[0.1,0.2,...]'` to `'[..]'` before cutting the text at 1000 chars (the
  top-N planes cut at 160). The `<->` / `<#>` operators are also PostGIS and
  pg_trgm operators, so `vector_query_no_index_shape` counts a statement only
  when it names a table with an hnsw/ivfflat index in `vectorIndexes`, and
  `filtered_vector_query` applies the same gate (`vectorIndexesOn`; until
  2026-12-04 it required only that some vector index existed anywhere, so an
  unrelated pg_trgm statement with a WHERE raised it, work-pg-analyser#72).
  Both findings and the halfvec / iterative-scan gates read the pgvector
  version through `pgvectorAtLeast` (a major.minor comparison; the halfvec
  check had parsed `0.<minor>` only and read 1.x as unavailable, #73).
- **Corroboration by blocks.** `shared_blks_hit + shared_blks_read` per call
  against `pg_table_size / 8192`: the lab's shape read 20,000 of the table's
  20,000 blocks. `vector_query_no_index_shape` is attribution (low) from the
  text alone and med only with >= 10 calls and >= half the table's blocks read
  per call (`THRESHOLDS.vectorShape*`, ours) outside a short statement window.
- **Filter on a global HNSW index.** pgvector 0.8.0 (2024-10-30, CHANGELOG
  "Added support for iterative index scans"; README sets `hnsw.iterative_scan`
  to `strict_order` or `relaxed_order`, `ivfflat.iterative_scan` to
  `relaxed_order`) is where the remedy starts; `filtered_vector_query` names it
  for a table with a global HNSW index only when `extensions` shows a version
  >= 0.8.0, says to upgrade below it, and says the version was not collected
  when it is missing; an ivfflat table gets the `ivfflat.iterative_scan`
  pointer with no version check. Lab, 4% filter:
  1.5-1.75 of 10 rows and recall 0.13-0.17 without it, 10 rows and recall
  0.89-1 with it at about twice the blocks (1,621-1,789 against 808-840); a
  0.85% filter on the HNSW plan read 4,449-5,019 blocks against 837 on the
  B-tree plan.
- **Partial HNSW indexes.** `hnsw_partial_never_scanned`: 40 of 50 per-tenant
  partial indexes were never scanned and held 70,123,520 of 205,373,440 bytes
  (the one global index: 204,808,192); a generic plan (`force_generic_plan`)
  scanned the global index; `idx_scan` survives REINDEX, REINDEX CONCURRENTLY,
  VACUUM FULL and a clean restart and is zeroed by DROP + CREATE, create
  concurrently + rename, a single-table counter reset and crash recovery. The
  counter gives no index age and is per server (a replica counts its own scans).

2026-12-03 additions (support-sweep detectors, work-pg-analyser#51-#59; plan
docs/plans/2026-12-03-support-sweep-detectors.md; each shape run on throwaway
postgres 15/17/19 containers, the Supabase 17.11 image where platform roles
matter, and the Postgres source of the versions named):

- **Freeze warnings changed wording in PG16** (vacuum.c REL_15 vs REL_16/17):
  "oldest xmin / oldest multixact is far in the past" became "cutoff for
  removing and freezing tuples / cutoff for freezing multixacts is far in the
  past". It is logged per VACUUM of each relation once the horizon is older
  than autovacuum_freeze_max_age (PG15: minus Min(freeze_min_age, max_age/2)),
  far short of the wrap limit; the wrap warning ("must be vacuumed within N
  transactions" / "before N more MultiXactIds") starts 40M before the limit
  on PG14-18 (varsup.c xidWarnLimit, multixact.c multiWarnLimit) and 100M on
  PG19 (REL_19_STABLE; read 2026-12-03). `wrapWarnRemaining(versionNum)` in
  freezelog.ts returns that distance (`freezeWarnRemaining` 40M,
  `freezeWarnRemainingPg19` 100M; unknown version gets 40M) and
  `serverVersionNum(a)` reads the major from the pgSettings `server_version`;
  txid_wraparound, multixact_wraparound and wraparound_log_warning all grade
  "Postgres is warning" through it. freezelog.ts reads both wordings, the
  multixact variants and csvlog; the cutoff warning alone is MED unless the
  measured remaining of the same kind is inside that distance.
- **Collation version drift** (collation.ts): a NULL recorded version means
  "not tracked" (Debian template0; PG17's 'default' pseudo-collation, oid 100,
  always NULL), so the planes require recorded IS NOT NULL. Indexes on the
  database default collation have no pg_depend row and are read from
  pg_index.indcollation. A mismatched template1 makes plain CREATE DATABASE
  fail; TEMPLATE template0 still works. REFRESH COLLATION VERSION only rewrites
  the recorded version: bt_index_check, REINDEX INDEX CONCURRENTLY, then
  REFRESH. PG14 has neither datcollversion nor the database function.
- **Corruption signatures in the server log** (corruptionlog.ts): a tuple
  hinted committed whose xmin pg_xact records as aborted made VACUUM (FREEZE)
  raise "uncommitted xmin N needs to be frozen" (XX001) while verify_heapam
  returned zero rows (REL_17 verify_heapam.c trusts a committed hint outside
  an update chain), so a clean amcheck does not clear the finding. XX000 is
  the default code of any ERROR and counts only with a known message.
- **Lock table** (locktable.ts): slots = max_locks_per_transaction x
  (MaxBackends + max_prepared_transactions) (lock.c NLOCKENTS); MaxBackends
  is not a GUC: max_connections + autovacuum workers (autovacuum_worker_slots
  from PG18) + max_worker_processes + max_wal_senders + 1 (PG<=16) or 2
  (PG17+). The regular table is not a hard line (held ~1.8x nominal on PG17
  at max_connections 20); the predicate table is (failed at exactly N on PG15,
  17, 19). A DROP of a table with a serial key and a TOAST column holds 9
  entries. Hint wording: PG15 unquoted, PG17+ quoted.
- **Configuration state** (configstate.ts): a postmaster-context parameter
  removed from every file keeps its running value with pending_restart and a
  NULL-name pg_file_settings row; runtime parameters revert to boot_val on
  reload. A syntax error, unknown name or missing include stops the whole load
  ("no changes were applied"); any error is fatal at server start. "At stock"
  is setting = boot_val, not source = 'default'. pg_file_settings is
  superuser-only (gated like hbaRules).
- **Database size gap** (sizegap.ts): a healthy pg_database_size minus all
  relation forks (shared catalogs excluded) is ~158-163 KB on PG15-19 (158,867 bytes on three hosted PG 17.6 projects, work-pg-analyser#67) and did
  not grow with 120k relations. kill -9 of a VACUUM FULL backend left a 151 MB
  file no relation owns after crash recovery; an uncommitted rewrite's new
  file matches the same shape, so orphan files are candidates, not proof.
- **Maintenance signals** (maintsignals.ts, maintsql.ts):
  autovacuum_enabled=false skips the table except the anti-wraparound run;
  transaction_timeout (PG17+) and idle_session_timeout (PG14+) end the session
  (FATAL 25P04 / 57P05); a LISTEN + BEGIN session has NULL backend_xmin, so
  the NOTIFY queue holder is invisible to xminHolders. REINDEX and REINDEX
  CONCURRENTLY do NOT reset idx_scan on PG13-19; only DROP + CREATE does.
- **Roles and extension tables** (rolesignals.ts, managedroles.ts): with
  PostGIS created in public on the platform image, spatial_ref_sys is owned by
  supabase_admin and anon holds arwdDxtm through supabase_admin's default
  privileges; REVOKE as postgres prints "no privileges could be revoked" and
  changes nothing, and ENABLE RLS fails ("must be owner"). Created in schema
  extensions, it carries no anon grant; postgis is not relocatable. A
  CONNECTION LIMIT is never enforced for superusers. cron.job has RLS.
- **MultiXact SLRU and crash attribution** (slru.ts, restartlog.ts):
  pg_stat_slru rows are MultiXactMember/MultiXactOffset on PG15-16 and
  multixact_member/multixact_offset on PG17+, each with its own stats_reset.
  LogChildExit's "Failed process was running" text is the process's last
  reported statement; only the first word from a closed replication/utility
  set is kept, never statement text.
- **Read replicas** (replicas.ts): pg_stat_replication state/LSN/lag columns
  are NULL unless the role is superuser or in pg_read_all_stats (pg_monitor
  includes it; pg_read_all_data does not). A replica below the primary on a
  hot-standby parameter aborts at start ("recovery aborted because of
  insufficient parameter settings"); a running one logs "hot standby is not
  possible" and PAUSES while the primary still lists it as streaming, so only
  the --replica-db-url probe sees it. hot_standby_feedback stops snapshot
  conflicts, not a VACUUM truncation's lock conflict. Stall detection uses
  received vs replayed LSN, never pg_last_xact_replay_timestamp age (grows on
  an idle primary).
- **Disk throughput** (diskthroughput.ts): Supabase's per-size throughput
  numbers are floors over every instance configuration of a size ("the actual
  limits of a given project can be higher", packages/shared-data), and no
  collected field names the instance type, so disk_throughput_high compares
  with the provisioned gp3 value only (work-pg-analyser#59 stays open for the
  instance cap).
- **Lab-driven corrections, same day** (work-pg-analyser#63, #65, #66;
  supabase-lab experiments extension-acl, multixact-slru,
  rpc-serialization-retry). multixact_slru_misses no longer names savepoints
  (one MultiXact per locking transaction either way); it names a row many
  transactions share-lock that is also UPDATEd, and a "candidates, not a
  diagnosis" line from QUERIES.fkParentUpdates (FK parents with UPDATEs over
  the table window) that never changes severity; 16x multixact buffers
  removed member reads but recovered only 15-20% of median latency in the
  lab. extension_table_anon_writable names a REST and a GraphQL route per
  table: pg_graphql (1.6.2 source) lists schemas with USAGE that are on the
  request's search_path, which through PostgREST is `db_extra_search_path`
  (Management `/v1/projects/{ref}/postgrest`, now in
  `analysis.dataApi.extraSearchPath`; three hosted projects read
  `public, extensions` on 2026-12-03, the assumed default), tables need a PK
  and a selectable column, no TRUNCATE mutation. rpc_raises_serialization_failure
  (rpcretry.ts, rpcretrysql.ts): plpgsql functions in exposed schemas whose
  source RAISEs 40001; PostgREST 12.2.12-14.18 retry it without bound, 16.0+
  answers once; HIGH when anon/authenticated can EXECUTE and no EXCEPTION
  handler, else MED; the platform's PostgREST build is not collected.
- **False-positive pass on healthy databases** (work-pg-analyser#67): three
  hosted PG 17.6 projects (PAT tier) and a `supabase/postgres:17.12.0.006`
  container after pgbench (superuser no-PAT tier). None of the 2026-12-03
  detectors fired; every new plane returned rows (the size gap read 158,867
  bytes on all three hosted projects and 161,459 locally, inside the healthy
  band). That container logs to stderr, so the server-log planes were not
  exercised. Two older rules did over-grade: top_query_db_time went MED on a
  DO block run once (3.2 s), now needs >= 10 calls for the slow-mean branch
  (src/topquery.ts); pooler_clients_waiting went MED on one storage client
  with PgBouncer maxwait 0 and a server connection logging in on its pool,
  now low unless a waiting pool's maxwait is >= 1 s (src/poolerwait.ts;
  PgBouncer SHOW POOLS docs: maxwait is the oldest queued client's wait in
  seconds, sv_login is servers logging in). The grade is per pool: a waiting
  pool with no maxwait sample next to a pool with maxwait 0 is med (an unknown
  wait is not a short one); low needs every waiting pool to have a sample under
  1 s.

2026-12-02 additions (perf review of a PG 19 no-PAT run; work-pg-analyser#42,
#43, #44; the SQL shapes re-run on a PG 18.7 scratch cluster and the real PG 19
database, read-only):

- **pg_stat_io: client backends writing shared buffers.** The monitoring-stats
  page (https://www.postgresql.org/docs/current/monitoring-stats.html,
  read 2026-12-02) says client backends should normally rely on the
  checkpointer and background writer to write dirty data, and that large
  numbers of client-backend writes could indicate a misconfiguration of shared
  buffers or the checkpointer. It gives no threshold and does not say which
  of the two, so `client_backend_writes_high` (src/iostats.ts) reports the
  signal plus the discriminating evidence (`maxwritten_clean`, the bgwriter
  GUCs, shared_buffers) and the 20% / 40% / 500k-block lines are ours
  (THRESHOLDS). `ioByBackend` sums every object and context into `writes`, so
  a client backend's WAL and temp-file writes sat in the same column; the
  `rel_*` columns split relation I/O by context (`normal` goes through shared
  buffers, `bulkread` / `bulkwrite` / `vacuum` use ring buffers) and
  `wal_*` / `temp_writes` carry the rest. On the real run client backends
  wrote 96.5M of 230.5M normal-context relation blocks (42%) with
  `maxwritten_clean` 672k. `bgwriter` (pg_stat_bgwriter: `buffers_clean`,
  `maxwritten_clean`, `buffers_alloc`) exists on every supported version; on
  PG17+ only the checkpoint and backend-write counters left that view.
- **bgwriter pacing.** https://www.postgresql.org/docs/current/runtime-config-resource.html
  (2026-12-02): `bgwriter_lru_maxpages` caps buffers written per round
  (default 100; 0 disables background writing), `bgwriter_delay` is the sleep
  between rounds (default 200ms), `bgwriter_lru_multiplier` (default 2.0)
  scales the estimate from recent demand, all postgresql.conf-only (reload).
  100 pages per 200ms is at most 500 buffers/s (~3.9 MiB/s at 8 kB), a
  ceiling only: the writer sleeps longer when nothing is dirty.
- **PG18 pg_stat_io counts operations, not blocks.** On PG18 `reads` /
  `writes` count I/O operations that can span several blocks (`read_bytes` /
  `write_bytes` carry the size; both queried fine on a PG 18.7 scratch cluster
  and on the PG 19 database, and a 140 MB sequential scan counted far fewer
  bulkread operations than blocks). `QUERIES.ioByBackend18` adds
  `*_blocks` columns (bytes / 8192) and iostats.ts prefers them; on the real
  PG 19 run the bulkread share of relation reads is 40% by operations but
  82% by blocks, so ratios against block-counted `hits` must use blocks.
  (Recalled, not re-read in the docs: that PG16/17 relation reads are one block
  each.)
- **pg_statio_user_tables counts ring-buffer reads as ordinary reads.** A
  large sequential scan (or pg_dump COPY) reads through a bulkread ring
  buffer, whose reads and hits land in the same `heap_blks_*` counters. On a
  scratch table 2.3x the size of shared_buffers a `count(*)` gave heap_blks_read
  17,664 against pg_stat_io 687 bulkread operations (so the PG18 operation
  count undercounts blocks) and 110 normal-context reads. On the real run the
  heap ratio is 41.3% while client backends' normal-context hit ratio is
  92.4%. `cache_hit_low` quotes both and goes low only when the ordinary ratio
  itself meets the 99% target; it is never dropped, since the heap ratio is
  the finding's own definition.
- **DROP COLUMN does not shrink the table, and VACUUM does not either.**
  https://www.postgresql.org/docs/current/sql-altertable.html (read
  2026-12-02): DROP COLUMN "does not physically remove the column"; the space
  "will be reclaimed over time as existing rows are updated". Reproduced on a
  PG 18.7 scratch cluster: a 33 MB table (20k rows, a 384-element float4
  array column) stayed 33,030,144 bytes after DROP COLUMN and after VACUUM
  (n_dead_tup 0, attisdropped = 1) and went to 729,088 bytes after VACUUM
  FULL. The pg_stats bloat estimate sizes the table from live columns, so
  those bytes read as bloat: on the real run 9.2 GB estimated on a table with
  n_dead_tup 0 and one dropped vector column. `bloat` rows carry
  `dropped_cols`, `dead_tuples` and `live_tuples`, and so do `bloatExact`
  rows since work-pg-analyser#48; the card says
  vacuum will not help when dead tuples are ~0. pgstattuple counts the
  dropped bytes as live tuple data, so a measured figure is a floor.
  pg_repack (https://reorg.github.io/pg_repack/, 1.5.3 docs read
  2026-12-02): log table + trigger, copy into a new table, replay the log,
  swap; ACCESS EXCLUSIVE only at setup and at the swap, SHARE UPDATE
  EXCLUSIVE between; needs a PRIMARY KEY or a UNIQUE index on a NOT NULL
  column. Whether the copy drops a dropped column's bytes was not checked
  (an earlier note said it rebuilds from live columns; that was recalled).
  On server_version >= 19 the title and note name the built-in REPACK
  (CONCURRENTLY) instead.
- **pg_stat_statements windows.** Counters are cumulative since the last
  reset, so a diff of two runs' means barely moves on a long-lived database:
  on the 2026-11-30 -> 2026-12-02 pair the statement doing most of the
  inserts had a baseline mean of 1.9 s and a 78 ms mean in the 45 h between
  the runs. `diff` now computes delta calls / delta total / window mean per
  queryid (src/diffwindow.ts) and compares the window mean with the baseline's
  cumulative mean; statements whose calls did not grow are listed as not
  called in the window (a `SELECT count(*), count(embedding)` poll with
  27,026 calls in all three runs, confirmed by the counters, not assumed).
  Reset detection: pg_stat_statements_info.stats_reset age (`statsResetAge`)
  moved between runs, or at least half of >= 3 matched statements went down
  in calls, falls back to cumulative means for everything and says so; one
  statement going down (evicted and re-entered) falls back alone. A reset
  followed by more calls than the baseline count is indistinguishable by the
  counters, which is why the reset instant is checked first.
- **Effective statement_timeout per role** (work-pg-analyser#46,
  `QUERIES.timeoutRisk`, `src/stmttimeout.ts`). Postgres docs (ALTER ROLE
  page, read 2026-12-02 from docs.erfi.io /docs/postgres/sql-alterrole.md):
  "database-role-specific settings override role-specific ones, which in turn
  override database-specific ones", and settings for a specific database or
  role "override settings for all roles"; all of them override postgresql.conf.
  They apply only at login (SET ROLE does not process them) and live in
  `pg_db_role_setting` (setrole 0 = all roles, setdatabase 0 = all databases;
  `setconfig` is text[] of `name=value`). The query picks, per statement role,
  role+database, then role, then database, then all roles, then the
  `pg_settings` value, and converts the text to ms (bare number = ms; us, ms,
  s, min, h, d); 0 is "disabled" and skipped. Verified on a scratch PG with a
  role, a role-in-database, a database and an ALTER SYSTEM value (each came
  back with the expected `timeout_src`). Not visible to it: a per-session SET
  and a function-level SET (`pg_proc.proconfig`); the finding says so.
  Cancelled statements never reach pg_stat_statements (a cancelled statement
  is an ERROR, SQLSTATE 57014 `query_canceled`, errcodes appendix; message
  text "canceling statement due to statement timeout", the same string
  locklog.ts counts, confirmed against a scratch server's error), so the
  server log is the only record of cancellations; `logGrepQuery` now also
  fetches that line and `src/stmttimeout.ts` keeps counts per day and per role
  (csvlog `user_name` or a `role@db` prefix) and never the STATEMENT line.
  The analyser's own application_name is skipped. Real case that set the
  thresholds: a PostgREST-called refresh at 41-48 s against a 60 s role
  timeout (68-80%), a sibling refresh cancelled most hours.
- **Table write churn** (work-pg-analyser#46, `QUERIES.tableChurn`,
  `src/tablechurn.ts`): `pg_stat_user_tables` n_tup_ins + n_tup_upd +
  n_tup_del over n_live_tup over the TABLE-counter window days
  (`parseIntervalDays(sql.tableStatsResetAge)` at the findings.ts call
  site, never the inexact fallback of `tableWindow` in src/statswindow.ts,
  which dated 12 days of table counters 15 minutes old on a live run). `pg_stat_database.stats_reset` NULL = window
  unknown: tables at >= churnPerRowPerDay x minStatsWindowDays (35)
  cumulative writes per row are listed low with no rate. The SQL also
  prefilters at >= 5 cumulative writes per row. Thresholds come from a 12-day window: a refresh
  deleting and re-inserting a 1.1M-row table (84.6M inserts, 83.5M deletes,
  153 writes per row, 12.7 per day), a 21.7k-row table with 1.94M updates
  (90 per row, 7.5 per day), a 13.8k-row table with 0.99M updates (72 per row,
  6.0 per day). low_hot_update_ratio did not fire for them (the updates were
  mostly HOT): HOT still writes a new row version and leaves a dead tuple.
  The no-op upsert remedies (IS DISTINCT FROM guard, anti-join, BEFORE UPDATE
  trigger) are from https://erfi.dev/reference/postgres-redundant-writes/
  (measured there: the DO UPDATE guard still locks every row).

2026-11-09 additions (no-PAT report review, PG 17.6 project, 90 days of
Grafana trends spanning three compute resizes; each shape re-run on
`postgres:17-alpine`):

- **Every Data API query was filtered out of the top-statement views.**
  PostgREST's request statements are `WITH pgrst_source AS (...)` and also
  contain `pg_catalog.count(_postgrest_t)` and
  `current_setting('response.headers', true)`, which `%pgrst%`,
  `%pg_catalog%` and `%current_setting%` matched. `APP_QUERY` (sql.ts) keeps
  any `pgrst_source` statement; on PG17 with pg_stat_statements the old
  predicate returned only the plain SELECT and the new one both. The
  top-query card's percentage is over that app set, so its title now says
  "of app query time", not "of total database time". `RPC_FN_SQL` is exported
  and anchored through `) pgrst_call`, including nested arguments; tests use
  the shipped constant rather than a second unanchored regex (0d0a9d8).
- **A trigger function cannot be called over RPC.** PG17: `select f()` on a
  `returns trigger` function raises "trigger functions can only be called as
  triggers" (in FROM: "unsupported return type trigger"), yet anon holds
  EXECUTE on it by default. Splinter 0028/0029 (upstream checked 2026-11-09,
  vendored copy unchanged) gate only on prosecdef + EXECUTE, so they count
  triggers. `secdefTriggerFns` lists them in the lint's own
  `schema.name(identity args)` format and `securityAdvisorFindings` drops
  them, naming the count; a lint of only triggers gives no card.
- **max_connections marks the compute size.** The compute-and-disk docs set
  it per size (Small 90, Medium 120, Large 160, XL 240, 2XL 380, 4XL 480);
  connections / "Connection ceiling (%)" stepped 90 -> 120 -> 160 -> 240 on
  the reviewed project, the last step at the stats reset. `cpu_oversized`
  now grades only the points since the last step (`lastComputeChange`) and
  needs memory p95 <= `cpuOversizeMaxMemP95Pct` (40; one size down halves
  RAM), and its title states the signal, not "likely over-provisioned": the
  90d p95 had mixed four sizes while memory, not CPU, was near its ceiling
  on Small (p95 83%, swapping).
- **Revoking EXECUTE from anon alone leaves anon able to call the function.**
  Postgres grants EXECUTE to PUBLIC on every new function and anon inherits
  it: on PG17, with Supabase-style default privileges,
  `has_function_privilege('anon', ...)` stayed true after
  `revoke ... from anon` and went false only after `from public` too
  (service_role kept its explicit grant). The 0028/0029 fixes in lints.ts
  now revoke from PUBLIC as well, as the Supabase functions docs ("Function
  privileges") do.
- **`analyze --profile` resolves the profile's Grafana.** Only the sweep did;
  a single-DB analyze ran trend-less. Both now use `profileTrendOpts`.

2026-10-10 additions (no-PAT report review, PG 17.6 project, 90 days of
Grafana trends spanning two compute changes and a ~93% data drop):

- **A large drop in used bytes ends the fill fit.** The 14d rate still read
  the pre-drop growth and titled a 6%-used volume "filling ... ~83 days".
  `projectDataDisk` now starts the fit after the last sample-to-sample fall
  of `diskUsedDropFrac` (30%) and 2 GiB; with too few post-drop points there
  is no projection, and the card names the drop when there is one.
- **disk_oversized reads the trend series in no-PAT mode.** `a.disk` is a
  Management API plane; the latest "Disk size (bytes)" + "Disk used (%)"
  samples carry the same two numbers (`trendDiskVolume`).
- **Episodic trend signals are graded on the last `recentSignalDays` (14).**
  Every over-threshold major-fault sample in the window predated a compute
  upgrade, yet the 90d share graded "working set paging" (med); a single EBS
  depletion two months earlier, at 99% now, was med. Paging with nothing in
  the last 14d is a dated low; a healed EBS dip outside it is low.
- **A finding that carries the short-stats-window caveat is capped at low**
  (cache_hit_low, autovacuum_overdue, seq_scan_heavy, toast_cache_cold,
  counter-derived advisor lints) - a card saying "Low confidence ... re-check
  before acting" was med. stale_table_stats carries the caveat text but is not
  capped: it is always low and reports the stats reset itself
  (work-pg-analyser#50, 2026-12-03).
- **max_connections is often a platform default** (480 on 4XL, per the
  compute-and-disk docs), so work_mem_blast grades on the observed peak
  (client backends, or the "DB connections" trend peak) and keeps the
  ceiling-only case as low.
- **seq_scan_heavy names its tables and grades by rows per scan**
  (`seq_tup_read / seq_scan`, new column; med from `seqScanMedRowsPerScan`).
  Rows without the column keep the old grade.
- **vector_index_economics' "index >= its table" branch needs 1 GiB**: a
  4.8 MB index on a 4.6 MB table was "dominating storage".
- **pg_minor_behind (no-PAT) compares with the community release only** and
  now says the provider's upgrade target was not checked.
- **PDF discovery covers macOS app bundles; a PDF failure in a sweep is a
  warning**, not a FAILED database (it had also hidden the Grafana-expired
  progress note).
- **Lock cascades keep who waited for what, and flag the analyser's own
  sessions.** A MED "Lock-wait cascade" was five waits in two minutes that
  coincided with the previous analyser run, on top of 1-2 statement-timeout
  cancels per minute for 90 minutes. The session prelude now sets
  `application_name='pg-analyser'` (`PG_ANALYSER_APPLICATION_NAME` overrides;
  DirectSqlRunner only). parseLockLog keeps <= 20 wait/acquired events per
  bucket (pid, mode, relid -> name, DETAIL holders + wait queue, wait ms,
  csvlog application_name column 23 / user_name column 2; stderr has no app).
  A holder's app comes from any other row that pid logged. A waiter or holder
  named pg-analyser grades the cascade low; a window overlapping
  `collectedAt - collectionMs .. collectedAt` adds an evidence note. Statement
  cancels count toward a cascade only in minutes with their own lock evidence;
  lock-timeout cancels count everywhere.
- **Chromium PDFs expose page numbers without target-counter().** Verified on
  Chrome 155: plain-text object dictionaries (no /ObjStm), the catalog has
  `/Dests N 0 R` with one `[pageRef /XYZ ...]` per internal-link id, and
  /Pages /Kids give the page order. A two-pass print injecting those numbers
  into the contents page matched the heading page for all 47 entries of a
  53-page report (2 passes).

2026-10-05 additions (no-PAT report review; two independent subagent reviews
of findings vs analysis.json and of advice vs the docs):

- **pg_stat_statements.max is not self-serve.** It is absent from the CLI /
  Management API supported-parameters list on the custom Postgres config page;
  the postgres role may set `pg_stat_statements.*` only at role level, and
  `.max` is server-start only, so statements_evicted now routes to support.
- **Read replicas block upgrades.** The upgrading guide: "Projects with
  read-replicas can't be upgraded. You need to delete the replicas and
  re-create them after upgrade completes." pg_minor_behind carries it.
- **maintenance_work_mem is in the self-serve list**, and the finding no
  longer fires at or above 1GB (it fired on 2048MB while its SQL set 256MB).
- **stale_table_stats near-zero form.** After a reset n_live_tup counts only
  post-reset inserts (a few hundred live rows against tens of millions in
  reltuples, observed), so live rows
  under 1 in 1,000 of a reltuples of 1M+ now count as the same contradiction.
- **statement_timeout_burst SQL** now uses the customer's Logs Explorer
  (`postgres_logs`, `log_attributes['parsed.user_name']`) instead of
  `pg_read_file`, which the postgres role cannot run.
- Known, not changed: vendored `splinter.sql` lint URLs
  (`/guides/database/database-linter?lint=`) 308-redirect to
  `/guides/observability/advisors?lint=`; they resolve, and editing the
  vendored file would drift from upstream.

2026-10-01 additions (fourth live no-PAT report review, PG 17.4 project with
90 days of Grafana trends):

- **Used bytes are continuous across a disk resize.** Size-in-force x used-%
  read 912.9 -> 914.5 -> 916.2 GiB across an auto-expansion while the % series
  dropped. projectDataDisk now fits used BYTES over the whole window
  (`sizeInForce`, last size at/before each point) instead of segmenting at
  the last resize; segmenting had blanked a valid ~27-day projection when the
  resize was a day before the end. "Disk stable" uses the final usedPct and
  the full (or post-drop) span; it does not segment at a resize.
- **`supabase postgres-config update` restarts only for "Restart: Yes"
  parameters.** The custom-config docs: "By default, CLI v2 (>= 2.0.0) checks
  the parameter's context and requests the correct action (reload or
  restart)"; a `sighup` setting is applied with a reload, and `--no-restart`
  defers the restart of a postmaster-context one (which can break read
  replicas if left pending). So max_wal_size and work_mem need no flag. An
  earlier version of this entry, read off the flag's `--help` text alone,
  said the CLI always restarts; that was wrong, and the remediation commands
  no longer carry `--no-restart`. They still end with a `SHOW` to confirm.
- **The checkpoint trend must be cut at the counters' stats_reset.** A 90-day
  rate average blended pre- and post-reset regimes; checkpoint_pressure fits
  only post-reset points and falls back to the counters card when that
  segment is too short. Both cards quote `max_wal_size` / `checkpoint_timeout`
  (added to the pg_settings allowlist - a "raise max_wal_size" card that
  could not say the current value).
- **Whether a killed stop loses the stats depends on the version.** ~2 GB
  dirty shared_buffers, SIGINT then SIGKILL 0.5 s into the shutdown
  checkpoint, two runs each. Postmaster only (the checkpointer survives and
  finishes): both logs read clean everywhere, PG 17.4 and 17.11 keep the
  stats, PG 18.6 resets them. Every process killed (17.11): the next start
  logs `not properly shut down; automatic recovery in progress` and the
  stats reset. So "fast shutdown request" on the stop side proves nothing
  about the stats; on 17.x a reset at a restart should come with that
  startup line. Word a reset as a reset, not as a crash.
- **Grafana 401/403 are terminal for the run**, like a 3xx login redirect:
  queryWindow throws on the first one instead of retrying each panel, and
  panel errors from the auto-scope re-query replace the first pass's rather
  than reporting twice.
- **An unresolved lock bucket aggregates the whole scanned span**, so the
  10-minute cascade thresholds cannot grade it; it is capped at low.
- **The server log is the record of how a restart stopped; stats_reset is
  not.** Stop side: `received fast shutdown request`, `checkpoint starting:
  shutdown`, `checkpoint complete`, `database system is shut down`; start
  side: `was shut down at` (clean) or `shutdown was interrupted` / `not
  properly shut down; automatic recovery in progress`. Strings verified on
  17.4/17.11/18.6 containers. restartlog.ts classifies each restart from
  them; the finding names the signal and the stats_reset that lines up.
- **On an autoscaling volume "days to full" is the wrong headline.** Four
  expansions on one project fired at 89.2-89.9% used and added the same
  step each time, 20.7 / 20.2 / 18.5 days apart. The card now leads with
  the next expansion at the recent (14d) rate from current usage and keeps
  days-to-full as the no-autoscale worst case. The whole-window line, anchored
  on its own fitted end, had read ~33 days where the recent rate read ~22.

2026-09-09 additions (third live no-PAT report review, PG 17.6 project):

- **A vector column with no declared dimensions cannot carry an ANN index.**
  Measured on `pgvector/pgvector:0.8.6-pg18`: `CREATE INDEX ... USING hnsw`
  and `... USING ivfflat` on a bare `vector` column both fail with
  `ERROR: column does not have dimensions`; `vector(3)` indexes fine. Such
  columns (`atttypmod = -1`) are typically float arrays stored for their
  values and only ever written, so pgvector_unindexed now keeps a dimensionless
  column only when a top-level statement runs a distance operator against its
  table, and then says to declare the dimensions first. Four such columns had
  been a MED with an uncreatable CREATE INDEX as the fix.
- **A statement's lifetime cost is not today's workload when it is a cron job
  whose recent runs are cheap.** The top statement (85% of DB time, 31 s mean,
  313 MB of temp per call) was a pg_cron backfill step scheduled every two
  minutes; cron.job_run_details showed 5,040 runs in the last 7 days with a
  0 s maximum. pg_stat_statements accumulates since the reset (47 days), the
  cron log covers 7 days. `cronJobForStatement` pairs a statement with the
  command that runs it (containment either way after normalising); when the
  7-day max run is under a tenth of the lifetime mean, the spill / variance /
  top-query / disk-read cards carry a dating note and drop to low.
- **`SET statement_timeout = 0` inside a cron command bypasses the configured
  timeout.** Two jobs opened with it; the positive "statement_timeout is
  configured" now carries the count and `cron_statement_timeout_off` names
  the jobs. pg_stat_statements only records completed runs, so an unbounded
  job surfaces late, as a spike in max time (58 h here).
- **The RLS-column SQL matches attribute NAMES in policy text, not compare
  shapes.** Of eight flagged columns, five were the leading column of an
  unindexed foreign key already on the FK card, one was `col = 'literal'`
  (a three-valued visibility flag) and one was `col IS NULL`. The rule now
  drops FK-lead columns, requires an index-servable shape in the policy text
  (`policyColumnIndexable`: equality or IN against a function call, parameter
  or subquery; a same-named column qualified by another table inside a
  subquery does not count) and skips tables under `rlsUnindexedMinRows`
  catalog rows (`est_rows` added to the SQL; -1 = never analyzed = keep).
- **Spill sizing comes from temp bytes per call, not a fixed 32-64 MB.**
  `temp_blks_written * 8192 / calls` against `work_mem`; over 4x work_mem the
  evidence says a work_mem bump alone will not absorb it.
- **The storage-share card must not repeat a reset counter.** It printed
  "0 live rows" for a 23 GB table while the stale-stats card explained that 0
  is a reset counter; it now quotes `est_rows` (pg_class.reltuples) when the
  live counter is 0.
- **A volume can step twice in one window.** 63 -> 106 GB and 106 -> 211 GB
  a day apart; `projectDataDisk` returns every expansion and the card lists
  them with timestamps.

2026-09-04 additions (second live no-PAT report review, PG 15.8 project):

- **Statement-timeout cancels are not lock evidence.** 74 `canceling statement
  due to statement timeout` lines in two minutes with zero `still waiting for
  ...Lock`, zero lock-timeout cancels and zero deadlocks were titled a HIGH
  "Lock-wait cascade ... 0 waits up to 0s". classifyLockWave now requires lock
  evidence in the window for a cascade (statement cancels then count as its
  victims) and reports a cancel-only burst as `statement_timeout_burst`
  (med >= 50, low >= 10), naming the role-level statement_timeout values in
  force (Supabase ships anon 3s / authenticated 8s).
- **lockWave.coverage.from/.to are the span of MATCHED events**, derived from
  the parsed buckets in collect.ts, not of the bytes read. The newest ~4 MB
  per file are scanned newest-first; evidence now says "events seen X to Y in
  the newest N MB of F log file(s)" so a quiet tail is not read as unscanned.
- **A dominant share of an idle database is not a MED.** pg_net's worker
  reaper on `net._http_response` was 44% of "database time" at 0.04 ms mean -
  25 s of exec time in a week. The share-only escalation now needs >= 10 min
  of total exec time (`topQueryEscalateMinTotalMs`), and pg_net's queue/
  response housekeeping is PLATFORM_NOISE.
- **Paging is graded by fraction-of-window, not mean.** A 30d mean of 23 major
  faults/s came from 13% of samples (peak 507) with a median of 0.36. >= 25%
  of samples above threshold = sustained (med); >= 5% = episodic (low).
- **n_live_tup inside a short stats window undercounts cold partitions.** A
  monthly audit partition at 4,141 live (inserts since the 08-28 reset) vs
  109,527 reltuples read as 59 KB/row; bloat_estimate_suspect divides by the
  larger of the two.

2026-09-03 additions (verified by running each shape on `postgres:17-alpine`
= 17.11, after a review of a live no-PAT report found rules asserting causes
their counters could not support):

- **Which self-referencing RLS policies recurse (42P17).** A policy whose
  expression subqueries its own table errors only when the re-entered RLS
  expansion again carries a subquery: (a) the policy is `FOR SELECT` or
  `FOR ALL` - either clause, an ALL policy's `WITH CHECK` self-reference fails
  on INSERT even with `USING (true)`; or (b) the policy is write-only
  (INSERT/UPDATE/DELETE) AND some SELECT/ALL policy on the same table contains
  ANY subquery, even against another table. A write-only self-reference whose
  table has only subquery-free SELECT policies, or none, runs. With none, the
  inner lookup sees zero rows (default deny) - three inserts of the same email
  through a `NOT EXISTS` duplicate check all succeeded. `rls_self_reference`
  (high) fires on (a)/(b); `rls_self_reference_latent` (low) on the rest.
- **A stats reset clears n_live_tup AND all four vacuum/analyze timestamps
  together**, and any later VACUUM or ANALYZE re-counts n_live_tup from its own
  scan. So "0 live rows with a vacuum/analyze on record" is a genuinely empty
  table and "0 live rows with none" is the reset signature - the gate
  `stale_table_stats` uses (`maintained` in biggestTables). `pg_class.reltuples`
  is NOT decisive: it survives a reset but a vacuum that skipped all-visible
  pages leaves it as an extrapolation (a queue table read 2946 while empty).
  Postgres resets all cumulative stats on any unclean start (immediate shutdown,
  crash, base backup, PITR - docs monitoring-stats); the reviewed project had
  pgss age, checkpointer `stats_reset` and a null pg_stat_database reset marker
  all pointing at one wipe 10 days earlier, which made 20+ busy tables read as
  "never vacuumed". `statsWindowDays()` now bounds that title.
- **`pg_table_size` = heap + TOAST + FSM/VM, no indexes** (docs
  functions-admin); `pg_relation_size` is the main fork only. Wide vectors are
  TOASTed, so vectorIndexes' `pct_of_table` uses `pg_table_size`.
- **Heap tuples cannot span the 8 kB page and values > ~2 KB are TOASTed**
  (docs storage-toast), so a heap-only bytes/row above 8 KB is never inline
  data. `bloat_estimate_suspect` subtracts index + TOAST bytes before dividing.
- **`scripts/check-pgversions-drift.ts` with `PG_ANALYSER_PGVER_UPDATE=1`
  PRINTS the refreshed table; it does not write `src/pgversions.ts`.** Edit by
  hand and bump `PG_VERSIONS_AS_OF`. The table lagged a quarterly minor release
  (17.10 vs 17.11) for three weeks. `test/pgversions.test.ts` derives its
  expectations from the table so a refresh cannot break it.
- **The installed binary can lag the tree.** A report's `meta.sbperfVersion`
  is the version that produced it; compare against package.json and
  `git log v<that>..HEAD` before attributing a finding to a live rule.

2026-08-11 additions (verified against a self-hosted PG18 pgvector DB + a hosted
PG17 project):

- **pg_stat_statements does NOT always live in `extensions`.** Hosted Supabase
  installs it there; a self-hosted container puts it wherever search_path
  pointed at CREATE EXTENSION time (`public` on the verified DB). Every pgss
  plane is schema-qualified, so collect probes `pg_extension.extnamespace` once
  (QUERIES.pgssSchema) and rewrites every pgss plane (withPgssSchema /
  PGSS_KEYS). Without the probe the 42P01 folds into safe()'s expected-absence
  and ALL pgss planes silently return empty.
- **`int2vector::smallint[]` keeps the ZERO-based lower bound** (`[0:1]={1,2}`),
  so prefix-slicing `pg_index.indkey` must use `[0:cardinality-1]` (the wiki
  form). A 1-based slice compares the FK against the index's SECOND column and
  flags every FK unindexed (fkUnindexed was an always-true lint until
  2026-08-11).
- **Expression indexes carry indkey 0 for every key**, so a halfvec-cast ANN
  index (`hnsw ((embedding::halfvec(384)) ...)`) never matches
  `a.attnum = any (i.indkey)`. unindexedVectors attributes them via pg_depend
  (refobjid=table, refobjsubid=attnum) instead.
- **pg_stat_statements.track=top records only top-level statements** - queries
  inside SQL functions are invisible to every pgss-text heuristic. Verified on
  a graph-workload project whose traversal runs entirely in functions: zero
  recursive-CTE rows in pgss. The filtered_vector_query / recursive_cte_heavy
  heuristics say so in their verify text.
- **Version gates (verified):** pg_stat_io is PG16+; pg_stat_statements jit_*
  fields are PG15+; the checkpoint counters moved from pg_stat_bgwriter to
  pg_stat_checkpointer (renamed columns) in PG17. All three planes gate on
  server_version from the collected pgSettings.

- Advisors REST endpoint `/v1/projects/:ref/advisors/{performance,security}`
  returns `{ lints: [...] }` (richer than the CLI - includes INFO lints).
- KNOWN BUG (2026-07): the hosted `advisors/performance` endpoint runs the
  splinter lint SQL server-side and currently 400s with `42601 syntax error at
  or near "'storage.buckets'"` - the multi-statement storage-buckets lint on the
  prepared-statement path (supabase/cli#4965; fixed in the CLI, not yet on the
  hosted endpoint). `advisors/security` is unaffected. FALLBACK: with a
  superuser --db-url, collect runs the vendored splinter.sql itself over the
  simple-query protocol (multi-statement tolerant) and populates
  advisors.performance from it (splinter.ts + DirectSqlRunner.runMulti). The
  hosted 400 is still recorded as a harmless collection note.
- Generic Postgres Splinter roles: the vendored lints pass text role
  names to `has_*_privilege`, which raises when `anon`/`authenticated` does not
  exist. `collectSplinterLints` first probes `to_regrole('anon'/'authenticated')`
  (read-only SELECT); only when one is absent (or the probe fails) it runs
  `splinterSqlForPostgres()`, which prepends pg_temp helpers that return false
  only for absent roles. With both roles present the vendored SQL runs unchanged,
  so no pg_temp DDL is needed (read replicas, read-only transactions, no TEMP
  privilege). It creates no target roles and leaves splinter.sql
  byte-identical for drift checks. Verified on a throwaway PG19 cluster
  (`acceptance/live-splinter.ts`, wired into `bun run test:live`) and on the
  self-hosted memledger DB: 15 performance + 25 security advisors instead of
  the previous `role "anon" does not exist` collection failure (2026-11-30).
- no-PAT PITR remediation: `pitr_absent` only fires when the
  Management backups plane is absent. In no-PAT mode (`meta.managementApi === false`)
  the remediation is generic self-hosted WAL archiving (archive_mode/archive_command/
  off-site WAL + restore drill); in a PAT run whose backups plane failed (a hosted
  project) it points at the PITR add-on, since archive_mode is not settable there. Regression test covers the wording and the
  PostgreSQL continuous-archiving doc link (e5b4a05).
- Alert metric confirmation: the 2026-11-30 live
  scrape returned 334 TYPE lines (298 unique families). Five CORPUS_GAPS entries were promoted; six
  remain for optional PSI, synthetic `up` and CloudWatch. The committed
  fixture is a full anonymised capture. Management API api-keys needs
  `?reveal=true`; use the `monitoring_metrics` secret for basic-auth metrics
  collection, not the default masked value. Runtime management, transport and
  scrape-init share `apiKeysPath()` + `metricsSecretKey()` (monitoring_metrics
  preferred, service_role fallback); live DirectTransport.metrics returned 200
  with 334 TYPE lines (298 unique families) (1bcbd26).
- Metrics secret on disk: analyze/full/snapshot cache it in memory only;
  scrape-init writes it into generated prometheus.yml. Root .gitignore covers
  both /scraper/ and the default /scraper-live/ (d0c99c9), verified with
  `git check-ignore scraper-live/prometheus.yml`; the pre-existing local
  scraper/prometheus.yml is untracked.
- Memory-pressure recent samples: major faults and swap-in at one timestamp
  are one hot event, so `hotRecent` counts distinct timestamps, matching the
  max-of-fractions grade. Regression: both signals breach at one instant ->
  1 sample, not 2 (7d5ae42).
- Read-only SQL: `POST /v1/projects/:ref/database/query/read-only` runs as
  `supabase_read_only_user`; reaches `extensions.pg_stat_statements`, `pg_statio`,
  catalogs. No DB password needed.
- Metrics endpoint is essentially node_exporter + postgres_exporter + pgbouncer
  + supavisor + gotrue + realtime + postgREST + db_sql, 334 TYPE lines / 298 unique families in the
  2026-11-30 live capture / ~850
  samples on a real project. `collect` captures ALL of it (no curation) into
  analysis.json + the SQLite store - the complete corpus is the product. The
  deterministic report shows only endpoint availability + sample count, not a
  curated metric slice. Design intent (2026-07): collect the whole corpus now;
  analysis/report/PDF becomes an LLM pass over the corpus later. Never gate
  storage behind a display allowlist.
- Metrics endpoint is point-in-time (scrape target), not a TSDB, and takes NO
  time param; the analytics endpoints cap ~24h (verified 2026-07: interval=1day
  returns 24 hourly buckets). So NO single API call yields 30 days of anything -
  time series must be accumulated going forward. pg-analyser does this itself via
  `snapshot` -> SQLite (`store.ts`); no Prometheus/Grafana required. For full
  Grafana dashboards, `export-prometheus` renders the store as OpenMetrics with
  timestamps (`promexport.ts`, TYPE=unknown to sidestep OM suffix strictness);
  `promtool tsdb create-blocks-from openmetrics` (two tokens; ships in the
  prom/prometheus image, run --user 65534) backfills the scrape-init volume so
  Grafana queries history RETROACTIVELY. Verified live vs prom/prometheus:v3.1.0.
  Every scrape is
  stored whole (no allowlist: `collect.ts` captures the full scrape and
  `store.ts` inserts every sample), so counter families (node_cpu/disk/network
  *_total) give rates (CPU%, IOPS, throughput) once >=2 snapshots exist - a
  single scrape of a counter is meaningless. The point-in-time report does not
  render a curated metrics table.
- Per-function invocation stats: `GET /v1/projects/:ref/analytics/endpoints/
  functions.combined-stats?interval=<window>&function_id=<id>` returns
  per-time-bucket `{ request_count, success_count, client_err_count,
  server_err_count, avg/min/max_execution_time }`. Needs the function `id` from
  the functions list, not the slug. collect.ts aggregates buckets per function.
- Analytics timeframe (verified live 2026-07): the `interval` enum is
  `15min | 30min | 1hr | 3hr | 1day | 3day | 7day` (an invalid value 400s with
  the full list in the message). It sets BOTH window and granularity: `7day` ->
  ~8 daily buckets, `3day`/`1day` -> hourly, `<=1hr` -> fine-grained recent.
  Max reach is ~7 days. `iso_timestamp_start`/`iso_timestamp_end` are accepted
  but CLAMPED - a 14/30/90-day range returns only the last few minutes, so they
  do NOT extend history. Applies to both `usage.api-counts` and
  `functions.combined-stats`. Exposed as `--interval` (default 1day); threaded
  through collect.ts. This is the ONLY query window Supabase offers - metrics
  are point-in-time and pg_stat_statements is cumulative-since-reset.
- `supabase inspect report` (the CLI's all-in-one) requires a DB connection
  string (`--db-url`/`--linked` = a password) and emits raw CSV - no findings.
  pg-analyser is PAT-only + ranked findings, and additionally has advisors, metrics,
  RLS audit, txid wraparound, and edge-function stats the CLI lacks. Coverage was
  compared against the CLI's ACTUAL query source
  (github.com/supabase/cli `apps/cli-go/internal/inspect/*/*.sql`), not its help
  text. NOTE: the CLI's vacuum-stats has NO txid/relfrozenxid logic (it is
  autovacuum-threshold analysis) - pg-analyser's txid check is original. Bloat
  estimation and traffic-profile are implemented in src/sql.ts.
- The endpoints pg-analyser depends on are asserted against the upstream OpenAPI spec
  by `scripts/check-api-drift.ts` in CI - this is how we stay in sync without a
  CLI dependency or manual tracking. Two layers: PRIMARY (pass/fail) checks the
  LIVE served spec (`api.supabase.com/api/v1-json`) - ground truth for what the
  deployed API accepts; CROSS-CHECK (advisory `::warning::`) diffs live against
  the version-controlled docs copy (`supabase/supabase` `apps/docs/spec`), which
  is generated from the API and can lag a deploy. When you add/rename a
  Management API call in `management.ts`, update the manifest in that script.
- **Network restrictions refuse the connection itself** (2026-10-02, observed on a
  no-PAT superuser sweep): a caller IP outside the project's allow list fails
  EVERY SQL plane (and the splinter advisors) with `(EADDRNOTALLOWED) address not
  in tenant allow_list: {a, b, c, d}`; the octets are the rejected caller IP. Grafana trends still succeed, so trend-derived
  findings appear; `sqlUnreachable()` (render.ts) keys off the failed `sql:dbSize`
  probe to mark the sweep line PARTIAL, set the index row error, and caveat the
  verdict. Remedy is customer-side: they add the caller's /32 for the run.

## See also

- `docs/pgbench.md` - tested pgbench verification companion (benchmark a fix,
  then `pg-analyser diff` to see it land in pg_stat_statements)
- `~/.pi/agent/skills/supabase-postgres-best-practices` - source of the perf queries
- `~/.pi/agent/skills/supabase` - API/CLI/auth reference
- `~/.pi/agent/skills/design-utilitarian` - report visual ethos
