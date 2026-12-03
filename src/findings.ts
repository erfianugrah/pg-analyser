import { appRows, isAppSchema } from "./appschema.ts";
import { bloatRewriteNote, bloatToastNote } from "./bloatnote.ts";
import { collationFinding } from "./collation.ts";
import { configStateFindings } from "./configstate.ts";
import { corruptionLogFindings } from "./corruptionlog.ts";
import { dataApiFindings } from "./dataapi.ts";
import { diskThroughputFinding } from "./diskthroughput.ts";
import { freezeLogFinding, serverVersionNum, wrapWarnRemaining } from "./freezelog.ts";
import { type DocRef, meta, THRESHOLDS } from "./heuristics.ts";
import { clientCacheNote, clientWriteFinding } from "./iostats.ts";
import { lintFix } from "./lints.ts";
import {
  ANALYSER_APP_NAME,
  analyserAppName,
  classifyLockWave,
  type LockWaveEvent,
} from "./locklog.ts";
import { lockTableFindings } from "./locktable.ts";
import {
  autovacuumDisabledFinding,
  notifyQueueFinding,
  overdueAutovacuumOff,
  sessionTimeoutFinding,
} from "./maintsignals.ts";
import { minorsBehind } from "./pgversions.ts";
import { replicaFindings } from "./replicas.ts";
import { crashRecoveryCard } from "./restartlog.ts";
import { referencesOwnTable } from "./rls.ts";
import { roleSignalFindings } from "./rolesignals.ts";
import { rpcSerializationFinding } from "./rpcretry.ts";
import type { Analysis, SqlRow } from "./schemas.ts";
import { rewriteHeadroom, sizeGapFinding } from "./sizegap.ts";
import { multixactSlruFinding } from "./slru.ts";
import {
  fmtWindow,
  ioCaveat,
  parseIntervalDays,
  stmtCaveat,
  stmtWindowDays,
  tableCaveat,
  tableWindow,
} from "./statswindow.ts";
import { timeoutRiskFinding } from "./stmttimeout.ts";
import { tableChurnFinding } from "./tablechurn.ts";

export { parseIntervalDays };

import {
  detectResizes,
  type Point,
  projectDaysTo,
  type ResizeEvent,
  sufficient,
  sustainedFrac,
  trendStat,
} from "./trendstats.ts";

export type Severity = "high" | "med" | "low";
export type Category = "Performance" | "Security" | "Capacity";

/** pitr_absent text for a hosted project, where archive_mode is platform-managed. */
const HOSTED_PITR_ABSENT = {
  remediation:
    "On hosted Supabase, WAL archiving is managed by the platform and is not configurable from the database. Enable the PITR add-on for the project (Database > Backups > Point in Time) if point-in-time recovery is needed, and perform a restore drill. For non-production projects daily backups may be sufficient.",
  howToVerify:
    "Check the project's backups page (or GET /v1/projects/{ref}/database/backups) for pitr_enabled, then perform a restore drill to a chosen point in time.",
  docUrl: "https://supabase.com/docs/guides/platform/backups",
} as const;

export interface Finding {
  severity: Severity;
  category: Category;
  title: string;
  anchor: string;
  /** Heuristic id from src/heuristics.ts, if this finding is catalogued. */
  heuristicId?: string;
  /** One-line copy-pasteable fix guidance (from the heuristic). */
  remediation?: string;
  /** The consequence: business + technical impact (from the heuristic). */
  whyItMatters?: string;
  /** How to confirm the fix worked (from the heuristic). */
  howToVerify?: string;
  /** Concrete SQL/DDL command template for the fix (from the heuristic). */
  sql?: string;
  /** Deep-link into the project's own dashboard (e.g. the Advisor page). */
  dashUrl?: string;
  /** Canonical doc/source URL for the reader and the narrate pass to cite. */
  docUrl?: string;
  /** Supplementary layered references (Postgres mechanism, AWS infra). */
  refs?: DocRef[];
  /** Optional changelog / known-issue URL (documented platform change). */
  changelogUrl?: string;
  /** Optional measured evidence string (e.g. object name + size + %). */
  evidence?: string;
}

/** A confirmed-healthy observation - the "what's looking good" counterweight. */
export interface Positive {
  category: Category;
  title: string;
}

const SEV_RANK: Record<Severity, number> = { high: 0, med: 1, low: 2 };
const CAT_RANK: Record<Category, number> = { Performance: 0, Security: 1, Capacity: 2 };

function sevFromLevel(level: string): Severity {
  if (level === "ERROR") return "high";
  if (level === "WARN") return "med";
  return "low";
}
const worse = (a: string, b: string): string => (sevFromLevel(a) <= sevFromLevel(b) ? a : b);

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// Count only client backends against max_connections: auxiliary processes
// (checkpointer, walwriter, archiver, ...) and background workers are allocated
// their own slots (max_worker_processes / max_wal_senders) and never consume
// max_connections. Fail-open on a missing backend_type so pre-backend_type
// snapshots in the history store are still counted.
const clientBackendCount = (rows: SqlRow[]): number =>
  rows.reduce(
    (s, r) =>
      r.backend_type == null || r.backend_type === "client backend" ? s + num(r.connections) : s,
    0,
  );

// Name the roles carrying a role-scoped GUC override (pg_roles.rolconfig), so a
// cluster-level "X is disabled" finding cannot be over-read as "no role has a
// cap" when roleConfig shows one (e.g. supabase_auth_admin carries
// idle_in_transaction_session_timeout=60s while the cluster default is 0).
const roleOverrideNote = (a: Analysis, guc: string): string | undefined => {
  const hits: string[] = [];
  for (const r of a.sql.roleConfig ?? []) {
    const cfg = (r as { rolconfig?: unknown }).rolconfig;
    if (!Array.isArray(cfg)) continue;
    const found = cfg.find((c) => String(c).toLowerCase().startsWith(`${guc}=`));
    if (found) hits.push(`${String((r as { role?: unknown }).role)} (${String(found)})`);
  }
  return hits.length ? `role overrides: ${hits.join(", ")}` : undefined;
};

/**
 * Present a count derived from a LIMIT-capped SQL result. When the source array
 * hit its cap the count is a FLOOR, not a total, so append "+" - "20" tables
 * reads as "20+" instead of implying there are exactly 20. `rawLen` is the
 * pre-filter array length (truncation happens at the SQL LIMIT, before any
 * schema filter), `shown` is the number actually being reported.
 */
const countCapped = (rawLen: number, shown: number, limit = 20): string =>
  `${shown}${rawLen >= limit ? "+" : ""}`;

function settingsMap(rows: SqlRow[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const r of rows) m.set(String(r.name), String(r.setting));
  return m;
}

// Convert a pg_settings row (setting + unit) to bytes. Memory GUCs carry a unit
// of 'kB' / 'MB' / 'GB' / '8kB' (shared_buffers/effective_cache_size use the
// block size). Returns null when the setting is absent or has no memory unit.
const MEM_UNIT_BYTES: Record<string, number> = {
  B: 1,
  kB: 1024,
  MB: 1024 * 1024,
  GB: 1024 * 1024 * 1024,
  "8kB": 8 * 1024,
  "16kB": 16 * 1024,
  "32kB": 32 * 1024,
};
function gucBytes(rows: SqlRow[], name: string): number | null {
  const r = rows.find((x) => String(x.name) === name);
  if (!r) return null;
  const mult = MEM_UNIT_BYTES[String(r.unit ?? "")];
  if (mult == null) return null;
  const v = Number(r.setting);
  return Number.isFinite(v) ? v * mult : null;
}

// "max_wal_size=4096MB, checkpoint_timeout=300s" from pg_settings, or "" when
// neither was collected - so a "raise max_wal_size" card says what it is now.
function checkpointGucs(rows: SqlRow[]): string {
  return ["max_wal_size", "checkpoint_timeout"]
    .map((n) => rows.find((x) => String(x.name) === n))
    .filter((r): r is SqlRow => r != null)
    .map((r) => `${r.name}=${r.setting}${r.unit ?? ""}`)
    .join(", ");
}

const bytesGb = (b: number): string => `${(b / (1024 * 1024 * 1024)).toFixed(1)} GB`;
const bytesMb = (b: number): string => `${Math.round(b / (1024 * 1024))} MB`;

// Space recoverable without losing data: measured/estimated table bloat +
// droppable unused indexes (app-scoped) + WAL pinned by INACTIVE replication
// slots (reclaimed by dropping the slot). The whole pg_wal dir is NOT counted -
// it is baseline overhead the running server needs. Feeds the disk
// over-provisioning finding's "true footprint" (used minus reclaimable).
function reclaimableDiskBytes(a: Analysis): number {
  const exact = a.sql.bloatExact.reduce((s, r) => s + num(r.reclaimable_bytes), 0);
  const bloat = exact > 0 ? exact : a.sql.bloat.reduce((s, r) => s + num(r.waste_bytes), 0);
  const unusedIdx = appRows(a.sql.indexStats)
    .filter((r) => r.unused === true)
    .reduce((s, r) => s + num(r.index_bytes), 0);
  const slotWal = a.sql.replicationSlots
    .filter((r) => r.active === false)
    .reduce((s, r) => s + num(r.retained_wal_bytes), 0);
  return bloat + unusedIdx + slotWal;
}

/**
 * Over-provisioned volume (downsize candidate): filesystem used well below the
 * provisioned size, with meaningful absolute waste. The disk analogue of
 * cpu_oversized. Reclaimable (bloat + droppable unused indexes + retained slot
 * WAL) refines the "true footprint" the report shows. `note` carries the
 * source-specific context (autoscale/entitlement from the API, or the trend
 * sample the numbers came from).
 */
function oversizedDiskFinding(
  a: Analysis,
  provisionedBytes: number,
  usedBytes: number,
  note: string,
): Finding | null {
  const usedFrac = usedBytes / provisionedBytes;
  const wasteGb = (provisionedBytes - usedBytes) / (1024 * 1024 * 1024);
  if (usedFrac > THRESHOLDS.diskOversizeUsedFrac || wasteGb < THRESHOLDS.diskOversizeMinWasteGb)
    return null;
  const reclaimableBytes = reclaimableDiskBytes(a);
  const footprintGb = Math.max(0, (usedBytes - reclaimableBytes) / (1024 * 1024 * 1024));
  const reclaimNote =
    reclaimableBytes > 0
      ? ` ~${bytesGb(reclaimableBytes)} is reclaimable (bloat, unused indexes, slot-pinned WAL), so the true footprint is ~${footprintGb.toFixed(1)} GB.`
      : "";
  return {
    severity: "low",
    category: "Capacity",
    title: `Disk over-provisioned: ${Math.round(provisionedBytes / (1024 * 1024 * 1024))} GB volume, ${Math.round(usedFrac * 100)}% used (${bytesGb(usedBytes)})`,
    anchor: "#infra",
    evidence: `~${wasteGb.toFixed(0)} GB unused.${reclaimNote}${note}`,
    ...meta("disk_oversized"),
  };
}

/** Provisioned size and used bytes from the latest "Disk size (bytes)" and
 * "Disk used (%)" trend samples, or null when either series is missing. */
function trendDiskVolume(a: Analysis): { sizeBytes: number; usedBytes: number; at: number } | null {
  const last = (title: string) => a.trends.find((s) => s.title === title)?.points.at(-1);
  const size = last("Disk size (bytes)");
  const pct = last("Disk used (%)");
  if (!size || !pct || size.v <= 0) return null;
  return { sizeBytes: size.v, usedBytes: (size.v * pct.v) / 100, at: pct.t };
}

// Leading UPDATE/DELETE target of a normalized statement (schema-qualified or
// not, quoted or not). Anchored so it only matches the statement's own verb.
const WRITE_RX =
  /^\s*(update|delete)\s+(?:from\s+)?((?:"[^"]+"|[a-zA-Z0-9_]+)(?:\.(?:"[^"]+"|[a-zA-Z0-9_]+))?)/i;

/**
 * Map each table to the UPDATE/DELETE call volume targeting it, deduped by
 * queryid across the query planes. Lets a bloat / dead-tuple finding name the
 * likely CHURN SOURCE (e.g. a hot counter UPDATE driving a table's bloat) that
 * the independent finding cards otherwise leave unconnected. Keyed by the bare
 * table name (last identifier segment) so it matches a schema.table bloat row.
 */
function writeTargets(a: Analysis): Map<string, { calls: number; kind: string }> {
  const map = new Map<string, { calls: number; kind: string }>();
  const seen = new Set<string>();
  for (const r of [...a.sql.topByCalls, ...a.sql.topStatements, ...a.sql.queryIoStats]) {
    const q = String(r.query ?? "");
    const id = String(r.queryid ?? q);
    if (seen.has(id)) continue;
    seen.add(id);
    const m = WRITE_RX.exec(q);
    if (!m?.[1] || !m[2]) continue;
    const table = m[2].replaceAll('"', "").split(".").pop() ?? "";
    if (!table) continue;
    const cur = map.get(table) ?? { calls: 0, kind: m[1].toUpperCase() };
    cur.calls += num(r.calls);
    map.set(table, cur);
  }
  return map;
}

/**
 * Advisor lints whose signal is COUNTER-derived (pg_stat_user_indexes.idx_scan
 * etc.) and therefore only trustworthy over a full stats window - the same
 * short-window caveat the native SQL findings carry must reach these
 * authoritative advisor cards too (the SQL fallback is suppressed when the
 * advisor fires, so without this the caveat would vanish on the card that wins).
 */
const COUNTER_DERIVED_ADVISOR_LINTS = new Set(["unused_index"]);

function groupAdvisors(
  list: Analysis["advisors"]["performance"],
  category: Category,
  anchor: string,
  ref: string | undefined,
  winCaveat: string | null = null,
  notes: ReadonlyMap<string, string> = new Map(),
): Finding[] {
  const byTitle = new Map<
    string,
    { name: string; level: string; count: number; description?: string; remediation?: string }
  >();
  for (const a of list) {
    const g = byTitle.get(a.title) ?? {
      name: a.name,
      level: a.level,
      count: 0,
      description: a.description,
      remediation: a.remediation ?? undefined,
    };
    g.count += 1;
    g.level = worse(g.level, a.level);
    byTitle.set(a.title, g);
  }
  // Deep-link into the project's own Advisor page (the '_' project redirects to
  // the active project in their session when the ref is unknown).
  const page = category === "Security" ? "security" : "performance";
  const dashUrl = `https://supabase.com/dashboard/project/${ref ?? "_"}/advisors/${page}`;
  const base = meta(category === "Security" ? "advisor_security" : "advisor_performance");
  return [...byTitle].map(([title, g]) => {
    // One-stop-shop: the per-lint catalog gives a plain-English title + concrete
    // fix + SQL + verify. Fall back to the lint's own text when uncatalogued.
    const fix = lintFix(g.name);
    // What's happening: the lint's own description + the affected-object scale.
    // Splinter text backslash-escapes quotes/backticks for markdown; unescape so
    // it doesn't render as literal \'role\'.
    const descRaw = g.description?.replace(/\\(['"`])/g, "$1")?.trim();
    // Splinter descriptions don't always end with punctuation; terminate the
    // sentence so it doesn't run into the object-count ("...for each row Affects
    // 8 objects" -> "...for each row. Affects 8 objects.").
    const desc = descRaw ? (/[.!?]$/.test(descRaw) ? descRaw : `${descRaw}.`) : "";
    const scale = g.count > 1 ? `Affects ${g.count} objects.` : "";
    const caveat = winCaveat && COUNTER_DERIVED_ADVISOR_LINTS.has(g.name) ? winCaveat : "";
    const evidence =
      [desc, scale, caveat, notes.get(g.name)].filter(Boolean).join(" ") || undefined;
    return {
      // A short stats window caps a counter-derived lint at low.
      severity: caveat ? "low" : sevFromLevel(g.level),
      category,
      title: fix?.plainTitle ?? (g.count > 1 ? `${title} (${g.count}x)` : title),
      anchor,
      evidence,
      dashUrl,
      ...base,
      whyItMatters: fix?.whyItMatters ?? base.whyItMatters,
      remediation: fix?.whatToDo ?? base.remediation,
      sql: fix?.sql,
      howToVerify: fix?.howToVerify ?? base.howToVerify,
      docUrl: g.remediation ?? base.docUrl,
      changelogUrl: fix?.changelogUrl ?? base.changelogUrl,
    };
  });
}

/**
 * Start (epoch s) of the current compute size: the first point at the latest
 * implied max_connections (DB connections / Connection ceiling %). Supabase
 * sets max_connections per compute size (docs compute-and-disk table: Small
 * 90, Medium 120, Large 160, XL 240, ...), so a step of more than 10% marks a
 * resize. null when either series is missing or no step was seen.
 */
export function lastComputeChange(
  conns: ReadonlyArray<{ t: number; v: number }>,
  ceiling: ReadonlyArray<{ t: number; v: number }>,
): number | null {
  const pct = new Map(ceiling.map((p) => [p.t, p.v]));
  let prev: number | null = null;
  let since: number | null = null;
  for (const p of [...conns].sort((x, y) => x.t - y.t)) {
    const c = pct.get(p.t);
    if (!c || !p.v) continue;
    const max = p.v / (c / 100);
    if (prev != null && Math.abs(max - prev) / prev > 0.1) since = p.t;
    prev = max;
  }
  return since;
}

/** Splinter lints that gate only on prosecdef + EXECUTE for an API role. */
const SECDEF_EXEC_LINTS = new Set([
  "anon_security_definer_function_executable",
  "authenticated_security_definer_function_executable",
]);

/**
 * Security advisor cards, minus trigger functions in the two SECURITY DEFINER
 * exec lints: those lints (upstream too, checked 2026-11-09) count any
 * SECURITY DEFINER function the role can EXECUTE, but a trigger function
 * cannot be called over RPC, so it is not the exposure the card describes.
 * The dropped count is named in the card's evidence; a lint made only of
 * trigger functions produces no card.
 */
function securityAdvisorFindings(a: Analysis): Finding[] {
  const triggers = new Set((a.sql.secdefTriggerFns ?? []).map((r) => `\`${String(r.fn)}\``));
  const dropped = new Map<string, number>();
  const kept = a.advisors.security.filter((l) => {
    const isTrigger =
      SECDEF_EXEC_LINTS.has(l.name) &&
      [...triggers].some((t) => String(l.detail ?? "").includes(t));
    if (isTrigger) dropped.set(l.name, (dropped.get(l.name) ?? 0) + 1);
    return !isTrigger;
  });
  const notes = new Map(
    [...dropped].map(([name, n]) => [
      name,
      `${n} trigger function${n === 1 ? "" : "s"} not counted (a trigger function cannot be called over RPC).`,
    ]),
  );
  return groupAdvisors(kept, "Security", "#adv-sec", a.meta.ref, null, notes);
}

/**
 * Security-config findings from the auth / network / SSL Management planes.
 * Unlike the advisor passthrough, these are pg-analyser-ORIGINAL Security checks.
 * a.security is null in no-PAT mode (no Management API) - nothing is asserted
 * then. Each sub-plane is independently nullable, so a single 403 (e.g. a
 * beta-gated endpoint) skips just its checks. Fields are optional at the schema
 * boundary, so a check only fires when the value was actually present.
 */
/**
 * Static GUC-tuning findings derived from pgSettings (both modes). Each is a
 * deterministic sanity check on a server setting; the values come from the
 * pg_settings snapshot, so no live workload is required.
 */
export function configTuningFindings(a: Analysis): Finding[] {
  const out: Finding[] = [];
  const rows = a.sql.pgSettings;
  if (rows.length === 0) return out;
  const set = settingsMap(rows);
  const anchor = "#infra";

  // work_mem blast radius: worst-case per-backend memory (work_mem x
  // max_connections x parallel workers) vs RAM estimated from shared_buffers
  // (Supabase provisions shared_buffers ~= 25% of RAM). Flag when the worst
  // case could exceed RAM - a broad OOM risk from a high global work_mem.
  const workMem = gucBytes(rows, "work_mem");
  const sharedBuffers = gucBytes(rows, "shared_buffers");
  const maxConn = num(set.get("max_connections"));
  if (workMem != null && sharedBuffers != null && sharedBuffers > 0 && maxConn > 0) {
    const estRam = sharedBuffers * 4; // shared_buffers ~= 25% of RAM
    const parallel = Math.max(1, num(set.get("max_parallel_workers_per_gather")) || 1) + 1;
    const worstCase = workMem * maxConn * parallel;
    if (worstCase >= estRam * THRESHOLDS.workMemBlastFrac) {
      // max_connections is often a platform default sized for the instance,
      // so the ceiling alone is a configuration fact, not exposure. Grade on
      // the observed peak (snapshot client backends, or the connections trend
      // peak when present); with neither, keep the ceiling grade.
      const trendPeak = (a.trends.find((t) => t.title === "DB connections")?.points ?? []).reduce(
        (m, p) => Math.max(m, p.v),
        0,
      );
      const observed = Math.max(clientBackendCount(a.sql.connections), Math.round(trendPeak));
      const observedWorst = workMem * observed * parallel;
      const exposed = observed === 0 || observedWorst >= estRam * THRESHOLDS.workMemBlastFrac;
      out.push({
        severity: exposed ? "med" : "low",
        category: "Capacity",
        title: exposed
          ? `work_mem worst case (~${bytesGb(worstCase)}) can exceed estimated RAM (~${bytesGb(estRam)})`
          : `work_mem worst case exceeds estimated RAM only at the configured max_connections (${maxConn})`,
        anchor,
        evidence: `work_mem ${set.get("work_mem")}kB x max_connections ${maxConn} x ~${parallel} ops = ~${bytesGb(worstCase)} vs ~${bytesGb(estRam)} RAM (estimated from shared_buffers).${observed > 0 ? ` Observed peak ${observed} connections -> ~${bytesGb(observedWorst)}.` : ""}`,
        ...meta("work_mem_blast"),
      });
    }
  }

  // NOTE: statement_timeout=0 and idle_in_transaction_session_timeout=0 are
  // already handled by dedicated findings (statement_timeout_off /
  // idle_in_txn_timeout_off) elsewhere in deriveFindings - not re-checked here.
  // lock_timeout=0 is intentionally never flagged (a cluster-wide lock_timeout
  // cancels legitimate waits; 0 is the sane global default).

  // maintenance_work_mem too low - RAM-RELATIVE. Supabase auto-scales this with
  // the compute tier (verified: 32MB on a Nano, 64MB on a Micro), so a small
  // absolute value on a small instance is correct, not low. Only flag when it
  // is a tiny fraction of estimated RAM AND the instance is large enough that a
  // bigger value would genuinely help - i.e. the platform tuning is lagging or
  // a custom override set it too low. RAM estimated from shared_buffers (~25%).
  const maintMem = gucBytes(rows, "maintenance_work_mem");
  const sbForMaint = gucBytes(rows, "shared_buffers");
  const estRamForMaint = sbForMaint != null ? sbForMaint * 4 : null;
  if (
    maintMem != null &&
    maintMem < THRESHOLDS.maintWorkMemOkMb * 1024 * 1024 &&
    estRamForMaint != null &&
    estRamForMaint >= THRESHOLDS.maintWorkMemMinRamGb * 1024 * 1024 * 1024 &&
    maintMem / estRamForMaint < THRESHOLDS.maintWorkMemMinFrac
  ) {
    out.push({
      severity: "low",
      category: "Capacity",
      title: `maintenance_work_mem is low for this instance (${Math.round(maintMem / 1024 / 1024)}MB on ~${Math.round(estRamForMaint / 1024 / 1024 / 1024)}GB RAM)`,
      anchor,
      ...meta("maintenance_work_mem_low"),
    });
  }

  // checkpoint_completion_target too low (spiky checkpoint I/O).
  const cct = Number(set.get("checkpoint_completion_target"));
  if (Number.isFinite(cct) && cct > 0 && cct < THRESHOLDS.checkpointCompletionMin) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `checkpoint_completion_target is ${cct} (Postgres default and recommended: 0.9)`,
      anchor,
      ...meta("checkpoint_completion_low"),
    });
  }

  // track_io_timing off (blinds I/O attribution).
  if (set.get("track_io_timing") === "off") {
    out.push({
      severity: "low",
      category: "Performance",
      title: "track_io_timing is off (no per-query I/O timing)",
      anchor,
      ...meta("track_io_timing_off"),
    });
  }

  // autovacuum freeze tuning: either autovacuum is off (nothing will ever freeze)
  // or freeze_max_age is too high (freeze waits too long before starting).
  const autovac = set.get("autovacuum");
  const freezeMaxAge = num(set.get("autovacuum_freeze_max_age"));
  if (autovac === "off") {
    out.push({
      severity: "high",
      category: "Capacity",
      title:
        "autovacuum is off - tables will never be frozen, transaction-ID wraparound is inevitable",
      anchor,
      ...meta("autovacuum_freeze_tuning"),
    });
  } else if (freezeMaxAge != null && freezeMaxAge > THRESHOLDS.freezeBlockedAge) {
    out.push({
      severity: "med",
      category: "Capacity",
      title: `autovacuum_freeze_max_age is ${freezeMaxAge} (above the ${THRESHOLDS.freezeBlockedAge} default) - tables age before freeze autovacuum starts`,
      anchor,
      ...meta("autovacuum_freeze_tuning"),
    });
  }

  return out;
}

/**
 * Retrospective lock-wave findings (lock_wave) from the parsed server-log
 * summary. classifyLockWave picks the worst 10-minute window; a deadlock line
 * always earns at least a MED. The evidence header states the ACTUAL scanned
 * coverage window (rotation may keep hours, not days) so a quiet result is
 * honestly scoped.
 */
/** pg_stat_checkpointer.stats_reset as epoch seconds, or null. */
function checkpointerResetAt(a: Analysis): number | null {
  const raw = a.sql.checkpointer[0]?.stats_reset;
  if (raw == null) return null;
  // Postgres prints a whole-hour offset as a bare "+00"/"+09", which
  // Date.parse rejects (NaN) without the ":00". Anchored after the time so
  // a date-only string ("2026-08-01") is left for Date.parse as-is.
  const iso = String(raw)
    .replace(" ", "T")
    .replace(/(\d{2}:\d{2}(?:\.\d+)?[+-]\d{2})$/, "$1:00");
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

/**
 * Restart history (restartlog.ts): how each restart in the scanned log tails
 * stopped. The log says whether the stop finished (`database system is shut
 * down`) and whether the next start ran crash recovery; it cannot say who or
 * what stopped the server, so the titles name the signal only. A stats_reset
 * within 10 minutes of a restart is named next to it, since a cut-off stop
 * is the usual reason the cumulative stats were lost (version-dependent:
 * AGENTS.md 2026-10-01).
 */
/** "2026-09-28 05:00 to 2026-10-01 09:19 UTC, in 200 MB of 3 uncompressed
 * log file(s)" - the span the restart scan actually covered, so neither a
 * card nor an empty result claims more history than was read. */
export function restartScanSpan(rl: NonNullable<Analysis["sql"]["restartLog"]>): string {
  const c = rl.coverage;
  if (!c) return "the scanned log text";
  // Rotated files can leave months between the first and last line, so one
  // from-to span would claim them all. Lead with the newest contiguous
  // stretch and summarise the older fragments (measured: 8 stretches on one
  // project, most of them single lines, which made a list unreadable).
  const segs = c.segments?.length ? c.segments : [{ from: c.from, to: c.to }];
  const newest = segs[segs.length - 1] as { from: string; to: string };
  const span =
    segs.length > 1
      ? `${newest.from.slice(0, 16)} to ${newest.to.slice(0, 16)} UTC continuously, plus ${segs.length - 1} earlier fragment(s) back to ${(segs[0] as { from: string }).from.slice(0, 10)}`
      : `${newest.from.slice(0, 16)} to ${newest.to.slice(0, 16)} UTC`;
  const read =
    c.bytesScanned != null && c.files != null
      ? `, in ${c.bytesScanned >= 1e6 ? `${Math.round(c.bytesScanned / 1e6)} MB` : `${Math.max(1, Math.round(c.bytesScanned / 1e3))} KB`} of ${c.files} ${c.method === "tail" ? "log file tail(s)" : "uncompressed log file(s)"}${c.truncated ? " (scan budget reached; older text not read)" : ""}`
      : "";
  return `${span}${read}`;
}

export function restartLogFindings(a: Analysis): Finding[] {
  const rl = a.sql.restartLog;
  if (!rl || rl.restarts.length === 0) return [];
  const out: Finding[] = [];
  const scanned = ` Log lines seen ${restartScanSpan(rl)}; restarts outside that span and in compressed rotations are not counted.`;
  const resetAt = checkpointerResetAt(a);
  const resetNote = (() => {
    if (resetAt == null) return "";
    const hit = rl.restarts.find((r) => {
      const t = Date.parse(`${r.at.replace(" ", "T")}Z`) / 1000;
      return Number.isFinite(t) && Math.abs(t - resetAt) <= 600;
    });
    return hit
      ? ` pg_stat_checkpointer.stats_reset (${a.sql.checkpointer[0]?.stats_reset}) lines up with the ${hit.at} restart.`
      : "";
  })();
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

  const cut = rl.restarts.filter((r) => r.verdict === "stop_cut_off_recovered");
  const half = rl.restarts.filter((r) => r.verdict === "stop_cut_off_clean_start");
  const halfNote = half.length
    ? ` ${plural(half.length, "other stop")} (${half.map((r) => r.stopAt).join(", ")}): the shutdown checkpoint finished but 'database system is shut down' was never logged, and the next start was clean.`
    : "";
  if (cut.length) {
    const modes = [...new Set(cut.map((r) => r.stopMode))].join("/");
    const article = /^[aeiou]/.test(modes) ? "an" : "a";
    out.push({
      severity: "med",
      category: "Capacity",
      title: `${cut.length} of ${plural(rl.total, "restart")} in the server log ran crash recovery after ${article} ${modes} shutdown request`,
      evidence:
        cut
          .slice(-5)
          .map((r) =>
            r.stopMode === "immediate"
              ? // Immediate mode skips the shutdown checkpoint by design (docs:
                // server-shutdown), so recovery on the next start is expected.
                `stop ${r.stopAt} -> start ${r.at}: an immediate shutdown was requested, which skips the shutdown checkpoint, so the next start ran crash recovery.`
              : `stop ${r.stopAt} -> start ${r.at}: shutdown checkpoint ${r.shutdownCheckpoint === "none" ? "never logged as started" : r.shutdownCheckpoint === "started" ? "started, never completed" : "completed"}, 'database system is shut down' ${r.shutDownLogged ? "logged" : "never logged"}, next start ran crash recovery.`,
          )
          .join(" ") +
        halfNote +
        resetNote +
        scanned,
      anchor: "#infra",
      ...meta("restart_shutdown_cut_off"),
    });
  } else if (half.length) {
    out.push({
      severity: "low",
      category: "Capacity",
      title: `${half.length} of ${plural(rl.total, "restart")} in the server log stopped before 'database system is shut down' was logged`,
      evidence:
        `${half.map((r) => `stop ${r.stopAt} -> start ${r.at}`).join(", ")}: the shutdown checkpoint finished and the next start was clean. In a local test, Postgres 17.4/17.11 kept the cumulative stats across this shape and 18.6 lost them.` +
        resetNote +
        scanned,
      anchor: "#infra",
      ...meta("restart_shutdown_cut_off"),
    });
  }
  const crash = rl.restarts.filter((r) => r.verdict === "crash");
  const unseen = rl.restarts.filter((r) => r.verdict === "crash_start_unseen");
  if (crash.length || unseen.length) {
    out.push({
      severity: "med",
      category: "Capacity",
      ...crashRecoveryCard(crash, unseen, `${resetNote}${scanned}`),
      anchor: "#infra",
      ...meta("restart_crash_recovery"),
    });
  }
  return out;
}

/** "1.0 s" / "250 ms". */
function fmtWait(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** One line per wait event: who waited for what, held by whom. Lock metadata only. */
function lockEventText(e: LockWaveEvent): string {
  const who =
    e.appName || e.userName
      ? ` (${[e.appName, e.userName].filter(Boolean).join(" / ")})`
      : " (application/user not in this log format)";
  const rel = e.relation ?? (e.relid != null ? `relation oid ${e.relid}` : "a non-relation lock");
  if (e.kind === "acquired")
    return `${e.minute} pid ${e.pid}${who} acquired ${e.mode} on ${rel} after ${fmtWait(e.waitMs)}`;
  const held = e.holders.length
    ? `held by ${e.holders.join(", ")}${e.holderApps.length ? ` (${e.holderApps.join(", ")})` : ""}${e.queue.length ? `, queue ${e.queue.join(", ")}` : ""}`
    : "holder not logged";
  return `${e.minute} pid ${e.pid}${who} waited ${fmtWait(e.waitMs)} for ${e.mode} on ${rel}, ${held}`;
}

export function lockWaveFindings(a: Analysis): Finding[] {
  const lw = a.sql.lockWave;
  if (!lw) return [];
  const out: Finding[] = [];
  // coverage.from/.to are the span of MATCHED events, not of the bytes read
  // (collect derives them from the parsed buckets), so say "events seen", and
  // name the scan size so a quiet tail is not misread as an unscanned one.
  const scanned = `the newest ${Math.round(lw.coverage.bytesScanned / 1e6)} MB of ${lw.coverage.files} log file(s)`;
  // A "window" bucket (parseLockLog's fallback for an unparseable timestamp)
  // still means events were found, so don't call it "no lock/timeout events"
  // just because the regular per-minute buckets (coverage.from/.to) are empty.
  const hasUnresolvedEvents = lw.buckets.some((b) => b.minute === "window");
  const cov =
    lw.coverage.from && lw.coverage.to
      ? `lock/timeout events seen ${lw.coverage.from} to ${lw.coverage.to} in ${scanned}`
      : hasUnresolvedEvents
        ? `lock/timeout events seen (timestamps unparseable) in ${scanned}`
        : `no lock/timeout events in ${scanned}`;
  const verdict = classifyLockWave(lw);
  // classifyLockWave slides a 10-minute window and keeps only the single
  // best-scoring one - a deadlock in some OTHER, non-adjacent bucket (its own
  // isolated incident, not part of the winning window) would otherwise vanish
  // entirely: it's not in the winning verdict, and the "N deadlocks detected"
  // fallback below never fires once a cascade/stmt_timeout verdict exists.
  const totalDeadlocks = lw.buckets.reduce((n, b) => n + b.deadlocks, 0);
  const otherDeadlocks = verdict ? totalDeadlocks - verdict.deadlocks : totalDeadlocks;
  if (verdict?.kind === "cascade") {
    const topRel = lw.topRelations[0];
    const relText = topRel ? ` on ${topRel.name ?? `relid ${topRel.relid}`}` : "";
    const secs = Math.round(verdict.maxWaitMs / 1000);
    const windowLabel = verdict.windowResolved
      ? `${verdict.windowFrom}-${verdict.windowTo}`
      : "(unparseable timestamps in this log excerpt)";
    // The analyser's own sessions (application_name set by sqlrunner.sessionGuard,
    // or PG_ANALYSER_APPLICATION_NAME) show up in the log as waiters/holders.
    const ownNames = new Set([ANALYSER_APP_NAME, analyserAppName()]);
    const own = (verdict.involvedApps ?? []).some((n) => ownNames.has(n));
    // This run's own collection window: collectedAt minus collectionMs .. collectedAt.
    // Log minutes are read as UTC (same as classifyLockWave's windowing).
    const collectedAt = Date.parse(a.meta.collectedAt);
    const winFrom = Date.parse(`${verdict.windowFrom.replace(" ", "T")}:00Z`);
    const winTo = Date.parse(`${verdict.windowTo.replace(" ", "T")}:00Z`) + 60_000;
    const overlapsCollection =
      verdict.windowResolved &&
      a.meta.collectionMs != null &&
      Number.isFinite(collectedAt) &&
      Number.isFinite(winFrom) &&
      Number.isFinite(winTo) &&
      winFrom < collectedAt &&
      winTo > collectedAt - a.meta.collectionMs;
    const events = verdict.events ?? [];
    out.push({
      severity: own ? "low" : verdict.severity,
      category: "Performance",
      title: `Lock-wait cascade ${windowLabel}: ${verdict.waiting} waits up to ${secs}s, ${verdict.cancels} timeout cancellations${relText}${own ? " (involves pg-analyser's own session)" : ""}`,
      anchor: "#lockwave",
      evidence: [
        `${cov}.`,
        own
          ? "This window involves pg-analyser's own session (application_name matches the analyser) as a waiter or holder; the analyser takes only AccessShareLock, so it can be queued behind a blocked DDL, and its long reads can hold locks that block one. Graded low."
          : null,
        overlapsCollection
          ? `This window overlaps this audit's own collection (${new Date(collectedAt - (a.meta.collectionMs ?? 0)).toISOString().slice(0, 16)} to ${new Date(collectedAt).toISOString().slice(0, 16)} UTC, log minutes read as UTC): some of these waits may be the analyser's own queries.`
          : null,
        events.length
          ? `Who waited for what (${events.length} event(s) kept, max 20): ${events.map(lockEventText).join("; ")}.`
          : null,
        verdict.cancelsStmtBackground
          ? `${verdict.cancelsStmtBackground} statement-timeout cancel(s) in minutes of this window with no lock evidence are not counted as victims.`
          : null,
        verdict.deadlocks > 0 ? `${verdict.deadlocks} deadlock(s) in this window.` : null,
        otherDeadlocks > 0
          ? `${otherDeadlocks} more deadlock(s) elsewhere in the scanned window (see evidence).`
          : null,
        "Retrospective from server logs.",
      ]
        .filter(Boolean)
        .join(" "),
      ...meta("lock_wave"),
    });
  } else if (verdict?.kind === "stmt_timeout") {
    // Only statement_timeout cancels, no lock line: slow statements hitting
    // their timeout. Name the role-level timeouts in force so the reader can
    // see how short the fuse is (Supabase ships anon 3s / authenticated 8s).
    const roleTimeouts = a.sql.roleConfig
      .flatMap((r) =>
        (Array.isArray(r.rolconfig) ? r.rolconfig : []).flatMap((c) => {
          const m = /^statement_timeout=(.+)$/.exec(String(c));
          return m ? [`${String(r.role)}=${m[1]}`] : [];
        }),
      )
      .join(", ");
    const timeouts = roleTimeouts
      ? `Role statement_timeout in force: ${roleTimeouts}; server default ${a.pgConfig?.statement_timeout ?? "?"} ms.`
      : "";
    const windowLabel = verdict.windowResolved
      ? `${verdict.windowFrom}-${verdict.windowTo}`
      : "(unparseable timestamps in this log excerpt)";
    out.push({
      severity: verdict.severity,
      category: "Performance",
      title: `Statement-timeout burst ${windowLabel}: ${verdict.cancelsStmt} statements cancelled by statement_timeout (no lock waits logged)`,
      anchor: "#lockwave",
      evidence: [
        `${cov}.`,
        "Zero 'still waiting for lock' lines and zero lock-timeout cancels in the window, so this is not a lock-queue cascade.",
        timeouts || null,
        otherDeadlocks > 0
          ? `${otherDeadlocks} deadlock(s) elsewhere in the scanned window (see evidence).`
          : null,
        "Retrospective from server logs.",
      ]
        .filter(Boolean)
        .join(" "),
      ...meta("statement_timeout_burst"),
    });
  } else if (totalDeadlocks > 0) {
    // Deadlocks are logged even with log_lock_waits off; surface them even if the
    // wait/cancel thresholds did not trip.
    out.push({
      severity: "med",
      category: "Performance",
      title: `${totalDeadlocks} deadlock(s) detected in the server log`,
      anchor: "#lockwave",
      evidence: `${cov}. Retrospective from server logs.`,
      ...meta("lock_wave"),
    });
  }
  return out;
}

/**
 * Live lock contention (live_lock_contention): point-in-time. When >= 2 of the
 * wait-event samples caught an active backend waiting on a Lock, contention was
 * happening DURING collection. Not retrospective - that is lock_wave (logs) and
 * contention_episode (metrics).
 */
export function liveLockContentionFindings(a: Analysis): Finding[] {
  const samples = a.sql.waitSamples ?? [];
  if (samples.length === 0) return [];
  const lockSamples = samples.filter((sample) =>
    sample.some((row) => String(row.wait_event_type) === "Lock" && num(row.n) > 0),
  ).length;
  if (lockSamples < 2) return [];
  return [
    {
      severity: "med",
      category: "Performance",
      title: "Live lock contention during collection",
      anchor: "#locks",
      evidence: `${lockSamples} of ${samples.length} wait-event samples caught an active backend waiting on a Lock (point-in-time - contention during the audit run, not retrospective).`,
      ...meta("live_lock_contention"),
    },
  ];
}

/**
 * Contention episodes (contention_episode): the metrics-side retrospective
 * channel. Severity is correlation-gated - a single-series burst can never
 * reach HIGH (a chatty app's rollback rate alone is not an incident); HIGH
 * requires >= 2 correlated signals AND a large rollback total.
 */
export function contentionEpisodeFindings(a: Analysis): Finding[] {
  const eps = a.contentionEpisodes ?? [];
  if (eps.length === 0) return [];
  const hhmm = (unixSec: number) =>
    new Date(unixSec * 1000).toISOString().slice(11, 16).replace("T", " ");
  const label: Record<string, string> = {
    rollbacks: "rollback burst",
    activeBackends: "active-backend spike",
    accessShare: "share-lock pileup",
  };
  return eps.map((e) => {
    const correlated = e.series.length >= 2;
    const severity: Severity =
      correlated && e.rollbackTotal >= 100 ? "high" : correlated ? "med" : "low";
    const signals = e.series.map((s) => label[s] ?? s).join(" + ");
    const window = `${hhmm(e.from)}-${hhmm(e.to)}`;
    const detail =
      `${e.series.length} signal${e.series.length === 1 ? "" : "s"} correlated` +
      (e.rollbackTotal > 0 ? `, ~${Math.round(e.rollbackTotal)} rollbacks` : "") +
      (e.peakActive > 0 ? `, peak ${Math.round(e.peakActive)} active backends` : "");
    return {
      severity,
      category: "Performance" as Category,
      title: `Contention episode ${window}: ${signals}`,
      anchor: "#trends",
      evidence: `${detail}. Native-resolution scan (source: Prometheus/Grafana) - separate from the downsampled Resource snapshot.`,
      ...meta("contention_episode"),
    };
  });
}

/**
 * Lock-observability posture (lock_forensics): a single card with up to two
 * axes - (1) log_lock_waits off, so lock waits leave no forensic trail, and
 * (2) no session/role-scoped lock_timeout, so a blocked migration waits
 * indefinitely. Respects the settled design: axis 2 fires only when NEITHER a
 * global NOR a role-scoped lock_timeout exists, and the remediation is
 * session/role-scoped only (a cluster-wide lock_timeout is never recommended).
 */
export function lockForensicsFindings(a: Analysis): Finding[] {
  const rows = a.sql.pgSettings;
  if (rows.length === 0) return [];
  const set = settingsMap(rows);
  const logOff = set.get("log_lock_waits") === "off";
  const globalLt = set.get("lock_timeout") ?? "0";
  const roleHasLt = (a.sql.roleConfig ?? []).some((r) => {
    const cfg = (r as { rolconfig?: unknown }).rolconfig;
    return (
      Array.isArray(cfg) && cfg.some((c) => String(c).toLowerCase().startsWith("lock_timeout="))
    );
  });
  const noGuardrail = globalLt === "0" && !roleHasLt;
  if (!logOff && !noGuardrail) return [];

  const parts: string[] = [];
  if (logOff) parts.push("log_lock_waits is off, so lock waits leave no log trail");
  if (noGuardrail)
    parts.push(
      "no session/role-scoped lock_timeout is set, so a blocked migration waits indefinitely",
    );
  // deadlock_timeout far from 1s is a one-line note inside the same card (it
  // also gates how quickly a lock wait is logged once log_lock_waits is on).
  const deadlockMs = Number(set.get("deadlock_timeout"));
  if (Number.isFinite(deadlockMs) && deadlockMs > 5000)
    parts.push(
      `deadlock_timeout is ${Math.round(deadlockMs / 1000)}s (>5s); with log_lock_waits on this delays every logged wait line by that long`,
    );
  return [
    {
      severity: "low",
      category: "Performance",
      title: "Lock observability posture (log_lock_waits / migration lock_timeout)",
      anchor: "#infra",
      evidence: `${parts.join("; ")}.`,
      ...meta("lock_forensics"),
    },
  ];
}

export function securityConfigFindings(a: Analysis): Finding[] {
  const s = a.security;
  if (!s) return [];
  const out: Finding[] = [];
  const anchor = "#seccfg";
  const ref = a.meta.ref ?? "_";
  const authUrl = `https://supabase.com/dashboard/project/${ref}/auth/providers`;
  const dbUrl = `https://supabase.com/dashboard/project/${ref}/settings/database`;

  // Network restrictions: no allowlist (or a wide-open 0.0.0.0/0 // ::/0) means
  // the Postgres port is reachable from any IP.
  const nr = s.networkRestrictions;
  if (nr) {
    const v4 = nr.config?.dbAllowedCidrs ?? [];
    const v6 = nr.config?.dbAllowedCidrsV6 ?? [];
    const all = [...v4, ...v6];
    const open = (c: string) => c === "0.0.0.0/0" || c === "::/0";
    if (all.length === 0 || all.some(open)) {
      out.push({
        severity: "med",
        category: "Security",
        title:
          all.length === 0
            ? "Database has no network restrictions (reachable from any IP)"
            : "Database network restriction allows all IPs (0.0.0.0/0)",
        anchor,
        dashUrl: dbUrl,
        evidence: `dbAllowedCidrs: ${all.join(", ") || "(none)"}`,
        ...meta("network_restrictions_open"),
      });
    }
  }

  // SSL enforcement off -> the server still accepts unencrypted connections.
  if (s.sslEnforcement && s.sslEnforcement.currentConfig.database === false) {
    out.push({
      severity: "med",
      category: "Security",
      title: "SSL enforcement is off (unencrypted DB connections accepted)",
      anchor,
      dashUrl: dbUrl,
      ...meta("ssl_not_enforced"),
    });
  }

  // The hosted security advisor (PAT mode) already reports leaked-password and
  // insufficient-MFA as catalogued lints; our GoTrue-config findings are the
  // FALLBACK for no-PAT mode (where those lints aren't fetched). Suppress the
  // overlapping ones when the advisor already fired them, so a PAT run doesn't
  // double-report (advisor MED + our LOW for the same setting).
  const secLints = new Set(a.advisors.security.map((l) => String(l.name)));
  const auth = s.auth;
  if (auth) {
    if (auth.mailer_autoconfirm === true) {
      out.push({
        severity: "med",
        category: "Security",
        title: "Email confirmation is off (signups auto-confirmed without verifying the address)",
        anchor,
        dashUrl: authUrl,
        ...meta("auth_email_autoconfirm"),
      });
    }
    // Only assert on MFA when the fields were actually present in the response.
    const mfaFields = [
      auth.mfa_totp_verify_enabled,
      auth.mfa_phone_verify_enabled,
      auth.mfa_web_authn_verify_enabled,
    ];
    if (
      mfaFields.some((v) => v !== undefined) &&
      !mfaFields.some((v) => v === true) &&
      !secLints.has("auth_insufficient_mfa_options")
    ) {
      out.push({
        severity: "low",
        category: "Security",
        title: "No MFA factor is enabled project-wide (users cannot enrol a second factor)",
        anchor,
        dashUrl: `https://supabase.com/dashboard/project/${ref}/auth/mfa`,
        ...meta("auth_mfa_disabled"),
      });
    }
    const weakLen =
      auth.password_min_length != null && auth.password_min_length < THRESHOLDS.passwordMinLength;
    // HIBP/leaked-password is the advisor's auth_leaked_password_protection lint
    // in PAT mode; only flag it ourselves when the advisor didn't (no-PAT).
    const noHibp =
      auth.password_hibp_enabled === false && !secLints.has("auth_leaked_password_protection");
    if (weakLen || noHibp) {
      const bits: string[] = [];
      if (weakLen)
        bits.push(`min length ${auth.password_min_length} (< ${THRESHOLDS.passwordMinLength})`);
      if (noHibp) bits.push("leaked-password (HIBP) check off");
      out.push({
        severity: weakLen ? "med" : "low",
        category: "Security",
        title: "Weak password policy",
        anchor,
        dashUrl: authUrl,
        evidence: bits.join("; "),
        ...meta("auth_weak_password_policy"),
      });
    }
    if (auth.external_anonymous_users_enabled === true) {
      out.push({
        severity: "low",
        category: "Security",
        title: "Anonymous sign-ins are enabled (confirm RLS + rate limits account for anon users)",
        anchor,
        dashUrl: authUrl,
        ...meta("auth_anonymous_users"),
      });
    }
    if (auth.jwt_exp != null && auth.jwt_exp > THRESHOLDS.jwtExpMaxSec) {
      out.push({
        severity: "low",
        category: "Security",
        title: `Access-token TTL is ${Math.round(auth.jwt_exp / 60)} min (> ${Math.round(THRESHOLDS.jwtExpMaxSec / 60)} min default)`,
        anchor,
        dashUrl: `https://supabase.com/dashboard/project/${ref}/auth/sessions`,
        ...meta("auth_long_jwt"),
      });
    }
  }
  return out;
}

/** Derive a ranked, deduped findings list - the pyramid apex of the report. */
/**
 * The table-counter window in days (pg_stat_database.stats_reset, else the
 * pg_stat_statements age as an inexact stand-in; see statswindow.ts). Kept for
 * the table-counter findings and callers outside this file.
 */
export function statsWindowDays(a: Analysis): number | null {
  return tableWindow(a)?.days ?? null;
}

/** " over a ~Nd stats window" when the table-counter window is short, for
 * counter-derived positives (a ratio praised after two days of counters is not
 * a week's). */
function shortWindowNote(a: Analysis): string {
  const d = statsWindowDays(a);
  if (d == null || d >= THRESHOLDS.minStatsWindowDays) return "";
  return ` over a ${fmtWindow(d)} stats window`;
}

/** Lowercase, whitespace-collapsed, trailing-semicolon-free statement text for
 * containment matching between pg_stat_statements and cron.job.command. */
function normSql(s: unknown): string {
  return String(s ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/;\s*$/, "")
    .trim();
}

/** A cron command clause that disables statement_timeout for the job. */
const CRON_TIMEOUT_OFF_RE =
  /\bset\s+(?:local\s+|session\s+)?statement_timeout\s*(?:=|\bto\b)\s*'?0'?\s*(?:;|$)/i;

/**
 * The active pg_cron job whose command runs this statement, if any. A cron
 * command is typically `select schema.fn()` (sometimes behind a SET prefix),
 * and pg_stat_statements records that same call as its own top-level statement,
 * so containment in either direction pairs them. Null when nothing matches.
 */
export function cronJobForStatement(a: Analysis, query: unknown): SqlRow | null {
  const q = normSql(query);
  if (q.length < 12) return null;
  for (const job of a.sql.cronJobs) {
    if (job.active === false) continue;
    const cmd = normSql(job.command);
    if (!cmd) continue;
    if (cmd.includes(q) || q.includes(cmd)) return job;
  }
  return null;
}

/**
 * Dating caveat for a statement-level finding whose statement is a pg_cron
 * job. pg_stat_statements accumulates since the last stats reset while the
 * cron run log covers 7 days; when the slowest run in those 7 days is under a
 * tenth of the statement's lifetime mean, the cost being flagged accrued
 * earlier in the window (a finished backfill, say) and is not the current
 * workload. Null when no job matches, the job has no completed recent runs,
 * or recent runs are still slow.
 */
export function cronHistoricalNote(a: Analysis, row: SqlRow): string | null {
  const job = cronJobForStatement(a, row.query);
  if (!job || num(job.runs_7d) <= 0 || job.max_duration_s == null) return null;
  const meanS = num(row.mean_ms) / 1000;
  const maxRecentS = num(job.max_duration_s);
  if (!(meanS >= 5 && maxRecentS * 10 < meanS)) return null;
  const win = stmtWindowDays(a);
  const winText =
    win == null ? "the statement window" : `the ~${Math.round(win)}d statement window`;
  return `Scheduled by pg_cron job "${String(job.jobname)}" (${String(job.schedule)}): its ${num(job.runs_7d)} runs in the last 7 days each finished in <= ${maxRecentS}s, so this cost accrued earlier in ${winText} and is not the current workload.`;
}

/** Leading column of every unindexed foreign key, keyed "schema.table:column". */
function fkUnindexedLeadColumns(a: Analysis): Set<string> {
  const out = new Set<string>();
  for (const r of a.sql.fkUnindexed) {
    const m = /FOREIGN KEY\s*\(([^)]*)\)/i.exec(String(r.definition ?? ""));
    const lead = m?.[1]?.split(",")[0]?.trim().replace(/^"|"$/g, "");
    if (lead) out.add(`${String(r.table)}:${lead}`);
  }
  return out;
}

/**
 * Does any policy expression on the table compare `col` in a shape a btree
 * index can serve: `col = <dynamic>` / `<dynamic> = col` / `col IN (select
 * ...)`, where dynamic is a function call (auth.uid()), a parameter or a
 * subquery? Not served, and so not flagged: `col = 'literal'` (a constant,
 * low-cardinality filter), `col IS NULL`, a compare against another column of
 * the same row, and a same-named column that only appears qualified by
 * ANOTHER table inside a subquery. Null when no policy text is available for
 * the table (older analysis.json), so the caller keeps the row.
 */
export function policyColumnIndexable(
  exprs: string[],
  ownTable: string,
  col: string,
): boolean | null {
  if (exprs.length === 0) return null;
  const own = ownTable.split(".").pop() ?? ownTable;
  const tok = String.raw`[\w.$()'":]+`;
  const re = new RegExp(`(${tok})\\s*(=|\\bin\\b|\\bis\\b)\\s*(${tok})`, "gi");
  const identity = (t: string) => t.replace(/^\(+/, "").replace(/\)+$/, "");
  const isCol = (t: string) => {
    const id = identity(t);
    const m = /^(?:(\w+)\.)?(\w+)$/.exec(id);
    if (!m || m[2] !== col) return false;
    return m[1] == null || m[1] === own;
  };
  const kind = (t: string): "dynamic" | "constant" | "column" => {
    const p = t.replace(/^\(+/, "");
    if (/^select\b/i.test(p) || /^\$\d+/.test(p) || /\(/.test(p)) return "dynamic";
    if (/^(?:'|\d|true\b|false\b|null\b)/i.test(p)) return "constant";
    return "column";
  };
  for (const expr of exprs) {
    // pg_get_expr deparses `IN ( SELECT` with a space; glue it so the subquery
    // opener lands in the partner token.
    for (const m of expr.replace(/\(\s+/g, "(").matchAll(re)) {
      const [, left, op, right] = m as unknown as [string, string, string, string];
      const partner = isCol(left) ? right : isCol(right) ? left : null;
      if (partner == null) continue;
      if (/^is$/i.test(op)) continue;
      if (kind(partner) === "dynamic") return true;
    }
  }
  return false;
}

export type DiskProjection = {
  usedPctNow: number;
  usedBytesNow: number | null;
  sizeBytesNow: number | null;
  slopeBytesPerDay: number | null;
  daysToFull: number | null;
  spanDays: number;
  rising: boolean;
  /** The last EXPANSION in the window, if any. */
  expansion: ResizeEvent | null;
  /** Every expansion in the window, in time order (a volume can step twice). */
  expansions: ResizeEvent[];
  /** True when the series had enough points to trust a trend. */
  sufficient: boolean;
  /** Slope over the last THRESHOLDS.diskFillRecentDays, when that segment is sufficient. */
  slopeRecentBytesPerDay?: number | null;
  /** Slope over the whole window (slopeBytesPerDay is the one projected). */
  slopeFullBytesPerDay?: number | null;
  /** Used % at which past expansions fired, when every one sat in the trigger band. */
  autoscaleTriggerPct?: number | null;
  /** Used % just before each expansion (for the evidence). */
  preExpansionPcts?: number[];
  daysToNextExpansion?: number | null;
  /** The last large fall in used bytes; the fit starts after it. */
  drop?: { at: number; fromBytes: number; toBytes: number } | null;
};

/**
 * The last sample-to-sample fall in used bytes of at least `frac` of the prior
 * value and `minBytes` absolute. Returns the index of the first post-drop point.
 */
function lastUsedDrop(
  pts: Point[],
  frac: number,
  minBytes: number,
): { index: number; fromBytes: number; toBytes: number } | null {
  for (let i = pts.length - 1; i > 0; i--) {
    const prev = (pts[i - 1] as Point).v;
    const cur = (pts[i] as Point).v;
    if (prev - cur >= minBytes && prev - cur >= frac * prev) {
      return { index: i, fromBytes: prev, toBytes: cur };
    }
  }
  return null;
}

/** Provisioned size in force at `t`: the last size sample at or before it
 * (the first sample when `t` precedes the series). Nearest-in-time would pair a
 * % sample taken just before a resize with the post-resize size. */
function sizeInForce(sizePts: Point[], t: number): number | null {
  if (!sizePts.length) return null;
  let v = (sizePts[0] as Point).v;
  for (const p of sizePts) {
    if (p.t > t) break;
    v = p.v;
  }
  return v;
}

/**
 * Resize-aware projection for the data disk. Reconstructs used-BYTES from the
 * used-% and provisioned-size series (used = size-in-force * pct/100) and
 * projects them toward the current provisioned size. Used bytes do not jump at
 * a resize - only the % does - so the bytes series is fitted across resizes
 * rather than cut at the last one; cutting it blanked a valid projection for
 * days after every autoscale step. Expansions are still detected, for the
 * disk_expanded listing. Falls back to a %-only projection when the size series
 * is absent (older stores); with no size series no resize can be detected, so
 * that path cannot segment either. Pure over the two series.
 */
export function projectDataDisk(
  pctPts: Point[],
  sizePts: Point[],
  resizeStepFrac: number,
  resizeStepBytes = 0,
): DiskProjection | null {
  if (pctPts.length === 0) return null;
  const expansions = detectResizes(sizePts, resizeStepFrac, resizeStepBytes).filter(
    (e) => e.toBytes > e.fromBytes,
  );
  const lastExp = expansions.length ? (expansions[expansions.length - 1] as ResizeEvent) : null;
  const usedPctNow = (pctPts[pctPts.length - 1] ?? { v: 0 }).v;
  const sizeBytesNow = sizePts.length ? (sizePts[sizePts.length - 1] as Point).v : null;
  const enough = sufficient(pctPts);

  // Prefer a bytes projection when the size series is present.
  if (sizePts.length) {
    const allUsedPts = pctPts
      .map((p) => {
        const sz = sizeInForce(sizePts, p.t);
        return sz == null ? null : { t: p.t, v: (sz * p.v) / 100 };
      })
      .filter((x): x is Point => x != null);
    const usedBytesNow = allUsedPts.length ? (allUsedPts[allUsedPts.length - 1] as Point).v : null;
    // Fit only what follows the last data drop (see diskUsedDropFrac).
    const d = lastUsedDrop(allUsedPts, THRESHOLDS.diskUsedDropFrac, resizeStepBytes);
    const usedBytesPts = d ? allUsedPts.slice(d.index) : allUsedPts;
    const drop = d
      ? { at: (allUsedPts[d.index] as Point).t, fromBytes: d.fromBytes, toBytes: d.toBytes }
      : null;
    if (
      sufficient(usedBytesPts) &&
      usedBytesPts.length &&
      sizeBytesNow != null &&
      usedBytesNow != null
    ) {
      const s = trendStat(usedBytesPts)!;
      // Project at the RECENT rate from ACTUAL usage. A whole-window line
      // averages in slower past growth, and anchoring on its fitted end puts
      // "now" below the real level on an accelerating curve - both bias the
      // date late (measured: ~33 days shown against ~22 at the current pace).
      const lastT = (usedBytesPts[usedBytesPts.length - 1] as Point).t;
      const recentPts = usedBytesPts.filter(
        (p) => lastT - p.t <= THRESHOLDS.diskFillRecentDays * 86400,
      );
      const r = sufficient(recentPts) ? trendStat(recentPts) : null;
      const rate = r ? r.slopePerDay : s.slopePerDay;
      const rising = s.direction === "rising" || (r != null && r.slopePerDay > 0);
      const daysTo = (target: number) => {
        const d = (target - usedBytesNow) / rate;
        return rising && rate > 0 && d > 0 && Number.isFinite(d) ? d : null;
      };
      // Autoscale: the used % just before each expansion. When every one sits
      // in the trigger band, the volume grows at that % rather than filling.
      const pre = expansions
        .map((e) => {
          const before = pctPts.filter((p) => p.t < e.at);
          return before.length ? (before[before.length - 1] as Point).v : null;
        })
        .filter((v): v is number => v != null);
      const [lo, hi] = THRESHOLDS.diskAutoscaleTriggerBand;
      const triggerPct =
        pre.length > 0 && pre.length === expansions.length && pre.every((v) => v >= lo && v <= hi)
          ? Math.ceil(Math.max(...pre))
          : null;
      return {
        usedPctNow,
        usedBytesNow,
        sizeBytesNow,
        slopeBytesPerDay: rate,
        slopeRecentBytesPerDay: r ? r.slopePerDay : null,
        slopeFullBytesPerDay: s.slopePerDay,
        daysToFull: daysTo(sizeBytesNow),
        autoscaleTriggerPct: triggerPct,
        preExpansionPcts: pre,
        daysToNextExpansion: triggerPct != null ? daysTo((triggerPct / 100) * sizeBytesNow) : null,
        spanDays: s.spanDays,
        rising,
        expansion: lastExp,
        expansions,
        sufficient: true,
        drop,
      };
    }
    return {
      usedPctNow,
      usedBytesNow,
      sizeBytesNow,
      slopeBytesPerDay: null,
      daysToFull: null,
      spanDays: 0,
      rising: false,
      expansion: lastExp,
      expansions,
      sufficient: false,
      drop,
    };
  }

  // %-only fallback (no size series).
  if (enough) {
    const s = trendStat(pctPts)!;
    return {
      usedPctNow,
      usedBytesNow: null,
      sizeBytesNow: null,
      slopeBytesPerDay: null,
      daysToFull: s.direction === "rising" ? projectDaysTo(s, 100) : null,
      spanDays: s.spanDays,
      rising: s.direction === "rising",
      expansion: lastExp,
      expansions,
      sufficient: true,
    };
  }
  return {
    usedPctNow,
    usedBytesNow: null,
    sizeBytesNow: null,
    slopeBytesPerDay: null,
    daysToFull: null,
    spanDays: 0,
    rising: false,
    expansion: lastExp,
    expansions,
    sufficient: false,
  };
}

/**
 * Parse a pg_cron schedule into its cadence in SECONDS - the minimum gap
 * between fires - for the overrun check. Handles the common, unambiguous forms
 * only; returns null for anything it cannot confidently reduce to a single
 * interval (so an unparseable schedule is skipped, never false-flagged).
 * Supported: pg_cron interval syntax ("N seconds/minutes/hours") and 5-field
 * cron for the every-N-minute, every-minute, hourly, every-N-hour, and daily
 * shapes.
 */
export function parseCronIntervalSeconds(schedule: string): number | null {
  const s = schedule.trim().toLowerCase();
  // pg_cron interval syntax, e.g. "30 seconds", "5 minutes", "2 hours".
  const iv = s.match(/^(\d+)\s+(seconds?|minutes?|hours?)$/);
  if (iv?.[1] && iv[2]) {
    const n = Number(iv[1]);
    if (iv[2].startsWith("second")) return n;
    if (iv[2].startsWith("minute")) return n * 60;
    return n * 3600;
  }
  // 5-field cron: minute hour dom mon dow
  const f = s.split(/\s+/);
  if (f.length !== 5) return null;
  const [min, hour, dom, mon, dow] = f as [string, string, string, string, string];
  const allDate = dom === "*" && mon === "*" && dow === "*";
  const everyN = (field: string): number | null => {
    const m = field.match(/^\*\/(\d+)$/);
    return m?.[1] ? Number(m[1]) : null;
  };
  if (allDate) {
    if (hour === "*") {
      if (min === "*") return 60; // every minute
      const nm = everyN(min);
      if (nm) return nm * 60; // every N minutes
      if (/^\d+$/.test(min)) return 3600; // fixed minute each hour -> hourly
      return null;
    }
    if (/^\d+$/.test(min)) {
      const nh = everyN(hour);
      if (nh) return nh * 3600; // every N hours
      if (/^\d+$/.test(hour)) return 86400; // daily
    }
  }
  return null;
}

export function countDepletionEpisodes(points: { v: number }[], threshold: number): number {
  let episodes = 0;
  let below = false;
  for (const p of points) {
    if (p.v <= threshold) {
      if (!below) episodes++;
      below = true;
    } else {
      below = false;
    }
  }
  return episodes;
}

export function deriveFindings(a: Analysis): Finding[] {
  const out: Finding[] = [];
  const set = settingsMap(a.sql.pgSettings);
  // Track which SQL planes errored (were not collected). Used later to gate
  // findings that depend on having non-error data (e.g. freeze_blocked_no_holder
  // only fires if the holder planes actually ran, not if they errored).
  const errored = new Set(a.errors.map((e) => e.source));
  // Which upstream advisor lints already fired. The SQL-derived unused/duplicate
  // index findings below are FALLBACKS for when advisors are unavailable (e.g.
  // the hosted advisors/performance endpoint 400s and no superuser --db-url is
  // present to run splinter): when the advisor already covers a lint, its richer
  // catalogued card wins and we must not emit a second card for the same objects.
  const advisorLints = new Set(a.advisors.performance.map((l) => String(l.name)));
  // Confidence caveat for counter-derived findings when the stats window is
  // short (counters recently reset - unused-index / cache-hit / dead-tuple
  // verdicts have not seen a full workload cycle yet). Gated on the threshold.
  const winCaveat = tableCaveat(a);

  // Advisors (grouped by title)
  out.push(
    ...groupAdvisors(a.advisors.performance, "Performance", "#adv-perf", a.meta.ref, winCaveat),
  );
  out.push(...securityAdvisorFindings(a));

  // Performance - SQL-derived. The cache-hit ratio is only trustworthy once the
  // DB has done enough block access since stats reset; on a tiny/idle DB (e.g. a
  // 20MB project) cold-start reads dominate and a "59%" ratio is noise, so gate
  // on the access-volume floor before flagging.
  const cacheVolOk =
    a.sql.cacheBlocksAccessed == null || a.sql.cacheBlocksAccessed >= THRESHOLDS.cacheHitMinBlocks;
  if (cacheVolOk && a.sql.cacheHitPct != null && a.sql.cacheHitPct < THRESHOLDS.cacheHitPct) {
    // pg_statio_user_tables (the ratio above) counts a ring-buffer read of a
    // big sequential scan or a pg_dump COPY like an ordinary read, so with
    // pg_stat_io present the card also quotes the client-backend ratio in
    // context normal. Severity: that ratio only LOWERS the grade when it meets
    // the same target (>= cacheHitPct over >= cacheHitMinBlocks accesses) -
    // then ordinary queries are served from cache and the low heap ratio is
    // bulk traffic. Anything below the target keeps med: 92% for ordinary
    // reads is still a real miss rate, whatever the bulk share is. The finding
    // is never dropped: the heap ratio is what the title and the
    // cache_hit_low alert are defined on.
    const io = clientCacheNote(a);
    const ordinaryOk =
      io != null &&
      io.normalBlocks >= THRESHOLDS.cacheHitMinBlocks &&
      io.normalPct >= THRESHOLDS.cacheHitPct;
    out.push({
      // A short stats window caps a counter finding at low.
      severity: winCaveat || ordinaryOk ? "low" : "med",
      category: "Performance",
      title: `Cache hit ratio ${a.sql.cacheHitPct}% (target > ${THRESHOLDS.cacheHitPct}%)`,
      anchor: "#infra",
      ...(winCaveat || io
        ? {
            evidence: [
              winCaveat,
              io?.text,
              ordinaryOk ? "Ordinary queries meet the target, so this is graded low." : null,
            ]
              .filter(Boolean)
              .join(" "),
          }
        : {}),
      ...meta("cache_hit_low"),
    });
  }
  // Client backends writing shared-buffer relation blocks themselves (pg_stat_io).
  const clientWrites = clientWriteFinding(a, ioCaveat(a));
  if (clientWrites) out.push(clientWrites);
  // MultiXact SLRU cache misses (pg_stat_slru), with its own stats window.
  const mxSlru = multixactSlruFinding(a);
  if (mxSlru) out.push(mxSlru);
  // Statements near (or past) their effective statement_timeout, and rows
  // rewritten many times over (work-pg-analyser#46); both live in their own
  // modules and skip on an analysis.json that predates the planes.
  const timeoutRisk = timeoutRiskFinding(a, stmtCaveat(a));
  if (timeoutRisk) out.push(timeoutRisk);
  // Table counters only: not statsWindowDays, whose pg_stat_statements fallback
  // dated these counters 15 minutes old on a live run (see tablechurn.ts).
  const tableWin = parseIntervalDays(a.sql.tableStatsResetAge);
  const churn = tableChurnFinding(
    a,
    tableWin,
    tableWin != null && tableWin < THRESHOLDS.minStatsWindowDays
      ? `Low confidence: table counters have only accumulated for ~${tableWin < 1 ? `${Math.round(tableWin * 24)}h` : `${tableWin.toFixed(1)}d`} (< ${THRESHOLDS.minStatsWindowDays}d); re-check after a full workload cycle before acting.`
      : null,
  );
  if (churn) out.push(churn);
  // Database directory bytes no relation accounts for (work-pg-analyser#57).
  const sizeGap = sizeGapFinding(a);
  if (sizeGap) out.push(sizeGap);
  // Maintenance signals (work-pg-analyser#58 H1): autovacuum switched off per
  // table, broad session timeouts, a filling NOTIFY queue. See maintsignals.ts.
  for (const f of [autovacuumDisabledFinding(a), sessionTimeoutFinding(a), notifyQueueFinding(a)]) {
    if (f) out.push(f);
  }
  // Lock-table and predicate-lock headroom, and the 53200 error in the log
  // (work-pg-analyser#54); each skips when its plane is absent.
  out.push(...lockTableFindings(a));
  // Standby lag from the primary and, with --replica-db-url, each replica's own
  // conflicts, replay state and settings (work-pg-analyser#53).
  out.push(...replicaFindings(a));
  // Per-query work_mem spill: a repeatedly-called query writing large temp files
  // has sorts/hashes exceeding work_mem and spilling to disk (slow + extra IOPS).
  // More actionable than the aggregate temp-file trend - it names the query.
  const spill = a.sql.queryIoStats.find(
    (r) => num(r.temp_blks_written) >= THRESHOLDS.tempSpillBlocks,
  );
  if (spill) {
    // Size the fix from the data: temp bytes per call is the floor the sort or
    // hash needs, and when it dwarfs work_mem a work_mem bump alone cannot
    // absorb it. temp_blks_written counts 8 kB blocks.
    const calls = num(spill.calls);
    const perCall = calls > 0 ? (num(spill.temp_blks_written) * 8192) / calls : 0;
    const workMem = gucBytes(a.sql.pgSettings, "work_mem");
    const sizing =
      perCall > 0
        ? `About ${bytesMb(perCall)} of temp per call${workMem != null ? ` against work_mem ${bytesMb(workMem)}` : ""}${
            workMem != null && perCall > 4 * workMem
              ? " - raising work_mem alone will not absorb that; shrink the working set the sort/hash touches"
              : ""
          }.`
        : "";
    const hist = cronHistoricalNote(a, spill);
    out.push({
      severity: hist ? "low" : "med",
      category: "Performance",
      title: `A query is spilling to disk (${spill.temp_written ?? "temp files"} over ${spill.calls} calls)`,
      anchor: "#queryio",
      evidence: [String(spill.query ?? ""), sizing, hist].filter(Boolean).join(" "),
      ...meta("query_temp_spill"),
    });
  }
  // Latency instability: high coefficient of variation (stddev/mean) on a query
  // that isn't trivially fast - plan flips, lock waits, or cache variance make
  // its p99 much worse than its mean suggests.
  const vary = a.sql.queryIoStats.find(
    (r) => num(r.cv) >= THRESHOLDS.queryCvWarn && num(r.mean_ms) >= THRESHOLDS.queryCvMinMeanMs,
  );
  if (vary) {
    // Stall-victim extension (Check 5): a large max/mean spread is a tail-latency
    // stall signature. MANDATORY caveat - pg_stat_statements records only
    // COMPLETED executions, so statements killed by statement_timeout never land
    // here; this under-counts cascade victims and is corroboration, not a detector.
    // Multi-row statements (rows != calls, rows > 0) are graded on ms per row and
    // never named a stall: pg_stat_statements has per-statement totals only, no
    // per-call row counts, so batch-size variance cannot be separated from a stall.
    // rows_per_call is a rounded average - an integer value does not mean constant
    // batches, so it is not used as evidence. rows = 0 or rows = calls stays on the
    // single-row path. No per-row stability claim: that needs per-call rows.
    const totalCalls = num(vary.calls);
    const totalRows = num(vary.rows);
    const multiRow = totalCalls > 0 && totalRows > 0 && totalRows !== totalCalls;
    const spread = num(vary.stall_ratio) > 10 && num(vary.max_ms) > 5000;
    let stall = "";
    if (multiRow) {
      const perRowMean = (num(vary.mean_ms) * totalCalls) / totalRows;
      stall = ` ${totalRows} rows over ${totalCalls} calls (${(totalRows / totalCalls).toFixed(1)} rows/call), ${perRowMean.toFixed(2)}ms/row mean.`;
      if (spread) {
        stall += ` The max/mean spread is ${num(vary.stall_ratio)}x (max ${num(vary.max_ms)}ms, mean ${num(vary.mean_ms)}ms), not named a stall: batch-size variance alone can produce this spread.`;
      }
    } else if (spread) {
      stall =
        " The max/mean spread is a stall signature (lock queue, I/O, or cold cache) - corroborate with the lock-wave / contention-episode findings. Caveat: pg_stat_statements records only completed executions, so statements killed by statement_timeout never appear here; this under-counts cascade victims and is corroboration, never the primary detector.";
    }
    const hist = cronHistoricalNote(a, vary);
    out.push({
      severity: "low",
      category: "Performance",
      title: `A query has unstable latency (${vary.cv}x variation around a ${vary.mean_ms}ms mean)`,
      anchor: "#queryio",
      evidence: `${String(vary.query ?? "")}${stall}${hist ? ` ${hist}` : ""}`,
      ...meta("query_high_variance"),
    });
  }
  // Headline: the single statement consuming the largest share of DB time. The
  // per-signal query findings (spill, variance, seq scan) flag symptoms; this
  // names the biggest time sink - the biggest single tuning target. Wires the
  // topQueryDbTimePct threshold. topStatements is ordered by total_exec_time desc.
  const topByTime = a.sql.topStatements[0];
  if (topByTime && num(topByTime.pct) >= THRESHOLDS.topQueryDbTimePct) {
    // Attribution by default (low) - a dominant query is often a normal hot
    // path. Escalate to med only when it ALSO has real per-call cost (a slow
    // mean), i.e. a plan/index problem rather than a cheap high-frequency query,
    // or when it dominates AND carries real total time - a 44% share of an idle
    // database (25 s of exec time in a week, measured) is not a MED.
    const expensive =
      num(topByTime.mean_ms) >= 50 ||
      (num(topByTime.pct) >= 3 * THRESHOLDS.topQueryDbTimePct &&
        num(topByTime.total_ms) >= THRESHOLDS.topQueryEscalateMinTotalMs);
    // A dominant statement that is a cron job whose recent runs are cheap is a
    // finished batch, not today's biggest tuning target - keep it as attribution.
    const hist = cronHistoricalNote(a, topByTime);
    out.push({
      severity: expensive && !hist ? "med" : "low",
      category: "Performance",
      // pct is over the app-workload set (sql.ts APP_QUERY: platform
      // housekeeping excluded), not all of pg_stat_statements.
      title: `One query is ${topByTime.pct}% of app query time (${topByTime.calls} calls, ${topByTime.mean_ms}ms mean)`,
      anchor: "#outliers",
      evidence: [String(topByTime.query ?? ""), hist].filter(Boolean).join(" "),
      ...meta("top_query_db_time"),
    });
  }
  // Per-query disk-read cold spot: a statement serving most of its buffer reads
  // from disk (low per-query cache-hit) drives IOPS + tail latency even when the
  // GLOBAL cache-hit ratio looks healthy. Complements cache_hit_low.
  const diskCold = a.sql.queryIoStats.find(
    (r) =>
      num(r.miss_pct) >= THRESHOLDS.queryDiskMissPct &&
      num(r.shared_blks_read) >= THRESHOLDS.queryDiskMinBlocksRead,
  );
  if (diskCold) {
    const hist = cronHistoricalNote(a, diskCold);
    out.push({
      severity: hist ? "low" : "med",
      category: "Performance",
      title: `A query serves ${diskCold.miss_pct}% of its reads from disk (${diskCold.calls} calls, ${diskCold.mean_ms}ms mean)`,
      anchor: "#queryio",
      evidence: [String(diskCold.query ?? ""), hist].filter(Boolean).join(" "),
      ...meta("query_disk_reads_high"),
    });
  }
  // Public storage buckets: awareness-level Security finding (no advisor/splinter
  // equivalent). Sourced from a.buckets, which collect fills from the storage.
  // buckets table in both PAT and no-PAT modes. public===true means objects are
  // served without auth and Storage RLS does not gate reads.
  const publicBuckets = a.buckets.filter((b) => b.public === true).map((b) => b.name);
  if (publicBuckets.length > 0) {
    const shown = publicBuckets.slice(0, 5).join(", ");
    const more = publicBuckets.length > 5 ? ` (+${publicBuckets.length - 5} more)` : "";
    out.push({
      severity: "low",
      category: "Security",
      title: `${publicBuckets.length} public storage ${publicBuckets.length === 1 ? "bucket" : "buckets"} - objects served without auth`,
      anchor: "#storage",
      evidence: `${shown}${more}`,
      ...meta("public_bucket"),
    });
  }
  // FALLBACK for the advisor's auth_rls_initplan perf lint (which detects the
  // same unwrapped-auth-per-row pattern). Suppress when the advisor already
  // fired it so a PAT run (or a superuser run with splinter) never
  // double-reports; ours covers the case where advisors are unavailable.
  const unwrapped = a.sql.rlsPolicies.filter((r) => r.unwrapped_auth === true).length;
  if (unwrapped > 0 && !advisorLints.has("auth_rls_initplan")) {
    out.push({
      severity: "med",
      category: "Performance",
      title: `${unwrapped} RLS ${unwrapped === 1 ? "policy" : "policies"} re-evaluate auth per row - wrap in (select auth.*())`,
      anchor: "#rls",
      ...meta("rls_initplan"),
    });
  }
  // Scan-count floor: the SQL ranks by seq_scan desc with no minimum, so a
  // table read ten times in the whole stats window would otherwise be called
  // "heavy". The drill-down still shows every row.
  const seqScanRows = appRows(a.sql.seqScanHeavy).filter(
    (r) => num(r.seq_scan) >= THRESHOLDS.seqScanMinScans,
  );
  const seqScan = seqScanRows.length;
  if (seqScan > 0) {
    // Rows read per scan separates a full scan of a big table from a cheap
    // scan of a small one; rows without seq_tup_read (older analysis.json)
    // keep the scan-count grade.
    const perScan = (r: SqlRow) =>
      r.seq_tup_read == null ? null : num(r.seq_tup_read) / Math.max(1, num(r.seq_scan));
    const known = seqScanRows.map(perScan).filter((v): v is number => v != null);
    const heavy =
      known.length < seqScanRows.length || known.some((v) => v >= THRESHOLDS.seqScanMedRowsPerScan);
    const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
    const evidence = seqScanRows
      .slice(0, 5)
      .map((r) => {
        const p = perScan(r);
        return `${r.table} (${fmt(num(r.seq_scan))} seq / ${fmt(num(r.idx_scan))} index scans${p != null ? `, ~${fmt(p)} rows per scan` : ""})`;
      })
      .join("; ");
    out.push({
      // A short stats window caps a counter finding at low (seq_scan is a
      // pg_stat_user_tables counter).
      severity: heavy && !winCaveat ? "med" : "low",
      category: "Performance",
      title: `${countCapped(seqScanRows.length, seqScan)} ${seqScan === 1 ? "table" : "tables"} sequential-scan heavy (missing index?)`,
      anchor: "#seqscan",
      evidence: [
        winCaveat,
        `${evidence}${seqScanRows.length > 5 ? `; +${seqScanRows.length - 5} more in the drill-down` : ""}.`,
      ]
        .filter(Boolean)
        .join(" "),
      ...meta("seq_scan_heavy"),
    });
  }
  // Suppress when the advisor's own `unused_index` lint already covers it, else
  // the same indexes are reported twice (advisor card + this fallback).
  const unused = appRows(a.sql.indexStats).filter((r) => r.unused === true).length;
  if (unused > 0 && !advisorLints.has("unused_index")) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `${unused} unused ${unused === 1 ? "index" : "indexes"} (write overhead)`,
      anchor: "#unused",
      ...(winCaveat ? { evidence: winCaveat } : {}),
      ...meta("unused_index"),
    });
  }
  const dupIdx = appRows(a.sql.duplicateIndexes).length;
  if (dupIdx > 0 && !advisorLints.has("duplicate_index")) {
    out.push({
      severity: "med",
      category: "Performance",
      title: `${dupIdx} ${dupIdx === 1 ? "table has" : "tables have"} duplicate indexes (drop the copies)`,
      anchor: "#dupidx",
      ...meta("duplicate_index"),
    });
  }
  // Foreign keys with no covering index (slow cascades + lock escalation).
  // Suppress when the advisor's unindexed_foreign_keys lint already covers it.
  const fkUnindexed = appRows(a.sql.fkUnindexed).length;
  if (fkUnindexed > 0 && !advisorLints.has("unindexed_foreign_keys")) {
    out.push({
      severity: "med",
      category: "Performance",
      title: `${countCapped(a.sql.fkUnindexed.length, fkUnindexed, 30)} foreign ${fkUnindexed === 1 ? "key lacks" : "keys lack"} a covering index`,
      anchor: "#fkunindexed",
      ...meta("fk_unindexed"),
    });
  }
  // Invalid / not-ready indexes (failed CONCURRENTLY builds).
  const invalidIdx = appRows(a.sql.invalidIndexes).length;
  if (invalidIdx > 0) {
    out.push({
      severity: "med",
      category: "Performance",
      title: `${invalidIdx} invalid ${invalidIdx === 1 ? "index" : "indexes"} (failed build - drop + rebuild)`,
      anchor: "#invalididx",
      ...meta("invalid_index"),
    });
  }
  // Large tables with a low all-visible page fraction (index-only-scan limited).
  const lowVis = appRows(a.sql.visibilityMap).length;
  if (lowVis > 0) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `${countCapped(a.sql.visibilityMap.length, lowVis)} large ${lowVis === 1 ? "table has" : "tables have"} a low all-visible ratio (index-only scans limited; vacuum behind)`,
      anchor: "#visibilitymap",
      ...meta("visibility_map_low"),
    });
  }
  // High-update tables with a low HOT-update ratio: non-HOT updates add a new
  // entry to every index (write-amplification + index bloat) and leave dead heap
  // tuples. Attribution/low - the cause (an indexed hot column vs full pages)
  // needs a human, so we name the worst offender + its fillfactor, not a blind
  // "lower fillfactor". App-scoped; hotUpdates already surfaces only offenders.
  const hotRows = appRows(a.sql.hotUpdates);
  if (hotRows.length > 0) {
    const worst = hotRows[0] ?? {};
    out.push({
      severity: "low",
      category: "Performance",
      title: `${countCapped(a.sql.hotUpdates.length, hotRows.length)} high-update ${hotRows.length === 1 ? "table has" : "tables have"} a low HOT-update ratio (index write-amplification + bloat)`,
      anchor: "#hotupdates",
      evidence: `${String(worst.table ?? "")}: only ${worst.hot_pct}% of ${Number(worst.updates ?? 0).toLocaleString()} updates were HOT (fillfactor ${worst.fillfactor ?? "100"}). Each non-HOT update adds an entry to every index on the table and leaves a dead heap tuple for vacuum.`,
      ...meta("low_hot_update_ratio"),
    });
  }
  // PUBLIC can CREATE in schema public (privilege-escalation surface).
  if (a.sql.publicSchemaCreate.some((r) => r.public_create === true)) {
    out.push({
      severity: "med",
      category: "Security",
      title: "PUBLIC can CREATE objects in schema public",
      anchor: "#seccfg",
      ...meta("public_schema_create"),
    });
  }
  out.push(...dataApiFindings(a));
  out.push(...roleSignalFindings(a));
  // RPC functions that raise SQLSTATE 40001 (work-pg-analyser#66): PostgREST up to
  // 14.x retries such a call without a bound (see rpcretry.ts).
  const rpcRetry = rpcSerializationFinding(a);
  if (rpcRetry) out.push(rpcRetry);
  // Top WAL-generating statement (write-amplification hotspot).
  const walTop = a.sql.topByWal[0];
  if (walTop && num(walTop.pct_wal) >= THRESHOLDS.walHeavyPct) {
    out.push({
      severity: "low",
      category: "Capacity",
      title: `One statement generates ${num(walTop.pct_wal)}% of WAL (${String(walTop.wal ?? "")})`,
      anchor: "#walbystatement",
      evidence: `${walTop.calls ? `${Number(walTop.calls).toLocaleString()} calls. ` : ""}WAL drives replication lag, backup size, and pg_wal growth.`,
      ...meta("wal_heavy_statement"),
    });
  }
  // The SQL matches every attribute NAME that appears in a policy text, so
  // narrow it to columns an index would actually serve: drop the leading column
  // of an unindexed foreign key (the FK finding already owns it), require an
  // index-servable compare shape in the policy text when we have it, and skip
  // tables too small for the planner to prefer an index anyway (reltuples is a
  // catalog estimate that survives a stats reset; -1 = never analyzed = keep).
  const fkLead = fkUnindexedLeadColumns(a);
  const policyText = new Map<string, string[]>();
  for (const p of a.sql.rlsPolicies) {
    const t = String(p.table ?? "");
    const list = policyText.get(t) ?? [];
    for (const e of [p.qual, p.with_check]) if (typeof e === "string" && e) list.push(e);
    policyText.set(t, list);
  }
  const rlsUnindexedRows = appRows(a.sql.rlsUnindexed).filter((r) => {
    const table = String(r.table ?? "");
    const col = String(r.column ?? "");
    if (fkLead.has(`${table}:${col}`)) return false;
    const est = r.est_rows == null ? null : num(r.est_rows);
    if (est != null && est >= 0 && est < THRESHOLDS.rlsUnindexedMinRows) return false;
    return policyColumnIndexable(policyText.get(table) ?? [], table, col) !== false;
  });
  const rlsUnindexed = rlsUnindexedRows.length;
  if (rlsUnindexed > 0) {
    const shown = rlsUnindexedRows
      .slice(0, 5)
      .map((r) => `${String(r.table)}.${String(r.column)}`)
      .join(", ");
    out.push({
      severity: "med",
      category: "Performance",
      title: `${rlsUnindexed} RLS policy ${rlsUnindexed === 1 ? "column lacks" : "columns lack"} an index for the policy predicate`,
      anchor: "#rlsunindexed",
      evidence: `${shown}${rlsUnindexed > 5 ? ` (+${rlsUnindexed - 5} more)` : ""}`,
      ...meta("rls_col_unindexed"),
    });
  }
  // Self-referencing policy: the expression subqueries the policy's own
  // table -> 42P17 infinite recursion at runtime. Detected from the deparsed
  // qual text (pg_depend can't tell an own-table subquery from an own-column
  // compare - verified PG17). No splinter lint covers this.
  // rlsPolicies/rlsPolicyDeps rows carry a qualified schema.table string, no
  // schema column - scope with isAppSchema on the prefix (AGENTS.md pattern).
  const rlsPols = a.sql.rlsPolicies.filter((r) => isAppSchema(String(r.table ?? "").split(".")[0]));
  const selfRefAll = rlsPols.filter((r) =>
    referencesOwnTable(
      String(r.table ?? ""),
      r.qual as string | null,
      r.with_check as string | null,
    ),
  );
  // When does a self-reference actually recurse? Verified on PG 17.11 by
  // running each shape: the rewriter re-enters the table while its own RLS
  // expansion is in flight, and errors only if that re-entered expansion again
  // carries a subquery. So: (a) the policy applies to the inner SELECT itself -
  // cmd SELECT or ALL, either clause (an ALL policy's WITH CHECK self-ref fails
  // on INSERT too); or (b) it is write-only (INSERT/UPDATE/DELETE) and some
  // SELECT/ALL policy on the same table contains ANY subquery (even to another
  // table). A write-only self-reference whose table has only subquery-free
  // SELECT policies - or none - runs fine; with none, the inner lookup sees
  // zero rows (default deny) and the check is a silent no-op. Latent -> low.
  const stripLits = (s: unknown): string => String(s ?? "").replace(/'(?:[^']|'')*'/g, "''");
  const hasSubquery = (r: SqlRow): boolean =>
    /\bselect\b/i.test(`${stripLits(r.qual)} ${stripLits(r.with_check)}`);
  const isReadCmd = (r: SqlRow): boolean => /^(select|all)$/i.test(String(r.cmd ?? "").trim());
  const tablesWithReadPolicy = new Set(rlsPols.filter(isReadCmd).map((r) => String(r.table)));
  const tablesWithReadSubquery = new Set(
    rlsPols.filter((r) => isReadCmd(r) && hasSubquery(r)).map((r) => String(r.table)),
  );
  const selfRef = selfRefAll.filter(
    (r) => isReadCmd(r) || tablesWithReadSubquery.has(String(r.table)),
  );
  const selfRefLatent = selfRefAll.filter((r) => !selfRef.includes(r));
  if (selfRef.length > 0) {
    out.push({
      severity: "high",
      category: "Security",
      title: `${selfRef.length} RLS ${selfRef.length === 1 ? "policy subqueries its own table" : "policies subquery their own table"} (infinite recursion 42P17 at runtime)`,
      anchor: "#rlsdeps",
      evidence: selfRef
        .slice(0, 5)
        .map((r) => `${r.table}.${r.policyname}`)
        .join(", "),
      ...meta("rls_self_reference"),
    });
  }
  if (selfRefLatent.length > 0) {
    const noRead = selfRefLatent.filter((r) => !tablesWithReadPolicy.has(String(r.table)));
    const n = selfRefLatent.length;
    const tail =
      noRead.length === n
        ? "no SELECT policy on the table, so the lookup sees no rows and the check is a no-op"
        : noRead.length > 0
          ? `${noRead.length} of them see no rows (no SELECT policy) and are a no-op; all break with 42P17 if a SELECT policy gains a subquery`
          : "runs today, but breaks with 42P17 the moment a SELECT policy on the table gains a subquery";
    out.push({
      severity: "low",
      category: "Security",
      title: `${n} write-only RLS ${n === 1 ? "policy subqueries" : "policies subquery"} ${n === 1 ? "its" : "their"} own table (${tail})`,
      anchor: "#rlsdeps",
      evidence: selfRefLatent
        .slice(0, 5)
        .map(
          (r) =>
            `${r.table}.${r.policyname} (${String(r.cmd ?? "").toUpperCase()}${tablesWithReadPolicy.has(String(r.table)) ? "" : "; no SELECT policy - inner lookup returns nothing"})`,
        )
        .join(", "),
      ...meta("rls_self_reference_latent"),
    });
  }
  // Cross-table policy references without a security-definer wrapper. A
  // SECURITY DEFINER helper hides the underlying table dep (verified PG17),
  // so a table dep's existence already means no wrapper. Med when the
  // referenced table is RLS-enabled (the invoker's subquery pays both tables'
  // policy evaluation); low otherwise. No splinter lint covers this.
  const rlsDeps = a.sql.rlsPolicyDeps.filter((r) =>
    isAppSchema(String(r.table ?? "").split(".")[0]),
  );
  const crossRows = rlsDeps.filter((r) => r.dep_kind === "table");
  if (crossRows.length > 0) {
    const rlsTargets = crossRows.filter((r) => r.dep_rls === true);
    const n = rlsTargets.length > 0 ? rlsTargets.length : crossRows.length;
    const names = [...new Set(crossRows.map((r) => `${r.table}.${r.policy} -> ${r.dep}`))]
      .slice(0, 5)
      .join(", ");
    out.push({
      severity: rlsTargets.length > 0 ? "med" : "low",
      category: "Performance",
      title: `${n} RLS ${n === 1 ? "policy cross-references" : "policies cross-reference"} another table directly${rlsTargets.length > 0 ? " (referenced table has RLS - double policy evaluation)" : " (wrap the lookup in a security definer helper)"}`,
      anchor: "#rlsdeps",
      evidence: names,
      ...meta("rls_cross_table"),
    });
  }
  // Volatile user function in a policy: re-evaluates per row and can never be
  // InitPlan/index-cached. No splinter lint covers this.
  const volRows = rlsDeps.filter((r) => r.dep_kind === "function" && r.dep_volatility === "v");
  if (volRows.length > 0) {
    out.push({
      severity: "med",
      category: "Performance",
      title: `${volRows.length} RLS ${volRows.length === 1 ? "policy calls a volatile function" : "policies call volatile functions"} (re-evaluated per row, never cached)`,
      anchor: "#rlsdeps",
      evidence: [...new Set(volRows.map((r) => `${String(r.dep)} in ${r.table}.${r.policy}`))]
        .slice(0, 5)
        .join(", "),
      ...meta("rls_volatile_function"),
    });
  }
  // RESTRICTIVE policies with no PERMISSIVE policy on the table: restrictive
  // only narrows what a permissive granted, so restrictive-only is a
  // default-deny lockout of every affected role. No splinter lint covers it.
  const permByTable = new Map<string, { perm: number; restr: number }>();
  for (const r of rlsPols) {
    const key = String(r.table ?? "");
    const e = permByTable.get(key) ?? { perm: 0, restr: 0 };
    if (String(r.permissive).toUpperCase() === "RESTRICTIVE") e.restr += 1;
    else e.perm += 1;
    permByTable.set(key, e);
  }
  const restrOnly = [...permByTable.entries()].filter(([, e]) => e.restr > 0 && e.perm === 0);
  if (restrOnly.length > 0) {
    out.push({
      severity: "med",
      category: "Security",
      title: `${restrOnly.length} ${restrOnly.length === 1 ? "table has" : "tables have"} RESTRICTIVE RLS ${restrOnly.length === 1 ? "policy" : "policies"} but no PERMISSIVE policy (default-deny lockout)`,
      anchor: "#rls",
      evidence: restrOnly
        .slice(0, 5)
        .map(([t]) => t)
        .join(", "),
      ...meta("rls_restrictive_only"),
    });
  }
  // Policy with no TO clause: pg_policies reports roles={public}, so it is
  // evaluated for every role (planner overhead) and is usually unintentional.
  const publicRole = rlsPols.filter((r) =>
    String(r.roles ?? "")
      .split(",")
      .map((s) => s.trim())
      .includes("public"),
  );
  if (publicRole.length > 0) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `${publicRole.length} RLS ${publicRole.length === 1 ? "policy has" : "policies have"} no TO clause (targets public - every role)`,
      anchor: "#rls",
      evidence: publicRole
        .slice(0, 5)
        .map((r) => `${r.table}.${r.policyname}`)
        .join(", "),
      ...meta("rls_no_role_target"),
    });
  }
  // UPDATE (or ALL) policy with no explicit WITH CHECK: Postgres silently
  // reuses USING as the write check, so a later ALTER POLICY of USING quietly
  // changes write rules too.
  const noWithCheck = rlsPols.filter(
    (r) => ["UPDATE", "ALL"].includes(String(r.cmd ?? "").toUpperCase()) && !r.with_check,
  );
  if (noWithCheck.length > 0) {
    out.push({
      severity: "low",
      category: "Security",
      title: `${noWithCheck.length} RLS ${noWithCheck.length === 1 ? "policy" : "policies"} reuses USING as the UPDATE write check (no explicit WITH CHECK)`,
      anchor: "#rls",
      evidence: noWithCheck
        .slice(0, 5)
        .map((r) => `${r.table}.${r.policyname}`)
        .join(", "),
      ...meta("rls_update_no_withcheck"),
    });
  }
  if (
    a.upgrade?.current_app_version &&
    a.upgrade.latest_app_version &&
    a.upgrade.current_app_version !== a.upgrade.latest_app_version
  ) {
    // The GitHub release tag is the bare version (e.g. 17.6.1.141); the API
    // reports it prefixed (supabase-postgres-17.6.1.141). Extract the version
    // and link the release notes so the reader sees what the update carries.
    const ver = a.upgrade.latest_app_version.match(/\d+(?:\.\d+)+/)?.[0];
    out.push({
      severity: "low",
      category: "Performance",
      title: `Postgres update available (${a.upgrade.current_app_version} -> ${a.upgrade.latest_app_version})`,
      anchor: "#infra",
      ...meta("pg_update_available"),
      ...(ver ? { changelogUrl: `https://github.com/supabase/postgres/releases/tag/${ver}` } : {}),
    });
  }
  // No-PAT minor-currency complement: the Management upgrade plane is absent,
  // but server_version is in pgSettings. Flag being behind the latest minor for
  // the major line (cumulative security/bugfix). Gated on !a.upgrade so the
  // authoritative platform-version finding above wins whenever the PAT plane is
  // present - never double-reported.
  if (!a.upgrade) {
    const lag = minorsBehind(String(set.get("server_version") ?? ""));
    if (lag) {
      out.push({
        severity: lag.behind >= 10 ? "med" : "low",
        category: "Security",
        title: `Postgres ${lag.current} is ${lag.behind} minor release${lag.behind === 1 ? "" : "s"} behind the community ${lag.latest} release (cumulative security + bugfix)`,
        anchor: "#config",
        // Without the upgrade plane the target is unknown: a managed provider
        // ships its own builds, and its newest image can trail the community
        // minor, so "upgrade" may have nothing to offer yet.
        evidence:
          "Compared with the community release only. Which version the provider can upgrade this project to was not checked (no Management API upgrade plane); a managed service's newest image can trail the community minor, so confirm the available target before planning an upgrade.",
        ...meta("pg_minor_behind"),
      });
    }
  }
  if (set.get("idle_in_transaction_session_timeout") === "0") {
    const evidence = roleOverrideNote(a, "idle_in_transaction_session_timeout");
    out.push({
      severity: "low",
      category: "Performance",
      title: "idle_in_transaction_session_timeout disabled (idle txns can block autovacuum)",
      anchor: "#config",
      ...(evidence ? { evidence } : {}),
      ...meta("idle_in_txn_timeout_off"),
    });
  }
  if (set.get("statement_timeout") === "0") {
    const evidence = roleOverrideNote(a, "statement_timeout");
    out.push({
      severity: "low",
      category: "Performance",
      title: "statement_timeout disabled (runaway queries not capped)",
      anchor: "#config",
      ...(evidence ? { evidence } : {}),
      ...meta("statement_timeout_off"),
    });
  }

  // Capacity
  const conns = clientBackendCount(a.sql.connections);
  const maxConn = num(set.get("max_connections"));
  if (maxConn > 0 && conns / maxConn >= THRESHOLDS.directConnFrac) {
    out.push({
      severity: "med",
      category: "Capacity",
      title: `Direct connections at ${Math.round((conns / maxConn) * 100)}% of max (${conns}/${maxConn})`,
      anchor: "#connections",
      ...meta("direct_conn_high"),
    });
  }
  if (a.disk?.usedBytes != null && a.disk.availBytes != null) {
    const total = a.disk.usedBytes + a.disk.availBytes;
    if (total > 0 && a.disk.usedBytes / total >= THRESHOLDS.diskFullFrac) {
      out.push({
        severity: "med",
        category: "Capacity",
        title: `Disk ${Math.round((a.disk.usedBytes / total) * 100)}% full`,
        anchor: "#infra",
        ...meta("disk_full"),
      });
    } else if (a.disk.sizeGb != null && a.disk.sizeGb > 0) {
      const f = oversizedDiskFinding(
        a,
        a.disk.sizeGb * 1024 * 1024 * 1024,
        a.disk.usedBytes,
        `${a.disk.autoscale ? " Autoscale is grow-only - it will not shrink this back." : ""}${a.disk.modifiable === false ? " NOTE: this org's plan cannot modify disk without a compute upgrade." : ""}`,
      );
      if (f) out.push(f);
    }
  } else {
    // No Management API disk plane (no-PAT): the trend series carry the same
    // two numbers - provisioned size and used % - as of their latest sample.
    const vol = trendDiskVolume(a);
    if (vol) {
      const f = oversizedDiskFinding(
        a,
        vol.sizeBytes,
        vol.usedBytes,
        ` Read from the disk trend series (latest sample ${new Date(vol.at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC).`,
      );
      if (f) out.push(f);
    }
  }
  // App-scoped with a dead-row floor: a managed table (realtime.subscription,
  // cron.job_run_details) is not user-actionable, and a tiny table "past its
  // trigger" by a few dozen rows between naptime ticks is autovacuum working,
  // not falling behind. The drill-down still lists every overdue row.
  const schemaOf = (r: SqlRow): unknown =>
    r.schema ?? (String(r.table ?? "").includes(".") ? String(r.table).split(".")[0] : undefined);
  const overdueRows = a.sql.deadTuples.filter(
    (r) =>
      r.overdue === "yes" &&
      isAppSchema(schemaOf(r)) &&
      num(r.dead_rows) >= THRESHOLDS.autovacuumOverdueMinDeadRows,
  );
  const overdue = overdueRows.length;
  if (overdue > 0) {
    // Tables with autovacuum switched off are past the trigger by setting, not
    // because vacuum is behind (maintsignals.ts): name them, and say so in the
    // title when every counted table is one.
    const avOff = overdueAutovacuumOff(a, overdueRows);
    const evidence = [winCaveat, avOff.note].filter(Boolean).join(" ");
    out.push({
      // A short stats window caps a counter finding at low.
      severity: winCaveat ? "low" : "med",
      category: "Capacity",
      title: `${countCapped(a.sql.deadTuples.length, overdue)} ${overdue === 1 ? "table" : "tables"} past the autovacuum dead-tuple threshold (${avOff.allOff ? "autovacuum is switched off on all of them" : "vacuum not keeping up"})`,
      anchor: "#deadtuples",
      ...(evidence ? { evidence } : {}),
      ...meta("autovacuum_overdue"),
    });
  }
  // Tables with no (auto)vacuum on record - no visibility map / stats
  // maintenance. "On record" is bounded by the cumulative-stats window: an
  // unclean restart wipes every last_vacuum timestamp (measured: a 10-day-old
  // window made 20+ busy tables read as "never vacuumed"), so the title names
  // the window when it is known instead of claiming "never".
  const neverVac = appRows(a.sql.neverVacuumed).length;
  if (neverVac > 0) {
    const winDays = statsWindowDays(a);
    const window =
      winDays == null
        ? "never been vacuumed"
        : `no vacuum on record in the ~${winDays < 1 ? `${Math.round(winDays * 24)}h` : `${Math.round(winDays)}d`} stats window`;
    out.push({
      severity: "low",
      category: "Capacity",
      title: `${countCapped(a.sql.neverVacuumed.length, neverVac)} ${neverVac === 1 ? "table has" : "tables have"} ${window} (stale stats / no visibility map)`,
      anchor: "#nevervacuumed",
      ...(winDays != null
        ? {
            evidence: `Cumulative statistics started ${winDays.toFixed(1)} days ago (pg_stat reset - an unclean restart, recovery, or explicit reset clears every table's vacuum/analyze timestamps), so "no vacuum on record" means none since then, not never.`,
          }
        : {}),
      ...meta("never_autovacuumed"),
    });
  }
  // Per-role connection exhaustion (a single role burning its own budget).
  for (const r of a.sql.roleStats) {
    const conns = num(r.connections);
    const limit = num(r.conn_limit);
    if (limit > 0 && conns / limit >= THRESHOLDS.roleConnFrac) {
      out.push({
        severity: "med",
        category: "Capacity",
        title: `Role ${String(r.role)} at ${Math.round((conns / limit) * 100)}% of its connection limit (${conns}/${limit})`,
        anchor: "#roles",
        ...meta("role_conn_high"),
      });
    }
  }
  // Transaction-ID wraparound headroom (age(relfrozenxid) toward the 2B ceiling).
  // Rank on absolute transactions remaining (XID_CEILING - max_age), not percentage.
  // Fire when maxAge >= freezeBlockedAge (200M XIDs consumed). Escalate
  // when remaining drops to the Postgres escalation points:
  // - wrapWarnRemaining (40M on PG14-18, 100M on PG19): Postgres logs warnings
  // - freezeStopRemaining (3M): Postgres starts refusing writes (database is read-only)
  // Also consider database-level freeze age (pg_database.datfrozenxid), which can
  // block per-table vacuums: the whole database's freeze is as old as the catalog.
  const tableAges = a.sql.txidWraparound.map((r) => num(r.xid_age)).filter((n) => n > 0);
  const dbAges = a.sql.databaseFreezeAge.map((r) => num(r.xid_age)).filter((n) => n > 0);
  const maxAge = Math.max(...tableAges, ...dbAges, 0);
  const maxXidPct = a.sql.txidWraparound.reduce((mx, r) => Math.max(mx, num(r.pct_wraparound)), 0);
  // Check if remaining column is present in any row (new SQL); if all rows lack it,
  // fall back to pct-based ranking for back-compat with old analysis.json files.
  // Bun.SQL may return int8 as strings, so coerce for the check.
  const hasRemaining =
    a.sql.txidWraparound.some(
      (r) => typeof r.remaining === "number" || typeof r.remaining === "string",
    ) ||
    a.sql.databaseFreezeAge.some(
      (r) => typeof r.remaining === "number" || typeof r.remaining === "string",
    );
  const getRemaining = (row: SqlRow): number | null => {
    const r = row.remaining;
    if (typeof r === "number") return r;
    if (typeof r === "string") return Number(r);
    return null;
  };
  const remaining = THRESHOLDS.XID_CEILING - maxAge;
  // Pre-compute blocker presence for severity escalation
  const slotHolders_ = a.sql.replicationSlots
    .map((r) => ({
      type: "replication slot",
      name: String(r.slot_name),
      age: Math.max(num(r.xmin_age) ?? 0, num(r.catalog_xmin_age) ?? 0),
    }))
    .filter((h) => h.age >= THRESHOLDS.xminHolderAge);
  const preparedHolders_ = a.sql.preparedXacts
    .map((r) => ({
      type: "prepared transaction",
      name: String(r.gid),
      age: num(r.xid_age),
    }))
    .filter((h) => h.age >= THRESHOLDS.xminHolderAge);
  const xminHolders_pre = a.sql.xminHolders
    .map((r) => ({
      type: "backend",
      name: `pid ${num(r.pid)}`,
      age: Math.max(num(r.xmin_age) ?? 0, num(r.xid_age) ?? 0),
    }))
    .filter((h) => h.age >= THRESHOLDS.xminHolderAge);
  const replicationHolders_ = a.sql.replicationXmin
    .map((r) => ({
      type: "standby",
      name: String(r.application_name),
      age: num(r.xmin_age),
    }))
    .filter((h) => h.age >= THRESHOLDS.xminHolderAge);
  const allHolders_ = [
    ...slotHolders_,
    ...preparedHolders_,
    ...xminHolders_pre,
    ...replicationHolders_,
  ];
  if (hasRemaining && maxAge >= THRESHOLDS.freezeBlockedAge) {
    const isStopping = remaining <= THRESHOLDS.freezeStopRemaining;
    const isWarning = remaining <= wrapWarnRemaining(serverVersionNum(a));
    // Find the best remaining value (prefer explicit column over computed)
    const explicit = Math.min(
      ...a.sql.txidWraparound.map((r) => getRemaining(r)).filter((r) => r !== null),
      ...a.sql.databaseFreezeAge.map((r) => getRemaining(r)).filter((r) => r !== null),
    );
    const bestRemaining = Number.isFinite(explicit) ? explicit : remaining;
    const dbFreezeAge = a.sql.databaseFreezeAge[0] ? num(a.sql.databaseFreezeAge[0].xid_age) : null;
    const maxTableAge = a.sql.txidWraparound[0] ? num(a.sql.txidWraparound[0].xid_age) : null;
    const isDatabase = dbFreezeAge != null && (maxTableAge == null || dbFreezeAge >= maxTableAge);
    const attribution = isDatabase ? "(database)" : "(table)";
    const text = isStopping
      ? "XID assignment is refused; database is read-only"
      : isWarning
        ? "Postgres is logging warnings and approaching the point where writes will be refused"
        : "";
    const hasBlocker = allHolders_.length > 0;
    const titleSuffix = isStopping
      ? "(writes are refused - emergency vacuum required)"
      : "(freeze autovacuum falling behind)";
    const evidenceLines =
      hasBlocker && allHolders_.length > 0
        ? `Blocking holder(s): ${allHolders_
            .map((h) => `${h.type} ${h.name} (${h.age.toLocaleString()} XIDs)`)
            .join("; ")}.`
        : "";
    // A forced anti-wraparound autovacuum in flight means the freeze mechanism
    // is ALREADY running (Postgres launches these even with autovacuum off), so
    // an age that is still climbing is a pinned horizon, not a lazy autovacuum.
    const forced = a.sql.antiWraparoundVacuums.length
      ? `Postgres is already running ${a.sql.antiWraparoundVacuums.length} forced anti-wraparound autovacuum worker(s); the freeze cannot advance past a pinned horizon, so clear the holder rather than waiting.`
      : "";
    out.push({
      severity: isStopping || isWarning || hasBlocker ? "high" : "med",
      category: "Capacity",
      title: `Transaction-ID wraparound at ${maxAge.toLocaleString()} age, ${bestRemaining.toLocaleString()} remaining ${attribution} ${titleSuffix}`,
      evidence: [text, evidenceLines, forced].filter(Boolean).join(" "),
      anchor: "#txid",
      ...meta("txid_wraparound"),
    });
  } else if (maxXidPct >= THRESHOLDS.txidWarnPct) {
    // Back-compat path: old analysis.json without remaining column, rank on pct.
    out.push({
      severity: maxXidPct >= THRESHOLDS.txidHighPct ? "high" : "med",
      category: "Capacity",
      title: `Transaction-ID wraparound at ${maxXidPct}% on the oldest table (freeze autovacuum falling behind)`,
      anchor: "#txid",
      ...meta("txid_wraparound"),
    });
  }
  // Multixact-ID wraparound headroom (relminmxid toward its own 2B ceiling).
  const maxMxidPct = a.sql.multixactWraparound.reduce(
    (mx, r) => Math.max(mx, num(r.pct_wraparound)),
    0,
  );
  const maxMxidAge = a.sql.multixactWraparound.map((r) => num(r.mxid_age)).filter((n) => n > 0);
  const maxMxidAgeVal = Math.max(...maxMxidAge, 0);
  const hasMxidRemaining = a.sql.multixactWraparound.some(
    (r) => typeof r.remaining === "number" || typeof r.remaining === "string",
  );
  if (hasMxidRemaining && maxMxidAgeVal >= THRESHOLDS.freezeBlockedAge) {
    const mxidRemaining = Math.min(
      ...a.sql.multixactWraparound.map((r) => getRemaining(r)).filter((r) => r !== null),
      THRESHOLDS.XID_CEILING - maxMxidAgeVal,
    );
    const isMxidStopping = mxidRemaining <= THRESHOLDS.freezeStopRemaining;
    const isMxidWarning = mxidRemaining <= wrapWarnRemaining(serverVersionNum(a));
    const text = isMxidStopping
      ? "Multixact-ID assignment is refused; database is read-only"
      : isMxidWarning
        ? "Postgres is logging warnings and approaching the point where writes will be refused"
        : "";
    const actualMxidRemaining =
      Number.isFinite(mxidRemaining) && mxidRemaining >= 0
        ? mxidRemaining
        : THRESHOLDS.XID_CEILING - maxMxidAgeVal;
    out.push({
      severity: isMxidWarning ? "high" : "med",
      category: "Capacity",
      title: `Multixact-ID wraparound at ${maxMxidAgeVal.toLocaleString()} age, ${actualMxidRemaining.toLocaleString()} remaining (heavy row locking; freeze falling behind)`,
      evidence: text,
      anchor: "#multixact",
      ...meta("multixact_wraparound"),
    });
  } else if (maxMxidPct >= THRESHOLDS.txidWarnPct) {
    out.push({
      severity: maxMxidPct >= THRESHOLDS.txidHighPct ? "high" : "med",
      category: "Capacity",
      title: `Multixact-ID wraparound at ${maxMxidPct}% on the oldest table (heavy row locking; freeze falling behind)`,
      anchor: "#multixact",
      ...meta("multixact_wraparound"),
    });
  }
  // Wraparound projection: if the txid age is climbing in the trends, estimate
  // days until it hits the ceiling. Only emit when we have sufficient data
  // (12+ points over 3+ days, per trendstats rules).
  const txidTrendPoints =
    a.trends.find((t) => t.title === "Transaction-ID age (max)")?.points ?? [];
  if (sufficient(txidTrendPoints)) {
    const stat = trendStat(txidTrendPoints);
    if (stat && stat.direction === "rising") {
      const daysToEnd = projectDaysTo(stat, THRESHOLDS.XID_CEILING);
      if (daysToEnd && daysToEnd > 0 && Number.isFinite(daysToEnd)) {
        const maxProjectionDays = 2 * THRESHOLDS.freezeProjectionDays;
        if (daysToEnd <= maxProjectionDays) {
          try {
            const eta =
              new Date(Date.now() + daysToEnd * 86400 * 1000).toISOString().split("T")[0] ??
              "unknown";
            out.push({
              severity: daysToEnd <= THRESHOLDS.freezeProjectionDays ? "high" : "med",
              category: "Capacity",
              title: `Transaction-ID wraparound projected in ~${Math.round(daysToEnd)} days (ETA ${eta})`,
              evidence: `Based on the current climb of ${(stat.slopePerDay / 1_000_000).toFixed(1)}M XIDs/day over the last ${Math.round(stat.spanDays)} days.`,
              anchor: "#txid",
              ...meta("wraparound_projected"),
            });
          } catch {
            // Silently skip if date calculation fails (shouldn't happen, but be defensive)
          }
        }
      }
    }
  }
  // Wraparound log warning (work-pg-analyser#51): Postgres's own wrap warning
  // is high; the "cutoff far in the past" warnings are graded by the measured
  // freeze age and name the holders found above. See freezeLogFinding.
  const freezeLogF = freezeLogFinding(
    a,
    allHolders_,
    !errored.has("sql:replicationSlots") &&
      !errored.has("sql:preparedXacts") &&
      !errored.has("sql:xminHolders") &&
      !errored.has("sql:replicationXmin"),
  );
  if (freezeLogF) out.push(freezeLogF);
  // Sequence exhaustion: an int4/serial sequence nearing 2^31 - a hard INSERT
  // failure when it fills, the third "counter hits a ceiling" class alongside
  // txid/multixact. The SQL surfaces sequences >=70% used (app schemas only).
  if (a.sql.sequenceExhaustion.length > 0) {
    const worst = a.sql.sequenceExhaustion[0] as SqlRow;
    const worstPct = num(worst.pct_used);
    out.push({
      severity: worstPct >= THRESHOLDS.sequenceExhaustionHighPct ? "high" : "med",
      category: "Capacity",
      title: `${a.sql.sequenceExhaustion.length} sequence${a.sql.sequenceExhaustion.length === 1 ? "" : "s"} approaching exhaustion (worst ${String(worst.sequence)} at ${worstPct}% of int max)`,
      anchor: "#sequences",
      ...meta("sequence_exhaustion"),
    });
  }
  // pg_stat_statements is evicting entries (table full) - the top-N / outlier
  // sample is lossy, which also weakens the stats-window confidence gating.
  if (num(a.sql.statementsDealloc) > 0) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `pg_stat_statements is evicting entries (dealloc ${num(a.sql.statementsDealloc)}) - query stats are a partial sample`,
      anchor: "#outliers",
      ...meta("statements_evicted"),
    });
  }
  // xmin horizon blockers: slots/prepared xacts/backends/replicas holding old
  // xmin/catalog_xmin ages. Any row with age >= xminHolderAge (50M) is a
  // blocker we should name.
  const slotHolders = a.sql.replicationSlots
    .map((r) => ({
      type: "replication slot",
      name: String(r.slot_name),
      age: Math.max(num(r.xmin_age) ?? 0, num(r.catalog_xmin_age) ?? 0),
    }))
    .filter((h) => h.age >= THRESHOLDS.xminHolderAge);
  const preparedHolders = a.sql.preparedXacts
    .map((r) => ({
      type: "prepared transaction",
      name: String(r.gid),
      age: num(r.xid_age),
    }))
    .filter((h) => h.age >= THRESHOLDS.xminHolderAge);
  const xminHolders_ = a.sql.xminHolders
    .map((r) => ({
      type: "backend",
      name: `pid ${num(r.pid)}`,
      age: Math.max(num(r.xmin_age) ?? 0, num(r.xid_age) ?? 0),
    }))
    .filter((h) => h.age >= THRESHOLDS.xminHolderAge);
  const replicationHolders = a.sql.replicationXmin
    .map((r) => ({
      type: "standby",
      name: String(r.application_name),
      age: num(r.xmin_age),
    }))
    .filter((h) => h.age >= THRESHOLDS.xminHolderAge);
  const allHolders = [...slotHolders, ...preparedHolders, ...xminHolders_, ...replicationHolders];
  const nonPreparedHolders = [...slotHolders, ...xminHolders_, ...replicationHolders];
  // xmin_horizon_blocked: ONE finding naming the worst non-prepared holder with the rest in evidence.
  if (nonPreparedHolders.length > 0) {
    const worst = nonPreparedHolders.reduce((w, h) => (h.age > w.age ? h : w));
    const others = nonPreparedHolders.filter((h) => h !== worst);
    const evidenceLines = others.map((h) => `${h.type} ${h.name}: ${h.age.toLocaleString()} XIDs`);
    const evidence =
      others.length > 0
        ? `Worst holder: ${worst.type} ${worst.name} (${worst.age.toLocaleString()} XIDs). Others: ${evidenceLines.join("; ")}.`
        : "";
    out.push({
      severity: maxAge >= THRESHOLDS.freezeBlockedAge ? "high" : "med",
      category: "Capacity",
      title: `${worst.type} ${worst.name} holding xmin age ${worst.age.toLocaleString()} (horizon blocked for freeze)`,
      evidence,
      anchor: "#xmin",
      ...meta("xmin_horizon_blocked"),
    });
  }
  // Prepared transactions: any prepared 2PC. Usually empty; presence = stale/orphaned.
  for (const p of a.sql.preparedXacts) {
    const age = num(p.xid_age);
    if (age > 0) {
      out.push({
        severity: age >= THRESHOLDS.xminHolderAge ? "high" : "med",
        category: "Capacity",
        title: `prepared transaction ${String(p.gid)} in database ${String(p.database)} for ${age.toLocaleString()} XIDs (rollback or commit to unblock freeze)`,
        anchor: "#xmin",
        ...meta("prepared_xact_old"),
      });
    }
  }
  // Frozen/lost replication slots are their own finding, not a WAL-retention one.
  const lost = a.sql.replicationSlots.filter((r) => r.wal_status === "lost");
  if (lost.length > 0) {
    const slots = lost.map((r) => String(r.slot_name)).join(", ");
    out.push({
      severity: "high",
      category: "Capacity",
      title: `${lost.length} replication ${lost.length === 1 ? "slot" : "slots"} with wal_status='lost' (${slots}): WAL cannot be reserved; slot is unresponsive`,
      anchor: "#slots",
      ...meta("replication_slot_lost"),
    });
  }
  // When freeze is blocked but no identified holder explains it, escalate as a
  // potential corruption branch (data loss on crash, WAL file corruption).
  // Only fire if all holder planes actually ran (not errored), else a failed
  // collection could cause a false "unknown blocker" panic.
  if (
    maxAge >= THRESHOLDS.freezeBlockedAge &&
    allHolders.length === 0 &&
    !errored.has("sql:replicationSlots") &&
    !errored.has("sql:preparedXacts") &&
    !errored.has("sql:xminHolders") &&
    !errored.has("sql:replicationXmin")
  ) {
    out.push({
      severity: "high",
      category: "Capacity",
      title: `Transaction-ID age is ${maxAge.toLocaleString()} (freeze blocked) but no explaining xmin holder found (replication slot / prepared transaction / backend / standby)`,
      evidence:
        "Audit the four holder classes (see txid_wraparound remediation). If all are empty or young, the blocker is opaque to SQL. Check application logs and long-running processes for unexplained connections. To verify index/heap integrity, run pg-analyser with --amcheck if amcheck is installed.",
      anchor: "#xmin",
      ...meta("freeze_blocked_no_holder"),
    });
  }
  // Replication slots: inactive slots pin WAL (disk-fill risk); large active lag
  // signals a slow downstream consumer. Exclude lost slots (they have their own finding).
  const inactiveSlots = a.sql.replicationSlots.filter(
    (r) => r.active === false && num(r.retained_wal_bytes) > 0 && r.wal_status !== "lost",
  ).length;
  if (inactiveSlots > 0) {
    out.push({
      severity: "high",
      category: "Capacity",
      title: `${inactiveSlots} inactive replication ${inactiveSlots === 1 ? "slot" : "slots"} retaining WAL (pins disk until dropped)`,
      anchor: "#slots",
      ...meta("wal_retained_inactive_slot"),
    });
  }
  const laggingSlots = a.sql.replicationSlots.filter(
    (r) => r.active === true && num(r.retained_wal_bytes) >= THRESHOLDS.slotLagBytes,
  ).length;
  if (laggingSlots > 0) {
    out.push({
      severity: "med",
      category: "Capacity",
      title: `${laggingSlots} replication ${laggingSlots === 1 ? "slot" : "slots"} lagging >1GB WAL (slow consumer)`,
      anchor: "#slots",
      ...meta("wal_slot_lag"),
    });
  }
  // Reclaimable bloat. Prefer MEASURED pgstattuple(_approx) bytes when present
  // (superuser + extension installed); otherwise the pg_stats ESTIMATE, clearly
  // labelled as an estimate to verify. Either way, annotate with the likely
  // churn source when a high-frequency write targets the table.
  const writes = writeTargets(a);
  const churnNote = (tableName: string): string | undefined => {
    const seg = tableName.split(".").pop() ?? tableName;
    const w = writes.get(seg);
    return w && w.calls >= THRESHOLDS.hotWriteMinCalls
      ? `Likely churn-driven: ${w.calls.toLocaleString()} ${w.kind} calls target this table.`
      : undefined;
  };
  const joinEvidence = (...parts: (string | undefined)[]): string | undefined =>
    parts.filter(Boolean).join(" ") || undefined;
  // server_version from pg_settings ("19.0 (Debian ...)"): the major gates the
  // built-in REPACK advice in bloatRewriteNote.
  const majorText =
    String(a.sql.pgSettings.find((r) => r.name === "server_version")?.setting ?? "").split(
      ".",
    )[0] ?? "";
  const serverMajor = /^\d+$/.test(majorText) ? Number(majorText) : null;
  // Postgres 19+ ships REPACK (CONCURRENTLY) in core; older servers need the
  // pg_repack extension for an online rewrite.
  const rewriteTool =
    serverMajor != null && serverMajor >= 19 ? "REPACK (CONCURRENTLY)" : "pg_repack";
  const exactBloat = a.sql.bloatExact
    .map((r) => ({
      name: String(r.name),
      bytes: num(r.reclaimable_bytes),
      pretty: String(r.reclaimable ?? ""),
      row: r,
    }))
    .filter((r) => r.bytes > 0)
    .sort((x, y) => y.bytes - x.bytes)[0];
  if (exactBloat && exactBloat.bytes >= THRESHOLDS.bloatMinBytes) {
    // Free space on the data volume against the table + indexes a rewrite copies
    // (work-pg-analyser#57); null when either number is unknown.
    const room = rewriteHeadroom(a, exactBloat.row, { kind: "measured", serverMajor });
    out.push({
      severity: exactBloat.bytes >= THRESHOLDS.bloatMedBytes ? "med" : "low",
      category: "Capacity",
      title: `~${exactBloat.pretty} reclaimable on ${exactBloat.name} (measured via pgstattuple; ${room?.titleLead ?? ""}${rewriteTool})`,
      anchor: "#bloat",
      evidence: joinEvidence(
        churnNote(exactBloat.name),
        bloatRewriteNote(exactBloat.row, "measured", serverMajor),
        room?.note,
        bloatToastNote(exactBloat.row),
      ),
      ...meta("table_bloat"),
      ...(room?.lead ? { remediation: `${room.lead} ${meta("table_bloat").remediation}` } : {}),
    });
  } else {
    // A pgstattuple measurement beats the pg_stats estimate for the same table:
    // a table measured under the line is not reported from its estimate
    // (work-pg-analyser#48). Tables pgstattuple did not reach keep theirs.
    const measured = new Set(a.sql.bloatExact.map((r) => String(r.name)));
    const estimates = a.sql.bloat.filter((r) => !measured.has(String(r.name)));
    const worstBloat = estimates.reduce((mx, r) => Math.max(mx, num(r.waste_bytes)), 0);
    if (worstBloat >= THRESHOLDS.bloatMinBytes) {
      const top = estimates.find((r) => num(r.waste_bytes) === worstBloat);
      const name = String(top?.name ?? "a table");
      const room = rewriteHeadroom(a, top, { kind: "estimate", serverMajor });
      // The pg_stats estimator is noisy near 1x, so an estimate is med only
      // when it is both large in bytes and well above the table's expected size
      // (a row without bloat_x keeps the bytes-only grade).
      out.push({
        severity:
          worstBloat >= THRESHOLDS.bloatMedBytes &&
          (top?.bloat_x == null || num(top.bloat_x) >= THRESHOLDS.bloatMedRatio)
            ? "med"
            : "low",
        category: "Capacity",
        title: `~${String(top?.waste ?? "")} estimated reclaimable bloat on ${name} (pg_stats estimate - verify, then ${room?.titleLead ?? ""}${rewriteTool})`,
        anchor: "#bloat",
        evidence: joinEvidence(
          churnNote(name),
          bloatRewriteNote(top, "estimate", serverMajor),
          room?.note,
        ),
        ...meta("table_bloat"),
        ...(room?.lead ? { remediation: `${room.lead} ${meta("table_bloat").remediation}` } : {}),
      });
    }
  }
  // Cold TOAST cache: a table whose out-of-line (TOAST) column is being re-read
  // from disk on nearly every access (low toast hit-ratio + meaningful read
  // volume). The per-relation reason a DB is IO-bound that the global cache-hit
  // ratio hides - classic for large JSON/blob and high-dimension vector columns.
  // Ordered by disk reads (query already), so [0] is the worst; one finding is
  // enough (the per-table I/O drill lists the rest).
  const coldToast = a.sql.tableIoStats
    .filter(
      (r) =>
        num(r.toast_blks_read) >= THRESHOLDS.toastColdMinReadBlocks &&
        r.toast_hit_pct != null &&
        num(r.toast_hit_pct) <= THRESHOLDS.toastColdHitPct,
    )
    .sort((x, y) => num(y.toast_blks_read) - num(x.toast_blks_read));
  if (coldToast[0]) {
    const r = coldToast[0];
    const mb = Math.round((num(r.toast_blks_read) * 8) / 1024);
    out.push({
      // A short stats window caps a counter finding at low (pg_statio_user_tables
      // counters, and a cold cache right after a restart reads like this).
      severity: winCaveat ? "low" : "med",
      category: "Performance",
      title: `${String(r.table)} is I/O-bound de-toasting (TOAST cache hit ${num(r.toast_hit_pct)}%)`,
      anchor: "#tableio",
      evidence: [
        winCaveat,
        `~${mb.toLocaleString()} MB read from its TOAST relation off disk since stats reset - the out-of-line column can't stay cached, so each scan re-fetches it.`,
      ]
        .filter(Boolean)
        .join(" "),
      ...meta("toast_cache_cold"),
    });
  }
  // Storage attribution: name the table that dominates disk, as a share of the
  // whole database. Answers "what is filling the disk" - which the biggest-
  // tables drill has, but no finding surfaced. Needs the byte columns + db size.
  const dbBytes = a.sql.dbSizeBytes ?? 0;
  const topTable = a.sql.biggestTables[0];
  if (topTable && dbBytes > 0 && num(topTable.total_bytes) > 0) {
    const share = num(topTable.total_bytes) / dbBytes;
    if (share >= THRESHOLDS.storageConcentrationFrac) {
      const idxShare = num(topTable.index_bytes) / num(topTable.total_bytes);
      const toastShare = num(topTable.toast_bytes) / num(topTable.total_bytes);
      // Lead with TOAST when it dominates: a 1.9 GB table holding 2,407 rows is
      // out-of-line payloads (files/JSON stored in the row), and "1% indexes"
      // says nothing about where the disk went.
      const toastText =
        toastShare >= 0.5
          ? `${String(topTable.toast_size ?? "most")} of it is TOAST (${Math.round(toastShare * 100)}%) - large out-of-line values (text/JSON/binary payloads) stored in the rows themselves; `
          : "";
      // A live-row counter of 0 on a table this size is a reset counter, not an
      // empty table (the stale-statistics finding makes that case); quote the
      // catalog estimate instead of repeating the contradiction.
      const liveRows = num(topTable.live_rows);
      const estRows = num(topTable.est_rows);
      const rowsText =
        liveRows === 0 && estRows > 0
          ? `~${estRows.toLocaleString("en-US")} rows (catalog estimate; the live-row counter reads 0${topTable.maintained === false ? " because the table's statistics were reset" : ""})`
          : `${String(topTable.live_rows ?? "?")} live rows`;
      out.push({
        severity: "low",
        category: "Capacity",
        title: `${String(topTable.table)} is ${Math.round(share * 100)}% of the database (${String(topTable.total_size)} of ${String(a.sql.dbSize ?? "")})`,
        anchor: "#tables",
        evidence: `${toastText}${String(topTable.index_size)} of it is indexes (${Math.round(idxShare * 100)}%); ${rowsText}.`,
        ...meta("storage_concentration"),
      });
    }
  }
  // Stale table statistics: a table reporting 0 live rows while occupying real
  // disk means its pg_stat counters were reset (size + pg_statistic survive a
  // reset), so every counter-derived signal for it is blind. This is a data
  // CONTRADICTION, not emptiness - worth surfacing before trusting the numbers.
  // A table whose rows were all DELETEd also reports 0 live rows, but it keeps
  // its vacuum/analyze timestamps - and any VACUUM or ANALYZE re-counts
  // n_live_tup, so 0 live rows WITH maintenance on record is a genuinely empty
  // table (bloat, covered by the bloat / dead-tuple signals). A reset clears the
  // timestamps along with the counters (verified PG17; a queue table that was
  // emptied and vacuumed keeps them), so "reset" is only claimed when no
  // vacuum or analyze is on record at all. Rows from a fixture without the
  // `maintained` column fall through to the reset reading.
  const nearZeroLive = (r: SqlRow): boolean =>
    num(r.est_rows) >= THRESHOLDS.staleStatsNearZeroMinEst &&
    num(r.live_rows) < num(r.est_rows) * THRESHOLDS.staleStatsNearZeroFrac;
  const staleTables = a.sql.biggestTables.filter(
    (r) =>
      (num(r.live_rows) === 0 || nearZeroLive(r)) &&
      num(r.total_bytes) >= THRESHOLDS.staleStatsMinBytes &&
      r.maintained !== true,
  );
  if (staleTables.length > 0) {
    const worst = staleTables[0] as SqlRow;
    const liveLabel = staleTables.every((r) => num(r.live_rows) === 0) ? "0" : "near-zero";
    out.push({
      // Always low, so a short window has nothing to cap: this finding reports
      // the stats reset itself, and a short window is its normal case. Only
      // the caveat text is added (the window may also be why a table has no
      // vacuum or analyze on record yet).
      severity: "low",
      category: "Performance",
      title: `Table statistics look stale (${staleTables.length} ${staleTables.length === 1 ? "table shows" : "tables show"} ${liveLabel} live rows but ${staleTables.length === 1 ? "holds" : "hold"} data)`,
      anchor: "#tables",
      evidence: `${winCaveat ? `${winCaveat} ` : ""}Largest: ${String(worst.table)} at ${String(worst.total_size)} with ${num(worst.live_rows).toLocaleString()} reported live rows${worst.dead_rows != null ? ` and ${num(worst.dead_rows).toLocaleString()} dead` : ""}, no vacuum or analyze on record${worst.est_rows != null ? `, while the catalog estimate (pg_class.reltuples) is ${num(worst.est_rows) < 0 ? "unknown (never vacuumed or analyzed)" : num(worst.est_rows).toLocaleString()}` : ""} - the signature of pg_stat counters that were reset (or never populated) with no vacuum or analyze since to re-count them${statsWindowDays(a) != null ? ` (cumulative statistics started ${statsWindowDays(a)?.toFixed(1)} days ago)` : ""}. Whether the table is also genuinely empty cannot be told from counters - ANALYZE it.`,
      ...meta("stale_table_stats"),
    });
  }
  // Row count: the larger of n_live_tup and the catalog estimate. Inside a short
  // stats window n_live_tup only counts inserts since the reset (measured: a
  // monthly partition at 4,141 live vs 109,527 in reltuples read as 59 KB/row).
  const rowsOf = (r: SqlRow): number => Math.max(num(r.live_rows), num(r.est_rows));
  // pg_cron run history unpruned: cron.job_run_details grows forever (pg_cron
  // does not purge it). Detected from biggestTables past a size floor - it also
  // becomes a top-frequency writer and a large WAL share when left unchecked.
  // rowsOf (not live_rows) so a stats reset doesn't read this as "0 rows" - the
  // same table can (and did, on a live report) get flagged elsewhere as 0 live
  // rows being a reset artifact while this finding's own title still asserted
  // "0 rows" as if it were a real count, directly contradicting it.
  const cronHist = a.sql.biggestTables.find(
    (r) =>
      /(^|\.)job_run_details$/.test(String(r.table)) &&
      num(r.total_bytes) >= THRESHOLDS.cronHistoryMaxBytes,
  );
  if (cronHist) {
    out.push({
      severity: "low",
      category: "Capacity",
      title: `pg_cron run history is unpruned (${String(cronHist.table)} is ${String(cronHist.total_size)}, ${rowsOf(cronHist).toLocaleString()} rows)`,
      anchor: "#tables",
      ...meta("cron_history_unpruned"),
    });
  }
  // Bloat-estimator blind spot: an app table whose HEAP bytes-per-row is far
  // larger than inline column widths can explain, yet the pg_stats estimator
  // still calls it ~un-bloated - the estimate is structurally untrustworthy
  // there. Indexes and TOAST are subtracted first: a table of 768-dim vectors
  // legitimately carries ~3 KB/row in TOAST plus an ANN index that rivals the
  // heap, and biggestTables already reports both, so counting them here would
  // send the reader to pgstattuple for a footprint the report can explain.
  // Cross-check and nudge to pgstattuple. Skipped when the estimator DID flag
  // bloat (it caught it) so this only fires on the blind spot. Capped worst-first.
  const bloatByName = new Map(a.sql.bloat.map((r) => [String(r.name), num(r.bloat_x)]));
  const heapBytesOf = (r: SqlRow): number =>
    Math.max(0, num(r.total_bytes) - num(r.index_bytes) - num(r.toast_bytes));
  const inconsistent = appRows(a.sql.biggestTables)
    .filter((r) => {
      const rows = rowsOf(r);
      const bytes = heapBytesOf(r);
      if (rows < THRESHOLDS.spacePerRowMinRows || bytes < THRESHOLDS.spacePerRowMinBytes)
        return false;
      const est = bloatByName.get(String(r.table));
      return (
        bytes / rows >= THRESHOLDS.spacePerRowHighBytes &&
        (est == null || est < THRESHOLDS.spacePerRowEstMax)
      );
    })
    .sort((x, y) => heapBytesOf(y) - heapBytesOf(x))
    .slice(0, 3);
  if (inconsistent.length) {
    const worst = inconsistent[0] as SqlRow;
    const perRowKb = Math.round(heapBytesOf(worst) / rowsOf(worst) / 1024);
    out.push({
      severity: "low",
      category: "Capacity",
      title: `${inconsistent.length} table${inconsistent.length === 1 ? "" : "s"} with a heap footprint the bloat estimate can't explain (worst ${String(worst.table)}: ~${perRowKb} KB/row of heap excluding indexes + TOAST, estimator says un-bloated)`,
      anchor: "#tables",
      ...meta("bloat_estimate_suspect"),
    });
  }
  // Index-heavy large tables: indexes rivalling the heap = disk + write cost.
  // Capped to the worst few by absolute index size so a wide schema can't
  // produce a wall of low findings; the drill-down still lists every table.
  const indexHeavy = a.sql.biggestTables
    .filter(
      (r) =>
        num(r.total_bytes) >= THRESHOLDS.indexHeavyMinBytes &&
        num(r.index_bytes) / num(r.total_bytes) >= THRESHOLDS.indexHeavyFrac,
    )
    .sort((x, y) => num(y.index_bytes) - num(x.index_bytes))
    .slice(0, THRESHOLDS.indexHeavyMaxFindings);
  for (const r of indexHeavy) {
    const total = num(r.total_bytes);
    const idx = num(r.index_bytes);
    out.push({
      severity: "low",
      category: "Capacity",
      title: `${String(r.table)} is index-heavy: ${String(r.index_size)} of indexes on a ${String(r.total_size)} table (${Math.round((idx / total) * 100)}%)`,
      anchor: "#tables",
      ...meta("index_heavy_table"),
    });
  }
  // Point-in-time: a blocking chain exists right now (real even as a snapshot).
  if (a.sql.blocking.length > 0) {
    out.push({
      severity: "high",
      category: "Performance",
      title: `${a.sql.blocking.length} blocking lock ${a.sql.blocking.length === 1 ? "chain" : "chains"} at collection time`,
      anchor: "#blocking",
      ...meta("blocking_locks"),
    });
  }
  // Point-in-time: a backend sitting idle-in-transaction. Distinct from the
  // idle_in_txn_timeout_off config finding (which flags the missing guardrail) -
  // this catches a transaction actually held open right now, which pins locks +
  // the xmin horizon (blocks autovacuum) and drives bloat. The connections plane
  // groups by state and carries the oldest state age.
  const iit = a.sql.connections.find((r) =>
    String(r.state ?? "").startsWith("idle in transaction"),
  );
  if (iit && num(iit.max_state_age_s) >= THRESHOLDS.idleInTxnAgeS) {
    const mins = Math.round(num(iit.max_state_age_s) / 60);
    out.push({
      severity: "med",
      category: "Performance",
      title: `Idle-in-transaction backend open ${mins} min (pins locks + blocks autovacuum)`,
      anchor: "#connections",
      ...meta("idle_in_txn_open"),
    });
  }
  // Point-in-time: queries running > 5 minutes at collection time.
  if (a.sql.longRunning.length > 0) {
    out.push({
      severity: "med",
      category: "Performance",
      title: `${a.sql.longRunning.length} quer${a.sql.longRunning.length === 1 ? "y" : "ies"} running > 5 min at collection time`,
      anchor: "#longrunning",
      ...meta("long_running"),
    });
  }
  // Edge-function server-error rate (from functions.combined-stats).
  for (const fn of a.functionStats) {
    if (
      fn.requests >= THRESHOLDS.fnMinRequests &&
      fn.serverErr / fn.requests >= THRESHOLDS.fnErrWarnFrac
    ) {
      const pct = Math.round((fn.serverErr / fn.requests) * 100);
      out.push({
        severity: fn.serverErr / fn.requests >= THRESHOLDS.fnErrHighFrac ? "high" : "med",
        category: "Performance",
        title: `Edge function ${fn.slug}: ${pct}% 5xx over ${fn.requests} requests`,
        anchor: "#functions",
        ...meta("fn_5xx"),
      });
    }
  }
  const latestTrend = (title: string) =>
    a.trends.find((t) => t.title === title)?.points.at(-1)?.v ?? 0;
  // Mean over the trend window - a "sustained" signal, robust to a single-point
  // lull/spike (unlike latestTrend, which is the last point only).
  const avgTrend = (title: string) => {
    const pts = a.trends.find((t) => t.title === title)?.points ?? [];
    return pts.length ? pts.reduce((sum, p) => sum + p.v, 0) / pts.length : 0;
  };
  const maxMetric = (name: string) =>
    a.metrics.samples.filter((s) => s.name === name).reduce((mx, s) => Math.max(mx, s.value), 0);
  const sumMetric = (name: string) =>
    a.metrics.samples.filter((s) => s.name === name).reduce((sum, s) => sum + s.value, 0);
  const waiting = maxMetric("pgbouncer_pools_client_waiting_connections");
  if (waiting > 0) {
    out.push({
      severity: "med",
      category: "Capacity",
      title: `${waiting} client${waiting === 1 ? "" : "s"} waiting on the pooler`,
      anchor: "#metrics",
      ...meta("pooler_clients_waiting"),
    });
  }
  // Memory pressure from sustained PAGING (rate; needs >=2 snapshots / a
  // Prometheus). Deliberately NOT swap occupancy: swap is tiny (~1GB) and the
  // kernel parks cold anon pages there, so a full-but-idle swap is normal. The
  // real signal is a sustained swap-IN or major-fault RATE - the working set
  // spilling out of RAM to disk - which a MemAvailable snapshot cannot see.
  // Graded by the FRACTION of the window above threshold, not the window mean:
  // a handful of 500 faults/s spikes lifts a 30d mean over 20/s while the
  // median sits at 0.4 (measured) - that is episodic paging, not a working set
  // that no longer fits. Same shape as the CPU/memory sustained-high rules.
  const mfPts = a.trends.find((t) => t.title === "Major page faults/s")?.points ?? [];
  const siPts = a.trends.find((t) => t.title === "Swap-in pages/s")?.points ?? [];
  const mfFrac = sustainedFrac(mfPts, THRESHOLDS.majorFaultsPerSec, ">=");
  const siFrac = sustainedFrac(siPts, THRESHOLDS.swapInPagesPerSec, ">=");
  const pagingFrac = Math.max(mfFrac, siFrac);
  if ((mfPts.length >= 2 || siPts.length >= 2) && pagingFrac >= THRESHOLDS.pagingEpisodicFrac) {
    const stats = (pts: { v: number }[]) => {
      const vs = pts.map((p) => p.v).sort((x, y) => x - y);
      const p50 = vs.length ? (vs[Math.floor(vs.length / 2)] ?? 0) : 0;
      const peak = vs.length ? (vs[vs.length - 1] ?? 0) : 0;
      return `median ${p50 < 10 ? p50.toFixed(1) : Math.round(p50)}, peak ${Math.round(peak)}`;
    };
    const pct = (f: number) => `${Math.round(f * 100)}%`;
    const bits: string[] = [];
    if (mfFrac >= THRESHOLDS.pagingEpisodicFrac)
      bits.push(
        `major faults/s >= ${THRESHOLDS.majorFaultsPerSec} for ${pct(mfFrac)} of the window (${stats(mfPts)})`,
      );
    if (siFrac >= THRESHOLDS.pagingEpisodicFrac)
      bits.push(
        `swap-in pages/s >= ${THRESHOLDS.swapInPagesPerSec} for ${pct(siFrac)} of the window (${stats(siPts)})`,
      );
    const pagingTs = (mfPts.length ? mfPts : siPts).map((p) => p.t);
    const pagingSpanDays =
      pagingTs.length > 1 ? (Math.max(...pagingTs) - Math.min(...pagingTs)) / 86400 : 0;
    const pagingWindow = pagingSpanDays >= 1 ? ` over ${Math.round(pagingSpanDays)}d` : "";
    // Grade on the recent window when the series is longer than it (see
    // recentSignalDays); the whole-window fractions stay in the title.
    const recentDays = THRESHOLDS.recentSignalDays;
    const endT = Math.max(...pagingTs);
    const recent = (pts: Point[]) => pts.filter((p) => endT - p.t <= recentDays * 86400);
    const longWindow = pagingSpanDays > recentDays;
    const gradeFrac = longWindow
      ? Math.max(
          sustainedFrac(recent(mfPts), THRESHOLDS.majorFaultsPerSec, ">="),
          sustainedFrac(recent(siPts), THRESHOLDS.swapInPagesPerSec, ">="),
        )
      : pagingFrac;
    if (gradeFrac < THRESHOLDS.pagingEpisodicFrac) {
      const hotAll = [
        ...mfPts.filter((p) => p.v >= THRESHOLDS.majorFaultsPerSec),
        ...siPts.filter((p) => p.v >= THRESHOLDS.swapInPagesPerSec),
      ];
      const lastHot = hotAll.reduce((t, p) => Math.max(t, p.t), 0);
      // Count distinct recent hot timestamps: major faults and swap-in at the
      // same instant are one event, matching the max-of-fractions grading.
      // A recent hot sample can still sit under the episodic share, so the
      // title must not say 'none' unless the count is zero.
      const hotRecent = new Set(
        [
          ...recent(mfPts).filter((p) => p.v >= THRESHOLDS.majorFaultsPerSec),
          ...recent(siPts).filter((p) => p.v >= THRESHOLDS.swapInPagesPerSec),
        ].map((p) => p.t),
      ).size;
      const recentClause =
        hotRecent === 0
          ? `none in the last ${recentDays}d`
          : `${hotRecent} sample${hotRecent === 1 ? "" : "s"} above threshold in the last ${recentDays}d, below the episodic share (${pct(gradeFrac)})`;
      out.push({
        severity: "low",
        category: "Capacity",
        title: `Paging earlier in the window, ${recentClause} (${bits.join("; ")}${pagingWindow}; last above threshold ${new Date(lastHot * 1000).toISOString().slice(0, 10)})`,
        anchor: "#trends",
        ...meta("mem_pressure_paging"),
      });
    } else {
      const sustained = gradeFrac >= THRESHOLDS.pagingSustainedFrac;
      const graded = longWindow ? `; ${pct(gradeFrac)} of the last ${recentDays}d` : "";
      out.push({
        severity: sustained ? "med" : "low",
        category: "Capacity",
        title: sustained
          ? `Memory pressure: working set paging to disk (${bits.join("; ")}${pagingWindow}${graded})`
          : `Episodic paging, not sustained memory pressure (${bits.join("; ")}${pagingWindow}${graded})`,
        anchor: "#trends",
        ...meta("mem_pressure_paging"),
      });
    }
  }
  // PSI saturation: sustained stall time waiting on CPU / memory / I/O (rate;
  // needs >=2 snapshots / a Prometheus). PSI is the fraction of time work was
  // stalled for a resource - a truer saturation signal than a utilization
  // snapshot, and it names WHICH resource is the bottleneck.
  const stalled = (
    [
      ["CPU stall (PSI %)", "CPU"],
      ["Memory stall (PSI %)", "memory"],
      ["I/O stall (PSI %)", "I/O"],
    ] as const
  )
    .map(([title, label]) => [avgTrend(title), label] as const)
    .filter(([v]) => v >= THRESHOLDS.psiStallPct);
  if (stalled.length) {
    const bits = stalled.map(([v, label]) => `${label} ${Math.round(v)}%`);
    out.push({
      severity: "med",
      category: "Capacity",
      title: `Resource saturation: sustained stall time (${bits.join(", ")})`,
      anchor: "#trends",
      ...meta("psi_saturation"),
    });
  }
  // OOM kills: the kernel OOM killer fired - memory was genuinely exhausted and
  // a process was killed. Any nonzero rate over the window means kills happened.
  const oomKills = avgTrend("OOM kills/s");
  if (oomKills > 0) {
    out.push({
      severity: "high",
      category: "Capacity",
      title: "OOM killer fired (out-of-memory process kills)",
      anchor: "#trends",
      ...meta("oom_kill"),
    });
  }
  // EBS burst-balance depletion: gp2/gp3 throttle hard when credits run down.
  // Framed EPISODICALLY, not present-tense: the window MINIMUM hitting 0% may
  // be a scar that already recovered, so a bare "depleting (0%)" misreads a past
  // incident as an active one. Report when/how-often/current instead. Only
  // evaluate when the series exists - an absent series is NOT 0% balance.
  const ebsEpisodic = (
    [
      ["EBS IOPS balance (%)", "IOPS"],
      ["EBS throughput balance (%)", "throughput"],
    ] as const
  )
    .map(([title, label]) => ({
      label,
      pts: a.trends.find((t) => t.title === title)?.points ?? [],
    }))
    .filter(({ pts }) => pts.length > 0)
    .map(({ label, pts }) => {
      const last = pts[pts.length - 1] as { t: number; v: number };
      const lastDip = [...pts].reverse().find((p) => p.v <= THRESHOLDS.ebsBalancePct);
      const spanDays = pts.length > 1 ? (last.t - (pts[0] as { t: number }).t) / 86400 : 0;
      return {
        label,
        episodes: countDepletionEpisodes(pts, THRESHOLDS.ebsBalancePct),
        current: last.v,
        lastT: last.t,
        lastDipT: lastDip?.t ?? null,
        spanDays,
      };
    })
    .filter((s) => s.episodes > 0);
  if (ebsEpisodic.length) {
    const currentlyLow = ebsEpisodic.some((s) => s.current <= THRESHOLDS.ebsBalancePct);
    const maxEpisodes = Math.max(...ebsEpisodic.map((s) => s.episodes));
    const span = Math.round(Math.max(...ebsEpisodic.map((s) => s.spanDays)));
    const bits = ebsEpisodic.map((s) => {
      const when = s.lastDipT ? new Date(s.lastDipT * 1000).toISOString().slice(0, 10) : "?";
      const times = `${s.episodes}x${span ? ` in ${span}d` : ""}`;
      return `${s.label} depleted ${times} (last ${when}, currently ${Math.round(s.current)}%)`;
    });
    // A healed dip older than the recent window is history (recentSignalDays).
    const recentDip = ebsEpisodic.some(
      (s) => s.lastDipT != null && s.lastT - s.lastDipT <= THRESHOLDS.recentSignalDays * 86400,
    );
    out.push({
      // High only if it is depleted RIGHT NOW or recurred (>=2 episodes); a
      // single healed dip is a scar, not an active incident -> medium; a
      // healed dip outside the recent window -> low.
      severity: currentlyLow ? "high" : !recentDip ? "low" : maxEpisodes >= 2 ? "high" : "med",
      category: "Capacity",
      title: `EBS burst balance: ${bits.join("; ")}`,
      anchor: "#trends",
      ...meta("ebs_balance_low"),
    });
  }
  // Deadlocks (cumulative counter since stats reset). A rate from >=2 snapshots
  // is stronger, but a nonzero cumulative count is still worth a glance.
  const deadlocks = Math.round(sumMetric("pg_stat_database_deadlocks_total"));
  if (deadlocks >= THRESHOLDS.deadlockMin) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `${deadlocks} deadlocks recorded (cumulative since stats reset)`,
      anchor: "#metrics",
      ...meta("deadlocks"),
    });
  }
  // work_mem spill: sustained temp-file write rate (needs >=2 snapshots).
  const tempRate = latestTrend("Temp file bytes/s");
  if (tempRate >= THRESHOLDS.tempSpillBytesPerSec) {
    out.push({
      severity: "med",
      category: "Performance",
      title: "Sorts/hashes spilling to disk (raise work_mem)",
      anchor: "#trends",
      ...meta("work_mem_spill"),
    });
  }
  // Realtime postgres_changes nudge: it does not scale like Broadcast.
  const pgChanges = Math.round(sumMetric("realtime_postgres_changes_total_subscriptions"));
  if (pgChanges > 0) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `postgres_changes has ${pgChanges} active subscription${pgChanges === 1 ? "" : "s"} (consider Broadcast for scale)`,
      anchor: "#metrics",
      ...meta("realtime_postgres_changes"),
    });
  }
  // Disk IOPS headroom (needs a Prometheus scraper for the rate; trends-derived).
  const iops = latestTrend("Disk read IOPS") + latestTrend("Disk write IOPS");
  if (a.disk?.iops && iops >= a.disk.iops * THRESHOLDS.diskIopsFrac) {
    out.push({
      severity: "med",
      category: "Capacity",
      title: `Disk IOPS at ${Math.round((iops / a.disk.iops) * 100)}% of provisioned (${Math.round(iops)}/${a.disk.iops})`,
      anchor: "#trends",
      ...meta("disk_iops_high"),
    });
  }
  // Disk throughput (MiB/s) against the provisioned gp3 value; own module.
  const diskThroughput = diskThroughputFinding(a);
  if (diskThroughput) out.push(diskThroughput);

  // --- Trend-driven capacity findings (data-aware) --------------------------
  // These read the 30/90-day series via trendstats. Each is gated by
  // sufficient() so it NEVER fires from a single snapshot - it lights up when a
  // Grafana source gives real history (or enough store snapshots accrue). This
  // is where the no-PAT + Grafana path earns its keep: the Management-API
  // provisioning planes are gone, so the trend IS the capacity signal.
  const pointsOf = (title: string) => a.trends.find((t) => t.title === title)?.points ?? [];

  // Replication-slot WAL retention CLIMBING (trend; store path only). An active
  // slot whose retained WAL keeps rising = the consumer is falling behind, a
  // disk-fill risk the point-in-time 1 GiB threshold misses while it is still
  // under a gig (the "396 MB and growing" case). Suppressed when the absolute
  // point-in-time lag finding already fired (that stronger signal wins), and
  // gated by sufficient() so a thin store never fires it.
  const slotWalPts = pointsOf("Slot WAL retained (max, bytes)");
  const slotLagFired = a.sql.replicationSlots.some(
    (r) => r.active === true && num(r.retained_wal_bytes) >= THRESHOLDS.slotLagBytes,
  );
  if (!slotLagFired && sufficient(slotWalPts)) {
    const s = trendStat(slotWalPts)!;
    if (s.direction === "rising" && s.slopePerDay >= THRESHOLDS.slotWalGrowthMinBytesPerDay) {
      const perDay =
        s.slopePerDay >= 1024 ** 3
          ? `${(s.slopePerDay / 1024 ** 3).toFixed(1)} GB/day`
          : `${Math.round(s.slopePerDay / (1024 * 1024))} MB/day`;
      out.push({
        severity: "med",
        category: "Capacity",
        title: `Replication slot WAL retention climbing (~${perDay}, now ${bytesGb(s.fittedLast)})`,
        anchor: "#slots",
        ...meta("wal_slot_growing"),
      });
    }
  }

  // CPU sizing, both directions.
  const cpuPts = pointsOf("CPU utilization (%)");
  if (sufficient(cpuPts)) {
    const s = trendStat(cpuPts)!;
    const hotFrac = sustainedFrac(cpuPts, THRESHOLDS.cpuSustainedHighPct, ">=");
    if (hotFrac >= THRESHOLDS.cpuSustainedFrac) {
      out.push({
        severity: "high",
        category: "Capacity",
        title: `CPU sustained high: ${Math.round(hotFrac * 100)}% of ${Math.round(s.spanDays)}d at >=${THRESHOLDS.cpuSustainedHighPct}% (avg ${Math.round(s.mean)}%, peak ${Math.round(s.max)}%)`,
        anchor: "#trends",
        ...meta("cpu_saturated"),
      });
    } else {
      // Oversize is a statement about the CURRENT instance, so grade only the
      // points since the last compute change: a 90d window spanning
      // Small->XL (seen 2026-11-09) mixed four sizes into one p95. And a
      // smaller size cuts RAM too (one step down halves it in the docs table),
      // so memory p95 must leave room before CPU idleness means anything.
      const since = lastComputeChange(
        pointsOf("DB connections"),
        pointsOf("Connection ceiling (%)"),
      );
      const seg = since == null ? cpuPts : cpuPts.filter((p) => p.t >= since);
      const ss = sufficient(seg) ? trendStat(seg) : null;
      const memSeg = pointsOf("Memory used (%)").filter((p) => since == null || p.t >= since);
      const memP95 = memSeg.length >= 2 ? (trendStat(memSeg)?.p95 ?? null) : null;
      if (
        ss &&
        ss.spanDays >= THRESHOLDS.cpuOversizeMinDays &&
        ss.p95 <= THRESHOLDS.cpuOversizePct &&
        (memP95 == null || memP95 <= THRESHOLDS.cpuOversizeMaxMemP95Pct)
      ) {
        const scope =
          since == null
            ? `over ${Math.round(ss.spanDays)}d`
            : `over ${Math.round(ss.spanDays)}d since the last compute change (${new Date(since * 1000).toISOString().slice(0, 10)})`;
        const mem = memP95 == null ? "" : `, memory p95 ${Math.round(memP95)}%`;
        out.push({
          severity: "low",
          category: "Capacity",
          title: `CPU consistently idle: p95 ${Math.round(ss.p95)}% ${scope} (peak ${Math.round(ss.max)}%)${mem}`,
          anchor: "#trends",
          ...meta("cpu_oversized"),
        });
      }
    }
  }

  // Memory sustained near the ceiling.
  const memPts = pointsOf("Memory used (%)");
  if (sufficient(memPts)) {
    const s = trendStat(memPts)!;
    const frac = sustainedFrac(memPts, THRESHOLDS.memSustainedHighPct, ">=");
    if (frac >= THRESHOLDS.memSustainedFrac) {
      out.push({
        severity: "med",
        category: "Capacity",
        title: `Memory sustained high: ${Math.round(frac * 100)}% of ${Math.round(s.spanDays)}d at >=${THRESHOLDS.memSustainedHighPct}% (avg ${Math.round(s.mean)}%, peak ${Math.round(s.max)}%)`,
        anchor: "#trends",
        ...meta("mem_saturated"),
      });
    }
  }

  // Disk fill projection - capped to a horizon we can actually see (~3x the
  // observed span). The DATA disk is resize-aware: it reconstructs used-BYTES
  // (continuous across a resize, unlike the %) and projects them at the recent
  // rate toward the provisioned size; when past expansions all fired at ~90%,
  // the card leads with the next expansion instead of "days to full".
  const dataDisk = projectDataDisk(
    pointsOf("Disk used (%)"),
    pointsOf("Disk size (bytes)"),
    THRESHOLDS.diskResizeStepFrac,
    THRESHOLDS.diskResizeMinAbsoluteBytes,
  );
  if (dataDisk?.expansion) {
    const steps = dataDisk.expansions;
    const chain = [bytesGb(steps[0]?.fromBytes ?? dataDisk.expansion.fromBytes)]
      .concat(steps.map((e) => bytesGb(e.toBytes)))
      .join(" -> ");
    const when = steps
      .map((e) => `${new Date(e.at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`)
      .join(", ");
    out.push({
      severity: "low",
      category: "Capacity",
      title:
        steps.length > 1
          ? `Disk auto-expanded ${steps.length} times in the window: ${chain}`
          : `Disk auto-expanded ${chain} in the window`,
      anchor: "#trends",
      evidence: `Expansion${steps.length > 1 ? "s" : ""} at ${when}.`,
      ...meta("disk_expanded"),
    });
  }
  if (dataDisk?.sufficient && dataDisk.rising && dataDisk.daysToFull != null) {
    const trustHorizon = Math.min(THRESHOLDS.diskFillHorizonDays, 3 * dataDisk.spanDays);
    if (dataDisk.daysToFull <= trustHorizon) {
      const absNote =
        dataDisk.usedBytesNow != null && dataDisk.sizeBytesNow != null
          ? `${bytesGb(dataDisk.usedBytesNow)} of ${bytesGb(dataDisk.sizeBytesNow)}`
          : `${Math.round(dataDisk.usedPctNow)}% used`;
      const perDay = (b: number | null | undefined) =>
        b == null ? null : `${(b / (1024 * 1024 * 1024)).toFixed(1)} GB/day`;
      const recent = perDay(dataDisk.slopeRecentBytesPerDay);
      const full = perDay(dataDisk.slopeFullBytesPerDay);
      const rates = [
        recent ? `${recent} over the last ${THRESHOLDS.diskFillRecentDays}d` : null,
        full ? `${full} over ${Math.round(dataDisk.spanDays)}d` : null,
      ]
        .filter(Boolean)
        .join(", ");
      const days = Math.round(dataDisk.daysToFull);
      const auto = dataDisk.autoscaleTriggerPct;
      const nextExp = dataDisk.daysToNextExpansion;
      const steps = dataDisk.expansions.map((e) => e.toBytes - e.fromBytes);
      const stepNote = steps.length
        ? `Past expansions fired at ${(dataDisk.preExpansionPcts ?? []).map((p) => `${p.toFixed(1)}%`).join(", ")} used and added ${steps.map((b) => `+${bytesGb(b)}`).join(", ")}. `
        : "";
      const dropNote = dataDisk.drop
        ? `Used bytes dropped ${bytesGb(dataDisk.drop.fromBytes)} -> ${bytesGb(dataDisk.drop.toBytes)} at ${new Date(dataDisk.drop.at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC; rates are fitted from that point on. `
        : "";
      out.push({
        // An autoscaling volume grows at the trigger instead of filling, so
        // the near-term event is a billed step, not an outage: med. A volume
        // with no inferred autoscale keeps high inside 30 days.
        severity: auto != null ? "med" : dataDisk.daysToFull <= 30 ? "high" : "med",
        category: "Capacity",
        title:
          auto != null && nextExp != null
            ? `Data disk: next auto-expansion in ~${Math.round(nextExp)} days (at ~${auto}% of ${bytesGb(dataDisk.sizeBytesNow ?? 0)}); ${absNote} used`
            : `Data disk filling: ${absNote} -> ~${days} days to full`,
        anchor: "#trends",
        evidence:
          dropNote +
          `${rates ? `Growth ${rates}; projected at the ${recent ? "recent" : "whole-window"} rate from current usage. ` : ""}` +
          stepNote +
          (auto != null
            ? `At that rate the volume would be full in ~${days} days if autoscale did not grow it.`
            : `~${days} days to full at that rate.`),
        ...meta("disk_fill_projection"),
      });
    }
  }
  // Root FS (/) - %-only (no provisioned-size series for the root volume).
  const rootPts = pointsOf("Root FS used (%)");
  if (sufficient(rootPts)) {
    const s = trendStat(rootPts)!;
    const daysToFull = s.direction === "rising" ? projectDaysTo(s, 100) : null;
    const trustHorizon = Math.min(THRESHOLDS.diskFillHorizonDays, 3 * s.spanDays);
    if (daysToFull != null && daysToFull <= trustHorizon) {
      out.push({
        severity: daysToFull <= 30 ? "high" : "med",
        category: "Capacity",
        title: `Root FS filling: ${Math.round(s.last)}% used, +${s.slopePerDay.toFixed(2)}%/day over ${Math.round(s.spanDays)}d -> ~${Math.round(daysToFull)} days to full`,
        anchor: "#trends",
        ...meta("disk_fill_projection"),
      });
    }
  }

  // Checkpoint pressure: share of checkpoints forced by WAL filling (requested)
  // vs the healthy timed interval. High requested share -> raise max_wal_size.
  // Segmented after the last pg_stat_checkpointer reset (like the disk
  // projection segments after a resize) - a wide trend window can span a
  // restart that reset the counters, blending a restart-storm period into
  // today's reading. Measured on a live report: a 90-day blended average
  // read 28% (below the firing threshold, so the finding fired NOTHING),
  // while the raw counter since the actual last reset read 63% - the trend
  // window hid worse current pressure than any prior reading had shown.
  const cpResetAt = checkpointerResetAt(a);
  const seg = (pts: Point[]) => (cpResetAt != null ? pts.filter((p) => p.t > cpResetAt) : pts);
  const reqPts = seg(pointsOf("Requested checkpoints/s"));
  const timedPts = seg(pointsOf("Timed checkpoints/s"));
  const checkpointTrendsSufficient = sufficient(reqPts) && sufficient(timedPts);
  if (checkpointTrendsSufficient) {
    const req = trendStat(reqPts)!.mean;
    const timed = trendStat(timedPts)!.mean;
    const total = req + timed;
    if (total > 0 && req / total >= THRESHOLDS.checkpointReqFrac) {
      out.push({
        severity: "med",
        category: "Performance",
        title: `Checkpoint pressure: ${Math.round((req / total) * 100)}% of checkpoints forced by WAL filling (raise max_wal_size)`,
        anchor: "#trends",
        ...(checkpointGucs(a.sql.pgSettings) && {
          evidence: `currently ${checkpointGucs(a.sql.pgSettings)}`,
        }),
        ...meta("checkpoint_pressure"),
      });
    }
  }

  // WAL archival backlog: sustained pending-archival files -> PITR/backup risk.
  const walPts = pointsOf("WAL files pending archival");
  if (sufficient(walPts)) {
    const s = trendStat(walPts)!;
    if (s.mean >= THRESHOLDS.walPendingMax) {
      out.push({
        severity: "high",
        category: "Capacity",
        title: `WAL archival falling behind: avg ${Math.round(s.mean)} files pending over ${Math.round(s.spanDays)}d (peak ${Math.round(s.max)})`,
        anchor: "#trends",
        ...meta("wal_archival_backlog"),
      });
    }
  }

  // Connection ceiling: peak backends vs max_connections (from pgSettings SQL,
  // so it works in no-PAT too). Needs both the trend and the setting.
  const connPts = pointsOf("DB connections");
  const maxConnections = num(settingsMap(a.sql.pgSettings).get("max_connections"));
  if (sufficient(connPts) && maxConnections > 0) {
    const peak = trendStat(connPts)!.max;
    if (peak >= maxConnections * THRESHOLDS.connCeilingFrac) {
      out.push({
        severity: "high",
        category: "Capacity",
        title: `Connections near ceiling: peaked ${Math.round(peak)}/${maxConnections} (${Math.round((peak / maxConnections) * 100)}% of max_connections)`,
        anchor: "#trends",
        ...meta("connections_ceiling"),
      });
    }
  }

  // Extension health (SQL-derived; works in both the PAT read-only and
  // superuser tiers, so it complements the splinter/advisor extension lints).
  const outdatedExts = a.sql.extensions.filter((r) => r.outdated === true);
  if (outdatedExts.length) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `${outdatedExts.length} extension${outdatedExts.length === 1 ? "" : "s"} behind the latest available version`,
      anchor: "#extensions",
      evidence: outdatedExts.map((r) => `${r.name} ${r.installed}->${r.latest}`).join(", "),
      ...meta("extensions_outdated"),
    });
  }
  // A vector column with no declared dimensions cannot carry an HNSW or IVFFlat
  // index at all (pgvector: "column does not have dimensions", measured on
  // 0.8.6), and such columns are usually float arrays stored for their values,
  // not searched by distance. Keep those only when a top-level statement
  // actually runs a distance operator against the table; a row that predates
  // the dimensions column (undefined, not null) is kept as unknown.
  const vecDistanceTables = new Set<string>();
  if (a.sql.unindexedVectors.length) {
    for (const r of [...a.sql.topStatements, ...a.sql.topByCalls, ...a.sql.queryIoStats]) {
      const q = String(r.query ?? "").toLowerCase();
      if (!/<->|<=>|<#>|<\+>|<~>|<%>/.test(q)) continue;
      for (const v of a.sql.unindexedVectors)
        if (q.includes(String(v.table).toLowerCase()))
          vecDistanceTables.add(`${v.schema}.${v.table}`);
    }
  }
  const unindexedVectors = a.sql.unindexedVectors.filter(
    (r) =>
      r.dimensions === undefined ||
      r.dimensions != null ||
      vecDistanceTables.has(`${r.schema}.${r.table}`),
  );
  if (unindexedVectors.length) {
    const v = unindexedVectors;
    // Flag the ones stored out-of-line (TOAST): those exact scans also de-toast
    // from disk, not just scan the heap - the compounded large-vector IO trap.
    const outOfLine = v.filter((r) => r.out_of_line === true);
    const detail = v
      .slice(0, 5)
      .map((r) => {
        const base = `${r.schema}.${r.table}.${r.column}`;
        if (r.dimensions === null)
          return `${base} (searched by distance but declared without dimensions - ALTER COLUMN ... TYPE vector(<n>) before an ANN index can be built)`;
        if (r.dimensions == null) return base;
        return `${base} (${r.dimensions}d${r.out_of_line === true ? ", TOASTed" : ""})`;
      })
      .join(", ");
    out.push({
      severity: "med",
      category: "Performance",
      title: `${v.length} pgvector column${v.length === 1 ? "" : "s"} without an ANN index (ivfflat/hnsw)`,
      anchor: "#extensions",
      evidence: outOfLine.length
        ? `${detail}. ${outOfLine.length} stored out-of-line (TOAST) - exact scans also de-toast from disk, compounding the cost.`
        : detail,
      ...meta("pgvector_unindexed"),
    });
  }

  // ANN index economics (the inverse view): existing hnsw/ivfflat indexes that
  // dominate storage. Flag full-precision fp32 indexes with a large footprint
  // when halfvec is available (pgvector >= 0.7.0) - halving the index at equal
  // recall. Thresholds: >=10% of the whole database, or >= the parent heap AND
  // at least vectorIndexEconMinBytes (a tiny index on a tiny table is not storage).
  const vIdx = a.sql.vectorIndexes;
  if (vIdx.length) {
    const vecExt = a.sql.extensions.find((r) => r.name === "vector");
    const vecVer = /^0\.(\d+)/.exec(String(vecExt?.installed ?? ""));
    const halfvecAvailable = vecVer ? Number(vecVer[1]) >= 7 : false;
    const big = vIdx.filter(
      (r) =>
        num(r.index_bytes) > 0 &&
        (num(r.pct_of_db) >= 10 ||
          (num(r.pct_of_table) >= 100 && num(r.index_bytes) >= THRESHOLDS.vectorIndexEconMinBytes)),
    );
    const fp32 = big.filter(
      (r) =>
        typeof r.definition === "string" && !/halfvec|sparsevec|binary_quantize/.test(r.definition),
    );
    if (halfvecAvailable && fp32.length) {
      const detail = fp32
        .slice(0, 5)
        .map(
          (r) =>
            `${r.schema}.${r.table} index ${r.index} (${r.method}, ${r.index_size}, ${r.pct_of_db}% of db, ${r.pct_of_table}% of table)`,
        )
        .join("; ");
      out.push({
        severity: "low",
        category: "Capacity",
        title: `${fp32.length} full-precision ANN index${fp32.length === 1 ? "" : "es"} dominating storage - halfvec would ~halve`,
        anchor: "#extensions",
        evidence: detail,
        ...meta("vector_index_economics"),
      });
    }
  }

  // Query-shape heuristics over pg_stat_statements text. These are ATTRIBUTION
  // advisories, not measurements: pgss shows the statement is hot; only
  // EXPLAIN shows whether the plan is the problem. All low severity.
  const stmtRows = [...a.sql.topStatements, ...a.sql.queryIoStats];
  const callRows = [...a.sql.topByCalls, ...a.sql.topStatements];

  // Auth's own user lookups dominating call counts: an app (or Edge Function)
  // that calls auth.getUser() on every request makes Auth load the session,
  // MFA claims, factors, identities and user from Postgres each time, which can
  // add up to a large share of all statement calls. Only topByCalls carries
  // pct_calls; rows without the service column (older snapshots) never match.
  const authPct = a.sql.topByCalls
    .filter((r) => r.service === "Auth")
    .reduce((s, r) => s + (Number(r.pct_calls) || 0), 0);
  if (authPct >= THRESHOLDS.authLookupPctCalls) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `Auth's own user lookups are ${authPct.toFixed(1)}% of statement calls`,
      anchor: "#calls",
      ...meta("auth_lookup_heavy"),
    });
  }

  const VECTOR_OP = /(<=>|<->|<#>|<\+>|<~>|<%>)/;
  const seen = new Set<string>();
  const uniq = (rows: typeof stmtRows) =>
    rows.filter((r) => {
      const id = String(r.queryid ?? r.query ?? "");
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });

  // Filtered vector search: distance operator + WHERE while ANN indexes exist.
  // A filter can silently defeat the hnsw/ivfflat index (post-filter under-
  // recall or exact-scan fallback; CTE materialization blocks pushdown).
  seen.clear();
  const filteredVec = uniq(stmtRows).filter(
    (r) => VECTOR_OP.test(String(r.query)) && /\bwhere\b/i.test(String(r.query)),
  );
  if (filteredVec.length && a.sql.vectorIndexes.length) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `${filteredVec.length} filtered vector-search statement${filteredVec.length === 1 ? "" : "s"} in the top queries - verify the ANN index survives the filter`,
      anchor: "#outliers",
      evidence: filteredVec
        .slice(0, 3)
        .map((r) => `${r.mean_ms}ms mean: ${String(r.query).slice(0, 110)}`)
        .join(" | "),
      ...meta("filtered_vector_query"),
    });
  }

  // Queue-poll loops: SELECT ... FOR UPDATE [SKIP LOCKED] that dominates calls
  // or time. The poll re-scans a shrinking candidate set; a partial index on
  // the pending predicate keeps it O(remaining). NOTE: pgss query text is
  // truncated at 160 chars here, so a long poll can be cut off INSIDE the
  // locking clause (observed: "... LIMIT $1 FOR UP") - match a truncated tail
  // too, not just the full FOR UPDATE SKIP LOCKED phrase.
  seen.clear();
  const LOCKING_TAIL = /\bfor\s+(update|share|up|sha)\b[^;]*$/i;
  // Filter BEFORE dedup: the same queryid appears in both topByCalls (pct_calls)
  // and topStatements (pct), and only one copy may carry a qualifying share.
  const queuePoll = uniq(
    callRows.filter(
      (r) => LOCKING_TAIL.test(String(r.query)) && (num(r.pct_calls) >= 20 || num(r.pct) >= 20),
    ),
  );
  if (queuePoll.length) {
    const q = queuePoll[0];
    out.push({
      severity: "low",
      category: "Performance",
      title: `Row-locking poll loop (SELECT ... FOR UPDATE [SKIP LOCKED]) is a top consumer (${q && q.pct_calls != null ? `${q.pct_calls}% of calls` : `${q?.pct}% of time`})`,
      anchor: "#outliers",
      evidence: queuePoll
        .slice(0, 3)
        .map((r) => `${r.calls} calls, ${r.mean_ms}ms mean: ${String(r.query).slice(0, 110)}`)
        .join(" | "),
      ...meta("queue_poll_pressure"),
    });
  }

  // Recursive CTEs in the hot set: graph/hierarchy traversal as first-class
  // workload - the recursive term's join columns need their own index.
  seen.clear();
  const recursive = uniq(stmtRows).filter((r) => /\bwith\s+recursive\b/i.test(String(r.query)));
  if (recursive.length) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `${recursive.length} recursive-CTE statement${recursive.length === 1 ? "" : "s"} in the top queries - index the traversal key`,
      anchor: "#outliers",
      evidence: recursive
        .slice(0, 3)
        .map((r) => `${r.mean_ms}ms mean, ${r.calls} calls: ${String(r.query).slice(0, 110)}`)
        .join(" | "),
      ...meta("recursive_cte_heavy"),
    });
  }
  // Checkpoint pressure, counter variant: this one reads the cumulative
  // checkpointer counters directly (the only lens available in no-PAT /
  // self-hosted mode, or when the trends window can't be trusted). Same
  // threshold, same meaning. Skipped only when the trends path (now
  // reset-segmented above) had a sufficient post-reset window to trust - a
  // wide trend window spanning the reset is NOT "the trends series exists",
  // it's a blended average across two different regimes, so its mere
  // presence must not suppress this cleaner, always-since-the-actual-reset
  // reading.
  const cp = a.sql.checkpointer[0];
  if (cp && !checkpointTrendsSufficient) {
    const timed = num(cp.timed);
    const req = num(cp.requested);
    const total = timed + req;
    const share = total > 0 ? req / total : 0;
    if (total >= 10 && share >= THRESHOLDS.checkpointReqFrac) {
      out.push({
        severity: share >= 0.5 ? "med" : "low",
        category: "Performance",
        title: `Checkpoint pressure: ${Math.round(share * 100)}% of checkpoints forced by WAL filling since stats reset (${req} requested of ${total}) - raise max_wal_size`,
        anchor: "#tables",
        evidence: `cumulative since ${cp.stats_reset}: timed=${timed} requested=${req}, write ${cp.write_ms}ms + sync ${cp.sync_ms}ms, buffers_written=${cp.buffers_written}${checkpointGucs(a.sql.pgSettings) ? `; currently ${checkpointGucs(a.sql.pgSettings)}` : ""}`,
        ...meta("checkpoint_pressure_counters"),
      });
    }
  }

  // JIT overhead: statements whose jit compile time (all four phases) is a large
  // share of their total exec time. JIT pays off on long analytics; on short
  // OLTP queries the compile time is pure per-call overhead. jit_* pgss fields
  // exist PG15+ (the plane is version-gated at collect).
  const jitHeavy = a.sql.jitTopStatements.filter(
    (r) => num(r.pct_jit) >= 30 && num(r.total_ms) >= 1000,
  );
  if (jitHeavy.length) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `${jitHeavy.length} statement${jitHeavy.length === 1 ? "" : "s"} spending >=30% of exec time on JIT compilation`,
      anchor: "#outliers",
      evidence: jitHeavy
        .slice(0, 3)
        .map(
          (r) =>
            `${r.pct_jit}% jit of ${r.total_ms}ms over ${r.calls} calls: ${String(r.query).slice(0, 100)}`,
        )
        .join(" | "),
      ...meta("jit_overhead"),
    });
  }
  // Scheduled-job failures (pg_cron): a concrete automation outage, upgraded
  // from the generic pg_cron nudge when we can actually see the run log. The
  // nudge only fires as a fallback when there's no run-detail visibility.
  const failingJobs = a.sql.cronJobs.filter((r) => num(r.failed_runs) > 0);
  if (failingJobs.length > 0) {
    const names = failingJobs
      .slice(0, 3)
      .map((r) => String(r.jobname))
      .join(", ");
    out.push({
      severity: "med",
      category: "Performance",
      title: `${failingJobs.length} scheduled job${failingJobs.length === 1 ? "" : "s"} failed in the last 7 days`,
      anchor: "#cron",
      evidence: `Failing: ${names}${failingJobs.length > 3 ? ", ..." : ""}`,
      ...meta("cron_job_failing"),
    });
  }
  // Cron OVERRUN: an active job whose max run duration meets/exceeds its own
  // schedule cadence overlaps itself (runaway/queued copies) - invisible to
  // failed_runs, so it hides behind a green run count. Only for schedules we can
  // confidently parse to an interval; unparseable ones are skipped.
  const overrunJobs = a.sql.cronJobs.filter((r) => {
    if (r.active === false) return false;
    const interval = parseCronIntervalSeconds(String(r.schedule ?? ""));
    return interval != null && interval > 0 && num(r.max_duration_s) >= interval;
  });
  if (overrunJobs.length > 0) {
    const worst = overrunJobs
      .slice()
      .sort((a2, b2) => num(b2.max_duration_s) - num(a2.max_duration_s))[0] as SqlRow;
    const interval = parseCronIntervalSeconds(String(worst.schedule ?? ""));
    // DDL-collision annotation (Check 4): a long-running active job holds
    // AccessShareLock on the tables its command touches for its whole run, so
    // any ALTER on those tables queues every new reader behind the waiting
    // exclusive lock (Postgres grants locks in queue order). Match overrun jobs
    // against the top-N biggest tables pg-analyser already collected.
    const collisions: string[] = [];
    const topTables = a.sql.biggestTables
      .map((t) => String(t.table))
      .filter((t) => t.includes("."));
    for (const job of overrunJobs) {
      const cmd = String(job.command ?? "");
      if (!cmd || num(job.max_duration_s) <= 60) continue;
      for (const tbl of topTables) {
        if (!cmd.toLowerCase().includes(tbl.toLowerCase())) continue;
        let note = `"${String(job.jobname)}" holds AccessShareLock on \`${tbl}\` for up to ${num(job.max_duration_s)}s per run - any ALTER TABLE on it will queue all new readers behind the waiting exclusive lock for that long (Postgres grants locks in queue order).`;
        if (/refresh\s+materialized\s+view/i.test(cmd) && !/concurrently/i.test(cmd))
          note += ` This REFRESH runs without CONCURRENTLY, taking AccessExclusiveLock on \`${tbl}\` for the whole refresh.`;
        collisions.push(note);
      }
    }
    out.push({
      severity: "med",
      category: "Performance",
      title: `${overrunJobs.length} scheduled job${overrunJobs.length === 1 ? "" : "s"} overrun the schedule cadence (worst "${String(worst.jobname)}": ${num(worst.max_duration_s)}s run vs ${interval}s interval)`,
      anchor: "#cron",
      ...(collisions.length ? { evidence: collisions.join(" ") } : {}),
      ...meta("cron_job_overrun"),
    });
  }
  // Jobs that switch statement_timeout off in their own command run unbounded
  // whatever the database-wide setting says; the overrun check cannot see a run
  // that has not ended, so name them directly.
  const timeoutOffJobs = a.sql.cronJobs.filter(
    (r) => r.active !== false && CRON_TIMEOUT_OFF_RE.test(String(r.command ?? "")),
  );
  if (timeoutOffJobs.length > 0) {
    out.push({
      severity: "low",
      category: "Performance",
      title: `${timeoutOffJobs.length} scheduled job${timeoutOffJobs.length === 1 ? "" : "s"} disable statement_timeout in their command`,
      anchor: "#cron",
      evidence: timeoutOffJobs
        .slice(0, 5)
        .map((r) => `"${String(r.jobname)}" (${String(r.schedule)})`)
        .join(", "),
      ...meta("cron_statement_timeout_off"),
    });
  }
  if (
    failingJobs.length === 0 &&
    overrunJobs.length === 0 &&
    a.sql.extensions.some((r) => String(r.name) === "pg_cron") &&
    a.sql.cronJobs.length === 0
  ) {
    // (pg_cron installed, no jobs, none failing/overrunning)
    out.push({
      severity: "low",
      category: "Performance",
      title: "pg_cron is installed - review scheduled-job run history for failures/overruns",
      anchor: "#extensions",
      ...meta("pg_cron_review"),
    });
  }

  // pg_hba weak-auth from a non-loopback source (pg_hba_file_rules, superuser).
  // NOT an SSL check: Supabase's standard pg_hba is all `host ... scram-sha-256`
  // and TLS terminates at the pooler/proxy, so host-vs-hostssl says nothing about
  // the public posture and firing on it is pure noise (it matches every project).
  // What IS actionable is a trust/password/ident rule for a non-loopback,
  // non-replication address - it admits connections with no or downgradeable
  // auth. hbaRules is only populated by a superuser --db-url (the read-only user
  // is denied the view), so this is inherently a no-PAT signal.
  if (a.sql.hbaRules.length > 0) {
    const loopback = (addr: string) =>
      addr === "" || addr === "localhost" || addr.startsWith("127.") || addr === "::1";
    const weak = a.sql.hbaRules.filter((r) => {
      const m = String(r.auth_method ?? "").toLowerCase();
      return (
        (m === "trust" || m === "password" || m === "ident") &&
        !loopback(String(r.address ?? "")) &&
        String(r.database ?? "") !== "replication"
      );
    });
    if (weak.length > 0) {
      out.push({
        severity: "med",
        category: "Security",
        title: `pg_hba allows weak/no authentication from a non-loopback address (${weak.length} rule${weak.length === 1 ? "" : "s"})`,
        anchor: "#hba",
        ...meta("hba_weak_auth"),
      });
    }
  }

  // WAL archiving is currently FAILING (both modes). Distinct from pitr_absent
  // ("not running"): here archiving IS configured but the most recent attempt
  // errored (archiver_failing, computed in SQL from last_failed > last_archived).
  // High - a stuck archiver is a live backup gap and blocks WAL recycling, so
  // the data volume grows until it recovers. A failure that already recovered
  // (last success newer) is not flagged.
  if (
    a.sql.walArchiving.length > 0 &&
    (a.sql.walArchiving[0] as SqlRow).archiver_failing === true
  ) {
    const w = a.sql.walArchiving[0] as SqlRow;
    out.push({
      severity: "high",
      category: "Capacity",
      title: `WAL archiving is failing (${num(w.failed_count)} failures, last ${String(w.last_failed_time ?? "?")})`,
      anchor: "#walarchiving",
      ...meta("archiver_failing"),
    });
  }

  // No-PAT PITR negative: the authoritative backups plane is absent, and a
  // superuser sees WAL archiving is NOT running (archive_mode off, or on with
  // nothing archived). HEDGED: archive_mode semantics on Supabase aren't a
  // guaranteed 1:1 with the PITR add-on, so this is low severity and worded as
  // "no continuous WAL archiving detected", not "PITR is off". Gated to no-PAT
  // (backups absent) so it never contradicts the authoritative pitr_enabled.
  if (!a.backups && a.sql.walArchiving.length > 0) {
    const w = a.sql.walArchiving[0] as SqlRow;
    const mode = String(w.archive_mode ?? "").toLowerCase();
    const archivingLive = (mode === "on" || mode === "always") && num(w.archived_count) > 0;
    if (!archivingLive) {
      out.push({
        severity: "low",
        category: "Capacity",
        title: "No continuous WAL archiving detected (point-in-time recovery may be off)",
        anchor: "#walarchiving",
        ...meta("pitr_absent"),
        // archive_mode / archive_command are only settable when the caller owns
        // the server. managementApi !== false = a PAT run, i.e. a hosted Supabase
        // project whose backups plane failed: point at the PITR add-on instead.
        // (No-PAT keeps the generic text: it may be self-hosted, and the note
        // names the hosted alternative.)
        ...(a.meta.managementApi !== false ? HOSTED_PITR_ABSENT : {}),
      });
    }
  }

  // Data integrity: page-checksum failures (pg_stat_database, both modes). A
  // non-zero count is on-disk corruption caught by the checksum layer - the
  // strongest integrity signal Postgres emits, so it is high severity.
  const cksum = num(a.sql.checksumFailures[0]?.checksum_failures);
  if (cksum > 0) {
    const when = a.sql.checksumFailures[0]?.checksum_last_failure;
    out.push({
      severity: "high",
      category: "Capacity",
      title: `${cksum} page-checksum failure${cksum === 1 ? "" : "s"} detected (on-disk corruption)`,
      anchor: "#infra",
      evidence: when ? `Most recent: ${String(when)}.` : undefined,
      ...meta("checksum_failure"),
    });
  }

  // Managed-schema integrity: a Supabase-managed table (auth.*, storage.*) with
  // no primary key. Every managed table ships with a PK, so a row here means the
  // schema's constraints/indexes were dropped (botched migration or the auth-
  // schema-takeover privilege escalation). The advisor's no_primary_key lint is
  // app-scoped and never inspects managed schemas, so this class is otherwise
  // invisible - the deliberate inverse of every other SQL finding's scoping.
  if (a.sql.managedNoPk.length > 0) {
    const names = a.sql.managedNoPk
      .slice(0, 4)
      .map((r) => String(r.table))
      .join(", ");
    const n = a.sql.managedNoPk.length;
    out.push({
      severity: "high",
      category: "Security",
      title: `${n} managed-schema table${n === 1 ? "" : "s"} missing a primary key (auth/storage schema tampered with)`,
      anchor: "#managednopk",
      evidence: `Missing PK on: ${names}${n > 4 ? ", ..." : ""}. Managed tables always ship with a primary key - their constraints/indexes were dropped.`,
      ...meta("managed_schema_no_pk"),
    });
  }

  // amcheck integrity findings (opt-in, superuser + extension gated in collect).
  // Each row from bt_index_check / verify_heapam is a corruption hit.
  for (const r of a.sql.amcheckIndex) {
    out.push({
      severity: "high",
      category: "Capacity",
      title: `Index corruption: ${String(r.index ?? r.name ?? "an index")} failed amcheck`,
      anchor: "#infra",
      evidence: r.message ? String(r.message) : undefined,
      ...meta("index_corruption"),
    });
  }
  for (const r of a.sql.amcheckHeap) {
    out.push({
      severity: "high",
      category: "Capacity",
      title: `Heap corruption: ${String(r.table ?? r.relation ?? "a table")} failed verify_heapam`,
      anchor: "#infra",
      evidence: r.message ? String(r.message) : undefined,
      ...meta("heap_corruption"),
    });
  }

  // index_advisor CREATE INDEX recommendations (superuser + index_advisor/hypopg
  // gated in collect). Each row is a heavy statement with concrete DDL that
  // lowers its planner cost - strictly more actionable than the generic seq-scan
  // / fk-unindexed findings (it names the exact index), so it stands on its own.
  // Cap to the top few to avoid flooding a report with a wall of DDL.
  const toArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.map(String) : typeof v === "string" && v.length > 0 ? [v] : [];
  // Skip DDL that targets a managed schema (auth., storage., realtime., ...):
  // the user does not own those tables, platform migrations may fight a
  // hand-added index, and the statements there are typically sub-ms lookups
  // that hypopg can always shave a little cost off. Unqualified DDL is kept.
  const ddlSchema = (s: string): string | undefined =>
    /\bon\s+(?:only\s+)?(?:"([^"]+)"|([A-Za-z_][\w$]*))\s*\./i.exec(s)?.slice(1).find(Boolean);
  for (const r of (a.sql.indexAdvisor ?? []).slice(0, 5)) {
    const stmts = toArr(r.index_statements)
      .filter((s) => /create index/i.test(s))
      .filter((s) => {
        const schema = ddlSchema(s);
        return schema == null || isAppSchema(schema);
      });
    if (stmts.length === 0) continue;
    const ddl = stmts.join(";\n");
    const calls = r.calls != null ? num(r.calls) : null;
    const meanMs = r.mean_ms != null ? num(r.mean_ms) : null;
    const shape =
      calls != null && meanMs != null
        ? ` (${calls.toLocaleString()} calls, ${meanMs.toFixed(2)} ms mean in the stats window)`
        : "";
    out.push({
      severity: "med",
      category: "Performance",
      title: `index_advisor suggests ${stmts.length} index${stmts.length === 1 ? "" : "es"} for a heavy query`,
      anchor: "#outliers",
      evidence: `${ddl}\n\nFor query${shape}: ${String(r.query ?? "")}`,
      ...meta("index_advisor_rec"),
    });
  }
  // Signpost: index_advisor is installed but batch analysis over the normalized
  // statement cache produced nothing (it can't type generic $1 params). Point
  // the reader at the per-query dashboard advisor, which has real literals -
  // so a 0-result isn't misread as "provably well-indexed". Only when installed
  // AND no recommendations came back.
  const iaInstalled =
    a.sql.extensions.some((e) => String(e.name) === "index_advisor") &&
    a.sql.extensions.some((e) => String(e.name) === "hypopg");
  if (iaInstalled && (a.sql.indexAdvisor ?? []).length === 0) {
    out.push({
      severity: "low",
      category: "Performance",
      title: "index_advisor found no automated recommendations - run it per-query",
      anchor: "#outliers",
      ...meta("index_advisor_signpost"),
    });
  }

  // Unlogged tables in app schemas (relpersistence='u', both tiers): not
  // crash-safe - truncated on crash/failover. Awareness-level durability finding
  // with no advisor equivalent; aggregate so many scratch tables don't flood.
  const unlogged = (a.sql.unloggedTables ?? []).map((r) => String(r.table));
  if (unlogged.length > 0) {
    const shown = unlogged.slice(0, 5).join(", ");
    const more = unlogged.length > 5 ? ` (+${unlogged.length - 5} more)` : "";
    out.push({
      severity: "med",
      category: "Capacity",
      title: `${unlogged.length} unlogged table${unlogged.length === 1 ? "" : "s"} - data lost on crash/failover`,
      anchor: "#tables",
      evidence: `${shown}${more}`,
      ...meta("unlogged_table"),
    });
  }

  // Config tuning (static GUC sanity, from pgSettings - both modes).
  out.push(...configTuningFindings(a));
  // Pending restarts, config-file errors and instance-sized parameters at stock
  // values (work-pg-analyser#56); each skips on an analysis.json that predates its plane.
  out.push(...configStateFindings(a));
  out.push(...lockForensicsFindings(a));
  out.push(...contentionEpisodeFindings(a));
  out.push(...liveLockContentionFindings(a));
  out.push(...lockWaveFindings(a));
  out.push(...restartLogFindings(a));
  out.push(...corruptionLogFindings(a));
  // Collation version drift (work-pg-analyser#52): recorded vs actual collation
  // version, dependent indexes, log warnings (see collation.ts).
  const collation = collationFinding(a);
  if (collation) out.push(collation);

  // Security config (auth / network / SSL) - pg-analyser-original Security findings.
  out.push(...securityConfigFindings(a));

  out.sort(
    (x, y) =>
      SEV_RANK[x.severity] - SEV_RANK[y.severity] || CAT_RANK[x.category] - CAT_RANK[y.category],
  );
  return out;
}

/**
 * Confirmed-healthy observations - the counterweight to findings. Only emitted
 * when the underlying signal was actually COLLECTED and is genuinely good; on a
 * degraded/unreachable project we assert nothing (absence of data is not
 * health). Each positive mirrors a finding's threshold, so a positive and its
 * corresponding finding are mutually exclusive by construction.
 */
export function derivePositives(a: Analysis): Positive[] {
  const out: Positive[] = [];
  const errored = new Set(a.errors.map((e) => e.source));
  const set = settingsMap(a.sql.pgSettings);
  const advisorLints = new Set(a.advisors.performance.map((l) => String(l.name)));

  // Never claim health when diagnostics were incomplete. In no-PAT mode the
  // project status is simply unknown (no Management API) - that's NOT degraded,
  // full SQL + trends were still collected - so gate on status only when the
  // Management API was available (mirrors the report banner logic).
  const degraded = a.meta.managementApi !== false && a.meta.status !== "ACTIVE_HEALTHY";
  if (degraded || errored.has("sql:dbSize")) return out;

  // Lock-wait logging on: the affirmative counterpart to lock_forensics. A
  // project that logged a lock cascade did so BECAUSE this was on.
  if (set.get("log_lock_waits") === "on")
    out.push({
      category: "Performance",
      title: "Lock-wait logging is enabled (log_lock_waits=on)",
    });

  // Restart history: every restart in the scanned log started from a clean
  // control file and none was cut off mid-stop (restartLogFindings owns the rest).
  const rl = a.sql.restartLog;
  if (rl && rl.restarts.length > 0) {
    const allClean = rl.restarts.every(
      (r) => r.verdict === "clean" || r.verdict === "clean_stop_unseen",
    );
    if (allClean)
      out.push({
        category: "Capacity",
        title: `${rl.total} restart${rl.total === 1 ? "" : "s"} in the scanned server log started from a clean shutdown (${restartScanSpan(rl)})`,
      });
  } else if (rl && rl.total === 0) {
    // A stats_reset outside every covered stretch means the restart that
    // reset it is in log text we could not read (a gap, a .gz rotation) -
    // say so, or "no restart" reads as contradicting the reset date.
    const resetAt = checkpointerResetAt(a);
    const covered = (rl.coverage?.segments ?? []).some((s) => {
      const from = Date.parse(`${s.from.replace(" ", "T")}Z`) / 1000;
      const to = Date.parse(`${s.to.replace(" ", "T")}Z`) / 1000;
      return resetAt != null && resetAt >= from - 600 && resetAt <= to + 600;
    });
    // Only a reset INSIDE the scanned window but in a gap is worth naming; one
    // older than every readable line just predates log retention.
    const firstFrom = rl.coverage?.segments?.[0]?.from;
    const afterStart =
      firstFrom != null &&
      resetAt != null &&
      resetAt >= Date.parse(`${firstFrom.replace(" ", "T")}Z`) / 1000;
    const resetNote =
      resetAt != null && rl.coverage?.segments?.length && !covered && afterStart
        ? `; pg_stat_checkpointer.stats_reset ${new Date(resetAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC falls outside the covered log, so the restart behind it was not in readable log text`
        : "";
    out.push({
      category: "Capacity",
      title: `No restart in the scanned server log (${restartScanSpan(rl)})${resetNote}`,
    });
  }

  // Trend-health counterweights to the capacity findings (data-aware: only when
  // there's a real window). A finding and its positive are mutually exclusive.
  const tpoints = (title: string) => a.trends.find((t) => t.title === title)?.points ?? [];
  const cpuPts = tpoints("CPU utilization (%)");
  if (sufficient(cpuPts)) {
    const s = trendStat(cpuPts)!;
    const hot =
      sustainedFrac(cpuPts, THRESHOLDS.cpuSustainedHighPct, ">=") >= THRESHOLDS.cpuSustainedFrac;
    const oversized =
      s.spanDays >= THRESHOLDS.cpuOversizeMinDays && s.p95 <= THRESHOLDS.cpuOversizePct;
    // "Well-provisioned" is a claim about the instance running now, so on a
    // window longer than recentSignalDays it is judged on that recent stretch
    // (a 90d mean blends compute sizes and growth phases) and needs its p95
    // below the sustained-high line, not just a low mean.
    const lastT = (cpuPts[cpuPts.length - 1] as Point).t;
    const recentPts =
      s.spanDays > THRESHOLDS.recentSignalDays
        ? cpuPts.filter((p) => lastT - p.t <= THRESHOLDS.recentSignalDays * 86400)
        : cpuPts;
    const r = recentPts.length >= 2 ? trendStat(recentPts) : null;
    if (!hot && !oversized && r && r.p95 < THRESHOLDS.cpuSustainedHighPct)
      out.push({
        category: "Capacity",
        title: `CPU well-provisioned: avg ${Math.round(r.mean)}%, p95 ${Math.round(r.p95)}% over the last ${Math.round(r.spanDays)}d`,
      });
  }
  const memPts = tpoints("Memory used (%)");
  if (sufficient(memPts)) {
    const s = trendStat(memPts)!;
    // Suppress the healthy-memory positive when the paging finding is firing:
    // occupancy can look fine while the working set pages to disk, and asserting
    // "healthy" next to a "paging to disk" finding reads as a contradiction.
    const avgV = (pts: Point[]) =>
      pts.length ? pts.reduce((a2, p) => a2 + p.v, 0) / pts.length : 0;
    const pagingActive =
      avgV(tpoints("Major page faults/s")) >= THRESHOLDS.majorFaultsPerSec ||
      avgV(tpoints("Swap-in pages/s")) >= THRESHOLDS.swapInPagesPerSec;
    if (
      !pagingActive &&
      sustainedFrac(memPts, THRESHOLDS.memSustainedHighPct, ">=") < THRESHOLDS.memSustainedFrac
    )
      out.push({
        category: "Capacity",
        title: `Memory within healthy range: avg ${Math.round(s.mean)}%, peak ${Math.round(s.max)}% over ${Math.round(s.spanDays)}d`,
      });
  }
  // Resize-aware: trend reconstructed used-bytes (continuous across a resize),
  // so we never claim "stable" by trending the used-% across a resize cliff.
  // When the series is too short to trust, emit NOTHING (neither the
  // false-calm nor a scary claim).
  const diskProj = projectDataDisk(
    tpoints("Disk used (%)"),
    tpoints("Disk size (bytes)"),
    THRESHOLDS.diskResizeStepFrac,
    THRESHOLDS.diskResizeMinAbsoluteBytes,
  );
  if (diskProj?.sufficient) {
    const trustHorizon = Math.min(THRESHOLDS.diskFillHorizonDays, 3 * diskProj.spanDays);
    const filling =
      diskProj.rising && diskProj.daysToFull != null && diskProj.daysToFull <= trustHorizon;
    if (!filling) {
      const absNote =
        diskProj.usedBytesNow != null && diskProj.sizeBytesNow != null
          ? `${bytesGb(diskProj.usedBytesNow)} of ${bytesGb(diskProj.sizeBytesNow)} (${Math.round(diskProj.usedPctNow)}%)`
          : `${Math.round(diskProj.usedPctNow)}% used`;
      out.push({
        category: "Capacity",
        title: `Disk stable: ${absNote}, no fill risk over ${Math.round(diskProj.spanDays)}d`,
      });
    }
  }

  // Mirror the finding's volume gate: don't praise a tiny/idle DB's ratio. null
  // (pre-field analysis.json) falls back to ratio-only for back-compat.
  const cachePraiseOk =
    a.sql.cacheBlocksAccessed == null || a.sql.cacheBlocksAccessed >= THRESHOLDS.cacheHitMinBlocks;
  if (cachePraiseOk && a.sql.cacheHitPct != null && a.sql.cacheHitPct >= THRESHOLDS.cacheHitPct) {
    out.push({
      category: "Performance",
      title: `Cache hit ratio ${a.sql.cacheHitPct}% (>= ${THRESHOLDS.cacheHitPct}% target)${shortWindowNote(a)}`,
    });
  }
  const totalPolicies = a.sql.rlsPolicies.length;
  const unwrapped = a.sql.rlsPolicies.filter((r) => r.unwrapped_auth === true).length;
  // Don't claim "all wrapped" if the advisor's auth_rls_initplan lint says
  // otherwise (its detection can differ from ours - defer to the advisor).
  if (totalPolicies > 0 && unwrapped === 0 && !advisorLints.has("auth_rls_initplan")) {
    out.push({
      category: "Performance",
      title: `All ${totalPolicies} RLS ${totalPolicies === 1 ? "policy wraps" : "policies wrap"} auth in a subselect`,
    });
  }
  if (
    totalPolicies > 0 &&
    !errored.has("sql:rlsUnindexed") &&
    appRows(a.sql.rlsUnindexed).length === 0
  ) {
    out.push({ category: "Performance", title: "All application RLS policy columns are indexed" });
  }
  // Mirror the finding's mutual exclusivity: don't claim "no unused indexes" when
  // the advisor reported some (its scope is authoritative), nor when our own
  // application-schema scan finds any.
  if (
    !errored.has("sql:indexStats") &&
    !advisorLints.has("unused_index") &&
    appRows(a.sql.indexStats).length > 0 &&
    appRows(a.sql.indexStats).filter((r) => r.unused === true).length === 0
  ) {
    out.push({ category: "Performance", title: "No unused indexes" });
  }
  if (
    a.upgrade?.current_app_version &&
    a.upgrade.latest_app_version &&
    a.upgrade.current_app_version === a.upgrade.latest_app_version
  ) {
    out.push({ category: "Performance", title: "Postgres is on the latest platform version" });
  }
  if (set.get("statement_timeout") !== "0" && set.get("statement_timeout") != null) {
    const optOut = a.sql.cronJobs.filter(
      (r) => r.active !== false && CRON_TIMEOUT_OFF_RE.test(String(r.command ?? "")),
    ).length;
    out.push({
      category: "Performance",
      title: optOut
        ? `statement_timeout is configured (${optOut} scheduled job${optOut === 1 ? "" : "s"} switch it off in their command)`
        : "statement_timeout is configured",
    });
  }
  // Meaningful negatives: an empty plane that was actually COLLECTED is a
  // healthy affirmative, not silence. Guard on the errored set so a
  // not-collected plane never renders as a false positive.
  if (!errored.has("sql:replicationSlots") && a.sql.replicationSlots.length === 0) {
    out.push({ category: "Capacity", title: "No replication slots retaining WAL" });
  }
  if (!errored.has("sql:topByWal") && a.sql.topByWal.length === 0) {
    out.push({ category: "Performance", title: "No WAL-heavy statements in the window" });
  }
  // Capacity
  if (a.disk?.usedBytes != null && a.disk.availBytes != null) {
    const total = a.disk.usedBytes + a.disk.availBytes;
    if (total > 0 && a.disk.usedBytes / total < THRESHOLDS.diskFullFrac) {
      out.push({
        category: "Capacity",
        title: `Disk ${Math.round((a.disk.usedBytes / total) * 100)}% full (headroom available)`,
      });
    }
  }
  const conns = clientBackendCount(a.sql.connections);
  const maxConn = num(set.get("max_connections"));
  if (
    !errored.has("sql:connections") &&
    maxConn > 0 &&
    conns / maxConn < THRESHOLDS.directConnFrac
  ) {
    out.push({
      category: "Capacity",
      title: `Connections at ${Math.round((conns / maxConn) * 100)}% of max (${conns}/${maxConn})`,
    });
  }
  const maxXidPct = a.sql.txidWraparound.reduce((mx, r) => Math.max(mx, num(r.pct_wraparound)), 0);
  if (!errored.has("sql:txidWraparound") && maxXidPct < THRESHOLDS.txidWarnPct) {
    out.push({ category: "Capacity", title: "Transaction-ID wraparound headroom is healthy" });
  }
  if (a.backups?.pitr_enabled) {
    out.push({ category: "Capacity", title: "Point-in-time recovery (PITR) is enabled" });
  }
  // No-PAT proxy for PITR: the authoritative backups plane is absent, but a
  // superuser --db-url can see whether continuous WAL archiving is actually
  // running. archive_mode on/always + a non-zero archived_count = WAL is being
  // shipped, the mechanism PITR relies on. This is an INFERENCE about the DB,
  // not the platform add-on flag, so it is worded as "WAL archiving active" and
  // only emitted when the Management API's backups plane wasn't collected (so it
  // never contradicts the authoritative flag above).
  if (!a.backups && a.sql.walArchiving.length > 0) {
    const w = a.sql.walArchiving[0] as SqlRow;
    const mode = String(w.archive_mode ?? "").toLowerCase();
    // Not while it is actively failing - a stuck archiver must not read as green.
    if (
      (mode === "on" || mode === "always") &&
      num(w.archived_count) > 0 &&
      w.archiver_failing !== true
    ) {
      out.push({
        category: "Capacity",
        title:
          "Continuous WAL archiving is active (archive_mode=on, archiver healthy) - the WAL shipping PITR relies on; the PITR add-on itself is only visible with a PAT",
      });
    }
  }
  // Security config counterweights (only when the plane was collected - PAT).
  const scfg = a.security;
  if (scfg) {
    const nr = scfg.networkRestrictions;
    if (nr) {
      const cidrs = [...(nr.config?.dbAllowedCidrs ?? []), ...(nr.config?.dbAllowedCidrsV6 ?? [])];
      const openCidr = (c: string) => c === "0.0.0.0/0" || c === "::/0";
      if (cidrs.length > 0 && !cidrs.some(openCidr))
        out.push({ category: "Security", title: "Database network restrictions are configured" });
    }
    if (scfg.sslEnforcement?.currentConfig.database === true)
      out.push({ category: "Security", title: "SSL enforcement is on" });
    const auth = scfg.auth;
    if (auth) {
      if (auth.mailer_autoconfirm === false)
        out.push({ category: "Security", title: "Email confirmation is required for signups" });
      if (
        auth.mfa_totp_verify_enabled === true ||
        auth.mfa_phone_verify_enabled === true ||
        auth.mfa_web_authn_verify_enabled === true
      )
        out.push({ category: "Security", title: "At least one MFA factor is enabled" });
    }
  }
  // Edge functions all healthy (only when there are functions with real traffic).
  const fnsWithTraffic = a.functionStats.filter((f) => f.requests >= THRESHOLDS.fnMinRequests);
  if (
    fnsWithTraffic.length > 0 &&
    fnsWithTraffic.every((f) => f.serverErr / f.requests < THRESHOLDS.fnErrWarnFrac)
  ) {
    out.push({
      category: "Performance",
      title: `All ${fnsWithTraffic.length} active edge ${fnsWithTraffic.length === 1 ? "function is" : "functions are"} within the 5xx budget`,
    });
  }
  return out;
}
