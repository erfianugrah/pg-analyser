/**
 * Evidence for the table_bloat finding (work-pg-analyser#44): dead tuples and
 * dropped columns of the flagged table, and what that means for the fix.
 *
 * Why it matters: the pg_stats estimate sizes a table from its live columns,
 * so the bytes of a dropped column (left in every old row; ALTER TABLE docs:
 * DROP COLUMN "does not physically remove the column ... the space occupied by
 * the dropped column is not reclaimed ... over time as existing rows are
 * updated") read as bloat, and so does free space that VACUUM already
 * recovered inside the file. With n_dead_tup ~ 0 neither is something VACUUM
 * can return: only a table rewrite does.
 *
 * Absent columns (an analysis from before 2026-12-02, or an index row that has
 * no pg_stat_all_tables entry) yield no note - never a claim of "0".
 */
import type { SqlRow } from "./schemas.ts";

const cell = (v: unknown): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");

/** Dead tuples at or under this share of live+dead count as "none for vacuum to do". */
const DEAD_NEGLIGIBLE_FRAC = 0.01;

/**
 * serverMajor: Postgres 19 added a built-in REPACK whose CONCURRENTLY form
 * holds ACCESS EXCLUSIVE only to swap the files (sql-repack docs: "the bulk of
 * the operation is run with SHARE UPDATE EXCLUSIVE lock"); it needs a primary
 * key or index-based replica identity and a heap table. Older majors get the
 * pg_repack / VACUUM FULL advice only.
 */
export function bloatRewriteNote(
  row: SqlRow | undefined,
  kind: "estimate" | "measured",
  serverMajor: number | null = null,
): string | undefined {
  if (!row) return undefined;
  const dead = cell(row.dead_tuples);
  const dropped = cell(row.dropped_cols);
  const live = cell(row.live_tuples);
  if (dead == null && dropped == null) return undefined;

  const parts: string[] = [];
  if (dead != null) {
    parts.push(
      `n_dead_tup ${fmt(dead)}${live != null ? ` against ${fmt(live)} live` : ""} (pg_stat_all_tables)`,
    );
  }
  if (dropped != null && dropped > 0) {
    parts.push(
      `${dropped} dropped column${dropped === 1 ? "" : "s"} (pg_attribute.attisdropped) whose bytes stay in every existing row until the table is rewritten`,
    );
  }
  const facts = parts.length ? `${parts.join("; ")}.` : "";

  const deadNegligible =
    dead != null && (dead === 0 || (live != null && dead <= DEAD_NEGLIGIBLE_FRAC * (live + dead)));
  let action = "";
  if (deadNegligible) {
    action =
      " Almost no dead tuples, so VACUUM has nothing left to clean here and will not shrink the file (it only truncates empty pages at the end): what is wasted is free space inside the file" +
      (dropped != null && dropped > 0 ? " and the dropped-column bytes" : "") +
      ". Only a rewrite reclaims it - pg_repack (copies the rows into a new table while a trigger logs concurrent writes, then swaps it in; ACCESS EXCLUSIVE only at setup and at the swap; needs a primary key or a unique index on NOT NULL columns) or VACUUM FULL (ACCESS EXCLUSIVE lock for the whole run, blocks reads and writes)." +
      (serverMajor != null && serverMajor >= 19
        ? " On this Postgres 19+ server the built-in REPACK (CONCURRENTLY) does the same online: ACCESS EXCLUSIVE only to swap the files, needs a primary key or index-based replica identity."
        : "");
  } else if (dropped != null && dropped > 0) {
    action =
      " VACUUM clears the dead tuples for reuse, but the dropped-column bytes only go with a rewrite (pg_repack, or VACUUM FULL under an ACCESS EXCLUSIVE lock).";
  }
  const scope =
    kind === "measured" && dropped != null && dropped > 0
      ? " pgstattuple counts dropped-column bytes as live tuple data, so the reclaimable figure is a floor for what a rewrite frees."
      : kind === "estimate" && dropped != null && dropped > 0
        ? " The estimate cannot separate dropped-column bytes from free space."
        : "";
  return `${facts}${action}${scope}`.trim() || undefined;
}

const mb = (n: number): string => `${fmt(n / (1024 * 1024))} MB`;

/**
 * Heap vs TOAST split for a measured (pgstattuple_approx) row
 * (work-pg-analyser#45): a table's large values live in its TOAST relation,
 * which can hold more free space than the heap (a real run: heap 9.0 of
 * 12.9 GB free, TOAST 15.9 of 25.3 GB). Rows collected before the split
 * columns existed carry no toast_* cells and get no note.
 */
export function bloatToastNote(row: SqlRow | undefined): string | undefined {
  if (!row) return undefined;
  const toast = cell(row.toast_bytes);
  const toastFree = cell(row.toast_reclaimable_bytes);
  const heap = cell(row.total_bytes);
  const heapFree = cell(row.heap_reclaimable_bytes);
  if (toast == null || toastFree == null || toast <= 0) return undefined;
  const heapPart = heap != null && heapFree != null ? `heap ${mb(heapFree)} of ${mb(heap)}, ` : "";
  return `Reclaimable by relation (pgstattuple_approx): ${heapPart}TOAST ${mb(toastFree)} of ${mb(toast)}.`;
}
