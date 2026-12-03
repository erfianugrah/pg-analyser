/**
 * Roles the platform creates and owns, so a detector that looks for "a role you
 * made" can skip them. Pure (no imports): sql.ts builds SQL fragments from it
 * and src/rolesignals.ts applies it in JS, so there is one list.
 *
 * Source: Supabase Studio's own list of platform roles,
 * apps/studio/components/interfaces/Database/Roles/Roles.constants.ts in
 * github.com/supabase/supabase (SUPABASE_ROLES + SUPABASE_ROLE_PREFIXES; read
 * 2026-12-03), plus `postgres` (SYSTEM_ROLES in the same file) and every
 * pg_* predefined role. The Supabase roles guide (docs "Postgres Roles")
 * describes the same set: postgres, anon, authenticator, authenticated,
 * service_role, supabase_auth_admin, supabase_storage_admin, supabase_etl_admin,
 * dashboard_user, supabase_admin. supabase_realtime_admin is created by the
 * Realtime service's own schema SQL (supabase/realtime repo, a nologin role
 * that owns the realtime.* functions).
 *
 * Not a security boundary: a customer can create a role with one of these
 * names. A custom role that reuses a name is skipped here; the detectors say
 * "not a platform-managed name", never "not privileged".
 */
export const MANAGED_ROLES: readonly string[] = [
  "postgres",
  "anon",
  "authenticated",
  "authenticator",
  "service_role",
  "dashboard_user",
  "supabase_admin",
  "supabase_privileged_role",
  "supabase_auth_admin",
  "supabase_storage_admin",
  "supabase_functions_admin",
  "supabase_read_only_user",
  "supabase_realtime_admin",
  "supabase_replication_admin",
  "supabase_etl_admin",
  "pgbouncer",
  "pgsodium_keyholder",
  "pgsodium_keyiduser",
  "pgsodium_keymaker",
  "pgtle_admin",
  "cli_login_postgres",
];

/** Platform roles whose names carry a variable suffix (support_ro_<id>). */
export const MANAGED_ROLE_PREFIXES: readonly string[] = ["support_ro_"];

const MANAGED = new Set(MANAGED_ROLES);

/** True for a role the platform (or Postgres itself) owns. */
export function isManagedRole(name: string): boolean {
  return (
    MANAGED.has(name) ||
    name.startsWith("pg_") ||
    MANAGED_ROLE_PREFIXES.some((p) => name.startsWith(p))
  );
}

const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** MANAGED_ROLES as a SQL `IN (...)` list body. */
export const MANAGED_ROLES_SQL = MANAGED_ROLES.map(lit).join(", ");

/**
 * SQL predicate that is true for a managed role name in column `col`: the
 * listed names, pg_* predefined roles and the prefixed platform roles.
 * `_` is escaped so a LIKE prefix matches the underscore literally.
 */
export const managedRoleSql = (col: string): string =>
  `(${col} in (${MANAGED_ROLES_SQL}) or ${col} like 'pg\\_%'${MANAGED_ROLE_PREFIXES.map(
    (p) => ` or ${col} like ${lit(`${p.replaceAll("_", "\\_")}%`)}`,
  ).join("")})`;
