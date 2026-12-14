/**
 * dsh-human-status 回归测试（node --test test/）。
 *
 * 覆盖（对照任务书 4 类断言 + dsh-mini-board 已验证形态）：
 *  1. 严格 Cordis Proxy 模拟：ctx 上裸读任何未注入服务属性即抛
 *     cannot get property "x" without inject；apply() 全程零裸读、零触雷，
 *     section 与路由照常注册；scope 层同样只暴露 inject 声明的依赖。
 *  2. 状态读写落盘：默认 normal、set 原子写 + 跨「重启」（新实例）不丢、
 *     非法 mode 拦截（store 抛错 + HTTP 400）、损坏文件 fail-safe 回 normal、
 *     热生效（set 后下一轮 sectionText 立即切换，normal 不注入）。
 *  3. Fail-closed 鉴权：auth 规则恒 'required'（含伪造 Host: 127.0.0.1 /
 *     任意 Host 形态）；按宿主 webserver 准入语义（packages/host/webserver/
 *     src/index.ts:583/:635-639）模拟：匿名 → 401，伪造 Host 不改变结果；
 *     登录态 → 放行进 handler。
 *  4. 三场景精准分权注入：yolo 下「群管理员(场景A) / 群普通成员(场景B) /
 *     单聊(场景C)」文案断言；用两套不同 room.admin 的团队状态交叉验证
 *     管理员名完全数据驱动（零硬编码，全文无 antigravity）；3 条硬熔断
 *     全场景注入；非 ds-bot 会话 / 空上下文不注入。
 *  5. schemastery 守卫降级：子进程（无 resolve hook）实测 Config=undefined
 *     降级路径下模块照常加载、section/路由照常注册（2026-12-14 实测修复回归锁）。
 *  6. 结构锁：package.json 客户端声明、cordis.patch.yml、client.js 语法与
 *     红线（不 removeChild/replaceChild、含降级锚点链与幂等标记）、
 *     index.mjs 无硬声明 inject、src/ 全文无 'antigravity' 硬编码。
 *
 * 数据隔离：所有文件均落在 os.tmpdir() mkdtemp，绝不写生产
 * ~/.dsh/human-status.json 与 ~/.dsh/bot/state.json。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { register, registerHooks } from 'node:module';

const ROOT = path.resolve(import.meta.dirname, '..');

// --- schemastery 加载（dsh-mini-board 同款）：profile 真实包优先，缺失降级可调用 stub ---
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

const PLUGIN = await import(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href);
const {
  apply, Config, name: pluginName, inject: pluginInject, VALID_MODES,
  statusAuthRule, StatusStore, TeamResolver, buildYoloInjection, makeSectionText,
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

/** 原始流式请求体（测 invalid json / 空 body）。 */
function mockRawReq(method, url, rawBody) {
  const req = mockReq(method, url, undefined);
  if (rawBody !== undefined) {
    process.nextTick(() => {
      req.emit('data', rawBody);
      req.emit('end');
    });
  } else {
    process.nextTick(() => req.emit('end'));
  }
  return req;
}

/** 两套完全不同的团队状态：管理员名/会话 id 全部自造，验证零硬编码。 */
function makeTeamState(adminBotId) {
  return {
    bots: {
      'session-bot-zeta': { id: 'session-bot-zeta', name: 'Zeta', sessionId: 'session-zeta-chat', segments: [{ sessionId: 'session-zeta-old' }] },
      'session-bot-eta': { id: 'session-bot-eta', name: 'Eta', sessionId: 'session-eta-chat', segments: [] },
    },
    rooms: {
      'session-room-1': {
        id: 'session-room-1',
        name: '回归测试一群',
        admin: adminBotId,
        mode: 'admin',
        sessions: {
          'session-bot-zeta': 'session-zeta-in-room1',
          'session-bot-eta': 'session-eta-in-room1',
        },
        segments: {
          'session-bot-eta': [{ sessionId: 'session-eta-old-room1' }],
        },
      },
    },
  };
}

function writeTeamState(dir, adminBotId) {
  const file = path.join(dir, 'bot-state.json');
  fs.writeFileSync(file, JSON.stringify(makeTeamState(adminBotId)));
  return file;
}

/**
 * 严格 Cordis ctx 模拟：
 * - kernel 层：裸读任何服务名（webServer/systemPrompt/dsh/tools/...）立即抛
 *   cannot get property "x" without inject（现网 P0 同款语义）；
 * - scope 层：只暴露本次 inject 声明的依赖，读未声明属性同样抛；
 * - reads 记录 scope 上发生过的全部属性读取，供「零未声明访问」断言。
 */
const SERVICE_NAMES = new Set([
  'webServer', 'systemPrompt', 'dsh', 'tools', 'llm', 'sessions', 'sessionController',
  'sessionTitle', 'workspaceRegistry', 'connection', 'agents', 'credentials',
]);

function strictCtx(services = {}) {
  const reads = [];
  const kernel = {
    inject(deps, cb) {
      const scope = new Proxy({}, {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined;
          reads.push(prop);
          if (!deps.includes(prop)) {
            throw new Error('cannot get property "' + prop + '" without inject');
          }
          return services[prop];
        },
        has(_t, prop) {
          return deps.includes(prop) && Object.prototype.hasOwnProperty.call(services, prop);
        },
      });
      cb(scope);
    },
    effect(fn) { return fn(); },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const ctx = new Proxy(kernel, {
    get(t, prop) {
      if (typeof prop === 'string' && SERVICE_NAMES.has(prop)) {
        throw new Error('cannot get property "' + prop + '" without inject');
      }
      return t[prop];
    },
  });
  return { ctx, reads };
}

function fakeSystemPrompt() {
  const registered = [];
  return {
    registered,
    section(def) {
      registered.push(def);
      return () => { def.__disposed = true; };
    },
  };
}

function fakeWebServer() {
  const routes = [];
  return {
    routes,
    register(route) { routes.push(route); return () => { route.__disposed = true; }; },
  };
}

/** 宿主 webserver 准入语义镜像（index.ts:583 deny / :635-639 required+无 Peer→401）。 */
function simulateAdmission(route, request, peer) {
  const policy = typeof route.auth === 'function' ? route.auth(request) : route.auth;
  if (policy === 'deny') return { status: 403, admitted: false };
  if (policy === 'required' && peer === undefined) return { status: 401, admitted: false };
  return { status: 200, admitted: true };
}

// ---------- 1. 严格 Cordis Proxy ----------
test('严格 Proxy：ctx 裸读服务属性即抛（模拟自身有效性）', () => {
  const { ctx } = strictCtx({});
  assert.throws(() => ctx.webServer, /cannot get property "webServer" without inject/);
  assert.throws(() => ctx.systemPrompt, /cannot get property "systemPrompt" without inject/);
  assert.throws(() => ctx.dsh, /cannot get property "dsh" without inject/);
  // 内核方法不受影响
  assert.equal(typeof ctx.inject, 'function');
  assert.equal(typeof ctx.effect, 'function');
});

test('严格 Proxy：apply() 全程零裸读，section 与路由照常注册', () => {
  const dir = tmpDir('dsh-hs-proxy-');
  const sp = fakeSystemPrompt();
  const ws = fakeWebServer();
  const { ctx, reads } = strictCtx({ systemPrompt: sp, webServer: ws });
  let api;
  assert.doesNotThrow(() => {
    api = apply(ctx, {
      statusFile: path.join(dir, 'human-status.json'),
      botStateFile: path.join(dir, 'bot-state.json'),
    });
  });
  // scope 上发生的属性读取必须全部在各自 inject 声明之列
  assert.ok(reads.length >= 2, '两次懒注入都应发生');
  for (const prop of reads) {
    assert.ok(prop === 'systemPrompt' || prop === 'webServer',
      'scope 读取了未声明属性: ' + prop);
  }
  // section 注册成功（若代码裸读了未声明服务，scope Proxy 会抛 → 注册失败）
  assert.equal(sp.registered.length, 1);
  const def = sp.registered[0];
  assert.equal(def.name, 'dsh-human-status');
  assert.equal(typeof def.text, 'function');
  assert.equal(def.interpolate, false);
  assert.ok(Number.isFinite(def.order) && def.order > 10300, 'order 应排在 ds-bot bot-identity(10300) 之后');
  // 路由注册成功
  assert.equal(ws.routes.length, 1);
  assert.equal(ws.routes[0].kind, 'prefix');
  assert.equal(ws.routes[0].path, '/plugins/dsh-human-status');
  assert.equal(typeof ws.routes[0].auth, 'function');
  assert.equal(typeof ws.routes[0].handler, 'function');
  assert.ok(api && api.store && api.resolver && api.handlePluginRequest);
});

test('降级：systemPrompt / webServer 缺失时 apply 不抛、对应功能静默跳过', () => {
  const dir = tmpDir('dsh-hs-degrade-');
  const { ctx } = strictCtx({}); // 两个服务都缺失
  let api;
  assert.doesNotThrow(() => {
    api = apply(ctx, {
      statusFile: path.join(dir, 'human-status.json'),
      botStateFile: path.join(dir, 'bot-state.json'),
    });
  });
  assert.ok(api && api.store, 'API 对象仍返回');
  // 无 ctx.inject 的极简 ctx 也不崩
  assert.doesNotThrow(() => apply({}, {
    statusFile: path.join(dir, 'human-status.json'),
    botStateFile: path.join(dir, 'bot-state.json'),
  }));
});

test('schemastery 守卫降级：无真实包时模块照常加载、Config 缺省、apply 正常', () => {
  // 2026-12-14 实测修复回归锁：宿主 internal loader 按插件仓库真实路径解析裸包名，
  // 仓库 node_modules 无 @deepseek-ai/schemastery（静态 import 会整模块 ERR_MODULE_NOT_FOUND，
  // mini-board/hwv2 同款失败）。守卫式动态 import 失败时必须降级 Config=undefined 而非崩溃。
  // 子进程不装 registerHooks → 裸动态 import 必然失败 → 走降级路径。
  const script = [
    'const url = ' + JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href) + ';',
    'const m = await import(url);',
    'const sections = []; const routes = [];',
    'const ctx = {',
    '  inject(deps, cb) {',
    '    const scope = new Proxy({}, {',
    '      get: (_t, p) => p === "systemPrompt" ? { section: (d) => { sections.push(d); return () => {}; } }',
    '        : p === "webServer" ? { register: (r) => { routes.push(r); return () => {}; } } : undefined,',
    '      has: () => false,',
    '    });',
    '    cb(scope);',
    '  },',
    '  effect(fn) { return fn(); },',
    '};',
    'const api = m.apply(ctx, { statusFile: "/dev/null/human-status.json", botStateFile: "/nonexistent/state.json" });',
    'console.log(JSON.stringify({',
    '  configUndefined: m.Config === undefined,',
    '  applyIsFunction: typeof m.apply === "function",',
    '  sections: sections.length,',
    '  routes: routes.length,',
    '  apiOk: !!(api && api.store && api.resolver && api.handlePluginRequest),',
    '}));',
  ].join('\n');
  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30000 });
  assert.equal(proc.status, 0, '降级路径子进程必须正常退出: ' + String(proc.stderr).slice(0, 300));
  const result = JSON.parse(proc.stdout.trim().split('\n').pop());
  assert.equal(result.configUndefined, true, '无 schemastery 时 Config 必须降级为 undefined');
  assert.equal(result.applyIsFunction, true);
  assert.equal(result.sections, 1, '降级路径下 section 仍须注册');
  assert.equal(result.routes, 1, '降级路径下路由仍须注册');
  assert.equal(result.apiOk, true);
});

// ---------- 2. 状态读写落盘 / 非法拦截 / 热生效 ----------
test('StatusStore：默认 normal、原子写落盘、跨重启不丢、非法 mode 拦截', () => {
  const dir = tmpDir('dsh-hs-store-');
  const file = path.join(dir, 'human-status.json');
  const store = new StatusStore(file);
  // 文件缺失 → fail-safe normal
  assert.deepEqual(store.read(), { mode: 'normal', updatedAt: null });
  // set yolo → 落盘 + 返回 ISO updatedAt
  const rec = store.set('yolo');
  assert.equal(rec.mode, 'yolo');
  assert.ok(!Number.isNaN(Date.parse(rec.updatedAt)), 'updatedAt 必须是合法 ISO 时间');
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.mode, 'yolo');
  assert.equal(onDisk.updatedAt, rec.updatedAt);
  // 原子写：无 .tmp- 残留
  const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp-'));
  assert.deepEqual(leftovers, [], '不得残留临时文件');
  // 「重启」：新实例读同一文件 → yolo（跨重启不丢）
  const restarted = new StatusStore(file);
  assert.equal(restarted.read().mode, 'yolo');
  // 非法 mode：store 层抛错（双保险）
  assert.throws(() => store.set('sideways'), /invalid mode/);
  assert.throws(() => store.set('NORMAL'), /invalid mode/);
  assert.throws(() => store.set(''), /invalid mode/);
  // 切回 normal 同样落盘
  store.set('normal');
  assert.equal(new StatusStore(file).read().mode, 'normal');
  // 损坏文件 → fail-safe normal（绝不误注入）
  fs.writeFileSync(file, 'not-json{{{');
  assert.deepEqual(new StatusStore(file).read(), { mode: 'normal', updatedAt: null });
  // 合法 JSON 但 mode 非法 → normal
  fs.writeFileSync(file, JSON.stringify({ mode: 'whatever', updatedAt: 'x' }));
  assert.equal(new StatusStore(file).read().mode, 'normal');
});

test('热生效：set 后下一轮 sectionText 立即切换；normal 全程不注入', () => {
  const dir = tmpDir('dsh-hs-hot-');
  const statusFile = path.join(dir, 'human-status.json');
  const botFile = writeTeamState(dir, 'session-bot-zeta');
  const store = new StatusStore(statusFile);
  const resolver = new TeamResolver(botFile);
  const text = makeSectionText(store, resolver);
  // normal（默认）→ 不注入
  assert.equal(text({ session: { id: 'session-eta-in-room1' } }), '');
  // 切 yolo → 立即注入（模拟下一轮 assemble 重新求值）
  store.set('yolo');
  const injected = text({ session: { id: 'session-eta-in-room1' } });
  assert.ok(injected.length > 0, 'yolo 下必须注入');
  // 切回 normal → 立即停止注入
  store.set('normal');
  assert.equal(text({ session: { id: 'session-eta-in-room1' } }), '');
});

// ---------- 3. Fail-closed 鉴权（401） ----------
test('auth 规则恒 required：任意 Host 形态（含伪造 127.0.0.1）结果一致', () => {
  assert.equal(statusAuthRule({ headers: { host: '127.0.0.1' } }), 'required');
  assert.equal(statusAuthRule({ headers: { host: 'localhost:8328' } }), 'required');
  assert.equal(statusAuthRule({ headers: { host: 'evil.example.com' } }), 'required');
  assert.equal(statusAuthRule({ headers: {} }), 'required');
  assert.equal(statusAuthRule(undefined), 'required');
  assert.notEqual(statusAuthRule({ headers: { host: '127.0.0.1' } }), 'anonymous');
});

test('准入模拟：匿名 401（伪造 Host 不改变）；登录态放行进 handler', async () => {
  const dir = tmpDir('dsh-hs-auth-');
  const sp = fakeSystemPrompt();
  const ws = fakeWebServer();
  const { ctx } = strictCtx({ systemPrompt: sp, webServer: ws });
  apply(ctx, {
    statusFile: path.join(dir, 'human-status.json'),
    botStateFile: path.join(dir, 'bot-state.json'),
  });
  const route = ws.routes[0];
  // 公网匿名访问（正常 Host）→ 401
  const anonNormal = simulateAdmission(route, { headers: { host: 'dsh.example.com' }, method: 'GET', url: new URL('http://x/plugins/dsh-human-status/api/status') }, undefined);
  assert.equal(anonNormal.status, 401);
  assert.equal(anonNormal.admitted, false);
  // 伪造 Host: 127.0.0.1（frp 隧道形态）→ 依旧 401（规则层不消费任何请求字段）
  const anonForged = simulateAdmission(route, { headers: { host: '127.0.0.1' }, method: 'GET', url: new URL('http://127.0.0.1/plugins/dsh-human-status/api/status') }, undefined);
  assert.equal(anonForged.status, 401);
  assert.equal(anonForged.admitted, false);
  // POST 同样 401
  const anonPost = simulateAdmission(route, { headers: { host: '127.0.0.1' }, method: 'POST', url: new URL('http://x/plugins/dsh-human-status/api/status') }, undefined);
  assert.equal(anonPost.status, 401);
  // 登录态（宿主给出 live Peer）→ 放行，handler 正常服务
  const admitted = simulateAdmission(route, { headers: { host: 'dsh.example.com' }, method: 'GET', url: new URL('http://x/plugins/dsh-human-status/api/status') }, { id: 'peer-1' });
  assert.equal(admitted.status, 200);
  assert.equal(admitted.admitted, true);
  const res = mockRes();
  await route.handler(mockReq('GET', '/plugins/dsh-human-status/api/status'), res, { id: 'peer-1' });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).mode, 'normal');
});

// ---------- 4. 三场景精准分权注入（动态 room.admin，零硬编码） ----------
test('场景 A：群聊且当前 Bot === room.admin → 最高决策者独立拍板', () => {
  const dir = tmpDir('dsh-hs-scenA-');
  const botFile = writeTeamState(dir, 'session-bot-zeta');
  const store = new StatusStore(path.join(dir, 'human-status.json'));
  store.set('yolo');
  const text = makeSectionText(store, new TeamResolver(botFile));
  const out = text({ session: { id: 'session-zeta-in-room1' } });
  assert.ok(out.includes('YOLO'), '必须声明 YOLO 托管');
  assert.ok(out.includes('回归测试一群'), '必须带群名');
  assert.ok(out.includes('最高决策者'), '场景 A 关键词');
  assert.ok(out.includes('严禁停下来询问 @User'), '场景 A 禁请示');
  assert.ok(out.includes('第一性原理'), '第一性原理拍板');
  assert.ok(out.includes('[GOAL_ACHIEVED]'), 'GOAL_ACHIEVED 出口');
  assert.ok(out.includes('@群内具体成员'), '派发任务出口');
  assert.ok(out.includes('动态识别自 room.admin'), '声明动态解析');
  // 3 条硬熔断全注入
  assert.ok(out.includes('硬熔断'));
  assert.ok(out.includes('连续返工 2 轮'));
  assert.ok(out.includes('推送 origin'));
  assert.ok(out.includes('不可逆高危操作'));
  // 场景 A 不需要 @ 自己为管理员
  assert.ok(!out.includes('严禁 @User 请示'), '场景 A 不走成员文案');
});

test('场景 B：群聊普通成员 → 向动态管理员 @Zeta 汇报；管理员名完全数据驱动', () => {
  const dir = tmpDir('dsh-hs-scenB-');
  const botFile = writeTeamState(dir, 'session-bot-zeta');
  const store = new StatusStore(path.join(dir, 'human-status.json'));
  store.set('yolo');
  const text = makeSectionText(store, new TeamResolver(botFile));
  const out = text({ session: { id: 'session-eta-in-room1' } });
  assert.ok(out.includes('@Zeta'), '管理员名必须来自动态解析（state.bots[room.admin].name）');
  assert.ok(out.includes('严禁 @User 请示'));
  assert.ok(out.includes('汇报并请求裁决'));
  assert.ok(out.includes('成员'));
  assert.ok(!out.includes('最高决策者'), '成员场景不得出现管理员文案');
  assert.ok(!out.includes('antigravity'), '严禁出现任何硬编码 Bot 名');
  // 历史群 segment 同样判为群聊成员
  const old = text({ session: { id: 'session-eta-old-room1' } });
  assert.ok(old.includes('@Zeta'), '历史群 segment 仍是群聊上下文');
});

test('零硬编码交叉验证：换一套 room.admin，同一会话的场景与文案随之翻转', () => {
  const dir = tmpDir('dsh-hs-flip-');
  const store = new StatusStore(path.join(dir, 'human-status.json'));
  store.set('yolo');
  // 状态 1：admin = Zeta
  const file1 = writeTeamState(dir, 'session-bot-zeta');
  const t1 = makeSectionText(store, new TeamResolver(file1));
  assert.ok(t1({ session: { id: 'session-zeta-in-room1' } }).includes('最高决策者'));
  assert.ok(t1({ session: { id: 'session-eta-in-room1' } }).includes('@Zeta'));
  // 状态 2：admin = Eta（同一批会话 id，角色翻转）
  const file2 = path.join(dir, 'bot-state-2.json');
  fs.writeFileSync(file2, JSON.stringify(makeTeamState('session-bot-eta')));
  const t2 = makeSectionText(store, new TeamResolver(file2));
  const flippedAdmin = t2({ session: { id: 'session-zeta-in-room1' } });
  const flippedMember = t2({ session: { id: 'session-eta-in-room1' } });
  assert.ok(flippedAdmin.includes('@Eta'), 'Zeta 变为成员后应向 @Eta 汇报');
  assert.ok(flippedAdmin.includes('严禁 @User 请示'));
  assert.ok(!flippedAdmin.includes('最高决策者'));
  assert.ok(flippedMember.includes('最高决策者'), 'Eta 变为管理员');
  assert.ok(!flippedMember.includes('@Eta'), '管理员文案不 @ 自己');
  // 管理员不可解析（指向不存在的 bot）→ 降级为「当前群管理员」，不出现 @undefined/@null
  const file3 = path.join(dir, 'bot-state-3.json');
  fs.writeFileSync(file3, JSON.stringify(makeTeamState('session-bot-ghost')));
  const t3 = makeSectionText(store, new TeamResolver(file3));
  const degraded = t3({ session: { id: 'session-eta-in-room1' } });
  assert.ok(degraded.includes('当前群管理员'));
  assert.ok(!degraded.includes('@undefined') && !degraded.includes('@null'));
});

test('场景 C：单聊（当前会话与历史 segment）→ 自主执行不请示', () => {
  const dir = tmpDir('dsh-hs-scenC-');
  const botFile = writeTeamState(dir, 'session-bot-zeta');
  const store = new StatusStore(path.join(dir, 'human-status.json'));
  store.set('yolo');
  const text = makeSectionText(store, new TeamResolver(botFile));
  const out = text({ session: { id: 'session-zeta-chat' } });
  assert.ok(out.includes('1v1 单聊'));
  assert.ok(out.includes('自主拆解'));
  assert.ok(out.includes('中途不得停下来请示用户'));
  assert.ok(out.includes('自检通过'));
  // 历史 segment 同为单聊
  const old = text({ session: { id: 'session-zeta-old' } });
  assert.ok(old.includes('1v1 单聊'));
  // 防御性上下文形态：agent.session.id / agent.id 兜底
  assert.ok(text({ agent: { session: { id: 'session-zeta-chat' } } }).includes('1v1 单聊'));
  assert.ok(text({ agent: { id: 'session-zeta-chat' } }).includes('1v1 单聊'));
  // 3 条硬熔断同样注入
  assert.ok(out.includes('硬熔断') && out.includes('连续返工 2 轮') && out.includes('推送 origin'));
});

test('不注入边界：非 ds-bot 会话 / 空上下文 / normal 模式', () => {
  const dir = tmpDir('dsh-hs-none-');
  const botFile = writeTeamState(dir, 'session-bot-zeta');
  const store = new StatusStore(path.join(dir, 'human-status.json'));
  const resolver = new TeamResolver(botFile);
  const text = makeSectionText(store, resolver);
  // normal（默认）：一切不注入
  assert.equal(text({ session: { id: 'session-eta-in-room1' } }), '');
  assert.equal(text({ session: { id: 'session-zeta-chat' } }), '');
  store.set('yolo');
  // 非 ds-bot 会话（纯 DSH 会话 id）→ 不注入
  assert.equal(text({ session: { id: 'session-pure-dsh-xxx' } }), '');
  // 群公开会话（room.id 本身，无 Bot 发言）→ 不注入
  assert.equal(text({ session: { id: 'session-room-1' } }), '');
  // 空/畸形上下文 → 不注入且不抛
  assert.equal(text({}), '');
  assert.equal(text(undefined), '');
  assert.equal(text(null), '');
  assert.equal(text({ session: {} }), '');
  // bot state 文件缺失 → 解析为 null，不注入不抛
  const ghost = makeSectionText(store, new TeamResolver(path.join(dir, 'missing.json')));
  assert.equal(ghost({ session: { id: 'session-eta-in-room1' } }), '');
});

test('TeamResolver 单元：resolve 返回结构与 admin 判定', () => {
  const dir = tmpDir('dsh-hs-resolver-');
  const botFile = writeTeamState(dir, 'session-bot-zeta');
  const resolver = new TeamResolver(botFile);
  const a = resolver.resolve('session-zeta-in-room1');
  assert.equal(a.scenario, 'admin');
  assert.equal(a.botName, 'Zeta');
  assert.equal(a.roomName, '回归测试一群');
  const b = resolver.resolve('session-eta-in-room1');
  assert.equal(b.scenario, 'member');
  assert.equal(b.adminName, 'Zeta');
  const c = resolver.resolve('session-zeta-chat');
  assert.equal(c.scenario, 'dm');
  assert.equal(c.botName, 'Zeta');
  assert.equal(resolver.resolve('session-unknown'), null);
  assert.equal(resolver.resolve(''), null);
  assert.equal(resolver.resolve(undefined), null);
});

// ---------- 5. HTTP handler 行为 ----------
test('handler：GET/POST 状态、非法 mode 400、坏 JSON 400、404/405', async () => {
  const dir = tmpDir('dsh-hs-http-');
  const sp = fakeSystemPrompt();
  const ws = fakeWebServer();
  const { ctx } = strictCtx({ systemPrompt: sp, webServer: ws });
  const api = apply(ctx, {
    statusFile: path.join(dir, 'human-status.json'),
    botStateFile: writeTeamState(dir, 'session-bot-zeta'),
  });
  const h = api.handlePluginRequest;
  const base = '/plugins/dsh-human-status/api/status';
  // GET 默认 normal
  let res = mockRes();
  assert.equal(await h(mockReq('GET', base), res), true);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).mode, 'normal');
  // POST yolo → 200 + 落盘
  res = mockRes();
  assert.equal(await h(mockReq('POST', base, { mode: 'yolo' }), res), true);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).mode, 'yolo');
  assert.equal(new StatusStore(path.join(dir, 'human-status.json')).read().mode, 'yolo');
  // GET 反映 yolo
  res = mockRes();
  await h(mockReq('GET', base), res);
  assert.equal(JSON.parse(res.body).mode, 'yolo');
  // 非法 mode → 400（含大小写变体与缺失）
  for (const bad of [{ mode: 'sideways' }, { mode: 'NORMAL' }, {}, { mode: 1 }, { mode: null }]) {
    res = mockRes();
    await h(mockReq('POST', base, bad), res);
    assert.equal(res.statusCode, 400, '必须 400: ' + JSON.stringify(bad));
  }
  // 非法 mode 不得改动已存状态
  assert.equal(new StatusStore(path.join(dir, 'human-status.json')).read().mode, 'yolo');
  // 坏 JSON / 空 body → 400 / 400
  res = mockRes();
  await h(mockRawReq('POST', base, 'not-json{{{'), res);
  assert.equal(res.statusCode, 400);
  res = mockRes();
  await h(mockRawReq('POST', base, ''), res);
  assert.equal(res.statusCode, 400, '空 body 无 mode → 400');
  // 带查询串仍命中
  res = mockRes();
  await h(mockReq('GET', base + '?t=1'), res);
  assert.equal(res.statusCode, 200);
  // 未知路径 404；其他方法 405
  res = mockRes();
  await h(mockReq('GET', '/plugins/dsh-human-status/api/other'), res);
  assert.equal(res.statusCode, 404);
  res = mockRes();
  await h(mockReq('PUT', base, {}), res);
  assert.equal(res.statusCode, 405);
  res = mockRes();
  await h(mockReq('DELETE', base), res);
  assert.equal(res.statusCode, 405);
});

// ---------- 6. 结构锁 ----------
test('结构锁：package.json / cordis.patch.yml / 客户端红线 / 零硬编码', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-human-status');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.exports['.'], './src/index.mjs');
  assert.equal(pkg.exports['./client'], './src/ui/client.js');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.ok(Array.isArray(pkg.dsh.client.inject) && pkg.dsh.client.inject.length > 0);
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.scripts.test, 'node --test test/');
  assert.match(pkg.engines.dsh, />=0.2.3-alpha.4/);
  assert.equal(pluginName, 'dsh-human-status');
  assert.deepEqual(pluginInject, [], 'host 侧不得硬声明 inject（全部懒注入）');
  assert.equal(typeof Config, 'function', 'Config 必须是可调用的 schema 函数');
  assert.ok(schemaSource.startsWith('profile-real-package') || schemaSource === 'fallback-callable-stub');

  const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
  assert.ok(patch.includes('id: dsh-human-status'));
  assert.ok(patch.includes('name: dsh-human-status'));

  // client.js 语法锁 + 红线
  const clientSrc = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'client.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(clientSrc), 'client.js 必须是合法 classic script');
  assert.ok(clientSrc.includes('data-dsh-hs-entry'), '幂等标记');
  assert.ok(clientSrc.includes('.bt-you-wrap'), '主锚点 YouAvatar 席位');
  assert.ok(clientSrc.includes('.bt-side') && clientSrc.includes('.bt-round'), '侧栏降级锚点链');
  assert.ok(clientSrc.includes('/plugins/dsh-human-status/api/status'), '同源 API');
  assert.ok(clientSrc.includes('MutationObserver'), '防重渲染丢失');
  assert.ok(!clientSrc.includes('removeChild'), '严禁删除节点');
  assert.ok(!clientSrc.includes('replaceChild'), '严禁搬移节点');
  assert.ok(clientSrc.includes('insertBefore'), '只幂等插入自己的兄弟节点');

  // index.mjs：无硬声明 inject；src/ 全文零硬编码 Bot 名
  const hostSrc = fs.readFileSync(path.join(ROOT, 'src', 'index.mjs'), 'utf8');
  assert.ok(hostSrc.includes('export const inject = []'));
  for (const src of [hostSrc, clientSrc]) {
    assert.ok(!src.includes('antigravity'), '严禁写死 antigravity');
  }
});
