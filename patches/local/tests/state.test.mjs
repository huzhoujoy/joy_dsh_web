/**
 * 隔离单测：dsh-smart-restart 共享重启状态机（restart-state.js）。
 * 全部 deps mock，不读真实 ~/.dsh，不触发真实 performRestart。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname);
const { createRestartState } = await import(pathToFileURL(path.join(ROOT, '..', '@goodandready', 'dsh-smart-restart@0.1.20', 'reference', 'restart-state.js')).href);

function makeDeps({ liveOverride = {}, history = [], performCalls = [], guardAllowed = true } = {}) {
  const activeTimers = new Set();
  const deps = {
    live: () => ({ enabled: true, restartMode: 'kill', maxRestarts: 3, windowMs: 600000, ...liveOverride }),
    readJson: (f) => (f === 'history.json' ? history : null),
    loopGuard: () => ({ allowed: guardAllowed, count: history.length, max: 3, windowMs: 600000 }),
    performRestart: (mode, unit) => performCalls.push({ mode, unit }),
    activeTimers,
    logger: { info: () => {}, warn: () => {}, },
  };
  return { deps, activeTimers, performCalls };
}

function cleanupTimers(activeTimers) {
  for (const t of activeTimers) { clearTimeout(t); activeTimers.delete(t); }
}

test('模式校验：kill / systemctl 合法，未知与非法被拒绝', () => {
  const { deps } = makeDeps();
  const s = createRestartState(deps);
  assert.equal(s.resolveRestartMode('kill').ok, true);
  assert.equal(s.resolveRestartMode('systemctl').ok, true);
  assert.equal(s.resolveRestartMode('  KILL  ').mode, 'kill');
  const bad = s.resolveRestartMode('reboot');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /unsupported restartMode/);
  const bad2 = s.resolveRestartMode('');
  assert.equal(bad2.ok, false);
});

test('模式校验：配置里的非法 restartMode 被拒绝', () => {
  const { deps } = makeDeps({ liveOverride: { restartMode: 'reboot' } });
  const s = createRestartState(deps);
  const r = s.resolveRestartMode();
  assert.equal(r.ok, false);
  assert.match(r.error, /reboot/);
});

test('占位：首次 claim 成功，第二次 claim 冲突且不覆盖', () => {
  const { deps } = makeDeps();
  const s = createRestartState(deps);
  const a = s.claimRestartOp({ source: 'webui', reason: 'old' });
  assert.equal(a.ok, true);
  const b = s.claimRestartOp({ source: 'agent-tool', reason: 'new' });
  assert.equal(b.ok, false);
  assert.equal(b.conflict.opId, a.opId);
  assert.equal(s.getActiveRestart().reason, 'old');
});

test('releaseRestartOp：仅匹配 opId 释放；旧 opId 不能删除新操作', () => {
  const { deps } = makeDeps();
  const s = createRestartState(deps);
  const a = s.claimRestartOp({ reason: 'A' });
  assert.equal(s.releaseRestartOp(a.opId), true);
  assert.equal(s.getActiveRestart(), null);

  const b = s.claimRestartOp({ reason: 'B' });
  // A 的过期回调尝试释放 B —— 必须失败，不删 B。
  assert.equal(s.releaseRestartOp(a.opId), false);
  assert.equal(s.getActiveRestart().opId, b.opId);
});

test('cancel：无在途返回 cancelled:false；带错误 opId 拒绝并返回 conflictOpId', () => {
  const { deps } = makeDeps();
  const s = createRestartState(deps);
  const none = s.cancelPendingRestart('test');
  assert.equal(none.ok, true);
  assert.equal(none.cancelled, false);

  const a = s.claimRestartOp({ reason: 'A', sessionId: 's1' });
  const wrong = s.cancelPendingRestart('test', 'op-does-not-exist');
  assert.equal(wrong.ok, false);
  assert.equal(wrong.conflictOpId, a.opId);
  assert.equal(s.getActiveRestart().opId, a.opId);
});

test('cancel：preflight 阶段取消置 cancelled，保留记录供回调释放', () => {
  const { deps } = makeDeps();
  const s = createRestartState(deps);
  const a = s.claimRestartOp({ reason: 'A' });
  const res = s.cancelPendingRestart('webui-cancel', a.opId);
  assert.equal(res.ok, true);
  assert.equal(res.opId, a.opId);
  const cur = s.getActiveRestart();
  assert.equal(cur.cancelled, true);
  assert.equal(cur.stage, 'preflight');
  assert.equal(s.isCurrentOp(a.opId), false);
});

test('cancel：有在途时未携带 opId 必须 fail-closed，不得取消当前操作', () => {
  const { deps } = makeDeps();
  const s = createRestartState(deps);
  const a = s.claimRestartOp({ reason: 'A', sessionId: 's1' });
  const noId = s.cancelPendingRestart('webui-cancel', undefined);
  assert.equal(noId.ok, false);
  assert.equal(noId.cancelled, false);
  assert.equal(noId.conflictOpId, a.opId);
  assert.equal(s.getActiveRestart().opId, a.opId, '缺 opId 的旧请求不得取消新操作');
  const empty = s.cancelPendingRestart('webui-cancel', '');
  assert.equal(empty.ok, false);
  assert.equal(s.getActiveRestart().opId, a.opId);
});

test('finalize：opId 不匹配返回 superseded；已取消返回 cancelled', () => {
  const { deps } = makeDeps();
  const s = createRestartState(deps);
  const a = s.claimRestartOp({ reason: 'A' });
  const sup = s.finalizeRestartOp('op-other', { mode: 'kill', unit: 'u', reason: 'x', delayMs: 5 });
  assert.equal(sup.ok, false);
  assert.equal(sup.reason, 'superseded');

  s.cancelPendingRestart('test', a.opId);
  const canc = s.finalizeRestartOp(a.opId, { mode: 'kill', unit: 'u', reason: 'x', delayMs: 5 });
  assert.equal(canc.ok, false);
  assert.equal(canc.reason, 'cancelled');
});

test('finalize：disabled / 非法模式 / loop-guard 分别拒绝并释放', () => {
  const cases = [
    { liveOverride: { enabled: false }, reason: 'disabled' },
    { liveOverride: { restartMode: 'reboot' }, reason: /unsupported restartMode/ },
    { guardAllowed: false, reason: 'loop-guard' },
  ];
  for (const c of cases) {
    const { deps, activeTimers } = makeDeps(c);
    const s = createRestartState(deps);
    const a = s.claimRestartOp({ reason: 'A' });
    const r = s.finalizeRestartOp(a.opId, { mode: 'kill', unit: 'u', reason: 'x', delayMs: 5 });
    assert.equal(r.ok, false);
    if (typeof c.reason === 'string') assert.equal(r.reason, c.reason);
    else assert.match(r.reason, c.reason);
    assert.equal(s.getActiveRestart(), null, '拒绝后应释放在途操作');
    cleanupTimers(activeTimers);
  }
});

test('finalize：成功挂 timer 写入 record；timer 回调核对 opId 不误触发新操作', () => {
  const { deps, activeTimers, performCalls } = makeDeps();
  const s = createRestartState(deps);
  const a = s.claimRestartOp({ reason: 'A', sessionId: 's1' });
  const r = s.finalizeRestartOp(a.opId, { mode: 'kill', unit: 'u', reason: 'x', delayMs: 10 });
  assert.equal(r.ok, true);
  assert.equal(r.record.stage, 'scheduled');
  assert.equal(r.record.opId, a.opId);
  assert.ok(activeTimers.size === 1);

  // 在 timer 触发前，另一操作接管（模拟旧流程等待期间新标签拿到新锁）。
  s.releaseRestartOp(a.opId);
  const b = s.claimRestartOp({ reason: 'B' });
  assert.ok(b.ok);
  // 等待旧 timer 到期：旧回调见到当前 opId 已变，不得 performRestart。
  return new Promise((resolve) => {
    setTimeout(() => {
      assert.equal(performCalls.length, 0, '旧操作回调不得触发新操作的重启');
      assert.equal(s.getActiveRestart().opId, b.opId, '新操作保持在途');
      cleanupTimers(activeTimers);
      resolve();
    }, 30);
  });
});

test('finalize：合法 timer 到期触发 performRestart 并清空在途', () => {
  const { deps, activeTimers, performCalls } = makeDeps({ liveOverride: { restartMode: 'systemctl' } });
  const s = createRestartState(deps);
  const a = s.claimRestartOp({ reason: 'A' });
  s.finalizeRestartOp(a.opId, { mode: 'systemctl', unit: 'web-unit.service', reason: 'x', delayMs: 10 });
  return new Promise((resolve) => {
    setTimeout(() => {
      assert.equal(performCalls.length, 1);
      assert.equal(performCalls[0].mode, 'systemctl');
      assert.equal(s.getActiveRestart(), null);
      cleanupTimers(activeTimers);
      resolve();
    }, 30);
  });
});

test('finalize：等待期配置模式变更 → 拒绝本次安排并释放，不排未经预检的新模式', () => {
  // claim/预检时快照 systemctl；finalize 复核时 live 已改为 kill。新模式未经本次
  // 预检，fail-closed 拒绝，不得把 kill 重启排上 timer。
  const liveOverride = { restartMode: 'systemctl' };
  const { deps, activeTimers, performCalls } = makeDeps({ liveOverride });
  const s = createRestartState(deps);
  const a = s.claimRestartOp({ reason: 'A', mode: 'systemctl' });
  liveOverride.restartMode = 'kill'; // 等待期改配置
  const r = s.finalizeRestartOp(a.opId, { mode: 'systemctl', unit: 'u', reason: 'x', delayMs: 10 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'mode-changed');
  assert.equal(s.getActiveRestart(), null, '拒绝后应释放在途操作');
  assert.equal(activeTimers.size, 0, '不得挂 timer');
  assert.equal(performCalls.length, 0, '不得触发重启');
  cleanupTimers(activeTimers);
});
