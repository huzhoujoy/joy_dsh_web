/**
 * 人类状态（dsh-human-status 插件的状态文件）只读监视器（t_50332908 阶段二 A）。
 *
 * 契约（antigravity 签批，2026-12-14）：
 *  - 只读解析 { mode, updatedAt }；文件缺失 / 损坏 / 未知 mode 一律判为非 crazy，
 *    并限频记录原因（不抛错、不静默误触发）；
 *  - 监听父目录中目标文件名事件（fs.watch 目录级，兼容「写临时文件 + rename」
 *    的原子替换：rename 事件到达时新文件已就位），辅以可配置轮询兜底（默认 5s）；
 *  - readMode() / readStatus() / isCrazy() 实时重读（同步读，文件极小）；
 *  - start() / close() 完整释放 watcher 与 timer；close 幂等；close 后 start 无效。
 *
 * 纪律：本模块绝不写状态文件、绝不抛错给调用方（watch/读失败只限频告警）。
 * @module human-status-watcher
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** dsh-human-status 的合法三态（与插件 VALID_MODES 同口径）。 */
export const HUMAN_STATUS_MODES = ['normal', 'yolo', 'crazy'];

/** 生产状态文件默认路径（可被 humanStatusFile 注入覆盖；测试必须注入）。 */
export const DEFAULT_HUMAN_STATUS_FILE = path.join(os.homedir(), '.dsh', 'human-status.json');

/**
 * 解析状态文件文本为 { mode, updatedAt, problem, raw? }。
 * problem：null=合法；'corrupt'=JSON 坏/非对象；'unknown-mode'=mode 不在三态内。
 * @param {string} rawText 文件全文
 * @returns {{mode: string|null, updatedAt: string|null, problem: string|null, raw?: unknown}}
 */
export function parseHumanStatus(rawText) {
  let data;
  try {
    data = JSON.parse(rawText);
  } catch (err) {
    return { mode: null, updatedAt: null, problem: 'corrupt' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { mode: null, updatedAt: null, problem: 'corrupt' };
  }
  const updatedAt = typeof data.updatedAt === 'string' ? data.updatedAt : null;
  const mode = typeof data.mode === 'string' ? data.mode : '';
  if (!HUMAN_STATUS_MODES.includes(mode)) {
    return { mode: null, updatedAt, problem: 'unknown-mode', raw: data.mode };
  }
  return { mode, updatedAt, problem: null };
}

/**
 * 创建人类状态监视器。
 *
 * @param {object} [options]
 * @param {string} [options.humanStatusFile] 状态文件路径（默认生产路径；测试必须注入）
 * @param {number} [options.pollIntervalMs=5000] 轮询兜底间隔；<=0 关闭轮询
 * @param {number} [options.warnIntervalMs=30000] 问题告警限频间隔
 * @param {function} [options.onModeChange] mode 变化回调（含首次读取），入参
 *   { mode, problem, updatedAt, file }；回调抛错被吞（绝不向宿主抛错）
 * @param {function} [options.watchFn] 目录监听注入 (dir, options, listener) => watcher
 *   （默认 fs.watch；测试注入假 watcher 以复现运行期 error）
 * @param {object} [options.logger] 告警出口（默认 console）
 * @returns {{start: function, close: function, readMode: function, readStatus: function, isCrazy: function}}
 */
export function createHumanStatusWatcher(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const humanStatusFile = path.resolve(String(opts.humanStatusFile || DEFAULT_HUMAN_STATUS_FILE));
  const pollIntervalMs = Number.isFinite(opts.pollIntervalMs) ? opts.pollIntervalMs : 5000;
  const warnIntervalMs = Number.isFinite(opts.warnIntervalMs) ? opts.warnIntervalMs : 30000;
  const onModeChange = typeof opts.onModeChange === 'function' ? opts.onModeChange : null;
  const watchFn = typeof opts.watchFn === 'function' ? opts.watchFn : fs.watch;
  const logger = opts.logger && typeof opts.logger === 'object' ? opts.logger : console;

  const dir = path.dirname(humanStatusFile);
  const base = path.basename(humanStatusFile);

  let watcher = null;
  let timer = null;
  let debounceTimer = null;
  let started = false;
  let closed = false;
  let lastEmitted; // undefined = 尚未发出过任何 mode
  let lastWarnAt = 0;

  function warn(problem, detail) {
    const nowMs = Date.now();
    if (nowMs - lastWarnAt < warnIntervalMs) return; // 限频：同类问题不刷屏
    lastWarnAt = nowMs;
    const fn = typeof logger.warn === 'function' ? logger.warn
      : (typeof logger.log === 'function' ? logger.log : null);
    if (!fn) return;
    try { fn.call(logger, '[human-status-watcher] %s: %s (%s)', problem, detail, humanStatusFile); } catch (err) { /* noop */ }
  }

  /** 同步实时重读状态文件（缺失/损坏/未知 mode → mode=null + problem）。 */
  function readStatus() {
    let text;
    try {
      text = fs.readFileSync(humanStatusFile, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        warn('missing', '状态文件不存在');
        return { mode: null, updatedAt: null, problem: 'missing' };
      }
      warn('corrupt', '状态文件读取失败：' + String((err && err.message) || err));
      return { mode: null, updatedAt: null, problem: 'corrupt' };
    }
    const status = parseHumanStatus(text);
    if (status.problem === 'corrupt') warn('corrupt', '状态文件 JSON 损坏或不是对象');
    if (status.problem === 'unknown-mode') warn('unknown-mode', '未知 mode：' + String(status.raw));
    return status;
  }

  /** 实时当前 mode（缺失/损坏/未知一律 null，即非 crazy）。 */
  function readMode() {
    return readStatus().mode;
  }

  /** 实时是否疯狂态（任何异常形态都判非疯狂，绝不误触发）。 */
  function isCrazy() {
    return readMode() === 'crazy';
  }

  function emitIfChanged() {
    if (closed) return;
    const status = readStatus();
    if (status.mode === lastEmitted) return;
    lastEmitted = status.mode;
    if (!onModeChange) return;
    try {
      onModeChange({ mode: status.mode, problem: status.problem, updatedAt: status.updatedAt, file: humanStatusFile });
    } catch (err) { /* 回调抛错绝不向宿主传播 */ }
  }

  function scheduleRead() {
    if (closed || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      emitIfChanged();
    }, 60); // 原子 rename 后的微小 settling 窗口
    if (debounceTimer && typeof debounceTimer.unref === 'function') debounceTimer.unref();
  }

  /** 启动：目录级 watch（仅关注目标文件名）+ 轮询兜底 + 首次读取。幂等。 */
  function start() {
    if (closed || started) return api;
    started = true;
    try {
      watcher = watchFn(dir, { persistent: false }, (event, filename) => {
        if (closed) return;
        if (filename == null || String(filename) === base) scheduleRead();
      });
      if (watcher && typeof watcher.on === 'function') {
        // 运行期监听错误（缺陷 5a）：安全关闭坏 watcher、限频告警、降级靠轮询继续，
        // 绝不让未捕获异常打断宿主。轮询 timer 不受影响，读取能力不丢。
        watcher.on('error', (err) => {
          const dead = watcher;
          watcher = null;
          if (dead && typeof dead.close === 'function') {
            try { dead.close(); } catch (closeErr) { /* noop */ }
          }
          warn('watch-error', '目录监听运行期错误，降级为仅轮询：' + String((err && err.message) || err));
        });
      }
      if (watcher && typeof watcher.unref === 'function') watcher.unref();
    } catch (err) {
      watcher = null;
      warn('watch-failed', '目录监听不可用，仅轮询兜底：' + String((err && err.message) || err));
    }
    if (pollIntervalMs > 0) {
      timer = setInterval(() => { emitIfChanged(); }, pollIntervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
    emitIfChanged(); // 首次读取：让调用方立刻拿到当前值
    return api;
  }

  /** 完整释放 watcher / 轮询 timer / 去抖 timer。幂等；close 后 start 无效。 */
  function close() {
    if (closed) return;
    closed = true;
    if (watcher) { try { watcher.close(); } catch (err) { /* noop */ } watcher = null; }
    if (timer) { clearInterval(timer); timer = null; }
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  }

  const api = { start, close, readMode, readStatus, isCrazy };
  return api;
}
