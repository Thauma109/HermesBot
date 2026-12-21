import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startAdapterBridge } from './adapterBridge'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'

const state = useBotStore.getState
const bot = (id: string): Bot => ({ id, name: id, emoji: '', description: '', platformId: 'hermes', groupId: 'g', accountIds: [id], activeAccountId: id, memory: [], notes: '', createdAt: 0, unread: 0 })
const account = (id: string): BotAccount => ({ id, platformId: 'hermes', displayName: id, handle: id, status: 'online' })
const live = { signedIn: true, accountId: 'a', baseUrl: 'fixture' }
const rows = [{ ...live, hasApiKey: true }] // Actual listAccounts shape: API Key mode is implicit.
const probe = vi.fn(async (_id: string) => live)
const list = vi.fn(async (): Promise<(typeof live & { authMode?: string, hasApiKey?: boolean })[]> => rows)
const rpc = vi.fn(async (_req: unknown) => ({ ok: true, data: {} }))
const tick = () => new Promise<void>(r => setTimeout(r, 0))
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }
const emit = (type: string) => window.dispatchEvent(new Event(type))
let stop: () => void
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('window', Object.assign(new EventTarget(), { electron: { hermes: { onEvent: () => () => {}, authStatus: probe, listAccounts: list, rpc } } }))
  useBotStore.setState({ bots: [bot('a'), bot('b')], selectedBotId: 'a', accounts: { a: account('a'), b: account('b') }, messages: {} })
  stop = startAdapterBridge()
})
afterEach(() => { stop(); flushWorkspacePersistence(); vi.unstubAllGlobals() })

it.each(['during', 'after'])('keeps online recovery %s a failed wake probe', async timing => {
  vi.stubGlobal('navigator', { onLine: true })
  await state().connectAccount('a', 'auto')
  probe.mockClear()
  const slow = deferred<typeof live>()
  probe.mockImplementationOnce(() => slow.promise)
  emit('offline'); await tick()
  emit('hermes:system-resume'); await tick()
  expect(probe.mock.calls).toEqual([['a']])
  if (timing === 'during') emit('online')
  slow.resolve({ ...live, signedIn: false }); await tick()
  emit('online'); await tick()
  expect(probe.mock.calls).toEqual([['a'], ['a']])
  expect(state().accounts.a?.status).toBe('online')
  expect(state().accounts.a?.connectionGate).toBeUndefined()
})

it('rejects stale wake success on a second outage while retaining the next online recovery', async () => {
  const nav = { onLine: true }
  vi.stubGlobal('navigator', nav)
  const slow = deferred<typeof live>()
  probe.mockImplementationOnce(() => slow.promise)
  emit('offline'); await tick()
  emit('hermes:system-resume'); await tick()
  nav.onLine = false
  emit('offline'); await tick()
  slow.resolve(live); await tick()
  expect(state().accounts.a?.connectionGate).toBe('network-lost')
  expect(state().accounts.a?.status).toBe('offline')
  nav.onLine = true
  emit('online'); await tick()
  expect(probe.mock.calls).toEqual([['a'], ['a']])
  expect(state().accounts.a?.status).toBe('online')
})

it('recovers a background error while the foreground wake probe is slow', async () => {
  vi.stubGlobal('navigator', { onLine: true })
  state().setAccountStatus('b', 'error')
  const slow = deferred<typeof live>()
  probe.mockImplementationOnce(() => slow.promise)
  emit('offline'); await tick()
  list.mockResolvedValueOnce([...rows, { ...rows[0], accountId: 'b' }])
  emit('hermes:system-resume'); await tick()
  const backgroundStatus = state().accounts.b?.status
  slow.resolve(live); await tick()
  expect(probe.mock.calls).toEqual([['a'], ['b']])
  expect(backgroundStatus).toBe('online')
  expect(state().accounts.a?.status).toBe('online')
})

it('accepts the only successful wake probe when unlock arrives before it settles', async () => {
  const slow = deferred<typeof live>()
  probe.mockImplementationOnce(() => slow.promise)
  state().setAccountStatus('a', 'error')
  emit('hermes:system-resume'); await tick()
  emit('hermes:system-resume'); await tick()
  slow.resolve(live); await tick()
  expect(probe.mock.calls).toEqual([['a']])
  expect(state().accounts.a?.status).toBe('online')
})

it('one actual offline → online edge probes the foreground account once; duplicate notifications do not retry', async () => {
  const slow = deferred<typeof live>(); probe.mockImplementationOnce(() => slow.promise)
  emit('online'); expect(probe).not.toHaveBeenCalled()
  emit('offline'); emit('offline'); await tick()
  expect(state().accounts.a).toMatchObject({ connectionGate: 'network-lost', status: 'offline' })
  expect(state().accounts.b?.status).toBe('online')
  emit('online'); emit('online'); await tick(); emit('online')
  expect(probe.mock.calls).toEqual([['a']]); slow.resolve(live); await tick(); emit('online'); await tick()
  expect(state().accounts.a?.status).toBe('online'); expect(state().accounts.a?.connectionGate).toBeUndefined()
  expect(probe.mock.calls).toEqual([['a']]); expect(rpc).not.toHaveBeenCalled()
})

it.each(['known', 'slow'] as const)('reselecting the offline foreground row keeps its recovery (%s metadata)', async mode => {
  const metadata = deferred<typeof rows>()
  if (mode === 'slow') list.mockImplementationOnce(() => metadata.promise)
  emit('offline')
  if (mode === 'known') await tick()
  else state().setAccountStatus('a', 'error', 'offline while reading metadata')
  state().selectBot('a'); state().selectBot('a'); await tick()
  expect(probe.mock.calls).toEqual([])
  for (let i = 0; i < 4; i++) emit('online')
  if (mode === 'slow') { state().selectBot('a'); metadata.resolve(rows) }
  await tick()
  expect(probe.mock.calls).toEqual([['a']]); expect(state().accounts.a?.status).toBe('online')
  expect(rpc).not.toHaveBeenCalled()
})

it('actually leaving and returning during the outage does not restore the abandoned recovery', async () => {
  emit('offline'); await tick()
  state().selectBot('b'); state().selectBot('a'); await tick()
  for (let i = 0; i < 4; i++) emit('online')
  await tick()
  expect(probe.mock.calls).toEqual([]); expect(rpc).not.toHaveBeenCalled()
  expect(state().accounts.a?.connectionGate).toBe('network-lost')
  await state().connectAccount('a') // A deliberate reconnect is still allowed.
  expect(probe.mock.calls).toEqual([['a', true]])
})

it('online before local metadata returns still recovers; failed probe is not a timer/replay loop', async () => {
  const read = deferred<typeof rows>(); list.mockImplementationOnce(() => read.promise)
  probe.mockResolvedValueOnce({ ...live, signedIn: false })
  emit('offline'); emit('online'); emit('online'); read.resolve(rows); await tick(); emit('online'); await tick()
  expect(probe.mock.calls).toEqual([['a']]); expect(state().accounts.a?.connectionGate).toBe('network-lost')
  emit('offline'); emit('online'); await tick()
  expect(probe.mock.calls).toEqual([['a'], ['a']]); expect(state().accounts.a?.connectionGate).toBeUndefined()
})

it('keeps proof of a live network loss while a transport error arrives during metadata lookup', async () => {
  const slow = deferred<typeof rows>(); list.mockImplementationOnce(() => slow.promise)
  emit('offline'); state().setAccountStatus('a', 'error', 'fixture transport error'); emit('online')
  slow.resolve(rows); await tick(); expect(probe.mock.calls).toEqual([['a']]); expect(state().accounts.a?.status).toBe('online')
})

it('does not publish a late rejection to a replacement foreground account or rewrite the old account detail', async () => {
  let reject!: (reason: Error) => void
  probe.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
  emit('offline'); emit('online'); await tick(); expect(probe.mock.calls).toEqual([['a']])
  const b = state().bots[0]!
  useBotStore.setState({ bots: [{ ...b, accountIds: ['a', 'b'], activeAccountId: 'b' }] })
  reject(new Error('obsolete')); await tick()
  expect(state().accounts.a).toMatchObject({ status: 'offline', connectionGate: 'network-lost', pending: false })
  expect(state().accounts.a?.statusDetail).toBeUndefined(); expect(state().accounts.b?.status).toBe('online')
})

it.each(['manual', 'unverified', 'pending', 'offline', 'dashboard', 'signed-out', 'unknown', 'missing', 'metadata-error'])('skips ineligible %s', async reason => {
  const a = state().accounts.a!
  if (reason === 'manual') await state().disconnectAccount('a')
  if (reason === 'unverified' || reason === 'pending' || reason === 'offline') useBotStore.setState({ accounts: { a: { ...a, ...(reason === 'unverified' ? { connectionGate: reason } : reason === 'pending' ? { pending: true } : { status: 'offline' }) } } })
  if (reason === 'dashboard') list.mockResolvedValueOnce([{ ...live, authMode: 'dashboard' }])
  if (reason === 'signed-out') list.mockResolvedValueOnce([{ ...live, signedIn: false }])
  if (reason === 'unknown') list.mockResolvedValueOnce([{ ...live }])
  if (reason === 'missing') list.mockResolvedValueOnce([])
  if (reason === 'metadata-error') list.mockRejectedValueOnce(new Error('fixture'))
  emit('offline'); emit('online'); await tick(); expect(probe).not.toHaveBeenCalled()
  expect(state().accounts.a?.connectionGate).not.toBe('network-lost')
})

it.each(['switch-back', 'remove-and-readd', 'disconnect', 'dispose'])('abandons slow metadata on %s', async change => {
  const slow = deferred<typeof rows>(); list.mockImplementationOnce(() => slow.promise)
  emit('offline'); emit('online'); await tick()
  if (change === 'switch-back') { useBotStore.setState({ selectedBotId: 'b' }); useBotStore.setState({ selectedBotId: 'a' }) }
  if (change === 'remove-and-readd') { useBotStore.setState({ accounts: {} }); useBotStore.setState({ accounts: { a: account('a') } }) }
  if (change === 'disconnect') await state().disconnectAccount('a')
  if (change === 'dispose') { stop(); stop = () => {} }
  slow.resolve(rows); await tick(); expect(probe).not.toHaveBeenCalled(); expect(state().accounts.a?.connectionGate).not.toBe('network-lost')
})

it.each(['switch', 'remove', 'offline-again', 'dispose'])('a late live result after %s is not published', async change => {
  const slow = deferred<typeof live>(); probe.mockImplementationOnce(() => slow.promise)
  emit('offline'); emit('online'); await tick(); expect(probe.mock.calls).toEqual([['a']])
  if (change === 'switch') { useBotStore.setState({ selectedBotId: 'b' }); useBotStore.setState({ selectedBotId: 'a' }) }
  if (change === 'remove') useBotStore.setState({ accounts: { b: state().accounts.b! } })
  if (change === 'offline-again') emit('offline')
  if (change === 'dispose') { stop(); stop = () => {} }
  slow.resolve(live); await tick()
  expect(state().accounts.a?.status).not.toBe('online'); expect(state().accounts.b?.status).toBe('online')
  if (change === 'offline-again') { emit('online'); await tick(); expect(probe.mock.calls).toEqual([['a'], ['a']]); expect(state().accounts.a?.status).toBe('online') }
})

it('defers a second real recovery until an obsolete probe settles; manual disconnect during outage wins', async () => {
  const slow = deferred<typeof live>(); probe.mockImplementationOnce(() => slow.promise)
  emit('offline'); emit('online'); await tick(); emit('offline'); emit('online'); emit('online'); await tick()
  expect(probe.mock.calls).toEqual([['a']]); slow.resolve(live); await tick(); expect(probe.mock.calls).toEqual([['a'], ['a']])
  emit('offline'); await tick(); await state().disconnectAccount('a'); emit('online'); await tick()
  expect(state().accounts.a?.connectionGate).toBe('manual'); expect(probe.mock.calls).toHaveLength(2)
})

it.each(['during', 'after'] as const)('rechecks a failed startup connection once when online arrives %s its probe', async timing => {
  const check = deferred<typeof live>()
  probe.mockImplementationOnce(() => check.promise)
  useBotStore.setState(s => ({ accounts: { ...s.accounts, a: { ...s.accounts.a!, status: 'offline', connectionGate: 'unverified' } } }))
  const first = state().connectAccount('a', 'auto')
  if (timing === 'during') emit('online')
  check.resolve({ ...live, signedIn: false })
  await first
  if (timing === 'after') {
    expect(state().accounts.a?.connectionGate).toBe('unverified')
    emit('online')
  }
  await tick()
  emit('online'); await tick()
  expect(probe.mock.calls).toEqual([['a'], ['a']])
  expect(state().accounts.a?.status).toBe('online')
  expect(state().accounts.a?.connectionGate).toBeUndefined()
  expect(rpc).not.toHaveBeenCalled()
})

it('probes non-manual error/offline API-Key accounts on hermes:system-resume and skips manual or dashboard accounts', async () => {
  const manual = { ...account('c'), status: 'offline' as const, connectionGate: 'manual' as const }
  const dash = { ...account('d'), status: 'error' as const }
  useBotStore.setState({
    bots: [bot('a'), bot('b'), bot('c'), bot('d')],
    selectedBotId: 'a',
    accounts: {
      a: { ...account('a'), status: 'error' },
      b: { ...account('b'), status: 'offline' },
      c: manual,
      d: dash
    }
  })
  list.mockResolvedValueOnce([
    { signedIn: true, accountId: 'a', baseUrl: 'fixture', hasApiKey: true },
    { signedIn: true, accountId: 'b', baseUrl: 'fixture', authMode: 'api-key', hasApiKey: false },
    { signedIn: true, accountId: 'c', baseUrl: 'fixture', hasApiKey: true },
    { signedIn: true, accountId: 'd', baseUrl: 'fixture', authMode: 'dashboard' }
  ])
  probe.mockImplementation(async (id: string) => ({ signedIn: true, accountId: id, baseUrl: 'fixture' }))

  emit('hermes:system-resume')
  await tick()

  expect(probe.mock.calls).toEqual([['a'], ['b']])
  expect(state().accounts.a?.status).toBe('online')
  expect(state().accounts.b?.status).toBe('online')
  expect(state().accounts.c?.connectionGate).toBe('manual')
  expect(state().accounts.d?.status).toBe('error')
})

it('cancels in-flight hermes:system-resume metadata lookup when offline fires before it settles', async () => {
  useBotStore.setState({
    accounts: {
      a: { ...account('a'), status: 'error' },
      b: account('b')
    }
  })
  const slow = deferred<typeof rows>()
  list.mockImplementationOnce(() => slow.promise)

  emit('hermes:system-resume')
  emit('offline')
  slow.resolve(rows)
  await tick()

  expect(probe).not.toHaveBeenCalled()
})
