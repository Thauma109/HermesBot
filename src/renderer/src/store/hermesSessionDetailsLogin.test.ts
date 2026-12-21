import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runHermesSlash } from '@/components/chat/hermesSlash'
import { HermesContextOverview } from '@/components/hermes/HermesContextOverview'
import { HermesSessionUsageDetails } from '@/components/hermes/HermesSessionUsageDialog'
import type { Bot, BotAccount } from '@/types'
import type { HermesRpcRequest, HermesRpcResponse } from '@shared/ipc'
import { useBotStore } from './botStore'
import { invalidateHermesLogin } from './hermesLogin'
import { refreshHermesSessionDetails, useHermesSessionDetails } from './hermesSessionDetails'
import { hermesModelTargetKey } from './prefsStore'

const fixture = vi.hoisted(() => {
  const persisted = new Map<string, string>()
  const storage = {
    getItem: (name: string) => persisted.get(name) ?? null,
    setItem: (name: string, value: string) => { persisted.set(name, value) },
    removeItem: (name: string) => { persisted.delete(name) }
  }
  vi.stubGlobal('localStorage', storage)
  return { storage, persisted, effects: [] as Array<() => void | (() => void)> }
})

vi.mock('react', async original => {
  const react = await original<typeof React>()
  return { ...react, useEffect: (effect: () => void | (() => void)) => fixture.effects.push(effect) }
})
vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  // Static renders in this harness use the live store snapshot in place of SSR's initial snapshot.
  const bind = (initializer: import('zustand').StateCreator<unknown>) => {
    const store = createStore(initializer)
    return Object.assign((select: (state: unknown) => unknown) => select(store.getState()), store)
  }
  return { create: (initializer?: import('zustand').StateCreator<unknown>) => initializer ? bind(initializer) : bind }
})
vi.mock('zustand/middleware', async original => {
  const middleware = await original<typeof import('zustand/middleware')>()
  const persist = (initializer: import('zustand').StateCreator<unknown>, options: import('zustand/middleware').PersistOptions<unknown>) =>
    middleware.persist(initializer, { storage: middleware.createJSONStorage(() => fixture.storage), ...options })
  return { ...middleware, persist }
})
vi.mock('@/components/ui/Dialog', () => ({ Dialog: ({ children }: { children: React.ReactNode }) => children }))
vi.mock('@/components/hermes/HermesProviderQuota', () => ({ HermesProviderQuota: () => null }))

const accountId = 'fixture-account', sessionId = 'reused-session'
const siblingId = 'fixture-sibling', separateId = 'fixture-separate'
const key = (id: string) => hermesModelTargetKey(id, sessionId)
const stats = { usage: { used: 123456, limit: 200000, estimated: false }, totals: { input: 555555, output: 29 }, performance: { apiCalls: 77 } }
const currentStats = { usage: { used: 1234, limit: 200000, estimated: false }, totals: { input: 3456, output: 29 }, performance: { apiCalls: 4 } }
const storageKey = 'hermes-session-details-v1'
const state = () => useHermesSessionDetails.getState()

beforeEach(() => {
  vi.stubGlobal('React', React)
  useHermesSessionDetails.setState({ sessions: {} })
  fixture.persisted.clear()
})
afterEach(() => { fixture.effects.length = 0; vi.unstubAllGlobals(); vi.stubGlobal('localStorage', fixture.storage) })

function mockBridge(rpc: (request: HermesRpcRequest) => Promise<HermesRpcResponse>) {
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
}

it('purges legacy unscoped persisted readings and persists selective login invalidation', async () => {
  fixture.persisted.set(storageKey, JSON.stringify({ state: { sessions: { [key(accountId)]: stats } }, version: 0 }))
  await useHermesSessionDetails.persist.rehydrate()
  expect(state().sessions).toEqual({})

  for (const id of [accountId, siblingId, separateId]) state().observe(id, sessionId, stats)
  invalidateHermesLogin([accountId, siblingId])
  expect(state().sessions).toEqual({ [key(separateId)]: stats })
  expect(JSON.parse(fixture.persisted.get(storageKey)!).state.sessions).toEqual({ [key(separateId)]: stats })

  invalidateHermesLogin(['*'])
  expect(state().sessions).toEqual({})
  expect(JSON.parse(fixture.persisted.get(storageKey)!).state.sessions).toEqual({})
})

it('reads immediately for a new login while the previous request is still pending', async () => {
  let completeOld!: (response: HermesRpcResponse) => void
  let completeCurrent!: (response: HermesRpcResponse) => void
  const old = new Promise<HermesRpcResponse>(resolve => { completeOld = resolve })
  const current = new Promise<HermesRpcResponse>(resolve => { completeCurrent = resolve })
  const rpc = vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(current)
  mockBridge(rpc)

  const retired = refreshHermesSessionDetails(accountId, sessionId)
  invalidateHermesLogin([accountId])
  const fresh = refreshHermesSessionDetails(accountId, sessionId)
  expect(rpc).toHaveBeenCalledTimes(2)
  completeOld({ ok: true, data: stats })
  expect(await retired).toBeUndefined()
  expect(state().sessions[key(accountId)]).toBeUndefined()
  expect(refreshHermesSessionDetails(accountId, sessionId)).toBe(fresh)
  completeCurrent({ ok: true, data: currentStats })
  expect(await fresh).toEqual(currentStats)
})

it('clears old readings in both views, refreshes the new login, and pauses when disconnected', async () => {
  const rpc = vi.fn().mockResolvedValue({ ok: true, data: {} })
  mockBridge(rpc)
  const account: BotAccount = { id: accountId, platformId: 'hermes', handle: 'fixture', displayName: 'Fixture', status: 'online' }
  const setAccount = (value: BotAccount) => useBotStore.setState({ accounts: { [accountId]: value } })
  const render = () => {
    const html = renderToStaticMarkup(React.createElement(React.Fragment, null,
      React.createElement(HermesContextOverview, { accountId, sessionId }),
      React.createElement(HermesSessionUsageDetails, { accountId, sessionId, connected: useBotStore.getState().accounts[accountId]?.status === 'online' })))
    fixture.effects.splice(0).forEach(effect => effect())
    return html
  }
  setAccount(account)
  state().observe(accountId, sessionId, stats)
  expect(render()).toContain('555,555')
  expect(rpc).toHaveBeenCalledTimes(1)
  await Promise.resolve()

  invalidateHermesLogin([accountId])
  expect(render()).not.toContain('555,555')
  expect(rpc).toHaveBeenCalledTimes(2)
  await Promise.resolve()
  expect(state().sessions[key(accountId)]).toBeUndefined()

  setAccount({ ...account, status: 'offline', connectionGate: 'manual' })
  expect(render()).toContain('连接 Hermes 后可读取会话用量')
  expect(rpc).toHaveBeenCalledTimes(2)
})

it('opens history from an unsent draft without querying session statistics', async () => {
  const rpc = vi.fn()
  mockBridge(rpc)
  const bot = { id: 'fixture-bot', activeAccountId: accountId, activeSessionId: 'draft_fixture', hermesFace: {} } as Bot
  const onUsage = vi.fn()
  await runHermesSlash({ name: 'usage', argument: '' }, { bot, typing: false, onUsage })
  expect(onUsage.mock.calls).toEqual([[undefined]])
  expect(rpc).not.toHaveBeenCalled()
})

it('prevents a delayed compression result from restoring statistics after login invalidation', async () => {
  let complete!: (response: HermesRpcResponse) => void
  mockBridge(() => new Promise(resolve => { complete = resolve }))
  const bot = { id: 'fixture-bot', activeAccountId: accountId, activeSessionId: sessionId, hermesFace: {} } as Bot
  const compress = runHermesSlash({ name: 'compress', argument: '' }, { bot, typing: false })
  invalidateHermesLogin([accountId])
  complete({ ok: true, data: { ...stats, status: 'noop' } })
  await expect(compress).rejects.toThrow('Hermes 登录已更改')
  expect(state().sessions[key(accountId)]).toBeUndefined()
})
