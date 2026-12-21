import { afterEach, describe, expect, it, vi } from 'vitest'
import { hermesLoginVersion, invalidateHermesLogin } from '@/store/hermesLogin'
import {
  loadProfileSettings,
  peekProfileSettings,
  prefetchProfileSettings,
  primeProfileSettings,
  subscribeProfileSettings
} from './hermesProfileSettings'

function stubGateway(handler: (request: { accountId: string; op: string }) => Promise<unknown>) {
  const listeners = new Set<(event: unknown) => void>()
  const rpc = vi.fn((request: { accountId: string; op: string }) => handler(request))
  vi.stubGlobal('window', {
    electron: {
      hermes: {
        rpc,
        onEvent: (fn: (event: unknown) => void) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        }
      }
    }
  })
  return rpc
}

describe('profileSettings cache', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    invalidateHermesLogin(['*'])
  })

  it('reads once per account+login and serves later opens from cache', async () => {
    const rpc = stubGateway(async () => ({ ok: true, data: { 'approvals.mode': 'smart' } }))
    const version = hermesLoginVersion('acc-cache')
    expect(peekProfileSettings('acc-cache', version).data).toBeUndefined()
    const first = await loadProfileSettings('acc-cache', version)
    expect(first).toEqual({ 'approvals.mode': 'smart' })
    expect(peekProfileSettings('acc-cache', version).data).toEqual({ 'approvals.mode': 'smart' })
    expect(peekProfileSettings('acc-cache', version).revalidating).toBe(false)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0]![0]).toMatchObject({ accountId: 'acc-cache', op: 'profileSettings' })
  })

  it('de-duplicates concurrent readers into a single gateway call', async () => {
    let resolve: ((value: unknown) => void) | undefined
    const rpc = stubGateway(() => new Promise(resolveOnce => { resolve = resolveOnce }))
    const version = hermesLoginVersion('acc-dedupe')
    const one = loadProfileSettings('acc-dedupe', version)
    const two = loadProfileSettings('acc-dedupe', version)
    expect(rpc).toHaveBeenCalledTimes(1)
    resolve?.({ ok: true, data: { 'approvals.mode': 'off' } })
    await expect(Promise.all([one, two])).resolves.toEqual([
      { 'approvals.mode': 'off' },
      { 'approvals.mode': 'off' }
    ])
  })

  it('keeps the last known values when revalidation fails so the menu stays usable', async () => {
    let fail = false
    stubGateway(async () => fail ? { ok: false, message: '网关暂不可达（502）' } : { ok: true, data: { 'approvals.mode': 'manual' } })
    const version = hermesLoginVersion('acc-stale')
    await loadProfileSettings('acc-stale', version)
    fail = true
    await expect(loadProfileSettings('acc-stale', version)).rejects.toThrow('网关暂不可达（502）')
    const snapshot = peekProfileSettings('acc-stale', version)
    expect(snapshot.data).toEqual({ 'approvals.mode': 'manual' })
    expect(snapshot.error).toBe('网关暂不可达（502）')
    expect(snapshot.revalidating).toBe(false)
  })

  it('drops previous-logins, including their late reads and save confirmations', async () => {
    let resolve!: (value: unknown) => void
    stubGateway(() => new Promise(resolveOnce => { resolve = resolveOnce }))
    const accountId = 'acc-version'
    const otherId = 'acc-other'
    const before = hermesLoginVersion(accountId)
    const pending = loadProfileSettings(accountId, before)
    primeProfileSettings(otherId, hermesLoginVersion(otherId), { 'approvals.mode': 'smart' })
    invalidateHermesLogin([accountId])
    const after = hermesLoginVersion(accountId)
    primeProfileSettings(accountId, after, { 'approvals.mode': 'manual' })
    resolve({ ok: true, data: { 'approvals.mode': 'off' } })
    await pending
    primeProfileSettings(accountId, before, { 'approvals.mode': 'off' })
    expect(peekProfileSettings(accountId, before).data).toBeUndefined()
    expect(peekProfileSettings(accountId, after).data).toEqual({ 'approvals.mode': 'manual' })
    expect(peekProfileSettings(otherId, hermesLoginVersion(otherId)).data).toEqual({ 'approvals.mode': 'smart' })
  })

  it('keeps an approval save visible when an earlier background read finishes', async () => {
    let resolve!: (value: unknown) => void
    stubGateway(() => new Promise(resolveOnce => { resolve = resolveOnce }))
    const accountId = 'acc-saving'
    const version = hermesLoginVersion(accountId)
    const pending = loadProfileSettings(accountId, version)
    primeProfileSettings(accountId, version, { 'approvals.mode': 'manual' })
    resolve({ ok: true, data: { 'approvals.mode': 'off' } })
    await pending
    expect(peekProfileSettings(accountId, version).data).toEqual({ 'approvals.mode': 'manual' })
  })

  it('notifies subscribers, primes after saves and prefetches at most once', async () => {
    const rpc = stubGateway(async () => ({ ok: true, data: { mode: 'manual' } }))
    const seen: unknown[] = []
    const version = hermesLoginVersion('acc-sub')
    const unsubscribe = subscribeProfileSettings(() => seen.push(peekProfileSettings('acc-sub', version).data))
    primeProfileSettings('acc-sub', version, { mode: 'smart' })
    expect(peekProfileSettings('acc-sub', version).data).toEqual({ mode: 'smart' })
    expect(seen).toContainEqual({ mode: 'smart' })
    prefetchProfileSettings('acc-sub')
    prefetchProfileSettings('acc-sub')
    await Promise.resolve()
    expect(rpc).not.toHaveBeenCalled()
    unsubscribe()
  })
})
