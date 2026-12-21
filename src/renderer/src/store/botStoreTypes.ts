import type { StoreApi } from 'zustand'
import type { AttachmentMeta, ConnectionStatus, IncomingMessage, PlatformId, SendReceipt } from '@adapters/types'
import { isHermesPromptSending } from '@/components/chat/hermesChatPresentation'
import { localizeText, t } from '@/lib/i18n'
import type { HermesBusySendMode } from './prefsStore'
import type { InterruptedTurns } from './interruptedTurns'
import type { AccountDraft, Bot, BotAccount, BotGroup, ChatMessage, ChatReplyTarget, NewBotInput } from '@/types'

export interface HermesReplyStatus {
  id: string
  unread: boolean
  historyId?: string
  historyAt?: number
  gateway?: boolean
  pendingRead?: boolean
}

export type HermesSendMode = HermesBusySendMode | 'steer-only'
export type HermesReplayOutcome = 'sent' | 'queued' | 'failed' | 'unconfirmed' | 'stale'

export interface ForceStopOffer {
  accountId: string
  botId: string
  sessionId?: string
  sessionKey?: string
  reason: string
}

export interface HermesAroundViewState {
  accountId: string
  sessionId: string
  anchorRowId: number
  firstRowId?: number
  lastRowId?: number
  messages: ChatMessage[]
  hasOlder: boolean
  hasNewer: boolean
  total: number
  offset: number
  loading?: boolean
  error?: string
}

export interface HermesLatestDescendantState {
  accountId: string
  requestedSessionId: string
  sessionId: string
  path: string[]
  changed: boolean
  checkedAt: number
}

export interface BotLastMessageMeta {
  lastId?: string
  lastRole?: ChatMessage['role']
  lastDelivery?: ChatMessage['delivery']
  lastCreatedAt?: number
  lastText?: string
  lastUserId?: string
  lastUserDelivery?: ChatMessage['delivery']
  lastUserCreatedAt?: number
  count: number
}

export interface SelectedGroupChat {
  group: string
  accountId: string
  loginVersion: number
  profile: string
  roomId: string
  classic?: boolean
}

export interface HermesBotState {
  hermesReplies: Record<string, HermesReplyStatus>
  hermesSessionViews: Record<string, { accountId: string; sessionId: string; viewId?: string }>
  readHermesReply: (scope: string, id: string) => void
  groups: BotGroup[]
  bots: Bot[]
  accounts: Record<string, BotAccount>
  /** Conversation per bot, keyed by bot id. */
  messages: Record<string, ChatMessage[]>
  /** Non-persisted lightweight index of each bot's tail message metadata. */
  botLastMessageMeta: Record<string, BotLastMessageMeta>
  /** Failed local sends in other sessions, keyed by bot, account and session. */
  inactiveFailedMessages: Record<string, ChatMessage[]>
  inactiveInterrupted: InterruptedTurns
  /** Bot ids whose reply is currently being generated. */
  typing: Record<string, boolean>
  /** In-flight stop for the current turn; never persisted. */
  stopping: Record<string, symbol>
  /** Per-account Muse agent.status phrase. */
  activity: Record<string, import('@/types').BotActivity>
  selectedBotId: string | null
  /** Non-persisted active group chat selection in main workspace; preserves selectedBotId as anchor. */
  selectedGroupChat: SelectedGroupChat | null
  collapsedGroups: Record<string, boolean>
  infoPanelOpen: boolean
  infoPanelWidth: number
  readingPaneWidth?: number
  /** Sidebar collapsed into compact icon rail (Grok Bot style). */
  sidebarCollapsed: boolean
  /** Sidebar width in px (dragged by its right edge). */
  sidebarWidth: number
  addBotOpen: boolean
  /** Optional platform pre-highlighted when opening AddBotDialog from Onboarding. */
  addBotInitialPlatform: PlatformId | null
  /** Bumped on every open so each add-bot flow starts fresh. */
  addBotKey: number
  /** Command palette (⌘K); `paletteQuery` seeds it when typing opens it. */
  paletteOpen: boolean
  paletteQuery: string
  paletteKey: number
  /** Open the dedicated Settings view in the main pane. */
  settingsOpen: boolean
  settingsTab: 'overview' | 'general' | 'hermes-accounts' | 'hermes-gateway'
  /** Active document/article opened in the right-side Split-Pane Document Canvas. */
  activeDocument: import('@/components/chat/NativeDocumentDialog').NativeDocumentTarget | null
  /** Pending quoted replies, keyed by the same bot/account/session scope as input drafts. */
  replyingTo: Record<string, ChatReplyTarget | undefined>
  hermesSessionErrors: Record<string, string | undefined>
  creatingHermesSessions: Record<string, symbol | undefined>
  /** Renderer-only ownership check shared with the pending navigation's receipt. */
  sessionNavigation?: { botId: string; accountId: string; action: 'create' | 'main'; ownsView: () => boolean }
  pendingSessionNavigation: (botId: string) => 'create' | 'main' | undefined
  /** A rewind can still truncate this session after the user leaves and returns. */
  rewindInFlight: ReadonlyMap<string, { accountId: string; sessionId: string }>
  pendingSessionRewind: (botId: string) => boolean
  /** Renderer-only: confirmed deletions outlive the list that submitted them. */
  deletedHermesSessions: ReadonlyMap<string, ReadonlySet<string>>
  chatActionErrors: Record<string, string | undefined>
  chatActionNotices: Record<string, string | undefined>
  forceStopOffers: Record<string, ForceStopOffer>
  forceStopPending: Record<string, boolean>
  hermesQueueHeld: Record<string, boolean>

  // Navigation & layout
  getCachedHermesTranscripts: () => ReadonlyMap<string, readonly ChatMessage[]>
  selectBot: (botId: string | null) => void
  selectGroupChat: (target: SelectedGroupChat | null) => void
  setActiveDocument: (doc: import('@/components/chat/NativeDocumentDialog').NativeDocumentTarget | null) => void
  setReplyTarget: (botId: string, target: ChatReplyTarget | null) => void
  deleteMessages: (botId: string, messageIds: string[]) => void
  toggleGroup: (groupId: string) => void
  /** Create a local sidebar section (Grok-like; not a host API). */
  addGroup: (name?: string) => string
  renameGroup: (groupId: string, name: string) => void
  /** Drop a section; its bots move to another section. Keeps at least one. */
  removeGroup: (groupId: string) => void
  moveBotToGroup: (botId: string, groupId: string) => void
  togglePinBot: (botId: string) => void
  /** Local drag-reorder: place `botId` before `beforeId` (or at end) inside `groupId`. */
  reorderBot: (botId: string, groupId: string, beforeId: string | null) => void
  toggleInfoPanel: () => void
  setSidebarLayout: (collapsed: boolean, width: number) => void
  setRightPaneWidth: (pane: 'details' | 'reading', width?: number) => void
  setAddBotOpen: (open: boolean, initialPlatform?: PlatformId | null) => void
  setSettingsOpen: (open: boolean, tab?: HermesBotState['settingsTab']) => void
  openPalette: (query?: string) => void
  closePalette: () => void
  /** Select the bot `offset` rows away in sidebar order (wraps). */
  selectAdjacentBot: (offset: number) => void

  // Creation
  /** Create a bot (and any new accounts/group), select it, and connect its accounts. */
  addBot: (input: NewBotInput) => string
  /** Batch-create multiple bots in a single store update. */
  addBots: (inputs: NewBotInput[]) => string[]
  addAccountsToBot: (botId: string, drafts: AccountDraft[]) => void
  renameBot: (botId: string, name: string) => void
  setBotAvatar: (botId: string, avatar: string | undefined) => void
  setBotCharacter: (botId: string, character: { shape?: string; color?: string | null; eyes?: Bot['avatarEyeColor'] | null }) => void
  /** Delete a bot; accounts no other bot uses are signed out and dropped. */
  removeBot: (botId: string) => Promise<void>

  // Conversation
  sendMessage: (botId: string, text: string, attachments?: AttachmentMeta[], combine?: boolean, busyMode?: HermesSendMode) => Promise<void>
  sendRewoundHermesMessage: (bot: Bot, text: string, onAccepted?: () => void) => Promise<HermesReplayOutcome>
  restoreUnassignedDraft: (botId: string, scope: string, source?: string) => boolean
  dismissUnassignedFailure: (botId: string, accountId: string, messageId: string, source?: string) => void
  cancelQueuedMessage: (botId: string, messageId: string) => void
  beginQueuedMessageEdit: (botId: string, messageId: string) => string | undefined
  editQueuedMessage: (botId: string, messageId: string, newText: string) => Promise<boolean>
  resumeHermesQueue: (botId: string) => Promise<boolean>
  moveQueuedMessageNext: (botId: string, messageId: string) => void
  prioritizeQueuedMessage: (botId: string, messageId: string) => Promise<void>
  guideQueuedMessage: (botId: string) => void
  keepHermesSendWindow: (botId: string) => void
  retryMessage: (botId: string, messageId: string, fallback?: 'current-settings') => Promise<void>
  receiveMessage: (message: IncomingMessage) => void
  /** Upsert a streaming assistant bubble (same id updated as deltas arrive). */
  applyMessageDelta: (messageId: string, conversationId: string, accountId: string, text: string, tools?: import('@/types').ChatToolCall[], media?: import('@/types').ChatMediaPart[], sessionId?: string, requestSessionKey?: string | null) => void
  setTyping: (botId: string, isTyping: boolean) => void
  finishReply: (botId: string, stalled?: boolean) => void
  setActivity: (accountId: string, activity: import('@/types').BotActivity | null) => void
  cancelGeneration: (botId: string, options?: { holdQueue?: boolean }) => Promise<boolean>
  forceInterruptGeneration: (botId: string, options?: { holdQueue?: boolean }) => Promise<boolean>
  clearForceStopOffer: (botId: string) => void
  clearChatActionNotice: (botId: string) => void
  refreshHermesChat: (
    botId: string,
    previewOnly?: boolean,
    afterTurnChange?: boolean,
    options?: { userInitiated?: boolean }
  ) => Promise<void>
  loadEarlierHermesChat: (botId: string, all?: boolean) => Promise<number>
  hermesHistoryOffsets: Record<string, number | null>
  hermesHistoryBackfilled: Record<string, true>
  hermesAroundViews?: Record<string, HermesAroundViewState | undefined>
  hermesLatestDescendants?: Record<string, HermesLatestDescendantState | undefined>
  loadHermesAroundMessage?: (botId: string, rowId: number, limit?: number) => Promise<void>
  pageHermesAroundMessages?: (botId: string, direction: 'older' | 'newer', limit?: number) => Promise<void>
  clearHermesAroundView?: (botId: string) => void
  checkHermesLatestDescendant?: (botId: string, sessionId?: string) => Promise<import('@shared/ipc').HermesLatestDescendantResult | null>
  branchHermesSession?: (
    botId: string,
    options?: {
      source?: { accountId: string; sessionId: string }
      throughMessageId?: number
      title?: string
      idempotencyKey?: string
      messages?: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>
    }
  ) => Promise<import('@shared/ipc').HermesBranchStoredResult | null>
  rewindHermesSession?: (
    botId: string,
    targetMessageId: number,
    onBlocked?: (reason: string) => void,
    onCommitted?: (result: import('@shared/ipc').HermesRewindSessionResult) => void
  ) => Promise<import('@shared/ipc').HermesRewindSessionResult | null>
  editAndResendHermesMessage?: (
    botId: string,
    targetMessageId: number,
    newText: string,
    onBlocked?: (reason: string) => void
  ) => Promise<boolean>
  regenerateHermesMessage?: (
    botId: string,
    assistantMessageId: string
  ) => Promise<boolean>
  retryLastHermesMessage: (bot: Bot, onAccepted?: () => void) => Promise<HermesReplayOutcome | 'not-rewound'>
  captureHermesSidebarRead?: () => (bot: Bot, sessionId: string) => boolean
  applySidebarSessionsSnapshot?: (
    accountId: string,
    snapshot: import('@shared/ipc').HermesSidebarSessionsResult,
    isCurrent?: (bot: Bot, sessionId: string) => boolean
  ) => { unmatchedBotIds: string[]; advancedBotIds: string[] } | void
  prefetchHermesSession?: (botId: string, sessionId?: string, expectedUpdatedAt?: number) => Promise<void>
  switchHermesSession: (botId: string, sessionId: string) => Promise<void>
  clearHermesSessionCache: (accountId?: string, sessionId?: string) => void
  finishHermesSessionDeletion: (botId: string, accountId: string, sessionId: string) => Promise<void>
  startNewHermesSession: (source: Bot | string, title?: string, deletionView?: () => boolean) => Promise<boolean>
  openMainHermesChat: (botId: string, excludedSessionId?: string, deletionView?: () => boolean) => Promise<void>

  // Bot details
  updateNotes: (botId: string, notes: string) => void
  addMemory: (botId: string, text: string) => void
  removeMemory: (botId: string, memoryId: string) => void

  // Accounts
  removeAccountFromBot: (botId: string, accountId: string, options?: { passive?: boolean }) => void
  setActiveAccount: (botId: string, accountId: string, options?: { passive?: boolean }) => void
  renameAccount: (accountId: string, displayName: string) => void
  /** Sign out: disconnect and clear cached auth state. */
  signOutAccount: (accountId: string) => Promise<void>
  /** Remove from bot and clear session. */
  removeAndClearAccount: (botId: string, accountId: string) => Promise<void>
  /** Sign out and remove an account that no longer belongs to any bot. */
  removeOrphanedAccount: (accountId: string) => Promise<void>
  setAccountStatus: (accountId: string, status: ConnectionStatus, detail?: string) => void
  completeAccountLogin: (accountId: string, signedIn: boolean, reason?: 'disconnect' | 'delete' | 'clear' | 'switch-user', recovery?: boolean) => void
  syncGatewaySignedOutState: (
    accounts: ReadonlyArray<Pick<import('@shared/ipc').HermesAuthStatus, 'accountId' | 'authMode' | 'signedIn'>>
  ) => void
  removeGateway: (accountIds: readonly string[]) => void
  resetBotSessionState: (botId: string, accountId?: string) => void
  markAccountAuthExpired: (accountIds: string[], detail: string) => void
  connectAccount: (accountId: string, source?: 'user' | 'auto', acceptResult?: () => boolean) => Promise<void>
  disconnectAccount: (accountId: string) => Promise<void>
  /** Wipe all stored Hermes credentials and keys. */
  clearAllCredentials: () => Promise<void>
  /** Wipe all credentials and reset workspace (bots, accounts, messages, groups) to factory defaults. */
  resetWorkspace: () => Promise<void>
}

export type BotStoreSet = StoreApi<HermesBotState>['setState']
export type BotStoreGet = StoreApi<HermesBotState>['getState']
export type BotStoreApi = StoreApi<HermesBotState>

export type HermesSend = {
  bot: Bot
  message: ChatMessage
  accountIsCurrent: () => boolean
  finish: () => void
  mergeMode?: HermesBusySendMode
  mergeText?: boolean
  externalSteer?: true
  /** Local pause belongs to this queued prompt even when its conversation is hidden. */
  held?: boolean
  checkNow?: () => void
  cancelled?: true
  cancelWait?: () => void
}
export type SendQueue = { entries: HermesSend[]; waiting: Set<() => void>; prioritizing?: HermesSend }
export type HermesBurst = {
  send: HermesSend
  timer?: ReturnType<typeof setTimeout>
  done: Promise<void>
  flush: () => void
  cancel: (discard?: boolean) => void
  extend: () => void
}

export const HERMES_QUEUE_STATUS_INTERVAL = 5_000
export const HERMES_BURST_PAUSE_MS = 350
export const HERMES_BURST_MAX_MS = 2_400
export const NO_REPLY_TEXT = '已送达，但没有收到回复'
export const SYNC_FAILED_TEXT = '对话同步失败，正在等待下次重试。'
export const MISSING_PROFILE_SEND_ERROR = '网关未列出此 Bot，消息未发送。'

export function hermesQueueReason(state: 'working' | 'waiting') {
  return state === 'waiting'
    ? t('上一轮正在等待操作，完成后自动发送')
    : t('上一轮仍在运行，完成后自动发送')
}

export const SIDEBAR_MIN = 240
export const SIDEBAR_MAX = 400
export const SIDEBAR_DEFAULT = 280
export const INFO_PANEL_DEFAULT = 300
export const RIGHT_PANE_MAX = 680
export const INFO_PANEL_MIN = 260
export const READING_PANE_MIN = 320

export function infoPanelWidth(width?: number): number {
  if (typeof width !== 'number' || !Number.isFinite(width)) return INFO_PANEL_DEFAULT
  return Math.round(Math.min(RIGHT_PANE_MAX, Math.max(INFO_PANEL_MIN, width)))
}

export function electronBridge() {
  if (typeof window === 'undefined') return undefined
  return window.electron
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? localizeText(error.message) : t('Something went wrong.')
}

export function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record
  const { [key]: _removed, ...rest } = record
  return rest
}

export function appendTurnMessage(list: ChatMessage[], message: ChatMessage): ChatMessage[] {
  if (message.delivery === 'queued' || list.at(-1)?.delivery !== 'queued') return [...list, message]
  const queued = list.findIndex(entry => entry.delivery === 'queued')
  return [...list.slice(0, queued), message, ...list.slice(queued)]
}

export function replyAfterSteers(list: ChatMessage[], index: number, reply: ChatMessage): ChatMessage[] | undefined {
  if (index < 0 || index === list.length - 1) return
  const end = list.findIndex((message, i) => i > index && message.delivery === 'queued')
  const tail = end < 0 ? list.length : end
  const steerMessages = list.slice(index + 1, tail)
  if (!steerMessages.length || !steerMessages.every(message => message.hermesSteer && message.accountId === reply.accountId)) return
  return [...list.slice(0, index), ...steerMessages,
    { ...reply, createdAt: Math.max(reply.createdAt, steerMessages.at(-1)!.createdAt) }, ...list.slice(tail)]
}

/** Local guard shared by deletion recovery and return-to-main. User creation also checks hermesSessionCreationReason. */
export function isHermesSessionCreationBlocked(state: HermesBotState, botId: string): boolean {
  return Boolean(state.creatingHermesSessions[botId]) || state.typing[botId] === true || isHermesPromptSending(state.messages[botId])
}

export type { SendReceipt }
