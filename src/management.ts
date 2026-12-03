import { z } from "zod";
import { apiKeysPath, parseApiKeys } from "./apikeys.ts";
import * as S from "./schemas.ts";
import type { Transport } from "./transport.ts";

/** Typed, zod-validated wrapper over the Management API surface we use. */
export class Management {
  constructor(private readonly t: Transport) {}

  async #json(path: string): Promise<unknown> {
    const res = await this.t.mgmt(path);
    if (!res.ok)
      throw new Error(`GET ${path} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }

  project(ref: string) {
    return this.#json(`/v1/projects/${ref}`).then((d) => S.Project.parse(d));
  }

  health(ref: string) {
    const svc = "db,pooler,auth,rest,storage,realtime";
    return this.#json(`/v1/projects/${ref}/health?services=${svc}`).then((d) =>
      S.HealthList.parse(d),
    );
  }

  disk(ref: string) {
    return this.#json(`/v1/projects/${ref}/config/disk`).then((d) => S.DiskConfig.parse(d));
  }

  diskUtil(ref: string) {
    return this.#json(`/v1/projects/${ref}/config/disk/util`).then((d) => S.DiskUtil.parse(d));
  }

  /** Grow-only disk autoscale policy (growth %, increment, ceiling). */
  diskAutoscale(ref: string) {
    return this.#json(`/v1/projects/${ref}/config/disk/autoscale`).then((d) =>
      S.DiskAutoscaleConfig.parse(d),
    );
  }

  pgConfig(ref: string) {
    return this.#json(`/v1/projects/${ref}/config/database/postgres`).then((d) =>
      S.PgConfig.parse(d),
    );
  }

  pooler(ref: string) {
    return this.#json(`/v1/projects/${ref}/config/database/pooler`).then((d) =>
      S.PoolerConfig.parse(d),
    );
  }

  backups(ref: string) {
    return this.#json(`/v1/projects/${ref}/database/backups`).then((d) => S.Backups.parse(d));
  }

  functions(ref: string) {
    return this.#json(`/v1/projects/${ref}/functions`).then((d) => S.EdgeFunctions.parse(d));
  }

  /** Per-function invocation stats (request/success/error counts, exec time). */
  functionStats(ref: string, functionId: string, interval = "1day") {
    return this.#json(
      `/v1/projects/${ref}/analytics/endpoints/functions.combined-stats?interval=${interval}&function_id=${functionId}`,
    ).then((d) => S.FunctionStatsResponse.parse(d));
  }

  buckets(ref: string) {
    return this.#json(`/v1/projects/${ref}/storage/buckets`).then((d) => S.StorageBuckets.parse(d));
  }

  /** All projects visible to the PAT (for org-wide iteration). */
  projects() {
    return this.#json(`/v1/projects`).then((d) => z.array(S.Project).parse(d));
  }

  /** All organizations visible to the PAT (for org-grouped `--all` output). */
  organizations() {
    return this.#json(`/v1/organizations`).then((d) => z.array(S.Organization).parse(d));
  }

  /** Org feature entitlements (e.g. instances.disk_modifications, read_replicas). */
  orgEntitlements(slug: string) {
    return this.#json(`/v1/organizations/${slug}/entitlements`).then((d) =>
      S.Entitlements.parse(d),
    );
  }

  upgrade(ref: string) {
    return this.#json(`/v1/projects/${ref}/upgrade/eligibility`).then((d) =>
      S.UpgradeEligibility.parse(d),
    );
  }

  /** GoTrue auth config (MFA / password policy / signup / anonymous / JWT TTL). */
  authConfig(ref: string) {
    return this.#json(`/v1/projects/${ref}/config/auth`).then((d) => S.AuthConfig.parse(d));
  }

  /** DB network restrictions (allowed CIDRs); empty = reachable from any IP. */
  networkRestrictions(ref: string) {
    return this.#json(`/v1/projects/${ref}/network-restrictions`).then((d) =>
      S.NetworkRestrictions.parse(d),
    );
  }

  /** SSL enforcement (whether unencrypted DB connections are refused). */
  sslEnforcement(ref: string) {
    return this.#json(`/v1/projects/${ref}/ssl-enforcement`).then((d) => S.SslEnforcement.parse(d));
  }

  advisors(ref: string, type: "performance" | "security") {
    return this.#json(`/v1/projects/${ref}/advisors/${type}`).then((d) =>
      S.AdvisorResponse.parse(d),
    );
  }

  apiCounts(ref: string, interval = "1day") {
    return this.#json(
      `/v1/projects/${ref}/analytics/endpoints/usage.api-counts?interval=${interval}`,
    ).then((d) => S.ApiCounts.parse(d).result);
  }

  /**
   * PostgREST config, reduced to the exposed schema list and the extra search
   * path. The endpoint also returns the project's legacy JWT secret: the schema
   * keeps only these two fields, so the secret is never held, stored or
   * rendered (work-pg-analyser#15). extraSearchPath is null when the response
   * does not carry the field (work-pg-analyser#63).
   */
  postgrestConfig(ref: string) {
    const list = (s: string) =>
      s
        .split(",")
        .map((x) => x.trim().replace(/^"(.*)"$/, "$1"))
        .filter(Boolean);
    return this.#json(`/v1/projects/${ref}/postgrest`).then((d) => {
      const c = S.PostgrestConfig.parse(d);
      return {
        schemas: list(c.db_schema),
        extraSearchPath: c.db_extra_search_path == null ? null : list(c.db_extra_search_path),
      };
    });
  }

  /**
   * One query against the unified logs endpoint for [start, end). The endpoint
   * caps a window at 24 hours, answers a query error as HTTP 200 with an
   * `error` field, and allows 10 requests a minute (lexicanum
   * supabase-management-api-logs-endpoint, traps 1, 5, 6).
   */
  async logsQuery(ref: string, sql: string, start: Date, end: Date): Promise<S.SqlRow[]> {
    const qs = new URLSearchParams({
      sql,
      iso_timestamp_start: start.toISOString(),
      iso_timestamp_end: end.toISOString(),
    });
    const d = S.LogsResponse.parse(
      await this.#json(`/v1/projects/${ref}/analytics/endpoints/logs?${qs}`),
    );
    if (d.error) throw new Error(`logs query error: ${JSON.stringify(d.error).slice(0, 200)}`);
    return d.result ?? [];
  }

  /** Project API keys (anon / service_role / ...). */
  async apiKeys(ref: string): Promise<Array<{ name: string; api_key: string }>> {
    return parseApiKeys(await this.#json(apiKeysPath(ref)));
  }

  /** Run a single read-only SQL statement as supabase_read_only_user. */
  async readOnlySql(ref: string, query: string): Promise<S.SqlRow[]> {
    const res = await this.t.mgmt(`/v1/projects/${ref}/database/query/read-only`, {
      method: "POST",
      body: JSON.stringify({ query }),
    });
    if (!res.ok)
      throw new Error(`read-only SQL -> ${res.status} ${(await res.text()).slice(0, 200)}`);
    return S.SqlRows.parse(await res.json());
  }
}
