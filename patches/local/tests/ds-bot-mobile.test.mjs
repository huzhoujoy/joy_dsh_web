/**
 * ds-bot@0.4.15 宿主补丁 —— U2 移动端完整布局回归测试。
 *
 * 直接对入库的补丁产物（ds-bot@0.4.15.patch）断言，不再解包 6.8MB 的宿主
 * 构建产物进 Git：解析 client.js 段，取上下文行与新增行合成待测源码。
 *
 * 覆盖（第七轮验收要求）：
 *  1. 模型层：rail 宽度按视口感知收窄（≤767px → 56px，桌面保留 88px）；
 *  2. 全宽底部导航：窄视口 rail 态次级入口栏提升为 fixed 全宽横栏，覆盖 core 原生底栏；
 *  3. 会话列表占满剩余高度并独立滚动（padding-bottom 留出底栏高度）；
 *  4. 桌面布局回归：桌面常量 88px 保留，窄视口规则选择器限定 .bt-rail，open 态容器不被覆盖；
 *  5. 中心列和新会话面板分别避让底栏，滚动区不重复留白；
 *  6. 不运行时搬移 React 管理的原生 DOM 节点（无 removeChild / 节点迁移）。
 *
 * 纪律：纯静态源码断言 + 轻量 vm 求值模型层纯函数；不读真实 ~/.dsh，不触发重启，不打生产节点。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const PATCH = path.resolve(import.meta.dirname, '..', 'ds-bot@0.4.15.patch');

/** 从补丁里解出 client.js 段：上下文行 + 新增行，剔除删除行与 diff 元信息。 */
function extractClientJs(patchText) {
  const lines = patchText.split('\n');
  const out = [];
  let inClient = false;
  let seenClient = false;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (seenClient) break; // 进入下一个文件段即结束
      inClient = line.includes('a/client.js') && line.includes('b/client.js');
      if (inClient) seenClient = true;
      continue;
    }
    if (!inClient) continue;
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('@@')) continue;
    if (line.startsWith('-')) continue; // 删除行不属于新源码
    out.push(line.startsWith('+') ? line.slice(1) : line.slice(1));
  }
  return out.join('\n');
}

const SRC = extractClientJs(fs.readFileSync(PATCH, 'utf8'));
assert.ok(SRC.includes('railWidthFor'), '补丁 client.js 段必须包含模型层改动');

/** 抽 767px media 块：从 media 行到其闭合的顶层 '}' 行。 */
function narrowMediaBlock(src) {
  const lines = src.split('\n');
  const mi = lines.findIndex((l) => l.includes('@media (max-width:767px)'));
  if (mi < 0) return '';
  const out = [];
  for (let i = mi; i < lines.length; i++) {
    out.push(lines[i]);
    if (i > mi && /^\s*}\s*$/.test(lines[i])) break;
  }
  return out.join('\n');
}

function constVal(name) {
  const m = SRC.match(new RegExp(`var ${name}\\s*=\\s*(\\d+)`));
  assert.ok(m, `模型层常量 ${name} 必须存在`);
  return Number(m[1]);
}

/** 取桌面基础段：剔除 767px 媒体块，用于核对桌面几何未被收缩规则改动。 */
function baseOutsideMedia(src) {
  const media = narrowMediaBlock(src);
  if (!media) return src;
  return src.replace(media, "");
}

test('模型层：桌面 rail 88px 保留，移动端 56px，断点 767px', () => {
  assert.equal(constVal('RAIL_WIDTH'), 88, '桌面 rail 宽度必须保留 88px');
  assert.equal(constVal('RAIL_WIDTH_MOBILE'), 56, '移动端 rail 必须收窄到 56px');
  assert.equal(constVal('MOBILE_MAX'), 767, '移动端断点应为 767px');
});

test('模型层：railWidthFor 按视口返回正确宽度', () => {
  const RAIL_WIDTH = constVal('RAIL_WIDTH');
  const RAIL_WIDTH_MOBILE = constVal('RAIL_WIDTH_MOBILE');
  const MOBILE_MAX = constVal('MOBILE_MAX');
  const fnMatch = SRC.match(/var railWidthFor\s*=\s*\(viewport\)\s*=>\s*([^;]+);/);
  assert.ok(fnMatch, 'railWidthFor 函数必须存在');
  const railWidthFor = vm.runInNewContext(`(viewport) => ${fnMatch[1]}`, {
    RAIL_WIDTH, RAIL_WIDTH_MOBILE, MOBILE_MAX,
  });
  assert.equal(railWidthFor(390), 56, '390px 视口应为移动端 56px');
  assert.equal(railWidthFor(767), 56, '767px 视口仍属移动端');
  assert.equal(railWidthFor(768), 88, '768px 及以上回到桌面 88px');
  assert.equal(railWidthFor(967), 88, '桌面 967px 应为 88px');
});

test('模型层：frameLayout / dragColumn 的 occupied 派生自视口感知 rail', () => {
  assert.match(SRC, /const rail = railWidthFor\(viewport\)/, 'frameLayout 必须按视口派生 rail');
  assert.match(SRC, /const rail = railWidthFor\(viewport\)/, 'dragColumn 必须按视口派生 rail');
  // occupied 不再写死 RAIL_WIDTH，窄屏/宽屏都走 rail 变量。
  assert.match(SRC, /left === "hidden" \? 0 : rail/, 'occupied 必须使用派生 rail 变量');
  assert.doesNotMatch(SRC, /RAIL_SNAP/, '旧的写死 RAIL_SNAP 常量应已移除');
});

test('全宽底部导航：rail 态次级入口栏提升为 fixed 全宽横栏', () => {
  const block = narrowMediaBlock(SRC);
  assert.match(block, /\.bt-rail \.bt-leftcol-foot-rail\{[^}]*position:fixed/, '底栏必须脱离轨列 fixed 定位');
  assert.match(block, /\.bt-rail \.bt-leftcol-foot-rail\{[^}]*width:100%/, '底栏必须全宽');
  assert.match(block, /\.bt-rail \.bt-leftcol-foot-rail\{[^}]*flex-direction:row/, '底栏必须横向排列');
  assert.match(block, /\.bt-rail \.bt-leftcol-foot-rail\{[^}]*justify-content:space-around/, '底栏入口均匀分布');
});

test('会话列表：占满剩余高度并独立滚动，留出底栏高度', () => {
  const block = narrowMediaBlock(SRC);
  assert.match(block, /\.bt-rail \.bt-list\{[^}]*flex:1 1 auto/, '列表必须占满剩余高度');
  assert.match(block, /\.bt-rail \.bt-list\{[^}]*min-height:0/, '列表必须可收缩参与滚动');
  assert.match(block, /\.bt-rail \.bt-list\{[^}]*overflow-y:auto/, '列表必须纵向独立滚动');
  assert.match(block, /\.bt-rail \.bt-list\{[^}]*padding-bottom:calc\(72px \+ env\(safe-area-inset-bottom,0px\)\)/, '列表底部须留出底栏高度并计入 iPhone 安全区');
});

test('覆盖 core 原生移动底栏，避免双底栏重叠', () => {
  const block = narrowMediaBlock(SRC);
  // 用宿主稳定语义属性而非随打包漂移的 class 哈希；仅在 ds-bot 横栏存在的
  // rail/drawer 态隐藏，hidden 态横栏卸载须保留原生导航兜底。
  assert.match(block, /:root\[data-bt-sidebar=(rail|drawer)\][^{]*\[data-shell-nav\]\{display:none\}/, 'core 原生底部导航须在 rail/drawer 几何隐藏');
  assert.doesNotMatch(block, /data-bt-sidebar=hidden\][^{]*\[data-shell-nav\]/, 'hidden 态不得隐藏原生导航兜底');
});

test('桌面回归：窄视口规则限定 rail/drawer 态作用域，open/hidden 容器不被覆盖', () => {
  const block = narrowMediaBlock(SRC);
  const rules = block.split('}').map((r) => r.split('{')[0]).filter((s) => /\./.test(s) || /data-bt-sidebar/.test(s));
  // rail 作用域内允许出现的 rail 态类名（顶条 / 底栏 / 列表 / 行 / 头像 / 内层账户）。
  const railScoped = ['.bt-rail', '.bt-rail-top', '.bt-leftcol-foot-rail', '.bt-row', '.bt-list', '.bt-agent', '.bt-agent-ava', '.bt-you'];
  // 态属性选择器同样把规则锁死在 rail/drawer：open/hidden 不命中。
  const stateScoped = (group) => /data-bt-sidebar=(rail|drawer)/.test(group);
  for (const group of rules) {
    if (group.includes('[data-shell-nav]')) continue; // core 原生底栏隐藏，rail/drawer 特例
    const clean = group.replace(/:(?:is|where|not)\([^)]*\)/g, '');
    const scoped = railScoped.some((cls) => clean.includes(cls)) || stateScoped(clean);
    assert.ok(scoped, `选择器组 ${group.trim()} 必须限定 rail/drawer 态作用域`);
  }
  // 避让规则不得落到 hidden 态：hidden 卸载侧栏、没有固定底栏。
  assert.doesNotMatch(block, /data-bt-sidebar=hidden/, 'hidden 态不得追加底栏避让间距');
  assert.doesNotMatch(block, /\.bt-side-top/, '不得覆盖桌面 open 态顶条 .bt-side-top');
  assert.doesNotMatch(block, /\.bt-leftcol-foot(?![-\w])/, '不得覆盖桌面 open 态底栏 .bt-leftcol-foot');
});

test('模型层：侧栏解析态同步到根节点 dataset，供兄弟表面避让底栏', () => {
  assert.match(SRC, /root2\.dataset\.btSidebar\s*=\s*mode/, 'TeamSidebar 必须把解析态写到 documentElement');
  assert.match(SRC, /delete root2\.dataset\.btSidebar/, '卸载清理必须移除该 dataset 属性');
});

test('底栏避让：中心列只预留一次底栏高度，输入框保持正常间距', () => {
  const block = narrowMediaBlock(SRC);
  assert.match(block, /:root\[data-bt-sidebar=rail\] \[data-bt-center\]\{padding-bottom:var\(--bt-mb-bar\)\}/, '主区中心列须留出底栏高度');
  assert.doesNotMatch(block, /\[data-bt-scroll\][^{]*\{[^}]*padding-bottom/, '中心列已收缩，内部滚动区不得再次预留底栏高度');
  assert.doesNotMatch(block, /data-bt-sidebar=(drawer|hidden)\][^{]*\[data-bt-center\]/, '无固定底栏的状态不得追加中心列间距');
  assert.match(block, /:root\{--bt-mb-bar:calc\(61px \+ env\(safe-area-inset-bottom,0px\)\)\}/, '底栏高度变量须计入 iPhone 安全区');
});

test('加号打开的新会话面板在底栏上方结束', () => {
  const block = narrowMediaBlock(SRC);
  assert.match(block, /:root\[data-bt-sidebar=rail\] \.bt-pane\{bottom:var\(--bt-mb-bar\)\}/, '独立 fixed 面板须预留底栏高度');
  assert.doesNotMatch(block, /data-bt-sidebar=(drawer|hidden)\][^{]*\.bt-pane/, '无固定底栏的状态不得缩短面板');
  assert.match(SRC, /ref: inputRef,\s*autoFocus: !window\.matchMedia\?\.\("\(max-width: 767px\) and \(pointer: coarse\)"\)\.matches,\s*value: query,\s*"aria-label": t\("Recipient"\)/, '手机点击加号不应自动唤起软键盘');
});

test('底栏仅做几何提升，不运行时搬移 React 管理的原生节点', () => {
  // 本轮新增的底栏规则是纯 CSS 几何定位，不携带 DOM 节点迁移语义。
  const block = narrowMediaBlock(SRC);
  const footRule = block.match(/\.bt-rail \.bt-leftcol-foot-rail\{[^}]*\}/)?.[0] ?? '';
  assert.ok(footRule, '底栏规则必须存在');
  assert.ok(!/appendChild|removeChild|insertBefore/.test(footRule), '底栏规则不得包含节点迁移操作');
});

test('桌面回归：基础规则不引入收缩/裁剪，桌面列表几何保持 pristine', () => {
  const base = baseOutsideMedia(SRC);
  assert.ok(!/\.bt-side\{[^}]*min-width:0/.test(base), '桌面侧栏容器不得参与收缩');
  assert.ok(!/\.bt-list\{[^}]*min-width:0/.test(base), '桌面列表容器不得参与收缩');
  assert.ok(!/\.bt-row\{[^}]*min-width:0/.test(base), '桌面会话行不得参与收缩');
  assert.ok(!/\.bt-list\{[^}]*overflow-x:clip/.test(base), '桌面列表不得裁剪横向溢出');
});

test('横向锁定：收缩/裁剪限定在窄视口媒体块', () => {
  const media = narrowMediaBlock(SRC);
  assert.ok(media, '必须存在 767px 移动端媒体块');
  assert.match(media, /\.bt-side,\.bt-list,\.bt-row\{min-width:0\}/, '移动端侧栏/列表/行可参与收缩');
  assert.match(media, /\.bt-list\{overflow-x:clip\}/, '移动端列表裁剪横向溢出、不产生横向滚动');
  assert.match(media, /\.bt-rail \.bt-mark\{min-width:0\}/, 'rail 头像标记层必须可收缩');
});

test('播报历史：提供全选 / 取消全选按钮，作用于当前历史列表', () => {
  assert.match(SRC, /function selectAllBroadcasts\(\)/, '必须定义全选切换函数');
  assert.ok(SRC.includes('"全选"'), '工具条必须有全选文案');
  assert.ok(SRC.includes('"取消全选"'), '全选后必须能取消全选');
  // 全选应基于当前已加载的历史行，而不是写死固定 id。
  assert.match(SRC, /const selectableRows = page\?\.rows \?\? \[\]/, '全选候选必须来自当前历史行');
});

test('播报全选：取消全选直接清空，不残留上一页/不可见 ID', () => {
  // 取消分支直接清空整组选择，而不是按当前行逐项 delete。
  assert.match(
    SRC,
    /if \(allSelected\) \{[\s\S]*?setSelected\(\/\* @__PURE__ \*\/ new Set\(\)\)/,
    '取消全选必须清空全部选择'
  );
  // 历史重新拉取替换整页后，选择集合只保留当前可见行内的 id。
  assert.match(SRC, /const visibleIds = new Set\(value\.rows\.map\(\(row\) => row\.id\)\)/, '刷新后须按可见行重建 id 集合');
  assert.match(SRC, /if \(visibleIds\.has\(id\)\) next\.add\(id\)/, '刷新后须丢弃不可见的残留选择');
});

test('播报全选：分页加载进行中全选按钮禁用，避免半成品选择', () => {
  assert.match(
    SRC,
    /disabled: selectableRows\.length === 0 \|\| archiving \|\| busy/,
    '全选按钮须在归档中或分页加载进行中禁用'
  );
});
