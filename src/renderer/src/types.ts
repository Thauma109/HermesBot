import type { HermesBotAuthor, HermesProfileView, HermesRelayRound, HermesSystemNotice } from '@shared/ipc'
import type {
  AttachmentMeta,
  ConnectionStatus,
  PlatformAccount,
  PlatformId
} from '@adapters/types'

/** A platform account as tracked by Hermes Bot (accounts can back several bots). */
export interface BotAccount extends PlatformAccount {
  status: ConnectionStatus
  /** Batch import fingerprint of the login email (see museImportKey). */
  importKey?: string
  /** Human-readable reason for the current status (e.g. an error). */
  statusDetail?: string
  /** True while a connect/disconnect request is in flight. */
  pending?: boolean
  /** Renderer lifetime only. A passive event is not a fresh connection probe. */
  connectionGate?: 'manual' | 'network-lost' | 'unverified'
  /** True when the backing Dashboard gateway was signed out / switched to another user. */
  gatewaySignedOut?: boolean
  /** Unread bot replies attributed to this account (cleared when selected). */
  unread?: number
  /** Optional user label shown instead of the raw handle. */
  label?: string
}

export interface BotGroup {
  id: string
  name: string
  hermesGatewayGroup?: string
}

export interface MemoryItem {
  id: string
  text: string
  createdAt: number
}

/** The unit of Hermes Bot: one assistant persona, backed by one or more accounts. */
export interface Bot {
  id: string
  name: string
  emoji: string
  /** Optional photo (data URL); replaces the animated bot character. */
  hermesRuntime?: Pick<HermesProfileView, 'model' | 'provider'>
  hermesFace?: Pick<HermesProfileView, 'profile' | 'group' | 'shape' | 'color' | 'animated' | 'head' | 'title' | 'appearanceRevisions' | 'botGroup'> & Partial<Pick<HermesProfileView, 'accountId'>>
  /** Last complete gateway directory omitted this Profile. Keep its local data. */
  hermesProfileMissing?: true
  avatar?: string
  /** Local Hermes character shape (`blob`, `squircle`, `sparkle`, …). */
  avatarShape?: string
  /** Local Hermes character color (`blue`, `violet`, `green`, …). */
  avatarColor?: string
  avatarEyeColor?: 'black' | 'white'
  description: string
  platformId: PlatformId
  groupId: string
  accountIds: string[]
  /** Account used for new messages. Always one of `accountIds`. */
  activeAccountId: string
  /** Active Muse thread / session id (`session_id`). */
  activeSessionId?: string
  hermesPreview?: { sessionId: string; text: string; createdAt: number; botAuthor?: HermesBotAuthor }
  hermesSessionKey?: string
  memory: MemoryItem[]
  notes: string
  createdAt: number
  unread: number
  /** Local-only: shown in the sidebar Pinned row. */
  pinned?: boolean
}

export type MessageRole = 'user' | 'bot'
/** `no-reply`: the platform accepted the message but no answer was seen. */
/** `accepted`: the platform took the message and the reply is still coming. */
export type MessageDelivery = 'queued' | 'sending' | 'accepted' | 'sent' | 'failed' | 'no-reply'

export interface ChatToolCall {
  delegations?: import('@shared/ipc').HermesSubagentView[]
  id: string
  name: string
  toolType?: string
  status: 'running' | 'completed' | 'errored' | 'unknown'
  summary?: string
}

/** Inbound image/file part from Muse transcript / resources (path may be VM-local). */
export interface ChatMediaPart {
  kind: 'image' | 'file'
  path: string
  name?: string
  imageId?: string
  sizeLabel?: string
  mimeType?: string
}

export interface ChatReplyTarget {
  messageId: string
  entryId: string
  quote: string
  role: MessageRole
}

export interface ChatMessage {
  id: string
  /** Keeps the rendered row mounted when a live Hermes ID is replaced by its stored ID. */
  renderKey?: string
  botId: string
  /** Account that sent (user) or received the reply (bot). */
  accountId: string
  /** Optional Grok agentId scoping this message when multiple agents share one bot/account. */
  agentId?: string
  role: MessageRole
  /** Text appended to an already running Hermes turn. */
  hermesSteer?: boolean
  /** Original prompt of an unconfirmed append. Restored transcript order cannot identify its turn. */
  hermesSteerPromptId?: string
  /** Retrying this failed prompt without a new selection could silently use a different setting. */
  hermesRejectedSetting?: 'model' | 'reasoning'
  /** Named bot whose relayed question this reply answers (bot-to-bot turn). */
  botReplyTo?: { name: string; handle?: string; connection?: string; isBot?: boolean }
  /** Bot-to-bot exchange rendered as one collapsed card. */
  relayRound?: HermesRelayRound
  /** Hermes-authored system notice, failure boundary, or timeline event. */
  systemNotice?: HermesSystemNotice
  /** Bot relay author metadata parsed from inter-bot messages. */
  botAuthor?: HermesBotAuthor
  /** The gateway confirmed an active-turn redirect for this user message. */
  hermesRedirect?: true
  text: string
  createdAt: number
  delivery?: MessageDelivery
  error?: string
  /** Platform id of the quoted message when replying to a specific bubble. */
  replyToId?: string
  /** Quoted text snippet displayed above the user's reply. */
  replyQuote?: string
  /** Stored transcript matched the quoted wire text, but text holds only the original body. */
  hermesQuoteSeparated?: true
  attachments?: AttachmentMeta[]
  /** Locally witnessed, unfinished Hermes prompt and its text-bearing stream row. */
  hermesInterrupted?: { sessionId: string; requestId: string; replyId: string }
  /** Gateway submission identity used to reconcile a lost prompt receipt. */
  hermesSubmissionId?: string
  /** In-memory identity kept after an interrupted turn settles, for history reconciliation only. */
  hermesSettledPartial?: { sessionId: string; replyId: string }
  /** Live / completed tool calls for this assistant turn. */
  tools?: ChatToolCall[]
  /** Inbound image/file parts (not the same as user AttachmentMeta). */
  media?: ChatMediaPart[]
}

export interface BotActivity {
  code: string
  text: string | null
  emoji: string | null
  busy: boolean
  ctaLabel?: string
}

/** An account row in the add-bot / add-account forms. */
export interface AccountDraft {
  /** Stable key for list rendering. */
  key: string
  /** Set when reusing an existing signed-in session from the adapter. */
  accountId?: string
  displayName: string
  handle: string
  importKey?: string
}

export type GroupChoice =
  | { kind: 'existing'; groupId: string }
  | { kind: 'new'; name: string; hermesGatewayGroup?: string }

export interface NewBotInput {
  /** Pre-assigned id (the login flow needs it before the bot exists). */
  id?: string
  platformId: PlatformId
  name: string
  hermesRuntime?: Pick<HermesProfileView, 'model' | 'provider'>
  hermesFace?: Bot['hermesFace']
  avatar?: string
  avatarShape?: string
  avatarColor?: string
  avatarEyeColor?: 'black' | 'white'
  emoji?: string
  description?: string
  /** Local notes (template starter brief). */
  notes?: string
  /** Defaults to the selected bot's group, then the first group. */
  group?: GroupChoice
  accounts: AccountDraft[]
  /** Batch import: add without selecting the bot or closing the add-bot dialog. */
  background?: boolean
}
