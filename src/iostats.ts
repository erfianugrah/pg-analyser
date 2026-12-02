/**
 * pg_stat_io readings (work-pg-analyser#42).
 *
 * QUERIES.ioByBackend carries one row per backend type with the relation I/O
 * split by context (rel_normal_* = through shared buffers, rel_bulkread_* =
 * ring buffer) next to the all-object sums. Two readers live here:
 *
 *   - clientWriteFinding: client backends doing a large share of the
 *     shared-buffer relation writes. The Postgres monitoring-stats page says
 *     "Normally, client backends should be able to rely on auxiliary processes
 *     like the checkpointer and the background writer to write out dirty data
 *     as much as possible. Large numbers of writes by client backends could
 *     indicate a misconfiguration of shared buffers or of the checkpointer."
 *     The view cannot say WHICH of those it is, so the card reports the
 *     signal and the evidence that discriminates (bgwriter stopped on its page
 *     cap, the GUCs in force, shared_buffers), and does not name one cause.
 *   - clientCacheNote: the ordinary-query hit ratio, for cache_hit_low.
 *
 * Both are skipped when the analysis predates the rel_* columns (older
 * analysis.json) or pg_stat_io was not collected (PG < 16).
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Analysis, SqlRow } from "./schemas.ts";

/** null for an absent or NULL cell, so "0 writes" and "column missing" differ. */
const cell = (v: unknown): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const n0 = (v: unknown): number => cell(v) ?? 0;

const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");
const fmtM = (n: number): string =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(1)}M`
    : n >= 1e3
      ? `${(n / 1e3).toFixed(0)}k`
      : String(Math.round(n));

/** Blocks from the PG18+ *_blocks column, else from the operation count (one
 * block per operation on PG16/17, where op_bytes is BLCKSZ for relations). */
const blocks = (r: SqlRow | undefined, blocksCol: string, opsCol: string): number | null =>
  cell(r?.[blocksCol]) ?? cell(r?.[opsCol]);

const row = (a: Analysis, backendType: string): SqlRow | undefined =>
  a.sql.ioByBackend.find((r) => String(r.backend_type) === backendType);

const UNIT_BYTES: Record<string, number> = {
  B: 1,
  kB: 1024,
  MB: 1048576,
  GB: 1073741824,
  "8kB": 8192,
};

function settingText(a: Analysis, name: string): string | null {
  const r = a.sql.pgSettings.find((x) => String(x.name) === name);
  if (!r) return null;
  return `${r.setting}${r.unit ? String(r.unit) : ""}`;
}
function settingNum(a: Analysis, name: string): number | null {
  const r = a.sql.pgSettings.find((x) => String(x.name) === name);
  return r ? cell(r.setting) : null;
}
function sharedBuffersText(a: Analysis): string | null {
  const r = a.sql.pgSettings.find((x) => String(x.name) === "shared_buffers");
  const v = r ? cell(r.setting) : null;
  const mult = r ? UNIT_BYTES[String(r.unit ?? "")] : undefined;
  if (v == null || mult == null) return null;
  const gb = (v * mult) / 1073741824;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round((v * mult) / 1048576)} MB`;
}

/** bgwriter pacing in one clause; says so when the GUCs were not collected. */
function bgwriterPacing(a: Analysis): string {
  const maxpages = settingNum(a, "bgwriter_lru_maxpages");
  const delay = settingNum(a, "bgwriter_delay");
  const mult = settingText(a, "bgwriter_lru_multiplier");
  if (maxpages == null && delay == null && mult == null) {
    return "bgwriter_lru_maxpages / bgwriter_lru_multiplier / bgwriter_delay were not collected in this analysis (re-run to read them; the defaults are 100 / 2.0 / 200ms)";
  }
  const parts = [
    maxpages != null ? `bgwriter_lru_maxpages=${maxpages}` : null,
    mult != null ? `bgwriter_lru_multiplier=${mult}` : null,
    delay != null ? `bgwriter_delay=${delay}ms` : null,
  ].filter(Boolean);
  // Ceiling, not a rate: the writer sleeps longer when no buffer is dirty. One
  // round per bgwriter_delay writing at most bgwriter_lru_maxpages buffers.
  const ceiling =
    maxpages != null && delay != null && delay > 0
      ? ` (at most ${fmt((maxpages * 1000) / delay)} buffers/s, ~${((maxpages * 1000 * 8192) / delay / 1048576).toFixed(1)} MiB/s, while it has dirty buffers to clean)`
      : "";
  return `${parts.join(", ")}${ceiling}`;
}

export function clientWriteFinding(a: Analysis, winCaveat: string | null): Finding | null {
  const client = row(a, "client backend");
  // Absent column = pre-2026-12-02 analysis.json or pg_stat_io not collected.
  const clientW = blocks(client, "rel_normal_write_blocks", "rel_normal_writes");
  if (client == null || clientW == null) return null;
  const nw = (r: SqlRow | undefined) =>
    blocks(r, "rel_normal_write_blocks", "rel_normal_writes") ?? 0;
  const bg = nw(row(a, "background writer"));
  const ckpt = nw(row(a, "checkpointer"));
  // The share is client backends against the processes the docs say they
  // should be able to rely on (bgwriter + checkpointer). Autovacuum workers and
  // background workers also write in context normal; they stay out of the
  // denominator and are named in the evidence.
  const total = clientW + bg + ckpt;
  const allNormal = a.sql.ioByBackend.reduce((s, r) => s + nw(r), 0);
  if (clientW < THRESHOLDS.ioClientWriteMinBlocks || total <= 0) return null;
  const share = clientW / total;
  if (share < THRESHOLDS.ioClientWriteFrac) return null;

  const bgw = a.sql.bgwriter[0];
  const maxwritten = cell(bgw?.maxwritten_clean);
  const sb = sharedBuffersText(a);
  const other = Math.max(0, allNormal - total);

  const evidence: string[] = [];
  if (winCaveat) evidence.push(winCaveat);
  evidence.push(
    `pg_stat_io relation writes in context normal (blocks written out of shared buffers): client backends ${fmt(clientW)}, background writer ${fmt(bg)}, checkpointer ${fmt(ckpt)}${other > 0 ? `, other backend types ${fmt(other)} (not in the share)` : ""} - client backends did ${Math.round(share * 100)}% of client + background writer + checkpointer (${fmt(total)}).`,
  );
  const wms = cell(client.rel_normal_write_ms);
  if (wms != null && wms > 0) {
    evidence.push(
      `Client backends waited ${(wms / 3_600_000).toFixed(1)} h on those writes (track_io_timing).`,
    );
  }
  const fs = cell(client.rel_normal_fsyncs);
  if (fs != null && fs > 0) {
    evidence.push(`Client backends also issued ${fmt(fs)} fsyncs of their own on relation files.`);
  }
  if (maxwritten != null) {
    evidence.push(
      `pg_stat_bgwriter: buffers_clean ${fmt(n0(bgw?.buffers_clean))}, maxwritten_clean ${fmt(maxwritten)} (cleaning scans the background writer stopped because it had written too many buffers - ${maxwritten > 0 ? "it was hitting its per-round page cap" : "it was not capped"}).`,
    );
  }
  evidence.push(`${bgwriterPacing(a)}${sb ? `; shared_buffers ${sb}` : ""}.`);
  const cev = cell(client.rel_normal_evictions);
  if (cev != null && cev > 0) {
    evidence.push(`Client backends evicted ${fmt(cev)} shared buffers in context normal.`);
  }

  // Grade: a majority-ish share is med; the short-window cap wins over it.
  const severity = winCaveat ? "low" : share >= THRESHOLDS.ioClientWriteMedFrac ? "med" : "low";
  const capped = maxwritten != null && maxwritten > 0 ? "; bgwriter at its page cap" : "";
  return {
    severity,
    category: "Performance",
    title: `Client backends did ${Math.round(share * 100)}% of shared-buffer relation writes (${fmtM(clientW)} of ${fmtM(total)} blocks${capped})`,
    anchor: "#iobackend",
    evidence: evidence.join(" "),
    ...meta("client_backend_writes_high"),
  };
}

/**
 * Evidence for cache_hit_low from pg_stat_io: the client-backend hit ratio in
 * context normal, and the share of relation reads that went through the
 * bulkread ring. pg_statio_user_tables (the finding's own ratio) counts a
 * ring-buffer read of a large sequential scan or a pg_dump COPY the same as an
 * ordinary read, so a low heap ratio can be mostly bulk traffic.
 * Null when the shape is absent.
 */
export function clientCacheNote(
  a: Analysis,
): { text: string; normalPct: number; normalBlocks: number } | null {
  const client = row(a, "client backend");
  const hits = cell(client?.rel_normal_hits);
  const reads = blocks(client, "rel_normal_read_blocks", "rel_normal_reads");
  if (client == null || hits == null || reads == null || hits + reads <= 0) return null;
  const normalPct = (100 * hits) / (hits + reads);
  const relReads = a.sql.ioByBackend.reduce(
    (s, r) => s + (blocks(r, "rel_read_blocks", "rel_reads") ?? 0),
    0,
  );
  const bulk = a.sql.ioByBackend.reduce(
    (s, r) => s + (blocks(r, "rel_bulkread_read_blocks", "rel_bulkread_reads") ?? 0),
    0,
  );
  const bulkShare =
    relReads > 0
      ? ` ${Math.round((100 * bulk) / relReads)}% of all relation reads (${fmt(bulk)} of ${fmt(relReads)}, every backend type) went through the bulkread ring buffer (large sequential scans, COPY/pg_dump).`
      : "";
  return {
    normalPct,
    normalBlocks: hits + reads,
    text: `pg_stat_io, client backends, relation reads in context normal (ordinary queries): ${normalPct.toFixed(1)}% hit (${fmt(hits)} hits, ${fmt(reads)} reads).${bulkShare} The heap ratio in the title counts bulkread traffic as ordinary reads.`,
  };
}
