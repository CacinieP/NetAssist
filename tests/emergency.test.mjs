import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  applyProgress,
  diagnosticHintMessage,
  diagnosticMessage,
  historyFixType,
  isStale,
  MANUAL_FIX_TYPES,
  problemCount,
  repairActionDescription,
  repairActionTitle,
  repairCapabilityReason,
  STALE_AFTER_MS,
} from '../src/utils/emergency.ts';

const item = status => ({ status, message: '', details: {}, duration_ms: 0 });
const result = (statuses, extra = {}) => ({
  overall_status: 'fail',
  network_connectivity: item(statuses[0]),
  ip_configuration: item(statuses[1]),
  dns_resolution: item(statuses[2]),
  network_quality: item(statuses[3]),
  recommendations: [{}, {}, {}],
  hints: [],
  timestamp: 0,
  ...extra,
});

test('problem count is the number of non-pass checks, not of repair actions', () => {
  assert.equal(problemCount(result(['pass', 'pass', 'fail', 'pass'], { problem_checks: ['dns_resolution'] })), 1);
  assert.equal(problemCount(result(['fail', 'fail', 'fail', 'warning'], {
    problem_checks: ['network_connectivity', 'ip_configuration', 'dns_resolution', 'network_quality'],
  })), 4);
  // Results exported by older versions have no problem_checks.
  assert.equal(problemCount(result(['fail', 'pass', 'warning', 'pass'])), 2);
});

test('progress only folds in events of the current run and known checks', () => {
  const event = (run_id, check, status = 'pass') => ({ run_id, check, status, message: '' });
  let progress = applyProgress({}, event(2, 'dns_resolution', 'fail'), 2);
  assert.deepEqual(progress, { dns_resolution: 'fail' });
  assert.equal(applyProgress(progress, event(1, 'network_quality'), 2), progress);
  assert.equal(applyProgress(progress, event(2, 'bogus'), 2), progress);
  progress = applyProgress(progress, event(2, 'network_quality', 'warning'), 2);
  assert.deepEqual(progress, { dns_resolution: 'fail', network_quality: 'warning' });
});

test('results become stale after five minutes', () => {
  assert.equal(isStale(1_000, 1_000 + STALE_AFTER_MS), false);
  assert.equal(isStale(1_000, 1_001 + STALE_AFTER_MS), true);
});

test('restart_network_service history entries show as reset_network_stack', () => {
  assert.equal(historyFixType('restart_network_service'), 'reset_network_stack');
  assert.equal(historyFixType('switch_dns'), 'switch_dns');
});

const flatten = (obj, prefix = '') => Object.entries(obj).flatMap(([k, v]) =>
  v && typeof v === 'object' ? flatten(v, `${prefix}${k}.`) : [`${prefix}${k}`]);

const translator = (locale) => (key, options = {}) => {
  const root = JSON.parse(readFileSync(new URL(`../src/locales/${locale}.json`, import.meta.url)));
  const value = key.split('.').reduce((current, part) => current?.[part], root);
  if (typeof value !== 'string') return options.defaultValue ?? key;
  return value.replace(/\{\{(\w+)\}\}/g, (_, name) => String(options[name] ?? ''));
};

test('structured diagnostics and hints translate while legacy and unknown codes fall back', () => {
  const en = translator('en');
  const diagnostic = {
    status: 'fail', code: 'gateway_unreachable', params: { gateway: '192.0.2.1' },
    message: '无法连接到网关 192.0.2.1', details: {}, duration_ms: 1,
  };
  assert.equal(diagnosticMessage(diagnostic, en), 'Cannot reach gateway 192.0.2.1 (neither ICMP nor TCP responded)');
  assert.equal(diagnosticMessage({ ...diagnostic, code: undefined }, en), diagnostic.message);
  assert.equal(diagnosticMessage({ ...diagnostic, code: 'future_code' }, en), diagnostic.message);

  const hint = { code: 'check_physical_connection', message: '检查网线是否插好' };
  assert.match(diagnosticHintMessage(hint, en), /network cable is connected/);
  assert.equal(diagnosticHintMessage({ ...hint, code: 'future_hint' }, en), hint.message);
});

test('repair actions and capabilities use their structured localization codes', () => {
  const en = translator('en');
  const action = {
    action_type: 'flush_dns_cache', code: 'flush_dns_cache', name: '清空DNS缓存',
    description: '清空本地DNS解析缓存', priority: 1, estimated_time_seconds: 2, risk: 'low',
  };
  assert.equal(repairActionTitle(action, en), 'Flush DNS Cache');
  assert.match(repairActionDescription(action, en), /without interrupting the network/);
  assert.equal(repairActionTitle({ ...action, code: 'future_action', name: 'fallback' }, en), 'fallback');
  assert.equal(repairCapabilityReason({ fix_type: 'reset_adapter', supported: false, reason: '中文原因', reason_code: 'unsupported' }, en),
    'This repair is not supported on the current platform (currently implemented on macOS only)');
  assert.equal(repairCapabilityReason({ fix_type: 'reset_adapter', supported: false, reason: '中文原因' }, en), '中文原因');
});

test('zh and en emergency strings have the same keys, including every manual tool', () => {
  const zh = JSON.parse(readFileSync(new URL('../src/locales/zh.json', import.meta.url))).emergency;
  const en = JSON.parse(readFileSync(new URL('../src/locales/en.json', import.meta.url))).emergency;
  assert.deepEqual(flatten(zh).sort(), flatten(en).sort());
  for (const fixType of MANUAL_FIX_TYPES) {
    assert.ok(zh.fix[fixType]?.title && zh.fix[fixType]?.msg, fixType);
  }
});

test('every backend diagnostic, hint and repair error code has both translations', () => {
  const zh = JSON.parse(readFileSync(new URL('../src/locales/zh.json', import.meta.url))).emergency;
  const en = JSON.parse(readFileSync(new URL('../src/locales/en.json', import.meta.url))).emergency;
  const codes = {
    diagnostic_messages: [
      'check_timeout', 'gateway_missing', 'gateway_unreachable', 'network_ok',
      'network_ok_http', 'internet_unreachable', 'ip_configuration_ok',
      'ip_configuration_missing', 'ip_info_error', 'ip_info_timeout',
      'dns_ok_system', 'dns_ok_fallback', 'dns_system_failed',
      'dns_fallback_failed', 'dns_system_only_failed', 'dns_system_and_public_failed',
      'network_quality', 'network_quality_http', 'network_quality_unavailable',
    ],
    hint_messages: [
      'public_dns_unreachable', 'check_physical_connection', 'check_router_power',
      'check_adapter_enabled', 'lan_without_internet', 'high_latency_or_loss',
    ],
    repair_errors: [
      'unsupported', 'timeout', 'task_failed', 'unknown_fix_type',
      'authorization_cancelled', 'fix_failed',
    ],
  };
  for (const [namespace, names] of Object.entries(codes)) {
    for (const name of names) {
      assert.equal(typeof zh[namespace][name], 'string', `zh ${namespace}.${name}`);
      assert.equal(typeof en[namespace][name], 'string', `en ${namespace}.${name}`);
    }
  }
});
