import type { HermesContextUsage, HermesSessionDetails, HermesTodoItem } from '@shared/ipc'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { shallow } from 'zustand/shallow'
import { getBridge } from '@/lib/bridge'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion, onHermesLoginChange } from './hermesLogin'
import { hermesModelTargetKey } from './prefsStore'
import { createAuxPersistStorage, safeParseKey, trimRecordOldest } from './safeAuxStorage'

interface State {
  sessions: Record<string, HermesSessionDetails>
  observe: (accountId: string, sessionId: string, details: HermesSessionDetails) => void
}

const performanceMetrics = ['tokensPerSecond', 'cacheHitPercent', 'averageLatencySeconds', 'apiCalls'] as const

const detailsStorage = createAuxPersistStorage<{ sessions: Record<string, HermesSessionDetails> }>({
  debounceMs: 300,
  *evict(state) {
    const count = Object.keys(state.sessions).length
    yield { sessions: trimRecordOldest(state.sessions, Math.floor(count / 2)) }
    yield { sessions: trimRecordOldest(state.sessions, 8) }
    yield { sessions: {} }
  }
})

function sameTodos(a?: HermesTodoItem[], b?: HermesTodoItem[]): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.id !== b[i]!.id || a[i]!.content !== b[i]!.content || a[i]!.status !== b[i]!.status) return false
  }
  return true
}

export const useHermesSessionDetails = create<State>()(persist((set, get) => ({
  sessions: {},
  observe: (accountId, sessionId, details) => {
    const { sessions: cached } = get()
    const key = hermesModelTargetKey(accountId, sessionId)
    const previous = cached[key]
    const compacted = details.compaction && !shallow(previous?.compaction, details.compaction)
    const usage = details.usage ?? (compacted ? undefined : previous?.usage)
    const totals = details.totals ?? previous?.totals
    let performance = previous?.performance
    if (details.performance) {
      const next = { ...performance }
      for (const metric of performanceMetrics) {
        const value = details.performance[metric]
        if (value !== undefined) next[metric] = value
      }
      if (Object.keys(next).length) performance = next
    }
    const compressionCount = details.compressionCount ?? previous?.compressionCount
    const compaction = details.compaction ?? previous?.compaction
    const sendTiming = details.sendTiming ?? previous?.sendTiming
    const title = details.title ?? previous?.title
    const cwd = details.cwd ?? previous?.cwd
    const todos = details.todos !== undefined ? details.todos : previous?.todos
    const todoRevision = details.todoRevision ?? previous?.todoRevision
    const queueHeld = details.queueHeld !== undefined ? details.queueHeld : previous?.queueHeld
    const sessionUpdated = details.sessionUpdated ?? previous?.sessionUpdated
    if (shallow(previous?.usage, usage) && shallow(previous?.totals, totals) &&
        shallow(previous?.performance, performance) && previous?.compressionCount === compressionCount &&
        shallow(previous?.compaction, compaction) && previous?.sendTiming === sendTiming &&
        previous?.title === title && previous?.cwd === cwd &&
        sameTodos(previous?.todos, todos) && previous?.todoRevision === todoRevision &&
        previous?.queueHeld === queueHeld && shallow(previous?.sessionUpdated, sessionUpdated)) return
    const sessions = { ...cached }
    delete sessions[key]
    sessions[key] = {
      usage,
      totals,
      performance,
      compressionCount,
      compaction,
      sendTiming,
      ...(title !== undefined ? { title } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(todos !== undefined ? { todos } : {}),
      ...(todoRevision !== undefined ? { todoRevision } : {}),
      ...(queueHeld !== undefined ? { queueHeld } : {}),
      ...(sessionUpdated !== undefined ? { sessionUpdated } : {})
    }
    const keys = Object.keys(sessions)
    if (keys.length > 64) delete sessions[keys[0]!]
    set({ sessions })
  }
}), {
  name: 'hermes-session-details-v1',
  storage: detailsStorage,
  partialize: state => ({ sessions: state.sessions }),
  // Old cached readings predate login isolation and cannot be attributed to a login.
  version: 1,
  migrate: () => ({ sessions: {} })
}))

// When each account+session last completed a successful read; lets a caller that only needs a fresh-enough
// reading (the overview tab reopening) skip the round trip instead of re-querying on every tab switch.
const contextReadAt = new Map<string, { version: number; at: number }>()

export const CONTEXT_READ_FRESH_MS = 15_000

onHermesLoginChange(changed => {
  useHermesSessionDetails.setState(state => {
    const previous = Object.entries(state.sessions)
    const sessions = previous.filter(([key]) => {
      const parsed = safeParseKey(key)
      return parsed ? !changed(parsed[0] ?? '') : false
    })
    return sessions.length === previous.length ? state : { sessions: Object.fromEntries(sessions) }
  })
  for (const key of [...contextReadAt.keys()]) {
    const parsed = safeParseKey(key)
    if (!parsed || changed(parsed[0] ?? '')) contextReadAt.delete(key)
  }
  detailsStorage.flush()
})

function reconcileSnapshot(snapshot: HermesSessionDetails, before: HermesSessionDetails | undefined,
  latest: HermesSessionDetails | undefined): HermesSessionDetails {
  if (!latest || before === latest) return snapshot

  // A compaction can invalidate the old usage even when neither entry has a reading.
  const sameContext = shallow(before?.usage, latest.usage) && shallow(before?.compaction, latest.compaction)
  const performance = { ...snapshot.performance }
  for (const metric of performanceMetrics) {
    if (before?.performance?.[metric] !== latest.performance?.[metric]) delete performance[metric]
  }

  return {
    usage: sameContext ? snapshot.usage : undefined,
    compaction: sameContext ? snapshot.compaction : undefined,
    totals: shallow(before?.totals, latest.totals) ? snapshot.totals : undefined,
    compressionCount: before?.compressionCount === latest.compressionCount ? snapshot.compressionCount : undefined,
    sendTiming: before?.sendTiming === latest.sendTiming ? snapshot.sendTiming : undefined,
    title: before?.title === latest.title ? snapshot.title : undefined,
    cwd: before?.cwd === latest.cwd ? snapshot.cwd : undefined,
    todos: sameTodos(before?.todos, latest.todos) ? snapshot.todos : undefined,
    todoRevision: before?.todoRevision === latest.todoRevision ? snapshot.todoRevision : undefined,
    queueHeld: before?.queueHeld === latest.queueHeld ? snapshot.queueHeld : undefined,
    sessionUpdated: shallow(before?.sessionUpdated, latest.sessionUpdated) ? snapshot.sessionUpdated : undefined,
    performance: Object.keys(performance).length ? performance : undefined
  }
}

const contextReads = new Map<string, { version: number; read: Promise<HermesSessionDetails | undefined> }>()

export function refreshHermesSessionDetails(accountId: string, sessionId: string,
  options: { maxAgeMs?: number } = {}): Promise<HermesSessionDetails | undefined> {
  const key = hermesModelTargetKey(accountId, sessionId)
  const version = hermesLoginVersion(accountId)
  const pending = contextReads.get(key)
  if (pending?.version === version) return pending.read

  const maxAgeMs = options.maxAgeMs ?? 0
  if (maxAgeMs > 0) {
    const cached = useHermesSessionDetails.getState().sessions[key]
    const stamp = contextReadAt.get(key)
    if (cached && stamp?.version === version && Date.now() - stamp.at < maxAgeMs) return Promise.resolve(cached)
  }

  const read = (async () => {
    const before = useHermesSessionDetails.getState().sessions[key]
    const result = await getBridge()?.hermes?.rpc({ accountId, sessionId, op: 'sessionContext' }).catch(error => {
      if (hermesLoginVersion(accountId) === version) throw error
    })
    if (hermesLoginVersion(accountId) !== version) return undefined
    if (!result?.ok) throw new Error(result?.message ? localizeText(result.message) : t('暂时无法连接 Hermes 网关'))
    const current = useHermesSessionDetails.getState()
    const details = reconcileSnapshot(result.data as HermesSessionDetails, before, current.sessions[key])
    current.observe(accountId, sessionId, details)
    contextReadAt.set(key, { version, at: Date.now() })
    return useHermesSessionDetails.getState().sessions[key]
  })().finally(() => {
    if (contextReads.get(key)?.version === version) contextReads.delete(key)
  })

  contextReads.set(key, { version, read })
  return read
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
export const formatHermesTokens = (count: number) => compact.format(count)

export function describeHermesContext(usage: HermesContextUsage): string {
  const remaining = Math.max(0, usage.limit - usage.used)
  const vars = {
    used: formatHermesTokens(usage.used),
    limit: formatHermesTokens(usage.limit),
    remaining: formatHermesTokens(remaining)
  }
  return usage.estimated
    ? t('约 {used} / {limit} tokens · 剩余 {remaining}', vars)
    : t('{used} / {limit} tokens · 剩余 {remaining}', vars)
}
