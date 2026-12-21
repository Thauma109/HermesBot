import { create } from 'zustand'
import { parseHermesStoredRowId } from '@shared/hermesChatVisibility'
import type { HermesClarifyQuestion } from '@shared/ipc'
import { onHermesLoginChange } from './hermesLogin'
import { safeParseKey } from './safeAuxStorage'

/**
 * Locally kept record of a clarify that was answered in the desktop app.
 *
 * The gateway transcript only contains messages, so a question the agent asked and the
 * answer the user picked vanished as soon as the card was submitted. Keep the receipt and
 * render it in place of the card, anchored to the message the card sat under.
 */
export interface HermesClarifyRecord {
  id: string
  /** Approval receipts share this store so both card kinds leave a visible record. */
  kind?: 'clarify' | 'approval'
  outcome: 'submitted' | 'cancelled'
  questions: HermesClarifyQuestion[]
  answers: Record<string, string | string[] | null>
  /** Message the answered card should stay attached to. */
  afterMessageId?: string
  createdAt: number
}

type ClarifyRecordStore = {
  byScope: Record<string, HermesClarifyRecord[]>
  record: (scope: string, record: HermesClarifyRecord) => void
  clearScope: (scope: string) => void
  clearSession: (accountId: string, sessionId: string, botId?: string) => void
  clearBot: (botId: string) => void
  pruneAfterRowId: (scope: string, maxRowId: number, resolveRowId?: (id: string) => number | undefined) => void
  clearAccount: (accountId: string) => void
  clearAll: () => void
}

const MAX_RECORDS = 12
const MAX_SCOPES = 64

export const clarifyRecordScope = (bot: {
  id: string
  activeAccountId: string
  activeSessionId?: string
  hermesSessionKey?: string
}): string => JSON.stringify([bot.id, bot.activeAccountId, bot.activeSessionId ?? '', bot.hermesSessionKey ?? ''])

export const useHermesClarifyRecords = create<ClarifyRecordStore>((set) => ({
  byScope: {},
  record: (scope, entry) => set(state => {
    const existing = (state.byScope[scope] ?? []).filter(item => item.id !== entry.id)
    const { [scope]: _moved, ...rest } = state.byScope
    const entries = Object.entries(rest)
    const trimmed = entries.length >= MAX_SCOPES ? entries.slice(-(MAX_SCOPES - 1)) : entries
    return {
      byScope: {
        ...Object.fromEntries(trimmed),
        [scope]: [...existing, entry].slice(-MAX_RECORDS)
      }
    }
  }),
  clearScope: (scope) => set(state => {
    if (!(scope in state.byScope)) return state
    const next = { ...state.byScope }
    delete next[scope]
    return { byScope: next }
  }),
  clearSession: (accountId, sessionId, botId) => set(state => {
    let dirty = false
    const byScope: Record<string, HermesClarifyRecord[]> = {}
    for (const [scope, records] of Object.entries(state.byScope)) {
      const parsed = safeParseKey(scope)
      if (
        parsed?.[1] === accountId &&
        parsed?.[2] === sessionId &&
        (botId === undefined || parsed[0] === botId)
      ) {
        dirty = true
      } else {
        byScope[scope] = records
      }
    }
    return dirty ? { byScope } : state
  }),
  clearBot: (botId) => set(state => {
    let dirty = false
    const byScope: Record<string, HermesClarifyRecord[]> = {}
    for (const [scope, records] of Object.entries(state.byScope)) {
      const parsed = safeParseKey(scope)
      if (parsed?.[0] === botId) dirty = true
      else byScope[scope] = records
    }
    return dirty ? { byScope } : state
  }),
  pruneAfterRowId: (scope, maxRowId, resolveRowId) => set(state => {
    const records = state.byScope[scope]
    if (!records?.length) return state
    const kept = records.filter(record => {
      if (!record.afterMessageId) return false
      const rowId = parseHermesStoredRowId(record.afterMessageId) ?? resolveRowId?.(record.afterMessageId)
      return rowId !== undefined && rowId <= maxRowId
    })
    if (kept.length === records.length) return state
    const byScope = { ...state.byScope }
    if (kept.length) byScope[scope] = kept
    else delete byScope[scope]
    return { byScope }
  }),
  clearAccount: (accountId) => set(state => {
    let dirty = false
    const byScope: Record<string, HermesClarifyRecord[]> = {}
    for (const [scope, records] of Object.entries(state.byScope)) {
      const parsed = safeParseKey(scope)
      if (parsed?.[1] === accountId) dirty = true
      else byScope[scope] = records
    }
    return dirty ? { byScope } : state
  }),
  clearAll: () => set({ byScope: {} })
}))

onHermesLoginChange(changed => {
  useHermesClarifyRecords.setState(state => {
    let dirty = false
    const byScope: Record<string, HermesClarifyRecord[]> = {}
    for (const [scope, records] of Object.entries(state.byScope)) {
      const parsed = safeParseKey(scope)
      if (!parsed || changed(parsed[1] ?? '')) dirty = true
      else byScope[scope] = records
    }
    return dirty ? { byScope } : state
  })
})

export function readClarifyRecords(scope: string): HermesClarifyRecord[] {
  return useHermesClarifyRecords.getState().byScope[scope] ?? []
}
