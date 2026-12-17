/**
 * board-settings 设置存储与 API 回归（t_e1f64b57）。
 * 全部数据落 os.tmpdir() mkdtemp 临时目录或注入 dataFile 的隔离 api 实例，
 * 绝不碰生产 data/tasks.json、运行宿主与真实群。黄金断言只读——本文件只新增。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createBoardSettings, settingsDaysToMs,
  BOARD_SETTINGS_DEFAULTS, BOARD_SETTINGS_VERSION,
} from '../src/board-settings.mjs';

// ---------- 工具 ----------
function tmpSettingsFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-settings-'));
  return path.join(dir, 'board-settings.json');
}

function silentLogger() {
  const warns = [];
  return { warns, warn: (m) => warns.push(String(m)) };
}

const DEFAULT_VALUES = { crazyMaxConcurrent: 3, groupDissolveAfterDays: 3, doneTaskRetentionDays: 7 };

// ---------- A：设置存储模块 ----------

test('A1 缺文件 → 默认 3/3/7 且不算错误、不告警', () => {
  const filePath = tmpSettingsFile();
  const logger = silentLogger();
  const settings = createBoardSettings({ filePath, logger });
  assert.deepEqual(settings.get(), DEFAULT_VALUES);
  assert.deepEqual(settings.state(), { ok: true, error: null });
  assert.equal(logger.warns.length, 0, '缺文件是契约允许的首次形态，绝不告警');
  assert.deepEqual(BOARD_SETTINGS_DEFAULTS, DEFAULT_VALUES, '默认值常量与契约一致（并发 3 / 解散 3 天 / 清理 7 天）');
  assert.equal(settingsDaysToMs(3), 3 * 24 * 60 * 60 * 1000);
  assert.equal(settingsDaysToMs(7), 7 * 24 * 60 * 60 * 1000);
});

test('A2 整组保存三项 → 原子落盘无 .tmp 残留；新实例读回同值（重启保留）', async () => {
  const filePath = tmpSettingsFile();
  const settings = createBoardSettings({ filePath });
  const result = await settings.set({ crazyMaxConcurrent: 5, groupDissolveAfterDays: 10, doneTaskRetentionDays: 14 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.values, { crazyMaxConcurrent: 5, groupDissolveAfterDays: 10, doneTaskRetentionDays: 14 });
  const dir = path.dirname(filePath);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], '落盘成功后无 .tmp 残留');
  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(onDisk.version, BOARD_SETTINGS_VERSION);
  assert.equal(onDisk.crazyMaxConcurrent, 5);
  assert.equal(onDisk.groupDissolveAfterDays, 10);
  assert.equal(onDisk.doneTaskRetentionDays, 14);
  // 模拟重启：新实例读回同值。
  const reopened = createBoardSettings({ filePath });
  assert.deepEqual(reopened.get(), { crazyMaxConcurrent: 5, groupDissolveAfterDays: 10, doneTaskRetentionDays: 14 });
  assert.equal(reopened.state().ok, true);
});

test('A3 非法输入逐项 400：缺字段/字符串/小数/null/0/负数/未知键/非对象', async () => {
  const filePath = tmpSettingsFile();
  const settings = createBoardSettings({ filePath });
  const base = { ...DEFAULT_VALUES };
  const badBodies = [
    ['缺字段', { crazyMaxConcurrent: 3, groupDissolveAfterDays: 3 }],
    ['字符串值', { ...base, crazyMaxConcurrent: '5' }],
    ['小数值', { ...base, doneTaskRetentionDays: 7.5 }],
    ['null 值', { ...base, groupDissolveAfterDays: null }],
    ['零', { ...base, crazyMaxConcurrent: 0 }],
    ['负数', { ...base, doneTaskRetentionDays: -1 }],
    ['未知键', { ...base, extra: 1 }],
    ['非对象', 'nope'],
    ['数组', [3, 3, 7]],
    ['null 请求体', null],
  ];
  for (const [label, body] of badBodies) {
    const result = await settings.set(body);
    assert.equal(result.ok, false, label + ' 必须被拒绝');
    assert.equal(result.status, 400, label + ' → 400');
    assert.ok(result.error && result.error.length > 0, label + ' 必须携带显式错误信息');
  }
  // 拒绝绝不落盘、不改内存。
  assert.equal(fs.existsSync(filePath), false, '非法请求绝不写盘');
  assert.deepEqual(settings.get(), DEFAULT_VALUES);
  assert.equal(settings.state().ok, true);
});

test('A3b 错误信息指明具体字段', async () => {
  const settings = createBoardSettings({ filePath: tmpSettingsFile() });
  const missing = await settings.set({ crazyMaxConcurrent: 3, groupDissolveAfterDays: 3 });
  assert.match(missing.error, /doneTaskRetentionDays/, '缺字段错误必须点名缺失键');
  const bad = await settings.set({ crazyMaxConcurrent: 0, groupDissolveAfterDays: 3, doneTaskRetentionDays: 7 });
  assert.match(bad.error, /crazyMaxConcurrent/, '非法值错误必须点名字段');
  const unknown = await settings.set({ ...DEFAULT_VALUES, foo: 1 });
  assert.match(unknown.error, /foo/, '未知键错误必须点名字段');
});

test('A4 落盘失败 → 500 语义、内存保持旧值、临时文件清理', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-settings-fail-'));
  const filePath = path.join(dir, 'board-settings.json');
  const logger = silentLogger();
  const settings = createBoardSettings({ filePath, logger });
  const first = await settings.set({ crazyMaxConcurrent: 4, groupDissolveAfterDays: 3, doneTaskRetentionDays: 7 });
  assert.equal(first.ok, true);

  // 形态 1：rename 目标位置被目录占据 → renameSync 失败；验证 500 + 内存旧值 + tmp 清理。
  fs.rmSync(filePath);
  fs.mkdirSync(filePath);
  const second = await settings.set({ crazyMaxConcurrent: 9, groupDissolveAfterDays: 9, doneTaskRetentionDays: 9 });
  assert.equal(second.ok, false);
  assert.equal(second.status, 500);
  assert.match(second.error, /落盘失败/);
  assert.deepEqual(settings.get(), { crazyMaxConcurrent: 4, groupDissolveAfterDays: 3, doneTaskRetentionDays: 7 }, '落盘失败后内存保持上次生效值');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'rename 失败后临时文件必须被清理');
  fs.rmSync(filePath, { recursive: true });

  // 形态 2：目录只读 → writeFileSync EACCES（tmp 都建不出来）；验证 500 + 内存旧值 + 链不损坏。
  fs.chmodSync(dir, 0o500);
  try {
    const third = await settings.set({ crazyMaxConcurrent: 8, groupDissolveAfterDays: 8, doneTaskRetentionDays: 8 });
    assert.equal(third.ok, false);
    assert.equal(third.status, 500);
    assert.deepEqual(settings.get(), { crazyMaxConcurrent: 4, groupDissolveAfterDays: 3, doneTaskRetentionDays: 7 });
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  // 恢复可写后下一次保存立即成功（串行链未被失败拖垮）。
  const fourth = await settings.set({ crazyMaxConcurrent: 6, groupDissolveAfterDays: 6, doneTaskRetentionDays: 6 });
  assert.equal(fourth.ok, true);
  assert.deepEqual(settings.get(), { crazyMaxConcurrent: 6, groupDissolveAfterDays: 6, doneTaskRetentionDays: 6 });
});

test('A5 损坏文件 → ok=false + get()=null + 显式告警；成功保存后恢复', async () => {
  const filePath = tmpSettingsFile();
  const corruptCases = [
    ['非法 JSON', '{not json'],
    ['数组根', '[1,2,3]'],
    ['版本不支持', JSON.stringify({ version: 99, ...DEFAULT_VALUES })],
    ['缺版本', JSON.stringify({ ...DEFAULT_VALUES })],
    ['字段非法', JSON.stringify({ version: BOARD_SETTINGS_VERSION, ...DEFAULT_VALUES, crazyMaxConcurrent: -2 })],
    ['未知键', JSON.stringify({ version: BOARD_SETTINGS_VERSION, ...DEFAULT_VALUES, extra: 1 })],
  ];
  for (const [label, raw] of corruptCases) {
    fs.writeFileSync(filePath, raw, 'utf8');
    const logger = silentLogger();
    const settings = createBoardSettings({ filePath, logger });
    assert.equal(settings.state().ok, false, label + ' → ok=false');
    assert.ok(settings.state().error, label + ' 必须携带错误信息');
    assert.equal(settings.get(), null, label + ' → get() 返回 null，绝不用默认值掩盖损坏');
    assert.ok(logger.warns.length > 0, label + ' 必须显式告警');
    assert.match(logger.warns.join('\n'), /暂停自动准入与到期处置/, label + ' 告警必须说明暂停范围');
    // 界面恢复路径：一次成功保存即清除损坏态。
    const healed = await settings.set({ crazyMaxConcurrent: 2, groupDissolveAfterDays: 4, doneTaskRetentionDays: 8 });
    assert.equal(healed.ok, true, label + ' → 保存后恢复');
    assert.equal(settings.state().ok, true);
    assert.deepEqual(settings.get(), { crazyMaxConcurrent: 2, groupDissolveAfterDays: 4, doneTaskRetentionDays: 8 });
  }
});

test('A6 写串行：并发 set 排队执行，最终磁盘与内存一致为最后入链值', async () => {
  const filePath = tmpSettingsFile();
  const settings = createBoardSettings({ filePath });
  const [r1, r2, r3] = await Promise.all([
    settings.set({ crazyMaxConcurrent: 1, groupDissolveAfterDays: 1, doneTaskRetentionDays: 1 }),
    settings.set({ crazyMaxConcurrent: 2, groupDissolveAfterDays: 2, doneTaskRetentionDays: 2 }),
    settings.set({ crazyMaxConcurrent: 3, groupDissolveAfterDays: 3, doneTaskRetentionDays: 3 }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.deepEqual(settings.get(), { crazyMaxConcurrent: 3, groupDissolveAfterDays: 3, doneTaskRetentionDays: 3 });
  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(onDisk.crazyMaxConcurrent, 3, '磁盘最终值 = 最后入链的保存');
  // 重启读回一致。
  assert.deepEqual(createBoardSettings({ filePath }).get(), settings.get());
});

test('A7 get() 返回副本：外部改返回值不污染内部状态', () => {
  const settings = createBoardSettings({ filePath: tmpSettingsFile() });
  const view = settings.get();
  view.crazyMaxConcurrent = 99;
  assert.equal(settings.get().crazyMaxConcurrent, 3);
});

test('A8 publicView 形态：正常 / 损坏两态', async () => {
  const filePath = tmpSettingsFile();
  const settings = createBoardSettings({ filePath });
  assert.deepEqual(settings.publicView(), {
    version: BOARD_SETTINGS_VERSION, ok: true, values: DEFAULT_VALUES, error: null,
  });
  await settings.set({ crazyMaxConcurrent: 5, groupDissolveAfterDays: 5, doneTaskRetentionDays: 5 });
  assert.deepEqual(settings.publicView().values, { crazyMaxConcurrent: 5, groupDissolveAfterDays: 5, doneTaskRetentionDays: 5 });
  fs.writeFileSync(filePath, 'broken', 'utf8');
  const reopened = createBoardSettings({ filePath });
  const view = reopened.publicView();
  assert.equal(view.ok, false);
  assert.equal(view.values, null);
  assert.ok(view.error);
});

// ---------- API 级 harness（复制自 group-done-lifecycle.test.mjs 的隔离惯例） ----------
// 加载真实 @deepseek-ai/dsh-tools（defineTool）：零污染钩子，缺包环境整体跳过。
import { EventEmitter } from 'node:events';
import { register, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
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
    '    return { url: TARGET, format: \"module\", shortCircuit: true };',
    '  }',
    '  return nextResolve(specifier, context);',
    '}',
  ].join('\n');
  register('data:text/javascript,' + encodeURIComponent(hookSource), import.meta.url);
}

const { apply } = await import(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href);

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function tmpDataFile() {
  return path.join(tmpDir('board-settings-data-'), 'tasks.json');
}

async function withHostHome(fn) {
  const home = tmpDir('board-settings-home-');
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

function makeCtx(over = {}) {
  const effectDisposers = [];
  const notes = [];
  const ctx = {
    inject: (_deps, cb) => {
      cb({
        webServer: { register: () => () => {} },
        // t_e1f64b57：C 节巡检测试注入假 roster（解散路径需要）；缺省 null 与 A 节一致。
        dsBotRoster: over.roster || null,
        // t_e1f64b57：D 节手动建群测试注入假 dsh.listBots（建群成员解析需要）；缺省 null 与 A/B/C 节一致。
        dsh: over.dsh || null,
        tools: { register: () => () => {} },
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
  return { ctx, effectDisposers, notes };
}

async function makeBoardApi(userConfig = {}, over = {}) {
  const dataFile = userConfig.dataFile || tmpDataFile();
  const { ctx, effectDisposers, notes } = makeCtx(over);
  const api = apply(ctx, Object.assign({ dataFile }, userConfig));
  await new Promise((resolve) => setImmediate(resolve));
  const dispose = () => {
    for (const d of effectDisposers) {
      try { d(); } catch { /* best effort */ }
    }
  };
  return { api, dataFile, notes, dispose };
}

// 启动巡检是异步自跑的：轮询等待 store 稳定，spy 安装才不受在途轮次干扰。
async function settleInitialSweep(api) {
  let last = '';
  for (let i = 0; i < 100; i += 1) {
    const snapshot = JSON.stringify(api.store.tasks);
    if (snapshot === last) return;
    last = snapshot;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ---------- A（API 级）：GET/PUT /api/settings + /api/meta 快照 ----------

test('A9 GET 缺文件 → 200 默认 3/3/7 且不建文件；PUT 整组 → 200 落盘、重启读回', async () => withHostHome(async () => {
  const dataFile = tmpDataFile();
  const settingsFile = path.join(path.dirname(dataFile), 'board-settings.json');
  const { api, dispose } = await makeBoardApi({ dataFile });
  try {
    const getRes = mockRes();
    await api.handlePluginRequest(mockReq('GET', '/api/settings'), getRes);
    assert.equal(getRes.statusCode, 200);
    const getView = JSON.parse(getRes.body);
    assert.equal(getView.ok, true);
    assert.equal(getView.error, null);
    assert.deepEqual(getView.values, DEFAULT_VALUES);
    assert.equal(getView.version, BOARD_SETTINGS_VERSION);
    assert.equal(fs.existsSync(settingsFile), false, '只读不建文件');

    const putRes = mockRes();
    await api.handlePluginRequest(mockReq('PUT', '/api/settings',
      { crazyMaxConcurrent: 2, groupDissolveAfterDays: 5, doneTaskRetentionDays: 21 }), putRes);
    assert.equal(putRes.statusCode, 200);
    const putView = JSON.parse(putRes.body);
    assert.equal(putView.ok, true);
    assert.deepEqual(putView.values, { crazyMaxConcurrent: 2, groupDissolveAfterDays: 5, doneTaskRetentionDays: 21 });
    assert.ok(fs.existsSync(settingsFile), '首次保存即落盘（与 dataFile 同目录）');

    // 重启保留：新 apply 实例（同 dataFile）读回同值。
    const reopened = await makeBoardApi({ dataFile });
    try {
      const get2 = mockRes();
      await reopened.api.handlePluginRequest(mockReq('GET', '/api/settings'), get2);
      assert.deepEqual(JSON.parse(get2.body).values, { crazyMaxConcurrent: 2, groupDissolveAfterDays: 5, doneTaskRetentionDays: 21 });
    } finally { reopened.dispose(); }
  } finally { dispose(); }
}));

test('A10 PUT 非法 → 400 指明字段且内存不变；GET 仍默认', async () => withHostHome(async () => {
  const { api, dispose } = await makeBoardApi();
  try {
    const bad = await (async (body) => {
      const res = mockRes();
      await api.handlePluginRequest(mockReq('PUT', '/api/settings', body), res);
      return res;
    })({ crazyMaxConcurrent: '2', groupDissolveAfterDays: 3, doneTaskRetentionDays: 7 });
    assert.equal(bad.statusCode, 400);
    assert.match(JSON.parse(bad.body).error, /crazyMaxConcurrent/);

    const missing = mockRes();
    await api.handlePluginRequest(mockReq('PUT', '/api/settings', { crazyMaxConcurrent: 2 }), missing);
    assert.equal(missing.statusCode, 400);
    assert.match(JSON.parse(missing.body).error, /groupDissolveAfterDays|doneTaskRetentionDays/);

    const getRes = mockRes();
    await api.handlePluginRequest(mockReq('GET', '/api/settings'), getRes);
    assert.deepEqual(JSON.parse(getRes.body).values, DEFAULT_VALUES, '被拒的保存绝不改变生效值');
  } finally { dispose(); }
}));

test('A11 PUT 落盘失败 → 500 且 GET 仍显示上次生效值', async () => withHostHome(async () => {
  const dataFile = tmpDataFile();
  const dir = path.dirname(dataFile);
  const { api, dispose } = await makeBoardApi({ dataFile });
  try {
    const ok = mockRes();
    await api.handlePluginRequest(mockReq('PUT', '/api/settings',
      { crazyMaxConcurrent: 4, groupDissolveAfterDays: 3, doneTaskRetentionDays: 7 }), ok);
    assert.equal(ok.statusCode, 200);

    // 目录只读 → writeFileSync EACCES（tmp 都建不出来）。
    fs.chmodSync(dir, 0o500);
    try {
      const fail = mockRes();
      await api.handlePluginRequest(mockReq('PUT', '/api/settings',
        { crazyMaxConcurrent: 9, groupDissolveAfterDays: 9, doneTaskRetentionDays: 9 }), fail);
      assert.equal(fail.statusCode, 500);
      assert.match(JSON.parse(fail.body).error, /落盘失败/);
    } finally { fs.chmodSync(dir, 0o700); }

    const getRes = mockRes();
    await api.handlePluginRequest(mockReq('GET', '/api/settings'), getRes);
    assert.deepEqual(JSON.parse(getRes.body).values,
      { crazyMaxConcurrent: 4, groupDissolveAfterDays: 3, doneTaskRetentionDays: 7 },
      '落盘失败后生效值保持上次成功保存');
  } finally { dispose(); }
}));

test('A12 损坏文件 → 构造显式告警；GET/meta 呈 ok=false+error；成功 PUT 恢复', async () => withHostHome(async () => {
  const dataFile = tmpDataFile();
  const settingsFile = path.join(path.dirname(dataFile), 'board-settings.json');
  fs.writeFileSync(settingsFile, '{broken', 'utf8');
  const { api, notes, dispose } = await makeBoardApi({ dataFile });
  try {
    assert.ok(notes.some(([level, m]) => level === 'warn' && /暂停自动准入与到期处置/.test(m)),
      '构造时发现损坏必须显式告警');
    const getRes = mockRes();
    await api.handlePluginRequest(mockReq('GET', '/api/settings'), getRes);
    assert.equal(getRes.statusCode, 200);
    const view = JSON.parse(getRes.body);
    assert.equal(view.ok, false);
    assert.equal(view.values, null);
    assert.ok(view.error);

    const metaRes = mockRes();
    await api.handlePluginRequest(mockReq('GET', '/api/meta'), metaRes);
    assert.equal(metaRes.statusCode, 200);
    const meta = JSON.parse(metaRes.body);
    assert.equal(meta.settings.ok, false, 'meta 增量快照同呈损坏态');
    assert.ok(Array.isArray(meta.bots), '既有 meta 字段不受影响');

    // 界面恢复路径：成功 PUT 即清除损坏态。
    const putRes = mockRes();
    await api.handlePluginRequest(mockReq('PUT', '/api/settings', DEFAULT_VALUES), putRes);
    assert.equal(putRes.statusCode, 200);
    const get2 = mockRes();
    await api.handlePluginRequest(mockReq('GET', '/api/settings'), get2);
    assert.equal(JSON.parse(get2.body).ok, true);
    assert.deepEqual(JSON.parse(get2.body).values, DEFAULT_VALUES);
  } finally { dispose(); }
}));

test('A13 PUT 成功唤醒调度器（并发变化对账），GET 不唤醒', async () => withHostHome(async () => {
  const { api, dispose } = await makeBoardApi();
  try {
    await settleInitialSweep(api);
    let woke = 0;
    api.crazyDispatcher.wake = () => { woke += 1; };

    const putRes = mockRes();
    await api.handlePluginRequest(mockReq('PUT', '/api/settings',
      { crazyMaxConcurrent: 1, groupDissolveAfterDays: 3, doneTaskRetentionDays: 7 }), putRes);
    assert.equal(putRes.statusCode, 200);
    assert.ok(woke > 0, '保存成功后必须唤醒调度器对账并发');

    const before = woke;
    const getRes = mockRes();
    await api.handlePluginRequest(mockReq('GET', '/api/settings'), getRes);
    assert.equal(woke, before, '只读不唤醒');

    const badRes = mockRes();
    await api.handlePluginRequest(mockReq('PUT', '/api/settings', { crazyMaxConcurrent: 0 }), badRes);
    assert.equal(badRes.statusCode, 400);
    assert.equal(woke, before, '被拒的保存不唤醒');
  } finally { dispose(); }
}));

// ---------- B：疯狂调度器函数形态上限 + 设置损坏闸门（t_e1f64b57） ----------

import { createCrazyDispatcher } from '../src/crazy-dispatcher.mjs';

const B_ROLES = { owner: ['Zeta'], rd: ['Eta'], qa: ['Theta'] };

function makeBTask(over) {
  return Object.assign({
    id: 't1', title: '任务一', description: '', status: 'todo',
    createdAt: '2026-01-01T00:00:00.000Z', roles: { owner: [], rd: [], qa: [] }, assignee: '',
  }, over || {});
}

/** 组装被测调度器：cap/admissionOpen 可变（模拟设置保存/损坏），tasks 注入闭包。 */
function makeBEnv(over) {
  const o = over || {};
  const state = {
    tasks: Array.isArray(o.tasks) ? o.tasks : [],
    cap: typeof o.cap === 'number' ? o.cap : 3,
    admissionOpen: o.admissionOpen !== false,
    events: [],
    schedules: [],
  };
  const dispatcher = createCrazyDispatcher({
    humanStatus: { readStatus: () => ({ mode: 'crazy', updatedAt: null, problem: null }) },
    listTasks: () => state.tasks,
    listBots: () => [
      { id: 'b1', name: 'Zeta' }, { id: 'b2', name: 'Eta' }, { id: 'b3', name: 'Theta' },
      { id: 'b4', name: 'Iota' }, { id: 'b5', name: 'Kappa' }, { id: 'b6', name: 'Lambda' },
    ],
    host: {
      ensureMiniBoardRoom: async (spec) => ({ status: 'created', room: { id: 'g-' + spec.taskId, name: spec.name } }),
      sendMiniBoardFirstMessage: async (input) => ({ status: 'confirmed', groupId: input.groupId, requestId: input.requestId, replayed: false }),
    },
    markTaskDoing: async () => {},
    logger: { info: () => {}, warn: () => {} },
    onEvent: (e) => state.events.push(e),
    schedule: (fn, ms) => { state.schedules.push({ fn, ms }); return state.schedules.length; },
    // t_e1f64b57：两项设置均以函数形态注入——与 index.mjs 生产接线同形态。
    maxConcurrent: () => state.cap,
    isAdmissionOpen: () => state.admissionOpen,
    ...(o.dispatcherOpts || {}),
  });
  return { dispatcher, state };
}

test('B1 函数形态上限每次现取：降档后新准入按最新上限拦截，升档即恢复', async () => {
  const roles = { ...B_ROLES };
  const env = makeBEnv({
    cap: 1,
    tasks: [makeBTask({ id: 't1', status: 'doing', roles }), makeBTask({ id: 't2', roles }), makeBTask({ id: 't3', roles })],
  });
  // cap=1 且已有 doing=1 → at-cap 拒绝（doing 0 + 活跃自动预留 0，1 + 0 >= 1）。
  const g1 = await env.dispatcher.acquireSlot(makeBTask({ id: 't2', roles }), { spec: { taskId: 't2' } });
  assert.equal(g1.ok, false);
  assert.equal(g1.capacity, true, '容量类拒绝：runOnce 跳过、不隔离、不罚退避');
  assert.match(g1.reason, /at-cap/);
  assert.equal(env.dispatcher.getReservations().length, 0, '被拒不占席');
  // 模拟保存设置：cap 1→3（函数形态在准入锁内现取）→ 下一次准入立即用新值。
  env.state.cap = 3;
  const g2 = await env.dispatcher.acquireSlot(makeBTask({ id: 't2', roles }), { spec: { taskId: 't2' } });
  assert.equal(g2.ok, true, '升档后准入立即使用最新配置值');
  assert.equal(env.dispatcher.getReservations().length, 1);
});

test('B1b doing 超上限 → doing-above-cap（自然收敛语义不变）', async () => {
  const roles = { ...B_ROLES };
  const env = makeBEnv({
    cap: 1,
    tasks: [
      makeBTask({ id: 't1', status: 'doing', roles }),
      makeBTask({ id: 't2', status: 'doing', roles }),
      makeBTask({ id: 't3', roles }),
    ],
  });
  const g = await env.dispatcher.acquireSlot(makeBTask({ id: 't3', roles }), { spec: { taskId: 't3' } });
  assert.equal(g.ok, false);
  assert.equal(g.capacity, true);
  assert.match(g.reason, /doing-above-cap: 2 > 1/, '降档后存量 doing 超上限走既有自然收敛文案');
});

test('B2 设置损坏闸门：自动准入停摆 settings-unreadable，手动建群全面豁免', async () => {
  const roles = { ...B_ROLES };
  const env = makeBEnv({
    cap: 3,
    admissionOpen: false, // 模拟 boardSettings.state().ok === false（设置损坏）
    tasks: [makeBTask({ id: 't1', roles }), makeBTask({ id: 't2', roles })],
  });
  // 自动准入 → 闸门拒绝；reason 独立文案不借 at-cap，capacity 类语义。
  const auto = await env.dispatcher.acquireSlot(makeBTask({ id: 't1', roles }), { spec: { taskId: 't1' } });
  assert.equal(auto.ok, false);
  assert.equal(auto.capacity, true, '闸门拒绝按容量类：runOnce 跳过、不隔离、不罚轮级退避');
  assert.match(auto.reason, /^settings-unreadable/);
  assert.doesNotMatch(auto.reason, /at-cap/, '不得借 at-cap 文案误导日志');
  assert.equal(env.dispatcher.getReservations().length, 0, '闸门拒绝不占席');
  // 手动建群豁免（硬契约：配置损坏不得拦手动建群）。
  const manual = await env.dispatcher.acquireSlot(makeBTask({ id: 't2', roles }), { source: 'manual', spec: { taskId: 't2' } });
  assert.equal(manual.ok, true, '手动路径豁免设置损坏闸门');
  assert.equal(manual.reservation.source, 'manual');
  // 设置修复（闸门重开）→ 自动准入恢复；手动预留不占自动席位。
  env.state.admissionOpen = true;
  const auto2 = await env.dispatcher.acquireSlot(makeBTask({ id: 't1', roles }), { spec: { taskId: 't1' } });
  assert.equal(auto2.ok, true, '闸门重开后自动准入恢复');
  assert.equal(env.dispatcher.getReservations().length, 2);
});

test('B3 降档不取消存量：3→1 后既有预留完好可正常释放，新准入按最新上限拦截，升档恢复', async () => {
  const roles = { ...B_ROLES };
  const tasks = ['t1', 't2', 't3', 't4', 't5'].map((id) => makeBTask({ id, roles }));
  const env = makeBEnv({ cap: 3, tasks });
  for (const id of ['t1', 't2', 't3']) {
    const g = await env.dispatcher.acquireSlot(makeBTask({ id, roles }), { spec: { taskId: id } });
    assert.equal(g.ok, true);
  }
  // cap 3→1 降档：存量预留不受影响（降档语义 = 只控新准入，不取消存量）。
  env.state.cap = 1;
  assert.equal(env.dispatcher.getReservations().length, 3, '降档不取消存量预留');
  const blocked = await env.dispatcher.acquireSlot(makeBTask({ id: 't4', roles }), { spec: { taskId: 't4' } });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.capacity, true);
  assert.match(blocked.reason, /at-cap/, '新准入按最新上限：doing 0 + 活跃自动预留 2 >= 1');
  // 存量预留仍可正常释放（收敛路径不受上限影响）。
  await env.dispatcher.releaseSlot('t1');
  assert.equal(env.dispatcher.getReservations().length, 2);
  // 手动建群在满档时仍豁免容量（手动不占自动席位）。
  const manual = await env.dispatcher.acquireSlot(makeBTask({ id: 't5', roles }), { source: 'manual', spec: { taskId: 't5' } });
  assert.equal(manual.ok, true, '手动建群豁免容量门禁');
  // cap 1→3 升档：自动准入恢复。
  env.state.cap = 3;
  const resumed = await env.dispatcher.acquireSlot(makeBTask({ id: 't4', roles }), { spec: { taskId: 't4' } });
  assert.equal(resumed.ok, true, '升档后新准入立即使用最新值');
});

test('B4 apply 集成：设置文件损坏 → 调度器自动准入被闸门拦截、手动豁免；PUT 修复后恢复', async () => withHostHome(async () => {
  const dataFile = tmpDataFile();
  // 损坏文件先于 apply 写入 → 构造期 loadOnce 标记 ok=false（显式告警，不回退默认值）。
  fs.writeFileSync(path.join(path.dirname(dataFile), 'board-settings.json'), '{ broken json', 'utf8');
  const { api, dispose } = await makeBoardApi({ dataFile });
  try {
    await settleInitialSweep(api);
    assert.equal(api.boardSettings.state().ok, false, '损坏设置 → ok=false');
    assert.equal(api.boardSettings.get(), null, '损坏时 get() 返回 null，绝不用假默认值掩盖');
    // 注入 todo 任务（临时实例内存注入；acquireSlot 锁内经 listTasks 重验）。
    api.store.tasks.push(makeBTask({ id: 't-b4', roles: B_ROLES }));
    api.store.tasks.push(makeBTask({ id: 't-b4m', roles: B_ROLES }));
    // 自动准入 → 设置损坏闸门拦截。
    const auto = await api.crazyDispatcher.acquireSlot(makeBTask({ id: 't-b4', roles: B_ROLES }), { spec: { taskId: 't-b4' } });
    assert.equal(auto.ok, false);
    assert.match(auto.reason, /^settings-unreadable/);
    // 手动建群豁免（硬契约）。
    const manual = await api.crazyDispatcher.acquireSlot(makeBTask({ id: 't-b4m', roles: B_ROLES }), { source: 'manual', spec: { taskId: 't-b4m' } });
    assert.equal(manual.ok, true, '设置损坏不得拦手动建群（硬契约）');
    // PUT 整组合法值 → 200，损坏态清除，自动准入恢复。
    const putRes = mockRes();
    await api.handlePluginRequest(mockReq('PUT', '/api/settings',
      { crazyMaxConcurrent: 3, groupDissolveAfterDays: 3, doneTaskRetentionDays: 7 }), putRes);
    assert.equal(putRes.statusCode, 200);
    assert.equal(api.boardSettings.state().ok, true, '成功保存后损坏态清除');
    const auto2 = await api.crazyDispatcher.acquireSlot(makeBTask({ id: 't-b4', roles: B_ROLES }), { spec: { taskId: 't-b4' } });
    assert.equal(auto2.ok, true, '修复后自动准入恢复');
  } finally { dispose(); }
}));

// ---------- C：解散/清理窗口可配置（t_e1f64b57） ----------

const DAY = 24 * 60 * 60 * 1000;

// 记录调用的假 dsBotRoster（沿用 group-done-lifecycle 惯例；解散路径需要三方法齐全）。
function makeCRoster(overrides = {}) {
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

// done 任务 + 真实群（直接落盘构造，沿用 group-done-lifecycle 惯例）。
function makeCDoneTask(overrides = {}) {
  const now = new Date().toISOString();
  return Object.assign({
    id: 't_c1', title: '窗口配置任务', description: '', status: 'done',
    assignee: 'Chief', roles: { owner: ['Chief'], rd: [], qa: [] },
    group: { id: 'grp_c1', name: '任务群 C', status: 'created', url: '', members: ['Chief'], goalSent: true },
    groupId: 'grp_c1', source: 'ui', result: '已完成', dispatchStatus: 'idle',
    doneAt: now, groupSeenAt: now, groupArchived: false, createdAt: now, updatedAt: now,
  }, overrides);
}

// 预置设置文件（apply 前写入 → 构造期即加载生效值）。
function writeCSettings(dataFile, values) {
  fs.writeFileSync(path.join(path.dirname(dataFile), 'board-settings.json'),
    JSON.stringify(Object.assign({ version: BOARD_SETTINGS_VERSION }, values), null, 2), 'utf8');
}

test('C1 解散窗口可配置：默认 3 天 done 2 天前不解散；配置 1 天后解散且日志按配置天数', async () => withHostHome(async () => {
  // 第一幕：缺省设置（无文件）→ done 2 天前未满 3 天窗口 → 不解散。
  {
    const dataFile = tmpDataFile();
    fs.writeFileSync(dataFile, JSON.stringify([
      makeCDoneTask({ id: 't_c1a', groupId: 'grp_c_a', group: { id: 'grp_c_a', name: '群 A', status: 'created' }, doneAt: new Date(Date.now() - 2 * DAY).toISOString() }),
    ], null, 2), 'utf8');
    const { roster, calls } = makeCRoster();
    const { api, dispose } = await makeBoardApi({ dataFile }, { roster });
    try {
      await settleInitialSweep(api);
      assert.deepEqual(calls.deleteRoomIfIdle, [], '默认 3 天窗口：done 2 天前不解散');
      assert.ok(api.store.get('t_c1a'), '任务保留');
    } finally { dispose(); }
  }
  // 第二幕：配置 1 天 → 同样数据成为候选并解散，日志按配置天数动态。
  {
    const dataFile = tmpDataFile();
    fs.writeFileSync(dataFile, JSON.stringify([
      makeCDoneTask({ id: 't_c1b', groupId: 'grp_c_b', group: { id: 'grp_c_b', name: '群 B', status: 'created' }, doneAt: new Date(Date.now() - 2 * DAY).toISOString() }),
    ], null, 2), 'utf8');
    writeCSettings(dataFile, { crazyMaxConcurrent: 3, groupDissolveAfterDays: 1, doneTaskRetentionDays: 7 });
    const { roster, calls } = makeCRoster();
    const { api, notes, dispose } = await makeBoardApi({ dataFile }, { roster });
    try {
      await settleInitialSweep(api);
      assert.deepEqual(calls.deleteRoomIfIdle, ['grp_c_b'], '1 天窗口：done 2 天前严格超过窗口 → 解散');
      assert.equal(api.store.get('t_c1b').groupArchived, true, '解散成功后权威归档');
      assert.ok(notes.some(([level, m]) => level === 'info' && m.includes('已解散超过 1 天')), '日志按配置天数动态格式化');
    } finally { dispose(); }
  }
}));

test('C2 清理窗口可配置：默认 7 天 done 5 天前保留；配置 3 天后清理且日志按配置天数', async () => withHostHome(async () => {
  const dataFile = tmpDataFile();
  const oldDone = new Date(Date.now() - 5 * DAY).toISOString();
  fs.writeFileSync(dataFile, JSON.stringify([
    // 无真实群：不走解散路径，纯验清理窗口。
    makeCDoneTask({ id: 't_c2', groupId: '', group: null, doneAt: oldDone, updatedAt: oldDone, createdAt: oldDone }),
  ], null, 2), 'utf8');
  const { roster, calls } = makeCRoster();
  const { api, notes, dispose } = await makeBoardApi({ dataFile }, { roster });
  try {
    await settleInitialSweep(api);
    assert.ok(api.store.get('t_c2'), '默认 7 天窗口：done 5 天前保留');
    const putRes = mockRes();
    await api.handlePluginRequest(mockReq('PUT', '/api/settings',
      { crazyMaxConcurrent: 3, groupDissolveAfterDays: 3, doneTaskRetentionDays: 3 }), putRes);
    assert.equal(putRes.statusCode, 200);
    await api.runMaintenanceSweep();
    assert.equal(api.store.get('t_c2'), null, '3 天窗口：done 5 天前 >= 窗口 → 清理（store.get 未命中返回 null）');
    assert.deepEqual(calls.deleteRoomIfIdle, [], '无群任务绝不走解散路径');
    assert.ok(notes.some(([level, m]) => level === 'info' && m.includes('已清理超过 3 天')), '清理日志按配置天数动态格式化');
  } finally { dispose(); }
}));

test('C3 设置损坏 → 巡检跳过解散与清理并显式告警；PUT 恢复后照常执行', async () => withHostHome(async () => {
  const dataFile = tmpDataFile();
  fs.writeFileSync(dataFile, JSON.stringify([
    makeCDoneTask({ id: 't_c3', groupId: 'grp_c3', group: { id: 'grp_c3', name: '群 C', status: 'created' }, doneAt: new Date(Date.now() - 6 * DAY).toISOString() }),
  ], null, 2), 'utf8');
  // 损坏文件先于 apply 写入 → 构造期 ok=false。
  fs.writeFileSync(path.join(path.dirname(dataFile), 'board-settings.json'), '{ 损坏', 'utf8');
  const { roster, calls } = makeCRoster();
  const { api, notes, dispose } = await makeBoardApi({ dataFile }, { roster });
  try {
    await settleInitialSweep(api);
    // 损坏：done 6 天前在默认 3 天窗口下本是候选，但必须跳过（绝不用默认值兜底执行）。
    assert.deepEqual(calls.deleteRoomIfIdle, [], '设置损坏：跳过自动解散');
    assert.ok(api.store.get('t_c3'), '设置损坏：任务保留');
    assert.ok(notes.some(([level, m]) => level === 'warn' && m.includes('看板设置损坏')), '显式告警，绝不静默跳过');
    // PUT 恢复 → 下轮巡检照常解散（6 天 > 默认 3 天窗口）。
    const putRes = mockRes();
    await api.handlePluginRequest(mockReq('PUT', '/api/settings',
      { crazyMaxConcurrent: 3, groupDissolveAfterDays: 3, doneTaskRetentionDays: 7 }), putRes);
    assert.equal(putRes.statusCode, 200);
    await api.runMaintenanceSweep();
    assert.deepEqual(calls.deleteRoomIfIdle, ['grp_c3'], '设置恢复后解散恢复');
    assert.equal(api.store.get('t_c3').groupArchived, true);
  } finally { dispose(); }
}));

test('C4 锁内重验现取最新配置：等锁期间调高窗口 → 本轮跳过；下轮仍按新值', async () => withHostHome(async () => {
  const dataFile = tmpDataFile();
  fs.writeFileSync(dataFile, JSON.stringify([
    makeCDoneTask({ id: 't_c4', groupId: 'grp_c4', group: { id: 'grp_c4', name: '群 D', status: 'created' }, doneAt: new Date(Date.now() - 2 * DAY).toISOString() }),
  ], null, 2), 'utf8');
  // 初始窗口 99 天：启动轮候选扫描无候选（done 2 天前远未到期），任务保留。
  writeCSettings(dataFile, { crazyMaxConcurrent: 3, groupDissolveAfterDays: 99, doneTaskRetentionDays: 7 });
  const { roster, calls } = makeCRoster();
  const { api, notes, dispose } = await makeBoardApi({ dataFile }, { roster });
  try {
    await settleInitialSweep(api);
    assert.deepEqual(calls.deleteRoomIfIdle, []);
    // 降窗到 1 天 → done 2 天前成为候选。
    const putRes = mockRes();
    await api.handlePluginRequest(mockReq('PUT', '/api/settings',
      { crazyMaxConcurrent: 3, groupDissolveAfterDays: 1, doneTaskRetentionDays: 7 }), putRes);
    assert.equal(putRes.statusCode, 200);
    // 包装候选扫描：首次（外层）扫描返回后立即把窗口调高到 99 天。
    // 锁回调经 prev.then 排队，FIFO 必然晚于 set() 的发布微任务 → 锁内必取到 99 天。
    const realDissolve = api.store.dissolveCandidates.bind(api.store);
    let fired = false;
    api.store.dissolveCandidates = (...args) => {
      const result = realDissolve(...args);
      if (!fired) {
        fired = true;
        void api.boardSettings.set({ crazyMaxConcurrent: 3, groupDissolveAfterDays: 99, doneTaskRetentionDays: 7 });
      }
      return result;
    };
    await api.runMaintenanceSweep();
    assert.deepEqual(calls.deleteRoomIfIdle, [], '锁内窗口调高 → 重验不再满足资格，跳过解散');
    assert.ok(api.store.get('t_c4'), '任务保留');
    assert.notEqual(api.store.get('t_c4').groupArchived, true, '未归档');
    assert.ok(notes.some(([level, m]) => level === 'info' && m.includes('锁内重验不再满足解散资格')), '跳过有显式日志');
    // 下轮：窗口保持 99 天 → 外层扫描即无候选（包装器不再变更）。
    await api.runMaintenanceSweep();
    assert.deepEqual(calls.deleteRoomIfIdle, [], '下轮按新值：99 天窗口绝不解散');
  } finally { dispose(); }
}));

// ---------- D：手动建群 loading 与错误分级（ui.mjs createGroupFromDetail） ----------
// VM harness 沿用 regression.test.mjs B1 的隔离惯例（黄金文件只读，harness 复制不引用）：
// 真实 apply() + 真实 dispatcher/桥接契约，仅在 fetch 层注入客户端可见的响应形态。
import vm from 'node:vm';
import { renderBoardHtml } from '../src/ui.mjs';

function dMemoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

function dJsonResponse(status, data) {
  return { status, ok: status >= 200 && status < 300, json: async () => data };
}

// opts 在每次 fetch 调用时读取：测试可在运行中切换拦截形态（模拟失败后恢复）。
// patchIntercept/createIntercept 返回 undefined 时走真实服务端；抛错即模拟网络失败。
async function makeDBoard(opts = {}) {
  const bots = ['主管', '开发', '测试'].map((name, i) => ({ id: 'bot-' + i, name }));
  const requests = [];
  const rooms = new Map();
  const bridge = {
    async ensureMiniBoardRoom(spec) {
      requests.push({ endpoint: 'ensure', payload: spec });
      const existing = rooms.get(spec.taskId);
      if (existing) return { status: 'existing', room: existing };
      const room = { id: 'room-d-live', name: '真实任务群' };
      rooms.set(spec.taskId, room);
      return { status: 'created', room };
    },
    async sendMiniBoardFirstMessage(input) {
      requests.push({ endpoint: 'send', payload: input });
      if (opts.send) return opts.send(input);
      return { status: 'confirmed', groupId: input.groupId, requestId: input.requestId };
    },
  };
  const dataFile = tmpDataFile();
  const { ctx, effectDisposers } = makeCtx({ roster: bridge, dsh: { listBots: async () => bots } });
  const api = apply(ctx, { dataFile, humanStatusFile: path.join(path.dirname(dataFile), 'human-status.json') });
  const task = api.store.create({
    title: '核对估值',
    description: '用真实接口复核最新一批数据。',
    roles: { owner: ['主管'], rd: ['开发'], qa: ['测试'] },
  });
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        value: '', addEventListener() {}, classList: { add() {}, remove() {} },
      });
      return elements.get(id);
    },
    querySelectorAll(selector) {
      const role = /^#menu-(\w+) /.exec(selector)?.[1];
      return (task.roles[role] || []).map((value) => ({ value }));
    },
  };
  const alerts = [];
  const window = {
    document, sessionStorage: dMemoryStorage(), location: { href: '/plugins/dsh-mini-board' },
    alert: (msg) => alerts.push(msg), setInterval() {},
  };
  window.window = window.self = window.top = window;
  const realFetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    const res = mockRes();
    await api.handlePluginRequest(mockReq(options.method || 'GET', url, body), res);
    return dJsonResponse(res.statusCode, JSON.parse(res.body));
  };
  window.fetch = async (url, options = {}) => {
    assert.equal(options.credentials, 'same-origin');
    const method = options.method || 'GET';
    const isPatchTask = method === 'PATCH' && url.includes('/api/tasks/');
    const isCreateGroup = method === 'POST' && url.endsWith('/create-group');
    if (isPatchTask && opts.patchIntercept) {
      const custom = await opts.patchIntercept(url, options);
      if (custom !== undefined) return custom;
    }
    if (isCreateGroup && opts.createIntercept) {
      const custom = await opts.createIntercept(url, options);
      if (custom !== undefined) return custom;
    }
    const response = await realFetch(url, options);
    if (isCreateGroup && opts.delayCreateResponse) await opts.delayCreateResponse;
    return response;
  };
  const script = renderBoardHtml().match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script).runInNewContext(window);
  await new Promise(setImmediate);
  window.openDetail(task.id);
  return {
    window, alerts, requests, api, taskId: task.id,
    button: () => elements.get('createGroupButton'),
    getTask: () => api.store.get(task.id),
    dispose: () => { for (const d of effectDisposers) { try { d(); } catch { /* best effort */ } } },
  };
}

async function waitForD(predicate, label) {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise(setImmediate);
  }
  assert.fail('等待超时：' + label);
}

test('D1 手动建群两阶段 loading 立即可见：点击同步切「保存任务配置…」，PATCH 后切建群阶段，双击被拦，成功恢复并跳转', async () => withHostHome(async () => {
  let releaseCreate;
  const gate = new Promise((resolve) => { releaseCreate = resolve; });
  const board = await makeDBoard({ delayCreateResponse: gate });
  try {
    const click = board.window.createGroupFromDetail();
    // 同步断言：第一阶段文案先于任何 await 设置——loading 立即可见。
    assert.equal(board.button().textContent, '保存任务配置…');
    assert.equal(board.button().disabled, true);
    // 双击：creatingGroup 防重入，不产生任何新请求。
    await board.window.createGroupFromDetail();
    assert.equal(board.requests.length, 0);
    // 等 PATCH 完成进入建群阶段（服务端已收建群请求，客户端响应被 gate 压住）。
    await waitForD(() => board.button().textContent === '创建任务群并发送目标…（最长约 2 分钟）', '第二阶段文案');
    assert.ok(board.requests.some((r) => r.endpoint === 'ensure'), '服务端已进入建群流程');
    // 建群阶段双击依旧被拦，不重复建群。
    await board.window.createGroupFromDetail();
    assert.equal(board.requests.filter((r) => r.endpoint === 'ensure').length, 1, '双击不重复建群');
    releaseCreate();
    await click;
    assert.equal(board.window.location.href, '/');
    assert.equal(board.getTask().status, 'doing');
    assert.equal(board.getTask().group.goalSent, true);
    assert.equal(board.button().disabled, false, '成功后按钮恢复');
    assert.equal(board.button().textContent, '创建任务群并发送目标');
    assert.deepEqual(board.alerts, [], '成功路径无告警');
  } finally { board.dispose(); }
}));

test('D2 保存阶段失败：明确「保存失败」且绝不发建群请求；按钮恢复后修正重试成功', async () => withHostHome(async () => {
  const opts = { patchIntercept: async () => dJsonResponse(500, { error: '模拟保存失败' }) };
  const board = await makeDBoard(opts);
  try {
    await board.window.createGroupFromDetail();
    assert.equal(board.alerts.length, 1);
    assert.match(board.alerts[0], /保存失败：模拟保存失败/);
    assert.match(board.alerts[0], /未发送建群请求，请修正后重试/);
    assert.deepEqual(board.requests, [], '未发送任何建群请求');
    assert.equal(board.button().disabled, false, '失败后必须恢复可操作');
    assert.equal(board.button().textContent, '创建任务群并发送目标');
    assert.equal(board.getTask().status, 'todo', '保存失败不改任务状态');
    // 模拟修正后恢复：撤掉拦截重试 → 保存成功并建群成功、跳转不变。
    opts.patchIntercept = undefined;
    await board.window.createGroupFromDetail();
    assert.equal(board.window.location.href, '/');
    assert.equal(board.getTask().status, 'doing');
    assert.equal(board.alerts.length, 1, '重试成功不新增告警');
  } finally { board.dispose(); }
}));

test('D3 确定性建群错误（409）：保留真实信息、不显示「待确认」；按钮恢复', async () => withHostHome(async () => {
  const board = await makeDBoard({
    createIntercept: async () => dJsonResponse(409, { error: '该任务已有进行中的建群预留' }),
  });
  try {
    await board.window.createGroupFromDetail();
    assert.equal(board.alerts.length, 1);
    assert.equal(board.alerts[0], '建群失败：该任务已有进行中的建群预留');
    assert.ok(!board.alerts[0].includes('待确认'), '确定性错误不得伪装成待确认');
    assert.ok(!board.alerts[0].includes('保存失败'), '保存已成功，不得误报保存失败');
    assert.equal(board.button().disabled, false);
    assert.equal(board.button().textContent, '创建任务群并发送目标');
    assert.deepEqual(board.requests, [], '拦截的 409 未触及宿主桥接');
  } finally { board.dispose(); }
}));

test('D4 建群结果不确定（网络断/503 未确认）：均提示「结果待确认」且可原键重试；按钮恢复', async () => withHostHome(async () => {
  const board1 = await makeDBoard({
    createIntercept: async () => { throw new TypeError('Failed to fetch'); },
  });
  try {
    await board1.window.createGroupFromDetail();
    assert.equal(board1.alerts.length, 1);
    assert.match(board1.alerts[0], /^建群结果待确认：Failed to fetch/);
    assert.match(board1.alerts[0], /服务端按同键继续处理/);
    assert.match(board1.alerts[0], /可原键重试或稍后刷新查询/);
    assert.equal(board1.button().disabled, false);
    assert.equal(board1.button().textContent, '创建任务群并发送目标');
  } finally { board1.dispose(); }

  const board2 = await makeDBoard({
    createIntercept: async () => dJsonResponse(503, { error: '首发结果未确认' }),
  });
  try {
    await board2.window.createGroupFromDetail();
    assert.equal(board2.alerts.length, 1);
    assert.match(board2.alerts[0], /^建群结果待确认：首发结果未确认/);
    assert.equal(board2.button().disabled, false);
    assert.equal(board2.button().textContent, '创建任务群并发送目标');
  } finally { board2.dispose(); }
}));


// ---------- E：看板设置面板客户端校验（真实 HTTP 路径 + 真实渲染输出） ----------
// t_e1f64b57 UAT 阻断修复回归：ui.mjs 整个 HTML 是一个模板字面量（191–1536 行），
// 内联校验正则 /^\d+$/ 的 \d 被模板反转义丢失，浏览器收到的是「只匹配字面 d」的
// 正则——拒绝一切正整数，设置面板完全无法保存。本节不测源码字符串：经真实 HTTP
// 路径（GET / 返回看板 HTML）取回真实内联脚本，VM 运行后断言客户端校验行为——
// 正整数被接受并真实 PUT /api/settings 落盘；非法值被拒绝且不发请求。
// 修复前 E1 红（'2' 被误拒、无 PUT）；修复后 E1/E2 绿。
async function makeESettingsBoard() {
  const dataFile = tmpDataFile();
  const { ctx, effectDisposers } = makeCtx();
  const api = apply(ctx, { dataFile });
  const htmlRes = mockRes();
  await api.handlePluginRequest(mockReq('GET', '/', undefined), htmlRes);
  assert.equal(htmlRes.statusCode, 200);
  assert.match(String(htmlRes.headers['Content-Type']), /text\/html/);
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        value: '', textContent: '', disabled: false, style: {},
        addEventListener() {}, classList: { add() {}, remove() {} },
      });
      return elements.get(id);
    },
    querySelectorAll() { return []; },
  };
  const requests = [];
  const window = {
    document, sessionStorage: dMemoryStorage(), location: { href: '/plugins/dsh-mini-board' },
    alert: () => {}, setInterval() {},
  };
  window.window = window.self = window.top = window;
  const realFetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    const res = mockRes();
    await api.handlePluginRequest(mockReq(options.method || 'GET', url, body), res);
    return dJsonResponse(res.statusCode, JSON.parse(res.body));
  };
  window.fetch = async (url, options = {}) => {
    requests.push({ method: options.method || 'GET', url, body: options.body ? JSON.parse(options.body) : undefined });
    return realFetch(url, options);
  };
  const script = htmlRes.body.match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script).runInNewContext(window);
  await new Promise(setImmediate);
  return {
    window, requests, api, dataFile,
    // 与脚本内同一 document：getElementById 按需创建，测试先建后取值。
    el: (id) => document.getElementById(id),
    dispose: () => { for (const d of effectDisposers) { try { d(); } catch { /* best effort */ } } },
  };
}

test('E1 设置面板客户端校验接受正整数：2/3/7 恰好一次 PUT /api/settings 真实落盘并显示「已保存」', async () => withHostHome(async () => {
  const board = await makeESettingsBoard();
  try {
    board.el('settingCrazyMaxConcurrent').value = '2';
    board.el('settingGroupDissolveAfterDays').value = '3';
    board.el('settingDoneTaskRetentionDays').value = '7';
    await board.window.saveSettings();
    const puts = board.requests.filter((r) => r.method === 'PUT' && r.url.endsWith('/api/settings'));
    assert.equal(puts.length, 1, '正整数必须发出恰好一次 PUT /api/settings');
    assert.deepEqual(puts[0].body, { crazyMaxConcurrent: 2, groupDissolveAfterDays: 3, doneTaskRetentionDays: 7 });
    assert.equal(board.el('settingsStatus').textContent, '已保存');
    const saved = JSON.parse(fs.readFileSync(path.join(path.dirname(board.dataFile), 'board-settings.json'), 'utf8'));
    assert.equal(saved.crazyMaxConcurrent, 2, '端到端：服务端真实落盘生效');
  } finally { board.dispose(); }
}));

test('E2 设置面板客户端校验拒绝非法值：0/abc/1.5/-1/空/3e2/ddd 均不发请求并提示「三项均须为正整数」', async () => withHostHome(async () => {
  const board = await makeESettingsBoard();
  try {
    for (const bad of ['0', 'abc', '1.5', '-1', '', '3e2', 'ddd']) {
      board.requests.length = 0;
      board.el('settingsStatus').textContent = '';
      board.el('settingCrazyMaxConcurrent').value = bad;
      board.el('settingGroupDissolveAfterDays').value = '3';
      board.el('settingDoneTaskRetentionDays').value = '7';
      await board.window.saveSettings();
      assert.equal(board.requests.filter((r) => r.method === 'PUT').length, 0, JSON.stringify(bad) + ' 不得发出 PUT');
      assert.equal(board.el('settingsStatus').textContent, '保存失败：三项均须为正整数');
    }
  } finally { board.dispose(); }
}));
