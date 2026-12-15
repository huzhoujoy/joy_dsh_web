/**
 * crazy-reservations.json 磁盘持久化存储（t_50332908 阶段二 B-2 看板薄接线）。
 *
 * 契约（antigravity/codex 签批，2026-12-15）：
 *  - 在 dataFile 同目录持久化 crazy-reservations.json（路径由调用方拼接注入）；
 *  - 写入串行（Promise 链）+ 同目录临时文件原子 rename——读者永远看不到半个文件；
 *  - 文件不存在返回 []（正常空存储）；JSON 损坏或顶层非数组直接 throw——
 *    让 crazy-dispatcher 的严格拒载保护生效（绝不把损坏快照当空数组成功）；
 *  - read() 同步（文件极小，门禁锁内同步读不引入额外 await 竞态面）。
 * @module reservation-store
 */
import fs from 'node:fs';
import path from 'node:path';

/** 预留持久化文件名（与 dataFile 同目录）。 */
export const RESERVATION_FILE_NAME = 'crazy-reservations.json';

/** 拼接预留持久化文件路径。 */
export function reservationFilePath(dir) {
  return path.join(dir, RESERVATION_FILE_NAME);
}

/**
 * 创建预留持久化存储。
 * @param {string} file crazy-reservations.json 的完整路径（调用方决定目录）
 * @returns {{read: function, write: function, file: string, dir: string}}
 */
export function createReservationStore(file) {
  const target = path.resolve(String(file || ''));
  const dir = path.dirname(target);
  let writeChain = Promise.resolve();
  let writeCounter = 0;

  /**
   * 同步读取全部预留。文件不存在 → []；JSON 损坏/顶层非数组 → throw。
   * @returns {object[]}
   */
  function read() {
    let text;
    try {
      text = fs.readFileSync(target, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err; // 其他读取失败：抛给调用方（调度器按存储级错误拒载）
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error('预留快照 JSON 损坏：' + String((err && err.message) || err));
    }
    if (!Array.isArray(parsed)) {
      throw new Error('预留快照顶层不是数组');
    }
    return parsed;
  }

  function writeRecord(snapshot) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = target + '.tmp-' + process.pid + '-' + (++writeCounter);
    try {
      fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, target); // 同目录 rename：原子替换，读者不会看到半个文件
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch (unlinkErr) { /* noop */ }
      throw err; // 写失败必须让调用方看到（门禁占位回滚依赖它）
    }
    return snapshot;
  }

  /**
   * 串行写入当前快照（覆盖写：调度器始终落盘完整集合）。
   * @param {object[]} list 全部预留记录
   * @returns {Promise<object[]>}
   */
  function write(list) {
    const snapshot = Array.isArray(list) ? list : [];
    writeChain = writeChain.then(() => writeRecord(snapshot), () => writeRecord(snapshot));
    return writeChain;
  }

  return { read, write, file: target, dir };
}
