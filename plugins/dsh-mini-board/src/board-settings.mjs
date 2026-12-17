/**
 * 看板设置存储（t_e1f64b57）：疯狂模式 doing 并发上限、done 关联群自动解散窗口、
 * done 任务自动清理窗口三项可配置、重启保留。
 *
 * 契约（codex 书面契约 + minimax-pro TL 设计 G17）：
 * - 版本化 JSON 文件，与 dataFile 同目录（沿用 crazy-reservations.json 惯例；
 *   测试注入 tmp dataFile 即完全隔离）。
 * - 首次缺文件 → 默认值（3/3/7，不算错误）；解析失败 / 版本不支持 / 字段非法 /
 *   未知键 → state().ok=false + 显式告警，绝不回退假默认值静默生效
 *   （损坏期间 get() 返回 null，消费方必须先查 state().ok）。
 * - 写串行（promise 链互斥）→ 校验同步先行（非法请求绝不入链）→ tmp+rename
 *   原子落盘（照 store._saveAtomic 形态，补失败清理，绝不留临时垃圾）→
 *   成功后才发布内存值；落盘失败 → 5xx 语义，内存与磁盘保持上次生效值。
 * - 三项整组读写：正安全整数；天数字段按 24 小时换算且毫秒值须可安全表示。
 * - 损坏状态可由一次成功保存恢复（界面恢复路径）。
 */
import fs from 'node:fs';
import path from 'node:path';

export const BOARD_SETTINGS_VERSION = 1;

// 默认值 = 现产运行常量（疯狂并发 3 / 解散窗口 3 天 / 清理窗口 7 天）。
// 保留为导出常量：store.mjs 的 DONE_TTL_MS / GROUP_DISSOLVE_AFTER_MS 仍是
// 缺省参真源，此处默认值与之一致（golden 测试引用不破）。
export const BOARD_SETTINGS_DEFAULTS = Object.freeze({
  crazyMaxConcurrent: 3,
  groupDissolveAfterDays: 3,
  doneTaskRetentionDays: 7,
});

const SETTING_KEYS = Object.freeze(Object.keys(BOARD_SETTINGS_DEFAULTS));
const DAY_MS = 24 * 60 * 60 * 1000;

/** 天数 → 毫秒换算（输入必须已是校验通过的正安全整数；非法值属调用方缺陷）。 */
export function settingsDaysToMs(days) {
  return days * DAY_MS;
}

/**
 * 整组校验：必须恰好携带三个设置键（缺字段 / 未知键 / 非正安全整数 / 换算溢出
 * 一律拒绝），错误信息指明字段。输入可来自请求体或磁盘文件。
 */
function validateValues(input, label) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: label + ' 必须是 JSON 对象' };
  }
  const known = new Set(SETTING_KEYS);
  for (const key of Object.keys(input)) {
    if (!known.has(key)) {
      return { ok: false, error: label + ' 未知字段：' + key };
    }
  }
  const values = {};
  for (const key of SETTING_KEYS) {
    if (!Object.hasOwn(input, key)) {
      return { ok: false, error: label + ' 缺少字段：' + key };
    }
    const value = input[key];
    if (!Number.isSafeInteger(value) || value <= 0) {
      return { ok: false, error: label + ' 字段 ' + key + ' 必须是正整数（收到 ' + JSON.stringify(value) + '）' };
    }
    if (!Number.isSafeInteger(value * DAY_MS)) {
      return { ok: false, error: label + ' 字段 ' + key + ' 按 24 小时换算后超出安全整数范围' };
    }
    values[key] = value;
  }
  return { ok: true, values };
}

/**
 * 创建设置实例。构造时同步加载一次文件。
 * @param {object} options
 * @param {string} options.filePath 设置文件路径（与 dataFile 同目录惯例）
 * @param {object} [options.logger] { warn(message) }——损坏 / 清理失败显式告警（绝不静默）
 */
export function createBoardSettings({ filePath, logger } = {}) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('board-settings: filePath 必填');
  }
  const log = logger && typeof logger.warn === 'function' ? logger : { warn: () => {} };

  // 内存态：values = 当前生效三字段；failure 非 null 即损坏态（get() 返回 null）。
  let values = { ...BOARD_SETTINGS_DEFAULTS };
  let failure = null;
  // 写串行链：所有落盘依次排队，杜绝并发交叉写；链内错误全部收口为结果对象，
  // 链本身绝不 reject（一次失败不拖垮后续保存）。
  let writeChain = Promise.resolve();

  function markCorrupt(error) {
    values = { ...BOARD_SETTINGS_DEFAULTS };
    failure = error;
    log.warn(error + '；已暂停自动准入与到期处置（解散/清理），请在看板设置中重新保存以恢复');
  }

  function loadOnce() {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        // 首次缺文件 → 默认值（契约明确不算错误，不告警）。
        values = { ...BOARD_SETTINGS_DEFAULTS };
        failure = null;
        return;
      }
      markCorrupt('board-settings 读取失败：' + String((err && err.message) || err));
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      markCorrupt('board-settings 解析失败：' + String((err && err.message) || err));
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      markCorrupt('board-settings 内容必须是 JSON 对象');
      return;
    }
    if (parsed.version !== BOARD_SETTINGS_VERSION) {
      markCorrupt('board-settings 版本不支持：' + JSON.stringify(parsed.version) + '（期望 ' + BOARD_SETTINGS_VERSION + '）');
      return;
    }
    // version 已单独消费；其余键必须恰好是三个设置字段（未知键仍拒绝）。
    const fileValues = { ...parsed };
    delete fileValues.version;
    const checked = validateValues(fileValues, 'board-settings');
    if (!checked.ok) {
      markCorrupt(checked.error);
      return;
    }
    values = checked.values;
    failure = null;
  }

  // 原子落盘（tmp+rename，照 store._saveAtomic 形态）+ 失败清理：任一步失败
  // 移除临时文件（清理失败显式告警，绝不静默），原错误上抛由 set() 收口。
  function persist(next) {
    const tmpPath = filePath + '.' + process.pid + '.tmp';
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify({ version: BOARD_SETTINGS_VERSION, ...next }, null, 2), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (cleanupErr) {
        log.warn('board-settings 临时文件清理失败（' + tmpPath + '）：' + String((cleanupErr && cleanupErr.message) || cleanupErr));
      }
      throw err;
    }
  }

  /**
   * 整组保存三项设置。校验同步先行（非法 → 立即 400 结果，绝不入串行链、不落盘）；
   * 合法 → 排队落盘，成功后才发布内存并清除损坏态。
   * @param {object} patch 必须恰好携带 crazyMaxConcurrent / groupDissolveAfterDays / doneTaskRetentionDays
   * @returns {Promise<{ok: true, values: object} | {ok: false, status: number, error: string}>}
   */
  function set(patch) {
    const checked = validateValues(patch, 'board-settings 请求体');
    if (!checked.ok) {
      return Promise.resolve({ ok: false, status: 400, error: checked.error });
    }
    const next = checked.values;
    writeChain = writeChain.then(() => {
      try {
        persist(next);
      } catch (err) {
        // 落盘失败：磁盘与内存都保持上次生效值（rename 未发生 / 写入未成功）。
        return { ok: false, status: 500, error: 'board-settings 落盘失败：' + String((err && err.message) || err) + '；已保持上次生效值' };
      }
      // 先落盘后发布内存（顺序契约）；成功保存同时清除损坏态（界面恢复路径）。
      values = next;
      failure = null;
      return { ok: true, values: { ...next } };
    });
    return writeChain;
  }

  /** 当前生效三字段副本；损坏态返回 null（绝不用默认值掩盖损坏）。 */
  function get() {
    return failure === null ? { ...values } : null;
  }

  /** 状态位：{ ok, error }。自动准入闸门与巡检到期处置都先查这里。 */
  function state() {
    return failure === null ? { ok: true, error: null } : { ok: false, error: failure };
  }

  /** GET /api/settings 与 /api/meta 快照的公开视图。 */
  function publicView() {
    return {
      version: BOARD_SETTINGS_VERSION,
      ok: failure === null,
      values: get(),
      error: failure,
    };
  }

  loadOnce();

  return { get, set, state, publicView };
}
