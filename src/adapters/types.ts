/**
 * Platform adapter contract.
 *
 * A PlatformAdapter is the only surface the UI uses to talk to a bot
 * platform. Today adapters are in-memory mocks; real protocol integrations
 * (HTTP/WebSocket APIs, or automation of a WebContentsView web session) will
 * implement the same interface later without UI changes.
 *
 * Keep this module free of DOM, Node, and Electron imports so adapters can
 * run in the renderer now and move to the main process later.
 */

/** Platforms Hermes Bot supports. */
export type PlatformId = 'hermes'

/** Connection state of a single platform account. */
export type ConnectionStatus = 'online' | 'busy' | 'attention' | 'offline' | 'error'

export interface PlatformDescriptor {
  id: PlatformId
  name: string
  description: string
  availability: 'available' | 'coming-soon'
  /** One or two letters used for the platform glyph. */
  monogram: string
  /** Web entry point for embedded sessions (WebContentsView), if any. */
  homeUrl?: string
}

/** An account (login/session) on a platform. A bot can use several. */
export interface PlatformAccount {
  id: string
  platformId: PlatformId
  displayName: string
  /** Login identifier shown in the UI, e.g. an email or @handle. */
  handle: string
}

export interface AttachmentMeta {
  id: string
  name: string
  size: number
  mimeType: string
  /** Scope of this attachment in a sent API Key message, retained without file bytes. */
  apiFileScope?: 'metadata' | 'excerpt'
  /** Base64 payload for Muse chat.stream items (no data: URL prefix). */
  dataBase64?: string
}

export interface OutgoingMessage {
  /** Hermes Bot conversation id (one conversation per bot). */
  conversationId: string
  /** Account the message is sent from. */
  accountId: string
  /** Optional platform thread / session id (e.g. Muse session_id). */
  sessionId?: string
  /** A new Hermes conversation needs its own key on gateways without native sessions. */
  hermesSessionKey?: string
  dashboardModel?: { id: string; provider: string } | null
  dashboardReasoningEffort?: import('@shared/hermesSettings').HermesReasoningEffort
  dashboardSteerOnBusy?: true
  localWaitMs?: number
  /** Optional message id being replied to (e.g. Grok reply_to_id). */
  replyToId?: string
  /** Optional quoted snippet when replying. */
  replyQuote?: string
  text: string
  attachments?: AttachmentMeta[]
  /**
   * Called once the platform has taken the message (before the reply).
   * After this a failure must not be reported as "not sent": a blind retry
   * would post the message twice.
   */
  onAccepted?: (sessionId?: string) => void
  /** Optional abort signal (e.g. Collaboration Room Stop) to cancel waiting for the turn. */
  signal?: AbortSignal
}

export interface SendReceipt {
  /** Platform-side id assigned to the outgoing message. */
  messageId: string
  acceptedAt: number
  /** Platform thread / session id returned by the send ack. */
  sessionId?: string
  /** The platform accepted the message, but no reply showed up while waiting. */
  noReply?: boolean
  /** Completion arrived through a relay and may omit parts of the stored conversation. */
  refreshHistory?: true
}

/** Captured from the originating send; null identifies the initial unkeyed conversation. */
export interface AdapterSession {
  sessionId?: string
  requestSessionKey?: string | null
}

export interface IncomingMessage extends AdapterSession {
  /** Local partial row to adopt when the gateway reveals the final message ID. */
  replacesMessageId?: string
  /** Only supplied for a terminal payload of this exact local Hermes request. */
  completedRequestId?: string
  id: string
  conversationId: string
  accountId: string
  text: string
  createdAt: number
  tools?: MuseToolCall[]
  media?: MuseMediaPart[]
}


/** Sentinel confirmation card (egress.approvals). */
export type {
  ApprovalDecision,
  MuseApproval,
  MuseApprovalOption
} from '@shared/museApprovals'
import type { MuseApproval } from '@shared/museApprovals'

export interface MuseToolCall {
  id: string
  name: string
  toolType?: string
  status: 'running' | 'completed' | 'errored' | 'unknown'
  summary?: string
}

export interface MuseMediaPart {
  kind: 'image' | 'file'
  path: string
  name?: string
  imageId?: string
  mimeType?: string
}

export interface AgentActivity {
  code: string
  text: string | null
  emoji: string | null
  agentId: string | null
  subagents: number
  subagentList?: import('@shared/ipc').HermesSubagentView[]
  busy: boolean
  ctaLabel?: string
}

export type AdapterEvent =
  | { type: 'message'; message: IncomingMessage & { tools?: MuseToolCall[]; media?: MuseMediaPart[] } }
  | (AdapterSession & { type: 'message_delta'; messageId: string; conversationId: string; accountId: string; text: string; tools?: MuseToolCall[]; media?: MuseMediaPart[] })
  | (AdapterSession & { type: 'typing'; conversationId: string; accountId: string; isTyping: boolean; completedTurn?: true })
  | { type: 'status'; accountId: string; sessionId?: string; status: ConnectionStatus; detail?: string }
  | (AdapterSession & { type: 'activity'; accountId: string; activity: AgentActivity })
  | { type: 'approvals'; accountId: string; sessionId?: string; pending: MuseApproval[] }
  | {
      type: 'login'
      accountId: string
      signedIn: boolean
      recovery?: boolean
      reason?: 'disconnect' | 'delete' | 'clear' | 'switch-user'
      handle?: string
      displayName?: string
    }

export type AdapterListener = (event: AdapterEvent) => void
export type Unsubscribe = () => void

export interface PlatformAdapter {
  readonly id: PlatformId
  readonly name: string

  /** Open (or resume) a session for an account. Resolves with the new status. */
  connect(accountId: string): Promise<ConnectionStatus>
  disconnect(accountId: string): Promise<void>

  /** Send a message. Resolves once the platform accepts it; replies arrive as events. */
  sendMessage(message: OutgoingMessage): Promise<SendReceipt>

  /** Subscribe to every adapter event (messages, typing, status changes). */
  subscribe(listener: AdapterListener): Unsubscribe
  /** Convenience wrapper around `subscribe` for incoming messages only. */
  onMessage(listener: (message: IncomingMessage) => void): Unsubscribe

  /** Last known status for an account (synchronous, cached). */
  getStatus(accountId: string): ConnectionStatus
}

/**
 * `no-reply`: the message was accepted by the platform; only waiting for the
 * answer failed. Callers must not treat it as "not sent" (a retry would
 * deliver the message twice).
 */
export type AdapterErrorCode =
  | 'not-connected'
  | 'unknown-account'
  | 'unsupported'
  | 'network'
  | 'timeout'
  | 'session-busy'
  | 'submit-unconfirmed'
  | 'stream-overflow'
  | 'redirect-limit'
  | 'partial-reply'
  | 'no-reply'
  | 'model-config-rejected'
  | 'model-config-unconfirmed'
  | 'reasoning-config-rejected'
  | 'reasoning-config-unconfirmed'

export class AdapterError extends Error {
  readonly code: AdapterErrorCode
  readonly sessionId?: string

  constructor(code: AdapterErrorCode, message: string, sessionId?: string, readonly submissionId?: string) {
    super(message)
    this.name = 'AdapterError'
    this.code = code
    if (sessionId) this.sessionId = sessionId
  }
}
