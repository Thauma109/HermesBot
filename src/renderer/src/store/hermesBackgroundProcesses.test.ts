import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type * as React from 'react'
import type { StateCreator } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { HermesRpcRequest, HermesRpcResponse } from '@shared/ipc'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from './botStore'
import { beginBackgroundDetailRead, useHermesBackgroundProcessCount, useHermesBackgroundProcessPolling } from './hermesBackgroundProcesses'
import { invalidateHermesLogin } from './hermesLogin'

const fixture = vi.hoisted(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  return {
    rpc: vi.fn<(request: HermesRpcRequest) => Promise<HermesRpcResponse>>(),
    cleanup: undefined as (() => void) | undefined
  }
})
vi.mock('react', async original => ({ ...await original<typeof React>(),
  useEffect: (effect: () => void | (() => void)) => { fixture.cleanup = effect() || undefined } }))
vi.mock('zustand', () => {
  // Read live selector snapshots without mounting a DOM; subscriptions use real Zustand stores.
  const bind = (init: StateCreator<unknown>) => {
    const store = createStore(init)
    return Object.assign((select: (state: unknown) => unknown) => select(store.getState()), store)
  }
  return { create: (init?: StateCreator<unknown>) => init ? bind(init) : bind }
})

const failure: HermesRpcResponse = { ok: false, status: 503, message: 'unavailable' }
const ok = (data: number | 'unsupported'): HermesRpcResponse => ({ ok: true, data })
const pending = new Set<(response: HermesRpcResponse) => void>()
function deferred() {
  let resolve!: (response: HermesRpcResponse) => void
  // The renderer's ES2023 library does not expose Promise.withResolvers.
  const response = new Promise<HermesRpcResponse>(done => {
    resolve = (result) => { pending.delete(resolve); done(result) }
    pending.add(resolve)
  })
  return { response, resolve }
}
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const bot = (id: string, activeSessionId: string | undefined = id): Bot => ({
  id, activeSessionId, activeAccountId: id, name: id, emoji: '', description: '', platformId: 'hermes', groupId: 'g',
  accountIds: [id], memory: [], notes: '', createdAt: 0, unread: 0
})
const account = (id: string, status: BotAccount['status'] = 'online'): BotAccount => ({
  id, platformId: 'hermes', handle: id, displayName: id, status
})
const calls = (accountId?: string) => fixture.rpc.mock.calls.flatMap(([req]) =>
  req.op === 'sessionBackgroundProcesses' && (!accountId || req.accountId === accountId) ? [req.sessionId] : [])
const count = useHermesBackgroundProcessCount
const start = useHermesBackgroundProcessPolling
const set = useBotStore.setState
let page: EventTarget & { hidden: boolean }

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  page = Object.assign(new EventTarget(), { hidden: false })
  vi.stubGlobal('document', page)
  vi.stubGlobal('window', Object.assign(new EventTarget(), { electron: { hermes: { rpc: fixture.rpc } } }))
  fixture.rpc.mockReset().mockResolvedValue(ok(0))
  set({ bots: [], accounts: {}, selectedBotId: null, settingsOpen: false, deletedHermesSessions: new Map(), typing: {} })
})
afterEach(async () => {
  fixture.cleanup?.()
  fixture.cleanup = undefined
  for (const resolve of pending) resolve(failure)
  await tick()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('prioritizes the selected row and uses two seats for eligible status sessions, including background previews', async () => {
  const background = bot('background'), selected = bot('selected'), next = bot('next'), last = bot('last')
  const preview = { ...bot('preview'), activeSessionId: undefined,
    hermesPreview: { sessionId: 'stored-preview', text: '', createdAt: 0 } }
  const rows = [background, last, next, selected, preview, bot('draft', 'draft_pending'), bot('unsafe', 'bad/id'),
    bot('offline'), { ...bot('missing'), hermesProfileMissing: true as const },
    { ...preview, id: 'local', hermesSessionKey: 'local-key' }, { ...bot('none'), activeSessionId: undefined }, bot('unbound')]
  set({ bots: rows, selectedBotId: selected.id, accounts: Object.fromEntries(rows.filter(row => row.id !== 'unbound').map(row =>
    [row.activeAccountId, account(row.activeAccountId, row.id === 'offline' ? 'offline' : 'online')])) })
  const first = deferred(), second = deferred(), third = deferred()
  fixture.rpc.mockReturnValueOnce(first.response).mockReturnValueOnce(second.response).mockReturnValueOnce(third.response)
  start()
  expect(fixture.rpc).toHaveBeenNthCalledWith(1, { accountId: 'selected', op: 'sessionBackgroundProcesses', sessionId: 'selected' })
  expect(calls()).toEqual(['selected', 'background'])

  set({ selectedBotId: next.id, typing: { selected: true } })
  window.dispatchEvent(new Event('focus'))
  await tick(15_000)
  expect(calls()).toEqual(['selected', 'background'])
  first.resolve(ok(3)); await tick()
  expect(calls()).toEqual(['selected', 'background', 'next'])
  expect(count(selected)).toBe(3)
  second.resolve(ok(2)); third.resolve(ok(1)); await tick()
  expect(calls()).toEqual(['selected', 'background', 'next', 'last', 'stored-preview'])
  expect(count(background)).toBe(2)
  expect(count(next)).toBe(1)
})

it('slows consecutive idle background reads without slowing the selected Bot', async () => {
  const bots = Array.from({ length: 12 }, (_, index) => bot(`idle-${index}`))
  set({ bots, selectedBotId: bots[0]!.id,
    accounts: Object.fromEntries(bots.map(row => [row.activeAccountId, account(row.activeAccountId)])) })
  start()
  await tick(59_999)
  expect(calls()).toHaveLength(38)
  expect(calls(bots[0]!.id)).toHaveLength(5)
  expect(calls(bots[1]!.id)).toHaveLength(3)

  window.dispatchEvent(new Event('focus'))
  await tick()
  expect(calls(bots[1]!.id)).toHaveLength(3)
  set({ selectedBotId: bots[1]!.id })
  await tick()
  expect(calls(bots[1]!.id)).toHaveLength(4)
})

it('rechecks a running session faster than idle, then clears on zero, failure, and deletion', async () => {
  const active = bot('active'), idle = bot('idle')
  const snapshots = [ok(2), ok(0), ok(1), failure, ok(4)]
  fixture.rpc.mockImplementation(async req => req.accountId === active.id ? snapshots.shift() ?? ok(0) : ok(0))
  set({ bots: [active, idle], accounts: { active: account('active'), idle: account('idle') }, selectedBotId: active.id })
  start(); await tick()
  expect(count(active)).toBe(2)
  await tick(3_999)
  expect(calls()).toEqual(['active', 'idle'])
  await tick(1)
  expect(calls()).toEqual(['active', 'idle', 'active'])
  expect(count(active)).toBe(0)
  await tick(8_000)
  expect(calls()).toEqual(['active', 'idle', 'active', 'idle'])
  await tick(4_000)
  expect(count(active)).toBe(1)
  await tick(4_000)
  expect(count(active)).toBe(0)
  window.dispatchEvent(new Event('focus')); await tick(1_000)
  expect(calls('active')).toHaveLength(4)
  window.dispatchEvent(new Event('online')); await tick()
  expect(count(active)).toBe(4)
  set({ deletedHermesSessions: new Map([[active.id, new Set([active.id])]]) })
  expect(count(active)).toBe(0)
  await tick(4_000)
  expect(calls('active')).toHaveLength(5)
})

it.each(['session', 'account'])('retires a stale read across A → B → A changes of %s', async (change) => {
  const a = bot('a'), alternate = account('other-account')
  const b = change === 'session' ? { ...a, activeSessionId: 'other-session' } :
    { ...a, activeAccountId: alternate.id, accountIds: [alternate.id] }
  const prior = deferred(), fresh = deferred()
  fixture.rpc.mockReturnValueOnce(prior.response).mockResolvedValueOnce(ok(4)).mockReturnValueOnce(fresh.response)
  set({ bots: [a], selectedBotId: a.id, accounts: { a: account('a'), [alternate.id]: alternate } })
  start()
  set({ bots: [b] }); await tick()
  expect(count(b)).toBe(4)
  set({ bots: [a] })
  expect(count(b)).toBe(0)
  expect(count(a)).toBe(0)
  expect(fixture.rpc).toHaveBeenCalledTimes(2)
  prior.resolve(ok(9)); await tick()
  expect(fixture.rpc).toHaveBeenCalledTimes(3)
  expect(count(a)).toBe(0)
  fresh.resolve(ok(2)); await tick()
  expect(count(a)).toBe(2)
})

it('clears on relogin and disconnect while keeping other bots and rejecting in-flight old-login replies', async () => {
  const a = bot('a'), sibling = bot('sibling')
  const old = deferred(), current = deferred()
  const replies = [Promise.resolve(ok(2)), old.response, current.response, Promise.resolve(ok(5))]
  fixture.rpc.mockImplementation(req => req.accountId === a.id ? replies.shift() ?? Promise.resolve(ok(0)) : Promise.resolve(ok(1)))
  set({ bots: [a, sibling], selectedBotId: a.id, accounts: { a: account('a'), sibling: account('sibling') } })
  start(); await tick(4_000)
  expect(count(a)).toBe(2)
  expect(count(sibling)).toBe(1)
  invalidateHermesLogin([a.id])
  expect(count(a)).toBe(0)
  expect(count(sibling)).toBe(1)
  expect(calls(a.id)).toHaveLength(3)
  old.resolve(ok(9)); await tick()
  expect(count(a)).toBe(0)
  current.resolve(ok(3)); await tick()
  expect(count(a)).toBe(3)

  set(state => ({ accounts: { ...state.accounts, a: { ...account('a'), pending: true } } }))
  expect(count(a)).toBe(0)
  set(state => ({ accounts: { ...state.accounts, a: account('a', 'offline') } }))
  await tick(4_000)
  expect(calls(a.id)).toHaveLength(3)
  expect(count(sibling)).toBe(1)
  set(state => ({ accounts: { ...state.accounts, a: account('a') } })); await tick()
  expect(count(a)).toBe(5)
})

it('pauses while hidden, wakes on visibility, and keeps unsupported backoff across focus and session switches', async () => {
  const oldGateway = bot('legacy'), normal = bot('modern')
  fixture.rpc.mockImplementation(async req => req.accountId === oldGateway.id ? ok('unsupported') : ok(0))
  const changed = { ...oldGateway, activeSessionId: 'another' }
  set({ bots: [oldGateway, normal], selectedBotId: oldGateway.id, accounts: { legacy: account('legacy'), modern: account('modern') } })
  page.hidden = true
  start(); await tick(60_000)
  expect(calls()).toEqual([])
  page.hidden = false; page.dispatchEvent(new Event('visibilitychange')); await tick()
  expect(calls()).toEqual(['legacy', 'modern'])
  set({ bots: [changed, normal], selectedBotId: normal.id }); await tick()
  set({ selectedBotId: changed.id }); window.dispatchEvent(new Event('focus')); await tick(119_999)
  expect(calls('legacy')).toEqual(['legacy'])
  expect(calls('modern').length).toBeGreaterThan(1)
  expect(count(changed)).toBe(0)
  await tick(1)
  expect(calls('legacy')).toEqual(['legacy', 'another'])
  fixture.rpc.mockImplementation(async req => ok(req.accountId === oldGateway.id ? 2 : 0))
  invalidateHermesLogin([oldGateway.id]); await tick()
  expect(calls('legacy')).toEqual(['legacy', 'another', 'another'])
  expect(count(changed)).toBe(2)

  page.hidden = true; page.dispatchEvent(new Event('visibilitychange')); await tick(60_000)
  expect(calls('legacy')).toHaveLength(3)
  page.hidden = false; page.dispatchEvent(new Event('visibilitychange')); await tick()
  expect(calls('legacy')).toHaveLength(4)
})

it('does not duplicate a pending read on effect remount or publish its disposed result', async () => {
  const a = bot('remount'), retired = deferred(), live = deferred()
  fixture.rpc.mockReturnValueOnce(retired.response).mockReturnValueOnce(live.response)
  set({ bots: [a], selectedBotId: a.id, accounts: { [a.id]: account(a.id) } })
  start(); fixture.cleanup?.(); start()
  expect(calls()).toEqual(['remount'])
  retired.resolve(ok(8)); await tick()
  expect(calls()).toEqual(['remount', 'remount'])
  expect(count(a)).toBe(0)
  live.resolve(ok(2)); await tick()
  expect(count(a)).toBe(2)
})

it('publishes an empty refreshed detail list immediately and rejects an older pending positive poll', async () => {
  const active = bot('active'), stalePoll = deferred()
  fixture.rpc.mockResolvedValueOnce(ok(1)).mockReturnValueOnce(stalePoll.response)
  set({ bots: [active], accounts: { active: account('active') }, selectedBotId: active.id })
  start(); await tick(4_000)
  expect(count(active)).toBe(1)
  beginBackgroundDetailRead(active.id, active.activeAccountId, active.activeSessionId!)(0)
  expect(count(active)).toBe(0)
  stalePoll.resolve(ok(1))
  await tick()
  expect(count(active)).toBe(0)
  expect(calls()).toHaveLength(2)
})

it('ignores details from a previous login and lets a fresh read update the running count', async () => {
  const active = bot('active')
  fixture.rpc.mockResolvedValue(ok(2))
  set({ bots: [active], accounts: { active: account('active') }, selectedBotId: active.id })
  start(); await tick()
  const prior = beginBackgroundDetailRead(active.id, active.activeAccountId, active.activeSessionId!)
  invalidateHermesLogin([active.activeAccountId])
  await tick()
  prior(0)
  expect(count(active)).toBe(2)
  beginBackgroundDetailRead(active.id, active.activeAccountId, active.activeSessionId!)(1)
  expect(count(active)).toBe(1)
})

it('rejects an older empty list after a newer poll confirms the same positive count', async () => {
  const active = bot('active')
  fixture.rpc.mockResolvedValue(ok(2))
  set({ bots: [active], selectedBotId: active.id, accounts: { active: account('active') } })
  start(); await tick()
  const publish = beginBackgroundDetailRead(active.id, active.activeAccountId, active.activeSessionId!)
  await tick(4_000)
  expect(calls('active')).toHaveLength(2)
  expect(publish(0)).toBe(false)
  expect(count(active)).toBe(2)
  expect(publish(2)).toBe(true)
})

it.each([ok(0), failure])('keeps an open details reader usable after a zero or failed poll %j', async reply => {
  const active = bot('active')
  fixture.rpc.mockResolvedValueOnce(ok(1)).mockResolvedValueOnce(reply).mockResolvedValue(ok(1))
  set({ bots: [active], selectedBotId: active.id, accounts: { active: account('active') } })
  start(); await tick(4_000)
  expect(count(active)).toBe(0)
  const update = () => beginBackgroundDetailRead('active', 'active', 'active')
  expect(update()(0)).toBe(true)
  expect(update()(1)).toBe(true)
  expect(count(active)).toBe(1)
  await tick(4_000)
  expect(calls('active')).toHaveLength(3)
  const old = update()
  set({ bots: [{ ...active, activeSessionId: 'other' }] })
  expect(old(5)).toBe(false)
})

it('immediately re-polls failed and idle targets on hermes:system-resume', async () => {
  const active = bot('active')
  fixture.rpc.mockResolvedValueOnce(failure).mockResolvedValueOnce(ok(3))
  set({ bots: [active], selectedBotId: active.id, accounts: { active: account('active') } })
  start()
  await tick()
  expect(calls('active')).toHaveLength(1)
  expect(count(active)).toBe(0)

  // Focus does not bypass failed backoff, but hermes:system-resume does
  window.dispatchEvent(new Event('focus'))
  await tick(1_000)
  expect(calls('active')).toHaveLength(1)

  window.dispatchEvent(new Event('hermes:system-resume'))
  await tick()
  expect(calls('active')).toHaveLength(2)
  expect(count(active)).toBe(3)
})
