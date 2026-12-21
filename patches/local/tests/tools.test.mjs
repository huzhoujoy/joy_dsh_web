/**
 * 隔离单测：dsh-smart-restart Agent 工具编排（tools.js）接入共享状态机。
 * @deepseek-ai/dsh-tools 由本地 stub 提供；其余 deps mock。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { registerHooks } from 'node:module';

const ROOT = path.resolve(import.meta.dirname);
// Redirect the upstream `@deepseek-ai/dsh-tools` bare specifier to the
// fixtures stub (no Git-tracked node_modules). Must run before the reference
// module is dynamically imported below.
const dshToolsStub = pathToFileURL(path.join(ROOT, 'fixtures', 'stubs', '@deepseek-ai', 'dsh-tools', 'index.js')).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') return nextResolve(dshToolsStub, context);
    return nextResolve(specifier, context);
  },
});
const { registerTools } = await import(pathToFileURL(path.join(ROOT, '..', '@goodandready', 'dsh-smart-restart@0.1.20', 'reference', 'tools.js')).href);
const { createRestartState } = await import(pathToFileURL(path.join(ROOT, '..', '@goodandready', 'dsh-smart-restart@0.1.20', 'reference', 'restart-state.js')).href);

function env({ liveOverride = {}, history = [], guardAllowed = true, preflight = { ok: true }, preflightThrow = false, drainThrow = false } = {}) {
  const activeTimers = new Set();
  const performCalls = [];
  const state = createRestartState({
    live: () => ({ enabled: true, restartMode: 'kill', maxRestarts: 3, windowMs: 600000, requireApproval: false, ...liveOverride }),
    readJson: (f) => (f === 'history.json' ? history : null),
    loopGuard: () => ({ allowed: guardAllowed, count: history.length, max: 3, windowMs: 600000 }),
    performRestart: (m, u) => performCalls.push({ mode: m, unit: u }),
    activeTimers,
    logger: { info: () => {}, warn: () => {} },
  });
  const defs = {};
  const ctx = { tools: { register: (def) => { defs[def.name] = def; return () => {}; } } };
  const writes = [];
  const base = {
    live: () => ({ enabled: true, restartMode: 'kill', maxRestarts: 3, windowMs: 600000, requireApproval: false, ...liveOverride }),
    cleanPayload: (v) => v,
    readJson: (f) => (f === 'history.json' ? history : null),
    writeJson: (f, v) => { writes.push({ f, v }); return true; },
    unitName: () => 'web-unit.service',
    previousMarker: null,
    getActiveRestart: state.getActiveRestart,
    setActiveRestart: state.setActiveRestart,
    loopGuard: () => ({ allowed: guardAllowed, count: history.length, max: 3, windowMs: 600000 }),
    cancelPendingRestart: state.cancelPendingRestart,
    callerSession: () => 's1',
    runPreflight: async () => {
      if (preflightThrow) throw new Error('preflight boom');
      return preflight;
    },
    formatPreflightFailureReport: (p) => p.error || 'failed',
    deliverTo: () => {},
    drainActiveAgents: async () => {
      if (drainThrow) throw new Error('drain boom');
      return { drained: true, waitedMs: 1, activeCount: 0 };
    },
    getAgents: () => [],
    clampDelayMs: (d) => d,
    performRestart: (m, u) => performCalls.push({ mode: m, unit: u }),
    activeTimers,
    safeGet: () => undefined,
    logger: { warn: () => {}, info: () => {} },
    disposers: [],
    claimRestartOp: state.claimRestartOp,
    releaseRestartOp: state.releaseRestartOp,
    isCurrentOp: state.isCurrentOp,
    finalizeRestartOp: state.finalizeRestartOp,
    resolveRestartMode: state.resolveRestartMode,
  };
  registerTools(ctx, base);
  return { defs, state, activeTimers, writes };
}

const exec = (defs, args) => defs['dsh_restart'].execute(args, { approved: true });

test('confirm 缺失拒绝；非法模式拒绝', async () => {
  let e = env();
  let r = await exec(e.defs, {});
  assert.equal(r.ok, false);
  assert.match(r.error, /confirm/);

  e = env({ liveOverride: { restartMode: 'reboot' } });
  r = await exec(e.defs, { confirm: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /unsupported restartMode/);
});

test('已有在途：第二次工具调用 409 冲突，不覆盖', async () => {
  const e = env();
  const first = await exec(e.defs, { confirm: true, reason: 'A' });
  assert.equal(first.ok, true);
  const second = await exec(e.defs, { confirm: true, reason: 'B' });
  assert.equal(second.ok, false);
  assert.match(second.error, /already pending/);
  assert.equal(e.state.getActiveRestart().reason, 'A');
  for (const t of e.activeTimers) { clearTimeout(t); e.activeTimers.delete(t); }
});

test('preflight 失败释放在途；成功排期返回 opId', async () => {
  let e = env({ preflight: { ok: false, error: 'port conflict' } });
  let r = await exec(e.defs, { confirm: true });
  assert.equal(r.ok, false);
  assert.equal(e.state.getActiveRestart(), null);

  e = env();
  r = await exec(e.defs, { confirm: true, reason: 'rc', delayMs: 1000 });
  assert.equal(r.ok, true);
  assert.ok(r.opId);
  assert.ok(e.writes.find((w) => w.f === 'intent.json'));
  for (const t of e.activeTimers) { clearTimeout(t); e.activeTimers.delete(t); }
});

test('preflight 抛异常：释放在途，不永久占用重启锁', async () => {
  const e = env({ preflightThrow: true });
  const r = await exec(e.defs, { confirm: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /preflight threw/);
  assert.equal(e.state.getActiveRestart(), null, '抛异常后在途操作必须释放');
});

test('drain 抛异常：释放在途，不永久占用重启锁', async () => {
  const e = env({ drainThrow: true });
  const r = await exec(e.defs, { confirm: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /drain threw/);
  assert.equal(e.state.getActiveRestart(), null, 'drain 抛异常后在途操作必须释放');
});
