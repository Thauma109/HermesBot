import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HermesProviderQuota as Quota, HermesRpcRequest, HermesRpcResponse } from '@shared/ipc'
import { useBotStore } from '@/store/botStore'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import { startHermesQuotaPolling, useHermesQuotaCatalogs } from '@/store/hermesProviderQuota'
import { HermesProviderQuota, HermesSidebarQuota } from './HermesProviderQuota'

const hooks = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  refresh: undefined as (() => void) | undefined
}))
vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  const bind = (initializer: import('zustand').StateCreator<unknown>) => {
    const store = createStore(initializer)
    return Object.assign((select: (state: unknown) => unknown = state => state) => select(store.getState()), store)
  }
  return { create: (initializer?: import('zustand').StateCreator<unknown>) => initializer ? bind(initializer) : bind }
})
vi.mock('react', async original => {
  const react = await original<typeof React>()
  return {
    ...react,
    useEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect) }
  }
})
vi.mock('@/components/ui/IconButton', () => ({
  IconButton: ({ disabled, label, onClick }: { disabled: boolean; label: string; onClick: () => void }) => {
    if (label === '刷新订阅额度') hooks.refresh = disabled ? undefined : onClick
    return null
  }
}))
const accountId = 'fixture-account'
const sessionId = 'first-session'
const otherSession = 'other-session'
const fiveMinutes = 5 * 60_000
const secondAccount = 'second-account'
const quota = (remainingPercent: number, provider = 'openai-codex'): Quota => (
  { supported: true, provider, notes: [], windows: [{ label: 'Session', remainingPercent }] }
)
const gemini: Quota = { supported: true, provider: 'google-ai-ultra', notes: [], windows: [] }
const overview = (providers: Quota[], profileProvider = providers[0]?.provider): HermesRpcResponse => ({
  ok: true, data: { profileProvider, providers, providersFailed: false }
})
const overviewRequest = (id = accountId, manual = false) => ({
  accountId: id, op: 'accountQuotaOverview', ...(manual && { refresh: true })
})
const cleanups = new Set<() => void>()

function mountView(view: React.ReactElement) {
  const html = renderToStaticMarkup(view)
  const { refresh } = hooks
  hooks.refresh = undefined
  const mounted = hooks.effects.splice(0).map(effect => effect()).filter(cleanup => typeof cleanup === 'function')
  mounted.forEach(cleanup => cleanups.add(cleanup))
  return { html, refresh, unmount: () => mounted.forEach(cleanup => { if (cleanups.delete(cleanup)) cleanup() }) }
}

const mount = (session = sessionId, account = accountId, provider: string | null = 'openai-codex') =>
  mountView(React.createElement(HermesProviderQuota, { accountId: account, sessionId: session, provider }))
const sidebar = (session?: string, account?: string, accountIds = [accountId]) =>
  mountView(React.createElement(HermesSidebarQuota, { accountId: account, sessionId: session, accountIds }))

function startPolling(ids = [accountId]) {
  const stop = startHermesQuotaPolling(ids)
  cleanups.add(stop)
}

function mockBridge(rpc: (input: HermesRpcRequest) => Promise<HermesRpcResponse>) {
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
}

beforeEach(() => {
  vi.stubGlobal('React', React)
  vi.useFakeTimers()
  useBotStore.setState({ accounts: Object.fromEntries([accountId, secondAccount].map(id => [id, {
    id, platformId: 'hermes', handle: id, displayName: id, status: 'online'
  }])) })
})

afterEach(() => {
  for (const cleanup of cleanups) cleanup()
  cleanups.clear()
  hooks.effects.length = 0
  hooks.refresh = undefined
  invalidateHermesLogin(['*'])
  useBotStore.setState({ accounts: {} })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('retains a usable badge with no selected conversation and starts all online catalogs independently', async () => {
  const rpc = vi.fn().mockResolvedValue(overview([gemini]))
  mockBridge(rpc)
  expect(sidebar(undefined, undefined, []).html).toContain('data-hermes-quota-badge')
  expect(rpc).not.toHaveBeenCalled()
  startPolling([accountId, secondAccount])
  await vi.advanceTimersByTimeAsync(0)

  expect(sidebar(undefined, undefined, [accountId, secondAccount]).html).toContain('google-ai-ultra')
  expect(sidebar('gemini-session', accountId).html).toContain('data-hermes-quota-badge')
  expect(rpc.mock.calls).toEqual([[overviewRequest()], [overviewRequest(secondAccount)]])
})

it('changes the display only for known readable providers and never fetches quota on session changes', async () => {
  const modelProvider = { [sessionId]: 'openai-codex', [otherSession]: 'anthropic', gemini: 'google-ai-ultra' }
  const rpc = vi.fn(async (request: HermesRpcRequest): Promise<HermesRpcResponse> => {
    if (request.op === 'sessionModel') return { ok: true, data: { id: 'fixture', provider: modelProvider[request.sessionId as keyof typeof modelProvider] } }
    return overview([quota(72), quota(0, 'anthropic'), gemini])
  })
  mockBridge(rpc)
  startPolling()
  await vi.advanceTimersByTimeAsync(0)

  sidebar(sessionId, accountId)
  await vi.advanceTimersByTimeAsync(0)
  expect(sidebar(sessionId, accountId).html).toContain('短周期剩余额度 72%')
  sidebar(otherSession, accountId)
  await vi.advanceTimersByTimeAsync(0)
  expect(sidebar(otherSession, accountId).html).toContain('短周期剩余额度 0%')
  sidebar('gemini', accountId)
  await vi.advanceTimersByTimeAsync(0)
  for (const session of ['gemini', 'unknown', 'draft_fixture', undefined]) {
    const html = sidebar(session, accountId).html
    expect(html).toContain('短周期剩余额度 0%')
    expect(html).toContain('上次读数')
    expect(html).not.toContain('当前会话')
  }
  expect(rpc.mock.calls.filter(([request]) => request.op === 'accountQuotaOverview')).toEqual([[overviewRequest()]])
  expect(rpc.mock.calls.filter(([request]) => request.op === 'sessionModel').every(([request]) =>
    request.op === 'sessionModel' && request.skipCatalog === true)).toBe(true)
})

it('does not send a new catalog request when logout marks the account pending in the same turn', async () => {
  const rpc = vi.fn().mockResolvedValue(overview([quota(72)]))
  mockBridge(rpc)
  startPolling()
  await vi.advanceTimersByTimeAsync(0)
  invalidateHermesLogin([accountId])
  useBotStore.setState(state => ({ accounts: { ...state.accounts,
    [accountId]: { ...state.accounts[accountId]!, pending: true }
  } }))
  await vi.advanceTimersByTimeAsync(fiveMinutes)
  expect(rpc.mock.calls).toEqual([[overviewRequest()]])
  expect(sidebar(undefined, accountId, []).html).toContain('data-hermes-quota-badge')
  expect(sidebar(undefined, accountId, []).html).not.toContain('72%')
})

it('shares manual refresh with the sidebar without moving the app-wide deadline', async () => {
  let finish!: (response: HermesRpcResponse) => void
  const rpc = vi.fn().mockResolvedValueOnce(overview([quota(72)])).mockImplementationOnce(
    () => new Promise<HermesRpcResponse>(resolve => { finish = resolve })
  ).mockResolvedValueOnce(overview([quota(60)]))
  mockBridge(rpc)
  startPolling()
  await vi.advanceTimersByTimeAsync(fiveMinutes - 1_000)

  mount().refresh!()
  mount(otherSession).refresh?.()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(rpc.mock.calls).toEqual([[overviewRequest()], [overviewRequest(accountId, true)]])
  expect(sidebar(undefined, accountId).html).toContain('短周期剩余额度 72%')
  finish(overview([quota(63)]))
  await vi.advanceTimersByTimeAsync(0)
  expect(mount(otherSession).html).toContain('剩余 63%')
  expect(sidebar(undefined, accountId).html).toContain('短周期剩余额度 63%')
  await vi.advanceTimersByTimeAsync(fiveMinutes)
  expect(rpc.mock.calls).toEqual([[overviewRequest()], [overviewRequest(accountId, true)], [overviewRequest()]])
  expect(sidebar(otherSession, accountId).html).toContain('短周期剩余额度 60%')
})

it('preserves the last successful catalog on a temporary refresh failure', async () => {
  const rpc = vi.fn().mockResolvedValueOnce(overview([quota(72)])).mockResolvedValueOnce({
    ok: true, data: { providers: [], providersFailed: true }
  })
  mockBridge(rpc)
  startPolling()
  await vi.advanceTimersByTimeAsync(fiveMinutes)
  expect(sidebar('gemini', accountId).html).toContain('短周期剩余额度 72%')
  expect(sidebar('gemini', accountId).html).toContain('刷新失败')
  expect(rpc.mock.calls).toEqual([[overviewRequest()], [overviewRequest()]])
})

it('discards a previous login’s pending reply and keeps the unaffected account separate', async () => {
  const replies: Array<(response: HermesRpcResponse) => void> = []
  const rpc = vi.fn((request: HermesRpcRequest): Promise<HermesRpcResponse> =>
    request.accountId === secondAccount ? Promise.resolve(overview([quota(44)]))
      : new Promise(resolve => { replies.push(resolve) })
  )
  mockBridge(rpc)
  startPolling([accountId, secondAccount])
  await vi.advanceTimersByTimeAsync(0)
  invalidateHermesLogin([accountId])
  await vi.advanceTimersByTimeAsync(0)
  replies[0]!(overview([quota(12)]))
  await vi.advanceTimersByTimeAsync(0)
  expect(useHermesQuotaCatalogs.getState()[accountId]?.overview).toBeUndefined()
  expect(sidebar(undefined, secondAccount, [accountId, secondAccount]).html).toContain('短周期剩余额度 44%')

  replies[1]!(overview([quota(89)]))
  await vi.advanceTimersByTimeAsync(0)
  expect(mount().html).toContain('剩余 89%')
  expect(rpc.mock.calls).toEqual([[overviewRequest()], [overviewRequest(secondAccount)], [overviewRequest()]])
})

it('never falls back to another gateway remembered quota when switching to a different gateway or empty quota list', async () => {
  const rpc = vi.fn(async (request: HermesRpcRequest): Promise<HermesRpcResponse> => {
    if (request.accountId === accountId) return overview([quota(77, 'openai-codex')])
    return overview([gemini])
  })
  mockBridge(rpc)
  useBotStore.setState({
    bots: [
      { id: 'bot-a', name: 'BotA', platformId: 'hermes', groupId: 'g', accountIds: [accountId], activeAccountId: accountId,
        hermesFace: { accountId, group: 'gw-a', profile: 'default', title: 'BotA', shape: 'round', color: 'ink', animated: false },
        emoji: '', description: '', memory: [], notes: '', createdAt: 1, unread: 0 },
      { id: 'bot-b', name: 'BotB', platformId: 'hermes', groupId: 'g', accountIds: [secondAccount], activeAccountId: secondAccount,
        hermesFace: { accountId: secondAccount, group: 'gw-b', profile: 'default', title: 'BotB', shape: 'round', color: 'ink', animated: false },
        emoji: '', description: '', memory: [], notes: '', createdAt: 2, unread: 0 }
    ]
  })
  startPolling([accountId, secondAccount])
  await vi.advanceTimersByTimeAsync(0)

  // Remember gateway A quota first
  expect(sidebar(sessionId, accountId, [accountId]).html).toContain('短周期剩余额度 77%')

  // Switch to gateway B (no readable quota windows) — must NOT leak gateway A's 77%
  const gwBHtml = sidebar('gemini-session', secondAccount, [accountId, secondAccount]).html
  expect(gwBHtml).not.toContain('77%')
  expect(gwBHtml).not.toContain('BotA')

  // Switch to an API-Key / offline bot (accountIds empty) — must NOT leak gateway A's 77%
  const emptyHtml = sidebar(undefined, secondAccount, []).html
  expect(emptyHtml).not.toContain('77%')
})
