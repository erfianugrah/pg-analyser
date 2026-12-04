/**
 * SQL for the RPC serialization-failure plane (work-pg-analyser#66), kept out
 * of sql.ts so that file does not grow (sql.ts spreads RPC_QUERIES into
 * QUERIES). The finding logic lives in rpcretry.ts. Read-only catalog SELECT,
 * both SQL tiers; the reproductions are quoted in docs/heuristics.md.
 *
 * PL/pgSQL accepts these RAISE forms (PostgreSQL manual, "Errors and Messages",
 * https://www.postgresql.org/docs/current/plpgsql-errors-and-messages.html):
 *   RAISE [ level ] 'format' [, expression ...] [ USING option = expression ... ];
 *   RAISE [ level ] condition_name [ USING option = expression ... ];
 *   RAISE [ level ] SQLSTATE 'sqlstate' [ USING option = expression ... ];
 *   RAISE [ level ] USING option = expression [, ...];
 * level is DEBUG, LOG, INFO, NOTICE, WARNING or EXCEPTION, EXCEPTION being the
 * default; only EXCEPTION aborts, so the pattern skips the other five. The
 * ERRCODE option takes a condition name or a five-character SQLSTATE, so each
 * spelling of 40001 is matched: `USING ERRCODE = '40001'`, `USING ERRCODE =
 * 'serialization_failure'`, `RAISE SQLSTATE '40001'`, `RAISE serialization_failure`
 * (with or without EXCEPTION), and a dollar-quoted code. A code held in a
 * variable (`USING ERRCODE = v_code`) cannot be read from the text.
 *
 * simplify: the match is on text; if a report shows a false result from one of the
 * shapes below, parse prosrc with a PL/pgSQL parser. SQL comments are removed first (a commented-out
 * RAISE is not a raise; a `--` inside a string literal drops the rest of that
 * line, a false negative), a `;` inside a string literal ends the statement
 * early (also a false negative), and a string literal that holds the words
 * "raise serialization_failure" matches (a false positive), and so does a quoted
 * 'SERIALIZATION_FAILURE' in upper case, because the pattern is case-insensitive
 * while PL/pgSQL answers `unrecognized exception condition` for it (checked on
 * 17.11; the unquoted RAISE SERIALIZATION_FAILURE is downcased and does raise
 * 40001). Only plpgsql source
 * is read; SQL-language functions cannot RAISE, and another language's way to
 * raise 40001 is not matched. Trigger functions are skipped: PostgREST does not
 * serve them over /rpc.
 */
import { NON_APP_SCHEMAS_SQL } from "./appschema.ts";

// The code, either spelling, as one alternation.
const CODE = "(?:40001|serialization_failure)";
// The opening quote of a string literal for the code: ', E', " or a dollar tag.
const QUOTE = "(?:[eE]?'|\"|\\$[a-zA-Z0-9_]*\\$)";
// RAISE [EXCEPTION] directly followed by SQLSTATE '40001' or by the condition name.
const DIRECT = `\\mraise\\s+(?:exception\\s+)?(?:sqlstate\\s*${QUOTE}\\s*40001\\M|serialization_failure\\M)`;
// RAISE with no non-aborting level, then an ERRCODE option anywhere in the statement.
const OPTION = `\\mraise\\s+(?!(?:debug|log|info|notice|warning)\\M)[^;]*\\merrcode\\s*=\\s*${QUOTE}\\s*${CODE}\\M`;
/** The source patterns, exported so a test can run them on sample text. */
export const RAISE_40001_PATTERN = `${DIRECT}|${OPTION}`;

export const RPC_QUERIES = {
  // One row per plpgsql function in an application schema whose source raises
  // 40001. The caller filters to the project's exposed schemas (the Management
  // API's db_schema, else Supabase's default), so this plane does not need the
  // PAT. anon / authenticated / service_role EXECUTE needs USAGE on the schema
  // as well (PostgREST must be able to see the function); the roles come from
  // pg_roles so a database without one returns false for it, not an error
  // (has_function_privilege raises on an unknown role name; same shape as
  // extensionAnonTables). has_handler: the source has an EXCEPTION ... WHEN
  // block, which may catch the raise. The database's own rollback and commit
  // counters ride on every row (one row of pg_stat_database; counted since
  // stats_reset), so the finding can quote them without a second plane. The
  // function body is never in the output.
  rpcSerializationFns: /* sql */ `
    select
      n.nspname as schema,
      n.nspname || '.' || p.proname
        || '(' || pg_get_function_identity_arguments(p.oid) || ')' as fn,
      l.lanname as lang,
      x.anon_exec,
      x.auth_exec,
      x.service_exec,
      x.src ~* '\\mexception\\s+when\\M' as has_handler,
      d.xact_commit,
      d.xact_rollback,
      (now() - d.stats_reset)::text as stats_age
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    join pg_language l on l.oid = p.prolang
    left join pg_roles ra on ra.rolname = 'anon'
    left join pg_roles rh on rh.rolname = 'authenticated'
    left join pg_roles rs on rs.rolname = 'service_role'
    left join pg_stat_database d on d.datname = current_database()
    cross join lateral (
      select
        regexp_replace(regexp_replace(p.prosrc, '/\\*.*?\\*/', '', 'g'), '--[^\\n]*', '', 'g') as src,
        coalesce(has_schema_privilege(ra.oid, n.oid, 'USAGE')
          and has_function_privilege(ra.oid, p.oid, 'EXECUTE'), false) as anon_exec,
        coalesce(has_schema_privilege(rh.oid, n.oid, 'USAGE')
          and has_function_privilege(rh.oid, p.oid, 'EXECUTE'), false) as auth_exec,
        coalesce(has_schema_privilege(rs.oid, n.oid, 'USAGE')
          and has_function_privilege(rs.oid, p.oid, 'EXECUTE'), false) as service_exec
    ) x
    where l.lanname = 'plpgsql'
      and p.prokind = 'f'
      and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype)
      and n.nspname not in (${NON_APP_SCHEMAS_SQL})
      and x.src ~* '${RAISE_40001_PATTERN.replaceAll("'", "''")}'
      and (x.anon_exec or x.auth_exec or x.service_exec)
    order by (n.nspname = 'public') desc, n.nspname, p.proname
    limit 200`,
};
