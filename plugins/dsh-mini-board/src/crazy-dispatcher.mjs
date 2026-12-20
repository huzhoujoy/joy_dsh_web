/**
 * 疯狂态看板任务自动补位调度器（t_50332908 阶段二 A，纯模块零强耦合）。
 *
 * 契约（antigravity/codex 签批，2026-12-14）：
 *  - 一切外部能力依赖注入：任务列表 / 名册 / 上次分配存储 / 宿主建群与首发 /
 *    状态重读 / 看板推进，全部从 options 注入，本模块不 import 任何在途文件
 *    （只读复用 src/last-assignee.mjs 的纯函数；2026-12-16 t_39732d30 起另
 *    引入 src/store.mjs 的 6 角色常量——纯常量、无宿主文件依赖、无副作用）；
 *  - 可合并唤醒（coalesced wakeup）：runOnce 期间再次 wake 只记一个待办，
 *    当前轮结束后合并补跑一轮；宿主级错误按指数退避（5s 起、上限 60s）定时唤醒；
 *  - 每次调用宿主前实时重读 humanStatus：退出 crazy 立刻停止新单准入；
 *    在途单（已预留席位）仍按原任务、原键对账收尾，绝不丢弃；
 *  - FIFO 选单：createdAt 升序，相同按 id 升序，无有效 createdAt 的旧单排末尾；
 *  - 容量门禁（t_55651bd9 新契约）：仅【疯狂】自动调度新单准入时检查一次——
 *    doing 数 + 未计入 doing 的活跃自动预留 < 3（maxConcurrent 可调，>= 3 停止
 *    自动调度）；所有手动路径（手动建群 / 拖列 / 直建 / 重开 / confirmedGroup
 *    回写）全面豁免容量限制（允许超过 3），仅保留同单去重与状态合法性校验；
 *    存量 doing 已超上限时暂停自动准入，随看板自然收敛恢复；
 *    防雪崩红线（2026-12-15 雪崩事故）：已建群或确认不确定的隔离自动预留
 *    （groupId 存在 / sending / ensureAmbiguous / unconfirmed 隔离）绝不释放
 *    自动并发占位，且触发熔断停止全部自动准入并显式告警（宁可停调告警，绝不
 *    无限拉新群雪崩）；仅确证未建群、未发消息的隔离失败才可释放自动并发占位；
 *    手动操作完全豁免容量与熔断；
 *  - 角色解析：任务显式角色优先（Owner 可沿用 assignee）；空角色先取后端
 *    last-assignee-store，再按 last-assignee.mjs 规则从已分配历史回退
 *    （排除当前候选和排队中的 todo 任务）；显式人选失效/同名歧义，或回退后
 *    仍有角色无任何可用配置 → 跳过该单、保持 todo、记录明确原因（零假默认值）；
 *  - 群成员校验：有效 Owner（群主）+ 2-12 个互不相同的可入群 Bot（与宿主
 *    checkMembers / checkNoPrivate 同口径：private Bot 不可入群）；
 *  - 故障分级（t_55651bd9 单任务隔离）：任务级错误（mini-board/invalid、
 *    conflict、room-gone、cancelled）跳过该单检查下一单；单任务失败
 *    （unconfirmed / 未知 / unavailable 等）按任务维度指数退避（nextRetryAt
 *    落盘），不再中止整轮，其余候选继续扫描；连续失败达到
 *    quarantineAfterFailures（默认 3）先持久化隔离状态 / 错误码 / 原建群首发键；
 *    已建群/确认不确定的隔离绝不释放自动并发占位并触发熔断停调自动准入
 *    （见防雪崩红线）；手动接管此类预留时以 circuitBreakHold 持久保持熔断，
 *    直至同键确认、看板回写并释放预留，仅确证未建群/未发消息的隔离才释放自动并发占位
 *    （同单仍去重，恢复只走原键——手动接管）；仅当预留存储
 *    不可读写或宿主明确整体不可用（mini-board/host-unavailable）才整轮退避并
 *    阻止新准入；unconfirmed / 未知结果保留席位预留，下轮用原键（同 spec / 同
 *    requestId 同文）对账重试，严禁盲目重建或生成替代群 ID；迟到结果须校验
 *    尝试标识（attemptId），陈旧回调不得覆盖新尝试状态。
 *
 * 宿主桥接错误约定：host 函数 reject 的 Error 带 .code（契约错误码字符串）。
 * @module crazy-dispatcher
 */
import { normalizeAssigneeRoleList, extractLastAssigneeFromTasks } from './last-assignee.mjs';
// 6 角色常量唯一真源（t_39732d30）：store.mjs 为纯模块（仅函数/常量定义，
// import 无副作用），不违反本模块「不 import 在途文件」纪律。
import { ROLE_KEYS, ROLE_LABELS } from './store.mjs';
// W78：群名/公告长度收口——room-limit.mjs 为纯函数模块（仅常量与纯函数，
// import 无副作用），与 store.mjs 同纪律，不违反「不 import 在途文件」。
import { clampGroupName, clampNotice, clampRoomSpec } from './room-limit.mjs';

/** 6 角色空位记录（t_39732d30）：每次返回新对象，避免共享引用被意外修改。 */
function emptyRoles() {
  return { owner: [], pm: [], tl: [], rd: [], qa: [], uat: [] };
}

/** 任务级错误：跳过该单，继续检查下一单。 */
export const HOST_TASK_ERROR_CODES = ['mini-board/invalid', 'mini-board/conflict', 'mini-board/room-gone', 'mini-board/cancelled'];
/** 宿主级错误：整轮指数退避（unconfirmed 另须保留预留待原键对账）。 */
export const HOST_ROUND_ERROR_CODES = ['mini-board/unavailable', 'mini-board/unconfirmed'];
/** t_55651bd9：宿主桥接未注入 = 宿主明确整体不可用，整轮退避并阻止新准入（区别于单任务 unavailable）。 */
export const HOST_UNAVAILABLE_CODE = 'mini-board/host-unavailable';
/** 容量门禁默认上限（t_55651bd9：自动准入「doing + 活跃自动预留 < 3」契约；手动路径全面豁免）。 */
export const DEFAULT_MAX_CONCURRENT = 3;
/** t_55651bd9：单任务连续失败隔离阈值默认值（隔离后释放自动并发占位，不再阻塞整轮）。 */
export const DEFAULT_QUARANTINE_AFTER_FAILURES = 3;
/**
 * 手动建群首轮 kept 等待上限（2026-12-17 误报修复收尾）：等待后台重试收敛必须有
 * 有界时限——超时按终态抛原语义错误（后台同键重试仍由 scheduleRetryWake 继续，
 * 手动重新创建仍可原键接管），绝不无限等待挂住 HTTP 请求。可经 options 注入（测试用）。
 */
export const DEFAULT_MANUAL_GROUP_WAIT_MS = 120_000;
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
  // W78：折叠空白 + 截断 60（宿主 roomNameText 同口径）；空名显式抛错。
  return clampGroupName('任务 ' + id + ' · ' + title);
}

/** 默认群公告（与 ui.mjs buildTaskNotice 同口径的严格四行；接线时可注入覆盖）。 */
export function defaultNotice(task) {
  const t = task && typeof task === 'object' ? task : {};
  const id = String(t.id == null ? '' : t.id);
  const title = String(t.title == null ? '' : t.title);
  const description = String(t.description == null ? '' : t.description).trim();
  // W78：长 description 必超宿主公告上限（2000）——截断并附说明；短公告原样。
  return clampNotice([
    '- 任务 ID：' + id,
    '- 标题：' + title,
    '- 任务详情：' + (description === '' ? '（无）' : description),
    '- 协作要求：全员围绕本任务推进，完成后同步更新看板状态。',
  ].join('\n'));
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
  // 派单摘要按 ROLE_LABELS 顺序输出 6 角色、空位 -（t_39732d30）。
  // roleNames 为 6 角色单一出口；兼容旧形态 resolved（仅三平铺字段）时
  // 缺失角色按空位处理，绝不伪造。
  const roleNames = resolved.roleNames && typeof resolved.roleNames === 'object'
    ? resolved.roleNames
    : { owner: resolved.ownerNames, rd: resolved.rdNames, qa: resolved.qaNames };
  const parts = ROLE_KEYS.map(function(key) {
    const names = Array.isArray(roleNames[key]) ? roleNames[key] : [];
    return ROLE_LABELS[key] + '：' + (names.length > 0 ? names.join('、') : '-');
  });
  lines.push('参与：' + parts.join('；'));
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
 * @param {number|function} [options.maxConcurrent=3] 容量门禁上限（t_55651bd9：仅约束自动准入）。
 *   t_e1f64b57：支持函数形态——每次容量判定现取最新配置值（设置可热更，锁内即最新）；
 *   数值形态保持向后兼容（创建期固化）。
 * @param {function} [options.isAdmissionOpen] t_e1f64b57：自动准入闸门（设置损坏等
 *   场景由 index 注入 false）；缺省恒开。仅约束自动准入，手动路径全面豁免
 *   （硬契约：配置损坏不得拦手动建群）。
 * @param {number} [options.quarantineAfterFailures=3] t_55651bd9：单任务连续失败隔离阈值
 * @param {number} [options.manualGroupWaitMs=120000] 手动建群首轮 kept 等待自动重试收敛的
 *   有界上限（2026-12-17）；超时抛原语义错误，后台同键重试继续，绝不无限等待
 * @param {number} [options.minMembers=2] / [options.maxMembers=12] 群成员数校验区间
 * @param {number} [options.backoffBaseMs=5000] / [options.backoffMaxMs=60000] 指数退避区间
 *   （t_55651bd9：同区间复用为单任务重试退避，经 nextRetryAt 落盘）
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
  // t_e1f64b57：并发上限支持函数形态——每次容量判定现取最新值（acquireSlot 在准入
  // 锁内调用，即读最新配置）；数值形态保持向后兼容（创建期固化）。非法值回落默认
  // （与其他选项同口径）。
  const maxConcurrentFn = typeof opts.maxConcurrent === 'function'
    ? opts.maxConcurrent
    : (Number.isFinite(opts.maxConcurrent) && opts.maxConcurrent > 0
      ? () => opts.maxConcurrent
      : () => DEFAULT_MAX_CONCURRENT);
  // t_e1f64b57：自动准入闸门（index 注入 settings 完好性检查；缺省恒开）。仅约束
  // 自动准入——手动路径豁免是硬契约：配置损坏不得拦手动建群。
  const isAdmissionOpen = typeof opts.isAdmissionOpen === 'function' ? opts.isAdmissionOpen : () => true;
  const minMembers = Number.isFinite(opts.minMembers) && opts.minMembers > 0 ? opts.minMembers : MIN_GROUP_MEMBERS;
  const maxMembers = Number.isFinite(opts.maxMembers) && opts.maxMembers > 0 ? opts.maxMembers : MAX_GROUP_MEMBERS;
  const backoffBaseMs = Number.isFinite(opts.backoffBaseMs) && opts.backoffBaseMs > 0 ? opts.backoffBaseMs : 5000;
  const backoffMaxMs = Number.isFinite(opts.backoffMaxMs) && opts.backoffMaxMs > 0 ? opts.backoffMaxMs : 60000;
  // t_55651bd9：单任务隔离阈值（连续失败次数；隔离后释放自动并发占位，不再阻塞整轮）。
  const quarantineAfterFailures = Number.isFinite(opts.quarantineAfterFailures) && opts.quarantineAfterFailures >= 1
    ? Math.floor(opts.quarantineAfterFailures) : DEFAULT_QUARANTINE_AFTER_FAILURES;
  // 手动建群等待上限（毫秒）：有限正整数，非法值回落默认（与其他选项同口径）。
  const manualGroupWaitMs = Number.isFinite(opts.manualGroupWaitMs) && opts.manualGroupWaitMs > 0
    ? Math.floor(opts.manualGroupWaitMs) : DEFAULT_MANUAL_GROUP_WAIT_MS;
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
  // t_55651bd9：尝试标识（陈旧回调防护）。每次驱动获得唯一 attemptId；手动接管
  // 隔离预留后，旧尝试的回写 / 释放 / 隔离回调按 attemptId 校验丢弃。
  let attemptSeq = 0;
  function newAttemptId() {
    attemptSeq += 1;
    return nowFn() + ':' + attemptSeq;
  }
  /** 尝试标识仍为当前（预留未被接管 / 新驱动替换）。 */
  function isCurrentAttempt(taskId, attemptId) {
    const current = reservations.get(String(taskId));
    return Boolean(current) && current.attemptId === attemptId;
  }

  /** 缺陷 1：共享门禁互斥——串行执行 fn，保证「重读+重验+容量+占位」原子化。 */
  function withGate(fn) {
    const result = gateChain.then(() => fn());
    gateChain = result.then(() => {}, () => {}); // 链上吞错，保证后续仍能入链
    return result;
  }

  // t_55651bd9：日志白名单——事件只携带诊断字段；首发正文 / 群规格 / 成员明细等
  // 一律不进日志与事件回调（纵深防御：即便未来日志调用点误传正文）。
  const LOG_SAFE_KEYS = new Set([
    'type', 'at', 'taskId', 'code', 'phase', 'reason', 'source', 'mode', 'problem',
    'attempts', 'nextRetryAt', 'quarantined', 'circuitBreakHold', 'ensureAmbiguous', 'groupId', 'requestId',
    'outcome', 'backoffMs', 'attempt', 'backoffUntil', 'count', 'doing', 'reserved',
    'admitted', 'rolledBack', 'released',
  ]);
  function safeDetail(detail) {
    if (detail == null || typeof detail !== 'object') return null;
    const out = {};
    for (const key of Object.keys(detail)) {
      if (!LOG_SAFE_KEYS.has(key)) continue;
      const value = detail[key];
      if (typeof value === 'string') {
        out[key] = key === 'reason' ? value.split(/[:\s]/, 1)[0] : value.slice(0, 200);
      } else if (typeof value === 'number' || typeof value === 'boolean') {
        out[key] = value;
      }
    }
    return out;
  }

  function log(type, detail) {
    const safe = safeDetail(detail);
    const event = { type, at: nowFn(), ...(safe && typeof safe === 'object' ? safe : {}) };
    if (onEvent) { try { onEvent(event); } catch (err) { /* noop */ } }
    const fn = type === 'skip' || type === 'task-error' || type === 'host-error' || type === 'unconfirmed' || type === 'backoff'
      || type === 'quarantined' || type === 'stale-attempt' || type === 'stale-release-skipped' || type === 'circuit-break'
      ? (typeof logger.warn === 'function' ? logger.warn : null)
      : (typeof logger.info === 'function' ? logger.info : (typeof logger.log === 'function' ? logger.log : null));
    if (fn) { try { fn.call(logger, '[crazy-dispatcher] %s %s', type, safe == null ? '' : JSON.stringify(safe)); } catch (err) { /* noop */ } }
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
      roles: raw.roles && typeof raw.roles === 'object' ? raw.roles : emptyRoles(),
      phase,
      groupId: typeof raw.groupId === 'string' && raw.groupId !== '' ? raw.groupId : null,
      requestId: typeof raw.requestId === 'string' && raw.requestId !== '' ? raw.requestId : null,
      startedAt: raw.startedAt != null ? raw.startedAt : nowFn(),
      source: raw.source === 'manual' ? 'manual' : 'automatic',
      // 缺陷 3 边界：ensure 是否曾出现「结果不明」（unconfirmed/未知）。一旦为真，
      // 后续任何 unavailable 都无法证明「首次未建群」，绝不得再释放席位。
      ensureAmbiguous,
      // t_55651bd9 单任务隔离字段：旧格式记录缺失时取默认值（attempts=0、未隔离、
      // 无重试期限）——升级加载后先获得一次自然对账机会。
      attempts: Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
      nextRetryAt: Number.isFinite(raw.nextRetryAt) && raw.nextRetryAt > 0 ? raw.nextRetryAt : 0,
      quarantined: raw.quarantined === true,
      quarantine: raw.quarantine && typeof raw.quarantine === 'object' ? raw.quarantine : null,
      // 防雪崩熔断保持标记：手动接管原触发熔断的自动隔离预留时置位并跨重启保留；
      // 随预留释放（删除）自然消失。旧格式记录缺失 → false。
      circuitBreakHold: raw.circuitBreakHold === true,
      attemptId: typeof raw.attemptId === 'string' && raw.attemptId !== '' ? raw.attemptId : null,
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

  /** 更新单条预留的易变字段并落盘（phase/groupId/requestId/attempts 推进）。
   *  t_55651bd9：expectedAttemptId 给定时必须与预留当前尝试标识在锁内一致，
   *  不符抛 mini-board/stale-attempt——陈旧回调不得覆盖新尝试的状态。 */
  function updateReservation(taskId, patch, expectedAttemptId) {
    return withGate(async () => {
      const key = String(taskId);
      const previous = reservations.get(key);
      if (!previous) throw new Error('In-flight group reservation is missing');
      if (expectedAttemptId !== undefined && previous.attemptId !== expectedAttemptId) {
        throw Object.assign(new Error('stale attempt: reservation superseded by a newer drive'), { code: 'mini-board/stale-attempt' });
      }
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

  // t_440e5858：按项目类别打散。并发席位有限时，优先准入「当前 doing + 在途自动预留
  // + 本轮已准入」尚未占用的类别，尽量不让多个并发任务撞同一代码项目；同类别内部
  // 保持 FIFO。占用集合在每个席位准入前按最新任务面重算，而非整轮开始时静态排序一次。
  function categoryOf(task) {
    return String(task?.category || '');
  }

  /** 计算当前已被占用的类别集合：doing 任务 + 在途自动预留（非 manual、未隔离）类别。 */
  function occupiedCategories(tasks, reservations) {
    const list = Array.isArray(tasks) ? tasks : [];
    const occupied = new Set();
    for (const t of list) {
      if (t && t.status === 'doing') occupied.add(categoryOf(t));
    }
    for (const r of Array.isArray(reservations) ? reservations : []) {
      if (!r || r.source === 'manual' || r.quarantined === true) continue;
      const t = list.find((x) => x && String(x.id) === String(r.taskId));
      if (t) occupied.add(categoryOf(t));
    }
    return occupied;
  }

  /**
   * 从 FIFO 序候选中挑下一个准入席位：未占用类别优先，同类内保持传入 FIFO 顺序；
   * 全部类别都已占用时退回 FIFO 第一个。候选为空返回 null。
   */
  function pickNextCandidate(candidates, occupied) {
    const list = Array.isArray(candidates) ? candidates : [];
    const free = list.find((c) => !occupied.has(categoryOf(c)));
    return free || list[0] || null;
  }

  // ---------- 单任务角色解析 ----------
  /**
   * 2026-12-16（t_39732d30）：角色循环扩为 ROLE_KEYS 6 角色——owner 仍必填，
   * 其余 5 角色（pm/tl/rd/qa/uat）尽力而为不阻断；DEFAULT_ROLE_BOTS 绝不进入
   * 本函数的回退链（显式角色 → last-assignee store → 历史任务提取三级原样保留，
   * 存量旧任务绝不因默认 Bot 被自动补位建群）。
   * @returns {{ok: true, ownerBot, adminId, memberIds, members, ownerNames, rdNames, qaNames, roleNames, roles}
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

    const resolvedRoles = emptyRoles();
    const resolvedBots = emptyRoles();

    for (const role of ROLE_KEYS) {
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
      // 缺陷 4（t_39732d30 扩 6）：除 Owner 外 5 角色（pm/tl/rd/qa/uat）非必填——
      // 仅 Owner 必须有可用配置；其余角色解析为空时留空继续，最终由「有效 Owner +
      // 2-12 个可入群 Bot」的成员数校验把关。
      if (candidates.length === 0) {
        if (role === 'owner') {
          return { ok: false, reason: 'role-owner-unresolved: 显式为空且记忆/历史全失配，无可用配置' };
        }
        continue; // 非 Owner 角色留空，不阻断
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

    // 成员 = 6 角色去重（宿主语义：admin 必须也是成员；t_39732d30 扩 6）。
    const memberBots = [];
    const seenIds = new Set();
    for (const bot of ROLE_KEYS.flatMap((key) => resolvedBots[key])) {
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

    // roleNames / roles 均为 6 角色映射（t_39732d30）；ownerNames/rdNames/qaNames
    // 是升级前的平铺字段，保留兼容既有消费方，新代码一律用 6 角色字段。
    const resolvedRoleNames = {
      owner: resolvedRoles.owner,
      pm: resolvedRoles.pm,
      tl: resolvedRoles.tl,
      rd: resolvedRoles.rd,
      qa: resolvedRoles.qa,
      uat: resolvedRoles.uat,
    };
    return {
      ok: true,
      ownerBot,
      adminId: ownerBot.id,
      members: memberBots,
      memberIds: memberBots.map((b) => b.id),
      ownerNames: resolvedRoles.owner,
      rdNames: resolvedRoles.rd,
      qaNames: resolvedRoles.qa,
      roleNames: resolvedRoleNames,
      roles: resolvedRoleNames,
    };
  }

  // ---------- 容量门禁（t_55651bd9 新契约 + 防雪崩熔断） ----------
  // 仅自动准入检查：doing 数 + 「未计入 doing 的活跃自动预留」< maxConcurrent
  // （>= maxConcurrent 即停止自动调度）。手动预留不占自动席位；
  // 预留若对应任务已是 doing（mark 成功但释放前崩溃的极窄窗口）不重复计数。
  // 防雪崩红线（2026-12-15 雪崩事故）：已建群或确认不确定的隔离自动预留
  // （groupId 存在 / sending / ensureAmbiguous / unconfirmed 隔离）说明宿主确认
  // 链路异常——此类预留绝不释放自动并发占位，且直接熔断停止全部自动准入并
  // 显式告警（宁可停调告警，绝不允许无限拉新群雪崩）；仅确证未建群、未发消息
  // 的隔离失败可释放自动并发占位。手动操作完全豁免容量与熔断；手动接管原触发
  // 熔断的预留时以 circuitBreakHold 持久保持熔断，直至同键确认、看板回写并释放
  // 预留——接管本身绝不提前解除熔断（防接管竞态在首发未确认时放行自动新单）。
  function isQuarantineGroupCreatedOrUncertain(r) {
    return Boolean(r.groupId)
      || r.phase === 'sending'
      || r.ensureAmbiguous === true
      || (r.quarantine && typeof r.quarantine === 'object' && r.quarantine.code === 'mini-board/unconfirmed');
  }
  function requiresGroupReconciliation(reservation) {
    return reservation.circuitBreakHold === true || isQuarantineGroupCreatedOrUncertain(reservation);
  }

  function capacity(tasks) {
    const taskList = Array.isArray(tasks) ? tasks : [];
    // t_e1f64b57：每次调用现取上限（acquireSlot 在准入锁内调用 → 锁内即最新配置）。
    const maxConcurrent = maxConcurrentFn();
    const doing = taskList.filter((t) => t && t.status === 'doing').length;
    if (doing > maxConcurrent) {
      return { admit: false, doing, reserved: 0, reason: 'doing-above-cap: ' + doing + ' > ' + maxConcurrent + '（暂停自动准入，自然收敛）' };
    }
    // 防雪崩熔断：存在「已建群/确认不确定」的隔离自动预留 → 停止全部自动准入。
    // circuitBreakHold（手动接管保持标记）未释放期间同样保持熔断——同键首发确认、
    // 看板回写并 releaseSlot 删除预留之前，熔断绝不因 source 改为 manual 而解除。
    const circuitBreak = [...reservations.values()].find((r) =>
      r.circuitBreakHold === true
      || (r.source !== 'manual' && r.quarantined === true && isQuarantineGroupCreatedOrUncertain(r)));
    if (circuitBreak) {
      log('circuit-break', {
        taskId: circuitBreak.taskId,
        code: (circuitBreak.quarantine && circuitBreak.quarantine.code) || 'quarantine',
        phase: circuitBreak.phase,
        groupId: circuitBreak.groupId,
        circuitBreakHold: circuitBreak.circuitBreakHold === true,
        message: '存在已建群/确认不确定的隔离自动预留（或手动接管熔断保持中），停止全部自动准入，待同键确认完成或人工处置',
      });
      return { admit: false, doing, reserved: 1, reason: 'quarantine-circuit-break: 存在已建群/确认不确定的隔离自动预留（' + circuitBreak.taskId + '），停止自动准入，待人工处置' };
    }
    const activeAutoReserved = [...reservations.values()].filter((r) => {
      if (r.source === 'manual') return false; // 手动建群不占自动并发席位
      if (r.quarantined === true) return false; // 仅确证未建群/未发消息的隔离才释放自动并发占位（已建群/不确定者上方已熔断）
      const t = taskList.find((x) => x && String(x.id) === String(r.taskId));
      return !(t && t.status === 'doing');
    }).length;
    // 不变量（仅自动）：doing + 活跃自动预留（未计入 doing）+ 本次新预留 <= maxConcurrent
    if (doing + activeAutoReserved >= maxConcurrent) {
      return { admit: false, doing, reserved: activeAutoReserved, reason: 'at-cap: doing ' + doing + ' + 活跃自动预留 ' + activeAutoReserved + ' >= ' + maxConcurrent };
    }
    return { admit: true, doing, reserved: activeAutoReserved, reason: '' };
  }

  // A board write may acquire this gate after its room lock. The callback only
  // loads reservations and changes local state. Host calls stay outside it.
  // t_55651bd9 新契约：容量门禁整体移出看板门禁——所有手动路径（拖列 / 直建 /
  // 重开 / confirmedGroup 回写）豁免容量限制（允许超过 maxConcurrent），自动并发
  // 只在 acquireSlot 准入时检查一次。仅保留同单去重：任务存在在途（含已隔离）预留
  // 时拦截非 consume 的写 doing；预留存储不可读时去重校验同样 fail-closed
  //（这是防重复建群的完整性校验，不是容量限制）。
  function withBoardGate(write, { mayEnterDoing = false } = {}) {
    return withGate(async () => {
      const loaded = !mayEnterDoing || await loadReservationsRaw();
      return write(({ taskId, consumeReservation = false } = {}) => {
        if (!isCrazyNow()) return;
        if (!loaded) {
          throw Object.assign(new Error('预留存储不可用，无法校验同单去重'), { code: 'mini-board/unavailable' });
        }
        if (!consumeReservation && taskId != null && reservations.has(String(taskId))) {
          throw Object.assign(new Error('该任务已有在途建群，等待首发确认'), { code: 'mini-board/conflict' });
        }
      });
    });
  }

  // ---------- 缺陷 1：共享门禁 acquireSlot / releaseSlot ----------
  // 锁内：重读最新任务 → 重验候选仍为 todo 且无真实群且未被预留 →（仅自动）容量
  // 校验 → 原子写入持久化预留（phase='reserved'）→ 释放锁。宿主调用（ensure/首发）
  // 在锁外。t_55651bd9：容量校验仅自动准入；手动建群全面豁免。已隔离预留可被手动
  // 接管恢复（保留原建群/首发键），同单始终去重。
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
      if (fresh.status === 'plan' || hasRealGroup(fresh) || (data.source !== 'manual' && fresh.status !== 'todo')) {
        return { ok: false, reason: 'not-admissible: plan 缓存区任务不可准入，或已绑定真实群' };
      }
      const existing = reservations.get(wantedId);
      if (existing) {
        // t_55651bd9：手动接管已隔离预留（恢复只走原键）——保留原建群/首发键
        //（groupId/requestId），清隔离、重置计数、换发新尝试标识；已有 groupId 则
        // 直接 'sending' 同键对账回写，否则回 'reserved' 重新 ensure（宿主幂等）。
        // 自动路径不接管已隔离预留（自动并发占位已释放，重新准入走正常容量）。
        // 防雪崩红线：接管原触发自动熔断的预留（非 manual 且已建群/确认不确定）时
        // 置 circuitBreakHold 并持久保留——同键首发确认、看板回写并释放整条预留之前
        // capacity() 熔断绝不解除；接管期间再次确认失败重隔离也不得丢失该标记
        //（updateReservation 展开 previous，标记天然保留）。
        if (existing.quarantined === true && data.source === 'manual') {
          const holdBreak = existing.source !== 'manual' && isQuarantineGroupCreatedOrUncertain(existing);
          const takeover = {
            ...existing,
            // W78：老超长 spec 归一化——磁盘上的历史预留可能带超限公告/群名，
            // 接管时收口，避免老 spec 继续触发宿主 mini-board/invalid。
            spec: clampRoomSpec(existing.spec),
            source: 'manual',
            quarantined: false,
            quarantine: null,
            attempts: 0,
            nextRetryAt: 0,
            attemptId: newAttemptId(),
            startedAt: nowFn(),
            circuitBreakHold: Boolean(existing.circuitBreakHold) || holdBreak,
          };
          reservations.set(wantedId, takeover);
          try {
            await persistReservations();
          } catch (err) {
            reservations.set(wantedId, existing);
            log('host-error', { code: 'reservation-write-failed', taskId: wantedId, message: String((err && err.message) || err), rolledBack: true });
            return { ok: false, reason: 'reservation-write-failed: 占位写入失败已回滚' };
          }
          log('quarantine-takeover', { taskId: wantedId, source: 'manual', groupId: takeover.groupId, requestId: takeover.requestId, phase: takeover.phase, circuitBreakHold: takeover.circuitBreakHold });
          return { ok: true, reservation: takeover };
        }
        return { ok: false, reason: 'already-reserved: 同单去重', reservation: existing };
      }
      // t_55651bd9 新契约 + 防雪崩：容量门禁与熔断仅自动准入检查；手动建群全面
      // 豁免（允许超过上限，且不触发熔断告警）。
      if (data.source !== 'manual') {
        // t_e1f64b57：设置损坏闸门——暂停全部新自动准入（手动路径豁免：硬契约，
        // 配置损坏不得拦手动建群）。reason 独立文案、不借 at-cap，避免日志误导；
        // capacity: true 使 runOnce 按容量类跳过（不隔离、不罚轮级退避）。
        if (!isAdmissionOpen()) {
          return { ok: false, reason: 'settings-unreadable: 看板设置损坏，自动准入已暂停（修复设置后自动恢复）', capacity: true };
        }
        const cap = capacity(tasks);
        if (!cap.admit) {
          return { ok: false, reason: cap.reason, capacity: true };
        }
      }
      const reservation = {
        taskId: wantedId,
        spec: data.spec || null,
        firstText: typeof data.firstText === 'string' ? data.firstText : '',
        members: Array.isArray(data.members) ? data.members : [],
        roles: data.roles && typeof data.roles === 'object' ? data.roles : emptyRoles(),
        phase: 'reserved',
        groupId: null,
        requestId: null,
        startedAt: nowFn(),
        source: data.source === 'manual' ? 'manual' : 'automatic',
        ensureAmbiguous: false,
        // t_55651bd9 单任务隔离初值。
        attempts: 0,
        nextRetryAt: 0,
        quarantined: false,
        quarantine: null,
        circuitBreakHold: false,
        attemptId: newAttemptId(),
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
      log('reserve', { taskId: wantedId, source: reservation.source, phase: reservation.phase });
      return { ok: true, reservation };
    });
  }

  /** 释放预留（锁内先加载再移除 + 落盘）。任务级失败/未建群退出/确认完成后调用。
   *  t_55651bd9：expectedAttemptId 可选——已有更新尝试接管（attemptId 变化）时，
   *  陈旧释放跳过且不删除新预留。 */
  function releaseSlot(taskId, expectedAttemptId) {
    const id = String(taskId);
    return withGate(async () => {
      // 跨重启缺口 1：先加载磁盘预留再操作，避免重启后内存为空时快照写覆盖磁盘既有预留。
      // 最后覆盖路径 2：加载失败必须立即中止释放且严禁写盘——绝不用空数组/半截状态
      // 覆盖回磁盘原快照。
      if (!await loadReservationsRaw()) return;
      const previous = reservations.get(id);
      if (!previous) return;
      if (expectedAttemptId !== undefined && previous.attemptId !== expectedAttemptId) {
        log('stale-release-skipped', { taskId: id });
        return;
      }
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
   * @returns {Promise<'done'|'task-drop'|'host-drop'|'host-unavailable'|'crazy-release'|'kept'|'quarantined'|'stale'|'gone'>}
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
    if (!host || opts.isHostAvailable?.() === false) {
      // t_55651bd9：宿主桥接未注入 = 宿主明确整体不可用 → 轮级退避并阻止新准入
      //（不计入单任务隔离计数；存储/宿主恢复后按原键自然对账）。
      log('host-error', { taskId, code: HOST_UNAVAILABLE_CODE, message: '宿主桥接未注入，无法驱动' });
      return 'host-unavailable';
    }
    // t_55651bd9：本次驱动的尝试标识——手动接管替换预留后，旧回调按 attemptId 丢弃。
    const attemptId = newAttemptId();
    res = { ...res, attemptId };
    reservations.set(taskId, res);
    const phaseAtEntry = res.phase; // 缺陷 2 边界：区分「本次首次发起 ensure」与「对账重试」

    // t_91a1f5c4：plan 缓存区任务不得经在途预留被重放建群/首发。驱动前重读最新
    // 任务面：未发起 ensure（reserved）的预留安全释放；已发起（creating/sending、
    // 结果未知）保留原键对账，暂停本次建群与首发，下轮再读，绝不丢席产生孤群。
    let latestPlanTask = null;
    if (listTasks) {
      try {
        const all = listTasks();
        latestPlanTask = Array.isArray(all) ? all.find((x) => x && String(x.id) === String(taskId)) : null;
      } catch {
        latestPlanTask = null;
      }
    }
    if (latestPlanTask && latestPlanTask.status === 'plan') {
      if (res.phase === 'reserved' && !requiresGroupReconciliation(res)) {
        await releaseSlot(taskId, attemptId);
        log('released', { taskId, reason: 'plan-task: 缓存区任务预留未发起建群，已释放' });
        return 'crazy-release';
      }
      log('skip', { taskId, reason: 'plan-task: 缓存区任务在途预留保留对账，暂停建群/首发' });
      return 'kept';
    }
    try {
      // 'reserved' 且已退出 crazy：ensure 未发起、不会建群 → 释放预留。
      if (res.source !== 'manual' && res.phase === 'reserved' && !requiresGroupReconciliation(res) && !isCrazyNow()) {
        await releaseSlot(taskId, attemptId);
        log('released', { taskId, reason: 'exited-crazy-before-create: 退出后释放预留，防误建群' });
        return 'crazy-release';
      }
      // 'reserved'/'creating'：发起 ensure（幂等）。发起前先落盘 'creating'，确保
      // 中途崩溃能按原键对账、绝不丢席产生孤群。
      if (res.phase === 'reserved' || res.phase === 'creating') {
        const isFirstEnsure = phaseAtEntry === 'reserved'; // 本次才从 reserved 推进、请求尚未发出
        res = await updateReservation(taskId, { phase: 'creating' }, attemptId);
        // 缺陷 2 边界：落盘 await 期间用户可能退出 crazy；请求尚未发出，同步复查——
        // 若已退出立即释放预留并中止，绝不调用宿主（仅首次 ensure；对账重试不受影响）。
        if (res.source !== 'manual' && isFirstEnsure && !requiresGroupReconciliation(res) && !isCrazyNow()) {
          await releaseSlot(taskId, attemptId);
          log('released', { taskId, reason: 'exited-crazy-before-ensure: 落盘等待期间退出，释放预留防误建群' });
          return 'crazy-release';
        }
        // W78：发往宿主前最后收口（覆盖一切来源的 res.spec：新准入/磁盘恢复/
        // 隔离接管）；clampRoomSpec 幂等，与 index.mjs 桥接包装处收口双保险。
        const room = await host.ensureMiniBoardRoom(clampRoomSpec(res.spec));
        const groupId = extractGroupId(room);
        if (!groupId) throw Object.assign(new Error('宿主未返回真实群 ID'), { code: 'mini-board/unconfirmed' });
        const requestId = 'mini-board:' + taskId + ':' + groupId;
        // 建群成功立即持久化真实群 ID 与首发键（缺陷 2）。
        res = await updateReservation(taskId, { phase: 'sending', groupId, requestId }, attemptId);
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
      // t_55651bd9：回写前校验尝试标识仍为当前（发送 await 期间被接管 → 丢弃陈旧回调）。
      if (!isCurrentAttempt(taskId, attemptId)) {
        log('stale-attempt', { taskId, phase: 'pre-mark' });
        return 'stale';
      }
      if (!markTaskDoing && res.circuitBreakHold === true) {
        throw Object.assign(new Error('看板回写服务不可用'), { code: 'mini-board/unconfirmed' });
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
      // t_55651bd9：回写后再次校验尝试标识（markTaskDoing await 期间可能发生接管）。
      if (!isCurrentAttempt(taskId, attemptId)) {
        log('stale-attempt', { taskId, phase: 'post-mark' });
        return 'stale';
      }
      await releaseSlot(taskId, attemptId); // 任务已计入 doing，释放预留
      log('confirmed', { taskId, groupId: res.groupId, requestId: res.requestId });
      return 'done';
    } catch (err) {
      onFailure(err);
      const code = errorCode(err);
      // t_55651bd9：陈旧回调——预留已被接管/新驱动替换，本链路静默退出
      //（不回写、不释放、不隔离，新尝试自行推进）。
      if (code === 'mini-board/stale-attempt') {
        log('stale-attempt', { taskId, phase: res.phase, message: '预留已被更新尝试替换' });
        return 'stale';
      }
      const kind = classifyHostError(err);
      if (kind === 'task') {
        if (requiresGroupReconciliation(res)) {
          // A task error alone cannot settle a reservation whose group may already exist.
          const attempts = res.attempts + 1;
          await updateReservation(taskId, {
            attempts,
            circuitBreakHold: true,
            quarantined: true,
            quarantine: { at: nowFn(), attempts, code },
            nextRetryAt: 0,
          }, attemptId);
          log('circuit-break', { taskId, phase: res.phase, code, circuitBreakHold: true });
          return 'quarantined';
        }
        await releaseSlot(taskId, attemptId); // 确认未创建群，任务保持 todo 交人工
        log('task-error', { taskId, phase: res.phase, code, message: String((err && err.message) || err) });
        return 'task-drop';
      }
      // t_55651bd9：宿主明确整体不可用（桥接未注入等）→ 轮级：保留预留、整轮退避、
      // 阻止新准入；不计入单任务隔离计数。
      if (code === HOST_UNAVAILABLE_CODE) {
        log('host-error', { taskId, phase: res.phase, code, message: String((err && err.message) || err) });
        return 'host-unavailable';
      }
      // 缺陷 3 边界：ensure 一旦结果不明（unconfirmed 或未知错误），群就可能已存在；
      // 标记 ensureAmbiguous 并落盘，此后任何 unavailable 都无法证明「首次未建群」。
      if (code !== 'mini-board/unavailable') {
        try {
          res = await updateReservation(taskId, { ensureAmbiguous: true }, attemptId);
        } catch (persistErr) {
          if (errorCode(persistErr) === 'mini-board/stale-attempt') {
            log('stale-attempt', { taskId, phase: res.phase, message: '标记歧义期间预留已被替换' });
            return 'stale';
          }
          // creating is also considered ambiguous when loaded after a restart.
          res.ensureAmbiguous = true;
          log('host-error', { taskId, phase: res.phase, message: String(persistErr?.message ?? persistErr) });
        }
      }
      // 缺陷 3：仅当「ensure 从未结果不明 且 无 groupId 且 本次明确 unavailable（确定未提交）」
      // 才释放席位安全；否则保留原键预留待单任务退避重试，严禁丢席或同轮重入。
      if (code === 'mini-board/unavailable' && !requiresGroupReconciliation(res)) {
        await releaseSlot(taskId, attemptId);
        log('host-error', { taskId, phase: res.phase, code, message: String((err && err.message) || err), released: true });
        return 'host-drop';
      }
      // t_55651bd9 单任务隔离：按任务维度计数退避（nextRetryAt 落盘），达阈值先持久化
      // 隔离状态/错误码/原建群首发键再返回；不再中止整轮，其余候选继续扫描。
      const current = reservations.get(taskId);
      const attempts = (current && Number.isInteger(current.attempts) ? current.attempts : 0) + 1;
      if (attempts >= quarantineAfterFailures) {
        const quarantine = { at: nowFn(), attempts, code, message: String((err && err.message) || err).slice(0, 300) };
        try {
          await updateReservation(taskId, { attempts, quarantined: true, quarantine, nextRetryAt: 0 }, attemptId);
          log('quarantined', { taskId, source: res.source, phase: res.phase, attempts, code, message: quarantine.message });
          // 防雪崩红线（2026-12-15 雪崩事故）：已建群/确认不确定的隔离 → 立即显式
          // 告警；该预留绝不释放自动并发占位，自动准入将由 capacity() 熔断停止，
          // 待人工原键接管或处置。手动接管期间（circuitBreakHold）再次重隔离同样
          // 告警——保持标记未释放，熔断持续生效。
          if ((res.source !== 'manual' || res.circuitBreakHold === true)
            && isQuarantineGroupCreatedOrUncertain({ ...res, quarantined: true, quarantine })) {
            log('circuit-break', {
              taskId, source: res.source, phase: res.phase, code, circuitBreakHold: res.circuitBreakHold === true,
              message: '隔离已处于已建群/确认不确定态（或接管保持中），自动准入将被熔断停止（自动并发占位不释放），待同键确认完成或人工处置',
            });
          }
          return 'quarantined';
        } catch (persistErr) {
          if (errorCode(persistErr) === 'mini-board/stale-attempt') {
            log('stale-attempt', { taskId, phase: res.phase, message: '隔离落盘期间预留已被替换' });
            return 'stale';
          }
          // 隔离落盘失败：降级为普通重试退避（绝不丢席、绝不假隔离）。
          log('host-error', { taskId, phase: res.phase, code: 'quarantine-persist-failed', message: String((persistErr && persistErr.message) || persistErr) });
        }
      }
      const nextRetryAt = nowFn() + Math.min(backoffBaseMs * Math.pow(2, attempts - 1), backoffMaxMs);
      try {
        await updateReservation(taskId, { attempts, nextRetryAt }, attemptId);
      } catch (persistErr) {
        if (errorCode(persistErr) === 'mini-board/stale-attempt') {
          log('stale-attempt', { taskId, phase: res.phase, message: '退避落盘期间预留已被替换' });
          return 'stale';
        }
        throw persistErr;
      }
      if (code === 'mini-board/unconfirmed') {
        log('unconfirmed', { taskId, phase: res.phase, attempts, nextRetryAt, message: String((err && err.message) || err) });
      } else {
        log('host-error', { taskId, phase: res.phase, code, attempts, nextRetryAt, message: String((err && err.message) || err) });
      }
      return 'kept'; // 单任务退避已记录，保留预留待原键对账；整轮继续扫描其他单
    }
  }

  // ---------- 在途单对账收尾（无论当前是否 crazy：在途单按原任务、原键收尾） ----------
  async function reconcileReservation(taskId) {
    if (!reservations.has(taskId)) return 'gone';
    if (activeDrives.has(taskId)) return 'in-flight';
    // t_55651bd9：已隔离预留不再自动对账（等待手动原键接管或宿主人工处置）；
    // 单任务退避未到期跳过本轮（nextRetryAt 已落盘，重启后仍有效）。
    const res = reservations.get(taskId);
    if (res.quarantined === true) return 'quarantined';
    if (res.nextRetryAt > 0 && nowFn() < res.nextRetryAt) return 'waiting';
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
      log('host-error', { taskId, code: HOST_UNAVAILABLE_CODE, message: '未注入宿主桥接' });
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
      // t_55651bd9：预留存储写失败 = 存储级错误 → 轮级退避并阻止新准入（绝不带病准入）。
      if (String(gate.reason || '').startsWith('reservation-write-failed')) {
        log('host-error', { code: 'reservation-store-unavailable', message: gate.reason });
        return 'host-error';
      }
      log('skip', { taskId, reason: gate.reason });
      return 'task-skip';
    }
    // 驱动链（ensure + 首发 + 推进 + 释放）；phase='reserved' 且已退出 crazy → 自动释放。
    const { outcome } = await driveReservation(taskId);
    if (outcome === 'done') return 'confirmed';
    if (outcome === 'task-drop') return 'task-skip';
    if (outcome === 'crazy-release') return 'stopped';
    if (outcome === 'host-unavailable') return 'host-error'; // t_55651bd9：宿主整体不可用 → 轮级退避
    // t_55651bd9：kept/quarantined/stale 均为单任务状态（退避/隔离/接管已记录），
    // 不再触发整轮退避——继续扫描其他候选。
    return 'task-skip';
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
    let { outcome, error } = await driveReservation(saved.taskId);
    if (outcome === 'done') return;
    // 首轮 kept（后台已调度自动重试）不是终态失败：等待自动重试收敛，成功则由调用方
    // 读取已绑定群并触发前端跳转；隔离等终态失败仍抛错给 UI。
    if (outcome === 'kept' && scheduleRetryWake()) {
      // 有界等待（2026-12-17 收尾）：超时跳出循环按终态处理（落到下方原错误抛出逻辑，
      // 保留原 mini-board 错误码）；后台同键重试已调度仍会继续，手动可原键接管。
      const waitDeadline = nowFn() + manualGroupWaitMs;
      for (;;) {
        const pending = reservations.get(saved.taskId);
        if (!pending) return; // 已释放：确认完成（仅在 done 后 releaseSlot）
        if (pending.quarantined === true) {
          const quarantine = pending.quarantine && typeof pending.quarantine === 'object' ? pending.quarantine : {};
          error = Object.assign(new Error(String(quarantine.message || '建群/首发连续失败已隔离该单')), {
            code: typeof quarantine.code === 'string' && quarantine.code !== '' ? quarantine.code : 'mini-board/conflict',
          });
          outcome = 'quarantined';
          break;
        }
        if (closed) {
          throw Object.assign(new Error('看板调度器已关闭，建群确认中断'), { code: 'mini-board/unavailable' });
        }
        if (nowFn() >= waitDeadline) {
          log('wait-timeout', { taskId: saved.taskId, attempts: pending.attempts, outcome });
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    // t_55651bd9：单任务失败不再触发整轮退避；按任务重试（nextRetryAt）已由驱动链
    // 记录，只需安排重试唤醒。已隔离（连续失败达阈值）→ 显式报错，重新手动创建
    // 即原键接管（保留原建群/首发键）。
    if (outcome === 'host-unavailable' && nowFn() >= backoffUntil) scheduleBackoff();
    if (outcome === 'kept' || outcome === 'stale') scheduleRetryWake();
    if (outcome === 'quarantined') {
      if (errorCode(error).startsWith('mini-board/')) throw error;
      throw Object.assign(new Error('建群/首发连续失败已隔离该单（错误码见预留记录）；手动重新创建可原键接管'), {
        code: 'mini-board/conflict',
      });
    }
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
    // t_55651bd9 单任务隔离：单任务失败（kept/quarantined/stale/waiting）不再中止
    // 整轮；仅宿主明确整体不可用才轮级退避并阻止新准入。
    let hostWideUnavailable = false;
    for (const taskId of [...reservations.keys()]) {
      const outcome = await reconcileReservation(taskId);
      if (outcome === 'host-unavailable') {
        hostWideUnavailable = true;
        break;
      }
    }

    // 退避结算：仅存储级错误或宿主明确整体不可用触发轮级退避（t_55651bd9 新契约）。
    const settle = (hasHostError) => { if (hasHostError) scheduleBackoff(); else resetBackoff(); };

    if (hostWideUnavailable) {
      settle(true);
      return { admitted: 0, reason: 'host-unavailable' };
    }

    // 2) 新单准入必须疯狂态。
    const human = readHuman();
    if (human.mode !== 'crazy') {
      log('idle', { reason: 'not-crazy', mode: human.mode, problem: human.problem || null });
      // t_55651bd9：在途单的单任务退避仍需定时唤醒对账（不受 crazy 状态影响）。
      settle(false);
      scheduleRetryWake();
      return { admitted: 0, reason: 'not-crazy', mode: human.mode };
    }
    if (!listTasks) {
      log('host-error', { code: 'list-tasks-missing', message: '未注入 listTasks' });
      settle(false);
      scheduleRetryWake();
      return { admitted: 0, reason: 'list-tasks-missing' };
    }

    // 3) FIFO 候选：todo 且无真实群。
    let tasks;
    try {
      tasks = listTasks();
      if (!Array.isArray(tasks)) tasks = [];
    } catch (err) {
      log('host-error', { code: 'list-tasks-failed', message: String((err && err.message) || err) });
      settle(false);
      scheduleRetryWake();
      return { admitted: 0, reason: 'list-tasks-failed' };
    }
    // t_91a1f5c4：plan（需求缓存区）不参与疯狂自动调度，候选只取 todo；plan 即使
    // 被手动改回 todo 才会进入准入。t_440e5858：FIFO 序后，每个席位准入前按最新
    // 占用类别重算打散，避免并发撞同一项目。
    const candidates = fifoSort(
      tasks.filter((t) => t && typeof t === 'object' && t.status === 'todo' && !hasRealGroup(t)),
    );
    if (candidates.length === 0) {
      log('idle', { reason: 'no-candidates', doing: tasks.filter((t) => t && t.status === 'doing').length });
      settle(false);
      scheduleRetryWake();
      return { admitted: 0, reason: 'no-candidates' };
    }

    if (!host || opts.isHostAvailable?.() === false) {
      log('host-error', { code: HOST_UNAVAILABLE_CODE });
      settle(true);
      return { admitted: 0, reason: 'host-unavailable' };
    }

    // 4) 缺陷 4：每轮 await 一次权威名册（可能是 Promise），供全部候选解析共用。
    const index = await buildIndex();

    // 5) 逐席位准入：每个席位前重读任务面，按「doing + 在途自动预留 + 本轮已准入」
    //    类别重算占用，未占用类别优先、同类保持 FIFO；已离队/失效候选跳过。
    //    acquireSlot 锁内仍会重验容量与状态。
    let admitted = 0;
    let roundError = false;
    const admittedIds = new Set();
    while (true) {
      if (!isCrazyNow()) {
        log('stop', { reason: 'exited-crazy' });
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
      const occupied = occupiedCategories(latest, [...reservations.values()]);
      for (const id of admittedIds) {
        const t = latest.find((x) => x && String(x.id) === String(id));
        if (t) occupied.add(categoryOf(t));
      }
      const remaining = candidates.filter((c) => !admittedIds.has(String(c.id)));
      const pick = pickNextCandidate(remaining, occupied);
      if (!pick) break;
      admittedIds.add(String(pick.id)); // 先占位：失效 / task-skip 候选都不再被反复重选
      const task = latest.find((t) => t && String(t.id) === String(pick.id));
      if (!task || task.status !== 'todo' || hasRealGroup(task)) continue;
      const outcome = await admitTask(task, index, latest);
      if (outcome === 'confirmed') admitted += 1;
      else if (outcome === 'capacity') break; // 容量已满（acquireSlot 已记 capacity 事件）
      else if (outcome === 'host-error') { roundError = true; break; } // t_55651bd9：仅宿主整体不可用/存储级错误才轮级退避
      else if (outcome === 'stopped') break;
      // task-skip：该候选已在上文占位，跳过继续下一单（kept/quarantined 等单任务状态不再中止整轮）。
    }

    settle(roundError);
    if (!roundError) scheduleRetryWake(); // t_55651bd9：在途单任务退避定时唤醒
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

  // t_55651bd9：单任务退避定时唤醒——按未隔离在途预留中最早的 nextRetryAt 安排
  // 下一轮。只负责重试时机，不设 backoffUntil（不阻塞其他 wake / 新准入）；
  // 轮级退避仍由 scheduleBackoff 负责。
  function scheduleRetryWake() {
    if (closed || nowFn() < backoffUntil) return false;
    let earliest = 0;
    for (const r of reservations.values()) {
      if (r.quarantined === true) continue;
      if (r.nextRetryAt > nowFn() && (earliest === 0 || r.nextRetryAt < earliest)) earliest = r.nextRetryAt;
    }
    if (earliest === 0) return false;
    const delta = Math.max(250, Math.min(earliest - nowFn(), backoffMaxMs));
    if (scheduledTimer) { clearTimeout(scheduledTimer); scheduledTimer = null; }
    scheduledTimer = scheduleFn(() => {
      scheduledTimer = null;
      wake();
    }, delta);
    return true;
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
