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
      cb({ webServer: { register: () => () => {} }, dsh: ctx.dsh });
    },
    effect: (fn) => fn(),
    ...overrides,
  };
  return ctx;
}

function tmpDataFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mini-board-test-'));
  return path.join(dir, 'tasks.json');
}

test('create-group：宿主无建群 API → 200 + ready_spec（非 400），且绝不调用 ctx.group.create', async () => {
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
  assert.equal(res.statusCode, 200, '必须返回 200 而非 400');
  const payload = JSON.parse(res.body);
  assert.equal(payload.group.status, 'ready_spec');
  assert.match(String(payload.message || ''), /宿主未暴露建群 API/);
  const stored = api.store.get(task.id);
  assert.equal(stored.group.status, 'ready_spec');
  assert.match(String(stored.group.note || ''), /仅生成建群规格/);
  assert.ok(fs.existsSync(dataFile), '数据只写临时目录');
});

test('create-group：宿主提供 ctx.dsh.createGroup → 正常建群并标记 created', async () => {
  const dataFile = tmpDataFile();
  const ctx = makeCtx({
    dsh: {
      createGroup: async (spec) => ({ id: 'grp_host1', name: spec.name, url: 'https://example.com/group/abc' }),
    },
  });
  const api = apply(ctx, { dataFile });
  const task = api.store.create({ title: '回归：真建群', roles: { owner: ['antigravity'] } });
  const res = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/create-group', {}),
    res,
  );
  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.group.status, 'created');
  assert.equal(payload.group.id, 'grp_host1');
  assert.equal(payload.group.url, 'https://example.com/group/abc');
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

  // 路径 3：POST /api/tasks/:id/create-group → 200，ready_spec（宿主无建群 API）
  const task2 = api.store.create({
    title: '回归：严格 Proxy 建群',
    roles: { owner: ['antigravity'], rd: ['minimax'], qa: ['chief'] },
  });
  const resGroup = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task2.id + '/create-group', {}),
    resGroup,
  );
  assert.equal(resGroup.statusCode, 200, '/create-group 必须 200 而非 400');
  const groupPayload = JSON.parse(resGroup.body);
  assert.equal(groupPayload.group.status, 'ready_spec', '宿主无建群 API 应落 ready_spec');
  assert.match(String(groupPayload.message || ''), /仅生成建群规格/);

  // 核心硬指标：全程零裸读 ctx.dsh（P0 修复的回归锁）
  assert.equal(strictReads, 0, '严格 Proxy ctx 上绝不允许裸读 ctx.dsh');
});
