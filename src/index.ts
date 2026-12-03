#!/usr/bin/env bun
import "./envalias.ts"; // SBPERF_* -> PG_ANALYSER_* back-compat; must run first
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { buildAlertRules, renderAlertsYaml, renderExclusions } from "./alerts.ts";
import {
  BENCH_BUILTINS,
  BENCH_PROTOCOLS,
  renderBenchText,
  renderCompareText,
  renderListText,
  renderShowText,
  runBench,
} from "./bench.ts";
import { type Brand, DEFAULT_BRAND, loadBrand } from "./brand.ts";
import { BUILD_SHA, repoHead, staleBuildWarning, versionString } from "./buildinfo.ts";
import { evaluateGate, type GateOptions, renderGateText } from "./check.ts";
import { collect } from "./collect.ts";
import { ConfigError, loadConfig, loadConfigOptional } from "./config.ts";
import {
  type DbTarget,
  parseDbConfig,
  type RawEntry,
  REF,
  regionFromConnstring,
  resolveTargets,
  singleTargetFor,
} from "./dbtargets.ts";
import { computeDiff, renderDiffText } from "./diff.ts";
import { deriveFindings } from "./findings.ts";
import { mergeTrends, parseTrendsFile } from "./importtrends.ts";
import { bindProgress, envLevelExplicit, type Logger, makeLogger } from "./log.ts";
import { Management } from "./management.ts";
import { buildMessages, clientFromEnv, narrate } from "./narrate.ts";
import { assertOverlaySingleProject, loadOverlay } from "./overlay.ts";
import {
  grafanaProfileProblems,
  type Profile,
  parseProfile,
  profileEntries,
  resolveGrafana,
} from "./profile.ts";
import { backfillInstructions, toOpenMetrics } from "./promexport.ts";
import { replicaSources } from "./replicas.ts";
import { htmlToPdf } from "./report/pdf.ts";
import {
  type IndexRow,
  type OrgRow,
  render,
  renderIndex,
  renderNarrativePage,
  renderOrgIndex,
  renderSummary,
  sqlUnreachable,
} from "./report/render.ts";
import type { Analysis } from "./schemas.ts";
import { writeScraper } from "./scraper.ts";
import { DirectSqlRunner } from "./sqlrunner.ts";
import { DEFAULT_STORE, HistoryStore } from "./store.ts";
import { makeTransport, type Transport } from "./transport.ts";
import { computeTrends } from "./trends.ts";

const VERSION = versionString(pkg.version, BUILD_SHA);

// Report branding, resolved once at startup (Supabase default; --brand /
// PG_ANALYSER_BRAND / ./pg-analyser.brand.json override). Read by the render call sites.
let activeBrand: Brand = DEFAULT_BRAND;
// The active audit profiles (--profile <file.json>, repeatable): force-no-PAT + region-mapped
// Grafana creds + target databases, all in one gitignored JSON. Consulted by
// doAllDbs to resolve each project's regional Grafana. Null unless --profile.
let activeProfiles: Profile[] = [];

/**
 * A sweep target carrying its owning profile (when it came from a --profile).
 * doAllDbs uses it per-target so chained profiles keep their own mode (PAT vs
 * no-PAT), regional Grafana, and trend window - one combined index, each DB in
 * its correct mode. Bare --db-url targets carry no profile (profile undefined).
 */
type SweepTarget = DbTarget & { profile?: Profile };

function usage(code = 1): never {
  console.log(`pg-analyser ${VERSION} - Postgres performance analysis (Supabase-native; any Postgres via --db-url)

Usage:
  pg-analyser analyze  --ref <ref> [--out <dir>]   fetch all planes -> analysis.json
  pg-analyser report   <dir>                       analysis.json -> report.html (technical + business)
  pg-analyser summary  <dir>                        analysis.json -> summary.html (optional plain-language one-pager)
  pg-analyser pdf      <dir>                        analysis.json -> report.pdf
  pg-analyser narrate  <dir>                        analysis.json -> narrative.md (LLM pass, needs PG_ANALYSER_LLM_*)
  pg-analyser narrate  <dir> --print-prompt         write prompt.md (grounded prompt) to paste into any chat LLM
  pg-analyser narrate  <dir> --import <file>|-      embed a pasted LLM reply back (file or stdin); no endpoint needed
  pg-analyser import-trends <dir> <file...>         merge external CSV/JSON series into analysis.trends
  pg-analyser full     --ref <ref> [--out <dir>]    analyze + report + pdf
  pg-analyser full     --ref <r1>,<r2> ...          audit several projects + combined index
  pg-analyser full     --ref-file <refs.txt|.csv>   ...refs from a file (one per line / CSV)
  pg-analyser full     --all [--org <organization_id>]  audit every project + index.html
  pg-analyser full     --all --db-config <json>     ...and upgrade each matched project to superuser SQL (PAT + connstrings = full coverage)
  pg-analyser snapshot --ref <ref> [--store <db>]   collect + append to the history store
  pg-analyser diff     <oldDir> <newDir>            compare two analysis.json runs (findings delta + query regressions)
  pg-analyser diff     --ref <ref> [--store <db>]   compare the two most recent store snapshots
  pg-analyser check    <dir> [--fail-on <sev>]      CI gate: exit nonzero if findings breach the threshold
  pg-analyser bench    --db-url <c> [-f x.sql|-b tpcb-like]  pgbench with guardrails -> history store
  pg-analyser bench    --list [--ref <r>]           stored bench runs
  pg-analyser bench    --show <id>                  one stored run, per-run detail
  pg-analyser bench    --compare <idA> <idB>        perf delta + pg_settings diff between two runs
  pg-analyser export-prometheus <dir> [--ref <ref>] history store -> OpenMetrics for promtool backfill
  pg-analyser alerts-init [--ref <ref>] [--dir <d>] write the Prometheus alerting-rule pack
  pg-analyser scrape-init --ref <ref> [--dir <d>]   write the Prometheus+Grafana stack

Flags:
  --store <db>         history SQLite file (default ~/.pg-analyser/history.db)
  --retention-days <n> snapshot: prune snapshots older than n days (default 90, 0=keep)
  --interval <window>  analytics timeframe: 15min|30min|1hr|3hr|1day|3day|7day (default 1day)
  --db-url <connstr>   run SQL as superuser via a Postgres connstring; full-access
                       tier for your own projects - PAT still used for API planes +
                       metrics. Default is the PAT read-only runner. REPEATABLE:
                       sweep several DBs ('full' -> per-DB reports + index;
                       'snapshot' -> each to store). Env fallback (no flag given):
                       PG_ANALYSER_DB_URL plus numbered PG_ANALYSER_DB_URL_2, _3, ...
  --replica-db-url <connstr>  probe a read replica over its own connstring (REPEATABLE;
                       'analyze' and single-database 'full' only): recovery
                       conflicts, replay stall (two samples a few seconds apart),
                       temp files and the settings that must match the primary.
                       Read-only; the connstring is never stored.
                       PG_ANALYSER_REPLICA_SAMPLE_MS sets the gap (default 3000).
  --amcheck [heap]     data-integrity check (opt-in; superuser --db-url + amcheck
                       already installed). Bare: bt_index_check on app B-tree
                       indexes (light). 'heap': also verify_heapam on the biggest
                       tables (HEAVY - reads every page). Never installs amcheck.
  --db-config <file>   JSON list of {name?,ref?,dbUrl} targets (gitignored); an
                       alternative to repeated --db-url. ref auto-derived if omitted.
                       ./pg-analyser.databases.json is auto-loaded when no db flag/env set.
  --prometheus <url>   trends from a scraper's Prometheus instead of the history store
  --prometheus-token <t>  bearer token for an auth'd datasource - e.g. a Grafana
                       datasource proxy (/api/datasources/proxy/uid/<uid>) or an
                       auth'd Prometheus (env: PG_ANALYSER_PROMETHEUS_TOKEN)
  --prometheus-cookie <c> session Cookie header for a datasource behind an SSO
                       proxy that a bearer token can't traverse (the same auth
                       the Grafana UI uses). Token wins if both are set.
                       (env: PG_ANALYSER_PROMETHEUS_COOKIE)
  --prometheus-matcher <m> project-label selector template for a scraper whose
                       schema isn't the default supabase_project_ref="{ref}";
                       "{ref}" -> the project ref (env: PG_ANALYSER_PROMETHEUS_MATCHER)
  --no-pat             force no-PAT mode: ignore any token (incl. the CLI
                       ~/.supabase/access-token fallback) and run on --db-url +
                       Grafana alone. For a profile auditing projects you
                       have a connstring for but no PAT.
                       (env: PG_ANALYSER_NO_PAT=1)
  --profile <file>     one gitignored JSON = the whole no-PAT config: forced
                       no-PAT + region-mapped Grafana creds (per-region cookie)
                       + target databases. full --profile <file> sweeps them,
                       resolving each project's regional Grafana by the region
                       derived from its connstring. CHAINABLE: list several
                       files (--profile a.json b.json) or repeat the flag to
                       combine profiles into ONE index - each DB keeps its own
                       mode (a no-PAT profile's DBs skip the API planes; a PAT
                       profile's use the token), Grafana, and trend window.
                       grafana.regions is one target PER REGION PER PROFILE -
                       two DBs sharing a region but needing different Grafana
                       creds need separate profile files, chained. With a
                       grafana block, every DB's region must have an entry:
                       a missing or misspelt region is a config error before
                       any DB is touched. See
                       pg-analyser.profile.example.json, or
                       pg-analyser.org-{a,b}.profile.example.json for the
                       same-region-different-cookie split.
  --trend-days <n>     trend query window in days (default 30; the store/Grafana
                       is a TSDB so 90 is fine). profile.trendDays wins for a
                       profile run. (env: PG_ANALYSER_TREND_DAYS)
  --incident-scan-days <n>  native-resolution contention scan window (default 7,
                       capped by retention). (env: PG_ANALYSER_INCIDENT_SCAN_DAYS)
  --fail-on <sev>      check: gate severity - high|med|low (default high); exit 1 if breached
  --category <cat>     check/diff: restrict the gate to Performance|Security|Capacity
  --new-since <dir>    check: gate only on findings NEW vs the baseline dir's analysis.json
  -f, --file <x.sql>   bench: custom pgbench script (repeatable, @weight allowed)
  -b, --builtin <name> bench: builtin script: tpcb-like|simple-update|select-only (default tpcb-like)
  --scale <n>          bench: scale factor - 100k account rows per unit (default 1)
  --init               bench: run pgbench -i first (DROPS pgbench_* tables; needs --yes)
  -c, --clients <n>    bench: concurrent connections (default 4)
  -j, --threads <n>    bench: pgbench worker threads (default min(cores, clients))
  -T, --time <s>       bench: seconds per measured run (default 60; <30 warns)
  --warmup <s>         bench: unmeasured warmup run (default 10)
  --runs <n>           bench: measured repetitions (default 3; median + spread reported)
  --protocol <mode>    bench: simple|extended|prepared (default extended)
  -R, --rate <n>       bench: target TPS instead of max speed (pgbench -R)
  --reset-stats        bench: pg_stat_statements_reset() before measuring (superuser)
  --name <label>       bench: free-text label stored with the run
  --json               bench: machine-readable stdout
  -y, --yes            bench: skip confirmations (--init drop warning, busy client)
  --no-sync-check      skip the on-by-default upstream sync check (offline runs)
  --narrative          report/pdf: embed the narrative summary (run 'narrate' first)
  --print-prompt       narrate: write the grounded prompt to prompt.md for copy-paste
  --import <file>|-    narrate: embed a pasted LLM reply (file, or - for stdin)
  --brand <file>       white-label branding JSON (default: Supabase; or PG_ANALYSER_BRAND
                       / ./pg-analyser.brand.json)
  --overlay <file>     per-project review overlay JSON (hide sections + notes;
                       default: ./pg-analyser.overlays/<ref>.json or ~/.pg-analyser/overlays/<ref>.json)
  -h, --help           show this help
  -v, --version        print version

narrate: writes the executive summary (analysis.json -> narrative.md), embedded
at the top of the report with --narrative. Three ways to run it:
  1. auto: set PG_ANALYSER_LLM_BASE_URL + PG_ANALYSER_LLM_MODEL (+ _API_KEY if needed);
     works with OpenAI, a local llama-server, OpenRouter, etc.
  2. copy-paste: 'narrate <dir> --print-prompt' writes prompt.md - paste it into
     any chat LLM (pi.dev / ChatGPT / Claude), then bring the reply back with
     'narrate <dir> --import <reply.md>' (or 'pbpaste | narrate <dir> --import -').
  3. skip it: the report has a deterministic executive summary without any LLM.

30-day trends: run 'pg-analyser snapshot' on a schedule (e.g. hourly cron) to
accumulate history, then 'pg-analyser report <dir>' draws trends from the store.
No Prometheus/Grafana needed - pg-analyser is the collector, SQLite is the store.

<ref> is your project ref (dashboard URL, or 'supabase projects list').
Auth: set SUPABASE_ACCESS_TOKEN (see .env.example).

No-PAT mode: with NO SUPABASE_ACCESS_TOKEN but a --db-url (or PG_ANALYSER_DB_URL /
pg-analyser.databases.json), pg-analyser runs on the superuser connstring alone - SQL
diagnostics + advisors from the self-hosted splinter lints (+ Grafana trends if
PG_ANALYSER_PROMETHEUS_* is set). Management-API planes (provisioning, backups,
pooler, metrics, analytics) are skipped. This is the no-PAT path where
you have a DB connstring but no PAT. '--all' still needs a PAT.`);
  process.exit(code);
}

type Flags = {
  _: string[];
  ref?: string;
  refs: string[];
  refFiles: string[];
  out?: string;
  dir?: string;
  org?: string;
  all?: boolean;
  prometheus?: string;
  prometheusToken?: string;
  prometheusCookie?: string;
  prometheusMatcher?: string;
  noPat?: boolean;
  profiles: string[];
  trendDays?: string;
  incidentScanDays?: string;
  store?: string;
  retentionDays?: number;
  interval?: string;
  dbUrls: string[];
  replicaDbUrls: string[];
  dbConfig?: string;
  noSyncCheck?: boolean;
  failOn?: string;
  category?: string;
  newSince?: string;
  narrative?: boolean;
  printPrompt?: boolean;
  import?: string;
  brand?: string;
  overlay?: string;
  amcheck?: boolean | "heap";
  benchScripts: string[];
  builtin?: string;
  scale?: number;
  init?: boolean;
  yes?: boolean;
  clients?: number;
  threads?: number;
  time?: number;
  warmup?: number;
  runs?: number;
  protocol?: string;
  rate?: number;
  resetStats?: boolean;
  name?: string;
  json?: boolean;
  list?: boolean;
  show?: string;
  compare?: string[];
};

/** Analytics-endpoint timeframe enum (verified live 2026-07; iso ranges are clamped). */
const INTERVALS = ["15min", "30min", "1hr", "3hr", "1day", "3day", "7day"] as const;
export function parseFlags(argv: string[]): Flags {
  const out: Flags = {
    _: [],
    dbUrls: [],
    replicaDbUrls: [],
    refs: [],
    refFiles: [],
    profiles: [],
    benchScripts: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // Consume the NEXT arg as this flag's value, failing loud if it is missing
    // or itself looks like a flag - so `--db-config --amcheck` errors clearly
    // instead of trying to open a file literally named "--amcheck". `-` is
    // allowed (stdin sentinel). Advances the loop index.
    const need = (flag: string): string => {
      const v = argv[++i];
      if (v === undefined || (v.startsWith("--") && v !== "-")) {
        console.error(
          `error: ${flag} expects a value, got ${v === undefined ? "nothing (end of arguments)" : `'${v}'`}`,
        );
        process.exit(1);
      }
      return v;
    };
    if (a === "--help" || a === "-h") usage(0);
    // --ref is repeatable AND accepts comma/space-delimited lists in a single
    // value (--ref a,b or --ref "a b"). Each token accumulates into refs[]; the
    // last also sets `ref` so single-ref call sites keep working unchanged.
    else if (a === "--ref") {
      for (const r of splitRefs(need("--ref"))) {
        out.refs.push(r);
        out.ref = r;
      }
    }
    // --ref-file <path>: read refs from a .txt (one per line) or .csv. Any
    // ref-shaped token (20 lowercase letters) is picked up; headers, names,
    // blank lines and #-comments are ignored. Repeatable.
    else if (a === "--ref-file") out.refFiles.push(need("--ref-file"));
    else if (a === "--out") out.out = need("--out");
    else if (a === "--dir") out.dir = need("--dir");
    else if (a === "--org") out.org = need("--org");
    else if (a === "--prometheus") out.prometheus = need("--prometheus");
    else if (a === "--prometheus-token") out.prometheusToken = need("--prometheus-token");
    else if (a === "--prometheus-cookie") out.prometheusCookie = need("--prometheus-cookie");
    else if (a === "--prometheus-matcher") out.prometheusMatcher = need("--prometheus-matcher");
    else if (a === "--no-pat") out.noPat = true;
    // --profile is repeatable AND accepts several files after a single flag
    // (--profile a.json b.json) OR comma/space-delimited in one value - all
    // chained into ONE combined index. Greedily consume following non-flag
    // tokens; stops at the next --flag (so `--profile a.json --amcheck` is safe).
    else if (a === "--profile") {
      for (const p of need("--profile")
        .split(/[,\s]+/)
        .filter(Boolean))
        out.profiles.push(p);
      while (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) {
        for (const p of argv[++i]!.split(/[,\s]+/).filter(Boolean)) out.profiles.push(p);
      }
    } else if (a === "--trend-days") out.trendDays = need("--trend-days");
    else if (a === "--incident-scan-days") out.incidentScanDays = need("--incident-scan-days");
    else if (a === "--store") out.store = need("--store");
    else if (a === "--retention-days") out.retentionDays = Number(need("--retention-days"));
    else if (a === "--interval") out.interval = need("--interval");
    else if (a === "--db-url") out.dbUrls.push(need("--db-url"));
    else if (a === "--replica-db-url") out.replicaDbUrls.push(need("--replica-db-url"));
    else if (a === "--amcheck") {
      // --amcheck (index-only, light) or --amcheck heap (also verify_heapam,
      // heavy). Superuser + amcheck-installed + opt-in; see collect.ts.
      if (argv[i + 1] === "heap") {
        out.amcheck = "heap";
        i++;
      } else out.amcheck = true;
    } else if (a === "--db-config") out.dbConfig = need("--db-config");
    else if (a === "--brand") out.brand = need("--brand");
    else if (a === "--overlay") out.overlay = need("--overlay");
    else if (a === "--all") out.all = true;
    else if (a === "--fail-on") out.failOn = need("--fail-on");
    else if (a === "--category") out.category = need("--category");
    else if (a === "--new-since") out.newSince = need("--new-since");
    else if (a === "--no-sync-check") out.noSyncCheck = true;
    else if (a === "--narrative") out.narrative = true;
    else if (a === "--print-prompt") out.printPrompt = true;
    else if (a === "--import") out.import = need("--import");
    // bench (pgbench wrapper; docs/bench-design.md). Short forms mirror
    // pgbench's own flags where they exist (-f -b -c -j -T -s would clash
    // with --store's semantics, so scale stays long-only).
    else if (a === "-f" || a === "--file") out.benchScripts.push(need(a));
    else if (a === "-b" || a === "--builtin") out.builtin = need(a);
    else if (a === "--scale") out.scale = Number(need("--scale"));
    else if (a === "--init") out.init = true;
    else if (a === "-c" || a === "--clients") out.clients = Number(need(a));
    else if (a === "-j" || a === "--threads") out.threads = Number(need(a));
    else if (a === "-T" || a === "--time") out.time = Number(need(a));
    else if (a === "--warmup") out.warmup = Number(need("--warmup"));
    else if (a === "--runs") out.runs = Number(need("--runs"));
    else if (a === "--protocol") out.protocol = need("--protocol");
    else if (a === "-R" || a === "--rate") out.rate = Number(need(a));
    else if (a === "--reset-stats") out.resetStats = true;
    else if (a === "--name") out.name = need("--name");
    else if (a === "--json") out.json = true;
    else if (a === "--list") out.list = true;
    else if (a === "--show") out.show = need("--show");
    else if (a === "--compare") out.compare = [need("--compare"), need("--compare (second id)")];
    else if (a === "-y" || a === "--yes") out.yes = true;
    else if (a?.startsWith("--")) usage();
    else if (a) out._.push(a);
  }
  return out;
}

/**
 * Write a project's full report set to `dir` and return its finding counts.
 * A PDF failure (e.g. no Chrome) is returned as `pdfError`, not thrown: the
 * analysis and HTML report are already on disk, and `pg-analyser pdf <dir>`
 * can render the PDF later, so a sweep must not mark the database FAILED.
 */
export async function emitReport(
  analysis: Analysis,
  dir: string,
  overlayFile?: string,
): Promise<{ high: number; med: number; low: number; pdfError?: string }> {
  await mkdir(dir, { recursive: true });
  await Bun.write(join(dir, "analysis.json"), JSON.stringify(analysis, null, 2));
  // Join with the history store so combined reports get the Resource snapshot
  // sparklines too (analysis.json is point-in-time; trends live in the store).
  if (await Bun.file(DEFAULT_STORE).exists()) fillTrendsFromStore(analysis, DEFAULT_STORE);
  const overlay = await loadOverlay({ ref: analysis.meta.ref, file: overlayFile });
  const html = render(analysis, { brand: activeBrand, overlay });
  await Bun.write(join(dir, "report.html"), html);
  let pdfError: string | undefined;
  try {
    await htmlToPdf(html, join(dir, "report.pdf"));
  } catch (err) {
    pdfError = err instanceof Error ? err.message : String(err);
  }
  const f = deriveFindings(analysis);
  return {
    high: f.filter((x) => x.severity === "high").length,
    med: f.filter((x) => x.severity === "med").length,
    low: f.filter((x) => x.severity === "low").length,
    pdfError,
  };
}

/** Sweep progress-line suffix for a report whose PDF step failed. */
function pdfTail(pdfError: string | undefined): string {
  return pdfError ? ` - no PDF (${pdfError})` : "";
}

/**
 * Sweep multiple superuser databases (--db-url x N / --db-config) into per-DB
 * report dirs + an index. SQL runs as superuser per target; the PAT transport
 * still serves each target's API planes + metrics (keyed by its ref).
 */
async function doAllDbs(
  targets: SweepTarget[],
  outBase: string,
  prometheusUrl?: string,
  interval?: string,
  syncCheck?: boolean,
  amcheck?: boolean | "heap",
  overlayFile?: string,
): Promise<void> {
  const transport = resolveTransport();
  // Per-target effective mode: a no-PAT profile's DBs always get a null
  // transport (API planes skipped); the rest use the resolved PAT (if any).
  const patN = transport ? targets.filter((t) => !t.profile?.noPat).length : 0;
  const modeDesc =
    patN === 0
      ? "no PAT - db-url + Grafana only"
      : patN === targets.length
        ? "PAT for API + metrics"
        : `mixed - PAT for ${patN}, no-PAT for ${targets.length - patN}`;
  console.error(
    `> auditing ${targets.length} database${targets.length === 1 ? "" : "s"} (superuser --db-url; ${modeDesc})`,
  );
  const progress = makeProgress(targets.length);
  const sweepLog = sweepLogger();
  const rows: IndexRow[] = [];
  // Report dirs are named by the friendly project name + date (matching --all),
  // not the raw ref - the PAT resolves meta.name, so a PAT+profile run gets
  // readable folders (<name>-YYYY-MM-DD) instead of refs. Falls back to the ref
  // in no-PAT mode (meta.name is the ref there).
  const date = new Date().toISOString().slice(0, 10);
  const usedDirs = new Set<string>();
  for (const t of targets) {
    const label = t.name ?? t.ref;
    const runner = new DirectSqlRunner(t.dbUrl);
    // Per-TARGET profile (chained --profile): each DB keeps its own mode +
    // regional Grafana + trend window. A no-PAT profile's DB gets a null
    // transport even in a mixed run; the rest use the resolved PAT.
    const prof = t.profile;
    const tp = prof?.noPat ? null : transport;
    // Per-project regional Grafana: the target's profile maps its region (derived
    // from its connstring) to that region's host/uid/cookie. Falls back to the
    // global --prometheus / PG_ANALYSER_PROMETHEUS_* when there's no profile
    // grafana block. An unmapped region in a profile that HAS one never gets
    // here: grafanaProfileProblems fails the run in main() before the sweep.
    progress.step(`${label} (${t.ref})`);
    try {
      const analysis = await collect(t.ref, tp, VERSION, {
        ...profileTrendOpts(t, prometheusUrl),
        interval,
        sqlRunner: runner,
        syncCheck,
        amcheck,
        name: t.name,
        region: t.region ?? regionFromConnstring(t.dbUrl) ?? undefined,
        logger: sweepLog,
      }).finally(() => runner.close());
      const projName = t.name || analysis.meta.name || t.ref;
      let projDir = `${slugify(projName) || t.ref}-${date}`;
      while (usedDirs.has(projDir))
        projDir = `${slugify(projName) || t.ref}-${t.ref.slice(0, 8)}-${date}`;
      usedDirs.add(projDir);
      const { pdfError, ...counts } = await emitReport(
        analysis,
        join(outBase, projDir),
        overlayFile,
      );
      // Extract txid headroom: from the database row if present, else from the trend.
      let txidRemaining: number | undefined;
      let txidEtaDays: number | undefined;
      if (analysis.sql.databaseFreezeAge.length) {
        const dbRow = analysis.sql.databaseFreezeAge[0];
        // Bun.SQL may return int8 as strings, so coerce for the check.
        const remaining = dbRow?.remaining;
        txidRemaining =
          typeof remaining === "number"
            ? remaining
            : typeof remaining === "string"
              ? Number(remaining)
              : undefined;
      }
      if (!txidRemaining) {
        const trend = analysis.trends.find((t) => t.title === "Transaction-ID age (max)");
        const recent = trend?.points.at(-1);
        if (recent) {
          // Simple linear projection: remaining = XID_CEILING - current age
          const ceiling = 2 ** 31 - 1_000_000;
          txidRemaining = Math.max(0, ceiling - recent.v);
        }
      }
      // Projection: find the wraparound_projected finding if it fired.
      const projFinding = deriveFindings(analysis).find(
        (f) => f.heuristicId === "wraparound_projected",
      );
      if (projFinding?.title) {
        const match = projFinding.title.match(/~(\d+)\s+days/);
        if (match?.[1]) txidEtaDays = Number(match[1]);
      }
      rows.push({
        name: t.name ?? analysis.meta.name,
        ref: t.ref,
        status: analysis.meta.status,
        ...counts,
        txidRemaining,
        txidEtaDays,
        dir: projDir,
        ...sweepOutcome(analysis).row,
      });
      const n = counts.high + counts.med + counts.low;
      progress.done(`${sweepOutcome(analysis).head(n)}${doneTail(analysis)}${pdfTail(pdfError)}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      rows.push({
        name: label,
        ref: t.ref,
        status: "?",
        high: 0,
        med: 0,
        low: 0,
        txidRemaining: undefined,
        txidEtaDays: undefined,
        dir: t.ref,
        error: msg,
      });
      progress.done(`FAILED: ${msg}`);
    }
  }
  progress.stop();
  await mkdir(outBase, { recursive: true });
  await Bun.write(
    join(outBase, "index.html"),
    renderIndex(rows, new Date().toISOString(), activeBrand),
  );
  console.error(`> index: ${join(outBase, "index.html")}`);
}

/**
 * Logger for a multi-project sweep. Quiet routine INFO by default - the progress
 * bar plus each project's permanent done() line already convey progress, and the
 * suppressed collect start/done detail is folded into that line. WARN/ERROR stay
 * visible (rendered cleanly above the bar via bindProgress). An explicit
 * PG_ANALYSER_LOG_LEVEL wins, so `PG_ANALYSER_LOG_LEVEL=info full --profile ...` restores
 * the full per-plane stream.
 */
function sweepLogger(): Logger {
  return makeLogger({ level: envLevelExplicit() ?? "warn" });
}

/**
 * Sweep verdict for one collected project. An unreachable DB (dbSize probe
 * failed - e.g. the caller's IP is outside the project's network restrictions)
 * still produces an analysis, and trend-only findings, so without this it read
 * "ok - N findings" and showed a clean index row. Mark it PARTIAL on the console
 * and carry the reason as the index row's error so it sorts first and shows ERROR.
 */
/**
 * Trend options for one target: its profile's regional Grafana (host/uid/
 * cookie by the target's region) and trend window, else the global
 * --prometheus. Shared by the sweep and single-DB `analyze --profile`, which
 * used to drop the profile's Grafana and run trend-less.
 */
export function profileTrendOpts(
  t: SweepTarget,
  fallbackUrl?: string,
): {
  prometheusUrl?: string;
  prometheusCookie?: string;
  prometheusMatcher?: string;
  trendDays?: number;
} {
  const graf = t.profile ? resolveGrafana(t.profile, t.region) : null;
  return {
    prometheusUrl: graf?.url ?? fallbackUrl,
    prometheusCookie: graf?.cookie,
    prometheusMatcher: graf?.matcher,
    trendDays: t.profile?.trendDays,
  };
}

export function sweepOutcome(a: Analysis): {
  head: (n: number) => string;
  row: { error?: string };
} {
  const reason = sqlUnreachable(a);
  const count = (n: number) => `${n} finding${n === 1 ? "" : "s"}`;
  return reason
    ? {
        head: (n) => `PARTIAL - SQL unreachable (${reason}) - ${count(n)} from the planes that ran`,
        row: { error: `SQL unreachable: ${reason}` },
      }
    : { head: (n) => `ok - ${count(n)}`, row: {} };
}

/** Compact per-project summary tail for the sweep's done() line. */
function doneTail(a: Analysis): string {
  const bits: string[] = [];
  if (a.meta.collectionMs != null) bits.push(`${(a.meta.collectionMs / 1000).toFixed(1)}s`);
  if (a.trends.length) bits.push(`${a.trends.length} trend pts`);
  // An expired/missing Grafana session is demoted to an INFO note in collect
  // (so it does not read as a failure), and a sweep logs at WARN - so without
  // this the only trace on the console was "3 notes". Name it: it is the one
  // note the user can fix in seconds (refresh the cookie in the profile).
  const grafanaAuth = a.errors.find(
    (e) =>
      (e.source === "trends" || e.source === "contention") &&
      /session cookie\/token is missing or expired|an HTML login page/i.test(e.message),
  );
  if (grafanaAuth)
    bits.push("TRENDS SKIPPED: Grafana session expired or missing - refresh the cookie");
  if (a.errors.length) bits.push(`${a.errors.length} note${a.errors.length === 1 ? "" : "s"}`);
  return bits.length ? ` (${bits.join(", ")})` : "";
}

/**
 * Live progress for multi-project sweeps. On a TTY it animates a spinner + bar
 * in place so the run never looks hung; when piped (CI/logs) it prints one plain
 * line per completed step. Each finished step also leaves a permanent line.
 */
function makeProgress(total: number): {
  step: (label: string) => void;
  done: (result: string) => void;
  stop: () => void;
} {
  const tty = process.stderr.isTTY === true;
  const frames = ["|", "/", "-", "\\"];
  let completed = 0;
  let label = "";
  let frame = 0;
  let active = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const bar = () => {
    const w = 14;
    const f = total ? Math.round((w * completed) / total) : 0;
    return `[${"#".repeat(f)}${"-".repeat(w - f)}]`;
  };
  const clearLine = () => {
    if (tty) process.stderr.write("\r\x1b[2K");
  };
  const paint = () => {
    process.stderr.write(
      `\r\x1b[2K${bar()} ${completed}/${total} ${frames[frame++ % frames.length]} ${label}`,
    );
  };
  // Let the logger erase + repaint the bar around each line so per-plane logs
  // (esp. WARN) never smear the animated bar. repaint only while a step runs.
  if (tty) bindProgress({ clear: clearLine, repaint: () => active && paint() });
  return {
    step(l) {
      label = l;
      active = true;
      if (tty) {
        if (timer) clearInterval(timer);
        paint();
        timer = setInterval(paint, 90);
      }
    },
    done(result) {
      completed++;
      active = false;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      clearLine();
      console.error(`  ${bar()} ${completed}/${total}  ${label}  ${result}`);
    },
    stop() {
      active = false;
      if (timer) clearInterval(timer);
      clearLine();
      if (tty) bindProgress(null);
    },
  };
}

async function doAll(
  orgFilter: string | undefined,
  outBase: string,
  prometheusUrl?: string,
  interval?: string,
  syncCheck?: boolean,
  refFilter?: Set<string>,
  // ref -> superuser connstring. When a project's ref is present, its SQL runs
  // as superuser (deep SQL: WAL dir, pg_hba, exact bloat, amcheck) while the PAT
  // still serves the API planes + metrics. Projects absent from the map stay on
  // the PAT read-only SQL tier. This is the PAT + json maximal-coverage sweep.
  dbUrlByRef?: Map<string, string>,
  amcheck?: boolean | "heap",
  overlayFile?: string,
): Promise<void> {
  const cfg = noPatForced() ? null : loadConfigOptional();
  if (!cfg)
    throw new Error(
      "--all needs a PAT: it enumerates projects via the Management API (and cannot run in forced no-PAT mode). For no-PAT, pass explicit --db-url connstrings (or pg-analyser.databases.json) to 'full'.",
    );
  const transport = makeTransport(cfg);
  const m = new Management(transport);
  let projects = await m.projects();
  if (orgFilter) projects = projects.filter((p) => p.organization_id === orgFilter);
  if (refFilter) {
    projects = projects.filter((p) => refFilter.has(p.id));
    const missing = [...refFilter].filter((r) => !projects.some((p) => p.id === r));
    if (missing.length) throw new Error(`ref(s) not visible to this PAT: ${missing.join(", ")}`);
  }
  if (!projects.length) throw new Error("no projects found");

  // Org metadata for grouping (best-effort: the PAT may lack org scope, in which
  // case we group by organization_id and name the dir by that id).
  const orgMeta = new Map<string, { name: string; slug: string }>();
  try {
    for (const o of await m.organizations())
      orgMeta.set(o.id, { name: o.name, slug: o.slug ?? o.id });
  } catch (err) {
    console.error(
      `> could not list organizations (${err instanceof Error ? err.message : err}); grouping by org id`,
    );
  }

  // Group projects by org.
  const groups = new Map<string, typeof projects>();
  for (const p of projects) {
    const key = p.organization_id ?? "ungrouped";
    const g = groups.get(key);
    if (g) g.push(p);
    else groups.set(key, [p]);
  }
  const date = new Date().toISOString().slice(0, 10);
  const superuserHits = dbUrlByRef ? projects.filter((p) => dbUrlByRef.has(p.id)).length : 0;
  console.error(
    `> auditing ${projects.length} project${projects.length === 1 ? "" : "s"} across ${groups.size} org${groups.size === 1 ? "" : "s"}${
      dbUrlByRef
        ? ` (${superuserHits}/${projects.length} with a superuser connstring -> deep SQL; rest PAT read-only)`
        : ""
    }`,
  );
  const progress = makeProgress(projects.length);
  const sweepLog = sweepLogger();

  const usedOrgDirs = new Set<string>();
  const orgRows: OrgRow[] = [];
  for (const [orgId, orgProjects] of groups) {
    const meta = orgMeta.get(orgId);
    const orgName = meta?.name ?? (orgId === "ungrouped" ? "Ungrouped" : orgId);
    // Prefer the readable org NAME for the dir (the API slug is often the id).
    let orgDir = slugify(orgName) || slugify(meta?.slug ?? "") || orgId;
    while (usedOrgDirs.has(orgDir)) orgDir = `${orgDir}-${orgId.slice(0, 6)}`;
    usedOrgDirs.add(orgDir);

    const rows: IndexRow[] = [];
    let high = 0;
    let med = 0;
    let low = 0;
    let errors = 0;
    const usedProjDirs = new Set<string>();
    for (const p of orgProjects) {
      // project dir: <name>-<date>, deduped with the ref if names collide.
      let projDir = `${slugify(p.name) || p.id}-${date}`;
      while (usedProjDirs.has(projDir))
        projDir = `${slugify(p.name) || p.id}-${p.id.slice(0, 6)}-${date}`;
      usedProjDirs.add(projDir);
      progress.step(`[${orgName}] ${p.name}`);
      // Upgrade this project to the superuser SQL tier if the json supplied a
      // matching connstring; otherwise the PAT read-only runner is used.
      const dbUrl = dbUrlByRef?.get(p.id);
      const runner = dbUrl ? new DirectSqlRunner(dbUrl) : undefined;
      try {
        const analysis = await collect(p.id, transport, VERSION, {
          prometheusUrl,
          interval,
          syncCheck,
          logger: sweepLog,
          sqlRunner: runner,
          amcheck: runner ? amcheck : undefined,
          region: dbUrl ? (regionFromConnstring(dbUrl) ?? undefined) : undefined,
        }).finally(() => runner?.close());
        const { pdfError, ...counts } = await emitReport(
          analysis,
          join(outBase, orgDir, projDir),
          overlayFile,
        );
        // Extract txid headroom for the fleet index column.
        let txidRemaining: number | undefined;
        let txidEtaDays: number | undefined;
        if (analysis.sql.databaseFreezeAge.length) {
          const dbRow = analysis.sql.databaseFreezeAge[0];
          // Bun.SQL may return int8 as strings, so coerce for the check.
          const remaining = dbRow?.remaining;
          txidRemaining =
            typeof remaining === "number"
              ? remaining
              : typeof remaining === "string"
                ? Number(remaining)
                : undefined;
        }
        if (!txidRemaining) {
          const trend = analysis.trends.find((t) => t.title === "Transaction-ID age (max)");
          const recent = trend?.points.at(-1);
          if (recent) {
            const ceiling = 2 ** 31 - 1_000_000;
            txidRemaining = Math.max(0, ceiling - recent.v);
          }
        }
        const projFinding = deriveFindings(analysis).find(
          (f) => f.heuristicId === "wraparound_projected",
        );
        if (projFinding?.title) {
          const match = projFinding.title.match(/~(\d+)\s+days/);
          if (match?.[1]) txidEtaDays = Number(match[1]);
        }
        rows.push({
          name: p.name,
          ref: p.id,
          status: p.status,
          ...counts,
          txidRemaining,
          txidEtaDays,
          dir: projDir,
          ...sweepOutcome(analysis).row,
        });
        high += counts.high;
        med += counts.med;
        low += counts.low;
        const n = counts.high + counts.med + counts.low;
        progress.done(`${sweepOutcome(analysis).head(n)}${doneTail(analysis)}${pdfTail(pdfError)}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors++;
        rows.push({
          name: p.name,
          ref: p.id,
          status: p.status,
          high: 0,
          med: 0,
          low: 0,
          txidRemaining: undefined,
          txidEtaDays: undefined,
          dir: projDir,
          error: msg,
        });
        progress.done(`FAILED: ${msg}`);
      }
    }
    await mkdir(join(outBase, orgDir), { recursive: true });
    await Bun.write(
      join(outBase, orgDir, "index.html"),
      renderIndex(rows, new Date().toISOString(), activeBrand),
    );
    orgRows.push({
      name: orgName,
      dir: orgDir,
      projects: orgProjects.length,
      high,
      med,
      low,
      errors,
    });
  }
  progress.stop();
  await mkdir(outBase, { recursive: true });
  await Bun.write(
    join(outBase, "index.html"),
    renderOrgIndex(orgRows, new Date().toISOString(), activeBrand),
  );
  console.error(`> index: ${join(outBase, "index.html")}`);
}

/** Slug for a filesystem dir: lowercase, alnum + dashes, collapsed. */
function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/** Load config and print a one-line notice when the CLI token is the source. */
function loadCfg() {
  const cfg = loadConfig();
  if (cfg.tokenSource === "cli")
    console.error("> auth: using Supabase CLI token (~/.supabase/access-token)");
  return cfg;
}

/**
 * Resolve a Management-API transport, or null for no-PAT mode. Returns null
 * (with a one-line notice) when no PAT is resolvable - collect then runs on the
 * superuser --db-url + Grafana trends alone, skipping all Management planes.
 */
/** Forced no-PAT mode (--no-pat / PG_ANALYSER_NO_PAT). Ignores any resolvable token
 * - including the personal ~/.supabase/access-token CLI fallback - so a work
 * profile auditing projects never accidentally runs PAT mode. */
function noPatForced(): boolean {
  return ["1", "true", "yes"].includes((process.env.PG_ANALYSER_NO_PAT ?? "").trim().toLowerCase());
}

function resolveTransport(): Transport | null {
  if (noPatForced()) {
    console.error(
      "> no-PAT mode forced (--no-pat / PG_ANALYSER_NO_PAT); ignoring any token - Management API planes skipped",
    );
    return null;
  }
  const cfg = loadConfigOptional();
  if (!cfg) {
    console.error(
      "> no PAT found - running no-PAT mode (superuser SQL + Grafana trends; Management API planes skipped)",
    );
    return null;
  }
  if (cfg.tokenSource === "cli")
    console.error("> auth: using Supabase CLI token (~/.supabase/access-token)");
  return makeTransport(cfg);
}

function defaultOut(ref: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return join("reports", `${ref}-${ts}`);
}

/** Split a --ref value on commas/whitespace into individual tokens. */
function splitRefs(v: string): string[] {
  return v.split(/[\s,]+/).filter(Boolean);
}

/** Default multi-DB config file auto-loaded from cwd when no db flag/env given.
 *  Renamed from sbperf.databases.json (2026-08-11); the old name is still read
 *  when the new one is absent. */
const DEFAULT_DB_CONFIG = "pg-analyser.databases.json";
const LEGACY_DB_CONFIG = "sbperf.databases.json";

/**
 * Collect superuser connstrings from the environment: PG_ANALYSER_DB_URL plus the
 * numbered PG_ANALYSER_DB_URL_2, PG_ANALYSER_DB_URL_3, ... (gaps tolerated). Each var
 * holds ONE full connstring - we never split a single var, since a password can
 * contain any delimiter. Order: base var first, then ascending index.
 */
function collectEnvDbUrls(): string[] {
  const urls: string[] = [];
  if (process.env.PG_ANALYSER_DB_URL) urls.push(process.env.PG_ANALYSER_DB_URL);
  for (let i = 2; i <= 99; i++) {
    const v = process.env[`PG_ANALYSER_DB_URL_${i}`];
    if (v) urls.push(v);
  }
  return urls;
}

/**
 * Extract project refs from a --ref-file (.txt one-per-line, or .csv). Any
 * ref-shaped token (20 lowercase letters) is kept; headers, project names,
 * regions, blank lines and #-comments fall away because they don't match the
 * shape. Throws if the file has content but yields no ref so a wrong column /
 * format fails loud instead of silently auditing nothing.
 */
function parseRefsFile(text: string, path: string): string[] {
  const tokens = text.split(/[\s,]+/).filter(Boolean);
  const refs = tokens.filter((t) => REF.test(t));
  if (tokens.length && !refs.length)
    throw new Error(
      `${path}: no project refs found (expected 20-lowercase-letter refs, one per line or CSV)`,
    );
  return refs;
}

/**
 * Nested default output dir for a single-project run: reports/<org>/<project>-<ts>/
 * to match the `--all` layout (org -> project -> dated run). Resolves the org
 * name + project name via the Management API; falls back to the flat
 * `reports/<ref>-<ts>` on any lookup failure (e.g. a PAT without org scope, or
 * a bare superuser --db-url whose ref isn't a real Supabase project).
 */
async function nestedOut(ref: string): Promise<string> {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  try {
    // No PAT (or forced no-PAT) -> no Management API to resolve names -> flat.
    const cfg = noPatForced() ? null : loadConfigOptional();
    if (!cfg) return defaultOut(ref);
    const m = new Management(makeTransport(cfg));
    const projects = await m.projects();
    const proj = projects.find((p) => p.id === ref);
    if (!proj) return defaultOut(ref);
    const projSlug = slugify(proj.name) || ref;
    let orgSlug = "ungrouped";
    if (proj.organization_id) {
      orgSlug = proj.organization_id;
      try {
        const org = (await m.organizations()).find((o) => o.id === proj.organization_id);
        if (org) orgSlug = slugify(org.name) || slugify(org.slug ?? "") || proj.organization_id;
      } catch {
        // PAT may lack org scope; group by organization_id.
      }
    }
    return join("reports", orgSlug, `${projSlug}-${ts}`);
  } catch {
    return defaultOut(ref);
  }
}

async function doAnalyze(
  ref: string,
  outDir: string,
  prometheusUrl?: string,
  interval?: string,
  dbUrl?: string,
  syncCheck?: boolean,
  amcheck?: boolean | "heap",
  target?: SweepTarget,
  replicaDbUrls: string[] = [],
): Promise<string> {
  const transport = resolveTransport();
  if (!transport && !dbUrl)
    throw new Error(
      "no PAT and no --db-url: nothing to analyze. Set SUPABASE_ACCESS_TOKEN, or pass a --db-url connstring for no-PAT db-url mode.",
    );
  if (amcheck && !dbUrl)
    console.error(
      "> --amcheck ignored: it needs a superuser --db-url (integrity checks run there)",
    );
  const runner = dbUrl ? new DirectSqlRunner(dbUrl) : undefined;
  if (runner)
    console.error(
      `> SQL tier: superuser (--db-url)${transport ? "; PAT used for API + metrics" : " (no PAT - advisors via splinter, no Management planes)"}`,
    );
  console.error(
    `> analyzing ${ref} via ${transport ? "the Management API" : "no-PAT db-url mode"}`,
  );
  // A --profile target carries its own regional Grafana + trend window.
  const trendOpts = target ? profileTrendOpts(target, prometheusUrl) : { prometheusUrl };
  const analysis = await collect(ref, transport, VERSION, {
    ...trendOpts,
    interval,
    sqlRunner: runner,
    syncCheck,
    amcheck,
    region: target?.region ?? (dbUrl ? (regionFromConnstring(dbUrl) ?? undefined) : undefined),
    replicas: replicaSources(replicaDbUrls),
  }).finally(() => runner?.close());
  await mkdir(outDir, { recursive: true });
  const jsonPath = join(outDir, "analysis.json");
  await Bun.write(jsonPath, JSON.stringify(analysis, null, 2));
  console.error(
    `> ${jsonPath} (${analysis.advisors.performance.length} perf / ${analysis.advisors.security.length} sec advisors, ${analysis.errors.length} collection notes)`,
  );
  return jsonPath;
}

/**
 * Compare two runs into a findings-delta + query-regression report. Either two
 * report dirs ('diff <old> <new>') or the two most recent store snapshots for a
 * ref ('diff --ref <ref>'). Purely informational - always exits 0; use 'check'
 * to gate CI on severity.
 */
async function doDiff(
  argA: string | undefined,
  argB: string | undefined,
  ref: string | undefined,
  storePath: string,
): Promise<void> {
  let a: Analysis;
  let b: Analysis;
  if (argA && argB) {
    a = await loadAnalysis(argA);
    b = await loadAnalysis(argB);
  } else if (ref) {
    const store = HistoryStore.open(storePath);
    try {
      const recent = store.recentAnalyses(ref, 2);
      if (recent.length < 2)
        throw new Error(
          `need >= 2 snapshots for ${ref} in ${storePath} (have ${recent.length}) - run 'pg-analyser snapshot --ref ${ref}' on a schedule first`,
        );
      b = recent[0]!; // newest = current
      a = recent[1]!; // older = baseline
    } finally {
      store.close();
    }
  } else {
    throw new Error(
      "diff needs two report dirs ('pg-analyser diff <old> <new>') or --ref <ref> to compare the two latest store snapshots",
    );
  }
  console.log(renderDiffText(computeDiff(a, b)));
}

const CATEGORIES = ["Performance", "Security", "Capacity"] as const;

/**
 * CI gate over a run's findings. Exits nonzero (via process.exit(1)) when a
 * finding breaches --fail-on (default high), optionally scoped to a --category
 * or to only findings NEW since a --new-since baseline dir.
 */
async function doCheck(dir: string, flags: Flags): Promise<void> {
  const failOn = (flags.failOn ?? "high").toLowerCase();
  if (failOn !== "high" && failOn !== "med" && failOn !== "low")
    throw new Error("--fail-on must be one of: high | med | low");
  if (flags.category && !CATEGORIES.includes(flags.category as (typeof CATEGORIES)[number]))
    throw new Error(`--category must be one of: ${CATEGORIES.join(" | ")}`);
  const a = await loadAnalysis(dir);
  const baseline = flags.newSince ? await loadAnalysis(flags.newSince) : null;
  const opts: GateOptions = {
    failOn,
    category: flags.category as GateOptions["category"],
    newOnly: !!flags.newSince,
  };
  const result = evaluateGate(a, baseline, opts);
  console.log(renderGateText(result));
  if (!result.pass) process.exit(1);
}

/**
 * pgbench with methodology guardrails (docs/bench-design.md). Sub-modes:
 * --list / --show / --compare read the history store; the default runs a
 * benchmark against ONE --db-url and stores the result. Inherently no-PAT:
 * pgbench speaks the wire protocol, so a connstring is required.
 */
async function doBench(flags: Flags, targets: SweepTarget[]): Promise<void> {
  const storePath = flags.store ?? DEFAULT_STORE;

  if (flags.list || flags.show || flags.compare) {
    const store = HistoryStore.open(storePath);
    try {
      if (flags.list) {
        console.log(renderListText(store.benchRuns(flags.ref)));
      } else if (flags.show) {
        const row = store.benchRun(Number(flags.show));
        if (!row) throw new Error(`no bench run #${flags.show} in ${storePath}`);
        console.log(renderShowText(row));
      } else if (flags.compare) {
        const [a, b] = flags.compare.map((x) => store.benchRun(Number(x)));
        if (!a || !b)
          throw new Error(
            `compare needs two stored run ids (${flags.compare.join(", ")}) - see 'pg-analyser bench --list'`,
          );
        console.log(renderCompareText(a, b));
      }
    } finally {
      store.close();
    }
    return;
  }

  if (targets.length > 1)
    throw new Error("bench runs against ONE database - pass a single --db-url");
  const target = targets[0];
  if (!target)
    throw new Error(
      "bench needs a --db-url connstring (or PG_ANALYSER_DB_URL / pg-analyser.databases.json with one entry) - pgbench speaks the wire protocol",
    );
  const protocol = (flags.protocol ?? "extended") as (typeof BENCH_PROTOCOLS)[number];
  if (!BENCH_PROTOCOLS.includes(protocol))
    throw new Error(`--protocol must be one of: ${BENCH_PROTOCOLS.join(" | ")}`);
  const builtin = flags.builtin ?? "tpcb-like";
  if (
    !flags.benchScripts.length &&
    !BENCH_BUILTINS.includes(builtin as (typeof BENCH_BUILTINS)[number])
  )
    throw new Error(`--builtin must be one of: ${BENCH_BUILTINS.join(" | ")}`);

  const store = HistoryStore.open(storePath);
  try {
    const res = await runBench(
      {
        dbUrl: target.dbUrl,
        ref: flags.ref ?? target.ref,
        scripts: flags.benchScripts,
        builtin,
        scale: flags.scale ?? 1,
        init: flags.init ?? false,
        yes: flags.yes ?? false,
        clients: flags.clients ?? 4,
        threads: flags.threads,
        timeS: flags.time ?? 60,
        warmupS: flags.warmup ?? 10,
        runs: flags.runs ?? 3,
        protocol,
        rate: flags.rate,
        resetStats: flags.resetStats ?? false,
        name: flags.name,
        json: flags.json ?? false,
      },
      store,
    );
    console.log(flags.json ? JSON.stringify(res, null, 2) : renderBenchText(res));
  } finally {
    store.close();
  }
}

async function loadAnalysis(dir: string) {
  const { Analysis } = await import("./schemas.ts");
  const path = join(dir, "analysis.json");
  if (!(await Bun.file(path).exists())) {
    throw new Error(
      `no analysis.json in ${dir} - run 'pg-analyser analyze --ref <ref> --out ${dir}' first`,
    );
  }
  return Analysis.parse(await Bun.file(path).json());
}

/**
 * Collect a fresh snapshot and append it to the history store. Meant for a
 * schedule (hourly cron); trends accrue as snapshots accumulate. Also writes
 * analysis.json so the run doubles as a one-shot analyze.
 */
async function doSnapshot(
  ref: string,
  outDir: string,
  storePath: string,
  retentionDays: number,
  interval?: string,
  dbUrl?: string,
  syncCheck?: boolean,
): Promise<void> {
  const transport = resolveTransport();
  if (!transport && !dbUrl)
    throw new Error(
      "no PAT and no --db-url: nothing to snapshot. Set SUPABASE_ACCESS_TOKEN, or pass a --db-url connstring.",
    );
  const runner = dbUrl ? new DirectSqlRunner(dbUrl) : undefined;
  if (runner) console.error("> SQL tier: superuser (--db-url); PAT used for API + metrics");
  console.error(`> snapshot ${ref} via ${transport ? "the Management API" : "no-PAT db-url mode"}`);
  const analysis = await collect(ref, transport, VERSION, {
    interval,
    sqlRunner: runner,
    syncCheck,
    region: dbUrl ? (regionFromConnstring(dbUrl) ?? undefined) : undefined,
  }).finally(() => runner?.close());
  await mkdir(outDir, { recursive: true });
  await Bun.write(join(outDir, "analysis.json"), JSON.stringify(analysis, null, 2));

  const store = HistoryStore.open(storePath);
  try {
    store.record(analysis);
    const pruned = retentionDays > 0 ? store.prune(ref, retentionDays) : 0;
    const n = store.snapshotCount(ref);
    console.error(
      `> stored -> ${storePath} (${n} snapshot${n === 1 ? "" : "s"} for ${ref}${pruned ? `, pruned ${pruned}` : ""})`,
    );
    console.error(
      n >= 2
        ? "> run 'pg-analyser report' to render trends from accumulated history"
        : "> trends need >=2 snapshots; schedule this command to accumulate history",
    );
  } finally {
    store.close();
  }
}

/**
 * Fill analysis.trends from the history store when no scraper-sourced trends
 * are already baked in (i.e. analyze wasn't run with --prometheus). Reads the
 * store read-only; needs >=2 snapshots for the ref to compute any rate series.
 */
function fillTrendsFromStore(
  analysis: Awaited<ReturnType<typeof loadAnalysis>>,
  storePath: string,
) {
  if (analysis.trends.length) return; // scraper trends win if present
  const store = HistoryStore.open(storePath);
  try {
    const snaps = store.loadForTrends(analysis.meta.ref);
    if (snaps.length >= 2) {
      analysis.trends = computeTrends(snaps);
      if (analysis.trends.length) analysis.meta.trendSource = "store";
    }
  } finally {
    store.close();
  }
}

/**
 * Export the accumulated history store as OpenMetrics for promtool backfill,
 * so Grafana can query pg-analyser's corpus retroactively. One ref (--ref) or all
 * refs in the store (labels carry supabase_project_ref to disambiguate).
 */
async function doExportPrometheus(
  outDir: string,
  ref: string | undefined,
  storePath: string,
): Promise<void> {
  if (!(await Bun.file(storePath).exists())) {
    throw new Error(`no history store at ${storePath} - run 'pg-analyser snapshot' first`);
  }
  const store = HistoryStore.open(storePath);
  try {
    const refs = ref ? [ref] : store.refs();
    if (!refs.length) throw new Error(`history store ${storePath} is empty`);
    const snaps = refs.flatMap((r) => store.loadForTrends(r));
    if (!snaps.length) throw new Error(`no snapshots for ${ref ?? "any ref"} in ${storePath}`);

    const om = toOpenMetrics(snaps);
    const seriesCount = (om.match(/^# TYPE /gm) ?? []).length;
    const sampleCount = snaps.reduce((n, s) => n + s.samples.length, 0);
    const tsList = snaps.map((s) => s.ts).sort((a, b) => a - b);
    const span = tsList.length
      ? `${new Date(tsList[0]! * 1000).toISOString()} .. ${new Date(tsList.at(-1)! * 1000).toISOString()}`
      : "(none)";

    await mkdir(outDir, { recursive: true });
    const omPath = join(outDir, `pg-analyser-${ref ?? "all"}.om`);
    await Bun.write(omPath, om);
    console.error(
      `> ${omPath} (${refs.length} ref(s), ${snaps.length} snapshots, ${seriesCount} families, ${sampleCount} samples)`,
    );
    console.error(`> time range: ${span}`);
    console.error("");
    console.error(backfillInstructions(omPath));
  } finally {
    store.close();
  }
}

async function doReport(
  dir: string,
  storePath?: string,
  narrative?: boolean,
  overlayFile?: string,
): Promise<string> {
  const analysis = await loadAnalysis(dir);
  const path = storePath ?? DEFAULT_STORE;
  if (await Bun.file(path).exists()) fillTrendsFromStore(analysis, path);
  if (narrative && !analysis.narrative)
    console.error(
      "> --narrative given but analysis.json has none; run 'pg-analyser narrate' first",
    );
  const overlay = await loadOverlay({ ref: analysis.meta.ref, file: overlayFile });
  const htmlPath = join(dir, "report.html");
  await Bun.write(htmlPath, render(analysis, { narrative, brand: activeBrand, overlay }));
  console.error(`> ${htmlPath}`);
  return htmlPath;
}

async function doSummary(dir: string): Promise<string> {
  const analysis = await loadAnalysis(dir);
  const path = join(dir, "summary.html");
  await Bun.write(path, renderSummary(analysis, activeBrand));
  console.error(`> ${path}`);
  return path;
}

async function doPdf(
  dir: string,
  narrative?: boolean,
  storePath?: string,
  overlayFile?: string,
): Promise<string> {
  const analysis = await loadAnalysis(dir);
  const store = storePath ?? DEFAULT_STORE;
  if (await Bun.file(store).exists()) fillTrendsFromStore(analysis, store);
  const overlay = await loadOverlay({ ref: analysis.meta.ref, file: overlayFile });
  const pdfPath = join(dir, "report.pdf");
  const passes = await htmlToPdf(
    render(analysis, { narrative, brand: activeBrand, overlay }),
    pdfPath,
  );
  console.error(`> ${pdfPath} (${passes} render passes)`);
  return pdfPath;
}

/**
 * Merge externally-exported time series (Grafana CSV export, Prometheus dump,
 * spreadsheet, ...) into analysis.trends so `report` renders them as native
 * trend panels. Vendor-neutral: pg-analyser ingests a file you produced, it never
 * talks to your dashboard.
 */
async function doImportTrends(dir: string, files: string[]): Promise<void> {
  if (!files.length) throw new Error("import-trends needs at least one CSV/JSON file");
  const analysis = await loadAnalysis(dir);
  let added = 0;
  for (const f of files) {
    const text = await Bun.file(f).text();
    const series = parseTrendsFile(f, text);
    if (!series.length) {
      console.error(`> ${f}: no usable series (need a time column + >=1 numeric column)`);
      continue;
    }
    analysis.trends = mergeTrends(analysis.trends, series);
    analysis.meta.trendSource = "import";
    added += series.length;
    console.error(`> ${f}: ${series.length} series (${series.map((s) => s.title).join(", ")})`);
  }
  const path = join(dir, "analysis.json");
  await Bun.write(path, JSON.stringify(analysis, null, 2));
  console.error(`> merged ${added} series into ${path} (${analysis.trends.length} total)`);
  console.error("> run 'pg-analyser report' / 'pdf' to render them");
}

/** Persist a narrative markdown onto analysis.json + emit narrative.md/html. */
async function embedNarrative(dir: string, analysis: Analysis, md: string): Promise<string> {
  analysis.narrative = md;
  await Bun.write(join(dir, "analysis.json"), JSON.stringify(analysis, null, 2));
  const path = join(dir, "narrative.md");
  await Bun.write(path, md);
  await Bun.write(join(dir, "narrative.html"), renderNarrativePage(analysis, activeBrand));
  console.error(`> ${path}`);
  console.error(`> ${join(dir, "narrative.html")}`);
  console.error(`> embed in the report with: pg-analyser report ${dir} --narrative`);
  return path;
}

async function doNarrate(
  dir: string,
  opts: { printPrompt?: boolean; importPath?: string; storePath?: string } = {},
): Promise<string> {
  const analysis = await loadAnalysis(dir);

  // --import: read the reply from a chat LLM (file or '-' for stdin) and embed
  // it. No API/endpoint needed - this is the pi.dev / copy-paste round-trip.
  if (opts.importPath) {
    const src = opts.importPath;
    const raw = src === "-" ? await Bun.stdin.text() : await Bun.file(src).text();
    const md = raw.trim();
    const where = src === "-" ? "stdin" : src;
    if (!md) throw new Error(`imported narrative is empty (${where})`);
    // Guard the #1 footgun: importing prompt.md (the thing you paste INTO the
    // LLM) instead of the LLM's reply. The prompt has ## SYSTEM + ## USER;
    // a real analysis starts with ## Executive summary.
    if (/^##\s+SYSTEM\b/m.test(md) && /^##\s+USER\b/m.test(md))
      throw new Error(
        `${where} looks like the PROMPT (the pg-analyser --print-prompt output), not the model's reply. ` +
          `Paste the chat LLM's ANSWER (the analysis, starting with "## Executive summary") - not prompt.md.`,
      );
    const header = `<!-- imported into pg-analyser from ${where}; the deterministic report.html is ground truth -->\n\n`;
    return embedNarrative(dir, analysis, `${header}${md}\n`);
  }

  // Give the LLM (or the pasted prompt) the trend context too, without baking
  // trends into the persisted analysis.json (fill a throwaway copy).
  const forLlm = structuredClone(analysis);
  const store = opts.storePath ?? DEFAULT_STORE;
  if (await Bun.file(store).exists()) fillTrendsFromStore(forLlm, store);

  // --print-prompt: emit the exact grounded prompt (system rules + JSON digest)
  // so it can be pasted into any chat LLM (pi.dev, ChatGPT, Claude) by hand.
  if (opts.printPrompt) {
    const msgs = buildMessages(forLlm);
    const text = `${msgs
      .map((m) => `## ${m.role.toUpperCase()}\n\n${m.content}`)
      .join("\n\n---\n\n")}\n`;
    const p = join(dir, "prompt.md");
    await Bun.write(p, text);
    console.error(`> ${p}`);
    console.error("> 1. paste prompt.md into a chat LLM (pi.dev / ChatGPT / Claude)");
    console.error("> 2. save the LLM's ANSWER (not the prompt) to a file, e.g. reply.md");
    console.error(
      `> 3. pg-analyser narrate ${dir} --import reply.md   (or: pbpaste | pg-analyser narrate ${dir} --import -)`,
    );
    return p;
  }

  // Default: call the configured OpenAI-compatible endpoint.
  const built = clientFromEnv();
  if ("error" in built) throw new Error(built.error);
  console.error(`> narrating ${dir} via ${built.client.model}`);
  const md = await narrate(forLlm, built.client);
  return embedNarrative(dir, analysis, md);
}

/**
 * Write the Prometheus alerting-rule pack. Pure generation from the heuristics
 * catalogue - no PAT, no DB, no network. --ref scopes every expression to one
 * project via the supabase_project_ref label the metrics endpoint emits itself;
 * omit it for a single-project scraper.
 */
async function doAlertsInit(ref: string | undefined, dir: string): Promise<void> {
  // --ref '~<regex>' produces a regex matcher instead of equality. The common
  // case is '~.+' (label present) for multi-project scrapers sharing a TSDB
  // with other node/postgres exporters: without it, node_* rules fire on ANY
  // scraped host (edge routers, other Postgres hosts), not just Supabase projects.
  const regex = ref?.startsWith("~") ? ref.slice(1) : undefined;
  const matcher = regex
    ? `supabase_project_ref=~"${regex}"`
    : ref
      ? `supabase_project_ref="${ref}"`
      : "";
  const rules = buildAlertRules({ refMatcher: matcher });
  await mkdir(dir, { recursive: true });
  const yamlPath = join(dir, "alerts.yml");
  await Bun.write(
    yamlPath,
    renderAlertsYaml(rules, ref && !regex ? `pg-analyser-${ref}` : "pg-analyser"),
  );
  await Bun.write(
    join(dir, "EXCLUSIONS.md"),
    `# Findings deliberately NOT alerted on\n\n${renderExclusions()}\n`,
  );
  console.error(`> ${yamlPath} (${rules.length} rules)`);
  console.error(`> ${join(dir, "EXCLUSIONS.md")} - what is left out, and why`);
  console.error("");
  console.error("Load it into the scrape-init stack (or any Prometheus):");
  console.error("");
  console.error(`  cp ${yamlPath} scraper-live/alerts.yml`);
  console.error("  # prometheus.yml:  rule_files: [ /etc/prometheus/alerts.yml ]");
  console.error("  # compose.yml:     ./alerts.yml:/etc/prometheus/alerts.yml:ro");
  console.error("  (cd scraper-live && docker compose restart prometheus)");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (cmd === "--version" || cmd === "-v") {
    console.log(VERSION);
    process.exit(0);
  }
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") usage(0);
  const stale = staleBuildWarning(BUILD_SHA, BUILD_SHA ? repoHead(process.cwd()) : null);
  if (stale) console.error(stale);
  const flags = parseFlags(argv.slice(1));
  if (flags.interval && !INTERVALS.includes(flags.interval as (typeof INTERVALS)[number])) {
    console.error(`error: --interval must be one of ${INTERVALS.join(" | ")}`);
    process.exit(1);
  }
  activeBrand = await loadBrand({ file: flags.brand });
  // Bridge the flag to the env that collect reads, so the token reaches
  // fetchTrends without threading a secret through every collect call site.
  if (flags.prometheusToken) process.env.PG_ANALYSER_PROMETHEUS_TOKEN = flags.prometheusToken;
  if (flags.prometheusCookie) process.env.PG_ANALYSER_PROMETHEUS_COOKIE = flags.prometheusCookie;
  if (flags.prometheusMatcher) process.env.PG_ANALYSER_PROMETHEUS_MATCHER = flags.prometheusMatcher;
  if (flags.noPat) process.env.PG_ANALYSER_NO_PAT = "1";
  if (flags.trendDays) process.env.PG_ANALYSER_TREND_DAYS = flags.trendDays;
  if (flags.incidentScanDays) process.env.PG_ANALYSER_INCIDENT_SCAN_DAYS = flags.incidentScanDays;

  // A --profile <file.json> is the whole no-PAT config in one gitignored JSON:
  // force-no-PAT + region-mapped Grafana creds + target databases. Loaded
  // before target resolution so its databases become the targets and noPat
  // forces the mode.
  if (flags.profiles.length) {
    activeProfiles = await Promise.all(
      flags.profiles.map(async (f) => parseProfile(await Bun.file(f).text())),
    );
    // Force no-PAT globally ONLY when EVERY chained profile is no-PAT. In a mixed
    // run (some PAT, some no-PAT) the PAT must resolve for the PAT profiles;
    // doAllDbs then passes a null transport per-target for the no-PAT ones.
    if (activeProfiles.every((p) => p.noPat)) process.env.PG_ANALYSER_NO_PAT = "1";
    flags.profiles.forEach((f, i) => {
      const p = activeProfiles[i]!;
      console.error(
        `> profile: ${f} (${p.databases.length} db${p.databases.length === 1 ? "" : "s"}${p.noPat ? ", no-PAT" : ", PAT"})`,
      );
    });
    if (activeProfiles.length > 1)
      console.error(
        `> chaining ${activeProfiles.length} profiles -> one combined index (${activeProfiles.reduce((n, p) => n + p.databases.length, 0)} dbs)`,
      );
  }

  try {
    // Resolve superuser DB targets. Precedence: a --profile's databases win;
    // then explicit flags (--db-url repeatable + --db-config, merged). With NO
    // explicit db flag, fall back to env, then to an auto-discovered config file:
    //   1. --profile <file.json>       (its databases[])
    //   2. --db-url / --db-config      (explicit; merged)
    //   3. PG_ANALYSER_DB_URL[_N] env vars  (numbered; each a full connstring)
    //   4. ./pg-analyser.databases.json     (auto-loaded if it exists)
    let targets: SweepTarget[] = [];
    if (activeProfiles.length) {
      // Each profile's databases resolve independently and carry that profile,
      // so a chained run keeps per-DB mode + Grafana. Preserve the single-
      // profile-single-db --ref fallback for ref derivation.
      const single = activeProfiles.length === 1 && activeProfiles[0]!.databases.length === 1;
      for (const p of activeProfiles) {
        for (const t of resolveTargets(profileEntries(p), single ? flags.ref : undefined))
          targets.push({ ...t, profile: p });
      }
      // Fail before any database is touched when a profile's Grafana block
      // can't resolve trends for one of its databases (a misspelt region key
      // used to surface only as a collection note after the sweep said "ok").
      const problems = activeProfiles.flatMap((p, i) =>
        grafanaProfileProblems(
          p,
          targets.filter((t) => t.profile === p),
        ).map((m) => `${flags.profiles[i]}: ${m}`),
      );
      if (problems.length)
        throw new ConfigError(
          `profile Grafana config would skip trends:\n  - ${problems.join("\n  - ")}`,
        );
    } else {
      const raw: RawEntry[] = [];
      if (flags.dbUrls.length || flags.dbConfig) {
        if (flags.dbConfig) raw.push(...parseDbConfig(await Bun.file(flags.dbConfig).text()));
        for (const u of flags.dbUrls) raw.push({ dbUrl: u });
      } else {
        const envUrls = collectEnvDbUrls();
        if (envUrls.length) {
          for (const u of envUrls) raw.push({ dbUrl: u });
        } else if (await Bun.file(DEFAULT_DB_CONFIG).exists()) {
          raw.push(...parseDbConfig(await Bun.file(DEFAULT_DB_CONFIG).text()));
          console.error(`> db targets: auto-loaded ${DEFAULT_DB_CONFIG} (${raw.length})`);
        } else if (await Bun.file(LEGACY_DB_CONFIG).exists()) {
          raw.push(...parseDbConfig(await Bun.file(LEGACY_DB_CONFIG).text()));
          console.error(`> db targets: auto-loaded ${LEGACY_DB_CONFIG} (${raw.length})`);
        }
      }
      if (raw.length) targets = resolveTargets(raw, raw.length === 1 ? flags.ref : undefined);
    }

    // Expand --ref-file(s) into refs[], then dedupe (a ref may repeat across
    // flags + files). The last file token also sets the single `ref`.
    for (const f of flags.refFiles) {
      const fromFile = parseRefsFile(await Bun.file(f).text(), f);
      flags.refs.push(...fromFile);
      if (fromFile.length) flags.ref = fromFile.at(-1);
    }
    if (flags.refs.length) {
      flags.refs = [...new Set(flags.refs)];
      flags.ref ??= flags.refs.at(-1);
    }
    // A lone superuser target serves a single --ref only when it is that
    // project (singleTargetFor throws on a mismatch). Multi-ref runs never use
    // it: their per-ref branches pass no connstring.
    // Resolved lazily: only the commands that run SQL on it check the ref.
    const singleDbUrl = (): string | undefined =>
      flags.refs.length > 1 ? undefined : singleTargetFor(targets, flags.ref)?.dbUrl;
    // --replica-db-url belongs to one primary: 'analyze', or 'full' on one database.
    if (flags.replicaDbUrls.length) {
      if (cmd !== "analyze" && cmd !== "full")
        throw new ConfigError("--replica-db-url applies to 'analyze' and 'full' only");
      if (flags.all || activeProfiles.length || targets.length > 1 || flags.refs.length > 1)
        throw new ConfigError(
          "--replica-db-url belongs to ONE primary: it cannot be combined with --all, --profile, several --db-url or several --ref",
        );
    }

    switch (cmd) {
      case "analyze": {
        if (targets.length > 1)
          throw new Error("multiple --db-url given; use 'full' to sweep them into per-DB reports");
        if (flags.refs.length > 1)
          throw new Error(
            "multiple --ref given; 'analyze' writes one analysis.json - use 'full' for a combined multi-project index",
          );
        const ref = flags.ref ?? targets[0]?.ref;
        if (!ref) usage();
        await doAnalyze(
          ref,
          flags.out ?? (await nestedOut(ref)),
          flags.prometheus,
          flags.interval,
          singleDbUrl(),
          !flags.noSyncCheck,
          flags.amcheck,
          targets[0],
          flags.replicaDbUrls,
        );
        break;
      }
      case "report": {
        const dir = flags._[0];
        if (!dir) usage();
        await doReport(dir, flags.store, flags.narrative, flags.overlay);
        break;
      }
      case "export-prometheus": {
        const dir = flags._[0];
        if (!dir) usage();
        await doExportPrometheus(dir, flags.ref, flags.store ?? DEFAULT_STORE);
        break;
      }
      case "snapshot": {
        const store = flags.store ?? DEFAULT_STORE;
        const ret = flags.retentionDays ?? 90;
        if (targets.length > 1) {
          for (const t of targets)
            await doSnapshot(
              t.ref,
              flags.out ?? defaultOut(t.ref),
              store,
              ret,
              flags.interval,
              t.dbUrl,
              !flags.noSyncCheck,
            );
          break;
        }
        if (flags.refs.length > 1) {
          for (const r of flags.refs)
            await doSnapshot(
              r,
              flags.out ?? (await nestedOut(r)),
              store,
              ret,
              flags.interval,
              undefined,
              !flags.noSyncCheck,
            );
          break;
        }
        const ref = flags.ref ?? targets[0]?.ref;
        if (!ref) usage();
        await doSnapshot(
          ref,
          flags.out ?? (await nestedOut(ref)),
          store,
          ret,
          flags.interval,
          singleDbUrl(),
          !flags.noSyncCheck,
        );
        break;
      }
      case "summary": {
        const dir = flags._[0];
        if (!dir) usage();
        await doSummary(dir);
        break;
      }
      case "diff": {
        await doDiff(flags._[0], flags._[1], flags.ref, flags.store ?? DEFAULT_STORE);
        break;
      }
      case "check": {
        const dir = flags._[0];
        if (!dir) usage();
        await doCheck(dir, flags);
        break;
      }
      case "bench": {
        await doBench(flags, targets);
        break;
      }
      case "pdf": {
        const dir = flags._[0];
        if (!dir) usage();
        await doPdf(dir, flags.narrative, flags.store, flags.overlay);
        break;
      }
      case "narrate": {
        const dir = flags._[0];
        if (!dir) usage();
        await doNarrate(dir, {
          printPrompt: flags.printPrompt,
          importPath: flags.import,
          storePath: flags.store,
        });
        break;
      }
      case "import-trends": {
        const [dir, ...files] = flags._;
        if (!dir) usage();
        await doImportTrends(dir, files);
        break;
      }
      case "full": {
        assertOverlaySingleProject(flags.overlay, {
          all: Boolean(flags.all),
          refCount: flags.refs.length,
          targetCount: targets.length,
          profileCount: activeProfiles.length,
        });
        if (flags.all) {
          const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
          // Maximal coverage: PAT enumerates + serves API planes/metrics, and any
          // project whose ref has a connstring (--db-config / --db-url / env /
          // auto-loaded pg-analyser.databases.json) is upgraded to superuser SQL.
          const dbUrlByRef = new Map(targets.map((t) => [t.ref, t.dbUrl]));
          await doAll(
            flags.org,
            flags.out ?? join("reports", `all-${ts}`),
            flags.prometheus,
            flags.interval,
            !flags.noSyncCheck,
            undefined,
            dbUrlByRef.size ? dbUrlByRef : undefined,
            flags.amcheck,
            flags.overlay,
          );
          break;
        }
        // A profile (>=1 db) always sweeps via doAllDbs, so per-project regional
        // Grafana resolution lives in one place. Bare --db-url with >1 target
        // does the same; a single bare --db-url falls through to doAnalyze.
        if (activeProfiles.length || targets.length > 1) {
          const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
          await doAllDbs(
            targets,
            flags.out ?? join("reports", `all-dbs-${ts}`),
            flags.prometheus,
            flags.interval,
            !flags.noSyncCheck,
            flags.amcheck,
            flags.overlay,
          );
          break;
        }
        // Multiple --ref (PAT-only): audit just those projects, grouped org ->
        // project with a combined index, reusing the --all path via refFilter.
        if (flags.refs.length > 1) {
          const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
          await doAll(
            flags.org,
            flags.out ?? join("reports", `refs-${ts}`),
            flags.prometheus,
            flags.interval,
            !flags.noSyncCheck,
            new Set(flags.refs),
            undefined,
            undefined,
            flags.overlay,
          );
          break;
        }
        const ref = flags.ref ?? targets[0]?.ref;
        if (!ref) usage();
        const dir = flags.out ?? (await nestedOut(ref));
        await doAnalyze(
          ref,
          dir,
          flags.prometheus,
          flags.interval,
          singleDbUrl(),
          !flags.noSyncCheck,
          flags.amcheck,
          undefined,
          flags.replicaDbUrls,
        );
        await doReport(dir, undefined, undefined, flags.overlay);
        await doPdf(dir, undefined, undefined, flags.overlay);
        console.error(`> done: ${dir}`);
        break;
      }
      case "alerts-init": {
        await doAlertsInit(flags.ref, flags.dir ?? "alerts-pack");
        break;
      }
      case "scrape-init": {
        if (!flags.ref) usage();
        const dir = await writeScraper(flags.ref, loadCfg(), flags.dir ?? "scraper-live");
        console.error(`> wrote scraper stack to ${dir} - cd there and 'docker compose up -d'`);
        break;
      }
      default:
        usage();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(err instanceof ConfigError ? `config error: ${msg}` : `error: ${msg}`);
    if (process.env.PG_ANALYSER_DEBUG && err instanceof Error) console.error(err.stack);
    process.exit(1);
  }
}

// Guard so the module can be imported (e.g. to unit-test parseFlags) without
// executing the CLI against the test runner's own argv.
if (import.meta.main) await main();
