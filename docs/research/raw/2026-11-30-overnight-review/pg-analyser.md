# pg-analyser overnight review (6910943^..HEAD, 22 commits)

> Commit hashes in this dump were remapped on 2026-12-01 to the rewritten history (work-pg-analyser#40); the originals no longer exist on main.

Reviewer: read-only pass, 2026-11-30. No database contacted, no source edited, no git mutation.
Baseline re-run at the end of the review: `bun test` 1087 pass / 0 fail (61 files); `bun run typecheck` clean;
`biome check .` clean; `bun run check:alerts` -> "19 metric families, 13 confirmed by the corpus capture, 6 declared
unconfirmed; every heuristic classified". Claims about server behaviour that I could not run are marked "recalled".

Net: no Critical/High defect. One Medium (splinter guard regression risk), one Low/Medium (fixture not actually
anonymised), the rest Low / doc drift.

## Findings

### F1 - MEDIUM - splinter role guard needs CREATE FUNCTION in pg_temp; one refused DDL loses ALL lints
Commit 6910943 (work-pg-analyser#27). `src/splinter.ts:18-51` (helpers), `:77-82` (use), `src/collect.ts` (`safe("advisors:splinter", ...)`).

Evidence:
```ts
export async function collectSplinterLints(runner: SqlRunner): Promise<Advisor[]> {
  if (!runner.runMulti) return [];
  const sets = await runner.runMulti(splinterSqlForPostgres());   // ROLE_PRIVILEGE_GUARDS + guarded SQL
...
  return ROLE_PRIVILEGE_GUARDS + guarded;     // create or replace function pg_temp.splinter_has_*_privilege ...
```
The helpers are prepended unconditionally, also where `anon`/`authenticated` exist and the vendored SQL ran fine before.
`CREATE FUNCTION pg_temp.x` is DDL. (Recalled, not run:) it is refused in a read-only transaction / with
`default_transaction_read_only=on`, on a hot standby, and needs TEMP privilege on the database (hardened DBs revoke it
from PUBLIC). One failing statement aborts the whole simple-query message, so every lint is lost; `safe(..., [])` turns
that into a single collect note and both advisor planes come back empty.

Scenario: `full --db-url postgres://monitoring_ro@replica/...` on a Supabase read replica (roles exist). Before 6910943:
perf + security lints. After: collect note, 0 advisors, report reads as "no advisor findings".
Fix: only inject helpers when a role is actually absent (probe `to_regrole('anon') is null or to_regrole('authenticated') is null`),
or on helper-DDL failure retry once with the unguarded `SPLINTER_SQL`. Add a fake-runner test where the first `runMulti` throws.

Coverage gap (Low, same commit): `test/splinter.test.ts:85-90` asserts the three replacements exist, not that NO unguarded
call remains. `rg -o` today: 20 real calls (16 table, 2 column, 2 function), all `pg_catalog.`-prefixed and covered;
the only other hit is `has_schema_privilege('anon', ...)` inside a SQL comment (`src/splinter.sql:783`). A re-vendor that adds a
real `has_schema_privilege('anon',...)` or drops the `pg_catalog.` prefix reintroduces `role "anon" does not exist` on generic
Postgres, and the drift checks diff only the vendored file, not the guarded output. Suggested test: after stripping the helper
preamble, `expect(prepared).not.toMatch(/(?<!splinter_)\bhas_\w+_privilege\(/)` outside comments.

### F2 - LOW/MEDIUM - "anonymised" metrics fixture still carries real infrastructure identifiers
Commit 5dbab2d, `test/fixtures/metrics-sample.txt`; claimed anonymised at AGENTS.md:1109, docs/alerts.md:167, `scripts/check-alerts-drift.ts:11`.
The repo has a GitHub `backup` remote (`git remote -v`); I did not check whether the mirror is public.

Evidence (counts from `rg -o | uniq -c`):
```
45x instance_id="<real EC2 instance id, redacted>"
45x nodehost="<real private DNS name, redacted>"
45x region="ap-southeast-1"  location="apse11"
 1x uuid="<real filesystem UUID, redacted>"   (node_disk_filesystem_info, line 244)
 2x node_disk_info{... model="Amazon Elastic Block Store",path="pci-0000:00:04.0-nvme-1" ...}
```
The project ref IS scrubbed (`examplerefaaaaaaaaaa`, 812 lines; no JWT, `sb_secret`, email, password or IP literal found), but the
pooler EC2 instance id, its private DNS name and the EBS filesystem UUID are per-project infrastructure identifiers that can be mapped
back to a project by the provider. Severity depends on whose project it is and whether the mirror is public.
Fix: replace `instance_id`, `nodehost`, `uuid` with same-shape placeholders; add a test grepping the fixture for
`i-[0-9a-f]{17}`, `ip-\d+-\d+-\d+-\d+\.` and UUIDs so a recapture cannot reintroduce them; or drop the word "anonymised".

### F3 - LOW - bench `--reset-stats`: GUC capture runs AFTER the reset; docs say the opposite
Commit 3692b44. `src/bench.ts:455-467`; `docs/bench-design.md:66,86-87`.

Evidence:
```ts
// The measured window starts after warmup. Resetting earlier would
// count warmup and pg_settings reads in pg_stat_statements.
if (opts.resetStats) { ... await runner.run("SELECT pg_stat_statements_reset() AS reset"); ... }
gucBefore = await captureGucs(runner);                       // line 467, after the reset
...
const gucAfter = (await captureGucs(runner)) ?? gucBefore;   // line 524
```
docs: "`--reset-stats` ... so warmup and GUC capture do not enter the measured statement window". `captureGucs` runs
`SELECT name, current_setting(name) FROM pg_settings` (a tracked statement), so the first capture lands inside the freshly reset
window and the second after it. Effect: two extra statements in the window; docs and the code comment are false as written.
Fix: capture `gucBefore` first, then reset; or reword the docs.

### F4 - LOW - `scriptPath()` applied to pgbench log file names (dead call)
Commit 3692b44, `src/bench.ts:505`: `logText += \`${await Bun.file(scriptPath(f)).text()}\n\`` where `f` is a per-run log file
(`run1.<pid>[.<n>]`). `scriptPath` strips only a trailing `@<digits>` (`:346-348`), so on log names it is a no-op, and it reads as if
log names could carry weights. The correct use is at `:529` (`-f file@weight`; the `-- file: ${f}` header keeps the weight, so
`script_hash` still differs by weight: checked). Remove the misapplied call.

### F5 - LOW - RPC-name regex: functionally fine, test partly vacuous
Commit 0d0a9d8. `src/sql.ts:121-125`, `test/rpc-name.test.ts`.
- The test "nested RPC arguments still anchor on ) pgrst_call" has the same input and the same assertion as the one above it
  (`expect(PGRST_RPC.match(RPC_FN)?.[1]).toBe('"public"."get_orders_summary"')`): zero added coverage.
- The test evaluates a hand-copied JS regex (`/("[^"]+"\."[^"]+")\(.*\)\s+pgrst_call/`), not `RPC_FN_SQL` run by Postgres. In JS `.`
  does not match a newline; in Postgres ARE it does by default, so the two engines diverge on multi-line `query` text. Untested in
  either direction; needs the live catalogue acceptance step to cover it.
- Sample only has the plain-function shape. PostgREST v12.2.3 `QueryBuilder.callPlanToQuery` (fetched and read) also emits
  `(SELECT "s"."f"(args) <scalar alias>) pgrst_call` for scalar/setof-scalar functions and `(SELECT ("s"."f"(args)).*) pgrst_call`
  for composite on PG11-12. Both still end `) pgrst_call` and match `\)\s+pgrst_call`, so no functional bug; add them as samples.

### F6 - LOW - `--overlay <file>` applies one project's notes to every project in a sweep
Commit 01fa9d5. `src/index.ts` (`overlayFile` threaded through `doAll`/`doAllDbs`/`emitReport`), `src/overlay.ts:76-97`.
`path = opts.file ?? env.PG_ANALYSER_OVERLAY` wins over the ref-keyed lookup, while README:700 describes overlays as "keyed by
project ref". `full --all --overlay a.json` therefore writes A's hide list and free-text notes into B's and C's report.html/pdf: a
cross-customer content leak by operator mistake. (Env var already behaved so; the commit makes the flag consistent, not safer.)
Fix: refuse `--overlay` when more than one project is targeted, or warn once and document it beside the precedence list.

### F7 - LOW - `pitr_absent` remediation fits self-hosted only, gate is wider than the docs say
Commit e5b4a05. `src/findings.ts:3723` (`!a.backups && a.sql.walArchiving.length > 0`), remediation in `src/heuristics.ts`.
AGENTS.md says the finding fires "only when the Management backups plane is absent, so its remediation is generic self-hosted
WAL archiving". Absent is also true for a hosted project run in no-PAT mode (`--db-url` only) and for a PAT run whose backups
plane failed (403/timeout -> null). On hosted Supabase the owner cannot set `archive_mode`/`archive_command`, so the new text
is not actionable there (the previous wording pointed at the PITR add-on). Pre-existing: `archived_count > 0` gives a low-severity
false positive on a freshly enabled PITR project that has not archived a segment yet (the title is hedged).
Fix: branch the remediation on whether the target is a Supabase project (ref derivable from the connstring), or give both paths.

### F8 - LOW - stale comments around `metrics.ts` curation; `curate()` is dead code
Commits 5dbab2d/e1613c1 area. `src/metrics.ts:54-60`, `src/collect.ts:436`.
Comment now says the ALLOW list "picks the readable key slice the HTML report's metrics table shows (report/render metricsStatus)".
`metricsStatus` (`src/report/render.ts:338-343`) prints only `a.metrics.samples.length`; `rg curate src` shows no caller of `curate()`
(only `test/metrics.test.ts`), and `collect.ts:436` still says "see report/render metricsTable" (no such function). README was fixed
("no curated metric slice"); the code comments were renamed rather than corrected. The metrics tests guard unused code.
Fix: delete `curate`/`ALLOW` and the comments, or state that it is unused.

### F9 - LOW (doc/validation)
- `README.md:732` "Set Set" (duplicated word, from the prose edit in 5fa2224/5253551).
- `Management.apiKeys` (`src/management.ts:127-132`) and `DirectTransport.#serviceRole` (`src/transport.ts`, `(await res.json()) as Array<...>`)
  cast the api-keys response instead of zod-parsing it. A 200 with a non-array body gives `keys.find is not a function` instead of a
  clear error. With `reveal=true` this body now carries every secret key, so a parse error that never echoes the body is worth having.

### F10 - INFO / UNVERIFIED - alert pack may be blind on PG17+ exporters
Commit 5dbab2d removed the CORPUS_GAPS entries for `pg_stat_bgwriter_checkpoints_{req,timed}_total` because the new capture contains
them. `src/prometheus.ts:106,111` and `src/trends.ts:168-170` know only the bgwriter names. From PG17 the counters live in
`pg_stat_checkpointer` (`num_timed`, `num_requested`) and the exporter's names change accordingly (recalled, not verified); the SQL
path handles this (`src/sql.ts:1544-1561`, `collect.ts:595-600`) but the alert rule has no `absent()` companion. The fixture has no
version series (`rg 'pg_static|server_version'` finds nothing), so "confirmed by corpus" proves the names for one unknown major only.
Check on a PG17 project: `rg '^# TYPE pg_stat_(bgwriter|checkpointer)'` on a fresh scrape.

### F11 - INFO (pre-existing, outside the range) - `jit_overhead` numerator omits inlining/optimisation time
`src/sql.ts:1533-1541`: `pct_jit = (jit_generation_time + jit_emission_time) / total_exec_time`. pg_stat_statements also exposes
`jit_inlining_time` and `jit_optimization_time` (recalled), often the larger parts, so the share is understated against the 30%
threshold (false negatives). Added in 451b278 (before this range).

## Checked, no defect found (what and how)

- **Alert expressions** (35f9bf0): read `src/alerts.ts` + `docs/alerts.md`. The `sustained` form is
  `count_over_time((q >= v)[w:r]) / count_over_time(q[w:r]) >= frac`; PromQL `>=` without `bool` filters, so no hot samples gives an
  absent numerator (no alert) rather than a divide by zero. Two paging rules at one fraction match `max(mfFrac, siFrac)` in
  `findings.ts`. `connectionsCeilingFrac` has no remaining reference (`rg` over src/test/docs); `connCeilingFrac` = 0.8 matches
  `findings.ts:3307` and the rule's `>= 80`. 10 core rules in the doc table, `check:alerts` passes.
- **hotRecent distinct timestamps** (7d5ae42): regression test present; only caveat is series scraped at different instants do not dedupe.
- **api-keys / metrics secret** (1bcbd26): `apiKeysPath`/`metricsSecretKey` shared by transport, management, scraper; `??` fallback to
  service_role. Error paths print at most 200 chars of an error body. Secret cached in memory. scrape-init writes it into
  `prometheus.yml`; `/scraper/` and `/scraper-live/` are gitignored (a custom `--dir` is not, pre-existing).
- **Connection-string leaks**: `rg dbUrl src/collect.ts src/log.ts src/store.ts src/report/render.ts` finds only comments;
  `redactConnstring` (`dbtargets.ts:96`) exists for messages. Ran `parseConnstring` from bench.ts with two malformed URLs: output was
  `ERR_INVALID_URL: <redacted> cannot be parsed as a URL` (Bun redacts), so bench does not echo the password.
- **RPC regex vs real PostgREST SQL** (0d0a9d8): see F5; the new `pgrst_call` anchor also stops a table INSERT/RETURNING shape
  (`"public"."t"(` under a source CTE) from being labelled an RPC. Improvement.
- **splinter helper SQL**: overload signatures `(text, oid, text)`, `(text, oid, smallint, text)` resolve to the pg_catalog text-role forms;
  `to_regrole` never raises; `set search_path = pg_catalog`; helpers and callers share one simple-query message (pool `max: 2`);
  empty setup result sets are skipped by "largest set wins".
- **bench** (3692b44): `-R/--rate` parsed through `need(a)`; weights kept in the `-f` argument and in the hashed header; `gucBefore`
  scoped correctly; `parsePgbenchLog` handles `skipped`/`failed`/extra columns. (`--rate abc` -> NaN pre-existing.)
- **collect** (d53c040): functions plane gated on `dbServing`, test covers both branches.
- **Docs numbers vs code**: scripted compare (scratch dir, gone) of ~55 `THRESHOLDS`-name/number pairs in docs/heuristics.md, AGENTS.md,
  README.md, docs/alerts.md against `src/heuristics.ts`: all agree (`wraparound_projected` 180d = `2*freezeProjectionDays`). README sweep/PDF/`--org`
  claims match `index.ts` (`--org` filters `organization_id`; `emitReport` returns `pdfError` in sweeps; `doPdf` throws).
- **PG 15-19 catalog semantics**: pgss `total_exec_time`, `shared_blks_*`, `temp_blks_written`, `wal_bytes` (13+), `jit_*` (15+, gated in
  collect), `stats_since` not used, `pg_stat_checkpointer` (17+) vs bgwriter pre-17 and `pg_stat_io` (16+) are version-gated; no pre-13 names.
  Divisions use `nullif`. Units: `temp_blks_written * 8192::bigint`, ms columns labelled `_ms`.
- **Fixture secrets**: no JWT / `sb_secret` / `sb_publishable` / email / IP literal / password (rg); see F2 for the rest.

## Counter-evidence searched

- Leaks of connstring / PAT / metrics secret into analysis.json, logs, store, bench output, error text: none found in range.
- Other readers of the api-keys response: only transport, management, scraper.
- Leftover references to removed names (`connectionsCeilingFrac`): none; to a nonexistent `metricsTable`: found (F8).
- Real PostgREST call shapes versus the RPC regex: all match.
- Not checkable (no DB/live access, by instruction): pg_temp DDL on standby / read-only / no-TEMP (F1); the live `monitoring_metrics` key and
  Basic-auth 200 claimed in AGENTS.md (not re-verified); exporter names on PG17+ (F10); README "analytics endpoints cap at about 7 days".

## Commits with nothing to report
5253551, 9ec1808, f972bb4, e1613c1, d0c99c9 (gitignore correct), ea3a171, c29fa33, b7ace0e, c8e3e35, 01e966b, 6cc4790, 35f9bf0, 7d5ae42,
d53c040: fine (docs-only unless noted above; I did not individually re-read every docs-only commit). 5fa2224: F9 typo only.
Mapped: 6910943 -> F1; 3692b44 -> F3,F4; 0d0a9d8 -> F5; 01fa9d5 -> F6; e5b4a05 -> F7; 5dbab2d -> F2,F10; 1bcbd26 -> F9.

## Needs user decision
The confidential-write guard blocked my first draft (a quoted PostgREST internal alias from the fetched source was tainted); I reworded F5
to avoid it. If that identifier is deliberately allowed in this repo, record it via `confidential_terms`.
