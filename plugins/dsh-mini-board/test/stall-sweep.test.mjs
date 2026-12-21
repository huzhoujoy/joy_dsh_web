/**
 * 疯狂态停摆巡检（t_7b9d4194）宿主权威状态判定 + 孤儿回收回归。
 *
 * 覆盖：
 *  - doing 绑真实群时，经 dsBotRoster.getRoomState 权威判定 active/idle/missing/unknown；
 *    active 不计停摆，idle/missing 视为不在跑，unknown 本轮整体跳过（不唤醒不回收）；
 *  - 孤儿 doing（无真实群 / 群已丢失）在板门锁内重验后移回 todo；
 *  - 全员停摆且仍有未完成 → 按冷却唤醒 antigravity；派发失败回滚冷却。
 *
 * 数据隔离：TaskStore / 状态文件均落 os.tmpdir() mkdtemp；roster 与 dispatch 为测试桩，
 * 不读真实 ~/.dsh。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const { apply } = await import(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href);

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * 搭建被测插件实例。
 * @param {object} opts
 * @param {Map<string,object>} opts.roomStates groupId -> getRoomState 结果；缺省抛错(unknown)
 * @param {boolean} [opts.roomThrow] getRoomState 始终抛错
 * @param {boolean} [opts.roomHang] getRoomState 返回悬挂 Promise（不 resolve），resolver 存 hangResolver
 * @param {{resolve?: Function}} [opts.hangResolver] 悬挂 Promise 的 resolver 容器
 * @param {Array} [opts.dispatchCalls] 派发调用收集数组
 */
function setup({ roomStates, roomThrow = false, roomHang = false, hangResolver = null, dispatchCalls = [], onQuery = null } = {}) {
  const dir = tmpDir('mb-stall-');
  const dataFile = path.join(dir, 'tasks.json');
  const statusFile = path.join(dir, 'human-status.json');
  fs.writeFileSync(statusFile, JSON.stringify({ mode: 'crazy' }));
  // 隔离宿主 state.json：rooms 为空对象（不含任何测试群），供解散对账收集候选；绝不读真实 ~/.dsh。
  fs.mkdirSync(path.join(dir, 'bot'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bot', 'state.json'), JSON.stringify({ rooms: {}, bots: {} }));

  const roster = {
    async getRoomState(groupId) {
      if (typeof onQuery === 'function') onQuery(groupId);
      if (roomHang) return new Promise((resolve) => { if (hangResolver) hangResolver.resolve = resolve; });
      if (roomThrow) throw new Error('roster unavailable');
      const state = roomStates?.get(groupId);
      if (!state) throw new Error('unknown room ' + groupId);
      return state;
    },
    async moveRoomToSection() { return { status: 'unchanged' }; },
    async deleteRoomIfIdle() { return { status: 'deleted' }; },
  };

  const effectDisposers = [];
  const notes = [];
  const ctx = {
    inject: (_deps, cb) => cb({
      webServer: { register: () => () => {} },
      tools: { register: () => () => {} },
      dsBotRoster: roster,
      dsh: {
        listBots: async () => [],
        dispatch: async (input) => { dispatchCalls.push(input); },
      },
      dshHomePath: () => dir,
    }),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') effectDisposers.push(d); return d; },
    logger: { debug: (m) => notes.push(['debug', m]), info: (m) => notes.push(['info', m]), warn: (m) => notes.push(['warn', m]) },
  };

  const api = apply(ctx, { dataFile, humanStatusFile: statusFile });
  return { api, dispatchCalls, effectDisposers, notes, dir };
}

function makeTask(over) {
  return Object.assign({
    id: 't1', title: '任务一', description: '', status: 'todo',
    createdAt: new Date().toISOString(), roles: { owner: [], rd: [], qa: [] }, assignee: '',
  }, over || {});
}

function mockRes() {
  const res = { statusCode: null, body: '' };
  res.writeHead = (code) => { res.statusCode = code; };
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

test('active 真实群不计停摆：存在在跑 doing 时不唤醒主管', async () => {
  const calls = [];
  const roomStates = new Map([['g-active', { status: 'present', room: { active: true } }]]);
  const { api, effectDisposers } = setup({ roomStates, dispatchCalls: calls });
  api.store.tasks.push(makeTask({ id: 't-active', status: 'doing', groupId: 'g-active', group: { id: 'g-active' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 0, 'active 在跑不得触发停摆唤醒');
  assert.equal(api.store.get('t-active').status, 'doing');
  for (const d of effectDisposers) d();
});

test('idle 群视为不在跑：全员停摆且有未完成 → 唤醒 antigravity', async () => {
  const calls = [];
  const roomStates = new Map([['g-idle', { status: 'present', room: { active: false } }]]);
  const { api, effectDisposers } = setup({ roomStates, dispatchCalls: calls });
  api.store.tasks.push(makeTask({ id: 't-idle', status: 'doing', groupId: 'g-idle', group: { id: 'g-idle' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 1, '停摆且有未完成应唤醒一次');
  assert.equal(calls[0].bot, 'antigravity');
  assert.equal(calls[0].taskId, 'stall-wake');
  for (const d of effectDisposers) d();
});

test('unknown 状态本轮整体跳过：不唤醒、不回收 doing 孤儿', async () => {
  const calls = [];
  const { api, effectDisposers } = setup({ roomThrow: true, dispatchCalls: calls });
  api.store.tasks.push(makeTask({ id: 't-orphan', status: 'doing', groupId: 'g-x' }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 0, '状态无法确认不得唤醒');
  assert.equal(api.store.get('t-orphan').status, 'doing', 'unknown 不得回收 doing');
  for (const d of effectDisposers) d();
});

test('孤儿 doing（无真实群）锁内重验后移回 todo', async () => {
  const calls = [];
  const { api, effectDisposers } = setup({ dispatchCalls: calls });
  api.store.tasks.push(makeTask({ id: 't-orphan', status: 'doing' }));

  await api.runMaintenanceSweep();

  assert.equal(api.store.get('t-orphan').status, 'todo', '无真实群的 doing 应回 todo');
  for (const d of effectDisposers) d();
});

test('missing 群视为孤儿：群已丢失的 doing 移回 todo 并解绑旧群', async () => {
  const calls = [];
  const roomStates = new Map([['g-missing', { status: 'missing' }]]);
  const { api, effectDisposers } = setup({ roomStates, dispatchCalls: calls });
  api.store.tasks.push(makeTask({ id: 't-missing', status: 'doing', groupId: 'g-missing', group: { id: 'g-missing' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  const task = api.store.get('t-missing');
  assert.equal(task.status, 'todo', '群已丢失的 doing 应回 todo');
  assert.equal(task.groupId, null, '回收后必须解绑旧群，否则准入只选无群 todo 无法补位');
  assert.equal(task.group, null);
  assert.equal(calls.length, 1, 'missing 不计在跑，停摆仍应唤醒');
  for (const d of effectDisposers) d();
});

test('active:null 表示无法确认 → unknown，整轮跳过唤醒与回收', async () => {
  const calls = [];
  const roomStates = new Map([['g-null', { status: 'present', room: { active: null } }]]);
  const { api, effectDisposers } = setup({ roomStates, dispatchCalls: calls });
  api.store.tasks.push(makeTask({ id: 't-null', status: 'doing', groupId: 'g-null', group: { id: 'g-null' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 0, 'active:null 无法确认，不得误判在跑或触发唤醒');
  assert.equal(api.store.get('t-null').status, 'doing', 'unknown 不得回收 doing');
  for (const d of effectDisposers) d();
});

test('名册查询悬挂不得占用看板写锁：悬挂期间无关建单仍可落盘', async () => {
  const calls = [];
  const hangResolver = { resolve: null };
  const { api, effectDisposers } = setup({ dispatchCalls: calls, roomHang: true, hangResolver });
  const nowIso = new Date().toISOString();
  api.store.tasks.push(makeTask({
    id: 't-hang', status: 'doing', groupId: 'g-hang', group: { id: 'g-hang' }, groupSeenAt: nowIso,
  }));

  // 启动巡检：① 锁外收集候选并进入名册查询悬挂（不占看板写锁）。
  const sweepP = api.runMaintenanceSweep();
  // 让出事件循环，使巡检进入悬挂的名册查询。
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // 并发发起无关 todo 建单：若名册查询仍占板写锁，此调用会排队阻塞；重构后应直接落盘 201。
  const res = mockRes();
  const handled = await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks', { title: '悬挂期间建单' }),
    res,
  );
  assert.equal(handled, true);
  assert.equal(res.statusCode, 201, '名册查询悬挂期间无关建单不得被板写锁阻塞');
  assert.ok(api.store.list().some((t) => t.title === '悬挂期间建单'), '无关建单应已落盘');

  // 释放悬挂名册查询（返回 unknown），让巡检收尾，避免悬挂 Promise 泄漏。
  hangResolver.resolve({ status: 'unknown' });
  await sweepP;
  for (const d of effectDisposers) d();
});

test('未观测过且已过宽限期的群：第 2 次缺失即经名册核验归档（核验时点不推迟一轮）', async () => {
  const calls = [];
  const roomStates = new Map(); // 第 1 轮未命中 → 抛错(unknown)；第 2 轮置 missing
  const { api, effectDisposers } = setup({ roomStates, dispatchCalls: calls });
  const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  api.store.tasks.push(makeTask({
    id: 't-lag', status: 'doing', groupId: 'g-lag', group: { id: 'g-lag' },
    createdAt: old, // 已过 5 分钟宽限期；无 groupSeenAt（从未被快照观测到）
  }));

  // 第 1 轮：名册 unknown（不回收、不归档）；本轮缺失计数 0→1，未达连续 2 次。
  await api.runMaintenanceSweep();
  assert.equal(api.store.get('t-lag').status, 'doing', '第 1 次缺失未达连续次数，保留 doing');

  // 第 2 轮：名册确认 missing；候选应按「旧累计 +1」预期达 2 次，本轮即核验归档，
  // 而不是拖到第 3 轮。
  roomStates.set('g-lag', { status: 'missing' });
  await api.runMaintenanceSweep();
  assert.equal(api.store.get('t-lag').status, 'done', '第 2 次缺失即核验归档');
  for (const d of effectDisposers) d();
});

test('存在在途派发预留时，停摆不唤醒主管（等待调度器补位）', async () => {
  const calls = [];
  const roomStates = new Map([['g-idle', { status: 'present', room: { active: false } }]]);
  const { api, effectDisposers, dir } = setup({ roomStates, dispatchCalls: calls });
  // 落一条在途预留（磁盘持久化）：唤醒前复核发现在途派发，本轮不唤醒主管。
  fs.writeFileSync(
    path.join(dir, 'crazy-reservations.json'),
    JSON.stringify([{ taskId: 't-idle', botId: 'Chief', status: 'creating' }]),
  );
  api.store.tasks.push(makeTask({ id: 't-idle', status: 'doing', groupId: 'g-idle', group: { id: 'g-idle' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 0, '在途预留未清前不得唤醒主管');
  for (const d of effectDisposers) d();
});

test('在途预留快照损坏时，保守不唤醒并告警', async () => {
  const calls = [];
  const roomStates = new Map([['g-idle', { status: 'present', room: { active: false } }]]);
  const { api, effectDisposers, dir } = setup({ roomStates, dispatchCalls: calls });
  // 损坏快照：reservationStore.read() 抛错 → 保守不唤醒（绝不把损坏当空预留误派发）。
  fs.writeFileSync(path.join(dir, 'crazy-reservations.json'), '{ broken json');
  api.store.tasks.push(makeTask({ id: 't-idle', status: 'doing', groupId: 'g-idle', group: { id: 'g-idle' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 0, '预留快照损坏不得误唤醒');
  for (const d of effectDisposers) d();
});

test('确证隔离预留（未建群/未发消息）不静默阻断兜底唤醒（单独上送告警）', async () => {
  const calls = [];
  const roomStates = new Map([['g-idle', { status: 'present', room: { active: false } }]]);
  const { api, effectDisposers, dir } = setup({ roomStates, dispatchCalls: calls });
  // 确证隔离：reserved 阶段（未开始建群）、无 groupId、非 ambiguous、code 非 unconfirmed ——
  // 待人工/原键接管，不计在途派发，不得永久抑制主管兜底唤醒。
  fs.writeFileSync(path.join(dir, 'crazy-reservations.json'), JSON.stringify([
    { taskId: 't-q', phase: 'reserved', quarantined: true, quarantine: { code: 'quarantine' } },
  ]));
  api.store.tasks.push(makeTask({ id: 't-idle', status: 'doing', groupId: 'g-idle', group: { id: 'g-idle' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 1, '确证隔离预留不得永久抑制主管兜底唤醒');
  for (const d of effectDisposers) d();
});

test('手动接管熔断保持中（circuitBreakHold）保守抑制主管兜底唤醒', async () => {
  const calls = [];
  const roomStates = new Map([['g-idle', { status: 'present', room: { active: false } }]]);
  const { api, effectDisposers, dir } = setup({ roomStates, dispatchCalls: calls });
  // circuitBreakHold：同键首发确认、看板回写并释放预留之前，属人工接管进行中，保守抑制。
  fs.writeFileSync(path.join(dir, 'crazy-reservations.json'), JSON.stringify([
    { taskId: 't-b', phase: 'creating', circuitBreakHold: true },
  ]));
  api.store.tasks.push(makeTask({ id: 't-idle', status: 'doing', groupId: 'g-idle', group: { id: 'g-idle' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 0, '接管保持中不得与人工接管抢跑');
  for (const d of effectDisposers) d();
});

test('不确定隔离（已建群 / ambiguous / unconfirmed）保守抑制唤醒', async () => {
  const calls = [];
  const roomStates = new Map([['g-idle', { status: 'present', room: { active: false } }]]);
  const { api, effectDisposers, dir } = setup({ roomStates, dispatchCalls: calls });
  fs.writeFileSync(path.join(dir, 'crazy-reservations.json'), JSON.stringify([
    { taskId: 't-qg', phase: 'creating', quarantined: true, groupId: 'g-quar' },
    { taskId: 't-qa', phase: 'creating', quarantined: true, ensureAmbiguous: true },
    { taskId: 't-qu', phase: 'creating', quarantined: true, quarantine: { code: 'mini-board/unconfirmed' } },
  ]));
  api.store.tasks.push(makeTask({ id: 't-idle', status: 'doing', groupId: 'g-idle', group: { id: 'g-idle' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 0, '不确定隔离按熔断态保守抑制，不能放开兜底唤醒');
  for (const d of effectDisposers) d();
});

test('预留快照含非法/残缺条目：fail-closed 保守不唤醒，不静默跳过', async () => {
  const calls = [];
  const roomStates = new Map([['g-idle', { status: 'present', room: { active: false } }]]);
  const { api, effectDisposers, dir } = setup({ roomStates, dispatchCalls: calls });
  // 合法 JSON 但条目残缺：非对象 / 缺 taskId / phase 非法 —— 调度器可能已整体判加载失败，
  // 巡检不得把其余条目当「无在途」，按预留未决 fail-closed。
  fs.writeFileSync(path.join(dir, 'crazy-reservations.json'), JSON.stringify([
    { taskId: 't-ok', phase: 'reserved' },
    null,
    { phase: 'sending' },
    { taskId: 't-bad', phase: 'bogus-phase' },
  ]));
  api.store.tasks.push(makeTask({ id: 't-idle', status: 'doing', groupId: 'g-idle', group: { id: 'g-idle' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 0, '残缺预留条目不得误放开主管兜底唤醒');
  for (const d of effectDisposers) d();
});

test('退避等待与结果不明预留保守阻断唤醒', async () => {
  const calls = [];
  const roomStates = new Map([['g-idle', { status: 'present', room: { active: false } }]]);
  const { api, effectDisposers, dir } = setup({ roomStates, dispatchCalls: calls });
  fs.writeFileSync(path.join(dir, 'crazy-reservations.json'), JSON.stringify([
    { taskId: 't-back', phase: 'reserved', nextRetryAt: Date.now() + 60_000 },
    { taskId: 't-amb', phase: 'creating', ensureAmbiguous: true },
  ]));
  api.store.tasks.push(makeTask({ id: 't-idle', status: 'doing', groupId: 'g-idle', group: { id: 'g-idle' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 0, '退避/不明预留应保守抑制唤醒');
  for (const d of effectDisposers) d();
});

test('巡检查询期间任务换绑到活跃新群：旧群 missing 不套用新群，不误解绑/误唤醒', async () => {
  const calls = [];
  const roomStates = new Map([
    ['g-old', { status: 'missing' }],
    ['g-new', { status: 'present', room: { active: true } }],
  ]);
  const { api, effectDisposers } = setup({
    roomStates, dispatchCalls: calls,
    onQuery: (groupId) => {
      // 查询旧群期间：任务被并发换绑到活跃新群 g-new。
      if (groupId === 'g-old') {
        const t = api.store.get('t-x');
        if (t && t.groupId === 'g-old') {
          api.store.update('t-x', { groupId: 'g-new', group: { id: 'g-new' } });
        }
      }
    },
  });
  api.store.tasks.push(makeTask({ id: 't-x', status: 'doing', groupId: 'g-old', group: { id: 'g-old' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  const task = api.store.get('t-x');
  assert.equal(task.status, 'doing', '换绑到新群的任务不得被退回 todo');
  assert.equal(task.groupId, 'g-new', '旧群 missing 状态不得清空新群绑定');
  assert.equal(calls.length, 0, '活跃新群上的任务不得触发主管兜底唤醒');
  for (const d of effectDisposers) d();
});

test('巡检期间新增 active doing 群：判定前重读复核，不误唤醒', async () => {
  const calls = [];
  const roomStates = new Map([
    ['g-idle', { status: 'present', room: { active: false } }],
    ['g-late', { status: 'present', room: { active: true } }],
  ]);
  const { api, effectDisposers } = setup({
    roomStates, dispatchCalls: calls,
    onQuery: () => {
      // 首轮快照外：名册被查询时新加入一个在跑 doing（模拟巡检期间新增 / 恢复中工作）。
      if (!api.store.get('t-late')) {
        api.store.tasks.push(makeTask({ id: 't-late', status: 'doing', groupId: 'g-late', group: { id: 'g-late' } }));
      }
    },
  });
  api.store.tasks.push(makeTask({ id: 't-idle', status: 'doing', groupId: 'g-idle', group: { id: 'g-idle' } }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 0, '快照外新增的 active doing 应被复核识别，不得误唤醒主管');
  for (const d of effectDisposers) d();
});

test('重查名册 missing→active：最新在跑状态参与判定，不误唤醒', async () => {
  const calls = [];
  const roomStates = new Map([['g-m', { status: 'missing' }]]);
  let visits = 0;
  const { api, effectDisposers } = setup({
    roomStates, dispatchCalls: calls,
    onQuery: (g) => {
      if (g !== 'g-m') return;
      visits++;
      // 第二次（回收段锁外重查）名册已变为 active。
      if (visits === 2) roomStates.set('g-m', { status: 'present', room: { active: true } });
    },
  });
  api.store.tasks.push(makeTask({ id: 't-m', status: 'doing', groupId: 'g-m', group: { id: 'g-m' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(api.store.get('t-m').status, 'doing', '重查为 active 不得回收');
  assert.equal(calls.length, 0, '重查在跑的任务不得触发兜底唤醒');
  for (const d of effectDisposers) d();
});

test('重查名册 missing→unknown：整轮跳过唤醒与回收', async () => {
  const calls = [];
  const roomStates = new Map([['g-m', { status: 'missing' }]]);
  let visits = 0;
  const { api, effectDisposers } = setup({
    roomStates, dispatchCalls: calls,
    onQuery: (g) => {
      if (g !== 'g-m') return;
      visits++;
      if (visits === 2) roomStates.delete('g-m'); // 重查未命中 → unknown
    },
  });
  api.store.tasks.push(makeTask({ id: 't-m', status: 'doing', groupId: 'g-m', group: { id: 'g-m' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(api.store.get('t-m').status, 'doing', 'unknown 不得回收 doing');
  assert.equal(calls.length, 0, 'unknown 整轮跳过，不得唤醒');
  for (const d of effectDisposers) d();
});

test('idle 群换绑 active 群：换绑中任务视为在跑，不误唤醒', async () => {
  const calls = [];
  const roomStates = new Map([
    ['g-idle', { status: 'present', room: { active: false } }],
    ['g-active', { status: 'present', room: { active: true } }],
  ]);
  const { api, effectDisposers } = setup({
    roomStates, dispatchCalls: calls,
    onQuery: (g) => {
      if (g === 'g-idle') {
        const t = api.store.get('t-i');
        if (t && t.groupId === 'g-idle') {
          api.store.update('t-i', { groupId: 'g-active', group: { id: 'g-active' } });
        }
      }
    },
  });
  api.store.tasks.push(makeTask({ id: 't-i', status: 'doing', groupId: 'g-idle', group: { id: 'g-idle' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  const task = api.store.get('t-i');
  assert.equal(task.status, 'doing', '换绑任务不得被退回 todo');
  assert.equal(task.groupId, 'g-active', '应保留新群绑定');
  assert.equal(calls.length, 0, '换绑到活跃群的任务不得触发兜底唤醒');
  for (const d of effectDisposers) d();
});

test('任一孤儿重查 unknown：整轮跳过回收，其余孤儿不得被退回 todo', async () => {
  const calls = [];
  const roomStates = new Map([
    ['g-a', { status: 'missing' }],
    ['g-b', { status: 'missing' }],
  ]);
  let visitsA = 0;
  const { api, effectDisposers } = setup({
    roomStates, dispatchCalls: calls,
    onQuery: (g) => {
      if (g !== 'g-a') return;
      visitsA++;
      // 第二次（回收段锁外重查）g-a 已不可达 → unknown；g-b 仍 missing。
      if (visitsA === 2) roomStates.delete('g-a');
    },
  });
  api.store.tasks.push(makeTask({ id: 't-a', status: 'doing', groupId: 'g-a', group: { id: 'g-a' } }));
  api.store.tasks.push(makeTask({ id: 't-b', status: 'doing', groupId: 'g-b', group: { id: 'g-b' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(api.store.get('t-a').status, 'doing', 'g-a unknown 不得回收');
  assert.equal(api.store.get('t-b').status, 'doing', 'g-b 同轮不得被回收：任一 unknown 整轮跳过回收');
  assert.equal(calls.length, 0, 'unknown 整轮跳过，不得唤醒主管');
  for (const d of effectDisposers) d();
});

test('第二次名册查询期间新增 active doing：未取得权威状态，保守跳过不唤醒', async () => {
  const calls = [];
  const roomStates = new Map([
    ['g-idle', { status: 'present', room: { active: false } }],
    ['g-missing', { status: 'missing' }],
    ['g-late', { status: 'present', room: { active: true } }],
  ]);
  let visitsMissing = 0;
  const { api, effectDisposers } = setup({
    roomStates, dispatchCalls: calls,
    onQuery: (g) => {
      if (g !== 'g-missing') return;
      visitsMissing++;
      // 第二次（孤儿重查）期间新增一个在跑 doing，本轮快照与重查均未覆盖它的名册状态。
      if (visitsMissing === 2 && !api.store.get('t-late')) {
        api.store.tasks.push(makeTask({ id: 't-late', status: 'doing', groupId: 'g-late', group: { id: 'g-late' } }));
      }
    },
  });
  api.store.tasks.push(makeTask({ id: 't-idle', status: 'doing', groupId: 'g-idle', group: { id: 'g-idle' } }));
  api.store.tasks.push(makeTask({ id: 't-orphan', status: 'doing', groupId: 'g-missing', group: { id: 'g-missing' } }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  assert.equal(calls.length, 0, '最终 doing 集合存在未取得有效状态的任务，应保守跳过唤醒');
  assert.equal(api.store.get('t-idle').status, 'doing', 'inconclusive 整轮跳过回收');
  assert.equal(api.store.get('t-orphan').status, 'doing', 'inconclusive 整轮跳过回收');
  assert.equal(api.store.get('t-late').status, 'doing', '查询期新增的在跑任务不得被回收');
  for (const d of effectDisposers) d();
});

test('原无群 doing 查询期间绑定活跃群：新群绑定不被清空，不退回 todo', async () => {
  const calls = [];
  const roomStates = new Map([
    ['g-idle', { status: 'present', room: { active: false } }],
    ['g-new', { status: 'present', room: { active: true } }],
  ]);
  const { api, effectDisposers } = setup({
    roomStates, dispatchCalls: calls,
    onQuery: (g) => {
      // 名册查询阶段，原本无真实群的任务被并发绑定到活跃新群 g-new。
      if (g === 'g-idle' && !api.store.get('t-new')?.groupId) {
        api.store.update('t-new', { groupId: 'g-new', group: { id: 'g-new' } });
      }
    },
  });
  api.store.tasks.push(makeTask({ id: 't-idle', status: 'doing', groupId: 'g-idle', group: { id: 'g-idle' } }));
  api.store.tasks.push(makeTask({ id: 't-new', status: 'doing' }));
  api.store.tasks.push(makeTask({ id: 't-todo', status: 'todo' }));

  await api.runMaintenanceSweep();

  const task = api.store.get('t-new');
  assert.equal(task.status, 'doing', '查询期间绑到新群的任务不得退回 todo');
  assert.equal(task.groupId, 'g-new', '新群绑定不得被清空');
  assert.equal(calls.length, 0, '活跃新群上的任务不得触发主管兜底唤醒');
  for (const d of effectDisposers) d();
});

test('卸载后挂起名册查询返回：不写盘、不回收、不派发主管唤醒', async () => {
  const calls = [];
  const hangResolver = { resolve: null };
  const { api, effectDisposers } = setup({ dispatchCalls: calls, roomHang: true, hangResolver });
  api.store.tasks.push(makeTask({ id: 't-uni', status: 'doing', groupId: 'g-uni', group: { id: 'g-uni' } }));

  // 启动巡检并进入悬挂的名册查询。
  const sweepP = api.runMaintenanceSweep();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // 插件卸载：置失效标志，清巡检 / 宽限复查定时器并释放 watcher。
  for (const d of effectDisposers) d();

  // 释放悬挂查询（返回 missing，正常路径本会回收孤儿并停摆唤醒）。
  hangResolver.resolve({ status: 'missing' });
  await sweepP;

  const task = api.store.get('t-uni');
  assert.equal(task.status, 'doing', '卸载后查询结果不得回收写盘');
  assert.equal(task.groupId, 'g-uni', '卸载后不得清空群绑定');
  assert.equal(calls.length, 0, '卸载后不得派发主管唤醒');
});

test('卸载后回收循环中止：剩余孤儿 doing 不被回收到 todo', async () => {
  const calls = [];
  const { api, effectDisposers } = setup({ dispatchCalls: calls });
  api.store.tasks.push(makeTask({ id: 't-o1', status: 'doing' }));
  api.store.tasks.push(makeTask({ id: 't-o2', status: 'doing' }));

  // 巡检到达回收阶段前插件已卸载：失效标志在循环头与板门锁回调内双重核对，
  // 剩余孤儿不得再被回收写盘、不得派发唤醒。
  for (const d of effectDisposers) d();
  await api.runMaintenanceSweep();

  assert.equal(api.store.get('t-o1').status, 'doing', '卸载后首个孤儿不得回收');
  assert.equal(api.store.get('t-o2').status, 'doing', '卸载后剩余孤儿不得回收');
  assert.equal(calls.length, 0, '卸载后不得派发主管唤醒');
});
