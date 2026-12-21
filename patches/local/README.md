# patches/local — 本地补丁参考副本（已提交 cnb testing-main，仅作参考；活补丁以 `~/.dsh/profiles/web` 安装树为准）

## @goodandready/dsh-smart-restart@0.1.20.patch — 共享重启状态机 + 服务端原子互斥 + 模式严格校验 + 异常释放/归属复核 + 取消入口 opId 归属（2026-12-21 第八轮，7 文件，补丁 sha256 `862a049c…`）

上游 `@goodandready/dsh-smart-restart@0.1.20` 三条重启入口（Web HTTP `routes.js`、
Agent 工具 `tools.js`、聊天命令 `pipeline.js`）各自维护排期记录，preflight / drain 是
async 期间无在途占位，两个请求可交错并排期；取消不带操作标识，任一入口取消都会清掉
当前 `activeRestart`；旧 timer 回调不校验归属就 `setActiveRestart(null)` 后执行重启；
`restartMode` 未知 / 空 / 非法被静默归为 `kill` 落 SIGTERM；聊天命令无条件
`cancelPendingRestart('superseded…')` 覆盖旧排期。

本补丁在隔离目录对全新 0.1.20 包副本改造，**未改运行时**（`~/.dsh/profiles/web`
安装树、活补丁、profile 绑定均未动，未 `pnpm install`，未重启 web），本目录仅作参考副本。

### 架构：单一在途操作记录（替代上一版独立布尔标志）
- 新增 `lib/restart-state.js`（`createRestartState` 工厂）：持有唯一在途操作记录
  `{ opId, stage('preflight'|'scheduled'), cancelled, mode, unit, reason, delayMs, at, sessionId, source, timeoutId }`。
  - `claimRestartOp(meta)`：同步段原子占位（Node 单线程），已有在途 → `409` 冲突，不覆盖；
  - `releaseRestartOp(opId)`：仅 opId 匹配才释放；旧 opId 调用失败，不能删除新操作；
  - `cancelPendingRestart(source, opId)`：fail-closed——必须携带服务端下发的 opId，
    缺 opId / 空串 / 不匹配一律拒绝并返回 `conflictOpId`，旧请求不得取消新操作；
    preflight 阶段取消置 `cancelled=true` 保留记录供异步回调释放；
  - `finalizeRestartOp(opId, record)`：异步 preflight / drain 返回后二次核对——opId 仍是当前
    操作、未取消、`enabled` 未关、模式合法、`loopGuard` 未超限，才挂 timer；任一不满足释放并返回原因；
  - timer 回调先核对当前 opId 与未取消，旧操作回调不得触发新操作的重启。
- 三条入口在**所有 await 之前** claim，preflight 失败 / dryRun 释放，drain / 排期期间保持占位；
  聊天命令不再无条件覆盖旧排期，冲突返回 `already pending`。preflight / drain 抛异常同样
  释放自身操作（不把锁永久钉在 preflight，后续请求不再被 409 卡死）；插件卸载 `cleanup`
  释放在途操作。`finalizeRestartOp` 复核到的 `restartMode` 必须与预检快照一致；等待期改了
  模式 → 新模式未经本次预检，fail-closed 拒绝本次安排并释放（返回 `mode-changed`），调用方
  需以最新配置重新发起，届时重新预检。
- 模式严格校验 `resolveRestartMode()`：合法仅 `kill` / `systemctl`（trim 小写）；
  未知 / 非法 / 空串拒绝；仅 `undefined` 回落配置；配置非法同样拒绝。`systemctl` 缺单元名拒绝。
  `performRestart` 兜底拒绝非法模式，不再落 SIGTERM。

### 落地形态
- patch-package 参考副本：`@goodandready+dsh-smart-restart@0.1.20.patch`（diff 路径 `a/lib/*.js`，
  含 new file `lib/restart-state.js`）；
- 改造后源码参考副本：`@goodandready/dsh-smart-restart@0.1.20/reference/`（`index.js` /
  `routes.js` / `tools.js` / `pipeline.js` / `restart-state.js` / `chat-command.js` /
  `client.js`，避开全局 `lib/` 忽略规则）；
- 隔离单测：`tests/`（`state.test.mjs` / `routes.test.mjs` / `pipeline.test.mjs` /
  `tools.test.mjs` / `chat-command.test.mjs`），mock webServer / 名册 / 守卫 / 执行器与 `@deepseek-ai/dsh-tools` stub
  （`tests/fixtures/stubs/`，经 `registerHooks` 解析重定向，不提交 Git 跟踪的 `node_modules`），
  不读真实 `~/.dsh`，不发真实重启。
  - 状态机 12：模式合法 / 非法 / 配置非法；首次 claim 成功、二次冲突不覆盖；release 按 opId
    归属；cancel 无在途 / 错误 opId / 缺 opId 拒绝 / preflight 取消置 cancelled；finalize
    superseded / cancelled / disabled / 非法模式 / loop-guard 拒绝释放；成功挂 timer；旧回调
    不误触发新操作；合法 timer 到期执行；等待期改模式拒绝本次安排并释放，不排未经预检的新模式；
  - Web 路由 8：缺 confirm 400、disabled 403、非法模式 400、窗口超限 429、preflight 失败释放、
    慢 preflight 并发第二请求 409、成功 200 返回 opId、preflight 抛异常释放、cancel 按 opId
    取消 / 错误 opId / 缺 opId 不删当前、status 轮询暴露在途 opId 供前端取消按钮归属；
    前端取消按钮只取当前显示排期的 `scheduled.opId`（不另存一份残留旧 opId），旧排期被
    其他入口取消又产生新排期后，不会携带过期 opId 导致取消失败；
  - 聊天命令：disabled / 非法模式拒绝、confirm 未通过不占锁、已有在途不覆盖、成功写 intent、
    drain 抛异常释放；`/restart cancel` 取当前在途 opId 透传给状态机，无在途时 opId 为
    undefined 交由状态机 fail-closed；
  - 工具 5：confirm 缺失 / 非法模式拒绝、已有在途冲突、preflight 失败释放 / 成功排期返回 opId、
    preflight 抛异常释放、drain 抛异常释放。

### 隔离 profile 安装验证（临时目录，未触碰生产 profile）
- `/tmp/sr7/profile` 解包全新 0.1.20 原始包，`pnpm-workspace.yaml` `patchedDependencies` 绑本补丁；
  `git apply --check` 通过，应用后与隔离工作树 `diff -rq` 零差异；5 个触及 `*.js` 过 `node --check`；
  证据：`lib/index.js` 引入 `createRestartState`，三入口均接 `claimRestartOp` / `finalizeRestartOp`。
- 未在隔离目录跑真实 registry `pnpm install`（缺完整平台 peer 依赖）；补丁对原始包的可应用性已由
  `git apply --check` + 打完比对零差异证明。

### 上线前置（未执行，需明确同意）
补丁要真正生效需在生产 profile `pnpm-workspace.yaml` `patchedDependencies` 绑定本补丁、
`pnpm install`、重启 web 并核对安装态；本轮纪律下未执行。

## ds-bot@0.4.15.patch — 0.4.15 隔离重基（2026-12-21 U2 移动端布局 + 第七轮底栏避让 + 播报全选/列表横向锁定 + 移动端选择器对齐稳定语义属性 + 避让收窄 rail/安全区计入，移动端输入框与新会话底栏修复，60 hunk / 12 文件，sha256 `c1b406ca…`）

> 2026-12-20 重基基线为 48 hunk / 12 文件，sha256 `817fb58b…`；2026-12-21 叠加 U2 移动端布局（rail 视口感知收窄 56px + 窄轨 CSS 协同 + 全宽底部横栏收纳次级入口 + 列表独立滚动）至 57 hunk；第七轮补底栏遮挡修复；播报全选 + 横向锁定增 2 hunk 至 60 hunk；复核返工收口：全选取消残留/加载中禁用/桌面几何收口，回退 1 hunk 至 59 hunk。2026-12-21 晚移动端实测返工：隐藏原生导航/中心列/消息体的选择器从随打包漂移的 class 哈希改为宿主语义属性（`data-shell-nav` / `data-bt-center` / `data-bt-scroll`），原生导航隐藏限定 rail/drawer，hidden 态横栏卸载时保留原生导航兜底。二次复核返工：中心列/消息体避让收窄到 rail（drawer 是遮罩抽屉盖住中心列、无 fixed 横栏，无需避让）；`--bt-mb-bar` 与窄轨列表 `padding-bottom` 计入 `env(safe-area-inset-bottom,0px)`，避免带 Home Bar 的 iPhone 上固定横栏压住输入框与末条消息。

### 本轮新增（播报全选 + 移动端列表横向锁定）
- **播报历史全选**：BroadcastPane 工具条在「归档所选」前新增「全选 / 取消全选」按钮，候选集合为当前已加载历史行（`page.rows`），全选态再次点击清空；加载中/分页加载/空列表禁用。
- **会话列表横向锁定**：`.bt-side` / `.bt-list` / `.bt-row` 参与收缩、`.bt-list` 裁剪横向溢出、`.bt-rail .bt-mark` 收缩；相关 `min-width:0` / `overflow-x:clip` **限定在 767px 移动端媒体块**，桌面基础规则保持 pristine 几何（复核 P2-2：桌面列表宽度不被压窄）。已在 390px 移动视口实测：列表横向滚动被锁、头像与角标无裁切。

### 复核返工（2026-12-21 复核结论 b0d2643eda）
- **P1 取消全选残留不可见播报**：取消全选分支直接清空整组选择（不再按当前行逐项 delete）；历史重新拉取替换整页后，按当前可见行重建 id 集合，丢弃已不可见的残留选择，避免把上一页条目提交归档。
- **P2-1 加载中全选可点**：全选按钮禁用条件补入 `busy`，分页加载请求进行中不可操作。
- **P2-2 桌面列表被全局收缩规则压窄**：上一轮误加在桌面基础规则的 `min-width:0` / `overflow-x:clip` 撤回，收口到窄视口媒体块；桌面 300px 列宽下列表可用宽度与长标题可用宽度恢复 pristine。
- **P1 会话详情设置点不开 + 底部双栏重叠**：上一轮隐藏原生移动导航行、中心列避让用的是旧宿主打包 class 哈希（`.lmLv0q_navRow` / `.lmLv0q_centerCol`），运行时实际哈希已漂移（`.wmhmqG_*`），选择器打空——原生导航行未被隐藏，与 ds-bot 固定横栏在底部 787–844 区间叠加压住账户/设置按钮，点击落到原生行上。本轮改用跨打包稳定的宿主语义属性：原生导航行 `[data-shell-nav]`、中心列 `[data-bt-center]`、消息滚动体 `[data-bt-scroll]`；隐藏原生行与避让间距均限定 rail/drawer 态，hidden 态横栏卸载、保留原生导航兜底。废弃的 `.bt-exchange .bt-dialog-foot/.bt-dialog-log`（当前会话布局已无此结构）规则一并移除。390px 移动视口三态实测：rail 横栏独占底部、账户菜单完整弹出、输入卡避让上移；hidden 原生导航兜底回归。
- **二次复核：drawer 冗余避让 + 安全区留白**：(1) 中心列/消息体避让原按 rail/drawer 同时生效，但 fixed 全宽横栏只在 rail 存在；drawer 是遮罩抽屉盖住中心列，中心列本就不可见，给 drawer 追加 60/176px 留白属多余。避让规则收窄到 rail，隐藏原生行仍保留 rail/drawer（防双导航闪现）。(2) 固定横栏高度含 `env(safe-area-inset-bottom)`，但 `--bt-mb-bar:60px` 与窄轨列表 `padding-bottom:72px` 未计入安全区；带 Home Bar 的 iPhone（安全区 34px）上避让少算约 34px，输入框/末条消息仍可能被横栏压住。改为 `--bt-mb-bar:calc(61px + env(safe-area-inset-bottom,0px))`、列表 `padding-bottom:calc(72px + env(safe-area-inset-bottom,0px))`，避让随安全区伸缩。静态断言锁定：避让规则不得落到 drawer/hidden，安全区变量与列表留白必须含 `env(safe-area-inset-bottom)`。真机 Home Bar 命中需真实 iPhone 走查确认。

- **三次修复：输入框位置和加号打开后底栏消失**：宿主消息滚动体（`[data-bt-scroll]`）内部已包含 sticky 输入卡（`[data-composer-seat]`），中心列预留 `--bt-mb-bar` 后再给滚动体叠加 `116px + --bt-mb-bar` 的 padding-bottom，会把 sticky 输入卡一并抬离滚动视口底部（实测被抬高约 177px，悬浮在会话中部）。本轮移除滚动体的额外留白，横栏高度只由中心列 `[data-bt-center]` 预留一次，输入卡回到滚动视口底部；输入卡与底部的 13px 间距来自宿主原生 root padding，补丁不再重复设定（早期草稿用 `:has(> [data-composer-card])` 选择器，但输入卡与中心列间隔十余层、该选择器打不中，已废弃）。独立的 fixed `.bt-pane`（新会话、收件箱等）层级高于侧栏，rail 态令其 `bottom` 使用同一横栏高度，避免整屏盖住底部导航。窄屏粗指针触摸设备打开新会话时不自动聚焦收件人输入框，防止软键盘直接弹起。桌面、drawer 和 hidden 态沿用原布局。

从 0.4.14 活补丁（`7cf814c4…`，48 hunk / 12 文件）在隔离目录对全新 npm `ds-bot@0.4.15`
tarball 逐 hunk 重基；重基时 profile 仍绑定 0.4.14，本目录仅作参考副本。

### 上游 0.4.15 带入（未改本地契约）
changelog：飞书发文件附件、移动端新建 Bot 对话 / 安卓局域网配对、长文大图滚动跳动与空白间距
修复、图片上传卡住 / 冷启动超时 / 会话空白修复、侧栏错位、内置浏览器代理稳定性、记忆去重整理、
预编译桌面端 Python 运行环境、Bot 详情开始页入口。新增源码
`src/host/agents-context.js`、`src/host/mcp-calls.js`、`src/shared/new-part-syntax.js`，
补丁**未触及**这三个文件（diff 可证）。

### 锚点漂移（两处手动落位，其余 10 文件干净 `git apply`）
1. `index.js` MODULES 数组：0.4.15 在 `appearance` 与 `secrets` 之间新增 `mcpCalls` 模块，
   补丁 MODULES 插入 hunk 的整行上下文失配；`broadcastInbox` import 与 MODULES 项仍落在
   `inbox` 之后，目标位置不变。
2. `src/host/roster.js` 导出别名表：0.4.15 在 `deleteSection,` 后新增
   `deleteEmptySection, sectionEntryCounts,`；桥接六别名（`deleteRoomIfIdle`、`getRoomState`、
   `moveRoomToSection`、`ensureMiniBoardRoom`、`withMiniBoardFirstMessage`、`miniBoardError`）
   仍并入上游 `deletingBots` 别名表。

### 保留的本地定制（与 0.4.14 段一致，未被上游内置）
双锁白名单自动续批（`consent.js` + `plugins/index.js`）；自动化三方法 + 宿主桥接三方法
（`store.js` / `roster.js`）；播报批量归档 UI（`client.js` / `broadcast-inbox.js` 新建 /
`inbox.js` / `rt-types.d.ts` / `channel.js`）；播报归档保留期物理删除整条（`broadcast-inbox.js`，
`DSH_BROADCAST_ARCHIVE_DAYS` 默认 7 天上限 3650，清理仅 `DSH_BROADCAST_CLEANUP=1` 每小时执行）；
`groups.js` relay 流内报错提示；`client.js` CopyButton 兜底 + React 别名重映射；`room-message.js`
legacy `inspect(await tools.group_relay(...))` 包装识别正则 `RELAY_RUN_CODE_INSPECT`。
明细口径见 0.4.14 段「保留的本地定制」与「已知边界」。

### 校验（隔离环境，临时目录可清理）
- 干净 0.4.15 包 `git apply --check --whitespace=error` 通过；正向打完与隔离合并树
  `diff -rq` 零差异；11 个触及 `*.js` 过 `node --check`；补丁 0 尾随空格；12 个 `index` 行
  old blob 对 0.4.15 基线、new blob 对隔离工作树逐一对上（新建文件 `0000000..eecf7a4`）。
- 隔离桥接回归 `DSBOT_PKG=<隔离打完补丁树> node --test
  plugins/dsh-mini-board/test/host-bridge-crazy.test.mjs`：**16 pass / 0 fail**。
- 归档保留期回归 `broadcast-retention.test.mjs`：**3 pass / 0 fail**（解析回退、默认 7 天
  边界物理删除、自定义 14 天内外）。

- 三次修复在全新 0.4.15 包上通过 `git apply --check --whitespace=error`、`node --check client.js`，本地补丁静态回归 `node --test` **16 pass / 0 fail**。390×844 移动视口实测：主会话输入卡底部 770px、输入卡座底部 783px（贴横栏顶部），滚动体不再重复预留留白；加号打开的新会话面板 `.bt-pane` 底部 783px、面板内输入卡贴横栏顶部，底部导航仍露出可点，关闭面板后恢复原布局。iPhone 真机安全区尚未走查。

### 上线切换
2026-12-21 18:48 已安装 0.4.15（活补丁 SHA-256 `48af9f19…`）。本次输入框和新会话底栏修复在仓库参考补丁，生效需同步 profile 活补丁、`pnpm install`、重启 web 并核对安装态与线上页面。旧 0.4.14 补丁保留不动。

## ds-bot@0.4.14.patch — 0.4.14 隔离重基（2026-12-19 重基，2026-12-20 加固归档解析；48 hunk / 12 文件，sha256 `7cf814c4…`）

从 0.4.13 活补丁（`e4b68702…`，51 hunk / 12 文件）在隔离目录对全新 npm `ds-bot@0.4.14`
tarball 逐 hunk 重基；**未改运行时**（`~/.dsh/profiles/web` 安装树、活补丁、profile 绑定均未动，
未 `pnpm install`，未重启 web），本目录仅作参考副本。

### 丢弃的 hunk（上游 0.4.14 已内置生成侧，不重复实现）
1. `src/host/groups.js`（inspect code 构造 hunk）：上游 `room-message.js:171`
   `buildRelayRunCode` 已内置 dual contract——`await tools.group_relay(...)` 后按 `inspect`
   是否为函数决定 `inspect(r)` 或 `return r`，本地旧的 inspect/return 选择构造不再需要。
   注意：生成侧虽丢弃，**历史 `inspect(...)` 包装调用的识别规则仍补回**（见下「P1 修复」）。
2. `src/host/plugins/index.js`（content-hash 函数体改动）：上游 `content-hash.js` 已内置
   `hashPluginTreeWithRetry` / `isAsarPath` / `isTransientHashReadError`；合并只保留上游导入，
   consent 侧并入本地 `loadTrustedLocalPlugins` / `trustedLocalPluginBypass`，返回对象写
   `localDir: dir` 供下游 autoRefresh 读 `inputs.localDir`。

### P1 修复：历史 `inspect(await group_relay(...))` 调用兼容判定（复核回补）
0.4.14 `mobile.js` 已不再保留独立 vouch 正则，统一 `import { isRelayToolCall }` 自
`room-message.js`。上游 `isRelayRunCode()` 只识别 legacy `await/return await`、dual contract
body 与 IIFE 三种形态，**遗漏了**旧补丁曾生成的历史包装格式
`inspect(await tools.group_relay({ roundId: "..." }))`（旧 groups.js 在 run_code description
含 `inspect(...values)` 时产出）。旧会话遗留该 code 会被误判非 relay，群聊图片访问凭证被拒
（`bot/forbidden`）。

补丁在 `src/host/room-message.js` 补一条 legacy 包装正则 `RELAY_RUN_CODE_INSPECT` 并入
`isRelayRunCode()`：严格匹配 `inspect(await tools.group_relay({ roundId: "..." }))`，
伪造附加代码 / 其它工具调用仍拒绝；legacy 与 dual contract 既有判定不变。
旧 `mobile.js` 正则放宽 hunk 因此上移并入此处，不再单独改 mobile.js。

### 保留的本地定制（上游未内置，全包 grep 计数为 0）
- 双锁白名单自动续批：`consent.js` + `plugins/index.js`（`autoRefreshTrustedLocalConsent`
  定义与两处调用保留）。
- 自动化三方法 + 宿主桥接三方法：`store.js` / `roster.js`（`deleteRoomIfIdle`、
  `getRoomState`、`moveRoomToSection`、`ensureMiniBoardRoom`、`withMiniBoardFirstMessage`、
  `miniBoardError` 导出别名并入上游 `deletingBots` 别名表）。
- 播报批量归档 UI：`client.js`（`BroadcastBody` / `formatBroadcastTime` /
  `BroadcastHistory` / 多选 `runBatch` / 失败明细与重试）、`broadcast-inbox.js`（本地新建，
  唯一 `new file mode`）、`inbox.js` / `rt-types.d.ts` / `channel.js`（`miniBoardLedgerProof`
  + `sendMiniBoardFirstMessage`，内部裸调局部原 `sendUser`；保留上游 `sendUserSerialized`
  入站去重串行化）。
- 播报归档保留期：`broadcast-inbox.js` 归档满保留期后**直接物理删除整条**（不留空壳），
  保留天数由 env `DSH_BROADCAST_ARCHIVE_DAYS` 控制。解析仅接受十进制正整数（整数字符串或安全
  整数 number），布尔/数组/对象/小数/负数/零/科学计数法/超大数一律回退默认 **7 天**，上限 3650 天；
  未归档条目不参与清理。原两阶段（90 天 purge 脱敏 + 90 天 forget 物理删）已退役。
  - 清理仅在 `DSH_BROADCAST_CLEANUP=1` 时每小时执行，启动时不立即跑，只读上下文跳过，异常只告警。
  - **已知边界**：去重记录与正文同行存储；整行删除后，同一 `source + event_id` 再次投递会被当作
    新播报（未读数 +1），不再判重。过期归档删除后无法从收件箱恢复，清理不保留逐条删除审计。
- `groups.js` hunk1：`latest.role === 'tool' && latest.isError === true` 时在流内给出 relay
  报错提示（14 未内置）。
- `client.js`：CopyButton 改走 `writeClipboard` + `actions?.reportError` 兜底；`.bt-side-top`
  对齐 `flex-end`；`[data-composer-card] button[class*=_primary]:disabled` opacity `.4`。
- React 别名在 14 重新映射：CopyButton `react62→react64`、TeamSidebar `react67→react69`、
  InboxPane `react127→react130`（均为同一 React 实例重复绑定，功能等价）；本地 `refs` Map
  声明保留，`broadcastId` / `broadcastVersion` state 并入。

### 校验（隔离环境，临时目录可清理）
- 干净 0.4.14 包 `git apply --check --whitespace=error` 通过；正向打完与隔离合并树
  `diff -rq` 零差异（仅 `.git` 无关）；11 个触及 `*.js` 过 `node --check`；补丁文件 0 尾随空格。
- relay 判定矩阵探针：legacy `return/await`、dual contract、历史 inspect 包装均命中；
  伪造附加代码 / 其它工具 / 空串均拒绝。
- 隔离桥接回归 `DSBOT_PKG=<隔离打完补丁树> node --test
  plugins/dsh-mini-board/test/host-bridge-crazy.test.mjs`：**16 pass / 0 fail**，与 0.4.13
  运行时 baseline（16 pass）一致。
- `dsh-mini-board` 全套 `node --test`：**290 pass / 1 fail / 0 skip**；唯一 fail 为
  `six-role-pipeline` T5 历史兼容——缺 `plugins/dsh-mini-board/data/tasks.json`（gitignore
  生产数据文件，环境性 ENOENT，非代码缺陷，断言未放宽）。

### 上线切换（2026-12-20 已完成）
profile `pnpm-workspace.yaml` `patchedDependencies` 已绑定 `ds-bot@0.4.14:
patches/ds-bot@0.4.14.patch`，运行时安装树版本 0.4.14，`pnpm install` 重打补丁并
重启 web 后核对安装态与线上页面通过；旧 `ds-bot@0.4.13.patch` 保留不动。

## ds-bot@0.4.13.patch — 0.4.13 重基（2026-12-19 同步活补丁，51 hunk / 12 文件）

从线上 `~/.dsh/profiles/web/patches/ds-bot@0.4.12.patch`（含 t_ecebf9be 双锁续批、
t_50332908 宿主桥接、t_7885130c 发送按钮 CSS 三条线成果）对 npm 原包 0.4.13 做
`git apply` 重基：**47 个 hunk 全部干净落地，仅 1 处 offset 2 行，零冲突、零 fuzz 丢弃**。
上游 0.4.13 只动了 `client.js` 与 `src/host/broadcast-inbox.js`，且未触及补丁锚点区域，
说明双锁续批/宿主桥接/发送按钮修复均未被官方内置，补丁仍然必要。

已落盘：profile `package.json` ds-bot → 0.4.13，`pnpm-workspace.yaml`
`patchedDependencies` 键改为 `ds-bot@0.4.13: patches/ds-bot@0.4.13.patch`，
`pnpm install` exit 0，安装树 `ds-bot@0.4.13_patch_hash=1bc3705f…`。
校验：安装态与重基产物 `diff -rq` 零差异；`opacity:.4;cursor:default` 11 处、
旧 `display:none!important` 0 处；host 5 文件齐全。

### 2026-12-19 同步活补丁（47→51 hunk / 10→12 文件，sha256 `e4b68702…`）

参考副本此前停留在 47 hunk，已按 12-19 02:30 活补丁 cp 回写并校验逐字节一致。
相对旧副本新增三类成果（均已在运行安装树生效）：

- `client.js`（播报收件箱批量归档 UI）：多选 checkbox、`runBatch` 顺序批量归档、
  失败明细 Map（标题 + 错误信息）与「重试失败项」、`formatBroadcastTime` 时间格式化
  （非法/空值回退「时间未知」），配套 CSS `.bt-ib-bcast-*`；单条归档路径行为不变。
- `src/host/groups.js`：tool 错误（`isError === true`）时在流内给出 relay 报错提示；
  run_code 兼容 DSH TypeScript PTC 的 `inspect(...values)` 显示形式——按 run_code
  description 是否含 `inspect(...values)` 选择 `inspect(relayCall)` 或 `return relayCall`。
- `src/host/mobile.js`：结果核对正则放宽，除 `return await tools.group_relay(...)`
  外也接受 `inspect(await tools.group_relay(...))` 形式，与 groups.js 的 inspect 输出配套。

基线包未变（源 blob `37b8bec` / `3549ba3` 与旧副本一致）；未重新打补丁/重装，
副本仅作参考。隔离环境全新包 `git apply --check` 因大文件复制超时未跑，本次回写为
文件级 cp 同步；安装树已于 12-19 02:30 成功打该补丁并运行。


## ds-bot@0.4.12.patch — 双锁白名单自动续批（2026-12-14，joy 方案确认通过）

### 背景
ds-bot 的 consent 守卫在插件内容指纹漂移（`link:` 开发树被修改）时会禁用 bundle 并要求
桌面端重新批准（`enforceBundleGateAlignment` 摘除 bundles + `activationSecurityCheck`
拒绝激活）。2026-12-13 晚 `dsh-mini-board` / `dsh-homeworkv2web` 即因此被摘除。
本补丁为 **joy 白名单内的本地开发插件** 增加「双锁自动续批」：内容漂移时自动刷新
consent 指纹并保持启用，免去每次改代码都要桌面端点批准。

### 双锁判定（两把锁同时命中才放行，任一异常一律 fail-closed 回退原逻辑）
1. **名字锁**：插件名在 `~/.dsh/trusted-plugins.json`（纯 JSON 字符串数组）内。
   文件缺失 / JSON 损坏 / 结构非法（非数组、含非字符串或空串项、空数组）→ 整个机制关闭。
2. **路径锁**：插件真实解析目录与信任根 `/Users/mavis/MyProject` **两端都经
   `fs.realpathSync` 规范化**，且根强制带尾部 `path.sep` 再做 `startsWith`——
   同前缀目录（如 `/Users/mavis/MyProject-other`）无法绕过；symlink 逃逸
   （realpath 落到根外）同样拦截。

### 放行边界（与 joy 决策一一对应）
- ✅ 仅「**已有历史 consent 记录** + 本次为指纹漂移」→ 自动刷新 `store.consent[key]`：
  写 `{ fingerprint: 新值, grantedAt: 新时间戳, autoTrusted: true, previousFingerprint: 旧值 }`
  并打一行 `rt.warn` 日志，插件保持启用。
- ❌ kill list 命中 / unverifiable（symlink 逃逸、不可读树）/ oversized 未显式批准 /
  **从未人工授权过的全新插件**（无历史记录，如刚挂载的新插件）→ 维持原 fail-closed 拦截。
  这些分支在补丁中完全未触碰（diff 可证：只在漂移分支前插入续批尝试）。

### 诚实局限（joy 已知悉）
consent 记录只有 `{ fingerprint, grantedAt }` 两个字段，指纹把 capabilities + execution
tier + entry + 内容 + 槽位 **绑成一个 SHA-256**，state.json 无法细分「纯代码改动」与
「能力变更」。因此自动续批是对**整个输入集**的重新认可——白名单插件改代码时若同时
扩大了能力声明，也会一并被续批。白名单 + 路径双锁就是对此局限的管控边界。

### 补丁触及的文件（3 个）
- `src/host/plugins/consent.js`：新增 `loadTrustedLocalPlugins()` 与
  `trustedLocalPluginBypass()` 两个纯函数（白名单加载 fail-closed + 双锁判定）。
- `src/host/plugins/index.js`：
  - `contentHashForPackage` 增加返回 `dir`；`targetSecurityInputs` 的 dsh / provider
    两种 kind 透传 `localDir`（仅供路径锁核验，不参与指纹——`consentFingerprint`
    只读显式字段集，额外字段无影响）；
  - 新增闭包 helper `autoRefreshTrustedLocalConsent()`（镜像 `recordConsentBaseline`
    的写入与 `lastSyncSignature` 同步，避免触发 reconcile 循环）；
  - 钩子 A `activationSecurityCheck` 漂移分支（原 :1186）：先尝试续批，成功则按
    granted 放行，失败落回原 blocked 返回；
  - 钩子 B `enforceBundleGateAlignment`（原 :1945 `invalid` 判定前）：对纯指纹漂移
    （`state === 'required'` 且指纹可计算）逐 key 尝试续批，成功则置 granted、
    bundle 保持启用；oversized / unverifiable（指纹为 null）与 kill list 不经过此处。
  - 运行中挂载的字节漂移（`liveFingerprintOfMount`）本就 fall-through 到
    `activationSecurityCheck` 重评，故钩子 A 同时覆盖热漂移场景。
- `client.js`：**非本补丁意图**——保留 2026-12-12 已存在于安装树的手动热修
  （CopyButton 剪贴板改走 `writeClipboard` + 错误上报）。pnpm patch 以「tarball →
  编辑副本」生成 diff，若不把该热修纳入副本，`patch-commit` 重装会将其回退。

### 生效方式（profile 内，勿直接改 node_modules）
```bash
cd ~/.dsh/profiles/web
pnpm patch ds-bot@0.4.12          # 生成可编辑副本
# …应用本目录补丁的等价改动…
pnpm patch-commit <副本目录>       # 生成 patches/ds-bot@0.4.12.patch 并写
                                   # pnpm-workspace.yaml patchedDependencies
```
当前 profile 已生效：`pnpm-workspace.yaml` 含
`ds-bot@0.4.12: patches/ds-bot@0.4.12.patch`（先例：dsh-webui-auth@0.3.7）。
升级 ds-bot 版本后需重打：新版本若改动上述钩子区域，patch 会应用失败并报错，
届时按本 README 重新生成。

### 白名单配置
`~/.dsh/trusted-plugins.json`（2026-12-14 创建）：
`["dsh-mini-board", "dsh-homeworkv2web", "dsh-autonomous-btn", "dsh-human-status"]`

### 同批关联修复（schemastery 守卫式导入，另行落盘）
- `plugins/dsh-mini-board/src/index.mjs`（本仓库，未提交）：`@deepseek-ai/schemastery`
  静态 import → 守卫式动态 import，失败降级 `Config = undefined`（宿主全链可选，
  apply 层已有逐项默认值合并）。
- `/Users/mavis/MyProject/homeworkv2web/dsh-plugin/src/plugin.js`（独立仓库，未提交）：
  同款修复（createManager 的 DEFAULTS 合并兜底）。
- 参照实现：`plugins/dsh-human-status`（commit `a8d4dd1e41`）。
- 验收：宿主同款 internal loader（`ModuleLoader.fromInternal().import`，parent 指向
  `~/.dsh/profiles/web/cordis.yml`）实测两插件均 `PLUGIN_IMPORT_OK`。

---

## 追加段（2026-12-14 晚，t_ecebf9be 宿主补丁线 · Chief）

### 新增能力：dsBotRoster 群自动化三方法（供 dsh-mini-board 后台巡检免 cookie 调用）

**背景**：dsh-mini-board 需要在任务 done 后把关联群移入 `done` 分组、并对 done 超 5 天的关联群自动解散。
既有写通道 `/api/bot` 依赖入站请求的浏览器会话 cookie，后台 `setInterval` 巡检与 `mini_board_update`
工具调用均无凭据；外部 API `/v1` 的 updateGroup 不接受 section 字段且无解散群路由。故在宿主内扩服务。

**触及文件（新增 2 个，原 3 个文件的 hunks 逐字节未动）**：
- `src/host/store.js`：`dsBotRoster` provide 对象在保留 `botOf(id)` 的基础上新增三个**调用期委派**方法
  `getRoomState(id)` / `moveRoomToSection(id, sectionName)` / `deleteRoomIfIdle(id)`（委派到 `rt.*`，
  模块安装顺序 store → roster → groups 不影响可用性）。
- `src/host/roster.js`：
  - `getRoomState(groupId)` → `{status:'present', room:{id,name,sectionId,sectionName,active}}` |
    `{status:'missing'}` | `{status:'deleting'}`；无分组时 sectionId/sectionName 为 null；
    活跃态无法确认（groups 模块未装/无进度注册表）时 active 为 null，绝不猜 false。
  - `moveRoomToSection(groupId, sectionName)` → `{status:'moved'|'unchanged', room}` |
    `{status:'missing'}` | `{status:'deleting'}`；拒绝清空分组保留值（none/null/无/未分组/空串）；
    缺组自动创建（`resolveSectionInput` allowCreate）；写租约 + 事务式
    `rt.save({required, lease, stage, commit})` 一次提交建组+移群；commit 复现与 stage 快照
    完全一致的新建 section 对象（同一 id），写失败 revert 无内存残留、重试不会误返 unchanged。
  - `deleteRoomIfIdle(groupId)` → `{status:'deleted', id, name, deletedAt}` | `{status:'missing'}` |
    `{status:'deferred', reason:'active'|'activity_unknown'|'deleting'}`；综合 `roomProgress` 与
    `rt.isRoomMemberActive`（成员轮次/子任务/排队消息/协调工作，协调库不可用时 fail-closed 视为活跃）；
    最终活跃检查位于 `deleteRoom` 新增 `idleOnly` 自动化分支、与 `deletingRooms` 围栏同一同步段防竞态；
    手动解散入口（web UI / Bot 工具）不传 idleOnly，行为不变；复用 `deleteRoomInner`
    （写租约、Session 归档、串行提交），尾部错误不吞。
  - 三方法均 `await rt.load()` 先行、`Object.prototype.hasOwnProperty.call(state.rooms, id)` 精确查群
    （不走可解析 Session ID 的 `rt.roomOf`）；参数错/加载失败/只读/锁丢失/落盘失败一律 reject 保留原错。

**验证**（/tmp 隔离环境，已清理；测试副本存 `~/.dsh/bot/workspace/t-ecebf9be-hostpatch-evidence/`）：
- 干净 0.4.12 树 `git apply` 整份补丁通过；原 3 文件（client.js / consent.js / plugins/index.js）
  打完补丁后与生产现网文件 `cmp` 逐字节一致。
- 隔离单测 27/27 绿：覆盖 present/无分组 null/missing/deleting/Session-ID 拒绝、自动建组/幂等/
  保留值拒绝/写失败无残留重试仍 moved/live 与 disk sectionId 一致、idle 删除归档/active 顺延/
  activity_unknown 顺延/deleting 顺延/并发删除竞态/落盘失败保错、手动路径行为不变、服务委派。

**生效方式**：需 `pnpm install`（重打补丁）+ 重启 8328 宿主；上线前严禁手动改生产 node_modules。

### 定点修复（2026-12-15 凌晨，codex L3 复核 4 阻断 + 1 非阻断，Chief 修复）

1. **加载失败不再误报 `missing`**：新增两阶段可信门禁——`ensureStateFileParseable()` 在 `rt.load()`
   **之前**核查状态文件（缺失=全新团队可信；损坏 JSON → `state-corrupt` reject；版本≠1 →
   `state-version-unsupported` reject）。顺序关键：store.js 对损坏文件会先备份再**覆写**为全新
   空状态，load 后查文件为时已晚。`ensureStateTrusted()` 在 load 之后复查 store 内部 `stuck`
   信号（经 `readOnly()` 暴露）。三个入口方法均先过双门禁。
2. **解散围栏前置 + 尾部错误不吞**：`getRoomState` / `moveRoomToSection` / `deleteRoomIfIdle`
   均先查 `deletingRooms.has(groupId)`（落盘删除后尾部清理期间查询返回 `deleting` 而非 `missing`），
   再查 `state.rooms` 记录。`deleteRoomIfIdle` 仅当 deleteRoom 自身的 `Unknown group chat` 守卫错
   **且**记录确已消失才转 `missing`；其他失败（含提交后尾部清理 `archiveGroupMemory` EIO）保留
   原 code/reason reject，由巡检凭权威状态对账。
3. **移群事务在写队列头复核**：群对象与旧值改在 `stage`（写队列真正执行处）内重新查询并捕获；
   排队等待期间并发手动解散 → stage 抛 `automationStatus:'missing'/'deleting'` 中止事务
   （绝不复活已删群、误返 `moved` 或创建无用分组）；`commit` 前复核删除围栏与群身份一致性。
4. **分组解析统一 + 回滚不误删既有分组**：新增 `resolveExistingSection()`（先按 section id 精确
   匹配，再按 normalize+折叠内部空格的名称匹配，为 `resolveSectionInput` byName 的超集，
   "Done Group" 可解析 "  done    group  "）；仅当 id 与名称双双未命中才走创建分支，且以
   stage 前 id 集合判定 `createdSec`——命中既有分组（无论按 id 还是规范化名称）绝不会被
   revert 删除。

**验证**：干净 0.4.12 树整份补丁 `git apply` 通过；原 3 文件与生产现网 `cmp` 逐字节一致；
原 27 例隔离单测 + codex 9 例复现用例 **36/36 全绿**（`/tmp/codex-ecebf9be.22aQX9/review.test.mjs`，
DSBOT_PKG 指向打完补丁的树；断言零放宽）。补丁 sha256 `8808d7ed487573c9…`。

### 定点修复第 2 轮收口（2026-12-15 凌晨，codex 深水探针 3 阻断 + 1 非阻断，Chief 修复）

1. **信任台账（阻断）**：store.js 新增 `automationTrust` 台账与 `markAutomationTrust()`，在
   `readFileState`（load 同步路径）与 `readFileStateAsync`（adopt/refresh 异步路径）的每个判定
   分支内直接记录：正常解析 version-1 或文件缺失（全新团队）→ trusted；损坏 JSON（无论备份
   成败）→ `state-corrupt`；版本≠1 → `state-version-unsupported`；读取失败 → 原错误 code。
   经 `rt.automationStateTrust()` 暴露；roster 三入口新增 `ensureAutomationStateTrusted()` 门禁。
   根治场景：宿主先于自动化执行 `rt.load()`，损坏文件已被备份并覆写为全新 version-1 空状态，
   此后磁盘检查与 `stuck` 信号均无法分辨「真实团队」与「损坏恢复」——只有 load 路径内部的
   台账知道真相，空恢复状态绝不再被当作可信 `missing`。
2. **移群 `beforeCommit` 发布前拦截（阻断）**：`moveRoomToSection` 的 `rt.save` 新增
   `beforeCommit` 回调。store.js `queueWrite` 的 `ensureLock`（temp 写入后、原子 rename 前，
   以及 `replaceFile` 内 rename 前）会调用它：命中 `deletingRooms` 围栏 → `deleting` 哨兵；
   群记录消失或身份变化 → `missing` 哨兵。事务在**磁盘发布之前**中止：state.json 绝不受污染、
   绝不遗留孤立 `done` 分组、并发手动解散的租约与文件 stamp 完好（其后续写入正常 fulfilled，
   不再 ELOCKLOST）。
3. **专用错误标识取代文案匹配（阻断）**：`deleteRoom` 入口「查无此群」守卫改抛带
   `ROOM_GONE_MARKER` Symbol 的专用错误（仅入口设置）；`deleteRoomIfIdle` 仅当
   「命中专用标识 **且** 记录确已消失」才转 `missing`。提交后尾部清理（如
   `archiveGroupMemory`）抛出的任何错误——哪怕文案恰为 `Unknown group chat`——一律原样
   保留 code/reason reject，杜绝字符串匹配误吞。
4. **分组名归一化与宿主同款（非阻断）**：`resolveExistingSection` 的名称匹配改用与
   `cleanSectionName` 完全相同的管线（`unquote` → 折叠内部空白 → `SECTION_NAME_MAX` 截断 →
   `normalize`，即 `sectionMatchKey()`）；带引号名（"Done Group"）、多空格名、大小写差异均
   解析到同一既有分组，不再落入创建分支触发 `Another section is already called`。

**验证**：干净 0.4.12 树整份补丁 `git apply` 通过；原 3 文件与生产现网 `cmp` 逐字节一致
（补丁前 284 行与上一版逐字节 cmp 一致）；5 文件 `node --check` 全过。codex 41 例
（原 36 + 新 5 深水探针）+ Chief 原 27 例交叉 **全绿**（断言零放宽；唯一改动为 codex 用例
449 的注入门控适配——v2 时代以 `beforeCommit === undefined` 区分移群/解散 save，本轮移群
按指令新增 `beforeCommit` 后改按「首个 staged save」注入门控，注入点与全部断言不变，
原文件备份为 `review.test.mjs.pre-chief-r3`）。新补丁 sha256 `ecab3d00baca0be0…`。

### 最终收口（2026-12-15 凌晨，codex 终验 41/41+27/27 后仅剩 1 阻断，Chief 修复）

**阻断：重启丢失损坏恢复标记 + 异步信任结论发布时机**

1. **恢复标记随状态持久化（重启闭合）**：`store.js` 新增 `corruptRecoveryPending` 一次性标记。
   同步损坏分支（`readFileState`）置位；`adopt()` 在清空重建 state 后消费该标记（或源文档自带
   标记）→ 写入 `state.recoveredFromCorrupt = true`，随任何后续 `save()` 原样序列化保留。
   第二个宿主重启加载带标记的 version-1 文件时，`readFileState`/`readFileStateAsync` 识别标记 →
   `automationStateTrust()` 立即 `state-corrupt`，三条自动化入口继续 reject，绝不返回权威
   `missing`。全新首启（无文件）、正常 version-1（无标记）不受影响；adopt 的 wipe+重建保证
   加载无标记的可信快照（含人工修复替换文件）时标记自然清除、恢复可信。
   生命周期实测：损坏恢复 → 标记落盘 → 普通 save 保留 → 自动化持续 reject → 人工替换干净文件
   → 下次 save 检出 stamp 变化走 adoptAfterReclaim 采用 → trust 恢复 → 标记清出磁盘。
2. **异步信任结论随采用快照发布**：`readFileStateAsync` 不再在读文件时直接写全局
   `automationTrust`，改为把信任结论（`trust`）与恢复信号（`corruptRecovery`）随快照返回；
   `prepareReadStateAsync` 透传；仅在真正采用点发布——`adoptAfterReclaim` 与 `refresh` 内层
   采用分支在 `adopt(next.state)` 处同步发布该快照的 trust，被并发/版本守卫放弃的过期快照
   绝不污染台账。同步路径（load / syncReadOnly / refresh 接管）读与采用同一同步序列、无丢弃
   窗口，保持读取时直接标记。

**验证**：全新隔离树（verify6）整份补丁 `git apply` 通过；前 284 行与上一版逐字节 cmp 一致；
原 3 文件与生产现网 `cmp` 逐字节一致；5 文件 `node --check` 全过。
codex 重启复现 **42/42**（41 原例 + `corruption recovery stays untrusted after a clean host
restart`）+ 原 41 例 **41/41** + 原 27 例独立套件 **27/27**，断言零放宽；并发手动解散仍
`fulfilled`（无 ELOCKLOST）。补丁 sha256 `54239d44b14cd591…`（900 行）。

---

## t_50332908 · 疯狂模式宿主桥接

`dsBotRoster` 新增 `ensureMiniBoardRoom({ taskId, name, memberIds, adminId, notice })`
及 `sendMiniBoardFirstMessage({ taskId, groupId, requestId, text })`。调用期委派到
宿主实现，已有查群、移群、空闲解散和 HTTP 鉴权保持原路径。

- 建群、公告和任务绑定经写租约在同一次宿主状态事务落盘。绑定存于
  `state.json` 的 `miniBoardRooms`，随群删除保留。相同任务及规格重放返回原群，
  已删除的群返回 `mini-board/room-gone`。已发布但耐久性待确认时用原键重试。
- 首条派工的键为 `mini-board:<taskId>:<groupId>`。宿主先持久化键和文本摘要，
  再走普通排队发送，以同一真实群的持久账本为确认依据，换 Session 段后仍能重放。
  错误码为 `mini-board/invalid`、`conflict`、`room-gone`、`cancelled`、
  `unavailable`、`unconfirmed`（均带 `mini-board/` 前缀）。
- 先用全新 `ds-bot@0.4.12` 包做 `git apply --check --whitespace=error`。
  应用补丁并安装隔离依赖后运行
  `DSBOT_PKG=/绝对路径/隔离包 node --test plugins/dsh-mini-board/test/host-bridge-crazy.test.mjs`。
  测试使用真实宿主状态存储和群账本，在 Session 控制器边界模拟派工入账与故障。
  发布仍走本文件的 profile 补丁流程，线上端到端验证另行执行。

---

## 同步说明（2026-12-17，minimax · 开发收尾）

### 本参考副本已同步为活补丁
- 参考副本此前停留在 2026-12-14 版（sha256 `12df4965…`），其后活补丁
  `~/.dsh/profiles/web/patches/ds-bot@0.4.12.patch` 已陆续累积：t_ecebf9be 桥接 hunks、
  12-16 批次（broadcast-inbox.js / inbox.js / rt-types.d.ts 等触及面），以及 12-17 手动建群
  误报修复（`sendMiniBoardFirstMessage` 在 confirmSendForHttp 后增加有界轮询：25ms 间隔、
  5s 上限、cancelled 立即抛、超时仍抛原 unconfirmed）。
- 已用 cp 同步并校验逐字节一致：sha256 `275b56e5e52142a8b14655ce1453f378db28cf2e85b757b141e8792f93feff5d`。
  本目录仍为参考副本，活补丁真源在 profiles；改动一律走上述 `pnpm patch` / `pnpm patch-commit`
  流程，勿直接改 node_modules。

### 补丁目录 hash 陈旧与 pnpm install 影响
- 已安装包目录名 `…ds-bot@0.4.12_patch_hash=bb23528f…` 是上次 `pnpm patch-commit`/安装时
  生成的 hash；12-17 补丁文件被编辑后文件 sha 变为 `275b56e5…`，目录名未随之更新——属预期，
  不是损坏。
- 影响：下次 `pnpm install` 时 pnpm 会按当前补丁文件内容重新计算 hash，并在新 hash 目录下
  重装（补丁内容不变，仅目录名更新）；此后每次修改补丁文件同理。勿手动重命名 node_modules
  目录、勿手动同步目录内容，生效一律走 pnpm patch 流程。
- 重建校验记录（2026-12-17，隔离环境 /tmp/dsb-iso-minfix，临时可清理）：以已安装副本反向
  apply 活补丁得 pristine 0.4.12 → 正向 apply 补丁 → 与已安装副本 cmp 逐字节一致
  （channel.js / client.js / index.js / store.js / roster.js 全部 IDENTICAL）。

## Web account authentication

`dsh-webui-auth@0.3.7.patch` adapts account sessions to the current Connection authentication registry. The login page issues its HttpOnly account Cookie, which authenticates an owner Peer for HTTP and WebSocket history reads. Revocation disposes the Peer and its streams. The Web profile enables this bundle and disables its default `authentication-token` row. Reapply the patch through the profile’s pnpm `patchedDependencies` and approve its installed content in the Bot plugin manager after a patch change. `scripts/start-web.sh` checks that an installed account-authentication bundle remains enabled before launching the Web profile.

Local debug bypass (`local-debug-bypass.js`, patch sha256 `4a7e42f8…`) is fail-closed: it admits only when `DSH_AUTH_BYPASS=1`, the resolved `DSH_HOME` differs from the default `~/.dsh` on a **real-path** comparison, and the WebServer binds a strict loopback authority (127/8, `::1`, IPv4-mapped loopback, or `localhost`). The `~` / `~/` prefix is expanded against `HOME` before resolution, both sides are passed through `realpath` (symlinks resolved) and compared as canonical paths; a missing or unreachable path fails closed. Path aliases such as `~/.dsh`, a symlink pointing at the default `.dsh`, or `..`/trailing-separator variants are therefore recognized as the default profile. Hostnames disguised as IPs, wildcard/mapped non-loopback addresses, and illegal octets are rejected. It never bypasses on cwd or `/tmp` paths, and does not touch the connection-layer peer check.

---

## t_c6b4bec6：本机内部广播归档——宿主侧待实现契约（未闭环，禁止上生产）

插件侧已落地：`plugins/dsh-mini-board/src/broadcast-archive.mjs`（ID 校验 / 批量归一 /
白名单二次防线 / 幂等归一 / 审计结构纯函数）与 host 工具 `mini_broadcast_archive`
接线；宿主内部服务 `dsBroadcastInbox` 缺失时工具返回 `mini-board/unavailable` 降级，
**不暴露任何写路径**。宿主闭包鉴权、可逆归档与审计尚未在隔离环境闭环（隔离环境起不
了真实 host loop，无法实测会话身份链与来源判定），补丁 hunk 暂缓写入，避免留下未经验证
的可绕过内部写接口。

### 宿主侧待实现（provide `dsBroadcastInbox.archiveBroadcast({ id, sessionId, restore })`）
1. **取存储**：`await rt.load()`；`store = rt.broadcastInbox?.()`；缺失抛 `bot/refused`。
2. **鉴权（闭包内完成，不信任 loopback / 客户端请求头）**：
   - `botId = rt.selfOf(sessionId)`；`bot = rt.botOf(botId)`；`bot.name` 必须在白名单
     （当前：`report`，大小写不敏感）；非 bot 会话拒绝。
   - `rt.readOnly()` 非 `undefined`（只读 / 他进程占用）拒绝。
   - 来源边界：内部工具不暴露 HTTP；HTTP / 私有接口入口继续复用现有 channel 端点的
     `remote` 拒绝与 readOnly 守卫。FRP 与本机共享环回，**严禁**把 loopback 地址或
     `X-Forwarded-*` 头作为信任依据。
3. **幂等 + 可逆**：先 `store.details(id)` 判 `archived_at` 已有 → `already=true`；
   `restore=false` 归档，`restore=true` 反归档（store 需补一条清 `archived_at` 的方法，
   现有 `archive(id, now)` 只置位不清零）。
4. **审计**：落一条可查记录——调用身份（botId / botName / sessionId）、时间、归档 ID
   列表、归档或恢复结果；台账位置（内存 / 状态文件）待定，须可追溯。
5. **回归清单**：白名单放行、未授权拒绝、重复请求幂等、审计落盘、readOnly 拒绝、
   restore 可逆；须在可起 web 的环境实测会话身份链与来源判定通过后，再重基补丁并上生产。

### 红线
- 不改变现有网页 / 公网登录行为；不重复 t_aca7d607 的 localhost 免登录 / 认证范围。
- 未闭环前，`mini_broadcast_archive` 保持服务缺失降级，不得在宿主侧放行写路径。
