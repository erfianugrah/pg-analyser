import { describe, expect, test } from "bun:test";
import {
  configFileErrorFinding,
  configStateFindings,
  parseGucValue,
  pendingRestartFinding,
  sizedDefaultsFinding,
} from "../src/configstate.ts";
import type { Analysis, SqlRow } from "../src/schemas.ts";

const mk = (configState: SqlRow[], fileSettings: SqlRow[] = []) =>
  ({ sql: { configState, fileSettings } }) as unknown as Analysis;

const gs = (
  name: string,
  setting: string,
  unit: string | null,
  source: string,
  boot_val: string,
  pending_restart: boolean,
  context: string,
): SqlRow => ({ name, setting, unit, source, boot_val, pending_restart, context });

// Shapes reproduced on a throwaway postgres:17 container: a sized include file
// was loaded at start (shared_buffers 4GB, max_connections 240, ...), then
// emptied and the server reloaded (no restart). Sighup/user-context parameters
// fell back to boot_val with source 'default'; postmaster-context ones kept
// their running values with pending_restart true. max_wal_size shows the stock
// line the base file still carries (source 'configuration file', value = boot).
const lostAfterReload: SqlRow[] = [
  gs("checkpoint_completion_target", "0.9", null, "default", "0.9", false, "sighup"),
  gs("effective_cache_size", "524288", "8kB", "default", "524288", false, "user"),
  gs("maintenance_work_mem", "65536", "kB", "default", "65536", false, "user"),
  gs("max_connections", "240", null, "configuration file", "100", true, "postmaster"),
  gs("max_parallel_maintenance_workers", "2", null, "default", "2", false, "user"),
  gs("max_parallel_workers", "8", null, "default", "8", false, "user"),
  gs("max_parallel_workers_per_gather", "2", null, "default", "2", false, "user"),
  gs("max_wal_size", "1024", "MB", "configuration file", "1024", false, "sighup"),
  gs("max_worker_processes", "12", null, "configuration file", "8", true, "postmaster"),
  gs("random_page_cost", "4", null, "default", "4", false, "user"),
  gs("shared_buffers", "524288", "8kB", "configuration file", "16384", true, "postmaster"),
  gs("work_mem", "4096", "kB", "default", "4096", false, "user"),
];
const lostFiles: SqlRow[] = [
  {
    seqno: 2,
    file: "postgresql.conf",
    line: 65,
    name: "max_connections",
    setting: "100",
    applied: false,
    error: "setting could not be applied",
  },
  {
    seqno: 3,
    file: "postgresql.conf",
    line: 129,
    name: "shared_buffers",
    setting: "128MB",
    applied: false,
    error: "setting could not be applied",
  },
  {
    seqno: 20,
    file: null,
    line: null,
    name: null,
    setting: null,
    applied: false,
    error: 'parameter "max_worker_processes" cannot be changed without restarting the server',
  },
];

// The same instance healthy: sized values loaded from the include file.
const sized: SqlRow[] = [
  gs("checkpoint_completion_target", "0.95", null, "configuration file", "0.9", false, "sighup"),
  gs("effective_cache_size", "1572864", "8kB", "configuration file", "524288", false, "user"),
  gs("maintenance_work_mem", "1048576", "kB", "configuration file", "65536", false, "user"),
  gs("max_connections", "240", null, "configuration file", "100", false, "postmaster"),
  gs("max_parallel_workers", "16", null, "configuration file", "8", false, "user"),
  gs("max_wal_size", "4096", "MB", "configuration file", "1024", false, "sighup"),
  gs("random_page_cost", "1.1", null, "configuration file", "4", false, "user"),
  gs("shared_buffers", "524288", "8kB", "configuration file", "16384", false, "postmaster"),
  gs("work_mem", "16384", "kB", "configuration file", "4096", false, "user"),
];

describe("parseGucValue", () => {
  test("unit suffixes, and a bare number in the parameter's own unit", () => {
    expect(parseGucValue("512MB", "8kB")).toBe(512 * 1024 * 1024);
    expect(parseGucValue("4GB", "8kB")).toBe(4 * 1024 ** 3);
    expect(parseGucValue("32768", "8kB")).toBe(32768 * 8192);
    expect(parseGucValue("4096", "MB")).toBe(4096 * 1024 * 1024);
    expect(parseGucValue("65536", "kB")).toBe(65536 * 1024);
  });
  test("plain integers and floats; quotes are stripped", () => {
    expect(parseGucValue("240", null)).toBe(240);
    expect(parseGucValue("'0.95'", null)).toBe(0.95);
  });
  test("what cannot be compared is null", () => {
    expect(parseGucValue("lots", "kB")).toBeNull();
    expect(parseGucValue("-1", "8kB")).toBeNull(); // wal_buffers auto
    expect(parseGucValue("10s", null)).toBeNull(); // suffix on a unitless parameter
    expect(parseGucValue(null, "kB")).toBeNull();
  });
});

describe("pendingRestartFinding", () => {
  test("a file emptied after a reload: the next restart lowers shared_buffers and max_connections (MED)", () => {
    const f = pendingRestartFinding(mk(lostAfterReload, lostFiles));
    expect(f?.heuristicId).toBe("config_pending_restart");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("shared_buffers");
    expect(f?.title).toContain("max_connections");
    expect(f?.title).toContain("max_worker_processes");
    expect(f?.title).toContain("lowers shared_buffers (4GB -> 128MB)");
    const ev = f?.evidence ?? "";
    expect(ev).toContain(
      "shared_buffers: running 4GB, the files hold 128MB (postgresql.conf line 129), lower",
    );
    expect(ev).toContain(
      "max_connections: running 240, the files hold 100 (postgresql.conf line 65), lower",
    );
    // removed from every file: the next start uses boot_val
    expect(ev).toContain(
      "max_worker_processes: running 12, no longer set in any file, so the next start uses the stock value 8, lower",
    );
    expect(ev).toContain("does not say who changed the files");
  });

  test("a raised value is LOW: ALTER SYSTEM shared_buffers 512MB over a 256MB run", () => {
    const f = pendingRestartFinding(
      mk(
        [gs("shared_buffers", "32768", "8kB", "configuration file", "16384", true, "postmaster")],
        [
          {
            seqno: 1,
            file: "postgresql.conf",
            line: 129,
            name: "shared_buffers",
            setting: "128MB",
            applied: false,
            error: null,
          },
          {
            seqno: 2,
            file: "sized.conf",
            line: 1,
            name: "shared_buffers",
            setting: "256MB",
            applied: false,
            error: null,
          },
          {
            seqno: 3,
            file: "postgresql.auto.conf",
            line: 3,
            name: "shared_buffers",
            setting: "512MB",
            applied: false,
            error: "setting could not be applied",
          },
        ],
      ),
    );
    expect(f?.severity).toBe("low");
    expect(f?.title).not.toContain("lowers");
    expect(f?.evidence).toContain(
      "shared_buffers: running 256MB, the files hold 512MB (postgresql.auto.conf line 3), higher",
    );
  });

  test("a lowered non-memory parameter stays LOW", () => {
    const f = pendingRestartFinding(
      mk(
        [gs("max_wal_senders", "10", null, "configuration file", "10", true, "postmaster")],
        [
          {
            seqno: 1,
            file: "postgresql.conf",
            line: 9,
            name: "max_wal_senders",
            setting: "5",
            applied: false,
            error: "setting could not be applied",
          },
        ],
      ),
    );
    expect(f?.severity).toBe("low");
    expect(f?.evidence).toContain("max_wal_senders: running 10, the files hold 5");
  });

  test("without pg_file_settings the direction is unknown and the card says what is needed (LOW)", () => {
    const f = pendingRestartFinding(mk(lostAfterReload, []));
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("shared_buffers");
    expect(f?.title).not.toContain("lowers");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("shared_buffers: running 4GB, the files' value is not readable here");
    expect(ev).toContain("pg_file_settings");
    expect(ev).toContain("superuser");
  });

  test("nothing pending, or the plane absent -> no finding", () => {
    expect(pendingRestartFinding(mk(sized, []))).toBeNull();
    expect(pendingRestartFinding({ sql: {} } as unknown as Analysis)).toBeNull();
    expect(pendingRestartFinding(mk([], []))).toBeNull();
  });
});

describe("configFileErrorFinding", () => {
  const syntax: SqlRow = {
    seqno: 26,
    file: "sized.conf",
    line: 13,
    name: null,
    setting: null,
    applied: false,
    error: "syntax error",
  };
  const badValue: SqlRow = {
    seqno: 4,
    file: "sized.conf",
    line: 4,
    name: "work_mem",
    setting: "lots",
    applied: false,
    error: "setting could not be applied",
  };

  test("a syntax error: nothing applied on reload, restart would fail (MED)", () => {
    const f = configFileErrorFinding(mk(sized, [syntax]));
    expect(f?.heuristicId).toBe("config_file_errors");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("sized.conf line 13");
    expect(f?.title).toContain("syntax error");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("no change from any configuration file is applied");
    expect(ev).toContain("previous values stay in place");
    expect(ev).toContain("refuse to start");
  });

  test("an include file that cannot be opened is file-level (MED), path reduced to its name", () => {
    const f = configFileErrorFinding(
      mk(sized, [
        {
          seqno: 28,
          file: "postgresql.conf",
          line: 849,
          name: null,
          setting: null,
          applied: false,
          error: 'could not open file "sized.conf"',
        },
      ]),
    );
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain('postgresql.conf line 849: could not open file "sized.conf"');
  });

  test("one invalid value: the other changes were applied (LOW), name=setting shown", () => {
    const f = configFileErrorFinding(mk(sized, [badValue]));
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("work_mem");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("sized.conf line 4: work_mem = lots - setting could not be applied");
    expect(ev).toContain("keeps its previous value");
    expect(ev).toContain("other changes were applied");
  });

  test("a file-level error outranks a value error", () => {
    expect(configFileErrorFinding(mk(sized, [badValue, syntax]))?.severity).toBe("med");
  });

  test("pending-restart artifacts are not file errors", () => {
    // the two row shapes pg_file_settings gives a parameter that only needs a restart
    expect(configFileErrorFinding(mk(lostAfterReload, lostFiles))).toBeNull();
  });

  test("a value error on a postmaster parameter that is NOT pending is still reported", () => {
    const f = configFileErrorFinding(
      mk(sized, [{ ...badValue, name: "max_connections", setting: "many" }]),
    );
    expect(f?.severity).toBe("low");
  });

  test("no rows -> null; many rows are capped", () => {
    expect(configFileErrorFinding(mk(sized, []))).toBeNull();
    const many = Array.from({ length: 9 }, (_, i) => ({ ...badValue, seqno: i, line: i + 1 }));
    const ev = configFileErrorFinding(mk(sized, many))?.evidence ?? "";
    expect(ev).toContain("4 more");
  });
});

describe("sizedDefaultsFinding", () => {
  test("the emptied-file shape on a ~16GB instance: 9 parameters at stock together (MED)", () => {
    const f = sizedDefaultsFinding(mk(lostAfterReload, lostFiles));
    expect(f?.heuristicId).toBe("config_sized_params_default");
    expect(f?.severity).toBe("med");
    // 9 of the 10 candidates: max_worker_processes is running at its sized value (pending)
    expect(f?.title).toBe("9 instance-sized parameters are at stock defaults");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("~16.0 GB");
    expect(ev).toContain("work_mem 4MB (stock 4MB, source default)");
    expect(ev).toContain("effective_cache_size 4GB (stock 4GB, source default)");
    // a stock value written in a file still counts: max_wal_size = boot_val
    expect(ev).toContain("max_wal_size 1GB (stock 1GB, source configuration file)");
    expect(ev).toContain("random_page_cost 4 (stock 4, source default)");
    expect(ev.split("Two states fit")[0]).not.toContain("max_worker_processes");
    // postmaster parameters keep their running values after such a reload
    expect(ev).toContain("shared_buffers and max_connections have a pending restart");
    expect(ev).toContain("cannot tell");
  });

  test("a healthy sized instance -> null", () => {
    expect(sizedDefaultsFinding(mk(sized))).toBeNull();
  });

  test("fewer than 3 at stock -> null", () => {
    const two = sized.map((r) =>
      r.name === "work_mem" || r.name === "random_page_cost"
        ? { ...r, setting: r.boot_val, source: "default" }
        : r,
    );
    expect(sizedDefaultsFinding(mk(two))).toBeNull();
    // the third one tips it
    const three = two.map((r) =>
      r.name === "maintenance_work_mem" ? { ...r, setting: r.boot_val, source: "default" } : r,
    );
    expect(sizedDefaultsFinding(mk(three))?.title).toBe(
      "3 instance-sized parameters are at stock defaults",
    );
  });

  test("the RAM gate: a small shared_buffers (estimated RAM under 8GB) -> null", () => {
    const small = lostAfterReload.map(
      (r) => (r.name === "shared_buffers" ? { ...r, setting: "131072" } : r), // 1GB -> ~4GB RAM
    );
    expect(sizedDefaultsFinding(mk(small))).toBeNull();
    // exactly 2GB -> 8GB estimated: in
    const edge = lostAfterReload.map((r) =>
      r.name === "shared_buffers" ? { ...r, setting: "262144" } : r,
    );
    expect(sizedDefaultsFinding(mk(edge))).not.toBeNull();
  });

  test("all stock, shared_buffers included (after a restart) -> null: nothing to size against", () => {
    const restarted = lostAfterReload.map((r) => ({
      ...r,
      setting: r.boot_val,
      pending_restart: false,
    }));
    expect(sizedDefaultsFinding(mk(restarted))).toBeNull();
  });

  test("no shared_buffers row (older analysis.json) -> null", () => {
    expect(
      sizedDefaultsFinding(mk(lostAfterReload.filter((r) => r.name !== "shared_buffers"))),
    ).toBeNull();
    expect(sizedDefaultsFinding({ sql: {} } as unknown as Analysis)).toBeNull();
  });

  test("a float stock value compares as a number (0.9 vs 0.90)", () => {
    const f = sizedDefaultsFinding(
      mk([
        gs("shared_buffers", "524288", "8kB", "configuration file", "16384", false, "postmaster"),
        gs(
          "checkpoint_completion_target",
          "0.90",
          null,
          "configuration file",
          "0.9",
          false,
          "sighup",
        ),
        gs("random_page_cost", "4.0", null, "configuration file", "4", false, "user"),
        gs("work_mem", "4096", "kB", "default", "4096", false, "user"),
      ]),
    );
    expect(f?.title).toBe("3 instance-sized parameters are at stock defaults");
  });
});

describe("configStateFindings", () => {
  test("the emptied-file shape yields the pending and the sized-defaults cards, nothing else", () => {
    const f = configStateFindings(mk(lostAfterReload, lostFiles));
    expect(f.map((x) => x.heuristicId).sort()).toEqual([
      "config_pending_restart",
      "config_sized_params_default",
    ]);
  });
  test("healthy -> none; a bare Analysis -> none", () => {
    expect(configStateFindings(mk(sized, []))).toEqual([]);
    expect(configStateFindings({ sql: {} } as unknown as Analysis)).toEqual([]);
  });
});
