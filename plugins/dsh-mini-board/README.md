# dsh-mini-board

DSH bundle 插件：极简四态看板（todo / plan / doing / done），同源寄生挂载在
`/plugins/dsh-mini-board/`，不另起端口。任务可派发给 Bot、一键建群，
Bot 经 host 工具自行查单与回写状态。

## 路由

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/plugins/dsh-mini-board/` | 看板页面 |
| GET | `/plugins/dsh-mini-board/api/meta` | bots / statuses / basePath |
| GET | `/plugins/dsh-mini-board/api/tasks[?status=&assignee=&category=]` | 任务列表（可按项目类别过滤） |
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

## 派发/建群的渐进式回退（2026-12-16 按代码实况修正）

- **派发**：宿主 API `ctx.dsh.dispatch` → CLI 命令模板（`dispatchCommand`，detached spawn，
  占位符 `{{id}} {{bot}} {{title}} {{prompt}}`）→ 两者皆无时兜底状态 `queued`。
- **建群**：统一走宿主桥接（`createManualGroup` → 宿主建群 API）；桥接不可用时显式报
  HTTP 503（`mini-board/unavailable`），无 CLI 模板回退、绝不静默落占位群。
- `ready_spec` / `dispatched_cli` 是历史占位群状态：读取旧数据时识别（不算真实群、不参与
  群生命周期与解散候选），页面渲染「仅生成建群规格」；当前版本不再产生新的占位群。
  （旧文档中的 `createGroupCommand` 建群模板配置已不存在于 Config schema，属文档债，一并清除。）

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

- `mini_board_list`：查任务（可按 assignee / status / category 过滤）。
- `mini_board_create`：创建任务。仅 `title` 必填，其余全部可选——不指派人员时省略
  `assignee` 与 `roles` 即可（默认 status=todo、不派发、不建群），`source` 固定为
  `host-tool`。参数：
  - `title`（必填）：任务标题，trim 后非空；
  - `description`（可选）：任务详情 / 验收标准；
  - `status`（可选，默认 `todo`）：传非空值时严格校验属于 todo/plan/doing/done，
    非法值显式报错，绝不静默回落；`plan` 为缓存区：不得 `autoDispatch` /
    `autoCreateGroup`，也不可经 `/dispatch` 派发，须先手动移入 todo；
  - `category`（可选）：项目类别，trim 后限长 32，允许自定义名称；空串 = 未分类；
  - `assignee`（可选）：指派 Bot 名（须为宿主真实注册名，如 `Chief`）；
  - `owner` / `pm` / `tl` / `rd` / `qa` / `uat`（可选）：字符串数组，映射到 `roles`
    六角色（Owner 团队主管 → PM 项目经理 → TL 主程 → RD 开发 → QA 测试 → UAT 验收）；
    也可改传 `roles` 对象（`{owner, pm, tl, rd, qa, uat}`），两种形态同时给出时合并去重；
    新建任务时某角色在两种形态中都缺席 → 自动填默认 Bot（Owner=antigravity、PM=codex、
    TL=minimax-pro、RD=minimax、QA=chief、UAT=kimi；默认 Bot 不在宿主名册时该角色留 `[]`，
    绝不塞名册外假名）；显式跳过记号 `[]` / `null` / `""` / `"-"` / `["-"]` 一律归一为 `[]`
    且视为显式意图，绝不被默认 Bot 回填（更新路径 `PATCH` 任何情况下都不填默认）；
  - `autoDispatch`（可选，默认 false）：显式 `true` 时建单后立即派发给 assignee；
    派发对象按 assignee → roles.owner[0] → roles.rd[0] 解析（与 store.create 同口径），
    全部为空时在落库之前显式报错 `autoDispatch requires assignee`，不留半成品任务；
  - `autoCreateGroup`（可选，默认 false）：显式 `true` 时建群，优先级高于
    `autoDispatch`（与 `POST /api/tasks` 一致，二者不同时生效）；
  - `groupName`（可选）：`autoCreateGroup` 为 true 时的自定义群名，
    默认 `[<任务id>] <标题>`。
- `mini_board_update`：更新任务状态（todo/plan/doing/done）、category 与 result 结论。
- `mini_broadcast_archive`：按广播 ID 归档（或反归档恢复）收件箱广播。可传单个 `id`
  或 `ids` 数组，重复归档幂等；逐条隔离失败，成功/失败条目原样保留，`failures` 单列，
  返回审计明细。仅授权本机 Bot 可用，最终鉴权由宿主闭包完成（插件层只做 UUID 分段 hex
  严格校验与结果归一）。

## 安装

```sh
dsh plugin --profile web add link:/path/to/deepseek-harness/plugins/dsh-mini-board
```

（等价于在 profile 目录 `pnpm add link:...`；`dsh.profile.bundles` 需含
`dsh-mini-board` 条目。）
