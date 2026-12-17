export interface DiagnosticFilterSet {
  ips: string[];
  domains: string[];
  pids: number[];
}

export interface DiagnosticTargets {
  ips: string[];
  domains: string[];
}

export interface FilterSetInput {
  ips?: readonly unknown[];
  domains?: readonly unknown[];
  pids?: readonly unknown[];
}

export type FilterKind = "ip" | "domain" | "pid";

export const EMPTY_FILTER_SET: DiagnosticFilterSet = { ips: [], domains: [], pids: [] };

const MAX_IPS = 20;
const MAX_DOMAINS = 10;
const MAX_PIDS = 20;
const MAX_PID_VALUE = 4_194_304;

/** Lowercase an address and drop brackets / IPv6 zone identifiers for comparison. */
export function normalizeIp(value: string): string {
  let v = String(value ?? "").trim().toLowerCase();
  if (v.startsWith("[") && v.endsWith("]")) v = v.slice(1, -1);
  const zone = v.indexOf("%");
  if (zone >= 0) v = v.slice(0, zone);
  return v;
}

export function isIpLiteral(value: string): boolean {
  const v = normalizeIp(value);
  if (!v) return false;
  if (v.includes(":")) {
    return /^[0-9a-f:.]+$/.test(v) && v.length <= 45 && !v.includes(":::");
  }
  const parts = v.split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

export function normalizeDomain(value: string): string {
  return String(value ?? "").trim().toLowerCase().replace(/\.$/, "");
}

export function isDomainLiteral(value: string): boolean {
  const v = normalizeDomain(value);
  if (!v || v.length > 253 || isIpLiteral(v)) return false;
  const labels = v.split(".");
  return labels.every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  );
}

/** Accept a bare host, host:port, bracketed IPv6, or a full URL; return the host. */
export function hostFromUrlOrHost(value: string): string | null {
  const v = String(value ?? "").trim();
  if (!v) return null;
  if (v.includes("://")) {
    try {
      return new URL(v).hostname.replace(/^\[|\]$/g, "");
    } catch {
      return null;
    }
  }
  if (v.startsWith("[")) {
    const end = v.indexOf("]");
    return end > 0 ? v.slice(1, end) : null;
  }
  // A single colon means host:port (bare IPv6 always has at least two colons).
  const colons = (v.match(/:/g) ?? []).length;
  if (colons === 1) {
    const idx = v.lastIndexOf(":");
    if (/^\d+$/.test(v.slice(idx + 1))) return v.slice(0, idx);
  }
  return v;
}

function uniquePush<T>(list: T[], value: T, max: number): void {
  if (list.length >= max) return;
  if (!list.includes(value)) list.push(value);
}

export function sanitizeFilterSet(input: FilterSetInput | null | undefined): DiagnosticFilterSet {
  const ips: string[] = [];
  for (const raw of input?.ips ?? []) {
    const v = normalizeIp(String(raw ?? ""));
    if (isIpLiteral(v)) uniquePush(ips, v, MAX_IPS);
  }
  const domains: string[] = [];
  for (const raw of input?.domains ?? []) {
    const host = hostFromUrlOrHost(String(raw ?? ""));
    if (!host) continue;
    if (isIpLiteral(host)) uniquePush(ips, normalizeIp(host), MAX_IPS);
    else if (isDomainLiteral(host)) uniquePush(domains, normalizeDomain(host), MAX_DOMAINS);
  }
  const pids: number[] = [];
  for (const raw of input?.pids ?? []) {
    const s = typeof raw === "number" ? String(raw) : String(raw ?? "").trim();
    if (!/^\d+$/.test(s)) continue;
    const n = Number(s);
    if (Number.isInteger(n) && n > 0 && n <= MAX_PID_VALUE) uniquePush(pids, n, MAX_PIDS);
  }
  return { ips, domains, pids };
}

export function isFilterEmpty(filters: Partial<DiagnosticFilterSet> | null | undefined): boolean {
  if (!filters) return true;
  return (
    (filters.ips?.length ?? 0) === 0 &&
    (filters.domains?.length ?? 0) === 0 &&
    (filters.pids?.length ?? 0) === 0
  );
}

export function filterCount(filters: Partial<DiagnosticFilterSet> | null | undefined): number {
  if (!filters) return 0;
  return (filters.ips?.length ?? 0) + (filters.domains?.length ?? 0) + (filters.pids?.length ?? 0);
}

export function mergeFilterSets(...sets: Array<Partial<DiagnosticFilterSet>>): DiagnosticFilterSet {
  return sanitizeFilterSet({
    ips: sets.flatMap((s) => s.ips ?? []),
    domains: sets.flatMap((s) => s.domains ?? []),
    pids: sets.flatMap((s) => s.pids ?? []),
  });
}

export function removeFilterValue(
  filters: DiagnosticFilterSet,
  kind: FilterKind,
  value: string | number
): DiagnosticFilterSet {
  if (kind === "ip") {
    const target = normalizeIp(String(value));
    return sanitizeFilterSet({ ...filters, ips: filters.ips.filter((v) => v !== target) });
  }
  if (kind === "domain") {
    const target = normalizeDomain(String(value));
    return sanitizeFilterSet({ ...filters, domains: filters.domains.filter((v) => v !== target) });
  }
  const target = Number(value);
  return sanitizeFilterSet({ ...filters, pids: filters.pids.filter((v) => v !== target) });
}

/**
 * Pull navigable IP / domain targets out of a diagnostic item's details.
 * Prefers the structured `targets` field emitted by current diagnostics and
 * also understands older exported reports that only carry flat evidence
 * fields (gateway, local_ipv4, system_dns_servers, ...).
 */
export function extractDiagnosticTargets(details: unknown): DiagnosticTargets {
  const d = (details && typeof details === "object" ? details : {}) as Record<string, unknown>;
  const rawIps: string[] = [];
  const rawDomains: string[] = [];

  const pushIp = (value: unknown) => {
    if (typeof value !== "string") return;
    const host = hostFromUrlOrHost(value);
    if (host && isIpLiteral(host)) rawIps.push(host);
  };
  const pushDomain = (value: unknown) => {
    if (typeof value !== "string") return;
    const host = hostFromUrlOrHost(value);
    if (host && isDomainLiteral(host)) rawDomains.push(host);
  };
  const pushHost = (value: unknown) => {
    if (typeof value !== "string") return;
    const host = hostFromUrlOrHost(value);
    if (!host) return;
    if (isIpLiteral(host)) rawIps.push(host);
    else if (isDomainLiteral(host)) rawDomains.push(host);
  };

  const targets = d.targets;
  if (targets && typeof targets === "object") {
    const t = targets as Record<string, unknown>;
    if (Array.isArray(t.ips)) t.ips.forEach(pushIp);
    if (Array.isArray(t.domains)) t.domains.forEach(pushDomain);
  }

  pushIp(d.gateway);
  pushIp(d.local_ipv4);
  pushIp(d.local_ipv6);
  if (Array.isArray(d.system_dns_servers)) d.system_dns_servers.forEach(pushIp);
  if (Array.isArray(d.probed)) {
    for (const entry of d.probed) {
      if (entry && typeof entry === "object") pushIp((entry as Record<string, unknown>).server);
    }
  }
  if (Array.isArray(d.query_domains)) d.query_domains.forEach(pushDomain);
  pushHost(d.ping_target);
  pushHost(d.http_target);
  pushHost(d.https_target);

  const clean = sanitizeFilterSet({ ips: rawIps, domains: rawDomains, pids: [] });
  return { ips: clean.ips, domains: clean.domains };
}

/** Serialize a filter set into URL query parameters (no leading "?"). */
export function serializeFilters(filters: Partial<DiagnosticFilterSet>): string {
  const clean = sanitizeFilterSet(filters);
  const params = new URLSearchParams();
  if (clean.ips.length > 0) params.set("ip", clean.ips.join(","));
  if (clean.domains.length > 0) params.set("domain", clean.domains.join(","));
  if (clean.pids.length > 0) params.set("pid", clean.pids.join(","));
  return params.toString();
}

export function parseFilters(input: string | URLSearchParams): DiagnosticFilterSet {
  const params =
    typeof input === "string"
      ? new URLSearchParams(input.startsWith("?") ? input.slice(1) : input)
      : input;
  const collect = (key: string) =>
    params
      .getAll(key)
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean);
  return sanitizeFilterSet({
    ips: collect("ip"),
    domains: collect("domain"),
    pids: collect("pid"),
  });
}
