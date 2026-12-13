/**
 * dsh-autonomous-btn —— 浏览器半：DS Bot 消息操作栏改造 + 「自主」按钮。
 *
 * 参照形态：dsh-mini-board / dsh-homeworkv2web 的 src/ui/client.js
 * （零构建 classic script，window.__ModuleLoader__.load）。
 *
 * 行为（joy 2026-12-13 拍板）：
 *  1. 机器人气泡操作栏完整重排：外显「自主」「复制」+ 原生「⋯」；
 *     ⋯ 弹层内为「表情」「回复」「下载」。
 *  2. 「自主」点击 → 同源 POST /api/bot {endpoint:"send"} 发出指令
 *     （群聊自动 @管理员；引用降级为 Markdown 短摘录；requestId 幂等 + 防连点）。
 *
 * React 安全红线（硬要求）：
 *  - 严禁对 React 托管节点 .remove() 或搬移 DOM；原生「表情/回复」按钮与
 *    弹层内原生「复制」项一律 CSS 隐藏（display:none / 几何保持隐藏）；
 *  - 表情按钮用 position:absolute + visibility:hidden 隐藏——保持布局盒，
 *    使转发点击后表情条弹层仍能按原位置摆放（display:none 会使 rect 归零）；
 *  - 代理菜单项幂等插入（data-abt-proxy 标记），点击转发 .click() 给被隐藏
 *    的原生按钮；「回复」代理随后派发 window mousedown 触发原生 useDismiss 关闭弹层；
 *  - MutationObserver + rAF 去抖：流式结束 / React 重渲染后自动重挂与自愈；
 *  - 全程 try/catch，绝不向宿主抛错；只增改自己的节点（data-abt-* 标记）。
 *
 * DOM 契约（ds-bot 0.4.12 client.js bundle，已逐一核实）：
 *  - 操作栏 div.bt-tools（MessageTools，仅 role="response" 气泡渲染）；
 *  - 原生按钮 aria-label：添加表情/Add reaction、回复/Reply、更多操作/More message actions；
 *  - ⋯ 弹层 div.bt-menu[aria-label="消息操作"/"Message actions"]（portal），
 *    项为 button[role=menuitem]（复制/Copy、下载/Download）；
 *  - 锚点属性 data-bt-message-session/-role/-id 位于 .bt-astack / .bt-group-msg；
 *  - 群管理员徽章 span.bt-group-role（room.admin 对应 bot 的消息旁）；
 *  - 用户消息为 .bt-utools + role="prompt"，天然不在 .bt-tools 选择器内。
 * @module ui/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-autonomous-btn',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const name = 'dsh-autonomous-btn'
    const inject = []

    const STYLE_ID = 'dsh-abt-style'
    const AUTONOMOUS_TEXT = '按第一性原理自主决策并直接推进，不用再询问我确认。'
    const EXCERPT_MAX = 100
    const SEND_COOLDOWN_MS = 2500
    const PENDING_TOOLS_MS = 4000
    const SVG_NS = 'http://www.w3.org/2000/svg'

    // 与 ds-bot lineIcon 同构（15px / viewBox 20 / stroke 1.5）的图标路径。
    const ICON = {
      smile: ['M10 3.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13z', 'M7.3 11.6a3.4 3.4 0 0 0 5.4 0', 'M7.75 8.25h.01M12.25 8.25h.01'],
      reply: ['M8 5L4 9l4 4', 'M4 9h7.5a4.5 4.5 0 0 1 4.5 4.5V15'],
      copy: ['M4 12.5V5.5A1.5 1.5 0 0 1 5.5 4H13', ['M8.5 7h6A1.5 1.5 0 0 1 16 8.5v6a1.5 1.5 0 0 1-1.5 1.5h-6A1.5 1.5 0 0 1 7 14.5v-6A1.5 1.5 0 0 1 8.5 7z', 'bt-ico-copy-front']],
      check: ['M7.75 13.25l1.75 1.75 3-3.25'],
      bolt: ['M11 2.5L4.5 11.5H9L8.5 17.5L15.5 8.5H11L11 2.5Z'],
    }

    // 最近一次点击「⋯」的操作栏元素（用于把弹层代理项关联回原生按钮）。
    let pendingTools = null
    let pendingAt = 0
    // 弹层 → 原生按钮关联缓存（弹层存活期间稳定）。
    const menuAssoc = new WeakMap()

    function makeSvg(paths) {
      const svg = document.createElementNS(SVG_NS, 'svg')
      svg.setAttribute('width', '15')
      svg.setAttribute('height', '15')
      svg.setAttribute('viewBox', '0 0 20 20')
      svg.setAttribute('fill', 'none')
      svg.setAttribute('stroke', 'currentColor')
      svg.setAttribute('stroke-width', '1.5')
      svg.setAttribute('stroke-linecap', 'round')
      svg.setAttribute('stroke-linejoin', 'round')
      svg.setAttribute('aria-hidden', 'true')
      for (const p of paths) {
        const path = document.createElementNS(SVG_NS, 'path')
        path.setAttribute('d', Array.isArray(p) ? p[0] : p)
        if (Array.isArray(p) && p[1]) path.setAttribute('class', p[1])
        svg.appendChild(path)
      }
      return svg
    }

    function iconFrom(nativeBtn, fallbackPaths) {
      try {
        const svg = nativeBtn?.querySelector('svg')
        if (svg) return svg.cloneNode(true)
      } catch { /* 用兜底路径 */ }
      return makeSvg(fallbackPaths)
    }

    function findNative(toolsEl, kind) {
      const labels = kind === 'react'
        ? ['添加表情', 'Add reaction']
        : kind === 'reply' ? ['回复', 'Reply'] : ['更多操作', 'More message actions']
      for (const label of labels) {
        try {
          const el = toolsEl.querySelector('button[aria-label="' + label + '"]')
          if (el) return el
        } catch { /* 选择器异常时跳过 */ }
      }
      return null
    }

    function injectStyle() {
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = [
        '.bt-tools .bt-abt-auto{width:auto;min-width:24px;padding:0 5px;gap:3px;font-size:11px;font-weight:600;white-space:nowrap;flex:0 0 auto}',
        '[data-abt-busy]{opacity:.45;pointer-events:none}',
      ].join('\n')
      document.head.appendChild(style)
    }

    function bubbleTextOf(toolsEl) {
      try {
        const bubble = toolsEl.closest('.bt-msg')?.querySelector('.bt-bubble')
        if (!bubble) return ''
        return bubble.innerText || bubble.textContent || ''
      } catch { return '' }
    }

    function legacyCopy(text) {
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        ta.remove()
        return ok === true
      } catch { return false }
    }

    function flashChecked(btn, ms) {
      try {
        if (btn.dataset.abtFlash === '1') return
        const original = btn.innerHTML
        btn.dataset.abtFlash = '1'
        btn.innerHTML = ''
        btn.appendChild(makeSvg(ICON.check))
        window.setTimeout(() => {
          try { btn.innerHTML = original } catch { /* 节点已销毁 */ }
          delete btn.dataset.abtFlash
        }, ms)
      } catch { /* 反馈失败不影响主流程 */ }
    }

    function flashTitle(btn, message) {
      try {
        const original = btn.getAttribute('title') || ''
        btn.setAttribute('title', message)
        window.setTimeout(() => {
          try { btn.setAttribute('title', original) } catch { /* 节点已销毁 */ }
        }, 3000)
      } catch { /* 忽略 */ }
    }

    function setBusy(btn, busy) {
      try {
        if (busy) { btn.dataset.abtBusy = '1'; btn.disabled = true } else { delete btn.dataset.abtBusy; btn.disabled = false }
      } catch { /* 忽略 */ }
    }

    /** 群管理员识别：当前会话流内带「管理员」徽章的 bot 名（绝不写死名称）。 */
    function findAdminName(scopeRoot) {
      try {
        const scope = scopeRoot || document
        const badges = scope.querySelectorAll('.bt-group-msg .bt-group-role')
        for (const badge of badges) {
          const nameEl = badge.closest('.bt-group-name')
          if (!nameEl) continue
          let collected = ''
          for (const node of nameEl.childNodes) {
            if (node === badge) break
            if (node.nodeType === 3) collected += node.textContent
          }
          collected = collected.trim()
          if (collected !== '') return collected
        }
      } catch { /* 忽略 */ }
      return null
    }

    async function sendDirective(sessionId, text) {
      const requestId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
        ? crypto.randomUUID()
        : 'abt-' + Date.now() + '-' + Math.random().toString(36).slice(2)
      const response = await fetch('/api/bot', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: 'send', payload: { sessionId, text, requestId } }),
      })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      const data = await response.json().catch(() => null)
      if (!data || data.ok !== true || data.value !== true) {
        throw new Error(data?.error?.message || '发送未成功')
      }
      return true
    }

    async function onAutonomous(toolsEl, btn) {
      if (btn.dataset.abtBusy === '1') return
      try {
        const anchor = toolsEl.closest('[data-bt-message-session]')
        const sessionId = anchor?.getAttribute('data-bt-message-session')
        if (!sessionId) { flashTitle(btn, '找不到会话 ID，无法发送'); return }
        const flat = String(bubbleTextOf(toolsEl)).replace(/\s+/g, ' ').trim()
        const excerpt = flat.length > EXCERPT_MAX ? flat.slice(0, EXCERPT_MAX) + '…' : flat
        const isGroup = Boolean(toolsEl.closest('.bt-group-msg'))
        const adminName = isGroup ? findAdminName(toolsEl.closest('[data-bt-flow]') || document) : null
        let text = AUTONOMOUS_TEXT
        if (isGroup && adminName) text = '@' + adminName + ' ' + text
        if (excerpt !== '') text = '> ' + excerpt + '\n\n' + text
        setBusy(btn, true)
        try {
          await sendDirective(sessionId, text)
          flashChecked(btn, 1600)
        } catch (error) {
          flashTitle(btn, '自主发送失败：' + (error?.message || error))
        } finally {
          window.setTimeout(() => setBusy(btn, false), SEND_COOLDOWN_MS)
        }
      } catch { /* 绝不向宿主抛错 */ }
    }

    async function onCopy(toolsEl, btn) {
      if (btn.dataset.abtBusy === '1') return
      try {
        const text = bubbleTextOf(toolsEl)
        if (String(text).trim() === '') return
        let copied = false
        try {
          if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); copied = true }
        } catch { /* 落到 legacy */ }
        if (!copied) copied = legacyCopy(text)
        if (copied) flashChecked(btn, 1000)
        else flashTitle(btn, '复制失败')
      } catch { /* 忽略 */ }
    }

    function makeAutoButton(toolsEl) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'bt-tool bt-abt-auto'
      btn.setAttribute('data-abt-auto', '1')
      btn.setAttribute('aria-label', '自主')
      btn.setAttribute('title', '自主：按第一性原理决策并直接推进')
      btn.appendChild(makeSvg(ICON.bolt))
      const label = document.createElement('span')
      label.textContent = '自主'
      btn.appendChild(label)
      btn.addEventListener('click', (event) => {
        event.stopPropagation()
        onAutonomous(toolsEl, btn)
      })
      return btn
    }

    function makeCopyButton(toolsEl) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'bt-tool bt-abt-copy'
      btn.setAttribute('data-abt-copy', '1')
      btn.setAttribute('aria-label', '复制')
      btn.setAttribute('title', '复制消息文本')
      btn.appendChild(makeSvg(ICON.copy))
      btn.addEventListener('click', (event) => {
        event.stopPropagation()
        onCopy(toolsEl, btn)
      })
      return btn
    }

    /** 几何保持隐藏：表情按钮需保留布局盒，弹层转发点击后表情条才能按原位摆放。 */
    function hideForGeometry(btn) {
      try {
        if (btn.style.position !== 'absolute') btn.style.position = 'absolute'
        if (btn.style.visibility !== 'hidden') btn.style.visibility = 'hidden'
      } catch { /* 忽略 */ }
    }

    function removeOurButtons(toolsEl) {
      for (const el of toolsEl.querySelectorAll('[data-abt-auto],[data-abt-copy]')) {
        try { el.remove() } catch { /* 忽略 */ }
      }
    }

    function enhanceToolbar(toolsEl) {
      // 角色门控（排除法，覆盖锚定视图等无 role 属性的机器人上下文）：
      // 用户消息是 .bt-utools + role="prompt" + .bt-umsg/.bt-urow 容器，三重排除；
      // .bt-tools 结构上只存在于 MessageTools（机器人气泡），其余一律放行。
      const roleEl = toolsEl.closest('[data-bt-message-role]')
      const role = roleEl ? roleEl.getAttribute('data-bt-message-role') : null
      const userContext = role === 'prompt' || Boolean(toolsEl.closest('.bt-umsg, .bt-urow, .bt-ububble'))
      if (userContext) {
        try { toolsEl.removeAttribute('data-abt'); removeOurButtons(toolsEl) } catch { /* 忽略 */ }
        return
      }
      const reactBtn = findNative(toolsEl, 'react')
      const replyBtn = findNative(toolsEl, 'reply')
      // 原生按钮一律 CSS 隐藏（严禁 remove/搬移）。
      if (reactBtn) hideForGeometry(reactBtn)
      if (replyBtn) { try { if (replyBtn.style.display !== 'none') replyBtn.style.display = 'none' } catch { /* 忽略 */ } }
      let autoBtn = null
      let copyBtn = null
      for (const el of toolsEl.children) {
        if (el.dataset?.abtAuto) autoBtn = el
        else if (el.dataset?.abtCopy) copyBtn = el
      }
      if (!autoBtn) autoBtn = makeAutoButton(toolsEl)
      if (!copyBtn) copyBtn = makeCopyButton(toolsEl)
      // 幂等重排：自主、复制恒为前两个子节点（React 重渲染打乱后自愈）。
      if (toolsEl.firstChild !== autoBtn) toolsEl.insertBefore(autoBtn, toolsEl.firstChild)
      if (autoBtn.nextSibling !== copyBtn) toolsEl.insertBefore(copyBtn, autoBtn.nextSibling)
      toolsEl.setAttribute('data-abt', '1')
    }

    function makeProxyItem(label, iconNode, run) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.setAttribute('role', 'menuitem')
      btn.setAttribute('data-abt-proxy', '1')
      if (iconNode) btn.appendChild(iconNode)
      btn.appendChild(document.createTextNode(label))
      btn.addEventListener('click', (event) => {
        event.stopPropagation()
        try { run() } catch { /* 忽略 */ }
      })
      return btn
    }

    function onProxyReact(reactBtn) {
      // 转发给被隐藏的原生表情按钮：panel 切换为 react，⋯ 弹层随之卸载。
      reactBtn.click()
    }

    function onProxyReply(replyBtn) {
      replyBtn.click()
      // 原生 useDismiss 监听 window mousedown（目标不在 [tools, pop] 内则关闭）；
      // 程序化 click 不触发 mousedown，故补发一次以关闭弹层。
      window.setTimeout(() => {
        try { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })) } catch { /* 忽略 */ }
      }, 0)
    }

    function enhanceMenu(menu) {
      // 隐藏弹层内原生「复制」项（外显栏已有复制）。
      let downloadItem = null
      for (const item of menu.querySelectorAll('button[role="menuitem"]')) {
        const label = (item.textContent || '').trim()
        if (label === '复制' || label === 'Copy') {
          try { if (item.style.display !== 'none') item.style.display = 'none' } catch { /* 忽略 */ }
        } else if (label === '下载' || label === 'Download') {
          downloadItem = item
        }
      }
      if (menu.querySelector('[data-abt-proxy]')) return // 已有代理项（幂等）
      let assoc = menuAssoc.get(menu)
      if (assoc === undefined) {
        const tools = (pendingTools && pendingTools.isConnected && Date.now() - pendingAt < PENDING_TOOLS_MS) ? pendingTools : null
        if (!tools) return // 关联不上来源操作栏：本次跳过，等下次 observer
        assoc = { react: findNative(tools, 'react'), reply: findNative(tools, 'reply') }
        menuAssoc.set(menu, assoc)
      }
      const fragment = document.createDocumentFragment()
      if (assoc.react) fragment.appendChild(makeProxyItem('表情', iconFrom(assoc.react, ICON.smile), () => onProxyReact(assoc.react)))
      if (assoc.reply) fragment.appendChild(makeProxyItem('回复', iconFrom(assoc.reply, ICON.reply), () => onProxyReply(assoc.reply)))
      if (fragment.childNodes.length === 0) return
      menu.setAttribute('data-abt-menu', '1')
      if (downloadItem) menu.insertBefore(fragment, downloadItem)
      else menu.appendChild(fragment)
    }

    function enhanceAll() {
      for (const tools of document.querySelectorAll('.bt-tools')) {
        try { enhanceToolbar(tools) } catch { /* 单个失败不影响其余 */ }
      }
      for (const menu of document.querySelectorAll('.bt-menu')) {
        try {
          const label = menu.getAttribute('aria-label') || ''
          if (label !== '消息操作' && label !== 'Message actions') continue
          enhanceMenu(menu)
        } catch { /* 忽略 */ }
      }
    }

    /**
     * @param {object} ctx - client Cordis context.
     */
    function apply(ctx) {
      let active = true
      try { injectStyle() } catch { /* 样式失败仅影响外观 */ }

      // 记录最近一次点击「⋯」的操作栏，用于弹层代理项关联。
      const onClickCapture = (event) => {
        try {
          const target = event.target
          if (!(target instanceof Element)) return
          const more = target.closest('.bt-tools [aria-haspopup="menu"]')
          if (!more) return
          const tools = more.closest('.bt-tools')
          if (tools) { pendingTools = tools; pendingAt = Date.now() }
        } catch { /* 忽略 */ }
      }
      document.addEventListener('click', onClickCapture, true)

      let scheduled = false
      const schedule = () => {
        if (scheduled || !active) return
        scheduled = true
        requestAnimationFrame(() => {
          scheduled = false
          if (!active) return
          try { enhanceAll() } catch { /* adapter must never throw into the host */ }
        })
      }
      const observer = new MutationObserver(schedule)
      observer.observe(document.documentElement, { childList: true, subtree: true })
      try { enhanceAll() } catch { /* 忽略 */ }

      try {
        ctx.effect(() => () => {
          active = false
          observer.disconnect()
          document.removeEventListener('click', onClickCapture, true)
          try { document.getElementById(STYLE_ID)?.remove() } catch { /* 忽略 */ }
          for (const el of document.querySelectorAll('[data-abt-auto],[data-abt-copy],[data-abt-proxy]')) {
            try { el.remove() } catch { /* 忽略 */ }
          }
        }, 'dsh-autonomous-btn: message tools')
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
