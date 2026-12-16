/**
 * 「上次分配」记忆的纯逻辑（t_00b71691：看板前端默认选中上次分配的人）。
 *
 * 本模块是「服务端单测」与「看板页面」共用的同一套口径的唯一实现。
 * 页面注入方式与 bot-roster.mjs 相同：ui.mjs 用 toString() 把下列函数
 * 逐个注入内联脚本，注入顺序 = 声明顺序（后者可引用前者），因此纪律是：
 *  1. 函数体自包含：不引用模块外的任何变量；只使用单引号字符串；
 *  2. 函数体内不得出现反斜杠、反引号与美元大写字母组合的插值符 —— 它们
 *     会被外层模板字面量吃掉或提前截断（换行需要时一律 String.fromCharCode(10)）；
 *  3. 名字匹配与宿主 findBot 同口径：trim + 忽略大小写；
 *  4. 失配绝不塞假值：名册里没有的名字一律归一为 null / 过滤掉，
 *     由调用方保持「未选」状态；本模块任何函数都不抛错。
 *
 * 记录形态（localStorage 与页面通用）：
 *   { owner: string[], pm: string[], tl: string[], rd: string[], qa: string[], uat: string[] }
 * 名字均为宿主真实名（按名册归一后）。
 * 2026-12-16（t_39732d30）：3 角色扩 6 角色（owner → pm → tl → rd → qa → uat）。
 * 旧 3 键记录读取时缺失键按空数组容错（走回退链路），绝不抛错、绝不伪造。
 *
 * 决议口径（2026-12-14 第二轮补齐，antigravity 复核派发；2026-12-16 扩 6 角色）：
 *  - 按角色分别决议：saved 中某角色存在非空原始输入（数组中至少 1 个
 *    非空字符串，纯空白不算）→ 该角色严格只按 saved 归一（全部失效则
 *    为空，绝不回退任务列表、绝不塞假值）；该角色在 saved 中缺失/为空/
 *    全空白 → 该角色回退任务提取的对应角色结果。saved 为空对象 {} 时
 *    全部角色回退（收口 Chief 验收的空对象注记）。
 *  - 任务提取按 6 角色各自独立取最近一条含有效成员的任务
 *    （不在第一条只有 owner 的新任务提前截断）；owner 优先取 roles.owner
 *    多选列表（归一去重），为空再回退 [assignee]；全部角色都命中即提前结束。
 *
 * @module last-assignee
 */

/**
 * 把单个名字按名册归一为宿主真实名。
 * 与宿主 findBot 同口径（trim + 忽略大小写）；名册接受字符串数组或
 * {name}/{id} 对象数组。命中返回名册里的真实写法；未命中返回 null
 * （已删除/失效的 Bot 走这里——绝不猜测、绝不塞假值）。
 *
 * @param {unknown} name 待归一的名字
 * @param {unknown} roster 当前有效名册（/api/meta 的 bots）
 * @returns {string|null} 宿主真实名；未命中为 null
 */
export function normalizeLastAssigneeName(name, roster) {
  const wanted = String(name == null ? '' : name).trim().toLowerCase();
  if (!wanted) return null;
  const list = Array.isArray(roster) ? roster : [];
  for (const item of list) {
    let candidate = '';
    if (typeof item === 'string') {
      candidate = item;
    } else if (item && typeof item === 'object') {
      candidate = typeof item.name === 'string' ? item.name : (typeof item.id === 'string' ? item.id : '');
    }
    const canonical = candidate.trim();
    if (canonical && canonical.toLowerCase() === wanted) return canonical;
  }
  return null;
}

/**
 * 名字数组 → 按名册归一 + 按真实身份去重；非数组按空数组处理。
 * 无效名字（已删除 Bot）被过滤——返回的数组里只会有当前名册里的真实名。
 *
 * @param {unknown} list 名字数组
 * @param {unknown} roster 当前有效名册
 * @returns {string[]} 归一去重后的真实名（保持首次出现顺序）
 */
export function normalizeAssigneeRoleList(list, roster) {
  const out = [];
  const items = Array.isArray(list) ? list : [];
  for (const raw of items) {
    const canonical = normalizeLastAssigneeName(raw, roster);
    if (canonical && out.indexOf(canonical) === -1) out.push(canonical);
  }
  return out;
}

/**
 * 从任务列表按角色独立提取「最近一条有有效成员」的分配（无 localStorage
 * 记忆时的兜底）。
 *
 * 排序口径：updatedAt 优先、createdAt 兜底，倒序（新的在前）；时间戳
 * 不可解析的排最后。逐条扫描时 owner/rd/qa 三角色各自独立：某角色一旦
 * 从更近的任务拿到有效成员就停止为该角色继续扫描——因此最新任务只有
 * owner（顶部刚建的单）不会截断 rd/qa 的提取，它们会继续回退到更早的
 * 任务。owner 优先取 roles.owner 多选列表（归一去重），为空再回退
 * [assignee]；名字全部按名册归一，失效的过滤。全部落空返回全空记录
 * （owner 为 null、owners 为空）——绝不返回猜测值。
 *
 * @param {unknown} tasks 前端已加载的任务列表（/api/tasks 的 tasks）
 * @param {unknown} roster 当前有效名册
 * @returns {{owner: string|null, owners: string[], rd: string[], qa: string[]}}
 */
export function extractLastAssigneeFromTasks(tasks, roster) {
  const empty = { owner: null, owners: [], pm: [], tl: [], rd: [], qa: [], uat: [] };
  const list = (Array.isArray(tasks) ? tasks : []).filter(function(t) {
    return t && typeof t === 'object';
  });
  if (list.length === 0) return empty;
  const timeOf = function(t) {
    const raw = String(t.updatedAt || t.createdAt || '');
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? 0 : ms;
  };
  const sorted = list.slice().sort(function(a, b) { return timeOf(b) - timeOf(a); });
  // 6 角色循环（t_39732d30，注入自包含：角色数组内联）：owner 空时额外回退
  // [assignee]；其余 5 角色独立取最近有效分配。旧 3 键任务没有 pm/tl/uat →
  // 这些角色保持空（绝不伪造），扫描继续向更早任务回退。
  const roleKeys = ['owner', 'pm', 'tl', 'rd', 'qa', 'uat'];
  const found = { owner: [], pm: [], tl: [], rd: [], qa: [], uat: [] };
  for (const t of sorted) {
    const roles = t.roles && typeof t.roles === 'object' ? t.roles : {};
    for (const key of roleKeys) {
      if (found[key].length > 0) continue;
      let names = normalizeAssigneeRoleList(roles[key], roster);
      if (key === 'owner' && names.length === 0) names = normalizeAssigneeRoleList([t.assignee], roster);
      found[key] = names;
    }
    let allFound = true;
    for (const key of roleKeys) {
      if (found[key].length === 0) { allFound = false; break; }
    }
    if (allFound) break;
  }
  return {
    owner: found.owner.length > 0 ? found.owner[0] : null,
    owners: found.owner,
    pm: found.pm,
    tl: found.tl,
    rd: found.rd,
    qa: found.qa,
    uat: found.uat,
  };
}

/**
 * 合并「上次分配」记忆：某角色本次提交非空（归一后）才覆盖，空值保留旧记忆。
 *
 * saved/incoming 均为 6 角色数组形态（t_39732d30；incoming 可缺角色键——
 * 旧 3 键记录/仅提交 owner 的表单都走缺失键容错）。
 * 归一规则：incoming 里的失效名字先被过滤——若过滤后为空，视为「本次该
 * 角色留空」，保留 saved 的旧值（绝不因一次留空/失效名字清掉记忆）。
 *
 * @param {unknown} saved 已保存的记忆（可能为 null）
 * @param {unknown} incoming 本次提交的角色选择
 * @param {unknown} roster 当前有效名册
 * @returns {{owner: string[], pm: string[], tl: string[], rd: string[], qa: string[], uat: string[]}} 合并后的完整记录
 */
export function mergeLastAssigneeRecord(saved, incoming, roster) {
  const readRole = function(rec, key) {
    const value = rec && typeof rec === 'object' ? rec[key] : [];
    return normalizeAssigneeRoleList(value, roster);
  };
  // 6 角色循环（注入自包含：角色数组内联，缺失键按空数组容错）。
  const roleKeys = ['owner', 'pm', 'tl', 'rd', 'qa', 'uat'];
  const base = {};
  const next = {};
  for (const key of roleKeys) {
    base[key] = readRole(saved, key);
    next[key] = readRole(incoming, key);
  }
  const merged = {};
  for (const key of roleKeys) {
    merged[key] = next[key].length > 0 ? next[key] : base[key];
  }
  return merged;
}

/**
 * 默认选中决议（顶部新建表单 #botSelect 与详情弹窗预填共用），按角色分别决议：
 *  1. saved 中某角色存在非空原始输入（数组中至少 1 个非空字符串；纯空白
 *     字符串不算）→ 该角色严格只按 saved 归一：全部失效则为空——保持
 *     未选，绝不回退任务列表（避免「悄悄换个默认人」）；
 *  2. saved 不存在、为空对象 {}、或某角色在 saved 中为空/缺失/全空白
 *     （例如顶部表单只提交过 owner，尚未存过 rd/qa）→ 该角色回退取
 *     extractLastAssigneeFromTasks 的对应角色结果。
 *
 * @param {unknown} saved localStorage 读出的记录（无记录为 null）
 * @param {unknown} tasks 前端已加载的任务列表
 * @param {unknown} roster 当前有效名册
 * @returns {{owner: string|null, owners: string[], pm: string[], tl: string[], rd: string[], qa: string[], uat: string[]}}
 */
export function resolveDefaultAssignee(saved, tasks, roster) {
  const rec = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : null;
  const hasRawRoleInput = function(role) {
    const value = rec ? rec[role] : undefined;
    if (!Array.isArray(value)) return false;
    return value.some(function(item) {
      return String(item == null ? '' : item).trim() !== '';
    });
  };
  const fromTasks = extractLastAssigneeFromTasks(tasks, roster);
  const pickRole = function(role, fallback) {
    if (hasRawRoleInput(role)) return normalizeAssigneeRoleList(rec[role], roster);
    return fallback;
  };
  // owner 回退键是 owners 列表；其余 5 角色用各自键（t_39732d30 扩 6）。
  const owners = pickRole('owner', fromTasks.owners);
  return {
    owner: owners.length > 0 ? owners[0] : null,
    owners: owners,
    pm: pickRole('pm', fromTasks.pm),
    tl: pickRole('tl', fromTasks.tl),
    rd: pickRole('rd', fromTasks.rd),
    qa: pickRole('qa', fromTasks.qa),
    uat: pickRole('uat', fromTasks.uat),
  };
}

/**
 * 详情弹窗（openDetail）初始角色决议：任务自身已配置的角色与「上次分配」
 * 默认预选的合并。
 *
 * 规则：
 *  - 任务自身 roles 先提取（6 角色，t_39732d30）：owner 取 roles.owner
 *    （空则回退 [assignee]），pm/tl/rd/qa/uat 各取自身键；缺失键按空数组
 *    容错（旧 3 键任务不抛错）；
 *  - 已建群（Boolean(task.group)）或已完成（status === 'done'）：严格返回
 *    任务自身已保存的 roles，prefilledRoles 为空（零预填）——建过群的任务
 *    人员配置是既成事实，绝不悄悄改动；
 *  - 未建群且非 done：任务自身已有非空值的角色严格保留原值、绝不覆盖；
 *    仅对任务自身为空的角色，用 defaultRoles（resolveDefaultAssignee 的
 *    输出）中对应角色键（owner 用 owners 列表）按名册归一预填，被预填的
 *    角色键记入 prefilledRoles（供页面显示显式提示，保存/建群后隐藏）。
 *
 * @param {unknown} task 单条任务
 * @param {unknown} defaultRoles resolveDefaultAssignee 的决议结果
 * @param {unknown} roster 当前有效名册
 * @returns {{roles: {owner: string[], pm: string[], tl: string[], rd: string[], qa: string[], uat: string[]}, prefilledRoles: string[]}}
 */
export function resolveDetailInitialRoles(task, defaultRoles, roster) {
  const t = task && typeof task === 'object' ? task : {};
  const roles = t.roles && typeof t.roles === 'object' ? t.roles : {};
  const hasAssignee = String(t.assignee == null ? '' : t.assignee).trim() !== '';
  // 6 角色循环（注入自包含：角色数组内联，缺失键按空数组容错）。
  const roleKeys = ['owner', 'pm', 'tl', 'rd', 'qa', 'uat'];
  const result = {};
  for (const key of roleKeys) {
    const list = Array.isArray(roles[key]) ? roles[key] : [];
    if (key === 'owner' && list.length === 0 && hasAssignee) {
      result[key] = [t.assignee];
    } else {
      result[key] = list;
    }
  }
  const locked = Boolean(t.group) || t.status === 'done';
  if (locked) {
    return {
      roles: result,
      prefilledRoles: [],
    };
  }
  const defaults = defaultRoles && typeof defaultRoles === 'object' ? defaultRoles : {};
  const prefilledRoles = [];
  for (const key of roleKeys) {
    if (result[key].length > 0) continue;
    // owner 的回退键是 owners 列表；其余角色用自身键。
    const fallback = key === 'owner' ? defaults.owners : defaults[key];
    const prefilled = normalizeAssigneeRoleList(fallback, roster);
    result[key] = prefilled;
    if (prefilled.length > 0) prefilledRoles.push(key);
  }
  return { roles: result, prefilledRoles: prefilledRoles };
}
