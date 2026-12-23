import { randomUUID } from 'node:crypto'
import { visibleHermesReplyText } from '@shared/hermesChatVisibility'
import type { HermesChatRpcRequest, MuseToolCallView } from '@shared/ipc'
import { loadAccountProxyUrl } from '../accountProxy'
import { DashboardError, type DashboardSocket, type JsonRecord, sanitizeErrorDetail } from './hermesDashboard'
import {
  account,
  arr,
  assertLoginActive,
  count,
  isUnsupportedRpcError,
  obj,
  openFreshSendSocket,
  registerDashboardCleanupHook,
  shortId,
  str,
  watchDashboardBinding
} from './hermesDashboardCore'
import {
  assertAccountRevisionCurrent,
  createSession,
  currentAccountRevision,
  fetchHermesUrl,
  requireAccount,
  type HermesConnection
} from './hermesClientTransport'
import {
  HermesApiError,
  buildHermesUserContent,
  hermesReasoningItem,
  splitHermesReasoning
} from './hermesTranscriptMapper'
import {
  streamNativeSessionTurn,
  streamOpenAICompatTurn,
  type HermesSendResult,
  type HermesStreamCallbacks
} from './hermesClientStream'
import { credentialOwner, getHermesAccountMetadata } from './hermesStore'

export type SideChatSendRequest = Extract<HermesChatRpcRequest, { op: 'sideChatSend' }>

export interface SideChatStreamDelta {
  messageId: string
  sessionId?: string
  text: string
  done: boolean
  tools?: MuseToolCallView[]
}

export interface SideChatSendResult {
  messageId: string
  sessionId?: string
  text: string
  tools?: MuseToolCallView[]
}

type SideRun =
  | {
      kind: 'dashboard'
      accountId: string
      owner: string
      cancelled: boolean
      socket?: DashboardSocket
      scope: { profile: string }
      runtime?: string
      admissionId?: string
    }
  | {
      kind: 'api-key'
      accountId: string
      cancelled: boolean
      controller: AbortController
    }

const sideRuns = new Map<string, SideRun>()
const SIDE_CHAT_IDLE_TIMEOUT_MS = 5 * 60_000

function streamOffset(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function dedupeSealedFinishText(sealedText: string[], finishText: string, liveText: string): string {
  if (!finishText || sealedText.length === 0) return finishText
  if (!liveText && sealedText.at(-1) === finishText) return ''
  const trimmedFinish = finishText.trimStart()
  for (const sep of ['\n\n', '\n', '']) {
    const prefix = sealedText.map((part) => part.trim()).filter(Boolean).join(sep)
    if (!prefix) continue
    if (trimmedFinish === prefix) return ''
    if (trimmedFinish.startsWith(prefix)) {
      const rest = trimmedFinish.slice(prefix.length)
      if (!rest || /^\s/.test(rest)) return rest.replace(/^\n+/, '')
    }
  }
  const joined = sealedText.join('\n\n')
  if (finishText === joined) return ''
  if (finishText.startsWith(joined)) {
    const rest = finishText.slice(joined.length)
    if (!rest || /^\s/.test(rest)) return rest.replace(/^\n+/, '')
  }
  return finishText
}

function matchesSideSession(
  params: JsonRecord,
  payload: JsonRecord,
  runtime: string,
  storedSessionId: string
): boolean {
  const candidates = [
    str(params.session_id),
    str(params.stored_session_id),
    str(payload.session_id),
    str(payload.stored_session_id)
  ].filter(Boolean)
  if (!candidates.length) return true
  return candidates.some((id) => id === runtime || id === storedSessionId)
}

function abortDashboardSideRun(run: Extract<SideRun, { kind: 'dashboard' }>): Promise<void> {
  run.cancelled = true
  const link = run.socket
  if (link && link.isOpen !== false && run.runtime) {
    const cancelTarget: Record<string, unknown> = {
      ...run.scope,
      session_id: run.runtime,
      ...(run.admissionId ? { admission_id: run.admissionId } : {})
    }
    return link.call('prompt.cancel', cancelTarget, 4_000)
      .catch(() => undefined)
      .finally(() => {
        try {
          link.close()
        } catch {
          /* ignore close error */
        }
      })
      .then(() => undefined)
  }
  try {
    link?.close()
  } catch {
    /* ignore close error */
  }
  return Promise.resolve()
}

export function cancelSideChatRunsForAccount(accountId?: string, owner?: string): void {
  for (const [requestId, run] of sideRuns) {
    const matches =
      !accountId ||
      accountId === '*' ||
      run.accountId === accountId ||
      (run.kind === 'dashboard' && (run.owner === accountId || (owner !== undefined && run.owner === owner)))
    if (!matches) continue
    sideRuns.delete(requestId)
    if (run.kind === 'dashboard') {
      void abortDashboardSideRun(run)
    } else {
      run.cancelled = true
      run.controller.abort(new DOMException('已停止回复', 'AbortError'))
    }
  }
}

registerDashboardCleanupHook((id, owner) => {
  cancelSideChatRunsForAccount(id, owner)
})

export async function stopSideChatRun(accountId: string, requestId: string): Promise<{ stopped: boolean }> {
  const run = sideRuns.get(requestId)
  if (!run || run.accountId !== accountId) {
    return { stopped: false }
  }
  sideRuns.delete(requestId)
  if (run.kind === 'dashboard') {
    await abortDashboardSideRun(run)
  } else {
    run.cancelled = true
    run.controller.abort(new DOMException('已停止回复', 'AbortError'))
  }
  return { stopped: true }
}

async function sendDashboardSideChat(
  req: SideChatSendRequest,
  onDelta: (delta: SideChatStreamDelta) => void
): Promise<SideChatSendResult> {
  const id = req.accountId
  const initialAccount = account(id)
  const scope = { profile: initialAccount.dashboardProfile || 'default' }
  const owner = initialAccount.dashboardGroup || credentialOwner(id)

  const run: Extract<SideRun, { kind: 'dashboard' }> = {
    kind: 'dashboard',
    accountId: id,
    owner,
    cancelled: false,
    scope
  }
  sideRuns.set(req.requestId, run)

  let link: DashboardSocket | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let textPublishTimer: ReturnType<typeof setTimeout> | undefined
  let stopFrames: (() => void) | undefined

  try {
    link = run.socket = await openFreshSendSocket(id)
    if (run.cancelled) throw new DashboardError('已停止回复', 0, 'aborted')

    const currentLogin = watchDashboardBinding(id)
    const alive = () => !run.cancelled && currentLogin() && sideRuns.get(req.requestId) === run
    const activeOwner = credentialOwner(id)
    run.owner = activeOwner
    assertLoginActive(activeOwner)
    if (!alive()) throw new DashboardError('已停止回复', 0, 'aborted')

    const storedTarget = req.sessionId ? shortId(req.sessionId) : undefined
    const mountResponse = storedTarget
      ? await link.call('session.resume', { ...scope, session_id: storedTarget, omit_messages: true })
      : await link.call('session.create', {
          ...scope,
          source: 'gui',
          title: req.title || '侧边追问',
          follow_profile_config: true
        })

    const runtime = str(mountResponse.session_id)
    const canonical = Boolean(str(mountResponse.subscription_id))
    const storedSessionId = str(mountResponse.stored_session_id) || str(mountResponse.session_key) || storedTarget || ''
    const createdSessionId = !storedTarget && storedSessionId ? storedSessionId : undefined
    if (run.cancelled) throw new DashboardError('已停止回复', 0, 'aborted', createdSessionId)
    if (!currentLogin()) throw new DashboardError('Hermes 登录已更改，消息尚未发送', 409, undefined, createdSessionId)
    if (!runtime || !storedSessionId) {
      throw new DashboardError('Hermes Dashboard 没有返回可用的会话 ID', 502)
    }
    if (mountResponse.running === true || mountResponse.inflight) {
      throw new DashboardError('当前侧边对话上一轮仍在运行，请稍候重试', 409, 'session-busy', storedSessionId)
    }
    run.runtime = runtime

    const messageId = randomUUID()
    let text = ''
    const sealedText: string[] = []
    let segment: number | undefined
    let lastSealedSegment: number | undefined
    let wireOffset = 0
    let hasReasoning = false
    const tools = new Map<string, MuseToolCallView>()
    let toolVersion = 0
    let lastPublished = { text: '', toolVersion: 0, hasReasoning: false }
    let lastPublishedAt = 0
    let accepted = false
    let admissionId = ''
    let executionGeneration: number | undefined = count(mountResponse.execution_generation)
    let finalFrame: JsonRecord | undefined
    let sessionError: DashboardError | undefined
    const earlyFrames: JsonRecord[] = []

    const publish = (raw: string, done: boolean): SideChatSendResult | undefined => {
      if (textPublishTimer) {
        clearTimeout(textPublishTimer)
        textPublishTimer = undefined
      }
      const parts = splitHermesReasoning(raw)
      if (parts.reasoning) hasReasoning = true
      const assembled = [...sealedText, parts.text].filter(Boolean).join('\n\n')
      const replyText = visibleHermesReplyText(assembled, !done)
      if (!done && replyText === lastPublished.text && toolVersion === lastPublished.toolVersion && hasReasoning === lastPublished.hasReasoning) {
        return undefined
      }
      lastPublished = { text: replyText, toolVersion, hasReasoning }
      lastPublishedAt = performance.now()
      const activity = [...tools.values()]
      if (hasReasoning) activity.unshift(hermesReasoningItem(`${messageId}-reasoning`, undefined, done))
      const payload: SideChatStreamDelta = {
        messageId,
        sessionId: storedSessionId,
        text: replyText,
        done,
        ...(activity.length ? { tools: activity } : {})
      }
      if (alive() || done) {
        onDelta(payload)
      }
      return {
        messageId,
        sessionId: storedSessionId,
        text: replyText,
        ...(activity.length ? { tools: activity } : {})
      }
    }

    const flushText = () => {
      if (alive()) publish(text, false)
    }

    const schedulePublish = () => {
      const wait = 40 - (performance.now() - lastPublishedAt)
      if (!lastPublished.text || wait <= 0) flushText()
      else textPublishTimer ??= setTimeout(flushText, Math.ceil(wait))
    }

    let receiveFrame!: (frame: JsonRecord) => void
    const completed = new Promise<JsonRecord>((resolve, reject) => {
      const resetIdleTimer = () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(
          () => reject(new DashboardError('侧边追问等待回复超时，请重试', 408, undefined, storedSessionId)),
          SIDE_CHAT_IDLE_TIMEOUT_MS
        )
      }
      resetIdleTimer()

      link!.onClose(() => {
        reject(new DashboardError(
          run.cancelled ? '已停止回复' : 'Hermes 连接中断，请重试',
          0,
          run.cancelled ? 'aborted' : undefined,
          storedSessionId
        ))
      })

      receiveFrame = (frame: JsonRecord) => {
        const params = obj(frame.params)
        const payload = obj(params.payload)
        const frameAdmission = str(params.admission_id)
        if (admissionId && frameAdmission && frameAdmission !== admissionId) return
        if (!matchesSideSession(params, payload, runtime, storedSessionId)) return
        resetIdleTimer()

        if (typeof frame.id === 'string') {
          // Side chat is lightweight and does not open approval/clarify modals; fail closed cleanly.
          link!.reply(frame.id)
          return
        }
        if (frame.method !== 'event') return
        const eventType = str(params.type)
        if (eventType !== 'session.info' && (!admissionId || frameAdmission === admissionId)) {
          executionGeneration ??= count(params.execution_generation) ?? count(payload.execution_generation)
        }
        if (canonical && eventType === 'approval.request') {
          const promptId = str(payload.prompt_id)
          const generation = count(payload.execution_generation) ?? executionGeneration
          if (promptId && generation !== undefined && link!.isOpen) {
            const choices = arr(payload.choices).map(str)
            const denyChoice = choices.includes('deny') ? 'deny' : (choices.includes('reject') ? 'reject' : 'deny')
            void link!.call('approval.respond', {
              ...scope,
              session_id: runtime,
              execution_generation: generation,
              prompt_id: promptId,
              choice: denyChoice
            }, 4_000).catch(() => undefined)
          }
          return
        }
        if (canonical && eventType === 'clarify.request') {
          const promptId = str(payload.prompt_id)
          const generation = count(payload.execution_generation) ?? executionGeneration
          if (promptId && generation !== undefined && link!.isOpen) {
            void link!.call('clarify.respond', {
              ...scope,
              session_id: runtime,
              execution_generation: generation,
              prompt_id: promptId,
              answer: ''
            }, 4_000).catch(() => undefined)
          }
          return
        }
        if (eventType === 'error') {
          const errCode = str(obj(payload.error_surface).code) || str(payload.code) || undefined
          const rawMsg = sanitizeErrorDetail(str(payload.message) || str(payload.error) || str(payload.code))
          const errorObj = new DashboardError(
            rawMsg ? `Hermes 会话错误（${rawMsg}）` : 'Hermes 会话发生错误，请重试',
            0,
            errCode,
            storedSessionId
          )
          sessionError = errorObj
          if (accepted) reject(errorObj)
          return
        }
        if (eventType === 'message.interim') {
          const ended = typeof payload.segment === 'number' ? payload.segment : segment
          if (ended !== undefined && ((lastSealedSegment !== undefined && ended <= lastSealedSegment) || (segment !== undefined && ended < segment))) {
            return
          }
          const visible = str(payload.text)
            ? splitHermesReasoning(str(payload.text)).text
            : splitHermesReasoning(text).text
          if (visible.trim()) sealedText.push(visible)
          lastSealedSegment = ended
          text = ''
          wireOffset = 0
          if (accepted) publish(text, false)
        } else if (eventType === 'message.delta') {
          if (payload.text === null) {
            const visible = splitHermesReasoning(text).text.trimEnd()
            if (visible.trim()) sealedText.push(visible)
            text = ''
            wireOffset = 0
            if (accepted) publish(text, false)
            return
          }
          if (typeof payload.text !== 'string' || !payload.text) return
          if (typeof payload.segment === 'number') {
            if (lastSealedSegment !== undefined && payload.segment <= lastSealedSegment) return
            if (segment !== undefined && payload.segment < segment) return
            if (segment !== payload.segment) {
              if (splitHermesReasoning(text).reasoning) hasReasoning = true
              segment = payload.segment
              text = ''
              wireOffset = 0
            }
          }
          const offset = streamOffset(payload.offset) ?? wireOffset
          const chunk = payload.text.slice(Math.max(0, wireOffset - offset))
          if (!chunk) return
          wireOffset += chunk.length
          text += chunk
          if (accepted) schedulePublish()
        } else if (eventType === 'reasoning.delta' || eventType === 'reasoning.available' || eventType === 'thinking.delta') {
          if (str(payload.text)) {
            hasReasoning = true
            if (accepted) publish(text, false)
          }
        } else if (eventType === 'tool.start' || eventType === 'tool.complete') {
          const toolId = str(payload.tool_id) || str(payload.tool_call_id)
          if (toolId && (tools.has(toolId) || tools.size < 100)) {
            const previous = tools.get(toolId)
            const name = str(payload.name) || str(payload.tool_name) || previous?.name || '工具'
            const toolResult = obj(payload.result)
            const status = eventType === 'tool.complete'
              ? (payload.is_error === true || payload.error || payload.ok === false || toolResult.error || toolResult.success === false ? 'errored' : 'completed')
              : previous?.status || 'running'
            tools.set(toolId, { id: toolId, name, status })
            toolVersion += 1
            if (accepted) publish(text, false)
          }
        } else if (eventType === 'message.complete') {
          finalFrame = payload
          if (accepted) resolve(payload)
        }
      }

      stopFrames = link!.onFrame((frame) => {
        if (accepted) receiveFrame(frame)
        else if (earlyFrames.length < 512) earlyFrames.push(frame)
      })
    })
    void completed.catch(() => undefined)

    heartbeat = setInterval(() => {
      void link!.call('gateway.ping', {}, 10_000).catch((error) => {
        if (isUnsupportedRpcError(error)) {
          if (heartbeat) {
            clearInterval(heartbeat)
            heartbeat = undefined
          }
          return
        }
        link?.close()
      })
    }, 20_000)

    assertLoginActive(activeOwner)
    let submission: JsonRecord
    try {
      submission = await link.call('prompt.submit', {
        ...scope,
        session_id: runtime,
        text: req.text,
        queued: true,
        ...(canonical ? { submission_id: messageId } : {})
      })
    } catch (error) {
      if (error instanceof DashboardError && createdSessionId && !error.sessionId) {
        throw new DashboardError(error.message, error.status, error.code, createdSessionId, error.meta, error.socketTokenExpired)
      }
      throw error
    }
    const status = str(submission.status)
    admissionId = str(submission.admission_id)
    executionGeneration ??= count(submission.execution_generation)
    run.admissionId = admissionId || undefined
    if (!['streaming', 'started', 'queued', 'terminal'].includes(status)) {
      throw new DashboardError('Hermes 未接收消息，请检查会话状态', 0, undefined, storedSessionId)
    }
    accepted = true
    for (const frame of earlyFrames) receiveFrame(frame)
    earlyFrames.length = 0

    if (run.cancelled) throw new DashboardError('已停止回复', 0, 'aborted', storedSessionId)
    if (sessionError && !finalFrame) throw sessionError

    const endFrame = finalFrame ?? (status === 'terminal' ? {} : await completed)
    if (run.cancelled) throw new DashboardError('已停止回复', 0, 'aborted', storedSessionId)

    if (str(endFrame.reasoning)) hasReasoning = true

    if (endFrame.status === 'error') {
      const rawErr = sanitizeErrorDetail(str(endFrame.error) || str(endFrame.message) || str(endFrame.reason))
      throw new DashboardError(rawErr ? `Hermes 未完成回复（${rawErr}）` : 'Hermes 未完成回复，请重试', 0, undefined, storedSessionId)
    }

    if (endFrame.status === 'interrupted' || endFrame.outcome === 'cancelled') {
      const partialRaw = str(endFrame.text) || text
      const partialParts = splitHermesReasoning(partialRaw)
      if (partialParts.reasoning) hasReasoning = true
      const cleanPartial = str(endFrame.text) ? partialParts.text : text
      const cleanLive = splitHermesReasoning(text).text
      const dedupedPartial = dedupeSealedFinishText(sealedText, cleanPartial, cleanLive)
      if (dedupedPartial.trim() || sealedText.length > 0 || textPublishTimer) {
        publish(dedupedPartial, false)
      }
      throw new DashboardError('已停止回复', 0, 'aborted', storedSessionId)
    }

    const rawFinish = str(endFrame.text) || text
    const finishParts = splitHermesReasoning(rawFinish)
    if (finishParts.reasoning) hasReasoning = true
    const cleanFinish = str(endFrame.text) ? finishParts.text : text
    const cleanLive = splitHermesReasoning(text).text
    const finalRaw = dedupeSealedFinishText(sealedText, cleanFinish, cleanLive)
    const result = publish(finalRaw, true) ?? {
      messageId,
      sessionId: storedSessionId,
      text: visibleHermesReplyText([...sealedText, splitHermesReasoning(finalRaw).text].filter(Boolean).join('\n\n'), false)
    }
    return result
  } finally {
    if (sideRuns.get(req.requestId) === run) sideRuns.delete(req.requestId)
    if (timer) clearTimeout(timer)
    if (heartbeat) clearInterval(heartbeat)
    if (textPublishTimer) clearTimeout(textPublishTimer)
    stopFrames?.()
    try {
      link?.close()
    } catch {
      /* ignore close error */
    }
  }
}

async function sendApiKeySideChat(
  req: SideChatSendRequest,
  onDelta: (delta: SideChatStreamDelta) => void
): Promise<SideChatSendResult> {
  const revision = currentAccountRevision(req.accountId)
  const isRevisionCurrent = () => revision === undefined || currentAccountRevision(req.accountId) === revision
  const acc = await requireAccount(req.accountId)
  assertAccountRevisionCurrent(req.accountId, revision)

  const userContent = buildHermesUserContent(req.text)
  const controller = new AbortController()
  const signal = controller.signal
  const run: Extract<SideRun, { kind: 'api-key' }> = {
    kind: 'api-key',
    accountId: req.accountId,
    cancelled: false,
    controller
  }
  sideRuns.set(req.requestId, run)

  const connection: HermesConnection = {
    accountId: req.accountId,
    baseUrl: acc.baseUrl,
    apiKey: acc.apiKey
  }

  const callbacks: HermesStreamCallbacks = {
    onDelta: (payload) => {
      if (!isRevisionCurrent() || run.cancelled) return
      onDelta({
        messageId: payload.messageId,
        sessionId: payload.sessionId,
        text: payload.text,
        done: payload.done,
        ...(payload.tools?.length ? { tools: payload.tools } : {})
      })
    }
  }

  try {
    const proxyUrl = await loadAccountProxyUrl(req.accountId)
    assertAccountRevisionCurrent(req.accountId, revision)
    connection.fetchImpl = (url, init) => fetchHermesUrl(proxyUrl, String(url), init)
    signal.throwIfAborted()

    const model = req.model?.trim() || acc.model
    const sessionKey = `hermes-side:${req.accountId}:${req.sessionId || req.requestId}`
    const sessionOptions = { title: req.title || '侧边追问', model, signal }

    let sessionId = req.sessionId?.trim() || undefined
    let createdSessionId: string | undefined
    let useLegacyOpenAI = false
    if (!sessionId) {
      try {
        const created = await createSession(connection, sessionOptions)
        assertAccountRevisionCurrent(req.accountId, revision)
        sessionId = created.id
        createdSessionId = created.id
      } catch (error) {
        if (error instanceof HermesApiError && [404, 405, 501, 503].includes(error.status)) {
          useLegacyOpenAI = true
        } else {
          throw error
        }
      }
    }

    let result: HermesSendResult
    const streamOptions = { ...connection, sessionKey, userContent, model, controller, callbacks }
    try {
      if (!useLegacyOpenAI && sessionId) {
        try {
          result = await streamNativeSessionTurn({ ...streamOptions, sessionId })
        } catch (error) {
          assertAccountRevisionCurrent(req.accountId, revision)
          if (error instanceof HermesApiError && error.code === 'session_not_found') {
            const recreated = await createSession(connection, sessionOptions)
            assertAccountRevisionCurrent(req.accountId, revision)
            sessionId = recreated.id
            createdSessionId = recreated.id
            result = await streamNativeSessionTurn({ ...streamOptions, sessionId: recreated.id })
          } else if (error instanceof HermesApiError && [404, 405, 501].includes(error.status)) {
            result = await streamOpenAICompatTurn({ ...streamOptions, sessionId })
          } else {
            throw error
          }
        }
      } else {
        result = await streamOpenAICompatTurn({ ...streamOptions, sessionId })
      }
    } catch (error) {
      if (createdSessionId && error instanceof Error) {
        (error as Error & { sessionId?: string }).sessionId ??= createdSessionId
      }
      throw error
    }

    assertAccountRevisionCurrent(req.accountId, revision)
    return {
      messageId: result.messageId,
      sessionId: result.sessionId ?? sessionId,
      text: result.text,
      ...(result.tools?.length ? { tools: result.tools } : {})
    }
  } finally {
    if (sideRuns.get(req.requestId) === run) sideRuns.delete(req.requestId)
  }
}

export async function sendSideChatMessage(
  req: SideChatSendRequest,
  onDelta: (delta: SideChatStreamDelta) => void
): Promise<SideChatSendResult> {
  const dashboard = getHermesAccountMetadata(req.accountId)?.authMode === 'dashboard'
  return dashboard
    ? sendDashboardSideChat(req, onDelta)
    : sendApiKeySideChat(req, onDelta)
}
