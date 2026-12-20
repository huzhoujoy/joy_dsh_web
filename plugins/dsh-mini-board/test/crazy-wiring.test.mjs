// 阶段二 B-2 薄接线集成测试（t_50332908）：reservation-store / 共享建群入口与容量
// 门禁 / last-assignee 服务端记忆 / watcher+dispatcher 全触发点唤醒与 dispose 清理。
// 测试模式注入（humanStatusFile / dataFile / dshHomePath 全部指向 tmp），
// 绝不触碰生产 ~/.dsh/human-status.json 与生产 data/tasks.json。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

// --- 加载真实 @deepseek-ai/dsh-tools（defineTool）：与 host-tool-create.test.mjs 同法 ---
const REAL_PKG_DIR = '/Users/mavis/.dsh/profiles/web/node_modules/@deepseek-ai/dsh-tools';
let toolsTargetUrl = '';
if (fs.existsSync(path.join(REAL_PKG_DIR, 'package.json'))) {
  const realPkg = JSON.parse(fs.readFileSync(path.join(REAL_PKG_DIR, 'package.json'), 'utf8'));
  const entry = realPkg.exports?.['.']?.import || realPkg.exports?.['.']?.default
    || realPkg.module || realPkg.main || 'index.js';
  toolsTargetUrl = pathToFileURL(fs.realpathSync(path.join(REAL_PKG_DIR, entry))).href;
}
const TOOLS_AVAILABLE = toolsTargetUrl !== '';
const toolsResolve = (specifier, context, nextResolve) => {
  if (specifier === '@deepseek-ai/dsh-tools' && TOOLS_AVAILABLE) {
    return { url: toolsTargetUrl, format: 'module', shortCircuit: true };
  }
  return nextResolve(specifier, context);
};
if (typeof registerHooks === 'function') {
  registerHooks({ resolve: toolsResolve });
} else {
  const hookSource = [
    'const TARGET = ' + JSON.stringify(toolsTargetUrl) + ';',
    'export function resolve(specifier, context, nextResolve) {',
    '  if (specifier === "@deepseek-ai/dsh-tools" && TARGET) {',
    '    return { url: TARGET, format: "module", shortCircuit: true };',
    '  }',
    '  return nextResolve(specifier, context);',
    '}',
  ].join('\n');
  register('data:text/javascript,' + encodeURIComponent(hookSource), import.meta.url);
}

const { apply } = await import(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href);
const { createReservationStore } = await import(pathToFileURL(path.join(ROOT, 'src', 'reservation-store.mjs')).href);
const { renderBoardHtml } = await import(pathToFileURL(path.join(ROOT, 'src', 'ui.mjs')).href);

const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const tmpDataFile = (prefix) => path.join(tmpDir(prefix), 'tasks.json');

function mockReq(method, url, body) {
  // readJsonBody 对对象 body 直接 resolve；字符串 body 会按流读取（需 req.on）。
  // 与回归测试/Cordis 宿主形态一致：body 一律传对象。
  return { method, url, headers: {}, body: body === undefined ? undefined : body };
}
function mockRes() {
  const res = { statusCode: 0, body: undefined, headers: {} };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.writeHead = (code) => { res.statusCode = code; };
  res.end = (chunk) => { res.body = chunk; };
  return res;
}
async function apiCall(api, method, url, body) {
  const res = mockRes();
  await api.handlePluginRequest(mockReq(method, url, body), res);
  let parsed = null;
  try { parsed = res.body ? JSON.parse(res.body) : null; } catch { parsed = null; }
  return { statusCode: res.statusCode, body: parsed };
}

// 假 ctx（与 host-tool-create.test.mjs 同形态）：inject(_deps, cb) 回调收全量 scope；
// effect 按 CR-F1 语义（函数体立即执行、返回值是卸载 disposer）捕获全部回收函数。
function makeCtx({ dsh, dsBotRoster, dshHomePath } = {}) {
  const registered = [];
  const effectDisposers = [];
  const ctx = {
    inject: (_deps, cb) => {
      cb({
        webServer: null,
        tools: {
          register: (def) => {
            registered.push(def);
            return () => {
              const i = registered.indexOf(def);
              if (i >= 0) registered.splice(i, 1);
            };
          },
        },
        dsh: dsh || null,
        dsBotRoster: dsBotRoster || null,
        dshHomePath: dshHomePath || null,
      });
    },
    effect: (fn) => {
      const disposer = fn();
      if (typeof disposer === 'function') effectDisposers.push(disposer);
      return disposer;
    },
    logger: { debug: () => {}, info: () => {}, warn: () => {} },
  };
  return { ctx, registered, effectDisposers };
}
function disposeAll(effectDisposers) {
  for (const disposer of effectDisposers) {
    try { if (typeof disposer === 'function') disposer(); } catch { /* best effort */ }
  }
}
async function waitForRegistered(registered, count, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (registered.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(registered.length, count, 'host 工具注册不齐：' + registered.length + '/' + count);
}
const findTool = (registered, name) => registered.find((t) => t.name === name) || null;

function writeHostState(botList) {
  // 宿主 state.json 位于 <home>/bot/state.json（host-state.mjs HOST_STATE_RELATIVE），
  // bots 必须是字典（与宿主 state.bots 同源；readHostBotsFile 对数组一律 fail-safe 拒绝）。
  // 入参为 [{ id, name, private }] 数组，这里转成字典形态。
  const dir = tmpDir('mini-board-wiring-host-');
  fs.mkdirSync(path.join(dir, 'bot'), { recursive: true });
  const bots = {};
  for (const b of botList) bots[String(b.id)] = { id: b.id, name: b.name, private: b.private === true };
  fs.writeFileSync(path.join(dir, 'bot', 'state.json'), JSON.stringify({ version: 1, bots, rooms: {} }), 'utf8');
  return dir;
}
function writeHumanStatus(file, mode) {
  fs.writeFileSync(file, JSON.stringify({ mode, updatedAt: new Date().toISOString() }), 'utf8');
}
const waitFor = async (fn, tries = 120, delayMs = 25) => {
  for (let i = 0; i < tries; i += 1) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return null;
};
const SKIP_TOOLS = TOOLS_AVAILABLE ? false : '@deepseek-ai/dsh-tools 不在 profile，无法加载真实 defineTool';

// ---------- 1. reservation-store ----------
test('reservation-store: 无文件返回空数组；损坏/非数组抛错；写入可回读', async () => {
  const store = createReservationStore(path.join(tmpDir('mini-board-wiring-reservation-'), 'crazy-reservations.json'));
  assert.deepEqual(store.read(), []);
  const reservation = { taskId: 't_1', phase: 'reserved', spec: null, firstText: 'x' };
  await store.write([reservation]); // write 是串行异步写（tmp 原子 rename），必须 await 后再读
  assert.deepEqual(store.read(), [reservation]);
  fs.writeFileSync(store.file, '{ broken', 'utf8');
  assert.throws(() => store.read());
  fs.writeFileSync(store.file, JSON.stringify({ not: 'array' }), 'utf8');
  assert.throws(() => store.read());
});

// ---------- 2. /api/meta 服务端分配记忆 ----------
test('/api/meta 返回 lastAssignee/hostBridge；人工写入持久化；自动路径不反写', async () => {
  const dataFile = tmpDataFile('mini-board-wiring-meta-');
  const humanStatusFile = path.join(tmpDir('mini-board-wiring-human-'), 'human-status.json');
  writeHumanStatus(humanStatusFile, 'normal');
  const dshHome = writeHostState([{ id: 'bot-main', name: 'main', private: false }]);
  const { ctx, effectDisposers } = makeCtx({ dshHomePath: dshHome });
  const api = apply(ctx, { dataFile, humanStatusFile });
  try {
    const meta0 = await apiCall(api, 'GET', '/api/meta');
    assert.equal(meta0.statusCode, 200);
    assert.equal(meta0.body.lastAssignee, null);
    assert.equal(meta0.body.hostBridge.enabled, false, '未注入桥接服务时 hostBridge.enabled 必须为 false');

    // 手工新建的分配持久化独立于桥接可用性。
    const res = await apiCall(api, 'POST', '/api/tasks', { title: '手动建单记分配', roles: { owner: ['main'], rd: [], qa: [] } });
    assert.equal(res.statusCode, 201);
    const task = res.body.task;
    const saved = JSON.parse(fs.readFileSync(path.join(path.dirname(dataFile), 'last-assignee.json'), 'utf8'));
    // t_39732d30：落盘恒为 6 键；pm/tl/uat 缺席且默认 Bot 均不在名册（仅 main）→ []。
    assert.deepEqual(saved.roles, { owner: ['main'], pm: [], tl: [], rd: [], qa: [], uat: [] });

    const meta1 = await apiCall(api, 'GET', '/api/meta');
    assert.deepEqual(meta1.body.lastAssignee.roles, { owner: ['main'], pm: [], tl: [], rd: [], qa: [], uat: [] });

    // 自动路径：dispatcher 的 markTaskDoing 走 store.update，不得反写 last-assignee。
    api.store.update(task.id, { status: 'doing', groupId: 'auto-room', group: { id: 'auto-room' } });
    const meta2 = await apiCall(api, 'GET', '/api/meta');
    assert.deepEqual(meta2.body.lastAssignee.roles, { owner: ['main'], pm: [], tl: [], rd: [], qa: [], uat: [] });
  } finally {
    disposeAll(effectDisposers);
  }
});

// ---------- 3. UI 的唯一创群入口 ----------
test('UI 只走看板创群 API，桥接缺失时不会浏览器直建', () => {
  const html = renderBoardHtml({ pluginBase: '/plugins/dsh-mini-board/', botApiBase: '/api/bot', assetVersion: 'test' });
  assert.match(html, /api\(taskPath \+ '\/create-group'/);
  assert.doesNotMatch(html, /botApi\('create-room'|buildCreateRoomPayload\(/);
});

// ---------- 4. 桥接严格建群入口 ----------
test('桥接可用：严格 confirmed 推进 doing；幂等；created_unsent 禁止复建；错误码映射', async () => {
  const dataFile = tmpDataFile('mini-board-wiring-bridge-');
  const humanStatusFile = path.join(tmpDir('mini-board-wiring-human-'), 'human-status.json');
  writeHumanStatus(humanStatusFile, 'normal');
  const dshHome = writeHostState([
    { id: 'bot-owner', name: 'owner', private: false },
    { id: 'bot-rd', name: 'rd', private: false },
    { id: 'bot-qa', name: 'qa', private: false },
  ]);
  const ensureCalls = [];
  const sendCalls = [];
  const roster = {
    ensureMiniBoardRoom(spec) {
      ensureCalls.push(spec);
      assert.equal(typeof spec.taskId, 'string');
      assert.equal(typeof spec.name, 'string');
      assert.equal(typeof spec.adminId, 'string');
      assert.ok(spec.memberIds.length >= 2);
      return Promise.resolve({ status: 'created', room: { id: 'room-1', name: spec.name, memberIds: spec.memberIds, adminId: spec.adminId, notice: spec.notice } });
    },
    sendMiniBoardFirstMessage(payload) {
      sendCalls.push(payload);
      return Promise.resolve({ status: 'confirmed', groupId: payload.groupId, requestId: payload.requestId, replayed: false });
    },
  };
  const { ctx, effectDisposers } = makeCtx({ dsBotRoster: roster, dshHomePath: dshHome });
  const api = apply(ctx, { dataFile, humanStatusFile });
  try {
    assert.equal(api.bridgeAvailable(), true);

    const task = api.store.create({ title: '桥接建群', roles: { owner: ['owner'], rd: ['rd'], qa: ['qa'] } });
    const res = await apiCall(api, 'POST', '/api/tasks/' + task.id + '/create-group', {});
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.task.status, 'doing', '严格 confirmed 后任务应推进 doing');
    assert.equal(res.body.group.id, 'room-1');
    assert.equal(ensureCalls.length, 1);
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].requestId, 'mini-board:' + task.id + ':room-1');
    const fresh = api.store.get(task.id);
    assert.equal(fresh.status, 'doing');
    assert.equal(fresh.groupId, 'room-1');

    // 已有真实群：幂等返回，不重复建群。
    const again = await apiCall(api, 'POST', '/api/tasks/' + task.id + '/create-group', {});
    assert.equal(again.statusCode, 200);
    assert.equal(again.body.group.id, 'room-1');
    assert.equal(ensureCalls.length, 1);

    // 历史 created_unsent（无宿主绑定）：保留原群显式核对，禁止复建。
    // store.create 签名不含 group（任务状态仅 todo/doing/done）；历史 created_unsent
    // 群须建单后经 store.update 绑定真实群 ID。
    const legacy = api.store.create({ title: '历史未发' });
    api.store.update(legacy.id, { group: { id: 'legacy-room', status: 'created_unsent' }, groupId: 'legacy-room' });
    const legacyRes = await apiCall(api, 'POST', '/api/tasks/' + legacy.id + '/create-group', {});
    assert.equal(legacyRes.statusCode, 409);
    assert.match(legacyRes.body.error, /核对原群/);
    assert.equal(api.store.get(legacy.id).groupId, 'legacy-room');
    assert.equal(ensureCalls.length, 1);

    // 桥接错误码映射：invalid→400、conflict→409、room-gone→410、unavailable→503。
    for (const [code, expected] of [
      ['mini-board/invalid', 400],
      ['mini-board/conflict', 409],
      ['mini-board/room-gone', 410],
      ['mini-board/unavailable', 503],
      ['mini-board/unconfirmed', 503],
      ['mini-board/cancelled', 409],
    ]) {
      const errDataFile = tmpDataFile('mini-board-wiring-err-');
      const failing = {
        ...roster,
        ensureMiniBoardRoom() {
          const e = new Error(code);
          e.code = code;
          return Promise.reject(e);
        },
      };
      const inj = makeCtx({ dsBotRoster: failing, dshHomePath: dshHome });
      const api2 = apply(inj.ctx, { dataFile: errDataFile, humanStatusFile, crazyQuarantineAfter: 1 });
      try {
        const t = api2.store.create({ title: '错误映射 ' + code, roles: { owner: ['owner'], rd: ['rd'], qa: ['qa'] } });
        const r = await apiCall(api2, 'POST', '/api/tasks/' + t.id + '/create-group', {});
        assert.equal(r.statusCode, expected, code + ' 应映射为 ' + expected);
      } finally {
        disposeAll(inj.effectDisposers);
      }
    }
  } finally {
    disposeAll(effectDisposers);
  }
});

// ---------- 5. crazy 容量门禁 ----------
test('手动建群与状态写入可超过 3，自动调度在 doing 降至 2 后恢复', async () => {
  const dataFile = tmpDataFile('mini-board-wiring-gate-');
  const humanStatusFile = path.join(tmpDir('mini-board-wiring-human-'), 'human-status.json');
  writeHumanStatus(humanStatusFile, 'crazy');
  const dshHome = writeHostState([
    { id: 'bot-a', name: 'a', private: false },
    { id: 'bot-b', name: 'b', private: false },
    { id: 'bot-c', name: 'c', private: false },
    { id: 'bot-d', name: 'd', private: false },
  ]);
  const bridge = {
    ensureMiniBoardRoom(spec) { return Promise.resolve({ status: 'created', room: { id: 'room-' + spec.taskId, name: spec.name, memberIds: spec.memberIds, adminId: spec.adminId, notice: spec.notice } }); },
    sendMiniBoardFirstMessage(p) { return Promise.resolve({ status: 'confirmed', groupId: p.groupId, requestId: p.requestId, replayed: false }); },
  };
  const { ctx, registered, effectDisposers } = makeCtx({ dsBotRoster: bridge, dshHomePath: dshHome });
  const api = apply(ctx, { dataFile, humanStatusFile });
  try {
    // 先占满 3 个 doing（经桥接建群，confirmed 后释放预留）。
    for (const name of ['g1', 'g2', 'g3']) {
      const t = api.store.create({ title: name, roles: { owner: ['a'], rd: ['b'], qa: ['c'] } });
      const r = await apiCall(api, 'POST', '/api/tasks/' + t.id + '/create-group', {});
      assert.equal(r.statusCode, 200, name + ' 建群应成功');
      assert.equal(r.body.task.status, 'doing');
    }
    assert.equal(api.store.list().filter((t) => t.status === 'doing').length, 3);

    const t4 = api.store.create({ title: 'g4' });
    const patch = await apiCall(api, 'PATCH', '/api/tasks/' + t4.id, { status: 'doing' });
    assert.equal(patch.statusCode, 200);
    assert.equal(api.store.get(t4.id).status, 'doing');

    const t5 = api.store.create({ title: 'g5', roles: { owner: ['a'], rd: ['b'], qa: ['c'] } });
    const cg = await apiCall(api, 'POST', '/api/tasks/' + t5.id + '/create-group', {});
    assert.equal(cg.statusCode, 200);
    assert.equal(cg.body.task.status, 'doing');

    const created = await apiCall(api, 'POST', '/api/tasks', { title: 'g6', status: 'doing', roles: { owner: ['a'], rd: ['b'], qa: ['c'] } });
    assert.equal(created.statusCode, 201);

    if (TOOLS_AVAILABLE) {
      await waitForRegistered(registered, 4);
      const upd = findTool(registered, 'mini_board_update');
      const toolTask = api.store.create({ title: 'tool 手动改状态' });
      await upd.execute({ id: toolTask.id, status: 'doing' }, {});
      assert.equal(api.store.get(toolTask.id).status, 'doing');
    }

    const queued = api.store.create({ title: '等待调度', roles: { owner: ['a'], rd: ['b'], qa: ['c'] } });
    await api.crazyDispatcher.runOnce();
    assert.equal(api.store.get(queued.id).status, 'todo');
    const doing = api.store.list({ status: 'doing' });
    for (const task of doing.slice(2)) {
      api.store.update(task.id, { status: 'done' });
    }
    api.crazyDispatcher.wake();
    await waitFor(() => api.store.get(queued.id).status === 'doing');
    assert.equal(api.store.list({ status: 'doing' }).length, 3);
  } finally {
    disposeAll(effectDisposers);
  }
}, { skip: SKIP_TOOLS });

// ---------- 6. crazy 自动补位走桥接 ----------
test('crazy 自动补位：FIFO 取 todo 建群，strict confirmed 后 doing；预留随 confirmed 释放', async () => {
  const dataFile = tmpDataFile('mini-board-wiring-auto-');
  const humanStatusFile = path.join(tmpDir('mini-board-wiring-human-'), 'human-status.json');
  writeHumanStatus(humanStatusFile, 'normal');
  const dshHome = writeHostState([
    { id: 'bot-a', name: 'a', private: false },
    { id: 'bot-b', name: 'b', private: false },
    { id: 'bot-c', name: 'c', private: false },
  ]);
  const sendCalls = [];
  const bridge = {
    ensureMiniBoardRoom(spec) { return Promise.resolve({ status: 'created', room: { id: 'auto-' + spec.taskId, name: spec.name, memberIds: spec.memberIds, adminId: spec.adminId, notice: spec.notice } }); },
    sendMiniBoardFirstMessage(p) { sendCalls.push(p); return Promise.resolve({ status: 'confirmed', groupId: p.groupId, requestId: p.requestId, replayed: false }); },
  };
  const { ctx, effectDisposers } = makeCtx({ dsBotRoster: bridge, dshHomePath: dshHome });
  const api = apply(ctx, { dataFile, humanStatusFile });
  try {
    const task = api.store.create({ title: '自动补位任务', roles: { owner: ['a'], rd: ['b'], qa: ['c'] } });
    writeHumanStatus(humanStatusFile, 'crazy');
    api.crazyDispatcher.wake();
    const done = await waitFor(() => {
      const t = api.store.get(task.id);
      return t && t.status === 'doing' ? t : null;
    });
    assert.ok(done, 'crazy 下 todo 应被自动补位推进为 doing');
    assert.equal(done.groupId, 'auto-' + task.id);
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].requestId, 'mini-board:' + task.id + ':' + done.groupId);
    assert.match(sendCalls[0].text, /自动补位任务/);
    const reservations = await api.reservationStore.read();
    assert.deepEqual(reservations, [], 'confirmed 后预留应已释放');
  } finally {
    disposeAll(effectDisposers);
  }
});

// ---------- 7. 全触发点唤醒 + dispose ----------
test('全触发点唤醒同一 dispatcher；dispose 释放 watcher 与调度器', async () => {
  const dataFile = tmpDataFile('mini-board-wiring-wake-');
  const humanStatusFile = path.join(tmpDir('mini-board-wiring-human-'), 'human-status.json');
  writeHumanStatus(humanStatusFile, 'normal');
  const dshHome = writeHostState([
    { id: 'bot-a', name: 'a', private: false },
    { id: 'bot-b', name: 'b', private: false },
    { id: 'bot-c', name: 'c', private: false },
  ]);
  const bridge = {
    ensureMiniBoardRoom(spec) { return Promise.resolve({ status: 'created', room: { id: 'wake-' + spec.taskId, name: spec.name, memberIds: spec.memberIds, adminId: spec.adminId, notice: spec.notice } }); },
    sendMiniBoardFirstMessage(p) { return Promise.resolve({ status: 'confirmed', groupId: p.groupId, requestId: p.requestId, replayed: false }); },
  };
  const { ctx, registered, effectDisposers } = makeCtx({ dsBotRoster: bridge, dshHomePath: dshHome });
  const api = apply(ctx, { dataFile, humanStatusFile });
  try {
    assert.ok(api.crazyDispatcher && api.humanStatusWatcher, 'apply 返回 watcher/dispatcher 句柄');
    assert.ok(effectDisposers.length > 0, 'dispose effect 已注册');

    writeHumanStatus(humanStatusFile, 'crazy');
    // 触发点 1：状态切入 crazy。
    api.crazyDispatcher.wake();

    // 触发点 2：新建 todo 任务（HTTP）。
    const t1 = await apiCall(api, 'POST', '/api/tasks', { title: '唤醒任务 A', roles: { owner: ['a'], rd: ['b'], qa: ['c'] } });
    assert.equal(t1.statusCode, 201);
    const idA = t1.body.task.id;
    const autoA = await waitFor(() => {
      const t = api.store.get(idA);
      return t && t.status === 'doing' ? t : null;
    });
    assert.ok(autoA, 'POST /api/tasks 应唤醒补位');

    // 触发点 3：手动建群成功。
    const t2 = api.store.create({ title: '唤醒任务 B', roles: { owner: ['a'], rd: ['b'], qa: ['c'] } });
    const cg = await apiCall(api, 'POST', '/api/tasks/' + t2.id + '/create-group', {});
    assert.equal(cg.statusCode, 200);
    assert.equal(cg.body.task.status, 'doing');

    // 触发点 4：mini_board_create 工具（需真实 dsh-tools）。
    if (TOOLS_AVAILABLE) {
      await waitForRegistered(registered, 4);
      const createTool = findTool(registered, 'mini_board_create');
      const out = JSON.parse(await createTool.execute({ title: '唤醒任务 C', roles: { owner: ['a'], rd: ['b'], qa: ['c'] } }, {}));
      assert.ok(out.task && out.task.id, 'mini_board_create 应成功');
      const autoC = await waitFor(() => {
        const t = api.store.get(out.task.id);
        return t && t.status === 'doing' ? t : null;
      });
      assert.ok(autoC, 'mini_board_create 应唤醒补位');
    }
  } finally {
    // dispose：全部 effect disposer 执行后，watcher/dispatcher 关闭。
    disposeAll(effectDisposers);
    assert.equal(api.crazyDispatcher.isClosed(), true, 'dispose 后调度器应关闭');
  }
});

// ---------- 8. PATCH roles 记忆 ----------
test('PATCH roles 成功后持久化「上次分配」；/api/meta 可读', async () => {
  const dataFile = tmpDataFile('mini-board-wiring-roles-');
  const humanStatusFile = path.join(tmpDir('mini-board-wiring-human-'), 'human-status.json');
  writeHumanStatus(humanStatusFile, 'normal');
  const { ctx, effectDisposers } = makeCtx({});
  const api = apply(ctx, { dataFile, humanStatusFile });
  try {
    const task = api.store.create({ title: '角色 PATCH' });
    const res = await apiCall(api, 'PATCH', '/api/tasks/' + task.id, { roles: { owner: ['a'], rd: ['b'], qa: [] } });
    assert.equal(res.statusCode, 200);
    const saved = JSON.parse(fs.readFileSync(path.join(path.dirname(dataFile), 'last-assignee.json'), 'utf8'));
    // PATCH 更新路径绝不填默认；记忆快照恒为 6 键（t_39732d30）。
    assert.deepEqual(saved.roles, { owner: ['a'], pm: [], tl: [], rd: ['b'], qa: [], uat: [] });
    const meta = await apiCall(api, 'GET', '/api/meta');
    assert.deepEqual(meta.body.lastAssignee.roles, { owner: ['a'], pm: [], tl: [], rd: ['b'], qa: [], uat: [] });
  } finally {
    disposeAll(effectDisposers);
  }
});


const wiringRoles = { owner: ['Owner'], rd: ['Dev'], qa: ['QA'] };
function bridgeFixture({ mode = 'normal', roster = null, legacy = null, config = {} } = {}) {
  const dataFile = tmpDataFile('mini-board-wiring-final-');
  const humanStatusFile = path.join(path.dirname(dataFile), 'human-status.json');
  writeHumanStatus(humanStatusFile, mode);
  const dshHome = writeHostState(['Owner', 'Dev', 'QA'].map(name => ({ id: name.toLowerCase(), name })));
  const ctx = makeCtx({ dsBotRoster: roster, dsh: legacy, dshHomePath: dshHome });
  return { ...ctx, humanStatusFile, api: apply(ctx.ctx, { dataFile, humanStatusFile, ...config }) };
}

function realRoomBridge(onSend = () => {}) {
  return {
    ensureMiniBoardRoom: async (spec) => ({ status: 'created', room: { id: 'room-' + spec.taskId } }),
    sendMiniBoardFirstMessage: async (input) => {
      await onSend(input);
      return { status: 'confirmed', groupId: input.groupId, requestId: input.requestId };
    },
  };
}

test('PATCH 与宿主工具可在自动满员时重开已绑群任务', async () => {
  const { api, registered, effectDisposers } = bridgeFixture({ mode: 'crazy' });
  try {
    for (let i = 0; i < 3; i++) {
      const doing = api.store.create({ title: 'doing ' + i, status: 'doing' });
      // 占位 doing 绑真实群，避免被疯狂态孤儿回收（无真实群的 doing 才回收为 todo）。
      api.store.update(doing.id, { group: { id: 'room-' + i, status: 'created' } });
    }
    const done = api.store.create({ title: '旧任务', status: 'done' });
    api.store.update(done.id, { group: { id: 'old-room', status: 'created' } });
    const res = await apiCall(api, 'PATCH', '/api/tasks/' + done.id, { status: 'doing' });
    assert.equal(res.statusCode, 200);
    const doneByTool = api.store.create({ title: '旧任务 tool', status: 'done' });
    api.store.update(doneByTool.id, { group: { id: 'old-room-tool', status: 'created' } });
    await waitForRegistered(registered, 4);
    await findTool(registered, 'mini_board_update').execute({ id: doneByTool.id, status: 'doing' }, {});
    assert.equal(api.store.get(done.id).status, 'doing');
    assert.equal(api.store.get(doneByTool.id).status, 'doing');
    assert.equal(api.store.list({ status: 'doing' }).length, 5);
    assert.deepEqual(api.reservationStore.read(), []);
  } finally {
    disposeAll(effectDisposers);
  }
});

test('桥接缺失或无真实 ID 返回 503，禁用旧宿主直建和假群', async () => {
  let legacyCalls = 0;
  const legacy = { createGroup: async () => { legacyCalls++; return {}; } };
  for (const available of [false, true]) {
    let sends = 0;
    const roster = available ? {
      ensureMiniBoardRoom: async () => ({ status: 'created', room: {} }),
      sendMiniBoardFirstMessage: async () => { sends++; },
    } : null;
    const { api, effectDisposers } = bridgeFixture({ roster, legacy, config: { crazyQuarantineAfter: 1 } });
    try {
      const task = api.store.create({ title: '桥接缺失', roles: wiringRoles });
      const res = await apiCall(api, 'POST', '/api/tasks/' + task.id + '/create-group', {});
      assert.equal(res.statusCode, 503);
      assert.equal(res.body.code, available ? 'mini-board/unconfirmed' : 'mini-board/unavailable');
      assert.equal(api.store.get(task.id).status, 'todo');
      assert.equal(api.store.get(task.id).groupId, null);
      assert.equal(legacyCalls, 0);
      assert.equal(sends, 0);
    } finally {
      disposeAll(effectDisposers);
    }
  }
});

test('手动创建先落盘真实群、首发键及原文，直改 doing 无空规格预留', async () => {
  let api;
  let sends = 0;
  const fixture = bridgeFixture({
    roster: realRoomBridge(async input => {
      sends++;
      const [reserved] = api.reservationStore.read();
      assert.equal(reserved.phase, 'sending');
      assert.equal(reserved.source, 'manual');
      assert.equal(reserved.groupId, input.groupId);
      assert.equal(reserved.requestId, input.requestId);
      assert.equal(reserved.firstText, input.text);
      assert.equal(api.store.get(input.taskId).status, 'todo');
      await api.crazyDispatcher.runOnce();
    }),
  });
  api = fixture.api;
  try {
    const task = api.store.create({ title: '手动建群', roles: wiringRoles });
    const group = await apiCall(api, 'POST', '/api/tasks/' + task.id + '/create-group', {});
    assert.equal(group.statusCode, 200);
    assert.equal(group.body.task.status, 'doing');
    assert.equal(sends, 1);
    writeHumanStatus(fixture.humanStatusFile, 'crazy');
    const direct = api.store.create({ title: '直接移列' });
    const write = api.reservationStore.write;
    let writes = 0;
    api.reservationStore.write = list => { writes++; return write(list); };
    const res = await apiCall(api, 'PATCH', '/api/tasks/' + direct.id, { status: 'doing' });
    assert.equal(res.statusCode, 200);
    assert.equal(writes, 0);
    assert.deepEqual(api.reservationStore.read(), []);
  } finally {
    disposeAll(fixture.effectDisposers);
  }
});

test('宿主工具标 done 立即补位，首发写入真实解析的 Owner、RD、QA', async () => {
  const sent = [];
  const notices = [];
  const bridge = realRoomBridge(input => { sent.push(input); });
  const ensure = bridge.ensureMiniBoardRoom;
  bridge.ensureMiniBoardRoom = async spec => { notices.push(spec.notice); return ensure(spec); };
  const fixture = bridgeFixture({ roster: bridge });
  const { api, registered, effectDisposers } = fixture;
  try {
    await api.lastAssigneeStore.save(wiringRoles);
    const current = api.store.create({ title: '完成后释放席位', status: 'doing' });
    for (let i = 0; i < 2; i++) api.store.create({ title: 'active ' + i, status: 'doing' });
    const target = api.store.create({ title: '用记忆分配的任务' });
    await waitForRegistered(registered, 4);
    writeHumanStatus(fixture.humanStatusFile, 'crazy');
    // Disable file-driven wake so the assertion can only pass through the tool.
    api.humanStatusWatcher.close();
    await api.crazyDispatcher.runOnce();
    assert.equal(sent.length, 0);
    const output = JSON.parse(await findTool(registered, 'mini_board_update').execute({ id: current.id, status: 'done' }, {}));
    assert.equal(output.task.status, 'done');
    assert.ok(await waitFor(() => api.store.get(target.id)?.status === 'doing'));
    assert.equal(sent.length, 1);
    // t_39732d30：群目标与 notice 的分工行按 ROLE_LABELS 顺序输出 6 角色
    //（Owner -> PM -> TL -> RD -> QA -> UAT）；notice 空位显示 -，群目标空位同样渲染 -（CR 收口统一口径）。
    assert.match(sent[0].text, /Owner Owner/);
    assert.match(sent[0].text, /RD Dev/);
    assert.match(sent[0].text, /QA QA/);
    assert.match(notices[0], /Owner Owner，PM -，TL -，RD Dev，QA QA，UAT -/);
    assert.deepEqual(api.store.get(target.id).roles, { owner: ['Owner'], pm: [], tl: [], rd: ['Dev'], qa: ['QA'], uat: [] });
  } finally {
    disposeAll(effectDisposers);
  }
});

test('调度 stdout 输出限频和结构化事件，不打印首发正文或宿主错误正文', async t => {
  const logs = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk, ...args) => {
    if (typeof chunk === 'string' && chunk.startsWith('[dsh-mini-board][crazy] ')) {
      logs.push(chunk);
      return true;
    }
    return write(chunk, ...args);
  });
  const marker = 'private-first-message-marker';
  let sent = 0;
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const { api, effectDisposers } = bridgeFixture({
    config: { crazyQuarantineAfter: 1 },
    roster: realRoomBridge(async input => {
      assert.match(input.text, new RegExp(marker));
      sent++;
      clock += 100;
      throw Object.assign(new Error(input.text), { code: 'mini-board/unconfirmed' });
    }),
  });
  try {
    assert.ok(await waitFor(() => logs.find(line => /reason=not-crazy/.test(line))));
    clock += 100;
    const task = api.store.create({ title: marker, roles: wiringRoles });
    const res = await apiCall(api, 'POST', '/api/tasks/' + task.id + '/create-group', {});
    assert.equal(res.statusCode, 503);
    assert.equal(sent, 1);
    assert.ok(logs.some(line => /source=manual.*phase=reserved/.test(line)));
    assert.ok(logs.some(line => /限频，合并 [1-9]/.test(line)));
    assert.ok(logs.every(line => !line.includes(marker)));
  } finally {
    disposeAll(effectDisposers);
  }
});
