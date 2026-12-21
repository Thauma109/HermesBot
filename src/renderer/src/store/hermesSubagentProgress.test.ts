import { beforeEach, expect, it, vi } from 'vitest'
import type { HermesSubagentView } from '@shared/ipc'
import { useHermesSubagentProgress } from './hermesSubagentProgress'
import { flushAuxStorage } from './safeAuxStorage'

vi.hoisted(() => {
  const values = new Map<string, string>()
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key)
  })
})

const get = useHermesSubagentProgress.getState
const primary = '["account","session"]'
const other = '["account","other"]'
const first = { id: 'first', goal: 'Check the examples', status: 'running', lastTool: 'search' }
const second = { id: 'second', goal: 'Summarize results', status: 'queued' }

function activity({ sessionId = 'session', requestId = 'turn', busy = true, subagents, subagentList }: {
  sessionId?: string; requestId?: string; busy?: boolean; subagents?: number; subagentList?: HermesSubagentView[]
}) {
  get().observe({ type: 'activity', accountId: 'account', sessionId, requestId, busy, activityCode: busy ? 'working' : 'idle', subagents, subagentList })
}

beforeEach(() => useHermesSubagentProgress.setState({ bySession: {} }))

it('retains confirmed outcomes through the final reply and isolates the other session', () => {
  activity({ subagentList: [first, second], subagents: 2 })
  activity({ sessionId: 'other', subagents: 1 })
  activity({ subagentList: [{ ...first, status: 'completed', toolCount: 2 }, { ...second, status: 'failed' }], subagents: 0 })
  activity({ busy: false })

  expect(get().bySession[primary]).toMatchObject({ busy: false, count: 0,
    items: [{ id: 'first', status: 'completed', lastTool: 'search', toolCount: 2 }, { id: 'second', status: 'failed' }] })
  expect(get().bySession[other]).toMatchObject({ busy: true, count: 1, items: [] })

  activity({ requestId: 'next-turn', subagents: 0 })
  activity({ busy: false, requestId: 'turn' })
  expect(get().bySession[primary]).toBeUndefined()
})

it('labels work with no terminal update as unconfirmed instead of inventing an outcome', () => {
  activity({ subagents: 2, subagentList: [first, second] })
  activity({ subagents: 1, subagentList: [second] })
  expect(get().bySession[primary]?.items.map(item => item.status)).toEqual(['unknown', 'queued'])
  activity({ busy: false })
  expect(get().bySession[primary]?.items.map(item => item.status)).toEqual(['unknown', 'unknown'])

  activity({ subagents: 2, subagentList: [first, second] })
  expect(get().bySession[primary]?.busy).toBe(false)
})

it('keeps a confirmed result when a late roster marks the same child as running again', () => {
  activity({ subagents: 1, subagentList: [first] })
  activity({ subagents: 0, subagentList: [{ ...first, status: 'completed', result: '已核对' }] })
  activity({ subagents: 0, subagentList: [first] })
  expect(get().bySession[primary]?.items).toMatchObject([{ id: first.id, status: 'completed', result: '已核对' }])
})

it('keeps the identity needed to recover the result when a roster drops the live child', () => {
  activity({ subagents: 1, subagentList: [{ ...first, subagentId: 'child', delegationId: 'batch' }] })
  activity({ subagents: 0, subagentList: [{ ...first, subagentId: undefined, delegationId: undefined }] })
  expect(get().bySession[primary]).toMatchObject({ count: 0, items: [{
    id: first.id, subagentId: 'child', delegationId: 'batch', status: 'awaiting_result'
  }] })
})

it('restores known results after restart and waits for fresh evidence before showing live activity', async () => {
  activity({ subagents: 1, subagentList: [first, { ...second, status: 'completed' }] })
  flushAuxStorage()
  const key = useHermesSubagentProgress.persist.getOptions().name!
  const saved = localStorage.getItem(key)!
  useHermesSubagentProgress.setState({ bySession: {} })
  flushAuxStorage()
  localStorage.setItem(key, saved)
  await useHermesSubagentProgress.persist.rehydrate()
  expect(get().bySession[primary]?.items.map(item => item.status)).toEqual(['unknown', 'completed'])
  activity({ subagents: 1, subagentList: [first] })
  expect(get().bySession[primary]?.items.map(item => item.status)).toEqual(['running', 'completed'])
})

it('drops the persisted active count until the gateway confirms it again', async () => {
  activity({ subagents: 2, subagentList: [first, second] })
  await useHermesSubagentProgress.persist.rehydrate()
  expect(get().bySession[primary]).toMatchObject({ busy: false, count: 0 })
  activity({ subagents: 1, subagentList: [first] })
  expect(get().bySession[primary]).toMatchObject({ busy: true, count: 1 })
})
