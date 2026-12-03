import { describe, expect, test } from "bun:test";
import {
  autovacuumDisabledFinding,
  notifyQueueFinding,
  overdueAutovacuumOff,
  sessionTimeoutFinding,
} from "../src/maintsignals.ts";
import type { Analysis, SqlRow } from "../src/schemas.ts";

const MB = 1024 * 1024;
const an = (sql: Record<string, unknown>) => ({ sql }) as unknown as Analysis;

// Row shapes are the QUERIES.autovacuumDisabled output captured on a PG 17
// container (see src/maintsql.ts).
const bigOff: SqlRow = {
  schema: "public",
  table: "public.events",
  total_bytes: 240 * MB,
  main_off: true,
  toast_off: false,
  live_rows: 60_000,
  dead_rows: 30_000,
  autovacuum_at: 12_050,
  main_age: 9_000_000,
  toast_age: 9_000_000,
  main_freeze_max_age: 200_000_000,
  toast_freeze_max_age: 200_000_000,
  last_autovacuum: null,
};
const withAv = (rows: SqlRow[], more: Record<string, unknown> = {}) =>
  an({ autovacuumDisabled: rows, ...more });

describe("autovacuumDisabledFinding", () => {
  test("a big table with autovacuum off and dead rows past its trigger is med, and says what still runs", () => {
    const f = autovacuumDisabledFinding(withAv([bigOff]));
    expect(f?.heuristicId).toBe("autovacuum_disabled_table");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("1 table");
    expect(f?.title).toContain("autovacuum switched off");
    expect(f?.evidence).toContain("public.events");
    expect(f?.evidence).toContain("30,000 dead rows against an autovacuum trigger of 12,050");
    // docs (CREATE TABLE storage parameters): skipped except to prevent wraparound
    expect(f?.evidence).toContain("except to prevent transaction ID wraparound");
    expect(f?.evidence).toContain("autovacuum_freeze_max_age");
  });

  test("autovacuum off with nothing else wrong is low", () => {
    const quiet = { ...bigOff, dead_rows: 12, last_autovacuum: "2026-12-01 03:10" };
    const f = autovacuumDisabledFinding(withAv([quiet]));
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("last autovacuum 2026-12-01 03:10");
  });

  test("dead rows past the trigger but under the overdue floor stay low", () => {
    const few = { ...bigOff, dead_rows: 900, autovacuum_at: 50 };
    expect(autovacuumDisabledFinding(withAv([few]))?.severity).toBe("low");
  });

  test("freeze age past half of autovacuum_freeze_max_age makes it med", () => {
    const aging = { ...bigOff, dead_rows: 0, main_age: 120_000_000 };
    const f = autovacuumDisabledFinding(withAv([aging]));
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("120,000,000");
    expect(f?.evidence).toContain("200,000,000");
  });

  test("a per-table autovacuum_freeze_max_age is the limit the age is read against", () => {
    const tight = { ...bigOff, dead_rows: 0, main_age: 60_000, main_freeze_max_age: 100_000 };
    expect(autovacuumDisabledFinding(withAv([tight]))?.severity).toBe("med");
    const loose = { ...bigOff, dead_rows: 0, main_age: 60_000 };
    expect(autovacuumDisabledFinding(withAv([loose]))?.severity).toBe("low");
  });

  test("only the TOAST relation off: the main table's dead rows are not counted, the TOAST age is", () => {
    const toast = { ...bigOff, main_off: false, toast_off: true };
    const f = autovacuumDisabledFinding(withAv([toast]));
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("TOAST relation");
    const aging = { ...toast, toast_age: 150_000_000 };
    expect(autovacuumDisabledFinding(withAv([aging]))?.severity).toBe("med");
    // the main table's age does not count when only TOAST is switched off
    const mainAging = { ...toast, main_age: 150_000_000 };
    expect(autovacuumDisabledFinding(withAv([mainAging]))?.severity).toBe("low");
  });

  test("tables under the size floor are not reported", () => {
    const small = { ...bigOff, total_bytes: 99 * MB };
    expect(autovacuumDisabledFinding(withAv([small]))).toBeNull();
    expect(
      autovacuumDisabledFinding(withAv([{ ...bigOff, total_bytes: 100 * MB }])),
    ).not.toBeNull();
  });

  test("managed schemas are not application tables", () => {
    const managed = { ...bigOff, schema: "auth", table: "auth.sessions" };
    expect(autovacuumDisabledFinding(withAv([managed]))).toBeNull();
  });

  test("an absent or empty plane gives nothing", () => {
    expect(autovacuumDisabledFinding(an({}))).toBeNull();
    expect(autovacuumDisabledFinding(withAv([]))).toBeNull();
  });

  test("a scheduled VACUUM naming the table caps it at low and is named", () => {
    const f = autovacuumDisabledFinding(
      withAv([bigOff], {
        cronJobs: [
          {
            jobname: "nightly-vacuum",
            schedule: "0 3 * * *",
            active: true,
            command: "VACUUM (ANALYZE) public.events;",
          },
        ],
      }),
    );
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("nightly-vacuum");
    // an inactive job, or one for another table, does not count
    const other = autovacuumDisabledFinding(
      withAv([bigOff], {
        cronJobs: [
          { jobname: "a", schedule: "x", active: false, command: "vacuum public.events" },
          { jobname: "b", schedule: "x", active: true, command: "vacuum public.other_events" },
        ],
      }),
    );
    expect(other?.severity).toBe("med");
  });

  test("worst table sets the grade, evidence lists the first five by size", () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({
      ...bigOff,
      table: `public.t${i}`,
      dead_rows: i === 6 ? 50_000 : 5,
      total_bytes: (700 - i) * MB,
    }));
    const f = autovacuumDisabledFinding(withAv(rows));
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("7 tables");
    expect(f?.evidence).toContain("public.t0");
    expect(f?.evidence).toContain("Largest 5 of 7");
    expect(f?.evidence).not.toContain("public.t5 (");
  });

  test("numeric columns arriving as strings are read", () => {
    const f = autovacuumDisabledFinding(
      withAv([{ ...bigOff, total_bytes: String(240 * MB), dead_rows: "30000", main_off: "t" }]),
    );
    expect(f?.severity).toBe("med");
  });
});

describe("overdueAutovacuumOff", () => {
  const overdue = (table: string): SqlRow => ({
    schema: "public",
    table,
    dead_rows: 5000,
    overdue: "yes",
  });
  const small: SqlRow = { ...bigOff, table: "public.staging", total_bytes: 2 * MB };

  test("overdue tables that all have autovacuum off are attributed to the setting", () => {
    const a = withAv([bigOff, small]);
    const r = overdueAutovacuumOff(a, [overdue("public.staging"), overdue("public.events")]);
    expect(r.allOff).toBe(true);
    expect(r.note).toContain("public.staging");
    expect(r.note).toContain("public.events");
    expect(r.note).toContain("switched off");
    expect(r.note).toContain("lowering the scale factor");
  });

  test("a mix names the disabled subset and leaves the rest as vacuum behind", () => {
    const a = withAv([small]);
    const r = overdueAutovacuumOff(a, [overdue("public.staging"), overdue("public.orders")]);
    expect(r.allOff).toBe(false);
    expect(r.note).toContain("public.staging");
    expect(r.note).not.toContain("public.orders");
  });

  test("no disabled table among the overdue ones, or no plane, gives no note", () => {
    expect(overdueAutovacuumOff(withAv([small]), [overdue("public.orders")]).note).toBeNull();
    expect(overdueAutovacuumOff(an({}), [overdue("public.orders")])).toEqual({
      allOff: false,
      note: null,
    });
  });

  test("a table with only TOAST autovacuum off does not explain main-table dead rows", () => {
    const toastOnly = { ...small, main_off: false, toast_off: true };
    const r = overdueAutovacuumOff(withAv([toastOnly]), [overdue("public.staging")]);
    expect(r.note).toBeNull();
  });
});

// Rows from QUERIES.sessionTimeouts on a PG 17 container.
const dbTx: SqlRow = {
  scope: "database",
  name: "transaction_timeout",
  role: null,
  role_can_login: null,
  value: "5s",
  value_ms: 5000,
};
const allIdle: SqlRow = {
  scope: "all roles",
  name: "idle_session_timeout",
  role: null,
  role_can_login: null,
  value: "3min",
  value_ms: 180_000,
};
const pgRole: SqlRow = {
  scope: "role in database",
  name: "idle_session_timeout",
  role: "postgres",
  role_can_login: true,
  value: "1min",
  value_ms: 60_000,
};
const withSt = (rows: SqlRow[]) => an({ sessionTimeouts: rows });

describe("sessionTimeoutFinding", () => {
  test("a database-level transaction_timeout is med and says it terminates the session", () => {
    const f = sessionTimeoutFinding(withSt([dbTx]));
    expect(f?.heuristicId).toBe("session_timeout_broad");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("transaction_timeout");
    expect(f?.evidence).toContain("database-level");
    expect(f?.evidence).toContain("5 s");
    // verified on PG17: FATAL, SQLSTATE 25P04 (errcodes appendix)
    expect(f?.evidence).toContain("FATAL");
    expect(f?.evidence).toContain("25P04");
    expect(f?.evidence).toContain("not just the statement");
  });

  test("an all-roles idle_session_timeout under 10 minutes cites 57P05 and the pooler caveat", () => {
    const f = sessionTimeoutFinding(withSt([allIdle]));
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("all-roles");
    expect(f?.evidence).toContain("3 min");
    expect(f?.evidence).toContain("57P05");
    expect(f?.evidence).toContain("connection-pooling");
  });

  test("values at or above 10 minutes are not broad", () => {
    expect(
      sessionTimeoutFinding(withSt([{ ...dbTx, value: "10min", value_ms: 600_000 }])),
    ).toBeNull();
    expect(
      sessionTimeoutFinding(withSt([{ ...allIdle, value: "1h", value_ms: 3_600_000 }])),
    ).toBeNull();
    expect(
      sessionTimeoutFinding(withSt([{ ...dbTx, value: "9min", value_ms: 540_000 }])),
    ).not.toBeNull();
  });

  test("a role-level setting counts on postgres, service_role and supabase_admin only", () => {
    const roleRow = (role: string): SqlRow => ({
      ...dbTx,
      scope: "role",
      role,
      role_can_login: true,
    });
    for (const role of ["postgres", "service_role", "supabase_admin"]) {
      expect(sessionTimeoutFinding(withSt([roleRow(role)]))?.severity).toBe("med");
    }
    expect(sessionTimeoutFinding(withSt([pgRole]))?.severity).toBe("med");
    // a per-role limit on an application role is the shape the docs suggest
    expect(sessionTimeoutFinding(withSt([roleRow("worker")]))).toBeNull();
    expect(sessionTimeoutFinding(withSt([roleRow("authenticated")]))).toBeNull();
  });

  test("a setting on a NOLOGIN role is never applied and is ignored", () => {
    const grp: SqlRow = { ...dbTx, scope: "role", role: "postgres", role_can_login: false };
    expect(sessionTimeoutFinding(withSt([grp]))).toBeNull();
  });

  test("a server-level value (postgresql.conf / ALTER SYSTEM) is all roles in all databases", () => {
    const f = sessionTimeoutFinding(
      withSt([
        {
          scope: "server",
          name: "idle_session_timeout",
          role: null,
          value: "120000",
          value_ms: 120000,
        },
      ]),
    );
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("server-level");
    expect(f?.evidence).toContain("2 min");
  });

  test("several settings: all flagged ones are listed, in one finding", () => {
    const f = sessionTimeoutFinding(withSt([dbTx, allIdle, pgRole]));
    expect(f?.title).toContain("3 settings");
    expect(f?.evidence).toContain("transaction_timeout");
    expect(f?.evidence).toContain("idle_session_timeout");
    expect(f?.evidence).toContain("postgres");
  });

  test("precedence is spelled out so a broad row overridden for every role is not overstated", () => {
    const f = sessionTimeoutFinding(withSt([dbTx]));
    expect(f?.evidence).toContain("role-in-database");
    expect(f?.evidence).toContain("without a role-level or role-in-database setting of its own");
  });

  test("an absent or empty plane gives nothing", () => {
    expect(sessionTimeoutFinding(an({}))).toBeNull();
    expect(sessionTimeoutFinding(withSt([]))).toBeNull();
  });

  test("numeric columns arriving as strings are read", () => {
    expect(sessionTimeoutFinding(withSt([{ ...dbTx, value_ms: "5000" }]))).not.toBeNull();
  });
});

// Row shapes from QUERIES.notifyQueue on a PG 17 container with a listener that
// ran LISTEN then BEGIN and sat idle (no backend_xmin, so xminHolders is blind).
const queue = (over: Record<string, unknown> = {}): SqlRow => ({
  queue_usage: 0.625,
  max_pages: "1048576",
  block_size: "8192",
  hidden_sessions: 0,
  oldest_pid: 283,
  oldest_role: "postgres",
  oldest_state: "idle in transaction",
  oldest_xact_s: 5400,
  oldest_idle_in_xact_s: 5390,
  ...over,
});
const withQ = (row: SqlRow | null) => an({ notifyQueue: row ? [row] : [] });

describe("notifyQueueFinding", () => {
  test("half full is med, 90% is high, under half is nothing", () => {
    expect(notifyQueueFinding(withQ(queue({ queue_usage: 0.5 })))?.severity).toBe("med");
    expect(notifyQueueFinding(withQ(queue({ queue_usage: 0.89 })))?.severity).toBe("med");
    expect(notifyQueueFinding(withQ(queue({ queue_usage: 0.9 })))?.severity).toBe("high");
    expect(notifyQueueFinding(withQ(queue({ queue_usage: 0.4999 })))).toBeNull();
    expect(notifyQueueFinding(withQ(queue({ queue_usage: 0 })))).toBeNull();
  });

  test("the title carries the percentage; commits fail when it fills", () => {
    const f = notifyQueueFinding(withQ(queue({ queue_usage: 0.625 })));
    expect(f?.heuristicId).toBe("notify_queue_filling");
    expect(f?.title).toContain("62.5%");
    expect(f?.evidence).toContain("fail at commit");
  });

  test("evidence names the oldest open transaction as a candidate, not as the proven listener", () => {
    const f = notifyQueueFinding(withQ(queue()));
    expect(f?.evidence).toContain("pid 283");
    expect(f?.evidence).toContain("idle in transaction");
    expect(f?.evidence).toContain("1.5 h");
    expect(f?.evidence).toContain("not visible over SQL which session is listening");
    expect(f?.evidence).toContain("NOTIFY queue is");
    expect(f?.evidence).not.toContain("is the listener");
  });

  test("queue capacity is quoted when the server reports it", () => {
    const f = notifyQueueFinding(withQ(queue()));
    expect(f?.evidence).toContain("8.0 GB");
    const old = notifyQueueFinding(withQ(queue({ max_pages: null })));
    expect(old?.evidence).not.toContain("GB");
  });

  test("sessions hidden by missing privileges are said, not read as no open transaction", () => {
    const f = notifyQueueFinding(
      withQ(
        queue({
          oldest_pid: null,
          oldest_role: null,
          oldest_state: null,
          oldest_xact_s: null,
          oldest_idle_in_xact_s: null,
          hidden_sessions: 3,
        }),
      ),
    );
    expect(f?.evidence).toContain("3 other session(s)");
    expect(f?.evidence).toContain("pg_read_all_stats");
    expect(f?.evidence).not.toContain("pid ");
  });

  test("an absent plane or an empty row gives nothing", () => {
    expect(notifyQueueFinding(an({}))).toBeNull();
    expect(notifyQueueFinding(withQ(null))).toBeNull();
    expect(notifyQueueFinding(withQ(queue({ queue_usage: null })))).toBeNull();
  });
});
