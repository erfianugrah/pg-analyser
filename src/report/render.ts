import { type Brand, brandVars, DEFAULT_BRAND, faviconTag } from "../brand.ts";
import {
  deriveFindings,
  derivePositives,
  type Finding,
  type Positive,
  parseCronIntervalSeconds,
  type Severity,
  statsWindowDays,
} from "../findings.ts";
import { THRESHOLDS } from "../heuristics.ts";
import { lockCapacityRows } from "../locktable.ts";
import { EMPTY_OVERLAY, type Overlay } from "../overlay.ts";
import { replicaTables } from "../replicas.ts";
import type { Advisor, Analysis, SqlRow } from "../schemas.ts";
import { mdInline, mdToHtml } from "./markdown.ts";
import { sweepSections } from "./sweepsections.ts";

/** Header block: brand logo + title, shared by every rendered page. */
function brandHead(brand: Brand, title: string): string {
  return `<div class=brandhead><span class=logo>${brand.logoSvg}</span><h1>${esc(title)}</h1></div>`;
}
const BRAND_CSS =
  ".brandhead{display:flex;align-items:center;gap:10px}.brandhead .logo svg{height:28px;width:auto;display:block}.brandhead h1{margin:0}";

/**
 * Shared theme tokens + dark-mode override for every rendered page. Colours flow
 * through CSS custom properties so a single prefers-color-scheme block flips the
 * whole report; scoped to `screen` so print/PDF always stays light. In dark mode
 * links use the (bright) brand accent for contrast.
 */
function themeVars(brand: Brand): string {
  return `:root{--fg:#1a1a1a;--mut:#666;--line:#ddd;--bg:#fff;--panel:#f6f6f6;--stripe:#fafafa;--code:#f2f2f2;--track:#eee;--spark:#fafafa;--lvlinfo:#e6f0ff;${brandVars(brand)};--okbg:#e3f4e3;--warnbg:#fff4d6;--errbg:#fde2e2}
  @media screen and (prefers-color-scheme:dark){:root{--fg:#e7e8ea;--mut:#9aa1aa;--line:#2b2f36;--bg:#16181c;--panel:#1d2026;--stripe:#191c21;--code:#22262d;--track:#2b2f36;--spark:#191c21;--lvlinfo:#1d2b45;--okbg:#16351f;--warnbg:#3a3410;--errbg:#3a1d1d;--link:var(--accent)}}`;
}

const esc = (s: unknown): string =>
  String(s ?? "").replace(
    /[&<>]/g,
    (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[m] as string,
  );

/**
 * Advisor detail is inline markdown (`code` spans, [docs](url) links) with
 * backslash-escaped backticks. Unescape the backticks, then render the inline
 * subset to HTML (mdInline HTML-escapes first, so it's injection-safe) - so
 * `public.foo` shows monospaced and [docs](...) becomes a real link instead of
 * literal markdown syntax in the cell.
 */
const cleanText = (s: unknown): string => mdInline(String(s ?? "").replace(/\\`/g, "`"));

/**
 * Header identity: "name (ref)" but just "ref" when name === ref (the no-PAT,
 * no-profile-name case, where name falls back to ref - showing "ref (ref)" is
 * pure noise). Returns HTML with the ref in a <code> tag.
 */
const metaIdent = (m: { name: string; ref: string }): string =>
  m.name && m.name !== m.ref
    ? `<code>${esc(m.name)}</code> (${esc(m.ref)})`
    : `<code>${esc(m.ref)}</code>`;

/** Treat the "unknown"/"" placeholders (no-PAT region/status) as absent. */
const known = (v: string | null | undefined): string | null => (v && v !== "unknown" ? v : null);

/** Join non-empty header segments with the middot separator. */
const metaLine = (parts: (string | null | undefined)[]): string =>
  parts.filter(Boolean).join(" &middot; ");

const bytes = (n: number | null): string => {
  if (n == null) return "-";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
};

/** Cancellations per day from the server log (counts only), under the timeout table. */
function timeoutLogHtml(log: Analysis["sql"]["timeoutLog"]): string {
  if (!log || log.total === 0) return "";
  const rows = log.days.slice(0, 14).map((d) => ({ day: d.day, cancellations: d.count }));
  return `<p>${esc(log.total)} statement-timeout cancellation(s) in the server log (${esc(log.coverage.method === "grep" ? "filtered read of the log files" : "newest log tails")}), newest days first:</p>${sqlTable(rows)}`;
}

function sqlTable(
  rows: SqlRow[],
  opts: { mono?: string[]; limit?: number; hide?: string[] } = {},
): string {
  if (!rows.length) return `<p class=empty>none found</p>`;
  const cols = Object.keys(rows[0]!).filter((c) => !opts.hide?.includes(c));
  const shown = opts.limit ? rows.slice(0, opts.limit) : rows;
  const mono = new Set(opts.mono ?? []);
  // Insert zero-width break opportunities after separators so a long dotted /
  // snake_case identifier (schema.table_name) wraps at natural points instead
  // of one character per line when its column is squeezed in the PDF.
  const breakableMono = (v: unknown) => esc(v).replace(/([._-])/g, "$1<wbr>");
  // Right-align columns whose every shown value is a number (or a number with a
  // size/percent/time unit) so magnitudes line up for scanning.
  const num = new Set(cols.filter((c) => !mono.has(c) && isNumericColumn(shown, c)));
  // Header names are snake_case; let them break after "_" instead of forcing
  // the column (and the page) wider than its values need.
  const th = cols
    .map((c) => `<th${num.has(c) ? " class=num" : ""}>${esc(c).replace(/_/g, "_<wbr>")}</th>`)
    .join("");
  const cell = (c: string, v: unknown): string => {
    if (mono.has(c)) {
      // Long text (query, definition) gets a wider minimum so it wraps into a
      // readable block instead of a narrow column of fragments.
      const wide = String(v ?? "").length > 60 ? " wide" : "";
      return `<td class="mono${wide}">${breakableMono(v)}</td>`;
    }
    return num.has(c) ? `<td class=num>${esc(v)}</td>` : `<td>${esc(v)}</td>`;
  };
  const body = shown.map((r) => `<tr>${cols.map((c) => cell(c, r[c])).join("")}</tr>`).join("");
  const more =
    opts.limit && rows.length > opts.limit
      ? `<p class=empty>+${rows.length - opts.limit} more rows</p>`
      : "";
  return `<table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>${more}`;
}

/** A cell value that reads as a quantity: 12, 1,024, 3.5%, 12 ms, 1.2 GB. */
const NUMERIC_CELL = /^-?\d[\d,]*(\.\d+)?\s?(%|ms|s|x|bytes|B|kB|KB|MB|GB|TB)?$/;

/** True when every non-empty value of `col` is numeric (and at least one is). */
function isNumericColumn(rows: SqlRow[], col: string): boolean {
  let seen = false;
  for (const r of rows) {
    const v = r[col];
    if (v == null || v === "" || v === "-") continue;
    if (typeof v === "boolean" || typeof v === "object") return false;
    if (typeof v !== "number" && !NUMERIC_CELL.test(String(v).trim())) return false;
    seen = true;
  }
  return seen;
}

/**
 * Put every table in a horizontal scroll box, so a table wider than the
 * viewport scrolls inside its own box instead of widening the whole page.
 */
const scrollTables = (html: string): string =>
  html.replace(/<table\b/g, "<div class=tw><table").replace(/<\/table>/g, "</table></div>");

/** A single inline-SVG horizontal bar (self-contained, print-safe). */
function barSvg(frac: number): string {
  const w = 150;
  const h = 11;
  const bw = Math.max(1, Math.round(Math.max(0, Math.min(1, frac)) * w));
  return `<svg class=bar width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><rect width="${w}" height="${h}" fill="var(--track)"/><rect width="${bw}" height="${h}" fill="var(--accent)"/></svg>`;
}

/**
 * Inline-SVG horizontal bar chart from SQL rows. `label` is truncated mono text,
 * bar width is value/max, and `display` is the formatted number at the end. No
 * external assets - one <svg> rect per row.
 */
function barChart(
  rows: SqlRow[],
  opts: {
    labelKey: string;
    valueKey: string;
    display: (r: SqlRow) => string;
    limit?: number;
    labelChars?: number;
  },
): string {
  const top = (opts.limit ? rows.slice(0, opts.limit) : rows).filter(
    (r) => Number(r[opts.valueKey]) > 0,
  );
  if (!top.length) return "";
  const max = Math.max(...top.map((r) => Number(r[opts.valueKey]) || 0), 1);
  const chars = opts.labelChars ?? 70;
  const body = top
    .map((r) => {
      const v = Number(r[opts.valueKey]) || 0;
      const label = String(r[opts.labelKey] ?? "").slice(0, chars);
      return `<tr><td class=mono>${esc(label)}</td><td class=barcell>${barSvg(v / max)}</td><td class=num>${esc(opts.display(r))}</td></tr>`;
    })
    .join("");
  return `<table class=chart><tbody>${body}</tbody></table>`;
}

/** barChart, but "" when the source errored (avoids a chart of stale/empty rows). */
function chartFor(rows: SqlRow[], errored: boolean, opts: Parameters<typeof barChart>[1]): string {
  return errored ? "" : barChart(rows, opts);
}

const LEVEL_ORDER: Record<string, number> = { ERROR: 0, WARN: 1, INFO: 2 };
function advisorTable(list: Advisor[]): string {
  if (!list.length) return `<p class=empty>no findings</p>`;
  const sorted = [...list].sort(
    (a, b) => (LEVEL_ORDER[a.level] ?? 9) - (LEVEL_ORDER[b.level] ?? 9),
  );
  const rows = sorted
    .map(
      (a) => `<tr>
      <td><span class="lvl ${esc(a.level)}">${esc(a.level)}</span></td>
      <td>${esc(a.title)}</td>
      <td>${cleanText(a.detail ?? a.description)}</td>
      <td>${a.remediation ? `<a href="${esc(a.remediation)}">docs</a>` : ""}</td>
    </tr>`,
    )
    .join("");
  return `<table class=adv><thead><tr><th>level</th><th>finding</th><th>detail</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
}

function pgSettingsTable(rows: SqlRow[]): string {
  if (!rows.length) return `<p class=empty>not collected</p>`;
  const body = rows
    .map(
      (r) =>
        `<tr><td class=mono>${esc(r.name)}</td><td class=mono>${esc(r.setting)}${r.unit ? ` ${esc(r.unit)}` : ""}</td></tr>`,
    )
    .join("");
  return `<table><thead><tr><th>parameter</th><th>value</th></tr></thead><tbody>${body}</tbody></table>`;
}

function rlsTable(rows: SqlRow[]): string {
  if (!rows.length) return `<p class=empty>no RLS policies</p>`;
  const sorted = [...rows].sort(
    (a, b) => Number(b.unwrapped_auth === true) - Number(a.unwrapped_auth === true),
  );
  const body = sorted
    .map(
      (r) => `<tr class="${r.unwrapped_auth === true ? "flag" : ""}">
      <td class=mono>${esc(r.table)}</td><td>${esc(r.policyname)}</td><td>${esc(r.permissive)}</td><td>${esc(r.cmd)}</td>
      <td>${r.unwrapped_auth === true ? '<span class="badge warn">per-row auth</span>' : '<span class="badge ok">ok</span>'}</td>
    </tr>`,
    )
    .join("");
  return `<table><thead><tr><th>table</th><th>policy</th><th>kind</th><th>cmd</th><th>auth eval</th></tr></thead><tbody>${body}</tbody></table>`;
}

function functionsSection(a: Analysis): string {
  if (!a.functions.length)
    return a.meta.managementApi === false
      ? '<p class="empty warn-text">not collected (no Management API - edge functions are a platform plane)</p>'
      : "<p class=empty>none deployed</p>";
  const list = sqlTable(a.functions as unknown as SqlRow[], { mono: ["slug"], hide: ["id"] });
  if (!a.functionStats.length) return list;
  const stats = a.functionStats.map((s) => ({
    slug: s.slug,
    requests: s.requests,
    success: s.success,
    "4xx": s.clientErr,
    "5xx": s.serverErr,
    avg_ms: s.avgExecMs,
    max_ms: s.maxExecMs,
  }));
  return `${list}<p class=note>Invocation stats (last day)</p>${sqlTable(stats as unknown as SqlRow[], { mono: ["slug"] })}`;
}

/**
 * Security-config plane (auth / network / SSL) as a plain key/value table. The
 * findings above carry the what/why/how; this section is the substantiating
 * evidence drill. Null in no-PAT mode (no Management API).
 */
function securityConfigSection(a: Analysis): string {
  const s = a.security;
  if (!s) return "<p class=empty>not collected (no Management API in this mode)</p>";
  const yn = (v: boolean | undefined, goodWhenTrue = true): string =>
    v === undefined
      ? "-"
      : `<span class="badge ${v === goodWhenTrue ? "ok" : "warn"}">${v ? "on" : "off"}</span>`;
  const rows: string[] = [];
  const nr = s.networkRestrictions;
  if (nr) {
    const cidrs = [...(nr.config?.dbAllowedCidrs ?? []), ...(nr.config?.dbAllowedCidrsV6 ?? [])];
    const restricted = cidrs.length > 0 && !cidrs.some((c) => c === "0.0.0.0/0" || c === "::/0");
    rows.push(
      `<tr><td>Network restrictions</td><td class=mono>${esc(cidrs.join(", ") || "(none)")}</td><td><span class="badge ${restricted ? "ok" : "warn"}">${restricted ? "restricted" : "open to any IP"}</span></td></tr>`,
    );
  }
  if (s.sslEnforcement)
    rows.push(
      `<tr><td>SSL enforcement</td><td class=mono>database</td><td>${yn(s.sslEnforcement.currentConfig.database)}</td></tr>`,
    );
  const auth = s.auth;
  if (auth) {
    const anyMfa =
      auth.mfa_totp_verify_enabled === true ||
      auth.mfa_phone_verify_enabled === true ||
      auth.mfa_web_authn_verify_enabled === true;
    const mfaKnown = [
      auth.mfa_totp_verify_enabled,
      auth.mfa_phone_verify_enabled,
      auth.mfa_web_authn_verify_enabled,
    ].some((v) => v !== undefined);
    if (auth.mailer_autoconfirm !== undefined)
      rows.push(
        `<tr><td>Email confirmation required</td><td class=mono>mailer_autoconfirm=${auth.mailer_autoconfirm}</td><td>${yn(!auth.mailer_autoconfirm)}</td></tr>`,
      );
    if (mfaKnown)
      rows.push(
        `<tr><td>MFA factor enabled</td><td class=mono>totp/phone/webauthn</td><td>${yn(anyMfa)}</td></tr>`,
      );
    if (auth.password_min_length !== undefined)
      rows.push(
        `<tr><td>Password min length</td><td class=mono>${auth.password_min_length}</td><td>${auth.password_min_length >= THRESHOLDS.passwordMinLength ? '<span class="badge ok">ok</span>' : '<span class="badge warn">weak</span>'}</td></tr>`,
      );
    if (auth.password_hibp_enabled !== undefined)
      rows.push(
        `<tr><td>Leaked-password (HIBP) check</td><td class=mono>password_hibp_enabled</td><td>${yn(auth.password_hibp_enabled)}</td></tr>`,
      );
    if (auth.external_anonymous_users_enabled !== undefined)
      rows.push(
        `<tr><td>Anonymous sign-ins</td><td class=mono>external_anonymous_users_enabled</td><td>${yn(auth.external_anonymous_users_enabled, false)}</td></tr>`,
      );
    if (auth.jwt_exp !== undefined)
      rows.push(
        `<tr><td>Access-token TTL</td><td class=mono>${Math.round(auth.jwt_exp / 60)} min</td><td>${auth.jwt_exp <= THRESHOLDS.jwtExpMaxSec ? '<span class="badge ok">ok</span>' : '<span class="badge warn">long</span>'}</td></tr>`,
      );
  }
  if (!rows.length) return "<p class=empty>no security-config fields returned</p>";
  return `<table class=kv>${rows.join("")}</table>`;
}

/**
 * Installed-extension inventory + pgvector index health. The findings carry the
 * fix; this is the substantiating evidence (which extensions, which columns).
 */
function extensionsSection(a: Analysis): string {
  const exts = a.sql.extensions;
  const vecs = a.sql.unindexedVectors;
  const vIdx = a.sql.vectorIndexes;
  if (!exts.length && !vecs.length && !vIdx.length) return "<p class=empty>none collected</p>";
  let html = "";
  if (exts.length) html += sqlTable(exts, { mono: ["name"] });
  if (vecs.length)
    html += `<p class=note>pgvector columns without an ANN index (ivfflat/hnsw) - only a cost where the column is queried by distance; a column with no declared dimensions cannot be indexed until it is given one</p>${sqlTable(vecs, { mono: ["table", "column"], hide: ["schema"] })}`;
  if (vIdx.length)
    html += `<p class=note>ANN (hnsw/ivfflat) indexes - storage economics; a full-precision index dominating the DB is a halfvec candidate</p>${sqlTable(vIdx, { mono: ["table", "index", "definition"], hide: ["schema", "index_bytes", "table_bytes"] })}`;
  return html;
}

const METRICS_GUIDE = "https://supabase.com/docs/guides/telemetry/metrics";

/**
 * Metrics are point-in-time (a single scrape), so a raw table of current values
 * has little standalone worth. What matters is (a) whether the endpoint is
 * actually scrapeable and (b) how to stand up real scraping for history. The
 * full corpus is still captured in analysis.json + the history store.
 */
function metricsStatus(a: Analysis): string {
  if (!a.metrics.available)
    return `<p class="empty warn-text">Metrics endpoint not reachable at collection (see notes). <a href="${METRICS_GUIDE}">How to enable and scrape it &#8599;</a></p>`;
  const n = a.metrics.samples.length;
  return `<p class=note>Endpoint reachable - ${n} metric samples captured this run (full point-in-time corpus in analysis.json). A single scrape is not a trend; stand up Prometheus/Grafana for history. <a href="${METRICS_GUIDE}">Supabase metrics guide &#8599;</a></p>`;
}

/**
 * API request volume rolled up over the collected window: per-service totals
 * plus the peak bucket. The raw per-interval series is too granular to read;
 * the rollup answers "how much traffic, and when did it peak".
 */
function apiVolumeSummary(a: Analysis): string {
  const rows = a.apiCounts;
  if (!rows.length) return "<p class=empty>none</p>";
  const services = [
    ["auth", "total_auth_requests"],
    ["realtime", "total_realtime_requests"],
    ["rest", "total_rest_requests"],
    ["storage", "total_storage_requests"],
  ] as const;
  const totals: Record<string, number> = {};
  let peak = { ts: "", total: -1 };
  for (const r of rows) {
    let bucket = 0;
    for (const [name, key] of services) {
      const v = Number((r as Record<string, unknown>)[key]) || 0;
      totals[name] = (totals[name] ?? 0) + v;
      bucket += v;
    }
    if (bucket > peak.total) peak = { ts: r.timestamp, total: bucket };
  }
  const grand = services.reduce((sum, [name]) => sum + (totals[name] ?? 0), 0);
  const cells = services
    .filter(([name]) => (totals[name] ?? 0) > 0)
    .map(
      ([name]) =>
        `<tr><td>${name}</td><td class=num>${(totals[name] ?? 0).toLocaleString()}</td></tr>`,
    )
    .join("");
  const peakLine =
    peak.total > 0
      ? `<p class=note>Peak bucket: ${esc(peak.ts)} - ${peak.total.toLocaleString()} requests.</p>`
      : "";
  return `<p class=note>${grand.toLocaleString()} total requests over the collected window (${rows.length} buckets).</p><table><thead><tr><th>service</th><th class=num>requests</th></tr></thead><tbody>${cells}</tbody></table>${peakLine}`;
}

const fmtVal = (v: number, unit: string): string =>
  unit === "bytes" ? bytes(v) : v < 10 ? v.toFixed(2) : String(Math.round(v));

/**
 * Inline SVG trend panel for one series - self-contained (no external assets),
 * Grafana-style: filled area under the line + last-point marker. viewBox
 * stretches to the panel width (preserveAspectRatio=none) so it fills the grid
 * cell; keep TEXT out of the SVG (it would distort) - labels live in the HTML
 * caption/footer.
 */
function sparkline(s: Analysis["trends"][number]): string {
  const w = 360;
  const h = 60;
  const pad = 6;
  const baseY = h - pad;
  const vals = s.points.map((p) => p.v);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min;
  const n = s.points.length;
  const last = s.points[n - 1]?.v ?? 0;
  const y = (v: number) => (span === 0 ? h / 2 : baseY - ((v - min) / span) * (h - 2 * pad));
  // A single sample has no line to draw - show a baseline + a dot so the panel
  // isn't an empty box; a flat series draws a flat mid-line.
  let shape: string;
  if (n <= 1) {
    const cx = (w / 2).toFixed(1);
    const cy = (h / 2).toFixed(1);
    shape = `<line x1="${pad}" y1="${h / 2}" x2="${w - pad}" y2="${h / 2}" stroke="var(--line)" stroke-width="1"/><circle cx="${cx}" cy="${cy}" r="3" fill="var(--link)"/>`;
  } else {
    const x = (i: number) => pad + (i / (n - 1)) * (w - 2 * pad);
    const pts = s.points.map((p, i) => `${x(i).toFixed(1)},${y(p.v).toFixed(1)}`);
    const line = `M${pts.join(" L")}`;
    const area = `M${x(0).toFixed(1)},${baseY} L${pts.join(" L")} L${x(n - 1).toFixed(1)},${baseY} Z`;
    const lastX = x(n - 1).toFixed(1);
    const lastY = y(last).toFixed(1);
    shape =
      `<path d="${area}" fill="var(--link)" fill-opacity="0.12" stroke="none"/>` +
      `<path d="${line}" fill="none" stroke="var(--link)" stroke-width="1.5"/>` +
      `<circle cx="${lastX}" cy="${lastY}" r="2.5" fill="var(--link)"/>`;
  }
  const range =
    span === 0
      ? `flat at ${esc(fmtVal(last, s.unit))}`
      : `${esc(fmtVal(min, s.unit))} - ${esc(fmtVal(max, s.unit))}`;
  // The actual data window, derived from the point timestamps (fetchTrends
  // auto-scopes to a young project's real span, so a 30d request can yield 7d
  // of data - label what's actually there, not the requested window).
  const spanSec = n >= 2 ? s.points[n - 1]!.t - s.points[0]!.t : 0;
  const windowLabel = spanSec > 0 ? `${fmtSpan(spanSec)} &middot; ` : "";
  return `<figure class=spark>
    <figcaption>${esc(s.title)} <b>${esc(fmtVal(last, s.unit))}</b></figcaption>
    <svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" preserveAspectRatio="none">${shape}</svg>
    <span class=note>${range} &middot; ${windowLabel}${n} pt${n === 1 ? "" : "s"}</span>
  </figure>`;
}

/** Human span for a trend window: 45m / 18h / 7d / 31d. */
function fmtSpan(sec: number): string {
  const days = sec / 86400;
  if (days >= 1) return `${Math.round(days)}d`;
  const hours = sec / 3600;
  if (hours >= 1) return `${Math.round(hours)}h`;
  return `${Math.max(1, Math.round(sec / 60))}m`;
}

/** Human label for where the trend series came from (report provenance). */
function trendSourceLabel(a: Analysis): string {
  switch (a.meta.trendSource) {
    case "prometheus":
      return "from Prometheus/Grafana";
    case "store":
      return "from the metrics history store (pg-analyser snapshot)";
    case "import":
      return "from imported series";
    default:
      return "";
  }
}

const TRENDS_NOTE =
  "infra over time - read for headroom vs cost (over-provisioned = downsize, near-ceiling = upsize). Single-point series show a marker until more snapshots accrue.";

function trendsSection(a: Analysis): string {
  if (!a.trends.length) {
    // Trends can be empty for two very different reasons: nothing was ever
    // configured (no --prometheus / no profile Grafana block - the common
    // first run), or a source WAS configured and collect.ts recorded why it
    // failed (expired session cookie, no Grafana entry for this project's
    // region, ...). The first case has nothing to say, so stay silent; the
    // second was previously silent too - a reader saw no Resource snapshot
    // section at all and no indication trends were ever attempted, with the
    // actual reason buried in the unrelated Collection notes table. Surface
    // it here instead, next to where the charts would have been.
    const failure = a.errors.find((e) => e.source === "trends");
    if (!failure) return "";
    return `<h2 id="trends">Resource snapshot</h2>${sdesc(TRENDS_NOTE)}
<p class=empty>${esc(failure.message)}</p>`;
  }
  const src = trendSourceLabel(a);
  const srcNote = src ? ` Source: ${src}.` : "";
  // EBS burst-balance is a CloudWatch-only metric (not on the Supabase metrics
  // endpoint or the history store), so those panels are absent unless a
  // CloudWatch-scraping Prometheus fed the trends. Say so when they're missing
  // from an infra source, else a missing panel reads the same as "healthy".
  const hasEbs = a.trends.some((t) => t.title.startsWith("EBS "));
  const ebsNote =
    !hasEbs && (a.meta.trendSource === "store" || a.meta.trendSource === "prometheus")
      ? `<p class=note>EBS burst-balance (IOPS / throughput) panels are shown only when a CloudWatch-scraping Prometheus feeds the trends - they are not exposed by the Supabase metrics endpoint or the history store, so their absence here is not a health signal.</p>`
      : "";
  return `<h2 id="trends">Resource snapshot</h2>${sdesc(TRENDS_NOTE + srcNote)}
<div class=sparks>${a.trends.map(sparkline).join("")}</div>${ebsNote}`;
}

function healthBadges(a: Analysis): string {
  // Service health comes from the Management API - absent in no-PAT mode, where
  // it's not collected rather than genuinely unknown.
  if (!a.health.length)
    return `<p class=empty>${a.meta.managementApi === false ? "service health not collected (no PAT)" : "unavailable"}</p>`;
  return a.health
    .map(
      (h) =>
        `<span class="badge ${h.healthy ? "ok" : "bad"}">${esc(h.name)}: ${esc(h.status)}</span>`,
    )
    .join(" ");
}

const SEV_CLASS: Record<Severity, string> = { high: "ERROR", med: "WARN", low: "INFO" };

/** "What's looking good" - confirmed-healthy observations, only when present. */
function positivesSection(positives: Positive[]): string {
  if (!positives.length) return "";
  const items = positives
    .map((p) => `<li><b>${esc(p.category)}:</b> ${esc(p.title)}</li>`)
    .join("");
  return `<h2 id="healthy">Healthy <span class=count>${positives.length}</span></h2>
<ul class="positives">${items}</ul>`;
}

/**
 * Contents-sidebar grouping, keyed by section anchor id. The single source for
 * which group a section belongs to: `drill()` only accepts a `SectionId`, so a
 * new evidence drill does not typecheck until it is classified here, and a
 * render test scans this file so a new id'd `<h2>` fails until it is too.
 * It is also the body order: renderGroups() emits groups in this order and
 * members in the order listed, so sidebar order equals page order.
 */
export const NAV_GROUPS = [
  { label: "Overview", ids: ["summary", "trends", "healthy", "findings", "evidence"] },
  {
    label: "Platform & config",
    ids: [
      "capabilities",
      "infra",
      "sizegap",
      "config",
      "configstate",
      "seccfg",
      "hba",
      "extensions",
      "collation",
    ],
  },
  { label: "Advisors", ids: ["adv-perf", "adv-sec"] },
  {
    label: "Queries",
    ids: ["outliers", "calls", "queryio", "timeoutrisk", "walbystatement", "jit", "traffic"],
  },
  { label: "Access control (RLS)", ids: ["rls", "rlsunindexed", "rlsdeps"] },
  {
    label: "Tables & indexes",
    ids: [
      "tables",
      "unused",
      "dupidx",
      "seqscan",
      "fkunindexed",
      "invalididx",
      "managednopk",
      "visibilitymap",
      "bloat",
      "bloatexact",
      "tableio",
    ],
  },
  {
    label: "Maintenance",
    ids: [
      "deadtuples",
      "nevervacuumed",
      "avdisabled",
      "hotupdates",
      "tablechurn",
      "txid",
      "multixact",
      "slru",
      "sequences",
      "xmin",
      "checkpointer",
      "iobackend",
      "walarchiving",
      "slots",
      "replicas",
      "corruptionlog",
    ],
  },
  {
    label: "Connections & locks",
    ids: [
      "roles",
      "connections",
      "sesstimeouts",
      "notifyq",
      "pooler",
      "longrunning",
      "locks",
      "lockwave",
      "lockcapacity",
      "blocking",
    ],
  },
  { label: "Platform services", ids: ["functions", "storage", "auth", "cron", "apivol"] },
  { label: "Collection", ids: ["metrics", "notes"] },
] as const satisfies readonly { label: string; ids: readonly string[] }[];

/** Any section anchor id the contents sidebar knows how to group. */
export type SectionId = (typeof NAV_GROUPS)[number]["ids"][number];

/** One-line section description, set as its own paragraph under the heading. */
const sdesc = (html: string): string => (html ? `<p class=sdesc>${html}</p>` : "");

/**
 * Report body: each NAV_GROUPS group that has at least one rendered section,
 * as a group heading followed by its sections in map order. This is the only
 * place body order is decided, so it cannot drift from the sidebar. The group
 * heading has no id, so navEntries() never lists it as a section. Groups are
 * `<h1>` and sections `<h2>` so Chromium's heading-derived PDF outline nests
 * section bookmarks under their group (styled to look like the old h2).
 */
export function renderGroups(bySection: Record<SectionId, string>): string {
  return NAV_GROUPS.map((g) => {
    const parts = g.ids.map((id) => bySection[id].trim()).filter(Boolean);
    return parts.length ? `<h1 class=ghead>${esc(g.label)}</h1>\n${parts.join("\n")}` : "";
  })
    .filter(Boolean)
    .join("\n");
}

/**
 * Collapsible evidence section (open by default so PDF shows everything). The
 * title is a real (inline-styled) `<h2>` so it gets a PDF outline entry.
 */
function baseDrill(id: SectionId, title: string, note: string, body: string): string {
  return `<details open id="${id}"><summary><h2 class=h2>${esc(title)}</h2></summary>${sdesc(esc(note))}${body}</details>`;
}

/** One sidebar entry: an anchor id, its (already-escaped) label, optional count. */
export interface NavEntry {
  id: string;
  label: string;
  count: string | null;
}

/**
 * Derive the contents sidebar from the rendered section HTML itself, so it can
 * never drift from what the report shows: every id'd `<h2>`, every evidence
 * drill (`baseDrill` -> `<details open id>`), and the embedded narrative. Hidden
 * or data-gated sections render as "" and therefore never get an entry. Labels
 * keep the heading text and its count badge; the grey note spans are dropped.
 * All captured text is already HTML-escaped by the section builders.
 */
export function navEntries(sectionsHtml: string): NavEntry[] {
  const re =
    /<h2 id="([^"]+)">([\s\S]*?)<\/h2>|<details open id="([^"]+)"><summary><h2 class=h2>([^<]*)<\/h2>|<div class=narrative id="([^"]+)">/g;
  const out: NavEntry[] = [];
  for (const m of sectionsHtml.matchAll(re)) {
    if (m[1] != null) {
      const inner = m[2] ?? "";
      const label = (inner.split("<span")[0] ?? "").replace(/<[^>]*>/g, "").trim();
      const count = inner.match(/<span class=count>([^<]*)<\/span>/)?.[1] ?? null;
      out.push({ id: m[1], label, count });
    } else if (m[3] != null) {
      out.push({ id: m[3], label: m[4] ?? m[3], count: null });
    } else if (m[5] != null) {
      out.push({ id: m[5], label: "Executive summary", count: null });
    }
  }
  return out;
}

/** One sidebar group: heading label plus its entries in document order. */
export interface NavGroup {
  label: string;
  entries: NavEntry[];
}

/**
 * Bucket sidebar entries into NAV_GROUPS (map order; document order within a
 * group). Empty groups are dropped. An id missing from the map goes to a
 * trailing "Other" group rather than silently disappearing.
 */
export function navGroups(entries: NavEntry[]): NavGroup[] {
  const groupOf = new Map<string, number>();
  NAV_GROUPS.forEach((g, i) => {
    for (const id of g.ids) groupOf.set(id, i);
  });
  const buckets: NavEntry[][] = NAV_GROUPS.map(() => []);
  const other: NavEntry[] = [];
  for (const e of entries) {
    const i = groupOf.get(e.id);
    (i == null ? other : (buckets[i] ?? other)).push(e);
  }
  const out: NavGroup[] = NAV_GROUPS.map((g, i) => ({
    label: g.label,
    entries: buckets[i] ?? [],
  })).filter((g) => g.entries.length);
  if (other.length) out.push({ label: "Other", entries: other });
  return out;
}

/**
 * Sidebar markup. Plain anchor links (works with JS off); `<details open>` so
 * narrow screens can fold it - the inline script closes it there and marks the
 * current section via IntersectionObserver. Each group is its own
 * `<details open>` so a heading click collapses it without JS. No `<` directly
 * before a letter in the script, so naive tag scanners don't misread it.
 */
function navSidebar(entries: NavEntry[]): string {
  if (!entries.length) return "";
  const groups = navGroups(entries)
    .map(
      (g) =>
        `<details open class=g><summary>${esc(g.label)}</summary><ol>${navItems(g)}</ol></details>`,
    )
    .join("");
  return `<nav class=rnav aria-label="Report sections"><details open><summary>Contents</summary><div class=gs>${groups}</div></details></nav>`;
}

/** One group's entries as `<li>` anchor links (shared by sidebar and print contents). */
function navItems(g: NavGroup): string {
  return g.entries
    .map(
      (e) =>
        `<li><a href="#${e.id}"><span>${e.label}</span>${e.count != null ? `<span class=n>${e.count}</span>` : ""}</a></li>`,
    )
    .join("");
}

/**
 * Print contents entry: title, muted finding count, dot leader, then an empty
 * page slot (`span.pg`). The slot is filled by fillContentsPages() after a
 * first PDF render has located each anchor (report/pdf two-pass); the count
 * never sits in the page position.
 */
function printItems(g: NavGroup): string {
  return g.entries
    .map(
      (e) =>
        `<li><a href="#${e.id}"><span class=t>${e.label}</span>${e.count != null ? `<span class=c>(${e.count})</span>` : ""}<span class=d></span><span class=pg></span></a></li>`,
    )
    .join("");
}

/**
 * Print-only contents pages: the sidebar's groups and entries (same
 * navGroups() data, so the two cannot disagree) as static anchor links, which
 * Chromium keeps as internal link annotations in the PDF. Chromium has no CSS
 * target-counter(), so page numbers are injected by report/pdf.
 */
function printContents(entries: NavEntry[]): string {
  if (!entries.length) return "";
  const groups = navGroups(entries)
    .map((g) => `<div class=g><div class=gl>${esc(g.label)}</div><ol>${printItems(g)}</ol></div>`)
    .join("");
  return `<nav class=ptoc aria-label="Contents"><div class=ph>Contents</div><div class=gs>${groups}</div></nav>`;
}

const NAV_SCRIPT = `<script>(()=>{
const nav=document.querySelector("nav.rnav");if(!nav)return;
const wide=matchMedia("(min-width:1100px)");
const det=nav.querySelector("details");if(det && !wide.matches)det.open=false;
if(!("IntersectionObserver" in window))return;
const items=[];
for(const l of nav.querySelectorAll("a[href^='#']")){const el=document.getElementById(l.getAttribute("href").slice(1));if(el)items.push({l,h:el.tagName==="DETAILS"?(el.querySelector("summary")||el):el});}
let cur=null;
const pick=()=>{const y=innerHeight*0.25;let best=null;for(const it of items){if(it.h.getBoundingClientRect().top <= y)best=it;else break;}
if(innerHeight+scrollY >= document.documentElement.scrollHeight-2 && items.length)best=items[items.length-1];
if(best===cur)return;if(cur){cur.l.classList.remove("on");cur.l.removeAttribute("aria-current");}cur=best;if(!cur)return;
cur.l.classList.add("on");cur.l.setAttribute("aria-current","location");
if(wide.matches && cur.l.offsetParent){const r=cur.l.getBoundingClientRect(),n=nav.getBoundingClientRect();if(r.top < n.top || r.bottom > n.bottom)nav.scrollTop+=r.top-n.top-n.height/3;}};
const io=new IntersectionObserver(pick,{rootMargin:"0px 0px -75% 0px"});for(const it of items)io.observe(it.h);pick();
})();</script>`;

// --- Audit front-page + deep-dive (TL;DR -> per-finding -> evidence) ---

const SEV_WORD: Record<Severity, string> = { high: "HIGH", med: "MED", low: "LOW" };
/** Stable id linking a TL;DR priority to its deep-dive block. */
const fid = (i: number) => `f${i + 1}`;

function computeVerdict(findings: Finding[], degraded: boolean): { cls: string; text: string } {
  const c = { high: 0, med: 0, low: 0 };
  for (const f of findings) c[f.severity]++;
  if (!findings.length)
    return degraded
      ? { cls: "warn", text: "No issues found, but some checks could not run" }
      : { cls: "ok", text: "Healthy - no issues found" };
  // Findings from the planes that DID run are real, but a degraded run is not a
  // complete audit - say so in the verdict, not only in the banner.
  const caveat = degraded ? " - some checks could not run" : "";
  if (c.high)
    return {
      cls: "bad",
      text: `${c.high} issue${c.high === 1 ? " needs" : "s need"} attention now${caveat}`,
    };
  return {
    cls: "warn",
    text: `${findings.length} issue${findings.length === 1 ? "" : "s"} worth reviewing${caveat}`,
  };
}

/** Join titles into a readable clause: "a, b and c". */
function humanList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * Executive summary section - always present. When the LLM narrative exists it
 * IS the summary (richer prose); otherwise a deterministic, hedged synthesis
 * built from the verdict + counts + top areas (conversational, conditional
 * outcomes - never "will", never imperatives).
 */
function execSummarySection(
  findings: Finding[],
  positives: Positive[],
  degraded: boolean,
  narrativeHtml: string,
): string {
  // The LLM narrative carries its own "## Executive summary" + section headings
  // and the #summary anchor, so render it as-is. Only the deterministic fallback
  // needs the wrapping h2.
  if (narrativeHtml) return narrativeHtml;
  const head = `<h2 id="summary">Executive summary</h2>`;
  const c = { high: 0, med: 0, low: 0 };
  for (const f of findings) c[f.severity]++;
  const total = findings.length;
  // Finding titles are Capitalised (they head their own cards); spliced
  // mid-sentence they'd read "...starting with Overlapping...". Lowercase the
  // first letter for prose flow, unless the title opens with an acronym (RLS,
  // CPU, WAL, DB...) or a non-letter (a number, a backticked identifier).
  const decap = (s: string) => {
    const first = s.match(/^(\S+)/)?.[1] ?? "";
    if (/^[A-Z]{2,}/.test(first) || /^[^A-Za-z]/.test(first)) return s;
    return s.charAt(0).toLowerCase() + s.slice(1);
  };
  const named = (titles: string[]) => esc(humanList(titles.map(decap)));
  // The opening's count and the items it names MUST agree - the high-severity
  // count and a separate "top 3 areas" list previously contradicted each other
  // ("1 item stands out ... the areas are A, B and C"). Name the urgent item(s)
  // in the opening, then frame the remainder as an explicitly-counted bucket.
  let opening: string;
  if (!total) {
    opening = degraded
      ? "Some checks could not run, so this is a partial view - but nothing was flagged in what was collected."
      : "Overall the database is in good shape, with no issues surfaced across performance, security, and capacity checks.";
  } else if (c.high) {
    const highTitles = findings
      .filter((f) => f.severity === "high")
      .slice(0, 3)
      .map((f) => f.title);
    const others = total - c.high;
    const rest =
      others > 0
        ? ` A further ${others} lower-severity ${others === 1 ? "item is" : "items are"} worth reviewing when convenient.`
        : "";
    opening = `The database is largely healthy, though ${c.high} item${c.high === 1 ? "" : "s"} ${c.high === 1 ? "stands" : "stand"} out as worth attention sooner rather than later: ${named(highTitles)}.${rest}`;
  } else {
    const top = findings.slice(0, 3).map((f) => f.title);
    opening = `Overall the database is in good shape, with ${total} area${total === 1 ? "" : "s"} worth a closer look${top.length ? ` - starting with ${named(top)}` : ""}.`;
  }
  const healthy = positives.length
    ? ` ${positives.length} check${positives.length === 1 ? "" : "s"} came back healthy.`
    : "";
  const upside = total
    ? " Addressing them could ease load on the busiest paths and improve response times, and in many cases without scaling up the database."
    : "";
  return `${head}
<p class=execsum>${opening}${healthy}${upside}</p>`;
}

function severityBar(findings: Finding[]): string {
  if (!findings.length) return "";
  const c = { high: 0, med: 0, low: 0 };
  for (const f of findings) c[f.severity]++;
  const seg = (n: number, cls: string, lbl: string) =>
    n ? `<span class="segbar ${cls}" style="flex:${n}">${n} ${lbl}</span>` : "";
  return `<div class="sevbar">${seg(c.high, "ERROR", "high")}${seg(c.med, "WARN", "med")}${seg(c.low, "INFO", "low")}</div>`;
}

/** Numbered top-priority list; each entry jumps to its deep-dive block. */
function topPriorities(findings: Finding[]): string {
  if (!findings.length) return "";
  const li = findings
    .slice(0, 6)
    .map(
      (f, i) =>
        `<li><a href="#${fid(i)}"><span class="lvl ${SEV_CLASS[f.severity]}">${SEV_WORD[f.severity]}</span> ${esc(f.title)}</a></li>`,
    )
    .join("");
  return `<ol class=priorities>${li}</ol>`;
}

/** Per-finding deep-dive: what it is, how to fix (remediation + doc), evidence link. */
function auditFindings(findings: Finding[], degraded: boolean): string {
  if (!findings.length)
    return degraded
      ? `<p class="banner">No findings - but diagnostics were incomplete (see the status banner). Absence of findings is not proof the project is clean.</p>`
      : `<p class="banner ok">No issues detected across performance, security, and capacity checks.</p>`;
  return findings
    .map((f, i) => {
      const links = [
        f.docUrl ? `<a href="${esc(f.docUrl)}">Reference &#8599;</a>` : "",
        ...(f.refs ?? []).map((r) => `<a href="${esc(r.url)}">${esc(r.label)} &#8599;</a>`),
        f.changelogUrl ? `<a href="${esc(f.changelogUrl)}">Changelog &#8599;</a>` : "",
        f.anchor ? `<a href="${esc(f.anchor)}">Evidence &#8595;</a>` : "",
      ]
        .filter(Boolean)
        .join(" &middot; ");
      // Terse tooling register (ruff / splinter / clippy), not the chatbot
      // "What's happening / Why it matters" question-scaffold. The observation
      // and its consequence read as one lede paragraph; only the two imperative
      // labels (Fix / Verify) survive - standard audit vocabulary, no per-item
      // "why it matters" mini-essay.
      // Inline formatter: `backtick` spans -> <code>, and auto-monospace the
      // API/endpoint/JSON/CLI tokens that otherwise read as noise in prose.
      const inl = (t: string): string =>
        t
          .split(/`([^`]+)`/)
          .map((s, i) => {
            if (i % 2 === 1) return `<code>${esc(s)}</code>`;
            return esc(s)
              .replace(/((?:GET|POST|PUT|PATCH|DELETE) \/v1\/[^\s,;]+)/g, "<code>$1</code>")
              .replace(/(supabase [a-z-]+(?: [a-z-]+)*(?: --[^\s]+)*)/g, "<code>$1</code>");
          })
          .join("");
      // Label-rail layout: every leg is a two-column grid row - an uppercase
      // micro-label in a fixed left gutter, and the content in a column that
      // fills the FULL remaining card width (a constrained measure wasted ~40%
      // of the width; the rail gives the eye a scanning anchor instead). An
      // empty label cell keeps the unlabelled observation aligned to the same
      // content column as the labelled legs.
      const leg = (label: string, contentHtml: string) =>
        contentHtml
          ? `<div class=fleg><div class=flabel>${label}</div><div class=ftext>${contentHtml}</div></div>`
          : "";
      const legText = (label: string, text?: string) => (text ? leg(label, inl(text)) : "");
      // Explicit audit pyramid per card: the title is the headline (what);
      // f.evidence is the observed specifics under it (unlabelled lede); then a
      // labelled Why it matters / Fix / Verify.
      const whatLeg = f.evidence ? leg("", inl(f.evidence)) : "";
      const whyLeg = legText("Why it matters", f.whyItMatters);
      // Split trailing "UI:/API:/CLI:" instruction segments off the action prose
      // into a compact labelled list so the fix isn't a wall of text with
      // endpoints buried in it. No markers -> render as a single Fix paragraph.
      const remediation =
        f.remediation ?? "See the linked evidence and the Supabase advisor detail.";
      const mk = remediation.match(/\s(?:UI|API|CLI):\s/);
      let fixContent: string;
      if (mk) {
        const action = remediation.slice(0, mk.index).trim();
        const segs = [
          ...remediation
            .slice(mk.index)
            .matchAll(/(UI|API|CLI):\s([\s\S]*?)(?=\s(?:UI|API|CLI):\s|$)/g),
        ];
        const items = segs
          .map((s) => {
            const label = s[1] as string;
            const val = (s[2] as string).trim().replace(/\.$/, "");
            const mono = label === "API" || label === "CLI";
            return `<li><span class=fstep>${label}</span> ${mono ? `<code>${esc(val)}</code>` : inl(val)}</li>`;
          })
          .join("");
        fixContent = `${inl(action)}<ul class=fsteps>${items}</ul>`;
      } else {
        fixContent = inl(remediation);
      }
      // SQL + the "Open in the Advisor" link belong to the fix - group them in
      // the Fix content column so they align under the FIX label, not orphaned
      // at the card's left edge.
      const sqlBlock = f.sql ? `<pre class=fsql><code>${esc(f.sql)}</code></pre>` : "";
      const dashLink = f.dashUrl
        ? `<p class=fadv><a href="${esc(f.dashUrl)}">Open in the ${esc(f.category)} Advisor &#8599;</a></p>`
        : "";
      const fixLeg = leg("Fix", fixContent + sqlBlock + dashLink);
      const body = whatLeg + whyLeg + fixLeg + legText("Verify", f.howToVerify);
      return `<div class="finding ${SEV_CLASS[f.severity]}" id="${fid(i)}">
  <div class=fhead><div class=fhtag><span class="lvl ${SEV_CLASS[f.severity]}">${SEV_WORD[f.severity]}</span><span class=fcat>${esc(f.category)}</span></div><h3>${esc(f.title)}</h3></div>
  <div class=fbody>${body}</div>
  ${links ? `<p class=flinks>${links}</p>` : ""}
</div>`;
    })
    .join("");
}

/** Latest disk-used% from the trend (the only disk-fill signal in no-PAT mode,
 * where the Management provisioning plane - size/IOPS - is absent). */
function diskUsedPctTrend(a: Analysis): number | null {
  const v = a.trends.find((t) => t.title === "Disk used (%)")?.points.at(-1)?.v;
  return v == null ? null : Math.round(v);
}

/** Compact vitals for the front page (full detail stays in Infrastructure). */
function vitalsMini(a: Analysis): string {
  const d = a.disk;
  const diskPct = diskUsedPctTrend(a);
  const rows: [string, string][] = [
    ["Postgres", esc(a.meta.pgVersion ?? "-")],
    ["DB size", esc(a.sql.dbSize ?? "-")],
    [
      "Cache hit",
      a.sql.cacheHitPct == null
        ? "-"
        : `${a.sql.cacheHitPct}%${(() => {
            const w = statsWindowDays(a);
            return w != null && w < THRESHOLDS.minStatsWindowDays ? " (low confidence)" : "";
          })()}`,
    ],
    [
      "Disk used",
      d?.usedBytes != null
        ? `${bytes(d.usedBytes)} / ${bytes((d.usedBytes ?? 0) + (d.availBytes ?? 0))}`
        : diskPct != null
          ? `${diskPct}% of /data`
          : "-",
    ],
  ];
  return `<table class=vitals><tbody>${rows
    .map(([k, v]) => `<tr><td>${k}</td><td class=mono>${v}</td></tr>`)
    .join("")}</tbody></table>`;
}

/**
 * The DB-unreachable signal, keyed off the trivial dbSize probe (one fancy
 * query failing does not mean the whole SQL plane is down). Returns the probe's
 * error message, or null when it succeeded. Shared by the report banner and the
 * sweep's status line + index row, so a network-restricted DB (every SQL plane
 * refused) cannot read as "ok" just because Grafana trends still yield findings.
 */
export function sqlUnreachable(a: Analysis): string | null {
  return a.errors.find((e) => e.source === "sql:dbSize")?.message ?? null;
}

export interface IndexRow {
  name: string;
  ref: string;
  status: string;
  high: number;
  med: number;
  low: number;
  dir: string;
  error?: string;
  txidRemaining?: number;
  txidEtaDays?: number;
}

/** Org-level index page linking every project report. */
export function renderIndex(
  rows: IndexRow[],
  collectedAt: string,
  brand: Brand = DEFAULT_BRAND,
): string {
  // Worst-first so a fleet index is scannable at scale: collection errors, then
  // by high / med / low finding count, then name. A stable presentation sort -
  // it never touches the underlying data.
  const sorted = [...rows].sort((a, b) => {
    const err = (a.error != null ? 1 : 0) - (b.error != null ? 1 : 0);
    if (err) return -err;
    return b.high - a.high || b.med - a.med || b.low - a.low || a.name.localeCompare(b.name);
  });
  const body = sorted
    .map((r) => {
      const healthy = r.status === "ACTIVE_HEALTHY";
      // No-PAT rows have no platform status; a red "unknown" badge reads as
      // "unhealthy", so show a neutral dash instead.
      const statusCell = known(r.status)
        ? `<span class="badge ${healthy ? "ok" : "bad"}">${esc(r.status)}</span>`
        : '<span style="color:var(--mut)">-</span>';
      const sev =
        r.error != null
          ? '<span class="lvl ERROR">ERROR</span>'
          : r.high > 0
            ? '<span class="lvl ERROR">high</span>'
            : r.med > 0
              ? '<span class="lvl WARN">med</span>'
              : '<span class="lvl INFO">low</span>';
      const headroom = (() => {
        if (r.txidRemaining === undefined) return "-";
        if (r.txidRemaining <= 3_000_000) return `${r.txidRemaining.toLocaleString()} (critical)`;
        if (r.txidEtaDays !== undefined && r.txidEtaDays > 0) return `${r.txidEtaDays} days`;
        return r.txidRemaining.toLocaleString();
      })();
      return `<tr>
      <td><a href="${esc(r.dir)}/report.html">${esc(r.name)}</a></td>
      <td class=mono>${esc(r.ref)}</td>
      <td>${statusCell}</td>
      <td>${r.error ? esc(r.error) : `${r.high} / ${r.med} / ${r.low}`}</td>
      <td>${sev}</td>
      <td class=mono>${headroom}</td>
    </tr>`;
    })
    .join("");
  return `<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">${faviconTag(brand)}<title>pg-analyser - org report</title>
<style>
  ${themeVars(brand)}
  body{font:14px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;color:var(--fg);background:var(--bg);margin:0 auto;padding:24px;max-width:1000px}
  h1{font-size:20px;margin:0 0 4px}.meta{color:var(--mut);font-size:12px;margin-bottom:16px}
  ${BRAND_CSS}
  table{border-collapse:collapse;width:100%;font-size:13px}
  th,td{text-align:left;padding:5px 9px;border:1px solid var(--line)}
  th{background:var(--panel)}tbody tr:nth-child(even){background:var(--stripe)}
  td.mono{font-family:ui-monospace,Menlo,monospace;font-size:11.5px}
  .badge{font-size:11px;padding:1px 6px;border-radius:3px}.badge.ok{background:var(--okbg)}.badge.bad{background:var(--errbg)}
  .lvl{font-weight:700;font-size:11px;padding:1px 5px;border-radius:2px;color:#1a1a1a}
  .lvl.WARN{background:#ffe08a}.lvl.ERROR{background:#f7b0b0}.lvl.INFO{background:#a9c7ff}
  a{color:var(--link)}
</style></head><body>
${brandHead(brand, "Supabase performance - org report")}
<div class=meta>${rows.length} projects &middot; collected ${esc(collectedAt)} &middot; findings shown as high / med / low</div>
<table><thead><tr><th>project</th><th>ref</th><th>status</th><th>findings</th><th>top sev</th><th>txid headroom</th></tr></thead><tbody>${body}</tbody></table>
</body></html>`;
}

export interface OrgRow {
  name: string;
  dir: string;
  projects: number;
  high: number;
  med: number;
  low: number;
  errors: number;
}

/** Top-level org overview for `--all`: one row per org, linking its own index. */
export function renderOrgIndex(
  rows: OrgRow[],
  collectedAt: string,
  brand: Brand = DEFAULT_BRAND,
): string {
  const totalProjects = rows.reduce((s, r) => s + r.projects, 0);
  const body = rows
    .map((r) => {
      const sev =
        r.high > 0
          ? '<span class="lvl ERROR">high</span>'
          : r.med > 0
            ? '<span class="lvl WARN">med</span>'
            : '<span class="lvl INFO">low</span>';
      return `<tr>
      <td><a href="${esc(r.dir)}/index.html">${esc(r.name)}</a></td>
      <td>${r.projects}</td>
      <td>${r.high} / ${r.med} / ${r.low}</td>
      <td>${r.errors ? `<span class="lvl ERROR">${r.errors}</span>` : "0"}</td>
      <td>${sev}</td>
    </tr>`;
    })
    .join("");
  return `<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">${faviconTag(brand)}<title>pg-analyser - all organizations</title>
<style>
  ${themeVars(brand)}
  body{font:14px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;color:var(--fg);background:var(--bg);margin:0 auto;padding:24px;max-width:1000px}
  h1{font-size:20px;margin:0 0 4px}.meta{color:var(--mut);font-size:12px;margin-bottom:16px}
  ${BRAND_CSS}
  table{border-collapse:collapse;width:100%;font-size:13px}
  th,td{text-align:left;padding:5px 9px;border:1px solid var(--line)}
  th{background:var(--panel)}tbody tr:nth-child(even){background:var(--stripe)}
  .lvl{font-weight:700;font-size:11px;padding:1px 5px;border-radius:2px;color:#1a1a1a}
  .lvl.WARN{background:#ffe08a}.lvl.ERROR{background:#f7b0b0}.lvl.INFO{background:#a9c7ff}
  a{color:var(--link)}
</style></head><body>
${brandHead(brand, "Supabase performance - all organizations")}
<div class=meta>${rows.length} organization${rows.length === 1 ? "" : "s"} &middot; ${totalProjects} project${totalProjects === 1 ? "" : "s"} &middot; collected ${esc(collectedAt)} &middot; findings shown as high / med / low</div>
<table><thead><tr><th>organization</th><th>projects</th><th>findings</th><th>errors</th><th>top sev</th></tr></thead><tbody>${body}</tbody></table>
</body></html>`;
}

export function render(
  a: Analysis,
  opts: { narrative?: boolean; brand?: Brand; overlay?: Overlay } = {},
): string {
  const brand = opts.brand ?? DEFAULT_BRAND;
  const overlay = opts.overlay ?? EMPTY_OVERLAY;
  // Local drill: honour the reviewer overlay (hide sections, append notes)
  // at one choke-point for every evidence drill below.
  const drill = (id: SectionId, title: string, note: string, body: string): string => {
    // A hidden section is dropped entirely - any note keyed to it goes with it.
    if (overlay.hide.has(id)) return "";
    const overlayNote = overlay.notes[id];
    const withNote = overlayNote
      ? `${body}<div class="overlay-note">${mdToHtml(overlayNote)}</div>`
      : body;
    return baseDrill(id, title, note, withNote);
  };
  const m = a.meta;
  const disk = a.disk;
  const narrativeHtml =
    opts.narrative && a.narrative
      ? `<div class=narrative id="summary">${mdToHtml(a.narrative)}</div>`
      : "";
  const errored = new Set(a.errors.map((e) => e.source));
  // Point-in-time snapshot sections carry no signal at rest, so gate them on
  // whether there is anything worth reading (empty = omit). Errored collection
  // still shows (so "not collected" is visible). Threshold-gated sections only
  // appear when they approach the threshold worth acting on.
  const show = {
    // Always shown when collected: the per-role breakdown is the answer to
    // "where are my connections going" (authenticator = PostgREST,
    // supabase_storage_admin = Storage, ...), which is load-bearing even when
    // no role is near its limit. Gated only on absent data / collection error.
    roles: errored.has("sql:roleStats") || a.sql.roleStats.length > 0,
    txid:
      errored.has("sql:txidWraparound") ||
      a.sql.txidWraparound.some(
        (r) =>
          Number(r.xid_age) >= THRESHOLDS.freezeBlockedAge ||
          (Number(r.pct_wraparound) || 0) >= THRESHOLDS.txidWarnPct,
      ) ||
      a.sql.databaseFreezeAge.some((r) => Number(r.xid_age) >= THRESHOLDS.freezeBlockedAge),
    slots: a.sql.replicationSlots.length > 0,
    replicas:
      (a.replicas ?? []).length > 0 ||
      a.sql.replicationStandbys.some((r) => r.state != null && r.state !== "backup"),
    xmin:
      a.sql.replicationSlots.some(
        (r) => Number(r.xmin_age) > 0 || Number(r.catalog_xmin_age) > 0,
      ) ||
      a.sql.preparedXacts.length > 0 ||
      a.sql.xminHolders.some((r) => Number(r.xmin_age) > 0 || Number(r.xid_age) > 0) ||
      a.sql.replicationXmin.some((r) => Number(r.xmin_age) > 0) ||
      a.sql.antiWraparoundVacuums.length > 0,
    walarchiving: a.sql.walArchiving.length > 0,
    longrunning: a.sql.longRunning.length > 0,
    locks: a.sql.locks.length > 0,
    lockwave: (a.sql.lockWave?.buckets.length ?? 0) > 0,
    blocking: a.sql.blocking.length > 0,
    apivol: errored.has("apiCounts") || a.apiCounts.length > 0,
  };
  const findings = deriveFindings(a);
  const positives = derivePositives(a);

  // "not collected" (source errored) vs "none found" (collected, empty).
  // Key off the trivial dbSize probe: if that fails, the DB is unreachable;
  // a single fancy query failing does not mean the whole DB plane is down.
  const dbUnreachable = sqlUnreachable(a) != null;
  const sec = (rows: SqlRow[], source: string, opts?: Parameters<typeof sqlTable>[1]) =>
    errored.has(source)
      ? `<p class="empty warn-text">not collected - see notes</p>`
      : sqlTable(rows, opts);

  // In no-PAT mode the project's status is simply unknown (no Management API),
  // which is NOT a degradation - full SQL diagnostics were still collected. Only
  // treat an unreachable DB as degraded there.
  const noPat = m.managementApi === false;
  const degraded = (!noPat && m.status !== "ACTIVE_HEALTHY") || dbUnreachable;
  // The top banner is reserved for genuine ALERTS (unreachable DB, or a PAT
  // project in a non-healthy state). The no-PAT "these planes weren't collected"
  // caveat is informational methodology, not an alert - a report shouldn't open
  // with a disclaimer - so it moves to a compact header chip + a footer note.
  const banner = degraded
    ? `<p class="banner bad">${
        dbUnreachable
          ? "The database was unreachable - SQL diagnostics are missing."
          : `Project status <b>${esc(m.status)}</b>. Runtime diagnostics (queries, metrics, health) are unavailable; only static config was collected.`
      } Empty sections below mean "not collected", not "clean".</p>`
    : "";
  // A --db-url role that is not a superuser (an Admin Studio temporary
  // read-only role, work-pg-analyser#16) records an sqlPrivileges note.
  const dbSql = a.errors.some((e) => e.source === "sqlPrivileges")
    ? "SQL over --db-url (not a superuser: pg_hba and server-log reads skipped)"
    : "superuser SQL (--db-url)";
  const noPatFooter = noPat
    ? `<p class=meta>No-PAT mode: diagnostics via ${dbSql}${a.trends.length ? " + Grafana trends" : ""}; advisors via the self-hosted splinter lints. Management-API planes (compute/disk provisioning, backups, pooler config, point-in-time metrics, edge/API analytics) were not collected - absent sections mean "not available in this mode", not "clean".</p>`
    : "";

  const diskLine = disk
    ? `${disk.sizeGb} GB ${esc(disk.type)} / ${disk.iops ?? "-"} IOPS / ${disk.throughputMibps ?? "-"} MiB/s`
    : "-";
  const autoscale = disk?.autoscale;
  const autoscaleLine =
    autoscale && (autoscale.maxSizeGb != null || autoscale.growthPercent != null)
      ? `grow-only: +${autoscale.growthPercent ?? "?"}% steps${autoscale.minIncrementGb != null ? ` (min ${autoscale.minIncrementGb} GB)` : ""} up to ${autoscale.maxSizeGb ?? "?"} GB - never shrinks`
      : "";
  const modifiableLine =
    disk?.modifiable === false
      ? "disk modifications not available on this org's plan (needs a compute upgrade)"
      : disk?.modifiable === true
        ? "disk modifications available on this plan"
        : "";
  const walDirRow = a.sql.walDirSize[0]?.wal_size
    ? `<tr><td>WAL directory</td><td class=mono>${esc(String(a.sql.walDirSize[0]?.wal_size))}</td><td class=note>pg_wal on the data volume (${esc(String(a.sql.walDirSize[0]?.wal_segments ?? "?"))} segments)</td></tr>`
    : "";
  const cksumFail = Number(a.sql.checksumFailures[0]?.checksum_failures ?? 0);
  // Gate on data_checksums: a 0 failure count is vacuous when the feature is
  // off (the detector never runs), so do not render it as "clean".
  const checksumsOff = a.sql.pgSettings.some(
    (r) => String(r.name) === "data_checksums" && String(r.setting) === "off",
  );
  const cksumRow = !a.sql.checksumFailures.length
    ? ""
    : checksumsOff
      ? `<tr><td>Page checksums</td><td class=mono>off</td><td><span class="badge warn">not enabled - corruption detection unavailable</span></td></tr>`
      : `<tr><td>Page checksums</td><td class=mono>${cksumFail === 0 ? "0 failures" : `${cksumFail} FAILURES`}</td><td>${cksumFail === 0 ? '<span class="badge ok">clean</span>' : '<span class="badge err">corruption</span>'}</td></tr>`;
  // Checked-and-clean status rows (honesty rule: an empty section must read as
  // "checked, nothing found", not "not checked"). Skipped when not collected.
  const seqRow = errored.has("sql:sequenceExhaustion")
    ? ""
    : `<tr><td>Sequence headroom</td><td class=mono>${a.sql.sequenceExhaustion.length === 0 ? "ok" : `${a.sql.sequenceExhaustion.length} near limit`}</td><td>${a.sql.sequenceExhaustion.length === 0 ? '<span class="badge ok">no int4 sequence near its ceiling</span>' : '<span class="badge warn">review</span>'}</td></tr>`;
  const deallocRow =
    a.sql.statementsDealloc == null
      ? ""
      : `<tr><td>Query-stats evictions</td><td class=mono>${a.sql.statementsDealloc} dealloc</td><td>${a.sql.statementsDealloc === 0 ? '<span class="badge ok">top-N complete</span>' : '<span class="badge warn">top-N is a partial sample</span>'}</td></tr>`;
  const diskPctTrend = diskUsedPctTrend(a);
  const diskUsed =
    disk && disk.usedBytes != null
      ? `used ${bytes(disk.usedBytes)} / ${bytes((disk.usedBytes ?? 0) + (disk.availBytes ?? 0))}`
      : diskPctTrend != null
        ? `${diskPctTrend}% of /data used (from trend; provisioning n/a without a PAT)`
        : "";
  const up = a.upgrade;
  const upgradeNote =
    up?.current_app_version &&
    up.latest_app_version &&
    up.current_app_version !== up.latest_app_version
      ? `<span class="badge warn">update available</span>`
      : up
        ? `<span class="badge ok">up to date</span>`
        : "";

  const statsWindow = a.sql.statsResetAge ? ` (over ${a.sql.statsResetAge.split(".")[0]})` : "";
  const outliersNote = `top 5 by share of DB time - app workload; platform introspection, migration, DDL and transaction-control statements filtered out, and the service column names who ran each statement (Auth, Storage, Realtime or Data API for the platform services, otherwise the database role)${statsWindow}`;
  const verdict = computeVerdict(findings, degraded);
  // Every report section, produced by id. The body emits them in NAV_GROUPS
  // order (group by group, members in map order) under a heading per group,
  // so page order and the contents sidebar are one ordering. Keyed by
  // SectionId, so a new map id does not typecheck until it has a producer
  // here. "" = not rendered (data-gated, hidden by the overlay, or empty).
  const bySection: Record<SectionId, string> = {
    summary: `<section class=tldr>
  <div class="verdict ${verdict.cls}">${esc(verdict.text)}</div>
  <div class=scorecard>
    <div class=sc-main>
      <div class=sc-label>${findings.length} finding${findings.length === 1 ? "" : "s"} &middot; ${positives.length} healthy check${positives.length === 1 ? "" : "s"}</div>
      ${severityBar(findings)}
      ${findings.length ? `<div class=sc-sub>Top priorities</div>${topPriorities(findings)}` : ""}
    </div>
    <div class=sc-vitals><div class=sc-sub>At a glance</div>${vitalsMini(a)}<p class=hbadges>${healthBadges(a)}</p></div>
  </div>
</section>
${execSummarySection(findings, positives, degraded, narrativeHtml)}${
  overlay.notes.top
    ? `
<section class="overlay-note">${mdToHtml(overlay.notes.top)}</section>`
    : ""
}`,
    trends: trendsSection(a),
    healthy: positivesSection(positives),
    findings: `<h2 id="findings">Findings worth addressing <span class=count>${findings.length}</span></h2>
${auditFindings(findings, degraded)}`,
    evidence: `<h2 id="evidence">Evidence &amp; drill-down</h2>
${sdesc(`Substantiating data for every finding above - each finding's "Evidence" link lands in one of these sections.`)}`,
    capabilities: `<h2 id="capabilities">Capabilities</h2>
${sdesc("Optional Postgres features, detected from the database - shown whether in use or not.")}
${capabilitiesSection(a)}`,
    infra: `<h2 id="infra">Infrastructure</h2>
<table class=kv>
  <tr><td>Postgres version</td><td class=mono>${esc(m.pgVersion)}</td><td>${upgradeNote}</td></tr>
  <tr><td>Disk</td><td class=mono>${diskLine}</td><td>${diskUsed}${autoscaleLine ? `<br><span class=note>${autoscaleLine}</span>` : ""}${modifiableLine ? `<br><span class=note>${modifiableLine}</span>` : ""}</td></tr>
  ${walDirRow}
  ${cksumRow}
  ${seqRow}
  ${deallocRow}
  <tr><td>DB size</td><td class=mono>${esc(a.sql.dbSize ?? (errored.has("sql:dbSize") ? "not collected" : "-"))}</td><td></td></tr>
  <tr><td>Cache hit (table)</td><td class=mono>${a.sql.cacheHitPct == null ? "-" : `${a.sql.cacheHitPct}%`}</td><td>${a.sql.cacheHitPct != null && a.sql.cacheHitPct < 99 ? '<span class="badge warn">below 99%</span>' : ""}</td></tr>
  <tr><td>Cache hit (index)</td><td class=mono>${a.sql.indexHitPct == null ? "-" : `${a.sql.indexHitPct}%`}</td><td>${a.sql.indexHitPct != null && a.sql.indexHitPct < 99 ? '<span class="badge warn">below 99%</span>' : ""}</td></tr>
  <tr><td>Stats window</td><td class=mono>${esc(a.sql.statsResetAge ? a.sql.statsResetAge.split(".")[0] : "-")}</td><td class=note>pg_stat_statements age; cache-hit/outliers are relative to this</td></tr>
  <tr><td>Table stats window</td><td class=mono>${esc(a.sql.tableStatsResetAge ? a.sql.tableStatsResetAge.split(".")[0] : "not recorded (never reset)")}</td><td class=note>pg_stat_database reset; unused-index / dead-tuple / cache-hit signals are relative to this. Null = counters never explicitly reset (accumulating since stats init)</td></tr>
</table>`,
    config: `<h2 id="config">PG tuning params</h2>${errored.has("sql:pgSettings") ? '<p class="empty warn-text">not collected</p>' : pgSettingsTable(a.sql.pgSettings)}`,
    seccfg: drill(
      "seccfg",
      "Security configuration",
      "auth policy, network restrictions, SSL enforcement (Management API)",
      securityConfigSection(a),
    ),
    hba: a.sql.hbaRules.length
      ? drill(
          "hba",
          "Host-based auth (pg_hba)",
          "pg_hba_file_rules (superuser SQL); auth method per source. trust/password/ident from a non-loopback address is a real risk - SSL posture is proxy-terminated and not shown here",
          sqlTable(a.sql.hbaRules, { mono: ["address", "user_name"] }),
        )
      : "",
    extensions: drill(
      "extensions",
      "Extensions",
      "installed extensions + versions; pgvector ANN-index health",
      errored.has("sql:extensions")
        ? '<p class="empty warn-text">not collected</p>'
        : extensionsSection(a),
    ),
    "adv-perf": `<h2 id="adv-perf">Advisors - performance <span class=count>${a.advisors.performance.length}</span></h2>${errored.has("advisors:performance") ? '<p class="empty warn-text">not collected</p>' : advisorTable(a.advisors.performance)}`,
    "adv-sec": `<h2 id="adv-sec">Advisors - security <span class=count>${a.advisors.security.length}</span></h2>${errored.has("advisors:security") ? '<p class="empty warn-text">not collected</p>' : advisorTable(a.advisors.security)}`,
    outliers: drill(
      "outliers",
      "Query outliers",
      outliersNote,
      chartFor(a.sql.topStatements, errored.has("sql:topStatements"), {
        labelKey: "query",
        valueKey: "pct",
        display: (r) => `${r.pct}% (${r.total_ms}ms)`,
        limit: 5,
      }) +
        sec(a.sql.topStatements, "sql:topStatements", {
          mono: ["query"],
          hide: ["queryid"],
          limit: 5,
        }),
    ),
    calls: drill(
      "calls",
      "Most-frequent queries",
      "top 5 by call count - chatty / hot-path app workload (platform/migration/DDL noise filtered; service names who ran the statement - Auth, Storage, Realtime or Data API for the platform services, otherwise the database role - e.g. Auth loading the user on every getUser() call)",
      chartFor(a.sql.topByCalls, errored.has("sql:topByCalls"), {
        labelKey: "query",
        valueKey: "pct_calls",
        display: (r) => `${r.pct_calls}% (${r.calls} calls)`,
        limit: 5,
      }) +
        sec(a.sql.topByCalls, "sql:topByCalls", { mono: ["query"], hide: ["queryid"], limit: 5 }),
    ),
    queryio: a.sql.queryIoStats.length
      ? drill(
          "queryio",
          "Query I/O + latency stability",
          "per-query temp-file spill (work_mem), disk-read miss %, and latency variation (stddev/mean) - the depth top-by-time misses",
          sqlTable(a.sql.queryIoStats, {
            mono: ["query"],
            hide: ["queryid", "temp_blks_written", "shared_blks_read"],
          }),
        )
      : "",
    timeoutrisk:
      a.sql.timeoutRisk.length || (a.sql.timeoutLog?.total ?? 0) > 0
        ? drill(
            "timeoutrisk",
            "Statements near their statement_timeout",
            "slowest executions against the effective statement_timeout of the role that ran them (role-in-database, role, database, all roles, then the server value), plus statement-timeout cancellations counted from the server log",
            (a.sql.timeoutRisk.length
              ? sqlTable(a.sql.timeoutRisk, {
                  mono: ["query"],
                  hide: ["queryid", "max_frac", "mean_frac"],
                })
              : "") + timeoutLogHtml(a.sql.timeoutLog),
          )
        : "",
    walbystatement: a.sql.topByWal.length
      ? drill(
          "walbystatement",
          "WAL by statement",
          "top WAL-generating statements (pg_stat_statements.wal_bytes) - write-amplification attribution",
          sqlTable(a.sql.topByWal, { mono: ["query"], hide: ["queryid", "wal_bytes"] }),
        )
      : "",
    jit: a.sql.jitTopStatements.length
      ? drill(
          "jit",
          "JIT compilation share",
          "statements paying LLVM jit compile time (generation + inlining + optimization + emission, pg_stat_statements jit_*, PG15+) - pure overhead on short OLTP queries",
          sqlTable(a.sql.jitTopStatements, { mono: ["query"], hide: ["queryid", "total_ms"] }),
        )
      : "",
    traffic: drill(
      "traffic",
      "Read/write profile",
      "per-table read-heavy vs write-heavy",
      sec(a.sql.trafficProfile, "sql:trafficProfile", { mono: ["table"] }),
    ),
    rls: drill(
      "rls",
      "RLS policies",
      "auth.*() should be wrapped: (select auth.uid())",
      errored.has("sql:rlsPolicies")
        ? '<p class="empty warn-text">not collected - see notes</p>'
        : rlsTable(a.sql.rlsPolicies),
    ),
    rlsunindexed: drill(
      "rlsunindexed",
      "RLS columns without an index",
      "policy-compared column with no covering index -> seq scan per row check",
      errored.has("sql:rlsUnindexed")
        ? '<p class="empty warn-text">not collected</p>'
        : a.sql.rlsUnindexed.length
          ? sqlTable(a.sql.rlsUnindexed, { mono: ["table", "column"], hide: ["schema"] })
          : "<p class=empty>none found</p>",
    ),
    rlsdeps: drill(
      "rlsdeps",
      "RLS policy dependencies",
      "tables/functions each policy's USING/WITH CHECK references (pg_depend); self-reference is detected from the policy text (42P17 recursion), a table dep means no security-definer wrapper",
      errored.has("sql:rlsPolicyDeps")
        ? '<p class="empty warn-text">not collected</p>'
        : a.sql.rlsPolicyDeps.length
          ? sqlTable(a.sql.rlsPolicyDeps, {
              mono: ["table", "policy", "dep"],
              hide: ["permissive", "cmd", "dep_rls", "dep_volatility", "dep_sec_def"],
            })
          : "<p class=empty>no cross-table or function dependencies</p>",
    ),
    tables: drill(
      "tables",
      "Biggest tables",
      "by total relation size (heap + indexes + TOAST); TOAST is out-of-line storage for oversized values (large JSON/blob/vectors)",
      sec(a.sql.biggestTables, "sql:biggestTables", {
        mono: ["table"],
        hide: ["schema", "total_bytes", "index_bytes", "toast_bytes"],
        limit: 20,
      }),
    ),
    unused: drill(
      "unused",
      "Index usage",
      "all indexes by size; unused = never scanned, non-constraint",
      sec(a.sql.indexStats, "sql:indexStats", { mono: ["index", "table"], hide: ["schema"] }),
    ),
    dupidx: drill(
      "dupidx",
      "Duplicate indexes",
      "identical index definitions on one table - keep one, drop the rest",
      errored.has("sql:duplicateIndexes")
        ? '<p class="empty warn-text">not collected</p>'
        : a.sql.duplicateIndexes.length
          ? sqlTable(a.sql.duplicateIndexes, { mono: ["indexes"], hide: ["schema"] })
          : "<p class=empty>none found</p>",
    ),
    seqscan: drill(
      "seqscan",
      "Sequential-scan heavy",
      "seq_scan > idx_scan, >1k rows",
      sec(a.sql.seqScanHeavy, "sql:seqScanHeavy", { mono: ["table"], hide: ["schema"] }),
    ),
    fkunindexed: a.sql.fkUnindexed.length
      ? drill(
          "fkunindexed",
          "Unindexed foreign keys",
          "FK referencing columns with no covering index - seq scan of the child on every parent UPDATE/DELETE",
          sqlTable(a.sql.fkUnindexed, {
            mono: ["table", "constraint", "definition"],
            hide: ["schema"],
          }),
        )
      : "",
    invalididx: a.sql.invalidIndexes.length
      ? drill(
          "invalididx",
          "Invalid indexes",
          "failed CONCURRENTLY builds - ignored by the planner but still write overhead; drop + rebuild",
          sqlTable(a.sql.invalidIndexes, { mono: ["index", "table"], hide: ["schema"] }),
        )
      : "",
    managednopk: a.sql.managedNoPk.length
      ? drill(
          "managednopk",
          "Managed-schema tables missing a primary key",
          "auth/storage tables with no PK - their constraints/indexes were dropped (botched migration or auth-schema takeover); rebuild the primary key + unique/FK constraints",
          sqlTable(a.sql.managedNoPk, { mono: ["table"], hide: ["schema"] }),
        )
      : "",
    visibilitymap: a.sql.visibilityMap.length
      ? drill(
          "visibilitymap",
          "Visibility-map readiness",
          "large tables with a low all-visible page fraction (relallvisible/relpages) - index-only scans still hit the heap; vacuum to refresh",
          sqlTable(a.sql.visibilityMap, { mono: ["table"], hide: ["schema"] }),
        )
      : "",
    bloat: drill(
      "bloat",
      "Estimated bloat",
      "reclaimable wasted space (pg_stats estimate)",
      sec(a.sql.bloat, "sql:bloat", { mono: ["name"], hide: ["waste_bytes"] }),
    ),
    bloatexact: a.sql.bloatExact.length
      ? drill(
          "bloatexact",
          "Measured bloat (pgstattuple)",
          "exact dead-tuple + free-space bytes on the biggest tables (pgstattuple_approx; superuser + extension installed)",
          sec(a.sql.bloatExact, "sql:bloatExact", {
            mono: ["name"],
            hide: ["total_bytes", "dead_bytes", "free_bytes", "reclaimable_bytes"],
          }),
        )
      : "",
    tableio: a.sql.tableIoStats.length
      ? drill(
          "tableio",
          "Per-table I/O (cache hit)",
          "heap/index/TOAST blocks read-from-disk vs served-from-cache, per table (pg_statio); low TOAST hit% + high toast reads = de-toasting an out-of-line column from disk every scan",
          sec(a.sql.tableIoStats, "sql:tableIoStats", { mono: ["table"], hide: ["schema"] }),
        )
      : "",
    deadtuples: drill(
      "deadtuples",
      "Dead tuples / autovacuum",
      "overdue = dead tuples past the table's autovacuum threshold",
      sec(a.sql.deadTuples, "sql:deadTuples", { mono: ["table"], hide: ["schema"] }),
    ),
    nevervacuumed: a.sql.neverVacuumed.length
      ? drill(
          "nevervacuumed",
          "No vacuum on record",
          "tables with no vacuum in the cumulative-stats window (>=10k rows) - no visibility map, stale planner stats",
          sqlTable(a.sql.neverVacuumed, { mono: ["table"], hide: ["schema"] }),
        )
      : "",
    avdisabled: a.sql.autovacuumDisabled?.length
      ? drill(
          "avdisabled",
          "Autovacuum switched off",
          "tables whose storage parameters disable autovacuum (autovacuum_enabled=false on the table or its TOAST relation); autovacuum skips them except to prevent transaction ID wraparound",
          sqlTable(a.sql.autovacuumDisabled, { mono: ["table"], hide: ["schema"] }),
        )
      : "",
    hotupdates: a.sql.hotUpdates.length
      ? drill(
          "hotupdates",
          "Low HOT-update ratio",
          "high-update tables where few UPDATEs were HOT (heap-only) - each non-HOT update adds an entry to every index and leaves a dead heap tuple; caused by an updated column that is indexed, or full pages (fillfactor)",
          sqlTable(a.sql.hotUpdates, { mono: ["table"], hide: ["schema"] }),
        )
      : "",
    tablechurn: a.sql.tableChurn.length
      ? drill(
          "tablechurn",
          "Table write churn",
          "app tables with many writes per live row (inserts + updates + deletes since the stats reset) - rows rewritten over and over, often unchanged; the finding divides by the stats window",
          sqlTable(a.sql.tableChurn, { mono: ["table"], hide: ["schema", "total_bytes"] }),
        )
      : "",
    txid: show.txid
      ? drill(
          "txid",
          "Transaction-ID wraparound",
          "age(relfrozenxid) and datfrozenxid vs 2B ceiling; shown when a table or the database approaches the wraparound threshold",
          errored.has("sql:txidWraparound") || errored.has("sql:databaseFreezeAge")
            ? `<p class="empty warn-text">not collected - see notes</p>`
            : (() => {
                const parts: string[] = [];
                if (a.sql.databaseFreezeAge.length) {
                  const body = a.sql.databaseFreezeAge
                    .map(
                      (r) =>
                        `<tr><td class=mono>${esc(r.datname)}</td><td class=num>${esc(r.xid_age ?? "-")}</td><td class=num>${esc(r.remaining ?? "-")}</td><td class=num>${esc(r.mxid_age ?? "-")}</td></tr>`,
                    )
                    .join("");
                  parts.push(
                    `<p class=lead>Database freeze age</p><table><thead><tr><th>database</th><th class=num>xid_age</th><th class=num>remaining</th><th class=num>mxid_age</th></tr></thead><tbody>${body}</tbody></table>`,
                  );
                }
                if (a.sql.txidWraparound.length) {
                  const body = a.sql.txidWraparound
                    .map(
                      (r) =>
                        `<tr><td class=mono>${esc(r.table)}</td><td class=num>${esc(r.xid_age ?? "-")}</td><td class=num>${esc(r.remaining ?? "-")}</td><td class=num>${esc(r.toast_age ?? "-")}</td></tr>`,
                    )
                    .join("");
                  parts.push(
                    `<p class=lead>Table wraparound ages</p><table><thead><tr><th>table</th><th class=num>xid_age</th><th class=num>remaining</th><th class=num>toast_age</th></tr></thead><tbody>${body}</tbody></table>`,
                  );
                }
                return parts.length
                  ? parts.join("\n")
                  : `<p class=empty>no tables or database approaching wraparound</p>`;
              })(),
        )
      : "",
    multixact: a.sql.multixactWraparound.length
      ? drill(
          "multixact",
          "Multixact-ID wraparound",
          "mxid_age(relminmxid) vs its own 2B ceiling - consumed by heavy row locking, separate from txid",
          sqlTable(a.sql.multixactWraparound, { mono: ["table"], hide: ["schema"] }),
        )
      : "",
    sequences: a.sql.sequenceExhaustion.length
      ? drill(
          "sequences",
          "Sequence exhaustion",
          "int4/serial sequences approaching their 2^31 ceiling - a hard INSERT failure when full",
          sqlTable(a.sql.sequenceExhaustion, { mono: ["sequence"], hide: ["schema"] }),
        )
      : "",
    xmin: show.xmin
      ? drill(
          "xmin",
          "Transaction-ID horizon blockers",
          "replication slots, prepared transactions, active backends, standby feedback holding old xmin/xid - must be cleared before the freeze horizon advances",
          xminHoldersSection(a),
        )
      : "",
    checkpointer: a.sql.checkpointer.length
      ? drill(
          "checkpointer",
          "Checkpoints",
          "cumulative timed vs requested (WAL-forced) checkpoints - requested share high = max_wal_size undersized; PG17+ reads pg_stat_checkpointer, earlier pg_stat_bgwriter",
          sqlTable(a.sql.checkpointer, {}),
        )
      : "",
    iobackend: a.sql.ioByBackend.length
      ? drill(
          "iobackend",
          "I/O by backend type",
          "who does the reads/writes/fsyncs (pg_stat_io, PG16+) - client vs checkpointer vs bgwriter vs autovacuum; time columns need track_io_timing=on. rel_normal_* = relation I/O through shared buffers (what bgwriter/checkpointer should be cleaning); rel_bulkread_* = ring-buffer scans; the plain columns also include WAL and temp files",
          sqlTable(a.sql.ioByBackend, {
            mono: ["backend_type"],
            // The analysis keeps every column; the table shows the ones a reader
            // compares across backend types.
            hide: [
              "rel_reads",
              "rel_normal_write_ms",
              "rel_normal_evictions",
              "rel_normal_fsyncs",
              "rel_bulkread_hits",
              "rel_bulkwrite_writes",
              "rel_vacuum_writes",
              "wal_fsyncs",
              "rel_read_blocks",
              "rel_normal_read_blocks",
              "rel_bulkread_read_blocks",
              "rel_normal_write_blocks",
            ],
          }),
        )
      : "",
    walarchiving: show.walarchiving
      ? drill(
          "walarchiving",
          "WAL archiving",
          "pg_stat_archiver + archive_mode (superuser SQL); continuous WAL shipping is the mechanism PITR relies on - inferred here, not the platform add-on flag",
          sqlTable(a.sql.walArchiving, { mono: ["last_archived_wal"] }),
        )
      : "",
    slots: show.slots
      ? drill(
          "slots",
          "Replication slots",
          "retained WAL; inactive slots pin disk",
          sqlTable(a.sql.replicationSlots, { mono: ["slot_name"], hide: ["retained_wal_bytes"] }),
        )
      : "",
    replicas: show.replicas
      ? drill(
          "replicas",
          "Read replicas",
          "standbys as the primary sees them (lag split into not-sent / not-flushed / not-replayed) and, with --replica-db-url, each replica's own recovery state, conflicts and settings against the primary's",
          replicasSection(a),
        )
      : "",
    roles: show.roles
      ? drill(
          "roles",
          "Role connection usage",
          "active connections vs each role's limit - which service (PostgREST, Storage, pooler) holds the connections",
          sec(a.sql.roleStats, "sql:roleStats", { mono: ["role"] }),
        )
      : "",
    connections: drill(
      "connections",
      "Connections",
      "by state",
      sec(a.sql.connections, "sql:connections"),
    ),
    pooler: a.pooler?.length
      ? drill(
          "pooler",
          "Connection pooler (Supavisor)",
          "configured pool mode / size per database; route app traffic here (transaction mode, port 6543) instead of direct connections",
          poolerSection(a),
        )
      : "",
    sesstimeouts: a.sql.sessionTimeouts?.length
      ? drill(
          "sesstimeouts",
          "Session and transaction timeouts",
          "transaction_timeout and idle_session_timeout as set for this database, all roles, individual roles and the server; they end the session, not just the statement",
          sqlTable(a.sql.sessionTimeouts, { mono: ["role"] }),
        )
      : "",
    notifyq: a.sql.notifyQueue?.length
      ? drill(
          "notifyq",
          "LISTEN/NOTIFY queue",
          "pg_notification_queue_usage() and the oldest open transaction visible in pg_stat_activity (a listener held in a transaction prevents cleanup of the queue)",
          sqlTable(a.sql.notifyQueue),
        )
      : "",
    longrunning: show.longrunning
      ? drill(
          "longrunning",
          "Long-running queries",
          "point-in-time snapshot: running > 5 min at collection",
          sqlTable(a.sql.longRunning, { mono: ["query"] }),
        )
      : "",
    locks: show.locks
      ? drill(
          "locks",
          "Exclusive locks",
          "point-in-time snapshot: relation-level strong locks at collection",
          sqlTable(a.sql.locks, { mono: ["query", "relation"] }),
        )
      : "",
    lockwave: show.lockwave
      ? drill(
          "lockwave",
          "Lock-wait log (retrospective)",
          "per-minute buckets parsed from server logs: waits, timeout cancels, deadlocks - the only on-box record of a transient lock-queue cascade, separate from the live snapshot above",
          sqlTable(a.sql.lockWave!.buckets, {}),
        )
      : "",
    lockcapacity: findings.some((f) => f.anchor === "#lockcapacity")
      ? drill(
          "lockcapacity",
          "Lock-table capacity",
          "nominal slots in the shared lock tables (regular and serializable predicate locks), the relations a whole-schema single-transaction operation would lock, and any 'out of shared memory' errors in the server log",
          sqlTable(lockCapacityRows(a), { mono: ["value"] }),
        )
      : "",
    blocking: show.blocking
      ? drill(
          "blocking",
          "Blocking chains",
          "point-in-time snapshot at collection",
          sqlTable(a.sql.blocking, { mono: ["blocked_query", "blocking_query"] }),
        )
      : "",
    functions: drill(
      "functions",
      "Edge functions",
      "invocation stats over the last day",
      functionsSection(a),
    ),
    storage: drill("storage", "Storage", "buckets + object usage", storageSection(a)),
    auth: a.sql.authAudit.length
      ? drill(
          "auth",
          "Auth adoption",
          "users, confirmed, 30-day active, MFA-enrolled (from the auth schema; complements the auth policy config)",
          authSection(a),
        )
      : "",
    cron: a.sql.cronJobs.length
      ? drill(
          "cron",
          "Scheduled jobs (pg_cron)",
          "schedule + 7-day run health per job (failed runs surfaced as a finding)",
          sqlTable(a.sql.cronJobs, { mono: ["jobname", "schedule"] }),
        )
      : "",
    apivol: show.apivol
      ? drill(
          "apivol",
          "API request volume",
          "rolled up over the collected window; peak bucket noted",
          errored.has("apiCounts")
            ? '<p class="empty warn-text">not collected</p>'
            : apiVolumeSummary(a),
        )
      : "",
    metrics: drill(
      "metrics",
      "Infra metrics",
      "scrape status + how to build history",
      metricsStatus(a),
    ),
    // Support-sweep detector planes (work-pg-analyser#61): src/report/sweepsections.ts.
    ...sweepSections(a, findings, { drill, table: sqlTable, esc, bytes }),
    notes: a.errors.length
      ? `<h2 id="notes">Collection notes <span class=count>${a.errors.length}</span></h2>${collectionNotes(a)}`
      : "",
  };
  const sections = scrollTables(renderGroups(bySection));
  const nav = navEntries(sections);

  return `<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">
${faviconTag(brand)}
<title>pg-analyser - ${esc(m.name)}</title>
<style>
  ${themeVars(brand)}
  ${BRAND_CSS}
  *{box-sizing:border-box}
  body{font:14px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;color:var(--fg);background:var(--bg);margin:0 auto;padding:24px;max-width:1200px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  h1{font-size:20px;margin:0 0 4px}
  /* Heading hierarchy: group (h1.ghead, heavy rule above) > section (h2 /
     drill summary h2, light rule below) > sub-item (.lead). One spacing rhythm:
     48px before a group, 28px before a section, 12px before a sub-item. The
     h1/h2 levels drive the PDF outline; the look is set here, not by level. */
  h2,.h2{font-size:15px;font-weight:700}
  h2{margin:28px 0 0;padding-bottom:3px;border-bottom:1px solid var(--line)}
  details{margin:28px 0 0}
  summary{border-bottom:1px solid var(--line);padding-bottom:3px;cursor:pointer;list-style-position:inside}
  summary .h2{margin-right:4px}
  summary h2.h2{display:inline;margin:0 4px 0 0;padding:0;border:none}
  h1.ghead{font-size:19px;font-weight:700;margin:48px 0 0;padding:8px 0 0;border-top:3px solid var(--fg);border-bottom:none;letter-spacing:.01em}
  main>h1.ghead:first-child{margin-top:8px}
  h1.ghead+h2,h1.ghead+details,h1.ghead+section,h1.ghead+div{margin-top:14px}
  .sdesc{margin:5px 0 8px;color:var(--mut);font-size:12.5px;line-height:1.45;max-width:120ch}
  .meta{color:var(--mut);font-size:12px;margin-bottom:8px}
  .meta code{background:var(--code);padding:1px 4px;border-radius:2px}
  .lead{font-weight:600;font-size:13px;margin:12px 0 4px}
  .banner{padding:8px 12px;border-radius:4px;font-size:13px;margin:8px 0}
  .banner.bad{background:var(--errbg)}.banner.ok{background:var(--okbg)}
  ul.positives{margin:6px 0;padding-left:20px;columns:2;column-gap:28px}
  ul.positives li{margin:2px 0;break-inside:avoid}
  .execsum{font-size:14px;line-height:1.55;margin:6px 0 4px}
  .narrative{font-size:13px;line-height:1.5;border-left:3px solid var(--accent);padding:2px 0 2px 14px;margin:8px 0}
  .narrative h2{font-size:14px;margin:14px 0 4px;border:none;padding:0}
  .narrative h3{font-size:13px;font-weight:700;margin:10px 0 2px}
  .narrative ul,.narrative ol{margin:4px 0;padding-left:22px}
  .overlay-note{border-left:3px solid var(--accent);padding:.4rem .8rem;margin:.6rem 0;background:var(--panel)}
  .narrative li{margin:2px 0}
  .narrative code{background:var(--code);padding:1px 4px;border-radius:2px;font-size:12px}
  .narrative pre{background:var(--code);padding:8px 10px;border-radius:3px;overflow:auto}
  .narrative pre code{background:none;padding:0}
  .sevbar{display:flex;height:20px;border-radius:3px;overflow:hidden;margin:6px 0 12px;max-width:460px;font-size:11px;font-weight:700}
  .segbar{display:flex;align-items:center;justify-content:center;color:#3a3a3a;padding:0 8px;white-space:nowrap}
  .segbar.ERROR{background:#f7b0b0}.segbar.WARN{background:#ffe08a}.segbar.INFO{background:#a9c7ff}
  /* --- audit front page (TL;DR) --- */
  section.tldr{margin:10px 0 26px}
  .verdict{padding:14px 18px;border-radius:6px;font-size:18px;font-weight:700;margin:0 0 16px}
  .verdict.ok{background:var(--okbg)}.verdict.warn{background:var(--warnbg)}.verdict.bad{background:var(--errbg)}
  .scorecard{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:28px;align-items:start}
  .sc-label{font-size:13px;font-weight:600;color:var(--mut);margin-bottom:2px}
  .sc-sub{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.03em;color:var(--mut);margin:14px 0 6px}
  ol.priorities{margin:0;padding-left:22px;font-size:14px}
  ol.priorities li{margin:5px 0}
  ol.priorities a{color:var(--fg);text-decoration:none}
  ol.priorities a:hover{text-decoration:underline}
  table.vitals{width:100%;border-collapse:collapse;font-size:13px}
  table.vitals td{padding:4px 8px;border:1px solid var(--line)}
  table.vitals td:first-child{color:var(--mut);width:90px}
  .hbadges{margin:12px 0 0;line-height:2}
  /* --- per-finding deep dive --- */
  .finding{border:1px solid var(--line);border-left-width:4px;border-radius:5px;padding:12px 16px 13px;margin:12px 0;break-inside:avoid;page-break-inside:avoid}
  .finding.ERROR{border-left-color:#d64545}.finding.WARN{border-left-color:#d9a400}.finding.INFO{border-left-color:#5a7fd6}
  /* Header shares the body legs' [gutter | content] grid so the title lines up
     with the evidence lede + Why/Fix/Verify content column, and the severity +
     category read as the header's rail label instead of floating flush-left. */
  .fhead{display:grid;grid-template-columns:104px 1fr;gap:0 14px;align-items:start;margin:0 0 9px}
  .fhtag{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding-top:1px}
  .finding h3{font-size:14px;margin:0;font-weight:700;line-height:1.35}
  .fcat{font-size:10.5px;font-weight:700;color:var(--mut);text-transform:uppercase;letter-spacing:.05em;line-height:1.2}
  .fbody{font-size:13px;line-height:1.6}
  /* Label rail: each leg is [fixed label gutter | full-width content]. The
     content column fills the whole card width; the uppercase label in the
     gutter is the scanning anchor (replaces the old constrained-measure column
     that wasted the right ~40% of the card). */
  .fleg{display:grid;grid-template-columns:104px 1fr;gap:0 14px;margin:0 0 10px}
  .fleg:last-child{margin-bottom:0}
  .flabel{font-weight:700;font-size:10.5px;letter-spacing:.05em;text-transform:uppercase;color:var(--fg);line-height:1.5;padding-top:1px}
  .ftext{min-width:0}
  ul.fsteps{margin:6px 0 2px;padding:0;list-style:none}
  ul.fsteps li{margin:0 0 4px;padding-left:0;font-size:12.5px;line-height:1.5}
  .fstep{display:inline-block;min-width:34px;font-weight:700;font-size:10.5px;letter-spacing:.04em;color:var(--mut);text-transform:uppercase;margin-right:4px}
  .fbody code{background:var(--code);border:1px solid var(--line);border-radius:3px;padding:0 4px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  ul.fsteps code{border:none;background:none;padding:0;word-break:break-all}
  pre.fsql{background:var(--code);border:1px solid var(--line);border-radius:4px;padding:8px 10px;margin:7px 0 2px;overflow-x:auto;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  pre.fsql code{background:none;padding:0;white-space:inherit;font-family:inherit}
  .ftext p{margin:0 0 5px}.ftext>p:last-child{margin-bottom:0}
  .fadv{margin:7px 0 0;font-size:12px;word-break:break-all}
  @keyframes sbflash{from{background:rgba(120,160,255,.30)}to{background:transparent}}
  :target{animation:sbflash 1.6s ease-out}
  h2:target,summary:target,.finding:target{box-shadow:-6px 0 0 0 var(--accent);border-radius:2px}
  @media print{pre.fsql{white-space:pre-wrap;word-break:break-word;overflow:visible}}
  p.flinks{margin:10px 0 0;padding-top:8px;border-top:1px solid var(--line);font-size:12.5px}
  p.flinks a{font-weight:600;color:var(--link);text-decoration:none}
  p.flinks a:hover{text-decoration:underline}
  table.chart{border:none;width:100%;margin:4px 0 8px;table-layout:fixed}
  table.chart{border-spacing:0}
  table.chart td{border:none;padding:3px 0;vertical-align:middle}
  table.chart td.mono{width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;padding-right:20px}
  table.chart td.barcell{width:auto;padding-right:12px}
  table.chart td.num{width:200px;font-family:ui-monospace,Menlo,monospace;font-size:11px;white-space:nowrap;text-align:right;color:var(--mut)}
  svg.bar{display:block;width:100%}
  table{border-collapse:collapse;width:100%;font-size:12.5px;margin:2px 0}
  /* a wide table scrolls inside its own box, never the page */
  .tw{overflow-x:auto;margin:4px 0}
  .tw>table{margin:0}
  th,td{text-align:left;padding:4px 8px;border:1px solid var(--line);vertical-align:top}
  th{background:var(--panel);font-weight:600;vertical-align:bottom}
  td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
  tbody tr:nth-child(even){background:var(--stripe)}
  tbody tr.flag{background:var(--warnbg)}
  td.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;white-space:pre-wrap;max-width:620px;word-break:break-word}
  td.mono.wide{min-width:36ch;max-width:none;line-height:1.4}
  table.kv td:first-child,table.kv td:nth-child(2){white-space:nowrap;width:1%}
  table.kv td:first-child{font-weight:600}
  table.kv td:nth-child(3){width:100%;word-break:break-word}
  table.find td:first-child,table.find td:nth-child(2){white-space:nowrap;width:1%}
  .count{display:inline-block;background:var(--fg);color:var(--bg);border-radius:10px;padding:0 7px;font-size:11px;vertical-align:middle}
  .note{color:var(--mut);font-weight:400;font-size:12px}
  .empty{color:var(--mut);font-style:italic;margin:4px 0}
  .warn-text{color:#b8860b}
  .lvl{font-weight:700;font-size:11px;padding:1px 5px;border-radius:2px;color:#1a1a1a}
  .lvl.WARN{background:#ffe08a}.lvl.ERROR{background:#f7b0b0}.lvl.INFO{background:#a9c7ff}
  .badge{display:inline-block;font-size:11px;padding:1px 6px;border-radius:3px;background:var(--track)}
  .badge.ok{background:var(--okbg)}.badge.warn{background:var(--warnbg)}.badge.bad{background:var(--errbg)}
  table.adv td:nth-child(3){max-width:560px}
  a{color:var(--link)}
  .sparks{display:grid;grid-template-columns:repeat(3,1fr);gap:12px 16px;margin-top:8px}
  @media (max-width:900px){.sparks{grid-template-columns:repeat(2,1fr)}}
  @media (max-width:560px){.sparks{grid-template-columns:1fr}}
  @media screen and (max-width:760px){
    body{padding:14px}
    .scorecard{grid-template-columns:minmax(0,1fr);gap:12px}
    ul.positives{columns:1}
  }
  figure.spark{margin:0}
  figure.spark figcaption{font-size:12px;font-weight:600;margin-bottom:3px}
  figure.spark svg{display:block;border:1px solid var(--line);background:var(--spark);border-radius:2px}
  figure.spark .note{display:block;margin-top:1px}
  /* --- contents sidebar (screen only; never printed) --- */
  nav.rnav{font-size:12px;line-height:1.3}
  nav.rnav details{margin:0}
  nav.rnav summary{border:none;padding:0 0 4px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--mut)}
  nav.rnav ol{list-style:none;margin:0;padding:0 0 0 8px}
  nav.rnav details.g{margin:6px 0 0;break-inside:avoid}
  nav.rnav details.g>summary{font-size:10px;font-weight:600;padding:2px 6px 1px}
  nav.rnav li{break-inside:avoid}
  nav.rnav a{display:flex;justify-content:space-between;gap:6px;padding:2px 6px;color:var(--fg);text-decoration:none;border-left:2px solid transparent}
  nav.rnav a:hover{background:var(--panel)}
  nav.rnav a.on{border-left-color:var(--accent);background:var(--panel);font-weight:600}
  nav.rnav .n{color:var(--mut);font-variant-numeric:tabular-nums}
  @media screen and (min-width:1100px){
    body{max-width:1440px}
    .layout{display:grid;grid-template-columns:210px minmax(0,1fr);gap:0 28px;align-items:start}
    nav.rnav{position:sticky;top:0;max-height:100vh;overflow-y:auto;padding:14px 0}
  }
  @media screen and (max-width:1099.98px){
    nav.rnav{margin:12px 0 0;border:1px solid var(--line);border-radius:4px;padding:6px 10px}
    nav.rnav summary{padding:0}
    nav.rnav details[open]>summary{padding-bottom:4px}
    nav.rnav .gs{columns:3 170px;column-gap:16px}
    nav.rnav details.g:first-child{margin-top:0}
  }
  /* --- printed contents page (print only; screen has the sidebar) --- */
  nav.ptoc{display:none}
  @page{size:A4;margin:14mm 12mm}
  @media print{
    nav.rnav{display:none}
    nav.ptoc{display:block;break-after:page;margin:0;font-size:12px;line-height:1.35}
    nav.ptoc .ph{font-size:16px;font-weight:700;padding:8px 0 0;border-top:3px solid var(--fg);margin:0 0 10px}
    nav.ptoc .g{break-inside:avoid;margin:0 0 12px}
    nav.ptoc .gl{font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--mut);border-bottom:1px solid var(--line);padding:0 0 2px;margin:0 0 3px}
    nav.ptoc ol{list-style:none;margin:0;padding:0}
    nav.ptoc li{break-inside:avoid}
    nav.ptoc a{display:flex;align-items:baseline;padding:1px 0}
    nav.ptoc .c{color:var(--mut);margin-left:5px;white-space:nowrap}
    nav.ptoc .d{flex:1;min-width:12px;margin:0 4px;border-bottom:1px dotted var(--mut)}
    nav.ptoc .pg{min-width:2.2em;text-align:right;font-variant-numeric:tabular-nums}
    /* Chromium used to shrink the whole page to fit the widest table (an
       unwrappable header row); with tables now fitting the page width, keep
       that same print density explicitly instead of by accident. */
    body{padding:0;max-width:none;font-size:11.5px;zoom:.8}
    h1{font-size:17px}
    /* keep a heading with the content that follows it */
    h1,h2,.h2,summary,.sdesc,.lead{break-after:avoid;page-break-after:avoid;break-inside:avoid}
    h1.ghead{font-size:16px;margin-top:30px}
    .tw{overflow:visible}
    /* repeat table headers on every page a long table spans */
    thead{display:table-header-group}
    tbody tr{break-inside:avoid;page-break-inside:avoid}
    /* never split these visual units across a page boundary */
    .banner,.lead,.sevbar,figure.spark,table.chart,ul.positives li,table.kv{break-inside:avoid;page-break-inside:avoid}
    details{break-inside:auto}
    p{orphans:3;widows:3}
    a{color:var(--fg);text-decoration:none}
  }
</style></head><body>
${brandHead(brand, "Supabase performance report")}
<div class=meta>${metaLine([
    metaIdent(m),
    known(m.region) ? esc(m.region) : null,
    known(m.status) ? `status <code>${esc(m.status)}</code>` : null,
    noPat ? `mode <code>no-PAT</code>` : null,
    `collected <code>${esc(m.collectedAt)}</code>`,
    m.collectionMs != null ? `in <code>${(m.collectionMs / 1000).toFixed(1)}s</code>` : null,
    `pg-analyser <code>${esc(m.sbperfVersion)}</code>`,
  ])}</div>
${banner}
${printContents(nav)}
<div class=layout>
${navSidebar(nav)}
<main>
${sections}
<p class=meta style="margin-top:32px">Data sources: ${
    m.managementApi === false
      ? `${dbSql} and the self-hosted splinter advisors${a.trends.length ? " + Grafana trends" : ""} (no-PAT mode)`
      : `the Supabase Management API, ${m.sqlSource === "superuser" ? dbSql : "read-only SQL"}, and the project metrics endpoint`
  }.</p>
${noPatFooter}
</main>
</div>
${NAV_SCRIPT}
</body></html>`;
}

/** Standalone narrative.html - the LLM narrative on its own page. */
export function renderNarrativePage(a: Analysis, brand: Brand = DEFAULT_BRAND): string {
  const m = a.meta;
  const body = a.narrative ? mdToHtml(a.narrative) : "<p>No narrative generated.</p>";
  return `<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">
${faviconTag(brand)}
<title>pg-analyser narrative - ${esc(m.name)}</title>
<style>
  ${themeVars(brand)}
  body{font:15px/1.6 -apple-system,Segoe UI,Roboto,sans-serif;color:var(--fg);background:var(--bg);margin:0 auto;padding:32px;max-width:80ch}
  h1{font-size:20px;margin:0 0 2px}
  .meta{color:var(--mut);font-size:12px;margin-bottom:20px}
  h2{font-size:16px;margin:20px 0 6px;border-bottom:2px solid var(--fg);padding-bottom:3px}
  h3{font-size:14px;margin:14px 0 3px}
  ul,ol{padding-left:22px}li{margin:3px 0}
  code{background:var(--code);padding:1px 4px;border-radius:2px;font-size:13px}
  pre{background:var(--code);padding:10px 12px;border-radius:3px;overflow:auto}pre code{background:none;padding:0}
  a{color:var(--link)}hr{border:none;border-top:1px solid var(--line);margin:16px 0}
  ${BRAND_CSS}
</style></head><body>
${brandHead(brand, "Supabase performance - narrative")}
<div class=meta>${metaLine([
    metaIdent(m),
    known(m.region) ? esc(m.region) : null,
    `collected ${esc(m.collectedAt.slice(0, 10))}`,
    "LLM synthesis over analysis.json (the deterministic report is ground truth)",
  ])}</div>
${body}
</body></html>`;
}

/**
 * Non-technical, one-page summary for a non-engineering audience. No SQL, no
 * evidence tables - a plain verdict, the issues in priority order, and a few
 * vitals in everyday terms. Companion to the full technical report.
 */
export function renderSummary(a: Analysis, brand: Brand = DEFAULT_BRAND): string {
  const m = a.meta;
  const findings = deriveFindings(a);
  const positives = derivePositives(a);
  const degraded = a.meta.status !== "ACTIVE_HEALTHY" || !a.metrics.available;
  const counts = { high: 0, med: 0, low: 0 };
  for (const f of findings) counts[f.severity]++;

  const verdict = computeVerdict(findings, degraded);

  const label: Record<Severity, string> = {
    high: "Needs attention now",
    med: "Worth reviewing",
    low: "Minor / housekeeping",
  };
  const groups = (["high", "med", "low"] as const)
    .map((sev) => {
      const items = findings.filter((f) => f.severity === sev);
      if (!items.length) return "";
      const li = items
        .map(
          (f) =>
            `<li><b>${esc(f.category)}:</b> ${esc(f.title)}${f.remediation ? `<div class=sfix>${esc(f.remediation)}</div>` : ""}</li>`,
        )
        .join("");
      return `<h2 class="g ${SEV_CLASS[sev]}">${label[sev]}</h2><ul>${li}</ul>`;
    })
    .join("");

  const cacheText =
    a.sql.cacheHitPct == null
      ? "not measured"
      : a.sql.cacheHitPct >= 99
        ? `${a.sql.cacheHitPct}% of reads served from memory (healthy)`
        : `${a.sql.cacheHitPct}% of reads served from memory (below the 99% target)`;

  const vitals = [
    ["Database size", esc(a.sql.dbSize ?? "not measured")],
    ["Read cache", cacheText],
    ["Postgres version", esc(m.pgVersion ?? "unknown")],
  ]
    .map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`)
    .join("");

  const goodBlock = positives.length
    ? `<h2 class="g INFO">What's working well</h2><ul>${positives
        .map((p) => `<li>${esc(p.title)}</li>`)
        .join("")}</ul>`
    : "";
  const body =
    (findings.length
      ? groups
      : `<p>All performance, security, and capacity checks passed${degraded ? ", though some data could not be collected (the project may be paused or unreachable)" : ""}.</p>`) +
    goodBlock;

  return `<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">
${faviconTag(brand)}
<title>${esc(m.name)} - performance summary</title>
<style>
  ${themeVars(brand)}
  body{font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:var(--fg);background:var(--bg);margin:0 auto;padding:32px;max-width:760px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  h1{font-size:22px;margin:0 0 2px}
  ${BRAND_CSS}
  .meta{color:var(--mut);font-size:13px;margin-bottom:16px}
  .verdict{padding:14px 16px;border-radius:6px;font-size:17px;font-weight:600;margin:12px 0 20px}
  h2.g,ul,tr,.verdict{break-inside:avoid;page-break-inside:avoid}
  h2.g{page-break-after:avoid}
  .verdict.ok{background:var(--okbg)}.verdict.warn{background:var(--warnbg)}.verdict.bad{background:var(--errbg)}
  h2.g{font-size:14px;margin:20px 0 4px;padding:2px 8px;border-radius:3px;display:inline-block;color:#1a1a1a}
  h2.g.ERROR{background:#f7b0b0}h2.g.WARN{background:#ffe08a}h2.g.INFO{background:#a9c7ff}
  ul{margin:4px 0 0;padding-left:22px}li{margin:7px 0}
  .sfix{color:var(--mut);font-size:13px;margin-top:2px}
  table{border-collapse:collapse;width:100%;margin-top:8px;font-size:14px}
  td{padding:6px 10px;border:1px solid var(--line)}td:first-child{font-weight:600;width:180px}
  .foot{color:var(--mut);font-size:12px;margin-top:28px}
  @page{size:A4;margin:16mm}
</style></head><body>
${brandHead(brand, "Performance summary")}
<div class=meta>${metaLine([
    m.name && m.name !== m.ref ? `${esc(m.name)} (${esc(m.ref)})` : esc(m.ref),
    known(m.region) ? esc(m.region) : null,
    esc(m.collectedAt.slice(0, 10)),
  ])}</div>
<div class="verdict ${verdict.cls}">${esc(verdict.text)}</div>
${body}
<h2 class=g>At a glance</h2>
<table><tbody>${vitals}</tbody></table>
<p class=foot>Plain-language summary. A detailed technical report (report.html) accompanies this for the engineering team. Generated by pg-analyser ${esc(m.sbperfVersion)}.</p>
</body></html>`;
}

function poolerSection(a: Analysis): string {
  const rows = a.pooler ?? [];
  if (!rows.length) return `<p class=empty>no pooler configured</p>`;
  const body = rows
    .map(
      (p) =>
        `<tr><td class=mono>${esc(p.database_type ?? "-")}</td><td class=num>${esc(p.db_port ?? "-")}</td><td>${esc(p.pool_mode ?? "-")}</td><td class=num>${esc(p.default_pool_size ?? "-")}</td><td class=num>${esc(p.max_client_conn ?? "-")}</td></tr>`,
    )
    .join("");
  return `<table><thead><tr><th>database</th><th class=num>port</th><th>pool mode</th><th class=num>default pool size</th><th class=num>max client conn</th></tr></thead><tbody>${body}</tbody></table>`;
}

/**
 * Render xmin-holding transactions (replication slots, prepared transactions,
 * backends, standby feedback) that block the freeze horizon. Each holder class
 * is shown in its own mini-table when present.
 */
/** Standbys from the primary, each probed replica, and the compared settings. */
function replicasSection(a: Analysis): string {
  const t = replicaTables(a);
  return [
    t.standbys.length
      ? `<p class=lead>Standbys seen from the primary (pg_stat_replication)</p>${sqlTable(t.standbys, { mono: ["application_name"] })}`
      : "",
    t.replicas.length
      ? `<p class=lead>Replicas probed over --replica-db-url</p>${sqlTable(t.replicas, { mono: ["replica", "host"] })}`
      : "",
    t.replicas.length && t.settings.length
      ? `<p class=lead>Settings, primary against each replica</p>${sqlTable(t.settings, { mono: ["setting"] })}`
      : "",
  ].join("");
}

function xminHoldersSection(a: Analysis): string {
  const parts: string[] = [];

  // Replication slots with xmin ages
  const slotHolders = a.sql.replicationSlots.filter(
    (r) => Number(r.xmin_age) > 0 || Number(r.catalog_xmin_age) > 0,
  );
  if (slotHolders.length) {
    const body = slotHolders
      .map(
        (r) =>
          `<tr><td class=mono>${esc(r.slot_name)}</td><td>${esc(r.slot_type)}</td><td class=num>${esc(r.xmin_age ?? "-")}</td><td class=num>${esc(r.catalog_xmin_age ?? "-")}</td><td>${esc(r.wal_status ?? "-")}</td></tr>`,
      )
      .join("");
    parts.push(
      `<p class=lead>Replication slots</p><table><thead><tr><th>slot</th><th>type</th><th class=num>xmin_age</th><th class=num>catalog_xmin_age</th><th>wal_status</th></tr></thead><tbody>${body}</tbody></table>`,
    );
  }

  // Prepared transactions
  if (a.sql.preparedXacts.length) {
    const body = a.sql.preparedXacts
      .map(
        (r) =>
          `<tr><td class=mono>${esc(r.gid)}</td><td>${esc(r.database)}</td><td class=num>${esc(r.xid_age ?? "-")}</td></tr>`,
      )
      .join("");
    parts.push(
      `<p class=lead>Prepared transactions</p><table><thead><tr><th>gid</th><th>database</th><th class=num>xid_age</th></tr></thead><tbody>${body}</tbody></table>`,
    );
  }

  // Backends holding xmin/xid. A backend at age 0 holds nothing back - its
  // snapshot is current - so listing it under "horizon blockers" is noise that
  // showed up on every healthy project in a live fleet run. Only real holds.
  const backendHolders = a.sql.xminHolders.filter(
    (r) => Number(r.xmin_age) > 0 || Number(r.xid_age) > 0,
  );
  if (backendHolders.length) {
    const body = backendHolders
      .map(
        (r) =>
          `<tr><td class=mono>${esc(r.pid)}</td><td class=num>${esc(r.xmin_age ?? "-")}</td><td class=num>${esc(r.xid_age ?? "-")}</td></tr>`,
      )
      .join("");
    parts.push(
      `<p class=lead>Active backends</p><table><thead><tr><th>pid</th><th class=num>xmin_age</th><th class=num>xid_age</th></tr></thead><tbody>${body}</tbody></table>`,
    );
  }

  // Standby feedback
  const standbyHolders = a.sql.replicationXmin.filter((r) => Number(r.xmin_age) > 0);
  if (standbyHolders.length) {
    const body = standbyHolders
      .map(
        (r) =>
          `<tr><td class=mono>${esc(r.application_name)}</td><td class=num>${esc(r.xmin_age ?? "-")}</td></tr>`,
      )
      .join("");
    parts.push(
      `<p class=lead>Standby hot_standby_feedback</p><table><thead><tr><th>application</th><th class=num>xmin_age</th></tr></thead><tbody>${body}</tbody></table>`,
    );
  }

  // Forced anti-wraparound autovacuum in flight: proof the freeze mechanism is
  // already running, which is what makes a still-climbing age a horizon problem
  // rather than an autovacuum-is-behind problem.
  if (a.sql.antiWraparoundVacuums.length) {
    const body = a.sql.antiWraparoundVacuums
      .map(
        (r) =>
          `<tr><td class=mono>${esc(r.pid)}</td><td>${esc(r.datname ?? "-")}</td><td class=num>${esc(r.running_s ?? "-")}</td><td class=mono>${esc(r.query ?? "-")}</td></tr>`,
      )
      .join("");
    parts.push(
      `<p class=lead>Anti-wraparound autovacuum in flight</p><table><thead><tr><th>pid</th><th>database</th><th class=num>running_s</th><th>query</th></tr></thead><tbody>${body}</tbody></table>`,
    );
  }

  return parts.length
    ? parts.join("\n")
    : `<p class=empty>no xmin holders blocking the freeze horizon</p>`;
}

/**
 * Optional-feature capabilities strip: whether pg_cron / storage / auth are
 * present, with a status EITHER way, rather than silently omitting a section
 * for a feature the database doesn't use ("not installed" is more honest than a
 * blank). Detected from the collected data - extensions inventory (install
 * state, independent of job count), resolved buckets, auth summary - so it reads
 * identically in PAT and no-PAT mode.
 */
function capabilitiesSection(a: Analysis): string {
  const yes = (s: string) => `<span class="badge ok">${esc(s)}</span>`;
  const no = (s: string) => `<span class=badge>${esc(s)}</span>`;
  const row = (label: string, badge: string, extra = "") =>
    `<tr><td>${label}</td><td>${badge}</td><td>${esc(extra)}</td></tr>`;
  const rows: string[] = [];

  const hasCron = a.sql.extensions.some((r) => String(r.name) === "pg_cron");
  if (!hasCron) {
    rows.push(row("Scheduled jobs (pg_cron)", no("not installed")));
  } else if (!a.sql.cronJobs.length) {
    rows.push(row("Scheduled jobs (pg_cron)", yes("installed"), "no jobs scheduled"));
  } else {
    const failing = a.sql.cronJobs.filter((r) => Number(r.failed_runs) > 0).length;
    // A job whose runtime meets/exceeds its own cadence overruns (self-overlap) -
    // not "healthy", and it contradicts the cron_job_overrun finding. Gate the
    // chip on both failures AND overruns.
    const overrun = a.sql.cronJobs.filter((r) => {
      if (r.active === false) return false;
      const iv = parseCronIntervalSeconds(String(r.schedule ?? ""));
      return iv != null && iv > 0 && Number(r.max_duration_s) >= iv;
    }).length;
    const n = a.sql.cronJobs.length;
    const issues = [
      failing ? `${failing} with recent failures` : "",
      overrun ? `${overrun} overrunning cadence` : "",
    ].filter(Boolean);
    rows.push(
      row(
        "Scheduled jobs (pg_cron)",
        yes(`${n} job${n === 1 ? "" : "s"}`),
        issues.length ? issues.join(", ") : "all healthy",
      ),
    );
  }

  const nb = a.buckets.length;
  rows.push(
    nb
      ? row("Storage buckets", yes(`${nb} bucket${nb === 1 ? "" : "s"}`))
      : row("Storage buckets", no("none configured")),
  );

  const au = a.sql.authAudit[0];
  if (!au) {
    rows.push(row("Auth (users)", no("auth schema not present")));
  } else {
    const users = Number(au.total_users) || 0;
    const mfa = a.sql.authMfa[0] ? Number(a.sql.authMfa[0].mfa_users) || 0 : null;
    rows.push(
      row(
        "Auth (users)",
        yes(`${users} user${users === 1 ? "" : "s"}`),
        mfa == null ? "" : `${mfa} MFA-enrolled`,
      ),
    );
  }

  return `<table class=kv>${rows.join("")}</table>`;
}

function authSection(a: Analysis): string {
  const r = a.sql.authAudit[0];
  if (!r) return `<p class=empty>no auth data</p>`;
  const n = (v: unknown) => Number(v) || 0;
  const total = n(r.total_users);
  const pct = (x: number) => (total > 0 ? `${Math.round((x / total) * 100)}%` : "-");
  const row = (label: string, val: string, extra = "") =>
    `<tr><td>${label}</td><td class=num>${val}</td><td class=num>${extra}</td></tr>`;
  // MFA enrolment comes from the separate authMfa query (auth.mfa_factors may be
  // absent); show "-" rather than a misleading 0 when it wasn't collected.
  const mfaRow = a.sql.authMfa[0];
  const mfa = mfaRow ? n(mfaRow.mfa_users) : null;
  return `<table><thead><tr><th>metric</th><th class=num>count</th><th class=num>of total</th></tr></thead><tbody>${row(
    "Users",
    esc(total),
  )}${row("Confirmed", esc(n(r.confirmed_users)), pct(n(r.confirmed_users)))}${row(
    "Active (30d)",
    esc(n(r.active_30d)),
    pct(n(r.active_30d)),
  )}${row("MFA-enrolled", mfa == null ? "-" : esc(mfa), mfa == null ? "" : pct(mfa))}</tbody></table>`;
}

function storageSection(a: Analysis): string {
  if (!a.buckets.length) return `<p class=empty>no buckets</p>`;
  const usage = new Map<string, SqlRow>();
  for (const r of a.sql.storageUsage) usage.set(String(r.bucket_id), r);
  const body = a.buckets
    .map((b) => {
      const u = usage.get(b.name);
      return `<tr><td class=mono>${esc(b.name)}</td><td>${b.public ? '<span class="badge warn">public</span>' : '<span class="badge ok">private</span>'}</td><td class=num>${esc(u?.objects ?? 0)}</td><td class=num>${esc(u?.size ?? "0 bytes")}</td></tr>`;
    })
    .join("");
  return `<table><thead><tr><th>bucket</th><th>access</th><th class=num>objects</th><th class=num>size</th></tr></thead><tbody>${body}</tbody></table>`;
}

/** Dedup identical error messages (e.g. 8x connection-timeout) into one row + count. */
function collectionNotes(a: Analysis): string {
  const byMsg = new Map<string, { sources: string[]; message: string }>();
  for (const e of a.errors) {
    const g = byMsg.get(e.message) ?? { sources: [], message: e.message };
    g.sources.push(e.source);
    byMsg.set(e.message, g);
  }
  const rows = [...byMsg.values()]
    .map(
      (g) =>
        `<tr><td class=mono>${esc(g.sources.length > 3 ? `${g.sources.slice(0, 3).join(", ")} +${g.sources.length - 3}` : g.sources.join(", "))}</td><td>${esc(g.message)}${g.sources.length > 1 ? ` <span class=count>${g.sources.length}x</span>` : ""}</td></tr>`,
    )
    .join("");
  return `<table><thead><tr><th>source</th><th>message</th></tr></thead><tbody>${rows}</tbody></table>`;
}
