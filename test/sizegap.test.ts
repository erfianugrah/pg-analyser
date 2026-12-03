import { describe, expect, test } from "bun:test";
import type { Analysis, SqlRow } from "../src/schemas.ts";
import { dataVolumeFree, rewriteHeadroom, sizeGapFinding } from "../src/sizegap.ts";
import { QUERIES } from "../src/sql.ts";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

type Parts = {
  sizeGap?: SqlRow[];
  orphanFiles?: SqlRow[];
  dbSizeBytes?: number | null;
  extensions?: SqlRow[];
  restartLog?: unknown;
  biggestTables?: SqlRow[];
  pgSettings?: SqlRow[];
  disk?: unknown;
  trends?: unknown[];
};
const fx = (p: Parts): Analysis =>
  ({
    sql: {
      sizeGap: p.sizeGap ?? [],
      orphanFiles: p.orphanFiles ?? [],
      dbSizeBytes: p.dbSizeBytes ?? null,
      extensions: p.extensions ?? [],
      restartLog: p.restartLog ?? null,
      biggestTables: p.biggestTables ?? [],
      pgSettings: p.pgSettings ?? [],
    },
    disk: p.disk ?? null,
    trends: p.trends ?? [],
  }) as unknown as Analysis;

const gapRow = (db: number, gap: number, extra: SqlRow = {}): SqlRow => ({
  db_bytes: db,
  relation_bytes: db - gap,
  relations: 245,
  other_tablespace_relations: 0,
  ...extra,
});

// Shapes measured on a postgres:17-alpine scratch cluster (2026-12-03):
// a healthy database's whole gap was pg_internal.init (160,932) + PG_VERSION (3)
// + pg_filenode.map (524) = 161,459 bytes; two relation-file copies and two
// stray non-relation files then added their exact sizes to it.
const HEALTHY = gapRow(84_743_859, 161_459);
const noScan: SqlRow = {
  dir_files: 343,
  temp_files: 0,
  orphan_files: 0,
  orphan_filenodes: 0,
  orphan_bytes: 0,
  orphan_oldest: null,
  orphan_newest: null,
  orphan_top: null,
  other_files: 0,
  other_bytes: 0,
  other_top: null,
  rewrites_running: 0,
};
const orphanScan: SqlRow = {
  ...noScan,
  orphan_files: 2,
  orphan_filenodes: 2,
  orphan_bytes: 129_351_680,
  orphan_oldest: "2026-12-03 05:51:24+00",
  orphan_newest: "2026-12-03 05:51:24+00",
  orphan_top: "999999 64675840 bytes, 999998.1 64675840 bytes",
  other_files: 2,
  other_bytes: 4_500_000,
  other_top: "pgrn.0000100 3000000 bytes, pgrn.0000101 1500000 bytes",
};

describe("sizeGapFinding: thresholds", () => {
  test("the healthy gap (a few hundred KB of init files) is silent", () => {
    expect(sizeGapFinding(fx({ sizeGap: [HEALTHY] }))).toBeNull();
  });

  test("no plane, an empty plane or a negative gap is silent", () => {
    expect(sizeGapFinding(fx({}))).toBeNull();
    expect(sizeGapFinding(fx({ sizeGap: [gapRow(10 * GiB, -50 * MiB)] }))).toBeNull();
  });

  test("1 GiB floor: 600 MB is 40% of a small database but stays silent", () => {
    expect(sizeGapFinding(fx({ sizeGap: [gapRow(1.5 * GiB, 600 * MiB)] }))).toBeNull();
  });

  test("10% floor: 1.5 GiB of a 200 GiB database stays silent", () => {
    expect(sizeGapFinding(fx({ sizeGap: [gapRow(200 * GiB, 1.5 * GiB)] }))).toBeNull();
  });

  test("low at 3 GiB of 20 GiB (15%)", () => {
    const f = sizeGapFinding(fx({ sizeGap: [gapRow(20 * GiB, 3 * GiB)] }));
    expect(f?.heuristicId).toBe("db_size_unaccounted");
    expect(f?.severity).toBe("low");
    expect(f?.category).toBe("Capacity");
  });

  test("med at 10 GiB, however small the share", () => {
    const f = sizeGapFinding(fx({ sizeGap: [gapRow(100 * GiB, 12 * GiB)] }));
    expect(f?.severity).toBe("med");
  });

  test("med at 30% of the database once past the 1 GiB floor", () => {
    const f = sizeGapFinding(fx({ sizeGap: [gapRow(5 * GiB, 2 * GiB)] }));
    expect(f?.severity).toBe("med");
  });

  test("dbSizeBytes fills in when the plane row lacks db_bytes", () => {
    const row = { relation_bytes: 17 * GiB, relations: 10 };
    const f = sizeGapFinding(fx({ sizeGap: [row], dbSizeBytes: 20 * GiB }));
    expect(f?.severity).toBe("low");
  });
});

describe("sizeGapFinding: title is the signal, evidence names what applies", () => {
  const big = gapRow(20 * GiB, 3 * GiB);

  test("title states the bytes and the share, no cause", () => {
    const f = sizeGapFinding(fx({ sizeGap: [big] }));
    expect(f?.title).toBe(
      "3.0 GB of the database directory is not accounted for by any relation (15% of 20.0 GB)",
    );
    expect(f?.title).not.toMatch(/orphan|crash|leak|corrupt/i);
  });

  test("evidence shows the two numbers and what was summed", () => {
    const ev = sizeGapFinding(fx({ sizeGap: [big] }))?.evidence ?? "";
    expect(ev).toContain("pg_database_size is 20.0 GB");
    expect(ev).toContain("245 relations");
    expect(ev).toContain("shared catalogs excluded");
    expect(ev).toContain("pg_internal.init");
  });

  test("without the superuser scan it says orphan and non-relation files cannot be told apart", () => {
    const ev = sizeGapFinding(fx({ sizeGap: [big] }))?.evidence ?? "";
    expect(ev).toContain("needs pg_ls_dir");
    expect(ev).toContain("could not be told apart");
    // no scan: no claim about orphan counts
    expect(ev).not.toContain("match no relation");
  });

  test("pgroonga in the extension inventory is named, with its pgrn* files", () => {
    const f = sizeGapFinding(
      fx({
        sizeGap: [big],
        extensions: [{ name: "pgroonga", installed: "4.0.0" }, { name: "pgcrypto" }],
      }),
    );
    expect(f?.evidence).toContain("Extension pgroonga is installed");
    expect(f?.evidence).toContain("pgrn*");
  });

  test("no pgroonga: the extension is not mentioned", () => {
    const f = sizeGapFinding(fx({ sizeGap: [big], extensions: [{ name: "pgcrypto" }] }));
    expect(f?.evidence).not.toContain("pgroonga");
  });

  test("file scan with candidates: counts, bytes, share of the gap, largest, mtimes, in-progress caveat", () => {
    const f = sizeGapFinding(
      fx({ sizeGap: [big], orphanFiles: [{ ...orphanScan, rewrites_running: 1 }] }),
    );
    const ev = f?.evidence ?? "";
    expect(ev).toContain("2 files of 123 MB");
    expect(ev).toContain("match no relation (pg_filenode_relation is NULL)");
    expect(ev).toContain("4% of the gap");
    expect(ev).toContain("999999 64675840 bytes");
    expect(ev).toContain("last modified 2026-12-03 05:51:24+00");
    expect(ev).toContain("candidates, not proof");
    expect(ev).toContain("has not committed");
    expect(ev).toContain("1 such operation");
    expect(ev).toContain("pg_stat_progress_cluster");
    // the non-relation files are reported separately
    expect(ev).toContain("2 further files (4 MB)");
    expect(ev).toContain("pgrn.0000100 3000000 bytes");
  });

  test("file scan that finds nothing says so and does not blame files", () => {
    const f = sizeGapFinding(fx({ sizeGap: [big], orphanFiles: [noScan] }));
    const ev = f?.evidence ?? "";
    expect(ev).toContain("found no file with data that matches no relation");
    expect(ev).toContain("not explained by files in the default tablespace directory");
    expect(ev).not.toContain("candidates, not proof");
  });

  test("relations in other tablespaces are named as unscanned", () => {
    const row = gapRow(20 * GiB, 3 * GiB, { other_tablespace_relations: 7 });
    const ev = sizeGapFinding(fx({ sizeGap: [row], orphanFiles: [noScan] }))?.evidence ?? "";
    expect(ev).toContain("7 relations live in other tablespaces");
  });

  test("restart log with a crash-recovery start names it; the orphans' mtimes are the cross-check", () => {
    const restartLog = {
      total: 2,
      restarts: [
        {
          at: "2026-11-20 03:12:44",
          stopAt: null,
          stopMode: null,
          shutdownCheckpoint: "none",
          shutDownLogged: false,
          startup: "recovery",
          verdict: "crash",
        },
        {
          at: "2026-11-28 09:00:01",
          stopAt: "2026-11-28 08:59:58",
          stopMode: "fast",
          shutdownCheckpoint: "completed",
          shutDownLogged: true,
          startup: "clean",
          verdict: "clean",
        },
      ],
      coverage: { from: "2026-11-01 00:00:00", to: "2026-12-02 10:00:00" },
    };
    const ev = sizeGapFinding(fx({ sizeGap: [big], restartLog }))?.evidence ?? "";
    expect(ev).toContain("1 of 2 restarts in the scanned server log ran crash recovery");
    expect(ev).toContain("latest 2026-11-20 03:12:44");
    // no file scan: there are no files to compare the crash time with
    expect(ev).not.toContain("modification times");
    const withScan =
      sizeGapFinding(fx({ sizeGap: [big], restartLog, orphanFiles: [orphanScan] }))?.evidence ?? "";
    expect(withScan).toContain(
      "the modification times of the files above can be compared with that time",
    );
  });

  test("a crash line with no restart line after it is named, not counted as a recovery", () => {
    const restartLog = {
      total: 1,
      restarts: [
        {
          at: "2026-12-02 09:59:00",
          stopAt: null,
          stopMode: null,
          shutdownCheckpoint: "none",
          shutDownLogged: false,
          startup: null,
          verdict: "crash_start_unseen",
        },
      ],
      coverage: { from: "2026-11-01 00:00:00", to: "2026-12-02 10:00:00" },
    };
    const ev = sizeGapFinding(fx({ sizeGap: [big], restartLog }))?.evidence ?? "";
    expect(ev).toContain("No restart in the scanned server log");
    expect(ev).toContain("ran crash recovery.");
    expect(ev).toContain("1 child-process crash with no restart line after it");
    expect(ev).toContain("latest 2026-12-02 09:59:00");
  });

  test("restart log with only clean restarts: asserts none, scoped to the scanned span", () => {
    const restartLog = {
      total: 1,
      restarts: [
        {
          at: "2026-11-28 09:00:01",
          stopAt: "2026-11-28 08:59:58",
          stopMode: "fast",
          shutdownCheckpoint: "completed",
          shutDownLogged: true,
          startup: "clean",
          verdict: "clean",
        },
      ],
      coverage: { from: "2026-11-01 00:00:00", to: "2026-12-02 10:00:00" },
    };
    const ev = sizeGapFinding(fx({ sizeGap: [big], restartLog }))?.evidence ?? "";
    expect(ev).toContain(
      "No restart in the scanned server log (2026-11-01 00:00 to 2026-12-02 10:00 UTC) ran crash recovery",
    );
  });

  test("no restart history collected: neither seen nor ruled out", () => {
    const ev = sizeGapFinding(fx({ sizeGap: [big] }))?.evidence ?? "";
    expect(ev).toContain("restart history was not collected");
    expect(ev).toContain("neither seen nor ruled out");
  });

  test("the catalogued fix never tells the reader to delete files", () => {
    const f = sizeGapFinding(fx({ sizeGap: [big] }));
    expect(f?.remediation).toMatch(/do not delete/i);
    expect(f?.remediation).toMatch(/support|provider/i);
    expect(f?.remediation).toMatch(/dump|restore|upgrade/i);
  });
});

describe("dataVolumeFree", () => {
  test("Management API disk plane: available bytes", () => {
    const r = dataVolumeFree(
      fx({ disk: { usedBytes: 60 * GiB, availBytes: 40 * GiB, sizeGb: 100 } }),
    );
    expect(r?.bytes).toBe(40 * GiB);
    expect(r?.basis).toContain("disk metrics");
  });

  test("no disk plane: the latest size and used-% trend samples", () => {
    const at = Date.parse("2026-12-02T10:00:00Z") / 1000;
    const r = dataVolumeFree(
      fx({
        trends: [
          { title: "Disk size (bytes)", points: [{ t: at, v: 100 * GiB }] },
          { title: "Disk used (%)", points: [{ t: at, v: 75 }] },
        ],
      }),
    );
    expect(r?.bytes).toBeCloseTo(25 * GiB, -3);
    expect(r?.basis).toContain("2026-12-02 10:00 UTC");
  });

  test("nothing known: null, never a guess", () => {
    expect(dataVolumeFree(fx({}))).toBeNull();
    expect(
      dataVolumeFree(fx({ disk: { usedBytes: null, availBytes: null, sizeGb: 100 } })),
    ).toBeNull();
  });
});

describe("rewriteHeadroom", () => {
  const disk = (availGiB: number) => ({
    usedBytes: (100 - availGiB) * GiB,
    availBytes: availGiB * GiB,
    sizeGb: 100,
  });
  const row = (extra: SqlRow = {}): SqlRow => ({
    name: "public.events",
    total_relation_bytes: 30 * GiB,
    waste_bytes: 12 * GiB,
    ...extra,
  });

  test("free space under table + indexes: tight, with both numbers and the documented bound", () => {
    const h = rewriteHeadroom(fx({ disk: disk(20) }), row(), { kind: "estimate", serverMajor: 17 });
    expect(h?.tight).toBe(true);
    expect(h?.note).toContain("20.0 GB free on the data volume");
    expect(h?.note).toContain("30.0 GB");
    expect(h?.note).toContain("table and all of its indexes");
    // 30 - 12 = 18 GB is what a compacted copy needs; 20 free is above it
    expect(h?.note).toContain("may not fit");
    expect(h?.lead).toMatch(/free disk space first/i);
  });

  test("free space under even the compacted copy: says it will not fit", () => {
    const h = rewriteHeadroom(fx({ disk: disk(10) }), row(), { kind: "estimate", serverMajor: 17 });
    expect(h?.tight).toBe(true);
    expect(h?.note).toContain("would not fit even after compaction");
  });

  test("measured bloat uses reclaimable_bytes for the compacted size", () => {
    const h = rewriteHeadroom(
      fx({ disk: disk(10) }),
      row({ waste_bytes: undefined, reclaimable_bytes: 25 * GiB }),
      { kind: "measured", serverMajor: 17 },
    );
    // 30 - 25 = 5 GB compacted: 10 free is above it, below the 30 GB bound
    expect(h?.tight).toBe(true);
    expect(h?.note).toContain("may not fit");
  });

  test("enough free space: a note, no downgrade", () => {
    const h = rewriteHeadroom(fx({ disk: disk(80) }), row(), { kind: "estimate", serverMajor: 19 });
    expect(h?.tight).toBe(false);
    expect(h?.lead).toBeUndefined();
    expect(h?.note).toContain("80.0 GB free on the data volume");
    expect(h?.note).toContain("covers");
  });

  test("pg_repack documents about twice the table + indexes: noted below 2x, not a downgrade", () => {
    const h = rewriteHeadroom(fx({ disk: disk(45) }), row(), { kind: "estimate", serverMajor: 17 });
    expect(h?.tight).toBe(false);
    expect(h?.note).toContain("about twice");
    // PG 19 REPACK documents the 1x figure only
    const h19 = rewriteHeadroom(fx({ disk: disk(45) }), row(), {
      kind: "estimate",
      serverMajor: 19,
    });
    expect(h19?.note).not.toContain("about twice");
  });

  test("table + index bytes from biggestTables when the bloat row has none", () => {
    const h = rewriteHeadroom(
      fx({
        disk: disk(20),
        biggestTables: [{ table: "public.events", total_bytes: 30 * GiB }],
      }),
      row({ total_relation_bytes: undefined }),
      { kind: "estimate", serverMajor: 17 },
    );
    expect(h?.tight).toBe(true);
  });

  test("unknown free space or unknown table size: no note", () => {
    expect(rewriteHeadroom(fx({}), row(), { kind: "estimate", serverMajor: 17 })).toBeNull();
    expect(
      rewriteHeadroom(fx({ disk: disk(20) }), row({ total_relation_bytes: undefined }), {
        kind: "estimate",
        serverMajor: 17,
      }),
    ).toBeNull();
    expect(
      rewriteHeadroom(fx({ disk: disk(20) }), undefined, { kind: "estimate", serverMajor: 17 }),
    ).toBeNull();
  });
});

describe("SQL", () => {
  test("sizeGap sums every fork of relations with storage, without shared catalogs", () => {
    const q = QUERIES.sizeGap;
    expect(q).toContain("pg_database_size(current_database())");
    for (const fork of ["'main'", "'fsm'", "'vm'", "'init'"]) expect(q).toContain(fork);
    expect(q).toContain("relkind in ('r', 'i', 'S', 't', 'm')");
    expect(q).toContain("not c.relisshared");
  });

  test("orphanFiles lists base/<db oid> and maps filenodes, skipping empty, temp and known files", () => {
    const q = QUERIES.orphanFiles;
    expect(q).toContain("pg_ls_dir");
    expect(q).toContain("pg_filenode_relation(0,");
    expect(q).toContain("pg_stat_file");
    expect(q).toContain("size, 0) > 0");
    expect(q).toContain("PG_VERSION");
    expect(q).toContain("pg_filenode.map");
    expect(q).toContain("pg_internal");
  });

  test("bloat and bloatExact carry the bytes a rewrite's copy can need", () => {
    for (const q of [QUERIES.bloat, QUERIES.bloatExact]) {
      expect(q).toContain("pg_total_relation_size");
      expect(q).toContain("as total_relation_bytes");
    }
  });

  test("rolePrivileges probes pg_ls_dir and pg_stat_file", () => {
    expect(QUERIES.rolePrivileges).toContain("pg_ls_dir");
    expect(QUERIES.rolePrivileges).toContain("pg_stat_file");
  });
});
