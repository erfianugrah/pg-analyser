import { describe, expect, test } from "bun:test";
import type { Analysis, SqlRow } from "../src/schemas.ts";
import { noIndexShapes, vectorShapeFindings } from "../src/vectorshapes.ts";

const shapes = (q: string) => noIndexShapes(q).map((h) => h.shape);

// Statement texts are what pg_stat_statements stores: constants (a literal 1, an
// OFFSET 0, a LIMIT) become $n, whitespace is collapsed by the plane. The
// positive shapes are the lab's S2, S5 and S7 (a MATERIALIZED CTE with the
// distance in its select list, an OFFSET subquery, ORDER BY 1 - distance DESC),
// as pg_stat_statements 17 stored them in a local run.
describe("noIndexShapes: shapes that compute the distance for every row", () => {
  test("S2: MATERIALIZED CTE with the distance in the select list, ORDER BY outside", () => {
    const q =
      "with x as materialized (select id, embedding <=> $1 as d from items) select id from x order by d limit $2";
    expect(noIndexShapes(q)).toEqual([{ shape: "materialized_cte", detail: "x" }]);
  });

  test("the keyword and CTE name are matched case-insensitively, quoted names kept", () => {
    const q =
      'WITH "Near" AS MATERIALIZED (SELECT id, embedding <-> $1 AS dist FROM items WHERE tenant = $2) SELECT id FROM "Near" ORDER BY dist LIMIT $3';
    expect(noIndexShapes(q)).toEqual([{ shape: "materialized_cte", detail: '"near"' }]);
  });

  test("S5: subquery with the distance in its select list ending in OFFSET", () => {
    const q =
      "select id from (select id, embedding <=> $1 as d from items offset $2) s order by d limit $3";
    expect(noIndexShapes(q)).toEqual([{ shape: "offset_subquery", detail: "" }]);
    // the stored text cannot tell OFFSET 0 from OFFSET 5: both keep the subquery
    // from being flattened, and both lost the index in a local EXPLAIN
    expect(
      shapes(
        "select id from (select id, embedding <=> $1 as d from items offset 5) s order by d limit 10",
      ),
    ).toEqual(["offset_subquery"]);
  });

  test("S7: ORDER BY a constant minus the distance", () => {
    const q = "select id from items order by $1 - (embedding <=> $2) desc limit $3";
    expect(noIndexShapes(q)).toEqual([{ shape: "order_by_expression", detail: "" }]);
    expect(shapes("select id from items order by 1 - (embedding <=> $1) desc limit 10")).toEqual([
      "order_by_expression",
    ]);
    expect(shapes("select id from items order by (1 - (embedding <=> $1)) desc limit 10")).toEqual([
      "order_by_expression",
    ]);
  });

  test("ORDER BY an output alias that is a constant minus the distance", () => {
    const q =
      "select id, $1 - (embedding <=> $2) as similarity from items where tenant = $3 order by similarity desc limit $4";
    expect(noIndexShapes(q)).toEqual([{ shape: "order_by_expression", detail: "similarity" }]);
  });

  test("the other pgvector operators are matched too", () => {
    expect(shapes("select id from items order by $1 - (embedding <#> $2) desc limit $3")).toEqual([
      "order_by_expression",
    ]);
    expect(
      shapes(
        "with x as materialized (select id, embedding <-> $1 as d from items) select id from x order by d limit $2",
      ),
    ).toEqual(["materialized_cte"]);
  });

  test("a vector literal left in the text does not hide or fake a shape", () => {
    const q =
      "with x as materialized (select id, embedding <=> '[0.5,0.1,0.9]'::vector as d from items) select id from x order by d limit $1";
    expect(shapes(q)).toEqual(["materialized_cte"]);
  });
});

describe("noIndexShapes: shapes that keep the index", () => {
  test("S1: the bare distance ordered ascending with LIMIT", () => {
    expect(shapes("select id from items order by embedding <=> $1 limit $2")).toEqual([]);
    expect(
      shapes("select id from items where tenant = $1 order by embedding <=> $2 limit $3 offset $4"),
    ).toEqual([]);
  });

  test("S3 and the keyword-less CTE: inlined, the index is used", () => {
    expect(
      shapes(
        "with x as not materialized (select id, embedding <=> $1 as d from items) select id from x order by d limit $2",
      ),
    ).toEqual([]);
    expect(
      shapes(
        "with x as (select id, embedding <=> $1 as d from items) select id from x order by d limit $2",
      ),
    ).toEqual([]);
  });

  test("S4: a plain subquery with the distance column and no fence", () => {
    expect(
      shapes("select id from (select id, embedding <=> $1 as d from items) s order by d limit $2"),
    ).toEqual([]);
  });

  test("S6: MATERIALIZED CTE with ORDER BY and LIMIT inside keeps the index", () => {
    expect(
      shapes(
        "with x as materialized (select id from items order by embedding <=> $1 limit $2) select id from x",
      ),
    ).toEqual([]);
  });

  test("the pgvector README form: ORDER BY the distance alias and LIMIT inside the CTE", () => {
    expect(
      shapes(
        "with r as materialized (select id, embedding <-> $1 as distance from items order by distance limit $2) select * from r order by distance + $3",
      ),
    ).toEqual([]);
    expect(
      shapes(
        "with n as materialized (select id, embedding <-> $1 as distance from items order by distance limit $2) select * from n where distance < $3 order by distance",
      ),
    ).toEqual([]);
  });

  test("a distance alias ordered ascending in the same query block", () => {
    expect(shapes("select id, embedding <=> $1 as d from items order by d limit $2")).toEqual([]);
  });

  test("a similarity column in the select list with the bare distance in ORDER BY", () => {
    expect(
      shapes(
        "select id, $1 - (embedding <=> $2) as similarity from items order by embedding <=> $2 limit $3",
      ),
    ).toEqual([]);
  });

  test("a distance threshold in WHERE with the bare distance in ORDER BY (S8)", () => {
    expect(
      shapes("select id from items where embedding <=> $1 < $2 order by embedding <=> $1 limit $3"),
    ).toEqual([]);
    expect(
      shapes(
        "select id, embedding <=> $1::vector as d from items where $2 - (embedding <=> $3::vector) > $4 order by embedding <=> '[0.5,0.1,0.9]'::vector limit $5",
      ),
    ).toEqual([]);
  });

  test("no distance operator, or a cut-off text that cannot be judged", () => {
    expect(
      shapes("with x as materialized (select id from items) select id from x order by id limit $1"),
    ).toEqual([]);
    // truncated inside the CTE: an ORDER BY ... LIMIT may follow, so it is not judged
    expect(
      shapes("with x as materialized (select id, embedding <=> $1 as d from items where tenant = "),
    ).toEqual([]);
    expect(
      shapes("with x as materialized (select id, embedding <=> $1 as d from items order by d li"),
    ).toEqual([]);
  });

  test("a comparison inside a string literal or a comment is not an operator", () => {
    expect(
      shapes("select id from items /* order by 1 - (a <=> b) */ order by id limit $1"),
    ).toEqual([]);
    expect(shapes("select '<=>' as op, id from items order by $1 - id desc")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

const MB = 1024 * 1024;

type Sql = Record<string, SqlRow[] | string | null>;
function analysis(sql: Sql): Analysis {
  return {
    meta: { collectedAt: "2026-12-04T00:00:00Z" },
    sql: {
      vectorIndexes: [],
      vectorStatements: [],
      topStatements: [],
      topByCalls: [],
      queryIoStats: [],
      extensions: [],
      tableStatsResetAge: null,
      statsResetAge: null,
      ...sql,
    },
  } as unknown as Analysis;
}

const hnsw = (over: Partial<SqlRow> = {}): SqlRow => ({
  schema: "public",
  table: "items",
  column: "embedding",
  method: "hnsw",
  index: "items_hnsw",
  index_bytes: 200 * MB,
  index_size: "195 MB",
  table_bytes: 160 * MB,
  idx_scan: 50,
  definition: "CREATE INDEX items_hnsw ON public.items USING hnsw (embedding vector_cosine_ops)",
  ...over,
});

const S2 =
  "with x as materialized (select id, embedding <=> $1 as d from items) select id from x order by d limit $2";

const stmt = (over: Partial<SqlRow> = {}): SqlRow => ({
  queryid: "1",
  calls: 500,
  total_ms: 12000,
  mean_ms: 24,
  rows_per_call: 10,
  blks_per_call: 20000,
  query: S2,
  ...over,
});

const byId = (a: Analysis, id: string) => vectorShapeFindings(a).find((f) => f.heuristicId === id);

describe("vector_query_no_index_shape", () => {
  test("a no-index shape on a table with a vector index is a finding titled as the signal", () => {
    const a = analysis({ vectorIndexes: [hnsw()], vectorStatements: [stmt()] });
    const f = byId(a, "vector_query_no_index_shape");
    expect(f?.title).toContain("cannot use");
    expect(f?.title).toContain("ANN index");
    expect(f?.title).not.toMatch(/slow|times/);
    expect(f?.evidence).toContain("materialized CTE x");
    expect(f?.evidence).toContain("public.items");
    expect(f?.evidence).toContain("500 calls");
  });

  test("med when the blocks read per call are about the table's blocks (a full read)", () => {
    // 160 MB table = 20,480 blocks of 8 kB; 20,000 per call
    const a = analysis({ vectorIndexes: [hnsw()], vectorStatements: [stmt()] });
    const f = byId(a, "vector_query_no_index_shape");
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("20000 blocks per call");
    expect(f?.evidence).toContain("20480 blocks");
  });

  test("low when the blocks per call are far below the table (the filter or another index narrows it)", () => {
    const a = analysis({
      vectorIndexes: [hnsw()],
      vectorStatements: [stmt({ blks_per_call: 800 })],
    });
    const f = byId(a, "vector_query_no_index_shape");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("not a full read");
  });

  test("low for a one-off statement, and when block counts are missing", () => {
    expect(
      byId(
        analysis({ vectorIndexes: [hnsw()], vectorStatements: [stmt({ calls: 2 })] }),
        "vector_query_no_index_shape",
      )?.severity,
    ).toBe("low");
    const none = stmt();
    none.blks_per_call = undefined;
    const f = byId(
      analysis({ vectorIndexes: [hnsw()], vectorStatements: [none] }),
      "vector_query_no_index_shape",
    );
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("block counts");
  });

  test("a short pg_stat_statements window caps the grade at low and carries the caveat", () => {
    const a = analysis({
      vectorIndexes: [hnsw()],
      vectorStatements: [stmt()],
      statsResetAge: "2 days",
    });
    const f = byId(a, "vector_query_no_index_shape");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("Low confidence");
  });

  test("no finding without a vector index on a table the statement names", () => {
    expect(
      byId(analysis({ vectorStatements: [stmt()] }), "vector_query_no_index_shape"),
    ).toBeUndefined();
    const other = hnsw({ table: "docs", index: "docs_hnsw" });
    expect(
      byId(
        analysis({ vectorIndexes: [other], vectorStatements: [stmt()] }),
        "vector_query_no_index_shape",
      ),
    ).toBeUndefined();
  });

  test("a table under the size floor is skipped; an unknown size is kept and says so", () => {
    const small = hnsw({ table_bytes: 2 * MB });
    expect(
      byId(
        analysis({ vectorIndexes: [small], vectorStatements: [stmt()] }),
        "vector_query_no_index_shape",
      ),
    ).toBeUndefined();
    const unknown = hnsw();
    unknown.table_bytes = undefined;
    const f = byId(
      analysis({ vectorIndexes: [unknown], vectorStatements: [stmt()] }),
      "vector_query_no_index_shape",
    );
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("table size");
  });

  test("a shape-free statement is not a finding, and the schema-qualified name matches", () => {
    const ok = stmt({ query: "select id from items order by embedding <=> $1 limit $2" });
    expect(
      byId(
        analysis({ vectorIndexes: [hnsw()], vectorStatements: [ok] }),
        "vector_query_no_index_shape",
      ),
    ).toBeUndefined();
    const q = stmt({
      query: 'select id from "public"."items" order by $1 - (embedding <=> $2) desc limit $3',
    });
    expect(
      byId(
        analysis({ vectorIndexes: [hnsw()], vectorStatements: [q] }),
        "vector_query_no_index_shape",
      ),
    ).toBeDefined();
  });

  test("older planes are the fallback text source and one queryid counts once", () => {
    const top = { queryid: "9", calls: 30, mean_ms: 20, total_ms: 600, query: S2 };
    const a = analysis({
      vectorIndexes: [hnsw()],
      topStatements: [top],
      queryIoStats: [{ ...top }],
    });
    const f = byId(a, "vector_query_no_index_shape");
    expect(f?.title).toContain("1 vector-search statement ");
    // no blks_per_call on those planes: low, block counts said missing
    expect(f?.severity).toBe("low");
  });

  test("the title counts statements and the evidence names the worst three", () => {
    const rows = [1, 2, 3, 4].map((i) => stmt({ queryid: String(i), total_ms: i * 1000 }));
    const f = byId(
      analysis({ vectorIndexes: [hnsw()], vectorStatements: rows }),
      "vector_query_no_index_shape",
    );
    expect(f?.title).toContain("4 vector-search statements");
    expect(f?.evidence?.match(/materialized CTE x/g)?.length).toBe(3);
  });
});

describe("hnsw_partial_never_scanned", () => {
  const partial = (n: number, over: Partial<SqlRow> = {}): SqlRow =>
    hnsw({
      index: `items_hnsw_t${n}`,
      index_bytes: 2 * MB,
      index_size: "2 MB",
      idx_scan: 0,
      definition: `CREATE INDEX items_hnsw_t${n} ON public.items USING hnsw (embedding vector_cosine_ops) WHERE (tenant = ${n})`,
      ...over,
    });

  test("partial HNSW indexes with idx_scan 0 are listed with their predicate and bytes", () => {
    const a = analysis({
      vectorIndexes: [hnsw(), partial(1), partial(2), partial(3, { idx_scan: 7 })],
      tableStatsResetAge: "30 days",
    });
    const f = byId(a, "hnsw_partial_never_scanned");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("2 partial HNSW indexes never scanned");
    expect(f?.title).toContain("4.0 MB");
    expect(f?.evidence).toContain("items_hnsw_t1");
    expect(f?.evidence).toContain("tenant = 1");
    expect(f?.evidence).toContain("2 of 3 partial HNSW indexes");
    // what the counter cannot say, and what the lab measured about generic plans
    expect(f?.evidence).toContain("REINDEX");
    expect(f?.evidence).toContain("generic plan");
  });

  test("scanned, non-partial and non-HNSW indexes are not listed", () => {
    const a = analysis({
      vectorIndexes: [
        hnsw({ idx_scan: 0 }),
        partial(1, { idx_scan: 4 }),
        partial(2, {
          method: "ivfflat",
          definition:
            "CREATE INDEX i ON public.items USING ivfflat (embedding vector_l2_ops) WITH (lists='100') WHERE (tenant = 2)",
        }),
      ],
    });
    expect(byId(a, "hnsw_partial_never_scanned")).toBeUndefined();
  });

  test("a partial index with WITH options still counts as partial", () => {
    const a = analysis({
      vectorIndexes: [
        partial(5, {
          definition:
            "CREATE INDEX items_hnsw_t5 ON public.items USING hnsw (embedding vector_cosine_ops) WITH (m='16', ef_construction='64') WHERE (tenant = 5)",
        }),
      ],
    });
    expect(byId(a, "hnsw_partial_never_scanned")?.evidence).toContain("tenant = 5");
  });

  test("med only for >= 1 GiB with a known window of at least the minimum", () => {
    const big = (n: number) => partial(n, { index_bytes: 600 * MB, index_size: "600 MB" });
    const long = analysis({ vectorIndexes: [big(1), big(2)], tableStatsResetAge: "30 days" });
    expect(byId(long, "hnsw_partial_never_scanned")?.severity).toBe("med");
    const short = analysis({ vectorIndexes: [big(1), big(2)], tableStatsResetAge: "2 days" });
    const s = byId(short, "hnsw_partial_never_scanned");
    expect(s?.severity).toBe("low");
    expect(s?.evidence).toContain("Low confidence");
    const unknown = analysis({ vectorIndexes: [big(1), big(2)] });
    const u = byId(unknown, "hnsw_partial_never_scanned");
    expect(u?.severity).toBe("low");
    expect(u?.evidence).toContain("window is unknown");
  });

  test("names the no-index-shape statements on the same table", () => {
    const a = analysis({
      vectorIndexes: [partial(1)],
      vectorStatements: [stmt()],
      tableStatsResetAge: "30 days",
    });
    expect(byId(a, "hnsw_partial_never_scanned")?.evidence).toContain(
      "vector_query_no_index_shape",
    );
  });
});

describe("filtered_vector_query: iterative scans", () => {
  const filtered = stmt({
    query: "select id from items where tenant = $1 order by embedding <=> $2 limit $3",
    mean_ms: 8,
    rows_per_call: 1.6,
    blks_per_call: 800,
  });
  const ext = (installed: string): SqlRow => ({
    name: "vector",
    installed,
    latest: "0.8.7",
    outdated: false,
  });

  test("with pgvector >= 0.8.0 and a global HNSW index the evidence names the setting and the lab numbers", () => {
    const a = analysis({
      vectorIndexes: [hnsw()],
      vectorStatements: [filtered],
      extensions: [ext("0.8.2")],
    });
    const f = byId(a, "filtered_vector_query");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("SET hnsw.iterative_scan = relaxed_order");
    expect(f?.evidence).toContain("strict_order");
    expect(f?.evidence).toContain("0.8.2");
    expect(f?.evidence).toContain("1.6 rows per call");
    expect(f?.evidence).toContain("recall 0.13-0.17");
  });

  test("before 0.8.0 the setting does not exist and the evidence says to upgrade first", () => {
    const a = analysis({
      vectorIndexes: [hnsw()],
      vectorStatements: [filtered],
      extensions: [ext("0.7.4")],
    });
    const f = byId(a, "filtered_vector_query");
    expect(f?.evidence).not.toContain("SET hnsw.iterative_scan");
    expect(f?.evidence).toContain("0.8.0");
    expect(f?.evidence).toContain("0.7.4");
  });

  test("an uncollected pgvector version is said, not guessed", () => {
    const a = analysis({ vectorIndexes: [hnsw()], vectorStatements: [filtered] });
    const f = byId(a, "filtered_vector_query");
    expect(f?.evidence).toContain("version was not collected");
  });

  test("no iterative-scan advice when the named table has only a partial or IVFFlat index", () => {
    const partialOnly = hnsw({
      definition:
        "CREATE INDEX items_hnsw_t1 ON public.items USING hnsw (embedding vector_cosine_ops) WHERE (tenant = 1)",
    });
    const f = byId(
      analysis({
        vectorIndexes: [partialOnly],
        vectorStatements: [filtered],
        extensions: [ext("0.8.2")],
      }),
      "filtered_vector_query",
    );
    expect(f?.evidence).not.toContain("hnsw.iterative_scan");
    const ivf = hnsw({
      method: "ivfflat",
      definition: "CREATE INDEX i ON public.items USING ivfflat (embedding vector_l2_ops)",
    });
    const g = byId(
      analysis({ vectorIndexes: [ivf], vectorStatements: [filtered], extensions: [ext("0.8.2")] }),
      "filtered_vector_query",
    );
    expect(g?.evidence).not.toContain("SET hnsw.iterative_scan");
    expect(g?.evidence).toContain("ivfflat.iterative_scan");
  });

  test("the existing sources still raise it: top statements text with a filter and ANN indexes present", () => {
    const a = analysis({
      vectorIndexes: [hnsw({ table: "messages", index: "m_hnsw", definition: "..." })],
      topStatements: [
        {
          queryid: "1",
          query: "SELECT id FROM messages WHERE source = $1 ORDER BY embedding <=> $2 LIMIT 10",
          mean_ms: 8400,
          calls: 100,
        },
      ],
    });
    const f = byId(a, "filtered_vector_query");
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("embedding <=>");
  });

  test("no ANN indexes: suppressed", () => {
    expect(
      byId(analysis({ vectorStatements: [filtered] }), "filtered_vector_query"),
    ).toBeUndefined();
  });
});
