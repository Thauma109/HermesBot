import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import type { HermesSubagentView } from '@shared/ipc'
import { isActiveHermesSubagent, terminalSubagent } from '@shared/hermesSubagents'
import { hermesModelTargetKey } from './prefsStore'
import { onHermesLoginChange } from './hermesLogin'
import { createAuxPersistStorage, safeParseKey, trimRecordOldest } from './safeAuxStorage'

export type HermesSubagentProgress = {
  requestId: string
  busy: boolean
  restored?: boolean
  count: number
  items: HermesSubagentView[]
}

type ActivityEvent = Extract<HermesTurnEvent, { type: 'activity' }>

const subagentStorage = createAuxPersistStorage<{ bySession: Record<string, HermesSubagentProgress> }>({
  debounceMs: 300,
  *evict(state) {
    const entries = Object.entries(state.bySession)
    const activeOnly = Object.fromEntries(entries.filter(([, p]) => p.busy))
    yield { bySession: activeOnly }
    yield { bySession: trimRecordOldest(activeOnly, 4) }
    yield { bySession: {} }
  }
})

export const useHermesSubagentProgress = create<{
  bySession: Record<string, HermesSubagentProgress>
  clear: (accountId: string, sessionId?: string) => void
  reset: () => void
  observe: (event: ActivityEvent) => void
}>()(persist((set) => ({
  bySession: {},
  clear: (accountId, sessionId) => {
    set(state => {
      const bySession = { ...state.bySession }
      const accountPrefix = JSON.stringify([accountId]).slice(0, -1) + ','
      const target = hermesModelTargetKey(accountId, sessionId)
      for (const key of Object.keys(bySession)) {
        if (sessionId === undefined ? key.startsWith(accountPrefix) : key === target) delete bySession[key]
      }
      return { bySession }
    })
    subagentStorage.flush()
  },
  reset: () => {
    set({ bySession: {} })
    subagentStorage.flush()
  },
  observe: ({ accountId, sessionId, requestId, busy, subagents, subagentList }) => {
    if (!sessionId || !requestId) return
    const key = hermesModelTargetKey(accountId, sessionId)
    set(state => {
      const previous = state.bySession[key]
      const current = previous?.requestId === requestId ? previous : undefined
      if (!busy && !current?.busy || busy && current && !current.busy && !current.restored) return state

      let items = current?.items ?? []
      if (subagentList) {
        const latest = new Map(subagentList.map(item => [item.id, item]))
        items = items.map(item => {
          const update = latest.get(item.id) ?? (item.subagentId ? [...latest.values()].find(row => row.subagentId === item.subagentId) : undefined)
          if (update) {
            latest.delete(update.id)
            const keepOutcome = terminalSubagent(item.status) && !terminalSubagent(update.status)
            const waiting = item.subagentId && !update.subagentId && isActiveHermesSubagent(update.status)
            return {
              ...item, ...update, id: item.id, subagentId: update.subagentId || item.subagentId,
              delegationId: update.delegationId || item.delegationId, context: update.context || item.context,
              status: keepOutcome ? item.status : waiting ? 'awaiting_result' : update.status,
              result: (keepOutcome ? item.result : update.result) || item.result || update.result
            }
          }
          return isActiveHermesSubagent(item.status) ? { ...item, status: 'unknown' } : item
        }).concat([...latest.values()])
      }
      if (!busy && items.some(item => isActiveHermesSubagent(item.status))) {
        items = items.map(item => isActiveHermesSubagent(item.status) ? { ...item, status: 'unknown' } : item)
      }
      const count = busy ? subagents ?? current?.count ?? 0 : 0
      if (!items.length && !count && !previous) return state
      if (!current?.restored && current?.busy === busy && current.count === count && current.items === items) return state

      // Keep the most recent delegated work per conversation until its next turn starts.
      const { [key]: _prior, ...rest } = state.bySession
      const bySession = Object.fromEntries(Object.entries(rest).slice(-31))
      if (items.length || count) bySession[key] = { requestId, busy, count, items }
      return { bySession }
    })
  }
}), {
  name: 'hermes-subagent-progress-v1',
  storage: subagentStorage,
  partialize: state => ({ bySession: state.bySession }),
  merge: (saved, state) => {
    const sessions = (saved as { bySession?: Record<string, HermesSubagentProgress> } | undefined)?.bySession ?? {}
    const bySession = Object.fromEntries(Object.entries(sessions).map(([key, progress]) => [
      key, { ...progress, busy: false, count: 0, restored: true, items: progress.items.map(item =>
        isActiveHermesSubagent(item.status) ? { ...item, status: 'unknown' } : item) }
    ]))
    return { ...state, bySession }
  }
}))

onHermesLoginChange(changed => {
  let dirty = false
  useHermesSubagentProgress.setState(state => {
    const bySession: Record<string, HermesSubagentProgress> = {}
    for (const [key, value] of Object.entries(state.bySession)) {
      const parsed = safeParseKey(key)
      if (!parsed || changed(parsed[0] ?? '')) dirty = true
      else bySession[key] = value
    }
    return dirty ? { bySession } : state
  })
  if (dirty) subagentStorage.flush()
})
