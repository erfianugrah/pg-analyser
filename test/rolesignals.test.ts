import { describe, expect, test } from "bun:test";
import { isManagedRole, MANAGED_ROLES, managedRoleSql } from "../src/managedroles.ts";
import {
  extensionTableAnonFinding,
  privilegedRoleFinding,
  roleSignalFindings,
  unusualCronOwnerFinding,
} from "../src/rolesignals.ts";
import type { Analysis, SqlRow } from "../src/schemas.ts";

type Planes = {
  privilegedRoles?: SqlRow[];
  cronJobs?: SqlRow[];
  extensionAnonTables?: SqlRow[];
  dataApiSchemas?: string[] | null;
  extraSearchPath?: string[] | null;
};
const make = (p: Planes): Analysis =>
  ({
    dataApi:
      p.dataApiSchemas === undefined
        ? null
        : { schemas: p.dataApiSchemas, extraSearchPath: p.extraSearchPath, usage: null },
    sql: {
      privilegedRoles: p.privilegedRoles,
      cronJobs: p.cronJobs ?? [],
      extensionAnonTables: p.extensionAnonTables,
    },
  }) as unknown as Analysis;

// Rows as the container returned them (supabase/postgres 17.11, three custom
// login roles: a superuser, a BYPASSRLS role whose role-level timeout is 0 and
// a REPLICATION role with a limit and a timeout).
const appSuper: SqlRow = {
  role: "app_super",
  superuser: true,
  bypassrls: false,
  replication: false,
  conn_limit: -1,
  statement_timeout: null,
  is_current: false,
};
const appBypass: SqlRow = {
  role: "app_bypass",
  superuser: false,
  bypassrls: true,
  replication: false,
  conn_limit: -1,
  statement_timeout: "0",
  is_current: false,
};
const appRepl: SqlRow = {
  role: "app_repl",
  superuser: false,
  bypassrls: false,
  replication: true,
  conn_limit: 5,
  statement_timeout: "30s",
  is_current: false,
};

describe("managed roles", () => {
  test("platform, pg_* and support_ro_* roles are managed; a custom role is not", () => {
    for (const r of [
      "postgres",
      "anon",
      "authenticator",
      "supabase_admin",
      "supabase_etl_admin",
      "supabase_realtime_admin",
      "pg_monitor",
      "support_ro_abc123",
      "cli_login_postgres",
    ]) {
      expect(isManagedRole(r), r).toBe(true);
    }
    for (const r of ["app_bypass", "datadog", "supabase_custom", "postgres2"]) {
      expect(isManagedRole(r), r).toBe(false);
    }
  });

  test("the SQL predicate carries the same list, pg_ and the prefix with escaped underscores", () => {
    const sql = managedRoleSql("r.rolname");
    for (const r of MANAGED_ROLES) expect(sql).toContain(`'${r}'`);
    expect(sql).toContain("r.rolname like 'pg\\_%'");
    expect(sql).toContain("r.rolname like 'support\\_ro\\_%'");
  });
});

describe("privilegedRoleFinding", () => {
  test("a custom superuser is high; every role is listed with its attributes and the missing limits", () => {
    const f = privilegedRoleFinding(make({ privilegedRoles: [appSuper, appBypass, appRepl] }));
    expect(f?.heuristicId).toBe("privileged_custom_role");
    expect(f?.severity).toBe("high");
    expect(f?.category).toBe("Security");
    expect(f?.title).toContain("3 custom login roles");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("app_super: SUPERUSER");
    expect(ev).toContain("app_bypass: BYPASSRLS");
    expect(ev).toContain("app_repl: REPLICATION");
    // a superuser's connection limit is never enforced, so it is not offered as a gap
    expect(ev).toContain("connection limit is never enforced for superusers");
    // -1 on a non-superuser is the gap; a set limit is quoted
    expect(ev).toContain("app_bypass: BYPASSRLS; no connection limit");
    expect(ev).toContain("connection limit 5");
    // statement_timeout 0 is disabled, a set one is quoted, none is named
    expect(ev).toContain("role-level statement_timeout disabled (0)");
    expect(ev).toContain("role-level statement_timeout 30s");
    expect(ev).toContain("no role-level statement_timeout");
    // the absence only covers role-level settings
    expect(ev).toContain("database-level or postgresql.conf");
  });

  test("BYPASSRLS or REPLICATION alone is med", () => {
    expect(privilegedRoleFinding(make({ privilegedRoles: [appBypass] }))?.severity).toBe("med");
    expect(privilegedRoleFinding(make({ privilegedRoles: [appRepl] }))?.severity).toBe("med");
    expect(privilegedRoleFinding(make({ privilegedRoles: [appBypass] }))?.title).toBe(
      "Custom login role app_bypass bypasses row-level security (BYPASSRLS)",
    );
  });

  test("a role with a role-level timeout and a limit is still listed (the attribute is the signal)", () => {
    const f = privilegedRoleFinding(
      make({ privilegedRoles: [{ ...appBypass, conn_limit: 10, statement_timeout: "20s" }] }),
    );
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("connection limit 10");
    expect(f?.evidence).toContain("role-level statement_timeout 20s");
  });

  test("managed roles never fire, even when the row slips past the SQL filter", () => {
    const managed = ["postgres", "supabase_etl_admin", "pg_monitor", "support_ro_x1"].map(
      (role) => ({ ...appBypass, role }),
    );
    expect(privilegedRoleFinding(make({ privilegedRoles: managed }))).toBeNull();
  });

  test("the role this run connected as is marked, and alone it is low", () => {
    const own = { ...appSuper, is_current: true };
    const alone = privilegedRoleFinding(make({ privilegedRoles: [own] }));
    expect(alone?.severity).toBe("low");
    expect(alone?.evidence).toContain("the role this report connected as");
    // next to another privileged role the connecting role does not set the grade
    const both = privilegedRoleFinding(make({ privilegedRoles: [own, appBypass] }));
    expect(both?.severity).toBe("med");
  });

  test("string booleans from the SQL tier count; absent or empty plane skips", () => {
    const f = privilegedRoleFinding(
      make({ privilegedRoles: [{ ...appBypass, bypassrls: "t", conn_limit: "-1" }] }),
    );
    expect(f?.evidence).toContain("no connection limit");
    expect(privilegedRoleFinding(make({}))).toBeNull();
    expect(privilegedRoleFinding(make({ privilegedRoles: [] }))).toBeNull();
  });
});

describe("unusualCronOwnerFinding", () => {
  // Rows as the extended cronJobs query returned them: two jobs, one as postgres.
  const jobs: SqlRow[] = [
    {
      jobid: 1,
      jobname: "pg-nightly",
      username: "postgres",
      command: "select 1",
      failed_runs: 0,
    },
    {
      jobid: 2,
      jobname: "app-report",
      username: "app_plain",
      command: "select secret_value from payroll",
      failed_runs: 0,
    },
  ];

  test("lists jobid, jobname and username only, low", () => {
    const f = unusualCronOwnerFinding(make({ cronJobs: jobs }));
    expect(f?.heuristicId).toBe("cron_job_unusual_owner");
    expect(f?.severity).toBe("low");
    expect(f?.category).toBe("Security");
    expect(f?.title).toBe("1 pg_cron job runs as a role other than postgres (app_plain)");
    expect(f?.evidence).toContain("jobid 2 (app-report) as app_plain");
    expect(f?.evidence).not.toContain("payroll");
    expect(f?.evidence).not.toContain("pg-nightly");
  });

  test("platform-managed owners and rows without a username do not fire", () => {
    const quiet: SqlRow[] = [
      { jobid: 1, jobname: "a", username: "postgres" },
      { jobid: 2, jobname: "b", username: "supabase_admin" },
      { jobid: 3, jobname: "c" }, // older snapshot: no username column
    ];
    expect(unusualCronOwnerFinding(make({ cronJobs: quiet }))).toBeNull();
    expect(unusualCronOwnerFinding(make({ cronJobs: [] }))).toBeNull();
  });

  test("an owner that is also a flagged privileged role says so; a null jobname falls back to the id", () => {
    const f = unusualCronOwnerFinding(
      make({
        cronJobs: [{ jobid: 7, jobname: null, username: "app_bypass" }],
        privilegedRoles: [appBypass],
      }),
    );
    expect(f?.evidence).toContain("jobid 7 as app_bypass (this role has BYPASSRLS)");
  });

  test("several owners are counted in the title", () => {
    const f = unusualCronOwnerFinding(
      make({
        cronJobs: [
          { jobid: 2, jobname: "x", username: "app_plain" },
          { jobid: 3, jobname: "y", username: "reporting" },
          { jobid: 4, jobname: "z", username: "reporting" },
        ],
      }),
    );
    expect(f?.title).toBe("3 pg_cron jobs run as roles other than postgres (app_plain, reporting)");
  });
});

describe("extensionTableAnonFinding", () => {
  // Row as the container returned it: postgis' spatial_ref_sys in public, owned
  // by supabase_admin, with anon's write grants made by supabase_admin.
  const spatial: SqlRow = {
    schema: "public",
    name: "spatial_ref_sys",
    extension: "postgis",
    owner: "supabase_admin",
    anon_privs: "INSERT,UPDATE,DELETE,TRUNCATE",
    grantors: "supabase_admin",
  };

  test("med; names the extension, the privileges, the grantor and the no-op REVOKE", () => {
    const f = extensionTableAnonFinding(make({ extensionAnonTables: [spatial] }));
    expect(f?.heuristicId).toBe("extension_table_anon_writable");
    expect(f?.severity).toBe("med");
    expect(f?.category).toBe("Security");
    expect(f?.title).toBe("1 extension-owned table is writable by anon over the Data API (REST)");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("public.spatial_ref_sys (extension postgis, owner supabase_admin)");
    expect(ev).toContain("anon can INSERT, UPDATE, DELETE, TRUNCATE");
    expect(ev).toContain("granted by supabase_admin");
    expect(ev).toContain("RLS is off");
    // no PAT/dataApi plane: the default exposed schemas are assumed and said so
    expect(ev).toContain("assumed to be Supabase's default (public, graphql_public)");
    // a REVOKE only removes grants made by the role that runs it
    expect(ev).toContain("REVOKE");
    expect(ev).toContain("no privileges could be revoked");
  });

  test("only exposed schemas count: the default set, or the project's own list", () => {
    const hidden = { ...spatial, schema: "extensions" };
    expect(extensionTableAnonFinding(make({ extensionAnonTables: [hidden] }))).toBeNull();
    // known list that does not include public: nothing is reachable
    expect(
      extensionTableAnonFinding(make({ extensionAnonTables: [spatial], dataApiSchemas: ["api"] })),
    ).toBeNull();
    // known list that includes the table's schema
    const f = extensionTableAnonFinding(
      make({
        extensionAnonTables: [{ ...spatial, schema: "api" }],
        dataApiSchemas: ["api", "public"],
      }),
    );
    expect(f?.evidence).toContain("exposed schemas: api, public");
    expect(f?.evidence).not.toContain("assumed");
  });

  test("a privilege with no direct anon or PUBLIC entry is said to come through a membership", () => {
    const f = extensionTableAnonFinding(
      make({ extensionAnonTables: [{ ...spatial, grantors: null }] }),
    );
    expect(f?.evidence).toContain("no direct anon or PUBLIC entry in the table ACL");
    expect(f?.evidence).toContain("inherited through a role membership");
  });

  test("string-typed fields and several tables; absent or empty plane skips", () => {
    const f = extensionTableAnonFinding(
      make({
        extensionAnonTables: [
          spatial,
          { ...spatial, name: "other_tbl", extension: "foo", grantors: "supabase_admin,postgres" },
        ],
      }),
    );
    expect(f?.title).toBe("2 extension-owned tables are writable by anon over the Data API (REST)");
    expect(f?.evidence).toContain("granted by supabase_admin, postgres");
    expect(extensionTableAnonFinding(make({}))).toBeNull();
    expect(extensionTableAnonFinding(make({ extensionAnonTables: [] }))).toBeNull();
  });

  describe("pg_graphql write path (work-pg-analyser#63)", () => {
    // Rows as supabase/postgres 17.11.0.018 returned them with pg_graphql 1.6.2
    // installed: postgis created in public, then relocated to extensions by the
    // docs' extrelocatable route run as supabase_admin (anon keeps arwdDxtm).
    const gql = { anon_usage: true, graphql_installed: true, graphql_shape: true };
    const inPublic: SqlRow = { ...spatial, ...gql };
    const relocated: SqlRow = { ...spatial, ...gql, schema: "extensions" };

    test("a relocated table is reachable over GraphQL only; the Management plane absent is said", () => {
      const f = extensionTableAnonFinding(make({ extensionAnonTables: [relocated] }));
      expect(f?.severity).toBe("med");
      expect(f?.title).toBe(
        "1 extension-owned table is writable by anon over the Data API (GraphQL)",
      );
      const ev = f?.evidence ?? "";
      expect(ev).toContain("extensions.spatial_ref_sys (extension postgis, owner supabase_admin)");
      expect(ev).toContain("reachable over GraphQL");
      expect(ev).not.toContain("reachable over REST");
      // the REST list is assumed, and so is the search path pg_graphql reads
      expect(ev).toContain(
        "exposed schemas assumed to be Supabase's default (public, graphql_public)",
      );
      expect(ev).toContain(
        "extra search path assumed to be Supabase's default (public, extensions)",
      );
    });

    test("a table in an exposed schema that pg_graphql also lists is reachable over both", () => {
      const f = extensionTableAnonFinding(make({ extensionAnonTables: [inPublic] }));
      expect(f?.title).toBe(
        "1 extension-owned table is writable by anon over the Data API (REST, GraphQL)",
      );
      expect(f?.evidence).toContain("reachable over REST and GraphQL");
    });

    test("one finding names the path per table", () => {
      const f = extensionTableAnonFinding(
        make({
          extensionAnonTables: [
            { ...inPublic, name: "a_tbl" },
            { ...relocated, name: "b_tbl" },
          ],
        }),
      );
      expect(f?.title).toBe(
        "2 extension-owned tables are writable by anon over the Data API (REST, GraphQL)",
      );
      expect(f?.evidence).toMatch(/public\.a_tbl .*reachable over REST and GraphQL/);
      expect(f?.evidence).toMatch(/extensions\.b_tbl .*reachable over GraphQL\b(?! and)/);
    });

    test("pg_graphql not installed: the relocated table is not reachable", () => {
      expect(
        extensionTableAnonFinding(
          make({ extensionAnonTables: [{ ...relocated, graphql_installed: false }] }),
        ),
      ).toBeNull();
      // the REST path of a table in public stays, with no GraphQL mention
      const f = extensionTableAnonFinding(
        make({ extensionAnonTables: [{ ...inPublic, graphql_installed: false }] }),
      );
      expect(f?.title).toContain("(REST)");
      expect(f?.evidence).not.toContain("extra search path");
    });

    test("anon without USAGE on the schema reaches it by neither path", () => {
      expect(
        extensionTableAnonFinding(
          make({ extensionAnonTables: [{ ...relocated, anon_usage: false }] }),
        ),
      ).toBeNull();
      expect(
        extensionTableAnonFinding(
          make({ extensionAnonTables: [{ ...inPublic, anon_usage: false }] }),
        ),
      ).toBeNull();
    });

    test("pg_graphql lists only tables with a primary key and a column anon can SELECT", () => {
      expect(
        extensionTableAnonFinding(
          make({ extensionAnonTables: [{ ...relocated, graphql_shape: false }] }),
        ),
      ).toBeNull();
      const f = extensionTableAnonFinding(
        make({ extensionAnonTables: [{ ...inPublic, graphql_shape: false }] }),
      );
      expect(f?.evidence).toContain("reachable over REST");
      expect(f?.evidence).not.toContain("GraphQL");
    });

    test("TRUNCATE alone has no GraphQL mutation", () => {
      expect(
        extensionTableAnonFinding(
          make({ extensionAnonTables: [{ ...relocated, anon_privs: "TRUNCATE" }] }),
        ),
      ).toBeNull();
      const f = extensionTableAnonFinding(
        make({ extensionAnonTables: [{ ...relocated, anon_privs: "DELETE,TRUNCATE" }] }),
      );
      expect(f?.evidence).toContain("anon can DELETE, TRUNCATE");
      expect(f?.evidence).toContain("reachable over GraphQL");
    });

    test("a known extra search path decides which schemas pg_graphql sees", () => {
      const known = (path: string[]) =>
        extensionTableAnonFinding(
          make({
            extensionAnonTables: [relocated],
            dataApiSchemas: ["public", "graphql_public"],
            extraSearchPath: path,
          }),
        );
      // measured on PostgREST v14.18: with db-extra-search-path = public the write
      // never reached extensions.spatial_ref_sys; with public,extensions it did
      expect(known(["public"])).toBeNull();
      const f = known(["public", "extensions"]);
      expect(f?.evidence).toContain("extra search path: public, extensions");
      expect(f?.evidence).toContain("exposed schemas: public, graphql_public");
      expect(f?.evidence).not.toContain("assumed");
    });

    test("graphql_public not exposed: the Data API has no GraphQL route", () => {
      expect(
        extensionTableAnonFinding(
          make({
            extensionAnonTables: [relocated],
            dataApiSchemas: ["public"],
            extraSearchPath: ["public", "extensions"],
          }),
        ),
      ).toBeNull();
    });

    test("rows from before the plane carried these columns keep the REST behaviour", () => {
      const f = extensionTableAnonFinding(make({ extensionAnonTables: [spatial] }));
      expect(f?.title).toContain("(REST)");
      expect(
        extensionTableAnonFinding(
          make({ extensionAnonTables: [{ ...spatial, schema: "extensions" }] }),
        ),
      ).toBeNull();
    });
  });
});

describe("roleSignalFindings", () => {
  test("returns every finding that applies, none on an analysis without the planes", () => {
    expect(roleSignalFindings(make({}))).toEqual([]);
    const all = roleSignalFindings(
      make({
        privilegedRoles: [appBypass],
        cronJobs: [{ jobid: 2, jobname: "x", username: "app_plain" }],
        extensionAnonTables: [
          {
            schema: "public",
            name: "t",
            extension: "e",
            owner: "o",
            anon_privs: "INSERT",
            grantors: "o",
          },
        ],
      }),
    );
    expect(all.map((f) => f.heuristicId).sort()).toEqual([
      "cron_job_unusual_owner",
      "extension_table_anon_writable",
      "privileged_custom_role",
    ]);
  });
});
