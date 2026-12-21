# dsh-ui-tweaks

DSH Web 页面精修插件（joy 2026-12-14 需求），纯客户端注入、零构建、host 侧 no-op。

## 功能

1. 隐藏「密钥控制台」悬浮胶囊：key-limits 插件（@goodandready/dsh-key-limits）的
   floatChip 入口（.kl-floatWrap）以 CSS display:none 精准隐藏；其额度监控、密钥配置读取、
   设置页全部保留。恢复方式：移除本插件（或关掉 key-limits 设置里的「悬浮胶囊」开关）。
2. 账户菜单「重启 DS Bot」：在「登录 DS Bot」（已登录时为「退出登录」）正下方注入同构菜单项。
   点击先 GET /dsh-smart-restart/status 预检：后端禁用（enabled=false）、窗口上限
   （restartsInWindow.allowed=false）、已有待重启（scheduled 非空）或状态不可用均拦截，
   不进确认浮层；确认后 POST 前再复检一次同一组状态，任一不满足不发起重启。通过后
   POST /dsh-smart-restart/restart（dsh-smart-restart 既有接口：fail-closed 鉴权、
   先回 200 再延迟 800ms 对自身 SIGTERM、绝不手动拉起）->
   keepalive（check_dsh_web.sh，3s 巡检）自动拉起 -> 前端「正在重启，等待守护拉起…」+ 计时 +
   可取消 -> 轮询 /status（先见宕机、再见无 scheduled 的新进程签名，连续 2 次）-> 宽限 3s ->
   自动刷新页面 -> 新页面 toast「DS Bot 已重启完成」。
3. 窄视口 rail 侧栏瘦身（手机 / 窄窗口 <768px）：宿主 rail 态顶/底圆形按钮 56px 竖向堆叠，
   挤占会话列表纵向空间。把 rail 内按钮收小到 40px、底部次级入口由竖向堆叠改为横向两列排布，
   会话列表占满中间剩余高度并独立纵向滚动。规则全部限定 `.bt-rail` 前缀并包在
   `@media (max-width:767px)` 内，桌面 open 态（`.bt-side`，无 `.bt-rail`）选择器不命中、零影响；
   不隐藏、不移除、不搬移任何宿主原生节点，不改宿主 RAIL_WIDTH / frameLayout 布局计算。

## 安全边界

- 后端守卫（@goodandready/dsh-smart-restart@0.1.20，lib/routes.js）：restart/cancel 走
  authorizeRequest fail-closed——先 same-origin 围栏，再交宿主 session 检查（requestRejection），
  宿主未暴露时仅 loopback 可调用；前端不重复实现鉴权，403/400/网络失败统一进错误浮层。
- 不 SIGKILL、不 pkill、不在接口内手动重新拉起；重启完全委托既有 dsh-smart-restart + keepalive 链路。
- 不修改 node_modules；不改 packages/client WIP；只增改自己的节点（data-uit-* / dsh-uit-*）。
- 重启接口仅 POST + 同源鉴权（沿用宿主 required 规则，未登录 403）。
- mini-board 侧栏不注入任何重启入口（红线见 dsh-mini-board/test/regression.test.mjs）；
  本插件重启入口仅出现在账户菜单。
- 窄视口 CSS 仅以 `.bt-rail` 为前缀、包在 767px media 内；不 `removeChild`、不搬移 React 管理的
  原生 DOM 节点，桌面 open 态几何（顶条 52px、列表宽度）保持不变。

## 安装

    cd <deepseek-harness> && node --import tsx/esm apps/cli/src/bin.ts plugin --profile web add link:<abs path>/dsh-ui-tweaks

安装后刷新 DSH Web 页面生效（热装载，无需重启宿主）。
