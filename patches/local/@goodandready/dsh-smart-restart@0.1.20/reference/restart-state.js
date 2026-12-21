// Shared in-flight restart state machine for dsh-smart-restart (U3).
//
// A single operation record is shared across the three entry paths: Web HTTP,
// agent tool, chat command. Each operation carries an opId so a stale async
// callback cannot release or cancel another operation's mutex.
//
// The factory receives the host-side helpers it needs; it owns only the
// in-flight record, the claim/release/cancel/finalize lifecycle, and the
// restart mode normalization.

const VALID_MODES = ['kill', 'systemctl']

export function createRestartState({
  live,
  readJson,
  loopGuard,
  performRestart,
  activeTimers,
  logger,
}) {
  let activeRestart = null
  let opSeq = 0

  const getActiveRestart = () => activeRestart
  const setActiveRestart = (val) => { activeRestart = val }

  function resolveRestartMode(raw) {
    const configured = raw === undefined
      ? (live().restartMode || 'kill')
      : (typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : '')
    if (!VALID_MODES.includes(configured)) {
      return { ok: false, mode: null, error: `unsupported restartMode: "${configured}"` }
    }
    return { ok: true, mode: configured }
  }

  function newOpId() {
    opSeq += 1
    return `op-${Date.now().toString(36)}-${opSeq}-${Math.random().toString(36).slice(2, 8)}`
  }

  // Synchronous claim: Node is single-threaded, so this segment runs atomically.
  // A preflight or drain still awaiting leaves the op in stage 'preflight' so a
  // second entry is rejected instead of scheduling over the first.
  function claimRestartOp(meta) {
    if (activeRestart) return { ok: false, conflict: activeRestart }
    const opId = newOpId()
    activeRestart = {
      opId,
      stage: 'preflight',
      cancelled: false,
      timeoutId: null,
      ...meta,
    }
    return { ok: true, opId }
  }

  function releaseRestartOp(opId) {
    if (!activeRestart || activeRestart.opId !== opId) return false
    if (activeRestart.timeoutId) {
      clearTimeout(activeRestart.timeoutId)
      activeTimers.delete(activeRestart.timeoutId)
    }
    activeRestart = null
    return true
  }

  function isCurrentOp(opId) {
    return !!activeRestart && activeRestart.opId === opId && activeRestart.cancelled !== true
  }

  function cancelPendingRestart(source = 'manual', opId) {
    if (!activeRestart) {
      return { ok: true, cancelled: false, message: 'No restart is currently pending.' }
    }
    // Fail-closed: cancel must carry the server-assigned opId. A stale request
    // without identity (or one for another op) must not cancel this operation's
    // mutex. Otherwise a late cancel from an earlier request can cancel a new one.
    if (typeof opId !== 'string' || opId.length === 0) {
      return {
        ok: false,
        cancelled: false,
        message: 'cancel requires a matching opId; refusing to cancel without operation identity.',
        conflictOpId: activeRestart.opId,
      }
    }
    if (activeRestart.opId !== opId) {
      return {
        ok: false,
        cancelled: false,
        message: 'Restart operation no longer matches; not cancelling another operation.',
        conflictOpId: activeRestart.opId,
      }
    }
    const cancelledRecord = { ...activeRestart }
    if (activeRestart.timeoutId) {
      clearTimeout(activeRestart.timeoutId)
      activeTimers.delete(activeRestart.timeoutId)
    }
    if (activeRestart.stage === 'scheduled') {
      activeRestart = null
    } else {
      // Preflight stage: keep the record but mark cancelled so the async callback
      // releases itself and refuses to schedule, rather than clearing another op.
      activeRestart = { ...activeRestart, cancelled: true, timeoutId: null }
    }
    const atIso = cancelledRecord.at ? new Date(cancelledRecord.at).toISOString() : 'pending'
    logger.info?.(`[smart-restart-guard] pending restart cancelled (${source})`)
    return {
      ok: true,
      cancelled: true,
      opId: cancelledRecord.opId,
      message: `Pending restart scheduled for ${atIso} was successfully cancelled.`,
      cancelledRecord: {
        scheduledAt: cancelledRecord.scheduledAt,
        at: cancelledRecord.at,
        delayMs: cancelledRecord.delayMs,
        reason: cancelledRecord.reason,
      },
    }
  }

  // Finalize after async preflight/drain: re-check that this op is still current
  // and not cancelled, re-validate guard conditions that may have changed during
  // the await (enabled, mode, loop guard), then arm the timer.
  function finalizeRestartOp(opId, record) {
    if (!activeRestart || activeRestart.opId !== opId) return { ok: false, reason: 'superseded' }
    if (activeRestart.cancelled) {
      releaseRestartOp(opId)
      return { ok: false, reason: 'cancelled' }
    }
    if (live().enabled === false) {
      releaseRestartOp(opId)
      return { ok: false, reason: 'disabled' }
    }
    const modeCheck = resolveRestartMode()
    if (!modeCheck.ok) {
      releaseRestartOp(opId)
      return { ok: false, reason: modeCheck.error }
    }
    // 配置模式在 await（预检/排空）期间发生变化：新模式未经本次预检，fail-closed
    // 拒绝本次安排，避免把未经对应预检的重启排上 timer。调用方需以最新配置重新发起，
    // 届时会按新模式重新预检。
    if (record.mode && modeCheck.mode !== record.mode) {
      releaseRestartOp(opId)
      return { ok: false, reason: 'mode-changed' }
    }
    const guard = loopGuard(readJson('history.json') || [], { max: live().maxRestarts, windowMs: live().windowMs })
    if (!guard.allowed) {
      releaseRestartOp(opId)
      return { ok: false, reason: 'loop-guard' }
    }
    const delayMs = record.delayMs
    const timer = setTimeout(() => {
      activeTimers.delete(timer)
      if (activeRestart && activeRestart.opId === opId && activeRestart.cancelled !== true) {
        const { mode, unit } = activeRestart
        activeRestart = null
        performRestart(mode, unit)
      } else {
        releaseRestartOp(opId)
      }
    }, delayMs)
    activeTimers.add(timer)
    activeRestart.stage = 'scheduled'
    activeRestart.timeoutId = timer
    // 模式已在上方复核为与预检快照一致；记录以快照为准。
    activeRestart.mode = record.mode || modeCheck.mode
    activeRestart.unit = record.unit
    activeRestart.at = Date.now() + delayMs
    activeRestart.scheduledAt = Date.now()
    activeRestart.delayMs = delayMs
    activeRestart.reason = record.reason
    activeRestart.sessionId = record.sessionId || ''
    activeRestart.source = record.source || ''
    return { ok: true, record: activeRestart }
  }

  return {
    getActiveRestart,
    setActiveRestart,
    resolveRestartMode,
    newOpId,
    claimRestartOp,
    releaseRestartOp,
    isCurrentOp,
    cancelPendingRestart,
    finalizeRestartOp,
  }
}
