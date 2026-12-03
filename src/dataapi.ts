/**
 * Data API exposed surface (work-pg-analyser#15).
 *
 * Three inputs: PostgREST's exposed schemas (Management API
 * /v1/projects/{ref}/postgrest, db_schema only), what the anon and
 * authenticated roles may do on each relation (QUERIES.dataApiGrants), and
 * per-path edge_logs counts for /rest/v1/ from the unified logs endpoint.
 * Three findings:
 *   - data_api_exposed_surface: the inventory of relations anon / authenticated
 *     can reach through the Data API, with RLS state;
 *   - data_api_exposed_unused: exposed relations that served no successful
 *     request in the queried days (grant with no client - revoke it or move
 *     the relation out of an exposed schema);
 *   - data_api_name_probes: names requested only with 4xx answers. PostgREST
 *     answers 401/403 for a relation that exists and 404 (PGRST205) for one
 *     that does not, so the status code tells a caller which names exist
 *     (supabase-lab security-lockdown RUNLOG; lexicanum
 *     supabase-data-surface-lockdown). A 401 for a name that is not in the
 *     catalog is a failed key, not a leak, and is not counted.
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Management } from "./management.ts";
import type { Analysis, DataApiPathUsage, SqlRow } from "./schemas.ts";

/**
 * Per-path counts over one window. All log_attributes values are strings and a
 * missing key reads as '' (lexicanum supabase-management-api-logs-endpoint,
 * trap 3), hence toInt32OrZero. Checked against a live project 2026-12-01.
 */
export const DATA_API_USAGE_SQL = `select
  log_attributes['request.path'] as path,
  count() as requests,
  countIf(toInt32OrZero(log_attributes['response.status_code']) < 400) as ok,
  countIf(toInt32OrZero(log_attributes['response.status_code']) in (401, 403)) as denied,
  countIf(toInt32OrZero(log_attributes['response.status_code']) = 404) as missing,
  max(timestamp) as last_seen
from logs
where source = 'edge_logs' and log_attributes['request.path'] like '/rest/v1/%'
group by path
order by requests desc
limit 2000`;

/** Default PostgREST exposed schemas on Supabase, used when the config is unknown. */
export const DEFAULT_EXPOSED_SCHEMAS = ["public", "graphql_public"];

/**
 * PostgREST's db_extra_search_path, assumed when the Management API did not
 * give it (no PAT). pg_graphql lists only the schemas on the request's
 * search_path, which through PostgREST is this setting (measured on PostgREST
 * v14.18: write over /rpc/graphql reached extensions.spatial_ref_sys with
 * "public,extensions" and did not with "public"). The Supabase default of
 * "public, extensions" was read on 2026-12-03 from three hosted projects
 * (GET /v1/projects/{ref}/postgrest, all three unchanged from creation as far
 * as known); the docs do not state it, and the self-hosting compose file
 * defaults to "public".
 */
export const DEFAULT_EXTRA_SEARCH_PATH = ["public", "extensions"];

const DAY_MS = 24 * 3600_000;

/**
 * edge_logs usage for the last `days` days, one 24-hour window per query (the
 * endpoint's cap). Windows run newest first and stop at the first failure, so
 * a partial history is never reported as complete: the result is null unless
 * every window answered. 7 queries stay under the endpoint's 10 a minute.
 * simplify: a window over 2000 paths truncates its tail; page it if a project
 * ever serves that many distinct paths a day.
 */
export async function fetchDataApiUsage(
  m: Management,
  ref: string,
  days: number,
  now = new Date(),
  retryDelayMs = 5000,
): Promise<DataApiPathUsage[]> {
  const merged = new Map<string, DataApiPathUsage>();
  for (let i = 0; i < days; i++) {
    const end = new Date(now.getTime() - i * DAY_MS);
    const start = new Date(end.getTime() - DAY_MS);
    // One retry: the endpoint answers an occasional 544 "Request timed out"
    // (seen 2026-12-01 on two projects) that the next call does not repeat.
    const rows = await m.logsQuery(ref, DATA_API_USAGE_SQL, start, end).catch(async () => {
      await Bun.sleep(retryDelayMs);
      return m.logsQuery(ref, DATA_API_USAGE_SQL, start, end);
    });
    for (const r of rows) {
      const path = String(r.path ?? "");
      if (!path) continue;
      const cur = merged.get(path) ?? {
        path,
        requests: 0,
        ok: 0,
        denied: 0,
        missing: 0,
        lastSeen: null,
      };
      cur.requests += Number(r.requests ?? 0);
      cur.ok += Number(r.ok ?? 0);
      cur.denied += Number(r.denied ?? 0);
      cur.missing += Number(r.missing ?? 0);
      const seen = r.last_seen == null ? null : String(r.last_seen);
      if (seen && (!cur.lastSeen || seen > cur.lastSeen)) cur.lastSeen = seen;
      merged.set(path, cur);
    }
  }
  return [...merged.values()];
}

/**
 * The relation name a /rest/v1/ path addresses, or null for the root (the
 * OpenAPI document) and for /rpc/ function calls. PostgREST takes the schema
 * from the Accept-Profile header, not the path, so the name is matched across
 * every exposed schema.
 */
export function relationOfPath(path: string): string | null {
  const rest = path.replace(/^\/rest\/v1\/?/, "").split("?")[0] ?? "";
  if (!rest || rest.startsWith("rpc/") || rest === "rpc") return null;
  const seg = rest.split("/")[0] ?? "";
  try {
    return decodeURIComponent(seg).replace(/^"|"$/g, "") || null;
  } catch {
    return seg || null;
  }
}

export interface ExposedRelation {
  schema: string;
  name: string;
  kind: string;
  rls: boolean;
  anonRead: boolean;
  anonWrite: boolean;
  authRead: boolean;
  authWrite: boolean;
}

export interface DataApiSurface {
  /** Exposed schemas and whether they were read from the project (false: Supabase default assumed). */
  schemas: string[];
  schemasKnown: boolean;
  /** Relations in exposed schemas that anon or authenticated may read or write. */
  exposed: ExposedRelation[];
  /** null when the usage plane was not collected. */
  usage: {
    days: number;
    unused: ExposedRelation[];
    /** Names that only ever got 4xx answers: existing (401/403 leaks existence) and missing (404). */
    probedExisting: string[];
    probedMissing: string[];
  } | null;
}

const truthy = (v: unknown) => v === true || v === "t" || v === "true";

/** Pure derivation over a collected Analysis; null when there is nothing to say. */
export function dataApiSurface(a: Analysis): DataApiSurface | null {
  const schemasKnown = Array.isArray(a.dataApi?.schemas);
  const schemas = a.dataApi?.schemas ?? DEFAULT_EXPOSED_SCHEMAS;
  const inExposed = (r: SqlRow) => schemas.includes(String(r.schema));
  const rows = (a.sql.dataApiGrants ?? []).filter(inExposed);
  if (!rows.length) return null;
  const rel = (r: SqlRow): ExposedRelation => ({
    schema: String(r.schema),
    name: String(r.name),
    kind: String(r.kind),
    rls: truthy(r.rls),
    anonRead: truthy(r.anon_read),
    anonWrite: truthy(r.anon_write),
    authRead: truthy(r.auth_read),
    authWrite: truthy(r.auth_write),
  });
  const all = rows.map(rel);
  const exposed = all.filter((r) => r.anonRead || r.anonWrite || r.authRead || r.authWrite);

  let usage: DataApiSurface["usage"] = null;
  const u = a.dataApi?.usage;
  if (u) {
    const byName = new Map<string, { ok: number; denied: number; missing: number }>();
    for (const p of u) {
      const name = relationOfPath(p.path);
      if (!name) continue;
      const cur = byName.get(name) ?? { ok: 0, denied: 0, missing: 0 };
      cur.ok += p.ok;
      cur.denied += p.denied;
      cur.missing += p.missing;
      byName.set(name, cur);
    }
    const known = new Set(all.map((r) => r.name));
    const unused = exposed.filter((r) => (byName.get(r.name)?.ok ?? 0) === 0);
    const probedExisting: string[] = [];
    const probedMissing: string[] = [];
    for (const [name, c] of byName) {
      if (c.ok > 0) continue;
      if (known.has(name) && c.denied > 0) probedExisting.push(name);
      else if (!known.has(name) && c.missing > 0) probedMissing.push(name);
    }
    usage = {
      days: a.dataApi?.days ?? 0,
      unused,
      probedExisting: probedExisting.sort(),
      probedMissing: probedMissing.sort(),
    };
  }
  return { schemas, schemasKnown, exposed, usage };
}

const list = (names: string[], cap: number) =>
  names.length > cap
    ? `${names.slice(0, cap).join(", ")} and ${names.length - cap} more`
    : names.join(", ");

/** The three Data API findings (see the module comment). */
export function dataApiFindings(a: Analysis): Finding[] {
  const s = dataApiSurface(a);
  if (!s?.exposed.length) return [];
  const out: Finding[] = [];
  const q = (r: ExposedRelation) => `${r.schema}.${r.name}`;
  const schemasNote = s.schemasKnown
    ? `exposed schemas: ${s.schemas.join(", ")}`
    : `exposed schemas assumed to be Supabase's default (${s.schemas.join(", ")}); the project's PostgREST config was not read`;
  const anonRead = s.exposed.filter((r) => r.anonRead).length;
  const anonWrite = s.exposed.filter((r) => r.anonWrite).length;
  const noRls = s.exposed.filter((r) => !r.rls && (r.kind === "r" || r.kind === "p")).length;
  out.push({
    severity: "low",
    category: "Security",
    title: `${s.exposed.length} ${s.exposed.length === 1 ? "relation is" : "relations are"} reachable through the Data API (${anonRead} readable by anon)`,
    anchor: "#seccfg",
    evidence: `${schemasNote}. anon can read ${anonRead} and write ${anonWrite}; authenticated can reach ${s.exposed.filter((r) => r.authRead || r.authWrite).length}; ${noRls} of the tables have RLS off. ${list(s.exposed.map(q), 15)}.`,
    ...meta("data_api_exposed_surface"),
  });
  if (s.usage) {
    const served = (a.dataApi?.usage ?? []).reduce((n, p) => n + p.ok, 0);
    const u = s.usage.unused;
    if (u.length) {
      out.push({
        severity: "low",
        category: "Security",
        title:
          served === 0
            ? `No successful Data API request in ${s.usage.days} days, yet ${s.exposed.length} ${s.exposed.length === 1 ? "relation is" : "relations are"} exposed`
            : `${u.length} of ${s.exposed.length} exposed relations served no successful Data API request in ${s.usage.days} days`,
        anchor: "#seccfg",
        evidence: `${list(u.map(q), 20)}. Counted from edge_logs requests under /rest/v1/ with a status below 400, any key (service_role included); GraphQL (/graphql/v1) and direct database connections are not counted, and a plan that keeps fewer than ${s.usage.days} days of logs reads its older days as empty.`,
        ...meta("data_api_exposed_unused"),
      });
    }
    const probed = s.usage.probedExisting.length + s.usage.probedMissing.length;
    if (probed >= THRESHOLDS.dataApiProbeMinNames) {
      out.push({
        severity: "low",
        category: "Security",
        title: `${probed} table names requested through the Data API got only error answers (${s.usage.probedExisting.length} of them exist)`,
        anchor: "#seccfg",
        evidence: `Over ${s.usage.days} days. Exist (answered 401/403, which tells the caller the name exists): ${list(s.usage.probedExisting, 15) || "none"}. Do not exist (404): ${list(s.usage.probedMissing, 15) || "none"}. A 401 for a name that is not in the database is a failed key and is not counted.`,
        ...meta("data_api_name_probes"),
      });
    }
  }
  return out;
}
