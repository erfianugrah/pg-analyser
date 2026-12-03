import { z } from "zod";
import type { TrendSeries } from "./schemas.ts";

/**
 * Optional 30-day trend panels, pulled from a Prometheus that scrapes the
 * project metrics endpoint (see `pg-analyser scrape-init`). The metrics endpoint
 * itself is point-in-time; real history only exists in a scraper's TSDB.
 *
 * A scraper Prometheus can hold MANY projects and every series carries a
 * `supabase_project_ref` label, so an unscoped `avg(node_load1)` would blend
 * every scraped project together. `refMatcher` scopes each selector to one
 * project; empty = unscoped (single-project scraper, backward compatible).
 */
/** A single trend panel: display title, Grafana-style unit, and its PromQL. The
 * one source of truth shared by the report trends (fetchTrends) and the
 * clean-room Grafana dashboard scrape-init ships - so both render the same set.
 */
export type TrendPanel = { title: string; unit: string; query: string };

/**
 * Build the trend panel specs, each scoped to a project via `refMatcher`
 * (`supabase_project_ref="<ref>"` for the report, `supabase_project_ref="$project"`
 * for the Grafana dashboard's template var). Empty matcher = unscoped.
 */
export function buildPanels(refMatcher: string): TrendPanel[] {
  const sel = (metric: string, ...extra: string[]): string => {
    const inner = [...extra, refMatcher].filter(Boolean).join(", ");
    return inner ? `${metric}{${inner}}` : metric;
  };
  const rate5 = (metric: string, ...extra: string[]): string =>
    `rate(${sel(metric, ...extra)}[5m])`;
  // When a project-identity matcher is pinned, group aggregates by its label:
  // a matcher that selects many projects then yields one series per project
  // instead of blending them all into one line. No matcher = bare aggregates
  // (unscoped single-project scraper, backward compatible).
  const byLabel = refMatcher.match(/^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:=~?|!~?)/)?.[1];
  const agg = (fn: "avg" | "sum" | "max" | "min", inner: string): string =>
    byLabel ? `${fn} by (${byLabel}) (${inner})` : `${fn}(${inner})`;
  const avgs = (inner: string): string => agg("avg", inner);
  const sums = (inner: string): string => agg("sum", inner);
  const maxs = (inner: string): string => agg("max", inner);
  const mins = (inner: string): string => agg("min", inner);
  // Utilization %/rates over raw values - a 30-day view of "load 0.4" / "7.4GB
  // free" reads far worse than "CPU 26%" / "disk 4% full". These are the standard
  // node_exporter + postgres_exporter panels a Grafana infra dashboard charts,
  // plus optional cloudwatch_exporter EBS burst-balance (present only if the
  // Prometheus also scrapes AWS CloudWatch). Titles + semantics match the store-
  // backed computeTrends (trends.ts) so the report looks the same either way.
  return [
    {
      title: "CPU utilization (%)",
      unit: "%",
      query: `clamp_min(100 - (${avgs(rate5("node_cpu_seconds_total", 'mode="idle"'))} * 100), 0)`,
    },
    {
      title: "Memory used (%)",
      unit: "%",
      query: `(1 - ${avgs(sel("node_memory_MemAvailable_bytes"))} / ${avgs(sel("node_memory_MemTotal_bytes"))}) * 100`,
    },
    {
      title: "Disk used (%)",
      unit: "%",
      query: `100 - (${avgs(sel("node_filesystem_avail_bytes", 'mountpoint="/data"'))} * 100 / ${avgs(sel("node_filesystem_size_bytes", 'mountpoint="/data"'))})`,
    },
    {
      title: "Root FS used (%)",
      unit: "%",
      query: `100 - (${avgs(sel("node_filesystem_avail_bytes", 'mountpoint="/"', 'fstype!="rootfs"'))} * 100 / ${avgs(sel("node_filesystem_size_bytes", 'mountpoint="/"', 'fstype!="rootfs"'))})`,
    },
    {
      // Provisioned volume size - the denominator behind "Disk used (%)".
      // Charted so a resize (step-change) is visible and fill can be projected
      // against real bytes rather than the %, which resets on every expansion.
      title: "Disk size (bytes)",
      unit: "bytes",
      query: avgs(sel("node_filesystem_size_bytes", 'mountpoint="/data"')),
    },
    { title: "Database size", unit: "bytes", query: sums(sel("pg_database_size_bytes")) },
    { title: "DB connections", unit: "", query: sums(sel("pg_stat_database_num_backends")) },
    {
      title: "Transaction rate (/s)",
      unit: "",
      query: sums(rate5("pg_stat_database_xact_commit_total")),
    },
    {
      title: "Cache hit (%)",
      unit: "%",
      query: `${sums(rate5("pg_stat_database_blks_hit_total"))} / (${sums(rate5("pg_stat_database_blks_hit_total"))} + ${sums(rate5("pg_stat_database_blks_read_total"))}) * 100`,
    },
    {
      title: "Disk read IOPS",
      unit: "",
      query: sums(rate5("node_disk_reads_completed_total")),
    },
    {
      title: "Disk write IOPS",
      unit: "",
      query: sums(rate5("node_disk_writes_completed_total")),
    },
    // Byte rates, same titles as the store-backed computeTrends: the numerator
    // of disk_throughput_high (summed over every block device, like the IOPS).
    {
      title: "Disk read (bytes/s)",
      unit: "bytes",
      query: sums(rate5("node_disk_read_bytes_total")),
    },
    {
      title: "Disk write (bytes/s)",
      unit: "bytes",
      query: sums(rate5("node_disk_written_bytes_total")),
    },
    { title: "Deadlocks/s", unit: "", query: sums(rate5("pg_stat_database_deadlocks_total")) },
    // Checkpoints: requested (WAL filled before the interval) vs timed (regular
    // checkpoint_timeout). A high requested share -> raise max_wal_size.
    {
      title: "Requested checkpoints/s",
      unit: "",
      query: sums(rate5("pg_stat_bgwriter_checkpoints_req_total")),
    },
    {
      title: "Timed checkpoints/s",
      unit: "",
      query: sums(rate5("pg_stat_bgwriter_checkpoints_timed_total")),
    },
    // WAL files waiting to be archived - sustained > 0 = archival lagging
    // (PITR / backup risk).
    {
      title: "WAL files pending archival",
      unit: "",
      query: maxs(sel("pg_ls_archive_statusdir_wal_pending_count")),
    },
    // Memory-pressure evidence: sustained major page faults / swap-in mean the
    // working set doesn't fit RAM (invisible to a MemAvailable snapshot).
    { title: "Major page faults/s", unit: "", query: sums(rate5("node_vmstat_pgmajfault")) },
    { title: "Swap-in pages/s", unit: "", query: sums(rate5("node_vmstat_pswpin")) },
    // PSI (Linux /proc/pressure): fraction of time tasks stalled waiting on a
    // resource, as a %. The truest saturation signal - a CPU-idle or
    // MemAvailable snapshot can read healthy while work is stalling.
    {
      title: "CPU stall (PSI %)",
      unit: "%",
      query: `${avgs(rate5("node_pressure_cpu_waiting_seconds_total"))} * 100`,
    },
    {
      title: "Memory stall (PSI %)",
      unit: "%",
      query: `${avgs(rate5("node_pressure_memory_waiting_seconds_total"))} * 100`,
    },
    {
      title: "I/O stall (PSI %)",
      unit: "%",
      query: `${avgs(rate5("node_pressure_io_waiting_seconds_total"))} * 100`,
    },
    // OOM killer firing means memory was genuinely exhausted (a far stronger
    // signal than a high memory %); any nonzero rate = kills happened.
    { title: "OOM kills/s", unit: "", query: sums(rate5("node_vmstat_oom_kill")) },
    // EBS burst balance (%): AWS gp2/gp3 throttle HARD when I/O or throughput
    // credits deplete - a latency cliff invisible to in-guest metrics. Lower =
    // worse; min() picks the worst instance.
    {
      title: "EBS IOPS balance (%)",
      unit: "%",
      query: mins(sel("aws_ec2_ebsiobalance_percent_minimum")),
    },
    {
      title: "EBS throughput balance (%)",
      unit: "%",
      query: mins(sel("aws_ec2_ebsbyte_balance_percent_minimum")),
    },
    {
      // Scrape health itself: up drops to 0 when the target errors (expired
      // credential, endpoint down) - the condition that silently no-datas
      // every other panel. No aggregation: per-target series, labels carried.
      title: "Scrape target up",
      unit: "",
      query: sel("up"),
    },
    {
      // Summed backends vs the configured limit, exported by the endpoint as
      // max_connections_connection_count. Approaching 100% = new connections
      // refused outright.
      title: "Connection ceiling (%)",
      unit: "%",
      query: `(${sums(sel("pg_stat_database_num_backends"))}) / (${maxs(sel("max_connections_connection_count"))}) * 100`,
    },
  ];
}

const RangeResponse = z.object({
  status: z.string(),
  error: z.string().optional(),
  errorType: z.string().optional(),
  data: z
    .object({
      result: z.array(z.object({ values: z.array(z.tuple([z.number(), z.string()])) })).default([]),
    })
    .optional(),
});

/**
 * Fetch each panel's 30-day range from Prometheus. Skips panels with no data.
 * Pass `ref` to scope every query to one project when the Prometheus scrapes
 * more than one (otherwise the aggregates blend all scraped projects).
 */
export async function fetchTrends(
  baseUrl: string,
  days = 30,
  ref?: string,
  opts: {
    token?: string;
    cookie?: string;
    matcher?: string;
    /** Called once per panel that failed in isolation (see queryWindow) so
     * the caller can log/record the specific panel + reason instead of it
     * being silently dropped when other panels still succeed. */
    onPanelError?: (panel: string, message: string) => void;
  } = {},
): Promise<TrendSeries[]> {
  const end = Math.floor(Date.now() / 1000);
  const base = baseUrl.replace(/\/+$/, "");
  // Project matcher template. Default = the self-scrape schema
  // (`supabase_project_ref="<ref>"`, one label per project). A scraper that
  // relabels series under a different project-identifying label overrides via
  // `matcher` (--prometheus-matcher / PG_ANALYSER_PROMETHEUS_MATCHER); "{ref}" is
  // substituted with the project ref. No ref -> unscoped (single-project scraper).
  const template = opts.matcher ?? 'supabase_project_ref="{ref}"';
  const refMatcher = ref ? template.replaceAll("{ref}", ref) : "";
  const panels = buildPanels(refMatcher);
  // Auth for a datasource fronted by Grafana. A service-account bearer TOKEN is
  // the documented path (Grafana proxy /api/datasources/proxy/uid/<uid>, or any
  // auth'd Prometheus). When Grafana sits behind an SSO proxy that a token can't
  // traverse, the browser session COOKIE (the same auth the dashboard uses) is
  // the only header that gets through. Token
  // wins if both are set. No auth -> no header (backward compatible).
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  else if (opts.cookie) headers.Cookie = opts.cookie;
  const init: RequestInit | undefined = Object.keys(headers).length > 0 ? { headers } : undefined;
  // Don't silently follow a redirect to an SSO login page - a 3xx means the
  // cookie/token didn't authenticate, and following it yields a 200 HTML page
  // that only fails later at JSON parse with a confusing error.
  const reqInit: RequestInit = { ...(init ?? {}), redirect: "manual" };

  // Panel errors are buffered per pass and only the final pass's are reported,
  // so a re-scoped second pass doesn't report every broken panel twice.
  let panelErrors: Array<[string, string]> = [];
  const collect = (panel: string, message: string) => panelErrors.push([panel, message]);

  // Pass 1: the requested window.
  let series = await queryWindow(
    base,
    panels,
    end - days * 86400,
    end,
    reqInit,
    refMatcher,
    collect,
  );
  // Auto-scope to the real data span: a young project (created days ago) or a
  // freshly-started scraper has no data across most of a 30/90-day window, so a
  // fixed step smears a handful of points across mostly-empty time. Re-query
  // [dataStart, now] so the step gives full resolution over the span that
  // actually exists. No created_at needed (no-PAT has none).
  //
  // dataStart comes from an explicit probe (min_over_time(timestamp(...))) NOT
  // from pass 1's first points: over a 30d window pass 1's step is ~13000s, so
  // for an hour-old scrape it returns a single tail point at ~now, making the
  // inferred span ~0 - the re-scope would never fire and every panel collapses
  // to one flat point. The probe finds the true earliest sample regardless of
  // the outer step. Falls back to the pass-1 inference if the probe fails.
  const inferred = series.flatMap((s) => (s.points.length ? [s.points[0]!.t] : []));
  const probed = await probeDataStart(base, refMatcher, end, days, reqInit).catch(() => null);
  const dataStart = probed ?? (inferred.length ? Math.min(...inferred) : null);
  if (dataStart != null) {
    const spanDays = (end - dataStart) / 86400;
    if (spanDays > 0 && spanDays < days * 0.6) {
      panelErrors = [];
      series = await queryWindow(
        base,
        panels,
        Math.floor(dataStart),
        end,
        reqInit,
        refMatcher,
        collect,
      );
    }
  }
  for (const [panel, message] of panelErrors) opts.onPanelError?.(panel, message);
  return series;
}

const InstantResponse = z.object({
  status: z.string(),
  data: z.object({ result: z.array(z.object({ value: z.tuple([z.number(), z.string()]) })) }),
});

// Instant response that keeps the series labels (for the family-availability
// probe, which reads metric.__name__).
const LabeledInstantResponse = z.object({
  status: z.string(),
  data: z.object({
    result: z.array(z.object({ metric: z.record(z.string(), z.string()).default({}) })),
  }),
});

/**
 * A point-in-time series carrier for the contention-episode scan (Check 2 of
 * the lock-contention plan). Separate from fetchTrends on purpose: the 30-day
 * trend pass downsamples to ~200 points (a 10-minute event smears ~14x into the
 * noise floor), whereas this pass pins step=300s over a short window so a
 * mass-cancellation burst is still visible at native scrape resolution.
 */
export type IncidentSeries = {
  available: string[];
  windowFrom: number;
  windowTo: number;
  stepSec: number;
  rollbacks?: Array<[number, number]>;
  activeBackends?: Array<[number, number]>;
  accessShare?: Array<[number, number]>;
  accessExcl?: Array<[number, number]>;
};

/**
 * Native-resolution incident scan over the last `days` (default 7, capped by
 * retention). Probes which contention families the datasource actually has,
 * then query_ranges each present family at a PINNED step=300s. Auth/matcher
 * construction mirrors fetchTrends. Throws (for the caller's safe()) on an auth
 * redirect; a family absent from the probe is skipped, not an error.
 */
export async function fetchIncidentSeries(
  baseUrl: string,
  days = 7,
  ref?: string,
  opts: { token?: string; cookie?: string; matcher?: string } = {},
): Promise<IncidentSeries> {
  const end = Math.floor(Date.now() / 1000);
  const from = end - days * 86400;
  const step = 300; // pinned - do NOT reuse queryWindow's (end-start)/200 downsample.
  const base = baseUrl.replace(/\/+$/, "");
  const template = opts.matcher ?? 'supabase_project_ref="{ref}"';
  const refMatcher = ref ? template.replaceAll("{ref}", ref) : "";
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  else if (opts.cookie) headers.Cookie = opts.cookie;
  const reqInit: RequestInit = {
    ...(Object.keys(headers).length ? { headers } : {}),
    redirect: "manual",
  };

  // Build a selector combining the project matcher with an optional extra label,
  // never leaving a leading/trailing comma (invalid PromQL).
  const sel = (metric: string, extra?: string) => {
    const labels = [refMatcher, extra].filter(Boolean).join(", ");
    return `${metric}{${labels}}`;
  };

  // Availability probe (one instant query): which families exist here?
  const probeQ = `count by (__name__)({__name__=~"pg_stat_database_xact_rollback|pg_stat_activity_count|pg_locks_count"})`;
  const probeUrl = `${base}/api/v1/query?query=${encodeURIComponent(probeQ)}&time=${end}`;
  const probeRes = await fetch(probeUrl, reqInit);
  if (probeRes.status >= 300 && probeRes.status < 400)
    throw new Error(
      `datasource redirected (HTTP ${probeRes.status}) - the session cookie/token is missing or expired for this datasource`,
    );
  const available = LabeledInstantResponse.parse(await probeRes.json())
    .data.result.map((r) => r.metric.__name__)
    .filter((n): n is string => Boolean(n));

  const range = async (query: string): Promise<Array<[number, number]> | undefined> => {
    const url = `${base}/api/v1/query_range?query=${encodeURIComponent(query)}&start=${from}&end=${end}&step=${step}`;
    const res = await fetch(url, reqInit);
    if (res.status >= 300 && res.status < 400)
      throw new Error(
        `datasource redirected (HTTP ${res.status}) - the session cookie/token is missing or expired for this datasource`,
      );
    if (!res.ok) return undefined;
    const parsed = RangeResponse.parse(await res.json());
    return parsed.data?.result[0]?.values.map((v) => [v[0], Number(v[1])] as [number, number]);
  };

  const out: IncidentSeries = { available, windowFrom: from, windowTo: end, stepSec: step };
  if (available.includes("pg_stat_database_xact_rollback"))
    out.rollbacks = await range(`sum(increase(${sel("pg_stat_database_xact_rollback")}[5m]))`);
  if (available.includes("pg_stat_activity_count"))
    out.activeBackends = await range(`sum(${sel("pg_stat_activity_count", 'state="active"')})`);
  if (available.includes("pg_locks_count")) {
    out.accessShare = await range(`sum(${sel("pg_locks_count", 'mode="accesssharelock"')})`);
    out.accessExcl = await range(`sum(${sel("pg_locks_count", 'mode="accessexclusivelock"')})`);
  }
  return out;
}

/**
 * Find the real earliest-sample timestamp (unix seconds) for this project via an
 * instant `min(min_over_time(timestamp(<probe>)[<days>d:<res>]))` query. This is
 * robust to a coarse outer step (a 30d range step of ~13000s misses that data
 * only started an hour ago), so the caller can re-scope to the span that exists.
 * Uses node_load1 - a metric every node_exporter target emits. Returns null when
 * the probe yields no series (metric/matcher mismatch) so the caller falls back.
 */
async function probeDataStart(
  base: string,
  refMatcher: string,
  end: number,
  days: number,
  reqInit: RequestInit,
): Promise<number | null> {
  const sel = refMatcher ? `node_load1{${refMatcher}}` : "node_load1";
  const res = days <= 2 ? "5m" : "1h";
  const query = `min(min_over_time(timestamp(${sel})[${Math.ceil(days)}d:${res}]))`;
  const url = `${base}/api/v1/query?query=${encodeURIComponent(query)}&time=${end}`;
  const r = await fetch(url, reqInit);
  if (!r.ok) return null;
  const parsed = InstantResponse.parse(await r.json());
  if (parsed.status !== "success") return null;
  const v = parsed.data.result[0]?.value[1];
  if (v === undefined) return null;
  const t = Number(v);
  return Number.isFinite(t) && t > 0 ? t : null;
}

/** Fetch every panel over [start, end] at a ~200-point step. A single panel's
 * HTTP error, non-JSON body, or Prometheus query error is isolated (reported
 * via `onPanelError`, then skipped) so one bad panel query doesn't discard
 * every other panel's otherwise-good data - measured on a live report where a
 * mismatched metric family on one panel aborted the whole trends fetch. An
 * auth redirect still fails fast: it aborts every panel identically (same
 * cookie, same datasource), so there's nothing to isolate and no point
 * burning N requests to discover the same problem N times. Throws only when
 * NOTHING usable came back at all: every panel errored, or every panel
 * reached the datasource but matched zero series (matcher/ref mismatch). */
async function queryWindow(
  base: string,
  panels: TrendPanel[],
  start: number,
  end: number,
  reqInit: RequestInit,
  refMatcher: string,
  onPanelError?: (panel: string, message: string) => void,
): Promise<TrendSeries[]> {
  const step = Math.max(300, Math.floor((end - start) / 200));
  const out: TrendSeries[] = [];
  let emptyPanels = 0;
  let firstError: string | null = null;
  const panelFailed = (title: string, message: string) => {
    firstError ??= message;
    onPanelError?.(title, message);
  };
  for (const panel of panels) {
    const url = `${base}/api/v1/query_range?query=${encodeURIComponent(panel.query)}&start=${start}&end=${end}&step=${step}`;
    const res = await fetch(url, reqInit);
    // Auth failure: a datasource behind an SSO proxy 3xx-redirects an
    // unauthenticated request to the IdP. Surface it clearly - it aborts every
    // panel identically, so fail fast on the first with an actionable message.
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location") ?? "";
      throw new Error(
        `datasource redirected (HTTP ${res.status}${loc.includes("accounts.google") || loc.includes("/oauth2/") ? " to SSO login" : ""}) - the session cookie/token is missing or expired for this datasource`,
      );
    }
    // A rejected bearer token answers 401/403 with no redirect - just as
    // universal, so fail fast rather than isolating it per panel.
    if (res.status === 401)
      throw new Error(
        "datasource rejected the request (HTTP 401) - the session cookie/token is missing or expired for this datasource",
      );
    if (res.status === 403)
      throw new Error(
        "datasource refused the request (HTTP 403) - the token/cookie authenticated but has no access to this datasource",
      );
    if (!res.ok) {
      const body = (await res.text()).replace(/\s+/g, " ").slice(0, 200);
      panelFailed(panel.title, `datasource HTTP ${res.status} for "${panel.title}": ${body}`);
      continue;
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      const body = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
      panelFailed(
        panel.title,
        `datasource returned non-JSON for "${panel.title}" (an HTML login page? check auth): ${body}`,
      );
      continue;
    }
    const parsed = RangeResponse.parse(json);
    // Prometheus/Grafana signals a query error in a 200 body (status:"error").
    if (parsed.status !== "success") {
      panelFailed(
        panel.title,
        `datasource query error for "${panel.title}": ${parsed.error ?? parsed.status}`,
      );
      continue;
    }
    const values = parsed.data?.result[0]?.values ?? [];
    const points = values
      .map(([t, v]) => ({ t, v: Number(v) }))
      .filter((p) => Number.isFinite(p.v));
    if (points.length) out.push({ title: panel.title, unit: panel.unit, points });
    else emptyPanels++;
  }
  if (out.length > 0) return out;
  // Nothing usable came back. Prefer the first per-panel error verbatim (a
  // real query/auth problem); else, if every panel was reachable but matched
  // zero series, that's almost always a matcher/ref/region mismatch, not "no
  // data" - fail loud so the caller records it (silent empty trends is the
  // #1 confusing failure).
  if (firstError) throw new Error(firstError);
  if (emptyPanels > 0)
    throw new Error(
      `datasource reachable but all ${emptyPanels} panels returned 0 series - the matcher "${refMatcher || "(none)"}" likely doesn't match this project's labels (check the ref, region, and datasource)`,
    );
  return out;
}
