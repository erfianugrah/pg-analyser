import { describe, expect, test } from "bun:test";
import { apiKeysPath, metricsSecretKey, parseApiKeys } from "../src/apikeys.ts";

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

describe("parseApiKeys", () => {
  test("accepts the array shape, drops extra fields and keys without a string api_key", () => {
    expect(
      parseApiKeys([
        { name: "service_role", api_key: "legacy", id: "x", type: "legacy" },
        { name: "anon", api_key: null },
        { name: "pub" },
      ]),
    ).toEqual([{ name: "service_role", api_key: "legacy" }]);
  });

  test("a non-array body is a clear error that never echoes the body", () => {
    const secret = "sb_secret_DO_NOT_LEAK";
    for (const body of [{ error: secret }, secret, null]) {
      let msg = "";
      try {
        parseApiKeys(body);
      } catch (e) {
        msg = e instanceof Error ? e.message : String(e);
      }
      expect(msg).toContain("api-keys");
      expect(msg).not.toContain(secret);
    }
  });
});
