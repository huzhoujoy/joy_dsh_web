// 名册校验和真实 Bot ID 归一由服务端创群入口负责。
import { resolveBotByName } from './bot-roster.mjs';
import {
  normalizeLastAssigneeName,
  normalizeAssigneeRoleList,
  extractLastAssigneeFromTasks,
  mergeLastAssigneeRecord,
  resolveDefaultAssignee,
  resolveDetailInitialRoles,
} from './last-assignee.mjs';

/**
 * 协议白名单守卫（2026-12-13 安全修复；与 homeworkv2web isValidSourceUrl 同款策略）。
 * 仅放行 http(s):// 绝对地址与单斜杠开头的站内相对路径；
 * 拦截 file://、javascript:、data: 与协议相对 //evil.com。
 * @param {unknown} u 任意来源 URL
 * @returns {string} 通过白名单返回原值；不安全返回空串
 */
export function safeUrl(u) {
  const s = String(u ?? '').trim();
  if (!s || Array.from(s).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 92)) return '';
  // 零反斜杠字符串前缀校验（不用正则，杜绝任何模板/转义类坑）
  const lower = s.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) return s;
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  return '';
}

/**
 * 拉群首条消息模板（2026-12-14，用户批准方案 1）。
 *
 * 必须显式带上任务 ID 与状态回写约定：旧模板只有「新建任务/目标/分工」，
 * 群里没人知道该回写哪条看板任务，回写闭环断在这里。
 * 注意：本函数会被 toString() 注入看板页面，故只用单引号字符串、
 * 换行一律用 String.fromCharCode(10)（避免模板字符串里的转义被吃掉）。
 *
 * @param {{id: string, title?: string, description?: string, roles?: object}} task
 * @param {string} owner 负责人 Bot 名
 * @param {string} apiBase 该任务的看板 API 路径（basePath + /api/tasks/<id>）
 * @returns {string} 首条消息全文
 */
function buildTaskGoal(task, owner, apiBase) {
  const roles = (task && task.roles) || {};
  const names = (list) => (Array.isArray(list) ? list.filter(Boolean).join('、') : '');
  // 6 角色分工行（t_39732d30）：按 Owner -> PM -> TL -> RD -> QA -> UAT 固定顺序输出，
  // 空位显示 -（2026-12-16 CR 收口：与卡片/notice/派单摘要口径统一）。注入自包含纪律：角色数组/标签内联，无外部引用。
  const roleKeys = ['owner', 'pm', 'tl', 'rd', 'qa', 'uat'];
  const roleLabels = { owner: 'Owner', pm: 'PM', tl: 'TL', rd: 'RD', qa: 'QA', uat: 'UAT' };
  const roleParts = roleKeys.map((key) => roleLabels[key] + ' ' + (names(roles[key]) || '-'));
  const ownerNames = names(roles.owner) || '待定';
  const id = String((task && task.id) || '');
  const patchPath = apiBase || '/plugins/dsh-mini-board/api/tasks/' + id;
  return [
    '新建任务：' + ((task && task.title) || ''),
    '',
    '目标：' + ((task && task.description) || '请根据任务标题推进'),
    '分工：' + roleParts.join('，')
      + '。请 @' + (owner || ownerNames) + ' 牵头拆解并开始推进。',
    '',
    '【任务 ID】' + id,
    '【状态回写约定】目标完成后请由负责人或测试回写看板状态：调用 host 工具 mini_board_update(id="' + id + '", status="done", result="<摘要>")，或 PATCH ' + patchPath + ' {"status":"done","result":"<摘要>"}。',
  ].join(String.fromCharCode(10));
}

/**
 * 群公告（notice）固定格式（2026-12-14 用户需求）。
 *
 * 严格四行：任务 ID / 标题 / 任务详情 / 协作要求。
 * description 为空时兜底「（无）」，绝不出现 undefined / null；
 * 正文原样保留换行，可读即可读。
 *
 * 注意：本函数会被 toString() 注入看板页面，故换行一律用 String.fromCharCode(10)。
 *
 * @param {{id?: string, title?: string, description?: string}} task
 * @returns {string} 群公告全文
 */
function buildTaskNotice(task) {
  const id = String((task && task.id) || '');
  const title = String((task && task.title) || '');
  const description = String((task && task.description) || '').trim();
  return [
    '- 任务 ID：' + id,
    '- 标题：' + title,
    '- 任务详情：' + (description === '' ? '（无）' : description),
    '- 协作要求：全员围绕本任务推进，完成后同步更新看板状态。',
  ].join(String.fromCharCode(10));
}

/**
 * 建群请求载荷（2026-12-14）。
 *
 * 宿主 create-room 接口**不接收 notice**：ds-bot/src/host/channel.js 的 create-room
 * 分支只传 members/name/avatar/section/sectionId/admin，notice 会被静默丢弃。
 * 故建群载荷刻意不含 notice，群公告由建群成功后补调 update-room 写入。
 *
 * @param {{id?: string, title?: string}} task
 * @param {string[]} members Bot ID 列表
 * @param {string} admin 群主 Bot ID
 * @returns {{name: string, members: string[], admin: string}}
 */
function buildCreateRoomPayload(task, members, admin) {
  const id = String((task && task.id) || '');
  const title = String((task && task.title) || '');
  return {
    name: ('任务 ' + id + ' · ' + title).slice(0, 60),
    members: members,
    admin: admin,
  };
}

/**
 * 看板关键词搜索（2026-12-16，任务 t_9a56abbf）：空格分隔多关键词 AND 匹配。
 * 纯函数三件套：解析关键词 → 拼装任务可搜索文本 → 判定命中。
 *
 * 三个函数会被 toString() 注入看板页面（纪律同 last-assignee.mjs）：
 *  1. 函数体自包含：不引用模块外的任何变量；只使用单引号字符串；
 *  2. 函数体内不出现反斜杠、反引号与美元大写字母组合的插值符；
 *  3. 失配绝不伪造：字段缺失时一律不进入可搜索文本，不塞占位值。
 */

/**
 * 把搜索词切分为关键词列表：trim、大小写折叠、按任意空白切分、丢弃空词。
 * @param {unknown} query 原始搜索词
 * @returns {string[]} 小写关键词列表（空数组 = 无搜索词）
 */
export function parseSearchKeywords(query) {
  const raw = String(query == null ? '' : query).trim().toLowerCase();
  const words = [];
  let current = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    // 32=空格，9~13=Tab/换行族：任何空白字符都视为分隔符（不用正则，零反斜杠）。
    if (code === 32 || (code >= 9 && code <= 13)) {
      if (current) { words.push(current); current = ''; }
    } else {
      current += raw[i];
    }
  }
  if (current) words.push(current);
  return words;
}

/**
 * 拼装任务的全部可搜索文本（小写）：id、标题、描述、回执、assignee、来源、
 * 关联群名与群 ID、以及 Owner/RD/QA 全部成员名。缺失字段一律跳过。
 * @param {object} task 看板任务
 * @returns {string} 空格连接的 lowercase 文本
 */
export function taskSearchHaystack(task) {
  const t = (task && typeof task === 'object') ? task : {};
  const roles = (t.roles && typeof t.roles === 'object') ? t.roles : {};
  const parts = [t.id, t.title, t.description, t.result, t.assignee, t.source, t.category];
  if (t.group && typeof t.group === 'object') {
    parts.push(t.group.name, t.group.id);
  }
  // 角色成员汇总（t_39732d30：3 键扩 6）：6 角色成员全部进入可搜索文本。
  ['owner', 'pm', 'tl', 'rd', 'qa', 'uat'].forEach(function(key) {
    const list = roles[key];
    if (Array.isArray(list)) {
      list.forEach(function(name) { parts.push(name); });
    }
  });
  return parts
    .filter(function(v) { return v != null && String(v) !== ''; })
    .join(' ')
    .toLowerCase();
}

/**
 * 判定任务是否命中全部关键词（AND 语义，大小写不敏感）。
 * keywords 非数组时先按 parseSearchKeywords 解析原始搜索词（与调用方同口径）。
 * @param {object} task 看板任务
 * @param {string[]|string} keywords 关键词列表或原始搜索词
 * @returns {boolean} 是否命中（空关键词恒命中）
 */
export function taskMatchesKeywords(task, keywords) {
  const kws = Array.isArray(keywords) ? keywords : parseSearchKeywords(keywords);
  if (!kws.length) return true;
  const hay = taskSearchHaystack(task);
  return kws.every(function(kw) { return hay.indexOf(String(kw).trim().toLowerCase()) !== -1; });
}

// resolveBotByName 的实现已移到 bot-roster.mjs（服务端 src/index.mjs 与本页共用
// 同一口径的唯一真源），此处原样转出，页面注入逻辑不变。
export { buildTaskGoal, buildTaskNotice, buildCreateRoomPayload, resolveBotByName };

export function renderBoardHtml({ basePath = '/plugins/dsh-mini-board', dshHomeUrl = '/' } = {}) {
  const safeBase = basePath.replace(/\/+$/, '');
  // 安全守卫：dshHomeUrl 不安全或为空时安全落回 '/'（防 file:/// 等进入模板）。
  const safeHome = (safeUrl(dshHomeUrl) || '/').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DSH Mini Board</title>
  <style>
    :root {
      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-2: #f0f2f5;
      --border: #dfe3e8;
      --text: #1f2328;
      --muted: #656d76;
      --accent: #0969da;
      --danger: #cf222e;
      --ok: #1a7f37;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1117;
        --surface: #161b22;
        --surface-2: #21262d;
        --border: #30363d;
        --text: #e6edf3;
        --muted: #8b949e;
        --accent: #58a6ff;
        --danger: #f85149;
        --ok: #3fb950;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 20px;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      gap: 12px;
      flex-wrap: wrap;
    }
    .header-left { display: flex; align-items: center; gap: 12px; }
    .back-link {
      text-decoration: none;
      color: var(--muted);
      border: 1px solid var(--border);
      padding: 4px 10px;
      border-radius: 6px;
      font-size: 13px;
    }
    .back-link:hover { color: var(--text); border-color: var(--text); }
    h1 { margin: 0; font-size: 16px; font-weight: 600; }
    .toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .search-wrap { position: relative; display: flex; align-items: center; }
    #searchInput { width: 230px; padding-right: 28px; }
    .search-clear {
      position: absolute;
      right: 3px;
      top: 50%;
      transform: translateY(-50%);
      border: none;
      background: transparent;
      color: var(--muted);
      font-size: 16px;
      line-height: 1;
      padding: 2px 6px;
    }
    .search-clear:hover { color: var(--text); background: var(--surface-2); }
    .mobile-menu-btn { display: none; white-space: nowrap; }
    .create-bar {
      display: grid;
      grid-template-columns: 2fr 2fr 160px auto;
      gap: 8px;
      padding: 14px 20px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
    }
    @media (max-width: 820px) {
      .create-bar { grid-template-columns: 1fr; }
    }
    input, select, textarea, button {
      font: inherit;
      font-size: 13px;
      padding: 7px 10px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
    }
    textarea { width: 100%; resize: vertical; }
    button { cursor: pointer; background: var(--surface-2); }
    button.primary {
      background: var(--accent);
      color: #fff;
      border-color: var(--accent);
      font-weight: 500;
    }
    button.ok {
      background: var(--ok);
      color: #fff;
      border-color: var(--ok);
      font-weight: 500;
    }
    button.danger { color: var(--danger); }
    button:hover { opacity: 0.9; }
    .board {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 16px;
      padding: 16px 20px;
      align-items: start;
    }
    /* plan 缓存区为空时默认隐藏该列，看板退化为三列 */
    .board.no-plan { grid-template-columns: repeat(3, 1fr); }
    .col.col-hidden { display: none !important; }
    .drawer-item.drawer-item-hidden { display: none !important; }
    @media (max-width: 900px) {
      .board { grid-template-columns: 1fr; }
      header { position: sticky; top: 0; z-index: 90; }
      .toolbar { flex: 1 1 100%; }
      .mobile-menu-btn { display: inline-block; }
      .search-wrap { flex: 1 1 100%; order: 2; }
      #searchInput { width: 100%; }
      .board > .col { display: none; }
      .board.view-todo > .col[data-col="todo"],
      .board.view-plan > .col[data-col="plan"],
      .board.view-doing > .col[data-col="doing"],
      .board.view-done > .col[data-col="done"],
      .board.view-all > .col { display: block; }
    }
    @media (min-width: 901px) {
      .drawer, .drawer-backdrop { display: none !important; }
    }
    .col {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
      min-height: 60vh;
    }
    .col-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--border);
      font-weight: 600;
      font-size: 14px;
    }
    .badge {
      font-size: 12px;
      padding: 1px 8px;
      border-radius: 999px;
      background: var(--surface-2);
      color: var(--muted);
    }
    .col-hint {
      font-size: 11px;
      color: var(--muted);
      margin: -6px 0 8px;
    }
    .col-empty {
      font-size: 12px;
      color: var(--muted);
      text-align: center;
      padding: 18px 8px;
      border: 1px dashed var(--border);
      border-radius: 6px;
    }
    .card {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
      margin-bottom: 10px;
    }
    .card-title {
      font-weight: 600;
      font-size: 14px;
      margin-bottom: 4px;
      cursor: pointer;
    }
    .card-title:hover { color: var(--accent); }
    .card-desc { font-size: 12px; color: var(--muted); white-space: pre-wrap; margin-bottom: 8px; }
    .card-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 11px;
      color: var(--muted);
      margin-bottom: 8px;
    }
    .tag {
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .tag.ok { color: var(--ok); }
    .card-result {
      font-size: 12px;
      padding: 6px 8px;
      border-radius: 4px;
      background: var(--surface);
      border-left: 3px solid var(--accent);
      margin-bottom: 8px;
      white-space: pre-wrap;
    }
    .card-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .card-actions select, .card-actions button {
      font-size: 12px;
      padding: 4px 8px;
    }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.55);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 100;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: 100%;
      max-width: 680px;
      max-height: 90vh;
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 18px 20px;
    }
    .modal-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-bottom: 10px;
      margin-bottom: 14px;
      border-bottom: 1px solid var(--border);
    }
    .modal-head h2 { margin: 0; font-size: 16px; }
    .field { margin-bottom: 12px; }
    .field label {
      display: block;
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
      margin-bottom: 4px;
    }
    .field input[type="text"], .field select { width: 100%; }
    .roles-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 10px;
      margin-bottom: 14px;
    }
    /* 6 角色网格为 3 列 x 2 行（t_39732d30）；空位角色 tag 虚线样式区分。 */
    .tag.role-empty { color: var(--muted); border-style: dashed; }
    @media (max-width: 640px) {
      .roles-grid { grid-template-columns: 1fr; }
    }
    .multi-select {
      position: relative;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg);
    }
    .multi-select summary {
      list-style: none;
      cursor: pointer;
      padding: 7px 10px;
      font-size: 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
    }
    .multi-select summary::-webkit-details-marker { display: none; }
    .multi-select-menu {
      border-top: 1px solid var(--border);
      padding: 6px 8px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      max-height: 160px;
      overflow-y: auto;
      background: var(--surface);
    }
    .multi-option {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      cursor: pointer;
      padding: 2px 4px;
      border-radius: 4px;
    }
    .multi-option:hover { background: var(--surface-2); }
    .role-hint {
      margin: -4px 0 12px;
      font-size: 12px;
      color: var(--muted);
      line-height: 1.5;
    }
    .group-box {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px 12px;
      margin-bottom: 14px;
      font-size: 12px;
    }
    .group-goal {
      margin-top: 8px;
      padding: 8px;
      white-space: pre-wrap;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 4px;
      white-space: pre-wrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      max-height: 160px;
      overflow-y: auto;
    }
    .modal-footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      padding-top: 10px;
      border-top: 1px solid var(--border);
    }
    .modal-footer-right { display: flex; gap: 8px; flex-wrap: wrap; }
    /* 移动端侧边栏抽屉（任务 t_9a56abbf）：左侧滑出 + 半透明遮罩，桌面端强制隐藏。 */
    .drawer-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.45);
      z-index: 150;
      display: none;
    }
    .drawer-backdrop.open { display: block; }
    .drawer {
      position: fixed;
      top: 0;
      left: 0;
      bottom: 0;
      width: 232px;
      background: var(--surface);
      border-right: 1px solid var(--border);
      z-index: 200;
      transform: translateX(-100%);
      transition: transform 0.2s ease;
      display: flex;
      flex-direction: column;
      padding: 12px;
    }
    .drawer.open { transform: translateX(0); }
    .drawer-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-bottom: 10px;
      margin-bottom: 8px;
      border-bottom: 1px solid var(--border);
      font-size: 14px;
    }
    .drawer-head button {
      border: none;
      background: transparent;
      color: var(--muted);
      font-size: 16px;
      line-height: 1;
      padding: 2px 8px;
    }
    .drawer-nav { display: flex; flex-direction: column; gap: 4px; }
    .drawer-item {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      text-align: left;
      padding: 9px 10px;
      border: 1px solid transparent;
      border-radius: 6px;
      background: transparent;
      color: var(--text);
    }
    .drawer-item:hover { background: var(--surface-2); }
    .drawer-item.active {
      background: var(--surface-2);
      border-color: var(--accent);
      color: var(--accent);
      font-weight: 600;
    }

    /* t_e1f64b57：看板设置面板（损坏告警横幅 / 说明 / 保存状态）。 */
    .settings-error {
      margin: 0 0 12px;
      padding: 8px 10px;
      border: 1px solid #d33;
      border-radius: 6px;
      background: rgba(221, 51, 51, 0.08);
      color: #d33;
      font-size: 13px;
      line-height: 1.5;
    }
    .settings-hint {
      margin: 4px 0 10px;
      color: #888;
      font-size: 12px;
      line-height: 1.5;
    }
    .settings-status {
      margin-right: 10px;
      font-size: 13px;
    }
  </style>
</head>
<body>
  <header>
    <div class="header-left">
      <a class="back-link" id="backLink" href="${safeHome}">← 返回 DSH</a>
      <h1>DSH Mini Board</h1>
    </div>
    <div class="toolbar">
      <button id="mobileMenuBtn" class="mobile-menu-btn" type="button" aria-controls="drawerSidebar" aria-expanded="false">☰ Todo (0)</button>
      <div class="search-wrap">
        <input type="text" id="searchInput" placeholder="搜索标题 / 描述 / ID / 负责人..." autocomplete="off" aria-label="搜索任务" />
        <button type="button" id="searchClearBtn" class="search-clear" aria-label="清空搜索" hidden>×</button>
      </div>
      <select id="filterBot"><option value="">全部 Bot</option></select>
      <button id="refreshBtn">刷新</button>
      <button id="settingsBtn">设置</button>
    </div>
  </header>

  <form class="create-bar" id="createForm">
    <input id="titleInput" placeholder="任务 / Bug 标题（必填）" required />
    <input id="descInput" placeholder="描述 / 复现步骤（选填）" />
    <select id="botSelect"></select>
    <input id="createCategory" list="categoryList" placeholder="分类（选填）" autocomplete="off" />
    <button class="primary" type="submit">新增任务</button>
  </form>
  <datalist id="categoryList"></datalist>

  <main class="board view-todo" id="boardMain">
    <section class="col" data-col="plan" id="col-plan-section">
      <div class="col-head"><span>PLAN</span><span class="badge" id="count-plan">0</span></div>
      <div class="col-hint">需求缓存区，不参与疯狂调度，推进时手动移入 TODO</div>
      <div id="col-plan"></div>
    </section>
    <section class="col" data-col="todo">
      <div class="col-head"><span>TODO</span><span class="badge" id="count-todo">0</span></div>
      <div id="col-todo"></div>
    </section>
    <section class="col" data-col="doing">
      <div class="col-head"><span>DOING</span><span class="badge" id="count-doing">0</span></div>
      <div id="col-doing"></div>
    </section>
    <section class="col" data-col="done">
      <div class="col-head"><span>DONE</span><span class="badge" id="count-done">0</span></div>
      <div class="col-hint" id="doneRetainHint">done 超过 7 天自动清理</div>
      <div id="col-done"></div>
    </section>
  </main>

  <div class="modal-backdrop" id="detailModal">
    <div class="modal">
      <div class="modal-head">
        <h2 id="detailHeader">任务详情</h2>
        <button type="button" onclick="closeDetail()">关闭</button>
      </div>
      <div class="field">
        <label>任务标题</label>
        <input type="text" id="detailTitle" />
      </div>
      <div class="field">
        <label>任务描述 / 验收说明</label>
        <textarea id="detailDesc" rows="3"></textarea>
      </div>
      <div class="field">
        <label>状态</label>
        <select id="detailStatus">
          <option value="todo">TODO</option>
          <option value="plan">PLAN</option>
          <option value="doing">DOING</option>
          <option value="done">DONE</option>
        </select>
      </div>
      <div class="field">
        <label>项目分类</label>
        <input id="detailCategory" list="categoryList" placeholder="分类（选填）" autocomplete="off" />
      </div>

      <div class="roles-grid">
        <div class="field">
          <label>Owner 团队主管（可多选）</label>
          <details class="multi-select" id="role-owner" open>
            <summary><span id="summary-owner">未选择</span><span>▾</span></summary>
            <div class="multi-select-menu" id="menu-owner"></div>
          </details>
        </div>
        <div class="field">
          <label>PM 项目经理（可多选）</label>
          <details class="multi-select" id="role-pm" open>
            <summary><span id="summary-pm">未选择</span><span>▾</span></summary>
            <div class="multi-select-menu" id="menu-pm"></div>
          </details>
        </div>
        <div class="field">
          <label>TL 主程（可多选）</label>
          <details class="multi-select" id="role-tl" open>
            <summary><span id="summary-tl">未选择</span><span>▾</span></summary>
            <div class="multi-select-menu" id="menu-tl"></div>
          </details>
        </div>
        <div class="field">
          <label>RD 开发（可多选）</label>
          <details class="multi-select" id="role-rd" open>
            <summary><span id="summary-rd">未选择</span><span>▾</span></summary>
            <div class="multi-select-menu" id="menu-rd"></div>
          </details>
        </div>
        <div class="field">
          <label>QA 测试（可多选）</label>
          <details class="multi-select" id="role-qa" open>
            <summary><span id="summary-qa">未选择</span><span>▾</span></summary>
            <div class="multi-select-menu" id="menu-qa"></div>
          </details>
        </div>
        <div class="field">
          <label>UAT 验收（可多选）</label>
          <details class="multi-select" id="role-uat" open>
            <summary><span id="summary-uat">未选择</span><span>▾</span></summary>
            <div class="multi-select-menu" id="menu-uat"></div>
          </details>
        </div>
      </div>

      <div class="role-hint" id="detailRoleHint" style="display:none;"></div>

      <div class="field">
        <label>执行回执 / 备注</label>
        <textarea id="detailResult" rows="2"></textarea>
      </div>

      <div class="group-box" id="detailGroupBox"></div>

      <div class="modal-footer">
        <button type="button" class="danger" onclick="deleteFromDetail()">删除任务</button>
        <div class="modal-footer-right">
          <button type="button" onclick="saveDetail()">保存配置</button>
          <button type="button" class="ok" id="createGroupButton" onclick="createGroupFromDetail()">创建任务群并发送目标</button>
        </div>
      </div>
    </div>
  </div>

  <div class="modal-backdrop" id="settingsModal">
    <div class="modal">
      <div class="modal-head">
        <h2>看板设置</h2>
        <button type="button" onclick="closeSettings()">关闭</button>
      </div>
      <div class="settings-error" id="settingsError" style="display:none;"></div>
      <div class="field">
        <label>疯狂模式 doing 并发上限</label>
        <input type="number" id="settingCrazyMaxConcurrent" min="1" step="1" placeholder="默认 3" />
      </div>
      <div class="field">
        <label>进入 done 后自动解散群（天）</label>
        <input type="number" id="settingGroupDissolveAfterDays" min="1" step="1" placeholder="默认 3" />
      </div>
      <div class="field">
        <label>done 任务自动清理（天）</label>
        <input type="number" id="settingDoneTaskRetentionDays" min="1" step="1" placeholder="默认 7" />
      </div>
      <div class="settings-hint">保存后立即生效：并发上限在下次自动准入时按最新值控制（降档不取消存量任务）；解散/清理窗口从下一轮巡检生效。设置损坏时自动准入与解散/清理会暂停，重新保存即可恢复。手动创建任务群不受这些配置影响。</div>
      <div class="modal-footer">
        <div class="modal-footer-right">
          <span class="settings-status" id="settingsStatus"></span>
          <button type="button" class="ok" id="settingsSaveBtn">保存设置</button>
        </div>
      </div>
    </div>
  </div>

  <div class="drawer-backdrop" id="drawerBackdrop"></div>
  <aside class="drawer" id="drawerSidebar" aria-hidden="true" aria-label="看板栏目切换">
    <div class="drawer-head">
      <strong>看板栏目</strong>
      <button type="button" id="drawerCloseBtn" aria-label="关闭侧边栏">×</button>
    </div>
    <nav class="drawer-nav">
      <button type="button" class="drawer-item active" data-view="todo" aria-current="true">Todo<span class="badge" id="drawer-count-todo">0</span></button>
      <button type="button" class="drawer-item" data-view="plan" aria-current="false">Plan<span class="badge" id="drawer-count-plan">0</span></button>
      <button type="button" class="drawer-item" data-view="doing" aria-current="false">Doing<span class="badge" id="drawer-count-doing">0</span></button>
      <button type="button" class="drawer-item" data-view="done" aria-current="false">Done<span class="badge" id="drawer-count-done">0</span></button>
      <button type="button" class="drawer-item" data-view="all" aria-current="false">全部<span class="badge" id="drawer-count-all">0</span></button>
    </nav>
  </aside>

  <script>
    const BASE = ${JSON.stringify(safeBase)};
    // 「上次分配」记忆纯函数（唯一真源 src/last-assignee.mjs，toString 注入；
    // 声明顺序即依赖顺序：后者可引用前者）。
    const normalizeLastAssigneeName = (${normalizeLastAssigneeName.toString()});
    const normalizeAssigneeRoleList = (${normalizeAssigneeRoleList.toString()});
    const extractLastAssigneeFromTasks = (${extractLastAssigneeFromTasks.toString()});
    const mergeLastAssigneeRecord = (${mergeLastAssigneeRecord.toString()});
    const resolveDefaultAssignee = (${resolveDefaultAssignee.toString()});
    const resolveDetailInitialRoles = (${resolveDetailInitialRoles.toString()});
    // 关键词搜索纯函数（任务 t_9a56abbf，唯一真源 src/ui.mjs，toString 注入；
    // 声明顺序即依赖顺序：后者可引用前者）。
    const parseSearchKeywords = (${parseSearchKeywords.toString()});
    const taskSearchHaystack = (${taskSearchHaystack.toString()});
    const taskMatchesKeywords = (${taskMatchesKeywords.toString()});
    const state = { bots: [], tasks: [], activeTaskId: null, lastAssigneeRecord: null, searchQuery: '', mobileView: 'todo', settings: null, categories: [] };
    // 移动端单列聚焦视图（任务 t_9a56abbf）：可选栏目与显示名。
    const MOBILE_VIEWS = ['todo', 'plan', 'doing', 'done', 'all'];
    const MOBILE_VIEW_LABELS = { todo: 'Todo', plan: 'Plan', doing: 'Doing', done: 'Done', all: '全部' };
    // 看板状态顺序（plan 为需求缓存区，不参与疯狂调度）。
    const BOARD_STATUSES = ['todo', 'plan', 'doing', 'done'];
    // 6 角色流水线（t_39732d30）：唯一真源是 src/store.mjs 的 ROLE_KEYS/DEFAULT_ROLE_BOTS，
    // 页面侧为内联镜像（防漂移断言见 test/six-role-pipeline.test.mjs T8）。
    const PAGE_ROLE_KEYS = ['owner', 'pm', 'tl', 'rd', 'qa', 'uat'];
    const PAGE_DEFAULT_ROLE_BOTS = { owner: 'antigravity', pm: 'codex', tl: 'minimax-pro', rd: 'minimax', qa: 'chief', uat: 'kimi' };
    // 名册归一 Bot 名（与宿主 findBot 同口径：trim + 忽略大小写）；未命中返回 null。
    function canonicalBotByName(name) {
      const wanted = String(name == null ? '' : name).trim().toLowerCase();
      if (!wanted) return null;
      for (const bot of state.bots) {
        if (String(bot).trim().toLowerCase() === wanted) return bot;
      }
      return null;
    }
    const ROOM_KEY = 'dsh_mini_board_open_room';
    const LAST_ASSIGNEE_KEY = 'dsh_mini_board_last_assignee';
    let creatingGroup = false;

    // 如果被嵌入在 DSH iframe 内部，隐藏多余的返回按钮
    if (window.self !== window.top) {
      const backEl = document.getElementById('backLink');
      if (backEl) backEl.style.display = 'none';
    }

    async function api(subPath, options) {
      const res = await fetch(BASE + subPath, Object.assign({
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
      }, options || {}));
      const data = await res.json().catch(function() { return null; });
      if (!res.ok || !data) {
        // t_e1f64b57：错误分级元数据（纯增量、向后兼容）——status 为 HTTP 状态码
        //（服务端桥接错误码映射 400/409/410/503），供建群失败区分「确定错误」与
        //「结果待确认」。fetch 网络失败抛出的 TypeError 无 status，调用方按不确定处理。
        const err = new Error(data && data.error || '看板请求失败（HTTP ' + res.status + '）');
        err.status = res.status;
        throw err;
      }
      return data;
    }

    // 群移入 done 分组的待重试提示（2026-12-14，任务 t_ecebf9be）：
    // PATCH 响应 groupSync.status === 'pending' 时显式告知，巡检会自动重试。
    function notifyGroupSyncPending(data) {
      if (!data || !data.groupSync || data.groupSync.status !== 'pending') return;
      var message = data.groupSync.message || '群移动至 done 分组待重试';
      alert('任务已保存，但' + message + '。看板巡检会自动重试移群。');
    }


    function escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    // 协议白名单守卫（2026-12-13 安全修复）：仅放行 http(s) 与单斜杠开头站内相对路径；
    // 拦截 file://、javascript:、data: 与 //evil.com，防「内容不可加载或链接至 file:///」类错误。
    // 独立成函数，不混入 escapeHtml（转义只负责转义）。
    function safeUrl(u) {
      const s = String(u == null ? '' : u).trim();
      if (!s || Array.from(s).some(function(ch) { return ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 92; })) return '';
      const lower = s.toLowerCase();
      if (lower.startsWith('http://') || lower.startsWith('https://')) return s;
      if (s.startsWith('/') && !s.startsWith('//')) return s;
      return '';
    }

    async function loadMeta() {
      const meta = await api('/api/meta');
      state.bots = meta.bots || [];
      // 阶段二 B-2（t_50332908）：服务端增量字段——宿主桥接可用性 + 「上次分配」
      // 记忆（服务端记忆优先；localStorage 仅作旧浏览器兜底预填）。
      state.lastAssigneeRecord = meta.lastAssignee && meta.lastAssignee.roles ? meta.lastAssignee.roles : null;
      // t_e1f64b57：增量设置快照（损坏 → ok=false；done 列提示动态展示）。
      state.settings = meta.settings || null;
      state.categories = Array.isArray(meta.categories) ? meta.categories : [];
      renderDoneRetainHint();
      const categoryList = document.getElementById('categoryList');
      if (categoryList) {
        categoryList.innerHTML = state.categories.map(function(c) {
          return '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + '</option>';
        }).join('');
      }
      const botSelect = document.getElementById('botSelect');
      const filterBot = document.getElementById('filterBot');
      botSelect.innerHTML = '<option value="">Owner（选填）</option>' +
        state.bots.map(function(b) {
          return '<option value="' + escapeHtml(b) + '">' + escapeHtml(b) + '</option>';
        }).join('');
      filterBot.innerHTML = '<option value="">全部 Bot</option>' +
        state.bots.map(function(b) {
          return '<option value="' + escapeHtml(b) + '">' + escapeHtml(b) + '</option>';
        }).join('');
    }

    // ---- t_e1f64b57：看板设置面板（三项整组读写；损坏态显式展示、重新保存可恢复） ----

    // done 列提示随设置快照动态更新（损坏 → 显式提示暂停，绝不显示假默认值）。
    function renderDoneRetainHint() {
      const hint = document.getElementById('doneRetainHint');
      if (!hint) return;
      const settings = state.settings;
      if (settings && settings.ok === false) {
        hint.textContent = '看板设置损坏：自动清理已暂停，请在设置中重新保存';
        return;
      }
      const days = settings && settings.values ? settings.values.doneTaskRetentionDays : 7;
      hint.textContent = 'done 超过 ' + days + ' 天自动清理';
    }

    window.openSettings = async function() {
      const errorBox = document.getElementById('settingsError');
      const statusBox = document.getElementById('settingsStatus');
      errorBox.style.display = 'none';
      statusBox.textContent = '';
      let view;
      try {
        view = await api('/api/settings');
      } catch (err) {
        alert('读取看板设置失败：' + err.message);
        return;
      }
      const values = view.values;
      // 损坏态 get()=null：输入框留空（placeholder 提示默认值），绝不预填假值。
      document.getElementById('settingCrazyMaxConcurrent').value = values ? String(values.crazyMaxConcurrent) : '';
      document.getElementById('settingGroupDissolveAfterDays').value = values ? String(values.groupDissolveAfterDays) : '';
      document.getElementById('settingDoneTaskRetentionDays').value = values ? String(values.doneTaskRetentionDays) : '';
      if (view.ok === false) {
        errorBox.textContent = '看板设置损坏：' + (view.error || '未知错误') + '。自动准入与解散/清理已暂停，请重新填写三项并保存以恢复。';
        errorBox.style.display = 'block';
      }
      document.getElementById('settingsModal').classList.add('open');
    };

    window.closeSettings = function() {
      document.getElementById('settingsModal').classList.remove('open');
    };

    window.saveSettings = async function() {
      const statusBox = document.getElementById('settingsStatus');
      const readPositiveInt = function(id) {
        const raw = String(document.getElementById(id).value).trim();
        // t_e1f64b57 UAT 阻断修复：整个 HTML 是模板字面量，旧校验正则里的反斜杠
        // d 转义会被模板反转义丢失（浏览器收到只匹配字面 d 的正则，拒绝一切
        // 正整数）。正整数校验必须用模板安全写法 [0-9]；模板内严禁反斜杠正则转义。
        if (!/^[0-9]+$/.test(raw)) return null;
        const n = Number(raw);
        return Number.isSafeInteger(n) && n > 0 ? n : null;
      };
      const body = {
        crazyMaxConcurrent: readPositiveInt('settingCrazyMaxConcurrent'),
        groupDissolveAfterDays: readPositiveInt('settingGroupDissolveAfterDays'),
        doneTaskRetentionDays: readPositiveInt('settingDoneTaskRetentionDays'),
      };
      if (body.crazyMaxConcurrent === null || body.groupDissolveAfterDays === null || body.doneTaskRetentionDays === null) {
        statusBox.textContent = '保存失败：三项均须为正整数';
        return;
      }
      const saveBtn = document.getElementById('settingsSaveBtn');
      saveBtn.disabled = true;
      try {
        const view = await api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });
        state.settings = view;
        renderDoneRetainHint();
        document.getElementById('settingsError').style.display = 'none';
        statusBox.textContent = '已保存';
      } catch (err) {
        // 400（字段校验）/ 500（落盘失败）均显式展示服务端错误，绝不静默成功。
        statusBox.textContent = '保存失败：' + err.message;
      } finally {
        saveBtn.disabled = false;
      }
    };

    async function loadTasks() {
      const assignee = document.getElementById('filterBot').value;
      const qs = assignee ? '?assignee=' + encodeURIComponent(assignee) : '';
      const data = await api('/api/tasks' + qs);
      state.tasks = data.tasks || [];
      render();
      if (state.activeTaskId) {
        const active = state.tasks.find(function(t) { return t.id === state.activeTaskId; });
        if (active) renderGroupBox(active);
      }
    }

    // ---- 「上次分配」记忆（t_00b71691：前端默认选中上次分配的人） ----
    // 读写安全封装：try/catch 只包存储 API 与 JSON 解析（不可用/坏记录一律
    // 视为「无记录」，交给最近任务兜底），不包任何业务逻辑——归一、合并、
    // 决议全部在 src/last-assignee.mjs 的纯函数里显式完成，不吞业务错误。

    function loadLastAssigneeRecord() {
      try {
        const raw = window.localStorage.getItem(LAST_ASSIGNEE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        return parsed;
      } catch (err) {
        return null;
      }
    }

    // 阶段二 B-2：服务端记忆优先；localStorage 仅作旧浏览器兜底预填
    // （仅用户提交后才进服务端记忆，见 createGroupFromDetail 与 saveDetail 路径）。
    function currentLastAssigneeRecord() {
      return state.lastAssigneeRecord || loadLastAssigneeRecord();
    }

    function saveLastAssigneeRecord(incoming) {
      const merged = mergeLastAssigneeRecord(currentLastAssigneeRecord(), incoming, state.bots);
      // 6 角色判空（t_39732d30）：至少一个角色有成员才写记忆；快照恒为 6 键。
      const roleKeys = ['owner', 'pm', 'tl', 'rd', 'qa', 'uat'];
      if (roleKeys.every(function(key) { return merged[key].length === 0; })) return;
      const snapshot = {};
      roleKeys.forEach(function(key) { snapshot[key] = merged[key]; });
      state.lastAssigneeRecord = snapshot;
      try {
        window.localStorage.setItem(LAST_ASSIGNEE_KEY, JSON.stringify(merged));
      } catch (err) {
        // 存储不可用（隐私模式/配额满）：记忆降级为「最近任务兜底」，不阻断业务。
      }
    }

    // 把决议结果落到 #botSelect：owner 已按名册归一为宿主真实名（option 必存在）；
    // 决议为空（无记忆，或上次的人已不在名册）时保持未选，绝不塞假默认值。
    function applyDefaultAssignee() {
      const botSelect = document.getElementById('botSelect');
      if (!botSelect) return;
      const resolved = resolveDefaultAssignee(currentLastAssigneeRecord(), state.tasks, state.bots);
      if (resolved.owner) botSelect.value = resolved.owner;
    }

    function formatRoleTags(task) {
      const r = task.roles || {};
      const parts = [];
      // 6 角色 tag 按固定顺序输出、空位显示 -（t_39732d30）；空位 tag 用 role-empty 虚线样式区分。
      const roleKeys = ['owner', 'pm', 'tl', 'rd', 'qa', 'uat'];
      const roleLabels = { owner: 'Owner', pm: 'PM', tl: 'TL', rd: 'RD', qa: 'QA', uat: 'UAT' };
      roleKeys.forEach(function(key) {
        const list = Array.isArray(r[key]) ? r[key] : [];
        const cls = list.length ? 'tag' : 'tag role-empty';
        parts.push('<span class="' + cls + '">' + roleLabels[key] + ': ' + escapeHtml(list.length ? list.join(', ') : '-') + '</span>');
      });
      if (task.group) {
        const isCreated = task.group.status === 'created';
        const label = isCreated ? '群' : task.group.status === 'created_unsent' ? '群已建，待发目标' : '群规格';
        parts.push('<span class="tag' + (isCreated ? ' ok' : '') + '">' + label + '：' + escapeHtml(task.group.name || task.group.id) + '</span>');
      }
      return parts.join('');
    }

    function render() {
      // 关键词搜索过滤（任务 t_9a56abbf）：纯前端实时过滤 state.tasks，
      // 与 Bot 筛选（loadTasks 服务端过滤）叠加生效，刷新/建单/改状态后自动保留。
      const keywords = parseSearchKeywords(state.searchQuery);
      const totals = {};
      const hits = {};
      BOARD_STATUSES.forEach(function(status) {
        const all = state.tasks.filter(function(t) { return t.status === status; });
        const list = keywords.length
          ? all.filter(function(t) { return taskMatchesKeywords(t, keywords); })
          : all;
        totals[status] = all.length;
        hits[status] = list.length;
        document.getElementById('count-' + status).textContent = keywords.length
          ? (list.length + '/' + all.length)
          : String(all.length);
        const container = document.getElementById('col-' + status);
        if (!container) return;
        if (keywords.length && list.length === 0) {
          container.innerHTML = '<div class="col-empty">无匹配任务</div>';
          return;
        }
        container.innerHTML = list.map(function(task) {
          const statusOptions = BOARD_STATUSES.map(function(s) {
            return '<option value="' + s + '"' + (task.status === s ? ' selected' : '') + '>' + s.toUpperCase() + '</option>';
          }).join('');
          const categoryTag = task.category
            ? '<span class="tag">分类: ' + escapeHtml(task.category) + '</span>'
            : '';
          return '<div class="card" data-id="' + escapeHtml(task.id) + '">' +
            '<div class="card-title" onclick="openDetail(\\\'' + escapeHtml(task.id) + '\\\')">' + escapeHtml(task.title) + '</div>' +
            (task.description ? '<div class="card-desc">' + escapeHtml(task.description) + '</div>' : '') +
            '<div class="card-meta">' +
              '<span class="tag">' + escapeHtml(task.id) + '</span>' +
              '<span class="tag">来源: ' + escapeHtml(task.source) + '</span>' +
              categoryTag +
              (task.status === 'done' && task.doneAt ? '<span class="tag">完成于 ' + escapeHtml(task.doneAt) + '</span>' : '') +
              formatRoleTags(task) +
            '</div>' +
            (task.result ? '<div class="card-result">' + escapeHtml(task.result) + '</div>' : '') +
            '<div class="card-actions">' +
              '<select onchange="updateTask(\\\'' + escapeHtml(task.id) + '\\\', { status: this.value })">' + statusOptions + '</select>' +
              '<button onclick="openDetail(\\\'' + escapeHtml(task.id) + '\\\')">详情 / 配置人员</button>' +
              '<button class="danger" onclick="deleteTask(\\\'' + escapeHtml(task.id) + '\\\')">删除</button>' +
            '</div>' +
          '</div>';
        }).join('');
      });
      // plan 缓存区为空时默认隐藏该列（与移动端入口），避免空列占位。
      const planEmpty = totals.plan === 0;
      const board = document.getElementById('boardMain');
      if (planEmpty && state.mobileView === 'plan') {
        state.mobileView = 'todo';
        if (board) {
          MOBILE_VIEWS.forEach(function(v) { board.classList.remove('view-' + v); });
          board.classList.add('view-todo');
        }
      }
      if (board) {
        if (planEmpty) board.classList.add('no-plan'); else board.classList.remove('no-plan');
      }
      const planSection = document.getElementById('col-plan-section');
      if (planSection) {
        if (planEmpty) planSection.classList.add('col-hidden'); else planSection.classList.remove('col-hidden');
      }
      document.querySelectorAll('.drawer-item').forEach(function(el) {
        if (el.getAttribute('data-view') !== 'plan') return;
        if (planEmpty) el.classList.add('drawer-item-hidden'); else el.classList.remove('drawer-item-hidden');
      });
      renderDrawerCounts(keywords, totals, hits);
      renderMobileMenuLabel(totals, hits, keywords);
    }

    // ---- 搜索与移动端侧边栏辅助函数（任务 t_9a56abbf） ----
    // 注意：本组函数只允许用回归测试 VM mock 支持的 DOM API
    // （getElementById + 属性赋值 / addEventListener / classList.add/remove），
    // document 级监听与 scrollTo/setAttribute 只出现在真实点击事件路径里。

    function renderDrawerCounts(keywords, totals, hits) {
      BOARD_STATUSES.forEach(function(status) {
        const el = document.getElementById('drawer-count-' + status);
        if (!el) return;
        el.textContent = keywords.length ? (hits[status] + '/' + totals[status]) : String(totals[status]);
      });
      const allEl = document.getElementById('drawer-count-all');
      if (!allEl) return;
      const hitSum = BOARD_STATUSES.reduce(function(sum, s) { return sum + hits[s]; }, 0);
      const totalSum = BOARD_STATUSES.reduce(function(sum, s) { return sum + totals[s]; }, 0);
      allEl.textContent = keywords.length ? (hitSum + '/' + totalSum) : String(totalSum);
    }

    function renderMobileMenuLabel(totals, hits, keywords) {
      const menuBtn = document.getElementById('mobileMenuBtn');
      if (!menuBtn) return;
      const view = state.mobileView;
      let shown;
      if (view === 'all') {
        shown = keywords.length ? BOARD_STATUSES.reduce(function(s, k) { return s + hits[k]; }, 0)
          : BOARD_STATUSES.reduce(function(s, k) { return s + totals[k]; }, 0);
      } else {
        shown = keywords.length ? hits[view] : totals[view];
      }
      menuBtn.textContent = '☰ ' + MOBILE_VIEW_LABELS[view] + ' (' + String(shown) + ')';
    }

    function syncSearchClearButton() {
      const btn = document.getElementById('searchClearBtn');
      const input = document.getElementById('searchInput');
      if (btn && input) btn.hidden = !input.value;
    }

    function clearSearch() {
      const input = document.getElementById('searchInput');
      if (input) input.value = '';
      state.searchQuery = '';
      syncSearchClearButton();
      render();
    }

    function isDrawerOpen() {
      const drawer = document.getElementById('drawerSidebar');
      return Boolean(drawer && drawer.classList.contains('open'));
    }

    function openDrawer() {
      const drawer = document.getElementById('drawerSidebar');
      const backdrop = document.getElementById('drawerBackdrop');
      const menuBtn = document.getElementById('mobileMenuBtn');
      if (drawer) { drawer.classList.add('open'); drawer.setAttribute('aria-hidden', 'false'); }
      if (backdrop) backdrop.classList.add('open');
      if (menuBtn) menuBtn.setAttribute('aria-expanded', 'true');
    }

    function closeDrawer() {
      const drawer = document.getElementById('drawerSidebar');
      const backdrop = document.getElementById('drawerBackdrop');
      const menuBtn = document.getElementById('mobileMenuBtn');
      if (drawer) { drawer.classList.remove('open'); drawer.setAttribute('aria-hidden', 'true'); }
      if (backdrop) backdrop.classList.remove('open');
      if (menuBtn) menuBtn.setAttribute('aria-expanded', 'false');
    }

    function setMobileView(view) {
      state.mobileView = MOBILE_VIEWS.indexOf(view) === -1 ? 'todo' : view;
      const board = document.getElementById('boardMain');
      if (board) {
        MOBILE_VIEWS.forEach(function(v) { board.classList.remove('view-' + v); });
        board.classList.add('view-' + state.mobileView);
      }
      document.querySelectorAll('.drawer-item').forEach(function(el) {
        const active = el.getAttribute('data-view') === state.mobileView;
        if (active) {
          el.classList.add('active');
          el.setAttribute('aria-current', 'true');
        } else {
          el.classList.remove('active');
          el.setAttribute('aria-current', 'false');
        }
      });
      render();
    }

    function renderRoleSelector(roleKey, selectedList) {
      // 存量任务里可能存着旧写法（如小写 'chief'），而真实 Bot 名是 'Chief'。
      // 回显按忽略大小写匹配，选中项一律回填宿主真实名——既不丢存量配置，
      // 也不会把错误名字继续写回。
      const canonicalByKey = {};
      state.bots.forEach(function(bot) {
        canonicalByKey[String(bot).trim().toLowerCase()] = bot;
      });
      const selectedSet = new Set((selectedList || []).map(function(n) {
        const key = String(n || '').trim().toLowerCase();
        return Object.hasOwn(canonicalByKey, key) ? canonicalByKey[key] : n;
      }));
      const menu = document.getElementById('menu-' + roleKey);
      menu.innerHTML = state.bots.map(function(bot) {
        const checked = selectedSet.has(bot) ? ' checked' : '';
        return '<label class="multi-option">' +
          '<input type="checkbox" value="' + escapeHtml(bot) + '"' + checked +
          ' onchange="updateRoleSummary(\\\'' + roleKey + '\\\')" />' +
          '<span>' + escapeHtml(bot) + '</span>' +
        '</label>';
      }).join('');
      updateRoleSummary(roleKey);
    }

    window.updateRoleSummary = function(roleKey) {
      const vals = getSelectedRoles(roleKey);
      document.getElementById('summary-' + roleKey).textContent = vals.length ? vals.join(', ') : '未选择';
    };

    function getSelectedRoles(roleKey) {
      const inputs = document.querySelectorAll('#menu-' + roleKey + ' input[type="checkbox"]:checked');
      return Array.from(inputs).map(function(el) { return el.value; });
    }

    function renderGroupBox(task) {
      const box = document.getElementById('detailGroupBox');
      if (!task.group) {
        box.innerHTML = '<strong>关联群状态：</strong>尚未创建群。配置角色分工（Owner / PM / TL / RD / QA / UAT）后，可创建任务群并发送目标。';
        return;
      }
      const g = task.group;
      // 安全守卫（2026-12-13）：仅协议白名单通过的 URL 才渲染链接，file:/// 等危险值不渲染 <a>。
      const safeGroupUrl = safeUrl(g.url);
      const linkHtml = safeGroupUrl
        ? ' · <a href="' + escapeHtml(safeGroupUrl) + '" target="_blank" rel="noopener noreferrer">打开群聊</a>'
        : (g.url ? ' · <span style="color:var(--muted);">（群链接不在协议白名单内，未渲染为链接）</span>' : '');
      // 文案区分（方案 A）：明确区分「已建群」与「仅生成建群规格」，杜绝假绿。
      const statusLabel = g.status === 'created' ? '已创建群'
        : g.status === 'created_unsent' ? '历史群已创建，首条目标消息待核对，请在 DSH 打开原群确认'
        : g.status === 'ready_spec' ? '仅生成建群规格（宿主未暴露建群 API）'
        : g.status === 'dispatched_cli' ? '已派发建群 CLI（实际结果以命令为准）'
        : '群状态';
      box.innerHTML =
        '<div><strong>' + statusLabel + '：</strong>' + escapeHtml(g.name) + linkHtml + '</div>' +
        (isRealGroup(g) ? '<div>群 ID：<code>' + escapeHtml(g.id) + '</code> · <a href="/" target="_top">返回 DSH</a></div>' : '') +
        '<div style="margin-top:4px;color:var(--muted);">群成员：' + escapeHtml((g.members || []).join(', ')) + '</div>' +
        (g.notice ? '<div class="group-goal"><strong>群公告：</strong>' + escapeHtml(g.notice) + '</div>' : '') +
        (g.noticeError ? '<div style="margin-top:4px;color:var(--danger);">群公告写入失败：' + escapeHtml(g.noticeError) + '</div>' : '') +
        '<div class="group-goal">' + escapeHtml(g.goal || '') + '</div>';
    }

    // 详情弹窗角色预填提示（t_00b71691 第二轮：默认预选必须显式告知；
    // 保存/建群成功后立即隐藏，杜绝「未保存却假装已保存」）。
    // 6 角色提示标签（t_39732d30 扩 6，顺序与 ROLE_KEYS 一致）。
    const ROLE_HINT_LABELS = { owner: 'Owner', pm: 'PM', tl: 'TL', rd: 'RD', qa: 'QA', uat: 'UAT' };

    function renderDetailRoleHint(prefilledRoles) {
      const hint = document.getElementById('detailRoleHint');
      if (!hint) return;
      const keys = Array.isArray(prefilledRoles) ? prefilledRoles : [];
      if (keys.length === 0) {
        hint.textContent = '';
        if (hint.style) hint.style.display = 'none';
        return;
      }
      const labels = keys.map(function(key) {
        return Object.hasOwn(ROLE_HINT_LABELS, key) ? ROLE_HINT_LABELS[key] : String(key);
      });
      hint.textContent = '未配置角色已默认预选（' + labels.join('、') + '，来自上次分配或角色默认 Bot），请核对后点击「保存配置」或「创建任务群并发送目标」生效';
      if (hint.style) hint.style.display = 'block';
    }

    window.openDetail = function(id) {
      const task = state.tasks.find(function(t) { return t.id === id; });
      if (!task) return;
      state.activeTaskId = id;
      document.getElementById('detailHeader').textContent = '任务详情 · ' + task.id;
      document.getElementById('detailTitle').value = task.title || '';
      document.getElementById('detailDesc').value = task.description || '';
      document.getElementById('detailStatus').value = task.status || 'todo';
      document.getElementById('detailResult').value = task.result || '';
      const detailCategory = document.getElementById('detailCategory');
      if (detailCategory) {
        const currentCategory = String(task.category || '');
        // 当前任务若带自定义类别，补进共享 datalist 建议（不覆盖预设）。
        if (currentCategory) {
          const list = document.getElementById('categoryList');
          if (list && ![...list.children].some((o) => o.value === currentCategory)) {
            list.insertAdjacentHTML('beforeend', '<option value="' + escapeHtml(currentCategory) + '">');
          }
        }
        detailCategory.value = currentCategory;
      }
      // 默认预选决议（t_00b71691 第二轮）：任务已有角色严格保留原值；
      // 未建群且非 done 的空角色才用「上次分配」预填，并显式提示。
      const initialRoles = resolveDetailInitialRoles(
        task,
        resolveDefaultAssignee(currentLastAssigneeRecord(), state.tasks, state.bots),
        state.bots,
      );
      // 6 角色默认协同（t_39732d30，antigravity 拍板）：任务未锁定（未建群且非 done）
      // 且角色仍为空的，预填名册中存在的默认 Bot（与上次分配预填同一显式提示链路）；
      // 用户可手动清空任意角色 → 提交时该键为 []，后端按显式跳过绝不回填默认。
      const locked = Boolean(task.group) || task.status === 'done';
      const prefilledRoles = initialRoles.prefilledRoles.slice();
      if (!locked) {
        PAGE_ROLE_KEYS.forEach(function(key) {
          if (initialRoles.roles[key].length > 0) return;
          const hit = canonicalBotByName(PAGE_DEFAULT_ROLE_BOTS[key]);
          if (hit) {
            initialRoles.roles[key] = [hit];
            prefilledRoles.push(key);
          }
        });
      }
      PAGE_ROLE_KEYS.forEach(function(key) {
        renderRoleSelector(key, initialRoles.roles[key]);
      });
      renderDetailRoleHint(prefilledRoles);
      renderGroupBox(task);
      document.getElementById('detailModal').classList.add('open');
    };

    window.closeDetail = function() {
      state.activeTaskId = null;
      document.getElementById('detailModal').classList.remove('open');
    };

    function collectDetailPayload() {
      const detailCategory = document.getElementById('detailCategory');
      return {
        title: document.getElementById('detailTitle').value.trim(),
        description: document.getElementById('detailDesc').value.trim(),
        status: document.getElementById('detailStatus').value,
        category: detailCategory ? detailCategory.value : '',
        result: document.getElementById('detailResult').value.trim(),
        // 6 键恒发（t_39732d30）：未选择的角色为 []——后端按键存在性判定显式跳过，
        // 绝不回填默认 Bot（PATCH 为整对象替换语义）。
        roles: {
          owner: getSelectedRoles('owner'),
          pm: getSelectedRoles('pm'),
          tl: getSelectedRoles('tl'),
          rd: getSelectedRoles('rd'),
          qa: getSelectedRoles('qa'),
          uat: getSelectedRoles('uat'),
        },
      };
    }

    window.saveDetail = async function() {
      if (!state.activeTaskId) return;
      const payload = collectDetailPayload();
      const data = await api('/api/tasks/' + encodeURIComponent(state.activeTaskId), {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      // 详情弹窗保存人员分配 → 同步更新「上次分配」记忆（空角色不覆盖）。
      saveLastAssigneeRecord(payload.roles);
      // 保存成功后角色已真实落库 → 立即隐藏预填提示。
      renderDetailRoleHint([]);
      notifyGroupSyncPending(data);
      await loadTasks();
    };

    function isRealGroup(group) {
      return Boolean(group && typeof group.id === 'string' && group.id.trim()
        && (group.status === 'created' || group.status === 'created_unsent'));
    }

    function goToRoom(group) {
      if (window.self !== window.top) return;
      try {
        window.sessionStorage.setItem(ROOM_KEY, JSON.stringify({
          roomId: group.id,
          sessionId: group.id,
          name: group.name,
          expiresAt: Date.now() + 60000,
        }));
        window.location.href = '/';
      } catch (err) {
        alert('群已保存：' + group.name + '（群 ID：' + group.id + '）。请点击「返回 DSH」打开群。');
      }
    }

    window.createGroupFromDetail = async function() {
      if (!state.activeTaskId || creatingGroup) return;
      creatingGroup = true;
      const taskId = state.activeTaskId;
      const taskPath = '/api/tasks/' + encodeURIComponent(taskId);
      const button = document.getElementById('createGroupButton');
      button.disabled = true;
      // t_e1f64b57：loading 立即可见——点击同步切换按钮文案（先于任何 await），
      // 防双击 creatingGroup 与 disabled 保留不变。
      button.textContent = '保存任务配置…';
      const patchTask = async function(patch) {
        const data = await api(taskPath, { method: 'PATCH', body: JSON.stringify(patch) });
        if (!data.task || data.task.id !== taskId) throw new Error('看板未确认任务已保存');
        if (state.activeTaskId === taskId) renderGroupBox(data.task);
        return data.task;
      };
      let phase = '保存任务配置';
      try {
        const payload = collectDetailPayload();
        delete payload.status;
        const task = await patchTask(payload);
        saveLastAssigneeRecord(payload.roles);
        renderDetailRoleHint([]);
        if (isRealGroup(task.group) && task.group.status === 'created') {
          goToRoom(task.group);
          return;
        }
        phase = '创建任务群';
        button.textContent = '创建任务群并发送目标…（最长约 2 分钟）';
        const data = await api(taskPath + '/create-group', { method: 'POST', body: '{}' });
        const serverGroup = data && data.task && data.task.group;
        if (!isRealGroup(serverGroup) || serverGroup.status !== 'created') {
          throw new Error('服务端未确认真实建群及首发');
        }
        if (state.activeTaskId === taskId) renderGroupBox(data.task);
        await loadTasks();
        goToRoom(serverGroup);
      } catch (err) {
        // t_e1f64b57：错误分级——保存失败明确显示且绝不发建群请求；确定性建群
        // 错误（400/409/410）保留真实信息；结果不确定（网络断/超时/503 未确认等）
        // 提示「待确认」：服务端按同键继续处理，用户可原键重试或稍后刷新查询。
        // 失败均在 finally 恢复可操作。
        const message = err && err.message ? err.message : String(err);
        if (phase === '保存任务配置') {
          alert('保存失败：' + message + '。未发送建群请求，请修正后重试。');
        } else {
          const status = err && typeof err.status === 'number' ? err.status : 0;
          if (status === 400 || status === 409 || status === 410) {
            alert('建群失败：' + message);
          } else {
            alert('建群结果待确认：' + message + '。服务端按同键继续处理（后台重试持续），可原键重试或稍后刷新查询。');
          }
        }
      } finally {
        creatingGroup = false;
        button.disabled = false;
        button.textContent = '创建任务群并发送目标';
      }
    };

    window.deleteFromDetail = async function() {
      if (!state.activeTaskId) return;
      if (!confirm('确认删除该任务？')) return;
      const id = state.activeTaskId;
      closeDetail();
      await api('/api/tasks/' + encodeURIComponent(id), { method: 'DELETE' });
      await loadTasks();
    };

    window.updateTask = async function(id, patch) {
      const data = await api('/api/tasks/' + encodeURIComponent(id), {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      notifyGroupSyncPending(data);
      await loadTasks();
    };
    window.deleteTask = async function(id) {
      if (!confirm('确认删除该任务？')) return;
      await api('/api/tasks/' + encodeURIComponent(id), { method: 'DELETE' });
      await loadTasks();
    };

    document.getElementById('createForm').addEventListener('submit', async function(e) {
      e.preventDefault();
      const title = document.getElementById('titleInput').value.trim();
      const description = document.getElementById('descInput').value.trim();
      const owner = document.getElementById('botSelect').value;
      const createCategory = document.getElementById('createCategory');
      const category = createCategory ? createCategory.value : '';
      if (!title) return;
      // t_39732d30：未选 Owner 时不发 roles 键——后端按契约填全 6 角色默认
      //（宿主名册门禁）；选了 Owner 只显式发 owner 键，其余 5 角色同样按
      //「双形态缺席」填默认。显式跳过（L1/L2）在详情弹窗完成：
      // collectDetailPayload 恒发 6 键，清空的键为 [] 后端按显式跳过绝不回填。
      const createBody = { title, description, assignee: owner, category, source: 'ui' };
      if (owner) createBody.roles = { owner: [owner] };
      await api('/api/tasks', {
        method: 'POST',
        body: JSON.stringify(createBody),
      });
      document.getElementById('titleInput').value = '';
      document.getElementById('descInput').value = '';
      await loadTasks();
      // 记住本次分配（留空不覆盖旧记忆），并把 #botSelect 复位到「上次分配的
      // Owner」——连续建单不必重选（标题/描述已清空，选择保留）。
      if (owner) saveLastAssigneeRecord({ owner: [owner] });
      applyDefaultAssignee();
    });

    document.getElementById('refreshBtn').addEventListener('click', loadTasks);
    // t_e1f64b57：设置面板接线（元素级监听；VM mock stub 同样提供 addEventListener）。
    document.getElementById('settingsBtn').addEventListener('click', function() { window.openSettings(); });
    document.getElementById('settingsSaveBtn').addEventListener('click', function() { window.saveSettings(); });
    document.getElementById('settingsModal').addEventListener('click', function(e) {
      if (e.target.id === 'settingsModal') window.closeSettings();
    });
    document.getElementById('filterBot').addEventListener('change', loadTasks);
    document.getElementById('detailModal').addEventListener('click', function(e) {
      if (e.target.id === 'detailModal') closeDetail();
    });

    // ---- 搜索框与移动端侧边栏接线（任务 t_9a56abbf） ----
    document.getElementById('searchInput').addEventListener('input', function() {
      state.searchQuery = this.value;
      syncSearchClearButton();
      render();
    });
    document.getElementById('searchClearBtn').addEventListener('click', clearSearch);
    document.getElementById('mobileMenuBtn').addEventListener('click', function() {
      if (isDrawerOpen()) closeDrawer(); else openDrawer();
    });
    document.getElementById('drawerCloseBtn').addEventListener('click', closeDrawer);
    document.getElementById('drawerBackdrop').addEventListener('click', closeDrawer);
    document.querySelectorAll('.drawer-item').forEach(function(el) {
      el.addEventListener('click', function() {
        setMobileView(el.getAttribute('data-view'));
        closeDrawer();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });
    // Esc：优先关闭侧边栏；侧边栏关闭时清空搜索关键词。
    // typeof 守卫：回归测试 VM mock 的 document 没有 addEventListener，不能裸调抛错。
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', function(e) {
        if (e.key !== 'Escape') return;
        // t_e1f64b57：设置 modal 优先关闭（与详情 modal 同款行为）。
        const settingsModal = document.getElementById('settingsModal');
        if (settingsModal && settingsModal.classList.contains('open')) { window.closeSettings(); return; }
        const modal = document.getElementById('detailModal');
        if (modal && modal.classList.contains('open')) return;
        if (isDrawerOpen()) { closeDrawer(); return; }
        const input = document.getElementById('searchInput');
        if (input && input.value) clearSearch();
      });
    }

    (async function() {
      await loadMeta();
      await loadTasks();
      // 名册与任务列表都就绪后，再把「上次分配的 Owner」落到 #botSelect 默认选中。
      applyDefaultAssignee();
      setInterval(loadTasks, 5000);
    })();
  </script>
</body>
</html>`;
}
