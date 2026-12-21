/**
 * 隔离单测：dsh-smart-restart 聊天命令编排（pipeline.js）接入共享状态机。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname);
const { executeChatRestartPipeline } = await import(pathToFileURL(path.join(ROOT, '..', '@goodandready', 'dsh-smart-restart@0.1.20', 'reference', 'pipeline.js')).href);
const { createRestartState } = await import(pathToFileURL(path.join(ROOT, '..', '@goodandready', 'dsh-smart-restart@0.1.20', 'reference', 'restart-state.js')).href);

function env({ liveOverride = {}, history = [], guardAllowed = true, drainDrained = true, drainThrow = false } = {}) {
  const activeTimers = new Set();
  const performCalls = [];
  const state = createRestartState({
    live: () => ({ enabled: true, restartMode: 'kill', maxRestarts: 3, windowMs: 600000, ...liveOverride }),
    readJson: (f) => (f === 'history.json' ? history : null),
    loopGuard: () => ({ allowed: guardAllowed, count: history.length, max: 3, windowMs: 600000 }),
    performRestart: (m, u) => performCalls.push({ mode: m, unit: u }),
    activeTimers,
    logger: { info: () => {}, warn: () => {} },
  });
  const writes = [];
  const deps = {
    live: () => ({ enabled: true, restartMode: 'kill', maxRestarts: 3, windowMs: 600000, ...liveOverride }),
    unitName: () => 'web-unit.service',
    runPreflight: async () => ({ ok: true }),
    formatPreflightFailureReport: (p) => p.error || 'failed',
    loopGuard: () => ({ allowed: guardAllowed, count: history.length, max: 3, windowMs: 600000 }),
    readJson: (f) => (f === 'history.json' ? history : null),
    writeJson: (f, v) => { writes.push({ f, v }); return true; },
    drainActiveAgents: async () => {
      if (drainThrow) throw new Error('drain boom');
      return { drained: drainDrained, waitedMs: 1, activeCount: 0 };
    },
    getAgents: () => [],
    logger: { warn: () => {}, info: () => {} },
    cancelPendingRestart: state.cancelPendingRestart,
    clampDelayMs: (d) => d,
    activeTimers,
    setActiveRestart: state.setActiveRestart,
    performRestart: (m, u) => performCalls.push({ mode: m, unit: u }),
    claimRestartOp: state.claimRestartOp,
    releaseRestartOp: state.releaseRestartOp,
    finalizeRestartOp: state.finalizeRestartOp,
    resolveRestartMode: state.resolveRestartMode,
  };
  return { state, deps, activeTimers, writes };
}

test('enabled false 与非法模式被拒绝', async () => {
  let e = env({ liveOverride: { enabled: false } });
  let out = await executeChatRestartPipeline({ confirm: true }, e.deps);
  assert.match(out, /disabled/);

  e = env({ liveOverride: { restartMode: 'reboot' } });
  out = await executeChatRestartPipeline({ confirm: true }, e.deps);
  assert.match(out, /Invalid restartMode/);
});

test('confirm 未通过返回确认提示，不占锁', async () => {
  const e = env();
  const out = await executeChatRestartPipeline({}, e.deps);
  assert.match(out, /Confirm DeepSeek Harness Restart/);
  assert.equal(e.state.getActiveRestart(), null);
});

test('已有在途：第二次命令不覆盖，返回 already pending', async () => {
  const e = env();
  const first = await executeChatRestartPipeline({ confirm: true, reason: 'first' }, e.deps);
  assert.match(first, /Restarting/);
  const second = await executeChatRestartPipeline({ confirm: true, reason: 'second' }, e.deps);
  assert.match(second, /already pending/);
  assert.equal(e.state.getActiveRestart().reason, 'first');
  for (const t of e.activeTimers) { clearTimeout(t); e.activeTimers.delete(t); }
});

test('成功排期：写 intent.json 并返回倒计时', async () => {
  const e = env();
  const out = await executeChatRestartPipeline({ confirm: true, reason: 'rc', delayMs: 1000 }, e.deps);
  assert.match(out, /Restarting/);
  assert.ok(e.writes.find((w) => w.f === 'intent.json'));
  const active = e.state.getActiveRestart();
  assert.equal(active.mode, 'kill');
  for (const t of e.activeTimers) { clearTimeout(t); e.activeTimers.delete(t); }
});

test('drain 抛异常：释放在途操作，不永久占用重启锁', async () => {
  const e = env({ drainThrow: true });
  const out = await executeChatRestartPipeline({ confirm: true, reason: 'boom' }, e.deps);
  assert.match(out, /Drain threw/);
  assert.equal(e.state.getActiveRestart(), null, 'drain 抛异常后在途操作必须释放');
});
