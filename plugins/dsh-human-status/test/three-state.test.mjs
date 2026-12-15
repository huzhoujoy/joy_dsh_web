/**
 * dsh-human-status 三态（normal / yolo / crazy）测试（node --test test/）。
 *
 * 契约（2026-12-14 签批，t_50332908 阶段一）：
 *  - VALID_MODES 三态；isDelegatedMode(mode) = yolo || crazy；
 *  - crazy 完整继承 yolo 的全部托管授权与熔断，唯一差异是状态称谓
 *    CRAZY_LABEL =『疯狂（继承 YOLO 托管，自动补位）』（强断言：把 crazy
 *    称谓替换回 YOLO 后，与 yolo 文案除头牌后缀外逐字节一致）；
 *  - 旧文件缺 updatedAt 兼容为 null；非法 mode 400 且提示含 crazy；
 *  - client.js 三态循环 正常→YOLO→疯狂→正常，服务端确认后才更新显示，
 *    失败保留上次确认态。
 *
 * 数据隔离：全部落在 os.tmpdir() mkdtemp，绝不写生产状态文件。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLIENT_SRC = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'client.js'), 'utf8');

// schemastery 缺失时 index.mjs 自带守卫降级（Schema=null），此处无需 hook。
const PLUGIN = await import(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href);
const {
  VALID_MODES, isDelegatedMode, CRAZY_LABEL, StatusStore, TeamResolver,
  buildYoloInjection, makeSectionText, makeHandler,
} = PLUGIN;

// ---------- 工具 ----------
function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mockRes() {
  const res = { statusCode: null, headers: null, body: '' };
  res.writeHead = (code, headers) => { res.statusCode = code; res.headers = headers; };
  res.end = (chunk) => { res.body = chunk == null ? '' : String(chunk); };
  return res;
}

function mockReq(method, url, body) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  if (body !== undefined) req.body = body;
  return req;
}

/** 三场景团队状态：admin=Zeta（群内会话/单聊）、member=Eta（群内会话）。 */
function makeTeamStateFile(dir) {
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, JSON.stringify({
    bots: {
      'bot-zeta': { id: 'bot-zeta', name: 'Zeta', sessionId: 'sess-zeta-chat', segments: [{ sessionId: 'sess-zeta-old' }] },
      'bot-eta': { id: 'bot-eta', name: 'Eta', sessionId: 'sess-eta-chat', segments: [] },
    },
    rooms: {
      'room-1': {
        id: 'room-1',
        name: '三态测试群',
        admin: 'bot-zeta',
        sessions: { 'bot-zeta': 'sess-zeta-in-room1', 'bot-eta': 'sess-eta-in-room1' },
        segments: {},
      },
    },
  }));
  return file;
}

const SCENARIOS = {
  admin: 'sess-zeta-in-room1',
  member: 'sess-eta-in-room1',
  dm: 'sess-zeta-chat',
};

// =====================================================================
// 一、host 侧：枚举 / 谓词 / 存储 / HTTP
// =====================================================================

test('VALID_MODES 为三态且顺序稳定', () => {
  assert.deepEqual(VALID_MODES, ['normal', 'yolo', 'crazy']);
});

test('isDelegatedMode：yolo/crazy 为托管，normal 及其他一律 false', () => {
  assert.equal(isDelegatedMode('yolo'), true);
  assert.equal(isDelegatedMode('crazy'), true);
  assert.equal(isDelegatedMode('normal'), false);
  assert.equal(isDelegatedMode(undefined), false);
  assert.equal(isDelegatedMode(null), false);
  assert.equal(isDelegatedMode('Crazy'), false); // 大小写敏感，与 store 口径一致
  assert.equal(isDelegatedMode(''), false);
});

test('StatusStore：crazy 三态读写、跨重启不丢、非法值拦截', () => {
  const dir = tmpDir('hs-three-state-');
  const file = path.join(dir, 'human-status.json');
  const store = new StatusStore(file);
  assert.equal(store.read().mode, 'normal'); // 缺省 fail-safe
  for (const mode of ['yolo', 'crazy', 'normal']) {
    const rec = store.set(mode);
    assert.equal(rec.mode, mode);
    assert.ok(typeof rec.updatedAt === 'string' && rec.updatedAt.length > 0);
    // 跨「重启」：新实例读到同一状态
    assert.equal(new StatusStore(file).read().mode, mode);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(onDisk.mode, mode);
  }
  assert.throws(() => store.set('crazy2'));
  assert.throws(() => store.set('NORMAL'));
});

test('StatusStore：旧文件缺 updatedAt 兼容为 null，坏值 fail-safe 回 normal', () => {
  const dir = tmpDir('hs-three-state-');
  const file = path.join(dir, 'human-status.json');
  fs.writeFileSync(file, JSON.stringify({ mode: 'yolo' })); // 旧形态：无 updatedAt
  const a = new StatusStore(file).read();
  assert.equal(a.mode, 'yolo');
  assert.equal(a.updatedAt, null);
  fs.writeFileSync(file, JSON.stringify({ mode: 'crazy' }));
  const b = new StatusStore(file).read();
  assert.equal(b.mode, 'crazy');
  assert.equal(b.updatedAt, null);
  fs.writeFileSync(file, '{ broken json');
  assert.equal(new StatusStore(file).read().mode, 'normal');
  fs.writeFileSync(file, JSON.stringify({ mode: 'crazy2' }));
  assert.equal(new StatusStore(file).read().mode, 'normal');
});

test('HTTP：POST crazy 200 落盘；非法值 400 且提示含 crazy；状态不被污染', async () => {
  const dir = tmpDir('hs-three-state-');
  const store = new StatusStore(path.join(dir, 'human-status.json'));
  const h = makeHandler(store, '/plugins/dsh-human-status');
  const base = '/plugins/dsh-human-status/api/status';

  const res1 = mockRes();
  assert.equal(await h(mockReq('POST', base, { mode: 'crazy' }), res1), true);
  assert.equal(res1.statusCode, 200);
  assert.equal(JSON.parse(res1.body).mode, 'crazy');
  assert.equal(store.read().mode, 'crazy');

  const res2 = mockRes();
  assert.equal(await h(mockReq('GET', base), res2), true);
  assert.equal(JSON.parse(res2.body).mode, 'crazy');

  for (const bad of ['CRAZY', 'crazy ', 'crazy2', {}, 1, null]) {
    const res = mockRes();
    assert.equal(await h(mockReq('POST', base, { mode: bad }), res), true);
    assert.equal(res.statusCode, 400, 'mode=' + JSON.stringify(bad) + ' 应 400');
    assert.ok(JSON.parse(res.body).error.includes('crazy'), '400 提示须含 crazy');
  }
  assert.equal(store.read().mode, 'crazy', '非法请求不得污染已落盘状态');
});

// =====================================================================
// 二、host 侧：三态 × 三场景注入矩阵（crazy 完整继承 yolo）
// =====================================================================

function injectionFor(mode, sessionId) {
  const dir = tmpDir('hs-three-state-');
  const store = new StatusStore(path.join(dir, 'human-status.json'));
  if (mode !== 'normal') store.set(mode);
  const resolver = new TeamResolver(makeTeamStateFile(dir));
  const text = makeSectionText(store, resolver);
  return text({ session: { id: sessionId } });
}

test('注入矩阵：normal 三场景全不注入', () => {
  for (const sid of Object.values(SCENARIOS)) {
    assert.equal(injectionFor('normal', sid), '');
  }
});

test('注入矩阵：yolo/crazy 三场景均注入且含场景关键词与硬熔断', () => {
  const expect = {
    admin: ['最高决策者', '[GOAL_ACHIEVED]', '@群内具体成员', '硬熔断'],
    member: ['@Zeta', '严禁 @User 请示', '汇报并请求裁决', '硬熔断'],
    dm: ['1v1 单聊', '自主拆解', '中途不得停下来请示用户', '硬熔断'],
  };
  for (const mode of ['yolo', 'crazy']) {
    for (const [scenario, sid] of Object.entries(SCENARIOS)) {
      const out = injectionFor(mode, sid);
      assert.ok(out.length > 0, mode + '/' + scenario + ' 应注入');
      for (const kw of expect[scenario]) {
        assert.ok(out.includes(kw), mode + '/' + scenario + ' 缺关键词: ' + kw);
      }
    }
  }
});

test('强继承断言：crazy 称谓替换回 YOLO 后与 yolo 文案一致（仅称谓差异）', () => {
  for (const [scenario, sid] of Object.entries(SCENARIOS)) {
    const yolo = injectionFor('yolo', sid);
    const crazy = injectionFor('crazy', sid);
    assert.ok(crazy.includes(CRAZY_LABEL), scenario + ' crazy 须含称谓 ' + CRAZY_LABEL);
    assert.ok(!yolo.includes('疯狂'), scenario + ' yolo 不得含「疯狂」');
    // 把 crazy 称谓替换回 YOLO、把 yolo 头牌后缀归一后，两者必须逐字节一致：
    // 证明 crazy = yolo 全量授权 + 熔断，唯一差异是状态称谓。
    assert.equal(
      crazy.split(CRAZY_LABEL).join('YOLO'),
      yolo.split('YOLO（离线托管模式）').join('YOLO'),
      scenario + ' crazy 与 yolo 除称谓外必须完全一致',
    );
  }
});

test('buildYoloInjection 向后兼容：缺省 mode 等价于 yolo', () => {
  const info = { scenario: 'dm', botName: 'Zeta', adminName: null, roomName: null, roomId: null };
  assert.equal(buildYoloInjection(info), buildYoloInjection(info, 'yolo'));
  assert.notEqual(buildYoloInjection(info, 'crazy'), buildYoloInjection(info, 'yolo'));
});

test('热生效：set crazy 后下一轮立即注入，切回 normal 立即停注', () => {
  const dir = tmpDir('hs-three-state-');
  const store = new StatusStore(path.join(dir, 'human-status.json'));
  const resolver = new TeamResolver(makeTeamStateFile(dir));
  const text = makeSectionText(store, resolver);
  const ctx = { session: { id: SCENARIOS.admin } };
  assert.equal(text(ctx), '');
  store.set('yolo');
  assert.ok(text(ctx).includes('YOLO'));
  store.set('crazy');
  assert.ok(text(ctx).includes(CRAZY_LABEL));
  store.set('normal');
  assert.equal(text(ctx), '');
});

// =====================================================================
// 三、client.js：三态循环 / 服务端确认后更新 / 失败保留确认态（DOM 模拟）
// =====================================================================

function makeClientEnv() {
  const registry = new Map();
  const fetchCalls = [];
  const pending = [];

  function mkEl(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      attrs: new Map(),
      listeners: {},
      classes: new Set(),
      textContent: '',
      disabled: false,
      isConnected: true,
      parentElement: null,
      nextSibling: null,
      children: [],
      _closestMap: null,
    };
    el.setAttribute = (name, value) => {
      el.attrs.set(name, String(value));
      if (name === 'data-dsh-hs-entry' && String(value) === '1') {
        registry.set('[data-dsh-hs-entry="1"]', el);
      }
    };
    el.getAttribute = (name) => (el.attrs.has(name) ? el.attrs.get(name) : null);
    el.addEventListener = (type, fn) => { (el.listeners[type] = el.listeners[type] || []).push(fn); };
    el.fire = (type) => { (el.listeners[type] || []).slice().forEach((fn) => fn({})); };
    el.classList = {
      add: (c) => el.classes.add(c),
      remove: (c) => el.classes.delete(c),
      contains: (c) => el.classes.has(c),
    };
    el.closest = (sel) => (el._closestMap && el._closestMap[sel]) || null;
    el.appendChild = (node) => { node.parentElement = el; el.children.push(node); return node; };
    el.insertBefore = (node) => { node.parentElement = el; el.children.push(node); return node; };
    return el;
  }

  // 锚点槽位：.bt-you-wrap → closest('button') 宿主 → parentElement 容器
  const you = mkEl('span');
  registry.set('.bt-you-wrap', you);
  const hostBtn = mkEl('button');
  you._closestMap = { button: hostBtn };
  const slotParent = mkEl('div');
  hostBtn.parentElement = slotParent;
  you.parentElement = slotParent;

  const documentStub = {
    head: mkEl('head'),
    // body 置 null：client.js 顶层会因此把自动 init 推迟到 DOMContentLoaded
    // （stub 为 noop），由测试显式调用 exports.init() 恰好执行一次，
    // 避免双 init 产生重复 GET / 重复副作用。
    body: null,
    createElement: (tag) => mkEl(tag),
    getElementById: (id) => registry.get('id:' + id) || null,
    querySelector: (sel) => registry.get(sel) || null,
    addEventListener: () => {},
  };

  const fetchImpl = (url, opts) => {
    fetchCalls.push({
      url,
      method: (opts && opts.method) || 'GET',
      body: opts && opts.body ? JSON.parse(opts.body) : null,
    });
    return new Promise((resolve, reject) => { pending.push({ resolve, reject }); });
  };

  class MutationObserverStub { observe() {} disconnect() {} }
  const timers = [];
  const intervals = [];
  const setTimeoutStub = (fn) => { timers.push(fn); return timers.length; };
  const clearTimeoutStub = () => {};
  const setIntervalStub = (fn) => { intervals.push(fn); return intervals.length; };

  const windowStub = {};
  let factory = null;
  windowStub.__ModuleLoader__ = { load: (def) => { factory = def.factory; } };

  const sandbox = {
    window: windowStub,
    document: documentStub,
    fetch: fetchImpl,
    MutationObserver: MutationObserverStub,
    setTimeout: setTimeoutStub,
    clearTimeout: clearTimeoutStub,
    setInterval: setIntervalStub,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(CLIENT_SRC, sandbox, { filename: 'client.js' });
  assert.equal(typeof factory, 'function', 'client.js 必须注册 factory');
  const exports = factory(function () {});
  exports.init();

  const pill = () => registry.get('[data-dsh-hs-entry="1"]');
  const flush = async () => {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };
  async function resolveNext(mode, { reject = false } = {}) {
    assert.ok(pending.length > 0, 'expected a pending fetch');
    const p = pending.shift();
    if (reject) {
      p.reject(new Error('network down'));
    } else {
      p.resolve({ ok: true, status: 200, json: () => Promise.resolve({ mode }) });
    }
    await flush();
  }

  return { registry, fetchCalls, pending, pill, flush, resolveNext, timers };
}

test('client.js：三态循环 正常→YOLO→疯狂→正常，且服务端确认前不更新显示', async () => {
  const env = makeClientEnv();
  await env.resolveNext('normal'); // init 的 GET 刷新
  assert.equal(env.pill().attrs.get('data-mode'), 'normal');
  assert.equal(env.pill().textContent, '正常');

  // 点击 1 → 请求 yolo；服务端确认前显示保持不变
  env.pill().fire('click');
  assert.equal(env.pending.length, 1);
  assert.deepEqual(env.fetchCalls.at(-1).body, { mode: 'yolo' });
  assert.equal(env.pill().attrs.get('data-mode'), 'normal', '服务端确认前不得更新显示');
  await env.resolveNext('yolo');
  assert.equal(env.pill().attrs.get('data-mode'), 'yolo');
  assert.equal(env.pill().textContent, 'YOLO');
  assert.ok(env.pill().attrs.get('title').includes('点击切换为「疯狂」'));

  // 点击 2 → crazy
  env.pill().fire('click');
  assert.deepEqual(env.fetchCalls.at(-1).body, { mode: 'crazy' });
  await env.resolveNext('crazy');
  assert.equal(env.pill().attrs.get('data-mode'), 'crazy');
  assert.equal(env.pill().textContent, '疯狂');
  assert.ok(env.pill().attrs.get('title').includes('疯狂：继承 YOLO 托管，看板任务自动补位'));
  assert.ok(env.pill().attrs.get('aria-label').includes('疯狂'));

  // 点击 3 → 回到 normal（循环闭合）
  env.pill().fire('click');
  assert.deepEqual(env.fetchCalls.at(-1).body, { mode: 'normal' });
  await env.resolveNext('normal');
  assert.equal(env.pill().attrs.get('data-mode'), 'normal');
  assert.equal(env.pill().textContent, '正常');
});

test('client.js：请求失败保留上次确认态并红圈提示，busy 释放', async () => {
  const env = makeClientEnv();
  await env.resolveNext('yolo');
  assert.equal(env.pill().attrs.get('data-mode'), 'yolo');
  env.pill().fire('click'); // → crazy，但网络失败
  await env.resolveNext(null, { reject: true });
  assert.equal(env.pill().attrs.get('data-mode'), 'yolo', '失败必须保留上次确认态');
  assert.equal(env.pill().textContent, 'YOLO');
  assert.ok(env.pill().classes.has('dsh-hs-err'), '失败须红圈提示');
  assert.equal(env.pill().disabled, false, '失败后 busy 必须释放');
});

test('client.js：服务端回包为权威（他处切换竞态以回包为准）', async () => {
  const env = makeClientEnv();
  await env.resolveNext('normal');
  env.pill().fire('click'); // 请求 yolo
  await env.resolveNext('crazy'); // 服务端权威回包 crazy
  assert.equal(env.pill().attrs.get('data-mode'), 'crazy');
  assert.equal(env.pill().textContent, '疯狂');
});

test('client.js：请求进行中 busy 防连点（不产生第二个请求）', async () => {
  const env = makeClientEnv();
  await env.resolveNext('normal');
  env.pill().fire('click');
  env.pill().fire('click'); // busy → 被拦截
  assert.equal(env.pending.length, 1, 'busy 期间不得发出第二个请求');
  await env.resolveNext('yolo');
  assert.equal(env.pill().attrs.get('data-mode'), 'yolo');
});

test('client.js：init 时同步服务端 crazy 状态', async () => {
  const env = makeClientEnv();
  await env.resolveNext('crazy');
  assert.equal(env.pill().attrs.get('data-mode'), 'crazy');
  assert.equal(env.pill().textContent, '疯狂');
});

test('client.js：POST 200 但回包无效（缺合法 mode / 坏 JSON）走失败分支，保留上次确认态', async () => {
  const env = makeClientEnv();
  await env.resolveNext('normal'); // init GET 确认 normal
  env.pill().fire('click'); // 请求 yolo
  // 200 + 回包 JSON 合法但缺合法 mode：禁止把请求值当确认渲染
  env.pending.shift().resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
  await env.flush();
  assert.equal(env.pill().attrs.get('data-mode'), 'normal', '无效回包不得渲染请求值');
  assert.equal(env.pill().textContent, '正常');
  assert.ok(env.pill().classes.has('dsh-hs-err'), '无效回包须走失败分支红圈');
  assert.equal(env.pill().disabled, false, '失败后 busy 必须释放');
  // 再次点击 → 200 + JSON 解析失败：同样走失败分支
  env.pill().fire('click');
  env.pending.shift().resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('bad json')) });
  await env.flush();
  assert.equal(env.pill().attrs.get('data-mode'), 'normal', '坏 JSON 同样保留上次确认态');
  assert.ok(env.pill().classes.has('dsh-hs-err'));
  assert.equal(env.pill().disabled, false);
});

test('client.js：POST 确认后才晚到的旧 GET 不得覆盖新态（writeSeq 守卫）', async () => {
  const env = makeClientEnv();
  // init GET 在途（pending[0]），故意先不 resolve
  env.pill().fire('click'); // POST yolo（pending[1]）
  assert.equal(env.pending.length, 2);
  const staleGet = env.pending[0];
  const post = env.pending[1];
  post.resolve({ ok: true, status: 200, json: () => Promise.resolve({ mode: 'crazy' }) });
  await env.flush();
  assert.equal(env.pill().attrs.get('data-mode'), 'crazy', 'POST 确认后显示疯狂');
  // 旧 GET 携带旧值 normal 晚到：writeSeq 已变，必须丢弃
  staleGet.resolve({ ok: true, status: 200, json: () => Promise.resolve({ mode: 'normal' }) });
  await env.flush();
  assert.equal(env.pill().attrs.get('data-mode'), 'crazy', '晚到旧 GET 不得覆盖已确认新态');
  assert.equal(env.pill().textContent, '疯狂');
});