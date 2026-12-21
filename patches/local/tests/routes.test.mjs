/**
 * 隔离单测：dsh-smart-restart Web HTTP 路由编排（routes.js）接入共享状态机。
 * 注入真实 createRestartState 实例，其余 deps mock，不读真实 ~/.dsh。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname);
const { registerRoutes } = await import(pathToFileURL(path.join(ROOT, '..', '@goodandready', 'dsh-smart-restart@0.1.20', 'reference', 'routes.js')).href);
const { createRestartState } = await import(pathToFileURL(path.join(ROOT, '..', '@goodandready', 'dsh-smart-restart@0.1.20', 'reference', 'restart-state.js')).href);

function makeReq({ body, remoteAddress = '127.0.0.1', method = 'POST' }) {
  const bodyText = body === undefined ? '' : JSON.stringify(body);
  return {
    method,
    headers: {},
    socket: { remoteAddress },
    on(ev, fn) { if (ev === 'data') fn(bodyText); if (ev === 'end') fn(); },
  };
}

function makeRes() {
  const res = { statusCode: null, body: '', json: null };
  res.setHeader = () => {};
  res.end = (chunk) => { res.body = String(chunk ?? ''); res.json = chunk ? JSON.parse(res.body) : null; };
  return res;
}

function env({ liveOverride = {}, history = [], preflight = { ok: true }, guardAllowed = true, slowPreflight = false, preflightThrow = false } = {}) {
  const activeTimers = new Set();
  const performCalls = [];
  const state = createRestartState({
    live: () => ({ enabled: true, restartMode: 'kill', maxRestarts: 3, windowMs: 600000, ...liveOverride }),
    readJson: (f) => (f === 'history.json' ? history : null),
    loopGuard: () => ({ allowed: guardAllowed, count: history.length, max: 3, windowMs: 600000 }),
    performRestart: (mode, unit) => performCalls.push({ mode, unit }),
    activeTimers,
    logger: { info: () => {}, warn: () => {} },
  });
  const handlers = {};
  const webServer = { register({ path, handler }) { handlers[path] = handler; return () => {}; } };
  const ctx = { inject: (_deps, cb) => cb({ get: () => webServer, webServer }) };

  let preflightPromise;
  registerRoutes(ctx, {
    live: () => ({ enabled: true, restartMode: 'kill', maxRestarts: 3, windowMs: 600000, ...liveOverride }),
    unitName: () => 'web-unit.service',
    readJson: (f) => (f === 'history.json' ? history : null),
    writeJson: () => true,
    cleanPayload: (v) => v,
    loopGuard: () => ({ allowed: guardAllowed, count: history.length, max: 3, windowMs: 600000 }),
    getActiveRestart: state.getActiveRestart,
    setActiveRestart: state.setActiveRestart,
    cancelPendingRestart: state.cancelPendingRestart,
    runPreflight: async () => {
      if (preflightThrow) throw new Error('preflight boom');
      if (slowPreflight) { preflightPromise = new Promise((r) => { setTimeout(() => r(preflight), 20); }); return preflightPromise; }
      return preflight;
    },
    clampDelayMs: (d) => d,
    performRestart: (m, u) => performCalls.push({ mode: m, unit: u }),
    activeTimers,
    disposers: [],
    claimRestartOp: state.claimRestartOp,
    releaseRestartOp: state.releaseRestartOp,
    finalizeRestartOp: state.finalizeRestartOp,
    resolveRestartMode: state.resolveRestartMode,
  });
  return { handlers, state, activeTimers, performCalls };
}

const RESTART = '/dsh-smart-restart/restart';
const CANCEL = '/dsh-smart-restart/cancel';

test('守卫：缺 confirm 400；enabled false 403；非法模式 400', async () => {
  let e = env();
  let r = makeRes();
  await e.handlers[RESTART](makeReq({ body: { delayMs: 1000 } }), r);
  assert.equal(r.statusCode, 400);

  e = env({ liveOverride: { enabled: false } });
  r = makeRes();
  await e.handlers[RESTART](makeReq({ body: { confirm: true } }), r);
  assert.equal(r.statusCode, 403);

  e = env({ liveOverride: { restartMode: 'reboot' } });
  r = makeRes();
  await e.handlers[RESTART](makeReq({ body: { confirm: true } }), r);
  assert.equal(r.statusCode, 400);
  assert.match(r.json.error, /unsupported restartMode/);
});

test('守卫：窗口超限 429；preflight 失败 400 且释放在途', async () => {
  let e = env({ guardAllowed: false });
  let r = makeRes();
  await e.handlers[RESTART](makeReq({ body: { confirm: true } }), r);
  assert.equal(r.statusCode, 429);

  e = env({ preflight: { ok: false, error: 'port conflict' } });
  r = makeRes();
  await e.handlers[RESTART](makeReq({ body: { confirm: true } }), r);
  assert.equal(r.statusCode, 400);
  assert.equal(e.state.getActiveRestart(), null, 'preflight 失败后在途操作应被释放');
});

test('并发：慢 preflight 期间第二请求被 409 拦截，不覆盖第一请求', async () => {
  const e = env({ slowPreflight: true });
  const resA = makeRes();
  const pA = e.handlers[RESTART](makeReq({ body: { confirm: true, reason: 'A' } }), resA);
  // A 已 claim，正在慢 preflight；B 到达应见在途 → 409。
  const resB = makeRes();
  await e.handlers[RESTART](makeReq({ body: { confirm: true, reason: 'B' } }), resB);
  assert.equal(resB.statusCode, 409);
  await pA;
  assert.equal(resA.statusCode, 200);
  assert.equal(e.state.getActiveRestart().reason, 'A');
  for (const t of e.activeTimers) { clearTimeout(t); e.activeTimers.delete(t); }
});

test('成功排期 200 并返回 opId；cancel 带 opId 取消', async () => {
  const e = env();
  const r = makeRes();
  await e.handlers[RESTART](makeReq({ body: { confirm: true, delayMs: 1000 } }), r);
  assert.equal(r.statusCode, 200);
  assert.ok(r.json.opId);
  const active = e.state.getActiveRestart();
  assert.equal(active.opId, r.json.opId);

  const rc = makeRes();
  await e.handlers[CANCEL](makeReq({ body: { opId: active.opId } }), rc);
  assert.equal(rc.json.ok, true);
  assert.equal(e.state.getActiveRestart(), null);
  for (const t of e.activeTimers) { clearTimeout(t); e.activeTimers.delete(t); }
});

test('cancel 错误 opId 拒绝，不删除当前操作', async () => {
  const e = env();
  const r = makeRes();
  await e.handlers[RESTART](makeReq({ body: { confirm: true } }), r);
  const active = e.state.getActiveRestart();
  const rc = makeRes();
  await e.handlers[CANCEL](makeReq({ body: { opId: 'op-wrong' } }), rc);
  assert.equal(rc.json.ok, false);
  assert.equal(e.state.getActiveRestart().opId, active.opId);
  for (const t of e.activeTimers) { clearTimeout(t); e.activeTimers.delete(t); }
});

test('preflight 抛异常：500 并释放在途，不永久占用重启锁', async () => {
  const e = env({ preflightThrow: true });
  const r = makeRes();
  await e.handlers[RESTART](makeReq({ body: { confirm: true } }), r);
  assert.equal(r.statusCode, 500);
  assert.equal(e.state.getActiveRestart(), null, '抛异常后在途操作必须释放，后续请求不得被 409 卡死');

  // 释放后第二请求可正常 claim（不再被永久占用）。
  const e2 = env();
  const r2 = makeRes();
  await e2.handlers[RESTART](makeReq({ body: { confirm: true } }), r2);
  assert.equal(r2.statusCode, 200);
  for (const t of e2.activeTimers) { clearTimeout(t); e2.activeTimers.delete(t); }
});

test('cancel 未携带 opId：fail-closed 拒绝，不取消当前操作', async () => {
  const e = env();
  const r = makeRes();
  await e.handlers[RESTART](makeReq({ body: { confirm: true } }), r);
  const active = e.state.getActiveRestart();
  const rc = makeRes();
  await e.handlers[CANCEL](makeReq({ body: {} }), rc);
  assert.equal(rc.json.ok, false);
  assert.equal(e.state.getActiveRestart().opId, active.opId);
  for (const t of e.activeTimers) { clearTimeout(t); e.activeTimers.delete(t); }
});

test('status 轮询暴露在途 opId，供上游前端取消按钮归属', async () => {
  const e = env();
  const r = makeRes();
  await e.handlers[RESTART](makeReq({ body: { confirm: true, delayMs: 1000 } }), r);
  const active = e.state.getActiveRestart();

  const rs = makeRes();
  await e.handlers['/dsh-smart-restart/status'](makeReq({ method: 'GET' }), rs);
  assert.equal(rs.statusCode, 200);
  assert.equal(rs.json.status.scheduled.opId, active.opId);
  for (const t of e.activeTimers) { clearTimeout(t); e.activeTimers.delete(t); }
});
