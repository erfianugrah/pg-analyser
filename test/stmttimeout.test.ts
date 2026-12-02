import { describe, expect, test } from "bun:test";
import type { Analysis, SqlRow } from "../src/schemas.ts";
import { logGrepQuery, QUERIES } from "../src/sql.ts";
import { parseTimeoutLog, timeoutRiskFinding } from "../src/stmttimeout.ts";

// Only the planes the finding reads; the function touches nothing else.
const withPlanes = (timeoutRisk: SqlRow[], timeoutLog: Analysis["sql"]["timeoutLog"] = null) =>
  ({ sql: { timeoutRisk, timeoutLog } }) as unknown as Analysis;

const row = (over: Partial<SqlRow> = {}): SqlRow => ({
  queryid: "1",
  role: "api_role",
  calls: 1800,
  mean_ms: 44_100,
  max_ms: 48_200,
  timeout_ms: 60_000,
  timeout_src: "role",
  rpc_fn: null,
  query: "select app.refresh_events()",
  ...over,
});

const cov = { method: "grep" as const, files: 2, bytesScanned: 32_000_000, truncated: false };

describe("timeoutRiskFinding", () => {
  test("a refresh at 80% of the role's 60 s fuse fires, med because the mean is also high", () => {
    const f = timeoutRiskFinding(withPlanes([row()]), null);
    expect(f?.heuristicId).toBe("statement_timeout_headroom");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("80% of its statement_timeout");
    expect(f?.title).toContain("48.2 s of 60.0 s");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("select app.refresh_events()");
    expect(ev).toContain("1,800 calls, mean 44.1 s, max 48.2 s");
    expect(ev).toContain("role api_role, from a role-level setting");
    expect(ev).toContain("session-level or function-level SET is not visible");
  });

  test("only the max near the fuse is low: one slow execution, mean far below", () => {
    const f = timeoutRiskFinding(withPlanes([row({ mean_ms: 9_000, max_ms: 46_000 })]), null);
    expect(f?.severity).toBe("low");
  });

  test("below 75%, or under the call floor, or a missing timeout: nothing", () => {
    expect(timeoutRiskFinding(withPlanes([row({ max_ms: 44_000 })]), null)).toBeNull();
    expect(timeoutRiskFinding(withPlanes([row({ calls: 3 })]), null)).toBeNull();
    expect(timeoutRiskFinding(withPlanes([row({ timeout_ms: null })]), null)).toBeNull();
    expect(timeoutRiskFinding(withPlanes([]), null)).toBeNull();
  });

  test("the database-level source and the PostgREST function are named", () => {
    const f = timeoutRiskFinding(
      withPlanes([row({ timeout_src: "database", rpc_fn: '"app"."refresh_events"' })]),
      null,
    );
    expect(f?.evidence).toContain('via "app"."refresh_events"');
    expect(f?.evidence).toContain("from a database-level setting");
  });

  test("a short stats window caps the grade at low and says so", () => {
    const caveat = "Low confidence: counters have only accumulated for ~2.0d (< 7d).";
    const f = timeoutRiskFinding(withPlanes([row()]), caveat);
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain(caveat);
  });

  test("log cancellations are folded into the same finding and raise it to med despite the window cap", () => {
    const log = parseTimeoutLog(
      "2026-12-02 03:00:01.123 UTC [812] api_role@appdb ERROR:  canceling statement due to statement timeout\n".repeat(
        6,
      ),
      cov,
    );
    const f = timeoutRiskFinding(
      withPlanes([row({ mean_ms: 9_000, max_ms: 46_000 })], log),
      "Low confidence: short window",
    );
    expect(f?.heuristicId).toBe("statement_timeout_headroom");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("6 cancellations in the log");
    expect(f?.evidence).toContain("6 statement-timeout cancellation(s) on 1 day");
    expect(f?.evidence).toContain("api_role (6)");
  });

  test("cancellations alone (the cancelled statements never reach pg_stat_statements) are their own finding", () => {
    const text = [
      "2026-12-01 03:00:01.123 UTC [1] api_role@appdb ERROR:  canceling statement due to statement timeout",
      "2026-12-02 03:00:01.123 UTC [2] api_role@appdb ERROR:  canceling statement due to statement timeout",
      "2026-12-03 03:00:01.123 UTC [3] api_role@appdb ERROR:  canceling statement due to statement timeout",
      "2026-12-03 04:00:01.123 UTC [4] api_role@appdb ERROR:  canceling statement due to statement timeout",
      "2026-12-03 05:00:01.123 UTC [5] api_role@appdb ERROR:  canceling statement due to statement timeout",
    ].join("\n");
    const f = timeoutRiskFinding(withPlanes([], parseTimeoutLog(text, cov)), null);
    expect(f?.heuristicId).toBe("statement_timeout_cancellations");
    expect(f?.severity).toBe("med"); // 3 distinct days
    expect(f?.title).toContain("5 statements were cancelled by statement_timeout");
    expect(f?.evidence).toContain("busiest 2026-12-03: 3");
  });

  test("fewer cancellations than the floor, with no near-miss row: nothing", () => {
    const log = parseTimeoutLog(
      "2026-12-02 03:00:01.123 UTC [1] ERROR:  canceling statement due to statement timeout",
      cov,
    );
    expect(timeoutRiskFinding(withPlanes([], log), null)).toBeNull();
  });

  test("an analysis from before the planes (empty plane, null log) skips", () => {
    expect(timeoutRiskFinding(withPlanes([], null), null)).toBeNull();
  });
});

describe("parseTimeoutLog", () => {
  test("counts per day and role from stderr lines; the STATEMENT line is never counted or kept", () => {
    const text = [
      "2026-12-02 03:00:01.123 UTC [812] api_role@appdb ERROR:  canceling statement due to statement timeout",
      "2026-12-02 03:00:01.123 UTC [812] api_role@appdb STATEMENT:  select 'canceling statement due to statement timeout' from secret_table",
      "2026-12-02 09:10:11.000 UTC [813] job_role@appdb ERROR:  canceling statement due to statement timeout",
      "2026-12-03 01:00:00.000 UTC [814] api_role@appdb ERROR:  canceling statement due to statement timeout",
      "2026-12-03 01:00:00.000 UTC [814] api_role@appdb ERROR:  canceling statement due to user request",
      "2026-12-03 01:00:05.000 UTC [815] LOG:  checkpoint complete",
    ].join("\n");
    const s = parseTimeoutLog(text, cov);
    expect(s?.total).toBe(3);
    expect(s?.days).toEqual([
      { day: "2026-12-03", count: 1 },
      { day: "2026-12-02", count: 2 },
    ]);
    expect(s?.users).toEqual([
      { user: "api_role", count: 2 },
      { user: "job_role", count: 1 },
    ]);
    expect(JSON.stringify(s)).not.toContain("secret_table");
  });

  test("csvlog rows: the user_name column, and the analyser's own application_name is skipped", () => {
    const row = (user: string, app: string) =>
      `2026-12-02 03:00:01.123 UTC,"${user}","appdb",812,"10.0.0.1:5555",65a1.32c,1,"SELECT",2026-12-02 02:59:01 UTC,5/9,0,ERROR,57014,"canceling statement due to statement timeout",,,,,,"select 1",,,"${app}","client backend",,0`;
    const s = parseTimeoutLog(`${row("api_role", "web")}\n${row("api_role", "pg-analyser")}`, cov);
    expect(s?.total).toBe(1);
    expect(s?.users).toEqual([{ user: "api_role", count: 1 }]);
  });

  test("no matching line, or empty text: null (collect records a zero with its coverage)", () => {
    expect(
      parseTimeoutLog("2026-12-02 03:00:01 UTC [1] LOG:  checkpoint complete", cov),
    ).toBeNull();
    expect(parseTimeoutLog("", cov)).toBeNull();
  });

  test("a format with no role in the prefix still counts, with no users", () => {
    const s = parseTimeoutLog(
      "2026-12-02 03:00:01.123 UTC [812] ERROR:  canceling statement due to statement timeout",
      cov,
    );
    expect(s?.total).toBe(1);
    expect(s?.users).toEqual([]);
  });
});

describe("log grep pattern and timeoutRisk SQL", () => {
  test("the server-side filter fetches the cancellation line as well as the restart lines", () => {
    const q = logGrepQuery("postgresql-2026-12-02.log", 0, 1000);
    expect(q).toContain("canceling statement due to statement timeout");
    expect(q).toContain("database system is shut down");
  });

  test("timeoutRisk follows the documented precedence and is rewritten for a non-default pgss schema", () => {
    const sql = QUERIES.timeoutRisk;
    // role+database, then role, then database; 0 (disabled) never reported
    expect(sql).toMatch(
      /order by \(c\.setrole <> 0 and c\.setdatabase <> 0\) desc,\s+\(c\.setrole <> 0\) desc,\s+\(c\.setdatabase <> 0\) desc/,
    );
    expect(sql).toContain("timeout_ms > 0");
    expect(sql).toContain("pg_db_role_setting");
  });
});
