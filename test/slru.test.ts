import { describe, expect, test } from "bun:test";
import type { Analysis, SqlRow } from "../src/schemas.ts";
import { multixactSlruFinding, slruKind } from "../src/slru.ts";
import { slruCaveat, slruWindowDays, windowDaysSince } from "../src/statswindow.ts";

const COLLECTED = "2026-12-03T06:00:00.000Z";
// 10 days of counters, and 2 days (under minStatsWindowDays = 7).
const RESET_10D = "2026-11-23 06:00:00.000000+00";
const RESET_2D = "2026-12-01 06:00:00.000000+00";

const row = (name: string, o: Partial<SqlRow> = {}): SqlRow => ({
  name,
  blks_hit: 1_000_000,
  blks_read: 0,
  blks_zeroed: 0,
  blks_written: 0,
  stats_reset: RESET_10D,
  ...o,
});

function make(slru: SqlRow[], extra: { settings?: SqlRow[]; mxid?: SqlRow[] } = {}): Analysis {
  return {
    meta: { collectedAt: COLLECTED },
    sql: {
      slru,
      pgSettings: extra.settings ?? [],
      multixactWraparound: extra.mxid ?? [],
    },
  } as unknown as Analysis;
}

// Shape of the real PG17 rows (names, columns) on a scratch cluster where a
// random-order lookup of 20,000 old MultiXacts gave member 57.2% and offset
// 46.4% misses; the volumes here are scaled to a 10-day window.
const MED = [
  row("multixact_member", {
    blks_hit: 25_000_000,
    blks_read: 30_000_000,
    blks_zeroed: 21_000,
  }),
  row("multixact_offset", { blks_hit: 40_000_000, blks_read: 20_000_000, blks_zeroed: 12_000 }),
  row("transaction", { blks_hit: 9_000_000_000, blks_read: 5, blks_zeroed: 100 }),
];

describe("slruKind", () => {
  test("PG15-16 CamelCase and PG17+ snake_case names both resolve", () => {
    expect(slruKind("MultiXactMember")).toBe("member");
    expect(slruKind("MultiXactOffset")).toBe("offset");
    expect(slruKind("multixact_member")).toBe("member");
    expect(slruKind("multixact_offset")).toBe("offset");
    expect(slruKind("Subtrans")).toBeNull();
    expect(slruKind("subtransaction")).toBeNull();
  });
});

describe("windowDaysSince", () => {
  test("a Postgres timestamptz text against collectedAt", () => {
    expect(windowDaysSince(RESET_10D, COLLECTED)).toBeCloseTo(10, 5);
    // 4 min 40.077761 s
    expect(windowDaysSince("2026-12-03 05:55:19.922239+00", COLLECTED)).toBeCloseTo(
      (4 * 60 + 40.077761) / 86400,
      7,
    );
  });
  test("null, unparseable or future resets give no window", () => {
    expect(windowDaysSince(null, COLLECTED)).toBeNull();
    expect(windowDaysSince("garbage", COLLECTED)).toBeNull();
    expect(windowDaysSince("2027-01-01 00:00:00+00", COLLECTED)).toBeNull();
  });
});

describe("slruWindowDays / slruCaveat", () => {
  test("the window is the shorter of the two MultiXact rows' own resets", () => {
    const a = make([
      row("multixact_member", { stats_reset: RESET_10D }),
      row("multixact_offset", { stats_reset: RESET_2D }),
      row("transaction", { stats_reset: "2026-12-03 05:00:00+00" }),
    ]);
    expect(slruWindowDays(a)).toBeCloseTo(2, 5);
    expect(slruCaveat(a)).toContain("pg_stat_slru has only accumulated for ~2.0d");
    expect(slruCaveat(make([row("multixact_member")]))).toBeNull();
  });
});

describe("multixactSlruFinding", () => {
  test("both caches missing heavily over 10 days is a med finding that names each cache", () => {
    const f = multixactSlruFinding(make(MED));
    expect(f?.heuristicId).toBe("multixact_slru_misses");
    expect(f?.severity).toBe("med");
    expect(f?.category).toBe("Performance");
    // member: 30M / 55M = 54.5% and 3.0M reads a day; the worse one leads the title
    expect(f?.title).toContain("multixact_member");
    expect(f?.title).toContain("54.5%");
    expect(f?.title).toContain("3.0M reads/day");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("multixact_member: 30,000,000 reads of 55,000,000 accesses (54.5% miss)");
    expect(ev).toContain("multixact_offset: 20,000,000 reads of 60,000,000 accesses (33.3% miss)");
    expect(ev).toContain("over the ~10.0d counter window");
    // creation rate derived from zeroed offset pages: 12,000 x 2,048 per 10 days
    expect(ev).toContain("12,000 offset pages zeroed");
    expect(ev).toContain("about 24.6M MultiXacts");
    // asserts no cause
    expect(ev).toContain("The counters do not say which");
    expect(ev).not.toMatch(/caused by|because/i);
  });

  test("a single cache over the bar is enough", () => {
    const a = make([
      row("multixact_member", { blks_hit: 10_000_000, blks_read: 0 }),
      row("multixact_offset", { blks_hit: 9_000_000, blks_read: 10_000_000 }),
    ]);
    const f = multixactSlruFinding(a);
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("multixact_offset");
  });

  test("5% and 100k reads a day is low; the line is inclusive", () => {
    const a = make([
      row("multixact_member", { blks_hit: 19_000_000, blks_read: 1_000_000 }), // 5.0%, 100k/day
      row("multixact_offset", { blks_hit: 10, blks_read: 0 }),
    ]);
    expect(multixactSlruFinding(a)?.severity).toBe("low");
  });

  test("a high ratio on a trickle, or a high volume at a low ratio, is nothing", () => {
    // 50% miss but 90k reads over 10 days = 9k a day
    expect(
      multixactSlruFinding(
        make([row("multixact_member", { blks_hit: 45_000, blks_read: 45_000 })]),
      ),
    ).toBeNull();
    // 4% miss on 50M reads over 10 days = 5M a day
    expect(
      multixactSlruFinding(
        make([row("multixact_offset", { blks_hit: 1_200_000_000, blks_read: 50_000_000 })]),
      ),
    ).toBeNull();
  });

  test("just under the med volume stays low", () => {
    const a = make([
      row("multixact_member", { blks_hit: 5_000_000, blks_read: 9_990_000 }), // 999k/day
    ]);
    expect(multixactSlruFinding(a)?.severity).toBe("low");
  });

  test("a counter window under the minimum caps med at low and carries the caveat", () => {
    const a = make(MED.map((r) => ({ ...r, stats_reset: RESET_2D })));
    const f = multixactSlruFinding(a);
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("Low confidence: pg_stat_slru has only accumulated for ~2.0d");
  });

  test("a sample under the read floor never qualifies, whatever the extrapolated rate", () => {
    // 5,000 reads in the last 5 minutes, all misses: 1.4M a day extrapolated
    const a = make([
      row("multixact_member", {
        blks_hit: 0,
        blks_read: 5_000,
        stats_reset: "2026-12-03 05:55:00+00",
      }),
    ]);
    expect(multixactSlruFinding(a)).toBeNull();
  });

  test("a window under an hour reads as minutes and says the rate uses a 1 h minimum", () => {
    // 34,159 reads of 59,776 in 34 minutes (the shape of a live run on PG 17.11)
    const a = make([
      row("multixact_member", {
        blks_hit: 25_617,
        blks_read: 34_159,
        stats_reset: "2026-12-03 05:26:00+00",
      }),
    ]);
    const f = multixactSlruFinding(a);
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain(
      "over the ~34min counter window (rate taken over a 1 h minimum window)",
    );
    expect(f?.evidence).toContain("pg_stat_slru has only accumulated for ~34min");
  });

  test("no stats_reset means no rate, so no finding", () => {
    const a = make([
      row("multixact_member", { blks_hit: 1, blks_read: 50_000_000, stats_reset: null }),
    ]);
    expect(multixactSlruFinding(a)).toBeNull();
  });

  test("absent plane, or no MultiXact rows, skips", () => {
    expect(multixactSlruFinding(make([]))).toBeNull();
    expect(
      multixactSlruFinding(make([row("transaction", { blks_hit: 1, blks_read: 9e9 })])),
    ).toBeNull();
    // an analysis.json from before the plane
    expect(multixactSlruFinding({ meta: {}, sql: {} } as unknown as Analysis)).toBeNull();
  });

  test("PG17+ cache sizes are quoted from pg_settings; PG16 says they are fixed", () => {
    const pg17 = multixactSlruFinding(
      make(MED, {
        settings: [
          { name: "server_version", setting: "17.6", unit: null },
          { name: "multixact_member_buffers", setting: "32", unit: "8kB" },
          { name: "multixact_offset_buffers", setting: "16", unit: "8kB" },
        ],
      }),
    );
    expect(pg17?.evidence).toContain(
      "multixact_member_buffers=32 and multixact_offset_buffers=16 (8 kB pages, server-start settings)",
    );
    const pg16 = multixactSlruFinding(
      make(MED, { settings: [{ name: "server_version", setting: "16.4", unit: null }] }),
    );
    expect(pg16?.evidence).toContain("fixed at 16 member and 8 offset pages");
    // version unknown and no setting rows: say nothing about sizes
    const unknown = multixactSlruFinding(make(MED));
    expect(unknown?.evidence).not.toContain("buffers");
    expect(unknown?.evidence).not.toContain("fixed at");
  });

  test("pairs the misses with the existing multixact age figure", () => {
    const withAge = multixactSlruFinding(
      make(MED, {
        mxid: [
          { table: "app.orders", mxid_age: 17_500_000, pct_wraparound: 0.9 },
          { table: "app.items", mxid_age: 2_000_000, pct_wraparound: 0.1 },
        ],
      }),
    );
    expect(withAge?.evidence).toContain(
      "oldest relminmxid age 17,500,000 (0.9% of the 2 billion ceiling",
    );
    expect(withAge?.evidence).toContain("multixact_wraparound");
    // the table name is not repeated here
    expect(withAge?.evidence).not.toContain("app.orders");
    expect(multixactSlruFinding(make(MED))?.evidence).toContain("no relminmxid age rows");
  });

  test("the card names the fan-in sources and the buffer-size route without calling it unavailable", () => {
    const f = multixactSlruFinding(make(MED));
    const text = `${f?.remediation} ${f?.whyItMatters}`;
    expect(text).toContain("FOR KEY SHARE");
    expect(text).toContain("SAVEPOINT");
    expect(text).toContain("multixact_member_buffers");
    expect(text).toMatch(/ask (the provider|support)/i);
    expect(text).not.toMatch(/not (user-)?(settable|available)|cannot be changed/i);
    expect(f?.docUrl).toContain("postgresql.org/docs/current/");
  });
});
