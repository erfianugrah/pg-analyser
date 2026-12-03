import { describe, expect, test } from "bun:test";
import { collationFinding, currentDbFlagged, parseCollationLog } from "../src/collation.ts";
import type { Analysis, SqlRow } from "../src/schemas.ts";
import { logGrepQuery, QUERIES } from "../src/sql.ts";

type Planes = {
  db?: SqlRow[];
  objects?: SqlRow[];
  indexes?: SqlRow[];
  log?: Analysis["sql"]["collationLog"];
  settings?: SqlRow[];
  amcheck?: SqlRow[];
};
const withPlanes = (p: Planes) =>
  ({
    errors: [],
    sql: {
      collationDb: p.db ?? [],
      collationObjects: p.objects ?? [],
      collationDefaultIndexes: p.indexes ?? [],
      collationLog: p.log ?? null,
      pgSettings: p.settings ?? [],
      amcheckIndex: p.amcheck ?? [],
    },
  }) as unknown as Analysis;

const cov = { method: "grep" as const, files: 2, bytesScanned: 1_000_000, truncated: false };

// Shapes captured from a postgres:17-bookworm container (glibc 2.36) after
// setting recorded versions to 2.31 / 152.0 with UPDATE on the catalogs.
const dbRow = (o: Partial<SqlRow> = {}): SqlRow => ({
  database: "app",
  is_current: true,
  provider: "c",
  locale: "en_US.utf8",
  recorded: "2.31",
  actual: "2.36",
  in_recovery: false,
  ...o,
});
const okDb = (database: string, o: Partial<SqlRow> = {}): SqlRow =>
  dbRow({ database, is_current: false, recorded: "2.36", actual: "2.36", ...o });
const template0 = okDb("template0", { recorded: null });

const idx = (index: string, o: Partial<SqlRow> = {}): SqlRow => ({
  index,
  table: "public.t",
  am: "btree",
  is_unique: false,
  bytes: 1_000_000,
  total: 4,
  total_btree: 4,
  total_unique: 1,
  ...o,
});

const obj = (o: Partial<SqlRow> = {}): SqlRow => ({
  collation: "pg_catalog.en_US",
  provider: "c",
  recorded: "2.31",
  actual: "2.36",
  indexes: 1,
  btree_indexes: 1,
  unique_indexes: 0,
  other_objects: 1,
  sample: "public.t_name_idx",
  total_mismatched: 1,
  total_with_dependents: 1,
  ...o,
});

describe("parseCollationLog", () => {
  // Verbatim from the postgres:17-bookworm server log (stderr format).
  const stderr = [
    '2026-12-03 05:48:08.018 UTC [131] WARNING:  database "app" has a collation version mismatch',
    "2026-12-03 05:48:08.018 UTC [131] DETAIL:  The database was created using collation version 2.31, but the operating system provides version 2.36.",
    '2026-12-03 05:48:08.071 UTC [138] WARNING:  database "app" has a collation version mismatch',
    "2026-12-03 05:48:08.071 UTC [138] DETAIL:  The database was created using collation version 2.31, but the operating system provides version 2.36.",
    '2026-12-04 01:00:00.000 UTC [200] WARNING:  collation "en_US" has version mismatch',
    "2026-12-04 01:00:00.000 UTC [200] DETAIL:  The collation in the database was created using version 2.31, but the operating system provides version 2.36.",
    '2026-12-04 01:00:00.001 UTC [200] WARNING:  collation "und-x-icu" has version mismatch',
    "2026-12-04 01:00:00.001 UTC [200] DETAIL:  The collation in the database was created using version 152.0, but the operating system provides version 153.120.",
  ].join("\n");

  test("counts connections and collation uses separately, with names, versions and days", () => {
    const s = parseCollationLog(stderr, cov);
    expect(s?.databaseWarnings).toBe(2);
    expect(s?.collationWarnings).toBe(2);
    expect(s?.noActualVersion).toBe(0);
    expect(s?.databases).toEqual([{ name: "app", count: 2 }]);
    expect(s?.collations.map((c) => c.name).sort()).toEqual(["en_US", "und-x-icu"]);
    expect(s?.firstDay).toBe("2026-12-03");
    expect(s?.lastDay).toBe("2026-12-04");
    expect(s?.versions).toContainEqual({ scope: "database", recorded: "2.31", actual: "2.36" });
    expect(s?.versions).toContainEqual({
      scope: "collation",
      recorded: "152.0",
      actual: "153.120",
    });
    expect(s?.versions.length).toBe(3);
    expect(s?.coverage).toEqual(cov);
  });

  test("a csvlog record carries message, detail and hint on one line (quotes doubled)", () => {
    const csv =
      '2026-12-03 05:48:13.465 UTC,"postgres","app",145,"[local]",abc.1,1,"idle",2026-12-03 05:48:13 UTC,3/0,0,WARNING,01000,"database ""app"" has a collation version mismatch","The database was created using collation version 2.31, but the operating system provides version 2.36.","Rebuild all objects in this database that use the default collation and run ALTER DATABASE app REFRESH COLLATION VERSION, or build PostgreSQL with the right library version.",,,,,,,"","client backend",,0';
    const s = parseCollationLog(csv, cov);
    expect(s?.databaseWarnings).toBe(1);
    expect(s?.databases).toEqual([{ name: "app", count: 1 }]);
    expect(s?.versions).toEqual([{ scope: "database", recorded: "2.31", actual: "2.36" }]);
    expect(s?.firstDay).toBe("2026-12-03");
  });

  test("a jsonlog record with escaped quotes parses too", () => {
    const json =
      '{"timestamp":"2026-12-03 05:48:13.465 UTC","user":"postgres","dbname":"app","pid":145,"error_severity":"WARNING","message":"collation \\"en_US\\" has version mismatch","detail":"The collation in the database was created using version 2.31, but the operating system provides version 2.36."}';
    const s = parseCollationLog(json, cov);
    expect(s?.collationWarnings).toBe(1);
    expect(s?.collations).toEqual([{ name: "en_US", count: 1 }]);
    expect(s?.versions).toEqual([{ scope: "collation", recorded: "2.31", actual: "2.36" }]);
  });

  test("the recorded-but-no-actual-version lines are counted on their own", () => {
    const s = parseCollationLog(
      [
        '2026-12-03 05:00:00.000 UTC [1] WARNING:  database "app" has no actual collation version, but a version was recorded',
        '2026-12-03 05:00:01.000 UTC [2] ERROR:  collation "fr-x-icu" has no actual version, but a version was recorded',
      ].join("\n"),
      cov,
    );
    expect(s?.noActualVersion).toBe(2);
    expect(s?.databaseWarnings).toBe(0);
    expect(s?.collationWarnings).toBe(0);
  });

  test("no matching line is null, and unrelated lines never count", () => {
    expect(parseCollationLog("", cov)).toBeNull();
    expect(
      parseCollationLog(
        "2026-12-03 05:00:00.000 UTC [1] LOG:  checkpoint complete\n2026-12-03 05:00:00.000 UTC [1] STATEMENT:  select 1 -- a collation version mismatch in a comment",
        cov,
      ),
    ).toBeNull();
  });

  test("keeps names and counts only: no log line or statement text survives", () => {
    const s = parseCollationLog(
      `${stderr}\n2026-12-03 05:48:08.018 UTC [131] STATEMENT:  select secret_value from vault`,
      cov,
    );
    expect(JSON.stringify(s)).not.toContain("secret_value");
    expect(JSON.stringify(s)).not.toContain("UTC [131]");
  });

  test("caps distinct names and version pairs", () => {
    const lines = Array.from(
      { length: 30 },
      (_, i) =>
        `2026-12-03 05:00:00.000 UTC [${i}] WARNING:  database "db${i}" has a collation version mismatch\n2026-12-03 05:00:00.000 UTC [${i}] DETAIL:  The database was created using collation version 2.${i}, but the operating system provides version 2.36.`,
    ).join("\n");
    const s = parseCollationLog(lines, cov);
    expect(s?.databaseWarnings).toBe(30);
    expect(s?.databases.length).toBeLessThanOrEqual(10);
    expect(s?.versions.length).toBeLessThanOrEqual(5);
  });
});

describe("collationFinding: SQL signals", () => {
  test("a clean server (templates untracked) is no finding", () => {
    const a = withPlanes({
      db: [dbRow({ recorded: "2.36" }), okDb("template1"), template0],
    });
    expect(collationFinding(a)).toBeNull();
  });

  test("planes absent (analysis.json from before them, or PG < 15) is no finding", () => {
    expect(collationFinding(withPlanes({}))).toBeNull();
  });

  test("current database mismatch with default-collation B-tree indexes is med and says verify, not corrupt", () => {
    const a = withPlanes({
      db: [dbRow(), okDb("postgres", { recorded: "2.31" }), template0],
      indexes: [
        idx("public.t_code_idx"),
        idx("public.t_email_key", { is_unique: true }),
        idx("public.t_email_lower"),
        idx("public.t_zzz"),
      ],
      settings: [{ name: "data_checksums", setting: "on", unit: "" }],
    });
    const f = collationFinding(a);
    expect(f?.heuristicId).toBe("collation_version_mismatch");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain('database "app"');
    expect(f?.title).toContain("verify with amcheck");
    expect(f?.title).not.toMatch(/corrupt/i);
    const ev = f?.evidence ?? "";
    expect(ev).toContain("recorded 2.31");
    expect(ev).toContain("2.36");
    expect(ev).toContain("4 B-tree indexes use the database default collation (1 unique)");
    expect(ev).toContain("public.t_code_idx");
    expect(ev).toContain("pg_index.indcollation");
    expect(ev).toContain("metadata-only");
    expect(ev).toContain("data_checksums is on.");
    expect(ev).toContain("amcheck");
  });

  test("a mismatch with no dependent text B-tree index is low", () => {
    const a = withPlanes({ db: [dbRow(), template0], indexes: [] });
    const f = collationFinding(a);
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("no text B-tree index");
  });

  test("a failed index plane is not read as 'nothing depends on it'", () => {
    const a = withPlanes({ db: [dbRow()], indexes: [] });
    (a as unknown as { errors: unknown[] }).errors = [
      { source: "sql:collationDefaultIndexes", message: "timeout" },
    ];
    const f = collationFinding(a);
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("could not be counted");
    expect(f?.title).not.toContain("no text B-tree index");
    expect(f?.evidence).toContain("could not be read");
    expect(f?.evidence).not.toContain("No index in this database uses");
  });

  test("a failed collation-object plane is said, and does not claim there are none", () => {
    const a = withPlanes({ db: [dbRow()], indexes: [idx("public.a")] });
    (a as unknown as { errors: unknown[] }).errors = [
      { source: "sql:collationObjects", message: "could not open collator" },
    ];
    const f = collationFinding(a);
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("collation-object plane could not be read");
  });

  test("a default-collation index list with only non-B-tree methods stays low", () => {
    const a = withPlanes({
      db: [dbRow()],
      indexes: [idx("public.t_trgm", { am: "gin", total: 1, total_btree: 0, total_unique: 0 })],
    });
    const f = collationFinding(a);
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("1 non-B-tree");
  });

  test("a mismatched collation object with B-tree dependents is med and names the collation and the fix", () => {
    const a = withPlanes({
      db: [dbRow({ recorded: "2.36" })],
      objects: [
        obj({
          indexes: 3,
          btree_indexes: 2,
          unique_indexes: 1,
          other_objects: 2,
          sample: "public.t_name_idx, public.t_name2",
        }),
      ],
    });
    const f = collationFinding(a);
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("1 collation");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("pg_catalog.en_US");
    expect(ev).toContain("libc");
    expect(ev).toContain("recorded 2.31");
    expect(ev).toContain("3 indexes (2 B-tree, 1 unique)");
    expect(ev).toContain("2 other object(s)");
    expect(ev).toContain("public.t_name_idx");
  });

  test("an ICU upgrade flags hundreds of collations: names the ones with dependents and counts the rest", () => {
    const a = withPlanes({
      db: [dbRow({ recorded: "2.36", provider: "i", locale: "und-x-icu" })],
      objects: [
        obj({
          collation: "pg_catalog.und-x-icu",
          provider: "i",
          recorded: "152.0",
          actual: "153.120",
          total_mismatched: 806,
          total_with_dependents: 1,
        }),
        obj({
          collation: "pg_catalog.fr-x-icu",
          provider: "i",
          indexes: 0,
          btree_indexes: 0,
          unique_indexes: 0,
          other_objects: 0,
          sample: "",
          total_mismatched: 806,
          total_with_dependents: 1,
        }),
      ],
    });
    const f = collationFinding(a);
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("806 collation object(s) differ");
    expect(f?.evidence).toContain("1 of them has dependent objects");
    expect(f?.evidence).not.toContain("fr-x-icu");
  });

  test("mismatched collations nothing depends on is low", () => {
    const a = withPlanes({
      db: [dbRow({ recorded: "2.36" })],
      objects: [
        obj({
          indexes: 0,
          btree_indexes: 0,
          unique_indexes: 0,
          other_objects: 0,
          sample: "",
          total_with_dependents: 0,
        }),
      ],
    });
    const f = collationFinding(a);
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("nothing in this database depends");
  });

  test("a mismatch only in another database cannot be counted from here: low, says to connect", () => {
    const a = withPlanes({
      db: [dbRow({ database: "postgres", recorded: "2.36" }), okDb("template1"), template0].concat([
        okDb("other", { recorded: "2.31" }),
      ]),
    });
    const f = collationFinding(a);
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("other database");
    expect(f?.evidence).toContain("connect to");
    expect(f?.evidence).toContain('"other"');
  });

  test("every tracked database differing (templates included) is said to fit one library change", () => {
    const a = withPlanes({
      db: [
        dbRow(),
        okDb("postgres", { recorded: "2.31" }),
        okDb("template1", { recorded: "2.31" }),
      ],
      indexes: [idx("public.a")],
    });
    expect(collationFinding(a)?.evidence).toContain("fits one library change");
  });

  test("a mismatched template1 is named for what it breaks, and is not offered as a database to connect to", () => {
    const a = withPlanes({
      db: [dbRow({ recorded: "2.36" }), okDb("template1", { recorded: "2.31" }), template0],
    });
    const f = collationFinding(a);
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("template1");
    expect(f?.title).not.toContain("other database");
    const ev = f?.evidence ?? "";
    expect(ev).toContain('template database "template1" has a collation version mismatch');
    expect(ev).toContain("TEMPLATE template0");
    expect(ev).not.toContain("connect to");
  });

  test("a standby is named: the recorded version came from the primary", () => {
    const a = withPlanes({
      db: [dbRow({ in_recovery: true })],
      indexes: [idx("public.a")],
    });
    const ev = collationFinding(a)?.evidence ?? "";
    expect(ev).toContain("standby");
    expect(ev).toContain("primary");
  });

  test("recorded but no OS version is a mismatch state of its own", () => {
    const a = withPlanes({ db: [dbRow({ actual: null })], indexes: [idx("public.a")] });
    const f = collationFinding(a);
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("provides no version");
  });

  test("amcheck hits already in this run are tied to it as a candidate cause, not a proven one", () => {
    const a = withPlanes({
      db: [dbRow()],
      indexes: [idx("public.a")],
      amcheck: [{ index: "public.a", message: "item order invariant violated" }],
    });
    const ev = collationFinding(a)?.evidence ?? "";
    expect(ev).toContain("1 amcheck hit");
    expect(ev).toContain("candidate");
  });

  test("currentDbFlagged reads only the connected database and ignores untracked rows", () => {
    expect(currentDbFlagged([dbRow()])).toBe(true);
    expect(currentDbFlagged([dbRow({ recorded: "2.36" })])).toBe(false);
    expect(currentDbFlagged([dbRow({ recorded: null })])).toBe(false);
    expect(currentDbFlagged([dbRow({ is_current: false })])).toBe(false);
    expect(currentDbFlagged([dbRow({ is_current: "t" })])).toBe(true);
  });
});

describe("collationFinding: server log", () => {
  const log = (o: Partial<NonNullable<Analysis["sql"]["collationLog"]>> = {}) => ({
    databaseWarnings: 400,
    collationWarnings: 12,
    noActualVersion: 0,
    databases: [{ name: "app", count: 400 }],
    collations: [{ name: "en_US", count: 12 }],
    versions: [{ scope: "database" as const, recorded: "2.31", actual: "2.36" }],
    firstDay: "2026-12-01",
    lastDay: "2026-12-03",
    coverage: cov,
    ...o,
  });

  test("log lines alongside a SQL mismatch are folded in and say they count connections", () => {
    const a = withPlanes({ db: [dbRow()], indexes: [idx("public.a")], log: log() });
    const f = collationFinding(a);
    expect(f?.severity).toBe("med");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("400 database-level");
    expect(ev).toContain("2026-12-01");
    expect(ev).toContain("every new connection");
    expect(ev).toContain("this tool's own");
    // 1,000,000 bytes scanned reads as MB, a small scan as KB (never "0 MB")
    expect(ev).toContain("1 MB of the uncompressed server log files");
    const small = collationFinding(
      withPlanes({
        db: [dbRow()],
        log: log({ coverage: { ...cov, bytesScanned: 47_167 } }),
      }),
    );
    expect(small?.evidence).toContain("47 KB of the uncompressed server log files");
  });

  test("a huge log count never raises the grade", () => {
    const a = withPlanes({
      db: [dbRow()],
      indexes: [],
      log: log({ databaseWarnings: 5_000_000 }),
    });
    expect(collationFinding(a)?.severity).toBe("low");
  });

  test("log-only (catalogs match now) is low and says the lines are older than the catalog state", () => {
    const a = withPlanes({
      db: [dbRow({ recorded: "2.36" }), template0],
      log: log(),
    });
    const f = collationFinding(a);
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("server log");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("match now");
    expect(ev).toContain("without a rebuild");
  });

  test("log-only on a server with no catalog comparison says so", () => {
    const a = withPlanes({ log: log() });
    const f = collationFinding(a);
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("catalog comparison is not available");
  });

  test("a recorded zero-line log scan adds nothing", () => {
    const a = withPlanes({
      db: [dbRow({ recorded: "2.36" })],
      log: log({
        databaseWarnings: 0,
        collationWarnings: 0,
        databases: [],
        collations: [],
        versions: [],
        firstDay: null,
        lastDay: null,
      }),
    });
    expect(collationFinding(a)).toBeNull();
  });
});

describe("collation SQL", () => {
  test("the database plane compares the recorded and the actual database version, templates included", () => {
    const q = QUERIES.collationDatabases;
    expect(q).toContain("datcollversion");
    expect(q).toContain("pg_database_collation_actual_version");
    expect(q).not.toMatch(/datallowconn/);
    expect(q).toContain("pg_is_in_recovery()");
  });

  test("the collation plane ignores a collation with no recorded version (PG17 reports one for 'default')", () => {
    const q = QUERIES.collationObjects;
    expect(q).toContain("collversion is not null");
    expect(q).toContain("pg_collation_actual_version");
    expect(q).toContain("pg_depend");
    expect(q).toContain("'pg_collation'::regclass");
  });

  test("the default-collation plane reads pg_index.indcollation for the default collation oid", () => {
    const q = QUERIES.collationDefaultIndexes;
    expect(q).toContain("indcollation");
    expect(q).toContain("100 = any");
    expect(q).toContain("'information_schema'");
  });

  test("the server-side log filter fetches the collation warning lines too", () => {
    const q = logGrepQuery("postgresql-2026-12-02.log", 0, 1000);
    expect(q).toContain("collation version mismatch");
    expect(q).toContain("has version mismatch");
    expect(q).toContain("database system is shut down");
  });
});
