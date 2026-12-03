/**
 * pooler_clients_waiting from the PgBouncer pool metrics on the scrape.
 *
 * The scrape is one instant. `pgbouncer_pools_client_waiting_connections`
 * counts clients that "have sent queries but have not yet got a server
 * connection" and `pgbouncer_pools_client_maxwait_seconds` is "how long the
 * first (oldest) client in the queue has waited, in seconds" (PgBouncer SHOW
 * POOLS, https://www.pgbouncer.org/usage.html, read 2026-12-03). A waiting
 * client with maxwait 0 has waited under a second; with a server connection
 * logging in on the same pool (`server_login_connections`) it is a connection
 * being opened, not a queue (work-pg-analyser#67: one storage client, maxwait
 * 0, one server logging in, graded MED). So the grade is med only when a pool
 * with waiting clients has a maxwait of at least `poolerMaxWaitMedS`, or when
 * the scrape carries no maxwait at all (the old behaviour).
 */
import type { Finding } from "./findings.ts";
import { meta, THRESHOLDS } from "./heuristics.ts";
import type { Analysis } from "./schemas.ts";

const WAITING = "pgbouncer_pools_client_waiting_connections";
const MAXWAIT = "pgbouncer_pools_client_maxwait_seconds";
const LOGIN = "pgbouncer_pools_server_login_connections";

interface Pool {
  label: string;
  waiting: number;
  maxwait: number | null;
  login: number;
}

const poolKey = (labels: Record<string, string> | undefined): string => {
  const l = labels ?? {};
  const db = l.database ?? l.db ?? "";
  const user = l.user ?? "";
  return user ? `${db}/${user}` : db || "pool";
};

export function poolerWaitFinding(a: Analysis): Finding | null {
  const pools = new Map<string, Pool>();
  const get = (labels: Record<string, string> | undefined) => {
    const k = poolKey(labels);
    const p = pools.get(k) ?? { label: k, waiting: 0, maxwait: null, login: 0 };
    pools.set(k, p);
    return p;
  };
  for (const s of a.metrics.samples) {
    if (s.name === WAITING) get(s.labels).waiting += s.value;
    else if (s.name === MAXWAIT) {
      const p = get(s.labels);
      p.maxwait = Math.max(p.maxwait ?? 0, s.value);
    } else if (s.name === LOGIN) get(s.labels).login += s.value;
  }
  const waitingPools = [...pools.values()].filter((p) => p.waiting > 0);
  if (!waitingPools.length) return null;
  // Title count: the busiest pool, as before (the metric is per pool).
  const waiting = Math.max(...waitingPools.map((p) => p.waiting));
  const known = waitingPools.filter((p) => p.maxwait !== null);
  const longest = known.length ? Math.max(...known.map((p) => p.maxwait ?? 0)) : null;
  const queued = longest === null || longest >= THRESHOLDS.poolerMaxWaitMedS;
  const describe = (p: Pool) =>
    `${p.label}: ${p.waiting} waiting` +
    (p.maxwait === null ? "" : `, oldest ${p.maxwait} s`) +
    (p.login > 0 ? `, ${p.login} server connection${p.login === 1 ? "" : "s"} logging in` : "");
  const plural = waiting === 1 ? "" : "s";
  const title =
    longest === null || queued
      ? `${waiting} client${plural} waiting on the pooler`
      : `${waiting} client${plural} waiting on the pooler, the oldest under 1 s`;
  const note =
    longest === null
      ? " The scrape has no maxwait, so how long they waited is unknown."
      : queued
        ? ` The oldest has waited ${longest} s.`
        : " One scrape instant with every wait under a second: a server connection being opened, not a queue. Re-check if it repeats across runs.";
  return {
    severity: queued ? "med" : "low",
    category: "Capacity",
    title,
    anchor: "#metrics",
    evidence: `${waitingPools.map(describe).join("; ")}.${note}`,
    ...meta("pooler_clients_waiting"),
  };
}
