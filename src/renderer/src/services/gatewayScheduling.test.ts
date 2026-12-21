import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { markHermesAuthExpired, clearHermesAuthExpired, invalidateHermesLogin } from '@/store/hermesLogin'
import type { Bot, BotAccount } from '@/types'
import { startGatewayConnections } from './gatewayScheduling'
import { pollBackgroundSidebarSessions, refreshDashboardProfiles, subscribeHermesProfileSync } from './hermesProfiles'

const original = useBotStore.getState()
let stop: (() => void) | undefined

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  stop?.()
  stop = undefined
  clearHermesAuthExpired(['*'])
  useBotStore.setState(original)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function prepare(ids: string[], online = false) {
  const bots: Bot[] = ids.map(id => ({
    id, name: id, groupId: id[0], emoji: '', description: '', accountIds: [id], activeAccountId: id,
    platformId: 'hermes', notes: '', memory: [], createdAt: 0, unread: 0, activeSessionId: 's-' + id,
    hermesFace: { accountId: id, group: id[0], profile: id, title: id, shape: 'round', color: 'ink', animated: false }
  }))
  const accounts: Record<string, BotAccount> = {}
  for (const id of ids) {
    accounts[id] = {
      id, platformId: 'hermes', displayName: id, handle: '', status: online ? 'online' : 'offline',
      connectionGate: online ? undefined : 'unverified'
    }
  }
  useBotStore.setState({ bots, accounts, selectedBotId: ids[0], messages: {}, typing: {} })
}

const success = (accountId: string) => ({
  accountId, baseUrl: 'https://unit.invalid', signedIn: true, authMode: 'dashboard', dashboardGroup: accountId[0]
})
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
function mount(bridge: object) {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { electron: { hermes: { onEvent: () => () => {}, ...bridge } } }))
}

it('starts the selected Bot first and gives another gateway a slot within the three startup probes', async () => {
  prepare(['a0', 'a1', 'a2', 'b0'])
  useBotStore.setState({ selectedBotId: 'a2' })
  const authStatus = vi.fn(async (id: string) => {
    if (id.startsWith('a')) await wait(15_000)
    return success(id)
  })
  mount({ authStatus })
  stop = startGatewayConnections()
  expect(authStatus.mock.calls.map(([id]) => id)).toEqual(['a2', 'b0', 'a0'])
  await vi.advanceTimersByTimeAsync(1)
  expect(useBotStore.getState().accounts.b0.status).toBe('online')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(authStatus).toHaveBeenCalledTimes(4)
})

it.each(['online', 'hermes:system-resume', 'expired', 'offline', 'manual'])('handles %s before the startup probe finishes', async event => {
  prepare(['a0'])
  const authStatus = vi.fn(async () => success('a0')).mockImplementationOnce(async () => {
    await wait(100)
    return { ...success('a0'), signedIn: false, error: 'timeout' }
  })
  mount({ authStatus })
  stop = startGatewayConnections()
  expect(useBotStore.getState().accounts.a0.pending).toBe(true)
  window.dispatchEvent(new Event(event === 'hermes:system-resume' ? event : 'online'))
  if (event === 'offline') window.dispatchEvent(new Event('offline'))
  if (event === 'expired') markHermesAuthExpired(['a0'])
  if (event === 'manual') useBotStore.getState().completeAccountLogin('a0', false, 'disconnect')
  await vi.advanceTimersByTimeAsync(125_000)
  const recover = event === 'online' || event === 'hermes:system-resume'
  expect(authStatus).toHaveBeenCalledTimes(recover ? 2 : 1)
  if (recover) expect(useBotStore.getState().accounts.a0.status).toBe('online')
})

it('retries a fast failure without waiting for another gateway to settle', async () => {
  prepare(['b0', 'a0'])
  let recovering = false
  const calls: number[] = []
  mount({ authStatus: async (id: string) => {
    if (!recovering) return success(id)
    if (id === 'a0') await wait(15_000)
    if (id === 'b0') calls.push(Date.now())
    return id === 'b0' && calls.length === 1 ? { ...success(id), signedIn: false, error: 'timeout' } : success(id)
  } })
  stop = startGatewayConnections()
  await vi.advanceTimersByTimeAsync(1)
  for (const id of ['a0', 'b0']) useBotStore.getState().setAccountStatus(id, 'error', 'offline')
  recovering = true
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(3_000)
  expect(calls[1] - calls[0]).toBe(2_500)
  expect(useBotStore.getState().accounts.b0.status).toBe('online')
  await vi.advanceTimersByTimeAsync(15_000)
})

it('polls the next gateway before the first has fallen back to individual Bot previews', async () => {
  const ids = [...Array.from({ length: 8 }, (_, i) => 'a' + i), 'b0']
  prepare(['c0', ...ids], true)
  const rpc = vi.fn(async ({ accountId }: { accountId: string }) => {
    if (accountId.startsWith('a')) await wait(14_500)
    return { ok: false }
  })
  mount({ rpc })
  const refresh = vi.fn(async () => { await wait(100) })
  useBotStore.setState({ refreshHermesChat: refresh })
  const work = pollBackgroundSidebarSessions({ ids, lastRead: new Map(), wake: false, isDisposed: () => false })
  expect(rpc.mock.calls.map(([req]) => req.accountId)).toEqual(['a0', 'b0'])
  await vi.advanceTimersByTimeAsync(15_000)
  await work
  expect(refresh).toHaveBeenCalledTimes(9)
})

it.each(['wake', 'retry'])('limits simultaneous %s checks and rechecks a queued manual disconnect', async phase => {
  const ids = ['a0', 'a1', 'a2', 'b0', 'c0']
  prepare(ids)
  const probes: string[] = []
  let recovering = false
  const failed = new Set<string>()
  mount({ authStatus: async (id: string) => {
    if (!recovering) return success(id)
    if (phase === 'retry' && !failed.has(id)) {
      failed.add(id)
      return { ...success(id), signedIn: false, error: 'timeout' }
    }
    probes.push(id)
    await wait(500)
    return success(id)
  } })
  stop = startGatewayConnections()
  await vi.advanceTimersByTimeAsync(1)
  for (const id of ids) useBotStore.getState().setAccountStatus(id, 'error', 'offline')
  recovering = true
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(phase === 'retry' ? 2_501 : 1)
  expect(probes).toEqual(['a0', 'b0', 'c0'])
  useBotStore.getState().completeAccountLogin('a1', false, 'disconnect')
  await vi.advanceTimersByTimeAsync(1_100)
  expect(probes).toEqual(['a0', 'b0', 'c0', 'a2'])
})

it('shares the three startup slots with deferred wake probes and drops retries invalidated by offline', async () => {
  prepare(['a0', 'b0', 'c0', 'd0'])
  const calls: string[] = []
  mount({ authStatus: async (id: string) => {
    calls.push(id)
    await wait(id === 'a0' ? 10 : 500)
    return { ...success(id), signedIn: false, error: 'timeout' }
  } })
  stop = startGatewayConnections()
  window.dispatchEvent(new Event('online'))
  window.dispatchEvent(new Event('hermes:system-resume'))
  await vi.advanceTimersByTimeAsync(11)
  expect(calls).toEqual(['a0', 'b0', 'c0', 'd0'])
  window.dispatchEvent(new Event('offline'))
  await vi.advanceTimersByTimeAsync(5_000)
  expect(calls).toEqual(['a0', 'b0', 'c0', 'd0'])
})

function profileBridge(ids: string[], authStatus: (id: string) => Promise<unknown>) {
  const rows = ids.map(id => ({ ...success(id), dashboardProfile: id }))
  mount({
    authStatus,
    listAccounts: async () => rows,
    syncProfiles: async (id: string) => [{
      accountId: id, group: id[0], profile: id, title: id, shape: 'round', color: 'ink', animated: false
    }]
  })
}

it('uses the same three startup slots across a remount', async () => {
  const ids = ['a0', 'b0', 'c0', 'd0', 'e0', 'f0']
  prepare(ids)
  const check = vi.fn(async (id: string) => {
    await wait(500)
    return success(id)
  })
  mount({ authStatus: check })
  const unmount = startGatewayConnections()
  unmount()
  stop = startGatewayConnections()
  await vi.advanceTimersByTimeAsync(1)
  const initialCalls = check.mock.calls.length
  await vi.advanceTimersByTimeAsync(1001)
  expect(initialCalls).toBe(3)
  expect(check.mock.calls.map(([id]) => id).sort()).toEqual(ids)
  expect(ids.every(id => useBotStore.getState().accounts[id]?.status === 'online')).toBe(true)
})

it.each([true, false])('rechecks once when profile sync precedes startup failure (healthy=%s)', async healthy => {
  prepare(['a0'])
  const fail = (id: string) => ({ ...success(id), signedIn: false, error: 'HTTP 503' })
  const check = vi.fn(async (id: string) => healthy ? success(id) : fail(id)).mockImplementationOnce(async id => {
    await wait(500)
    return fail(id)
  })
  profileBridge(['a0'], check)
  stop = startGatewayConnections(subscribeHermesProfileSync)
  await refreshDashboardProfiles()
  await vi.advanceTimersByTimeAsync(501)
  expect(check).toHaveBeenCalledTimes(2)
  expect(useBotStore.getState().accounts.a0.status).toBe(healthy ? 'online' : 'error')
  await vi.advanceTimersByTimeAsync(5000)
  expect(check).toHaveBeenCalledTimes(2)
})

it.each([false, true])('rechecks a startup failure after successful profile sync (early online=%s)', async early => {
  prepare(['a0'])
  let healthy = false
  const check = vi.fn(async (id: string) =>
    healthy ? success(id) : { ...success(id), signedIn: false, error: 'HTTP 503' })
  profileBridge(['a0'], check)
  stop = startGatewayConnections(subscribeHermesProfileSync)
  await vi.advanceTimersByTimeAsync(1)
  if (early) window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(5_000)
  expect(useBotStore.getState().accounts.a0.status).toBe('error')
  const previous = check.mock.calls.length
  healthy = true
  await refreshDashboardProfiles()
  await vi.advanceTimersByTimeAsync(1)
  await refreshDashboardProfiles()
  expect(check).toHaveBeenCalledTimes(previous + 1)
  expect(useBotStore.getState().accounts.a0.status).toBe('online')
  expect(useBotStore.getState().accounts.a0.connectionGate).toBeUndefined()
})

it.each([0, 2])('shares three probes between %i existing accounts and first imports', async existing => {
  const ids = ['a0', 'b0', 'c0', 'd0', 'e0', 'f0']
  prepare(ids.slice(0, existing))
  const check = vi.fn(async (id: string) => {
    await wait(500)
    return success(id)
  })
  profileBridge(ids, check)
  stop = startGatewayConnections(subscribeHermesProfileSync)
  await refreshDashboardProfiles()
  await refreshDashboardProfiles()
  expect(check).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(1001)
  expect(check.mock.calls.map(([id]) => id).sort()).toEqual(ids)
  expect(ids.every(id => useBotStore.getState().accounts[id]?.status === 'online')).toBe(true)
})

it('skips invalidated import probes and does not reuse a disposed sync listener', async () => {
  const ids = ['a0', 'b0', 'c0', 'd0', 'e0', 'f0']
  prepare([])
  const check = vi.fn(async (id: string) => {
    await wait(500)
    return success(id)
  })
  profileBridge(ids, check)
  stop = startGatewayConnections(subscribeHermesProfileSync)
  await refreshDashboardProfiles()
  useBotStore.getState().completeAccountLogin('d0', false, 'disconnect')
  markHermesAuthExpired(['e0'])
  useBotStore.setState(state => ({
    bots: state.bots.map(bot => bot.activeAccountId === 'f0' ? { ...bot, hermesProfileMissing: true } : bot)
  }))
  await vi.advanceTimersByTimeAsync(1_001)
  expect(check.mock.calls.map(([id]) => id)).toEqual(ids.slice(0, 3))
  stop()
  stop = undefined
  useBotStore.getState().setAccountStatus('a0', 'error')
  await refreshDashboardProfiles()
  expect(check).toHaveBeenCalledTimes(3)
})

it('does not bypass the import limit on row selection or start a queued probe for a replaced login', async () => {
  const ids = ['a0', 'b0', 'c0', 'd0', 'e0']
  prepare([])
  const check = vi.fn(async (id: string) => {
    await wait(500)
    return success(id)
  })
  profileBridge(ids, check)
  stop = startGatewayConnections(subscribeHermesProfileSync)
  await refreshDashboardProfiles()
  const state = useBotStore.getState()
  state.selectBot(state.bots.find(bot => bot.activeAccountId === 'd0')!.id)
  expect(check).toHaveBeenCalledTimes(3)
  invalidateHermesLogin(['e0'])
  await vi.advanceTimersByTimeAsync(1001)
  expect(check.mock.calls.map(([id]) => id)).toEqual(ids.slice(0, 4))
})

it('does not treat a partial roster or failed recheck as proof that all siblings are online', async () => {
  prepare(['a0', 'a1'])
  const check = vi.fn(async (id: string) => ({ ...success(id), signedIn: false, error: 'HTTP 503' }))
  profileBridge(['a0', 'a1'], check)
  stop = startGatewayConnections(subscribeHermesProfileSync)
  await vi.advanceTimersByTimeAsync(25_000)
  check.mockClear()
  await refreshDashboardProfiles()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(check.mock.calls).toEqual([['a0']])
  const { accounts } = useBotStore.getState()
  expect(accounts.a0.status).toBe('error')
  expect(accounts.a1.status).toBe('error')
})

it('does not let a stale offline ticket block profile-sync rechecks or row selection', async () => {
  const ids = ['a0', 'b0', 'c0', 'd0']
  prepare(ids, true)
  for (const id of ids) useBotStore.getState().setAccountStatus(id, 'error')
  const check = vi.fn(async (id: string) => {
    if (id !== 'd0') await wait(500)
    return success(id)
  })
  profileBridge(ids, check)
  stop = startGatewayConnections(subscribeHermesProfileSync)
  await vi.advanceTimersByTimeAsync(501)
  check.mockClear()
  for (const id of ids) useBotStore.getState().setAccountStatus(id, 'error')
  window.dispatchEvent(new Event('online'))
  expect(check.mock.calls.map(([id]) => id)).toEqual(['a0', 'b0', 'c0'])
  // Going offline invalidates the queued d0 ticket while a0/b0/c0 still occupy all slots.
  window.dispatchEvent(new Event('offline'))
  await refreshDashboardProfiles()
  await vi.advanceTimersByTimeAsync(501)
  expect(check.mock.calls.map(([id]) => id)).toEqual(['a0', 'b0', 'c0', 'd0'])
  expect(useBotStore.getState().accounts.d0.status).toBe('online')
  // A second offline stale ticket also must not suppress selecting d0.
  check.mockClear()
  for (const id of ids) useBotStore.getState().setAccountStatus(id, 'error')
  window.dispatchEvent(new Event('online'))
  window.dispatchEvent(new Event('offline'))
  useBotStore.getState().selectBot('d0')
  expect(check.mock.calls.map(([id]) => id)).toEqual(['a0', 'b0', 'c0', 'd0'])
  await vi.advanceTimersByTimeAsync(501)
  // A login version change invalidates d0's queued ticket without changing wake;
  // neither profile sync nor row selection may be blocked by that dead ticket.
  useBotStore.setState({ selectedBotId: 'a0' })
  check.mockClear()
  for (const id of ids) useBotStore.getState().setAccountStatus(id, 'error')
  window.dispatchEvent(new Event('online'))
  expect(check.mock.calls.map(([id]) => id)).toEqual(['a0', 'b0', 'c0'])
  invalidateHermesLogin(['d0'])
  await refreshDashboardProfiles()
  await vi.advanceTimersByTimeAsync(501)
  expect(check.mock.calls.map(([id]) => id)).toEqual(['a0', 'b0', 'c0', 'd0'])
  expect(useBotStore.getState().accounts.d0.status).toBe('online')
})

it.each(['cold-start', 'system-resume'] as const)('retries %s failures with bounded [2.5s, 6s, 15s] backoff and stops after 3 retries', async mode => {
  prepare(['a0'])
  let online = false
  const calls: number[] = []
  mount({
    authStatus: async (id: string) => {
      if (mode === 'system-resume' && !online) return success(id)
      calls.push(Date.now())
      return { ...success(id), signedIn: false, error: 'timeout' }
    }
  })
  stop = startGatewayConnections()
  if (mode === 'system-resume') {
    await vi.advanceTimersByTimeAsync(1)
    useBotStore.getState().setAccountStatus('a0', 'error', 'sleep')
    online = true
    window.dispatchEvent(new Event('hermes:system-resume'))
  }
  await vi.advanceTimersByTimeAsync(60_000)
  expect(calls).toHaveLength(4)
  expect([calls[1]! - calls[0]!, calls[2]! - calls[1]!, calls[3]! - calls[2]!]).toEqual([2_500, 6_000, 15_000])
})

it.each(['offline', 'manual', 'expired', 'login-change', 'stop'] as const)('cancels bounded backoff retries on %s', async reason => {
  prepare(['a0'])
  const calls: number[] = []
  mount({
    authStatus: async (id: string) => {
      calls.push(Date.now())
      return { ...success(id), signedIn: false, error: 'timeout' }
    }
  })
  stop = startGatewayConnections()
  await vi.advanceTimersByTimeAsync(2_501)
  expect(calls).toHaveLength(2)
  if (reason === 'offline') window.dispatchEvent(new Event('offline'))
  if (reason === 'manual') useBotStore.getState().completeAccountLogin('a0', false, 'disconnect')
  if (reason === 'expired') markHermesAuthExpired(['a0'])
  if (reason === 'login-change') invalidateHermesLogin(['a0'])
  if (reason === 'stop') { stop(); stop = undefined }
  await vi.advanceTimersByTimeAsync(60_000)
  expect(calls).toHaveLength(2)
})
