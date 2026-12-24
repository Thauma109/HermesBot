import { createMutex } from '@shared/proxyPool'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { ConnectionStatus } from '@adapters/types'
import { asObj } from '@shared/parse'
import { chatQuoteSnippet } from '@/components/chat/chatQuoteSnippet'
import { composerScope, moveComposerDraft } from '@/components/chat/composerDrafts'
import { t } from '@/lib/i18n'
import { isBotForeground } from '@/lib/selectors'
import { shallow } from 'zustand/shallow'
import type { Bot, BotAccount, BotActivity, ChatMessage } from '@/types'
import { createDeliveryAttempts, HERMES_STREAM_OVERFLOW_TEXT, HERMES_SUBMIT_UNCONFIRMED_TEXT, isUnsentPrompt, SEND_STILL_PENDING_TEXT, unassignedFailureScope } from './delivery'
import { hermesLoginVersion, invalidateHermesLogin, isHermesAuthExpired, onHermesLoginChange } from './hermesLogin'
import { hermesConversationScope, hermesModelTargetKey, usePrefsStore } from './prefsStore'
import { hasBotApproval, useHermesApprovalNotices } from './hermesApprovalNotices'
import { hermesStatusSessionId, useHermesSessionActivity } from './hermesSessionActivity'
import { mergeHydratedMessages } from './historyNormalizers'
import { archiveInterrupted, dropInterrupted, restoreInterrupted } from './interruptedTurns'
import { replyWatchdog } from './replyWatchdog'
import { flushWorkspacePersistence } from './botStorePersistence'
import { cancelHermesSendsForAccount, cancelHermesSendsForSession, finalizeOutboxSend } from './hermesSendScheduler'
import { clearDeferredHermesSessionRefresh } from '@/services/hermesSessionChanges'
import { safeParseKey } from './safeAuxStorage'
import {
  appendTurnMessage,
  electronBridge,
  omitKey,
  type HermesBotState,
  type BotStoreGet,
  type BotStoreSet,
  type ForceStopOffer,
  type HermesBurst,
  type HermesSend,
  type SendQueue
} from './botStoreTypes'

export function createBotStoreRuntime(set: BotStoreSet, get: BotStoreGet) {
  let selectedBotView = Symbol()

  const bumpSelectedBotView = () => {
    selectedBotView = Symbol()
  }

  const watchSelectedBot = (botId: string) => {
    const view = selectedBotView
    return () => selectedBotView === view && !get().selectedGroupChat && get().selectedBotId === botId
  }

  // Only the composer follows edits. Already submitted replies own a snapshot
  // of the quoted text, even while they are waiting in the same queue.
  const reconcileDraftQuote = (
    state: HermesBotState, bot: Bot | undefined, matches: (messageId: string) => boolean, text?: string
  ) => {
    if (!bot) return
    const scope = composerScope(bot)
    const target = state.replyingTo[scope]
    if (!target || !matches(target.messageId)) return
    if (text === undefined) return { replyingTo: omitKey(state.replyingTo, scope) }
    return { replyingTo: { ...state.replyingTo, [scope]: { ...target, quote: chatQuoteSnippet(text) } } }
  }

  const updateMessage = (botId: string, messageId: string, patch: Partial<ChatMessage>) => {
    for (const [key, cached] of hermesSessionCache.entries()) {
      const parsed = safeParseKey(key)
      if (parsed?.[0] === botId && cached.some((m) => m.id === messageId)) {
        hermesSessionCache.set(key, cached.map((m) => (m.id === messageId ? { ...m, ...patch } : m)))
      }
    }
    set((state) => {
      const list = state.messages[botId]
      const row = list?.find(m => m.id === messageId)
      if (!list || !row) return state
      const edited = row.role === 'user' && patch.text !== undefined && patch.text !== row.text
      const owner = edited ? hermesOutbox.get(messageId)?.bot : undefined
      return {
        messages: { ...state.messages, [botId]: list.map((m) => (m.id === messageId ? { ...m, ...patch } : m)) },
        ...reconcileDraftQuote(state, owner, id => id === messageId, patch.text)
      }
    })
  }

  const patchBot = (botId: string, patch: (bot: Bot) => Partial<Bot>) =>
    set((state) => ({ bots: state.bots.map((b) => (b.id === botId ? { ...b, ...patch(b) } : b)) }))

  // An account or session can be selected again while an earlier request for it is still pending.
  const sessionSelections = new Map<string, symbol>()
  const aroundViewRequests = new Map<string, symbol>()
  const latestDescendantRequests = new Map<string, symbol>()
  const markSessionSelection = (botId: string) => {
    const selection = Symbol()
    sessionSelections.set(botId, selection)
    return selection
  }
  const isCurrentSession = (bot: Bot, selection: symbol | undefined): boolean => {
    if (sessionSelections.get(bot.id) !== selection) return false
    const current = get().bots.find((b) => b.id === bot.id)
    return Boolean(current && current.activeAccountId === bot.activeAccountId &&
      current.activeSessionId === bot.activeSessionId &&
      current.hermesSessionKey === bot.hermesSessionKey)
  }

  // Keep the previous transcript visible during a manual history load. The
  // baseline identifies which messages are from that transcript at commit.
  const hermesHistoryRequests = new Map<string, { request: symbol; current: () => boolean; recovery?: string }>()
  const hermesHistoryRefreshes = new Map<symbol, { afterTurnChange?: boolean; userInitiated?: boolean }>()
  // Full and preview reads run independently, but only the freshest response
  // for a Bot's current conversation may update its preview and unread state.
  const latestHermesHistoryRead = new Map<string, number>()
  let hermesHistoryReadSequence = 0
  const hermesReadWrites = new Map<string, { id: string; token: symbol }>()
  const hermesReadAcks = new Map<string, { id: string; at: number }>()
  const writeRead = (scope: string, accountId: string, sessionId: string, id: string) => {
    const rpc = electronBridge()?.hermes?.rpc
    if (!rpc || hermesReadWrites.has(scope)) return
    const accountIsCurrent = watchAccount(accountId)
    const loginVersion = hermesLoginVersion(accountId)
    const token = Symbol('hermes-read-write')
    const isStillValid = () => accountIsCurrent() && hermesLoginVersion(accountId) === loginVersion &&
      !get().deletedHermesSessions.get(accountId)?.has(sessionId)
    hermesReadWrites.set(scope, { id, token })
    void rpc({ accountId, op: 'markSessionRead', sessionId, replyId: id }).then(response => {
      if (!response.ok || !isStillValid()) return
      hermesReadAcks.set(scope, { id, at: performance.now() })
      set(state => {
        const reply = state.hermesReplies[scope]
        return reply?.id === id && reply.pendingRead ? { hermesReplies: {
          ...state.hermesReplies, [scope]: { ...reply, pendingRead: false }
        } } : state
      })
    }).catch(() => undefined).finally(() => {
      if (hermesReadWrites.get(scope)?.token !== token) return
      hermesReadWrites.delete(scope)
      if (!isStillValid()) return
      const latest = get().hermesReplies[scope]
      if (latest?.pendingRead && latest.id && latest.id !== id && latest.gateway && latest.historyId === latest.id) {
        writeRead(scope, accountId, sessionId, latest.id)
      }
    })
  }
  const hermesHistoryKey = (bot: Bot, previewOnly = false) =>
    JSON.stringify([bot.id, bot.activeAccountId, bot.activeSessionId ?? '', previewOnly ? '1' : '0'])
  const finishHermesHistoryRead = (botId: string, key: string, request: symbol, current: () => boolean) => {
    const refresh = hermesHistoryRefreshes.get(request)
    hermesHistoryRefreshes.delete(request)
    if (hermesHistoryRequests.get(key)?.request !== request) return
    hermesHistoryRequests.delete(key)
    if (refresh && current()) {
      const state = get()
      void state.refreshHermesChat(
        botId,
        !isBotForeground(state, botId),
        refresh.afterTurnChange,
        refresh.userInitiated ? { userInitiated: true } : undefined
      )
    }
  }

  const transcriptTransitions = new Map<string, { sessionId: string; previous: ChatMessage[] }>()
  const finalizedReplies = new WeakSet<ChatMessage>()
  const accountGenerations = new Map<string, symbol>()
  const accountConnections = new Map<string, { transport?: Promise<ConnectionStatus> }>()
  const withRemoval = createMutex()
  let removingBot: string | undefined
  const accountCleanup = new Map<string, Promise<void>>()
  let workspaceGeneration = Symbol()
  let credentialCleanup: Promise<void> | undefined
  const invalidateAccount = (id: string) => accountGenerations.set(id, Symbol())
  const watchAccount = (id: string) => {
    const generation = accountGenerations.get(id)
    const workspace = workspaceGeneration
    return () => accountGenerations.get(id) === generation && workspaceGeneration === workspace
  }

  const sendQueues = new Map<string, SendQueue>()
  const wakeQueue = (queue: SendQueue) => {
    for (const wake of queue.waiting) wake()
    queue.waiting.clear()
  }
  const activeHermesSends = new Map<string, HermesSend>()
  const hermesOutbox = new Map<string, HermesSend>()
  const hermesQueuedAt = new Map<string, number>()
  const hermesSteerPacing = new Map<string, { inFlight: number; lastDispatchedAt: number }>()
  const hermesSessionCache = new Map<string, ChatMessage[]>()
  const hermesHistoryCursors = new Map<string, string | null>()
  const olderHistoryReads = new Map<string, { all: boolean; current: () => boolean; work: Promise<number> }>()
  const previewDiscovery = new Map<string, { accountId: string; sessionId: string; expiresAt: number }>()
  const sidebarSessionWatermarks = new Map<string, {
    accountId: string
    loginVersion: number
    sessionId: string
    lastActive: number
    messageCount?: number
  }>()
  const pendingSidebarWatermarks = new Map<string, {
    accountId: string
    loginVersion: number
    sessionId: string
    lastActive: number
    messageCount?: number
  }>()
  const historyOverlaps = (local: ChatMessage[], remote: ChatMessage[]) => {
    const ids = new Set(local.map(message => message.id))
    return remote.some(message => ids.has(message.id))
  }
  const hermesCacheKey = (botId: string, accountId: string, sessionId?: string) =>
    sessionId && !sessionId.startsWith('draft_') ? JSON.stringify([botId, accountId, sessionId]) : undefined
  const recordHistoryOffset = (bot: Bot, data: unknown, mode: 'initial' | 'page' | 'archive' = 'initial',
    keepOlderOffset = false) => {
    const key = hermesCacheKey(bot.id, bot.activeAccountId, bot.activeSessionId)
    const objData = asObj(data)
    const next = objData?.nextOffset
    const rawCursor = objData?.nextCursor
    const hasCursor = typeof rawCursor === 'string' && rawCursor.trim().length > 0
    const currentOffset = key ? get().hermesHistoryOffsets[key] : undefined
    if (key) {
      if (next === null || rawCursor === null || (!keepOlderOffset && !hasCursor)) {
        hermesHistoryCursors.delete(key)
      } else if (
        hasCursor &&
        !(
          mode === 'initial' &&
          keepOlderOffset &&
          (
            hermesHistoryCursors.has(key) ||
            currentOffset === null ||
            (typeof currentOffset === 'number' && (typeof next !== 'number' || currentOffset > next))
          )
        ) &&
        !(
          mode === 'archive' &&
          keepOlderOffset &&
          (
            currentOffset === null ||
            (typeof currentOffset === 'number' && (typeof next !== 'number' || currentOffset > next))
          )
        )
      ) {
        hermesHistoryCursors.delete(key)
        hermesHistoryCursors.set(key, rawCursor.trim())
        if (hermesHistoryCursors.size > 64) {
          const oldest = hermesHistoryCursors.keys().next().value
          if (oldest !== undefined) hermesHistoryCursors.delete(oldest)
        }
      }
    }
    if (!key || (next !== null && (typeof next !== 'number' || !Number.isSafeInteger(next) || next < 1))) return
    set(state => {
      if (mode === 'initial' && state.hermesHistoryOffsets[key] !== undefined && keepOlderOffset && next !== null) return state
      const offsets = { ...state.hermesHistoryOffsets }
      delete offsets[key]
      const current = state.hermesHistoryOffsets[key]
      offsets[key] = keepOlderOffset && current === null
        ? null
        : keepOlderOffset && typeof current === 'number' && typeof next === 'number'
          ? Math.max(current, next)
          : next
      const completed = { ...state.hermesHistoryBackfilled }
      if (mode === 'archive') completed[key] = true
      else if (mode === 'initial' && !keepOlderOffset) delete completed[key]
      const keys = Object.keys(offsets)
      if (keys.length > 64) {
        delete offsets[keys[0]!]
        delete completed[keys[0]!]
      }
      return { hermesHistoryOffsets: offsets, hermesHistoryBackfilled: completed }
    })
  }
  const cacheHermesTranscript = (bot: Bot | undefined, list: ChatMessage[] | undefined) => {
    if (!bot || bot.platformId !== 'hermes' || !list) return
    const key = hermesCacheKey(bot.id, bot.activeAccountId, bot.activeSessionId)
    if (!key) return
    hermesSessionCache.delete(key)
    hermesSessionCache.set(key, list)
    if (hermesSessionCache.size > 32) {
      const oldest = hermesSessionCache.keys().next().value
      if (oldest !== undefined) {
        hermesSessionCache.delete(oldest)
        hermesHistoryCursors.delete(oldest)
      }
    }
  }
  const seedRehydratedCache = (state: HermesBotState) => {
    for (const bot of state.bots) {
      if (bot.platformId === 'hermes' && bot.activeSessionId && state.messages[bot.id]?.length) {
        cacheHermesTranscript(bot, state.messages[bot.id])
      }
    }
  }
  const getCachedHermesMessages = (botId: string, accountId: string, sessionId?: string) => {
    const key = hermesCacheKey(botId, accountId, sessionId)
    return key ? hermesSessionCache.get(key) : undefined
  }
  const dropHermesSessionCache = (accountId?: string, sessionId?: string, botId?: string) => {
    for (const [id, preview] of previewDiscovery) {
      if (!accountId || (preview.accountId === accountId && (!sessionId || preview.sessionId === sessionId) &&
          (!botId || id === botId))) previewDiscovery.delete(id)
    }
    for (const map of [sidebarSessionWatermarks, pendingSidebarWatermarks]) {
      for (const [id, mark] of map) {
        if (!accountId || (mark.accountId === accountId && (!sessionId || mark.sessionId === sessionId) &&
            (!botId || id === botId))) map.delete(id)
      }
    }
    const retain = (key: string) => {
      const parsed = safeParseKey(key)
      if (!parsed) return false
      const [owner, account, session] = parsed
      return !!accountId && (account !== accountId || !!sessionId && session !== sessionId || !!botId && owner !== botId)
    }
    set(state => {
      const previous = Object.entries(state.hermesHistoryOffsets)
      const remaining = previous.filter(([key]) => retain(key))
      return remaining.length === previous.length ? state : {
        hermesHistoryOffsets: Object.fromEntries(remaining),
        hermesHistoryBackfilled: Object.fromEntries(Object.entries(state.hermesHistoryBackfilled).filter(([key]) => retain(key)))
      }
    })
    if (!accountId) {
      hermesSessionCache.clear()
      hermesHistoryCursors.clear()
      hermesSteerPacing.clear()
      return
    }
    for (const key of hermesHistoryCursors.keys()) {
      const parsed = safeParseKey(key)
      if (!parsed) {
        hermesHistoryCursors.delete(key)
        continue
      }
      const [owner, account, session] = parsed
      if (account === accountId && (!sessionId || session === sessionId) && (!botId || owner === botId)) {
        hermesHistoryCursors.delete(key)
      }
    }
    if (!sessionId) {
      const prefix = `${accountId}\0`
      for (const key of hermesSteerPacing.keys()) {
        if (key.startsWith(prefix)) hermesSteerPacing.delete(key)
      }
    } else {
      hermesSteerPacing.delete(`${accountId}\0${sessionId}`)
      if (botId) hermesSteerPacing.delete(`${accountId}\0${botId}`)
    }
    for (const key of hermesSessionCache.keys()) {
      const parsed = safeParseKey(key)
      if (!parsed) {
        hermesSessionCache.delete(key)
        continue
      }
      const [owner, account, session] = parsed
      if (account === accountId && (!sessionId || session === sessionId) && (!botId || owner === botId)) hermesSessionCache.delete(key)
    }
  }

  const hermesBursts = new Map<string, HermesBurst>()
  const sameHermesTarget = (a: Bot, b: Bot) => a.id === b.id && a.activeAccountId === b.activeAccountId &&
    a.activeSessionId === b.activeSessionId && a.hermesSessionKey === b.hermesSessionKey
  const profileIsMissing = (botId: string) => get().bots.some(bot => bot.id === botId && bot.hermesProfileMissing)
  const accountOnlyInMissingProfiles = (accountId: string) => {
    const bots = get().bots.filter(bot => bot.accountIds.includes(accountId))
    return bots.length > 0 && bots.every(bot => bot.hermesProfileMissing)
  }
  const queuedSelection = (botId: string, messageId: string) => {
    const bot = get().bots.find(entry => entry.id === botId)
    if (!bot || bot.hermesProfileMissing || !isBotForeground(get(), botId)) return
    const selected = hermesOutbox.get(messageId)
    const queue = sendQueues.get(bot.activeAccountId)
    if (queue && !queue.prioritizing && selected && selected.accountIsCurrent() && sameHermesTarget(bot, selected.bot) &&
        selected.message.delivery === 'queued' && queue.entries.includes(selected)) return { bot, queue, selected }
  }
  const orderQueuedRows = (rows: ChatMessage[], queue?: SendQueue) => {
    if (!queue || queue.entries.length < 2) return rows
    const byId = new Map(rows.filter(row => row.delivery === 'queued').map(row => [row.id, row]))
    const ordered = queue.entries.flatMap(send => byId.get(send.message.id) ?? [])
    if (ordered.length < 2) return rows
    const ids = new Set(ordered.map(row => row.id))
    let index = 0
    return rows.map(row => ids.has(row.id) ? ordered[index++]! : row)
  }
  const moveNext = (queue: SendQueue, selected: HermesSend) => {
    // Shift only entries belonging to this conversation. Other conversations retain their FIFO slots.
    selected.mergeMode = 'queue'
    selected.mergeText = false
    let carry = selected
    for (const [index, entry] of queue.entries.entries()) {
      if (entry.message.delivery !== 'queued' || !sameHermesTarget(selected.bot, entry.bot)) continue
      queue.entries[index] = carry
      if (entry === selected) break
      carry = entry
    }
    const botId = selected.bot.id
    set(state => {
      const rows = state.messages[botId]
      return rows ? {
        messages: { ...state.messages, [botId]: orderQueuedRows(rows, queue) },
        chatActionErrors: omitKey(state.chatActionErrors, botId)
      } : state
    })
  }
  const pendingApproval = (bot: Bot) => hasBotApproval(bot, useHermesApprovalNotices.getState().byAccount[bot.activeAccountId])
  const waitingForApproval = (bot: Bot) => {
    const session = hermesModelTargetKey(bot.activeAccountId, hermesStatusSessionId(bot))
    if (useHermesSessionActivity.getState().gatewayTurns[session] === 'waiting') return true
    const notice = useHermesApprovalNotices.getState().byAccount[bot.activeAccountId]
    if (notice) return hasBotApproval(bot, notice)
    const active = activeHermesSends.get(bot.activeAccountId)
    return get().accounts[bot.activeAccountId]?.status === 'attention' && !!active && sameHermesTarget(bot, active.bot)
  }
  const rememberFailures = (state: HermesBotState, bot: Bot, departing = state.messages[bot.id]) => {
    const saved = state.inactiveFailedMessages
    if (bot.platformId !== 'hermes') return saved
    const scope = hermesConversationScope(bot)
    // An interrupted send restored from disk no longer has a live outbox owner.
    const failed = departing?.filter(row => row.botId === bot.id &&
      row.accountId === bot.activeAccountId && isUnsentPrompt(row) &&
      (row.delivery === 'failed' || (row.delivery === 'no-reply' && !hermesOutbox.has(row.id))))
    if (!bot.activeSessionId) {
      if (!failed?.length) return saved
      const key = unassignedFailureScope(bot.id, bot.activeAccountId)
      const rows = new Map((saved[key] ?? []).map(row => [row.id, row]))
      for (const row of failed) rows.set(row.id, row)
      return { ...saved, [key]: [...rows.values()] }
    }
    return failed?.length ? { ...saved, [scope]: failed } : omitKey(saved, scope)
  }

  const restoreHermesOutbox = (bot: Bot, messages: ChatMessage[]) => {
    if (bot.platformId !== 'hermes') return messages
    const saved = get().inactiveFailedMessages[hermesConversationScope(bot)] ?? []
    let restored = messages
    for (const row of saved) {
      // A send can fail after leaving the session, while its cached row still shows “sending”.
      const cached = restored.find(message => message.id === row.id)
      if (!cached) restored = appendTurnMessage(restored, row)
      else if (cached.delivery === 'sending' || cached.delivery === 'queued') {
        restored = restored.map(message => message === cached ? row : message)
      }
    }
    for (const [id, send] of hermesOutbox) {
      if (!send.accountIsCurrent() || !sameHermesTarget(bot, send.bot)) continue
      const idx = restored.findIndex(message => message.id === id)
      if (idx < 0) {
        restored = appendTurnMessage(restored, send.message)
      } else {
        const cached = restored[idx]!
        const settled = send.message.delivery !== 'sending' && send.message.delivery !== 'queued'
        if (settled || send.message.error !== cached.error || send.message.delivery !== cached.delivery) {
          restored = restored.map((message, i) => (i === idx ? send.message : message))
        }
      }
      if (send.message.delivery === 'failed' || (send.message.delivery === 'no-reply' &&
          send.message.error !== SEND_STILL_PENDING_TEXT)) {
        hermesOutbox.delete(id)
      }
    }
    return orderQueuedRows(restored, sendQueues.get(bot.activeAccountId))
  }
  const moveDraft = (from: string, to: string) => {
    if (get().replyingTo[to] || !moveComposerDraft(from, to)) return false
    const quote = get().replyingTo[from]
    if (quote) set(state => ({ replyingTo: { ...omitKey(state.replyingTo, from), [to]: quote } }))
    return true
  }
  const adoptHermesSession = (bot: Bot, sessionId: string) => {
    const target = { ...bot, activeSessionId: sessionId }
    moveDraft(composerScope(bot), composerScope(target))
    if (bot.activeSessionId !== sessionId && (!bot.activeSessionId || bot.activeSessionId.startsWith('draft_'))) {
      const oldTarget = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
      const nextTarget = hermesModelTargetKey(bot.activeAccountId, sessionId)
      if (oldTarget !== nextTarget) {
        const prefs = usePrefsStore.getState()
        const pendingModel = prefs.pendingHermesModels[oldTarget]
        if (pendingModel) {
          if (!prefs.pendingHermesModels[nextTarget]) prefs.setPendingHermesModel(nextTarget, pendingModel)
          prefs.setPendingHermesModel(oldTarget)
        }
        const pendingReasoning = prefs.pendingHermesReasoning[oldTarget]
        if (pendingReasoning) {
          if (!prefs.pendingHermesReasoning[nextTarget]) prefs.setPendingHermesReasoning(nextTarget, pendingReasoning)
          prefs.setPendingHermesReasoning(oldTarget)
        }
      }
    }
    const before = hermesConversationScope(bot)
    const after = hermesConversationScope(target)
    if (before !== after && (!bot.activeSessionId || bot.activeSessionId.startsWith('draft_'))) {
      set(state => {
        const reply = state.hermesReplies[before]
        if (!reply) return state
        return { hermesReplies: { ...omitKey(state.hermesReplies, before), [after]: state.hermesReplies[after] ?? reply } }
      })
    }
    for (const send of hermesOutbox.values()) {
      if (sameHermesTarget(bot, send.bot)) send.bot = target
    }
    const nextPacingKey = `${bot.activeAccountId}\0${sessionId}`
    for (const oldKey of new Set([
      `${bot.activeAccountId}\0${bot.id}`,
      ...(bot.activeSessionId ? [`${bot.activeAccountId}\0${bot.activeSessionId}`] : [])
    ])) {
      if (oldKey === nextPacingKey) continue
      const existing = hermesSteerPacing.get(oldKey)
      if (!existing) continue
      hermesSteerPacing.delete(oldKey)
      const current = hermesSteerPacing.get(nextPacingKey)
      hermesSteerPacing.set(nextPacingKey, current ? {
        inFlight: current.inFlight + existing.inFlight,
        lastDispatchedAt: Math.max(current.lastDispatchedAt, existing.lastDispatchedAt)
      } : existing)
    }
  }

  const applyAccountLive = (
    accountsMap: Record<string, BotAccount>,
    accountId: string,
    phase: 'online' | 'busy',
    onlyFrom?: ReadonlyArray<ConnectionStatus>
  ): Record<string, BotAccount> => {
    const acc = accountsMap[accountId]
    if (!acc || acc.connectionGate || isHermesAuthExpired(accountId)) return accountsMap
    if (acc.status === 'attention') return accountsMap
    if (onlyFrom && !onlyFrom.includes(acc.status)) return accountsMap
    if (acc.status === phase && acc.statusDetail === undefined) return accountsMap
    return {
      ...accountsMap,
      [accountId]: { ...acc, status: phase, statusDetail: undefined }
    }
  }

  const applySettleAccountBusy = (
    accountsMap: Record<string, BotAccount>,
    activityMap: Record<string, BotActivity>,
    typingMap: Record<string, boolean>,
    botsList: ReadonlyArray<Bot>,
    accountId: string,
    botId?: string
  ): Record<string, BotAccount> => {
    const acc = accountsMap[accountId]
    if (!acc || acc.status !== 'busy') return accountsMap
    if (activityMap[accountId]?.busy) return accountsMap
    if (botId && typingMap[botId] === true) return accountsMap
    if (botsList.some((b) => b.activeAccountId === accountId && typingMap[b.id] === true)) {
      return accountsMap
    }
    return {
      ...accountsMap,
      [accountId]: { ...acc, status: 'online', statusDetail: undefined }
    }
  }

  const clearedTurn = (state: HermesBotState, bot: Bot) => {
    replyWatchdog.forget(bot.id)
    const typing = omitKey(state.typing, bot.id)
    const accountId = bot.activeAccountId
    const otherTurn = state.bots.some((b) => b.id !== bot.id && b.activeAccountId === accountId && typing[b.id])
    const activity = otherTurn ? state.activity : omitKey(state.activity, accountId)
    const accounts = applySettleAccountBusy(state.accounts, activity, typing, state.bots, accountId)
    const forceStopOffers = omitKey(state.forceStopOffers, bot.id)
    return { typing, activity, accounts, forceStopOffers }
  }

  const omitAroundAndDescendant = (state: HermesBotState, botIds: Iterable<string>) => {
    let hermesAroundViews = state.hermesAroundViews
    let hermesLatestDescendants = state.hermesLatestDescendants
    for (const id of botIds) {
      aroundViewRequests.delete(id)
      latestDescendantRequests.delete(id)
      if (hermesAroundViews && id in hermesAroundViews) hermesAroundViews = omitKey(hermesAroundViews, id)
      if (hermesLatestDescendants && id in hermesLatestDescendants) hermesLatestDescendants = omitKey(hermesLatestDescendants, id)
    }
    return {
      ...(hermesAroundViews !== state.hermesAroundViews ? { hermesAroundViews } : {}),
      ...(hermesLatestDescendants !== state.hermesLatestDescendants ? { hermesLatestDescendants } : {})
    }
  }

  const clearAroundAndDescendantForAccount = (accountId: string) => {
    set((state) => {
      const botIds = state.bots.filter(b => b.activeAccountId === accountId).map(b => b.id)
      if (!botIds.length) return state
      const patch = omitAroundAndDescendant(state, botIds)
      return Object.keys(patch).length ? patch : state
    })
  }

  const clearedSession = (state: HermesBotState, bot: Bot) => {
    clearDeferredHermesSessionRefresh(bot.id)
    const clearDoc = Boolean(
      state.activeDocument && (
        state.selectedBotId === bot.id ||
        (state.activeDocument.accountId === bot.activeAccountId &&
          bot.activeSessionId !== undefined &&
          state.activeDocument.sessionId === bot.activeSessionId)
      )
    )
    return {
      ...clearedTurn(state, bot),
      ...omitAroundAndDescendant(state, [bot.id]),
      ...(clearDoc ? { activeDocument: null } : {}),
      chatActionErrors: omitKey(state.chatActionErrors, bot.id),
      chatActionNotices: omitKey(state.chatActionNotices, bot.id),
      forceStopPending: omitKey(state.forceStopPending, bot.id),
      hermesQueueHeld: omitKey(state.hermesQueueHeld, bot.id)
    }
  }

  const withIncomingReply = (
    state: HermesBotState, bot: Bot, list: ChatMessage[], isNew: boolean, accounts = state.accounts
  ) => {
    const selected = isBotForeground(state, bot.id)
    const accountId = bot.activeAccountId
    const account = accounts[accountId]
    if (account && isNew) {
      const unread = selected ? 0 : (account.unread ?? 0) + 1
      if (unread !== (account.unread ?? 0)) accounts = { ...accounts, [accountId]: { ...account, unread } }
    }
    return {
      accounts,
      messages: { ...state.messages, [bot.id]: list },
      bots: isNew && !selected
        ? state.bots.map((b) => b.id === bot.id ? { ...b, unread: b.unread + 1 } : b)
        : state.bots
    }
  }

  const setFreshSession = (
    bot: Bot,
    activeSessionId: string | undefined,
    hermesSessionKey?: string,
    initialMessages: ChatMessage[] = []
  ) => {
    transcriptTransitions.delete(bot.id)
    const target = { ...bot, activeSessionId, hermesSessionKey }
    let held = false
    for (const entry of hermesOutbox.values()) {
      if (entry.cancelled || entry.message.delivery !== 'queued' || !entry.accountIsCurrent()) continue
      // A newly created session keeps its provisional key until reopened by
      // stored ID. Rebind only its unsent entries, never another draft.
      if (activeSessionId && !activeSessionId.startsWith('draft_') && !hermesSessionKey &&
          entry.bot.id === target.id && entry.bot.activeAccountId === target.activeAccountId &&
          entry.bot.activeSessionId === activeSessionId) entry.bot = target
      if (entry.held && sameHermesTarget(target, entry.bot)) held = true
    }
    set((state) => ({
      ...clearedSession(state, bot),
      ...(held ? { hermesQueueHeld: { ...state.hermesQueueHeld, [bot.id]: true } } : {}),
      inactiveFailedMessages: omitKey(rememberFailures(state, bot), hermesConversationScope(target)),
      inactiveInterrupted: dropInterrupted(archiveInterrupted(state.inactiveInterrupted, bot, state.messages[bot.id] ?? []), hermesConversationScope(target)),
      hermesSessionViews: omitKey(state.hermesSessionViews, bot.id),
      bots: state.bots.map((b) => {
        if (b.id !== bot.id) return b
        const { hermesSessionKey: _staleKey, ...rest } = b
        return { ...rest, activeSessionId, ...(hermesSessionKey ? { hermesSessionKey } : {}) }
      }),
      messages: { ...state.messages, [bot.id]: restoreHermesOutbox(target, restoreInterrupted(target, initialMessages, state.inactiveInterrupted)) }
    }))
  }

  const selectDiscoveredSession = (bot: Bot, sessionId: string, before: ChatMessage[]) => {
    const selection = markSessionSelection(bot.id)
    transcriptTransitions.set(bot.id, { sessionId, previous: before })
    set(state => {
      const existing = state.hermesSessionViews[bot.id]
      const viewId = existing?.accountId === bot.activeAccountId && existing.sessionId === bot.activeSessionId
        ? existing.viewId : bot.activeSessionId
      return {
        ...(!bot.activeSessionId && { inactiveFailedMessages: rememberFailures(state, bot, before) }),
        hermesSessionViews: before.length || state.messages[bot.id]?.length
          ? { ...state.hermesSessionViews, [bot.id]: { accountId: bot.activeAccountId, sessionId, viewId } }
          : omitKey(state.hermesSessionViews, bot.id),
        bots: state.bots.map(b => b.id === bot.id ? { ...b, activeSessionId: sessionId, hermesSessionKey: undefined } : b)
      }
    })
    return { selection, target: { ...bot, activeSessionId: sessionId, hermesSessionKey: undefined } }
  }

  const commitHistory = (
    bot: Bot,
    selection: symbol | undefined,
    before: ChatMessage[],
    history: ChatMessage[],
    paged = false,
    options?: { replaceNonOverlappingRemote?: boolean }
  ) => {
    set((state) => {
      if (!isCurrentSession(bot, selection)) return state
      const transition = transcriptTransitions.get(bot.id)
      const previous = transition && transition.sessionId === bot.activeSessionId
        ? new Set(transition.previous.map((m) => m.id)) : undefined
      transcriptTransitions.delete(bot.id)
      const stored = state.messages[bot.id] ?? []
      const local = restoreHermesOutbox(bot, previous ? stored.filter((m) => !previous.has(m.id)) : stored)
      const isDelivering = (id: string) =>
        hermesOutbox.has(id) || activeHermesSends.get(bot.activeAccountId)?.message.id === id
      const merged = mergeHydratedMessages(local, history, before, bot.platformId === 'hermes', paged, {
        isDelivering,
        ...(bot.platformId === 'hermes' ? { sessionId: bot.activeSessionId ?? '' } : {}),
        ...(options?.replaceNonOverlappingRemote ? { replaceNonOverlappingRemote: true } : {})
      })
      cacheHermesTranscript(bot, merged)
      const accounts = applyAccountLive(state.accounts, bot.activeAccountId, 'online', ['offline', 'error'])
      const inactiveFailedMessages = omitKey(state.inactiveFailedMessages, hermesConversationScope(bot))
      if (inactiveFailedMessages === state.inactiveFailedMessages && accounts === state.accounts && merged === state.messages[bot.id]) return state
      return { messages: { ...state.messages, [bot.id]: merged }, accounts, inactiveFailedMessages }
    })
  }

  const ensureAccountLive = (
    accountId: string,
    phase: 'online' | 'busy',
    opts?: { onlyFrom?: ReadonlyArray<ConnectionStatus> }
  ) =>
    set((state) => {
      const nextAccounts = applyAccountLive(state.accounts, accountId, phase, opts?.onlyFrom)
      return nextAccounts === state.accounts ? state : { accounts: nextAccounts }
    })

  const settleAccountBusy = (accountId: string, botId?: string) =>
    set((state) => {
      const nextAccounts = applySettleAccountBusy(
        state.accounts,
        state.activity,
        state.typing,
        state.bots,
        accountId,
        botId
      )
      return nextAccounts === state.accounts ? state : { accounts: nextAccounts }
    })

  const setHermesSessionError = (botId: string, error?: string) =>
    set((state) => ({ hermesSessionErrors: { ...state.hermesSessionErrors, [botId]: error } }))

  const setChatActionError = (botId: string, error?: string) =>
    set((state) => {
      if (state.chatActionErrors[botId] === error) return state
      return {
        chatActionErrors: error ? { ...state.chatActionErrors, [botId]: error } : omitKey(state.chatActionErrors, botId)
      }
    })

  const setChatActionNotice = (botId: string, notice?: string) =>
    set((state) => {
      if (state.chatActionNotices[botId] === notice) return state
      return {
        chatActionNotices: notice
          ? { ...state.chatActionNotices, [botId]: notice }
          : omitKey(state.chatActionNotices, botId)
      }
    })

  const setForceStopOffer = (botId: string, offer?: ForceStopOffer) =>
    set((state) => {
      if (!offer) {
        return botId in state.forceStopOffers
          ? { forceStopOffers: omitKey(state.forceStopOffers, botId) }
          : state
      }
      return { forceStopOffers: { ...state.forceStopOffers, [botId]: offer } }
    })

  const patchAccount = (accountId: string, patch: Partial<BotAccount>) =>
    set((state) => {
      const account = state.accounts[accountId]
      if (!account) return state
      const next = { ...account, ...patch }
      return shallow(account, next) ? state : { accounts: { ...state.accounts, [accountId]: next } }
    })

  const cleanupAccount = (account: BotAccount): Promise<void> => {
    const { id: accountId, platformId } = account
    const pending = accountCleanup.get(accountId)
    if (pending) return pending
    const connection = accountConnections.get(accountId)
    if (platformId === 'hermes') invalidateHermesLogin([accountId])
    const job = Promise.resolve().then(async () => {
      await Promise.allSettled([connection?.transport])
      const bridge = electronBridge()
      if (platformId === 'hermes') {
        await Promise.resolve().then(() => hermesAdapter.disconnect(accountId)).catch(() => undefined)
      }
      try {
        if (!bridge?.hermes?.clearAuth) throw new Error('Credential storage unavailable')
        await bridge.hermes.clearAuth(accountId)
        patchAccount(accountId, { status: 'offline', statusDetail: 'Signed out', unread: 0,
          ...(get().accounts[accountId]?.connectionGate === 'network-lost' ? { connectionGate: undefined } : {}) })
        clearAroundAndDescendantForAccount(accountId)
      } catch {
        const message = t('本地凭据清理失败，请重试。')
        patchAccount(accountId, { status: 'error', statusDetail: message })
        clearAroundAndDescendantForAccount(accountId)
        throw new Error(message)
      }
    }).finally(() => {
      accountCleanup.delete(accountId)
      patchAccount(accountId, { pending: false })
      flushWorkspacePersistence()
    })
    accountCleanup.set(accountId, job)
    patchAccount(accountId, { pending: true })
    return job
  }

  const attempts = createDeliveryAttempts()

  const resetRuntimeRegistries = () => {
    sessionSelections.clear()
    aroundViewRequests.clear()
    latestDescendantRequests.clear()
    latestHermesHistoryRead.clear()
    hermesHistoryRequests.clear()
    hermesHistoryRefreshes.clear()
    olderHistoryReads.clear()
    hermesReadWrites.clear()
    hermesReadAcks.clear()
    previewDiscovery.clear()
    sidebarSessionWatermarks.clear()
    pendingSidebarWatermarks.clear()
    for (const burst of hermesBursts.values()) burst.cancel(true)
    hermesBursts.clear()
    for (const queue of sendQueues.values()) {
      for (const entry of queue.entries) {
        entry.cancelled = true
        entry.cancelWait?.()
      }
      wakeQueue(queue)
    }
    sendQueues.clear()
    activeHermesSends.clear()
    hermesOutbox.clear()
    hermesQueuedAt.clear()
    hermesSteerPacing.clear()
    hermesSessionCache.clear()
    hermesHistoryCursors.clear()
    transcriptTransitions.clear()
    accountGenerations.clear()
    workspaceGeneration = Symbol()
  }

  onHermesLoginChange((changed, recovery) => {
    const accounts = new Set<string>()
    const addIfChanged = (accountId: string | undefined) => {
      if (accountId && changed(accountId)) accounts.add(accountId)
    }
    const state = get()
    for (const id of Object.keys(state.accounts)) addIfChanged(id)
    for (const id of accountGenerations.keys()) addIfChanged(id)
    for (const bot of state.bots) {
      for (const id of bot.accountIds) addIfChanged(id)
    }
    for (const key of hermesSessionCache.keys()) {
      addIfChanged(safeParseKey(key)?.[1])
    }
    for (const key of Object.keys(state.hermesHistoryOffsets)) {
      addIfChanged(safeParseKey(key)?.[1])
    }
    for (const preview of previewDiscovery.values()) {
      addIfChanged(preview.accountId)
    }
    for (const key of hermesHistoryRequests.keys()) {
      addIfChanged(safeParseKey(key)?.[1])
    }
    for (const key of olderHistoryReads.keys()) {
      addIfChanged(safeParseKey(key)?.[1])
    }
    for (const key of hermesReadWrites.keys()) {
      addIfChanged(safeParseKey(key)?.[1])
    }
    for (const key of hermesReadAcks.keys()) {
      addIfChanged(safeParseKey(key)?.[1])
    }
    for (const id of hermesBursts.keys()) addIfChanged(id)
    for (const id of sendQueues.keys()) addIfChanged(id)
    for (const id of activeHermesSends.keys()) addIfChanged(id)
    for (const id of state.deletedHermesSessions.keys()) addIfChanged(id)

    // Refresh invalidates cached reads and probes, but the same authenticated
    // generation in main can still deliver receipts for these exact requests.
    const continuing = recovery ? [...hermesOutbox.values()].filter(send =>
      changed(send.bot.activeAccountId) && !send.cancelled && send.accountIsCurrent()) : []
    for (const accountId of accounts) {
      // A sibling's refresh must not invalidate a pending manual disconnect.
      if (!recovery || state.accounts[accountId]?.connectionGate !== 'manual') invalidateAccount(accountId)
      dropHermesSessionCache(accountId)
    }
    for (const send of continuing) send.accountIsCurrent = watchAccount(send.bot.activeAccountId)

    const affectedBots = recovery ? [] : state.bots.filter(b => b.accountIds.some(id => changed(id)))
    const affectedBotIds = new Set(affectedBots.map(b => b.id))
    for (const bot of affectedBots) {
      for (const id of bot.accountIds) {
        if (changed(id)) {
          const prefix = `${id}\0`
          for (const key of hermesSteerPacing.keys()) {
            if (key.startsWith(prefix)) hermesSteerPacing.delete(key)
          }
          cancelHermesSendsForAccount({ hermesBursts, sendQueues, activeHermesSends, hermesQueuedAt, hermesOutbox, wakeQueue, updateMessage }, bot.id, id)
          // A replaced login cannot complete the old RPC. Keep the evidence of
          // acceptance and release the slot without offering a duplicate send.
          const active = activeHermesSends.get(id)
          if (active?.bot.id === bot.id) {
            // The final stream event can settle the visible row before the RPC resolves.
            const { delivery, error } = get().messages[bot.id]?.find(row => row.id === active.message.id) ?? active.message
            if (delivery === 'sending' || delivery === 'accepted' || error === SEND_STILL_PENDING_TEXT) {
              const notice = delivery === 'accepted' ? HERMES_STREAM_OVERFLOW_TEXT : HERMES_SUBMIT_UNCONFIRMED_TEXT
              active.message = { ...active.message, delivery: 'no-reply', error: notice }
              updateMessage(bot.id, active.message.id, { delivery: 'no-reply', error: notice })
            }
            active.finish()
          }
        }
      }
    }
    if (affectedBotIds.size > 0) {
      useHermesSessionActivity.getState().clearBots([...affectedBotIds])
    }

    for (const [key, entry] of [...hermesHistoryRequests.entries()]) {
      const parsed = safeParseKey(key)
      if ((parsed?.[1] && changed(parsed[1])) || (parsed?.[0] && affectedBotIds.has(parsed[0]))) {
        hermesHistoryRefreshes.delete(entry.request)
        hermesHistoryRequests.delete(key)
      }
    }
    for (const key of [...olderHistoryReads.keys()]) {
      const parsed = safeParseKey(key)
      if ((parsed?.[1] && changed(parsed[1])) || (parsed?.[0] && affectedBotIds.has(parsed[0]))) {
        olderHistoryReads.delete(key)
      }
    }
    for (const key of [...hermesReadWrites.keys()]) {
      const parsed = safeParseKey(key)
      if ((parsed?.[1] && changed(parsed[1])) || (parsed?.[0] && affectedBotIds.has(parsed[0]))) {
        hermesReadWrites.delete(key)
      }
    }
    for (const key of [...hermesReadAcks.keys()]) {
      const parsed = safeParseKey(key)
      if ((parsed?.[1] && changed(parsed[1])) || (parsed?.[0] && affectedBotIds.has(parsed[0]))) {
        hermesReadAcks.delete(key)
      }
    }
    // The login version changed outside this store. Notify the composer even on
    // token refresh, when there may be no other observable state change.
    const navigation = state.sessionNavigation
    if (navigation && changed(navigation.accountId) && !navigation.ownsView()) {
      set(current => current.sessionNavigation === navigation ? { sessionNavigation: undefined } : current)
    }
    if (recovery) return
    for (const [accountId, burst] of [...hermesBursts.entries()]) {
      if (changed(accountId)) {
        burst.cancel(true)
        hermesBursts.delete(accountId)
      }
    }

    set(current => {
      let nextDeleted = current.deletedHermesSessions
      for (const accId of current.deletedHermesSessions.keys()) {
        if (changed(accId)) {
          if (nextDeleted === current.deletedHermesSessions) nextDeleted = new Map(current.deletedHermesSessions)
          ;(nextDeleted as Map<string, ReadonlySet<string>>).delete(accId)
        }
      }
      // IDs can be reused on a different gateway. Keep visible text until
      // refresh, but never let the old turn protect it over a new login.
      let messages = current.messages
      let inactiveInterrupted = current.inactiveInterrupted
      for (const [scope, pair] of Object.entries(inactiveInterrupted)) {
        if (pair[0] && changed(pair[0].accountId)) inactiveInterrupted = dropInterrupted(inactiveInterrupted, scope)
      }
      for (const id of Object.keys(messages)) {
        const rows = messages[id]
        if (!rows?.some(row => (row.hermesInterrupted || row.hermesSettledPartial) && changed(row.accountId))) continue
        if (messages === current.messages) messages = { ...messages }
        messages[id] = rows.map(row => {
          if ((!row.hermesInterrupted && !row.hermesSettledPartial) || !changed(row.accountId)) return row
          return row.hermesInterrupted
            ? { ...row, delivery: 'sent', error: undefined, hermesInterrupted: undefined, hermesSettledPartial: undefined }
            : { ...row, hermesSettledPartial: undefined }
        })
      }
      const aroundPatch = affectedBotIds.size ? omitAroundAndDescendant(current, affectedBotIds) : {}
      let nextCreating = current.creatingHermesSessions
      for (const bot of affectedBots) {
        if (changed(bot.activeAccountId) && nextCreating[bot.id]) nextCreating = omitKey(nextCreating, bot.id)
      }
      let nextErrors = current.hermesSessionErrors
      let nextQueueHeld = current.hermesQueueHeld
      for (const botId of affectedBotIds) {
        if (botId in nextErrors) nextErrors = omitKey(nextErrors, botId)
        if (botId in nextQueueHeld) nextQueueHeld = omitKey(nextQueueHeld, botId)
      }
      const clearActiveDocument = Boolean(current.activeDocument && changed(current.activeDocument.accountId))
      if (
        messages === current.messages && inactiveInterrupted === current.inactiveInterrupted &&
        nextDeleted === current.deletedHermesSessions &&
        Object.keys(aroundPatch).length === 0 &&
        nextCreating === current.creatingHermesSessions &&
        nextErrors === current.hermesSessionErrors &&
        nextQueueHeld === current.hermesQueueHeld &&
        !clearActiveDocument
      ) {
        return current
      }
      return {
        messages, inactiveInterrupted,
        ...(nextDeleted !== current.deletedHermesSessions ? { deletedHermesSessions: nextDeleted } : {}),
        ...aroundPatch,
        ...(nextCreating !== current.creatingHermesSessions ? { creatingHermesSessions: nextCreating } : {}),
        ...(nextErrors !== current.hermesSessionErrors ? { hermesSessionErrors: nextErrors } : {}),
        ...(nextQueueHeld !== current.hermesQueueHeld ? { hermesQueueHeld: nextQueueHeld } : {}),
        ...(clearActiveDocument ? { activeDocument: null } : {})
      }
    })
  })

  return {
    bumpSelectedBotView,
    watchSelectedBot,
    reconcileDraftQuote,
    updateMessage,
    patchBot,
    sessionSelections,
    aroundViewRequests,
    latestDescendantRequests,
    omitAroundAndDescendant,
    clearAroundAndDescendantForAccount,
    markSessionSelection,
    isCurrentSession,
    hermesHistoryRequests,
    hermesHistoryRefreshes,
    latestHermesHistoryRead,
    nextHistoryReadSequence: () => ++hermesHistoryReadSequence,
    hermesReadWrites,
    hermesReadAcks,
    writeRead,
    hermesHistoryKey,
    finishHermesHistoryRead,
    transcriptTransitions,
    finalizedReplies,
    accountGenerations,
    accountConnections,
    withRemoval,
    getRemovingBot: () => removingBot,
    setRemovingBot: (id?: string) => { removingBot = id },
    accountCleanup,
    bumpWorkspaceGeneration: () => { workspaceGeneration = Symbol() },
    getCredentialCleanup: () => credentialCleanup,
    setCredentialCleanup: (work?: Promise<void>) => { credentialCleanup = work },
    invalidateAccount,
    watchAccount,
    sendQueues,
    wakeQueue,
    activeHermesSends,
    hermesOutbox,
    hermesQueuedAt,
    hermesSteerPacing,
    hermesSessionCache,
    hermesHistoryCursors,
    olderHistoryReads,
    previewDiscovery,
    sidebarSessionWatermarks,
    pendingSidebarWatermarks,
    hermesBursts,
    historyOverlaps,
    hermesCacheKey,
    recordHistoryOffset,
    cacheHermesTranscript,
    seedRehydratedCache,
    getCachedHermesMessages,
    dropHermesSessionCache,
    sameHermesTarget,
    profileIsMissing,
    accountOnlyInMissingProfiles,
    queuedSelection,
    orderQueuedRows,
    moveNext,
    pendingApproval,
    waitingForApproval,
    rememberFailures,
    restoreHermesOutbox,
    moveDraft,
    adoptHermesSession,
    applyAccountLive,
    applySettleAccountBusy,
    clearedTurn,
    clearedSession,
    withIncomingReply,
    setFreshSession,
    selectDiscoveredSession,
    commitHistory,
    ensureAccountLive,
    settleAccountBusy,
    setHermesSessionError,
    setChatActionError,
    setChatActionNotice,
    setForceStopOffer,
    patchAccount,
    cleanupAccount,
    attempts,
    resetRuntimeRegistries,
    finalizeOutboxSend: (send: HermesSend) => finalizeOutboxSend(set, get, { hermesOutbox, hermesQueuedAt }, send),
    cancelHermesSendsForAccount: (botId: string, accountId: string) => {
      const prefix = `${accountId}\0`
      for (const key of hermesSteerPacing.keys()) {
        if (key.startsWith(prefix)) hermesSteerPacing.delete(key)
      }
      cancelHermesSendsForAccount({ hermesBursts, sendQueues, activeHermesSends, hermesQueuedAt, hermesOutbox, wakeQueue, updateMessage }, botId, accountId)
    },
    cancelHermesSendsForSession: (accountId: string, sessionId: string) => {
      hermesSteerPacing.delete(`${accountId}\0${sessionId}`)
      cancelHermesSendsForSession({ hermesBursts, sendQueues, activeHermesSends, hermesOutbox, hermesQueuedAt, wakeQueue }, accountId, sessionId)
    }
  }
}

export type BotStoreRuntime = ReturnType<typeof createBotStoreRuntime>
