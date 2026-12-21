// WebServer HTTP routes for dsh-smart-restart (#42, #43, #56).

export function writeJsonResponse(res, statusCode, body) {
  if (typeof res.setHeader === 'function') res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.statusCode = statusCode
  res.end(JSON.stringify(body))
}

export function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let val = ''
    req.on('data', (chunk) => { val += chunk })
    req.on('end', () => {
      try {
        resolve(val ? JSON.parse(val) : {})
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

export function isLoopbackAddress(value) {
  const address = String(value || '').toLowerCase().replace(/^\[|\]$/g, '')
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address.startsWith('127.')
}

function remoteAddressOf(req) {
  return req?.socket?.remoteAddress || req?.connection?.remoteAddress || ''
}

/** Same-origin / cross-site fence. Says nothing about who the caller is. */
export function isSameOriginRequest(req) {
  if (!req || !req.headers) return true
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && site && site !== 'same-origin' && site !== 'none') return false
  const host = req.headers.host || ''
  const origin = req.headers.origin
  if (origin) {
    try {
      const parsed = new URL(origin)
      if (parsed.host && host && parsed.host !== host) return false
    } catch {
      return false
    }
  }
  const remoteAddress = remoteAddressOf(req)
  if (remoteAddress && !isLoopbackAddress(remoteAddress) && !origin) return false
  return true
}

export function getConnection(ctx) {
  try {
    const direct = ctx?.reflect?.get
      ? (ctx.reflect.get('connection') || ctx?.connection)
      : (typeof ctx?.get === 'function' ? (ctx.get('connection') || ctx?.connection) : ctx?.connection)
    if (direct) return direct
    return ctx?.root ? getConnection(ctx.root) : undefined
  } catch {
    return undefined
  }
}

/**
 * Fail-closed authorization for destructive routes.
 *
 * The same-origin fence alone cannot tell an authenticated DSH user from any
 * other browser on the LAN. When the host exposes its session check we defer to
 * it; without that service only loopback callers may restart the process.
 */
export async function authorizeRequest(req, ctx = null) {
  if (!isSameOriginRequest(req)) return false
  const conn = getConnection(ctx)
  if (conn && typeof conn.requestRejection === 'function') {
    try {
      if (conn.requestRejection(req) !== undefined) return false
    } catch {
      return false
    }
    return true
  }
  return isLoopbackAddress(remoteAddressOf(req))
}

export function registerRoutes(ctx, {
  live,
  unitName,
  readJson,
  writeJson,
  cleanPayload,
  loopGuard,
  getActiveRestart,
  setActiveRestart,
  cancelPendingRestart,
  runPreflight,
  clampDelayMs,
  performRestart,
  activeTimers,
  disposers,
}) {
  if (typeof ctx.inject !== 'function') return

  // 服务端原子互斥：Node 单线程内，此同步标志在第一个同步动作占位，后续 async 守卫
  // 让出事件循环时不会被另一请求穿插占位。已有待重启排期或进行中预检时，新请求一律
  // 拒绝（409），不再取消旧排期覆盖。前端 localStorage 软锁仅作交互保护，不能作为互斥唯一机制。
  let restartInFlight = false
  const cancelWrapped = (source) => {
    const result = cancelPendingRestart(source)
    restartInFlight = false
    return result
  }

  ctx.inject(['webServer'], (sctx) => {
    const server = sctx.get ? (sctx.get('webServer') ?? sctx.webServer) : sctx.webServer
    if (!server || typeof server.register !== 'function') return

    const regGet = server.register({
      kind: 'exact',
      path: '/dsh-smart-restart/status',
      handler: async (req, res) => {
        if (req.method !== 'GET') return writeJsonResponse(res, 405, { ok: false, error: 'GET only' })
        const lastReport = readJson('last-report.json')
        const history = (readJson('history.json') || []).slice(-10)
        const guard = loopGuard(readJson('history.json') || [], { max: live().maxRestarts, windowMs: live().windowMs })
        const activeRestart = getActiveRestart()
        const status = cleanPayload({
          enabled: live().enabled !== false,
          mode: live().restartMode,
          unit: unitName(),
          unitSource: live().unit ? 'settings' : 'detected from /proc/self/cgroup',
          verdict: guard.allowed === false ? 'loop-guard' : (lastReport?.verdict || 'ok'),
          checks: lastReport?.checks || [],
          lastBoot: readJson('marker.json'),
          lastReport,
          lastDiff: lastReport?.diff || null,
          history,
          scheduled: activeRestart ? {
            scheduledAt: activeRestart.scheduledAt,
            at: activeRestart.at,
            delayMs: activeRestart.delayMs,
            remainingMs: Math.max(0, activeRestart.at - Date.now()),
            reason: activeRestart.reason,
          } : null,
          restartsInWindow: guard,
        })
        return writeJsonResponse(res, 200, { ok: true, status })
      },
    })
    if (typeof regGet === 'function') disposers.push(regGet)

    const regRestart = server.register({
      kind: 'exact',
      path: '/dsh-smart-restart/restart',
      handler: async (req, res) => {
        if (req.method !== 'POST') return writeJsonResponse(res, 405, { ok: false, error: 'POST only' })
        // 服务端原子互斥占位（同步段不可打断）：已有待重启排期或预检进行中 → 拒绝，不取消旧排期覆盖。
        if (restartInFlight || getActiveRestart()) {
          return writeJsonResponse(res, 409, { ok: false, error: 'restart already in flight or scheduled' })
        }
        restartInFlight = true
        try {
          if (!(await authorizeRequest(req, ctx))) return writeJsonResponse(res, 403, { ok: false, error: 'Forbidden' })
          const body = await readRequestBody(req).catch(() => ({}))
          const unit = unitName()
          const mode = live().restartMode || 'kill'
          const delay = clampDelayMs(typeof body.delayMs === 'number' ? body.delayMs : 5000, 3000)
          const reason = typeof body.reason === 'string' ? body.reason.trim() : 'Safe restart requested from WebUI'

          // 守卫口径对齐 dsh_restart 工具：禁用 / 缺 confirm / 托管单元缺 unit 一律拒绝。
          if (live().enabled === false) {
            return writeJsonResponse(res, 403, { ok: false, error: 'the restart guard is disabled in settings' })
          }
          if (body.dryRun !== true && body.confirm !== true) {
            return writeJsonResponse(res, 400, { ok: false, error: 'refusing to restart without confirm: true' })
          }
          if (mode === 'systemctl' && !unit) {
            return writeJsonResponse(res, 400, { ok: false, error: 'no systemd unit: set unit in the settings or use restartMode "kill"' })
          }

          const preflight = await runPreflight(unit, mode)
          if (!preflight.ok) {
            return writeJsonResponse(res, 400, { ok: false, error: `preflight validation failed: ${preflight.error}`, preflight })
          }
          if (body.dryRun === true) {
            return writeJsonResponse(res, 200, { ok: true, dryRun: true, preflight, note: 'preflight passed; restart simulated' })
          }

          // 窗口次数守卫（非 dryRun）：与工具同一 loopGuard 口径。
          const guard = loopGuard(readJson('history.json') || [], { max: live().maxRestarts, windowMs: live().windowMs })
          if (!guard.allowed) {
            return writeJsonResponse(res, 429, {
              ok: false,
              error: `refusing: ${guard.count} restart(s) inside the window (${Math.round(guard.windowMs / 60000)} min)`,
              restartsInWindow: guard,
            })
          }
          // await 让出期间可能被另一路径排期：二次同步核对，已有排期则放弃，不覆盖。
          if (getActiveRestart()) {
            return writeJsonResponse(res, 409, { ok: false, error: 'restart already scheduled' })
          }

          writeJson('intent.json', {
          at: new Date().toISOString(),
          reason,
          resume: 'resumed after WebUI safe restart',
          source: 'webui',
          mode,
          unit,
          delayMs: delay,
        })

          const scheduledRecord = {
            scheduledAt: Date.now(),
            at: Date.now() + delay,
            delayMs: delay,
            reason,
            mode,
            unit,
            sessionId: '',
            timeoutId: null,
          }

          const timer = setTimeout(() => {
            activeTimers.delete(timer)
            setActiveRestart(null)
            performRestart(mode, unit)
          }, delay)
          activeTimers.add(timer)
          scheduledRecord.timeoutId = timer
          setActiveRestart(scheduledRecord)
          restartInFlight = false // 排期成功，交由 activeRestart 接管互斥

          return writeJsonResponse(res, 200, {
            ok: true,
            scheduled: true,
            at: scheduledRecord.at,
            delayMs: delay,
            reason,
            preflight,
          })
        } finally {
          // 未成功排期（拒绝 / 异常）时复位占位；成功排期由 activeRestart / cancel 接替复位。
          if (!getActiveRestart()) restartInFlight = false
        }
      },
    })
    if (typeof regRestart === 'function') disposers.push(regRestart)

    const regCancel = server.register({
      kind: 'exact',
      path: '/dsh-smart-restart/cancel',
      handler: async (req, res) => {
        if (req.method !== 'POST') return writeJsonResponse(res, 405, { ok: false, error: 'POST only' })
        if (!(await authorizeRequest(req, ctx))) return writeJsonResponse(res, 403, { ok: false, error: 'Forbidden' })
        const result = cancelWrapped('webui-cancel')
        return writeJsonResponse(res, 200, result)
      },
    })
    if (typeof regCancel === 'function') disposers.push(regCancel)
  })
}
