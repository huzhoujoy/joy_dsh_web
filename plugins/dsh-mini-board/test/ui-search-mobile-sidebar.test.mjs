/**
 * 看板关键词搜索 + 移动端侧边栏单测（2026-12-16，任务 t_9a56abbf）。
 * 只新增本文件，不改任何既有黄金测试。
 *
 * 覆盖：
 *  1. 纯函数三件套 parseSearchKeywords / taskSearchHaystack / taskMatchesKeywords
 *     （任意空白切分、大小写折叠、多词 AND、全字段含 roles/group、缺失字段不伪造）；
 *  2. renderBoardHtml 结构锁：搜索框 / 清空按钮 / 移动端入口 / 抽屉 / data-col /
 *     默认聚焦类与全部响应式断点；
 *  3. 内联 <script> 语法锁：全部 script 块过 new vm.Script() 零抛错；
 *  4. VM 实跑行为：mock document/window 从头到尾跑页面脚本，触发真实监听器验证
 *     搜索过滤、计数联动（命中/总数）、空态、Esc/清空按钮、抽屉开合、栏目切换、
 *     回顶、激活高亮，以及刷新后搜索词与视图保持。
 *
 * 数据隔离：全程纯内存，不写任何磁盘文件。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const {
  renderBoardHtml,
  parseSearchKeywords,
  taskSearchHaystack,
  taskMatchesKeywords,
} = await import(pathToFileURL(path.join(ROOT, 'src', 'ui.mjs')).href);

// ---- 1. 纯函数 ----

test('parseSearchKeywords：trim / 大小写折叠 / 任意空白切分 / 丢空词', () => {
  assert.deepEqual(parseSearchKeywords('  DSH   Mini  board '), ['dsh', 'mini', 'board']);
  assert.deepEqual(parseSearchKeywords(''), []);
  assert.deepEqual(parseSearchKeywords('   '), []);
  assert.deepEqual(parseSearchKeywords(null), []);
  assert.deepEqual(parseSearchKeywords(undefined), []);
  assert.deepEqual(parseSearchKeywords('Tab\tsep\nand\rcr'), ['tab', 'sep', 'and', 'cr']);
});

test('taskSearchHaystack：覆盖 id/标题/描述/回执/assignee/来源/roles/group', () => {
  const hay = taskSearchHaystack({
    id: 't_abc',
    title: '看板优化',
    description: '加搜索框',
    result: '已交付',
    assignee: 'minimax',
    source: 'ui',
    roles: { owner: ['antigravity'], rd: ['minimax'], qa: ['chief'] },
    group: { id: 'g_1', name: '任务群' },
  });
  for (const word of ['t_abc', '看板', '搜索框', '已交付', 'minimax', 'ui', 'antigravity', 'chief', 'g_1', '任务群']) {
    assert.ok(hay.includes(word), '可搜索文本必须含 ' + word);
  }
  assert.equal(hay, hay.toLowerCase(), '必须统一小写');
});

test("taskSearchHaystack：缺失字段不抛错、不伪造 undefined/null", () => {
  const hay = taskSearchHaystack({ id: 't1', title: '裸任务' });
  assert.ok(hay.includes('t1'));
  assert.ok(!hay.includes('undefined'));
  assert.ok(!hay.includes('null'));
  assert.equal(taskSearchHaystack(null), '');
  assert.equal(taskSearchHaystack(undefined), '');
});

test('taskMatchesKeywords：多词 AND、大小写不敏感、空词恒命中、原始搜索词自动解析', () => {
  const task = {
    id: 't1',
    title: 'DSH Mini Board 优化',
    description: '加搜索框',
    roles: { owner: ['antigravity'] },
    group: { name: '看板群' },
  };
  assert.equal(taskMatchesKeywords(task, []), true, '空关键词 = 不过滤');
  assert.equal(taskMatchesKeywords(task, parseSearchKeywords('')), true);
  assert.equal(taskMatchesKeywords(task, ['board', '优化']), true, 'AND 全命中');
  assert.equal(taskMatchesKeywords(task, ['BOARD', 'mini']), true, '大小写不敏感');
  assert.equal(taskMatchesKeywords(task, ['board', '不存在']), false, 'AND 必须每词都命中');
  assert.equal(taskMatchesKeywords(task, ['antigravity']), true, '角色成员名可搜');
  assert.equal(taskMatchesKeywords(task, ['看板群']), true, '群名可搜');
  assert.equal(taskMatchesKeywords(task, 'Mini board'), true, '原始搜索词字符串自动解析');
});

// ---- 2. 结构锁 ----

test('renderBoardHtml：搜索框、清空按钮、移动端入口与抽屉结构齐全', () => {
  const html = renderBoardHtml({});
  // 搜索框（位于工具栏，紧邻 Bot 筛选与刷新）
  assert.ok(html.includes('id="searchInput"'), '必须含搜索输入框');
  assert.ok(html.includes('placeholder="搜索标题 / 描述 / ID / 负责人..."'), 'placeholder 必须明确');
  assert.ok(html.includes('id="searchClearBtn"'), '必须含清空按钮');
  const toolbarAt = html.indexOf('<div class="toolbar">');
  const searchAt = html.indexOf('id="searchInput"');
  const filterAt = html.indexOf('id="filterBot"');
  assert.ok(toolbarAt >= 0 && toolbarAt < searchAt && searchAt < filterAt, '搜索框必须位于工具栏内、Bot 筛选之前');
  // 移动端入口 + 抽屉
  assert.ok(html.includes('id="mobileMenuBtn"'), '必须含移动端栏目入口按钮');
  assert.ok(html.includes('id="drawerSidebar"'), '必须含侧边栏');
  assert.ok(html.includes('id="drawerBackdrop"'), '必须含遮罩层');
  assert.ok(html.includes('id="drawerCloseBtn"'), '必须含侧边栏关闭按钮');
  for (const view of ['todo', 'plan', 'doing', 'done', 'all']) {
    assert.ok(html.includes('data-view="' + view + '"'), '侧边栏必须含栏目项 ' + view);
    assert.ok(html.includes('id="drawer-count-' + view + '"'), '侧边栏计数 badge ' + view + ' 必须存在');
  }
  // 看板容器与三列
  assert.ok(html.includes('id="boardMain"'), '看板容器必须有 id');
  assert.ok(html.includes('class="board view-todo"'), '移动端默认聚焦 todo 列');
  for (const status of ['todo', 'plan', 'doing', 'done']) {
    assert.ok(html.includes('data-col="' + status + '"'), '列必须带 data-col=' + status);
  }
  // plan 缓存区列必须位于 todo 列左侧
  const planAt = html.indexOf('<section class="col" data-col="plan"');
  const todoAt = html.indexOf('<section class="col" data-col="todo"');
  assert.ok(planAt >= 0 && todoAt >= 0 && planAt < todoAt, 'plan 列必须排在 todo 列左边');
  // 空态隐藏样式规则
  assert.ok(html.includes('.board.no-plan'), 'plan 空时看板必须退化为三列规则');
  assert.ok(html.includes('.col.col-hidden'), '空列隐藏规则必须存在');
  assert.ok(html.includes('.drawer-item.drawer-item-hidden'), '空 plan 移动端入口隐藏规则必须存在');
  // 响应式与抽屉 CSS
  assert.ok(html.includes('@media (max-width: 900px)'), '必须含移动端断点');
  assert.ok(html.includes('position: sticky'), '移动端 header 必须吸顶');
  assert.ok(html.includes('.board.view-doing > .col[data-col="doing"]'), '单列聚焦规则必须存在');
  assert.ok(html.includes('.board.view-plan > .col[data-col="plan"]'), 'plan 列单列聚焦规则必须存在');
  assert.ok(html.includes('.board.view-all > .col { display: block; }'), '「全部」视图规则必须存在');
  assert.ok(html.includes('@media (min-width: 901px)'), '桌面端必须强制隐藏抽屉');
  assert.ok(html.includes('translateX(-100%)'), '抽屉必须有滑出初始位移');
  assert.ok(html.includes('.drawer-item.active'), '激活项必须有高亮样式');
  assert.ok(html.includes('.col-empty'), '必须含空态样式');
});

test('内联 <script> 语法锁：vm.Script 零抛错', () => {
  const html = renderBoardHtml({});
  const blocks = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]);
  assert.ok(blocks.length >= 1, '至少存在 1 个内联 <script> 块');
  blocks.forEach((code, i) => {
    assert.doesNotThrow(() => new vm.Script(code), 'script 块 #' + i + ' 必须是合法 JS');
  });
});

// ---- 3. VM 实跑行为 ----

const FIXTURE = [
  {
    id: 't_board', title: 'DSH Mini Board 优化', description: '加搜索框和移动端侧边栏',
    status: 'todo', source: 'ui', roles: { owner: ['antigravity'], rd: ['minimax'], qa: [] },
  },
  {
    id: 't_other', title: '无关任务', description: '', status: 'doing', source: 'ui',
    roles: { owner: [], rd: [], qa: [] },
  },
  {
    id: 't_done', title: '已完成事项', status: 'done', source: 'group', result: '已交付',
    roles: {}, group: { id: 'g_9', name: '交付群' },
  },
];

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

function makeMockEnv(tasks) {
  const elements = new Map();
  function makeElement(id) {
    const classSet = new Set();
    return {
      id,
      value: '',
      textContent: '',
      innerHTML: '',
      hidden: false,
      _listeners: {},
      _attrs: {},
      _classes: classSet,
      classList: {
        add: (...names) => names.forEach((n) => classSet.add(n)),
        remove: (...names) => names.forEach((n) => classSet.delete(n)),
        contains: (name) => classSet.has(name),
      },
      addEventListener(type, listener) { this._listeners[type] = listener; },
      setAttribute(name, value) { this._attrs[name] = String(value); },
      getAttribute(name) { return Object.hasOwn(this._attrs, name) ? this._attrs[name] : null; },
    };
  }
  const drawerItems = ['todo', 'doing', 'done', 'all'].map((view) => {
    const el = makeElement('drawer-item-' + view);
    el.setAttribute('data-view', view);
    return el;
  });
  const document = {
    _listeners: {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    querySelectorAll(selector) {
      return selector === '.drawer-item' ? drawerItems : [];
    },
    addEventListener(type, listener) { this._listeners[type] = listener; },
  };
  const scrolls = [];
  const window = {
    document,
    localStorage: memoryStorage(),
    sessionStorage: memoryStorage(),
    location: { href: '/plugins/dsh-mini-board' },
    alert: () => {},
    confirm: () => true,
    setInterval: () => 0,
    scrollTo: (opts) => scrolls.push(opts),
  };
  window.window = window.self = window.top = window;
  window.fetch = async (url) => {
    if (String(url).endsWith('/api/meta')) {
      return { ok: true, status: 200, json: async () => ({ bots: ['antigravity', 'minimax', 'chief'] }) };
    }
    return { ok: true, status: 200, json: async () => ({ tasks }) };
  };
  return { window, document, drawerItems, scrolls };
}

async function runPage(tasks) {
  const env = makeMockEnv(tasks);
  const html = renderBoardHtml({});
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script).runInNewContext(env.window);
  // 等页面 async IIFE（loadMeta → loadTasks → applyDefaultAssignee）全部跑完。
  await new Promise((resolve) => setTimeout(resolve, 0));
  return env;
}

test('VM 实跑：初始计数与移动端入口标签', async () => {
  const env = await runPage(FIXTURE);
  assert.equal(env.document.getElementById('count-todo').textContent, '1');
  assert.equal(env.document.getElementById('count-doing').textContent, '1');
  assert.equal(env.document.getElementById('count-done').textContent, '1');
  assert.equal(env.document.getElementById('drawer-count-todo').textContent, '1');
  assert.equal(env.document.getElementById('drawer-count-all').textContent, '3');
  assert.match(env.document.getElementById('mobileMenuBtn').textContent, /Todo \(1\)/);
});

test('VM 实跑：关键词过滤、命中/总数计数联动与空态', async () => {
  const env = await runPage(FIXTURE);
  const input = env.document.getElementById('searchInput');
  const clearBtn = env.document.getElementById('searchClearBtn');
  const fire = (value) => { input.value = value; input._listeners.input.call(input, {}); };

  fire('board 优化');
  assert.equal(env.document.getElementById('count-todo').textContent, '1/1');
  assert.ok(env.document.getElementById('col-todo').innerHTML.includes('t_board'), '命中卡片必须保留');
  assert.equal(env.document.getElementById('count-doing').textContent, '0/1');
  assert.ok(env.document.getElementById('col-doing').innerHTML.includes('无匹配任务'), '无匹配列必须显示空态');
  assert.equal(env.document.getElementById('count-done').textContent, '0/1');
  assert.equal(env.document.getElementById('drawer-count-todo').textContent, '1/1');
  assert.equal(env.document.getElementById('drawer-count-doing').textContent, '0/1');
  assert.equal(env.document.getElementById('drawer-count-all').textContent, '1/3');
  assert.match(env.document.getElementById('mobileMenuBtn').textContent, /Todo \(1\)/, '入口标签必须反映命中数');
  assert.equal(clearBtn.hidden, false, '有输入时清空按钮必须显示');

  fire('board 优化 不存在');
  assert.equal(env.document.getElementById('count-todo').textContent, '0/1', 'AND 语义：加入不命中词即全不命中');
  assert.ok(env.document.getElementById('col-todo').innerHTML.includes('无匹配任务'));

  fire('BOARD');
  assert.equal(env.document.getElementById('count-todo').textContent, '1/1', '大小写不敏感');

  fire('antigravity');
  assert.equal(env.document.getElementById('count-todo').textContent, '1/1', '角色成员名可搜');
  fire('交付群');
  assert.equal(env.document.getElementById('count-done').textContent, '1/1', '群名可搜');
  fire('');
  assert.equal(env.document.getElementById('count-todo').textContent, '1', '清空后恢复总数口径');
  assert.equal(clearBtn.hidden, true, '无输入时清空按钮必须隐藏');
});

test('VM 实跑：Esc 与清空按钮都恢复全部任务', async () => {
  const env = await runPage(FIXTURE);
  const input = env.document.getElementById('searchInput');
  const keydown = env.document._listeners.keydown;
  assert.equal(typeof keydown, 'function', 'Esc 监听必须已注册');

  input.value = '不存在';
  input._listeners.input.call(input, {});
  assert.equal(env.document.getElementById('count-todo').textContent, '0/1');
  keydown({ key: 'Escape' });
  assert.equal(input.value, '', 'Esc 必须清空输入框');
  assert.equal(env.document.getElementById('count-todo').textContent, '1', 'Esc 后恢复全量计数');
  assert.ok(!env.document.getElementById('col-doing').innerHTML.includes('无匹配任务'), '空态必须消失');

  input.value = '不存在';
  input._listeners.input.call(input, {});
  const clearBtn = env.document.getElementById('searchClearBtn');
  clearBtn._listeners.click.call(clearBtn, {});
  assert.equal(input.value, '');
  assert.equal(env.document.getElementById('count-todo').textContent, '1');
});

test('VM 实跑：抽屉开合、栏目切换、回顶与激活高亮', async () => {
  const env = await runPage(FIXTURE);
  const drawer = env.document.getElementById('drawerSidebar');
  const backdrop = env.document.getElementById('drawerBackdrop');
  const menuBtn = env.document.getElementById('mobileMenuBtn');
  const board = env.document.getElementById('boardMain');

  menuBtn._listeners.click.call(menuBtn, {});
  assert.ok(drawer._classes.has('open'), '抽屉必须打开');
  assert.ok(backdrop._classes.has('open'), '遮罩必须显示');
  assert.equal(menuBtn.getAttribute('aria-expanded'), 'true');

  const doingItem = env.drawerItems.find((el) => el.getAttribute('data-view') === 'doing');
  const todoItem = env.drawerItems.find((el) => el.getAttribute('data-view') === 'todo');
  doingItem._listeners.click.call(doingItem, {});
  assert.ok(board._classes.has('view-doing'), '看板必须切到 doing 视图');
  assert.ok(!board._classes.has('view-todo'), '原视图类必须移除');
  assert.ok(!drawer._classes.has('open'), '切换后侧边栏必须自动关闭');
  assert.ok(!backdrop._classes.has('open'));
  assert.ok(env.scrolls.length >= 1, '切换后必须回顶');
  assert.ok(doingItem._classes.has('active'), '激活项必须高亮');
  assert.equal(doingItem.getAttribute('aria-current'), 'true');
  assert.ok(!todoItem._classes.has('active'));
  assert.equal(todoItem.getAttribute('aria-current'), 'false');
  assert.match(menuBtn.textContent, /Doing \(1\)/, '入口标签必须跟随当前栏目');

  // 遮罩点击关闭
  menuBtn._listeners.click.call(menuBtn, {});
  backdrop._listeners.click.call(backdrop, {});
  assert.ok(!drawer._classes.has('open'), '点击遮罩必须关闭侧边栏');
  // 关闭按钮
  menuBtn._listeners.click.call(menuBtn, {});
  env.document.getElementById('drawerCloseBtn')._listeners.click.call(env.document.getElementById('drawerCloseBtn'), {});
  assert.ok(!drawer._classes.has('open'), '点击关闭按钮必须收起侧边栏');

  // Esc 优先关抽屉、不动搜索词
  const input = env.document.getElementById('searchInput');
  input.value = 'x';
  menuBtn._listeners.click.call(menuBtn, {});
  env.document._listeners.keydown({ key: 'Escape' });
  assert.ok(!drawer._classes.has('open'), 'Esc 必须关闭侧边栏');
  assert.equal(input.value, 'x', '侧边栏打开时 Esc 只关抽屉、不清搜索词');
});

test('VM 实跑：刷新后搜索词与移动端视图保持不重置', async () => {
  const env = await runPage(FIXTURE);
  const input = env.document.getElementById('searchInput');
  input.value = 'board';
  input._listeners.input.call(input, {});
  const doingItem = env.drawerItems.find((el) => el.getAttribute('data-view') === 'doing');
  doingItem._listeners.click.call(doingItem, {});

  const refreshBtn = env.document.getElementById('refreshBtn');
  await refreshBtn._listeners.click.call(refreshBtn);

  assert.equal(input.value, 'board', '刷新不得清空搜索词');
  assert.equal(env.document.getElementById('count-todo').textContent, '1/1', '刷新后必须自动重应用过滤');
  assert.ok(env.document.getElementById('boardMain')._classes.has('view-doing'), '刷新后必须保持选中栏目');
});

test('VM 实跑：plan 为空时默认隐藏 plan 列并退化为三列', async () => {
  const env = await runPage(FIXTURE); // FIXTURE 不含 plan 任务
  const board = env.document.getElementById('boardMain');
  const planSection = env.document.getElementById('col-plan-section');
  assert.equal(env.document.getElementById('count-plan').textContent, '0');
  assert.ok(board._classes.has('no-plan'), 'plan 空时看板必须带 no-plan 类');
  assert.ok(planSection._classes.has('col-hidden'), 'plan 空时 plan 列必须隐藏');
});

test('VM 实跑：存在 plan 任务时 plan 列恢复显示', async () => {
  const withPlan = FIXTURE.concat([{
    id: 't_plan', title: '待推进的缓存需求', description: '', status: 'plan', source: 'ui', roles: {},
  }]);
  const env = await runPage(withPlan);
  const board = env.document.getElementById('boardMain');
  const planSection = env.document.getElementById('col-plan-section');
  assert.equal(env.document.getElementById('count-plan').textContent, '1');
  assert.ok(!board._classes.has('no-plan'), '有 plan 任务时不得带 no-plan 类');
  assert.ok(!planSection._classes.has('col-hidden'), '有 plan 任务时 plan 列必须显示');
});
