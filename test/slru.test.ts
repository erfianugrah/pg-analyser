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

function make(
  slru: SqlRow[],
  extra: {
    settings?: SqlRow[];
    mxid?: SqlRow[];
    fkParents?: SqlRow[];
    tableStatsResetAge?: string | null;
  } = {},
): Analysis {
  return {
    meta: { collectedAt: COLLECTED },
    sql: {
      slru,
      pgSettings: extra.settings ?? [],
      multixactWraparound: extra.mxid ?? [],
      fkParentUpdates: extra.fkParents ?? [],
      tableStatsResetAge: extra.tableStatsResetAge ?? null,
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

  test("the card names the pattern and the buffer-size route without calling it unavailable", () => {
    const f = multixactSlruFinding(make(MED));
    const text = `${f?.remediation} ${f?.whyItMatters}`;
    expect(text).toContain("FOR KEY SHARE");
    expect(text).toContain("multixact_member_buffers");
    expect(text).toMatch(/ask (the provider|support)/i);
    expect(text).not.toMatch(/not (user-)?(settable|available)|cannot be changed/i);
    expect(f?.docUrl).toContain("postgresql.org/docs/current/");
  });

  test("the pattern is a share-locked row that is also UPDATEd, from a lab reproduction", () => {
    const f = multixactSlruFinding(make(MED));
    const why = f?.whyItMatters ?? "";
    const fix = f?.remediation ?? "";
    expect(why).toContain("measured in a lab reproduction");
    expect(fix).toContain("measured in a lab reproduction");
    // names the pattern, not MultiXact creation alone
    expect(why).toMatch(/share-lock/);
    expect(why).toMatch(/also UPDATEd|UPDATE of (that|the) (parent )?row/i);
    expect(why).toContain("LWLock:BufferContent");
    expect(why).toContain("between 32 and 64");
    // creating MultiXacts alone was cheap
    expect(why).toMatch(/cheap/);
    // no internal links or ticket references in a public card
    expect(`${why} ${fix}`).not.toMatch(/https?:\/\/|supabase-lab|work-[a-z-]+#\d+/i);
  });

  test("savepoints are not named as a cause: one MultiXact per locking transaction either way", () => {
    const f = multixactSlruFinding(make(MED));
    const fix = f?.remediation ?? "";
    const why = f?.whyItMatters ?? "";
    expect(fix).not.toMatch(/savepoint|exception block/i);
    // the card says so, so a savepoint-heavy codebase is not chased
    expect(why).toMatch(/savepoints? (do|did) not (create|add)[^.]*MultiXact/i);
  });

  test("the mitigations that worked, and that a bigger cache recovered only a minority", () => {
    const fix = multixactSlruFinding(make(MED))?.remediation ?? "";
    // side table, more parent rows, no foreign key: each roughly halved batch time
    expect(fix).toMatch(/side table/i);
    expect(fix).toMatch(/more parent rows|spread/i);
    expect(fix).toMatch(/drop the foreign key|without the foreign key|no foreign key/i);
    expect(fix).toMatch(/roughly halving|roughly halved|about half/i);
    // updating less often was not enough at 64 clients
    expect(fix).toMatch(/(1|one) (UPDATE|transaction) in 100/i);
    // buffers: reads gone in 15 of 15 runs, 15 to 20% of the median latency back
    expect(fix).toContain("15 of 15");
    expect(fix).toMatch(/15 to 20%/);
    expect(fix).toMatch(/server start|server-start/);
    expect(fix).toMatch(/partial|minority/);
  });
});

describe("FK parents that are also UPDATEd (candidates)", () => {
  const accounts: SqlRow = {
    table: "app.accounts",
    child_tables: 3,
    updates: 1_200_000,
    hot_updates: 900_000,
    live_rows: 5_000,
  };
  const users: SqlRow = {
    table: "app.users",
    child_tables: 1,
    updates: 600_000,
    hot_updates: 0,
    live_rows: 90_000,
  };
  const quiet: SqlRow = {
    table: "app.plans",
    child_tables: 2,
    updates: 4_000, // 400 a day over 10 days: under the 1,000 a day line
    hot_updates: 0,
    live_rows: 12,
  };
  const win = { tableStatsResetAge: "10 days 00:00:00" };

  test("lists FK parents by update rate, worst first, as candidates and not a diagnosis", () => {
    const f = multixactSlruFinding(make(MED, { fkParents: [users, accounts, quiet], ...win }));
    const ev = f?.evidence ?? "";
    expect(ev).toContain("Candidates, not a diagnosis");
    expect(ev).toContain("app.accounts (referenced by 3 tables; 1.2M updates, 120k a day)");
    expect(ev).toContain("app.users (referenced by 1 table; 600k updates, 60k a day)");
    expect(ev.indexOf("app.accounts")).toBeLessThan(ev.indexOf("app.users"));
    expect(ev).toContain("~10.0d table-counter window");
    // under the per-day floor
    expect(ev).not.toContain("app.plans");
    // says what it cannot tell
    expect(ev).toMatch(/cannot say whether these UPDATEs hit the rows the foreign keys lock/);
    expect(ev).not.toMatch(/caused by|because/i);
  });

  test("an unknown counter window lists cumulative updates only, with no rate", () => {
    const f = multixactSlruFinding(
      make(MED, { fkParents: [accounts, quiet], tableStatsResetAge: null }),
    );
    const ev = f?.evidence ?? "";
    expect(ev).toContain("app.accounts (referenced by 3 tables; 1.2M updates)");
    expect(ev).toContain("no known reset date");
    expect(ev).not.toContain("a day)");
  });

  test("caps the list at five tables and counts the rest", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      ...accounts,
      table: `app.t${i}`,
      updates: 1_000_000 - i * 1_000,
    }));
    const ev = multixactSlruFinding(make(MED, { fkParents: many, ...win }))?.evidence ?? "";
    expect(ev).toContain("app.t0");
    expect(ev).toContain("app.t4");
    expect(ev).not.toContain("app.t5");
    expect(ev).toContain("3 more");
  });

  test("no candidate adds no line; an analysis without the plane is unchanged", () => {
    const none = multixactSlruFinding(make(MED, { fkParents: [quiet], ...win }));
    expect(none?.evidence).not.toContain("Candidates");
    const bare = multixactSlruFinding({
      meta: { collectedAt: COLLECTED },
      sql: { slru: MED, pgSettings: [], multixactWraparound: [] },
    } as unknown as Analysis);
    expect(bare?.evidence).not.toContain("Candidates");
    expect(bare?.severity).toBe("med");
  });

  test("candidates never change the severity", () => {
    const base = multixactSlruFinding(make(MED))?.severity;
    const withCand = multixactSlruFinding(make(MED, { fkParents: [accounts], ...win }))?.severity;
    expect(withCand).toBe(base);
  });
});
