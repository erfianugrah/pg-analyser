/**
 * Disk checks that compare what the database directory holds with what
 * Postgres can account for (work-pg-analyser#57).
 *
 * A) db_size_unaccounted. pg_database_size() sums every file under
 * base/<db oid> (plus the database's directories in other tablespaces), while
 * pg_relation_size() only knows relations. QUERIES.sizeGap sums all four forks
 * (main, fsm, vm, init) of every relation kind that has storage - tables,
 * indexes, sequences, TOAST tables and materialized views; views, composite
 * types, foreign tables and partitioned tables/indexes have none, checked on
 * PG 17.11 with pg_relation_filenode() - and leaves out shared catalogs, whose
 * files live in global/ and are not part of pg_database_size. TOAST is summed
 * as its own relations, so nothing is counted twice (summing
 * pg_total_relation_size per table would). Temp relations stay in: their
 * files (t<backend>_<filenode>) are in the directory too.
 *
 * On a healthy database the gap is pg_internal.init + PG_VERSION +
 * pg_filenode.map: 161,459 bytes on a fresh PG 17.11 database, and the same
 * 161,459 with 120,415 pg_class rows (the init file caches the system catalogs
 * only, so it does not grow with the user's relations).
 *
 * QUERIES.orphanFiles (superuser: pg_ls_dir and pg_stat_file are superuser by
 * default, functions-admin) says which files make up the gap: numeric
 * filenodes that pg_filenode_relation(0, filenode) maps to no relation, and
 * files whose names are not relation files at all (an extension's own files,
 * e.g. PGroonga's pgrn*). Empty files are not candidates: dropping a relation
 * truncates its first segment and leaves the empty file until the next
 * checkpoint (md.c mdunlink; reproduced: gone after CHECKPOINT). A file no
 * relation points to is also what a VACUUM FULL / CLUSTER / REINDEX /
 * CREATE INDEX that has not committed yet has written, so candidates are not
 * proof, and the card says so.
 *
 * B) rewriteHeadroom. A table rewrite writes a copy of the table and all of
 * its indexes and releases the old files at the end (PostgreSQL routine
 * vacuuming 24.1.2, REPACK: "free disk space at least equal to the sum of the
 * table size and the index sizes"); pg_repack documents about twice that.
 * When the free bytes of the data volume are known, the table_bloat card says
 * whether the rewrite fits and drops "reclaim it with a rewrite" to "free
 * space first" when it does not.
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const cell = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");
const bytesText = (n: number): string =>
  n >= GIB ? `${(n / GIB).toFixed(1)} GB` : n >= MIB ? `${fmt(n / MIB)} MB` : `${fmt(n)} bytes`;
const plural = (n: number, w: string, ws = `${w}s`): string => `${fmt(n)} ${n === 1 ? w : ws}`;

/** Extensions known to keep files in the database directory outside pg_class. */
const FILE_KEEPING_EXTENSIONS = ["pgroonga"] as const;

function restartEvidence(a: Analysis, hasOrphans: boolean): string {
  const rl = a.sql.restartLog;
  if (!rl) {
    return "Server-log restart history was not collected, so a crash is neither seen nor ruled out.";
  }
  const recovered = rl.restarts.filter((r) => r.startup === "recovery");
  // A crash line with no start line after it is not a recovery the log shows.
  const unseen = rl.restarts.filter((r) => r.verdict === "crash_start_unseen");
  const unseenNote = unseen.length
    ? ` The postmaster also logged ${plural(unseen.length, "child-process crash", "child-process crashes")} with no restart line after ${unseen.length === 1 ? "it" : "them"} in that text (latest ${unseen[unseen.length - 1]?.at}), so whether the server restarted is not shown.`
    : "";
  if (recovered.length > 0) {
    const latest = recovered[recovered.length - 1];
    return `${fmt(recovered.length)} of ${plural(rl.total, "restart")} in the scanned server log ran crash recovery (latest ${latest?.at})${hasOrphans ? "; the modification times of the files above can be compared with that time" : ""}.${unseenNote}`;
  }
  const span = rl.coverage
    ? ` (${rl.coverage.from.slice(0, 16)} to ${rl.coverage.to.slice(0, 16)} UTC)`
    : "";
  return `No restart in the scanned server log${span} ran crash recovery.${unseenNote}`;
}

function scanEvidence(a: Analysis, gap: number, otherTablespaceRels: number): string {
  const scan = a.sql.orphanFiles[0];
  if (!scan) {
    return "The file-level scan needs pg_ls_dir (a superuser connection), which this run did not have, so orphaned files and non-relation files could not be told apart.";
  }
  const orphans = cell(scan.orphan_files) ?? 0;
  const orphanBytes = cell(scan.orphan_bytes) ?? 0;
  const others = cell(scan.other_files) ?? 0;
  const otherBytes = cell(scan.other_bytes) ?? 0;
  const parts: string[] = [];
  if (orphans > 0) {
    const oldest = scan.orphan_oldest ? String(scan.orphan_oldest) : null;
    const newest = scan.orphan_newest ? String(scan.orphan_newest) : null;
    const when =
      oldest && newest
        ? oldest === newest
          ? `; last modified ${oldest}`
          : `; last modified between ${oldest} and ${newest}`
        : "";
    const running = cell(scan.rewrites_running) ?? 0;
    parts.push(
      `File scan of base/<db oid> (pg_ls_dir): ${plural(orphans, "file")} of ${bytesText(orphanBytes)} (${Math.round((100 * orphanBytes) / Math.max(gap, 1))}% of the gap) hold data but match no relation (pg_filenode_relation is NULL)${scan.orphan_top ? `, largest: ${scan.orphan_top}` : ""}${when}. These are candidates, not proof: the new file of a VACUUM FULL, CLUSTER, REINDEX or CREATE INDEX that has not committed yet also matches no relation (pg_stat_progress_cluster and pg_stat_progress_create_index listed ${plural(running, "such operation")} at collection time; ALTER TABLE rewrites report no progress). Empty files left until the next checkpoint are not counted.`,
    );
  }
  if (others > 0) {
    parts.push(
      `${plural(others, "further file")} (${bytesText(otherBytes)}) in that directory ${others === 1 ? "is" : "are"} not relation files or the standard PG_VERSION, pg_filenode.map and pg_internal.init${scan.other_top ? `: ${scan.other_top}` : ""}.`,
    );
  }
  if (orphans === 0 && others === 0) {
    parts.push(
      "The file scan of base/<db oid> found no file with data that matches no relation and no non-relation file, so the gap is not explained by files in the default tablespace directory.",
    );
  }
  if (otherTablespaceRels > 0) {
    parts.push(
      `${plural(otherTablespaceRels, "relation")} live in other tablespaces, whose directories the scan did not list.`,
    );
  }
  return parts.join(" ");
}

export function sizeGapFinding(a: Analysis): Finding | null {
  const row = a.sql.sizeGap[0];
  if (!row) return null;
  const db = cell(row.db_bytes) ?? a.sql.dbSizeBytes;
  const rel = cell(row.relation_bytes);
  if (db == null || rel == null || db <= 0) return null;
  const gap = db - rel;
  const share = gap / db;
  if (gap < THRESHOLDS.sizeGapMinBytes || share < THRESHOLDS.sizeGapMinFrac) return null;
  const severity =
    gap >= THRESHOLDS.sizeGapMedBytes || share >= THRESHOLDS.sizeGapMedFrac ? "med" : "low";
  const relations = cell(row.relations);
  const present = new Set(a.sql.extensions.map((e) => String(e.name)));
  const keepers = FILE_KEEPING_EXTENSIONS.filter((e) => present.has(e));

  const evidence = [
    `pg_database_size is ${bytesText(db)}; the ${relations != null ? plural(relations, "relation") : "relations"} in pg_class that have storage (tables, indexes, sequences, TOAST tables and materialized views, all four forks, temp relations included, shared catalogs excluded) add up to ${bytesText(rel)}, leaving ${bytesText(gap)} (${Math.round(share * 100)}%). On a healthy database the gap is pg_internal.init, PG_VERSION and pg_filenode.map: 161,459 bytes on a fresh PostgreSQL 17.11 database, and the same with 120,000 relations.`,
    ...keepers.map(
      (e) =>
        `Extension ${e} is installed; PGroonga keeps its own pgrn* files in the database directory (its docs: pgroonga_database_remove "removes all PGroonga related files (pgrn* files) from PostgreSQL database directories"); those are not relation forks, so pg_relation_size does not count them and they can be part of this gap.`,
    ),
    scanEvidence(a, gap, cell(row.other_tablespace_relations) ?? 0),
    restartEvidence(a, (cell(a.sql.orphanFiles[0]?.orphan_files) ?? 0) > 0),
  ].join(" ");

  return {
    severity,
    category: "Capacity",
    title: `${bytesText(gap)} of the database directory is not accounted for by any relation (${Math.round(share * 100)}% of ${bytesText(db)})`,
    anchor: "#sizegap",
    evidence,
    ...meta("db_size_unaccounted"),
  };
}

/** Free bytes on the data volume, and where the number came from; null when
 * neither the Management API disk plane nor the disk trend series has it. */
export function dataVolumeFree(a: Analysis): { bytes: number; basis: string } | null {
  const avail = a.disk?.availBytes;
  if (avail != null) return { bytes: avail, basis: "Management API disk metrics at collection" };
  const last = (title: string) => a.trends.find((s) => s.title === title)?.points.at(-1);
  const size = last("Disk size (bytes)");
  const pct = last("Disk used (%)");
  if (!size || !pct || size.v <= 0) return null;
  const at = new Date(pct.t * 1000).toISOString().slice(0, 16).replace("T", " ");
  return {
    bytes: (size.v * (100 - pct.v)) / 100,
    basis: `latest disk trend sample ${at} UTC`,
  };
}

export interface RewriteHeadroom {
  /** Free space is under table + indexes: the card should say "free space first". */
  tight: boolean;
  /** Evidence sentence(s). */
  note: string;
  /** Prefix for the card's remediation when tight. */
  lead?: string;
  /** Words in the card title before the rewrite tool when tight. */
  titleLead?: string;
}

/**
 * row: a bloat or bloatExact row (name, total_relation_bytes, waste_bytes /
 * reclaimable_bytes). total_relation_bytes is pg_total_relation_size: heap,
 * TOAST and every index, the "table size plus the index sizes" of the REPACK
 * docs; rows from an older run fall back to biggestTables.
 */
export function rewriteHeadroom(
  a: Analysis,
  row: SqlRow | undefined,
  opts: { kind: "estimate" | "measured"; serverMajor: number | null },
): RewriteHeadroom | null {
  if (!row) return null;
  const free = dataVolumeFree(a);
  if (!free) return null;
  const total =
    cell(row.total_relation_bytes) ??
    cell(a.sql.biggestTables.find((t) => t.table === row.name)?.total_bytes);
  if (total == null || total <= 0) return null;
  const reclaimable = cell(opts.kind === "measured" ? row.reclaimable_bytes : row.waste_bytes) ?? 0;
  const compacted = Math.max(0, total - reclaimable);
  const have = `${bytesText(free.bytes)} free on the data volume (${free.basis})`;
  const bound = `A rewrite (VACUUM FULL, CLUSTER, REPACK or pg_repack) writes a copy of the table and all of its indexes before the old files are released, which the PostgreSQL docs size at the table plus its indexes: ${bytesText(total)} here.`;

  if (free.bytes < total) {
    // Without a reclaimable figure the bound is all there is: say "may not fit",
    // never "would not fit after compaction".
    const verdict =
      reclaimable <= 0
        ? "The free space is under that bound, so it may not fit."
        : free.bytes < compacted
          ? `The copy holds live rows only, so ${bytesText(reclaimable)} less is needed (${bytesText(compacted)}), and the free space is under that too: it would not fit even after compaction.`
          : `The copy holds live rows only, so ${bytesText(reclaimable)} less is needed (${bytesText(compacted)}); the free space is above that but under the full bound, so it may not fit.`;
    return {
      tight: true,
      note: `Rewrite headroom: ${have}. ${bound} ${verdict}`,
      lead: "Free disk space first (grow the volume, or drop or archive data), then rewrite: the data volume has less free space than the table and its indexes together.",
      titleLead: "free disk space first, then ",
    };
  }
  const twice =
    (opts.serverMajor == null || opts.serverMajor < 19) && free.bytes < 2 * total
      ? ` pg_repack's own documentation asks for about twice the table and its indexes (${bytesText(2 * total)}), which this free space does not reach.`
      : "";
  return {
    tight: false,
    note: `Rewrite headroom: ${have} covers the table plus its indexes (${bytesText(total)}).${twice}`,
  };
}
