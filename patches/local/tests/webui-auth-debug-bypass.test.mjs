/**
 * 隔离单测：本地调试旁路联合条件判定（local-debug-bypass）。
 * env 桩注入；隔离目录在临时真实 fs 上构造（不触碰真实 ~/.dsh）。
 * 三条件任一不满足即 fail-closed；目录按真实路径（解 ~ / 符号链接）比较。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const ROOT = path.resolve(import.meta.dirname);
const { evaluateBypass, isolatedHome, isLoopbackBindHost } = await import(
  pathToFileURL(path.join(ROOT, '..', 'dsh-webui-auth@0.3.7', 'reference', 'local-debug-bypass.js')).href
);

// 临时 root：其下 .dsh 模拟默认 ~/.dsh，iso-dsh 模拟隔离 profile。
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bypass-'));
const defaultDsh = path.join(tmpRoot, '.dsh');
const isoDsh = path.join(tmpRoot, 'iso-dsh');
fs.mkdirSync(defaultDsh);
fs.mkdirSync(isoDsh);
// 指向默认目录的符号链接（评审复现：别名被误判为隔离）。
const linkToDefault = path.join(tmpRoot, 'link-to-default-dsh');
fs.symlinkSync(defaultDsh, linkToDefault);

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// 基线 env：HOME=临时 root，DSH_HOME=真实隔离目录，旁路开关打开。
function makeEnv(over = {}) {
  return {
    HOME: tmpRoot,
    DSH_HOME: isoDsh,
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

test('默认 ~/.dsh 的各种别名 → 按真实路径识别为默认，不放行', () => {
  // 空值 / 绝对路径 / 尾斜杠 / .. 归一后回到默认目录。
  assert.equal(isolatedHome(makeEnv({ DSH_HOME: '' })), false);
  assert.equal(isolatedHome(makeEnv({ DSH_HOME: defaultDsh })), false);
  assert.equal(isolatedHome(makeEnv({ DSH_HOME: defaultDsh + '/' })), false);
  assert.equal(isolatedHome(makeEnv({ DSH_HOME: path.join(defaultDsh, '..', '.dsh') })), false);
  // 评审复现：DSH_HOME=~/.dsh（~ 未展开此前被误判为隔离）。
  assert.equal(isolatedHome(makeEnv({ DSH_HOME: '~/.dsh' })), false);
  // 评审复现：指向默认 .dsh 的符号链接，按真实路径同一 inode 识别为默认。
  assert.equal(isolatedHome(makeEnv({ DSH_HOME: linkToDefault })), false);
});

test('DSH_HOME 指向隔离目录（带尾斜杠）→ 视为隔离', () => {
  assert.equal(evaluateBypass({ env: makeEnv({ DSH_HOME: isoDsh + '/' }), host: LOOPBACK_HOST }), true);
});

test('隔离目录不存在 / 不可达 → realpath 失败 fail-closed 不放行', () => {
  assert.equal(isolatedHome(makeEnv({ DSH_HOME: path.join(tmpRoot, 'does-not-exist') })), false);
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
