import { createId } from '@shared/id'
import { matchesSessionMutationReceipt, REWIND_UNCONFIRMED } from '@shared/hermesSessionMutation'
import { clarifyRecordScope, useHermesClarifyRecords } from './hermesClarifyRecords'
import { useClarifySubmissions } from './hermesClarifySubmissions'
import {
  parseHermesStoredRowId,
  sameBotAuthor,
  sanitizeHermesRelayPreview
} from '@shared/hermesChatVisibility'
import {
  HERMES_RECENT_HISTORY_LIMIT,
  MAX_BRANCH_MESSAGE_CONTENT_LENGTH,
  MAX_BRANCH_MESSAGES,
  type HermesBranchStoredResult,
  type HermesChatRpcRequest,
  type HermesLatestDescendantResult,
  type HermesRewindSessionResult,
  type HermesRpcResponse,
  type HermesSessionAroundResult,
  type HermesSessionSummary
} from '@shared/ipc'
import { asObj } from '@shared/parse'
import { clearSessionDrafts, composerScope } from '@/components/chat/composerDrafts'
import { isPaneDocumentTarget } from '@/components/chat/nestedDocumentTarget'
import { evictTimelineSnapshot } from '@/components/chat/timelineReadCache'
import { isHermesChatMessage, isHermesPromptSending } from '@/components/chat/hermesChatPresentation'
import { clearHermesChatImageCache } from '@/hooks/useHermesChatImage'
import { localizeText, t } from '@/lib/i18n'
import { canSendFromAccount, promoteBotInGroup } from '@/lib/selectors'
import { notifyHermesSessionMutated, onHermesSessionsChanged } from '@/services/hermesSessionChanges'
import type { Bot, ChatMessage } from '@/types'
import type { BotStoreRuntime } from './botStoreRuntime'
import { hasLostAttachments } from './delivery'
import { hermesLoginVersion, onHermesLoginChange } from './hermesLogin'
import { dashboardTextError, hermesReplayText } from './hermesMessageText'
import { findHermesRewindTurn, isHermesRegenerationReply, REWIND_SYNC_REQUIRED } from './hermesRewind'
import { hermesStatusSessionId, useHermesSessionActivity } from './hermesSessionActivity'
import { useHermesSessionDetails } from './hermesSessionDetails'
import { hermesSessionCreationReason } from './hermesSessionCreation'
import { forgetHermesSessionProvider } from './hermesSessionModel'
import { useHermesSubagentProgress } from './hermesSubagentProgress'
import { hermesHistory, mergeHydratedMessages } from './historyNormalizers'
import { dropInterrupted, interruptedRequest } from './interruptedTurns'
import { hermesConversationScope, hermesModelTargetKey, usePrefsStore } from './prefsStore'
import { safeParseKey } from './safeAuxStorage'
import {
  appendTurnMessage,
  electronBridge,
  errorMessage,
  isHermesSessionCreationBlocked,
  omitKey,
  SYNC_FAILED_TEXT,
  type HermesBotState,
  type HermesReplayOutcome,
  type BotStoreGet,
  type BotStoreSet,
  type HermesAroundViewState
} from './botStoreTypes'

type HermesSessionsSlice = Pick<
  HermesBotState,
  | 'readHermesReply'
  | 'selectBot'
  | 'refreshHermesChat'
  | 'loadEarlierHermesChat'
  | 'loadHermesAroundMessage'
  | 'pageHermesAroundMessages'
  | 'clearHermesAroundView'
  | 'checkHermesLatestDescendant'
  | 'branchHermesSession'
  | 'rewindHermesSession'
  | 'editAndResendHermesMessage'
  | 'regenerateHermesMessage'
  | 'retryLastHermesMessage'
  | 'captureHermesSidebarRead'
  | 'applySidebarSessionsSnapshot'
  | 'prefetchHermesSession'
  | 'clearHermesSessionCache'
  | 'finishHermesSessionDeletion'
  | 'switchHermesSession'
  | 'openMainHermesChat'
  | 'pendingSessionNavigation'
  | 'rewindInFlight'
  | 'pendingSessionRewind'
  | 'startNewHermesSession'
>

const BRANCH_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g
const MAX_CONCURRENT_PREFETCH = 2
const PREFETCH_COOLDOWN_MS = 8_000
const PREFETCH_HISTORY_LIMIT = 64
const MAX_HERMES_AROUND_LIMIT = 120
const MISSING_SESSION_TEXT = '该会话在网关端已不存在，请切换其他会话或新建对话'

export function latestMessageTimestamp(messages: readonly ChatMessage[] | undefined): number {
  if (!messages?.length) return 0
  let max = 0
  for (const msg of messages) {
    if (msg.createdAt > max) max = msg.createdAt
  }
  return max
}

function hasPendingLocalMessages(messages: readonly ChatMessage[] | undefined): boolean {
  return Boolean(messages?.some(m =>
    m.delivery === 'sending' ||
    m.delivery === 'queued' ||
    m.delivery === 'accepted' ||
    m.delivery === 'failed' ||
    m.delivery === 'no-reply' ||
    Boolean(m.hermesInterrupted)
  ))
}

function hasPendingRewindPrompt(messages: readonly ChatMessage[]) {
  return messages.some(m => m.role === 'user' && (m.delivery === 'sending' || m.delivery === 'queued'))
}

function rewindRange(bot: Bot, messages: readonly ChatMessage[], targetMessageId: number) {
  const cutIdx = messages.findIndex(message => {
    const rowId = parseHermesStoredRowId(message.id)
    return rowId !== undefined && rowId >= targetMessageId
  })
  const localFailures = cutIdx < 0 ? [] : messages.filter((message, index) =>
    index >= cutIdx && message.botId === bot.id && message.accountId === bot.activeAccountId &&
    message.role === 'user' && !message.botAuthor && message.delivery === 'failed' &&
    parseHermesStoredRowId(message.id) === undefined
  )
  return { cutIdx, localFailures }
}

function historyPreview(sessionId: string, last?: ChatMessage) {
  const cleaned = last?.text ? sanitizeHermesRelayPreview(last.text) : { text: '' }
  const botAuthor = last?.botAuthor ?? cleaned.botAuthor
  return {
    sessionId,
    text: cleaned.text || (last?.media?.length ? t('图片或附件') : ''),
    createdAt: last?.createdAt ?? 0,
    ...(botAuthor ? { botAuthor } : {})
  }
}

export function isBotTranscriptMissingUnreadReply(
  bot: Bot,
  messages: readonly ChatMessage[] | undefined,
  hermesReplies: Readonly<Record<string, { id: string; unread: boolean }>> | undefined
): boolean {
  if (!hermesReplies) return false
  const statusSessionId = hermesStatusSessionId(bot)
  const scope = hermesConversationScope(statusSessionId ? { ...bot, activeSessionId: statusSessionId } : bot)
  const reply = hermesReplies[scope]
  if (!reply?.unread || !reply.id) return false
  if (!messages?.length) return true
  return !messages.some(message => message.role === 'bot' && (message.id === reply.id || message.renderKey === reply.id))
}

function normalizePreviewCompare(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function stripTrailingEllipsis(value: string): string {
  return value.replace(/(?:\.\.\.|…)+$/, '').trimEnd()
}

export function previewTextMatchesMessage(previewRaw: string, message: ChatMessage): boolean {
  const preview = normalizePreviewCompare(previewRaw)
  if (!preview) return true
  const cleaned = message.text ? sanitizeHermesRelayPreview(message.text, 0).text : ''
  const localRaw = cleaned || (message.media?.length ? t('图片或附件') : '') ||
    (message.attachments?.length ? `📎 ${message.attachments[0]!.name}` : '')
  const local = normalizePreviewCompare(localRaw)
  if (!local) return false
  if (local === preview) return true
  if (!cleaned && message.media?.length && (preview === '图片或附件' || preview === t('图片或附件'))) return true
  const strippedPreview = stripTrailingEllipsis(preview)
  const matchesSegment = (segment: string) => {
    if (segment === preview) return true
    if (strippedPreview !== preview && strippedPreview.length > 0 && segment.startsWith(strippedPreview)) return true
    if (preview.length >= 20 && segment.startsWith(preview)) return true
    return false
  }
  if (matchesSegment(local)) return true
  // Streamed replies merged with an earlier pre-tool preamble keep the server's final reply
  // as a trailing paragraph of `message.text` while `hermesPreview` may only hold that final
  // paragraph (possibly truncated). Match against trailing line boundaries as well.
  if (cleaned) {
    let idx = cleaned.indexOf('\n')
    while (idx >= 0) {
      const tail = normalizePreviewCompare(cleaned.slice(idx + 1))
      if (tail && matchesSegment(tail)) return true
      idx = cleaned.indexOf('\n', idx + 1)
    }
  }
  return false
}

export function isBotTranscriptBehindPreview(
  bot: Bot,
  messages: readonly ChatMessage[] | undefined,
  hermesReplies?: Readonly<Record<string, { id: string; unread: boolean }>>
): boolean {
  if (isBotTranscriptMissingUnreadReply(bot, messages, hermesReplies)) return true
  const preview = bot.hermesPreview
  if (!preview?.sessionId) return false
  if (bot.activeSessionId && bot.activeSessionId !== preview.sessionId) return false
  if (!messages?.length) return true
  const lastVisible = messages.findLast(isHermesChatMessage)
  if (!lastVisible) {
    return preview.createdAt > 0 || Boolean(preview.text.trim())
  }
  const effectiveLocalTs = Math.max(lastVisible.createdAt, latestMessageTimestamp(messages))
  if (preview.createdAt > 0) {
    if (preview.createdAt > effectiveLocalTs) return true
    if (preview.createdAt >= lastVisible.createdAt && preview.text.trim() && !previewTextMatchesMessage(preview.text, lastVisible)) {
      return true
    }
  }
  return false
}

function aroundBoundary(
  pagination: HermesSessionAroundResult['pagination'] | undefined,
  messages: ChatMessage[],
  direction: 'older' | 'newer'
) {
  const older = direction === 'older'
  const raw = older ? pagination?.firstRowId : pagination?.lastRowId
  if (raw !== undefined && Number.isSafeInteger(raw) && raw > 0) return raw
  // Legacy replies have only the displayed rows.
  for (let i = 0; i < messages.length; i++) {
    const id = parseHermesStoredRowId(messages[older ? i : messages.length - 1 - i]!.id)
    if (id !== undefined) return id
  }
  return undefined
}

function mergeAroundMessages(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>()
  for (const msg of existing) byId.set(msg.id, msg)
  for (const msg of incoming) byId.set(msg.id, msg)
  const merged = Array.from(byId.values())
  merged.sort((a, b) => {
    const rowA = parseHermesStoredRowId(a.id)
    const rowB = parseHermesStoredRowId(b.id)
    if (rowA !== undefined && rowB !== undefined) return rowA - rowB
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
    return 0
  })
  return merged
}

function buildBranchMessages(
  bot: Bot,
  aroundMessages: ChatMessage[] | undefined,
  mainMessages: ChatMessage[] | undefined,
  throughMessageId: number
): Array<{ role: 'user' | 'assistant' | 'system'; content: string }> | undefined {
  // The same turn can have live IDs in the transcript and stored IDs in the
  // search window. Only stored IDs establish identity and order at the cut.
  const rows = new Map<number, ChatMessage>()
  for (const page of [aroundMessages, mainMessages]) {
    for (const msg of page ?? []) {
      if (msg.botId !== bot.id || msg.accountId !== bot.activeAccountId) continue
      const row = parseHermesStoredRowId(msg.id)
      if (row !== undefined && row <= throughMessageId) rows.set(row, msg)
    }
  }
  const eligible = [...rows].filter(([, msg]) =>
    msg.delivery !== 'queued' && msg.delivery !== 'failed' && msg.delivery !== 'sending' &&
    msg.delivery !== 'accepted' && msg.delivery !== 'no-reply'
  ).sort(([a], [b]) => a - b)
  if (eligible.at(-1)?.[0] !== throughMessageId) return undefined
  const out: Array<{ role: 'user' | 'assistant' | 'system'; content: string }> = []
  for (const [, msg] of eligible) {
    const cleaned = hermesReplayText(msg).replace(BRANCH_CONTROL_CHARS_RE, '').trim()
    if (!cleaned) continue
    out.push({
      role: msg.role === 'user' ? 'user' : 'assistant',
      content: cleaned.length > MAX_BRANCH_MESSAGE_CONTENT_LENGTH
        ? cleaned.slice(0, MAX_BRANCH_MESSAGE_CONTENT_LENGTH)
        : cleaned
    })
  }
  return out.length > MAX_BRANCH_MESSAGES ? out.slice(-MAX_BRANCH_MESSAGES) : out
}

function normalizeProfileName(profile?: string | null): string {
  const trimmed = typeof profile === 'string' ? profile.trim() : ''
  return trimmed || 'default'
}

function parseSessionTimestampMs(value?: string | number | null): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return 0
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric)
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }
  return 0
}

function serverHasMoreRows(data: unknown): boolean {
  const obj = asObj(data)
  if (!obj) return false
  if (typeof obj.nextOffset === 'number' && obj.nextOffset > 0) return true
  if (typeof obj.nextCursor === 'string' && obj.nextCursor.trim()) return true
  if (obj.hasMore === true) return true
  if (obj.nextOffset === null && (obj.hasMore === false || obj.hasMore === undefined)) return false
  return typeof obj.total === 'number' && obj.total > 0
}

export function createBotStoreHermesSessionsSlice(
  set: BotStoreSet,
  get: BotStoreGet,
  rt: BotStoreRuntime,
  selectionProbeHolds: ReadonlySet<(accountId: string) => boolean>
): HermesSessionsSlice {
  const {
    watchSelectedBot,
    patchBot,
    sessionSelections,
    aroundViewRequests,
    latestDescendantRequests,
    omitAroundAndDescendant,
    markSessionSelection,
    isCurrentSession,
    hermesHistoryRequests,
    hermesHistoryRefreshes,
    latestHermesHistoryRead,
    nextHistoryReadSequence,
    hermesReadWrites,
    hermesReadAcks,
    writeRead,
    hermesHistoryKey,
    finishHermesHistoryRead,
    transcriptTransitions,
    watchAccount,
    hermesHistoryCursors,
    olderHistoryReads,
    previewDiscovery,
    sidebarSessionWatermarks,
    pendingSidebarWatermarks,
    historyOverlaps,
    hermesCacheKey,
    recordHistoryOffset,
    cacheHermesTranscript,
    getCachedHermesMessages,
    dropHermesSessionCache,
    profileIsMissing,
    adoptHermesSession,
    clearedSession,
    setFreshSession,
    selectDiscoveredSession,
    commitHistory,
    ensureAccountLive,
    setHermesSessionError,
    setChatActionError,
    setChatActionNotice,
    cancelHermesSendsForSession
  } = rt
  // Losing a selection or login invalidates a navigation permanently. Typing,
  // connection status and deletion recovery are checked only when applying a result.
  const beginNavigation = (bot: Bot, action: 'create' | 'main') => {
    const { id: botId, activeAccountId: accountId } = bot
    const selectedBot = watchSelectedBot(botId)
    const accountIsCurrent = watchAccount(accountId)
    const loginVersion = hermesLoginVersion(accountId)
    const selection = markSessionSelection(botId)
    const ownsView = () => selectedBot() && accountIsCurrent() &&
      hermesLoginVersion(accountId) === loginVersion && isCurrentSession(bot, selection)
    return { botId, accountId, selection, action, ownsView }
  }
  const branchInFlight = new Map<string, { signature: string; promise: Promise<HermesBranchStoredResult | null> }>()
  const returnToMainTargets = new Map<string, { accountId: string; loginVersion: number; sessionId: string }>()
  const returningToMainBots = new Set<string>()
  const rememberReturnToMainTarget = (bot: Bot, nextSessionId?: string) => {
    if (!bot.hermesFace) return
    const loginVersion = hermesLoginVersion(bot.activeAccountId)
    const deleted = get().deletedHermesSessions.get(bot.activeAccountId)
    const existing = returnToMainTargets.get(bot.id)
    if (
      existing &&
      existing.accountId === bot.activeAccountId &&
      existing.loginVersion === loginVersion &&
      !deleted?.has(existing.sessionId)
    ) {
      return
    }
    const previousId = bot.activeSessionId && !bot.activeSessionId.startsWith('draft_')
      ? bot.activeSessionId
      : (bot.hermesPreview?.sessionId && !bot.hermesPreview.sessionId.startsWith('draft_')
          ? bot.hermesPreview.sessionId
          : undefined)
    if (previousId && previousId !== nextSessionId && !deleted?.has(previousId)) {
      returnToMainTargets.set(bot.id, { accountId: bot.activeAccountId, loginVersion, sessionId: previousId })
    }
  }
  const rewindKey = (botId: string, accountId: string) =>
    JSON.stringify([botId, accountId, hermesLoginVersion(accountId)])
  // Keep only live reads, not a revision per session ever visited. A confirmed truncation
  // invalidates these snapshots even when selection and login have not changed.
  const historyReads = new Set<{ botId: string; accountId: string; sessionId?: string; invalidate: () => void }>()
  const beginHistoryRead = (bot: Bot, sessionId?: string, onInvalidate?: () => void) => {
    const { id: botId, activeAccountId: accountId } = bot
    const accountIsCurrent = watchAccount(accountId)
    const loginVersion = hermesLoginVersion(accountId)
    let invalidated = false
    let endLoad: (() => void) | undefined
    const read = {
      botId,
      accountId,
      sessionId,
      loginVersion,
      current: (): boolean => !invalidated && accountIsCurrent() && hermesLoginVersion(accountId) === loginVersion &&
        !(read.sessionId && get().deletedHermesSessions.get(accountId)?.has(read.sessionId)),
      beginDiscovery: () => {
        const activity = useHermesSessionActivity.getState()
        activity.beginDiscovery(botId)
        endLoad = () => activity.endDiscovery(botId)
      },
      beginLoad: (key: string, foreground: boolean) => {
        const activity = useHermesSessionActivity.getState()
        activity.beginHistoryLoad(key)
        if (foreground) activity.beginForegroundSync(key)
        endLoad = () => {
          if (foreground) activity.endForegroundSync(key)
          activity.endHistoryLoad(key)
        }
      },
      endLoad: () => {
        const release = endLoad
        endLoad = undefined
        release?.()
      },
      finish: (followUp?: Promise<void>) => {
        read.endLoad()
        // A late sessionLiveStatus can still write unread/turn state after the list has rendered.
        if (followUp) void followUp.then(() => historyReads.delete(read))
        else historyReads.delete(read)
      },
      invalidate: () => {
        invalidated = true
        read.finish()
        onInvalidate?.()
      }
    }
    historyReads.add(read)
    return read
  }
  const invalidateHistory = (accountId?: string, sessionId?: string, botId?: string) => {
    for (const read of historyReads) {
      if (botId && read.botId !== botId || accountId && read.accountId !== accountId ||
          sessionId && read.sessionId !== sessionId) continue
      read.invalidate()
    }
  }

  const prefetchInFlight = new Map<string, { promise: Promise<HermesRpcResponse | undefined>; startEpoch: number }>()
  const prefetchRecentAt = new Map<string, { at: number; epoch: number }>()
  const prefetchInvalidatedEpoch = new Map<string, number>()
  let prefetchEpoch = 0
  let prefetchInvalidatedFloor = 0

  const markPrefetchInvalidated = (accountId: string, sessionId?: string) => {
    prefetchEpoch += 1
    const targetKey = JSON.stringify([accountId, sessionId ?? '*'])
    prefetchInvalidatedEpoch.delete(targetKey)
    prefetchInvalidatedEpoch.set(targetKey, prefetchEpoch)
    while (prefetchInvalidatedEpoch.size > 256) {
      const oldestKey = prefetchInvalidatedEpoch.keys().next().value
      if (oldestKey === undefined) break
      const oldestVal = prefetchInvalidatedEpoch.get(oldestKey) ?? 0
      prefetchInvalidatedFloor = Math.max(prefetchInvalidatedFloor, oldestVal)
      prefetchInvalidatedEpoch.delete(oldestKey)
    }
  }

  const latestPrefetchInvalidationEpoch = (accountId: string, sessionId: string): number => {
    const accountWide = prefetchInvalidatedEpoch.get(JSON.stringify([accountId, '*'])) ?? 0
    const specific = prefetchInvalidatedEpoch.get(JSON.stringify([accountId, sessionId])) ?? 0
    return Math.max(prefetchInvalidatedFloor, accountWide, specific)
  }

  const dropPrefetchMatching = (predicate: (accountId: string, sessionId: string) => boolean) => {
    for (const key of [...prefetchInFlight.keys()]) {
      try {
        const [, account, session] = JSON.parse(key) as [string, string, string, number]
        if (predicate(account, session)) prefetchInFlight.delete(key)
      } catch {
        prefetchInFlight.delete(key)
      }
    }
    for (const key of [...prefetchRecentAt.keys()]) {
      try {
        const [, account, session] = JSON.parse(key) as [string, string, string, number]
        if (predicate(account, session)) prefetchRecentAt.delete(key)
      } catch {
        prefetchRecentAt.delete(key)
      }
    }
  }

  // Re-login or pointing an existing account at another gateway invalidates prefetched reads immediately.
  onHermesLoginChange(changed => {
    const flights = get().rewindInFlight
    if (flights.size) {
      const remaining = new Map(flights)
      for (const [key, flight] of flights) if (changed(flight.accountId)) remaining.delete(key)
      if (remaining.size !== flights.size) set({ rewindInFlight: remaining })
    }
    for (const read of historyReads) if (changed(read.accountId)) read.invalidate()
    dropPrefetchMatching((accountId) => changed(accountId))
    for (const key of [...prefetchInvalidatedEpoch.keys()]) {
      try {
        const [account] = JSON.parse(key) as [string, string]
        if (changed(account)) prefetchInvalidatedEpoch.delete(key)
      } catch {
        prefetchInvalidatedEpoch.delete(key)
      }
    }
    for (const [botId, entry] of returnToMainTargets) {
      if (changed(entry.accountId)) returnToMainTargets.delete(botId)
    }
  })

  // Gateway push events and local mutations invalidate prefetch freshness and evict stale in-flight entries immediately.
  onHermesSessionsChanged((accountIds, sessionIds) => {
    const accountSet = new Set(accountIds)
    const sessionSet = sessionIds?.length ? new Set(sessionIds) : undefined
    for (const accountId of accountSet) {
      if (sessionSet) {
        for (const sessionId of sessionSet) markPrefetchInvalidated(accountId, sessionId)
      } else {
        markPrefetchInvalidated(accountId, undefined)
      }
    }
    dropPrefetchMatching(
      (accountId, sessionId) => accountSet.has(accountId) && (!sessionSet || sessionSet.has(sessionId))
    )
  })

  type ReplayRequest =
    | { kind: 'edit'; rowId: number; text: string }
    | { kind: 'regenerate'; assistantId: string }
    | { kind: 'retry'; bot: Bot }

  // A rejected rewind can be attempted again. Once it succeeds, only the new
  // local message can be retried, never the command against an earlier turn.
  const replay = async (
    botId: string,
    request: ReplayRequest,
    onBlocked?: (reason: string) => void,
    onAccepted?: () => void
  ): Promise<HermesReplayOutcome | 'blocked' | 'not-rewound'> => {
    const state = get()
    const bot = state.bots.find(row => row.id === botId)
    const sessionId = bot?.activeSessionId
    if (!bot || bot.platformId !== 'hermes' || !bot.hermesFace || !sessionId) return 'not-rewound'
    const accountId = bot.activeAccountId
    if (request.kind === 'retry' &&
        (request.bot.activeAccountId !== accountId || request.bot.activeSessionId !== sessionId)) return 'not-rewound'
    const viewIsCurrent = watchSelectedBot(botId)
    const accountIsCurrent = watchAccount(accountId)
    const selection = sessionSelections.get(botId)
    const loginVersion = hermesLoginVersion(accountId)
    const current = () => viewIsCurrent() && accountIsCurrent() &&
      hermesLoginVersion(accountId) === loginVersion && isCurrentSession(bot, selection) &&
      !profileIsMissing(botId) && !get().deletedHermesSessions.get(accountId)?.has(sessionId)
    if (!current()) return 'not-rewound'

    const block = (reason: string) => {
      if (onBlocked) onBlocked(reason)
      else setChatActionError(botId, reason)
      return 'blocked' as const
    }
    const messages = state.messages[botId] ?? []
    if (hasPendingRewindPrompt(messages)) {
      return block(t('请等当前消息发送完成后再重发'))
    }
    const around = state.hermesAroundViews?.[botId]
    const visible = around?.accountId === accountId && around.sessionId === sessionId ? around.messages : undefined
    let target: ChatMessage | undefined
    if (request.kind === 'edit') {
      if (!request.text.trim()) return block(t('请输入有效的消息内容'))
      const matches = (m: ChatMessage) => parseHermesStoredRowId(m.id) === request.rowId
      target = visible?.find(matches) ?? messages.find(matches)
    } else {
      // Regenerate follows the selected reply, even in a search window.
      // /retry always follows the latest turn in the active transcript.
      let list = messages
      let end = list.length
      if (request.kind === 'regenerate') {
        if (visible?.some(m => m.id === request.assistantId)) list = visible
        end = list.findIndex(m => m.id === request.assistantId)
        if (end < 0) return block(t('找不到要重新生成的回复消息'))
        if (!isHermesRegenerationReply(list[end]!)) return block(t('只能重新生成此 Bot 对你的回复'))
      }
      const turn = findHermesRewindTurn(list, 1, end)
      if (turn.status === 'unsynced') return block(t(REWIND_SYNC_REQUIRED))
      if (turn.status === 'ready') target = turn.message
    }
    const rowId = target && parseHermesStoredRowId(target.id)
    if (!target || target.role !== 'user' || target.botAuthor || rowId === undefined) {
      return block(request.kind === 'regenerate'
        ? t('找不到带服务端行号的上一条用户消息，无法重新生成')
        : t('当前会话没有可重新发送的服务端历史消息'))
    }
    if (target.attachments?.length || target.media?.length) {
      return block(t('包含附件的消息暂不支持直接重新生成/编辑重发，请先回退或重新发送'))
    }
    if (request.kind !== 'edit' && !target.text.trim()) return block(t('上一条用户消息没有可重新发送的文本内容'))

    const localText = request.kind === 'edit' ? request.text : hermesReplayText(target)
    const reason = dashboardTextError({ text: localText })
    if (reason) return block(reason)

    // A null return can mean the view changed *after* the gateway removed the turn.
    // Keep that fact separate from permission to send again in the current view.
    let committed: HermesRewindSessionResult | undefined
    const rewound = await get().rewindHermesSession?.(botId, rowId, onBlocked, result => { committed = result })
    const result = rewound ?? committed
    // Stale before the rewind is confirmed leaves the command retryable.
    // After confirmation only the recovered message may be retried.
    if (!result) return current() ? 'blocked' : 'not-rewound'
    const text = request.kind !== 'edit' && result.targetText?.trim() ? result.targetText : localText
    if (!current() || !rewound) {
      const owner = get().bots.find(row => row.id === botId && row.activeAccountId === accountId)
      if (owner && accountIsCurrent() && hermesLoginVersion(accountId) === loginVersion &&
          !get().deletedHermesSessions.get(accountId)?.has(sessionId)) {
        const failed: ChatMessage = {
          id: createId('msg'), accountId, botId, role: 'user', text, createdAt: Date.now(),
          delivery: 'failed', error: t('已回退，切换会话后消息未发出，可重试')
        }
        const scope = hermesConversationScope(bot)
        set(state => {
          if (owner.activeSessionId === sessionId) {
            return { messages: { ...state.messages, [botId]: appendTurnMessage(state.messages[botId] ?? [], failed) } }
          }
          const saved = state.inactiveFailedMessages
          return { inactiveFailedMessages: { ...saved, [scope]: [...(saved[scope] ?? []), failed] } }
        })
      }
      return 'stale'
    }
    const outcome = onAccepted
      ? await get().sendRewoundHermesMessage(bot, text, () => { if (current()) onAccepted() })
      : await get().sendRewoundHermesMessage(bot, text)
    return current() ? outcome : 'stale'
  }

  return {
    readHermesReply: (scope, id) => {
      const state = get()
      const reply = state.hermesReplies[scope]
      if (!reply?.unread || reply.id !== id) return
      set({ hermesReplies: { ...state.hermesReplies, [scope]: { ...reply, unread: false, pendingRead: true } } })
      if (!reply.gateway || reply.historyId !== id || hermesReadWrites.has(scope)) return
      const bot = state.bots.find(candidate => candidate.id === state.selectedBotId && hermesConversationScope(candidate) === scope)
      if (bot?.activeSessionId && !bot.hermesProfileMissing) writeRead(scope, bot.activeAccountId, bot.activeSessionId, id)
    },

    selectBot: (botId) => {
      let unacceptedPrefetch = false
      set((state) => {
        const targetBot = state.bots.find((b) => b.id === botId)
        let nextAccounts = state.accounts
        if (targetBot) {
          for (const accId of targetBot.accountIds) {
            const acc = nextAccounts[accId]
            if (acc && (acc.unread ?? 0) > 0) {
              nextAccounts = {
                ...nextAccounts,
                [accId]: { ...acc, unread: 0 }
              }
            }
          }
        }
        let nextMessages = state.messages
        if (botId && targetBot?.platformId === 'hermes' && targetBot.activeSessionId) {
          const existing = state.messages[botId]
          const cached = getCachedHermesMessages(targetBot.id, targetBot.activeAccountId, targetBot.activeSessionId)
          if (cached?.length) {
            if (!hasPendingLocalMessages(existing)) {
              const cachedLatest = latestMessageTimestamp(cached)
              const existingLatest = latestMessageTimestamp(existing)
              if (!existing?.length || cachedLatest > existingLatest || (cachedLatest === existingLatest && cached.length > existing.length)) {
                const hasSettledPartial = existing?.some(m => Boolean(m.hermesSettledPartial))
                const nextList = hasSettledPartial && existing?.length
                  ? mergeHydratedMessages(existing, cached, existing, true, true, {
                    sessionId: targetBot.activeSessionId,
                    ...(existing.some(m => m.id.startsWith('hermes_')) && !historyOverlaps(existing, cached)
                      ? { replaceNonOverlappingRemote: true } : {})
                  })
                  : cached
                nextMessages = { ...state.messages, [botId]: nextList }
                if (nextList !== cached) cacheHermesTranscript(targetBot, nextList)
              } else if (existing?.length) {
                const existingIds = new Set(existing.map((m) => m.id))
                if (cached.some((m) => m.id.startsWith('hermes_') && !existingIds.has(m.id))) {
                  unacceptedPrefetch = true
                }
              }
            } else {
              unacceptedPrefetch = true
            }
          }
        }
        const prevBotId = state.selectedBotId
        const clearedPrev = prevBotId && prevBotId !== botId ? omitAroundAndDescendant(state, [prevBotId]) : {}
        return {
          ...clearedPrev,
          selectedBotId: botId,
          selectedGroupChat: null,
          messages: nextMessages,
          settingsOpen: false,
          activeDocument:
            state.activeDocument && targetBot?.accountIds.includes(state.activeDocument.accountId) &&
            (!isPaneDocumentTarget(state.activeDocument) || state.selectedBotId === botId)
              ? state.activeDocument
              : null,
          accounts: nextAccounts,
          bots: state.bots.map((b) => (b.id === botId && b.unread > 0 ? { ...b, unread: 0 } : b))
        }
      })
      if (botId) {
        const nextBot = get().bots.find((b) => b.id === botId)
        if (nextBot?.hermesProfileMissing) return
        const currentMessages = get().messages[botId]
        const hasPending = hasPendingLocalMessages(currentMessages)
        if ((unacceptedPrefetch || hasPending) && nextBot?.platformId === 'hermes' && nextBot.activeSessionId) {
          useHermesSessionActivity.getState().clearHistoryReads(nextBot.activeAccountId, nextBot.activeSessionId)
        }
        const nextAcc = nextBot ? get().accounts[nextBot.activeAccountId] : undefined
        if (nextAcc && (nextAcc.status === 'offline' || nextAcc.status === 'error') && !nextAcc.pending) {
          if (![...selectionProbeHolds].some(held => held(nextAcc.id))) void get().connectAccount(nextAcc.id, 'auto')
        } else if (nextBot?.platformId === 'hermes' && nextBot.hermesFace &&
            (!nextBot.activeSessionId || !(currentMessages?.length) || hasPending || unacceptedPrefetch ||
              isBotTranscriptBehindPreview(nextBot, currentMessages, get().hermesReplies)) &&
            nextAcc && (nextAcc.status === 'online' || nextAcc.status === 'busy' || nextAcc.status === 'attention')) {
          void get().refreshHermesChat(botId, false, false, { userInitiated: true }).catch(() => undefined)
        }
      }
    },

    refreshHermesChat: async (botId, previewOnly = false, afterTurnChange = false, options) => {
      const bot = get().bots.find(b => b.id === botId)
      const rpc = electronBridge()?.hermes?.rpc
      const account = get().accounts[bot?.activeAccountId ?? '']
      if (!bot || bot.platformId !== 'hermes' || bot.hermesProfileMissing || !rpc || get().typing[botId] ||
          bot.activeSessionId?.startsWith('draft_') || (!bot.activeSessionId && bot.hermesSessionKey)) return
      if (account?.connectionGate === 'manual' || (account?.status === 'offline' && account?.connectionGate)) return
      const accountId = bot.activeAccountId
      const selection = sessionSelections.get(botId)
      let sessionId = bot.activeSessionId
      const previousDiscovery = previewDiscovery.get(botId)
      if (previewOnly && !sessionId && previousDiscovery?.accountId === accountId &&
          previousDiscovery.sessionId === bot.hermesPreview?.sessionId && previousDiscovery.expiresAt > Date.now() &&
          !get().deletedHermesSessions.get(accountId)?.has(previousDiscovery.sessionId)) {
        sessionId = previousDiscovery.sessionId
      }
      const userInitiated = !previewOnly && options?.userInitiated === true
      const key = hermesHistoryKey(bot, previewOnly)
      if (userInitiated && get().chatActionErrors[botId] === SYNC_FAILED_TEXT) {
        setChatActionError(botId)
      }
      const recovery = interruptedRequest(bot, get().messages[botId])
      if (recovery) {
        // A sessions.changed push can start either read between typing=false
        // and the send's rejection. Bind it before coalescing the recovery so
        // a later turn cannot make the old read current again.
        for (const preview of [false, true]) {
          const pending = hermesHistoryRequests.get(hermesHistoryKey(bot, preview))
          if (pending?.current()) pending.recovery ??= recovery
        }
      }
      const reading = hermesHistoryRequests.get(key)
      if (reading?.current()) {
        if (afterTurnChange || userInitiated) {
          const prev = hermesHistoryRefreshes.get(reading.request)
          hermesHistoryRefreshes.set(reading.request, {
            afterTurnChange: Boolean(prev?.afterTurnChange || afterTurnChange),
            userInitiated: Boolean(prev?.userInitiated || userInitiated)
          })
        }
        return
      }
      const read = beginHistoryRead(bot, sessionId)
      const pending = {
        request: Symbol(), recovery,
        current: (): boolean => read.current() && isCurrentSession(bot, selection) && !profileIsMissing(botId) &&
          !get().typing[botId] && (!pending.recovery || interruptedRequest(bot, get().messages[botId]) === pending.recovery)
      }
      const { request, current } = pending
      hermesHistoryRequests.set(key, pending)
      const before = get().messages[botId] ?? []
      const originalBefore = before
      let commitBaseline = before
      let refreshTarget = current
      const activityStore = !previewOnly ? useHermesSessionActivity.getState() : undefined
      let statusCheck: Promise<void> | undefined
      try {
        if (!sessionId) {
          if (activityStore) read.beginDiscovery()
          let result
          let fallbackList: { ok?: boolean; data?: unknown } | undefined
          try {
            result = await rpc({ accountId, op: 'listSessions', limit: 200, mainOnly: true })
            if (current() && result.ok && Array.isArray(result.data)) {
              const deleted = get().deletedHermesSessions.get(accountId)
              const canonical = result.data.find(row => row?.title === 'Bot Chat' && !row.archived && !deleted?.has(row.id))
              const previewCandidate =
                bot.hermesPreview?.sessionId &&
                !bot.hermesPreview.sessionId.startsWith('draft_') &&
                !deleted?.has(bot.hermesPreview.sessionId)
                  ? bot.hermesPreview.sessionId
                  : undefined
              if (!canonical?.id && !previewCandidate && result.data.length === 0) {
                fallbackList = await Promise.resolve(rpc({ accountId, op: 'listSessions', limit: 20 })).catch(() => undefined)
              }
            }
          } finally {
            read.endLoad()
          }
          if (!current()) return
          if (!result.ok || !Array.isArray(result.data)) throw new Error(SYNC_FAILED_TEXT)
          const deleted = get().deletedHermesSessions.get(accountId)
          const chat = result.data.find(row => row?.title === 'Bot Chat' && !row.archived && !deleted?.has(row.id))
          let discoveredId: string | undefined = typeof chat?.id === 'string' && chat.id ? chat.id : undefined
          if (!discoveredId) {
            const previewCandidate =
              bot.hermesPreview?.sessionId &&
              !bot.hermesPreview.sessionId.startsWith('draft_') &&
              !deleted?.has(bot.hermesPreview.sessionId)
                ? bot.hermesPreview.sessionId
                : undefined
            if (previewCandidate) {
              discoveredId = previewCandidate
            } else if (fallbackList?.ok && Array.isArray(fallbackList.data)) {
              const fallback = fallbackList.data.find(
                row =>
                  typeof row?.id === 'string' &&
                  row.id &&
                  !row.archived &&
                  !deleted?.has(row.id) &&
                  !['tool', 'kanban', 'cron'].includes(row.source || '')
              )
              if (fallback?.id) discoveredId = fallback.id as string
            }
          }
          if (!discoveredId) {
            previewDiscovery.delete(botId)
            if (bot.hermesPreview && !bot.activeSessionId) patchBot(botId, () => ({ hermesPreview: undefined }))
            activityStore?.markDiscoveredEmpty(botId, true)
            if (!previewOnly && get().chatActionErrors[botId] === SYNC_FAILED_TEXT) setChatActionError(botId)
            return
          }
          activityStore?.markDiscoveredEmpty(botId, false)
          sessionId = discoveredId
          read.sessionId = sessionId
          // A cached session can still respond after it is archived or another Bot Chat takes its place.
          if (previewOnly) previewDiscovery.set(botId, { accountId, sessionId, expiresAt: Date.now() + 120_000 })
          if (bot.hermesPreview?.sessionId !== sessionId) {
            const discovered = sessionId
            patchBot(botId, () => ({ hermesPreview: { sessionId: discovered, text: '', createdAt: 0 } }))
          }
        }
        const paged = !previewOnly && !!bot.hermesFace
        const checkOverlap = paged && !!bot.activeSessionId &&
          (before.length >= HERMES_RECENT_HISTORY_LIMIT || before.some(message => message.id.startsWith('hermes_')))
        const historySessionId = sessionId
        const historyRequest = { accountId, op: 'getSessionMessages' as const, sessionId: historySessionId, previewOnly,
          ...(bot.hermesFace ? { includeReadState: true } : {}) }
        if (activityStore) read.beginLoad(hermesModelTargetKey(accountId, sessionId), userInitiated)
        const started = performance.now()
        let sequence = nextHistoryReadSequence()
        const prefetchKey = paged && !afterTurnChange
          ? JSON.stringify([botId, accountId, historySessionId, read.loginVersion])
          : undefined
        const inflightPrefetch = prefetchKey ? prefetchInFlight.get(prefetchKey) : undefined
        const reusedPrefetch = inflightPrefetch ? await inflightPrefetch.promise : undefined
        if (!current()) return
        const canReusePrefetch = Boolean(
          inflightPrefetch &&
          reusedPrefetch?.ok &&
          inflightPrefetch.startEpoch >= latestPrefetchInvalidationEpoch(accountId, historySessionId)
        )
        let result = canReusePrefetch && reusedPrefetch
          ? reusedPrefetch
          : await rpc({ ...historyRequest, ...(paged ? { offset: 0 } : {}) })
        let repaired = false
        if (!current()) return
        if (!bot.activeSessionId && bot.hermesPreview?.sessionId === historySessionId &&
            !result.ok && (result.status === 404 || result.status === 410)) {
          previewDiscovery.delete(botId)
          patchBot(botId, () => ({ hermesPreview: undefined }))
          activityStore?.markDiscoveredEmpty(botId, true)
          return
        }
        // API Key chat can work without a session history endpoint. A bare
        // 404 there says nothing about the session's existence.
        if (!bot.hermesFace && !result.ok && result.status === 404 && result.code !== 'session_not_found') {
          if (userInitiated && !get().chatActionErrors[botId]) setChatActionError(botId, SYNC_FAILED_TEXT)
          return
        }
        if (!previewOnly && bot.activeSessionId === historySessionId && !result.ok && (result.status === 404 || result.status === 410)) {
          setChatActionError(botId, t(MISSING_SESSION_TEXT))
          return
        }
        const rows = () => {
          if (!result.ok) return
          return Array.isArray(result.data) ? result.data : asObj(result.data)?.messages
        }
        const syncBotHermesPreview = (
          targetSessionId: string,
          sourceMessages: readonly ChatMessage[],
          allowEmptyCreation: boolean
        ) => {
          const latestBot = get().bots.find(b => b.id === botId)
          if (!latestBot || latestBot.hermesProfileMissing) return
          // A recovery page can lag behind the visible reply or contain only
          // its prompt. Use the reconciled turn for the sidebar as well.
          const visible = get().messages[botId]
          const recovered = !previewOnly && interruptedRequest(bot, visible)
          const sourceLast = sourceMessages.findLast(message => message.text.trim() || message.media?.length)
          const visibleLast = visible?.findLast(message =>
            (!recovered || message.role === 'bot') && (message.text.trim() || message.media?.length))
          const sameVisibleAsSource = Boolean(
            !recovered &&
            sourceLast &&
            visibleLast &&
            latestBot.activeSessionId === targetSessionId &&
            visibleLast.role === sourceLast.role &&
            visibleLast.createdAt >= sourceLast.createdAt &&
            (visibleLast.id === sourceLast.id || visibleLast.createdAt === sourceLast.createdAt) &&
            previewTextMatchesMessage(sourceLast.text, visibleLast)
          )
          const last = recovered ? visibleLast : (sameVisibleAsSource ? visibleLast : sourceLast)
          const pendingMark = pendingSidebarWatermarks.get(botId)
          const currentLoginVersion = hermesLoginVersion(latestBot.activeAccountId)
          if (
            pendingMark &&
            pendingMark.accountId === latestBot.activeAccountId &&
            pendingMark.loginVersion === currentLoginVersion &&
            pendingMark.sessionId === targetSessionId
          ) {
            pendingSidebarWatermarks.delete(botId)
            const prevMark = sidebarSessionWatermarks.get(botId)
            const samePrevMark =
              prevMark?.accountId === pendingMark.accountId &&
              prevMark.loginVersion === pendingMark.loginVersion &&
              prevMark.sessionId === pendingMark.sessionId
            sidebarSessionWatermarks.set(botId, {
              ...pendingMark,
              lastActive: Math.max(
                pendingMark.lastActive,
                last?.createdAt ?? 0,
                samePrevMark ? prevMark.lastActive : 0
              ),
              messageCount:
                pendingMark.messageCount !== undefined && samePrevMark && prevMark.messageCount !== undefined
                  ? Math.max(pendingMark.messageCount, prevMark.messageCount)
                  : (pendingMark.messageCount ?? (samePrevMark ? prevMark.messageCount : undefined))
            })
          }
          if (!last && previewOnly && latestBot.hermesPreview?.sessionId === targetSessionId && latestBot.hermesPreview.text) return
          if (!last && !allowEmptyCreation && !latestBot.hermesPreview) return
          const preview = historyPreview(targetSessionId, last)
          if (
            latestBot.hermesPreview?.sessionId !== targetSessionId ||
            latestBot.hermesPreview.text !== preview.text ||
            latestBot.hermesPreview.createdAt !== preview.createdAt ||
            !sameBotAuthor(latestBot.hermesPreview.botAuthor, preview.botAuthor)
          ) {
            patchBot(botId, () => ({ hermesPreview: preview }))
          }
        }
        let history = hermesHistory(rows(), botId, accountId)
        const hasLocalHermesHistory = before.some(message => message.id.startsWith('hermes_'))
        const recentHasMoreRows = result.ok && serverHasMoreRows(result.data)
        const needsArchiveBackfill = Boolean(
          checkOverlap &&
          history &&
          (history.length === 0
            ? (recentHasMoreRows || hasLocalHermesHistory)
            : !historyOverlaps(before, history))
        )
        let preserveLocalOnEmptyArchive = false
        let replaceNonOverlappingRemote = false
        if (needsArchiveBackfill && history) {
          // A long disconnect, a replaced transcript, or a tail of 30 internal/tool rows can leave
          // no visible overlap with the recent window. Commit non-empty recent messages immediately
          // so the user never waits 30s to see fresh replies, and never wipe local history on empty tails.
          const recentResult = result
          const recentHistory = history
          if (recentHistory.length > 0) {
            if (sequence > (latestHermesHistoryRead.get(botId) ?? 0)) latestHermesHistoryRead.set(botId, sequence)
            if (latestHermesHistoryRead.get(botId) === sequence) {
              commitHistory(bot, selection, before, recentHistory, paged)
              commitBaseline = get().messages[botId] ?? before
              syncBotHermesPreview(historySessionId, recentHistory, false)
            }
          }
          const archiveSequence = nextHistoryReadSequence()
          const archiveResult = await rpc({ ...historyRequest, archiveWindow: true }).catch(() => undefined)
          if (!current()) return
          const archiveRows = archiveResult?.ok
            ? (Array.isArray(archiveResult.data) ? archiveResult.data : asObj(archiveResult.data)?.messages)
            : undefined
          const archiveHistory = hermesHistory(archiveRows, botId, accountId)
          if (archiveResult?.ok && archiveHistory) {
            if (
              archiveHistory.length === 0 &&
              recentHistory.length === 0 &&
              serverHasMoreRows(archiveResult.data)
            ) {
              // Even the 500-row archive window consisted solely of filtered tool/internal rows while
              // older rows still exist on the server — preserve existing local transcript intact.
              sequence = archiveSequence
              result = archiveResult
              preserveLocalOnEmptyArchive = true
            } else {
              sequence = archiveSequence
              result = archiveResult
              history = archiveHistory
              repaired = true
              replaceNonOverlappingRemote = hasLocalHermesHistory && archiveHistory.length > 0 && !historyOverlaps(originalBefore, archiveHistory)
            }
          } else if (recentHistory.length === 0 && (hasLocalHermesHistory || recentHasMoreRows)) {
            throw new Error(SYNC_FAILED_TEXT)
          } else {
            result = recentResult
            history = recentHistory
            replaceNonOverlappingRemote = hasLocalHermesHistory && recentHistory.length > 0 && !historyOverlaps(originalBefore, recentHistory)
          }
        } else if (checkOverlap && history && hasLocalHermesHistory && history.length > 0 && !historyOverlaps(originalBefore, history)) {
          replaceNonOverlappingRemote = true
        }
        if (!history) throw new Error(SYNC_FAILED_TEXT)
        if (sequence > (latestHermesHistoryRead.get(botId) ?? 0)) latestHermesHistoryRead.set(botId, sequence)
        const isLatestRead = () => latestHermesHistoryRead.get(botId) === sequence
        const notice = get().chatActionErrors[botId]
        if (!previewOnly && isLatestRead() && (notice === SYNC_FAILED_TEXT ||
            ((notice === MISSING_SESSION_TEXT || notice === t(MISSING_SESSION_TEXT)) && bot.activeSessionId === historySessionId))) {
          setChatActionError(botId)
        }
        if (preserveLocalOnEmptyArchive) {
          if (!previewOnly) useHermesSessionActivity.getState().recordHistoryRead(hermesModelTargetKey(accountId, sessionId), started)
          return
        }
        if (bot.hermesFace && isLatestRead()) {
          const scope = hermesConversationScope({ ...bot, activeSessionId: sessionId })
          const replyIndex = history.findLastIndex(message => message.role === 'bot' && !message.systemNotice && (message.text.trim() || message.media?.length))
          const reply = history[replyIndex]
          const known = get().hermesReplies[scope]
          const historyId = reply?.id ?? ''
          const historyAt = reply?.createdAt ?? 0
          const latestUserIndex = history.findLastIndex(message => message.role === 'user' && !message.hermesSteer && !message.systemNotice)
          const liveMessages = get().messages[botId] ?? before
          const local = known && (liveMessages.find(message => message.id === known.id) ?? before.find(message => message.id === known.id))
          const sameReply = Boolean(reply && (known?.id === reply.id || local && local.text === reply.text &&
            (reply.createdAt < 1_000_000_000 || Math.abs(local.createdAt - reply.createdAt) < 15 * 60_000) &&
            (reply.text.trim() || local.media?.length === reply.media?.length)))
          const readState = result.ok ? asObj(result.data) : undefined
          const lastReadAt = readState?.lastReadAt
          const serverUnread = typeof lastReadAt === 'number' ? historyAt > lastReadAt * 1000 : readState?.unread
          if (typeof serverUnread === 'boolean') {
            const ack = hermesReadAcks.get(scope)
            const pending = hermesReadWrites.get(scope)?.id === historyId
            const acknowledgedAfterStart = ack?.id === historyId && ack.at >= started
            if (ack && !acknowledgedAfterStart) hermesReadAcks.delete(scope)
            const newerLocalReply = known?.historyId === historyId && known.id !== historyId && !sameReply
            const olderHistory = known?.historyId !== historyId && historyAt + 120_000 < (known?.historyAt ?? 0)
            if (!pending && !acknowledgedAfterStart && !newerLocalReply && !olderHistory) {
              const markRead = Boolean(serverUnread && known?.pendingRead && sameReply && replyIndex > latestUserIndex)
              const unread = !markRead && serverUnread && Boolean(reply) && replyIndex > latestUserIndex
              const adopt = () => {
                if (!isLatestRead() || !refreshTarget() || get().hermesReplies[scope] !== known || hermesReadWrites.get(scope)?.id === historyId) return
                if (markRead && sessionId) writeRead(scope, accountId, sessionId, historyId)
                if (known?.id === historyId && known.historyAt === historyAt && known.unread === unread && known.gateway) return
                const alreadyCountedLiveReply = Boolean(
                  sameReply && known?.unread && (!known.gateway || known.id !== known.historyId)
                )
                const shouldPromote = Boolean(
                  unread && !alreadyCountedLiveReply && (!known?.gateway || known.historyId !== historyId || !known.unread)
                )
                set(state => ({
                  hermesReplies: { ...state.hermesReplies, [scope]: { id: historyId, historyId, historyAt, unread, gateway: true, pendingRead: markRead } },
                  ...(shouldPromote ? { bots: promoteBotInGroup(state.bots, botId, state.accounts) } : {})
                }))
              }
              if (unread && (!known?.gateway || known.historyId !== historyId || !known.unread)) {
                statusCheck = rpc({ accountId, op: 'sessionLiveStatus', sessionId }).then(status => {
                  if (!status?.ok || !isLatestRead() || !refreshTarget()) return
                  if (status.data === 'idle' || status.data === 'unsupported') adopt()
                  else if (status.data === 'working' || status.data === 'waiting') {
                    useHermesSessionActivity.getState().observeGatewayTurn(hermesModelTargetKey(accountId, sessionId), status.data)
                  }
                }).catch(() => undefined)
              } else adopt()
            }
          } else if (known?.historyId === undefined) {
            const next = !known || sameReply ? { id: historyId, unread: known?.unread ?? false } : known
            set(state => ({ hermesReplies: { ...state.hermesReplies, [scope]: {
              ...next, historyId, historyAt, ...(lastReadAt === null ? { gateway: true } : {})
            } } }))
          } else if (reply && historyId !== known.historyId && replyIndex > latestUserIndex &&
              historyAt + 120_000 >= (known.historyAt ?? 0)) {
            const confirm = async () => {
              if (!sameReply) {
                const status = await rpc({ accountId, op: 'sessionLiveStatus', sessionId: historySessionId })
                // History can already contain an interim assistant row while tools are still running.
                if (!status?.ok || !isLatestRead() || !refreshTarget()) return
                if (status.data !== 'idle' && status.data !== 'unsupported') {
                  if (status.data === 'working' || status.data === 'waiting') {
                    useHermesSessionActivity.getState().observeGatewayTurn(hermesModelTargetKey(accountId, historySessionId), status.data)
                  }
                  return
                }
              }
              if (!isLatestRead() || !refreshTarget() || get().hermesReplies[scope] !== known) return
              set(state => ({
                hermesReplies: { ...state.hermesReplies, [scope]: {
                  id: historyId, historyId, historyAt, unread: sameReply ? known.unread : true,
                  ...(lastReadAt === null ? { gateway: true } : {})
                } },
                ...(!sameReply ? { bots: promoteBotInGroup(state.bots, botId, state.accounts) } : {})
              }))
            }
            // The chat can render while the completion check is in flight.
            statusCheck = confirm().catch(() => undefined)
          }
        }
        if (previewOnly) {
          if (!isLatestRead()) return
          ensureAccountLive(accountId, 'online', { onlyFrom: ['error'] })
          syncBotHermesPreview(historySessionId, history, true)
        } else if (!bot.activeSessionId) {
          const preferences = usePrefsStore.getState()
          const oldTarget = hermesModelTargetKey(accountId)
          const rawTarget = hermesModelTargetKey(accountId, sessionId)
          const pending = preferences.pendingHermesModels[oldTarget]
          if (pending) {
            if (!preferences.pendingHermesModels[rawTarget]) preferences.setPendingHermesModel(rawTarget, pending)
            preferences.setPendingHermesModel(oldTarget)
          }
          const effort = preferences.pendingHermesReasoning[oldTarget]
          if (effort) {
            if (!preferences.pendingHermesReasoning[rawTarget]) preferences.setPendingHermesReasoning(rawTarget, effort)
            preferences.setPendingHermesReasoning(oldTarget)
          }
          adoptHermesSession(bot, sessionId)
          const chosen = selectDiscoveredSession(bot, sessionId, before)
          commitHistory(chosen.target, chosen.selection, before, history, paged,
            replaceNonOverlappingRemote ? { replaceNonOverlappingRemote: true } : undefined)
          if (paged && result.ok) recordHistoryOffset(chosen.target, result.data, 'initial', !replaceNonOverlappingRemote)
          refreshTarget = () => read.current() && isCurrentSession(chosen.target, chosen.selection) && !profileIsMissing(botId)
          if (isLatestRead() && refreshTarget()) syncBotHermesPreview(historySessionId, history, false)
        } else {
          const keepOlderOffset = !replaceNonOverlappingRemote && historyOverlaps(originalBefore, history)
          commitHistory(bot, selection, commitBaseline, history, paged,
            replaceNonOverlappingRemote ? { replaceNonOverlappingRemote: true } : undefined)
          if (paged && result.ok) recordHistoryOffset(bot, result.data, repaired ? 'archive' : 'initial', keepOlderOffset)
          if (isLatestRead() && refreshTarget()) syncBotHermesPreview(historySessionId, history, false)
        }
        if (!previewOnly) useHermesSessionActivity.getState().recordHistoryRead(hermesModelTargetKey(accountId, sessionId), started)
      } catch {
        // A deferred history push can start on typing=false just before
        // the send's rejection records the interruption.
        if (current() && !previewOnly && !get().chatActionErrors[botId] &&
            (userInitiated || !interruptedRequest(bot, get().messages[botId]))) {
          setChatActionError(botId, SYNC_FAILED_TEXT)
        }
      } finally {
        read.finish(statusCheck)
        finishHermesHistoryRead(botId, key, request, refreshTarget)
      }
    },

    loadEarlierHermesChat: async (botId, all = false) => {
      const state = get()
      const bot = state.bots.find(row => row.id === botId)
      const sessionId = bot?.activeSessionId
      const rpc = electronBridge()?.hermes?.rpc
      if (!bot?.hermesFace || bot.hermesProfileMissing || !sessionId || !rpc) return 0
      const key = hermesCacheKey(botId, bot.activeAccountId, sessionId)
      const offset = key ? state.hermesHistoryOffsets[key] : undefined
      if (!key || typeof offset !== 'number' || all && state.hermesHistoryBackfilled[key]) return 0
      const pending = olderHistoryReads.get(key)
      if (pending?.current()) {
        if (!all || pending.all) return pending.work
        await pending.work.catch(() => 0)
        return pending.current() ? get().loadEarlierHermesChat(botId, true) : 0
      }
      const selection = sessionSelections.get(botId)
      // MessageList holds its paging lock until this promise settles. Release it immediately
      // on invalidation, even if the gateway never responds to the old request.
      let releasePage!: () => void
      const cancelled = new Promise<number>(resolve => { releasePage = () => resolve(0) })
      const read = beginHistoryRead(bot, sessionId, releasePage)
      const current = () => read.current() && isCurrentSession(bot, selection) && !profileIsMissing(botId)
      const before = state.messages[botId] ?? []
      const fetchMessages = async () => {
        if (all) {
          // Overlap the boundary so an advancing tail does not shift a whole page out of reach.
          const result = await rpc({ accountId: bot.activeAccountId, sessionId, op: 'getSessionMessages',
            archiveWindow: true as const })
          if (!current()) return 0
          const history = result.ok ? hermesHistory(Array.isArray(result.data) ? result.data : asObj(result.data)?.messages,
            botId, bot.activeAccountId) : undefined
          if (!result.ok || !history) throw new Error(t('暂时无法加载更早的消息'))
          // A page containing only filtered rows proves neither deletion nor an earlier
          // visible boundary. Keep both the transcript and its paging position retryable.
          if (!history.length && serverHasMoreRows(result.data)) return 0
          const keepOlderOffset = historyOverlaps(get().messages[botId] ?? [], history)
          commitHistory(bot, selection, before, history, true,
            !keepOlderOffset && before.some(row => row.id.startsWith('hermes_')) ? { replaceNonOverlappingRemote: true } : undefined)
          recordHistoryOffset(bot, result.data, 'archive', keepOlderOffset)
          return Math.max(0, (get().messages[botId]?.length ?? 0) - before.length)
        }
        const initialMessages = get().messages[botId] ?? []
        const loadedHermesCount = initialMessages.filter(row => row.id.startsWith('hermes_')).length
        let cursor = Math.max(offset, loadedHermesCount)
        let beforeCursor = hermesHistoryCursors.get(key) ?? undefined
        let latestData: unknown
        for (let page = 0; page < 5; page += 1) {
          // Prefer gateway v1.0.0 before_cursor when available; keep offset fallback for older gateways.
          const requestedCursor = Boolean(beforeCursor)
          const result = await rpc({
            accountId: bot.activeAccountId,
            sessionId,
            op: 'getSessionMessages',
            ...(beforeCursor ? { beforeCursor } : {}),
            offset: Math.max(0, cursor - 8)
          })
          if (!current()) return 0
          const history = result.ok ? hermesHistory(Array.isArray(result.data) ? result.data : asObj(result.data)?.messages,
            botId, bot.activeAccountId) : undefined
          if (!result.ok || !history) throw new Error(t('暂时无法加载更早的消息'))
          latestData = result.data
          const pageObj = asObj(result.data)
          const rawNextCursor = pageObj?.nextCursor
          beforeCursor = typeof rawNextCursor === 'string' && rawNextCursor.trim() ? rawNextCursor.trim() : undefined
          const messages = get().messages[botId] ?? []
          const known = new Set(messages.map(row => row.id))
          const boundary = history.findIndex(row => known.has(row.id))
          const oldest = messages.find(row => row.id.startsWith('hermes_'))
          // A cursor orders the whole preceding page, even when clocks disagree.
          // Retain the timestamp guard on unanchored offset pages from old gateways.
          const anchored = boundary >= 0 || (requestedCursor && pageObj?.cursorFallback !== true)
          const earlier = (boundary === -1 ? history : history.slice(0, boundary)).filter(row =>
            !known.has(row.id) && (anchored || !oldest || row.createdAt <= oldest.createdAt))
          if (earlier.length) {
            const next = [...earlier, ...messages]
            cacheHermesTranscript(bot, next)
            set(currentState => ({ messages: { ...currentState.messages, [botId]: next } }))
            recordHistoryOffset(bot, result.data, 'page')
            return earlier.length
          }
          if (rawNextCursor === null) break
          const nextOff = pageObj?.nextOffset
          if (beforeCursor) {
            if (typeof nextOff === 'number' && Number.isSafeInteger(nextOff) && nextOff > cursor) cursor = nextOff
            continue
          }
          if (typeof nextOff !== 'number' || !Number.isSafeInteger(nextOff) || nextOff <= cursor) break
          cursor = nextOff
        }
        if (latestData !== undefined) recordHistoryOffset(bot, latestData, 'page')
        return 0
      }
      const work = Promise.race([fetchMessages(), cancelled]).catch(error => {
        if (!current()) return 0
        throw error
      }).finally(() => {
        read.finish()
        if (olderHistoryReads.get(key)?.work === work) olderHistoryReads.delete(key)
      })
      olderHistoryReads.set(key, { all, current, work })
      return work
    },

    loadHermesAroundMessage: async (botId, rowId, limit = 60) => {
      if (!Number.isSafeInteger(rowId) || rowId < 1) return
      const state = get()
      const bot = state.bots.find((row) => row.id === botId)
      const sessionId = bot?.activeSessionId
      const rpc = electronBridge()?.hermes?.rpc
      if (
        !bot ||
        bot.platformId !== 'hermes' ||
        bot.hermesProfileMissing ||
        !sessionId ||
        sessionId.startsWith('draft_') ||
        !rpc ||
        !canSendFromAccount(state.accounts[bot.activeAccountId]) ||
        state.deletedHermesSessions.get(bot.activeAccountId)?.has(sessionId)
      ) {
        return
      }
      const accountId = bot.activeAccountId
      const selection = sessionSelections.get(botId)
      const read = beginHistoryRead(bot, sessionId)
      const reqToken = Symbol()
      aroundViewRequests.set(botId, reqToken)
      const isCurrent = () =>
        aroundViewRequests.get(botId) === reqToken &&
        read.current() &&
        isCurrentSession(bot, selection) &&
        !profileIsMissing(botId)

      set((s) => {
        const prev = s.hermesAroundViews?.[botId]
        const nextView: HermesAroundViewState =
          prev && prev.accountId === accountId && prev.sessionId === sessionId
            ? { ...prev, anchorRowId: rowId, loading: true, error: undefined }
            : {
                accountId,
                sessionId,
                anchorRowId: rowId,
                messages: [],
                hasOlder: false,
                hasNewer: false,
                total: 0,
                offset: 0,
                loading: true
              }
        return { hermesAroundViews: { ...s.hermesAroundViews, [botId]: nextView } }
      })

      const safeLimit = Math.max(1, Math.min(MAX_HERMES_AROUND_LIMIT, Math.trunc(limit)))
      try {
        const res = await rpc({ accountId, op: 'getSessionMessagesAround', sessionId, rowId, limit: safeLimit })
        if (!isCurrent()) return
        if (!res.ok) {
          set((s) => {
            const cur = s.hermesAroundViews?.[botId]
            if (!cur || cur.accountId !== accountId || cur.sessionId !== sessionId) return s
            return {
              hermesAroundViews: {
                ...s.hermesAroundViews,
                [botId]: { ...cur, loading: false, error: res.message ? localizeText(res.message) : t('无法加载指定位置的消息') }
              }
            }
          })
          return
        }
        const data = asObj(res.data) as Partial<HermesSessionAroundResult> | null
        if (!data || data.supported === false || !Array.isArray(data.messages)) {
          set((s) =>
            s.hermesAroundViews && botId in s.hermesAroundViews
              ? { hermesAroundViews: omitKey(s.hermesAroundViews, botId) }
              : s
          )
          return
        }
        const normalized = hermesHistory(data.messages, botId, accountId) ?? []
        set((s) => ({
          hermesAroundViews: {
            ...s.hermesAroundViews,
            [botId]: {
              accountId,
              sessionId: typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : sessionId,
              anchorRowId: data.pagination?.rowId ?? rowId,
              firstRowId: aroundBoundary(data.pagination, normalized, 'older'),
              lastRowId: aroundBoundary(data.pagination, normalized, 'newer'),
              messages: normalized,
              hasOlder: Boolean(data.pagination?.hasOlder),
              hasNewer: Boolean(data.pagination?.hasNewer),
              total: data.pagination?.total ?? normalized.length,
              offset: data.pagination?.offset ?? 0,
              loading: false
            }
          }
        }))
      } catch (error) {
        if (!isCurrent()) return
        set((s) => {
          const cur = s.hermesAroundViews?.[botId]
          if (!cur || cur.accountId !== accountId || cur.sessionId !== sessionId) return s
          return {
            hermesAroundViews: {
              ...s.hermesAroundViews,
              [botId]: { ...cur, loading: false, error: errorMessage(error) }
            }
          }
        })
      } finally {
        read.finish()
      }
    },

    pageHermesAroundMessages: async (botId, direction, limit = 60) => {
      const state = get()
      const view = state.hermesAroundViews?.[botId]
      const bot = state.bots.find((row) => row.id === botId)
      const rpc = electronBridge()?.hermes?.rpc
      if (
        !view ||
        view.loading ||
        !bot ||
        bot.platformId !== 'hermes' ||
        bot.hermesProfileMissing ||
        view.accountId !== bot.activeAccountId ||
        !bot.activeSessionId ||
        bot.activeSessionId !== view.sessionId ||
        !rpc ||
        !canSendFromAccount(state.accounts[bot.activeAccountId]) ||
        state.deletedHermesSessions.get(bot.activeAccountId)?.has(view.sessionId)
      ) {
        return
      }
      if (direction === 'older' && !view.hasOlder) return
      if (direction === 'newer' && !view.hasNewer) return

      const anchorId = (direction === 'older' ? view.firstRowId : view.lastRowId)
        ?? aroundBoundary(undefined, view.messages, direction)
      if (anchorId === undefined) return

      const accountId = bot.activeAccountId
      const sessionId = view.sessionId
      const selection = sessionSelections.get(botId)
      const read = beginHistoryRead(bot, sessionId)
      const reqToken = Symbol()
      aroundViewRequests.set(botId, reqToken)
      const isCurrent = () =>
        aroundViewRequests.get(botId) === reqToken &&
        read.current() &&
        isCurrentSession(bot, selection) &&
        !profileIsMissing(botId) &&
        get().hermesAroundViews?.[botId]?.accountId === accountId &&
        get().hermesAroundViews?.[botId]?.sessionId === sessionId

      set((s) => {
        const cur = s.hermesAroundViews?.[botId]
        if (!cur || cur.accountId !== accountId || cur.sessionId !== sessionId) return s
        return { hermesAroundViews: { ...s.hermesAroundViews, [botId]: { ...cur, loading: true, error: undefined } } }
      })

      const safeLimit = Math.max(1, Math.min(MAX_HERMES_AROUND_LIMIT, Math.trunc(limit)))
      try {
        const res = await rpc({ accountId, op: 'getSessionMessagesAround', sessionId, rowId: anchorId, limit: safeLimit })
        if (!isCurrent()) return
        if (!res.ok) {
          set((s) => {
            const cur = s.hermesAroundViews?.[botId]
            if (!cur || cur.accountId !== accountId || cur.sessionId !== sessionId) return s
            return {
              hermesAroundViews: {
                ...s.hermesAroundViews,
                [botId]: { ...cur, loading: false, error: res.message ? localizeText(res.message) : t('无法加载更多上下文消息') }
              }
            }
          })
          return
        }
        const data = asObj(res.data) as Partial<HermesSessionAroundResult> | null
        if (!data || data.supported === false || !Array.isArray(data.messages)) {
          set((s) => {
            const cur = s.hermesAroundViews?.[botId]
            if (!cur || cur.accountId !== accountId || cur.sessionId !== sessionId) return s
            return {
              hermesAroundViews: { ...s.hermesAroundViews, [botId]: { ...cur, loading: false } }
            }
          })
          return
        }
        const incoming = hermesHistory(data.messages, botId, accountId) ?? []
        const edge = aroundBoundary(data.pagination, incoming, direction)
        const older = direction === 'older'
        const advanced = edge !== undefined && (older ? edge < anchorId : edge > anchorId)
        const more = Boolean(older ? data.pagination?.hasOlder : data.pagination?.hasNewer)
        set((s) => {
          const cur = s.hermesAroundViews?.[botId]
          if (!cur || cur.accountId !== accountId || cur.sessionId !== sessionId) return s
          return {
            hermesAroundViews: {
              ...s.hermesAroundViews,
              [botId]: {
                ...cur,
                messages: mergeAroundMessages(cur.messages, incoming),
                firstRowId: older && advanced ? edge : cur.firstRowId,
                lastRowId: !older && advanced ? edge : cur.lastRowId,
                hasOlder: older ? more && advanced : cur.hasOlder,
                hasNewer: older ? cur.hasNewer : more && advanced,
                total: data.pagination?.total ?? cur.total,
                offset: older ? (data.pagination?.offset ?? cur.offset) : cur.offset,
                loading: false,
                error: more && !advanced ? t('网关未返回更多上下文，请重新定位消息') : undefined
              }
            }
          }
        })
      } catch (error) {
        if (!isCurrent()) return
        set((s) => {
          const cur = s.hermesAroundViews?.[botId]
          if (!cur || cur.accountId !== accountId || cur.sessionId !== sessionId) return s
          return {
            hermesAroundViews: {
              ...s.hermesAroundViews,
              [botId]: { ...cur, loading: false, error: errorMessage(error) }
            }
          }
        })
      } finally {
        read.finish()
      }
    },

    clearHermesAroundView: (botId) => {
      aroundViewRequests.delete(botId)
      set((state) =>
        state.hermesAroundViews && botId in state.hermesAroundViews
          ? { hermesAroundViews: omitKey(state.hermesAroundViews, botId) }
          : state
      )
    },

    checkHermesLatestDescendant: async (botId, sessionId) => {
      const state = get()
      const bot = state.bots.find((row) => row.id === botId)
      const targetSessionId = sessionId ?? bot?.activeSessionId
      const rpc = electronBridge()?.hermes?.rpc
      if (
        !bot ||
        bot.platformId !== 'hermes' ||
        bot.hermesProfileMissing ||
        !targetSessionId ||
        targetSessionId.startsWith('draft_') ||
        (bot.activeSessionId && bot.activeSessionId !== targetSessionId) ||
        !rpc ||
        !canSendFromAccount(state.accounts[bot.activeAccountId]) ||
        state.deletedHermesSessions.get(bot.activeAccountId)?.has(targetSessionId)
      ) {
        return null
      }
      const accountId = bot.activeAccountId
      const selection = sessionSelections.get(botId)
      const accountIsCurrent = watchAccount(accountId)
      const reqToken = Symbol()
      latestDescendantRequests.set(botId, reqToken)
      const isCurrent = () =>
        latestDescendantRequests.get(botId) === reqToken &&
        accountIsCurrent() &&
        isCurrentSession(bot, selection) &&
        !profileIsMissing(botId) &&
        !get().deletedHermesSessions.get(accountId)?.has(targetSessionId)

      try {
        const res = await rpc({ accountId, op: 'getSessionLatestDescendant', sessionId: targetSessionId })
        if (!isCurrent() || !res.ok) return null
        const data = asObj(res.data) as Partial<HermesLatestDescendantResult> | null
        if (!data || typeof data.supported !== 'boolean') return null
        const resolvedId = typeof data.sessionId === 'string' ? data.sessionId.trim() : ''
        const deleted = get().deletedHermesSessions.get(accountId)
        if (data.supported && data.found && data.changed && resolvedId && resolvedId !== targetSessionId && !deleted?.has(resolvedId)) {
          set((s) => ({
            hermesLatestDescendants: {
              ...s.hermesLatestDescendants,
              [botId]: {
                accountId,
                requestedSessionId:
                  typeof data.requestedSessionId === 'string' && data.requestedSessionId
                    ? data.requestedSessionId
                    : targetSessionId,
                sessionId: resolvedId,
                path: Array.isArray(data.path) ? data.path.filter((p): p is string => typeof p === 'string') : [],
                changed: true,
                checkedAt: Date.now()
              }
            }
          }))
        } else {
          set((s) =>
            s.hermesLatestDescendants && botId in s.hermesLatestDescendants
              ? { hermesLatestDescendants: omitKey(s.hermesLatestDescendants, botId) }
              : s
          )
          if (resolvedId && deleted?.has(resolvedId)) return null
        }
        return data as HermesLatestDescendantResult
      } catch {
        return null
      }
    },

    branchHermesSession: async (botId, options) => {
      const state = get()
      const bot = state.bots.find((row) => row.id === botId)
      const source = options?.source
      const parentSessionId = source?.sessionId ?? bot?.activeSessionId
      const rpc = electronBridge()?.hermes?.rpc
      if (
        !bot ||
        bot.platformId !== 'hermes' ||
        bot.hermesProfileMissing ||
        (source && source.accountId !== bot.activeAccountId) ||
        (options?.throughMessageId !== undefined && (state.selectedBotId !== botId || parentSessionId !== bot.activeSessionId)) ||
        !parentSessionId ||
        parentSessionId.startsWith('draft_') ||
        !rpc ||
        !canSendFromAccount(state.accounts[bot.activeAccountId]) ||
        state.deletedHermesSessions.get(bot.activeAccountId)?.has(parentSessionId)
      ) {
        return null
      }

      const accountId = bot.activeAccountId
      const loginVersion = hermesLoginVersion(accountId)
      const flightKey = JSON.stringify([botId, accountId, loginVersion])
      const signature = JSON.stringify([
        parentSessionId,
        options?.throughMessageId ?? null,
        options?.title?.trim() ?? ''
      ])
      const activeBranch = branchInFlight.get(flightKey)
      if (activeBranch) {
        return activeBranch.signature === signature ? activeBranch.promise : null
      }

      const selection = sessionSelections.get(botId)
      const accountIsCurrent = watchAccount(accountId)
      const viewIsCurrent = watchSelectedBot(botId)
      const requestIsCurrent = () =>
        accountIsCurrent() && hermesLoginVersion(accountId) === loginVersion &&
        get().bots.some(row => row.id === botId && row.activeAccountId === accountId && !row.hermesProfileMissing) &&
        !get().deletedHermesSessions.get(accountId)?.has(parentSessionId)
      const canOpenResult = () => requestIsCurrent() && viewIsCurrent() && isCurrentSession(bot, selection)

      setChatActionError(botId)

      let branchMessages = options?.messages
      if (!branchMessages && options?.throughMessageId !== undefined) {
        if (!Number.isSafeInteger(options.throughMessageId) || options.throughMessageId < 1) {
          setChatActionError(botId, t('无效的分支消息锚点'))
          return null
        }
        const around = state.hermesAroundViews?.[botId]
        const aroundMessages = around?.accountId === accountId && around?.sessionId === parentSessionId
          ? around.messages
          : undefined
        const built = buildBranchMessages(bot, aroundMessages, state.messages[botId], options.throughMessageId)
        if (!built) {
          setChatActionError(botId, t('找不到所选消息，请刷新会话后重试'))
          return null
        }
        if (built.length === 0) {
          setChatActionError(botId, t('当前消息之前没有可分支的文本对话'))
          return null
        }
        branchMessages = built
      } else if (options?.throughMessageId !== undefined && (!branchMessages || branchMessages.length === 0)) {
        setChatActionError(botId, t('当前消息之前没有可分支的文本对话'))
        return null
      }

      const idempotencyKey = options?.idempotencyKey?.trim() || createId('branch')
      const payload: Extract<HermesChatRpcRequest, { op: 'branchStoredSession' }> = {
        accountId,
        op: 'branchStoredSession',
        parentSessionId,
        idempotencyKey,
        ...(options?.throughMessageId !== undefined ? { throughMessageId: options.throughMessageId } : {}),
        ...(options?.title?.trim() ? { title: options.title.trim() } : {}),
        ...(branchMessages?.length ? { messages: branchMessages } : {})
      }

      const work = (async (): Promise<HermesBranchStoredResult | null> => {
        try {
          const res = await rpc(payload)
          if (!requestIsCurrent()) return null
          if (!res.ok) {
            if (canOpenResult()) setChatActionError(botId, res.message ? localizeText(res.message) : t('创建分支会话失败，请重试'))
            return null
          }
          const result = asObj(res.data) as Partial<HermesBranchStoredResult> | null
          const newSessionId =
            (typeof result?.storedSessionId === 'string' && result.storedSessionId.trim()) ||
            (typeof result?.sessionId === 'string' && result.sessionId.trim()) ||
            ''
          if (!newSessionId) {
            if (canOpenResult()) setChatActionError(botId, t('创建分支会话失败，网关未返回新会话 ID'))
            return null
          }
          if (!canOpenResult()) return result as HermesBranchStoredResult
          await get().switchHermesSession(botId, newSessionId)
          if (
            result?.fallbackUsed &&
            requestIsCurrent() && viewIsCurrent() &&
            get().bots.some((row) => row.id === botId && row.activeAccountId === accountId && row.activeSessionId === newSessionId)
          ) {
            setChatActionNotice(botId, t('当前网关不支持服务端拷贝历史，已新建空白分支会话'))
          }
          return result as HermesBranchStoredResult
        } catch (error) {
          if (canOpenResult()) setChatActionError(botId, errorMessage(error))
          return null
        }
      })().finally(() => {
        if (branchInFlight.get(flightKey)?.promise === work) branchInFlight.delete(flightKey)
      })
      branchInFlight.set(flightKey, { signature, promise: work })
      return work
    },

    // Deduplicate rewinds per bot login, but only pause interactive sends to
    // the actual session being truncated, even after switching away and back.
    rewindInFlight: new Map(),
    pendingSessionRewind: botId => {
      const state = get()
      const bot = state.bots.find(row => row.id === botId)
      return Boolean(bot?.activeSessionId &&
        state.rewindInFlight.get(rewindKey(botId, bot.activeAccountId))?.sessionId === bot.activeSessionId)
    },

    rewindHermesSession: async (botId, targetMessageId, onBlocked, onCommitted) => {
      if (!Number.isSafeInteger(targetMessageId) || targetMessageId < 1) {
        setChatActionError(botId, t('回退目标消息行号无效'))
        return null
      }
      const state = get()
      const bot = state.bots.find((row) => row.id === botId)
      const sessionId = bot?.activeSessionId
      const rpc = electronBridge()?.hermes?.rpc
      if (
        !bot ||
        bot.platformId !== 'hermes' ||
        !bot.hermesFace ||
        bot.hermesProfileMissing ||
        !sessionId ||
        sessionId.startsWith('draft_') ||
        !rpc ||
        !canSendFromAccount(state.accounts[bot.activeAccountId]) ||
        state.deletedHermesSessions.get(bot.activeAccountId)?.has(sessionId)
      ) {
        return null
      }
      if (state.typing[botId]) {
        setChatActionError(botId, t('当前会话仍在回复，请先停止后再回退'))
        return null
      }
      const accountId = bot.activeAccountId
      const loginVersion = hermesLoginVersion(accountId)
      const flightKey = rewindKey(botId, accountId)
      if (state.rewindInFlight.has(flightKey)) return null

      const messages = state.messages[botId] ?? []
      const { localFailures } = rewindRange(bot, messages, targetMessageId)
      const replyScope = hermesConversationScope(bot)
      const hidden = usePrefsStore.getState().hiddenHermesMessages[replyScope]
      const blocked = localFailures.find(message => !hidden?.includes(message.id))
      if (blocked || hasPendingRewindPrompt(messages)) {
        const reason = !blocked
          ? t('有消息正在发送或排队，请等消息发送完成或取消排队后再回退。')
          : hasLostAttachments(blocked)
            ? t('有消息发送失败，附件已失效。请在失败消息的菜单中选择「在本机隐藏」后再回退。')
            : t('有消息发送失败。请先重试，或在失败消息的菜单中选择「在本机隐藏」后再回退。')
        // Dialog, inline editor and commands show their own feedback. Regenerate uses the chat banner.
        if (onBlocked) {
          if (state.chatActionErrors[botId] === reason) setChatActionError(botId)
          onBlocked(reason)
        } else {
          setChatActionError(botId, reason)
        }
        return null
      }

      const selection = sessionSelections.get(botId)
      const accountIsCurrent = watchAccount(accountId)
      const ownsSession = () =>
        accountIsCurrent() &&
        hermesLoginVersion(accountId) === loginVersion &&
        !get().deletedHermesSessions.get(accountId)?.has(sessionId)
      const isCurrent = () => ownsSession() && isCurrentSession(bot, selection) && !profileIsMissing(botId)

      const flight = { accountId, sessionId }
      set({
        chatActionErrors: omitKey(state.chatActionErrors, botId),
        rewindInFlight: new Map(state.rewindInFlight).set(flightKey, flight)
      })
      return (async (): Promise<HermesRewindSessionResult | null> => {
        try {
          const res = await rpc({
            accountId,
            op: 'rewindSession',
            sessionId,
            targetMessageId
          })
          if (!res.ok || !matchesSessionMutationReceipt(res.data, {
            operation: 'rewind', source: 'ipc', sessionId, targetMessageId
          })) {
            if (isCurrent()) setChatActionError(botId, res.ok ? t(REWIND_UNCONFIRMED) : (res.message ? localizeText(res.message) : t('回退会话失败，请重试')))
            return null
          }
          const result = asObj(res.data) as Partial<HermesRewindSessionResult> | null
          const rewindResult: HermesRewindSessionResult = {
            sessionId,
            rewoundCount: typeof result?.rewoundCount === 'number' ? result.rewoundCount : 0,
            targetMessageId,
            ...(typeof result?.targetText === 'string' ? { targetText: result.targetText } : {}),
            ...(typeof result?.revision === 'number' ? { revision: result.revision } : {}),
            ...(typeof result?.executionGeneration === 'number' ? { executionGeneration: result.executionGeneration } : {}),
            ...(result?.newHeadId !== undefined ? { newHeadId: result.newHeadId } : {})
          }

          // Only a confirmed rewind changes history. Retire pre-rewind reads before evicting
          // their cached data, even if this session is no longer on screen.
          if (!ownsSession()) return null
          onCommitted?.(rewindResult)
          invalidateHistory(accountId, sessionId, botId)
          cancelHermesSendsForSession(accountId, sessionId)
          evictTimelineSnapshot(accountId, sessionId)
          dropHermesSessionCache(accountId, sessionId, botId)
          // Both references belong to the original session, even after switching away.
          const scope = composerScope(bot)
          const removed = (rowId?: number) => rowId !== undefined && rowId >= targetMessageId
          set(current => {
            // A newer local reply may have inherited the old reply's historyId.
            const dropReply = removed(parseHermesStoredRowId(current.hermesReplies[replyScope]?.id))
            const quoteId = current.replyingTo[scope]?.messageId
            // Resolve live IDs only against the original session. An unloaded row
            // alone is not evidence of removal.
            const dropQuote = quoteId && removed(parseHermesStoredRowId(quoteId) ??
              parseHermesStoredRowId(messages.find(row => row.renderKey === quoteId)?.id))
            if (!dropReply && !dropQuote) return current
            return {
              hermesReplies: dropReply ? omitKey(current.hermesReplies, replyScope) : current.hermesReplies,
              replyingTo: dropQuote ? omitKey(current.replyingTo, scope) : current.replyingTo
            }
          })
          useHermesSessionActivity.getState().clearHistoryReads(accountId, sessionId)
          notifyHermesSessionMutated(accountId, sessionId)
          useHermesSessionDetails.getState().observe(accountId, sessionId, { todos: [], queueHeld: false })
          useHermesSubagentProgress.getState().clear(accountId, sessionId)
          useHermesClarifyRecords.getState().pruneAfterRowId(
            clarifyRecordScope(bot),
            targetMessageId - 1,
            id => parseHermesStoredRowId(messages.find(row => row.renderKey === id)?.id)
          )

          // A → B → A needs the new list, but the original action must not resume or resend.
          const owner = get().bots.find(row => row.id === botId && row.activeAccountId === accountId)
          if (!owner || owner.hermesProfileMissing) return null
          if (owner.activeSessionId !== sessionId) {
            if (owner.hermesPreview?.sessionId === sessionId) patchBot(botId, () => ({ hermesPreview: undefined }))
            return null
          }

          set((current) => {
            const existing = current.messages[botId] ?? []
            // Keep hidden failures and any sends that failed while the rewind RPC was pending.
            const { cutIdx, localFailures } = rewindRange(bot, existing, targetMessageId)
            const truncated = cutIdx >= 0 ? existing.slice(0, cutIdx).concat(localFailures) : existing
            // Refresh can fail. Do not leave the removed tail (or a hidden local failure) in the preview.
            const bots = current.bots.map(row => {
              if (row.id !== botId || row.hermesPreview?.sessionId !== sessionId) return row
              const last = truncated.findLast(message =>
                parseHermesStoredRowId(message.id) !== undefined && (message.text.trim() || message.media?.length))
              return { ...row, hermesPreview: historyPreview(sessionId, last) }
            })
            const history = {
              ...omitAroundAndDescendant(current, [botId]),
              bots,
              messages: { ...current.messages, [botId]: truncated }
            }
            if (!isCurrent()) return history
            return {
              ...history,
              hermesQueueHeld: omitKey(current.hermesQueueHeld, botId),
              chatActionErrors: omitKey(current.chatActionErrors, botId),
              chatActionNotices: {
                ...current.chatActionNotices,
                [botId]: rewindResult.rewoundCount > 0
                  ? t('已回退 {count} 条消息', { count: rewindResult.rewoundCount })
                  : t('已回退到所选位置')
              }
            }
          })

          await get().refreshHermesChat(botId, false, true).catch(() => undefined)
          if (!isCurrent()) return null
          return rewindResult
        } catch (error) {
          if (isCurrent()) setChatActionError(botId, errorMessage(error))
          return null
        }
      })().finally(() => {
        const flights = get().rewindInFlight
        if (flights.get(flightKey) !== flight) return
        const remaining = new Map(flights)
        remaining.delete(flightKey)
        set({ rewindInFlight: remaining })
      })
    },

    editAndResendHermesMessage: async (botId, rowId, text, onBlocked) =>
      (await replay(botId, { kind: 'edit', rowId, text }, onBlocked)) === 'sent',

    regenerateHermesMessage: async (botId, assistantId) =>
      (await replay(botId, { kind: 'regenerate', assistantId })) === 'sent',

    retryLastHermesMessage: async (bot, onAccepted) => {
      let reason: string | undefined
      const outcome = await replay(bot.id, { kind: 'retry', bot }, message => { reason = message }, onAccepted)
      if (outcome === 'blocked') {
        throw new Error(reason || get().chatActionErrors[bot.id] || t('重新生成失败，请重试'))
      }
      return outcome
    },

    captureHermesSidebarRead: () => {
      // One aggregate response can cover multiple logins and even the foreground conversation.
      // Check each Bot independently so a rewind does not discard other profiles' previews.
      const started = prefetchEpoch
      const targets = new Map(get().bots
        .filter(bot => bot.platformId === 'hermes' && !bot.hermesProfileMissing)
        .map(bot => [bot.id, {
          accountId: bot.activeAccountId,
          accountIsCurrent: watchAccount(bot.activeAccountId),
          loginVersion: hermesLoginVersion(bot.activeAccountId),
          sessionId: bot.activeSessionId,
          key: bot.hermesSessionKey,
          selection: sessionSelections.get(bot.id),
          group: bot.hermesFace?.group,
          profile: bot.hermesFace?.profile
        }] as const))
      return (bot, sessionId) => {
        const target = targets.get(bot.id)
        return !!target && target.accountIsCurrent() &&
          target.accountId === bot.activeAccountId && target.loginVersion === hermesLoginVersion(target.accountId) &&
          target.group === bot.hermesFace?.group && target.profile === bot.hermesFace?.profile &&
          target.sessionId === bot.activeSessionId && target.key === bot.hermesSessionKey &&
          target.selection === sessionSelections.get(bot.id) &&
          started >= latestPrefetchInvalidationEpoch(target.accountId, sessionId)
      }
    },

    applySidebarSessionsSnapshot: (accountId, snapshot, isCurrent) => {
      if (!snapshot?.supported || !snapshot.recents || !Array.isArray(snapshot.recents.sessions)) return
      if (!canSendFromAccount(get().accounts[accountId])) return

      const failedProfiles = new Set<string>()
      for (const p of snapshot.profilesFailed ?? []) failedProfiles.add(normalizeProfileName(p))
      for (const err of snapshot.errors ?? []) failedProfiles.add(normalizeProfileName(err.profile))
      for (const p of snapshot.recents.profilesFailed ?? []) failedProfiles.add(normalizeProfileName(p))
      for (const err of snapshot.recents.errors ?? []) failedProfiles.add(normalizeProfileName(err.profile))

      const sessionsByProfile = new Map<string, Map<string, HermesSessionSummary>>()
      const allSlices = [
        ...(snapshot.recents.sessions ?? []),
        ...(snapshot.messaging?.sessions ?? []),
        ...(snapshot.cron?.sessions ?? [])
      ]
      for (const session of allSlices) {
        if (!session || typeof session.id !== 'string' || !session.id || session.archived) continue
        const profile = normalizeProfileName(session.profile)
        let bucket = sessionsByProfile.get(profile)
        if (!bucket) {
          bucket = new Map()
          sessionsByProfile.set(profile, bucket)
        }
        const prev = bucket.get(session.id)
        if (!prev || parseSessionTimestampMs(session.lastActive ?? session.startedAt) >= parseSessionTimestampMs(prev.lastActive ?? prev.startedAt)) {
          bucket.set(session.id, session)
        }
      }

      const unmatchedBotIds: string[] = []
      const advancedBotIds: string[] = []
      set((state) => {
        if (!canSendFromAccount(state.accounts[accountId])) return state
        const anchorGroup = state.bots.find(
          (b) => b.platformId === 'hermes' && b.activeAccountId === accountId
        )?.hermesFace?.group

        let changed = false
        const nextBots = state.bots.map((bot) => {
          if (bot.platformId !== 'hermes' || bot.hermesProfileMissing) return bot
          const belongsToConnection = anchorGroup
            ? bot.hermesFace?.group === anchorGroup ||
              (!bot.hermesFace?.group && bot.activeAccountId === accountId)
            : bot.activeAccountId === accountId
          if (!belongsToConnection) return bot

          const botProfile = normalizeProfileName(bot.hermesFace?.profile)
          if (failedProfiles.has(botProfile)) {
            unmatchedBotIds.push(bot.id)
            return bot
          }
          if (state.typing[bot.id]) return bot

          const deleted = state.deletedHermesSessions.get(bot.activeAccountId)
          const candidates = [...(sessionsByProfile.get(botProfile)?.values() ?? [])].filter((s) => !deleted?.has(s.id))
          if (candidates.length === 0) {
            if (
              bot.activeSessionId ||
              (!bot.hermesPreview?.text && !useHermesSessionActivity.getState().discoveredEmpty[bot.id])
            ) {
              unmatchedBotIds.push(bot.id)
            }
            return bot
          }

          let picked: HermesSessionSummary | undefined
          if (bot.activeSessionId && !bot.activeSessionId.startsWith('draft_')) {
            picked = candidates.find((s) => s.id === bot.activeSessionId)
          } else {
            const mainCandidates = candidates.filter((s) => s.title === 'Bot Chat')
            if (mainCandidates.length === 0 && bot.hermesFace) {
              // `/api/profiles/sessions/sidebar` excludes hidden rows, and canonical "Bot Chat"
              // conversations are hidden on v1.0.0 gateways. Flag the bot unmatched so mainOnly
              // discovery resolves the real Bot Chat instead of binding a non-main side session.
              const isDraftOrLegacyKey = Boolean(bot.activeSessionId?.startsWith('draft_') || bot.hermesSessionKey)
              const hasNonCronCandidate = candidates.some((s) => !['tool', 'kanban', 'cron'].includes(s.source || ''))
              const confirmedEmpty = Boolean(
                !bot.hermesPreview?.text &&
                !hasNonCronCandidate &&
                useHermesSessionActivity.getState().discoveredEmpty[bot.id]
              )
              if (!isDraftOrLegacyKey && !confirmedEmpty) unmatchedBotIds.push(bot.id)
              return bot
            }
            const pool = mainCandidates.length > 0 ? mainCandidates : candidates
            let bestTs = -1
            for (const candidate of pool) {
              const ts = parseSessionTimestampMs(candidate.lastActive ?? candidate.startedAt)
              if (!picked || ts > bestTs) {
                picked = candidate
                bestTs = ts
              }
            }
          }
          if (!picked) {
            if (bot.activeSessionId) unmatchedBotIds.push(bot.id)
            return bot
          }
          if (isCurrent && !isCurrent(bot, picked.id)) return bot

          const parsedTs = parseSessionTimestampMs(picked.lastActive ?? picked.startedAt)
          const cleaned = typeof picked.preview === 'string' ? sanitizeHermesRelayPreview(picked.preview) : { text: '' }
          const formattedText = cleaned.text
          const nextAuthor = picked.botAuthor?.isBot ? picked.botAuthor : cleaned.botAuthor
          const prev = bot.hermesPreview
          const sameSession = prev?.sessionId === picked.id
          const localMessages = bot.activeSessionId === picked.id ? state.messages[bot.id] : undefined
          const lastLocal = localMessages?.findLast(isHermesChatMessage)
          const localLatestTs = localMessages?.length ? latestMessageTimestamp(localMessages) : 0
          const loginVersion = hermesLoginVersion(bot.activeAccountId)
          const watermark = sidebarSessionWatermarks.get(bot.id)
          const sameWatermark =
            watermark?.accountId === bot.activeAccountId &&
            watermark.loginVersion === loginVersion &&
            watermark.sessionId === picked.id
          const isMultiMessageSession = typeof picked.messageCount === 'number' && picked.messageCount > 1
          const countAdvanced =
            typeof picked.messageCount === 'number' &&
            sameWatermark &&
            typeof watermark.messageCount === 'number' &&
            picked.messageCount > watermark.messageCount
          const stageWatermark = () => {
            if (parsedTs > 0 || picked.messageCount !== undefined) {
              pendingSidebarWatermarks.set(bot.id, {
                accountId: bot.activeAccountId,
                loginVersion,
                sessionId: picked.id,
                lastActive: parsedTs,
                messageCount: picked.messageCount
              })
            }
          }

          // `/api/profiles/sessions/sidebar` returns the session's first user prompt as `preview`,
          // NOT the latest message. Never overwrite an existing message-backed preview or loaded
          // local transcript with `picked.preview`; instead, detect activity advances via
          // `lastActive` / `messageCount` and let `refreshHermesChat(id, true)` fetch the real
          // latest message from `getSessionMessages`.
          if (lastLocal || (sameSession && Boolean(prev?.text))) {
            // Heal a previously persisted opener preview if local messages already moved past it.
            const poisonedWithOpener = Boolean(
              lastLocal &&
              sameSession &&
              prev?.text &&
              formattedText &&
              normalizePreviewCompare(prev.text) === normalizePreviewCompare(formattedText) &&
              !previewTextMatchesMessage(formattedText, lastLocal)
            )
            const knownTs = Math.max(
              sameSession && !poisonedWithOpener ? prev.createdAt : 0,
              localLatestTs,
              sameWatermark ? watermark.lastActive : 0
            )
            if (parsedTs > knownTs || countAdvanced) {
              stageWatermark()
              advancedBotIds.push(bot.id)
            }
            if (poisonedWithOpener || (lastLocal && !sameSession)) {
              const healed = historyPreview(picked.id, lastLocal)
              if (
                prev?.sessionId !== healed.sessionId ||
                prev.text !== healed.text ||
                prev.createdAt !== healed.createdAt ||
                !sameBotAuthor(prev.botAuthor, healed.botAuthor)
              ) {
                changed = true
                return { ...bot, hermesPreview: healed }
              }
            }
            return bot
          }

          // Cold start / newly discovered multi-message session: do not display the first user
          // prompt as the latest message; anchor the session ID and queue a real tail read.
          if (isMultiMessageSession) {
            stageWatermark()
            advancedBotIds.push(bot.id)
            if (!sameSession) {
              changed = true
              return {
                ...bot,
                hermesPreview: {
                  sessionId: picked.id,
                  text: '',
                  createdAt: 0
                }
              }
            }
            return bot
          }

          const resolvedTs = parsedTs > 0 ? parsedTs : sameSession ? prev.createdAt : 0
          if (sameSession && resolvedTs < prev.createdAt) return bot
          const nextCreatedAt = sameSession ? Math.max(prev.createdAt, resolvedTs) : resolvedTs
          const preserveExistingText = sameSession && !formattedText && Boolean(prev.text) && nextCreatedAt <= prev.createdAt
          const nextText = preserveExistingText ? prev.text : formattedText
          const resolvedAuthor = preserveExistingText ? (nextAuthor ?? prev.botAuthor) : nextAuthor

          if (prev && (nextCreatedAt > prev.createdAt || (nextText && nextText !== prev.text) || !sameSession)) {
            stageWatermark()
            advancedBotIds.push(bot.id)
          }

          if (
            sameSession &&
            prev.text === nextText &&
            prev.createdAt === nextCreatedAt &&
            sameBotAuthor(prev.botAuthor, resolvedAuthor)
          ) {
            return bot
          }
          changed = true
          return {
            ...bot,
            hermesPreview: {
              sessionId: picked.id,
              text: nextText,
              createdAt: nextCreatedAt,
              ...(resolvedAuthor ? { botAuthor: resolvedAuthor } : {})
            }
          }
        })
        return changed ? { bots: nextBots } : state
      })
      return { unmatchedBotIds, advancedBotIds }
    },

    prefetchHermesSession: async (botId, explicitSessionId, expectedUpdatedAt) => {
      const state = get()
      const bot = state.bots.find((b) => b.id === botId)
      const rpc = electronBridge()?.hermes?.rpc
      if (
        !bot ||
        bot.platformId !== 'hermes' ||
        !bot.hermesFace ||
        bot.hermesProfileMissing ||
        !rpc ||
        state.typing[botId] ||
        !canSendFromAccount(state.accounts[bot.activeAccountId])
      ) {
        return
      }
      const accountId = bot.activeAccountId
      const targetSessionId = explicitSessionId ?? bot.activeSessionId
      if (
        !targetSessionId ||
        targetSessionId.startsWith('draft_') ||
        state.deletedHermesSessions.get(accountId)?.has(targetSessionId)
      ) {
        return
      }
      const loginVersion = hermesLoginVersion(accountId)
      const prefetchKey = JSON.stringify([botId, accountId, targetSessionId, loginVersion])
      if (prefetchInFlight.has(prefetchKey)) return

      const cached = getCachedHermesMessages(botId, accountId, targetSessionId)
      const knownLatest = expectedUpdatedAt ??
        (bot.hermesPreview?.sessionId === targetSessionId ? bot.hermesPreview.createdAt : 0)
      const recent = prefetchRecentAt.get(prefetchKey)
      const recentAt = recent && recent.epoch >= latestPrefetchInvalidationEpoch(accountId, targetSessionId)
        ? recent.at
        : undefined
      const now = Date.now()
      if (cached?.length) {
        const cachedLatest = latestMessageTimestamp(cached)
        if (knownLatest > 0) {
          if (cachedLatest >= knownLatest || (cachedLatest + 1_000 >= knownLatest && recentAt !== undefined && now - recentAt < PREFETCH_COOLDOWN_MS)) {
            return
          }
        } else if (recentAt !== undefined && now - recentAt < PREFETCH_COOLDOWN_MS) {
          return
        }
      }
      if (prefetchInFlight.size >= MAX_CONCURRENT_PREFETCH) return

      const startEpoch = prefetchEpoch
      const perfStart = performance.now()
      const rpcPromise: Promise<HermesRpcResponse | undefined> = Promise.resolve(
        rpc({ accountId, op: 'getSessionMessages', sessionId: targetSessionId, offset: 0, includeReadState: true })
      ).catch(() => undefined)
      const inflightEntry = { promise: rpcPromise, startEpoch }
      prefetchInFlight.set(prefetchKey, inflightEntry)
      const read = beginHistoryRead(bot, targetSessionId)
      try {
        const res = await rpcPromise
        if (
          !res?.ok ||
          !read.current() ||
          profileIsMissing(botId) ||
          startEpoch < latestPrefetchInvalidationEpoch(accountId, targetSessionId)
        ) {
          return
        }
        const latestBot = get().bots.find((b) => b.id === botId && b.activeAccountId === accountId && !b.hermesProfileMissing)
        if (!latestBot) return
        const history = hermesHistory(
          Array.isArray(res.data) ? res.data : asObj(res.data)?.messages,
          botId,
          accountId
        )
        if (!history) return
        const existingCache = getCachedHermesMessages(botId, accountId, targetSessionId)
        const liveMessages = latestBot.activeSessionId === targetSessionId ? get().messages[botId] : undefined
        const liveHasPending = hasPendingLocalMessages(liveMessages)
        let wroteCache = false
        if (!hasPendingLocalMessages(existingCache) && !liveHasPending) {
          const target = { ...latestBot, activeSessionId: targetSessionId }
          const liveSettledBase = !existingCache?.length && liveMessages?.some(m => Boolean(m.hermesSettledPartial))
            ? liveMessages
            : undefined
          const base = existingCache?.length ? existingCache : liveSettledBase
          if (base?.length) {
            const hasSettledPartial = base.some(m => Boolean(m.hermesSettledPartial))
            // Never let a slower prefetch overwrite a fresher transcript already in cache.
            if (latestMessageTimestamp(history) >= latestMessageTimestamp(base)) {
              const overlaps = historyOverlaps(base, history)
              const hasRemoteIds = base.some(m => m.id.startsWith('hermes_'))
              const merged = (overlaps || hasSettledPartial || !hasRemoteIds)
                ? mergeHydratedMessages(base, history, base, true, true, {
                  sessionId: targetSessionId,
                  ...(hasRemoteIds && !overlaps ? { replaceNonOverlappingRemote: true } : {})
                })
                : history
              cacheHermesTranscript(target, merged)
              recordHistoryOffset(target, res.data, overlaps ? 'initial' : 'page', overlaps)
              wroteCache = true
            }
          } else {
            cacheHermesTranscript(target, history)
            recordHistoryOffset(target, res.data, 'initial')
            wroteCache = true
          }
        }
        if (wroteCache) {
          const completedAt = Date.now()
          useHermesSessionActivity.getState().recordHistoryRead(
            hermesModelTargetKey(accountId, targetSessionId),
            perfStart,
            completedAt
          )
          prefetchRecentAt.delete(prefetchKey)
          prefetchRecentAt.set(prefetchKey, { at: completedAt, epoch: startEpoch })
          while (prefetchRecentAt.size > PREFETCH_HISTORY_LIMIT) {
            const oldest = prefetchRecentAt.keys().next().value
            if (oldest === undefined) break
            prefetchRecentAt.delete(oldest)
          }
        }
      } finally {
        read.finish()
        if (prefetchInFlight.get(prefetchKey) === inflightEntry) {
          prefetchInFlight.delete(prefetchKey)
        }
      }
    },

    clearHermesSessionCache: (accountId, sessionId) => {
      invalidateHistory(accountId, sessionId)
      if (accountId) {
        markPrefetchInvalidated(accountId, sessionId)
      } else {
        prefetchEpoch += 1
        prefetchInvalidatedFloor = prefetchEpoch
        prefetchInvalidatedEpoch.clear()
      }
      for (const [botId, entry] of returnToMainTargets) {
        if (!accountId || (entry.accountId === accountId && (!sessionId || entry.sessionId === sessionId))) {
          returnToMainTargets.delete(botId)
        }
      }
      useHermesSessionActivity.getState().clearHistoryReads(accountId, sessionId)
      dropPrefetchMatching((account, session) => !accountId || (account === accountId && (!sessionId || session === sessionId)))
      evictTimelineSnapshot(accountId, sessionId)
      dropHermesSessionCache(accountId, sessionId)
      clearHermesChatImageCache(accountId, sessionId)
      if (!accountId) useHermesClarifyRecords.getState().clearAll()
      else if (!sessionId) useHermesClarifyRecords.getState().clearAccount(accountId)
      else useHermesClarifyRecords.getState().clearSession(accountId, sessionId)
      useClarifySubmissions.getState().clear(accountId ? new Set([accountId]) : undefined, sessionId)
      const matchesReadScope = (key: string) => {
        if (!accountId) return true
        const parsed = safeParseKey(key)
        return parsed?.[1] === accountId && (!sessionId || parsed?.[2] === sessionId)
      }
      for (const key of [...hermesReadWrites.keys()]) {
        if (matchesReadScope(key)) hermesReadWrites.delete(key)
      }
      for (const key of [...hermesReadAcks.keys()]) {
        if (matchesReadScope(key)) hermesReadAcks.delete(key)
      }
      if (!sessionId) set(state => {
        let nextQueueHeld = state.hermesQueueHeld
        if (!accountId) {
          nextQueueHeld = {}
        } else {
          for (const bot of state.bots) {
            if (bot.activeAccountId === accountId && bot.id in nextQueueHeld) {
              nextQueueHeld = omitKey(nextQueueHeld, bot.id)
            }
          }
        }
        return {
          inactiveInterrupted: accountId
            ? Object.fromEntries(Object.entries(state.inactiveInterrupted).filter(([, rows]) => rows[0]?.accountId !== accountId))
            : {},
          ...(nextQueueHeld !== state.hermesQueueHeld ? { hermesQueueHeld: nextQueueHeld } : {})
        }
      })
      if (accountId && sessionId) {
        clearSessionDrafts(accountId, sessionId)
        forgetHermesSessionProvider(accountId, sessionId)
        useHermesSubagentProgress.getState().clear(accountId, sessionId)
        // The gateway confirmed deletion. Cancel any burst/queued/in-flight waits and wake sibling sessions immediately.
        cancelHermesSendsForSession(accountId, sessionId)
        set(state => {
          let next = state
          let interrupted = state.inactiveInterrupted
          let saved = state.inactiveFailedMessages
          let replies = state.hermesReplies
          const bots = state.bots.map(bot => {
            if (bot.platformId !== 'hermes') return bot
            const deletedScope = hermesConversationScope({ ...bot, activeAccountId: accountId, activeSessionId: sessionId })
            const quoteScope = composerScope({ ...bot, activeAccountId: accountId, activeSessionId: sessionId })
            if (next.replyingTo[quoteScope]) next = { ...next, replyingTo: omitKey(next.replyingTo, quoteScope) }
            interrupted = dropInterrupted(interrupted, deletedScope)
            saved = omitKey(saved, deletedScope)
            replies = omitKey(replies, deletedScope)
            if (bot.activeAccountId !== accountId) return bot
            const preview = bot.hermesPreview?.sessionId === sessionId ? undefined : bot.hermesPreview
            if (bot.activeSessionId !== sessionId) return preview === bot.hermesPreview ? bot : { ...bot, hermesPreview: preview }
            markSessionSelection(bot.id)
            transcriptTransitions.delete(bot.id)
            next = {
              ...next, ...clearedSession(next, bot),
              messages: omitKey(next.messages, bot.id),
              hermesSessionViews: omitKey(next.hermesSessionViews, bot.id)
            }
            return { ...bot, activeSessionId: undefined, hermesSessionKey: undefined, hermesPreview: preview }
          })
          const deleted = new Set(state.deletedHermesSessions.get(accountId)).add(sessionId)
          return { ...next, bots, inactiveFailedMessages: saved, inactiveInterrupted: interrupted, hermesReplies: replies,
            deletedHermesSessions: new Map(state.deletedHermesSessions).set(accountId, deleted) }
        })
      }
    },

    finishHermesSessionDeletion: async (botId, accountId, sessionId) => {
      const before = get()
      const bot = before.bots.find(item => item.id === botId)
      const recover = before.selectedBotId === botId && bot?.activeAccountId === accountId && !bot.hermesProfileMissing &&
        bot.activeSessionId === sessionId && !isHermesSessionCreationBlocked(before, botId)
      get().clearHermesSessionCache(accountId, sessionId)
      if (!recover) return
      const viewIsCurrent = watchSelectedBot(botId)
      const accountIsCurrent = watchAccount(accountId)
      const target = { ...bot, activeSessionId: undefined, hermesSessionKey: undefined }
      const canRecover = () => viewIsCurrent() && accountIsCurrent()
      const opening = get().openMainHermesChat(botId, sessionId, canRecover)
      const selection = sessionSelections.get(botId)
      await opening
      if (canRecover() && isCurrentSession(target, selection)) {
        await get().startNewHermesSession(botId, bot.hermesFace ? 'Bot Chat' : undefined, canRecover)
      }
    },

    switchHermesSession: async (botId, sessionId) => {
      const returningToMain = returningToMainBots.delete(botId)
      const state = get()
      const bot = state.bots.find((b) => b.id === botId)
      if (!bot || bot.platformId !== 'hermes' || bot.hermesProfileMissing ||
          state.deletedHermesSessions.get(bot.activeAccountId)?.has(sessionId)) return
      const remembered = returnToMainTargets.get(botId)
      if (returningToMain || (remembered && (remembered.accountId !== bot.activeAccountId || remembered.sessionId === sessionId))) {
        returnToMainTargets.delete(botId)
      } else if (bot.activeSessionId !== sessionId) {
        rememberReturnToMainTarget(bot, sessionId)
      }
      setHermesSessionError(botId)
      const hermes = electronBridge()?.hermes
      if (!hermes?.rpc) return
      const selection = markSessionSelection(botId)
      const read = beginHistoryRead(bot, sessionId)
      const target = { ...bot, activeSessionId: sessionId, hermesSessionKey: bot.activeSessionId === sessionId ? bot.hermesSessionKey : undefined }
      const key = hermesHistoryKey(target)
      const current = () =>
        read.current() &&
        isCurrentSession(target, selection) &&
        !profileIsMissing(botId)
      hermesHistoryRequests.set(key, { request: selection, current })
      const isSwitchingSession = bot.activeSessionId !== sessionId
      let switchedCached: ChatMessage[] | undefined
      if (isSwitchingSession) {
        const currentTransition = transcriptTransitions.get(botId)
        if (!currentTransition || currentTransition.sessionId === bot.activeSessionId) {
          cacheHermesTranscript(bot, get().messages[botId])
        }
        switchedCached = getCachedHermesMessages(bot.id, bot.activeAccountId, sessionId)
        const pageKey = hermesCacheKey(bot.id, bot.activeAccountId, sessionId)
        if (pageKey && !switchedCached) {
          hermesHistoryCursors.delete(pageKey)
          set(s => ({
            hermesHistoryOffsets: omitKey(s.hermesHistoryOffsets, pageKey),
            hermesHistoryBackfilled: omitKey(s.hermesHistoryBackfilled, pageKey)
          }))
        }
        setFreshSession(bot, sessionId, undefined, switchedCached)
      } else {
        setChatActionError(botId)
        set((s) => {
          const patch = omitAroundAndDescendant(s, [botId])
          return Object.keys(patch).length ? patch : s
        })
      }
      const before = get().messages[botId] ?? []
      const activityStore = useHermesSessionActivity.getState()
      const loadKey = hermesModelTargetKey(bot.activeAccountId, sessionId)
      const prefetchKey = JSON.stringify([botId, bot.activeAccountId, sessionId, read.loginVersion])
      const recentPrefetch = prefetchRecentAt.get(prefetchKey)
      const now = Date.now()
      const freshPrefetchHit = Boolean(
        isSwitchingSession &&
        switchedCached?.length &&
        !hasPendingLocalMessages(before) &&
        !prefetchInFlight.has(prefetchKey) &&
        recentPrefetch !== undefined &&
        now >= recentPrefetch.at &&
        now - recentPrefetch.at < PREFETCH_COOLDOWN_MS &&
        recentPrefetch.epoch >= latestPrefetchInvalidationEpoch(bot.activeAccountId, sessionId) &&
        !isBotTranscriptBehindPreview(target, switchedCached, get().hermesReplies)
      )
      if (freshPrefetchHit && recentPrefetch) {
        if (!activityStore.historyReads[loadKey]) {
          activityStore.recordHistoryRead(loadKey, performance.now(), recentPrefetch.at)
        }
        if (get().chatActionErrors[botId] === SYNC_FAILED_TEXT) setChatActionError(botId)
        read.finish()
        finishHermesHistoryRead(botId, key, selection, current)
        return
      }
      read.beginLoad(loadKey, true)
      if (get().chatActionErrors[botId] === SYNC_FAILED_TEXT) setChatActionError(botId)
      try {
        const started = performance.now()
        const inflight = prefetchInFlight.get(prefetchKey)
        const reused = inflight ? await inflight.promise : undefined
        if (!current()) return
        const canReuse = Boolean(
          inflight &&
          reused?.ok &&
          inflight.startEpoch >= latestPrefetchInvalidationEpoch(bot.activeAccountId, sessionId)
        )
        let res = canReuse && reused
          ? reused
          : await hermes.rpc({ accountId: bot.activeAccountId, op: 'getSessionMessages', sessionId,
              ...(bot.hermesFace ? { offset: 0 } : {}) })
        if (!current()) return
        let history = res.ok ? hermesHistory(Array.isArray(res.data) ? res.data : asObj(res.data)?.messages, botId, bot.activeAccountId) : undefined
        const hasLocalHermes = before.some(message => message.id.startsWith('hermes_'))
        let repaired = false
        let replaceNonOverlapping = false
        let preserveLocalOnEmptyArchive = false
        if (history && bot.hermesFace && hasLocalHermes && !historyOverlaps(before, history)) {
          if (res.ok && serverHasMoreRows(res.data)) {
            const archiveRes = await hermes.rpc({
              accountId: bot.activeAccountId, op: 'getSessionMessages', sessionId, archiveWindow: true
            }).catch(() => undefined)
            if (!current()) return
            const archiveHistory = archiveRes?.ok
              ? hermesHistory(Array.isArray(archiveRes.data) ? archiveRes.data : asObj(archiveRes.data)?.messages, botId, bot.activeAccountId)
              : undefined
            if (archiveRes?.ok && archiveHistory) {
              if (archiveHistory.length === 0 && history.length === 0 && serverHasMoreRows(archiveRes.data)) {
                res = archiveRes
                preserveLocalOnEmptyArchive = true
              } else {
                res = archiveRes
                history = archiveHistory
                repaired = true
              }
            } else if (history.length === 0) {
              throw new Error(SYNC_FAILED_TEXT)
            }
          }
          if (!preserveLocalOnEmptyArchive) {
            replaceNonOverlapping = !historyOverlaps(before, history)
          }
        }
        if (!history) throw new Error(SYNC_FAILED_TEXT)
        if (preserveLocalOnEmptyArchive) {
          useHermesSessionActivity.getState().recordHistoryRead(loadKey, started)
          if (get().chatActionErrors[botId] === SYNC_FAILED_TEXT) setChatActionError(botId)
          return
        }
        commitHistory(target, selection, before, history, Boolean(bot.hermesFace),
          replaceNonOverlapping ? { replaceNonOverlappingRemote: true } : undefined)
        const switchedLast = history.findLast(message => message.text.trim() || message.media?.length)
        const latestBotAfterSwitch = get().bots.find(b => b.id === botId)
        if (switchedLast && latestBotAfterSwitch && !latestBotAfterSwitch.hermesProfileMissing &&
            latestBotAfterSwitch.hermesPreview?.sessionId === sessionId) {
          const preview = historyPreview(sessionId, switchedLast)
          if (
            latestBotAfterSwitch.hermesPreview.text !== preview.text ||
            latestBotAfterSwitch.hermesPreview.createdAt !== preview.createdAt ||
            !sameBotAuthor(latestBotAfterSwitch.hermesPreview.botAuthor, preview.botAuthor)
          ) {
            patchBot(botId, () => ({ hermesPreview: preview }))
          }
        }
        if (bot.hermesFace && res.ok) recordHistoryOffset(target, res.data, repaired ? 'archive' : 'initial', !replaceNonOverlapping)
        useHermesSessionActivity.getState().recordHistoryRead(loadKey, started)
        if (get().chatActionErrors[botId] === SYNC_FAILED_TEXT) setChatActionError(botId)
      } catch {
        if (current() && !get().chatActionErrors[botId]) setChatActionError(botId, SYNC_FAILED_TEXT)
      } finally {
        read.finish()
        finishHermesHistoryRead(botId, key, selection, current)
      }
    },

    openMainHermesChat: async (botId, excludedSessionId, deletionView) => {
      const bot = get().bots.find((b) => b.id === botId)
      const hermes = electronBridge()?.hermes
      if (!bot?.hermesFace || bot.hermesProfileMissing || !hermes || get().typing[botId] || get().selectedBotId !== botId) return
      const navigation = beginNavigation(bot, 'main')
      const loginVersion = hermesLoginVersion(bot.activeAccountId)
      const stillSelected = () => navigation.ownsView() && canSendFromAccount(get().accounts[bot.activeAccountId]) &&
        !profileIsMissing(botId) && !get().typing[botId] &&
        (!deletionView || (deletionView() && !isHermesSessionCreationBlocked(get(), botId)))
      set({ sessionNavigation: navigation })
      try {
        const reply = await hermes.rpc({ accountId: bot.activeAccountId, op: 'listSessions', limit: 200, mainOnly: true })
        if (!stillSelected()) return
        if (!reply.ok || !Array.isArray(reply.data)) throw new Error(t('未能读取主对话，请重试。'))
        const deleted = get().deletedHermesSessions.get(bot.activeAccountId)
        const main = reply.data.find(row => row?.title === 'Bot Chat' && !row.archived && row.id !== excludedSessionId && !deleted?.has(row.id))
        let targetId: string | undefined = typeof main?.id === 'string' && main.id ? main.id : undefined
        if (!targetId && !deletionView) {
          const fallbackReply = await hermes.rpc({ accountId: bot.activeAccountId, op: 'listSessions', limit: 50 })
          if (!stillSelected()) return
          if (!fallbackReply.ok || !Array.isArray(fallbackReply.data)) throw new Error(t('未能读取主对话，请重试。'))
          const latestDeleted = get().deletedHermesSessions.get(bot.activeAccountId)
          const fallbackRows = fallbackReply.data.filter((row): row is HermesSessionSummary =>
            Boolean(
              row &&
              typeof row.id === 'string' &&
              row.id &&
              !row.archived &&
              row.id !== excludedSessionId &&
              !latestDeleted?.has(row.id) &&
              !['tool', 'kanban', 'cron'].includes(row.source || '')
            )
          )
          const pageFull = fallbackReply.data.length >= 50
          const isAliveCandidate = (id?: string): id is string =>
            Boolean(
              id &&
              !id.startsWith('draft_') &&
              id !== excludedSessionId &&
              !latestDeleted?.has(id) &&
              (fallbackRows.some(row => row.id === id) || pageFull)
            )
          const rememberedEntry = returnToMainTargets.get(botId)
          const rememberedId =
            rememberedEntry &&
            rememberedEntry.accountId === bot.activeAccountId &&
            rememberedEntry.loginVersion === loginVersion &&
            rememberedEntry.sessionId !== bot.activeSessionId &&
            isAliveCandidate(rememberedEntry.sessionId)
              ? rememberedEntry.sessionId
              : undefined
          const previewId =
            bot.hermesPreview?.sessionId &&
            bot.hermesPreview.sessionId !== bot.activeSessionId &&
            isAliveCandidate(bot.hermesPreview.sessionId)
              ? bot.hermesPreview.sessionId
              : undefined
          targetId =
            rememberedId ??
            previewId ??
            fallbackRows.find(row => row.id !== bot.activeSessionId)?.id ??
            fallbackRows[0]?.id
          if (!targetId && (bot.activeSessionId?.startsWith('draft_') || (!bot.activeSessionId && bot.hermesSessionKey))) {
            returnToMainTargets.delete(botId)
            markSessionSelection(botId)
            setFreshSession(bot, undefined)
            useHermesSessionActivity.getState().markDiscoveredEmpty(botId, true)
            setChatActionError(botId)
            return
          }
        }
        if (!targetId) {
          if (deletionView) {
            setChatActionError(botId)
            return
          }
          throw new Error(t('这个 Bot 还没有主对话。'))
        }
        returnToMainTargets.delete(botId)
        setChatActionError(botId)
        returningToMainBots.add(botId)
        try {
          await get().switchHermesSession(botId, targetId)
        } finally {
          returningToMainBots.delete(botId)
        }
      } catch (error) {
        if (stillSelected()) setChatActionError(botId, errorMessage(error))
      } finally {
        set(state => state.sessionNavigation === navigation ? { sessionNavigation: undefined } : state)
      }
    },

    // The per-bot creation slot still deduplicates after navigation. Only the original
    // view needs to pause sends while a receipt could replace its chat.
    pendingSessionNavigation: botId => {
      const pending = get()?.sessionNavigation
      return pending?.botId === botId && pending.ownsView() ? pending.action : undefined
    },

    startNewHermesSession: async (source, title, deletionView) => {
      const botId = typeof source === 'string' ? source : source.id
      const state = get()
      const bot = state.bots.find(b => b.id === botId)
      if (!bot || bot.platformId !== 'hermes' || bot.hermesProfileMissing) return false
      // Deletion recovery already cleared the old session. Do not bind it to
      // that session's last gateway activity or another session's preview.
      if (deletionView ? !deletionView() || isHermesSessionCreationBlocked(state, botId)
        : hermesSessionCreationReason(state, typeof source === 'string' ? bot : source)) return false
      const navigation = beginNavigation(bot, 'create')
      const current = () => navigation.ownsView() && !profileIsMissing(botId) &&
        (!deletionView || (deletionView() && !get().typing[botId] && !isHermesPromptSending(get().messages[botId])))
      const rememberPreviousMain = () => {
        if (deletionView) return
        rememberReturnToMainTarget(bot)
      }
      set(state => ({
        sessionNavigation: navigation,
        creatingHermesSessions: { ...state.creatingHermesSessions, [botId]: navigation.selection }
      }))
      setHermesSessionError(botId)
      const bridge = electronBridge()
      try {
        if (!bridge?.hermes?.rpc) throw new Error(t('Hermes connection unavailable'))
        const res = await bridge.hermes.rpc({
          accountId: bot.activeAccountId,
          op: 'createSession',
          title: title ?? bot.name
        })
        if (!current()) return false
        if (!res.ok) {
          if (![404, 405, 501].includes(res.status)) throw new Error(res.message)
          // Legacy gateways identify a conversation by X-Hermes-Session-Key.
          rememberPreviousMain()
          cacheHermesTranscript(bot, get().messages[botId])
          setFreshSession(bot, undefined, createId('hermes'))
          return true
        }
        const id = (res.data as { id?: unknown } | null)?.id
        if (typeof id !== 'string' || !id.trim()) throw new Error(t('Hermes returned no session ID'))
        const createdId = id.trim()
        rememberPreviousMain()
        cacheHermesTranscript(bot, get().messages[botId])
        setFreshSession(bot, createdId)
        const activity = useHermesSessionActivity.getState()
        activity.markDiscoveredEmpty(botId, false)
        activity.recordHistoryRead(hermesModelTargetKey(bot.activeAccountId, createdId), performance.now())
        return true
      } catch (error) {
        if (current()) setHermesSessionError(botId, errorMessage(error))
        return false
      } finally {
        set(state => ({
          ...(state.sessionNavigation === navigation ? { sessionNavigation: undefined } : {}),
          ...(state.creatingHermesSessions[botId] === navigation.selection
            ? { creatingHermesSessions: omitKey(state.creatingHermesSessions, botId) } : {})
        }))
      }
    }
  }
}
