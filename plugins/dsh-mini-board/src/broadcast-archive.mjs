/**
 * 收件箱广播归档（t_c6b4bec6）纯函数。
 *
 * 背景：授权的本机 Bot（如 report）需要在无浏览器登录态下按广播 ID 可逆归档收件箱
 * 广播。归档动作最终由宿主闭包服务完成（复用既有 remote / readOnly 守卫与 bot
 * 名册），本模块只做参数校验、调用方白名单的二次防线、批量归一与幂等结果归一，
 * 便于单测；宿主侧鉴权身份/来源判定不在这里实现，也不信任 loopback 或请求头。
 *
 * 纪律：
 * - 不读取/写入宿主 state.json；审计记录结构在此构造，落盘由宿主服务负责。
 * - 白名单为工具层冗余防线，最终授权以宿主闭包内的会话身份与来源判定为准。
 * - 幂等：同一广播重复归档不得报错，已归档记为 already=true。
 * @module broadcast-archive
 */

// 广播 ID 为宿主 openBroadcastStore 生成的 randomUUID（RFC 4122 分段：8-4-4-4-12）。
// 分段固定连字符位置且每段限 hex，避免「36 个连字符」之类仅靠长度的伪 UUID 通过。
const BROADCAST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 允许调用归档工具的本机 Bot 名（工具层冗余防线，忽略大小写匹配）。
 * 最终授权仍以宿主闭包判定为准；此处只做二次拦截。
 */
export const AUTHORIZED_ARCHIVE_BOTS = ['report'];

/**
 * 校验单个广播 ID。
 * @param {unknown} value 待校验 ID
 * @returns {string} 去空白后的合法 ID
 * @throws {Error} 缺失或格式非法时抛错（code: mini-board/invalid）
 */
export function validateBroadcastId(value) {
  const id = String(value ?? '').trim();
  if (!BROADCAST_ID_RE.test(id)) {
    throw Object.assign(new Error('广播 ID 缺失或格式非法'), { code: 'mini-board/invalid' });
  }
  return id;
}

/**
 * 归一归档目标：接受单个 id 或 ids 数组；去重保序；逐个校验。
 * @param {unknown} input { id?: string, ids?: string[] } 或裸 id
 * @returns {string[]} 合法去重后的广播 ID 列表
 * @throws {Error} 任一 ID 非法时抛错（code: mini-board/invalid）
 */
export function normalizeArchiveIds(input) {
  const ids = [];
  if (typeof input === 'string' && input.trim()) {
    ids.push(input);
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    if (Array.isArray(input.ids)) {
      ids.push(...input.ids);
    } else if (typeof input.id === 'string') {
      ids.push(input.id);
    }
  } else if (Array.isArray(input)) {
    ids.push(...input);
  }
  const seen = new Set();
  const out = [];
  for (const raw of ids) {
    const id = validateBroadcastId(raw);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  if (out.length === 0) {
    throw Object.assign(new Error('缺少要归档的广播 ID'), { code: 'mini-board/invalid' });
  }
  return out;
}

/**
 * 工具层二次防线：调用方 Bot 是否在归档白名单内（忽略大小写）。
 * @param {unknown} botName 调用方 Bot 名
 * @returns {boolean}
 */
export function isAuthorizedArchiveCaller(botName) {
  const wanted = String(botName ?? '').trim().toLowerCase();
  if (!wanted) return false;
  return AUTHORIZED_ARCHIVE_BOTS.some((name) => name.toLowerCase() === wanted);
}

/**
 * 归一宿主归档结果为幂等成功语义：已归档（already）与本轮归档（archived）都算成功。
 * @param {{archived?: boolean, already?: boolean}|undefined} result 宿主返回
 * @returns {{archived: boolean, already: boolean}}
 */
export function normalizeArchiveResult(result) {
  const r = result && typeof result === 'object' ? result : {};
  const archived = r.archived === true;
  const already = r.already === true;
  return { archived, already, success: archived || already };
}

/**
 * 构造一条审计记录（身份 / 时间 / 归档 ID 列表 / 结果），落盘由宿主服务负责。
 * @param {{botId?: string, botName?: string, sessionId?: string, ids: string[], result?: object}} entry
 * @returns {{botId: string, botName: string, sessionId: string, ids: string[], archivedAt: string, archived: boolean, already: boolean}}
 */
export function buildAuditEntry({ botId = '', botName = '', sessionId = '', ids, result } = {}) {
  const normalized = normalizeArchiveResult(result);
  return {
    botId: String(botId ?? ''),
    botName: String(botName ?? ''),
    sessionId: String(sessionId ?? ''),
    ids: [...ids],
    archivedAt: new Date().toISOString(),
    archived: normalized.archived,
    already: normalized.already,
  };
}
