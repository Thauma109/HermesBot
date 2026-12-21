import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import { sanitizePersisted } from './delivery'
import type { Bot, BotAccount } from '@/types'

const state = useBotStore.getState
const bot = (id: string, account: string): Bot => ({ id, name: id, emoji: '', description: '', platformId: 'hermes', groupId: 'g', accountIds: [account], activeAccountId: account, memory: [], notes: '', createdAt: 0, unread: 0 })
const acc = (id: string): BotAccount => ({ id, platformId: 'hermes', displayName: id, handle: 'fixture', status: 'online' })
const probe = vi.fn(async (_id: string) => ({ signedIn: true, authMode: 'api-key', baseUrl: 'fixture' }))
const rpc = vi.fn(async (_request: unknown) => ({ ok: true, data: {} }))
const a = () => state().accounts.a!
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  probe.mockClear(); rpc.mockClear()
  vi.stubGlobal('window', { electron: { hermes: { onEvent: () => () => {}, authStatus: probe, rpc, clearAuth: vi.fn(async () => {}) } } })
  useBotStore.setState({ groups: [{ id: 'g', name: 'group' }], bots: [bot('one', 'a'), bot('two', 'b')], accounts: { a: acc('a'), b: acc('b') }, messages: {}, selectedBotId: 'one' })
})
afterEach(() => { flushWorkspacePersistence(); vi.unstubAllGlobals() })

it('does not probe after a manual disconnect on switching bots/accounts, startup-style auto-connect, or reuse by another bot', async () => {
  await state().disconnectAccount('a')
  expect(rpc).toHaveBeenCalledExactlyOnceWith({ accountId: 'a', op: 'stopRun' })
  state().selectBot('two'); state().selectBot('one')
  expect(probe).not.toHaveBeenCalled() // Specifically the return-to-bot regression.
  state().addAccountsToBot('two', [{ key: 'a', accountId: 'a', displayName: 'A', handle: 'fixture' }])
  state().setActiveAccount('two', 'a')
  state().addBot({ name: 'shared', platformId: 'hermes', accounts: [{ key: 'a', accountId: 'a', displayName: 'A', handle: 'fixture' }] })
  await state().connectAccount('a', 'auto')
  expect(probe).not.toHaveBeenCalled()
  expect(a()).toMatchObject({ status: 'offline', connectionGate: 'manual', pending: false })
  await state().connectAccount('a')
  expect(probe).toHaveBeenCalledExactlyOnceWith('a', true)
  expect(a().status).toBe('online'); expect(a().connectionGate).toBeUndefined()
})

it('does not block another account, an ordinary offline account or a retry after failed disconnect', async () => {
  rpc.mockRejectedValueOnce(new Error('fixture refusal'))
  await state().disconnectAccount('a')
  expect(a().connectionGate).toBeUndefined(); expect(a().statusDetail).toBe('fixture refusal')
  state().setAccountStatus('a', 'offline'); state().selectBot('one')
  await vi.waitFor(() => expect(a().pending).toBe(false))
  await state().disconnectAccount('a'); state().setAccountStatus('b', 'offline'); state().selectBot('two')
  await vi.waitFor(() => expect(state().accounts.b?.status).toBe('online'))
  expect(probe.mock.calls).toEqual([['a'], ['b']]); expect(a().status).toBe('offline')
})

it('does not probe while stopping or during an explicit reconnect, and does not release freshness early', async () => {
  const stop = deferred<{ ok: boolean; data: object }>()
  rpc.mockReturnValueOnce(stop.promise)
  const stopping = state().disconnectAccount('a')
  await state().connectAccount('a', 'auto'); state().selectBot('two'); state().selectBot('one')
  expect(probe).not.toHaveBeenCalled(); expect(a().pending).toBe(true)
  stop.resolve({ ok: true, data: {} }); await stopping
  const fresh = deferred<Awaited<ReturnType<typeof probe>>>()
  probe.mockReturnValueOnce(fresh.promise)
  const connecting = state().connectAccount('a')
  await state().connectAccount('a', 'auto'); await state().connectAccount('a')
  state().setAccountStatus('a', 'online')
  const during = a()
  fresh.resolve({ signedIn: true, authMode: 'api-key', baseUrl: 'fixture' }); await connecting
  expect(during).toMatchObject({ status: 'offline', connectionGate: 'unverified', pending: true })
  expect(probe).toHaveBeenCalledExactlyOnceWith('a', true); expect(a().status).toBe('online'); expect(a().connectionGate).toBeUndefined()
})

it('does not leave an explicitly signed-out account eligible for network recovery', async () => {
  useBotStore.setState(s => ({ accounts: { ...s.accounts, a: { ...a(), connectionGate: 'network-lost', status: 'offline' } } }))
  await state().signOutAccount('a')
  expect(a().status).toBe('offline'); expect(a().connectionGate).toBeUndefined(); expect(probe).not.toHaveBeenCalled()
})

it('keeps the intentional offline state despite late status and message activity; other data is retained', async () => {
  await state().disconnectAccount('a')
  state().setAccountStatus('a', 'online'); state().setAccountStatus('a', 'attention')
  state().receiveMessage({ id: 'tail', accountId: 'a', conversationId: 'one', text: 'fixture', createdAt: 1 })
  expect(state().messages.one?.at(-1)?.text).toBe('fixture')
  expect(a()).toMatchObject({ status: 'offline', connectionGate: 'manual' })
  expect(probe).not.toHaveBeenCalled()
})

it('keeps manual intent distinct from persisted facts and ignores stale serialized gates', async () => {
  const saved = vi.fn(); vi.stubGlobal('localStorage', { setItem: saved, getItem: () => null })
  await state().disconnectAccount('a'); flushWorkspacePersistence()
  expect(JSON.parse(saved.mock.calls.at(-1)![1]).state.accounts.a).not.toHaveProperty('connectionGate')
  const restored = sanitizePersisted({ accounts: { a: { ...a(), connectionGate: 'manual' as const } } }).accounts.a
  expect(restored.connectionGate).toBe('unverified') // fresh renderer check, not a restored manual hold
  useBotStore.setState({ accounts: { a: restored } })
  await state().connectAccount('a', 'auto')
  expect(probe).toHaveBeenCalledExactlyOnceWith('a')
  expect(a().connectionGate).toBeUndefined()
})

it.each(['network-lost', 'unverified'] as const)('only clears %s on a fresh live connect result, not a passive event or failed probe', async gate => {
  useBotStore.setState(s => ({ accounts: { ...s.accounts, a: { ...a(), connectionGate: gate, status: 'offline' } } }))
  state().setAccountStatus('a', 'online')
  expect(a().connectionGate).toBe(gate)
  probe.mockResolvedValueOnce({ signedIn: false, authMode: 'api-key', baseUrl: 'fixture' })
  await state().connectAccount('a', 'auto'); expect(a().status).toBe('error'); expect(a().connectionGate).toBe(gate)
  await state().connectAccount('a', 'auto'); expect(a().status).toBe('online'); expect(a().connectionGate).toBeUndefined()
})
