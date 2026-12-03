import { describe, expect, test } from "bun:test";
import { rpcSerializationFinding } from "../src/rpcretry.ts";
import { RAISE_40001_PATTERN, RPC_QUERIES } from "../src/rpcretrysql.ts";
import type { Analysis, SqlRow } from "../src/schemas.ts";

type Planes = { rows?: SqlRow[]; dataApiSchemas?: string[] | null };
const make = (p: Planes): Analysis =>
  ({
    dataApi: p.dataApiSchemas === undefined ? null : { schemas: p.dataApiSchemas, usage: null },
    sql: { rpcSerializationFns: p.rows },
  }) as unknown as Analysis;

// Row shape as QUERIES.rpcSerializationFns returns it (supabase/postgres
// 17.11.0.018 container, see docs/heuristics.md): the database counters repeat
// on every row.
const row = (over: Partial<SqlRow> = {}): SqlRow => ({
  schema: "public",
  fn: "public.rs_raise_40001()",
  lang: "plpgsql",
  anon_exec: true,
  auth_exec: true,
  service_exec: true,
  has_handler: false,
  xact_commit: null,
  xact_rollback: null,
  stats_age: null,
  ...over,
});

describe("rpcSerializationFinding", () => {
  test("an anon-callable function in the default exposed schema is high, with the mechanism and its limits", () => {
    const f = rpcSerializationFinding(make({ rows: [row()] }));
    expect(f?.heuristicId).toBe("rpc_raises_serialization_failure");
    expect(f?.severity).toBe("high");
    expect(f?.category).toBe("Performance");
    expect(f?.title).toBe(
      "1 API-callable function can raise SQLSTATE 40001 (serialization_failure)",
    );
    const ev = f?.evidence ?? "";
    expect(ev).toContain("public.rs_raise_40001()");
    expect(ev).toContain("anon, authenticated, service_role");
    // the schemas were not read from the project: say it was assumed
    expect(ev).toContain("assumed");
    expect(ev).toContain("public, graphql_public");
    // the mechanism, both sides of the version split, and what was not checked
    expect(ev).toContain("without a bound");
    expect(ev).toContain("14.x");
    expect(ev).toContain("16.0");
    expect(ev).toContain("not checked");
    expect(ev).toContain("957 bytes");
    // matched on source text: the catalog cannot say whether a call path reaches it
    expect(ev).toContain("matched on the function source text");
    // never the body
    expect(ev).not.toContain("raise exception");
  });

  test("only service_role can execute: med", () => {
    const f = rpcSerializationFinding(
      make({ rows: [row({ anon_exec: false, auth_exec: false, service_exec: true })] }),
    );
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("service_role");
    expect(f?.evidence).not.toContain("anon, ");
  });

  test("anon-callable but every such function has an EXCEPTION block: med, and the block is named", () => {
    const f = rpcSerializationFinding(make({ rows: [row({ has_handler: true })] }));
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("EXCEPTION ... WHEN block");
  });

  test("one anon-callable function without a handler keeps it high", () => {
    const f = rpcSerializationFinding(
      make({
        rows: [
          row({ fn: "public.a()", has_handler: true }),
          row({ fn: "public.b()", has_handler: false }),
        ],
      }),
    );
    expect(f?.severity).toBe("high");
    expect(f?.title).toContain("2 API-callable functions can raise");
  });

  test("functions outside the project's exposed schemas are ignored, and a read config is not called assumed", () => {
    const rows = [
      row({ schema: "internal", fn: "internal.rs_raise_40001()" }),
      row({ schema: "api", fn: "api.checkout(p_id uuid)" }),
    ];
    const f = rpcSerializationFinding(make({ rows, dataApiSchemas: ["api"] }));
    expect(f?.title).toContain("1 API-callable function can raise");
    expect(f?.evidence).toContain("api.checkout(p_id uuid)");
    expect(f?.evidence).not.toContain("internal.rs_raise_40001()");
    expect(f?.evidence).toContain("exposed schemas: api");
    expect(f?.evidence).not.toContain("assumed");
    expect(
      rpcSerializationFinding(
        make({ rows: [row({ schema: "internal" })], dataApiSchemas: ["api"] }),
      ),
    ).toBeNull();
  });

  test("a function none of anon, authenticated, service_role can execute is not API-callable", () => {
    expect(
      rpcSerializationFinding(
        make({ rows: [row({ anon_exec: false, auth_exec: false, service_exec: false })] }),
      ),
    ).toBeNull();
  });

  test("absent plane (older analysis.json) and empty plane give nothing", () => {
    expect(rpcSerializationFinding(make({}))).toBeNull();
    expect(rpcSerializationFinding(make({ rows: [] }))).toBeNull();
  });

  test("the list is capped at 10 and counts the rest", () => {
    const rows = Array.from({ length: 13 }, (_, i) => row({ fn: `public.f${i}()` }));
    const f = rpcSerializationFinding(make({ rows }));
    expect(f?.title).toContain("13 API-callable functions");
    expect(f?.evidence).toContain("public.f9()");
    expect(f?.evidence).not.toContain("public.f10()");
    expect(f?.evidence).toContain("3 more");
  });

  test("the rollback counters corroborate and do not prove: numbers, window, and the counter-hypothesis", () => {
    const f = rpcSerializationFinding(
      make({
        rows: [
          row({ xact_commit: 1_000_000, xact_rollback: 5_000_000, stats_age: "12 days 03:00:00" }),
        ],
      }),
    );
    const ev = f?.evidence ?? "";
    expect(ev).toContain("5,000,000 rollbacks");
    expect(ev).toContain("1,000,000 commits");
    expect(ev).toContain("12 days");
    expect(ev).toContain("one rollback");
    expect(ev).toContain("also rolls back");
    // the counters never change the grade
    expect(f?.severity).toBe("high");
  });

  test("no counters, no corroboration sentence", () => {
    const f = rpcSerializationFinding(make({ rows: [row()] }));
    expect(f?.evidence).not.toContain("rollbacks");
  });

  test("the card carries the catalogued remediation (other SQLSTATE or PTxyz) and verified references", () => {
    const f = rpcSerializationFinding(make({ rows: [row()] }));
    expect(f?.remediation).toContain("P0001");
    expect(f?.remediation).toContain("PT");
    expect(f?.docUrl).toContain("postgrest");
    expect(f?.whyItMatters).toContain("MultiXact");
  });
});

describe("QUERIES.rpcSerializationFns (text checks; the behaviour is in docs/heuristics.md)", () => {
  const sql = RPC_QUERIES.rpcSerializationFns;
  test("reads the catalog only and never returns the function body", () => {
    const select = /\bselect\b[\s\S]*?\bfrom pg_proc\b/i.exec(sql)?.[0] ?? "";
    // the source is only ever tested (x.src ~* ...), never selected as a column
    expect(select).not.toMatch(/(^|,)\s*(x\.src|p\.prosrc)\s*(,|as\b|$)/m);
    expect(select).not.toMatch(/\bas (src|prosrc|body|source)\b/);
    expect(select).toContain("x.src ~*");
    expect(sql).toContain("from pg_proc");
  });
  test("matches the RAISE forms the PL/pgSQL manual lists, for both spellings of the code", () => {
    expect(sql).toContain("errcode");
    expect(sql).toContain("sqlstate");
    expect(sql).toContain("40001");
    expect(sql).toContain("serialization_failure");
  });
  test("plpgsql functions only, not procedures or trigger functions, app schemas only", () => {
    expect(sql).toContain("'plpgsql'");
    expect(sql).toContain("prokind = 'f'");
    expect(sql).toContain("trigger");
    expect(sql).toContain("not in (");
  });
  test("roles are joined from pg_roles so a database without anon returns rows, not an error", () => {
    expect(sql).toContain("left join pg_roles");
    expect(sql).not.toMatch(/has_function_privilege\s*\(\s*'/);
  });
});

// The pattern is a PostgreSQL ARE (~*); \m and \M are word-start and word-end
// there. JavaScript has \b for both, so the same text runs here as a regression
// check of what each function body matches. The bodies are the ones created on
// supabase/postgres 17.11.0.018 (docs/heuristics.md): each "matches" one raised
// SQLSTATE 40001 when called, each "skips" did not (a notice, 40002, P0001,
// PT409, 40P01, or no RAISE at all).
describe("RAISE_40001_PATTERN on the function bodies checked on a container", () => {
  const js = new RegExp(RAISE_40001_PATTERN.replaceAll("\\m", "\\b").replaceAll("\\M", "\\b"), "i");
  // the SQL strips comments before matching; do the same here
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
  const matches = (src: string) => js.test(strip(src));

  const hits: Record<string, string> = {
    "errcode number": "begin raise exception 'try again' using errcode = '40001'; end",
    "errcode condition name":
      "begin raise exception 'try again' using errcode = 'serialization_failure'; end",
    "RAISE SQLSTATE": "begin raise sqlstate '40001'; end",
    "RAISE EXCEPTION SQLSTATE": "begin RAISE EXCEPTION SQLSTATE '40001' USING MESSAGE = 'x'; end",
    "RAISE condition name": "begin raise serialization_failure; end",
    "RAISE EXCEPTION condition name":
      "begin RAISE EXCEPTION serialization_failure USING MESSAGE = 'x'; end",
    "RAISE USING only": "begin raise using message = 'x', errcode = '40001'; end",
    "dollar-quoted code": "begin raise exception 'x' using errcode = $$40001$$; end",
    "upper case": "begin RAISE EXCEPTION 'x' USING ERRCODE = '40001'; end",
    "multi-line":
      "begin\n if p_id > 0 then\n raise exception 'conflict on %', p_id\n using errcode = '40001',\n hint = 'retry';\n end if; return 1; end",
    "inside a handler block":
      "begin begin raise exception 'x' using errcode = '40001'; exception when serialization_failure then raise sqlstate 'PT409' using message = 'retry'; end; end",
  };
  for (const [name, src] of Object.entries(hits)) {
    test(`matches: ${name}`, () => expect(matches(src)).toBe(true));
  }

  const skips: Record<string, string> = {
    "another errcode": "begin raise exception 'x' using errcode = 'P0001'; end",
    "NOTICE with the code": "begin raise notice 'x' using errcode = '40001'; end",
    "WARNING with the condition":
      "begin raise warning 'x' using errcode = 'serialization_failure'; end",
    "commented out":
      "begin\n -- raise exception 'x' using errcode = '40001';\n /* raise serialization_failure; */\n raise exception 'x' using errcode = '40002'; end",
    "bare re-raise in a handler":
      "begin perform 1; exception when serialization_failure then raise; end",
    PT409: "begin raise sqlstate 'PT409' using message = 'retry'; end",
    deadlock: "begin raise exception 'x' using errcode = '40P01'; end",
    "no RAISE": "begin return 1; end",
  };
  for (const [name, src] of Object.entries(skips)) {
    test(`skips: ${name}`, () => expect(matches(src)).toBe(false));
  }
});
