/**
 * Pure server-log freeze-warning parser. Extracts freeze-warning entries from
 * Postgres server logs. Returns null if the log contains no freeze evidence.
 *
 * Two different signals share this file, and they are not interchangeable:
 *
 * 1. The wraparound warning. varsup.c (xid) and multixact.c (multixact) log it
 *    once the counter is within a fixed distance of the wrap limit:
 *      WARNING:  database "postgres" must be vacuumed within 123456 transactions
 *      WARNING:  database "postgres" must be vacuumed before 123456 more MultiXactIds are used
 *    The distance is 40M on PG14-18 (xidWarnLimit / multiWarnLimit =
 *    wrapLimit - 40000000) and 100M on PG19 (REL_19_STABLE: - 100000000). The
 *    name is replaced by "with OID n" when the database name cannot be read.
 *
 * 2. The VACUUM cutoff warning. vacuum.c logs it on every VACUUM of every
 *    relation whose OldestXmin (or OldestMxact) is older than the safe cutoff.
 *    PG15 and earlier (vacuum_set_xid_limits) word it "oldest xmin is far in
 *    the past" / "oldest multixact is far in the past"; PG16+
 *    (vacuum_get_cutoffs) "cutoff for removing and freezing tuples is far in
 *    the past" / "cutoff for freezing multixacts is far in the past". The test
 *    is against autovacuum_freeze_max_age (PG16+: horizon age > it; PG15 and
 *    earlier: horizon age > it minus the effective freeze_min_age), far short
 *    of the wrap limit. It says the horizon is held back, not that wraparound
 *    is near, so the finding grades it by the measured freeze age.
 *
 * Both stderr ("... WARNING:  msg") and csvlog rows parse.
 *
 * This is a parallel to locklog.ts (lockWaveSummary) - a read-only, pure parser
 * for retrospective analysis from the logs. freezeLogFinding (below) turns the
 * summary into the wraparound_log_warning finding, in this module the way
 * stmttimeout.ts keeps its own.
 */

import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import { csvColumns, parseCsvFields, RE_CSV_START } from "./locklog.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

export interface FreezeSummary {
  /** Smallest "must be vacuumed within N transactions" seen (xid wrap warning). */
  mustVacuumWithin: number | null;
  /** Smallest "must be vacuumed before N more MultiXactIds" seen (multixact wrap warning). */
  mustVacuumMultixactsBefore: number | null;
  /** Xmin-cutoff warnings: PG15 "oldest xmin" and PG16+ "cutoff for removing and freezing tuples". */
  oldestXminWarnings: number;
  /** Multixact-cutoff warnings: PG15 "oldest multixact" and PG16+ "cutoff for freezing multixacts". */
  oldestMultixactWarnings: number;
  antiWraparoundVacuums: number;
  relations: string[];
  samples: string[];
}

// Pattern 1: wrap warning - the worst is the smallest N. "database "x"" or, when
// the name cannot be resolved, "database with OID n".
const DB = String.raw`database\s+(?:"[^"]+"|with\s+OID\s+\d+)`;
const mustVacuumPattern = new RegExp(
  String.raw`WARNING:\s+${DB}\s+must\s+be\s+vacuumed\s+within\s+(\d+)\s+transactions`,
);
const mustVacuumMultixactPattern = new RegExp(
  String.raw`WARNING:\s+${DB}\s+must\s+be\s+vacuumed\s+before\s+(\d+)\s+more\s+MultiXactIds?\s+(?:is|are)\s+used`,
);
// Pattern 2: VACUUM cutoff warnings - a count of occurrences, per kind.
const oldestXminPattern =
  /WARNING:\s+(?:oldest\s+xmin|cutoff\s+for\s+removing\s+and\s+freezing\s+tuples)\s+is\s+far\s+in\s+the\s+past/;
const oldestMultixactPattern =
  /WARNING:\s+(?:oldest\s+multixact|cutoff\s+for\s+freezing\s+multixacts)\s+is\s+far\s+in\s+the\s+past/;
// Pattern 3: "automatic aggressive vacuum to prevent wraparound of table" - extract relation name.
const antiVacuumPattern =
  /LOG:\s+automatic\s+aggressive\s+vacuum\s+to\s+prevent\s+wraparound\s+of\s+table\s+"([^"]+)"/;

const RE_CANDIDATE = /far\s+in\s+the\s+past|must\s+be\s+vacuumed|prevent\s+wraparound/;

/**
 * The text the patterns run on, and the sample to keep. A stderr line is both.
 * A csvlog row has severity and message in separate columns, so rebuild
 * "SEVERITY:  message"; the sample is then "timestamp SEVERITY:  message" and
 * never the row, which also carries the client address, application name and
 * the statement that was running (PRIVACY, as in locklog.ts).
 */
function lineText(line: string): { text: string; sample: string } {
  if (RE_CSV_START.test(line)) {
    const fields = parseCsvFields(line);
    if (csvColumns(fields)) {
      const text = `${fields[11]}:  ${fields[13] ?? ""}`;
      return { text, sample: `${fields[0]} ${text}` };
    }
  }
  return { text: line, sample: line };
}

/**
 * Parse freeze warnings and anti-wraparound vacuum evidence from raw server log
 * text. Returns null if no freeze evidence is found.
 */
export function parseFreezeLog(text: string): FreezeSummary | null {
  if (!text || typeof text !== "string") {
    return null;
  }

  const lines = text.split("\n");
  let mustVacuumWithin: number | null = null;
  let mustVacuumMultixactsBefore: number | null = null;
  let oldestXminWarnings = 0;
  let oldestMultixactWarnings = 0;
  let antiWraparoundVacuums = 0;
  const relations = new Set<string>();
  const samples: string[] = [];
  const maxSamples = 10;
  // Measured: a single forced-autovacuum pass over a real cluster logged 320
  // anti-wraparound lines naming ~160 distinct relations. Unbounded, that set
  // lands verbatim in analysis.json and the report, so cap it - the point is
  // "which tables, roughly", not a complete inventory.
  const maxRelations = 20;

  for (const line of lines) {
    // Cheap prefilter: skips the csv field split for the other ~all rows of a
    // 20 MB tail. Every pattern below contains one of these phrases.
    if (!RE_CANDIDATE.test(line)) continue;
    const { text: t, sample } = lineText(line);
    const keep = () => {
      if (samples.length < maxSamples) samples.push(sample);
    };

    const mustMatch = t.match(mustVacuumPattern);
    if (mustMatch) {
      const val = Number(mustMatch[1]) || 0;
      if (mustVacuumWithin === null || val < mustVacuumWithin) {
        mustVacuumWithin = val;
      }
      keep();
    }

    const mustMxMatch = t.match(mustVacuumMultixactPattern);
    if (mustMxMatch) {
      const val = Number(mustMxMatch[1]) || 0;
      if (mustVacuumMultixactsBefore === null || val < mustVacuumMultixactsBefore) {
        mustVacuumMultixactsBefore = val;
      }
      keep();
    }

    if (oldestXminPattern.test(t)) {
      oldestXminWarnings++;
      keep();
    }

    if (oldestMultixactPattern.test(t)) {
      oldestMultixactWarnings++;
      keep();
    }

    const antiMatch = t.match(antiVacuumPattern);
    if (antiMatch) {
      antiWraparoundVacuums++;
      if (relations.size < maxRelations) relations.add(antiMatch[1]!);
      keep();
    }
  }

  const hasEvidence =
    mustVacuumWithin !== null ||
    mustVacuumMultixactsBefore !== null ||
    oldestXminWarnings > 0 ||
    oldestMultixactWarnings > 0 ||
    antiWraparoundVacuums > 0;
  if (!hasEvidence) {
    return null;
  }

  return {
    mustVacuumWithin,
    mustVacuumMultixactsBefore,
    oldestXminWarnings,
    oldestMultixactWarnings,
    antiWraparoundVacuums,
    relations: Array.from(relations),
    samples,
  };
}

// ---------------------------------------------------------------------------
// The finding (wraparound_log_warning)
// ---------------------------------------------------------------------------

/** An xmin holder SQL already found (slot, prepared transaction, backend, standby). */
export interface XminHolder {
  type: string;
  name: string;
  age: number;
}

interface Measured {
  age: number;
  remaining: number;
}

/** The widest wrap-warn distance of any release (PG19 100M; PG14-18 40M). */
const WRAP_WARN_MAX = THRESHOLDS.freezeWarnRemainingPg19;

/**
 * server_version_num of the connected server, from the collected pgSettings
 * `server_version` ("19.0 (Debian ...)", "17.6", "19beta1"): the major times
 * 10000. The pgSettings plane carries no server_version_num, and the wrap-warn
 * distance only changes at a major. Null when the plane is absent or
 * unparseable.
 */
export function serverVersionNum(a: Analysis): number | null {
  const v = (a.sql.pgSettings ?? []).find((r) => r.name === "server_version")?.setting;
  const m = /^\s*(\d+)/.exec(String(v ?? ""));
  return m?.[1] ? Number(m[1]) * 10000 : null;
}

/**
 * Distance from the wrap limit at which Postgres starts logging "must be
 * vacuumed within / before" (xidWarnLimit and multiWarnLimit): 40M on
 * PG14-18, 100M from PG19 (REL_19_STABLE varsup.c and multixact.c). An unknown
 * version gets the PG14-18 value, the narrower line, so no card is graded on a
 * warning Postgres may not be logging.
 */
export function wrapWarnRemaining(versionNum: number | null): number {
  return versionNum != null && versionNum >= 190000
    ? THRESHOLDS.freezeWarnRemainingPg19
    : THRESHOLDS.freezeWarnRemaining;
}

const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");
const cell = (v: unknown): number => (v == null || v === "" ? Number.NaN : Number(v));
const plural = (n: number, one: string, many: string): string =>
  `${fmt(n)} ${n === 1 ? one : many}`;

/**
 * Worst measured age and smallest remaining over the rows of one wraparound
 * plane (txidWraparound / databaseFreezeAge for xids, multixactWraparound for
 * multixacts). `remaining` is the column the SQL computes; an older stored
 * snapshot without it falls back to the same ceiling minus the age. Null when
 * no row gives a number (plane empty or errored).
 */
function measured(rows: SqlRow[], ageKey: string): Measured | null {
  let age = Number.NEGATIVE_INFINITY;
  let remaining = Number.POSITIVE_INFINITY;
  for (const r of rows) {
    const a = cell(r[ageKey]);
    const rem0 = cell(r.remaining);
    if (Number.isFinite(a)) age = Math.max(age, a);
    const rem = Number.isFinite(rem0)
      ? rem0
      : Number.isFinite(a)
        ? THRESHOLDS.XID_CEILING - a
        : Number.NaN;
    if (Number.isFinite(rem)) remaining = Math.min(remaining, rem);
  }
  if (!Number.isFinite(remaining)) return null;
  return { age: Number.isFinite(age) ? age : THRESHOLDS.XID_CEILING - remaining, remaining };
}

function describeAge(label: string, unit: string, m: Measured | null): string {
  return m
    ? `${label} freeze age in this run: ${fmt(m.age)} ${unit} old, ${fmt(m.remaining)} remaining before the ceiling.`
    : `${label} freeze age was not measured in this run.`;
}

function holderEvidence(holders: XminHolder[], checked: boolean, cutoff: boolean): string {
  if (holders.length > 0) {
    const sorted = [...holders].sort((x, y) => y.age - x.age);
    const shown = sorted
      .slice(0, 3)
      .map((h) => `${h.type} ${h.name} (${fmt(h.age)} XIDs)`)
      .join("; ");
    const more = sorted.length > 3 ? `; ${sorted.length - 3} more` : "";
    return `xmin holders found by SQL in this run: ${shown}${more} (see xmin_horizon_blocked).`;
  }
  if (!checked) return "The holder queries did not all run, so holders are unknown.";
  return `No xmin holder older than ${fmt(THRESHOLDS.xminHolderAge)} XIDs in the holder queries (slots, prepared transactions, backends, standbys)${cutoff ? ": the logged holder may have gone since, or be one SQL cannot see" : ""}.`;
}

/**
 * Server-log freeze finding. HIGH for Postgres's own wrap warning ("must be
 * vacuumed within / before ..."): varsup.c and multixact.c emit it only inside
 * the warn distance of the wrap limit. The "far in the past" cutoff warnings
 * fire at autovacuum_freeze_max_age (vacuum.c), so on their own they grade by
 * what the run measured: HIGH only when the measured remaining of the same
 * kind (xid for xmin, multixact for multixact) is already inside
 * wrapWarnRemaining(server version), else MED. Without a measurement they stay
 * MED: the log cannot say how far the wrap limit is, and it cannot name the
 * holder either, so the evidence lists what SQL found and says when it found
 * nothing.
 *
 * holdersChecked: all four holder planes ran (replication slots, prepared
 * transactions, backends, standbys), so an empty list means "none over the
 * threshold", not "not looked".
 */
export function freezeLogFinding(
  a: Analysis,
  holders: XminHolder[],
  holdersChecked: boolean,
): Finding | null {
  const log = a.sql.freezeLog;
  if (!log) return null;
  const mustXid = log.mustVacuumWithin;
  const mustMx = log.mustVacuumMultixactsBefore ?? null;
  const xmin = log.oldestXminWarnings;
  const mx = log.oldestMultixactWarnings ?? 0;
  const wrap = mustXid !== null || mustMx !== null;
  if (!wrap && xmin === 0 && mx === 0) return null;

  const xidNow = measured([...a.sql.txidWraparound, ...a.sql.databaseFreezeAge], "xid_age");
  const mxNow = measured(a.sql.multixactWraparound, "mxid_age");
  const ver = serverVersionNum(a);
  const warnAt = wrapWarnRemaining(ver);
  const tight =
    (xmin > 0 && xidNow !== null && xidNow.remaining <= warnAt) ||
    (mx > 0 && mxNow !== null && mxNow.remaining <= warnAt);
  const severity = wrap || tight ? "high" : "med";

  const cutoffN = xmin + mx;
  const wrapParts = [
    ...(mustXid !== null ? [`must vacuum within ${fmt(mustXid)} transactions`] : []),
    ...(mustMx !== null ? [`must vacuum before ${fmt(mustMx)} more MultiXactIds are used`] : []),
  ];
  const kinds = [...(xmin > 0 ? ["xmin"] : []), ...(mx > 0 ? ["multixact"] : [])].join(" and ");
  const title = wrap
    ? `Server log shows freeze warnings: ${wrapParts.join("; ")}`
    : `VACUUM ${kinds} cutoff held back far in the past (${plural(cutoffN, "server-log warning", "server-log warnings")})`;

  const ev: string[] = [];
  if (wrap) {
    ev.push(`Wrap warning in the server log: ${wrapParts.join("; ")}.`);
    // The warning names the cluster's oldest database and is dated; the
    // measurement is this run's connected database. A measurement clear of the
    // warn distance means one of those differs from what the log saw.
    // Without a known version only the widest distance proves "clear".
    const clearAt = ver == null ? WRAP_WARN_MAX : warnAt;
    const clear =
      (mustXid !== null && xidNow !== null && xidNow.remaining > clearAt) ||
      (mustMx !== null && mxNow !== null && mxNow.remaining > clearAt);
    if (clear)
      ev.push(
        "The measured remaining below is clear of the warn distance, so the logged warning predates a recovery or names another database in the cluster: check the log line's date and database name.",
      );
  }
  if (cutoffN > 0) {
    const counts = [
      ...(xmin > 0 ? [`${fmt(xmin)} xmin-cutoff`] : []),
      ...(mx > 0 ? [`${fmt(mx)} multixact-cutoff`] : []),
    ].join(" and ");
    ev.push(
      `${counts} warning(s) ("cutoff for removing and freezing tuples is far in the past" / "cutoff for freezing multixacts is far in the past" on PG16+; "oldest xmin" / "oldest multixact is far in the past" on PG15 and earlier).`,
      "Postgres logs it once per VACUUM of each relation whose cutoff is older than autovacuum_freeze_max_age (PG15 and earlier: autovacuum_freeze_max_age minus the effective vacuum_freeze_min_age), so the count follows vacuum activity. It says the horizon is held back; the wrap limit can still be far away.",
    );
    if (mx > 0)
      ev.push(
        "The multixact test uses an effective freeze age that shrinks when multixact member storage is filling, so it can fire at a low multixact age.",
      );
  }
  const seen = [
    ...(xmin > 0 || mustXid !== null ? [describeAge("XID", "XIDs", xidNow)] : []),
    ...(mx > 0 || mustMx !== null ? [describeAge("Multixact", "MultiXactIds", mxNow)] : []),
  ];
  if (seen.length) ev.push(seen.join(" "));
  if (cutoffN > 0) {
    const basis =
      ver == null
        ? "Postgres's PG14-18 wrap-warn distance; the server version was not collected"
        : `Postgres's wrap-warn distance on PG${ver / 10000}`;
    ev.push(`Graded high at ${fmt(warnAt)} or fewer remaining (${basis}), else med.`);
  }
  ev.push(holderEvidence(holders, holdersChecked, cutoffN > 0));
  if (log.antiWraparoundVacuums > 0)
    ev.push(
      `${log.antiWraparoundVacuums} anti-wraparound vacuum(s) logged${log.relations.length ? ` on ${log.relations.join(", ")}` : ""}.`,
    );
  const line = log.samples.find((s) => /far\s+in\s+the\s+past|must\s+be\s+vacuumed/.test(s));
  if (line) ev.push(`Log line: "${line.length > 240 ? `${line.slice(0, 240)}...` : line}"`);
  ev.push(
    severity === "high"
      ? "Priority: clear any xmin holder, then VACUUM the oldest tables."
      : "Clear the holder before the freeze age climbs further; the warning stops once a VACUUM's cutoff is back inside autovacuum_freeze_max_age.",
  );

  return {
    severity,
    category: "Capacity",
    title,
    evidence: ev.join(" "),
    anchor: "#txid",
    ...meta("wraparound_log_warning"),
  };
}
