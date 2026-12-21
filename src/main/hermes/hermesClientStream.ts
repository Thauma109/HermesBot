import { randomUUID } from 'node:crypto'
import { sameHermesApprovalScope } from '@shared/hermesApprovals'
import { isHermesSilenceMarker, visibleHermesReplyText } from '@shared/hermesChatVisibility'
import type {
  HermesApprovalScope,
  HermesApprovalView,
  HermesPendingApprovals,
  MuseMediaPartView,
  MuseToolCallView
} from '@shared/ipc'
import { loadAccountProxyUrl } from '../accountProxy'
import { DashboardError, MAX_DASHBOARD_JSON_BYTES, readBoundedText } from './hermesDashboard'
import {
  assertAccountRevisionCurrent,
  buildAuthHeaders,
  createSession,
  currentAccountRevision,
  fetchForAccount,
  fetchHermesUrl,
  hermesJsonRequest,
  readErrorMessage,
  requireAccount,
  type HermesConnection
} from './hermesClientTransport'
import {
  buildHermesUserContent,
  contentToText,
  extractInlineDataUrlImages,
  HermesApiError,
  mapApprovalDecisionToHermesChoice,
  mapHermesChoicesToDecisions,
  SseParser,
  type HermesAttachmentInput,
  type ParsedSseFrame
} from './hermesTranscriptMapper'

interface HermesApprovalRecord {
  approval: HermesApprovalView
  runId: string
  requestId?: string
}

interface ActiveRunState {
  connection: HermesConnection
  controller: AbortController
  callbacks: HermesStreamCallbacks
  requestId?: string
  approvalScope?: HermesApprovalScope
  runId?: string
  sessionId?: string
  dispatched: boolean
  responseReceived?: boolean
  isOpenAICompat?: boolean
  stopRequested?: boolean
  stopConfirmed?: boolean
  stopping?: Promise<void>
  approvals: Map<string, HermesApprovalRecord>
  decisions: Map<string, 'pending' | 'resolved'>
}

const activeRuns = new Map<string, ActiveRunState>()

// ---------------- Approvals & Run Control ----------------

export function listHermesApprovals(accountId: string): HermesApprovalView[] {
  const run = activeRuns.get(accountId)
  return run ? Array.from(run.approvals.values(), (item) => item.approval) : []
}

export function listScopedHermesApprovals(accountId: string, scope: HermesApprovalScope): HermesPendingApprovals {
  const run = activeRuns.get(accountId)
  if (!run?.requestId || !sameHermesApprovalScope(run.approvalScope, scope) || run.stopRequested) return { pending: [] }
  return { requestId: run.requestId, pending: listHermesApprovals(accountId) }
}

export async function decideHermesApproval(
  accountId: string,
  approvalId: string,
  decision: 'allow_once' | 'allow_session' | 'allow_always' | 'deny' | 'deny_always',
  scope?: HermesApprovalScope,
  requestId?: string
): Promise<void> {
  const run = activeRuns.get(accountId)
  if (scope && (!run?.requestId || run.requestId !== requestId || !sameHermesApprovalScope(run.approvalScope, scope))) {
    throw new HermesApiError('此审批已结束或不属于当前会话', 409)
  }
  const entry = run && Array.from(run.approvals).find(([, item]) => item.approval.id === approvalId)
  if (!run || !entry || run.stopRequested) {
    throw new HermesApiError('未找到对应的 Hermes 运行任务（审批可能已过期）', 409)
  }
  const [key, target] = entry
  if (run.decisions.has(key)) {
    throw new HermesApiError('Hermes 审批正在处理', 409, 'approval_in_progress')
  }
  run.decisions.set(key, 'pending')
  const choice = mapApprovalDecisionToHermesChoice(decision)
  try {
    await hermesJsonRequest({
      ...run.connection,
      method: 'POST',
      path: `/v1/runs/${encodeURIComponent(target.runId)}/approval`,
      body: { choice, ...(target.requestId ? { request_id: target.requestId } : {}) },
      timeoutMs: 12_000
    })
  } catch (error) {
    run.decisions.delete(key)
    throw error
  }
  run.decisions.set(key, 'resolved')
  run.approvals.delete(key)
  if (activeRuns.get(accountId) === run) run.callbacks.onApprovals?.(listHermesApprovals(accountId))
}

export async function stopHermesRun(accountId: string, requestId?: string): Promise<void> {
  const run = activeRuns.get(accountId)
  if (!run || (requestId && requestId !== run.requestId)) {
    if (requestId) throw new HermesApiError('原回复已不在运行，停止未确认', 409, 'stop_unconfirmed')
    return
  }
  if (run.stopConfirmed) return
  if (run.stopping) return run.stopping
  const runId = run.runId
  if (!runId) {
    if (run.dispatched && run.responseReceived && !run.isOpenAICompat) {
      throw new HermesApiError('Hermes 未提供运行 ID，无法确认远端已停止', 409, 'stop_unconfirmed')
    }
    run.stopConfirmed = true
    run.controller.abort()
    return
  }
  run.stopRequested = true
  run.stopping = (async () => {
    const result = await hermesJsonRequest<{ status?: string; run_id?: string; stopped?: boolean } | null>({
      ...run.connection,
      method: 'POST',
      path: `/v1/runs/${encodeURIComponent(runId)}/stop`,
      body: {},
      timeoutMs: 5_000
    })
    // The API returns the existing status when the run finished before Stop arrived.
    if (result?.status === 'completed' || result?.status === 'failed') {
      throw new HermesApiError('原回复已结束，停止未执行', 409, 'stop_unconfirmed')
    }
    const confirmed = result?.stopped === true ||
      ['stopping', 'stopped', 'cancelled', 'interrupted'].includes(result?.status ?? '')
    if (!confirmed || result?.stopped === false || (result?.run_id && result.run_id !== runId)) {
      throw new HermesApiError('Hermes 未确认停止请求', 502, 'stop_unconfirmed')
    }
    run.stopConfirmed = true
    run.controller.abort()
  })()
  try {
    await run.stopping
  } catch (error) {
    run.stopRequested = false
    throw error
  } finally {
    run.stopping = undefined
  }
}

export function cancelAllHermesRuns(accountId: string): void {
  if (accountId === '*') {
    for (const [, run] of activeRuns) run.controller.abort()
    activeRuns.clear()
    return
  }
  const run = activeRuns.get(accountId)
  if (run) {
    run.controller.abort()
    activeRuns.delete(accountId)
  }
}

// ---------------- Streaming Chat (Native Session SSE + OpenAI Fallback) ----------------

export interface HermesStreamCallbacks {
  onSessionDetails?: (sessionId: string, details: import('@shared/ipc').HermesSessionDetails) => void
  onAccepted?: (sessionId?: string) => void
  onDelta: (payload: {
    messageId: string
    replacesMessageId?: string
    sessionId?: string
    text: string
    tools?: MuseToolCallView[]
    media?: MuseMediaPartView[]
    done: boolean
  }) => void
  onActivity?: (activity: {
    code: string
    text?: string
    emoji?: string
    subagents?: number
    subagentList?: import('@shared/ipc').HermesSubagentView[]
    busy: boolean
  }, sessionId?: string) => void
  onApprovals?: (pending: HermesApprovalView[], sessionId?: string) => void
}

export interface HermesSendResult {
  queued?: boolean
  forwarded?: true
  silent?: boolean
  warning?: string
  messageId: string
  replacesMessageId?: string
  sessionId?: string
  text: string
  tools?: MuseToolCallView[]
  media?: MuseMediaPartView[]
}

const STREAM_CONNECT_TIMEOUT_MS = 30_000
const STREAM_IDLE_TIMEOUT_MS = 180_000
const STREAM_ERROR_READ_TIMEOUT_MS = 15_000
const MAX_STREAM_TEXT_CHARS = 2 * 1024 * 1024
const MAX_STREAM_TOOLS = 500

async function readWithTimeout<T>(
  work: Promise<T>,
  signal: AbortSignal,
  res: Response,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  signal.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancelBody = () => {
    void res.body?.cancel?.().catch(() => undefined)
  }
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      cancelBody()
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      cancelBody()
      reject(new HermesApiError(timeoutMessage, 408, 'timeout'))
    }, timeoutMs)
    timer.unref?.()
    work.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
    )
  })
}

async function fetchStreamWithConnectTimeout(
  url: string,
  accountId: string,
  init: RequestInit,
  controller: AbortController,
  fetchImpl?: typeof fetch
): Promise<Response> {
  const connectTimeout = setTimeout(() => {
    controller.abort(new DOMException('Hermes connect timeout', 'TimeoutError'))
  }, STREAM_CONNECT_TIMEOUT_MS)
  connectTimeout.unref?.()
  try {
    return await fetchForAccount(accountId, url, init, fetchImpl)
  } catch (error) {
    const reason = controller.signal.reason
    if (
      (error instanceof Error && error.name === 'TimeoutError') ||
      (controller.signal.aborted && reason instanceof Error && reason.name === 'TimeoutError')
    ) {
      throw new HermesApiError('连接 Hermes 流式接口超时，请重试', 408, 'timeout')
    }
    throw error
  } finally {
    clearTimeout(connectTimeout)
  }
}

async function readHermesStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  handle: (frame: ParsedSseFrame) => boolean,
  options?: { isIdlePaused?: () => boolean; idleTimeoutMs?: number }
): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const parser = new SseParser()
  const idleTimeoutMs = options?.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS
  let cancelled = false
  const cancel = () => {
    if (cancelled) return
    cancelled = true
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    while (true) {
      const { value, done } = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const arm = () => {
          timer = setTimeout(() => {
            if (options?.isIdlePaused?.()) {
              arm()
              return
            }
            cancel()
            reject(new HermesApiError('等待 Hermes 流式响应超时，请先查看会话历史', 408, 'timeout'))
          }, idleTimeoutMs)
          timer.unref?.()
        }
        arm()
        reader.read().then(
          result => { clearTimeout(timer); resolve(result) },
          err => { clearTimeout(timer); reject(err) }
        )
      })
      signal.throwIfAborted()
      const chunk = done ? decoder.decode() : decoder.decode(value, { stream: true })
      for (const frame of parser.frames(chunk)) {
        if (handle(frame)) return
      }
      if (done) break
    }
    for (const frame of parser.flush()) {
      if (handle(frame)) return
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

class HermesStreamText {
  raw = ''
  private tail = ''
  private mediaStart?: number

  append(delta: string): void {
    const remaining = MAX_STREAM_TEXT_CHARS - this.raw.length
    if (remaining <= 0 || !delta) return
    const bounded = delta.length > remaining ? delta.slice(0, remaining) : delta
    const start = this.raw.length - this.tail.length
    this.raw += bounded
    if (this.mediaStart !== undefined) return
    // Keep incomplete inline data: images and <video>/<audio> tags out of IPC snapshots
    // while allowing ordinary markdown images like ![alt](https://...) to stream live.
    const chunk = this.tail + bounded
    const dataMatch = /!\[[^\]\n]*\]\(\s*data:/i.exec(chunk)
    const mediaTagMatch = /<(?:video|audio)\b/i.exec(chunk)
    const idx = dataMatch && mediaTagMatch
      ? Math.min(dataMatch.index, mediaTagMatch.index)
      : dataMatch?.index ?? mediaTagMatch?.index
    if (idx !== undefined) this.mediaStart = start + idx
    else this.tail = chunk.slice(-80)
  }

  preview(): string {
    return visibleHermesReplyText(this.mediaStart === undefined ? this.raw : this.raw.slice(0, this.mediaStart), true)
  }
}

function streamRunState(accountId: string, controller: AbortController): ActiveRunState | undefined {
  const run = activeRuns.get(accountId)
  return run?.controller === controller ? run : undefined
}

function parseStreamEvent(data: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(data)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    // Some gateways send empty or non-JSON terminal markers.
  }
  return {}
}

function recordApproval(
  run: ActiveRunState | undefined,
  runId: string,
  event: Record<string, unknown>,
  callbacks: HermesStreamCallbacks
): void {
  if (!runId) return
  const requestId = typeof event['request_id'] === 'string' ? event['request_id']
    : typeof event['id'] === 'string' ? event['id'] : undefined
  const key = JSON.stringify([runId, requestId])
  if (run?.decisions.get(key) === 'resolved') return
  const payload = { ...(run?.approvals.get(key)?.approval.raw as Record<string, unknown> | undefined), ...event }
  const command = typeof payload['command'] === 'string' ? payload['command'] : ''
  const description = typeof payload['description'] === 'string' ? payload['description'] : ''
  const approval: HermesApprovalView = {
    id: requestId || runId,
    status: 'pending',
    title: command ? `Allow command: ${command}` : description || 'Hermes approval required',
    detail: command && description ? description : command || undefined,
    approvalType: 'hermes_command',
    decisionOptions: mapHermesChoicesToDecisions(payload['choices']),
    raw: payload
  }
  run?.approvals.set(key, { approval, runId, requestId })
  callbacks.onApprovals?.(run ? Array.from(run.approvals.values(), (item) => item.approval) : [approval])
  callbacks.onActivity?.({ code: 'approval', text: 'Waiting for command approval…', busy: true })
}

function streamFailure(payload: Record<string, unknown>): HermesApiError {
  const nestedError = payload['error'] as Record<string, unknown> | undefined
  const summary = [payload['message'], payload['error'], nestedError?.['message'], payload['turn_exit_reason']]
    .find((value): value is string => typeof value === 'string' && Boolean(value))
  return new HermesApiError(summary || 'Hermes run failed', 502, 'run_failed')
}

export async function streamNativeSessionTurn(args: {
  accountId: string
  baseUrl: string
  apiKey?: string
  sessionId: string
  sessionKey: string
  userContent: string | Array<Record<string, unknown>>
  model?: string
  controller: AbortController
  callbacks: HermesStreamCallbacks
  fetchImpl?: typeof fetch
}): Promise<HermesSendResult> {
  const url = `${args.baseUrl}/api/sessions/${encodeURIComponent(args.sessionId)}/chat/stream`
  const body: Record<string, unknown> = { message: args.userContent }
  if (args.model?.trim()) body['model'] = args.model.trim()
  const signal = args.controller.signal
  signal.throwIfAborted()
  const state = streamRunState(args.accountId, args.controller)
  if (state) {
    state.dispatched = true
    state.responseReceived = false
    state.sessionId = args.sessionId
  }

  const res = await fetchStreamWithConnectTimeout(
    url,
    args.accountId,
    {
      method: 'POST',
      headers: buildAuthHeaders(args.apiKey, {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'X-Hermes-Session-Key': args.sessionKey
      }),
      body: JSON.stringify(body),
      signal
    },
    args.controller,
    args.fetchImpl
  )
  if (state) state.responseReceived = true

  signal.throwIfAborted()
  if (!res.ok) {
    if (state) {
      state.dispatched = false
      state.responseReceived = false
    }
    const err = await readWithTimeout(
      readErrorMessage(res),
      signal,
      res,
      STREAM_ERROR_READ_TIMEOUT_MS,
      '读取 Hermes 错误响应超时'
    )
    throw new HermesApiError(err.message, res.status, err.code, err.body)
  }

  if (!res.body) {
    throw new HermesApiError('Hermes 流式响应体为空', 502)
  }

  let messageId = `hermes_${randomUUID()}`
  let effectiveSessionId = res.headers.get('X-Hermes-Session-Id') || args.sessionId
  if (state) {
    state.sessionId = effectiveSessionId
    state.runId = res.headers.get('X-Hermes-Run-Id') || undefined
  }
  args.callbacks.onAccepted?.(effectiveSessionId)
  const accumulated = new HermesStreamText()
  let completedText: string | undefined
  let terminal = false
  const tools: MuseToolCallView[] = []
  const STREAM_THROTTLE_MS = 40
  let lastEmitAt = 0
  let emitTimer: ReturnType<typeof setTimeout> | undefined
  let progressMessageId: string | undefined
  let hasEmittedText = false
  let toolsSnapshot: MuseToolCallView[] | undefined
  let toolsDirty = false

  const emitProgress = () => {
    if (emitTimer) {
      clearTimeout(emitTimer)
      emitTimer = undefined
    }
    if (toolsDirty) {
      toolsSnapshot = tools.length ? tools.map((tool) => ({ ...tool })) : undefined
      toolsDirty = false
    }
    lastEmitAt = performance.now()
    if (accumulated.raw.length > 0) hasEmittedText = true
    args.callbacks.onDelta({
      messageId: progressMessageId ??= messageId,
      sessionId: effectiveSessionId,
      text: accumulated.preview(),
      tools: toolsSnapshot,
      done: false
    })
  }

  const scheduleTextProgress = () => {
    if (signal.aborted) return
    const wait = STREAM_THROTTLE_MS - (performance.now() - lastEmitAt)
    if (!hasEmittedText || wait <= 0) {
      emitProgress()
    } else if (!emitTimer) {
      emitTimer = setTimeout(() => {
        emitTimer = undefined
        if (!signal.aborted) emitProgress()
      }, Math.ceil(wait))
    }
  }

  try {
    await readHermesStream(res.body, signal, ({ event: eventName, data: rawData }) => {
    if (rawData === '[DONE]') {
      terminal = true
      return true
    }
    const payload = parseStreamEvent(rawData)

    const runId = typeof payload['run_id'] === 'string' ? payload['run_id'] : undefined
    if (runId && state) state.runId ??= runId
    if (typeof payload['session_id'] === 'string' && payload['session_id']) {
      effectiveSessionId = payload['session_id']
      if (state && state.sessionId !== effectiveSessionId) {
        state.sessionId = effectiveSessionId
        args.callbacks.onAccepted?.(effectiveSessionId)
      }
    }

    const type = eventName && eventName !== 'message' ? eventName : String(payload['type'] ?? payload['event'] ?? '')

    switch (type) {
      case 'run.started':
        args.callbacks.onActivity?.({ code: 'thinking', text: 'Hermes is thinking…', busy: true })
        break
      case 'message.started': {
        completedText = undefined
        const msgObj = payload['message'] as Record<string, unknown> | undefined
        if (typeof msgObj?.['id'] === 'string' && msgObj['id']) {
          messageId = `hermes_${msgObj['id']}`
        }
        break
      }
      case 'assistant.delta': {
        completedText = undefined
        if (typeof payload['message_id'] === 'string' && payload['message_id']) {
          messageId = `hermes_${payload['message_id']}`
        }
        const delta = typeof payload['delta'] === 'string' ? payload['delta'] : ''
        if (delta) {
          accumulated.append(delta)
          scheduleTextProgress()
        }
        break
      }
      case 'assistant.commentary': {
        const commentary = typeof payload['text'] === 'string' ? payload['text'].trim() : ''
        if (commentary) {
          args.callbacks.onActivity?.({ code: 'working', text: commentary.slice(0, 120), busy: true })
        }
        break
      }
      case 'tool.started': {
        const toolId = typeof payload['tool_id'] === 'string' && payload['tool_id']
          ? payload['tool_id']
          : typeof payload['tool_call_id'] === 'string' && payload['tool_call_id']
            ? payload['tool_call_id']
            : `hermes_tool_${tools.length + 1}`
        const name = String(payload['tool_name'] ?? 'tool')
        const preview = typeof payload['preview'] === 'string' ? payload['preview'] : undefined
        if (tools.length < MAX_STREAM_TOOLS) {
          tools.push({
            id: toolId,
            name,
            status: 'running',
            summary: preview
          })
          toolsDirty = true
        }
        args.callbacks.onActivity?.({
          code: 'tool',
          text: preview ? `${name}: ${preview.slice(0, 80)}` : `Running ${name}…`,
          busy: true
        })
        emitProgress()
        break
      }
      case 'tool.progress': {
        if (emitTimer) emitProgress()
        const name = String(payload['tool_name'] ?? '_thinking')
        const delta = typeof payload['delta'] === 'string' ? payload['delta'].trim() : ''
        if (delta) {
          args.callbacks.onActivity?.({
            code: name === '_thinking' ? 'thinking' : 'tool',
            text: delta.slice(0, 120),
            busy: true
          })
        }
        break
      }
      case 'tool.completed':
      case 'tool.failed': {
        const toolId = typeof payload['tool_id'] === 'string' && payload['tool_id']
          ? payload['tool_id']
          : typeof payload['tool_call_id'] === 'string' && payload['tool_call_id']
            ? payload['tool_call_id']
            : undefined
        const name = String(payload['tool_name'] ?? 'tool')
        const preview = typeof payload['preview'] === 'string' ? payload['preview'] : undefined
        const failed = type === 'tool.failed'
        const target = toolId
          ? (tools.find((t) => t.id === toolId && t.status === 'running') ?? tools.find((t) => t.id === toolId))
          : [...tools].reverse().find((t) => t.name === name && t.status === 'running')
        if (target) {
          target.status = failed ? 'errored' : 'completed'
          if (preview) target.summary = preview
          toolsDirty = true
        } else if (tools.length < MAX_STREAM_TOOLS) {
          tools.push({
            id: toolId ?? `hermes_tool_${tools.length + 1}`,
            name,
            status: failed ? 'errored' : 'completed',
            summary: preview
          })
          toolsDirty = true
        }
        emitProgress()
        break
      }
      case 'approval.request': {
        recordApproval(state, runId || state?.runId || '', payload, args.callbacks)
        break
      }
      case 'assistant.completed': {
        if (typeof payload['message_id'] === 'string' && payload['message_id']) {
          messageId = `hermes_${payload['message_id']}`
        }
        if (payload['interrupted'] === true) throw new HermesApiError('Hermes 已取消运行', 0, 'aborted')
        if (payload['partial'] === true || payload['completed'] === false) throw streamFailure(payload)
        if (typeof payload['content'] === 'string') completedText = payload['content']
        break
      }
      case 'error':
      case 'run.failed':
        throw streamFailure(payload)
      case 'run.cancelled':
        throw new HermesApiError('Hermes 已取消运行', 0, 'aborted')
      case 'run.completed':
        if (typeof payload['message_id'] === 'string' && payload['message_id']) {
          messageId = `hermes_${payload['message_id']}`
        }
        terminal = true
        return true
      case 'done':
        terminal = true
        return true
      default:
        break
    }
    return false
    }, { isIdlePaused: () => Boolean(state?.approvals.size) })
  } finally {
    if (emitTimer) {
      if (!signal.aborted && !terminal && completedText === undefined) emitProgress()
      else clearTimeout(emitTimer)
    }
  }

  signal.throwIfAborted()
  if (!terminal && completedText === undefined) {
    throw new HermesApiError('Hermes 流式连接在运行完成前关闭', 502, 'stream_incomplete')
  }
  const rawText = completedText ?? accumulated.raw
  const { text, media } = extractInlineDataUrlImages(visibleHermesReplyText(rawText))
  const result = {
    messageId,
    ...(progressMessageId && progressMessageId !== messageId ? { replacesMessageId: progressMessageId } : {}),
    sessionId: effectiveSessionId,
    text,
    ...(isHermesSilenceMarker(rawText) ? { silent: true } : {}),
    tools: tools.length ? tools : undefined,
    media: media.length ? media : undefined
  }
  args.callbacks.onDelta({ ...result, done: true })
  return result
}

export async function streamOpenAICompatTurn(args: {
  accountId: string
  baseUrl: string
  apiKey?: string
  sessionId?: string
  sessionKey: string
  userContent: string | Array<Record<string, unknown>>
  model?: string
  controller: AbortController
  callbacks: HermesStreamCallbacks
  fetchImpl?: typeof fetch
}): Promise<HermesSendResult> {
  const url = `${args.baseUrl}/v1/chat/completions`
  const signal = args.controller.signal
  signal.throwIfAborted()
  const state = streamRunState(args.accountId, args.controller)
  if (state) {
    state.dispatched = true
    state.responseReceived = false
    state.isOpenAICompat = true
  }
  const res = await fetchStreamWithConnectTimeout(
    url,
    args.accountId,
    {
      method: 'POST',
      headers: buildAuthHeaders(args.apiKey, {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'X-Hermes-Session-Key': args.sessionKey,
        ...(args.sessionId ? { 'X-Hermes-Session-Id': args.sessionId } : {})
      }),
      body: JSON.stringify({
        model: args.model?.trim() || 'hermes-agent',
        stream: true,
        messages: [{ role: 'user', content: args.userContent }]
      }),
      signal
    },
    args.controller,
    args.fetchImpl
  )
  if (state) state.responseReceived = true

  signal.throwIfAborted()
  if (!res.ok) {
    if (state) {
      state.dispatched = false
      state.responseReceived = false
    }
    const err = await readWithTimeout(
      readErrorMessage(res),
      signal,
      res,
      STREAM_ERROR_READ_TIMEOUT_MS,
      '读取 Hermes 错误响应超时'
    )
    throw new HermesApiError(err.message, res.status, err.code, err.body)
  }

  if (!res.body) throw new HermesApiError('Hermes OpenAI 流式响应体为空', 502)
  let effectiveSessionId = res.headers.get('X-Hermes-Session-Id') || args.sessionId
  if (state) {
    state.sessionId = effectiveSessionId
    state.runId = res.headers.get('X-Hermes-Run-Id') || undefined
  }
  args.callbacks.onAccepted?.(effectiveSessionId)
  const contentType = res.headers.get('content-type') || ''
  let messageId = `hermes_${randomUUID()}`

  // Non-streaming JSON fallback if server returned application/json
  if (contentType.includes('application/json')) {
    let rawJsonText: string
    try {
      rawJsonText = await readWithTimeout(
        readBoundedText(res, MAX_DASHBOARD_JSON_BYTES, 'Hermes 响应内容超过大小上限'),
        signal,
        res,
        STREAM_IDLE_TIMEOUT_MS,
        '读取 Hermes 响应超时，请先查看会话历史'
      )
    } catch (error) {
      if (error instanceof DashboardError && error.status === 413) {
        throw new HermesApiError(error.message, 413, 'response_too_large')
      }
      throw error
    }
    signal.throwIfAborted()
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(rawJsonText)
    } catch {
      throw new HermesApiError('Hermes 返回的回复格式无效', 502)
    }
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      throw new HermesApiError('Hermes 返回的回复格式无效', 502)
    }
    const json = parsedJson as Record<string, unknown>
    if (json['error']) throw streamFailure(json)
    if (typeof json['id'] === 'string' && json['id']) messageId = `hermes_${json['id']}`
    const choices = Array.isArray(json['choices']) ? (json['choices'] as Array<Record<string, unknown>>) : []
    const msg = (choices[0]?.['message'] as Record<string, unknown> | undefined) ?? {}
    if (!choices[0]?.message) throw new HermesApiError('Hermes 返回的回复格式无效', 502)
    const rawText = contentToText(msg['content'])
    const { text, media } = extractInlineDataUrlImages(visibleHermesReplyText(rawText))
    args.callbacks.onDelta({ messageId, sessionId: effectiveSessionId, text, media: media.length ? media : undefined, done: true })
    return { messageId, sessionId: effectiveSessionId, text, media: media.length ? media : undefined,
      ...(isHermesSilenceMarker(rawText) ? { silent: true } : {}) }
  }

  let terminal = false
  const accumulated = new HermesStreamText()
  const STREAM_THROTTLE_MS = 40
  let lastEmitAt = 0
  let emitTimer: ReturnType<typeof setTimeout> | undefined
  let progressMessageId: string | undefined
  let hasEmittedText = false

  const emitOpenAIProgress = () => {
    if (emitTimer) {
      clearTimeout(emitTimer)
      emitTimer = undefined
    }
    lastEmitAt = performance.now()
    if (accumulated.raw.length > 0) hasEmittedText = true
    args.callbacks.onDelta({ messageId: progressMessageId ??= messageId, sessionId: effectiveSessionId, text: accumulated.preview(), done: false })
  }

  const scheduleOpenAIProgress = () => {
    if (signal.aborted) return
    const wait = STREAM_THROTTLE_MS - (performance.now() - lastEmitAt)
    if (!hasEmittedText || wait <= 0) {
      emitOpenAIProgress()
    } else if (!emitTimer) {
      emitTimer = setTimeout(() => {
        emitTimer = undefined
        if (!signal.aborted) emitOpenAIProgress()
      }, Math.ceil(wait))
    }
  }

  try {
    await readHermesStream(res.body, signal, ({ event, data }) => {
    if (data === '[DONE]') { terminal = true; return true }
    const parsed = parseStreamEvent(data)
    const type = event === 'message' ? parsed['type'] ?? parsed['event'] : event
    if (type === 'run.failed' || type === 'error' || parsed['error']) throw streamFailure(parsed)
    if (type === 'run.cancelled') throw new HermesApiError('Hermes 已取消运行', 0, 'aborted')
    if (typeof parsed['run_id'] === 'string' && state) state.runId ??= parsed['run_id']
    if (typeof parsed['session_id'] === 'string' && parsed['session_id']) {
      effectiveSessionId = parsed['session_id']
      if (state && state.sessionId !== effectiveSessionId) {
        state.sessionId = effectiveSessionId
        args.callbacks.onAccepted?.(effectiveSessionId)
      }
    }
    if (type === 'approval.request') {
      const runId = typeof parsed['run_id'] === 'string' ? parsed['run_id'] : state?.runId
      recordApproval(state, runId || '', parsed, args.callbacks)
      return false
    }
    if (type === 'run.completed' || type === 'done') { terminal = true; return true }
    if (typeof parsed['id'] === 'string' && parsed['id']) messageId = `hermes_${parsed['id']}`
    const choices = Array.isArray(parsed['choices']) ? (parsed['choices'] as Array<Record<string, unknown>>) : []
    const delta = choices[0]?.['delta'] as Record<string, unknown> | undefined
    if (typeof delta?.['content'] === 'string' && delta['content']) {
      accumulated.append(delta['content'])
      scheduleOpenAIProgress()
    }
    const finishReason = typeof choices[0]?.['finish_reason'] === 'string' ? choices[0]['finish_reason'] : ''
    terminal = Boolean(finishReason && finishReason !== 'tool_calls')
    return terminal
    }, { isIdlePaused: () => Boolean(state?.approvals.size) })
  } finally {
    if (emitTimer) {
      if (!signal.aborted && !terminal) emitOpenAIProgress()
      else clearTimeout(emitTimer)
    }
  }

  signal.throwIfAborted()
  if (!terminal) throw new HermesApiError('Hermes 流式连接在运行完成前关闭', 502, 'stream_incomplete')
  const { text, media } = extractInlineDataUrlImages(visibleHermesReplyText(accumulated.raw))
  const result = { messageId, sessionId: effectiveSessionId, text,
    ...(progressMessageId && progressMessageId !== messageId ? { replacesMessageId: progressMessageId } : {}),
    media: media.length ? media : undefined,
    ...(isHermesSilenceMarker(accumulated.raw) ? { silent: true } : {}) }
  args.callbacks.onDelta({ ...result, done: true })
  return result
}

export async function sendHermesMessage(args: {
  accountId: string
  botId?: string
  requestId?: string
  sessionId?: string
  sessionKey?: string
  text: string
  model?: string
  attachments?: HermesAttachmentInput[]
  callbacks: HermesStreamCallbacks
  fetchImpl?: typeof fetch
}): Promise<HermesSendResult> {
  if (typeof args.text !== 'string' || args.text.length > 200_000) {
    throw new HermesApiError('消息内容无效或超过长度上限', 400)
  }
  const revision = currentAccountRevision(args.accountId)
  const isRevisionCurrent = () => revision === undefined || currentAccountRevision(args.accountId) === revision
  const acc = await requireAccount(args.accountId)
  assertAccountRevisionCurrent(args.accountId, revision)
  const userContent = buildHermesUserContent(args.text, args.attachments)
  if (!userContent || (Array.isArray(userContent) && userContent.length === 0)) {
    throw new HermesApiError('消息内容不能为空', 400)
  }

  // Cancel any stale in-flight stream on this account before starting a new one
  const prev = activeRuns.get(args.accountId)
  prev?.controller.abort()

  const controller = new AbortController()
  const signal = controller.signal
  const connection: HermesConnection = { accountId: args.accountId, baseUrl: acc.baseUrl, apiKey: acc.apiKey }
  const run: ActiveRunState = {
    connection, controller, callbacks: args.callbacks, requestId: args.requestId, sessionId: args.sessionId,
    approvalScope: args.botId ? { botId: args.botId, sessionId: args.sessionId, sessionKey: args.sessionKey } : undefined,
    dispatched: false, approvals: new Map(), decisions: new Map()
  }
  const wrappedCallbacks: HermesStreamCallbacks = {
    onSessionDetails: (sessionId, details) => {
      if (!isRevisionCurrent()) return
      args.callbacks.onSessionDetails?.(sessionId, details)
    },
    onAccepted: (id?: string) => {
      if (!isRevisionCurrent()) return
      if (run.approvalScope) run.approvalScope.sessionId = id
      args.callbacks.onAccepted?.(id)
    },
    onDelta: (payload) => {
      if (!isRevisionCurrent()) return
      args.callbacks.onDelta(payload)
    },
    onActivity: (activity) => {
      if (!isRevisionCurrent()) return
      args.callbacks.onActivity?.(activity, run.sessionId)
    },
    onApprovals: (approvals) => {
      if (!isRevisionCurrent()) return
      args.callbacks.onApprovals?.(approvals, run.sessionId)
    }
  }
  run.callbacks = wrappedCallbacks
  activeRuns.set(args.accountId, run)

  const sessionKey = `hermes-bot:${args.sessionKey || args.botId || args.accountId}`
  const model = args.model?.trim() || acc.model
  const sessionOptions = { title: args.text.trim().slice(0, 60) || 'Hermes Bot Chat', model, signal }

  try {
    wrappedCallbacks.onApprovals?.([])
    wrappedCallbacks.onActivity?.({ code: 'thinking', text: 'Connecting to Hermes…', busy: true })
    signal.throwIfAborted()
    if (args.fetchImpl) {
      connection.fetchImpl = args.fetchImpl
    } else {
      const proxyUrl = await loadAccountProxyUrl(args.accountId)
      assertAccountRevisionCurrent(args.accountId, revision)
      connection.fetchImpl = (url, init) => fetchHermesUrl(proxyUrl, String(url), init)
    }
    signal.throwIfAborted()
    assertAccountRevisionCurrent(args.accountId, revision)
    const streamOptions = {
      ...connection, sessionKey, userContent, model, controller,
      callbacks: wrappedCallbacks
    }

    // Try native session API first (supports tool calls, approvals, persistent history & session switching).
    let sessionId = args.sessionId?.trim() || undefined
    let useLegacyOpenAI = false

    if (!sessionId) {
      try {
        const created = await createSession(connection, sessionOptions)
        assertAccountRevisionCurrent(args.accountId, revision)
        sessionId = created.id
      } catch (error) {
        if (
          error instanceof HermesApiError &&
          (error.status === 404 || error.status === 405 || error.status === 501 || error.status === 503)
        ) {
          useLegacyOpenAI = true
        } else {
          throw error
        }
      }
    }

    let result: HermesSendResult
    if (!useLegacyOpenAI && sessionId) {
      try {
        result = await streamNativeSessionTurn({ ...streamOptions, sessionId })
      } catch (error) {
        assertAccountRevisionCurrent(args.accountId, revision)
        // If session was deleted server-side (404), recreate once; if endpoint unsupported (405/501), fallback to /v1/chat/completions
        if (error instanceof HermesApiError && error.code === 'session_not_found') {
          const recreated = await createSession(connection, sessionOptions)
          assertAccountRevisionCurrent(args.accountId, revision)
          result = await streamNativeSessionTurn({ ...streamOptions, sessionId: recreated.id })
        } else if (!(error instanceof HermesApiError) || ![404, 405, 501].includes(error.status)) {
          throw error
        } else {
          result = await streamOpenAICompatTurn({ ...streamOptions, sessionId })
        }
      }
    } else {
      result = await streamOpenAICompatTurn({ ...streamOptions, sessionId })
    }
    assertAccountRevisionCurrent(args.accountId, revision)
    return result
  } finally {
    if (activeRuns.get(args.accountId) === run) {
      activeRuns.delete(args.accountId)
      if (isRevisionCurrent()) {
        if (run.approvals.size) args.callbacks.onApprovals?.([], run.sessionId)
        args.callbacks.onActivity?.({ code: 'idle', busy: false }, run.sessionId)
      }
    }
  }
}
