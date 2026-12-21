/**
 * dsh-ui-tweaks 功能 3 —— 窄视口 rail 侧栏瘦身回归测试。
 *
 * 覆盖：
 *  1. 窄视口规则包在 767px media 内，且选择器全部限定 .bt-rail 前缀（桌面 open 态 .bt-side 不命中）；
 *  2. 桌面 open 态容器（.bt-side-top / .bt-leftcol-foot）不被窄视口规则做尺寸覆盖；
 *  3. 不隐藏/不移除原生产节点（media 块无 display:none；源码无 removeChild）；
 *  4. 样式标签幂等注入：重复 apply 不重复插 <style>。
 *
 * 纪律：纯静态源码断言 + 轻量 vm 假 DOM；不打真实 ~/.dsh，不调用任何重启接口。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLIENT_SRC = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'client.js'), 'utf8');

/** 按行截取 767px media 段：从 media 元素行到闭合 '}' 元素行（规则均为 JS 字符串数组项）。 */
function narrowMediaBlock(src) {
  const lines = src.split('\n');
  const mi = lines.findIndex((l) => l.includes('@media (max-width:767px)'));
  if (mi < 0) return '';
  const out = [];
  for (let i = mi; i < lines.length; i++) {
    out.push(lines[i]);
    if (/^\s*'}'/.test(lines[i])) break;
  }
  return out.join('\n');
}

test('窄视口规则存在且包在 767px media 内', () => {
  assert.match(CLIENT_SRC, /@media \(max-width:767px\)/, '必须有 767px 窄视口 media 断点');
  const block = narrowMediaBlock(CLIENT_SRC);
  assert.ok(block.length > 0, 'media 块不应为空');
});

test('窄视口选择器全部限定 .bt-rail 前缀，桌面 open 态不命中', () => {
  const block = narrowMediaBlock(CLIENT_SRC);
  // 每条规则取大括号前的选择器组；先剥掉 :is()/:where() 内部（其逗号是内层子选择器，不重复 .bt-rail）。
  const rules = block.split('}').map((r) => r.split('{')[0]).filter((s) => /\./.test(s));
  const selectors = rules.flatMap((group) =>
    group.replace(/:(?:is|where|not)\([^)]*\)/g, '').split(',').map((s) => s.trim()).filter((s) => /\./.test(s)),
  );
  assert.ok(selectors.length >= 4, '应覆盖顶条/底栏/列表等多条规则');
  for (const sel of selectors) {
    assert.ok(sel.includes('.bt-rail'), `选择器 ${sel} 必须带 .bt-rail 前缀`);
  }
});

test('桌面 open 态容器不被窄视口规则覆盖尺寸', () => {
  const block = narrowMediaBlock(CLIENT_SRC);
  assert.doesNotMatch(block, /\.bt-side-top/, '不得覆盖桌面 open 态顶条 .bt-side-top');
  // 注意：.bt-leftcol-foot-rail 是 rail 态底栏（应保留）；这里只排除 open 态无 -rail 后缀的 .bt-leftcol-foot。
  assert.doesNotMatch(block, /\.bt-leftcol-foot(?![-\w])/, '不得覆盖桌面 open 态底栏 .bt-leftcol-foot');
});

test('不隐藏 rail 按钮、不移除原生产节点', () => {
  const block = narrowMediaBlock(CLIENT_SRC);
  // display:none 只允许用于隐藏 rail 列表滚动条，不得针对按钮/账户入口。
  const hiddenRules = block.split(/}/).filter((r) => /display\s*:\s*none/.test(r));
  for (const rule of hiddenRules) {
    assert.ok(/scrollbar/.test(rule), `仅滚动条可 display:none，规则：${rule.trim()}`);
  }
  assert.ok(!CLIENT_SRC.includes('removeChild'), '源码不得移除既有节点');
});

test('样式标签幂等注入：重复 apply 不重复插 <style>', () => {
  const storage = new Map();
  const makeEl = (tag) => {
    const el = {
      tag, children: [], attrs: {}, className: '',
      setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      appendChild(c) { this.children.push(c); return c; },
      querySelectorAll() { return []; },
      querySelector() { return null; },
    };
    return el;
  };
  const head = makeEl('head');
  const body = makeEl('body');
  const document = {
    head, body,
    documentElement: makeEl('html'),
    createElement: (tag) => makeEl(tag),
    createElementNS: (ns, tag) => makeEl(tag),
    getElementById(id) {
      return [...head.children, ...body.children].find((c) => c.getAttribute('id') === id) || null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const window = {
    document,
    sessionStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    location: { href: '/' },
    console, JSON, Date,
    setTimeout: (fn) => setTimeout(fn, 0), clearTimeout: (id) => clearTimeout(id),
    setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    MutationObserver: class { observe() {} disconnect() {} },
  };
  window.window = window.self = window;
  let captured = null;
  window.__ModuleLoader__ = { load: (cfg) => { captured = cfg; } };
  vm.runInNewContext(CLIENT_SRC, window);
  const mod = captured.factory(() => ({ exports: {} }));

  mod.apply({ effect: () => () => {} });
  mod.apply({ effect: () => () => {} });

  const styles = head.children.filter((c) => c.getAttribute('id') === 'dsh-uit-style');
  assert.equal(styles.length, 1, '样式标签只注入一个（幂等）');
  assert.match(styles[0].textContent || '', /@media \(max-width:767px\)/, '样式内容含窄视口规则');
});

test('账户按钮内层 .bt-you 与头像同步收小，避免内层 56px 撑破重叠', () => {
  const block = narrowMediaBlock(CLIENT_SRC);
  assert.match(block, /\.bt-you\{width:40px;height:40px/, '内层 .bt-you 必须与外层按钮同步收小到 40px');
  assert.match(block, /\.bt-agent-ava\{width:32px/, 'rail 会话头像在窄视口协调收小');
});
