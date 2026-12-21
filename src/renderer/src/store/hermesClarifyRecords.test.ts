import { beforeEach, describe, expect, it } from 'vitest'
import type { HermesClarifyQuestion } from '@shared/ipc'
import { clarifyRecordScope, useHermesClarifyRecords } from './hermesClarifyRecords'

const questions: HermesClarifyQuestion[] = [
  { qid: 'q1', question: 'Deploy where?', choices: ['staging', 'prod'] }
]

const bot = { id: 'bot-1', activeAccountId: 'acc-1', activeSessionId: 'sess-1', hermesSessionKey: 'key-1' }

describe('clarify records', () => {
  beforeEach(() => useHermesClarifyRecords.getState().clearAll())

  it('keeps an answered question under the message it was asked on', () => {
    const scope = clarifyRecordScope(bot)
    useHermesClarifyRecords.getState().record(scope, {
      id: 'clarify-1',
      outcome: 'submitted',
      questions,
      answers: { q1: 'staging' },
      afterMessageId: 'hermes_msg_9',
      createdAt: 1_700_000_000_000
    })
    const [record] = useHermesClarifyRecords.getState().byScope[scope]!
    expect(record).toMatchObject({ id: 'clarify-1', outcome: 'submitted', afterMessageId: 'hermes_msg_9' })
    expect(record!.answers).toEqual({ q1: 'staging' })
  })

  it('replaces a repeated answer instead of duplicating the row', () => {
    const scope = clarifyRecordScope(bot)
    const base = { id: 'clarify-2', outcome: 'submitted' as const, questions, createdAt: 1 }
    useHermesClarifyRecords.getState().record(scope, { ...base, answers: { q1: 'staging' } })
    useHermesClarifyRecords.getState().record(scope, { ...base, answers: { q1: 'prod' }, outcome: 'cancelled' })
    const rows = useHermesClarifyRecords.getState().byScope[scope]!
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ answers: { q1: 'prod' }, outcome: 'cancelled' })
  })

  it('keeps sessions apart and caps the history per session', () => {
    const first = clarifyRecordScope(bot)
    const second = clarifyRecordScope({ ...bot, activeSessionId: 'sess-2' })
    expect(first).not.toBe(second)
    for (let index = 0; index < 15; index += 1) {
      useHermesClarifyRecords.getState().record(first, {
        id: `c-${index}`, outcome: 'submitted', questions, answers: {}, createdAt: index
      })
    }
    useHermesClarifyRecords.getState().record(second, {
      id: 'other', outcome: 'cancelled', questions, answers: {}, createdAt: 99
    })
    const firstRows = useHermesClarifyRecords.getState().byScope[first]!
    expect(firstRows).toHaveLength(12)
    expect(firstRows[0]!.id).toBe('c-3')
    expect(useHermesClarifyRecords.getState().byScope[second]).toHaveLength(1)
  })

  it('supports clearSession, clearBot, pruneAfterRowId, and enforces a 64-scope LRU cap', () => {
    const store = useHermesClarifyRecords.getState()
    const s1 = clarifyRecordScope({ id: 'bot-1', activeAccountId: 'acc-1', activeSessionId: 'sess-1' })
    const s2 = clarifyRecordScope({ id: 'bot-1', activeAccountId: 'acc-1', activeSessionId: 'sess-2' })
    const b2 = clarifyRecordScope({ id: 'bot-2', activeAccountId: 'acc-1', activeSessionId: 'sess-1' })

    store.record(s1, { id: 'r-before', outcome: 'submitted', questions, answers: {}, afterMessageId: 'hermes_5', createdAt: 1 })
    store.record(s1, { id: 'r-exact', outcome: 'submitted', questions, answers: {}, afterMessageId: 'hermes_6', createdAt: 2 })
    store.record(s1, { id: 'r-after', outcome: 'submitted', questions, answers: {}, afterMessageId: 'hermes_9', createdAt: 3 })
    store.record(s1, { id: 'r-unanchored', outcome: 'submitted', questions, answers: {}, createdAt: 4 })
    store.record(s2, { id: 'r-s2', outcome: 'submitted', questions, answers: {}, afterMessageId: 'hermes_10', createdAt: 5 })
    store.record(b2, { id: 'r-b2', outcome: 'submitted', questions, answers: {}, afterMessageId: 'hermes_10', createdAt: 6 })

    // pruneAfterRowId keeps <= maxRowId and drops > maxRowId or unanchored
    store.pruneAfterRowId(s1, 6)
    expect(useHermesClarifyRecords.getState().byScope[s1]?.map(r => r.id)).toEqual(['r-before', 'r-exact'])

    // clearSession clears matching account+session (both bots when botId omitted)
    store.clearSession('acc-1', 'sess-1')
    expect(useHermesClarifyRecords.getState().byScope[s1]).toBeUndefined()
    expect(useHermesClarifyRecords.getState().byScope[b2]).toBeUndefined()
    expect(useHermesClarifyRecords.getState().byScope[s2]).toHaveLength(1)

    // clearBot removes only that bot's scopes
    store.record(b2, { id: 'r-b2-keep', outcome: 'submitted', questions, answers: {}, afterMessageId: 'hermes_1', createdAt: 7 })
    store.clearBot('bot-1')
    expect(useHermesClarifyRecords.getState().byScope[s2]).toBeUndefined()
    expect(useHermesClarifyRecords.getState().byScope[b2]).toHaveLength(1)

    // 64-scope LRU cap evicts oldest untouched scope while preserving refreshed scopes
    store.clearAll()
    for (let i = 0; i < 64; i += 1) {
      const sc = clarifyRecordScope({ id: 'bot-lru', activeAccountId: 'acc-lru', activeSessionId: `s-${i}` })
      store.record(sc, { id: `c-${i}`, outcome: 'submitted', questions, answers: {}, createdAt: i })
    }
    const oldest = clarifyRecordScope({ id: 'bot-lru', activeAccountId: 'acc-lru', activeSessionId: 's-0' })
    const secondOldest = clarifyRecordScope({ id: 'bot-lru', activeAccountId: 'acc-lru', activeSessionId: 's-1' })
    // Touch s-0 so s-1 becomes LRU
    store.record(oldest, { id: 'c-0-refresh', outcome: 'submitted', questions, answers: {}, createdAt: 100 })
    const overflow = clarifyRecordScope({ id: 'bot-lru', activeAccountId: 'acc-lru', activeSessionId: 's-64' })
    store.record(overflow, { id: 'c-64', outcome: 'submitted', questions, answers: {}, createdAt: 101 })

    const scopes = Object.keys(useHermesClarifyRecords.getState().byScope)
    expect(scopes).toHaveLength(64)
    expect(useHermesClarifyRecords.getState().byScope[oldest]).toBeDefined()
    expect(useHermesClarifyRecords.getState().byScope[secondOldest]).toBeUndefined()
    expect(useHermesClarifyRecords.getState().byScope[overflow]).toBeDefined()
  })
})
