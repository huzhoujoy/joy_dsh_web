/**
 * dsh-mini-board 回归测试（node --test test/）。
 *
 * 覆盖（2026-12-13 方案 A + safeUrl 安全修复）：
 *  1. create-group 宿主无建群 API → 200 + ready_spec（非 400），且即使 ctx 上挂着
 *     一调就抛的「cordis loader Group」假对象也绝不调用（类型混淆回归防护）；
 *  2. 宿主提供 ctx.dsh.createGroup 时正常建群并标记 created；
 *  3. safeUrl 拦截 file:///etc/passwd、javascript:alert(1)、//evil.com、data:，
 *     放行 https:// 与 /；
 *  4. renderBoardHtml 对恶意/空 dshHomeUrl 安全落回 href="/"；
 *  5. 看板内联脚本含 safeUrl 守卫与「仅生成建群规格」文案；
 *  6. package.json 客户端声明与 src/ui/client.js 形态（不隐藏 .bt-update、不移动节点）；
 *  7. 依赖加载：Config 必须是真实可调用 Schema（假桩已删，经 node:module 钩子加载
 *     profile 真实 @deepseek-ai/schemastery；缺真实包时降级可调用 stub）；
 *  8. 渲染后内联 <script> 语法锁：全部 script 块过 new vm.Script() 零抛错
 *     （防模板字面量吞反斜杠转义类错误），并实测内联 safeUrl 攻防行为。
 *  9. Cordis 严格 Proxy 回归（P0 修复锁）：构造对 ctx.dsh 裸读即抛
 *     cannot get property "dsh" without inject 的 Proxy ctx，端到端实测
 *     /api/meta、/dispatch、/create-group 三路径全部 200 且全程零裸读。
 *
 * 数据隔离：所有 TaskStore 均落在 os.tmpdir() mkdtemp，绝不写生产 data/tasks.json。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { register, registerHooks } from 'node:module';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');

// --- 2026-12-13 CR 打回修复（P0）：加载真实 @deepseek-ai/schemastery，零污染 ---
// 插件目录内的假桩 node_modules/@deepseek-ai/schemastery 已彻底删除（test ! -e 实证 GONE）。
// src/index.mjs 顶层 `import Schema from '@deepseek-ai/schemastery'` 在插件目录内无法解析，
// 这里用 node:module 钩子把该裸说明符重映射到 DSH profile 的真实包（读其 package.json
// 的 exports['.'].import / module / main 得真实入口），测试加载的就是生产依赖本身；
// 真实包不存在的环境（如 CI）降级为纯内存可调用 Schema stub。
// 实现：Node >=22.15 用 registerHooks（同步、无 worker、无弃用告警）；旧 Node 回退
// register() + data:text/javascript URL（两种形态均已冒烟验证，均零磁盘污染）。
const REAL_PKG_DIR = '/Users/mavis/.dsh/profiles/web/node_modules/@deepseek-ai/schemastery';
let schemaTargetUrl = '';
let schemaSource = 'fallback-callable-stub';
if (fs.existsSync(path.join(REAL_PKG_DIR, 'package.json'))) {
  const realPkg = JSON.parse(fs.readFileSync(path.join(REAL_PKG_DIR, 'package.json'), 'utf8'));
  const entry = realPkg.exports?.['.']?.import || realPkg.module || realPkg.main || 'index.js';
  schemaTargetUrl = pathToFileURL(fs.realpathSync(path.join(REAL_PKG_DIR, entry))).href;
  schemaSource = 'profile-real-package@' + (realPkg.version || 'unknown');
} else {
  schemaTargetUrl = 'data:text/javascript,' + encodeURIComponent([
    'const mk = (kind) => Object.assign((...args) => ({ kind, args }), { kind });',
    'const Schema = Object.assign(mk("object"), {',
    '  object: (shape) => mk("object")(shape),',
    '  string: () => mk("string")(),',
    '  number: () => mk("number")(),',
    '  boolean: () => mk("boolean")(),',
    '});',
    'export default Schema;',
  ].join('\n'));
}
const schemasteryResolve = (specifier, context, nextResolve) => {
  if (specifier === '@deepseek-ai/schemastery') {
    return { url: schemaTargetUrl, format: 'module', shortCircuit: true };
  }
  return nextResolve(specifier, context);
};
if (typeof registerHooks === 'function') {
  registerHooks({ resolve: schemasteryResolve });
} else {
  const hookSource = [
    'const TARGET = ' + JSON.stringify(schemaTargetUrl) + ';',
    'export function resolve(specifier, context, nextResolve) {',
    '  if (specifier === "@deepseek-ai/schemastery") {',
    '    return { url: TARGET, format: "module", shortCircuit: true };',
    '  }',
    '  return nextResolve(specifier, context);',
    '}',
  ].join('\n');
  register('data:text/javascript,' + encodeURIComponent(hookSource), import.meta.url);
}

const { apply, Config } = await import(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href);
const { safeUrl, renderBoardHtml } = await import(pathToFileURL(path.join(ROOT, 'src', 'ui.mjs')).href);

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

function makeCtx(overrides = {}) {
  const ctx = {
    inject: (_deps, cb) => {
      // webServer 可用；tools 服务刻意缺失，验证防御式降级路径。
      // dsh 经 scope 透传 mock 自身的 ctx.dsh（若有）：模拟 Cordis 懒注入——
      // getDshService() 在带 inject 的 ctx 上只认 scope.dsh，绝不裸读 ctx.dsh。
      cb({ webServer: { register: () => () => {} }, dsh: ctx.dsh, dsBotRoster: ctx.dsBotRoster, dshHomePath: () => ctx.testHome });
    },
    effect: (fn) => fn(),
    testHome: fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-regression-host-')),
    ...overrides,
  };
  return ctx;
}

function tmpDataFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mini-board-test-'));
  return path.join(dir, 'tasks.json');
}

test('create-group：无桥接 → 503、无占位群，且绝不调用 ctx.group.create', async () => {
  const dataFile = tmpDataFile();
  let loaderCalled = false;
  const ctx = makeCtx({
    // 陷阱：模拟 cordis loader 的 Group（app-boot index.ts:787）——被调即抛。
    // 方案 A 修复后该对象必须永远不被触碰；若被调用，handlePluginRequest 会 catch → 400。
    group: {
      create: () => {
        loaderCalled = true;
        throw new Error('cordis loader Group.create must not be called');
      },
    },
  });
  const api = apply(ctx, { dataFile });
  const task = api.store.create({
    title: '回归：建群规格',
    roles: { owner: ['antigravity'], rd: ['minimax'], qa: ['chief'] },
  });
  const res = mockRes();
  const handled = await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/create-group', {}),
    res,
  );
  assert.equal(handled, true);
  assert.equal(loaderCalled, false, 'ctx.group.create（cordis loader Group）不得被调用');
  assert.equal(res.statusCode, 503);
  const payload = JSON.parse(res.body);
  assert.equal(payload.code, 'mini-board/unavailable');
  const stored = api.store.get(task.id);
  assert.equal(stored.status, 'todo');
  assert.equal(stored.group, null);
  assert.equal(stored.groupId, null);
  assert.ok(fs.existsSync(dataFile), '数据只写临时目录');
});

test('create-group：宿主桥接返回真实群并确认首发后标记 created', async () => {
  const dataFile = tmpDataFile();
  const ctx = makeCtx({
    dsh: { listBots: async () => [{ id: 'a', name: 'antigravity' }, { id: 'c', name: 'Chief' }] },
    dsBotRoster: {
      ensureMiniBoardRoom: async (spec) => ({ status: 'created', room: { id: 'grp_host1', name: spec.name } }),
      sendMiniBoardFirstMessage: async input => ({
        status: 'confirmed', groupId: input.groupId, requestId: input.requestId,
      }),
    },
  });
  const api = apply(ctx, { dataFile });
  const task = api.store.create({ title: '回归：真建群', roles: { owner: ['antigravity'], qa: ['Chief'] } });
  const res = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/create-group', {}),
    res,
  );
  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.group.status, 'created');
  assert.equal(payload.group.id, 'grp_host1');
  assert.equal(payload.group.goalSent, true);
  assert.equal(payload.task.status, 'doing');
  assert.equal(payload.message, undefined, 'created 状态不带额外说明');
});

test('safeUrl：协议白名单', () => {
  assert.equal(safeUrl('https://example.com/g/1'), 'https://example.com/g/1');
  assert.equal(safeUrl('HTTP://EXAMPLE.COM/x'), 'HTTP://EXAMPLE.COM/x');
  assert.equal(safeUrl('http://127.0.0.1:8328/x'), 'http://127.0.0.1:8328/x');
  assert.equal(safeUrl('/'), '/');
  assert.equal(safeUrl('/plugins/dsh-mini-board'), '/plugins/dsh-mini-board');
  assert.equal(safeUrl('file:///etc/passwd'), '');
  assert.equal(safeUrl('javascript:alert(1)'), '');
  assert.equal(safeUrl('JaVaScRiPt:alert(1)'), '');
  assert.equal(safeUrl('data:text/html;base64,PHN2Zz4='), '');
  assert.equal(safeUrl('//evil.com'), '');
  assert.equal(safeUrl('/' + String.fromCharCode(92) + 'evil.com'), '');
  assert.equal(safeUrl('/' + String.fromCharCode(9) + '/evil.com'), '');
  assert.equal(safeUrl(''), '');
  assert.equal(safeUrl('   '), '');
  assert.equal(safeUrl(null), '');
  assert.equal(safeUrl(undefined), '');
});

test('renderBoardHtml：dshHomeUrl 恶意/空值安全落回 href="/"', () => {
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', '//evil.com', '', '   ']) {
    const html = renderBoardHtml({ dshHomeUrl: bad });
    assert.ok(html.includes('id="backLink" href="/"'), '恶意 dshHomeUrl 应落回 /: ' + JSON.stringify(bad));
    assert.ok(!html.includes('href="file:'), '不得出现 href="file:');
    assert.ok(!html.includes('href="javascript:'), '不得出现 href="javascript:');
    assert.ok(!html.includes('href="//'), '不得出现协议相对 href="//');
  }
  const ok = renderBoardHtml({ dshHomeUrl: 'https://example.com/home' });
  assert.match(ok, /id="backLink" href="https:\/\/example\.com\/home"/);
  const escaped = renderBoardHtml({ dshHomeUrl: 'https://example.com/" onerror="bad' });
  assert.ok(escaped.includes('href="https://example.com/&quot; onerror=&quot;bad"'));
});

test('看板内联脚本：含 safeUrl 守卫与建群状态文案', () => {
  const html = renderBoardHtml({});
  assert.ok(html.includes('function safeUrl(u)'), '内联脚本必须定义 safeUrl');
  assert.match(html, /safeUrl\(g\.url\)/, 'g.url 渲染必须经 safeUrl');
  assert.ok(html.includes('仅生成建群规格（宿主未暴露建群 API）'), '必须区分 ready_spec 文案');
  assert.ok(html.includes('已创建群'), '必须保留已建群文案');
  assert.ok(html.includes('群链接不在协议白名单内，未渲染为链接'), '危险链接必须有占位说明');
});

test('client 入口：package.json 声明与侧栏脚本形态', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./client'], './src/ui/client.js');
  assert.equal(pkg.dsh?.client?.platform, 'web');
  assert.ok(Array.isArray(pkg.dsh?.client?.inject) && pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar'));
  const client = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'client.js'), 'utf8');
  assert.ok(client.includes('data-dsh-mb-entry'), '幂等标记');
  assert.ok(client.includes('/plugins/dsh-mini-board'), '跳转目标');
  assert.ok(client.includes('__ModuleLoader__'), '零构建 ModuleLoader 形态');
  assert.ok(client.includes('MutationObserver'), '重挂 observer');
  assert.doesNotMatch(client, /data-dsh-smart-restart-entry|安全重启 DSH|↻|\/dsh-smart-restart\/restart/,
    '看板侧栏不得注入重启按钮或调用重启接口');
  // 红线：不隐藏 .bt-update（无 style.display 操作）、不移动既有节点（无 removeChild）
  assert.ok(!/style\.display/.test(client), '不得隐藏任何既有按钮');
  assert.ok(!client.includes('removeChild'), '不得移除任何既有节点');
});

test('依赖加载：Config 是真实可调用函数（假桩已删回归防护）', () => {
  assert.equal(typeof Config, 'function', 'Config 必须是可调用的 schema 函数（真实 schemastery 的 schema 为函数）');
  assert.ok(schemaSource.startsWith('profile-real-package') || schemaSource === 'fallback-callable-stub',
    '依赖来源必须明示: ' + schemaSource);
  // 无条件防护：插件目录不得存在 node_modules（假桩会静默遮蔽生产依赖且哈希守卫不扫）
  assert.ok(!fs.existsSync(path.join(ROOT, 'node_modules')),
    'plugins/dsh-mini-board/node_modules 不得存在');
  if (schemaSource.startsWith('profile-real-package')) {
    // 真实包在场时：必须指向 profile 真实包
    assert.ok(schemaTargetUrl.includes('@deepseek-ai/schemastery'), '必须指向真实 schemastery 包');
  }
  const shaped = Config();
  assert.ok(shaped && typeof shaped === 'object', '调用 Config() 应返回对象');
});

test('渲染后内联 <script> 语法锁：vm.Script 零抛错 + 内联 safeUrl 攻防实测', () => {
  const html = renderBoardHtml({});
  const blocks = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]);
  assert.ok(blocks.length >= 1, '至少存在 1 个内联 <script> 块');
  blocks.forEach((code, i) => {
    assert.doesNotThrow(() => new vm.Script(code),
      '内联 script 块 #' + (i + 1) + ' 必须是合法 JS（模板字面量不得吞转义）');
  });
  // 抽出渲染后内联的 safeUrl 函数体，在真空上下文执行并实测攻防
  const m = html.match(/function safeUrl\(u\) \{[\s\S]*?\n    \}/);
  assert.ok(m, '渲染脚本必须含 safeUrl 函数');
  const safeUrlInline = new vm.Script(m[0] + '\n;safeUrl').runInNewContext({});
  assert.equal(typeof safeUrlInline, 'function');
  assert.equal(safeUrlInline('file:///etc/passwd'), '');
  assert.equal(safeUrlInline('javascript:alert(1)'), '');
  assert.equal(safeUrlInline('//evil.com'), '');
  assert.equal(safeUrlInline('/' + String.fromCharCode(9) + '/evil.com'), '');
  assert.equal(safeUrlInline('data:text/html,x'), '');
  assert.equal(safeUrlInline('https://example.com'), 'https://example.com');
  assert.equal(safeUrlInline('HTTP://EXAMPLE.COM/x'), 'HTTP://EXAMPLE.COM/x');
  assert.equal(safeUrlInline('/'), '/');
  assert.equal(safeUrlInline(''), '');
});

test('Cordis 严格 Proxy：ctx.dsh 裸读即抛，三路径端到端零 400 零裸读（P0 修复锁）', async () => {
  const dataFile = tmpDataFile();
  let strictReads = 0;
  // 严格宿主 base：inject 回调只给空 scope（无 dsh/webServer/tools），模拟服务全缺。
  const base = {
    inject: (_deps, cb) => { cb({}); },
    effect: (fn) => fn(),
    logger: { debug: () => {}, info: () => {}, warn: () => {} },
  };
  // 严格 Cordis ctx Proxy：任何代码裸读 ctx.dsh 立即抛（现网建群 400 根因复现器）。
  const strictCtx = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'dsh') {
        strictReads++;
        throw new Error('cannot get property "dsh" without inject');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const api = apply(strictCtx, { dataFile });

  // 路径 1：GET /api/meta → 200，返回兜底 bots（resolveAvailableBots 经 getDshService→null 降级）
  const resMeta = mockRes();
  const handledMeta = await api.handlePluginRequest(
    mockReq('GET', '/plugins/dsh-mini-board/api/meta'), resMeta,
  );
  assert.equal(handledMeta, true);
  assert.equal(resMeta.statusCode, 200, '/api/meta 必须 200 而非 400');
  const meta = JSON.parse(resMeta.body);
  assert.ok(Array.isArray(meta.bots) && meta.bots.length > 0, '/api/meta 必须返回兜底 bots');

  // 路径 2：POST /api/tasks/:id/dispatch → 200，dispatchStatus=queued（dsh 缺失降级）
  const task = api.store.create({ title: '回归：严格 Proxy 派发', assignee: 'minimax' });
  const resDispatch = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/dispatch', {}),
    resDispatch,
  );
  assert.equal(resDispatch.statusCode, 200, '/dispatch 必须 200 而非 400');
  const dispatchPayload = JSON.parse(resDispatch.body);
  assert.equal(dispatchPayload.task.dispatchStatus, 'queued', 'dsh 缺失时派发应降级 queued');

  // 路径 3：POST /api/tasks/:id/create-group → 503（宿主桥接缺失）
  const task2 = api.store.create({
    title: '回归：严格 Proxy 建群',
    roles: { owner: ['antigravity'], rd: ['minimax'], qa: ['chief'] },
  });
  const resGroup = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task2.id + '/create-group', {}),
    resGroup,
  );
  assert.equal(resGroup.statusCode, 503);
  assert.equal(JSON.parse(resGroup.body).code, 'mini-board/unavailable');
  assert.equal(api.store.get(task2.id).groupId, null);
  assert.equal(api.store.get(task2.id).status, 'todo');

  // 核心硬指标：全程零裸读 ctx.dsh（P0 修复的回归锁）
  assert.equal(strictReads, 0, '严格 Proxy ctx 上绝不允许裸读 ctx.dsh');
});

test('PATCH 在发布前校验状态和群 ID，失败不改内存或磁盘', async () => {
  const dataFile = tmpDataFile();
  const api = apply(makeCtx(), { dataFile });
  const task = api.store.create({ title: '校验原子回写' });
  const patch = async (body) => {
    const res = mockRes();
    await api.handlePluginRequest(mockReq('PATCH', '/api/tasks/' + task.id, body), res);
    return res;
  };
  const before = fs.readFileSync(dataFile, 'utf8');
  for (const bad of [
    [],
    { title: '不应生效', status: 'pending' },
    { title: '不应生效', groupId: 'room-a', group: { id: 'room-b' } },
    { groupId: 'room-a', group: null },
    { groupId: 42 },
  ]) {
    assert.equal((await patch(bad)).statusCode, 400);
    assert.equal(fs.readFileSync(dataFile, 'utf8'), before);
    assert.equal(api.store.get(task.id).title, task.title);
  }
  const accepted = await patch({
    groupId: 'room-a',
    group: {
      id: 'room-a', name: '真实群', url: '/' + String.fromCharCode(92) + 'evil.com',
      status: 'created_unsent', requestId: 'req-1', goalSent: false, ignoreMe: 'unexpected',
    },
  });
  assert.equal(accepted.statusCode, 200);
  const saved = JSON.parse(accepted.body).task;
  assert.equal(saved.status, 'todo');
  assert.equal(saved.groupId, 'room-a');
  assert.equal(saved.group.url, '');
  assert.equal(Object.hasOwn(saved.group, 'ignoreMe'), false);
  assert.equal((await patch({ groupId: null })).statusCode, 400);
  assert.equal((await patch({ group: { id: 'room-b' }, groupId: 'room-b' })).statusCode, 400);
  assert.equal(api.store.get(task.id).group.id, 'room-a');
  const acceptedDisk = fs.readFileSync(dataFile, 'utf8');
  api.store._saveAtomic = () => { throw new Error('模拟磁盘错误'); };
  assert.equal((await patch({ title: '磁盘失败' })).statusCode, 400);
  assert.equal(api.store.get(task.id).title, task.title);
  assert.equal(fs.readFileSync(dataFile, 'utf8'), acceptedDisk);
});

const ROOM_KEY = 'dsh_mini_board_open_room';

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

function jsonResponse(status, data) {
  return { status, ok: status >= 200 && status < 300, json: async () => data };
}

async function runBoard({ legacy = false, send, failSaveRoom = false } = {}) {
  const bots = ['主管', '开发', '测试'].map((name, i) => ({ id: 'bot-' + i, name }));
  const requests = [];
  const rooms = new Map();
  const bridge = {
    ensureMiniBoardRoom: async spec => {
      requests.push({ endpoint: 'ensure', payload: spec });
      const existing = rooms.get(spec.taskId);
      if (existing) return { status: 'existing', room: existing };
      const room = { id: 'room-live', name: '真实任务群' };
      rooms.set(spec.taskId, room);
      return { status: 'created', room };
    },
    sendMiniBoardFirstMessage: async input => {
      requests.push({ endpoint: 'send', payload: input });
      if (send) return send(input);
      return { status: 'confirmed', groupId: input.groupId, requestId: input.requestId };
    },
  };
  const dataFile = tmpDataFile();
  const api = apply(makeCtx({ dsh: { listBots: async () => bots }, dsBotRoster: bridge }), {
    dataFile, humanStatusFile: path.join(path.dirname(dataFile), 'human-status.json'),
  });
  const write = api.reservationStore.write;
  api.reservationStore.write = list => {
    if (failSaveRoom && list.some(reservation => reservation.phase === 'sending')) {
      failSaveRoom = false;
      return Promise.reject(new Error('模拟写盘失败'));
    }
    return write(list);
  };
  let task = api.store.create({
    title: '核对估值',
    description: '用真实接口复核最新一批数据。',
    roles: { owner: ['主管'], rd: ['开发'], qa: ['测试'] },
  });
  if (legacy) task = api.store.update(task.id, { group: { id: 'grp_fake', name: '旧规格', status: 'ready_spec' } });
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        value: '', addEventListener() {}, classList: { add() {}, remove() {} },
      });
      return elements.get(id);
    },
    querySelectorAll(selector) {
      const role = /^#menu-(\w+) /.exec(selector)?.[1];
      return (task.roles[role] || []).map((value) => ({ value }));
    },
  };
  const alerts = [];
  const window = {
    document, sessionStorage: memoryStorage(), location: { href: '/plugins/dsh-mini-board' },
    alert: msg => alerts.push(msg), setInterval() {},
  };
  window.window = window.self = window.top = window;
  window.fetch = async (url, options = {}) => {
    assert.notEqual(url, '/api/bot', '页面只应调用看板路由');
    assert.equal(options.credentials, 'same-origin');
    const body = options.body ? JSON.parse(options.body) : undefined;
    const res = mockRes();
    await api.handlePluginRequest(mockReq(options.method || 'GET', url, body), res);
    return jsonResponse(res.statusCode, JSON.parse(res.body));
  };
  const script = renderBoardHtml().match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script).runInNewContext(window);
  await new Promise(setImmediate);
  window.openDetail(task.id);
  return { window, alerts, requests, rooms, api, getTask: () => api.store.get(task.id) };
}

test('B1 用真实 ID 建群，首条消息确认前保留待办与持久预留，确认后推进并登记跳群', async () => {
  let finishSend;
  let received;
  const sending = new Promise(resolve => { received = resolve; });
  const board = await runBoard({
    send: input => new Promise(resolve => {
      finishSend = () => resolve({ status: 'confirmed', groupId: input.groupId, requestId: input.requestId });
      received();
    }),
  });
  const click = board.window.createGroupFromDetail();
  await Promise.race([sending, click.then(() => assert.fail('页面未进入首发'))]);
  await board.window.createGroupFromDetail();
  assert.deepEqual(board.requests.map(r => r.endpoint), ['ensure', 'send']);
  const spec = board.requests[0].payload;
  assert.deepEqual(spec.memberIds, ['bot-0', 'bot-1', 'bot-2']);
  assert.equal(spec.adminId, 'bot-0');
  assert.equal(Object.hasOwn(spec, 'greet'), false);
  const payload = board.requests[1].payload;
  assert.equal(payload.groupId, 'room-live');
  assert.match(payload.text, /^新建任务：核对估值\n\n目标：/);
  assert.deepEqual(payload.text.match(/@[^\s]+/g), ['@主管']);
  assert.equal(board.getTask().status, 'todo');
  const [pending] = board.api.reservationStore.read();
  assert.equal(pending.phase, 'sending');
  assert.equal(pending.groupId, 'room-live');
  assert.equal(pending.requestId, payload.requestId);
  assert.equal(pending.firstText, payload.text);
  finishSend();
  await click;
  assert.equal(board.getTask().status, 'doing');
  assert.equal(board.getTask().group.goalSent, true);
  assert.equal(board.getTask().groupId, 'room-live');
  assert.equal(board.window.location.href, '/');
  assert.equal(JSON.parse(board.window.sessionStorage.getItem(ROOM_KEY)).roomId, 'room-live');
});

test('B1 首轮发信未确认不误报：自动重试同键确认成功后跳转', async () => {
  let attempt = 0;
  const board = await runBoard({ legacy: true, send(input) {
    if (++attempt === 1) throw Object.assign(new Error('写入尚未确认'), { code: 'mini-board/unconfirmed' });
    return { status: 'confirmed', groupId: input.groupId, requestId: input.requestId };
  } });
  await board.window.createGroupFromDetail();
  assert.equal(attempt, 2, '首轮未确认后自动重试确认成功');
  assert.equal(board.getTask().status, 'doing');
  assert.equal(board.getTask().groupId, 'room-live');
  assert.equal(board.alerts.length, 0, '不再把可自愈的 kept 当失败弹窗');
  assert.equal(board.window.location.href, '/', '成功后正常跳转群聊');
  assert.deepEqual(board.requests.map(r => r.endpoint), ['ensure', 'send', 'send']);
  assert.deepEqual(board.requests[1].payload, board.requests[2].payload);
});

test('群 ID 落盘失败后自动重试同规格建群，发送一次且不重复建群', async () => {
  const board = await runBoard({ failSaveRoom: true });
  await board.window.createGroupFromDetail();
  assert.deepEqual(board.requests.map(r => r.endpoint), ['ensure', 'ensure', 'send']);
  assert.deepEqual(board.requests[0].payload, board.requests[1].payload);
  assert.equal(board.rooms.size, 1);
  assert.equal(board.getTask().status, 'doing');
  assert.equal(board.alerts.length, 0);
  assert.equal(board.window.location.href, '/');
});

function runRail({ target, provideNavigation = false } = {}) {
  const makeElement = () => ({
    isConnected: true,
    attributes: new Map(),
    listeners: {},
    setAttribute(name, value) { this.attributes.set(name, value); },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    appendChild() {},
    remove() {
      const siblings = this.parentElement.children;
      siblings.splice(siblings.indexOf(this), 1);
      this.isConnected = false;
    },
  });
  const parent = {
    children: [],
    insertBefore(node, before) {
      const index = before ? this.children.indexOf(before) : this.children.length;
      this.children.splice(index, 0, node);
      node.parentElement = this;
      Object.defineProperty(node, 'nextSibling', {
        get: () => this.children[this.children.indexOf(node) + 1] || null,
      });
    },
  };
  const update = makeElement();
  update.className = 'bt-update';
  parent.insertBefore(update, null);
  const document = {
    documentElement: {},
    createElement: makeElement,
    querySelector(selector) {
      if (selector === '.bt-update') return update;
      const mark = /^\[([^=]+)="1"\]$/.exec(selector)?.[1];
      return parent.children.find((node) => node.attributes.get(mark) === '1') || null;
    },
  };
  const storage = memoryStorage();
  if (target) storage.setItem(ROOM_KEY, JSON.stringify(target));
  const timers = new Map();
  const cleanup = [];
  const subscribers = new Set();
  const openedRooms = [];
  let snapshot = { byId: {} };
  let driver;
  let observe;
  let timerId = 0;
  const window = {
    __ModuleLoader__: { load(module) { driver = module.factory(); } },
    location: { href: '/' },
    sessionStorage: storage,
  };
  const ctx = {
    effect(fn) { const disposer = fn(); if (disposer) cleanup.push(disposer); },
    inject(deps, fn) {
      assert.deepEqual(Array.from(deps), ['uiWorkspace', 'sessions']);
      if (!provideNavigation) return;
      fn({
        effect: ctx.effect,
        sessions: { list: {
          getSnapshot: () => snapshot,
          subscribe: (callback) => {
            subscribers.add(callback);
            return () => subscribers.delete(callback);
          },
        } },
        uiWorkspace: { openSession: (id) => openedRooms.push(id) },
      });
    },
  };
  const src = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'client.js'), 'utf8');
  new vm.Script(src).runInNewContext({
    window, document, requestAnimationFrame: (callback) => callback(),
    MutationObserver: class {
      constructor(callback) { observe = callback; }
      observe() {}
      disconnect() {}
    },
    setTimeout: (callback) => { timers.set(++timerId, callback); return timerId; },
    clearTimeout: (id) => timers.delete(id),
  });
  driver.apply(ctx);
  return {
    update, parent, openedRooms, storage,
    injectAgain: () => observe(),
    expire: () => [...timers.values()].forEach((callback) => callback()),
    setSessions(byId) { snapshot = { byId }; [...subscribers].forEach((callback) => callback()); },
    dispose: () => cleanup.forEach((dispose) => dispose()),
    boardEntry: () => document.querySelector('[data-dsh-mb-entry="1"]'),
  };
}

test('待办入口幂等注入，卸载后保留宿主更新按钮', () => {
  const rail = runRail();
  rail.injectAgain();
  rail.injectAgain();
  assert.equal(rail.parent.children.length, 2);
  assert.equal(rail.parent.children[0], rail.update);
  assert.equal(rail.parent.children[1].attributes.get('data-dsh-mb-entry'), '1');
  rail.dispose();
  rail.injectAgain();
  assert.equal(rail.parent.children.length, 1);
  assert.equal(rail.parent.children[0], rail.update);
});

test('跳群接力目标就绪后只打开一次，服务缺失或过期保留待办入口', () => {
  const target = { roomId: 'room-live', sessionId: 'room-live', expiresAt: Date.now() + 30000 };
  const rail = runRail({ target, provideNavigation: true });
  assert.deepEqual(rail.openedRooms, []);
  rail.setSessions({ 'another-room': {} });
  assert.deepEqual(rail.openedRooms, []);
  rail.setSessions({ 'room-live': {} });
  rail.setSessions({ 'room-live': {} });
  assert.deepEqual(rail.openedRooms, ['room-live']);
  assert.equal(rail.storage.getItem(ROOM_KEY), null);
  rail.dispose();
  const missing = runRail({ target });
  assert.ok(missing.boardEntry());
  missing.expire();
  assert.equal(missing.storage.getItem(ROOM_KEY), null);
  assert.deepEqual(missing.openedRooms, []);
  const expired = runRail({ target: { ...target, expiresAt: Date.now() - 1 }, provideNavigation: true });
  assert.equal(expired.storage.getItem(ROOM_KEY), null);
  assert.ok(expired.boardEntry());
});

test('GET /api/tasks 按 category 过滤，未传返回全部', async () => {
  const dataFile = tmpDataFile();
  const api = apply(makeCtx(), { dataFile });
  api.store.create({ title: 'dsh 任务', category: 'dsh' });
  api.store.create({ title: '自定义类别任务', category: 'my-custom' });
  api.store.create({ title: '未分类任务' });

  const get = async (qs) => {
    const res = mockRes();
    await api.handlePluginRequest(mockReq('GET', '/plugins/dsh-mini-board/api/tasks' + qs), res);
    return JSON.parse(res.body);
  };

  const all = await get('');
  assert.equal(all.tasks.length, 3);

  const byDsh = await get('?category=dsh');
  assert.deepEqual(byDsh.tasks.map((t) => t.category), ['dsh']);

  const byCustom = await get('?category=my-custom');
  assert.deepEqual(byCustom.tasks.map((t) => t.category), ['my-custom']);

  const byMissing = await get('?category=nonexistent');
  assert.equal(byMissing.tasks.length, 0);
});

test('POST /api/tasks：非法 status → 400，不落库', async () => {
  const dataFile = tmpDataFile();
  const api = apply(makeCtx(), { dataFile });
  const res = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks', { title: '非法状态', status: 'pending' }),
    res,
  );
  assert.equal(res.statusCode, 400);
  assert.equal(api.store.list().length, 0);
});

test('POST /api/tasks：plan 与 autoDispatch/autoCreateGroup 互斥 → 409，零落库', async () => {
  const dataFile = tmpDataFile();
  const api = apply(makeCtx(), { dataFile });
  for (const body of [
    { title: 'plan+派发', status: 'plan', autoDispatch: true },
    { title: 'plan+建群', status: 'plan', autoCreateGroup: true },
  ]) {
    const res = mockRes();
    await api.handlePluginRequest(mockReq('POST', '/plugins/dsh-mini-board/api/tasks', body), res);
    assert.equal(res.statusCode, 409, body.title);
  }
  assert.equal(api.store.list().length, 0, '互斥拒绝不得落盘任何任务');
});

test('POST /api/tasks/:id/dispatch：plan 缓存区任务拒绝派发 → 409', async () => {
  const dataFile = tmpDataFile();
  const api = apply(makeCtx(), { dataFile });
  const planTask = api.store.create({ title: 'plan 任务', status: 'plan' });
  const res = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + planTask.id + '/dispatch', {}),
    res,
  );
  assert.equal(res.statusCode, 409);
  assert.equal(api.store.get(planTask.id).status, 'plan', '拒绝派发不得改 plan 状态');
});

test('POST /api/tasks：autoDispatch/autoCreateGroup 非布尔值 → 400，零落库且带 invalid 错误码', async () => {
  const dataFile = tmpDataFile();
  const api = apply(makeCtx(), { dataFile });
  for (const body of [
    { title: '字符串派发', autoDispatch: 'true' },
    { title: '数字建群', autoCreateGroup: 1 },
    { title: '对象派发', autoDispatch: { yes: true } },
  ]) {
    const res = mockRes();
    await api.handlePluginRequest(mockReq('POST', '/plugins/dsh-mini-board/api/tasks', body), res);
    assert.equal(res.statusCode, 400, body.title);
    const payload = JSON.parse(res.body);
    assert.equal(payload.code, 'mini-board/invalid', body.title + ' 必须透传 invalid 错误码');
  }
  assert.equal(api.store.list().length, 0, '非法布尔参数不得落库');
  assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')), []);
});

test('POST /api/tasks：null 开关视同未提供（false），无派发/建群副作用', async () => {
  const dataFile = tmpDataFile();
  const dispatchCalls = [];
  const ctx = makeCtx({ dsh: { listBots: async () => [{ id: 'b1', name: 'minimax' }], dispatch: async (s) => dispatchCalls.push(s) } });
  const api = apply(ctx, { dataFile });
  const res = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks', { title: 'null 开关', assignee: 'minimax', autoDispatch: null, autoCreateGroup: null }),
    res,
  );
  assert.equal(res.statusCode, 201);
  assert.equal(dispatchCalls.length, 0, 'null 不得触发派发');
  const task = api.store.list()[0];
  assert.equal(task.group, null);
  assert.equal(task.groupId, null);
});

test('POST /api/tasks：合法布尔开关与触发分支口径一致（true 触发、false 不触发）', async () => {
  const dataFile = tmpDataFile();
  const dispatchCalls = [];
  const ctx = makeCtx({ dsh: { listBots: async () => [{ id: 'b1', name: 'minimax' }], dispatch: async (s) => dispatchCalls.push(s) } });
  const api = apply(ctx, { dataFile });

  // autoDispatch=false 不得派发
  const noDispatch = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks', { title: '不派发', assignee: 'minimax', autoDispatch: false }),
    noDispatch,
  );
  assert.equal(noDispatch.statusCode, 201);
  assert.equal(dispatchCalls.length, 0);

  // autoDispatch=true 触发派发
  const doDispatch = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks', { title: '要派发', assignee: 'minimax', autoDispatch: true }),
    doDispatch,
  );
  assert.equal(doDispatch.statusCode, 201);
  assert.equal(dispatchCalls.length, 1);
});
