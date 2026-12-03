import { describe, expect, test } from "bun:test";
import {
  collectReplica,
  hiddenStandbyNote,
  lsnBytes,
  REPLICA_CONFLICTS_SQL,
  REPLICA_GUCS_SQL,
  REPLICA_PROBE_SQL,
  REPLICATION_STANDBYS_SQL,
  replicaConflictsFinding,
  replicaFindings,
  replicaLagFinding,
  replicaNotes,
  replicaParamsFinding,
  replicaSettingsFinding,
  replicaStalledFinding,
  replicaTables,
  replicaTargets,
} from "../src/replicas.ts";
import type { Analysis, ReplicaSnapshot, SqlRow } from "../src/schemas.ts";
import type { SqlRunner } from "../src/sqlrunner.ts";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const mk = (
  standbys: SqlRow[] = [],
  replicas: ReplicaSnapshot[] = [],
  primaryGucs: SqlRow[] = [],
): Analysis =>
  ({
    sql: { replicationStandbys: standbys, replicaGucs: primaryGucs },
    replicas,
  }) as unknown as Analysis;

// Row shapes taken from a PG 17.11 primary with one streaming standby.
const standby = (over: SqlRow = {}): SqlRow => ({
  application_name: "walreceiver",
  state: "streaming",
  sync_state: "async",
  slot_type: null,
  write_lag_s: 0.0001,
  flush_lag_s: 0.0044,
  replay_lag_s: 0.0044,
  behind_bytes: 0,
  unsent_bytes: 0,
  unflushed_bytes: 0,
  unreplayed_bytes: 0,
  reply_age_s: 4.4,
  connected_s: 344,
  ...over,
});

const gucRow = (
  name: string,
  setting: string,
  unit: string | null = null,
  source = "configuration file",
  boot = "0",
): SqlRow => ({ name, setting, unit, source, boot_val: boot, pending_restart: false });

const gs = (
  name: string,
  setting: string,
  unit: string | null = null,
  source: string | null = "configuration file",
  bootVal: string | null = "0",
) => ({ name, setting, unit, source, bootVal });

const replica = (over: Partial<ReplicaSnapshot> = {}): ReplicaSnapshot => ({
  label: "replica-1",
  host: "replica.example.test:5432",
  collectedAt: "2026-12-03T05:53:50.000Z",
  inRecovery: true,
  serverVersion: "17.11",
  paused: false,
  startupWait: "Activity:RecoveryWalStream",
  sampleGapMs: 3000,
  samples: [
    { receiveLsn: "0/970E620", replayLsn: "0/970E620", replayTsAgeS: 26.5 },
    { receiveLsn: "0/970E620", replayLsn: "0/970E620", replayTsAgeS: 29.5 },
  ],
  conflicts: {
    tablespace: 0,
    lock: 0,
    snapshot: 0,
    bufferpin: 0,
    deadlock: 0,
    activeLogicalslot: 0,
  },
  stats: { tempFiles: 0, tempBytes: 0, windowDays: null, statsReset: null },
  settings: [],
  errors: [],
  ...over,
});

describe("lsnBytes", () => {
  test("parses X/Y hex LSNs into a comparable bigint", () => {
    expect(lsnBytes("0/3000000")).toBe(0x3000000n);
    expect(lsnBytes("1/0")).toBe(1n << 32n);
    expect(lsnBytes("A/FF")).toBe((10n << 32n) + 255n);
  });
  test("null and junk give null", () => {
    expect(lsnBytes(null)).toBeNull();
    expect(lsnBytes("")).toBeNull();
    expect(lsnBytes("not-an-lsn")).toBeNull();
  });
});

describe("replicaLagFinding (primary side)", () => {
  test("a caught-up standby is no finding", () => {
    expect(replicaLagFinding(mk([standby()]))).toBeNull();
  });

  test("no rows (no standby) and an analysis predating the plane are no finding", () => {
    expect(replicaLagFinding(mk([]))).toBeNull();
    expect(replicaLagFinding({ sql: {}, replicas: [] } as unknown as Analysis)).toBeNull();
  });

  test("replay lag at the low line is low; the stage that holds the bytes is named", () => {
    const f = replicaLagFinding(
      mk([
        standby({
          replay_lag_s: 34.5,
          write_lag_s: 0.0001,
          flush_lag_s: 0.0044,
          behind_bytes: 92_951_056,
          unreplayed_bytes: 92_951_056,
        }),
      ]),
    );
    expect(f?.heuristicId).toBe("replica_replay_lag");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("1 standby is behind on replay");
    expect(f?.title).toContain("34.5 s");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("walreceiver (streaming, async)");
    expect(ev).toContain("replay_lag 34.5 s");
    expect(ev).toContain("88.6 MiB behind");
    expect(ev).toContain("flushed on the standby but not replayed");
    expect(ev).toContain("wal_receiver_status_interval");
    expect(ev).toContain("one sample");
  });

  test("a minute of replay lag is med", () => {
    const f = replicaLagFinding(mk([standby({ replay_lag_s: 61 })]));
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("1m01s");
  });

  test("1 GiB behind is med even when the lag column is NULL (idle primary reverts it to NULL)", () => {
    const f = replicaLagFinding(
      mk([
        standby({
          replay_lag_s: null,
          write_lag_s: null,
          flush_lag_s: null,
          behind_bytes: GIB + 5,
          unreplayed_bytes: GIB + 5,
        }),
      ]),
    );
    expect(f?.severity).toBe("med");
    expect(f?.evidence).toContain("replay_lag is NULL");
    expect(f?.title).toContain("1.0 GiB");
  });

  test("128 MiB behind is low; under it, with a small lag, is nothing", () => {
    expect(
      replicaLagFinding(mk([standby({ behind_bytes: 128 * MIB, unreplayed_bytes: 128 * MIB })]))
        ?.severity,
    ).toBe("low");
    expect(
      replicaLagFinding(mk([standby({ behind_bytes: 12.7 * MIB, replay_lag_s: 0.07 })])),
    ).toBeNull();
  });

  test("the worst standby leads and the count is in the title", () => {
    const f = replicaLagFinding(
      mk([
        standby({ application_name: "a", replay_lag_s: 12 }),
        standby({ application_name: "b", replay_lag_s: 90 }),
      ]),
    );
    expect(f?.title).toContain("2 standbys are behind on replay (worst: b");
    expect(f?.severity).toBe("med");
    const ev = f?.evidence ?? "";
    expect(ev.indexOf("b (streaming")).toBeLessThan(ev.indexOf("a (streaming"));
  });

  test("base-backup and logical-subscriber connections are not standbys", () => {
    const rows = [
      standby({ application_name: "pg_basebackup", state: "backup", replay_lag_s: 500 }),
      standby({ application_name: "sub1", slot_type: "logical", replay_lag_s: 500 }),
    ];
    expect(replicaLagFinding(mk(rows))).toBeNull();
  });

  test("a role without pg_read_all_stats sees NULL details: no finding, one note", () => {
    const hidden = {
      application_name: "walreceiver",
      state: null,
      sync_state: null,
      slot_type: null,
      write_lag_s: null,
      flush_lag_s: null,
      replay_lag_s: null,
      behind_bytes: null,
      unsent_bytes: null,
      unflushed_bytes: null,
      unreplayed_bytes: null,
      reply_age_s: null,
      connected_s: null,
    };
    expect(replicaLagFinding(mk([hidden]))).toBeNull();
    expect(hiddenStandbyNote([hidden])).toContain("pg_read_all_stats");
    expect(hiddenStandbyNote([standby()])).toBeNull();
    expect(hiddenStandbyNote([])).toBeNull();
  });

  test("a delayed replica is named: recovery_min_apply_delay holds replay back by design", () => {
    const f = replicaLagFinding(
      mk(
        [standby({ replay_lag_s: 300 })],
        [replica({ settings: [gs("recovery_min_apply_delay", "300000", "ms")] })],
      ),
    );
    expect(f?.evidence).toContain("replica-1 sets recovery_min_apply_delay = 5min");
  });

  test("the primary-only stage text for sent/flushed: unsent bytes point at the sender side", () => {
    const f = replicaLagFinding(
      mk([
        standby({
          replay_lag_s: 20,
          behind_bytes: 200 * MIB,
          unsent_bytes: 190 * MIB,
          unflushed_bytes: 5 * MIB,
          unreplayed_bytes: 5 * MIB,
        }),
      ]),
    );
    expect(f?.evidence).toContain("not yet sent");
  });
});

describe("replicaConflictsFinding", () => {
  const withConflicts = (
    c: Partial<NonNullable<ReplicaSnapshot["conflicts"]>>,
    windowDays: number | null = null,
    settings: ReplicaSnapshot["settings"] = [],
  ) =>
    mk(
      [],
      [
        replica({
          conflicts: {
            tablespace: 0,
            lock: 0,
            snapshot: 0,
            bufferpin: 0,
            deadlock: 0,
            activeLogicalslot: 0,
            ...c,
          },
          stats: { tempFiles: 0, tempBytes: 0, windowDays, statsReset: null },
          settings,
        }),
      ],
    );

  test("no cancelled queries is no finding", () => {
    expect(replicaConflictsFinding(withConflicts({}))).toBeNull();
  });

  test("counts by type, low when the window is unknown", () => {
    const f = replicaConflictsFinding(
      withConflicts({ snapshot: 12, lock: 3 }, null, [
        gs("hot_standby_feedback", "off", null, "default", "off"),
        gs("max_standby_streaming_delay", "30000", "ms", "default", "30000"),
        gs("max_standby_archive_delay", "30000", "ms", "default", "30000"),
      ]),
    );
    expect(f?.heuristicId).toBe("replica_recovery_conflicts");
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("15 queries");
    expect(f?.title).toContain("conflict with recovery");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("snapshot 12");
    expect(ev).toContain("lock 3");
    expect(ev).toContain("replica-1");
    expect(ev).toContain("hot_standby_feedback is off");
    expect(ev).toContain("max_standby_streaming_delay 30 s");
    expect(ev).toContain("stats window is unknown");
  });

  test("med at a day-long rate of 24 a day, not on a short window", () => {
    expect(replicaConflictsFinding(withConflicts({ snapshot: 100 }, 2))?.severity).toBe("med");
    expect(replicaConflictsFinding(withConflicts({ snapshot: 100 }, 0.5))?.severity).toBe("low");
    expect(replicaConflictsFinding(withConflicts({ snapshot: 10 }, 2))?.severity).toBe("low");
  });

  test("one cancel in the first hour after a reset is not read as a rate", () => {
    const f = replicaConflictsFinding(withConflicts({ snapshot: 1 }, 1 / 24));
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("1 query cancelled");
    expect(f?.evidence).toContain("over 1h00m since stats_reset");
    expect(f?.evidence).toContain("hot_standby_feedback was not read");
    expect(f?.evidence).toContain("a window under a day, so no rate is claimed");
    expect(f?.evidence).not.toContain("a day;");
  });

  test("snapshot conflicts with feedback already on say so instead of repeating the advice", () => {
    const f = replicaConflictsFinding(
      withConflicts({ snapshot: 4 }, 3, [
        gs("hot_standby_feedback", "on", null, "configuration file", "off"),
      ]),
    );
    expect(f?.evidence).toContain("hot_standby_feedback is on");
    expect(f?.evidence).toContain("already on");
  });

  test("a standby that is not in recovery is skipped", () => {
    const a = mk(
      [],
      [replica({ inRecovery: false, conflicts: { ...replica().conflicts!, snapshot: 9 } })],
    );
    expect(replicaConflictsFinding(a)).toBeNull();
  });
});

describe("replicaStalledFinding", () => {
  const sampled = (
    s0: [string | null, string | null],
    s1: [string | null, string | null],
    over: Partial<ReplicaSnapshot> = {},
  ) =>
    mk(
      [],
      [
        replica({
          samples: [
            { receiveLsn: s0[0], replayLsn: s0[1], replayTsAgeS: 10 },
            { receiveLsn: s1[0], replayLsn: s1[1], replayTsAgeS: 13 },
          ],
          ...over,
        }),
      ],
    );

  test("an idle primary is not a stall, however old the last replayed commit is", () => {
    const a = sampled(["0/970E620", "0/970E620"], ["0/970E620", "0/970E620"], {
      samples: [
        { receiveLsn: "0/970E620", replayLsn: "0/970E620", replayTsAgeS: 3600 },
        { receiveLsn: "0/970E620", replayLsn: "0/970E620", replayTsAgeS: 3603 },
      ],
    });
    expect(replicaStalledFinding(a)).toBeNull();
  });

  test("replay paused with WAL received behind it is med, even a few bytes of it", () => {
    // Observed: a standby paused at a PARAMETER_CHANGE record, 56 bytes behind.
    const a = sampled(["0/970E830", "0/970E7F8"], ["0/970E830", "0/970E7F8"], {
      paused: true,
      startupWait: "IPC:RecoveryPause",
    });
    const f = replicaStalledFinding(a);
    expect(f?.heuristicId).toBe("replica_replay_stalled");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("replay is paused");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("56 B received but not replayed");
    expect(ev).toContain("pg_is_wal_replay_paused() is true");
    expect(ev).toContain("IPC:RecoveryPause");
    expect(ev).toContain("pg_wal_replay_resume()");
  });

  test("paused with nothing waiting is low", () => {
    const a = sampled(["0/970E830", "0/970E830"], ["0/970E830", "0/970E830"], { paused: true });
    expect(replicaStalledFinding(a)?.severity).toBe("low");
  });

  test("backlog that did not move over the gap is med, with the conflict-wait alternative", () => {
    const a = sampled(["0/4A89AF0", "0/3E69410"], ["0/4A89AF0", "0/3E69410"], {
      settings: [gs("max_standby_streaming_delay", "-1", "ms", "configuration file", "30000")],
    });
    const f = replicaStalledFinding(a);
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("did not advance");
    expect(f?.title).toContain("3 s");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("12.1 MiB received but not replayed");
    expect(ev).toContain("max_standby_streaming_delay is -1");
    expect(ev).toContain("not paused");
  });

  test("a backlog that is draining is lag, not a stall", () => {
    const a = sampled(["0/4A89AF0", "0/3E69410"], ["0/4A89AF0", "0/4000000"]);
    expect(replicaStalledFinding(a)).toBeNull();
  });

  test("a backlog under 1 MiB that did not move is a record straddling a flush: no finding", () => {
    const a = sampled(["0/4A89AF0", "0/4A80000"], ["0/4A89AF0", "0/4A80000"]);
    expect(replicaStalledFinding(a)).toBeNull();
  });

  test("one sample, or no LSNs (archive-only standby), cannot show a stall", () => {
    expect(
      replicaStalledFinding(mk([], [replica({ samples: [replica().samples[0]!] })])),
    ).toBeNull();
    expect(replicaStalledFinding(sampled([null, "0/3E69410"], [null, "0/3E69410"]))).toBeNull();
  });

  test("a lower hot-standby parameter than the primary is named as the documented cause of a pause", () => {
    const a = mk(
      [],
      [
        replica({
          paused: true,
          samples: [
            { receiveLsn: "0/970E830", replayLsn: "0/970E7F8", replayTsAgeS: 1 },
            { receiveLsn: "0/970E830", replayLsn: "0/970E7F8", replayTsAgeS: 4 },
          ],
          settings: [gs("max_locks_per_transaction", "64")],
        }),
      ],
      [gucRow("max_locks_per_transaction", "128")],
    );
    expect(replicaStalledFinding(a)?.evidence).toContain(
      "max_locks_per_transaction is 64 here against 128 on the primary",
    );
  });
});

describe("replicaSettingsFinding", () => {
  const pg = [
    gucRow("effective_cache_size", "393216", "8kB", "configuration file", "524288"),
    gucRow("work_mem", "65536", "kB", "configuration file", "4096"),
    gucRow("random_page_cost", "1.1", null, "configuration file", "4"),
    gucRow("shared_buffers", "1048576", "8kB", "configuration file", "16384"),
    gucRow("maintenance_work_mem", "1048576", "kB", "configuration file", "65536"),
  ];
  const defaults = [
    gs("effective_cache_size", "524288", "8kB", "default", "524288"),
    gs("work_mem", "4096", "kB", "default", "4096"),
    gs("random_page_cost", "4", null, "default", "4"),
    gs("shared_buffers", "16384", "8kB", "default", "16384"),
    gs("maintenance_work_mem", "65536", "kB", "default", "65536"),
  ];

  test("a replica on compiled-in defaults against a sized primary is med, with the values", () => {
    const f = replicaSettingsFinding(
      mk(
        [],
        [
          replica({
            settings: defaults,
            stats: { tempFiles: 5200, tempBytes: 640 * GIB, windowDays: 12, statsReset: "x" },
          }),
        ],
        pg,
      ),
    );
    expect(f?.heuristicId).toBe("replica_settings_diverge");
    expect(f?.severity).toBe("med");
    expect(f?.title).toContain("replica-1");
    expect(f?.title).toContain("4 planner/memory settings differ");
    const ev = f?.evidence ?? "";
    expect(ev).toContain(
      "effective_cache_size: primary 3.0 GiB (configuration file), replica 4.0 GiB (default)",
    );
    expect(ev).toContain("random_page_cost: primary 1.1 (configuration file), replica 4 (default)");
    expect(ev).toContain("replica is on the compiled-in default for 4");
    expect(ev).toContain("640.0 GiB in 5,200 temp files over 12.0 days");
    // maintenance_work_mem cannot be used on a standby (no VACUUM, ANALYZE, CREATE INDEX)
    expect(ev).not.toContain("maintenance_work_mem:");
  });

  test("a differing but deliberately set value is low", () => {
    const rep = defaults.map((g) =>
      g.name === "random_page_cost"
        ? gs("random_page_cost", "2", null, "configuration file", "4")
        : g.name === "work_mem"
          ? gs("work_mem", "32768", "kB", "configuration file", "4096")
          : g,
    );
    // identical to the primary on the other two so only two differ, neither at default
    const prim = pg.map((g) =>
      g.name === "effective_cache_size"
        ? gucRow("effective_cache_size", "524288", "8kB", "default", "524288")
        : g.name === "shared_buffers"
          ? gucRow("shared_buffers", "16384", "8kB", "default", "16384")
          : g,
    );
    const f = replicaSettingsFinding(mk([], [replica({ settings: rep })], prim));
    expect(f?.severity).toBe("low");
    expect(f?.title).toContain("2 planner/memory settings differ");
  });

  test("identical settings, an unsampled primary or no settings are no finding", () => {
    const same = pg.map((g) =>
      gs(String(g.name), String(g.setting), g.unit as string | null, "configuration file"),
    );
    expect(replicaSettingsFinding(mk([], [replica({ settings: same })], pg))).toBeNull();
    expect(replicaSettingsFinding(mk([], [replica({ settings: defaults })], []))).toBeNull();
    expect(replicaSettingsFinding(mk([], [replica({ settings: [] })], pg))).toBeNull();
  });
});

describe("replicaParamsFinding (HIGH)", () => {
  const primary = [
    gucRow("max_connections", "100"),
    gucRow("max_worker_processes", "8"),
    gucRow("max_wal_senders", "10"),
    gucRow("max_locks_per_transaction", "128"),
    gucRow("max_prepared_transactions", "0"),
  ];

  test("a replica below the primary on one of the five is high, with the documented consequence", () => {
    const f = replicaParamsFinding(
      mk(
        [],
        [
          replica({
            paused: true,
            settings: [
              gs("max_connections", "100"),
              gs("max_worker_processes", "8"),
              gs("max_wal_senders", "10"),
              gs("max_locks_per_transaction", "64"),
              gs("max_prepared_transactions", "0"),
            ],
          }),
        ],
        primary,
      ),
    );
    expect(f?.heuristicId).toBe("replica_hot_standby_params_low");
    expect(f?.severity).toBe("high");
    expect(f?.title).toContain("max_locks_per_transaction");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("max_locks_per_transaction is 64 on replica-1 against 128 on the primary");
    expect(ev).toContain("no smaller on a standby than on the primary");
    expect(ev).toContain("replay is paused on replica-1");
  });

  test("equal or higher is no finding; a missing value is skipped, not guessed", () => {
    const ok = [
      gs("max_connections", "200"),
      gs("max_worker_processes", "8"),
      gs("max_wal_senders", "10"),
      gs("max_locks_per_transaction", "128"),
      gs("max_prepared_transactions", "0"),
    ];
    expect(replicaParamsFinding(mk([], [replica({ settings: ok })], primary))).toBeNull();
    expect(
      replicaParamsFinding(mk([], [replica({ settings: [gs("max_connections", "50")] })], [])),
    ).toBeNull();
    expect(
      replicaParamsFinding(mk([], [replica({ settings: [gs("work_mem", "1", "kB")] })], primary)),
    ).toBeNull();
  });

  test("several parameters and several replicas are all listed", () => {
    const f = replicaParamsFinding(
      mk(
        [],
        [
          replica({ label: "replica-1", settings: [gs("max_connections", "50")] }),
          replica({
            label: "replica-2",
            settings: [gs("max_connections", "90"), gs("max_wal_senders", "5")],
          }),
        ],
        primary,
      ),
    );
    expect(f?.title).toContain("2 replicas");
    const ev = f?.evidence ?? "";
    expect(ev).toContain("max_connections is 50 on replica-1");
    expect(ev).toContain("max_connections is 90 on replica-2");
    expect(ev).toContain("max_wal_senders is 5 on replica-2");
  });
});

describe("replicaFindings", () => {
  test("empty on an analysis without replica data", () => {
    expect(replicaFindings(mk())).toEqual([]);
    expect(replicaFindings({ sql: {} } as unknown as Analysis)).toEqual([]);
  });
  test("collects each builder's finding", () => {
    const a = mk([standby({ replay_lag_s: 90 })], [replica({ paused: true })]);
    const ids = replicaFindings(a).map((f) => f.heuristicId);
    expect(ids).toContain("replica_replay_lag");
  });
});

describe("SQL strings", () => {
  test("every query is a single read-only SELECT (or WITH ... SELECT)", () => {
    for (const q of [
      REPLICATION_STANDBYS_SQL,
      REPLICA_PROBE_SQL,
      REPLICA_CONFLICTS_SQL,
      REPLICA_GUCS_SQL,
    ]) {
      expect(q.trim()).toMatch(/^(select|with)\b/i);
      expect(q).not.toMatch(/\b(insert|update|delete|create|drop|alter|truncate|grant|revoke)\b/i);
      expect(q).not.toContain(";");
    }
  });
  test("the primary query guards pg_current_wal_lsn() so it also runs on a standby", () => {
    expect(REPLICATION_STANDBYS_SQL).toContain("pg_is_in_recovery()");
  });
});

describe("replicaTargets", () => {
  test("labels by ordinal and keeps the host but never the credentials", () => {
    const t = replicaTargets([
      "postgresql://postgres.abcd:s3cret@replica.example.test:5432/postgres",
      "postgres://u:p@10.0.0.2/db",
      "host=weird password=x",
    ]);
    expect(t.map((x) => x.label)).toEqual(["replica-1", "replica-2", "replica-3"]);
    expect(t[0]?.host).toBe("replica.example.test:5432");
    expect(t[1]?.host).toBe("10.0.0.2");
    expect(t[2]?.host).toBeNull();
    expect(JSON.stringify(t.map((x) => [x.label, x.host]))).not.toContain("s3cret");
  });
});

/** A fake runner answering by query text. */
function fakeRunner(
  answers: Record<string, SqlRow[] | Error | (() => SqlRow[])>,
  seen: string[] = [],
): SqlRunner {
  return {
    source: "superuser",
    async run(q: string) {
      seen.push(q);
      const a = answers[q];
      if (a === undefined) throw new Error(`unexpected query: ${q.slice(0, 40)}`);
      if (a instanceof Error) throw a;
      return typeof a === "function" ? a() : a;
    },
  };
}

describe("collectReplica", () => {
  const target = { label: "replica-1", host: "replica.example.test:5432" };
  const IN_RECOVERY = "select pg_is_in_recovery() as in_recovery";

  test("samples twice, reads conflicts and settings, and never stores a connstring", async () => {
    let n = 0;
    const slept: number[] = [];
    const probes = [
      [
        {
          in_recovery: true,
          server_version: "17.11",
          paused: false,
          receive_lsn: "0/4A89AF0",
          replay_lsn: "0/3E69410",
          replay_ts_age_s: 10,
          startup_wait: "Activity:RecoveryWalStream",
        },
      ],
      [
        {
          in_recovery: true,
          server_version: "17.11",
          paused: false,
          receive_lsn: "0/4A89AF0",
          replay_lsn: "0/4000000",
          replay_ts_age_s: 13,
          startup_wait: "Activity:RecoveryWalStream",
        },
      ],
    ];
    const runner = fakeRunner({
      [IN_RECOVERY]: [{ in_recovery: true }],
      [REPLICA_PROBE_SQL]: () => probes[n++] ?? [],
      [REPLICA_CONFLICTS_SQL]: [
        {
          datname: "postgres",
          tablespace: 0,
          lock: 1,
          snapshot: 4,
          bufferpin: 0,
          deadlock: 0,
          active_logicalslot: 0,
          temp_files: 7,
          temp_bytes: 1048576,
          stats_reset: "2026-11-20 00:00:00+00",
          window_days: 13.2,
        },
      ],
      [REPLICA_GUCS_SQL]: [
        {
          name: "hot_standby_feedback",
          setting: "off",
          unit: null,
          source: "default",
          boot_val: "off",
          pending_restart: false,
        },
      ],
    });
    const snap = await collectReplica(runner, target, {
      sampleGapMs: 3000,
      sleep: async (ms) => {
        slept.push(ms);
      },
      now: () => new Date("2026-12-03T05:53:50.000Z"),
    });
    expect(slept).toEqual([3000]);
    expect(snap.inRecovery).toBe(true);
    expect(snap.paused).toBe(false);
    expect(snap.serverVersion).toBe("17.11");
    expect(snap.startupWait).toBe("Activity:RecoveryWalStream");
    expect(snap.samples).toEqual([
      { receiveLsn: "0/4A89AF0", replayLsn: "0/3E69410", replayTsAgeS: 10 },
      { receiveLsn: "0/4A89AF0", replayLsn: "0/4000000", replayTsAgeS: 13 },
    ]);
    expect(snap.sampleGapMs).toBe(3000);
    expect(snap.conflicts).toEqual({
      tablespace: 0,
      lock: 1,
      snapshot: 4,
      bufferpin: 0,
      deadlock: 0,
      activeLogicalslot: 0,
    });
    expect(snap.stats).toEqual({
      tempFiles: 7,
      tempBytes: 1048576,
      windowDays: 13.2,
      statsReset: "2026-11-20 00:00:00+00",
    });
    expect(snap.settings).toEqual([
      {
        name: "hot_standby_feedback",
        setting: "off",
        unit: null,
        source: "default",
        bootVal: "off",
      },
    ]);
    expect(snap.errors).toEqual([]);
    expect(snap.label).toBe("replica-1");
    expect(snap.host).toBe("replica.example.test:5432");
  });

  test("a primary (not in recovery) is recorded and nothing else is run", async () => {
    const seen: string[] = [];
    const runner = fakeRunner({ [IN_RECOVERY]: [{ in_recovery: false }] }, seen);
    const snap = await collectReplica(runner, target, { sleep: async () => {} });
    expect(snap.inRecovery).toBe(false);
    expect(snap.samples).toEqual([]);
    expect(seen).toEqual([IN_RECOVERY]);
  });

  test("an unreachable replica comes back with the error and inRecovery null", async () => {
    const runner = fakeRunner({ [IN_RECOVERY]: new Error("connect ECONNREFUSED") });
    const snap = await collectReplica(runner, target, { sleep: async () => {} });
    expect(snap.inRecovery).toBeNull();
    expect(snap.errors.join(" ")).toContain("ECONNREFUSED");
  });

  test("one failing plane is an error on the snapshot, the rest still arrive", async () => {
    const probe = [
      {
        in_recovery: true,
        server_version: "17.11",
        paused: false,
        receive_lsn: "0/1",
        replay_lsn: "0/1",
        replay_ts_age_s: null,
        startup_wait: null,
      },
    ];
    const runner = fakeRunner({
      [IN_RECOVERY]: [{ in_recovery: true }],
      [REPLICA_PROBE_SQL]: probe,
      [REPLICA_CONFLICTS_SQL]: new Error("permission denied for view pg_stat_database_conflicts"),
      [REPLICA_GUCS_SQL]: [],
    });
    const snap = await collectReplica(runner, target, { sleep: async () => {} });
    expect(snap.samples).toHaveLength(2);
    expect(snap.conflicts).toBeNull();
    expect(snap.errors.join(" ")).toContain("conflicts");
  });
});

describe("replicaNotes", () => {
  test("a primary, an unreachable replica and a failed plane each leave a note; a healthy one none", () => {
    const notes = replicaNotes([
      replica({ label: "replica-1" }),
      replica({ label: "replica-2", inRecovery: false }),
      replica({ label: "replica-3", inRecovery: null, errors: ["recovery probe: ECONNREFUSED"] }),
    ]);
    expect(notes.map((n) => n.source)).toEqual(["replica:replica-2", "replica:replica-3"]);
    expect(notes[0]?.message).toContain("is not in recovery");
    expect(notes[1]?.message).toContain("ECONNREFUSED");
  });
});

describe("replicaTables", () => {
  test("standbys, probed replicas and a settings comparison, pre-formatted", () => {
    const t = replicaTables(
      mk(
        [standby({ replay_lag_s: 34.5, behind_bytes: 92_951_056, unreplayed_bytes: 92_951_056 })],
        [
          replica({
            paused: true,
            settings: [gs("max_connections", "50")],
            conflicts: {
              tablespace: 0,
              lock: 1,
              snapshot: 4,
              bufferpin: 0,
              deadlock: 0,
              activeLogicalslot: 0,
            },
          }),
        ],
        [gucRow("max_connections", "100")],
      ),
    );
    expect(t.standbys[0]).toMatchObject({
      application_name: "walreceiver",
      replay_lag: "34.5 s",
      behind: "88.6 MiB",
    });
    expect(t.replicas[0]).toMatchObject({
      replica: "replica-1",
      replay_paused: "true",
      conflicts: "snapshot 4, lock 1, bufferpin 0, deadlock 0, tablespace 0",
    });
    expect(t.settings).toEqual([
      {
        setting: "max_connections",
        primary: "100 (configuration file)",
        "replica-1": "50 (configuration file)",
      },
    ]);
  });
  test("empty analysis gives empty tables", () => {
    expect(replicaTables(mk())).toEqual({ standbys: [], replicas: [], settings: [] });
  });
});
