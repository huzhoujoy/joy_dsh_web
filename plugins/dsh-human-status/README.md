# dsh-human-status

头像旁一键切换人类状态（正常 / YOLO）的 DSH bundle 插件。

## 功能

- **状态胶囊 UI**（`src/ui/client.js`）：在 DS Bot Web 端用户头像（`.bt-you-wrap`，
  宿主为 `button.bt-settings-trigger`）旁幂等注入状态胶囊；头像锚点不可用时降级挂载至
  左侧 `.bt-side` 侧栏 `.bt-round` 容器。点击同源切换状态，无二次弹窗。
- **状态持久化**（`src/index.mjs` StatusStore）：`~/.dsh/human-status.json`
  （`{ mode, updatedAt }`，默认 `normal`）；原子写 + mtime 缓存，切换后下一轮对话
  立刻生效，跨压缩/重启不丢失。
- **Fail-closed API**：`GET/POST /plugins/dsh-human-status/api/status`；auth 恒
  `'required'`（继承 DSH dsh-webui-auth 登录态），公网匿名与伪造 `Host: 127.0.0.1`
  一律由宿主 webserver 判 401；非法 `mode` 入参 400。
- **YOLO 动态分权注入**：仅 `mode === 'yolo'` 时经 `ctx.systemPrompt.section`
  （order 10400，ds-bot bot-identity 10300 之后）按会话场景注入：
  - **场景 A**（群聊且当前 Bot === `room.admin`）：声明人类离线托管，本群最高决策者
    严禁停下询问 @User，按第一性原理独立拍板；每轮结尾必须 ① @具体成员派发任务
    或 ② 验收全达成后输出 `[GOAL_ACHIEVED]` + 终验交付报告；
  - **场景 B**（群聊普通成员）：严禁 @User 请示，统一向动态解析出的管理员
    `@<名>` 汇报请求裁决；
  - **场景 C**（1v1 单聊）：自主拆解、决策、连续执行，中途不请示，完成后输出最终结果；
  - **全局 3 条硬熔断**（唯一允许暂停并 @User）：①目标达成并验证 ②同一卡点连续返工
    2 轮未推进 ③不可逆高危操作或需人类物理操作。

## 身份解析（零硬编码）

场景判定只读 `~/.dsh/bot/state.json`（严格只读，镜像 ds-bot `store.js indexSessions()`
所有权索引）：会话 ∈ `room.sessions[botId]` → 群聊（`botId === room.admin` → A，否则 B，
管理员名取 `state.bots[room.admin].name`）；会话 ∈ `bot.sessionId`/`bot.segments` → 单聊 C；
其余会话不注入。严禁写死任何 Bot 名。

## 测试

```bash
node --check src/index.mjs && node --check src/ui/client.js
node --test test/
```

## 挂载

```bash
dsh plugin --profile web add link:/absolute/path/to/plugins/dsh-human-status
```

挂载后需重启 `:8328` 宿主并在桌面端批准一次插件 consent（contentHash 守卫；
后续内容变更同样需要重新批准，直至免审批白名单落地）。
