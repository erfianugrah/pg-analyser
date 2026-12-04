/**
 * Drill-down sections for the 2026-12-03 support-sweep detectors
 * (work-pg-analyser#61). Those detectors keep their rows in analysis.sql and
 * quote only a few of them in the finding's evidence text; a reviewer checking
 * the finding needs the rows. Each section here renders the planes of one
 * detector and only when a finding anchored at its id exists, so the
 * "Evidence" link on the card always lands on a section and a clean report
 * carries none of them (several planes, such as pg_stat_slru and the database
 * size gap, have rows on every healthy server).
 *
 * The builders take the report's own table helper and `drill` wrapper as
 * arguments instead of importing them: render.ts owns both (the reviewer
 * overlay is applied inside its `drill`), and importing render.ts from here
 * would be a cycle. Everything below is plain row shaping; escaping is done by
 * the injected table helper and `esc`.
 */
import { collationDatabaseRows, collationProviderName } from "../collation.ts";
import { CORRUPTION_FAMILIES } from "../corruptionlog.ts";
import type { Finding } from "../findings.ts";
import type { Analysis, SqlRow } from "../schemas.ts";

/** The section ids this module renders; render.ts lists them in NAV_GROUPS. */
export const SWEEP_SECTION_IDS = [
  "collation",
  "corruptionlog",
  "configstate",
  "sizegap",
  "slru",
] as const;
export type SweepSectionId = (typeof SWEEP_SECTION_IDS)[number];

/** What the renderer lends this module (see the file comment). */
export interface SweepHelpers {
  drill: (id: SweepSectionId, title: string, note: string, body: string) => string;
  table: (rows: SqlRow[], opts?: { mono?: string[]; limit?: number; hide?: string[] }) => string;
  esc: (s: unknown) => string;
  bytes: (n: number | null) => string;
}

const num = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");
const truthy = (v: unknown): boolean => v === true || v === "t" || v === "true";
const plural = (n: number, one: string, many: string): string =>
  `${fmt(n)} ${n === 1 ? one : many}`;

type Coverage = {
  method: "grep" | "tail";
  files?: number | undefined;
  bytesScanned?: number | undefined;
  truncated?: boolean | undefined;
};

/** How a server-log summary was read, in words. */
function readText(c: Coverage, h: SweepHelpers): string {
  if (c.method === "tail") return "the newest tails of the server log files";
  const size = c.bytesScanned != null ? `${h.bytes(c.bytesScanned)} of ` : "";
  return `${size}the uncompressed server log files${c.truncated ? " (stopped at the read budget; older lines are not counted)" : ""}`;
}

const lead = (h: SweepHelpers, text: string): string => `<p class=lead>${h.esc(text)}</p>`;

// --- collation ------------------------------------------------------------

function collationBody(a: Analysis, h: SweepHelpers): string {
  const s = a.sql;
  const parts: string[] = [];
  if (s.collationDb.length) {
    const standby = truthy(s.collationDb[0]?.in_recovery);
    parts.push(
      lead(
        h,
        `Databases: the collation version recorded in pg_database vs the version the OS or ICU library provides now${standby ? " (this server is a standby: the recorded version was written on the primary)" : ""}. A database with no recorded version is not tracked and is never a mismatch.`,
      ),
      h.table(collationDatabaseRows(s.collationDb), { mono: ["locale"] }),
    );
  }
  if (s.collationObjects.length) {
    const first = s.collationObjects[0];
    const total = num(first?.total_mismatched) ?? s.collationObjects.length;
    const withDeps = num(first?.total_with_dependents) ?? 0;
    parts.push(
      lead(
        h,
        `Collation objects of the connected database whose recorded version differs from the one provided now: ${fmt(total)} in all, ${fmt(withDeps)} with dependent objects. At most 25 are listed, the ones with the most dependent indexes first; sample names the first five dependent indexes.`,
      ),
      h.table(
        s.collationObjects.map((r) => ({
          collation: r.collation,
          provider: collationProviderName(r.provider),
          recorded: r.recorded,
          actual: r.actual,
          indexes: r.indexes,
          btree_indexes: r.btree_indexes,
          unique_indexes: r.unique_indexes,
          other_objects: r.other_objects,
          sample: r.sample ?? "",
        })),
        { mono: ["collation", "sample"] },
      ),
    );
  }
  if (s.collationDefaultIndexes.length) {
    const first = s.collationDefaultIndexes[0];
    const total = num(first?.total) ?? s.collationDefaultIndexes.length;
    parts.push(
      lead(
        h,
        `Indexes whose key columns use the database default collation: ${fmt(total)} (${fmt(num(first?.total_btree) ?? 0)} B-tree, ${fmt(num(first?.total_unique) ?? 0)} unique), read from pg_index.indcollation because pg_depend records no row for the default collation. B-tree first (the only method amcheck verifies), then largest; at most 25 are listed.`,
      ),
      h.table(
        s.collationDefaultIndexes.map((r) => ({
          index: r.index,
          table: r.table,
          am: r.am,
          is_unique: r.is_unique,
          size: h.bytes(num(r.bytes)),
        })),
        { mono: ["index", "table"] },
      ),
    );
  }
  const log = s.collationLog;
  if (log) {
    const span =
      log.firstDay == null
        ? ""
        : log.firstDay === log.lastDay
          ? ` on ${log.firstDay}`
          : ` from ${log.firstDay} to ${log.lastDay}`;
    parts.push(
      lead(
        h,
        `Server log, read from ${readText(log.coverage, h)}: ${plural(log.databaseWarnings, "database-level warning line", "database-level warning lines")} and ${plural(log.collationWarnings, "collation-level line", "collation-level lines")}${span}${log.noActualVersion > 0 ? `, and ${plural(log.noActualVersion, "line", "lines")} saying a version was recorded but the OS provides none` : ""}. The database-level warning is logged for every new connection to a mismatched database, so these count connections, not drift events.`,
      ),
    );
    const names: SqlRow[] = [
      ...log.databases.map((d) => ({ scope: "database", name: d.name, lines: d.count })),
      ...log.collations.map((c) => ({ scope: "collation", name: c.name, lines: c.count })),
    ];
    if (names.length) parts.push(h.table(names, { mono: ["name"] }));
    if (log.versions.length) {
      parts.push(
        lead(h, "Version pairs seen in the DETAIL lines (order first seen):"),
        h.table(
          log.versions.map((v) => ({ scope: v.scope, recorded: v.recorded, actual: v.actual })),
          { mono: ["recorded", "actual"] },
        ),
      );
    }
  }
  return parts.join("\n");
}

// --- corruption log -------------------------------------------------------

function corruptionBody(a: Analysis, h: SweepHelpers): string {
  const log = a.sql.corruptionLog;
  if (!log || log.total <= 0) return "";
  const label = (id: string): string => CORRUPTION_FAMILIES.find((f) => f.id === id)?.label ?? id;
  const parts: string[] = [
    lead(
      h,
      `${plural(log.total, "line", "lines")} counted from ${readText(log.coverage, h)}. Counts and identifiers only: no log line, message text or query is stored. These are errors raised, not corrupted rows or pages.`,
    ),
    h.table(
      log.families.map((f) => ({
        family: label(f.id),
        lines: f.count,
        first_utc: f.first,
        last_utc: f.last,
      })),
      { mono: ["family"] },
    ),
  ];
  if (log.days.length) {
    parts.push(
      lead(h, "Lines per UTC day, newest first:"),
      h.table(
        log.days.map((d) => ({ day: d.day, lines: d.count })),
        { limit: 14 },
      ),
    );
  }
  if (log.codes.length) {
    parts.push(
      lead(h, "SQLSTATE where the log line carries it:"),
      h.table(log.codes.map((c) => ({ sqlstate: c.code, lines: c.count }))),
    );
  }
  if (log.relations.length) {
    parts.push(
      lead(h, "Relations named by the message or its CONTEXT line:"),
      h.table(
        log.relations.map((r) => ({ relation: r.name, lines: r.count })),
        { mono: ["relation"], limit: 25 },
      ),
    );
  }
  return parts.join("\n");
}

// --- configuration state --------------------------------------------------

function configBody(a: Analysis, h: SweepHelpers): string {
  const s = a.sql;
  const parts: string[] = [];
  if (s.configState.length) {
    parts.push(
      lead(
        h,
        "pg_settings rows that are pending a restart or are instance-sized parameters, with the source of the running value and its stock value (boot_val). A reload resets a parameter that left the files to its stock value; a server-start parameter keeps its running value until the next restart.",
      ),
      h.table(s.configState, { mono: ["name", "setting", "boot_val"] }),
    );
  }
  if (s.fileSettings.length) {
    parts.push(
      lead(
        h,
        "pg_file_settings: entries with an error, and every entry of a parameter that is pending a restart (the last entry in seqno order is what the next start loads). File names are basenames; the value of a credential-like parameter is redacted.",
      ),
      h.table(s.fileSettings, { mono: ["file", "name", "setting", "error"] }),
    );
  } else if (parts.length) {
    parts.push(
      `<p class=note>No pg_file_settings rows were collected: the plane needs a superuser connection, and lists only entries with an error or for a parameter pending a restart.</p>`,
    );
  }
  return parts.join("\n");
}

// --- database size gap ----------------------------------------------------

/** The size-gap figures as item / value rows (empty when the plane was not collected). */
function sizeGapRows(a: Analysis, h: SweepHelpers): SqlRow[] {
  const r = a.sql.sizeGap[0];
  if (!r) return [];
  const db = num(r.db_bytes) ?? a.sql.dbSizeBytes;
  const rel = num(r.relation_bytes);
  const exact = (n: number): string => `${h.bytes(n)} (${fmt(n)} bytes)`;
  const rows: SqlRow[] = [];
  if (db != null) rows.push({ item: "pg_database_size", value: exact(db) });
  if (rel != null) {
    const n = num(r.relations);
    rows.push({
      item: `All four forks of ${n != null ? plural(n, "relation", "relations") : "every relation"} with storage`,
      value: exact(rel),
    });
  }
  if (db != null && rel != null) {
    const gap = db - rel;
    rows.push({
      item: "Not accounted for by any relation",
      value: `${exact(gap)}${db > 0 ? `, ${Math.round((100 * gap) / db)}% of the database` : ""}`,
    });
  }
  const other = num(r.other_tablespace_relations);
  if (other != null)
    rows.push({ item: "Relations stored in other tablespaces", value: fmt(other) });
  return rows;
}

/** Parse the "name size bytes, name size bytes" lists the file scan returns. */
function topFiles(kind: string, list: unknown, h: SweepHelpers): SqlRow[] {
  if (typeof list !== "string" || list === "") return [];
  return list.split(", ").map((part) => {
    const m = /^(.+) (\d+) bytes$/.exec(part);
    return m
      ? { kind, file: m[1], size: h.bytes(Number(m[2])), bytes: Number(m[2]) }
      : { kind, file: part, size: "-", bytes: "" };
  });
}

function sizeGapBody(a: Analysis, h: SweepHelpers): string {
  const gap = sizeGapRows(a, h);
  if (!gap.length) return "";
  const parts = [h.table(gap, { mono: ["value"] })];
  const scan = a.sql.orphanFiles[0];
  if (!scan) {
    parts.push(
      `<p class=note>The file-level scan of the database directory needs pg_ls_dir (a superuser connection) and was not collected, so files that match no relation cannot be told from non-relation files.</p>`,
    );
    return parts.join("\n");
  }
  const rows: SqlRow[] = [];
  const dir = num(scan.dir_files);
  if (dir != null) {
    const temp = num(scan.temp_files) ?? 0;
    rows.push({
      item: "Files in base/<db oid>",
      value: `${fmt(dir)} (${fmt(temp)} temp-relation files, counted only)`,
    });
  }
  const orphans = num(scan.orphan_files) ?? 0;
  const orphanBytes = num(scan.orphan_bytes) ?? 0;
  rows.push({
    item: "Files with data that match no relation",
    value:
      orphans === 0
        ? "none"
        : `${fmt(orphans)} (${h.bytes(orphanBytes)}, ${fmt(num(scan.orphan_filenodes) ?? 0)} filenodes)${
            scan.orphan_oldest
              ? `; last modified ${scan.orphan_oldest === scan.orphan_newest ? scan.orphan_oldest : `${scan.orphan_oldest} to ${scan.orphan_newest}`}`
              : ""
          }`,
  });
  const others = num(scan.other_files) ?? 0;
  rows.push({
    item: "Other non-relation files (not PG_VERSION, pg_filenode.map, pg_internal.init)",
    value: others === 0 ? "none" : `${fmt(others)} (${h.bytes(num(scan.other_bytes) ?? 0)})`,
  });
  const running = num(scan.rewrites_running);
  if (running != null)
    rows.push({
      item: "Rewrites or index builds running at collection",
      value: `${fmt(running)} (the uncommitted new file of one also matches no relation)`,
    });
  parts.push(lead(h, "File scan of the database directory (default tablespace only):"));
  parts.push(h.table(rows, { mono: ["value"] }));
  const files = [
    ...topFiles("no relation owns it", scan.orphan_top, h),
    ...topFiles("not a relation file", scan.other_top, h),
  ];
  if (files.length) {
    parts.push(lead(h, "Largest files in each class (up to five each):"));
    parts.push(h.table(files, { mono: ["file"] }));
  }
  return parts.join("\n");
}

// --- SLRU -----------------------------------------------------------------

function slruBody(a: Analysis, h: SweepHelpers): string {
  const s = a.sql;
  const parts: string[] = [];
  if (s.slru.length) {
    parts.push(
      lead(
        h,
        "pg_stat_slru, every cache, cumulative since each row's stats_reset. blks_read counts reads from the SLRU file (the OS cache included), blks_hit hits in the SLRU's own buffers; miss_pct is reads over reads plus hits. The MultiXact rows are named MultiXactMember / MultiXactOffset up to PG16 and multixact_member / multixact_offset from PG17.",
      ),
      h.table(
        s.slru.map((r) => {
          const hit = num(r.blks_hit) ?? 0;
          const read = num(r.blks_read) ?? 0;
          return {
            name: r.name,
            blks_hit: r.blks_hit,
            blks_read: r.blks_read,
            miss_pct: hit + read > 0 ? ((100 * read) / (hit + read)).toFixed(1) : "-",
            blks_zeroed: r.blks_zeroed,
            blks_written: r.blks_written,
            stats_reset: r.stats_reset,
          };
        }),
        { mono: ["name"] },
      ),
    );
  }
  if (s.fkParentUpdates.length) {
    parts.push(
      lead(
        h,
        "Foreign-key parent tables whose rows are also UPDATEd, by table-counter UPDATE total (cumulative since the stats reset; application schemas, at least 1,000 updates). Candidates, not a diagnosis: the counters are per table and cannot say the UPDATEs hit the rows the foreign keys lock.",
      ),
      h.table(s.fkParentUpdates, { mono: ["table"], hide: ["schema"] }),
    );
  }
  return parts.join("\n");
}

// --- wiring ---------------------------------------------------------------

/**
 * The five sections, keyed by id ("" when absent). A section renders when a
 * finding anchored at its id exists and its planes hold rows; render.ts places
 * them through NAV_GROUPS like every other drill.
 */
export function sweepSections(
  a: Analysis,
  findings: Finding[],
  h: SweepHelpers,
): Record<SweepSectionId, string> {
  const section = (
    id: SweepSectionId,
    title: string,
    note: string,
    body: (a: Analysis, h: SweepHelpers) => string,
  ): string => {
    if (!findings.some((f) => f.anchor === `#${id}`)) return "";
    const html = body(a, h);
    return html ? h.drill(id, title, note, html) : "";
  };
  return {
    collation: section(
      "collation",
      "Collation versions",
      "recorded vs provided collation version per database, collation objects that differ with their dependents, indexes on the database default collation, and the server-log warnings",
      collationBody,
    ),
    corruptionlog: section(
      "corruptionlog",
      "Data-integrity errors in the server log",
      "error families, days, SQLSTATEs and relations counted from the server log (counts only, never a log line)",
      corruptionBody,
    ),
    configstate: section(
      "configstate",
      "Configuration state",
      "parameters pending a restart or sized by the instance (pg_settings) and the pg_file_settings entries behind them",
      configBody,
    ),
    sizegap: section(
      "sizegap",
      "Database size gap",
      "pg_database_size against the sum of every relation's forks, and the file scan of the database directory behind the difference",
      sizeGapBody,
    ),
    slru: section(
      "slru",
      "MultiXact SLRU cache",
      "pg_stat_slru counters per cache, and foreign-key parent tables that are also updated (candidates for a share-locked, updated row)",
      slruBody,
    ),
  };
}
