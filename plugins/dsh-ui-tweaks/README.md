# dsh-ui-tweaks

DSH Web 页面精修插件（joy 2026-12-14 需求），纯客户端注入、零构建、host 侧 no-op。

## 功能

1. 隐藏「密钥控制台」悬浮胶囊：key-limits 插件（@goodandready/dsh-key-limits）的
   floatChip 入口（.kl-floatWrap）以 CSS display:none 精准隐藏；其额度监控、密钥配置读取、
   设置页全部保留。恢复方式：移除本插件（或关掉 key-limits 设置里的「悬浮胶囊」开关）。
2. 账户菜单「重启 DS Bot」：在「登录 DS Bot」（已登录时为「退出登录」）正下方注入同构菜单项。
   点击 -> 二次确认 -> POST /dsh-smart-restart/restart（dsh-smart-restart 既有接口：
   fail-closed 鉴权、先回 200 再延迟 800ms 对自身 SIGTERM、绝不手动拉起）->
   keepalive（check_dsh_web.sh，3s 巡检）自动拉起 -> 前端「正在重启，等待守护拉起…」+ 计时 +
   可取消 -> 轮询 /status（先见宕机、再见无 scheduled 的新进程签名，连续 2 次）-> 宽限 3s ->
   自动刷新页面 -> 新页面 toast「DS Bot 已重启完成」。

## 安全边界

- 不 SIGKILL、不 pkill、不在接口内手动重新拉起；重启完全委托既有 dsh-smart-restart + keepalive 链路。
- 不修改 node_modules；不改 packages/client WIP；只增改自己的节点（data-uit-* / dsh-uit-*）。
- 重启接口仅 POST + 同源鉴权（沿用宿主 required 规则，未登录 403）。

## 安装

    cd <deepseek-harness> && node --import tsx/esm apps/cli/src/bin.ts plugin --profile web add link:<abs path>/dsh-ui-tweaks

安装后刷新 DSH Web 页面生效（热装载，无需重启宿主）。
