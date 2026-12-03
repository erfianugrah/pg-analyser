import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseFlags } from "../src/index.ts";

// The flag parser must fail loud when a value-taking flag swallows the next
// FLAG as its value (e.g. `--db-config --amcheck` -> a file named "--amcheck"),
// instead of the confusing downstream ENOENT. These run the CLI for real; the
// guard fires during arg-parse, before any transport/DB work, so they are
// hermetic (no PAT, no network).
const ENTRY = join(import.meta.dir, "..", "src", "index.ts");

function run(args: string[]): { code: number; stderr: string; stdout: string } {
  const p = Bun.spawnSync(["bun", "run", ENTRY, ...args], {
    stderr: "pipe",
    stdout: "pipe",
    env: { ...process.env, SUPABASE_ACCESS_TOKEN: "" },
  });
  return { code: p.exitCode ?? -1, stderr: p.stderr.toString(), stdout: p.stdout.toString() };
}

describe("CLI help", () => {
  test("--org names the organization_id accepted by the filter", () => {
    const { code, stdout } = run(["--help"]);
    expect(code).toBe(0);
    expect(stdout).toContain("--org <organization_id>");
    expect(stdout).not.toContain("--org <slug>");
  });
});

describe("bench rate flag", () => {
  test("-R is accepted like --rate and shown in help", () => {
    expect(parseFlags(["bench", "-R", "250"]).rate).toBe(250);
    expect(parseFlags(["bench", "--rate", "250"]).rate).toBe(250);
    const { stdout } = run(["--help"]);
    expect(stdout).toContain("-R, --rate <n>");
  });
});

describe("flag value guard", () => {
  test("--db-config followed by another flag errors clearly (the reported bug)", () => {
    const { code, stderr } = run(["full", "--all", "--db-config", "--amcheck"]);
    expect(code).toBe(1);
    expect(stderr).toContain("--db-config expects a value, got '--amcheck'");
    // NOT the old confusing filesystem error.
    expect(stderr).not.toContain("ENOENT");
  });

  test("a value flag at the end of args errors with 'nothing'", () => {
    const { code, stderr } = run(["full", "--out"]);
    expect(code).toBe(1);
    expect(stderr).toContain("--out expects a value, got nothing");
  });

  test("--ref with no value errors instead of consuming the next flag", () => {
    const { code, stderr } = run(["analyze", "--ref", "--db-url"]);
    expect(code).toBe(1);
    expect(stderr).toContain("--ref expects a value, got '--db-url'");
  });

  test("--import still accepts '-' (stdin sentinel) as a value", () => {
    // '-' must NOT trip the guard; parsing proceeds (then narrate fails later
    // for unrelated reasons, but not with the flag-guard message).
    const { stderr } = run(["narrate", "somedir", "--import", "-"]);
    expect(stderr).not.toContain("--import expects a value");
  });
});

describe("--profile chaining", () => {
  test("space-separated files after one flag all chain (the reported bug)", () => {
    // `--profile a.json b.json` must load BOTH - the second file used to fall
    // through to positionals and get silently dropped.
    const f = parseFlags(["full", "--profile", "a.json", "b.json", "--amcheck"]);
    expect(f.profiles).toEqual(["a.json", "b.json"]);
    expect(f.amcheck).toBe(true);
    expect(f._).toEqual(["full"]);
  });

  test("greedy consumption stops at the next --flag", () => {
    const f = parseFlags(["full", "--profile", "a.json", "--interval", "7day"]);
    expect(f.profiles).toEqual(["a.json"]);
    expect(f.interval).toBe("7day");
  });

  test("repeating the flag still chains", () => {
    const f = parseFlags(["full", "--profile", "a.json", "--profile", "b.json"]);
    expect(f.profiles).toEqual(["a.json", "b.json"]);
  });

  test("comma/space-delimited within one quoted value splits", () => {
    expect(parseFlags(["full", "--profile", "a.json,b.json"]).profiles).toEqual([
      "a.json",
      "b.json",
    ]);
    expect(parseFlags(["full", "--profile", "a.json b.json"]).profiles).toEqual([
      "a.json",
      "b.json",
    ]);
  });

  test("--profile with no value still errors", () => {
    const { code, stderr } = run(["full", "--profile"]);
    expect(code).toBe(1);
    expect(stderr).toContain("--profile expects a value, got nothing");
  });
});

describe("--replica-db-url", () => {
  test("is repeatable and shown in help", () => {
    expect(
      parseFlags([
        "analyze",
        "--replica-db-url",
        "postgres://a/x",
        "--replica-db-url",
        "postgres://b/x",
      ]).replicaDbUrls,
    ).toEqual(["postgres://a/x", "postgres://b/x"]);
    expect(parseFlags(["analyze"]).replicaDbUrls).toEqual([]);
    expect(run(["--help"]).stdout).toContain("--replica-db-url <connstr>");
  });

  test("swallowing the next flag fails loud", () => {
    const { code, stderr } = run(["analyze", "--replica-db-url", "--ref"]);
    expect(code).toBe(1);
    expect(stderr).toContain("--replica-db-url expects a value, got '--ref'");
  });

  test("only analyze and a single-database full take it", () => {
    const a = run([
      "snapshot",
      "--ref",
      "abcdefghijklmnopqrst",
      "--replica-db-url",
      "postgres://u:p@h/d",
    ]);
    expect(a.code).toBe(1);
    expect(a.stderr).toContain("--replica-db-url applies to 'analyze' and 'full' only");
    expect(a.stderr).not.toContain("u:p@h");
    const b = run(["full", "--all", "--replica-db-url", "postgres://u:p@h/d"]);
    expect(b.code).toBe(1);
    expect(b.stderr).toContain("belongs to ONE primary");
  });
});
