# dsh-autonomous-btn

DSH 客户端插件：改造 DS Bot 消息气泡操作栏，并新增「自主」一键指令按钮。

## 行为

- **操作栏重排**（仅机器人气泡，role=response 门控）：
  - 外显：**自主**、**复制** + 原生 **⋯**；
  - ⋯ 弹层：**表情**、**回复**（代理项，转发点击被隐藏的原生按钮）、**下载**（原生）；
  - 原生「表情/回复/复制」一律 CSS 隐藏，绝不 remove/搬移 React 节点。
- **「自主」按钮**：同源 `POST /api/bot` `{endpoint:"send"}` 以用户口吻发出
  `按第一性原理自主决策并直接推进，不用再询问我确认。`
  - 群聊自动 `@管理员`（从当前会话流的「管理员」徽章 DOM 识别，绝不写死名称）；
  - 引用降级：被点气泡前 100 字纯文本摘录拼为 Markdown 引用（send 接口无 replyTo 字段）；
  - `requestId`（UUID）服务端幂等 + 2.5s 置灰防连点。

## 形态

- host 侧（`src/index.mjs`）为空壳 no-op；全部行为在 `src/ui/client.js`
  （零构建 classic script，`window.__ModuleLoader__.load`，经 `dsh.client` 清单装载）。
- 不修改 node_modules 内 ds-bot 产物；MutationObserver + rAF 去抖自愈重挂。

## 安装

```sh
node --import tsx/esm apps/cli/src/bin.ts plugin --profile web add link:$PWD
```

安装后浏览器刷新 DSH 页面即可生效（无需重启宿主）。
