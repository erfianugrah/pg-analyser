import { describe, expect, test } from "bun:test";
import {
  CORRUPTION_FAMILIES,
  corruptionLogFindings,
  corruptionNameKeys,
  corruptionNamesQuery,
  nameCorruptionRelations,
  parseCorruptionLog,
  resolveCorruptionNames,
} from "../src/corruptionlog.ts";
import { deriveFindings } from "../src/findings.ts";
import { HEURISTICS } from "../src/heuristics.ts";
import { type Analysis, Analysis as AnalysisSchema } from "../src/schemas.ts";
import { CORRUPTION_LINE_PATTERN, logGrepQuery } from "../src/sql.ts";

/**
 * Every line below is real output captured on postgres:17-alpine (17.11,
 * data_checksums on) with the corruption injected by hand in a throwaway
 * container: a hinted-committed xmin whose pg_xact status was flipped to aborted
 * (VACUUM FREEZE), a random-bytes heap page, a zeroed btree page, a heap file
 * cut short under its index, a TOAST chunk removed with pg_surgery, a truncated
 * pg_xact segment. Only the user/db/host are the stock postgres/[local].
 */
const cov = { method: "grep" as const, files: 2, bytesScanned: 32_000_000, truncated: false };

// log_line_prefix '%m [%p] %e %u@%d ' (stderr, SQLSTATE in the prefix)
const ERR_XMIN =
  "2026-12-03 05:48:01.321 UTC [53] XX001 postgres@postgres ERROR:  uncommitted xmin 743 needs to be frozen";
const ERR_XMIN_CTX =
  '2026-12-03 05:48:01.321 UTC [53] XX001 postgres@postgres CONTEXT:  while scanning block 0 of relation "public.t6"';
const ERR_XMIN_STMT =
  "2026-12-03 05:48:01.321 UTC [53] XX001 postgres@postgres STATEMENT:  vacuum (freeze, verbose) t6";
const ERR_TOAST_UNEXPECTED =
  "2026-12-03 05:49:04.550 UTC [145] XX001 postgres@postgres ERROR:  unexpected chunk number 2 (expected 1) for toast value 16460 in pg_toast_16455";
const ERR_TOAST_MISSING =
  "2026-12-03 05:49:11.377 UTC [179] XX001 postgres@postgres ERROR:  missing chunk number 32 for toast value 16464 in pg_toast_16455";
const ERR_CHECKSUM =
  "2026-12-03 05:49:22.380 UTC [40] XX001 postgres@postgres WARNING:  page verification failed, calculated checksum 8440 but expected 51974";
const ERR_INVALID_PAGE =
  "2026-12-03 05:49:22.380 UTC [40] XX001 postgres@postgres ERROR:  invalid page in block 0 of relation base/5/16393";
const ERR_READ_BLOCKS =
  '2026-12-03 05:49:44.000 UTC [38] XX001 postgres@postgres ERROR:  could not read blocks 9..9 in file "base/5/16465": read only 0 of 8192 bytes';
const ERR_ZERO_PAGE =
  '2026-12-03 05:49:44.071 UTC [45] XX002 postgres@postgres ERROR:  index "t8_pkey" contains unexpected zero page at block 1';
const ERR_CLOG_FATAL =
  "2026-12-03 05:49:53.988 UTC [29] XX000 @ FATAL:  could not access status of transaction 759";

// csvlog (the sql_state_code is column 13, message column 14, context column 19)
const CSV_XMIN =
  '2026-12-03 05:48:01.321 UTC,"postgres","postgres",53,"[local]",6b110291.35,1,"VACUUM",2026-12-03 05:48:01 UTC,2/3,0,ERROR,XX001,"uncommitted xmin 743 needs to be frozen",,,,,"while scanning block 0 of relation ""public.t6""","vacuum (freeze, verbose) t6",,,"psql","client backend",,0';
const CSV_READ_BLOCKS =
  '2026-12-03 05:49:44.000 UTC,"postgres","postgres",38,"[local]",6b1102f7.26,1,"SELECT",2026-12-03 05:49:43 UTC,0/2,0,ERROR,XX001,"could not read blocks 9..9 in file ""base/5/16465"": read only 0 of 8192 bytes",,,,,,"set enable_seqscan=off; select * from t7 where id=40",,,"psql","client backend",,0';
const csvZeroPage = (app: string) =>
  `2026-12-03 05:49:44.185 UTC,"postgres","postgres",52,"[local]",6b1102f8.34,1,"SELECT",2026-12-03 05:49:44 UTC,2/2,0,ERROR,XX002,"index ""t8_pkey"" contains unexpected zero page at block 1",,"Please REINDEX it.",,,,"select bt_index_check('t8_pkey')",,,"${app}","client backend",,0`;

// jsonlog (PG 15+)
const JSON_ZERO_PAGE =
  '{"timestamp":"2026-12-03 05:49:44.071 UTC","user":"postgres","dbname":"postgres","pid":45,"remote_host":"[local]","session_id":"6b1102f8.2d","line_num":1,"ps":"SELECT","session_start":"2026-12-03 05:49:44 UTC","vxid":"1/2","txid":0,"error_severity":"ERROR","state_code":"XX002","message":"index \\"t8_pkey\\" contains unexpected zero page at block 1","hint":"Please REINDEX it.","statement":"set enable_seqscan=off; select * from t8 where id=5","application_name":"psql","backend_type":"client backend","query_id":0}';

// log_line_prefix '%m [%p] ' (the postgres docker image default): no SQLSTATE
const PLAIN_XMIN =
  "2026-12-03 05:48:01.321 UTC [53] ERROR:  uncommitted xmin 743 needs to be frozen";

describe("parseCorruptionLog: message families (stderr, SQLSTATE in the prefix)", () => {
  const cases: Array<[string, string, string, string | null]> = [
    ["uncommitted xmin", ERR_XMIN, "uncommitted_xmin", null],
    ["toast chunk out of order", ERR_TOAST_UNEXPECTED, "toast_chunk", "pg_toast_16455"],
    ["toast chunk missing", ERR_TOAST_MISSING, "toast_chunk", "pg_toast_16455"],
    ["checksum mismatch", ERR_CHECKSUM, "checksum", null],
    ["invalid page", ERR_INVALID_PAGE, "invalid_page", "base/5/16393"],
    ["short read", ERR_READ_BLOCKS, "block_read", "base/5/16465"],
    ["zero index page", ERR_ZERO_PAGE, "index_page", "t8_pkey"],
    ["clog access (FATAL, XX000)", ERR_CLOG_FATAL, "clog_access", null],
  ];
  for (const [name, line, family, relation] of cases) {
    test(`${name} -> ${family}`, () => {
      const s = parseCorruptionLog(line, cov);
      expect(s?.total).toBe(1);
      expect(s?.families.map((f) => f.id)).toEqual([family]);
      expect(s?.relations.map((r) => r.name) ?? []).toEqual(relation ? [relation] : []);
    });
  }

  test("every shipped family has a fixture above (a new family needs a real line)", () => {
    const covered = new Set(cases.map((c) => c[2]));
    const missing = CORRUPTION_FAMILIES.map((f) => f.id).filter(
      (id) => !covered.has(id) && id !== "xid_before_horizon" && id !== "other_code",
    );
    expect(missing).toEqual([]);
  });

  test("the SQLSTATE is read where the line carries it, and counted per code", () => {
    const s = parseCorruptionLog(
      [ERR_XMIN, ERR_TOAST_MISSING, ERR_ZERO_PAGE, ERR_CLOG_FATAL].join("\n"),
      cov,
    );
    expect(s?.codes).toEqual([
      { code: "XX001", count: 2 },
      { code: "XX000", count: 1 },
      { code: "XX002", count: 1 },
    ]);
  });

  test("without %e the message still counts and no code is recorded", () => {
    const s = parseCorruptionLog(PLAIN_XMIN, cov);
    expect(s?.total).toBe(1);
    expect(s?.codes).toEqual([]);
    expect(s?.families[0]?.id).toBe("uncommitted_xmin");
  });

  test("the PG 14 wording of the xmin message and the relfrozenxid family match", () => {
    const s = parseCorruptionLog(
      [
        "2026-12-02 01:00:00 UTC [1] ERROR:  uncommitted xmin 5 from before xid cutoff 9 needs to be frozen",
        "2026-12-02 01:00:01 UTC [1] ERROR:  found xmin 100 from before relfrozenxid 200",
        "2026-12-02 01:00:02 UTC [1] ERROR:  found xmax 100 from before relfrozenxid 200",
        "2026-12-02 01:00:03 UTC [1] ERROR:  found update xid 100 from before relfrozenxid 200",
        "2026-12-02 01:00:04 UTC [1] ERROR:  found multixact 100 from before relminmxid 200",
        "2026-12-02 01:00:05 UTC [1] ERROR:  multixact 100 contains update XID 5 from before relfrozenxid 200",
        "2026-12-02 01:00:06 UTC [1] ERROR:  multixact 100 from before multi freeze cutoff 200 found to be still running",
      ].join("\n"),
      cov,
    );
    expect(s?.families.map((f) => [f.id, f.count]).sort()).toEqual([
      ["uncommitted_xmin", 1],
      ["xid_before_horizon", 6],
    ]);
  });

  test("the PG 14-16 wording of the short read and the zeroing-out warning match", () => {
    const s = parseCorruptionLog(
      [
        '2026-12-02 01:00:00 UTC [1] ERROR:  could not read block 9 in file "base/5/16465": read only 0 of 8192 bytes',
        '2026-12-02 01:00:01 UTC [1] ERROR:  could not read block 9 in file "base/5/16465.1": Input/output error',
        "2026-12-02 01:00:02 UTC [1] WARNING:  invalid page in block 4 of relation base/5/16393; zeroing out page",
        '2026-12-02 01:00:03 UTC [1] ERROR:  index "t8_pkey" contains corrupted page at block 2',
        "2026-12-02 01:00:04 UTC [1] ERROR:  unexpected chunk size 1 (expected 1996) in chunk 5 of 33 for toast value 16464 in pg_toast_16455",
        "2026-12-02 01:00:05 UTC [1] ERROR:  unexpected chunk number 40 (out of range 0..32) for toast value 16464 in pg_toast_16455",
      ].join("\n"),
      cov,
    );
    expect(s?.families.map((f) => [f.id, f.count]).sort()).toEqual([
      ["block_read", 2],
      ["index_page", 1],
      ["invalid_page", 1],
      ["toast_chunk", 2],
    ]);
    // the zeroing-out suffix is not part of the relation, and a segment suffix is kept in the path
    expect(s?.relations.map((r) => r.name).sort()).toEqual([
      "base/5/16393",
      "base/5/16465",
      "base/5/16465.1",
      "pg_toast_16455",
      "t8_pkey",
    ]);
  });
});

describe("parseCorruptionLog: which lines count", () => {
  test("a STATEMENT line that quotes the message is not a hit, and its text is never kept", () => {
    const s = parseCorruptionLog(
      [
        ERR_XMIN,
        ERR_XMIN_STMT,
        "2026-12-03 06:00:00.000 UTC [60] XX001 postgres@postgres STATEMENT:  select 'ERROR:  uncommitted xmin 1 needs to be frozen' from secret_table",
      ].join("\n"),
      cov,
    );
    expect(s?.total).toBe(1);
    expect(JSON.stringify(s)).not.toContain("secret_table");
    expect(JSON.stringify(s)).not.toContain("vacuum (freeze");
  });

  test("XX000 is the default code of any ERROR without one: alone it is not corruption evidence", () => {
    expect(
      parseCorruptionLog(
        "2026-12-03 05:00:00.000 UTC [7] XX000 postgres@postgres ERROR:  cache lookup failed for type 12345",
        cov,
      ),
    ).toBeNull();
  });

  test("XX001/XX002 with a message outside the families counts as other_code, with no message kept", () => {
    const s = parseCorruptionLog(
      '2026-12-03 05:00:00.000 UTC [7] XX002 postgres@postgres ERROR:  index "i1" is not a btree with value secret-token-42',
      cov,
    );
    expect(s?.families.map((f) => [f.id, f.count])).toEqual([["other_code", 1]]);
    expect(JSON.stringify(s)).not.toContain("secret-token-42");
  });

  test("ordinary lines, LOG-level mentions and empty text are null", () => {
    expect(parseCorruptionLog("", cov)).toBeNull();
    expect(
      parseCorruptionLog(
        [
          "2026-12-03 05:00:00.000 UTC [7] LOG:  checkpoint complete: wrote 10 buffers",
          "2026-12-03 05:00:01.000 UTC [7] LOG:  something about invalid page in block 3 of relation x",
          "2026-12-03 05:00:02.000 UTC [7] ERROR:  canceling statement due to statement timeout",
        ].join("\n"),
        cov,
      ),
    ).toBeNull();
  });
});

describe("parseCorruptionLog: relation from the CONTEXT line", () => {
  test("stderr: the vacuum CONTEXT line of the same record names the table", () => {
    const s = parseCorruptionLog([ERR_XMIN, ERR_XMIN_CTX, ERR_XMIN_STMT].join("\n"), cov);
    expect(s?.relations).toEqual([{ name: "public.t6", count: 1 }]);
  });

  test("stderr: a CONTEXT line of another record is not attributed", () => {
    const other =
      '2026-12-03 05:50:00.000 UTC [77] XX001 postgres@postgres CONTEXT:  while scanning block 7 of relation "public.other"';
    const s = parseCorruptionLog([ERR_XMIN, other].join("\n"), cov);
    expect(s?.relations).toEqual([]);
  });

  test("a vacuum index context names the table, not the index", () => {
    const s = parseCorruptionLog(
      [
        "2026-12-03 05:48:01.321 UTC [53] ERROR:  uncommitted xmin 743 needs to be frozen",
        '2026-12-03 05:48:01.321 UTC [53] CONTEXT:  while vacuuming index "t6_idx" of relation "public.t6"',
      ].join("\n"),
      cov,
    );
    expect(s?.relations.map((r) => r.name)).toEqual(["public.t6"]);
  });

  test("csvlog: the context column of the same row", () => {
    const s = parseCorruptionLog(CSV_XMIN, cov);
    expect(s?.relations).toEqual([{ name: "public.t6", count: 1 }]);
    expect(s?.codes).toEqual([{ code: "XX001", count: 1 }]);
  });
});

describe("parseCorruptionLog: csvlog and jsonlog", () => {
  test("csvlog: the SQLSTATE column and the doubled quotes inside the message", () => {
    const s = parseCorruptionLog([CSV_READ_BLOCKS, csvZeroPage("web")].join("\n"), cov);
    expect(s?.families.map((f) => [f.id, f.count]).sort()).toEqual([
      ["block_read", 1],
      ["index_page", 1],
    ]);
    expect(s?.relations.map((r) => r.name).sort()).toEqual(["base/5/16465", "t8_pkey"]);
    expect(s?.codes).toEqual([
      { code: "XX001", count: 1 },
      { code: "XX002", count: 1 },
    ]);
  });

  test("the analyser's own sessions (its amcheck probes) are skipped by application_name", () => {
    const s = parseCorruptionLog([csvZeroPage("pg-analyser"), csvZeroPage("web")].join("\n"), cov);
    expect(s?.total).toBe(1);
    const own = parseCorruptionLog(
      JSON_ZERO_PAGE.replace('"application_name":"psql"', '"application_name":"pg-analyser"'),
      cov,
    );
    expect(own).toBeNull();
  });

  test("jsonlog: one object per line, the statement field is never read", () => {
    const s = parseCorruptionLog(JSON_ZERO_PAGE, cov);
    expect(s?.total).toBe(1);
    expect(s?.families[0]?.id).toBe("index_page");
    expect(s?.relations).toEqual([{ name: "t8_pkey", count: 1 }]);
    expect(JSON.stringify(s)).not.toContain("select * from t8");
    // a statement that quotes the message, with a clean message, is not a hit
    const quoting = JSON.stringify({
      timestamp: "2026-12-03 05:49:44.071 UTC",
      error_severity: "ERROR",
      state_code: "42P01",
      message: 'relation "x" does not exist',
      statement: "select 'uncommitted xmin 1 needs to be frozen'",
    });
    expect(parseCorruptionLog(quoting, cov)).toBeNull();
  });

  test("one event written to stderr, csvlog and jsonlog counts once", () => {
    const s = parseCorruptionLog(
      [
        '2026-12-03 05:49:44.071 UTC [45] XX002 postgres@postgres ERROR:  index "t8_pkey" contains unexpected zero page at block 1',
        '2026-12-03 05:49:44.071 UTC,"postgres","postgres",45,"[local]",6b1102f8.2d,1,"SELECT",2026-12-03 05:49:44 UTC,1/2,0,ERROR,XX002,"index ""t8_pkey"" contains unexpected zero page at block 1",,,,,,"select 1",,,"psql","client backend",,0',
        JSON_ZERO_PAGE,
      ].join("\n"),
      cov,
    );
    expect(s?.total).toBe(1);
  });

  test("the same message twice in one format is two events", () => {
    const s = parseCorruptionLog(`${JSON_ZERO_PAGE}\n${JSON_ZERO_PAGE}`, cov);
    expect(s?.total).toBe(2);
  });
});

describe("parseCorruptionLog: days, first and last, bounds", () => {
  test("counts per UTC day, newest first; a +08 timestamp is converted", () => {
    const s = parseCorruptionLog(
      [
        "2026-12-03 01:00:00.000 +08 [1] ERROR:  uncommitted xmin 1 needs to be frozen", // 2026-12-02 17:00 UTC
        "2026-12-02 23:00:00.000 UTC [1] ERROR:  uncommitted xmin 2 needs to be frozen",
        "2026-12-03 04:00:00.000 UTC [1] ERROR:  uncommitted xmin 3 needs to be frozen",
      ].join("\n"),
      cov,
    );
    expect(s?.days).toEqual([
      { day: "2026-12-03", count: 1 },
      { day: "2026-12-02", count: 2 },
    ]);
  });

  test("first and last per family, as UTC timestamps", () => {
    const s = parseCorruptionLog(
      [
        "2026-12-03 04:00:00.000 UTC [1] ERROR:  uncommitted xmin 3 needs to be frozen",
        "2026-12-02 23:00:05.000 UTC [1] ERROR:  uncommitted xmin 2 needs to be frozen",
        "2026-12-03 09:30:00.000 UTC [1] ERROR:  invalid page in block 1 of relation base/5/9",
      ].join("\n"),
      cov,
    );
    const x = s?.families.find((f) => f.id === "uncommitted_xmin");
    expect(x).toEqual({
      id: "uncommitted_xmin",
      count: 2,
      first: "2026-12-02 23:00:05",
      last: "2026-12-03 04:00:00",
    });
    expect(s?.families.map((f) => f.id)).toEqual(["uncommitted_xmin", "invalid_page"]);
  });

  test("a line with no timestamp counts under day 'unknown'", () => {
    const s = parseCorruptionLog("ERROR:  uncommitted xmin 3 needs to be frozen", cov);
    expect(s?.days).toEqual([{ day: "unknown", count: 1 }]);
    expect(s?.families[0]?.first).toBe("unknown");
  });

  test("thousands of lines on one table stay one relation row; distinct relations and days are capped", () => {
    const many = Array.from(
      { length: 3000 },
      (_, i) =>
        `2026-12-03 05:48:${String(i % 60).padStart(2, "0")}.${String(i % 1000).padStart(3, "0")} UTC [${i}] ERROR:  uncommitted xmin ${i} needs to be frozen\n2026-12-03 05:48:${String(i % 60).padStart(2, "0")}.${String(i % 1000).padStart(3, "0")} UTC [${i}] CONTEXT:  while scanning block ${i} of relation "public.hot"`,
    );
    const s = parseCorruptionLog(many.join("\n"), cov);
    expect(s?.total).toBe(3000);
    expect(s?.relations).toEqual([{ name: "public.hot", count: 3000 }]);

    const wide = Array.from(
      { length: 60 },
      (_, i) =>
        `2026-${String(1 + Math.floor(i / 28)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")} 05:00:00.000 UTC [1] ERROR:  invalid page in block 1 of relation base/5/${1000 + i}`,
    );
    const w = parseCorruptionLog(wide.join("\n"), cov);
    expect(w?.relations.length).toBe(20);
    expect(w?.days.length).toBeLessThanOrEqual(31);
    expect(w?.total).toBe(60);
  });
});

describe("the SQL filter", () => {
  const lines = [
    ERR_XMIN,
    ERR_XMIN_CTX,
    ERR_TOAST_UNEXPECTED,
    ERR_TOAST_MISSING,
    ERR_CHECKSUM,
    ERR_INVALID_PAGE,
    ERR_READ_BLOCKS,
    ERR_ZERO_PAGE,
    ERR_CLOG_FATAL,
    PLAIN_XMIN,
    CSV_XMIN,
    CSV_READ_BLOCKS,
    csvZeroPage("web"),
    JSON_ZERO_PAGE,
    "2026-12-02 01:00:00 UTC [1] ERROR:  uncommitted xmin 5 from before xid cutoff 9 needs to be frozen",
    "2026-12-02 01:00:01 UTC [1] ERROR:  found xmin 100 from before relfrozenxid 200",
    "2026-12-02 01:00:06 UTC [1] ERROR:  multixact 100 from before multi freeze cutoff 200 found to be still running",
    "2026-12-02 01:00:03 UTC [1] XX001 u@d ERROR:  something else entirely",
    '2026-12-02 01:00:03 UTC [1] CONTEXT:  while vacuuming index "i" of relation "public.t"',
  ];
  const re = new RegExp(CORRUPTION_LINE_PATTERN);

  test("passes every line the parser counts, and the vacuum CONTEXT line that names the table", () => {
    for (const l of lines) expect(re.test(l)).toBe(true);
  });

  test("lets ordinary log lines through no more than the patterns already there", () => {
    for (const l of [
      "2026-12-03 05:00:00.000 UTC [7] LOG:  checkpoint complete: wrote 10 buffers",
      "2026-12-03 05:00:00.000 UTC [7] ERROR:  canceling statement due to statement timeout",
      "2026-12-03 05:00:00.000 UTC [7] ERROR:  duplicate key value violates unique constraint",
    ])
      expect(re.test(l)).toBe(false);
  });

  test("is part of logGrepQuery, with no quote that would end the SQL literal early", () => {
    expect(CORRUPTION_LINE_PATTERN).not.toContain("'");
    expect(logGrepQuery("a.log", 0, 100)).toContain(CORRUPTION_LINE_PATTERN);
  });
});

describe("relation names for paths and TOAST tables", () => {
  const s = parseCorruptionLog(
    [
      ERR_INVALID_PAGE,
      ERR_INVALID_PAGE,
      ERR_READ_BLOCKS,
      ERR_TOAST_MISSING,
      ERR_ZERO_PAGE,
      '2026-12-03 05:00:00.000 UTC [1] ERROR:  could not read block 2 in file "pg_tblspc/16400/PG_17_202406281/5/16500": read only 0 of 8192 bytes',
      ERR_XMIN,
      ERR_XMIN_CTX,
    ].join("\n"),
    cov,
  )!;

  test("keys: the default-tablespace paths and the owner of each TOAST table", () => {
    expect(corruptionNameKeys(s)).toEqual({
      filenodes: [
        { db: 5, node: 16393 },
        { db: 5, node: 16465 },
      ],
      toastOids: [16455],
    });
  });

  test("resolved names replace the raw identifiers and keep them in brackets", () => {
    const r = resolveCorruptionNames(
      s,
      new Map([
        ["f:5:16393", "public.t1"],
        ["f:5:16465", "public.t7"],
        ["t:16455", "public.t4"],
      ]),
    );
    const names = r.relations.map((x) => x.name);
    expect(names).toContain("public.t1 (base/5/16393)");
    expect(names).toContain("public.t7 (base/5/16465)");
    expect(names).toContain("public.t4 (TOAST table pg_toast_16455)");
    // unresolved and already-named identifiers are left as they were
    expect(names).toContain("t8_pkey");
    expect(names).toContain("public.t6");
    expect(names.find((n) => n.includes("pg_tblspc"))).toBe(
      "pg_tblspc/16400/PG_17_202406281/5/16500",
    );
    // counts survive
    expect(r.relations.find((x) => x.name.startsWith("public.t1"))?.count).toBe(2);
  });
});

describe("nameCorruptionRelations (the catalog lookup collect.ts runs)", () => {
  const log = parseCorruptionLog(
    [ERR_INVALID_PAGE, ERR_TOAST_MISSING, ERR_ZERO_PAGE].join("\n"),
    cov,
  );

  test("the query reads pg_class in this database for the filenodes and TOAST owners found, nothing else", () => {
    const q = corruptionNamesQuery(corruptionNameKeys(log!));
    expect(q).toContain("relfilenode = any(array[16393]::oid[])");
    expect(q).toContain("c.oid = any(array[16455]::oid[])");
    expect(q).toContain("d.datname = current_database()");
    expect(q).not.toMatch(/\b(insert|update|delete|drop|alter|create)\b/i);
  });

  test("rows become schema.table (raw); a failed lookup is the caller's safe() to record", async () => {
    const runner = {
      run: async () => [
        { k: "f", id: "16393", db: "5", name: "public.t1" },
        { k: "t", id: "16455", db: "5", name: "public.t4" },
      ],
    };
    const r = await nameCorruptionRelations(runner, log);
    expect(r?.relations.map((x) => x.name).sort()).toEqual([
      "public.t1 (base/5/16393)",
      "public.t4 (TOAST table pg_toast_16455)",
      "t8_pkey",
    ]);
    await expect(
      nameCorruptionRelations({ run: async () => Promise.reject(new Error("boom")) }, log),
    ).rejects.toThrow("boom");
  });

  test("no query when nothing is resolvable, and none for an absent or empty plane", async () => {
    let calls = 0;
    const runner = {
      run: async () => {
        calls++;
        return [];
      },
    };
    const onlyIndex = parseCorruptionLog(ERR_ZERO_PAGE, cov);
    expect(await nameCorruptionRelations(runner, onlyIndex)).toBe(onlyIndex);
    expect(await nameCorruptionRelations(runner, null)).toBeNull();
    expect(calls).toBe(0);
  });
});

// Only the planes the finding reads.
const withLog = (corruptionLog: Analysis["sql"]["corruptionLog"]) =>
  ({ sql: { corruptionLog } }) as unknown as Analysis;

describe("corruptionLogFindings", () => {
  const incident = parseCorruptionLog(
    Array.from(
      { length: 4800 },
      (_, i) =>
        `2026-12-0${1 + (i % 3)} 03:${String(i % 60).padStart(2, "0")}:00.${String(i % 1000).padStart(3, "0")} UTC [${i}] XX001 postgres@postgres ERROR:  uncommitted xmin 743 needs to be frozen\n2026-12-0${1 + (i % 3)} 03:${String(i % 60).padStart(2, "0")}:00.${String(i % 1000).padStart(3, "0")} UTC [${i}] XX001 postgres@postgres CONTEXT:  while scanning block ${i % 40} of relation "public.events"`,
    ).join("\n"),
    cov,
  );

  test("any family is HIGH, the title states the signal, the evidence carries families, counts, dates and relations", () => {
    const [f, ...rest] = corruptionLogFindings(withLog(incident));
    expect(rest).toEqual([]);
    expect(f?.heuristicId).toBe("server_log_corruption_signature");
    expect(f?.severity).toBe("high");
    expect(f?.category).toBe("Capacity");
    expect(f?.title).toContain("4,800 data-integrity errors");
    expect(f?.title).toContain("3 days");
    expect(f?.title).toContain("uncommitted xmin");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("uncommitted xmin N needs to be frozen: 4,800");
    expect(ev).toContain("first 2026-12-01");
    expect(ev).toContain("last 2026-12-03");
    expect(ev).toContain("public.events (4,800)");
    expect(ev).toContain("XX001 4,800");
    expect(ev).toContain("32 MB");
    expect(ev).toContain("errors raised, not corrupted rows");
    expect(ev).not.toContain("secret");
  });

  test("a single line is still HIGH: the families are never routine", () => {
    const one = parseCorruptionLog(ERR_ZERO_PAGE, cov);
    expect(corruptionLogFindings(withLog(one))[0]?.severity).toBe("high");
  });

  test("a scan that found nothing, an absent plane and an old analysis give no finding", () => {
    expect(
      corruptionLogFindings(
        withLog({ total: 0, families: [], days: [], codes: [], relations: [], coverage: cov }),
      ),
    ).toEqual([]);
    expect(corruptionLogFindings(withLog(null))).toEqual([]);
  });

  test("a tail read says it saw only the newest tails", () => {
    const s = parseCorruptionLog(ERR_ZERO_PAGE, {
      method: "tail",
      files: 1,
      bytesScanned: 4_000_000,
    });
    expect(corruptionLogFindings(withLog(s))[0]?.evidence).toContain("newest tails");
  });

  test("a truncated scan says older lines are not counted", () => {
    const s = parseCorruptionLog(ERR_ZERO_PAGE, { ...cov, truncated: true });
    expect(corruptionLogFindings(withLog(s))[0]?.evidence).toContain("read budget");
  });

  test("the catalogue entry: stop and preserve, amcheck, escalate; no pg_surgery; amcheck caveat", () => {
    const h = HEURISTICS.server_log_corruption_signature;
    expect(h).toBeDefined();
    const r = h?.remediation ?? "";
    expect(r).toMatch(/backup/i);
    expect(r).toContain("verify_heapam");
    expect(r).toContain("bt_index_check");
    expect(r).toMatch(/support|provider/i);
    expect(JSON.stringify(h)).not.toContain("pg_surgery");
    expect(h?.howToVerify).toMatch(/cannot prove its absence/);
    expect(h?.howToVerify).toContain("pg_xact");
    // ASCII only (commit-safe)
    expect(/^[\x20-\x7e\n]*$/.test(JSON.stringify(h))).toBe(true);
  });
});

describe("integration", () => {
  const base = (): Analysis => emptyAnalysis();

  test("deriveFindings carries the finding when the plane is set", () => {
    const a = base();
    a.sql.corruptionLog = parseCorruptionLog(ERR_XMIN, cov);
    const f = deriveFindings(a).find((x) => x.heuristicId === "server_log_corruption_signature");
    expect(f?.severity).toBe("high");
  });

  test("an analysis.json from before the plane parses to null and gives no finding", () => {
    const raw = JSON.parse(JSON.stringify(emptyAnalysis()));
    delete raw.sql.corruptionLog;
    const a = AnalysisSchema.parse(raw);
    expect(a.sql.corruptionLog).toBeNull();
    expect(deriveFindings(a).some((x) => x.heuristicId === "server_log_corruption_signature")).toBe(
      false,
    );
  });

  test("the plane round-trips through the schema", () => {
    const raw = JSON.parse(JSON.stringify(emptyAnalysis()));
    raw.sql.corruptionLog = parseCorruptionLog(`${ERR_XMIN}\n${ERR_XMIN_CTX}`, cov);
    const a = AnalysisSchema.parse(raw);
    expect(a.sql.corruptionLog?.total).toBe(1);
    expect(a.sql.corruptionLog?.relations).toEqual([{ name: "public.t6", count: 1 }]);
  });
});

function emptyAnalysis(): Analysis {
  return {
    meta: {
      ref: "r",
      name: "n",
      region: "eu",
      status: "ACTIVE_HEALTHY",
      pgVersion: "17",
      createdAt: "x",
      collectedAt: "x",
      sbperfVersion: "t",
      sqlSource: "read-only",
      logProbe: null,
    },
    health: [],
    disk: null,
    pgConfig: null,
    pooler: null,
    backups: null,
    upgrade: null,
    functions: [],
    functionStats: [],
    buckets: [],
    security: null,
    dataApi: null,
    advisors: { performance: [], security: [] },
    apiCounts: [],
    sql: {
      dbSize: null,
      cacheHitPct: null,
      indexHitPct: null,
      cacheBlocksAccessed: null,
      statementsDealloc: null,
      tableStatsResetAge: null,
      statsResetAge: null,
      pgSettings: [],
      topStatements: [],
      topByCalls: [],
      queryIoStats: [],
      biggestTables: [],
      indexStats: [],
      duplicateIndexes: [],
      rlsUnindexed: [],
      seqScanHeavy: [],
      bloat: [],
      trafficProfile: [],
      tableIoStats: [],
      deadTuples: [],
      txidWraparound: [],
      databaseFreezeAge: [],
      multixactWraparound: [],
      neverVacuumed: [],
      fkUnindexed: [],
      dataApiGrants: [],
      invalidIndexes: [],
      managedNoPk: [],
      topByWal: [],
      visibilityMap: [],
      hotUpdates: [],
      tableChurn: [],
      timeoutRisk: [],
      vectorStatements: [],
      publicSchemaCreate: [],
      secdefTriggerFns: [],
      replicationSlots: [],
      preparedXacts: [],
      xminHolders: [],
      replicationXmin: [],
      antiWraparoundVacuums: [],
      rlsPolicies: [],
      rlsPolicyDeps: [],
      connections: [],
      roleStats: [],
      roleConfig: [],
      privilegedRoles: [],
      extensionAnonTables: [],
      rpcSerializationFns: [],
      configState: [],
      fileSettings: [],
      sizeGap: [],
      orphanFiles: [],
      slru: [],
      fkParentUpdates: [],
      collationDb: [],
      collationObjects: [],
      collationDefaultIndexes: [],
      collationLog: null,
      lockCapacity: [],
      lockRelations: [],
      predLocks: [],
      lockTableLog: null,
      replicationStandbys: [],
      replicaGucs: [],
      longRunning: [],
      locks: [],
      blocking: [],
      storageUsage: [],
      extensions: [],
      unindexedVectors: [],
      vectorIndexes: [],
      ioByBackend: [],
      bgwriter: [],
      jitTopStatements: [],
      checkpointer: [],
      sequenceExhaustion: [],
      walArchiving: [],
      hbaRules: [],
      authAudit: [],
      authMfa: [],
      cronJobs: [],
      waitSamples: [],
      lockWave: null,
      freezeLog: null,
      restartLog: null,
      timeoutLog: null,
      corruptionLog: null,
      dbSizeBytes: null,
      bloatExact: [],
      indexAdvisor: [],
      unloggedTables: [],
      checksumFailures: [],
      walDirSize: [],
      amcheckIndex: [],
      amcheckHeap: [],
    },
    metrics: { available: false, samples: [] },
    trends: [],
    contentionEpisodes: [],
    replicas: [],
    sync: null,
    narrative: null,
    errors: [],
  };
}
