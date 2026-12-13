/**
 * 协议白名单守卫（2026-12-13 安全修复；与 homeworkv2web isValidSourceUrl 同款策略）。
 * 仅放行 http(s):// 绝对地址与单斜杠开头的站内相对路径；
 * 拦截 file://、javascript:、data: 与协议相对 //evil.com。
 * @param {unknown} u 任意来源 URL
 * @returns {string} 通过白名单返回原值；不安全返回空串
 */
export function safeUrl(u) {
  const s = String(u ?? '').trim();
  if (!s) return '';
  // 零反斜杠字符串前缀校验（不用正则，杜绝任何模板/转义类坑）
  const lower = s.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) return s;
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  return '';
}

export function renderBoardHtml({ basePath = '/plugins/dsh-mini-board', dshHomeUrl = '/' } = {}) {
  const safeBase = basePath.replace(/\/+$/, '');
  // 安全守卫：dshHomeUrl 不安全或为空时安全落回 '/'（防 file:/// 等进入模板）。
  const safeHome = safeUrl(dshHomeUrl) || '/';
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
    .toolbar { display: flex; gap: 8px; align-items: center; }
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
      grid-template-columns: repeat(3, 1fr);
      gap: 16px;
      padding: 16px 20px;
      align-items: start;
    }
    @media (max-width: 900px) {
      .board { grid-template-columns: 1fr; }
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
  </style>
</head>
<body>
  <header>
    <div class="header-left">
      <a class="back-link" id="backLink" href="${safeHome}">← 返回 DSH</a>
      <h1>DSH Mini Board</h1>
    </div>
    <div class="toolbar">
      <select id="filterBot"><option value="">全部 Bot</option></select>
      <button id="refreshBtn">刷新</button>
    </div>
  </header>

  <form class="create-bar" id="createForm">
    <input id="titleInput" placeholder="任务 / Bug 标题（必填）" required />
    <input id="descInput" placeholder="描述 / 复现步骤（选填）" />
    <select id="botSelect"></select>
    <button class="primary" type="submit">新增任务</button>
  </form>

  <main class="board">
    <section class="col">
      <div class="col-head"><span>TODO</span><span class="badge" id="count-todo">0</span></div>
      <div id="col-todo"></div>
    </section>
    <section class="col">
      <div class="col-head"><span>DOING</span><span class="badge" id="count-doing">0</span></div>
      <div id="col-doing"></div>
    </section>
    <section class="col">
      <div class="col-head"><span>DONE</span><span class="badge" id="count-done">0</span></div>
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
          <option value="doing">DOING</option>
          <option value="done">DONE</option>
        </select>
      </div>

      <div class="roles-grid">
        <div class="field">
          <label>Owner 负责人（可多选）</label>
          <details class="multi-select" id="role-owner" open>
            <summary><span id="summary-owner">未选择</span><span>▾</span></summary>
            <div class="multi-select-menu" id="menu-owner"></div>
          </details>
        </div>
        <div class="field">
          <label>RD 开发负责人（可多选）</label>
          <details class="multi-select" id="role-rd" open>
            <summary><span id="summary-rd">未选择</span><span>▾</span></summary>
            <div class="multi-select-menu" id="menu-rd"></div>
          </details>
        </div>
        <div class="field">
          <label>QA 测试负责人（可多选）</label>
          <details class="multi-select" id="role-qa" open>
            <summary><span id="summary-qa">未选择</span><span>▾</span></summary>
            <div class="multi-select-menu" id="menu-qa"></div>
          </details>
        </div>
      </div>

      <div class="field">
        <label>执行回执 / 备注</label>
        <textarea id="detailResult" rows="2"></textarea>
      </div>

      <div class="group-box" id="detailGroupBox"></div>

      <div class="modal-footer">
        <button type="button" class="danger" onclick="deleteFromDetail()">删除任务</button>
        <div class="modal-footer-right">
          <button type="button" onclick="saveDetail()">保存配置</button>
          <button type="button" class="ok" onclick="createGroupFromDetail()">一键创建群并设为群目标</button>
        </div>
      </div>
    </div>
  </div>

  <script>
    const BASE = ${JSON.stringify(safeBase)};
    const state = { bots: [], tasks: [], activeTaskId: null };

    // 如果被嵌入在 DSH iframe 内部，隐藏多余的返回按钮
    if (window.self !== window.top) {
      const backEl = document.getElementById('backLink');
      if (backEl) backEl.style.display = 'none';
    }

    async function api(subPath, options) {
      const res = await fetch(BASE + subPath, Object.assign({
        headers: { 'Content-Type': 'application/json' },
      }, options || {}));
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Request failed');
      return data;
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
      if (!s) return '';
      const lower = s.toLowerCase();
      if (lower.startsWith('http://') || lower.startsWith('https://')) return s;
      if (s.startsWith('/') && !s.startsWith('//')) return s;
      return '';
    }

    async function loadMeta() {
      const meta = await api('/api/meta');
      state.bots = meta.bots || [];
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

    function formatRoleTags(task) {
      const r = task.roles || {};
      const parts = [];
      if (r.owner && r.owner.length) parts.push('<span class="tag">Owner: ' + escapeHtml(r.owner.join(', ')) + '</span>');
      if (r.rd && r.rd.length) parts.push('<span class="tag">RD: ' + escapeHtml(r.rd.join(', ')) + '</span>');
      if (r.qa && r.qa.length) parts.push('<span class="tag">QA: ' + escapeHtml(r.qa.join(', ')) + '</span>');
      if (task.group) {
        // 文案区分（方案 A）：仅 created 显示绿色「群」标签，其余状态显示「群规格」，防假绿。
        const isCreated = task.group.status === 'created';
        parts.push('<span class="tag' + (isCreated ? ' ok' : '') + '">' + (isCreated ? '群' : '群规格') + ': ' + escapeHtml(task.group.name || task.group.id) + '</span>');
      }
      return parts.join('');
    }

    function render() {
      ['todo', 'doing', 'done'].forEach(function(status) {
        const list = state.tasks.filter(function(t) { return t.status === status; });
        document.getElementById('count-' + status).textContent = String(list.length);
        const container = document.getElementById('col-' + status);
        container.innerHTML = list.map(function(task) {
          const statusOptions = ['todo', 'doing', 'done'].map(function(s) {
            return '<option value="' + s + '"' + (task.status === s ? ' selected' : '') + '>' + s.toUpperCase() + '</option>';
          }).join('');
          return '<div class="card" data-id="' + escapeHtml(task.id) + '">' +
            '<div class="card-title" onclick="openDetail(\\\'' + escapeHtml(task.id) + '\\\')">' + escapeHtml(task.title) + '</div>' +
            (task.description ? '<div class="card-desc">' + escapeHtml(task.description) + '</div>' : '') +
            '<div class="card-meta">' +
              '<span class="tag">' + escapeHtml(task.id) + '</span>' +
              '<span class="tag">来源: ' + escapeHtml(task.source) + '</span>' +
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
    }

    function renderRoleSelector(roleKey, selectedList) {
      const selectedSet = new Set(selectedList || []);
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
        box.innerHTML = '<strong>关联群状态：</strong>尚未创建群。配置好 Owner / RD / QA 后点击右下角「一键创建群并设为群目标」。';
        return;
      }
      const g = task.group;
      // 安全守卫（2026-12-13）：仅协议白名单通过的 URL 才渲染链接，file:/// 等危险值不渲染 <a>。
      const safeGroupUrl = safeUrl(g.url);
      const linkHtml = safeGroupUrl
        ? ' · <a href="' + escapeHtml(safeGroupUrl) + '" target="_blank">打开群聊</a>'
        : (g.url ? ' · <span style="color:var(--muted);">（群链接不在协议白名单内，未渲染为链接）</span>' : '');
      // 文案区分（方案 A）：明确区分「已建群」与「仅生成建群规格」，杜绝假绿。
      const statusLabel = g.status === 'created' ? '已创建群'
        : g.status === 'ready_spec' ? '仅生成建群规格（宿主未暴露建群 API）'
        : g.status === 'dispatched_cli' ? '已派发建群 CLI（实际结果以命令为准）'
        : '群状态';
      box.innerHTML =
        '<div><strong>' + statusLabel + '：</strong>' + escapeHtml(g.name) + '（状态：' + escapeHtml(g.status) + '）' + linkHtml + '</div>' +
        '<div style="margin-top:4px;color:var(--muted);">群成员：' + escapeHtml((g.members || []).join(', ')) + '</div>' +
        '<div class="group-goal">' + escapeHtml(g.goal || '') + '</div>';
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
      const roles = task.roles || {};
      renderRoleSelector('owner', roles.owner || (task.assignee ? [task.assignee] : []));
      renderRoleSelector('rd', roles.rd || []);
      renderRoleSelector('qa', roles.qa || []);
      renderGroupBox(task);
      document.getElementById('detailModal').classList.add('open');
    };

    window.closeDetail = function() {
      state.activeTaskId = null;
      document.getElementById('detailModal').classList.remove('open');
    };

    function collectDetailPayload() {
      return {
        title: document.getElementById('detailTitle').value.trim(),
        description: document.getElementById('detailDesc').value.trim(),
        status: document.getElementById('detailStatus').value,
        result: document.getElementById('detailResult').value.trim(),
        roles: {
          owner: getSelectedRoles('owner'),
          rd: getSelectedRoles('rd'),
          qa: getSelectedRoles('qa'),
        },
      };
    }

    window.saveDetail = async function() {
      if (!state.activeTaskId) return;
      const payload = collectDetailPayload();
      await api('/api/tasks/' + encodeURIComponent(state.activeTaskId), {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      await loadTasks();
    };

    window.createGroupFromDetail = async function() {
      if (!state.activeTaskId) return;
      const payload = collectDetailPayload();
      await api('/api/tasks/' + encodeURIComponent(state.activeTaskId), {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      try {
        const res = await api('/api/tasks/' + encodeURIComponent(state.activeTaskId) + '/create-group', {
          method: 'POST',
          body: JSON.stringify({ roles: payload.roles }),
        });
        await loadTasks();
        if (res.task) renderGroupBox(res.task);
      } catch (err) {
        alert('创建群失败: ' + err.message);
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
      await api('/api/tasks/' + encodeURIComponent(id), {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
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
      if (!title) return;
      await api('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          title,
          description,
          assignee: owner,
          roles: { owner: owner ? [owner] : [], rd: [], qa: [] },
          source: 'ui',
        }),
      });
      document.getElementById('titleInput').value = '';
      document.getElementById('descInput').value = '';
      await loadTasks();
    });

    document.getElementById('refreshBtn').addEventListener('click', loadTasks);
    document.getElementById('filterBot').addEventListener('change', loadTasks);
    document.getElementById('detailModal').addEventListener('click', function(e) {
      if (e.target.id === 'detailModal') closeDetail();
    });

    (async function() {
      await loadMeta();
      await loadTasks();
      setInterval(loadTasks, 5000);
    })();
  </script>
</body>
</html>`;
}
