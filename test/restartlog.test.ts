import { describe, expect, test } from "bun:test";
import { crashAttribution, parseRestartLog } from "../src/restartlog.ts";

// Message text is verbatim from postgres:17.11-alpine / 17.4-alpine runs on
// 2026-10-01 (supabase-lab checkpointer-reset RUNLOG), stderr format. Some
// timestamps are illustrative where the run output did not show that line's
// time (the stop-request lines, and the whole CRASH fixture, which is
// synthetic: no crash was induced in those runs).
const CLEAN = [
  "2026-10-01 08:02:12.600 UTC [27] LOG:  received fast shutdown request",
  "2026-10-01 08:02:12.637 UTC [28] LOG:  checkpoint starting: shutdown immediate",
  "2026-10-01 08:02:15.193 UTC [28] LOG:  checkpoint complete: wrote 261855 buffers (99.9%); 0 WAL file(s) added",
  "2026-10-01 08:02:15.573 UTC [27] LOG:  database system is shut down",
  "2026-10-01 08:02:16.663 UTC [133] LOG:  database system was shut down at 2026-10-01 08:02:14 UTC",
];
const KILLED_ALL = [
  "2026-10-01 08:03:08.010 UTC [220] LOG:  received fast shutdown request",
  "2026-10-01 08:03:08.080 UTC [221] LOG:  checkpoint starting: shutdown immediate",
  "2026-10-01 08:03:11.039 UTC [314] LOG:  database system shutdown was interrupted; last known up at 2026-10-01 08:03:08 UTC",
  "2026-10-01 08:03:12.089 UTC [314] LOG:  database system was not properly shut down; automatic recovery in progress",
  "2026-10-01 08:03:12.093 UTC [314] LOG:  redo starts at 1/BF05FBB0",
];
const KILLED_POSTMASTER = [
  "2026-10-01 08:07:22.900 UTC [82] LOG:  received fast shutdown request",
  "2026-10-01 08:07:23.474 UTC [83] LOG:  checkpoint starting: shutdown immediate",
  "2026-10-01 08:07:25.085 UTC [83] LOG:  checkpoint complete: wrote 261963 buffers (99.9%)",
  "2026-10-01 08:07:32.347 UTC [144] LOG:  database system was shut down at 2026-10-01 08:07:24 UTC",
];
const CRASH = [
  "2026-10-01 09:00:00.000 UTC [10] LOG:  database system was interrupted; last known up at 2026-10-01 08:58:01 UTC",
  "2026-10-01 09:00:00.500 UTC [10] LOG:  database system was not properly shut down; automatic recovery in progress",
];

describe("parseRestartLog", () => {
  test("returns null only when no matched line has a timestamp", () => {
    expect(parseRestartLog("")).toBeNull();
    expect(parseRestartLog("LOG:  checkpoint complete: wrote 3 buffers")).toBeNull();
  });

  test("no restart in the text still reports the span it covered", () => {
    const s = parseRestartLog(
      [
        "2026-10-01 08:00:00 UTC [1] LOG:  checkpoint complete: wrote 3 buffers",
        "2026-10-01 09:15:00 UTC [1] LOG:  checkpoint complete: wrote 9 buffers",
      ].join("\n"),
    )!;
    expect(s.total).toBe(0);
    expect(s.restarts).toEqual([]);
    expect(s.coverage).toMatchObject({ from: "2026-10-01 08:00:00", to: "2026-10-01 09:15:00" });
  });

  test("a non-UTC log offset is converted, so times are UTC", () => {
    // Verbatim shape from a PG 18.6 cluster logging in +08 (2026-10-01).
    const s = parseRestartLog(
      [
        "2026-10-01 17:36:30.818 +08 [687973] LOG:  received fast shutdown request",
        "2026-10-01 17:36:30.827 +08 [687973] LOG:  database system is shut down",
        "2026-10-01 17:36:30.973 +08 [688017] LOG:  database system was shut down at 2026-10-01 17:36:30 +08",
      ].join("\n"),
    )!;
    expect(s.restarts[0]!.at).toBe("2026-10-01 09:36:30");
    expect(s.restarts[0]!.verdict).toBe("clean");
  });

  test("a stop that logged 'database system is shut down' then a clean start is clean", () => {
    const s = parseRestartLog(CLEAN.join("\n"))!;
    expect(s.restarts).toHaveLength(1);
    expect(s.restarts[0]).toMatchObject({
      stopMode: "fast",
      shutdownCheckpoint: "completed",
      shutDownLogged: true,
      startup: "clean",
      verdict: "clean",
    });
  });

  test("a fast shutdown followed by crash recovery is a cut-off stop", () => {
    const r = parseRestartLog(KILLED_ALL.join("\n"))!.restarts[0]!;
    expect(r.shutdownCheckpoint).toBe("started");
    expect(r.shutDownLogged).toBe(false);
    expect(r.startup).toBe("recovery");
    expect(r.verdict).toBe("stop_cut_off_recovered");
    expect(r.stopAt).toBe("2026-10-01 08:03:08");
    expect(r.at).toBe("2026-10-01 08:03:11");
  });

  test("checkpoint finished but no 'is shut down' line, then a clean start", () => {
    const r = parseRestartLog(KILLED_POSTMASTER.join("\n"))!.restarts[0]!;
    expect(r.shutdownCheckpoint).toBe("completed");
    expect(r.shutDownLogged).toBe(false);
    expect(r.startup).toBe("clean");
    expect(r.verdict).toBe("stop_cut_off_clean_start");
  });

  test("crash recovery with no shutdown request before it is a crash", () => {
    const r = parseRestartLog(CRASH.join("\n"))!.restarts[0]!;
    expect(r.stopMode).toBeNull();
    expect(r.verdict).toBe("crash");
  });

  test("a clean start whose stop side is outside the scanned text says so", () => {
    const r = parseRestartLog(CLEAN[4]!)!.restarts[0]!;
    expect(r.stopMode).toBeNull();
    expect(r.verdict).toBe("clean_stop_unseen");
  });

  test("chunks joined newest-file-first are put back in time order", () => {
    // collect.ts joins file tails newest first; a later restart's lines arrive
    // before an earlier one's.
    const s = parseRestartLog([...KILLED_ALL, ...CLEAN].join("\n"))!;
    expect(s.restarts.map((r) => r.verdict)).toEqual(["clean", "stop_cut_off_recovered"]);
  });

  test("csvlog format parses the same messages", () => {
    const csv = KILLED_ALL.map((l) => {
      const ts = l.slice(0, 23);
      const msg = l.split("LOG:  ")[1];
      return `${ts} UTC,,,314,,,,,,,LOG,00000,"${msg}",,,,,,,,,""`;
    });
    expect(parseRestartLog(csv.join("\n"))!.restarts[0]!.verdict).toBe("stop_cut_off_recovered");
  });

  test("keeps no raw log text - only parsed timestamps and enums", () => {
    const s = parseRestartLog(
      CLEAN.map((l) => `${l} ,,"SELECT secret FROM private_t"`).join("\n"),
    )!;
    expect(JSON.stringify(s)).not.toContain("secret");
    expect(JSON.stringify(s)).not.toContain("private_t");
  });

  test("caps the restart list and reports the total", () => {
    const many: string[] = [];
    for (let d = 1; d <= 28; d++) {
      const day = String(d).padStart(2, "0");
      many.push(
        `2026-09-${day} 01:00:00.000 UTC [1] LOG:  database system was shut down at 2026-09-${day} 00:59:59 UTC`,
      );
    }
    const s = parseRestartLog(many.join("\n"))!;
    expect(s.total).toBe(28);
    expect(s.restarts.length).toBeLessThanOrEqual(20);
    // newest kept
    expect(s.restarts[s.restarts.length - 1]!.at).toBe("2026-09-28 01:00:00");
  });
});

describe("coverage segments", () => {
  test("a gap over 6 h splits the coverage, so a span never claims hours it did not see", () => {
    const s = parseRestartLog(
      [
        "2024-02-26 01:05:00 UTC [1] LOG:  checkpoint complete: wrote 1 buffers",
        "2024-02-26 01:10:00 UTC [1] LOG:  checkpoint complete: wrote 1 buffers",
        "2024-09-30 22:00:00 UTC [1] LOG:  checkpoint complete: wrote 1 buffers",
        "2024-10-01 03:00:00 UTC [1] LOG:  checkpoint complete: wrote 1 buffers",
      ].join("\n"),
    )!;
    // 22:00 -> 03:00 is 5 h (one stretch); Feb -> Sep is months (a split).
    expect(s.coverage.segments).toEqual([
      { from: "2024-02-26 01:05:00", to: "2024-02-26 01:10:00" },
      { from: "2024-09-30 22:00:00", to: "2024-10-01 03:00:00" },
    ]);
    expect(s.coverage.lines).toBe(4);
  });
});

// Crash fixtures are verbatim from postgres:17-alpine (17.11) and 15-alpine
// (15.20) containers on 2026-12-03: a backend killed with `kill -SEGV` / `-9` /
// `-QUIT` while running a known statement, stderr format; "marker_*" comments
// stand in for statement text that must never be kept. The CSV line is from the
// same 17.11 container with logging_collector on and log_destination=csvlog.
const REINIT = (at: string, pid: number, up: string) => [
  `${at} UTC [1] LOG:  terminating any other active server processes`,
  `${at} UTC [1] LOG:  all server processes terminated; reinitializing`,
  `${at} UTC [${pid}] LOG:  database system was interrupted; last known up at ${up} UTC`,
  `${at} UTC [${pid}] LOG:  database system was not properly shut down; automatic recovery in progress`,
];
const SEGV_WALSENDER = [
  "2026-12-03 05:48:31.064 UTC [1] LOG:  server process (PID 203) was terminated by signal 11: Segmentation fault",
  "2026-12-03 05:48:31.064 UTC [1] DETAIL:  Failed process was running: START_REPLICATION 0/1000000 TIMELINE 1",
  ...REINIT("2026-12-03 05:48:31.070", 224, "2026-12-03 05:48:18"),
];
const SEGV_CHECKPOINTER = [
  "2026-12-03 05:48:35.294 UTC [1] LOG:  checkpointer process (PID 225) was terminated by signal 11: Segmentation fault",
  ...REINIT("2026-12-03 05:48:35.301", 243, "2026-12-03 05:48:31"),
];
const KILL9_BACKEND = [
  "2026-12-03 05:48:40.597 UTC [1] LOG:  server process (PID 256) was terminated by signal 9: Killed",
  "2026-12-03 05:48:40.597 UTC [1] DETAIL:  Failed process was running: select pg_sleep(1000) /* marker_6 */",
  ...REINIT("2026-12-03 05:48:40.607", 269, "2026-12-03 05:48:35"),
];
const QUIT_BACKEND = [
  "2026-12-03 05:48:57.994 UTC [1] LOG:  server process (PID 282) exited with exit code 2",
  "2026-12-03 05:48:57.994 UTC [1] DETAIL:  Failed process was running: select pg_sleep(1000) /* marker_7 */",
  ...REINIT("2026-12-03 05:48:58.005", 296, "2026-12-03 05:48:40"),
];
const SEGV_PARALLEL_WORKER = [
  '2026-12-03 05:49:28.189 UTC [1] LOG:  background worker "parallel worker" (PID 346) was terminated by signal 11: Segmentation fault',
  "2026-12-03 05:49:28.189 UTC [1] DETAIL:  Failed process was running: set parallel_setup_cost=0; set max_parallel_workers_per_gather=2; select count(*) from big where md5(md5(md5(id::text))) like 'zzzz%' /* marker_8 */",
  ...REINIT("2026-12-03 05:49:28.218", 367, "2026-12-03 05:49:26"),
];
const SEGV_AUTOVACUUM = [
  "2026-12-03 05:49:48.099 UTC [1] LOG:  server process (PID 408) was terminated by signal 11: Segmentation fault",
  "2026-12-03 05:49:48.099 UTC [1] DETAIL:  Failed process was running: autovacuum: VACUUM ANALYZE public.big",
  ...REINIT("2026-12-03 05:49:48.124", 428, "2026-12-03 05:49:45"),
];
const SEGV_VACUUM = [
  "2026-12-03 05:48:18.462 UTC [1] LOG:  server process (PID 169) was terminated by signal 11: Segmentation fault",
  "2026-12-03 05:48:18.462 UTC [1] DETAIL:  Failed process was running: vacuum t",
  ...REINIT("2026-12-03 05:48:18.468", 190, "2026-12-03 05:48:12"),
];
const PG15_SEGV = [
  "2026-12-03 05:49:58.114 UTC [1] LOG:  server process (PID 89) was terminated by signal 11: Segmentation fault",
  "2026-12-03 05:49:58.114 UTC [1] DETAIL:  Failed process was running: select pg_sleep(1000) /* marker_15 */",
  ...REINIT("2026-12-03 05:49:58.126", 103, "2026-12-03 05:47:09"),
];
const CSV_SEGV = [
  '2026-12-03 05:50:15.765 UTC,,,1,,6b110310.1,7,,2026-12-03 05:50:08 UTC,,0,LOG,00000,"server process (PID 66) was terminated by signal 11: Segmentation fault","Failed process was running: select pg_sleep(1000) /* marker_csv */",,,,,,,,"","postmaster",,0',
  '2026-12-03 05:50:15.771 UTC,,,80,,6b110317.50,1,,2026-12-03 05:50:15 UTC,,0,LOG,00000,"database system was interrupted; last known up at 2026-12-03 05:50:09 UTC",,,,,,,,,"","startup",,0',
  '2026-12-03 05:50:15.790 UTC,,,80,,6b110317.50,2,,2026-12-03 05:50:15 UTC,,0,LOG,00000,"database system was not properly shut down; automatic recovery in progress",,,,,,,,,"","startup",,0',
];

describe("crash attribution", () => {
  // A day later, for tests that need a clearly newer restart (chunk order).
  const nextDay = (lines: string[]) => lines.map((l) => l.replaceAll("2026-12-03", "2026-12-04"));
  const one = (lines: string[]) => {
    const s = parseRestartLog(lines.join("\n"))!;
    expect(s.restarts).toHaveLength(1);
    return s.restarts[0]!;
  };

  test("signal 11 in a walsender: replication command kept, process inferred", () => {
    const r = one(SEGV_WALSENDER);
    expect(r.verdict).toBe("crash");
    expect(r.crash).toEqual({
      at: "2026-12-03 05:48:31",
      process: "server process",
      signal: 11,
      signalName: "Segmentation fault",
      exitCode: null,
      kind: "walsender",
      command: "START_REPLICATION",
    });
  });

  test("a utility keyword is kept; the rest of the statement is not", () => {
    const r = one(SEGV_VACUUM);
    expect(r.crash).toMatchObject({ kind: "backend", command: "VACUUM", signal: 11 });
  });

  test("an ordinary query keeps no keyword at all", () => {
    const r = one(KILL9_BACKEND);
    expect(r.crash).toMatchObject({
      kind: "backend",
      command: null,
      signal: 9,
      signalName: "Killed",
    });
  });

  test("a non-backend process names no statement and keeps its own noun phrase", () => {
    const r = one(SEGV_CHECKPOINTER);
    expect(r.crash).toMatchObject({
      process: "checkpointer process",
      kind: "checkpointer process",
      command: null,
      signal: 11,
    });
  });

  test("an autovacuum worker is recognised by its activity prefix, without the table name", () => {
    const r = one(SEGV_AUTOVACUUM);
    expect(r.crash).toMatchObject({ kind: "autovacuum worker", command: null });
    expect(JSON.stringify(r)).not.toContain("public.big");
  });

  test("a backend that exited with code 2 (SIGQUIT's _exit(2)) is a crash with an exit code", () => {
    const r = one(QUIT_BACKEND);
    expect(r.crash).toMatchObject({ signal: null, signalName: null, exitCode: 2, kind: "backend" });
  });

  test("a background worker keeps its logged name; a multi-statement text keeps its first keyword", () => {
    const r = one(SEGV_PARALLEL_WORKER);
    expect(r.crash).toMatchObject({
      process: 'background worker "parallel worker"',
      kind: 'background worker "parallel worker"',
      command: "SET",
      signal: 11,
    });
  });

  test("PG 15.20 logs the same two lines", () => {
    expect(one(PG15_SEGV).crash).toMatchObject({ signal: 11, kind: "backend", command: null });
  });

  test("csvlog carries message and detail in one record", () => {
    const r = one(CSV_SEGV);
    expect(r.crash).toMatchObject({
      process: "server process",
      signal: 11,
      signalName: "Segmentation fault",
      command: null,
    });
  });

  test("keeps no statement text, table names or comments", () => {
    const all = [
      ...SEGV_WALSENDER,
      ...KILL9_BACKEND,
      ...SEGV_PARALLEL_WORKER,
      ...SEGV_AUTOVACUUM,
      ...CSV_SEGV,
    ].join("\n");
    const json = JSON.stringify(parseRestartLog(all));
    for (const leak of [
      "marker_",
      "pg_sleep",
      "zzzz",
      "md5",
      "public.big",
      "0/1000000",
      "TIMELINE",
    ])
      expect(json).not.toContain(leak);
  });

  test("exit code 1 (a worker's ordinary FATAL exit) and code 0 are not crashes", () => {
    const s = parseRestartLog(
      [
        '2026-12-03 06:00:00.000 UTC [1] LOG:  background worker "logical replication apply worker" (PID 77) exited with exit code 1',
        "2026-12-03 06:00:05.000 UTC [90] LOG:  database system was shut down at 2026-12-03 05:59:59 UTC",
      ].join("\n"),
    )!;
    expect(s.restarts[0]!.crash).toBeUndefined();
  });

  test("a crash line more than five minutes before the start is not attached to it, and is not dropped", () => {
    const s = parseRestartLog(
      [
        "2026-12-03 05:00:00.000 UTC [1] LOG:  server process (PID 9) was terminated by signal 11: Segmentation fault",
        "2026-12-03 05:06:00.000 UTC [90] LOG:  database system was not properly shut down; automatic recovery in progress",
      ].join("\n"),
    )!;
    // The start is a crash-recovery start with no logged cause; the earlier
    // crash line has no start of its own in the text (work-pg-analyser#62).
    expect(s.restarts.map((r) => r.verdict)).toEqual(["crash_start_unseen", "crash"]);
    expect(s.restarts[0]!.crash).toMatchObject({ signal: 11, kind: "backend" });
    expect(s.restarts[1]!.crash).toBeUndefined();
    expect(s.total).toBe(2);
  });

  // work-pg-analyser#62 (a): two crash cycles under STARTUP_GROUP_S (2 min)
  // apart used to fold into one restart, so the second crash lost its
  // attribution. These fixtures are the real back-to-back crashes above, 4 to
  // 9 seconds apart.
  test("crashes seconds apart are separate restarts, each with its own cause", () => {
    const s = parseRestartLog(
      [...SEGV_WALSENDER, ...SEGV_CHECKPOINTER, ...KILL9_BACKEND].join("\n"),
    )!;
    expect(s.total).toBe(3);
    expect(s.restarts.map((r) => r.crash?.kind)).toEqual([
      "walsender",
      "checkpointer process",
      "backend",
    ]);
    expect(s.restarts.map((r) => r.verdict)).toEqual(["crash", "crash", "crash"]);
    expect(s.restarts.map((r) => r.crash?.signal)).toEqual([11, 11, 9]);
    expect(s.restarts[0]!.crash?.command).toBe("START_REPLICATION");
  });

  test("the same holds when the chunks arrive newest-first", () => {
    const s = parseRestartLog(
      [...KILL9_BACKEND, ...SEGV_CHECKPOINTER, ...SEGV_WALSENDER].join("\n"),
    )!;
    expect(s.restarts.map((r) => r.crash?.kind)).toEqual([
      "walsender",
      "checkpointer process",
      "backend",
    ]);
  });

  test("a second start with no crash line of its own is still a second start", () => {
    // The postmaster logs only the first crash of a reinitialisation cycle, and
    // a start's two lines are never repeated inside one startup, so a repeated
    // 'was interrupted' line is a new startup even with no crash line before it.
    const s = parseRestartLog(
      [...SEGV_VACUUM, ...REINIT("2026-12-03 05:49:10.000", 301, "2026-12-03 05:48:18")].join("\n"),
    )!;
    expect(s.total).toBe(2);
    expect(s.restarts[0]!.crash).toMatchObject({ command: "VACUUM" });
    expect(s.restarts[1]!.crash).toBeUndefined();
    expect(s.restarts[1]!.verdict).toBe("crash");
  });

  test("the two lines of one startup stay one restart", () => {
    const s = parseRestartLog(SEGV_WALSENDER.join("\n"))!;
    expect(s.total).toBe(1);
  });

  // work-pg-analyser#62 (b): a crash line whose start is not in the text.
  test("a log that ends right after a crash reports it as a crash whose start was not seen", () => {
    const s = parseRestartLog(SEGV_WALSENDER.slice(0, 2).join("\n"))!;
    expect(s.total).toBe(1);
    expect(s.restarts[0]).toEqual({
      at: "2026-12-03 05:48:31",
      stopAt: null,
      stopMode: null,
      shutdownCheckpoint: "none",
      shutDownLogged: false,
      startup: null,
      verdict: "crash_start_unseen",
      crash: {
        at: "2026-12-03 05:48:31",
        process: "server process",
        signal: 11,
        signalName: "Segmentation fault",
        exitCode: null,
        kind: "walsender",
        command: "START_REPLICATION",
      },
    });
    // The crash line is the only matched line, so the coverage is that line.
    expect(s.coverage).toMatchObject({
      from: "2026-12-03 05:48:31",
      to: "2026-12-03 05:48:31",
      lines: 1,
    });
  });

  test("a trailing crash is ordered after the restarts before it, and counted in the coverage", () => {
    const s = parseRestartLog([...CLEAN, ...nextDay(SEGV_WALSENDER.slice(0, 2))].join("\n"))!;
    expect(s.restarts.map((r) => r.verdict)).toEqual(["clean", "crash_start_unseen"]);
    expect(s.coverage.to).toBe("2026-12-04 05:48:31");
    expect(s.coverage.lines).toBe(6);
  });

  test("a crash with a start in the text is not also reported as unseen", () => {
    const s = parseRestartLog(SEGV_WALSENDER.join("\n"))!;
    expect(s.restarts.map((r) => r.verdict)).toEqual(["crash"]);
  });

  test("an unseen-start crash keeps only the closed command set and no statement text", () => {
    const dml = parseRestartLog(
      [
        "2026-12-03 07:00:00.000 UTC [1] LOG:  server process (PID 9) was terminated by signal 9: Killed",
        "2026-12-03 07:00:00.000 UTC [1] DETAIL:  Failed process was running: INSERT INTO accounts VALUES ('zzzz-secret') /* marker_dml */",
      ].join("\n"),
    )!;
    expect(dml.restarts[0]!.verdict).toBe("crash_start_unseen");
    expect(dml.restarts[0]!.crash).toMatchObject({ kind: "backend", command: null, signal: 9 });
    const json = JSON.stringify(dml);
    for (const leak of ["INSERT", "accounts", "zzzz-secret", "marker_dml"])
      expect(json).not.toContain(leak);
  });

  test("exit codes 0 and 1 alone still make no summary", () => {
    expect(
      parseRestartLog(
        '2026-12-03 06:00:00.000 UTC [1] LOG:  background worker "w" (PID 77) exited with exit code 1',
      ),
    ).toBeNull();
  });

  test("chunks joined newest-first still pair each crash with its own start", () => {
    const s = parseRestartLog([...nextDay(SEGV_CHECKPOINTER), ...SEGV_WALSENDER].join("\n"))!;
    expect(s.restarts.map((r) => r.crash?.kind)).toEqual(["walsender", "checkpointer process"]);
  });

  test("crashAttribution words the signal, the process and the command, and nothing else", () => {
    const s = parseRestartLog([...SEGV_WALSENDER, ...nextDay(KILL9_BACKEND)].join("\n"))!;
    const text = crashAttribution(s.restarts);
    expect(text).toContain(
      "signal 11 (Segmentation fault) in a walsender, last reported command START_REPLICATION",
    );
    expect(text).toContain("signal 9 (Killed) in a backend");
    // SIGKILL is the OOM killer's signal but also kill -9's: say so, assert neither.
    expect(text).toContain("OOM killer");
    expect(text).toContain("any sender");
    expect(text).not.toContain("caused by");
  });

  test("crashAttribution is empty when no restart has a logged cause", () => {
    expect(crashAttribution(parseRestartLog(CRASH.join("\n"))!.restarts)).toBe("");
  });
});
