/**
 * Role, privilege and attribution detectors (work-pg-analyser#58, part H2).
 *
 * Three findings, each over one SQL plane, all skipping when the plane is
 * absent (an analysis.json from before it existed):
 *
 *   privileged_custom_role         a LOGIN role that is not platform-managed and
 *                                  holds SUPERUSER, BYPASSRLS or REPLICATION
 *                                  (QUERIES.privilegedRoles);
 *   cron_job_unusual_owner         a pg_cron job whose cron.job.username is
 *                                  neither postgres nor a platform-managed role
 *                                  (QUERIES.cronJobs, username + jobid columns);
 *   extension_table_anon_writable  an extension-member table in a Data API
 *                                  exposed schema, RLS off, that anon can
 *                                  INSERT / UPDATE / DELETE / TRUNCATE
 *                                  (QUERIES.extensionAnonTables).
 *
 * A rule may report a signal; it may only assert a cause the data can
 * discriminate. So the privileged-role card says what the attribute allows and
 * which limits are absent, never that the role is misused; the cron card lists
 * jobid / jobname / username and never the command; the extension-table card
 * names the grantor recorded in the ACL, because a REVOKE only removes grants
 * made by the role that runs it (sql-revoke), which is why the same statement
 * is a no-op for the platform's default-privilege grants.
 */
import { DEFAULT_EXPOSED_SCHEMAS } from "./dataapi.ts";
import type { Finding, Severity } from "./findings.ts";
import { meta } from "./heuristics.ts";
import { isManagedRole } from "./managedroles.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

const truthy = (v: unknown): boolean => v === true || v === "t" || v === "true";
const str = (v: unknown): string => (v == null ? "" : String(v));
const MAX_LISTED = 10;
const MAX_NAMES_IN_TITLE = 3;

const names = (xs: string[]): string =>
  xs.length > MAX_NAMES_IN_TITLE
    ? `${xs.slice(0, MAX_NAMES_IN_TITLE).join(", ")} and ${xs.length - MAX_NAMES_IN_TITLE} more`
    : xs.join(", ");
const capped = (lines: string[]): string =>
  lines.length > MAX_LISTED
    ? `${lines.slice(0, MAX_LISTED).join("; ")}; and ${lines.length - MAX_LISTED} more`
    : lines.join("; ");

interface PrivRole {
  role: string;
  superuser: boolean;
  bypassrls: boolean;
  replication: boolean;
  connLimit: number;
  timeout: string | null;
  current: boolean;
}

function readRole(r: SqlRow): PrivRole | null {
  const role = str(r.role);
  if (!role || isManagedRole(role)) return null;
  const p: PrivRole = {
    role,
    superuser: truthy(r.superuser),
    bypassrls: truthy(r.bypassrls),
    replication: truthy(r.replication),
    connLimit: Number(r.conn_limit ?? -1),
    timeout:
      r.statement_timeout == null || r.statement_timeout === "" ? null : str(r.statement_timeout),
    current: truthy(r.is_current),
  };
  return p.superuser || p.bypassrls || p.replication ? p : null;
}

const attrs = (p: PrivRole): string[] =>
  [p.superuser && "SUPERUSER", p.bypassrls && "BYPASSRLS", p.replication && "REPLICATION"].filter(
    (x): x is string => typeof x === "string",
  );

/** A role-level statement_timeout of 0 is "disabled" (Postgres: 0 turns it off). */
const timeoutOff = (t: string | null): boolean => t == null || Number.parseFloat(t) === 0;

function roleLine(p: PrivRole): string {
  const conn = p.superuser
    ? "connection limit is never enforced for superusers"
    : p.connLimit < 0 || !Number.isFinite(p.connLimit)
      ? "no connection limit"
      : `connection limit ${p.connLimit}`;
  const timeout =
    p.timeout == null
      ? "no role-level statement_timeout"
      : timeoutOff(p.timeout)
        ? `role-level statement_timeout disabled (${p.timeout})`
        : `role-level statement_timeout ${p.timeout}`;
  const own = p.current ? " (the role this report connected as)" : "";
  return `${p.role}: ${attrs(p).join(", ")}; ${conn}; ${timeout}${own}`;
}

function privilegedTitle(roles: PrivRole[]): string {
  if (roles.length === 1) {
    const p = roles[0]!;
    const a = attrs(p);
    const phrase =
      a.length > 1
        ? `holds ${a.join(", ")}`
        : p.superuser
          ? "is a superuser"
          : p.bypassrls
            ? "bypasses row-level security (BYPASSRLS)"
            : "can start streaming replication (REPLICATION)";
    return `Custom login role ${p.role} ${phrase}`;
  }
  return `${roles.length} custom login roles hold SUPERUSER, BYPASSRLS or REPLICATION (${names(roles.map((p) => p.role))})`;
}

/**
 * Custom login roles with SUPERUSER, BYPASSRLS or REPLICATION. high when a
 * superuser other than this report's own connection exists, med otherwise; low
 * when the only match is the role the run connected as (the operator chose that
 * credential for the audit, so it says little about the project's own roles).
 */
export function privilegedRoleFinding(a: Analysis): Finding | null {
  const roles = (a.sql.privilegedRoles ?? []).map(readRole).filter((p): p is PrivRole => p != null);
  if (roles.length === 0) return null;
  const others = roles.filter((p) => !p.current);
  const severity: Severity =
    others.length === 0 ? "low" : others.some((p) => p.superuser) ? "high" : "med";
  const evidence = [
    `${capped(roles.map(roleLine))}.`,
    "SUPERUSER bypasses all permission checks, BYPASSRLS ignores every row-level security policy, and REPLICATION lets the role initiate streaming replication (role attributes, PostgreSQL manual).",
    "Role-level means a pg_db_role_setting row for the role (all databases or this one); a database-level or postgresql.conf statement_timeout still applies to a role with none.",
  ].join(" ");
  return {
    severity,
    category: "Security",
    title: privilegedTitle(roles),
    anchor: "#roles",
    evidence,
    ...meta("privileged_custom_role"),
  };
}

/**
 * pg_cron jobs whose owner is neither postgres nor a platform-managed role.
 * Lists jobid, jobname and username only: the command text can carry secrets
 * and is not needed to say who the job runs as. cron.job is row-level secured,
 * so a connecting role without superuser or BYPASSRLS sees only its own jobs.
 */
export function unusualCronOwnerFinding(a: Analysis): Finding | null {
  const privileged = new Map<string, string[]>();
  for (const r of a.sql.privilegedRoles ?? []) {
    const p = readRole(r);
    if (p) privileged.set(p.role, attrs(p));
  }
  const jobs = a.sql.cronJobs
    .map((r) => ({ id: str(r.jobid), name: str(r.jobname), user: str(r.username) }))
    .filter((j) => j.user !== "" && j.id !== "" && !isManagedRole(j.user));
  if (jobs.length === 0) return null;
  const owners = [...new Set(jobs.map((j) => j.user))];
  const line = (j: (typeof jobs)[number]): string => {
    const flagged = privileged.get(j.user);
    return `jobid ${j.id}${j.name ? ` (${j.name})` : ""} as ${j.user}${flagged ? ` (this role has ${flagged.join(", ")})` : ""}`;
  };
  return {
    severity: "low",
    category: "Security",
    title: `${jobs.length} pg_cron ${jobs.length === 1 ? "job runs" : "jobs run"} as ${owners.length === 1 ? "a role" : "roles"} other than postgres (${names(owners)})`,
    anchor: "#cron",
    evidence: `${capped(jobs.map(line))}. pg_cron runs a job with the permissions of the role in cron.job.username; whether this owner is intended is not in the data. cron.job is row-level secured, so a connecting role without superuser or BYPASSRLS sees only its own jobs and this list can be partial.`,
    ...meta("cron_job_unusual_owner"),
  };
}

interface ExtTable {
  schema: string;
  name: string;
  extension: string;
  owner: string;
  privs: string[];
  grantors: string[];
}

const csv = (v: unknown): string[] =>
  str(v)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * Extension-member tables in a Data API exposed schema that anon can write with
 * RLS off. The exposed schemas are the project's PostgREST list when the
 * Management API gave it, else Supabase's default (as in dataapi.ts).
 */
export function extensionTableAnonFinding(a: Analysis): Finding | null {
  const schemasKnown = Array.isArray(a.dataApi?.schemas);
  const schemas = a.dataApi?.schemas ?? DEFAULT_EXPOSED_SCHEMAS;
  const tables: ExtTable[] = (a.sql.extensionAnonTables ?? [])
    .map((r) => ({
      schema: str(r.schema),
      name: str(r.name),
      extension: str(r.extension),
      owner: str(r.owner),
      privs: csv(r.anon_privs),
      grantors: csv(r.grantors),
    }))
    .filter((t) => t.name !== "" && t.privs.length > 0 && schemas.includes(t.schema));
  if (tables.length === 0) return null;
  const line = (t: ExtTable): string => {
    const by =
      t.grantors.length > 0
        ? `granted by ${t.grantors.join(", ")}`
        : "no direct anon or PUBLIC entry in the table ACL, so the privilege is inherited through a role membership";
    return `${t.schema}.${t.name} (extension ${t.extension}, owner ${t.owner}): anon can ${t.privs.join(", ")}, RLS is off, ${by}`;
  };
  const schemasNote = schemasKnown
    ? `exposed schemas: ${schemas.join(", ")}`
    : `exposed schemas assumed to be Supabase's default (${schemas.join(", ")}); the project's PostgREST config was not read`;
  const one = tables.length === 1;
  return {
    severity: "med",
    category: "Security",
    title: `${tables.length} extension-owned ${one ? "table in an exposed schema is" : "tables in exposed schemas are"} writable by anon`,
    anchor: "#seccfg",
    evidence: `${schemasNote}. ${capped(tables.map(line))}. A REVOKE removes only grants made by the role that runs it (a superuser acts as the object owner), so a REVOKE run by any other role changes nothing and answers "no privileges could be revoked"; the role to act as is the grantor shown above, which on a managed platform can be a platform role.`,
    ...meta("extension_table_anon_writable"),
  };
}

/** The three role-signal findings that apply to this analysis. */
export function roleSignalFindings(a: Analysis): Finding[] {
  return [
    privilegedRoleFinding(a),
    unusualCronOwnerFinding(a),
    extensionTableAnonFinding(a),
  ].filter((f): f is Finding => f != null);
}
