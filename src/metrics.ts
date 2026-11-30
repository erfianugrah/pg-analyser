import type { MetricSample } from "./schemas.ts";

/**
 * Parse Prometheus text-exposition format into samples. Handles the standard
 * `name{label="v",...} value [timestamp]` line shape and bare `name value`.
 * Comment (`#`) lines are skipped. Values like `1.98e+08`, `NaN`, `+Inf` are
 * handled; non-finite samples are dropped.
 */
export function parsePrometheus(text: string): MetricSample[] {
  const out: MetricSample[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;

    const braceStart = line.indexOf("{");
    let name: string;
    let labels: Record<string, string> = {};
    let rest: string;

    if (braceStart !== -1) {
      const braceEnd = line.indexOf("}", braceStart);
      if (braceEnd === -1) continue;
      name = line.slice(0, braceStart);
      labels = parseLabels(line.slice(braceStart + 1, braceEnd));
      rest = line.slice(braceEnd + 1).trim();
    } else {
      const sp = line.indexOf(" ");
      if (sp === -1) continue;
      name = line.slice(0, sp);
      rest = line.slice(sp + 1).trim();
    }

    const valueTok = rest.split(/\s+/)[0];
    const value = Number(valueTok);
    if (!Number.isFinite(value)) continue;
    out.push({ name, labels, value });
  }
  return out;
}

function parseLabels(s: string): Record<string, string> {
  const labels: Record<string, string> = {};
  // key="value" pairs; values may contain escaped quotes/commas.
  const re = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;
  let m: RegExpExecArray | null;
  m = re.exec(s);
  while (m !== null) {
    labels[m[1]!] = m[2]!.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    m = re.exec(s);
  }
  return labels;
}

/**
 * DISPLAY-ONLY curation. `collect` captures the FULL scrape (334 TYPE lines / 298 unique families in the 2026-11-30 live capture)
 * into analysis.json + the history store - nothing is dropped at collection.
 * This allowlist only picks the readable key point-in-time slice the HTML
 * report's metrics table shows (report/render metricsStatus); the full corpus is
 * always available in analysis.json and trendable from the store. Do NOT use
 * this to gate what gets stored.
 */
// Verified against a live privileged-metrics scrape (2026-07). Supabase renames
// exporter families periodically (e.g. pgbouncer_pools_cl_* -> _client_*,
// counters gaining _total) - keep this list matched to the real endpoint. The
// metrics endpoint is NOT in the OpenAPI spec, so the API-drift check can't
// catch this; test/metrics.test.ts guards a representative slice instead.
const ALLOW = [
  // node_exporter - host gauges (meaningful from a single scrape)
  "node_load1",
  "node_load5",
  "node_load15",
  "node_memory_MemTotal_bytes",
  "node_memory_MemAvailable_bytes",
  "node_memory_Active_bytes",
  "node_memory_SwapTotal_bytes",
  "node_memory_SwapFree_bytes",
  "node_filesystem_size_bytes",
  "node_filesystem_avail_bytes",
  // node_exporter - host COUNTERS (meaningless from one scrape, but rate-able
  // across >=2 snapshots -> CPU%, IOPS, throughput. Kept so the SQLite trend
  // path can reproduce the full node_exporter Grafana dashboard over time.)
  "node_cpu_seconds_total",
  "node_disk_reads_completed_total",
  "node_disk_writes_completed_total",
  "node_disk_read_bytes_total",
  "node_disk_written_bytes_total",
  "node_disk_io_time_seconds_total",
  "node_network_receive_bytes_total",
  "node_network_transmit_bytes_total",
  // node_exporter - filesystem (disk-used %), PSI stall, OOM + paging, and the
  // AWS CloudWatch EBS burst-balance gauges. Feed the capacity trend findings.
  "node_filesystem_avail_bytes",
  "node_filesystem_size_bytes",
  "node_pressure_cpu_waiting_seconds_total",
  "node_pressure_memory_waiting_seconds_total",
  "node_pressure_io_waiting_seconds_total",
  "node_vmstat_oom_kill",
  "node_vmstat_pgmajfault",
  "node_vmstat_pswpin",
  "aws_ec2_ebsiobalance_percent_minimum",
  "aws_ec2_ebsbyte_balance_percent_minimum",
  // postgres_exporter - database
  "pg_stat_database_num_backends",
  "pg_stat_database_deadlocks_total",
  "pg_stat_database_xact_commit_total",
  "pg_stat_database_xact_rollback_total",
  "pg_stat_database_blks_hit_total",
  "pg_stat_database_blks_read_total",
  "pg_stat_database_temp_bytes_total",
  "pg_database_size_bytes",
  "pg_wal_size_mb",
  "pg_stat_bgwriter_checkpoints_req_total",
  "pg_stat_bgwriter_checkpoints_timed_total",
  "pg_ls_archive_statusdir_wal_pending_count",
  "pg_stat_replication_replay_lag",
  "pg_stat_replication_send_lag",
  "pg_up",
  // pgbouncer pooler
  "pgbouncer_pools_client_active_connections",
  "pgbouncer_pools_client_waiting_connections",
  "pgbouncer_pools_server_active_connections",
  "pgbouncer_pools_server_idle_connections",
  // auth / realtime
  "auth_users_user_count",
  "realtime_postgres_changes_total_subscriptions",
] as const;

export function curate(samples: MetricSample[]): MetricSample[] {
  const allow = new Set<string>(ALLOW);
  return samples.filter((s) => allow.has(s.name));
}
