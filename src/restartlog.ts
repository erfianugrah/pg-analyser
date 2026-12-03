/**
 * Pure server-log restart classifier. Pairs each startup line with the stop
 * that preceded it and says how the stop ended - the one record that tells a
 * clean restart from one cut off mid-shutdown, which a cumulative-stats reset
 * cannot (whether a cut-off stop loses the stats depends on the Postgres
 * version: see AGENTS.md 2026-10-01).
 *
 * Stop side (in order): `received {fast|smart|immediate} shutdown request`,
 * `checkpoint starting: shutdown`, `checkpoint complete`, `database system is
 * shut down`. Start side: `database system was shut down at` (clean control
 * file), `database system shutdown was interrupted` / `database system was
 * interrupted` / `database system was not properly shut down` (recovery).
 * Message strings verified on postgres:17.4/17.11/18.6 containers, 2026-10-01.
 *
 * Crash attribution (work-pg-analyser#58): when a child process dies the
 * postmaster logs, in LogChildExit (src/backend/postmaster/postmaster.c, the
 * same text in REL_15_STABLE and REL_17_STABLE),
 *   `<process> (PID n) was terminated by signal N: <strsignal text>`  or
 *   `<process> (PID n) exited with exit code N`
 * and, as the DETAIL of the same record, `Failed process was running: <text>`,
 * the last statement text the process reported (an idle backend reports its
 * previous one; a simple-Query string with several statements is reported
 * whole). Only the first crash of a reinitialisation cycle is logged:
 * HandleChildCrash skips the line while FatalError is set. Exit codes 0 and 1
 * are not crashes (CleanupBackend: "zero (normal) or one (FATAL exit)"), and
 * code 2 is what a backend returns on SIGQUIT (quickdie, postgres.c). A
 * walsender and an autovacuum worker are both logged as "server process"; the
 * reported text tells them apart (a replication command, or an "autovacuum: "
 * prefix). Verified on 17.11 and 15.20 containers: kill -SEGV / -9 / -QUIT of
 * a backend, a walsender (pg_receivewal), an autovacuum worker, a parallel
 * worker and the checkpointer (stderr), plus one csvlog record.
 *
 * A crash line is paired with the start that follows it (CRASH_PAIR_WINDOW_S).
 * One with no start after it in the scanned text (the text ends right after
 * the crash, or the start is in a file that was not read) is still reported,
 * as its own `crash_start_unseen` restart carrying the cause and no startup
 * fields, so a crash is never dropped for want of its restart line
 * (work-pg-analyser#62). Starts are split into separate restarts by a crash
 * line between them or by a repeated startup line, not only by distance:
 * crash loops restart within seconds (work-pg-analyser#62).
 *
 * Format-agnostic like locklog.ts: the regexes match embedded message text, so
 * csvlog and stderr both parse. PRIVACY: only timestamps and enums are kept;
 * from the reported statement text only the first word survives, and only when
 * it is in the closed command sets below (replication commands and utility
 * keywords). No statement text, table name or comment is stored.
 */

export type RestartVerdict =
  /** Stop logged `database system is shut down`, start was clean. */
  | "clean"
  /** Clean start; the stop side is outside the scanned text. */
  | "clean_stop_unseen"
  /** Shutdown checkpoint finished but `is shut down` never logged; clean start. */
  | "stop_cut_off_clean_start"
  /** A shutdown request, then a start that ran crash recovery. */
  | "stop_cut_off_recovered"
  /** Crash recovery with no shutdown request before it. */
  | "crash"
  /** The postmaster logged a child process crash and the scanned text has no
   * startup line after it (the text ends, or the start is in a file that was
   * not read). `at` is the crash line's time; `startup` is null. */
  | "crash_start_unseen";

/** What the postmaster logged about the child process that died just before a restart. */
export type CrashCause = {
  /** UTC time of the postmaster's exit line, "YYYY-MM-DD HH:MM:SS". */
  at: string;
  /** The noun phrase as logged: "server process", "checkpointer process",
   * `background worker "parallel worker"`. */
  process: string;
  /** Signal number and the strsignal() text as logged (null for an exit code,
   * or when the text is not plain ASCII letters). */
  signal: number | null;
  signalName: string | null;
  exitCode: number | null;
  /** "walsender" / "autovacuum worker" when the reported text says so,
   * "backend" for any other "server process", else the logged noun phrase. */
  kind: string;
  /** First word of the reported statement when it is a replication command or
   * utility keyword, upper-cased; otherwise null. */
  command: string | null;
};

export type RestartEvent = {
  /** Startup time, "YYYY-MM-DD HH:MM:SS" as logged (server timezone); for
   * `crash_start_unseen`, the time of the crash line. */
  at: string;
  stopAt: string | null;
  stopMode: "fast" | "smart" | "immediate" | null;
  shutdownCheckpoint: "none" | "started" | "completed";
  shutDownLogged: boolean;
  /** How the start ran; null when no start line was seen (`crash_start_unseen`). */
  startup: "clean" | "recovery" | null;
  verdict: RestartVerdict;
  /** The crash line paired with this start (within CRASH_PAIR_WINDOW_S before
   * it); absent when the log shows none in the scanned text. */
  crash?: CrashCause;
};

export type RestartSummary = {
  /** Restarts found in the scanned text (restarts[] may be capped). */
  total: number;
  /** Newest MAX_RESTARTS, oldest first. */
  restarts: RestartEvent[];
  /** Span (UTC) of every matched line, checkpoint lines included - so a
   * zero-restart result says which hours it actually looked at. */
  coverage: {
    from: string;
    to: string;
    /** Matched lines the span rests on. */
    lines: number;
    /** Contiguous stretches (no gap over SEGMENT_GAP_S), newest MAX_SEGMENTS.
     * from/to alone overstate: rotated files can leave months between them. */
    segments: Array<{ from: string; to: string }>;
  };
};

const MAX_RESTARTS = 20;
/** A gap this long between matched lines splits the coverage. Checkpoint
 * lines come every checkpoint_timeout (300 s default) on a busy server. */
const SEGMENT_GAP_S = 6 * 3600;
const MAX_SEGMENTS = 8;
/** A stop request this long before a startup still pairs with it. */
const STOP_PAIR_WINDOW_S = 30 * 60;
/** Startup lines this close together can belong to one startup, unless a crash
 * line sits between them or a line repeats (see parseRestartLog). */
const STARTUP_GROUP_S = 120;
/** A crash line this long before a start belongs to it. The real gap was 6 ms
 * to 1 s (reinitialisation is immediate); the window only has to cover a slow
 * reaping of children after SIGQUIT. */
const CRASH_PAIR_WINDOW_S = 5 * 60;

// The offset is optional: "UTC" or a numeric "+08" / "-0530" / "+05:30" is
// applied; a named zone other than UTC/GMT ("CEST") is read as UTC.
// simplify: named-zone abbreviations are ambiguous; Supabase logs in UTC.
// Parse real zone offsets if a self-hosted log ever emits local named zones.
const RE_TS =
  /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:\s*(UTC|GMT|[+-]\d{2}(?::?\d{2})?)\b)?/;
const RE_STOP = /received (fast|smart|immediate) shutdown request/;
const RE_CKPT_START = /checkpoint starting: shutdown/;
const RE_CKPT_DONE = /checkpoint complete:/;
const RE_SHUT_DOWN = /database system is shut down/;
const RE_START_CLEAN = /database system was shut down at/;
// A recovery startup logs "was interrupted" (or "shutdown was interrupted")
// and then "was not properly shut down", once each.
const RE_START_INTERRUPTED =
  /database system shutdown was interrupted|database system was interrupted/;
const RE_START_IMPROPER = /database system was not properly shut down/;
// A child's exit, from LogChildExit. The name is "<words> process" or
// `background worker "<name>"`; the preceding character keeps the lazy name from
// starting inside a log prefix ("UTC [1] LOG:  server process ..." starts at
// "server"; csvlog has the message in its own quoted field).
const RE_CHILD_EXIT =
  /(?:^|[\s",])((?:[A-Za-z][A-Za-z/ ]{0,40}? process)|(?:background worker "[^"\n]{1,64}")) \(PID \d+\) (?:was terminated by signal (\d+)(?:: ([A-Za-z][A-Za-z ]{0,30}))?|exited with exit code (\d+))/;
const RE_FAILED_PROCESS = /Failed process was running: ?(.*)$/;
/** The only statement words kept from "Failed process was running": the
 * replication commands (repl_gram.y, REL_15 and REL_17) and utility keywords.
 * A closed set of command words cannot carry an identifier or a value;
 * anything else, SELECT/INSERT/UPDATE/DELETE included, is dropped. */
const REPLICATION_COMMANDS = new Set([
  "IDENTIFY_SYSTEM",
  "READ_REPLICATION_SLOT",
  "START_REPLICATION",
  "CREATE_REPLICATION_SLOT",
  "DROP_REPLICATION_SLOT",
  "ALTER_REPLICATION_SLOT",
  "TIMELINE_HISTORY",
  "BASE_BACKUP",
  "UPLOAD_MANIFEST",
]);
const UTILITY_KEYWORDS = new Set([
  "VACUUM",
  "ANALYZE",
  "ANALYSE",
  "CREATE",
  "ALTER",
  "DROP",
  "REINDEX",
  "CLUSTER",
  "REPACK",
  "COPY",
  "TRUNCATE",
  "REFRESH",
  "CHECKPOINT",
  "GRANT",
  "REVOKE",
  "LOCK",
  "EXPLAIN",
  "SET",
  "RESET",
  "SHOW",
  "BEGIN",
  "START",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "PREPARE",
  "DEALLOCATE",
  "DECLARE",
  "LISTEN",
  "NOTIFY",
  "UNLISTEN",
  "DISCARD",
  "COMMENT",
  "SECURITY",
  "REASSIGN",
  "IMPORT",
  "LOAD",
  "DO",
  "CALL",
]);

type StartKind = "start_clean" | "start_interrupted" | "start_improper";

type Ev =
  | { kind: "stop"; t: number; ts: string; mode: "fast" | "smart" | "immediate" }
  | {
      kind: "ckpt_start" | "ckpt_done" | "shut_down" | StartKind;
      t: number;
      ts: string;
    };

type ChildExit = { t: number; ts: string; cause: Omit<CrashCause, "at">; reported: boolean };

/** Fold a "Failed process was running" text into the crash it belongs to,
 * keeping the first word only when it is in the closed command sets, and a
 * marker for autovacuum workers ("autovacuum: VACUUM ANALYZE <table>"). */
function applyReported(ev: ChildExit, text: string): void {
  if (ev.reported) return;
  ev.reported = true;
  const trimmed = text.trimStart();
  const word = /^([A-Za-z_]+)(?![A-Za-z_])/.exec(trimmed)?.[1]?.toUpperCase();
  const command =
    word && (REPLICATION_COMMANDS.has(word) || UTILITY_KEYWORDS.has(word)) ? word : null;
  ev.cause.command = command;
  if (ev.cause.process === "server process") {
    ev.cause.kind = /^autovacuum: /.test(trimmed)
      ? "autovacuum worker"
      : command && REPLICATION_COMMANDS.has(command)
        ? "walsender"
        : "backend";
  }
}

export function tOf(date: string, time: string, zone: string | undefined): number | null {
  let off = "Z";
  if (zone && /^[+-]/.test(zone)) {
    const digits = zone.replace(":", "");
    off = `${digits.slice(0, 3)}:${digits.slice(3, 5) || "00"}`;
  }
  const ms = Date.parse(`${date}T${time}${off}`);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

const utc = (t: number) => new Date(t * 1000).toISOString().slice(0, 19).replace("T", " ");

export function parseRestartLog(text: string): RestartSummary | null {
  if (!text) return null;
  const evs: Ev[] = [];
  const crashes: ChildExit[] = [];
  let lastExit: ChildExit | null = null;
  for (const raw of text.split("\n")) {
    const m = RE_TS.exec(raw);
    if (!m) continue;
    const t = tOf(m[1]!, m[2]!, m[3]);
    if (t == null) continue;
    const ts = utc(t);
    // Crash attribution lines are not stop/start events: they count toward
    // coverage only when no start claims them (they are then restarts of
    // their own, below).
    // Cheap substring guards first: the tail path feeds this up to 20 MB of
    // arbitrary log lines, and the lazy name pattern is the costly part.
    const exit = raw.includes("(PID ") ? RE_CHILD_EXIT.exec(raw) : null;
    if (exit) {
      const signal = exit[2] != null ? Number(exit[2]) : null;
      const exitCode = exit[4] != null ? Number(exit[4]) : null;
      lastExit = null;
      // Exit codes 0 and 1 are ordinary exits, not crashes (see the header).
      if (signal != null || (exitCode != null && exitCode > 1)) {
        const proc = exit[1] as string;
        lastExit = {
          t,
          ts,
          reported: false,
          cause: {
            process: proc,
            signal,
            signalName: exit[3] ?? null,
            exitCode,
            kind: proc === "server process" ? "backend" : proc,
            command: null,
          },
        };
        crashes.push(lastExit);
        // csvlog carries the detail as another field of the same record.
        const same = raw.includes("Failed process was running")
          ? RE_FAILED_PROCESS.exec(raw)
          : null;
        if (same) applyReported(lastExit, same[1] ?? "");
      }
      continue;
    }
    const failed = raw.includes("Failed process was running") ? RE_FAILED_PROCESS.exec(raw) : null;
    if (failed) {
      // stderr puts the detail on the next line, with its own timestamp.
      if (lastExit && Math.abs(t - lastExit.t) <= 2) applyReported(lastExit, failed[1] ?? "");
      continue;
    }
    const stop = RE_STOP.exec(raw);
    if (stop) evs.push({ kind: "stop", t, ts, mode: stop[1] as "fast" | "smart" | "immediate" });
    else if (RE_CKPT_START.test(raw)) evs.push({ kind: "ckpt_start", t, ts });
    else if (RE_CKPT_DONE.test(raw)) evs.push({ kind: "ckpt_done", t, ts });
    else if (RE_SHUT_DOWN.test(raw)) evs.push({ kind: "shut_down", t, ts });
    else if (RE_START_CLEAN.test(raw)) evs.push({ kind: "start_clean", t, ts });
    else if (RE_START_INTERRUPTED.test(raw)) evs.push({ kind: "start_interrupted", t, ts });
    else if (RE_START_IMPROPER.test(raw)) evs.push({ kind: "start_improper", t, ts });
  }
  if (evs.length === 0 && crashes.length === 0) return null;
  // collect.ts joins file tails newest-first; restore time order.
  evs.sort((a, b) => a.t - b.t);

  type Stop = {
    t: number;
    ts: string;
    mode: "fast" | "smart" | "immediate";
    ckpt: "none" | "started" | "completed";
    shutDown: boolean;
  };
  let stop: Stop | null = null;
  const out: RestartEvent[] = [];
  // The restart a run of startup lines belongs to: when its first line came,
  // when its latest did, and which startup lines it has already seen.
  let open: { ev: RestartEvent; t: number; last: number; kinds: Set<StartKind> } | null = null;
  crashes.sort((a, b) => a.t - b.t);
  const usedCrash = new Set<ChildExit>();
  const startT = new Map<RestartEvent, number>();

  for (const e of evs) {
    if (e.kind === "stop") {
      stop = { t: e.t, ts: e.ts, mode: e.mode, ckpt: "none", shutDown: false };
      open = null;
    } else if (e.kind === "ckpt_start") {
      if (stop && stop.ckpt === "none") stop.ckpt = "started";
    } else if (e.kind === "ckpt_done") {
      // Only the checkpoint a shutdown started; routine ones are ignored.
      if (stop && stop.ckpt === "started") stop.ckpt = "completed";
    } else if (e.kind === "shut_down") {
      if (stop) stop.shutDown = true;
    } else {
      const recovery = e.kind !== "start_clean";
      // Another line of the same startup, unless the postmaster logged a crash
      // after the previous start line (a new reinitialisation cycle) or this
      // kind of line was already seen in the group (one startup logs each of
      // them once). A crash loop restarts within seconds, so distance alone
      // cannot tell two startups apart.
      const g = open;
      const sameStartup =
        g != null &&
        e.t - g.t <= STARTUP_GROUP_S &&
        !g.kinds.has(e.kind) &&
        !crashes.some((c) => c.t > g.last && c.t <= e.t);
      if (g && sameStartup) {
        // A second startup line of the same startup; recovery wins.
        if (recovery && g.ev.startup === "clean") {
          g.ev.startup = "recovery";
          g.ev.verdict = g.ev.stopMode ? "stop_cut_off_recovered" : "crash";
        }
        g.kinds.add(e.kind);
        g.last = e.t;
        continue;
      }
      const paired = stop && e.t - stop.t <= STOP_PAIR_WINDOW_S ? stop : null;
      const startup = recovery ? "recovery" : "clean";
      const verdict: RestartVerdict = recovery
        ? paired
          ? "stop_cut_off_recovered"
          : "crash"
        : !paired
          ? "clean_stop_unseen"
          : paired.shutDown
            ? "clean"
            : "stop_cut_off_clean_start";
      const ev: RestartEvent = {
        at: e.ts,
        stopAt: paired?.ts ?? null,
        stopMode: paired?.mode ?? null,
        shutdownCheckpoint: paired?.ckpt ?? "none",
        shutDownLogged: paired?.shutDown ?? false,
        startup,
        verdict,
      };
      // The first unclaimed crash line shortly before this start is the one the
      // postmaster logged for the cycle (later exits are not logged).
      const near = crashes.filter(
        (c) => !usedCrash.has(c) && c.t <= e.t && e.t - c.t <= CRASH_PAIR_WINDOW_S,
      );
      if (near[0]) {
        ev.crash = { at: near[0].ts, ...near[0].cause };
        for (const c of near) usedCrash.add(c);
      }
      out.push(ev);
      startT.set(ev, e.t);
      open = { ev, t: e.t, last: e.t, kinds: new Set([e.kind]) };
      stop = null;
    }
  }
  // A crash no start claimed is a restart whose start line was not seen. Its
  // time is the crash line's; startup and stop fields are unknown.
  const unseen = crashes.filter((c) => !usedCrash.has(c));
  for (const c of unseen) {
    const ev: RestartEvent = {
      at: c.ts,
      stopAt: null,
      stopMode: null,
      shutdownCheckpoint: "none",
      shutDownLogged: false,
      startup: null,
      verdict: "crash_start_unseen",
      crash: { at: c.ts, ...c.cause },
    };
    out.push(ev);
    startT.set(ev, c.t);
  }
  if (unseen.length) out.sort((a, b) => (startT.get(a) ?? 0) - (startT.get(b) ?? 0));

  // Coverage rests on the matched lines that became part of the result: every
  // stop/start line, plus the crash lines no start claimed.
  const times = [...evs.map((e) => e.t), ...unseen.map((c) => c.t)].sort((a, b) => a - b);
  const segs: Array<{ from: number; to: number }> = [];
  for (const t of times) {
    const last = segs[segs.length - 1];
    if (last && t - last.to <= SEGMENT_GAP_S) last.to = t;
    else segs.push({ from: t, to: t });
  }
  const coverage = {
    from: utc(times[0] as number),
    to: utc(times[times.length - 1] as number),
    lines: times.length,
    segments: segs.slice(-MAX_SEGMENTS).map((sg) => ({ from: utc(sg.from), to: utc(sg.to) })),
  };
  return { total: out.length, restarts: out.slice(-MAX_RESTARTS), coverage };
}

const MAX_ATTRIBUTED = 5;

/** "a walsender" / "an autovacuum worker" / "the checkpointer process" /
 * `background worker "parallel worker"`. */
function whoText(kind: string): string {
  if (kind === "walsender" || kind === "backend") return `a ${kind}`;
  if (kind === "autovacuum worker") return `an ${kind}`;
  return kind.startsWith("background worker") ? kind : `the ${kind}`;
}

/**
 * Evidence sentence for restart_crash_recovery: which process the postmaster
 * logged as dead before each attributed start, by signal or exit code and by
 * the kind of process. Empty when no restart carries a crash line. Wording
 * stops at what the line says: signal 9 is the OOM killer's signal and
 * kill -9's alike, so the sentence names both and decides neither; the kernel
 * log or the platform's memory events do.
 */
export function crashAttribution(restarts: RestartEvent[]): string {
  const attributed = restarts.filter((r) => r.crash);
  if (attributed.length === 0) return "";
  const { items, notes } = crashDetail(attributed);
  return ` The postmaster also logged the process that died before ${attributed.length === 1 ? "this start" : `${attributed.length} of these starts`}: ${items.join("; ")}. ${COMMAND_NOTE} ${notes.join(" ")}`.trimEnd();
}

/** The process, signal or exit code and command of each crash, plus the notes
 * the signal or exit code calls for. */
function crashDetail(attributed: RestartEvent[]): { items: string[]; notes: string[] } {
  const items = attributed.slice(-MAX_ATTRIBUTED).map((r) => {
    const c = r.crash as CrashCause;
    const how =
      c.signal != null
        ? `signal ${c.signal}${c.signalName ? ` (${c.signalName})` : ""}`
        : `exit code ${c.exitCode}`;
    const cmd = c.command ? `, last reported command ${c.command}` : "";
    return `${c.at}: ${how} in ${whoText(c.kind)}${cmd}`;
  });
  const notes: string[] = [];
  if (attributed.some((r) => r.crash?.signal === 9))
    notes.push(
      "Signal 9 is SIGKILL: the Linux OOM killer sends it (postgres docs, kernel-resources), but any sender produces the same line, so the log line alone does not say which; the kernel log or the platform's memory events do.",
    );
  if (attributed.some((r) => r.crash?.exitCode === 2))
    notes.push(
      "Exit code 2 is what a child's SIGQUIT handler returns (postgres.c quickdie, interrupt.c SignalHandlerForCrashExit), so something sent that process SIGQUIT.",
    );
  return { items, notes };
}

const COMMAND_NOTE =
  "The command is the first word of the process's last reported statement text (an idle backend reports its previous one, and a multi-statement query string is reported whole), kept only when it is a utility or replication command; walsender and autovacuum worker are both logged as 'server process' and told apart by that text.";

/**
 * Evidence sentence for crash lines whose restart is not in the scanned text
 * (verdict crash_start_unseen). It states what the line shows and what the
 * text does not: whether the server restarted or ran crash recovery.
 */
export function unseenCrashEvidence(unseen: RestartEvent[]): string {
  if (unseen.length === 0) return "";
  const { items, notes } = crashDetail(unseen);
  return ` The postmaster logged the process that died, with no 'database system was interrupted' or 'not properly shut down' line after it in the scanned text (the text ends there, or the start is in a file the scan did not read, such as a compressed rotation), so whether the server restarted or ran crash recovery is not shown here: ${items.join("; ")}. ${COMMAND_NOTE} ${notes.join(" ")}`.trimEnd();
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * Title and evidence for restart_crash_recovery. `crash` are starts that ran
 * crash recovery with no shutdown request before them, `unseen` crash lines
 * whose start is not in the text; `tail` (a stats-reset note and the scanned
 * span) is appended by the caller.
 */
export function crashRecoveryCard(
  crash: RestartEvent[],
  unseen: RestartEvent[],
  tail: string,
): { title: string; evidence: string } {
  const unseenTitle = `${plural(unseen.length, "child-process crash", "child-process crashes")} with no restart line after ${unseen.length === 1 ? "it" : "them"}`;
  const title = crash.length
    ? `Postgres ran crash recovery ${plural(crash.length, "time", "times")} with no shutdown request before it in the scanned log${unseen.length ? `, plus ${unseenTitle}` : ""}`
    : `The postmaster logged ${unseenTitle} in the scanned log`;
  const seen = crash.length
    ? `Starts at ${crash
        .slice(-5)
        .map((r) => r.at)
        .join(
          ", ",
        )} logged 'not properly shut down' / 'was interrupted' with no shutdown request in the preceding 30 minutes of the scanned text. Either the server process died (a backend crash, the OOM killer) or the stop was logged in a file older than the scan.${crashAttribution(crash)}`
    : "";
  return {
    title,
    evidence: `${seen}${unseenCrashEvidence(unseen)}${tail}`.trimStart(),
  };
}
