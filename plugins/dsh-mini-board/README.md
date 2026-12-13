# dsh-mini-board

DSH bundle 插件：极简三态看板（todo / doing / done），同源寄生挂载在
`/plugins/dsh-mini-board/`，不另起端口。任务可派发给 Bot、一键建群，
Bot 经 host 工具自行查单与回写状态。

## 路由

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/plugins/dsh-mini-board/` | 看板页面 |
| GET | `/plugins/dsh-mini-board/api/meta` | bots / statuses / basePath |
| GET | `/plugins/dsh-mini-board/api/tasks[?status=&assignee=]` | 任务列表 |
| POST | `/plugins/dsh-mini-board/api/tasks` | 创建任务（`autoDispatch` / `autoCreateGroup` 可选） |
| PATCH | `/plugins/dsh-mini-board/api/tasks/:id` | 更新任务（status / result / roles / ...） |
| DELETE | `/plugins/dsh-mini-board/api/tasks/:id` | 删除任务 |
| POST | `/plugins/dsh-mini-board/api/tasks/:id/dispatch` | 派发给 assignee |
| POST | `/plugins/dsh-mini-board/api/tasks/:id/create-group` | 建群并写群目标 |

## 安全模型

- **全路由恒定 `required`**：一律继承 DSH `dsh-webui-auth` 登录态，无匿名放行；
  不再做 Host / socket 回环判断（2026-12-13 安全修复：旧「回环 Host → anonymous」
  豁免在裸 TCP 隧道（frp）下实测可被伪造 `Host: 127.0.0.1` 绕过——公网入口即可
  匿名全量 CRUD。Host 头客户端可控、隧道流量的 socket peer 恒为本机 frpc 拨号，
  两层都没有可靠的回环信号，鉴权统一由宿主层强制）。
- 本机 Bot 回写请用进程内工具 `mini_board_list` / `mini_board_update`（无需 HTTP
  鉴权）；浏览器访问看板页面 / HTTP API 需已登录 DSH web。

## 配置（Config，均可在 profile 的 cordis.patch.yml 覆盖）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `basePath` | `/plugins/dsh-mini-board` | 挂载前缀 |
| `dataFile` | 插件目录 `data/tasks.json` | JSON 持久化（自动创建；已 gitignore） |
| `dshHomeUrl` | `/` | 看板「返回 DSH 首页」链接 |
| `bots` | antigravity/codex/minimax-pro/minimax/chief | 宿主无动态 Bot 列表时的兜底 |
| `dispatchCommand` | 空 | 派发 CLI 模板：`{{id}} {{bot}} {{title}} {{prompt}}` |
| `createGroupCommand` | 空 | 建群 CLI 模板：`{{id}} {{name}} {{members}} {{owner}} {{rd}} {{qa}} {{goal}}` |

## 派发/建群的三层渐进式回退

1. 宿主 API：`ctx.dsh.dispatch` / `ctx.dsh.createGroup`（或 `ctx.group.create`）；
2. CLI 命令模板（`dispatchCommand` / `createGroupCommand`，detached spawn）；
3. 兜底状态：派发 → `queued`；建群 → `ready_spec`（含完整群目标文本，可人工/脚本接手）。

## host 工具

- `mini_board_list`：查任务（可按 assignee / status 过滤）。
- `mini_board_update`：更新任务状态（todo/doing/done）与 result 结论。

## 安装

```sh
dsh plugin --profile web add link:/path/to/deepseek-harness/plugins/dsh-mini-board
```

（等价于在 profile 目录 `pnpm add link:...`；`dsh.profile.bundles` 需含
`dsh-mini-board` 条目。）
