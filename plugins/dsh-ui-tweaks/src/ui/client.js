/**
 * dsh-ui-tweaks —— 浏览器半：DSH Web 页面两处精修（joy 2026-12-14 需求）。
 *
 * 参照形态：dsh-autonomous-btn src/ui/client.js（零构建 classic script，window.__ModuleLoader__.load）。
 *
 * 功能 1 —— 隐藏主页右下角「密钥控制台」悬浮胶囊：
 *   来源是独立插件 @goodandready/dsh-key-limits 的 floatChip（.kl-floatWrap，position:fixed）。
 *   这里只注入一条 CSS display:none 精准隐藏该入口；不触碰其密钥配置读取、/config、设置页，
 *   插件其余功能（额度监控等）完全保留。joy 也可随时用插件自带「悬浮胶囊」开关恢复。
 *
 * 功能 2 —— 账户菜单「登录 DS Bot」正下方注入「重启 DS Bot」：
 *   锚点 div.bt-menu.bt-account-menu[role=menu] 内 button[role=menuitem]，
 *   标签「登录 DS Bot」/「Sign in to DS Bot」；已登录则为「退出登录」/「Sign out」兜底。
 *   点击 -> 关闭菜单 -> 二次确认浮层 -> POST /dsh-smart-restart/restart
 *   {confirm:true, delayMs:800, reason}（dsh-smart-restart 既有接口：fail-closed 鉴权、
 *   先回 200 再延迟 SIGTERM 自身、不手动拉起）-> 完全交由 keepalive 守护拉起 ->
 *   前端「正在重启，等待守护拉起…」+ 计时 -> 轮询 GET /status ->
 *   观察到「先宕机、后以无 scheduled 的新进程签名恢复」连续 2 次 -> 宽限 3s -> location.reload() ->
 *   新页面加载见 sessionStorage 标记 -> 清除并 toast「已重启完成」。
 *
 * 功能 3 —— 窄视口 rail 侧栏瘦身（手机/窄窗口 <768px）：
 *   实测 390px 视口宿主落 rail 态（.bt-side.bt-rail），顶/底圆形按钮 56px 竖向堆叠，
 *   会话/头像列表仅剩约 265px 高。窄视口下把 rail 内按钮收到 40px、底部次级入口横向两列，
 *   列表占满中间剩余高度独立纵向滚动。规则全部限定 .bt-rail 前缀并包在 767px media 内，
 *   桌面 open 态（.bt-side）不命中；不隐藏/不移除原生产节点，不改 RAIL_WIDTH。
 *
 * React 安全红线（与 dsh-autonomous-btn 同款纪律）：
 *  - 菜单项幂等插入（data-uit-restart 标记），不 remove/不搬移任何原生产节点；
 *  - 关闭账户菜单用与「回复代理」同款手法：向 body 派发 mousedown 触发原生 useDismiss；
 *  - MutationObserver + rAF 去抖自愈（React 重渲染 / 菜单重开后自动重挂）；
 *  - 全程 try/catch，绝不向宿主抛错；只增改自己的节点（data-uit-* / dsh-uit-* 标记）。
 *
 * 主题：沿用 ds-bot 的 --bt-* 变量（明暗双主题自动适配），暗色由 body[data-ds-dark-theme] 切换。
 * @module ui/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-ui-tweaks',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const name = 'dsh-ui-tweaks'
    const inject = []

    const STYLE_ID = 'dsh-uit-style'
    const OVERLAY_ID = 'dsh-uit-overlay'
    const FLAG_KEY = 'dsh-uit-restart-pending'
    const LOCK_KEY = 'dsh-uit-restart-lock'
    const LOCK_MAX_MS = 180000
    const RESTART_URL = '/dsh-smart-restart/restart'
    const CANCEL_URL = '/dsh-smart-restart/cancel'
    const STATUS_URL = '/dsh-smart-restart/status'
    const RESTART_DELAY_MS = 800
    const POLL_FIRST_MS = 2500
    const POLL_EVERY_MS = 2000
    const POLL_OK_NEED = 2
    const RECOVER_GRACE_MS = 3000
    const FALLBACK_ANY_UP_MS = 20000
    const POLL_MAX_MS = 180000
    const SVG_NS = 'http://www.w3.org/2000/svg'

    // 与 ds-bot lineIcon 同构（viewBox 20 / stroke 1.5 / round）的电源（重启）图标。
    const ICON_POWER = ['M10 2.5v6.5', 'M5.2 5.2a6.8 6.8 0 1 0 9.6 0']

    let active = true
    let busy = false
    let pollGen = 0
    let currentLang = 'zh'
    let currentMode = ''
    let elapsedTimer = 0
    let rafPending = false

    const STR = {
      zh: {
        item: '重启 DS Bot',
        confirmTitle: '重启 DS Bot',
        confirmLines: [
          '即将优雅终止当前 DSH Web 服务（SIGTERM），并完全交由守护进程自动拉起。',
          '· 进行中的对话响应可能中断',
          '· 服务恢复后页面将自动刷新',
          '确定要重启吗？',
        ],
        cancel: '取消',
        go: '确认重启',
        pendingTitle: '正在重启，等待守护拉起…',
        pendingText: (s) => '已等待 ' + s + 's · 服务恢复后将自动刷新页面',
        cancelBtn: '取消重启',
        errTitle: '重启未执行',
        errConnect: '无法连接重启接口：',
        errClose: '关闭',
        timeoutTitle: '重启等待超时',
        timeoutLines: ['等待了 180 秒服务仍未恢复。', '请稍后手动刷新页面，或检查守护进程日志。'],
        cancelOk: '已取消重启',
        cancelFail: '取消未生效：重启指令已发出，继续等待守护拉起…',
        done: 'DS Bot 已重启完成',
        statusUnavailable: '无法读取重启服务状态：',
        restartDisabled: '重启功能已在后端配置中禁用。',
        guardBlocked: '已达时间窗口内重启次数上限，请稍后再试。',
        scheduledBlocked: '已有一次重启待执行，请等待完成或先取消。',
        reason: '账户菜单「重启 DS Bot」(dsh-ui-tweaks)',
      },
      en: {
        item: 'Restart DS Bot',
        confirmTitle: 'Restart DS Bot',
        confirmLines: [
          'The DSH Web service will be gracefully terminated (SIGTERM) and respawned by the keepalive daemon.',
          '· In-flight responses may be interrupted',
          '· The page will refresh automatically once the service is back',
          'Restart now?',
        ],
        cancel: 'Cancel',
        go: 'Confirm restart',
        pendingTitle: 'Restarting, waiting for the daemon…',
        pendingText: (s) => 'Waiting ' + s + 's · the page refreshes automatically when back',
        cancelBtn: 'Cancel restart',
        errTitle: 'Restart not executed',
        errConnect: 'Cannot reach the restart endpoint: ',
        errClose: 'Close',
        timeoutTitle: 'Restart wait timed out',
        timeoutLines: ['The service did not come back after 180 seconds.', 'Refresh manually later, or check the daemon log.'],
        cancelOk: 'Restart cancelled',
        cancelFail: 'Cancel did not take effect; the restart was already issued, still waiting…',
        done: 'DS Bot restarted successfully',
        statusUnavailable: 'Cannot read restart status: ',
        restartDisabled: 'Restart is disabled in the backend configuration.',
        guardBlocked: 'Restart quota for the time window reached. Please try again later.',
        scheduledBlocked: 'A restart is already scheduled. Wait for it to finish or cancel it first.',
        reason: 'Account menu "Restart DS Bot" (dsh-ui-tweaks)',
      },
    }

    function S(lang) { return STR[lang] || STR.zh }

    function el(tag, attrs, children) {
      const node = document.createElement(tag)
      if (attrs) {
        for (const k of Object.keys(attrs)) {
          if (k === 'text') node.textContent = attrs[k]
          else node.setAttribute(k, attrs[k])
        }
      }
      if (children) { for (const c of children) { if (c) node.appendChild(c) } }
      return node
    }

    function makeSvg(paths, size) {
      const svg = document.createElementNS(SVG_NS, 'svg')
      const px = String(size || 16)
      svg.setAttribute('width', px)
      svg.setAttribute('height', px)
      svg.setAttribute('viewBox', '0 0 20 20')
      svg.setAttribute('fill', 'none')
      svg.setAttribute('stroke', 'currentColor')
      svg.setAttribute('stroke-width', '1.5')
      svg.setAttribute('stroke-linecap', 'round')
      svg.setAttribute('stroke-linejoin', 'round')
      svg.setAttribute('aria-hidden', 'true')
      for (const d of paths) {
        const p = document.createElementNS(SVG_NS, 'path')
        p.setAttribute('d', d)
        svg.appendChild(p)
      }
      return svg
    }

    function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

    // 读取后端状态：fail-closed——网络/非 200/非 ok 一律抛错，交由调用方按不可用处理。
    async function fetchStatus() {
      const res = await fetch(STATUS_URL, { method: 'GET', credentials: 'same-origin', cache: 'no-store' })
      let json = null
      try { json = await res.json() } catch (e) { json = null }
      if (!res.ok || !json || json.ok !== true) throw new Error('HTTP ' + res.status)
      return json.status || null
    }

    // 阻塞原因：null=允许重启；'disabled' | 'guard' | 'scheduled' | 'unavailable'。
    // fail-closed 口径：仅当后端明确放行才允许——enabled 必须显式 true、mode 必须为 kill
    // （systemctl 托管单元不由 WebUI 安全重启）、restartsInWindow.allowed 必须显式 true、
    // 无 scheduled。字段缺失 / 类型非法 / 未知态一律按不可用或拦截处理，绝不 fail-open。
    function statusBlocked(status) {
      if (!status || typeof status !== 'object' || Object.keys(status).length === 0) return 'unavailable'
      if (status.enabled !== true) return 'disabled'
      if (status.mode !== 'kill') return 'disabled'
      const win = status.restartsInWindow
      if (!win || typeof win !== 'object' || win.allowed !== true) return 'guard'
      // fail-closed：scheduled 必须显式为 null（无待重启）；字段缺失 / 非 null 对象 / 非法值一律拦截。
      if (status.scheduled !== null) return 'scheduled'
      return null
    }

    // pid 解析：仅接受有限数字（number 或可解析为有限数字的字符串）；非法 / 非数字串返回 null。
    function pidOf(v) {
      if (typeof v === 'number') return Number.isFinite(v) ? v : null
      if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v)
        return Number.isFinite(n) ? n : null
      }
      return null
    }

    // 进程签名比对：重启前记录的 pid 与当前 lastBoot.pid 不同才视为新进程；
    // 任一侧缺 pid / pid 非法不能判定（fail-closed），避免旧进程存活或脏数据误报「已重启完成」。
    function isNewProcess(prev, cur) {
      const pp = pidOf(prev && prev.pid)
      const cp = pidOf(cur && cur.pid)
      if (pp == null || cp == null) return false
      return pp !== cp
    }

    function blockedReasonText(lang, reason) {
      const s = S(lang)
      switch (reason) {
        case 'disabled': return s.restartDisabled
        case 'guard': return s.guardBlocked
        case 'scheduled': return s.scheduledBlocked
        default: return s.statusUnavailable
      }
    }

    function toast(text, ms) {
      try {
        const t = el('div', { class: 'dsh-uit-toast', text: text, role: 'status' })
        document.body.appendChild(t)
        setTimeout(() => { try { t.remove() } catch (e) { /* ignore */ } }, ms || 4000)
      } catch (e) { /* ignore */ }
    }

    // 本标签页唯一标识：软锁归属判定用，避免卸载/取消时清掉其他标签持有的锁。
    const TAB_ID = String(Math.random()) + ':' + Date.now()
    // 每次重启操作的唯一标识：锁按操作归属，旧流程等待响应期间另一标签拿到的新锁，
    // 旧流程不得删除；服务端原子互斥仍以后端守卫为准（前端软锁仅近似）。
    let activeOpId = null
    // 服务端在途重启操作的 opId（restart 响应回传）：取消请求必须据此归属，服务端
    // fail-closed，缺 opId 或不匹配都会拒绝。与前端本地软锁标识 activeOpId 区分。
    let serverOpId = null
    // 当前在途重启操作的 opId：取消 / 轮询 / 超时等异步回调据此释放锁，
    // 不回读可变全局，避免旧流程在新操作拿到锁后误删新锁。
    let currentOpId = null
    // 重启前宿主进程签名（pid / bootAt）：恢复判定据此识别「确实换了新进程」，而非旧进程存活。
    let prevBoot = { pid: null, bootAt: null }

    function flagSet(lang, boot, op) {
      try { sessionStorage.setItem(FLAG_KEY, JSON.stringify({ at: Date.now(), lang: lang, prevBoot: boot || prevBoot, opId: op || activeOpId, serverOpId: serverOpId })) } catch (e) { /* ignore */ }
    }
    // 残留标记超过等待上限视为过期：避免服务未真正重启时手动刷新误报「已重启完成」。
    function flagRead() { try { const raw = sessionStorage.getItem(FLAG_KEY); if (!raw) return null; const o = JSON.parse(raw); if (!o || typeof o.at !== 'number' || Date.now() - o.at > LOCK_MAX_MS) return null; return o } catch (e) { return null } }
    function flagClear() { try { sessionStorage.removeItem(FLAG_KEY) } catch (e) { /* ignore */ } }

    // 跨标签软锁：同一时刻只允许一个标签页发起重启，避免多标签重复排期相互覆盖。
    // 纯前端软锁（服务端窗口 / 排期守卫仍以后端为准）；过期自动释放。
    // 锁在 POST 之前占位（读-写-复核），避免两个标签同时通过检查产生并发提交；
    // 锁记录带本标签 tab 标识，清理时只释放归属自己的锁，不动他人持有的锁。
    function lockRead() { try { const raw = localStorage.getItem(LOCK_KEY); if (!raw) return null; const o = JSON.parse(raw); return (o && Date.now() - o.at < LOCK_MAX_MS) ? o : null } catch (e) { return null } }
    function lockAcquire() {
      try {
        const held = lockRead()
        if (held && held.tab !== TAB_ID) return false // 他人持有未过期
        const op = String(Math.random()) + ':' + Date.now()
        const mine = { at: Date.now(), tab: TAB_ID, opId: op }
        localStorage.setItem(LOCK_KEY, JSON.stringify(mine))
        const back = lockRead()
        if (back && back.opId !== op) { // 复核：竞争中被他人抢占，不持锁
          return false
        }
        activeOpId = op
        return true
      } catch (e) { return false }
    }
    // 仅释放归属本次操作（opId 匹配）的锁；他人 / 新操作的锁保持不动。
    // 显式传 opId 时严格按操作标识匹配；不传（卸载兜底）只释放本标签持有的锁。
    function lockRelease(op) {
      try {
        const held = lockRead()
        if (!held) return
        if (op) { if (held.opId === op) localStorage.removeItem(LOCK_KEY) }
        else if (held.tab === TAB_ID) localStorage.removeItem(LOCK_KEY)
      } catch (e) { /* ignore */ }
    }

    function injectStyle() {
      if (document.getElementById(STYLE_ID)) return
      const rules = [
        '.kl-floatWrap{display:none!important}',
        '.dsh-uit-mask{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.32);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;animation:dsh-uit-fade .18s ease-out}',
        'body[data-ds-dark-theme] .dsh-uit-mask{background:rgba(0,0,0,.5)}',
        '.dsh-uit-box{width:min(380px,calc(100vw - 48px));background:var(--bt-main,#fff);color:var(--bt-ink,#18181b);border:.5px solid var(--bt-glass-rim,rgba(0,0,0,.08));border-radius:16px;box-shadow:var(--bt-dialog-shadow,0 12px 40px rgba(0,0,0,.22));padding:20px;animation:dsh-uit-rise .18s ease-out}',
        '.dsh-uit-title{font-size:15px;font-weight:600;margin-bottom:8px}',
        '.dsh-uit-text{font-size:13px;line-height:1.7;color:var(--bt-ink-2,#52525b)}',
        '.dsh-uit-text>div+div{margin-top:6px}',
        '.dsh-uit-row{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}',
        '.dsh-uit-btn{border-radius:8px;padding:6px 14px;font-size:13px;line-height:18px;cursor:pointer;border:.5px solid var(--bt-line-2,rgba(0,0,0,.14));background:var(--bt-card,transparent);color:var(--bt-ink-2,#52525b);font-family:inherit}',
        '.dsh-uit-btn:hover{background:var(--bt-hover,rgba(0,0,0,.05))}',
        '.dsh-uit-go{background:var(--bt-danger,#e5484d);border-color:transparent;color:#fff}',
        '.dsh-uit-go:hover{background:var(--bt-danger,#e5484d);filter:brightness(1.1)}',
        '.dsh-uit-spinrow{display:flex;align-items:center;gap:10px;margin-bottom:10px}',
        '.dsh-uit-spin{flex:none;width:20px;height:20px;border-radius:50%;border:2.5px solid var(--bt-hover,rgba(0,0,0,.1));border-top-color:var(--bt-accent,#2563eb);animation:dsh-uit-rot .8s linear infinite}',
        '@keyframes dsh-uit-rot{to{transform:rotate(360deg)}}',
        '@keyframes dsh-uit-fade{from{opacity:0}}',
        '@keyframes dsh-uit-rise{from{opacity:0;translate:0 10px;scale:.97}}',
        '.dsh-uit-toast{position:fixed;left:50%;bottom:32px;transform:translateX(-50%);z-index:100001;background:var(--bt-card,#fff);color:var(--bt-ink,#18181b);border:.5px solid var(--bt-line-2,rgba(0,0,0,.12));border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.16);padding:8px 16px;font-size:13px;line-height:18px;animation:dsh-uit-fade .2s ease-out}',
        // 功能 3 —— 窄视口 rail 侧栏瘦身（手机/窄窗口 <768px）。
        // 仅命中 rail 态（.bt-rail），桌面 open 态（.bt-side，无 .bt-rail）不命中；
        // 不隐藏、不移除任何原生产节点。rail 栏宽由宿主 frameLayout / RAIL_WIDTH 经内联
        // width 驱动，纯 CSS 收窄会与内容区偏移错位，故栏宽响应式属宿主补丁范围（见报告）。
        '@media (max-width:767px){',
        '  .bt-rail .bt-rail-top .bt-round,',
        '  .bt-rail .bt-leftcol-foot-rail > :is(.bt-round,.bt-account),',
        '  .bt-rail .bt-leftcol-foot-rail .bt-you{width:40px;height:40px;flex:none}',
        '  .bt-rail .bt-rail-top .bt-round svg,',
        '  .bt-rail .bt-leftcol-foot-rail > :is(.bt-round,.bt-account) svg,',
        '  .bt-rail .bt-leftcol-foot-rail .bt-you svg{width:18px;height:18px}',
        '  .bt-rail .bt-rail-top{gap:6px;padding-bottom:6px}',
        '  .bt-rail .bt-agent{width:40px}',
        '  .bt-rail .bt-agent-ava{width:32px;height:32px}',
        '  /* 底部次级入口由竖向堆叠改为横向两列排布，把纵向高度让给列表 */',
        '  .bt-rail .bt-leftcol-foot-rail{flex-direction:row;flex-wrap:wrap;justify-content:center;gap:6px}',
        '  /* 列表占满中间剩余高度，独立纵向滚动，隐藏 rail 滚动条 */',
        '  .bt-rail .bt-list{flex:1 1 auto;min-height:0;overflow-y:auto;scrollbar-width:none}',
        '  .bt-rail .bt-list::-webkit-scrollbar{display:none}',
        '}'
      ]
      const style = el('style', { id: STYLE_ID })
      style.textContent = rules.join('')
      document.head.appendChild(style)
    }

    function baseMask() {
      return el('div', { class: 'dsh-uit-mask', id: OVERLAY_ID, role: 'dialog', 'aria-modal': 'true' })
    }

    function closeOverlay() {
      try { const n = document.getElementById(OVERLAY_ID); if (n) n.remove() } catch (e) { /* ignore */ }
      if (elapsedTimer) { try { clearInterval(elapsedTimer) } catch (e) { /* ignore */ } elapsedTimer = 0 }
    }

    function showError(titleText, lines, closeLabel) {
      closeOverlay()
      const mask = baseMask()
      const box = el('div', { class: 'dsh-uit-box' })
      box.appendChild(el('div', { class: 'dsh-uit-title', text: titleText }))
      box.appendChild(el('div', { class: 'dsh-uit-text' }, lines.map((t) => el('div', { text: t }))))
      const row = el('div', { class: 'dsh-uit-row' })
      const ok = el('button', { type: 'button', class: 'dsh-uit-btn', text: closeLabel })
      ok.addEventListener('click', () => { closeOverlay() })
      row.appendChild(ok)
      box.appendChild(row)
      mask.appendChild(box)
      document.body.appendChild(mask)
    }

    function showConfirm(lang) {
      if (!active || busy) return
      if (document.getElementById(OVERLAY_ID)) return
      const str = S(lang)
      const mask = baseMask()
      const box = el('div', { class: 'dsh-uit-box' })
      box.appendChild(el('div', { class: 'dsh-uit-title', text: str.confirmTitle }))
      box.appendChild(el('div', { class: 'dsh-uit-text' }, str.confirmLines.map((t) => el('div', { text: t }))))
      const row = el('div', { class: 'dsh-uit-row' })
      const cancel = el('button', { type: 'button', class: 'dsh-uit-btn', text: str.cancel })
      cancel.addEventListener('click', () => { closeOverlay() })
      const go = el('button', { type: 'button', class: 'dsh-uit-btn dsh-uit-go', text: str.go })
      go.addEventListener('click', () => { closeOverlay(); void startRestart(lang) })
      row.appendChild(cancel)
      row.appendChild(go)
      box.appendChild(row)
      mask.appendChild(box)
      document.body.appendChild(mask)
      try { cancel.focus() } catch (e) { /* ignore */ }
    }

    function showPending(lang) {
      if (document.getElementById(OVERLAY_ID)) return
      const str = S(lang)
      const mask = baseMask()
      const box = el('div', { class: 'dsh-uit-box' })
      const spinrow = el('div', { class: 'dsh-uit-spinrow' })
      spinrow.appendChild(el('div', { class: 'dsh-uit-spin' }))
      spinrow.appendChild(el('div', { class: 'dsh-uit-title', text: str.pendingTitle, style: 'margin-bottom:0' }))
      box.appendChild(spinrow)
      const textNode = el('div', { class: 'dsh-uit-text', text: str.pendingText(0) })
      textNode.setAttribute('data-uit-elapsed', '1')
      box.appendChild(textNode)
      const row = el('div', { class: 'dsh-uit-row' })
      const cancel = el('button', { type: 'button', class: 'dsh-uit-btn', text: str.cancelBtn })
      cancel.addEventListener('click', () => { void cancelRestart() })
      row.appendChild(cancel)
      box.appendChild(row)
      mask.appendChild(box)
      document.body.appendChild(mask)
      const t0 = Date.now()
      if (elapsedTimer) { try { clearInterval(elapsedTimer) } catch (e) { /* ignore */ } }
      elapsedTimer = setInterval(() => {
        try {
          const n = document.querySelector('[data-uit-elapsed]')
          if (n) n.textContent = str.pendingText(Math.floor((Date.now() - t0) / 1000))
        } catch (e) { /* ignore */ }
      }, 1000)
    }

    function dismissOpenMenus() {
      try {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }))
      } catch (e) { /* ignore */ }
    }

    function makeRestartItem(lang) {
      const str = S(lang)
      const btn = el('button', { type: 'button', role: 'menuitem', 'data-uit-restart': '1' })
      btn.appendChild(makeSvg(ICON_POWER, 16))
      btn.appendChild(el('span', { class: 'bt-menu-label', text: str.item }))
      btn.addEventListener('click', async (e) => {
        try { e.preventDefault(); e.stopPropagation() } catch (e2) { /* ignore */ }
        dismissOpenMenus()
        if (busy) return
        // 点击先预检：后端禁用 / 窗口上限 / 已有待重启 / 状态不可用，均不进入确认浮层。
        let status = null
        try {
          status = await fetchStatus()
        } catch (err) {
          const msg = (err && err.message) || String(err)
          showError(S(lang).errTitle, [S(lang).statusUnavailable + msg], S(lang).errClose)
          return
        }
        const blocked = statusBlocked(status)
        if (blocked) {
          showError(S(lang).errTitle, [blockedReasonText(lang, blocked)], S(lang).errClose)
          return
        }
        showConfirm(lang)
      })
      return btn
    }

    function flatLabel(b) {
      try {
        const s = b.querySelector('.bt-menu-label')
        const raw = s ? s.textContent : ''
        return { flat: raw.replace(/ +/g, ''), raw: raw }
      } catch (e) { return { flat: '', raw: '' } }
    }

    function scanMenus() {
      const menus = document.querySelectorAll('.bt-menu.bt-account-menu')
      for (const menu of menus) {
        try {
          if (menu.querySelector('[data-uit-restart]')) continue
          const items = menu.querySelectorAll('button[role=menuitem]')
          if (!items.length) continue
          let anchor = null
          let lang = 'zh'
          for (const b of items) {
            const lab = flatLabel(b)
            if (lab.flat === '登录DSBot' || lab.flat === 'SignintoDSBot') { anchor = b; lang = lab.raw.indexOf('登录') >= 0 ? 'zh' : 'en'; break }
          }
          if (!anchor) {
            for (const b of items) {
              const lab = flatLabel(b)
              if (lab.flat === '退出登录' || lab.flat === 'Signout') { anchor = b; lang = lab.raw.indexOf('退出') >= 0 ? 'zh' : 'en'; break }
            }
          }
          if (!anchor || !anchor.parentNode) continue
          anchor.parentNode.insertBefore(makeRestartItem(lang), anchor.nextSibling)
        } catch (e) { /* 单个菜单失败不影响其余 */ }
      }
    }

    function scheduleScan() {
      if (rafPending) return
      rafPending = true
      const fire = () => {
        rafPending = false
        if (!active) return
        try { scanMenus() } catch (e) { /* ignore */ }
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fire)
      else setTimeout(fire, 16)
    }

    async function cancelRestart() {
      const str = S(currentLang)
      try {
        // 服务端取消接口 fail-closed：必须携带当前在途操作的服务端 opId；缺 opId 或
        // 不匹配都会被拒绝。无本地记录的 serverOpId 时仍发送空体，由服务端拒绝而非
        // 前端放行。
        const res = await fetch(CANCEL_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(serverOpId ? { opId: serverOpId } : {}),
        })
        let json = null
        try { json = await res.json() } catch (e) { json = null }
        if (res.ok && json && json.ok === true && json.cancelled === true) {
          pollGen += 1
          closeOverlay()
          flagClear()
          lockRelease(currentOpId)
          currentOpId = null
          serverOpId = null
          busy = false
          toast(str.cancelOk)
        } else {
          toast(str.cancelFail)
        }
      } catch (e) { toast(str.cancelFail) }
    }

    async function startRestart(lang) {
      if (busy) return
      // 跨标签软锁：POST 之前先占位（读-写-复核），另一标签持锁时直接拦截，避免并发重复排期。
      // 服务端窗口 / 排期守卫仍以后端为准；软锁只做前端互斥。
      if (!lockAcquire()) {
        showError(S(lang).errTitle, [S(lang).scheduledBlocked], S(lang).errClose)
        return
      }
      const opId = activeOpId
      currentOpId = opId
      busy = true
      currentLang = lang
      const gen = ++pollGen
      // 二次确认后复检：预检到确认之间状态可能变化（已排期 / 窗口上限 / 被禁用），复检不过不发起重启。
      let status = null
      try {
        status = await fetchStatus()
      } catch (err) {
        busy = false
        lockRelease(opId)
        const msg = (err && err.message) || String(err)
        showError(S(lang).errTitle, [S(lang).statusUnavailable + msg], S(lang).errClose)
        return
      }
      // await 期间被取消 / 卸载 / 新操作替换：放弃本次，不发 POST。
      if (!active || gen !== pollGen) { busy = false; lockRelease(opId); return }
      const blocked = statusBlocked(status)
      if (blocked) {
        busy = false
        lockRelease(opId)
        showError(S(lang).errTitle, [blockedReasonText(lang, blocked)], S(lang).errClose)
        return
      }
      // 记录重启前宿主进程签名：恢复判定据此识别确实换新进程（pid 变化）。
      prevBoot = { pid: (status.lastBoot && status.lastBoot.pid) ?? null, bootAt: (status.lastBoot && status.lastBoot.bootAt) ?? null }
      currentMode = (status && status.mode) || ''
      showPending(lang)
      try {
        const res = await fetch(RESTART_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirm: true, delayMs: RESTART_DELAY_MS, reason: S(lang).reason }),
        })
        let json = null
        try { json = await res.json() } catch (e) { json = null }
        if (!active || gen !== pollGen) { busy = false; lockRelease(opId); return }
        if (res.ok && json && json.ok === true) {
          // 保存服务端在途操作的 opId：取消请求据此归属，服务端 fail-closed 校验。
          serverOpId = (typeof json.opId === 'string' && json.opId) || null
          // 重启指令已排期：写 pending 标记（携带重启前进程签名，供刷新后复检比对）。
          // 跨标签锁已在提交前占位，此处保留至轮询结束 / 取消 / 超时。
          flagSet(lang, prevBoot, opId)
          void pollUntilBack(gen, opId)
        } else {
          busy = false
          serverOpId = null
          lockRelease(opId)
          const detail = (json && (json.error || json.message)) || ('HTTP ' + res.status)
          showError(S(lang).errTitle, [detail], S(lang).errClose)
        }
      } catch (err) {
        busy = false
        serverOpId = null
        lockRelease(opId)
        const msg = (err && err.message) || String(err)
        showError(S(lang).errTitle, [S(lang).errConnect + msg], S(lang).errClose)
      }
    }

    async function recover() {
      await sleep(RECOVER_GRACE_MS)
      if (!active) return
      try { location.reload() } catch (e) { /* ignore */ }
    }

    async function pollUntilBack(gen, opId) {
      const t0 = Date.now()
      let okStreak = 0
      let wentDown = false
      let anyUpAt = 0
      while (active && gen === pollGen && (Date.now() - t0) < POLL_MAX_MS) {
        await sleep((okStreak === 0 && !wentDown) ? POLL_FIRST_MS : POLL_EVERY_MS)
        if (!active || gen !== pollGen) return
        let resolved = false
        let strictUp = false
        try {
          const res = await fetch(STATUS_URL, { method: 'GET', credentials: 'same-origin', cache: 'no-store' })
          resolved = true
          let json = null
          try { json = await res.json() } catch (e) { json = null }
          const st = json && json.status
          // 严格恢复：无待重启（scheduled 显式 null）且宿主进程签名确为新进程（pid 变化）。
          strictUp = Boolean(json && json.ok === true && st && st.scheduled === null && isNewProcess(prevBoot, st.lastBoot))
        } catch (e) { resolved = false }
        if (resolved) {
          if (!anyUpAt) anyUpAt = Date.now()
          // 新进程签名（pid 变化 + 无排期）本身就是重启证据：即使未观察到宕机（重启快于首轮
          // 轮询），也计入恢复累计；旧进程 / 仍有排期则清零。不做「任意可加载」兜底。
          okStreak = strictUp ? okStreak + 1 : 0
          if (okStreak >= POLL_OK_NEED) { await recover(); return }
        } else {
          wentDown = true
          okStreak = 0
          anyUpAt = 0
        }
      }
      if (active && gen === pollGen) {
        // 超时未恢复：清 pending 标记与归属本操作的跨标签锁，避免下次手动刷新误报「已重启完成」。
        busy = false
        flagClear()
        lockRelease(opId)
        currentOpId = null
        serverOpId = null
        showError(S(currentLang).timeoutTitle, S(currentLang).timeoutLines, S(currentLang).errClose)
      }
    }

    // 刷新后恢复复核：上一页留下 pending 标记时，不能仅凭页面能加载就报「已重启完成」——
    // 必须先查宿主状态，比对重启前记录的进程签名（pid 变化）且无待重启排期，才提示完成；
    // 比对未通过则保留标记，下次刷新再查，不做误报。
    async function recoverFromPending() {
      let pending = null
      try { pending = flagRead() } catch (e) { pending = null }
      if (!pending) return
      const prev = pending.prevBoot || { pid: null, bootAt: null }
      // 刷新后恢复服务端在途操作 opId：后续取消请求仍可据此归属。
      serverOpId = (typeof pending.serverOpId === 'string' && pending.serverOpId) || null
      let status = null
      try { status = await fetchStatus() } catch (e) { status = null }
      if (!status) return // 服务仍在拉起 / 不可达：保留标记，本轮不打扰
      const fresh = status.scheduled === null && isNewProcess(prev, status.lastBoot)
      if (fresh) {
        flagClear()
        serverOpId = null
        // 重启已确认完成：仅释放归属本次重启操作（opId 匹配）的锁。刷新后若另一标签已拿到
        // 新操作的锁（opId 不同），保留新锁；旧 pending 缺 opId（历史记录）时也不删他人锁，
        // 一律靠锁过期机制清理，避免旧流程误删新操作持有的锁。
        try {
          const held = lockRead()
          if (held && pending.opId && held.opId === pending.opId) localStorage.removeItem(LOCK_KEY)
        } catch (e) { /* ignore */ }
        toast(S(pending.lang).done, 5000)
      }
      // 未换新进程：保留 pending 标记，下次刷新继续复核；不释放他人持有的锁。
    }

    function apply(ctx) {
      try { injectStyle() } catch (e) { /* ignore */ }
      // 上一页留下的待重启标记：先按宿主进程签名复核，确认换新进程后再提示完成。
      try { void recoverFromPending() } catch (e) { /* ignore */ }
      const observer = new MutationObserver(scheduleScan)
      observer.observe(document.documentElement, { childList: true, subtree: true })
      try { scanMenus() } catch (e) { /* ignore */ }
      try {
        if (ctx && typeof ctx.effect === 'function') {
          ctx.effect(() => () => {
            active = false
            pollGen += 1
            try { observer.disconnect() } catch (e) { /* ignore */ }
            try { const n = document.getElementById(STYLE_ID); if (n) n.remove() } catch (e) { /* ignore */ }
            closeOverlay()
            // 插件卸载不等于重启成功：清残留 pending 标记；跨标签软锁只释放归属本标签的部分。
            flagClear()
            lockRelease()
            currentOpId = null
            serverOpId = null
            try { document.querySelectorAll('[data-uit-restart]').forEach((n) => n.remove()) } catch (e) { /* ignore */ }
          }, 'dsh-ui-tweaks: ui tweaks')
        }
      } catch (e) { /* 旧宿主无 ctx.effect：observer 存活到卸载 */ }
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = name
    // 仅导出纯判定函数供单测；前端行为仍经账户菜单入口触发。
    exports.__internals = { statusBlocked, blockedReasonText, isNewProcess }
    return module.exports
  },
})
