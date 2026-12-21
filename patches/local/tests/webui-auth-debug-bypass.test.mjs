/**
 * 隔离单测：本地调试旁路联合条件判定（local-debug-bypass）。
 * 全部 env 桩注入，不读真实 process.env；三条件任一不满足即 fail-closed。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname);
const { evaluateBypass, isLoopbackBindHost } = await import(
  pathToFileURL(path.join(ROOT, '..', 'dsh-webui-auth@0.3.7', 'reference', 'local-debug-bypass.js')).href
);

// 满足全部条件的基线 env（HOME 指向非隔离目录，DSH_HOME 指向隔离目录）。
function makeEnv(over = {}) {
  return {
    HOME: '/Users/mavis',
    DSH_HOME: '/tmp/dsb-home',
    DSH_AUTH_BYPASS: '1',
    ...over,
  };
}

// 基线绑定地址：回环 IPv4。
const LOOPBACK_HOST = '127.0.0.1';

test('三条件全部满足 → 放行', () => {
  assert.equal(evaluateBypass({ env: makeEnv(), host: '127.0.0.1' }), true);
  assert.equal(evaluateBypass({ env: makeEnv(), host: '::1' }), true);
  assert.equal(evaluateBypass({ env: makeEnv(), host: '::ffff:127.0.0.1' }), true);
  assert.equal(evaluateBypass({ env: makeEnv(), host: 'localhost' }), true);
});

test('显式开关未打开 → 不放行', () => {
  assert.equal(evaluateBypass({ env: makeEnv({ DSH_AUTH_BYPASS: '' }), host: LOOPBACK_HOST }), false);
  assert.equal(evaluateBypass({ env: makeEnv({ DSH_AUTH_BYPASS: '0' }), host: LOOPBACK_HOST }), false);
  assert.equal(evaluateBypass({ env: makeEnv({ DSH_AUTH_BYPASS: 'off' }), host: LOOPBACK_HOST }), false);
  assert.equal(evaluateBypass({ env: makeEnv({ DSH_AUTH_BYPASS: 'yes' }), host: LOOPBACK_HOST }), true);
});

test('未运行在隔离 profile（默认 ~/.dsh）→ 不放行', () => {
  assert.equal(evaluateBypass({ env: makeEnv({ DSH_HOME: '' }), host: LOOPBACK_HOST }), false);
  assert.equal(evaluateBypass({ env: makeEnv({ DSH_HOME: '/Users/mavis/.dsh' }), host: LOOPBACK_HOST }), false);
  // 默认 home 带尾斜杠 / 反斜杠规范化后仍视为默认 → 不放行
  assert.equal(evaluateBypass({ env: makeEnv({ DSH_HOME: '/Users/mavis/.dsh/' }), host: LOOPBACK_HOST }), false);
  // 含 .. 解析后解析到默认 ~/.dsh → 仍视为默认 → 不放行
  assert.equal(evaluateBypass({ env: makeEnv({ DSH_HOME: '/Users/mavis/.dsh/../.dsh' }), host: LOOPBACK_HOST }), false);
});

test('DSH_HOME 指向隔离目录（带尾斜杠）→ 视为隔离', () => {
  assert.equal(evaluateBypass({ env: makeEnv({ DSH_HOME: '/tmp/dsb-home/' }), host: LOOPBACK_HOST }), true);
});

test('非回环绑定地址 → 不放行', () => {
  assert.equal(evaluateBypass({ env: makeEnv(), host: '10.0.0.1' }), false);
  assert.equal(evaluateBypass({ env: makeEnv(), host: '192.168.1.1' }), false);
  assert.equal(evaluateBypass({ env: makeEnv(), host: '::ffff:10.0.0.1' }), false);
});

test('伪装成 IP 的域名 / 非法 IP 段 → 严格拒绝', () => {
  assert.equal(isLoopbackBindHost('127.example.invalid'), false);
  assert.equal(isLoopbackBindHost('127.1.2.999'), false);
  assert.equal(isLoopbackBindHost('127.1'), false);
  assert.equal(isLoopbackBindHost('127.0.0.1.1'), false);
  assert.equal(isLoopbackBindHost('256.1.1.1'), false);
  assert.equal(evaluateBypass({ env: makeEnv(), host: '127.example.invalid' }), false);
  assert.equal(evaluateBypass({ env: makeEnv(), host: '127.1.2.999' }), false);
});

test('合法回环地址 → 放行', () => {
  assert.equal(isLoopbackBindHost('127.0.0.255'), true);
  assert.equal(isLoopbackBindHost('127.255.255.254'), true);
  assert.equal(isLoopbackBindHost('::ffff:127.0.0.1'), true);
});

test('通配 / 缺失 / 非法绑定地址 → fail-closed', () => {
  assert.equal(isLoopbackBindHost('0.0.0.0'), false);
  assert.equal(isLoopbackBindHost('::'), false);
  assert.equal(isLoopbackBindHost(''), false);
  assert.equal(isLoopbackBindHost(undefined), false);
  assert.equal(evaluateBypass({ env: makeEnv(), host: undefined }), false);
  assert.equal(evaluateBypass({ env: makeEnv(), host: '' }), false);
});

test('缺省 env 取 process.env，但不依赖其取值（注入桩即可）', () => {
  // 直接不传 env：模块内回退 process.env；此处仅断言函数签名与缺省调用不抛错。
  assert.equal(typeof evaluateBypass({ host: LOOPBACK_HOST }), 'boolean');
});
