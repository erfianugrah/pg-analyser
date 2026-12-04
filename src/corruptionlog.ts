/**
 * Data-corruption signatures in the server log (work-pg-analyser#55).
 *
 * The SQL-side checks (freeze_blocked_no_holder, amcheck, checksum_failures) see
 * the state of the files; the server log is the only record of the errors the
 * server raised when it met the damage - and of how often. A table whose tuples
 * were hinted committed while pg_xact says aborted raises `uncommitted xmin N
 * needs to be frozen` from every vacuum of it, so autovacuum fails on that table
 * again and again, relfrozenxid cannot advance, and the log fills with XX001
 * errors nobody reads. amcheck's verify_heapam does not report that state (see
 * the howToVerify text and the verification in AGENTS.md).
 *
 * What counts. A line (stderr, csvlog or jsonlog, any mix) whose error message is
 * one of FAMILIES below, or whose SQLSTATE is XX001 data_corrupted / XX002
 * index_corrupted. SQLSTATE is read where the line carries it: csvlog column 13
 * (sql_state_code; message is column 14, context 19, application_name 23 - the
 * column list in the runtime-config-logging page, "Using CSV-Format Log
 * Output"), jsonlog `state_code`, and for stderr only when log_line_prefix has
 * `%e`. XX000 internal_error is NOT evidence by itself: it is what any
 * ereport(ERROR) without an errcode gets (elog.c: "Select default errcode based
 * on elevel", errcodes.txt), so a bare XX000 line is ignored and a family
 * message that happens to carry XX000 (the SLRU "read too few bytes" case) is
 * counted by its message.
 *
 * Message texts, each from the PostgreSQL source (REL_14_STABLE, REL_16_STABLE
 * and REL_17_STABLE read 2026-12-03; every line also reproduced on a
 * postgres:17-alpine 17.11 container, see test/corruptionlog.test.ts):
 *   - heapam.c heap_prepare_freeze_tuple (14-16) / heap_pre_freeze_checks (17):
 *     "uncommitted xmin %u needs to be frozen" (14: "... from before xid cutoff
 *     %u needs to be frozen"), errcode DATA_CORRUPTED. 17's check is on pg_xact and
 *     says "Deliberately avoid relying on tuple hint bits here".
 *   - heapam.c: "found xmin|xmax %u from before relfrozenxid %u", "found update
 *     xid %u from before relfrozenxid|xid cutoff %u", "found multixact %u from
 *     before relminmxid %u", "multixact %u contains update XID %u from before
 *     relfrozenxid %u", "multixact %u from before multi freeze cutoff %u found to
 *     be still running".
 *   - slru.c SlruReportIOError: "could not access status of transaction %u" (any
 *     SLRU, with errcode_for_file_access; "read too few bytes" has no errcode so
 *     it is XX000).
 *   - bufmgr.c: "invalid page in block %u of relation %s" (and "; zeroing out
 *     page" under zero_damaged_pages), DATA_CORRUPTED; the %s is a file path
 *     (base/<db>/<filenode>), not a name. bufpage.c: "page verification failed,
 *     calculated checksum %u but expected %u" (WARNING, DATA_CORRUPTED).
 *   - md.c: "could not read block %u in file \"%s\": read only %d of %d bytes"
 *     (DATA_CORRUPTED; 17: "could not read blocks %u..%u in file ..."), and the
 *     same text ending ": %m" for an I/O error (errcode_for_file_access).
 *   - heaptoast.c: "missing chunk number %d for toast value %u in %s",
 *     "unexpected chunk number|size ... for toast value %u in %s", DATA_CORRUPTED;
 *     %s is the TOAST table's own name, pg_toast_<owner oid>.
 *   - nbtpage.c: "index \"%s\" contains unexpected zero page at block %u" and
 *     "... contains corrupted page at block %u", INDEX_CORRUPTED.
 *
 * Relation. The name the message carries (a path, a TOAST table, an index) or,
 * for the vacuum errors, the `while scanning block N of relation "schema.table"`
 * CONTEXT line of the same record (vacuumlazy.c vacuum_error_callback). collect.ts
 * resolves paths and TOAST names to schema.table (corruptionNamesQuery).
 *
 * PRIVACY: counts, timestamps and relation names only. The STATEMENT line, the
 * query column of a csvlog row and the statement field of a jsonlog row are never
 * read; an unrecognised message is counted, never kept.
 *
 * The same event written to several log destinations counts once (the largest
 * per-format count of identical timestamp-to-the-millisecond + message), and the
 * analyser's own sessions (application_name pg-analyser, its amcheck probes)
 * are skipped where the line carries the application name.
 */
import type { Finding } from "./findings.ts";
import { meta } from "./heuristics.ts";
import { analyserAppName, parseCsvFields, RE_CSV_START } from "./locklog.ts";
import { tOf } from "./restartlog.ts";
import type { Analysis } from "./schemas.ts";
import type { SqlRunner } from "./sqlrunner.ts";

export type CorruptionLogSummary = NonNullable<Analysis["sql"]["corruptionLog"]>;

export type CorruptionFamily = {
  id: string;
  /** Short reader-facing text for the message (N stands for a number). */
  label: string;
  /** Matches the error message; group 1, when present, is the relation. */
  re: RegExp;
};

export const CORRUPTION_FAMILIES: ReadonlyArray<CorruptionFamily> = [
  {
    id: "uncommitted_xmin",
    label: "uncommitted xmin N needs to be frozen",
    re: /uncommitted xmin \d+ (?:from before xid cutoff \d+ )?needs to be frozen/,
  },
  {
    id: "xid_before_horizon",
    label: "xmin/xmax/multixact from before relfrozenxid/relminmxid",
    re: /found (?:xmin|xmax|update xid) \d+ from before (?:relfrozenxid|xid cutoff) \d+|found multixact \d+ from before relminmxid \d+|multixact \d+ contains update XID \d+ from before relfrozenxid \d+|multixact \d+ from before multi freeze cutoff \d+ found to be still running/,
  },
  {
    id: "clog_access",
    label: "could not access status of transaction N",
    re: /could not access status of transaction \d+/,
  },
  {
    id: "invalid_page",
    label: "invalid page in block N of relation",
    re: /invalid page in block \d+ of relation (\S+?)(?:; zeroing out page)?\s*$/,
  },
  {
    id: "checksum",
    label: "page verification failed (checksum mismatch)",
    re: /page verification failed, calculated checksum \d+ but expected \d+/,
  },
  {
    id: "block_read",
    label: "could not read block in file",
    re: /could not read blocks? \d+(?:\.\.\d+)? in file "([^"]+)"/,
  },
  {
    id: "toast_chunk",
    label: "TOAST chunk missing or unexpected",
    re: /(?:missing chunk number \d+|unexpected chunk (?:number|size) .*?) for toast value \d+ in (\S+)/,
  },
  {
    id: "index_page",
    label: "index contains unexpected zero or corrupted page",
    re: /index "([^"]+)" contains (?:unexpected zero|corrupted) page at block \d+/,
  },
  {
    id: "other_code",
    label: "other XX001/XX002 error (message not in the list)",
    re: /(?!)/, // never matched by text: assigned from the SQLSTATE alone
  },
];

const MAX_DAYS = 31;
const MAX_RELATIONS = 20;

type Fmt = "err" | "csv" | "json";
type Ev = {
  fmt: Fmt;
  /** Epoch seconds (UTC); null when the line has no parseable timestamp. */
  t: number | null;
  /** Identity for the cross-format dedupe: timestamp to the millisecond + message; null without a timestamp. */
  key: string | null;
  family: string;
  code: string | null;
  relation: string | null;
  /** schema.table from the vacuum CONTEXT of the same record; wins over `relation`. */
  ctxRel: string | null;
};

const SEVERITIES = new Set(["ERROR", "FATAL", "PANIC", "WARNING"]);
const RE_TS =
  /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:\s*(UTC|GMT|[+-]\d{2}(?::?\d{2})?)\b)?/;
// First severity/label token after the prefix: STATEMENT, CONTEXT and the rest are
// told apart from ERROR so a statement quoting a message is never a hit.
const RE_LABEL =
  /^(.*?)\b(WARNING|ERROR|FATAL|PANIC|LOG|INFO|NOTICE|DEBUG[1-5]|DETAIL|HINT|QUERY|CONTEXT|STATEMENT|LOCATION):\s+(.*)$/;
const RE_CODE = /\b(XX00[012])\b/;
const RE_CTX_REL = /while (?:scanning|vacuuming|cleaning up|truncating) [^\n]*?relation "([^"]+)"/;
const RE_PID = /\[(\d+)\]/;

function stamp(s: string | undefined): { t: number; ms: string } | null {
  const m = s ? RE_TS.exec(s) : null;
  if (!m) return null;
  const t = tOf(m[1]!, m[2]!, m[4]);
  return t == null ? null : { t, ms: (m[3] ?? "").padEnd(3, "0").slice(0, 3) };
}

const utcSec = (t: number) => new Date(t * 1000).toISOString().slice(0, 19).replace("T", " ");

/** The event for one message, or null when it is not corruption evidence. XX001/XX002 alone is other_code. */
function event(
  fmt: Fmt,
  msg: string,
  code: string | null,
  ts: string | undefined,
  ctx: string | null,
): Ev | null {
  let family: string | null = null;
  let sig = "";
  let relation: string | null = null;
  for (const f of CORRUPTION_FAMILIES) {
    const m = f.re.exec(msg);
    if (m) {
      family = f.id;
      sig = m[0];
      relation = m[1] ?? null;
      break;
    }
  }
  if (!family) {
    if (code !== "XX001" && code !== "XX002") return null;
    family = "other_code";
    sig = code;
  }
  const st = stamp(ts);
  return {
    fmt,
    t: st?.t ?? null,
    key: st ? `${st.t}.${st.ms}|${sig}` : null,
    family,
    code,
    relation,
    ctxRel: ctx,
  };
}

const xxCode = (v: unknown): string | null =>
  /^XX00[012]$/.test(String(v ?? "")) ? String(v) : null;

function fromCsv(raw: string, own: string): Ev | null {
  const f = parseCsvFields(raw);
  if (!SEVERITIES.has(f[11] ?? "")) return null;
  // Column 23 is only whole when the query column did not span lines.
  if ((f[22] ?? "").trim() === own) return null;
  return event("csv", f[13] ?? "", xxCode(f[12]), f[0], RE_CTX_REL.exec(f[18] ?? "")?.[1] ?? null);
}

function fromJson(raw: string, own: string): Ev | null {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!SEVERITIES.has(String(o.error_severity ?? "")) || o.application_name === own) return null;
  return event(
    "json",
    String(o.message ?? ""),
    xxCode(o.state_code),
    String(o.timestamp ?? ""),
    RE_CTX_REL.exec(String(o.context ?? ""))?.[1] ?? null,
  );
}

/**
 * Count data-corruption signatures in log text (stderr, csvlog or jsonlog, any
 * mix). Returns null when there is no such line; collect.ts then records a zero
 * count with the scan coverage, which says "looked and found none".
 */
export function parseCorruptionLog(
  text: string,
  coverage: CorruptionLogSummary["coverage"],
): CorruptionLogSummary | null {
  if (!text) return null;
  const own = analyserAppName();
  const events: Ev[] = [];

  // stderr: the last counted ERROR line and its record, so the CONTEXT line right
  // after it can name the table. A record is the pid + second in the prefix (the
  // prefix as a whole when it has neither: %l would differ between its lines).
  let last: { ev: Ev; id: string } | null = null;
  const recordId = (prefix: string): string => {
    const pid = RE_PID.exec(prefix)?.[1];
    const t = stamp(prefix)?.t;
    return pid || t != null ? `${pid ?? ""}|${t ?? ""}` : prefix.trimEnd();
  };

  for (const raw of text.split("\n")) {
    if (raw.charCodeAt(0) === 123 /* { */) {
      const ev = raw.includes('"error_severity"') ? fromJson(raw, own) : null;
      if (ev) events.push(ev);
      continue;
    }
    if (RE_CSV_START.test(raw)) {
      const ev = fromCsv(raw, own);
      if (ev) events.push(ev);
      continue;
    }
    const lm = RE_LABEL.exec(raw);
    if (!lm) continue;
    const prefix = lm[1] ?? "";
    const label = lm[2] ?? "";
    if (label === "CONTEXT") {
      if (last && !last.ev.ctxRel && recordId(prefix) === last.id)
        last.ev.ctxRel = RE_CTX_REL.exec(lm[3] ?? "")?.[1] ?? null;
      continue;
    }
    if (!SEVERITIES.has(label)) continue;
    last = null;
    if (prefix.includes(own)) continue;
    const ev = event("err", lm[3] ?? "", RE_CODE.exec(prefix)?.[1] ?? null, prefix, null);
    if (!ev) continue;
    events.push(ev);
    last = { ev, id: recordId(prefix) };
  }

  // One event in several destinations: the same timestamp-to-the-ms + message in
  // more than one format counts as the largest per-format count of it.
  const groups = new Map<string, { per: Record<Fmt, number>; ev: Ev }>();
  events.forEach((ev, i) => {
    const k = ev.key ?? `u${i}`;
    const g = groups.get(k) ?? { per: { err: 0, csv: 0, json: 0 }, ev };
    if (!(g.ev.ctxRel ?? g.ev.relation) && (ev.ctxRel ?? ev.relation)) g.ev = ev;
    g.per[ev.fmt]++;
    groups.set(k, g);
  });

  const fam = new Map<string, { count: number; first: number | null; last: number | null }>();
  const days = new Map<string, number>();
  const codes = new Map<string, number>();
  const rels = new Map<string, number>();
  let total = 0;
  for (const g of groups.values()) {
    const w = Math.max(g.per.err, g.per.csv, g.per.json);
    const e = g.ev;
    total += w;
    const f = fam.get(e.family) ?? { count: 0, first: null, last: null };
    f.count += w;
    if (e.t != null) {
      f.first = f.first == null ? e.t : Math.min(f.first, e.t);
      f.last = f.last == null ? e.t : Math.max(f.last, e.t);
    }
    fam.set(e.family, f);
    const day = e.t != null ? utcSec(e.t).slice(0, 10) : "unknown";
    days.set(day, (days.get(day) ?? 0) + w);
    if (e.code) codes.set(e.code, (codes.get(e.code) ?? 0) + w);
    const rel = (e.ctxRel ?? e.relation)?.slice(0, 200);
    if (rel) rels.set(rel, (rels.get(rel) ?? 0) + w);
  }
  if (total === 0) return null;
  const desc = (x: [string, number], y: [string, number]) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1);
  const counts = (m: Map<string, number>) => [...m].sort(desc);
  return {
    total,
    families: [...fam]
      .sort((x, y) => desc([x[0], x[1].count], [y[0], y[1].count]))
      .map(([id, f]) => ({
        id,
        count: f.count,
        first: f.first == null ? "unknown" : utcSec(f.first),
        last: f.last == null ? "unknown" : utcSec(f.last),
      })),
    // Newest day first; "unknown" (no timestamp) last.
    days: [...days]
      .sort((x, y) => (x[0] === "unknown" ? 1 : y[0] === "unknown" ? -1 : x[0] < y[0] ? 1 : -1))
      .slice(0, MAX_DAYS)
      .map(([day, count]) => ({ day, count })),
    codes: counts(codes).map(([code, count]) => ({ code, count })),
    relations: counts(rels)
      .slice(0, MAX_RELATIONS)
      .map(([name, count]) => ({ name, count })),
    coverage,
  };
}

const RE_BASE_PATH = /^base\/(\d+)\/(\d+)(?:_(?:fsm|vm|init))?(?:\.\d+)?$/;
const RE_TOAST_NAME = /^pg_toast_(\d+)$/;

/**
 * The identifiers collect.ts can turn into schema.table: default-tablespace file
 * paths (base/<database oid>/<filenode>) and TOAST table names (the number is the
 * owning table's oid). Tablespace paths and plain index names are left as logged.
 */
export function corruptionNameKeys(s: CorruptionLogSummary): {
  filenodes: Array<{ db: number; node: number }>;
  toastOids: number[];
} {
  const files = new Map<string, { db: number; node: number }>();
  const toasts = new Set<number>();
  for (const r of s.relations) {
    const b = RE_BASE_PATH.exec(r.name);
    if (b) files.set(`${b[1]}:${b[2]}`, { db: Number(b[1]), node: Number(b[2]) });
    const t = RE_TOAST_NAME.exec(r.name);
    if (t) toasts.add(Number(t[1]));
  }
  return {
    filenodes: [...files.values()].sort((a, b) => a.db - b.db || a.node - b.node),
    toastOids: [...toasts].sort((a, b) => a - b),
  };
}

/**
 * Replace resolved identifiers by `schema.table (raw)`. `names` is keyed
 * `f:<db>:<filenode>` and `t:<owner oid>`; anything not in it stays as logged.
 */
export function resolveCorruptionNames(
  s: CorruptionLogSummary,
  names: ReadonlyMap<string, string>,
): CorruptionLogSummary {
  const out = new Map<string, number>();
  for (const r of s.relations) {
    let name = r.name;
    const b = RE_BASE_PATH.exec(r.name);
    const t = RE_TOAST_NAME.exec(r.name);
    const hit = b ? names.get(`f:${b[1]}:${b[2]}`) : t ? names.get(`t:${t[1]}`) : undefined;
    if (hit) name = t ? `${hit} (TOAST table ${r.name})` : `${hit} (${r.name})`;
    out.set(name, (out.get(name) ?? 0) + r.count);
  }
  return {
    ...s,
    relations: [...out]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1)),
  };
}

/**
 * Names for corruptionNameKeys, in the current database: one catalog read.
 * Rows: k ('f' or 't'), id (filenode or owner oid), db (this database's oid), name.
 * relfilenode is 0 for a mapped catalog, so those never match.
 */
export function corruptionNamesQuery(keys: ReturnType<typeof corruptionNameKeys>): string {
  const nodes = [...new Set(keys.filenodes.map((f) => f.node))].filter(Number.isInteger);
  const oids = keys.toastOids.filter(Number.isInteger);
  const name = "c.relnamespace::regnamespace || '.' || c.relname";
  return [
    `select 'f' as k, c.relfilenode::bigint as id, d.oid::bigint as db, ${name} as name from pg_class c, pg_database d where d.datname = current_database() and c.reltablespace = 0 and c.relfilenode = any(array[${nodes.join(",") || "0"}]::oid[])`,
    `select 't', c.oid::bigint, d.oid::bigint, ${name} from pg_class c, pg_database d where d.datname = current_database() and c.oid = any(array[${oids.join(",") || "0"}]::oid[])`,
  ].join(" union all ");
}

/**
 * Best-effort schema.table names for the identifiers a message carries (collect.ts
 * wraps it in safe(): a failed lookup leaves them as logged).
 */
export async function nameCorruptionRelations(
  runner: Pick<SqlRunner, "run">,
  log: CorruptionLogSummary | null,
): Promise<CorruptionLogSummary | null> {
  if (!log || log.total <= 0) return log;
  const keys = corruptionNameKeys(log);
  if (keys.filenodes.length === 0 && keys.toastOids.length === 0) return log;
  const names = new Map<string, string>();
  for (const r of await runner.run(corruptionNamesQuery(keys)))
    names.set(r.k === "f" ? `f:${r.db}:${r.id}` : `t:${r.id}`, String(r.name));
  return resolveCorruptionNames(log, names);
}

const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");

function coverageText(c: CorruptionLogSummary["coverage"]): string {
  return c.method === "grep"
    ? `${c.bytesScanned != null ? `${fmt(c.bytesScanned / 1e6)} MB of ` : ""}the uncompressed server log files${c.truncated ? " (stopped at the read budget; older lines are not counted)" : ""}`
    : "the newest tails of the server log files";
}

/**
 * server_log_corruption_signature: HIGH whenever any family appears - these
 * messages are raised only on data the server cannot trust, so there is no
 * "routine" level, and a count has no baseline to grade against. The title states
 * the signal (errors raised), not a cause: the log cannot say how much data is
 * wrong or whether it was since repaired.
 */
export function corruptionLogFindings(a: Analysis): Finding[] {
  const log = a.sql.corruptionLog;
  if (!log || log.total <= 0) return [];
  const label = (id: string) => CORRUPTION_FAMILIES.find((f) => f.id === id)?.label ?? id;
  const days = log.days.length;
  const top = log.families
    .slice(0, 3)
    .map((f) => `"${label(f.id)}" (${fmt(f.count)})`)
    .join(", ");
  const famLines = log.families
    .map((f) => `${label(f.id)}: ${fmt(f.count)} (first ${f.first}, last ${f.last} UTC)`)
    .join("; ");
  const worst = [...log.days].sort((x, y) => y.count - x.count)[0];
  const span = days === 1 ? "on 1 day" : `over ${days} days`;
  const busiest = worst && days > 1 ? ` (busiest ${worst.day}: ${fmt(worst.count)})` : "";
  const codes = log.codes.length
    ? ` SQLSTATE where the line carries it: ${log.codes.map((c) => `${c.code} ${fmt(c.count)}`).join(", ")}.`
    : "";
  const rels = log.relations.length
    ? ` Relations named: ${log.relations
        .slice(0, 8)
        .map((r) => `${r.name} (${fmt(r.count)})`)
        .join(", ")}${log.relations.length > 8 ? `, and ${log.relations.length - 8} more` : ""}.`
    : "";
  const evidence = [
    `The server log records ${fmt(log.total)} line(s) ${span}${busiest}, counted from ${coverageText(log.coverage)}: ${famLines}.${codes}${rels}`,
    "These are errors raised, not corrupted rows or pages: the log cannot say how much data is affected or whether it was repaired since. The SQLSTATE is read where the line carries it (csvlog, jsonlog, or %e in a stderr log_line_prefix); XX000 alone is not counted.",
  ].join(" ");
  return [
    {
      severity: "high",
      category: "Capacity",
      title: `Server log records ${fmt(log.total)} data-integrity error${log.total === 1 ? "" : "s"} ${span}: ${top}`,
      anchor: "#corruptionlog",
      evidence,
      ...meta("server_log_corruption_signature"),
    },
  ];
}
