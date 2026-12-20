/**
 * 计划态 + 任务类别 + 广播归档纯函数单测（t_91a1f5c4 / t_440e5858 / t_c6b4bec6）。
 *
 * 覆盖：
 * - TaskStore：plan 为合法状态、category 归一（trim/限长/空串/自定义）、list 类别过滤、
 *   旧数据缺 category 兼容归一；非法状态回落 / 抛错。
 * - broadcast-archive：ID 校验、批量归一去重、白名单二次防线、幂等结果归一、审计结构。
 *
 * 数据隔离：TaskStore 落 os.tmpdir() mkdtemp，绝不写生产 data/tasks.json。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TaskStore, VALID_STATUSES, TASK_CATEGORIES } from '../src/store.mjs';
import {
  validateBroadcastId,
  normalizeArchiveIds,
  isAuthorizedArchiveCaller,
  normalizeArchiveResult,
  buildAuditEntry,
  AUTHORIZED_ARCHIVE_BOTS,
} from '../src/broadcast-archive.mjs';

function tmpStore(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, 'tasks.json');
  return new TaskStore(file);
}

// =====================================================================
// 一、TaskStore：plan 状态 + 类别数据模型
// =====================================================================

test('store：plan 是合法状态，参与状态集合与列表过滤', () => {
  const store = tmpStore('mb-plan-');
  const plan = store.create({ title: '需求缓存区条目', status: 'plan' });
  const todo = store.create({ title: '待办', status: 'todo' });
  assert.equal(plan.status, 'plan');
  assert.deepEqual(VALID_STATUSES, ['todo', 'plan', 'doing', 'done']);
  assert.equal(store.list({ status: 'plan' }).length, 1);
  assert.equal(store.list({ status: 'plan' })[0].id, plan.id);
  assert.equal(store.list({ status: 'todo' })[0].id, todo.id);

  // 手动推进：plan → todo（推进时手动移入）。
  const moved = store.update(plan.id, { status: 'todo' });
  assert.equal(moved.status, 'todo');
  assert.equal(store.list({ status: 'plan' }).length, 0);
});

test('store：非法状态 create 回落 todo；update 非法状态抛错', () => {
  const store = tmpStore('plan-status-');
  const bad = store.create({ title: '坏状态', status: 'pending' });
  assert.equal(bad.status, 'todo');
  const good = store.create({ title: '好状态' });
  assert.throws(() => store.update(good.id, { status: 'pending' }), /无效的任务状态/);
});

test('store：类别归一——trim、限长 32、空值归一空串、自定义命名保留', () => {
  const store = tmpStore('plan-category-');
  const a = store.create({ title: '带类别', category: '  dsh  ' });
  assert.equal(a.category, 'dsh');

  const long = 'x'.repeat(40);
  const b = store.create({ title: '超长类别', category: long });
  assert.equal(b.category.length, 32);

  const empty = store.create({ title: '空类别', category: null });
  assert.equal(empty.category, '');

  const custom = store.create({ title: '自定义类别', category: 'my-custom' });
  assert.equal(custom.category, 'my-custom');
  assert.ok(TASK_CATEGORIES.includes('dsh'));
});

test('store：list 按类别过滤；未分类条目不被类别条件命中', () => {
  const store = tmpStore('plan-cat-filter-');
  store.create({ title: 'dsh 单', category: 'dsh' });
  store.create({ title: '另一个 dsh', category: 'dsh' });
  store.create({ title: 'homeworkv2 单', category: 'homeworkv2' });
  store.create({ title: '未分类' });

  assert.equal(store.list({ category: 'dsh' }).length, 2);
  assert.equal(store.list({ category: 'homeworkv2' }).length, 1);
  assert.equal(store.list({ category: 'nope' }).length, 0);
  // 未分类条目 category 为空串，不参与 dsh 类别过滤。
  const uncategorized = store.list({ category: 'dsh' }).filter((t) => t.category === '');
  assert.equal(uncategorized.length, 0);
});

test('store：旧数据缺 category 字段 → 加载归一为空串，不臆造默认值', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-legacy-'));
  const file = path.join(dir, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify([
    { id: 't_legacy1', title: '旧任务', status: 'todo', roles: {}, group: null },
  ]));
  const store = new TaskStore(file);
  assert.equal(store.tasks.length, 1);
  assert.equal(store.tasks[0].category, '');
});

// =====================================================================
// 二、broadcast-archive：校验 / 白名单 / 幂等 / 审计
// =====================================================================

test('广播归档：ID 校验——合法 uuid 通过，空 / 非法格式抛错', () => {
  const id = '12345678-1234-1234-1234-1234567890ab';
  assert.equal(validateBroadcastId(id), id);
  for (const bad of ['', null, undefined, 'not-a-uuid', 12345678, '12345678-1234-1234-1234-1234567890abc',
    // 36 个连字符 / 连字符位置错误 / 非法 hex，都不得仅凭长度通过
    '------------------------------------', '12345678-1234-1234-1234z-1234567890ab',
    '12345678-1234-1234-1234-1234567890ab-c', 'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz']) {
    assert.throws(() => validateBroadcastId(bad), /广播 ID 缺失或格式非法/, 'bad=' + JSON.stringify(bad));
  }
});

test('广播归档：批量归一——单 id / ids 数组 / 去重保序 / 空列表抛错', () => {
  const a = '11111111-1111-1111-1111-111111111111';
  const b = '22222222-2222-2222-2222-222222222222';
  assert.deepEqual(normalizeArchiveIds({ id: a }), [a]);
  assert.deepEqual(normalizeArchiveIds({ ids: [a, b, a] }), [a, b]);
  assert.deepEqual(normalizeArchiveIds(a), [a]);
  assert.deepEqual(normalizeArchiveIds([b, a]), [b, a]);
  assert.throws(() => normalizeArchiveIds({}), /缺少要归档的广播 ID/);
  assert.throws(() => normalizeArchiveIds({ ids: ['bad'] }), /广播 ID/);
});

test('广播归档：白名单二次防线——忽略大小写命中授权 Bot，空 / 其他拒绝', () => {
  assert.ok(AUTHORIZED_ARCHIVE_BOTS.includes('report'));
  assert.ok(isAuthorizedArchiveCaller('report'));
  assert.ok(isAuthorizedArchiveCaller('Report'));
  assert.equal(isAuthorizedArchiveCaller('kimi'), false);
  assert.equal(isAuthorizedArchiveCaller(''), false);
  assert.equal(isAuthorizedArchiveCaller(null), false);
});

test('广播归档：幂等结果归一——archived / already 都算成功', () => {
  assert.deepEqual(normalizeArchiveResult({ archived: true }), { archived: true, already: false, success: true });
  assert.deepEqual(normalizeArchiveResult({ already: true }), { archived: false, already: true, success: true });
  assert.deepEqual(normalizeArchiveResult(undefined), { archived: false, already: false, success: false });
  assert.deepEqual(normalizeArchiveResult(null), { archived: false, already: false, success: false });
});

test('广播归档：审计条目记录身份 / 时间 / ID 列表 / 归档结果', () => {
  const entry = buildAuditEntry({
    botId: 'b-report',
    botName: 'report',
    sessionId: 'sess-1',
    ids: ['11111111-1111-1111-1111-111111111111'],
    result: { archived: true },
  });
  assert.equal(entry.botId, 'b-report');
  assert.equal(entry.botName, 'report');
  assert.equal(entry.sessionId, 'sess-1');
  assert.deepEqual(entry.ids, ['11111111-1111-1111-1111-111111111111']);
  assert.equal(entry.archived, true);
  assert.equal(entry.already, false);
  assert.ok(typeof entry.archivedAt === 'string' && entry.archivedAt.includes('T'));
});

// =====================================================================
// 三、群消失对账：plan 缓存区与占位群不得被自动置 done
// =====================================================================

test('对账：plan 任务与占位群任务不因群消失被自动归档；真实在跑群走既有置 done 路径', async () => {
  const store = tmpStore('mb-recon-');
  const ago = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const nowIso = new Date().toISOString();
  store.tasks.push(
    { id: 't-plan', title: '缓存区需求', status: 'plan', groupId: 'g-plan', roles: {}, createdAt: ago },
    { id: 't-ph', title: '占位群单', status: 'doing', groupId: 'ready_spec:xxx', roles: {}, createdAt: ago,
      group: { status: 'ready_spec', id: 'ready_spec:xxx' } },
    { id: 't-active', title: '在跑群单', status: 'doing', groupId: 'g-active', groupSeenAt: nowIso, roles: {}, createdAt: ago },
  );
  // 空 rooms 视为所有群都已不存在；graceMs=0 让龄期条件直接满足，聚焦排除规则。
  const result = await store.reconcileArchivedGroups({}, { graceMs: 0, nowMs: Date.now(), confirmedMissing: new Set(['g-active']) });
  const byId = Object.fromEntries(store.tasks.map((t) => [t.id, t]));
  assert.equal(byId['t-plan'].status, 'plan', 'plan 缓存区任务不得被群消失对账置 done');
  assert.equal(byId['t-ph'].status, 'doing', '占位群任务不得被群消失对账置 done');
  assert.equal(byId['t-active'].status, 'done', '真实群且已超期的在跑单走既有置 done 路径');
  assert.ok(result.changes.some((c) => c.id === 't-active' && c.type === 'group-archived'));
});

test('对账：权威名册未确认群缺失（present/unknown/抛错/无 roster）→ doing 不提前归档', async () => {
  const store = tmpStore('mb-recon-guard-');
  const ago = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const nowIso = new Date().toISOString();
  const pushDoing = (id) => store.tasks.push(
    { id, title: '在跑群单', status: 'doing', groupId: id, groupSeenAt: nowIso, roles: {}, createdAt: ago },
  );
  pushDoing('g-present');
  pushDoing('g-unknown');
  pushDoing('g-throw');
  pushDoing('g-noroster');

  // 锁外名册确认后：present/unknown/抛错/roster 不可用都不会进入 confirmedMissing 集合。
  // 锁内落盘只认这个同步集合；空集合（或不传）→ fail-safe 一律不归档。
  const result = await store.reconcileArchivedGroups({}, {
    graceMs: 0,
    nowMs: Date.now(),
    confirmedMissing: new Set(),
  });
  assert.equal(result.changed, false);
  for (const id of ['g-present', 'g-unknown', 'g-throw', 'g-noroster']) {
    assert.equal(store.get(id).status, 'doing', id + ' 未经权威确认不得置 done');
  }

  // 不传 confirmedMissing（roster 不可用）→ fail-safe 同样不归档。
  const again = await store.reconcileArchivedGroups({}, { graceMs: 0, nowMs: Date.now() });
  assert.equal(again.changed, false);
  assert.equal(store.get('g-present').status, 'doing');
});

test('对账：仅集合内权威确认缺失的群归档，其余候选保留 doing', async () => {
  const store = tmpStore('mb-recon-partial-');
  const ago = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const nowIso = new Date().toISOString();
  store.tasks.push(
    { id: 't-missing', title: '已丢失群单', status: 'doing', groupId: 'g-missing', groupSeenAt: nowIso, roles: {}, createdAt: ago },
    { id: 't-present', title: '仍在群单', status: 'doing', groupId: 'g-present', groupSeenAt: nowIso, roles: {}, createdAt: ago },
  );
  const result = await store.reconcileArchivedGroups({}, {
    graceMs: 0,
    nowMs: Date.now(),
    confirmedMissing: new Set(['g-missing']),
  });
  assert.equal(result.changed, true);
  assert.equal(store.get('t-missing').status, 'done');
  assert.equal(store.get('t-present').status, 'doing', '未确认缺失的候选不得归档');
});
