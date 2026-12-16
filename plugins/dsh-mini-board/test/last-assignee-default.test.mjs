// 「前端默认选中上次分配的人」回归测试（t_00b71691，2026-12-14）。
//
// 覆盖（对应派单验收项）：
//  1. localStorage 优先命中与写入（mergeLastAssigneeRecord / resolveDefaultAssignee 纯函数）；
//  2. 无 localStorage → 从最近任务列表回退提取（extractLastAssigneeFromTasks）；
//  3. 大小写归一到名册真实名（normalizeLastAssigneeName，与宿主 findBot 同口径）；
//  4. 失效/已删除 Bot 过滤（返回空、不抛错、不塞假值）；
//  5. 空提交不覆盖上次记忆；
//  6. 提交新建表单后 #botSelect 保持默认选中（页面级 vm 实测）；
//  7. HTML 渲染输出包含默认选中逻辑且全部内联脚本为合法 JS（不破坏 SSR/回归）。
//
// 数据隔离：只写 os.tmpdir() 临时目录，绝不触碰插件真实 data/tasks.json 与宿主 state.json。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const {
  normalizeLastAssigneeName,
  normalizeAssigneeRoleList,
  extractLastAssigneeFromTasks,
  mergeLastAssigneeRecord,
  resolveDefaultAssignee,
  resolveDetailInitialRoles,
} = await import(pathToFileURL(path.join(ROOT, 'src', 'last-assignee.mjs')).href);
const { renderBoardHtml } = await import(pathToFileURL(path.join(ROOT, 'src', 'ui.mjs')).href);
const { apply } = await import(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href);

const LAST_KEY = 'dsh_mini_board_last_assignee';
const ROSTER_NAMES = ['Chief', 'minimax', 'codex', 'antigravity'];

// 宿主名册用临时 DSH_HOME 完全确定（与 bot-name-resolution 测试同口径）。
const HOST_BOTS = {
  'session-chief': { id: 'session-chief', name: 'Chief' },
  'session-minimax': { id: 'session-minimax', name: 'minimax' },
  'session-codex': { id: 'session-codex', name: 'codex' },
  'session-antigravity': { id: 'session-antigravity', name: 'antigravity' },
};

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeHostState(dir, bots) {
  fs.mkdirSync(path.join(dir, 'bot'), { recursive: true });
  const file = path.join(dir, 'bot', 'state.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, bots, rooms: {} }), 'utf8');
  return file;
}

async function withHostHome(bots, fn) {
  const home = tmpDir('mini-board-last-home-');
  writeHostState(home, bots);
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    return await fn(home);
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
}

function makeCtx(overrides = {}) {
  const ctx = {
    inject: (_deps, cb) => {
      cb({ webServer: { register: () => () => {} }, dsh: ctx.dsh });
    },
    effect: (fn) => fn(),
    logger: { debug: () => {}, info: () => {}, warn: () => {} },
    ...overrides,
  };
  return ctx;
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

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

// ---- 纯函数：归一 / 过滤 / 兜底提取 / 合并 / 决议 ----

test('纯函数：normalizeLastAssigneeName 大小写与 trim 归一；失配返回 null 不猜测', () => {
  assert.equal(normalizeLastAssigneeName('chief', ROSTER_NAMES), 'Chief');
  assert.equal(normalizeLastAssigneeName('CHIEF', ROSTER_NAMES), 'Chief');
  assert.equal(normalizeLastAssigneeName(' minimax ', ROSTER_NAMES), 'minimax');
  assert.equal(normalizeLastAssigneeName('ghost', ROSTER_NAMES), null, '名册外的 Bot 必须返回 null，绝不猜测');
  assert.equal(normalizeLastAssigneeName('', ROSTER_NAMES), null);
  assert.equal(normalizeLastAssigneeName(null, ROSTER_NAMES), null);
  // 名册兼容 {name}/{id} 对象形态（与 bot-roster extractBotNames 同容错）
  assert.equal(normalizeLastAssigneeName('chief', [{ name: 'Chief' }, { id: 'codex' }]), 'Chief');
  assert.equal(normalizeLastAssigneeName('chief', '不是数组'), null);
});

test('纯函数：normalizeAssigneeRoleList 归一 + 按真实身份去重 + 失效过滤', () => {
  assert.deepEqual(
    normalizeAssigneeRoleList(['chief', 'Chief', 'minimax', 'ghost', ''], ROSTER_NAMES),
    ['Chief', 'minimax'],
    '大小写别名归一后只留一个，失效名被过滤',
  );
  assert.deepEqual(normalizeAssigneeRoleList([], ROSTER_NAMES), []);
  assert.deepEqual(normalizeAssigneeRoleList(undefined, ROSTER_NAMES), []);
  assert.deepEqual(normalizeAssigneeRoleList('chief', ROSTER_NAMES), [], '非数组按空处理');
});

test('纯函数：extractLastAssigneeFromTasks 按 updatedAt 倒序取最近一条有效分配', () => {
  const tasks = [
    { id: 'old', assignee: 'codex', roles: { owner: [], rd: [], qa: [] }, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'newest', assignee: '', roles: { owner: ['minimax'], rd: ['codex'], qa: [] }, createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z' },
    { id: 'middle', assignee: 'Chief', roles: { owner: ['Chief'], rd: [], qa: [] }, createdAt: '2026-12-05T00:00:00.000Z', updatedAt: '2026-12-06T00:00:00.000Z' },
  ];
  const hit = extractLastAssigneeFromTasks(tasks, ROSTER_NAMES);
  assert.equal(hit.owner, 'minimax', 'updatedAt 最新（12-12）的记录优先；assignee 为空时取 roles.owner[0]');
  assert.deepEqual(hit.rd, ['codex']);
  assert.deepEqual(hit.qa, []);
});

test('纯函数：extractLastAssigneeFromTasks 跳过分配全失效的任务，全空返回空记录', () => {
  const tasks = [
    { id: 'a', assignee: 'ghost', roles: { owner: [], rd: ['also-gone'], qa: [] }, createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' },
    { id: 'b', assignee: 'codex', roles: { owner: [], rd: [], qa: [] }, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
  ];
  const hit = extractLastAssigneeFromTasks(tasks, ROSTER_NAMES);
  assert.equal(hit.owner, 'codex', '最近任务全失效 → 继续找下一条有效记录，不报错不塞假值');
  assert.deepEqual(extractLastAssigneeFromTasks([], ROSTER_NAMES), { owner: null, owners: [], pm: [], tl: [], rd: [], qa: [], uat: [] });
  assert.deepEqual(extractLastAssigneeFromTasks(null, ROSTER_NAMES), { owner: null, owners: [], pm: [], tl: [], rd: [], qa: [], uat: [] });
  const allGhost = [{ id: 'g', assignee: 'ghost', roles: { owner: [], rd: [], qa: [] }, createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' }];
  assert.deepEqual(extractLastAssigneeFromTasks(allGhost, ROSTER_NAMES), { owner: null, owners: [], pm: [], tl: [], rd: [], qa: [], uat: [] }, '全部失效 → 全空记录');
});

test('纯函数：mergeLastAssigneeRecord 非空才覆盖，空值/失效值不覆盖旧记忆', () => {
  const saved = { owner: ['Chief'], rd: ['minimax'], qa: ['codex'] };
  // 空提交不覆盖（验收项 5）
  assert.deepEqual(
    mergeLastAssigneeRecord(saved, { owner: [], rd: [], qa: [] }, ROSTER_NAMES),
    { owner: ['Chief'], pm: [], tl: [], rd: ['minimax'], qa: ['codex'], uat: [] },
  );
  // 部分提交：只更新提交的非空角色
  assert.deepEqual(
    mergeLastAssigneeRecord(saved, { owner: ['minimax'], rd: [], qa: [] }, ROSTER_NAMES),
    { owner: ['minimax'], pm: [], tl: [], rd: ['minimax'], qa: ['codex'], uat: [] },
  );
  // 失效名字过滤后为空 → 视为留空，不覆盖
  assert.deepEqual(
    mergeLastAssigneeRecord(saved, { owner: ['ghost'], rd: [], qa: [] }, ROSTER_NAMES),
    { owner: ['Chief'], pm: [], tl: [], rd: ['minimax'], qa: ['codex'], uat: [] },
  );
  // 大小写归一后覆盖（验收项 3）
  assert.deepEqual(
    mergeLastAssigneeRecord(null, { owner: ['CHIEF'], rd: [], qa: [] }, ROSTER_NAMES),
    { owner: ['Chief'], pm: [], tl: [], rd: [], qa: [], uat: [] },
  );
  assert.deepEqual(mergeLastAssigneeRecord(null, null, ROSTER_NAMES), { owner: [], pm: [], tl: [], rd: [], qa: [], uat: [] });
});

test('纯函数：resolveDefaultAssignee 记录优先；无记录回退任务；失效记录保持未选', () => {
  const tasks = [{ id: 't', assignee: 'codex', roles: { owner: ['codex'], rd: [], qa: [] }, createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' }];
  // 1) localStorage 记录优先命中（即使与任务列表不一致，验收项 1）
  const a = resolveDefaultAssignee({ owner: ['minimax'], rd: [], qa: [] }, tasks, ROSTER_NAMES);
  assert.equal(a.owner, 'minimax', '有记录时记录优先，任务列表不参与决议');
  // 2) 无记录 → 回退最近任务（验收项 2）
  const b = resolveDefaultAssignee(null, tasks, ROSTER_NAMES);
  assert.equal(b.owner, 'codex');
  // 3) 有记录但人已不在名册 → 保持未选，不回退任务列表、不塞假值（验收项 4）
  const c = resolveDefaultAssignee({ owner: ['ghost'], rd: [], qa: [] }, tasks, ROSTER_NAMES);
  assert.equal(c.owner, null, '失效记忆必须保持未选');
  // 4) 记录大小写不一致 → 归一为宿主真实名
  const d = resolveDefaultAssignee({ owner: ['chIeF'], rd: [], qa: [] }, tasks, ROSTER_NAMES);
  assert.equal(d.owner, 'Chief');
});

test('纯函数：extractLastAssigneeFromTasks 按角色独立兜底（最新任务只有 owner 不截断 rd/qa）', () => {
  const tasks = [
    { id: 'newest', assignee: 'minimax', roles: { owner: ['minimax'], rd: [], qa: [] }, createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-13T00:00:00.000Z' },
    { id: 'older', assignee: 'Chief', roles: { owner: ['Chief'], rd: ['codex'], qa: ['antigravity'] }, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' },
  ];
  const hit = extractLastAssigneeFromTasks(tasks, ROSTER_NAMES);
  assert.equal(hit.owner, 'minimax', 'owner 取最近任务');
  assert.deepEqual(hit.owners, ['minimax']);
  assert.deepEqual(hit.rd, ['codex'], 'rd 不在第一条只有 owner 的新任务截断，继续回退到前一条任务');
  assert.deepEqual(hit.qa, ['antigravity'], 'qa 同样按角色独立兜底');
});

test('纯函数：extractLastAssigneeFromTasks owner 支持 roles.owner 多选，为空回退 assignee', () => {
  const tasks = [
    { id: 'multi', assignee: '', roles: { owner: ['minimax', 'codex', 'minimax', 'ghost'], rd: [], qa: [] }, createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' },
  ];
  const hit = extractLastAssigneeFromTasks(tasks, ROSTER_NAMES);
  assert.deepEqual(hit.owners, ['minimax', 'codex'], '多选归一去重，失效名过滤');
  assert.equal(hit.owner, 'minimax', 'owner 取多选列表第一个');
  // roles.owner 为空 → 回退 [assignee]
  const hit2 = extractLastAssigneeFromTasks([
    { id: 'a', assignee: 'Chief', roles: { owner: [], rd: [], qa: [] }, createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' },
  ], ROSTER_NAMES);
  assert.deepEqual(hit2.owners, ['Chief'], 'roles.owner 为空回退 assignee');
});

test('纯函数：resolveDefaultAssignee 按角色分别决议（saved 仅 owner / 空对象 → 其余角色回退）', () => {
  const tasks = [
    { id: 't', assignee: 'codex', roles: { owner: ['codex'], rd: ['minimax'], qa: ['Chief'] }, createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' },
  ];
  // 1) saved 仅含 owner（顶部表单只提交过 owner）→ rd/qa 按角色回退任务提取
  const a = resolveDefaultAssignee({ owner: ['Chief'] }, tasks, ROSTER_NAMES);
  assert.equal(a.owner, 'Chief');
  assert.deepEqual(a.owners, ['Chief']);
  assert.deepEqual(a.rd, ['minimax'], 'saved 缺失 rd → 按角色回退任务');
  assert.deepEqual(a.qa, ['Chief'], 'saved 缺失 qa → 按角色回退任务');
  // 2) saved 为空对象 {}（收口 Chief 注记）→ 三个角色全部回退任务
  const b = resolveDefaultAssignee({}, tasks, ROSTER_NAMES);
  assert.equal(b.owner, 'codex');
  assert.deepEqual(b.rd, ['minimax']);
  assert.deepEqual(b.qa, ['Chief']);
  // 3) saved 某角色为失效 bot → 该角色严格为空，绝不回退任务列表
  const c = resolveDefaultAssignee({ owner: ['ghost'], rd: ['gone'], qa: [] }, tasks, ROSTER_NAMES);
  assert.equal(c.owner, null, '失效 owner 记忆保持未选');
  assert.deepEqual(c.rd, [], '失效 rd 记忆严格为空，不回退任务里的 minimax');
  assert.deepEqual(c.qa, ['Chief'], 'qa 无非空原始输入 → 回退任务');
  // 4) 纯空白原始输入视为空 → 回退
  const d = resolveDefaultAssignee({ owner: ['  '], rd: [], qa: [] }, tasks, ROSTER_NAMES);
  assert.equal(d.owner, 'codex', '纯空白不算有效输入，回退任务提取');
});

test('纯函数：resolveDetailInitialRoles 四场景（预填 / 不覆盖 / 已建群 / done）', () => {
  const defaults = { owner: 'Chief', owners: ['minimax'], rd: ['codex'], qa: ['antigravity'] };
  // 1) 未建群且非 done：空角色用默认预选预填，prefilledRoles 精确标记
  const a = resolveDetailInitialRoles(
    { id: 'x', status: 'todo', roles: { owner: ['Chief'], rd: [], qa: [] } },
    defaults, ROSTER_NAMES,
  );
  assert.deepEqual(a.roles.owner, ['Chief'], '任务已有 owner → 严格保留原值');
  assert.deepEqual(a.roles.rd, ['codex'], '空 rd → 用默认预选预填');
  assert.deepEqual(a.roles.qa, ['antigravity'], '空 qa → 用默认预选预填');
  assert.deepEqual(a.prefilledRoles, ['rd', 'qa']);
  // 2) 任务已有非空角色绝不覆盖；仅空角色预填
  const b = resolveDetailInitialRoles(
    { id: 'y', status: 'doing', assignee: '', roles: { owner: [], rd: ['minimax'], qa: [] } },
    defaults, ROSTER_NAMES,
  );
  assert.deepEqual(b.roles.rd, ['minimax'], '任务非空 rd 严格保留原值，绝不被默认值覆盖');
  assert.deepEqual(b.roles.owner, ['minimax'], 'owner 空且无 assignee → 预填 defaults.owners');
  assert.deepEqual(b.prefilledRoles, ['owner', 'qa'], '只标记被预填的角色键');
  // 3) 已建群 → 严格零预填
  const c = resolveDetailInitialRoles(
    { id: 'z', status: 'doing', group: { id: 'g1', status: 'created' }, roles: { owner: ['Chief'], rd: [], qa: [] } },
    defaults, ROSTER_NAMES,
  );
  assert.deepEqual(c.roles, { owner: ['Chief'], pm: [], tl: [], rd: [], qa: [], uat: [] });
  assert.deepEqual(c.prefilledRoles, []);
  // 4) done → 严格零预填（owner 回退 assignee）
  const d = resolveDetailInitialRoles(
    { id: 'w', status: 'done', assignee: 'codex', roles: { owner: [], rd: [], qa: [] } },
    defaults, ROSTER_NAMES,
  );
  assert.deepEqual(d.roles, { owner: ['codex'], pm: [], tl: [], rd: [], qa: [], uat: [] });
  assert.deepEqual(d.prefilledRoles, []);
});

// ---- 页面级：vm 跑内联脚本 + 真实插件服务端 ----

function makeElement(initial = {}) {
  return {
    value: '',
    innerHTML: '',
    textContent: '',
    style: {},
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    classList: { add() {}, remove() {} },
    ...initial,
  };
}

// 页面测试台：真实插件服务端（apply + handlePluginRequest）+ vm 运行内联脚本。
// localStorage 记忆用 options.memory 预置；详情弹窗角色选择由 selectedRoles 控制。
async function withPageBoard(options, fn) {
  await withHostHome(HOST_BOTS, async () => {
    const api = apply(makeCtx(), { dataFile: path.join(tmpDir('mini-board-last-data-'), 'tasks.json') });
    for (const seed of options.seeds || []) api.store.create(seed);
    if (options.afterSeed) options.afterSeed(api);
    const elements = new Map();
    const selectedRoles = { owner: [], rd: [], qa: [] };
    const document = {
      getElementById(id) {
        if (!elements.has(id)) {
          elements.set(id, makeElement(id === 'detailStatus' ? { value: 'todo' } : {}));
        }
        return elements.get(id);
      },
      querySelectorAll(selector) {
        const m = /^#menu-(\w+) input/.exec(selector);
        if (!m) return [];
        return (selectedRoles[m[1]] || []).map((value) => ({ value }));
      },
    };
    const localStorage = memoryStorage();
    if (options.memory !== undefined && options.memory !== null) {
      localStorage.setItem(LAST_KEY, JSON.stringify(options.memory));
    }
    const window = {
      document,
      localStorage,
      sessionStorage: memoryStorage(),
      location: { href: '/plugins/dsh-mini-board' },
      alert: () => {},
      confirm: () => true,
      setInterval: () => 0,
      clearInterval() {},
    };
    window.window = window.self = window.top = window;
    const jsonResponse = (status, data) => ({ status, ok: status >= 200 && status < 300, json: async () => data });
    window.fetch = async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : undefined;
      const res = mockRes();
      await api.handlePluginRequest(mockReq(opts.method || 'GET', url, body), res);
      return jsonResponse(res.statusCode, JSON.parse(res.body));
    };
    const script = renderBoardHtml({}).match(/<script>([\s\S]*?)<\/script>/)[1];
    new vm.Script(script).runInNewContext(window);
    await new Promise(setImmediate);
    await fn({ window, api, elements, selectedRoles, localStorage, el: (id) => document.getElementById(id) });
  });
}

test('页面：加载后 #botSelect 默认选中 localStorage 记录的上次 Owner（记录优先）', async () => {
  await withPageBoard({
    memory: { owner: ['minimax'], rd: [], qa: [] },
    seeds: [{ title: '最近任务', assignee: 'codex', roles: { owner: ['codex'], rd: [], qa: [] } }],
  }, async ({ elements }) => {
    assert.equal(elements.get('botSelect').value, 'minimax', 'localStorage 记录优先于任务列表');
  });
});

test('页面：无 localStorage 记录 → 回退最近任务的分配人', async () => {
  await withPageBoard({
    memory: null,
    seeds: [{ title: '唯一任务', assignee: 'codex', roles: { owner: ['codex'], rd: [], qa: [] } }],
  }, async ({ elements }) => {
    assert.equal(elements.get('botSelect').value, 'codex', '无记忆时默认选中最近任务的 assignee');
  });
});

test('页面：大小写不一致的记忆归一为宿主真实名', async () => {
  await withPageBoard({
    memory: { owner: ['CHIEF'], rd: [], qa: [] },
    seeds: [],
  }, async ({ elements }) => {
    assert.equal(elements.get('botSelect').value, 'Chief', 'CHIEF 归一为真实名 Chief');
  });
});

test('页面：上次分配的人已不在名册 → 保持未选，绝不塞假默认值', async () => {
  await withPageBoard({
    memory: { owner: ['ghost'], rd: [], qa: [] },
    seeds: [],
  }, async ({ elements }) => {
    assert.equal(elements.get('botSelect').value, '', '失效记忆保持未选状态');
  });
});

test('页面：新建提交写记忆并保持默认选中；空提交不覆盖记忆', async () => {
  await withPageBoard({
    memory: { owner: ['Chief'], rd: [], qa: [] },
    seeds: [],
  }, async ({ el, localStorage, api }) => {
    const submit = el('createForm').listeners.submit;
    assert.equal(typeof submit, 'function', 'createForm 必须注册 submit 监听');

    // 1) 空提交（Owner 留空）：记忆不被覆盖，#botSelect 复位到默认选中
    el('titleInput').value = '空分配任务';
    el('botSelect').value = '';
    await submit({ preventDefault() {} });
    assert.deepEqual(
      JSON.parse(localStorage.getItem(LAST_KEY)),
      { owner: ['Chief'], rd: [], qa: [] },
      '空提交不得覆盖上次记忆（验收项 5）',
    );
    assert.equal(el('botSelect').value, 'Chief', '提交后保持默认选中，不重置回空项');
    assert.equal(el('titleInput').value, '', '标题应被清空');
    assert.equal(api.store.list({}).length, 1, '空分配任务应已创建');

    // 2) 选了 Owner 提交：记忆更新，#botSelect 保留（连续建单，验收项 6）
    el('titleInput').value = '有分配任务';
    el('descInput').value = '描述';
    el('botSelect').value = 'minimax';
    await submit({ preventDefault() {} });
    assert.deepEqual(
      JSON.parse(localStorage.getItem(LAST_KEY)),
      { owner: ['minimax'], pm: [], tl: [], rd: [], qa: [], uat: [] },
      '有效 Owner 必须写入记忆（记忆快照恒为 6 键，t_39732d30）',
    );
    assert.equal(el('botSelect').value, 'minimax', '提交后保留默认选中，方便连续建单');
    assert.equal(el('titleInput').value, '');
    assert.equal(el('descInput').value, '');
    assert.equal(api.store.list({}).length, 2);
  });
});

test('页面：详情弹窗保存人员分配更新记忆；角色全空保存不覆盖', async () => {
  await withPageBoard({
    memory: { owner: ['Chief'], rd: [], qa: [] },
    seeds: [{ title: '待分配任务', assignee: 'Chief', roles: { owner: ['Chief'], rd: [], qa: [] } }],
  }, async ({ window, elements, selectedRoles, localStorage, api }) => {
    const task = api.store.list({})[0];
    window.openDetail(task.id);
    // 非空角色覆盖记忆，空角色（qa）保留旧值
    selectedRoles.owner = ['minimax'];
    selectedRoles.rd = ['codex'];
    selectedRoles.qa = [];
    await window.saveDetail();
    assert.deepEqual(
      JSON.parse(localStorage.getItem(LAST_KEY)),
      { owner: ['minimax'], pm: [], tl: [], rd: ['codex'], qa: [], uat: [] },
      '非空角色覆盖记忆，空角色保留旧值（记忆快照恒为 6 键）',
    );

    // 角色全空保存 → 记忆不变
    selectedRoles.owner = [];
    selectedRoles.rd = [];
    selectedRoles.qa = [];
    await window.saveDetail();
    assert.deepEqual(
      JSON.parse(localStorage.getItem(LAST_KEY)),
      { owner: ['minimax'], pm: [], tl: [], rd: ['codex'], qa: [], uat: [] },
      '空保存不得覆盖记忆',
    );
    assert.ok(elements.get('detailModal').classList, '弹窗交互未破坏');
  });
});

test('页面：详情弹窗按上次分配预填空角色并显示显式提示；保存成功后提示隐藏', async () => {
  await withPageBoard({
    memory: { owner: ['Chief'], rd: ['minimax'], qa: ['codex'] },
    seeds: [{ title: '未配置RD任务', assignee: 'Chief', roles: { owner: ['Chief'], rd: [], qa: [] } }],
  }, async ({ window, elements, selectedRoles, localStorage, api }) => {
    const task = api.store.list({})[0];
    window.openDetail(task.id);
    assert.ok(elements.get('menu-owner').innerHTML.includes('value="Chief" checked'), '任务已有 owner → 保留勾选');
    assert.ok(elements.get('menu-rd').innerHTML.includes('value="minimax" checked'), '空 rd 被上次分配预填');
    assert.ok(elements.get('menu-qa').innerHTML.includes('value="codex" checked'), '空 qa 被上次分配预填');
    const hint = elements.get('detailRoleHint');
    assert.equal(hint.style.display, 'block', '存在预填时必须显示提示');
    assert.ok(hint.textContent.includes('RD、QA'), '提示须列出被预填的角色');
    assert.ok(hint.textContent.includes('保存配置'), '提示须说明生效方式');
    // 保存成功后提示立即隐藏（杜绝未保存却假装已保存）
    selectedRoles.owner = ['Chief'];
    selectedRoles.rd = ['minimax'];
    selectedRoles.qa = ['codex'];
    await window.saveDetail();
    assert.equal(hint.style.display, 'none', '保存成功后隐藏预填提示');
    assert.equal(hint.textContent, '');
    assert.deepEqual(
      JSON.parse(localStorage.getItem(LAST_KEY)),
      { owner: ['Chief'], pm: [], tl: [], rd: ['minimax'], qa: ['codex'], uat: [] },
    );
  });
});

test('页面：详情弹窗已建群/done 任务严格回显自身角色，零预填、不显示提示', async () => {
  await withPageBoard({
    memory: { owner: ['Chief'], rd: ['minimax'], qa: ['codex'] },
    seeds: [
      { title: '已完成任务', assignee: 'Chief', roles: { owner: ['Chief'], rd: [], qa: [] } },
      { title: '已建群任务', assignee: 'Chief', roles: { owner: ['Chief'], rd: [], qa: [] } },
    ],
    afterSeed: (api) => {
      const list = api.store.list({});
      api.store.update(list[0].id, { status: 'done' });
      api.store.update(list[1].id, { group: { id: 'grp-1', name: '任务群', status: 'created' } });
    },
  }, async ({ window, elements, api }) => {
    const list = api.store.list({});
    const doneTask = list.find((t) => t.status === 'done');
    const groupedTask = list.find((t) => t.group);
    assert.ok(doneTask && groupedTask, '种子任务应已置为 done / 已建群');
    // done 任务：严格回显自身角色，零预填
    window.openDetail(doneTask.id);
    assert.ok(elements.get('menu-owner').innerHTML.includes('value="Chief" checked'), 'done 任务保留自身 owner');
    assert.ok(!elements.get('menu-rd').innerHTML.includes(' checked'), 'done 任务 rd 零预填');
    assert.ok(!elements.get('menu-qa').innerHTML.includes(' checked'), 'done 任务 qa 零预填');
    assert.equal(elements.get('detailRoleHint').style.display, 'none', '零预填 → 提示隐藏');
    assert.equal(elements.get('detailRoleHint').textContent, '');
    // 已建群任务：同样严格零预填
    window.openDetail(groupedTask.id);
    assert.ok(!elements.get('menu-rd').innerHTML.includes(' checked'), '已建群任务 rd 零预填');
    assert.ok(!elements.get('menu-qa').innerHTML.includes(' checked'), '已建群任务 qa 零预填');
    assert.equal(elements.get('detailRoleHint').style.display, 'none');
  });
});

test('HTML 渲染：内联脚本含上次分配记忆全链路，且全部 script 块为合法 JS', () => {
  const html = renderBoardHtml({});
  assert.ok(html.includes('dsh_mini_board_last_assignee'), '必须含 localStorage 记忆键');
  assert.ok(html.includes('function loadLastAssigneeRecord'), '必须含记忆读取函数');
  assert.ok(html.includes('function saveLastAssigneeRecord'), '必须含记忆写入函数');
  assert.ok(html.includes('function applyDefaultAssignee'), '必须含默认选中应用函数');
  assert.ok(html.includes('const resolveDefaultAssignee = (function resolveDefaultAssignee'), '必须注入决议纯函数');
  assert.ok(html.includes('const mergeLastAssigneeRecord = (function mergeLastAssigneeRecord'), '必须注入合并纯函数');
  assert.ok(html.includes('const extractLastAssigneeFromTasks = (function extractLastAssigneeFromTasks'), '必须注入兜底提取纯函数');
  assert.ok(html.includes('const normalizeLastAssigneeName = (function normalizeLastAssigneeName'), '必须注入归一纯函数');
  assert.ok(html.includes('const normalizeAssigneeRoleList = (function normalizeAssigneeRoleList'), '必须注入角色列表纯函数');
  assert.ok(html.includes('const resolveDetailInitialRoles = (function resolveDetailInitialRoles'), '必须注入详情初始角色纯函数');
  assert.ok(html.includes('function renderDetailRoleHint'), '必须含预填提示渲染函数');
  assert.ok(html.includes('id="detailRoleHint"'), '必须含详情预填提示容器');
  const blocks = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]);
  assert.ok(blocks.length >= 1, '至少存在 1 个内联 script 块');
  blocks.forEach((code, i) => {
    assert.doesNotThrow(() => new vm.Script(code), 'script 块 #' + i + ' 必须是合法 JS（模板字面量不得吞转义）');
  });
});
