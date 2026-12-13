/**
 * dsh-mini-board —— DSH bundle 插件入口（host 侧）。
 *
 * 职责：
 * 1. 看板路由：/plugins/dsh-mini-board/*（同源寄生挂载，不另起端口）；
 * 2. TaskStore：三态（todo/doing/done）看板任务的 JSON 持久化；
 * 3. 三层渐进式派发/建群：宿主 API → CLI 命令模板 → 兜底状态（queued / ready_spec）；
 * 4. host 工具：mini_board_list / mini_board_update（供 bot 查单与回写状态）。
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
 * - 本机 bot 回写请用进程内工具 mini_board_list / mini_board_update（无需 HTTP
 *   鉴权）；浏览器访问看板或 HTTP API 需已登录 DSH web。
 *
 * Config 用 schemastery 声明（生态惯例：dsh-plugin-notify / dsh-homeworkv2web 同款静态
 * import；schemastery 是 DSH profile 的核心依赖，实际部署中必可解析）。
 * @module plugin
 */
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Schema from '@deepseek-ai/schemastery';
import { TaskStore, VALID_STATUSES, collectUniqueMembers, normalizeRoles } from './store.mjs';
import { renderBoardHtml } from './ui.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_BASE_PATH = '/plugins/dsh-mini-board';
const DEFAULT_BOTS = ['antigravity', 'codex', 'minimax-pro', 'minimax', 'chief'];

export const name = 'dsh-mini-board';
// 空声明 = 不硬依赖任何宿主服务；能力获取全部走 ctx.inject 懒注入（见上）。
export const inject = [];

export const Config = Schema.object({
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
  createGroupCommand: Schema.string()
    .default('')
    .description('可选：一键建群并设置群目标的 CLI 命令模板（占位符 {{id}} {{name}} {{members}} {{owner}} {{rd}} {{qa}} {{goal}}）'),
});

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
  const roles = normalizeRoles(task.roles || {});
  return [
    '【群目标】' + task.title + ' (' + task.id + ')',
    task.description ? '【任务详情】\n' + task.description : '【任务详情】无补充描述',
    '【角色分工】',
    '- Owner 负责人: ' + (roles.owner.length ? roles.owner.join(', ') : '未指定'),
    '- RD 开发负责人: ' + (roles.rd.length ? roles.rd.join(', ') : '未指定'),
    '- QA 测试负责人: ' + (roles.qa.length ? roles.qa.join(', ') : '未指定'),
    '【状态回写约定】',
    '- 开发/测试启动时回写 doing，验收通过后由 Owner/QA 回写 done 与结论：',
    '  PATCH ' + apiPrefix + '/api/tasks/' + task.id + ' {"status":"done","result":"..."}',
  ].join('\n');
}

export function apply(ctx, userConfig = {}) {
  // 防御式合并：schema 解析后的 config 字段齐全；测试直传部分 config 时逐项兜底。
  const config = {
    basePath: String(userConfig.basePath || DEFAULT_BASE_PATH).replace(/\/+$/, '') || DEFAULT_BASE_PATH,
    dataFile: userConfig.dataFile || path.resolve(__dirname, '../data/tasks.json'),
    dshHomeUrl: userConfig.dshHomeUrl ?? '/',
    bots: Array.isArray(userConfig.bots) && userConfig.bots.length ? userConfig.bots : DEFAULT_BOTS,
    dispatchCommand: userConfig.dispatchCommand || '',
    createGroupCommand: userConfig.createGroupCommand || '',
  };
  const basePath = config.basePath;
  const store = new TaskStore(config.dataFile);

  const note = (level, m) => {
    try { ctx?.logger?.[level]?.('[dsh-mini-board] ' + m); } catch { /* best effort */ }
  };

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

  async function resolveAvailableBots() {
    try {
      const dsh = getDshService();
      if (dsh && typeof dsh.listBots === 'function') {
        const list = await dsh.listBots();
        if (Array.isArray(list) && list.length) {
          return list.map((b) => (typeof b === 'string' ? b : b.name || b.id)).filter(Boolean);
        }
      }
    } catch {
      // 宿主未提供或调用失败时回退到静态配置
    }
    return config.bots;
  }

  async function dispatchToBot(task) {
    if (!task.assignee) {
      return store.update(task.id, { dispatchStatus: 'idle' });
    }
    const prompt = buildBotPrompt(task, basePath);

    const dsh = getDshService();
    if (dsh && typeof dsh.dispatch === 'function') {
      try {
        await dsh.dispatch({ bot: task.assignee, prompt, taskId: task.id });
        return store.update(task.id, {
          status: task.status === 'todo' ? 'doing' : task.status,
          dispatchStatus: 'dispatched',
        });
      } catch (err) {
        return store.update(task.id, { dispatchStatus: 'failed', result: '派发失败: ' + err.message });
      }
    }

    if (config.dispatchCommand) {
      const cmd = config.dispatchCommand
        .replaceAll('{{id}}', task.id)
        .replaceAll('{{bot}}', task.assignee)
        .replaceAll('{{title}}', JSON.stringify(task.title))
        .replaceAll('{{prompt}}', JSON.stringify(prompt));
      const child = spawn(cmd, { shell: true, detached: true, stdio: 'ignore' });
      child.unref();
      return store.update(task.id, {
        status: task.status === 'todo' ? 'doing' : task.status,
        dispatchStatus: 'dispatched',
      });
    }

    return store.update(task.id, { dispatchStatus: 'queued' });
  }

  async function createGroupForTask(task, options = {}) {
    if (options.roles) {
      task = store.update(task.id, { roles: options.roles });
    }
    const roles = normalizeRoles(task.roles || {});
    const members = collectUniqueMembers(task);
    if (!members.length) {
      throw new Error('请至少选择一个 Owner / RD / QA Bot 后再创建群');
    }

    const groupName = String(options.groupName || '[' + task.id + '] ' + task.title).slice(0, 60);
    const goal = buildGroupGoal(task, basePath);
    const now = new Date().toISOString();

    // 方案 A 修复（2026-12-13，用户拍板）：仅识别宿主 dsh 服务的 createGroup。
    // 旧 ctx.group?.create 兜底是类型混淆——ctx.group 实为 cordis loader 的 Group
    // （packages/boot/app-boot/src/index.ts:787 ctx.loader.builtins.group = Group），
    // 不是聊天群服务；把群参数传给它会直接抛错 → 400。宿主未暴露建群 API 时，
    // 显式落到下方 ready_spec 分支，不再伪装建群。
    // P0 修复（2026-12-13）：dsh 一律经 getDshService() 懒注入获取，绝不裸读
    // ctx.dsh（Cordis 严格 Proxy 会抛 cannot get property "dsh" without inject）。
    const dsh = getDshService();
    const hostCreateGroup =
      (dsh && typeof dsh.createGroup === 'function' && dsh.createGroup.bind(dsh)) ||
      null;

    if (hostCreateGroup) {
      const created = await hostCreateGroup({
        name: groupName,
        members,
        roles,
        goal,
        taskId: task.id,
      });
      const group = {
        id: created?.id || 'grp_' + crypto.randomBytes(4).toString('hex'),
        name: created?.name || groupName,
        url: created?.url || '',
        members,
        roles,
        goal,
        status: 'created',
        createdAt: now,
      };
      return store.update(task.id, {
        group,
        status: task.status === 'todo' ? 'doing' : task.status,
      });
    }

    if (config.createGroupCommand) {
      const cmd = config.createGroupCommand
        .replaceAll('{{id}}', task.id)
        .replaceAll('{{name}}', JSON.stringify(groupName))
        .replaceAll('{{members}}', JSON.stringify(members.join(',')))
        .replaceAll('{{owner}}', JSON.stringify(roles.owner.join(',')))
        .replaceAll('{{rd}}', JSON.stringify(roles.rd.join(',')))
        .replaceAll('{{qa}}', JSON.stringify(roles.qa.join(',')))
        .replaceAll('{{goal}}', JSON.stringify(goal));
      const child = spawn(cmd, { shell: true, detached: true, stdio: 'ignore' });
      child.unref();
      const group = {
        id: 'grp_' + crypto.randomBytes(4).toString('hex'),
        name: groupName,
        url: '',
        members,
        roles,
        goal,
        status: 'dispatched_cli',
        createdAt: now,
      };
      return store.update(task.id, {
        group,
        status: task.status === 'todo' ? 'doing' : task.status,
      });
    }

    const group = {
      id: 'grp_' + crypto.randomBytes(4).toString('hex'),
      name: groupName,
      url: '',
      members,
      roles,
      goal,
      status: 'ready_spec',
      note: '宿主未暴露建群 API，仅生成建群规格，未实际建群',
      createdAt: now,
    };
    return store.update(task.id, {
      group,
      status: task.status === 'todo' ? 'doing' : task.status,
    });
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
        sendJson(res, 200, { bots, statuses: VALID_STATUSES, basePath });
        return true;
      }

      if (method === 'GET' && subPath === '/api/tasks') {
        const status = fullUrl.searchParams.get('status') || undefined;
        const assignee = fullUrl.searchParams.get('assignee') || undefined;
        sendJson(res, 200, { tasks: store.list({ status, assignee }) });
        return true;
      }

      if (method === 'POST' && subPath === '/api/tasks') {
        const body = await readJsonBody(req);
        let task = store.create({
          title: body.title,
          description: body.description,
          assignee: body.assignee,
          roles: body.roles,
          status: body.status || 'todo',
          source: body.source || 'localhost-api',
        });
        if (body.autoCreateGroup) {
          task = await createGroupForTask(task, { groupName: body.groupName });
        } else if (body.autoDispatch && task.assignee) {
          task = await dispatchToBot(task);
        }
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
        // 方案 A 修复（2026-12-13）：显式 200 + 状态说明，消除 400 与假绿。
        const groupStatus = updated?.group?.status;
        const message =
          groupStatus === 'ready_spec'
            ? '仅生成建群规格（宿主未暴露建群 API），未实际建群'
            : groupStatus === 'dispatched_cli'
              ? '已派发建群 CLI 命令，实际建群结果以该命令为准'
              : undefined;
        sendJson(res, 200, message ? { task: updated, group: updated.group, message } : { task: updated, group: updated.group });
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
          const updated = store.update(id, body);
          if (!updated) {
            sendJson(res, 404, { error: 'task not found' });
            return true;
          }
          sendJson(res, 200, { task: updated });
          return true;
        }
        if (method === 'DELETE') {
          const ok = store.remove(id);
          if (!ok) {
            sendJson(res, 404, { error: 'task not found' });
            return true;
          }
          sendJson(res, 200, { deleted: true, id });
          return true;
        }
      }

      sendJson(res, 404, { error: 'not found' });
      return true;
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'bad request' });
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
                'Query tasks on the DSH Mini Board kanban (three columns: todo/doing/done). ' +
                'Optionally filter by assignee bot name and/or status. ' +
                'Board UI: ' + basePath + '/ (same-origin in DSH web).',
              parameters: {
                assignee: { type: 'string', description: 'Filter by assignee bot name; omit to return all tasks.' },
                status: { type: 'string', description: 'Filter by status: ' + VALID_STATUSES.join(' | ') },
              },
              output: { schema: { type: 'string' }, render },
              async execute(args = {}) {
                try {
                  const tasks = store.list({
                    assignee: args.assignee !== undefined && args.assignee !== null && args.assignee !== '' ? String(args.assignee) : undefined,
                    status: args.status !== undefined && args.status !== null && args.status !== '' ? String(args.status) : undefined,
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
                result: { type: 'string', description: 'Short result/conclusion text recorded on the task.' },
              },
              output: { schema: { type: 'string' }, render },
              async execute(args = {}) {
                try {
                  const id = String(args.id ?? '').trim();
                  if (!id) return JSON.stringify({ error: 'id is required' });
                  const patch = {};
                  if (args.status !== undefined && args.status !== null && args.status !== '') patch.status = String(args.status);
                  if (args.result !== undefined && args.result !== null) patch.result = String(args.result);
                  const updated = store.update(id, patch);
                  if (!updated) return JSON.stringify({ error: 'task not found: ' + id });
                  return JSON.stringify({ task: updated }, null, 2);
                } catch (e) {
                  return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
                }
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
          note('info', '工具已注册：mini_board_list / mini_board_update');
        } catch (e) {
          note('debug', '工具注册跳过：' + (e instanceof Error ? e.message : String(e)));
        }
      });
    } catch (e) {
      note('debug', "ctx.inject(['tools']) 失败：" + (e instanceof Error ? e.message : String(e)));
    }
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

  return { store, dispatchToBot, createGroupForTask, handlePluginRequest };
}
