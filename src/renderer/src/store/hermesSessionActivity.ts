import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { HERMES_COMPRESSION_TIMEOUT_MS, type HermesLiveSessionStatus } from '@shared/ipc'
import type { Bot } from '@/types'
import { onHermesLoginChange } from './hermesLogin'
import { createAuxPersistStorage, safeParseKey, trimRecordOldest } from './safeAuxStorage'

export function hermesStatusSessionId(bot: Bot) {
  const id = bot.activeSessionId ?? (!bot.hermesSessionKey ? bot.hermesPreview?.sessionId : undefined)
  return id?.startsWith('draft_') ? undefined : id
}

interface HistoryRead {
  at: number
  elapsedMs: number
}

interface State {
  historyReads: Record<string, HistoryRead>
  discoveringBots: Record<string, number>
  discoveredEmpty: Record<string, true>
  loadingHistory: Record<string, number>
  foregroundSyncing: Record<string, number>
  manualCompressions: Record<string, true>
  pendingCompressions: Record<string, number>
  // Keep the last confirmed turn for send/approval guards, independently of its display freshness.
  gatewayStopTargets: Record<string, string>
  gatewayTurns: Record<string, 'working' | 'waiting'>
  gatewayReadFailures: Record<string, 1 | 2>
  // Only a cached working turn needs a fresh check before it can be shown as working again.
  gatewayPendingChecks: Record<string, true>
  turnCompletions: Record<string, { at: number }>
  relayClockTick: number
  bumpRelayClockTick: () => void
  recheckGatewayTurn: (key: string) => void
  observeGatewayTurn: (key: string, status?: HermesLiveSessionStatus | 'read-failed', stopTarget?: string) => void
  completeGatewayTurn: (key: string) => void
  recordHistoryRead: (key: string, started: number, at?: number) => void
  clearHistoryReads: (accountId?: string, sessionId?: string) => void
  clearAccount: (accountId: string, botIds?: readonly string[]) => void
  clearBots: (botIds: readonly string[]) => void
  reset: () => void
  beginDiscovery: (botId: string) => void
  endDiscovery: (botId: string) => void
  markDiscoveredEmpty: (botId: string, empty: boolean) => void
  beginHistoryLoad: (key: string) => void
  endHistoryLoad: (key: string) => void
  beginForegroundSync: (key: string) => void
  endForegroundSync: (key: string) => void
  observeCompressionPhase: (key: string, compressing: boolean) => void
  beginCompression: (key: string) => boolean
  finishCompression: (key: string) => void
}

function isRecentCompression(startedAt: number | undefined) {
  const elapsed = typeof startedAt === 'number' ? Date.now() - startedAt : Infinity
  return elapsed >= 0 && elapsed < HERMES_COMPRESSION_TIMEOUT_MS
}

export function presentedGatewayTurn(state: State, key: string) {
  const turn = state.gatewayTurns[key]
  return state.gatewayReadFailures[key] === 2 || (turn === 'working' && state.gatewayPendingChecks[key])
    ? 'unconfirmed' : turn
}

export type PresentedGatewayTurn = ReturnType<typeof presentedGatewayTurn>

export function isHermesSessionCompressing(state: State, key: string, turn: PresentedGatewayTurn = state.gatewayTurns[key]) {
  return Boolean(state.manualCompressions[key] || turn === 'working' && isRecentCompression(state.pendingCompressions[key]))
}

function withoutKey<T>(record: Record<string, T>, key: string) {
  if (record[key] === undefined) return record
  const { [key]: _removed, ...remaining } = record
  return remaining
}

function clearGatewayFreshness(state: State, key: string) {
  return {
    gatewayReadFailures: withoutKey(state.gatewayReadFailures, key),
    gatewayPendingChecks: withoutKey(state.gatewayPendingChecks, key)
  }
}

function adjustCount(map: Record<string, number>, key: string, delta: 1 | -1): Record<string, number> | undefined {
  const current = map[key] ?? 0
  const nextCount = current + delta
  if (nextCount <= 0) {
    if (!current) return undefined
    const next = { ...map }
    delete next[key]
    return next
  }
  return { ...map, [key]: nextCount }
}

const activityStorage = createAuxPersistStorage<{ pendingCompressions: Record<string, number> }>({
  debounceMs: 300,
  *evict(state) {
    const active = Object.fromEntries(
      Object.entries(state.pendingCompressions).filter(([, startedAt]) => isRecentCompression(startedAt))
    )
    yield { pendingCompressions: active }
    yield { pendingCompressions: trimRecordOldest(active, 4) }
    yield { pendingCompressions: {} }
  }
})

export const useHermesSessionActivity = create<State>()(persist((set, get) => ({
  historyReads: {},
  discoveringBots: {},
  discoveredEmpty: {},
  loadingHistory: {},
  foregroundSyncing: {},
  manualCompressions: {},
  pendingCompressions: {},
  gatewayStopTargets: {},
  gatewayTurns: {},
  gatewayReadFailures: {},
  gatewayPendingChecks: {},
  turnCompletions: {},
  relayClockTick: 0,
  bumpRelayClockTick: () => set(state => ({ relayClockTick: state.relayClockTick + 1 })),
  recheckGatewayTurn: key => set(state => {
    if (state.gatewayTurns[key] !== 'working' || state.gatewayPendingChecks[key]) return state
    return { gatewayPendingChecks: { ...state.gatewayPendingChecks, [key]: true } }
  }),
  observeGatewayTurn: (key, status, stopTarget) => set(state => {
    if (status === 'read-failed') {
      const failures = state.gatewayReadFailures[key]
      if (!state.gatewayTurns[key] || failures === 2) return state
      return { gatewayReadFailures: { ...state.gatewayReadFailures, [key]: failures ? 2 : 1 } }
    }
    const freshness = clearGatewayFreshness(state, key)
    const next = status === 'working' || status === 'waiting' ? status : undefined
    const startedAt = state.pendingCompressions[key]
    const forgetCompression = startedAt !== undefined && !state.manualCompressions[key] &&
      (status === 'idle' || status === 'waiting' || !isRecentCompression(startedAt))
    const target = next ? stopTarget : undefined
    if (state.gatewayTurns[key] === next && state.gatewayStopTargets[key] === target && !forgetCompression) {
      return freshness.gatewayReadFailures === state.gatewayReadFailures && freshness.gatewayPendingChecks === state.gatewayPendingChecks
        ? state : freshness
    }
    const gatewayStopTargets = { ...state.gatewayStopTargets }
    if (target) gatewayStopTargets[key] = target
    else delete gatewayStopTargets[key]
    const gatewayTurns = { ...state.gatewayTurns }
    if (next) gatewayTurns[key] = next
    else delete gatewayTurns[key]
    if (!forgetCompression) return { ...freshness, gatewayTurns, gatewayStopTargets }
    const { [key]: _finished, ...pendingCompressions } = state.pendingCompressions
    return { ...freshness, gatewayTurns, gatewayStopTargets, pendingCompressions }
  }),
  completeGatewayTurn: key => set(state => {
    const freshness = clearGatewayFreshness(state, key)
    const gatewayTurns = { ...state.gatewayTurns }
    const turnCompletions = { ...state.turnCompletions }
    delete gatewayTurns[key]
    const { [key]: _stopTarget, ...gatewayStopTargets } = state.gatewayStopTargets
    delete turnCompletions[key]
    turnCompletions[key] = { at: Date.now() }
    const keys = Object.keys(turnCompletions)
    if (keys.length > 64) delete turnCompletions[keys[0]!]
    if (state.manualCompressions[key] || state.pendingCompressions[key] === undefined) return { ...freshness, gatewayTurns, gatewayStopTargets, turnCompletions }
    const { [key]: _finished, ...pendingCompressions } = state.pendingCompressions
    return { ...freshness, gatewayTurns, gatewayStopTargets, turnCompletions, pendingCompressions }
  }),
  recordHistoryRead: (key, started, at) => set(state => {
    const historyReads = { ...state.historyReads }
    delete historyReads[key]
    historyReads[key] = { at: at ?? Date.now(), elapsedMs: Math.max(0, Math.round(performance.now() - started)) }
    const keys = Object.keys(historyReads)
    if (keys.length > 64) delete historyReads[keys[0]!]
    return { historyReads }
  }),
  clearHistoryReads: (accountId, sessionId) => set(state => {
    if (!accountId) {
      return Object.keys(state.historyReads).length ? { historyReads: {} } : state
    }
    let changed = false
    const historyReads: Record<string, HistoryRead> = {}
    for (const [key, value] of Object.entries(state.historyReads)) {
      const parsed = safeParseKey(key)
      const matches = !parsed || (parsed[0] === accountId && (!sessionId || parsed[1] === sessionId))
      if (matches) changed = true
      else historyReads[key] = value
    }
    return changed ? { historyReads } : state
  }),
  clearAccount: (accountId, botIds) => {
    set(state => filterActivityByPredicate(state, id => id === accountId, botIds ? new Set(botIds) : undefined))
    activityStorage.flush()
  },
  clearBots: (botIds) => {
    if (!botIds.length) return
    const botSet = new Set(botIds)
    set(state => {
      const discoveringBots = omitMatchingKeys(state.discoveringBots, id => botSet.has(id))
      const discoveredEmpty = omitMatchingKeys(state.discoveredEmpty, id => botSet.has(id))
      if (discoveringBots === state.discoveringBots && discoveredEmpty === state.discoveredEmpty) return state
      return { discoveringBots, discoveredEmpty }
    })
  },
  reset: () => {
    set({
      historyReads: {},
      discoveringBots: {},
      discoveredEmpty: {},
      loadingHistory: {},
      foregroundSyncing: {},
      manualCompressions: {},
      pendingCompressions: {},
      gatewayStopTargets: {},
      gatewayTurns: {},
      gatewayReadFailures: {},
      gatewayPendingChecks: {},
      turnCompletions: {}
    })
    activityStorage.flush()
  },
  beginDiscovery: botId => set(state => {
    const discoveringBots = adjustCount(state.discoveringBots, botId, 1)
    return discoveringBots ? { discoveringBots } : state
  }),
  endDiscovery: botId => set(state => {
    const discoveringBots = adjustCount(state.discoveringBots, botId, -1)
    return discoveringBots ? { discoveringBots } : state
  }),
  markDiscoveredEmpty: (botId, empty) => set(state => {
    if (empty) {
      if (state.discoveredEmpty[botId]) return state
      return { discoveredEmpty: { ...state.discoveredEmpty, [botId]: true } }
    }
    if (!state.discoveredEmpty[botId]) return state
    const discoveredEmpty = { ...state.discoveredEmpty }
    delete discoveredEmpty[botId]
    return { discoveredEmpty }
  }),
  beginHistoryLoad: key => set(state => {
    const loadingHistory = adjustCount(state.loadingHistory, key, 1)
    return loadingHistory ? { loadingHistory } : state
  }),
  endHistoryLoad: key => set(state => {
    const loadingHistory = adjustCount(state.loadingHistory, key, -1)
    return loadingHistory ? { loadingHistory } : state
  }),
  beginForegroundSync: key => set(state => {
    const foregroundSyncing = adjustCount(state.foregroundSyncing, key, 1)
    return foregroundSyncing ? { foregroundSyncing } : state
  }),
  endForegroundSync: key => set(state => {
    const foregroundSyncing = adjustCount(state.foregroundSyncing, key, -1)
    return foregroundSyncing ? { foregroundSyncing } : state
  }),
  observeCompressionPhase: (key, compressing) => set(state => {
    if (state.manualCompressions[key]) return state
    const previous = state.pendingCompressions[key]
    if (compressing) {
      if (isRecentCompression(previous)) return state
      return { pendingCompressions: { ...state.pendingCompressions, [key]: Date.now() } }
    }
    if (previous === undefined) return state
    const { [key]: _finished, ...pendingCompressions } = state.pendingCompressions
    return { pendingCompressions }
  }),
  beginCompression: key => {
    if (isHermesSessionCompressing(get(), key)) return false
    set(state => ({
      manualCompressions: { ...state.manualCompressions, [key]: true },
      pendingCompressions: {
        ...Object.fromEntries(Object.entries(state.pendingCompressions).filter(([, at]) => isRecentCompression(at))),
        [key]: Date.now()
      }
    }))
    return true
  },
  finishCompression: key => set(state => {
    const { [key]: _manual, ...manualCompressions } = state.manualCompressions
    const { [key]: _pending, ...pendingCompressions } = state.pendingCompressions
    return { manualCompressions, pendingCompressions }
  })
}), {
  name: 'hermes-pending-compressions-v1',
  storage: activityStorage,
  partialize: state => ({ pendingCompressions: state.pendingCompressions })
}))

function omitMatchingKeys<T>(record: Record<string, T>, shouldDrop: (key: string) => boolean): Record<string, T> {
  let dirty = false
  const next: Record<string, T> = {}
  for (const [key, value] of Object.entries(record)) {
    if (shouldDrop(key)) dirty = true
    else next[key] = value
  }
  return dirty ? next : record
}

function omitAccountScopedRecord<T>(record: Record<string, T>, matchesAccount: (accountId: string) => boolean): Record<string, T> {
  return omitMatchingKeys(record, key => {
    const parsed = safeParseKey(key)
    return !parsed || matchesAccount(parsed[0] ?? '')
  })
}

function filterActivityByPredicate(
  state: State,
  matchesAccount: (accountId: string) => boolean,
  botIds?: ReadonlySet<string>,
  clearAllBots = false
): Partial<State> | State {
  const historyReads = omitAccountScopedRecord(state.historyReads, matchesAccount)
  const loadingHistory = omitAccountScopedRecord(state.loadingHistory, matchesAccount)
  const foregroundSyncing = omitAccountScopedRecord(state.foregroundSyncing, matchesAccount)
  const manualCompressions = omitAccountScopedRecord(state.manualCompressions, matchesAccount)
  const pendingCompressions = omitAccountScopedRecord(state.pendingCompressions, matchesAccount)
  const gatewayStopTargets = omitAccountScopedRecord(state.gatewayStopTargets, matchesAccount)
  const gatewayTurns = omitAccountScopedRecord(state.gatewayTurns, matchesAccount)
  const gatewayReadFailures = omitAccountScopedRecord(state.gatewayReadFailures, matchesAccount)
  const gatewayPendingChecks = omitAccountScopedRecord(state.gatewayPendingChecks, matchesAccount)
  const turnCompletions = omitAccountScopedRecord(state.turnCompletions, matchesAccount)
  const discoveringBots = clearAllBots
    ? (Object.keys(state.discoveringBots).length ? {} : state.discoveringBots)
    : botIds
      ? omitMatchingKeys(state.discoveringBots, id => botIds.has(id))
      : state.discoveringBots
  const discoveredEmpty = clearAllBots
    ? (Object.keys(state.discoveredEmpty).length ? {} : state.discoveredEmpty)
    : botIds
      ? omitMatchingKeys(state.discoveredEmpty, id => botIds.has(id))
      : state.discoveredEmpty
  if (
    historyReads === state.historyReads &&
    loadingHistory === state.loadingHistory &&
    foregroundSyncing === state.foregroundSyncing &&
    manualCompressions === state.manualCompressions &&
    pendingCompressions === state.pendingCompressions &&
    gatewayStopTargets === state.gatewayStopTargets &&
    gatewayTurns === state.gatewayTurns &&
    gatewayReadFailures === state.gatewayReadFailures &&
    gatewayPendingChecks === state.gatewayPendingChecks &&
    turnCompletions === state.turnCompletions &&
    discoveringBots === state.discoveringBots &&
    discoveredEmpty === state.discoveredEmpty
  ) {
    return state
  }
  return {
    historyReads,
    loadingHistory,
    foregroundSyncing,
    manualCompressions,
    pendingCompressions,
    gatewayStopTargets,
    gatewayTurns,
    gatewayReadFailures,
    gatewayPendingChecks,
    turnCompletions,
    discoveringBots,
    discoveredEmpty
  }
}

onHermesLoginChange(changed => {
  const clearAllBots = changed('*')
  useHermesSessionActivity.setState(state => filterActivityByPredicate(state, changed, undefined, clearAllBots))
})
