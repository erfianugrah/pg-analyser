/**
 * Lost or pending configuration (work-pg-analyser#56): the running server and
 * its configuration files disagree, or the files no longer say what sized the
 * instance. Three findings from two planes:
 *
 *   QUERIES.configState (both tiers): pg_settings rows that are pending_restart
 *     or in SIZED_PARAMS, with source / boot_val / context. pending_restart is
 *     visible to every role (guc_funcs.c fills it unconditionally); sourcefile
 *     is masked below pg_read_all_settings, which this module does not use.
 *   QUERIES.fileSettings (superuser tier, gated like hbaRules): pg_file_settings
 *     rows that carry an error or belong to a pending parameter. The view is
 *     superuser-only by default (docs, view-pg-file-settings).
 *
 * What Postgres does (guc.c ProcessConfigFileInternal, REL_17_STABLE, and
 * reproduced on postgres:17-alpine 17.11 / postgres:15):
 *   - A parameter removed from every file reverts to boot_val on reload when it
 *     can change at runtime (source becomes 'default'). One that only applies at
 *     server start keeps its running value, gets pending_restart = true and a
 *     pg_file_settings row with a NULL name and the error 'parameter "X" cannot
 *     be changed without restarting the server'. So after an include file is
 *     emptied and the server reloaded, work_mem and effective_cache_size read as
 *     stock while shared_buffers still reads sized, until the next restart loads
 *     the stock values too.
 *   - A syntax error, an unrecognized parameter name or an include file that
 *     cannot be opened aborts the load before anything is applied ("no changes
 *     were applied"): the previous values stay. A single invalid value skips
 *     that setting only ("unaffected changes were applied"). Either way the
 *     same files make a postmaster start fail ("any error is fatal", checked
 *     with postgres -C on 17.11).
 *   - pg_file_settings marks a postmaster-context entry that differs from the
 *     running value 'setting could not be applied'. That is the pending restart
 *     again, not a broken file, so those rows are matched to pending_restart and
 *     left out of the error finding. applied = false with no error is an entry a
 *     later one overrides (docs), never an error.
 *
 * Rules here report signals only. A pending restart does not say who edited
 * the files; stock values do not say whether a file was lost or never written.
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

/**
 * Parameters a provider (or a DBA) typically sizes to the instance. The planner
 * and memory settings the lost-file cases reverted, plus the parallel limits.
 * shared_buffers and max_connections are the postmaster-context pair a restart
 * would also reset; they are read for the RAM estimate and the pending card, not
 * counted as "at stock" (their stock value is what initdb writes anyway).
 */
export const SIZED_PARAMS = [
  "shared_buffers",
  "max_connections",
  "max_worker_processes",
  "effective_cache_size",
  "work_mem",
  "maintenance_work_mem",
  "max_wal_size",
  "random_page_cost",
  "checkpoint_completion_target",
  "max_parallel_workers_per_gather",
  "max_parallel_workers",
  "max_parallel_maintenance_workers",
] as const;

/** Counted by config_sized_params_default (everything sized except the RAM anchor and max_connections). */
const COUNTED = SIZED_PARAMS.filter((n) => n !== "shared_buffers" && n !== "max_connections");

/**
 * Memory and connection capacity: a pending change that lowers one of these
 * makes the next restart start with less than the instance runs on, so the
 * pending card goes MED. Ordered by weight; the title lists them in this order.
 */
const CAPACITY = [
  "shared_buffers",
  "max_connections",
  "wal_buffers",
  "max_worker_processes",
  "max_locks_per_transaction",
  "max_prepared_transactions",
] as const;

/** shared_buffers ~= 25% of RAM, the estimate findings.ts uses elsewhere. */
const RAM_PER_SHARED_BUFFERS = 4;

const BYTES: Record<string, number> = {
  B: 1,
  kB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
  TB: 1024 ** 4,
  "8kB": 8 * 1024,
  "16kB": 16 * 1024,
  "32kB": 32 * 1024,
};

const str = (v: unknown): string => (v == null ? "" : String(v));
const lower = (v: unknown): string => str(v).toLowerCase();

/**
 * A GUC value as a comparable number: bytes for a memory parameter (a suffix
 * is honoured, a bare number is in the parameter's own unit, as the docs say),
 * the plain number for an integer or real parameter. null when it cannot be
 * compared: not a number, negative (wal_buffers -1 means auto), or a suffix on
 * a parameter with no memory unit (a time value, say).
 */
export function parseGucValue(raw: unknown, unit: unknown): number | null {
  if (raw == null) return null;
  const m = /^\s*'?\s*(-?\d+(?:\.\d+)?)\s*([A-Za-z]*)\s*'?\s*$/.exec(String(raw));
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0) return null;
  const suffix = m[2] ?? "";
  const memUnit = BYTES[str(unit)];
  if (suffix === "") return memUnit != null ? n * memUnit : n;
  if (memUnit == null) return null;
  const mult = BYTES[suffix];
  return mult != null ? n * mult : null;
}

/** 4294967296 -> "4GB"; keeps the largest unit that divides evenly. */
function fmtBytes(b: number): string {
  for (const [u, m] of [
    ["TB", 1024 ** 4],
    ["GB", 1024 ** 3],
    ["MB", 1024 ** 2],
    ["kB", 1024],
  ] as const) {
    if (b >= m && b % m === 0) return `${b / m}${u}`;
  }
  return `${b}B`;
}

/** A value for display: memory parameters in their natural unit, others verbatim. */
function fmtValue(raw: unknown, unit: unknown): string {
  const n = BYTES[str(unit)] != null ? parseGucValue(raw, unit) : null;
  return n != null ? fmtBytes(n) : str(raw);
}

const sameValue = (setting: unknown, boot: unknown, unit: unknown): boolean => {
  const a = parseGucValue(setting, unit);
  const b = parseGucValue(boot, unit);
  return a != null && b != null ? a === b : str(setting) === str(boot);
};

const bytesGb = (b: number): string => `${(b / 1024 ** 3).toFixed(1)} GB`;

const rowsOf = (a: Analysis, key: "configState" | "fileSettings"): SqlRow[] =>
  ((a.sql as Record<string, unknown>)[key] as SqlRow[] | undefined) ?? [];

// ---------------------------------------------------------------------------
// pending restart

type Direction = "lower" | "higher" | "same" | "unknown";
type Pending = {
  name: string;
  running: string;
  unit: unknown;
  /** What the files will give the next start, formatted; null when unreadable. */
  next: string | null;
  where: string;
  removed: boolean;
  dir: Direction;
  boot: string;
};

const placeOf = (r: SqlRow): string =>
  r.file != null && str(r.file) !== ""
    ? `${str(r.file)}${r.line != null ? ` line ${str(r.line)}` : ""}`
    : "";

/** The files' answer for one pending parameter: the last entry in processing order wins. */
function nextValue(
  p: SqlRow,
  files: SqlRow[],
): { raw: string; where: string; removed: boolean } | null {
  const name = lower(p.name);
  const entries = files
    .filter((f) => f.name != null && lower(f.name) === name)
    .sort((x, y) => Number(x.seqno ?? 0) - Number(y.seqno ?? 0));
  const last = entries[entries.length - 1];
  if (last && last.setting != null) {
    return { raw: str(last.setting), where: placeOf(last), removed: false };
  }
  // Removed from every file: guc.c records this row and the next start uses boot_val.
  const gone = files.some(
    (f) =>
      f.name == null &&
      lower(f.error).includes(`parameter "${name}" cannot be changed without restarting`),
  );
  return gone ? { raw: str(p.boot_val), where: "", removed: true } : null;
}

const capIndex = (n: string): number => {
  const i = (CAPACITY as readonly string[]).indexOf(n);
  return i < 0 ? CAPACITY.length : i;
};

export function pendingRestartFinding(a: Analysis): Finding | null {
  const state = rowsOf(a, "configState");
  const files = rowsOf(a, "fileSettings");
  const pending = state.filter((r) => r.pending_restart === true || r.pending_restart === "t");
  if (pending.length === 0) return null;

  const items: Pending[] = pending
    .map((p): Pending => {
      const next = nextValue(p, files);
      const running = parseGucValue(p.setting, p.unit);
      const target = next ? parseGucValue(next.raw, p.unit) : null;
      const dir: Direction =
        running == null || target == null
          ? "unknown"
          : target < running
            ? "lower"
            : target > running
              ? "higher"
              : "same";
      return {
        name: str(p.name),
        running: fmtValue(p.setting, p.unit),
        unit: p.unit,
        next: next ? fmtValue(next.raw, p.unit) : null,
        where: next?.where ?? "",
        removed: next?.removed ?? false,
        dir,
        boot: fmtValue(p.boot_val, p.unit),
      };
    })
    .sort((x, y) => capIndex(x.name) - capIndex(y.name) || x.name.localeCompare(y.name));

  const lowered = items.filter((i) => i.dir === "lower" && capIndex(i.name) < CAPACITY.length);
  const severity = lowered.length > 0 ? "med" : "low";
  const shown = items.slice(0, 8);
  const lines = shown.map((i) => {
    if (i.next == null) {
      return `${i.name}: running ${i.running}, the files' value is not readable here`;
    }
    if (i.removed) {
      return `${i.name}: running ${i.running}, no longer set in any file, so the next start uses the stock value ${i.next}${i.dir === "unknown" ? "" : `, ${i.dir}`}`;
    }
    return `${i.name}: running ${i.running}, the files hold ${i.next}${i.where ? ` (${i.where})` : ""}${i.dir === "unknown" || i.dir === "same" ? "" : `, ${i.dir}`}`;
  });
  const unreadable = items.some((i) => i.next == null);
  const evidence = [
    `${lines.join("; ")}${items.length > shown.length ? `; ${items.length - shown.length} more` : ""}.`,
    "pg_settings.pending_restart is true when a reload found a changed value in the configuration files for a parameter that only takes effect at server start; the running value stays until the next restart, which loads what the files hold. It does not say who changed the files or whether the change was intended.",
    unreadable
      ? "What the files hold is read from pg_file_settings, which only a superuser can read by default, so this run could not compare it with the running value; the direction of the change is unknown."
      : null,
  ]
    .filter(Boolean)
    .join(" ");

  const names = items.map((i) => i.name);
  const titleNames =
    names.length > 4 ? `${names.slice(0, 4).join(", ")} +${names.length - 4}` : names.join(", ");
  const drop =
    lowered.length > 0
      ? ` (next restart lowers ${lowered
          .slice(0, 3)
          .map((i) => `${i.name} (${i.running} -> ${i.next})`)
          .join(", ")})`
      : "";
  return {
    severity,
    category: "Capacity",
    title: `Restart pending for ${titleNames}${drop}`,
    anchor: "#configstate",
    evidence,
    ...meta("config_pending_restart"),
  };
}

// ---------------------------------------------------------------------------
// file errors

const VALUE_ERROR = "setting could not be applied";
const RESTART_ERROR = "cannot be changed without restarting the server";
const MAX_ERRORS = 5;

export function configFileErrorFinding(a: Analysis): Finding | null {
  const state = rowsOf(a, "configState");
  const files = rowsOf(a, "fileSettings");
  const pendingNames = new Set(
    state
      .filter((r) => r.pending_restart === true || r.pending_restart === "t")
      .map((r) => lower(r.name)),
  );
  const errors = files
    .filter((f) => f.error != null && str(f.error) !== "")
    .filter((f) => {
      const err = str(f.error);
      if (err.includes(RESTART_ERROR)) return false; // a pending restart, reported there
      if (err === VALUE_ERROR && f.name != null && pendingNames.has(lower(f.name))) return false;
      return true;
    })
    .sort((x, y) => Number(x.seqno ?? 0) - Number(y.seqno ?? 0));
  if (errors.length === 0) return null;

  const fileLevel = errors.filter((e) => str(e.error) !== VALUE_ERROR);
  const severity = fileLevel.length > 0 ? "med" : "low";
  const lines = errors.slice(0, MAX_ERRORS).map((e) => {
    const place = placeOf(e);
    const assign =
      e.name != null && str(e.name) !== ""
        ? `${str(e.name)} = ${str(e.setting)} - ${str(e.error)}`
        : str(e.error);
    return place ? `${place}: ${assign}` : assign;
  });
  const consequences = [
    fileLevel.length > 0
      ? "A syntax error, an unrecognized parameter name or an include file that cannot be opened stops the load before anything is applied: on a reload no change from any configuration file is applied and the previous values stay in place, including edits made elsewhere."
      : null,
    errors.some((e) => str(e.error) === VALUE_ERROR)
      ? "An invalid value is skipped on reload: that parameter keeps its previous value and the other changes were applied."
      : null,
    "The same files make the server refuse to start (during startup any error in them is fatal), so the next restart fails until they are fixed.",
  ]
    .filter(Boolean)
    .join(" ");
  const first = errors.slice(0, 2).map((e) => {
    const place = placeOf(e);
    const what = fileLevel.includes(e) ? str(e.error) : str(e.name);
    return place ? `${place} (${what})` : what;
  });
  return {
    severity,
    category: "Capacity",
    title: `Configuration files have ${errors.length} error${errors.length === 1 ? "" : "s"}: ${first.join(", ")}${errors.length > 2 ? ` +${errors.length - 2} more` : ""}`,
    anchor: "#configstate",
    evidence: `${lines.join("; ")}${errors.length > MAX_ERRORS ? `; ${errors.length - MAX_ERRORS} more` : ""}. ${consequences} pg_file_settings reports the current contents of the files, not what was last applied.`,
    ...meta("config_file_errors"),
  };
}

// ---------------------------------------------------------------------------
// sized parameters at stock values

export function sizedDefaultsFinding(a: Analysis): Finding | null {
  const state = rowsOf(a, "configState");
  const sb = state.find((r) => str(r.name) === "shared_buffers");
  const sbBytes = sb ? parseGucValue(sb.setting, sb.unit) : null;
  if (sbBytes == null) return null;
  const ram = sbBytes * RAM_PER_SHARED_BUFFERS;
  if (ram < THRESHOLDS.sizedDefaultsMinRamGb * 1024 ** 3) return null;

  const atStock = state
    .filter((r) => (COUNTED as readonly string[]).includes(str(r.name)))
    .filter((r) => r.boot_val != null && sameValue(r.setting, r.boot_val, r.unit))
    .sort((x, y) => str(x.name).localeCompare(str(y.name)));
  if (atStock.length < THRESHOLDS.sizedDefaultsMinParams) return null;

  const listed = atStock.map(
    (r) =>
      `${str(r.name)} ${fmtValue(r.setting, r.unit)} (stock ${fmtValue(r.boot_val, r.unit)}, source ${str(r.source)})`,
  );
  const pendingCapacity = state
    .filter((r) => r.pending_restart === true || r.pending_restart === "t")
    .map((r) => str(r.name))
    .filter((n) => n === "shared_buffers" || n === "max_connections")
    .sort((x, y) => capIndex(x) - capIndex(y));
  const evidence = [
    `Estimated RAM ~${bytesGb(ram)} (shared_buffers ${fmtBytes(sbBytes)} x ${RAM_PER_SHARED_BUFFERS}, the estimate used elsewhere in this report). At their stock value (pg_settings.boot_val): ${listed.join("; ")}.`,
    "Two states fit: the configuration that sized these parameters is no longer being read (a reload resets a parameter that left the files to its stock value, and an emptied or deleted include file does exactly that), or the instance was only ever tuned for shared_buffers. This data cannot tell which one; compare with a sibling instance of the same size or with the provider's sizing for the tier.",
    "Parameters that only apply at server start (shared_buffers, max_connections, max_worker_processes) keep their running values after such a reload, so they can still look sized while the files no longer set them; a restart then loads the stock values.",
    pendingCapacity.length > 0
      ? `${pendingCapacity.join(" and ")} ${pendingCapacity.length === 1 ? "has" : "have"} a pending restart: the files now hold a different value.`
      : null,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    severity: "med",
    category: "Performance",
    title: `${atStock.length} instance-sized parameters are at stock defaults`,
    anchor: "#configstate",
    evidence,
    ...meta("config_sized_params_default"),
  };
}

/** The three findings, for deriveFindings. Each skips on an analysis.json that predates its plane. */
export function configStateFindings(a: Analysis): Finding[] {
  return [pendingRestartFinding(a), configFileErrorFinding(a), sizedDefaultsFinding(a)].filter(
    (f): f is Finding => f != null,
  );
}
