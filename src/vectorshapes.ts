/**
 * pgvector query shapes and partial HNSW indexes: three findings from data that
 * is already collected, wired into deriveFindings by one call.
 *
 *   vector_query_no_index_shape - a statement whose text computes the distance
 *     for every row before the ORDER BY ... LIMIT can reach the index: a
 *     MATERIALIZED CTE or an OFFSET subquery that returns the distance as a
 *     column, or an ORDER BY on a constant minus the distance. Measured in a
 *     local Docker lab (pgvector 0.8.7, PostgreSQL 17.12, 100,000 rows x 384
 *     dimensions, 8 loads of the dataset): those shapes used no index in 8 of 8
 *     loads and ran 16.5 to 21.9 times the plain query's median. The keyword
 *     MATERIALIZED is not the cause (a MATERIALIZED CTE with ORDER BY and LIMIT
 *     inside kept the index), so the matcher keys on the shape. A plain EXPLAIN
 *     of each shape on a 40,000-row table confirmed it, and added the alias form
 *     (`SELECT 1 - (a <=> b) AS s ... ORDER BY s DESC`, a seq scan like the
 *     expression itself) and OFFSET 5 (a fence like OFFSET 0). A second EXPLAIN
 *     pass (2026-12-04) added a keyword-less CTE read twice (materialized by
 *     Postgres) and an outer ORDER BY on a `1 - distance` alias defined in a
 *     subquery or CTE; a bare-distance alias ordered ascending kept the index.
 *   hnsw_partial_never_scanned - partial HNSW indexes with idx_scan 0.
 *   filtered_vector_query - the existing finding, now with the iterative-scan
 *     remedy gated on the installed pgvector version, and raised only for a
 *     statement that names a table with an hnsw/ivfflat index.
 *
 * pg_stat_statements stores constants as $n: `OFFSET 0` reads `offset $2` and
 * `1 - (x <=> y)` reads `$1 - (x <=> $2)`, so the matcher cannot tell OFFSET 0
 * from OFFSET 20 (both keep a subquery from being flattened) and takes any
 * constant before the minus. A text match is a signal, not a plan: only EXPLAIN
 * shows the plan, and a selective WHERE inside a CTE shrinks its cost (the
 * lab's filtered CTE ran on the filter column's B-tree).
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Analysis, SqlRow } from "./schemas.ts";
import { fmtWindow, stmtCaveat, tableCaveat, tableWindow } from "./statswindow.ts";

// --- the text matcher --------------------------------------------------------

export type NoIndexShape =
  | "materialized_cte"
  | "shared_cte"
  | "offset_subquery"
  | "order_by_expression";
export interface ShapeHit {
  shape: NoIndexShape;
  /** CTE name (materialized_cte, shared_cte) or output alias (order_by_expression); "" otherwise. */
  detail: string;
}

/** pgvector distance operators: <-> (L2), <#> (inner product), <=> (cosine), <+> (L1), <~> (Hamming), <%> (Jaccard). */
const DIST_OP = /<->|<#>|<=>|<\+>|<~>|<%>/;
/** A constant (pg_stat_statements: $n) minus an expression, as in `1 - (a <=> b)`. */
const CONST_MINUS = /^[\s(]*(?:\$\d+|\d+(?:\.\d+)?)\s*-\s*/;

/** Lower-cased text with comments dropped and string literals emptied. */
function cleanSql(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i] as string;
    const next = sql[i + 1];
    if (c === "'") {
      i++;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      i++;
      out += "''";
    } else if (c === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      out += " ";
    } else if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? n : end;
      out += " ";
    } else {
      out += c;
      i++;
    }
  }
  return out.toLowerCase();
}

interface Scope {
  /** Index of the opening paren in the cleaned text; -1 for the whole statement. */
  open: number;
  /** `open` of the enclosing group; -1 when it is the statement itself. */
  parent: number;
  /** First character after the paren; the scope's text is [start, end). */
  start: number;
  end: number;
  /** False when the text ends before the closing paren (a truncated statement). */
  closed: boolean;
  /** The scope's text with every nested group's content blanked, same length. */
  masked: string;
}

/** The statement itself and every parenthesised group, each with its own top level exposed. */
function scopesOf(t: string): Scope[] {
  const found: { open: number; parent: number; end: number; closed: boolean }[] = [
    { open: -1, parent: -1, end: t.length, closed: true },
  ];
  const stack: number[] = [];
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === "(") stack.push(i);
    else if (c === ")") {
      const open = stack.pop();
      if (open !== undefined)
        found.push({ open, parent: stack[stack.length - 1] ?? -1, end: i, closed: true });
    }
  }
  for (const [k, open] of stack.entries())
    found.push({ open, parent: stack[k - 1] ?? -1, end: t.length, closed: false });
  return found.map((g) => {
    let depth = 0;
    let masked = "";
    for (let i = g.open + 1; i < g.end; i++) {
      const c = t[i] as string;
      if (c === "(") {
        masked += depth === 0 ? "(" : " ";
        depth++;
      } else if (c === ")") {
        depth = Math.max(0, depth - 1);
        masked += depth === 0 ? ")" : " ";
      } else masked += depth === 0 ? c : " ";
    }
    return { ...g, start: g.open + 1, masked };
  });
}

/** Top-level SELECT list of a scope (original text, masked text), or null when no FROM is visible. */
function selectList(t: string, s: Scope): { text: string; masked: string } | null {
  const m = /\bselect\b/.exec(s.masked);
  if (!m) return null;
  const from = m.index + m[0].length;
  const rel = s.masked.slice(from).search(/\bfrom\b/);
  if (rel < 0) return null;
  return {
    text: t.slice(s.start + from, s.start + from + rel),
    masked: s.masked.slice(from, from + rel),
  };
}

const hasTop = (s: Scope, re: RegExp) => re.test(s.masked);
const ORDER_BY = /\border\s+by\b/;
const LIMIT = /\blimit\b/;

/** The first ORDER BY key of a scope (original text, direction stripped), or null. */
function firstOrderKey(t: string, s: Scope): string | null {
  const m = /\border\s+by\b/.exec(s.masked);
  if (!m) return null;
  const from = m.index + m[0].length;
  const stop = s.masked
    .slice(from)
    .search(/\b(limit|offset|fetch|for|union|intersect|except|window)\b/);
  const clauseEnd = stop < 0 ? s.masked.length : from + stop;
  const comma = s.masked.slice(from, clauseEnd).indexOf(",");
  const keyEnd = comma < 0 ? clauseEnd : from + comma;
  return t
    .slice(s.start + from, s.start + keyEnd)
    .trim()
    .replace(/\s+(asc|desc)(\s+nulls\s+(first|last))?$/, "")
    .replace(/\s+nulls\s+(first|last)$/, "")
    .trim();
}

/** The output alias of a select item, quotes stripped, or null. */
function aliasOf(item: string): string | null {
  const m = /\bas\s+("[^"]+"|[a-z_][\w$]*)\s*$/.exec(item.trim());
  return m?.[1] ? m[1].replace(/"/g, "") : null;
}

/** The items of a scope's top-level SELECT list (original text), split at top-level commas. */
function selectItems(t: string, s: Scope): string[] {
  const list = selectList(t, s);
  if (!list) return [];
  let at = 0;
  return list.masked.split(",").map((piece) => {
    const item = list.text.slice(at, at + piece.length);
    at += piece.length + 1;
    return item;
  });
}

/** Output aliases of a scope's select list that are a constant minus the distance. */
function similarityAliases(t: string, s: Scope): string[] {
  const out: string[] = [];
  for (const item of selectItems(t, s)) {
    const alias = aliasOf(item);
    if (alias && CONST_MINUS.test(item) && DIST_OP.test(item)) out.push(alias);
  }
  return out;
}

/** A group that feeds the scope around it: a subquery in FROM/JOIN or a CTE body. */
function feedsOuter(t: string, s: Scope): boolean {
  const prefix = t.slice(Math.max(0, s.open - 40), s.open);
  return (
    /(?:\bfrom|\bjoin|\blateral|,)\s*$/.test(prefix) ||
    /\bas\s+(?:not\s+materialized\s*)?$/.test(prefix)
  );
}

/** Each FROM clause at a scope's top level: its text and offset in the scope's masked text. */
function fromClauses(masked: string): { text: string; at: number }[] {
  const out: { text: string; at: number }[] = [];
  for (const m of masked.matchAll(/(?<!\bdistinct\s+)\bfrom\b/g)) {
    const at = m.index + m[0].length;
    const stop = masked
      .slice(at)
      .search(
        /\b(where|group|order|limit|offset|having|window|union|intersect|except|fetch|for|returning|select)\b/,
      );
    out.push({ text: masked.slice(at, stop < 0 ? masked.length : at + stop), at });
  }
  return out;
}

/** How often the CTE `name` (defined by `def`) is read as a table after its definition. */
function cteReads(scopes: Scope[], def: Scope, name: string): number {
  const ref = new RegExp(`(?:^\\s*|\\bjoin\\s+|,\\s*)(?:only\\s+)?${esc(name)}(?![\\w$."(])`, "g");
  let n = 0;
  for (const p of scopes)
    for (const c of fromClauses(p.masked))
      for (const m of c.text.matchAll(ref))
        if (p.start + c.at + m.index + m[0].length > def.end) n++;
  return n;
}

/** `WITH name [(cols)] AS (` or `, name AS (` with no MATERIALIZED keyword: the CTE name. */
const CTE_HEAD = /(?:\bwith\s+|,\s*)("[^"]+"|[a-z_][\w$]*)(?:\s*\([^()]*\))?\s+as\s*$/;

/**
 * Keyword-less CTEs that return the distance and are read more than once:
 * Postgres inlines a CTE only when it is read once (or NOT MATERIALIZED), so
 * these are materialized like the MATERIALIZED form (local EXPLAIN: a CTE Scan
 * over a Seq Scan for a self join, a scalar subquery, UNION ALL, a comma join
 * and a chain; the same bodies read once or NOT MATERIALIZED kept the index).
 * RECURSIVE statements are not judged.
 */
function sharedCtes(
  t: string,
  scopes: Scope[],
  returnsDistance: (s: Scope) => boolean,
): ShapeHit[] {
  if (/\bwith\s+recursive\b/.test(t)) return [];
  const hits: ShapeHit[] = [];
  for (const s of scopes) {
    if (s.open < 0 || !s.closed || !/^\s*select\b/.test(s.masked)) continue;
    const name = CTE_HEAD.exec(t.slice(Math.max(0, s.open - 160), s.open))?.[1];
    if (!name || !returnsDistance(s) || hasTop(s, ORDER_BY) || hasTop(s, LIMIT)) continue;
    if (cteReads(scopes, s, name) >= 2) hits.push({ shape: "shared_cte", detail: name });
  }
  return hits;
}

/**
 * Shapes in one statement's text that cannot use an index ordered by the
 * distance. Conservative on purpose: a scope whose closing paren is missing
 * (text cut at the plane's length) is not judged, a CTE with an ORDER BY or
 * LIMIT inside is the index-friendly form, and an alias of the bare distance
 * is fine. A keyword-less CTE read twice is implicitly materialized
 * (shared_cte), and an outer ORDER BY on an alias that a subquery or CTE
 * defines as a constant minus the distance is the same expression the S7
 * shape orders by. Not detected: ORDER BY the bare distance DESC, and a CTE
 * read twice that returns the vector column instead of the distance.
 */
export function noIndexShapes(query: string): ShapeHit[] {
  if (!DIST_OP.test(query)) return [];
  const t = cleanSql(query);
  const scopes = scopesOf(t);
  const hits: ShapeHit[] = [];
  const add = (h: ShapeHit) => {
    if (!hits.some((x) => x.shape === h.shape && x.detail === h.detail)) hits.push(h);
  };

  // A scope that returns the distance as a column for every row of its source.
  const returnsDistance = (s: Scope) => {
    const list = selectList(t, s);
    return list !== null && DIST_OP.test(list.text);
  };

  const materialized = new Set<number>();
  for (const m of t.matchAll(/(?:("[^"]+"|[a-z_][\w$]*)\s+)as\s+(not\s+)?materialized\s*\(/g)) {
    if (m[2]) continue;
    const open = m.index + m[0].length - 1;
    const s = scopes.find((x) => x.open === open);
    if (!s?.closed) continue;
    materialized.add(open);
    if (returnsDistance(s) && !hasTop(s, ORDER_BY) && !hasTop(s, LIMIT))
      add({ shape: "materialized_cte", detail: m[1] ?? "" });
  }
  for (const h of sharedCtes(t, scopes, returnsDistance)) add(h);

  for (const s of scopes) {
    if (s.open < 0 || !s.closed || materialized.has(s.open)) continue;
    if (!/^\s*select\b/.test(s.masked)) continue;
    if (
      feedsOuter(t, s) &&
      returnsDistance(s) &&
      !hasTop(s, ORDER_BY) &&
      hasTop(s, /\boffset\s+(?:\$\d+|\d+)\b/)
    )
      add({ shape: "offset_subquery", detail: "" });
  }

  for (const s of scopes) {
    const key = firstOrderKey(t, s);
    if (!key) continue;
    if (CONST_MINUS.test(key) && DIST_OP.test(key)) {
      add({ shape: "order_by_expression", detail: "" });
      continue;
    }
    const alias = /^(?:[a-z_][\w$]*\.)?("[^"]+"|[a-z_][\w$]*)$/.exec(key)?.[1]?.replace(/"/g, "");
    if (!alias) continue;
    // the alias may be defined in this scope's own select list, or by a subquery
    // or CTE it reads from; a source that does its own ORDER BY or LIMIT is the
    // index-friendly form (the sort outside sees only its rows)
    const sources = [
      s,
      ...scopes.filter(
        (c) =>
          c.parent === s.open &&
          c.closed &&
          /^\s*select\b/.test(c.masked) &&
          feedsOuter(t, c) &&
          !hasTop(c, ORDER_BY) &&
          !hasTop(c, LIMIT),
      ),
    ];
    if (sources.some((src) => similarityAliases(t, src).includes(alias)))
      add({ shape: "order_by_expression", detail: alias });
  }
  return hits;
}

// --- shared helpers -----------------------------------------------------------

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
const known = (v: unknown): v is number | string => v !== null && v !== undefined && v !== "";

const fmtBytes = (n: number): string =>
  n >= 1024 ** 3
    ? `${(n / 1024 ** 3).toFixed(1)} GB`
    : n >= 1024 ** 2
      ? `${(n / 1024 ** 2).toFixed(1)} MB`
      : `${Math.round(n / 1024)} kB`;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether the statement text names the table (bare or schema-qualified, quoted or not). */
function namesTable(query: string, schema: string, table: string): boolean {
  const t = cleanSql(query);
  const re = new RegExp(
    `(?:^|[^\\w$."])(?:"?${esc(schema.toLowerCase())}"?\\s*\\.\\s*)?"?${esc(table.toLowerCase())}"?(?![\\w$])`,
  );
  return re.test(t);
}

/** `CREATE INDEX ... WHERE (...)`: pg_get_indexdef prints the predicate after the options. */
const PARTIAL = /\sWHERE\s/;
const isPartial = (r: SqlRow) => typeof r.definition === "string" && PARTIAL.test(r.definition);
const predicateOf = (r: SqlRow) =>
  String(r.definition ?? "")
    .replace(/^.*?\sWHERE\s+/s, "")
    .slice(0, 80);

const vectorIndexesOn = (a: Analysis, query: string): SqlRow[] =>
  a.sql.vectorIndexes.filter((r) => namesTable(query, String(r.schema), String(r.table)));

/** pgvector's installed version from the extension inventory, or null when not collected or unparseable. */
export function pgvectorVersion(
  a: Analysis,
): { text: string; major: number; minor: number } | null {
  const row = a.sql.extensions.find((r) => r.name === "vector");
  const m = /^(\d+)\.(\d+)/.exec(String(row?.installed ?? ""));
  if (!row || !m) return null;
  return { text: String(row.installed), major: Number(m[1]), minor: Number(m[2]) };
}

/**
 * Whether the installed pgvector is at least major.minor, or null when the
 * version was not collected. Compares the pair, so 1.x is above every 0.x
 * (a "0.<minor>" parse read 1.0.0 as unavailable, work-pg-analyser#73). Gates
 * used: halfvec from 0.7.0, iterative index scans from 0.8.0.
 */
export function pgvectorAtLeast(a: Analysis, major: number, minor: number): boolean | null {
  const v = pgvectorVersion(a);
  if (!v) return null;
  return v.major > major || (v.major === major && v.minor >= minor);
}

/**
 * Statements that carry a distance operator, one row per queryid, the plane
 * with the longest text first. The older planes (160-char text) are the
 * fallback for an analysis.json that predates vectorStatements; the filtered
 * finding has always read the by-time and I/O planes only, so topByCalls is
 * opt-in.
 */
function vectorCandidates(a: Analysis, byCalls: boolean): SqlRow[] {
  const seen = new Set<string>();
  const out: SqlRow[] = [];
  for (const r of [
    ...(a.sql.vectorStatements ?? []),
    ...a.sql.topStatements,
    ...(byCalls ? a.sql.topByCalls : []),
    ...a.sql.queryIoStats,
  ]) {
    const q = String(r.query ?? "");
    if (!DIST_OP.test(q)) continue;
    const id = String(r.queryid ?? q);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(r);
  }
  return out;
}

const snippet = (r: SqlRow) => String(r.query ?? "").slice(0, 110);

// --- vector_query_no_index_shape ---------------------------------------------

const SHAPE_TEXT: Record<NoIndexShape, (h: ShapeHit) => string> = {
  materialized_cte: (h) =>
    `the materialized CTE ${h.detail || "(unnamed)"} returns the distance for every row, with no ORDER BY or LIMIT inside it`,
  shared_cte: (h) =>
    `the CTE ${h.detail || "(unnamed)"} is read more than once, so Postgres materializes it, and it returns the distance for every row, with no ORDER BY or LIMIT inside it`,
  offset_subquery: () =>
    "a subquery returns the distance for every row and ends in OFFSET (the stored text shows OFFSET $n, so OFFSET 0 and any other offset read the same; both keep the subquery from being flattened)",
  order_by_expression: (h) =>
    h.detail
      ? `ORDER BY the output column ${h.detail}, a constant minus the distance, not the distance itself`
      : "ORDER BY a constant minus the distance, not the distance itself",
};

interface ShapeStatement {
  row: SqlRow;
  hits: ShapeHit[];
  index: SqlRow;
  more: number;
  tableBytes: number | null;
}

function shapeStatements(a: Analysis): ShapeStatement[] {
  const out: ShapeStatement[] = [];
  for (const row of vectorCandidates(a, true)) {
    const hits = noIndexShapes(String(row.query ?? ""));
    if (!hits.length) continue;
    const idx = vectorIndexesOn(a, String(row.query ?? ""));
    const index = idx[0];
    if (!index) continue;
    const bytes = known(index.table_bytes) ? num(index.table_bytes) : null;
    if (bytes !== null && bytes < THRESHOLDS.vectorShapeMinTableBytes) continue;
    out.push({ row, hits, index, more: idx.length - 1, tableBytes: bytes });
  }
  return out.sort((p, q) => num(q.row.total_ms) - num(p.row.total_ms));
}

/** Blocks per call close to the table's own blocks: a full read, which an index scan would not make. */
function fullRead(s: ShapeStatement): boolean {
  if (s.tableBytes === null || !known(s.row.blks_per_call)) return false;
  return num(s.row.blks_per_call) >= THRESHOLDS.vectorShapeReadFrac * (s.tableBytes / 8192);
}

function shapeFinding(a: Analysis): Finding | null {
  const stmts = shapeStatements(a);
  if (!stmts.length) return null;
  const caveat = stmtCaveat(a);
  const strong = stmts.some(
    (s) => num(s.row.calls) >= THRESHOLDS.vectorShapeMinCalls && fullRead(s),
  );
  const lines = stmts.slice(0, 3).map((s) => {
    const r = s.row;
    const shape = s.hits.map((h) => SHAPE_TEXT[h.shape](h)).join("; ");
    const blocks =
      s.tableBytes === null
        ? ", table size not collected"
        : !known(r.blks_per_call)
          ? ", block counts not collected for this statement"
          : `, ${num(r.blks_per_call)} blocks per call against ${Math.round(s.tableBytes / 8192)} blocks in the table (${fullRead(s) ? "about a full read" : "not a full read: a filter or another index may narrow the scan"})`;
    const rpc = r.rpc_fn ? ` via ${String(r.rpc_fn)}` : "";
    const idx = s.index;
    return `${snippet(r)}${rpc}: ${shape}; ${num(r.calls)} calls, ${num(r.mean_ms)} ms mean${blocks}; ${String(idx.method)} index ${String(idx.index)} on ${String(idx.schema)}.${String(idx.table)} (${String(idx.index_size ?? fmtBytes(num(idx.index_bytes)))})${s.more > 0 ? ` and ${s.more} more` : ""}`;
  });
  const n = stmts.length;
  return {
    severity: strong && !caveat ? "med" : "low",
    category: "Performance",
    title: `${n} vector-search statement${n === 1 ? "" : "s"} ${n === 1 ? "has" : "have"} a shape that cannot use the table's ANN index (the distance is computed for every row before ORDER BY ... LIMIT)`,
    anchor: "#outliers",
    evidence: [
      `${lines.join(" | ")}${n > 3 ? ` (+${n - 3} more)` : ""}.`,
      "Matched on the stored statement text, and on a vector index on a table the statement names (QUERIES.vectorIndexes lists the 50 largest). The text cannot show a selective WHERE inside the CTE or subquery that narrows its rows first: EXPLAIN (ANALYZE, BUFFERS) shows the plan.",
      caveat,
    ]
      .filter(Boolean)
      .join(" "),
    ...meta("vector_query_no_index_shape"),
  };
}

// --- hnsw_partial_never_scanned ----------------------------------------------

function partialFinding(a: Analysis): Finding | null {
  const partial = a.sql.vectorIndexes.filter((r) => r.method === "hnsw" && isPartial(r));
  const never = partial.filter((r) => known(r.idx_scan) && num(r.idx_scan) === 0);
  if (!never.length) return null;
  const bytes = never.reduce((s, r) => s + num(r.index_bytes), 0);
  const win = tableWindow(a);
  const caveat = tableCaveat(a);
  const med =
    !caveat &&
    win?.exact === true &&
    win.days >= THRESHOLDS.minStatsWindowDays &&
    bytes >= THRESHOLDS.partialHnswUnusedMedBytes;
  const list = never
    .slice(0, 5)
    .map(
      (r) =>
        `${String(r.schema)}.${String(r.index)} on ${String(r.schema)}.${String(r.table)} WHERE ${predicateOf(r)} (${fmtBytes(num(r.index_bytes))})`,
    )
    .join("; ");
  const tables = new Set(never.map((r) => `${String(r.schema)}.${String(r.table)}`));
  const shapeNames = shapeStatements(a).filter((s) =>
    tables.has(`${String(s.index.schema)}.${String(s.index.table)}`),
  );
  const n = never.length;
  return {
    severity: med ? "med" : "low",
    category: "Capacity",
    title: `${n} partial HNSW index${n === 1 ? "" : "es"} never scanned (idx_scan 0, ${fmtBytes(bytes)} together)`,
    anchor: "#extensions",
    evidence: [
      `${n} of ${partial.length} partial HNSW ${partial.length === 1 ? "index has" : "indexes have"} idx_scan 0: ${list}${n > 5 ? ` (+${n - 5} more)` : ""}.`,
      win
        ? `Counter window ${fmtWindow(win.days)}${win.exact ? "" : " (inexact: pg_stat_database.stats_reset is unset)"}.`
        : "The counter window is unknown (pg_stat_database.stats_reset is unset and there is no pg_stat_statements age).",
      caveat,
      "idx_scan does not say how old an index is, so one created inside the window reads 0 too. DROP INDEX then CREATE INDEX, CREATE INDEX CONCURRENTLY with a rename, a single-table counter reset and crash recovery zero it; REINDEX, REINDEX CONCURRENTLY and VACUUM FULL do not (local lab, PostgreSQL 17.12). Scans on a read replica are counted on the replica.",
      "A per-tenant partial index is scanned only by a statement whose plan carries the predicate value as a constant (a literal, or a custom plan); under a generic plan the lab's statements scanned the global index and filtered after it.",
      shapeNames.length
        ? `${shapeNames.length} statement${shapeNames.length === 1 ? "" : "s"} naming ${[...tables].join(", ")} ${shapeNames.length === 1 ? "has" : "have"} a no-index shape (vector_query_no_index_shape): such statements left every HNSW index at idx_scan 0 in the lab.`
        : null,
    ]
      .filter(Boolean)
      .join(" "),
    ...meta("hnsw_partial_never_scanned"),
  };
}

// --- filtered_vector_query ----------------------------------------------------

/** What to do about a filter applied after an HNSW scan, gated on the version and the index kind. */
function iterativeAdvice(a: Analysis, rows: SqlRow[]): string | null {
  const on = rows.flatMap((r) => vectorIndexesOn(a, String(r.query ?? "")));
  const globalHnsw = on.filter((r) => r.method === "hnsw" && !isPartial(r));
  const ivf = on.filter((r) => r.method === "ivfflat");
  if (!globalHnsw.length && !ivf.length) return null;
  const ver = pgvectorVersion(a);
  const supported = pgvectorAtLeast(a, 0, 8);
  const parts: string[] = [];
  if (globalHnsw.length) {
    parts.push(
      "A filter is applied after the index scan, so these statements can return fewer rows than their LIMIT (pg_stat_statements normalises LIMIT: compare the rows per call with the LIMIT in the code).",
    );
    if (supported === true) {
      parts.push(
        `pgvector ${ver?.text} has iterative scans: SET hnsw.iterative_scan = relaxed_order (or strict_order to keep exact distance order) in the transaction that runs the query. Local lab, a filter keeping 4% of 100,000 rows: 1.5-1.75 of 10 rows and recall 0.13-0.17 without it, 10 rows and recall 0.89-1 with it at about twice the blocks; a filter keeping 0.85% read 4,449-5,019 blocks on the HNSW plan against 837 on the filter column's B-tree plan, so compare both before adopting.`,
      );
    } else if (supported === false) {
      parts.push(
        `Iterative scans arrived in pgvector 0.8.0 and ${ver?.text} is installed: upgrade the extension first.`,
      );
    } else {
      parts.push(
        "The pgvector version was not collected, so whether iterative scans exist (0.8.0 or later) is unknown.",
      );
    }
  }
  if (ivf.length)
    parts.push(
      "ivfflat.iterative_scan exists from pgvector 0.8.0 (documented, not measured in the lab).",
    );
  return parts.join(" ");
}

function filteredFinding(a: Analysis): Finding | null {
  // pg_stat_statements text for statements that carry a distance operator and a
  // WHERE and name a table with an hnsw/ivfflat index (without any index,
  // pgvector_unindexed covers it). `<->` and `<#>` are also pg_trgm and PostGIS
  // operators, so the operator alone does not make a vector search
  // (work-pg-analyser#72); the named-table gate is the one the shape finding uses.
  const rows = vectorCandidates(a, false).filter((r) => {
    const q = String(r.query ?? "");
    return /\bwhere\b/i.test(q) && vectorIndexesOn(a, q).length > 0;
  });
  if (!rows.length) return null;
  const n = rows.length;
  const advice = iterativeAdvice(a, rows);
  return {
    severity: "low",
    category: "Performance",
    title: `${n} filtered vector-search statement${n === 1 ? "" : "s"} in the top queries - verify the ANN index survives the filter`,
    anchor: "#outliers",
    evidence: [
      rows
        .slice(0, 3)
        .map(
          (r) =>
            `${r.mean_ms}ms mean${known(r.rows_per_call) ? `, ${r.rows_per_call} rows per call` : ""}: ${snippet(r)}`,
        )
        .join(" | "),
      advice,
    ]
      .filter(Boolean)
      .join(" "),
    ...meta("filtered_vector_query"),
  };
}

/** The pgvector findings, in the order they are pushed by deriveFindings. */
export function vectorShapeFindings(a: Analysis): Finding[] {
  return [filteredFinding(a), shapeFinding(a), partialFinding(a)].filter(
    (f): f is Finding => f !== null,
  );
}
