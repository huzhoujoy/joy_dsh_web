// 群生命周期闭环测试（2026-12-14，任务 t_ecebf9be）。
//
// 覆盖：done → 关联群自动移入 done 分组（PATCH / mini_board_update 双入口）、
// missing 归档同步、deleting/失败/服务缺失 → groupMovePending + 巡检补偿、
// 改回 doing/换绑清旧状态、3 天精确边界（<3d / ===3d / >3d / 缺失 / 非法 / 未来）、
// 多任务同群顺延、自动解散（deleted/missing/deferred/抛错/回写失败）、
// 巡检防重叠、7 天清理独立保护、UI pending 提示。
//
// 数据隔离：TaskStore 一律落 os.tmpdir() mkdtemp；DSH_HOME 用临时目录，
// 绝不写生产 data/tasks.json 或 ~/.dsh。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { register, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const DAY = 24 * 60 * 60 * 1000;
const THREE_DAYS = 3 * DAY;

// --- 加载真实 @deepseek-ai/dsh-tools（defineTool）：零污染钩子，缺包环境整体跳过 ---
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
const { TaskStore, hasRealGroup } = await import(pathToFileURL(path.join(ROOT, 'src', 'store.mjs')).href);
const { renderBoardHtml } = await import(pathToFileURL(path.join(ROOT, 'src', 'ui.mjs')).href);

// ---- 基础设施 ----

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function tmpDataFile() {
  return path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
}

async function withHostHome(fn) {
  const home = tmpDir('mini-board-gdl-home-');
  fs.mkdirSync(path.join(home, 'bot'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bot', 'state.json'), JSON.stringify({ bots: {}, rooms: {} }), 'utf8');
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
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

// 假 ctx：dsBotRoster 经 scope 透传（若有）；tools 服务捕获注册定义。
function makeCtx({ roster } = {}) {
  const registered = [];
  const effectDisposers = [];
  const notes = [];
  const ctx = {
    inject: (_deps, cb) => {
      cb({
        webServer: { register: () => () => {} },
        dsBotRoster: roster ?? null,
        tools: {
          register: (def) => {
            registered.push(def);
            return () => {
              const i = registered.indexOf(def);
              if (i >= 0) registered.splice(i, 1);
            };
          },
        },
      });
    },
    effect: (fn) => {
      const disposer = fn();
      if (typeof disposer === 'function') effectDisposers.push(disposer);
      return disposer;
    },
    logger: {
      debug: (m) => notes.push(['debug', m]),
      info: (m) => notes.push(['info', m]),
      warn: (m) => notes.push(['warn', m]),
    },
  };
  return { ctx, registered, effectDisposers, notes };
}

async function waitForRegistered(registered, count, { timeoutMs = 10000, notes = [] } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (registered.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (registered.length < count) {
    const debugNotes = notes.filter(([level]) => level === 'debug').map(([, m]) => m).join('; ');
    throw new Error('host 工具注册不齐：' + registered.length + '/' + count + '；debug 日志：' + (debugNotes || '无'));
  }
  return true;
}

function findTool(registered, name) {
  return registered.find((t) => t.name === name) || null;
}

const SKIP_TOOLS = TOOLS_AVAILABLE ? false : '@deepseek-ai/dsh-tools 不在 profile，无法加载真实 defineTool';

// 记录调用的 dsBotRoster 假服务。
function makeRoster(overrides = {}) {
  const calls = { getRoomState: [], moveRoomToSection: [], deleteRoomIfIdle: [] };
  const roster = {
    async getRoomState(groupId) {
      calls.getRoomState.push(groupId);
      return { status: 'present', room: { id: groupId, name: '群 ' + groupId, sectionId: null, sectionName: null, active: true } };
    },
    async moveRoomToSection(groupId, sectionName) {
      calls.moveRoomToSection.push([groupId, sectionName]);
      return { status: 'moved', room: { id: groupId, name: '群 ' + groupId, sectionId: 'sec_done', sectionName: 'done', active: true } };
    },
    async deleteRoomIfIdle(groupId) {
      calls.deleteRoomIfIdle.push(groupId);
      return { status: 'deleted', id: groupId, name: '群 ' + groupId, deletedAt: new Date().toISOString() };
    },
    ...overrides,
  };
  return { roster, calls };
}

// done 任务 + 真实群（直接落盘构造，避免走 create 的未定义分支）。
function doneTaskWithGroup(overrides = {}) {
  const now = new Date().toISOString();
  return Object.assign({
    id: 't_grp0001',
    title: '群生命周期任务',
    description: '',
    status: 'done',
    assignee: 'Chief',
    roles: { owner: ['Chief'], rd: [], qa: [] },
    group: { id: 'grp_a1', name: '任务群 A', status: 'created', url: '', members: ['Chief'], goalSent: true },
    groupId: 'grp_a1',
    source: 'ui',
    result: '已完成',
    dispatchStatus: 'idle',
    doneAt: now,
    groupSeenAt: now,
    groupArchived: false,
    createdAt: now,
    updatedAt: now,
  }, overrides);
}

function writeStore(tasks) {
  const file = path.join(tmpDir('mini-board-gdl-store-'), 'tasks.json');
  fs.writeFileSync(file, JSON.stringify(tasks, null, 2), 'utf8');
  return { file, store: new TaskStore(file) };
}

async function patchTask(api, id, body) {
  const res = mockRes();
  await api.handlePluginRequest(mockReq('PATCH', '/api/tasks/' + id, body), res);
  return res;
}

// 启动巡检是异步自跑的（apply 内触发）：轮询等待其完成（store 稳定不再变化），
// 之后测试的显式触发才能确定性地执行，断言不会跑在异步完成之前。
async function settleInitialSweep(api) {
  let last = '';
  for (let i = 0; i < 100; i += 1) {
    const snapshot = JSON.stringify(api.store.tasks);
    if (snapshot === last) return;
    last = snapshot;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ---- store 层 ----

test('hasRealGroup：无 groupId / ready_spec 不算真实群', () => {
  assert.equal(hasRealGroup({ groupId: null }), false);
  assert.equal(hasRealGroup({ groupId: '' }), false);
  assert.equal(hasRealGroup({ groupId: '  ' }), false);
  assert.equal(hasRealGroup({ groupId: 'g1', group: { id: 'g1', status: 'ready_spec' } }), false);
  assert.equal(hasRealGroup({ groupId: 'g1', group: { id: 'g1', status: 'created' } }), true);
  assert.equal(hasRealGroup({ groupId: 'g1', group: null }), true);
  assert.equal(hasRealGroup({ groupId: 'g1' }), true);
});

test('加载兼容：旧数据缺新字段 → 归一为 null/空串，不臆造', () => {
  const { store } = writeStore([doneTaskWithGroup({ groupMovePending: 'bad', groupDissolve: [1], groupArchivedConfirmedAt: 42 })]);
  const task = store.get('t_grp0001');
  assert.equal(task.groupMovePending, null);
  assert.equal(task.groupDissolve, null);
  assert.equal(task.groupArchivedConfirmedAt, '');
});

test('update()：进入 done 盖戳；离开 done 清除群同步状态', () => {
  const { store } = writeStore([doneTaskWithGroup({ status: 'doing', doneAt: '', groupMovePending: null, groupDissolve: null, groupArchivedConfirmedAt: '' })]);
  const id = 't_grp0001';
  store.markGroupMovePending(id, { groupId: 'grp_a1', code: 'x', message: 'y' });
  store.update(id, { status: 'done' });
  const doneAt = store.get(id).doneAt;
  assert.notEqual(doneAt, '');
  assert.ok(store.get(id).groupMovePending, '进入 done 不应清除待重试标记');
  store.update(id, { status: 'doing' });
  assert.equal(store.get(id).doneAt, '');
  assert.equal(store.get(id).groupMovePending, null, '离开 done 必须清除待重试标记');
  assert.equal(store.get(id).groupDissolve, null);
  assert.equal(store.get(id).groupArchivedConfirmedAt, '');
});

test('update()：换绑 groupId 清除旧群同步状态', () => {
  // 旧群用非 created 状态（真实群换绑守卫只拦 created/created_unsent → 新群）。
  const { store } = writeStore([doneTaskWithGroup({ group: { id: 'grp_a1', name: '任务群 A', status: 'dispatched_cli' } })]);
  const id = 't_grp0001';
  store.markGroupMovePending(id, { groupId: 'grp_a1', code: 'x', message: 'y' });
  store.recordGroupDissolve(id, { groupId: 'grp_a1', groupName: 'A', doneAt: store.get(id).doneAt });
  store.update(id, { groupArchivedConfirmedAt: new Date().toISOString() });
  store.update(id, { groupId: 'grp_b2', group: { id: 'grp_b2', name: '任务群 B', status: 'created' } });
  const task = store.get(id);
  assert.equal(task.groupId, 'grp_b2');
  assert.equal(task.groupMovePending, null);
  assert.equal(task.groupDissolve, null);
  assert.equal(task.groupArchivedConfirmedAt, '');
});

test('markGroupMovePending / clearGroupMovePending：落盘与清除', () => {
  const { file, store } = writeStore([doneTaskWithGroup()]);
  const id = 't_grp0001';
  store.markGroupMovePending(id, { groupId: 'grp_a1', code: 'move_failed', message: 'boom', at: '2026-12-14T00:00:00.000Z' });
  assert.equal(store.get(id).groupMovePending.code, 'move_failed');
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))[0];
  assert.equal(onDisk.groupMovePending.message, 'boom');
  store.clearGroupMovePending(id);
  assert.equal(store.get(id).groupMovePending, null);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].groupMovePending, null);
});

test('recordGroupDissolve：审计记录合并与非法时间拒绝', () => {
  const { store } = writeStore([doneTaskWithGroup()]);
  const id = 't_grp0001';
  const doneAt = store.get(id).doneAt;
  store.recordGroupDissolve(id, { groupId: 'grp_a1', groupName: '任务群 A', doneAt });
  let entry = store.get(id).groupDissolve;
  assert.equal(entry.groupId, 'grp_a1');
  assert.equal(entry.groupName, '任务群 A');
  assert.equal(entry.result, null);
  store.recordGroupDissolve(id, { groupId: 'grp_a1', groupName: '任务群 A', doneAt }, { status: 'deferred', reason: 'active' });
  entry = store.get(id).groupDissolve;
  assert.equal(entry.result.status, 'deferred');
  assert.equal(entry.reason, 'active');
  assert.throws(() => store.recordGroupDissolve(id, { groupId: 'grp_a1', doneAt: 'not-a-date' }), /可解析的时间字符串/);
  assert.throws(() => store.recordGroupDissolve(id, { groupId: '', doneAt }), /groupId/);
});

test('confirmGroupArchived：精确匹配校验 + 保留 result/doneAt + 落盘', () => {
  const { file, store } = writeStore([doneTaskWithGroup()]);
  const id = 't_grp0001';
  const current = store.get(id);
  const info = { groupId: 'grp_a1', confirmedAt: new Date().toISOString(), result: { status: 'missing' } };
  // groupId 不匹配 → 抛错
  assert.throws(() => store.confirmGroupArchived(id, { groupId: 'grp_other', doneAt: current.doneAt }, info), /groupId 不匹配/);
  // doneAt 不匹配 → 抛错
  assert.throws(() => store.confirmGroupArchived(id, { groupId: 'grp_a1', doneAt: '2020-01-01T00:00:00.000Z' }, info), /doneAt 不匹配/);
  // 非 done → 抛错
  const doing = writeStore([doneTaskWithGroup({ status: 'doing', doneAt: '' })]);
  assert.throws(() => doing.store.confirmGroupArchived('t_grp0001', { groupId: 'grp_a1', doneAt: '' }, info), /不是 done/);
  // 缺审计信息 → 抛错（显式拒绝，不静默）
  assert.throws(() => store.confirmGroupArchived(id, { groupId: 'grp_a1', doneAt: current.doneAt }), /缺少审计信息/);
  // 正常确认
  const confirmedAt = '2026-12-14T12:00:00.000Z';
  store.confirmGroupArchived(id, { groupId: 'grp_a1', doneAt: current.doneAt }, {
    groupId: 'grp_a1',
    groupName: '任务群 A',
    confirmedAt,
    result: { status: 'deleted', id: 'grp_a1', name: '任务群 A', deletedAt: confirmedAt },
  });
  const task = store.get(id);
  assert.equal(task.groupArchived, true);
  assert.equal(task.groupArchivedConfirmedAt, confirmedAt);
  assert.equal(task.groupId, 'grp_a1', '必须保留 groupId');
  assert.equal(task.doneAt, current.doneAt, '必须保留原 doneAt');
  assert.equal(task.result, '已完成', '必须保留 result');
  assert.equal(task.groupDissolve.result.status, 'deleted');
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))[0];
  assert.equal(onDisk.groupArchivedConfirmedAt, confirmedAt);
});

test('confirmGroupArchived：写盘失败 → 内存回滚并抛错', () => {
  const { store } = writeStore([doneTaskWithGroup()]);
  const id = 't_grp0001';
  const current = store.get(id);
  store._saveAtomic = () => { throw new Error('模拟磁盘错误'); };
  assert.throws(() => store.confirmGroupArchived(id, { groupId: 'grp_a1', doneAt: current.doneAt }, {
    groupId: 'grp_a1', confirmedAt: new Date().toISOString(), result: { status: 'missing' },
  }), /模拟磁盘错误/);
  const task = store.get(id);
  assert.equal(task.groupArchived, false, '写盘失败不得污染内存');
  assert.equal(task.groupArchivedConfirmedAt, '');
  assert.equal(task.groupDissolve, null);
});

test('dissolveCandidates：3 天精确边界（<3d / ===3d / >3d）', () => {
  const now = Date.now();
  const mk = (id, groupId, doneAgo) => doneTaskWithGroup({
    id, groupId,
    group: { id: groupId, name: '群 ' + groupId, status: 'created' },
    doneAt: new Date(now - doneAgo).toISOString(),
  });
  const { store } = writeStore([
    mk('t_lt3', 'grp_lt3', 2 * DAY),
    mk('t_eq3', 'grp_eq3', THREE_DAYS),
    mk('t_gt3', 'grp_gt3', THREE_DAYS + 1000),
  ]);
  const { candidates, warnings } = store.dissolveCandidates(now);
  assert.deepEqual(candidates.map((c) => c.groupId), ['grp_gt3'], '恰好 3 天不解散，严格大于才解散');
  assert.ok(warnings.some((w) => w.code === 'under-dissolve-window' && w.id === 't_lt3'));
  assert.ok(warnings.some((w) => w.code === 'under-dissolve-window' && w.id === 't_eq3'));
});

test('dissolveCandidates：doneAt 缺失 / 非法 / 未来 → 告警且不解散', () => {
  const now = Date.now();
  const { store } = writeStore([
    doneTaskWithGroup({ id: 't_missing', groupId: 'grp_m', group: { id: 'grp_m', name: 'M', status: 'created' }, doneAt: '' }),
    doneTaskWithGroup({ id: 't_invalid', groupId: 'grp_i', group: { id: 'grp_i', name: 'I', status: 'created' }, doneAt: 'not-a-date' }),
    doneTaskWithGroup({ id: 't_future', groupId: 'grp_f', group: { id: 'grp_f', name: 'F', status: 'created' }, doneAt: new Date(now + DAY).toISOString() }),
  ]);
  const { candidates, warnings } = store.dissolveCandidates(now);
  assert.deepEqual(candidates, []);
  assert.ok(warnings.some((w) => w.id === 't_missing' && w.code === 'doneAt-invalid'));
  assert.ok(warnings.some((w) => w.id === 't_invalid' && w.code === 'doneAt-invalid'));
  assert.ok(warnings.some((w) => w.id === 't_future' && w.code === 'doneAt-future'));
});

test('dissolveCandidates：多任务同群——任一未完成即顺延', () => {
  const now = Date.now();
  const old = new Date(now - 6 * DAY).toISOString();
  const { store } = writeStore([
    doneTaskWithGroup({ id: 't_a', groupId: 'grp_shared', group: { id: 'grp_shared', name: '共享群', status: 'created' }, doneAt: old }),
    doneTaskWithGroup({ id: 't_b', groupId: 'grp_shared', group: { id: 'grp_shared', name: '共享群', status: 'created' }, doneAt: old, status: 'doing', doneAt: '' }),
  ]);
  const { candidates, warnings } = store.dissolveCandidates(now);
  assert.deepEqual(candidates, [], '存在未完成引用不得解散');
  assert.ok(warnings.some((w) => w.code === 'incomplete-reference'));
});

test('dissolveCandidates：多任务同群全部 done 且都超 3 天 → 单候选', () => {
  const now = Date.now();
  const old = new Date(now - 6 * DAY).toISOString();
  const { store } = writeStore([
    doneTaskWithGroup({ id: 't_a', groupId: 'grp_shared', group: { id: 'grp_shared', name: '共享群', status: 'created' }, doneAt: old }),
    doneTaskWithGroup({ id: 't_b', groupId: 'grp_shared', group: { id: 'grp_shared', name: '共享群', status: 'created' }, doneAt: old }),
  ]);
  const { candidates } = store.dissolveCandidates(now);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].groupId, 'grp_shared');
  assert.equal(candidates[0].tasks.length, 2);
});

test('dissolveCandidates：已权威归档的组跳过；无 groupId / ready_spec 不参与', () => {
  const now = Date.now();
  const old = new Date(now - 6 * DAY).toISOString();
  const confirmed = new Date(now - DAY).toISOString();
  const { store } = writeStore([
    doneTaskWithGroup({ id: 't_conf', groupId: 'grp_conf', group: { id: 'grp_conf', name: '已归档群', status: 'created' }, doneAt: old, groupArchived: true, groupArchivedConfirmedAt: confirmed }),
    doneTaskWithGroup({ id: 't_nogrp', groupId: null, group: null, doneAt: old }),
    doneTaskWithGroup({ id: 't_spec', groupId: 'grp_spec', group: { id: 'grp_spec', name: '规格', status: 'ready_spec' }, doneAt: old }),
  ]);
  const { candidates } = store.dissolveCandidates(now);
  assert.deepEqual(candidates, []);
});

test('sweepExpiredDone：真实群任务未确认归档 → 超 7 天也保留', () => {
  const now = Date.now();
  const old = new Date(now - 8 * DAY).toISOString();
  const { store } = writeStore([
    doneTaskWithGroup({ id: 't_unconf', groupId: 'grp_u', doneAt: old }),
    doneTaskWithGroup({ id: 't_badstamp', groupId: 'grp_b', doneAt: old, groupArchived: true, groupArchivedConfirmedAt: '' }),
    doneTaskWithGroup({ id: 't_inval', groupId: 'grp_i', doneAt: old, groupArchived: true, groupArchivedConfirmedAt: 'not-a-date' }),
  ]);
  const swept = store.sweepExpiredDone(undefined, now);
  assert.deepEqual(swept.removed, []);
  assert.ok(store.get('t_unconf'));
  assert.ok(store.get('t_badstamp'));
  assert.ok(store.get('t_inval'));
});

test('sweepExpiredDone：权威确认满 7 天 → 允许清理；无群任务维持原行为', () => {
  const now = Date.now();
  const old = new Date(now - 8 * DAY).toISOString();
  const confirmed = new Date(now - 8 * DAY).toISOString();
  const { store } = writeStore([
    doneTaskWithGroup({ id: 't_conf', groupId: 'grp_c', doneAt: old, groupArchived: true, groupArchivedConfirmedAt: confirmed }),
    doneTaskWithGroup({ id: 't_nogrp', groupId: null, group: null, doneAt: old }),
  ]);
  const swept = store.sweepExpiredDone(undefined, now);
  assert.deepEqual(swept.removed.sort(), ['t_conf', 't_nogrp']);
  assert.equal(store.get('t_conf'), null);
  assert.equal(store.get('t_nogrp'), null);
});

// ---- index 层：双入口移群 ----

test('PATCH done：真实群 → moveRoomToSection(groupId, done)，groupSync synced', async () => {
  await withHostHome(async () => {
    const { roster, calls } = makeRoster();
    const { ctx } = makeCtx({ roster });
    const dataFile = tmpDataFile();
    const api = apply(ctx, { dataFile });
    const task = api.store.create({ title: '移群任务' });
    api.store.update(task.id, { groupId: 'grp_a1', group: { id: 'grp_a1', name: '任务群 A', status: 'created' } });
    const res = await patchTask(api, task.id, { status: 'done', result: '完成' });
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.task.status, 'done');
    assert.equal(payload.groupSync.status, 'synced');
    assert.deepEqual(calls.moveRoomToSection, [['grp_a1', 'done']]);
    assert.equal(api.store.get(task.id).groupMovePending, null);
  });
});

test('PATCH done：重复 done 补 result → unchanged 幂等，doneAt 不变', async () => {
  await withHostHome(async () => {
    const { roster, calls } = makeRoster({
      async moveRoomToSection() {
        calls.moveRoomToSection.push(['called']);
        return { status: 'unchanged', room: { id: 'grp_a1', sectionId: 'sec_done', sectionName: 'done', active: true } };
      },
    });
    const { ctx } = makeCtx({ roster });
    const api = apply(ctx, { dataFile: tmpDataFile() });
    const task = api.store.create({ title: '幂等任务' });
    api.store.update(task.id, { groupId: 'grp_a1', group: { id: 'grp_a1', name: 'A', status: 'created' } });
    const first = JSON.parse((await patchTask(api, task.id, { status: 'done' })).body);
    const doneAt = first.task.doneAt;
    assert.notEqual(doneAt, '');
    const second = JSON.parse((await patchTask(api, task.id, { result: '补充结论' })).body);
    assert.equal(second.task.doneAt, doneAt, '重复提交不得改 doneAt');
    // 非阻断 1（2026-12-15 第 1 轮返修）：done 且无 pending 标记的任务补写 result
    // 不再重触发移群（groupSync null，宿主移群调用保持 1 次）。
    assert.equal(second.groupSync, null);
    assert.equal(calls.moveRoomToSection.length, 1, '补写 result 不得再调宿主移群');
  });
});

test('PATCH done：宿主 missing → confirmGroupArchived 同步归档，保留 result/doneAt', async () => {
  await withHostHome(async () => {
    const { roster } = makeRoster({
      async moveRoomToSection() { return { status: 'missing' }; },
    });
    const { ctx, notes } = makeCtx({ roster });
    const api = apply(ctx, { dataFile: tmpDataFile() });
    const task = api.store.create({ title: '归档任务' });
    api.store.update(task.id, { groupId: 'grp_gone', group: { id: 'grp_gone', name: '已解散群', status: 'created' } });
    const res = await patchTask(api, task.id, { status: 'done', result: '结论保留' });
    const payload = JSON.parse(res.body);
    assert.equal(payload.groupSync.status, 'archived');
    const stored = api.store.get(task.id);
    assert.equal(stored.groupArchived, true);
    assert.notEqual(stored.groupArchivedConfirmedAt, '');
    assert.equal(stored.result, '结论保留');
    assert.notEqual(stored.doneAt, '');
    assert.equal(stored.groupId, 'grp_gone');
    assert.ok(notes.some(([level, m]) => level === 'info' && m.includes('已不存在')));
  });
});

test('PATCH done：deleting / 移群抛错 / 服务缺失 → pending + 显式日志 + groupMovePending', async () => {
  await withHostHome(async () => {
    // deleting
    const { ctx } = makeCtx({ roster: makeRoster({ async moveRoomToSection() { return { status: 'deleting' }; } }).roster });
    const api = apply(ctx, { dataFile: tmpDataFile() });
    const t1 = api.store.create({ title: '解散中' });
    api.store.update(t1.id, { groupId: 'grp_d', group: { id: 'grp_d', name: 'D', status: 'created' } });
    const r1 = JSON.parse((await patchTask(api, t1.id, { status: 'done' })).body);
    assert.equal(r1.groupSync.status, 'pending');
    assert.equal(r1.groupSync.code, 'deleting');
    assert.equal(r1.task.status, 'done', '移群失败必须保留 done');
    assert.equal(api.store.get(t1.id).groupMovePending.code, 'deleting');

    // 抛错
    const { ctx: ctx2, notes } = makeCtx({ roster: makeRoster({ async moveRoomToSection() { throw new Error('宿主写租约丢失'); } }).roster });
    const api2 = apply(ctx2, { dataFile: tmpDataFile() });
    const t2 = api2.store.create({ title: '抛错' });
    api2.store.update(t2.id, { groupId: 'grp_e', group: { id: 'grp_e', name: 'E', status: 'created' } });
    const r2 = JSON.parse((await patchTask(api2, t2.id, { status: 'done' })).body);
    assert.equal(r2.groupSync.status, 'pending');
    assert.equal(r2.groupSync.code, 'move_failed');
    assert.match(r2.groupSync.message, /宿主写租约丢失/);
    assert.ok(notes.some(([level, m]) => level === 'warn' && m.includes('移群待重试')));

    // 服务缺失
    const { ctx: ctx3 } = makeCtx({ roster: null });
    const api3 = apply(ctx3, { dataFile: tmpDataFile() });
    const t3 = api3.store.create({ title: '无服务' });
    api3.store.update(t3.id, { groupId: 'grp_f', group: { id: 'grp_f', name: 'F', status: 'created' } });
    const r3 = JSON.parse((await patchTask(api3, t3.id, { status: 'done' })).body);
    assert.equal(r3.groupSync.status, 'pending');
    assert.equal(r3.groupSync.code, 'roster_unavailable');
    assert.equal(api3.store.get(t3.id).groupMovePending.code, 'roster_unavailable');
  });
});

test('dsBotRoster 方法不齐 → 视为不可用，绝不假成功', async () => {
  await withHostHome(async () => {
    const partial = { getRoomState: async () => ({ status: 'missing' }) };
    const { ctx, notes } = makeCtx({ roster: partial });
    const api = apply(ctx, { dataFile: tmpDataFile() });
    const task = api.store.create({ title: '半残服务' });
    api.store.update(task.id, { groupId: 'grp_p', group: { id: 'grp_p', name: 'P', status: 'created' } });
    const payload = JSON.parse((await patchTask(api, task.id, { status: 'done' })).body);
    assert.equal(payload.groupSync.status, 'pending');
    assert.equal(payload.groupSync.code, 'roster_unavailable');
    assert.ok(notes.some(([level, m]) => level === 'warn' && m.includes('缺少必要方法')));
  });
});

test('无 groupId / ready_spec：done 不触发任何宿主调用', async () => {
  await withHostHome(async () => {
    const { roster, calls } = makeRoster();
    const { ctx } = makeCtx({ roster });
    const api = apply(ctx, { dataFile: tmpDataFile() });
    const t1 = api.store.create({ title: '无群任务' });
    const r1 = JSON.parse((await patchTask(api, t1.id, { status: 'done' })).body);
    assert.equal(r1.groupSync, null);
    const t2 = api.store.create({ title: '规格任务' });
    api.store.update(t2.id, { groupId: 'grp_spec', group: { id: 'grp_spec', name: '规格', status: 'ready_spec' } });
    const r2 = JSON.parse((await patchTask(api, t2.id, { status: 'done' })).body);
    assert.equal(r2.groupSync, null);
    assert.deepEqual(calls.moveRoomToSection, [], '不得调用宿主移群');
  });
});

test('PATCH 改回 doing：不清除但也不再移群；再次 done 重新移群', async () => {
  await withHostHome(async () => {
    const { roster, calls } = makeRoster();
    const { ctx } = makeCtx({ roster });
    const api = apply(ctx, { dataFile: tmpDataFile() });
    const task = api.store.create({ title: '回退任务' });
    api.store.update(task.id, { groupId: 'grp_a1', group: { id: 'grp_a1', name: 'A', status: 'created' } });
    await patchTask(api, task.id, { status: 'done' });
    await patchTask(api, task.id, { status: 'doing' });
    assert.equal(calls.moveRoomToSection.length, 1, 'doing 不得再调移群');
    await patchTask(api, task.id, { status: 'done' });
    assert.equal(calls.moveRoomToSection.length, 2, '再次 done 重新移群');
  });
});

test('mini_board_update 双入口：done → 移群同步', { skip: SKIP_TOOLS }, async () => {
  await withHostHome(async () => {
    const { roster, calls } = makeRoster();
    const { ctx, registered } = makeCtx({ roster });
    const api = apply(ctx, { dataFile: tmpDataFile() });
    await waitForRegistered(registered, 3);
    const update = findTool(registered, 'mini_board_update');
    const task = api.store.create({ title: '工具回写' });
    api.store.update(task.id, { groupId: 'grp_a1', group: { id: 'grp_a1', name: 'A', status: 'created' } });
    const out = JSON.parse(await update.execute({ id: task.id, status: 'done', result: '工具结论' }, {}));
    assert.equal(out.task.status, 'done');
    assert.equal(out.groupSync.status, 'synced');
    assert.deepEqual(calls.moveRoomToSection, [['grp_a1', 'done']]);
    assert.equal(api.store.get(task.id).result, '工具结论');
  });
});

test('mini_board_update：not found 语义不变', { skip: SKIP_TOOLS }, async () => {
  await withHostHome(async () => {
    const { ctx, registered } = makeCtx({});
    const api = apply(ctx, { dataFile: tmpDataFile() });
    await waitForRegistered(registered, 3);
    const update = findTool(registered, 'mini_board_update');
    const out = JSON.parse(await update.execute({ id: 't_nope0001', status: 'done' }, {}));
    assert.equal(out.error, 'task not found: t_nope0001');
  });
});

// ---- 巡检 ----

test('巡检：重试 groupMovePending → moved 清标记；服务缺失不动', async () => {
  await withHostHome(async () => {
    const { roster, calls } = makeRoster();
    const { ctx } = makeCtx({ roster });
    const api = apply(ctx, { dataFile: tmpDataFile() });
    const task = api.store.create({ title: '待重试' });
    api.store.update(task.id, { groupId: 'grp_r', group: { id: 'grp_r', name: 'R', status: 'created' }, status: 'done' });
    api.store.markGroupMovePending(task.id, { groupId: 'grp_r', code: 'move_failed', message: 'x' });
    await api.runMaintenanceSweep();
    assert.deepEqual(calls.moveRoomToSection, [['grp_r', 'done']]);
    assert.equal(api.store.get(task.id).groupMovePending, null);
  });
});

test('巡检：pending 任务移群 missing → 归档确认', async () => {
  await withHostHome(async () => {
    const { roster } = makeRoster({ async moveRoomToSection() { return { status: 'missing' }; } });
    const { ctx } = makeCtx({ roster });
    const api = apply(ctx, { dataFile: tmpDataFile() });
    const task = api.store.create({ title: '待重试归档' });
    api.store.update(task.id, { groupId: 'grp_m', group: { id: 'grp_m', name: 'M', status: 'created' }, status: 'done' });
    api.store.markGroupMovePending(task.id, { groupId: 'grp_m', code: 'deleting', message: 'x' });
    await api.runMaintenanceSweep();
    const stored = api.store.get(task.id);
    assert.equal(stored.groupArchived, true);
    assert.equal(stored.groupMovePending, null);
  });
});

test('巡检：超 3 天候选 → deleteRoomIfIdle deleted → 全部引用权威归档', async () => {
  await withHostHome(async () => {
    const now = Date.now();
    const old = new Date(now - 6 * DAY).toISOString();
    const { roster, calls } = makeRoster();
    const { ctx, notes } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([
      doneTaskWithGroup({ id: 't_x1', groupId: 'grp_old', group: { id: 'grp_old', name: '老群', status: 'created' }, doneAt: old }),
      doneTaskWithGroup({ id: 't_x2', groupId: 'grp_old', group: { id: 'grp_old', name: '老群', status: 'created' }, doneAt: old }),
    ], null, 2));
    const api = apply(ctx, { dataFile: file });
    await settleInitialSweep(api);
    assert.deepEqual(calls.deleteRoomIfIdle, ['grp_old']);
    for (const id of ['t_x1', 't_x2']) {
      const task = api.store.get(id);
      assert.equal(task.groupArchived, true, id + ' 必须权威归档');
      assert.notEqual(task.groupArchivedConfirmedAt, '');
      assert.equal(task.groupDissolve.result.status, 'deleted');
    }
    assert.ok(notes.some(([level, m]) => level === 'info' && m.includes('已解散超过 3 天')));
  });
});

test('巡检：deferred(active) → 保留待下轮；抛错 → 不吞错有日志', async () => {
  await withHostHome(async () => {
    const now = Date.now();
    const old = new Date(now - 6 * DAY).toISOString();
    // deferred：roster 在 apply 前就位，启动轮巡检即呈现 deferred 行为。
    const deferred = makeRoster({ async deleteRoomIfIdle() { return { status: 'deferred', reason: 'active' }; } });
    const { ctx } = makeCtx({ roster: deferred.roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([doneTaskWithGroup({ id: 't_y1', groupId: 'grp_a1', group: { id: 'grp_a1', name: 'Y', status: 'created' }, doneAt: old })], null, 2));
    const api = apply(ctx, { dataFile: file });
    await settleInitialSweep(api);
    assert.equal(api.store.get('t_y1').groupArchived, false, 'deferred 不得归档');
    assert.equal(api.store.get('t_y1').groupDissolve.result.reason, 'active', 'deferred 原因必须进审计');
    // 抛错：同样在 apply 前注入故障。
    const throwing = makeRoster({ async deleteRoomIfIdle() { throw new Error('宿主落盘失败'); } });
    const { ctx: ctx2, notes } = makeCtx({ roster: throwing.roster });
    const file2 = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file2, JSON.stringify([doneTaskWithGroup({ id: 't_y2', groupId: 'grp_a1', group: { id: 'grp_a1', name: 'Y2', status: 'created' }, doneAt: old })], null, 2));
    const api2 = apply(ctx2, { dataFile: file2 });
    await settleInitialSweep(api2);
    assert.equal(api2.store.get('t_y2').groupArchived, false);
    assert.ok(notes.some(([level, m]) => level === 'warn' && m.includes('解散群失败') && m.includes('宿主落盘失败')));
  });
});

test('巡检：归档回写失败（expected 不匹配）→ 显式日志，不静默', async () => {
  await withHostHome(async () => {
    const now = Date.now();
    const old = new Date(now - 6 * DAY).toISOString();
    const { roster } = makeRoster();
    const { ctx, notes } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([doneTaskWithGroup({ id: 't_z1', groupId: 'grp_a1', group: { id: 'grp_a1', name: 'Z', status: 'created' }, doneAt: old })], null, 2));
    const api = apply(ctx, { dataFile: file });
    // 只让归档确认回写（confirmGroupArchived）落盘失败：初始解散审计正常写盘，
    // 启动轮巡检走到回写阶段才抛错 → 必须显式记日志，绝不静默。
    const originalConfirm = api.store.confirmGroupArchived.bind(api.store);
    api.store.confirmGroupArchived = (id, expected, info) => {
      api.store._saveAtomic = () => { throw new Error('模拟磁盘错误'); };
      try {
        return originalConfirm(id, expected, info);
      } finally {
        delete api.store._saveAtomic;
      }
    };
    await settleInitialSweep(api);
    assert.ok(notes.some(([level, m]) => level === 'warn' && m.includes('归档确认回写失败') && m.includes('模拟磁盘错误')), '回写失败必须显式日志：' + notes.map(([, m]) => m).join('|'));
    assert.equal(api.store.get('t_z1').groupArchived, false, '回写失败不得置归档');
  });
});

test('巡检：防重叠——并发触发只跑一轮', async () => {
  await withHostHome(async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const slow = makeRoster({
      async moveRoomToSection() {
        await gate;
        return { status: 'moved', room: { id: 'grp_o', sectionId: 's', sectionName: 'done', active: true } };
      },
    });
    const { ctx } = makeCtx({ roster: slow.roster });
    const api = apply(ctx, { dataFile: tmpDataFile() });
    const task = api.store.create({ title: '防重叠' });
    api.store.update(task.id, { groupId: 'grp_o', group: { id: 'grp_o', name: 'O', status: 'created' }, status: 'done' });
    api.store.markGroupMovePending(task.id, { groupId: 'grp_o', code: 'x', message: 'y' });
    const first = api.runMaintenanceSweep();
    const second = api.runMaintenanceSweep();
    release();
    await Promise.all([first, second]);
    assert.equal(api.store.get(task.id).groupMovePending, null, '第一轮必须完成重试');
  });
});

test('巡检：单任务错误隔离——一个任务抛错不影响其他任务处理', async () => {
  await withHostHome(async () => {
    const { roster } = makeRoster({
      async moveRoomToSection(groupId) {
        if (groupId === 'grp_bad') throw new Error('坏群');
        return { status: 'moved', room: { id: groupId, sectionId: 's', sectionName: 'done', active: true } };
      },
    });
    const { ctx, notes } = makeCtx({ roster });
    const api = apply(ctx, { dataFile: tmpDataFile() });
    const t1 = api.store.create({ title: '坏任务' });
    api.store.update(t1.id, { groupId: 'grp_bad', group: { id: 'grp_bad', name: 'B', status: 'created' }, status: 'done' });
    api.store.markGroupMovePending(t1.id, { groupId: 'grp_bad', code: 'x', message: 'y' });
    const t2 = api.store.create({ title: '好任务' });
    api.store.update(t2.id, { groupId: 'grp_good', group: { id: 'grp_good', name: 'G', status: 'created' }, status: 'done' });
    api.store.markGroupMovePending(t2.id, { groupId: 'grp_good', code: 'x', message: 'y' });
    await api.runMaintenanceSweep();
    assert.equal(api.store.get(t2.id).groupMovePending, null, '好任务必须被处理');
    assert.ok(api.store.get(t1.id).groupMovePending, '坏任务保留待重试');
    assert.ok(notes.some(([level, m]) => level === 'warn' && m.includes('重试移群失败')));
  });
});

// ---- UI ----

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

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

async function withPageBoard(roster, fn) {
  await withHostHome(async () => {
    const { ctx } = makeCtx({ roster });
    const api = apply(ctx, { dataFile: tmpDataFile() });
    const elements = new Map();
    const document = {
      getElementById(id) {
        if (!elements.has(id)) {
          elements.set(id, makeElement(id === 'detailStatus' ? { value: 'todo' } : {}));
        }
        return elements.get(id);
      },
      querySelectorAll() { return []; },
    };
    const window = {
      document,
      localStorage: memoryStorage(),
      sessionStorage: memoryStorage(),
      location: { href: '/plugins/dsh-mini-board' },
      alerts: [],
      confirm: () => true,
      setInterval: () => 0,
      clearInterval() {},
    };
    window.window = window.self = window.top = window;
    window.alert = (message) => { window.alerts.push(message); };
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
    await fn({ window, api, elements });
  });
}

test('UI：groupSync pending → 简明待重试提示', async () => {
  const { roster } = makeRoster({ async moveRoomToSection() { return { status: 'deleting' }; } });
  await withPageBoard(roster, async ({ window, api }) => {
    const task = api.store.create({ title: 'UI 任务' });
    api.store.update(task.id, { groupId: 'grp_ui', group: { id: 'grp_ui', name: 'UI 群', status: 'created' } });
    await window.updateTask(task.id, { status: 'done' });
    assert.ok(window.alerts.length >= 1, '必须弹出待重试提示');
    assert.ok(window.alerts.some((m) => m.includes('待重试') || m.includes('待巡检重试')), '提示文案：' + window.alerts.join('|'));
  });
});

test('UI：groupSync 正常同步 → 不弹提示', async () => {
  await withPageBoard(makeRoster().roster, async ({ window, api }) => {
    const task = api.store.create({ title: 'UI 正常' });
    api.store.update(task.id, { groupId: 'grp_ok', group: { id: 'grp_ok', name: 'OK 群', status: 'created' } });
    await window.updateTask(task.id, { status: 'done' });
    assert.equal(window.alerts.length, 0, '同步成功不得弹提示');
  });
});

test('UI：无群任务 done → 不弹提示', async () => {
  await withPageBoard(makeRoster().roster, async ({ window, api }) => {
    const task = api.store.create({ title: 'UI 无群' });
    await window.updateTask(task.id, { status: 'done' });
    assert.equal(window.alerts.length, 0);
  });
});

// ---- 第 1 轮返修（2026-12-15）：codex 复核 4 阻断 + 2 非阻断的边界固化 ----

test('返修·阻断1：共享群按最晚 doneAt 判定——存在未满 3 天引用整组顺延', () => {
  const now = Date.now();
  const { store } = writeStore([
    doneTaskWithGroup({ id: 't_old', groupId: 'grp_mix', group: { id: 'grp_mix', name: '混合', status: 'created' }, doneAt: new Date(now - 8 * DAY).toISOString() }),
    doneTaskWithGroup({ id: 't_young', groupId: 'grp_mix', group: { id: 'grp_mix', name: '混合', status: 'created' }, doneAt: new Date(now - 1 * DAY).toISOString() }),
  ]);
  const { candidates, warnings } = store.dissolveCandidates(now);
  assert.deepEqual(candidates, [], '存在未满 3 天引用 → 整组顺延，绝不提前解散');
  assert.ok(warnings.some((w) => w.code === 'under-dissolve-window'));
});

test('返修·阻断3：store.update 首次进入 done + 真实群 → 同一次落盘原子写入 groupMovePending', () => {
  const { file, store } = writeStore([doneTaskWithGroup({ id: 't_st3', status: 'doing', doneAt: '' })]);
  store.update('t_st3', { status: 'done' });
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))[0];
  assert.equal(onDisk.status, 'done');
  assert.equal(onDisk.groupMovePending?.code, 'move_pending');
  assert.equal(onDisk.groupMovePending?.groupId, 'grp_a1');
  // 非阻断 1：done 后的纯补写不得覆盖/重建既有 pending。
  store.update('t_st3', { result: 'x' });
  assert.equal(store.get('t_st3').groupMovePending?.code, 'move_pending');
  // 无真实群的 done 不写 pending。
  const bare = writeStore([doneTaskWithGroup({ id: 't_st4', status: 'doing', doneAt: '', groupId: null, group: null })]);
  bare.store.update('t_st4', { status: 'done' });
  assert.equal(bare.store.get('t_st4').groupMovePending, null);
});

test('返修·阻断2：重开（done → doing）必须等待同群在途解散锁，不得抢先落盘', async () => {
  await withHostHome(async () => {
    let enteredResolve; let releaseDel;
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    const gate = new Promise((resolve) => { releaseDel = resolve; });
    const { roster } = makeRoster({
      async deleteRoomIfIdle() { enteredResolve(); await gate; return { status: 'deferred', reason: 'active' }; },
    });
    const { ctx } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    const old = new Date(Date.now() - 6 * DAY).toISOString();
    fs.writeFileSync(file, JSON.stringify([doneTaskWithGroup({ id: 't_lk1', groupId: 'grp_lk', group: { id: 'grp_lk', name: 'LK', status: 'created' }, doneAt: old })], null, 2));
    const api = apply(ctx, { dataFile: file });
    await entered; // 解散持锁阻塞中
    const reopen = api.updateTaskAndSyncGroup('t_lk1', { status: 'doing' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(api.store.get('t_lk1').status, 'done', '重开必须排在在途解散锁之后，锁未释放不得落盘');
    releaseDel();
    await reopen;
    assert.equal(api.store.get('t_lk1').status, 'doing');
    await api.runMaintenanceSweep();
  });
});

test('返修·阻断2：HTTP DELETE 必须等待同群解散锁完成后才删除任务', async () => {
  await withHostHome(async () => {
    let enteredResolve; let releaseDel;
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    const gate = new Promise((resolve) => { releaseDel = resolve; });
    const { roster } = makeRoster({
      async deleteRoomIfIdle() { enteredResolve(); await gate; return { status: 'deferred', reason: 'active' }; },
    });
    const { ctx } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    const old = new Date(Date.now() - 6 * DAY).toISOString();
    fs.writeFileSync(file, JSON.stringify([doneTaskWithGroup({ id: 't_lk2', groupId: 'grp_lk2', group: { id: 'grp_lk2', name: 'LK2', status: 'created' }, doneAt: old })], null, 2));
    const api = apply(ctx, { dataFile: file });
    await entered;
    const response = mockRes();
    const del = api.handlePluginRequest(mockReq('DELETE', '/api/tasks/t_lk2'), response);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(api.store.get('t_lk2'), '在途解散锁未释放，任务不得被删除');
    releaseDel();
    await del;
    assert.equal(response.statusCode, 200);
    assert.equal(api.store.get('t_lk2'), null);
  });
});

test('返修·阻断2：巡检重试与新 PATCH 不得并发移动同一群', async () => {
  await withHostHome(async () => {
    let enteredResolve; let releaseMove; let moveCalls = 0;
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    const gate = new Promise((resolve) => { releaseMove = resolve; });
    const { roster } = makeRoster({
      async moveRoomToSection(groupId) {
        moveCalls += 1;
        if (moveCalls === 1) { enteredResolve(); await gate; }
        return { status: 'moved', room: { id: groupId, sectionId: 's', sectionName: 'done', active: true } };
      },
    });
    const { ctx } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    const now = Date.now();
    fs.writeFileSync(file, JSON.stringify([doneTaskWithGroup({
      id: 't_rc1', groupId: 'grp_c1', group: { id: 'grp_c1', name: 'C1', status: 'created' },
      doneAt: new Date(now - 1 * DAY).toISOString(),
      groupMovePending: { groupId: 'grp_c1', code: 'move_failed', message: 'x', at: new Date(now).toISOString() },
    })], null, 2));
    const api = apply(ctx, { dataFile: file });
    const retry = api.runMaintenanceSweep();
    await entered; // 巡检重试持锁移群中
    const patch = api.updateTaskAndSyncGroup('t_rc1', { status: 'done' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(moveCalls, 1, '新 PATCH 必须排在重试锁之后，不得并发移群');
    releaseMove();
    await Promise.all([retry, patch]);
    assert.equal(moveCalls, 1, '重试成功后 pending 已清 → PATCH 不得二次移群');
    assert.equal(api.store.get('t_rc1').groupMovePending, null);
  });
});

test('返修·阻断2：解散候选必须在锁内重验资格——等待锁期间状态变化即放弃', async () => {
  await withHostHome(async () => {
    let enteredResolve; let releaseDel;
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    const gate = new Promise((resolve) => { releaseDel = resolve; });
    const deletes = [];
    const { roster } = makeRoster({
      async deleteRoomIfIdle(id) {
        deletes.push(id);
        if (id === 'grp_f1') { enteredResolve(); await gate; }
        return { status: 'deferred', reason: 'active' };
      },
    });
    const { ctx } = makeCtx({ roster });
    const now = Date.now();
    const old = new Date(now - 8 * DAY).toISOString();
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([
      doneTaskWithGroup({ id: 't_f1', groupId: 'grp_f1', group: { id: 'grp_f1', name: 'F1', status: 'created' }, doneAt: old }),
      doneTaskWithGroup({ id: 't_f2', groupId: 'grp_f2', group: { id: 'grp_f2', name: 'F2', status: 'created' }, doneAt: old }),
    ], null, 2));
    const api = apply(ctx, { dataFile: file });
    await entered; // grp_f1 解散持锁阻塞
    await api.updateTaskAndSyncGroup('t_f2', { status: 'doing' });
    releaseDel();
    await api.runMaintenanceSweep();
    assert.deepEqual(deletes, ['grp_f1'], 'grp_f2 锁内重验已非 done → 不得调用宿主解散');
  });
});

test('返修·阻断3：首次进入 done 与 groupMovePending 在宿主调用前已同次落盘', async () => {
  await withHostHome(async () => {
    let enteredResolve; let releaseMove;
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    const gate = new Promise((resolve) => { releaseMove = resolve; });
    const { roster } = makeRoster({
      async moveRoomToSection(groupId) {
        enteredResolve();
        await gate;
        return { status: 'moved', room: { id: groupId, sectionId: 's', sectionName: 'done', active: true } };
      },
    });
    const { ctx } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([doneTaskWithGroup({
      id: 't_at1', status: 'doing', doneAt: '', groupSeenAt: '',
      groupId: 'grp_at', group: { id: 'grp_at', name: 'AT', status: 'created' },
    })], null, 2));
    const api = apply(ctx, { dataFile: file });
    await api.runMaintenanceSweep();
    const request = api.updateTaskAndSyncGroup('t_at1', { status: 'done' });
    await entered; // 宿主移群阻塞中：此刻磁盘必须已有 done + pending
    const [persisted] = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(persisted.status, 'done');
    assert.equal(persisted.groupMovePending?.groupId, 'grp_at');
    assert.equal(persisted.groupMovePending?.code, 'move_pending');
    releaseMove();
    const result = await request;
    assert.equal(result.groupSync.status, 'synced');
    assert.equal(api.store.get('t_at1').groupMovePending, null);
  });
});

test('返修·阻断4：外部 PATCH 不得写入 doneAt；首次 done 由服务端按当前时钟盖戳', async () => {
  await withHostHome(async () => {
    const { roster } = makeRoster();
    const { ctx } = makeCtx({ roster });
    const now = Date.now();
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([doneTaskWithGroup({
      id: 't_da1', status: 'doing', doneAt: '', groupSeenAt: '',
      groupId: 'grp_da', group: { id: 'grp_da', name: 'DA', status: 'created' },
    })], null, 2));
    const api = apply(ctx, { dataFile: file });
    await api.runMaintenanceSweep();
    const forged = await patchTask(api, 't_da1', { status: 'done', doneAt: new Date(now - 8 * DAY).toISOString() });
    assert.equal(forged.statusCode, 400, '伪造 doneAt 必须显式拒绝，不得静默剥离');
    assert.match(JSON.parse(forged.body).error, /doneAt/);
    assert.equal(api.store.get('t_da1').status, 'doing', '被拒绝的 PATCH 不得落盘');
    const ok = await patchTask(api, 't_da1', { status: 'done' });
    assert.equal(ok.statusCode, 200);
    const doneAt = JSON.parse(ok.body).task.doneAt;
    assert.ok(Date.now() - Date.parse(doneAt) < 60 * 1000, 'doneAt 必须由服务端按当前时钟盖戳');
    assert.equal(api.store.dissolveCandidates().candidates.length, 0, '刚 done 的任务绝不立即可解散');
  });
});

test('返修·非阻断1：done 且无 pending 的任务补写 result 不重触发移群', async () => {
  await withHostHome(async () => {
    const { roster, calls } = makeRoster();
    const { ctx } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([doneTaskWithGroup({
      id: 't_rs1', groupId: 'grp_rs', group: { id: 'grp_rs', name: 'RS', status: 'created' },
      doneAt: new Date(Date.now() - 1 * DAY).toISOString(),
    })], null, 2));
    const api = apply(ctx, { dataFile: file });
    await api.runMaintenanceSweep();
    const out = await api.updateTaskAndSyncGroup('t_rs1', { result: '补充结论' });
    assert.equal(out.groupSync, null);
    assert.deepEqual(calls.moveRoomToSection, [], '纯补写不得调用宿主移群');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].result, '补充结论');
  });
});

test('返修·非阻断2：7 天清理落盘失败 → 磁盘与内存保持一致并原样抛错', () => {
  const now = Date.now();
  const { file, store } = writeStore([doneTaskWithGroup({
    id: 't_sw1', groupId: 'grp_sw', group: { id: 'grp_sw', name: 'SW', status: 'created' },
    doneAt: new Date(now - 9 * DAY).toISOString(),
    groupArchived: true,
    groupArchivedConfirmedAt: new Date(now - 1 * DAY).toISOString(),
  })]);
  store._saveAtomic = () => { throw new Error('模拟磁盘 EIO'); };
  assert.throws(() => store.sweepExpiredDone(), /模拟磁盘 EIO/);
  assert.equal(store.get('t_sw1')?.id, 't_sw1', '落盘失败后内存任务必须完好');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].id, 't_sw1', '磁盘不得被部分写入');
});

// ---- 第 2 轮收口（2026-12-15，codex 二轮终验 4 探针的边界固化）----

test('收口·阻断1：换绑后排队中的重开必须等新群锁——不得持旧群锁落盘', async () => {
  await withHostHome(async () => {
    const makeDeferred = () => {
      const d = {};
      d.promise = new Promise((resolve) => { d.resolve = resolve; });
      return d;
    };
    const enteredA = makeDeferred(); const releaseA = makeDeferred();
    const enteredB1 = makeDeferred(); const releaseB1 = makeDeferred();
    const enteredB2 = makeDeferred(); const releaseB2 = makeDeferred();
    let bCalls = 0;
    const { roster } = makeRoster({
      async moveRoomToSection(id) {
        if (id === 'grp_a') { enteredA.resolve(); await releaseA.promise; }
        if (id === 'grp_b' && ++bCalls === 1) { enteredB1.resolve(); await releaseB1.promise; }
        else if (id === 'grp_b') { enteredB2.resolve(); await releaseB2.promise; }
        return { status: 'moved', room: { id, sectionId: 's', sectionName: 'done', active: true } };
      },
    });
    const doingTask = (id, groupId) => doneTaskWithGroup({
      id, groupId, group: { id: groupId, name: 'G ' + groupId, status: 'created' },
      status: 'doing', doneAt: '', groupSeenAt: '',
    });
    const { ctx } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([
      doingTask('t_holda', 'grp_a'),
      doingTask('t_target', 'grp_a'),
      doingTask('t_holdb', 'grp_b'),
    ], null, 2));
    const api = apply(ctx, { dataFile: file });
    await api.runMaintenanceSweep();
    const holdA = api.updateTaskAndSyncGroup('t_holda', { status: 'done' });
    await enteredA.promise; // grp_a 移群持锁阻塞中
    const rebinding = api.updateTaskAndSyncGroup('t_target', { group: { id: 'grp_b', status: 'created' }, status: 'done' });
    const reopen = api.updateTaskAndSyncGroup('t_target', { status: 'doing' });
    releaseA.resolve();
    await enteredB1.promise; // 换绑持 grp_a+grp_b 双锁，第一次移 grp_b 阻塞中
    const holdB = api.updateTaskAndSyncGroup('t_holdb', { status: 'done' });
    releaseB1.resolve();
    await enteredB2.promise; // holdB 取得 grp_b 锁，第二次移 grp_b 阻塞中
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(api.store.get('t_target').groupId, 'grp_b', '换绑必须已落盘');
      assert.equal(api.store.get('t_target').status, 'done', '重开必须按重验后的 grp_b 锁重新排队，不得持旧 grp_a 锁抢先落盘');
    } finally {
      releaseB2.resolve();
      await Promise.all([holdA, rebinding, reopen, holdB]);
    }
    assert.equal(api.store.get('t_target').status, 'doing', '全部锁释放后，排队中的重开必须最终落盘');
  });
});

test('收口·阻断2：mini_board_update 显式携带 doneAt 入参 → 整体拒绝不落盘', { skip: SKIP_TOOLS }, async () => {
  await withHostHome(async () => {
    const { roster } = makeRoster();
    const { ctx, registered } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([doneTaskWithGroup({
      id: 't_da2', status: 'doing', doneAt: '', groupSeenAt: '',
      groupId: 'grp_da2', group: { id: 'grp_da2', name: 'DA2', status: 'created' },
    })], null, 2));
    const api = apply(ctx, { dataFile: file });
    await api.runMaintenanceSweep();
    await waitForRegistered(registered, 3);
    const tool = findTool(registered, 'mini_board_update');
    const rejected = JSON.parse(await tool.execute({ id: 't_da2', status: 'done', doneAt: new Date(Date.now() - 8 * DAY).toISOString() }));
    assert.match(rejected.error ?? '', /doneAt/);
    assert.equal(api.store.get('t_da2').status, 'doing', '拒绝 doneAt 后绝不得更新任务状态');
    const nullRejected = JSON.parse(await tool.execute({ id: 't_da2', status: 'done', doneAt: null }));
    assert.match(nullRejected.error ?? '', /doneAt/, '显式传入 doneAt=null 同样拒绝');
    assert.equal(api.store.get('t_da2').status, 'doing');
    const ok = JSON.parse(await tool.execute({ id: 't_da2', status: 'done' }));
    assert.ok(ok.task, '拒绝之后的正常入参必须仍可更新');
    assert.equal(ok.task.status, 'done');
    assert.ok(Date.now() - Date.parse(ok.task.doneAt) < 60 * 1000, 'doneAt 必须由服务端按当前时钟盖戳');
  });
});

test('收口·阻断3：存量 doing 残留旧 doneAt → 首次进 done 强制重盖戳', async () => {
  await withHostHome(async () => {
    const { roster } = makeRoster();
    const { ctx } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([doneTaskWithGroup({
      id: 't_lg1', status: 'doing', groupSeenAt: '',
      doneAt: new Date(Date.now() - 8 * DAY).toISOString(),
      groupId: 'grp_lg', group: { id: 'grp_lg', name: 'LG', status: 'created' },
    })], null, 2));
    const api = apply(ctx, { dataFile: file });
    await api.runMaintenanceSweep();
    const out = await api.updateTaskAndSyncGroup('t_lg1', { status: 'done' });
    assert.ok(Date.now() - Date.parse(out.task.doneAt) < 60 * 1000, '不得沿用 doing 任务上残留的 8 天前旧 doneAt，必须按当前时钟重盖戳');
    assert.deepEqual(api.store.dissolveCandidates().candidates, [], '刚 done 的任务绝不立即可解散');
    const patched = await patchTask(api, 't_lg1', { result: '补充结论' });
    assert.equal(patched.statusCode, 200);
    assert.equal(api.store.get('t_lg1').doneAt, out.task.doneAt, '已 done 任务补写 result 不得改动 doneAt');
  });
});

test('收口·非阻断：store.remove 写盘失败 → 内存完好并原样抛错', () => {
  const { file, store } = writeStore([doneTaskWithGroup({ id: 't_rm1' })]);
  store._saveAtomic = () => { throw new Error('模拟磁盘 EIO'); };
  assert.throws(() => store.remove('t_rm1'), /模拟磁盘 EIO/);
  assert.ok(store.get('t_rm1'), '写盘失败后内存任务必须完好');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].id, 't_rm1', '磁盘不得被部分写入');
});

test('收口·非阻断：HTTP DELETE 写盘失败 → 400 且内存与磁盘完好', async () => {
  await withHostHome(async () => {
    const { roster } = makeRoster();
    const { ctx } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([doneTaskWithGroup({
      id: 't_rm2', groupId: 'grp_rm2', group: { id: 'grp_rm2', name: 'RM2', status: 'created' },
    })], null, 2));
    const api = apply(ctx, { dataFile: file });
    await api.runMaintenanceSweep();
    api.store._saveAtomic = () => { throw new Error('模拟磁盘 EIO'); };
    const res = mockRes();
    await api.handlePluginRequest(mockReq('DELETE', '/api/tasks/t_rm2'), res);
    assert.equal(res.statusCode, 400, '写盘失败必须显式 400，不得假装删除成功');
    assert.match(JSON.parse(res.body).error, /模拟磁盘 EIO/);
    assert.ok(api.store.get('t_rm2'), 'DELETE 失败后内存任务必须完好');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].id, 't_rm2', '磁盘必须完好');
  });
});

// ---- 第 3 轮收口（2026-12-15，codex boardclosure 3 个并发探针的边界固化）----

test('收口3·锁内盖戳：doneAt 按锁内流转时刻盖戳——排队等锁期间时钟前进不改基准', async (t) => {
  await withHostHome(async () => {
    const makeDeferred = () => {
      const d = {};
      d.promise = new Promise((resolve) => { d.resolve = resolve; });
      return d;
    };
    const entered = makeDeferred(); const release = makeDeferred();
    let calls = 0;
    const { roster } = makeRoster({
      async moveRoomToSection(id) {
        if (++calls === 1) { entered.resolve(); await release.promise; }
        return { status: 'moved', room: { id, sectionId: 's', sectionName: 'done', active: true } };
      },
    });
    const doingTask = (id) => doneTaskWithGroup({
      id, groupId: 'grp_q1', group: { id: 'grp_q1', name: 'Q1', status: 'created' },
      status: 'doing', doneAt: '', groupSeenAt: '',
    });
    const { ctx } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([doingTask('t_holdq'), doingTask('t_targetq')], null, 2));
    const api = apply(ctx, { dataFile: file });
    await api.runMaintenanceSweep();
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const holding = api.updateTaskAndSyncGroup('t_holdq', { status: 'done' });
    await entered.promise; // hold 持 grp_q1 锁，移群阻塞中
    const queued = api.updateTaskAndSyncGroup('t_targetq', { status: 'done' });
    t.mock.timers.setTime(start + 6 * DAY); // 排队等锁期间时钟前进 6 天
    release.resolve();
    await holding;
    const completed = await queued;
    assert.equal(completed.task.doneAt, new Date(start + 6 * DAY).toISOString(),
      'doneAt 必须按持锁落盘时刻的时钟盖戳，而非调用入队时刻');
  });
});

test('收口3·锁内盖戳：两条 done 并发排队——后到者不得覆盖先落盘的 doneAt', async (t) => {
  await withHostHome(async () => {
    const makeDeferred = () => {
      const d = {};
      d.promise = new Promise((resolve) => { d.resolve = resolve; });
      return d;
    };
    const entered = makeDeferred(); const release = makeDeferred();
    let calls = 0;
    const { roster } = makeRoster({
      async moveRoomToSection(id) {
        if (++calls === 1) { entered.resolve(); await release.promise; }
        return { status: 'moved', room: { id, sectionId: 's', sectionName: 'done', active: true } };
      },
    });
    const doingTask = (id) => doneTaskWithGroup({
      id, groupId: 'grp_q2', group: { id: 'grp_q2', name: 'Q2', status: 'created' },
      status: 'doing', doneAt: '', groupSeenAt: '',
    });
    const { ctx } = makeCtx({ roster });
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([doingTask('t_holdr'), doingTask('t_targetr')], null, 2));
    const api = apply(ctx, { dataFile: file });
    await api.runMaintenanceSweep();
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const holding = api.updateTaskAndSyncGroup('t_holdr', { status: 'done' });
    await entered.promise;
    const first = api.updateTaskAndSyncGroup('t_targetr', { status: 'done' });
    t.mock.timers.setTime(start + DAY);
    const repeat = api.updateTaskAndSyncGroup('t_targetr', { status: 'done', result: '补充结论' });
    release.resolve();
    await holding;
    const [completed, repeated] = await Promise.all([first, repeat]);
    assert.equal(completed.task.doneAt, new Date(start + DAY).toISOString(), '先落盘者按取锁时刻盖戳');
    assert.equal(repeated.task.result, '补充结论', '后到者补写的 result 必须保留');
    assert.equal(repeated.task.doneAt, completed.task.doneAt, '锁内 latest 已 done → 严禁覆盖已有 doneAt');
  });
});

test('收口3·建群回写：等待建群期间并发 done 必须保留，绑定后走移群闭环', async () => {
  await withHostHome(async () => {
    const makeDeferred = () => {
      const d = {};
      d.promise = new Promise((resolve) => { d.resolve = resolve; });
      return d;
    };
    const entered = makeDeferred(); const release = makeDeferred();
    const { roster, calls } = makeRoster();
    const { ctx } = makeCtx({ roster });
    roster.ensureMiniBoardRoom = async () => {
      entered.resolve();
      await release.promise;
      return { status: 'created', room: { id: 'generated-room', name: 'Generated' } };
    };
    roster.sendMiniBoardFirstMessage = async input => ({
      status: 'confirmed', groupId: input.groupId, requestId: input.requestId,
    });
    const inject = ctx.inject;
    ctx.inject = (deps, cb) => {
      if (deps.includes('dsh')) return cb({ dsh: {
        listBots: async () => [{ id: 'chief-id', name: 'Chief' }, { id: 'dev-id', name: 'Dev' }],
      } });
      return inject(deps, cb);
    };
    const file = path.join(tmpDir('mini-board-gdl-data-'), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify([doneTaskWithGroup({
      id: 't_gbind', title: '建群收口', groupId: null, group: null, roles: { owner: ['Chief'], rd: ['Dev'], qa: [] },
      status: 'todo', doneAt: '', groupSeenAt: '', groupMovePending: null,
    })], null, 2));
    const api = apply(ctx, { dataFile: file, humanStatusFile: path.join(path.dirname(file), 'human-status.json') });
    await api.runMaintenanceSweep();
    const creating = api.createGroupForTask(api.store.get('t_gbind'));
    await Promise.race([entered.promise, creating.then(() => assert.fail('创建没有进入宿主桥接'))]);
    const completed = await api.updateTaskAndSyncGroup('t_gbind', { status: 'done' });
    release.resolve();
    await creating;
    const task = api.store.get('t_gbind');
    assert.equal(task.status, 'done', '等待建群期间并发提交的 done 绝不得被回写覆盖为 doing');
    assert.equal(task.doneAt, completed.task.doneAt, 'doneAt 必须保留并发 done 提交值，绝不清空');
    assert.equal(task.groupId, 'generated-room', '宿主建出的群必须照常绑定');
    assert.equal(task.groupMovePending, null, '移群闭环完成后标记必须清除');
    assert.deepEqual(calls.moveRoomToSection, [['generated-room', 'done']],
      '并发 done 后刚绑定的真实群必须移入 done 分组');
  });
});

// ---- 第 4 轮收口（2026-12-15，codex boardpass 3 个边界探针的固化）----

test('收口4·浏览器建群回写：done 任务 PATCH 绑定真实群——待移群标记随绑定原子落盘并立即移群闭环', async () => {
  await withHostHome(async () => {
    const makeDeferred = () => {
      const d = {};
      d.promise = new Promise((resolve) => { d.resolve = resolve; });
      return d;
    };
    const entered = makeDeferred(); const release = makeDeferred();
    const moveCalls = [];
    const { roster } = makeRoster({
      async moveRoomToSection(groupId, sectionName) {
        moveCalls.push([groupId, sectionName]);
        entered.resolve();
        await release.promise;
        return { status: 'moved', room: { id: groupId, sectionId: 'sec_done', sectionName: 'done', active: true } };
      },
    });
    const { ctx } = makeCtx({ roster });
    const { file } = writeStore([doneTaskWithGroup({
      id: 't_browser', title: '浏览器建群回写', groupId: null, group: null,
      status: 'doing', doneAt: '', groupSeenAt: '', groupMovePending: null,
    })]);
    const api = apply(ctx, { dataFile: file });
    await api.runMaintenanceSweep();
    const doneRes = await patchTask(api, 't_browser', { status: 'done' });
    assert.equal(doneRes.statusCode, 200);
    const doneAt = JSON.parse(doneRes.body).task.doneAt;
    assert.ok(doneAt, '进入 done 必须盖服务端戳');
    assert.deepEqual(moveCalls, [], '无真实群的 done 不得调用宿主移群');
    const patching = patchTask(api, 't_browser', {
      groupId: 'grp_browser',
      group: { id: 'grp_browser', name: '浏览器群', status: 'created_unsent' },
    });
    await entered.promise; // 宿主移群阻塞中：此刻绑定与初始待移群标记必须已原子落盘
    const [persisted] = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(persisted.status, 'done');
    assert.equal(persisted.groupId, 'grp_browser');
    assert.equal(persisted.doneAt, doneAt);
    assert.equal(persisted.groupMovePending?.groupId, 'grp_browser',
      '绑定与初始 groupMovePending 必须同一次 store.update 原子落盘（崩溃窗口为零）');
    release.resolve();
    const res = await patching;
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.groupSync.status, 'synced');
    assert.equal(payload.task.doneAt, doneAt, '绑定群不得覆盖既有 doneAt');
    assert.equal(payload.task.groupMovePending, null, '移群成功后标记必须清除');
    assert.deepEqual(moveCalls, [['grp_browser', 'done']]);
  });
});

test('收口4·浏览器建群回写：done 任务换绑占位群为真实群——只移新真实群，占位 ID 绝不传宿主', async () => {
  await withHostHome(async () => {
    const moveCalls = [];
    const { roster } = makeRoster({
      async moveRoomToSection(groupId, sectionName) {
        moveCalls.push([groupId, sectionName]);
        return { status: 'moved', room: { id: groupId, sectionId: 'sec_done', sectionName: 'done', active: true } };
      },
    });
    const { ctx } = makeCtx({ roster });
    const { file } = writeStore([doneTaskWithGroup({
      id: 't_rebind', groupId: 'grp_cli1',
      group: { id: 'grp_cli1', name: 'CLI 派发群', status: 'dispatched_cli' },
    })]);
    const api = apply(ctx, { dataFile: file });
    await api.runMaintenanceSweep();
    const doneAt = api.store.get('t_rebind').doneAt;
    const res = await patchTask(api, 't_rebind', {
      groupId: 'grp_real2',
      group: { id: 'grp_real2', name: '真实群 B', status: 'created' },
    });
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.groupSync.status, 'synced');
    assert.equal(payload.task.groupId, 'grp_real2');
    assert.deepEqual(moveCalls, [['grp_real2', 'done']],
      '换绑必须触发新真实群移群；占位群 ID 绝不得传给宿主');
    assert.equal(payload.task.doneAt, doneAt, '换绑不得覆盖既有 doneAt');
    assert.equal(payload.task.groupMovePending, null, '移群成功后标记必须清除');
  });
});

test('收口4·dispatched_cli 占位 ID 不是真实群：不传宿主移群/解散，missing 不写归档确认', async () => {
  await withHostHome(async () => {
    const moveCalls = [];
    const { roster, calls } = makeRoster({
      async moveRoomToSection(groupId) {
        moveCalls.push(groupId);
        return { status: 'missing' };
      },
    });
    const { ctx } = makeCtx({ roster });
    const { file } = writeStore([doneTaskWithGroup({
      id: 't_cli', groupId: 'grp_legacy', group: { id: 'grp_legacy', status: 'dispatched_cli' },
      doneAt: new Date(Date.now() - DAY).toISOString(),
    })]);
    const api = apply(ctx, { dataFile: file, createGroupCommand: 'true' });
    await api.runMaintenanceSweep();
    await assert.rejects(api.createGroupForTask(api.store.get('t_cli')), { code: 'mini-board/unavailable' });
    const task = api.store.get('t_cli');
    assert.equal(task.group.status, 'dispatched_cli');
    assert.equal(task.group.id, 'grp_legacy', '存量 CLI 占位保留，绝不生成新假群 ID');
    assert.deepEqual(moveCalls, [], '占位 ID 绝不得传给宿主移群');
    assert.deepEqual(calls.deleteRoomIfIdle, [], '占位群绝不得传给宿主解散');
    assert.equal(task.groupArchived, false, '宿主 missing 绝不得写成归档确认');
    assert.equal(task.groupMovePending, null, '占位群不记待移群标记，拿到真实群 ID 才进入群生命周期');
    // 存量口径：dispatched_cli 与 ready_spec 一样被 hasRealGroup 排除。
    assert.equal(hasRealGroup({ groupId: 'grp_x', group: { id: 'grp_x', status: 'dispatched_cli' } }), false);
    const { store } = writeStore([doneTaskWithGroup({
      id: 't_cli2', groupId: 'grp_cli2',
      group: { id: 'grp_cli2', name: 'CLI 派发群', status: 'dispatched_cli' },
      doneAt: new Date(Date.now() - 8 * DAY).toISOString(),
    })]);
    assert.deepEqual(store.dissolveCandidates().candidates, [],
      'dispatched_cli 占位群即使 done 超 3 天也不得成为解散候选');
  });
});
