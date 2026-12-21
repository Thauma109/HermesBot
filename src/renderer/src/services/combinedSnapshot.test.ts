import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HermesAuthStatus } from '@shared/ipc'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import App from '../App'
import { syncHermesProfiles } from './hermesProfiles'
import type * as BackgroundProcesses from '@/store/hermesBackgroundProcesses'

// Execute the real App metadata effect and real import service, but without mounting a desktop.
const ctl = vi.hoisted(() => ({ effects: [] as (() => void | (() => void))[],
  origins: undefined as { current: Map<string, string> } | undefined, setSidebar: vi.fn() }))
vi.mock('react', async orig => ({ ...await orig<typeof import('react')>(),
  useState: () => [undefined, ctl.setSidebar], useRef: <T,>(current: T) => ({ current }),
  useCallback: <T>(fn: T) => fn,
  useMemo: <T,>(fn: () => T) => fn(),
  useEffect: (fn: () => void | (() => void)) => { ctl.effects.push(fn) },
  useSyncExternalStore: <T,>(_subscribe: unknown, snapshot: () => T) => snapshot() }))
vi.mock('@/components/chat/useHermesGatewayTurn', async orig => ({ ...await orig<typeof import('@/components/chat/useHermesGatewayTurn')>(),
  useHermesGatewayStatusPolling: (ref: { current: Map<string, string> }) => { ctl.origins = ref } }))
vi.mock('@/store/hermesBackgroundProcesses', async orig => ({ ...await orig<typeof BackgroundProcesses>(),
  useHermesBackgroundProcessPolling: () => {} }))
vi.mock('@/store/botStore', async orig => {
  const mod = await orig<typeof import('@/store/botStore')>(); const store = mod.useBotStore
  return { ...mod, useBotStore: Object.assign(<T,>(select: (state: ReturnType<typeof store.getState>) => T) => select(store.getState()), store) }
})
vi.mock('@/lib/shortcuts', () => ({ useGlobalShortcuts: () => {} }))

const row: HermesAuthStatus = { accountId: 'syn', baseUrl: 'https://unit.invalid/sub', displayName: '工作', signedIn: true, authMode: 'dashboard', dashboardGroup: 'group' }
const tick = () => vi.advanceTimersByTimeAsync(1)
let cleanup: void | (() => void)
function stage() {
  let resolve!: (value: HermesAuthStatus[]) => void
  const first = new Promise<HermesAuthStatus[]>(ok => { resolve = ok })
  let login: ((e: HermesTurnEvent) => void) | undefined
  const bridge = { listAccounts: vi.fn(async () => [row]).mockReturnValueOnce(first), syncProfiles: vi.fn(async () => []),
    onEvent: (f: (e: HermesTurnEvent) => void) => { login = f; return () => { login = undefined } }, rpc: vi.fn() }
  vi.stubGlobal('window', Object.assign(new EventTarget(), { electron: { hermes: bridge } }))
  App(); cleanup = ctl.effects[1]!(); expect(bridge.listAccounts).toHaveBeenCalledTimes(1)
  return { bridge, resolve, relog: () => login!({ type: 'login', accountId: 'syn', signedIn: false }) }
}
beforeEach(() => { ctl.effects.length = 0; ctl.setSidebar.mockClear(); vi.useFakeTimers(); vi.setSystemTime(100000); vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false })) })
afterEach(() => { cleanup?.(); cleanup = undefined; vi.unstubAllGlobals(); vi.useRealTimers() })
it('fans one shared initial snapshot into import, status origins and sidebar without scheduling an extra probe', async () => {
  const { bridge, resolve } = stage(); const foreground = syncHermesProfiles('syn'); expect(bridge.listAccounts).toHaveBeenCalledTimes(1)
  resolve([row]); await foreground; await tick()
  expect(bridge.syncProfiles).toHaveBeenCalledExactlyOnceWith('syn', true)
  expect(bridge.listAccounts).toHaveBeenCalledTimes(2) // initial shared read + D01 post-import ownership validation
  expect(ctl.origins?.current).toEqual(new Map([['syn', 'https://unit.invalid']]))
  expect(ctl.setSidebar).toHaveBeenCalledExactlyOnceWith(new Map([['syn', { group: 'group', name: '工作' }]]))
  expect(bridge.rpc).not.toHaveBeenCalled()
})
it.each(['unmount', 'auth-change'])('does not publish a snapshot invalidated by %s while it was being read', async reason => {
  const { bridge, resolve, relog } = stage(); if (reason === 'unmount') { cleanup?.(); cleanup = undefined } else relog()
  resolve([row]); await tick(); expect(ctl.origins?.current.size).toBe(0); expect(ctl.setSidebar).not.toHaveBeenCalled(); expect(bridge.syncProfiles).not.toHaveBeenCalled(); expect(bridge.listAccounts).toHaveBeenCalledTimes(1)
})
