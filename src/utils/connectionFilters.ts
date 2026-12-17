import type { DiagnosticFilterSet } from "./diagnosticFilters.ts";
import { normalizeIp } from "./diagnosticFilters.ts";

export interface ConnectionForFilter {
  pid: number;
  process_name: string;
  protocol: string;
  local_address: string;
  local_port: number;
  remote_address: string;
  remote_port: number;
  state: string;
}

export interface AppForFilter {
  pid: number;
  name: string;
}

function hasAnyFilter(filters: DiagnosticFilterSet): boolean {
  return filters.ips.length > 0 || filters.domains.length > 0 || filters.pids.length > 0;
}

/** Normalize a local/remote address the same way filter IPs are normalized. */
export function normalizeAddress(address: string): string {
  return normalizeIp(address);
}

/** All IPs that the filter's domains resolved to (via the explicit resolver). */
export function resolvedDomainAddresses(
  filters: DiagnosticFilterSet,
  domainIps: Record<string, string[] | undefined>
): Set<string> {
  const addresses = new Set<string>();
  for (const domain of filters.domains) {
    for (const ip of domainIps[domain] ?? []) {
      const normalized = normalizeIp(ip);
      if (normalized) addresses.add(normalized);
    }
  }
  return addresses;
}

/**
 * A connection belongs to a diagnostic filter when ANY criterion matches:
 * its owner PID, its local/remote IP, or an IP a filtered domain resolved to.
 */
export function matchesConnection(
  conn: ConnectionForFilter,
  filters: DiagnosticFilterSet,
  domainIps: Record<string, string[] | undefined> = {}
): boolean {
  if (!hasAnyFilter(filters)) return true;
  if (filters.pids.includes(conn.pid)) return true;

  const addresses = new Set([
    normalizeAddress(conn.local_address),
    normalizeAddress(conn.remote_address),
  ]);
  for (const ip of filters.ips) {
    if (addresses.has(normalizeIp(ip))) return true;
  }
  for (const ip of resolvedDomainAddresses(filters, domainIps)) {
    if (addresses.has(ip)) return true;
  }
  return false;
}

/** Unique positive PIDs owning connections that match the filter. */
export function matchingConnectionPids(
  conns: ConnectionForFilter[],
  filters: DiagnosticFilterSet,
  domainIps: Record<string, string[] | undefined> = {}
): number[] {
  const pids: number[] = [];
  for (const conn of conns) {
    if (!matchesConnection(conn, filters, domainIps)) continue;
    if (conn.pid > 0 && !pids.includes(conn.pid)) pids.push(conn.pid);
  }
  return pids;
}

/**
 * Traffic rows are per-process, so IP/domain criteria are first mapped to PIDs
 * through active connections (`derivedPids`), then combined with explicit PIDs.
 */
export function matchesTrafficApp(
  app: AppForFilter,
  filters: DiagnosticFilterSet,
  derivedPids: readonly number[] = []
): boolean {
  if (!hasAnyFilter(filters)) return true;
  if (filters.pids.includes(app.pid)) return true;
  return derivedPids.includes(app.pid);
}
