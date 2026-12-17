/**
 * 6 角色标准交付流水线契约测试（t_39732d30 L3 阶段三；codex《角色模型 3→6 契约变更单》T1~T9）。
 *
 * 覆盖：
 *  T1 默认建单：6 角色按 ROLE_KEYS 顺序填默认 Bot，assignee 回退 owner；
 *  T2 L1 显式跳过（[]/「-」/null/空串）归一 [] 且绝不被默认覆盖；
 *  T3 键存在即显式意图（双形态并集去重由 host-tool-create 合并用例锁定）；
 *  T4 名册门禁：名册外默认 Bot 留 []，不崩不塞假名；
 *  T5 历史兼容：真实 data/tasks.json 只读拷贝加载——新键 []、旧键原值、零默认回填；
 *  T6 旧 3 键 last-assignee.json：read 返回 6 键非 null；脏类型仍判 corrupt；save 恒写 6 键；
 *  T7 渲染契约：buildTaskGoal 分工行 / 页面 6 角色字段 / notice 空位 -；
 *  T8 注入镜像防漂移：last-assignee 注入函数 toString 含全部 6 角色键 + 自包含纪律；
 *  T9 疯狂调度器：6 角色解析全绿；owner 缺失 role-owner-unresolved；pm/tl/uat 空不阻断；
 *     DEFAULT_ROLE_BOTS 绝不进入调度回退链（事故红线锁定）。
 *
 * 数据隔离：HTTP/store/调度器全部落 os.tmpdir() mkdtemp；T5 对生产 data/tasks.json
 * 只读拷贝并断言前后字节不变；绝不写生产 data/ 与宿主状态文件。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  ROLE_KEYS, ROLE_LABELS, DEFAULT_ROLE_BOTS, ROLE_SKIP_TOKENS,
  normalizeRoles, applyDefaultRoles, TaskStore,
} from '../src/store.mjs';
import { apply } from '../src/index.mjs';
import { renderBoardHtml, buildTaskGoal } from '../src/ui.mjs';
import * as lastAssignee from '../src/last-assignee.mjs';
import { createLastAssigneeStore, LAST_ASSIGNEE_ROLES } from '../src/last-assignee-store.mjs';
import { createCrazyDispatcher } from '../src/crazy-dispatcher.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

// ---------- 通用工具 ----------
function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function silentLogger() {
  return { debug: () => {}, info: () => {}, warn: () => {}, log: () => {} };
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

function makeCtx(overrides = {}) {
  const ctx = {
    inject: (_deps, cb) => {
      cb({ webServer: { register: () => () => {} }, dsh: ctx.dsh, dsBotRoster: ctx.dsBotRoster });
    },
    effect: (fn) => fn(),
    logger: silentLogger(),
    ...overrides,
  };
  return ctx;
}

function makeBridge(created = []) {
  return {
    ensureMiniBoardRoom: async (spec) => {
      created.push(spec);
      return { status: 'created', room: { id: 'room-' + spec.taskId } };
    },
    sendMiniBoardFirstMessage: async (input) => ({
      status: 'confirmed', groupId: input.groupId, requestId: input.requestId,
    }),
  };
}

function writeHostState(dir, bots) {
  fs.mkdirSync(path.join(dir, 'bot'), { recursive: true });
  const file = path.join(dir, 'bot', 'state.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, bots, rooms: {} }), 'utf8');
  return file;
}

// 用临时 DSH_HOME 造宿主 state.json，名册完全确定（不依赖本机真实宿主）。
async function withHostHome(bots, fn) {
  const home = tmpDir('mini-board-six-role-home-');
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

function dataFile() {
  return path.join(tmpDir('mini-board-six-role-data-'), 'tasks.json');
}

// 含全部 6 个默认 Bot 的宿主名册（qa 用宿主真实写法 Chief）。
const DEFAULT_ROSTER_BOTS = {
  'session-antigravity': { id: 'session-antigravity', name: 'antigravity' },
  'session-codex': { id: 'session-codex', name: 'codex' },
  'session-minimax-pro': { id: 'session-minimax-pro', name: 'minimax-pro' },
  'session-minimax': { id: 'session-minimax', name: 'minimax' },
  'session-chief': { id: 'session-chief', name: 'Chief' },
  'session-kimi': { id: 'session-kimi', name: 'kimi' },
};
// 默认 Bot 全在名册内的名册（qa 默认 'chief' 命中真实名 'Chief'）。
const FULL_ROSTER = ['antigravity', 'codex', 'minimax-pro', 'minimax', 'Chief', 'kimi'];

// =====================================================================
// T1 默认建单
// =====================================================================

test('T1 默认建单（纯函数）：键双缺席 → 6 角色按 ROLE_KEYS 顺序填默认，名册门禁填真实写法', () => {
  const roles = applyDefaultRoles(undefined, FULL_ROSTER);
  assert.deepEqual(Object.keys(roles), ROLE_KEYS, '键序必须严格 ROLE_KEYS');
  assert.deepEqual(roles, {
    owner: ['antigravity'], pm: ['codex'], tl: ['minimax-pro'],
    rd: ['minimax'], qa: ['Chief'], uat: ['kimi'],
  }, 'qa 默认 chief 必须按名册真实写法 Chief 填充');
  // 名册未提供/为空 = 无门禁：直接填 DEFAULT_ROLE_BOTS 字面量（含小写 chief）。
  const literal = applyDefaultRoles({}, undefined);
  assert.deepEqual(literal, {
    owner: ['antigravity'], pm: ['codex'], tl: ['minimax-pro'],
    rd: ['minimax'], qa: ['chief'], uat: ['kimi'],
  });
  assert.deepEqual(applyDefaultRoles({}, []).qa, ['chief'], '空名册等价于无门禁');
});

test('T1 默认建单（HTTP）：POST /api/tasks 仅传 title → 6 默认角色 + assignee=antigravity', async () => {
  await withHostHome(DEFAULT_ROSTER_BOTS, async () => {
    const file = dataFile();
    const api = apply(makeCtx({ dsBotRoster: makeBridge() }), {
      dataFile: file, humanStatusFile: path.join(path.dirname(file), 'human-status.json'),
    });
    const res = mockRes();
    await api.handlePluginRequest(
      mockReq('POST', '/plugins/dsh-mini-board/api/tasks', { title: 'T1 默认建单' }), res,
    );
    assert.equal(res.statusCode, 201);
    const { task } = JSON.parse(res.body);
    assert.deepEqual(Object.keys(task.roles), ROLE_KEYS);
    assert.deepEqual(task.roles, {
      owner: ['antigravity'], pm: ['codex'], tl: ['minimax-pro'],
      rd: ['minimax'], qa: ['Chief'], uat: ['kimi'],
    });
    assert.equal(task.assignee, 'antigravity', 'assignee 回退链 assignee → roles.owner[0] 命中默认 Owner');
    // 落盘同样恒为完整 6 键（键序稳定）。
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(onDisk[0].roles), ROLE_KEYS);
  });
});

// =====================================================================
// T2 L1 显式跳过
// =====================================================================

test('T2 L1 显式跳过（纯函数）：pm:[] / tl:["-"] / rd:null / qa:"" 归一 [] 且绝不被默认覆盖', () => {
  const roles = applyDefaultRoles({ pm: [], tl: ['-'], rd: null, qa: '' }, FULL_ROSTER);
  assert.deepEqual(roles, {
    owner: ['antigravity'], pm: [], tl: [], rd: [], qa: [], uat: ['kimi'],
  }, '显式键（哪怕值是跳过记号/空值）保持 []，缺席键才填默认');
  // 「--」同样是显式跳过记号。
  const double = applyDefaultRoles({ owner: ['--'] }, FULL_ROSTER);
  assert.deepEqual(double.owner, [], '「--」必须归一为 []（显式跳过，不回填默认）');
  assert.deepEqual([...ROLE_SKIP_TOKENS].sort(), ['-', '--'], '跳过记号集合契约');
});

test('T2 L1 显式跳过（HTTP）：显式跳过的角色落库保持 []，其余填默认', async () => {
  await withHostHome(DEFAULT_ROSTER_BOTS, async () => {
    const file = dataFile();
    const api = apply(makeCtx({ dsBotRoster: makeBridge() }), {
      dataFile: file, humanStatusFile: path.join(path.dirname(file), 'human-status.json'),
    });
    const res = mockRes();
    await api.handlePluginRequest(
      mockReq('POST', '/plugins/dsh-mini-board/api/tasks', {
        title: 'T2 L1 任务',
        roles: { pm: [], tl: ['-'], rd: null, qa: '' },
      }), res,
    );
    assert.equal(res.statusCode, 201);
    const { task } = JSON.parse(res.body);
    assert.deepEqual(task.roles, {
      owner: ['antigravity'], pm: [], tl: [], rd: [], qa: [], uat: ['kimi'],
    });
    assert.equal(task.assignee, 'antigravity');
  });
});

// =====================================================================
// T3 键存在即显式意图
// =====================================================================

test('T3 键存在即显式：6 键全部显式（各种跳过形态）→ 全 []，一个默认都不填', () => {
  const all = applyDefaultRoles(
    { owner: [], pm: ['--'], tl: null, rd: '', qa: ['-'], uat: [] }, FULL_ROSTER,
  );
  assert.deepEqual(all, { owner: [], pm: [], tl: [], rd: [], qa: [], uat: [] });
  // 扁平与嵌套 roles 双形态的并集去重合并规则由 host-tool-create.test.mjs
  // 「roles 对象与扁平合并去重」用例锁定（仅双缺席才填默认），此处不重复。
});

// =====================================================================
// T4 名册门禁
// =====================================================================

test('T4 名册门禁：名册外默认 Bot 留 []，不崩不塞假名；命中按名册真实写法填充', () => {
  const roles = applyDefaultRoles(undefined, ['Chief']);
  assert.deepEqual(roles, { owner: [], pm: [], tl: [], rd: [], qa: ['Chief'], uat: [] },
    '只有 qa 默认 chief 命中名册（真实写法 Chief），其余默认 Bot 不在名册一律留 []');
  // 忽略大小写命中（宿主 findBot 同口径）：填名册里的真实写法。
  const hit = applyDefaultRoles(undefined, [{ name: 'KIMI' }]);
  assert.deepEqual(hit.uat, ['KIMI'], '大小写无关命中，填名册真实写法');
  // null / 空名册 = 无门禁（契约：未提供名册过滤时直接使用默认映射）。
  assert.deepEqual(applyDefaultRoles(undefined, null).owner, ['antigravity']);
  assert.deepEqual(applyDefaultRoles(undefined, []).owner, ['antigravity']);
});

// =====================================================================
// T5 历史数据兼容（真实 data/tasks.json 只读拷贝）
// =====================================================================

test('T5 历史兼容：真实 tasks.json 只读拷贝加载——新键 []、旧键原值、零默认回填、生产文件零改写', () => {
  const prodFile = path.join(ROOT, 'data', 'tasks.json');
  const before = fs.readFileSync(prodFile);
  const source = JSON.parse(before.toString('utf8'));
  assert.ok(Array.isArray(source) && source.length > 0, '生产任务文件必须是非空数组');

  const dir = tmpDir('mini-board-six-role-legacy-');
  const copy = path.join(dir, 'tasks.json');
  fs.copyFileSync(prodFile, copy);
  const store = new TaskStore(copy);
  assert.equal(store.tasks.length, source.length, '历史任务必须全部加载，无报错无丢失');

  const byId = new Map(store.tasks.map((t) => [t.id, t]));
  for (const raw of source) {
    const task = byId.get(raw.id);
    assert.ok(task, '任务 ' + raw.id + ' 必须被加载');
    assert.deepEqual(Object.keys(task.roles), ROLE_KEYS, '键序严格 ROLE_KEYS');
    const rawRoles = raw.roles && typeof raw.roles === 'object' && !Array.isArray(raw.roles) ? raw.roles : {};
    const expected = normalizeRoles(raw.roles || {});
    for (const key of ROLE_KEYS) {
      // 原值完整保留（含显式跳过归一），绝不回填默认 Bot。
      assert.deepEqual(task.roles[key], expected[key], key + ' 原值必须完整保留');
      // 存量数据缺键的角色必须补 []——生产 data/tasks.json 会继续被新单写入，
      // 新的六角色任务（如 pm=codex）不是历史缺键，不能硬断言为空。
      if (!Object.hasOwn(rawRoles, key)) {
        assert.deepEqual(task.roles[key], [], key + ' 缺键必须补 []（绝不回填默认 Bot）');
      }
    }
  }
  // 生产文件前后字节一致：只读拷贝，测试全程零写入。
  assert.deepEqual(fs.readFileSync(prodFile), before, '生产 data/tasks.json 不得被改写一个字节');
});

// =====================================================================
// T6 旧 3 键 last-assignee.json
// =====================================================================

test('T6 旧 3 键 last-assignee.json：read 返回 6 键非 null（缺键 []）；脏类型仍 corrupt；save 恒写 6 键', async () => {
  const file = path.join(tmpDir('mini-board-six-role-la-'), 'last-assignee.json');
  const logger = silentLogger();
  const store = createLastAssigneeStore({ dataFile: file, logger });

  // 旧 3 键记录：读取不崩溃、不返回 null 丢失已有记忆；缺失键容错 []。
  fs.writeFileSync(file, JSON.stringify({
    roles: { owner: ['antigravity'], rd: ['minimax'], qa: ['chief'] },
    updatedAt: '2026-12-16T00:00:00.000Z',
  }), 'utf8');
  const rec = store.read();
  assert.ok(rec, '旧 3 键文件必须读出非 null（缺失键 ≠ 损坏）');
  assert.deepEqual(Object.keys(rec.roles), LAST_ASSIGNEE_ROLES);
  assert.deepEqual(rec.roles, {
    owner: ['antigravity'], pm: [], tl: [], rd: ['minimax'], qa: ['chief'], uat: [],
  });

  // 脏类型零强转：存在的键含数字/对象/空白字符串元素 → 仍判 corrupt 返回 null。
  fs.writeFileSync(file, JSON.stringify({ roles: { owner: [123] }, updatedAt: 'T' }), 'utf8');
  assert.equal(store.read(), null, '数字元素必须判 corrupt');
  fs.writeFileSync(file, JSON.stringify({ roles: { qa: [{}] }, updatedAt: 'T' }), 'utf8');
  assert.equal(store.read(), null, '对象元素必须判 corrupt');
  fs.writeFileSync(file, JSON.stringify({ roles: { rd: ['   '] }, updatedAt: 'T' }), 'utf8');
  assert.equal(store.read(), null, '空白字符串元素必须判 corrupt');
  fs.writeFileSync(file, JSON.stringify({ roles: { tl: 'not-an-array' }, updatedAt: 'T' }), 'utf8');
  assert.equal(store.read(), null, '非数组值必须判 corrupt');

  // 写路径恒写全 6 键。
  const saved = await store.save({ owner: ['kimi'] });
  assert.deepEqual(Object.keys(saved.roles), LAST_ASSIGNEE_ROLES);
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(onDisk.roles), LAST_ASSIGNEE_ROLES, '落盘必须恒为完整 6 键');
  assert.deepEqual(onDisk.roles, { owner: ['kimi'], pm: [], tl: [], rd: [], qa: [], uat: [] });
});

// =====================================================================
// T7 渲染契约（buildTaskGoal / 页面表单 / notice）
// =====================================================================

test('T7 渲染：buildTaskGoal 分工行 6 标签按序、空位 -；页面含 6 组角色字段与菜单', () => {
  const goal = buildTaskGoal(
    { id: 't1', title: 'X', description: '', roles: { owner: ['Ant'], rd: ['Dev'] } }, 'Ant',
  );
  const line = goal.split('\n').find((l) => l.startsWith('分工：'));
  assert.ok(line, '目标消息必须含分工行');
  assert.ok(
    line.includes('分工：Owner Ant，PM -，TL -，RD Dev，QA -，UAT -。'),
    '分工行实际文本：' + line,
  );
  const order = ['Owner', 'PM', 'TL', 'RD', 'QA', 'UAT'].map((label) => line.indexOf(label));
  assert.ok(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])), '6 标签必须按固定顺序输出');

  const html = renderBoardHtml({});
  for (const key of ROLE_KEYS) {
    assert.ok(html.includes('id="role-' + key + '"'), '页面必须含角色字段 role-' + key);
    assert.ok(html.includes('id="menu-' + key + '"'), '页面必须含角色菜单 menu-' + key);
  }
});

test('T7 notice（HTTP 建群实测）：6 角色标签按序、空位显示 -', async () => {
  await withHostHome(DEFAULT_ROSTER_BOTS, async () => {
    const created = [];
    const file = dataFile();
    const api = apply(makeCtx({ dsBotRoster: makeBridge(created) }), {
      dataFile: file, humanStatusFile: path.join(path.dirname(file), 'human-status.json'),
    });
    const task = api.store.create({ title: 'T7 notice', roles: { owner: ['Chief'], rd: ['minimax'] } });
    const res = mockRes();
    await api.handlePluginRequest(
      mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/create-group', {}), res,
    );
    assert.equal(res.statusCode, 200);
    assert.ok(created.length >= 1, '必须经宿主桥接建群');
    const notice = String(created[0].notice || '');
    assert.ok(
      notice.includes('分工：Owner Chief，PM -，TL -，RD minimax，QA -，UAT -。'),
      'notice 实际文本：' + notice,
    );
  });
});

// =====================================================================
// T8 注入镜像防漂移
// =====================================================================

test('T8 注入防漂移：last-assignee 注入函数 toString 含全部 6 角色键且自包含；页面镜像与单一真源一致', () => {
  const BS = String.fromCharCode(92);   // 反斜杠
  const BT = String.fromCharCode(96);   // 反引号
  // 角色感知的 4 个函数：源码必须内联全部 6 个角色键（旧 3 键镜像即漂移）。
  const roleAware = ['extractLastAssigneeFromTasks', 'mergeLastAssigneeRecord', 'resolveDefaultAssignee', 'resolveDetailInitialRoles'];
  for (const name of roleAware) {
    const src = String(lastAssignee[name]);
    for (const key of ROLE_KEYS) {
      assert.ok(src.includes("'" + key + "'"), name + ' 的注入源码必须含角色键 ' + key);
    }
  }
  // 注入自包含纪律：全部 6 个导出函数禁反斜杠/反引号/插值符。
  for (const [name, fn] of Object.entries(lastAssignee)) {
    const src = String(fn);
    assert.ok(!src.includes(BS), name + ' 注入源码不得含反斜杠');
    assert.ok(!src.includes(BT), name + ' 注入源码不得含反引号');
    assert.ok(!src.includes('$' + '{'), name + ' 注入源码不得含插值符');
  }
  // 页面镜像与 store.mjs 单一真源逐字一致。
  const html = renderBoardHtml({});
  const keysMatch = /PAGE_ROLE_KEYS\s*=\s*(\[[^\]]*\])/.exec(html);
  assert.ok(keysMatch, '页面必须含 PAGE_ROLE_KEYS 镜像');
  assert.deepEqual(JSON.parse(keysMatch[1].replace(/'/g, '"')), ROLE_KEYS);
  const defMatch = /PAGE_DEFAULT_ROLE_BOTS\s*=\s*(\{[^}]*\})/.exec(html);
  assert.ok(defMatch, '页面必须含 PAGE_DEFAULT_ROLE_BOTS 镜像');
  const mirror = {};
  for (const m of defMatch[1].matchAll(/(\w+)\s*:\s*'([^']*)'/g)) mirror[m[1]] = m[2];
  assert.deepEqual(mirror, DEFAULT_ROLE_BOTS, '页面默认 Bot 镜像必须与 DEFAULT_ROLE_BOTS 一致');
  const hintMatch = /ROLE_HINT_LABELS\s*=\s*(\{[^}]*\})/.exec(html);
  assert.ok(hintMatch, '页面必须含 ROLE_HINT_LABELS 镜像');
  const hints = {};
  for (const m of hintMatch[1].matchAll(/(\w+)\s*:\s*'([^']*)'/g)) hints[m[1]] = m[2];
  assert.deepEqual(hints, ROLE_LABELS, '页面角色标签镜像必须与 ROLE_LABELS 一致');
});

// =====================================================================
// T9 疯狂调度器（resolveTaskRoles 经 runOnce 观测）
// =====================================================================

function makeHost() {
  const calls = { ensure: [], send: [] };
  const host = {
    ensureMiniBoardRoom: async (spec) => {
      calls.ensure.push(spec);
      return { status: 'created', room: { id: 'g-' + spec.taskId, name: spec.name } };
    },
    sendMiniBoardFirstMessage: async (input) => {
      calls.send.push(input);
      return { status: 'confirmed', groupId: input.groupId, requestId: input.requestId, replayed: false };
    },
  };
  return { host, calls };
}

function makeDefaultBots() {
  return [
    { id: 'b1', name: 'Zeta' },
    { id: 'b2', name: 'Eta' },
    { id: 'b3', name: 'Theta' },
    { id: 'b4', name: 'Iota' },
    { id: 'b5', name: 'Kappa' },
    { id: 'b6', name: 'Lambda' },
    { id: 'priv', name: 'Priv', private: true },
  ];
}

function makeTask(over) {
  return Object.assign({
    id: 't1', title: '任务一', description: '', status: 'todo',
    createdAt: '2026-01-01T00:00:00.000Z', roles: { owner: [], rd: [], qa: [] }, assignee: '',
  }, over || {});
}

function makeDispatcher(over) {
  const o = over || {};
  const state = {
    tasks: o.tasks || [],
    bots: o.bots || makeDefaultBots(),
    mode: o.mode === undefined ? 'crazy' : o.mode,
    store: o.store === undefined ? null : o.store,
    markDoing: [],
    events: [],
  };
  const { host, calls } = makeHost();
  const dispatcher = createCrazyDispatcher({
    humanStatus: { readStatus: () => ({ mode: state.mode, updatedAt: null, problem: null }) },
    listTasks: () => state.tasks,
    listBots: () => state.bots,
    lastAssigneeStore: state.store,
    host,
    markTaskDoing: async (info) => {
      state.markDoing.push(info);
      const t = state.tasks.find((x) => x && x.id === info.taskId);
      if (t) t.status = 'doing';
    },
    logger: silentLogger(),
    onEvent: (e) => state.events.push(e),
    schedule: () => 0,
    ...(o.dispatcherOpts || {}),
  });
  return {
    dispatcher, state, calls,
    eventsOfType: (type) => state.events.filter((e) => e.type === type),
  };
}

test('T9 调度器：6 角色全显式解析全绿——admin=Owner、memberIds 按 ROLE_KEYS 顺序、派单摘要 6 标签', async () => {
  const roles = { owner: ['Zeta'], pm: ['Eta'], tl: ['Theta'], rd: ['Iota'], qa: ['Kappa'], uat: ['Lambda'] };
  const env = makeDispatcher({ tasks: [makeTask({ id: 't1', roles })] });
  const res = await env.dispatcher.runOnce();
  assert.equal(res.admitted, 1, '6 角色显式任务必须准入');
  assert.equal(env.calls.ensure.length, 1);
  assert.equal(env.calls.ensure[0].adminId, 'b1', '群主必须是 Owner（Zeta）');
  assert.deepEqual(env.calls.ensure[0].memberIds, ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'],
    '成员必须按 ROLE_KEYS 顺序（owner→pm→tl→rd→qa→uat）');
  assert.ok(env.calls.send.length >= 1);
  const text = String(env.calls.send[0].text || '');
  assert.ok(text.includes('Owner：Zeta') && text.includes('UAT：Lambda'), '派单摘要必须含 6 角色：' + text);
  assert.ok(!text.includes('：-'), '6 角色全显式时不得出现空位 -');
});

test('T9 调度器：owner 缺失且记忆/历史全失配 → role-owner-unresolved 跳过（DEFAULT_ROLE_BOTS 不进回退链）', async () => {
  // 名册故意包含全部 6 个默认 Bot：若默认 Bot 被塞进调度回退链，本单会被自动
  // 补位拉进默认 Bot 建群（存量旧任务污染事故）。必须仍然跳过、保持 todo。
  const bots = [
    { id: 'd1', name: 'antigravity' }, { id: 'd2', name: 'codex' }, { id: 'd3', name: 'minimax-pro' },
    { id: 'd4', name: 'minimax' }, { id: 'd5', name: 'Chief' }, { id: 'd6', name: 'kimi' },
  ];
  const env = makeDispatcher({ tasks: [makeTask({ id: 'cur' })], bots, store: null });
  const res = await env.dispatcher.runOnce();
  assert.equal(res.admitted, 0);
  assert.equal(env.calls.ensure.length, 0, '绝不得用默认 Bot 建群');
  assert.ok(
    env.eventsOfType('skip').some((e) => e.taskId === 'cur' && /role-owner-unresolved/.test(e.reason)),
    '必须记录 role-owner-unresolved 跳过原因',
  );
  assert.equal(env.state.tasks[0].status, 'todo', '跳过单保持 todo');
});

test('T9 调度器：旧 3 键任务 pm/tl/uat 为空不阻断——成员 3 Bot、摘要空位显示 -', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const env = makeDispatcher({ tasks: [makeTask({ id: 't1', roles })], store: null });
  const res = await env.dispatcher.runOnce();
  assert.equal(res.admitted, 1, '旧 3 键任务不得因 6 角色契约被阻断');
  assert.deepEqual(env.calls.ensure[0].memberIds, ['b1', 'b2', 'b3'], '成员 = 旧 3 角色对应 Bot');
  const text = String(env.calls.send[0].text || '');
  assert.ok(text.includes('PM：-') && text.includes('TL：-') && text.includes('UAT：-'),
    '未解析角色空位必须显示 -：' + text);
});
