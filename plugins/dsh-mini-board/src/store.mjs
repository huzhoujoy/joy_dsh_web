import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeUrl } from './ui.mjs';

// 状态机：plan（需求缓存区，不参与疯狂调度，手动移入 todo）→ todo → doing → done。
export const VALID_STATUSES = ['todo', 'plan', 'doing', 'done'];

// 任务项目类别预设（t_440e5858）：疯狂调度按类别打散，并发上限内尽量不撞同一项目；
// 除预设外允许自定义命名（normalizeCategory 不强制命中本清单）。
export const TASK_CATEGORIES = ['dsh', 'homeworkv2', 'homeworkv2Us', 'homeworkv2web', 'dsh-plug'];
const CATEGORY_MAX = 32;

/** 类别归一：trim、限长；空串表示未分类。自定义命名允许，不强制命中预设清单。 */
function normalizeCategory(value) {
  return String(value ?? '').trim().slice(0, CATEGORY_MAX);
}

// ---- 6 角色标准交付流水线（2026-12-16，任务 t_39732d30；codex 契约变更单）----
// 单一真源常量：角色固定顺序 / 展示标签 / 默认 Bot 映射 / 显式跳过记号。
// 旧 3 角色（Owner/RD/QA）扩展为 6；存量仅 3 键的历史数据读取时兼容归一
//（缺失键补 []，绝不回填默认 Bot——默认填充只发生在「新建 + 键双缺席」，
// 见 applyDefaultRoles）。
export const ROLE_KEYS = ['owner', 'pm', 'tl', 'rd', 'qa', 'uat'];
export const ROLE_LABELS = { owner: 'Owner', pm: 'PM', tl: 'TL', rd: 'RD', qa: 'QA', uat: 'UAT' };
export const DEFAULT_ROLE_BOTS = { owner: 'antigravity', pm: 'codex', tl: 'minimax-pro', rd: 'minimax', qa: 'chief', uat: 'kimi' };
// 显式跳过记号：「-」/「--」与空值同样归一为 []（L1/L2 轻量任务跳过环节）。
export const ROLE_SKIP_TOKENS = new Set(['-', '--']);

// 2026-12-14（用户批准方案 1）：done 任务自动清理窗口（7 天）与解散群判定宽限期（5 分钟）。
export const DONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const GROUP_GRACE_MS = 5 * 60 * 1000;
// 2026-12-14（任务 t_ecebf9be）：done 关联群自动解散窗口——严格大于 3 天才解散（2026-12-17 用户要求由 5 天调整为 3 天）。
export const GROUP_DISSOLVE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

function normalizeBotList(input) {
  if (!Array.isArray(input)) {
    const single = typeof input === 'string' ? input.trim() : '';
    if (single && !ROLE_SKIP_TOKENS.has(single)) {
      return [single];
    }
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of input) {
    const val = String(item || '').trim();
    if (val && !ROLE_SKIP_TOKENS.has(val) && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

/**
 * 角色归一（2026-12-16，t_39732d30：3 键扩 6 键）。
 *
 * 恒输出完整 6 键、纯字符串数组对象，键序严格按 ROLE_KEYS（保证 JSON 落盘
 * 稳定）；支持单字符串/数组/null/undefined；剔除空白与 ROLE_SKIP_TOKENS
 *（「-」/「--」）；去重保序。缺失键一律归一为 []——本函数绝不填默认 Bot
 *（默认填充是「新建入口」的职责，见 applyDefaultRoles）。
 *
 * @param {object} [roles] 归一前的角色对象（旧 3 键数据同样适用）
 * @returns {{owner: string[], pm: string[], tl: string[], rd: string[], qa: string[], uat: string[]}}
 */
export function normalizeRoles(roles = {}) {
  const source = roles && typeof roles === 'object' && !Array.isArray(roles) ? roles : {};
  const out = {};
  for (const key of ROLE_KEYS) {
    out[key] = normalizeBotList(source[key]);
  }
  return out;
}

/**
 * 「新建任务」默认 Bot 填充（2026-12-16，t_39732d30 契约；仅供两个新建入口调用）。
 *
 * 判据（键存在即显式意图，与值无关）：
 *  - 角色键在 rawRoles 中显式提供（哪怕值是 [] / null / 空串 / 「-」/「--」）
 *    → 视为显式意图（含 L1/L2 显式跳过）：只归一为 []，绝不被默认 Bot 覆盖；
 *  - 仅当角色键双缺席（扁平与嵌套两种形态均未提供）时，才填 DEFAULT_ROLE_BOTS[key]；
 *  - 名册门禁：roster 为非空数组时，默认 Bot 必须在名册内才填充（按宿主 findBot
 *    口径 trim + 忽略大小写匹配，填名册里的真实写法），不在名册则该角色留 []
 *    （绝不塞名册外假名）；roster 未提供/为空时直接填 DEFAULT_ROLE_BOTS[key]。
 *
 * 更新路径（PATCH）与疯狂调度器回退链绝不经过本函数——DEFAULT_ROLE_BOTS
 * 只在新建时生效（存量旧任务绝不因调度被自动补位拉进默认 Bot 建群）。
 *
 * @param {object} rawRoles 归一化前的角色意图（键存在性即显式意图）
 * @param {unknown} roster 宿主可用名册（字符串数组或 {name}/{id} 对象数组；null/空 = 无门禁）
 * @returns {{owner: string[], pm: string[], tl: string[], rd: string[], qa: string[], uat: string[]}} 完整 6 键
 */
export function applyDefaultRoles(rawRoles, roster) {
  const source = rawRoles && typeof rawRoles === 'object' && !Array.isArray(rawRoles) ? rawRoles : {};
  const rosterList = Array.isArray(roster) ? roster : [];
  const canonical = new Map();
  for (const item of rosterList) {
    let raw = '';
    if (typeof item === 'string') raw = item;
    else if (item && typeof item === 'object') {
      raw = typeof item.name === 'string' ? item.name : (typeof item.id === 'string' ? item.id : '');
    }
    const name = String(raw).trim();
    if (name && !canonical.has(name.toLowerCase())) canonical.set(name.toLowerCase(), name);
  }
  const out = {};
  for (const key of ROLE_KEYS) {
    if (Object.hasOwn(source, key)) {
      out[key] = normalizeBotList(source[key]);
      continue;
    }
    const fallback = String(DEFAULT_ROLE_BOTS[key] || '');
    if (!fallback) {
      out[key] = [];
    } else if (canonical.size > 0) {
      const hit = canonical.get(fallback.toLowerCase());
      out[key] = hit ? [hit] : [];
    } else {
      out[key] = [fallback];
    }
  }
  return out;
}

export function collectUniqueMembers(task) {
  const roles = normalizeRoles(task.roles || {});
  const all = ROLE_KEYS.flatMap((key) => roles[key]);
  if (task.assignee) all.push(task.assignee);
  return normalizeBotList(all);
}

const GROUP_TEXT_FIELDS = ['id', 'name', 'goal', 'status', 'note', 'notice', 'noticeError', 'requestId', 'createdAt', 'sentAt'];

function normalizeGroupId(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('群 ID 必须是非空字符串或 null');
  }
  return value.trim();
}

function normalizeGroup(input) {
  if (input === null) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('群信息必须是 JSON 对象或 null');
  }
  const group = {};
  for (const key of GROUP_TEXT_FIELDS) {
    if (!Object.hasOwn(input, key)) continue;
    if (typeof input[key] !== 'string') throw new Error('群字段 ' + key + ' 必须是字符串');
    group[key] = key === 'id' ? normalizeGroupId(input[key]) : input[key];
  }
  // 阶段二 B-2（t_50332908）：占位群（ready_spec/dispatched_cli）允许缺 id——
  // 「彻底移除假降级」严禁生成替代假群 ID；占位状态本就被 hasRealGroup 排除
  // （按群状态判定，与 id 无关），缺 id 不会让占位群被当成真实群。
  // 真实群（created/created_unsent 等）仍然强制非空 id，校验不放松。
  const placeholderStatus = String(input.status ?? '');
  if (!group.id && placeholderStatus !== 'ready_spec' && placeholderStatus !== 'dispatched_cli') {
    throw new Error('群信息缺少群 ID');
  }
  if (Object.hasOwn(input, 'url')) group.url = safeUrl(input.url);
  if (Object.hasOwn(input, 'members')) group.members = normalizeBotList(input.members);
  if (Object.hasOwn(input, 'roles')) group.roles = normalizeRoles(input.roles ?? {});
  if (Object.hasOwn(input, 'goalSent')) {
    if (typeof input.goalSent !== 'boolean') throw new Error('首条消息确认状态必须是布尔值');
    group.goalSent = input.goalSent;
  }
  return group;
}

// 时间戳白名单归一：空串/null 表示"未设置"；非空必须是可解析的时间字符串。
function normalizeStamp(value, label) {
  if (value === null) return '';
  const text = String(value).trim();
  if (text === '') return '';
  if (Number.isNaN(Date.parse(text))) {
    throw new Error(label + ' 必须是空串或可解析的时间字符串');
  }
  return text;
}

// done 任务的清理基准时间：doneAt 优先；存量无 doneAt 时按 updatedAt，再退 createdAt；
// 全都不可解析时返回 null（调用方必须跳过该任务，绝不盲删）。
export function doneReferenceMs(task) {
  const doneAt = Date.parse(String(task?.doneAt ?? ''));
  if (Number.isFinite(doneAt)) return doneAt;
  const updated = Date.parse(String(task?.updatedAt ?? ''));
  if (Number.isFinite(updated)) return updated;
  const created = Date.parse(String(task?.createdAt ?? ''));
  if (Number.isFinite(created)) return created;
  return null;
}

// 真实群判定（2026-12-14，任务 t_ecebf9be；第 4 轮收口 2026-12-15 扩展）：
// groupId 非空串，且群状态既不是 ready_spec（宿主未暴露建群 API 时只落了建群
// 规格）也不是 dispatched_cli（CLI 派发回执——仅插件生成的占位 ID，宿主并未
// 真实建群）。两类占位状态都没有真实宿主群 ID：无 groupId 或占位群的任务不参与
// 任何群同步/解散/清理保护逻辑，绝不传给宿主移群/解散，宿主返回 missing 也绝不
// 写成归档确认；拿到真实宿主群 ID 后才进入群生命周期。
export function hasRealGroup(task) {
  const gid = typeof task?.groupId === 'string' ? task.groupId.trim() : '';
  if (gid === '') return false;
  const status = task?.group?.status;
  return status !== 'ready_spec' && status !== 'dispatched_cli';
}

export class TaskStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.tasks = [];
    // 连续探测缺失计数（仅内存态）：宿主重启后归零，属保守方向（多等一轮再判解散）。
    this._groupMisses = new Map();
    this._ensureLoaded();
  }

  _ensureLoaded() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(this.filePath)) {
      this._saveAtomic([]);
      this.tasks = [];
      return;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.tasks = Array.isArray(parsed)
        ? parsed.map((t) => ({
            ...t,
            roles: normalizeRoles(t.roles || {}),
            group: t.group || null,
            groupId: t.group?.id ?? t.groupId ?? null,
            doneAt: typeof t.doneAt === 'string' ? t.doneAt : '',
            groupSeenAt: typeof t.groupSeenAt === 'string' ? t.groupSeenAt : '',
            groupArchived: t.groupArchived === true,
            // 旧数据兼容：缺失/非对象一律归一为空，绝不臆造默认值。
            groupMovePending: t.groupMovePending && typeof t.groupMovePending === 'object' && !Array.isArray(t.groupMovePending) ? t.groupMovePending : null,
            groupDissolve: t.groupDissolve && typeof t.groupDissolve === 'object' && !Array.isArray(t.groupDissolve) ? t.groupDissolve : null,
            groupArchivedConfirmedAt: typeof t.groupArchivedConfirmedAt === 'string' ? t.groupArchivedConfirmedAt : '',
            category: normalizeCategory(t.category),
          }))
        : [];
    } catch {
      this.tasks = [];
    }
  }

  _saveAtomic(data) {
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  list({ status, assignee, category } = {}) {
    // assignee 过滤按忽略大小写匹配：存量任务里可能存着旧写法（如小写 'chief'），
    // 而宿主真实 Bot 名是 'Chief'，过滤下拉必须仍能筛出这些任务（只读兼容，不改数据）。
    const wanted = assignee ? String(assignee).trim().toLowerCase() : '';
    const wantedCategory = category ? normalizeCategory(category) : null;
    return this.tasks.filter((t) => {
      if (status && t.status !== status) return false;
      if (wantedCategory && (t.category || '') !== wantedCategory) return false;
      if (wanted) {
        const members = collectUniqueMembers(t);
        const hit = members.some((name) => String(name).trim().toLowerCase() === wanted);
        if (String(t.assignee || '').trim().toLowerCase() !== wanted && !hit) return false;
      }
      return true;
    });
  }

  get(id) {
    return this.tasks.find((t) => t.id === id) || null;
  }

  create({ title, description = '', assignee = '', roles = {}, status = 'todo', source = 'ui', category = '' }) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) {
      throw new Error('title is required');
    }
    const safeStatus = VALID_STATUSES.includes(status) ? status : 'todo';
    const cleanRoles = normalizeRoles(roles);
    const cleanAssignee = String(assignee || '').trim() || cleanRoles.owner[0] || cleanRoles.rd[0] || '';
    const now = new Date().toISOString();
    const task = {
      id: `t_${crypto.randomBytes(4).toString('hex')}`,
      title: cleanTitle,
      description: String(description || '').trim(),
      status: safeStatus,
      assignee: cleanAssignee,
      roles: cleanRoles,
      category: normalizeCategory(category),
      group: null,
      groupId: null,
      source: String(source || 'ui').trim(),
      result: '',
      dispatchStatus: 'idle',
      doneAt: '',
      groupSeenAt: '',
      groupArchived: false,
      groupMovePending: null,
      groupDissolve: null,
      groupArchivedConfirmedAt: '',
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.unshift(task);
    this._saveAtomic(this.tasks);
    return task;
  }

  update(id, patch = {}) {
    const index = this.tasks.findIndex((task) => task.id === id);
    if (index < 0) return null;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('任务更新内容必须是 JSON 对象');
    }
    const current = this.tasks[index];
    const task = { ...current };

    if (patch.title !== undefined) {
      const nextTitle = String(patch.title).trim();
      if (nextTitle) task.title = nextTitle;
    }
    if (patch.description !== undefined) {
      task.description = String(patch.description).trim();
    }
    if (patch.status !== undefined) {
      if (!VALID_STATUSES.includes(patch.status)) {
        throw new Error('无效的任务状态：' + String(patch.status));
      }
      task.status = patch.status;
    }
    if (patch.assignee !== undefined) {
      task.assignee = String(patch.assignee).trim();
    }
    if (patch.category !== undefined) {
      task.category = normalizeCategory(patch.category);
    }
    if (patch.roles !== undefined) {
      task.roles = normalizeRoles(patch.roles);
      if (!task.assignee) {
        task.assignee = task.roles.owner[0] || task.roles.rd[0] || '';
      }
    }
    if (patch.doneAt !== undefined) {
      task.doneAt = normalizeStamp(patch.doneAt, 'doneAt');
    }
    if (patch.groupSeenAt !== undefined) {
      task.groupSeenAt = normalizeStamp(patch.groupSeenAt, 'groupSeenAt');
    }
    const hasGroup = Object.hasOwn(patch, 'group');
    const hasGroupId = Object.hasOwn(patch, 'groupId');
    if (hasGroup) task.group = normalizeGroup(patch.group);
    if (hasGroupId) {
      task.groupId = normalizeGroupId(patch.groupId);
      if ((hasGroup || task.group) && task.groupId !== (task.group?.id ?? null)) {
        throw new Error('groupId 与群信息中的 id 不一致');
      }
      if (task.groupId && current.group?.id !== task.groupId
        && ['created', 'created_unsent'].includes(current.group?.status)) {
        throw new Error('任务已关联另一个真实群，请刷新后重试');
      }
      // 绑定换了群 → 之前的"已观测到群存在"失效，必须重新观测；
      // 一次性归档标记（groupArchived）同样重置，新群重新纳入解散监测。
      if ((current.groupId ?? null) !== (task.groupId ?? null)) {
        task.groupSeenAt = '';
        task.groupArchived = false;
        // 换绑 → 旧群的待移群/解散审计/权威归档确认全部失效（2026-12-14，t_ecebf9be）。
        task.groupMovePending = null;
        task.groupDissolve = null;
        task.groupArchivedConfirmedAt = '';
      }
    } else if (hasGroup) {
      task.groupId = task.group?.id ?? null;
      if ((current.groupId ?? null) !== (task.groupId ?? null)) {
        task.groupSeenAt = '';
        task.groupArchived = false;
        task.groupMovePending = null;
        task.groupDissolve = null;
        task.groupArchivedConfirmedAt = '';
      }
    }
    if (patch.result !== undefined) {
      task.result = String(patch.result).trim();
    }
    if (patch.dispatchStatus !== undefined) {
      task.dispatchStatus = String(patch.dispatchStatus).trim();
    }

    // doneAt 联动不变量（2026-12-14）：
    // 1) 进入 done（原非 done）且未显式给合法 doneAt → 自动盖戳；
    // 2) 维持 done（只改 result 等）→ 保留已有 doneAt，不覆盖；
    // 3) 从 done 改回 todo/doing → 必须清空 doneAt，避免被 7 天清理误删。
    if (patch.status !== undefined) {
      if (task.status === 'done') {
        if (current.status !== 'done' && task.doneAt === '') {
          task.doneAt = new Date().toISOString();
        }
      } else if (current.status === 'done') {
        task.doneAt = '';
        // 离开 done 周期（done → todo/doing）→ 旧群的待移群/解散审计/权威归档
        // 确认全部清除（2026-12-14，t_ecebf9be）；groupArchived/groupSeenAt 保留，
        // 维持既有 D2 语义（重新进入 done 时不清历史观测）。
        task.groupMovePending = null;
        task.groupDissolve = null;
        task.groupArchivedConfirmedAt = '';
      }
    }

    // 收口修复（2026-12-15，第 3 轮）：允许 patch.groupMovePending 随本次落盘原子
    // 写入——建群回写绑定场景（等待建群期间任务被并发置 done）需要「绑定 + 待移群
    // 标记」同一次 _saveAtomic，消除「绑定已落盘而标记丢失」的崩溃窗口。仅接受
    // null/普通对象；外部入口（updateTaskAndSyncGroup）一律拒绝该键，只供服务端
    // 内部路径使用。必须位于换绑清除块之后：换绑先清空旧标记，再按本次 patch 重写。
    if (patch.groupMovePending !== undefined) {
      const mp = patch.groupMovePending;
      if (mp !== null && (typeof mp !== 'object' || Array.isArray(mp))) {
        throw new Error('groupMovePending 必须是 null 或普通对象');
      }
      task.groupMovePending = mp === null ? null : { ...mp };
    }

    // 阻断 3 修复（2026-12-15，第 1 轮返修）：首次进入 done 且绑定真实群 →
    // 同一次原子落盘（下方 _saveAtomic）同时写入 status:'done' 与初始 groupMovePending。
    // 宿主移群发生在这次落盘之后；进程若在宿主调用返回前崩溃，下轮巡检阶段②
    // 即可按 pending 标记自动补移，消除「done 已落盘而补移标记丢失」的窗口。
    if (task.status === 'done' && current.status !== 'done'
      && hasRealGroup(task) && !task.groupMovePending) {
      task.groupMovePending = {
        groupId: task.groupId.trim(),
        code: 'move_pending',
        message: 'Awaiting group move to done section',
        at: new Date().toISOString(),
      };
    }

    task.updatedAt = new Date().toISOString();
    const next = this.tasks.slice();
    next[index] = task;
    this._saveAtomic(next);
    this.tasks = next;
    return task;
  }

  // ---- 群生命周期状态（2026-12-14，任务 t_ecebf9be）----
  // 写盘语义与 update() 一致：先构造新 task 对象 + slice 数组替换，写盘失败
  // 直接抛出（内存未变，无需回滚）。绝不 try/catch 吞错。

  _mutateTask(id, mutate) {
    const index = this.tasks.findIndex((task) => task.id === id);
    if (index < 0) return null;
    const task = { ...this.tasks[index] };
    mutate(task);
    task.updatedAt = new Date().toISOString();
    const next = this.tasks.slice();
    next[index] = task;
    this._saveAtomic(next);
    this.tasks = next;
    return task;
  }

  /** 标记移群待重试（info：{groupId, code, message, at}）。 */
  markGroupMovePending(id, info) {
    if (!info || typeof info !== 'object') throw new Error('groupMovePending 信息必须是对象');
    return this._mutateTask(id, (task) => {
      task.groupMovePending = {
        groupId: String(info.groupId ?? ''),
        code: String(info.code ?? ''),
        message: String(info.message ?? ''),
        at: String(info.at ?? new Date().toISOString()),
      };
    });
  }

  /** 清除移群待重试标记（移群成功或群已权威归档后调用）。 */
  clearGroupMovePending(id) {
    return this._mutateTask(id, (task) => {
      task.groupMovePending = null;
    });
  }

  /** 记录解散尝试审计（init：{groupId, groupName, doneAt, attemptAt}）。 */
  recordGroupDissolve(id, init, result = null) {
    if (!init || typeof init !== 'object') throw new Error('解散审计信息必须是对象');
    const stamp = (value) => {
      const text = String(value ?? '').trim();
      if (text === '') return '';
      if (Number.isNaN(Date.parse(text))) throw new Error('解散审计时间必须是可解析的时间字符串');
      return text;
    };
    const groupId = String(init.groupId ?? '').trim();
    if (!groupId) throw new Error('解散审计缺少 groupId');
    const doneAt = stamp(init.doneAt);
    const attemptAt = stamp(init.attemptAt) || new Date().toISOString();
    return this._mutateTask(id, (task) => {
      const prev = task.groupDissolve && typeof task.groupDissolve === 'object' ? task.groupDissolve : null;
      const entry = {
        taskId: id,
        groupId,
        groupName: String(init.groupName ?? prev?.groupName ?? ''),
        doneAt,
        attemptAt,
        result: result && typeof result === 'object' ? result : null,
        reason: String(result?.reason ?? prev?.reason ?? ''),
        deletedAt: String(result?.deletedAt ?? ''),
      };
      task.groupDissolve = entry;
    });
  }

  /**
   * 宿主权威确认群已归档/解散（2026-12-14，t_ecebf9be）。
   * 落盘前严格校验：任务仍是 done，且 expected.groupId / expected.doneAt 与
   * 当前任务精确匹配——防止用过期引用误写新群的状态。校验失败抛错，绝不静默。
   * 成功后保留 groupId、原 doneAt 与 result，写入 groupArchived=true +
   * groupArchivedConfirmedAt + 审计结果（info：{groupId, groupName, attemptAt, result}）。
   */
  confirmGroupArchived(id, expected, info) {
    if (!expected || typeof expected !== 'object') throw new Error('confirmGroupArchived 缺少 expected');
    if (!info || typeof info !== 'object') throw new Error('confirmGroupArchived 缺少审计信息');
    const index = this.tasks.findIndex((task) => task.id === id);
    if (index < 0) return null;
    const current = this.tasks[index];
    if (current.status !== 'done') {
      throw new Error('confirmGroupArchived：任务 ' + id + ' 不是 done，拒绝写入归档确认');
    }
    const expectedGroupId = String(expected.groupId ?? '');
    const expectedDoneAt = String(expected.doneAt ?? '');
    if (!expectedGroupId || expectedGroupId !== String(current.groupId ?? '')) {
      throw new Error('confirmGroupArchived：groupId 不匹配（expected=' + expectedGroupId + '，actual=' + String(current.groupId ?? '') + '）');
    }
    if (!expectedDoneAt || expectedDoneAt !== String(current.doneAt ?? '')) {
      throw new Error('confirmGroupArchived：doneAt 不匹配（expected=' + expectedDoneAt + '，actual=' + String(current.doneAt ?? '') + '）');
    }
    const confirmedAt = String(info.confirmedAt ?? '').trim() || new Date().toISOString();
    if (Number.isNaN(Date.parse(confirmedAt))) throw new Error('confirmGroupArchived：confirmedAt 必须是可解析的时间字符串');
    return this._mutateTask(id, (task) => {
      task.groupArchived = true;
      task.groupArchivedConfirmedAt = confirmedAt;
      // 归档确认后不再需要移群重试。
      task.groupMovePending = null;
      task.groupDissolve = {
        taskId: id,
        groupId: expectedGroupId,
        groupName: String(info.groupName ?? ''),
        doneAt: expectedDoneAt,
        attemptAt: String(info.attemptAt ?? confirmedAt),
        result: info.result && typeof info.result === 'object' ? info.result : null,
        reason: String(info.result?.reason ?? ''),
        deletedAt: String(info.result?.deletedAt ?? ''),
      };
    });
  }

  /**
   * 扫描超 3 天未解散的 done 关联群候选（2026-12-14，任务 t_ecebf9be；2026-12-17 窗口 5 天→3 天）。
   *
   * 规则（严格）：
   * - 只看真实群任务（hasRealGroup）；无 groupId / ready_spec 不参与。
   * - 按 groupId 分组；组内任一引用任务非 done → 该组顺延（incomplete-reference）。
   * - doneAt 缺失/非法/未来时间 → 记入 warnings，不解散（绝不塞假默认值）。
   * - 全部引用有效且严格满足 nowMs - doneAt > 3 天才产出候选；恰好 3 天不解散。
   * - 已被宿主权威确认归档（groupArchived + 有效 groupArchivedConfirmedAt）的
   *   组直接跳过（不再重复解散）。
   *
   * @param {number} nowMs 当前时间戳（可注入，便于测试）
   * @param {number} [afterMs] 解散窗口，默认 GROUP_DISSOLVE_AFTER_MS
   * @returns {{candidates: Array<{groupId: string, groupName: string, doneAt: string, tasks: Array }>, warnings: Array<{id: string, code: string, message: string}>}}
   */
  dissolveCandidates(nowMs = Date.now(), afterMs = GROUP_DISSOLVE_AFTER_MS) {
    const groups = new Map();
    const warnings = [];
    for (const task of this.tasks) {
      if (!hasRealGroup(task)) continue;
      const groupId = task.groupId.trim();
      if (!groups.has(groupId)) groups.set(groupId, []);
      groups.get(groupId).push(task);
    }
    const candidates = [];
    for (const [groupId, tasks] of groups) {
      const authoritative = tasks.every((task) => task.groupArchived === true
        && typeof task.groupArchivedConfirmedAt === 'string'
        && Number.isFinite(Date.parse(task.groupArchivedConfirmedAt)));
      if (authoritative && tasks.length > 0) continue;
      const doneRefs = tasks.filter((task) => task.status === 'done');
      if (doneRefs.length !== tasks.length) {
        warnings.push({ id: tasks.find((task) => task.status !== 'done').id, code: 'incomplete-reference', message: '群 ' + groupId + ' 存在未完成引用，顺延解散' });
        continue;
      }
      let latestDoneMs = null;
      let latestDoneRef = null;
      let invalid = false;
      for (const task of doneRefs) {
        const ms = Date.parse(String(task.doneAt ?? ''));
        if (!Number.isFinite(ms)) {
          warnings.push({ id: task.id, code: 'doneAt-invalid', message: '任务 ' + task.id + ' 的 doneAt 缺失或非法，不解散群 ' + groupId });
          invalid = true;
          break;
        }
        if (ms > nowMs) {
          warnings.push({ id: task.id, code: 'doneAt-future', message: '任务 ' + task.id + ' 的 doneAt 在未来，不解散群 ' + groupId });
          invalid = true;
          break;
        }
        if (latestDoneMs === null || ms > latestDoneMs) {
          latestDoneMs = ms;
          latestDoneRef = task;
        }
      }
      if (invalid) continue;
      // 阻断 1 修复（2026-12-15，第 1 轮返修）：共享群解散按「最晚 doneAt」判定——
      // 全部引用都严格超过窗口才解散；任一引用未满窗口则整组顺延。
      if (nowMs - latestDoneMs <= afterMs) {
        // t_e1f64b57：窗口可配置（afterMs 由调用方传入）——告警文案按窗口动态换算，
        // 默认 3 天（GROUP_DISSOLVE_AFTER_MS）时输出与改动前逐字相同。
        const afterDays = Math.round(afterMs / (24 * 60 * 60 * 1000));
        warnings.push({ id: doneRefs[0].id, code: 'under-dissolve-window', message: '群 ' + groupId + ' 关联任务 done 未满 ' + afterDays + ' 天，顺延解散' });
        continue;
      }
      candidates.push({
        groupId,
        groupName: String(doneRefs[0].group?.name ?? ''),
        doneAt: String(latestDoneRef.doneAt),
        tasks: doneRefs.map((task) => ({ id: task.id, doneAt: task.doneAt })),
      });
    }
    return { candidates, warnings };
  }

  /**
   * 本地候选缺失群收集（纯读，可在看板写锁外调用）。
   *
   * 宿主 DS Bot 解散群时会把群记录从 <DSH_HOME>/bot/state.json 的 rooms 字典里
   * 删除（ds-bot/src/host/roster.js deleteRoomInner → delete state.rooms[room.id]），
   * 因此"rooms 里查不到该 groupId"即代表群已解散。本方法只消费宿主给的只读
   * roomsMap，绝不写宿主文件，也不修改内存缺失计数。
   *
   * fail-safe：roomsMap 不是纯对象（null / 数组 / 字符串）→ 返回空数组。
   * 误判防护：未观测到过该群存在时，要求"距建群/创建已超 5 分钟宽限期"且
   * "连续 2 次探测缺失"才进入候选，避免群刚建、宿主尚未落盘的竞态。
   *
   * 与 reconcileArchivedGroups 配套：本方法在锁外筛出候选，调用方再逐个经权威
   * 名册确认；锁内落盘前由 reconcile 重验任务最新状态与群绑定。
   *
   * @param {Record<string, unknown>|null} roomsMap 宿主 state.json 的 rooms 字典（只读）
   * @param {{nowMs?: number, graceMs?: number, minMisses?: number}} opts
   * @returns {Array<{taskId: string, groupId: string}>}
   */
  collectMissingCandidates(roomsMap, opts = {}) {
    const out = [];
    if (roomsMap === null || typeof roomsMap !== 'object' || Array.isArray(roomsMap)) return out;
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const graceMs = Number.isFinite(opts.graceMs) ? opts.graceMs : GROUP_GRACE_MS;
    const minMisses = Number.isInteger(opts.minMisses) && opts.minMisses > 0 ? opts.minMisses : 2;

    for (const task of this.tasks) {
      const groupId = typeof task.groupId === 'string' ? task.groupId.trim() : '';
      if (groupId === '') continue;
      // 占位群（ready_spec/dispatched_cli）与无群任务不参与「群消失置 done」对账；
      // plan 缓存区任务即使关联的历史群已不存在，也不自动归档为 done（待手动推进）。
      if (!hasRealGroup(task)) continue;
      if (task.status === 'plan') continue;
      if (Object.prototype.hasOwnProperty.call(roomsMap, groupId)) continue;
      if (task.status === 'done') continue;
      if (task.groupArchived === true) continue;
      const seen = typeof task.groupSeenAt === 'string' && task.groupSeenAt.trim() !== '';
      if (!seen) {
        // 锁外收集尚未计入本轮缺失，按预期值（旧累计 +1）判定，与锁内落盘计数口径
        // 一致；否则核验时点会被推迟一轮（第 2 次缺失才达 minMisses，却拖到第 3 轮）。
        const expectedMisses = (this._groupMisses.get(task.id) ?? 0) + 1;
        const baseMs = Date.parse(String(task.group?.createdAt ?? task.createdAt ?? ''));
        const aged = Number.isFinite(baseMs) ? nowMs - baseMs >= graceMs : false;
        if (!(aged && expectedMisses >= minMisses)) continue;
      }
      out.push({ taskId: task.id, groupId });
    }
    return out;
  }

  /**
   * 解散群对账落盘（同步，必须在看板写锁内调用；不再发起任何宿主/名册调用）。
   *
   * 权威名册确认结果由调用方在锁外取得并经 `opts.confirmedMissing`（Set<groupId>）
   * 传入：只有集合内的候选群才允许置 done。未提供集合（roster 不可用）、群仍在、
   * 状态无法确认（unknown）或抛错，一律本轮不归档，保留快照计数下轮再查，绝不凭
   * state.json 快照单方面把未完成的 doing 置 done。锁内重读任务最新状态与群绑定，
   * 避免锁外收集到锁内落盘期间任务被换绑/完成导致误归档。
   *
   * @param {Record<string, unknown>|null} roomsMap 宿主 state.json 的 rooms 字典（只读）
   * @param {{nowMs?: number, graceMs?: number, minMisses?: number, confirmedMissing?: Set<string>}} opts
   * @returns {{changed: boolean, changes: Array<{id: string, type: string}>}}
   */
  reconcileArchivedGroups(roomsMap, opts = {}) {
    const result = { changed: false, changes: [] };
    if (roomsMap === null || typeof roomsMap !== 'object' || Array.isArray(roomsMap)) return result;
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const graceMs = Number.isFinite(opts.graceMs) ? opts.graceMs : GROUP_GRACE_MS;
    const minMisses = Number.isInteger(opts.minMisses) && opts.minMisses > 0 ? opts.minMisses : 2;
    const confirmedMissing = opts.confirmedMissing instanceof Set ? opts.confirmedMissing : null;

    for (const task of this.tasks) {
      const groupId = typeof task.groupId === 'string' ? task.groupId.trim() : '';
      if (groupId === '') continue;
      // 占位群（ready_spec/dispatched_cli）与无群任务不参与「群消失置 done」对账；
      // plan 缓存区任务即使关联的历史群已不存在，也不自动归档为 done（待手动推进）。
      if (!hasRealGroup(task)) continue;
      if (task.status === 'plan') continue;
      const alive = Object.prototype.hasOwnProperty.call(roomsMap, groupId);
      if (alive) {
        this._groupMisses.delete(task.id);
        if (!task.groupSeenAt) {
          task.groupSeenAt = nowIso;
          task.updatedAt = nowIso;
          result.changes.push({ id: task.id, type: 'group-seen' });
          result.changed = true;
        }
        continue;
      }
      if (task.status === 'done') continue;
      // D2（2026-12-14）：一次性归档标记。群解散自动置 done 后，若用户手动拖回
      // doing/todo，后续巡检不再把它弹回 done；改绑新 groupId 时该标记被重置。
      if (task.groupArchived === true) continue;
      const seen = typeof task.groupSeenAt === 'string' && task.groupSeenAt.trim() !== '';
      if (!seen) {
        const misses = (this._groupMisses.get(task.id) ?? 0) + 1;
        this._groupMisses.set(task.id, misses);
        const baseMs = Date.parse(String(task.group?.createdAt ?? task.createdAt ?? ''));
        const aged = Number.isFinite(baseMs) ? nowMs - baseMs >= graceMs : false;
        if (!(aged && misses >= minMisses)) continue;
      }
      // 权威名册确认结果（锁外取得）；未确认缺失（集合缺失 / 群仍在 / unknown）→ 不归档。
      if (!confirmedMissing || !confirmedMissing.has(groupId)) continue;
      task.status = 'done';
      task.doneAt = nowIso;
      task.updatedAt = nowIso;
      task.groupArchived = true;
      if (!task.result || String(task.result).trim() === '') {
        task.result = '群已解散，任务自动归档为 done';
      }
      this._groupMisses.delete(task.id);
      result.changes.push({ id: task.id, type: 'group-archived' });
      result.changed = true;
    }

    if (result.changed) this._saveAtomic(this.tasks);
    return result;
  }

  /**
   * 清理超过 TTL 的 done 任务（2026-12-14，用户批准方案 1）。
   *
   * 基准时间：doneAt 优先；存量无 doneAt 的旧 done 任务按 updatedAt 兜底，
   * 再退 createdAt；全部不可解析则跳过并在 skippedInvalid 里回报（绝不盲删）。
   *
   * @param {number} olderThanMs 保留窗口，默认 7 天
   * @param {number} nowMs 当前时间戳（可注入，便于测试）
   * @returns {{removed: string[], skippedInvalid: string[], changed: boolean}}
   */
  sweepExpiredDone(olderThanMs = DONE_TTL_MS, nowMs = Date.now()) {
    const kept = [];
    const removed = [];
    const skippedInvalid = [];
    for (const task of this.tasks) {
      if (task.status !== 'done') {
        kept.push(task);
        continue;
      }
      // 独立保护（2026-12-14，t_ecebf9be）：有真实 groupId 的 done 任务，只有
      // 宿主权威确认归档（groupArchived + 有效 groupArchivedConfirmedAt）才允许
      // 清理；否则即使超过 TTL 也一律保留。无真实群任务维持原 7 天 TTL 行为。
      if (hasRealGroup(task)) {
        const confirmedAt = typeof task.groupArchivedConfirmedAt === 'string' ? Date.parse(task.groupArchivedConfirmedAt) : NaN;
        if (task.groupArchived !== true || !Number.isFinite(confirmedAt)) {
          kept.push(task);
          continue;
        }
      }
      const refMs = doneReferenceMs(task);
      if (refMs === null) {
        skippedInvalid.push(task.id);
        kept.push(task);
        continue;
      }
      if (nowMs - refMs >= olderThanMs) removed.push(task);
      else kept.push(task);
    }
    if (removed.length > 0) {
      // 非阻断 2 修复（2026-12-15，第 1 轮返修）：先落盘、后发布内存变更——
      // _saveAtomic 抛错（磁盘失败等）时内存任务列表保持原样，磁盘与内存一致。
      this._saveAtomic(kept);
      this.tasks = kept;
    }
    return {
      removed: removed.map((task) => task.id),
      skippedInvalid,
      changed: removed.length > 0,
    };
  }

  remove(id) {
    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx === -1) return false;
    // 非阻断修复（2026-12-15，第 2 轮收口）：先落盘、后发布内存变更——
    // _saveAtomic 抛错（磁盘失败等）时内存任务列表保持原样并原样 rethrow。
    const next = this.tasks.slice();
    next.splice(idx, 1);
    this._saveAtomic(next);
    this.tasks = next;
    return true;
  }
}
