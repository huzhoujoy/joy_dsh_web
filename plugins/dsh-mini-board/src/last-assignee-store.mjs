/**
 * 「上次分配」后端持久化存储（t_50332808 阶段二 A；t_50332908 疯狂自动补位用）。
 *
 * 契约（antigravity 签批，2026-12-14）：
 *  - 在 dataFile 同目录持久化 last-assignee.json，形态
 *    { roles: { owner: string[], pm: string[], tl: string[], rd: string[], qa: string[], uat: string[] }, updatedAt }
 *    （2026-12-16，t_39732d30：3 角色扩 6 角色；写路径恒写全 6 键，读路径对旧
 *    3 键文件的缺失键容错为 []——见 strictRoles）；
 *  - 内部串行写入（Promise 链）+ 同目录临时文件原子 rename——读者永远看不到半个文件；
 *  - 安全读取：文件缺失/损坏/结构不对一律返回 null 并记录原因，绝不塞假值；
 *  - 保存接口仅供人工提交路径调用；自动补位调度器只读、绝不反写（见
 *    crazy-dispatcher.mjs：它只调用 read()）。
 *
 * 角色值形态与 src/last-assignee.mjs 的记录口径一致：名字数组（宿主真实名）。
 * @module last-assignee-store
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 记录中的角色键（2026-12-16，t_39732d30：3 扩 6，顺序与 store.mjs ROLE_KEYS 一致）。 */
export const LAST_ASSIGNEE_ROLES = ['owner', 'pm', 'tl', 'rd', 'qa', 'uat'];

/** 默认持久化路径（可被 dataFile 注入覆盖；测试必须注入）。 */
export const DEFAULT_LAST_ASSIGNEE_FILE = path.join(os.homedir(), '.dsh', 'dsh-mini-board', 'last-assignee.json');

/** 名字数组归一：trim、丢空、按字去重（保持首次出现顺序）。仅用于写路径（人工提交）。 */
function normalizeRoleList(value) {
  const items = Array.isArray(value) ? value : (value == null || value === '' ? [] : [value]);
  const out = [];
  for (const raw of items) {
    const name = String(raw == null ? '' : raw).trim();
    if (name && out.indexOf(name) === -1) out.push(name);
  }
  return out;
}

/**
 * 读路径严格校验（缺陷 5b，零强转；2026-12-16 t_39732d30 缺键容错）：
 * roles 必须是普通对象；6 个角色键中「存在的键」必须为数组且每个元素都是
 * trim 后非空的字符串——含对象/数字/null/空白字符串等脏元素 → 判损坏返回
 * null（绝不 String() 强转脏数据）。缺失键视为「该角色未配置」容错为 []，
 * 不再判损坏——兼容旧 3 键 last-assignee.json：读取不崩溃、不丢失已有记忆。
 * @param {unknown} roles 磁盘读出的 roles 字段
 * @returns {{owner: string[], pm: string[], tl: string[], rd: string[], qa: string[], uat: string[]}|null}
 */
function strictRoles(roles) {
  if (!roles || typeof roles !== 'object' || Array.isArray(roles)) return null;
  const out = {};
  for (const role of LAST_ASSIGNEE_ROLES) {
    if (!Object.hasOwn(roles, role)) {
      out[role] = []; // 缺失键容错（旧 3 键文件）：未配置 ≠ 损坏。
      continue;
    }
    const list = roles[role];
    if (!Array.isArray(list)) return null;
    const names = [];
    for (const item of list) {
      if (typeof item !== 'string') return null; // 对象/数字/null 等脏元素一律拒收
      const name = item.trim();
      if (name === '') return null; // 空白字符串视为损坏
      if (names.indexOf(name) === -1) names.push(name);
    }
    out[role] = names;
  }
  return out;
}

/**
 * 创建「上次分配」存储。
 *
 * @param {object} [options]
 * @param {string} [options.dataFile] 持久化文件路径（默认生产路径；测试必须注入）
 * @param {object} [options.logger] 告警出口（默认 console）
 * @param {function} [options.now] 时间戳提供者（默认 new Date().toISOString()）
 * @returns {{read: function, save: function, file: string}}
 */
export function createLastAssigneeStore(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const file = path.resolve(String(opts.dataFile || DEFAULT_LAST_ASSIGNEE_FILE));
  const logger = opts.logger && typeof opts.logger === 'object' ? opts.logger : console;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date().toISOString();
  const warnIntervalMs = Number.isFinite(opts.warnIntervalMs) ? opts.warnIntervalMs : 30000;

  let writeChain = Promise.resolve();
  let writeCounter = 0;
  let lastWarnAt = 0;

  function warn(message) {
    const nowMs = Date.now();
    if (nowMs - lastWarnAt < warnIntervalMs) return; // 限频
    lastWarnAt = nowMs;
    const fn = typeof logger.warn === 'function' ? logger.warn
      : (typeof logger.log === 'function' ? logger.log : null);
    if (!fn) return;
    try { fn.call(logger, '[last-assignee-store] %s (%s)', message, file); } catch (err) { /* noop */ }
  }

  /**
   * 安全读取：成功返回 { roles: { owner, rd, qa }, updatedAt }；
   * 缺失/损坏/结构不对返回 null（并限频记录原因），绝不塞假值。
   * @returns {{roles: {owner: string[], rd: string[], qa: string[]}, updatedAt: string|null}|null}
   */
  function read() {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      const code = err && err.code === 'ENOENT' ? 'missing' : 'read-failed';
      warn('读取 ' + code + '：' + String((err && err.message) || err));
      return null;
    }
    try {
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('记录不是对象');
      const roles = data.roles && typeof data.roles === 'object' && !Array.isArray(data.roles) ? data.roles : null;
      if (!roles) throw new Error('缺少 roles 对象');
      // 读路径严格校验（缺陷 5b）：脏元素/结构损坏一律判 corrupt，绝不强转。
      const strict = strictRoles(roles);
      if (!strict) throw new Error('roles 结构损坏：存在的角色键必须均为非空字符串数组');
      return {
        roles: strict,
        updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
      };
    } catch (err) {
      warn('读取 corrupt：' + String((err && err.message) || err));
      return null;
    }
  }

  async function writeRecord(record) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + (++writeCounter);
    try {
      fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, file); // 同目录 rename：原子替换，读者不会看到半个文件
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch (unlinkErr) { /* noop */ }
      throw err; // 人工提交路径必须看到写失败
    }
    return record;
  }

  /**
   * 保存（仅人工提交路径调用；自动补位不反写）。串行排队 + 原子 rename。
   * 写路径恒写全 6 键（t_39732d30）：未提供的角色键归一为 []。
   * @param {{owner?: unknown, pm?: unknown, tl?: unknown, rd?: unknown, qa?: unknown, uat?: unknown}} rolesInput 角色名数组
   * @returns {Promise<{roles: {owner: string[], pm: string[], tl: string[], rd: string[], qa: string[], uat: string[]}, updatedAt: string}>}
   */
  function save(rolesInput) {
    const rolesIn = rolesInput && typeof rolesInput === 'object' ? rolesInput : {};
    const rolesOut = {};
    for (const role of LAST_ASSIGNEE_ROLES) {
      rolesOut[role] = normalizeRoleList(rolesIn[role]);
    }
    const record = {
      roles: rolesOut,
      updatedAt: nowFn(),
    };
    writeChain = writeChain.then(() => writeRecord(record), () => writeRecord(record));
    return writeChain;
  }

  return { read, save, file };
}
