import { z } from "zod";
import { apiKeysPath } from "./apikeys.ts";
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

  /** Project API keys (anon / service_role / ...). */
  async apiKeys(ref: string): Promise<Array<{ name: string; api_key: string }>> {
    return (await this.#json(apiKeysPath(ref))) as Array<{
      name: string;
      api_key: string;
    }>;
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
