/**
 * 群名 / 群公告长度收口（W78，2026-12-19）。
 *
 * 宿主事实（ds-bot/src/host/constants.js + roster.js，只读核实）：
 * - ROOM_NAME_MAX = 60：roomNameText 折叠空白后 slice 到 60——超长群名被静默截断、
 *   从不报错；折叠后为空则 'A room name is required' → 包成 mini-board/invalid。
 * - ROOM_NOTICE_MAX = 2000：cleanNotice trim 后超长直接抛错 → 包成
 *   mini-board/invalid "Invalid Mini Board room name or notice"。
 *
 * mini-board 的 buildAssignedNotice / buildTaskNotice 把完整 description 拼进公告，
 * 长描述任务（实测 2.3k~3.2k 字符）必超 2000，建群必失败。本模块在一切发往宿主的
 * room spec 出口收口：
 * - 群名：与宿主同口径（折叠空白 → 截断 60）；折叠后为空显式抛错（宿主同样拒绝
 *   空名，本模块只是更早、更清晰地暴露）。
 * - 公告：超 2000 截断并附截断说明，最终长度必 ≤ 2000（保证通过宿主 cleanNotice）；
 *   短公告原样返回，绝不破坏既有四行格式。
 *
 * 首条消息（buildGroupGoal / firstText / buildFirstMessage）不经过本模块、保持完整；
 * 任务 description 本身不改。
 */

/** 群名长度上限（与宿主 constants.js ROOM_NAME_MAX 同源）。 */
export const ROOM_NAME_MAX = 60;

/** 群公告长度上限（与宿主 constants.js ROOM_NOTICE_MAX 同源）。 */
export const ROOM_NOTICE_MAX = 2000;

/**
 * 超长公告尾部追加的截断说明：显式声明发生截断，绝不静默。
 * 保持极短，不挤占正文预算；总长（正文+说明）必 ≤ ROOM_NOTICE_MAX。
 */
export const NOTICE_TRUNCATION_MARKER = '\n…（内容过长，已截断）';

/**
 * 群名收口：折叠空白（\s+ → 单空格，宿主 roomNameText 同口径）后 trim；
 * 超 60 截断（与宿主一致，不报错）；折叠后为空显式抛错。
 * 幂等：一次收口的结果再经宿主 roomNameText 不变化。
 *
 * @param {unknown} name 原始群名
 * @returns {string} 折叠、trim、≤60 的群名（必非空）
 * @throws {Error} 折叠空白后为空（宿主同样拒绝空群名）
 */
export function clampGroupName(name) {
  const collapsed = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  if (collapsed === '') {
    throw new Error('群名不能为空：折叠空白后为空（宿主同样拒绝空群名）');
  }
  return collapsed.length > ROOM_NAME_MAX ? collapsed.slice(0, ROOM_NAME_MAX) : collapsed;
}

/**
 * 群公告收口：长度 ≤ 2000 原样返回（短公告一字不改，四行格式保持）；
 * 超 2000 截断并附截断说明，最终长度必 ≤ 2000（保证通过宿主 cleanNotice）。
 * 切点避开代理对中间（emoji 等占 2 个 code unit），不产生落单代理项。幂等。
 *
 * @param {unknown} notice 原始公告
 * @returns {string} ≤ 2000 的公告
 */
export function clampNotice(notice) {
  const text = String(notice == null ? '' : notice);
  if (text.length <= ROOM_NOTICE_MAX) return text;
  let cut = ROOM_NOTICE_MAX - NOTICE_TRUNCATION_MARKER.length;
  if (cut < 0) cut = 0; // 理论护栏：说明自身超长时只保正文
  const code = text.charCodeAt(cut);
  // 切点恰落在代理对任一半区时退一位，避免把代理对劈成落单代理项：
  // 低半区（0xdc00-0xdfff）的 cut-1 是高半区；高半区（0xd800-0xdbff）的低半区在 cut+1 被截。
  if (Number.isFinite(code) && (code >= 0xd800 && code <= 0xdbff || code >= 0xdc00 && code <= 0xdfff)) cut -= 1;
  return text.slice(0, cut) + NOTICE_TRUNCATION_MARKER;
}

/**
 * room spec 收口：对 spec.name / spec.notice 分别套用 clampGroupName / clampNotice。
 * 返回新对象，不改输入；非对象输入原样透传（宿主自有契约会拒绝）；
 * name / notice 非字符串时不动（宿主 miniBoardRoomSpec 类型校验会显式报错）。
 * 幂等：收口后的 spec 再收口不变化。
 *
 * @param {object|null|undefined} spec room spec（{name, notice, ...}）
 * @returns {object|null|undefined} 收口后的新 spec（或原样透传的非对象）
 */
export function clampRoomSpec(spec) {
  if (!spec || typeof spec !== 'object') return spec;
  const out = { ...spec };
  if (typeof out.name === 'string') out.name = clampGroupName(out.name);
  if (typeof out.notice === 'string') out.notice = clampNotice(out.notice);
  return out;
}
