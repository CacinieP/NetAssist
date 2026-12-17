import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractDiagnosticTargets, isFilterEmpty, mergeFilterSets, parseFilters, removeFilterValue,
  sanitizeFilterSet, serializeFilters,
} from '../src/utils/diagnosticFilters.ts';
import {
  matchesConnection, matchesTrafficApp, matchingConnectionPids, normalizeAddress,
} from '../src/utils/connectionFilters.ts';

test('extract structured targets and dedupe', () => {
  const targets = extractDiagnosticTargets({
    targets: { ips: ['192.168.1.1', '2001:db8::1', '192.168.1.1'], domains: ['WWW.Google.com.', 'bad domain'] },
  });
  assert.deepEqual(targets.ips, ['192.168.1.1', '2001:db8::1']);
  assert.deepEqual(targets.domains, ['www.google.com']);
});

test('legacy diagnostic details still yield targets', () => {
  const conn = extractDiagnosticTargets({ gateway: '192.168.1.1', gateway_reachable: true, local_ipv4: '10.0.0.5', local_ipv6: null });
  assert.deepEqual(conn.ips, ['192.168.1.1', '10.0.0.5']);
  const dns = extractDiagnosticTargets({
    system_dns_servers: ['1.1.1.1'],
    probed: [{ server: '1.1.1.1' }, { server: '8.8.8.8' }],
    query_domains: ['google.com', 'example.com'],
  });
  assert.deepEqual(dns.ips, ['1.1.1.1', '8.8.8.8']);
  assert.deepEqual(dns.domains, ['google.com', 'example.com']);
  const quality = extractDiagnosticTargets({ ping_target: '8.8.8.8', http_target: 'https://www.google.com/' });
  assert.deepEqual(quality.ips, ['8.8.8.8']);
  assert.deepEqual(quality.domains, ['www.google.com']);
});

test('filter set sanitizes invalid values and caps counts', () => {
  const f = sanitizeFilterSet({
    ips: ['999.1.1.1', '10.0.0.1'],
    domains: ['https://Example.com/path', '1.2.3.4', 'not a domain'],
    pids: [0, -1, 42, '7', 'x', 42],
  });
  assert.deepEqual(f, { ips: ['10.0.0.1', '1.2.3.4'], domains: ['example.com'], pids: [42, 7] });
  const many = sanitizeFilterSet({ ips: Array.from({ length: 30 }, (_, i) => `10.0.0.${i + 1}`) });
  assert.equal(many.ips.length, 20);
});

test('query serialization round-trips IPv4, IPv6, domain and pid', () => {
  const filters = { ips: ['192.168.1.1', '2001:db8::1'], domains: ['www.google.com'], pids: [123, 456] };
  const query = serializeFilters(filters);
  assert.deepEqual(parseFilters(`?${query}`), filters);
  assert.deepEqual(parseFilters(''), { ips: [], domains: [], pids: [] });
  assert.deepEqual(parseFilters('ip=10.0.0.1,10.0.0.2&pid=12&domain=example.com'), {
    ips: ['10.0.0.1', '10.0.0.2'], domains: ['example.com'], pids: [12],
  });
  assert.equal(isFilterEmpty(parseFilters('')), true);
});

test('merge and remove filter values', () => {
  const merged = mergeFilterSets({ ips: ['10.0.0.1'] }, { pids: [5] }, { ips: ['10.0.0.1'], domains: ['example.com'] });
  assert.deepEqual(merged, { ips: ['10.0.0.1'], domains: ['example.com'], pids: [5] });
  assert.deepEqual(removeFilterValue(merged, 'ip', '10.0.0.1'), { ips: [], domains: ['example.com'], pids: [5] });
  assert.deepEqual(removeFilterValue(merged, 'domain', 'example.com'), { ips: ['10.0.0.1'], domains: [], pids: [5] });
  assert.deepEqual(removeFilterValue(merged, 'pid', 5), { ips: ['10.0.0.1'], domains: ['example.com'], pids: [] });
});

const conns = [
  { pid: 10, process_name: 'curl', protocol: 'TCP', local_address: '192.168.1.5', local_port: 50000, remote_address: '142.250.1.1', remote_port: 443, state: 'established' },
  { pid: 20, process_name: 'Browser', protocol: 'TCP', local_address: '192.168.1.5', local_port: 50001, remote_address: '151.101.1.1', remote_port: 443, state: 'established' },
  { pid: 30, process_name: 'DNS', protocol: 'UDP', local_address: '192.168.1.5', local_port: 5353, remote_address: '192.168.1.1', remote_port: 53, state: 'established' },
];

test('connections match by IP, domain-resolved IP, or PID (union)', () => {
  const ipFilter = sanitizeFilterSet({ ips: ['142.250.1.1'] });
  assert.deepEqual(conns.filter((c) => matchesConnection(c, ipFilter)).map((c) => c.pid), [10]);
  const domainFilter = sanitizeFilterSet({ domains: ['www.google.com'] });
  assert.deepEqual(
    conns.filter((c) => matchesConnection(c, domainFilter, { 'www.google.com': ['142.250.1.1'] })).map((c) => c.pid),
    [10]
  );
  assert.equal(matchesConnection(conns[0], domainFilter, { 'www.google.com': [] }), false);
  const pidFilter = sanitizeFilterSet({ pids: [20] });
  assert.deepEqual(conns.filter((c) => matchesConnection(c, pidFilter)).map((c) => c.pid), [20]);
  const combined = sanitizeFilterSet({ ips: ['192.168.1.1'], pids: [10] });
  assert.deepEqual(conns.filter((c) => matchesConnection(c, combined)).map((c) => c.pid), [10, 30]);
  assert.equal(conns.every((c) => matchesConnection(c, sanitizeFilterSet({}))), true);
});

test('addresses normalize brackets, case and IPv6 zone ids', () => {
  assert.equal(normalizeAddress('[FE80::1%en0]'), 'fe80::1');
});

test('traffic filter maps connection PIDs and explicit PIDs to apps', () => {
  const apps = [{ pid: 10, name: 'curl' }, { pid: 20, name: 'Browser' }, { pid: 40, name: 'Other' }];
  const domainFilter = sanitizeFilterSet({ domains: ['www.google.com'] });
  const derived = matchingConnectionPids(conns, { ...domainFilter, pids: [] }, { 'www.google.com': ['142.250.1.1'] });
  assert.deepEqual(derived, [10]);
  assert.deepEqual(apps.filter((a) => matchesTrafficApp(a, domainFilter, derived)).map((a) => a.pid), [10]);
  const pidFilter = sanitizeFilterSet({ pids: [40] });
  assert.deepEqual(apps.filter((a) => matchesTrafficApp(a, pidFilter, [])).map((a) => a.pid), [40]);
  // A URL carrying both domain and PID criteria is a union of both matches.
  assert.deepEqual(apps.filter((a) => matchesTrafficApp(a, pidFilter, derived)).map((a) => a.pid), [10, 40]);
  assert.equal(apps.every((a) => matchesTrafficApp(a, sanitizeFilterSet({}))), true);
});
