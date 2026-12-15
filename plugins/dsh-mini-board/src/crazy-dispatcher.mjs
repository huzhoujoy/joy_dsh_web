/**
 * 疯狂态看板任务自动补位调度器（t_50332908 阶段二 A，纯模块零强耦合）。
 *
 * 契约（antigravity/codex 签批，2026-12-14）：
 *  - 一切外部能力依赖注入：任务列表 / 名册 / 上次分配存储 / 宿主建群与首发 /
 *    状态重读 / 看板推进，全部从 options 注入，本模块不 import 任何在途文件
 *    （只读复用 src/last-assignee.mjs 的纯函数）；
 *  - 可合并唤醒（coalesced wakeup）：runOnce 期间再次 wake 只记一个待办，
 *    当前轮结束后合并补跑一轮；宿主级错误按指数退避（5s 起、上限 60s）定时唤醒；
 *  - 每次调用宿主前实时重读 humanStatus：退出 crazy 立刻停止新单准入；
 *    在途单（已预留席位）仍按原任务、原键对账收尾，绝不丢弃；
 *  - FIFO 选单：createdAt 升序，相同按 id 升序，无有效 createdAt 的旧单排末尾；
 *  - 容量门禁：doing 数 + 未计入 doing 的在途预留 <= 3（maxConcurrent 可调）；
 *    存量 doing 已超上限时暂停准入，随看板自然收敛恢复；
 *  - 角色解析：任务显式角色优先（Owner 可沿用 assignee）；空角色先取后端
 *    last-assignee-store，再按 last-assignee.mjs 规则从已分配历史回退
 *    （排除当前候选和排队中的 todo 任务）；显式人选失效/同名歧义，或回退后
 *    仍有角色无任何可用配置 → 跳过该单、保持 todo、记录明确原因（零假默认值）；
 *  - 群成员校验：有效 Owner（群主）+ 2-12 个互不相同的可入群 Bot（与宿主
 *    checkMembers / checkNoPrivate 同口径：private Bot 不可入群）；
 *  - 故障分级：任务级错误（mini-board/invalid、conflict、room-gone、cancelled）
 *    跳过该单检查下一单；宿主级错误（unavailable、unconfirmed）或未知错误整轮
 *    指数退避；unconfirmed / 未知结果保留席位预留，下轮用原键（同 spec / 同
 *    requestId 同文）对账重试，严禁盲目重建或生成替代群 ID。
 *
 * 宿主桥接错误约定：host 函数 reject 的 Error 带 .code（契约错误码字符串）。
 * @module crazy-dispatcher
 */
import { normalizeAssigneeRoleList, extractLastAssigneeFromTasks } from './last-assignee.mjs';

/** 任务级错误：跳过该单，继续检查下一单。 */
export const HOST_TASK_ERROR_CODES = ['mini-board/invalid', 'mini-board/conflict', 'mini-board/room-gone', 'mini-board/cancelled'];
/** 宿主级错误：整轮指数退避（unconfirmed 另须保留预留待原键对账）。 */
export const HOST_ROUND_ERROR_CODES = ['mini-board/unavailable', 'mini-board/unconfirmed'];
/** 容量门禁默认上限（与看板「doing + 在途预留 <= 3」契约一致）。 */
export const DEFAULT_MAX_CONCURRENT = 3;
/** 群成员数下限/上限（宿主 checkMembers：至少 2 个、至多 ROOM_MAX_MEMBERS=12）。 */
export const MIN_GROUP_MEMBERS = 2;
export const MAX_GROUP_MEMBERS = 12;

/** 可入群判定：有名册 ID 且非私有 Bot（与宿主 checkNoPrivate 同口径）。 */
function isJoinable(bot) {
  return Boolean(bot) && typeof bot.id === 'string' && bot.id.trim() !== '' && bot.private !== true;
}

/**
 * 真实群判定（与 store.mjs 同口径）：groupId 非空且群状态不是 ready_spec
 * （ready_spec = 只落了建群规格、并无真实群）。
 */
export function hasRealGroup(task) {
  const t = task && typeof task === 'object' ? task : {};
  const gid = typeof t.groupId === 'string' && t.groupId.trim() !== ''
    ? t.groupId.trim()
    : (t.group && typeof t.group.id === 'string' ? t.group.id.trim() : '');
  if (!gid) return false;
  return !['ready_spec', 'dispatched_cli'].includes(t.group?.status);
}

/** 默认群名（与 ui.mjs buildCreateRoomPayload 同口径，截断 60）。 */
export function defaultGroupName(task) {
  const t = task && typeof task === 'object' ? task : {};
  const id = String(t.id == null ? '' : t.id);
  const title = String(t.title == null ? '' : t.title);
  return ('任务 ' + id + ' · ' + title).slice(0, 60);
}

/** 默认群公告（与 ui.mjs buildTaskNotice 同口径的严格四行；接线时可注入覆盖）。 */
export function defaultNotice(task) {
  const t = task && typeof task === 'object' ? task : {};
  const id = String(t.id == null ? '' : t.id);
  const title = String(t.title == null ? '' : t.title);
  const description = String(t.description == null ? '' : t.description).trim();
  return [
    '- 任务 ID：' + id,
    '- 标题：' + title,
    '- 任务详情：' + (description === '' ? '（无）' : description),
    '- 协作要求：全员围绕本任务推进，完成后同步更新看板状态。',
  ].join('\n');
}

/** 默认首条派工消息（接线时可注入 buildTaskGoal 覆盖；这里只做最小可用形态）。 */
export function defaultFirstMessage(task, resolved) {
  const t = task && typeof task === 'object' ? task : {};
  const title = String(t.title == null ? '' : t.title);
  const description = String(t.description == null ? '' : t.description).trim();
  const owner = resolved && resolved.ownerNames && resolved.ownerNames.length > 0 ? resolved.ownerNames[0] : '';
  const lines = [];
  if (owner) lines.push('@' + owner + ' 请牵头推进本任务。');
  lines.push('任务：' + title);
  if (description !== '') lines.push('详情：' + description);
  membersLine(lines, resolved);
  return lines.join('\n');
}

function membersLine(lines, resolved) {
  if (!resolved) return;
  const parts = [];
  if (resolved.rdNames && resolved.rdNames.length > 0) parts.push('研发：' + resolved.rdNames.join('、'));
  if (resolved.qaNames && resolved.qaNames.length > 0) parts.push('测试：' + resolved.qaNames.join('、'));
  if (parts.length > 0) lines.push('参与：' + parts.join('；'));
}

/** 错误码提取：Error.code 优先，其次 err.error.code / err.cause.code。 */
function errorCode(err) {
  if (!err || typeof err !== 'object') return '';
  const code = err.code || (err.error && typeof err.error === 'object' ? err.error.code : '') || (err.cause && typeof err.cause === 'object' ? err.cause.code : '');
  return typeof code === 'string' ? code : '';
}

/** 从 ensureMiniBoardRoom 回包提取真实群 ID（契约形态 { status, room: { id } }）。 */
function extractGroupId(result) {
  if (!result || !['created', 'existing'].includes(result.status)) return '';
  return typeof result.room?.id === 'string' ? result.room.id.trim() : '';
}

/**
 * 创建疯狂态自动补位调度器。
 *
 * @param {object} options 全部依赖注入（见模块头注释）
 * @param {object} options.humanStatus 人类状态读取（readStatus()/readMode()/isCrazy() 任一）
 * @param {function} options.listTasks () => task[]（看板任务全量）
 * @param {function} options.listBots () => bot[]（名册 { id, name, private? }）
 * @param {object} [options.lastAssigneeStore] { read() }（只读，不反写）
 * @param {object} [options.host] { ensureMiniBoardRoom(spec), sendMiniBoardFirstMessage(input) }
 * @param {function} [options.markTaskDoing] 首发确认后推进看板 ({ taskId, groupId, requestId, members, roles, spec })
 * @param {function} [options.buildGroupName] / [options.buildNotice] / [options.buildFirstMessage]
 * @param {function} [options.onEvent] 观测事件回调 (event) => void
 * @param {object} [options.reservationStore] 缺陷 2：预留持久化 { read(), write(list) }
 *   （同步或异步均可）；注入后跨重启自动加载并对账在途预留。缺省仅内存。
 * @param {number} [options.maxConcurrent=3] 容量门禁上限
 * @param {number} [options.minMembers=2] / [options.maxMembers=12] 群成员数校验区间
 * @param {number} [options.backoffBaseMs=5000] / [options.backoffMaxMs=60000] 指数退避区间
 * @param {function} [options.schedule] 定时唤醒注入 (fn, ms) => timer（默认 setTimeout + unref）
 * @returns {{wake: function, runOnce: function, close: function, acquireSlot: function,
 *   releaseSlot: function, getReservations: function, getBackoffMs: function, isClosed: function}}
 */
export function createCrazyDispatcher(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const humanStatus = opts.humanStatus || null;
  const listTasks = typeof opts.listTasks === 'function' ? opts.listTasks : null;
  const listBots = typeof opts.listBots === 'function' ? opts.listBots : null;
  const lastAssigneeStore = opts.lastAssigneeStore && typeof opts.lastAssigneeStore.read === 'function' ? opts.lastAssigneeStore : null;
  const host = opts.host && typeof opts.host.ensureMiniBoardRoom === 'function' && typeof opts.host.sendMiniBoardFirstMessage === 'function' ? opts.host : null;
  const markTaskDoing = typeof opts.markTaskDoing === 'function' ? opts.markTaskDoing : null;
  const buildGroupName = typeof opts.buildGroupName === 'function' ? opts.buildGroupName : defaultGroupName;
  const buildNotice = typeof opts.buildNotice === 'function' ? opts.buildNotice : defaultNotice;
  const buildFirstMessage = typeof opts.buildFirstMessage === 'function' ? opts.buildFirstMessage : defaultFirstMessage;
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
  const logger = opts.logger && typeof opts.logger === 'object' ? opts.logger : console;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const maxConcurrent = Number.isFinite(opts.maxConcurrent) && opts.maxConcurrent > 0 ? opts.maxConcurrent : DEFAULT_MAX_CONCURRENT;
  const minMembers = Number.isFinite(opts.minMembers) && opts.minMembers > 0 ? opts.minMembers : MIN_GROUP_MEMBERS;
  const maxMembers = Number.isFinite(opts.maxMembers) && opts.maxMembers > 0 ? opts.maxMembers : MAX_GROUP_MEMBERS;
  const backoffBaseMs = Number.isFinite(opts.backoffBaseMs) && opts.backoffBaseMs > 0 ? opts.backoffBaseMs : 5000;
  const backoffMaxMs = Number.isFinite(opts.backoffMaxMs) && opts.backoffMaxMs > 0 ? opts.backoffMaxMs : 60000;
  const scheduleFn = typeof opts.schedule === 'function' ? opts.schedule : (fn, ms) => {
    const t = setTimeout(fn, ms);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
  // 缺陷 2：可注入的预留持久化 { read() -> reservation[]|Promise, write(list) -> Promise|void }。
  // 注入后各阶段状态落盘，支持新建调度器实例跨重启加载并对账；缺省仅内存。
  const reservationStore = opts.reservationStore
    && typeof opts.reservationStore.write === 'function' ? opts.reservationStore : null;

  // taskId -> { taskId, spec, firstText, members, roles, phase, groupId, requestId, startedAt }
  // phase：'reserved'（已占位、ensure 未发起）→ 'creating'（ensure 已发起未确认，
  // 结果未知可能已建群）→ 'sending'（ensure 已确认拿到 groupId、首发未确认）。
  const reservations = new Map();
  const activeDrives = new Map();
  let backoffAttempts = 0;
  let backoffMs = 0;
  let backoffUntil = 0; // 缺陷 3：退避截止时间戳，期内 wake/runOnce 一律不得提前重打宿主
  let running = false;
  let wakePending = false;
  let closed = false;
  let scheduledTimer = null;
  let gateChain = Promise.resolve(); // 缺陷 1：容量门禁互斥锁（Promise 链串行）
  let persistChain = Promise.resolve(); // 缺陷 2：预留落盘串行链
  let persistedLoaded = false; // 缺陷 2：持久化预留是否已加载（懒加载一次）

  /** 缺陷 1：共享门禁互斥——串行执行 fn，保证「重读+重验+容量+占位」原子化。 */
  function withGate(fn) {
    const result = gateChain.then(() => fn());
    gateChain = result.then(() => {}, () => {}); // 链上吞错，保证后续仍能入链
    return result;
  }

  function log(type, detail) {
    const event = { type, at: nowFn(), ...(detail && typeof detail === 'object' ? detail : {}) };
    if (onEvent) { try { onEvent(event); } catch (err) { /* noop */ } }
    const fn = type === 'skip' || type === 'task-error' || type === 'host-error' || type === 'unconfirmed' || type === 'backoff'
      ? (typeof logger.warn === 'function' ? logger.warn : null)
      : (typeof logger.info === 'function' ? logger.info : (typeof logger.log === 'function' ? logger.log : null));
    if (fn) { try { fn.call(logger, '[crazy-dispatcher] %s %s', type, detail == null ? '' : JSON.stringify(detail)); } catch (err) { /* noop */ } }
  }

  // ---------- 缺陷 2：预留持久化（跨重启恢复对账） ----------
  const VALID_PHASES = ['reserved', 'creating', 'sending'];

  /** 归一一条持久化预留记录；字段缺失/phase 非法 → null（丢弃，绝不猜）。 */
  function normalizeReservation(raw) {
    if (!raw || typeof raw !== 'object' || raw.taskId == null || String(raw.taskId) === '') return null;
    const phase = VALID_PHASES.includes(raw.phase) ? raw.phase : 'reserved';
    // 跨重启缺口 2：恢复出的 'creating' 意味着建群请求可能已发出（崩溃可能发生在
    // 「请求已发、歧义标记未落盘」之间），一律按结果未知处理——即使磁盘 ensureAmbiguous
    // 为 false/缺失，也强制置真，后续遇 unavailable/未知绝不释放席位，仅在宿主明确返回
    // 终态任务级错误或明确证明未提交时才释放。'reserved'（ensure 未发起）不受此限。
    const ensureAmbiguous = phase === 'creating' ? true : Boolean(raw.ensureAmbiguous);
    return {
      taskId: String(raw.taskId),
      spec: raw.spec && typeof raw.spec === 'object' ? raw.spec : null,
      firstText: typeof raw.firstText === 'string' ? raw.firstText : '',
      members: Array.isArray(raw.members) ? raw.members : [],
      roles: raw.roles && typeof raw.roles === 'object' ? raw.roles : { owner: [], rd: [], qa: [] },
      phase,
      groupId: typeof raw.groupId === 'string' && raw.groupId !== '' ? raw.groupId : null,
      requestId: typeof raw.requestId === 'string' && raw.requestId !== '' ? raw.requestId : null,
      startedAt: raw.startedAt != null ? raw.startedAt : nowFn(),
      source: raw.source === 'manual' ? 'manual' : 'automatic',
      // 缺陷 3 边界：ensure 是否曾出现「结果不明」（unconfirmed/未知）。一旦为真，
      // 后续任何 unavailable 都无法证明「首次未建群」，绝不得再释放席位。
      ensureAmbiguous,
    };
  }

  /**
   * 裸加载逻辑（不持门禁）：调用方必须已持有共享门禁或自行保证串行。
   * read() 成功才置 persistedLoaded=true 并返回 true；失败绝不置位、返回 false。
   * @returns {Promise<boolean>} 是否已成功加载
   */
  async function loadReservationsRaw() {
    if (!reservationStore || persistedLoaded) return true;
    let parsed;
    try {
      const list = await reservationStore.read();
      // 最后覆盖路径 1：非数组快照（对象/字符串/数字等损坏快照；正常空存储返回 []）
      // 一律判加载失败——绝不允许「非数组当空快照成功」，否则新单获准并覆盖原快照。
      if (!Array.isArray(list)) {
        throw new Error('预留快照损坏：read() 返回非数组');
      }
      // 先把全部条目解析进临时 Map；任一条目校验/规范化失败（返回 null 或抛出），
      // 整体判加载失败——绝不半载入污染内存。
      parsed = new Map();
      for (const raw of list) {
        const r = normalizeReservation(raw);
        if (!r) throw new Error('预留快照损坏：存在无法校验的预留记录');
        if (!parsed.has(r.taskId)) parsed.set(r.taskId, r);
      }
    } catch (err) {
      // 读失败/快照损坏：绝不置 loaded，绝不准入；按存储级错误处理并退避，下轮重读。
      log('host-error', { code: 'reservation-load-failed', message: String((err && err.message) || err) });
      return false;
    }
    // 全部校验通过才整体原子替换内存状态并置已加载（始终在门禁锁内，无并发读者）。
    reservations.clear();
    for (const [taskId, r] of parsed) reservations.set(taskId, r);
    if (reservations.size > 0) log('loaded-reservations', { count: reservations.size });
    persistedLoaded = true; // 仅成功才置位
    return true;
  }

  /**
   * 懒加载持久化预留（缺陷 1 边界）：收进共享门禁 withGate，与 acquireSlot 互斥。
   * @returns {Promise<boolean>} 是否已成功加载
   */
  function loadPersistedReservations() {
    if (!reservationStore || persistedLoaded) return Promise.resolve(true);
    return withGate(() => loadReservationsRaw());
  }

  /** 串行落盘当前全部预留（快照写，读者永远看到完整集合）。 */
  function persistReservations() {
    if (!reservationStore) return Promise.resolve();
    const snapshot = [...reservations.values()];
    persistChain = persistChain.then(() => reservationStore.write(snapshot), () => reservationStore.write(snapshot));
    return persistChain;
  }

  /** 更新单条预留的易变字段并落盘（phase/groupId/requestId 推进）。 */
  function updateReservation(taskId, patch) {
    return withGate(async () => {
      const key = String(taskId);
      const previous = reservations.get(key);
      if (!previous) throw new Error('In-flight group reservation is missing');
      const next = { ...previous, ...patch };
      reservations.set(key, next);
      try {
        await persistReservations();
      } catch (error) {
        reservations.set(key, previous);
        throw error;
      }
      return next;
    });
  }

  /**
   * 缺陷 2：首发回包严格校验——必须 status==='confirmed' 且 groupId/requestId
   * 与预留一致才算确认；{status:'pending'} 等一律视为未确认（保席对账）。
   */
  function isConfirmedSend(sendRes, expectedGroupId, expectedRequestId) {
    return Boolean(sendRes) && typeof sendRes === 'object'
      && sendRes.status === 'confirmed'
      && sendRes.groupId === expectedGroupId
      && sendRes.requestId === expectedRequestId;
  }

  // ---------- humanStatus 实时重读 ----------
  function readHuman() {
    if (!humanStatus || typeof humanStatus !== 'object') return { mode: null, problem: 'unavailable' };
    try {
      if (typeof humanStatus.readStatus === 'function') {
        const s = humanStatus.readStatus();
        return s && typeof s === 'object' ? s : { mode: null, problem: 'unreadable' };
      }
      if (typeof humanStatus.readMode === 'function') {
        const m = humanStatus.readMode();
        return { mode: typeof m === 'string' ? m : null, problem: null };
      }
      if (typeof humanStatus.isCrazy === 'function') {
        return { mode: humanStatus.isCrazy() === true ? 'crazy' : null, problem: null };
      }
    } catch (err) {
      return { mode: null, problem: 'read-failed' };
    }
    return { mode: null, problem: 'unavailable' };
  }
  function isCrazyNow() {
    return readHuman().mode === 'crazy';
  }

  // ---------- 名册与名字解析（与宿主 findBot 同口径：trim + 忽略大小写） ----------
  // 缺陷 4：listBots 可能是异步的（返回 Promise）。每轮 await 一次取权威名册，
  // 绝不把 Promise 当空名单。读取失败 → 空名册 + 记录（任务会被判失配跳过）。
  async function buildIndex() {
    let raw = [];
    try {
      raw = listBots ? await listBots() : [];
    } catch (err) {
      log('host-error', { code: 'list-bots-failed', message: String((err && err.message) || err) });
      raw = [];
    }
    const bots = (Array.isArray(raw) ? raw : []).filter((b) => b && typeof b === 'object');
    const byKey = new Map();
    for (const bot of bots) {
      const name = typeof bot.name === 'string' ? bot.name.trim() : '';
      if (!name) continue;
      const key = name.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(bot);
    }
    return { bots, byKey };
  }

  /** 严格解析：0 命中 missing，多命中 ambiguous（同名歧义交给人判断，绝不挑一个）。 */
  function resolveName(index, name) {
    const wanted = String(name == null ? '' : name).trim().toLowerCase();
    if (!wanted) return { status: 'missing' };
    const matches = index.byKey.get(wanted) || [];
    if (matches.length === 0) return { status: 'missing', wanted: String(name).trim() };
    if (matches.length > 1) return { status: 'ambiguous', wanted: String(name).trim() };
    return { status: 'ok', bot: matches[0], canonicalName: matches[0].name.trim() };
  }

  // ---------- FIFO 选单 ----------
  function timeOf(task) {
    const ms = Date.parse(String((task && task.createdAt) || ''));
    return Number.isNaN(ms) ? null : ms;
  }

  function fifoSort(tasks) {
    return tasks.slice().sort((a, b) => {
      const ta = timeOf(a);
      const tb = timeOf(b);
      if (ta === null && tb === null) return compareIds(a, b);
      if (ta === null) return 1;  // 无有效 createdAt 的旧单排末尾
      if (tb === null) return -1;
      if (ta !== tb) return ta - tb;
      return compareIds(a, b);
    });
  }

  function compareIds(a, b) {
    const ia = String((a && a.id) || '');
    const ib = String((b && b.id) || '');
    return ia < ib ? -1 : (ia > ib ? 1 : 0);
  }

  // ---------- 单任务角色解析 ----------
  /**
   * @returns {{ok: true, ownerBot, adminId, memberIds, members, ownerNames, rdNames, qaNames, roles}
   *          | {ok: false, reason: string}}
   */
  function resolveTaskRoles(task, index, storeRecord, tasks) {
    const t = task && typeof task === 'object' ? task : {};
    const roles = t.roles && typeof t.roles === 'object' ? t.roles : {};
    // 「当前候选」：本次解析中已为其他角色选定的名字，回退时不得重复占用。
    const picked = new Set();

    const explicitOf = (role) => {
      if (role === 'owner') {
        const own = Array.isArray(roles.owner) ? roles.owner : [];
        if (own.length > 0) return own;
        return t.assignee == null || String(t.assignee).trim() === '' ? [] : [t.assignee];
      }
      return Array.isArray(roles[role]) ? roles[role] : [];
    };

    const resolvedRoles = { owner: [], rd: [], qa: [] };
    const resolvedBots = { owner: [], rd: [], qa: [] };

    for (const role of ['owner', 'rd', 'qa']) {
      const explicit = explicitOf(role);
      if (explicit.length > 0) {
        // 显式角色：严格解析；失效/同名歧义 → 整单跳过（绝不悄悄换人）。
        // 显式名单允许同一 Bot 身兼多角色（成员去重在后面统一做）。
        for (const name of explicit) {
          const r = resolveName(index, name);
          if (r.status === 'missing') return { ok: false, reason: 'explicit-' + role + '-not-in-roster: ' + String(name) };
          if (r.status === 'ambiguous') return { ok: false, reason: 'explicit-' + role + '-ambiguous: ' + String(name) };
          if (!isJoinable(r.bot)) return { ok: false, reason: 'explicit-' + role + '-private-bot: ' + r.canonicalName };
          if (resolvedRoles[role].indexOf(r.canonicalName) === -1) {
            resolvedRoles[role].push(r.canonicalName);
            resolvedBots[role].push(r.bot);
          }
        }
        continue;
      }
      // 空角色：① 后端 last-assignee-store（只读）→ ② 已分配历史回退（last-assignee.mjs 规则）。
      const storeNames = storeRecord && storeRecord.roles && Array.isArray(storeRecord.roles[role]) ? storeRecord.roles[role] : [];
      const normalizedStore = normalizeAssigneeRoleList(storeNames, index.bots)
        .filter((n) => !picked.has(n.toLowerCase()));
      let candidates = normalizedStore;
      if (candidates.length === 0) {
        // 缺陷 4：历史回退必须先排除「当前候选单」与「排队中无真实群的 todo」，
        // 再从剩余任务提取最近有效分配（按引用与 id 双重排除，兼容锁内重读的新对象）。
        const curId = String((task && task.id) ?? '');
        const historyTasks = (Array.isArray(tasks) ? tasks : []).filter((t) =>
          t && typeof t === 'object' && t !== task && String(t.id ?? '') !== curId
          && !(t.status === 'todo' && !hasRealGroup(t)));
        const fromTasks = extractLastAssigneeFromTasks(historyTasks, index.bots);
        const historyKey = role === 'owner' ? 'owners' : role;
        candidates = normalizeAssigneeRoleList(fromTasks[historyKey], index.bots)
          .filter((n) => !picked.has(n.toLowerCase()));
      }
      // 缺陷 4：RD/QA 非必填——仅 Owner 必须有可用配置；RD/QA 解析为空时留空继续，
      // 最终由「有效 Owner + 2-12 个可入群 Bot」的成员数校验把关。
      if (candidates.length === 0) {
        if (role === 'owner') {
          return { ok: false, reason: 'role-owner-unresolved: 显式为空且记忆/历史全失配，无可用配置' };
        }
        continue; // rd/qa 留空，不阻断
      }
      for (const name of candidates) {
        const r = resolveName(index, name);
        if (r.status !== 'ok') continue; // 历史回退是尽力而为：失配名字直接丢弃
        if (!isJoinable(r.bot)) continue;
        if (picked.has(r.canonicalName.toLowerCase())) continue;
        picked.add(r.canonicalName.toLowerCase());
        resolvedRoles[role].push(r.canonicalName);
        resolvedBots[role].push(r.bot);
      }
      if (resolvedRoles[role].length === 0 && role === 'owner') {
        return { ok: false, reason: 'role-owner-unresolved: 候选全部失配或不可入群' };
      }
    }

    // Owner 必须有效（群主）。
    const ownerBot = resolvedBots.owner[0];
    if (!ownerBot) return { ok: false, reason: 'owner-unresolved' };

    // 成员 = owner + rd + qa 去重（宿主语义：admin 必须也是成员）。
    const memberBots = [];
    const seenIds = new Set();
    for (const bot of [].concat(resolvedBots.owner, resolvedBots.rd, resolvedBots.qa)) {
      if (!isJoinable(bot)) return { ok: false, reason: 'private-bot-in-members: ' + String(bot.name) };
      if (seenIds.has(bot.id)) continue;
      seenIds.add(bot.id);
      memberBots.push(bot);
    }
    if (memberBots.length < minMembers) {
      return { ok: false, reason: 'members-below-min: ' + memberBots.length + ' < ' + minMembers };
    }
    if (memberBots.length > maxMembers) {
      return { ok: false, reason: 'members-above-max: ' + memberBots.length + ' > ' + maxMembers };
    }

    return {
      ok: true,
      ownerBot,
      adminId: ownerBot.id,
      members: memberBots,
      memberIds: memberBots.map((b) => b.id),
      ownerNames: resolvedRoles.owner,
      rdNames: resolvedRoles.rd,
      qaNames: resolvedRoles.qa,
      roles: { owner: resolvedRoles.owner, rd: resolvedRoles.rd, qa: resolvedRoles.qa },
    };
  }

  // ---------- 容量门禁 ----------
  // doing 数 + 「未计入 doing 的在途预留」<= maxConcurrent。预留若对应任务已是
  // doing（mark 成功但释放前崩溃的极窄窗口）不重复计数。
  function capacity(tasks, omitReservationId) {
    const taskList = Array.isArray(tasks) ? tasks : [];
    const doing = taskList.filter((t) => t && t.status === 'doing').length;
    if (doing > maxConcurrent) {
      return { admit: false, doing, reserved: reservations.size, reason: 'doing-above-cap: ' + doing + ' > ' + maxConcurrent + '（暂停准入，自然收敛）' };
    }
    const reservedNotDoing = [...reservations.values()].filter((r) => {
      if (r.taskId === omitReservationId) return false;
      const t = taskList.find((x) => x && String(x.id) === String(r.taskId));
      return !(t && t.status === 'doing');
    }).length;
    // 不变量：doing + 在途预留（未计入 doing）+ 本次新预留 <= maxConcurrent
    if (doing + reservedNotDoing >= maxConcurrent) {
      return { admit: false, doing, reserved: reservedNotDoing, reason: 'at-cap: doing ' + doing + ' + 预留 ' + reservedNotDoing + ' >= ' + maxConcurrent };
    }
    return { admit: true, doing, reserved: reservedNotDoing, reason: '' };
  }

  // A board write may acquire this gate after its room lock. The callback only
  // loads reservations and changes local state. Host calls stay outside it.
  function withBoardGate(write, { mayEnterDoing = false } = {}) {
    return withGate(async () => {
      const loaded = !mayEnterDoing || await loadReservationsRaw();
      return write(({ taskId, consumeReservation = false } = {}) => {
        if (!isCrazyNow()) return;
        if (!loaded) {
          throw Object.assign(new Error('预留存储不可用，无法校验看板容量'), { code: 'mini-board/unavailable' });
        }
        if (!consumeReservation && taskId != null && reservations.has(String(taskId))) {
          throw Object.assign(new Error('该任务已有在途建群，等待首发确认'), { code: 'mini-board/conflict' });
        }
        const cap = capacity(listTasks(), consumeReservation ? String(taskId) : undefined);
        if (!cap.admit) throw Object.assign(new Error('疯狂模式容量已满：' + cap.reason), { code: 'mini-board/conflict' });
      });
    });
  }

  // ---------- 缺陷 1：共享门禁 acquireSlot / releaseSlot ----------
  // 锁内：重读最新任务 → 重验候选仍为 todo 且无真实群且未被预留 → 容量校验 →
  // 原子写入持久化预留（phase='reserved'）→ 释放锁。宿主调用（ensure/首发）在锁外。
  // 阶段二 B 的手动创群、直改 doing 与维护巡检可复用同一门禁，保证总量 <= 3。
  /**
   * @param {{id: unknown}} task 候选任务（至少含 id；锁内会以最新任务面重验）
   * @param {{spec?: object, firstText?: string, members?: object[], roles?: object}} reservationData
   * @returns {Promise<{ok: true, reservation: object} | {ok: false, reason: string, capacity?: boolean}>}
   */
  function acquireSlot(task, reservationData) {
    const data = reservationData && typeof reservationData === 'object' ? reservationData : {};
    const wantedId = String((task && task.id) ?? '');
    return withGate(async () => {
      if (closed) return { ok: false, reason: 'closed' };
      if (!wantedId) return { ok: false, reason: 'missing-task-id' };
      // 跨重启缺口 1：门禁锁内必须先完成预留加载再准入——否则重启后手动入口早于
      // runOnce() 调用时，内存无磁盘预留，容量会漏计、且快照写会覆盖磁盘既有预留。
      // 加载失败则拒绝准入且绝不写盘覆盖。
      if (!await loadReservationsRaw()) {
        return { ok: false, reason: 'reservation-store-unavailable: 预留加载失败，禁止准入' };
      }
      // 锁内重读最新任务面（容量与重验都以最新状态为准，绝不用锁外旧快照）。
      let tasks = [];
      try {
        tasks = listTasks ? (Array.isArray(listTasks()) ? listTasks() : []) : [];
      } catch (err) { /* 重读失败：沿用空面，容量检查仍保守（reserved 计数不丢） */ }
      // 重验候选：仍存在、仍为 todo、无真实绑定群。
      const fresh = tasks.find((t) => t && String(t.id) === wantedId);
      if (!fresh) return { ok: false, reason: 'task-gone: 最新任务面已无此单' };
      if ((data.source !== 'manual' && fresh.status !== 'todo') || hasRealGroup(fresh)) {
        return { ok: false, reason: 'not-admissible: 已非 todo 或已绑定真实群' };
      }
      const existing = reservations.get(wantedId);
      if (existing) return { ok: false, reason: 'already-reserved: 同单去重', reservation: existing };
      const cap = capacity(tasks);
      if (!cap.admit && (data.source !== 'manual' || isCrazyNow())) {
        return { ok: false, reason: cap.reason, capacity: true };
      }
      const reservation = {
        taskId: wantedId,
        spec: data.spec || null,
        firstText: typeof data.firstText === 'string' ? data.firstText : '',
        members: Array.isArray(data.members) ? data.members : [],
        roles: data.roles && typeof data.roles === 'object' ? data.roles : { owner: [], rd: [], qa: [] },
        phase: 'reserved',
        groupId: null,
        requestId: null,
        startedAt: nowFn(),
        source: data.source === 'manual' ? 'manual' : 'automatic',
        ensureAmbiguous: false,
      };
      reservations.set(wantedId, reservation);
      try {
        await persistReservations(); // 原子写入持久化预留后再释放锁
      } catch (err) {
        // 缺陷 1 边界：占位写入失败（如 ENOSPC）——这是「未提交占位、未发出宿主调用」，
        // 立即回滚释放内存席位并中止，绝不继续调用宿主，保持内存与磁盘一致。
        reservations.delete(wantedId);
        log('host-error', { code: 'reservation-write-failed', taskId: wantedId, message: String((err && err.message) || err), rolledBack: true });
        return { ok: false, reason: 'reservation-write-failed: 占位写入失败已回滚' };
      }
      log('reserve', { taskId: wantedId, memberIds: reservation.spec && reservation.spec.memberIds, adminId: reservation.spec && reservation.spec.adminId });
      return { ok: true, reservation };
    });
  }

  /** 释放预留（锁内先加载再移除 + 落盘）。任务级失败/未建群退出/确认完成后调用。 */
  function releaseSlot(taskId) {
    const id = String(taskId);
    return withGate(async () => {
      // 跨重启缺口 1：先加载磁盘预留再操作，避免重启后内存为空时快照写覆盖磁盘既有预留。
      // 最后覆盖路径 2：加载失败必须立即中止释放且严禁写盘——绝不用空数组/半截状态
      // 覆盖回磁盘原快照。
      if (!await loadReservationsRaw()) return;
      const previous = reservations.get(id);
      if (!previous) return;
      reservations.delete(id);
      try {
        await persistReservations();
      } catch (error) {
        reservations.set(id, previous);
        throw error;
      }
    });
  }

  // ---------- 宿主调用错误分级 ----------
  /** @returns {'task'|'round'|'unconfirmed'} */
  function classifyHostError(err) {
    const code = errorCode(err);
    if (HOST_TASK_ERROR_CODES.includes(code)) return 'task';
    if (code === 'mini-board/unconfirmed') return 'unconfirmed';
    return 'round'; // unavailable 或未知错误：保守按宿主级（未知结果保留席位）
  }

  // ---------- 缺陷 1/2：统一驱动链（ensure→首发→推进→释放），准入与对账共用 ----------
  /**
   * 从当前 phase 驱动一条预留。phase 语义：
   *  - 'reserved'：ensure 未发起。已退出 crazy → 立即释放预留（防退出后误建群）；
   *    仍 crazy → 先落盘 phase='creating' 再发起 ensure（按 taskId 幂等）。
   *  - 'creating'：ensure 已发起未确认（结果未知、群可能已存在）→ 原键重试 ensure；
   *    拿到真实群 ID 后立即持久化 groupId/requestId 并推进 'sending'。
   *  - 'sending'：ensure 已确认 → 首发同键同文；仅严格 confirmed 才推进 doing 并释放。
   * @returns {Promise<'done'|'task-drop'|'host-drop'|'crazy-release'|'kept'|'gone'>}
   */
  function driveReservation(taskId) {
    const current = activeDrives.get(taskId);
    if (current) return current;
    let error;
    const next = Promise.resolve().then(() => advanceReservation(taskId, failure => { error = failure; }))
      .then(outcome => ({ outcome, error }))
      .finally(() => activeDrives.delete(taskId));
    activeDrives.set(taskId, next);
    return next;
  }

  async function advanceReservation(taskId, onFailure) {
    let res = reservations.get(taskId);
    if (!res) return 'gone';
    if (!host) {
      log('skip', { taskId, reason: 'host-unavailable: 无法驱动，保留预留' });
      return 'kept';
    }
    const phaseAtEntry = res.phase; // 缺陷 2 边界：区分「本次首次发起 ensure」与「对账重试」
    try {
      // 'reserved' 且已退出 crazy：ensure 未发起、不会建群 → 释放预留。
      if (res.source !== 'manual' && res.phase === 'reserved' && !isCrazyNow()) {
        await releaseSlot(taskId);
        log('released', { taskId, reason: 'exited-crazy-before-create: 退出后释放预留，防误建群' });
        return 'crazy-release';
      }
      // 'reserved'/'creating'：发起 ensure（幂等）。发起前先落盘 'creating'，确保
      // 中途崩溃能按原键对账、绝不丢席产生孤群。
      if (res.phase === 'reserved' || res.phase === 'creating') {
        const isFirstEnsure = phaseAtEntry === 'reserved'; // 本次才从 reserved 推进、请求尚未发出
        res = await updateReservation(taskId, { phase: 'creating' });
        // 缺陷 2 边界：落盘 await 期间用户可能退出 crazy；请求尚未发出，同步复查——
        // 若已退出立即释放预留并中止，绝不调用宿主（仅首次 ensure；对账重试不受影响）。
        if (res.source !== 'manual' && isFirstEnsure && !isCrazyNow()) {
          await releaseSlot(taskId);
          log('released', { taskId, reason: 'exited-crazy-before-ensure: 落盘等待期间退出，释放预留防误建群' });
          return 'crazy-release';
        }
        const room = await host.ensureMiniBoardRoom(res.spec);
        const groupId = extractGroupId(room);
        if (!groupId) throw Object.assign(new Error('宿主未返回真实群 ID'), { code: 'mini-board/unconfirmed' });
        const requestId = 'mini-board:' + taskId + ':' + groupId;
        // 建群成功立即持久化真实群 ID 与首发键（缺陷 2）。
        res = await updateReservation(taskId, { phase: 'sending', groupId, requestId });
        log('room-created', { taskId, groupId, requestId });
      }
      // 'sending'：首发同键同文；仅严格 confirmed 才推进（{status:'pending'} 等视为未确认）。
      const sendRes = await host.sendMiniBoardFirstMessage({
        taskId,
        groupId: res.groupId,
        requestId: res.requestId,
        text: res.firstText,
      });
      if (!isConfirmedSend(sendRes, res.groupId, res.requestId)) {
        throw Object.assign(new Error('首发回包未确认: ' + String(sendRes && sendRes.status)), { code: 'mini-board/unconfirmed' });
      }
      if (markTaskDoing) {
        await markTaskDoing({
          taskId,
          groupId: res.groupId,
          requestId: res.requestId,
          members: res.members,
          roles: res.roles,
          spec: res.spec,
          firstText: res.firstText,
        });
      }
      await releaseSlot(taskId); // 任务已计入 doing，释放预留
      log('confirmed', { taskId, groupId: res.groupId, requestId: res.requestId });
      return 'done';
    } catch (err) {
      onFailure(err);
      const kind = classifyHostError(err);
      const code = errorCode(err);
      if (kind === 'task') {
        await releaseSlot(taskId); // 群已消失/取消/规格冲突：释放席位，任务保持 todo 交人工
        log('task-error', { taskId, phase: res.phase, code, message: String((err && err.message) || err) });
        return 'task-drop';
      }
      // 缺陷 3 边界：ensure 一旦结果不明（unconfirmed 或未知错误），群就可能已存在；
      // 标记 ensureAmbiguous 并落盘，此后任何 unavailable 都无法证明「首次未建群」。
      if (code !== 'mini-board/unavailable') {
        try {
          await updateReservation(taskId, { ensureAmbiguous: true });
        } catch (persistErr) {
          // creating is also considered ambiguous when loaded after a restart.
          res.ensureAmbiguous = true;
          log('host-error', { taskId, phase: res.phase, message: String(persistErr?.message ?? persistErr) });
        }
      }
      // 缺陷 3：仅当「ensure 从未结果不明 且 无 groupId 且 本次明确 unavailable（确定未提交）」
      // 才释放席位安全；否则保留原键预留、立即结束本轮并退避，严禁丢席或同轮重入。
      if (code === 'mini-board/unavailable' && !res.groupId && !res.ensureAmbiguous) {
        await releaseSlot(taskId);
        log('host-error', { taskId, phase: res.phase, code, message: String((err && err.message) || err), released: true });
        return 'host-drop';
      }
      if (kind === 'unconfirmed') {
        log('unconfirmed', { taskId, phase: res.phase, message: String((err && err.message) || err) });
      } else {
        log('host-error', { taskId, phase: res.phase, code, message: String((err && err.message) || err) });
      }
      return 'kept'; // 保留预留待原键对账，严禁盲目重建
    }
  }

  // ---------- 在途单对账收尾（无论当前是否 crazy：在途单按原任务、原键收尾） ----------
  async function reconcileReservation(taskId) {
    if (!reservations.has(taskId)) return 'gone';
    if (activeDrives.has(taskId)) return 'in-flight';
    return (await driveReservation(taskId)).outcome;
  }

  // ---------- 单任务准入（占位 → 驱动链：建群 + 首发 + 推进看板） ----------
  async function admitTask(task, index, tasks) {
    const taskId = String(task.id);
    if (reservations.has(taskId)) {
      log('skip', { taskId, reason: 'already-reserved: 同单去重' });
      return 'task-skip';
    }
    if (!host) {
      log('host-error', { taskId, code: 'host-unavailable', message: '未注入宿主桥接' });
      return 'host-error';
    }
    let storeRecord = null;
    if (lastAssigneeStore) {
      try { storeRecord = lastAssigneeStore.read(); } catch (err) { storeRecord = null; }
    }
    const resolved = resolveTaskRoles(task, index, storeRecord, tasks);
    if (!resolved.ok) {
      log('skip', { taskId, reason: resolved.reason });
      return 'task-skip'; // 跳过该单、保持 todo、记录明确原因
    }
    const spec = {
      taskId,
      name: buildGroupName(task),
      memberIds: resolved.memberIds,
      adminId: resolved.adminId,
      notice: buildNotice(task, resolved),
    };
    const firstText = buildFirstMessage(task, resolved);
    const members = resolved.members.map((b) => ({ id: b.id, name: b.name }));
    // 缺陷 1：共享门禁原子占位（锁内重读+重验+容量+持久化预留），宿主调用在锁外。
    const gate = await acquireSlot(task, { spec, firstText, members, roles: resolved.roles });
    if (!gate.ok) {
      if (gate.capacity) {
        log('capacity', { taskId, reason: gate.reason });
        return 'capacity';
      }
      log('skip', { taskId, reason: gate.reason });
      return 'task-skip';
    }
    // 驱动链（ensure + 首发 + 推进 + 释放）；phase='reserved' 且已退出 crazy → 自动释放。
    const { outcome } = await driveReservation(taskId);
    if (outcome === 'done') return 'confirmed';
    if (outcome === 'task-drop') return 'task-skip';
    if (outcome === 'crazy-release') return 'stopped';
    return 'round-error'; // kept / host-drop：整轮退避
  }

  async function createManualGroup(task, data) {
    const gate = await acquireSlot(task, { ...data, source: 'manual' });
    const saved = gate.reservation;
    const retry = !gate.ok && saved?.source === 'manual'
      && saved.firstText === data.firstText && JSON.stringify(saved.spec) === JSON.stringify(data.spec);
    if (!gate.ok && !retry) {
      const conflict = gate.capacity || /^(already-reserved|not-admissible)/.test(gate.reason);
      if (conflict) wake();
      throw Object.assign(new Error(gate.reason), { code: conflict ? 'mini-board/conflict' : 'mini-board/unavailable' });
    }
    const { outcome, error } = await driveReservation(saved.taskId);
    if (outcome === 'done') return;
    if ((outcome === 'kept' || outcome === 'host-drop') && nowFn() >= backoffUntil) scheduleBackoff();
    if (errorCode(error).startsWith('mini-board/')) throw error;
    throw Object.assign(new Error(error?.message ?? '宿主未确认建群或首发', { cause: error }), {
      code: 'mini-board/unconfirmed',
    });
  }

  // ---------- 主循环 ----------
  async function dispatchRound() {
    // 0) 缺陷 1 边界：预留存储首次加载收进共享门禁；read() 失败则本轮严禁准入任何
    //    新任务，按存储级错误退避，下轮重新尝试加载直到成功（绝不带病准入）。
    const loaded = await loadPersistedReservations();
    if (!loaded) {
      log('host-error', { code: 'reservation-store-unavailable', message: '预留存储读取失败，本轮禁止准入' });
      scheduleBackoff();
      return { admitted: 0, reason: 'reservation-store-unavailable' };
    }

    // 1) 在途单对账收尾（无论当前是否 crazy：在途单按原任务、原键收尾）。
    let reconcileHostError = false;
    for (const taskId of [...reservations.keys()]) {
      const outcome = await reconcileReservation(taskId);
      if (outcome === 'kept' || outcome === 'host-drop') reconcileHostError = true;
    }

    // 退避结算：有宿主级错误（含对账）→ 按退避调度下次重试；否则清零。
    const settle = (hasHostError) => { if (hasHostError) scheduleBackoff(); else resetBackoff(); };

    // 缺陷 3 边界：宿主级对账失败时立即结束本轮——不再准入新任务、不重入该单，仅退避续约。
    if (reconcileHostError) {
      settle(true);
      return { admitted: 0, reason: 'reconcile-error' };
    }

    // 2) 新单准入必须疯狂态。
    const human = readHuman();
    if (human.mode !== 'crazy') {
      log('idle', { reason: 'not-crazy', mode: human.mode, problem: human.problem || null });
      // 缺陷 3：即使退出 crazy，只要对账仍有宿主级失败，必须继续按退避安排下次重试。
      settle(reconcileHostError);
      return { admitted: 0, reason: 'not-crazy', mode: human.mode };
    }
    if (!listTasks) {
      log('host-error', { code: 'list-tasks-missing', message: '未注入 listTasks' });
      settle(reconcileHostError);
      return { admitted: 0, reason: 'list-tasks-missing' };
    }

    // 3) FIFO 候选：todo 且无真实群。
    let tasks;
    try {
      tasks = listTasks();
      if (!Array.isArray(tasks)) tasks = [];
    } catch (err) {
      log('host-error', { code: 'list-tasks-failed', message: String((err && err.message) || err) });
      settle(reconcileHostError);
      return { admitted: 0, reason: 'list-tasks-failed' };
    }
    const candidates = fifoSort(tasks.filter((t) => t && typeof t === 'object' && t.status === 'todo' && !hasRealGroup(t)));
    if (candidates.length === 0) {
      log('idle', { reason: 'no-candidates', doing: tasks.filter((t) => t && t.status === 'doing').length });
      settle(reconcileHostError);
      return { admitted: 0, reason: 'no-candidates' };
    }

    // 4) 缺陷 4：每轮 await 一次权威名册（可能是 Promise），供全部候选解析共用。
    const index = await buildIndex();

    // 5) 保留本轮 FIFO 顺序，每次解析前重读任务及历史。已确认开工的任务
    //    可供后续候选回退，已离队的候选跳过；acquireSlot 锁内仍会重验容量。
    let admitted = 0;
    let roundError = false;
    for (const { id } of candidates) {
      if (!isCrazyNow()) {
        log('stop', { reason: 'exited-crazy', taskId: id });
        break;
      }
      let latest;
      try {
        latest = listTasks();
        if (!Array.isArray(latest)) throw new TypeError('listTasks 必须返回任务数组');
      } catch (err) {
        log('host-error', { code: 'list-tasks-failed', message: String((err && err.message) || err) });
        roundError = true;
        break;
      }
      const task = latest.find((t) => t && String(t.id) === String(id));
      if (!task || task.status !== 'todo' || hasRealGroup(task)) continue;
      const outcome = await admitTask(task, index, latest);
      if (outcome === 'confirmed') admitted += 1;
      else if (outcome === 'capacity') break; // 容量已满（acquireSlot 已记 capacity 事件）
      else if (outcome === 'round-error' || outcome === 'host-error') { roundError = true; break; } // 整轮退避
      else if (outcome === 'stopped') break;
      // task-skip：跳过该单，继续检查下一单。
    }

    settle(reconcileHostError || roundError);
    return { admitted, reason: roundError ? 'round-error' : 'ok' };
  }

  function scheduleBackoff() {
    backoffAttempts += 1;
    backoffMs = Math.min(backoffBaseMs * Math.pow(2, backoffAttempts - 1), backoffMaxMs);
    backoffUntil = nowFn() + backoffMs; // 缺陷 3：退避截止时间，期内 wake/runOnce 一律拦截
    log('backoff', { backoffMs, attempt: backoffAttempts, backoffUntil });
    if (closed) return;
    if (scheduledTimer) { clearTimeout(scheduledTimer); scheduledTimer = null; }
    scheduledTimer = scheduleFn(() => {
      scheduledTimer = null;
      wake();
    }, backoffMs);
  }

  function resetBackoff() {
    backoffAttempts = 0;
    backoffMs = 0;
    backoffUntil = 0;
    if (scheduledTimer) { clearTimeout(scheduledTimer); scheduledTimer = null; }
  }

  async function runOnce() {
    if (closed) return { skipped: 'closed' };
    // 缺陷 3：退避期内任何 runOnce 都不得提前重打宿主（到期由定时唤醒接管）。
    if (backoffUntil > 0 && nowFn() < backoffUntil) return { skipped: 'backoff' };
    if (running) { wakePending = true; return { skipped: 'running' }; }
    running = true;
    try {
      return await dispatchRound();
    } catch (err) {
      // 缺陷 1 边界：任何意外抛出（如预留存储写异常穿透）都按轮级错误处理——记录并
      // 退避，绝不用 reject 向外抛，杜绝未捕获 Promise rejection。
      log('host-error', { code: 'round-throw', message: String((err && err.message) || err) });
      scheduleBackoff();
      return { admitted: 0, reason: 'round-error', error: String((err && err.message) || err) };
    } finally {
      running = false;
      if (wakePending && !closed) {
        wakePending = false;
        void runOnce().catch(() => {}); // 合并唤醒：补跑一轮并捕获所有拒绝
      }
    }
  }

  /** 可合并唤醒：运行中只记一个待办；空闲时立即发起一轮。退避期内不提前触发。 */
  function wake() {
    if (closed) return;
    if (backoffUntil > 0 && nowFn() < backoffUntil) return; // 缺陷 3：退避未到期不打宿主
    if (running) { wakePending = true; return; }
    void runOnce().catch(() => {}); // 缺陷 1 边界：wake 内部捕获所有异步拒绝
  }

  function close() {
    closed = true;
    wakePending = false;
    if (scheduledTimer) { clearTimeout(scheduledTimer); scheduledTimer = null; }
  }

  return {
    wake,
    runOnce,
    close,
    acquireSlot,
    releaseSlot,
    withBoardGate,
    createManualGroup,
    getReservations: () => [...reservations.values()],
    getBackoffMs: () => backoffMs,
    isClosed: () => closed,
  };
}
