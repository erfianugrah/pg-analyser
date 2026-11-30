import { z } from "zod";
import { Advisor, type SqlRow } from "./schemas.ts";
// Bun embeds this at build time, so the compiled binary stays self-contained.
import SPLINTER_SQL from "./splinter.sql" with { type: "text" };
import type { SqlRunner } from "./sqlrunner.ts";

/**
 * Self-hosted Performance Advisor. Supabase's hosted `advisors/performance`
 * endpoint runs the `splinter` lint SQL server-side and currently 400s on the
 * multi-statement storage-buckets lint (SQLSTATE 42601, prepared-statement
 * path). When a superuser `--db-url` is available we run the same splinter SQL
 * ourselves over the simple-query protocol, which tolerates multiple statements
 * in one command - giving PERFORMANCE lints regardless of the hosted bug.
 */

export { SPLINTER_SQL };

const ROLE_PRIVILEGE_GUARDS = `
create or replace function pg_temp.splinter_has_table_privilege(role_name text, table_oid oid, privilege text)
returns boolean language sql stable set search_path = pg_catalog as $$
  select case when to_regrole(role_name) is null then false
    else pg_catalog.has_table_privilege(role_name, table_oid, privilege) end
$$;
create or replace function pg_temp.splinter_has_column_privilege(role_name text, table_oid oid, column_number smallint, privilege text)
returns boolean language sql stable set search_path = pg_catalog as $$
  select case when to_regrole(role_name) is null then false
    else pg_catalog.has_column_privilege(role_name, table_oid, column_number, privilege) end
$$;
create or replace function pg_temp.splinter_has_function_privilege(role_name text, function_oid oid, privilege text)
returns boolean language sql stable set search_path = pg_catalog as $$
  select case when to_regrole(role_name) is null then false
    else pg_catalog.has_function_privilege(role_name, function_oid, privilege) end
$$;
`;

/**
 * Supabase's lints pass role names as text to has_*_privilege. Postgres
 * raises when that role does not exist, which otherwise aborts every lint on
 * a generic self-hosted database. Temporary helpers make only those checks
 * false for absent roles; no roles are created and the vendored SQL is
 * unchanged for upstream drift checks.
 */
export function splinterSqlForPostgres(): string {
  const guarded = SPLINTER_SQL.replaceAll(
    "pg_catalog.has_table_privilege(",
    "pg_temp.splinter_has_table_privilege(",
  )
    .replaceAll("pg_catalog.has_column_privilege(", "pg_temp.splinter_has_column_privilege(")
    .replaceAll("pg_catalog.has_function_privilege(", "pg_temp.splinter_has_function_privilege(");
  return ROLE_PRIVILEGE_GUARDS + guarded;
}

/**
 * Roles the vendored lints pass by name to has_*_privilege (anon, authenticated;
 * service_role is never passed). `to_regrole` never raises and the query is a
 * plain read-only SELECT, so it works on a read-only transaction, a hot standby
 * and a database where TEMP was revoked - unlike the helper DDL below.
 */
const ROLE_PROBE_SQL = `select to_regrole('anon') is not null as anon,
  to_regrole('authenticated') is not null as authenticated`;

/**
 * True when the helper functions are needed: a guarded role is absent, or the
 * probe failed / returned nothing (unknown -> keep the guarded behaviour).
 */
async function splinterNeedsRoleGuards(runner: SqlRunner): Promise<boolean> {
  try {
    const row = (await runner.run(ROLE_PROBE_SQL))[0];
    if (!row) return true;
    return !(row.anon === true && row.authenticated === true);
  } catch {
    return true;
  }
}

/** Validate all splinter lint rows against the Advisor schema. */
export function parseSplinterLints(rows: unknown[]): Advisor[] {
  return z.array(Advisor).parse(rows);
}

const inCategory = (l: Advisor, cat: string) => (l.categories ?? []).includes(cat);

/** Keep only PERFORMANCE-category lints. */
export function parseSplinterPerfLints(rows: unknown[]): Advisor[] {
  return parseSplinterLints(rows).filter((l) => inCategory(l, "PERFORMANCE"));
}

/** Keep only SECURITY-category lints. */
export function parseSplinterSecurityLints(rows: unknown[]): Advisor[] {
  return parseSplinterLints(rows).filter((l) => inCategory(l, "SECURITY"));
}

/**
 * Run splinter over a multi-statement-capable runner (DirectSqlRunner) and
 * return ALL validated lints (both PERFORMANCE and SECURITY). The lint SELECT
 * is the largest of the result sets returned (the leading `set local` /
 * `do $$..$$` setup statements return empty sets). Returns [] on a runner
 * without multi-statement support (the PAT read-only tier). Caller filters by
 * category - running once populates both advisor planes in no-PAT mode.
 */
export async function collectSplinterLints(runner: SqlRunner): Promise<Advisor[]> {
  if (!runner.runMulti) return [];
  // Helpers are pg_temp DDL: only pay that (and its failure modes) when a
  // guarded role is actually absent. Otherwise run the vendored SQL unchanged.
  const sql = (await splinterNeedsRoleGuards(runner)) ? splinterSqlForPostgres() : SPLINTER_SQL;
  const sets = await runner.runMulti(sql);
  let lints: SqlRow[] = [];
  for (const s of sets) if (s.length > lints.length) lints = s;
  return parseSplinterLints(lints);
}

/** Back-compat: perf-only splinter collection. */
export async function collectSplinterPerfLints(runner: SqlRunner): Promise<Advisor[]> {
  return (await collectSplinterLints(runner)).filter((l) => inCategory(l, "PERFORMANCE"));
}
