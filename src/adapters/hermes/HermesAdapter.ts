import { createId } from '@shared/id'
import { HERMES_REDIRECT_LIMIT_TEXT } from '@shared/hermesChatVisibility'
import type { HermesRpcRequest, HermesRpcResponse } from '@shared/ipc'
import type { HermesTurnEvent } from './events'
import { getHermesBotBridge } from '../electronBridge'
import { statusAfterSendFailure } from '../sendFailure'
import {
  AdapterError,
  type AdapterEvent,
  type AdapterListener,
  type ConnectionStatus,
  type IncomingMessage,
  type MuseApproval,
  type MuseMediaPart,
  type MuseToolCall,
  type OutgoingMessage,
  type PlatformAdapter,
  type SendReceipt,
  type Unsubscribe
} from '../types'

export class InterruptedHermesReply extends AdapterError {
  constructor(detail: string, readonly requestId: string, readonly replyId: string) {
    super('partial-reply', detail)
  }
}

class TerminalHermesReplyError extends AdapterError {}

interface ActiveSend {
  conversationId: string
  requestId: string
  requestSessionKey?: string | null
  sessionId?: string
  finalMessageId?: string
  partialTextId?: string
  completedTurn?: true
}

async function invokeHermesRpc(request: HermesRpcRequest & { requestId?: string }): Promise<unknown> {
  const bridge = getHermesBotBridge()?.hermes
  if (!bridge?.rpc) {
    throw new AdapterError('not-connected', 'Hermes IPC unavailable (Electron main required)')
  }
  const res = (await bridge.rpc(request)) as HermesRpcResponse
  if (!res.ok) {
    if (res.code === 'aborted') throw new DOMException(res.message, 'AbortError')
    if (request.op === 'sendMessage' && res.code === 'session-busy' && res.status === 409) {
      throw new AdapterError('session-busy', res.message, res.sessionId)
    }
    if (request.op === 'sendMessage' && res.code === 'submit-unconfirmed') {
      throw new AdapterError('submit-unconfirmed', res.message, res.sessionId, res.submissionId)
    }
    if (request.op === 'sendMessage' && res.code === 'stream-overflow') {
      throw new AdapterError('stream-overflow', res.message)
    }
    if (request.op === 'sendMessage' && res.code === 'redirect_restart_limit_exceeded') {
      throw new AdapterError('redirect-limit', res.message || HERMES_REDIRECT_LIMIT_TEXT)
    }
    if (request.op === 'sendMessage' && (res.code === 'model-config-rejected' ||
      res.code === 'model-config-unconfirmed' || res.code === 'reasoning-config-rejected' ||
      res.code === 'reasoning-config-unconfirmed')) {
      throw new AdapterError(res.code, res.message, res.sessionId)
    }
    const Failure = res.terminalReplyError || res.code === 'run_failed' ? TerminalHermesReplyError : AdapterError
    throw new Failure(
      res.status === 401 || res.status === 403 ? 'not-connected' : 'network',
      res.message || `Hermes RPC failed (${res.status})`,
      request.op === 'sendMessage' ? res.sessionId : undefined
    )
  }
  return res.data
}

/**
 * Hermes Agent (`NousResearch/hermes-agent`) platform adapter.
 * Connects to a local or remote Hermes API server (`hermes gateway`) via
 * Electron main-process REST + SSE streaming with encrypted API key storage.
 */
export class HermesAdapter implements PlatformAdapter {
  readonly id = 'hermes' as const
  readonly name = 'Hermes'
  private readonly activeSends = new Map<string, ActiveSend>()
  private readonly dashboardAccounts = new Set<string>()
  private readonly statuses = new Map<string, ConnectionStatus>()
  private readonly listeners = new Set<AdapterListener>()
  private bridgeUnsub: Unsubscribe | null = null
  private readonly pendingAcceptances = new Map<string, (sessionId?: string) => void>()

  constructor() {
    this.bindBridgeEvents()
  }

  private bindBridgeEvents(): void {
    const b = getHermesBotBridge()
    if (!b?.hermes || this.bridgeUnsub) return
    this.bridgeUnsub = b.hermes.onEvent((event) => this.handleMainEvent(event))
  }

  private handleMainEvent(event: HermesTurnEvent): void {
    if (event.type === 'systemResume' || event.type === 'authExpired' || event.type === 'sideChatStream') return
    const send = this.activeSends.get(event.accountId)
    if (event.requestId && send?.requestId !== event.requestId) return
    if (event.type === 'accepted') {
      this.pendingAcceptances.get(event.requestId)?.(event.sessionId)
      return
    }
    if (event.type === 'activity') {
      this.emit({
        type: 'activity',
        accountId: event.accountId,
        sessionId: event.requestId ? send?.sessionId ?? event.sessionId : event.sessionId,
        requestSessionKey: event.requestId ? send?.requestSessionKey : undefined,
        activity: {
          code: event.activityCode,
          text: event.activityText ?? null,
          emoji: event.activityEmoji ?? null,
          agentId: null,
          subagents: event.subagents ?? 0,
          ...(event.subagentList ? { subagentList: event.subagentList } : {}),
          busy: event.busy
        }
      })
      return
    }

    if (event.type === 'approvals') {
      const pending: MuseApproval[] = event.pending.map((a) => ({
        id: a.id,
        status: a.status,
        title: a.title,
        detail: a.detail,
        approvalType: a.approvalType,
        host: a.host,
        decisionOptions: a.decisionOptions,
        reason: a.reason,
        raw: a.raw
      }))
      const sessionId = event.sessionId ?? event.scope?.sessionId ?? (event.requestId ? send?.sessionId : undefined)
      this.emit({ type: 'approvals', accountId: event.accountId, ...(sessionId ? { sessionId } : {}), pending })
      const hasClarifies = Boolean(event.clarifies?.length)
      const currentStatus = this.getStatus(event.accountId)
      if (pending.length > 0 || hasClarifies) {
        if (currentStatus !== 'offline' && currentStatus !== 'error') {
          this.setStatus(
            event.accountId,
            'attention',
            pending.length > 0 ? 'Waiting for command approval' : 'Waiting for user clarification',
            sessionId
          )
        }
      } else if (currentStatus === 'attention') {
        this.setStatus(event.accountId, send ? 'busy' : 'online')
      }
      return
    }

    if (event.type === 'stream') {
      if (!send || event.requestId !== send.requestId) return
      const convId = send.conversationId
      // If the gateway recreated the session, match the selection that
      // initiated the send until the receipt updates the session ID.
      const sessionId = send.sessionId ?? event.sessionId
      const tools = event.tools as MuseToolCall[] | undefined
      const media = event.media as MuseMediaPart[] | undefined
      if (!event.done) {
        if (event.text.trim()) send.partialTextId = event.messageId
        this.emit({
          type: 'typing',
          conversationId: convId,
          accountId: event.accountId,
          sessionId,
          requestSessionKey: send.requestSessionKey,
          isTyping: true
        })
        if (event.text || tools?.length || media?.length) {
          this.emit({
            type: 'message_delta',
            messageId: event.messageId,
            conversationId: convId,
            accountId: event.accountId,
            sessionId,
            requestSessionKey: send.requestSessionKey,
            text: event.text,
            tools,
            media
          })
        }
      } else {
        const completedTurn = Boolean(event.text.trim() || media?.length)
        if (completedTurn) send.completedTurn = true
        if (event.text || tools?.length || media?.length) {
          send.finalMessageId = event.messageId
          this.emit({
            type: 'message',
            message: {
              id: event.messageId,
              replacesMessageId: event.replacesMessageId,
              ...(completedTurn ? { completedRequestId: send.requestId } : {}),
              conversationId: convId,
              accountId: event.accountId,
              sessionId,
              requestSessionKey: send.requestSessionKey,
              text: event.text,
              createdAt: Date.now(),
              ...(tools?.length ? { tools } : {}),
              ...(media?.length ? { media } : {})
            }
          })
        }
        this.emit({
          type: 'typing',
          conversationId: convId,
          accountId: event.accountId,
          sessionId,
          requestSessionKey: send.requestSessionKey,
          isTyping: false,
          ...(completedTurn ? { completedTurn: true as const } : {})
        })
        this.setStatus(event.accountId, 'online')
      }
      return
    }

    if (event.type === 'login') {
      if (event.signedIn) {
        const targets = event.affectedAccountIds?.length ? event.affectedAccountIds : [event.accountId]
        for (const targetId of targets) {
          // Refreshing the same login preserves its accepted requests and stream IDs.
          if (!event.recovery) this.clearInFlight(targetId)
          if (event.authMode === 'dashboard') this.dashboardAccounts.add(targetId)
          else if (event.authMode !== undefined) this.dashboardAccounts.delete(targetId)
          this.emit({
            type: 'login',
            accountId: targetId,
            signedIn: true,
            ...(event.recovery ? { recovery: true } : {}),
            ...(targetId === event.accountId ? { handle: event.handle, displayName: event.displayName } : {})
          })
          const currentStatus = this.getStatus(targetId)
          if (!(event.recovery && this.activeSends.has(targetId) && (currentStatus === 'attention' || currentStatus === 'busy'))) {
            this.setStatus(targetId, 'online')
          }
        }
      } else {
        const targets = event.accountId === '*'
          ? [...new Set([...(event.affectedAccountIds ?? []), ...this.statuses.keys(), ...this.dashboardAccounts.keys(), ...this.activeSends.keys()])]
          : event.affectedAccountIds?.length
            ? event.affectedAccountIds
            : [event.accountId]
        for (const targetId of targets) {
          this.clearInFlight(targetId)
          this.dashboardAccounts.delete(targetId)
          this.emit({
            type: 'login',
            accountId: targetId,
            signedIn: false,
            ...(event.reason ? { reason: event.reason } : {})
          })
          this.setStatus(targetId, 'offline')
        }
      }
    }
  }

  private clearInFlight(targetId: string): void {
    const active = this.activeSends.get(targetId)
    if (active) {
      this.activeSends.delete(targetId)
      this.pendingAcceptances.delete(active.requestId)
      this.emit({
        type: 'typing', accountId: targetId, isTyping: false,
        conversationId: active.conversationId, sessionId: active.sessionId,
        requestSessionKey: active.requestSessionKey
      })
    }
  }

  private emit(event: AdapterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[hermes] listener failed', error)
      }
    }
  }

  private setStatus(accountId: string, status: ConnectionStatus, detail?: string, sessionId?: string): void {
    this.statuses.set(accountId, status)
    this.emit({ type: 'status', accountId, status, detail, ...(sessionId ? { sessionId } : {}) })
  }

  async connect(accountId: string, acceptResult?: () => boolean, forceRefresh?: boolean): Promise<ConnectionStatus> {
    this.bindBridgeEvents()
    if (!this.statuses.has(accountId)) this.statuses.set(accountId, 'offline')
    const bridge = getHermesBotBridge()?.hermes
    if (!bridge) {
      this.setStatus(accountId, 'offline', '需要 Electron')
      return 'offline'
    }
    try {
      const status = await (forceRefresh ? bridge.authStatus(accountId, true) : bridge.authStatus(accountId))
      if (acceptResult && !acceptResult()) return 'offline'
      if (status.authMode === 'dashboard') this.dashboardAccounts.add(accountId)
      else if (status.signedIn) this.dashboardAccounts.delete(accountId)
      if (!status.signedIn) {
        this.setStatus(accountId, status.baseUrl ? 'error' : 'offline', status.error || '未连接 Hermes 服务')
        return status.baseUrl ? 'error' : 'offline'
      }
      this.setStatus(accountId, 'online')
      return 'online'
    } catch (error) {
      if (acceptResult && !acceptResult()) return 'offline'
      const detail = error instanceof Error ? error.message : String(error)
      this.setStatus(accountId, 'error', detail)
      return 'error'
    }
  }

  activeRequestFor(accountId: string, conversationId: string, sessionId?: string): string | undefined {
    const send = this.activeSends.get(accountId)
    return send && send.conversationId === conversationId && send.sessionId === sessionId ? send.requestId : undefined
  }

  async disconnect(accountId: string, acceptResult?: () => boolean): Promise<void> {
    await invokeHermesRpc({ accountId, op: 'stopRun' })
    if (acceptResult && !acceptResult()) return
    this.clearInFlight(accountId)
    this.dashboardAccounts.delete(accountId)
    this.setStatus(accountId, 'offline')
  }

  async sendMessage(message: OutgoingMessage): Promise<SendReceipt> {
    message.signal?.throwIfAborted()
    this.bindBridgeEvents()
    const { accountId, conversationId, sessionId } = message
    const previous = this.activeSends.get(accountId)
    if (previous && this.dashboardAccounts.has(accountId)) {
      throw new Error('此网关的 Bot 仍在回复，请在原会话追加指示或等它完成')
    }
    const requestId = createId('hermes_req')
    const send: ActiveSend = { conversationId, requestId, sessionId,
      requestSessionKey: message.hermesSessionKey ?? (sessionId ? undefined : null) }
    this.activeSends.set(message.accountId, send)
    if (previous && previous.conversationId !== conversationId) {
      this.emit({ type: 'typing', accountId, isTyping: false, conversationId: previous.conversationId, sessionId: previous.sessionId, requestSessionKey: previous.requestSessionKey })
    }
    const finishTyping = (completedTurn = false, resolvedSessionId?: string) => {
      if (this.activeSends.get(message.accountId) !== send) return false
      this.activeSends.delete(message.accountId)
      this.emit({ type: 'typing', accountId, isTyping: false, conversationId, sessionId: send.sessionId ?? resolvedSessionId,
        requestSessionKey: send.requestSessionKey,
        ...(completedTurn && !send.completedTurn ? { completedTurn: true as const } : {}) })
      return true
    }
    this.setStatus(message.accountId, 'busy')
    this.emit({
      type: 'typing',
      conversationId: message.conversationId,
      accountId: message.accountId,
      sessionId,
      requestSessionKey: send.requestSessionKey,
      isTyping: true
    })

    let accepted = false
    const markAccepted = (acceptedSessionId?: string) => {
      if (accepted && (!acceptedSessionId || acceptedSessionId === send.sessionId)) return
      if (acceptedSessionId) send.sessionId = acceptedSessionId
      accepted = true
      message.onAccepted?.(acceptedSessionId)
    }
    const onAbort = () => {
      void invokeHermesRpc({ accountId, op: 'stopRun', requestId }).catch(() => undefined)
    }
    this.pendingAcceptances.set(requestId, markAccepted)
    try {
      message.signal?.throwIfAborted()
      message.signal?.addEventListener('abort', onAbort, { once: true })
      const res = (await invokeHermesRpc({
        accountId: message.accountId,
        op: 'sendMessage',
        botId: message.conversationId,
        requestId,
        sessionId,
        sessionKey: message.hermesSessionKey,
        dashboardModel: message.dashboardModel,
        dashboardReasoningEffort: message.dashboardReasoningEffort,
        ...(message.dashboardSteerOnBusy ? { dashboardSteerOnBusy: true as const } : {}),
        ...(typeof message.localWaitMs === 'number' ? { localWaitMs: message.localWaitMs } : {}),
        text: message.text,
        attachments: message.attachments
          ?.filter((a) => Boolean(a.dataBase64))
          .map((a) => ({
            name: a.name,
            mimeType: a.mimeType,
            dataBase64: a.dataBase64!
          }))
      })) as {
        messageId?: string
        replacesMessageId?: string
        sessionId?: string
        text?: string
        queued?: boolean
        forwarded?: true
        silent?: boolean
        tools?: MuseToolCall[]
        media?: MuseMediaPart[]
      }

      markAccepted(res?.sessionId)
      const hasPayload = Boolean(res?.text?.trim() || res?.tools?.length || res?.media?.length)
      // The invoke reply can arrive ahead of the final event. Use its payload
      // while this turn still owns the account, since clearing it drops late events.
      if (hasPayload && res.messageId && this.activeSends.get(accountId) === send &&
          !message.signal?.aborted && send.finalMessageId !== res.messageId) {
        this.emit({
          type: 'message',
          message: {
            id: res.messageId,
            replacesMessageId: res.replacesMessageId,
            ...(res.queued !== true && (res.text?.trim() || res.media?.length) ? { completedRequestId: requestId } : {}),
            conversationId,
            accountId,
            sessionId: send.sessionId,
            requestSessionKey: send.requestSessionKey,
            text: res.text ?? '',
            createdAt: Date.now(),
            ...(res.tools?.length ? { tools: res.tools } : {}),
            ...(res.media?.length ? { media: res.media } : {})
          }
        })
      }
      const completedTurn = res?.queued !== true && Boolean(res?.silent || res?.text?.trim() || res?.media?.length)
      if (finishTyping(completedTurn, res?.sessionId)) this.setStatus(message.accountId, 'online')
      return {
        messageId: createId('msg'),
        acceptedAt: Date.now(),
        sessionId: send.sessionId,
        ...(res?.forwarded === true || (res?.queued === true && res?.silent !== true)
          ? { refreshHistory: true as const }
          : hasPayload || res?.silent === true ? {} : { noReply: true })
      }
    } catch (error) {
      const current = finishTyping()
      if (current) {
        this.emit({
          type: 'activity',
          accountId: message.accountId,
          sessionId: send.sessionId,
          requestSessionKey: send.requestSessionKey,
          activity: {
            code: 'idle',
            text: null,
            emoji: null,
            agentId: null,
            subagents: 0,
            busy: false
          }
        })
      }
      const detail = error instanceof Error ? error.message : String(error)
      if (accepted && error instanceof Error && error.name === 'AbortError') {
        if (current) this.setStatus(message.accountId, 'online')
        return { messageId: createId('msg'), acceptedAt: Date.now(), sessionId: send.sessionId, noReply: true }
      }
      const next = statusAfterSendFailure(error)
      if (current) this.setStatus(message.accountId, next, next === 'error' ? detail : undefined)
      if (send.partialTextId && !send.completedTurn && !(error instanceof Error && error.name === 'AbortError') &&
          !(error instanceof TerminalHermesReplyError) &&
          (!(error instanceof AdapterError) || error.code === 'network' || error.code === 'timeout')) {
        throw new InterruptedHermesReply(detail, requestId, send.partialTextId)
      }
      if (error instanceof Error && error.name === 'AbortError') throw error
      throw error instanceof AdapterError ? error : new AdapterError('network', detail)
    } finally {
      message.signal?.removeEventListener('abort', onAbort)
      this.pendingAcceptances.delete(requestId)
    }
  }

  subscribe(listener: AdapterListener): Unsubscribe {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onMessage(listener: (message: IncomingMessage) => void): Unsubscribe {
    return this.subscribe((event) => {
      if (event.type === 'message') listener(event.message)
    })
  }

  getStatus(accountId: string): ConnectionStatus {
    return this.statuses.get(accountId) ?? 'offline'
  }
}

export const hermesAdapter = new HermesAdapter()
