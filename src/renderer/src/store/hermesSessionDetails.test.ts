import { beforeEach, expect, it, vi } from 'vitest'
import type { HermesSessionDetails } from '@shared/ipc'
import { refreshHermesSessionDetails, useHermesSessionDetails } from './hermesSessionDetails'
import { hermesModelTargetKey } from './prefsStore'
import { flushAuxStorage } from './safeAuxStorage'

const { rpc, write } = vi.hoisted(() => {
  const rpc = vi.fn()
  const write = vi.fn()
  vi.stubGlobal('window', {
    electron: { hermes: { rpc } },
    localStorage: { getItem: () => null, setItem: write, removeItem: vi.fn() }
  })
  return { rpc, write }
})

const accountId = 'account'
const sessionId = 'session'
const key = hermesModelTargetKey(accountId, sessionId)
const usage = { used: 40, limit: 100, estimated: false }
const observe = (details: HermesSessionDetails) => useHermesSessionDetails.getState().observe(accountId, sessionId, details)

function deferContextReply() {
  let resolve!: (reply: { ok: true; data: HermesSessionDetails }) => void
  rpc.mockReturnValue(new Promise(complete => { resolve = complete }))
  return resolve
}

beforeEach(() => {
  useHermesSessionDetails.setState({ sessions: {} })
  rpc.mockReset()
  write.mockClear()
})

it('shares a context read within a session and lets a failed read be retried', async () => {
  rpc.mockResolvedValueOnce({ ok: false, message: 'offline' }).mockResolvedValue({ ok: true, data: { usage } })
  const first = refreshHermesSessionDetails(accountId, sessionId)
  const second = refreshHermesSessionDetails(accountId, sessionId)
  const otherSession = refreshHermesSessionDetails(accountId, 'other-session')
  const otherAccount = refreshHermesSessionDetails('other-account', sessionId)

  await expect(Promise.allSettled([first, second, otherSession, otherAccount])).resolves.toEqual([
    { status: 'rejected', reason: new Error('offline') },
    { status: 'rejected', reason: new Error('offline') },
    { status: 'fulfilled', value: expect.objectContaining({ usage }) },
    { status: 'fulfilled', value: expect.objectContaining({ usage }) }
  ])
  expect(rpc).toHaveBeenCalledTimes(3)
  await expect(refreshHermesSessionDetails(accountId, sessionId)).resolves.toMatchObject({ usage })
  expect(rpc).toHaveBeenCalledTimes(4)
})

it('fills in snapshot metrics while retaining usage and metrics updated during the read', async () => {
  const reply = deferContextReply()
  observe({ usage, performance: { tokensPerSecond: 8, apiCalls: 2 } })
  const reading = refreshHermesSessionDetails(accountId, sessionId)
  const liveUsage = { ...usage, used: 50 }
  observe({ usage: liveUsage, performance: { apiCalls: 3 } })
  const totals = { input: 60, output: 20 }
  reply({ ok: true, data: { usage, totals, performance: { tokensPerSecond: 10, apiCalls: 2 } } })

  await expect(reading).resolves.toMatchObject({ usage: liveUsage, totals, performance: { tokensPerSecond: 10, apiCalls: 3 } })
})

it('keeps pre-compression usage cleared when an earlier snapshot arrives', async () => {
  const reply = deferContextReply()
  const reading = refreshHermesSessionDetails(accountId, sessionId)
  const compaction = { at: 1 }
  observe({ compaction })
  reply({ ok: true, data: { usage, compressionCount: 1 } })

  const result = await reading
  expect(result?.usage).toBeUndefined()
  expect(result).toMatchObject({ compaction, compressionCount: 1 })

  const compactedUsage = { ...usage, used: 20 }
  rpc.mockResolvedValueOnce({ ok: true, data: { usage: compactedUsage } })
  await expect(refreshHermesSessionDetails(accountId, sessionId)).resolves.toMatchObject({ usage: compactedUsage })
  observe({ compaction: { ...compaction } })
  expect(useHermesSessionDetails.getState().sessions[key]?.usage).toEqual(compactedUsage)
})

it('keeps the stored entry and skips persistence for an unchanged usage update', () => {
  observe({ usage, performance: { apiCalls: 0 } })
  flushAuxStorage()
  const saved = useHermesSessionDetails.getState().sessions[key]
  observe({ usage: { ...usage }, performance: { apiCalls: 0 } })
  flushAuxStorage()

  expect(useHermesSessionDetails.getState().sessions[key]).toBe(saved)
  expect(write).toHaveBeenCalledTimes(1)
})

it('reuses a context read inside maxAgeMs and reads again once it expires', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
  rpc.mockResolvedValue({ ok: true, data: { usage } })
  const session = 'fresh-session'

  await expect(refreshHermesSessionDetails(accountId, session, { maxAgeMs: 15_000 })).resolves.toMatchObject({ usage })
  expect(rpc).toHaveBeenCalledTimes(1)
  now.mockReturnValue(1_000 + 14_999)
  await expect(refreshHermesSessionDetails(accountId, session, { maxAgeMs: 15_000 })).resolves.toMatchObject({ usage })
  expect(rpc).toHaveBeenCalledTimes(1)
  now.mockReturnValue(1_000 + 15_000)
  await expect(refreshHermesSessionDetails(accountId, session, { maxAgeMs: 15_000 })).resolves.toMatchObject({ usage })
  expect(rpc).toHaveBeenCalledTimes(2)
  now.mockRestore()
})

it('does not remember a failed read, so the retry reaches the gateway', async () => {
  rpc.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: true, data: { usage } })

  await expect(refreshHermesSessionDetails(accountId, 'retry-session', { maxAgeMs: 15_000 })).rejects.toThrow('offline')
  await expect(refreshHermesSessionDetails(accountId, 'retry-session', { maxAgeMs: 15_000 })).resolves.toMatchObject({ usage })
  expect(rpc).toHaveBeenCalledTimes(2)
})

it('keeps an explicit read real when no freshness window is asked for', async () => {
  rpc.mockResolvedValue({ ok: true, data: { usage } })

  await refreshHermesSessionDetails(accountId, 'forced-session')
  await refreshHermesSessionDetails(accountId, 'forced-session')

  expect(rpc).toHaveBeenCalledTimes(2)
})
