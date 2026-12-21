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
  claimRestartOp,
  releaseRestartOp,
  finalizeRestartOp,
  resolveRestartMode,
}) {
  if (typeof ctx.inject !== 'function') return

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
            opId: activeRestart.opId,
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
        if (!(await authorizeRequest(req, ctx))) return writeJsonResponse(res, 403, { ok: false, error: 'Forbidden' })
        const body = await readRequestBody(req).catch(() => ({}))
        if (live().enabled === false) return writeJsonResponse(res, 403, { ok: false, error: 'restart feature is disabled' })
        const modeCheck = resolveRestartMode()
        if (!modeCheck.ok) return writeJsonResponse(res, 400, { ok: false, error: modeCheck.error })
        const unit = unitName()
        const mode = modeCheck.mode
        const dryRun = body.dryRun === true
        if (!dryRun && body.confirm !== true) return writeJsonResponse(res, 400, { ok: false, error: 'restart requires confirm: true' })

        const guard0 = loopGuard(readJson('history.json') || [], { max: live().maxRestarts, windowMs: live().windowMs })
        if (!guard0.allowed) return writeJsonResponse(res, 429, { ok: false, error: 'loop-guard: restart rate limit reached', guard: guard0 })

        const delay = clampDelayMs(typeof body.delayMs === 'number' ? body.delayMs : 5000, 3000)
        const reason = typeof body.reason === 'string' ? body.reason.trim() : 'Safe restart requested from WebUI'

        // Claim the single in-flight op before any await, so a concurrent entry
        // cannot schedule over this one during preflight.
        const claim = claimRestartOp({ source: 'webui', mode, unit, reason, delayMs: delay, sessionId: '' })
        if (!claim.ok) {
          return writeJsonResponse(res, 409, {
            ok: false,
            error: 'another restart is already pending',
            conflict: claim.conflict ? { at: claim.conflict.at, reason: claim.conflict.reason } : null,
          })
        }

        let preflight
        try {
          preflight = await runPreflight(unit, mode)
        } catch (err) {
          // A throwing preflight must release the op so the mutex is not pinned
          // in 'preflight' forever, leaving every later request to 409.
          releaseRestartOp(claim.opId)
          return writeJsonResponse(res, 500, { ok: false, error: `preflight threw: ${err && err.message}` })
        }
        if (!preflight.ok) {
          releaseRestartOp(claim.opId)
          return writeJsonResponse(res, 400, { ok: false, error: `preflight validation failed: ${preflight.error}`, preflight })
        }

        if (dryRun) {
          releaseRestartOp(claim.opId)
          return writeJsonResponse(res, 200, { ok: true, dryRun: true, preflight, note: 'preflight passed; restart simulated' })
        }

        const finalize = finalizeRestartOp(claim.opId, { mode, unit, reason, delayMs: delay, sessionId: '' })
        if (!finalize.ok) {
          return writeJsonResponse(res, finalize.reason === 'loop-guard' ? 429 : 409, { ok: false, error: `restart not scheduled: ${finalize.reason}` })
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

        return writeJsonResponse(res, 200, {
          ok: true,
          scheduled: true,
          opId: claim.opId,
          at: finalize.record.at,
          delayMs: delay,
          reason,
          preflight,
        })
      },
    })
    if (typeof regRestart === 'function') disposers.push(regRestart)

    const regCancel = server.register({
      kind: 'exact',
      path: '/dsh-smart-restart/cancel',
      handler: async (req, res) => {
        if (req.method !== 'POST') return writeJsonResponse(res, 405, { ok: false, error: 'POST only' })
        if (!(await authorizeRequest(req, ctx))) return writeJsonResponse(res, 403, { ok: false, error: 'Forbidden' })
        const body = await readRequestBody(req).catch(() => ({}))
        const result = cancelPendingRestart('webui-cancel', typeof body.opId === 'string' ? body.opId : undefined)
        return writeJsonResponse(res, 200, result)
      },
    })
    if (typeof regCancel === 'function') disposers.push(regCancel)
  })
}
