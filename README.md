# pg-analyser

(renamed from `sbperf` 2026-08-11 - `PG_ANALYSER_*` env is canonical, `SBPERF_*`
is mapped at startup by `src/envalias.ts`; `~/.pg-analyser/` falls back to
`~/.sbperf/`; the GitHub repo rename redirects the old URL.)

Supabase performance analysis. Pulls advisors, read-only SQL diagnostics,
project config, and infra metrics, and renders a self-contained **HTML + PDF**
report you can drag straight into an email or Slack.

**PAT-first**: one reproducible command produces the whole report from just a
Personal Access Token - the Management API, read-only SQL, and the project
metrics endpoint, no superuser connection string and no manual dashboard
screenshots to assemble. Two optional tiers extend it: a superuser `--db-url`
adds full-access SQL (real `inspect`, all schemas, any Postgres) on top of the
PAT, and a **no-PAT** mode audits a project you only have a DB connstring for
(superuser SQL + self-hosted splinter advisors + Grafana trends, all driven by
one `--profile` JSON). See the [superuser](#superuser-sql-your-own-projects---db-url)
and [no-PAT](#no-pat-audit-by-connstring---no-pat----profile) sections below.

## Requirements

| For                 | You need                                                                                | If missing                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Running from source | [Bun](https://bun.sh) (`curl -fsSL https://bun.sh/install \| bash`)                     | `bun: command not found` at the shell. Or use the compiled binary (below), which needs nothing.       |
| Auth (PAT modes)    | A Supabase **Personal Access Token** - `SUPABASE_ACCESS_TOKEN`, or run `supabase login` | PAT-only commands exit with an actionable missing-PAT error (`no access token ...` or `no PAT and no --db-url ...`). No-PAT mode runs on a superuser `--db-url` instead. |
| `pdf` / single-project `full` | A system **Chrome/Chromium** on PATH (or `PG_ANALYSER_CHROME=/path/to/chrome`) | `pdf` and single-project `full` exit with `no Chrome/Chromium found ...`. Multi-project sweeps warn `no PDF` and continue. `analyze` and `report` (HTML) work without it. |

pg-analyser checks each of these and fails with an actionable message - it never
silently produces a broken report.

## Quick start

```bash
bun install
cp .env.example .env          # add SUPABASE_ACCESS_TOKEN (or: supabase login)

bun run src/index.ts full --ref <project-ref>
# -> reports/<org>/<project>-<ts>/{analysis.json, report.html, report.pdf}
#    (analyze/report need no browser; pdf/single-project full need Chrome/Chromium)
```

Your **project ref** is the 20-char id in the dashboard URL
(`supabase.com/dashboard/project/<ref>`) or from `supabase projects list`.
Run `pg-analyser --help` for the full command list.

Or step by step:

```bash
bun run src/index.ts analyze --ref <ref> --out ./reports/myproject
bun run src/index.ts report  ./reports/myproject    # report.html (technical + business)
bun run src/index.ts pdf     ./reports/myproject    # report.pdf
bun run src/index.ts summary ./reports/myproject    # optional plain-language one-pager (summary.html)
bun run src/index.ts narrate ./reports/myproject    # executive summary (optional LLM pass / copy-paste)
bun run src/index.ts import-trends ./reports/myproject series.csv  # merge external trends
```

Two run-comparison commands work over a pair of report dirs (or the two most
recent history-store snapshots via `--ref`):

```bash
bun run src/index.ts diff  ./reports/before ./reports/after   # findings delta + per-queryid window deltas (calls, window mean, blocks read; statements not called in the window)
bun run src/index.ts diff  --ref <ref>                         # same, over the two latest snapshots
bun run src/index.ts check ./reports/myproject --fail-on high  # CI gate: exit 1 if findings breach the threshold
#   --category Performance|Security|Capacity   scope the gate to one category
#   --new-since ./reports/baseline             gate only on NEWLY-appeared findings
```

`report`/`pdf` emit a single combined document (`report.html` / `report.pdf`)
structured as a pyramid: verdict + executive summary up top, then a **Resource
snapshot** (30-day capacity/cost charts), **Healthy** observations, and
**Findings worth addressing** - each with an observation lede followed by
_why it matters / Fix / Verify_ - over the full evidence drill-down. `summary` remains as an optional standalone plain-language one-pager
for a non-engineering audience.

## Install as a command (`pg-analyser`)

The examples above use `bun run src/index.ts ...` (the raw dev invocation). To
get a real `pg-analyser` command, pick one:

**Compiled binary** (no Bun at runtime, fastest startup - best for just using it):

```bash
bun run build              # -> ./pg-analyser (standalone, embeds the Bun runtime; gitignored)
mv pg-analyser ~/.local/bin/    # or anywhere on your PATH
pg-analyser full --ref <ref>    # works anywhere
```

Rebuild after code changes (`bun run build && mv pg-analyser ~/.local/bin/`).
The build bakes in the git commit (`pg-analyser --version` prints `0.12.0+<sha>`,
and reports carry it), and a binary run inside this checkout at a different
commit prints a one-line warning to rebuild.

**`bun link`** (tracks live source, no rebuild - best while developing):

```bash
bun link                   # uses the `bin` + shebang in package.json
pg-analyser full --ref <ref>    # runs current src/ instantly; needs Bun installed
```

Both give the same `pg-analyser <command>` UX; the rest of this README writes
`pg-analyser ...` interchangeably with `bun run src/index.ts ...`.

Audit every project in the account (writes an `index.html` linking them all):

```bash
bun run src/index.ts full --all [--org <organization_id>]
```

**Maximal coverage in one command:** if you also have superuser connstrings for
some projects, `full --all` auto-upgrades any project whose ref matches a
connstring (`--db-config` / `--db-url` / `PG_ANALYSER_DB_URL` / an auto-loaded
`./pg-analyser.databases.json`) to the **superuser SQL tier** - unlocking WAL-dir
size, `pg_hba` weak-auth, measured bloat (`pgstattuple_approx`), and `--amcheck` - while the PAT still
enumerates projects and serves the API planes + metrics. Projects without a
connstring stay on the PAT read-only tier. The run header reports the split.

```bash
pg-analyser full --all --db-config pg-analyser.databases.json            # PAT + superuser fleet audit
pg-analyser full --all --db-config pg-analyser.databases.json --amcheck  # + index integrity checks
```

Audit a **specific subset** of projects into the same combined index (PAT-only,
no `--db-url`). `--ref` is repeatable and also accepts comma/space-delimited
lists; `--ref-file` reads refs from a `.txt` (one per line) or `.csv`:

```bash
bun run src/index.ts full --ref <ref1> --ref <ref2>     # repeat
bun run src/index.ts full --ref <ref1>,<ref2>,<ref3>    # comma (or space) list
bun run src/index.ts full --ref-file refs.txt           # one ref per line
bun run src/index.ts full --ref-file projects.csv       # any 20-char ref column
```

These write to `reports/refs-<ts>/` with the same org -> project grouping +
combined `index.html` as `--all`, scoped to just those refs (stack `--org` on
top to filter further). Lists + repeats + files combine and are deduped. A
`--ref-file` with headers/name/region columns is fine - any 20-lowercase-letter
token is picked up by shape and everything else is ignored; a file with content
but no ref fails loud. `snapshot` also takes multiple refs (loops each into the
history store); `analyze` does not (it writes a single `analysis.json`).

Accumulate 30-day trends with no external infra (see below):

```bash
bun run src/index.ts snapshot --ref <ref>   # schedule hourly; appends to ~/.pg-analyser/history.db
bun run src/index.ts report <dir>            # draws trends from accumulated snapshots
```

## What it collects

- **Advisors** - performance + security lints (Management API; richer than the
  CLI). With a superuser `--db-url`, self-hosted `splinter.sql` runs as a
  fallback when the hosted advisor endpoint 400s, and is the sole advisor source
  in no-PAT mode
- **Data API surface** - the relations `anon` and `authenticated` can reach in
  the schemas PostgREST exposes (`/v1/projects/{ref}/postgrest`, of which only
  `db_schema` is kept), the exposed ones that served no successful
  `/rest/v1/` request in the last 7 days of `edge_logs` (one logs query per
  day), and, once 10 or more turn up, names that never got a success: existing
  relations answering 401/403 (the code tells the caller the table exists)
  and unknown names answering 404. Without a PAT the exposed schemas are
  assumed to be Supabase's default (`public`, `graphql_public`, said in the
  finding) and the usage half is skipped
- **Read-only SQL** - `pg_stat_statements` outliers + most-frequent queries
  (keyed by `queryid` for cross-run regression tracking), **per-query I/O depth**
  (temp-file spill, disk-read miss, latency variance), global + **per-table I/O
  attribution** (heap/index/**TOAST** cache-hit % from `pg_statio` - flags a
  table de-toasting a large out-of-line column from disk every scan, the
  IO-saturation trap the global ratio hides), biggest tables (with TOAST size
  isolated), unused indexes, duplicate indexes,
  sequential-scan-heavy tables, estimated bloat, traffic profile (read/write
  ratio), threshold-aware autovacuum lag, txid **and multixact** wraparound,
  **tables never (auto)vacuumed**, **unindexed foreign keys** (slow cascades),
  **invalid indexes** (failed CONCURRENTLY builds), **top WAL-generating
  statements** (write-amplification attribution), **visibility-map readiness**
  (index-only-scan efficiency), replication-slot lag, connection state + per-role
  usage, **point-in-time contention** (locks, blocking, long-running +
  idle-in-transaction backends, captioned as snapshots), **table write churn**
  (writes per live row per day over the table-counter window, with
  delete-and-reinsert and no-op-upsert hints; the window comes from
  `pg_stat_database.stats_reset` only), **statement_timeout headroom**
  (`pg_stat_statements` max/mean against the effective timeout of the role that
  ran each statement, from `pg_db_role_setting` precedence), **lock-table
  headroom** (the relations a single-transaction drop, restore or ownership
  change would lock against `max_locks_per_transaction x (MaxBackends +
  max_prepared_transactions)`, `out of shared memory` errors in the server log,
  and serializable predicate-lock use against its own table), and on PG16+
  **`pg_stat_io`** (client backends' share of shared-buffer relation writes vs
  the background writer and checkpointer, with `maxwritten_clean`; the
  ordinary-query hit ratio and bulkread share added to the cache-hit finding)
- **Lock-contention detection** - a lock-queue cascade (a DDL statement queued
  behind long readers, then every new reader queued behind the waiting DDL,
  because Postgres grants locks in queue order) is transient and invisible to a
  point-in-time snapshot, so pg-analyser detects it three ways plus a posture check:
    - **Config posture** (`lock_forensics`, any tier) - flags `log_lock_waits=off`
      (lock waits leave no trail) and the absence of a session/role-scoped
      `lock_timeout` (a blocked migration waits indefinitely). Guidance is
      session/role-scoped only; a cluster-wide `lock_timeout` is never
      recommended. Emits a positive when `log_lock_waits=on`.
    - **Retrospective from server logs** (`lock_wave`, superuser + probe-gated) -
      parses the server log for `still waiting for ...Lock` bursts and
      timeout-cancellations, buckets them per minute, and scores the worst
      10-minute window (with the contended relation named). A probe first
      confirms the logs are readable, how far back they reach, and which node
      served them; the lock-wave tail reads are bounded (<=4 MB/file, <=20
      MB/run) and compressed rotations are skipped. A second pass reads every
      uncompressed file newest-first in 16 MB windows (<=256 MB/run), filtered
      server-side to restart, statement-timeout-cancellation, corruption,
      collation-version and lock-table (53200) lines (freeze
      warnings are read from the bounded tails only); cancellations are kept as counts per day and role (finding
      `statement_timeout_cancellations`, folded into
      `statement_timeout_headroom`). **Privacy (lock-wave parser): only parsed counts and reconstructed,
      literal-free sample phrases are stored, plus a bounded set of per-event
      metadata (relation, pid, application/user names, holders, queue and wait
      duration) - never raw log text or query literals**. Raw log query text cannot
      reach `analysis.json` through this parser (pg_stat_statements text, cut to
      160 chars, is stored elsewhere in it); application and user names remain
      visible.
    - **Retrospective from metrics** (`contention_episode`) - a mass-cancellation
      event is a synchronized burst of transaction rollbacks, active backends,
      and share-lock counts. The 30-day trend panels average a 10-minute event
      into invisibility, so this is a *separate* Prometheus scan at native
      resolution over a short window (`--incident-scan-days`, default 7).
      Severity is correlation-gated - a single noisy series never reaches HIGH.
    - **Live during collection** (`live_lock_contention`) - a few wait-event
      samples taken during the run; repeated `Lock` waits mean contention is
      happening right now (point-in-time, not retrospective).
- **Data integrity** - page-checksum failures (`pg_stat_database`, any mode) and
  opt-in **amcheck** (`--amcheck`): `bt_index_check` on app B-tree indexes, plus
  `verify_heapam` under `--amcheck heap`. Superuser + amcheck-installed only;
  pg-analyser never installs the extension
- **Disk / capacity** - provisioned volume vs used vs reclaimable (bloat + unused
  indexes + slot-pinned WAL) -> an **over-provisioned downsize candidate** with a
  true-footprint estimate; the grow-only **autoscale** policy and the org
  **`disk_modifications`** entitlement (whether the plan can resize disk without a
  compute upgrade); `pg_wal` directory size (superuser)
- **Config tuning** - static GUC sanity from `pg_settings`: work_mem worst-case
  blast radius vs RAM, unbounded `statement_timeout` / `idle_in_transaction`,
  `checkpoint_completion_target`, `track_io_timing` off, and a RAM-relative
  `maintenance_work_mem` check (Supabase tier-scales it, so small-tier defaults
  are not flagged)
- **Public-schema privilege** - flags `PUBLIC` retaining `CREATE` on schema
  `public` (a privilege-escalation surface; modern Postgres revokes it)
- **RLS policy audit** - flags policies re-evaluating `auth.*()` per row (should
  be wrapped in `(select ...)`; 94-99% latency win per Supabase's guide) and RLS
  policy columns without a covering index (seq scan per row check)
- **Security config** - the DB IP allowlist (network restrictions), SSL
  enforcement, and GoTrue auth config (MFA required, password policy, anonymous
  sign-ins, JWT expiry, email auto-confirm) turned into pg-analyser-original Security
  findings (not just advisor-lint passthrough)
- **Auth adoption** - user / confirmed / 30-day-active counts + MFA enrolment,
  from `auth.*` (SQL, so it works in no-PAT mode too)
- **Scheduled jobs (pg_cron)** - per-job run health over the last 7 days
  (failed-run count, last run) - the ETL/automation plane the advisor can't see
- **Extensions** - full extension inventory + an outdated-version nudge, plus
  pgvector ANN-index health (a vector column with no HNSW/IVFFlat index),
  enriched with dimension + storage strategy + an out-of-line flag (EXTENDED
  vectors past ~500 dims are TOASTed, so exact scans de-toast from disk;
  remediation names HNSW / halfvec / `SET STORAGE PLAIN`). Vector-search
  statements (the `vectorStatements` plane: the top 20 statements with a
  pgvector distance operator by total time, 1000-character text) are matched
  for shapes that cannot use the table's ANN index - the distance computed for
  every row before ORDER BY ... LIMIT (`vector_query_no_index_shape`, a text
  match on tables of 8 MiB+ with an HNSW/IVFFlat index; only EXPLAIN shows the
  plan); partial HNSW indexes with `idx_scan` 0 are listed with their bytes
  (`hnsw_partial_never_scanned`); and a filter on a global HNSW index names
  `SET hnsw.iterative_scan` when pgvector is 0.8.0 or later. An older
  `analysis.json` without the plane falls back to the 160-character top-N text.
- **Metrics-derived signals** - cumulative deadlocks, work_mem spill to disk
  (temp-file rate), and a `postgres_changes` -> Broadcast nudge for realtime at
  scale (swap occupancy is kept as a trend series, not a finding - static swap
  occupancy is not a memory-pressure signal; a sustained swap-in rate feeds
  `mem_pressure_paging`)
- **Config** - Postgres version + upgrade drift, disk spec/util, pooler mode, PG tuning params (`pg_settings`)
- **Inventory** - edge functions (with per-function invocation stats: request
  volume, 5xx rate, execution time), storage buckets + object usage
- **Infra metrics** - the COMPLETE scrape (node_exporter + postgres_exporter +
  pgbouncer + supavisor + gotrue + realtime + postgREST, 334 TYPE lines / 298 unique families in the 2026-11-30 live capture) captured
  in full to `analysis.json`; no curation. The HTML report shows endpoint
  availability and the number of parsed metric samples, not a curated metric slice.
  The whole corpus is in the data + the history store. 30-day
  trends accumulate via `snapshot` (see below)

Reports are structured as a pyramid: a ranked **findings summary** (Performance /
Security / Capacity) with a severity bar up top, a **Resource snapshot**, a
**Healthy** pass (confirmed-healthy checks, only asserted when actually
measured), findings, capabilities, infrastructure and PG tuning params, then
collapsible evidence drill-downs with inline-SVG bar charts. Five drill-downs
(collation, server-log corruption, configuration state, database size gap,
SLRU) render only when a finding cites them, since their planes hold rows on
every healthy server; the corruption section shows families, SQLSTATEs,
relations and per-day counts, never log lines, and the configuration section
redacts credential-like parameter values in SQL. Paused/unreachable projects render an honest degraded
state, not misleading empties.

Every heuristic is grounded in `docs/heuristics.md` (thresholds cite Supabase/
Postgres sources). An on-by-default, soft-fail **sync check** logs and records
in `analysis.json` the catalog vintage and whether the vendored advisor lint
SQL still matches upstream `supabase/splinter`; offline, it records a "sync check skipped" note and the run carries on, so runs stay
reproducible (`--no-sync-check` to disable). Live advisor lints are fetched per
run and are always current.

To *prove* a fix worked (not just that the finding disappeared), `pg-analyser bench`
wraps pgbench with methodology guardrails - client-saturation checks, warmup +
repetition with stability detection, exact p50/p95/p99 from the per-transaction
log, a pg_settings snapshot per run, and a run history you can `--compare`
(the perf delta sits next to the config delta):

```bash
bun run src/index.ts bench --db-url "$C" -b tpcb-like --init --yes   # one-time table setup
bun run src/index.ts bench --db-url "$C" -f myquery.sql --name baseline
# change one GUC, then:
bun run src/index.ts bench --db-url "$C" -f myquery.sql --name work_mem-64MB
bun run src/index.ts bench --compare 1 2   # tps/p95/p99 delta + pg_settings diff
bun run src/index.ts bench --list          # run history
```

[`docs/pgbench.md`](docs/pgbench.md) is the companion guide (methodology,
Supabase connection endpoints, custom scripts, what pgbench can and can't
tell you); [`docs/bench-design.md`](docs/bench-design.md) is the design note.

## Choosing a timeframe

Supabase only lets you pick a window for the **analytics** endpoints (API
request volume + edge-function stats). Use `--interval`:

```bash
bun run src/index.ts analyze --ref <ref> --interval 7day
```

Enum: `15min | 30min | 1hr | 3hr | 1day | 3day | 7day` (default `1day`). It sets
both window and granularity - `7day` gives ~daily buckets, `3day`/`1day` hourly,
`<=1hr` fine-grained recent. **Max reach is ~7 days**; arbitrary ISO ranges are
clamped by the API and don't extend history.

Everything else has no query window: infra **metrics** are a point-in-time
scrape, and **pg_stat_statements** / SQL diagnostics are cumulative since the
last stats reset (the report shows the reset age). For longer horizons, use the
history store (`snapshot` -> trends) - that's the only way to see beyond ~7 days.

## Auth

Either:

- set `SUPABASE_ACCESS_TOKEN` (a Personal Access Token), or
- just run `supabase login` - pg-analyser reads the CLI's stored token from
  `~/.supabase/access-token` automatically when the env var is unset.

(Resolution order: env var first, then the CLI token.) The per-project
metrics secret (`monitoring_metrics`, with legacy `service_role` fallback) is
auto-fetched with `reveal=true`. Analyze/full/snapshot cache it in memory only;
`scrape-init` writes it into the generated `prometheus.yml`, whose default
directory is gitignored.

**Project-scoped tokens** work. Measured 2026-12-01 with a token scoped to
one organization's projects (`analyze` against one of them): every plane
collected - API keys with `reveal=true`, the metrics endpoint, read-only
SQL, advisors, config, backups, logs, the Data API surface - except the org
entitlement (can disk be modified without a compute upgrade), which needs
`organizations_read` and is recorded as a collection note. `--all` lists only
the projects the token can see; without `organizations_read` the output is
grouped by organization id instead of the organization's name.

### Superuser SQL (your own projects): `--db-url`

The default SQL tier is the PAT read-only runner (`supabase_read_only_user`) -
no password, so it audits a project you only have a PAT for. When you
have superuser access (your own project's `supabase_admin` connstring, or any
Postgres), pass `--db-url` (or `PG_ANALYSER_DB_URL`) to run the diagnostics with full
access instead:

```bash
PG_ANALYSER_DB_URL='postgresql://supabase_admin:...@...pooler.supabase.com:6543/postgres' \
  bun run src/index.ts analyze --ref <ref>
```

With a single `--ref`, `analyze`, `snapshot` and `full` refuse a lone
connstring whose project ref (pooler `role.<ref>` username, `<ref>.supabase.co`
host, or the config entry's `ref`) differs from `--ref`, instead of filing
another project's SQL under it. A connstring with no derivable ref (any
non-Supabase Postgres) takes `--ref` as its ref, so that check cannot catch it.
Runs with several `--ref` never use a lone connstring. Bun also loads `./.env`,
so a `PG_ANALYSER_DB_URL` (or legacy `SBPERF_DB_URL`) there counts.

This unlocks all schemas, real `inspect`-depth diagnostics, multiple/non-Supabase
databases, and (via `pg_stat_statements_reset()`) true query windows. It also
recovers the **Performance Advisor** when Supabase's hosted `advisors/performance`
endpoint is failing (a known splinter lint bug that 400s server-side): with a
`--db-url`, pg-analyser runs the vendored splinter lints itself over the simple-query
protocol and fills in the performance findings the API dropped. The PAT is
still used for the API planes (advisors, config, health) and the metrics
endpoint. The connstring is a secret - it's read from the flag/env and never
written to `analysis.json` (only which tier was used).

The superuser tier also enables checks the read-only user is denied: `pg_wal`
directory size (`pg_ls_waldir`), `pg_hba` weak-auth rules, the configuration
file state (`pg_file_settings`) and the database-directory file scan behind the
size-gap finding (`pg_ls_dir`), measured reclaimable
bloat (`pgstattuple_approx` on the 5 largest tables by heap + TOAST of 100 MB or
more, measuring the TOAST relation too, only when the `pgstattuple` extension is
already installed; dead tuples are exact, free space approximate; the finding
adds `n_dead_tup` and dropped columns and, with ~0 dead tuples, says only a
rewrite reclaims it - pg_repack, VACUUM FULL, or on PG19+ the built-in
`REPACK (CONCURRENTLY)`), and opt-in **data-integrity** via `--amcheck`:

```bash
pg-analyser analyze --ref <ref> --db-url "$C" --amcheck        # bt_index_check (light, AccessShareLock)
pg-analyser analyze --ref <ref> --db-url "$C" --amcheck heap   # + verify_heapam (heavy - reads every page)
```

`--amcheck` runs only when the `amcheck` extension is already installed - pg-analyser
never `CREATE`s it. `bt_index_check` raises on a corrupt B-tree (surfaced as
`index_corruption`); `verify_heapam` reports heap corruption row-by-row
(`heap_corruption`). Both are opt-in because `verify_heapam` is I/O-heavy on a
live database.

> **On Supabase**, amcheck is bundled but `supautils`-gated as "unsafe", so the
> regular `postgres` role cannot install it. Connect as the true superuser
> (`supabase_admin`) and run `CREATE EXTENSION amcheck;` once, then re-run with
> `--amcheck`. If the extension is absent, pg-analyser records a clear collection
> note (naming the `supabase_admin` requirement) rather than failing.

#### Read replicas

On both SQL tiers the primary's `pg_stat_replication` gives one finding,
`replica_replay_lag` (replay lag and bytes behind per standby, split into
not-sent / not-flushed / not-replayed). Its state, LSN and lag columns are NULL
unless the role is a superuser or a member of `pg_read_all_stats` (`pg_monitor`
includes it); a note says so when walsenders are hidden. To read a replica itself,
pass its connstring, repeatable, to `analyze` or a single-database `full`:

```bash
pg-analyser analyze --ref <ref> --db-url "$PRIMARY" --replica-db-url "$REPLICA"
```

Each replica is probed read-only (the connstring is never stored; the report
keeps an ordinal label and the host): recovery conflicts by type, replay state
sampled twice a few seconds apart (`PG_ANALYSER_REPLICA_SAMPLE_MS`, default 3000)
so a stall is told from an idle primary, temp-file volume, and the settings that
must match the primary. Findings: `replica_recovery_conflicts`,
`replica_replay_stalled`, `replica_settings_diverge` and
`replica_hot_standby_params_low` (high: a replica below the primary on
`max_connections`, `max_worker_processes`, `max_wal_senders`,
`max_locks_per_transaction` or `max_prepared_transactions` cannot keep replaying).
A replica that is unreachable or not in recovery is a collection note.

#### Multiple databases

`--db-url` is repeatable, and there's a gitignored config file. `full` sweeps
them into per-DB report dirs + an `index.html`; `snapshot` records each into the
history store. The Supabase project ref is auto-derived from each connstring
(pooler `role.ref` username or `db.<ref>.supabase.co` host), so a bare list Just
Works:

```bash
bun run src/index.ts full --db-url "$DB1" --db-url "$DB2"
```

Or a config file (`pg-analyser.databases.json`, gitignored - it holds connstrings):

```json
[
  {
    "name": "prod",
    "dbUrl": "postgresql://supabase_admin.<ref>:...@...:5432/postgres"
  },
  {
    "name": "legacy",
    "ref": "myref",
    "dbUrl": "postgresql://user:...@host:5432/db"
  }
]
```

```bash
bun run src/index.ts full --db-config pg-analyser.databases.json
```

`ref` is optional when derivable; set it explicitly for non-Supabase strings.

### No PAT: audit by connstring (`--no-pat` / `--profile`)

You can audit a project you have a **superuser connstring for but no PAT** - the
no-PAT path, equivalent to `supabase inspect db` plus ranked findings,
advisors, and trends. With no `SUPABASE_ACCESS_TOKEN` resolvable but a `--db-url`
(or `PG_ANALYSER_DB_URL` / `pg-analyser.databases.json`), pg-analyser runs transport-free:

- SQL diagnostics via the superuser connstring;
- advisors from the self-hosted splinter lints (both **performance** and
  **security**);
- 30-day trends from Grafana if configured (below).

Management-API-only planes (compute/disk provisioning, backups, pooler config,
the metrics scrape, edge/API analytics) are skipped, and the report says so.

Force it with `--no-pat` (or `PG_ANALYSER_NO_PAT=1`) so a resolvable **CLI** token
(`~/.supabase/access-token`) is ignored - otherwise the audit would
silently try PAT mode against a project it can't see:

```bash
bun run src/index.ts full --no-pat --db-config pg-analyser.databases.json
```

#### One-file profile: `--profile`

For a repeatable no-PAT setup, put everything in one gitignored JSON and
run `full --profile <file>`. It carries forced-no-PAT, the region-mapped Grafana
credentials (each region is a separate load balancer, so a **per-region**
cookie), and the target databases:

```json
{
  "noPat": true,
  "grafana": {
    "hostTemplate": "https://grafana-{region}.example.com",
    "datasourceUid": "<prometheus-datasource-uid>",
    "matcher": "<label>=\"<prefix>-{ref}\"",
    "regions": {
      "ap-southeast-1": { "cookie": "<that region's session cookie>" },
      "eu-central-1": { "cookie": "<...>", "uid": "<per-region uid override>" }
    }
  },
  "databases": [
    {
      "name": "db-a",
      "dbUrl": "postgresql://<role>.<ref>:PW@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres"
    },
    {
      "name": "db-b",
      "dbUrl": "postgresql://<role>.<ref>:PW@aws-0-eu-central-1.pooler.supabase.com:6543/postgres"
    }
  ]
}
```

```bash
cp pg-analyser.profile.example.json pg-analyser.profile.json   # gitignored; fill it in
bun run src/index.ts full --profile pg-analyser.profile.json
```

The sweep derives each project's **region** from its connstring, maps it to that
region's Grafana host/uid/cookie, and substitutes the project `{ref}` into the
matcher - so one profile spans projects across regions, each hitting its own
regional Grafana. A database whose region has no entry, a region key that is not an AWS region
name, or an entry with no host/uid stops the run with a `config error` before
any database is touched. A database that should run without trends goes in a
separate profile with no `grafana` block, chained with another `--profile`. The filename is free (it's passed to `--profile`);
keep it matching the `pg-analyser.profile.json` / `pg-analyser.*.profile.json` gitignore
pattern so the cookies + connstrings are never committed.

**PAT + profile (keep the graphs AND the Management-API planes):** the profile
defaults to `"noPat": true` (the multi-organisation mode - DB connstring + Grafana
only). Set **`"noPat": false`** in the profile and, as long as a
`SUPABASE_ACCESS_TOKEN` is resolvable, the run uses the PAT for the API planes +
metrics (disk/autoscale/entitlement, backups, pooler, security config, hosted
advisors) *and* the profile's per-region Grafana for the trend charts *and* the
superuser connstrings for deep SQL. That's the fullest possible report: platform
metadata from the PAT, graphs from Grafana, deep SQL from the connstring. With
`"noPat": true` (or the `--no-pat` flag / `PG_ANALYSER_NO_PAT=1`) the PAT is ignored
and those API planes are skipped - which is why a default profile "loses" the
Management-API findings.

`--amcheck` works with the profile sweep too (it runs on each profile database,
which are superuser connstrings): `full --profile pg-analyser.profile.json --amcheck`
is the single command for PAT planes + Grafana graphs + deep SQL + integrity
checks (with `"noPat": false` in the profile). amcheck still needs the extension
installed as `supabase_admin` per project (see the `--amcheck` note above).

## 30-day trends

No Supabase API returns 30 days of infra history - the metrics endpoint is a
point-in-time scrape, and the analytics endpoints cap at about 7 days. Time series
**must** be accumulated going forward (via `snapshot` -> the SQLite store), or
pulled from a Grafana/Prometheus that already has the history (see above).

### Trends become suggestions (data-aware)

With real history - Grafana (instant) or enough accrued snapshots - the trend
series drive **capacity findings**, not just charts:

- **CPU** sustained high -> upsize; consistently idle over >=14d -> downsize
  candidate (both directions).
- **Memory** sustained near the ceiling -> upsize.
- **Disk / root FS** rising -> projected days-to-full (upsize before the cliff),
  with the horizon capped to ~3x the observed span so a short history never
  claims a far-future date.

The analysis is **data-aware**: every trend finding is gated on enough points
over enough span, so it stays dormant on a single snapshot and fires only once
there's a window to trust - and the window auto-scopes to a young project's real
age (a 7-day-old project is analysed over 7 days, not a mostly-empty 30). Healthy
trends produce affirmative "looking good" notes, so both over- and
under-provisioned are surfaced.

```bash
# schedule this (e.g. hourly cron / systemd timer):
bun run src/index.ts snapshot --ref <ref>
#   -> collects a full snapshot, appends to ~/.pg-analyser/history.db (SQLite),
#      prunes snapshots older than 90 days (--retention-days N, 0 = keep all)

# then any report draws trends from whatever history has accumulated:
bun run src/index.ts report <dir>
```

Trend series are downsampled at render time to ~300 points per panel (bucketed
average, the way Grafana renders a wide range), so a long history still draws a
clean sparkline. Snapshot resolution is your cron cadence; retention is a flat
prune at `--retention-days`.

Trends need >=2 snapshots to compute rates. Resource gauges (database
connections/size, memory/disk utilization and similar point-in-time values)
plot directly; **counters** (`node_cpu_*`, `node_disk_*`, `node_network_*`)
become CPU utilization %, disk IOPS, and throughput once two snapshots exist -
exactly the panels a Grafana node_exporter dashboard shows. History is not
retroactive; it accrues from your first `snapshot`.

The metrics are a mix of **node_exporter** (host), **postgres_exporter** (DB),
and - only from a Prometheus that also scrapes **AWS CloudWatch** - the EBS
burst-balance panels. The Supabase metrics endpoint and the history store carry
no CloudWatch, so the two `EBS ... balance (%)` panels appear only with a
CloudWatch-scraping `--prometheus` source. The report labels which source fed
the Resource snapshot (Prometheus/Grafana, the history store, or imported
series) and, when EBS is absent from an infra source, says so - a missing panel
isn't a health signal.

Flags: `--store <db>` (default `~/.pg-analyser/history.db`, keyed by ref so one
store holds every project), `--retention-days <n>`. For a Prometheus/Grafana
source, the trend **query window** is `--trend-days <n>` (default 30;
`PG_ANALYSER_TREND_DAYS`, or a profile's `trendDays`) and auto-scopes down to
the project's real data span. The SQLite store path loads all unpruned
snapshots for the ref and does not apply `--trend-days`.

### Feed the corpus to Grafana (retroactive)

The SQLite store is the collection source of truth; for full Grafana dashboards,
export it to Prometheus rather than reading the SVG trends. `export-prometheus`
writes the whole accumulated corpus as OpenMetrics with timestamps:

```bash
bun run src/index.ts export-prometheus /tmp/out --ref <ref>   # or omit --ref for all
```

It prints the exact `promtool` backfill command (promtool ships inside the
`prom/prometheus` image - no host install). Import straight into the
`scrape-init` stack's data volume, restart, and Grafana queries the full history
**retroactively** - Prometheus can't scrape the past, but it can ingest
backfilled blocks. Verified end-to-end against `prom/prometheus:v3.1.0`.

### Alternate source: an existing Prometheus

If you already run Prometheus scraping the metrics endpoint, skip the store and
pull trends from it instead:

```bash
bun run src/index.ts scrape-init --ref <ref>   # writes scraper-live/ (Prometheus + Grafana)
cd scraper-live && docker compose up -d
bun run src/index.ts full --ref <ref> --prometheus http://localhost:9090
```

The generated stack (compose layout, scrape config, the clean-room Grafana
dashboard scoped on the native `supabase_project_ref` label, the auto-scoped
query window, multi-project scrapes, retroactive backfill, and verification
commands) is documented in detail in
[`docs/grafana-prometheus.md`](docs/grafana-prometheus.md).

`--prometheus` trends take precedence over the history store when both exist.

### Alerting rules from the same thresholds

Supabase serves the metrics endpoint but no in-product alerting. `alerts-init`
emits the heuristics catalogue as a Prometheus alerting-rule pack - every
expression is a trend-panel query and every catalogue threshold comes from
`THRESHOLDS`, so a rule and the report card behind it cannot disagree. Alert-only
edge cases such as OOM's literal nonzero rate and `scrape_down` are spelled out
in the rule table:

```bash
bun run src/index.ts alerts-init --ref <ref>   # writes alerts-pack/alerts.yml + EXCLUSIONS.md
bun run src/index.ts alerts-init --ref '~.+'   # multi-project: label-present matcher (supabase jobs only)
```

No PAT and no database - it is pure generation. `scrape-init` ships the same
pack already mounted. Findings with no metric behind them (bloat, unused
indexes, advisors) are NOT emitted as rules; `EXCLUSIONS.md` lists every one and
why. See [`docs/alerts.md`](docs/alerts.md).
For an **auth'd** datasource - e.g. a Grafana datasource-proxy path
(`.../api/datasources/proxy/uid/<uid>`) - add auth: `--prometheus-token <t>` (a
service-account bearer) or, when Grafana sits behind an SSO proxy that a
token can't traverse, `--prometheus-cookie '<session cookie>'` (env:
`PG_ANALYSER_PROMETHEUS_{TOKEN,COOKIE}`). If the scraper's project label isn't the
default `supabase_project_ref="{ref}"`, override with `--prometheus-matcher
'<label>="{ref}"'`. (The `--profile` JSON above wraps all of this per-region for
the no-PAT case.)

### Bring your own history (CSV / JSON import)

If your metrics history lives somewhere pg-analyser can't reach - a self-hosted Grafana,
a managed Prometheus, a spreadsheet - **export the series yourself and hand it to
the tool**. `import-trends` merges any external time series into
`analysis.trends`, so the report renders them as native inline-SVG panels instead
of pasted screenshots. pg-analyser never talks to your dashboard; it only ingests a
file you produced (so the tool stays vendor-neutral).

```bash
# in Grafana: open a time-series panel -> Inspect -> Data -> Download CSV
bun run src/index.ts import-trends ./reports/myproject cpu.csv disk-io.csv wal.csv
bun run src/index.ts report ./reports/myproject     # renders the imported panels
```

- **CSV (wide)** - first column is the timestamp, every other column is a series
  (its header is the panel title). A `Title [unit]` / `Title (unit)` header sets
  the unit (e.g. `Disk free [bytes]`). This is Grafana's default CSV export shape.
- **CSV (long)** - exactly three columns `time,series,value` (the Prometheus /
  tidy-data shape), grouped into one series per label. Auto-detected by header
  names or by sniffing; the series label may carry a `[unit]` too.
- **JSON** - a `TrendSeries[]` (`{title, unit?, points:[{t,v}]}`), a `{trends:[...]}`
  wrapper, or `[t,v]` tuple points.
- Timestamps may be ISO-8601 or epoch (seconds or milliseconds). Re-importing an
  updated file for the same series title replaces it (idempotent).

## Narrative / executive summary (optional LLM pass)

The report already has a **deterministic executive summary** (a hedged synthesis
of the verdict + top findings) with no LLM. `narrate` replaces it with a richer
written summary by feeding an LLM the ranked findings (each with why-it-matters,
catalogued remediation, how-to-verify, and doc URLs), the healthy positives, and
a bounded evidence digest. The findings themselves are always deterministic; the
LLM only writes prose and is instructed to invent nothing.

Three ways to run it:

```bash
# 1. Auto - point at any OpenAI-compatible endpoint
export PG_ANALYSER_LLM_BASE_URL=http://localhost:11434/v1   # OpenAI, llama-server, OpenRouter...
export PG_ANALYSER_LLM_MODEL=your-model-id                  # PG_ANALYSER_LLM_API_KEY if needed
bun run src/index.ts narrate ./reports/myproject       # -> narrative.md + narrative.html
bun run src/index.ts report ./reports/myproject --narrative

# 2. Copy-paste (pi.dev / ChatGPT / Claude) - no endpoint wiring
bun run src/index.ts narrate ./reports/myproject --print-prompt   # -> prompt.md (grounded prompt + instructions)
#   ...paste prompt.md into the chat LLM, copy its reply, then:
bun run src/index.ts narrate ./reports/myproject --import reply.md # (or: pbpaste | ... --import -)
bun run src/index.ts report ./reports/myproject --narrative

# 3. Skip it - the deterministic executive summary is already in report.html
```

`narrate` writes `narrative.md`, a standalone `narrative.html`, and stores the
text on `analysis.json`, so `--narrative` on `report`/`pdf` embeds it without
re-running the model.

Works with OpenAI, a local llama-server, OpenRouter, etc. The prompt forbids the
model from inventing thresholds, numbers, table names, or doc URLs not present in
the data, and requires it to caveat when collection was degraded - so the prose
stays grounded and auditable. It sends a size-bounded digest, not the full ~850-
sample corpus (which stays in `analysis.json`). No other command calls an LLM.

## Branding (white-label)

Reports carry **Supabase branding by default** - the Supabase logo mark, favicon,
and green colourway. Deliver a client-ready report as-is, or white-label it with
your own logo and colours.

```bash
cp sbperf.brand.json.example pg-analyser.brand.json   # auto-loaded from the cwd
# ...or: --brand path/to/brand.json  /  PG_ANALYSER_BRAND=path/to/brand.json
bun run src/index.ts report ./reports/myproject
```

Every field is optional and overrides the default:

```json
{
  "name": "Northwind Data",
  "accent": "#c026d3",
  "ink": "#7e1d8a",
  "logoPath": "./brand/logo.svg"
}
```

- `accent` - bright fills (chart bars, borders, badges); `ink` - links + sparkline
  strokes (pick a contrast-safe shade).
- `logoPath`/`faviconPath` are read and inlined (reports stay self-contained), or
  give `logoSvg`/`faviconSvg` directly. A logo with no explicit favicon is reused
  as the favicon.
- Precedence: `--brand` > `PG_ANALYSER_BRAND` > `./pg-analyser.brand.json` > Supabase default.
- The report _title_ stays "Supabase performance report" (it analyses Supabase);
  branding controls who delivers it. `pg-analyser.brand.json` is gitignored.

## Review overlays (per-project annotations)

A review **overlay** is a presentation-only layer keyed by project ref: hide
specific evidence drill-down sections and append reviewer notes, without ever
touching `analysis.json` or the narrate input.

```bash
mkdir -p pg-analyser.overlays
cp pg-analyser.overlay.example.json pg-analyser.overlays/<ref>.json   # auto-loaded by ref
# ...or: --overlay path/to/overlay.json  /  PG_ANALYSER_OVERLAY=path/to/overlay.json
bun run src/index.ts report ./reports/myproject
```

- Hideable ids are the allowlist in `src/overlay.ts` (`HIDEABLE_SECTIONS`), not
  every `drill()` id; other ids (including the five finding-gated drill-downs)
  warn and are ignored. Notes are appended as Markdown.
- `--overlay <file>` names one file, so it is refused with `full --all`, several
  `--ref`s, several databases or a `--profile` sweep; use the per-ref files there.
- Precedence: `--overlay` > `PG_ANALYSER_OVERLAY` > `./pg-analyser.overlays/<ref>.json` >
  `./sbperf.overlays/<ref>.json` > `~/.pg-analyser/overlays/<ref>.json` >
  `~/.sbperf/overlays/<ref>.json` > none.
- Purely cosmetic - the underlying data and findings are unchanged. Overlays are
  gitignored (keep the `.example`).

## Logging

Structured logs go to **stderr** (stdout is reserved for report/JSON output, so
`diff`/`check`/`... > out.json` stay pipe-clean). Control with env vars:

- `PG_ANALYSER_LOG_LEVEL` = `debug | info | warn | error` (default `info`).
- `PG_ANALYSER_LOG=json` emits one JSON object per line (for log shippers); the
  default is a compact pretty format.
- `PG_ANALYSER_DEBUG=1` prints full error stack traces instead of a one-line message.

A **multi-project sweep** (`full --profile` / `full --all` / multiple
`--db-url` / multiple `--ref`) quiets routine per-plane INFO by default so the
live progress bar stays readable - each project leaves one summary line (`ok -
N findings (3.1s, 19 trend pts, 2 notes)`) and only WARN/ERROR interrupt it.
A single bare `--db-url` keeps the normal per-plane INFO stream. Set
`PG_ANALYSER_LOG_LEVEL=info` (or `debug`) to restore the full per-plane stream during
a sweep.

## Troubleshooting

| Symptom                                              | Fix                                                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `no access token` / `no PAT and no --db-url`         | Set the PAT (https://supabase.com/dashboard/account/tokens), or pass a superuser `--db-url` for no-PAT mode.                         |
| `cannot read project <ref>` / 401                    | Wrong ref or the token lacks access to that project's org.                                                                           |
| `no Chrome/Chromium found`                           | Install `chromium`, or `export PG_ANALYSER_CHROME=/path/to/chrome`. `analyze`/`report` work without it. `pdf` and single-project `full` need it; multi-project sweeps warn `no PDF` and continue. |
| `no analysis.json in <dir>`                          | Run `analyze` (or `full`) before `report`/`pdf`/`narrate`.                                                                           |
| `narrate needs an LLM: set PG_ANALYSER_LLM_...`           | Set `PG_ANALYSER_LLM_BASE_URL` + `PG_ANALYSER_LLM_MODEL` (see the Narrative section).                                                          |
| Log says advisor lint SQL drifted / catalog stale    | Re-vendor `src/splinter.sql` from `supabase/splinter`, or re-review `docs/heuristics.md`. Advisory only; `--no-sync-check` skips it. |
| Report shows a degraded/empty state                  | Project is paused or unreachable - empty sections mean "not collected", not "clean". The collection-notes section lists why.         |
| A sweep is too quiet / you want per-plane detail     | Set `PG_ANALYSER_LOG_LEVEL=info` (or `debug`); a multi-project sweep quiets routine INFO by default (see Logging).                        |
| SQL planes fail with `53300 remaining connection slots are reserved` | The instance is out of connections; each read-only SQL call opens one. pg-analyser runs at most 6 at once per project (`PG_ANALYSER_SQL_CONCURRENCY`); lower it for a very small or busy instance. |
| A sweep stalls on one project's API / metrics call   | Each HTTP attempt times out after 120s (`request to ... timed out after ...ms`, recorded as a collection note). Tune with `PG_ANALYSER_HTTP_TIMEOUT_MS` (ms; `0` disables). |

## Reading counter-derived findings

Anything derived from `pg_stat_*` counters (unused indexes, dead tuples,
cache hit, "no vacuum on record", "0 live rows") is relative to the
**cumulative-statistics window**, and each counter family has its own reset
(`src/statswindow.ts`). Infrastructure shows two: "Stats window"
(pg_stat_statements age) and "Table stats window" (pg_stat_database reset).
Table-level findings use the table window; when `pg_stat_database.stats_reset`
is unset they fall back to the pg_stat_statements age and say the table
counters cannot be dated (`table_write_churn` claims no rate then). Statement
findings (`statement_timeout_headroom`) use the pg_stat_statements age, and
`client_backend_writes_high` a third window, `pg_stat_bgwriter.stats_reset`,
and `multixact_slru_misses` a fourth, the `pg_stat_slru` reset; neither is
shown in Infrastructure. Postgres resets counters and vacuum/analyze timestamps when it
starts from an unclean shutdown, a crash or a recovery, so a
10-day window means "since then", not "ever". Titles say so where it matters
("no vacuum on record in the ~10d stats window"), and the counter findings
(unused indexes, cache hit, autovacuum overdue, `seq_scan_heavy`,
`toast_cache_cold`, `client_backend_writes_high`, `multixact_slru_misses`,
`statement_timeout_headroom`, `vector_query_no_index_shape`,
`hnsw_partial_never_scanned`) carry a low-confidence caveat and a low grade
below a 7-day window of their own family; `statement_timeout_headroom` keeps
med when the server log shows cancellations, and the log-only
`statement_timeout_cancellations` has no window. `stale_table_stats` gets the caveat text but no cap: it is always low
and reports the reset itself, so a short window is its normal case. The report header names the
pg-analyser version that produced it; if it is behind the tree you are
reading, rebuild before attributing a finding to a rule.

## Staying in sync with the API

pg-analyser curates its own set of Management API endpoints (PAT-only, no DB
password, no CLI dependency). `scripts/check-api-drift.ts` guards against
silent drift in two layers:

1. **Primary (pass/fail)** - asserts every endpoint pg-analyser calls still exists,
   with the method we use, in the **live** served spec
   (`api.supabase.com/api/v1-json`) - the ground truth for what the deployed API
   actually accepts. A renamed/removed endpoint fails CI (exit 1).
2. **Cross-check (advisory)** - diffs the live spec against the
   version-controlled copy in `supabase/supabase` (`apps/docs/spec`). That copy
   is generated _from_ the API and can lag a deploy, so a divergence is an early
   warning that upstream is mid-change. Emitted as a GitHub Actions `::warning::`
   annotation; never fails the build on its own.

CI runs it on pushes to main, pull requests and weekly.

```bash
bun run check:api                    # live check + cross-check
PG_ANALYSER_NO_CROSSCHECK=1 bun run check:api   # primary only
```

## Development

```bash
bun run check        # biome format + lint
bun run typecheck    # tsc --noEmit
bun test             # unit tests
bun run check:api    # upstream Management API drift check (live spec, pass/fail)
bun run check:inspect # advisory: warn when upstream CLI inspect SQL drifts from our derived baseline
bun run check:lints  # advisory: warn when splinter lints drift from src/lints.ts fix catalog
bun run check:schemas # advisory: warn when the app-schema denylist drifts from splinter.sql
bun run check:pgversions # advisory: warn when src/pgversions.ts lags endoflife.date (PG_ANALYSER_PGVER_UPDATE=1 prints the refreshed table; apply it by hand)
bun run check:alerts  # advisory: Prometheus rule pack vs the threshold catalogue
bun run build        # standalone binary
```

See `AGENTS.md` for architecture and conventions.

## pi extension

`extensions/pg-analyser.pi.ts` exposes pg-analyser as a single tool inside
[pi](https://pi.dev). Sync it:

```bash
ln -s "$PWD/extensions/pg-analyser.pi.ts" ~/.pi/agent/extensions/pg-analyser.pi.ts   # then restart pi
```

Actions: `analyze` / `full` (collect + render), `snapshot` (append trends),
`report` / `pdf` / `summary` (re-render), `import_trends` /
`export_prometheus` / `scrape_init` (trend plumbing), `bench` /
`bench_list` / `bench_show` / `bench_compare`, and the copy-paste narrate
round-trip with **pi itself as the LLM** -
`narrate_prompt` returns the grounded executive-summary prompt for pi to write
in-session, `narrate_import` embeds pi's reply back, then `report` with
`narrative:true`. Binary resolution: `$PG_ANALYSER_BIN` -> `pg-analyser` on PATH ->
`bun run $PG_ANALYSER_REPO/src/index.ts`.
