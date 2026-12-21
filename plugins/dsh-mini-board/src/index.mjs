/**
 * dsh-mini-board —— DSH bundle 插件入口（host 侧）。
 *
 * 职责：
 * 1. 看板路由：/plugins/dsh-mini-board/*（同源寄生挂载，不另起端口）；
 * 2. TaskStore：三态（todo/doing/done）看板任务的 JSON 持久化；
 * 3. 三层渐进式派发/建群：宿主 API → CLI 命令模板 → 兜底状态（queued / ready_spec）；
 * 4. host 工具：mini_board_list / mini_board_create / mini_board_update（供 bot 查单、建单与回写状态）。
 *
 * 防御式纪律（对照 dsh-homeworkv2web / dsh-plugin-health 已验证形态）：
 * - 不硬声明 inject：webServer、tools 与 dsh 各经 ctx.inject 懒注入取用，
 *   任一服务缺失只降级对应功能（无路由/无工具），不崩 host、不 pend 整个插件；
 * - @deepseek-ai/dsh-tools 经守卫式动态 import，解析失败静默跳过工具注册；
 * - 副作用（路由注销、工具注销）收进 ctx.effect（CR-F1 语义：函数体注册时
 *   立即执行，**返回值**才是卸载时调用的 disposer）。
 *
 * 安全模型（路由 auth 规则，2026-12-13 安全修复）：
 * - 全路由恒定 required：一律继承 DSH dsh-webui-auth 登录态，无匿名放行。
 *   旧「回环 Host → anonymous」豁免在裸 TCP 隧道（frp）下实测可绕过：公网入口 +
 *   伪造 Host: 127.0.0.1 → 匿名全量 CRUD。Host 头客户端可控，且隧道流量的 socket
 *   peer 恒为本机 frpc 拨号（127.0.0.1），规则层与 handler 层都不存在可靠的回环
 *   信号，故鉴权统一交由宿主层强制，插件内不再做 Host/socket 回环判断；
 * - 本机 bot 查单/建单/回写请用进程内工具 mini_board_list / mini_board_create /
 *   mini_board_update（无需 HTTP 鉴权）；浏览器访问看板或 HTTP API 需已登录 DSH web。
 *
 * Config 用 schemastery 守卫式动态 import 声明（2026-12-14 实测修复，参照
 * dsh-human-status）：解析失败降级 Config = undefined（宿主 Config 全链可选），
 * apply 层既有逐项防御合并保证默认配置行为不变。
 * @module plugin
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TaskStore, VALID_STATUSES, TASK_CATEGORIES, hasRealGroup, normalizeRoles, applyDefaultRoles, ROLE_KEYS, ROLE_LABELS } from './store.mjs';
import { renderBoardHtml, buildTaskGoal, buildTaskNotice } from './ui.mjs';
import { hostStatePath, readHostBotsFile, readHostRoomsFile, resolveDshHome } from './host-state.mjs';
import { canonicalizeBotNames, extractBotNames } from './bot-roster.mjs';
// 阶段二 B-2（t_50332908）：疯狂态接线——预留持久化 / 状态监视器 / 自动补位调度器 / 上次分配记忆。
import { createReservationStore } from './reservation-store.mjs';
import { createHumanStatusWatcher, DEFAULT_HUMAN_STATUS_FILE } from './human-status-watcher.mjs';
import { createCrazyDispatcher } from './crazy-dispatcher.mjs';
import { createLastAssigneeStore } from './last-assignee-store.mjs';
import {
  normalizeArchiveIds,
  normalizeArchiveResult,
  buildAuditEntry,
} from './broadcast-archive.mjs';
// W78：群名/群公告长度收口——宿主 ROOM_NAME_MAX=60 / ROOM_NOTICE_MAX=2000，
// cleanNotice 超 2000 直接抛错（Invalid Mini Board room name or notice）。
// 一切发往宿主的 room spec 出口统一收口；首条消息不截断、保持完整。
import { clampGroupName, clampNotice, clampRoomSpec } from './room-limit.mjs';
// t_e1f64b57：看板设置（doing 并发 / 解散窗口 / 清理窗口，三项可配置、重启保留）。
import { createBoardSettings, settingsDaysToMs } from './board-settings.mjs';

// schemastery 守卫式动态加载（2026-12-14 实测修复，参照 dsh-human-status commit
// a8d4dd1e41）：link: 挂载的插件按仓库真实路径解析裸包名，而仓库 node_modules
// 并不链接 @deepseek-ai/schemastery（它只是 vendor/ 下的 workspace 包；profile 内
// 才有可解析副本）。静态 import 会让宿主 internal loader 加载本模块时抛
// ERR_MODULE_NOT_FOUND、整个插件被阻塞。故：解析成功 → 真实 Schema 声明 Config；
// 失败 → Config = undefined（宿主完全兼容：vendor/loader 的 `fiber.runtime?.Config`
// 全链可选），apply 层既有逐项防御合并保证默认行为不变。
let Schema = null;
try {
  ({ default: Schema } = await import('@deepseek-ai/schemastery'));
} catch {
  Schema = null;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_BASE_PATH = '/plugins/dsh-mini-board';
// 兜底名单（仅在宿主名册不可读时使用）。
// 名称必须与宿主实际注册名逐字一致（含大小写）——真实名是 'Chief' 而非 'chief'；
// 写错大小写会让看板按名字匹配不到 Bot，报「找不到 Bot：chief」。
// 首选真源仍是宿主 state.json 的 bots 名册（readHostBotsFile），本列表只是兜底。
const DEFAULT_BOTS = ['Chief', 'antigravity', 'codex', 'minimax-pro', 'minimax'];
// 维护巡检节奏（2026-12-14）：每 5 分钟一次；读接口兜底触发的最短间隔 3s，避免高频读打爆磁盘。
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const SWEEP_THROTTLE_MS = 3 * 1000;
// 停摆唤醒启动宽限：进程恢复后前 N 轮 / 时间窗内名册尚未就绪的群按 unknown 保守处理。
// 宽限内不主动唤醒（unknown 不据此判 active、也不据此回收），到期复查；宽限外维持既有保守口径。
const STALL_GRACE_MAX_RUNS = 2;
const STALL_GRACE_MS = 2 * SWEEP_INTERVAL_MS;

export const name = 'dsh-mini-board';
// 空声明 = 不硬依赖任何宿主服务；能力获取全部走 ctx.inject 懒注入（见上）。
export const inject = [];

export const Config = Schema ? Schema.object({
  basePath: Schema.string()
    .default(DEFAULT_BASE_PATH)
    .description('寄生在 DSH 宿主路由下的统一前缀（不另起端口；尾部斜杠自动去除）'),
  dataFile: Schema.string()
    .default(path.resolve(__dirname, '../data/tasks.json'))
    .description('任务 JSON 持久化文件路径（目录/文件缺失时自动创建）'),
  dshHomeUrl: Schema.string()
    .default('/')
    .description('看板右上角「返回 DSH 首页」的链接地址'),
  bots: Schema.array(Schema.string())
    .default(DEFAULT_BOTS)
    .description('宿主未暴露动态 Bot 列表时使用的兜底名单'),
  dispatchCommand: Schema.string()
    .default('')
    .description('可选：单 Bot 派发 CLI 命令模板（占位符 {{id}} {{bot}} {{title}} {{prompt}}）'),
  humanStatusFile: Schema.string()
    .default(DEFAULT_HUMAN_STATUS_FILE)
    .description('dsh-human-status 状态文件路径（只读监视 crazy 自动补位；测试必须注入隔离路径）'),
  crazyQuarantineAfter: Schema.number()
    .default(3)
    .description('疯狂自动补位单任务连续失败隔离阈值（默认 3；隔离后释放自动并发占位、不再阻塞整轮，手动重新创建可原键接管）'),
}) : undefined;

/**
 * 路由 auth 规则：恒定 'required'（fail-closed）。
 * 2026-12-13 安全修复：旧「回环 Host 豁免」在裸 TCP 隧道下可被伪造 Host 绕过
 * （公网入口 + Host: 127.0.0.1 → 匿名）。Host 头客户端可控、WebAuthRequest 规则层
 * 拿不到对端地址，唯一可靠做法是恒定继承 DSH dsh-webui-auth 登录态。
 * @param {unknown} _request WebAuthRequest（刻意不使用：任何 Host 形态结果一致）
 */
function boardAuthRule(_request) {
  return 'required';
}

function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid json body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function buildBotPrompt(task, apiPrefix) {
  return [
    '[DSH Mini Board 任务派发]',
    '任务ID: ' + task.id,
    '标题: ' + task.title,
    task.description ? '描述: ' + task.description : '',
    '当前状态: ' + task.status,
    '请在开始处理时把状态更新为 "doing"、完成后更新为 "done" 并在 result 字段写入简短处理结论：优先调用 host 工具 mini_board_update（id=' + task.id + '，进程内、无需 HTTP 鉴权）；HTTP 回写（PATCH ' + apiPrefix + '/api/tasks/' + task.id + '）需携带 DSH 登录态。',
  ].filter(Boolean).join('\n');
}

function buildGroupGoal(task, apiPrefix) {
  return buildTaskGoal(task, task.roles?.owner?.[0], apiPrefix + '/api/tasks/' + task.id);
}

function buildAssignedNotice(task, roles) {
  // 6 角色按 ROLE_KEYS / ROLE_LABELS 顺序输出、空位显示 -（2026-12-16，t_39732d30）。
  const source = roles && typeof roles === 'object' ? roles : {};
  const assignments = ROLE_KEYS.map((key) => {
    const names = Array.isArray(source[key]) ? source[key] : [];
    return ROLE_LABELS[key] + ' ' + (names.length > 0 ? names.join('、') : '-');
  });
  const notice = buildTaskNotice(task);
  // W78：长 description 拼入后必超宿主公告上限——截断并附说明；短公告原样不变。
  // 本函数是 createGroupForTask spec.notice 与调度器 buildNotice 选项的共同出口，
  // 在此收口即覆盖两条接线。
  return clampNotice(notice + ' 分工：' + assignments.join('，') + '。');
}

export function apply(ctx, userConfig = {}) {
  // 防御式合并：schema 解析后的 config 字段齐全；测试直传部分 config 时逐项兜底。
  const config = {
    basePath: String(userConfig.basePath || DEFAULT_BASE_PATH).replace(/\/+$/, '') || DEFAULT_BASE_PATH,
    dataFile: userConfig.dataFile || path.resolve(__dirname, '../data/tasks.json'),
    dshHomeUrl: userConfig.dshHomeUrl ?? '/',
    bots: Array.isArray(userConfig.bots) && userConfig.bots.length ? userConfig.bots : DEFAULT_BOTS,
    dispatchCommand: userConfig.dispatchCommand || '',
    humanStatusFile: userConfig.humanStatusFile || DEFAULT_HUMAN_STATUS_FILE,
    // t_55651bd9：单任务隔离阈值（连续失败次数），默认 3；非法值一律回落默认。
    crazyQuarantineAfter: Number.isFinite(Number(userConfig.crazyQuarantineAfter)) && Number(userConfig.crazyQuarantineAfter) >= 1
      ? Math.floor(Number(userConfig.crazyQuarantineAfter)) : 3,
  };
  const basePath = config.basePath;
  const store = new TaskStore(config.dataFile);

  const note = (level, m) => {
    try { ctx?.logger?.[level]?.('[dsh-mini-board] ' + m); } catch { /* best effort */ }
  };

  // ---- 疯狂调度器 stdout 日志（t_55651bd9 日志黑洞修复） ----
  // 实证：调度器事件经 note()→ctx.logger 无任何输出，且 createCrazyDispatcher 收到
  // no-op logger，卡死证据只能靠 data 文件重建。现直连 process.stdout.write——宿主
  // launch_*.log 已实证收集 node 进程 stdout。限频（最小间隔 50ms，超限合并计数）；
  // 事件字段已由调度器源头白名单过滤（crazy-dispatcher LOG_SAFE_KEYS），本层仅二次
  // 截断兜底，严禁打印首发正文。
  const CRAZY_LOG_MIN_INTERVAL_MS = 50;
  let crazyLogLastAt = 0;
  let crazyLogSuppressed = 0;
  function crazyStdoutWrite(prefix, text) {
    const now = Date.now();
    if (now - crazyLogLastAt < CRAZY_LOG_MIN_INTERVAL_MS) {
      crazyLogSuppressed += 1;
      return;
    }
    let out = '[dsh-mini-board][crazy] ';
    if (crazyLogSuppressed > 0) {
      out += '(限频，合并 ' + crazyLogSuppressed + ' 行) ';
      crazyLogSuppressed = 0;
    }
    crazyLogLastAt = now;
    try { process.stdout.write(out + prefix + ' ' + text + '\n'); } catch { /* best effort */ }
  }
  function crazyEventLog(event) {
    if (!event || typeof event !== 'object') return;
    const parts = [];
    for (const key of Object.keys(event)) {
      const value = event[key];
      parts.push(key + '=' + (typeof value === 'string' ? value.slice(0, 200) : String(value)));
    }
    crazyStdoutWrite(String(event.type ?? 'event'), parts.join(' '));
  }

  // ---- 停摆巡检 stdout 日志（与 crazy 通道同口径，绕过 ctx.logger 黑洞） ----
  // 巡检轮次稀疏，不做 50ms 限频；只携带任务 ID / 群 ID / 判定类别，严禁打印任务正文。
  function sweepStdoutWrite(prefix, text) {
    try { process.stdout.write('[dsh-mini-board][sweep] ' + prefix + ' ' + text + '\n'); } catch { /* best effort */ }
  }

  // 预留条目合法性（与 crazy-dispatcher.normalizeReservation 同口径的轻量校验）：
  // 非对象、taskId 空串/缺失、phase 非法 → 残缺快照条目。巡检遇到残缺条目按未决 fail-closed，
  // 绝不静默跳过（否则调度器加载失败、巡检却误以为预留为空而放开兜底唤醒）。
  const RESERVATION_PHASES = ['reserved', 'creating', 'sending'];
  function isValidReservation(r) {
    if (!r || typeof r !== 'object') return false;
    if (r.taskId == null || String(r.taskId) === '') return false;
    const phase = r.phase || r.status;
    if (phase != null && phase !== '' && !RESERVATION_PHASES.includes(phase)) return false;
    return true;
  }

  // 不确定隔离：已建群 / 建群中 / 结果不明 / unconfirmed —— 宿主确认链路异常，按熔断态保守抑制，
  // 不能归为「待人工接管」而放开兜底唤醒。口径对齐 dispatcher.isQuarantineGroupCreatedOrUncertain。
  function isUncertainQuarantine(r) {
    return Boolean(r.groupId)
      || r.phase === 'sending'
      || r.ensureAmbiguous === true
      || (r.quarantine && typeof r.quarantine === 'object' && r.quarantine.code === 'mini-board/unconfirmed');
  }

  // 预留分类（停摆唤醒复核用），区分真实在途 / 退避 / 结果不明 / 隔离熔断，避免把全部磁盘
  // 预留都当成活跃任务而永久切断兜底唤醒，也不盲目忽略确认不明的预留。
  //  - pending：真实在途（reserved/creating/sending）、退避等待（nextRetryAt 未到期）、
  //    结果不明（ensureAmbiguous）、手动接管熔断保持中（circuitBreakHold）、不确定隔离
  //    —— 保守抑制主管兜底唤醒，避免与补位/重试/接管抢跑；
  //  - isolated：确证未建群、未发消息的自动隔离（quarantined 且非不确定）——待人工或原键
  //    接管，不静默阻断兜底唤醒，单独上送告警。
  // 调用方负责把残缺条目判为预留未决（fail-closed），不在本函数内静默丢弃。
  function classifyReservations(list, now) {
    const pending = [];
    const isolated = [];
    for (const r of Array.isArray(list) ? list : []) {
      if (!isValidReservation(r)) continue;
      // 手动接管熔断保持：接管进行中，同键首发确认、看板回写并释放预留之前，保守抑制唤醒。
      if (r.circuitBreakHold === true) { pending.push(r); continue; }
      if (r.quarantined === true) {
        if (isUncertainQuarantine(r)) pending.push(r);
        else isolated.push(r);
        continue;
      }
      if (r.nextRetryAt > now || r.ensureAmbiguous === true) { pending.push(r); continue; }
      const phase = r.phase || r.status; // 兼容历史持久化条目使用 status 字段
      if (phase === 'reserved' || phase === 'creating' || phase === 'sending') pending.push(r);
    }
    return { pending, isolated };
  }

  // P0 修复（2026-12-13）：Cordis 严格 ctx Proxy 在未注入 dsh 服务时，直接读取
  // dsh 属性会立即抛 cannot get property "dsh" without inject（现网建群 400 的
  // 直接根因）。因此绝不裸读：dsh 一律经 ctx.inject(['dsh'], …) 懒注入持有，
  // getDshService() 只消费注入作用域持有的引用。终审 REJECT 修复（codex
  // 2026-12-13）：已删除注入作用域外的 dsh 直读兼容分支——服务缺失时一律降级
  // 为 null，各功能独立降级，全文不再有任何对 ctx 的 dsh 属性直接读取。
  let dshService = null;
  const getDshService = () => dshService;
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['dsh'], (scope) => {
        dshService = scope?.dsh ?? null;
        // 卸载时重置：effect 回调的返回值才是 disposer（CR-F1 语义）——外层
        // 箭头立即执行并返回内层 reset，仅在卸载时被调用，不会立即清空。
        const reset = () => {
          dshService = null;
        };
        if (typeof scope?.effect === 'function') {
          try { scope.effect(() => reset, 'dsh-mini-board: dsh'); } catch { /* best effort */ }
        } else if (typeof ctx?.effect === 'function') {
          try { ctx.effect(() => reset, 'dsh-mini-board: dsh'); } catch { /* best effort */ }
        }
      });
    } catch {
      /* dsh 服务缺失：getDshService() 返回 null，各功能独立降级 */
    }
  }

  // ---- dsBotRoster 宿主服务（2026-12-14，任务 t_ecebf9be）----
  // 契约（已定死）：getRoomState / moveRoomToSection / deleteRoomIfIdle 三方法。
  // 懒注入持有；三方法必须齐全才视为可用，缺失一律置 null 绝不假成功。
  const ROSTER_METHODS = ['getRoomState', 'moveRoomToSection', 'deleteRoomIfIdle'];
  // 阶段二 B-2：宿主桥接两方法（t_50332908 codex 契约）——与名册同步三方法独立
  // 检测：桥接缺失时手动建群入口回落 legacy 路径，不影响既有三方法的使用。
  const BRIDGE_METHODS = ['ensureMiniBoardRoom', 'sendMiniBoardFirstMessage'];
  let rosterService = null;
  let bridgeService = null;
  // t_7b9d4194：停摆唤醒冷却（ms）。疯狂态全员停摆且仍有未完成时，按冷却节流唤醒
  // 主管 antigravity，避免每轮巡检重复派发骚扰；记录上次唤醒时间戳（内存态，重启归零）。
  const STALL_WAKE_COOLDOWN_MS = 30 * 60 * 1000;
  let lastStallWakeAt = 0;
  // 上一轮疯狂态判定结果：仅状态翻转时上送一条日志，避免每轮巡检刷屏。
  let lastCrazyLogged = null;
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['dsBotRoster'], (scope) => {
        const candidate = scope?.dsBotRoster ?? null;
        if (candidate && typeof candidate === 'object'
          && ROSTER_METHODS.every((m) => typeof candidate[m] === 'function')) {
          rosterService = candidate;
        } else {
          rosterService = null;
          note('warn', 'dsBotRoster 服务缺少必要方法（getRoomState/moveRoomToSection/deleteRoomIfIdle），群同步降级');
        }
        // 阶段二 B-2：桥接能力独立检测（两方法齐全才可用，与 rosterService 互不影响）。
        if (candidate && typeof candidate === 'object'
          && BRIDGE_METHODS.every((m) => typeof candidate[m] === 'function')) {
          bridgeService = candidate;
        } else {
          bridgeService = null;
        }
        const reset = () => {
          rosterService = null;
          bridgeService = null;
        };
        if (typeof scope?.effect === 'function') {
          try { scope.effect(() => reset, 'dsh-mini-board: dsBotRoster'); } catch { /* best effort */ }
        } else if (typeof ctx?.effect === 'function') {
          try { ctx.effect(() => reset, 'dsh-mini-board: dsBotRoster'); } catch { /* best effort */ }
        }
      });
    } catch {
      /* dsBotRoster 服务缺失：群同步降级为仅落盘 + 待重试标记 */
    }
  }

  // t_c6b4bec6：收件箱广播归档内部服务（宿主闭包鉴权 + 归档 + 审计）。
  // 插件只做参数校验、白名单二次防线与结果归一；最终授权以宿主闭包内会话身份与
  // 来源判定为准（remote / readOnly 守卫在宿主侧复现，不信任 loopback 或请求头）。
  let broadcastArchiveService = null;
  const BROADCAST_METHODS = ['archiveBroadcast'];
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['dsBroadcastInbox'], (scope) => {
        const candidate = scope?.dsBroadcastInbox ?? null;
        if (candidate && typeof candidate === 'object'
          && BROADCAST_METHODS.every((m) => typeof candidate[m] === 'function')) {
          broadcastArchiveService = candidate;
        } else {
          broadcastArchiveService = null;
          note('warn', 'dsBroadcastInbox 服务缺失或方法不全，广播归档工具降级');
        }
        const reset = () => { broadcastArchiveService = null; };
        if (typeof scope?.effect === 'function') {
          try { scope.effect(() => reset, 'dsh-mini-board: dsBroadcastInbox'); } catch { /* best effort */ }
        } else if (typeof ctx?.effect === 'function') {
          try { ctx.effect(() => reset, 'dsh-mini-board: dsBroadcastInbox'); } catch { /* best effort */ }
        }
      });
    } catch {
      /* dsBroadcastInbox 服务缺失：归档工具返回不可用降级 */
    }
  }

  // 同群串行锁：同一 groupId 的移群/解散/巡检操作严格串行，避免并发写宿主。
  const groupLocks = new Map();
  function withGroupLock(groupId, fn) {
    const prev = groupLocks.get(groupId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    groupLocks.set(groupId, tail);
    return run.finally(() => {
      // 链尾无新等待者时清理，防止 Map 泄漏。
      if (groupLocks.get(groupId) === tail) groupLocks.delete(groupId);
    });
  }

  // 群 ID 集合归一：trim、过滤空/非字符串、去重、字典序排序（全局统一取锁顺序）。
  function normalizeGroupIds(value) {
    return [...new Set(
      (Array.isArray(value) ? value : [value])
        .filter((gid) => typeof gid === 'string' && gid.trim() !== '')
        .map((gid) => gid.trim()),
    )].sort();
  }

  // 多群锁（2026-12-15，第 1 轮返修，阻断 2）：涉及两个群的操作（换绑旧群+新群）
  // 按字典序递归嵌套加锁防死锁；空/非字符串 ID 过滤，空集退化为直接执行。
  function withGroupLocks(groupIds, fn) {
    const ids = normalizeGroupIds(groupIds);
    const runAt = (i) => (i >= ids.length ? fn() : withGroupLock(ids[i], () => runAt(i + 1)));
    return runAt(0);
  }

  // 动态锁重验（2026-12-15，第 2 轮收口，阻断 1）：requiredIds 是 thunk，按当前
  // 任务最新状态读取所需群集合。拿到锁后必须在锁内重读最新所需集合并校验覆盖：
  // 若等待锁期间任务被换绑（已持锁集合不再覆盖所需集合），立即返回哨兵释放当前
  // 全部锁，外层按最新集合字典序重新取锁并重验，直至稳定覆盖才执行 fn（落盘/
  // 宿主调用）。超过最大轮次显式抛错，绝不持未覆盖的锁继续。
  const GROUP_LOCK_MAX_PASSES = 16;
  async function withGroupLocksRevalidated(requiredIds, fn) {
    for (let pass = 0; pass < GROUP_LOCK_MAX_PASSES; pass += 1) {
      const ids = normalizeGroupIds(requiredIds());
      const outcome = await withGroupLocks(ids, async () => {
        // 锁内重读最新所需集合：任务可能在等锁期间被换绑/删除。
        const needed = normalizeGroupIds(requiredIds());
        const held = new Set(ids);
        if (needed.some((gid) => !held.has(gid))) return { relock: true };
        return { relock: false, value: await fn() };
      });
      if (!outcome.relock) return outcome.value;
      // 覆盖不足：本轮回调已返回，当前全部锁随之释放；循环按最新集合重取锁重验。
    }
    throw new Error('群锁重验超过 ' + GROUP_LOCK_MAX_PASSES + ' 轮（任务群状态变化过于频繁），放弃本次操作，请重试');
  }

  // 收集一次更新涉及的全部群 ID（旧群 + 新群），供多群锁使用。
  function collectGroupLockIds(before, patch) {
    const ids = [];
    const push = (value) => {
      if (typeof value === 'string' && value.trim() !== '') ids.push(value.trim());
    };
    push(before?.groupId);
    if (patch && typeof patch === 'object') {
      push(patch.groupId);
      if (patch.group && typeof patch.group === 'object') push(patch.group.id);
    }
    return ids;
  }

  // ---- 维护巡检（2026-12-14，用户批准方案 1）：解散群对账 + done 超期清理 ----
  // 只读定位宿主 <DSH_HOME>：优先 ctx.inject(['dshHomePath'])，回退 DSH_HOME 环境变量。
  let dshHomePathValue = null;
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['dshHomePath'], (scope) => {
        dshHomePathValue = scope?.dshHomePath ?? null;
        const reset = () => {
          dshHomePathValue = null;
        };
        if (typeof scope?.effect === 'function') {
          try { scope.effect(() => reset, 'dsh-mini-board: dshHomePath'); } catch { /* best effort */ }
        } else if (typeof ctx?.effect === 'function') {
          try { ctx.effect(() => reset, 'dsh-mini-board: dshHomePath'); } catch { /* best effort */ }
        }
      });
    } catch {
      /* dshHomePath 服务缺失：回退 DSH_HOME 环境变量 / ~/.dsh */
    }
  }

  // D1 修复（2026-12-14）：宿主注入的 dshHomePath 是函数，必须调用取值；
  // 解析逻辑放在 host-state.mjs 的纯函数里，便于单测。
  // 只读宿主 state.json 的 rooms；任何不可信情况一律 null（绝不返回 {}）。
  function readHostRooms() {
    const home = resolveDshHome(dshHomePathValue, process.env.DSH_HOME, os.homedir());
    return readHostRoomsFile(hostStatePath(home), (message) => note('warn', message));
  }

  // 只读宿主 Bot 名册（state.json 的 bots 字典，与宿主 list_bots 同源）。
  // 不可信时返回 null（绝不返回空名册），由调用方回退到显式兜底名单。
  function readHostBots() {
    const home = resolveDshHome(dshHomePathValue, process.env.DSH_HOME, os.homedir());
    return readHostBotsFile(hostStatePath(home), (message) => note('warn', message));
  }

  // ---- 阶段二 B-2：疯狂态接线（t_50332908）----
  // 预留持久化 / 上次分配记忆 / 人类状态监视器 / 疯狂补位调度器 / 共享容量门禁 /
  // 桥接严格建群入口。全部能力缺失时逐项降级，绝不影响既有看板功能。

  // 预留持久化文件与 dataFile 同目录（测试注入 tmp dataFile 即完全隔离）。
  const reservationStore = createReservationStore(path.join(path.dirname(config.dataFile), 'crazy-reservations.json'));
  // 看板设置（t_e1f64b57）：文件与 dataFile 同目录（沿用预留文件惯例；多实例共享
  // 数据目录时即共享设置——与 crazy-reservations.json 既有惯例一致，不按 dataFile 再细分）。
  // 损坏 → state().ok=false：自动准入由 dispatcher 闸门拦截、巡检跳过到期处置；
  // 界面重新保存即恢复。
  const boardSettings = createBoardSettings({
    filePath: path.join(path.dirname(config.dataFile), 'board-settings.json'),
    logger: { warn: (m) => note('warn', m) },
  });
  // 「上次分配」后端记忆（仅人工路径写入；自动补位只读不反写）。
  const lastAssigneeStore = createLastAssigneeStore({
    dataFile: path.join(path.dirname(config.dataFile), 'last-assignee.json'),
    logger: { warn: () => {} },
  });

  // 宿主桥接能力：dsBotRoster 注入的 ensureMiniBoardRoom + sendMiniBoardFirstMessage
  // 两方法齐全才可用（与 rosterService 三方法互不影响，见上方独立检测）。
  const bridgeAvailable = () => bridgeService !== null;
  const getBridge = () => bridgeService;

  // 桥接错误码 → HTTP 状态（签批契约）：invalid→400、conflict/cancelled→409、
  // room-gone→410、unavailable/unconfirmed→503；未知→0（legacy 400）。
  function bridgeStatusFromCode(code) {
    switch (code) {
      case 'mini-board/invalid': return 400;
      case 'mini-board/conflict':
      case 'mini-board/cancelled': return 409;
      case 'mini-board/room-gone': return 410;
      case 'mini-board/host-unavailable':
      case 'mini-board/unavailable':
      case 'mini-board/unconfirmed': return 503;
      default: return 0;
    }
  }
  function httpError(message, httpStatus, code) {
    const err = new Error(message);
    if (Number.isInteger(httpStatus)) err.httpStatus = httpStatus;
    if (code) err.code = code;
    return err;
  }

  // Roster options and room creation share the real ID-bearing roster when bridged.
  async function resolveBridgeRoster() {
    const dsh = getDshService();
    if (dsh && typeof dsh.listBots === 'function') {
      try {
        const list = await dsh.listBots();
        if (Array.isArray(list) && list.length && list.every(bot =>
          typeof bot?.id === 'string' && bot.id.trim() && typeof bot.name === 'string' && bot.name.trim())) return list;
      } catch (error) {
        note('warn', '宿主名册调用失败，尝试本地宿主状态：' + String(error?.message ?? error));
      }
    }
    return readHostBots()?.bots ?? [];
  }

  function wakeCrazyDispatcher() {
    try { crazyDispatcher.wake(); } catch { /* best effort */ }
  }

  // 经宿主权威名册判定群活动状态（t_7b9d4194 停摆巡检口径）：
  //   active 在跑 / idle 群已停摆 / missing 群已不存在 / unknown 状态无法确认。
  // unknown 一律保守处理：本轮不据此唤醒、也不据此回收。
  // 严格布尔开关：undefined/null → false（视同未提供）；true/false 原样；其余类型
  // （字符串/数字/对象/数组等）显式 400 mini-board/invalid，避免「前置严格校验、
  // 触发分支按真值」两处口径不一致。
  function strictFlag(value, field) {
    if (value === undefined || value === null) return false;
    if (typeof value === 'boolean') return value;
    const kind = Array.isArray(value) ? 'array' : typeof value;
    throw httpError(`invalid boolean for ${field}: expected true/false, got ${kind}`, 400, 'mini-board/invalid');
  }

  async function resolveRoomActive(groupId) {
    const roster = rosterService;
    if (!roster || typeof roster.getRoomState !== 'function') return 'unknown';
    try {
      const result = await roster.getRoomState(groupId);
      if (!result || typeof result !== 'object') return 'unknown';
      if (result.status === 'missing') return 'missing';
      if (result.status !== 'present') return 'unknown'; // deleting / 其他非终态：不提前判定
      // 宿主契约：active 仅在可验证时为 true/false，null 表示「无法确认」；
      // 非布尔值一律按 unknown 处理，绝不再缺省 true 误判为在跑。
      const raw = result.room && typeof result.room === 'object' ? result.room.active : undefined;
      if (raw === true) return 'active';
      if (raw === false) return 'idle';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  // 人工路径「上次分配」持久化（自动补位绝不经过这里）。保存成功后唤醒调度器。
  async function rememberManualAssignee(task) {
    try {
      const roles = normalizeRoles((task && task.roles) || {});
      // 6 角色全空才跳过持久化（t_39732d30：3 键判空扩 6）。
      if (ROLE_KEYS.every((key) => roles[key].length === 0)) return;
      await lastAssigneeStore.save(roles);
      wakeCrazyDispatcher();
    } catch (err) {
      note('warn', 'last-assignee 持久化失败：' + (err instanceof Error ? err.message : String(err)));
    }
  }

  // Serialize board writes with group admission; no host calls run under this gate.
  const withBoardGate = (write, options) => crazyDispatcher.withBoardGate(write, options);

  function updateBoardTask(id, patch, { confirmedGroup = false } = {}) {
    return withBoardGate(checkDoing => {
      const current = store.get(id);
      if (current && current.status !== 'doing' && patch.status === 'doing') {
        checkDoing({ taskId: id, consumeReservation: confirmedGroup });
      }
      return store.update(id, patch);
    }, { mayEnterDoing: patch.status === 'doing' });
  }

  function createBoardTask(input) {
    return withBoardGate(checkDoing => {
      if (input.status === 'doing') checkDoing();
      return store.create(input);
    }, { mayEnterDoing: input.status === 'doing' });
  }

  // 桥接建群成功后的看板推进（调度器 markTaskDoing 与手动桥接路径共用）：
  // 同群串行锁 + 锁内重验；todo→doing；done 且刚绑真实群 → 原子记待移群标记。
  async function markTaskDoingFromBridge(payload) {
    const id = String((payload && payload.taskId) ?? '');
    if (!id) throw httpError('缺少任务 ID', 503, 'mini-board/unconfirmed');
    const groupId = String((payload && payload.groupId) ?? '').trim();
    if (!groupId) throw httpError('缺少真实群 ID', 503, 'mini-board/unconfirmed');
    const spec = payload.spec && typeof payload.spec === 'object' ? payload.spec : {};
    const roles = payload.roles && typeof payload.roles === 'object' ? payload.roles : { owner: [], pm: [], tl: [], rd: [], qa: [], uat: [] };
    const memberList = Array.isArray(payload.members) ? payload.members : [];
    const memberNames = memberList.length
      ? [...new Set(memberList.map((m) => String((m && m.name) ?? '')).filter(Boolean))]
      : [...new Set(ROLE_KEYS.flatMap((key) => Array.isArray(roles[key]) ? roles[key] : []))];
    const task = store.get(id);
    const group = {
      id: groupId,
      // W78：看板记录与实发宿主口径一致（折叠空白 + 截断 60；兜底链保证非空）。
      name: clampGroupName(String(spec.name || (task ? '[' + id + '] ' + task.title : id))),
      url: '',
      members: memberNames,
      roles,
      goal: payload.firstText || (task ? buildGroupGoal(task, basePath) : ''),
      // W78：spec.notice 兜底 buildTaskNotice 同样收口（goal/首条消息不截断）。
      notice: typeof spec.notice === 'string' ? clampNotice(spec.notice) : (task ? clampNotice(buildTaskNotice(task)) : ''),
      status: 'created',
      createdAt: new Date().toISOString(),
      goalSent: true,
      sentAt: new Date().toISOString(),
      requestId: String(payload.requestId || ''),
    };
    return withGroupLocksRevalidated(() => [store.get(id)?.groupId, groupId], async () => {
      const latest = store.get(id);
      if (!latest || (hasRealGroup(latest) && latest.groupId !== groupId)) {
        throw httpError('首发已确认，任务或关联群已变更，待核对', 503, 'mini-board/unconfirmed');
      }
      if (latest.status !== 'todo' && latest.groupId === groupId
        && latest.group?.requestId === group.requestId && latest.group?.goalSent === true) {
        if (latest.groupMovePending) await retryGroupMove(latest);
        return store.get(id) ?? latest;
      }
      const bindingPatch = { group, groupId, roles };
      if (latest.status === 'todo') bindingPatch.status = 'doing';
      if (latest.status === 'done' && hasRealGroup({ groupId, group })) {
        bindingPatch.groupMovePending = {
          groupId,
          code: 'move_pending',
          message: 'Awaiting group move to done section',
          at: new Date().toISOString(),
        };
      }
      // t_55651bd9：withBoardGate 已无容量门禁——confirmedGroup 回写不再因容量被拦；
      // 写失败原样上抛，由调度器按单任务退避/隔离分级（不再制造「等待容量恢复」语义）。
      const updated = await updateBoardTask(id, bindingPatch, { confirmedGroup: true });
      if (!updated) throw httpError('首发已确认，任务回写待核对', 503, 'mini-board/unconfirmed');
      if (bindingPatch.groupMovePending) {
        await retryGroupMove(store.get(id));
      }
      return store.get(id) ?? updated;
    });
  }

  // 人类状态监视器：mode 变化（含启动首次）唤醒同一可合并调度器。只读，绝不写。
  const humanStatusWatcher = createHumanStatusWatcher({
    humanStatusFile: config.humanStatusFile,
    onModeChange: ({ mode }) => {
      note('info', '人类状态模式：' + String(mode));
      wakeCrazyDispatcher();
    },
    logger: {
      warn: (...args) => {
        try { note('warn', args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ')); } catch { /* noop */ }
      },
    },
  });

  // 疯狂补位调度器：全部依赖注入阶段二 A 锁定模块；宿主桥接缺失时包装层按
  // mini-board/host-unavailable 拒绝（t_55651bd9：宿主明确整体不可用 → 调度器
  // 轮级退避并阻止新准入，绝不清零磁盘快照）。
  const crazyDispatcher = createCrazyDispatcher({
    humanStatus: {
      readStatus: () => humanStatusWatcher.readStatus(),
      readMode: () => humanStatusWatcher.readMode(),
      isCrazy: () => humanStatusWatcher.isCrazy(),
    },
    listTasks: () => store.list(),
    listBots: () => resolveBridgeRoster(),
    isHostAvailable: bridgeAvailable,
    lastAssigneeStore: { read: () => lastAssigneeStore.read() },
    host: {
      ensureMiniBoardRoom: (spec) => {
        const bridge = getBridge();
        if (!bridge) {
          return Promise.reject(httpError('mini-board/host-unavailable: 宿主桥接未注入', 503, 'mini-board/host-unavailable'));
        }
        // W78：桥接宿主前最后收口（与调度器 driveReservation 处收口双保险，幂等）。
        return Promise.resolve(bridge.ensureMiniBoardRoom(clampRoomSpec(spec)));
      },
      sendMiniBoardFirstMessage: (input) => {
        const bridge = getBridge();
        if (!bridge) {
          return Promise.reject(httpError('mini-board/host-unavailable: 宿主桥接未注入', 503, 'mini-board/host-unavailable'));
        }
        return Promise.resolve(bridge.sendMiniBoardFirstMessage(input));
      },
    },
    markTaskDoing: (payload) => markTaskDoingFromBridge(payload),
    // W78：折叠空白 + 截断 60（宿主 roomNameText 同口径）。
    buildGroupName: (task) => clampGroupName('[' + task.id + '] ' + task.title),
    buildNotice: (task, resolved) => buildAssignedNotice(task, resolved.roles),
    buildFirstMessage: (task, resolved) => buildGroupGoal({ ...task, roles: resolved.roles }, basePath),
    // t_55651bd9：单任务隔离阈值（可配置 crazyQuarantineAfter，默认 3）。
    quarantineAfterFailures: config.crazyQuarantineAfter,
    // t_e1f64b57：doing 并发上限与自动准入闸门接看板设置。maxConcurrent 函数形态
    // → capacity() 每次调用现取最新值（acquireSlot 在准入锁内调用，即锁内最新配置，
    // 保存即生效；降档走既有 doing-above-cap 自然收敛，升档由 PUT 后 wake 补位）。
    // 设置损坏时 get() 为 null——正常路径已被 isAdmissionOpen 闸门拦截，此 throw 是
    // 「不可能发生」的安全网（显式报错，绝不用假默认值掩盖损坏）。
    maxConcurrent: () => {
      const settings = boardSettings.get();
      if (!settings) {
        throw new Error('board-settings 不可读：自动准入应已被 isAdmissionOpen 闸门拦截（此错误说明闸门缺陷）');
      }
      return settings.crazyMaxConcurrent;
    },
    // 设置损坏 → 暂停全部新自动准入（手动路径豁免：硬契约，配置损坏不得拦手动建群）。
    isAdmissionOpen: () => boardSettings.state().ok,
    // t_55651bd9 日志黑洞修复：事件经 onEvent → 限频 stdout（宿主 launch_*.log
    // 实证收集 stdout），携带任务 ID / 来源 / 阶段 / 错误码 / 重试与隔离状态；
    // 事件已在调度器源头白名单过滤，本层仅二次截断，严禁打印首发正文。logger
    // 保持 drop 兜底（onEvent 已覆盖全部事件，避免每事件双行）。
    onEvent: crazyEventLog,
    logger: { info: () => {}, warn: () => {} },
    reservationStore: {
      read: () => reservationStore.read(),
      write: (list) => reservationStore.write(list),
    },
  });
  humanStatusWatcher.start();

  let sweeping = false;
  let lastSweepAt = 0;
  // 进行中的巡检 promise（含启动首轮）：调用方可 await 等待在途轮次完成，
  // 避免「启动轮未结束 → 显式触发被 sweeping 锁静默吞掉」的竞态。
  let sweepDone = Promise.resolve();
  // 启动时序：进程恢复时刻 + 已跑巡检轮次，用于停摆 unknown 宽限判断（时间窗 + 轮次上限双约束）。
  const bootAt = Date.now();
  let sweepRunCount = 0;
  // 插件卸载失效标志：卸载后禁止新建宽限复查定时器 / 新巡检 / 过期写入 / 派发主管唤醒。
  // 进行中巡检的异步回调（名册查询挂起期间卸载）返回后，先判 disposed，命中即跳过后续写盘与派发。
  let disposed = false;
  // 启动宽限到期复查定时器：宽限内仍无法确认状态时，在宽限窗口结束时刻主动复查一轮，
  // 不必干等下一个巡检周期边界；轮次上限仍由 sweepRunCount 约束。插件卸载时一并清理。
  let graceRecheckTimer = null;
  function clearGraceRecheck() {
    if (graceRecheckTimer) { try { clearTimeout(graceRecheckTimer); } catch { /* noop */ } graceRecheckTimer = null; }
  }
  function scheduleGraceRecheck() {
    if (disposed) return; // 卸载后不再新建复查定时器（挂起查询返回也不例外）
    clearGraceRecheck();
    const remain = bootAt + STALL_GRACE_MS - Date.now();
    if (remain <= 0) return; // 已出宽限，交给常规巡检周期
    graceRecheckTimer = setTimeout(() => { graceRecheckTimer = null; if (!disposed) runMaintenanceSweep(); }, remain);
    if (graceRecheckTimer && typeof graceRecheckTimer.unref === 'function') graceRecheckTimer.unref();
  }

  // ---- 群同步与自动解散（2026-12-14，任务 t_ecebf9be）----

  // 统一状态更新入口（2026-12-15，第 1 轮返修）：
  // - doneAt 由服务端维护：外部 PATCH / mini_board_update 一律禁止直接写入（阻断 4）；
  // - 先取同群串行锁（旧群+新群，字典序防死锁），锁内才落盘——重开/删除必须等待
  //   在途解散/移群完成（阻断 2）；
  // - 首次进入 done 且有真实群时，store.update 已在同一次原子落盘写入初始
  //   groupMovePending（阻断 3）；本函数只负责调宿主移群并按结果清除/更新标记；
  // - done 且无 pending 标记的纯补写不再重触发移群（非阻断 1）。
  // 返回 { task, groupSync }：groupSync 为 null（无需同步）、
  // {status:'synced'|'archived'}（成功）或 {status:'pending', code, message}（待重试）。
  async function updateTaskAndSyncGroup(id, patch) {
    // 阻断 4 修复（2026-12-15，第 1 轮返修）：doneAt 是解散计时基准，外部写入
    // 一律显式拒绝（PATCH → 400，host 工具 → {error}），绝不静默剥离。
    // 首次进入 done 由 store.update 按服务端当前时钟盖戳；历史存量 doneAt 保留。
    if (patch && typeof patch === 'object' && Object.hasOwn(patch, 'doneAt')) {
      throw new Error('doneAt 由服务端维护，不能通过外部接口写入');
    }
    // 收口修复（2026-12-15，第 3 轮）：groupMovePending 同样由服务端维护（仅建群
    // 回写闭环内部写入）。外部 PATCH 显式携带该键一律拒绝，防止伪造待移群标记
    // 诱导巡检把群移入 done 分组。
    if (patch && typeof patch === 'object' && Object.hasOwn(patch, 'groupMovePending')) {
      throw new Error('groupMovePending 由服务端维护，不能通过外部接口写入');
    }
    const before = store.get(id);
    if (!before) return null;
    // 阻断 2 修复（2026-12-15，第 1 轮返修）：锁必须先于落盘获取——否则重开/删除
    // 会与在途解散并发写同一群，且落盘先于加锁存在资格校验被绕过的窗口。
    // 阻断 1 修复（2026-12-15，第 2 轮收口）：动态锁重验——锁内按任务最新状态
    // 重算所需锁集合，等待期间被换绑则释放旧锁按最新集合重取，绝不持旧锁落盘。
    return withGroupLocksRevalidated(() => collectGroupLockIds(store.get(id), patch), async () => {
      // 阻断 3 修复（2026-12-15，第 2 轮收口）+ 第 3 轮收口：doneAt 必须在锁内按
      // 流转时刻的最新状态决定——存量 doing 任务残留的旧 doneAt 按当前时钟强制覆写
      // （3 天解散计时以 doneAt 为准）；两条 done 请求并发排队时，先取锁者落盘 done
      // 并盖戳，后取锁者锁内见 latest.status 已 done 严禁覆盖其已有 doneAt。盖戳
      // 必须发生在持锁落盘时刻而非调用时刻——否则排队等待期间时钟已前进，时间戳错误。
      const lockedBefore = store.get(id);
      let lockedPatch = patch;
      if (patch && typeof patch === 'object' && patch.status === 'done'
        && lockedBefore && lockedBefore.status !== 'done') {
        lockedPatch = { ...patch, doneAt: new Date().toISOString() };
      }
      // 第 4 轮收口（2026-12-15）：浏览器建群回写——done 任务经 PATCH 新绑定/换绑
      // 真实 groupId（从无群绑定，或把 ready_spec/dispatched_cli 占位群换成真实群）
      // 时，与服务端建群回写共用同一套原子回写逻辑：同一次 store.update 原子写入
      // 初始 groupMovePending，随后的移群闭环按标记消费（锁内立即移群；失败/deleting
      // 保留标记交巡检②重试，moved/unchanged 清除，missing 按归档确认）。本次从非
      // done 进入 done 的情形已由 store.update 首次 done 原子块写入；store 换绑清除块
      // 在群变化时重置 groupArchived（新群重新纳入解散监测），故新绑定天然非归档态；
      // 群绑定未变的纯 result 补写不触发任何一项（非阻断 1 不变量）；占位群状态不算
      // 真实群（hasRealGroup 排除 ready_spec/dispatched_cli），不记标记。
      if (lockedBefore && lockedBefore.status === 'done'
        && patch && typeof patch === 'object'
        && (Object.hasOwn(patch, 'groupId') || Object.hasOwn(patch, 'group'))) {
        const rawNextId = Object.hasOwn(patch, 'groupId')
          ? patch.groupId
          : (patch.group && typeof patch.group === 'object' ? patch.group.id : null);
        const nextGroupId = typeof rawNextId === 'string'
          ? rawNextId.trim()
          : (rawNextId === null || rawNextId === undefined ? '' : String(rawNextId).trim());
        const nextGroupStatus = Object.hasOwn(patch, 'group') && patch.group && typeof patch.group === 'object'
          ? patch.group.status
          : undefined;
        const nextIsPlaceholder = nextGroupStatus === 'ready_spec' || nextGroupStatus === 'dispatched_cli';
        if (nextGroupId !== '' && nextGroupId !== String(lockedBefore.groupId ?? '') && !nextIsPlaceholder) {
          lockedPatch = {
            ...lockedPatch,
            groupMovePending: {
              groupId: nextGroupId,
              code: 'move_pending',
              message: 'Awaiting group move to done section',
              at: new Date().toISOString(),
            },
          };
        }
      }
      const updated = await updateBoardTask(id, lockedPatch);
      if (!updated) return null;
      if (lockedBefore?.status !== updated.status && (lockedBefore?.status === 'doing' || updated.status === 'todo')) {
        wakeCrazyDispatcher();
      }
      const latest = store.get(id);
      if (!latest || !hasRealGroup(latest)) return { task: latest ?? updated, groupSync: null };
      const groupId = latest.groupId.trim();
      // 非阻断 1 修复（2026-12-15，第 1 轮返修）：仅在「本次首次进入 done（store.update
      // 已原子写入 pending 标记）」或「已有有效 groupMovePending 待重试」时才移群；
      // done 且无 pending 的纯补写严禁重触发（避免把用户手动移出 done 分组的群拉回）。
      const pending = latest.groupMovePending;
      if (!pending || typeof pending !== 'object') return { task: latest, groupSync: null };
      if (String(pending.groupId ?? '').trim() !== groupId) {
        // pending 指向其他群（换绑残留）→ 不移群，交由巡检阶段②按其口径清理。
        return { task: latest, groupSync: null };
      }
      if (latest.status !== 'done') {
        // 有 pending 但已非 done（等待重试期间被重开）→ 清除过期标记，不移群。
        await withBoardGate(() => store.clearGroupMovePending(id));
        return { task: store.get(id), groupSync: null };
      }
      const current = latest;
      const roster = rosterService;
      if (!roster) {
        await markPending(id, current, { code: 'roster_unavailable', message: 'dsBotRoster 服务不可用，移群待巡检重试' });
        return { task: store.get(id), groupSync: pendingSync('roster_unavailable', 'dsBotRoster 服务不可用，移群待巡检重试') };
      }
      let result;
      try {
        result = await roster.moveRoomToSection(groupId, 'done');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await markPending(id, current, { code: 'move_failed', message: '移群失败：' + message });
        return { task: store.get(id), groupSync: pendingSync('move_failed', '移群失败：' + message) };
      }
      if (!result || typeof result !== 'object' || !['moved', 'unchanged', 'missing', 'deleting'].includes(result.status)) {
        await markPending(id, current, { code: 'bad_response', message: '宿主返回了无法识别的移群结果' });
        return { task: store.get(id), groupSync: pendingSync('bad_response', '宿主返回了无法识别的移群结果') };
      }
      if (result.status === 'moved' || result.status === 'unchanged') {
        await withBoardGate(() => store.clearGroupMovePending(id));
        return { task: store.get(id), groupSync: { status: 'synced', groupId } };
      }
      if (result.status === 'missing') {
        // 群里不存在该群记录 → 视为已归档，宿主权威确认（校验 groupId/doneAt）。
        try {
          await withBoardGate(() => store.confirmGroupArchived(id, { groupId, doneAt: String(current.doneAt ?? '') }, {
            groupId,
            groupName: String(current.group?.name ?? result.room?.name ?? ''),
            confirmedAt: new Date().toISOString(),
            result: { status: 'missing' },
          }));
          note('info', '任务 ' + id + ' 的关联群 ' + groupId + ' 已不存在，已按归档确认同步');
          return { task: store.get(id), groupSync: { status: 'archived', groupId } };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await markPending(id, current, { code: 'archive_confirm_failed', message: '归档确认失败：' + message });
          return { task: store.get(id), groupSync: pendingSync('archive_confirm_failed', '归档确认失败：' + message) };
        }
      }
      // deleting：群正在解散中 → 保留 done，标记待重试，由巡检收敛。
      await markPending(id, current, { code: 'deleting', message: '群正在解散中，移群待巡检重试' });
      return { task: store.get(id), groupSync: pendingSync('deleting', '群正在解散中，移群待巡检重试') };
    });
  }

  function pendingSync(code, message) {
    return { status: 'pending', code, message };
  }

  async function markPending(id, task, info) {
    await withBoardGate(() => store.markGroupMovePending(id, {
      groupId: task.groupId,
      code: info.code,
      message: info.message,
      at: new Date().toISOString(),
    }));
    note('warn', '任务 ' + id + ' 移群待重试（' + info.code + '）：' + info.message);
  }

  // 重试一个待移群任务（巡检阶段②用）。返回处理结果字符串或 null。
  async function retryGroupMove(task) {
    const pending = task.groupMovePending;
    if (!pending || typeof pending !== 'object') return null;
    const groupId = String(pending.groupId ?? '').trim();
    const current = store.get(task.id);
    if (!current || !hasRealGroup(current) || current.groupId.trim() !== groupId) {
      // 换绑/解绑 → 过期重试标记直接清除（update() 已清，这里双保险）。
      if (current) await withBoardGate(() => store.clearGroupMovePending(current.id));
      return null;
    }
    if (current.status !== 'done') {
      await withBoardGate(() => store.clearGroupMovePending(current.id));
      return null;
    }
    const roster = rosterService;
    if (!roster) return null;
    let result;
    try {
      result = await roster.moveRoomToSection(groupId, 'done');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      note('warn', '重试移群失败（任务 ' + task.id + '，群 ' + groupId + '）：' + message);
      return null;
    }
    if (!result || typeof result !== 'object') {
      note('warn', '重试移群返回无法识别的结果（任务 ' + task.id + '，群 ' + groupId + '）');
      return null;
    }
    if (result.status === 'moved' || result.status === 'unchanged') {
      await withBoardGate(() => store.clearGroupMovePending(task.id));
      note('info', '任务 ' + task.id + ' 的关联群 ' + groupId + ' 已移入 done 分组（巡检重试成功）');
      return 'moved';
    }
    if (result.status === 'missing') {
      await withBoardGate(() => store.confirmGroupArchived(task.id, { groupId, doneAt: String(current.doneAt ?? '') }, {
        groupId,
        groupName: String(current.group?.name ?? ''),
        confirmedAt: new Date().toISOString(),
        result: { status: 'missing' },
      }));
      note('info', '任务 ' + task.id + ' 的关联群 ' + groupId + ' 已不存在，已按归档确认同步（巡检重试）');
      return 'archived';
    }
    // deleting / 其他：保留待重试标记，下轮再试。
    return null;
  }

  // 防重入的巡检（异步）：严格顺序——
  // ① 现有解散对账 → ② 重试待移群任务 → ③ 查验并自动解散超 3 天关联群及回写
  // → ④ 带独立保护的 7 天清理。单任务错误隔离，任一步失败不影响看板可用性。
  async function runMaintenanceSweep() {
    if (disposed) return sweepDone; // 卸载后不新起巡检
    if (sweeping) return sweepDone;
    sweeping = true;
    sweepRunCount += 1;
    sweepDone = (async () => {
    try {
      // ① 解散对账：快照缺失只给候选资格，落 done 前经权威名册确认群真缺失。
      // 名册/宿主调用一律在看板写锁外完成（host call 不得进 withBoardGate，否则
      // 名册查询悬挂会占住板写锁、阻塞无关建单落盘）；锁内只重验最新状态并落盘。
      try {
        const rooms = readHostRooms();
        if (rooms !== null) {
          const confirmedMissing = new Set();
          for (const { groupId } of store.collectMissingCandidates(rooms)) {
            if ((await resolveRoomActive(groupId)) === 'missing') confirmedMissing.add(groupId);
          }
          const reconciled = await withBoardGate(() => store.reconcileArchivedGroups(rooms, {
            confirmedMissing,
          }));
          const archived = reconciled.changes.filter((change) => change.type === 'group-archived').map((change) => change.id);
          if (archived.length > 0) note('info', '群已解散，相关任务自动置 done：' + archived.join(', '));
        }
      } catch (err) {
        note('warn', '解散对账失败：' + (err instanceof Error ? err.message : String(err)));
      }
      // ② 重试待移群任务（逐任务错误隔离 + 同群串行锁；阻断 2 修复：重试与新
      // PATCH/DELETE 不得并发操作同一群，锁内重读最新状态后再重试）。
      try {
        const pendingTasks = store.tasks.filter((task) => task.groupMovePending && hasRealGroup(task));
        for (const task of pendingTasks) {
          try {
            // 阻断 1 修复（2026-12-15，第 2 轮收口）：所需锁集合按最新任务状态
            // 动态重算——等待锁期间任务被换绑/清除标记时，释放旧锁重取或锁内跳过。
            await withGroupLocksRevalidated(
              () => {
                const cur = store.get(task.id);
                if (!cur || !cur.groupMovePending) return [];
                return [cur.groupMovePending.groupId, cur.groupId];
              },
              async () => {
                const fresh = store.get(task.id);
                if (fresh && fresh.groupMovePending) await retryGroupMove(fresh);
              },
            );
          } catch (err) {
            note('warn', '重试移群异常（任务 ' + task.id + '）：' + (err instanceof Error ? err.message : String(err)));
          }
        }
      } catch (err) {
        note('warn', '待移群重试阶段失败：' + (err instanceof Error ? err.message : String(err)));
      }
      // ③ 超期关联群自动解散（窗口可配置，默认 3 天；逐组错误隔离，锁内串行）。
      // t_e1f64b57：设置损坏 → 本轮显式告警并跳过（绝不用默认值兜底掩盖损坏）；
      // 窗口值巡检开始时读取，锁内重验再现取最新（等锁期间用户可能改窗口）。
      const sweepSettingsOk = boardSettings.state().ok;
      if (!sweepSettingsOk) {
        note('warn', '看板设置损坏：本轮跳过关联群自动解散与 done 任务到期清理（在看板设置中重新保存以恢复）');
      }
      try {
        const roster = rosterService;
        if (roster && sweepSettingsOk) {
          const dissolveAfterMs = settingsDaysToMs(boardSettings.get().groupDissolveAfterDays);
          const { candidates, warnings } = store.dissolveCandidates(Date.now(), dissolveAfterMs);
          for (const warning of warnings) {
            if (warning.code === 'under-dissolve-window') continue;
            note('warn', '群解散扫描告警（' + warning.code + '）：' + warning.message);
          }
          for (const candidate of candidates) {
            try {
              await withGroupLock(candidate.groupId, async () => {
                // 阻断 2 修复（2026-12-15，第 1 轮返修）：候选只是进锁前的快照。
                // 锁内必须重新读取最新状态并重验全部解散资格（全部引用 done、
                // doneAt 合法且非未来、最晚 doneAt 严格 > 解散窗口），任一不满足即放弃。
                // t_e1f64b57：锁内现取最新配置（等锁期间窗口可能被修改）；设置若
                // 在锁内变为损坏则显式跳过本次解散（绝不用巡检开始时的旧快照值）。
                const latestSettings = boardSettings.get();
                if (!latestSettings) {
                  note('warn', '群 ' + candidate.groupId + ' 锁内重验时看板设置已损坏，跳过本次解散（在看板设置中重新保存，下轮巡检处理）');
                  return;
                }
                const recheck = store.dissolveCandidates(Date.now(), settingsDaysToMs(latestSettings.groupDissolveAfterDays));
                const alive = recheck.candidates.find((c) => c.groupId === candidate.groupId);
                if (!alive) {
                  note('info', '群 ' + candidate.groupId + ' 锁内重验不再满足解散资格（等待锁期间状态已变化），跳过本次解散');
                  return;
                }
                const refs = store.tasks.filter((task) => hasRealGroup(task) && task.groupId === candidate.groupId);
                if (refs.length === 0) return;
                const first = refs[0];
                await withBoardGate(() => store.recordGroupDissolve(first.id, {
                  groupId: alive.groupId,
                  groupName: alive.groupName,
                  doneAt: alive.doneAt,
                  attemptAt: new Date().toISOString(),
                }));
                let result;
                try {
                  result = await roster.deleteRoomIfIdle(candidate.groupId);
                } catch (err) {
                  const message = err instanceof Error ? err.message : String(err);
                  note('warn', '解散群失败（群 ' + candidate.groupId + '）：' + message + '，下轮巡检重试');
                  return;
                }
                if (!result || typeof result !== 'object' || !['deleted', 'missing', 'deferred'].includes(result.status)) {
                  note('warn', '解散群返回无法识别的结果（群 ' + candidate.groupId + '），下轮巡检重试');
                  return;
                }
                if (result.status === 'deferred') {
                  // 顺延原因写入解散审计（下轮重试时覆盖更新），绝不静默。
                  try {
                    await withBoardGate(() => store.recordGroupDissolve(first.id, {
                      groupId: alive.groupId,
                      groupName: alive.groupName,
                      doneAt: alive.doneAt,
                      attemptAt: new Date().toISOString(),
                    }, { status: 'deferred', reason: String(result.reason ?? 'unknown') }));
                  } catch (err) {
                    note('warn', '解散审计回写失败（群 ' + candidate.groupId + '）：' + (err instanceof Error ? err.message : String(err)));
                  }
                  note('info', '群 ' + candidate.groupId + ' 顺延解散（' + String(result.reason ?? 'unknown') + '），下轮巡检重试');
                  return;
                }
                // deleted / missing → 对全部引用任务做宿主权威归档确认。
                for (const task of refs) {
                  if (task.status !== 'done') continue;
                  try {
                    await withBoardGate(() => store.confirmGroupArchived(task.id, { groupId: alive.groupId, doneAt: String(task.doneAt ?? '') }, {
                      groupId: alive.groupId,
                      groupName: alive.groupName,
                      attemptAt: new Date().toISOString(),
                      result: result.status === 'deleted'
                        ? { status: 'deleted', id: String(result.id ?? candidate.groupId), name: String(result.name ?? ''), deletedAt: String(result.deletedAt ?? '') }
                        : { status: 'missing' },
                    }));
                  } catch (err) {
                    note('warn', '归档确认回写失败（任务 ' + task.id + '，群 ' + candidate.groupId + '）：' + (err instanceof Error ? err.message : String(err)));
                  }
                }
                // t_e1f64b57：日志天数按锁内现取配置动态格式化（默认 3 天时与黄金断言文案兼容）。
                note('info', '已解散超过 ' + latestSettings.groupDissolveAfterDays + ' 天的关联群：' + candidate.groupId + (result.status === 'deleted' ? '（' + String(result.name ?? '') + '）' : '（宿主已无此群）'));
              });
            } catch (err) {
              note('warn', '解散群 ' + candidate.groupId + ' 异常：' + (err instanceof Error ? err.message : String(err)) + '，下轮巡检重试');
            }
          }
        }
      } catch (err) {
        note('warn', '自动解散阶段失败：' + (err instanceof Error ? err.message : String(err)));
      }
      // ④ done 任务到期清理（窗口可配置，默认 7 天；带独立保护）。
      // t_e1f64b57：设置损坏 → 跳过（本轮开头已显式告警，此处不重复）。
      try {
        if (sweepSettingsOk) {
          const retentionDays = boardSettings.get().doneTaskRetentionDays;
          const swept = await withBoardGate(() => store.sweepExpiredDone(settingsDaysToMs(retentionDays)));
          if (swept.skippedInvalid.length > 0) {
            note('warn', '以下 done 任务缺少可解析时间戳，已跳过清理：' + swept.skippedInvalid.join(', '));
          }
          if (swept.removed.length > 0) note('info', '已清理超过 ' + retentionDays + ' 天的 done 任务：' + swept.removed.join(', '));
        }
      } catch (err) {
        note('warn', 'done 任务清理失败：' + (err instanceof Error ? err.message : String(err)));
      }
      // ⑤ 疯狂态停摆巡检（t_7b9d4194）：仅 crazy 执行——
      //  a) 回收「doing 但无关联真实群 / 群已丢失」的孤儿单（看似 doing 实际无人跟进）→ 移回 todo；
      //  b) 全员停摆（无在跑真实任务）但仍有未完成任务 → 按冷却唤醒主管 antigravity 推动。
      // 停摆与否以宿主权威名册的群活动状态为准（active/idle/missing/unknown），不靠看板快照推断；
      // 任一状态无法确认（unknown）→ 本轮整体跳过唤醒与回收。plan 缓存区不计入停摆未完成。
      try {
        const crazyNow = humanStatusWatcher.isCrazy();
        if (lastCrazyLogged !== crazyNow) {
          sweepStdoutWrite('crazy-state', crazyNow ? '进入疯狂态' : '退出疯狂态');
          lastCrazyLogged = crazyNow;
        }
        if (crazyNow) {
          // taskId -> { state, groupId }：名册查询结果必须与查询当时绑定的 groupId 记录，
          // 回收前据此识别「查询期间换绑到新群」的竞态，避免把旧群的 missing 状态套用到新群。
          const roomState = new Map();
          let inconclusive = false;
          // 群绑定一致性比较：覆盖 null↔groupId、旧群→新群。查询时记录的群与当前任务
          // 绑定只要发生变化，一律保守视为换绑中，不套用旧查询结果。阶段一重查、阶段二
          // 核对、锁内回收复核与派发前复核复用同一口径。
          const bindingChanged = (rec, task) => {
            const had = Boolean(rec && rec.groupId);
            const now = hasRealGroup(task);
            if (had !== now) return true; // null → groupId / groupId → null
            return now && had && rec.groupId !== task.groupId; // 旧群 → 新群
          };
          // 启动宽限：进程恢复后前 N 轮 / 时间窗内名册尚未就绪；宽限内不主动唤醒，到期复查。
          const bootNow = Date.now();
          const inGrace = (bootNow - bootAt < STALL_GRACE_MS) && (sweepRunCount <= STALL_GRACE_MAX_RUNS);
          const doingTasks = store.tasks.filter((t) => t.status === 'doing');
          sweepStdoutWrite('crazy-enter', 'doing=' + doingTasks.length + ' run=' + sweepRunCount + (inGrace ? ' [启动宽限内]' : ' [宽限外]'));

          // 阶段一（查询，写锁外）：先查快照面，再补查快照外新增；orphan/missing 候选锁外重查一次
          // 最新名册。本阶段只读名册与看板状态，不写回任何任务。
          const ensureState = async (task) => {
            if (roomState.has(task.id)) return;
            if (!hasRealGroup(task)) { roomState.set(task.id, { state: 'orphan', groupId: null }); return; }
            const state = await resolveRoomActive(task.groupId);
            if (disposed) return; // 挂起期间卸载：丢弃查询结果
            roomState.set(task.id, { state, groupId: task.groupId });
            if (state === 'unknown') inconclusive = true;
          };
          for (const task of doingTasks) await ensureState(task);
          const latestDoing = store.tasks.filter((t) => t.status === 'doing');
          for (const task of latestDoing) await ensureState(task);
          // 孤儿候选锁外重查（第二次查询）：回写最新名册状态；任一 unknown → inconclusive，
          // 汇总后统一进入阶段三判定，不在重查途中先回收其他任务。
          for (const orphan of latestDoing) {
            const rec = roomState.get(orphan.id);
            if (!rec || !(rec.state === 'orphan' || rec.state === 'missing')) continue;
            const preFresh = store.get(orphan.id);
            if (!preFresh || preFresh.status !== 'doing') continue;
            if (!hasRealGroup(preFresh)) continue; // 原本无真实群：保持 orphan，不查名册
            if (bindingChanged(rec, preFresh)) continue; // 绑定已变化：阶段二判定
            const recheck = await resolveRoomActive(preFresh.groupId);
            if (disposed) return; // 名册查询挂起期间插件已卸载：丢弃本轮结果，不写盘、不派发
            roomState.set(orphan.id, { state: recheck, groupId: preFresh.groupId });
            if (recheck === 'unknown') inconclusive = true;
          }
          if (disposed) return;

          // 复核最新完整 doing 集合：缺有效记录、状态不明（unknown）→ inconclusive；
          // 绑定不一致 → 换绑中（rebound，视为在跑，不回收、不计停摆）。
          const reconcile = () => {
            const finalDoing = store.tasks.filter((t) => t.status === 'doing');
            const rebound = new Set();
            let bad = false;
            for (const t of finalDoing) {
              const rec = roomState.get(t.id);
              if (!rec || rec.state === 'unknown') { bad = true; continue; }
              if (bindingChanged(rec, t)) { rebound.add(t.id); continue; }
            }
            return { finalDoing, reboundIds: rebound, inconclusive: bad };
          };
          // 阶段二（一致性核对，写入前，写锁外）：重读最终任务面，逐个核对有效、一致的查询结果。
          let stage2 = reconcile();
          if (stage2.inconclusive) inconclusive = true;
          let { finalDoing, reboundIds } = stage2;
          if (inconclusive) {
            const graceTag = inGrace ? '启动宽限内' : '宽限外：宽限已过仍无法确认，下一轮复查';
            note('warn', '停摆巡检：群活动状态无法确认，本轮跳过唤醒与孤儿回收');
            sweepStdoutWrite('inconclusive', graceTag + ' doing=' + finalDoing.length + ' 状态无法确认，跳过唤醒与回收');
            // 宽限内仍无法确认：排一个宽限到期时刻的主动复查；已出宽限则交给常规周期。
            if (inGrace) scheduleGraceRecheck(); else clearGraceRecheck();
          } else {
            clearGraceRecheck(); // 本轮已确认，取消挂起的宽限复查
            if (disposed) return;
            // 阶段三（写入 / 决策）：一致性已在阶段二核对通过。孤儿回收在板门锁内二次核对后执行；
            // 换绑中任务不回收。锁内核对防御并发准入、预留驱动、手动改态相互覆盖。
            const orphans = finalDoing.filter((t) => {
              const rec = roomState.get(t.id);
              return rec && !reboundIds.has(t.id) && (rec.state === 'orphan' || rec.state === 'missing');
            });
            for (const orphan of orphans) {
              if (disposed) return; // 卸载后中止回收，剩余孤儿不再写盘
              const rec = roomState.get(orphan.id) || {};
              try {
                await withBoardGate((checkDoing) => {
                  if (disposed) return; // 等锁期间卸载：回调内再核，不写盘、不回收
                  const fresh = store.get(orphan.id);
                  if (!fresh || fresh.status !== 'doing') return; // 已被其他流程改走
                  // 等锁期间换绑 / 解绑 / 新绑：放弃回收（与阶段二同一比较口径）。
                  if (bindingChanged(rec, fresh)) return;
                  checkDoing({ taskId: orphan.id, consumeReservation: false }); // 同单在途预留去重
                  // 回收回 todo 必须同时解绑旧群：否则 todo 仍带旧 groupId，自动准入只选
                  // 无真实群绑定的 todo，任务看似已回收、实际无法补位。
                  store.update(orphan.id, {
                    status: 'todo',
                    group: null,
                    groupId: null,
                    groupMovePending: null,
                  });
                });
                note('info', '孤儿 doing 任务无关联真实群，已解绑并移回 todo：' + orphan.id);
              } catch (err) {
                note('warn', '孤儿 doing 回收失败（任务 ' + orphan.id + '）：' + (err instanceof Error ? err.message : String(err)));
              }
            }
            // 派发前最终复核（P1-2）：回收 await 板门锁、预留读取 await 期间可能新增活跃
            // doing。最终派发前再核对一次最新完整 doing；任一缺有效记录 / 状态不明，本轮
            // 保守不唤醒。换绑中（rebound）任务视为在跑，不计停摆。
            const stage3 = reconcile();
            const preDispatchInconclusive = stage3.inconclusive;
            if (!preDispatchInconclusive) { reboundIds = stage3.reboundIds; finalDoing = stage3.finalDoing; }
            if (preDispatchInconclusive) {
              sweepStdoutWrite('inconclusive', '派发前复核：存在未取得有效状态的 doing，本轮跳过唤醒');
            }
            // b) 停摆判定：在跑 = 宿主确认 active；idle/missing/orphan 都不计在跑。
            // 基于最新任务面重算在跑集合：已回收回 todo 的任务剔除；换绑中任务视为在跑。
            const activeDoing = store.tasks.filter((t) => t.status === 'doing' && (reboundIds.has(t.id)
              || (roomState.get(t.id) && roomState.get(t.id).state === 'active')));
            const unfinished = store.tasks.filter((t) => t.status === 'todo' || t.status === 'doing');
            // 唤醒前复核：无活跃 doing（activeDoing=0）、无在途派发、无恢复中工作（宿主 active
            // 即 live work；idle/missing/orphan 代表无 live work）。任一不满足则本轮不唤醒。
            // 预留按权威状态分类：在途/退避/不明（pending）抑制唤醒；隔离/熔断（isolated）
            // 不静默阻断兜底，单独告警。优先调度器内存权威态，不可用时降级磁盘条目同口径分类。
            let pendingReservations = [];
            let isolatedReservations = [];
            let reservationReadFailed = false;
            try {
              // 磁盘持久化镜像先读：损坏/非数组直接 fail-closed。内存权威态与磁盘按 taskId 合并，
              // 内存优先；任一来源不可用不影响另一来源分类。
              const diskReservations = reservationStore.read();
              let memReservations = [];
              if (typeof crazyDispatcher.getReservations === 'function') {
                memReservations = crazyDispatcher.getReservations();
              }
              const byId = new Map();
              let malformed = 0;
              for (const r of [...diskReservations, ...memReservations]) {
                if (!isValidReservation(r)) { malformed++; continue; }
                byId.set(r.taskId, r);
              }
              // 残缺 / 非法预留条目：调度器可能已整体判加载失败、内存预留为空。此处不得静默
              // 跳过把磁盘误当「无在途」，按预留未决 fail-closed，本轮保守不唤醒。
              if (malformed > 0) reservationReadFailed = true;
              const classified = classifyReservations([...byId.values()], Date.now());
              pendingReservations = classified.pending;
              isolatedReservations = classified.isolated;
            } catch (err) {
              reservationReadFailed = true;
              const detail = err instanceof Error ? err.message : String(err);
              note('warn', '停摆巡检：在途预留读取失败，本轮保守不唤醒：' + detail);
              sweepStdoutWrite('reservation-read-fail', '在途预留读取失败，保守不唤醒：' + detail);
            }
            sweepStdoutWrite('stall-state', 'activeDoing=' + activeDoing.length + ' unfinished=' + unfinished.length
              + ' pendingReservation=' + pendingReservations.length + ' isolatedReservation=' + isolatedReservations.length
              + (reservationReadFailed ? ' [预留读取失败]' : ''));
            if (preDispatchInconclusive) {
              sweepStdoutWrite('pending-reservation', '派发前复核未决，保守等待下一轮，本轮不唤醒主管');
            } else if (reservationReadFailed) {
              sweepStdoutWrite('pending-reservation', '预留读取未决，保守等待调度器补位，本轮不唤醒主管');
            } else if (pendingReservations.length > 0) {
              sweepStdoutWrite('pending-reservation', '在途派发/退避/结果不明预留 ' + pendingReservations.length + ' 条，等待调度器补位，本轮不唤醒主管');
            } else if (!disposed && activeDoing.length === 0 && unfinished.length > 0) {
              if (isolatedReservations.length > 0) {
                sweepStdoutWrite('isolated-reservation', '隔离/熔断预留 ' + isolatedReservations.length + ' 条待人工/原键接管，纳入兜底跟进，不静默阻断');
              }
              const now = Date.now();
              if (now - lastStallWakeAt >= STALL_WAKE_COOLDOWN_MS) {
                const dsh = getDshService();
                if (dsh && typeof dsh.dispatch === 'function') {
                  lastStallWakeAt = now; // 先占冷却；派发失败回滚，下轮重试
                  try {
                    const summary = unfinished
                      .map((t) => t.id + ' ' + t.title)
                      .slice(0, 10)
                      .join('；');
                    const prompt = '【停摆跟进】疯狂模式下所有 bot 已停止，但仍有 ' + unfinished.length + ' 个任务未完成：' + summary
                      + '。请检查各群进展，推动未完成任务继续推进。';
                    await dsh.dispatch({ bot: 'antigravity', prompt, taskId: 'stall-wake' });
                    note('info', '全员停摆，已唤醒 antigravity 跟进（未完成 ' + unfinished.length + ' 个）');
                    sweepStdoutWrite('stall-wake', '已唤醒 antigravity（未完成 ' + unfinished.length + ' 个）');
                  } catch (err) {
                    lastStallWakeAt = 0; // 派发失败不锁死冷却，下轮巡检可重试
                    note('warn', '停摆唤醒派发失败，冷却已回滚（未完成 ' + unfinished.length + ' 个）：' + (err instanceof Error ? err.message : String(err)));
                    sweepStdoutWrite('stall-wake-fail', '派发失败，冷却回滚：' + (err instanceof Error ? err.message : String(err)));
                  }
                } else {
                  note('warn', '停摆唤醒：宿主派发不可用，本轮跳过（未完成 ' + unfinished.length + ' 个）');
                  sweepStdoutWrite('dispatch-unavailable', '宿主派发不可用，本轮跳过（未完成 ' + unfinished.length + ' 个）');
                }
              } else {
                const remainMs = Math.max(0, STALL_WAKE_COOLDOWN_MS - (now - lastStallWakeAt));
                sweepStdoutWrite('cooldown-skip', '冷却中（剩余约 ' + Math.ceil(remainMs / 1000) + 's），本轮不唤醒主管');
              }
            }
          }
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const mode = (typeof humanStatusWatcher.readMode === 'function') ? humanStatusWatcher.readMode() : 'unknown';
        const problem = err && err.name ? err.name : 'Error';
        note('warn', '停摆巡检阶段失败：' + detail);
        // 观测字段：当前模式 + 错误类别（不含任务正文 / 密钥）。
        sweepStdoutWrite('sweep-error', '停摆巡检阶段失败 mode=' + mode + ' problem=' + problem + '：' + detail);
      }
    } finally {
      sweeping = false;
      lastSweepAt = Date.now();
      // 阶段二 B-2：巡检结束也是唤醒触发点（在途预留对账 / 容量自然收敛）。
      // 卸载后不再唤醒调度器。
      if (!disposed) wakeCrazyDispatcher();
    }
    })();
    return sweepDone;
  }

  // 读接口兜底触发（节流 3s）：看板开着就顺带做一次维护。
  function maybeSweepOnRead() {
    if (disposed) return;
    if (Date.now() - lastSweepAt < SWEEP_THROTTLE_MS) return;
    runMaintenanceSweep();
  }

  // 启动立即跑一次 + 每 5 分钟一次；插件卸载时清定时器。
  try {
    runMaintenanceSweep();
  } catch {
    /* 已在 runMaintenanceSweep 内部兜底 */
  }
  const sweepTimer = setInterval(() => runMaintenanceSweep(), SWEEP_INTERVAL_MS);
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      disposed = true; // 失效：后续异步回调 / 定时器 / 写盘 / 派发一律跳过
      try { clearInterval(sweepTimer); } catch { /* best effort */ }
      clearGraceRecheck();
      try { if (typeof humanStatusWatcher.close === 'function') humanStatusWatcher.close(); } catch { /* best effort */ }
    }, 'dsh-mini-board: sweep timer');
  }

  // ---- 群公告写入（2026-12-14，用户需求：拉群即写群公告，不建 group_goal）----
  //
  // 宿主事实（只读核实）：
  // - POST /api/bot { endpoint: 'create-room' } 只透传 members/name/avatar/section/sectionId/admin
  //   （ds-bot/src/host/channel.js 的 create-room 分支）→ **不接收 notice，传了也被丢弃**；
  // - POST /api/bot { endpoint: 'update-room' } 接收 notice（同一文件 update-room 分支）→ 唯一写入口；
  // - 底层 rt.createRoom 本身支持 notice（roster.js createRoom 参数），但网页端这条路径不透传。
  // 因此：建群成功后必须补调一次 update-room 写入群公告。
  //
  // 为什么由插件服务端代劳：浏览器侧再发一次 /api/bot 会改变既有调用序列
  // （原有黄金回归锁死了 ['state','create-room','send']），而服务端与宿主同进程，
  // 可以用入站请求的 Host/cookie 原样转发一次本地调用。
  // cookie 按 Host authority 绑定（dsh-webui-auth 说明），所以 Host 必须原样带过。

  function hostBotApiError(payload, status) {
    const error = payload && payload.error;
    if (typeof error === 'string' && error !== '') return error;
    if (error && typeof error.message === 'string' && error.message !== '') return error.message;
    return '宿主 API 返回 HTTP ' + status;
  }

  function postHostBotApi(req, payload) {
    const socket = req && req.socket;
    const port = socket && Number.isInteger(socket.localPort) ? socket.localPort : 0;
    if (port <= 0) {
      return Promise.resolve({ ok: false, status: 0, error: '宿主 API 地址不可用（本地请求上下文缺失）' });
    }
    const headers = (req && req.headers) || {};
    const host = typeof headers.host === 'string' ? headers.host : '';
    const cookie = typeof headers.cookie === 'string' ? headers.cookie : '';
    if (host === '' || cookie === '') {
      return Promise.resolve({ ok: false, status: 0, error: '缺少宿主会话凭据，无法写入群公告' });
    }
    const body = JSON.stringify(payload);
    const requestHeaders = {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      host,
      cookie,
    };
    for (const key of ['origin', 'referer', 'user-agent']) {
      const value = headers[key];
      if (typeof value === 'string' && value !== '') requestHeaders[key] = value;
    }
    return new Promise((resolve) => {
      const request = http.request(
        { host: '127.0.0.1', port, method: 'POST', path: '/api/bot', headers: requestHeaders },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed = null;
            try { parsed = JSON.parse(text); } catch { parsed = null; }
            const status = response.statusCode || 0;
            if (parsed && parsed.ok === true) resolve({ ok: true, status, value: parsed.value });
            else resolve({ ok: false, status, error: hostBotApiError(parsed, status) });
          });
        },
      );
      request.on('error', (err) => {
        resolve({ ok: false, status: 0, error: '调用宿主 API 失败：' + (err instanceof Error ? err.message : String(err)) });
      });
      request.setTimeout(5000, () => { request.destroy(new Error('宿主 API 调用超时')); });
      request.end(body);
    });
  }

  async function writeGroupNotice(req, groupId, notice) {
    const result = await postHostBotApi(req, { endpoint: 'update-room', payload: { id: groupId, notice } });
    if (result.ok === true) return { written: true, status: result.status, error: '' };
    return { written: false, status: result.status, error: String(result.error || '未知错误') };
  }

  // Bot 名册解析（单一真源，2026-12-14 缺陷修复 2）：/api/meta 与服务端建群
  // 必须严格采用完全一致的名册优先级，两条路径共用 resolveBotRoster() 唯一实现：
  // 1) 宿主注入的 dsh.listBots()（有效非空名册才采纳）；
  // 2) 宿主 state.json 的 bots 字典（readHostBotsFile，与宿主 list_bots 同源，只读）
  //    ——本部署的实际路径；
  // 3) config.bots 显式兜底名单 → DEFAULT_BOTS。
  // 各级都必须给出宿主真实注册名（如 'Chief'），大小写错会让看板选人时报「找不到 Bot」。
  // 旧实现 /api/meta 优先 dsh.listBots()、建群却优先读 state.json：listBots() 返回
  // 只在服务中存在的 Bot 时，下拉可选但建群 400——两条路径的名册必须同源。
  async function resolveBotRoster() {
    try {
      const dsh = getDshService();
      if (dsh && typeof dsh.listBots === 'function') {
        const list = await dsh.listBots();
        if (Array.isArray(list)) {
          // 先过滤无效条目（{} / 空名 / 非对象）再采纳：只有拿到**有效非空**名册
          // 才用它，否则继续回退——空名册会被读成「团队里一个 Bot 都没有」，
          // 把真实 Bot 全部从选人列表里抹掉，比报错更坏。
          const names = extractBotNames(list);
          if (names.length > 0) return names.map((name) => ({ id: '', name }));
        }
      }
    } catch {
      // 宿主未提供或调用失败：继续走 state.json 名册
    }
    const host = readHostBots();
    if (host !== null && host.bots.length > 0) return host.bots;
    const configured = extractBotNames(config.bots);
    if (configured.length > 0) return configured.map((name) => ({ id: '', name }));
    // 兜底名单恒非空：名册绝不为空。
    return DEFAULT_BOTS.map((name) => ({ id: '', name }));
  }

  // /api/meta 的选人选项：与服务端建群同源（resolveBotRoster），仅形态不同（纯名字数组）。
  async function resolveAvailableBots() {
    const roster = await (bridgeAvailable() ? resolveBridgeRoster() : resolveBotRoster());
    return roster.map((bot) => bot.name);
  }

  async function dispatchToBot(task) {
    if (!task) throw httpError('任务不存在', 409, 'mini-board/conflict');
    // t_91a1f5c4：plan 缓存区任务不可派发——须先手动移入 todo，禁止经 dispatch /
    // autoDispatch 旁路进入在途预留或建群。
    if (task.status === 'plan') {
      throw httpError('plan 缓存区任务不可派发，请先手动移入 todo', 409, 'mini-board/conflict');
    }
    if (!task.assignee) return updateBoardTask(task.id, { dispatchStatus: 'idle' });
    const prompt = buildBotPrompt(task, basePath);
    const dsh = getDshService();
    const dispatch = dsh && typeof dsh.dispatch === 'function';
    if (!dispatch && !config.dispatchCommand) return updateBoardTask(task.id, { dispatchStatus: 'queued' });
    let admitted;
    if (task.status === 'todo') {
      admitted = await withBoardGate(checkDoing => {
        if (store.get(task.id)?.status !== 'todo') return null;
        checkDoing({ taskId: task.id });
        return store.update(task.id, { status: 'doing' });
      }, { mayEnterDoing: true });
      if (!admitted) throw httpError('派发前任务状态已变更', 409, 'mini-board/conflict');
    }
    try {
      if (dispatch) {
        await dsh.dispatch({ bot: task.assignee, prompt, taskId: task.id });
      } else {
        const cmd = config.dispatchCommand
          .replaceAll('{{id}}', task.id)
          .replaceAll('{{bot}}', task.assignee)
          .replaceAll('{{title}}', JSON.stringify(task.title))
          .replaceAll('{{prompt}}', JSON.stringify(prompt));
        const child = spawn(cmd, { shell: true, detached: true, stdio: 'ignore' });
        child.unref();
      }
    } catch (error) {
      const failed = await withBoardGate(() => store.update(task.id, {
        ...(admitted && store.get(task.id) === admitted ? { status: 'todo' } : {}),
        dispatchStatus: 'failed',
        result: '派发失败: ' + error.message,
      }));
      wakeCrazyDispatcher();
      return failed;
    }
    return updateBoardTask(task.id, { dispatchStatus: 'dispatched' });
  }

  async function createGroupForTask(task, options = {}) {
    const current = store.get(task.id);
    if (!current) throw httpError('任务已不存在', 409, 'mini-board/conflict');
    if (hasRealGroup(current)) {
      if (current.group?.status === 'created_unsent') {
        throw httpError('任务已有未确认首发的历史群，请在宿主核对原群', 409, 'mini-board/conflict');
      }
      return current;
    }
    if (!bridgeAvailable()) throw httpError('宿主桥接服务不可用', 503, 'mini-board/unavailable');
    const roster = await resolveBridgeRoster();
    if (!roster.length) throw httpError('宿主名册不可用', 503, 'mini-board/unavailable');
    const rawRoles = normalizeRoles(options.roles || current.roles || {});
    if (!rawRoles.owner.length && current.assignee) rawRoles.owner = [current.assignee];
    let roles;
    try {
      // 6 角色逐一按名册归一（t_39732d30 扩 6）：空位角色归一后仍为 []。
      roles = {};
      for (const key of ROLE_KEYS) {
        roles[key] = canonicalizeBotNames(roster, rawRoles[key]);
      }
    } catch (error) {
      throw Object.assign(new Error(error.message, { cause: error }), { code: 'mini-board/invalid' });
    }
    const byName = new Map(roster.map(bot => [bot.name.trim(), bot]));
    const members = [...new Map(ROLE_KEYS.flatMap((key) => roles[key]).map(name => {
      const bot = byName.get(name);
      return [bot.id, bot];
    })).values()];
    if (!roles.owner.length || members.length < 2 || members.length > 12 || members.some(bot => bot.private === true)) {
      throw httpError('请选有效 Owner 及 2 至 12 位可入群的不同 Bot', 400, 'mini-board/invalid');
    }
    const chosen = { ...current, roles };
    const spec = {
      taskId: current.id,
      name: String(options.groupName || '[' + current.id + '] ' + current.title).slice(0, 60),
      memberIds: members.map(bot => bot.id),
      adminId: byName.get(roles.owner[0]).id,
      notice: buildAssignedNotice(chosen, roles),
    };
    await crazyDispatcher.createManualGroup(current, {
      spec, firstText: buildGroupGoal(chosen, basePath), roles,
      members: members.map(({ id, name }) => ({ id, name })),
    });
    const updated = store.get(current.id);
    await rememberManualAssignee(updated);
    wakeCrazyDispatcher();
    return updated;
  }

  /**
   * 统一 Node HTTP 请求处理器（webServer prefix 路由 handler）。
   * 兼容两种宿主形态：handler 收到带前缀完整路径，或宿主已剥掉前缀。
   * @returns {boolean} true=已处理；false=不属于本插件（理论上不会发生，兜底）
   */
  async function handlePluginRequest(req, res) {
    // 鉴权恒定 required、由宿主 webui-auth 层强制；handler 不再做 IP 闸——
    // 回环绑定 + TCP 隧道下 peer 恒为 127.0.0.1，IP 闸永不命中，只留死代码与
    // 未来 req.ip（XFF 可投毒）兜底的隐患。
    const fullUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const rawPath = fullUrl.pathname;
    let subPath;
    if (rawPath === basePath || rawPath.startsWith(basePath + '/')) {
      subPath = rawPath.slice(basePath.length) || '/';
    } else if (rawPath.startsWith('/')) {
      subPath = rawPath; // 宿主已剥前缀：直接作子路径
    } else {
      return false;
    }
    const method = (req.method || 'GET').toUpperCase();

    try {
      if (method === 'GET' && (subPath === '/' || subPath === '')) {
        const html = renderBoardHtml({ basePath, dshHomeUrl: config.dshHomeUrl });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return true;
      }

      if (method === 'GET' && subPath === '/api/meta') {
        const bots = await resolveAvailableBots();
        // 阶段二 B-2：增量返回服务端「上次分配」记忆与宿主桥接可用性（既有断言
        // 只查 bots/statuses，增量字段向后兼容）。
        let lastAssignee = null;
        try { lastAssignee = lastAssigneeStore.read(); } catch { lastAssignee = null; }
        sendJson(res, 200, {
          bots,
          statuses: VALID_STATUSES,
          categories: TASK_CATEGORIES,
          basePath,
          lastAssignee,
          hostBridge: { enabled: bridgeAvailable() },
          // t_e1f64b57：增量设置快照（done 列提示等动态展示用）；既有断言只查
          // bots/statuses，增量字段向后兼容。
          settings: boardSettings.publicView(),
        });
        return true;
      }

      // t_e1f64b57：看板设置读写（鉴权继承 boardAuthRule，恒定 required，不另做）。
      // GET 返回三项 + version + ok 状态；损坏时 ok=false + error（values=null），
      // 界面据此显示警告并引导重新保存恢复。
      if (method === 'GET' && subPath === '/api/settings') {
        sendJson(res, 200, boardSettings.publicView());
        return true;
      }

      // PUT 整组读写：请求体必须恰好携带三字段（缺字段/字符串/小数/null/0/负数/
      // 未知键 → 400，错误指明字段）；落盘失败 → 500，内存与磁盘保持上次生效值。
      // 成功后唤醒调度器对账并发变化（降档自然收敛 / 升档补位）；解散/清理窗口
      // 变化由既有 5 分钟巡检消费（TL 设计：不新增机制）。
      if (method === 'PUT' && subPath === '/api/settings') {
        const body = await readJsonBody(req);
        const result = await boardSettings.set(body);
        if (!result.ok) {
          sendJson(res, result.status, { error: result.error });
          return true;
        }
        wakeCrazyDispatcher();
        sendJson(res, 200, boardSettings.publicView());
        return true;
      }

      if (method === 'GET' && subPath === '/api/tasks') {
        const status = fullUrl.searchParams.get('status') || undefined;
        const assignee = fullUrl.searchParams.get('assignee') || undefined;
        const category = fullUrl.searchParams.get('category') || undefined;
        maybeSweepOnRead();
        sendJson(res, 200, { tasks: store.list({ status, assignee, category }) });
        return true;
      }

      if (method === 'POST' && subPath === '/api/tasks') {
        const body = await readJsonBody(req);
        const requestedStatus = body.status || 'todo';
        // 状态前置严格校验：非空非法值显式 400，绝不静默回落 todo（与 host create 同口径）。
        if (requestedStatus !== '' && !VALID_STATUSES.includes(requestedStatus)) {
          throw httpError('invalid status: ' + requestedStatus + ' (allowed: ' + VALID_STATUSES.join(' | ') + ')', 400, 'mini-board/invalid');
        }
        // 开关严格布尔：前置校验与触发分支共用同一布尔值，非法类型直接 400。
        const wantsDispatch = strictFlag(body.autoDispatch, 'autoDispatch');
        const wantsGroup = strictFlag(body.autoCreateGroup, 'autoCreateGroup');
        // t_91a1f5c4：plan 缓存区任务不能在落盘前自动派发/建群——互斥校验在创建前完成。
        if (requestedStatus === 'plan' && (wantsDispatch || wantsGroup)) {
          throw httpError('plan 缓存区任务不能自动派发或建群，请先移入 todo', 409, 'mini-board/conflict');
        }
        // t_39732d30：角色意图（body.roles，键缺席=未显式指定）→ 双缺席键填默认 Bot
        //（按宿主可用名册门禁）；显式提供的键（哪怕 []/null/「-」）保持显式跳过语义，
        // 绝不回填默认。store.create 本身保持纯存储语义不填默认。
        const roles = applyDefaultRoles(body.roles, await resolveAvailableBots());
        let task = await createBoardTask({
          title: body.title,
          description: body.description,
          assignee: body.assignee,
          roles,
          category: body.category,
          status: wantsGroup && requestedStatus === 'doing' ? 'todo' : requestedStatus,
          source: body.source || 'localhost-api',
        });
        if (wantsGroup) {
          task = await createGroupForTask(task, { groupName: body.groupName });
        } else if (wantsDispatch && task.assignee) {
          task = await dispatchToBot(task);
        }
        // 阶段二 B-2：人工建单成功 → 持久化「上次分配」并唤醒调度器。
        if (!wantsGroup) await rememberManualAssignee(task);
        wakeCrazyDispatcher();
        sendJson(res, 201, { task });
        return true;
      }

      const groupMatch = subPath.match(/^\/api\/tasks\/([^/]+)\/create-group$/);
      if (method === 'POST' && groupMatch) {
        const task = store.get(decodeURIComponent(groupMatch[1]));
        if (!task) {
          sendJson(res, 404, { error: 'task not found' });
          return true;
        }
        const body = await readJsonBody(req);
        const updated = await createGroupForTask(task, body);
        sendJson(res, 200, { task: updated, group: updated.group });
        return true;
      }

      // 群公告写入（2026-12-14）：建群成功后补写群公告，不建 group_goal。
      // 公告正文由服务端按固定格式自行生成（buildTaskNotice），不信任客户端文本。
      const noticeMatch = subPath.match(/^\/api\/tasks\/([^/]+)\/notice$/);
      if (method === 'POST' && noticeMatch) {
        const id = decodeURIComponent(noticeMatch[1]);
        const task = store.get(id);
        if (!task) {
          sendJson(res, 404, { error: 'task not found' });
          return true;
        }
        const body = await readJsonBody(req);
        const groupId = String(body.groupId ?? task.groupId ?? '').trim();
        if (groupId === '') {
          sendJson(res, 400, { error: '缺少 groupId，无法写入群公告' });
          return true;
        }
        // W78：长 description 必超宿主公告上限——截断并附说明（首条消息不受影响）。
        const notice = clampNotice(buildTaskNotice(task));
        const result = await writeGroupNotice(req, groupId, notice);
        const group = Object.assign({}, task.group || {}, {
          id: groupId,
          notice,
          noticeError: result.written ? '' : result.error,
        });
        // 阻断 2 修复（2026-12-15，第 1 轮返修）：绑定群同样经同群串行锁（旧群+目标群，
        // 字典序防死锁）；阻断 1 修复（2026-12-15，第 2 轮收口）：锁内按最新任务状态重验。
        const updated = await withGroupLocksRevalidated(() => [store.get(id)?.groupId, groupId], () => updateBoardTask(id, { group, groupId }));
        sendJson(res, 200, {
          task: updated,
          written: result.written,
          error: result.written ? '' : result.error,
          status: result.status,
          notice,
        });
        return true;
      }

      const dispatchMatch = subPath.match(/^\/api\/tasks\/([^/]+)\/dispatch$/);
      if (method === 'POST' && dispatchMatch) {
        const task = store.get(decodeURIComponent(dispatchMatch[1]));
        if (!task) {
          sendJson(res, 404, { error: 'task not found' });
          return true;
        }
        const updated = await dispatchToBot(task);
        sendJson(res, 200, { task: updated });
        return true;
      }

      const itemMatch = subPath.match(/^\/api\/tasks\/([^/]+)$/);
      if (itemMatch) {
        const id = decodeURIComponent(itemMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            sendJson(res, 400, { error: '任务更新内容必须是 JSON 对象' });
            return true;
          }
          const synced = await updateTaskAndSyncGroup(id, body);
          if (!synced) {
            sendJson(res, 404, { error: 'task not found' });
            return true;
          }
          // 阶段二 B-2：人工 PATCH 携带 roles 成功 → 持久化「上次分配」；任务状态
          // 变化（含脱离 doing / 转回 todo）→ 唤醒疯狂补位调度器。
          if (body && typeof body === 'object' && body.roles) {
            await rememberManualAssignee(store.get(id));
          }
          wakeCrazyDispatcher();
          sendJson(res, 200, { task: synced.task, groupSync: synced.groupSync });
          return true;
        }
        if (method === 'DELETE') {
          // 阻断 2 修复（2026-12-15，第 1 轮返修）：删除任务必须经同群串行锁——
          // 等待在途解散/移群同步完成后再删，避免并发写宿主与回写落空；阻断 1
          // 修复（2026-12-15，第 2 轮收口）：锁内按最新任务状态重验所需锁集合。
          const ok = await withGroupLocksRevalidated(() => [store.get(id)?.groupId], () => withBoardGate(() => store.remove(id)));
          if (!ok) {
            sendJson(res, 404, { error: 'task not found' });
            return true;
          }
          // 阶段二 B-2：删除任务释放容量 → 唤醒疯狂补位调度器对账。
          wakeCrazyDispatcher();
          sendJson(res, 200, { deleted: true, id });
          return true;
        }
      }

      sendJson(res, 404, { error: 'not found' });
      return true;
    } catch (err) {
      // 阶段二 B-2：桥接错误码 → HTTP 映射（invalid→400、conflict/cancelled→409、
      // room-gone→410、unavailable/unconfirmed→503）；显式 httpStatus 优先；
      // 无码 legacy 错误保持 400。
      const explicitStatus = Number.isInteger(err && err.httpStatus) ? err.httpStatus : 0;
      const mappedStatus = bridgeStatusFromCode(err && typeof err === 'object' ? String(err.code || '') : '');
      sendJson(res, explicitStatus || mappedStatus || 400, { error: err.message || 'bad request', ...(mappedStatus ? { code: err.code } : {}) });
      return true;
    }
  }

  // ---- 看板路由（webServer 服务缺失 → 降级：无路由，其余照常）----
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['webServer'], (scope) => {
        const ws = scope?.webServer;
        if (!ws || typeof ws.register !== 'function') {
          note('debug', 'webServer 服务不可用：看板路由降级（无 ' + basePath + '）');
          return;
        }
        try {
          const dispose = ws.register({
            kind: 'prefix',
            path: basePath,
            auth: boardAuthRule,
            handler: handlePluginRequest,
          });
          if (typeof ctx?.effect === 'function') {
            // CR-F1：effect 函数体立即执行，**返回值**才是卸载 disposer。
            ctx.effect(() => (typeof dispose === 'function' ? dispose : undefined), 'dsh-mini-board: route');
          }
          note('info', '看板路由已注册：' + basePath + '/*（全路由 required：继承 DSH 登录态，无匿名面）');
        } catch (e) {
          note('warn', '看板路由注册失败：' + (e instanceof Error ? e.message : String(e)));
        }
      });
    } catch (e) {
      note('warn', "ctx.inject(['webServer']) 失败：" + (e instanceof Error ? e.message : String(e)));
    }
  } else {
    note('debug', 'ctx.inject 不可用：看板路由未注册');
  }

  // ---- host 工具（tools 服务缺失 / dsh-tools 解析失败 → 降级：无工具，其余照常）----
  // CR-F3：tools.register() 的返回值是 disposer——工具注册在服务自身的 layer，
  // 不随插件 fiber 卸载。必须捕获并在卸载路径回收，否则禁用后工具泄漏。
  let toolDisposers = [];
  let toolsDisposed = false;
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['tools'], async (scope) => {
        try {
          const reg = scope?.tools;
          if (!reg || typeof reg.register !== 'function') return;
          const { defineTool } = await import('@deepseek-ai/dsh-tools');
          const render = (_args, value) => [{ type: 'text', text: value }];
          const defs = [
            {
              name: 'mini_board_list',
              description:
                'Query tasks on the DSH Mini Board kanban (columns: todo/plan/doing/done). ' +
                'Optionally filter by assignee bot name, status, and/or project category. ' +
                'Board UI: ' + basePath + '/ (same-origin in DSH web).',
              parameters: {
                assignee: { type: 'string', description: 'Filter by assignee bot name; omit to return all tasks.' },
                status: { type: 'string', description: 'Filter by status: ' + VALID_STATUSES.join(' | ') },
                category: { type: 'string', description: 'Filter by project category (e.g. dsh/homeworkv2/homeworkv2Us/homeworkv2web/dsh-plug, or a custom name); omit to return all.' },
              },
              output: { schema: { type: 'string' }, render },
              async execute(args = {}) {
                try {
                  maybeSweepOnRead();
                  const tasks = store.list({
                    assignee: args.assignee !== undefined && args.assignee !== null && args.assignee !== '' ? String(args.assignee) : undefined,
                    status: args.status !== undefined && args.status !== null && args.status !== '' ? String(args.status) : undefined,
                    category: args.category !== undefined && args.category !== null && args.category !== '' ? String(args.category) : undefined,
                  });
                  return JSON.stringify({ tasks }, null, 2);
                } catch (e) {
                  return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
                }
              },
            },
            {
              name: 'mini_board_update',
              description:
                'Update a task on the DSH Mini Board kanban: move it between todo/doing/done ' +
                'and/or write a short result/conclusion. Use the task id (t_xxx) from mini_board_list.',
              parameters: {
                id: { type: 'string', required: true, description: 'Task id, e.g. t_1a2b3c4d.' },
                status: { type: 'string', description: 'New status: ' + VALID_STATUSES.join(' | ') },
                category: { type: 'string', description: 'Project category: ' + TASK_CATEGORIES.join(' | ') + '; a custom name is allowed.' },
                result: { type: 'string', description: 'Short result/conclusion text recorded on the task.' },
              },
              output: { schema: { type: 'string' }, render },
              async execute(args = {}) {
                try {
                  const id = String(args.id ?? '').trim();
                  if (!id) return JSON.stringify({ error: 'id is required' });
                  // 阻断 2 修复（2026-12-15，第 2 轮收口）：doneAt 由服务端维护，
                  // 入参显式携带 doneAt 键即拒绝（含 null/undefined 值），绝不静默
                  // 丢弃后继续更新，也不把外部时间戳带入解散计时。
                  if (args && Object.prototype.hasOwnProperty.call(args, 'doneAt')) {
                    return JSON.stringify({ error: 'doneAt 由服务端维护，不能通过外部接口写入' });
                  }
                  // 第 4 轮收口（2026-12-15）：groupMovePending 同样由服务端维护——
                  // 入参显式携带该键（含 null/undefined 值）立即拒绝，绝不执行同请求
                  // 的状态更新，与 doneAt 完全一致；防止伪造待移群标记诱导移群。
                  if (args && Object.prototype.hasOwnProperty.call(args, 'groupMovePending')) {
                    return JSON.stringify({ error: 'groupMovePending 由服务端维护，不能通过外部接口写入' });
                  }
                  const patch = {};
                  if (args.status !== undefined && args.status !== null && args.status !== '') patch.status = String(args.status);
                  if (args.category !== undefined && args.category !== null) patch.category = String(args.category);
                  if (args.result !== undefined && args.result !== null) patch.result = String(args.result);
                  const synced = await updateTaskAndSyncGroup(id, patch);
                  if (!synced) return JSON.stringify({ error: 'task not found: ' + id });
                  return JSON.stringify({ task: synced.task, groupSync: synced.groupSync }, null, 2);
                } catch (e) {
                  // 阶段二 B-2：错误消息附带 HTTP 状态（容量门禁 409 等），便于 Bot 侧排障。
                  const status = e?.httpStatus || bridgeStatusFromCode(e?.code);
                  const suffix = status ? '（HTTP ' + status + '）' : '';
                  return JSON.stringify({ error: (e instanceof Error ? e.message : String(e)) + suffix });
                }
              },
            },
            {
              name: 'mini_board_create',
              description:
                'Create a task on the DSH Mini Board kanban. Only title is required; everything else is ' +
                'optional. Six-role pipeline (owner -> pm -> tl -> rd -> qa -> uat): a role omitted from both ' +
                'the flat args and the roles object is filled with its default pipeline bot (antigravity / ' +
                'codex / minimax-pro / minimax / chief / kimi) when that bot is in the host roster; pass [] ' +
                'or "-" to explicitly skip a role (L1/L2) — an explicit empty value is never defaulted. ' +
                'autoDispatch=true dispatches the new task to the assignee immediately; autoCreateGroup=true ' +
                'creates a group chat for it and takes precedence over autoDispatch (same as POST /api/tasks). ' +
                'Bot names must be exact host-registered names (e.g. "Chief", not "chief"). ' +
                'Board UI: ' + basePath + '/ (same-origin in DSH web).',
              parameters: {
                title: { type: 'string', required: true, description: 'Task title; trimmed, must not be empty.' },
                description: { type: 'string', description: 'Task details / acceptance criteria.' },
                category: { type: 'string', description: 'Project category: ' + TASK_CATEGORIES.join(' | ') + '; a custom name is allowed.' },
                status: {
                  type: 'string',
                  description:
                    'Initial status: ' + VALID_STATUSES.join(' | ') +
                    '. Defaults to todo; a non-empty invalid value is rejected explicitly (no silent fallback).',
                },
                assignee: {
                  type: 'string',
                  description:
                    'Assignee bot name (exact host-registered name, e.g. "Chief"). ' +
                    'Omit or leave empty for an unassigned task.',
                },
                owner: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Owner (team lead) bot names, e.g. antigravity. Merged (deduplicated) with roles.owner.',
                },
                pm: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'PM (project manager) bot names, e.g. codex. Merged (deduplicated) with roles.pm.',
                },
                tl: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'TL (tech lead) bot names, e.g. minimax-pro. Merged (deduplicated) with roles.tl.',
                },
                rd: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'RD (development) bot names, e.g. minimax. Merged (deduplicated) with roles.rd.',
                },
                qa: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'QA (testing) bot names, e.g. chief. Merged (deduplicated) with roles.qa.',
                },
                uat: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'UAT (acceptance) bot names, e.g. kimi. Merged (deduplicated) with roles.uat.',
                },
                roles: {
                  type: 'object',
                  description:
                    'Optional roles object with the six role keys (owner/pm/tl/rd/qa/uat); equivalent to the ' +
                    'flat arrays (both forms are merged and deduplicated per key). A role omitted from both ' +
                    'forms is filled with its default pipeline bot when present in the host roster; pass [] or ' +
                    '"-" to explicitly skip a role (L1/L2) — explicit empty values are never defaulted.',
                  additionalProperties: false,
                  properties: {
                    owner: { type: 'array', items: { type: 'string' } },
                    pm: { type: 'array', items: { type: 'string' } },
                    tl: { type: 'array', items: { type: 'string' } },
                    rd: { type: 'array', items: { type: 'string' } },
                    qa: { type: 'array', items: { type: 'string' } },
                    uat: { type: 'array', items: { type: 'string' } },
                  },
                },
                autoDispatch: {
                  type: 'boolean',
                  description:
                    'Set true to dispatch the new task to the assignee immediately. Requires a dispatch target ' +
                    '(assignee, or owner/rd as fallback via the store.create rule); otherwise an explicit error is ' +
                    'returned before anything is saved. Omit or pass false to skip dispatching.',
                },
                autoCreateGroup: {
                  type: 'boolean',
                  description:
                    'Set true to create a group chat for the new task. Takes precedence over autoDispatch ' +
                    '(same as POST /api/tasks). Omit or pass false to skip group creation.',
                },
                groupName: {
                  type: 'string',
                  description: 'Custom group name when autoCreateGroup is true; defaults to "[<task id>] <title>".',
                },
              },
              output: { schema: { type: 'string' }, render },
              async execute(args = {}) {
                try {
                  // title：trim 后必填（schema required 拦缺失/类型错；这里拦空串与纯空白）。
                  const title = String(args.title ?? '').trim();
                  if (!title) return JSON.stringify({ error: 'title is required' });

                  const description = args.description !== undefined && args.description !== null
                    ? String(args.description)
                    : '';

                  // status 严格校验：store.create() 对非法状态会静默回落 todo，
                  // 因此必须在落库前显式校验并报错（零静默失败）。
                  let status = 'todo';
                  if (args.status !== undefined && args.status !== null && String(args.status).trim() !== '') {
                    status = String(args.status).trim();
                    if (!VALID_STATUSES.includes(status)) {
                      return JSON.stringify({
                        error: 'invalid status: ' + status + ' (allowed: ' + VALID_STATUSES.join(' | ') + ')',
                      });
                    }
                  }
                  // 开关严格布尔：与 HTTP POST 同口径，前置校验与触发分支共用同一布尔值；
                  // 非布尔类型（字符串/数字/对象）显式报错，绝不静默按真值或假值处理。
                  let wantsDispatch;
                  let wantsGroup;
                  try {
                    wantsDispatch = strictFlag(args.autoDispatch, 'autoDispatch');
                    wantsGroup = strictFlag(args.autoCreateGroup, 'autoCreateGroup');
                  } catch (e) {
                    return JSON.stringify({ error: e.message, code: e.code || 'mini-board/invalid' });
                  }
                  // t_91a1f5c4：plan 缓存区任务不能自动派发/建群——落盘前互斥校验。
                  if (status === 'plan' && (wantsDispatch || wantsGroup)) {
                    return JSON.stringify({ error: 'plan 缓存区任务不能 autoDispatch/autoCreateGroup，请先手动移入 todo' });
                  }

                  const assignee = args.assignee !== undefined && args.assignee !== null
                    ? String(args.assignee).trim()
                    : '';

                  // 角色意图合并（t_39732d30：3→6 角色）：扁平参数与 roles 对象按键取并集
                  // 去重（toList 兜底包装单字符串，绝不按字符拆开）；键存在（与值无关——
                  // []/null/空串/「-」/「--」均算显式意图）→ 绝不填默认；仅双缺席的键由
                  // applyDefaultRoles 按宿主可用名册门禁填默认 Bot。
                  const toList = (value) => {
                    if (Array.isArray(value)) return value;
                    if (typeof value === 'string' && value.trim()) return [value];
                    return [];
                  };
                  const rolesArg = args.roles !== undefined && args.roles !== null ? args.roles : null;
                  if (rolesArg !== null && (typeof rolesArg !== 'object' || Array.isArray(rolesArg))) {
                    return JSON.stringify({ error: 'roles must be a JSON object with optional owner/pm/tl/rd/qa/uat arrays' });
                  }
                  const roleIntent = {};
                  for (const key of ROLE_KEYS) {
                    // undefined = 未提供；null/[]/空串/跳过记号 = 显式意图（归一为 []）。
                    const flatPresent = args[key] !== undefined;
                    const nestedPresent = rolesArg !== null && Object.hasOwn(rolesArg, key);
                    if (flatPresent || nestedPresent) {
                      roleIntent[key] = [...toList(rolesArg ? rolesArg[key] : null), ...toList(args[key])];
                    }
                  }
                  const roles = applyDefaultRoles(roleIntent, await resolveAvailableBots());

                  // autoDispatch 前置校验（严禁半成品任务）：store.create() 的 assignee 按
                  // assignee → roles.owner[0] → roles.rd[0] 顺序回落，与此处口径一致；
                  // 全部为空时在落库之前显式报错——HTTP 路径「无 assignee 静默跳过派发」
                  // 的行为在 host 工具上一律不允许。
                  const effectiveAssignee = assignee || roles.owner[0] || roles.rd[0];
                  if (wantsDispatch && !effectiveAssignee) {
                    return JSON.stringify({ error: 'autoDispatch requires assignee' });
                  }

                  let task = await createBoardTask({
                    title, description, assignee, roles,
                    category: args.category,
                    status: wantsGroup && status === 'doing' ? 'todo' : status,
                    source: 'host-tool',
                  });

                  // 副作用与 POST /api/tasks 完全一致：autoCreateGroup 优先于 autoDispatch，
                  // 二者不同时生效；createGroupForTask 自身的名册校验失败会抛错 → 下方 catch。
                  if (wantsGroup) {
                    const groupName = args.groupName !== undefined && args.groupName !== null && String(args.groupName).trim() !== ''
                      ? String(args.groupName).trim()
                      : undefined;
                    task = await createGroupForTask(task, groupName !== undefined ? { groupName } : {});
                  } else if (wantsDispatch) {
                    task = await dispatchToBot(task);
                  }
                  // 阶段二 B-2：人工建单成功 → 持久化「上次分配」并唤醒调度器。
                  if (!wantsGroup) await rememberManualAssignee(task);
                  wakeCrazyDispatcher();
                  return JSON.stringify({ task }, null, 2);
                } catch (e) {
                  // 阶段二 B-2：错误消息附带 HTTP 状态（容量门禁 409 等）。
                  const status = e?.httpStatus || bridgeStatusFromCode(e?.code);
                  const suffix = status ? '（HTTP ' + status + '）' : '';
                  return JSON.stringify({ error: (e instanceof Error ? e.message : String(e)) + suffix });
                }
              },
            },
            {
              name: 'mini_broadcast_archive',
              description: '按广播 ID 归档（或反归档恢复）收件箱广播。仅授权本机 Bot 可用，最终鉴权由宿主闭包完成；可传单个 id 或 ids 数组，重复归档幂等。',
              parameters: {
                id: { type: 'string', description: '单个广播 UUID。' },
                ids: { type: 'array', items: { type: 'string' }, description: '批量广播 UUID。' },
                restore: { type: 'boolean', description: 'true 反归档（可逆恢复），默认 false 归档。' },
              },
              output: { schema: { type: 'string' }, render },
              async execute(args = {}, exec) {
                // t_c6b4bec6：服务缺失降级 503；鉴权（身份/来源/remote/readOnly）在宿主闭包
                // 完成，插件不凭 loopback 或请求头做信任判定。
                if (!broadcastArchiveService) {
                  return JSON.stringify({ error: '广播归档服务不可用', code: 'mini-board/unavailable' });
                }
                let ids;
                try {
                  ids = normalizeArchiveIds(args);
                } catch (e) {
                  return JSON.stringify({ error: e.message, code: e.code || 'mini-board/invalid' });
                }
                const sessionId = exec?.agent?.id || '';
                // 逐条隔离：单条失败不丢掉已成功的归档；每条结果（含错误）原样保留。
                const out = [];
                const failures = [];
                for (const id of ids) {
                  try {
                    const result = await broadcastArchiveService.archiveBroadcast({
                      id,
                      sessionId,
                      restore: args.restore === true,
                    });
                    out.push({ id, ...normalizeArchiveResult(result) });
                  } catch (e) {
                    const error = e instanceof Error ? e.message : String(e);
                    const code = e?.code || 'mini-board/forbidden';
                    failures.push({ id, error, code });
                    out.push({ id, success: false, archived: false, already: false, error });
                  }
                }
                const audit = buildAuditEntry({
                  sessionId,
                  ids: out.map((o) => o.id),
                  result: { archived: out.some((o) => o.archived), already: out.every((o) => o.already) },
                });
                return JSON.stringify({ archived: out, failures, audit }, null, 2);
              },
            },
          ];
          for (const def of defs) {
            const returned = reg.register(defineTool(def));
            const disposer = typeof returned === 'function' ? returned : null;
            if (toolsDisposed) {
              // 卸载先于注册完成（disable 竞态）：立即回滚，不留泄漏
              try { if (disposer) disposer(); } catch { /* best effort */ }
              return;
            }
            toolDisposers.push(disposer);
          }
          note('info', '工具已注册：mini_board_list / mini_board_update / mini_board_create / mini_broadcast_archive');
        } catch (e) {
          note('debug', '工具注册跳过：' + (e instanceof Error ? e.message : String(e)));
        }
      });
    } catch (e) {
      note('debug', "ctx.inject(['tools']) 失败：" + (e instanceof Error ? e.message : String(e)));
    }
  }

  // ---- 阶段二 B-2：疯狂 watcher / 调度器生命周期清理（CR-F1：函数体立即执行，
  // 返回值是卸载 disposer）：释放 watcher（fs.watch + 轮询 timer）与调度器 timer。----
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      try { humanStatusWatcher.close(); } catch { /* best effort */ }
      try { crazyDispatcher.close(); } catch { /* best effort */ }
    }, 'dsh-mini-board: crazy watcher/dispatcher');
  }

  // ---- dispose：回收工具（路由 disposer 已单独收进 ctx.effect）----
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      toolsDisposed = true;
      const ds = toolDisposers;
      toolDisposers = [];
      for (const d of ds) {
        try { if (typeof d === 'function') d(); } catch { /* best effort */ }
      }
    }, 'dsh-mini-board: dispose');
  }

  return {
    store, dispatchToBot, createGroupForTask, handlePluginRequest, updateTaskAndSyncGroup, runMaintenanceSweep,
    // 阶段二 B-2 接线句柄（测试/联调用；宿主不消费）：
    reservationStore, lastAssigneeStore, humanStatusWatcher, crazyDispatcher,
    bridgeAvailable, getBridge, resolveBridgeRoster,
    // t_e1f64b57：看板设置句柄（测试/联调用；宿主不消费）。
    boardSettings,
  };
}
