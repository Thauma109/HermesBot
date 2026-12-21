import { randomUUID } from 'node:crypto'
import type {
  HermesForceInterruptResult,
  HermesReplaceQueuedPromptResult,
  HermesResumeQueueResult,
  HermesRpcRequest,
  HermesStopBackgroundProcessResult
} from '@shared/ipc'
import { DashboardError, DashboardSocket, type JsonRecord } from './hermesDashboard'
import {
  access,
  active,
  arr,
  checkDashboardDirect,
  confirmCorrectionTurnIdle,
  count,
  externalSteers,
  isUnsupportedRpcError,
  obj,
  options,
  readSessionLiveStatus,
  shortId,
  str,
  watchDashboardBinding,
  withMountedStatusSession,
  withStatusSocket,
  type Active,
  type ExternalSteerLane
} from './hermesDashboardCore'
import { credentialOwner, getHermesAccountRevision } from './hermesStore'

export function stopConfirmed(reply: JsonRecord, admission: string) {
  if (reply.stopped === false || reply.interrupted === false || (reply.admission_id !== undefined && reply.admission_id !== admission)) return false
  if (reply.status === 'terminal' || reply.outcome !== undefined) {
    return reply.admission_id === admission && reply.status === 'terminal' && ['cancelled', 'interrupted'].includes(str(reply.outcome))
  }
  return reply.status === undefined
    ? reply.stopped === true || reply.interrupted === true
    : ['interrupted', 'stopped', 'cancelled'].includes(str(reply.status))
}

export function activeTurnRow(snapshot: JsonRecord, sessionId: string) {
  return arr(snapshot.sessions).map(obj).find(row => (str(row.session_key) || str(row.id)) === sessionId &&
    ['working', 'starting', 'waiting'].includes(str(row.status)))
}

export async function withExternalTurn<T>(id: string, sessionId: string, action: 'steer' | 'stop',
  control: (link: DashboardSocket, runtime: string, generation?: number, startedAt?: number, authorityEpoch?: number) => Promise<T>,
  forwardedRun?: Active): Promise<T | undefined> {
  const scope = options(id)
  return withStatusSocket(id, async link => {
    const listing = await link.call('session.active_list', scope, 8_000)
    if (!Array.isArray(listing.sessions)) throw new DashboardError('Hermes 返回的会话运行状态格式无效', 502)
    const current = activeTurnRow(listing, sessionId)
    const runtime = str(current?.id)
    if (!runtime || active.get(id) !== forwardedRun || forwardedRun?.cancelled) return
    if (action === 'steer' && current?.status === 'waiting') throw new DashboardError('正在等待审批，追加尚未发送', 409, 'steer-awaiting-approval')
    if (current?.status === 'starting') {
      throw new DashboardError('上一轮暂时无法接收此操作', 409, 'steer-starting-wait')
    }
    // session.resume accepts the durable conversation ID; active_list.id is a live runtime handle.
    const resumeId = shortId(sessionId)
    return withMountedStatusSession(link, scope, resumeId, async mounted => {
      if (mounted.running !== true || active.get(id) !== forwardedRun || forwardedRun?.cancelled) return
      const generation = count(mounted.execution_generation)
      // A legacy dashboard can reattach to the exact working runtime. Its
      // session_key and turn_started_at identify the conversation and running turn.
      const startedAt = mounted.turn_started_at
      if (!forwardedRun && action === 'steer' && generation === undefined && mounted.session_key === sessionId &&
          mounted.session_id === runtime && typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0) {
        if (mounted.pending_approval || arr(mounted.open_requests).length) {
          throw new DashboardError('正在等待审批，追加尚未发送', 409, 'steer-awaiting-approval')
        }
        return control(link, runtime, undefined, startedAt)
      }
      if (str(mounted.session_id) !== runtime || generation === undefined || !str(mounted.subscription_id)) {
        throw new DashboardError('无法确认当前运行，请刷新会话后重试', 409, 'turn-control-unavailable')
      }
      if (forwardedRun && !arr(mounted.pending).map(obj).some(row => row.admission_id === forwardedRun.admissionId &&
          row.status === 'started' && row.execution_generation === generation)) return
      const authorityEpoch = count(mounted.authority_epoch)
      const listedGeneration = count(current?.execution_generation)
      if (action === 'steer' && ((listedGeneration !== undefined && generation !== listedGeneration) ||
          (authorityEpoch !== undefined && mounted.stored_session_id !== sessionId))) {
        throw new DashboardError('上一轮已经结束，追加尚未发送', 409, 'steer-not-applied')
      }
      return control(link, runtime, generation, undefined, authorityEpoch)
    })
  })
}

function correctionUnavailable(error: unknown) {
  return error instanceof DashboardError &&
    (error.status === -32601 || error.status === 4010 || error.code === 'unsupported_control' || error.code === 'execution_not_ready')
}

const DEFINITE_STEER_NOT_APPLIED_CODES = new Set([
  'session-busy',
  'session_busy',
  'not_found',
  'session_not_found',
  'runtime_draining',
  'permission_denied'
])

function correctionError(error: unknown) {
  if (error instanceof DashboardError && error.code === 'redirect_restart_limit_exceeded') {
    return error
  }
  if (error instanceof DashboardError && error.code === 'execution_not_ready') {
    return new DashboardError('当前回复阶段暂不支持追加改向，可等本轮结束后点重试', 409, 'steer-not-applied')
  }
  if (correctionUnavailable(error) || (error instanceof DashboardError && error.code === 'invalid_params')) {
    return new DashboardError('此版本网关不支持本次运行内改向', 409, 'steer-not-applied')
  }
  if (error instanceof DashboardError && error.code === 'stale_generation') {
    return new DashboardError('本轮已切换或结束，追加尚未发送', 409, 'steer-not-applied')
  }
  if (error instanceof DashboardError && error.code && DEFINITE_STEER_NOT_APPLIED_CODES.has(error.code)) {
    return new DashboardError(error.message || '本轮未接收这条追加消息', 409, 'steer-not-applied')
  }
  return new DashboardError('网关未确认这条追加消息，请先查看当前回复', 502, 'steer-unconfirmed')
}

async function redirectDashboardTurn(link: DashboardSocket, target: JsonRecord, text: string,
  { authorityEpoch, canSteerAtTool, onNotDelivered }: {
    authorityEpoch?: number; canSteerAtTool?: () => boolean; onNotDelivered: () => Promise<void>
  }) {
  if (count(target.execution_generation) === undefined) {
    throw new DashboardError('此网关无法锁定当前运行，追加尚未发送', 409, 'steer-not-applied')
  }
  const params = { ...target, text }
  let method = 'session.redirect'
  let result: JsonRecord
  try {
    result = await link.call(method, params)
  } catch (error) {
    // Only a definite unsupported response leaves it safe to try a different
    // method. A legacy steer can silently enqueue during compression, so the
    // fallback needs an owner generation and the original turn's live tool.
    if (!correctionUnavailable(error) || !canSteerAtTool?.()) {
      if (error instanceof DashboardError && error.code === 'stale_generation') await onNotDelivered()
      throw correctionError(error)
    }
    method = 'session.steer'
    try {
      result = await link.call(method, params)
    } catch (fallbackError) {
      if (fallbackError instanceof DashboardError && fallbackError.code === 'stale_generation') await onNotDelivered()
      throw correctionError(fallbackError)
    }
  }
  const scopedReceipt = result.execution_generation === target.execution_generation && (authorityEpoch === undefined
    ? (result.text === undefined || result.text === text) : result.authority_epoch === authorityEpoch && result.text === text)
  const sameReceipt = result.admission_id == null && scopedReceipt
  if (method === 'session.redirect' && result.status === 'redirected' && sameReceipt && result.delivered !== false) return { redirected: true }
  if (method === 'session.steer' && result.status === 'queued' && sameReceipt && result.delivered !== false) return { steered: true }
  if (method === 'session.redirect' && result.status === 'queued') {
    const deliveryConsistent = result.delivered === undefined || result.delivered === true
    if (scopedReceipt && result.text === text && str(result.admission_id).trim() && deliveryConsistent) {
      throw new DashboardError('网关已将追加排入队列，请查看下轮回复', 409, 'steer-queued')
    }
    throw new DashboardError('此网关可能把追加放入下轮队列，请先查看会话', 502, 'steer-unconfirmed')
  }
  const legacyRejection = authorityEpoch === undefined && result.delivered === undefined && !result.admission_id &&
    result.execution_generation === undefined && result.authority_epoch === undefined && result.text === text
  const notDelivered = sameReceipt && result.text === text && result.delivered !== true
  if (result.status === 'rejected' && (notDelivered || legacyRejection)) {
    if (notDelivered) await onNotDelivered()
    throw new DashboardError('网关未接收这条追加消息。请等本轮结束后重试', 409, 'steer-not-applied')
  }
  throw new DashboardError('网关未确认这条追加消息，请先查看当前回复', 502, 'steer-unconfirmed')
}

export async function hydrateRunningGeneration(id: string, run: Active): Promise<number | undefined> {
  if (!run.runtime || !run.socket || run.forwarded || !run.detailsLoginCurrent?.() || active.get(id) !== run) return
  try {
    const mounted = await run.socket.call('session.resume', { ...options(id), session_id: run.runtime, omit_messages: true }, 4_000)
    if (active.get(id) !== run || !run.detailsLoginCurrent() || mounted.running !== true) return
    const generation = count(mounted.execution_generation)
    if (generation === undefined) return
    const pending = arr(mounted.pending).map(obj)
    if (run.authorityEpoch !== undefined && (mounted.authority_epoch !== run.authorityEpoch || mounted.session_id !== run.runtime ||
        !run.admissionId || !pending.some(row => row.admission_id === run.admissionId && row.status === 'started' && row.execution_generation === generation))) {
      return
    }
    if (run.admissionId) {
      const foreignStarted = pending.some(row => row.status === 'started' && str(row.admission_id) && str(row.admission_id) !== run.admissionId)
      if (foreignStarted) return
    }
    run.executionGeneration ??= generation
    return run.executionGeneration
  } catch {
    return undefined
  }
}

export async function redirectRunningDashboardTurn(id: string, run: Active, link: DashboardSocket, target: JsonRecord,
  text: string, authorityEpoch = run.authorityEpoch) {
  const isCurrent = () => run.detailsLoginCurrent?.() === true
  const onNotDelivered = async () => {
    if (run.storedSessionId) await confirmCorrectionTurnIdle(id, run.storedSessionId, isCurrent, run)
  }
  if (active.get(id) !== run) await onNotDelivered()
  if (active.get(id) !== run || !isCurrent() || run.compacting) {
    throw new DashboardError('本轮暂时无法接收追加消息', 409, 'steer-not-applied')
  }
  if (run.pending.size) throw new DashboardError('正在等待审批，追加尚未发送', 409, 'steer-awaiting-approval')
  const checkpoint = run.stageRedirectCheckpoint?.()
  if (count(target.execution_generation) === undefined && !run.admissionId && !run.forwarded &&
      run.legacyStreaming && run.submitted && link === run.socket && target.session_id === run.runtime) {
    // The original legacy send socket identifies the live runtime. A restored viewer
    // or forwarded admission cannot use this receipt format to identify its turn.
    let reply: JsonRecord
    try { reply = await link.call('session.redirect', { ...target, text }) }
    catch (error) { throw correctionError(error) }
    if (reply.status === 'redirected' && reply.text === text && !reply.admission_id && reply.execution_generation === undefined) {
      if (active.get(id) === run) checkpoint?.()
      return { redirected: true }
    }
    if (reply.status === 'rejected' && reply.text === text) {
      throw new DashboardError('本轮没有接收这条追加消息', 409, 'steer-not-applied')
    }
    if (reply.status === 'queued') {
      throw new DashboardError('网关已将追加排入队列，请查看下轮回复', 409, 'steer-queued')
    }
    throw new DashboardError('网关未确认这条追加消息，请先查看当前回复', 502, 'steer-unconfirmed')
  }
  const correction = redirectDashboardTurn(link, target, text, { authorityEpoch, onNotDelivered,
    canSteerAtTool: () => active.get(id) === run && isCurrent() && !run.pending.size &&
      Boolean(run.runningTool && !run.compacting) })
  if (authorityEpoch !== undefined && link === run.socket) run.correctionReceipt = correction
  try {
    const receipt = await correction
    if (receipt.redirected && active.get(id) === run && isCurrent()) checkpoint?.()
    return receipt
  } finally {
    if (run.correctionReceipt === correction) run.correctionReceipt = undefined
  }
}

export async function steerExternalTurn(id: string, sessionId: string, text: string) {
  if (credentialOwner(id) === id) {
    await checkDashboardDirect(id)
    await access(id)
  }
  const key = JSON.stringify([id, sessionId])
  const owner = credentialOwner(id)
  const lane: ExternalSteerLane = externalSteers.get(key) ?? { accountId: id, owner, tail: Promise.resolve() }
  const revision = getHermesAccountRevision(id)
  const ownerRevision = getHermesAccountRevision(owner)
  const isCurrent = () => getHermesAccountRevision(id) === revision && credentialOwner(id) === owner &&
    getHermesAccountRevision(owner) === ownerRevision
  const assertCurrent = () => {
    if (!isCurrent()) {
      throw new DashboardError('Hermes 登录已更改，追加尚未发送', 409, 'steer-not-applied')
    }
  }
  externalSteers.set(key, lane)
  const onNotDelivered = () => confirmCorrectionTurnIdle(id, sessionId, isCurrent)
  const steering = lane.tail.then(() => withExternalTurn(id, sessionId, 'steer', async (link, runtime, generation, startedAt, authorityEpoch) => {
    assertCurrent()
    if (lane.target && (lane.target.runtime !== runtime || lane.target.generation !== generation ||
        lane.target.startedAt !== startedAt || lane.target.authorityEpoch !== authorityEpoch)) {
      throw new DashboardError('上一轮已经结束，追加尚未发送', 409, 'steer-not-applied')
    }
    lane.target = { runtime, generation, startedAt, authorityEpoch }
    if (startedAt !== undefined) {
      const scope = options(id)
      let reply: JsonRecord
      try { reply = await link.call('session.redirect', { ...scope, session_id: runtime, text }) }
      catch (error) { throw correctionError(error) }
      if (reply.status === 'queued') throw new DashboardError('网关已将追加排入队列，请查看下轮回复', 409, 'steer-queued')
      if (reply.status === 'rejected' && reply.text === text) {
        throw new DashboardError('本轮没有接收这条追加消息', 409, 'steer-not-applied')
      }
      if (reply.status === 'redirected' && reply.text === text && !reply.admission_id) {
        // The echoed text alone is ambiguous across turn boundaries. Confirm
        // the same turn is still mounted before acknowledging legacy delivery.
        const after = await withMountedStatusSession(link, scope, sessionId, mounted => mounted).catch(() => undefined)
        if (after?.running === true && after.session_id === runtime && after.session_key === sessionId &&
            after.turn_started_at === startedAt) return { redirected: true }
      }
      throw new DashboardError('网关未确认这条追加所属的轮次，请先查看当前回复', 502, 'steer-unconfirmed')
    }
    return redirectDashboardTurn(link, { ...options(id), session_id: runtime,
      ...(generation === undefined ? {} : { execution_generation: generation }) }, text, { authorityEpoch, onNotDelivered })
  })).then(async result => {
    // An empty result means control never ran. Confirm the conversation is idle
    // before allowing ordinary sends to use the original message for a new turn.
    if (result || active.has(id)) return result
    assertCurrent()
    const status = await readSessionLiveStatus(id, shortId(sessionId))
    assertCurrent()
    if (status === 'idle' && !active.has(id)) {
      throw new DashboardError('会话已空闲，追加尚未发送', 409, 'steer-turn-idle')
    }
  })
  const clear = () => { if (lane.tail === tail && externalSteers.get(key) === lane) externalSteers.delete(key) }
  const tail = steering.then(clear, clear)
  lane.tail = tail
  return steering
}

export function matchesProfileId(wireProfileId: unknown, scopeProfile: string): boolean {
  if (wireProfileId === undefined) return true
  if (typeof wireProfileId !== 'string') return false
  const trimmed = wireProfileId.trim()
  if (!trimmed) return false
  if (trimmed === scopeProfile) return true
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    const cleaned = trimmed.replace(/[\\/]+$/, '')
    if (!cleaned) return false
    const match = /(?:^|[\\/])profiles[\\/]([^/\\]+)$/.exec(cleaned)
    if (match && !match[1].startsWith('.')) return match[1] === scopeProfile
    return scopeProfile === 'default'
  }
  return false
}

export async function stopLocalDashboardTurn(id: string, run: Active, holdQueue?: boolean): Promise<boolean> {
  const ownsTurn = () => active.get(id) === run && !run.cancelled && run.detailsLoginCurrent?.() !== false
  if (run.submissionPending) {
    // A stop just after send can wait for this submission's receipt. Recheck ownership
    // before issuing any control; completion or a replacement may have won the race.
    try { await run.submissionPending }
    catch { return false }
  }
  if (!ownsTurn()) return false
  if (run.stopConfirmation) return run.stopConfirmation
  if (run.socket && run.runtime && run.admissionId) {
    // The canonical authority cancels this exact admission, including after it starts.
    // Older servers may refuse it. Never retry with a session-wide interrupt unless holdQueue is requested on a pinned generation.
    const admission = run.admissionId
    const socket = run.socket
    const cancel = async (
      link: DashboardSocket, runtime: string, generation?: number, _startedAt?: number, authorityEpoch = run.authorityEpoch
    ) => {
      if (!ownsTurn()) return
      const scope = options(id)
      const target = { ...scope, session_id: runtime, admission_id: admission }
      const pinnedGeneration = generation ?? run.executionGeneration
      const matchesSession = (value: unknown) => value === undefined || value === runtime || value === run.storedSessionId
      const matchesTarget = (reply: JsonRecord) => {
        // Admission events may name the mounted runtime; queue receipts may
        // name its stored conversation. Neither may name another session.
        const ref = obj(reply.ref)
        return matchesSession(reply.session_id) && matchesSession(ref.session_id) &&
          matchesProfileId(ref.profile_id, scope.profile) &&
          (reply.admission_id === undefined || reply.admission_id === admission) &&
          (reply.execution_generation === undefined || pinnedGeneration === undefined || reply.execution_generation === pinnedGeneration) &&
          (reply.authority_epoch === undefined || authorityEpoch === undefined || reply.authority_epoch === authorityEpoch)
      }
      let heldReply: JsonRecord | undefined
      if (holdQueue === true && run.submitted && pinnedGeneration !== undefined) {
        try {
          heldReply = await link.call('session.interrupt', {
            ...scope,
            session_id: runtime,
            execution_generation: pinnedGeneration,
            hold_queue: true
          })
          if (!heldReply) return
        } catch (error) {
          const fallbackToCancel = error instanceof DashboardError && (
            isUnsupportedRpcError(error) ||
            error.status === 4000 ||
            error.status === -32602 ||
            error.code === 'invalid_params' ||
            error.code === 'stale_generation'
          )
          if (!fallbackToCancel) throw error
          if (!ownsTurn()) return
        }
      }
      // A canonical session handle describes the session, not the outcome of
      // this admission. Read the original claim, never send a second mutation.
      const readReceipt = async () => {
        if (!ownsTurn()) return
        const read = link.call('prompt.receipt', target, 1500)
        const receipt = await (heldReply ? read.catch(() => undefined) : read)
        if (receipt && matchesTarget(receipt) && (!heldReply || receipt.admission_id === admission)) return receipt
      }
      let reply: JsonRecord | undefined
      if (heldReply) {
        if (!matchesTarget(heldReply)) return
        const handleOnly = heldReply.status === undefined && heldReply.outcome === undefined &&
          heldReply.stopped === undefined && heldReply.interrupted === undefined &&
          str(heldReply.execution_state) && heldReply.execution_generation === pinnedGeneration
        if (!handleOnly) return heldReply
        authorityEpoch ??= count(heldReply.authority_epoch)
        reply = await readReceipt()
      } else {
        reply = await link.call('prompt.cancel', target)
        if (!matchesTarget(reply)) return
      }
      // The owner can return its still-started admission while the interruption settles.
      for (const delay of [100, 250, 500, 1000]) {
        if (reply?.status !== 'started' || reply.admission_id !== admission || reply.stopped !== undefined) break
        await new Promise(resolve => setTimeout(resolve, delay))
        reply = await readReceipt()
      }
      return reply
    }
    const forwardedRunning = run.forwarded && (run.submitted || run.forwardedStarted)
    if (forwardedRunning && !run.storedSessionId) return false
    // The legacy relay's socket does not own the forwarded turn. Only a mounted
    // authority showing this exact running admission and generation can address it.
    const receipt = forwardedRunning
      ? withExternalTurn(id, run.storedSessionId!, 'stop', cancel, run)
      : cancel(socket, run.runtime, run.executionGeneration)
    const stopping = receipt.then(reply => {
      if (!reply || !ownsTurn() || !stopConfirmed(reply, admission)) return false
      run.cancelled = true
      socket.close()
      return true
    })
    run.stopConfirmation = stopping
    try { return await stopping }
    finally { run.stopConfirmation = undefined }
  }
  if (run.submitted) throw new DashboardError('无法确认能只停止本轮，未发送停止请求', 409, 'turn-stop-unpinned')
  if (run.dispatched) return false // dispatched, no authoritative target yet
  // Still in preflight: no prompt was dispatched, and send checks this flag before submission.
  run.cancelled = true
  run.socket?.close()
  return true
}

function matchesForceInterruptRun(
  run: Active,
  req: Pick<Extract<HermesRpcRequest, { op: 'forceInterruptSession' }>, 'botId' | 'sessionId' | 'sessionKey' | 'requestId'>
): boolean {
  if (run.cancelled) return false
  if (req.botId && run.botId && req.botId !== run.botId) return false
  if (req.sessionId || req.sessionKey) {
    const idMatch = Boolean(req.sessionId && (
      run.sourceSessionId === req.sessionId || run.storedSessionId === req.sessionId || run.runtime === req.sessionId
    ))
    const keyMatch = Boolean(req.sessionKey && (
      run.sourceSessionKey === req.sessionKey || run.storedSessionId === req.sessionKey
    ))
    return idMatch || keyMatch
  }
  if (req.requestId) return run.requestId === req.requestId
  return Boolean(req.botId && run.botId === req.botId)
}

function cleanupForceInterruptedRun(id: string, run: Active): void {
  run.cancelled = true
  run.pending.clear()
  run.approvalQueueIds.clear()
  run.approvalGenerations.clear()
  run.clarifies?.clear()
  run.clarifyGenerations?.clear()
  run.emit?.()
  run.socket?.close()
  if (active.get(id) === run) {
    active.delete(id)
  }
}

function interpretForceInterruptReply(reply: JsonRecord, hadActiveWork: boolean): HermesForceInterruptResult {
  if (reply.stopped === false || reply.interrupted === false || reply.status === 'not_interrupted') {
    const reason = str(reply.reason) || (reply.status === 'not_interrupted' ? 'not_interrupted' : undefined)
    return { stopped: false, ...(reason ? { reason } : {}) }
  }
  const execState = str(reply.execution_state)
  const isCanonicalHandle = Boolean(execState) &&
    (count(reply.revision) !== undefined || count(reply.execution_generation) !== undefined)
  if (isCanonicalHandle) {
    if ((execState === 'idle' || execState === 'terminal') && !hadActiveWork) {
      return { stopped: false, alreadyIdle: true, reason: 'already_idle' }
    }
    return { stopped: true }
  }
  const status = str(reply.status)
  if (status) {
    if (['interrupted', 'stopped', 'cancelled'].includes(status)) {
      return { stopped: true }
    }
    return { stopped: false, reason: str(reply.reason) || status }
  }
  if (reply.interrupted === true || reply.stopped === true) {
    return { stopped: true }
  }
  return { stopped: false, ...(str(reply.reason) ? { reason: str(reply.reason) } : {}) }
}

export async function forceInterruptDashboardSession(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'forceInterruptSession' }>
): Promise<HermesForceInterruptResult> {
  if (req.confirmed !== true) {
    throw new DashboardError('强制停止需要二次确认', 400)
  }
  const isCurrent = watchDashboardBinding(id)
  const sessionTarget = str(req.sessionId).trim() || str(req.sessionKey).trim()
  const run = active.get(id)
  const localRun = run && matchesForceInterruptRun(run, req) ? run : undefined

  if (localRun && !localRun.dispatched && !localRun.runtime) {
    cleanupForceInterruptedRun(id, localRun)
    return { stopped: true }
  }
  if ((!sessionTarget || sessionTarget.startsWith('draft_')) && !localRun) {
    return { stopped: false, alreadyIdle: true, reason: 'already_idle' }
  }

  return withStatusSocket(id, async link => {
    if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
    const scope = options(id)
    let activeRow: JsonRecord | undefined
    let activeListSupported = true
    try {
      const listing = await link.call('session.active_list', scope, 8_000)
      if (!Array.isArray(listing.sessions)) throw new DashboardError('Hermes 返回的会话运行状态格式无效', 502)
      activeRow = sessionTarget ? activeTurnRow(listing, sessionTarget) : undefined
      if (!activeRow && localRun) {
        activeRow = arr(listing.sessions).map(obj).find(row => {
          const rowSession = str(row.session_key) || str(row.id)
          const matchesLocal = (localRun.runtime && str(row.id) === localRun.runtime) ||
            (localRun.storedSessionId && rowSession === localRun.storedSessionId)
          return Boolean(matchesLocal && ['working', 'starting', 'waiting'].includes(str(row.status)))
        })
      }
    } catch (error) {
      if (!isUnsupportedRpcError(error)) throw error
      activeListSupported = false
    }
    if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)

    const hasLocalActive = Boolean(localRun && !localRun.cancelled)
    if (activeListSupported && !hasLocalActive && !activeRow) {
      return { stopped: false, alreadyIdle: true, reason: 'already_idle' }
    }

    let interruptSessionId = str(activeRow?.id) || localRun?.runtime ||
      (sessionTarget && !sessionTarget.startsWith('draft_') ? shortId(sessionTarget) : '')
    if (!interruptSessionId) {
      return { stopped: false, alreadyIdle: true, reason: 'already_idle' }
    }

    let executionGeneration = count(localRun?.executionGeneration) ?? count(activeRow?.execution_generation)
    const resumeTarget = (sessionTarget && !sessionTarget.startsWith('draft_') ? shortId(sessionTarget) : undefined) ||
      localRun?.storedSessionId || interruptSessionId

    const fetchResumeGeneration = async (): Promise<{ running?: boolean; generation?: number; runtime?: string } | undefined> => {
      try {
        return await withMountedStatusSession(link, scope, resumeTarget, mounted => ({
          running: typeof mounted.running === 'boolean' ? mounted.running : undefined,
          generation: count(mounted.execution_generation),
          runtime: str(mounted.session_id) || undefined
        }), undefined, 8_000)
      } catch (error) {
        if (isUnsupportedRpcError(error) || (error instanceof DashboardError && error.code === 'not_found')) {
          return undefined
        }
        throw error
      }
    }

    if (executionGeneration === undefined) {
      const resumed = await fetchResumeGeneration()
      if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
      if (resumed) {
        if (resumed.running === false && !hasLocalActive) {
          return { stopped: false, alreadyIdle: true, reason: 'already_idle' }
        }
        if (resumed.generation !== undefined) executionGeneration = resumed.generation
        if (resumed.runtime && !str(activeRow?.id) && !localRun?.runtime) {
          interruptSessionId = resumed.runtime
        }
      }
    }

    const callInterrupt = async (gen?: number): Promise<JsonRecord> => {
      const baseParams = { ...scope, session_id: interruptSessionId }
      const holdParams = req.holdQueue === true ? { hold_queue: true } : {}
      const isParamRejection = (error: unknown) => error instanceof DashboardError && (
        error.status === 4000 || error.status === -32602 || error.code === 'invalid_params'
      )
      if (gen === undefined) {
        if (req.holdQueue === true) {
          try {
            return await link.call('session.interrupt', { ...baseParams, ...holdParams })
          } catch (error) {
            if (isParamRejection(error)) return link.call('session.interrupt', baseParams)
            throw error
          }
        }
        return link.call('session.interrupt', baseParams)
      }
      try {
        return await link.call('session.interrupt', { ...baseParams, execution_generation: gen, ...holdParams })
      } catch (error) {
        if (isParamRejection(error)) {
          if (req.holdQueue === true) {
            try {
              return await link.call('session.interrupt', { ...baseParams, execution_generation: gen })
            } catch (genError) {
              if (isParamRejection(genError)) return link.call('session.interrupt', baseParams)
              throw genError
            }
          }
          return link.call('session.interrupt', baseParams)
        }
        throw error
      }
    }

    let reply: JsonRecord
    try {
      reply = await callInterrupt(executionGeneration)
    } catch (error) {
      if (error instanceof DashboardError && error.code === 'stale_generation') {
        const refreshed = await fetchResumeGeneration()
        if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
        if (refreshed?.running === false) {
          if (localRun && active.get(id) === localRun && !localRun.cancelled) {
            cleanupForceInterruptedRun(id, localRun)
          }
          return { stopped: false, alreadyIdle: true, reason: 'already_idle' }
        }
        if (refreshed?.generation !== undefined && refreshed.generation !== executionGeneration) {
          reply = await callInterrupt(refreshed.generation)
        } else {
          throw error
        }
      } else {
        throw error
      }
    }

    const outcome = interpretForceInterruptReply(reply, Boolean(hasLocalActive || activeRow))
    if (!outcome.stopped) {
      return outcome
    }
    if (isCurrent() && localRun && active.get(id) === localRun && !localRun.cancelled) {
      cleanupForceInterruptedRun(id, localRun)
    }
    return outcome
  })
}

function canReuseActiveRunSocket(
  run: Active | undefined,
  sessionId: string
): run is Active & { socket: DashboardSocket; runtime: string } {
  return Boolean(
    run &&
    !run.forwarded &&
    !run.cancelled &&
    run.detailsLoginCurrent?.() !== false &&
    run.socket?.isOpen &&
    run.runtime &&
    (run.storedSessionId === sessionId || run.sourceSessionId === sessionId)
  )
}

export async function replaceQueuedPrompt(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'replaceQueuedPrompt' }>
): Promise<HermesReplaceQueuedPromptResult> {
  const sessionId = shortId(req.sessionId)
  if (sessionId.startsWith('draft_')) throw new DashboardError('草稿会话没有服务端排队消息', 400)
  const admissionId = str(req.admissionId).trim()
  if (!admissionId || admissionId.length > 256) throw new DashboardError('排队消息标识无效', 400)
  const text = typeof req.text === 'string' ? req.text : ''
  if (!text.trim() || text.length > 200_000) throw new DashboardError('请输入有效的消息内容', 400)
  const submissionId = (typeof req.submissionId === 'string' && req.submissionId.trim())
    ? req.submissionId.trim()
    : randomUUID()
  const isCurrent = watchDashboardBinding(id)
  const scope = options(id)

  const callReplace = async (link: DashboardSocket, runtime: string): Promise<JsonRecord> => {
    try {
      return await link.call('prompt.replace_queued', {
        ...scope,
        session_id: runtime,
        admission_id: admissionId,
        submission_id: submissionId,
        text
      })
    } catch (error) {
      if (isUnsupportedRpcError(error) || (error instanceof DashboardError && error.code === 'unsupported_control')) {
        throw new DashboardError('当前网关版本不支持原地编辑排队消息', 501, 'replace-queued-unsupported')
      }
      if (error instanceof DashboardError && error.code === 'admission_started') {
        throw new DashboardError('该排队消息已经开始处理，无法再修改', 409, 'admission_started')
      }
      throw error
    }
  }

  const run = active.get(id)
  let reply: JsonRecord
  if (canReuseActiveRunSocket(run, sessionId)) {
    reply = await callReplace(run.socket, run.runtime)
  } else {
    reply = await withStatusSocket(id, async (link) => {
      if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
      return withMountedStatusSession(link, scope, sessionId, async mounted => {
        const runtime = str(mounted.session_id) || sessionId
        if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
        return callReplace(link, runtime)
      }, { defer_history: true }, 8_000)
    })
  }
  if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
  return {
    admissionId: str(reply.admission_id) || admissionId,
    status: str(reply.status) || 'queued',
    ...(str(obj(reply.ref).session_id) || str(reply.session_id)
      ? { sessionId: str(obj(reply.ref).session_id) || str(reply.session_id) }
      : {})
  }
}

export async function resumeSessionQueue(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'resumeSessionQueue' }>
): Promise<HermesResumeQueueResult> {
  const sessionId = shortId(req.sessionId)
  if (sessionId.startsWith('draft_')) return { resumed: true, supported: true }
  const isCurrent = watchDashboardBinding(id)
  const scope = options(id)

  const isSessionNotFound = (error: unknown): boolean =>
    error instanceof DashboardError && (
      error.code === 'not_found' ||
      error.code === 'session_not_found' ||
      (error.status === 4001 && (!error.code || error.code === 'not_found'))
    )
  const isResumeQueueUnsupported = (error: unknown): boolean =>
    error instanceof DashboardError && (
      error.code === 'unsupported_control' ||
      error.code === 'unsupported' ||
      (
        !isSessionNotFound(error) &&
        error.code !== 'profile_not_found' &&
        (error.status === 404 ? !error.code : isUnsupportedRpcError(error))
      )
    )

  const callResume = async (link: DashboardSocket, runtime: string): Promise<HermesResumeQueueResult> => {
    await link.call('prompt.resume_queue', { ...scope, session_id: runtime })
    return { resumed: true, supported: true }
  }

  const runResume = async (link: DashboardSocket, runtime: string): Promise<HermesResumeQueueResult> => {
    try {
      return await callResume(link, runtime)
    } catch (error) {
      if (isResumeQueueUnsupported(error)) {
        return { resumed: false, supported: false }
      }
      throw error
    }
  }

  const run = active.get(id)
  let result: HermesResumeQueueResult
  if (canReuseActiveRunSocket(run, sessionId)) {
    result = await runResume(run.socket, run.runtime)
  } else {
    result = await withStatusSocket(id, async (link) => {
      if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
      try {
        return await callResume(link, sessionId)
      } catch (error) {
        if (isSessionNotFound(error)) {
          return withMountedStatusSession(link, scope, sessionId, async mounted => {
            if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
            const runtime = str(mounted.session_id)
            if (!runtime) throw error
            return runResume(link, runtime)
          }, { defer_history: true }, 8_000)
        }
        if (isResumeQueueUnsupported(error)) {
          return { resumed: false, supported: false }
        }
        throw error
      }
    })
  }
  if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
  return result
}

export async function stopBackgroundProcess(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'stopBackgroundProcess' }>
): Promise<HermesStopBackgroundProcessResult> {
  const sessionId = shortId(req.sessionId)
  if (sessionId.startsWith('draft_')) throw new DashboardError('草稿会话没有运行中的后台脚本', 400)
  const processId = typeof req.processId === 'string' && req.processId.trim()
    ? req.processId.trim()
    : undefined
  if (processId && (processId.length > 256 || /[\x00-\x1f\x7f]/.test(processId))) {
    throw new DashboardError('后台脚本 ID 无效', 400)
  }
  const isCurrent = watchDashboardBinding(id)
  const scope = options(id)

  const interpretStopReply = (reply: JsonRecord): HermesStopBackgroundProcessResult => {
    const status = str(reply.status)
    if (status === 'error') {
      throw new DashboardError(str(reply.error) || '停止后台脚本失败', 500)
    }
    if (status === 'not_found') {
      return { stopped: false, status: 'not_found' }
    }
    if (status === 'killed' || status === 'already_exited') {
      return { stopped: true, status, killed: status === 'killed' ? 1 : 0 }
    }
    const killed = count(reply.killed)
    const delegations = count(reply.delegations)
    if (killed !== undefined) {
      return {
        stopped: killed > 0 || (delegations ?? 0) > 0,
        status: killed > 0 ? 'killed' : 'already_exited',
        killed,
        ...(delegations !== undefined ? { delegations } : {})
      }
    }
    return { stopped: reply.stopped !== false, ...(status ? { status } : {}) }
  }

  const executeStop = async (link: DashboardSocket, runtime: string): Promise<HermesStopBackgroundProcessResult> => {
    if (processId) {
      try {
        const killReply = await link.call('process.kill', {
          ...scope,
          session_id: runtime,
          process_id: processId
        })
        return interpretStopReply(killReply)
      } catch (killError) {
        if (killError instanceof DashboardError && killError.code === 'process_not_found') {
          return { stopped: false, status: 'not_found' }
        }
        if (isUnsupportedRpcError(killError) || (killError instanceof DashboardError && killError.code === 'unsupported_control')) {
          throw new DashboardError('当前 Hermes 网关版本不支持停止后台脚本', 501, 'process-stop-unsupported')
        }
        throw killError
      }
    }
    try {
      const reply = await link.call('process.stop', {
        ...scope,
        session_id: runtime
      })
      return interpretStopReply(reply)
    } catch (error) {
      if (isUnsupportedRpcError(error) || (error instanceof DashboardError && error.code === 'unsupported_control')) {
        throw new DashboardError('当前 Hermes 网关版本不支持停止后台脚本', 501, 'process-stop-unsupported')
      }
      throw error
    }
  }

  const run = active.get(id)
  let result: HermesStopBackgroundProcessResult
  if (canReuseActiveRunSocket(run, sessionId)) {
    result = await executeStop(run.socket, run.runtime)
  } else {
    result = await withStatusSocket(id, async (link) => {
      if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
      try {
        return await executeStop(link, sessionId)
      } catch (error) {
        if (!(error instanceof DashboardError) || error.code !== 'not_found') throw error
        return withMountedStatusSession(link, scope, sessionId, async mounted => {
          if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
          const runtime = str(mounted.session_id)
          if (!runtime) throw error
          return executeStop(link, runtime)
        }, { defer_history: true }, 8_000)
      }
    })
  }
  if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
  return result
}
