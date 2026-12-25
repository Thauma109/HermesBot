import { hermesAdapter, InterruptedHermesReply } from '@adapters/hermes/HermesAdapter'
import { AdapterError, type AttachmentMeta, type SendReceipt } from '@adapters/types'
import { composerScope, hasComposerDraft, temporaryDraftScopes } from '@/components/chat/composerDrafts'
import { createId } from '@shared/id'
import type { HermesForceInterruptResult } from '@shared/ipc'
import { asObj } from '@shared/parse'
import { localizeText, t } from '@/lib/i18n'
import { canSendFromAccount, isBotForeground, promoteBotInGroup } from '@/lib/selectors'
import { consumeDeferredHermesSessionRefresh, notifyHermesSessionMutated } from '@/services/hermesSessionChanges'
import { getEventBot } from '@/services/sessionEvents'
import type { Bot, ChatMessage } from '@/types'
import type { BotStoreRuntime } from './botStoreRuntime'
import {
  ATTACHMENTS_LOST_TEXT, clearNoReplyFlag, deliveryAfterError, hasLostAttachments,
  HERMES_PARTIAL_REPLY_TEXT, HERMES_REDIRECT_LIMIT_TEXT, HERMES_STEER_QUEUED_TEXT, HERMES_STEER_UNCONFIRMED_TEXT,
  HERMES_STREAM_OVERFLOW_TEXT, HERMES_SUBMIT_UNCONFIRMED_TEXT, INTERRUPTED_QUEUE_TEXT, isNonRetryableHermesNotice,
  SEND_HARD_TIMEOUT_MS, SEND_STILL_PENDING_TEXT, SEND_TIMEOUT_TEXT, SendTimeoutError, recoverableLocalMessages, unassignedFailureScope, withTimeout
} from './delivery'
import { hermesLoginVersion, isHermesAuthExpired } from './hermesLogin'
import { dashboardTextError, DASHBOARD_TEXT_TOO_LONG, messageOutboundText } from './hermesMessageText'
import { interruptedRequest } from './interruptedTurns'
import { hermesStatusSessionId, isHermesSessionCompressing, useHermesSessionActivity } from './hermesSessionActivity'
import { hasPendingHermesTurnSettings, pendingHermesTurnSettings } from './hermesTurnPresets'
import { invalidateHermesSessionModel } from './hermesSessionModel'
import { useHermesSessionDetails } from './hermesSessionDetails'
import { createHermesSendScheduler, EXPIRED_SEND_ERROR, type RewoundSend } from './hermesSendScheduler'
import { hermesHistory, interruptedFinalPayload, mergeHydratedMessages, mergeIncomingReply, mergeReplyDelta, sameChatMessage } from './historyNormalizers'
import { cancelPlatformTurn } from './platformCancel'
import { hermesConversationScope, hermesModelTargetKey, usePrefsStore, type HermesBusySendMode } from './prefsStore'
import { markStalledReply, replyWatchdog } from './replyWatchdog'
import { commitDeferredWorkspace, flushWorkspacePersistence, runStreamingDelta } from './botStorePersistence'
import {
  appendTurnMessage,
  electronBridge,
  errorMessage,
  hermesQueueReason,
  MISSING_PROFILE_SEND_ERROR,
  NO_REPLY_TEXT,
  SYNC_FAILED_TEXT,
  omitKey,
  replyAfterSteers,
  type HermesBotState,
  type BotStoreApi,
  type BotStoreGet,
  type BotStoreSet,
  type HermesSend,
  type HermesSendMode
} from './botStoreTypes'

type DeliverySlice = Pick<
  HermesBotState,
  | 'forceStopOffers'
  | 'forceStopPending'
  | 'hermesQueueHeld'
  | 'chatActionNotices'
  | 'sendMessage'
  | 'sendRewoundHermesMessage'
  | 'restoreUnassignedDraft'
  | 'dismissUnassignedFailure'
  | 'cancelQueuedMessage'
  | 'beginQueuedMessageEdit'
  | 'editQueuedMessage'
  | 'resumeHermesQueue'
  | 'moveQueuedMessageNext'
  | 'prioritizeQueuedMessage'
  | 'guideQueuedMessage'
  | 'keepHermesSendWindow'
  | 'retryMessage'
  | 'receiveMessage'
  | 'applyMessageDelta'
  | 'setTyping'
  | 'finishReply'
  | 'setActivity'
  | 'cancelGeneration'
  | 'forceInterruptGeneration'
  | 'clearForceStopOffer'
  | 'clearChatActionNotice'
>

const HERMES_STEER_COALESCE_WINDOW_MS = 1_500
const HERMES_STEER_RECONCILE_FAST_POLLS = 10
const HERMES_STEER_RECONCILE_MAX_POLLS = 45
const HERMES_STEER_RECONCILE_FAST_MS = 400
const HERMES_STEER_RECONCILE_SLOW_MS = 1_000
const HERMES_STEER_RECONCILE_IDLE_RECHECK_MS = 300

function normalizeSteerText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim()
}

function matchesSteerText(rawText: unknown, targetText: string): boolean {
  if (typeof rawText !== 'string' || !targetText) return false
  const norm = normalizeSteerText(rawText)
  return norm === targetText || norm.endsWith(`\n\n${targetText}`) || norm.endsWith(`\n${targetText}`)
}

interface SteerBaseline {
  turn: ChatMessage[]
  priorLastRemoteId?: string
  priorPostAnchorCounts: ReadonlyMap<string, number>
  priorSameUserEntries: ReadonlyArray<{ createdAt?: number; isRemote: boolean; isSteer: boolean }>
}

function isConfirmedSteerBaselineMessage(
  m: ChatMessage,
  accountId: string,
  messageId: string
): boolean {
  return (
    m.accountId === accountId &&
    m.role === 'user' &&
    m.id !== messageId &&
    (m.id.startsWith('hermes_') || m.delivery === 'sent' || m.delivery === 'accepted')
  )
}

function captureSteerBaseline(
  messages: ChatMessage[] | undefined,
  accountId: string,
  messageId: string,
  targetText: string
): SteerBaseline {
  const list = messages ?? []
  const turn: ChatMessage[] = []
  let priorLastRemoteId: string | undefined
  for (const m of list) {
    if (isConfirmedSteerBaselineMessage(m, accountId, messageId) && !m.botAuthor) {
      if (!m.hermesSteer) turn.length = 0
      if (!m.hermesSteer || turn.length) turn.push(m)
    }
    if (m.accountId === accountId && m.id.startsWith('hermes_')) {
      priorLastRemoteId = m.id
    }
  }
  const priorSameUserEntries: Array<{ createdAt?: number; isRemote: boolean; isSteer: boolean }> = []
  const priorPostAnchorCounts = new Map<string, number>()

  let matchesAfter = 0
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i]!
    const isRemote = m.id.startsWith('hermes_')
    if (m.accountId === accountId && isRemote && !priorPostAnchorCounts.has(m.id)) {
      priorPostAnchorCounts.set(m.id, matchesAfter)
    }
    if (
      isConfirmedSteerBaselineMessage(m, accountId, messageId) &&
      matchesSteerText(messageOutboundText(m), targetText)
    ) {
      matchesAfter += 1
      priorSameUserEntries.push({
        createdAt: typeof m.createdAt === 'number' && Number.isFinite(m.createdAt) ? m.createdAt : undefined,
        isRemote,
        isSteer: Boolean(m.hermesSteer)
      })
    }
  }
  return {
    turn,
    priorLastRemoteId,
    priorPostAnchorCounts,
    priorSameUserEntries
  }
}

// Recent-only history can omit the latest known row. Count repeated text
// after a shared anchor, or only within the returned window when none remains.
function newSteerMatches(rows: Array<Record<string, unknown> | null>, baseline: SteerBaseline, text: string) {
  let anchor = -1
  let priorMatches: number | undefined
  let earliest: number | undefined
  for (const [index, row] of rows.entries()) {
    const id = row?.id
    if (typeof id === 'string' && baseline.priorPostAnchorCounts.has(id)) {
      anchor = index
      priorMatches = baseline.priorPostAnchorCounts.get(id)
      if (id === baseline.priorLastRemoteId) break
    }
    const ts = row?.createdAt
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) earliest = Math.min(earliest ?? ts, ts)
  }
  const start = earliest
  const countedPriorEntries = priorMatches === undefined
    ? (start === undefined
      ? baseline.priorSameUserEntries.filter(entry => !entry.isRemote)
      : baseline.priorSameUserEntries.filter(entry =>
          entry.createdAt !== undefined ? entry.createdAt >= start - 1_000 : !entry.isRemote
        ))
    : undefined
  const count = priorMatches ?? countedPriorEntries!.length
  const candidates = rows.slice(anchor + 1).filter((row): row is Record<string, unknown> =>
    row?.role === 'user' && matchesSteerText(row.text, text)
  )
  // A truncated window can contain just the append, with an identical
  // original prompt outside it. The count alone cannot prove non-delivery.
  const matches = candidates.slice(count)
  const priorNonSteerCount = countedPriorEntries?.filter(entry => !entry.isSteer).length ?? 0
  const candidateNonSteerCount = candidates.filter(row => !row.hermesSteer).length
  const ambiguous = anchor < 0 && !matches.length &&
    priorNonSteerCount > candidateNonSteerCount &&
    candidates.some(row => row.hermesSteer &&
      (typeof row.id !== 'string' || !baseline.priorPostAnchorCounts.has(row.id)))
  return { matches, ambiguous }
}

function steerPacingKey(
  accountId: string,
  targetBot: Pick<Bot, 'id' | 'activeSessionId' | 'hermesPreview'>
): string {
  return `${accountId}\0${hermesStatusSessionId(targetBot as Bot) || targetBot.activeSessionId || targetBot.id}`
}

function isUnpinnedStopError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  const message = error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? '')
  return code === 'turn-stop-unpinned' || message.includes('未发送停止请求') || message.includes('stop request was not sent') || message.includes('turn-stop-unpinned')
}

export function createBotStoreDeliverySlice(
  set: BotStoreSet,
  get: BotStoreGet,
  api: BotStoreApi,
  rt: BotStoreRuntime
): DeliverySlice {
    const {
    watchSelectedBot,
    updateMessage,
    patchBot,
    sessionSelections,
    omitAroundAndDescendant,
    isCurrentSession,
    transcriptTransitions,
    finalizedReplies,
    watchAccount,
    sendQueues,
    wakeQueue,
    activeHermesSends,
    hermesOutbox,
    hermesQueuedAt,
    hermesSessionCache,
    hermesBursts,
    hermesCacheKey,
    sameHermesTarget,
    profileIsMissing,
    queuedSelection,
    moveNext,
    waitingForApproval,
    adoptHermesSession,
    applyAccountLive,
    applySettleAccountBusy,
    clearedTurn,
    withIncomingReply,
    ensureAccountLive,
    settleAccountBusy,
    setChatActionError,
    setChatActionNotice,
    setForceStopOffer,
    attempts,
    finalizeOutboxSend
  } = rt

  const replayAcceptedHooks = new Map<string, () => void>()

  api.subscribe((state, previous) => {
    const offers = state.forceStopOffers
    if (!offers || !Object.keys(offers).length) return
    const toClear = new Set<string>()
    if (
      previous.selectedBotId &&
      previous.selectedBotId in offers &&
      (state.selectedBotId !== previous.selectedBotId || (!previous.selectedGroupChat && Boolean(state.selectedGroupChat)))
    ) {
      toClear.add(previous.selectedBotId)
    }
    for (const [botId, offer] of Object.entries(offers)) {
      const bot = state.bots.find((b) => b.id === botId)
      const prevBot = previous.bots.find((b) => b.id === botId)
      if (!bot || bot.activeAccountId !== offer.accountId || bot.hermesSessionKey !== offer.sessionKey) {
        toClear.add(botId)
        continue
      }
      const currentSession = hermesStatusSessionId(bot) ?? bot.activeSessionId
      const prevSession = prevBot ? hermesStatusSessionId(prevBot) ?? prevBot.activeSessionId : currentSession
      if (offer.sessionId !== currentSession && (prevSession !== currentSession || (offer.sessionId && currentSession))) {
        toClear.add(botId)
        continue
      }
      const nextAcc = state.accounts[offer.accountId]
      const prevAcc = previous.accounts[offer.accountId]
      if (!nextAcc || nextAcc.status === 'offline' || nextAcc.status === 'error' ||
          (prevAcc && ((prevAcc.status !== nextAcc.status && (prevAcc.status === 'offline' || prevAcc.status === 'error')) ||
            prevAcc.connectionGate !== nextAcc.connectionGate))) {
        toClear.add(botId)
      }
    }
    if (!toClear.size) return
    set((current) => {
      let nextOffers = current.forceStopOffers
      for (const botId of toClear) nextOffers = omitKey(nextOffers, botId)
      return nextOffers === current.forceStopOffers ? current : { forceStopOffers: nextOffers }
    })
  })

  useHermesSessionActivity.subscribe((activityState, prevActivityState) => {
    if (activityState.gatewayTurns === prevActivityState.gatewayTurns) return
    const offers = get().forceStopOffers
    if (!offers || !Object.keys(offers).length) return
    const toClear: string[] = []
    for (const [botId, offer] of Object.entries(offers)) {
      const bot = get().bots.find((b) => b.id === botId)
      const sessionId = offer.sessionId ?? (bot ? hermesStatusSessionId(bot) : undefined)
      const key = hermesModelTargetKey(offer.accountId, sessionId)
      if (prevActivityState.gatewayTurns[key] && !activityState.gatewayTurns[key] && !get().typing[botId]) {
        toClear.push(botId)
      }
    }
    if (!toClear.length) return
    set((current) => {
      let nextOffers = current.forceStopOffers
      for (const botId of toClear) nextOffers = omitKey(nextOffers, botId)
      return nextOffers === current.forceStopOffers ? current : { forceStopOffers: nextOffers }
    })
  })

  // The original send is over. Read through the normal guarded history path
  // only. A few spaced reads cover delayed persistence and API Key sessions
  // without live status. Running Dashboard turns also use the status poller.
  const recoverPartial = (bot: Bot, selection: symbol | undefined, requestId: string) => {
    const accountId = bot.activeAccountId
    const accountIsCurrent = watchAccount(accountId)
    const version = hermesLoginVersion(accountId)
    const key = hermesModelTargetKey(accountId, bot.activeSessionId)
    const delays = [1_500, 4_000, 10_000, 25_000]
    const read = async (index: number) => {
      const state = get()
      if (!accountIsCurrent() || hermesLoginVersion(accountId) !== version || !isCurrentSession(bot, selection) ||
          !canSendFromAccount(state.accounts[accountId]) || state.typing[bot.id] || profileIsMissing(bot.id) ||
          interruptedRequest(bot, state.messages[bot.id]) !== requestId) return
      // Status polling or a push may already have refreshed this turn.
      const activity = useHermesSessionActivity.getState()
      const lastRead = activity.historyReads[key]
      if (!index || (!activity.loadingHistory[key] && (!lastRead || Date.now() - lastRead.at >= 1_000))) {
        await state.refreshHermesChat(bot.id, false, true).catch(() => undefined)
      }
      const delay = delays[index]
      if (delay !== undefined) setTimeout(() => void read(index + 1), delay)
    }
    void read(0)
  }

  /** Hand a stored user message to the bot's platform adapter. */
  const deliver = async (botId: string, messageId: string, retry = false, hermesSend?: HermesSend, allowNewTurn = false) => {
    const state = get()
    const liveBot = state.bots.find((b) => b.id === botId)
    const initialBot = hermesSend?.bot ?? liveBot
    const message = hermesSend?.message ?? state.messages[botId]?.find((m) => m.id === messageId)
    if (!liveBot || !initialBot || !message || liveBot.activeAccountId !== message.accountId || initialBot.activeAccountId !== message.accountId) {
      hermesQueuedAt.delete(messageId)
      hermesSend?.finish()
      return
    }
    let bot: Bot = initialBot

    const updateDelivery = (patch: Partial<ChatMessage>) => {
      if (hermesSend) hermesSend.message = { ...hermesSend.message, ...patch }
      updateMessage(botId, messageId, patch)
    }

    const missing = profileIsMissing(botId)
    if (missing || isHermesAuthExpired(message.accountId)) {
      hermesQueuedAt.delete(messageId)
      updateDelivery({ delivery: 'failed', error: t(missing ? MISSING_PROFILE_SEND_ERROR : EXPIRED_SEND_ERROR) })
      hermesSend?.finish()
      return
    }

    const adapter = bot.platformId === 'hermes' ? hermesAdapter : undefined
    if (!adapter) {
      hermesQueuedAt.delete(messageId)
      updateDelivery({ delivery: 'failed', error: 'This platform is not available yet.' })
      hermesSend?.finish()
      return
    }

    const key = JSON.stringify([botId, messageId])
    const attempt = attempts.begin(key)
    if (!attempt) {
      hermesSend?.finish()
      return
    }
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      hermesQueuedAt.delete(messageId)
      attempts.finish(key, attempt)
      hermesSend?.finish()
    }
    const accountIsCurrent = hermesSend ? () => hermesSend.accountIsCurrent() : watchAccount(message.accountId)
    const isCurrent = () => attempts.isCurrent(key, attempt) && accountIsCurrent() &&
      get().bots.some((b) => b.id === botId && b.activeAccountId === message.accountId) &&
      (hermesSend !== undefined || get().messages[botId]?.some((m) => m.id === messageId && m.accountId === message.accountId))
    const currentMessage = () => get().messages[botId]?.find((m) => m.id === messageId) ?? hermesSend?.message
    const selection = sessionSelections.get(botId)
    if (retry) updateDelivery({ delivery: 'sending', error: undefined })

    const outboundText = messageOutboundText(message)
    if (bot.platformId === 'hermes' && message.hermesSteer) {
      let deferred = false
      let steerSucceeded = false
      const pacingKey = steerPacingKey(message.accountId, bot)
      const pacingEntry = rt.hermesSteerPacing.get(pacingKey) ?? { inFlight: 0, lastDispatchedAt: Date.now() }
      pacingEntry.inFlight += 1
      pacingEntry.lastDispatchedAt = Date.now()
      rt.hermesSteerPacing.set(pacingKey, pacingEntry)
      try {
        if (message.attachments?.length) throw new Error(t('运行中只能追加文字'))
        const bridge = electronBridge()?.hermes
        if (!bridge) throw new Error(t('Hermes connection unavailable'))
        const isExternalSteer = Boolean(hermesSend?.externalSteer)
        const steerSessionId = isExternalSteer ? hermesStatusSessionId(bot) : bot.activeSessionId
        const targetSteerText = normalizeSteerText(outboundText)
        const steerBaseline = captureSteerBaseline(get().messages[botId], message.accountId, messageId, targetSteerText)
        const unconfirmed = {
          delivery: 'no-reply' as const, error: HERMES_SUBMIT_UNCONFIRMED_TEXT,
          ...(isExternalSteer ? {} : { hermesSteerPromptId: steerBaseline.turn[0]?.id })
        }
        const reconcileLoginVersion = hermesLoginVersion(message.accountId)
        const ownsSteer = () =>
          isCurrent() && !hermesSend?.cancelled &&
          hermesLoginVersion(message.accountId) === reconcileLoginVersion &&
          hermesOutbox.get(messageId) === hermesSend &&
          (!steerSessionId || !get().deletedHermesSessions.get(message.accountId)?.has(steerSessionId))
        const reconcileStillCurrent = () => ownsSteer() && isCurrentSession(bot, selection)
        const waitReconcile = (ms: number) => new Promise<void>(resolve => {
          let settled = false
          const wake = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (hermesSend && hermesSend.cancelWait === wake) hermesSend.cancelWait = undefined
            resolve()
          }
          if (hermesSend) hermesSend.cancelWait = wake
          const timer = setTimeout(wake, ms)
        })
        const isAccountDisconnecting = () => {
          const acc = get().accounts[message.accountId]
          return acc?.connectionGate === 'manual' && Boolean(acc.pending)
        }
        const isAccountUnavailable = () => {
          if (isHermesAuthExpired(message.accountId)) return true
          const acc = get().accounts[message.accountId]
          return !acc || acc.status === 'offline' || acc.status === 'error' ||
            (acc.connectionGate === 'manual' && !acc.pending)
        }
        const settleAbortedReconcile = (): 'aborted' => {
          // Navigation stops polling and fallback sends, but the original outbox entry
          // still owns the pending row, even after switching away and immediately back.
          if (ownsSteer() && currentMessage()?.delivery === 'sending') {
            updateDelivery(unconfirmed)
            // A fast return may already have hydrated history while this row was in flight.
            // Recheck that view once, without restarting the steer or refreshing a different chat.
            if (get().bots.some(current => sameHermesTarget(current, bot))) {
              void get().refreshHermesChat(botId, false, true).catch(() => undefined)
            }
            return 'aborted'
          }
          const currentState = get()
          const sessionDeleted = Boolean(
            bot.activeSessionId && currentState.deletedHermesSessions.get(message.accountId)?.has(bot.activeSessionId)
          )
          const stillInSameView =
            attempts.isCurrent(key, attempt) &&
            !sessionDeleted &&
            Boolean(currentState.accounts[message.accountId]) &&
            isCurrentSession(bot, selection)
          if (stillInSameView) {
            const visibleRow = currentState.messages[botId]?.find(
              row => row.id === messageId && row.accountId === message.accountId
            )
            if (visibleRow?.delivery === 'sending') {
              const abortedError = hermesSend?.cancelled &&
                hermesLoginVersion(message.accountId) === reconcileLoginVersion &&
                accountIsCurrent()
                ? t('追加已取消，消息未发送，请重试')
                : t('连接已变更，消息未发送，请重试')
              updateDelivery({ delivery: 'failed', error: abortedError })
            }
          }
          return 'aborted'
        }
        const reconcileSteerDelivery = async (): Promise<'delivered' | 'steer-fallback-queue' | 'aborted'> => {
          if (!reconcileStillCurrent()) return settleAbortedReconcile()
          updateDelivery({ delivery: 'sending', error: undefined })
          const verifySessionId = steerSessionId && !steerSessionId.startsWith('draft_') ? steerSessionId : undefined
          if (!verifySessionId || !bridge.rpc) {
            throw new Error(t('追加发送失败，请重试'))
          }
          const checkHistoryDelivered = async (): Promise<'delivered' | 'absent' | 'uncertain' | 'error'> => {
            const historyRes = await bridge.rpc({
              accountId: message.accountId,
              op: 'getSessionMessages',
              sessionId: verifySessionId,
              recentOnly: true
            }).catch(() => undefined)
            if (!historyRes || !historyRes.ok) return 'error'
            const rawRows = Array.isArray(historyRes.data) ? historyRes.data : asObj(historyRes.data)?.messages
            if (!Array.isArray(rawRows)) return 'error'
            if (!ownsSteer()) return 'absent'
            const rows = rawRows.map(asObj)
            const { matches, ambiguous } = newSteerMatches(rows, steerBaseline, targetSteerText)
            if (ambiguous) return 'uncertain'
            if (!matches.length) return 'absent'
            if (isCurrentSession(bot, selection) && !matches.some(row => row.hermesSteer)) {
              // Legacy gateways return plain user rows for appends. Never use an
              // earlier echo or a bot-relayed turn as proof of a new delivery.
              const prompt = isExternalSteer ? undefined : steerBaseline.turn[0]
              const promptText = prompt && normalizeSteerText(messageOutboundText(prompt))
              const isPromptRow = (candidate: Record<string, unknown> | null) =>
                Boolean(candidate && candidate.role === 'user' && !candidate.botAuthor && !candidate.hermesSteer)
              const matchesPromptText = (candidate: Record<string, unknown> | null) =>
                Boolean(promptText && isPromptRow(candidate) && typeof candidate?.text === 'string' &&
                  normalizeSteerText(candidate.text) === promptText)
              const exactPromptIndex = prompt
                ? rows.findIndex(row => isPromptRow(row) && row?.id === prompt.id)
                : -1
              const sentSecond = Math.floor(message.createdAt / 1000) * 1000
              const fresh = matches.some(row => {
                const index = rows.indexOf(row)
                if (row.botAuthor) return false
                if (typeof row.createdAt === 'number' && row.createdAt >= 1_000_000_000 && row.createdAt < sentSecond) return false
                let promptIndex = exactPromptIndex
                if (promptIndex < 0 && prompt && promptText) {
                  for (let i = index - 1; i >= 0; i -= 1) {
                    if (matchesPromptText(rows[i]!)) {
                      promptIndex = i
                      break
                    }
                  }
                  if (promptIndex < 0) {
                    promptIndex = rows.findIndex(matchesPromptText)
                  }
                }
                if (index <= promptIndex) return false
                // A different intervening question starts another turn.
                return promptIndex < 0 || !rows.slice(promptIndex + 1, index).some(previous =>
                  previous?.role === 'user' && !previous.hermesSteer && !matchesSteerText(previous.text, targetSteerText))
              })
              return fresh ? 'delivered' : 'uncertain'
            }
            if (isExternalSteer) {
              if (rows.some(row => !row)) return 'error'
              const sentSecond = Math.floor(message.createdAt / 1000) * 1000
              const fresh = matches.some(row =>
                Boolean(row.hermesSteer) &&
                !row.botAuthor &&
                (typeof row.createdAt !== 'number' || row.createdAt < 1_000_000_000 || row.createdAt >= sentSecond)
              )
              return fresh ? 'delivered' : 'uncertain'
            }
            // A different turn can have a same-second, same-text steer. Use the
            // transcript's one-to-one matching against the original prompt only.
            if (!steerBaseline.turn.length) return 'uncertain'
            if (rows.some(row => !row)) return 'error'
            const history = hermesHistory(rawRows, botId, message.accountId)
            if (!history) return 'error'
            const pending: ChatMessage = { ...message, ...unconfirmed }
            const merged = mergeHydratedMessages([...steerBaseline.turn, pending], history, undefined, true)
            return merged.some(row => row.renderKey === messageId && row.hermesSteer && row.delivery === 'sent' &&
              matches.some(match => match.id === row.id)) ? 'delivered' : 'uncertain'
          }
          const readTurnStatus = async (): Promise<'working' | 'waiting' | 'idle' | 'unknown'> => {
            const activeRun = activeHermesSends.get(message.accountId)
            if (activeRun && sameHermesTarget(activeRun.bot, bot) && get().typing[botId]) {
              return 'working'
            }
            const statusRes = await bridge.rpc({
              accountId: message.accountId,
              op: 'sessionLiveStatus',
              sessionId: verifySessionId
            }).catch(() => undefined)
            if (statusRes?.ok && (statusRes.data === 'working' || statusRes.data === 'waiting' || statusRes.data === 'idle')) {
              return statusRes.data
            }
            return 'unknown'
          }

          let consecutiveErrors = 0
          let workingPolls = 0
          let idleRechecked = false
          while (reconcileStillCurrent()) {
            if (isAccountDisconnecting()) {
              await waitReconcile(HERMES_STEER_RECONCILE_FAST_MS)
              continue
            }
            if (isAccountUnavailable()) throw new Error(t('连接已断开，消息未发送'))
            const verdict = await checkHistoryDelivered()
            if (verdict === 'delivered' && ownsSteer()) {
              steerSucceeded = true
              updateDelivery({ delivery: 'sent', error: undefined })
              if (isCurrentSession(bot, selection)) void get().refreshHermesChat(botId, true).catch(() => undefined)
              return 'delivered'
            }
            if (!reconcileStillCurrent()) return settleAbortedReconcile()
            if (verdict === 'uncertain') {
              // Evidence conflicts with this turn. Going idle cannot prove non-delivery.
              updateDelivery(unconfirmed)
              return 'aborted'
            }
            if (verdict === 'absent') {
              const turnStatus = await readTurnStatus()
              if (!reconcileStillCurrent()) return settleAbortedReconcile()
              // A readable history without the steer still needs a known turn status.
              if (turnStatus !== 'unknown') consecutiveErrors = 0
              if (turnStatus === 'idle') {
                if (!idleRechecked) {
                  idleRechecked = true
                  await waitReconcile(HERMES_STEER_RECONCILE_IDLE_RECHECK_MS)
                  continue
                }
                if (allowNewTurn) {
                  deferred = true
                  return 'steer-fallback-queue'
                }
                throw new Error(t('当前回复已结束，追加未发送'))
              }
              if (turnStatus === 'working' || turnStatus === 'waiting') {
                idleRechecked = false
                workingPolls += 1
                if (workingPolls > HERMES_STEER_RECONCILE_MAX_POLLS) {
                  if (isAccountUnavailable()) throw new Error(t('连接已断开，消息未发送'))
                  throw new Error(t('连接超时，消息未发送，请重试'))
                }
                await waitReconcile(
                  workingPolls <= HERMES_STEER_RECONCILE_FAST_POLLS
                    ? HERMES_STEER_RECONCILE_FAST_MS
                    : HERMES_STEER_RECONCILE_SLOW_MS
                )
                continue
              }
            }
            consecutiveErrors += 1
            if (isAccountUnavailable()) throw new Error(t('连接已断开，消息未发送'))
            if (consecutiveErrors >= 2) throw new Error(t('追加发送失败，请重试'))
            await waitReconcile(HERMES_STEER_RECONCILE_FAST_MS)
          }
          return settleAbortedReconcile()
        }

        const response = await bridge.rpc({
          accountId: message.accountId, op: 'steerMessage', botId,
          sessionId: steerSessionId,
          sessionKey: bot.hermesSessionKey, text: outboundText, ...(hermesSend?.externalSteer ? { externalTurn: true as const } : {})
        }).catch(() => undefined)
        if (!response) {
          const resolved = await reconcileSteerDelivery()
          if (resolved === 'steer-fallback-queue') return 'steer-fallback-queue' as const
          return
        }
        if (!response.ok) {
          if (response.code === 'steer-awaiting-approval' || response.code === 'steer-starting-wait') {
            if (!isCurrent()) return
            deferred = true
            const session = hermesStatusSessionId(bot)
            if (response.code === 'steer-awaiting-approval') {
              if (session) useHermesSessionActivity.getState().observeGatewayTurn(hermesModelTargetKey(bot.activeAccountId, session), 'waiting')
              updateDelivery({ hermesSteer: undefined, delivery: 'queued', error: hermesQueueReason('waiting') })
              return 'approval-wait' as const
            }
            updateDelivery({ hermesSteer: undefined, delivery: 'queued', error: hermesQueueReason('working') })
            return 'steer-wait' as const
          }
          if (allowNewTurn && response.code === 'steer-turn-idle' && isCurrent()) {
            deferred = true
            return 'turn-idle' as const
          }
          if (response.code === 'steer-not-applied') {
            if (allowNewTurn && isCurrent()) {
              deferred = true
              return 'steer-fallback-queue' as const
            }
            throw new Error(response.message ? localizeText(response.message) : t('本轮未接收这条追加消息'))
          }
          if (response.code === 'steer-unconfirmed') {
            const resolved = await reconcileSteerDelivery()
            if (resolved === 'steer-fallback-queue') return 'steer-fallback-queue' as const
            return
          }
          if (response.code === 'steer-queued' || response.code === 'redirect_restart_limit_exceeded') {
            if (isCurrent()) {
              updateDelivery({
                delivery: 'no-reply',
                error: response.code === 'steer-queued'
                  ? HERMES_STEER_QUEUED_TEXT
                  : (response.message && response.message !== HERMES_REDIRECT_LIMIT_TEXT ? localizeText(response.message) : HERMES_REDIRECT_LIMIT_TEXT)
              })
            }
            return
          }
          throw new Error(response.message)
        }
        steerSucceeded = true
        if (isCurrent()) updateDelivery({ delivery: 'sent', error: undefined,
          ...(asObj(response.data)?.redirected === true ? { hermesRedirect: true } : {}) })
      } catch (error) {
        if (isCurrent()) updateDelivery({ delivery: 'failed', error: errorMessage(error) })
      } finally {
        pacingEntry.inFlight = Math.max(0, pacingEntry.inFlight - 1)
        if (steerSucceeded) {
          pacingEntry.lastDispatchedAt = Date.now()
        } else if (pacingEntry.inFlight === 0) {
          for (const [entryKey, entry] of rt.hermesSteerPacing) {
            if (entry === pacingEntry) rt.hermesSteerPacing.delete(entryKey)
          }
        }
        if (deferred) attempts.finish(key, attempt)
        else finish()
      }
      return
    }

    const adoptAcceptedSession = (sessionId?: string) => {
      if (!sessionId || sessionId === bot.activeSessionId) return
      const currentBot = bot
      if (hermesSend) adoptHermesSession(currentBot, sessionId)
      const loading = transcriptTransitions.get(botId)
      const stillViewing = isCurrentSession(currentBot, selection)
      if (stillViewing && (!loading || loading.sessionId !== currentBot.activeSessionId)) {
        if (currentBot.platformId === 'hermes') {
          set(state => {
            const entry = state.bots.find(item => item.id === botId)
            if (!entry || entry.activeSessionId === sessionId) return state
            const existing = state.hermesSessionViews[botId]
            const viewId = existing?.sessionId === entry.activeSessionId && existing?.accountId === entry.activeAccountId
              ? existing.viewId : entry.activeSessionId
            return {
              bots: state.bots.map(item => item.id === botId ? { ...item, activeSessionId: sessionId } : item),
              hermesSessionViews: { ...state.hermesSessionViews, [botId]: { accountId: entry.activeAccountId, sessionId, viewId } }
            }
          })
        } else patchBot(botId, () => ({ activeSessionId: sessionId }))
      }
      bot = { ...currentBot, activeSessionId: sessionId }
    }

    let receiptApplied = false
    const applyReceipt = (receipt: SendReceipt) => {
      if (!isCurrent()) return
      receiptApplied = true
      const stillViewing = isCurrentSession(bot, selection)
      adoptAcceptedSession(receipt.sessionId)
      const current = currentMessage()
      if (current?.delivery !== 'sent') {
        updateDelivery(receipt.noReply
          ? { delivery: 'no-reply', error: t(NO_REPLY_TEXT) }
          : { delivery: 'sent', error: undefined })
      }
      ensureAccountLive(message.accountId, 'online', { onlyFrom: ['offline', 'error'] })
      settleAccountBusy(message.accountId, botId)
      if ((receipt.noReply || receipt.refreshHistory) && bot.hermesFace && stillViewing) {
        const state = get()
        void state.refreshHermesChat(botId, !isBotForeground(state, botId), receipt.refreshHistory)
          .catch(() => undefined)
      }
    }

    // Session adoption moves the outbox entry and its settings together. The
    // currently open chat may have changed while this message was queued.
    const presetTarget = hermesModelTargetKey(message.accountId, bot.activeSessionId)
    const preferences = usePrefsStore.getState()
    const { pendingModel, dashboardModel, dashboardReasoningEffort } = pendingHermesTurnSettings(preferences, presetTarget)
    let accepted = false
    let deferredForGateway = false
    const hasPreset = Boolean(bot.hermesFace && (dashboardModel || dashboardReasoningEffort))
    const dashboardSteerOnBusy = !message.attachments?.length &&
      (hermesSend?.mergeMode === 'steer' || hasPreset && hermesSend?.mergeMode !== 'stop-and-send')
    const onAccepted = (acceptedSessionId?: string) => {
      if (!isCurrent()) return
      adoptAcceptedSession(acceptedSessionId)
      if (accepted) return
      accepted = true
      if (message.hermesRejectedSetting) updateDelivery({ hermesRejectedSetting: undefined })
      const acceptedTarget = acceptedSessionId ? hermesModelTargetKey(message.accountId, acceptedSessionId) : undefined
      const modelSessionId = bot.activeSessionId ?? hermesStatusSessionId(bot)
      if ((dashboardModel || dashboardReasoningEffort) && modelSessionId) {
        invalidateHermesSessionModel(message.accountId, modelSessionId)
      }
      for (const keyToClear of new Set([presetTarget, acceptedTarget])) {
        if (!keyToClear) continue
        if (dashboardModel && usePrefsStore.getState().pendingHermesModels[keyToClear] === pendingModel) {
          preferences.setPendingHermesModel(keyToClear)
        }
        if (dashboardReasoningEffort && usePrefsStore.getState().pendingHermesReasoning[keyToClear] === dashboardReasoningEffort) {
          preferences.setPendingHermesReasoning(keyToClear)
        }
      }
      const current = currentMessage()
      if (current?.delivery === 'sending') updateDelivery({ delivery: 'accepted', error: undefined })
      ensureAccountLive(message.accountId, 'online', { onlyFrom: ['offline', 'error'] })
      const acceptedHook = replayAcceptedHooks.get(messageId)
      if (acceptedHook) {
        replayAcceptedHooks.delete(messageId)
        acceptedHook()
      }
    }
    const clearRejectedModelOverride = (error: unknown) => {
      if (!(error instanceof AdapterError)) return
      if (error.code === 'model-config-rejected' && dashboardModel &&
          usePrefsStore.getState().pendingHermesModels[presetTarget] === pendingModel) {
        preferences.setPendingHermesModel(presetTarget)
      }
      if (error.code === 'reasoning-config-rejected' && dashboardReasoningEffort &&
          usePrefsStore.getState().pendingHermesReasoning[presetTarget] === dashboardReasoningEffort) {
        preferences.setPendingHermesReasoning(presetTarget)
      }
    }
    const applyError = (error: unknown, late = false) => {
      if (!isCurrent()) return
      // Clear explicitly rejected choices before migrating the remaining presets
      // to the stored session. Creation alone does not acknowledge the prompt.
      clearRejectedModelOverride(error)
      if (!accepted && bot.hermesFace && (!bot.activeSessionId || bot.activeSessionId.startsWith('draft_')) &&
          error instanceof AdapterError && error.sessionId && error.code !== 'submit-unconfirmed') {
        adoptAcceptedSession(error.sessionId)
      }
      const modelSessionId = bot.activeSessionId ?? hermesStatusSessionId(bot)
      if (!accepted && (dashboardModel || dashboardReasoningEffort) && modelSessionId) {
        // Configuration may have changed even when the prompt was not accepted.
        invalidateHermesSessionModel(message.accountId, modelSessionId)
      }
      if (error instanceof SendTimeoutError && isCurrentSession(bot, selection)) get().finishReply(botId)
      const current = currentMessage()
      if (!current) return
      // A definite rejection still requires a new selection or confirmation
      // when it arrives after the local timeout.
      if (!accepted && current.delivery !== 'sent' && error instanceof AdapterError) {
        const rejected = error.code === 'model-config-rejected' && dashboardModel ? 'model' :
          error.code === 'reasoning-config-rejected' && dashboardReasoningEffort ? 'reasoning' : undefined
        if (rejected) {
          updateDelivery({ delivery: 'failed', error: errorMessage(error), hermesRejectedSetting: rejected })
          return
        }
      }
      // A delta acknowledges the prompt, not the completion of this reply.
      if (error instanceof AdapterError && error.code === 'partial-reply') {
        updateDelivery({ delivery: 'no-reply', error: HERMES_PARTIAL_REPLY_TEXT,
          ...(error instanceof InterruptedHermesReply && bot.activeSessionId ? { hermesInterrupted: {
            sessionId: bot.activeSessionId, requestId: error.requestId, replyId: error.replyId
          } } : {}) })
        if (error instanceof InterruptedHermesReply && bot.activeSessionId) {
          // A deferred push can fail between typing=false and this rejection.
          if (!state.chatActionErrors[botId] && isCurrentSession(bot, selection) &&
              get().chatActionErrors[botId] === SYNC_FAILED_TEXT) setChatActionError(botId)
          recoverPartial(bot, selection, error.requestId)
        }
        return
      }
      if (error instanceof AdapterError && error.code === 'redirect-limit') {
        const keyForPacing = steerPacingKey(message.accountId, bot)
        const existing = rt.hermesSteerPacing.get(keyForPacing)
        if (existing && existing.inFlight === 0) rt.hermesSteerPacing.delete(keyForPacing)
        updateDelivery({
          delivery: 'no-reply',
          error: error.message && error.message !== HERMES_REDIRECT_LIMIT_TEXT ? localizeText(error.message) : HERMES_REDIRECT_LIMIT_TEXT
        })
        return
      }
      if (error instanceof AdapterError && (error.code === 'stream-overflow' || error.code === 'submit-unconfirmed')) {
        const unconfirmed = error.code === 'submit-unconfirmed'
        if (unconfirmed) {
          adoptAcceptedSession(error.sessionId)
          if (!accepted && (dashboardModel || dashboardReasoningEffort) && error.sessionId && error.sessionId !== modelSessionId) {
            invalidateHermesSessionModel(message.accountId, error.sessionId)
          }
        }
        updateDelivery({ delivery: 'no-reply', error: unconfirmed ? HERMES_SUBMIT_UNCONFIRMED_TEXT : HERMES_STREAM_OVERFLOW_TEXT,
          ...(unconfirmed && error.submissionId ? { hermesSubmissionId: error.submissionId } : {}) })
        if (isCurrentSession(bot, selection)) {
          void get().refreshHermesChat(botId, !isBotForeground(get(), botId), true).catch(() => undefined)
        }
        return
      }
      if (error instanceof SendTimeoutError) {
        updateDelivery({ delivery: 'no-reply', error: SEND_STILL_PENDING_TEXT })
        return
      }
      if (current.delivery === 'sent' && receiptApplied) return
      if (error instanceof AdapterError && error.code === 'no-reply') {
        updateDelivery(deliveryAfterError(accepted || current.delivery === 'sent', 'no-reply', error.message ? localizeText(error.message) : t(NO_REPLY_TEXT)))
      } else if (late && !accepted && current.delivery !== 'sent') {
        updateDelivery({ delivery: 'no-reply', error: SEND_TIMEOUT_TEXT })
      } else {
        updateDelivery(deliveryAfterError(accepted || current.delivery === 'sent', 'other', errorMessage(error)))
      }
    }

    const queuedAt = hermesQueuedAt.get(messageId)
    const localWaitMs = bot.platformId === 'hermes' && queuedAt !== undefined
      ? Math.max(0, Math.round(Date.now() - queuedAt))
      : undefined
    let timedOut = false
    try {
      // An earlier queued prompt may have consumed the replacement since the click.
      if (message.hermesRejectedSetting === 'model' && !dashboardModel ||
          message.hermesRejectedSetting === 'reasoning' && !dashboardReasoningEffort) {
        updateDelivery({ delivery: 'failed', error: message.hermesRejectedSetting === 'model'
          ? t('模型预设已失效，请重新选择模型或确认按当前设置重试')
          : t('思考深度预设已失效，请重新选择思考深度或确认按当前设置重试') })
        return
      }
      const receipt = await withTimeout(
        adapter.sendMessage({
          conversationId: botId,
          accountId: message.accountId,
          sessionId: dashboardSteerOnBusy || hasPreset ? bot.activeSessionId ?? hermesStatusSessionId(bot) : bot.activeSessionId,
          ...(dashboardSteerOnBusy ? { dashboardSteerOnBusy: true as const } : {}),
          ...(bot.hermesSessionKey ? { hermesSessionKey: bot.hermesSessionKey } : {}),
          ...(bot.platformId === 'hermes' ? { dashboardModel, dashboardReasoningEffort, ...(localWaitMs === undefined ? {} : { localWaitMs }) } : {}),
          text: outboundText,
          attachments: message.attachments,
          replyToId: message.replyToId,
          replyQuote: message.replyQuote,
          onAccepted
        }),
        SEND_HARD_TIMEOUT_MS,
        (late) => {
          try {
            if (late.ok) applyReceipt(late.value)
            else applyError(late.error, true)
          } finally {
            finish()
          }
        }
      )
      applyReceipt(receipt)
    } catch (error) {
      if (!accepted && hermesSend && bot.hermesFace && error instanceof AdapterError && error.code === 'session-busy') {
        if (error.sessionId) adoptAcceptedSession(error.sessionId)
        if (hermesStatusSessionId(bot)) {
          deferredForGateway = true
          return 'gateway-busy' as const
        }
      }
      timedOut = error instanceof SendTimeoutError
      applyError(error)
    } finally {
      if (deferredForGateway) attempts.finish(key, attempt)
      else if (!timedOut) finish()
    }
  }

  const { queueHermesSend, createHermesBurst } = createHermesSendScheduler({ set, get, rt, deliver })

  const sendUserMessage = (bot: Bot, text: string, attachments?: AttachmentMeta[], replay?: RewoundSend,
    combine = false, mode: HermesSendMode = 'steer') => {
    const botId = bot.id
    const state = get()
    const scope = composerScope(bot)
    const replyTarget = replay ? undefined : state.replyingTo[scope]
    const hermes = bot.platformId === 'hermes'
    const accountId = bot.activeAccountId
    const steerOnly = mode === 'steer-only'
    let busyMode: HermesBusySendMode = mode === 'steer-only' ? 'steer' : mode
    const approvalWait = hermes && bot.hermesFace && waitingForApproval(bot)
    const prioritizing = sendQueues.get(accountId)?.prioritizing
    if (approvalWait || prioritizing || mode === 'steer' && hasPendingHermesTurnSettings(usePrefsStore.getState(), bot)) busyMode = 'queue'
    const combineText = !steerOnly && !prioritizing && combine && hermes && !!bot.hermesFace && !replay && !replyTarget && !attachments?.length
    const appendCombinedText = (send: HermesSend) => {
      if (!combineText || !send.mergeText || send.mergeMode !== busyMode || !send.accountIsCurrent() ||
          !sameHermesTarget(bot, send.bot) || send.message.attachments?.length || send.message.replyToId || send.message.replyQuote) return false
      const combined = send.message.text + '\n\n' + text
      if (dashboardTextError({ text: combined })) return false
      send.message = { ...send.message, text: combined }
      updateMessage(botId, send.message.id, { text: combined })
      return true
    }
    const burst = hermesBursts.get(accountId)
    if (burst) {
      if (appendCombinedText(burst.send)) {
        burst.extend()
        return burst.done
      }
      burst.flush()
    }
    const active = activeHermesSends.get(bot.activeAccountId)
    const queued = sendQueues.get(accountId)?.entries.at(-1)
    if (queued?.message.delivery === 'queued' && appendCombinedText(queued)) return
    const gatewaySessionId = hermes && bot.hermesFace ? hermesStatusSessionId(bot) : undefined
    const gatewayTurn = gatewaySessionId
      ? useHermesSessionActivity.getState().gatewayTurns[hermesModelTargetKey(bot.activeAccountId, gatewaySessionId)] : undefined
    const sameRun = active && sameHermesTarget(bot, active.bot)
    const requestedSteer = steerOnly || busyMode === 'steer' && Boolean(sameRun || gatewayTurn)
    const stopBeforeSending = combine && !!bot.hermesFace && busyMode === 'stop-and-send' && (sameRun || Boolean(gatewayTurn))
    const stopRequestId = stopBeforeSending && sameRun
      ? hermesAdapter.activeRequestFor(accountId, botId, bot.activeSessionId) ??
        (!bot.activeSessionId && hermesStatusSessionId(bot)
          ? hermesAdapter.activeRequestFor(accountId, botId, hermesStatusSessionId(bot))
          : undefined)
      : undefined
    const externalStopTarget = stopBeforeSending && !sameRun && gatewaySessionId
      ? useHermesSessionActivity.getState().gatewayStopTargets[hermesModelTargetKey(accountId, gatewaySessionId)] : undefined
    const steer = !combineText && busyMode === 'steer' && hermes && bot.hermesFace && !attachments?.length && state.typing[botId] &&
      active?.message.delivery === 'accepted' && sameRun
    const message: ChatMessage = {
      id: replay?.id ?? createId('msg'),
      botId,
      accountId: bot.activeAccountId,
      role: 'user',
      text,
      createdAt: Date.now(),
      delivery: stopBeforeSending || hermes && !steer && !requestedSteer &&
        (approvalWait || sendQueues.has(bot.activeAccountId) || gatewayTurn) ? 'queued' : 'sending',
      ...(steer ? { hermesSteer: true } : gatewayTurn ? { error: hermesQueueReason(gatewayTurn) } : {}),
      ...(replyTarget ? { replyToId: replyTarget.entryId, replyQuote: replyTarget.quote } : {}),
      attachments: attachments?.length ? attachments : undefined
    }
    if (hermes && !steer) hermesQueuedAt.set(message.id, Date.now())
    set((state) => {
      const list = appendTurnMessage(state.messages[botId] ?? [], message)
      const promptIndex = steer && active ? list.findIndex(entry => entry.id === active.message.id) : -1
      const replyIndex = promptIndex < 0 ? -1 : list.findLastIndex((entry, index) =>
        index > promptIndex && entry.role === 'bot' && entry.accountId === message.accountId && !finalizedReplies.has(entry))
      const reordered = replyIndex < 0 ? undefined : replyAfterSteers(list, replyIndex, list[replyIndex]!)
      return {
        replyingTo: replay ? state.replyingTo : omitKey(state.replyingTo, scope),
        messages: { ...state.messages, [botId]: reordered ?? list },
        ...omitAroundAndDescendant(state, [botId])
      }
    })
    // Immediate steers also need an outbox owner when their conversation is hidden.
    if (combineText || stopBeforeSending || steerOnly || steer) {
      const provisional: HermesSend = {
        bot,
        message,
        accountIsCurrent: watchAccount(accountId),
        mergeMode: combineText ? busyMode : undefined,
        mergeText: combineText,
        finish: () => finalizeOutboxSend(provisional)
      }
      const dispatch = async () => {
        if (provisional.cancelled) {
          hermesQueuedAt.delete(message.id)
          provisional.finish()
          return
        }
        if (profileIsMissing(botId)) throw new Error(t(MISSING_PROFILE_SEND_ERROR))
        if (isHermesAuthExpired(accountId)) throw new Error(t(EXPIRED_SEND_ERROR))
        if (!provisional.accountIsCurrent() || !get().bots.some(entry =>
            entry.id === botId && entry.activeAccountId === accountId && entry.accountIds.includes(accountId))) {
          hermesQueuedAt.delete(message.id)
          provisional.message = { ...provisional.message, delivery: 'failed', error: t('网关连接已变更，消息未发送') }
          updateMessage(botId, message.id, provisional.message)
          provisional.finish()
          return
        }
        const running = activeHermesSends.get(accountId)
        const matchesRunning = running && sameHermesTarget(provisional.bot, running.bot)
        const sessionTarget = hermesModelTargetKey(accountId, hermesStatusSessionId(provisional.bot))
        const activity = useHermesSessionActivity.getState()
        const waiting = waitingForApproval(provisional.bot)
        if (waiting) provisional.mergeMode = 'queue'
        if (stopBeforeSending && !waiting) {
          const bridge = electronBridge()?.hermes
          if (!bridge) throw new Error(t('Hermes connection unavailable'))
          if (!stopRequestId && !externalStopTarget) throw new Error(t('无法确认点击时的轮次，消息未发送'))
          const response = await bridge.rpc({ accountId, op: 'interruptSession', botId,
            sessionId: bot.activeSessionId ?? gatewaySessionId, sessionKey: bot.hermesSessionKey,
            ...(stopRequestId ? { requestId: stopRequestId } : { externalTurn: true as const, stopTarget: externalStopTarget }) })
          if (!response.ok) throw new Error(response.message)
          if (asObj(response.data)?.stopped !== true) throw new Error(t('网关未确认停止，消息未发送'))
          rt.hermesSteerPacing.delete(steerPacingKey(accountId, running && matchesRunning ? running.bot : provisional.bot))
        }
        if (provisional.cancelled) return
        const canSteer = matchesRunning && get().typing[botId] &&
          (running.message.delivery === 'sending' || running.message.delivery === 'accepted')
        if (steerOnly || requestedSteer && canSteer && !waiting &&
            !hasPendingHermesTurnSettings(usePrefsStore.getState(), provisional.bot)) {
          if (steerOnly && sendQueues.get(accountId)?.prioritizing) throw new Error(t('正在停止本轮，追加尚未发送'))
          if (waiting) throw new Error(t('正在等待审批，追加尚未发送'))
          if (!canSteer) {
            if (!hermesStatusSessionId(provisional.bot)) throw new Error(t('本轮已结束，追加尚未发送'))
            provisional.externalSteer = true
          }
          if (isHermesSessionCompressing(activity, sessionTarget) || get().activity[accountId]?.code === 'compacting') {
            throw new Error(t('当前会话正在压缩上下文，追加尚未发送'))
          }
          provisional.message = { ...provisional.message, delivery: 'sending', hermesSteer: true, error: undefined }
          set(current => {
            const visible = current.messages[botId]
            if (!visible?.some(entry => entry.id === message.id)) return current
            const list = appendTurnMessage(visible.filter(entry => entry.id !== message.id), provisional.message)
            const prompt = running ? list.findIndex(entry => entry.id === running.message.id) : -1
            const reply = prompt < 0 ? -1 : list.findLastIndex((entry, index) =>
              index > prompt && entry.role === 'bot' && !finalizedReplies.has(entry))
            return { messages: { ...current.messages, [botId]: reply < 0 ? list : replyAfterSteers(list, reply, list[reply]!) ?? list } }
          })
          const result = await deliver(botId, message.id, false, provisional, !steerOnly)
          if (result !== 'approval-wait' && result !== 'turn-idle' && result !== 'steer-wait' && result !== 'steer-fallback-queue') return
          if (steerOnly) {
            throw new Error(result === 'steer-wait' ? t('上一轮尚未准备好接收追加，请稍后再试') : t('正在等待审批，追加尚未发送'))
          }
          // The gateway confirmed the old turn never received this message.
          // Keep the same bubble and wait in the normal queue for a new turn.
          provisional.mergeMode = result === 'steer-wait' ? 'steer' : 'queue'
        }
        if (provisional.cancelled) return
        if (!provisional.accountIsCurrent() || !get().bots.some(entry =>
            entry.id === botId && entry.activeAccountId === accountId && entry.accountIds.includes(accountId))) {
          provisional.finish()
          return
        }
        // Persist the new status while the provisional send is still in the outbox.
        // Joining an occupied queue can wait without another store update.
        provisional.message = { ...provisional.message, delivery: 'queued', hermesSteer: undefined, error: undefined }
        updateMessage(botId, message.id, provisional.message)
        if (hermesOutbox.get(message.id) === provisional) hermesOutbox.delete(message.id)
        await queueHermesSend(provisional.bot, provisional.message, provisional.mergeMode, provisional.mergeText)
      }
      const pacing = rt.hermesSteerPacing.get(steerPacingKey(accountId, sameRun ? active.bot : bot))
      const inSteerWindow = Boolean(
        requestedSteer && !steerOnly && !stopBeforeSending &&
        pacing && (pacing.inFlight > 0 || Date.now() - pacing.lastDispatchedAt < HERMES_STEER_COALESCE_WINDOW_MS)
      )
      return createHermesBurst({
        botId,
        accountId,
        messageId: message.id,
        provisional,
        dispatch,
        immediate: Boolean(steer || steerOnly || stopBeforeSending || ((sameRun || gatewayTurn) && !inSteerWindow))
      })
    }
    if (hermes) return queueHermesSend(bot, message, undefined, false, replay)
    return deliver(botId, message.id)
  }

  const editableQueuedMessage = (botId: string, messageId: string) => {
    const state = get()
    const bot = state.bots.find(entry => entry.id === botId)
    const row = state.messages[botId]?.find(entry => entry.id === messageId)
    if (!bot || bot.hermesProfileMissing || !isBotForeground(state, botId) || !row || row.role !== 'user' || row.botAuthor ||
        row.accountId !== bot.activeAccountId || row.delivery !== 'queued') return
    const send = hermesOutbox.get(messageId)
    if (!send || send.cancelled || !send.accountIsCurrent() ||
        !sameHermesTarget(bot, send.bot) || send.message.delivery !== 'queued') return
    return send
  }

  // Keep the pause on the outbox entries. hermesQueueHeld only projects the
  // visible conversation for the composer, which is reset on session changes.
  const setQueueHeld = (bot: Bot, held: boolean) => {
    const queue = sendQueues.get(bot.activeAccountId)
    let changed = false
    for (const entry of queue?.entries ?? []) {
      if (entry.cancelled || !sameHermesTarget(bot, entry.bot) || !entry.accountIsCurrent()) continue
      if (held && entry.message.delivery !== 'queued') continue
      if (Boolean(entry.held) === held) continue
      entry.held = held
      changed = true
    }
    if (held && !changed) return
    if (Boolean(get().hermesQueueHeld[bot.id]) !== held) {
      set(state => ({ hermesQueueHeld: held
        ? { ...state.hermesQueueHeld, [bot.id]: true }
        : omitKey(state.hermesQueueHeld, bot.id) }))
      changed = true
    }
    if (changed && queue) wakeQueue(queue)
  }

  const prepareSend = (bot: Bot) => {
    const botId = bot.id
    if (get().chatActionErrors[botId] === DASHBOARD_TEXT_TOO_LONG) setChatActionError(botId)
    setQueueHeld(bot, false)
    if (bot.platformId === 'hermes') {
      const storedSessionId = hermesStatusSessionId(bot) ?? bot.activeSessionId
      if (storedSessionId && !storedSessionId.startsWith('draft_')) {
        const targetKey = hermesModelTargetKey(bot.activeAccountId, storedSessionId)
        if (useHermesSessionDetails.getState().sessions[targetKey]?.queueHeld) {
          useHermesSessionDetails.getState().observe(bot.activeAccountId, storedSessionId, { queueHeld: false })
        }
      }
      notifyHermesSessionMutated(bot.activeAccountId, bot.activeSessionId)
    }
  }

  return {
    forceStopOffers: {},
    forceStopPending: {},
    hermesQueueHeld: {},
    chatActionNotices: {},

    sendMessage: async (botId, text, attachments, combine, busyMode) => {
      if (get().pendingSessionNavigation(botId)) return
      const bot = get().bots.find((b) => b.id === botId)
      const hasText = Boolean(text.trim())
      if (!bot || bot.hermesProfileMissing || (!hasText && !attachments?.length) ||
          (bot.platformId === 'hermes' && !canSendFromAccount(get().accounts[bot.activeAccountId]))) return
      const body = hasText ? text : ''
      if (bot.hermesFace) {
        const reason = dashboardTextError({ text: body, replyQuote: get().replyingTo[composerScope(bot)]?.quote })
        if (reason) return setChatActionError(botId, reason)
      }
      prepareSend(bot)
      await sendUserMessage(bot, body, attachments, undefined, combine,
        busyMode ?? (combine ? usePrefsStore.getState().hermesBusySendMode : 'steer'))
    },

    sendRewoundHermesMessage: async (bot, text, onAccepted) => {
      const { id: botId, activeAccountId: accountId, activeSessionId: sessionId } = bot
      if (!bot.hermesFace || !sessionId || !text.trim()) return 'stale'
      const selection = sessionSelections.get(botId)
      const accountIsCurrent = watchAccount(accountId)
      const loginVersion = hermesLoginVersion(accountId)
      const ownsTarget = () => accountIsCurrent() && hermesLoginVersion(accountId) === loginVersion &&
        !!get().accounts[accountId] && !get().deletedHermesSessions.get(accountId)?.has(sessionId)
      const current = () => ownsTarget() && isCurrentSession(bot, selection) && !profileIsMissing(botId)
      if (!current()) return 'stale'

      const id = createId('msg')
      const reason = dashboardTextError({ text })
      if (reason || !canSendFromAccount(get().accounts[accountId])) {
        // Rewind already removed the original. Keep exactly one local retry target, never
        // overwrite the composer or enqueue it for automatic delivery on reconnect.
        const failed: ChatMessage = {
          id, accountId, botId, role: 'user', text, createdAt: Date.now(),
          delivery: 'failed', error: reason ? t('已回退，消息未发出。{reason}', { reason: localizeText(reason) }) : t('已回退，消息未发出。恢复连接后可重试')
        }
        set(state => ({
          messages: { ...state.messages, [botId]: appendTurnMessage(state.messages[botId] ?? [], failed) },
          ...omitAroundAndDescendant(state, [botId])
        }))
        return 'failed'
      }

      prepareSend(bot)
      // The scheduler still owns the send after queuing. Release the command now, but
      // never infer successful delivery from a resolved promise or a different row.
      let onQueued!: () => void
      const queued = new Promise<void>(resolve => { onQueued = resolve })
      const replay = { id, onQueued, accountIsCurrent: ownsTarget }
      try {
        if (onAccepted) {
          replayAcceptedHooks.set(id, () => {
            if (current()) onAccepted()
          })
        }
        const sending = sendUserMessage(bot, text, undefined, replay, false, 'queue')?.catch(error => {
          // Adapter errors are handled by deliver. A scheduler error can outlive the
          // caller after queuing, so also release its slot and keep the original row.
          const pending = hermesOutbox.get(id)
          if (!pending) return
          if (pending.accountIsCurrent() && !pending.cancelled && pending.message.delivery === 'queued') {
            pending.message = { ...pending.message, delivery: 'failed', error: errorMessage(error) }
            updateMessage(botId, id, pending.message)
          }
          pending.finish()
        })
        await Promise.race([sending, queued])
      } finally {
        replayAcceptedHooks.delete(id)
      }
      if (!current()) return 'stale'
      const delivery = get().messages[botId]?.find(row => row.id === id && row.accountId === accountId)?.delivery
      if (delivery === 'sent' || delivery === 'queued' || delivery === 'failed') return delivery
      return 'unconfirmed'
    },

    restoreUnassignedDraft: (botId, scope, source) => {
      const state = get()
      const bot = state.bots.find(row => row.id === botId)
      if (!bot?.activeSessionId || !isBotForeground(state, botId) ||
          composerScope(bot) !== scope || hasComposerDraft(scope)) return false
      const candidates = temporaryDraftScopes(bot)
      const from = source ?? candidates[0]
      return !!from && candidates.includes(from) && rt.moveDraft(from, scope)
    },

    dismissUnassignedFailure: (botId, accountId, messageId, key = unassignedFailureScope(botId, accountId)) => {
      set(state => {
        const bot = state.bots.find(row => row.id === botId)
        if (!bot || !isBotForeground(state, botId) || bot.activeAccountId !== accountId) return state
        const rows = state.inactiveFailedMessages[key]
        if (!rows || !recoverableLocalMessages({ [key]: rows }, bot).some(({ row }) => row.id === messageId)) return state
        const remaining = rows.filter(row => row.id !== messageId)
        return { inactiveFailedMessages: remaining.length
          ? { ...state.inactiveFailedMessages, [key]: remaining }
          : omitKey(state.inactiveFailedMessages, key) }
      })
    },

    cancelQueuedMessage: (botId, messageId) => {
      const bot = get().bots.find(entry => entry.id === botId)
      const row = get().messages[botId]?.find(entry => entry.id === messageId)
      if (!bot || !isBotForeground(get(), botId) || !row || row.role !== 'user' || row.accountId !== bot.activeAccountId) return
      const send = hermesOutbox.get(messageId)
      if (send) {
        const burst = hermesBursts.get(row.accountId)
        if (!send.accountIsCurrent() || !sameHermesTarget(bot, send.bot) ||
            send.message.delivery !== 'queued' && burst?.send !== send) return
        send.cancelled = true
        send.cancelWait?.()
        send.cancelWait = undefined
        if (burst?.send === send) burst.cancel(true)
        else send.finish()
        hermesQueuedAt.delete(messageId)
      } else {
        // A discovery transition can still show a row owned by the preceding transcript.
        if (row.delivery !== 'failed' || row.error !== INTERRUPTED_QUEUE_TEXT ||
            transcriptTransitions.get(botId)?.previous.some(entry => entry.id === messageId)) return
      }
      const withoutRow = (rows: ChatMessage[]) => rows.filter(entry => entry.id !== messageId)
      const key = hermesCacheKey(botId, row.accountId, bot.activeSessionId)
      const cached = key && hermesSessionCache.get(key)
      if (key && cached) hermesSessionCache.set(key, withoutRow(cached))
      const scope = hermesConversationScope(bot)
      set(state => {
        const saved = state.inactiveFailedMessages[scope]
        const remaining = saved && withoutRow(saved)
        const nextMessages = withoutRow(state.messages[botId] ?? [])
        const hasRemainingQueued =
          nextMessages.some(entry => entry.delivery === 'queued') ||
          Boolean(sendQueues.get(row.accountId)?.entries.some(
            entry => !entry.cancelled && sameHermesTarget(bot, entry.bot) && entry.message.delivery === 'queued'
          ))
        return {
          messages: { ...state.messages, [botId]: nextMessages },
          ...rt.reconcileDraftQuote(state, bot, id => id === messageId),
          ...(!hasRemainingQueued && botId in state.hermesQueueHeld
            ? { hermesQueueHeld: omitKey(state.hermesQueueHeld, botId) }
            : {}),
          ...(remaining && remaining.length !== saved?.length && { inactiveFailedMessages: remaining.length
            ? { ...state.inactiveFailedMessages, [scope]: remaining } : omitKey(state.inactiveFailedMessages, scope) })
        }
      })
      flushWorkspacePersistence()
    },

    beginQueuedMessageEdit: (botId, messageId) => {
      const send = editableQueuedMessage(botId, messageId)
      if (!send) return
      // Snapshot the latest text and close this merge target in the same turn.
      // A later composer send must survive both saving and cancelling the edit.
      send.mergeText = false
      return send.message.text
    },

    editQueuedMessage: async (botId, messageId, newText) => {
      if (!newText.trim()) return false
      const send = editableQueuedMessage(botId, messageId)
      if (!send) return false
      if (send.bot.hermesFace && dashboardTextError({ text: newText, replyQuote: send.message.replyQuote })) return false
      send.message = { ...send.message, text: newText }
      send.mergeText = false
      updateMessage(botId, messageId, { text: newText })
      flushWorkspacePersistence()
      return true
    },

    resumeHermesQueue: async (botId) => {
      const bot = get().bots.find(entry => entry.id === botId)
      if (!bot) return false
      const accountId = bot.activeAccountId
      const loginVersion = hermesLoginVersion(accountId)
      const sessionId = hermesStatusSessionId(bot) ?? bot.activeSessionId
      const hasStoredSession = Boolean(bot.hermesFace && sessionId && !sessionId.startsWith('draft_'))
      const bridge = electronBridge()?.hermes
      const detailsKey = hasStoredSession ? hermesModelTargetKey(accountId, sessionId) : undefined
      const gatewayHeld = Boolean(detailsKey && useHermesSessionDetails.getState().sessions[detailsKey]?.queueHeld)
      const isSameSession = () => {
        if (hermesLoginVersion(accountId) !== loginVersion) return false
        const currentBot = get().bots.find(entry => entry.id === botId)
        if (!currentBot || currentBot.activeAccountId !== accountId) return false
        const currentSession = hermesStatusSessionId(currentBot) ?? currentBot.activeSessionId
        return !hasStoredSession || currentSession === sessionId
      }
      setChatActionError(botId)

      if (bridge?.rpc && hasStoredSession && sessionId) {
        try {
          const response = await bridge.rpc({ accountId, op: 'resumeSessionQueue', sessionId })
          if (hermesLoginVersion(accountId) !== loginVersion) return false
          const data = response?.ok ? asObj(response.data) : undefined
          const unsupported = Boolean(response?.ok && data?.supported === false)
          const ok = Boolean(response?.ok && (unsupported || data?.resumed !== false))
          if (!ok) {
            if (isSameSession()) {
              setChatActionError(botId, (response && !response.ok && response.message ? localizeText(response.message) : '') || t('恢复队列失败，请重试'))
            }
            return false
          }
          useHermesSessionDetails.getState().observe(accountId, sessionId, { queueHeld: false })
        } catch (error) {
          if (isSameSession()) {
            setChatActionError(botId, errorMessage(error) || t('恢复队列失败，请重试'))
          }
          return false
        }
      } else if (hasStoredSession && sessionId && gatewayHeld) {
        setChatActionError(botId, t('Hermes connection unavailable'))
        return false
      }

      if (!isSameSession()) return false
      setQueueHeld(bot, false)
      return true
    },

    moveQueuedMessageNext: (botId, messageId) => {
      const target = queuedSelection(botId, messageId)
      if (!target) return
      moveNext(target.queue, target.selected)
      wakeQueue(target.queue)
    },

    prioritizeQueuedMessage: async (botId, messageId) => {
      const target = queuedSelection(botId, messageId)
      if (!target || get().stopping[botId]) return
      const { bot, selected, queue } = target
      const accountId = bot.activeAccountId
      const active = activeHermesSends.get(accountId)
      if (active && !sameHermesTarget(bot, active.bot)) {
        setChatActionError(botId, t('同一网关的其他会话正在运行，消息保留在原队列'))
        return
      }
      if (waitingForApproval(bot)) {
        setChatActionError(botId, t('当前会话正在等待审批，消息保留在原队列'))
        return
      }
      const selection = sessionSelections.get(botId)
      const viewCurrent = watchSelectedBot(botId)
      // Reserve dispatch while the pinned stop is in flight, even if the running send finishes first.
      queue.prioritizing = selected
      try {
        if (!await get().cancelGeneration(botId, { holdQueue: false })) {
          // 「停止当前回复并优先发送」本身就是一次明确的停止确认：普通停止定位不到本轮时直接升级为
          // 强制停止，不要把用户留在一条无法完成的错误上，也不要让消息卡在队列里。
          if (!get().forceStopOffers[botId] || !await get().forceInterruptGeneration(botId, { holdQueue: false })) return
        }
        const current = get().bots.find(entry => entry.id === botId)
        if (!current || current.hermesProfileMissing || !viewCurrent() || sessionSelections.get(botId) !== selection ||
            !sameHermesTarget(current, selected.bot) || !selected.accountIsCurrent() || selected.message.delivery !== 'queued' || !queue.entries.includes(selected)) return
        moveNext(queue, selected)
      } finally {
        queue.prioritizing = undefined
        if (!queue.entries.length && sendQueues.get(accountId) === queue) sendQueues.delete(accountId)
        wakeQueue(queue)
      }
    },

    guideQueuedMessage: botId => {
      if (get().pendingSessionNavigation(botId) || get().pendingSessionRewind(botId)) return
      const bot = get().bots.find(entry => entry.id === botId)
      if (!bot || bot.hermesProfileMissing || sendQueues.get(bot.activeAccountId)?.prioritizing) return
      const entries = sendQueues.get(bot.activeAccountId)?.entries ?? []
      const burst = hermesBursts.get(bot.activeAccountId)
      const head = (burst ? [...entries, burst.send] : entries).find(send =>
        !send.held && send.bot.activeAccountId === bot.activeAccountId && send.accountIsCurrent() &&
        (send.message.delivery === 'queued' || send.message.delivery === 'sending' && send.message.hermesSteer))
      if (!head || head.message.delivery !== 'queued' || !sameHermesTarget(head.bot, bot)) return
      if (head.checkNow) head.checkNow()
      else if (hermesBursts.get(bot.activeAccountId)?.send === head) hermesBursts.get(bot.activeAccountId)?.flush()
    },

    keepHermesSendWindow: botId => {
      const bot = get().bots.find(entry => entry.id === botId)
      if (!bot) return
      const batch = hermesBursts.get(bot.activeAccountId)
      if (batch && sameHermesTarget(bot, batch.send.bot)) batch.extend()
    },

    retryMessage: async (botId, messageId, fallback) => {
      if (get().pendingSessionRewind(botId)) return
      const message = get().messages[botId]?.find((m) => m.id === messageId)
      if (!message || message.role !== 'user' || isNonRetryableHermesNotice(message.error) ||
          (message.delivery !== 'failed' && message.delivery !== 'no-reply') ||
          transcriptTransitions.get(botId)?.previous.some(entry => entry.id === messageId)) return
      const bot = get().bots.find(entry => entry.id === botId)
      const unconfirmedSteer = message.error === HERMES_STEER_UNCONFIRMED_TEXT
      if (unconfirmedSteer && (bot?.platformId !== 'hermes' || bot.activeAccountId !== message.accountId)) return
      if (bot?.platformId === 'hermes' && (bot.hermesProfileMissing || !canSendFromAccount(get().accounts[message.accountId]))) return
      // Retrying would silently drop the files (or send an empty message).
      if (hasLostAttachments(message)) {
        // A failed bubble already shows attachment guidance alongside its original error.
        if (message.delivery === 'no-reply') updateMessage(botId, messageId, { error: ATTACHMENTS_LOST_TEXT })
        return
      }
      if (bot?.platformId === 'hermes' && bot.activeAccountId === message.accountId) {
        const reason = bot.hermesFace && dashboardTextError(message)
        if (reason) return setChatActionError(botId, reason)
        prepareSend(bot)
        if (message.hermesSteer || unconfirmedSteer) {
          const retryState = { hermesSteer: undefined, delivery: 'queued' as const, error: undefined, createdAt: Date.now() }
          updateMessage(botId, messageId, retryState)
          await queueHermesSend(bot, { ...message, ...retryState }, 'queue')
        } else {
          const confirmed = fallback === 'current-settings' && message.hermesRejectedSetting
          await queueHermesSend(bot, confirmed ? { ...message, hermesRejectedSetting: undefined } : message)
        }
      } else {
        await deliver(botId, messageId, true)
      }
    },

    receiveMessage: (incoming) =>
      set((state) => {
        if (incoming.sessionId && state.deletedHermesSessions.get(incoming.accountId)?.has(incoming.sessionId)) return state
        const targetBot = getEventBot(state.bots, incoming.accountId, incoming.conversationId, incoming.sessionId, incoming.requestSessionKey)
        if (!targetBot) return state
        const effectiveSessionId = incoming.sessionId ?? targetBot.activeSessionId
        if (effectiveSessionId && state.deletedHermesSessions.get(incoming.accountId)?.has(effectiveSessionId)) return state
        if (targetBot.platformId === 'hermes') notifyHermesSessionMutated(incoming.accountId, effectiveSessionId)
        const botId = targetBot.id
        const previousList = state.messages[botId] ?? []
        const interrupted = incoming.completedRequestId && incoming.sessionId ? previousList.find(m =>
          m.hermesInterrupted && m.hermesInterrupted.requestId === incoming.completedRequestId &&
          m.hermesInterrupted.sessionId === incoming.sessionId && m.accountId === incoming.accountId) : undefined
        const streamId = interrupted?.hermesInterrupted?.replyId
        const stored = streamId && previousList.find(m => m.role === 'bot' && m.accountId === incoming.accountId &&
          m.renderKey === streamId)
        // A delayed terminal event can identify the original stream in
        // either field after a history refresh adopted the stored ID.
        if (stored && incoming.id === streamId) incoming = { ...incoming, id: stored.id }
        const replaces = stored && incoming.replacesMessageId === streamId ? stored.id : incoming.replacesMessageId
        const replyId = stored ? stored.id : streamId
        const done = replyId && (incoming.id === replyId || replaces === replyId) ? interrupted : undefined
        const provisional = replaces && replaces !== incoming.id && previousList.find(m => m.id === replaces &&
          m.role === 'bot' && m.accountId === incoming.accountId && !finalizedReplies.has(m))
        const alreadyHydrated = provisional && previousList.some(m => m.id === incoming.id && m.accountId === incoming.accountId)
        const provisionalRenderKey = provisional ? (provisional.renderKey ?? provisional.id) : undefined
        const adoptedList = provisional
          ? (alreadyHydrated
              ? previousList
                  .filter(m => m !== provisional)
                  .map(m =>
                    m.id === incoming.id && m.accountId === incoming.accountId && !m.renderKey && provisionalRenderKey && provisionalRenderKey !== incoming.id
                      ? { ...m, renderKey: provisionalRenderKey }
                      : m
                  )
              : previousList.map(m =>
                  m === provisional
                    ? { ...m, id: incoming.id, ...(provisionalRenderKey && provisionalRenderKey !== incoming.id ? { renderKey: provisionalRenderKey } : {}) }
                    : m
                ))
          : previousList
        const list = done ? adoptedList.map(m => m === done
          ? {
            ...m,
            delivery: 'sent' as const,
            error: undefined,
            hermesInterrupted: undefined,
            ...(m.hermesInterrupted
              ? { hermesSettledPartial: { sessionId: m.hermesInterrupted.sessionId, replyId: m.hermesInterrupted.replyId } }
              : {})
          }
          : m) : adoptedList
        const existingIdx = list.findLastIndex((m) => m.id === incoming.id && m.accountId === incoming.accountId)
        const prev = list[existingIdx]
        const authoritative = Boolean((incoming as { authoritative?: boolean }).authoritative)
        const payload = done && prev ? interruptedFinalPayload(incoming, adoptedList, done, existingIdx) : incoming
        const message = mergeIncomingReply(prev, payload, targetBot, authoritative)
        if (done && prev && streamId) {
          // History may have already advanced past this terminal snapshot.
          // Accept its metadata and corrections, but don't truncate a prefix.
          if (prev.text.startsWith(message.text)) message.text = prev.text
          if (message.id !== streamId) message.renderKey = streamId
        }
        const liveAccounts = applyAccountLive(state.accounts, incoming.accountId, 'online', ['offline', 'error'])
        const accounts = applySettleAccountBusy(liveAccounts, state.activity, state.typing, state.bots, incoming.accountId, botId)
        const replyScope = hermesConversationScope({ ...targetBot, activeSessionId: incoming.sessionId ?? targetBot.activeSessionId })
        const previousReply = state.hermesReplies[replyScope]
        const hermesReplies = targetBot.platformId === 'hermes' && previousReply?.id !== message.id &&
          (!prev || !finalizedReplies.has(prev)) && (message.text.trim() || message.media?.length || message.attachments?.length)
          ? { ...state.hermesReplies, [replyScope]: { ...previousReply, id: message.id, unread: true, pendingRead: false } }
          : state.hermesReplies
        const shouldPromote = targetBot.platformId === 'hermes'
          ? hermesReplies !== state.hermesReplies
          : existingIdx < 0
        const reordered = targetBot.platformId === 'hermes' && prev && !finalizedReplies.has(prev)
          ? replyAfterSteers(list, existingIdx, message) : undefined
        if (prev && sameChatMessage(prev, message) && !reordered) {
          finalizedReplies.add(prev)
          const bots = shouldPromote ? promoteBotInGroup(state.bots, botId, accounts) : state.bots
          if (list !== previousList) {
            rt.cacheHermesTranscript(targetBot, list)
            return { accounts, bots, hermesReplies, messages: { ...state.messages, [botId]: list } }
          }
          return accounts === state.accounts && hermesReplies === state.hermesReplies && bots === state.bots
            ? state
            : { accounts, bots, hermesReplies }
        }
        finalizedReplies.add(reordered?.find(entry => entry.id === message.id) ?? message)
        const nextList = reordered ?? (existingIdx >= 0
          ? list.map((m, i) => (i === existingIdx ? message : m))
          : clearNoReplyFlag(appendTurnMessage(list, message), incoming.accountId))
        rt.cacheHermesTranscript(targetBot, nextList)
        const replyState = withIncomingReply(state, targetBot, nextList, existingIdx < 0, accounts)
        const bots = shouldPromote ? promoteBotInGroup(replyState.bots, botId, accounts) : replyState.bots
        return { ...replyState, bots, hermesReplies }
      }),

    applyMessageDelta: (messageId, conversationId, accountId, text, tools, media, sessionId, requestSessionKey) =>
      runStreamingDelta(() => set((state) => {
        if (sessionId && state.deletedHermesSessions.get(accountId)?.has(sessionId)) return state
        const targetBot = getEventBot(state.bots, accountId, conversationId, sessionId, requestSessionKey)
        if (!targetBot) return state
        const effectiveSessionId = sessionId ?? targetBot.activeSessionId
        if (effectiveSessionId && state.deletedHermesSessions.get(accountId)?.has(effectiveSessionId)) return state
        if (targetBot.platformId === 'hermes') notifyHermesSessionMutated(accountId, effectiveSessionId)
        const botId = targetBot.id
        const list = state.messages[botId] ?? []
        const existingIdx = list.findLastIndex((m) => m.id === messageId && m.accountId === accountId)
        const liveAccounts = applyAccountLive(state.accounts, accountId, 'busy', ['offline', 'error'])
        if (existingIdx >= 0) {
          const prevMsg = list[existingIdx]!
          const finalized = finalizedReplies.has(prevMsg)
          const message = mergeReplyDelta(prevMsg, { text, tools, media }, finalized)
          const reordered = targetBot.platformId === 'hermes' && !finalized ? replyAfterSteers(list, existingIdx, message) : undefined
          if (reordered) return { accounts: liveAccounts, messages: { ...state.messages, [botId]: reordered } }
          if (message === prevMsg) {
            return liveAccounts === state.accounts ? state : { accounts: liveAccounts }
          }
          if (finalized) finalizedReplies.add(message)
          const updated = list.slice()
          updated[existingIdx] = message
          rt.cacheHermesTranscript(targetBot, updated)
          return { accounts: liveAccounts, messages: { ...state.messages, [botId]: updated } }
        }
        const message: ChatMessage = {
          id: messageId,
          botId,
          accountId,
          role: 'bot',
          text,
          createdAt: Date.now(),
          tools: tools?.length ? tools : undefined,
          media: media?.length ? media : undefined
        }
        const hasVisibleDelta = Boolean(text.trim() || media?.length)
        const appended = appendTurnMessage(list, message)
        const nextList = hasVisibleDelta ? clearNoReplyFlag(appended, accountId) : appended
        rt.cacheHermesTranscript(targetBot, nextList)
        return withIncomingReply(state, targetBot, nextList, true, liveAccounts)
      })),

    setTyping: (botIdOrAccountId, isTyping) => {
      let startedTypingBotId: string | undefined
      let stoppedTypingBotId: string | undefined
      let forgetBotId: string | undefined
      set((state) => {
        const matchedBot = state.bots.find((b) => b.id === botIdOrAccountId) ??
          getEventBot(state.bots, botIdOrAccountId)
        if (!matchedBot) return state
        const { id: botId, activeAccountId: accId } = matchedBot
        const typingUnchanged = (state.typing[botId] === true) === isTyping
        const typing = typingUnchanged ? state.typing : { ...state.typing }
        if (!isTyping) forgetBotId = botId
        if (!typingUnchanged) {
          if (isTyping) {
            typing[botId] = true
            startedTypingBotId = botId
          } else {
            delete typing[botId]
            stoppedTypingBotId = botId
          }
        }
        const accounts = isTyping
          ? applyAccountLive(state.accounts, accId, 'busy', ['offline', 'error'])
          : applySettleAccountBusy(state.accounts, state.activity, typing, state.bots, accId, botId)
        if (typingUnchanged && accounts === state.accounts) return state
        return {
          ...(typingUnchanged ? {} : { typing }),
          ...(accounts === state.accounts ? {} : { accounts })
        }
      })
      if (startedTypingBotId) replyWatchdog.touch(startedTypingBotId)
      if (forgetBotId) replyWatchdog.forget(forgetBotId)
      else if (!isTyping) replyWatchdog.forget(botIdOrAccountId)
      if (stoppedTypingBotId) {
        const state = get()
        const bot = state.bots.find((b) => b.id === stoppedTypingBotId)
        if (
          bot?.platformId === 'hermes' &&
          !bot.hermesProfileMissing &&
          !state.typing[bot.id] &&
          canSendFromAccount(state.accounts[bot.activeAccountId]) &&
          consumeDeferredHermesSessionRefresh(bot.id, bot.activeAccountId, hermesStatusSessionId(bot))
        ) {
          const preview = !isBotForeground(state, bot.id)
          void state.refreshHermesChat(bot.id, preview, true).catch(() => undefined)
        }
      }
    },

    finishReply: (botId, stalled = false) => {
      replyWatchdog.forget(botId)
      const finishedBot = get().bots.find((b) => b.id === botId)
      if (finishedBot) {
        for (const pacingKey of new Set([
          steerPacingKey(finishedBot.activeAccountId, finishedBot),
          `${finishedBot.activeAccountId}\0${finishedBot.id}`
        ])) {
          const pacing = rt.hermesSteerPacing.get(pacingKey)
          if (pacing && pacing.inFlight === 0) rt.hermesSteerPacing.delete(pacingKey)
        }
      }
      set((state) => {
        const bot = state.bots.find((b) => b.id === botId)
        if (!bot) return state
        const turn = clearedTurn(state, bot)
        const list = state.messages[botId]
        const messages = stalled && list ? markStalledReply(list, bot.activeAccountId) : list
        if (messages === list && turn.typing === state.typing &&
            turn.activity === state.activity && turn.accounts === state.accounts &&
            turn.forceStopOffers === state.forceStopOffers) return state
        return {
          ...turn,
          ...(messages && messages !== list ? { messages: { ...state.messages, [botId]: messages } } : {})
        }
      })
      commitDeferredWorkspace()
      const current = get()
      const currentBot = current.bots.find((b) => b.id === botId)
      if (
        currentBot?.platformId === 'hermes' &&
        !currentBot.hermesProfileMissing &&
        !current.typing[botId] &&
        canSendFromAccount(current.accounts[currentBot.activeAccountId]) &&
        consumeDeferredHermesSessionRefresh(botId, currentBot.activeAccountId, hermesStatusSessionId(currentBot))
      ) {
        const preview = !isBotForeground(current, botId)
        void current.refreshHermesChat(botId, preview, true).catch(() => undefined)
      }
    },

    setActivity: (accountId, activity) =>
      set((state) => {
        if (!activity || !activity.busy || activity.code === 'idle') {
          const hadActivity = accountId in state.activity
          let nextActivity = state.activity
          if (hadActivity) {
            const { [accountId]: _removed, ...rest } = state.activity
            nextActivity = rest
          }
          const nextAccounts = applySettleAccountBusy(
            state.accounts,
            nextActivity,
            state.typing,
            state.bots,
            accountId
          )
          if (!hadActivity && nextAccounts === state.accounts) return state
          return {
            ...(hadActivity ? { activity: nextActivity } : {}),
            ...(nextAccounts === state.accounts ? {} : { accounts: nextAccounts })
          }
        }
        const prev = state.activity[accountId]
        const activityUnchanged = Boolean(
          prev &&
            prev.code === activity.code &&
            prev.text === activity.text &&
            prev.emoji === activity.emoji &&
            prev.busy === activity.busy &&
            prev.ctaLabel === activity.ctaLabel
        )
        const nextActivity = activityUnchanged
          ? state.activity
          : { ...state.activity, [accountId]: activity }
        const nextAccounts = applyAccountLive(state.accounts, accountId, 'busy', ['offline', 'error'])
        if (activityUnchanged && nextAccounts === state.accounts) return state
        return {
          ...(activityUnchanged ? {} : { activity: nextActivity }),
          ...(nextAccounts === state.accounts ? {} : { accounts: nextAccounts })
        }
      }),

    cancelGeneration: async (botId, options) => {
      const bot = get().bots.find((b) => b.id === botId)
      if (!bot || get().stopping[botId]) return false
      const accountId = bot.activeAccountId
      const shouldHoldQueue = options?.holdQueue === true
      const hasQueuedForBot = Boolean(
        sendQueues.get(accountId)?.entries.some(
          entry => entry.bot.id === botId && entry.message.delivery === 'queued' && sameHermesTarget(bot, entry.bot)
        )
      )
      const selection = sessionSelections.get(botId)
      const accountCurrent = watchAccount(accountId)
      const requestFor = (target: Bot) => {
        const direct = hermesAdapter.activeRequestFor(accountId, botId, target.activeSessionId)
        if (direct || target.activeSessionId) return direct
        const fallback = hermesStatusSessionId(target)
        return fallback ? hermesAdapter.activeRequestFor(accountId, botId, fallback) : undefined
      }
      const request = () => requestFor(bot)
      const requestId = request()
      const local = Boolean(requestId)
      const sessionId = hermesStatusSessionId(bot)
      const key = hermesModelTargetKey(accountId, sessionId)
      const activity = useHermesSessionActivity.getState
      const completion = activity().turnCompletions[key]
      const burst = hermesBursts.get(accountId)
      const offerForceStop = (reason: string) => {
        if (bot.platformId !== 'hermes' || !bot.hermesFace) return
        const activeTurn = Boolean(get().typing[botId]) ||
          activity().gatewayTurns[key] === 'working' ||
          activity().gatewayTurns[key] === 'waiting'
        if (!activeTurn) return
        const targetSessionId = sessionId ?? bot.activeSessionId
        setForceStopOffer(botId, {
          accountId,
          botId,
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          ...(bot.hermesSessionKey ? { sessionKey: bot.hermesSessionKey } : {}),
          reason
        })
      }
      if (!local && !activity().gatewayTurns[key] && burst?.send.message.delivery === 'sending' &&
          burst.send.accountIsCurrent() && sameHermesTarget(bot, burst.send.bot)) {
        burst.cancel()
        set(state => ({
          chatActionErrors: omitKey(state.chatActionErrors, botId),
          chatActionNotices: omitKey(state.chatActionNotices, botId),
          forceStopOffers: omitKey(state.forceStopOffers, botId)
        }))
        return true
      }
      if (get().typing[botId] && !requestId) {
        const reason = t('无法确认当前回复，未发送停止请求')
        setChatActionError(botId, reason)
        offerForceStop(reason)
        return false
      }
      if (!local && (!bot.hermesFace || !sessionId || !activity().gatewayTurns[key])) {
        if (sendQueues.get(accountId)?.prioritizing) setChatActionError(botId, t('无法确认当前轮次，消息保留在原队列'))
        return false
      }

      const stopTarget = activity().gatewayStopTargets[key]
      if (!local && !stopTarget) {
        const reason = t('无法确认能只停止本轮，未发送停止请求')
        setChatActionError(botId, reason)
        offerForceStop(reason)
        return false
      }
      const priority = sendQueues.get(accountId)?.prioritizing
      const viewCurrent = watchSelectedBot(botId)
      const reserved = () => priority && sendQueues.get(accountId)?.prioritizing === priority && viewCurrent()
      let observedEnd = false
      const token = Symbol()
      const ownsTurn = () => {
        if (!accountCurrent() || sessionSelections.get(botId) !== selection) return false
        const visible = get().bots.find(entry => entry.id === botId)
        if (!visible || visible.activeAccountId !== accountId || visible.hermesSessionKey !== bot.hermesSessionKey) return false
        // Draft adoption updates the active send and the visible session but not its request or navigation epoch.
        const activeRequest = requestFor(visible)
        // A confirmed cancellation may settle the send before its separate stop IPC returns.
        // The queue reservation prevents a successor from starting during that gap.
        if (local && activeRequest === requestId) return true
        if (!activeRequest && (reserved() || local && !priority)) {
          if (!activity().gatewayTurns[key]) {
            observedEnd = true
            return priority ? sameHermesTarget(visible, priority.bot) : isCurrentSession(bot, selection)
          }
          if (observedEnd) return false
          if (local) return activity().gatewayStopTargets[key] === stopTarget && activity().turnCompletions[key] === completion
        }
        if (local) return false
        return isCurrentSession(bot, selection) && !get().typing[botId] && !request() && Boolean(activity().gatewayTurns[key]) &&
          activity().gatewayStopTargets[key] === stopTarget && activity().turnCompletions[key] === completion
      }
      const current = () => get().stopping[botId] === token && ownsTurn()
      const release = () => {
        unsubscribeBot(); unsubscribeActivity()
        set(state => state.stopping[botId] === token ? { stopping: omitKey(state.stopping, botId) } : state)
      }
      // Observe boundaries while waiting: idle → working may already be working again at receipt time.
      const invalidate = () => { if (!ownsTurn()) release() }
      const unsubscribeBot = api.subscribe(invalidate)
      const unsubscribeActivity = useHermesSessionActivity.subscribe(invalidate)
      set(state => ({
        stopping: { ...state.stopping, [botId]: token },
        chatActionErrors: omitKey(state.chatActionErrors, botId),
        chatActionNotices: omitKey(state.chatActionNotices, botId),
        forceStopOffers: omitKey(state.forceStopOffers, botId)
      }))
      const stillSameSession = () => {
        if (!accountCurrent() || sessionSelections.get(botId) !== selection) return false
        const currentBot = get().bots.find((entry) => entry.id === botId)
        return Boolean(
          currentBot &&
          currentBot.activeAccountId === accountId &&
          currentBot.hermesSessionKey === bot.hermesSessionKey
        )
      }
      let heldQueueForStop = false
      const rollbackHeldQueue = () => {
        if (!heldQueueForStop) return
        heldQueueForStop = false
        if (!stillSameSession()) return
        setQueueHeld(bot, false)
      }
      try {
        if (!current()) return false
        if (shouldHoldQueue && hasQueuedForBot) {
          heldQueueForStop = true
          setQueueHeld(bot, true)
        }
        if (local) {
          await cancelPlatformTurn(bot, requestId, shouldHoldQueue ? true : undefined)
          if (!current()) {
            rollbackHeldQueue()
            return false
          }
          if (request() || get().typing[botId]) get().finishReply(botId)
        } else {
          const response = await electronBridge()?.hermes?.rpc({
            accountId,
            op: 'interruptSession',
            botId,
            sessionId,
            sessionKey: bot.hermesSessionKey,
            externalTurn: true,
            stopTarget,
            ...(shouldHoldQueue ? { holdQueue: true } : {})
          })
          if (!current()) {
            rollbackHeldQueue()
            return false
          }
          if (!response?.ok || (response.data as { stopped?: boolean } | undefined)?.stopped !== true) {
            const message = (response && !response.ok && response.message ? localizeText(response.message) : '') || t('未能确认停止 Hermes 运行')
            throw Object.assign(new Error(message), response && !response.ok && response.code ? { code: response.code } : {})
          }
          activity().observeGatewayTurn(key, 'idle')
          void get().refreshHermesChat(botId, false, true).catch(() => undefined)
        }
        return true
      } catch (error) {
        rollbackHeldQueue()
        if (current()) {
          const message = errorMessage(error)
          setChatActionError(botId, message)
          if (isUnpinnedStopError(error)) {
            // Also while a queued message is being promoted: 「停止当前回复并优先发送」 escalates from
            // this offer, so suppressing it here is what left the queue stuck on 未发送停止请求.
            offerForceStop(message)
          }
        }
        return false
      } finally {
        release()
      }
    },

    forceInterruptGeneration: async (botId, options) => {
      const state = get()
      const bot = state.bots.find((b) => b.id === botId)
      const offer = state.forceStopOffers[botId]
      if (!bot || !offer || state.forceStopPending[botId]) return false
      const bridge = electronBridge()?.hermes
      if (!bridge?.rpc) {
        setChatActionError(botId, t('Hermes connection unavailable'))
        return false
      }
      const accountId = offer.accountId
      const shouldHoldQueue = options?.holdQueue === true
      const hasQueuedForBot = Boolean(
        sendQueues.get(accountId)?.entries.some(
          entry => entry.bot.id === botId && entry.message.delivery === 'queued' && sameHermesTarget(bot, entry.bot)
        )
      )
      const sessionId = offer.sessionId ?? hermesStatusSessionId(bot) ?? bot.activeSessionId
      const sessionKey = offer.sessionKey ?? bot.hermesSessionKey
      const requestId = hermesAdapter.activeRequestFor(accountId, botId, bot.activeSessionId ?? sessionId)
      const selection = sessionSelections.get(botId)
      const accountCurrent = watchAccount(accountId)
      const isCurrent = () => {
        if (!accountCurrent() || sessionSelections.get(botId) !== selection) return false
        const currentBot = get().bots.find((entry) => entry.id === botId)
        return Boolean(
          currentBot &&
          currentBot.activeAccountId === accountId &&
          currentBot.hermesSessionKey === bot.hermesSessionKey
        )
      }
      set((current) => ({
        forceStopPending: { ...current.forceStopPending, [botId]: true },
        chatActionErrors: omitKey(current.chatActionErrors, botId),
        chatActionNotices: omitKey(current.chatActionNotices, botId)
      }))
      const stillSameSession = () => {
        if (!accountCurrent() || sessionSelections.get(botId) !== selection) return false
        const currentBot = get().bots.find((entry) => entry.id === botId)
        return Boolean(
          currentBot &&
          currentBot.activeAccountId === accountId &&
          currentBot.hermesSessionKey === bot.hermesSessionKey
        )
      }
      let heldQueueForStop = false
      const rollbackHeldQueue = () => {
        if (!heldQueueForStop) return
        heldQueueForStop = false
        if (!stillSameSession()) return
        setQueueHeld(bot, false)
      }
      try {
        if (shouldHoldQueue && hasQueuedForBot) {
          heldQueueForStop = true
          setQueueHeld(bot, true)
        }
        const response = await bridge.rpc({
          accountId,
          op: 'forceInterruptSession',
          botId,
          ...(sessionId ? { sessionId } : {}),
          ...(sessionKey ? { sessionKey } : {}),
          confirmed: true,
          ...(requestId ? { requestId } : {}),
          ...(shouldHoldQueue ? { holdQueue: true } : {})
        })
        if (!isCurrent()) {
          rollbackHeldQueue()
          return false
        }
        if (!response?.ok) {
          throw new Error(response?.message ? localizeText(response.message) : t('强制停止失败，请重试'))
        }
        const result = asObj(response.data) as Partial<HermesForceInterruptResult> | null
        if (result?.stopped !== true && result?.alreadyIdle !== true) {
          throw new Error(typeof result?.reason === 'string' && result.reason ? localizeText(result.reason) : t('未能确认强制停止当前会话'))
        }
        const alreadyIdle = result.alreadyIdle === true
        set((current) => {
          const currentBot = current.bots.find((b) => b.id === botId)
          const turn = currentBot ? clearedTurn(current, currentBot) : undefined
          return {
            ...turn,
            forceStopOffers: omitKey(current.forceStopOffers, botId),
            chatActionErrors: omitKey(current.chatActionErrors, botId),
            chatActionNotices: {
              ...current.chatActionNotices,
              [botId]: alreadyIdle ? t('当前回合已结束') : t('已强制停止当前会话，可能同时中止了同会话的其他任务')
            }
          }
        })
        const statusSession = sessionId && !sessionId.startsWith('draft_') ? sessionId : hermesStatusSessionId(bot)
        if (statusSession) {
          useHermesSessionActivity.getState().observeGatewayTurn(hermesModelTargetKey(accountId, statusSession), 'idle')
        }
        void get().refreshHermesChat(botId, false, true).catch(() => undefined)
        return true
      } catch (error) {
        rollbackHeldQueue()
        if (isCurrent()) setChatActionError(botId, errorMessage(error))
        return false
      } finally {
        set((current) =>
          botId in current.forceStopPending
            ? { forceStopPending: omitKey(current.forceStopPending, botId) }
            : current
        )
      }
    },

    clearForceStopOffer: (botId) => {
      setForceStopOffer(botId)
    },

    clearChatActionNotice: (botId) => {
      setChatActionNotice(botId)
    }
  }
}
