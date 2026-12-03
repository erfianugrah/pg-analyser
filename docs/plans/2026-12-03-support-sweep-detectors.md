# Support-sweep detectors (2026-12-03)

Source: an internal sweep of support, success and incident records for
recurring Postgres problems (evidence kept outside this repo). Each lane below
is one board card and one worktree. Cards: work-pg-analyser#51-#59.

## Rules for every lane

- New logic goes in a new module `src/<name>.ts` with pure functions and
  `test/<name>.test.ts`. `src/findings.ts` (4.2k lines) gets only an import and
  the call in `deriveFindings`; `heuristics.ts` gets the THRESHOLDS + meta
  entries; `sql.ts` / `schemas.ts` / `collect.ts` get the query, its zod schema
  and one `safe()` call. Pattern to copy: `tablechurn.ts`, `stmttimeout.ts`.
- Every new finding id: a row in `docs/heuristics.md` and an `EXCLUSIONS`
  entry (or a rule) in `alerts.ts` so `bun run check:alerts` stays clean.
- Report the signal; assert a cause only when a column discriminates it.
- SQL shapes are run on a throwaway `postgres:<ver>-alpine` container before
  they ship (PG15 and PG17 where the shape is version-dependent).
- Public mirror: no customer, ticket, incident or internal URL in code, tests
  or docs.
- Gates: `bun run typecheck && bun test && bun run check && bun run check:alerts`.

## Lanes

| Lane | Card | Scope |
|---|---|---|
| A | #51 | freezelog: match the PG16+ "cutoff for removing and freezing tuples is far in the past" and both multixact variants; grade `wraparound_log_warning` on measured freeze age, the log line as corroboration |
| B | #52 | collation drift: datcollversion vs `pg_database_collation_actual_version`, `pg_collation.collversion` vs `pg_collation_actual_version` for collations behind indexes, "collation version mismatch" log lines; `data_checksums` context |
| C | #55 | corruption signatures in the server log: SQLSTATE XX000/XX001/XX002 per day, "uncommitted xmin", "could not access status of transaction", "from before relfrozenxid", "invalid page in block", "missing chunk number" |
| D | #53 | read replicas: primary `pg_stat_replication` replay/flush lag; optional `--replica-db-url` for `pg_stat_database_conflicts`, `pg_is_wal_replay_paused()`, standby GUCs and a primary-vs-replica settings diff |
| E | #54 | lock-table headroom: `max_locks_per_transaction * (max_connections + max_prepared_transactions)` vs relation count; 53200 log count; SIReadLock vs `max_pred_locks_per_transaction` |
| F | #56 | config loss: `pending_restart`, `pg_file_settings` errors / not applied, several sized GUCs at template defaults together |
| G | #57 | database size gap (`pg_database_size` minus relation sizes) and free space before VACUUM FULL / REINDEX advice |
| H1 | #58 | `autovacuum_enabled=false` on autovacuum_overdue; `transaction_timeout` / `idle_session_timeout` per role; `pg_notification_queue_usage()`; scheduled REINDEX resetting idx_scan |
| H2 | #58 | privileged custom roles; cron jobs owned by non-postgres roles; DB time by role (SERVICE_SQL); extension-owned tables writable by anon |
| H3 | #58 | `pg_stat_slru` MultiXact miss rate; process type on "terminated by signal N" |
| I | #59 | implement `disk_throughput_high` (listed in docs/heuristics.md, absent from src). Remediation-text changes wait on lab evidence |
