/** Archive idle Bot-workspace Sessions through the Workspace registry. */
import { readFile, stat } from 'node:fs/promises'

export const name = 'dsh-session-maintenance'
export const inject = ['sessionPersistence', 'sessions', 'workspaceRegistry']

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The newest `keepRecent` Segments of one chat scope, so recent switching stays warm. */
function recentSegmentsOf(segments, keepRecent) {
  if (!Array.isArray(segments)) return []
  const ordered = segments.filter(entry => isRecord(entry) && typeof entry.sessionId === 'string')
  ordered.sort((left, right) => (left.endedAt ?? 0) - (right.endedAt ?? 0))
  return ordered.slice(-keepRecent)
}

/**
 * Add the newest Segments of every Room view and every single-chat Bot. `totalCap` bounds how
 * many Sessions stay unarchived overall: the newest candidates win, so the busiest scopes keep
 * their history warm while total memory and disk growth stay bounded.
 */
function protectRecentScopes(state, keepRecent, ids, totalCap = 0) {
  if (!Number.isSafeInteger(keepRecent) || keepRecent <= 0) return
  const candidates = []
  const gather = segments => {
    for (const entry of recentSegmentsOf(segments, keepRecent)) {
      candidates.push({ id: entry.sessionId, endedAt: entry.endedAt ?? 0 })
    }
  }
  for (const room of Object.values(state.rooms)) {
    if (!isRecord(room.segments)) continue
    for (const segments of Object.values(room.segments)) gather(segments)
  }
  for (const bot of Object.values(state.bots)) gather(bot.segments)
  candidates.sort((left, right) => right.endedAt - left.endedAt)
  const limit = Number.isSafeInteger(totalCap) && totalCap > 0 ? totalCap : candidates.length
  for (const candidate of candidates.slice(0, limit)) ids.add(candidate.id)
}

/** Collect current team identities and outstanding work from the saved roster. */
export function protectedSessionIds(state, keepRecentPerScope = 0, keepRecentTotalCap = 0) {
  if (!isRecord(state) || !['bots', 'rooms', 'agents'].every(key => isRecord(state[key]))) {
    throw new Error('Invalid DS Bot roster; cannot determine protected Sessions')
  }
  const ids = new Set()
  function collect(value) {
    if (typeof value === 'string') {
      if (/^session-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value)) ids.add(value)
    } else if (Array.isArray(value)) {
      for (const entry of value) collect(entry)
    } else if (isRecord(value)) {
      for (const [key, entry] of Object.entries(value)) {
        if (key === 'segments' || key === 'log') continue
        collect(key)
        collect(entry)
      }
    }
  }
  // Historical parts stay addressable through the native archive. Protect
  // current chat pointers and outstanding work while leaving retired parts eligible.
  for (const key of ['bots', 'rooms', 'agents', 'switching', 'works', 'requests', 'questions',
    'views', 'roomReports', 'roomBatches', 'pairLoops', 'secretRequests', 'connectorRequests']) {
    collect(state[key])
  }
  // Retired parts stay archivable; only the newest Segments of each chat scope a reader
  // switches among keep their Agent and history warm.
  protectRecentScopes(state, keepRecentPerScope, ids, keepRecentTotalCap)
  return ids
}

function validate(config) {
  for (const key of ['botStatePath', 'botWorkspace']) {
    if (typeof config[key] !== 'string' || config[key].length === 0) throw new Error(`Missing ${key}`)
  }
  for (const key of ['archiveAfterDays', 'intervalMs']) {
    if (!Number.isSafeInteger(config[key]) || config[key] <= 0) throw new Error(`Invalid ${key}`)
  }
  for (const key of ['keepRecentPerScope', 'keepRecentTotalCap']) {
    if (config[key] !== undefined && (!Number.isSafeInteger(config[key]) || config[key] < 0)) {
      throw new Error(`Invalid ${key}`)
    }
  }
}

/** Archive only old, unowned, materialized Bot Sessions using the native registry. */
export async function archiveIdleSessions(ctx, config, signal, now = Date.now()) {
  const readProtected = async () => protectedSessionIds(
    JSON.parse(await readFile(config.botStatePath, 'utf8')),
    config.keepRecentPerScope ?? 0,
    config.keepRecentTotalCap ?? 0)
  const protectedIds = await readProtected()
  const cutoff = now - config.archiveAfterDays * 86_400_000
  const snapshots = await ctx.sessionPersistence.list({ signal })
  const archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
  const pinned = new Set(ctx.workspaceRegistry.pinnedSessionIds)
  const result = { archived: 0, deferred: 0 }
  for (const snapshot of snapshots) {
    signal.throwIfAborted()
    const { header, location } = snapshot
    const id = header.id
    if (header.cwd !== config.botWorkspace || location?.kind !== 'jsonl' || archived.has(id)
      || pinned.has(id) || protectedIds.has(id) || ctx.sessions.get(id) !== undefined) continue
    const info = await stat(location.path)
    if (Math.max(header.createdAt, info.mtimeMs) >= cutoff) continue
    // A roster save or a Session activation may have occurred during the scan.
    if ((await readProtected()).has(id) || ctx.sessions.get(id) !== undefined
      || ctx.workspaceRegistry.pinnedSessionIds.includes(id)) continue
    signal.throwIfAborted()
    try {
      await ctx.workspaceRegistry.archiveSession(id)
      result.archived += 1
    } catch (error) {
      if (error?.name !== 'WorkspaceActiveSessionError') throw error
      result.deferred += 1
    }
  }
  return result
}

/** Run an initial scan after Host readiness and subsequently once per interval. */
export function apply(ctx, config) {
  validate(config)
  ctx.effect(() => {
    const abort = new AbortController()
    let running
    const run = () => {
      if (abort.signal.aborted || running) return
      running = archiveIdleSessions(ctx, config, abort.signal).then(result => {
        ctx.logger.info('Session archive scan: %d archived, %d active deferred', result.archived, result.deferred)
      }).catch(error => {
        if (!abort.signal.aborted) ctx.logger.warn('Session archive scan failed', error)
      }).finally(() => { running = undefined })
    }
    const ready = ctx.get('appReady')
    const cancelReady = ready ? ready.onReady(run) : undefined
    if (!ready) queueMicrotask(run)
    const timer = setInterval(run, config.intervalMs)
    timer.unref()
    return async () => {
      cancelReady?.()
      clearInterval(timer)
      abort.abort()
      await running
    }
  }, 'dsh-session-maintenance: idle archive')
}
