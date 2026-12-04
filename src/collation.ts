/**
 * Collation version drift (work-pg-analyser#52).
 *
 * Postgres records the version of a collation when the database or the
 * collation object is created and compares it with what the C library or ICU
 * reports now. A difference means the library under the server is not the one
 * that recorded the version: an OS image upgrade, a restore onto a newer image,
 * a replica on a different image than its primary, a move between CPU
 * architectures. A B-tree index over text is stored in the old library's sort
 * order, so after a real change in sort order lookups can miss rows, unique
 * checks can pass on duplicates, and index scans can raise XX001/XX002.
 *
 * What the data can and cannot say. The version string differs; whether the
 * ORDER differs is not in it (the ALTER COLLATION notes call the glibc version
 * only a proxy: many library upgrades leave a locale's order alone), so the
 * mismatch can be metadata-only. The finding reports the signal and sends the
 * reader to amcheck (bt_index_check) to learn whether any index is actually
 * out of order. Nothing here claims corruption.
 *
 * Four signals, one finding:
 *   - QUERIES.collationDatabases (PG15+): datcollversion against
 *     pg_database_collation_actual_version() per database, templates included.
 *     A NULL recorded version is "not tracked" (template0 on a Debian-based
 *     image), never a mismatch: the server warns only when one is recorded.
 *   - QUERIES.collationObjects: pg_collation.collversion against
 *     pg_collation_actual_version(), with the indexes (and other objects) that
 *     depend on each collation through pg_depend.
 *   - QUERIES.collationDefaultIndexes: indexes on the DATABASE DEFAULT
 *     collation. pg_depend has no row for those (verified on PG17), so they are
 *     read from pg_index.indcollation. Run only when the connected database's
 *     own version differs.
 *   - the server log (parseCollationLog): the WARNING texts of postinit.c and
 *     pg_locale.c. The database-level warning is logged for every new
 *     connection to a mismatched database, this tool's own included, so the log
 *     counts connections and never raises the grade.
 *
 * Dependent counts are for the CONNECTED database (pg_depend and pg_index are
 * per database); another database's mismatch is named without a count.
 * Skips on an analysis.json from before the planes and below PG15 (collect.ts
 * leaves the planes empty), where an empty plane is "not measured".
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

export type CollationLogSummary = NonNullable<Analysis["sql"]["collationLog"]>;

const MAX_NAMES = 10;
const MAX_VERSIONS = 5;

// The server quotes names as "x" on stderr, ""x"" inside a csvlog field and
// \"x\" inside a jsonlog string.
const Q = String.raw`(?:""|\\"|")`;
const RE_DB = new RegExp(`database ${Q}(.+?)${Q} has a collation version mismatch`);
const RE_COLL = new RegExp(`collation ${Q}(.+?)${Q} has version mismatch`);
const RE_NO_ACTUAL = new RegExp(
  `(?:database|collation) ${Q}.+?${Q} has no actual (?:collation )?version, but a version was recorded`,
);
// The DETAIL text: "The database was created using collation version A, but the
// operating system provides version B." / "The collation in the database was
// created using version A, ...". Lazy versions, then the sentence's own period.
const RE_DETAIL =
  /The (database|collation in the database) was created using (?:collation )?version (\S+?), but the operating system provides version (\S+?)\.(?:[\s"\\,]|$)/;
const RE_DAY = /(\d{4}-\d{2}-\d{2})[ T]\d{2}:/;

/**
 * Count collation version warnings in log text (stderr, csvlog or jsonlog, any
 * mix). Keeps counts, database and collation names, version strings and the
 * first and last day; no line of log text survives. Null when no warning line
 * is present (collect.ts then records a zero count with the scan coverage on a
 * filtered read, which says "looked and found none").
 */
export function parseCollationLog(
  text: string,
  coverage: CollationLogSummary["coverage"],
): CollationLogSummary | null {
  if (!text) return null;
  let databaseWarnings = 0;
  let collationWarnings = 0;
  let noActualVersion = 0;
  const dbs = new Map<string, number>();
  const colls = new Map<string, number>();
  const versions = new Map<string, CollationLogSummary["versions"][number]>();
  let firstDay: string | null = null;
  let lastDay: string | null = null;
  for (const raw of text.split("\n")) {
    const detail = RE_DETAIL.exec(raw);
    if (detail && versions.size < MAX_VERSIONS) {
      const scope = detail[1] === "database" ? "database" : "collation";
      const key = `${scope}|${detail[2]}|${detail[3]}`;
      if (!versions.has(key))
        versions.set(key, { scope, recorded: String(detail[2]), actual: String(detail[3]) });
    }
    const db = RE_DB.exec(raw);
    const coll = db ? null : RE_COLL.exec(raw);
    const none = db || coll ? false : RE_NO_ACTUAL.test(raw);
    if (!db && !coll && !none) continue;
    if (db) {
      databaseWarnings++;
      const name = String(db[1]);
      dbs.set(name, (dbs.get(name) ?? 0) + 1);
    } else if (coll) {
      collationWarnings++;
      const name = String(coll[1]);
      colls.set(name, (colls.get(name) ?? 0) + 1);
    } else {
      noActualVersion++;
    }
    const day = RE_DAY.exec(raw)?.[1];
    if (day) {
      if (firstDay == null || day < firstDay) firstDay = day;
      if (lastDay == null || day > lastDay) lastDay = day;
    }
  }
  if (databaseWarnings + collationWarnings + noActualVersion === 0) return null;
  const top = (m: Map<string, number>) =>
    [...m]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_NAMES)
      .map(([name, count]) => ({ name, count }));
  return {
    databaseWarnings,
    collationWarnings,
    noActualVersion,
    databases: top(dbs),
    collations: top(colls),
    versions: [...versions.values()],
    firstDay,
    lastDay,
    coverage,
  };
}

const cell = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const text = (v: unknown): string | null => (v == null || v === "" ? null : String(v));
const flag = (v: unknown): boolean => v === true || v === "t" || v === "true" || v === 1;
const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");
const plural = (n: number, one: string, many: string): string =>
  `${fmt(n)} ${n === 1 ? one : many}`;
const fmtBytes = (n: number): string =>
  n >= 1e6 ? `${fmt(n / 1e6)} MB` : `${fmt(Math.max(n, 1) / 1e3)} KB`;
const isTemplate = (name: string): boolean => name === "template0" || name === "template1";

const PROVIDER: Record<string, string> = {
  c: "libc",
  i: "ICU",
  b: "builtin",
  d: "default",
};

type Db = {
  name: string;
  current: boolean;
  provider: string;
  locale: string | null;
  recorded: string | null;
  actual: string | null;
  recovery: boolean;
};
type DbState = "ok" | "mismatch" | "no_actual" | "untracked";

function readDb(r: SqlRow): Db {
  return {
    name: String(r.database ?? ""),
    current: flag(r.is_current),
    provider: PROVIDER[String(r.provider ?? "")] ?? String(r.provider ?? "unknown"),
    locale: text(r.locale),
    recorded: text(r.recorded),
    actual: text(r.actual),
    recovery: flag(r.in_recovery),
  };
}

/** NULL recorded = not tracked (the server does not compare it either). */
function dbState(d: Db): DbState {
  if (d.recorded == null) return "untracked";
  if (d.actual == null) return "no_actual";
  return d.recorded === d.actual ? "ok" : "mismatch";
}
const flagged = (d: Db): boolean => {
  const s = dbState(d);
  return s === "mismatch" || s === "no_actual";
};

/** Whether the CONNECTED database's own version differs: collect.ts reads the
 * default-collation index plane only then. */
export function currentDbFlagged(rows: SqlRow[]): boolean {
  return rows.map(readDb).some((d) => d.current && flagged(d));
}

const STATE_LABEL: Record<DbState, string> = {
  ok: "match",
  mismatch: "MISMATCH",
  no_actual: "MISMATCH (the OS provides no version)",
  untracked: "not tracked",
};

/** Provider letter (pg_database.datlocprovider / pg_collation.collprovider) as a name. */
export const collationProviderName = (code: unknown): string =>
  PROVIDER[String(code ?? "")] ?? String(code ?? "unknown");

/** The report's per-database rows: recorded vs OS version and the state they imply. */
export function collationDatabaseRows(rows: SqlRow[]): SqlRow[] {
  return rows.map(readDb).map((d) => ({
    database: d.name,
    connected: d.current ? "yes" : "no",
    provider: d.provider,
    locale: d.locale ?? "-",
    recorded: d.recorded ?? "-",
    actual: d.actual ?? "-",
    state: STATE_LABEL[dbState(d)],
  }));
}

type Obj = {
  collation: string;
  provider: string;
  recorded: string;
  actual: string;
  indexes: number;
  btree: number;
  unique: number;
  other: number;
  sample: string | null;
  totalMismatched: number;
  totalWithDependents: number;
};
function readObj(r: SqlRow): Obj {
  return {
    collation: String(r.collation ?? ""),
    provider: PROVIDER[String(r.provider ?? "")] ?? String(r.provider ?? "unknown"),
    recorded: String(r.recorded ?? ""),
    actual: String(r.actual ?? ""),
    indexes: cell(r.indexes),
    btree: cell(r.btree_indexes),
    unique: cell(r.unique_indexes),
    other: cell(r.other_objects),
    sample: text(r.sample),
    totalMismatched: cell(r.total_mismatched),
    totalWithDependents: cell(r.total_with_dependents),
  };
}

const dbLine = (d: Db): string => {
  const how = [d.provider, d.locale].filter(Boolean).join(", ");
  const os = d.actual == null ? "the OS provides no version" : `the OS provides ${d.actual}`;
  return `"${d.name}" recorded ${d.recorded}, ${os} (${how}${d.current ? "; the connected database" : ""})`;
};

function logEvidence(log: CollationLogSummary, sqlSignal: boolean, planesRan: boolean): string {
  const how =
    log.coverage.method === "grep"
      ? `${log.coverage.bytesScanned != null ? `${fmtBytes(log.coverage.bytesScanned)} of ` : ""}the uncompressed server log files${log.coverage.truncated ? " (stopped at the read budget)" : ""}`
      : "the newest tails of the server log files";
  const span =
    log.firstDay == null
      ? ""
      : log.firstDay === log.lastDay
        ? ` on ${log.firstDay}`
        : ` from ${log.firstDay} to ${log.lastDay}`;
  const names = [
    log.databases.length
      ? `databases ${log.databases
          .slice(0, 5)
          .map((d) => `"${d.name}"`)
          .join(", ")}`
      : null,
    log.collations.length
      ? `collations ${log.collations
          .slice(0, 5)
          .map((c) => `"${c.name}"`)
          .join(", ")}`
      : null,
  ].filter(Boolean);
  const vers = log.versions.length
    ? ` Versions in the DETAIL lines: ${log.versions.map((v) => `${v.scope} ${v.recorded} -> ${v.actual}`).join("; ")}.`
    : "";
  const lines = [
    `The server log (${how}) has ${fmt(log.databaseWarnings)} database-level and ${fmt(log.collationWarnings)} collation-level version warning line(s)${span}${names.length ? ` (${names.join("; ")})` : ""}.${vers}`,
    log.noActualVersion > 0
      ? `${plural(log.noActualVersion, "line says", "lines say")} a version was recorded but the OS provides none.`
      : null,
    "The database-level warning is logged for every new connection to a mismatched database (this tool's own included), so these count connections, not drift events.",
    !sqlSignal
      ? planesRan
        ? "The catalogs match now (recorded and actual versions agree), so these lines predate the current catalog state: the version may have been refreshed since. ALTER DATABASE/COLLATION ... REFRESH VERSION only rewrites the recorded version, so if that was done without a rebuild, check the indexes with amcheck."
        : "The catalog comparison is not available on this server (PG14 and older have no database-level version, or the plane did not run), so only the log shows this."
      : null,
  ];
  return lines.filter(Boolean).join(" ");
}

/**
 * The version-drift finding, or null. MED when a mismatch exists and a text
 * B-tree index of the connected database depends on it; LOW when nothing there
 * depends on it, when only another database differs, or when only the log
 * shows it. The log never changes the grade.
 */
export function collationFinding(a: Analysis): Finding | null {
  const dbs = a.sql.collationDb.map(readDb);
  const objs = a.sql.collationObjects.map(readObj);
  const log = a.sql.collationLog;
  const logLines = log ? log.databaseWarnings + log.collationWarnings + log.noActualVersion : 0;
  const logActive = log != null && logLines >= THRESHOLDS.collationLogMinLines;

  const flaggedDbs = dbs.filter(flagged);
  const cur = dbs.find((d) => d.current);
  const curFlagged = cur != null && flagged(cur);
  const otherFlagged = flaggedDbs.filter((d) => !d.current);
  const sqlSignal = flaggedDbs.length > 0 || objs.length > 0;
  if (!sqlSignal && !logActive) return null;

  const idxRows = curFlagged ? a.sql.collationDefaultIndexes : [];
  const totalIdx = cell(idxRows[0]?.total);
  const totalBtree = cell(idxRows[0]?.total_btree);
  const totalUnique = cell(idxRows[0]?.total_unique);
  const nonBtree = Math.max(0, totalIdx - totalBtree);
  const objBtree = objs.some((o) => o.btree > 0);
  const med = sqlSignal && (totalBtree > 0 || objBtree);
  // A plane that failed is "not measured": no dependents counted must not read
  // as "nothing depends on it".
  const failed = (source: string): boolean => a.errors.some((e) => e.source === source);
  const idxUnknown = curFlagged && failed("sql:collationDefaultIndexes");
  const objsUnknown = failed("sql:collationObjects");
  const unknown = !med && (idxUnknown || objsUnknown);

  const totalObjs = objs[0]?.totalMismatched ?? 0;
  const withDeps = objs[0]?.totalWithDependents ?? 0;
  const dbName = cur?.name ?? "";

  // Title.
  let title: string;
  if (sqlSignal && (curFlagged || objs.length > 0)) {
    const parts = [
      curFlagged ? `database "${dbName}"` : null,
      objs.length > 0
        ? `${fmt(totalObjs || objs.length)} collation${(totalObjs || objs.length) === 1 ? "" : "s"}`
        : null,
    ].filter(Boolean);
    title = `Collation version mismatch on ${parts.join(" and ")}: ${
      med
        ? `text B-tree indexes depend on ${parts.length > 1 ? "them" : "it"} and may need a rebuild (verify with amcheck)`
        : unknown
          ? "dependent indexes could not be counted (see the collection notes)"
          : "no text B-tree index in this database depends on it"
    }`;
  } else if (sqlSignal) {
    title = otherFlagged.every((d) => isTemplate(d.name))
      ? `Collation version mismatch on ${otherFlagged.map((d) => d.name).join(" and ")}: no user database is affected here, but CREATE DATABASE from template1 fails until it is refreshed`
      : `Collation version mismatch on ${plural(otherFlagged.length, "other database", "other databases")} of this server (dependent indexes are counted per database: connect to each to check)`;
  } else {
    title = `Collation version warnings in the server log (${plural(logLines, "line", "lines")}${log?.firstDay ? `, first ${log.firstDay}` : ""}); ${
      a.sql.collationDb.length > 0
        ? "the catalogs match now"
        : "catalog comparison not available on this server"
    }`;
  }

  // Evidence.
  const ev: (string | null)[] = [];
  if (flaggedDbs.length > 0) {
    ev.push(
      `Database level: ${flaggedDbs
        .slice(0, 6)
        .map(dbLine)
        .join("; ")}${flaggedDbs.length > 6 ? `; ${flaggedDbs.length - 6} more` : ""}.`,
    );
    const tracked = dbs.filter((d) => dbState(d) !== "untracked");
    if (tracked.length >= 2 && flaggedDbs.length === tracked.length) {
      ev.push(
        "Every database that tracks a version (templates included) differs, which fits one library change under the whole server rather than one database's metadata.",
      );
    } else if (tracked.length > flaggedDbs.length) {
      ev.push(
        `${plural(tracked.length - flaggedDbs.length, "other tracked database matches", "other tracked databases match")}.`,
      );
    }
    const otherUser = otherFlagged.filter((d) => !isTemplate(d.name));
    if (otherUser.length > 0) {
      ev.push(
        `Dependent indexes are counted for the connected database only (pg_depend and pg_index are per database); connect to ${otherUser
          .slice(0, 5)
          .map((d) => `"${d.name}"`)
          .join(", ")} to count theirs.`,
      );
    }
    if (flaggedDbs.some((d) => d.name === "template1")) {
      ev.push(
        'template1 differs, and CREATE DATABASE copies from it by default: the server refuses with "template database "template1" has a collation version mismatch" until template1 is refreshed (dbcommands.c; CREATE DATABASE ... TEMPLATE template0 is not affected).',
      );
    }
  }
  if (cur?.recovery && flaggedDbs.length > 0) {
    ev.push(
      "This server is a standby (pg_is_in_recovery): the recorded version was written on the primary, so a mismatch here means this standby's library differs from the one that recorded it; check the primary's image too. The amcheck documentation says such primary/standby sort-order differences generally only show on the standby.",
    );
  }
  if (curFlagged) {
    if (totalIdx > 0) {
      const names = idxRows
        .slice(0, THRESHOLDS.collationSampleIndexes)
        .map((r) => String(r.index ?? ""));
      const more = totalIdx - names.length;
      ev.push(
        `${plural(totalBtree, "B-tree index uses", "B-tree indexes use")} the database default collation (${fmt(totalUnique)} unique)${nonBtree > 0 ? `; ${fmt(nonBtree)} non-B-tree ${nonBtree === 1 ? "index" : "indexes"} too` : ""}: ${names.join(", ")}${more > 0 ? ` (+${fmt(more)} more)` : ""}. They depend on the database-level version, which pg_depend does not record, so they are read from pg_index.indcollation.`,
      );
    } else if (idxUnknown) {
      ev.push(
        "The default-collation index plane could not be read (see the collection notes), so indexes on the database default collation are not counted.",
      );
    } else {
      ev.push(
        "No index in this database uses the database default collation (pg_index.indcollation).",
      );
    }
  }
  if (objs.length > 0) {
    if (withDeps === 0) {
      ev.push(
        `Collation objects: ${fmt(totalObjs || objs.length)} collation object(s) differ but nothing in this database depends on them (no index, column or constraint).`,
      );
    } else {
      const lines = objs
        .filter((o) => o.indexes + o.other > 0)
        .slice(0, 5)
        .map(
          (o) =>
            `${o.collation} (${o.provider}): recorded ${o.recorded}, the OS provides ${o.actual}; ${plural(o.indexes, "index", "indexes")} (${fmt(o.btree)} B-tree, ${fmt(o.unique)} unique)${o.other > 0 ? ` and ${fmt(o.other)} other object(s)` : ""} depend on it${o.sample ? `: ${o.sample}` : ""}`,
        );
      ev.push(
        `Collation objects: ${fmt(totalObjs || objs.length)} collation object(s) differ; ${fmt(withDeps)} of them ${withDeps === 1 ? "has" : "have"} dependent objects. ${lines.join("; ")}.`,
      );
    }
  }
  if (objsUnknown && sqlSignal) {
    ev.push(
      "The collation-object plane could not be read (see the collection notes), so mismatched collation objects and their dependents are not counted.",
    );
  }
  if (sqlSignal) {
    ev.push(
      `Counts cover the connected database${dbName ? ` ("${dbName}")` : ""}. Partial-index predicates, CHECK constraints and partition bounds on text depend on the collation too and are not counted.`,
    );
  }
  if (logActive && log) ev.push(logEvidence(log, sqlSignal, a.sql.collationDb.length > 0));
  const checksums = a.sql.pgSettings.find((r) => String(r.name) === "data_checksums")?.setting;
  if (checksums != null && sqlSignal) {
    ev.push(
      `data_checksums is ${String(checksums)}. Page checksums verify page bytes, not that keys sit in the order the library now sorts them, so they cannot show this either way.`,
    );
  }
  const hits = a.sql.amcheckIndex.length;
  if (hits > 0 && sqlSignal) {
    ev.push(
      `${plural(hits, "amcheck hit", "amcheck hits")} in this run (see the index_corruption findings): a changed collation is a candidate cause, not a proven one.`,
    );
  }
  if (sqlSignal) {
    ev.push(
      "A differing version string does not prove the sort order changed: for libc collations the C library's version is only a proxy (distributions change collation definitions in some library upgrades, not all), so the mismatch can be metadata-only. Verify with amcheck (bt_index_check) on the dependent B-tree indexes.",
    );
  }

  return {
    severity: med ? "med" : "low",
    category: "Capacity",
    title,
    anchor: "#collation",
    evidence: ev.filter(Boolean).join(" "),
    ...meta("collation_version_mismatch"),
  };
}
