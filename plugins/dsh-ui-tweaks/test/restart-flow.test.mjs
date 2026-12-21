/**
 * dsh-ui-tweaks 账户菜单「重启 DS Bot」状态机单测（任务二）。
 *
 * 覆盖：
 *  1. 纯判定 statusBlocked：enabled / mode / scheduled / restartsInWindow.allowed 各分支；
 *  2. 账户菜单重启项幂等注入（data-uit-restart，锚点后插入，不搬移原生节点）；
 *  3. 点击预检：允许才进确认浮层；禁用 / 窗口上限 / 已排期 / 不可用均拦截，不发重启 POST；
 *  4. 确认后复检：预检通过但复检被后端拦截（已排期等）→ 不 POST restart。
 *
 * 纪律：全部 fetch 走 mock，模拟时钟；绝不调用真实 /dsh-smart-restart/restart；
 * 不触碰 mini-board 侧栏红线（重启入口只在账户菜单）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLIENT_SRC = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'client.js'), 'utf8');

const STATUS_URL = '/dsh-smart-restart/status';
const RESTART_URL = '/dsh-smart-restart/restart';
const CANCEL_URL = '/dsh-smart-restart/cancel';

const MEM_STORAGE = Symbol('mem');

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

function matchSel(el, sel) {
  const tagMatch = /^([a-z]+)?/.exec(sel)[1];
  if (tagMatch && el.tag !== tagMatch) return false;
  const attrRe = /\[([a-z-]+)(?:=[^]]+)?\]/g;
  let m;
  while ((m = attrRe.exec(sel))) {
    if (el.getAttribute(m[1]) == null) return false;
  }
  const classRe = /\.([a-z-]+)/g;
  while ((m = classRe.exec(sel))) {
    if (!String(el.className).split(/\s+/).includes(m[1])) return false;
  }
  return true;
}

class MockElement {
  constructor(tag, ns) {
    this.tag = tag;
    this.ns = ns || null;
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.style = {};
    this.className = '';
    this.dataset = {};
    this._text = '';
    this.parentNode = null;
    this.childNodes = [];
  }

  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() {
    if (this._text) return this._text;
    return this.children.map((c) => c.textContent).join('');
  }

  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === 'class') this.className = String(v);
    if (k === 'data-uit-restart' || k === 'data-uit-elapsed') this.dataset[k] = String(v);
  }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  appendChild(c) {
    c.parentNode = this;
    this.children.push(c);
    this.childNodes.push(c);
    return c;
  }
  insertBefore(node, ref) {
    node.parentNode = this;
    const idx = this.children.indexOf(ref);
    if (idx < 0) this.children.push(node);
    else this.children.splice(idx, 0, node);
    return node;
  }
  removeChild(c) {
    this.children = this.children.filter((x) => x !== c);
    this.childNodes = this.childNodes.filter((x) => x !== c);
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  addEventListener(ev, fn) {
    (this.listeners[ev] ||= []).push(fn);
  }
  click(...args) {
    for (const fn of this.listeners.click || []) fn(...args);
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (el) => {
      for (const c of el.children) {
        if (matchSel(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  focus() {}
}

function buildEnv({ statusQueue, restartResp, cancelResp, sharedLocal = null }) {
  const calls = [];
  const body = new MockElement('body');
  const head = new MockElement('head');
  const document = {
    body,
    head,
    documentElement: new MockElement('html'),
    _menus: [],
    createElement: (tag) => new MockElement(tag),
    createElementNS: (ns, tag) => new MockElement(tag, ns),
    getElementById(id) {
      const all = [...body.children, ...head.children];
      for (const c of all) {
        if (c.getAttribute('id') === id) return c;
      }
      return null;
    },
    querySelector(sel) { return document.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      if (sel === '.bt-menu.bt-account-menu') return document._menus;
      const out = [];
      for (const menu of document._menus) out.push(...menu.querySelectorAll(sel));
      return out;
    },
  };

  async function fetch(url, opts) {
    calls.push({ url, opts });
    if (url === STATUS_URL) {
      const bodyJson = statusQueue.shift() || { ok: true, status: { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null } };
      return { ok: true, status: bodyJson.status === undefined ? bodyJson : bodyJson, json: async () => bodyJson };
    }
    if (url === RESTART_URL) return { ok: true, status: 200, json: async () => restartResp };
    if (url === CANCEL_URL) return { ok: true, status: 200, json: async () => cancelResp };
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  }

  // 挂起定时器：重启后轮询 / 恢复延迟不进入真实事件循环，避免测试被 poll 轮询拖长；
  // 悬挂 promise 不影响断言，也不阻止测试进程退出。
  const pendingTimers = [];

  const window = {
    document,
    sessionStorage: memoryStorage(),
    localStorage: sharedLocal || memoryStorage(),
    location: { href: '/', reloadCount: 0, reload() { this.reloadCount += 1 } },
    fetch,
    console,
    JSON,
    Date,
    setTimeout: (fn) => { pendingTimers.push(fn); return pendingTimers.length },
    clearTimeout: (id) => { pendingTimers[id - 1] = null },
    setInterval: () => 0,
    clearInterval: () => {},
    setImmediate,
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    MutationObserver: class { observe() {} disconnect() {} },
  };
  window.window = window.self = window.top = window;

  let captured = null;
  window.__ModuleLoader__ = { load: (cfg) => { captured = cfg; } };
  vm.runInNewContext(CLIENT_SRC, window);
  const mod = captured.factory(() => ({ exports: {} }));
  mod.apply({ effect: () => () => {} });

  return { window, mod, calls, document, pendingTimers };
}

function makeMenu(labelText, lang) {
  const menu = new MockElement('div');
  menu.className = 'bt-menu bt-account-menu';
  const btn = new MockElement('button');
  btn.setAttribute('role', 'menuitem');
  const span = new MockElement('span');
  span.className = 'bt-menu-label';
  span.textContent = labelText;
  btn.appendChild(span);
  menu.appendChild(btn);
  return menu;
}

test('statusBlocked：fail-closed 口径——仅后端明确放行才允许', () => {
  const { mod } = buildEnv({ statusQueue: [], restartResp: { ok: true }, cancelResp: { ok: true } });
  const { statusBlocked } = mod.__internals;
  const ok = { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null };
  assert.equal(statusBlocked(ok), null);
  // 禁用：enabled 显式 false，或字段缺失 / 非布尔。
  assert.equal(statusBlocked({ ...ok, enabled: false }), 'disabled');
  assert.equal(statusBlocked({ ...ok, enabled: undefined }), 'disabled');
  assert.equal(statusBlocked({ ...ok, enabled: 'yes' }), 'disabled');
  // 非 kill 模式（systemctl 等托管单元）不由 WebUI 安全重启。
  assert.equal(statusBlocked({ ...ok, mode: 'systemctl' }), 'disabled');
  assert.equal(statusBlocked({ ...ok, mode: undefined }), 'disabled');
  // 窗口守卫：restartsInWindow 缺失 / 非对象 / allowed 非显式 true 一律拦截。
  assert.equal(statusBlocked({ ...ok, restartsInWindow: undefined }), 'guard');
  assert.equal(statusBlocked({ ...ok, restartsInWindow: null }), 'guard');
  assert.equal(statusBlocked({ ...ok, restartsInWindow: { allowed: false } }), 'guard');
  assert.equal(statusBlocked({ ...ok, restartsInWindow: { allowed: 'false' } }), 'guard');
  // 已排期。
  assert.equal(statusBlocked({ ...ok, scheduled: { at: 1 } }), 'scheduled');
  // 不可用：null / 非对象 / 空对象。
  assert.equal(statusBlocked(null), 'unavailable');
  assert.equal(statusBlocked(undefined), 'unavailable');
  assert.equal(statusBlocked({}), 'unavailable');
});

test('账户菜单重启项注入到「登录 DS Bot」锚点之后，幂等不重复', () => {
  const { mod, document } = buildEnv({ statusQueue: [], restartResp: { ok: true }, cancelResp: { ok: true } });
  const menu = makeMenu('登录 DS Bot', 'zh');
  document._menus.push(menu);
  mod.apply({ effect: () => () => {} });

  const items = menu.querySelectorAll('[data-uit-restart]');
  assert.equal(items.length, 1, '只注入一个重启项');
  assert.equal(items[0].querySelector('.bt-menu-label').textContent, '重启 DS Bot');
  // 再次 apply 不产生重复节点。
  mod.apply({ effect: () => () => {} });
  assert.equal(menu.querySelectorAll('[data-uit-restart]').length, 1);
});

test('预检通过：打开确认浮层，不发重启 POST', async () => {
  const { mod, document, calls } = buildEnv({
    statusQueue: [{ ok: true, status: { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null } }],
    restartResp: { ok: true },
    cancelResp: { ok: true },
  });
  document._menus.push(makeMenu('登录 DS Bot', 'zh'));
  mod.apply({ effect: () => () => {} });

  const item = document.querySelector('[data-uit-restart]');
  item.click();
  await new Promise((r) => setImmediate(r));

  const overlay = document.getElementById('dsh-uit-overlay');
  assert.ok(overlay, '预检通过后应出现确认浮层');
  assert.ok(!calls.some((c) => c.url === RESTART_URL), '确认阶段不得 POST restart');
});

test('预检被禁用：拦截确认浮层，不发重启 POST', async () => {
  const { mod, document, calls } = buildEnv({
    statusQueue: [{ ok: true, status: { enabled: false, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null } }],
    restartResp: { ok: true },
    cancelResp: { ok: true },
  });
  document._menus.push(makeMenu('登录 DS Bot', 'zh'));
  mod.apply({ effect: () => () => {} });

  document.querySelector('[data-uit-restart]').click();
  await new Promise((r) => setImmediate(r));

  const overlay = document.getElementById('dsh-uit-overlay');
  assert.ok(overlay, '应出现错误浮层');
  assert.ok(overlay.textContent.includes('禁用'), '错误文案指向后端禁用');
  assert.ok(!calls.some((c) => c.url === RESTART_URL), '禁用状态不得 POST restart');
});

test('复检拦截：预检允许、复检发现已排期 → 不 POST restart', async () => {
  const { mod, document, calls } = buildEnv({
    statusQueue: [
      // 第一次：菜单点击预检，允许
      { ok: true, status: { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null } },
      // 第二次：确认后复检，已有待重启
      { ok: true, status: { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: { at: 1 } } },
    ],
    restartResp: { ok: true },
    cancelResp: { ok: true },
  });
  document._menus.push(makeMenu('登录 DS Bot', 'zh'));
  mod.apply({ effect: () => () => {} });

  document.querySelector('[data-uit-restart]').click();
  await new Promise((r) => setImmediate(r));
  // 确认浮层内点「确认重启」。
  const go = [...document.getElementById('dsh-uit-overlay').querySelectorAll('button')].find((b) => b.textContent === '确认重启');
  assert.ok(go, '确认按钮存在');
  go.click();
  await new Promise((r) => setImmediate(r));

  assert.ok(!calls.some((c) => c.url === RESTART_URL), '复检拦截后不得 POST restart');
  const overlay = document.getElementById('dsh-uit-overlay');
  assert.ok(overlay.textContent.includes('待执行'), '错误文案指向已有待重启');
});

const PENDING_KEY = 'dsh-uit-restart-pending';
const LOCK_KEY = 'dsh-uit-restart-lock';

test('确认后跨标签锁先于 POST 占位，pending 标记在排期成功后写入', async () => {
  const okStatus = { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null };
  const { mod, document, calls, window } = buildEnv({
    statusQueue: [{ ok: true, status: okStatus }, { ok: true, status: okStatus }],
    restartResp: { ok: true, scheduled: true },
    cancelResp: { ok: true },
  });
  document._menus.push(makeMenu('登录 DS Bot', 'zh'));
  mod.apply({ effect: () => () => {} });

  document.querySelector('[data-uit-restart]').click();
  await new Promise((r) => setImmediate(r));
  // 确认浮层阶段：尚未进入 startRestart，未占锁、未写任何标记。
  assert.ok(!calls.some((c) => c.url === RESTART_URL));
  assert.equal(window.sessionStorage.getItem(PENDING_KEY), null);
  assert.equal(window.localStorage.getItem(LOCK_KEY), null);

  const go = [...document.getElementById('dsh-uit-overlay').querySelectorAll('button')].find((b) => b.textContent === '确认重启');
  go.click();
  await new Promise((r) => setImmediate(r));

  assert.ok(calls.some((c) => c.url === RESTART_URL), '排期成功应 POST restart');
  assert.ok(window.sessionStorage.getItem(PENDING_KEY), 'POST 成功后才写 pending 标记');
  assert.ok(window.localStorage.getItem(LOCK_KEY), '确认后/POST 前已占位跨标签锁');
  // 锁记录归属本标签。
  const lock = JSON.parse(window.localStorage.getItem(LOCK_KEY));
  assert.ok(lock.tab && lock.tab.length > 0, '软锁携带本标签归属标识');
});

test('复检拦截：不写 pending 标记与锁', async () => {
  const okStatus = { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null };
  const { mod, document, calls, window } = buildEnv({
    statusQueue: [
      { ok: true, status: okStatus },
      { ok: true, status: { ...okStatus, scheduled: { at: 1 } } },
    ],
    restartResp: { ok: true },
    cancelResp: { ok: true },
  });
  document._menus.push(makeMenu('登录 DS Bot', 'zh'));
  mod.apply({ effect: () => () => {} });

  document.querySelector('[data-uit-restart]').click();
  await new Promise((r) => setImmediate(r));
  const go = [...document.getElementById('dsh-uit-overlay').querySelectorAll('button')].find((b) => b.textContent === '确认重启');
  go.click();
  await new Promise((r) => setImmediate(r));

  assert.ok(!calls.some((c) => c.url === RESTART_URL), '复检拦截后不得 POST restart');
  assert.equal(window.sessionStorage.getItem(PENDING_KEY), null, '拦截不得残留 pending 标记');
  assert.equal(window.localStorage.getItem(LOCK_KEY), null, '拦截不得残留跨标签锁');
});

test('另一标签已持软锁：本次拦截，不发 POST', async () => {
  const okStatus = { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null };
  const { mod, document, calls, window } = buildEnv({
    statusQueue: [{ ok: true, status: okStatus }, { ok: true, status: okStatus }],
    restartResp: { ok: true },
    cancelResp: { ok: true },
  });
  // 模拟另一标签页已写入未过期软锁。
  window.localStorage.setItem(LOCK_KEY, JSON.stringify({ at: Date.now(), tab: 'other' }));
  document._menus.push(makeMenu('登录 DS Bot', 'zh'));
  mod.apply({ effect: () => () => {} });

  document.querySelector('[data-uit-restart]').click();
  await new Promise((r) => setImmediate(r));
  const go = [...document.getElementById('dsh-uit-overlay').querySelectorAll('button')].find((b) => b.textContent === '确认重启');
  go.click();
  await new Promise((r) => setImmediate(r));

  assert.ok(!calls.some((c) => c.url === RESTART_URL), '已持锁时不得重复 POST restart');
});

test('statusBlocked：scheduled 字段缺失 / 非 null 一律拦截（fail-closed）', () => {
  const { mod } = buildEnv({ statusQueue: [], restartResp: { ok: true }, cancelResp: { ok: true } });
  const { statusBlocked } = mod.__internals;
  const ok = { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null };
  assert.equal(statusBlocked(ok), null);
  // 字段缺失：不得误放行。
  assert.equal(statusBlocked({ ...ok, scheduled: undefined }), 'scheduled');
  assert.equal(statusBlocked({ ...ok, scheduled: {} }), 'scheduled');
  assert.equal(statusBlocked({ ...ok, scheduled: 'pending' }), 'scheduled');
  assert.equal(statusBlocked({ ...ok, scheduled: 1 }), 'scheduled');
});

test('isNewProcess：pid 变化才判新进程；缺 pid / 相同 pid 不判', () => {
  const { mod } = buildEnv({ statusQueue: [], restartResp: { ok: true }, cancelResp: { ok: true } });
  const { isNewProcess } = mod.__internals;
  const prev = { pid: 40195, bootAt: '2026-12-21T01:33:33.758Z' };
  assert.equal(isNewProcess(prev, { pid: 40195, bootAt: '2026-12-21T02:00:00.000Z' }), false, 'pid 相同即旧进程');
  assert.equal(isNewProcess(prev, { pid: 40210, bootAt: '2026-12-21T02:00:00.000Z' }), true, 'pid 不同即新进程');
  assert.equal(isNewProcess(prev, { pid: null }), false, '当前缺 pid 不能判定');
  assert.equal(isNewProcess({ pid: null }, { pid: 40210 }), false, '重启前缺 pid 不能判定');
  assert.equal(isNewProcess({ pid: '40195' }, { pid: 40195 }), false, '字符串/数字 pid 归一后相同');
  // 非法 / 脏 pid：fail-closed，不得误判新进程。
  assert.equal(isNewProcess(prev, { pid: 'abc' }), false, '非数字字符串 pid 不能判定');
  assert.equal(isNewProcess(prev, { pid: '12abc' }), false, '数字夹杂脏字符 pid 不能判定');
  assert.equal(isNewProcess(prev, { pid: '' }), false, '空串 pid 不能判定');
  assert.equal(isNewProcess(prev, { pid: NaN }), false, 'NaN pid 不能判定');
  assert.equal(isNewProcess(prev, { pid: 40210.5 }), true, '小数 pid 正常比对');
});

test('双标签共享 localStorage：先占锁者发起重启，后者被拦截，只产生一次 POST', async () => {
  const okStatus = { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null };
  const sharedLocal = memoryStorage();
  const envA = buildEnv({
    statusQueue: [{ ok: true, status: okStatus }, { ok: true, status: okStatus }],
    restartResp: { ok: true }, cancelResp: { ok: true }, sharedLocal,
  });
  const envB = buildEnv({
    statusQueue: [{ ok: true, status: okStatus }],
    restartResp: { ok: true }, cancelResp: { ok: true }, sharedLocal,
  });
  envA.document._menus.push(makeMenu('登录 DS Bot', 'zh'));
  envB.document._menus.push(makeMenu('登录 DS Bot', 'zh'));
  envA.mod.apply({ effect: () => () => {} });
  envB.mod.apply({ effect: () => () => {} });

  // 标签 A：点击预检 → 确认重启（占锁并 POST）。
  envA.document.querySelector('[data-uit-restart]').click();
  await new Promise((r) => setImmediate(r));
  const goA = [...envA.document.getElementById('dsh-uit-overlay').querySelectorAll('button')].find((b) => b.textContent === '确认重启');
  goA.click();
  await new Promise((r) => setImmediate(r));

  // 标签 B：此时 A 已持锁，点击预检后确认应被拦截。
  envB.document.querySelector('[data-uit-restart]').click();
  await new Promise((r) => setImmediate(r));
  const goB = [...envB.document.getElementById('dsh-uit-overlay').querySelectorAll('button')].find((b) => b.textContent === '确认重启');
  goB.click();
  await new Promise((r) => setImmediate(r));

  const postsA = envA.calls.filter((c) => c.url === RESTART_URL).length;
  const postsB = envB.calls.filter((c) => c.url === RESTART_URL).length;
  assert.equal(postsA, 1, '先占锁标签应发起一次重启');
  assert.equal(postsB, 0, '后到标签被软锁拦截，不得重复 POST');
});

test('刷新后复核：进程签名未变（旧进程存活）不提示重启完成；换新进程才提示', async () => {
  const prev = { pid: 40195, bootAt: '2026-12-21T01:33:33.758Z' };
  // 场景一：当前仍是旧 pid —— 不应 toast 完成，pending 标记保留。
  const staleStatus = { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null, lastBoot: { pid: 40195, bootAt: '2026-12-21T01:33:33.758Z' } };
  const env1 = buildEnv({
    statusQueue: [{ ok: true, status: staleStatus }],
    restartResp: { ok: true }, cancelResp: { ok: true },
  });
  env1.window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ at: Date.now(), lang: 'zh', prevBoot: prev }));
  env1.mod.apply({ effect: () => () => {} });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.ok(env1.window.sessionStorage.getItem(PENDING_KEY), '旧进程存活：pending 标记保留，等待下次复核');

  // 场景二：pid 已换新 —— 提示完成并清标记。
  const freshStatus = { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null, lastBoot: { pid: 40210, bootAt: '2026-12-21T02:10:00.000Z' } };
  const env2 = buildEnv({
    statusQueue: [{ ok: true, status: freshStatus }],
    restartResp: { ok: true }, cancelResp: { ok: true },
  });
  env2.window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ at: Date.now(), lang: 'zh', prevBoot: prev }));
  env2.mod.apply({ effect: () => () => {} });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(env2.window.sessionStorage.getItem(PENDING_KEY), null, '新进程到位后清 pending 标记');
});

test('锁归属清理：本标签卸载只释放自己的锁，保留他人持有的软锁', async () => {
  const okStatus = { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null };
  const env = buildEnv({
    statusQueue: [{ ok: true, status: okStatus }],
    restartResp: { ok: true }, cancelResp: { ok: true },
  });
  // 他人标签持有的未过期软锁。
  env.window.localStorage.setItem(LOCK_KEY, JSON.stringify({ at: Date.now(), tab: 'other' }));
  let dispose = null;
  env.mod.apply({ effect: (fn) => { dispose = fn; return () => {}; } });
  await new Promise((r) => setImmediate(r));

  // 模拟本标签插件卸载：触发 effect 清理。
  dispose();

  const lock = JSON.parse(env.window.localStorage.getItem(LOCK_KEY));
  assert.equal(lock.tab, 'other', '他人持有的软锁不得被本标签卸载清除');
});

test('轮询首轮即新进程（未观察宕机）也判恢复，不误超时', async () => {
  const oldBoot = { pid: 40195, bootAt: '2026-12-21T01:33:33.758Z' };
  const freshBoot = { pid: 40210, bootAt: '2026-12-21T02:10:00.000Z' };
  const mk = (boot) => ({ ok: true, status: { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null, lastBoot: boot } });
  const env = buildEnv({
    // 预检、复检为旧进程；两轮轮询均为新进程。
    statusQueue: [mk(oldBoot), mk(oldBoot), mk(freshBoot), mk(freshBoot)],
    restartResp: { ok: true }, cancelResp: { ok: true },
  });
  env.document._menus.push(makeMenu('登录 DS Bot', 'zh'));
  env.mod.apply({ effect: () => () => {} });

  env.document.querySelector('[data-uit-restart]').click();
  await new Promise((r) => setImmediate(r));
  const go = [...env.document.getElementById('dsh-uit-overlay').querySelectorAll('button')].find((b) => b.textContent === '确认重启');
  go.click();
  await new Promise((r) => setImmediate(r));

  // 驱动挂起的轮询 / 恢复定时器，每轮读到新 pid，连续命中即恢复刷新。
  for (const fn of env.pendingTimers) {
    if (typeof fn === 'function') fn();
    await new Promise((r) => setImmediate(r));
  }

  assert.ok(env.window.location.reloadCount > 0, '未观察宕机但已是新进程，应判恢复并刷新');
  const overlay = env.document.getElementById('dsh-uit-overlay');
  assert.ok(!overlay || !/超时/.test(overlay.textContent), '不得误报等待超时');
});

test('刷新复核确认新进程后：仅释放归属本次操作（opId 匹配）的锁', async () => {
  const prev = { pid: 40195, bootAt: '2026-12-21T01:33:33.758Z' };
  const freshStatus = { ok: true, status: { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null, lastBoot: { pid: 40210, bootAt: '2026-12-21T02:10:00.000Z' } } };
  const env = buildEnv({
    statusQueue: [freshStatus],
    restartResp: { ok: true }, cancelResp: { ok: true },
  });
  // 本次重启操作的锁：opId 与 pending 标记一致（刷新后新标签归属 tab 可能不同，仍按 opId 释放）。
  env.window.localStorage.setItem(LOCK_KEY, JSON.stringify({ at: Date.now(), tab: 'pre-reload-tab', opId: 'op-old' }));
  env.window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ at: Date.now(), lang: 'zh', prevBoot: prev, opId: 'op-old' }));
  env.mod.apply({ effect: () => () => {} });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(env.window.sessionStorage.getItem(PENDING_KEY), null, '新进程到位后清 pending');
  assert.equal(env.window.localStorage.getItem(LOCK_KEY), null, '归属本次操作的锁被释放，不等 180s 过期');
});

test('恢复成功不删除另一标签新操作持有的锁（opId 不同）', async () => {
  const prev = { pid: 40195, bootAt: '2026-12-21T01:33:33.758Z' };
  const freshStatus = { ok: true, status: { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null, lastBoot: { pid: 40210, bootAt: '2026-12-21T02:10:00.000Z' } } };
  const env = buildEnv({
    statusQueue: [freshStatus],
    restartResp: { ok: true }, cancelResp: { ok: true },
  });
  // 旧流程等待响应期间，另一标签已拿到新操作的锁（opId 不同）。
  env.window.localStorage.setItem(LOCK_KEY, JSON.stringify({ at: Date.now(), tab: 'other-new', opId: 'op-new' }));
  env.window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ at: Date.now(), lang: 'zh', prevBoot: prev, opId: 'op-old' }));
  env.mod.apply({ effect: () => () => {} });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const lock = JSON.parse(env.window.localStorage.getItem(LOCK_KEY));
  assert.equal(lock.opId, 'op-new', '旧流程不得删除另一标签新操作持有的锁');
});

test('旧 pending 缺 opId：确认新进程也不删除他人新操作持有的锁', async () => {
  const prev = { pid: 40195, bootAt: '2026-12-21T01:33:33.758Z' };
  const freshStatus = { ok: true, status: { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null, lastBoot: { pid: 40210, bootAt: '2026-12-21T02:10:00.000Z' } } };
  const env = buildEnv({
    statusQueue: [freshStatus],
    restartResp: { ok: true }, cancelResp: { ok: true },
  });
  // 历史 pending 标记无 opId（旧版本写入）；另一标签已拿到新操作的锁（opId 不同）。
  env.window.localStorage.setItem(LOCK_KEY, JSON.stringify({ at: Date.now(), tab: 'other-new', opId: 'op-new' }));
  env.window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ at: Date.now(), lang: 'zh', prevBoot: prev }));
  env.mod.apply({ effect: () => () => {} });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(env.window.sessionStorage.getItem(PENDING_KEY), null, '新进程到位后清 pending');
  const lock = JSON.parse(env.window.localStorage.getItem(LOCK_KEY));
  assert.equal(lock.opId, 'op-new', '缺 opId 的旧 pending 不得误删他人新操作锁，靠过期机制清理');
});

test('取消重启：POST 携带服务端在途操作 opId，归属当前重启操作', async () => {
  const okStatus = { enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null };
  const env = buildEnv({
    statusQueue: [{ ok: true, status: okStatus }, { ok: true, status: okStatus }],
    restartResp: { ok: true, scheduled: true, opId: 'srv-op-123' },
    cancelResp: { ok: true, cancelled: true },
  });
  env.document._menus.push(makeMenu('登录 DS Bot', 'zh'));
  env.mod.apply({ effect: () => () => {} });

  env.document.querySelector('[data-uit-restart]').click();
  await new Promise((r) => setImmediate(r));
  const go = [...env.document.getElementById('dsh-uit-overlay').querySelectorAll('button')].find((b) => b.textContent === '确认重启');
  go.click();
  await new Promise((r) => setImmediate(r));

  // 服务端 opId 写入 pending 标记，供刷新后取消归属。
  const pending = JSON.parse(env.window.sessionStorage.getItem(PENDING_KEY));
  assert.equal(pending.serverOpId, 'srv-op-123', 'pending 标记持久化服务端 opId');

  const cancel = [...env.document.getElementById('dsh-uit-overlay').querySelectorAll('button')].find((b) => b.textContent === '取消重启');
  assert.ok(cancel, 'pending 浮层出现取消按钮');
  cancel.click();
  await new Promise((r) => setImmediate(r));

  const cancelCall = env.calls.find((c) => c.url === CANCEL_URL);
  assert.ok(cancelCall, '应 POST cancel');
  const body = JSON.parse(cancelCall.opts.body || '{}');
  assert.equal(body.opId, 'srv-op-123', '取消请求必须携带服务端在途 opId');
});
