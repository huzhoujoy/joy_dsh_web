/**
 * 阶段二 A 三模块单测（t_50332908）：human-status-watcher / last-assignee-store /
 * crazy-dispatcher。全部数据落 os.tmpdir() mkdtemp，绝不碰生产状态文件与生产数据。
 * 调度器全依赖注入：假宿主 / 假名册 / 假任务面 / 假定时器，零真实等待（除 watcher
 * 轮询兜底用带截止时间的等待）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createHumanStatusWatcher, parseHumanStatus, HUMAN_STATUS_MODES, DEFAULT_HUMAN_STATUS_FILE,
} from '../src/human-status-watcher.mjs';
import { createLastAssigneeStore } from '../src/last-assignee-store.mjs';
import {
  createCrazyDispatcher, hasRealGroup, defaultNotice, defaultGroupName,
  HOST_TASK_ERROR_CODES, HOST_ROUND_ERROR_CODES, DEFAULT_MAX_CONCURRENT,
} from '../src/crazy-dispatcher.mjs';

// ---------- 工具 ----------
function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function silentLogger() {
  const warns = [];
  const infos = [];
  return {
    warns, infos,
    warn: (...args) => warns.push(args),
    info: (...args) => infos.push(args),
    log: (...args) => infos.push(args),
  };
}

function makeHuman(mode) {
  return {
    readStatus: () => ({ mode, updatedAt: null, problem: null }),
    readMode: () => mode,
    isCrazy: () => mode === 'crazy',
  };
}

function makeBots() {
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

function hostError(code, message) {
  return Object.assign(new Error(message || code), { code });
}

function makeHost(opts) {
  const o = opts || {};
  const calls = { ensure: [], send: [] };
  const host = {
    ensureMiniBoardRoom: async (spec) => {
      calls.ensure.push(spec);
      if (typeof o.ensure === 'function') return o.ensure(spec, calls.ensure.length);
      return { status: 'created', room: { id: 'g-' + spec.taskId, name: spec.name } };
    },
    sendMiniBoardFirstMessage: async (input) => {
      calls.send.push(input);
      if (typeof o.send === 'function') return o.send(input, calls.send.length);
      return { status: 'confirmed', groupId: input.groupId, requestId: input.requestId, replayed: false };
    },
  };
  return { host, calls };
}

/** 组装被测调度器：state 可变（mode/tasks 注入闭包），schedule 只捕获不执行。 */
function makeDispatcher(over) {
  const o = over || {};
  const state = {
    tasks: o.tasks || [],
    bots: o.bots || makeBots(),
    mode: o.mode === undefined ? 'crazy' : o.mode,
    store: o.store === undefined ? null : o.store,
    markDoing: [],
    events: [],
    schedules: [],
  };
  const { host, calls } = makeHost(o.hostOpts);
  const logger = o.logger || silentLogger();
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
    logger,
    onEvent: (e) => state.events.push(e),
    schedule: (fn, ms) => { state.schedules.push({ fn, ms }); return state.schedules.length; },
    ...(o.dispatcherOpts || {}),
  });
  return {
    dispatcher, state, host, calls, logger,
    setMode: (m) => { state.mode = m; },
    eventsOfType: (type) => state.events.filter((e) => e.type === type),
  };
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// =====================================================================
// 一、human-status-watcher
// =====================================================================

test('parseHumanStatus：三态合法；坏 JSON / 非对象 / 未知 mode 分别判 corrupt / unknown-mode', () => {
  assert.deepEqual(HUMAN_STATUS_MODES, ['normal', 'yolo', 'crazy']);
  assert.deepEqual(parseHumanStatus('{"mode":"crazy","updatedAt":"X"}'), { mode: 'crazy', updatedAt: 'X', problem: null });
  assert.equal(parseHumanStatus('not json{').problem, 'corrupt');
  assert.equal(parseHumanStatus('[1,2]').problem, 'corrupt');
  assert.equal(parseHumanStatus('"plain"').problem, 'corrupt');
  const unknown = parseHumanStatus('{"mode":"panic","updatedAt":"X"}');
  assert.equal(unknown.mode, null);
  assert.equal(unknown.problem, 'unknown-mode');
  assert.equal(unknown.raw, 'panic');
  assert.ok(DEFAULT_HUMAN_STATUS_FILE.endsWith(path.join('.dsh', 'human-status.json')));
});

test('watcher：文件缺失 → mode null + problem missing + 非 crazy，告警限频只记一次', () => {
  const file = path.join(tmpDir('hs-w-'), 'human-status.json');
  const logger = silentLogger();
  const w = createHumanStatusWatcher({ humanStatusFile: file, pollIntervalMs: 0, logger });
  const s1 = w.readStatus();
  w.readStatus();
  w.readStatus();
  assert.equal(s1.mode, null);
  assert.equal(s1.problem, 'missing');
  assert.equal(w.isCrazy(), false);
  assert.equal(logger.warns.length, 1, '缺失告警必须限频（3 次读取只记 1 条）');
  w.close();
});

test('watcher：损坏 JSON 与未知 mode 一律判非 crazy 并记录原因', () => {
  const dir = tmpDir('hs-w-');
  const file = path.join(dir, 'human-status.json');
  const logger = silentLogger();
  const w = createHumanStatusWatcher({ humanStatusFile: file, pollIntervalMs: 0, warnIntervalMs: 0, logger });
  fs.writeFileSync(file, '{"mode":');
  assert.equal(w.readStatus().problem, 'corrupt');
  assert.equal(w.isCrazy(), false);
  fs.writeFileSync(file, '{"mode":"panic"}');
  const s = w.readStatus();
  assert.equal(s.problem, 'unknown-mode');
  assert.equal(s.mode, null);
  assert.equal(w.readMode(), null);
  assert.equal(w.isCrazy(), false);
  assert.ok(logger.warns.length >= 2, 'corrupt 与 unknown-mode 都要记录');
  w.close();
});

test('watcher：start 首次读取即发事件；原子 rename 替换后（轮询兜底）读到疯狂态；同值不重复发', async () => {
  const dir = tmpDir('hs-w-');
  const file = path.join(dir, 'human-status.json');
  fs.writeFileSync(file, JSON.stringify({ mode: 'normal', updatedAt: 'T0' }));
  const events = [];
  const w = createHumanStatusWatcher({
    humanStatusFile: file, pollIntervalMs: 30,
    onModeChange: (e) => events.push(e), logger: silentLogger(),
  });
  w.start();
  w.start(); // 幂等
  assert.equal(events.length, 1, 'start 首次读取立即发一个事件（且重复 start 不重发）');
  assert.equal(events[0].mode, 'normal');
  // 原子替换：临时文件 + rename（生产插件的写入形态）
  const tmp = path.join(dir, 'human-status.json.tmp-999');
  fs.writeFileSync(tmp, JSON.stringify({ mode: 'crazy', updatedAt: 'T1' }));
  fs.renameSync(tmp, file);
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !events.some((e) => e.mode === 'crazy')) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(events.some((e) => e.mode === 'crazy'), '轮询兜底必须读到 rename 后的疯狂态');
  assert.equal(w.isCrazy(), true);
  const count = events.length;
  fs.writeFileSync(file, JSON.stringify({ mode: 'crazy', updatedAt: 'T2' })); // 同值重写
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(events.length, count, 'mode 未变化不得重复发事件');
  w.close();
  w.close(); // 幂等
});

test('watcher：close 后 start 无效，readStatus 仍可用（纯读）', () => {
  const dir = tmpDir('hs-w-');
  const file = path.join(dir, 'human-status.json');
  fs.writeFileSync(file, JSON.stringify({ mode: 'yolo' }));
  const w = createHumanStatusWatcher({ humanStatusFile: file, pollIntervalMs: 0, logger: silentLogger() });
  w.start();
  w.close();
  w.start();
  assert.equal(w.readMode(), 'yolo');
  assert.equal(w.isCrazy(), false);
});

// =====================================================================
// 二、last-assignee-store
// =====================================================================

test('store：缺失/损坏返回 null 并记录原因，绝不塞假值', () => {
  const dir = tmpDir('la-s-');
  const logger = silentLogger();
  const store = createLastAssigneeStore({ dataFile: path.join(dir, 'last-assignee.json'), logger, warnIntervalMs: 0 });
  assert.equal(store.read(), null);
  assert.equal(logger.warns.length, 1);
  fs.writeFileSync(store.file, 'broken{');
  assert.equal(store.read(), null);
  fs.writeFileSync(store.file, '{"noRoles":true}');
  assert.equal(store.read(), null);
  assert.ok(logger.warns.length >= 3);
});

test('store：save → read 往返 + 归一（trim/去重/丢空）+ 注入时间戳', async () => {
  const dir = tmpDir('la-s-');
  let tick = 0;
  const store = createLastAssigneeStore({ dataFile: path.join(dir, 'last-assignee.json'), logger: silentLogger(), now: () => 'T' + (++tick) });
  const saved = await store.save({ owner: [' Zeta ', 'Zeta', ''], rd: null, qa: 'Eta' });
  // t_39732d30：save 恒写全 6 键（缺席/rd:null 归一为 []）。
  assert.deepEqual(saved.roles, { owner: ['Zeta'], pm: [], tl: [], rd: [], qa: ['Eta'], uat: [] });
  assert.equal(saved.updatedAt, 'T1');
  const read = store.read();
  assert.deepEqual(read.roles, { owner: ['Zeta'], pm: [], tl: [], rd: [], qa: ['Eta'], uat: [] });
  assert.equal(read.updatedAt, 'T1');
});

test('store：重启恢复（新实例读同一文件）+ 原子写无 .tmp 残留 + 并发 save 串行不撕裂', async () => {
  const dir = tmpDir('la-s-');
  const file = path.join(dir, 'last-assignee.json');
  let tick = 0;
  const now = () => 'T' + (++tick);
  const s1 = createLastAssigneeStore({ dataFile: file, logger: silentLogger(), now });
  await s1.save({ owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] });
  const s2 = createLastAssigneeStore({ dataFile: file, logger: silentLogger(), now });
  assert.deepEqual(s2.read().roles, { owner: ['Zeta'], pm: [], tl: [], rd: ['Eta'], qa: ['Theta'], uat: [] }, '重启后必须恢复');
  // 并发 5 次 save：全部成功、最终文件是合法 JSON 且为最后一次记录
  await Promise.all([
    s2.save({ owner: ['A1'] }), s2.save({ owner: ['A2'] }), s2.save({ owner: ['A3'] }),
    s2.save({ owner: ['A4'] }), s2.save({ owner: ['A5'] }),
  ]);
  const final = s2.read();
  assert.deepEqual(final.roles.owner, ['A5'], '串行写入：最终记录必须是最后一次 save');
  assert.ok(!fs.readdirSync(dir).some((f) => f.includes('.tmp-')), '不得残留临时文件');
});

// =====================================================================
// 三、crazy-dispatcher
// =====================================================================

test('hasRealGroup：ready_spec 不算真实群；有 groupId 且非 ready_spec 才算', () => {
  assert.equal(hasRealGroup({}), false);
  assert.equal(hasRealGroup({ groupId: 'g1' }), true);
  assert.equal(hasRealGroup({ groupId: 'g1', group: { status: 'ready_spec' } }), false);
  assert.equal(hasRealGroup({ group: { id: 'g2', status: 'created_unsent' } }), true);
});

test('defaultNotice / defaultGroupName：四行公告与 60 字群名口径', () => {
  const notice = defaultNotice({ id: 't9', title: '标题', description: '' });
  const lines = notice.split('\n');
  assert.equal(lines.length, 4);
  assert.ok(lines[2].endsWith('（无）'));
  const long = defaultGroupName({ id: 't9', title: 'x'.repeat(100) });
  assert.equal(long.length, 60);
});

test('调度器：FIFO 选单（createdAt 升序、同时间按 id、无时间排末尾）', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const env = makeDispatcher({
    tasks: [
      makeTask({ id: 'late', createdAt: '2026-03-01T00:00:00Z', roles }),
      makeTask({ id: 'early', createdAt: '2026-01-01T00:00:00Z', roles }),
      makeTask({ id: 'mid', createdAt: '2026-02-01T00:00:00Z', roles }),
      makeTask({ id: 'noTime', createdAt: 'not-a-date', roles }),
    ],
  });
  const res = await env.dispatcher.runOnce();
  assert.equal(res.admitted, 3, '容量上限 3');
  assert.deepEqual(env.calls.ensure.map((s) => s.taskId), ['early', 'mid', 'late'], 'FIFO：无时间旧单排末尾');
});

test('调度器：容量门禁 doing+预留 <= 3；存量 doing > 3 暂停准入', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const tasks = [1, 2, 3, 4, 5].map((n) => makeTask({ id: 't' + n, createdAt: '2026-01-0' + n + 'T00:00:00Z', roles }));
  const env = makeDispatcher({ tasks });
  const res = await env.dispatcher.runOnce();
  assert.equal(res.admitted, 3);
  assert.equal(env.calls.ensure.length, 3);
  assert.equal(env.state.markDoing.length, 3);
  assert.equal(env.eventsOfType('capacity').length >= 1, true, '第 4 单须记容量事件');

  // 存量 doing 已超上限：暂停准入（自然收敛）
  const overTasks = [
    makeTask({ id: 'd1', status: 'doing', roles }), makeTask({ id: 'd2', status: 'doing', roles }),
    makeTask({ id: 'd3', status: 'doing', roles }), makeTask({ id: 'd4', status: 'doing', roles }),
    makeTask({ id: 'todo1', roles }),
  ];
  const env2 = makeDispatcher({ tasks: overTasks });
  const res2 = await env2.dispatcher.runOnce();
  assert.equal(res2.admitted, 0);
  assert.equal(env2.calls.ensure.length, 0, '存量 >3 时严禁再准入');
  assert.ok(env2.eventsOfType('capacity').some((e) => String(e.reason).includes('doing-above-cap')));
});

test('调度器：角色解析优先级 显式 > store > 历史回退（历史排除排队 todo 任务）', async () => {
  // 显式优先于 store
  const envExplicit = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles: { owner: ['Zeta'], rd: [], qa: [] } })],
    store: { read: () => ({ roles: { owner: ['Theta'], rd: ['Eta'], qa: ['Iota'] }, updatedAt: 'T' }) },
  });
  // rd/qa 显式为空 → store 补位
  await envExplicit.dispatcher.runOnce();
  assert.equal(envExplicit.calls.ensure.length, 1);
  assert.equal(envExplicit.calls.ensure[0].adminId, 'b1', 'Owner 显式 Zeta 优先于 store 的 Theta');
  assert.deepEqual(envExplicit.calls.ensure[0].memberIds, ['b1', 'b2', 'b4'], 'rd/qa 由 store 补位（Eta/Theta→Iota）');

  // store 缺失 → 历史回退（done 旧单提供历史）
  const historyTasks = [
    makeTask({ id: 'cur', createdAt: '2026-02-01T00:00:00Z', roles: { owner: [], rd: [], qa: [] } }),
    makeTask({ id: 'old', status: 'done', createdAt: '2025-01-01T00:00:00Z', roles: { owner: ['Kappa'], rd: ['Lambda'], qa: ['Iota'] } }),
  ];
  const envHistory = makeDispatcher({ tasks: historyTasks, store: null });
  const resH = await envHistory.dispatcher.runOnce();
  assert.equal(resH.admitted, 1);
  assert.equal(envHistory.calls.ensure[0].adminId, 'b5', '历史回退 owner=Kappa');
  assert.deepEqual(envHistory.calls.ensure[0].memberIds, ['b5', 'b6', 'b4']);

  // 无历史时，排队单即使包含合法的 Owner/RD，也不能供其他单回退。
  const blocked = [
    makeTask({ id: 'cur', createdAt: '2026-02-01T00:00:00Z' }),
    makeTask({ id: 'queued', createdAt: '2026-01-15T00:00:00Z', roles: { owner: ['Kappa'], rd: ['Lambda'], qa: ['Ghost'] } }),
  ];
  const envBlocked = makeDispatcher({ tasks: blocked, store: null });
  const resB = await envBlocked.dispatcher.runOnce();
  assert.equal(resB.admitted, 0);
  assert.equal(envBlocked.calls.ensure.length, 0);
  assert.ok(envBlocked.eventsOfType('skip').some((e) => e.taskId === 'cur' && /role-owner-unresolved/.test(e.reason)));
  assert.ok(envBlocked.eventsOfType('skip').some((e) => e.taskId === 'queued' && /explicit-qa-not-in-roster/.test(e.reason)));
  assert.equal(blocked[0].status, 'todo', '跳过单保持 todo');
});

test('调度器：两种混排顺序都能复用记忆或有效历史，同轮按 FIFO 补满 3 席', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  for (const explicitId of ['t1', 't4']) {
    for (const source of ['store', 'history']) {
      const tasks = ['t1', 't2', 't3', 't4'].map((id) => makeTask({ id, ...(id === explicitId ? { roles } : {}) }));
      // 显式单排第一时，新转为 doing 的任务是唯一历史来源。
      if (source === 'history' && explicitId === 't4') {
        tasks.push(makeTask({ id: 'old', status: 'done', createdAt: '2025-01-01T00:00:00Z', roles }));
      }
      const env = makeDispatcher({
        tasks,
        store: source === 'store' ? { read: () => ({ roles }) } : null,
        dispatcherOpts: { listTasks: () => tasks.map((task) => ({ ...task })) },
      });
      const label = explicitId + '/' + source;
      assert.equal((await env.dispatcher.runOnce()).admitted, 3, label);
      assert.deepEqual(env.calls.ensure.map((spec) => spec.taskId), ['t1', 't2', 't3'], label);
      assert.deepEqual(env.calls.ensure.map((spec) => spec.memberIds), Array.from({ length: 3 }, () => ['b1', 'b2', 'b3']), label);
      assert.deepEqual(env.calls.send.map((input) => input.taskId), ['t1', 't2', 't3'], label);
      assert.deepEqual(tasks.slice(0, 4).map((task) => task.status), ['doing', 'doing', 'doing', 'todo'], label);
    }
  }
});

test('调度器：显式人选失效/同名歧义/私有 Bot → 整单跳过，绝不悄悄换人', async () => {
  const cases = [
    { roles: { owner: ['Ghost'], rd: ['Eta'], qa: ['Theta'] }, expect: /explicit-owner-not-in-roster/ },
    { roles: { owner: ['dup'], rd: ['Eta'], qa: ['Theta'] }, expect: /explicit-owner-ambiguous/, dupBots: true },
    { roles: { owner: ['Priv'], rd: ['Eta'], qa: ['Theta'] }, expect: /explicit-owner-private-bot/ },
  ];
  for (const c of cases) {
    const bots = c.dupBots
      ? makeBots().concat([{ id: 'x1', name: 'dup' }, { id: 'x2', name: 'Dup' }])
      : makeBots();
    const env = makeDispatcher({ tasks: [makeTask({ id: 't1', roles: c.roles })], bots });
    const res = await env.dispatcher.runOnce();
    assert.equal(res.admitted, 0);
    assert.equal(env.calls.ensure.length, 0);
    const skip = env.eventsOfType('skip')[0];
    assert.ok(skip && c.expect.test(skip.reason), '须记录明确原因：' + JSON.stringify(skip));
  }
});

test('调度器：成员校验 有效 Owner + 2-12 个不同可入群 Bot', async () => {
  // 同一 Bot 身兼三角色 → 去重后仅 1 个成员 < 2 → 跳过
  const envSame = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles: { owner: ['Zeta'], rd: ['Zeta'], qa: ['Zeta'] } })],
  });
  await envSame.dispatcher.runOnce();
  assert.equal(envSame.calls.ensure.length, 0);
  assert.ok(/members-below-min/.test(envSame.eventsOfType('skip')[0].reason));

  // 13 个不同 Bot > 12 → 跳过
  const many = [];
  for (let i = 0; i < 13; i += 1) many.push({ id: 'm' + i, name: 'Bot' + i });
  const envMany = makeDispatcher({
    tasks: [makeTask({
      id: 't1',
      roles: { owner: many.slice(0, 12).map((b) => b.name), rd: ['Bot12'], qa: ['Bot12'] },
    })],
    bots: many,
  });
  await envMany.dispatcher.runOnce();
  assert.equal(envMany.calls.ensure.length, 0);
  assert.ok(/members-above-max/.test(envMany.eventsOfType('skip')[0].reason));
});

test('调度器：任务级错误跳过该单继续下一单；宿主级错误整轮退避且不再准入', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  // 任务级：room-gone → 跳过 t1，t2 正常确认
  const envTask = makeDispatcher({
    tasks: [
      makeTask({ id: 't1', createdAt: '2026-01-01T00:00:00Z', roles }),
      makeTask({ id: 't2', createdAt: '2026-01-02T00:00:00Z', roles }),
    ],
    hostOpts: {
      ensure: (spec, n) => {
        if (spec.taskId === 't1') throw hostError('mini-board/room-gone');
        return { status: 'created', room: { id: 'g-t2' } };
      },
    },
  });
  const resT = await envTask.dispatcher.runOnce();
  assert.equal(resT.admitted, 1, '任务级错误不阻断后续单');
  assert.equal(envTask.calls.ensure.length, 2);
  assert.equal(envTask.eventsOfType('task-error').length, 1);
  assert.equal(envTask.state.tasks[0].status, 'todo', '失败单保持 todo');
  assert.equal(envTask.state.markDoing.length, 1);
  assert.equal(envTask.dispatcher.getBackoffMs(), 0, '纯任务级错误不退避');

  // 宿主级：host-unavailable → 保留预留、整轮退避、不再准入下一单
  let clock = 1_000_000; // 可控时钟：退避截止时间基于它，测试可越过退避期
  const envHost = makeDispatcher({
    tasks: [
      makeTask({ id: 't1', createdAt: '2026-01-01T00:00:00Z', roles }),
      makeTask({ id: 't2', createdAt: '2026-01-02T00:00:00Z', roles }),
    ],
    hostOpts: { ensure: () => { throw hostError('mini-board/host-unavailable'); } },
    dispatcherOpts: { now: () => clock },
  });
  await envHost.dispatcher.runOnce();
  assert.equal(envHost.calls.ensure.length, 1, '宿主级错误立即整轮停止');
  assert.equal(envHost.dispatcher.getReservations().length, 1, '宿主不可用时保留原预留供恢复');
  assert.deepEqual(envHost.state.schedules.map((s) => s.ms), [5000], '指数退避 5s 起');
  assert.equal(envHost.dispatcher.getBackoffMs(), 5000);

  // 缺陷 3：退避期内 runOnce 被 backoffUntil 拦截，绝不提前重打宿主、不累计退避
  const skipped = await envHost.dispatcher.runOnce();
  assert.deepEqual(skipped, { skipped: 'backoff' });
  assert.equal(envHost.calls.ensure.length, 1, '退避期内不得重打宿主');
  assert.equal(envHost.dispatcher.getBackoffMs(), 5000, '退避期内不累计');

  // 退避递增：越过退避期连续两轮宿主级错误 → 10s；成功一轮后清零
  clock += 5000; // 越过 backoffUntil
  await envHost.dispatcher.runOnce();
  assert.equal(envHost.dispatcher.getBackoffMs(), 10000);
  envHost.host.ensureMiniBoardRoom = async (spec) => ({ status: 'created', room: { id: 'g-' + spec.taskId } });
  clock += 10000; // 越过第二次退避期
  await envHost.dispatcher.runOnce();
  assert.equal(envHost.dispatcher.getBackoffMs(), 0, '成功轮重置退避');
});

test('调度器：unconfirmed 保留预留，下轮原键对账（同 spec / 同 requestId 同文），严禁重建', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let failFirst = true;
  let clock = 1_000_000;
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })],
    hostOpts: {
      ensure: (spec) => {
        if (failFirst) throw hostError('mini-board/unconfirmed');
        return { status: 'existing', room: { id: 'g-t1' } };
      },
    },
    dispatcherOpts: { now: () => clock },
  });
  await env.dispatcher.runOnce();
  const resv = env.dispatcher.getReservations();
  assert.equal(resv.length, 1, 'unconfirmed 必须保留预留席位');
  assert.equal(resv[0].phase, 'creating');
  assert.equal(resv[0].nextRetryAt, clock + 5000);
  assert.equal(env.dispatcher.getBackoffMs(), 0);

  // 缺陷 3：退避期内 runOnce 被拦截，对账不得提前发生
  assert.equal((await env.dispatcher.runOnce()).reason, 'ok');
  assert.equal(env.calls.ensure.length, 1, '退避期内不得重打宿主对账');

  failFirst = false;
  clock += 5000; // 越过退避期，允许对账轮
  await env.dispatcher.runOnce(); // 对账轮
  assert.equal(env.dispatcher.getReservations().length, 0, '对账成功后释放预留');
  assert.equal(env.calls.ensure.length, 2);
  assert.deepEqual(env.calls.ensure[1], env.calls.ensure[0], '对账必须用原 spec 原键重试');
  assert.equal(env.state.markDoing.length, 1);
  assert.equal(env.state.markDoing[0].requestId, 'mini-board:t1:g-t1', '首发键固定 mini-board:<taskId>:<groupId>');
  assert.equal(env.dispatcher.getBackoffMs(), 0);
});

test('调度器：首发 unconfirmed 保留 requestId，重试同键同文', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let failSend = true;
  let clock = 1_000_000;
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })],
    hostOpts: {
      // 真实契约：确认回包必须回显 groupId/requestId（缺陷 2 严格校验的依据）。
      send: (input) => {
        if (failSend) throw hostError('mini-board/unconfirmed');
        return { status: 'confirmed', groupId: input.groupId, requestId: input.requestId, replayed: true };
      },
    },
    dispatcherOpts: { now: () => clock },
  });
  await env.dispatcher.runOnce();
  assert.equal(env.dispatcher.getReservations().length, 1);
  assert.equal(env.dispatcher.getReservations()[0].phase, 'sending');

  // 缺陷 3：退避期内 runOnce 被拦截
  assert.equal((await env.dispatcher.runOnce()).reason, 'ok');
  assert.equal(env.calls.send.length, 1, '退避期内不得重打宿主');

  failSend = false;
  clock += 5000; // 越过退避期
  await env.dispatcher.runOnce();
  assert.equal(env.calls.send.length, 2);
  assert.equal(env.calls.send[1].requestId, env.calls.send[0].requestId, '重试必须同 requestId');
  assert.equal(env.calls.send[1].text, env.calls.send[0].text, '重试必须同文');
  assert.equal(env.dispatcher.getReservations().length, 0);
});

test('调度器：退出 crazy 停止新单，但在途单按原任务对账收尾', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  // 第一单 ensure 期间退出 crazy → 第二单不再准入
  const env = makeDispatcher({
    tasks: [
      makeTask({ id: 't1', createdAt: '2026-01-01T00:00:00Z', roles }),
      makeTask({ id: 't2', createdAt: '2026-01-02T00:00:00Z', roles }),
    ],
    hostOpts: {
      ensure: (spec) => {
        env.setMode('yolo'); // 模拟宿主调用期间用户切回正常
        return { status: 'created', room: { id: 'g-' + spec.taskId } };
      },
    },
  });
  const res = await env.dispatcher.runOnce();
  assert.equal(env.calls.ensure.length, 1, '退出 crazy 后不得发起新的宿主调用');
  assert.equal(res.admitted, 1);
  assert.ok(env.eventsOfType('stop').length >= 1);

  // 在途 unconfirmed 预留 + 已退出 crazy → 对账仍须完成（收尾），但不准入新单
  let failFirst = true;
  let clock2 = 1_000_000;
  const env2 = makeDispatcher({
    mode: 'crazy',
    tasks: [makeTask({ id: 't1', roles }), makeTask({ id: 't2', createdAt: '2026-01-02T00:00:00Z', roles })],
    hostOpts: {
      ensure: (spec) => {
        if (failFirst) { failFirst = false; env2.setMode('normal'); throw hostError('mini-board/unconfirmed'); }
        return { status: 'existing', room: { id: 'g-' + spec.taskId } };
      },
    },
    dispatcherOpts: { now: () => clock2 },
  });
  await env2.dispatcher.runOnce();
  assert.equal(env2.dispatcher.getReservations().length, 1);
  env2.setMode('normal'); // 退出疯狂
  clock2 += 5000; // 越过退避期；在途对账不受退出 crazy 影响，仍须收尾
  await env2.dispatcher.runOnce();
  assert.equal(env2.dispatcher.getReservations().length, 0, '在途单必须按原任务对账收尾');
  assert.equal(env2.calls.ensure.length, 2, '收尾对账用原键重试一次');
  assert.equal(env2.state.markDoing.length, 1);
  assert.equal(env2.calls.send.length, 1, '退出 crazy 后不得为准入新单发起首发');
});

test('调度器：可合并唤醒（运行中多次 wake 只补跑一轮）+ 同单去重', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let release = null;
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })],
    hostOpts: {
      ensure: () => new Promise((resolve) => {
        release = () => resolve({ status: 'created', room: { id: 'g-t1' } });
      }),
    },
  });
  const p1 = env.dispatcher.runOnce(); // 卡在 ensure
  await flush();
  env.dispatcher.wake();
  env.dispatcher.wake(); // 多次唤醒合并为一个待办
  assert.equal(env.calls.ensure.length, 1);
  release();
  await p1;
  await flush();
  assert.equal(env.calls.ensure.length, 1, '合并唤醒只补跑一轮，且第二轮无候选不再建群');
  assert.ok(env.eventsOfType('confirmed').length === 1);
  assert.ok(env.eventsOfType('idle').length >= 1, '补跑轮以 no-candidates 收尾');
});

test('调度器：close 后不再执行；wake 无效', async () => {
  const env = makeDispatcher({ tasks: [makeTask({ id: 't1', roles: { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] } })] });
  env.dispatcher.close();
  assert.equal(env.dispatcher.isClosed(), true);
  const res = await env.dispatcher.runOnce();
  assert.deepEqual(res, { skipped: 'closed' });
  env.dispatcher.wake();
  await flush();
  assert.equal(env.calls.ensure.length, 0);
});

test('调度器常量：错误码分级与默认上限符合签批契约', () => {
  assert.deepEqual(HOST_TASK_ERROR_CODES, ['mini-board/invalid', 'mini-board/conflict', 'mini-board/room-gone', 'mini-board/cancelled']);
  assert.deepEqual(HOST_ROUND_ERROR_CODES, ['mini-board/unavailable', 'mini-board/unconfirmed']);
  assert.equal(DEFAULT_MAX_CONCURRENT, 3);
});

// =====================================================================
// 四、阶段二 A 返工回归（@codex 5 处缺陷闭环，antigravity 签批施工）
// =====================================================================

test('缺陷1回归：共享门禁 acquireSlot 容量上限 3，第 4 个自动预留被拒', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const env = makeDispatcher({
    tasks: [
      makeTask({ id: 't1', roles }), makeTask({ id: 't2', roles }),
      makeTask({ id: 't3', roles }), makeTask({ id: 't4', roles }),
    ],
  });
  // 连续取得 3 个自动预留
  const g1 = await env.dispatcher.acquireSlot(makeTask({ id: 't1', roles }), { spec: { taskId: 't1' } });
  const g2 = await env.dispatcher.acquireSlot(makeTask({ id: 't2', roles }), { spec: { taskId: 't2' } });
  const g3 = await env.dispatcher.acquireSlot(makeTask({ id: 't3', roles }), { spec: { taskId: 't3' } });
  assert.equal(g1.ok, true); assert.equal(g2.ok, true); assert.equal(g3.ok, true);
  // 第 4 席被容量门禁拒绝
  const g4 = await env.dispatcher.acquireSlot(makeTask({ id: 't4', roles }), { spec: { taskId: 't4' } });
  assert.equal(g4.ok, false);
  assert.equal(g4.capacity, true, '第 4 席必须是容量拒绝');
  assert.match(g4.reason, /at-cap/);
  // 释放一席后第 4 席可进
  await env.dispatcher.releaseSlot('t1');
  const g5 = await env.dispatcher.acquireSlot(makeTask({ id: 't4', roles }), { spec: { taskId: 't4' } });
  assert.equal(g5.ok, true, '释放后第 4 席可准入');
  assert.equal(env.dispatcher.getReservations().length, 3);
});

test('缺陷1回归：并发 acquireSlot 争抢，互斥锁保证至多 3 席成功', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const tasks = ['t1', 't2', 't3', 't4', 't5'].map((id) => makeTask({ id, roles }));
  const env = makeDispatcher({ tasks });
  const results = await Promise.all(tasks.map((t) => env.dispatcher.acquireSlot(t, { spec: { taskId: t.id } })));
  const okCount = results.filter((r) => r.ok).length;
  assert.equal(okCount, 3, '并发争抢至多 3 席成功（门禁互斥）');
  assert.equal(env.dispatcher.getReservations().length, 3);
});

test('缺陷2回归：首发回包 {status:"pending"} 绝不推进 doing，保席且不释放已建群', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let clock = 1_000_000;
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })],
    hostOpts: { send: () => ({ status: 'pending' }) }, // 非 confirmed 且无 groupId/requestId
    dispatcherOpts: { now: () => clock },
  });
  await env.dispatcher.runOnce();
  assert.equal(env.state.markDoing.length, 0, '{status:pending} 绝不进 doing');
  assert.equal(env.dispatcher.getReservations().length, 1, '未确认必须保席');
  const resv = env.dispatcher.getReservations()[0];
  assert.equal(resv.phase, 'sending');
  assert.ok(resv.groupId, 'ensure 已建群，即使首发 pending 也保留 groupId 待对账（防孤群）');
});

test('缺陷2回归：文件化 reservationStore 跨实例重启恢复在途预留并对账收尾', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const dir = tmpDir('resv-');
  const file = path.join(dir, 'reservations.json');
  const makeStore = () => ({
    read: () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return []; } },
    write: (list) => { fs.writeFileSync(file, JSON.stringify(list)); },
  });
  let failFirst = true;
  const hostOpts = {
    ensure: () => {
      if (failFirst) throw hostError('mini-board/unconfirmed');
      return { status: 'existing', room: { id: 'g-t1' } };
    },
  };
  // 实例 1：建群未确认 → 预留落盘（phase creating）
  let clock = 1_000_000;
  const env1 = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })], hostOpts,
    dispatcherOpts: { now: () => clock, reservationStore: makeStore() },
  });
  await env1.dispatcher.runOnce();
  assert.equal(env1.dispatcher.getReservations().length, 1);
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(persisted.length, 1, '预留必须落盘');
  assert.equal(persisted[0].phase, 'creating');
  assert.equal(persisted[0].taskId, 't1');
  env1.dispatcher.close();

  // 实例 2（模拟重启）：加载持久化预留并对账收尾
  failFirst = false;
  const env2 = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })], hostOpts,
    dispatcherOpts: { now: () => clock, reservationStore: makeStore() },
  });
  await env2.dispatcher.runOnce();
  assert.equal(env2.calls.ensure.length, 0, '重启尊重已落盘的重试截止时间');
  clock = persisted[0].nextRetryAt;
  await env2.dispatcher.runOnce();
  assert.equal(env2.calls.ensure.length, 1);
  assert.deepEqual(env2.calls.ensure[0], env1.calls.ensure[0]);
  assert.equal(env2.state.markDoing.length, 1, '对账收尾后推进 doing');
  assert.equal(env2.dispatcher.getReservations().length, 0, '对账完成释放预留');
});

test('缺陷2回归：预留后建群前退出 crazy → 立即释放预留，绝不误建群', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const dir = tmpDir('resv-rel-');
  const file = path.join(dir, 'reservations.json');
  const store = {
    read: () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return []; } },
    write: (list) => { fs.writeFileSync(file, JSON.stringify(list)); },
  };
  // 手工构造一条 phase='reserved'（ensure 未发起）的持久化预留
  fs.writeFileSync(file, JSON.stringify([{
    taskId: 't1', spec: { taskId: 't1', memberIds: ['b1', 'b2', 'b3'], adminId: 'b1' },
    firstText: 'x', members: [], roles: { owner: ['Zeta'], rd: [], qa: [] },
    phase: 'reserved', groupId: null, requestId: null, startedAt: 1,
  }]));
  let clock = 1_000_000;
  const env = makeDispatcher({
    mode: 'normal', // 已退出 crazy
    tasks: [makeTask({ id: 't1', roles })], hostOpts: {},
    dispatcherOpts: { now: () => clock, reservationStore: store },
  });
  await env.dispatcher.runOnce();
  assert.equal(env.calls.ensure.length, 0, '退出 crazy 后 reserved 预留绝不得建群');
  assert.equal(env.dispatcher.getReservations().length, 0, 'reserved 预留立即释放');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 0, '释放后落盘清空');
});

test('缺陷3回归：退避定时器触发 wake 恢复对账；退避期内 wake 被拦截', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let failFirst = true;
  let clock = 1_000_000;
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })],
    hostOpts: {
      ensure: () => {
        if (failFirst) { failFirst = false; throw hostError('mini-board/unconfirmed'); }
        return { status: 'existing', room: { id: 'g-t1' } };
      },
    },
    dispatcherOpts: { now: () => clock },
  });
  await env.dispatcher.runOnce(); // 首轮 unconfirmed → 保席 + 退避 5000，定时器已捕获
  assert.equal(env.dispatcher.getReservations().length, 1);
  assert.equal(env.state.schedules.length, 1, '退避定时器已捕获');

  // 退避期内 wake 被拦截（不重打宿主）
  env.dispatcher.wake();
  await flush();
  assert.equal(env.calls.ensure.length, 1, '退避期内 wake 不得重打宿主');

  // 退避到期：触发已捕获的定时器（内部 wake → runOnce）恢复对账
  clock += 5000;
  env.state.schedules[0].fn();
  await flush();
  assert.equal(env.calls.ensure.length, 2, '退避到期定时器触发对账重试');
  assert.equal(env.state.markDoing.length, 1, '对账收尾推进 doing');
  assert.equal(env.dispatcher.getReservations().length, 0);
});

test('缺陷3回归：退出 crazy 后在途对账持续失败 → 继续按退避续约重试（不断链）', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let clock = 1_000_000;
  const env = makeDispatcher({
    mode: 'crazy',
    tasks: [makeTask({ id: 't1', roles })],
    hostOpts: { ensure: () => { throw hostError('mini-board/unconfirmed'); } }, // 一直 unconfirmed → 保席
    dispatcherOpts: { now: () => clock },
  });
  await env.dispatcher.runOnce(); // 首轮 unconfirmed → 保席 + 退避 5000
  assert.equal(env.dispatcher.getReservations().length, 1);
  env.setMode('normal'); // 退出疯狂
  clock += 5000; // 越过退避期
  await env.dispatcher.runOnce(); // 对账轮：在途单仍须对账，但 ensure 仍 unconfirmed → 保留 + 续约
  assert.equal(env.dispatcher.getReservations().length, 1, '对账未成功，预留必须保留');
  assert.equal(env.calls.ensure.length, 2, '退出 crazy 后在途对账仍发起');
  assert.equal(env.dispatcher.getReservations()[0].nextRetryAt, clock + 10000);
  assert.equal(env.dispatcher.getBackoffMs(), 0);
  assert.ok(env.state.schedules.length >= 2, '续约退避定时器已安排');
});

test('缺陷3回归：真实定时器退避——退避期内不打宿主，到期自动重试直至成功', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const state = { tasks: [makeTask({ id: 't1', roles })], mode: 'crazy', ensureCalls: 0, fail: true, markDoing: [] };
  const host = {
    ensureMiniBoardRoom: async () => {
      state.ensureCalls += 1;
      if (state.fail) throw hostError('mini-board/host-unavailable');
      return { status: 'created', room: { id: 'g-t1' } };
    },
    sendMiniBoardFirstMessage: async (input) => ({ status: 'confirmed', groupId: input.groupId, requestId: input.requestId }),
  };
  const dispatcher = createCrazyDispatcher({
    humanStatus: { readStatus: () => ({ mode: state.mode }) },
    listTasks: () => state.tasks,
    listBots: () => makeBots(),
    host,
    markTaskDoing: async (info) => { state.markDoing.push(info); const t = state.tasks.find((x) => x.id === info.taskId); if (t) t.status = 'doing'; },
    logger: silentLogger(),
    backoffBaseMs: 30, backoffMaxMs: 120, // 真实短退避，不注入 schedule → 真实 setTimeout
  });
  await dispatcher.runOnce();
  assert.equal(state.ensureCalls, 1);
  dispatcher.wake(); // 退避期内 wake
  await sleep(8);
  assert.equal(state.ensureCalls, 1, '退避期内 wake 不打宿主');
  state.fail = false; // 让后续重试成功
  const deadline = Date.now() + 2000;
  while (state.markDoing.length === 0 && Date.now() < deadline) await sleep(15);
  assert.equal(state.markDoing.length, 1, '真实定时器退避到期后自动恢复并完成');
  dispatcher.close();
});

test('缺陷4回归：异步 Promise 名册可用；仅 Owner+RD(2)缺 QA 正常建群（QA 非必填）', async () => {
  const state = { tasks: [makeTask({ id: 't1', roles: { owner: ['Zeta'], rd: ['Eta', 'Theta'], qa: [] } })], markDoing: [] };
  let ensureSpec = null;
  const dispatcher = createCrazyDispatcher({
    humanStatus: { readStatus: () => ({ mode: 'crazy' }) },
    listTasks: () => state.tasks,
    listBots: () => Promise.resolve(makeBots()), // 异步名册（返回 Promise）
    host: {
      ensureMiniBoardRoom: async (spec) => { ensureSpec = spec; return { status: 'created', room: { id: 'g-t1' } }; },
      sendMiniBoardFirstMessage: async (input) => ({ status: 'confirmed', groupId: input.groupId, requestId: input.requestId }),
    },
    markTaskDoing: async (info) => { state.markDoing.push(info); const t = state.tasks.find((x) => x.id === info.taskId); if (t) t.status = 'doing'; },
    logger: silentLogger(),
  });
  await dispatcher.runOnce();
  assert.equal(state.markDoing.length, 1, '缺 QA 但有 Owner+2 合法 Bot 应正常建群');
  assert.equal(ensureSpec.adminId, 'b1', 'Owner Zeta=b1');
  assert.equal(ensureSpec.memberIds.length, 3, 'Owner+Eta+Theta=3 成员（QA 留空不阻断）');
});

test('缺陷4回归：历史回退跳过排队 todo 来源，但可复用与排队单同名的合法历史成员', async () => {
  const state = {
    tasks: [
      makeTask({ id: 'cur', createdAt: '2026-02-01T00:00:00Z', roles: { owner: [], rd: [], qa: [] } }),
      makeTask({ id: 'queued', createdAt: '2026-01-15T00:00:00Z', roles: { owner: ['Zeta'], rd: ['Eta'], qa: ['Ghost'] } }), // Ghost 非法 → 永远 todo
      makeTask({ id: 'old', status: 'done', createdAt: '2026-01-01T00:00:00Z', roles: { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] } }),
    ],
    markDoing: [],
  };
  let ensureSpec = null;
  const dispatcher = createCrazyDispatcher({
    humanStatus: { readStatus: () => ({ mode: 'crazy' }) },
    listTasks: () => state.tasks,
    listBots: () => makeBots(),
    host: {
      ensureMiniBoardRoom: async (spec) => { ensureSpec = spec; return { status: 'created', room: { id: 'g-' + spec.taskId } }; },
      sendMiniBoardFirstMessage: async (input) => ({ status: 'confirmed', groupId: input.groupId, requestId: input.requestId }),
    },
    markTaskDoing: async (info) => { state.markDoing.push(info); const t = state.tasks.find((x) => x.id === info.taskId); if (t) t.status = 'doing'; },
    logger: silentLogger(),
  });
  await dispatcher.runOnce();
  assert.equal(state.markDoing.length, 1, 'cur 应经历史回退成功建群（queued 因 Ghost 非法被跳过）');
  assert.equal(state.markDoing[0].taskId, 'cur');
  assert.deepEqual([...ensureSpec.memberIds].sort(), ['b1', 'b2', 'b3'], '回退取 old 单的 Zeta/Eta/Theta；queued 的 Ghost 不进入历史分配');
});

test('缺陷5a回归：fs.watch 运行期 error → 安全降级轮询，不崩、仍能读到疯狂态', async () => {
  const dir = tmpDir('hs-err-');
  const file = path.join(dir, 'human-status.json');
  fs.writeFileSync(file, JSON.stringify({ mode: 'crazy', updatedAt: 'X' }));
  const logger = silentLogger();
  const watchFn = () => {
    const w = {
      on(evt, cb) { if (evt === 'error') setTimeout(() => cb(hostError('EPERM', 'watch boom')), 0); return w; },
      close() { w.closed = true; },
      unref() {},
    };
    return w;
  };
  const watcher = createHumanStatusWatcher({
    humanStatusFile: file, pollIntervalMs: 30, warnIntervalMs: 0, logger, watchFn,
  });
  watcher.start();
  await sleep(15); // 让注入的 error 触发
  assert.equal(watcher.isCrazy(), true, 'watch 坏掉降级轮询仍读到 crazy');
  watcher.close();
  assert.ok(logger.warns.length >= 1, 'watch error 必须限频告警');
});

test('缺陷5b回归：last-assignee.json 角色数组含对象/数字/null 元素 → read 返回 null（零强转）', () => {
  const dir = tmpDir('la-strict-');
  const logger = silentLogger();
  const file = path.join(dir, 'last-assignee.json');
  const store = createLastAssigneeStore({ dataFile: file, logger, warnIntervalMs: 0 });
  fs.writeFileSync(file, JSON.stringify({ roles: { owner: [{ name: 'Zeta' }], rd: ['Eta'], qa: ['Theta'] }, updatedAt: 'X' }));
  assert.equal(store.read(), null, 'owner 含对象元素 → null');
  fs.writeFileSync(file, JSON.stringify({ roles: { owner: ['Zeta'], rd: [123], qa: ['Theta'] }, updatedAt: 'X' }));
  assert.equal(store.read(), null, 'rd 含数字元素 → null');
  fs.writeFileSync(file, JSON.stringify({ roles: { owner: ['Zeta'], rd: ['Eta'], qa: [null] }, updatedAt: 'X' }));
  assert.equal(store.read(), null, 'qa 含 null → null');
  fs.writeFileSync(file, JSON.stringify({ roles: { owner: ['Zeta'], rd: ['  '], qa: ['Theta'] }, updatedAt: 'X' }));
  assert.equal(store.read(), null, 'rd 含空白字符串 → null');
  fs.writeFileSync(file, JSON.stringify({ roles: 'Zeta', updatedAt: 'X' }));
  assert.equal(store.read(), null, 'roles 非对象 → null');
  fs.writeFileSync(file, JSON.stringify({ roles: { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] }, updatedAt: 'X' }));
  const ok = store.read();
  assert.deepEqual(ok.roles.owner, ['Zeta'], '合法记录仍可读出');
});

// =====================================================================
// 五、阶段二 A 最后 3 处边界修复回归（@codex 复现，antigravity 签批施工）
// =====================================================================

test('缺陷1边界回归：reservationStore.read() 首次失败 → 本轮禁准入，下轮恢复加载', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let readOk = false;
  let clock = 1_000_000;
  const store = {
    read: () => { if (!readOk) throw hostError('EACCES', 'read fail'); return []; },
    write: () => Promise.resolve(),
  };
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })],
    dispatcherOpts: { now: () => clock, reservationStore: store },
  });
  // 第 1 轮：read 失败 → 拒绝准入、不建群、按存储级错误退避
  const res1 = await env.dispatcher.runOnce();
  assert.equal(res1.admitted, 0);
  assert.equal(res1.reason, 'reservation-store-unavailable', 'read 失败本轮严禁准入');
  assert.equal(env.calls.ensure.length, 0, 'read 失败绝不得建群');
  assert.ok(env.dispatcher.getBackoffMs() > 0, '按存储级错误退避');
  // 第 2 轮（越过退避期）：read 恢复 → 加载成功并正常准入
  readOk = true;
  clock += env.dispatcher.getBackoffMs() + 1;
  const res2 = await env.dispatcher.runOnce();
  assert.equal(res2.admitted, 1, 'read 恢复后重新加载并正常准入');
  assert.equal(env.calls.ensure.length, 1);
});

test('缺陷1边界回归：占位写 ENOSPC → 回滚内存席位、不建群、wake() 无未捕获拒绝', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let uncaught = null;
  const onRej = (reason) => { uncaught = reason; };
  process.on('unhandledRejection', onRej);
  try {
    const store = {
      read: () => [],
      write: () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); },
    };
    const env = makeDispatcher({
      tasks: [makeTask({ id: 't1', roles })],
      dispatcherOpts: { reservationStore: store },
    });
    const res = await env.dispatcher.runOnce();
    assert.equal(env.calls.ensure.length, 0, '占位写失败绝不得建群');
    assert.equal(env.dispatcher.getReservations().length, 0, '写失败必须回滚内存席位，不泄漏');
    assert.equal(res.admitted, 0);
    // wake() 必须捕获所有异步拒绝，杜绝未捕获 Promise rejection
    env.dispatcher.wake();
    await flush();
    await sleep(10);
    assert.equal(uncaught, null, 'wake() 不得产生未捕获 Promise rejection');
  } finally {
    process.off('unhandledRejection', onRej);
  }
});

test('缺陷2边界回归：creating 持久化 await 期间切回 normal → 恢复后直接释放预留，ensure 0 次', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let writeCount = 0;
  let releaseWrite = null;
  const store = {
    read: () => [],
    write: () => {
      writeCount += 1;
      if (writeCount === 1) return Promise.resolve(); // 占位 reserved 写成功
      if (writeCount === 2) return new Promise((resolve) => { releaseWrite = () => resolve(); }); // creating 落盘挂起
      return Promise.resolve(); // 释放等后续写
    },
  };
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })],
    dispatcherOpts: { reservationStore: store },
  });
  const p = env.dispatcher.runOnce(); // 将阻塞在 updateReservation('creating') 的 write
  // 等 runOnce 推进到 creating 落盘 await
  for (let i = 0; i < 50 && !releaseWrite; i += 1) await sleep(2);
  assert.ok(releaseWrite, '应已进入 creating 持久化 await');
  env.setMode('normal'); // 落盘等待期间切回正常
  releaseWrite(); // 恢复：落盘完成
  await p;
  await flush();
  assert.equal(env.calls.ensure.length, 0, '切回 normal 后绝不得调用宿主建群');
  assert.equal(env.dispatcher.getReservations().length, 0, '预留被直接释放');
});

test('缺陷3边界回归：首次 ensure unconfirmed、重试 unavailable → 保席不丢、单任务退避续约、恢复原键完成', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let ensureMode = 'unconfirmed';
  let clock = 1_000_000;
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })],
    hostOpts: {
      ensure: () => {
        if (ensureMode === 'unconfirmed') throw hostError('mini-board/unconfirmed');
        if (ensureMode === 'unavailable') throw hostError('mini-board/unavailable');
        return { status: 'existing', room: { id: 'g-t1' } };
      },
    },
    dispatcherOpts: { now: () => clock },
  });
  // 第 1 轮：首次 ensure unconfirmed → 保席 + 标记结果不明 + 退避
  await env.dispatcher.runOnce();
  assert.equal(env.dispatcher.getReservations().length, 1, 'unconfirmed 必须保席');
  assert.equal(env.dispatcher.getReservations()[0].ensureAmbiguous, true, '必须标记结果不明');
  assert.equal(env.calls.ensure.length, 1);
  const backoff1 = env.dispatcher.getReservations()[0].nextRetryAt - clock;
  assert.ok(backoff1 > 0, '触发退避');

  // 第 2 轮（越过退避期）：重试 ensure unavailable → 无法证明首次未建群，席位绝不释放
  ensureMode = 'unavailable';
  clock += backoff1 + 1;
  const res2 = await env.dispatcher.runOnce();
  assert.equal(res2.reason, 'ok');
  assert.equal(env.dispatcher.getReservations().length, 1, '后续 unavailable 不得释放席位（首次已结果不明）');
  assert.equal(env.calls.ensure.length, 2, '对账重试用原键，且本轮不重入准入');
  assert.equal(env.dispatcher.getReservations()[0].nextRetryAt, clock + 2 * backoff1);

  // 第 3 轮（越过退避期）：宿主恢复 → 原键完成对账并释放
  ensureMode = 'ok';
  clock = env.dispatcher.getReservations()[0].nextRetryAt;
  await env.dispatcher.runOnce();
  assert.equal(env.dispatcher.getReservations().length, 0, '恢复后原键完成对账并释放');
  assert.equal(env.state.markDoing.length, 1);
  assert.equal(env.dispatcher.getBackoffMs(), 0);
});

// =====================================================================
// 六、阶段二 A 最后 2 处跨重启缺口收尾回归（@codex 复现，antigravity 签批施工）
// =====================================================================

test('跨重启缺口1回归：重启后先调 acquireSlot（未 runOnce）面对 2 doing+1 磁盘预留 → 拒绝准入且磁盘预留完好', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const dir = tmpDir('resv-gap1-');
  const file = path.join(dir, 'reservations.json');
  // 磁盘预置 t3 预留（phase reserved）
  fs.writeFileSync(file, JSON.stringify([{
    taskId: 't3', spec: { taskId: 't3', memberIds: ['b1', 'b2', 'b3'], adminId: 'b1' },
    firstText: 'x', members: [], roles: { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] },
    phase: 'reserved', groupId: null, requestId: null, startedAt: 1, ensureAmbiguous: false,
  }]));
  const store = {
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    write: (list) => { fs.writeFileSync(file, JSON.stringify(list)); },
  };
  const env = makeDispatcher({
    tasks: [
      makeTask({ id: 't1', status: 'doing', roles }),
      makeTask({ id: 't2', status: 'doing', roles }),
      makeTask({ id: 't3', roles }), // todo，磁盘已预留
      makeTask({ id: 't4', roles }), // 新候选
    ],
    dispatcherOpts: { reservationStore: store },
  });
  // 重启后直接调 acquireSlot（未先 runOnce）：门禁锁内必须先加载磁盘预留再准入
  const res = await env.dispatcher.acquireSlot(makeTask({ id: 't4', roles }), { spec: { taskId: 't4' } });
  assert.equal(res.ok, false, '2 doing + 1 磁盘预留 = 3 席满，新单必须拒绝');
  assert.equal(res.capacity, true, '必须是容量拒绝');
  assert.equal(env.dispatcher.getReservations().length, 1, '磁盘预留 t3 已加载且完好');
  assert.equal(env.dispatcher.getReservations()[0].taskId, 't3');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.length, 1, '磁盘原预留未被覆盖');
  assert.equal(disk[0].taskId, 't3');
  assert.equal(env.calls.ensure.length, 0, '绝不发起宿主调用');
});

test('跨重启缺口2回归：恢复 creating(ensureAmbiguous:false) 遇 unavailable → 保席不释放、单任务退避、恢复原键完成', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const dir = tmpDir('resv-gap2-');
  const file = path.join(dir, 'reservations.json');
  // 磁盘预置崩溃恢复记录：phase creating、ensureAmbiguous false（崩溃发生在歧义标记落盘前）
  fs.writeFileSync(file, JSON.stringify([{
    taskId: 't1', spec: { taskId: 't1', memberIds: ['b1', 'b2', 'b3'], adminId: 'b1' },
    firstText: 'x', members: [{ id: 'b1', name: 'Zeta' }], roles: { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] },
    phase: 'creating', groupId: null, requestId: null, startedAt: 1, ensureAmbiguous: false,
  }]));
  const store = {
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    write: (list) => { fs.writeFileSync(file, JSON.stringify(list)); },
  };
  let ensureMode = 'unavailable';
  let clock = 1_000_000;
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })],
    hostOpts: {
      ensure: () => {
        if (ensureMode === 'unavailable') throw hostError('mini-board/unavailable');
        return { status: 'existing', room: { id: 'g-t1' } };
      },
    },
    dispatcherOpts: { now: () => clock, reservationStore: store },
  });
  // 第 1 轮：恢复 creating 默认结果不明 → 遇 unavailable 保席不释放、终止本轮退避
  const res1 = await env.dispatcher.runOnce();
  assert.equal(res1.reason, 'ok');
  assert.equal(env.dispatcher.getReservations().length, 1, '恢复 creating 遇 unavailable 必须保席');
  assert.equal(env.dispatcher.getReservations()[0].ensureAmbiguous, true, '恢复 creating 默认视为结果不明');
  assert.equal(env.calls.ensure.length, 1, '对账重试用原键一次');
  assert.equal(env.dispatcher.getReservations()[0].nextRetryAt, clock + 5000);
  // 第 2 轮（越过退避期）：宿主恢复 → 原键完成对账并释放
  ensureMode = 'ok';
  clock = env.dispatcher.getReservations()[0].nextRetryAt;
  await env.dispatcher.runOnce();
  assert.equal(env.dispatcher.getReservations().length, 0, '恢复后原键完成对账并释放');
  assert.equal(env.state.markDoing.length, 1);
  assert.equal(env.dispatcher.getBackoffMs(), 0);
});

// =====================================================================
// 七、阶段二 A 最后 2 处加载原子性覆盖路径收尾回归（@codex 复现，antigravity 签批施工）
// =====================================================================

test('加载原子性回归1：read() 返回非数组 → 加载失败、禁准入、绝不写盘覆盖磁盘快照', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let disk = { broken: true }; // 损坏快照：非数组（正常空存储返回 []）
  let writeCount = 0;
  const store = {
    read: () => disk,
    write: (list) => { writeCount += 1; disk = list; return Promise.resolve(); },
  };
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })],
    dispatcherOpts: { reservationStore: store },
  });
  // 手动门禁入口（早于 runOnce）直接调用：非数组快照必须判加载失败并拒绝准入
  const acq = await env.dispatcher.acquireSlot(makeTask({ id: 't1', roles }), { spec: { taskId: 't1' } });
  assert.equal(acq.ok, false, '非数组快照必须判加载失败并拒绝准入');
  assert.match(acq.reason, /reservation-store-unavailable/, 'reason 必须指向预留存储不可用');
  assert.equal(writeCount, 0, '绝不得写盘覆盖磁盘原快照');
  assert.equal(env.dispatcher.getReservations().length, 0, '绝不半载入污染内存');
  // runOnce 同样本轮禁准入（加载失败 → 存储级退避）
  const res = await env.dispatcher.runOnce();
  assert.equal(res.admitted, 0);
  assert.equal(res.reason, 'reservation-store-unavailable', 'runOnce 必须同样禁准入');
  assert.equal(env.calls.ensure.length, 0, '绝不得发起宿主调用');
  assert.equal(writeCount, 0, 'runOnce 后仍绝不得写盘');
  // 存储恢复后重新加载成功（证明失败加载未误置 loaded，下轮会重读）
  disk = [];
  const acq2 = await env.dispatcher.acquireSlot(makeTask({ id: 't1', roles }), { spec: { taskId: 't1' } });
  assert.equal(acq2.ok, true, '快照恢复后重新加载并准入成功');
  assert.equal(writeCount, 1, '准入成功才写盘');
});

test('加载原子性回归2：磁盘第 2 条解析抛错 → releaseSlot 中止，绝不写空数组覆盖原快照', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let writeCount = 0;
  const store = {
    // 第 1 条合法、第 2 条解析即抛（访问 taskId 触发异常）——模拟磁盘损坏记录
    read: () => [
      {
        taskId: 't1', spec: { taskId: 't1', memberIds: ['b1', 'b2', 'b3'], adminId: 'b1' },
        firstText: 'x', members: [], roles,
        phase: 'reserved', groupId: null, requestId: null, startedAt: 1, ensureAmbiguous: false,
      },
      { get taskId() { throw new Error('parse-boom'); } },
    ],
    write: () => { writeCount += 1; return Promise.resolve(); },
  };
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't1', roles })],
    dispatcherOpts: { reservationStore: store },
  });
  // 加载失败（第 2 条抛错）→ releaseSlot 必须立即中止释放且严禁写盘
  await env.dispatcher.releaseSlot('t1');
  assert.equal(writeCount, 0, '加载失败绝不得写盘（空数组/半截状态覆盖原快照）');
  assert.equal(env.dispatcher.getReservations().length, 0, '绝不半载入污染内存（第 1 条不得进内存）');
  // runOnce 同样本轮禁准入
  const res = await env.dispatcher.runOnce();
  assert.equal(res.reason, 'reservation-store-unavailable');
  assert.equal(writeCount, 0, 'runOnce 后仍绝不得写盘');
  assert.equal(env.calls.ensure.length, 0);
});

test('单任务首发失败不阻塞其他候选，连续失败隔离后熔断自动准入', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let clock = 1000;
  let saved = [];
  const env = makeDispatcher({
    tasks: ['a', 'b'].map(id => makeTask({ id, roles })),
    hostOpts: { send(input) {
      if (input.taskId === 'a') throw hostError('mini-board/unconfirmed');
      return { ...input, status: 'confirmed' };
    } },
    dispatcherOpts: {
      now: () => clock,
      reservationStore: { read: () => saved, write: list => { saved = structuredClone(list); } },
    },
  });
  await env.dispatcher.runOnce();
  assert.deepEqual(env.state.markDoing.map(task => task.taskId), ['b']);
  for (let i = 0; i < 2; i++) {
    clock = saved[0].nextRetryAt;
    await env.dispatcher.runOnce();
  }
  const [isolated] = saved;
  assert.equal(isolated.quarantined, true);
  assert.equal(isolated.attempts, 3);
  assert.equal(isolated.phase, 'sending');
  assert.equal(isolated.groupId, 'g-a');
  assert.equal(isolated.requestId, 'mini-board:a:g-a');
  assert.equal(env.calls.ensure.filter(spec => spec.taskId === 'a').length, 1);
  assert.ok(env.eventsOfType('circuit-break').some(event => event.taskId === 'a'));
  assert.ok(env.logger.warns.some(record => record.includes('circuit-break')));
  env.state.tasks.push(makeTask({ id: 'c', roles }));
  await env.dispatcher.runOnce();
  assert.equal(env.calls.ensure.some(spec => spec.taskId === 'c'), false);
  const rejected = await env.dispatcher.acquireSlot({ id: 'c' });
  assert.match(rejected.reason, /^quarantine-circuit-break/);
  await env.dispatcher.createManualGroup({ id: 'c' }, { spec: { taskId: 'c' } });
  assert.deepEqual(env.state.markDoing.map(task => task.taskId), ['b', 'c']);
  env.dispatcher.close();
});

for (const [description, fields, stops] of [
  ['建群结果不明', { phase: 'creating', ensureAmbiguous: true }, true],
  ['首发错误码', { phase: 'reserved', quarantine: { code: 'mini-board/unconfirmed' } }, true],
  ['确证未建群', { phase: 'reserved', quarantine: { code: 'mini-board/unavailable' } }, false],
]) {
  test(`重启恢复隔离的自动预留：${description}`, async () => {
    const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
    const tasks = [
      makeTask({ id: 'a', roles }), makeTask({ id: 'b', roles }),
      ...['c', 'd'].map(id => makeTask({ id, roles, status: 'doing' })),
    ];
    const record = { taskId: 'a', source: 'automatic', quarantined: true, ...fields };
    const env = makeDispatcher({
      tasks,
      dispatcherOpts: { reservationStore: { read: () => [record], write() {} } },
    });
    await env.dispatcher.runOnce();
    assert.deepEqual(env.calls.ensure.map(spec => spec.taskId), stops ? [] : ['b']);
    assert.equal(env.eventsOfType('circuit-break').length > 0, stops);
    assert.equal(env.dispatcher.getReservations().some(reservation => reservation.taskId === 'a'), true);
    env.dispatcher.close();
  });
}

test('旧首发回调无法推进或释放重建后的预留', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let finishOldSend;
  const env = makeDispatcher({
    tasks: [makeTask({ id: 'a', roles })],
    hostOpts: { send: input => new Promise(resolve => {
      finishOldSend = () => resolve({ ...input, status: 'confirmed' });
    }) },
  });
  const round = env.dispatcher.runOnce();
  await flush();
  assert.equal(typeof finishOldSend, 'function');
  const old = env.dispatcher.getReservations()[0];
  await env.dispatcher.releaseSlot('a', old.attemptId);
  const replacement = await env.dispatcher.acquireSlot({ id: 'a' }, { source: 'manual', spec: { taskId: 'a' } });
  assert.equal(replacement.ok, true);
  assert.notEqual(replacement.reservation.attemptId, old.attemptId);
  await env.dispatcher.releaseSlot('a', old.attemptId);
  finishOldSend();
  await round;
  assert.deepEqual(env.state.markDoing, []);
  assert.deepEqual(env.dispatcher.getReservations(), [replacement.reservation]);
  assert.equal(env.eventsOfType('stale-attempt').length, 1);
  assert.equal(env.eventsOfType('stale-release-skipped').length, 1);
  env.dispatcher.close();
});

function isolatedTakeoverFixture(t) {
  const dir = tmpDir('mini-board-takeover-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'reservations.json');
  const store = {
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    write: list => fs.writeFileSync(file, JSON.stringify(list)),
  };
  const first = { taskId: 'blocked', groupId: 'existing-room', requestId: 'mini-board:blocked:existing-room', text: '原始首发' };
  store.write([{
    taskId: first.taskId, groupId: first.groupId, requestId: first.requestId, firstText: first.text,
    source: 'automatic', phase: 'sending', ensureAmbiguous: true, quarantined: true,
    quarantine: { code: 'mini-board/unconfirmed' },
  }]);
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const tasks = ['blocked', 'next'].map(id => makeTask({ id, roles }));
  return { store, first, tasks };
}

test('接管待首发确认和看板回写期间保持熔断，落盘完成后恢复自动调度', async t => {
  const { store, first, tasks } = isolatedTakeoverFixture(t);
  let confirm;
  let finishWrite;
  const env = makeDispatcher({
    tasks,
    hostOpts: { send(input) {
      if (input.taskId !== first.taskId) return { ...input, status: 'confirmed' };
      assert.deepEqual(input, first);
      return new Promise(resolve => { confirm = () => resolve({ ...input, status: 'confirmed' }); });
    } },
    dispatcherOpts: {
      reservationStore: store,
      async markTaskDoing(info) {
        if (info.taskId === first.taskId) await new Promise(resolve => { finishWrite = resolve; });
        tasks.find(task => task.id === info.taskId).status = 'doing';
      },
    },
  });
  t.after(() => env.dispatcher.close());
  const takeover = env.dispatcher.createManualGroup(tasks[0], {});
  await flush();
  assert.equal(typeof confirm, 'function');
  assert.equal(store.read()[0].circuitBreakHold, true);
  assert.equal((await env.dispatcher.runOnce()).admitted, 0);
  assert.equal(env.calls.ensure.length, 0);
  assert.match((await env.dispatcher.acquireSlot(tasks[1])).reason, /^quarantine-circuit-break/);
  confirm();
  await flush();
  assert.equal(typeof finishWrite, 'function');
  assert.equal((await env.dispatcher.runOnce()).admitted, 0);
  finishWrite();
  await takeover;
  assert.deepEqual(store.read(), []);
  assert.equal(tasks[0].status, 'doing');
  assert.equal((await env.dispatcher.runOnce()).admitted, 1);
  assert.equal(tasks[1].status, 'doing');
});

test('接管冲突持久保留原预留，重启后继续熔断且其他手动操作仍可用', async t => {
  const { store, first, tasks } = isolatedTakeoverFixture(t);
  const conflict = hostError('mini-board/conflict', '绑定群冲突');
  const env = makeDispatcher({
    tasks, dispatcherOpts: { reservationStore: store },
    hostOpts: { send(input) { assert.deepEqual(input, first); throw conflict; } },
  });
  await assert.rejects(env.dispatcher.createManualGroup(tasks[0], {}), error => error === conflict);
  const [saved] = store.read();
  assert.equal(saved.groupId, first.groupId);
  assert.equal(saved.requestId, first.requestId);
  assert.equal(saved.firstText, first.text);
  assert.equal(saved.quarantined, true);
  assert.equal(saved.quarantine.code, conflict.code);
  assert.equal(saved.circuitBreakHold, true);
  assert.equal(saved.nextRetryAt, 0);
  env.dispatcher.close();

  const restarted = makeDispatcher({ tasks, dispatcherOpts: { reservationStore: store } });
  t.after(() => restarted.dispatcher.close());
  assert.equal((await restarted.dispatcher.runOnce()).admitted, 0);
  assert.deepEqual(restarted.calls.ensure, []);
  assert.deepEqual(restarted.calls.send, []);
  assert.match((await restarted.dispatcher.acquireSlot(tasks[1])).reason, /^quarantine-circuit-break/);
  await restarted.dispatcher.createManualGroup(tasks[1], { spec: { taskId: tasks[1].id } });
  assert.equal(tasks[1].status, 'doing');
  assert.deepEqual(store.read(), [saved]);
});

// =====================================================================
// 手动建群首轮误报修复（2026-12-17）：首轮 kept 不再直接抛失败
// =====================================================================

async function waitUntil(cond, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('waitUntil timeout');
}

test('createManualGroup：首轮 kept 已调度重试时等待自动重试确认成功并返回（不抛错）', async (t) => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let clock = 1000;
  let sends = 0;
  const env = makeDispatcher({
    tasks: [makeTask({ id: 'keep1', roles })],
    hostOpts: {
      send(input) {
        sends += 1;
        if (sends === 1) throw hostError('mini-board/unconfirmed');
        return { status: 'confirmed', groupId: input.groupId, requestId: input.requestId, replayed: true };
      },
    },
    dispatcherOpts: { now: () => clock, backoffBaseMs: 5000 },
  });
  t.after(() => env.dispatcher.close());

  const pending = env.dispatcher.createManualGroup(env.state.tasks[0], {
    spec: { taskId: 'keep1', name: '[keep1] g' }, firstText: 'hello',
  });
  await waitUntil(() => env.state.schedules.length >= 1);
  const [reserving] = env.dispatcher.getReservations();
  assert.equal(reserving.attempts, 1, '首轮失败已计数');
  assert.equal(reserving.nextRetryAt, clock + 5000, '已调度 5s 重试');
  assert.equal(sends, 1);
  clock = reserving.nextRetryAt;
  env.state.schedules[env.state.schedules.length - 1].fn(); // 触发自动重试
  await pending; // 未抛错：等待重试确认成功
  assert.equal(sends, 2);
  assert.equal(env.state.tasks[0].status, 'doing', '任务已推进并绑定群');
  assert.equal(env.dispatcher.getReservations().length, 0, '确认成功后预留已释放');
});

test('createManualGroup：重试耗尽隔离（终态失败）仍抛错', async (t) => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let clock = 1000;
  let sends = 0;
  const env = makeDispatcher({
    tasks: [makeTask({ id: 'fail1', roles })],
    hostOpts: {
      send() {
        sends += 1;
        throw hostError('mini-board/unconfirmed');
      },
    },
    dispatcherOpts: {
      now: () => clock,
      backoffBaseMs: 5000,
      quarantineAfterFailures: 3,
    },
  });
  t.after(() => env.dispatcher.close());

  const pending = env.dispatcher.createManualGroup(env.state.tasks[0], {
    spec: { taskId: 'fail1', name: '[fail1] g' }, firstText: 'hello',
  });
  pending.catch(() => {}); // 首轮 kept 阶段不得抛错；终态失败由 assert.rejects 断言

  await waitUntil(() => env.state.schedules.length >= 1);
  // 第 2 次尝试
  let r = env.dispatcher.getReservations()[0];
  clock = r.nextRetryAt;
  env.state.schedules[env.state.schedules.length - 1].fn();
  await waitUntil(() => env.dispatcher.getReservations()[0]?.attempts === 2 && env.state.schedules.length >= 2);
  // 第 3 次尝试 → 隔离
  r = env.dispatcher.getReservations()[0];
  clock = r.nextRetryAt;
  env.state.schedules[env.state.schedules.length - 1].fn();
  await assert.rejects(pending, (error) => error && error.code === 'mini-board/unconfirmed' && error.message === 'mini-board/unconfirmed');
  assert.equal(sends, 3);
  assert.equal(env.dispatcher.getReservations()[0].quarantined, true);
});

test('createManualGroup：首轮 kept 等待有界——超时抛原语义错误且预留保留（后台重试仍被调度）', async (t) => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  let sends = 0;
  const env = makeDispatcher({
    tasks: [makeTask({ id: 'wait1', roles })],
    hostOpts: {
      send() {
        sends += 1;
        throw hostError('mini-board/unconfirmed');
      },
    },
    dispatcherOpts: {
      now: () => Date.now(), // 真实时钟：deadline 随墙钟推进
      backoffBaseMs: 5000,
      manualGroupWaitMs: 150, // 注入短上限；绝不拿默认 120s 等
    },
  });
  t.after(() => env.dispatcher.close());

  const started = Date.now();
  await assert.rejects(
    env.dispatcher.createManualGroup(env.state.tasks[0], {
      spec: { taskId: 'wait1', name: '[wait1] g' }, firstText: 'hello',
    }),
    (error) => error && error.code === 'mini-board/unconfirmed',
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `超时须有界返回（实际 ${elapsed}ms，远小于默认 120s 上限）`);
  assert.equal(sends, 1, '超时后不再打宿主（后台重试只被调度、未被触发）');
  const [reserving] = env.dispatcher.getReservations();
  assert.ok(reserving, '超时后预留保留（不释放）');
  assert.equal(reserving.quarantined, false, '超时不触发隔离');
  assert.equal(reserving.attempts, 1, '尝试计数停留在首轮');
  assert.ok(env.state.schedules.length >= 1, '后台同键重试仍被调度');
});

test('调度器：plan 缓存区任务不参与疯狂自动调度', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const env = makeDispatcher({
    tasks: [
      makeTask({ id: 'p1', status: 'plan', roles, category: 'dsh' }),
      makeTask({ id: 't1', roles, category: 'dsh' }),
      makeTask({ id: 't2', roles, category: 'homeworkv2' }),
    ],
  });
  const res = await env.dispatcher.runOnce();
  assert.equal(res.admitted, 2);
  assert.deepEqual(env.calls.ensure.map((s) => s.taskId), ['t1', 't2']);
  const plan = env.state.tasks.find((t) => t.id === 'p1');
  assert.equal(plan.status, 'plan', 'plan 单保持缓存区状态，未被准入');
});

test('调度器：按类别打散——doing 已占用类别时，未占用类别候选优先', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const env = makeDispatcher({
    tasks: [
      makeTask({ id: 'd1', status: 'doing', roles, category: 'dsh' }),
      makeTask({ id: 'tA', createdAt: '2026-01-01T00:00:00Z', roles, category: 'dsh' }),
      makeTask({ id: 'tB', createdAt: '2026-02-01T00:00:00Z', roles, category: 'homeworkv2' }),
    ],
  });
  const res = await env.dispatcher.runOnce();
  assert.equal(res.admitted, 2);
  // FIFO 顺序本为 [tA, tB]；d1 已占用 dsh，打散后未占用类别的 tB 前置。
  assert.deepEqual(env.calls.ensure.map((s) => s.taskId), ['tB', 'tA']);
});

test('调度器：逐席位重算占用——同轮已准入类别不重复撞项目（dsh 仅占一席）', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const env = makeDispatcher({
    tasks: [
      makeTask({ id: 'a1', createdAt: '2026-01-01T00:00:00Z', roles, category: 'dsh' }),
      makeTask({ id: 'a2', createdAt: '2026-01-02T00:00:00Z', roles, category: 'dsh' }),
      makeTask({ id: 'a3', createdAt: '2026-01-03T00:00:00Z', roles, category: 'dsh' }),
      makeTask({ id: 'b1', createdAt: '2026-02-01T00:00:00Z', roles, category: 'homeworkv2' }),
      makeTask({ id: 'c1', createdAt: '2026-03-01T00:00:00Z', roles, category: 'dsh-plug' }),
    ],
  });
  const res = await env.dispatcher.runOnce();
  assert.equal(res.admitted, 3);
  // 首轮空占用取 FIFO 第一 a1；之后逐席位避开已占用类别 → b1、c1；同 dsh 的 a2/a3 不撞入。
  assert.deepEqual(env.calls.ensure.map((s) => s.taskId), ['a1', 'b1', 'c1']);
  const admitted = new Set(env.calls.ensure.map((s) => s.taskId));
  assert.ok(!admitted.has('a2') && !admitted.has('a3'));
});

test('调度器：plan 任务的 reserved 预留未发起建群即安全释放，绝不误建群', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const dir = tmpDir('resv-plan-');
  const file = path.join(dir, 'reservations.json');
  fs.writeFileSync(file, JSON.stringify([{
    taskId: 't-plan', spec: { taskId: 't-plan', memberIds: ['b1', 'b2', 'b3'], adminId: 'b1' },
    firstText: 'x', members: [], roles, phase: 'reserved', groupId: null, requestId: null,
    startedAt: 1, ensureAmbiguous: false,
  }]));
  const store = {
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    write: (list) => { fs.writeFileSync(file, JSON.stringify(list)); },
  };
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't-plan', status: 'plan', roles })],
    dispatcherOpts: { reservationStore: store },
  });
  await env.dispatcher.runOnce();
  assert.equal(env.dispatcher.getReservations().length, 0, 'reserved 预留必须被安全释放');
  assert.equal(env.calls.ensure.length, 0, 'plan 任务绝不发起宿主建群');
  assert.equal(env.state.tasks.find((t) => t.id === 't-plan').status, 'plan');
});

test('调度器：plan 任务的 creating 预留保留原键对账，暂停建群与首发', async () => {
  const roles = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };
  const dir = tmpDir('resv-plan-creating-');
  const file = path.join(dir, 'reservations.json');
  fs.writeFileSync(file, JSON.stringify([{
    taskId: 't-plan', spec: { taskId: 't-plan', memberIds: ['b1', 'b2', 'b3'], adminId: 'b1' },
    firstText: 'x', members: [{ id: 'b1', name: 'Zeta' }], roles, phase: 'creating', groupId: null,
    requestId: null, startedAt: 1, ensureAmbiguous: false,
  }]));
  const store = {
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    write: (list) => { fs.writeFileSync(file, JSON.stringify(list)); },
  };
  const env = makeDispatcher({
    tasks: [makeTask({ id: 't-plan', status: 'plan', roles })],
    dispatcherOpts: { reservationStore: store },
  });
  await env.dispatcher.runOnce();
  assert.equal(env.dispatcher.getReservations().length, 1, '已发起的预留保留原键对账，不释放');
  assert.equal(env.calls.ensure.length, 0, 'plan 任务暂停建群，本轮不打宿主');
  assert.equal(env.state.tasks.find((t) => t.id === 't-plan').status, 'plan');
});
