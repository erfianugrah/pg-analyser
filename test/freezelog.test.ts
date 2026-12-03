import { describe, expect, test } from "bun:test";
import {
  type FreezeSummary,
  freezeLogFinding,
  parseFreezeLog,
  serverVersionNum,
  wrapWarnRemaining,
} from "../src/freezelog.ts";
import { THRESHOLDS } from "../src/heuristics.ts";
import { type Analysis, Analysis as AnalysisSchema } from "../src/schemas.ts";

describe("parseFreezeLog", () => {
  test("returns null for a log with no freeze evidence", () => {
    expect(parseFreezeLog("2026-08-01 03:14:15 UTC [1] LOG:  checkpoint complete")).toBeNull();
  });

  test("returns null for empty input", () => {
    expect(parseFreezeLog("")).toBeNull();
  });

  test("extracts the smallest must-be-vacuumed-within value", () => {
    const log = [
      '2026-08-01 04:00:01 UTC [1234] WARNING:  database "postgres" must be vacuumed within 39985967 transactions',
      '2026-08-02 04:00:02 UTC [1234] WARNING:  database "postgres" must be vacuumed within 21000000 transactions',
    ].join("\n");
    expect(parseFreezeLog(log)?.mustVacuumWithin).toBe(21000000);
  });

  test("counts the oldest-xmin warnings", () => {
    const log = [
      "2026-08-02 05:00:03 UTC [9999] WARNING:  oldest xmin is far in the past",
      "2026-08-02 05:05:04 UTC [9999] WARNING:  oldest xmin is far in the past",
    ].join("\n");
    expect(parseFreezeLog(log)?.oldestXminWarnings).toBe(2);
  });

  test("counts anti-wraparound vacuums and extracts relation names", () => {
    const log =
      '2026-08-02 06:00:04 UTC [8888] LOG:  automatic aggressive vacuum to prevent wraparound of table "postgres.public.events": index scans: 1';
    const r = parseFreezeLog(log);
    expect(r?.antiWraparoundVacuums).toBe(1);
    expect(r?.relations.join(" ")).toContain("public.events");
  });

  test("keeps a bounded sample of matching lines as evidence", () => {
    const log = [
      '2026-08-01 04:00:01 UTC [1234] WARNING:  database "postgres" must be vacuumed within 39985967 transactions',
      "2026-08-02 05:00:03 UTC [9999] WARNING:  oldest xmin is far in the past",
    ].join("\n");
    const r = parseFreezeLog(log);
    expect(Array.isArray(r?.samples)).toBe(true);
    expect((r?.samples ?? []).length).toBeGreaterThan(0);
  });

  test("does not blow up on a very large log and keeps samples bounded", () => {
    const big = `${Array.from({ length: 5000 }, (_, i) => `line ${i} LOG:  nothing`).join("\n")}
2026-08-01 04:00:01 UTC [1234] WARNING:  database "postgres" must be vacuumed within 21000000 transactions`;
    const r = parseFreezeLog(big);
    expect(r?.mustVacuumWithin).toBe(21000000);
    expect((r?.samples ?? []).length).toBeLessThanOrEqual(20);
  });
});

// Postgres renamed the two "far in the past" warnings in 16 (commit of
// vacuum_get_cutoffs, REL_16_STABLE vacuum.c); 14 and 15 carry the old wording.
// PG15 and earlier: vacuum_set_xid_limits. The xmin variant fires when the
// VACUUM cutoff is older than autovacuum_freeze_max_age, far short of the wrap
// limit, so it is a different signal from "must be vacuumed within".
const XMIN_PG15 = "oldest xmin is far in the past";
const XMIN_PG16 = "cutoff for removing and freezing tuples is far in the past";
const MXACT_PG15 = "oldest multixact is far in the past";
const MXACT_PG16 = "cutoff for freezing multixacts is far in the past";

const stderr = (msg: string, level = "WARNING") =>
  `2026-12-01 10:00:00.123 UTC [4242] ${level}:  ${msg}`;

// A standard 26-column csvlog row (PG14+): message is column 14, the query that
// triggered the warning sits in column 20 and must never reach the summary.
const csv = (msg: string, level = "WARNING", sqlstate = "01000") =>
  [
    "2026-12-01 10:00:00.123 UTC",
    '"postgres"',
    '"appdb"',
    "4242",
    '"10.1.2.3:5432"',
    "674c1b2a.1092",
    "3",
    '"VACUUM"',
    "2026-12-01 09:59:00 UTC",
    "5/12",
    "0",
    level,
    sqlstate,
    `"${msg.replaceAll('"', '""')}"`,
    "",
    '"Close open transactions soon to avoid wraparound problems."',
    "",
    "",
    "",
    '"VACUUM VERBOSE secret_table"',
    "",
    "",
    '"psql"',
    '"client backend"',
    "",
    "0",
  ].join(",");

describe("far-in-the-past warnings, both wordings", () => {
  test("PG15 and PG16+ xmin wording both count as xmin-cutoff warnings", () => {
    const r = parseFreezeLog([stderr(XMIN_PG15), stderr(XMIN_PG16), stderr(XMIN_PG16)].join("\n"));
    expect(r?.oldestXminWarnings).toBe(3);
    expect(r?.oldestMultixactWarnings).toBe(0);
  });

  test("PG15 and PG16+ multixact wording count separately from xmin", () => {
    const r = parseFreezeLog(
      [stderr(MXACT_PG15), stderr(MXACT_PG16), stderr(XMIN_PG16)].join("\n"),
    );
    expect(r?.oldestMultixactWarnings).toBe(2);
    expect(r?.oldestXminWarnings).toBe(1);
  });

  test("a multixact warning alone is evidence (the summary is not null)", () => {
    expect(parseFreezeLog(stderr(MXACT_PG16))?.oldestMultixactWarnings).toBe(1);
  });

  test("the old wording is not a multixact hit and vice versa", () => {
    const r = parseFreezeLog(stderr(XMIN_PG15));
    expect(r?.oldestMultixactWarnings).toBe(0);
    const m = parseFreezeLog(stderr(MXACT_PG15));
    expect(m?.oldestXminWarnings).toBe(0);
  });

  test("only WARNING lines count (a LOG line quoting the text is ignored)", () => {
    expect(parseFreezeLog(stderr(XMIN_PG16, "LOG"))).toBeNull();
    expect(parseFreezeLog(stderr(MXACT_PG16, "LOG"))).toBeNull();
  });

  test("csvlog rows parse: all four strings", () => {
    const log = [XMIN_PG15, XMIN_PG16, MXACT_PG15, MXACT_PG16].map((m) => csv(m)).join("\n");
    const r = parseFreezeLog(log);
    expect(r?.oldestXminWarnings).toBe(2);
    expect(r?.oldestMultixactWarnings).toBe(2);
  });

  test("csvlog multi-line hint rows do not double count or break the next row", () => {
    const row = csv(XMIN_PG16).replace(
      '"Close open transactions soon to avoid wraparound problems."',
      '"Close open transactions soon to avoid wraparound problems.\nYou might also need to commit or roll back old prepared transactions, or drop stale replication slots."',
    );
    const r = parseFreezeLog([row, csv(MXACT_PG16)].join("\n"));
    expect(r?.oldestXminWarnings).toBe(1);
    expect(r?.oldestMultixactWarnings).toBe(1);
  });

  test("a csvlog row keeps timestamp and message in samples, never the query or client address", () => {
    const r = parseFreezeLog(csv(XMIN_PG16));
    const joined = (r?.samples ?? []).join("\n");
    expect(joined).toContain("2026-12-01 10:00:00.123 UTC");
    expect(joined).toContain(XMIN_PG16);
    expect(joined).not.toContain("secret_table");
    expect(joined).not.toContain("10.1.2.3");
  });

  test("a csvlog row of another severity carrying the phrase is ignored", () => {
    expect(parseFreezeLog(csv(XMIN_PG16, "LOG", "00000"))).toBeNull();
  });
});

describe("must-vacuum warnings in csvlog and the sibling forms", () => {
  test("csvlog must-be-vacuumed-within (doubled quotes around the database name)", () => {
    const r = parseFreezeLog(
      [
        csv('database "appdb" must be vacuumed within 39985967 transactions'),
        csv('database "appdb" must be vacuumed within 21000000 transactions'),
      ].join("\n"),
    );
    expect(r?.mustVacuumWithin).toBe(21000000);
  });

  test("the database-OID form (name not resolvable) is read too", () => {
    const r = parseFreezeLog(
      stderr("database with OID 16384 must be vacuumed within 12000000 transactions"),
    );
    expect(r?.mustVacuumWithin).toBe(12000000);
  });

  test("multixact wrap warning (multixact.c wording) keeps the smallest remaining", () => {
    const r = parseFreezeLog(
      [
        stderr('database "appdb" must be vacuumed before 30000000 more MultiXactIds are used'),
        stderr('database "appdb" must be vacuumed before 1 more MultiXactId is used'),
        stderr("database with OID 5 must be vacuumed before 9000000 more MultiXactIds are used"),
      ].join("\n"),
    );
    expect(r?.mustVacuumMultixactsBefore).toBe(1);
    expect(r?.mustVacuumWithin).toBeNull();
  });
});

describe("bounded output", () => {
  test("relations are capped so a wide anti-wraparound sweep cannot bloat the report", () => {
    // Measured: one forced-autovacuum pass on a real cluster logged 320 lines
    // naming ~160 distinct relations.
    const log = Array.from(
      { length: 300 },
      (_, i) =>
        `2026-08-07 10:17:50 UTC [1] LOG:  automatic aggressive vacuum to prevent wraparound of table "db.public.t${i}": index scans: 0`,
    ).join("\n");
    const r = parseFreezeLog(log);
    expect(r?.antiWraparoundVacuums).toBe(300);
    expect((r?.relations ?? []).length).toBeLessThanOrEqual(20);
    expect((r?.samples ?? []).length).toBeLessThanOrEqual(20);
  });
});

// ---------------------------------------------------------------------------
// wraparound_log_warning grading (work-pg-analyser#51)
//
// Postgres logs two different things. "must be vacuumed within N transactions"
// is the wrap warning: varsup.c emits it only when the next XID is inside
// xidWarnLimit (wrapLimit - 40M on PG14-18, - 100M on PG19), so it is always
// the strongest evidence. "... is far in the past" (vacuum.c) fires when the
// VACUUM horizon is older than autovacuum_freeze_max_age: the horizon is held
// back, the wrap limit can still be 1.9 billion XIDs away. The finding grades
// the second kind by the freeze age the run measured.
// ---------------------------------------------------------------------------
const logOf = (o: Partial<FreezeSummary>): FreezeSummary => ({
  mustVacuumWithin: null,
  mustVacuumMultixactsBefore: null,
  oldestXminWarnings: 0,
  oldestMultixactWarnings: 0,
  antiWraparoundVacuums: 0,
  relations: [],
  samples: [],
  ...o,
});

const analysis = (freezeLog: FreezeSummary | null, sql: Record<string, unknown> = {}) =>
  ({
    sql: { freezeLog, txidWraparound: [], databaseFreezeAge: [], multixactWraparound: [], ...sql },
  }) as unknown as Analysis;

const holder = { type: "replication slot", name: "cdc_slot", age: 240_000_000 };
const SAMPLE =
  "2026-12-01 10:00:00.123 UTC WARNING:  cutoff for removing and freezing tuples is far in the past";

describe("freezeLogFinding", () => {
  test("no summary, or only anti-wraparound vacuum lines, gives no finding", () => {
    expect(freezeLogFinding(analysis(null), [], true)).toBeNull();
    expect(
      freezeLogFinding(analysis(logOf({ antiWraparoundVacuums: 3, relations: ["a"] })), [], true),
    ).toBeNull();
  });

  test("xid wrap warning is high and names the remaining transactions", () => {
    const f = freezeLogFinding(analysis(logOf({ mustVacuumWithin: 21_000_000 })), [], true);
    expect(f?.severity).toBe("high");
    expect(f?.title).toContain("must vacuum within 21,000,000 transactions");
    expect(f?.heuristicId).toBe("wraparound_log_warning");
  });

  test("multixact wrap warning is high", () => {
    const f = freezeLogFinding(
      analysis(logOf({ mustVacuumMultixactsBefore: 5_000_000 })),
      [],
      true,
    );
    expect(f?.severity).toBe("high");
    expect(f?.title).toContain("5,000,000 more MultiXactIds");
  });

  test("a wrap warning stays high even with a healthy measured age", () => {
    const f = freezeLogFinding(
      analysis(logOf({ mustVacuumWithin: 90_000_000 }), {
        databaseFreezeAge: [{ xid_age: 100_000_000, remaining: 2_046_483_648 }],
      }),
      [],
      true,
    );
    expect(f?.severity).toBe("high");
  });

  test("a wrap warning next to a measurement clear of the warn distance says the log is the older reading", () => {
    const clear = freezeLogFinding(
      analysis(logOf({ mustVacuumWithin: 21_000_000 }), {
        databaseFreezeAge: [{ xid_age: 100_000_000, remaining: 2_046_483_648 }],
      }),
      [],
      true,
    );
    expect(clear?.severity).toBe("high");
    expect(clear?.evidence).toContain("predates a recovery or names another database");
    const still = freezeLogFinding(
      analysis(logOf({ mustVacuumWithin: 21_000_000 }), {
        databaseFreezeAge: [{ xid_age: 2_125_000_000, remaining: 21_483_648 }],
      }),
      [],
      true,
    );
    expect(still?.evidence).not.toContain("predates a recovery");
  });

  test("cutoff warnings with a healthy measured age are med and the title states the signal", () => {
    const f = freezeLogFinding(
      analysis(logOf({ oldestXminWarnings: 12, samples: [SAMPLE] }), {
        databaseFreezeAge: [{ xid_age: 250_000_000, remaining: 1_896_483_648 }],
        txidWraparound: [{ table: "public.t", xid_age: 240_000_000, remaining: 1_906_483_648 }],
      }),
      [holder],
      true,
    );
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("VACUUM xmin cutoff held back");
    expect(f?.title).toContain("12 server-log warnings");
    expect(f?.title).not.toContain("immediate action");
    // The measured age, the holder already detected and the log line all appear.
    expect(f?.evidence).toContain("250,000,000");
    expect(f?.evidence).toContain("1,896,483,648");
    expect(f?.evidence).toContain("cdc_slot");
    expect(f?.evidence).toContain(SAMPLE);
  });

  test("cutoff warnings with no measured age stay med and say it was not measured", () => {
    const f = freezeLogFinding(analysis(logOf({ oldestXminWarnings: 1 })), [], true);
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("1 server-log warning)");
    expect(f?.evidence).toContain("not measured");
  });

  test("cutoff warnings go high only when the measured remaining is at the warn line", () => {
    const at = (remaining: number) =>
      freezeLogFinding(
        analysis(logOf({ oldestXminWarnings: 4 }), {
          databaseFreezeAge: [{ xid_age: 2_146_483_648 - remaining, remaining }],
        }),
        [],
        true,
      )?.severity;
    expect(at(THRESHOLDS.freezeWarnRemaining)).toBe("high");
    expect(at(THRESHOLDS.freezeWarnRemaining + 1)).toBe("med");
  });

  test("remaining is derived from the age when an older snapshot has no remaining column", () => {
    const f = freezeLogFinding(
      analysis(logOf({ oldestXminWarnings: 4 }), {
        txidWraparound: [{ table: "public.t", xid_age: 2_120_000_000 }],
      }),
      [],
      true,
    );
    expect(f?.severity).toBe("high");
  });

  test("a multixact cutoff warning is graded by the multixact age, not the xid age", () => {
    const tightXid = { databaseFreezeAge: [{ xid_age: 2_120_000_000, remaining: 26_483_648 }] };
    const calmMxid = {
      multixactWraparound: [{ table: "public.t", mxid_age: 300_000_000, remaining: 1_846_483_648 }],
    };
    const med = freezeLogFinding(
      analysis(logOf({ oldestMultixactWarnings: 2 }), { ...tightXid, ...calmMxid }),
      [],
      true,
    );
    expect(med?.severity).toBe("med");
    expect(med?.title).toContain("VACUUM multixact cutoff held back");
    const tightMxid = {
      multixactWraparound: [{ table: "public.t", mxid_age: 2_120_000_000, remaining: 26_483_648 }],
    };
    const high = freezeLogFinding(
      analysis(logOf({ oldestMultixactWarnings: 2 }), tightMxid),
      [],
      true,
    );
    expect(high?.severity).toBe("high");
  });

  test("an xmin warning is not escalated by a tight multixact age", () => {
    const f = freezeLogFinding(
      analysis(logOf({ oldestXminWarnings: 2 }), {
        databaseFreezeAge: [{ xid_age: 250_000_000, remaining: 1_896_483_648 }],
        multixactWraparound: [
          { table: "public.t", mxid_age: 2_120_000_000, remaining: 26_483_648 },
        ],
      }),
      [],
      true,
    );
    expect(f?.severity).toBe("med");
  });

  test("both kinds name both in the title", () => {
    const f = freezeLogFinding(
      analysis(logOf({ oldestXminWarnings: 2, oldestMultixactWarnings: 1 })),
      [],
      true,
    );
    expect(f?.title).toContain("xmin and multixact");
    expect(f?.title).toContain("3 server-log warnings");
  });

  test("evidence says what the warning means and does not call wraparound imminent", () => {
    const f = freezeLogFinding(analysis(logOf({ oldestXminWarnings: 2 })), [], true);
    expect(f?.evidence).toContain("autovacuum_freeze_max_age");
    expect(f?.evidence).toContain("once per VACUUM of each relation");
    expect(f?.evidence).not.toMatch(/imminent|immediately/i);
  });

  test("holder wording follows whether the holder queries ran", () => {
    const ran = freezeLogFinding(analysis(logOf({ oldestXminWarnings: 1 })), [], true);
    expect(ran?.evidence).toContain("No xmin holder older than");
    const skipped = freezeLogFinding(analysis(logOf({ oldestXminWarnings: 1 })), [], false);
    expect(skipped?.evidence).toContain("did not all run");
  });

  test("anti-wraparound vacuums logged are listed with their tables", () => {
    const f = freezeLogFinding(
      analysis(
        logOf({
          oldestXminWarnings: 1,
          antiWraparoundVacuums: 2,
          relations: ["db.public.a", "db.public.b"],
        }),
      ),
      [],
      true,
    );
    expect(f?.evidence).toContain("2 anti-wraparound vacuum(s)");
    expect(f?.evidence).toContain("db.public.a");
  });

  test("a snapshot stored before the new fields existed still grades", () => {
    const old = {
      mustVacuumWithin: null,
      oldestXminWarnings: 2,
      antiWraparoundVacuums: 0,
      relations: [],
      samples: [],
    } as unknown as FreezeSummary;
    const f = freezeLogFinding(analysis(old), [], true);
    expect(f?.severity).toBe("med");
    // And the stored shape still parses through the Analysis schema.
    const shape = (
      AnalysisSchema.shape.sql as unknown as {
        shape: { freezeLog: { parse(v: unknown): unknown } };
      }
    ).shape.freezeLog;
    expect(() => shape.parse(old)).not.toThrow();
    expect(() => shape.parse(logOf({ oldestMultixactWarnings: 1 }))).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// The wrap-warn distance is version-dependent (work-pg-analyser#60). Source,
// read 2026-12-03: REL_14..REL_18 varsup.c "xidWarnLimit = xidWrapLimit -
// 40000000" and multixact.c "multiWarnLimit = multiWrapLimit - 40000000";
// REL_19_STABLE the same two lines with 100000000.
// ---------------------------------------------------------------------------
const settings = (version: string) => ({
  pgSettings: [{ name: "server_version", setting: version }],
});

describe("wrap-warn distance by server version", () => {
  test("wrapWarnRemaining is 100M from PG19 and 40M below it or when unknown", () => {
    expect(wrapWarnRemaining(190000)).toBe(100_000_000);
    expect(wrapWarnRemaining(190001)).toBe(100_000_000);
    expect(wrapWarnRemaining(180000)).toBe(40_000_000);
    expect(wrapWarnRemaining(140000)).toBe(40_000_000);
    expect(wrapWarnRemaining(null)).toBe(40_000_000);
  });

  test("serverVersionNum reads the major from pgSettings server_version", () => {
    const of = (v: string | null) =>
      serverVersionNum(analysis(null, v === null ? {} : settings(v)));
    expect(of("19.0 (Debian 19.0-1.pgdg120+1)")).toBe(190000);
    expect(of("17.6")).toBe(170000);
    expect(of("19beta1")).toBe(190000);
    expect(of(null)).toBeNull();
    expect(of("")).toBeNull();
  });

  const cutoffAt80M = (version: string | null) =>
    freezeLogFinding(
      analysis(logOf({ oldestXminWarnings: 4 }), {
        ...(version === null ? {} : settings(version)),
        databaseFreezeAge: [{ xid_age: 2_146_483_648 - 80_000_000, remaining: 80_000_000 }],
      }),
      [],
      true,
    );

  test("a cutoff warning at 80M remaining is high on PG19 and med on PG17 or an unknown version", () => {
    expect(cutoffAt80M("19.0")?.severity).toBe("high");
    expect(cutoffAt80M("19.0")?.evidence).toContain("wrap-warn distance on PG19");
    expect(cutoffAt80M("17.6")?.severity).toBe("med");
    expect(cutoffAt80M(null)?.severity).toBe("med");
    expect(cutoffAt80M(null)?.evidence).toContain("server version was not collected");
  });

  test("a multixact cutoff warning at 80M remaining follows the same version split", () => {
    const at = (version: string) =>
      freezeLogFinding(
        analysis(logOf({ oldestMultixactWarnings: 2 }), {
          ...settings(version),
          multixactWraparound: [
            { table: "public.t", mxid_age: 2_066_483_648, remaining: 80_000_000 },
          ],
        }),
        [],
        true,
      )?.severity;
    expect(at("19.0")).toBe("high");
    expect(at("18.1")).toBe("med");
  });

  test("a logged wrap warning is clear of the distance at 80M remaining on PG17 but not on PG19", () => {
    const at = (version: string) =>
      freezeLogFinding(
        analysis(logOf({ mustVacuumWithin: 21_000_000 }), {
          ...settings(version),
          databaseFreezeAge: [{ xid_age: 2_066_483_648, remaining: 80_000_000 }],
        }),
        [],
        true,
      )?.evidence;
    expect(at("17.6")).toContain("predates a recovery or names another database");
    expect(at("19.0")).not.toContain("predates a recovery");
  });
});
