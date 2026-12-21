import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesLoginVersion, invalidateHermesLogin } from '@/store/hermesLogin'
import { statusGatewayOrigins, useHermesGatewayStatusPolling } from './useHermesGatewayTurn'

// Exercise the real poller and its subscriptions; no gateway, DOM, or wall clock.
const hooks = vi.hoisted(() => ({
  cleanup: undefined as (() => void) | undefined,
  rpc: vi.fn(), getState: vi.fn(), subscribe: vi.fn(), observe: vi.fn()
}))
vi.mock('react', () => ({ useEffect: (effect: () => () => void) => { hooks.cleanup = effect() } }))
vi.mock('@/lib/bridge', () => ({ getBridge: () => ({ hermes: { rpc: hooks.rpc } }) }))
vi.mock('@/store/botStore', () => ({ useBotStore: { getState: hooks.getState, subscribe: hooks.subscribe } }))
vi.mock('@/store/hermesSessionActivity', async importActual => {
  const actual = await importActual<typeof import('@/store/hermesSessionActivity')>()
  return { ...actual, useHermesSessionActivity: { getState: () => activity, subscribe: () => () => {} } }
})
vi.mock('@/store/prefsStore', () => ({ hermesModelTargetKey: (account: string, session: string) => JSON.stringify([account, session]) }))

const activity = { gatewayTurns: {} as Record<string, string>, turnCompletions: {}, observeGatewayTurn: hooks.observe, recheckGatewayTurn: vi.fn() }
const bot = (id: string, group?: string) => ({ id, activeAccountId: `account-${id}`, activeSessionId: id, hermesFace: { group } as {group?: string} | undefined })
type Bot = ReturnType<typeof bot> & { hermesProfileMissing?: true }
type State = { bots: Bot[]; selectedBotId?: string; settingsOpen: boolean; accounts: Record<string, {status: string}>; typing: object; refreshHermesChat: ReturnType<typeof vi.fn> }
const sources = { current: new Map<string, string>() }
const source = (id: string) => sources.current.set(`account-${id}`, ['A1', 'A2', 'A3'].includes(id) ? 'synthetic-a' : `synthetic-${id}`)
let state: State, changed: (s: State, prev: State) => void
const pending = new Set<{ session: string; version: number; finish: (data?: string) => void }>()
const starts: string[] = []
let peak = 0, duplicate = false
const key = (id: string) => JSON.stringify([`account-${id}`, id])
function start(bots: Bot[], selectedBotId?: string, settingsOpen = false) {
  state = { bots, selectedBotId, settingsOpen, accounts: Object.fromEntries(bots.map(b => [b.activeAccountId, { status: 'online' }])),
    typing: {}, refreshHermesChat: vi.fn(async () => {}) }
  useHermesGatewayStatusPolling(sources)
}
function change(next: Partial<State>) {
  const prev = state
  state = { ...state, ...next }
  changed(state, prev)
}
async function settle(id: string, data?: string) {
  const read = [...pending].find(p => p.session === id)
  expect(read).toBeDefined()
  read!.finish(data)
  await vi.advanceTimersByTimeAsync(0)
}
const tick = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(0); vi.clearAllMocks()
  const events = { addEventListener: vi.fn(), removeEventListener: vi.fn() }
  vi.stubGlobal('window', events); vi.stubGlobal('document', { ...events, hidden: false })
  hooks.getState.mockImplementation(() => state)
  hooks.subscribe.mockImplementation(fn => { changed = fn; return () => {} })
  sources.current.clear(); ['A1', 'A2', 'A3', 'B', 'C'].forEach(source)
  activity.gatewayTurns = {}
  hooks.observe.mockImplementation((k: string, value?: string) => {
    if (value === 'waiting' || value === 'working') activity.gatewayTurns[k] = value
    else delete activity.gatewayTurns[k]
  })
  peak = 0; duplicate = false; starts.length = 0
  hooks.rpc.mockImplementation(({ accountId, op, sessionId }: { accountId: string; op: string; sessionId: string }) => {
    expect(op).toBe('sessionLiveStatus')
    const version = hermesLoginVersion(accountId)
    duplicate ||= [...pending].some(p => p.session === sessionId && p.version === version)
    starts.push(sessionId)
    return new Promise((resolve, reject) => {
      const read = { session: sessionId, version, finish(data?: string) {
        pending.delete(read)
        if (data === undefined) reject(new Error('synthetic failure'))
        else resolve({ ok: true, data })
      } }
      pending.add(read); peak = Math.max(peak, pending.size)
    })
  })
})
afterEach(async () => {
  hooks.cleanup?.()
  for (const p of pending) p.finish()
  await tick(0)
  vi.useRealTimers(); vi.unstubAllGlobals()
  expect(peak).toBeLessThanOrEqual(3); expect(duplicate).toBe(false)
})

describe('Dashboard status read admission', () => {
  it('sleeps until the next eligible status read', async () => {
    start([bot('B')], 'B')
    await settle('B', 'idle')
    hooks.getState.mockClear()
    await tick(4_999)
    expect(hooks.getState).not.toHaveBeenCalled()
    expect(starts).toEqual(['B'])
    await tick(1)
    expect(starts).toEqual(['B', 'B'])
  })

  it('ignores a reply after a Profile becomes unlisted and polls again when it returns', async () => {
    const current = bot('B', 'gateway')
    start([current], 'B')
    expect(starts).toEqual(['B'])

    change({ bots: [{ ...current, hermesProfileMissing: true }] })
    await settle('B', 'working')
    await tick(20_000)
    expect(starts).toEqual(['B'])
    expect(activity.gatewayTurns[key('B')]).toBeUndefined()
    expect(state.refreshHermesChat).not.toHaveBeenCalled()

    change({ bots: [current] })
    expect(starts).toEqual(['B', 'B'])
    await settle('B', 'working')
    expect(activity.gatewayTurns[key('B')]).toBe('working')
  })

  it.each([undefined, 'A1'])('serves a newly selected B without waiting for A (initial %s)', async selected => {
    // Distinct accounts, same slow gateway, no group metadata required for the reserve.
    start(['A1', 'A2', 'A3', 'B'].map(id => bot(id)), selected)
    await tick(); change({ selectedBotId: 'B' }); await tick(10_000)
    expect(starts).toEqual(['A1', 'A2', 'B'])
    await settle('B', 'working')
    expect(activity.gatewayTurns[key('B')]).toBe('working')
    expect(state.refreshHermesChat).toHaveBeenCalledWith('B', false, true)
    await tick(); expect(starts.at(-1)).toBe('B')
    await settle('B', 'idle'); expect(peak).toBe(3)
    change({ selectedBotId: 'A1' }); expect(starts.filter(id => id === 'A1')).toHaveLength(1)
    await settle('A2', 'idle'); await tick(); expect(starts).toContain('A3')
  })

  it('does not give all three seats to the same known gateway even after a selection change', async () => {
    start([bot('A1', 'A'), bot('A2', 'A'), bot('A3', 'A'), bot('B', 'B')], 'A1')
    change({ selectedBotId: 'A3' }); await tick()
    change({ selectedBotId: 'B' }); await tick()
    expect(starts).toEqual(['A1', 'A2', 'B'])
  })

  it('keeps an unserviceable or settings selection out of the reserve and admits it when available', async () => {
    start(['A1', 'A2', 'A3', 'B'].map(id => bot(id)), undefined, true)
    change({ selectedBotId: 'B', accounts: { ...state.accounts, 'account-B': { status: 'offline' } } })
    change({ accounts: { ...state.accounts, 'account-B': { status: 'online' } } })
    await tick(); expect(starts).toEqual(['A1', 'A2'])
    change({ settingsOpen: false }); expect(starts.at(-1)).toBe('B')
  })

  it('skips a failed account or draft session even if selected; resumes when both are ready', async () => {
    const b = bot('B'); start([bot('A1'), bot('A2')]);
    change({ selectedBotId: 'B', bots: [...state.bots, b], accounts: { ...state.accounts, 'account-B': { status: 'error' } } })
    await tick(); expect(starts).toEqual(['A1', 'A2'])
    change({ bots: [bot('A1'), bot('A2'), { ...b, activeSessionId: 'draft_x' }], accounts: { ...state.accounts, 'account-B': { status: 'online' } } })
    await tick(); expect(starts).toEqual(['A1', 'A2'])
    change({ bots: [bot('A1'), bot('A2'), b] }); expect(starts).toEqual(['A1', 'A2', 'B'])
  })

  it('uses only HTTP(S) origins; credentials, paths and query values are not source keys', () => {
    const sources = statusGatewayOrigins([
      { accountId: 'a', baseUrl: 'https://user:synthetic@one.invalid:443/profile?x=secret#part' },
      { accountId: 'b', baseUrl: 'https://ONE.invalid/another' },
      { accountId: 'c', baseUrl: 'not a URL' }, { accountId: 'd', baseUrl: 'file:///unusable' }
    ])
    expect([...sources.values()]).toEqual(['https://one.invalid', 'https://one.invalid'])
  })

  it.each([false, true])('reserves capacity across unrelated credentials on the same origin (group present: %s)', async groups => {
    start(['A1', 'A2', 'A3', 'B'].map(id => bot(id, groups ? `credential-${id}` : undefined)), 'A1')
    change({ selectedBotId: 'A3' }); await tick(); change({ selectedBotId: 'B' }); await tick(10_000)
    expect(starts).toEqual(['A1', 'A2', 'B'])
  })

  it('serves an unread background origin before another unread profile of the blocked origin', async () => {
    start(['A1', 'A2', 'A3', 'B', 'C'].map(id => bot(id, `owner-${id}`)), 'A1')
    await tick(); change({ selectedBotId: 'B' }); await settle('B', 'working')
    await tick(); await settle('A2'); await tick()
    expect(starts).toEqual(['A1', 'A2', 'B', 'C'])
    await settle('C', 'idle'); await tick(); expect(starts.at(-1)).toBe('A3')
  })

  it('uses a released background seat for an overdue healthy source before adding to a blocked source', async () => {
    start(['A1', 'A2', 'A3', 'B', 'C'].map(id => bot(id, `owner-${id}`)), 'C')
    await settle('C', 'working')
    await tick(); change({ selectedBotId: 'B' })
    await settle('B', 'working') // The background read releases its seat.
    await settle('B', 'working') // The new foreground read confirms the turn.
    for (let i = 0; i < 3; i++) { await tick(5_000); await settle('B', 'working') }
    // C was due at 5s. At 16s, A2 releases; A1 still occupies the same source as unread A3.
    expect(starts.filter(id => id === 'C')).toHaveLength(1)
    await settle('A2'); await tick()
    expect(starts.at(-1)).toBe('C')
    await settle('C', 'idle'); await tick()
    expect(starts.at(-1)).toBe('A3')
  })

  it('never treats unknown origins or distinct credential IDs as proof of separate gateways', async () => {
    sources.current.clear()
    start(['A1', 'A2', 'A3', 'B'].map(id => bot(id, `credential-${id}`)), 'A1')
    change({ selectedBotId: 'A3' }); change({ selectedBotId: 'B' }); await tick(3_000)
    expect(peak).toBeLessThanOrEqual(2); expect(starts).not.toContain('B')
    ;['A1', 'A2', 'A3', 'B'].forEach(source); await tick()
    expect(starts.at(-1)).toBe('B')
  })

  it('coalesces two bot rows bound to the same account and session', async () => {
    const b = bot('B'); start([b, { ...b, id: 'alias' }], 'B')
    change({ selectedBotId: 'alias' }); await tick(10_000)
    expect(starts).toEqual(['B']); expect(peak).toBe(1)
  })

  it('does not release a physical seat on switch; serves the latest selection first after settlement', async () => {
    start(['A1', 'A2', 'A3', 'B', 'C'].map(id => bot(id)), 'A1')
    change({ selectedBotId: 'B' }); change({ selectedBotId: 'C' }); await tick(5_000)
    expect(starts).toEqual(['A1', 'A2', 'B'])
    await settle('A2'); await tick(); expect(starts.at(-1)).toBe('C')
    await settle('C', 'waiting'); await settle('B', 'working')
    expect(activity.gatewayTurns[key('C')]).toBe('waiting')
    expect(state.refreshHermesChat.mock.calls).toEqual([['C', false, true], ['B', true, true]])
  })

  it.each(['offline', 'unbind', 'remove'] as const)('drops a late result across %s + rebind without counting it as cancelled', async kind => {
    const b = bot('B', 'B'); start([b], 'B')
    if (kind === 'offline') change({ accounts: { 'account-B': { status: 'offline' } } })
    else change({ bots: kind === 'remove' ? [] : [{ ...b, hermesFace: undefined }] })
    change({ accounts: { 'account-B': { status: 'online' } }, bots: [b] })
    await tick(); expect(starts).toEqual(['B'])
    await settle('B', 'working'); expect(hooks.observe).not.toHaveBeenCalled()
    expect(state.refreshHermesChat).not.toHaveBeenCalled()
    await tick(); expect(starts).toEqual(['B', 'B'])
    await settle('B', 'waiting'); expect(activity.gatewayTurns[key('B')]).toBe('waiting')
  })

  it('counts unresolved requests across effect cleanup / remount', async () => {
    start(['A1', 'A2', 'A3', 'B'].map(id => bot(id)), 'A1')
    hooks.cleanup?.(); state = { ...state, selectedBotId: 'B' }; useHermesGatewayStatusPolling(sources)
    expect(starts).toEqual(['A1', 'A2', 'B'])
    await settle('A1', 'working'); expect(hooks.observe).not.toHaveBeenCalled()
    await settle('B', 'working'); expect(activity.gatewayTurns[key('B')]).toBe('working')
  })

  it('drops in-flight replies and immediately re-polls when hermesLoginVersion changes', async () => {
    const b = bot('B', 'B')
    start([b], 'B')
    expect(starts).toEqual(['B'])

    const firstRead = [...pending].find(p => p.session === 'B')!
    expect(firstRead).toBeDefined()

    invalidateHermesLogin(['account-B'])
    // Should immediately start a fresh status check without waiting for the old one
    expect(starts).toEqual(['B', 'B'])

    // Old login reply arrives late — must be ignored
    firstRead.finish('working')
    await tick(0)
    expect(hooks.observe).not.toHaveBeenCalled()
    expect(state.refreshHermesChat).not.toHaveBeenCalled()

    // New login reply arrives — must be applied
    await settle('B', 'waiting')
    expect(activity.gatewayTurns[key('B')]).toBe('waiting')
  })

  it('wakes immediately on hermes:system-resume and removes listener on cleanup', async () => {
    start([bot('B')], 'B')
    await settle('B', 'idle')
    expect(starts).toEqual(['B'])

    const addMock = window.addEventListener as unknown as ReturnType<typeof vi.fn>
    const removeMock = window.removeEventListener as unknown as ReturnType<typeof vi.fn>
    const resumeEntry = addMock.mock.calls.find(([type]) => type === 'hermes:system-resume')
    expect(resumeEntry).toBeDefined()

    // Trigger system-resume before the 5s polling interval elapses
    ;(resumeEntry![1] as () => void)()
    expect(starts).toEqual(['B', 'B'])

    hooks.cleanup?.()
    expect(removeMock.mock.calls.some(([type, fn]) => type === 'hermes:system-resume' && fn === resumeEntry![1])).toBe(true)
  })
})
