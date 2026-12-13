/**
 * dsh-autonomous-btn —— host 侧入口（最小空壳）。
 *
 * 本插件的全部行为在浏览器半（src/ui/client.js，经 dsh.client 清单装载）：
 * 对 DS Bot 消息气泡操作栏做 DOM 级注入改造。host 侧不需要任何服务，
 * 因此这里只导出最小 cordis 插件形状（name/inject/apply），不做任何事。
 *
 * 红线（与 dsh-mini-board / dsh-homeworkv2web 同款纪律）：
 *  - 不修改 node_modules 内 ds-bot 的任何产物；
 *  - 不触碰 packages/client 的 WIP；
 *  - client.js 全程 try/catch，绝不向宿主抛错。
 * @module plugin
 */
export const name = 'dsh-autonomous-btn';
// 空声明 = 不硬依赖任何宿主服务。
export const inject = [];

export function apply() {
  /* no-op：纯客户端注入插件，host 侧无行为。 */
}
