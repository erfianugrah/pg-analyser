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
