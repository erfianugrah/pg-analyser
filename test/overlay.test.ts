import { describe, expect, test } from "bun:test";
import {
  assertOverlaySingleProject,
  HIDEABLE_SECTIONS,
  loadOverlay,
  OverlayFile,
} from "../src/overlay.ts";

// In-memory IO harness mirroring the loadBrand test style.
function harness(files: Record<string, string>) {
  return {
    readText: async (p: string) => {
      const v = files[p];
      if (v === undefined) throw new Error(`no such file ${p}`);
      return v;
    },
    exists: async (p: string) => p in files,
  };
}

describe("OverlayFile schema", () => {
  test("accepts hide + notes", () => {
    const o = OverlayFile.parse({ hide: ["outliers"], notes: { top: "hi" } });
    expect(o.hide).toEqual(["outliers"]);
    expect(o.notes?.top).toBe("hi");
  });
  test("rejects unknown top-level keys", () => {
    expect(() => OverlayFile.parse({ bogus: 1 })).toThrow();
  });
});

describe("loadOverlay", () => {
  const warns: string[] = [];
  const warn = (m: string) => warns.push(m);

  test("no ref and no file -> empty overlay", async () => {
    const o = await loadOverlay({ ...harness({}), warn });
    expect(o.hide.size).toBe(0);
    expect(o.notes).toEqual({});
  });

  test("explicit --overlay file wins over ref conventions", async () => {
    const io = harness({
      "/x/custom.json": JSON.stringify({ hide: ["calls"] }),
      "pg-analyser.overlays/abc.json": JSON.stringify({ hide: ["outliers"] }),
    });
    const o = await loadOverlay({ ref: "abc", file: "/x/custom.json", cwd: ".", ...io, warn });
    expect([...o.hide]).toEqual(["calls"]);
  });

  test("local ref convention beats global home path", async () => {
    const io = harness({
      "pg-analyser.overlays/abc.json": JSON.stringify({ hide: ["outliers"] }),
      "/home/u/.pg-analyser/overlays/abc.json": JSON.stringify({ hide: ["calls"] }),
    });
    const o = await loadOverlay({ ref: "abc", cwd: ".", home: "/home/u", ...io, warn });
    expect([...o.hide]).toEqual(["outliers"]);
  });

  test("unknown hide id is dropped with a warning", async () => {
    const local: string[] = [];
    const io = harness({
      "pg-analyser.overlays/abc.json": JSON.stringify({ hide: ["nope", "outliers"] }),
    });
    const o = await loadOverlay({ ref: "abc", cwd: ".", ...io, warn: (m) => local.push(m) });
    expect([...o.hide]).toEqual(["outliers"]);
    expect(local.some((m) => m.includes("nope"))).toBe(true);
  });

  test("PG_ANALYSER_OVERLAY env wins over ref conventions but loses to --overlay", async () => {
    const io = harness({
      "/x/flag.json": JSON.stringify({ hide: ["calls"] }),
      "/env/over.json": JSON.stringify({ hide: ["outliers"] }),
      "pg-analyser.overlays/abc.json": JSON.stringify({ hide: ["tables"] }),
    });
    // env beats the ref convention
    const viaEnv = await loadOverlay({
      ref: "abc",
      cwd: ".",
      env: { PG_ANALYSER_OVERLAY: "/env/over.json" },
      ...io,
      warn,
    });
    expect([...viaEnv.hide]).toEqual(["outliers"]);
    // explicit --overlay still beats env
    const viaFlag = await loadOverlay({
      ref: "abc",
      file: "/x/flag.json",
      cwd: ".",
      env: { PG_ANALYSER_OVERLAY: "/env/over.json" },
      ...io,
      warn,
    });
    expect([...viaFlag.hide]).toEqual(["calls"]);
  });

  test("falls through to the global home path when no local file exists", async () => {
    const io = harness({
      "/home/u/.pg-analyser/overlays/abc.json": JSON.stringify({ hide: ["calls"] }),
    });
    const o = await loadOverlay({ ref: "abc", cwd: ".", home: "/home/u", ...io, warn });
    expect([...o.hide]).toEqual(["calls"]);
  });

  test("unknown notes key is dropped with a warning; valid notes pass through", async () => {
    const local: string[] = [];
    const io = harness({
      "pg-analyser.overlays/abc.json": JSON.stringify({
        notes: { top: "hi", outliers: "cron", bogus: "x" },
      }),
    });
    const o = await loadOverlay({ ref: "abc", cwd: ".", ...io, warn: (m) => local.push(m) });
    expect(o.notes).toEqual({ top: "hi", outliers: "cron" });
    expect(local.some((m) => m.includes("bogus"))).toBe(true);
  });

  test("malformed JSON on the convention path warns and falls back to empty", async () => {
    const local: string[] = [];
    const io = harness({ "pg-analyser.overlays/abc.json": "{ not json" });
    const o = await loadOverlay({ ref: "abc", cwd: ".", ...io, warn: (m) => local.push(m) });
    expect(o.hide.size).toBe(0);
    expect(o.notes).toEqual({});
    expect(local.some((m) => m.includes("malformed"))).toBe(true);
  });

  test("malformed JSON on an explicit --overlay file throws (fail loud)", async () => {
    const io = harness({ "/x/bad.json": "{ not json" });
    expect(loadOverlay({ file: "/x/bad.json", ...io, warn })).rejects.toThrow();
  });

  test("HIDEABLE_SECTIONS contains the query sections", () => {
    expect(HIDEABLE_SECTIONS).toContain("outliers");
    expect(HIDEABLE_SECTIONS).toContain("calls");
  });
});

describe("assertOverlaySingleProject (--overlay <file> vs multi-project runs)", () => {
  const one = { all: false, refCount: 1, targetCount: 0, profileCount: 0 };

  test("no --overlay: any scope is fine", () => {
    expect(() =>
      assertOverlaySingleProject(undefined, { ...one, all: true, refCount: 5 }),
    ).not.toThrow();
  });

  test("a single project accepts --overlay", () => {
    expect(() => assertOverlaySingleProject("a.json", one)).not.toThrow();
    expect(() =>
      assertOverlaySingleProject("a.json", { ...one, refCount: 0, targetCount: 1 }),
    ).not.toThrow();
  });

  test.each([
    ["full --all", { ...one, all: true }],
    ["several refs", { ...one, refCount: 2 }],
    ["several db targets", { ...one, targetCount: 2 }],
    ["a profile sweep", { ...one, profileCount: 1 }],
  ])("%s with --overlay <file> is an error naming the per-ref convention", (_n, scope) => {
    expect(() => assertOverlaySingleProject("a.json", scope)).toThrow(
      /--overlay.*one project.*pg-analyser\.overlays/s,
    );
  });
});
