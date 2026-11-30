import { describe, expect, test } from "bun:test";
import {
  collectSplinterLints,
  collectSplinterPerfLints,
  parseSplinterPerfLints,
  parseSplinterSecurityLints,
  SPLINTER_SQL,
  splinterSqlForPostgres,
} from "../src/splinter.ts";
import type { SqlRunner } from "../src/sqlrunner.ts";

// Splinter-shaped rows (the columns the lint SQL selects).
const perfLint = (name: string) => ({
  name,
  title: "Unused Index",
  level: "INFO",
  facing: "EXTERNAL",
  categories: ["PERFORMANCE"],
  description: "d",
  detail: "Index `x` is unused",
  remediation: "https://supabase.com/docs/guides/database/database-linter?lint=0005",
});
const secLint = (name: string) => ({ ...perfLint(name), categories: ["SECURITY"] });

describe("parseSplinterPerfLints", () => {
  test("keeps only PERFORMANCE lints and validates the Advisor shape", () => {
    const out = parseSplinterPerfLints([
      perfLint("unused_index"),
      secLint("auth_users_exposed"),
      perfLint("unindexed_foreign_keys"),
    ]);
    expect(out.map((l) => l.name)).toEqual(["unused_index", "unindexed_foreign_keys"]);
    expect(out[0]?.remediation).toContain("database-linter");
  });

  test("drops lints missing the PERFORMANCE category", () => {
    expect(
      parseSplinterPerfLints([secLint("a"), { ...perfLint("b"), categories: [] }]),
    ).toHaveLength(0);
  });

  test("throws on a shape it doesn't recognise (fail loud, not silent)", () => {
    expect(() => parseSplinterPerfLints([{ nope: 1 }])).toThrow();
  });
});

describe("collectSplinterPerfLints", () => {
  const withMulti = (sets: unknown[][]): SqlRunner => ({
    source: "superuser",
    run: async () => [],
    runMulti: async () => sets as never,
  });

  test("extracts the largest result set (the lint SELECT) and filters PERFORMANCE", async () => {
    // set local -> [], do-block -> [], lint SELECT -> the rows
    const runner = withMulti([
      [],
      [],
      [perfLint("unused_index"), secLint("x"), perfLint("no_primary_key")],
    ]);
    const out = await collectSplinterPerfLints(runner);
    expect(out.map((l) => l.name)).toEqual(["unused_index", "no_primary_key"]);
  });

  test("returns [] on a runner without multi-statement support (PAT tier)", async () => {
    const patRunner: SqlRunner = { source: "read-only", run: async () => [] };
    expect(await collectSplinterPerfLints(patRunner)).toEqual([]);
  });
});

describe("parseSplinterSecurityLints", () => {
  test("keeps only SECURITY lints (the no-PAT security-advisor path)", () => {
    const out = parseSplinterSecurityLints([
      perfLint("unused_index"),
      secLint("auth_users_exposed"),
      secLint("rls_disabled_in_public"),
    ]);
    expect(out.map((l) => l.name)).toEqual(["auth_users_exposed", "rls_disabled_in_public"]);
  });
});

describe("splinterSqlForPostgres", () => {
  test("guards role privilege checks without changing the vendored SQL", () => {
    const prepared = splinterSqlForPostgres();
    expect(prepared).toContain("pg_temp.splinter_has_table_privilege");
    expect(prepared).toContain("pg_temp.splinter_has_column_privilege");
    expect(prepared).toContain("pg_temp.splinter_has_function_privilege");
    expect(prepared).toContain("to_regrole(role_name) is null then false");
    expect(prepared).not.toContain("pg_catalog.has_table_privilege('anon'");
    expect(SPLINTER_SQL).not.toContain("pg_temp.splinter_");
  });

  test("no unguarded has_*_privilege call remains outside SQL comments when helpers are used", () => {
    const prepared = splinterSqlForPostgres();
    // Strip the helper preamble (its bodies legitimately call pg_catalog.has_*)
    // and every `-- ...` line comment, then no direct call may be left.
    const body = prepared.slice(prepared.indexOf(SPLINTER_SQL.slice(0, 200)));
    const code = body.replace(/--[^\n]*/g, "");
    expect(code).not.toMatch(/(?<!splinter_)\bhas_\w+_privilege\(/);
    expect(code).not.toMatch(/pg_catalog\.has_(table|column|function)_privilege\(/);
  });
});

describe("collectSplinterLints", () => {
  const withMulti = (sets: unknown[][]): SqlRunner => ({
    source: "superuser",
    run: async () => [],
    runMulti: async () => sets as never,
  });

  test("returns ALL lints (both categories) so a caller can fill both planes", async () => {
    const all = await collectSplinterLints(
      withMulti([[], [perfLint("unused_index"), secLint("auth_users_exposed")]]),
    );
    expect(all.map((l) => l.name)).toEqual(["unused_index", "auth_users_exposed"]);
    expect(all.filter((l) => l.categories?.includes("PERFORMANCE"))).toHaveLength(1);
    expect(all.filter((l) => l.categories?.includes("SECURITY"))).toHaveLength(1);
  });

  test("returns [] on a PAT-tier runner (no multi-statement)", async () => {
    expect(await collectSplinterLints({ source: "read-only", run: async () => [] })).toEqual([]);
  });
});

describe("collectSplinterLints role probe", () => {
  const recording = (probe: unknown[] | Error) => {
    const seen: string[] = [];
    const runner: SqlRunner = {
      source: "superuser",
      run: async (q) => {
        seen.push(q);
        if (probe instanceof Error) throw probe;
        return probe as never;
      },
      runMulti: async (q) => {
        seen.push(q);
        return [[perfLint("unused_index")]] as never;
      },
    };
    return { runner, seen };
  };

  test("all Supabase roles present: the vendored SQL runs unchanged (no pg_temp DDL)", async () => {
    const { runner, seen } = recording([{ anon: true, authenticated: true }]);
    await collectSplinterLints(runner);
    const multi = seen[seen.length - 1] as string;
    expect(multi).toBe(SPLINTER_SQL);
    expect(multi).not.toContain("pg_temp.");
  });

  test("a role absent: helpers are prepended", async () => {
    const { runner, seen } = recording([{ anon: false, authenticated: true }]);
    await collectSplinterLints(runner);
    expect(seen[seen.length - 1]).toBe(splinterSqlForPostgres());
  });

  test("probe fails or returns nothing: keep the guarded behaviour", async () => {
    for (const probe of [new Error("denied"), []] as const) {
      const { runner, seen } = recording(probe as never);
      await collectSplinterLints(runner);
      expect(seen[seen.length - 1]).toBe(splinterSqlForPostgres());
    }
  });
});
