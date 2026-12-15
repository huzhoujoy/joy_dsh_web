import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { apply } from '../src/index.mjs';
import { renderBoardHtml } from '../src/ui.mjs';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

test('一键拉群：已鉴权看板路由通过宿主桥接保存公告并确认首发，不建 group_goal', async t => {
  const calls = [];
  const bots = [
    { id: 'bot-0', name: '主管' },
    { id: 'bot-1', name: '开发' },
    { id: 'bot-2', name: '测试' },
  ];
  let route;
  const dataFile = path.join(tmpDir('mini-board-e2e-'), 'tasks.json');
  const api = apply({
    inject: (_deps, cb) => cb({
      webServer: { register(config) { route = config; return () => {}; } },
      dsh: { listBots: async () => bots },
      dsBotRoster: {
        ensureMiniBoardRoom: async spec => {
          calls.push({ endpoint: 'ensure', spec });
          return { status: 'created', room: { id: 'room-live', name: spec.name } };
        },
        sendMiniBoardFirstMessage: async input => {
          calls.push({ endpoint: 'send', input });
          return { status: 'confirmed', groupId: input.groupId, requestId: input.requestId };
        },
      },
    }),
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') t.after(dispose); },
  }, { dataFile, humanStatusFile: path.join(path.dirname(dataFile), 'human-status.json') });
  const requests = [];
  const host = http.createServer(async (req, res) => {
    requests.push({ path: req.url, host: req.headers.host, cookie: req.headers.cookie });
    if (route.auth(req) === 'required' && req.headers.cookie !== 'dsh_wua_session=test') {
      res.writeHead(403);
      res.end();
      return;
    }
    await route.handler(req, res);
  });
  await new Promise(resolve => host.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => host.close(resolve)));
  const origin = 'http://127.0.0.1:' + host.address().port;
  assert.equal(route.auth({}), 'required', '看板路由须声明宿主登录态必需');
  assert.equal((await globalThis.fetch(origin + '/plugins/dsh-mini-board/api/meta')).status, 403);
  const task = api.store.create({
    title: '核对估值',
    description: '用真实接口复核最新一批数据。',
    roles: { owner: ['主管'], rd: ['开发'], qa: ['测试'] },
  });

  const elements = new Map();
  const element = (id, value) => {
    if (!elements.has(id)) {
      elements.set(id, { value: value === undefined ? '' : value, addEventListener() {}, classList: { add() {}, remove() {} } });
    }
    return elements.get(id);
  };
  element('detailTitle', task.title);
  element('detailDesc', task.description);
  element('detailStatus', task.status);
  element('detailResult', task.result);

  const document = {
    getElementById(id) { return element(id); },
    querySelectorAll(selector) {
      const role = /^#menu-(\w+) /.exec(selector)?.[1];
      return (task.roles[role] || []).map((value) => ({ value }));
    },
  };
  const alerts = [];
  const window = {
    document,
    sessionStorage: memoryStorage(),
    location: { href: '/plugins/dsh-mini-board' },
    alert: (msg) => alerts.push(msg),
    setInterval() {},
  };
  window.window = window.self = window.top = window;

  const fetch = (url, options = {}) => {
    assert.notEqual(url, '/api/bot', '页面不得直接调用宿主');
    assert.equal(options.credentials, 'same-origin');
    return globalThis.fetch(origin + url, {
      ...options,
      headers: { ...options.headers, cookie: 'dsh_wua_session=test' },
    });
  };

  const script = renderBoardHtml({ basePath: '/plugins/dsh-mini-board', dshHomeUrl: '/' }).match(/<script>([\s\S]*?)<\/script>/)[1];
  window.fetch = fetch;
  new vm.Script(script).runInNewContext(window);
  const rendered = () => element('col-todo').innerHTML?.includes(task.id);
  const deadline = Date.now() + 2000;
  while (!rendered() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(rendered(), '看板页面已完成初始任务渲染');
  window.openDetail(task.id);
  await window.createGroupFromDetail();

  assert.deepEqual(calls.map(call => call.endpoint), ['ensure', 'send'], '只建群和首发，无 group_goal');
  const { spec } = calls[0];
  const { notice } = spec;
  assert.ok(notice.includes('- 任务 ID：' + task.id));
  assert.ok(notice.includes('- 标题：核对估值'));
  assert.ok(notice.includes('- 任务详情：用真实接口复核最新一批数据。'));
  assert.ok(notice.includes('- 协作要求：全员围绕本任务推进，完成后同步更新看板状态。'));
  assert.equal(spec.taskId, task.id);
  assert.equal(calls[1].input.groupId, 'room-live');
  assert.equal(calls[1].input.requestId, 'mini-board:' + task.id + ':room-live');
  const createRequest = requests.find(request => request.path.endsWith('/create-group'));
  assert.equal(createRequest.cookie, 'dsh_wua_session=test', '浏览器对看板请求携带会话凭据');
  assert.equal(createRequest.host, new URL(origin).host);
  assert.equal(Object.hasOwn(spec, 'cookie'), false, '进程内桥接无需转发浏览器凭据');

  const stored = api.store.get(task.id);
  assert.equal(stored.groupId, 'room-live', '看板与群的绑定关系不变');
  assert.equal(stored.group.notice, notice);
  assert.ok(!stored.group.noticeError);
  assert.equal(stored.group.goalSent, true);
  assert.equal(stored.status, 'doing');
  assert.equal(alerts.length, 0, '全链路无错误提示：' + JSON.stringify(alerts));

});
