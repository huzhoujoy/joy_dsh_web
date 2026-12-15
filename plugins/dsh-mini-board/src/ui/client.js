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
    const ROOM_KEY = 'dsh_mini_board_open_room'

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

    function openPendingRoom(ctx) {
      const storage = window.sessionStorage
      const raw = storage.getItem(ROOM_KEY)
      if (!raw) return
      let target
      try { target = JSON.parse(raw) } catch { storage.removeItem(ROOM_KEY); return }
      const roomId = target?.roomId
      const sessionId = target?.sessionId || roomId
      const remaining = target?.expiresAt - Date.now()
      if (typeof roomId !== 'string' || !roomId.trim()
        || typeof sessionId !== 'string' || !sessionId.trim()
        || !Number.isFinite(remaining) || remaining <= 0 || remaining > 60000) {
        storage.removeItem(ROOM_KEY)
        return
      }

      const clearTarget = () => {
        if (storage.getItem(ROOM_KEY) === raw) storage.removeItem(ROOM_KEY)
      }
      const expiration = setTimeout(clearTarget, remaining)
      ctx.effect(() => () => clearTimeout(expiration), 'dsh-mini-board: room handoff expiry')
      if (typeof ctx.inject !== 'function') return
      ctx.inject(['uiWorkspace', 'sessions'], (scope) => {
        const list = scope.sessions.list
        const open = () => {
          if (storage.getItem(ROOM_KEY) !== raw || Date.now() >= target.expiresAt) return
          if (!Object.hasOwn(list.getSnapshot()?.byId || {}, sessionId)) return
          clearTarget()
          clearTimeout(expiration)
          try { scope.uiWorkspace.openSession(sessionId) } catch { /* 用户仍可从 DSH 列表打开群 */ }
          return true
        }
        if (open()) return
        scope.effect(() => {
          let unsubscribe
          unsubscribe = list.subscribe(() => {
            if (open()) unsubscribe?.()
          })
          if (storage.getItem(ROOM_KEY) !== raw || open()) {
            unsubscribe()
            return
          }
          const timer = setTimeout(unsubscribe, Math.max(0, target.expiresAt - Date.now()))
          return () => {
            clearTimeout(timer)
            unsubscribe()
          }
        }, 'dsh-mini-board: wait for room session')
        Promise.resolve().then(() => scope.sessions.refresh?.()).catch(() => {})
      })
    }

    /**
     * @param {object} ctx - client Cordis context.
     */
    function apply(ctx) {
      let active = true

      try { openPendingRoom(ctx) } catch { /* 缺少客户端服务时保留侧栏入口 */ }
      const applyAll = () => {
        if (!active) return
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
        ctx.effect(() => () => {
          active = false
          observer.disconnect()
          document.querySelector('[' + MARK + '="1"]')?.remove()
        }, 'dsh-mini-board: rail entries')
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
