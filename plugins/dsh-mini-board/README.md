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
- 本机 Bot 查单 / 建单 / 回写请用进程内工具 `mini_board_list` / `mini_board_create` /
  `mini_board_update`（无需 HTTP 鉴权）；浏览器访问看板页面 / HTTP API 需已登录 DSH web。

## 配置（Config，均可在 profile 的 cordis.patch.yml 覆盖）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `basePath` | `/plugins/dsh-mini-board` | 挂载前缀 |
| `dataFile` | 插件目录 `data/tasks.json` | JSON 持久化（自动创建；已 gitignore） |
| `dshHomeUrl` | `/` | 看板「返回 DSH 首页」链接 |
| `bots` | Chief/antigravity/codex/minimax-pro/minimax | 宿主名册不可读时的兜底名单（名字须与宿主注册名逐字一致，含大小写） |
| `dispatchCommand` | 空 | 派发 CLI 模板：`{{id}} {{bot}} {{title}} {{prompt}}` |
| `createGroupCommand` | 空 | 建群 CLI 模板：`{{id}} {{name}} {{members}} {{owner}} {{rd}} {{qa}} {{goal}}` |

## 派发/建群的三层渐进式回退

1. 宿主 API：`ctx.dsh.dispatch` / `ctx.dsh.createGroup`（或 `ctx.group.create`）；
2. CLI 命令模板（`dispatchCommand` / `createGroupCommand`，detached spawn）；
3. 兜底状态：派发 → `queued`；建群 → `ready_spec`（含完整群目标文本，可人工/脚本接手）。

## Bot 名册（人员选项的真源）

看板的人员下拉与建群成员必须用宿主真实注册名（如 `Chief`，不是 `chief`），
否则建群时报「找不到 Bot：chief」。名册按以下顺序解析：

1. 宿主注入的 `dsh.listBots()`（若宿主提供）；
2. 宿主 `<DSH_HOME>/bot/state.json` 的 `bots` 字典（与宿主 `list_bots` 同源，只读）；
3. 上表 `bots` 兜底名单。

名字匹配与宿主 `findBot` 同口径（trim + 忽略大小写）：唯一命中即归一到宿主真实名
后落盘；命中 0 个或多个显式报错，绝不静默吞掉真正不存在的 Bot。存量任务里的旧写法
（如小写 `chief`）按只读兼容处理——不改写历史数据，只在选人与过滤时按真实名对齐。

服务端与页面共用同一套口径（`src/bot-roster.mjs`），另有三条纪律：

- **先归一、再去重**：存量 `chief` 与真实名 `Chief` 是同一个人；归一后按真实身份去重，
  成员名单与发给宿主的 ID 列表始终一致（不会出现 `["Chief","minimax","Chief"]`）。
- **严格校验**：服务端建群路径按当前名册校验，命中 0 个（未知 Bot）或多个（大小写冲突）
  一律返回 HTTP 400 + 明确错误信息，绝不返回 `ready_spec`、绝不把无效名字交给宿主。
- **名册恒非空**：`dsh.listBots()` 返回空/无效条目（如 `[{}]`）时不采纳，继续回退到
  `state.json` → `bots` 兜底名单，`/api/meta` 永不返回空名册。

## host 工具

- `mini_board_list`：查任务（可按 assignee / status 过滤）。
- `mini_board_create`：创建任务。仅 `title` 必填，其余全部可选——不指派人员时省略
  `assignee` 与 `roles` 即可（默认 status=todo、不派发、不建群），`source` 固定为
  `host-tool`。参数：
  - `title`（必填）：任务标题，trim 后非空；
  - `description`（可选）：任务详情 / 验收标准；
  - `status`（可选，默认 `todo`）：传非空值时严格校验属于 todo/doing/done，
    非法值显式报错，绝不静默回落；
  - `assignee`（可选）：指派 Bot 名（须为宿主真实注册名，如 `Chief`）；
  - `owner` / `rd` / `qa`（可选）：字符串数组，映射到 `roles` 三角色；
    也可改传 `roles` 对象（`{owner, rd, qa}`），两种形态同时给出时合并去重；
  - `autoDispatch`（可选，默认 false）：显式 `true` 时建单后立即派发给 assignee；
    派发对象按 assignee → roles.owner[0] → roles.rd[0] 解析（与 store.create 同口径），
    全部为空时在落库之前显式报错 `autoDispatch requires assignee`，不留半成品任务；
  - `autoCreateGroup`（可选，默认 false）：显式 `true` 时建群，优先级高于
    `autoDispatch`（与 `POST /api/tasks` 一致，二者不同时生效）；
  - `groupName`（可选）：`autoCreateGroup` 为 true 时的自定义群名，
    默认 `[<任务id>] <标题>`。
- `mini_board_update`：更新任务状态（todo/doing/done）与 result 结论。

## 安装

```sh
dsh plugin --profile web add link:/path/to/deepseek-harness/plugins/dsh-mini-board
```

（等价于在 profile 目录 `pnpm add link:...`；`dsh.profile.bundles` 需含
`dsh-mini-board` 条目。）
