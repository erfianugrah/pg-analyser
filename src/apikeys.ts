import { ProjectApiKeys } from "./schemas.ts";

export interface ProjectApiKey {
  name: string;
  api_key: string;
}

/** Management API masks secret keys unless reveal=true is explicit. */
export function apiKeysPath(ref: string): string {
  return `/v1/projects/${ref}/api-keys?reveal=true`;
}

/** Prefer the metrics-only secret; keep legacy projects working. */
export function metricsSecretKey(keys: ProjectApiKey[]): string | undefined {
  return (
    keys.find((k) => k.name === "monitoring_metrics")?.api_key ??
    keys.find((k) => k.name === "service_role")?.api_key
  );
}

/**
 * Validate the api-keys response. The body holds revealed secrets, so a bad
 * shape raises a fixed message - never the zod issue values or the body.
 */
export function parseApiKeys(body: unknown): ProjectApiKey[] {
  const r = ProjectApiKeys.safeParse(body);
  if (!r.success) throw new Error("unexpected api-keys response shape (expected an array)");
  return r.data.flatMap((k) =>
    typeof k.api_key === "string" ? [{ name: k.name, api_key: k.api_key }] : [],
  );
}
