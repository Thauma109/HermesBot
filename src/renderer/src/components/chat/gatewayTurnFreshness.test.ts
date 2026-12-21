import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Bot, ChatMessage } from '@/types'
import { useHermesBotStatus } from '@/hooks/useHermesBotStatus'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { hermesModelTargetKey } from '@/store/prefsStore'
import { hermesActivityLabel } from './hermesChatPresentation'
import { useHermesGatewayStatusPolling, useHermesGatewayTurn } from './useHermesGatewayTurn'

const fake = vi.hoisted(() => ({ rpc: vi.fn(), subscribe: vi.fn(), refresh: vi.fn(async () => {}), cleanup: undefined as (() => void) | undefined,
  notices: {} as Record<string, unknown>, state: { bots: [] as Bot[], selectedBotId: 'bot', settingsOpen: true,
    accounts: { account: { status: 'online' } }, typing: {}, messages: {}, hermesReplies: {}, activity: {} } }))
vi.mock('react', async importActual => ({ ...await importActual<typeof import('react')>(),
  useEffect: (effect: () => () => void) => { fake.cleanup = effect() } }))
vi.mock('@/store/hermesSessionActivity', async importActual => {
  const real = await importActual<typeof import('@/store/hermesSessionActivity')>()
  const store = real.useHermesSessionActivity
  return { ...real, useHermesSessionActivity: Object.assign((select: (s: ReturnType<typeof store.getState>) => unknown) => select(store.getState()), store) }
})
vi.mock('@/lib/bridge', () => ({ getBridge: () => ({ hermes: { rpc: fake.rpc } }) }))
vi.mock('@/store/botStore', () => ({ useBotStore: Object.assign((select: (s: unknown) => unknown) => select(fake.state),
  { getState: () => ({ ...fake.state, refreshHermesChat: fake.refresh }), subscribe: fake.subscribe }) }))
vi.mock('@/store/hermesSubagentProgress', () => ({ useHermesSubagentProgress: (select: (s: { bySession: Record<string, unknown> }) => unknown) => select({ bySession: {} }) }))
vi.mock('@/store/hermesApprovalNotices', () => ({ useHermesApprovalNotices: (select: (s: unknown) => unknown) => select({ byAccount: fake.notices }) }))
const bot = { id: 'bot', activeAccountId: 'account', activeSessionId: 's', platformId: 'hermes', hermesFace: {} } as Bot
const key = hermesModelTargetKey('account', 's')
const read = (target = bot) => {
  const turn = useHermesGatewayTurn(target, false)
  return [turn, hermesActivityLabel([], false, turn), useHermesBotStatus(target).status]
}
const tick = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms)
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(100_000)
  vi.stubGlobal('window', new EventTarget()); vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }))
  fake.state = { ...fake.state, bots: [bot], selectedBotId: bot.id, settingsOpen: true, accounts: { account: { status: 'online' } }, typing: {} }
  fake.subscribe.mockReset().mockReturnValue(() => {}); fake.notices = {}; fake.rpc.mockReset(); fake.refresh.mockClear()
  useHermesSessionActivity.setState(useHermesSessionActivity.getInitialState(), true)
})
afterEach(() => { fake.cleanup?.(); vi.unstubAllGlobals(); vi.useRealTimers() })

it.each(['working', 'waiting'] as const)('separates stale %s from idle and preserves independent approvals', async initial => {
  const ok = (data: string) => ({ ok: true, data })
  fake.rpc.mockResolvedValueOnce(ok(initial)).mockResolvedValueOnce({ ok: false }).mockRejectedValueOnce(Error('fake'))
    .mockResolvedValueOnce(ok(initial)).mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce(ok('idle'))
  const live = [initial, initial === 'working' ? 'Thinking' : '等待操作', initial === 'working' ? 'busy' : 'attention']
  useHermesGatewayStatusPolling(); await tick(0); expect(read()).toEqual(live)
  await tick(); expect(read()).toEqual(live)
  await tick(); expect(read()).toEqual(['unconfirmed', '状态暂未确认', 'unconfirmed'])
  expect(useHermesSessionActivity.getState().gatewayTurns[key]).toBe(initial)
  expect(fake.refresh).toHaveBeenCalledTimes(1)
  const pending = { botId: bot.id, sessionId: 's', requestId: 'synthetic', pending: [{ id: 'synthetic' }] }
  fake.notices.account = pending; expect(useHermesBotStatus(bot).status).toBe('attention')
  await tick(); expect(fake.notices.account).toBe(pending); fake.notices = {}; expect(read()).toEqual(live)
  await tick(); expect(read()).toEqual(live)
  await tick(); expect(read()).toEqual([undefined, undefined, 'online']); expect(fake.refresh).toHaveBeenCalledTimes(2)
  expect(fake.rpc.mock.calls.map(([req]) => req.op)).toEqual(Array(6).fill('sessionLiveStatus'))
})

it.each(['working', 'waiting'] as const)('treats unsupported as an inconclusive read after %s, not an idle receipt', async initial => {
  const ok = (data: string) => ({ ok: true, data })
  fake.rpc.mockResolvedValueOnce(ok(initial)).mockResolvedValueOnce(ok('unsupported')).mockResolvedValueOnce(ok('unsupported'))
    .mockResolvedValueOnce(ok(initial)).mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce(ok('unsupported')).mockResolvedValueOnce(ok('idle'))
  const notice = { botId: bot.id, sessionId: 's', requestId: 'synthetic', pending: [{ id: 'p' }] }
  fake.notices.account = notice
  useHermesGatewayStatusPolling(); await tick(0)
  await tick(); expect(read()[0]).toBe(initial)
  await tick(); expect(read()[0]).toBe('unconfirmed')
  expect(useHermesSessionActivity.getState().gatewayTurns[key]).toBe(initial)
  await tick(); expect(read()[0]).toBe(initial)
  await tick(); expect(read()[0]).toBe(initial)
  await tick(); expect(read()[0]).toBe('unconfirmed'); expect(fake.refresh).toHaveBeenCalledTimes(1)
  await tick(); expect(read()[0]).toBeUndefined(); expect(fake.refresh).toHaveBeenCalledTimes(2)
  expect(fake.notices.account).toBe(notice); expect(read()[2]).toBe('attention')
  expect(fake.rpc.mock.calls.map(([req]) => req.op)).toEqual(Array(7).fill('sessionLiveStatus'))
})

it('keeps the original unsupported-only gateway backoff without inventing a live turn', async () => {
  fake.rpc.mockResolvedValue({ ok: true, data: 'unsupported' })
  useHermesGatewayStatusPolling(); await tick(59_000)
  expect(fake.rpc).toHaveBeenCalledTimes(1); expect(read()).toEqual([undefined, undefined, 'online'])
  await tick(1_000); expect(fake.rpc).toHaveBeenCalledTimes(2); expect(read()).toEqual([undefined, undefined, 'online'])
  expect(useHermesSessionActivity.getState().gatewayReadFailures[key]).toBeUndefined(); expect(fake.refresh).not.toHaveBeenCalled()
})

it('keeps a pre-existing scoped approval across failed reads and confirmed idle', async () => {
  const notice = { botId: bot.id, sessionId: 's', requestId: 'synthetic', pending: [{ id: 'synthetic' }] }
  fake.notices.account = notice
  fake.rpc.mockResolvedValueOnce({ ok: true, data: 'waiting' }).mockRejectedValueOnce(Error('fake'))
    .mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, data: 'idle' })
  useHermesGatewayStatusPolling(); await tick(0); await tick(); await tick()
  expect(read()[0]).toBe('unconfirmed'); expect(read()[2]).toBe('attention')
  expect(hermesActivityLabel([], false, useHermesGatewayTurn(bot, false), undefined, false, true)).toBe('等待操作')
  await tick(); expect(read()[0]).toBeUndefined(); expect(read()[2]).toBe('attention')
  expect(fake.notices.account).toBe(notice)
  fake.notices = {}; expect(read()).toEqual([undefined, undefined, 'online'])
  expect(fake.rpc.mock.calls.map(([req]) => req.op)).toEqual(Array(4).fill('sessionLiveStatus'))
})

it('does not carry a failed read to another target or back to a removed target', async () => {
  const next = { ...bot, activeSessionId: 'other' }
  let reject!: (e: Error) => void
  fake.rpc.mockResolvedValueOnce({ ok: true, data: 'working' }).mockResolvedValueOnce({ ok: false })
    .mockImplementationOnce(() => new Promise((_resolve, rej) => { reject = rej }))
    .mockResolvedValueOnce({ ok: true, data: 'waiting' }).mockResolvedValueOnce({ ok: false })
    .mockResolvedValueOnce({ ok: true, data: 'working' }).mockResolvedValueOnce({ ok: false })
  useHermesGatewayStatusPolling(); await tick(0); await tick(); await tick()
  fake.state.bots = [next]; await tick(1_000); reject(Error('late')); await tick(0); await tick()
  expect(useHermesGatewayTurn(next, false)).toBe('waiting')
  expect(useHermesGatewayTurn(bot, false)).toBeUndefined()
  fake.state.bots = [bot]; await tick(1_000); await tick()
  expect(read()).toEqual(['working', 'Thinking', 'busy'])
})

it('ignores a late failure after local completion', async () => {
  let reject!: (e: Error) => void
  fake.rpc.mockResolvedValueOnce({ ok: true, data: 'working' }).mockResolvedValueOnce({ ok: false })
    .mockImplementationOnce(() => new Promise((_resolve, rej) => { reject = rej }))
  useHermesGatewayStatusPolling(); await tick(0); await tick(); await tick()
  useHermesSessionActivity.getState().completeGatewayTurn(key)
  reject(Error('fake')); await tick(0)
  expect(read()).toEqual([undefined, undefined, 'online'])
  expect(fake.rpc).toHaveBeenCalledTimes(3)
})

function change(patch: Partial<typeof fake.state>) {
  const prev = fake.state
  fake.state = { ...prev, ...patch }
  fake.subscribe.mock.calls.at(-1)![0](fake.state, prev)
}

it('checks the newly opened conversation before presenting a cached or late working status', async () => {
  const other = { ...bot, id: 'other', hermesFace: undefined }
  fake.state = { ...fake.state, bots: [other, bot], selectedBotId: other.id, settingsOpen: false }
  let finishBackground!: (response: unknown) => void
  let finishForeground!: (response: unknown) => void
  fake.rpc.mockResolvedValueOnce({ ok: true, data: 'working' })
    .mockImplementationOnce(() => new Promise(resolve => { finishBackground = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { finishForeground = resolve }))
    .mockResolvedValueOnce({ ok: true, data: 'working' })

  useHermesGatewayStatusPolling(); await tick(0)
  expect(read()).toEqual(['working', 'Thinking', 'busy'])
  await tick()
  change({ selectedBotId: bot.id })
  expect(read()).toEqual(['unconfirmed', '状态暂未确认', 'unconfirmed'])
  expect(useHermesSessionActivity.getState().gatewayTurns[key]).toBe('working')
  expect(fake.rpc).toHaveBeenCalledTimes(2)

  finishBackground({ ok: true, data: 'working' }); await tick(0)
  expect(fake.rpc).toHaveBeenCalledTimes(3)
  expect(read()).toEqual(['unconfirmed', '状态暂未确认', 'unconfirmed'])
  finishForeground({ ok: true, data: 'idle' }); await tick(0)
  expect(read()).toEqual([undefined, undefined, 'online'])
  await tick()
  expect(read()).toEqual(['working', 'Thinking', 'busy'])
})

it('keeps each sidebar status unconfirmed through bot and settings changes until its own fresh reply', async () => {
  const other = { ...bot, id: 'other', activeAccountId: 'other-account', activeSessionId: 'other-session' }
  const otherKey = hermesModelTargetKey(other.activeAccountId, other.activeSessionId)
  fake.state = { ...fake.state, bots: [bot, other], settingsOpen: false,
    accounts: { ...fake.state.accounts, [other.activeAccountId]: { status: 'online' } } }
  const activity = useHermesSessionActivity.getState
  activity().observeGatewayTurn(key, 'working', 'a-cached')
  activity().observeGatewayTurn(otherKey, 'working', 'b-cached')
  const replies = new Map<string, (result: unknown) => void>()
  fake.rpc.mockImplementation(({ sessionId }) => new Promise(resolve => { replies.set(sessionId, resolve) }))
  const uncertain = ['unconfirmed', '状态暂未确认', 'unconfirmed']

  useHermesGatewayStatusPolling({ current: new Map([['account', 'a-origin'], [other.activeAccountId, 'b-origin']]) })
  expect(read()).toEqual(uncertain)
  expect(read(other)).toEqual(['working', 'Thinking', 'busy'])
  change({ selectedBotId: other.id })
  change({ settingsOpen: true })
  expect(read()).toEqual(uncertain)
  expect(read(other)).toEqual(uncertain)

  replies.get(other.activeSessionId)!({ ok: true, data: { status: 'working', stopTarget: 'b-old' } })
  await tick(0)
  expect(read(other)).toEqual(uncertain)
  expect(activity().gatewayStopTargets[otherKey]).toBe('b-cached')
  replies.get(other.activeSessionId)!({ ok: false })
  await tick()
  expect(read(other)).toEqual(uncertain)
  replies.get(other.activeSessionId)!({ ok: true, data: 'idle' })
  await tick(0)
  expect(read(other)).toEqual([undefined, undefined, 'online'])
  expect(read()).toEqual(uncertain)

  change({ settingsOpen: false, selectedBotId: bot.id })
  replies.get(bot.activeSessionId!)!({ ok: true, data: { status: 'working', stopTarget: 'a-old' } })
  await tick(0)
  expect(read()).toEqual(uncertain)
  expect(activity().gatewayStopTargets[key]).toBe('a-cached')
  replies.get(bot.activeSessionId!)!({ ok: true, data: { status: 'working', stopTarget: 'a-fresh' } })
  await tick(0)
  expect(read()).toEqual(['working', 'Thinking', 'busy'])
  expect(activity().gatewayStopTargets[key]).toBe('a-fresh')
})

it('keeps a pending check through remount and honors a local reply and its completion', async () => {
  fake.state = { ...fake.state, settingsOpen: false }
  const activity = useHermesSessionActivity.getState
  activity().observeGatewayTurn(key, 'working', 'cached')
  let finishOld!: (reply: unknown) => void
  let finishNew!: (reply: unknown) => void
  fake.rpc.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve }))

  useHermesGatewayStatusPolling()
  change({ settingsOpen: true })
  fake.cleanup?.()
  useHermesGatewayStatusPolling()
  expect(read()).toEqual(['unconfirmed', '状态暂未确认', 'unconfirmed'])
  finishOld({ ok: true, data: 'idle' })
  await tick(0)
  expect(read()).toEqual(['unconfirmed', '状态暂未确认', 'unconfirmed'])

  const prompt: ChatMessage = { id: 'prompt', botId: bot.id, accountId: bot.activeAccountId,
    role: 'user', text: 'synthetic', createdAt: Date.now(), delivery: 'sending' }
  change({ typing: { [bot.id]: true } })
  const turn = useHermesGatewayTurn(bot, true)
  expect(hermesActivityLabel([prompt], true, turn)).toBeUndefined()
  expect(hermesActivityLabel([{ ...prompt, delivery: 'accepted' }], true, turn, 'thinking')).toBe('Thinking')
  expect(useHermesBotStatus(bot).status).toBe('busy')
  const approval = { botId: bot.id, sessionId: bot.activeSessionId, requestId: 'synthetic', pending: [{ id: 'synthetic' }] }
  fake.notices.account = approval
  expect(useHermesBotStatus(bot).status).toBe('attention')

  activity().completeGatewayTurn(key)
  change({ typing: {} })
  expect(activity().gatewayPendingChecks[key]).toBeUndefined()
  expect(activity().gatewayStopTargets[key]).toBeUndefined()
  finishNew({ ok: true, data: { status: 'working', stopTarget: 'late' } })
  await tick(0)
  expect(fake.notices.account).toBe(approval)
  fake.notices = {}
  expect(read()).toEqual([undefined, undefined, 'online'])
})

it('drops the pending check when its session is removed and discards the late reply', async () => {
  fake.state = { ...fake.state, settingsOpen: false }
  const activity = useHermesSessionActivity.getState
  activity().observeGatewayTurn(key, 'working', 'cached')
  let resolve!: (reply: unknown) => void
  fake.rpc.mockImplementationOnce(() => new Promise(finish => { resolve = finish }))
  useHermesGatewayStatusPolling()
  expect(read()[0]).toBe('unconfirmed')
  change({ bots: [] })
  expect(activity().gatewayPendingChecks[key]).toBeUndefined()
  resolve({ ok: true, data: { status: 'working', stopTarget: 'late' } })
  await tick(0)
  expect(activity().gatewayTurns[key]).toBeUndefined()
  expect(activity().gatewayStopTargets[key]).toBeUndefined()
})

it('admits B past slow A, counts only B failures, and recovers while A is still in flight', async () => {
  const slow = ['A1', 'A2', 'A3'].map(id => ({ ...bot, id, activeAccountId: id, activeSessionId: id }))
  fake.state = { ...fake.state, bots: [...slow, bot], selectedBotId: 'A1', settingsOpen: false,
    accounts: { ...fake.state.accounts, ...Object.fromEntries(slow.map(b => [b.id, { status: 'online' }])) } }
  let release!: () => void, reads = 0, peak = 0
  const gate = new Promise<void>(resolve => { release = resolve }), held = new Set<string>()
  fake.rpc.mockImplementation(async ({ accountId, op }) => {
    expect(op).toBe('sessionLiveStatus'); expect(held.has(accountId)).toBe(false)
    held.add(accountId); peak = Math.max(peak, held.size)
    try {
      if (accountId !== 'account') { await gate; return { ok: true, data: 'idle' } }
      reads++
      if (reads === 2) return { ok: false }
      if (reads === 3) throw Error('synthetic failure')
      return { ok: true, data: 'working' }
    } finally { held.delete(accountId) }
  })
  try {
    const origins = new Map([...slow.map(b => [b.activeAccountId, 'slow'] as const), [bot.activeAccountId, 'healthy']])
    useHermesGatewayStatusPolling({ current: origins }); await tick(1_000); change({ selectedBotId: bot.id }); await tick(0)
    expect(read()).toEqual(['working', 'Thinking', 'busy']); expect(reads).toBe(1)
    await tick(); expect(read()[0]).toBe('working')
    await tick(); expect(read()).toEqual(['unconfirmed', '状态暂未确认', 'unconfirmed'])
    expect(fake.refresh).toHaveBeenCalledTimes(1)
    await tick(); expect(read()[0]).toBe('working'); expect(reads).toBe(4)
    expect([...held]).toEqual(['A1', 'A2']); expect(peak).toBe(3)
  } finally { release(); await tick(0) }
})

it.each(['offline/rebind', 'remount'])('does not count a stale rejection after %s as the second failure', async path => {
  let reject!: () => void
  let fresh!: () => void
  fake.rpc.mockResolvedValueOnce({ ok: true, data: 'waiting' }).mockResolvedValueOnce({ ok: false })
    .mockImplementationOnce(() => new Promise((_ok, fail) => { reject = () => fail(Error('late')) }))
    .mockImplementationOnce(() => new Promise(resolve => { fresh = () => resolve({ ok: true, data: 'waiting' }) }))
  useHermesGatewayStatusPolling(); await tick(0); await tick(); await tick()
  if (path === 'remount') { fake.cleanup?.(); useHermesGatewayStatusPolling() }
  else {
    change({ accounts: { account: { status: 'offline' } } })
    change({ accounts: { account: { status: 'online' } } })
  }
  expect(fake.rpc).toHaveBeenCalledTimes(3)
  reject(); await tick(0); expect(read()[0]).toBe('waiting')
  expect(useHermesSessionActivity.getState().gatewayReadFailures[key]).toBe(1)
  expect(fake.rpc).toHaveBeenCalledTimes(4)
  fresh(); await tick(0)
  expect(useHermesSessionActivity.getState().gatewayReadFailures[key]).toBeUndefined()
})

it('combined status snapshot: a confirmed new generation supersedes A without an intermediate idle', async () => {
  const snapshot = (stopTarget: string) => ({ ok: true, data: { status: 'working', stopTarget } })
  fake.rpc.mockResolvedValueOnce(snapshot('A')).mockResolvedValueOnce({ ok: true, data: 'unsupported' })
    .mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce(snapshot('B'))
    .mockResolvedValueOnce({ ok: true, data: 'working' }).mockResolvedValueOnce({ ok: true, data: 'idle' })
  useHermesGatewayStatusPolling(); await tick(0)
  const target = () => useHermesSessionActivity.getState().gatewayStopTargets[key]
  expect(target()).toBe('A'); expect(read()[0]).toBe('working')
  await tick(); expect(read()[0]).toBe('working'); await tick(); expect(read()[0]).toBe('unconfirmed')
  await tick(); expect(read()[0]).toBe('working'); expect(target()).toBe('B')
  await tick(); expect(read()[0]).toBe('working'); expect(target()).toBeUndefined()
  await tick(); expect(read()[0]).toBeUndefined()
  expect(fake.rpc.mock.calls.every(([req]) => req.op === 'sessionLiveStatus' && req.includeStopTarget === true)).toBe(true)
})

it('combined status snapshot: late A status after completion cannot restore a target or overwrite B', async () => {
  let resolve!: (reply: unknown) => void
  fake.rpc.mockResolvedValueOnce({ ok: true, data: { status: 'working', stopTarget: 'A' } })
    .mockImplementationOnce(() => new Promise(r => { resolve = r }))
  useHermesGatewayStatusPolling(); await tick(0); await tick()
  const activity = useHermesSessionActivity.getState
  activity().completeGatewayTurn(key); expect(activity().gatewayStopTargets[key]).toBeUndefined()
  activity().observeGatewayTurn(key, 'waiting', 'B')
  resolve({ ok: true, data: { status: 'working', stopTarget: 'A' } }); await tick(0)
  expect(read()[0]).toBe('waiting'); expect(activity().gatewayStopTargets[key]).toBe('B')
  expect(fake.rpc).toHaveBeenCalledTimes(2)
})

it('rechecks a newly interrupted turn and follows the same running reply without resubmission', async () => {
  const { HERMES_PARTIAL_REPLY_TEXT } = await import('@/store/delivery')
  fake.state = { ...fake.state, settingsOpen: false, messages: {} }
  fake.rpc.mockResolvedValueOnce({ ok: true, data: 'idle' })
    .mockResolvedValueOnce({ ok: true, data: 'working' })
    .mockResolvedValueOnce({ ok: true, data: 'working' })
    .mockResolvedValue({ ok: true, data: 'idle' })
  useHermesGatewayStatusPolling()
  await tick(0)
  const prev = fake.state
  const prompt: ChatMessage = { id: 'q', role: 'user', botId: bot.id, accountId: bot.activeAccountId,
    createdAt: 1, text: 'hello', delivery: 'no-reply', error: HERMES_PARTIAL_REPLY_TEXT,
    hermesInterrupted: { sessionId: 's', requestId: 'req', replyId: 'uuid' } }
  fake.state = { ...prev, messages: { bot: [prompt, { role: 'bot', id: 'uuid', text: 'start', botId: bot.id, accountId: bot.activeAccountId, createdAt: 2 }] } }
  fake.subscribe.mock.calls[0]![0](fake.state, prev)
  await tick(0)
  expect(fake.rpc).toHaveBeenCalledTimes(2)
  expect(fake.refresh).toHaveBeenCalledTimes(1)
  await tick()
  expect(fake.refresh).toHaveBeenCalledTimes(2)
  await tick()
  expect(fake.refresh).toHaveBeenCalledTimes(3)
  await tick()
  expect(fake.refresh).toHaveBeenCalledTimes(3)
  expect(fake.rpc.mock.calls.map(([q]) => q.op)).toEqual(Array(5).fill('sessionLiveStatus'))
  fake.state = { ...fake.state, messages: {} }
})
