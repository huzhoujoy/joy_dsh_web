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
