/**
 * SQL for the maintenance-signal planes (work-pg-analyser#58, part H1):
 * autovacuumDisabled, sessionTimeouts, notifyQueue. Kept out of sql.ts so
 * that file's size does not grow; sql.ts spreads MAINT_QUERIES into QUERIES.
 * All read-only SELECTs, each validated on throwaway PG 13/14/15/17/18/19
 * containers (the reproductions are quoted in docs/heuristics.md).
 *
 * The finding logic lives in maintsignals.ts.
 */
import { NON_APP_SCHEMAS_SQL } from "./appschema.ts";

/**
 * SQL expression turning the text of a time GUC (a pg_db_role_setting value,
 * `3s`, `1min`, `500`) into milliseconds: bare number = ms, units us / ms / s /
 * min / h / d (the unit set of the timeout GUCs). Yields NULL for text that
 * does not parse, which callers drop. `raw` is a SQL expression. Shared by
 * QUERIES.timeoutRisk (statement_timeout) and QUERIES.sessionTimeouts.
 */
export const gucMsSql = (
  raw: string,
): string => `case when ${raw} ~ '^\\s*[0-9]+(\\.[0-9]+)?\\s*(us|ms|s|min|h|d)?\\s*$'
          then substring(${raw} from '^\\s*([0-9.]+)')::numeric
            * case lower(coalesce(substring(${raw} from '([a-zA-Z]+)\\s*$'), 'ms'))
                when 'us' then 0.001 when 's' then 1000 when 'min' then 60000
                when 'h' then 3600000 when 'd' then 86400000 else 1 end
        end`;

// Boolean literals Postgres' reloption parser reads as false, stored verbatim
// in pg_class.reloptions (verified PG17: `false`, `off`, `f` and `0` each came
// back as typed). parse_bool accepts unique prefixes, hence the short forms.
const BOOL_FALSE = "f|fa|fal|fals|false|n|no|of|off|0";

export const MAINT_QUERIES = {
  // Application tables whose autovacuum is switched off by storage parameter
  // (`autovacuum_enabled=false` on the table, `toast.autovacuum_enabled=false`
  // on its TOAST relation). Docs (CREATE TABLE storage parameters): "If false,
  // this table will not be autovacuumed, except to prevent transaction ID
  // wraparound". Verified PG17: with the parameter off and 15,000 dead rows,
  // three naptimes produced autovacuum_count 0 and autoanalyze_count 0, while
  // an enabled twin was vacuumed and analyzed; after 150,000 transactions
  // pushed age(relfrozenxid) past the table's own autovacuum_freeze_max_age
  // (100,000), the disabled table was autovacuumed anyway (count 0 -> 5, dead
  // rows 15,000 -> 0, one autoanalyze).
  // The main table and its TOAST relation are separate switches with separate
  // relfrozenxid, so each carries its own flag, age and freeze limit (a
  // per-table autovacuum_freeze_max_age reloption beats the GUC). n_dead_tup is
  // the main table's counter; pg_stat_user_tables does not list TOAST tables.
  // Scoped to application schemas in SQL (a managed schema must not crowd the
  // cap); the size floor is applied in maintsignals.ts. Partitioned parents
  // cannot carry the parameter (relkind r / m only).
  autovacuumDisabled: /* sql */ `
    with rel as (
      select c.oid, n.nspname, c.relname, greatest(c.reltuples, 0) as reltuples,
        array_to_string(c.reloptions, ',') as mo,
        array_to_string(t.reloptions, ',') as tro,
        age(c.relfrozenxid) as main_age,
        age(t.relfrozenxid) as toast_age
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      left join pg_class t on t.oid = c.reltoastrelid
      where c.relkind in ('r', 'm')
        and n.nspname not in (${NON_APP_SCHEMAS_SQL})
        and (c.reloptions is not null or t.reloptions is not null)
    ), flags as (
      select rel.*,
        coalesce(mo ~* '(^|,)autovacuum_enabled=(${BOOL_FALSE})(,|$)', false) as main_off,
        coalesce(tro ~* '(^|,)autovacuum_enabled=(${BOOL_FALSE})(,|$)', false) as toast_off
      from rel
    )
    select
      f.nspname as schema,
      f.nspname || '.' || f.relname as "table",
      pg_total_relation_size(f.oid) as total_bytes,
      f.main_off,
      f.toast_off,
      s.n_live_tup as live_rows,
      s.n_dead_tup as dead_rows,
      round(coalesce(substring(f.mo from 'autovacuum_vacuum_threshold=([0-9]+)')::numeric,
                     current_setting('autovacuum_vacuum_threshold')::numeric)
        + coalesce(substring(f.mo from 'autovacuum_vacuum_scale_factor=([0-9.]+)')::numeric,
                   current_setting('autovacuum_vacuum_scale_factor')::numeric) * f.reltuples) as autovacuum_at,
      f.main_age,
      f.toast_age,
      coalesce(substring(f.mo from 'autovacuum_freeze_max_age=([0-9]+)')::bigint,
               current_setting('autovacuum_freeze_max_age')::bigint) as main_freeze_max_age,
      coalesce(substring(f.tro from 'autovacuum_freeze_max_age=([0-9]+)')::bigint,
               current_setting('autovacuum_freeze_max_age')::bigint) as toast_freeze_max_age,
      to_char(s.last_autovacuum, 'YYYY-MM-DD HH24:MI') as last_autovacuum
    from flags f
    left join pg_stat_user_tables s on s.relid = f.oid
    where f.main_off or f.toast_off
    order by pg_total_relation_size(f.oid) desc
    limit 50`,

  // transaction_timeout (PG17+) and idle_session_timeout (PG14+) as they reach
  // sessions: every pg_db_role_setting row for this database or for all
  // databases (setrole / setdatabase 0 = all), plus the server-level value from
  // pg_settings when it came from postgresql.conf, ALTER SYSTEM or the command
  // line. A GUC that does not exist on the server yields no rows (PG13 returns
  // none, PG14-16 only idle_session_timeout; checked on containers). A value
  // of 0 is "disabled" and a value that does not parse is dropped. These are
  // settings applied AT LOGIN and not an effective-value resolution: a
  // role-in-database row beats a role row beats a database row beats an
  // all-roles row (ALTER ROLE page), and the findings word that. A server-level
  // value masked in the analyser's own session by a database or role setting is
  // not visible (its pg_settings source reads database / user). rolcanlogin: a
  // setting on a NOLOGIN group role is never applied (SET ROLE does not
  // process role settings).
  sessionTimeouts: /* sql */ `
    with cfg as (
      select s.setrole, s.setdatabase, lower(split_part(c, '=', 1)) as name,
             substring(c from '^[^=]*=(.*)$') as raw
      from pg_db_role_setting s, unnest(s.setconfig) c
      where s.setdatabase in (0, (select oid from pg_database where datname = current_database()))
    ), picked as (
      select
        case
          when cfg.setrole <> 0 and cfg.setdatabase <> 0 then 'role in database'
          when cfg.setrole <> 0 then 'role'
          when cfg.setdatabase <> 0 then 'database'
          else 'all roles'
        end as scope,
        cfg.name, cfg.raw,
        r.rolname as role, r.rolcanlogin as role_can_login
      from cfg
      left join pg_roles r on r.oid = cfg.setrole
      where cfg.name in ('transaction_timeout', 'idle_session_timeout')
      union all
      select 'server', name, setting, null, null
      from pg_settings
      where name in ('transaction_timeout', 'idle_session_timeout')
        and source in ('configuration file', 'command line', 'environment variable')
    ), ms as (
      select picked.*, ${gucMsSql("raw")} as value_ms
      from picked
    )
    select scope, name, role, role_can_login, raw as value, round(value_ms) as value_ms
    from ms
    where value_ms > 0
    order by name, scope, role`,

  // LISTEN / NOTIFY queue. pg_notification_queue_usage() is the fraction (0..1)
  // of the queue occupied by notifications not yet processed by every
  // listener (docs, NOTIFY notes). One row. max_notify_queue_pages is absent
  // before PG17 on the containers checked (PG15 returns NULL), hence
  // current_setting(.., true). The oldest open transaction comes from
  // pg_stat_activity.xact_start: a listener that ran only LISTEN and BEGIN has
  // NO backend_xmin (reproduced PG17: state `idle in transaction`, xmin and xid
  // NULL), so xminHolders cannot see it. Another user's rows are blanked
  // without pg_read_all_stats / pg_monitor (state and backend_type NULL, query
  // `<insufficient privilege>`); hidden_sessions counts them, so an empty
  // oldest_* column is not read as "no open transaction". No query text is
  // returned. Which session LISTENs is not visible over SQL (pg_listening_channels()
  // is per-session): the server log's "NOTIFY queue is N% full" warning names
  // the pid holding the queue.
  notifyQueue: /* sql */ `
    select
      pg_notification_queue_usage() as queue_usage,
      current_setting('max_notify_queue_pages', true) as max_pages,
      current_setting('block_size') as block_size,
      (select count(*) from pg_stat_activity
        where pid <> pg_backend_pid() and datname is not null
          and query = '<insufficient privilege>') as hidden_sessions,
      o.pid as oldest_pid,
      o.usename as oldest_role,
      o.state as oldest_state,
      extract(epoch from now() - o.xact_start)::bigint as oldest_xact_s,
      (select extract(epoch from now() - min(state_change))::bigint
         from pg_stat_activity
        where backend_type = 'client backend' and pid <> pg_backend_pid()
          and state like 'idle in transaction%') as oldest_idle_in_xact_s
    from (select 1) one
    left join lateral (
      select pid, usename, state, xact_start
      from pg_stat_activity
      where backend_type = 'client backend' and pid <> pg_backend_pid()
        and xact_start is not null
      order by xact_start
      limit 1
    ) o on true`,
} as const;
