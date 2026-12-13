/**
 * Browser half of dsh-mini-board: DS Bot rail「待办」entry injection.
 *
 * 参照形态：homeworkv2web/dsh-plugin/src/ui/client.js（零构建 classic script，
 * window.__ModuleLoader__.load）。差异与红线：
 *  - 不隐藏 .bt-update、不移动任何 React 自有节点（React 会把被移动的节点还原），
 *    只在锚点之后幂等插入兄弟节点；
 *  - 锚点优先级：homeworkv2web「看盘」按钮（data-dsh-hwv2-entry）→ .bt-update →
 *    侧栏容器 .bt-side 内 .bt-round 的父容器（优先 .bt-rail-top / .bt-side-top 顶容器，
 *    确保与「看盘/更新」落入同一父容器）；找不到锚点则静默跳过，等 observer 重试；
 *  - 幂等标记 data-dsh-mb-entry="1"；点击当前页跳转 /plugins/dsh-mini-board
 *    （与看板「← 返回 DSH」形成单 Tab 闭环）；
 *  - 全程 try/catch，绝不向宿主抛错。
 * @module ui/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-mini-board',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const TARGET = '/plugins/dsh-mini-board'
    const MARK = 'data-dsh-mb-entry'

    const name = 'dsh-mini-board-client'
    const inject = []

    /** 找插入槽位：返回 { parent, before }；只插入兄弟节点，绝不改动既有节点。 */
    function findSlot() {
      // 1) homeworkv2web「看盘」按钮之后（若该插件已装）
      const hw = document.querySelector('[data-dsh-hwv2-entry="1"]')
      if (hw && hw.isConnected && hw.parentElement) return { parent: hw.parentElement, before: hw.nextSibling }
      // 2) ds-bot 原生更新按钮之后（不隐藏它，只追加）
      const upd = document.querySelector('.bt-update')
      if (upd && upd.isConnected && upd.parentElement) return { parent: upd.parentElement, before: upd.nextSibling }
      // 3) 安全降级：收紧限定在侧栏容器 .bt-side 内（窄栏 rail 模式为 .bt-side.bt-rail），
      //    优先与「看盘/更新」相同的顶容器，确保任意加载顺序下两按钮同父容器共存；
      //    找不到返回 null 等下一次 observer 重试（绝不跨容器乱抓 .bt-round）
      const rail = document.querySelector('.bt-side')
      const round = rail && (rail.querySelector('.bt-rail-top .bt-round') ||
        rail.querySelector('.bt-side-top .bt-round') || rail.querySelector('.bt-round'))
      if (round && round.isConnected && round.parentElement) return { parent: round.parentElement, before: null }
      return null
    }

    function ensureEntry() {
      // 幂等：已注入且仍在 DOM 中则不重复
      const existing = document.querySelector('[' + MARK + '="1"]')
      if (existing && existing.isConnected) return
      const slot = findSlot()
      if (!slot) return // 锚点未就绪：等下一次 MutationObserver 重试
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'bt-round dsh-mb-entry'
      btn.setAttribute(MARK, '1')
      btn.setAttribute('aria-label', '打开 DSH Mini Board 待办看板')
      btn.setAttribute('title', '打开 DSH Mini Board 待办看板')
      const icon = document.createElement('span')
      icon.setAttribute('aria-hidden', 'true')
      icon.textContent = '📋'
      btn.appendChild(icon)
      btn.addEventListener('click', () => {
        // 当前页跳转（不开新 tab）：与看板「← 返回 DSH」形成单 Tab 闭环。
        window.location.href = TARGET
      })
      slot.parent.insertBefore(btn, slot.before)
    }

    /**
     * @param {object} ctx - client Cordis context.
     */
    function apply(ctx) {
      const applyAll = () => {
        try {
          ensureEntry()
        } catch {
          /* adapter must never throw into the host */
        }
      }

      applyAll()

      // React 重渲染 / 面板切换后重挂；rAF 去抖保持 observer 轻量。
      let scheduled = false
      const schedule = () => {
        if (scheduled) return
        scheduled = true
        requestAnimationFrame(() => {
          scheduled = false
          applyAll()
        })
      }
      const observer = new MutationObserver(schedule)
      observer.observe(document.documentElement, { childList: true, subtree: true })
      try {
        ctx.effect(() => () => observer.disconnect(), 'dsh-mini-board: rail entry')
      } catch {
        /* older hosts without ctx.effect: observer lives until unload */
      }
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = name
    return module.exports
  },
})
