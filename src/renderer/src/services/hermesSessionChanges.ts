import type { HermesMainEvent } from '@shared/ipc'
import { isBotForeground } from '@/lib/selectors'
import type { HermesBotState } from '@/store/botStore'
import { withDeadline } from '@/store/delivery'
import { onHermesLoginChange } from '@/store/hermesLogin'
import { hermesStatusSessionId } from '@/store/hermesSessionActivity'
import type { Bot } from '@/types'

type SessionChanges = Extract<HermesMainEvent, { type: 'sessionsChanged' }>

/**
 * A background preview read normally answers in well under two seconds. Past this cap the read is
 * abandoned so one unreachable gateway cannot keep the rest of the sidebar from refreshing; the
 * abandoned request drops its own result through the staleness guards in `refreshHermesChat`.
 */
export const HERMES_PREVIEW_DEADLINE_MS = 8_000
export const HERMES_FOREGROUND_RECENT_SYNC_MS = 15_000
export const HERMES_FOREGROUND_FOCUS_COOLDOWN_MS = 15_000
export const HERMES_FOREGROUND_URGENT_FOCUS_COOLDOWN_MS = 1_000
export const HERMES_FOREGROUND_ONLINE_COOLDOWN_MS = 3_000
export const HERMES_FOREGROUND_ERROR_RETRY_MS = 8_000

const pushFreshness = 10 * 60_000
// Guard against circular ESM init when hermesSessionChanges is imported before botStore -> selectors -> sidebarBotActivity -> botStore.
var lastPushMap: Map<string, number> | undefined
var sessionChangeListenerSet: Set<(accountIds: readonly string[], sessionIds?: readonly string[]) => void> | undefined
var deferredTypingRefreshMap: Map<string, { accountId: string; sessionIds: Set<string> | undefined }> | undefined

function getLastPush() {
  return (lastPushMap ??= new Map())
}

function getSessionChangeListeners() {
  return (sessionChangeListenerSet ??= new Set())
}

function getDeferredTypingRefreshes() {
  return (deferredTypingRefreshMap ??= new Map())
}

onHermesLoginChange(changed => {
  const push = getLastPush()
  for (const id of [...push.keys()]) {
    if (changed(id)) push.delete(id)
  }
  const deferred = getDeferredTypingRefreshes()
  for (const [botId, entry] of [...deferred.entries()]) {
    if (changed(entry.accountId)) deferred.delete(botId)
  }
})

function recordDeferredTypingRefresh(botId: string, accountId: string, sessionIds?: ReadonlySet<string>) {
  const deferred = getDeferredTypingRefreshes()
  const existing = deferred.get(botId)
  if (!existing || existing.accountId !== accountId) {
    deferred.set(botId, {
      accountId,
      sessionIds: sessionIds ? new Set(sessionIds) : undefined
    })
    return
  }
  if (!existing.sessionIds || !sessionIds) {
    existing.sessionIds = undefined
    return
  }
  for (const sessionId of sessionIds) existing.sessionIds.add(sessionId)
}

export function clearDeferredHermesSessionRefresh(botId: string): void {
  getDeferredTypingRefreshes().delete(botId)
}

export function consumeDeferredHermesSessionRefresh(botId: string, accountId: string, sessionId?: string): boolean {
  const deferred = getDeferredTypingRefreshes()
  const entry = deferred.get(botId)
  if (!entry) return false
  if (entry.accountId !== accountId) {
    deferred.delete(botId)
    return false
  }
  if (!entry.sessionIds) {
    deferred.delete(botId)
    return true
  }
  if (!sessionId || !entry.sessionIds.has(sessionId)) return false
  deferred.delete(botId)
  return true
}

export function onHermesSessionsChanged(
  listener: (accountIds: readonly string[], sessionIds?: readonly string[]) => void
): () => void {
  const listeners = getSessionChangeListeners()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyHermesSessionMutated(accountId: string, sessionId?: string): void {
  if (!accountId) return
  const sessionIds = sessionId ? [sessionId] : undefined
  for (const listener of getSessionChangeListeners()) {
    try {
      listener([accountId], sessionIds)
    } catch {
      // Keep local mutation fan-out isolated from cache observers.
    }
  }
}

export function hermesHistoryPollInterval(accountId: string, background: boolean, now = Date.now()) {
  const observed = getLastPush().get(accountId)
  const recent = observed !== undefined && now >= observed && now - observed < pushFreshness
  return background ? (recent ? 120_000 : 30_000) : (recent ? 60_000 : 15_000)
}

export function shouldSkipForegroundAutoRefresh(params: {
  hasSessionId: boolean
  hasMessages: boolean
  behindPreview: boolean
  lastHistoryReadAt?: number
  now?: number
  freshWindowMs?: number
}): boolean {
  if (!params.hasSessionId || !params.hasMessages || params.behindPreview) return false
  const readAt = params.lastHistoryReadAt
  if (typeof readAt !== 'number' || !Number.isFinite(readAt)) return false
  const now = params.now ?? Date.now()
  const windowMs = params.freshWindowMs ?? HERMES_FOREGROUND_RECENT_SYNC_MS
  return now >= readAt && now - readAt < windowMs
}

export type ForegroundRefreshReason = 'poll' | 'mount' | 'focus' | 'visible' | 'online'

export function decideForegroundAutoRefresh(params: {
  reason: ForegroundRefreshReason
  accountId: string
  targetKey: string
  hasSessionId: boolean
  hasMessages: boolean
  behindPreview: boolean
  hasSyncError?: boolean
  lastHistoryReadAt?: number
  lastAutoRefresh?: { key: string; at: number }
  now?: number
}): { shouldRefresh: boolean; nextLastAutoRefresh?: { key: string; at: number } } {
  const now = params.now ?? Date.now()
  const sameTargetLastAt = params.lastAutoRefresh?.key === params.targetKey ? params.lastAutoRefresh.at : -Infinity
  if (params.reason === 'online') {
    if (now - sameTargetLastAt < HERMES_FOREGROUND_ONLINE_COOLDOWN_MS) return { shouldRefresh: false }
    return { shouldRefresh: true, nextLastAutoRefresh: { key: params.targetKey, at: now } }
  }
  if (params.reason === 'visible') {
    if (now - sameTargetLastAt < HERMES_FOREGROUND_URGENT_FOCUS_COOLDOWN_MS) return { shouldRefresh: false }
    return { shouldRefresh: true, nextLastAutoRefresh: { key: params.targetKey, at: now } }
  }
  if (params.reason === 'mount' || params.reason === 'focus') {
    const skipFresh = !params.hasSyncError && shouldSkipForegroundAutoRefresh({
      hasSessionId: params.hasSessionId,
      hasMessages: params.hasMessages,
      behindPreview: params.behindPreview,
      lastHistoryReadAt: params.lastHistoryReadAt,
      now
    })
    if (skipFresh) {
      const nextAt = typeof params.lastHistoryReadAt === 'number'
        ? Math.max(sameTargetLastAt, params.lastHistoryReadAt)
        : sameTargetLastAt
      return {
        shouldRefresh: false,
        ...(Number.isFinite(nextAt) ? { nextLastAutoRefresh: { key: params.targetKey, at: nextAt } } : {})
      }
    }
    if (params.reason === 'focus') {
      const urgent = !params.hasSessionId || !params.hasMessages || params.behindPreview || Boolean(params.hasSyncError)
      const cooldown = urgent ? HERMES_FOREGROUND_URGENT_FOCUS_COOLDOWN_MS : HERMES_FOREGROUND_FOCUS_COOLDOWN_MS
      if (now - sameTargetLastAt < cooldown) return { shouldRefresh: false }
    }
    return { shouldRefresh: true, nextLastAutoRefresh: { key: params.targetKey, at: now } }
  }
  const interval = params.hasSyncError
    ? HERMES_FOREGROUND_ERROR_RETRY_MS
    : hermesHistoryPollInterval(params.accountId, false, now)
  const latestSync = params.hasSyncError
    ? sameTargetLastAt
    : Math.max(sameTargetLastAt, params.lastHistoryReadAt ?? -Infinity)
  if (now - latestSync < interval) return { shouldRefresh: false }
  return { shouldRefresh: true, nextLastAutoRefresh: { key: params.targetKey, at: now } }
}

export function clearHermesHistoryPush(accountIds: string[]) {
  const push = getLastPush()
  if (accountIds.includes('*')) push.clear()
  else for (const id of accountIds) push.delete(id)
}

type RefreshState = Pick<HermesBotState, 'accounts' | 'bots' | 'selectedBotId' | 'settingsOpen' | 'typing' | 'refreshHermesChat'> &
  Partial<Pick<HermesBotState, 'selectedGroupChat'>>
type PendingRefresh = {
  accountIds: Set<string>
  sessionIds: Set<string> | undefined
}

export function createHermesSessionChanges(getState: () => RefreshState) {
  const pending = new Map<string, PendingRefresh>()
  const refreshing = new Set<string>()
  const ownedDeferred = new Set<string>()
  let disposed = false
  const stopLoginWatch = onHermesLoginChange(changed => {
    for (const [owner, entry] of [...pending.entries()]) {
      if (changed(owner)) {
        pending.delete(owner)
        continue
      }
      for (const accountId of [...entry.accountIds]) {
        if (changed(accountId)) entry.accountIds.delete(accountId)
      }
      if (entry.accountIds.size === 0) pending.delete(owner)
    }
  })

  function matchesTarget(bot: Bot, state: RefreshState, owner: string, change: PendingRefresh): boolean {
    const status = state.accounts[bot.activeAccountId]?.status
    if (bot.platformId !== 'hermes' || bot.hermesFace?.group !== owner || !change.accountIds.has(bot.activeAccountId) ||
        !status || status === 'offline' || status === 'error' ||
        bot.activeSessionId?.startsWith('draft_') || (!bot.activeSessionId && bot.hermesSessionKey)) return false
    if (!change.sessionIds) return true
    const sessionId = hermesStatusSessionId(bot)
    return !!sessionId && change.sessionIds.has(sessionId)
  }

  function includesBot(bot: Bot, state: RefreshState, owner: string, change: PendingRefresh): boolean {
    if (!matchesTarget(bot, state, owner, change)) return false
    if (state.typing[bot.id]) {
      ownedDeferred.add(bot.id)
      recordDeferredTypingRefresh(bot.id, bot.activeAccountId, change.sessionIds)
      return false
    }
    return true
  }

  async function refresh(owner: string) {
    refreshing.add(owner)
    try {
      while (!disposed) {
        const change = pending.get(owner)
        if (!change) break
        pending.delete(owner)
        const snapshot = getState()
        const ids = snapshot.bots.filter(bot => includesBot(bot, snapshot, owner, change)).map(bot => bot.id)
        ids.sort((a, b) => Number(isBotForeground(snapshot, b)) - Number(isBotForeground(snapshot, a)))
        for (let i = 0; i < ids.length && !disposed; i += 2) {
          await Promise.all(ids.slice(i, i + 2).map(async id => {
            const state = getState()
            const bot = state.bots.find(candidate => candidate.id === id)
            if (!bot || !includesBot(bot, state, owner, change)) return
            const preview = !isBotForeground(state, id)
            await withDeadline(state.refreshHermesChat(id, preview, true), HERMES_PREVIEW_DEADLINE_MS)
              .catch(() => undefined)
          }))
        }
      }
    } finally {
      refreshing.delete(owner)
    }
  }

  return {
    observe(event: SessionChanges) {
      if (disposed) return
      const now = Date.now()
      const owner = event.accountId
      const change: PendingRefresh = {
        accountIds: new Set(event.accountIds),
        sessionIds: event.sessionIds ? new Set(event.sessionIds) : undefined
      }
      const snapshot = getState()
      const skippedTypingAccounts = new Set<string>()
      const matchedAccounts = new Set<string>()
      for (const bot of snapshot.bots) {
        if (!matchesTarget(bot, snapshot, owner, change)) continue
        matchedAccounts.add(bot.activeAccountId)
        if (snapshot.typing[bot.id]) {
          skippedTypingAccounts.add(bot.activeAccountId)
          ownedDeferred.add(bot.id)
          recordDeferredTypingRefresh(bot.id, bot.activeAccountId, change.sessionIds)
        }
      }
      const push = getLastPush()
      for (const id of event.accountIds) {
        if (!skippedTypingAccounts.has(id) && (!change.sessionIds || matchedAccounts.has(id))) {
          push.set(id, now)
        }
      }
      for (const listener of getSessionChangeListeners()) {
        try {
          listener(event.accountIds, event.sessionIds)
        } catch {
          // Keep push fan-out isolated from cache observers.
        }
      }
      const previous = pending.get(owner)
      const accountIds = new Set([...(previous?.accountIds ?? []), ...event.accountIds])
      const sessionIds = event.sessionIds && (!previous || previous.sessionIds)
        ? new Set([...(previous?.sessionIds ?? []), ...event.sessionIds])
        : undefined
      pending.set(owner, { accountIds, sessionIds })
      if (!refreshing.has(owner)) void refresh(owner)
    },
    dispose() {
      disposed = true
      stopLoginWatch()
      pending.clear()
      getLastPush().clear()
      const deferred = getDeferredTypingRefreshes()
      for (const botId of ownedDeferred) deferred.delete(botId)
      ownedDeferred.clear()
    }
  }
}
