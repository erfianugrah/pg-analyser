/**
 * Run the vendored Splinter lints against a real generic Postgres that has
 * no Supabase roles. A missing role must not abort unrelated lints.
 *
 * Usage (against a THROWAWAY database; creates and drops one public table):
 *   PG_ANALYSER_TEST_DB_URL=postgres://... bun acceptance/live-splinter.ts
 */
import { collectSplinterLints } from "../src/splinter.ts";
import { DirectSqlRunner } from "../src/sqlrunner.ts";

const url = process.env.PG_ANALYSER_TEST_DB_URL;
if (!url) {
  console.error("PG_ANALYSER_TEST_DB_URL is not set - no live database to verify against");
  process.exit(1);
}

const runner = new DirectSqlRunner(url);
try {
  const roles = await runner.run(
    "SELECT to_regrole('anon') AS anon, to_regrole('authenticated') AS authenticated",
  );
  if (roles[0]?.anon !== null || roles[0]?.authenticated !== null) {
    throw new Error("this acceptance case requires a database without anon/authenticated roles");
  }

  await runner.run("CREATE TABLE IF NOT EXISTS public.pg_analyser_no_pk_probe (id integer)");
  const lints = await collectSplinterLints(runner);
  if (!lints.some((lint) => lint.name === "no_primary_key")) {
    throw new Error("Splinter completed without reporting the no_primary_key probe table");
  }
  const performance = lints.filter((lint) => lint.categories?.includes("PERFORMANCE")).length;
  const security = lints.filter((lint) => lint.categories?.includes("SECURITY")).length;
  console.log(
    `  Splinter without Supabase roles: ${lints.length} lints (${performance} perf, ${security} sec)`,
  );
} finally {
  await runner.run("DROP TABLE IF EXISTS public.pg_analyser_no_pk_probe").catch(() => []);
  await runner.close();
}
