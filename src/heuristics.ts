/**
 * Evergreen heuristics: thresholds + per-finding metadata (remediation, doc
 * link, review vintage), grounded in docs/heuristics.md. findings.ts reads
 * THRESHOLDS for the numbers and attaches HEURISTICS[id] metadata to each
 * Finding, so the deterministic report shows what/why/how and the `narrate`
 * LLM pass has cited facts to synthesize from (it cites these, never invents a
 * threshold). The sync check reports each entry's `reviewed` vintage.
 *
 * When you change a threshold or remediation, bump `reviewed` and confirm it
 * against the source in docs/heuristics.md.
 */

/** Vintage of the catalog: when the thresholds were last confirmed upstream. */
export const HEURISTICS_REVIEWED = "2026-07";

/** Evergreen thresholds. Stable Postgres/Supabase facts - see docs/heuristics.md. */
export const THRESHOLDS = {
  /**
   * rls_col_unindexed: skip tables whose catalog row estimate (pg_class.reltuples)
   * is below this. The planner prefers a sequential scan over an index on a
   * table of a few pages regardless, so an index there changes nothing; the
   * Supabase RLS-index guidance measured its 171ms -> <0.1ms on a 100k-row table.
   */
  rlsUnindexedMinRows: 1000,
  /** Cache hit ratio target (blks_hit / (blks_hit + blks_read)). */
  cacheHitPct: 99,
  /** Minimum heap blocks accessed (since stats reset) before the cache-hit
   * ratio is trustworthy. Below this the DB is too small/idle for the ratio to
   * mean anything (cold-start reads dominate), so we neither warn nor praise.
   * 12500 blocks x 8KB = ~100MB of block access. */
  cacheHitMinBlocks: 12500,
  /** client_backend_writes_high: client backends' share of all shared-buffer
   * relation writes (pg_stat_io, context normal). The docs give no number
   * ("large numbers of writes by client backends"), so these are ours: 20% is
   * where backends are doing a fifth of the cleaning work, 40% (med) where they
   * rival the checkpointer and bgwriter combined. The block floor (500,000 x
   * 8 kB = ~3.8 GB written by backends) keeps a quiet or freshly reset
   * database out. */
  ioClientWriteFrac: 0.2,
  ioClientWriteMedFrac: 0.4,
  ioClientWriteMinBlocks: 500000,
  /** Idle-in-transaction backend age (seconds) at/above which to flag it. A
   * healthy transaction is sub-second; minutes means an abandoned/leaked one. */
  idleInTxnAgeS: 300,
  /** Temp blocks written by a single query (since stats reset) above which it is
   * spilling sorts/hashes to disk. 12500 blocks x 8KB = ~100MB written. */
  tempSpillBlocks: 12500,
  /** TOAST cache-hit ratio (toast_blks_hit / (hit+read)) at/below which a
   * table's out-of-line column is being re-read from disk rather than served
   * from cache - the de-toasting IO trap. */
  toastColdHitPct: 95,
  /** Minimum TOAST blocks read from disk (since stats reset) before the cold-
   * TOAST finding fires - the activity floor so a tiny/idle TOAST table doesn't
   * trip it. 50000 blocks x 8KB = ~400MB of de-toast reads. */
  toastColdMinReadBlocks: 50000,
  /** Coefficient of variation (stddev/mean) at/above which a query's latency is
   * unstable enough to flag - paired with a mean-ms floor so trivial fast
   * queries don't trip it. */
  queryCvWarn: 2,
  queryCvMinMeanMs: 10,
  /** Direct connections / max_connections warning fraction. */
  directConnFrac: 0.7,
  /** A role's connections / its conn_limit warning fraction (finding). */
  roleConnFrac: 0.8,
  /** Disk used / total warning fraction. */
  diskFullFrac: 0.8,
  /** Expected value of the per-target `up` gauge for a healthy scrape; the
   * scrape-down alert fires below it. */
  scrapeUpExpected: 1,
  /** Disk over-provisioned (downsize candidate): filesystem used at/below this
   * fraction of the provisioned volume, AND at least diskOversizeMinWasteGb of
   * unused headroom (so a small volume with natural slack isn't flagged). */
  diskOversizeUsedFrac: 0.4,
  diskOversizeMinWasteGb: 20,
  /** work_mem blast radius: worst-case (work_mem x max_connections x parallel)
   * at/above this multiple of estimated RAM is an OOM risk worth flagging.
   * RAM is estimated from shared_buffers (Supabase sets it to ~25% of RAM). */
  workMemBlastFrac: 1.0,
  /** maintenance_work_mem is flagged low only RAM-relatively (Supabase
   * auto-scales it per tier): fire when it is below this fraction of estimated
   * RAM AND the instance has at least maintWorkMemMinRamGb of RAM, so small
   * tiers with a correctly-small value are never flagged. */
  maintWorkMemMinFrac: 0.03,
  maintWorkMemMinRamGb: 8,
  /** ...and never when it is already at or above this absolute value: the
   * remediation recommends 256MB-1GB, so a 2GB value on a 256GB box is not
   * "low" just because it is under 3% of RAM. */
  maintWorkMemOkMb: 1024,
  /** checkpoint_completion_target below this spreads checkpoint I/O too tightly
   * (spiky flushes); modern Postgres defaults to 0.9. */
  checkpointCompletionMin: 0.7,
  /** Auth's own statements (supabase_auth_admin) at or above this share of
   * top-by-calls point at getUser() on every request. */
  authLookupPctCalls: 25,
  /** Derived disk IOPS / provisioned warning fraction. */
  diskIopsFrac: 0.8,
  /** Derived disk throughput / provisioned warning fraction. */
  diskThroughputFrac: 0.8,
  /** age(relfrozenxid) toward the 2B ceiling: warn / high percent. Reused for
   * the multixact-ID ceiling (relminmxid), which shares the same 2B limit.
   * DEPRECATED in favor of absolute transaction counts (below). Kept for
   * back-compat with older analysis.json files that predate the remaining column. */
  txidWarnPct: 20,
  txidHighPct: 40,
  /** Transaction-ID wraparound constants (Postgres routine-vacuuming docs).
   * XID_CEILING = 2^31 - 1_000_000: the operator runbook's "remaining"
   * denominator. Postgres starts logging the wrap warning 40M before the wrap
   * limit on PG14-18 (freezeWarnRemaining; varsup.c xidWarnLimit and
   * multixact.c multiWarnLimit) and 100M before it on PG19
   * (freezeWarnRemainingPg19); wrapWarnRemaining() in freezelog.ts picks by
   * server version, and every grade that means "Postgres is warning" uses it.
   * Postgres refuses writes at freezeStopRemaining. freezeBlockedAge is the
   * operator threshold at which a freeze is provably blocked. xminHolderAge
   * gates the holder finding (a quarter of the blocked threshold, tunable).
   * All in XIDs. */
  XID_CEILING: 2 ** 31 - 1_000_000,
  freezeBlockedAge: 200_000_000,
  freezeWarnRemaining: 40_000_000,
  freezeWarnRemainingPg19: 100_000_000,
  freezeStopRemaining: 3_000_000,
  xminHolderAge: 50_000_000,
  freezeProjectionDays: 90,
  /** A single statement generating at/above this % of total WAL bytes is a
   * write-amplification hotspot worth attributing. */
  walHeavyPct: 40,
  /** Estimated reclaimable bloat: minimum to report / bump to med. */
  bloatMinBytes: 50 * 1024 * 1024,
  bloatMedBytes: 500 * 1024 * 1024,
  /** A pg_stats bloat ESTIMATE is med only at/above this bloat_x as well as
   * bloatMedBytes: the estimator is noisy near 1x, and a 1.1x estimate on a
   * large table read as ~1 GB "reclaimable" and a pg_repack recommendation. */
  bloatMedRatio: 1.5,
  /** A single table this fraction (or more) of total DB size = worth
   * attributing in a finding ("table X is N% of the database"), so the disk
   * story names its dominant consumer instead of leaving it in a drill-down. */
  storageConcentrationFrac: 0.25,
  /** A large table whose indexes are this fraction (or more) of its total size
   * is index-heavy - worth reviewing for unused/redundant indexes (they cost
   * disk + write amplification). Gated by a size floor so small tables with a
   * couple of natural indexes don't trip it. */
  indexHeavyFrac: 0.4,
  indexHeavyMinBytes: 1024 * 1024 * 1024,
  /** Cap on how many index-heavy tables get their own finding (worst-first by
   * index size); the rest stay in the biggest-tables drill-down. */
  indexHeavyMaxFindings: 3,
  /** Write calls (UPDATE/DELETE) against one table above which it is a plausible
   * churn source for that table's bloat/dead-tuples - used to annotate the
   * bloat finding with the likely cause (a hot counter update, say). */
  hotWriteMinCalls: 100_000,
  /** Active replication slot retained WAL that counts as lag. */
  slotLagBytes: 1_073_741_824,
  /** Edge-function server-error rate: warn / high fraction, and min sample. */
  fnErrWarnFrac: 0.1,
  fnErrHighFrac: 0.2,
  fnMinRequests: 3,
  /**
   * data_api_*: days of edge_logs read for per-path Data API usage, one 24 h
   * logs query per day (the endpoint's window cap; 10 queries a minute). Log
   * retention depends on the plan, so a project keeping fewer days reads its
   * older windows as empty.
   */
  dataApiUsageDays: 7,
  /** data_api_name_probes: distinct 4xx-only names before a probe finding fires. */
  dataApiProbeMinNames: 10,
  /** Edge-function client-error (4xx) rate worth noting. */
  fnClientErrFrac: 0.2,
  /** Memory available / total below this = pressure. */
  memAvailFrac: 0.1,
  /** Sustained major page faults/s (from >=2 snapshots): working set spilling
   * out of RAM to disk. A MemAvailable snapshot can look healthy while this
   * happens, so this is a rate-only signal. */
  majorFaultsPerSec: 20,
  /** Sustained swap-in pages/s: the box is actively paging anon memory back
   * from swap - real memory pressure, not benign cold-page parking. */
  swapInPagesPerSec: 2,
  /** Paging is graded by the FRACTION of trend samples at/above the rate
   * thresholds, not the window mean (a few 500/s spikes lift a 30d mean past
   * 20/s while the median is 0.4 - measured). At least a quarter of the window
   * = sustained pressure (med); at least a twentieth = episodic (low); below
   * that, nothing. Practitioner defaults, same shape as memSustainedFrac. */
  pagingSustainedFrac: 0.25,
  pagingEpisodicFrac: 0.05,
  /** Episodic trend findings (paging, EBS depletion) are graded on the last N
   * days when the window is longer: a 90d window spans compute changes, and a
   * signal that stopped weeks ago describes an instance that no longer exists.
   * Measured: every over-threshold major-fault sample in a 90d window predated
   * a compute upgrade, yet the 90d fraction graded it "working set paging". */
  recentSignalDays: 14,
  /** vector_index_economics' "index >= its table" branch needs at least this
   * much index: halving a few MB saves nothing, and a 4.8 MB index on a 4.6 MB
   * table (0.0% of the database) had been titled "dominating storage". */
  vectorIndexEconMinBytes: 1024 ** 3,
  /** vector_query_no_index_shape (src/vectorshapes.ts): a statement on a table
   * under this size is skipped (1,024 blocks; derived from the lab's 21.55-27.76
   * ms over 20,000 blocks, warm cache, that is about 1.1-1.4 ms per 1,000
   * blocks, too small to act on); med needs at least this many calls
   * (fewer is a one-off) and blocks read per call of at least this fraction of
   * the table's own blocks, which an index scan would not read (the lab read
   * 20,000 of 20,000 blocks for the shape, about 800 with the index). Ours, not
   * a Postgres number. */
  vectorShapeMinTableBytes: 8 * 1024 ** 2,
  vectorShapeMinCalls: 10,
  vectorShapeReadFrac: 0.5,
  /** hnsw_partial_never_scanned is med only when the never-scanned partial
   * indexes hold at least this much, over a known counter window of at least
   * minStatsWindowDays. Ours. */
  partialHnswUnusedMedBytes: 1024 ** 3,
  /** The top query's share of DB time escalates to med only when the query
   * also carries this much total exec time in the stats window (ten minutes);
   * a 44% share of an idle database (25 s in a week, measured) is attribution,
   * not a MED. */
  topQueryEscalateMinTotalMs: 600_000,
  /** The top query's slow-mean escalation needs at least this many calls in
   * the stats window; fewer is a one-off (a DO block run once for 3.2 s was a
   * MED on a hosted run, work-pg-analyser#67). Ours, not a Postgres number. */
  topQueryEscalateMinCalls: 10,
  /** pooler_clients_waiting is med when the oldest queued client of ANY waiting
   * pool has waited at least this long (PgBouncer maxwait, whole seconds), or a
   * waiting pool has no maxwait sample; maxwait 0 is under a second, a server
   * connection being opened (work-pg-analyser#67). */
  poolerMaxWaitMedS: 1,
  /** Sustained PSI stall % (Linux /proc/pressure; fraction of time tasks waited
   * on a resource, from >=2 snapshots / a Prometheus). A truer saturation
   * signal than a utilization snapshot - work can stall while idle% looks fine. */
  psiStallPct: 20,
  /** EBS burst-balance % at/below which AWS gp2/gp3 throttling is imminent
   * (I/O or throughput credit depletion - a latency cliff in-guest metrics miss). */
  ebsBalancePct: 20,
  /** CPU sustained-high: fire when >= cpuSustainedFrac of the trend window sits
   * at/above cpuSustainedHighPct util. A trend signal (needs a real window). */
  cpuSustainedHighPct: 80,
  cpuSustainedFrac: 0.5,
  /** CPU over-provisioned (downsize candidate): p95 util at/below cpuOversizePct
   * across a window of at least cpuOversizeMinDays (long enough to be confident
   * before recommending a smaller tier). */
  cpuOversizePct: 20,
  cpuOversizeMinDays: 14,
  /** ...and memory p95 on the current size at/below this %: one compute size
   * down halves RAM (docs table: Small 2, Medium 4, Large 8, XL 16 GB), so
   * above ~40% a smaller size would sit near its memory ceiling. */
  cpuOversizeMaxMemP95Pct: 40,
  /** Memory sustained-high: >= memSustainedFrac of the window at/above this %. */
  memSustainedHighPct: 85,
  memSustainedFrac: 0.3,
  /** Disk-fill projection horizon: warn when a rising disk-used% trend is on
   * track to hit 100% within this many days (capped to ~3x the observed span
   * so we never extrapolate far past the data we actually have). */
  diskFillHorizonDays: 120,
  /** Disk-fill rate window: the projection uses the slope of the last N days
   * (when that segment passes sufficient()), because a whole-window line
   * averages in slower past growth - measured: 8.90 GB/day over 90d against
   * 11.19 GB/day over the last 14d on an accelerating project. */
  diskFillRecentDays: 14,
  /** A fall in used bytes of at least this fraction between two samples (and
   * at least diskResizeMinAbsoluteBytes) is a data drop - a table dropped or
   * truncated, a repack, a retention purge. Growth before it describes a
   * workload that no longer exists, so the fill projection starts after it.
   * Measured: a ~93% one-sample drop, after which the 14d rate still read the
   * pre-drop growth and titled a 6%-used volume "filling". */
  diskUsedDropFrac: 0.3,
  /** Autoscale is inferred when every past expansion fired with used % inside
   * this band (measured: 89.2-89.9% before each of four steps). */
  diskAutoscaleTriggerBand: [85, 95] as const,
  /** Checkpoint pressure: fraction of checkpoints that were REQUESTED (forced
   * by WAL filling) rather than timed. A high share means max_wal_size is too
   * small - Postgres is checkpointing on WAL pressure, not the interval. */
  checkpointReqFrac: 0.3,
  /** WAL archival backlog: sustained files-pending-archival at/above this = the
   * archiver is falling behind (PITR / backup-freshness risk). */
  walPendingMax: 1,
  /** Connection ceiling: peak backends at/above this fraction of max_connections
   * over the window = approaching the limit (pooler / max_connections sizing). */
  connCeilingFrac: 0.8,
  /** Cumulative deadlocks (since stats reset) worth surfacing point-in-time. */
  deadlockMin: 5,
  /** Sustained temp-file spill rate (bytes/s, from >=2 snapshots) worth flagging. */
  tempSpillBytesPerSec: 1_048_576,
  /** Realtime usage vs plan cap warning fraction. */
  realtimeNearFrac: 0.8,
  /** Realtime channels per connection cap. */
  channelsPerConnCap: 100,
  /** A single pg_stat_statements query consuming >= this % of total DB time. */
  topQueryDbTimePct: 10,
  /** Per-query disk-read miss % (shared_blks_read / (hit+read)) worth flagging. */
  queryDiskMissPct: 40,
  /** Min shared_blks_read for the disk-read finding (ignore trivially-small reads). */
  queryDiskMinBlocksRead: 100_000,
  /** Dead tuples >= this multiple of live tuples => autovacuum not keeping up. */
  deadTupleLiveMultiple: 2,
  /** Auth password min length below which the policy is called out as weak. */
  passwordMinLength: 8,
  /** Access-token (jwt_exp) TTL above which a long-lived token is flagged (sec). */
  jwtExpMaxSec: 3600,
  /** Minimum stats-accumulation window (days) before a counter-derived finding
   * (unused index, cache-hit ratio, dead-tuple / autovacuum-overdue) is treated
   * as high-confidence. Below this the counters have not seen a full workload
   * cycle, so the finding carries a low-confidence caveat rather than acting. */
  minStatsWindowDays: 7,
  /** multixact_slru_misses: miss ratio blks_read / (blks_read + blks_hit) on
   * either MultiXact SLRU (multixact_offset, multixact_member) plus reads per
   * day over that row's own stats window. Postgres documents no threshold for
   * these counters, so the lines are ours: med at 10% AND 1,000,000 reads a day
   * (about 12 a second all day), low at 5% AND 100,000 a day. Reference points
   * from scratch PG15/17 clusters: at rest a cluster shows single-digit reads
   * after start-up; 20,000 random pg_get_multixact_members() lookups across the
   * ~59,000 MultiXacts a few minutes of concurrent FOR SHARE had created missed
   * 46% (offset) and 57% (member) of the time with the default 16 and 32 page
   * caches (PG17.11). Not calibrated against a healthy production fleet; revisit when one is
   * measured. The ratio
   * alone is noise on an idle database (3 reads and 1 hit is 75%) and the
   * volume alone is noise on a busy one (4% of 50M reads), hence both.
   * slruMinReads is the sample floor: a rate extrapolated from fewer reads than
   * this (a window of minutes after a restart) is not trusted. */
  slruMissMedPct: 10,
  slruMissLowPct: 5,
  slruReadsMedPerDay: 1_000_000,
  slruReadsLowPerDay: 100_000,
  slruMinReads: 10_000,
  /** multixact_slru_misses evidence: an FK parent table is listed as a
   * candidate when its table-counter UPDATE rate reaches this many a day (ours:
   * a noise floor, not a lab finding. In the lab one UPDATE in 100 batches was
   * already enough at 64 clients, and ten a second at a low MultiXact rate was
   * not, so no rate separates the two; the cache-miss finding above is the
   * gate, this only keeps idle lookup tables out of the list). */
  slruFkParentMinUpdatesPerDay: 1_000,
  /** Byte floor for the stale-table-stats contradiction check: a table that
   * reports 0 live rows but occupies at least this much disk almost certainly
   * had its counters reset (pg_statistic / size survive), not truly empty. */
  staleStatsMinBytes: 10 * 1024 * 1024,
  /** Near-zero reading of the same contradiction: after a reset n_live_tup
   * counts only rows inserted since, so a few hundred live rows against a
   * reltuples in the millions is still a reset, not a small table. Fires when
   * live rows are below this fraction of reltuples (1 in 1,000) and reltuples
   * is at least staleStatsNearZeroMinEst. */
  staleStatsNearZeroFrac: 1 / 1000,
  staleStatsNearZeroMinEst: 1_000_000,
  /** Minimum slope (bytes/day) of an active slot's retained WAL before the
   * trend-based "retention climbing" finding fires - a floor so a trivially
   * rising series is not flagged. Catches the "396 MB and growing" case the
   * point-in-time 1 GiB threshold (slotLagBytes) misses. */
  slotWalGrowthMinBytesPerDay: 256 * 1024 * 1024,
  /** Fractional jump in provisioned volume size between consecutive trend
   * points that counts as a RESIZE (not organic growth). Used to segment the
   * disk series so a manual/auto expansion isn't trended as a fill/empty. */
  diskResizeStepFrac: 0.2,
  /** Absolute-byte floor for the same detector, OR'd with diskResizeStepFrac.
   * Autoscale adds a roughly fixed increment each time (two consecutive
   * Supabase expansions on a live report both added ~197 GiB), so the step's
   * fraction of the base shrinks as the volume grows; the second landed at
   * 19.4% and a fraction-only detector missed it. The series is PROVISIONED
   * size, which only changes on a resize, so any real step clears 2 GiB; the
   * floor only ignores reporting jitter. */
  diskResizeMinAbsoluteBytes: 2 * 1024 ** 3,
  /** pct-used of a sequence's max at/above which exhaustion is HIGH (else MED).
   * The SQL surfaces sequences >=70% used; this is the escalation line. */
  sequenceExhaustionHighPct: 90,
  /** cron.job_run_details size past which the unpruned-history finding fires
   * (pg_cron never prunes its own run log). */
  cronHistoryMaxBytes: 50 * 1024 * 1024,
  /** Space-per-row cross-check: a table with >= this many bytes/row that the
   * pg_stats estimator still calls un-bloated is structurally suspect. */
  spacePerRowHighBytes: 8 * 1024,
  spacePerRowMinRows: 1000,
  spacePerRowMinBytes: 50 * 1024 * 1024,
  /** bloat_x below this = estimator says "not bloated" (so a huge bytes/row is
   * the estimator's blind spot, not a caught bloat). */
  spacePerRowEstMax: 1.5,
  /** Dead-row floor for the autovacuum-overdue finding. A tiny table can sit
   * "past its trigger" with a few dozen dead rows between naptime ticks; that
   * is autovacuum working normally, not falling behind. */
  autovacuumOverdueMinDeadRows: 1000,
  /** Minimum sequential-scan count (in the stats window) before a table is
   * called seq-scan heavy. A handful of scans is not a workload pattern. */
  seqScanMinScans: 100,
  /** seq_scan_heavy is med only when some qualifying table averages at least
   * this many rows read per sequential scan (seq_tup_read / seq_scan); below
   * it, frequent scans of a small table are often the cheapest plan -> low. */
  seqScanMedRowsPerScan: 100_000,
  /** statement_timeout_headroom: a statement whose slowest execution
   * (pg_stat_statements.max_exec_time) reached this share of its role's
   * EFFECTIVE statement_timeout is one slow day from being cancelled. 75%
   * leaves the 25% a cold cache or a busy hour can add; the real case this was
   * written from ran 41-48 s calls against a 60 s fuse (68-80%) while a sibling
   * was cancelled most hours. med when the MEAN is already at timeoutRiskMeanFrac
   * (slow on every call, not just once) or the log shows cancellations. The call
   * floor keeps a one-off maintenance run out; keep it equal to the `calls >=` in
   * QUERIES.timeoutRisk. */
  timeoutRiskMaxFrac: 0.75,
  timeoutRiskMeanFrac: 0.5,
  timeoutRiskMinCalls: 5,
  /** statement_timeout_cancellations: log lines needed before the log alone is
   * a finding (a lone cancel is often a person at a console); med at the count
   * of one a day for a day, or on 3 days with any. */
  timeoutCancelMin: 5,
  timeoutCancelMedCount: 24,
  /** autovacuum_disabled_table: ignore tables under this total size (heap +
   * TOAST + indexes). A small table with autovacuum off costs little and is
   * often a deliberate staging table; at 100 MB the bloat or the missing
   * ANALYZE starts to show. Ours, not a Postgres line. */
  autovacuumDisabledMinBytes: 100 * 1024 * 1024,
  /** autovacuum_disabled_table: med when age(relfrozenxid) of a relation with
   * autovacuum off is past this share of its autovacuum_freeze_max_age: the
   * only autovacuum that still reaches it is the anti-wraparound one, and
   * past half way it is a stretch of the limit away. Ours. */
  autovacuumDisabledFreezeFrac: 0.5,
  /** session_timeout_broad: transaction_timeout / idle_session_timeout below
   * this, applied to every role of a database, to all roles, to the server, or
   * to postgres / service_role / supabase_admin, ends sessions that are fine
   * at that length (a migration, a report, a pooled connection waiting for
   * work). Ten minutes is above what a well-behaved request path needs and
   * below the hour-scale jobs that hit it; ours, not a Postgres line. */
  transactionTimeoutBroadMs: 10 * 60_000,
  idleSessionTimeoutBroadMs: 10 * 60_000,
  /** notify_queue_filling: pg_notification_queue_usage() is the fraction of the
   * pending-notification queue in use (8 GB in a standard installation, per the
   * NOTIFY docs, which warn in the log at half full). Past half is med; at 90%
   * NOTIFY commits are close to failing, high. */
  notifyQueueMedFrac: 0.5,
  notifyQueueHighFrac: 0.9,
  /** table_write_churn: (inserts + updates + deletes) / live rows / stats-window
   * days at or above this is a table whose rows are rewritten several times a
   * day. 5 sits under the lowest of the three tables the rule was written from
   * (a 12-day window: a refresh deleting and re-inserting 1.1M rows at 12.7
   * writes per row per day; 21.7k rows updated 90 times each, 7.5 per day; 13.8k
   * rows updated 72 times each, 6.0 per day) and above ordinary tables, where a
   * row changes a few times in its life. Heartbeat, counter and queue tables
   * legitimately exceed it, hence low by default; med at churnMedMultiple x it.
   * Floors: >= churnMinLiveRows live rows AND churnMinBytes on disk, or
   * churnMinTotalWrites writes, so small state tables stay out. */
  churnPerRowPerDay: 5,
  churnMedMultiple: 4,
  churnMinLiveRows: 10_000,
  churnMinBytes: 8 * 1024 * 1024,
  churnMinTotalWrites: 1_000_000,
  /** config_sized_params_default: the instance counts as "large enough to have
   * been sized" at this estimated RAM (shared_buffers x 4, the estimate the
   * other config findings use); 8 GB is where maintenance_work_mem_low starts
   * too. The stock values are sized for a small machine (docs: effective_cache_size
   * 4GB, work_mem 4MB, maintenance_work_mem 64MB, max_wal_size 1GB). At least this
   * many of the ten counted parameters at their boot_val together is a cluster;
   * one or two (random_page_cost and checkpoint_completion_target are often left
   * alone) are not. */
  sizedDefaultsMinRamGb: 8,
  sizedDefaultsMinParams: 3,
  /** db_size_unaccounted: pg_database_size minus the sum of every relation's
   * forks. A healthy gap measured on PG 17.11 is 161,459 bytes (pg_internal.init
   * + PG_VERSION + pg_filenode.map), the same with 120,000 relations, so the
   * 1 GiB floor sits ~6,600x above it. The share floor keeps 1 GiB on a
   * multi-TB database (under 0.1%) from firing. The grades are chosen, not
   * measured: med at 10 GiB, or at 30% of the database (a third of the
   * directory that no size query by relation can see). No case-by-case
   * evaluation of these two lines exists. */
  sizeGapMinBytes: 1024 ** 3,
  sizeGapMinFrac: 0.1,
  sizeGapMedBytes: 10 * 1024 ** 3,
  sizeGapMedFrac: 0.3,
  /** collation_version_mismatch: dependent index names listed in the evidence. */
  collationSampleIndexes: 5,
  /** collation_version_mismatch: server-log warning lines needed before the log
   * alone is a finding. One is enough: every new connection to a mismatched
   * database logs one, so a line is an event that happened, and the grade is
   * low whatever the count (it counts connections, not drift events). */
  collationLogMinLines: 1,
  /** lock_table_headroom: relations in application schemas (tables, indexes,
   * sequences, views, a TOAST table and its index per table that has one) over
   * the NOMINAL lock-table slots, max_locks_per_transaction x (MaxBackends +
   * max_prepared_transactions). Measured on PG 17 with max_connections 20 (2,752
   * nominal slots, src/locktable.ts): a DROP SCHEMA ... CASCADE over 600 tables
   * (bigserial key, text and jsonb columns: 3,000 counted relations, 109%)
   * failed with 53200, and dropping the same tables one by one in one
   * transaction failed at the 547th (2,735 relations, 99%) with 4,925 entries
   * held: the lock table accepts about 1.8x nominal (10% margin plus free shared
   * memory) but a drop takes 9 entries per such table (5 relation locks, 4
   * object locks), so the counted relations land close to the nominal slots at
   * the failure. 50% leaves about 2x headroom to that point, 25% about 4x; the
   * table is shared with every concurrent transaction, so the lines sit well
   * under it. Also the lines for pred_lock_headroom, graded on a point-in-time
   * SIReadLock read against a fixed-size table (329 of 330 target slots fit in a
   * PG 17 run). */
  lockTableMedFrac: 0.5,
  lockTableLowFrac: 0.25,
  /** replica_replay_lag (primary side, pg_stat_replication). replay_lag is the
   * measured delay before recent WAL became visible on an async standby; the
   * standby reports at most every wal_receiver_status_interval (10 s default),
   * so under 10 s is reporting cadence, not lag. 60 s is twice the default
   * max_standby_streaming_delay (30 s), the longest a single conflict wait
   * should hold replay back, so a minute is not explained by one wait. Bytes
   * behind (current WAL position - replay_lsn) catch the NULL-lag case (the
   * columns revert to NULL on an idle fully-replayed system, and a stuck
   * standby keeps its last sample): 128 MiB = eight default 16 MiB segments,
   * 1 GiB = the default max_wal_size. Ours, not Postgres mandates. One sample,
   * so med is the ceiling. */
  replicaLagLowSeconds: 10,
  replicaLagMedSeconds: 60,
  replicaLagLowBytes: 128 * 1024 * 1024,
  replicaLagMedBytes: 1024 * 1024 * 1024,
  /** replica_recovery_conflicts: cancelled queries per day (the 24 matches
   * timeoutCancelMedCount: one an hour) needed for med, and the shortest stats
   * window (days) a rate may be read from; otherwise low. */
  replicaConflictMedPerDay: 24,
  replicaConflictMinWindowDays: 1,
  /** replica_replay_stalled: WAL received but not replayed that did not move
   * over the sample gap, outside a pause. Under 1 MiB is a record that straddles
   * a flush boundary on a quiet primary (the standby holds the first half until
   * the rest is flushed), not a stall. A paused replay needs no floor. */
  replicaStallMinBacklogBytes: 1024 * 1024,
  /** replica_settings_diverge: med when the replica runs the compiled-in default
   * (pg_settings.source = 'default') for at least this many of the planner and
   * memory settings the primary has set; the case this was written from had
   * effective_cache_size, work_mem and random_page_cost all at default. */
  replicaDefaultsMed: 2,
} as const;

export type Plane =
  | "Query"
  | "RLS"
  | "Connections"
  | "Vacuum"
  | "Compute"
  | "Storage"
  | "Config"
  | "Auth"
  | "Realtime"
  | "Functions"
  | "Backups"
  | "Replication"
  | "Advisor";

export interface Heuristic {
  id: string;
  plane: Plane;
  /** One-line, copy-pasteable fix guidance. ASCII only (commit-safe). */
  remediation: string;
  /**
   * The consequence: why this finding matters to the business + engineer -
   * the impact (latency, cost/compute, capacity, risk of outage). This is the
   * "Why it matters" leg of the What/Why/How finding format. ASCII only.
   */
  whyItMatters: string;
  /**
   * How to confirm the fix worked: the specific inspect command / advisor lint /
   * dashboard panel to re-check, plus the value to expect. One sentence. ASCII.
   */
  howToVerify: string;
  /**
   * Optional concrete SQL/DDL command template for the fix, rendered as a
   * copy-pasteable code block. Placeholders in <angle> brackets for the reader
   * to fill from the evidence. ASCII only. Omit when there is no single command.
   */
  sql?: string;
  /**
   * PRIMARY reference URL - the tier-1 "how do I fix this" link. Prefer a
   * Supabase actionable doc (troubleshooting/* or platform/*) where one exists,
   * because Supabase abstracts the AWS substrate and the reader acts in the
   * dashboard, not the AWS console. Where no Supabase how-to exists, this is the
   * canonical PostgreSQL manual page. The narrate pass cites this as the fix.
   */
  docUrl: string;
  /**
   * Optional SUPPLEMENTARY references, rendered after the primary link. Use for
   * the "why / mechanism" tier (PostgreSQL manual) and the "infra substrate"
   * tier (AWS EBS/EC2 user guide) - the layer under Supabase that explains a
   * burst-credit / IOPS / CPU-credit finding. Each MUST be a real, verified URL
   * (check:docurls enforces this). Ordered fix -> mechanism -> infra.
   */
  refs?: DocRef[];
  /**
   * Optional Supabase changelog / known-issue URL documenting a platform change
   * behind this finding. Rendered as an extra "Changelog" reference and surfaced
   * to the narrate pass. MUST be a real, verified URL - never a guess.
   */
  changelogUrl?: string;
  /** Catalog vintage for this entry. */
  reviewed: string;
}

/**
 * A supplementary documentation reference attached to a finding. `tier` orders
 * and labels the reader's need: "mechanism" = why it happens (PostgreSQL manual),
 * "infra" = the AWS substrate under Supabase (EBS/EC2). The tier-1 "fix" link is
 * the Heuristic's primary `docUrl`, not a DocRef.
 */
export interface DocRef {
  /**
   * "fix" = a second Supabase actionable how-to (the primary is the Heuristic's
   * docUrl); "mechanism" = why it happens (PostgreSQL manual); "infra" = the AWS
   * substrate under Supabase (EBS/EC2).
   */
  tier: "fix" | "mechanism" | "infra";
  /** Short human label rendered as the link text, e.g. "PostgreSQL manual". */
  label: string;
  url: string;
}

const R = HEURISTICS_REVIEWED;

// Canonical layered-reference anchors, verified 200 (check:docurls enforces).
// AWS = the infra substrate under Supabase (EBS/EC2); used as tier-"infra" refs
// on burst-credit / IOPS / CPU-credit findings where the mechanism lives below
// the Postgres layer. Supabase abstracts these, so they are supplementary, not
// the primary fix link.
const AWS_EBS_GP = "https://docs.aws.amazon.com/ebs/latest/userguide/general-purpose.html";
const AWS_EBS_IO = "https://docs.aws.amazon.com/ebs/latest/userguide/ebs-io-characteristics.html";
const AWS_EC2_BURST =
  "https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/burstable-performance-instances.html";
// Supabase actionable how-tos reused as primary fix links across findings.
const SB_DISK_IO = "https://supabase.com/kb/troubleshooting/exhaust-disk-io";
const SB_MEM_SWAP =
  "https://supabase.com/kb/troubleshooting/memory-and-swap-usage-explained-aPNgm0";
const SB_COMPUTE_DISK = "https://supabase.com/docs/guides/platform/compute-and-disk";
const SB_DEBUG_PERF = "https://supabase.com/docs/guides/api/query-plans";
const SB_PG_REPACK = "https://supabase.com/docs/guides/database/extensions/pg_repack";
// PostgreSQL manual (tier-"mechanism").
const PG = "https://www.postgresql.org/docs/current/";

/** Registry keyed by heuristic id. See docs/heuristics.md for the full grounding. */
export const HEURISTICS: Record<string, Heuristic> = {
  cron_history_unpruned: {
    id: "cron_history_unpruned",
    plane: "Storage",
    howToVerify:
      "After scheduling a cleanup, cron.job_run_details row count / size should stop growing unbounded; the table's WAL share drops.",
    whyItMatters:
      "pg_cron does not prune its own run log - cron.job_run_details grows forever (per-minute jobs add ~2,880 rows/day). Left alone it bloats, dominates writes (its bookkeeping INSERTs become top-frequency statements and a large share of WAL), and slows the scheduler's own queries.",
    remediation:
      "Schedule a cleanup, e.g. a daily cron job: DELETE FROM cron.job_run_details WHERE end_time < now() - interval '7 days'. Keep only the retention you actually query.",
    docUrl: "https://supabase.com/docs/guides/database/extensions/pg_cron",
    refs: [
      {
        tier: "mechanism",
        label: "pg_cron run-details",
        url: "https://github.com/citusdata/pg_cron#viewing-job-run-details",
      },
    ],
    reviewed: R,
  },
  bloat_estimate_suspect: {
    id: "bloat_estimate_suspect",
    plane: "Storage",
    howToVerify:
      "Run pgstattuple(<table>) (or pgstattuple_approx) for the exact live/dead/free bytes; compare against the pg_stats estimate to see which is right.",
    whyItMatters:
      "This table's heap footprint per live row - indexes and TOAST already excluded - is far larger than inline column widths can explain (values wider than ~2 KB are TOASTed out of the heap, and a heap tuple can never span the 8 kB page), yet the pg_stats bloat estimator reports it as roughly un-bloated. The estimator is structurally unreliable here (dead or free space it cannot see, or a badly stale n_live_tup), so its ~1.0x reading should not be trusted for a downsize/repack decision.",
    remediation:
      "Do not rely on the estimate for this table. ANALYZE (so n_live_tup is current), then measure exactly with pgstattuple; if it is dead or free space, VACUUM (or repack).",
    docUrl: "https://www.postgresql.org/docs/current/pgstattuple.html",
    reviewed: R,
  },
  pg_minor_behind: {
    id: "pg_minor_behind",
    plane: "Config",
    howToVerify:
      "After the platform applies the minor upgrade, server_version should match the latest minor for the major line; minor upgrades are backward-compatible (no dump/restore).",
    whyItMatters:
      "The server is behind the latest minor release for its major version. Postgres minor releases are cumulative security and data-loss bugfixes only - running an old minor means shipping known, already-fixed defects. This is the single cheapest currency win: a minor upgrade needs no application change.",
    remediation:
      "Apply the latest minor for your major line. On Supabase - UI: 'Upgrade project' button in Project Settings > Infrastructure (/dashboard/project/_/settings/infrastructure); API: POST /v1/projects/{ref}/upgrade (check GET /v1/projects/{ref}/upgrade/eligibility first). If the project has read replicas, plan for them: Supabase's upgrade guide says 'Projects with read-replicas can't be upgraded. You need to delete the replicas and re-create them after upgrade completes.' - so read capacity is reduced until the new replicas finish syncing. Self-hosted: bump the server package and restart.",
    docUrl: "https://www.postgresql.org/support/versioning/",
    refs: [
      {
        tier: "fix",
        label: "Supabase: Upgrading",
        url: "https://supabase.com/docs/guides/platform/upgrading",
      },
    ],
    reviewed: R,
  },
  cron_job_overrun: {
    id: "cron_job_overrun",
    plane: "Query",
    howToVerify:
      "Compare each job's run duration (cron.job_run_details end-start) against its schedule cadence; a healthy job finishes well inside its interval. Reduce the work or widen the schedule until max duration < interval.",
    whyItMatters:
      "A scheduled job whose runtime meets or exceeds its own cadence overlaps itself - a new run starts (or queues) before the last finished, so copies pile up, compete for the same rows, and can dominate DB time. This is invisible to the failure count (the runs succeed), so it hides behind a green 'no failed runs'.",
    remediation:
      "Make the job cheaper (incremental refresh, indexes, batching) or lengthen its schedule so a run comfortably finishes before the next fires. For a materialized-view refresh, consider REFRESH ... CONCURRENTLY and a longer interval.",
    docUrl: "https://supabase.com/docs/guides/database/extensions/pg_cron",
    refs: [{ tier: "mechanism", label: "pg_cron", url: "https://github.com/citusdata/pg_cron" }],
    reviewed: R,
  },
  cron_statement_timeout_off: {
    id: "cron_statement_timeout_off",
    plane: "Query",
    howToVerify:
      "Read cron.job.command for the named jobs: the SET statement_timeout = 0 prefix is gone, or replaced by a bound the job is known to finish inside; the database-wide statement_timeout then applies to the job like any other session.",
    whyItMatters:
      "A job whose command opens with SET statement_timeout = 0 runs with no upper bound, whatever the database-wide statement_timeout says. One slow run can then hold locks and a connection for hours while the next scheduled copies start on top of it, and because pg_stat_statements records only completed executions the damage surfaces late, as a spike in the statement's max time. The 'statement_timeout is configured' check does not cover these jobs.",
    remediation:
      "Give the job an explicit bound it is known to finish inside instead of 0 (SET statement_timeout = '30min' at the top of the command) and make the step itself bounded - a LIMIT on the batch, or an advisory lock so an overlapping copy exits immediately. Keep 0 only for a one-off backfill someone is watching.",
    docUrl: "https://supabase.com/docs/guides/database/extensions/pg_cron",
    refs: [
      {
        tier: "mechanism",
        label: "statement_timeout",
        url: "https://www.postgresql.org/docs/current/runtime-config-client.html#GUC-STATEMENT-TIMEOUT",
      },
    ],
    reviewed: R,
  },
  sequence_exhaustion: {
    id: "sequence_exhaustion",
    plane: "Storage",
    howToVerify:
      "Compare pg_sequences.last_value against max_value; after migrating the column to bigint the sequence's max_value jumps to ~9.2e18 and pct_used falls to ~0.",
    whyItMatters:
      "An int4/serial sequence caps at 2,147,483,647. When it runs out, every INSERT that needs a new id fails with 'nextval: reached maximum value' - a hard outage on a growing table, not a slowdown. High-insert workloads (bulk imports, append-heavy logs) burn through int4 space fastest.",
    remediation:
      "Migrate the owning column (and the sequence) from int4 to bigint before it fills: ALTER the column to bigint, which widens the sequence's ceiling. Plan it as a maintenance change - rewriting a large table's PK type is not instant.",
    docUrl: "https://www.postgresql.org/docs/current/datatype-numeric.html",
    reviewed: R,
  },
  statements_evicted: {
    id: "statements_evicted",
    plane: "Query",
    howToVerify:
      "pg_stat_statements_info.dealloc should stop rising after raising pg_stat_statements.max; a stable dealloc means the table now holds the working set.",
    whyItMatters:
      "pg_stat_statements hit its entry cap and is evicting statements (dealloc > 0). The top-N query list and the outlier/latency signals - and the stats-window confidence gating built on them - are then a lossy sample: a heavy query can be evicted between scrapes and never appear. Raising the cap restores a complete picture.",
    remediation:
      "Raise pg_stat_statements.max (default 5000) if query-level accuracy matters; it costs a little shared memory. It can only be set at server start (it sizes a shared-memory table), and on Supabase it is not in the self-serve custom Postgres config list - the postgres role can set pg_stat_statements.* only at role level, which cannot resize that table - so ask Supabase support to raise it. Until then, treat the top-N query list as a sample: a heavy query can be evicted between snapshots.",
    docUrl: "https://www.postgresql.org/docs/current/pgstatstatements.html",
    refs: [
      {
        tier: "fix",
        label: "Supabase custom Postgres config",
        url: "https://supabase.com/docs/guides/database/custom-postgres-config",
      },
    ],
    reviewed: R,
  },
  archiver_failing: {
    id: "archiver_failing",
    plane: "Backups",
    howToVerify:
      "pg_stat_archiver.last_failed_time should stop advancing past last_archived_time; check the failing command in the Postgres logs and confirm archived_count resumes rising.",
    whyItMatters:
      "WAL archiving is failing right now (the most recent archive attempt errored). Continuous archiving is the mechanism PITR and WAL-based backups rely on - while it is stuck, pg_wal also cannot recycle failed segments, so the data volume grows until either archiving recovers or the disk fills.",
    remediation:
      "Inspect the archive_command failure in the Postgres logs (permissions, destination full/unreachable). On Supabase this is platform-managed - open a support ticket if it does not self-recover; on self-hosted, fix the archive destination.",
    docUrl: "https://www.postgresql.org/docs/current/continuous-archiving.html",
    reviewed: R,
  },
  wal_slot_growing: {
    id: "wal_slot_growing",
    plane: "Storage",
    howToVerify:
      "After the write burst settles, the slot's retained WAL (pg_replication_slots restart_lsn lag) should plateau or fall; if it keeps climbing the consumer is not keeping up.",
    whyItMatters:
      "An active replication slot whose retained WAL keeps rising means its consumer is falling behind. Retained WAL lives on the data volume and cannot be recycled until the slot advances, so unbounded growth fills the disk - the failure mode the point-in-time 1 GiB threshold misses while retention is still under a gig.",
    remediation:
      "Check the consumer's health (Realtime / logical-replication subscriber). If it never catches up, scale or fix the consumer; if the slot is abandoned, drop it. Retained WAL is only reclaimed once the slot advances or is dropped.",
    docUrl: "https://www.postgresql.org/docs/current/view-pg-replication-slots.html",
    reviewed: R,
  },
  disk_expanded: {
    id: "disk_expanded",
    plane: "Storage",
    howToVerify:
      "Confirm the new provisioned size in the dashboard (Database -> Disk); the used-% drop is the expansion, not a data loss.",
    whyItMatters:
      "The volume was expanded during the window, so the used-% series straddles a step-change and cannot be trended for fill risk across it - and provisioned disk is billed per GB. After any cleanup/repack lands, right-size back down (a project upgrade to ~1.2x the database size) so you are not paying for idle headroom.",
    remediation:
      "No immediate action - this notes the expansion so the used-% drop is not misread. Once storage work settles, right-size the volume to ~1.2x database size in Project Settings > Compute and Disk (/dashboard/project/_/settings/compute-and-disk).",
    docUrl: SB_COMPUTE_DISK,
    refs: [
      {
        tier: "fix",
        label: "Database size",
        url: "https://supabase.com/docs/guides/platform/database-size",
      },
    ],
    reviewed: R,
  },
  stale_table_stats: {
    id: "stale_table_stats",
    plane: "Vacuum",
    howToVerify:
      "After ANALYZE, pg_stat_user_tables.n_live_tup for the affected tables should reflect the real row count (no longer 0), and per-table counter-based signals become trustworthy.",
    whyItMatters:
      "A table reporting 0 live rows while holding real data, with no vacuum or analyze on record, has had its pg_stat counters reset (or never populated): a reset clears the counters and the maintenance timestamps together, and any later VACUUM or ANALYZE would have re-counted the live rows. Postgres resets all cumulative statistics whenever it starts from an unclean shutdown - an immediate shutdown, a crash, a base backup or point-in-time recovery - and pg_upgrade before v18 does not carry them over, so a busy table recovers on its next autovacuum while a quiet one sits at zero. Until then the planner and every counter-derived signal (unused index, dead tuples, cache hit) for that table are working off blank statistics. (A table whose rows were all deleted also shows 0 live rows, but keeps its vacuum/analyze timestamps - that is bloat, not stale stats, and is not flagged here.)",
    remediation:
      "Run ANALYZE (or VACUUM ANALYZE) on the affected tables so per-table counters and planner estimates are repopulated.",
    sql: "VACUUM (ANALYZE) <schema>.<table>;",
    docUrl: "https://www.postgresql.org/docs/current/monitoring-stats.html",
    reviewed: R,
  },
  // --- Advisors (live, always current via the Management API) ---
  advisor_performance: {
    id: "advisor_performance",
    plane: "Advisor",
    howToVerify:
      "Re-open the Performance Advisor after the change - the lint should drop off the list.",
    whyItMatters:
      "The Performance Advisor runs Postgres's own lint set. Each entry is a concrete cost already in the query plan - an unindexed foreign key, a per-row RLS re-evaluation, the write overhead of an unused index - that stays until the named object changes.",
    remediation: "Open the Performance Advisor for the full finding + affected objects.",
    docUrl: "https://supabase.com/docs/guides/observability/advisors",
    reviewed: R,
  },
  advisor_security: {
    id: "advisor_security",
    plane: "Advisor",
    howToVerify: "Re-open the Security Advisor - the lint should clear once the object is fixed.",
    whyItMatters:
      "The Security Advisor flags objects reachable in a way you probably didn't intend - a table with no RLS policy, a function with a mutable search_path, an extension in a public schema. Each is an access path, not a style nit, and it stays open until the object is changed.",
    remediation: "Open the Security Advisor for the full finding + affected objects.",
    docUrl: "https://supabase.com/docs/guides/observability/advisors",
    reviewed: R,
  },

  // --- RLS & security ---
  rls_initplan: {
    id: "rls_initplan",
    plane: "RLS",
    sql: "-- rewrite the policy so the auth call runs once, not per row:\nusing ( (select auth.uid()) = <user_id_column> );",
    howToVerify:
      "EXPLAIN the policy query (or re-run the auth_rls_initplan lint) - the per-row auth call should be gone.",
    whyItMatters:
      "An auth.*() call in an RLS policy re-runs for every row scanned, so latency scales with table size, not result size (Supabase test: 179ms -> 9ms). It burns CPU on every authenticated read and caps throughput.",
    remediation:
      "Wrap the auth call in a subselect so it runs once per query, not per row: using ((select auth.uid()) = user_id). Same for auth.jwt()/auth.role()/current_setting(). Official test: 179ms -> 9ms.",
    docUrl:
      "https://supabase.com/docs/guides/database/postgres/row-level-security#call-functions-with-select",
    reviewed: R,
  },

  // --- Query & index ---
  seq_scan_heavy: {
    id: "seq_scan_heavy",
    plane: "Query",
    sql: "CREATE INDEX CONCURRENTLY ON <schema>.<table> (<filtered_or_joined_columns>);",
    howToVerify:
      "EXPLAIN (ANALYZE, BUFFERS) the query - the sequential scan should become an index scan.",
    whyItMatters:
      "Sequential scans read the whole table per query; as it grows, latency and IOPS grow with it - raising p99 latency and the compute/IOPS you provision to keep up.",
    remediation:
      "Add a btree index on the filtered/joined columns. Confirm with EXPLAIN (ANALYZE, BUFFERS) that the seq scan becomes an index scan.",
    docUrl: "https://supabase.com/docs/guides/database/query-optimization",
    refs: [{ tier: "fix", label: "Debugging performance", url: SB_DEBUG_PERF }],
    reviewed: R,
  },
  query_temp_spill: {
    id: "query_temp_spill",
    plane: "Query",
    sql: "-- find where it spills (sort/hash), then raise work_mem for that path:\nEXPLAIN (ANALYZE, BUFFERS) <the query>;\n-- session/role scoped, so it doesn't inflate every backend's memory:\nSET work_mem = '64MB';  -- or: ALTER ROLE <role> SET work_mem = '64MB';",
    howToVerify:
      "EXPLAIN (ANALYZE, BUFFERS) the query - the 'Sort Method'/'Batches' should show it fitting in memory (no 'external merge' / Disk) after the change; temp_blks_written for its queryid stops growing.",
    whyItMatters:
      "A sort or hash that exceeds work_mem spills to temp files on disk - far slower than memory and burning IOPS on every run. Repeatedly-called spilling queries are a common hidden latency + IOPS drain that the total-time ranking alone doesn't explain.",
    remediation:
      "Size it from the evidence: the temp volume per call is roughly what the sort/hash needs in memory. When that is a few tens of MB, raise work_mem for that query's path (per session/role, not globally - work_mem is per-operation per-connection so a global bump multiplies fast) and confirm the spill clears. When it is hundreds of MB per call, no sane work_mem absorbs it - cut the working set instead (an index so it sorts fewer rows, a smaller batch, a restructured join).",
    docUrl: "https://supabase.com/docs/guides/database/query-optimization",
    reviewed: R,
  },
  toast_cache_cold: {
    id: "toast_cache_cold",
    plane: "Storage",
    sql: "-- see the de-toast reads (avoid SELECT * on the big column):\nSELECT relname, toast_blks_read, toast_blks_hit\nFROM pg_statio_user_tables WHERE relname = '<table>';\n-- if it's a vector column with no ANN index, add HNSW so search hits the index:\nCREATE INDEX ON <schema>.<table> USING hnsw (<vector_col> vector_cosine_ops);",
    howToVerify:
      "Re-check pg_statio_user_tables for the table: toast_blks_hit / (toast_blks_hit + toast_blks_read) should climb once the out-of-line column is no longer read from disk on every scan.",
    whyItMatters:
      "When a large out-of-line (TOAST) column can't fit in cache, every query that reads it re-fetches it from disk - so latency and IOPS are dominated by de-toasting, not by the row count. This is the common IO-saturation trap for large JSON/blob and high-dimension vector columns, and the global cache-hit ratio hides it (the main heap stays hot while the TOAST relation thrashes).",
    remediation:
      "Stop reading the big column on hot paths (select only the columns you need, not SELECT *). If it's a vector, add an ANN index (HNSW) so search hits the index instead of exact-scanning the heap, or switch to halfvec to halve its size. For large blobs/JSON, consider storing them outside Postgres (object storage) and keeping only a reference in the row.",
    docUrl: "https://www.postgresql.org/docs/current/storage-toast.html",
    reviewed: R,
  },
  query_high_variance: {
    id: "query_high_variance",
    plane: "Query",
    howToVerify:
      "Track the query's stddev_exec_time vs mean_exec_time in pg_stat_statements over time, or EXPLAIN it under load - the spread should narrow once the cause (plan flip, lock wait, cold cache) is addressed.",
    whyItMatters:
      "A high spread between a query's slowest and average run means its p99 is much worse than the mean suggests - users hit the slow tail. Common causes are plan instability (parameter-sensitive plans), lock/contention waits, or a working set that only sometimes fits in cache.",
    remediation:
      "Look for the tail cause: a parameter-sensitive plan (consider a covering index so the fast plan is always chosen), lock contention (check blocking + idle-in-transaction), or cache misses (the query may be reading cold pages). Stabilising the plan usually collapses the variance.",
    docUrl: "https://supabase.com/docs/guides/database/query-optimization",
    refs: [{ tier: "fix", label: "Debugging performance", url: SB_DEBUG_PERF }],
    reviewed: R,
  },
  unused_index: {
    id: "unused_index",
    plane: "Query",
    sql: "DROP INDEX CONCURRENTLY IF EXISTS <schema>.<index>;",
    howToVerify:
      "Watch pg_stat_user_indexes.idx_scan over a full cycle - it should stay 0 before you drop it.",
    whyItMatters:
      "An index never scanned is still maintained on every INSERT/UPDATE/DELETE - pure write amplification plus wasted storage you pay for, with zero read benefit.",
    remediation:
      "Confirm the index does not back an occasional feature, then DROP INDEX CONCURRENTLY IF EXISTS ... (no table lock). Each unused index is write overhead for zero read benefit.",
    docUrl: "https://supabase.com/docs/guides/observability/advisors?lint=0005_unused_index",
    reviewed: R,
  },
  duplicate_index: {
    id: "duplicate_index",
    plane: "Query",
    sql: "DROP INDEX CONCURRENTLY IF EXISTS <schema>.<redundant_index>; -- keep one copy",
    howToVerify:
      "Re-run the duplicate-index lint (or check pg_indexes) - only one definition should remain.",
    whyItMatters:
      "Identical indexes each pay full write-maintenance cost and consume storage for no additional read benefit - redundant compute and disk spend on every write.",
    remediation:
      "Keep one copy and DROP INDEX CONCURRENTLY IF EXISTS the redundant duplicate(s) (no table lock) - two+ indexes share an identical definition, so each extra copy is write overhead for zero read benefit.",
    docUrl: "https://supabase.com/docs/guides/observability/advisors?lint=0009_duplicate_index",
    reviewed: R,
  },
  rls_col_unindexed: {
    id: "rls_col_unindexed",
    plane: "RLS",
    sql: "CREATE INDEX CONCURRENTLY ON <schema>.<table> (<policy_column>);",
    howToVerify:
      "EXPLAIN the policy-filtered query after indexing - the check should use the new index, not a seq scan.",
    whyItMatters:
      "When a policy compares a column against the caller (auth.uid(), a claim, a subquery) and that column has no index, the planner cannot use an index to find the rows the policy admits, so a policy-filtered read scans the table (Supabase test: 171ms -> <0.1ms once indexed) - user-facing latency and needless CPU on every authenticated read.",
    remediation:
      "Add a btree index on the policy-compared column: CREATE INDEX CONCURRENTLY ON <table> (<col>). Each RLS check then uses it instead of seq-scanning every row. Official test: 171ms -> <0.1ms once indexed.",
    docUrl: "https://supabase.com/docs/guides/database/postgres/row-level-security#add-indexes",
    reviewed: R,
  },
  rls_self_reference: {
    id: "rls_self_reference",
    plane: "RLS",
    sql: "CREATE SCHEMA private;\nCREATE FUNCTION private.<helper>() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$ select exists (select 1 from <table> where <condition>) $$;\n-- then DROP + recreate the policy calling private.<helper>() instead of the subquery",
    howToVerify:
      "Run a query that fires the policy as an affected role - it should return rows instead of error 42P17 (infinite recursion detected in policy).",
    whyItMatters:
      "A policy whose USING/WITH CHECK subqueries the policy's own table loops on itself and Postgres aborts every query that fires it with 42P17 (infinite recursion detected in policy) - the table is fully broken for the affected roles, not just slow. This fires when the policy applies to the inner SELECT itself (FOR SELECT or FOR ALL, either clause), or when a write-only policy self-references and any SELECT policy on the same table also contains a subquery (verified on PG 17).",
    remediation:
      "Move the self-referencing lookup into a SECURITY DEFINER function in a private (non-API-exposed) schema and rewrite the policy to call it. The definer function runs as its owner and bypasses RLS on the table, breaking the recursion.",
    docUrl: "https://supabase.com/docs/guides/database/postgres/row-level-security",
    reviewed: R,
  },
  rls_self_reference_latent: {
    id: "rls_self_reference_latent",
    plane: "RLS",
    sql: "-- for a duplicate check, a constraint is the right tool:\nALTER TABLE <schema>.<table> ADD CONSTRAINT <name> UNIQUE (<column>);\n-- for an ownership/lookup check, a definer helper in a private schema:\nCREATE FUNCTION private.<helper>(<args>) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$ select exists (select 1 from <table> where <condition>) $$;",
    howToVerify:
      "As the client role, attempt the write the check is meant to block (for example a duplicate row) - it should be rejected, not silently accepted; and the policy text should no longer subquery its own table.",
    whyItMatters:
      "The policy subqueries its own table but only fires on INSERT/UPDATE/DELETE, and no SELECT policy on the table contains a subquery, so Postgres does not recurse today (verified on PG 17). Two problems remain. The inner lookup runs as the invoking role under the table's SELECT policies: with no SELECT policy it sees zero rows, so a NOT EXISTS duplicate check always passes and an EXISTS ownership check always fails - the guard is a silent no-op. And the moment any SELECT policy on the table gains a subquery, every write through this policy starts failing with 42P17.",
    remediation:
      "Replace the self-lookup: use a UNIQUE constraint for duplicate checks, or move the lookup into a SECURITY DEFINER function in a private (non-API-exposed) schema and call it from the policy, so the check sees the real rows and cannot recurse.",
    docUrl: "https://supabase.com/docs/guides/database/postgres/row-level-security",
    reviewed: R,
  },
  rls_cross_table: {
    id: "rls_cross_table",
    plane: "RLS",
    sql: "CREATE FUNCTION private.<helper>(<args>) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$ select exists (select 1 from <other_table> where <condition>) $$;",
    howToVerify:
      "EXPLAIN a query that fires the policy - the lookup should appear as one function call, not a subplan per row against the referenced table.",
    whyItMatters:
      "When a policy subqueries another table directly, that table is read as the invoker, so its own RLS is evaluated too - two policy evaluations per row, and a mutual reference between two tables' policies is an infinite recursion. A SECURITY DEFINER helper runs the lookup once with the definer's privileges and hides the second table's RLS entirely.",
    remediation:
      "Wrap the cross-table lookup in a SECURITY DEFINER function in a private schema (SQL language, STABLE) and rewrite the policy to call it. Grant EXECUTE to the client roles but do not expose the schema through the API.",
    docUrl: "https://supabase.com/docs/guides/database/postgres/row-level-security",
    reviewed: R,
  },
  rls_volatile_function: {
    id: "rls_volatile_function",
    plane: "RLS",
    sql: "ALTER FUNCTION <schema>.<fn>(<args>) STABLE; -- only if the result truly cannot change mid-query",
    howToVerify:
      "Check pg_proc.provolatile for the function (should be 's') and EXPLAIN the policy query - the per-row function evaluation should become a single InitPlan.",
    whyItMatters:
      "A VOLATILE function in a policy is re-evaluated for every row scanned and can never be cached by the planner (no InitPlan, no index condition), so latency scales with table size instead of result size. Most policy helper functions only read session state or membership tables - they are STABLE by semantics but default to VOLATILE when written.",
    remediation:
      "Mark the function STABLE (only if its result genuinely cannot change mid-query), write it in SQL rather than plpgsql so the planner can inline it, and wrap the call in a subselect in the policy ((select my_helper())) so it is evaluated once per query.",
    docUrl: "https://www.postgresql.org/docs/current/xfunc-volatility.html",
    reviewed: R,
  },
  rls_restrictive_only: {
    id: "rls_restrictive_only",
    plane: "RLS",
    howToVerify:
      "Query the table as an affected role - it should return rows again once at least one PERMISSIVE policy exists (or the RESTRICTIVE policies are dropped).",
    whyItMatters:
      "RESTRICTIVE policies only narrow access that a PERMISSIVE policy already granted; with no permissive policy on the table, every affected role gets zero rows for the targeted commands. The table looks protected but is silently locked out - usually a migration that dropped the permissive policy and left the restrictive one behind.",
    remediation:
      "Add at least one PERMISSIVE policy granting the intended access, or drop the RESTRICTIVE policies if the table should stay locked (RLS with no policies is already default-deny).",
    docUrl: "https://www.postgresql.org/docs/current/sql-createpolicy.html",
    reviewed: R,
  },
  rls_no_role_target: {
    id: "rls_no_role_target",
    plane: "RLS",
    sql: "ALTER POLICY <policy> ON <table> TO authenticated;",
    howToVerify:
      "Check pg_policies.roles for the policy - it should list only the intended roles, not {public}.",
    whyItMatters:
      "A policy with no TO clause applies to PUBLIC, so the planner evaluates it for every role that touches the table - including roles the condition was never written for (anon, service_role, future custom roles). That is planner overhead on every query and an access grant wider than intended.",
    remediation:
      "Add an explicit TO clause to the policy (TO authenticated, or the specific roles) so it is only evaluated for the roles it was written for.",
    docUrl: "https://supabase.com/docs/guides/database/postgres/row-level-security",
    reviewed: R,
  },
  rls_update_no_withcheck: {
    id: "rls_update_no_withcheck",
    plane: "RLS",
    sql: "ALTER POLICY <policy> ON <table> WITH CHECK (<explicit write condition>);",
    howToVerify:
      "Check pg_policies.with_check for the policy - it should show the explicit expression, not NULL.",
    whyItMatters:
      "When an UPDATE policy omits WITH CHECK, Postgres silently reuses the USING expression as the write check. The policy then behaves as written today, but a later ALTER POLICY that loosens USING (which rows are visible) quietly loosens what may be written too - an unintended write-permission change hidden in a read-permission edit.",
    remediation:
      "Add an explicit WITH CHECK to the policy so the write rule stands on its own and survives later edits to USING.",
    docUrl: "https://www.postgresql.org/docs/current/sql-createpolicy.html",
    reviewed: R,
  },

  // --- Connections & pooler ---
  direct_conn_high: {
    id: "direct_conn_high",
    plane: "Connections",
    howToVerify:
      "Watch pg_stat_activity - direct backends should fall once traffic moves to the pooler.",
    whyItMatters:
      "Nearing max_connections risks 'too many connections' errors that surface as user-facing failures. Each backend also costs 5-10MB RAM, so unpooled connections waste the memory that sets your compute tier.",
    remediation:
      "Route app traffic through the connection pooler (Supavisor). For serverless/edge use transaction mode (port 6543) with a small per-client pool (e.g. connection_limit=1-3 per function instance); reserve direct/session connections (5432) for migrations and long transactions. If the load is legitimate and already pooled, max_connections is bound to your compute tier - review the instance size (a larger tier raises both max_connections and the RAM those backends need) rather than only bumping the setting.",
    docUrl: "https://supabase.com/docs/guides/database/connecting-to-postgres",
    refs: [
      {
        tier: "fix",
        label: "Supabase connection management",
        url: "https://supabase.com/docs/guides/database/connection-management",
      },
    ],
    changelogUrl:
      "https://supabase.com/changelog/32755-supabase-connection-pooler-deprecating-session-mode-on-port-6543-on-february-28-2025",
    reviewed: R,
  },
  role_conn_high: {
    id: "role_conn_high",
    plane: "Connections",
    howToVerify:
      "Compare this role's active connections in pg_stat_activity against its limit - it should sit well below.",
    whyItMatters:
      "This role is close to its own connection ceiling; hitting it fails that role's queries while the rest of the DB looks healthy - a silent, hard-to-diagnose partial outage.",
    remediation:
      "Pool this role's connections through Supavisor, or raise its ceiling with ALTER ROLE <role> CONNECTION LIMIT <n> if the load is legitimate.",
    docUrl: "https://supabase.com/docs/guides/database/connecting-to-postgres",
    refs: [
      {
        tier: "fix",
        label: "Supabase connection management",
        url: "https://supabase.com/docs/guides/database/connection-management",
      },
    ],
    reviewed: R,
  },
  pooler_clients_waiting: {
    id: "pooler_clients_waiting",
    plane: "Connections",
    howToVerify:
      "Watch the pooler's clients-waiting metric - it should return to about zero after tuning pool size or transaction length.",
    whyItMatters:
      "Clients queued for a pooler slot wait before any query even runs, adding latency the DB-side metrics never show. Sustained queueing is a capacity signal.",
    remediation:
      'Increase the Supavisor pool size, shorten transactions, or lower client connection_limit so slots free up faster. UI: Database Settings > Connection pooling (/dashboard/project/_/database/settings). API: PATCH /v1/projects/{ref}/config/database/pooler with {"default_pool_size": N}.',
    docUrl: "https://supabase.com/docs/guides/database/connection-management",
    refs: [
      {
        tier: "mechanism",
        label: "Supavisor",
        url: "https://supabase.com/docs/guides/database/supavisor",
      },
    ],
    reviewed: R,
  },

  // --- Vacuum, bloat, txid ---
  autovacuum_overdue: {
    id: "autovacuum_overdue",
    plane: "Vacuum",
    howToVerify:
      "Check pg_stat_user_tables.n_dead_tup and last_autovacuum - dead tuples should fall after autovacuum runs.",
    whyItMatters:
      "Dead tuples past the autovacuum threshold accumulate as bloat: tables and indexes grow, cache hit drops, scans slow, and disk fills with dead space you pay for.",
    remediation:
      "Lower autovacuum_vacuum_scale_factor for the table (e.g. 0.05 on big tables) so autovacuum fires sooner, and clear any long-running txn pinning the xmin horizon - dead tuples are past the trigger.",
    docUrl: "https://supabase.com/blog/postgres-bloat",
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL routine vacuuming",
        url: `${PG}routine-vacuuming.html`,
      },
    ],
    reviewed: R,
  },
  table_bloat: {
    id: "table_bloat",
    plane: "Vacuum",
    howToVerify:
      "Re-run the bloat estimate (supabase inspect db bloat) - the table's waste should drop after pg_repack.",
    whyItMatters:
      "Reclaimable bloat is disk you pay for that holds no live data, and bloated tables/indexes slow scans and lower cache efficiency across the board.",
    remediation:
      "Reclaim online with pg_repack (brief final lock); VACUUM FULL needs an exclusive lock throughout. Run when no long-running transactions are open. Plain VACUUM only helps while the table has dead tuples (n_dead_tup in the evidence): with ~0 dead tuples the waste is free space inside the file plus any dropped-column bytes (DROP COLUMN does not rewrite the table), and only a rewrite gives it back.",
    docUrl: "https://supabase.com/blog/postgres-bloat",
    refs: [
      { tier: "fix", label: "Supabase pg_repack", url: SB_PG_REPACK },
      {
        tier: "mechanism",
        label: "PostgreSQL routine vacuuming",
        url: `${PG}routine-vacuuming.html`,
      },
      {
        tier: "mechanism",
        label: "ALTER TABLE: DROP COLUMN does not reclaim space",
        url: `${PG}sql-altertable.html`,
      },
    ],
    reviewed: R,
  },
  storage_concentration: {
    id: "storage_concentration",
    plane: "Storage",
    howToVerify:
      "Confirm with pg_total_relation_size on the named table; the share of pg_database_size should match.",
    whyItMatters:
      "One or two tables usually account for most of the disk you pay for. Knowing which - and how much of it is indexes vs heap - is where capacity work (archival, partitioning, dropping indexes, reclaiming bloat) pays off most.",
    remediation:
      "Attribution, not a defect: this is where the disk goes. If it is growing, consider archiving cold rows, partitioning by time, dropping unused indexes on it, or reclaiming bloat (pg_repack) before sizing up.",
    docUrl: "https://supabase.com/docs/guides/platform/database-size",
    reviewed: R,
  },
  index_heavy_table: {
    id: "index_heavy_table",
    plane: "Storage",
    howToVerify:
      "Compare pg_indexes_size(relid) to pg_total_relation_size(relid) for the table; cross-check the unused-index list for candidates to drop.",
    whyItMatters:
      "When indexes rival or exceed the heap they can dominate disk and add write amplification on every insert/update. Some are load-bearing; unused or redundant ones are pure cost.",
    remediation:
      "Review this table's indexes against the unused-index list and query patterns; drop the ones no query uses (each is disk + write overhead), and de-duplicate overlapping ones.",
    docUrl: "https://supabase.com/docs/guides/database/query-optimization",
    reviewed: R,
  },
  multixact_wraparound: {
    id: "multixact_wraparound",
    plane: "Vacuum",
    sql: "-- find the oldest table by multixact age, then freeze it:\nSELECT relname, mxid_age(relminmxid) FROM pg_class WHERE relkind='r' ORDER BY mxid_age(relminmxid) DESC LIMIT 5;\nVACUUM (FREEZE, VERBOSE) <schema>.<table>;",
    howToVerify:
      "Check mxid_age(relminmxid) on the oldest table - it should fall well below the 2B ceiling after a freeze vacuum.",
    whyItMatters:
      "Multixact IDs have their OWN ~2B ceiling, separate from transaction IDs, consumed by heavy row-level locking (SELECT FOR SHARE/UPDATE, FK checks). At the limit Postgres halts writes exactly like xid wraparound - and a table can be healthy on xid age yet aging fast on mxid, so it is a distinct thing to watch.",
    remediation:
      "Freeze the oldest tables by mxid_age(relminmxid) with VACUUM (FREEZE). If mxid age climbs fast, reduce row-lock contention (long-held SELECT FOR UPDATE, unindexed FKs forcing wide locks) and tune autovacuum_multixact_freeze_max_age.",
    docUrl:
      "https://www.postgresql.org/docs/current/routine-vacuuming.html#VACUUM-FOR-MULTIXACT-WRAPAROUND",
    reviewed: R,
  },
  multixact_slru_misses: {
    id: "multixact_slru_misses",
    plane: "Vacuum",
    sql: "-- the counters this card reads (cumulative since stats_reset; rows are MultiXactMember / MultiXactOffset on PG15-16, multixact_member / multixact_offset on PG17+):\nSELECT name, blks_hit, blks_read, blks_zeroed, stats_reset FROM pg_stat_slru WHERE name ILIKE 'multixact%';\n-- PG17+: backends waiting on the caches (LWLock wait events MultiXactMemberBuffer / MultiXactOffsetBuffer), and on the heap page content lock the lab saw most of the waits on (BufferContent):\nSELECT wait_event, count(*) FROM pg_stat_activity WHERE wait_event LIKE 'MultiXact%' OR wait_event = 'BufferContent' GROUP BY 1;\n-- foreign-key parent tables that are also UPDATEd (the candidates line; counters since the stats reset):\nSELECT pc.oid::regclass AS parent, count(DISTINCT con.conrelid) AS child_tables, s.n_tup_upd FROM pg_constraint con JOIN pg_class pc ON pc.oid = con.confrelid JOIN pg_stat_user_tables s ON s.relid = pc.oid WHERE con.contype = 'f' GROUP BY 1, s.n_tup_upd ORDER BY s.n_tup_upd DESC LIMIT 10;\n-- which MultiXacts exist and who holds them (members of one id):\nSELECT * FROM pg_get_multixact_members('<multixact id>'::xid);",
    howToVerify:
      "Reset the counters (superuser or granted EXECUTE): pg_stat_reset_slru('MultiXactMember') and ('MultiXactOffset') on PG15-16, pg_stat_reset_slru('multixact_member') and ('multixact_offset') or pg_stat_reset_shared('slru') on PG17+ (an unrecognised name silently resets the 'other' row instead, so use the spelling of your version), run a normal stretch of workload, and read pg_stat_slru again: blks_read / (blks_read + blks_hit) per MultiXact row. Sample pg_stat_activity a few times at the busy hour: on PG17+ the wait events MultiXactMemberBuffer and MultiXactOffsetBuffer name backends waiting on these caches, and many backends on LWLock:BufferContent at the same time point at queueing on a hot row's page. After the workload change (the UPDATE moved off the share-locked row, more parent rows, or the cache sizes raised), blks_read per day, the ratio and the BufferContent share should fall.",
    whyItMatters:
      "A MultiXact ID replaces the xmax of a row that more than one transaction locks at once (postgres routine-vacuuming: 'whenever there is more than one transaction concurrently locking a row'); the member list lives in pg_multixact and is read through two small SLRU caches, offsets and members, and pg_stat_slru counts the pages read from the files. What the misses cost was measured in a lab reproduction (local Docker, PG15 and PG17, 64 concurrent clients, no managed project): creating MultiXacts alone was cheap, 140,000 to 320,000 a minute with no member-cache reads. The penalty came from a row that many transactions share-lock and that is also UPDATEd. Foreign-key child inserts take FOR KEY SHARE on the parent row, and a non-key UPDATE of that same parent row then made batches run 2.6 to 4 times slower at the median than the same load without the foreign key, with about 93% of active backends waiting on LWLock:BufferContent (the heap page's content lock) and 1% to 24% on the MultiXact SLRU waits. The cliff sat between 32 and 64 concurrent clients, with no penalty at 32 (one VM; where it starts on other hardware was not checked). A high miss ratio at a high read rate is the visible part of that pattern, and the counters cannot say how much of the latency the reads cost: with the reads removed most of the penalty stayed. Savepoints did not create extra MultiXacts (one per locking transaction either way); each added a subtransaction-cache hit. The pattern also ages relminmxid (multixact_wraparound). The counters cannot say whether the misses come from MultiXacts being created faster than the pages roll over or from old MultiXacts that rows still reference; the creation estimate and the relminmxid age in the evidence point at which.",
    remediation:
      "First find the rows that many transactions share-lock and that are also UPDATEd; the evidence lists foreign-key parent tables with a high UPDATE rate as candidates. The pattern measured in a lab reproduction is a foreign key to a parent row that child inserts share-lock (FOR KEY SHARE, ri_triggers.c) while the same parent row is UPDATEd (a counter, a last-seen timestamp, a status column). Changes that worked there, each roughly halving batch time to the no-lock level: move the frequently updated columns to a side table, so the UPDATE no longer touches the row the foreign key locks; spread the load over more parent rows (16 instead of 1); or drop the foreign key where the integrity check is not needed. Updating less often did not help: one transaction in 100 running the UPDATE was already enough at 64 clients. Batching child rows into one transaction already gives one MultiXact per locking transaction however many rows it inserts (the lab baseline was batched), so it does not fix this on its own. Explicit SELECT ... FOR SHARE on rows that are also updated is a different failure, the UPDATE waiting behind every share holder (updater p95 4.5 s in the lab); a plain read or FOR KEY SHARE does not block a non-key UPDATE (postgres explicit-locking). VACUUM FREEZE on the oldest tables (autovacuum_multixact_freeze_max_age) replaces old MultiXact IDs, so fewer old ones are looked up. Raising the caches is a partial measure: on PG17+ multixact_member_buffers (default 32 pages) and multixact_offset_buffers (default 16) are server-start settings, and 16 times the defaults removed the member-cache reads in 15 of 15 lab runs but recovered only about 15 to 20% of the median latency; on a managed platform ask the provider or support whether they can be raised for this project, and on PG16 and earlier the sizes are fixed.",
    docUrl: `${PG}routine-vacuuming.html#VACUUM-FOR-MULTIXACT-WRAPAROUND`,
    refs: [
      {
        tier: "mechanism",
        label: "pg_stat_slru view",
        url: `${PG}monitoring-stats.html#MONITORING-PG-STAT-SLRU-VIEW`,
      },
      {
        tier: "fix",
        label: "multixact_member_buffers / multixact_offset_buffers (PG17+)",
        url: `${PG}runtime-config-resource.html#GUC-MULTIXACT-MEMBER-BUFFERS`,
      },
    ],
    reviewed: R,
  },
  never_autovacuumed: {
    id: "never_autovacuumed",
    plane: "Vacuum",
    sql: "VACUUM (ANALYZE, VERBOSE) <schema>.<table>;",
    howToVerify:
      "After a manual VACUUM ANALYZE, confirm pg_stat_user_tables.last_vacuum / last_analyze are set and the planner has fresh row estimates.",
    whyItMatters:
      "A table with no vacuum on record has had no visibility map or statistics maintenance for as long as the cumulative-stats window reaches (a stats reset - unclean restart, recovery, explicit reset - clears every vacuum timestamp, so 'on record' is bounded by that window, not the table's lifetime): index-only scans cannot skip heap fetches, and the planner costs queries off stale/absent estimates - both silently slow. It usually means the table only ever grows (insert-only) so the dead-tuple trigger never fires, while analyze still matters.",
    remediation:
      "Run VACUUM (ANALYZE) once to seed the visibility map + stats. For insert-only tables, set autovacuum_vacuum_insert_scale_factor / _threshold so autovacuum maintains them going forward.",
    docUrl: "https://www.postgresql.org/docs/current/routine-vacuuming.html",
    reviewed: R,
  },
  fk_unindexed: {
    id: "fk_unindexed",
    plane: "Query",
    sql: "CREATE INDEX CONCURRENTLY ON <schema>.<child_table> (<fk_columns>);",
    howToVerify:
      "After indexing, a parent DELETE/UPDATE should use an index scan on the child (EXPLAIN ANALYZE) instead of a seq scan, and lock contention drops.",
    whyItMatters:
      "A foreign key with no index on its referencing columns forces a full sequential scan of the child table on every parent UPDATE/DELETE (to find referencing rows), and takes wider locks - so cascades are slow and contention spikes as the child grows. Postgres does NOT auto-create this index (unlike the one for a PRIMARY KEY).",
    remediation:
      "Add a btree index on the FK's referencing columns (leading columns matching the constraint) with CREATE INDEX CONCURRENTLY. This is the single most common missing-index class.",
    docUrl: "https://supabase.com/docs/guides/database/query-optimization",
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL foreign keys",
        url: "https://www.postgresql.org/docs/current/ddl-constraints.html#DDL-CONSTRAINTS-FK",
      },
    ],
    reviewed: R,
  },
  invalid_index: {
    id: "invalid_index",
    plane: "Query",
    sql: "-- rebuild it (drop the failed one, recreate concurrently):\nDROP INDEX CONCURRENTLY IF EXISTS <schema>.<index>;\nCREATE INDEX CONCURRENTLY ...;",
    howToVerify:
      "Confirm pg_index.indisvalid is true for the rebuilt index (\\d+ on the table, or query pg_index) - the planner will then use it.",
    whyItMatters:
      "An invalid or not-ready index is the debris of a CREATE INDEX CONCURRENTLY that failed midway. The planner ignores it, so it gives zero read benefit - yet it is still maintained on every write and occupies disk. It also blocks a clean re-create under the same name.",
    remediation:
      "Drop the invalid index (DROP INDEX CONCURRENTLY) and re-create it. Check why the concurrent build failed (a deadlock, a conflicting long transaction) before retrying.",
    docUrl:
      "https://www.postgresql.org/docs/current/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY",
    reviewed: R,
  },
  visibility_map_low: {
    id: "visibility_map_low",
    plane: "Query",
    sql: "VACUUM (ANALYZE) <schema>.<table>;  -- refreshes the visibility map",
    howToVerify:
      "After VACUUM, check pg_class.relallvisible / relpages climbs, and EXPLAIN shows an Index Only Scan with few/zero Heap Fetches.",
    whyItMatters:
      "The visibility map marks pages where every tuple is visible to all transactions; index-only scans can only skip the heap fetch for those pages. A low all-visible fraction on a big table means index-only scans still hit the heap (slower reads) and signals vacuum is behind on that table. Vacuum maintains the map.",
    remediation:
      "Run VACUUM (ANALYZE) to refresh the visibility map, and tune autovacuum so it keeps up on high-churn tables (lower autovacuum_vacuum_scale_factor). Insert-only tables benefit from autovacuum_vacuum_insert_scale_factor.",
    docUrl: "https://www.postgresql.org/docs/current/indexes-index-only-scans.html",
    reviewed: R,
  },
  public_schema_create: {
    id: "public_schema_create",
    plane: "Config",
    sql: "REVOKE CREATE ON SCHEMA public FROM PUBLIC;",
    howToVerify:
      "Confirm the CREATE grant is gone: \\dn+ public (or check nspacl) should no longer list =UC for PUBLIC.",
    whyItMatters:
      "When the PUBLIC role can CREATE in schema public, any role that can connect can create objects (tables, functions) there - a privilege-escalation and supply-chain surface (a malicious function on the search_path can be invoked by a more-privileged role). Modern Postgres revokes this by default; a database that still grants it is usually older or migrated.",
    remediation:
      "REVOKE CREATE ON SCHEMA public FROM PUBLIC and grant it only to the specific roles that need it. Keep application objects in a dedicated schema owned by the app role.",
    docUrl: "https://www.postgresql.org/docs/current/ddl-schemas.html#DDL-SCHEMAS-PATTERNS",
    reviewed: R,
  },
  privileged_custom_role: {
    id: "privileged_custom_role",
    plane: "Config",
    sql: "-- the roles, with what each can do and the limits it lacks:\nSELECT rolname, rolsuper, rolbypassrls, rolreplication, rolconnlimit FROM pg_roles WHERE rolcanlogin AND (rolsuper OR rolbypassrls OR rolreplication);\n-- drop the attribute the role does not need:\nALTER ROLE <role> NOBYPASSRLS;  -- or NOREPLICATION; NOSUPERUSER needs a superuser\n-- bound what one of its sessions can do (a superuser's connection limit is never enforced):\nALTER ROLE <role> SET statement_timeout = '30s';\nALTER ROLE <role> CONNECTION LIMIT 10;",
    howToVerify:
      "Re-run the report, or run the first query again: the role no longer lists once the attribute is gone. SELECT setconfig FROM pg_db_role_setting WHERE setrole = '<role>'::regrole shows its statement_timeout, and rolconnlimit in pg_roles its connection limit (-1 is no limit).",
    whyItMatters:
      "SUPERUSER bypasses every permission check, BYPASSRLS ignores every row-level security policy, and REPLICATION lets the role start streaming replication. A session as such a role reads and writes tables that RLS was written to protect, so the credential is worth far more to an attacker than an ordinary app role, and a bug or a runaway query in it is not bounded by a policy, a statement_timeout or a connection limit unless one was set on the role. The finding lists the attribute and the limits the role lacks; it cannot tell whether the role needs the attribute (a migration or ETL role often does).",
    remediation:
      "Drop the attribute the role does not need (NOBYPASSRLS, NOREPLICATION; a superuser needs another superuser to lose the attribute) and give the access it was granted for through RLS policies and grants instead. For a role that keeps the attribute, set a role-level statement_timeout and a connection limit (a superuser's connection limit is never enforced, so a superuser is bounded only by statement_timeout) and keep its credential out of client code.",
    docUrl: "https://supabase.com/docs/guides/database/postgres/roles",
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL: role attributes (SUPERUSER, BYPASSRLS, REPLICATION)",
        url: `${PG}role-attributes.html`,
      },
      {
        tier: "mechanism",
        label: "PostgreSQL: CREATE ROLE, CONNECTION LIMIT",
        url: `${PG}sql-createrole.html`,
      },
    ],
    reviewed: R,
  },
  cron_job_unusual_owner: {
    id: "cron_job_unusual_owner",
    plane: "Config",
    sql: "-- who each job runs as:\nSELECT jobid, jobname, username, active FROM cron.job ORDER BY jobid;\n-- cron.alter_job(..., username => ...) needs a superuser; otherwise schedule the job as the intended role and unschedule the old one as its owner:\nSELECT cron.unschedule(<jobid>);",
    howToVerify:
      "SELECT jobid, jobname, username FROM cron.job: the job lists the role you intended. cron.job is row-level secured, so run it as postgres (or another role with BYPASSRLS) to see every owner.",
    whyItMatters:
      "pg_cron executes a job in the database with the permissions of the role in cron.job.username (pg_cron README). A job owned by an application or reporting role runs with that role's grants, and one owned by a role that was later widened or whose credential leaked keeps running with them. The finding lists jobid, jobname and owner; whether the owner is intended is not in the data, so it grades low.",
    remediation:
      "Confirm each listed job should run as that role. If not, reschedule it as the intended role (cron.alter_job with a new username needs a superuser) and unschedule the old job. Keep job owners to the roles that need the privileges, and give a job's role only what its command touches.",
    docUrl: "https://supabase.com/docs/guides/database/extensions/pg_cron",
    refs: [
      {
        tier: "mechanism",
        label: "pg_cron: jobs run with the permissions of the current user",
        url: "https://github.com/citusdata/pg_cron",
      },
    ],
    reviewed: R,
  },
  extension_table_anon_writable: {
    id: "extension_table_anon_writable",
    plane: "Config",
    sql: "-- who granted anon its write privileges (a REVOKE only removes grants made by the role that runs it):\nSELECT pg_get_userbyid(a.grantor) AS grantor, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee, a.privilege_type\nFROM pg_class c, aclexplode(c.relacl) a\nWHERE c.oid = '<schema>.<table>'::regclass AND a.grantee IN (0, 'anon'::regrole::oid);\n-- run as the grantor (or, for a superuser, any role: it acts as the owner):\nREVOKE ALL ON TABLE <schema>.<table> FROM anon, authenticated, PUBLIC;\n-- GraphQL route only: pg_graphql lists a schema anon can USE (the schema's owner can close it):\nSELECT has_schema_privilege('anon', '<schema>', 'USAGE');\nREVOKE USAGE ON SCHEMA <schema> FROM anon, authenticated;",
    howToVerify:
      "SELECT has_table_privilege('anon', '<schema>.<table>', 'INSERT, UPDATE, DELETE, TRUNCATE') returns false. A REVOKE that changed nothing prints 'no privileges could be revoked' (check the grantor with the first query) and leaves the result true. For the GraphQL route, has_schema_privilege('anon', '<schema>', 'USAGE') returns false once the schema grant is revoked, and a GraphQL request for the table answers 'Unknown field'. Re-run the report: the table no longer lists.",
    whyItMatters:
      "PostgREST serves every table in an exposed schema at /rest/v1/<name>; with RLS off, the table's grants alone decide what the publishable key can do, so INSERT, UPDATE or DELETE for anon means anyone holding that key can change the table. pg_graphql is a second route: it lists the tables of every schema the role can USE that is on the request's search_path (through PostgREST, db_extra_search_path) and builds insert, update and delete mutations from the role's privileges for each table that has a primary key and a column the role can SELECT, whether or not PostgREST exposes the schema. So a table can be written over /graphql/v1 while /rest/v1 answers 406 for its schema (measured on supabase/postgres 17.11.0.018 with pg_graphql 1.6.2 and PostgREST v14.18: PostGIS moved to the extensions schema by the docs' route kept anon at INSERT, UPDATE, DELETE and TRUNCATE on extensions.spatial_ref_sys; the REST write answered 406 PGRST106 and a GraphQL insert answered affectedCount 1; with db-extra-search-path = public the same insert did not reach the table). An extension's tables are created with the creating role's default privileges and are owned by that role, so they land in the schema with grants nobody on the project chose, and enabling RLS needs the table's owner (ALTER TABLE: 'must be owner'). The advisor's rls_disabled_in_public lint reports such a table as RLS-off while it is in public; this finding adds the write privileges, the extension, the grantor and the route.",
    remediation:
      "Revoke anon, authenticated and PUBLIC on the table as the role that granted them (the evidence names the grantor; on a managed platform it can be a platform role, and a REVOKE run as postgres then changes nothing). If you cannot act as the grantor, keep the extension's tables out of the Data API: create extensions in a schema PostgREST does not expose (the Supabase extensions guide recommends this for restricting access), and if pg_graphql is installed also close that schema to it: REVOKE USAGE ON SCHEMA <schema> FROM anon, authenticated (the postgres role owns the extensions schema) makes pg_graphql list nothing from it. The cost, measured on the same image: anon and authenticated then get 42501 'permission denied for schema' on direct calls to functions in that schema, including through functions that call them, while a column default that calls one kept working at insert time. Taking the schema out of the project's db_extra_search_path also hides it from pg_graphql (a GraphQL insert no longer reached the table in a test) but changes how unqualified names resolve in API requests, which was not measured. ALTER EXTENSION ... SET SCHEMA works only for relocatable extensions (PostGIS is not); otherwise it means DROP EXTENSION and CREATE EXTENSION ... SCHEMA, which removes the extension's objects (CASCADE also removes dependents), so check dependents first. Relocating PostGIS by the docs' route (run as supabase_admin) kept anon's privileges on spatial_ref_sys, so the move alone does not close either route.",
    docUrl: "https://supabase.com/docs/guides/api/securing-your-api",
    refs: [
      {
        tier: "fix",
        label: "Supabase: extensions and the schema they are installed in",
        url: "https://supabase.com/docs/guides/database/extensions",
      },
      {
        tier: "mechanism",
        label:
          "PostgreSQL: REVOKE (a user can only revoke privileges granted directly by that user)",
        url: `${PG}sql-revoke.html`,
      },
      {
        tier: "mechanism",
        label: "PostgreSQL: pg_depend (DEPENDENCY_EXTENSION, 'e')",
        url: `${PG}catalog-pg-depend.html`,
      },
      {
        tier: "mechanism",
        label: "pg_graphql: table and column visibility follow the role's privileges",
        url: "https://supabase.github.io/pg_graphql/security/",
      },
      {
        tier: "mechanism",
        label:
          "pg_graphql 1.6.2 load_sql_context.sql: schemas the role can USE on the search path, relkind r/v/m/f",
        url: "https://github.com/supabase/pg_graphql/blob/v1.6.2/sql/load_sql_context.sql",
      },
    ],
    reviewed: R,
  },
  rpc_raises_serialization_failure: {
    id: "rpc_raises_serialization_failure",
    plane: "Connections",
    sql: "-- is a loop running now? the rollback counter climbs by hundreds per second while it runs (read twice, a few seconds apart):\nSELECT xact_commit, xact_rollback FROM pg_stat_database WHERE datname = current_database();\n-- the request's backend (it alternates between active and idle in transaction; the client leaving does not end it):\nSELECT pid, state, now() - backend_start AS age, left(query, 120) AS query\nFROM pg_stat_activity WHERE usename = 'authenticator' AND query ILIKE '%<function name>%';\nSELECT pg_terminate_backend(<pid>);\n-- the fix, inside the function: a code PostgREST answers once (HTTP 409 here) instead of 40001:\nRAISE SQLSTATE 'PT409' USING message = 'try again', detail = '<what conflicted>';",
    howToVerify:
      "Call the function once: it answers at once with the new status (PT409 answers HTTP 409; P0001 answers 400) instead of hanging. Read pg_stat_database.xact_rollback twice a few seconds apart while it is called: it no longer climbs by hundreds per second. Re-run the report: the function is no longer listed.",
    whyItMatters:
      "PostgREST runs each request in a transaction that its database library (hasql-transaction 1.0.1.4, in the 12.2.12, 13.0.8 and 14.18 builds tested) re-runs whenever the server answers SQLSTATE 40001, with no attempt limit and no pause. That suits a genuine serialization conflict, which ends when the other transaction finishes. A function that raises 40001 itself conflicts with nothing, so the retry never ends: on local builds of 12.2.12, 13.0.8 and 14.18 the caller got no answer, and the loop outlived the client and the role's statement_timeout (the timer restarts with each attempt) until the backend was terminated or PostgREST stopped. The database pays for it. Every failed attempt writes about 957 bytes to the Postgres log (2.1 to 3.1 MB per second while it runs), and each loop holds a PostgREST pool connection, so a few looping calls whose clients left can exhaust the pool and make unrelated requests answer 504 PGRST003 (a pool of 2 in the test). If the function takes FOR SHARE or FOR KEY SHARE row locks that another transaction also holds, every attempt creates one MultiXactId (7,139 to 7,733 per second in the test, none for a lone caller), which moves the database toward autovacuum_multixact_freeze_max_age (400 million by default, about 0.6 days at that rate; computed, the limit itself was not run). PostgREST 16.0 removed the retry (pull request 4222): the same call answers HTTP 500 with code 40001 once.",
    remediation:
      "Raise a different SQLSTATE for a business 'try again': P0001 (what RAISE EXCEPTION uses by default, HTTP 400) or a custom PTxyz code, which PostgREST answers with HTTP status xyz (RAISE SQLSTATE 'PT409' USING message = '...' answers 409), or catch the condition and return a result. P0001, PT402 and PT409 (raised from a catch block) each answered once on PostgREST 12.2.12 to 16.6 in the test. Keep 40001 only for a genuine serialization conflict from SERIALIZABLE or REPEATABLE READ work, which is retried and ends when the conflict clears (from 16.0 it reaches the client as HTTP 500 code 40001 and the client retries). Upgrading PostgREST does not make a deliberate 40001 right: it turns the loop into an HTTP 500. A loop already running ends only when its backend is terminated (pg_terminate_backend) or PostgREST stops; the client leaving, or the role's statement_timeout, does not end it.",
    docUrl: "https://docs.postgrest.org/en/stable/references/errors.html",
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL: PL/pgSQL errors and messages (RAISE, ERRCODE)",
        url: `${PG}plpgsql-errors-and-messages.html`,
      },
      {
        tier: "mechanism",
        label: "PostgreSQL: error codes (40001 serialization_failure)",
        url: `${PG}errcodes-appendix.html`,
      },
      {
        tier: "mechanism",
        label: "PostgREST issue 3673: unbounded retry of 40001",
        url: "https://github.com/PostgREST/postgrest/issues/3673",
      },
      {
        tier: "mechanism",
        label: "PostgREST v16.0 release notes (retry on 40001 removed)",
        url: "https://github.com/PostgREST/postgrest/releases/tag/v16.0",
      },
    ],
    reviewed: R,
  },
  data_api_exposed_surface: {
    id: "data_api_exposed_surface",
    plane: "Config",
    sql: "-- per relation in an exposed schema: has_table_privilege('anon' | 'authenticated', <relation>, 'SELECT' | 'INSERT, UPDATE, DELETE')\nREVOKE ALL ON TABLE <schema>.<table> FROM anon, authenticated;  -- for each relation the app does not call through the Data API",
    howToVerify:
      "Re-run the report: the relation count drops. A revoked table answers 401 (anon) or 403 (authenticated) with 42501 instead of rows.",
    whyItMatters:
      "Every relation the anon or authenticated role can read or write in a schema PostgREST exposes is a public HTTP endpoint at /rest/v1/<name>; only grants and RLS stand between it and any holder of the publishable key. Older projects grant anon and authenticated full privileges on every new table in public by default, so the surface grows with each migration unless someone revokes it.",
    remediation:
      "Keep the list to what the app calls: revoke anon and authenticated on the rest, or move internal tables to a schema that is not exposed. Turn off 'Automatically expose new tables' in the Data API settings so new tables start unexposed, and keep RLS on every exposed table.",
    docUrl: "https://supabase.com/docs/guides/api/securing-your-api",
    changelogUrl:
      "https://supabase.com/changelog/45329-breaking-change-tables-not-exposed-to-data-and-graphql-api-automatically",
    reviewed: R,
  },
  data_api_exposed_unused: {
    id: "data_api_exposed_unused",
    plane: "Config",
    sql: "REVOKE ALL ON TABLE <schema>.<table> FROM anon, authenticated;\n-- or: ALTER TABLE <schema>.<table> SET SCHEMA private;  -- a schema not in the exposed list",
    howToVerify:
      "Watch the app for a week after the revoke: a client that did use the table gets 401/403 with 42501 and the hint naming the missing grant. Re-run the report: the relation leaves both lists.",
    whyItMatters:
      "A relation that no client reached through the Data API in the window keeps its grants for nothing: the grant is attack surface with no user. Unused exposed tables are usually internal (audit, staging, job state) and the most likely to have no or weak RLS.",
    remediation:
      "Confirm the table is not called through the Data API (GraphQL, server code with service_role over REST, a monthly job), then revoke anon and authenticated or move it to a schema PostgREST does not expose. The window is the plan's log retention, at most the queried days.",
    docUrl: "https://supabase.com/docs/guides/api/securing-your-api",
    reviewed: R,
  },
  data_api_name_probes: {
    id: "data_api_name_probes",
    plane: "Config",
    sql: "-- in the dashboard Logs Explorer, over the same window:\nselect log_attributes['request.path'] as path, log_attributes['request.headers.cf_connecting_ip'] as ip, log_attributes['response.status_code'] as status, count() as n\nfrom logs where source = 'edge_logs' and log_attributes['request.path'] like '/rest/v1/%'\n  and toInt32OrZero(log_attributes['response.status_code']) >= 400\ngroup by path, ip, status order by n desc limit 100;",
    howToVerify:
      "Run the Logs Explorer query: the client addresses behind the 4xx-only names show whether this is one scanner or a misconfigured app.",
    whyItMatters:
      "PostgREST answers 401/403 (42501) for a relation that exists but the caller may not use, and 404 (PGRST205) for one that does not exist, so a caller who lists names learns which tables a project has even when every grant is revoked. Many names that only ever got errors read as enumeration with the publishable key.",
    remediation:
      "Move tables that must stay secret out of the exposed schemas: a relation in a schema PostgREST does not expose answers 404 like a missing one. Block the client addresses with network restrictions or a pre-request function if the probing continues.",
    docUrl: "https://docs.postgrest.org/en/stable/references/errors.html",
    reviewed: R,
  },
  wal_heavy_statement: {
    id: "wal_heavy_statement",
    plane: "Query",
    howToVerify:
      "After batching / reducing the write, confirm the statement's share of pg_stat_statements.wal_bytes drops on the next window.",
    whyItMatters:
      "A single statement generating a large share of all WAL drives replication lag, backup/PITR size, and pg_wal growth on the data volume - a capacity and durability cost, not just a latency one. Full-page writes after a checkpoint and wide UPDATEs are common causes.",
    remediation:
      "Reduce write volume for the hot statement: batch or debounce high-frequency updates, avoid rewriting unchanged columns, and consider HOT-update-friendly fill factor. For bulk loads, group into fewer larger transactions.",
    docUrl: "https://www.postgresql.org/docs/current/wal-configuration.html",
    reviewed: R,
  },
  low_hot_update_ratio: {
    id: "low_hot_update_ratio",
    plane: "Vacuum",
    sql: "-- inspect the HOT ratio + fillfactor for the table:\nSELECT relname, n_tup_upd, n_tup_hot_upd,\n  round(100.0*n_tup_hot_upd/nullif(n_tup_upd,0),1) AS hot_pct\nFROM pg_stat_user_tables WHERE relname='<table>';\n-- if pages are simply full (write-heavy table only), reserve in-page room:\nALTER TABLE <schema>.<table> SET (fillfactor=90);",
    howToVerify:
      "Reset the table's counters with pg_stat_reset_single_table_counters('<schema>.<table>'::regclass), let the workload run, then re-check n_tup_hot_upd / n_tup_upd in pg_stat_user_tables - the HOT-update ratio should climb toward the workload's ceiling.",
    whyItMatters:
      "A high-update table where few updates are HOT (heap-only tuple) pays twice: every non-HOT update adds a fresh entry to EVERY index on the table - even indexes whose columns did not change, because the new row version lands at a new heap location each index must point to (index write-amplification and index bloat) - and leaves a dead heap tuple for vacuum to reclaim. Postgres can only skip that index work (HOT) when BOTH conditions hold: no updated column is covered by a non-summarizing index (a BRIN index does not block HOT), AND the page has free room for the new row version. The result is more WAL, more bloat, and heavier autovacuum on exactly the tables that churn the most.",
    remediation:
      "Attribution, not a blind fix - identify which HOT condition is failing. If a frequently-updated column is covered by a B-tree/hash index (a summarizing BRIN index does not block HOT), weigh that index's read value against its per-update write cost and drop it if it is low-value. If instead the pages are just full (default fillfactor 100 on a write-heavy table), reserve in-page room: ALTER TABLE <schema>.<table> SET (fillfactor=90). The new fillfactor applies to pages written from then on and HOT recovers as rows migrate; run VACUUM FULL or pg_repack once only if you want it applied to existing rows immediately. Leave read-mostly tables at 100.",
    docUrl: "https://www.postgresql.org/docs/current/storage-hot.html",
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL: fillfactor storage parameter",
        url: "https://www.postgresql.org/docs/current/sql-createtable.html",
      },
    ],
    reviewed: R,
  },
  table_write_churn: {
    id: "table_write_churn",
    plane: "Vacuum",
    sql: "-- writes per live row for one table (counters are cumulative since the stats reset):\nSELECT n_live_tup, n_tup_ins, n_tup_upd, n_tup_hot_upd, n_tup_del,\n  round((n_tup_ins + n_tup_upd + n_tup_del)::numeric / greatest(n_live_tup, 1), 1) AS writes_per_row\nFROM pg_stat_user_tables WHERE relid = '<schema>.<table>'::regclass;\n-- find the writer: which statements write this table\nSELECT calls, rows, left(query, 120) FROM pg_stat_statements WHERE query ILIKE '%<table>%' ORDER BY calls DESC LIMIT 10;",
    howToVerify:
      "Reset the table's counters with pg_stat_reset_single_table_counters('<schema>.<table>'::regclass), run a normal day of workload, and read n_tup_ins, n_tup_upd and n_tup_del again: writes per live row per day should fall to the table's real change rate. With no-op upserts fixed, n_tup_upd should drop while the row count stays the same.",
    whyItMatters:
      "Postgres compares nothing before an UPDATE or an upsert: a row re-sent with the same values is written again as a new row version, with WAL, new index entries (unless the update is HOT) and a dead tuple for vacuum. A table whose rows are each written many times a day is paying that on every pass, which shows as WAL volume, autovacuum load and write I/O with no change in the data. low_hot_update_ratio does not see it, because mostly-HOT updates still rewrite the row. The pattern in the data this rule was written from was a client re-sending already-stored rows every few minutes, and a refresh that deleted and re-inserted a million rows on every run.",
    remediation:
      "Find the writer (pg_stat_statements for statements naming the table, or the app's sync job) and stop it re-sending unchanged rows: filter the batch against the table before the write, add IS DISTINCT FROM to the ON CONFLICT DO UPDATE ... WHERE clause (which still locks every row), or install a BEFORE UPDATE trigger that returns NULL for unchanged rows (suppress_redundant_updates_trigger() for a plain row). For delete-and-reinsert refreshes, apply only the difference. Legitimate churn (counters, heartbeats, queues) belongs in a small table, not next to bulk data.",
    docUrl: "https://erfi.dev/reference/postgres-redundant-writes/",
    refs: [
      {
        tier: "mechanism",
        label: "INSERT ... ON CONFLICT: DO UPDATE locks every conflicting row",
        url: `${PG}sql-insert.html`,
      },
      {
        tier: "mechanism",
        label: "suppress_redundant_updates_trigger()",
        url: `${PG}functions-trigger.html`,
      },
    ],
    reviewed: R,
  },
  lock_table_headroom: {
    id: "lock_table_headroom",
    plane: "Config",
    sql: "-- the settings behind the nominal slot count (pg_settings.context 'postmaster' = restart needed):\nSELECT name, setting, context FROM pg_settings\nWHERE name IN ('max_locks_per_transaction','max_connections','max_prepared_transactions',\n  'max_worker_processes','max_wal_senders','autovacuum_max_workers','autovacuum_worker_slots');\n-- relations in the schema an operation would lock (indexes, sequences, TOAST tables come on top of the tables):\nSELECT c.relkind, count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace\nWHERE n.nspname = '<schema>' GROUP BY 1;\n-- locks the current transaction holds so far (run inside the operation's transaction):\nSELECT locktype, mode, count(*) FROM pg_locks WHERE pid = pg_backend_pid() GROUP BY 1, 2;",
    howToVerify:
      "After the setting is raised and the server restarted, SHOW max_locks_per_transaction returns the new value and the report's nominal slot count rises by the same factor. Rehearse the operation on a copy (or re-run it): it completes, and the server log has no new 'out of shared memory' line with the max_locks_per_transaction hint.",
    whyItMatters:
      "Every lock a transaction takes lives in one shared-memory table sized at server start from max_locks_per_transaction, max_connections and the other process counts. A transaction may hold more than its share while the whole table has room, so the failures come from single transactions that touch many objects: DROP SCHEMA ... CASCADE or a reset script that drops every table in one transaction, pg_dump (an ACCESS SHARE lock on every dumped table), a pg_restore --single-transaction or psql -1 restore, a script that changes ownership of every table. When the table fills, that statement fails with SQLSTATE 53200 'out of shared memory' and the whole transaction rolls back, usually deep into a maintenance window (a major upgrade, a restore, a reset). The percentage is a ratio to the documented capacity, not a prediction of failure: the real use per table is higher than the relation count (object locks on types, constraints and defaults) and the server accepts somewhat more than nominal before it fails.",
    remediation:
      "Raise max_locks_per_transaction before such an operation: it applies only at server start. On Supabase it is a CLI-only setting that restarts the database: supabase postgres-config update --remote=<project-ref> --experimental --config max_locks_per_transaction=<n> (Owner or Administrator role). Pick n so that n x (MaxBackends + max_prepared_transactions) is about twice the counted relations (the evidence gives the figure). Or split the work into smaller transactions: pg_restore --transaction-size (PostgreSQL 17+ client) instead of --single-transaction, drop or re-own tables in batches of a few hundred, dump one schema at a time (pg_dump -n; separate dumps are not consistent with each other).",
    docUrl: "https://supabase.com/docs/guides/database/custom-postgres-config",
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL: max_locks_per_transaction",
        url: `${PG}runtime-config-locks.html`,
      },
      {
        tier: "mechanism",
        label: "pg_restore --single-transaction and --transaction-size",
        url: `${PG}app-pgrestore.html`,
      },
      {
        tier: "mechanism",
        label: "pg_dump: shared locks on the objects it dumps",
        url: `${PG}app-pgdump.html`,
      },
    ],
    reviewed: R,
  },
  lock_table_exhausted: {
    id: "lock_table_exhausted",
    plane: "Config",
    sql: "-- count the errors per day from the server log (csvlog, jsonlog or stderr), or in the Supabase Logs Explorer:\nselect timestamp, event_message from logs\nwhere source = 'postgres_logs' and event_message ilike '%out of shared memory%'\norder by timestamp desc limit 100;",
    howToVerify:
      "Raise the named setting (restart), re-run the failing operation, and re-scan the log after the next window: no new SQLSTATE 53200 'out of shared memory' line with the max_locks_per_transaction or max_pred_locks_per_transaction hint.",
    whyItMatters:
      "Postgres logged SQLSTATE 53200 'out of shared memory' with the hint to increase max_locks_per_transaction (the regular lock table: one transaction locked more objects than the table had room for, typically a DROP SCHEMA ... CASCADE, a pg_dump, a single-transaction restore or a script touching many tables) or max_pred_locks_per_transaction (the serializable predicate-lock table). The statement and its whole transaction were rolled back. The log carries the time, the role and the pool that ran out; it does not say which statement or how many objects it needed, so the cause of THIS error is the pool, not a particular operation.",
    remediation:
      "Regular lock table: raise max_locks_per_transaction (server start; on Supabase CLI-only with a restart: supabase postgres-config update --remote=<project-ref> --experimental --config max_locks_per_transaction=<n>) or split the operation into smaller transactions. Predicate-lock table: raise max_pred_locks_per_transaction (server start; not in the Supabase CLI parameter list on the custom-config page, so ask support) and shorten or narrow serializable transactions (fewer tables and rows touched per transaction, no long idle serializable sessions), or run the read-mostly ones at a lower isolation level.",
    docUrl: "https://supabase.com/docs/guides/database/custom-postgres-config",
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL: max_locks_per_transaction, max_pred_locks_per_transaction",
        url: `${PG}runtime-config-locks.html`,
      },
    ],
    reviewed: R,
  },
  pred_lock_headroom: {
    id: "pred_lock_headroom",
    plane: "Config",
    sql: "-- predicate locks held right now (SIReadLock), by granularity:\nSELECT locktype, count(*) FROM pg_locks WHERE mode = 'SIReadLock' GROUP BY 1;\n-- isolation defaults at server, database and role level:\nSHOW default_transaction_isolation;\nSELECT setdatabase, setrole, setconfig FROM pg_db_role_setting WHERE setconfig::text LIKE '%default_transaction_isolation%';",
    howToVerify:
      "Re-read pg_locks WHERE mode = 'SIReadLock' under the normal serializable workload: rows and distinct targets stay well under the nominal slots, serialization failures (SQLSTATE 40001) do not rise, and no 'out of shared memory' line names max_pred_locks_per_transaction.",
    whyItMatters:
      "Serializable transactions record what they read as predicate locks (SIReadLock) in a separate fixed-size shared-memory table, sized at server start from max_pred_locks_per_transaction x (MaxBackends + max_prepared_transactions). Locks are kept past commit while overlapping read-write transactions run. As the table fills the server promotes tuple and page locks to whole-relation locks, which raises the rate of serialization failures; when it is full a transaction fails with 53200 'out of shared memory' and the max_pred_locks_per_transaction hint. This is a point-in-time read, so it shows the load at collection, not the peak.",
    remediation:
      "Keep serializable transactions short and narrow (touch fewer tables and rows, avoid long-lived serializable sessions, use READ ONLY transactions where possible), or raise max_pred_locks_per_transaction (server start; not in the Supabase CLI parameter list on the custom-config page, so ask support). max_pred_locks_per_relation and max_pred_locks_per_page (reload) control when locks are promoted.",
    docUrl: "https://www.postgresql.org/docs/current/runtime-config-locks.html",
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL: serializable isolation and predicate locks",
        url: `${PG}transaction-iso.html`,
      },
      {
        tier: "mechanism",
        label: "pg_locks: SIReadLock",
        url: `${PG}view-pg-locks.html`,
      },
    ],
    reviewed: R,
  },
  replica_replay_lag: {
    id: "replica_replay_lag",
    plane: "Replication",
    sql: "-- on the primary (superuser or pg_read_all_stats; other roles see NULL):\nSELECT application_name, state, sync_state, write_lag, flush_lag, replay_lag,\n  pg_wal_lsn_diff(pg_current_wal_lsn(), sent_lsn) AS unsent_bytes,\n  pg_wal_lsn_diff(sent_lsn, flush_lsn) AS unflushed_bytes,\n  pg_wal_lsn_diff(flush_lsn, replay_lsn) AS unreplayed_bytes\nFROM pg_stat_replication;\n-- on the standby: is replay running, and what does the startup process wait on?\nSELECT pg_is_wal_replay_paused(), pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn();\nSELECT wait_event_type, wait_event FROM pg_stat_activity WHERE backend_type = 'startup';",
    howToVerify:
      "Re-read pg_stat_replication on the primary while it is writing: replay_lag should sit at a few seconds or less and the bytes behind near zero. On the standby, pg_stat_database_conflicts and pg_is_wal_replay_paused() rule the two usual replay-side causes in or out.",
    whyItMatters:
      "A query on an asynchronous standby sees the primary as it was replay_lag ago, so every read there is that stale. The WAL the standby has not received is also what a failover would lose, and a standby on a physical replication slot holds back WAL removal on the primary while it lags (the replication slot findings cover that). Lag is a one-sample reading here, so the finding states the signal and the stage it sits in, not a cause.",
    remediation:
      "Use the stage split in the evidence: bytes not yet sent point at the sender or the network (throughput between the nodes), bytes sent but not flushed at the standby's disk, bytes flushed but not replayed at replay on the standby (a long query holding replay back for up to max_standby_streaming_delay, a paused replay, recovery_min_apply_delay, or a replica too small for the primary's write rate). Run pg-analyser with --replica-db-url on the standby to read its own conflicts, pause state and settings.",
    docUrl: `${PG}monitoring-stats.html#MONITORING-PG-STAT-REPLICATION-VIEW`,
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL: hot standby and query conflicts",
        url: `${PG}hot-standby.html`,
      },
    ],
    reviewed: R,
  },
  replica_replay_stalled: {
    id: "replica_replay_stalled",
    plane: "Replication",
    sql: "-- on the standby, twice a few seconds apart:\nSELECT pg_is_wal_replay_paused() AS paused, pg_get_wal_replay_pause_state() AS pause_state,\n  pg_last_wal_receive_lsn() AS received, pg_last_wal_replay_lsn() AS replayed,\n  pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()) AS unreplayed_bytes;\nSELECT wait_event_type, wait_event FROM pg_stat_activity WHERE backend_type = 'startup';\n-- if it was paused on purpose and the cause is gone:\nSELECT pg_wal_replay_resume();",
    howToVerify:
      "Sample pg_last_wal_replay_lsn() on the standby twice a few seconds apart while the primary is writing: it must advance, and received minus replayed must shrink. The startup process wait event should read RecoveryWalStream (waiting for more WAL), not RecoveryPause or RecoveryConflictSnapshot.",
    whyItMatters:
      "A standby whose replay is paused or stuck keeps receiving WAL and applies none of it. Reads on it are frozen at the last replayed commit (a paused hot standby serves one consistent snapshot), the backlog grows with every write on the primary, and a failover has to replay all of it first. The primary still lists the standby as streaming, so nothing on the primary side says anything is wrong. The test is two samples of the replay position against the received position: an idle primary leaves both equal and is not a stall, however old the last replayed commit is.",
    remediation:
      "Paused: find out why before resuming. If a hot-standby setting is lower than the primary's (replica_hot_standby_params_low), raise it and restart the replica, because resuming a replica paused for that reason shuts it down. If the pause was manual and the reason is gone, run pg_wal_replay_resume() on the replica. Not paused: read the startup process wait event; RecoveryConflict means a standby query is holding replay back until max_standby_streaming_delay (or forever when it is -1), so find and end that query or lower the delay.",
    docUrl: `${PG}functions-admin.html#FUNCTIONS-RECOVERY-CONTROL-TABLE`,
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL: hot standby administrator's overview",
        url: `${PG}hot-standby.html#HOT-STANDBY-ADMIN`,
      },
    ],
    reviewed: R,
  },
  replica_recovery_conflicts: {
    id: "replica_recovery_conflicts",
    plane: "Replication",
    sql: "-- on the standby:\nSELECT datname, confl_snapshot, confl_lock, confl_bufferpin, confl_deadlock, confl_tablespace\nFROM pg_stat_database_conflicts WHERE datname = current_database();\nSHOW hot_standby_feedback;\nSHOW max_standby_streaming_delay;\n-- on the primary: standbys whose feedback is holding back VACUUM\nSELECT application_name, backend_xmin, age(backend_xmin) FROM pg_stat_replication WHERE backend_xmin IS NOT NULL;",
    howToVerify:
      "Note the pg_stat_database_conflicts counters (or clear them with pg_stat_reset() on the standby), run the replica workload for a day, and read them again: the counter that rose names the conflict type, and the cancelled queries show as 'canceling statement due to conflict with recovery' in the standby's log and in the client.",
    whyItMatters:
      "Replaying WAL on a hot standby can need something a running query holds: rows an old snapshot can still see, a lock, a buffer pin. The standby waits up to max_standby_streaming_delay (30 s by default), then cancels the query. Each cancel is a failed request for whoever reads on the replica, and the usual fix trades it for something: hot_standby_feedback delays dead-row cleanup on the primary, a longer max_standby_streaming_delay delays replay.",
    remediation:
      "Match the fix to the type that counted. snapshot: set hot_standby_feedback = on on the replica (PostgreSQL: it prevents VACUUM from removing recently-dead rows, so cleanup conflicts do not occur; the price is delayed dead-row cleanup, so possible bloat, on the primary) or raise max_standby_streaming_delay (-1 waits forever, at the cost of replay lag); a standby that connects and disconnects often loses the feedback in between. lock, bufferpin, deadlock, tablespace: feedback does not hold these back (a lock conflict was measured with feedback on), so shorten or retry the replica's long queries, raise the delay, or schedule DDL and heavy VACUUM away from them. Cancelled queries can simply be retried.",
    docUrl: `${PG}hot-standby.html#HOT-STANDBY-CONFLICT`,
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL: max_standby_streaming_delay and hot_standby_feedback",
        url: `${PG}runtime-config-replication.html`,
      },
      {
        tier: "mechanism",
        label: "PostgreSQL: pg_stat_database_conflicts",
        url: `${PG}monitoring-stats.html#MONITORING-PG-STAT-DATABASE-CONFLICTS-VIEW`,
      },
    ],
    reviewed: R,
  },
  replica_settings_diverge: {
    id: "replica_settings_diverge",
    plane: "Replication",
    sql: "-- run on the primary and on the replica and compare:\nSELECT name, setting, unit, source FROM pg_settings\nWHERE name IN ('effective_cache_size', 'work_mem', 'random_page_cost', 'shared_buffers')\nORDER BY name;",
    howToVerify:
      "Run the query on both servers: the values should match unless the replica is a different size on purpose, and source should read 'configuration file' (or the platform's override), not 'default', on every setting the primary sets. For temp files, compare pg_stat_database temp_bytes on the replica after the change.",
    whyItMatters:
      "Settings are per server and are not replicated with the data. A replica left on the compiled-in defaults plans queries with a 4 GB effective_cache_size, a random_page_cost of 4 and a 4 MB work_mem whatever its hardware, so the same query can pick a different plan than on the primary and sort or hash through temp files. The finding reports the difference, not which side is right: a replica of another instance size can legitimately differ in shared_buffers and effective_cache_size.",
    remediation:
      "Set effective_cache_size, work_mem and random_page_cost on the replica to the values the primary uses (scale effective_cache_size and shared_buffers to the replica's own RAM if it is a different size). They are reload settings except shared_buffers, which needs a restart. maintenance_work_mem is not compared because VACUUM, ANALYZE and CREATE INDEX cannot run during recovery.",
    docUrl: `${PG}runtime-config-resource.html`,
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL: planner cost constants",
        url: `${PG}runtime-config-query.html`,
      },
    ],
    reviewed: R,
  },
  replica_hot_standby_params_low: {
    id: "replica_hot_standby_params_low",
    plane: "Replication",
    sql: "-- run on the primary and on the replica and compare:\nSELECT name, setting FROM pg_settings\nWHERE name IN ('max_connections', 'max_prepared_transactions', 'max_locks_per_transaction',\n  'max_wal_senders', 'max_worker_processes')\nORDER BY name;",
    howToVerify:
      "Run the query on both servers: every value on the replica must be equal to or greater than the primary's. After raising it on the replica and restarting, pg_is_in_recovery() is true, pg_is_wal_replay_paused() is false and the replica's log shows 'database system is ready to accept read-only connections'.",
    whyItMatters:
      "A hot standby sizes the shared memory that tracks transaction IDs, locks and prepared transactions from these settings, and PostgreSQL requires them to be no smaller than on the primary. With a lower value the replica cannot keep replaying: started that way it aborts ('recovery aborted because of insufficient parameter settings'); already running, it logs a warning and pauses recovery when it replays the primary's parameter-change record, and shuts down if the pause is lifted. The replica stops applying WAL, so reads go stale and it is no use as a failover target.",
    remediation:
      "Raise each listed setting on the replica to at least the primary's value and restart the replica (all five need a restart). PostgreSQL's order for changes: increase on the standbys first, then the primary; decrease on the primary first, then the standbys. Keep the standbys equal to each other, because a promoted standby becomes the reference for the rest.",
    docUrl: `${PG}hot-standby.html#HOT-STANDBY-ADMIN`,
    reviewed: R,
  },
  txid_wraparound: {
    id: "txid_wraparound",
    plane: "Vacuum",
    sql: "-- Check the four xmin holders (must be cleared first):\nSELECT slot_name, xmin, catalog_xmin, age(xmin), age(catalog_xmin) FROM pg_replication_slots WHERE xmin IS NOT NULL OR catalog_xmin IS NOT NULL;\nSELECT gid, database, prepared, age(transaction) FROM pg_prepared_xacts;\nSELECT pid, datname, backend_xmin, backend_xid, age(backend_xmin), age(backend_xid), query FROM pg_stat_activity WHERE backend_xmin IS NOT NULL OR backend_xid IS NOT NULL;\n-- Then, find and vacuum the oldest tables:\nSELECT relname, age(relfrozenxid), (2146483648 - age(relfrozenxid)) as remaining FROM pg_class WHERE relkind='r' ORDER BY age(relfrozenxid) DESC LIMIT 5;\nVACUUM <schema>.<table>;  -- emergency path (<=3M remaining): plain VACUUM, not FREEZE (needs xid), repeats until datfrozenxid steady\n-- OR for catch-up (>3M remaining): VACUUM (VERBOSE) <schema>.<table>;  -- when age is under the emergency threshold",
    howToVerify:
      "Audit the four holder views for any old xmin/xid ages. Then check age(relfrozenxid) and the remaining transactions on the oldest table - remaining should rise well above the 3M critical threshold after vacuum.",
    whyItMatters:
      "Transaction-ID age nearing the ~2B ceiling is existential: at the limit Postgres stops accepting writes until an unkillable anti-wraparound vacuum completes - a hard, self-inflicted outage. Vacuum cannot progress while an xmin holder blocks it, so holders MUST be cleared first.",
    remediation:
      "First, clear any xmin-pinning transaction (logical slot / prepared transaction / old backend / hot standby) - the four queries above identify them. Then VACUUM the oldest tables by age(relfrozenxid). Use plain VACUUM (not FREEZE, which needs an XID and may fail in the emergency window). An anti-wraparound vacuum cannot be killed, so let it run to completion. Note: superuser VACUUM only - a non-superuser cannot advance datfrozenxid, so this must run as a superuser or via the pooler as the service role.",
    docUrl: "https://www.postgresql.org/docs/current/routine-vacuuming.html",
    reviewed: R,
  },
  wraparound_projected: {
    id: "wraparound_projected",
    plane: "Vacuum",
    howToVerify:
      "Check the trend in the Resource snapshot - is the Transaction-ID age still climbing? A sustained plateau means the projected ETA is no longer valid; recalculate after the next collection.",
    whyItMatters:
      "If the current climb rate continues, transaction-ID will hit the ceiling and Postgres will stop accepting writes. The projection is data-driven from the last 30+ days, so it is only valid if the climb persists at the same rate. A sudden change in application load or schema growth can invalidate the projection faster or slower.",
    remediation:
      "Clear any xmin holders (replication slots / prepared transactions / long-running backends / standby hot_standby_feedback) and run VACUUM (FREEZE) on the oldest tables to lower the age now. Lower autovacuum_freeze_max_age to make freeze autovacuum start earlier (default is 200M consumed XIDs; 150M gives more runway). Monitor the trend: if it flattens, the crisis has passed. If it keeps climbing despite vacuum, check application INSERT/UPDATE/DELETE patterns - high churn tables age fast and need frequent freezing.",
    docUrl: "https://www.postgresql.org/docs/current/routine-vacuuming.html",
    reviewed: R,
  },

  // --- Storage & disk ---
  disk_full: {
    id: "disk_full",
    plane: "Storage",
    howToVerify:
      "Re-check disk usage (Database settings in the dashboard, or pg_database_size) - it should drop after reclaiming or expanding.",
    whyItMatters:
      "A full disk forces Postgres read-only - a complete outage. Providers also cap disk changes to ~4 per rolling 24h, so you cannot always grow your way out in time.",
    remediation:
      "Reclaim bloat (pg_repack), drop unused indexes, or expand the disk. Note cloud providers limit disk modifications to ~4 per rolling 24h.",
    docUrl: "https://supabase.com/docs/guides/platform/database-size",
    reviewed: R,
  },
  disk_oversized: {
    id: "disk_oversized",
    plane: "Storage",
    howToVerify:
      "Confirm the used fraction stays low across peak periods. After a right-size, the provisioned size should sit near 1.2x the database size.",
    whyItMatters:
      "A volume provisioned far above its true footprint is paid-for headroom that is never used. Disk autoscaling is grow-only - it never shrinks back - so an over-provisioned volume keeps costing until it is right-sized. The true minimum footprint (used minus reclaimable) is what a right-size lands near.",
    remediation:
      "On Supabase a disk can be increased but not decreased from Compute and Disk settings or the API. Disks right-size during a project upgrade, to 1.2x the database size (minimum 8 GB), so reclaim first (drop or truncate data you no longer need, pg_repack bloat, drop unused indexes) to bring the database size down, then run the project upgrade (Project Settings > Infrastructure). Deleting rows alone does not shrink the database size until the space is reclaimed. Contact support if an upgrade is not available for the project. Self-hosted: resize the volume with your storage tooling.",
    docUrl: "https://supabase.com/docs/guides/platform/database-size#reducing-disk-size",
    reviewed: R,
  },
  db_size_unaccounted: {
    id: "db_size_unaccounted",
    plane: "Storage",
    sql: "-- the gap: database directory size minus every fork of every relation that has storage\nSELECT pg_database_size(current_database()) AS db_bytes,\n  sum(pg_relation_size(c.oid, 'main') + pg_relation_size(c.oid, 'fsm')\n    + pg_relation_size(c.oid, 'vm') + pg_relation_size(c.oid, 'init')) AS relation_bytes\nFROM pg_class c\nWHERE c.relkind IN ('r', 'i', 'S', 't', 'm') AND NOT c.relisshared;\n-- superuser: files under base/<db oid> that no relation owns (largest first)\nSELECT f AS file, (pg_stat_file('base/' || d.oid || '/' || f)).size AS bytes\nFROM pg_database d, pg_ls_dir('base/' || d.oid) AS f\nWHERE d.datname = current_database() AND f ~ '^[0-9]+([_.][0-9a-z]+)*$'\n  AND pg_filenode_relation(0, substring(f from '^[0-9]+')::oid) IS NULL\nORDER BY bytes DESC LIMIT 20;",
    howToVerify:
      "Re-run the gap query once the files are gone: the gap returns to the size of pg_internal.init, PG_VERSION and pg_filenode.map (161,459 bytes on a fresh PostgreSQL 17.11 database, unchanged with 120,000 relations), and the superuser file scan lists no file with data that matches no relation.",
    whyItMatters:
      "pg_database_size() counts every file in the database directory, but table and index sizes, VACUUM, DROP and REPACK only reach relations Postgres knows about. Bytes in files no relation owns sit on the data volume where nothing in the database can read or reclaim them, and they count toward the volume's used percentage and the disk-full line while no table accounts for them.",
    remediation:
      "Do not delete files from the data directory by hand: a file that matches no relation can be the new copy of a VACUUM FULL, CLUSTER, REINDEX or CREATE INDEX that has not committed yet, and removing a file a relation still uses corrupts it. Check for running rewrites first. Cleanup of orphaned files is a provider or support operation (on Supabase, contact support with the file list from the evidence); a dump and restore, or a logical migration into a new database, starts without them. Files named pgrn* belong to the PGroonga extension: read its documentation before touching them.",
    docUrl: `${PG}storage-file-layout.html`,
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL disk usage",
        url: `${PG}diskusage.html`,
      },
      {
        tier: "mechanism",
        label: "PostgreSQL size and file-location functions",
        url: `${PG}functions-admin.html`,
      },
      {
        tier: "mechanism",
        label: "PGroonga pgroonga_database_remove (pgrn* files)",
        url: "https://pgroonga.github.io/reference/functions/pgroonga-database-remove.html",
      },
    ],
    reviewed: R,
  },
  checksum_failure: {
    id: "checksum_failure",
    plane: "Storage",
    howToVerify:
      "After restoring the affected relation, confirm pg_stat_database.checksum_failures stops incrementing (it is cumulative since the last stats reset).",
    whyItMatters:
      "A non-zero page-checksum failure count is on-disk data corruption the checksum layer caught - a block whose contents no longer match its checksum. Left unaddressed it risks silent wrong-answer reads or a crash. This is the strongest integrity signal Postgres emits.",
    remediation:
      "Identify the affected relation, restore it from a known-good backup / PITR, and investigate the storage layer. Run amcheck (bt_index_check / verify_heapam) to scope the damage. Do not ignore even a single failure.",
    docUrl:
      "https://www.postgresql.org/docs/current/monitoring-stats.html#MONITORING-PG-STAT-DATABASE-VIEW",
    refs: [
      {
        tier: "fix",
        label: "Supabase backups / PITR",
        url: "https://supabase.com/docs/guides/platform/backups",
      },
    ],
    reviewed: R,
  },
  managed_schema_no_pk: {
    id: "managed_schema_no_pk",
    plane: "Storage",
    sql: "-- confirm the missing primary key, then rebuild it ONLINE (build the\n-- unique index concurrently first, then attach it as the PK):\nSELECT c.relname\nFROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace\nWHERE n.nspname = 'auth' AND c.relkind = 'r'\n  AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p');\n\nCREATE UNIQUE INDEX CONCURRENTLY users_pkey_rebuild ON auth.users (id);\nALTER TABLE auth.users ADD CONSTRAINT users_pkey PRIMARY KEY USING INDEX users_pkey_rebuild;",
    howToVerify:
      "Re-run the probe query (or \\d auth.<table> in psql) - each managed table should report a PRIMARY KEY. A CREATE UNIQUE INDEX CONCURRENTLY that finds duplicate rows fails and names the conflict; dedupe those rows before retrying (the unique key exists to prevent exactly that).",
    whyItMatters:
      "A Supabase-managed table (auth.*, storage.*) with no primary key means its constraints and indexes were dropped - a botched manual migration or the auth-schema-takeover privilege-escalation path. The advisor's no_primary_key lint is scoped to application schemas and never inspects managed ones, so this class is otherwise invisible. Consequences compound: GoTrue and Storage assume a unique id (a missing UNIQUE lets duplicate accounts / objects exist), logical replication of the table breaks without a replica identity, and every lookup that relied on the primary-key index degrades to a sequential scan - the CPU-under-scale symptom. auth.schema_migrations still marks migrations applied, so GoTrue will NOT recreate the objects on its own.",
    remediation:
      "Rebuild the dropped constraints, starting with the primary key / unique constraints (data integrity), then foreign keys, then secondary indexes. Do it ONLINE to avoid locking the auth tables for minutes: CREATE UNIQUE INDEX CONCURRENTLY, then ALTER TABLE ... ADD CONSTRAINT ... PRIMARY KEY/UNIQUE USING INDEX; add foreign keys as NOT VALID then VALIDATE CONSTRAINT separately; rebuild secondary indexes with REINDEX INDEX CONCURRENTLY or CREATE INDEX CONCURRENTLY. If a unique/FK will not validate, dedupe or repair the offending rows first. Rebuilding indexes is IO-heavy - raise maintenance_work_mem for the session and watch CPU/IOPS headroom. Alternatively, migrate to a fresh project and move data in.",
    docUrl: "https://www.postgresql.org/docs/current/sql-altertable.html",
    refs: [
      {
        tier: "mechanism",
        label: "ADD table constraint (NOT VALID / VALIDATE)",
        url: "https://www.postgresql.org/docs/current/sql-altertable.html#SQL-ALTERTABLE-DESC-ADD-TABLE-CONSTRAINT",
      },
      {
        tier: "fix",
        label: "CREATE INDEX CONCURRENTLY",
        url: "https://www.postgresql.org/docs/current/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY",
      },
    ],
    reviewed: R,
  },
  index_corruption: {
    id: "index_corruption",
    plane: "Storage",
    sql: "-- rebuild the corrupt index (online):\nREINDEX INDEX CONCURRENTLY <schema>.<index>;",
    howToVerify:
      "Re-run bt_index_check on the index after REINDEX - it should return without raising an error.",
    whyItMatters:
      "amcheck's bt_index_check found a B-tree index whose on-disk structure violates its invariants - queries using it can return wrong results or error. Structural index corruption usually points to a storage fault or a Postgres/OS bug and warrants investigating the heap too.",
    remediation:
      "REINDEX INDEX CONCURRENTLY the affected index to rebuild it from the heap. If verify_heapam also flags the table, restore from backup - a rebuild trusts a possibly-corrupt heap.",
    docUrl: "https://www.postgresql.org/docs/current/amcheck.html",
    refs: [
      {
        tier: "fix",
        label: "Supabase backups / PITR",
        url: "https://supabase.com/docs/guides/platform/backups",
      },
    ],
    reviewed: R,
  },
  collation_version_mismatch: {
    id: "collation_version_mismatch",
    plane: "Storage",
    sql: `-- which databases and collation objects record a version the OS no longer provides (PG15+):\nSELECT datname, datcollversion, pg_database_collation_actual_version(oid) FROM pg_database;\nSELECT collname, collversion, pg_collation_actual_version(oid) FROM pg_collation\nWHERE collversion IS NOT NULL AND collversion IS DISTINCT FROM pg_collation_actual_version(oid);\n-- 1. verify every B-tree index on the database default collation (run in each affected database;\n--    CREATE EXTENSION amcheck first; objects on a named collation: the pg_depend query on the\n--    ALTER COLLATION page lists them):\nDO $$ DECLARE r record; BEGIN\n  FOR r IN SELECT i.indexrelid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid\n    JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_am am ON am.oid = c.relam\n    WHERE am.amname = 'btree' AND i.indisvalid AND i.indisready AND c.relpersistence <> 't'\n      AND 100 = ANY (i.indcollation::oid[]) AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')\n  LOOP\n    BEGIN PERFORM bt_index_check(r.indexrelid);\n    EXCEPTION WHEN OTHERS THEN RAISE WARNING 'out of order: % (%)', r.indexrelid::regclass, SQLERRM; END;\n  END LOOP;\nEND $$;\n-- 2. rebuild what failed (or every dependent index if you cannot verify):\nREINDEX INDEX CONCURRENTLY <schema>.<index>;\n-- 3. only then record the new version (this does not rebuild or check anything):\nALTER DATABASE <db> REFRESH COLLATION VERSION;\nALTER COLLATION <schema>."<collation>" REFRESH VERSION;`,
    howToVerify:
      "Reconnect: no 'collation version mismatch' WARNING appears, pg_database.datcollversion equals pg_database_collation_actual_version(oid) for the database, and the pg_collation query above returns no row. Before the REFRESH, bt_index_check completed without error on every dependent B-tree index (or the failing ones were rebuilt and re-checked).",
    whyItMatters:
      "Postgres records the collation version when a database or collation object is created and compares it with the C library's or ICU's version when a session connects and when a collation is first used. A B-tree index over text is stored in the sort order of the library that built it. When that order changes (an OS or image upgrade, a restore onto a newer image, a replica on another image than its primary, a move between CPU architectures), such an index no longer matches the order the library computes now: lookups can miss rows, a unique index can accept duplicates, and scans can raise XX001 data_corrupted or XX002 index_corrupted. The recorded version is only a proxy for the order: for libc collations it is the C library's version, and many library upgrades leave a locale's order unchanged, so a mismatch can be metadata-only. amcheck's bt_index_check tells the cases apart by checking the stored order against the library's current one; a clean result means the keys are consistent now, not that the collation is unchanged.",
    remediation:
      "1. Verify, do not assume: run bt_index_check on each dependent B-tree index (the SQL above does it for the database default collation; objects on a named collation come from the pg_depend query on the ALTER COLLATION page). CREATE EXTENSION amcheck needs a role allowed to create it - on Supabase amcheck is bundled but not in supautils.privileged_extensions, so only supabase_admin can; pg-analyser --amcheck checks only the 100 biggest application B-tree indexes. bt_index_parent_check is the more thorough variant but blocks writes and cannot run on a hot standby. 2. Rebuild the indexes that failed, or all dependent ones when you cannot verify: REINDEX INDEX CONCURRENTLY schema.index. A unique index whose rows violate uniqueness fails to rebuild and leaves an invalid _ccnew index: resolve the duplicates it names, DROP INDEX the invalid one, retry. 3. Only after that, record the new version: ALTER DATABASE name REFRESH COLLATION VERSION and ALTER COLLATION schema.name REFRESH VERSION. REFRESH rewrites the recorded version and clears the warning; it does not check or rebuild anything. Catalogs and indexes are per database, so repeat the steps in each database that differs. If a replica runs another OS image than its primary, run the check on the replica too: sort-order differences between primary and standby generally only show there (amcheck documentation).",
    docUrl: `${PG}sql-altercollation.html`,
    refs: [
      {
        tier: "fix",
        label: "REINDEX (CONCURRENTLY, unique violations)",
        url: `${PG}sql-reindex.html`,
      },
      {
        tier: "mechanism",
        label: "amcheck: bt_index_check and collation changes",
        url: `${PG}amcheck.html`,
      },
      {
        tier: "mechanism",
        label: "Collation support",
        url: `${PG}collation.html`,
      },
    ],
    reviewed: R,
  },
  heap_corruption: {
    id: "heap_corruption",
    plane: "Storage",
    howToVerify: "After restoring the relation, re-run verify_heapam - it should return zero rows.",
    whyItMatters:
      "amcheck's verify_heapam found structurally invalid or logically inconsistent heap pages - actual table-data corruption, not just an index. This risks silent wrong reads and cannot be fixed by a rebuild (a REINDEX would trust the corrupt heap).",
    remediation:
      "Restore the affected relation from a known-good backup / PITR and investigate the storage layer. Capture the verify_heapam output (block/offset) before restoring for root-cause.",
    docUrl: "https://www.postgresql.org/docs/current/amcheck.html",
    refs: [
      {
        tier: "fix",
        label: "Supabase backups / PITR",
        url: "https://supabase.com/docs/guides/platform/backups",
      },
    ],
    reviewed: R,
  },
  server_log_corruption_signature: {
    id: "server_log_corruption_signature",
    plane: "Storage",
    sql: "-- which relation an 'invalid page' / 'could not read block' path is (0 = default tablespace; the last number of base/<db>/<filenode>):\nSELECT pg_filenode_relation(0, <filenode>);\n-- a TOAST table's owner is the number in pg_toast_<oid>:\nSELECT <oid>::regclass;\n-- then check each named relation (amcheck, opt-in; pg-analyser analyze --amcheck heap does the same):\nSELECT * FROM verify_heapam('<schema>.<table>');\nSELECT bt_index_check('<schema>.<index>'::regclass, true);",
    howToVerify:
      "After the fix window, scan the server log again: the per-day count of these messages should be zero and stay zero across a full autovacuum cycle. Run amcheck on the named relations (verify_heapam on tables, bt_index_check on indexes), but a clean run does not clear them. The amcheck docs say it 'can only prove the presence of corruption; it cannot prove its absence', and for this signature in particular: on a PostgreSQL 17.11 test cluster, a table whose tuples carried the xmin-committed hint bit while pg_xact recorded their transaction as aborted returned no rows from verify_heapam, while VACUUM (FREEZE) on it raised 'uncommitted xmin N needs to be frozen' (REL_17 verify_heapam.c does not compare a committed hint with pg_xact for a tuple outside an update chain; heap_pre_freeze_checks 'deliberately avoid[s] relying on tuple hint bits'). The log is the evidence that amcheck can miss.",
    whyItMatters:
      "These messages are raised only when the server finds data it cannot trust: a page that fails its header or checksum test, a TOAST value with chunks missing, an index page that is zeroed or malformed, a tuple whose transaction ID is older than the table's own freeze horizon, a hint bit that contradicts pg_xact, a transaction-status file it cannot read. SQLSTATE XX001 is data_corrupted and XX002 is index_corrupted. The xmin and relfrozenxid messages are raised inside VACUUM's freeze pass, so the same bad tuple aborts every vacuum of that table, relfrozenxid cannot advance, and the table drifts toward transaction-ID wraparound while thousands of errors a day go unread. The amcheck documentation lists faulty storage hardware, relation files overwritten or modified by unrelated software, bugs in PostgreSQL, faulty backup and restore tools and user error among the observed causes. The log shows errors being raised, not how much data is wrong, and a scan covers only the uncompressed log files still on disk.",
    remediation:
      "Treat this as a possible data-integrity incident, not a tuning item. 1. Stop and preserve: take a physical backup or volume snapshot of the instance now, keep the server log files and the WAL, and do not rewrite the named relations (REINDEX, VACUUM FULL, CLUSTER, pg_repack) before a copy exists, because a rewrite trusts the damaged pages. 2. Locate: run amcheck on the relations named in the evidence (verify_heapam for tables, bt_index_check for indexes; pg-analyser analyze --amcheck heap) and read the howToVerify caveat before treating a clean result as an all-clear. 3. Escalate: open a ticket with the provider or the Postgres support channel and attach the families, the first and last timestamps and the relations from this finding, plus the Postgres version history of the instance (major upgrades, restores, point-in-time recoveries) around the first timestamp. 4. Compare: restore the last backup from before the first logged error into a scratch instance and compare the named tables there; restoring the affected relations from it is the usual repair for heap and TOAST damage, and REINDEX only fixes an index whose heap is sound.",
    docUrl: `${PG}amcheck.html`,
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL error codes: class XX, internal error",
        url: `${PG}errcodes-appendix.html`,
      },
      {
        tier: "mechanism",
        label: "Server log formats: csvlog and jsonlog columns",
        url: `${PG}runtime-config-logging.html#RUNTIME-CONFIG-LOGGING-CSVLOG`,
      },
      {
        tier: "fix",
        label: "Supabase backups / PITR",
        url: "https://supabase.com/docs/guides/platform/backups",
      },
    ],
    reviewed: R,
  },
  work_mem_blast: {
    id: "work_mem_blast",
    plane: "Config",
    sql: "-- lower the global default and raise per-session for heavy paths instead:\nALTER DATABASE postgres SET work_mem = '<smaller>';\n-- or per role/session: SET work_mem = '64MB';",
    howToVerify:
      "Recompute work_mem x max_connections x parallelism against RAM after lowering work_mem (or max_connections) - the worst case should sit well under available memory.",
    whyItMatters:
      "work_mem is per-operation per-connection, so a single complex query can use several multiples of it, and the whole server can multiply it by max_connections. When that worst case exceeds RAM the box is one busy moment away from OOM-killing backends. A high global work_mem trades a broad OOM risk for a narrow speedup.",
    remediation:
      "Keep the global work_mem modest and raise it per-session/role only for the specific heavy query paths that spill; front connections with a pooler to shrink the worst case. Change the global default via the Database custom Postgres config - CLI: supabase postgres-config update --config work_mem=64MB --project-ref {ref} --experimental (work_mem is reload-level: CLI v2 checks the parameter context and applies it with a reload, no restart; confirm with SHOW work_mem), or API PUT /v1/projects/{ref}/config/database/postgres - or per role/session with ALTER ROLE / SET.",
    docUrl: "https://www.postgresql.org/docs/current/runtime-config-resource.html#GUC-WORK-MEM",
    reviewed: R,
  },
  maintenance_work_mem_low: {
    id: "maintenance_work_mem_low",
    plane: "Config",
    sql: "-- pick a value above the current one, up to 1GB; on Supabase maintenance_work_mem is in the custom-config list:\n-- supabase postgres-config update --config maintenance_work_mem=1GB --project-ref <ref> --experimental\nALTER DATABASE postgres SET maintenance_work_mem = '1GB';",
    howToVerify:
      "After raising it, confirm autovacuum passes and CREATE INDEX complete faster (fewer index-build passes in the logs).",
    whyItMatters:
      "maintenance_work_mem bounds the memory autovacuum, VACUUM, and CREATE INDEX get. On a large instance a value left small relative to RAM forces multiple passes over dead tuples and slower index builds. (Supabase auto-scales this with the compute tier, so a small value on a small instance is correct - this only flags when it is lagging on a larger box.)",
    remediation:
      "Raise maintenance_work_mem (256MB-1GB is typical on larger instances) - it is only used by maintenance ops, not every backend, so it does not carry the work_mem blast risk. On Supabase it is tier-scaled; override it only if index builds / autovacuum are visibly slow.",
    docUrl:
      "https://www.postgresql.org/docs/current/runtime-config-resource.html#GUC-MAINTENANCE-WORK-MEM",
    reviewed: R,
  },
  checkpoint_completion_low: {
    id: "checkpoint_completion_low",
    plane: "Config",
    sql: "-- self-hosted / --db-url only (hosted Supabase already defaults this to 0.9;\n-- on hosted, GUCs are set via the CLI config, not ALTER SYSTEM):\nALTER SYSTEM SET checkpoint_completion_target = 0.9;  -- then reload",
    howToVerify:
      "After the change, confirm checkpoint write I/O is smoother (pg_stat_bgwriter / checkpoint write time spread over the interval rather than spiking).",
    whyItMatters:
      "checkpoint_completion_target sets how much of the interval Postgres spreads checkpoint writes over. A low value bunches the flush into a short window, spiking disk I/O and latency. Modern Postgres defaults to 0.9 for this reason.",
    remediation:
      "Set checkpoint_completion_target to 0.9 so checkpoint writes are paced across the interval instead of flushed in a burst. On hosted Supabase it already defaults to 0.9, so this mainly applies to self-hosted / --db-url targets.",
    docUrl:
      "https://www.postgresql.org/docs/current/runtime-config-wal.html#GUC-CHECKPOINT-COMPLETION-TARGET",
    reviewed: R,
  },
  config_pending_restart: {
    id: "config_pending_restart",
    plane: "Config",
    sql: "-- what is waiting for a restart (any role can read this):\nSELECT name, setting, unit, source, boot_val FROM pg_settings WHERE pending_restart;\n-- superuser: what the files hold now (the last row per name wins; a NULL name with\n-- 'cannot be changed without restarting the server' means the parameter left every file):\nSELECT sourcefile, sourceline, name, setting, applied, error FROM pg_file_settings\nWHERE error IS NOT NULL OR name IN ('<parameter>') ORDER BY seqno;",
    howToVerify:
      "After the files hold the values you want and the server has reloaded (SELECT pg_reload_conf()), SELECT name FROM pg_settings WHERE pending_restart returns no rows; or, once the restart is done, the running value in pg_settings matches the file.",
    whyItMatters:
      "A parameter that only takes effect at server start keeps its running value after a reload, so a changed or emptied configuration file is invisible until the next restart - a deploy, a failover, a compute resize or a crash - which then starts the server with whatever the files hold. When that is lower than what the instance runs on (shared_buffers, max_connections), the restart brings it up undersized.",
    remediation:
      "Decide whether the pending change is intended before anything restarts the server. If it is, schedule the restart for a quiet window. If it is not, put the previous values back in the files (or ALTER SYSTEM RESET <parameter>), reload, and confirm pending_restart is false. On a managed platform where the provider owns the generated configuration, open a support ticket with the parameter list instead of editing, and hold restarts and compute changes until it is resolved.",
    docUrl: "https://www.postgresql.org/docs/current/view-pg-settings.html",
    refs: [
      {
        tier: "mechanism",
        label: "Setting Parameters: which parameters need a restart",
        url: `${PG}config-setting.html`,
      },
      {
        tier: "mechanism",
        label: "pg_file_settings",
        url: `${PG}view-pg-file-settings.html`,
      },
    ],
    reviewed: R,
  },
  config_file_errors: {
    id: "config_file_errors",
    plane: "Config",
    sql: "-- superuser only (pg_file_settings is superuser-readable by default):\nSELECT sourcefile, sourceline, name, setting, applied, error FROM pg_file_settings\nWHERE error IS NOT NULL ORDER BY seqno;\n-- the server log carries the same message with the full path:\n-- 'configuration file \"...\" contains errors; no changes were applied'",
    howToVerify:
      "Fix the line, then SELECT pg_reload_conf(); the pg_file_settings query returns no error rows and the log shows no 'contains errors' line for that reload.",
    whyItMatters:
      "A syntax error, an unrecognized parameter name or an include file that cannot be opened stops the whole load: a reload applies nothing from any configuration file, so every later edit is ignored while the previous values stay in place, and the next restart refuses to start. A single invalid value is skipped on reload but fails the same restart.",
    remediation:
      "Correct or remove the line named in the evidence (and restore the include file if it cannot be opened), reload, and re-run pg_file_settings until no row has an error. Do not restart the server before it is clean. On a managed platform where the provider owns the files, open a support ticket with the file name and line.",
    docUrl: "https://www.postgresql.org/docs/current/view-pg-file-settings.html",
    refs: [
      {
        tier: "mechanism",
        label: "Setting Parameters: reloading and invalid settings",
        url: `${PG}config-setting.html`,
      },
    ],
    reviewed: R,
  },
  config_sized_params_default: {
    id: "config_sized_params_default",
    plane: "Config",
    sql: "-- instance-sized parameters against their stock value (boot_val):\nSELECT name, setting, unit, source, boot_val FROM pg_settings\nWHERE name IN ('effective_cache_size','work_mem','maintenance_work_mem','max_wal_size',\n  'random_page_cost','checkpoint_completion_target','max_parallel_workers_per_gather',\n  'max_parallel_workers','max_parallel_maintenance_workers','max_worker_processes')\nORDER BY name;",
    howToVerify:
      "Re-run the pg_settings query: the listed parameters should show the values sized for the instance (source 'configuration file' or the platform's), and pending_restart should be false everywhere.",
    whyItMatters:
      "Stock values are sized for a small machine: effective_cache_size 4GB, work_mem 4MB, maintenance_work_mem 64MB, max_wal_size 1GB, random_page_cost 4.0, 2 parallel workers per gather. On an instance with this much RAM they make the planner underestimate the cache and favour sequential scans, spill sorts and hashes to disk, slow vacuum and index builds, and checkpoint more often than needed. If the cause is a configuration file that stopped being read, shared_buffers and max_connections still look sized until a restart resets them too.",
    remediation:
      "Compare these values with the provider's sizing for the compute tier (the platform's documented values, or a sibling project on the same tier). On a managed platform open a support ticket naming the parameters, because the provider owns the generated configuration; do not restart the server or change the compute size until it is resolved if shared_buffers or max_connections shows a pending restart, since a restart would load the stock values for those as well. On self-managed Postgres, restore the include file or set the values with ALTER SYSTEM and reload; the planner and memory parameters here apply on reload.",
    docUrl: "https://www.postgresql.org/docs/current/runtime-config-resource.html",
    refs: [
      {
        tier: "mechanism",
        label: "Query planning: effective_cache_size, random_page_cost",
        url: `${PG}runtime-config-query.html`,
      },
      {
        tier: "mechanism",
        label: "WAL: max_wal_size, checkpoint_completion_target",
        url: `${PG}runtime-config-wal.html`,
      },
    ],
    reviewed: R,
  },
  auth_lookup_heavy: {
    id: "auth_lookup_heavy",
    plane: "Query",
    whyItMatters:
      "Each supabase.auth.getUser() call is a request to the Auth server, which loads the session, MFA claims, factors, identities and user from Postgres. When an app or Edge Function calls it on every request, those lookups become a large share of everything the database runs, and each request waits on the extra round trip.",
    remediation:
      "Where code only needs to know who the user is, use supabase.auth.getClaims() instead: with asymmetric JWT signing keys it verifies the token locally against cached public keys and runs no Auth or database query (with a legacy symmetric secret it still calls Auth). Keep getUser() where a signed-out or banned user must be refused before the token expires, for example payments or credit changes.",
    howToVerify:
      "After the change, the Auth statements (service = Auth) should drop down the most-frequent-queries table, and /auth/v1/user requests in the API logs should fall.",
    docUrl: "https://supabase.com/docs/guides/auth/server-side/creating-a-client",
    refs: [
      {
        tier: "fix",
        label: "JWT signing keys",
        url: "https://supabase.com/docs/guides/auth/signing-keys",
      },
    ],
    reviewed: R,
  },
  track_io_timing_off: {
    id: "track_io_timing_off",
    plane: "Config",
    sql: "-- hosted Supabase (postgres is not a true superuser; supautils allows this at role level):\nALTER ROLE postgres SET track_io_timing = 'on';\n-- self-hosted / --db-url: ALTER SYSTEM SET track_io_timing = on;  -- then reload",
    howToVerify:
      "After enabling, confirm pg_stat_statements shows non-null blk_read_time/blk_write_time and EXPLAIN (ANALYZE, BUFFERS) reports I/O timings.",
    whyItMatters:
      "With track_io_timing off, Postgres cannot attribute time spent on disk I/O - pg_stat_statements I/O timings are null and EXPLAIN can't show read/write time. That blinds both this tool's I/O analysis and your own query tuning. The overhead is negligible on modern kernels.",
    remediation:
      "Enable track_io_timing to capture per-query and per-statement I/O time. On hosted Supabase set it at role level - ALTER ROLE postgres SET track_io_timing = 'on' (supautils exposes it there); self-hosted can use ALTER SYSTEM. Overhead is nanoseconds on clocksource=tsc hosts.",
    docUrl:
      "https://www.postgresql.org/docs/current/runtime-config-statistics.html#GUC-TRACK-IO-TIMING",
    refs: [
      {
        tier: "fix",
        label: "Supabase custom Postgres config",
        url: "https://supabase.com/docs/guides/database/custom-postgres-config",
      },
    ],
    reviewed: R,
  },
  lock_wave: {
    id: "lock_wave",
    plane: "Config",
    whyItMatters:
      "A burst of 'still waiting for ...Lock' lines plus timeout cancellations in the server log is the signature of a lock-queue cascade (statement-timeout cancels count only in minutes that themselves carry a lock line - a cancel-only burst is reported separately as statement_timeout_burst): a DDL statement (AccessExclusiveLock) queued behind long-running readers, with every NEW reader then queueing behind the waiting DDL - Postgres grants locks in queue order, so a lock that would not conflict still waits. The cascade is transient and invisible to any point-in-time snapshot; the log is the only on-box record of it.",
    remediation:
      "Attribute the window: the evidence lists who waited for what (pid, application_name, user, lock mode, relation, holder pids) when the log carries them; pg-analyser labels its own sessions application_name=pg-analyser, and a cascade involving them is graded low. Then check what DDL and which scheduled jobs ran then (the top-relation column names the contended table). Prevent the next one: run migrations with a session-level lock_timeout (a few seconds) + a retry loop so a blocked ALTER fails fast instead of queueing readers; shorten or CONCURRENTLY-ify the long jobs holding AccessShareLock; avoid ALTER COLUMN ... TYPE rewrites on hot tables (add column + backfill + swap).",
    sql: `-- live view if it is happening right now:\nselect pid, wait_event_type, wait_event, state, query_start,\n       pg_blocking_pids(pid) as blocked_by, left(query, 80) as query\nfrom pg_stat_activity\nwhere wait_event_type = 'Lock';`,
    howToVerify:
      "Re-run after the fix window: the scanned log window should show no waiting/cancellation bursts. Confirm migrations now fail fast (lock timeout in the migration session) instead of stalling readers.",
    docUrl: "https://www.postgresql.org/docs/current/explicit-locking.html",
    reviewed: R,
  },
  statement_timeout_headroom: {
    id: "statement_timeout_headroom",
    plane: "Query",
    sql: "-- the slowest executions against the role's fuse (reset the counters first to measure from now):\nSELECT calls, round(mean_exec_time) AS mean_ms, round(max_exec_time) AS max_ms, left(query, 120)\nFROM pg_stat_statements ORDER BY max_exec_time DESC LIMIT 10;\n-- what the role gets at login:\nSELECT setrole::regrole, setdatabase, setconfig FROM pg_db_role_setting;",
    howToVerify:
      "Call pg_stat_statements_reset() (or reset the statement's own entry with its userid, dbid and queryid), let the workload run through its slowest period, and read max_exec_time again: it should stay well under the role's statement_timeout (below 50% is a comfortable margin). With log access, count 'canceling statement due to statement timeout' per day: it should be zero.",
    whyItMatters:
      "A statement that takes 41-48 s against a 60 s statement_timeout works until the day the table is a little bigger, the cache a little colder or a lock holds it a few seconds, and then it is cancelled and the caller gets an error. Cancelled statements never reach pg_stat_statements, so this view sees only the executions that finished in time: the near-misses are the visible part of the problem, and a sibling statement that is already over the line leaves no trace there at all. A cancelled refresh or sync also does no work, so the next run starts from the same place and is as slow.",
    remediation:
      "Make the statement cheaper before touching the fuse: index the filter or join it scans on, split the work into batches that each finish in a fraction of the timeout, or stop recomputing what did not change. If the work cannot be made cheaper, move it off the request path (a scheduled job or a worker with its own role and a longer statement_timeout set for that role or with SET LOCAL), rather than raising the timeout of the role that serves requests. Check the server log for cancellations of the same statement when it is readable.",
    docUrl: `${PG}runtime-config-client.html#GUC-STATEMENT-TIMEOUT`,
    refs: [
      {
        tier: "mechanism",
        label: "ALTER ROLE: how role and database settings combine",
        url: `${PG}sql-alterrole.html`,
      },
      {
        tier: "mechanism",
        label: "pg_stat_statements: max_exec_time",
        url: `${PG}pgstatstatements.html`,
      },
    ],
    reviewed: R,
  },
  statement_timeout_cancellations: {
    id: "statement_timeout_cancellations",
    plane: "Query",
    sql: "-- count cancellations per day from the server log (csvlog or stderr), or in the Supabase Logs Explorer:\nselect timestamp, log_attributes['parsed.user_name'] as role, event_message\nfrom logs where source = 'postgres_logs'\n  and event_message ilike '%canceling statement due to statement timeout%'\norder by timestamp desc limit 100;",
    howToVerify:
      "Re-scan the server log after a full workload cycle: the per-day count of 'canceling statement due to statement timeout' should drop to zero. The STATEMENT line after each ERROR line names the cancelled query when log_min_error_statement allows it.",
    whyItMatters:
      "Each cancellation is a statement that ran for the whole statement_timeout and then did nothing: the caller got SQLSTATE 57014 (query_canceled) and the work is rolled back. pg_stat_statements does not record cancelled executions, so the log is the only place this shows. Cancellations on many days point to a statement that is routinely too slow for its role's fuse, not to one bad minute (a burst in one 10-minute window is reported as statement_timeout_burst).",
    remediation:
      "Find the cancelled statements (the log's STATEMENT lines, or the role in the evidence) and either make them cheaper (index, batching, less recomputation) or run them under a role or session with a longer statement_timeout, away from the request path. Raising the timeout of the role that serves user requests moves the failure into pool exhaustion.",
    docUrl: `${PG}runtime-config-client.html#GUC-STATEMENT-TIMEOUT`,
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL error codes: 57014 query_canceled",
        url: `${PG}errcodes-appendix.html`,
      },
    ],
    reviewed: R,
  },
  statement_timeout_burst: {
    id: "statement_timeout_burst",
    plane: "Config",
    whyItMatters:
      "A burst of 'canceling statement due to statement timeout' lines with NO lock-wait or lock-timeout line in the same window is not a lock cascade - it is statements running past their statement_timeout. On Supabase the client roles ship with short fuses (anon 3s, authenticated 8s), so a slow report query, a batch job, a cold cache or an I/O stall in that minute cancels every request that crosses the line, and the app sees errors rather than slowness. pg_stat_statements never records the cancelled executions, so this log signal is the only place the burst is visible.",
    remediation:
      "Attribute the minute: read the csvlog for that window (the STATEMENT field names each cancelled query and the user_name column its role), and check what else ran then - a scheduled job, a report, a migration, or a database audit/collector. Then either speed the statement up (index, plan, smaller batch) or give that role or that job a longer statement_timeout via ALTER ROLE ... SET statement_timeout / SET LOCAL in the job. Do not raise the anon timeout for one report.",
    sql: "-- who is cancelled: run in the dashboard Logs Explorer (/dashboard/project/_/logs/explorer), time range = that window:\nselect timestamp, log_attributes['parsed.user_name'] as role, event_message\nfrom logs\nwhere source = 'postgres_logs'\n  and event_message ilike '%canceling statement due to statement timeout%'\norder by timestamp desc\nlimit 100;\n-- lengthen the fuse for the job's role, not for anon:\nALTER ROLE <job_role> SET statement_timeout = '60s';",
    howToVerify:
      "Re-scan the log after the next occurrence window: no statement-timeout burst, or the burst is gone once the job/role has its own timeout and the slow statement is fixed.",
    docUrl: "https://supabase.com/docs/guides/database/postgres/timeouts",
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL statement_timeout",
        url: `${PG}runtime-config-client.html#GUC-STATEMENT-TIMEOUT`,
      },
    ],
    reviewed: R,
  },
  lock_forensics: {
    id: "lock_forensics",
    plane: "Config",
    whyItMatters:
      "Lock incidents leave no forensic trail when log_lock_waits is off: a blocked ALTER that queues every reader for minutes produces zero log evidence, so the cascade is invisible after the fact. And without a session/role-scoped lock_timeout, a migration that cannot acquire its lock waits indefinitely, holding the queue open behind it - Postgres grants locks in queue order, so even non-conflicting readers pile up behind the waiting exclusive lock.",
    remediation:
      "Enable lock-wait logging: on hosted Supabase ALTER ROLE postgres SET log_lock_waits = 'on' (supautils exposes log_lock_waits + deadlock_timeout at role level), self-hosted can ALTER SYSTEM. With deadlock_timeout at 1s each wait past 1s logs one line - negligible except during the incidents you want recorded. For the guardrail, set lock_timeout on the MIGRATION SESSION OR ROLE only (e.g. ALTER ROLE migrator SET lock_timeout = '3s'), never on the whole cluster - a global lock_timeout cancels legitimate long waits. Pair it with a retry loop so a blocked ALTER fails fast instead of queueing readers.",
    sql: `-- hosted Supabase (postgres is not a true superuser; supautils allows this at role level):\nALTER ROLE postgres SET log_lock_waits = 'on';  -- self-hosted: ALTER SYSTEM SET log_lock_waits = on; then SELECT pg_reload_conf();\n-- session-scoped migration guardrail (run INSIDE the migration, not globally):\nSET lock_timeout = '3s';`,
    howToVerify:
      "After enabling: SHOW log_lock_waits returns 'on'. After the next migration, confirm a blocked ALTER logs a 'still waiting for ...Lock' line and fails at the lock_timeout instead of stalling readers.",
    docUrl: "https://www.postgresql.org/docs/current/runtime-config-locks.html",
    reviewed: R,
  },
  contention_episode: {
    id: "contention_episode",
    plane: "Config",
    whyItMatters:
      "A synchronized burst of transaction rollbacks, active backends, and share-lock counts is the metrics-side signature of a mass-cancellation event: many sessions stall (active while waiting on a lock), then get killed by statement_timeout (each cancellation is a rollback). The event is minutes long; the 30-day resource panels average it into invisibility - this scan re-queries the same Prometheus at native resolution to surface it.",
    remediation:
      "Correlate the episode window with DDL and scheduled-job activity (cron.job_run_details start/end times bracket it). Enable log_lock_waits so the NEXT episode is attributable to a relation, and run migrations with a session-scoped lock_timeout + retry so a blocked ALTER cannot queue readers for minutes.",
    howToVerify:
      "Re-run the incident scan after the fix (--incident-scan-days): the window should contain no correlated bursts, and xact_rollback stays near its baseline.",
    docUrl: "https://www.postgresql.org/docs/current/monitoring-stats.html",
    reviewed: R,
  },
  live_lock_contention: {
    id: "live_lock_contention",
    plane: "Config",
    whyItMatters:
      "Multiple collection samples caught active backends waiting on a Lock - contention happening RIGHT NOW, during the audit. Unlike the retrospective log/metrics checks this is a live snapshot: it means sessions are blocked on a lock at collection time, so a blocking session is holding a lock others need.",
    remediation:
      "Identify the blocker with pg_blocking_pids() and its query; if it is a long transaction or an un-CONCURRENTLY DDL, end/reschedule it. This is point-in-time - for after-the-fact incidents use the lock_wave (logs) and contention_episode (metrics) findings.",
    sql: `-- who is blocking whom, right now:\nselect pid, wait_event_type, wait_event, state, pg_blocking_pids(pid) as blocked_by,\n       left(query, 80) as query\nfrom pg_stat_activity\nwhere wait_event_type = 'Lock';`,
    howToVerify:
      "Re-run collection: if the blocking transaction is gone, no Lock waits should appear across the samples.",
    docUrl: "https://www.postgresql.org/docs/current/monitoring-stats.html#WAIT-EVENT-LOCK-TABLE",
    reviewed: R,
  },
  mem_pressure_paging: {
    id: "mem_pressure_paging",
    plane: "Compute",
    howToVerify:
      "After sizing up, re-check the major-fault / swap-in rate (node_vmstat_pgmajfault, node_vmstat_pswpin) over a window - sustained paging should fall to ~0.",
    whyItMatters:
      "Sustained major page faults / swap-in mean the working set no longer fits in RAM, so the OS and Postgres keep reading pages back from disk. That is real query latency and disk I/O the instance cannot see as 'memory' - and a point-in-time MemAvailable reading can look perfectly healthy while it is happening (a swap-occupancy snapshot is NOT a reliable signal; the RATE over time is).",
    remediation:
      "Give the working set more RAM by sizing up the compute tier (the most direct fix on a small instance), or cut memory demand - lower work_mem (per role/database), cut backend count by pooling through Supavisor, shrink the hot set, add indexes so scans touch fewer pages. Occupancy alone is not the trigger; a sustained swap-IN or major-fault rate is. UI: Project Settings > Compute and Disk. API: PATCH /v1/projects/{ref}/billing/addons.",
    docUrl: SB_MEM_SWAP,
    refs: [
      { tier: "fix", label: "Compute and Disk", url: SB_COMPUTE_DISK },
      { tier: "infra", label: "AWS EBS gp3 burst", url: AWS_EBS_GP },
    ],
    reviewed: R,
  },
  psi_saturation: {
    id: "psi_saturation",
    plane: "Compute",
    howToVerify:
      "After sizing up / reducing load, re-check the PSI stall % (node_pressure_{cpu,memory,io}_waiting_seconds_total rate) over a window - sustained stall should fall well below the threshold.",
    whyItMatters:
      "Pressure Stall Information is the fraction of time runnable tasks were stalled waiting for CPU, memory, or I/O. Unlike a utilization snapshot (idle% / MemAvailable can read healthy at the instant you look), sustained PSI is direct evidence that work is queueing behind a saturated resource - i.e. real, ongoing latency.",
    remediation:
      "Identify the stalled resource (CPU / memory / I/O) and relieve it: size up the compute tier, cut concurrency (pool connections via Supavisor; lower work_mem), or reduce I/O via indexing + cache hit. PSI names the bottleneck so you size the right axis instead of over-provisioning everything. UI: Project Settings > Compute and Disk. API: PATCH /v1/projects/{ref}/billing/addons.",
    docUrl: SB_COMPUTE_DISK,
    refs: [
      { tier: "infra", label: "AWS EBS I/O characteristics", url: AWS_EBS_IO },
      { tier: "infra", label: "AWS EC2 CPU credits", url: AWS_EC2_BURST },
    ],
    reviewed: R,
  },
  oom_kill: {
    id: "oom_kill",
    plane: "Compute",
    howToVerify:
      "After adding RAM / cutting memory demand, confirm node_vmstat_oom_kill stops incrementing over a window (rate returns to 0).",
    whyItMatters:
      "The kernel OOM killer only fires when memory is genuinely exhausted - it terminates a process (often a Postgres backend) to survive. That is a far stronger signal than a high memory %: it means requests were killed, connections dropped, and possibly a crash-recovery cycle. Even a single event over the window is worth acting on.",
    remediation:
      "Give the instance more memory headroom by sizing up the compute tier, and/or cut demand - lower work_mem, cut backend count by pooling through Supavisor, shrink the hot working set, add indexes so scans touch fewer pages. Recurrent OOM kills almost always mean the tier is undersized for the workload. UI: Project Settings > Compute and Disk. API: PATCH /v1/projects/{ref}/billing/addons.",
    docUrl: SB_MEM_SWAP,
    refs: [{ tier: "fix", label: "Compute and Disk", url: SB_COMPUTE_DISK }],
    reviewed: R,
  },
  ebs_balance_low: {
    id: "ebs_balance_low",
    plane: "Storage",
    howToVerify:
      "After provisioning steady IOPS/throughput (or reducing burst demand), confirm the EBS balance % (aws_ec2_ebsiobalance_percent_minimum / aws_ec2_ebsbyte_balance_percent_minimum) climbs back toward 100 and stops depleting.",
    whyItMatters:
      "AWS gp2/gp3 volumes serve burst I/O from a credit balance. When the balance depletes, throughput and IOPS are throttled HARD to the baseline - a sudden latency cliff that in-guest disk metrics cannot explain (the disk isn't full or busy by its own numbers; the cloud is throttling it). A depleting balance is an early warning before the cliff hits.",
    remediation:
      'On Supabase this is the Disk IO Budget. The fix depends on compute size: Nano/Micro/Small/Medium get only the gp3 baseline (3,000 IOPS / 125 MB/s) and rely on burst credits - they CANNOT provision extra IOPS/throughput, so the only levers are sizing up compute (Project Settings > Compute and Disk) or cutting sustained I/O. Provisioning additional Disk IOPS/throughput on that page requires Large compute or above (gp3: +500 IOPS per GB of disk, +0.25 MB/s per IOPS, capped by the compute tier); 4XL+ is built for sustained, consistent disk performance. To cut I/O: raise cache-hit, add indexes to kill seq scans, batch writes. Monitor the budget on the Observability page (/dashboard/project/_/observability, the \'Disk IO % consumed\' stat). UI: Project Settings > Compute and Disk (Large+ for extra IOPS/throughput). API: disk POST /v1/projects/{ref}/config/disk with {"attributes":{"type":"gp3","iops":N,"throughput_mibps":M,"size_gb":G}}; compute PATCH /v1/projects/{ref}/billing/addons.',
    docUrl: SB_DISK_IO,
    refs: [
      { tier: "fix", label: "Compute and Disk (IOPS/throughput)", url: SB_COMPUTE_DISK },
      { tier: "infra", label: "AWS EBS gp3 burst", url: AWS_EBS_GP },
      { tier: "infra", label: "AWS EBS I/O characteristics", url: AWS_EBS_IO },
    ],
    reviewed: R,
  },
  cpu_saturated: {
    id: "cpu_saturated",
    plane: "Compute",
    howToVerify:
      "Re-check the CPU-utilization trend after sizing up / shedding load - the sustained-high fraction should drop well below threshold.",
    whyItMatters:
      "Sustained high CPU (not a brief spike) means queries are queueing for cores - latency rises and throughput plateaus. A point-in-time reading can miss it; the fraction of the window spent hot is the real signal.",
    remediation:
      'Size up the compute tier, or cut CPU demand: fix the heaviest pg_stat_statements queries (missing indexes, seq scans), reduce connection churn, and offload read traffic. Compute Nano..2XL can burst; Large+ is predictable (no burst) - a sustained-hot small tier is running on AWS CPU credits. UI: Project Settings > Compute and Disk. API: PATCH /v1/projects/{ref}/billing/addons {"addon_type":"compute_instance","addon_variant":"ci_<size>"}.',
    docUrl: SB_COMPUTE_DISK,
    refs: [{ tier: "infra", label: "AWS EC2 CPU credits", url: AWS_EC2_BURST }],
    reviewed: R,
  },
  cpu_oversized: {
    id: "cpu_oversized",
    plane: "Compute",
    howToVerify:
      "Confirm the CPU trend stays low across peak periods (not just quiet hours) over a couple of weeks before downsizing, then re-audit after the change.",
    whyItMatters:
      "A tier whose CPU sits near-idle for weeks is paying for headroom it never uses. Right-sizing down cuts cost with no performance loss - the counterpart to catching saturation.",
    remediation:
      'Consider a smaller compute tier. Verify memory and I/O also have headroom first (downsizing compute usually cuts RAM too), and keep enough margin for known traffic peaks / batch jobs. UI: Project Settings > Compute and Disk (/dashboard/project/_/settings/compute-and-disk). API: PATCH /v1/projects/{ref}/billing/addons with {"addon_type":"compute_instance","addon_variant":"ci_<size>"}.',
    docUrl: SB_COMPUTE_DISK,
    refs: [{ tier: "infra", label: "AWS EC2 CPU credits", url: AWS_EC2_BURST }],
    reviewed: R,
  },
  mem_saturated: {
    id: "mem_saturated",
    plane: "Compute",
    howToVerify:
      "After sizing up / cutting memory demand, confirm the memory-used% trend spends far less of the window near the ceiling (and paging - major faults / swap-in - stays low).",
    whyItMatters:
      "Memory sustained near the ceiling leaves no room for the page cache and pushes the working set toward swap - each spill becomes disk I/O and latency. Sustained high memory% is the leading indicator before the paging/OOM signals fire.",
    remediation:
      "Size up the tier, or cut demand: lower work_mem, cut backend count by pooling through Supavisor, shrink the hot working set, add indexes so scans touch fewer pages. Pair with the paging (mem_pressure_paging) and OOM (oom_kill) signals to confirm it's real pressure, not healthy cache use. UI: Project Settings > Compute and Disk. API: PATCH /v1/projects/{ref}/billing/addons.",
    docUrl: SB_MEM_SWAP,
    reviewed: R,
  },
  disk_fill_projection: {
    id: "disk_fill_projection",
    plane: "Storage",
    howToVerify:
      "Re-run after freeing space / growing the disk - the disk-used% slope should flatten and the projected days-to-full should recede.",
    whyItMatters:
      "A disk that hits 100% takes the database read-only (or down). Projecting the current growth slope to full gives lead time to act before the cliff, instead of finding out at the wall. The projection is only made within the span the data supports - a short history won't claim a far-future date.",
    remediation:
      "Grow the disk ahead of the projected date (Supabase disk auto-scales, but with a cooldown - don't rely on it under fast growth), and attack the growth source: prune/rotate large tables, drop dead bloat (VACUUM FULL / pg_repack in a window), archive cold data, and check for runaway WAL or unvacuumed dead tuples.",
    docUrl: "https://supabase.com/docs/guides/platform/database-size",
    refs: [{ tier: "fix", label: "Compute and Disk", url: SB_COMPUTE_DISK }],
    reviewed: R,
  },
  checkpoint_pressure: {
    id: "checkpoint_pressure",
    plane: "Compute",
    howToVerify:
      "After raising max_wal_size, re-check the requested-vs-timed checkpoint mix over a window - requested checkpoints should fall back to a small share (most checkpoints timed).",
    whyItMatters:
      "A 'requested' checkpoint is forced because WAL filled before checkpoint_timeout. A high requested share means the DB is checkpointing under write pressure - each checkpoint is a burst of full-page writes and fsync, adding I/O and latency. Timed checkpoints (the interval) are the healthy case.",
    remediation:
      "Raise max_wal_size so WAL can absorb writes between timed checkpoints (fewer forced checkpoints, smoother I/O). On hosted Supabase set it via the Database custom Postgres config - CLI: supabase postgres-config update --config max_wal_size=2GB --project-ref {ref} --experimental (max_wal_size is reload-level: CLI v2 checks the parameter context and applies it with a reload, no restart; confirm with SHOW max_wal_size), or API PUT /v1/projects/{ref}/config/database/postgres; self-hosted can ALTER SYSTEM. A larger max_wal_size grows pg_wal on disk, which can trigger a (billed) disk expansion. On a write-heavy workload this is one of the biggest knobs to turn.",
    docUrl: "https://supabase.com/docs/guides/database/custom-postgres-config",
    reviewed: R,
  },
  wal_archival_backlog: {
    id: "wal_archival_backlog",
    plane: "Storage",
    howToVerify:
      "Confirm the pending-WAL-archival count returns to ~0 and stays there after the archiver / storage issue is resolved.",
    whyItMatters:
      "WAL files pending archival pile up when the archiver can't keep pace or the archive destination is unhealthy. Backlog means point-in-time recovery falls behind (you can't restore to recent moments) and WAL accumulates on the data disk - a stealth contributor to disk fill.",
    remediation:
      "On Supabase WAL archival is platform-managed - if the backlog doesn't self-clear, open a support ticket; meanwhile reduce WAL churn (fewer forced checkpoints, less bloat/churn) and ensure disk headroom. Self-hosted: fix the archive_command destination / network throughput.",
    docUrl: "https://supabase.com/docs/guides/platform/backups",
    reviewed: R,
  },
  connections_ceiling: {
    id: "connections_ceiling",
    plane: "Compute",
    howToVerify:
      "After routing through the pooler / raising the limit, confirm peak backends sit comfortably below max_connections across peak periods.",
    whyItMatters:
      "Peak connections approaching max_connections risks 'too many clients' errors that hard-fail new work, and each backend costs memory (work_mem x concurrency). Sustained near the ceiling means the app is one traffic spike from refusal.",
    remediation:
      "Route clients through the pooler (Supavisor / PgBouncer) in transaction mode so many clients share few backends, cap application pool sizes, and only then consider raising max_connections (it trades RAM for headroom). On Supabase max_connections tracks the compute tier, so if pooled demand is genuinely high the durable fix is sizing up the instance (more connections AND more RAM), not just the setting. Long-lived idle connections are the usual culprit.",
    docUrl: "https://supabase.com/docs/guides/database/connecting-to-postgres",
    refs: [
      {
        tier: "fix",
        label: "Supabase connection management",
        url: "https://supabase.com/docs/guides/database/connection-management",
      },
    ],
    changelogUrl:
      "https://supabase.com/changelog/32755-supabase-connection-pooler-deprecating-session-mode-on-port-6543-on-february-28-2025",
    reviewed: R,
  },
  disk_iops_high: {
    id: "disk_iops_high",
    plane: "Storage",
    howToVerify:
      "Re-check disk I/O after indexing or provisioning more IOPS - utilisation should sit below saturation.",
    whyItMatters:
      "Sustained IOPS near the ceiling throttles every query behind disk I/O, spiking latency. Effective IOPS is the min of compute and disk, so both must be sized - and over-provisioned IOPS is money spent on headroom you never use.",
    remediation:
      "Reduce read/write IOPS via indexing + cache hit. To raise the ceiling instead: provisioning more Disk IOPS in Project Settings > Compute and Disk requires Large compute or above - Nano/Micro/Small/Medium get only the gp3 baseline (3,000 IOPS) plus burst credits, so on those the lever is sizing up compute, not buying IOPS. Effective IOPS = min(compute-supported, provisioned-disk). UI: Project Settings > Compute and Disk. API (Large+): POST /v1/projects/{ref}/config/disk with the new attributes.",
    docUrl: SB_DISK_IO,
    refs: [
      { tier: "fix", label: "Compute and Disk (IOPS/throughput)", url: SB_COMPUTE_DISK },
      { tier: "infra", label: "AWS EBS I/O characteristics", url: AWS_EBS_IO },
    ],
    reviewed: R,
  },
  disk_throughput_high: {
    id: "disk_throughput_high",
    plane: "Storage",
    howToVerify:
      "Re-read the Disk read/write (bytes/s) trend after the change: the p95 of read + write should sit well under the provisioned throughput. The Observability 'Disk IO balance' stat folds throughput and IOPS into one number (the lower remaining balance of the two), so use this series, not that stat, to tell which limit is the busy one.",
    whyItMatters:
      "Throughput is a disk limit of its own, separate from IOPS: large scans, bulk loads, index builds and VACUUM move many bytes per I/O operation, so they can use all of the provisioned MiB/s while IOPS stay far below theirs. Once the limit is reached the disk throttles every query waiting on I/O and latency rises across the board (Supabase compute-and-disk docs: if you hit your IOPS or throughput limit, throttling will occur).",
    remediation:
      'Cut the bytes first: indexes and cache hit for the scans, off-peak scheduling for bulk loads, index builds and backups. To raise the ceiling instead: gp3 starts at 125 MB/s, can be provisioned up to 2,000 MB/s and is billed per MB/s above the included 125 (Supabase disk docs); provisioning more requires Large compute or above, and the effective throughput is the lower of the compute size\'s limit and the disk\'s provisioned value, so check the compute size\'s limit on the Compute and Disk page before buying more - provisioned throughput above that limit is not used. Provisioned throughput is capped by provisioned IOPS (0.25 MB/s per IOPS), so raising it can need IOPS first. UI: Infrastructure settings (Compute and Disk). API: POST /v1/projects/{ref}/config/disk with {"attributes":{"type":"gp3","iops":N,"throughput_mibps":M,"size_gb":G}}.',
    docUrl: SB_COMPUTE_DISK,
    refs: [
      {
        tier: "fix",
        label: "Manage Disk Throughput usage",
        url: "https://supabase.com/docs/guides/platform/manage-your-usage/disk-throughput",
      },
      { tier: "infra", label: "AWS EBS gp3 volumes", url: AWS_EBS_GP },
    ],
    reviewed: R,
  },
  wal_retained_inactive_slot: {
    id: "wal_retained_inactive_slot",
    plane: "Storage",
    sql: "SELECT pg_drop_replication_slot('<slot_name>'); -- only if the consumer is gone",
    howToVerify:
      "Check pg_replication_slots - the inactive slot should be gone and retained WAL should fall.",
    whyItMatters:
      "An inactive replication slot pins WAL indefinitely and will fill the disk - an eventual write outage caused by a consumer that no longer exists.",
    remediation:
      "Drop the abandoned slot if its consumer is gone: SELECT pg_drop_replication_slot('<name>'). An inactive slot pins WAL and will otherwise fill the disk.",
    docUrl: "https://www.postgresql.org/docs/current/warm-standby.html#STREAMING-REPLICATION-SLOTS",
    reviewed: R,
  },
  wal_slot_lag: {
    id: "wal_slot_lag",
    plane: "Storage",
    howToVerify:
      "Check retained WAL in pg_replication_slots - it should shrink once the consumer catches up.",
    whyItMatters:
      "A large WAL backlog on an active slot means a slow downstream consumer; the retained WAL grows disk use and risks the same disk-full write outage.",
    remediation:
      "Speed up or fix the downstream consumer (Realtime / logical-replication subscriber) so the slot advances - retained WAL only frees once its restart_lsn moves. If the consumer is defunct, drop the slot.",
    docUrl: "https://www.postgresql.org/docs/current/warm-standby.html#STREAMING-REPLICATION-SLOTS",
    reviewed: R,
  },

  // --- Config & memory ---
  cache_hit_low: {
    id: "cache_hit_low",
    plane: "Config",
    howToVerify:
      "Re-check the cache-hit ratio (supabase inspect db cache) - it should climb toward 99% after indexing or more RAM.",
    whyItMatters:
      "Below the 99% target, reads fall through to disk - higher latency and IOPS, and a signal the working set no longer fits in RAM (a memory/compute sizing decision, not just a knob).",
    remediation:
      "Below the 99% target, reads hit disk. Aim for >= 99%: improve via better indexing on hot tables and more RAM (a larger compute tier gives Postgres more memory to cache with) rather than only raising shared_buffers - a working set larger than RAM is a sizing decision, not a knob.",
    docUrl: "https://supabase.com/docs/guides/platform/performance#hit-rate",
    refs: [{ tier: "fix", label: "Debugging performance", url: SB_DEBUG_PERF }],
    reviewed: R,
  },
  idle_in_txn_open: {
    id: "idle_in_txn_open",
    plane: "Connections",
    sql: "-- find the culprit, then close/cancel it if safe:\nSELECT pid, usename, state, now()-state_change AS idle_for, query\nFROM pg_stat_activity\nWHERE state = 'idle in transaction'\nORDER BY state_change;\n-- SELECT pg_terminate_backend(<pid>);",
    howToVerify:
      "Re-check pg_stat_activity - no backend should sit in 'idle in transaction' for more than a few seconds under normal operation.",
    whyItMatters:
      "A backend that has BEGUN a transaction and gone idle holds its locks and pins the xmin horizon for the WHOLE database - autovacuum can't reclaim dead tuples newer than that snapshot, so bloat and wraparound risk climb until the transaction ends. It's a common ORM/pool bug (a connection checked out mid-transaction and never committed).",
    remediation:
      "Find and fix the client holding the transaction open (missing commit/rollback in app or pool code). As a guardrail set idle_in_transaction_session_timeout so Postgres auto-aborts abandoned transactions.",
    docUrl: "https://www.postgresql.org/docs/current/runtime-config-client.html",
    reviewed: R,
  },
  idle_in_txn_timeout_off: {
    id: "idle_in_txn_timeout_off",
    plane: "Config",
    sql: "-- per role (fine to tune the value):\nALTER ROLE authenticator SET idle_in_transaction_session_timeout = '2min';\n-- or globally, then reload:\nALTER DATABASE postgres SET idle_in_transaction_session_timeout = '2min';",
    howToVerify: "SHOW idle_in_transaction_session_timeout - it should return a non-zero value.",
    whyItMatters:
      "With no idle-in-transaction timeout, an abandoned transaction pins the xmin horizon, blocking autovacuum and driving bloat + wraparound risk across the whole database.",
    remediation:
      "Set a concrete bound so abandoned transactions cannot pin the xmin horizon: '2min' is a safe default for most roles (raise to '5min'-'10min' for long batch/ETL roles). Set it per role (authenticator/postgres/custom) or on the database.",
    docUrl: "https://www.postgresql.org/docs/current/runtime-config-client.html",
    reviewed: R,
  },
  statement_timeout_off: {
    id: "statement_timeout_off",
    plane: "Config",
    sql: "-- per role (recommended - matches Supabase's own per-role defaults):\nALTER ROLE authenticator SET statement_timeout = '30s';\n-- or set the global cap for any role without its own:\nALTER DATABASE postgres SET statement_timeout = '60s';",
    howToVerify:
      "Query pg_roles.rolconfig for the role (per-role settings don't show via SHOW), or SHOW statement_timeout for the global cap - it should return a non-zero value.",
    whyItMatters:
      "With no statement_timeout, a runaway query runs unbounded - holding locks, pinning resources, and degrading everyone until it finishes or is manually killed. Supabase ships per-role defaults (anon 3s, authenticated 8s), but the postgres role and any custom roles are only bounded by the 2min global cap, so a global 0 leaves them uncapped.",
    remediation:
      "Set a concrete cap. Good starting values: interactive/API roles '30s'-'60s', analytics/batch roles '2min'-'5min'. Supabase's own defaults are anon 3s and authenticated 8s; set the postgres role and any custom roles explicitly (they otherwise inherit only the 2min global cap). Per-role: ALTER ROLE <role> SET statement_timeout = '30s'; global: ALTER DATABASE postgres SET statement_timeout = '60s'.",
    docUrl: "https://supabase.com/docs/guides/database/postgres/timeouts",
    reviewed: R,
  },

  // --- Point-in-time locks ---
  blocking_locks: {
    id: "blocking_locks",
    plane: "Query",
    sql: "-- identify the blocker in pg_stat_activity, then if safe:\nSELECT pg_cancel_backend(<blocking_pid>);",
    howToVerify:
      "Re-check pg_stat_activity / the blocking view - no rows should remain blocked once the blocker clears.",
    whyItMatters:
      "A blocking lock chain stalls every waiter behind it - user-facing latency or timeouts concentrated on the locked rows/tables.",
    remediation:
      "A blocking lock chain exists. Identify the blocker in pg_stat_activity and cancel it if safe: SELECT pg_cancel_backend(<pid>). Look for long transactions holding locks.",
    docUrl: "https://www.postgresql.org/docs/current/monitoring-stats.html",
    reviewed: R,
  },
  long_running: {
    id: "long_running",
    plane: "Query",
    howToVerify:
      "Watch pg_stat_activity for a large query_start age - nothing should exceed 5 minutes.",
    whyItMatters:
      "Queries over 5 minutes hold resources and (in a transaction) block autovacuum; they usually signal a missing index or an unbounded scan that will only get slower.",
    remediation:
      "Identify the statement in pg_stat_activity (query_start age), add the missing index or set a statement_timeout to bound it - a long transaction also blocks autovacuum.",
    docUrl: "https://www.postgresql.org/docs/current/monitoring-stats.html",
    refs: [{ tier: "fix", label: "Debugging performance", url: SB_DEBUG_PERF }],
    reviewed: R,
  },

  // --- Functions ---
  fn_5xx: {
    id: "fn_5xx",
    plane: "Functions",
    howToVerify: "Watch the function's invocation stats - the 5xx rate should return below 1%.",
    whyItMatters:
      "Server errors are failed user requests - direct product impact. A sustained 5xx rate is an SLA-breach signal, not a cosmetic one.",
    remediation:
      "Investigate the function's logs for the 5xx cause (Edge Functions > your function > Logs, or the Logs Explorer). Track p95 latency > 1s and error rate > 1% as SLA triggers.",
    docUrl: "https://supabase.com/docs/guides/functions/logging",
    reviewed: R,
  },

  // --- Compute / memory (metrics-derived) ---
  deadlocks: {
    id: "deadlocks",
    plane: "Query",
    howToVerify:
      "Check pg_stat_database.deadlocks over the next window - the count should stop increasing.",
    whyItMatters:
      "Deadlocks abort a transaction outright, surfacing as errors to users. Recurring deadlocks mean inconsistent lock ordering that will keep failing writes until fixed.",
    remediation:
      "Order writes in a consistent sequence across transactions and take row locks in a fixed order; keep transactions short. Investigate the involved statements in the logs to find the conflicting lock order.",
    docUrl: "https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-DEADLOCKS",
    reviewed: R,
  },
  work_mem_spill: {
    id: "work_mem_spill",
    plane: "Config",
    howToVerify:
      "Watch temp-file bytes (pg_stat_database.temp_bytes) - spill should drop after raising work_mem or indexing.",
    whyItMatters:
      "Sorts/hash joins spilling to disk are far slower than in-memory and add IOPS. Raising work_mem fixes latency, but total = max_connections x work_mem must stay within RAM or you risk OOM.",
    remediation:
      "Sorts/hash joins are spilling to disk (temp files). Raise work_mem for the offending queries - the Supabase default is small (usually a few MB), so try '16MB'-'64MB' per-role or per-session (SET work_mem = '32MB'), or reduce the sort/hash volume with better indexing. Keep the ceiling max_connections x work_mem within RAM so you don't OOM - tune per-session, not globally.",
    docUrl: "https://www.postgresql.org/docs/current/runtime-config-resource.html",
    reviewed: R,
  },
  realtime_postgres_changes: {
    id: "realtime_postgres_changes",
    plane: "Realtime",
    howToVerify:
      "Check active logical replication slots and Realtime subscriptions - postgres_changes usage should fall after moving to Broadcast.",
    whyItMatters:
      "postgres_changes holds a logical replication slot and polls it per WAL record; it does not scale and can pin WAL. Broadcast is the scalable, cheaper-at-load path.",
    remediation:
      "postgres_changes has active subscriptions. It acquires a logical replication slot and polls it (appending subscription IDs per WAL record) and does not scale as well as Broadcast. For scale/security, migrate to realtime.broadcast_changes() triggers.",
    docUrl: "https://supabase.com/docs/guides/realtime/subscribing-to-database-changes",
    reviewed: R,
  },

  // --- Security config (Management API: auth / network / SSL) ---
  network_restrictions_open: {
    id: "network_restrictions_open",
    plane: "Config",
    howToVerify:
      "Re-check the Database Settings page (/dashboard/project/_/database/settings) > Network Restrictions (or GET /v1/projects/{ref}/network-restrictions) - dbAllowedCidrs should list only your egress ranges, not 0.0.0.0/0.",
    whyItMatters:
      "With no CIDR allowlist the Postgres port is reachable from any IP on the internet, so the database's exposure rests entirely on credentials + RLS. Restricting to known egress ranges removes the whole class of drive-by connection + brute-force attempts.",
    remediation:
      'Add your application/egress CIDR ranges so only they can reach Postgres; keep it tight - avoid 0.0.0.0/0. UI: Database Settings page (/dashboard/project/_/database/settings) > Network Restrictions. API: POST /v1/projects/{ref}/network-restrictions/apply with {"dbAllowedCidrs": ["1.2.3.0/24"]}.',
    docUrl: "https://supabase.com/docs/guides/platform/network-restrictions",
    changelogUrl:
      "https://supabase.com/changelog/20522-supavisor-starts-enforcing-network-restrictions",
    reviewed: R,
  },
  hba_weak_auth: {
    id: "hba_weak_auth",
    plane: "Config",
    howToVerify:
      "Inspect pg_hba_file_rules for trust/password/ident auth on a non-loopback address; those rows should not exist for a public database. Confirm the offending rule against the intended access model.",
    whyItMatters:
      "A trust rule accepts connections with NO password; password/ident are weak or spoofable. From a non-loopback source that means anyone reaching the port can connect (or downgrade) - a direct authentication bypass, independent of RLS. (This is NOT the TLS posture: Supabase terminates SSL at the proxy, so a plain scram-sha-256 host rule is normal and not flagged.)",
    remediation:
      "Remove or tighten the rule so non-loopback connections require scram-sha-256 (or cert). Loopback trust (127.0.0.1 / ::1) is normal; a non-loopback trust/password/ident rule almost always indicates a misconfiguration.",
    docUrl: "https://www.postgresql.org/docs/current/auth-pg-hba-conf.html",
    reviewed: R,
  },
  pitr_absent: {
    id: "pitr_absent",
    plane: "Backups",
    howToVerify:
      "Confirm archive_mode=on and that pg_stat_archiver.archived_count increases, verify the WAL objects reach off-site storage, and perform a restore drill to a chosen point in time.",
    whyItMatters:
      "Without continuous WAL archiving, recovery is limited to the daily physical/logical backup - you could lose up to a day of writes. Shipping WAL to independent storage allows recovery to a later point in time. NOTE: archive_mode is inferred from SQL and isn't a guaranteed 1:1 with a managed PITR add-on; on an idle project WAL backups may be skipped even with managed PITR on, so verify before acting.",
    remediation:
      "Set archive_mode=on and configure archive_command or a WAL archiver to copy WAL off-site. Keep the base backup and WAL on independent storage, and test restoring to a point in time. For non-production projects daily backups may be sufficient. On a hosted Supabase project archive_mode is platform-managed; use the PITR add-on instead.",
    docUrl: "https://www.postgresql.org/docs/current/continuous-archiving.html",
    reviewed: R,
  },
  ssl_not_enforced: {
    id: "ssl_not_enforced",
    plane: "Config",
    howToVerify:
      "Re-check GET /ssl-enforcement - currentConfig.database should be true; a psql connect with sslmode=disable should then be refused.",
    whyItMatters:
      "Without SSL enforcement the server still accepts unencrypted connections, so a misconfigured client can send credentials and data in plaintext - interceptable on the network path. Enforcing TLS closes that downgrade.",
    remediation:
      'Enable SSL enforcement in the Database Settings page (/dashboard/project/_/database/settings) > SSL Configuration, or PUT /v1/projects/{ref}/ssl-enforcement with {"requestedConfig":{"database":true}}, so unencrypted connections are refused. Confirm clients use sslmode=require first.',
    docUrl: "https://supabase.com/docs/guides/platform/ssl-enforcement",
    reviewed: R,
  },
  auth_email_autoconfirm: {
    id: "auth_email_autoconfirm",
    plane: "Auth",
    howToVerify:
      "Re-check GET /config/auth - mailer_autoconfirm should be false; a new signup should require clicking the confirmation link before the session is issued.",
    whyItMatters:
      "With email auto-confirm on, GoTrue issues a session without verifying the address, so anyone can sign up under an address they don't control - an account-farming and phishing-pretext surface, and it lets bogus emails accumulate.",
    remediation:
      "Turn OFF 'Confirm email' auto-confirm so new signups must confirm their address, unless you verify ownership another way. UI: Authentication > Providers > Email. API: PATCH /v1/projects/{ref}/config/auth with {\"mailer_autoconfirm\": false}.",
    docUrl: "https://supabase.com/docs/guides/auth/passwords",
    reviewed: R,
  },
  auth_mfa_disabled: {
    id: "auth_mfa_disabled",
    plane: "Auth",
    howToVerify:
      "Re-check GET /config/auth - at least one mfa_*_verify_enabled should be true, and users can then enrol a second factor.",
    whyItMatters:
      "With no MFA factor enabled project-wide, users cannot add a second factor, so any credential leak is a full account takeover. Enabling TOTP (a project setting, then opt-in per user) adds the standard phishing-resistant second step.",
    remediation:
      "Enable at least one MFA factor so users can enrol a second factor (TOTP is the low-friction default). UI: Authentication > Multi-Factor (/dashboard/project/_/auth/mfa). API: PATCH /v1/projects/{ref}/config/auth (the MFA enable fields).",
    docUrl: "https://supabase.com/docs/guides/auth/auth-mfa",
    reviewed: R,
  },
  auth_weak_password_policy: {
    id: "auth_weak_password_policy",
    plane: "Auth",
    howToVerify:
      "Re-check GET /config/auth - password_min_length should be >= 8 and password_hibp_enabled true; a weak/known-breached password should be rejected at signup.",
    whyItMatters:
      "A short minimum length and no breached-password check let users pick guessable or already-leaked passwords, which is the entry point for credential-stuffing takeovers. Raising the floor + enabling HIBP blocks the weakest credentials up front.",
    remediation:
      "Set password min length to >= 8 (ideally with required character classes) and enable leaked-password protection (HIBP). UI: Authentication > Providers > Email. API: PATCH /v1/projects/{ref}/config/auth (the password-policy fields).",
    docUrl: "https://supabase.com/docs/guides/auth/password-security",
    reviewed: R,
  },
  auth_anonymous_users: {
    id: "auth_anonymous_users",
    plane: "Auth",
    howToVerify:
      "Re-check GET /config/auth - external_anonymous_users_enabled reflects the setting; confirm RLS on user-facing tables distinguishes anon from authenticated.",
    whyItMatters:
      "Anonymous sign-ins are a legitimate feature but let anyone mint a real user row without any identity, so unbounded they enable row-spam and abuse. It only matters that RLS + rate limits are written with that in mind - flagged as awareness, not a defect.",
    remediation:
      'Confirm RLS policies and rate limits account for un-verified anon users. If the app doesn\'t use anonymous auth, disable it. UI: Authentication > Providers (/dashboard/project/_/auth/providers, Anonymous sign-ins). API: PATCH /v1/projects/{ref}/config/auth with {"external_anonymous_users_enabled": false}.',
    docUrl: "https://supabase.com/docs/guides/auth/auth-anonymous",
    reviewed: R,
  },
  auth_long_jwt: {
    id: "auth_long_jwt",
    plane: "Auth",
    howToVerify:
      "Re-check GET /config/auth - jwt_exp should be <= 3600 (1h); a leaked access token then stops working within that window.",
    whyItMatters:
      "The access token can't be revoked before it expires, so a long jwt_exp widens the window a stolen token stays valid. The default 3600s (1h) balances that against refresh churn; much larger values extend the blast radius of a leak.",
    remediation:
      'Lower the access-token expiry (jwt_exp) toward the 3600s (1h) default unless a longer session is a deliberate tradeoff; refresh tokens keep sessions alive without a long-lived access token. UI: Project Settings > JWT Keys (not the Auth > Sessions page). API: PATCH /v1/projects/{ref}/config/auth with {"jwt_exp": 3600}.',
    docUrl: "https://supabase.com/docs/guides/auth/sessions",
    reviewed: R,
  },

  // --- Extensions (SQL-derived; both PAT read-only + superuser tiers) ---
  pgvector_unindexed: {
    id: "pgvector_unindexed",
    plane: "Query",
    sql: "-- HNSW (fast, higher build cost) - tune m / ef_construction to recall:\nCREATE INDEX ON <schema>.<table> USING hnsw (<column> vector_cosine_ops);\n-- or IVFFlat (cheaper build; set lists ~ rows/1000):\n-- CREATE INDEX ON <schema>.<table> USING ivfflat (<column> vector_l2_ops) WITH (lists = 100);",
    howToVerify:
      "EXPLAIN a distance-ordered query (ORDER BY <col> <-> $1 LIMIT k) - it should use the ivfflat/hnsw index, not a full scan. Match the opclass (cosine/l2/ip) to your query operator.",
    whyItMatters:
      "A vector column queried by distance without an ANN index does an exact scan of every row per query, so similarity-search latency scales with table size and burns CPU - the classic pgvector slow path. It is worse when the vector is wide (>~500 dims): the vector type defaults to EXTENDED storage, so those values are TOASTed, and each exact scan de-toasts them from disk - and TOAST also defeats parallel seq scans. An HNSW index turns search into an index lookup (vectors live in the index, largely sidestepping de-toast).",
    remediation:
      "The column must declare its dimensions first - pgvector refuses an HNSW or IVFFlat index on a bare vector column (ERROR: column does not have dimensions), so ALTER COLUMN ... TYPE vector(<n>) where needed. Then add an ANN index - HNSW (opclass matching your operator: vector_cosine_ops / vector_l2_ops / vector_ip_ops); search then hits the index instead of exact-scanning + de-toasting the heap. For wide vectors also consider halfvec (float16, halves storage + index size at ~equal recall) or, if dimensions are small enough to fit inline, ALTER COLUMN ... SET STORAGE PLAIN (needs a table rewrite) so exact scans stay in-heap and can go parallel.",
    docUrl: "https://supabase.com/docs/guides/ai/vector-indexes",
    reviewed: R,
  },
  vector_index_economics: {
    id: "vector_index_economics",
    plane: "Storage",
    sql: "-- reindex the fp32 column as half precision (halfvec type added in pgvector 0.7.0), ~half the index at equal recall:\nCREATE INDEX CONCURRENTLY <new_idx> ON <schema>.<table> USING hnsw ((<column>::halfvec(<dims>)) halfvec_cosine_ops);\n-- flip queries to the halfvec operator, verify recall on a held-out set, then DROP INDEX CONCURRENTLY <old_idx>;",
    howToVerify:
      "Compare pg_relation_size of the old and new index, and pin recall: run a fixed set of distance queries against both indexes (pinned by primary key, not OFFSET pagination) and compare top-k overlap. Measure, don't assume - a prior 'identical recall' claim turned out to be an unpinned-OFFSET artifact; real halfvec recall was 92.5% vs 91.5% full precision (equal within noise).",
    whyItMatters:
      "An HNSW/IVFFlat index over a full-precision vector column stores every vector at float32 inside the index, so on a large table the ANN index alone can rival the heap and dominate database size (measured: 1,043 MB full-precision HNSW vs 597 MB halfvec on the same 384-dim corpus). Disk is provisioned and billed on total size, so an oversized index is a recurring capacity cost, not a one-off.",
    remediation:
      "If the workload tolerates float16 (most embedding models do at equal recall), rebuild the index over the halfvec cast - the column keeps full precision, only the index halves. Requires pgvector >= 0.7.0. For very high-dimensional columns consider dimensionality reduction or Matryoshka truncation first - smaller dims beat narrower floats.",
    docUrl: "https://supabase.com/docs/guides/ai/vector-indexes",
    reviewed: R,
  },
  filtered_vector_query: {
    id: "filtered_vector_query",
    plane: "Query",
    sql: "-- confirm the ANN index survives the filter:\nEXPLAIN (ANALYZE, BUFFERS)\nSELECT ... FROM <table> WHERE <filter> ORDER BY <vec> <=> $1 LIMIT k;\n-- look for an Index Scan using the hnsw/ivfflat index, NOT a Seq Scan + top-N heapsort",
    howToVerify:
      "EXPLAIN the flagged statement: the plan must show the ANN index being scanned. If it seq-scans + sorts, restructure: move the vector search into a CROSS JOIN LATERAL against the filtered row set, or use pgvector's iterative index scans (strict_order/relaxed_order) so post-filtering happens inside the scan. Caveat: pg_stat_statements.track=top records only top-level statements - distance queries inside SQL functions are invisible here.",
    whyItMatters:
      "HNSW/IVFFlat indexes accelerate ORDER BY distance LIMIT k, but a WHERE filter is applied after the index scan: the statement can return fewer rows than k (local lab, 100,000 rows, a filter keeping 4% of them: 1.5-1.75 of 10 rows, recall 0.13-0.17), or the planner can pick an exact scan + sort instead. A CTE or subquery around the search that returns the distance for every row gives up the index too (see vector_query_no_index_shape; one measured source-filtered search went 8.4s -> 0.21s once its materialized CTE was removed). pg_stat_statements shows the statement is slow; only the plan shows why.",
    remediation:
      "EXPLAIN the statement and check the ANN index appears under the filter. If a filter on a global HNSW index returns too few rows: on pgvector 0.8.0 or later SET hnsw.iterative_scan = relaxed_order (or strict_order to keep exact distance order) in the transaction that runs the query - about twice the blocks of the plain scan at a 4% filter in a local lab; for a filter keeping under about 1% of rows compare with a B-tree on the filter column, which read fewer blocks - or add a partial index matching a constant filter, or partition by the filter column. Keep the distance out of any CTE or subquery that is sorted outside it (vector_query_no_index_shape).",
    docUrl: "https://supabase.com/docs/guides/ai/vector-indexes",
    reviewed: R,
  },
  vector_query_no_index_shape: {
    id: "vector_query_no_index_shape",
    plane: "Query",
    sql: "-- the index serves only the bare distance, ascending, with the LIMIT in the same query block;\n-- a similarity column in the select list keeps it:\nSELECT id, 1 - (embedding <=> $1) AS similarity\nFROM <table>\nORDER BY embedding <=> $1\nLIMIT <k>;\n-- then confirm the plan:\nEXPLAIN (ANALYZE, BUFFERS) <the statement>;\n-- look for an Index Scan using the hnsw/ivfflat index, not a Seq Scan + Sort or a CTE Scan",
    howToVerify:
      "EXPLAIN (ANALYZE, BUFFERS) the statement: it should show an Index Scan using the HNSW or IVFFlat index and read a small fraction of the table's blocks, not a Seq Scan of the whole table followed by a Sort or CTE Scan. After the rewrite, pg_stat_statements blocks per call (shared_blks_hit + shared_blks_read, over calls) should fall from about the table's block count to a few hundred, and the index's idx_scan should start to rise.",
    whyItMatters:
      "pgvector's HNSW and IVFFlat indexes serve only an index scan ordered by the bare distance operator (ORDER BY embedding <=> $1 LIMIT k). When the distance is computed for every row first - a MATERIALIZED CTE (or a CTE read twice, which Postgres materializes) or an OFFSET subquery that returns it as a column, or an ORDER BY on an expression such as 1 - (embedding <=> $1), including through an output alias or a subquery column - the planner scores the whole table and sorts it. In a local Docker lab (pgvector 0.8.7, PostgreSQL 17.12, 100,000 rows x 384 dimensions, 8 loads of the dataset) those shapes used no index in 8 of 8 loads, read 20,000 blocks against about 800 and ran 16.5 to 21.9 times the plain query's median (21.55-27.76 ms against 1.06-1.6 ms on a warm cache); the cost grows with the table. The keyword MATERIALIZED is not the cause: a MATERIALIZED CTE with ORDER BY and LIMIT inside kept the index. A selective WHERE inside the CTE shrinks the work (the lab's filtered CTE ran on the filter column's B-tree). The statement text is the evidence here: the plan decides.",
    remediation:
      "Order by the bare distance, ascending, with the LIMIT in the same query block (ORDER BY embedding <=> $1 LIMIT k), and return the similarity as a select-list column (1 - (embedding <=> $1) AS similarity): that form kept the index in a local EXPLAIN. A threshold in WHERE does not stop the index scan when the ORDER BY is the bare distance; it filters the scanned rows. A CTE or subquery around the search is fine with ORDER BY ... LIMIT inside it (the pgvector README shows that form); re-sort the k rows in the outer query if you need another order. A CTE that returns the distance and is read twice is materialized: read it once, or put ORDER BY ... LIMIT inside it.",
    docUrl: "https://supabase.com/docs/guides/ai/vector-indexes/hnsw-indexes",
    refs: [
      { tier: "mechanism", label: "pgvector README", url: "https://github.com/pgvector/pgvector" },
      {
        tier: "mechanism",
        label: "PostgreSQL manual: CTE materialization",
        url: "https://www.postgresql.org/docs/current/queries-with.html",
      },
    ],
    reviewed: R,
  },
  hnsw_partial_never_scanned: {
    id: "hnsw_partial_never_scanned",
    plane: "Storage",
    sql: "-- partial HNSW indexes with their scan counts, least used first:\nSELECT s.schemaname, s.indexrelname, s.idx_scan, pg_size_pretty(pg_relation_size(s.indexrelid)) AS size, pg_get_indexdef(s.indexrelid) AS def\nFROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid\nWHERE i.indpred IS NOT NULL AND pg_get_indexdef(s.indexrelid) LIKE '%USING hnsw%'\nORDER BY s.idx_scan, pg_relation_size(s.indexrelid) DESC;\n-- after a full workload cycle, for a tenant nobody queries:\nDROP INDEX CONCURRENTLY <schema>.<index>;",
    howToVerify:
      "Re-read pg_stat_user_indexes.idx_scan after a full workload cycle (a month for periodic jobs), on every server that serves reads: scans on a read replica are counted on the replica. For a tenant you keep, EXPLAIN its search with the tenant value bound the way the application binds it: a literal or custom plan should scan the matching partial index, a generic plan will not.",
    whyItMatters:
      "A per-tenant partial HNSW index is maintained by every write that matches its predicate and takes disk, and it is scanned only when the plan carries the predicate value as a constant. In a local lab with 50 per-tenant partial indexes and a workload that queried 10 tenants, the 40 never scanned held 70,123,520 of the 205,373,440 bytes all 50 occupied, about what the one global index over the same rows takes (204,808,192 bytes). A prepared statement under a generic plan scanned the global index and filtered after it, so idx_scan 0 can also mean the statements that need the index cannot reach it, and statements in a no-index shape (vector_query_no_index_shape) leave every HNSW index at 0.",
    remediation:
      "After a full workload cycle, drop the partial indexes of tenants that never query with a literal or custom plan (DROP INDEX CONCURRENTLY). If the tenants' statements run under generic plans (prepared statements, plan_cache_mode = force_generic_plan), the global index serves them with the filter applied after the scan: see filtered_vector_query for iterative scans. Keep a tenant's partial index only when its statement's plan scans it.",
    docUrl: "https://www.postgresql.org/docs/current/indexes-partial.html",
    refs: [
      { tier: "mechanism", label: "pgvector README", url: "https://github.com/pgvector/pgvector" },
      {
        tier: "mechanism",
        label: "PostgreSQL manual: PREPARE (generic and custom plans)",
        url: "https://www.postgresql.org/docs/current/sql-prepare.html",
      },
    ],
    reviewed: R,
  },
  queue_poll_pressure: {
    id: "queue_poll_pressure",
    plane: "Query",
    sql: "-- a partial index matching the poll predicate keeps the SELECT O(remaining) and self-empties:\nCREATE INDEX CONCURRENTLY <idx> ON <table> (<order_col>) WHERE <pending_predicate>;",
    howToVerify:
      "Re-check pg_stat_statements after indexing: the poll statement's mean_exec_time should stop growing as the pending set shrinks, and its share of total time should fall.",
    whyItMatters:
      "A SELECT ... FOR UPDATE SKIP LOCKED poll loop re-scans the same shrinking candidate set on every cycle - as the queue drains, each poll takes LONGER relative to the work it finds (measured: a backfill poll ran 75k times at 1.19s mean, ending at 81% of total database exec time). The table also churns dead tuples from the claim/delete pattern, feeding autovacuum.",
    remediation:
      "Add a partial index ON the poll's ORDER BY column WHERE the pending predicate holds - the poll becomes O(remaining) and the index self-empties when the queue drains. Keep the queue table's autovacuum aggressive (per-table autovacuum_vacuum_scale_factor low) since SKIP LOCKED claims generate update/delete churn.",
    docUrl: "https://www.postgresql.org/docs/current/indexes-partial.html",
    reviewed: R,
  },
  recursive_cte_heavy: {
    id: "recursive_cte_heavy",
    plane: "Query",
    sql: "-- the recursive term's join/lookup columns need a plain b-tree:\nEXPLAIN (ANALYZE) <the recursive query>;\n-- the Recursive Union's inner scan should be an Index Scan, not a Seq Scan of the edge table",
    howToVerify:
      "EXPLAIN the statement: the recursive term (the part under Recursive Union that re-reads the working table) should hit an index on the join columns. If it seq-scans, add the index on the traversal key (for an edge table, the direction you traverse: (source) for outbound, (target) for inbound). Caveat: pg_stat_statements.track=top (the common default) records only top-level statements - a recursive CTE inside a SQL function is invisible here, so absence of a hit does not prove absence of the workload.",
    whyItMatters:
      "WITH RECURSIVE queries (graph traversal, hierarchy walks) execute their recursive term once per level; if that term seq-scans the edge/table relation, cost multiplies by depth. A recursive CTE appearing in the top-by-time statements means the traversal itself is a first-class workload and worth indexing for directly.",
    remediation:
      "Index the recursive term's join columns (for edge tables: the column you traverse from, typically (source) or (target) - both if you traverse both directions). If cycles are possible, add a cycle-detection column (CYCLE clause) instead of relying on application-side guards.",
    docUrl: "https://www.postgresql.org/docs/current/queries-with.html",
    reviewed: R,
  },
  checkpoint_pressure_counters: {
    id: "checkpoint_pressure_counters",
    plane: "Config",
    sql: "-- self-hosted: reload-level GUC, no restart\nALTER SYSTEM SET max_wal_size = '<4-8x current>';\nSELECT pg_reload_conf();\n-- hosted Supabase: supabase postgres-config update --config max_wal_size=<4-8x current> --project-ref {ref} --experimental\n-- (reload-level: the CLI applies it with a reload, no restart); confirm with SHOW max_wal_size",
    howToVerify:
      "After the change and some load, re-read the counters (pg_stat_checkpointer on PG17+, pg_stat_bgwriter before): the requested share of new checkpoints should fall well under the timed share. A Prometheus-backed project gets the windowed version of this same signal from the checkpoint_pressure trend finding instead.",
    whyItMatters:
      "A requested checkpoint fires because WAL filled max_wal_size before checkpoint_timeout elapsed - the database is being forced to flush on WAL pressure rather than on its own schedule. Each forced checkpoint is a burst of writes + fsyncs, so a high requested share shows up as periodic I/O spikes and latency jitter that point-in-time query stats never explain. These are cumulative counters since stats_reset, so read the SHARE, not the absolute counts.",
    remediation:
      "Raise max_wal_size so checkpoints go back to being mostly timed, and keep checkpoint_completion_target at 0.9 so each one spreads its writes over the interval. Complements the trends-based checkpoint_pressure finding; this counter read fires when there are no trends, or when the trend window since the last stats reset is too short to trust.",
    docUrl: "https://www.postgresql.org/docs/current/wal-configuration.html",
    reviewed: R,
  },
  client_backend_writes_high: {
    id: "client_backend_writes_high",
    plane: "Config",
    sql: "-- postgresql.conf (reload, no restart); example values, size to the evidence:\nALTER SYSTEM SET bgwriter_lru_maxpages = 1000;\nALTER SYSTEM SET bgwriter_lru_multiplier = 4.0;\nSELECT pg_reload_conf();\n-- hosted Supabase: check the custom-config supported-parameters list before relying on these two",
    howToVerify:
      "After the change and a representative stretch of load, read pg_stat_io again (SELECT backend_type, writes FROM pg_stat_io WHERE object = 'relation' AND context = 'normal') and compare the DELTA of client backend writes with the one of background writer and checkpointer - the client share should fall. pg_stat_bgwriter.maxwritten_clean should stop growing (or grow much slower) once bgwriter_lru_maxpages is no longer the limit.",
    whyItMatters:
      "A client backend that needs a free buffer and finds only dirty ones writes a block out itself before it can continue, so that write is wait time inside a user query instead of background work. The Postgres docs say backends should normally rely on the checkpointer and background writer for this, and that large numbers of writes by client backends could indicate misconfigured shared buffers or checkpointer. pg_stat_io cannot tell which; a background writer that keeps stopping at bgwriter_lru_maxpages (maxwritten_clean) is the direct evidence of a too-low cap, a small shared_buffers or a checkpointer that spreads writes too thin are the other readings.",
    remediation:
      "If maxwritten_clean is large, raise bgwriter_lru_maxpages (default 100 = at most 500 buffers/s at the default 200ms delay) and, when the write rate follows demand poorly, bgwriter_lru_multiplier (default 2.0; larger values leave more clean buffers ready for demand spikes). Both are postgresql.conf-only (reload). If maxwritten_clean is ~0, the background writer is not the limit: check shared_buffers against the working set and the checkpointer pacing (max_wal_size, checkpoint_completion_target) instead. The extra background writes cost I/O when nothing needs them, so move in steps and re-measure.",
    docUrl: "https://www.postgresql.org/docs/current/monitoring-stats.html",
    refs: [
      {
        tier: "fix",
        label: "Background writer settings",
        url: "https://www.postgresql.org/docs/current/runtime-config-resource.html",
      },
      {
        tier: "mechanism",
        label: "pg_stat_bgwriter",
        url: "https://www.postgresql.org/docs/current/monitoring-stats.html#MONITORING-PG-STAT-BGWRITER-VIEW",
      },
    ],
    reviewed: R,
  },
  jit_overhead: {
    id: "jit_overhead",
    plane: "Query",
    sql: "-- OLTP workload paying JIT compile time per call:\nALTER ROLE <app_role> SET jit = off;\n-- or keep JIT for analytics but raise the bar: ALTER SYSTEM SET jit_above_cost = '<higher>';",
    howToVerify:
      "Re-run the flagged statement with jit on vs off (SET jit = off in a session) and compare total time - if off is faster, the compile cost was not being repaid. pg_stat_statements jit_* columns should then show ~0 for it.",
    whyItMatters:
      "JIT compilation (LLVM) makes long analytical queries faster but charges compile time (generation, inlining, optimization and emission) to EVERY execution of any query the planner estimates above jit_above_cost. On short OLTP statements the estimate can still cross the threshold (wide rows, many expressions), and then each call pays compile time it never recoups - the statement looks slow in pg_stat_statements with no I/O or lock explanation.",
    remediation:
      "If the flagged statements are short OLTP queries, disable JIT for the application role (ALTER ROLE ... SET jit = off) rather than globally; if they are genuine analytics, leave it. A middle path is raising jit_above_cost so only heavy plans compile.",
    docUrl: "https://www.postgresql.org/docs/current/jit-decision.html",
    reviewed: R,
  },
  extensions_outdated: {
    id: "extensions_outdated",
    plane: "Config",
    sql: "ALTER EXTENSION <extension> UPDATE;",
    howToVerify:
      "Re-check extversion in pg_extension against pg_available_extensions.default_version - they should match after the update.",
    whyItMatters:
      "An installed extension behind the platform's available version misses bug/perf/security fixes shipped upstream. Updating is a cheap ALTER EXTENSION vs carrying known issues.",
    remediation:
      "Update lagging extensions to the platform's available version (ALTER EXTENSION <name> UPDATE), or via the Database > Extensions page.",
    docUrl: "https://supabase.com/docs/guides/database/extensions",
    reviewed: R,
  },
  cron_job_failing: {
    id: "cron_job_failing",
    plane: "Config",
    sql: "-- inspect the failures (message column carries the error):\nSELECT j.jobname, r.status, r.return_message, r.start_time\nFROM cron.job_run_details r JOIN cron.job j ON j.jobid = r.jobid\nWHERE r.status = 'failed' AND r.start_time > now() - interval '7 days'\nORDER BY r.start_time DESC;",
    howToVerify:
      "After fixing, cron.job_run_details shows status='succeeded' for the job's subsequent runs and no new failed rows.",
    whyItMatters:
      "A scheduled job that fails is a silent automation outage - the ETL/refresh/cleanup it does just stops, and nothing surfaces it until data is stale or something downstream breaks. This is read straight from the run log, so it's a confirmed failure, not a nudge.",
    remediation:
      "Read the failing job's return_message in cron.job_run_details, fix the underlying command (permissions, missing object, timeout), and re-run it. If the job is obsolete, unschedule it with cron.unschedule().",
    docUrl: "https://supabase.com/docs/guides/database/extensions/pg_cron",
    changelogUrl:
      "https://supabase.com/changelog/19298-directly-updating-rows-in-the-cron-job-table-is-no-longer-allowed",
    reviewed: R,
  },
  pg_cron_review: {
    id: "pg_cron_review",
    plane: "Config",
    howToVerify:
      "Query cron.job_run_details for recent status='failed' rows or runs whose duration approaches the schedule interval; a healthy job shows status='succeeded' and finishes well inside its window.",
    whyItMatters:
      "Scheduled jobs fail or overrun silently - a failing nightly job or one that runs longer than its interval (piling up overlapping runs) is invisible until data is stale or the DB is under load. pg-analyser can't read run history over the read-only endpoint, so this is a prompt to check it.",
    remediation:
      "Review cron.job_run_details for failed or overrunning jobs (SELECT jobid, status, start_time, end_time FROM cron.job_run_details ORDER BY start_time DESC).",
    docUrl: "https://supabase.com/docs/guides/database/extensions/pg_cron",
    changelogUrl:
      "https://supabase.com/changelog/19298-directly-updating-rows-in-the-cron-job-table-is-no-longer-allowed",
    reviewed: R,
  },

  // --- Platform ---
  pg_update_available: {
    id: "pg_update_available",
    plane: "Config",
    howToVerify:
      "Check the platform version in the dashboard - it should match the latest after the upgrade.",
    whyItMatters:
      "Running behind the platform version misses performance, security, and stability fixes; the upgrade is brief scheduled downtime now versus carrying known issues indefinitely.",
    remediation:
      'Trigger the upgrade - it incurs brief downtime. UI: \'Upgrade project\' button in Project Settings > Infrastructure (/dashboard/project/_/settings/infrastructure). API: POST /v1/projects/{ref}/upgrade with {"target_version": "..."} (check GET /v1/projects/{ref}/upgrade/eligibility first).',
    docUrl: "https://supabase.com/docs/guides/platform/upgrading",
    reviewed: R,
  },

  // --- Query workload headline (top of pg_stat_statements) ---
  top_query_db_time: {
    id: "top_query_db_time",
    plane: "Query",
    howToVerify:
      "Re-check this query's share of total_exec_time in pg_stat_statements (or the Query Performance report) after tuning - it should drop as a fraction of the workload.",
    whyItMatters:
      "One statement accounting for a large share of all database time is the single biggest tuning win: cutting it frees the most CPU and I/O for everything else. It is the headline the per-signal findings (spill, seq scan, variance) miss - they flag symptoms, this names the biggest time sink.",
    remediation:
      "Profile the statement with EXPLAIN (ANALYZE, BUFFERS): add the missing index, avoid SELECT * / de-TOAST, reduce call frequency (cache or batch an N+1), or rewrite the plan. Use the Query Performance report (Advisors > Query Performance) to track its share over time.",
    docUrl: "https://supabase.com/docs/guides/api/query-plans",
    refs: [
      {
        tier: "fix",
        label: "Query performance report",
        url: "https://supabase.com/docs/guides/platform/performance",
      },
    ],
    reviewed: R,
  },
  query_disk_reads_high: {
    id: "query_disk_reads_high",
    plane: "Query",
    howToVerify:
      "After indexing / tuning, re-check the query's shared_blks_read and miss % in pg_stat_statements - reads served from disk should fall as the buffer cache serves more of them.",
    whyItMatters:
      "A query servicing most of its buffer reads from disk (low cache-hit for THIS statement) is the per-query complement to the global cache-hit ratio: even on a healthy overall ratio, one cold-reading query drives disk IOPS and tail latency. It usually means a seq scan over a table that doesn't fit in cache, or a missing index forcing wide heap reads.",
    remediation:
      "EXPLAIN (ANALYZE, BUFFERS) the query and cut the pages it touches: add a selective index so it reads an index instead of scanning the heap, narrow the columns to avoid de-TOASTing, or (if the hot set genuinely exceeds RAM) size up the compute tier for a larger shared_buffers.",
    docUrl: "https://supabase.com/docs/guides/api/query-plans",
    reviewed: R,
  },
  public_bucket: {
    id: "public_bucket",
    plane: "Storage",
    howToVerify:
      "Confirm in Storage > the bucket's settings whether Public is intended; a public bucket serves objects to anyone with the URL (no auth, no RLS on the object).",
    whyItMatters:
      "A public storage bucket serves every object to anyone with the URL - no authentication, and Storage RLS does not gate reads on a public bucket. That is correct for genuinely public assets (avatars, marketing images) but a data-exposure risk if private files landed there. Flagged as awareness, not a defect.",
    remediation:
      "Confirm the bucket is meant to be public. If it holds private/user data, set it private (Storage > bucket > Settings) and serve objects via signed URLs; keep only genuinely public assets in a public bucket.",
    docUrl: "https://supabase.com/docs/guides/storage/buckets/fundamentals",
    refs: [
      {
        tier: "fix",
        label: "Storage access control",
        url: "https://supabase.com/docs/guides/storage/security/access-control",
      },
    ],
    reviewed: R,
  },
  index_advisor_rec: {
    id: "index_advisor_rec",
    plane: "Query",
    howToVerify:
      "EXPLAIN (ANALYZE, BUFFERS) the query before and after creating the index - total cost and runtime should drop (index_advisor's own total_cost_after is below total_cost_before). Re-running the advisor should then return no suggestion for it.",
    whyItMatters:
      "Supabase's own index_advisor (backed by hypopg hypothetical indexes) found concrete indexes that lower this heavy statement's planner cost. Unlike the generic 'add an index' guidance, this is the exact CREATE INDEX DDL, derived from the real query plan - the highest-confidence, lowest-effort tuning win. Weigh it against the statement's share of database time (shown with the query): hypopg will also shave cost off a sub-millisecond lookup, and that is not worth an index. Suggestions targeting Supabase-managed schemas (auth, storage, realtime) are not shown - those tables are not yours to index.",
    remediation:
      "Review each suggested index and create it with CONCURRENTLY (index_advisor emits a plain CREATE INDEX; add CONCURRENTLY so it doesn't lock writes on a live table): CREATE INDEX CONCURRENTLY ON <table> (<col>). index_advisor only suggests single-column B-tree indexes - if several are suggested on one table, a single composite index ordered by selectivity is often better, so confirm with EXPLAIN before committing to all of them.",
    docUrl: "https://supabase.com/docs/guides/database/extensions/index_advisor",
    refs: [
      { tier: "fix", label: "Debugging performance", url: SB_DEBUG_PERF },
      {
        tier: "mechanism",
        label: "PostgreSQL CREATE INDEX",
        url: `${PG}sql-createindex.html`,
      },
    ],
    reviewed: R,
  },
  unlogged_table: {
    id: "unlogged_table",
    plane: "Storage",
    howToVerify:
      "Check pg_class.relpersistence for the table - 'u' is unlogged, 'p' is normal (logged). After ALTER TABLE ... SET LOGGED it should read 'p'.",
    whyItMatters:
      "An unlogged table is not written to the WAL, so it is NOT crash-safe: Postgres TRUNCATES it (empties it) after any unclean shutdown, crash, or failover, and it is absent from read replicas and PITR. On Supabase, restarts / failovers / upgrades do happen, so unlogged data WILL eventually be lost. This is correct for genuinely ephemeral scratch/cache data and a silent data-loss trap for anything you need to keep.",
    remediation:
      "If the table holds data that must survive a restart, convert it to logged: ALTER TABLE <table> SET LOGGED (this rewrites the table and takes an ACCESS EXCLUSIVE lock, so run it in a maintenance window). If it is genuinely ephemeral scratch/cache, leave it unlogged and document that intent so the data loss on failover is expected, not a surprise.",
    docUrl: `${PG}sql-createtable.html`,
    reviewed: R,
  },
  index_advisor_signpost: {
    id: "index_advisor_signpost",
    plane: "Query",
    howToVerify:
      "Run select * from index_advisor('<a slow query with real literal values>') - a typed query returns index_statements; apply them with CREATE INDEX CONCURRENTLY and confirm the plan improves with EXPLAIN (ANALYZE, BUFFERS).",
    whyItMatters:
      "index_advisor is installed but batch analysis over pg_stat_statements produced no recommendations. It recommends only single-column B-tree indexes AND cannot type the generic $1 parameters that pg_stat_statements normalizes queries into, so running it over the statement cache usually comes up empty - this is an input limitation, NOT proof your queries are optimally indexed.",
    remediation:
      "Run index_advisor per-query, with real literal values, where it can infer column types. UI: Advisors > Query Performance (/dashboard/project/_/advisors/query-performance) - pick a slow query and open the 'indexes' tab. SQL: select * from index_advisor('select ... where col = 42'); (cast params if it reports a type error, e.g. $1::int).",
    docUrl: "https://supabase.com/docs/guides/database/extensions/index_advisor",
    refs: [
      {
        tier: "fix",
        label: "Query performance report",
        url: "https://supabase.com/docs/guides/platform/performance",
      },
    ],
    reviewed: R,
  },
  autovacuum_freeze_tuning: {
    id: "autovacuum_freeze_tuning",
    plane: "Vacuum",
    howToVerify:
      "SELECT current_setting('autovacuum'), current_setting('autovacuum_freeze_max_age'), current_setting('autovacuum_multixact_freeze_max_age'). Then check age(datfrozenxid) - it should stay well below the freeze_max_age threshold.",
    whyItMatters:
      "If autovacuum is off, tables never freeze - transaction-ID wraparound becomes inevitable. If freeze_max_age is too high, tables age before freeze autovacuum starts, increasing the risk of wraparound before freeze completes.",
    remediation:
      "If autovacuum is off, enable it: ALTER SYSTEM SET autovacuum = on; SELECT pg_reload_conf();. If freeze_max_age is above the default 200000000, lower it closer to the default so freeze autovacuum starts earlier: ALTER SYSTEM SET autovacuum_freeze_max_age = 200000000; SELECT pg_reload_conf();.",
    docUrl: "https://www.postgresql.org/docs/current/runtime-config-vacuum.html",
    reviewed: R,
  },
  xmin_horizon_blocked: {
    id: "xmin_horizon_blocked",
    plane: "Vacuum",
    sql: `-- audit the four holder classes:
select slot_name, slot_type, xmin, catalog_xmin, age(xmin) as xmin_age, age(catalog_xmin) as catalog_xmin_age from pg_replication_slots where xmin is not null or catalog_xmin is not null;
select gid, database, prepared, age(transaction) as xid_age from pg_prepared_xacts;
select pid, usename, backend_xmin, backend_xid, age(backend_xmin) as xmin_age, age(backend_xid) as xid_age, state from pg_stat_activity where backend_xmin is not null;
select application_name, backend_xmin, age(backend_xmin) as xmin_age from pg_stat_replication;`,
    howToVerify:
      "Run the queries above to identify which holder class (slot/prepared/backend/standby) has the oldest age. Once that holder is cleared, re-run to confirm ages drop and autovacuum proceeds.",
    whyItMatters:
      "An xmin holder (logical slot, prepared transaction, active backend, or standby) pinning a transaction this old prevents the database from advancing its freeze horizon, blocking autovacuum and accumulating dead tuples on every table. No freeze progress means transaction-ID wraparound is inevitable unless the holder is cleared.",
    remediation:
      "Identify the holder and clear it: drop the inactive logical slot (select pg_drop_replication_slot('<slot>')); commit or rollback the prepared transaction (ROLLBACK PREPARED); terminate the idle or long-running backend (SELECT pg_terminate_backend(pid)); or reduce hot_standby_feedback on the standby (feedback delays the primary's catalog freeze). After clearing the holder, autovacuum will proceed and the freeze will age the database forward.",
    docUrl: "https://www.postgresql.org/docs/current/routine-vacuuming.html",
    reviewed: R,
  },
  replication_slot_lost: {
    id: "replication_slot_lost",
    plane: "Storage",
    sql: `-- find lost slots:
select slot_name, slot_type, wal_status, xmin, catalog_xmin, restart_lsn from pg_replication_slots where wal_status = 'lost';
-- drop a lost slot:
select pg_drop_replication_slot('<slot_name>');`,
    howToVerify:
      "After dropping the slot, re-run the query above to confirm it is gone. The downstream consumer should reconnect and start consuming from a later LSN.",
    whyItMatters:
      "A lost slot has failed to reserve WAL and can no longer consume the logical replication stream - it cannot be recovered without manually resetting it (data loss). The primary is likely to discard WAL it needs, leaving the slot permanently broken.",
    remediation:
      "Drop the lost slot (select pg_drop_replication_slot('<slot>')) and let the downstream consumer reconnect and rebuild its state from the current WAL position. Lost slots are unrecoverable; reconnection is the recovery path.",
    docUrl: "https://www.postgresql.org/docs/current/view-pg-replication-slots.html",
    reviewed: R,
  },
  prepared_xact_old: {
    id: "prepared_xact_old",
    plane: "Vacuum",
    sql: `-- find prepared transactions and their ages:
select gid, database, owner, prepared, transaction, age(transaction) as xid_age from pg_prepared_xacts order by age(transaction) desc;
-- rollback a stale transaction:
ROLLBACK PREPARED '<gid>';`,
    howToVerify:
      "After rolling back or committing, re-run the query above to confirm the gid is gone and the xmin age drops.",
    whyItMatters:
      "A prepared transaction (2-phase commit) that remains unresolved blocks the database's freeze horizon by holding an XID. Each such transaction prevents autovacuum from freezing any table on any database. Prepared transactions are rare on Supabase (2PC requires application coordination); presence usually indicates an abandoned transaction whose coordinator never completed the second phase.",
    remediation:
      "Commit or rollback the transaction to release its XID: COMMIT PREPARED '<gid>' or ROLLBACK PREPARED '<gid>'. If the GID is unknown or the application crashed, rolling back is safe (it un-reserves the XID and lets freeze progress). Once resolved, autovacuum will proceed.",
    docUrl: "https://www.postgresql.org/docs/current/routine-vacuuming.html",
    reviewed: R,
  },
  freeze_blocked_no_holder: {
    id: "freeze_blocked_no_holder",
    plane: "Vacuum",
    sql: `-- audit the four holder classes as a superuser:
select slot_name, slot_type, xmin, catalog_xmin, age(xmin) as xmin_age from pg_replication_slots where xmin is not null or catalog_xmin is not null;
select gid, database, owner, age(transaction) as xid_age from pg_prepared_xacts;
select pid, usename, backend_xmin, backend_xid, age(backend_xmin) as xmin_age, age(backend_xid) as xid_age from pg_stat_activity where backend_xmin is not null;
select application_name, backend_xmin, age(backend_xmin) as xmin_age from pg_stat_replication;`,
    howToVerify:
      "Re-run the queries above as a superuser to see if any holder has age >= 200M. If all are empty or young, autovacuum is proceeding - re-collect after a few hours to confirm the finding self-resolves.",
    whyItMatters:
      "The freeze age is at/above the blocked-freeze threshold (200M consumed XIDs), but none of the four known holder classes are visible. This may be because: the holder is younger than the threshold and no longer the bottleneck (autovacuum has since progressed), the audit connection's role lacks visibility into that holder class (read-only tier cannot see backend state on other roles), or the holder exists but the audit's connection itself is the horizon holder and cannot see itself.",
    remediation:
      "Re-run the four diagnostic queries as a superuser (--db-url with supabase_admin or postgres role) to see all holders, then clear any old ones per xmin_horizon_blocked. If no old holder is found even as a superuser, autovacuum may have already caught up - re-collect after a few minutes, as the finding will self-resolve once all holders are younger than the threshold.",
    docUrl: "https://www.postgresql.org/docs/current/routine-vacuuming.html",
    reviewed: R,
  },
  wraparound_log_warning: {
    id: "wraparound_log_warning",
    plane: "Vacuum",
    sql: `-- how far is the freeze age from the ceiling, and which thresholds apply?
select datname, age(datfrozenxid) as xid_age, (2^31 - 1000000) - age(datfrozenxid) as xid_remaining, mxid_age(datminmxid) as mxid_age from pg_database where datname = current_database();
select name, setting from pg_settings where name in ('server_version', 'autovacuum_freeze_max_age', 'vacuum_freeze_min_age', 'autovacuum_multixact_freeze_max_age');
select c.oid::regclass as relation, age(c.relfrozenxid) as xid_age from pg_class c where c.relkind in ('r', 'm', 't') order by age(c.relfrozenxid) desc limit 5;
-- what holds the VACUUM cutoff back (xmin_horizon_blocked lists all four holder classes):
select slot_name, age(xmin) as xmin_age, age(catalog_xmin) as catalog_xmin_age from pg_replication_slots where xmin is not null or catalog_xmin is not null;
select gid, age(transaction) as xid_age from pg_prepared_xacts;
select pid, state, age(backend_xmin) as xmin_age, now() - xact_start as xact_age from pg_stat_activity where backend_xmin is not null order by age(backend_xmin) desc limit 5;
-- once the holder is gone, as a superuser:
VACUUM (FREEZE, VERBOSE) <schema>.<oldest_table>;`,
    howToVerify:
      "Check the log timestamps against now: VACUUM logs these warnings, so a recent line means the horizon was held back at that VACUUM. Run the queries above. If age(datfrozenxid) and mxid_age are far under the ceiling and no holder is older than autovacuum_freeze_max_age, the held-back horizon has probably cleared: re-collect after the next autovacuum round. After clearing a holder, VACUUM one table and confirm the 'is far in the past' warning does not repeat. For a 'must be vacuumed within / before' line, the remaining count must climb back above the warn distance (40M on PG14-18, 100M on PG19).",
    whyItMatters:
      "Two different Postgres warnings are graded here. 'must be vacuumed within N transactions' (or 'before N more MultiXactIds') is the wraparound warning itself: Postgres logs it only once the counter is inside 40M of the wrap limit on PG14-18 (100M on PG19), and refuses new XIDs 3M before it, so it is the strongest evidence the database gives. 'cutoff ... is far in the past' (PG16+; 'oldest xmin' / 'oldest multixact is far in the past' on PG15 and earlier) is logged by VACUUM when its cutoff is older than autovacuum_freeze_max_age: an old transaction, prepared transaction, replication slot or standby feedback holds the horizon back, and VACUUM cannot freeze past that horizon, so dead rows pile up and datfrozenxid stops advancing. That is the early signal. The wrap limit is usually still far away, so the grade follows the measured freeze age.",
    remediation:
      "Find what holds the horizon (the xmin_horizon_blocked queries list the four classes: long or idle-in-transaction backends, prepared transactions, replication slots, standbys with hot_standby_feedback) and clear it: end the transaction (pg_terminate_backend), COMMIT or ROLLBACK PREPARED, drop the slot or let its consumer catch up, or turn off the standby's feedback. Then VACUUM the oldest tables as a superuser (a non-superuser VACUUM skips the system catalogs, which hold datfrozenxid back) until age(datfrozenxid) falls. If the log has the wrap warning ('must be vacuumed within'), do this now: Postgres does not interrupt an anti-wraparound autovacuum when another session wants a conflicting lock, so let it finish rather than cancelling it.",
    docUrl: "https://www.postgresql.org/docs/current/routine-vacuuming.html",
    reviewed: R,
  },
  restart_shutdown_cut_off: {
    id: "restart_shutdown_cut_off",
    plane: "Compute",
    howToVerify:
      "Read the server log around each listed time: on the stop side, 'received fast shutdown request' then 'checkpoint starting: shutdown' with no 'database system is shut down'; on the next start, 'database system shutdown was interrupted' / 'database system was not properly shut down; automatic recovery in progress'. Compare the stop-to-start gap with how long a shutdown checkpoint takes here (the 'checkpoint complete ... total=' line of a recent clean stop).",
    whyItMatters:
      "A fast shutdown writes every dirty buffer in a final checkpoint before it exits. When the server is stopped before that finishes, the next start replays WAL from the last checkpoint (crash recovery), which lengthens the outage, and the cumulative statistics (pg_stat_statements, pg_stat_checkpointer, table counters) are usually lost - so tuning evidence restarts from zero at every such restart. A large shared_buffers with many dirty pages makes the shutdown checkpoint long, and a stop with a short grace period cuts it off.",
    remediation:
      "Find what stops the server and give it enough time: on self-hosted Postgres, raise the supervisor's stop timeout (systemd TimeoutStopSec, docker stop -t, Kubernetes terminationGracePeriodSeconds) above the shutdown checkpoint's duration, or issue a CHECKPOINT shortly before a planned stop so the shutdown one has little to write. On a managed platform the stop path is not yours to tune; raise it with the provider, citing the times listed here.",
    docUrl: "https://www.postgresql.org/docs/current/server-shutdown.html",
    reviewed: R,
  },
  restart_crash_recovery: {
    id: "restart_crash_recovery",
    plane: "Compute",
    howToVerify:
      "Read the server log in the minutes before each listed start for 'terminated by signal', 'out of memory' or a FATAL/PANIC line (where the evidence names a process and signal, that is the postmaster's own 'was terminated by signal' line; a signal 6 'Aborted' is what a PANIC ends in, so read the PANIC line before it), and check the host for an OOM-killer event at that time. A stop request in an older, unscanned log file would also explain the gap - check the file the restart rotated from.",
    whyItMatters:
      "Crash recovery with no shutdown request in front of it means the server stopped without being asked: a backend crashed and the postmaster reinitialised, or the process was killed. Each one is an outage, replays WAL, and usually resets the cumulative statistics.",
    remediation:
      "Attribute each event first (the verify step). For the OOM killer: lower per-backend memory (work_mem, maintenance_work_mem, connection count) or move to a larger instance. For a backend crash: capture the FATAL/PANIC context and the statement, and check for extension or version bugs. A managed project's host events are the provider's to explain; raise them with the times listed here.",
    docUrl: "https://www.postgresql.org/docs/current/server-shutdown.html",
    reviewed: R,
  },
  autovacuum_disabled_table: {
    id: "autovacuum_disabled_table",
    plane: "Vacuum",
    sql: "-- take the switch off (a table, a materialized view; the toast. form for a TOAST relation):\nALTER TABLE <schema>.<table> RESET (autovacuum_enabled, toast.autovacuum_enabled);\nVACUUM (ANALYZE) <schema>.<table>;\n-- what is set where:\nSELECT c.oid::regclass AS rel, c.reloptions, t.reloptions AS toast_reloptions\nFROM pg_class c LEFT JOIN pg_class t ON t.oid = c.reltoastrelid\nWHERE c.reloptions IS NOT NULL OR t.reloptions IS NOT NULL;",
    howToVerify:
      "Re-run the query above: no autovacuum_enabled=false should remain on the table or its toast. relation. After the next burst of updates or deletes, pg_stat_user_tables.last_autovacuum for it should move and n_dead_tup should fall; if it stays disabled on purpose, check that a scheduled VACUUM (ANALYZE) shows up in last_vacuum and last_analyze, and keep an eye on age(relfrozenxid) against autovacuum_freeze_max_age.",
    whyItMatters:
      "The Postgres docs: with autovacuum_enabled false 'this table will not be autovacuumed, except to prevent transaction ID wraparound'. So dead rows are not cleaned up on the usual thresholds, the table is not re-analyzed for the planner, and the table and its indexes grow and slow down until someone vacuums by hand. The one autovacuum that still reaches it is the anti-wraparound run, which only starts once age(relfrozenxid) passes autovacuum_freeze_max_age, scans every page that may hold unfrozen XIDs (an aggressive scan) and is not interrupted by conflicting lock requests, so it arrives late. Switching it off is a legitimate choice for a staging table that something else vacuums and analyzes on a schedule; the data cannot show whether that is the case here.",
    remediation:
      "If it was not deliberate, remove the parameter (RESET autovacuum_enabled, and toast.autovacuum_enabled for the TOAST relation), then VACUUM (ANALYZE) once. If a large hot table made autovacuum run too often, tune autovacuum_vacuum_scale_factor and the cost limits for that table instead of turning autovacuum off. If it stays off on purpose, schedule VACUUM (ANALYZE) and watch age(relfrozenxid).",
    docUrl: `${PG}sql-createtable.html#RELOPTION-AUTOVACUUM-ENABLED`,
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL routine vacuuming: the autovacuum daemon",
        url: `${PG}routine-vacuuming.html#AUTOVACUUM`,
      },
      {
        tier: "mechanism",
        label: "PostgreSQL: preventing transaction ID wraparound failures",
        url: `${PG}routine-vacuuming.html#VACUUM-FOR-WRAPAROUND`,
      },
    ],
    reviewed: R,
  },
  session_timeout_broad: {
    id: "session_timeout_broad",
    plane: "Config",
    sql: "-- where the limits are set (database, role, role in database; both NULL = all):\nSELECT d.datname, r.rolname, s.setconfig\nFROM pg_db_role_setting s\nLEFT JOIN pg_database d ON d.oid = s.setdatabase\nLEFT JOIN pg_roles r ON r.oid = s.setrole;\n-- move the limit to the roles that need it:\nALTER DATABASE <db> RESET transaction_timeout;\nALTER ROLE <app_role> SET transaction_timeout = '30s';",
    howToVerify:
      "Connect as the affected roles (one per kind: postgres, service_role, the application roles) and run SHOW transaction_timeout and SHOW idle_session_timeout: only the roles meant to have a limit should show one. With log access, search the server log for 'terminating connection due to transaction timeout' and 'terminating connection due to idle-session timeout': there should be none from roles that were not meant to be limited.",
    whyItMatters:
      "These two timeouts end the session, not just the statement: the server sends a FATAL error (SQLSTATE 25P04 transaction_timeout, 57P05 idle_session_timeout, errcodes appendix; reproduced on PG 17 as 'FATAL: terminating connection due to transaction timeout') and closes the connection, so the client sees a dropped connection and an open transaction is rolled back. Set on a database, for all roles or on the server they reach every role at login that has no setting of its own (a role-in-database setting beats a role setting, which beats a database setting, which beats an all-roles one), including migrations, dashboards, the pooler's server connections and background workers. The Postgres docs say to be wary of idle_session_timeout on connections made through connection-pooling software, which may not react well to unexpected connection closure, and to apply it only to particular users, and not to set transaction_timeout in postgresql.conf because it would affect all sessions.",
    remediation:
      "Set the limit on the roles that should have it (ALTER ROLE <app_role> SET transaction_timeout = '30s') and clear the broad one (ALTER DATABASE <db> RESET ..., or ALTER ROLE ALL RESET ...). A job that needs longer gets its own role or SET LOCAL. Clients and poolers must be ready to reconnect after the FATAL, and a role-level setting only applies to new logins.",
    docUrl: `${PG}runtime-config-client.html#GUC-TRANSACTION-TIMEOUT`,
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL idle_session_timeout",
        url: `${PG}runtime-config-client.html#GUC-IDLE-SESSION-TIMEOUT`,
      },
      {
        tier: "mechanism",
        label: "ALTER ROLE: how role and database settings combine",
        url: `${PG}sql-alterrole.html`,
      },
      {
        tier: "mechanism",
        label: "PostgreSQL error codes: 25P04 and 57P05",
        url: `${PG}errcodes-appendix.html`,
      },
    ],
    reviewed: R,
  },
  notify_queue_filling: {
    id: "notify_queue_filling",
    plane: "Connections",
    sql: "-- how full the queue is (0 to 1):\nSELECT pg_notification_queue_usage();\n-- the oldest open transactions (the listener is usually one of them):\nSELECT pid, usename, state, now() - xact_start AS xact_age\nFROM pg_stat_activity WHERE xact_start IS NOT NULL ORDER BY xact_start LIMIT 5;",
    howToVerify:
      "SELECT pg_notification_queue_usage() again after the oldest transactions have ended: it should fall back toward 0 (reproduced on PG 17: usage went from 62.5% to 0 as soon as the listening session committed). The server log line 'NOTIFY queue is N% full' names the process holding the queue in its DETAIL line.",
    whyItMatters:
      "Notifications wait in one shared queue until every listening session has processed them (8 GB in a standard installation). When the queue is full, transactions that call NOTIFY fail at commit. A session that ran LISTEN and then sits in a transaction for a long time prevents the queue from being cleaned up, so it fills even at a low notification rate; the Postgres docs add that once the queue is half full the log carries warnings that point at that session.",
    remediation:
      "Find the session that holds the queue: the log warning (DETAIL 'The server process with PID <pid> is among those with the oldest transactions') or the oldest open transaction in the evidence, then end its transaction (or pg_terminate_backend it if it is stuck). Keep listening sessions out of long transactions: LISTEN on a dedicated connection that runs no transactions, and set idle_in_transaction_session_timeout for the role. If the listeners are healthy and producers simply outpace them, batch or coalesce notifications and keep payloads small.",
    docUrl: `${PG}sql-notify.html`,
    refs: [
      {
        tier: "mechanism",
        label: "PostgreSQL: pg_notification_queue_usage",
        url: `${PG}functions-info.html`,
      },
    ],
    reviewed: R,
  },
  scrape_down: {
    id: "scrape_down",
    plane: "Config",
    howToVerify:
      "Check Prometheus /targets - the project job must read UP; then query up for the job and confirm it is 1.",
    whyItMatters:
      "A dead scrape takes every other rule no-data at once - the dashboard reads green while the project is unwatched. The usual cause is a rotated or expired credential: the endpoint answers 401 and the target flips to down.",
    remediation:
      "Read the target's last error on Prometheus' Status > Targets page. A 401 means the credential rotated - update the scrape job's basic-auth password. Confirm by hand: curl -u service_role:<key> https://<ref>.supabase.co/customer/v1/privileged/metrics should return 200.",
    docUrl: "https://supabase.com/docs/guides/observability/metrics",
    reviewed: R,
  },
};

/** Attach heuristic metadata to a finding by id. Unknown ids return {} (safe). */
export function meta(id: string): {
  heuristicId?: string;
  remediation?: string;
  whyItMatters?: string;
  howToVerify?: string;
  sql?: string;
  docUrl?: string;
  refs?: DocRef[];
  changelogUrl?: string;
} {
  const h = HEURISTICS[id];
  if (!h) return {};
  return {
    heuristicId: h.id,
    remediation: h.remediation,
    whyItMatters: h.whyItMatters,
    howToVerify: h.howToVerify,
    sql: h.sql,
    docUrl: h.docUrl,
    refs: h.refs,
    changelogUrl: h.changelogUrl,
  };
}
