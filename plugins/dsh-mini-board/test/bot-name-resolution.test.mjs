// Bot 名对齐回归测试（2026-12-14，BUG：待办任务分配选择 chief 报「没有 chief」）。
//
// 根因链（已逐条核实）：
//  1. src/index.mjs 的 DEFAULT_BOTS 硬编码了小写 'chief'，宿主实际注册名是 'Chief'；
//  2. resolveAvailableBots() 只认宿主注入的 dsh.listBots()，但本部署无任何 provider
//     提供 'dsh' 服务（profile 全量 grep 零命中），故 /api/meta 永远退到硬编码名单；
//  3. src/ui.mjs 建群时用 bot.name === name 严格大小写比较，'chief' !== 'Chief'
//     → 抛「找不到 Bot：chief」。
//
// 修法：名册真源改为宿主 state.json 的 bots 字典（与 list_bots 同源，只读）；
// 名字匹配改为与宿主 findBot 同口径（trim + 忽略大小写），唯一命中即归一到真实名；
// 命中 0 个 / 多个仍显式报错——真正不存在的 Bot 不被静默吞掉。
//
// 数据隔离：只写 os.tmpdir() 临时目录，绝不触碰插件真实 data/tasks.json 与宿主 state.json。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';

const ROOT = path.resolve(import.meta.dirname, '..');
const { readHostBotsFile } = await import(pathToFileURL(path.join(ROOT, 'src', 'host-state.mjs')).href);
const { TaskStore } = await import(pathToFileURL(path.join(ROOT, 'src', 'store.mjs')).href);
const { renderBoardHtml, resolveBotByName } = await import(pathToFileURL(path.join(ROOT, 'src', 'ui.mjs')).href);
const { apply } = await import(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href);
const { canonicalizeBotNames, extractBotNames } = await import(pathToFileURL(path.join(ROOT, 'src', 'bot-roster.mjs')).href);
const vm = await import('node:vm');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 造一个宿主 state.json（只含 bots / rooms），模拟真实宿主名册。
function writeHostState(dir, bots) {
  fs.mkdirSync(path.join(dir, 'bot'), { recursive: true });
  const file = path.join(dir, 'bot', 'state.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, bots, rooms: {} }), 'utf8');
  return file;
}

const REAL_ROSTER = {
  'session-chief': { id: 'session-chief', name: 'Chief', role: '主力测试' },
  'session-antigravity': { id: 'session-antigravity', name: 'antigravity', role: '团队主管' },
  'session-minimax': { id: 'session-minimax', name: 'minimax', role: '主力开发' },
};

test('宿主名册：真实名是 Chief（大写），名册读取返回真实名而非小写', () => {
  const dir = tmpDir('mini-board-roster-');
  const file = writeHostState(dir, REAL_ROSTER);
  const roster = readHostBotsFile(file, () => {});
  assert.ok(roster, '名册必须可读');
  assert.deepEqual(roster.names, ['Chief', 'antigravity', 'minimax']);
  assert.ok(roster.names.includes('Chief'), '必须含真实名 Chief');
  assert.ok(!roster.names.includes('chief'), '不得出现错误的小写 chief');
});

test('宿主名册：文件缺失 / 坏 JSON / bots 非对象 → 返回 null（绝不返回空名册）', () => {
  const dir = tmpDir('mini-board-roster-bad-');
  assert.equal(readHostBotsFile(path.join(dir, 'missing.json'), () => {}), null, '文件缺失必须 null');

  const badFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badFile, '{ not json', 'utf8');
  assert.equal(readHostBotsFile(badFile, () => {}), null, '坏 JSON 必须 null');

  const noBots = path.join(dir, 'nobots.json');
  fs.writeFileSync(noBots, JSON.stringify({ version: 1, rooms: {} }), 'utf8');
  assert.equal(readHostBotsFile(noBots, () => {}), null, '缺 bots 必须 null');

  const emptyBots = path.join(dir, 'emptybots.json');
  fs.writeFileSync(emptyBots, JSON.stringify({ version: 1, bots: {}, rooms: {} }), 'utf8');
  assert.equal(readHostBotsFile(emptyBots, () => {}), null, '空 bots 必须 null（不得读成「一个 Bot 都没有」）');
});

test('宿主名册：private 标记透传（私有 Bot 仍由客户端显式拒绝）', () => {
  const dir = tmpDir('mini-board-roster-private-');
  const file = writeHostState(dir, {
    'session-chief': { id: 'session-chief', name: 'Chief' },
    'session-secret': { id: 'session-secret', name: 'secret', private: true },
  });
  const roster = readHostBotsFile(file, () => {});
  assert.equal(roster.bots.find((b) => b.name === 'secret').private, true);
  assert.equal(roster.bots.find((b) => b.name === 'Chief').private, false);
});

test('看板选人：选 chief（小写）匹配到 Chief —— 原 Bug 不再复现', () => {
  const rosterBots = [
    { id: 'session-chief', name: 'Chief' },
    { id: 'session-antigravity', name: 'antigravity' },
    { id: 'session-minimax', name: 'minimax' },
  ];
  const hit = resolveBotByName(rosterBots, 'chief');
  assert.equal(hit.canonicalName, 'Chief', '小写 chief 必须归一到真实名 Chief');
  assert.equal(hit.bot.id, 'session-chief');
  // 大写真名同样命中（不回归）
  assert.equal(resolveBotByName(rosterBots, 'Chief').canonicalName, 'Chief');
  // 大小写无关（宿主 findBot 同口径）
  assert.equal(resolveBotByName(rosterBots, 'CHIEF').canonicalName, 'Chief');
});

test('看板选人：真正不存在的 Bot 显式报错，绝不静默吞掉', () => {
  const rosterBots = [{ id: 'session-chief', name: 'Chief' }];
  assert.throws(
    () => resolveBotByName(rosterBots, '不存在的人'),
    (err) => /找不到 Bot/.test(err.message),
    '不存在的 Bot 必须显式抛错',
  );
});

test('看板选人：同名歧义显式报错，不随便挑一个', () => {
  const rosterBots = [
    { id: 'a', name: 'Chief' },
    { id: 'b', name: 'chief' },
  ];
  assert.throws(
    () => resolveBotByName(rosterBots, 'chief'),
    (err) => /有同名 Bot/.test(err.message),
    '同名歧义必须显式抛错',
  );
});

test('看板脚本保持可执行，选人校验由服务端创群入口处理', () => {
  const html = renderBoardHtml({});
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.ok(script.includes("taskPath + '/create-group'"));
  assert.doesNotMatch(script, /botApi\('create-room'/);
  const blocks = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]);
  blocks.forEach((code, i) => {
    assert.doesNotThrow(() => new vm.Script(code), 'script 块 #' + i + ' 必须是合法 JS');
  });
});

test('存量兼容：存量任务的小写 assignee 仍能被过滤下拉筛出（只读，不改数据）', () => {
  const dir = tmpDir('mini-board-store-');
  const store = new TaskStore(path.join(dir, 'tasks.json'));
  const task = store.create({ title: '存量任务', assignee: 'chief' });
  assert.equal(task.assignee, 'chief', '存量记录的 assignee 保持原样（不做破坏性改写）');
  assert.equal(store.list({ assignee: 'Chief' }).length, 1, '按真实名 Chief 过滤须能筛出存量小写记录');
  assert.equal(store.list({ assignee: 'chief' }).length, 1, '按小写 chief 过滤同样能筛出');
  assert.equal(store.list({ assignee: 'antigravity' }).length, 0, '无关 Bot 过滤必须为空');
});

// ---- 第 2 轮（2026-12-14）：codex 独立验收指出的 3 组阻断缺陷回归 ----
//
// 阻断项 1：建群成员「归一后重复」——owner=chief + assignee=Chief 时，
//           先按原字去重再归一会产出 ["Chief","minimax","Chief"]（同一个人建两次）；
// 阻断项 2：服务端直调绕过校验——传入 no-such-bot 仍返回 ready_spec 并保留无效名字；
// 阻断项 3：dsh.listBots() 返回 [{}] 时 /api/meta 返回空名册，跳过后两级回退。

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
      cb({ webServer: { register: () => () => {} }, dsh: ctx.dsh, dsBotRoster: ctx.dsBotRoster });
    },
    effect: (fn) => fn(),
    logger: { debug: () => {}, info: () => {}, warn: () => {} },
    ...overrides,
  };
  return ctx;
}

function makeBridge(created = []) {
  return {
    ensureMiniBoardRoom: async spec => {
      created.push(spec);
      return { status: 'created', room: { id: 'room-' + spec.taskId } };
    },
    sendMiniBoardFirstMessage: async input => ({
      status: 'confirmed', groupId: input.groupId, requestId: input.requestId,
    }),
  };
}

// 用临时 DSH_HOME 造一份宿主 state.json，令服务端名册完全确定（不依赖本机真实宿主）。
async function withHostHome(bots, fn) {
  const home = tmpDir('mini-board-home-');
  writeHostState(home, bots);
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    // 必须 await 到 fn 完成再恢复环境变量：否则异步用例跑到一半 DSH_HOME 就被还原，
    // 名册会悄悄回落到本机真实宿主 state.json，用例失去确定性。
    return await fn(home);
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
}

function dataFile() {
  return path.join(tmpDir('mini-board-data-'), 'tasks.json');
}

test('阻断项 1（服务端建群）：先归一再按真实身份去重，owner=chief + assignee=Chief 不重复', async () => {
  await withHostHome(REAL_ROSTER, async () => {
    const api = apply(makeCtx({ dsBotRoster: makeBridge() }), { dataFile: dataFile() });
    const task = api.store.create({
      title: '归一后重复',
      assignee: 'Chief',
      roles: { owner: ['chief'], rd: ['minimax'], qa: [] },
    });
    const res = mockRes();
    await api.handlePluginRequest(
      mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/create-group', {}),
      res,
    );
    assert.equal(res.statusCode, 200, '合法成员必须建群成功');
    const payload = JSON.parse(res.body);
    assert.deepEqual(payload.group.members, ['Chief', 'minimax'], '归一后必须去重，不得重复建同一个人');
    assert.equal(new Set(payload.group.members).size, payload.group.members.length, '成员名单不得有重复');
    assert.deepEqual(payload.group.roles.owner, ['Chief'], '角色同样归一为宿主真实名');
    assert.deepEqual(payload.group.roles.rd, ['minimax']);
  });
});

test('阻断项 2（服务端直调）：未知 Bot 必须 400 显式报错，绝不返回 ready_spec', async () => {
  await withHostHome(REAL_ROSTER, async () => {
    const api = apply(makeCtx({ dsBotRoster: makeBridge() }), { dataFile: dataFile() });
    const task = api.store.create({
      title: '未知 Bot',
      roles: { owner: ['no-such-bot'], rd: ['minimax'], qa: [] },
    });
    const res = mockRes();
    await api.handlePluginRequest(
      mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/create-group', {}),
      res,
    );
    assert.equal(res.statusCode, 400, '未知 Bot 必须显式 400');
    const payload = JSON.parse(res.body);
    assert.match(String(payload.error || ''), /找不到 Bot/, '错误信息必须明确指出找不到哪个 Bot');
    assert.notEqual(payload.group && payload.group.status, 'ready_spec', '绝不能返回 ready_spec');
    const stored = api.store.get(task.id);
    assert.ok(!stored.group, '未知 Bot 不得落盘任何群信息');
  });
});

test('阻断项 2（同名歧义）：名册里大小写冲突的同名 Bot 必须 400 显式报错', async () => {
  const conflict = {
    'session-a': { id: 'session-a', name: 'Chief' },
    'session-b': { id: 'session-b', name: 'chief' },
    'session-m': { id: 'session-m', name: 'minimax' },
  };
  await withHostHome(conflict, async () => {
    const api = apply(makeCtx({ dsBotRoster: makeBridge() }), { dataFile: dataFile() });
    const task = api.store.create({
      title: '同名歧义',
      roles: { owner: ['chief'], rd: ['minimax'], qa: [] },
    });
    const res = mockRes();
    await api.handlePluginRequest(
      mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/create-group', {}),
      res,
    );
    assert.equal(res.statusCode, 400, '同名歧义必须显式 400');
    assert.match(String(JSON.parse(res.body).error || ''), /有同名 Bot/);
  });
});

test('阻断项 3（名册解析）：dsh.listBots() 返回无效条目时不产出空名册，继续回退', async () => {
  await withHostHome(REAL_ROSTER, async () => {
    const ctx = makeCtx({ dsh: { listBots: async () => [{}] } });
    const api = apply(ctx, { dataFile: dataFile() });
    const res = mockRes();
    await api.handlePluginRequest(mockReq('GET', '/plugins/dsh-mini-board/api/meta'), res);
    assert.equal(res.statusCode, 200);
    const meta = JSON.parse(res.body);
    assert.ok(Array.isArray(meta.bots) && meta.bots.length > 0, '/api/meta 绝不能返回空名册');
    assert.deepEqual(meta.bots, ['Chief', 'antigravity', 'minimax'], '必须回退到宿主 state.json 名册');
  });
});

test('阻断项 3（兜底）：宿主名册与 dsh.listBots 都不可用时回退兜底名单（非空且含 Chief）', async () => {
  const emptyHome = tmpDir('mini-board-home-empty-');
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = emptyHome;
  try {
    const ctx = makeCtx({ dsh: { listBots: async () => [{}] } });
    const api = apply(ctx, { dataFile: dataFile() });
    const res = mockRes();
    await api.handlePluginRequest(mockReq('GET', '/plugins/dsh-mini-board/api/meta'), res);
    assert.equal(res.statusCode, 200);
    const meta = JSON.parse(res.body);
    assert.ok(meta.bots.length > 0, '兜底名册必须非空');
    assert.ok(meta.bots.includes('Chief'), '兜底名册必须含真实名 Chief');
    assert.ok(!meta.bots.includes('chief'), '兜底名册不得含错误的小写 chief');
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
});

test('阻断项 1（页面路径）：同一 Bot 的多种写法归一后只留一个成员，名单与 ID 一致', async () => {
  const pageBots = [
    { id: 'id-chief', name: 'Chief' },
    { id: 'id-minimax', name: 'minimax' },
  ];
  const { group, calls, alerts } = await createFromPage(pageBots, {
    title: '页面路径去重',
    roles: { owner: ['chief'], rd: ['minimax'], qa: ['Chief'] },
  });
  assert.deepEqual(alerts, []);
  assert.deepEqual(group.members, ['Chief', 'minimax'], '成员名单不得有重复名字');
  assert.equal(new Set(group.members).size, group.members.length);
  assert.equal(calls.length, 1, '只建一次群');
  assert.deepEqual(calls[0].memberIds, ['id-chief', 'id-minimax'], '发给宿主的 ID 列表同样去重');
  assert.deepEqual(group.roles.owner, ['Chief'], '角色归一为真实名');
  assert.deepEqual(group.roles.qa, ['Chief'], '角色同样归一');
});

test('纯函数：extractBotNames 过滤无效条目并去重；canonicalizeBotNames 归一 + 去重 + 显式报错', () => {
  assert.deepEqual(extractBotNames([{}, { name: '' }, null, '  ', 'Chief', 'Chief', { name: 'minimax' }, { id: 'codex' }]),
    ['Chief', 'minimax', 'codex'], '无效条目必须过滤，重复名必须去掉');
  assert.deepEqual(extractBotNames([]), []);
  assert.deepEqual(extractBotNames(undefined), []);

  const roster = [{ id: 'a', name: 'Chief' }, { id: 'b', name: 'minimax' }];
  assert.deepEqual(canonicalizeBotNames(roster, ['chief', 'Chief', 'minimax']), ['Chief', 'minimax'],
    '先归一再去重');
  assert.throws(() => canonicalizeBotNames(roster, ['no-such-bot']), (err) => /找不到 Bot/.test(err.message));
  assert.throws(
    () => canonicalizeBotNames([{ name: 'Chief' }, { name: 'chief' }], ['chief']),
    (err) => /有同名 Bot/.test(err.message),
  );
});

// ---- 第 2 轮收口（2026-12-14，antigravity 派单）：最后 3 处边界缺陷回归 ----
//
// 收口 1：建群失败 400 不得改写磁盘任务——旧实现 createGroupForTask 先
//         store.update(roles) 再校验，POST /create-group 传无效 owner 虽 400，
//         磁盘任务 Owner 已被覆盖；现改为校验全部通过后才首次落盘。
// 收口 2：/api/meta 与服务端建群的名册优先级必须完全一致（单一真源
//         resolveBotRoster：dsh.listBots → state.json → config.bots/DEFAULT_BOTS）；
//         旧实现 /api/meta 优先 listBots、建群优先 state.json，注入只在服务中
//         存在的 Bot 时下拉可选但建群 400。
// 收口 3：页面建群的人数上下限在归一并按唯一 Bot ID 去重**之后**校验；
//         旧实现去重前按原字名字数检查，12 个真实成员 + 1 个 chief 大小写
//         别名会被误拒为 13 人。

test('收口 1：create-group 校验失败返回 400 且磁盘任务完全未被改写（文件/Owner/内容不变）', async () => {
  await withHostHome(REAL_ROSTER, async () => {
    const file = dataFile();
    const api = apply(makeCtx({ dsBotRoster: makeBridge() }), { dataFile: file });
    const task = api.store.create({
      title: '校验失败不得落盘',
      assignee: 'Chief',
      roles: { owner: ['Chief'], rd: ['minimax'], qa: [] },
    });
    const fileBefore = fs.readFileSync(file, 'utf8');
    const res = mockRes();
    await api.handlePluginRequest(
      mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/create-group', {
        roles: { owner: ['no-such-bot'], rd: ['minimax'], qa: [] },
      }),
      res,
    );
    assert.equal(res.statusCode, 400, '未知 Bot 必须显式 400');
    assert.match(String(JSON.parse(res.body).error || ''), /找不到 Bot/);
    // 磁盘一个字节都不许变：旧实现先落盘再校验，400 返回时 Owner 已被覆盖。
    assert.equal(fs.readFileSync(file, 'utf8'), fileBefore, '校验失败时磁盘任务文件不得被改写');
    const stored = api.store.get(task.id);
    assert.deepEqual(stored.roles, { owner: ['Chief'], pm: [], tl: [], rd: ['minimax'], qa: [], uat: [] }, '内存 roles 同样不得变');
    assert.equal(stored.assignee, 'Chief', 'Owner 不得被无效名字覆盖');
    assert.ok(!stored.group, '不得落盘任何群信息');
  });
});

test('收口 2：注入 listBots() 含 only-in-service 时，/api/meta 与服务端建群一致认可', async () => {
  await withHostHome(REAL_ROSTER, async () => {
    const ctx = makeCtx({
      dsh: { listBots: async () => [
        { id: 'session-chief', name: 'Chief' },
        { id: 'session-antigravity', name: 'antigravity' },
        { id: 'session-dynamic', name: 'only-in-service' },
      ] },
      dsBotRoster: makeBridge(),
    });
    const api = apply(ctx, { dataFile: dataFile() });
    // /api/meta：单一真源优先 dsh.listBots()，必须含 only-in-service。
    const metaRes = mockRes();
    await api.handlePluginRequest(mockReq('GET', '/plugins/dsh-mini-board/api/meta'), metaRes);
    assert.equal(metaRes.statusCode, 200);
    const meta = JSON.parse(metaRes.body);
    assert.ok(meta.bots.includes('only-in-service'), '/api/meta 必须认可注入名册');
    // 建群：与 /api/meta 同一名册源——only-in-service 当 owner 必须成功，不得 400。
    const task = api.store.create({
      title: '名册一致性',
      roles: { owner: ['only-in-service'], rd: ['Chief'], qa: [] },
    });
    const res = mockRes();
    await api.handlePluginRequest(
      mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/create-group', {}),
      res,
    );
    assert.equal(res.statusCode, 200, '建群与 /api/meta 的名册必须同源，不得 400「找不到 Bot」');
    const payload = JSON.parse(res.body);
    assert.deepEqual(payload.group.roles.owner, ['only-in-service']);
    assert.ok(payload.group.members.includes('only-in-service'));
    assert.ok(payload.group.members.includes('Chief'));
  });
});

// The rendered button sends only board requests. Exercise real route and
// validation with the same ID-bearing roster used by the bridge.
async function createFromPage(bots, input) {
  const calls = [];
  const alerts = [];
  const file = dataFile();
  const api = apply(makeCtx({ dsBotRoster: makeBridge(calls), dsh: { listBots: async () => bots } }), {
    dataFile: file, humanStatusFile: path.join(path.dirname(file), 'human-status.json'),
  });
  const task = api.store.create(input);
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        value: '', innerHTML: '', textContent: '', classList: { add() {}, remove() {} },
        addEventListener() {}, setAttribute() {}, removeAttribute() {},
      });
      return elements.get(id);
    },
    querySelectorAll(selector) {
      const role = /^#menu-(\w+) /.exec(selector)?.[1];
      return (task.roles[role] || []).map(value => ({ value }));
    },
  };
  const window = {
    document, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { href: '/plugins/dsh-mini-board' }, alert: text => alerts.push(text), setInterval() {},
    async fetch(url, options = {}) {
      assert.notEqual(url, '/api/bot');
      assert.equal(options.credentials, 'same-origin');
      const res = mockRes();
      const body = options.body === undefined ? undefined : JSON.parse(options.body);
      await api.handlePluginRequest(mockReq(options.method || 'GET', url, body), res);
      return { status: res.statusCode, ok: res.statusCode < 300, json: async () => JSON.parse(res.body) };
    },
  };
  window.window = window.self = window.top = window;
  const script = renderBoardHtml({}).match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script).runInNewContext(window);
  await new Promise(setImmediate);
  window.openDetail(task.id);
  await window.createGroupFromDetail();
  return { group: api.store.get(task.id).group, calls, alerts };
}

test('收口 3：页面建群归一去重后校验人数——12 真实成员+1 大小写别名通过，13 个唯一 ID 仍报错', async () => {
  const twelve = [{ id: 'id-chief', name: 'Chief' }];
  const rdNames = [];
  for (let i = 1; i <= 11; i++) {
    const name = 'bot' + String(i).padStart(2, '0');
    rdNames.push(name);
    twelve.push({ id: 'id-' + name, name });
  }
  const accepted = await createFromPage(twelve, {
    title: '12 真实 + 1 别名', roles: { owner: ['chief', 'Chief'], rd: rdNames, qa: [] },
  });
  assert.deepEqual(accepted.alerts, []);
  assert.equal(accepted.group.members.length, 12, '12 个真实成员 + 大小写别名必须去重为 12 人并通过校验');
  assert.equal(new Set(accepted.group.members).size, 12, '成员名单不得有重复');
  assert.equal(accepted.calls.length, 1, '只建一次群');
  assert.equal(accepted.calls[0].memberIds.length, 12, '发给宿主的 ID 列表同样是 12 个');

  const thirteen = twelve.concat([{ id: 'id-bot12', name: 'bot12' }]);
  const rejected = await createFromPage(thirteen, {
    title: '13 个唯一 ID', roles: { owner: ['Chief'], rd: rdNames.concat(['bot12']), qa: [] },
  });
  assert.match(rejected.alerts[0], /2 至 12/, '13 个不同真实成员必须被 2–12 人数校验拒绝');
  assert.equal(rejected.group, null);
  assert.equal(rejected.calls.length, 0, '超员时不得调用宿主桥接');
});
