import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesModelCatalog } from '@shared/ipc'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import { runHermesSlash } from '@/components/chat/hermesSlash'
import { Select, type SelectProps } from '@/components/ui/Select'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import { hermesModelTargetKey, usePrefsStore } from '@/store/prefsStore'
import { useBotStore } from '@/store/botStore'
import { clearOverviewSnapshots, readOverviewSnapshot } from './overviewReadCache'
import type { Bot } from '@/types'

type Effect = { deps?: readonly unknown[]; cleanup?: () => void }
let runningFixture: ReturnType<typeof fixture>

function fixture<T>(render: () => T) {
  let cursor = 0
  const slots: any[] = []
  const effects: (() => void)[] = []
  const effectSlots = new Set<number>()
  const changed = (old: readonly unknown[] | undefined, deps?: readonly unknown[]) =>
    !old || !deps || deps.length !== old.length || deps.some((value, i) => !Object.is(value, old[i]))
  const result = {
    state(initial: any) {
      const i = cursor++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
      return [slots[i], (next: any) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }]
    },
    ref(initial: any) {
      const i = cursor++
      return slots[i] ??= { current: initial }
    },
    memo(callback: any, deps: readonly unknown[]) {
      const i = cursor++
      if (changed(slots[i]?.deps, deps)) slots[i] = { deps, callback }
      return slots[i].callback
    },
    effect(callback: () => void | (() => void), deps?: readonly unknown[]) {
      const i = cursor++
      effectSlots.add(i)
      const latest: Effect | undefined = slots[i]
      if (changed(latest?.deps, deps)) {
        effects.push(() => {
          latest?.cleanup?.()
          slots[i] = { deps, cleanup: callback() }
        })
      }
    },
    render() {
      cursor = 0
      runningFixture = result
      const element = render()
      effects.splice(0).forEach(run => run())
      return element
    },
    unmount() {
      for (const i of effectSlots) (slots[i] as Effect | undefined)?.cleanup?.()
    }
  }
  return result
}

vi.mock('react', async (original) => ({
  ...await original<typeof React>(),
  useState: (value: unknown) => runningFixture.state(value),
  useRef: (value: unknown) => runningFixture.ref(value),
  useCallback: (callback: unknown, deps: readonly unknown[]) => runningFixture.memo(callback, deps),
  useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps)
}))

let hermes: { authStatus: ReturnType<typeof vi.fn>; rpc: ReturnType<typeof vi.fn> }
vi.mock('@/lib/bridge', async (original) => ({
  ...await original<typeof import('@/lib/bridge')>(),
  getBridge: () => ({ hermes })
}))

vi.mock('@/store/hermesLogin', async (original) => {
  const real = await original<typeof import('@/store/hermesLogin')>()
  return { ...real, useHermesLoginVersion: real.hermesLoginVersion }
})

vi.mock('@/store/botStore', async (original) => {
  const real = await original<typeof import('@/store/botStore')>()
  return {
    ...real,
    useBotStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof real.useBotStore.getState>) => T) => select(real.useBotStore.getState()),
      real.useBotStore
    )
  }
})

vi.mock('@/store/prefsStore', async (original) => {
  const real = await original<typeof import('@/store/prefsStore')>()
  return {
    ...real,
    usePrefsStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof real.usePrefsStore.getState>) => T) => select(real.usePrefsStore.getState()),
      real.usePrefsStore
    )
  }
})

vi.mock('./HermesContextOverview', () => ({ HermesContextOverview: () => null }))

import { HermesServerSection } from './HermesInfoSections'

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise<void>(r => queueMicrotask(r)) }

describe('API model saves across overview remounts', () => {
  const bot = (id: string): Bot => ({
    id, name: id, platformId: 'hermes', groupId: 'g', activeAccountId: id, accountIds: [id],
    emoji: '', memory: [], notes: '', description: '', unread: 0, createdAt: 1
  })
  const account = (id: string) => ({ id, platformId: 'hermes' as const, displayName: id, handle: '', status: 'online' as const })
  const store = useBotStore.getState
  const initialState = store()
  const mount = () => fixture(() => HermesServerSection({ bot: store().bots.find(row => row.id === store().selectedBotId)! }))
  let ui: ReturnType<typeof mount>
  let reply: (result: unknown) => void
  const success = (model: string) => ({ ok: true, data: { model } })
  const writes = () => hermes.rpc.mock.calls.filter(([req]) => req.op === 'setModel')
  function elements(node: React.ReactNode): React.ReactElement<any>[] {
    if (Array.isArray(node)) return node.flatMap(elements)
    if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return []
    return [node, ...elements(node.props.children)]
  }
  const picker = () => elements(ui.render()).find(el => el.props.label === '选择会话模型')!.props
  const alert = () => elements(ui.render()).find(el => el.props.role === 'alert')?.props.children
  async function open(id: string) {
    ui?.unmount()
    store().selectBot(id)
    ui = mount()
    ui.render()
    await flush()
  }

  beforeEach(async () => {
    clearOverviewSnapshots()
    hermes = {
      authStatus: vi.fn(async accountId => ({ accountId, signedIn: true, authMode: 'api-key', model: 'old-' + accountId })),
      rpc: vi.fn(async req => {
        if (req.op === 'setModel') return new Promise(resolve => { reply = resolve })
        return { ok: true, data: [{ id: 'one' }, { id: 'two' }] }
      })
    }
    useBotStore.setState({ bots: [bot('A'), bot('B')], accounts: { A: account('A'), B: account('B') }, typing: {} })
    await open('A')
    expect(picker().selected.id).toBe('old-A')
    picker().onPick({ id: 'one' })
    expect(picker().disabled).toBe(true)
    await open('B')
    expect(picker().selected.id).toBe('old-B')
    expect(picker().disabled).toBe(false)
  })

  afterEach(() => {
    ui.unmount()
    clearOverviewSnapshots()
    useBotStore.setState(initialState, true)
  })

  it('shares the pending save with a returning Bot, then accepts another choice', async () => {
    await open('A')
    expect(picker().disabled).toBe(true)
    picker().onPick({ id: 'two' })
    expect(writes()).toHaveLength(1)
    reply(success('one'))
    await flush()
    expect(picker().selected.id).toBe('one')
    expect(picker().disabled).toBe(false)
    expect(hermes.authStatus).toHaveBeenCalledTimes(2)
    picker().onPick({ id: 'two' })
    expect(writes()).toHaveLength(2)
    reply(success('two'))
    await flush()
    expect(picker().selected.id).toBe('two')
    await open('B')
    expect(picker().selected.id).toBe('old-B')
    await open('A')
    expect(picker().selected.id).toBe('two')
  })

  it.each([true, false])('keeps newer metadata from an overlapping legacy API read (save first: %s)', async saveFirst => {
    clearOverviewSnapshots()
    let finishRead!: (status: unknown) => void
    hermes.authStatus.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
    await open('A')
    if (saveFirst) { reply(success('one')); await flush() }
    finishRead({ accountId: 'A', signedIn: true, model: 'old-A', displayName: 'updated' })
    await flush()
    if (!saveFirst) { reply(success('one')); await flush() }
    expect(picker().disabled).toBe(false)
    expect(picker().selected.id).toBe('one')
    expect(readOverviewSnapshot('A')?.status).toMatchObject({ model: 'one', displayName: 'updated' })
  })

  it('shows a failed save in the remounted overview and permits retry', async () => {
    await open('A')
    reply({ ok: false, message: 'save failed' })
    await flush()
    expect(picker().selected.id).toBe('old-A')
    expect(alert()).toBe('save failed')
    expect(picker().disabled).toBe(false)
    picker().onPick({ id: 'two' })
    reply(success('two'))
    await flush()
    expect(alert()).toBeUndefined()
    expect(picker().selected.id).toBe('two')
  })

  it.each(['normal', 'empty list', 'paused'])('keeps a saved custom ID in the remounted picker (%s)', async mode => {
    reply(success('one'))
    await flush()
    if (mode === 'empty list') {
      clearOverviewSnapshots()
      hermes.rpc.mockResolvedValueOnce({ ok: true, data: [] })
    }
    await open('A')
    elements(ui.render()).find(el => el.props.title === '输入任意自定义模型 ID')!.props.onClick()
    elements(ui.render()).find(el => el.props.placeholder === '输入已配置的模型 ID')!.props.onChange({ target: { value: ' custom ' } })
    elements(ui.render()).find(el => el.props.children === '应用')!.props.onClick()
    await open('B')
    await open('A')
    if (mode === 'paused') {
      useBotStore.setState({ accounts: { ...store().accounts, A: { ...account('A'), connectionGate: 'network-lost' } } })
      ui.render()
    }
    reply(success('custom'))
    await flush()
    if (mode === 'paused') {
      expect(picker().selected).toBeUndefined()
      useBotStore.setState({ accounts: { ...store().accounts, A: account('A') } })
      ui.render()
      await flush()
    }
    expect(picker().selected.id).toBe('custom')
    expect(picker().disabled).toBe(false)
    if (mode === 'empty list') {
      expect(picker().models).toEqual([{ id: 'custom' }])
      return
    }
    picker().onPick({ id: 'two' })
    reply(success('two'))
    await flush()
    expect(picker().selected.id).toBe('two')
    expect(picker().models).toContainEqual({ id: 'custom' })
  })

  it.each([true, false])('isolates overlapping saves for separate logins (old first: %s)', async oldFirst => {
    const { invalidateHermesLogin } = await import('@/store/hermesLogin')
    const oldReply = reply
    invalidateHermesLogin(['A'])
    await open('A')
    expect(picker().disabled).toBe(false)
    picker().onPick({ id: 'two' })
    expect(writes()).toHaveLength(2)
    if (oldFirst) {
      oldReply(success('one'))
      await flush()
      await open('A')
      expect(picker().disabled).toBe(true)
      expect(picker().selected.id).toBe('old-A')
    }
    reply(success('two'))
    await flush()
    if (!oldFirst) { oldReply(success('one')); await flush() }
    expect(picker().disabled).toBe(false)
    expect(picker().selected.id).toBe('two')
    expect(readOverviewSnapshot('A')?.status.model).toBe('two')
  })
})

describe('HermesServerSection dashboard overviewReadCache', () => {
  const initialState = useBotStore.getState()

  beforeEach(() => {
    clearOverviewSnapshots()
    hermes = {
      authStatus: vi.fn(),
      rpc: vi.fn()
    }
    useBotStore.setState({
      accounts: {
        'acc-dash': {
          id: 'acc-dash',
          platformId: 'hermes',
          label: 'Dash',
          displayName: 'Dash',
          handle: '@default',
          status: 'online'
        }
      },
      typing: {}
    })
  })

  afterEach(() => {
    clearOverviewSnapshots()
    useBotStore.setState(initialState, true)
  })

  it('caches valid dashboard HermesModelCatalog in overviewReadCache and reuses it on remount', async () => {
    const catalog: HermesModelCatalog = {
      profileModel: 'claude-sonnet-4',
      profileProvider: 'anthropic',
      options: [{ id: 'claude-sonnet-4', provider: 'anthropic' }]
    }
    hermes.authStatus.mockResolvedValue({
      accountId: 'acc-dash',
      signedIn: true,
      authMode: 'dashboard',
      baseUrl: 'http://127.0.0.1:8080'
    })
    hermes.rpc.mockResolvedValue({ ok: true, data: catalog })

    const bot: Bot = {
      id: 'bot-dash',
      name: 'Dash Bot',
      description: '',
      platformId: 'hermes',
      groupId: 'grp-1',
      emoji: '🤖',
      memory: [],
      notes: '',
      unread: 0,
      createdAt: 1,
      accountIds: ['acc-dash'],
      activeAccountId: 'acc-dash',
      activeSessionId: 'draft_1',
      hermesFace: { group: 'gw', profile: 'default', title: 'Dash Bot', shape: 'round', color: 'ink', animated: false }
    }

    const firstMount = fixture(() => HermesServerSection({ bot }))
    firstMount.render()
    await flush()

    const cached = readOverviewSnapshot('acc-dash')
    expect(cached).toBeDefined()
    expect(cached?.catalog).toEqual(catalog)
    expect(cached?.models).toEqual([])
    expect(hermes.authStatus).toHaveBeenCalledTimes(1)
    expect(hermes.rpc).toHaveBeenCalledTimes(1)
    firstMount.unmount()

    // Remounting inside freshness window reuses cached catalog without extra RPCs
    const secondMount = fixture(() => HermesServerSection({ bot }))
    secondMount.render()
    await flush()
    expect(hermes.authStatus).toHaveBeenCalledTimes(1)
    expect(hermes.rpc).toHaveBeenCalledTimes(1)
    secondMount.unmount()
  })

  it('does not cache malformed non-catalog responses in dashboard mode', async () => {
    hermes.authStatus.mockResolvedValue({
      accountId: 'acc-dash',
      signedIn: true,
      authMode: 'dashboard',
      baseUrl: 'http://127.0.0.1:8080'
    })
    hermes.rpc.mockResolvedValue({ ok: true, data: { unexpected: true } })

    const bot: Bot = {
      id: 'bot-dash',
      name: 'Dash Bot',
      description: '',
      platformId: 'hermes',
      groupId: 'grp-1',
      emoji: '🤖',
      memory: [],
      notes: '',
      unread: 0,
      createdAt: 1,
      accountIds: ['acc-dash'],
      activeAccountId: 'acc-dash',
      activeSessionId: 'draft_1',
      hermesFace: { group: 'gw', profile: 'default', title: 'Dash Bot', shape: 'round', color: 'ink', animated: false }
    }

    const mount = fixture(() => HermesServerSection({ bot }))
    mount.render()
    await flush()

    expect(readOverviewSnapshot('acc-dash')).toBeUndefined()
    mount.unmount()
  })
})

describe('Dashboard reasoning choice order', () => {
  const bot: Bot = {
    id: 'bot', name: 'Bot', platformId: 'hermes', groupId: 'g', accountIds: ['account'],
    activeAccountId: 'account', activeSessionId: 'X', emoji: '', description: '', memory: [], notes: '', createdAt: 1, unread: 0,
    hermesFace: { group: 'gw', profile: 'default', title: 'Bot', shape: 'round', color: 'ink', animated: false }
  }
  const target = hermesModelTargetKey('account', 'X')
  const store = useBotStore.getState
  const initialState = store()
  const initialPrefs = usePrefsStore.getState()
  const panel = () => fixture(() => HermesServerSection({ bot: store().bots.find(row => row.id === store().selectedBotId)! }))
  let ui: ReturnType<typeof panel>
  let resolveSave: (status: number) => void
  function findEffort(node: React.ReactNode): SelectProps | undefined {
    if (Array.isArray(node)) return node.map(findEffort).find(Boolean)
    if (!React.isValidElement<SelectProps & { children?: React.ReactNode }>(node)) return
    return node.type === Select && node.props['aria-label'] === '思考深度' ? node.props : findEffort(node.props.children)
  }
  const effort = () => findEffort(ui.render())!
  async function command() {
    const message = await runHermesSlash({ name: 'reasoning', argument: 'high' }, { bot, typing: false })
    expect(message).toBe('下一条消息的思考深度已选为 high')
    expect(effort().value).toBe('high')
  }
  async function send() {
    const adapter = vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(async req => {
      req.onAccepted?.('X')
      return { sessionId: 'X', messageId: 'sent', acceptedAt: 1 }
    })
    const delivered = store().sendMessage(bot.id, 'Hello', undefined, true)
    await vi.advanceTimersByTimeAsync(500)
    await delivered
    expect(adapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'X', text: 'Hello' }))
    return adapter.mock.calls[0]![0].dashboardReasoningEffort
  }

  beforeEach(async () => {
    vi.useFakeTimers()
    clearOverviewSnapshots()
    let saved = 'medium'
    const model = { id: 'model', provider: 'provider' }
    hermes = {
      authStatus: vi.fn(async accountId => ({ accountId, signedIn: true, authMode: 'dashboard' })),
      rpc: vi.fn(async req => {
        if (req.op === 'setSessionPolicy') return new Promise(resolve => {
          resolveSave = status => {
            if (status === 200) saved = req.reasoningEffort
            resolve(status === 200 ? { ok: true, data: { ...model, reasoningEffort: saved } }
              : { ok: false, status, message: 'save failed' })
          }
        })
        if (req.op === 'sessionModel') return { ok: true, data: { ...model, reasoningEffort: req.sessionId === 'X' ? saved : 'none' } }
        if (req.op === 'models') return { ok: true, data: { options: [model] } }
        return { ok: true, data: [] }
      })
    }
    vi.stubGlobal('window', { electron: { hermes } })
    useBotStore.setState({
      bots: [bot], selectedBotId: bot.id, typing: {},
      accounts: { account: { id: 'account', platformId: 'hermes', displayName: 'Bot', handle: '', status: 'online' } }
    })
    ui = panel()
    ui.render()
    await flush()
    expect(effort().disabled).toBe(false)
  })

  afterEach(() => {
    ui.unmount()
    clearOverviewSnapshots()
    useBotStore.setState(initialState, true)
    usePrefsStore.setState(initialPrefs, true)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it.each([200, 501, 500])('sends a newer /reasoning choice even when it repeats an older preset (status %i)', async status => {
    await command()
    effort().onValueChange('low')
    expect(effort().disabled).toBe(true)
    await command()
    resolveSave(status)
    await flush()
    expect(effort().disabled).toBe(false)
    expect(effort().value).toBe('high')
    expect(await send()).toBe('high')
    expect(usePrefsStore.getState().pendingHermesReasoning[target]).toBeUndefined()
  })

  it('does not revive a stale fallback after the newer choice has already been sent', async () => {
    effort().onValueChange('low')
    await command()
    expect(await send()).toBe('high')
    resolveSave(501)
    await flush()
    expect(usePrefsStore.getState().pendingHermesReasoning[target]).toBeUndefined()
  })

  it.each([
    [200, 'low', undefined],
    [501, 'low', 'low'],
    [500, 'high', 'high']
  ] as const)('settles only the original session while another is selected (status %i)', async (status, displayed, outgoing) => {
    await command()
    effort().onValueChange('low')
    await store().switchHermesSession(bot.id, 'Y')
    ui.render()
    resolveSave(status)
    await flush()
    expect(effort().value).toBe('none')
    expect(effort().disabled).toBe(false)
    await store().switchHermesSession(bot.id, 'X')
    ui.render()
    await flush()
    expect(effort().value).toBe(displayed)
    expect(await send()).toBe(outgoing)
  })

  it('does not leave a preset on a deleted session', async () => {
    effort().onValueChange('low')
    await store().switchHermesSession(bot.id, 'Y')
    useBotStore.setState({ deletedHermesSessions: new Map([['account', new Set(['X'])]]) })
    resolveSave(501)
    await flush()
    expect(usePrefsStore.getState().pendingHermesReasoning[target]).toBeUndefined()
  })

  it('keeps the lock across Bot switches but lets a new login save independently', async () => {
    effort().onValueChange('low')
    const oldSave = resolveSave
    ui.unmount()
    const other = { ...bot, id: 'other', activeAccountId: 'other', accountIds: ['other'] }
    useBotStore.setState({ bots: [bot, other], accounts: { ...store().accounts, other: { ...store().accounts.account!, id: 'other' } } })
    store().selectBot(other.id)
    ui = panel()
    ui.render()
    await flush()
    expect(effort().disabled).toBe(false)
    ui.unmount()
    store().selectBot(bot.id)
    ui = panel()
    ui.render()
    await flush()
    expect(effort().disabled).toBe(true)
    invalidateHermesLogin(['account'])
    ui.render()
    await flush()
    expect(effort().disabled).toBe(false)
    await command()
    effort().onValueChange('medium')
    oldSave(501)
    await flush()
    expect(effort().disabled).toBe(true)
    expect(effort().value).toBe('high')
    resolveSave(501)
    await flush()
    expect(effort().disabled).toBe(false)
    expect(await send()).toBe('medium')
  })
})
