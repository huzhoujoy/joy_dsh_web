/**
 * W78 回归测试：群名 / 群公告超长截断修复（2026-12-19）。
 *
 * 根因（宿主只读核实）：ds-bot constants.js ROOM_NAME_MAX=60 / ROOM_NOTICE_MAX=2000；
 * roster.js cleanNotice trim 后超 2000 直接抛错 → mini-board/invalid
 * "Invalid Mini Board room name or notice"。mini-board 把完整 description 拼进公告，
 * 长描述任务（2.3k~3.2k）建群必失败。
 *
 * 单元：room-limit.mjs 纯函数（名称>60 / 公告>2000 / 短公告格式不变 / 首条消息完整）。
 * 集成：crazy-dispatcher（自动准入 / 手动建群 / 老隔离预留接管）+ index.mjs
 * （POST /api/tasks/:id/notice、createGroupForTask 桥接链）。
 * 全部数据落 os.tmpdir() mkdtemp，绝不碰生产数据；宿主 API 用本机临时 http 服务替身。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  ROOM_NAME_MAX, ROOM_NOTICE_MAX, NOTICE_TRUNCATION_MARKER,
  clampGroupName, clampNotice, clampRoomSpec,
} from '../src/room-limit.mjs';
import {
  createCrazyDispatcher, defaultNotice, defaultGroupName, defaultFirstMessage,
} from '../src/crazy-dispatcher.mjs';
import { apply } from '../src/index.mjs';
import { buildTaskNotice } from '../src/ui.mjs';

// ---------- 工具（沿用 crazy-dispatcher.test.mjs / notice-and-fix.test.mjs 惯例） ----------
function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function silentLogger() {
  return { warn: () => {}, info: () => {}, log: () => {}, debug: () => {} };
}

function makeBots() {
  return [
    { id: 'b1', name: 'Zeta' },
    { id: 'b2', name: 'Eta' },
    { id: 'b3', name: 'Theta' },
  ];
}

function makeTask(over) {
  return Object.assign({
    id: 't1', title: '任务一', description: '', status: 'todo',
    createdAt: '2026-01-01T00:00:00.000Z', roles: { owner: [], rd: [], qa: [] }, assignee: '',
  }, over || {});
}

function makeDispatcherEnv(over) {
  const o = over || {};
  const state = { tasks: o.tasks || [], mode: 'crazy', markDoing: [], events: [] };
  const ensureCalls = [];
  const sendCalls = [];
  const host = {
    ensureMiniBoardRoom: async (spec) => {
      ensureCalls.push(spec);
      if (typeof o.ensure === 'function') return o.ensure(spec);
      return { status: 'created', room: { id: 'g-' + spec.taskId, name: spec.name } };
    },
    sendMiniBoardFirstMessage: async (input) => {
      sendCalls.push(input);
      if (typeof o.send === 'function') return o.send(input);
      return { status: 'confirmed', groupId: input.groupId, requestId: input.requestId, replayed: false };
    },
  };
  const dispatcher = createCrazyDispatcher({
    humanStatus: { readStatus: () => ({ mode: state.mode, updatedAt: null, problem: null }) },
    listTasks: () => state.tasks,
    listBots: () => makeBots(),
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
  return { dispatcher, state, ensureCalls, sendCalls };
}

function makePluginCtx(over = {}) {
  const effectDisposers = [];
  const ctx = {
    inject: (_deps, cb) => {
      cb({
        webServer: { register: () => () => {} },
        dsBotRoster: over.roster || null,
        dsh: over.dsh || null,
        tools: { register: () => () => {} },
      });
    },
    effect: (fn) => {
      const disposer = fn();
      if (typeof disposer === 'function') effectDisposers.push(disposer);
      return disposer;
    },
    logger: { debug: () => {}, info: () => {}, warn: () => {} },
  };
  return { ctx, effectDisposers };
}

function mockRes() {
  const res = { statusCode: null, headers: null, body: '' };
  res.writeHead = (code, headers) => { res.statusCode = code; res.headers = headers; };
  res.end = (chunk) => { res.body = chunk == null ? '' : String(chunk); };
  return res;
}

async function startFakeHost(response) {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(response));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, received, port: server.address().port };
}

const ROLES_6 = { owner: ['Zeta'], pm: [], tl: [], rd: ['Eta'], qa: ['Theta'], uat: [] };

// ---------- 单元：常量与宿主同契约 ----------
test('W78 单元：长度常量与宿主 constants.js 同契约（60 / 2000）', () => {
  assert.equal(ROOM_NAME_MAX, 60);
  assert.equal(ROOM_NOTICE_MAX, 2000);
});

// ---------- 单元：clampGroupName ----------
test('W78 单元：clampGroupName 超长截断 60、折叠空白、短名原样、幂等', () => {
  assert.equal(clampGroupName('x'.repeat(80)).length, 60);
  assert.equal(clampGroupName('  a \n\t  b  '), 'a b');
  assert.equal(clampGroupName('短名'), '短名');
  const long = clampGroupName('任务 t1 · ' + 'x'.repeat(100));
  assert.equal(long.length, 60);
  assert.equal(clampGroupName(long), long, '幂等');
});

test('W78 单元：clampGroupName 折叠后为空显式抛错（绝不静默放行）', () => {
  for (const bad of ['', '   ', '\n\t ', null, undefined]) {
    assert.throws(() => clampGroupName(bad), /群名不能为空/, JSON.stringify(bad));
  }
});

// ---------- 单元：clampNotice ----------
test('W78 单元：clampNotice 超长截断至 ≤2000 并附截断说明，前缀完整保留', () => {
  const text = 'a'.repeat(2500);
  const out = clampNotice(text);
  assert.ok(out.length <= ROOM_NOTICE_MAX, '最终长度必 ≤ 2000（实测 ' + out.length + '）');
  assert.ok(out.endsWith(NOTICE_TRUNCATION_MARKER), '尾部附截断说明');
  assert.equal(out.slice(0, ROOM_NOTICE_MAX - NOTICE_TRUNCATION_MARKER.length), 'a'.repeat(1988), '正文前缀完整');
  assert.equal(clampNotice(out), out, '幂等');
});

test('W78 单元：clampNotice 短公告一字不改（四行格式保持）、整 2000 不加说明', () => {
  const multiline = buildTaskNotice({ id: 't_x', title: '核对估值', description: '第一行\n第二行' });
  assert.equal(clampNotice(multiline), multiline, '短公告（含换行正文）原样返回');
  const single = buildTaskNotice({ id: 't_y', title: '标题', description: '正文' });
  assert.equal(single.split('\n').length, 4, '四行格式基线');
  const exact = 'b'.repeat(ROOM_NOTICE_MAX);
  assert.equal(clampNotice(exact), exact, '恰好 2000 不截断');
  assert.equal(clampNotice(null), '');
  assert.equal(clampNotice(undefined), '');
});

test('W78 单元：clampNotice 切点不劈开代理对（emoji 整体让位，不产生落单代理项）', () => {
  // 切点 = 2000 - 说明长(12) = 1988；1987 位放高代理、1988 位放低代理。
  const text = 'x'.repeat(1987) + '\u{1F600}' + 'y'.repeat(100);
  const out = clampNotice(text);
  assert.equal(out, 'x'.repeat(1987) + NOTICE_TRUNCATION_MARKER, '低半区切点代理对整体让位');
  // 高代理恰落在切点：1988 位放高代理、1989 位放低代理，同样整体让位。
  const highAtCut = 'x'.repeat(1988) + '\u{1F600}' + 'y'.repeat(100);
  const highOut = clampNotice(highAtCut);
  assert.equal(highOut, 'x'.repeat(1987) + NOTICE_TRUNCATION_MARKER, '高半区切点代理对整体让位');
  for (const candidate of [out, highOut]) {
    for (let i = 0; i < candidate.length; i += 1) {
      const code = candidate.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = candidate.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, '高代理后必跟低代理');
        i += 1;
      }
    }
  }
});

// ---------- 单元：clampRoomSpec ----------
test('W78 单元：clampRoomSpec 收口 name/notice、保留其余字段、不改输入、幂等', () => {
  const spec = {
    taskId: 't1',
    name: '  ' + 'n'.repeat(70),
    notice: 'z'.repeat(2500),
    memberIds: ['b1', 'b2', 'b3'],
    adminId: 'b1',
  };
  const out = clampRoomSpec(spec);
  assert.equal(out.name.length, 60);
  assert.ok(out.notice.length <= ROOM_NOTICE_MAX);
  assert.equal(out.taskId, 't1');
  assert.deepEqual(out.memberIds, ['b1', 'b2', 'b3']);
  assert.equal(spec.name.length, 72, '输入对象不被修改');
  assert.equal(spec.notice.length, 2500, '输入对象不被修改');
  assert.deepEqual(clampRoomSpec(out), out, '幂等');
});

test('W78 单元：clampRoomSpec 非对象原样透传、非字符串字段不动（宿主自有契约拒绝）', () => {
  assert.equal(clampRoomSpec(null), null);
  assert.equal(clampRoomSpec(undefined), undefined);
  assert.equal(clampRoomSpec('str'), 'str');
  const odd = { name: 123, notice: null, taskId: 't9' };
  const out = clampRoomSpec(odd);
  assert.equal(out.name, 123);
  assert.equal(out.notice, null);
  assert.equal(out.taskId, 't9');
});

// ---------- 单元：默认构造器收口 + 首条消息不截断 ----------
test('W78 单元：defaultNotice/defaultGroupName 超长收口；defaultFirstMessage 保持完整', () => {
  const longDesc = 'd'.repeat(3000);
  const notice = defaultNotice({ id: 't9', title: '标题', description: longDesc });
  assert.ok(notice.length <= ROOM_NOTICE_MAX, '默认公告收口 ≤2000');
  assert.ok(notice.endsWith(NOTICE_TRUNCATION_MARKER), '附截断说明');
  const shortNotice = defaultNotice({ id: 't9', title: '标题', description: '' });
  assert.equal(shortNotice.split('\n').length, 4, '短公告四行格式不变');
  assert.ok(shortNotice.split('\n')[2].endsWith('（无）'));
  assert.equal(defaultGroupName({ id: 't9', title: 'x'.repeat(100) }).length, 60);
  // 首条消息绝不截断：完整 description 原样在内。
  const first = defaultFirstMessage(
    { id: 't9', title: '标题', description: longDesc },
    { ownerNames: ['Zeta'], roleNames: ROLES_6 },
  );
  assert.ok(first.includes(longDesc), '首条消息保持完整 description');
  assert.ok(first.length > ROOM_NOTICE_MAX, '首条消息可超 2000（不经过收口）');
});

// ---------- 集成：自动准入 ----------
test('W78 集成：自动准入——超长 description 任务的建群 spec 收口、首条消息完整', async () => {
  const longDesc = 'longdesc'.repeat(400); // 3200 字符，超宿主公告上限
  const env = makeDispatcherEnv({ tasks: [makeTask({ id: 'a', roles: ROLES_6, description: longDesc })] });
  await env.dispatcher.runOnce();
  env.dispatcher.close();
  assert.equal(env.ensureCalls.length, 1, '恰好建群一次');
  const spec = env.ensureCalls[0];
  assert.ok(spec.notice.length <= ROOM_NOTICE_MAX, '宿主收到的公告 ≤2000');
  assert.ok(spec.notice.endsWith(NOTICE_TRUNCATION_MARKER), '公告附截断说明');
  assert.ok(spec.notice.includes(longDesc.slice(0, 100)), '公告正文前缀保留');
  assert.ok(spec.name.length <= ROOM_NAME_MAX, '群名 ≤60');
  assert.equal(env.sendCalls.length, 1);
  assert.ok(env.sendCalls[0].text.includes(longDesc), '首条消息保持完整（不截断）');
});

// ---------- 集成：手动建群 ----------
test('W78 集成：手动建群——超限 spec 在 ensure 出口收口、首条消息完整', async () => {
  const longDesc = 'd'.repeat(2500);
  const env = makeDispatcherEnv({ tasks: [makeTask({ id: 'a', roles: ROLES_6 })] });
  const spec = {
    taskId: 'a',
    name: '[a] ' + 'x'.repeat(80),
    memberIds: ['b1', 'b2', 'b3'],
    adminId: 'b1',
    notice: '- 任务详情：' + longDesc,
  };
  const firstText = '完整首发 ' + longDesc;
  await env.dispatcher.createManualGroup(env.state.tasks[0], {
    spec, firstText, roles: ROLES_6,
    members: [{ id: 'b1', name: 'Zeta' }, { id: 'b2', name: 'Eta' }, { id: 'b3', name: 'Theta' }],
  });
  env.dispatcher.close();
  assert.equal(env.ensureCalls.length, 1);
  const sent = env.ensureCalls[0];
  assert.ok(sent.notice.length <= ROOM_NOTICE_MAX, '宿主收到的公告 ≤2000');
  assert.ok(sent.notice.endsWith(NOTICE_TRUNCATION_MARKER));
  assert.ok(sent.name.length <= ROOM_NAME_MAX);
  assert.equal(env.sendCalls[0].text, firstText, '首条消息一字不改');
});

// ---------- 集成：老隔离预留接管 ----------
test('W78 集成：老 quarantined 预留带超限 spec——手动接管归一化，落盘与宿主均合规', async () => {
  const writes = [];
  const staleSpec = {
    taskId: 'blocked',
    name: '[blocked] ' + 'x'.repeat(80),
    memberIds: ['b1', 'b2', 'b3'],
    adminId: 'b1',
    notice: 'n'.repeat(2600),
  };
  const record = {
    taskId: 'blocked', spec: staleSpec, firstText: '原始首发',
    members: [{ id: 'b1', name: 'Zeta' }, { id: 'b2', name: 'Eta' }, { id: 'b3', name: 'Theta' }],
    roles: ROLES_6, phase: 'reserved', groupId: null, requestId: null,
    startedAt: '2026-12-18T00:00:00.000Z', source: 'automatic',
    ensureAmbiguous: false, attempts: 3, nextRetryAt: 0,
    quarantined: true, quarantine: { code: 'mini-board/unconfirmed' },
    circuitBreakHold: false, attemptId: 'old-attempt',
  };
  const env = makeDispatcherEnv({
    tasks: [makeTask({ id: 'blocked', roles: ROLES_6 })],
    dispatcherOpts: {
      reservationStore: { read: () => [record], write: (list) => { writes.push(list); } },
    },
  });
  await env.dispatcher.createManualGroup(env.state.tasks[0], {
    spec: staleSpec, firstText: '原始首发', roles: ROLES_6,
    members: record.members,
  });
  env.dispatcher.close();
  assert.ok(writes.length > 0, '接管后持久化已发生');
  // 确认完成后预留会被释放移除，故校验「接管落盘」的中间写入：存在一条含已归一化 spec 的写入。
  const clampedPersisted = writes.some((list) => Array.isArray(list)
    && list.some((r) => r.taskId === 'blocked' && r.spec
      && typeof r.spec.notice === 'string'
      && r.spec.notice.length <= ROOM_NOTICE_MAX
      && r.spec.notice.endsWith(NOTICE_TRUNCATION_MARKER)));
  assert.ok(clampedPersisted, '磁盘预留 spec 已归一化收口（接管落盘）');
  const last = writes[writes.length - 1];
  assert.ok(!last.some((r) => r.taskId === 'blocked'), '首发确认后预留已释放（末次写入不含该单）');
  assert.equal(env.ensureCalls.length, 1, '接管后按原键重新 ensure');
  assert.ok(env.ensureCalls[0].notice.length <= ROOM_NOTICE_MAX, '宿主收到合规 spec');
  assert.ok(env.ensureCalls[0].notice.endsWith(NOTICE_TRUNCATION_MARKER));
  assert.equal(env.sendCalls[0].text, '原始首发', '接管恢复只走原首发键');
});

// ---------- 集成：POST /api/tasks/:id/notice ----------
test('W78 集成：/api/tasks/:id/notice——超长公告收口后写宿主，落盘与回包一致', async () => {
  const fake = await startFakeHost({ ok: true, value: { room: { id: 'room-live' }, changes: {} } });
  try {
    const dataFile = path.join(tmpDir('room-limit-route-'), 'tasks.json');
    const { ctx, effectDisposers } = makePluginCtx();
    const api = apply(ctx, { dataFile, humanStatusFile: path.join(path.dirname(dataFile), 'human-status.json') });
    const longDesc = 'd'.repeat(3000);
    const task = api.store.create({ title: '超长公告任务', description: longDesc });
    const req = {
      method: 'POST',
      url: '/api/tasks/' + task.id + '/notice',
      body: { groupId: 'room-live' },
      headers: { host: 'dsh.example.com', cookie: 'login=stub-cookie', origin: 'https://dsh.example.com' },
      socket: { localPort: fake.port },
    };
    const res = mockRes();
    await api.handlePluginRequest(req, res);
    for (const d of effectDisposers) { try { d(); } catch { /* best effort */ } }
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.written, true);
    assert.ok(payload.notice.length <= ROOM_NOTICE_MAX, '回包公告 ≤2000');
    assert.ok(payload.notice.endsWith(NOTICE_TRUNCATION_MARKER));
    assert.ok(payload.notice.startsWith('- 任务 ID：' + task.id), '四行格式头部保持');
    assert.ok(!payload.notice.includes('d'.repeat(2100)), '超长正文确已截断');
    const stored = api.store.get(task.id);
    assert.equal(stored.group.notice, payload.notice, '落盘与回包一致');
    assert.equal(stored.group.noticeError, '');
    assert.equal(fake.received.length, 1);
    const sentBody = JSON.parse(fake.received[0].body);
    assert.equal(sentBody.endpoint, 'update-room');
    assert.equal(sentBody.payload.notice, payload.notice, '宿主收到收口后的公告');
    assert.ok(sentBody.payload.notice.length <= ROOM_NOTICE_MAX);
  } finally {
    await new Promise((resolve) => fake.server.close(resolve));
  }
});

// ---------- 集成：createGroupForTask（buildAssignedNotice 出口收口） ----------
test('W78 集成：createGroupForTask——spec.notice 收口（分工行保留）、goal 首条消息完整', async () => {
  const bridgeCalls = { ensure: [], send: [] };
  const roster = {
    async ensureMiniBoardRoom(spec) {
      bridgeCalls.ensure.push(spec);
      return { status: 'created', room: { id: 'room-w78', name: spec.name } };
    },
    async sendMiniBoardFirstMessage(input) {
      bridgeCalls.send.push(input);
      return { status: 'confirmed', groupId: input.groupId, requestId: input.requestId, replayed: false };
    },
  };
  const { ctx, effectDisposers } = makePluginCtx({
    roster,
    dsh: {
      listBots: async () => [
        { id: 'bot-a', name: '主管' }, { id: 'bot-b', name: '开发' }, { id: 'bot-c', name: '测试' },
      ],
    },
  });
  const dataFile = path.join(tmpDir('room-limit-group-'), 'tasks.json');
  const api = apply(ctx, { dataFile, humanStatusFile: path.join(path.dirname(dataFile), 'human-status.json') });
  const longDesc = 'd'.repeat(3000);
  const task = api.store.create({
    title: '超长描述任务', description: longDesc,
    roles: { owner: ['主管'], rd: ['开发'], qa: ['测试'] },
  });
  const updated = await api.createGroupForTask(task);
  for (const d of effectDisposers) { try { d(); } catch { /* best effort */ } }
  assert.equal(bridgeCalls.ensure.length, 1, '桥接建群恰好一次');
  const spec = bridgeCalls.ensure[0];
  assert.ok(spec.notice.length <= ROOM_NOTICE_MAX, '宿主收到的公告 ≤2000');
  assert.ok(spec.notice.endsWith(NOTICE_TRUNCATION_MARKER));
  assert.ok(spec.notice.startsWith('- 任务 ID：'), 'buildAssignedNotice 四行头保持');
  // 说明：3000 字 description 下公告在 1988 字处截断，尾部「分工」行属合法截断范围；
  // 短公告分工行原样保留由单元段「短公告一字不改」锁定（clampNotice 原样返回）。
  assert.ok(spec.name.length <= ROOM_NAME_MAX);
  assert.equal(bridgeCalls.send.length, 1);
  assert.ok(bridgeCalls.send[0].text.includes(longDesc), 'goal 首条消息保持完整 description');
  assert.ok(updated.group.notice.length <= ROOM_NOTICE_MAX, '看板记录的公告同样收口');
  assert.equal(updated.status, 'doing');
});
