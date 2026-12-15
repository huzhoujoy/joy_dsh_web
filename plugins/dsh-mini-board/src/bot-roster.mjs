/**
 * Bot 名册解析与名字归一（2026-12-14，第 2 轮修复的**唯一实现**）。
 *
 * 背景（BUG：待办任务分配选择 chief 报「找不到 Bot：chief」）：
 * 宿主实际注册名是 'Chief'（首字母大写），看板此前既拿不到真实名册，
 * 又用严格大小写比较匹配名字，与宿主 findBot（trim + 忽略大小写）口径不一致。
 *
 * 本模块是「服务端」与「页面」共用的同一套口径，三条纪律：
 *  1. 名字匹配与宿主 findBot 同口径：trim + 忽略大小写；
 *  2. 唯一命中 → 归一为宿主真实名（调用方据此落盘真实名）；
 *     命中 0 个 → 显式抛错「找不到 Bot：X」（真正不存在的 Bot 不静默吞掉）；
 *     命中多个 → 显式抛错「有同名 Bot：X」（歧义交给人判断，不随便挑一个）；
 *  3. 先归一、再按真实身份去重：存量小写 'chief' 与真实名 'Chief' 是同一个人，
 *     若按原字去重，归一后成员名单会出现重复名字（同一个 Bot 被建两次）。
 *
 * 纪律：resolveBotByName 会被 toString() 注入看板页面，其函数体必须自包含
 * （只用单引号字符串、不引用外部变量、换行用 String.fromCharCode(10)）。
 * @module bot-roster
 */

/**
 * 从任意形态的 Bot 列表里提取「有效非空名」。
 *
 * 兼容三种输入：字符串数组、{name}/{id} 对象数组、混合数组。
 * 过滤空名 / 非对象 / 无 name 的无效条目（如 {}）——它们不能把名册拖成空数组
 * （空名册会被读成「团队里一个 Bot 都没有」，比报错更坏）。
 *
 * 去重按**原样名**（不做大小写折叠）：'Chief' 与 'chief' 必须都保留，
 * 否则同名歧义会被悄悄吞掉（宿主侧同名 Bot 是要人判断的真实歧义）。
 *
 * @param {unknown} list Bot 列表
 * @returns {string[]} 有效且不重复的名字（保持首次出现顺序）
 */
export function extractBotNames(list) {
  const out = [];
  const seen = new Set();
  const items = Array.isArray(list) ? list : [];
  for (const item of items) {
    let name = '';
    if (typeof item === 'string') {
      name = item;
    } else if (item && typeof item === 'object') {
      name = typeof item.name === 'string' ? item.name : (typeof item.id === 'string' ? item.id : '');
    }
    name = name.trim();
    if (!name) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * 按名字解析宿主 Bot（看板建群 / 选人 / 服务端校验共用）。
 *
 * 口径必须与宿主一致：ds-bot/src/host/store.js 的 findBot 用 normalize()
 * （trim + 忽略大小写）匹配名字，故此处同样忽略大小写——否则存量任务里的小写
 * 'chief' 匹配不到真实注册的 'Chief'，建群直接报「找不到 Bot：chief」。
 *
 * 纪律：
 * - 唯一命中 → 返回宿主真实名（归一，调用方据此落盘真实名）；
 * - 命中 0 个 → 显式抛错「找不到 Bot：X」（真正不存在的 Bot 不静默吞掉）；
 * - 命中多个 → 显式抛错「有同名 Bot：X」（同名歧义交给人判断，不随便挑一个）。
 *
 * 注意：本函数会被 toString() 注入看板页面，故只用单引号字符串、
 * 不引用外部变量（换行一律用 String.fromCharCode(10)）。
 *
 * @param {Array<{id?: string, name?: string, private?: boolean}>} bots 宿主 Bot 名册
 * @param {string} name 待解析的 Bot 名
 * @returns {{bot: object, canonicalName: string}} 命中的 Bot 与其宿主真实名
 * @throws {Error} 找不到 / 同名歧义时抛出，错误信息显式可读
 */
export function resolveBotByName(bots, name) {
  const list = Array.isArray(bots) ? bots : [];
  const wanted = String(name == null ? '' : name).trim().toLowerCase();
  const matches = list.filter(function(bot) {
    return bot && typeof bot.name === 'string' && bot.name.trim().toLowerCase() === wanted;
  });
  if (matches.length === 0) throw new Error('找不到 Bot：' + String(name == null ? '' : name).trim());
  if (matches.length > 1) throw new Error('有同名 Bot：' + String(name == null ? '' : name).trim());
  const bot = matches[0];
  return { bot: bot, canonicalName: bot.name.trim() };
}

/**
 * 名册里的真实名列表（按原样名去重），仅用于错误提示。
 * @param {unknown} bots 名册条目数组
 * @returns {string[]}
 */
function rosterNames(bots) {
  const out = [];
  const seen = new Set();
  for (const bot of Array.isArray(bots) ? bots : []) {
    const name = bot && typeof bot === 'object' && typeof bot.name === 'string' ? bot.name.trim() : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * 把一批名字归一为宿主真实名，并按真实身份去重。
 *
 * 顺序固定为「先解析归一 → 再去重」：反过来的话，存量小写 'chief' 与真实名
 * 'Chief' 会先被当成两个人，归一后才暴露成同名重复成员。
 *
 * 命中 0 个（未知 Bot）或多个（大小写冲突）时显式抛错，绝不静默改名或丢弃。
 *
 * @param {Array<{id?: string, name?: string, private?: boolean}>} bots 宿主 Bot 名册
 * @param {unknown} names 待归一的名字数组
 * @returns {string[]} 归一后的真实名（不重复，保持首次出现顺序）
 * @throws {Error} 名字在名册里命中 0 个或多个时抛出
 */
export function canonicalizeBotNames(bots, names) {
  const list = Array.isArray(names) ? names : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) continue;
    let hit;
    try {
      hit = resolveBotByName(bots, text);
    } catch (err) {
      const hint = rosterNames(bots).join('、');
      throw new Error(err.message + '（当前名册：' + (hint === '' ? '（空）' : hint) + '）');
    }
    const canonical = hit.canonicalName;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return out;
}
