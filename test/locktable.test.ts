import { describe, expect, test } from "bun:test";
import {
  lockCapacityRows,
  lockSlots,
  lockTableFindings,
  maxBackends,
  parseLockTableLog,
  predSlots,
  relationCounts,
} from "../src/locktable.ts";
import type { Analysis, SqlRow } from "../src/schemas.ts";
import { logGrepQuery, QUERIES } from "../src/sql.ts";

const withPlanes = (p: {
  lockCapacity?: SqlRow[];
  lockRelations?: SqlRow[];
  predLocks?: SqlRow[];
  lockTableLog?: Analysis["sql"]["lockTableLog"];
}) =>
  ({
    sql: {
      lockCapacity: p.lockCapacity ?? [],
      lockRelations: p.lockRelations ?? [],
      predLocks: p.predLocks ?? [],
      lockTableLog: p.lockTableLog ?? null,
    },
  }) as unknown as Analysis;

// pg_settings as read on throwaway containers started with max_connections=20
// (every other setting at its default). pg_settings.setting is text.
const cap17: SqlRow = {
  server_version_num: 170011,
  max_locks_per_transaction: "64",
  max_locks_context: "postmaster",
  max_connections: "20",
  max_prepared_transactions: "0",
  max_pred_locks_per_transaction: "64",
  max_pred_locks_per_relation: "-2",
  max_pred_locks_per_page: "2",
  autovacuum_max_workers: "3",
  autovacuum_worker_slots: null,
  max_worker_processes: "8",
  max_wal_senders: "10",
  default_isolation: "read committed",
  log_error_verbosity: "default",
  isolation_overrides: null,
};
const cap15: SqlRow = { ...cap17, server_version_num: 150020 };
const cap19: SqlRow = {
  ...cap17,
  server_version_num: 190000,
  max_locks_per_transaction: "128",
  autovacuum_worker_slots: "16",
};

// 600 tables, each with a bigserial primary key and text/jsonb columns: per
// table one index, one sequence, one TOAST table (and its index).
const rel = (scope: string, relkind: string, n: number): SqlRow => ({ scope, relkind, n });
const tables600 = (scope: string): SqlRow[] => [
  rel(scope, "r", 600),
  rel(scope, "i", 600),
  rel(scope, "S", 600),
  rel(scope, "t", 600),
];

// Real lines. stderr: docker logs of a postgres:17 server (default prefix) and
// of a server with log_line_prefix '%m [%p] %u@%d '; csv/json: that same server
// with logging_collector on. PG15 words the hint without quotes.
const STDERR17 = [
  "2026-12-03 05:48:02.538 UTC [103] ERROR:  out of shared memory",
  '2026-12-03 05:48:02.538 UTC [103] HINT:  You might need to increase "max_locks_per_transaction".',
  "2026-12-03 05:48:02.538 UTC [103] STATEMENT:  drop schema app cascade;",
].join("\n");
const STDERR17_USER = [
  "2026-12-03 05:50:17.683 UTC [74] postgres@postgres ERROR:  out of shared memory",
  '2026-12-03 05:50:17.683 UTC [74] postgres@postgres HINT:  You might need to increase "max_locks_per_transaction".',
].join("\n");
const STDERR15 = [
  "2026-12-03 05:53:41.497 UTC [204] ERROR:  out of shared memory",
  "2026-12-03 05:53:41.497 UTC [204] HINT:  You might need to increase max_locks_per_transaction.",
].join("\n");
const STDERR_PRED = [
  "2026-12-03 05:50:57.901 UTC [178] ERROR:  out of shared memory",
  '2026-12-03 05:50:57.901 UTC [178] HINT:  You might need to increase "max_pred_locks_per_transaction".',
].join("\n");
const CSV =
  '2026-12-03 05:50:17.683 UTC,"postgres","postgres",74,"[local]",6b110319.4a,1,"DO",2026-12-03 05:50:17 UTC,1/2,740,ERROR,53200,"out of shared memory",,"You might need to increase ""max_locks_per_transaction"".",,,"SQL statement ""create table s.t184 (id int primary key)""\n' +
  'PL/pgSQL function inline_code_block line 1 at EXECUTE","do $$ begin for i in 1..300 loop execute format(\'create table s.t%s (id int primary key)\', i); end loop; end $$",,,"psql","client backend",,0';
const JSON_LINE =
  '{"timestamp":"2026-12-03 05:50:17.683 UTC","user":"postgres","dbname":"postgres","pid":74,"remote_host":"[local]","session_id":"6b110319.4a","line_num":1,"ps":"DO","session_start":"2026-12-03 05:50:17 UTC","vxid":"1/2","txid":740,"error_severity":"ERROR","state_code":"53200","message":"out of shared memory","hint":"You might need to increase \\"max_locks_per_transaction\\".","context":"SQL statement \\"create table s.t184 (id int primary key)\\"\\nPL/pgSQL function inline_code_block line 1 at EXECUTE","statement":"do $$ begin for i in 1..300 loop end loop; end $$","application_name":"psql","backend_type":"client backend","query_id":0}';

const cov = { method: "grep" as const, files: 2, bytesScanned: 32_000_000, truncated: false };

describe("lock-table capacity (nominal slots)", () => {
  test("the PG17 formula adds the 2 special workers: 64 x (20 + 3 + 8 + 10 + 2) = 2752", () => {
    expect(maxBackends(cap17)).toBe(43);
    expect(lockSlots(cap17)?.slots).toBe(2752);
  });

  test("PG15 counts one autovacuum launcher instead: 64 x 42 = 2688", () => {
    expect(maxBackends(cap15)).toBe(42);
    expect(lockSlots(cap15)?.slots).toBe(2688);
  });

  test("PG18+ uses autovacuum_worker_slots: 128 x (20 + 16 + 8 + 10 + 2) = 7168", () => {
    expect(maxBackends(cap19)).toBe(56);
    expect(lockSlots(cap19)?.slots).toBe(7168);
  });

  test("prepared transactions add slots", () => {
    expect(lockSlots({ ...cap17, max_prepared_transactions: "10" })?.slots).toBe(64 * 53);
  });

  test("predicate-lock target slots use the same backends: 64 x 43 = 2752; measured 10 x 33 = 330", () => {
    expect(predSlots(cap17)?.slots).toBe(2752);
    expect(
      predSlots({ ...cap17, max_connections: "10", max_pred_locks_per_transaction: "10" })?.slots,
    ).toBe(330);
  });

  test("a missing setting means no capacity (never a guess)", () => {
    expect(lockSlots({ ...cap17, max_locks_per_transaction: null })).toBeNull();
    expect(lockSlots({ ...cap17, max_connections: null })).toBeNull();
    expect(lockSlots({ ...cap17, server_version_num: null })).toBeNull();
  });
});

describe("relationCounts", () => {
  test("counts tables, indexes, sequences and TOAST (table + its index) per scope", () => {
    const c = relationCounts([...tables600("app"), ...tables600("all")], "app");
    expect(c.tables).toBe(600);
    expect(c.indexes).toBe(600);
    expect(c.sequences).toBe(600);
    expect(c.toast).toBe(600);
    expect(c.locked).toBe(3000); // 600 + 600 + 600 + 600 + 600 (toast index)
  });

  test("views, matviews, partitioned and foreign tables are relation locks too", () => {
    const c = relationCounts(
      [rel("app", "v", 10), rel("app", "m", 5), rel("app", "p", 3), rel("app", "f", 2)],
      "app",
    );
    expect(c.locked).toBe(20);
  });

  test("the other scope is ignored", () => {
    expect(relationCounts([rel("all", "r", 99)], "app").locked).toBe(0);
  });
});

describe("lock_table_headroom", () => {
  const find = (a: Analysis) =>
    lockTableFindings(a).find((f) => f.heuristicId === "lock_table_headroom");

  test("the measured shape (600 tables with pk + serial + TOAST on 2,752 slots) is med", () => {
    const f = find(withPlanes({ lockCapacity: [cap17], lockRelations: tables600("app") }));
    expect(f?.severity).toBe("med");
    expect(f?.category).toBe("Capacity");
    expect(f?.title).toContain("3,000 relations");
    expect(f?.title).toContain("109%");
    expect(f?.title).toContain("2,752");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("max_locks_per_transaction 64 x (");
    expect(ev).toContain("MaxBackends 43");
    expect(ev).toContain("600 tables, 600 indexes, 600 sequences");
    expect(ev).toContain("600 TOAST tables and their indexes");
    // the count is a floor: drops also take locks on types, constraints and defaults
    expect(ev).toContain("object locks");
    expect(ev).toContain("server start");
  });

  test("low from 25% of the slots, med from 50%, nothing under 25%", () => {
    const at = (locked: number) =>
      find(withPlanes({ lockCapacity: [cap17], lockRelations: [rel("app", "r", locked)] }));
    expect(at(687)).toBeUndefined(); // 24.97%
    expect(at(688)?.severity).toBe("low"); // 25.0%
    expect(at(1375)?.severity).toBe("low"); // 49.96%
    expect(at(1376)?.severity).toBe("med"); // 50.0%
    expect(at(9000)?.severity).toBe("med");
  });

  test("grades on application schemas; the managed-schema total is evidence only", () => {
    const f = find(
      withPlanes({
        lockCapacity: [cap17],
        lockRelations: [rel("app", "r", 100), rel("all", "r", 100), rel("all", "i", 2000)],
      }),
    );
    expect(f).toBeUndefined(); // 100 of 2,752 in app schemas
    const g = find(
      withPlanes({
        lockCapacity: [cap17],
        lockRelations: [rel("app", "r", 800), rel("all", "r", 800), rel("all", "i", 2000)],
      }),
    );
    expect(g?.severity).toBe("low");
    expect(g?.evidence).toContain("2,800 with the managed schemas");
  });

  test("names the pg_dump and single-transaction restore variants, and the Supabase CLI command", () => {
    const f = find(withPlanes({ lockCapacity: [cap17], lockRelations: tables600("app") }));
    const ev = `${f?.evidence} ${f?.remediation}`;
    expect(ev).toContain("pg_dump");
    expect(ev).toContain("--transaction-size");
    expect(ev).toContain("supabase postgres-config update");
    expect(ev).toContain("max_locks_per_transaction");
  });

  test("a suggested value gives 2x the counted relations", () => {
    const f = find(withPlanes({ lockCapacity: [cap17], lockRelations: tables600("app") }));
    // 2 x 3000 / 43 backends = 139.5 -> 140
    expect(f?.evidence).toContain("max_locks_per_transaction = 140");
  });

  test("skips when a plane is absent (an analysis.json from before the plane)", () => {
    expect(find(withPlanes({ lockRelations: tables600("app") }))).toBeUndefined();
    expect(find(withPlanes({ lockCapacity: [cap17] }))).toBeUndefined();
    expect(
      find(
        withPlanes({
          lockCapacity: [{ ...cap17, max_locks_per_transaction: null }],
          lockRelations: tables600("app"),
        }),
      ),
    ).toBeUndefined();
  });
});

describe("parseLockTableLog", () => {
  test("counts the hint line of a stderr error, never the STATEMENT line", () => {
    const s = parseLockTableLog(STDERR17, cov);
    expect(s?.total).toBe(1);
    expect(s?.locks).toBe(1);
    expect(s?.predLocks).toBe(0);
    expect(s?.days).toEqual([{ day: "2026-12-03", count: 1 }]);
    expect(JSON.stringify(s)).not.toContain("drop schema");
  });

  test("a %u@%d prefix names the role", () => {
    expect(parseLockTableLog(STDERR17_USER, cov)?.users).toEqual([{ user: "postgres", count: 1 }]);
  });

  test("PG15 wording (unquoted hint) and the predicate-lock hint are told apart", () => {
    const s = parseLockTableLog(`${STDERR15}\n${STDERR_PRED}`, cov);
    expect(s?.total).toBe(2);
    expect(s?.locks).toBe(1);
    expect(s?.predLocks).toBe(1);
  });

  test("csvlog: SQLSTATE 53200 with the hint field, on a record that continues on the next line", () => {
    const s = parseLockTableLog(CSV, cov);
    expect(s?.total).toBe(1);
    expect(s?.locks).toBe(1);
    expect(s?.users).toEqual([{ user: "postgres", count: 1 }]);
    expect(JSON.stringify(s)).not.toContain("create table");
  });

  test("jsonlog: state_code 53200 with the hint", () => {
    const s = parseLockTableLog(JSON_LINE, cov);
    expect(s?.total).toBe(1);
    expect(s?.users).toEqual([{ user: "postgres", count: 1 }]);
  });

  test("the same error written to stderr, csv and json counts once", () => {
    const s = parseLockTableLog(`${STDERR17_USER}\n${CSV}\n${JSON_LINE}`, cov);
    expect(s?.total).toBe(1);
  });

  test("a statement that merely quotes the hint is not an error", () => {
    const text = [
      "2026-12-03 06:00:00.000 UTC [9] STATEMENT:  select 'You might need to increase max_locks_per_transaction.'",
      '2026-12-03 06:00:01.000 UTC [9] LOG:  parameter "max_locks_per_transaction" cannot be changed without restarting the server',
      "2026-12-03 06:00:02.000 UTC [9] ERROR:  out of shared memory",
    ].join("\n");
    expect(parseLockTableLog(text, cov)).toBeNull();
  });

  test("an unrelated 53200 hint is not counted", () => {
    const text =
      '2026-12-03 06:00:00.000 UTC [9] HINT:  You might need to increase "max_connections".';
    expect(parseLockTableLog(text, cov)).toBeNull();
  });

  test("nothing in the text -> null, so collect can record a zero with coverage", () => {
    expect(parseLockTableLog("", cov)).toBeNull();
    expect(
      parseLockTableLog("2026-12-03 06:00:00.000 UTC [9] LOG:  checkpoint complete", cov),
    ).toBeNull();
  });

  test("counts per day, busiest first", () => {
    const one = (day: string, pid: number) =>
      `${day} 10:00:00.000 UTC [${pid}] HINT:  You might need to increase "max_locks_per_transaction".`;
    const s = parseLockTableLog(
      [one("2026-12-01", 1), one("2026-12-02", 2), one("2026-12-02", 3)].join("\n"),
      cov,
    );
    expect(s?.total).toBe(3);
    expect(s?.days).toEqual([
      { day: "2026-12-02", count: 2 },
      { day: "2026-12-01", count: 1 },
    ]);
  });
});

describe("lock_table_exhausted", () => {
  const find = (a: Analysis) =>
    lockTableFindings(a).find((f) => f.heuristicId === "lock_table_exhausted");
  const log = (over: Partial<NonNullable<Analysis["sql"]["lockTableLog"]>> = {}) => ({
    total: 3,
    locks: 3,
    predLocks: 0,
    days: [{ day: "2026-12-03", count: 3 }],
    users: [{ user: "postgres", count: 3 }],
    coverage: cov,
    ...over,
  });

  test("any hinted error in the scanned log is high, with counts and the hint in the title", () => {
    const f = find(withPlanes({ lockTableLog: log() }));
    expect(f?.severity).toBe("high");
    expect(f?.title).toContain('3 "out of shared memory" errors');
    expect(f?.title).toContain("max_locks_per_transaction");
    expect(f?.title).not.toContain("max_pred_locks_per_transaction");
    expect(f?.evidence).toContain("32 MB");
    expect(f?.evidence).toContain("postgres (3)");
  });

  test("both hints are named when both appear", () => {
    const f = find(withPlanes({ lockTableLog: log({ total: 5, locks: 3, predLocks: 2 }) }));
    expect(f?.title).toContain("5 ");
    expect(f?.title).toContain("max_locks_per_transaction (3)");
    expect(f?.title).toContain("max_pred_locks_per_transaction (2)");
    expect(f?.evidence).toContain("serializable");
  });

  test("one error reads in the singular; a small log reads in kB, not 0 MB", () => {
    const f = find(
      withPlanes({
        lockTableLog: log({
          total: 1,
          locks: 1,
          days: [{ day: "2026-12-03", count: 1 }],
          coverage: { ...cov, bytesScanned: 64_206 },
        }),
      }),
    );
    expect(f?.title).toContain('1 "out of shared memory" error in the server log');
    expect(f?.evidence).toContain("64 kB of the uncompressed server log files");
  });

  test("a scan that found none, or no scan at all, gives no finding", () => {
    expect(
      find(withPlanes({ lockTableLog: log({ total: 0, locks: 0, days: [], users: [] }) })),
    ).toBeUndefined();
    expect(find(withPlanes({}))).toBeUndefined();
  });

  test("with capacity known the evidence names the nominal slots", () => {
    const f = find(withPlanes({ lockTableLog: log(), lockCapacity: [cap17] }));
    expect(f?.evidence).toContain("2,752");
  });

  test("a truncated scan says older errors are not counted", () => {
    const f = find(withPlanes({ lockTableLog: log({ coverage: { ...cov, truncated: true } }) }));
    expect(f?.evidence).toContain("older errors are not counted");
  });
});

describe("pred_lock_headroom", () => {
  const find = (a: Analysis) =>
    lockTableFindings(a).find((f) => f.heuristicId === "pred_lock_headroom");
  const pred = (over: SqlRow = {}): SqlRow => ({
    siread_rows: 120,
    targets: 120,
    relation_locks: 120,
    page_locks: 0,
    tuple_locks: 0,
    ...over,
  });

  test("grades the distinct targets against the nominal target slots", () => {
    // a PG17 server with max_pred_locks_per_transaction 10, max_connections 10: 330 targets
    const cap = { ...cap17, max_connections: "10", max_pred_locks_per_transaction: "10" };
    const at = (targets: number) =>
      find(
        withPlanes({ lockCapacity: [cap], predLocks: [pred({ siread_rows: targets, targets })] }),
      );
    expect(at(82)).toBeUndefined(); // 24.8%
    expect(at(83)?.severity).toBe("low"); // 25.2%
    expect(at(165)?.severity).toBe("med"); // 50%
  });

  test("rows are graded against twice the target slots (the predicate-lock table is 2x)", () => {
    const cap = { ...cap17, max_connections: "10", max_pred_locks_per_transaction: "10" };
    // 330 targets shared by 2 transactions: 150 targets (45%) but 300 rows of 660 (45%)
    const f = find(
      withPlanes({ lockCapacity: [cap], predLocks: [pred({ siread_rows: 400, targets: 100 })] }),
    );
    // 100/330 = 30% targets, 400/660 = 61% rows -> med on the rows
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("61%");
  });

  test("evidence names the settings, the page-to-relation promotion and the default isolation", () => {
    const f = find(
      withPlanes({
        lockCapacity: [{ ...cap17, default_isolation: "serializable" }],
        predLocks: [
          pred({
            siread_rows: 1000,
            targets: 1000,
            relation_locks: 100,
            page_locks: 800,
            tuple_locks: 100,
          }),
        ],
      }),
    );
    expect(f?.evidence).toContain("max_pred_locks_per_transaction 64");
    expect(f?.evidence).toContain("100 relation, 800 page and 100 tuple");
    expect(f?.evidence).toContain("default_transaction_isolation is serializable");
    expect(f?.evidence).toContain("promot");
  });

  test("an override list with no serializable entry is not read as serializable", () => {
    const f = find(
      withPlanes({
        lockCapacity: [{ ...cap17, isolation_overrides: "this database: repeatable read" }],
        predLocks: [pred({ siread_rows: 1000, targets: 1000 })],
      }),
    );
    expect(f?.evidence).toContain("no serializable default");
    expect(f?.evidence).toContain("this database: repeatable read");
  });

  test("role and database overrides count as serializable at some level", () => {
    const f = find(
      withPlanes({
        lockCapacity: [{ ...cap17, isolation_overrides: "role app_user: serializable" }],
        predLocks: [pred({ siread_rows: 1000, targets: 1000 })],
      }),
    );
    expect(f?.evidence).toContain("role app_user: serializable");
  });

  test("locks seen under a non-serializable default say the application opts in per transaction", () => {
    const f = find(
      withPlanes({
        lockCapacity: [cap17],
        predLocks: [pred({ siread_rows: 1000, targets: 1000 })],
      }),
    );
    expect(f?.evidence).toContain("per transaction");
  });

  test("no SIReadLock rows, or none above the line, gives no finding", () => {
    expect(
      find(
        withPlanes({ lockCapacity: [cap17], predLocks: [pred({ siread_rows: 0, targets: 0 })] }),
      ),
    ).toBeUndefined();
    expect(find(withPlanes({ lockCapacity: [cap17], predLocks: [] }))).toBeUndefined();
    expect(find(withPlanes({ predLocks: [pred()] }))).toBeUndefined();
  });
});

describe("lockCapacityRows (report section)", () => {
  test("lists slots, relation counts per scope, predicate locks, isolation and log errors", () => {
    const rows = lockCapacityRows(
      withPlanes({
        lockCapacity: [{ ...cap17, isolation_overrides: "role app_user: serializable" }],
        lockRelations: [...tables600("app"), rel("all", "r", 100)],
        predLocks: [
          {
            siread_rows: 10,
            targets: 8,
            relation_locks: 10,
            page_locks: 0,
            tuple_locks: 0,
          },
        ],
        lockTableLog: {
          total: 2,
          locks: 2,
          predLocks: 0,
          days: [{ day: "2026-12-03", count: 2 }],
          users: [],
          coverage: cov,
        },
      }),
    );
    const text = rows.map((r) => `${r.item}: ${r.value}`).join("\n");
    expect(text).toContain("Nominal lock-table slots: 2,752 = max_locks_per_transaction 64 x (");
    expect(text).toContain("3,000: 600 tables");
    expect(text).toContain("109% of nominal");
    expect(text).toContain("SIReadLock rows now (distinct targets): 10 (8)");
    expect(text).toContain(
      "default_transaction_isolation: read committed; role app_user: serializable",
    );
    expect(text).toContain("53200 errors in the server log: 2 (max_locks_per_transaction 2");
  });

  test("no settings plane, no rows", () => {
    expect(lockCapacityRows(withPlanes({}))).toEqual([]);
  });
});

describe("planes and the log filter", () => {
  test("the three planes are read-only catalog / pg_locks / pg_settings reads", () => {
    expect(QUERIES.lockCapacity).toContain("from pg_settings");
    expect(QUERIES.lockCapacity).toContain("pg_db_role_setting");
    expect(QUERIES.lockRelations).toContain("from pg_class");
    expect(QUERIES.lockRelations).toContain("reltoastrelid");
    expect(QUERIES.lockRelations).toContain("relpersistence <> 't'");
    expect(QUERIES.predLocks).toContain("from pg_locks");
    expect(QUERIES.predLocks).toContain("SIReadLock");
  });

  test("the server-side log filter keeps the lock-table hint in every real format", () => {
    const q = logGrepQuery("postgresql.log", 0, 1000);
    const m = /where l ~ '([^']*)'/.exec(q);
    expect(m).not.toBeNull();
    const re = new RegExp(m?.[1] ?? "");
    for (const line of [
      '2026-12-03 05:48:02.538 UTC [103] HINT:  You might need to increase "max_locks_per_transaction".',
      "2026-12-03 05:53:41.497 UTC [204] HINT:  You might need to increase max_locks_per_transaction.",
      '2026-12-03 05:50:57.901 UTC [178] HINT:  You might need to increase "max_pred_locks_per_transaction".',
      CSV.split("\n")[0] ?? "",
      JSON_LINE,
    ])
      expect(re.test(line)).toBe(true);
    // and still the restart and timeout lines
    expect(re.test("database system is shut down")).toBe(true);
    expect(re.test("canceling statement due to statement timeout")).toBe(true);
    // not every mention of the setting
    expect(re.test('LOG:  parameter "max_locks_per_transaction" cannot be changed')).toBe(false);
  });
});
