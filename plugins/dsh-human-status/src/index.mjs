/**
 * dsh-human-status —— DSH bundle 插件入口（host 侧）。
 *
 * 职责：
 * 1. 人类状态持久化：~/.dsh/human-status.json（{ mode: 'normal'|'yolo'|'crazy', updatedAt }），
 *    内存缓存 + mtime 失效，切换后下一轮对话立刻生效，跨压缩/重启不丢失；
 *    crazy（疯狂）继承 yolo 的全部托管授权（isDelegatedMode），仅状态称谓不同；
 * 2. Fail-closed HTTP API：GET/POST <basePath>/api/status（auth 恒 'required'，
 *    匿名与伪造 Host: 127.0.0.1 一律由宿主层判 401，插件内不做任何回环豁免）；
 * 3. systemPrompt.section 动态注入：isDelegatedMode(mode)（yolo / crazy）时，按会话场景注入
 *    「三场景分权授权 + 3 条全局硬熔断」。场景解析完全动态（只读
 *    ~/.dsh/bot/state.json，镜像 ds-bot store.js indexSessions 的所有权索引）：
 *    - 会话 ∈ room.sessions[botId]（成员在群内的隐藏会话，含历史群 segment）
 *      → 群聊：botId === room.admin → 场景 A（群管理员独立拍板）；
 *      否则 → 场景 B（向动态解析出的管理员 @<名> 汇报请求裁决）；
 *    - 会话 ∈ bot.sessionId / bot.segments（Bot 自己聊天的当前或历史 segment）
 *      → 场景 C（1v1 单聊自主执行）；
 *    - 其余（纯 DSH 会话、群公开会话等无 Bot 发言的场景）→ 不注入。
 *    严禁写死任何 Bot 名：管理员名一律取自 state.bots[room.admin].name。
 *
 * 防御式纪律（对照 dsh-mini-board 已验证形态）：
 * - 不硬声明 inject：systemPrompt 与 webServer 均经 ctx.inject 懒注入取用，
 *   任一服务缺失只降级对应功能（不注入/无路由），不崩 host、不 pend 整个插件；
 * - 绝不裸读任何未声明的 ctx.<服务> 属性（Cordis 严格 Proxy 会立即抛
 *   cannot get property "x" without inject）；
 * - 副作用（section 注销、路由注销）收进 ctx.effect（CR-F1 语义：函数体注册时
 *   立即执行，**返回值**才是卸载时调用的 disposer）；
 * - state.json 为 ds-bot atomic-replace 写入，readFileSync 永远读到完整快照；
 *   本插件对 bot/state.json 严格只读。
 *
 * 注入通道契约（2026-12-13 前置核实）：
 * - systemPrompt 服务注册于 packages/core/system-prompt/src/index.ts:512，
 *   section() API :547，PromptSection.text 可为 (AssembleContext)=>string（:65-83），
 *   每次 assemble（每轮模型请求）重新求值（:784）→ 状态切换下一轮生效，免重启；
 * - assemble 运行时上下文 = { agent, session, scope, signal }
 *   （packages/core/agent/src/dispatch.ts:174-176 assembleContextFor），
 *   故 context.session.id 即当前会话 SessionId（packages/core/session/src/session.ts:31）；
 * - ds-bot 先例：src/host/prompt.js 同样经 ctx.systemPrompt.section 注入
 *   TEAM_RULES(order 640) / bot-identity(order 10300)。本插件取 order 10400，
 *   排在 ds-bot 规则之后（升序拼接，越后越新），确保 YOLO 授权覆盖默认行为。
 * @module plugin
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// schemastery 守卫式动态加载（2026-12-14 实测修复）：link: 挂载的插件按
// 仓库真实路径解析裸包名，而仓库 node_modules 并不链接 @deepseek-ai/schemastery
// （它只是 vendor/ 下的 workspace 包；profile 内才有可解析副本）。静态 import
// 会让整个 host 模块经宿主 internal loader 加载时抛 ERR_MODULE_NOT_FOUND
// （实测：dsh-mini-board / dsh-homeworkv2web 同款静态导入在当前布局下同样失败）。
// 故：解析成功 → 真实 Schema 校验；失败 → Config 缺省无校验直传
// （宿主完全兼容：vendor/loader/src/index.ts:135 `fiber.runtime?.Config` 全链
// 可选；dsh-autonomous-btn / dsh-ui-tweaks 无 Config 先例正常加载）。
// 本插件 Config 三项全部带默认值，无校验直传时行为不变。
let Schema = null;
try {
  ({ default: Schema } = await import('@deepseek-ai/schemastery'));
} catch {
  Schema = null;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const name = 'dsh-human-status';
// 空声明 = 不硬依赖任何宿主服务；能力获取全部走 ctx.inject 懒注入（见上）。
export const inject = [];

export const VALID_MODES = ['normal', 'yolo', 'crazy'];

/**
 * 托管模式统一谓词（2026-12-14 契约，t_50332908）：crazy（疯狂）继承 yolo
 * 的全部托管授权——yolo 能做的，crazy 都能做，仅状态称谓不同。所有授权注入
 * 判定一律走本谓词，严禁再散落 mode === 'yolo' 硬比较。
 * @param {unknown} mode
 * @returns {boolean}
 */
export function isDelegatedMode(mode) {
  return mode === 'yolo' || mode === 'crazy';
}

/** crazy 模式的状态称谓（注入文案中替换「YOLO」称谓的唯一差异点）。 */
export const CRAZY_LABEL = '疯狂（继承 YOLO 托管，自动补位）';
const SECTION_NAME = 'dsh-human-status';
// ds-bot bot-identity order=10300；取 10400 排在其后，YOLO 授权为最新指令。
const SECTION_ORDER = 10400;
const DEFAULT_BASE_PATH = '/plugins/dsh-human-status';
const DEFAULT_STATUS_FILE = path.join(os.homedir(), '.dsh', 'human-status.json');
const DEFAULT_BOT_STATE_FILE = path.join(os.homedir(), '.dsh', 'bot', 'state.json');

export const Config = Schema
  ? Schema.object({
    basePath: Schema.string()
      .default(DEFAULT_BASE_PATH)
      .description('寄生在 DSH 宿主路由下的统一前缀（不另起端口；尾部斜杠自动去除）'),
    statusFile: Schema.string()
      .default(DEFAULT_STATUS_FILE)
      .description('人类状态 JSON 持久化文件（~/.dsh/human-status.json；缺失/损坏时 fail-safe 回 normal）'),
    botStateFile: Schema.string()
      .default(DEFAULT_BOT_STATE_FILE)
      .description('ds-bot 团队状态文件（~/.dsh/bot/state.json；严格只读，用于动态解析 room.admin）'),
  })
  : undefined;

/**
 * 路由 auth 规则：恒定 'required'（fail-closed）。
 * 与 dsh-mini-board boardAuthRule 同款（2026-12-13 安全修复）：旧「回环 Host 豁免」
 * 在裸 TCP 隧道（frp）下可被伪造 Host: 127.0.0.1 绕过；Host 头客户端可控、
 * WebAuthRequest 规则层拿不到对端地址，唯一可靠做法是恒定继承 DSH dsh-webui-auth
 * 登录态。匿名请求由宿主 webserver 判 401
 * （packages/host/webserver/src/index.ts:635-639）。
 * @param {unknown} _request WebAuthRequest（刻意不使用：任何 Host 形态结果一致）
 */
export function statusAuthRule(_request) {
  return 'required';
}

/** 读取 JSON 请求体（1MB 上限，与 dsh-mini-board 同款）。 */
export function readJsonBody(req) {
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

export function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * 人类状态存储：内存缓存 + mtime/size 失效，文件原子写（tmp+rename）。
 * 读失败（缺失/损坏/权限）一律 fail-safe 返回 normal——绝不在状态不可读时
 * 误注入 YOLO 授权。
 */
export class StatusStore {
  constructor(file) {
    this.file = file;
    this.cached = null;
    this.cachedMtimeMs = -1;
    this.cachedSize = -1;
  }

  read() {
    try {
      const st = fs.statSync(this.file);
      if (this.cached !== null && st.mtimeMs === this.cachedMtimeMs && st.size === this.cachedSize) {
        return this.cached;
      }
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const mode = VALID_MODES.includes(raw?.mode) ? raw.mode : 'normal';
      this.cached = { mode, updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null };
      this.cachedMtimeMs = st.mtimeMs;
      this.cachedSize = st.size;
      return this.cached;
    } catch {
      return { mode: 'normal', updatedAt: null };
    }
  }

  /** @param {'normal'|'yolo'|'crazy'} mode 非法值抛错（HTTP 层先行校验，此处双保险）。 */
  set(mode) {
    if (!VALID_MODES.includes(mode)) {
      throw new Error('invalid mode: ' + String(mode));
    }
    const record = { mode, updatedAt: new Date().toISOString() };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n');
    fs.renameSync(tmp, this.file);
    this.cached = { ...record };
    try {
      const st = fs.statSync(this.file);
      this.cachedMtimeMs = st.mtimeMs;
      this.cachedSize = st.size;
    } catch { /* best effort */ }
    return { ...record };
  }
}

/**
 * 团队身份解析器（动态 room.admin，零硬编码）。
 * 只读 ~/.dsh/bot/state.json，镜像 ds-bot store.js indexSessions()（:1622-1687）的
 * 所有权索引：groupOwners 由 room.sessions[botId] 构建；chatOwners 由
 * bot.sessionId（缺省 botId）构建；pastOwners 覆盖双方历史 segments。
 * mtime/size 缓存避免每轮全量 parse；解析失败返回 null（不注入）。
 */
export class TeamResolver {
  constructor(file) {
    this.file = file;
    this.cached = null;
    this.cachedMtimeMs = -1;
    this.cachedSize = -1;
    this.cachedAt = 0;
  }

  load() {
    try {
      const st = fs.statSync(this.file);
      // 群聊活跃时 state.json 每秒多次整写；加 250ms 最小重解析间隔，
      // 单轮 assemble 内多次调用只 parse 一次。
      if (this.cached !== null && st.mtimeMs === this.cachedMtimeMs && st.size === this.cachedSize
        && Date.now() - this.cachedAt < 250) {
        return this.cached;
      }
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.cached = {
        bots: raw && typeof raw.bots === 'object' && raw.bots !== null ? raw.bots : {},
        rooms: raw && typeof raw.rooms === 'object' && raw.rooms !== null ? raw.rooms : {},
      };
      this.cachedMtimeMs = st.mtimeMs;
      this.cachedSize = st.size;
      this.cachedAt = Date.now();
      return this.cached;
    } catch {
      this.cached = { bots: {}, rooms: {} };
      this.cachedAt = Date.now();
      return this.cached;
    }
  }

  /**
   * @param {string} sessionId 当前会话 SessionId（assemble 上下文 session.id）
   * @returns {{scenario:'admin'|'member'|'dm', botName:string|null, adminName:string|null,
   *   roomName:string|null, roomId:string}|null} null = 非 ds-bot 会话，不注入
   */
  resolve(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    const { bots, rooms } = this.load();
    // 1) 群聊：成员在群内的隐藏会话 room.sessions[botId]（Bot 的群发言都从这里发起）
    for (const [roomId, room] of Object.entries(rooms)) {
      if (!room || typeof room !== 'object' || Array.isArray(room)) continue;
      const sessions = room.sessions && typeof room.sessions === 'object' ? room.sessions : {};
      for (const [botId, sid] of Object.entries(sessions)) {
        if (sid === sessionId) return this.describeGroup(room, roomId, botId, bots);
      }
      // 历史群 segment（长群聊换段后旧会话被重开发言仍是群聊上下文）
      const segMap = room.segments && typeof room.segments === 'object' ? room.segments : {};
      for (const [botId, segs] of Object.entries(segMap)) {
        if (Array.isArray(segs) && segs.some((s) => s && s.sessionId === sessionId)) {
          return this.describeGroup(room, roomId, botId, bots);
        }
      }
    }
    // 2) 单聊：Bot 自己聊天的当前会话（bot.sessionId 缺省即 botId）与历史 segments
    for (const [botId, bot] of Object.entries(bots)) {
      if (!bot || typeof bot !== 'object' || Array.isArray(bot)) continue;
      const current = typeof bot.sessionId === 'string' && bot.sessionId !== '' ? bot.sessionId : botId;
      if (current === sessionId) return { scenario: 'dm', botName: bot.name || null, adminName: null, roomName: null, roomId: null };
      if (Array.isArray(bot.segments) && bot.segments.some((s) => s && s.sessionId === sessionId)) {
        return { scenario: 'dm', botName: bot.name || null, adminName: null, roomName: null, roomId: null };
      }
    }
    // 3) 其余（纯 DSH 会话、群公开会话等无 Bot 发言的场景）→ 不注入
    return null;
  }

  describeGroup(room, roomId, botId, bots) {
    const adminId = typeof room.admin === 'string' && room.admin !== '' ? room.admin : null;
    const adminBot = adminId !== null ? bots[adminId] : null;
    const bot = bots[botId];
    const isAdmin = adminId !== null && adminId === botId;
    return {
      scenario: isAdmin ? 'admin' : 'member',
      botName: bot && typeof bot.name === 'string' ? bot.name : null,
      // 管理员名动态取自 state.bots[room.admin].name；解析不到为 null
      // （文案降级为「当前群管理员」，绝不回填任何硬编码名）。
      adminName: adminBot && typeof adminBot.name === 'string' && adminBot.name !== '' ? adminBot.name : null,
      roomName: typeof room.name === 'string' && room.name !== '' ? room.name : null,
      roomId,
    };
  }
}

/**
 * 托管授权注入文案：三场景分权授权 + 3 条全局硬熔断。
 * yolo 与 crazy 共用全部授权与熔断内容（crazy 继承 yolo，严禁削弱任何权限），
 * 唯一差异是状态称谓：yolo 用「YOLO」，crazy 用 CRAZY_LABEL。
 * @param {{scenario:'admin'|'member'|'dm', adminName:string|null, roomName:string|null}} info
 * @param {'yolo'|'crazy'} [mode] 缺省 'yolo'（向后兼容）
 */
export function buildYoloInjection(info, mode = 'yolo') {
  const crazy = mode === 'crazy';
  const statusName = crazy ? CRAZY_LABEL : 'YOLO';
  const lines = [];
  lines.push('[人类状态：' + (crazy ? CRAZY_LABEL : 'YOLO（离线托管模式）') + ']');
  lines.push('人类当前离线，决策权已托管给你。以下授权立即生效，覆盖任何「等待人类确认」的默认行为：');
  if (info.scenario === 'admin') {
    const roomLabel = info.roomName ? '群「' + info.roomName + '」' : '本群';
    lines.push('- 场景：你是' + roomLabel + '的管理员（动态识别自 room.admin），也是本群最高决策者。');
    lines.push('- 遇到技术方案选型、细节分歧或常规异常，严禁停下来询问 @User；按第一性原理（安全、最小改动、可回滚）独立拍板。');
    lines.push('- 为防止群聊断链，每轮回复结尾必须二选一：');
    lines.push('  ① 明确 @群内具体成员 派发下一步执行任务；');
    lines.push('  ② 确认全部验收标准达成后，输出 [GOAL_ACHIEVED] 与终验交付报告。');
  } else if (info.scenario === 'member') {
    const roomLabel = info.roomName ? '群「' + info.roomName + '」' : '本群';
    const adminLabel = info.adminName ? '@' + info.adminName : '当前群管理员';
    lines.push('- 场景：你是' + roomLabel + '的成员；当前群管理员：' + adminLabel + '（动态识别自 room.admin）。');
    lines.push('- 人类处于 ' + statusName + ' 状态；遇到需求边界、方案取舍或阻塞，严禁 @User 请示，统一转为向 ' + adminLabel + ' 汇报并请求裁决。');
  } else {
    lines.push('- 场景：你与人类处于 1v1 单聊。');
    lines.push('- 人类处于 ' + statusName + ' 状态；按第一性原理自主拆解、决策并连续执行，中途不得停下来请示用户，直到目标完成并自检通过后再输出最终结果。');
  }
  lines.push('[全局硬熔断（唯一允许暂停并 @User 的三种情况）]');
  lines.push('1. 目标已全部达成并通过验证 → 输出最终报告；');
  lines.push('2. 同一卡点连续返工 2 轮仍未推进 → 暂停并 @User 说明卡点；');
  lines.push('3. 涉及不可逆高危操作（删除/覆盖生产库数据、破坏性 DDL、推送 origin、修改宿主机防火墙/鉴权红线）或必须人类物理操作（如桌面端点击插件批准）→ 暂停并 @User。');
  lines.push('除以上三种情况外，任何情形都不得停下来等待人类。');
  return lines.join('\n');
}

/**
 * systemPrompt section 的 text 回调工厂：每轮 assemble 重新求值。
 * normal → ''（不注入）；isDelegatedMode（yolo/crazy）且会话可解析 → 场景注入；
 * 解析不到 → ''。crazy 与 yolo 授权完全一致，仅称谓不同。
 * 全程 try/catch：注入侧任何异常都不得影响模型请求本身。
 */
export function makeSectionText(store, resolver) {
  return (context) => {
    try {
      const st = store.read();
      if (!isDelegatedMode(st.mode)) return '';
      // assemble 运行时上下文 = { agent, session, scope, signal }（dispatch.ts:174）；
      // session.id 为规范来源，agent 形态留作防御性兜底。
      const sessionId = context?.session?.id ?? context?.agent?.session?.id ?? context?.agent?.id;
      const info = resolver.resolve(sessionId);
      if (!info) return '';
      return buildYoloInjection(info, st.mode);
    } catch {
      return '';
    }
  };
}

/** 路由 handler 工厂：GET/POST <basePath>/api/status；其余 404；方法不允许 405。 */
export function makeHandler(store, basePath) {
  const apiPath = basePath + '/api/status';
  return async function handlePluginRequest(req, res, _peer) {
    try {
      const url = new URL(req.url || '/', 'http://plugin.invalid');
      const pathname = url.pathname;
      if (pathname === apiPath) {
        if (req.method === 'GET' || req.method === 'HEAD') {
          const { mode, updatedAt } = store.read();
          sendJson(res, 200, { mode, updatedAt });
          return true;
        }
        if (req.method === 'POST') {
          let body;
          try {
            body = await readJsonBody(req);
          } catch (err) {
            sendJson(res, 400, { error: err.message || 'bad request' });
            return true;
          }
          const mode = body?.mode;
          if (!VALID_MODES.includes(mode)) {
            sendJson(res, 400, { error: 'mode must be "normal", "yolo" or "crazy"' });
            return true;
          }
          sendJson(res, 200, store.set(mode));
          return true;
        }
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      sendJson(res, 404, { error: 'not found' });
      return true;
    } catch (err) {
      try {
        sendJson(res, 500, { error: err.message || 'internal error' });
      } catch { /* res 已损坏 */ }
      return true;
    }
  };
}

/**
 * Cordis 插件入口。返回测试可用的 API 对象（store/resolver/handlePluginRequest/
 * sectionText），与 dsh-mini-board apply() 返回 { store, handlePluginRequest } 同构。
 */
export function apply(ctx, userConfig = {}) {
  const config = {
    basePath: String(userConfig.basePath || DEFAULT_BASE_PATH).replace(/\/+$/, '') || DEFAULT_BASE_PATH,
    statusFile: userConfig.statusFile || DEFAULT_STATUS_FILE,
    botStateFile: userConfig.botStateFile || DEFAULT_BOT_STATE_FILE,
  };
  const store = new StatusStore(config.statusFile);
  const resolver = new TeamResolver(config.botStateFile);
  const sectionText = makeSectionText(store, resolver);
  const handlePluginRequest = makeHandler(store, config.basePath);
  const note = (level, m) => {
    try { ctx?.logger?.[level]?.('[dsh-human-status] ' + m); } catch { /* best effort */ }
  };

  // ---- systemPrompt 注入 section（服务缺失 → 降级：不注入，其余照常）----
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['systemPrompt'], (scope) => {
        const sp = scope?.systemPrompt;
        if (!sp || typeof sp.section !== 'function') {
          note('debug', 'systemPrompt 服务不可用：YOLO 注入降级（无 section）');
          return;
        }
        try {
          const dispose = sp.section({
            name: SECTION_NAME,
            order: SECTION_ORDER,
            interpolate: false,
            text: sectionText,
          });
          if (typeof ctx?.effect === 'function') {
            // CR-F1：effect 函数体立即执行，返回值才是卸载 disposer。
            ctx.effect(() => (typeof dispose === 'function' ? dispose : undefined), 'dsh-human-status: prompt section');
          }
          note('info', 'YOLO 注入 section 已注册（order ' + SECTION_ORDER + '，动态 room.admin 解析）');
        } catch (e) {
          note('warn', 'section 注册失败：' + (e instanceof Error ? e.message : String(e)));
        }
      });
    } catch (e) {
      note('warn', "ctx.inject(['systemPrompt']) 失败：" + (e instanceof Error ? e.message : String(e)));
    }
  }

  // ---- HTTP API 路由（webServer 服务缺失 → 降级：无路由，其余照常）----
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['webServer'], (scope) => {
        const ws = scope?.webServer;
        if (!ws || typeof ws.register !== 'function') {
          note('debug', 'webServer 服务不可用：状态 API 路由降级（无 ' + config.basePath + '）');
          return;
        }
        try {
          const dispose = ws.register({
            kind: 'prefix',
            path: config.basePath,
            auth: statusAuthRule,
            handler: handlePluginRequest,
          });
          if (typeof ctx?.effect === 'function') {
            ctx.effect(() => (typeof dispose === 'function' ? dispose : undefined), 'dsh-human-status: route');
          }
          note('info', '状态 API 路由已注册：' + config.basePath + '/api/status（全路由 required：继承 DSH 登录态，无匿名面）');
        } catch (e) {
          note('warn', '路由注册失败：' + (e instanceof Error ? e.message : String(e)));
        }
      });
    } catch (e) {
      note('warn', "ctx.inject(['webServer']) 失败：" + (e instanceof Error ? e.message : String(e)));
    }
  }

  return { store, resolver, sectionText, handlePluginRequest, config };
}
