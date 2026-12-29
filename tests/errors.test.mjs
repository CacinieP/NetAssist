import assert from 'node:assert/strict';
import test from 'node:test';
import { invokeErrorMessage, localizedRepairError } from '../src/utils/errors.ts';

test('string rejections from Tauri commands keep the backend message', () => {
  assert.equal(invokeErrorMessage('用户取消了管理员授权', '修复操作失败'), '用户取消了管理员授权');
  assert.equal(invokeErrorMessage('Adapter reset is not supported on this platform', 'x'), 'Adapter reset is not supported on this platform');
});

test('Error objects use their message', () => {
  assert.equal(invokeErrorMessage(new Error('boom'), '修复操作失败'), 'boom');
});

test('structured rejections expose detail and translate only known codes', () => {
  const error = { code: 'authorization_cancelled', detail: 'User canceled (-128)', params: { fix_type: 'reset_adapter' } };
  assert.equal(invokeErrorMessage(error, 'fallback'), 'User canceled (-128)');
  assert.equal(invokeErrorMessage(JSON.stringify(error), 'fallback'), 'User canceled (-128)');
  const t = (key, options) => key === 'emergency.repair_errors.authorization_cancelled'
    ? 'Authorization cancelled; no changes were made'
    : options.defaultValue;
  assert.equal(localizedRepairError(error, t, 'fallback'), 'Authorization cancelled; no changes were made');
  assert.equal(localizedRepairError({ code: 'future_error', detail: 'raw OS output' }, t, 'fallback'), 'raw OS output');
  assert.equal(localizedRepairError('legacy error', t, 'fallback'), 'legacy error');
});

test('empty or missing errors fall back', () => {
  for (const value of ['', '   ', null, undefined, new Error('')]) {
    assert.equal(invokeErrorMessage(value, '修复操作失败'), '修复操作失败');
  }
});
