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

function buildEnv({ statusQueue, restartResp, cancelResp }) {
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

  const window = {
    document,
    sessionStorage: memoryStorage(),
    location: { href: '/' },
    fetch,
    console,
    JSON,
    Date,
    setTimeout: (fn, ms) => setTimeout(fn, ms || 0),
    clearTimeout: (id) => clearTimeout(id),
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

  return { window, mod, calls, document };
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

test('statusBlocked：允许 / 禁用 / 窗口上限 / 已排期 / 不可用 各分支', () => {
  const { mod } = buildEnv({ statusQueue: [], restartResp: { ok: true }, cancelResp: { ok: true } });
  const { statusBlocked } = mod.__internals;
  assert.equal(statusBlocked({ enabled: true, mode: 'kill', restartsInWindow: { allowed: true }, scheduled: null }), null);
  assert.equal(statusBlocked({ enabled: false, restartsInWindow: { allowed: true }, scheduled: null }), 'disabled');
  assert.equal(statusBlocked({ enabled: true, restartsInWindow: { allowed: false }, scheduled: null }), 'guard');
  assert.equal(statusBlocked({ enabled: true, restartsInWindow: { allowed: true }, scheduled: { at: 1 } }), 'scheduled');
  assert.equal(statusBlocked(null), 'unavailable');
  // enabled 缺省按后端默认 true 口径，不误判为禁用。
  assert.equal(statusBlocked({ restartsInWindow: { allowed: true }, scheduled: null }), null);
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
