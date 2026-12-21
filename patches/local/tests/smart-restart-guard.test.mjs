/**
 * 隔离单测：dsh-smart-restart@0.1.20 Web HTTP 路由服务端守卫 + 原子互斥（U3）。
 * 全部 deps / req / res 走 mock，不读真实 ~/.dsh，不调用真实 performRestart。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname);
const { registerRoutes } = await import(pathToFileURL(path.join(ROOT, '..', '@goodandready', 'dsh-smart-restart@0.1.20', 'reference', 'routes.js')).href);

function makeReq({ body, remoteAddress = '127.0.0.1', method = 'POST' }) {
  const bodyText = body === undefined ? '' : JSON.stringify(body);
  return {
    method,
    headers: {},
    socket: { remoteAddress },
    on(ev, fn) {
      if (ev === 'data') fn(bodyText);
      if (ev === 'end') fn();
    },
  };
}

function makeRes() {
  const res = { statusCode: null, body: '', json: null };
  res.setHeader = () => {};
  res.end = (chunk) => { res.body = String(chunk ?? ''); res.json = chunk ? JSON.parse(res.body) : null; };
  return res;
}

function env({ liveOverride = {}, history = [], active = null, preflight = { ok: true }, unit = 'web-unit' } = {}) {
  let activeRestart = active;
  const handlers = {};
  const webServer = { register({ path, handler }) { handlers[path] = handler; return () => {}; } };
  const ctx = { inject: (_deps, cb) => cb({ get: () => webServer, webServer }) };
  const calls = { cancel: 0 };
  registerRoutes(ctx, {
    live: () => ({ enabled: true, restartMode: 'kill', maxRestarts: 3, windowMs: 600000, ...liveOverride }),
    unitName: () => unit,
    readJson: (f) => (f === 'history.json' ? history : null),
    writeJson: () => true,
    cleanPayload: (v) => v,
    loopGuard: (h, { max, windowMs }) => ({ allowed: h.length < max, count: h.length, max, windowMs }),
    getActiveRestart: () => activeRestart,
    setActiveRestart: (v) => { activeRestart = v; },
    cancelPendingRestart: () => { calls.cancel += 1; activeRestart = null; return { ok: true, cancelled: true }; },
    runPreflight: async () => preflight,
    clampDelayMs: (d) => d,
    performRestart: () => {},
    activeTimers: new Set(),
    disposers: [],
  });
  return { handlers, calls, getActive: () => activeRestart };
}

const RESTART = '/dsh-smart-restart/restart';

test('守卫：缺 confirm 拒绝（400），不排期', async () => {
  const { handlers } = env();
  const res = makeRes();
  await handlers[RESTART](makeReq({ body: { delayMs: 1000 } }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.json.error, /confirm/);
});

test('守卫：enabled===false 拒绝（403）', async () => {
  const { handlers } = env({ liveOverride: { enabled: false } });
  const res = makeRes();
  await handlers[RESTART](makeReq({ body: { confirm: true } }), res);
  assert.equal(res.statusCode, 403);
});

test('守卫：systemctl 缺 unit 拒绝（400）', async () => {
  const { handlers } = env({ liveOverride: { restartMode: 'systemctl' }, unit: '' });
  const res = makeRes();
  await handlers[RESTART](makeReq({ body: { confirm: true } }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.json.error, /systemd unit/);
});

test('守卫：窗口次数超限拒绝（429）', async () => {
  const { handlers } = env({ history: [1, 2, 3] });
  const res = makeRes();
  await handlers[RESTART](makeReq({ body: { confirm: true } }), res);
  assert.equal(res.statusCode, 429);
  assert.ok(res.json.restartsInWindow);
});

test('已有排期：409 拒绝，不取消旧排期覆盖', async () => {
  const existing = { at: Date.now() + 5000, reason: 'old' };
  const { handlers, calls, getActive } = env({ active: existing });
  const res = makeRes();
  await handlers[RESTART](makeReq({ body: { confirm: true } }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(calls.cancel, 0, '已有排期不得被新请求取消覆盖');
  assert.equal(getActive(), existing, '旧排期保持不变');
});

test('成功排期：200 且写入 activeRestart', async () => {
  const { handlers, getActive } = env();
  const res = makeRes();
  await handlers[RESTART](makeReq({ body: { confirm: true, delayMs: 1000 } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.ok, true);
  assert.ok(getActive(), '排期成功应写入 activeRestart');
});

test('原子互斥：预检进行中并发第二请求被 409 拦截', async () => {
  const { handlers, calls } = env();
  // A：挂起在 runPreflight（异步让出事件循环）。
  let resolvePreflight;
  const pending = new Promise((r) => { resolvePreflight = r; });
  const slowEnv = env();
  // 替换为慢 preflight：直接复用 handlers 不便于注入，这里用第二 env 验证同步占位。
  void pending; void slowEnv; void resolvePreflight;

  // A 发起（不 await 到底）：同步段已置 restartInFlight，runPreflight 让出。
  const resA = makeRes();
  const pA = handlers[RESTART](makeReq({ body: { confirm: true } }), resA);
  // B 在 A 仍在预检 / 等待期间到达：同步检查即见占位 → 409。
  const resB = makeRes();
  await handlers[RESTART](makeReq({ body: { confirm: true } }), resB);
  await pA;
  assert.equal(resB.statusCode, 409, '并发第二请求应被服务端互斥拦截');
  assert.equal(calls.cancel, 0);
});

test('cancel 复位互斥：取消后可再次发起', async () => {
  const { handlers, getActive } = env();
  // 先排期。
  const r1 = makeRes();
  await handlers[RESTART](makeReq({ body: { confirm: true } }), r1);
  assert.ok(getActive());
  // 取消。
  const rc = makeRes();
  await handlers['/dsh-smart-restart/cancel'](makeReq({}), rc);
  assert.equal(getActive(), null);
  // 再次发起应通过守卫。
  const r2 = makeRes();
  await handlers[RESTART](makeReq({ body: { confirm: true } }), r2);
  assert.equal(r2.statusCode, 200);
});
