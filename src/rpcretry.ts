/**
 * RPC functions that raise SQLSTATE 40001 (work-pg-analyser#66).
 *
 * QUERIES.rpcSerializationFns (src/rpcretrysql.ts) lists plpgsql functions in
 * application schemas whose source contains a RAISE of 40001 / serialization_failure,
 * with who may EXECUTE them. This module keeps the ones in the project's Data API
 * exposed schemas and grades them by who can call them.
 *
 * Why it matters (supabase-lab rpc-serialization-retry, local containers, n = 3
 * per arm): PostgREST 12.2.12, 13.0.8 and 14.18 run every request in a
 * hasql-transaction 1.0.1.4 transaction that retries a 40001 with no bound and no
 * delay. A function that raises 40001 every time therefore never answers: no
 * response in 5 s (9 of 9), the attempt counter still rising 120 s after the client
 * left, and the role's statement_timeout did not end it; two such loops whose clients
 * had gone held both connections of a pool of 2 and an unrelated request got
 * 504 PGRST003. Each attempt wrote 957 bytes to the Postgres log, and with another
 * transaction holding FOR SHARE / FOR KEY SHARE on the same rows each attempt
 * created one MultiXactId. 16.0 and 16.6 answer HTTP 500 with code 40001 after one
 * attempt (PostgREST pull request 4222, release v16.0). A genuine serialization
 * conflict is retried on the old versions too but ends when the conflict clears,
 * and 40P01 raised by a function is not retried. Which PostgREST build a project
 * runs is not collected, so the card states both sides and says it was not checked.
 *
 * A rule may report a signal; it may only assert a cause the data can discriminate.
 * The match is on source text: the catalog cannot say whether a call path reaches
 * the RAISE, so the title says "can raise", and an EXCEPTION ... WHEN block in the
 * same source (which may catch it) caps the grade at med. The function body is
 * never collected or printed. Skips when the plane is absent (older analysis.json).
 */
import { DEFAULT_EXPOSED_SCHEMAS } from "./dataapi.ts";
import type { Finding, Severity } from "./findings.ts";
import { meta } from "./heuristics.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

const MAX_LISTED = 10;

const truthy = (v: unknown): boolean => v === true || v === "t" || v === "true";
const str = (v: unknown): string => (v == null ? "" : String(v));
const num = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");

interface RpcFn {
  schema: string;
  fn: string;
  anon: boolean;
  auth: boolean;
  service: boolean;
  handler: boolean;
}

const read = (r: SqlRow): RpcFn => ({
  schema: str(r.schema),
  fn: str(r.fn),
  anon: truthy(r.anon_exec),
  auth: truthy(r.auth_exec),
  service: truthy(r.service_exec),
  handler: truthy(r.has_handler),
});

function line(f: RpcFn): string {
  const who = [f.anon && "anon", f.auth && "authenticated", f.service && "service_role"].filter(
    (x): x is string => typeof x === "string",
  );
  const handler = f.handler
    ? "; its source has an EXCEPTION ... WHEN block, which may catch the raise"
    : "";
  return `${f.fn} (executable by ${who.join(", ")}${handler})`;
}

export function rpcSerializationFinding(a: Analysis): Finding | null {
  const rows = a.sql.rpcSerializationFns ?? [];
  if (rows.length === 0) return null;
  const schemasKnown = Array.isArray(a.dataApi?.schemas);
  const schemas = a.dataApi?.schemas ?? DEFAULT_EXPOSED_SCHEMAS;
  // PostgREST serves a function to a role that can execute it in an exposed schema.
  const fns = rows
    .map(read)
    .filter((f) => f.fn !== "" && schemas.includes(f.schema) && (f.anon || f.auth || f.service));
  if (fns.length === 0) return null;

  // anon / authenticated hold the two API keys' roles; a RAISE with a handler may
  // never reach the client, so it alone does not make the grade high.
  const severity: Severity = fns.some((f) => (f.anon || f.auth) && !f.handler) ? "high" : "med";
  const n = fns.length;
  const schemasNote = schemasKnown
    ? `exposed schemas: ${schemas.join(", ")}`
    : `exposed schemas assumed to be Supabase's default (${schemas.join(", ")}); the project's PostgREST config was not read`;
  const listed = fns.slice(0, MAX_LISTED).map(line).join("; ");
  const more = n > MAX_LISTED ? `; and ${n - MAX_LISTED} more` : "";

  const commit = num(rows[0]?.xact_commit);
  const rollback = num(rows[0]?.xact_rollback);
  const age = str(rows[0]?.stats_age).split(".")[0];
  const counters =
    commit != null && rollback != null
      ? `This database has ${fmt(rollback)} rollbacks against ${fmt(commit)} commits since its statistics were last reset${age ? ` (${age} ago)` : ""}. One failed attempt is one rollback, so a loop shows up in this counter, but an application that also rolls back on error adds rollbacks too: it corroborates and does not prove.`
      : null;

  const evidence = [
    `${schemasNote}. Functions whose source contains a RAISE of SQLSTATE 40001 (serialization_failure): ${listed}${more}.`,
    "The functions were matched on the function source text, so whether a call path reaches the RAISE is not in the catalog (a RAISE under a condition that never holds, a handler that catches it, or a code held in a variable are outside what a text match can tell).",
    "PostgREST up to 14.x re-runs a call that fails with 40001 without a bound (hasql-transaction 1.0.1.4): on local builds of 12.2.12, 13.0.8 and 14.18 a function that raised 40001 got no answer in 5 s (9 of 9 trials), its attempt counter was still rising 120 s after the client left, and the role's 3 s statement_timeout did not end it. PostgREST 16.0 and later answer HTTP 500 with code 40001 after one attempt. Which PostgREST version this project runs decides which applies, and it was not checked by this run.",
    "Each failed attempt wrote 957 bytes to the Postgres log at the image's default logging (2.1 to 3.1 MB per second of loop on the test host), and with a pool of 2, two such loops whose clients had left made an unrelated request answer 504 PGRST003. A genuine serialization conflict is retried on those versions too but ends when the conflict clears; a function that raises 40001 every time does not.",
    counters,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    severity,
    category: "Performance",
    title: `${n} API-callable ${n === 1 ? "function" : "functions"} can raise SQLSTATE 40001 (serialization_failure)`,
    anchor: "#seccfg",
    evidence,
    ...meta("rpc_raises_serialization_failure"),
  };
}
