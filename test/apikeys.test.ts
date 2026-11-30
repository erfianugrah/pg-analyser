import { describe, expect, test } from "bun:test";
import { apiKeysPath, metricsSecretKey } from "../src/apikeys.ts";

describe("metrics API keys", () => {
  test("requests revealed secrets", () => {
    expect(apiKeysPath("myref")).toBe("/v1/projects/myref/api-keys?reveal=true");
  });

  test("prefers the dedicated metrics secret and falls back to legacy service_role", () => {
    expect(
      metricsSecretKey([
        { name: "service_role", api_key: "legacy" },
        { name: "monitoring_metrics", api_key: "dedicated" },
      ]),
    ).toBe("dedicated");
    expect(metricsSecretKey([{ name: "service_role", api_key: "legacy" }])).toBe("legacy");
    expect(metricsSecretKey([{ name: "anon", api_key: "anon" }])).toBeUndefined();
  });
});
