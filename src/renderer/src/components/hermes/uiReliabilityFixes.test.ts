import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_BULK_DELETE_SESSIONS } from '@shared/ipc'
import { Dialog } from '@/components/ui/Dialog'
import { Select } from '@/components/ui/Select'
import { hermesModelTargetKey, usePrefsStore } from '@/store/prefsStore'
import type { Bot } from '@/types'
import { HermesSessionsSection } from './HermesSessionsSection'
import { HermesGatewaySettingsPanel } from './HermesGatewaySettingsPanel'
import { HermesServerSection } from './HermesInfoSections'
import { clearOverviewSnapshots } from './overviewReadCache'

type Props = Record<string, any>
type Element = React.ReactElement<Props>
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
    useMemoValue(factory: () => unknown, deps: readonly unknown[]) {
      const i = cursor++
      if (changed(slots[i]?.deps, deps)) slots[i] = { deps, value: factory() }
      return slots[i].value
    },
    effect(callback: () => void | (() => void), deps?: readonly unknown[]) {
      const i = cursor++
      effectSlots.add(i)
      const latest: Effect | undefined = slots[i]
      if (changed(latest?.deps, deps)) effects.push(() => {
        latest?.cleanup?.()
        slots[i] = { deps, cleanup: callback() }
      })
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

vi.mock('@/lib/i18n', async original => {
  const actual = await original<typeof import('@/lib/i18n')>()
  return { ...actual, useT: () => actual.t }
})

vi.mock('react', async original => ({
  ...await original<typeof React>(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useState: (value: unknown) => runningFixture.state(value),
  useRef: (value: unknown) => runningFixture.ref(value),
  useCallback: (callback: unknown, deps: readonly unknown[]) => runningFixture.memo(callback, deps),
  useMemo: (factory: () => unknown, deps: readonly unknown[]) => runningFixture.useMemoValue(factory, deps),
  useEffect: (callback: () => void | (() => void), deps: readonly unknown[]) => runningFixture.effect(callback, deps)
}))

vi.mock('@/store/prefsStore', async original => {
  const actual = await original<typeof import('@/store/prefsStore')>()
  return {
    ...actual,
    usePrefsStore: Object.assign(
      (select: (s: ReturnType<typeof actual.usePrefsStore.getState>) => unknown) => select(actual.usePrefsStore.getState()),
      {
        getState: actual.usePrefsStore.getState,
        setState: actual.usePrefsStore.setState,
        subscribe: actual.usePrefsStore.subscribe
      }
    )
  }
})

const actions = vi.hoisted(() => ({
  switchHermesSession: vi.fn().mockResolvedValue(undefined),
  startNewHermesSession: vi.fn().mockResolvedValue(true),
  finishHermesSessionDeletion: vi.fn().mockResolvedValue(undefined),
  clearHermesSessionCache: vi.fn(),
  branchHermesSession: vi.fn(),
  selectBot: vi.fn()
}))

let bots: Bot[] = []
let accounts: Record<string, { id: string; platformId: 'hermes'; displayName: string; handle: string; status: 'online' | 'offline' | 'busy' | 'attention'; connectionGate?: 'manual' | 'network-lost' | 'unverified' }> = {}
let selectedBotId: string | null = 'bot-1'
let typingState: Record<string, boolean> = {}
let deletedMap = new Map<string, Set<string>>()

vi.mock('@/store/botStore', () => {
  const state = () => ({
    bots,
    accounts,
    selectedBotId,
    typing: typingState,
    creatingHermesSessions: {},
    deletedHermesSessions: deletedMap,
    messages: {},
    ...actions
  })
  return {
    useBotStore: Object.assign((select: (s: ReturnType<typeof state>) => unknown) => select(state()), { getState: state }),
    isHermesSessionCreationBlocked: (s: ReturnType<typeof state>, botId: string) => Boolean(s.typing[botId])
  }
})

let gatewayTurns: Record<string, 'working' | 'waiting'> = {}
const activityListeners = new Set<(s: { gatewayTurns: Record<string, 'working' | 'waiting'> }) => void>()
function setMockGatewayTurns(next: Record<string, 'working' | 'waiting'>) {
  gatewayTurns = next
  for (const listener of activityListeners) listener({ gatewayTurns })
}

vi.mock('@/store/hermesSessionActivity', async original => ({
  ...await original<typeof import('@/store/hermesSessionActivity')>(),
  useHermesSessionActivity: {
    getState: () => ({ gatewayTurns, manualCompressions: {}, pendingCompressions: {} }),
    subscribe: (listener: (s: { gatewayTurns: Record<string, 'working' | 'waiting'> }) => void) => {
      activityListeners.add(listener)
      return () => { activityListeners.delete(listener) }
    }
  }
}))

let hermes: Record<string, ReturnType<typeof vi.fn>>
vi.mock('@/store/hermesLogin', async original => {
  const actual = await original<typeof import('@/store/hermesLogin')>()
  return { ...actual, useHermesLoginVersion: actual.hermesLoginVersion }
})
vi.mock('@/lib/bridge', async original => ({
  ...await original<typeof import('@/lib/bridge')>(),
  getBridge: () => ({ hermes })
}))

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children), ...elements(node.props.action), ...elements(node.props.footer)]
}

function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Props>(node)) return ''
  return text(node.props.children) + text(node.props.action) + text(node.props.footer)
}

function control(tree: React.ReactNode, predicate: (el: Element) => boolean): Props {
  const match = elements(tree).find(predicate)
  if (!match) throw new Error(`Control not found in: ${text(tree)}`)
  return match.props
}

function button(tree: React.ReactNode, label: string) {
  return control(tree, el =>
    (el.type === 'button' || (typeof el.type === 'function' && Boolean(el.props.onClick))) &&
    text(el.props.children).trim() === label &&
    Boolean(el.props.onClick)
  )
}

const turn = () => new Promise<void>(resolve => queueMicrotask(resolve))
async function flush() { for (let i = 0; i < 12; i++) await turn() }

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-1',
    name: 'Hermes',
    emoji: '🤖',
    description: '',
    platformId: 'hermes',
    groupId: 'g1',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    activeSessionId: 'sess-active',
    hermesFace: { group: 'gw-1', profile: 'default', title: 'Hermes', shape: 'round', color: 'blue', animated: false },
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...overrides
  }
}

function mountSessions(accountId = 'acc-1', botId = 'bot-1') {
  const entry = HermesSessionsSection({ accountId, botId, dashboard: true }) as Element
  const ui = fixture(() => (entry.type as (props: Props) => Element)(entry.props))
  const load = async () => {
    ui.render()
    await vi.runOnlyPendingTimersAsync()
    await flush()
    return ui.render()
  }
  return { ...ui, load }
}

describe('UI reliability fixes (UI-1, UI-2, UI-4)', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.useFakeTimers()
    vi.stubGlobal('React', React)
    actions.switchHermesSession.mockResolvedValue(undefined)
    actions.startNewHermesSession.mockResolvedValue(true)
    actions.finishHermesSessionDeletion.mockResolvedValue(undefined)
    bots = [makeBot()]
    accounts = {
      'acc-1': { id: 'acc-1', platformId: 'hermes', displayName: 'Primary', handle: '', status: 'online' }
    }
    selectedBotId = 'bot-1'
    typingState = {}
    gatewayTurns = {}
    activityListeners.clear()
    deletedMap = new Map()
    hermes = { rpc: vi.fn(), listAccounts: vi.fn(), authStatus: vi.fn(), onEvent: vi.fn(() => () => {}) }
    clearOverviewSnapshots()
    usePrefsStore.setState({
      hermesModelPickerEnabled: true,
      disabledHermesModels: {},
      pendingHermesModels: {},
      pendingHermesReasoning: {}
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    clearOverviewSnapshots()
  })

  describe('UI-1: HermesSessionsSection bulk selection pruning and fresh activeSessionId cleanup', () => {
    it('prunes selected non-archived session when toggling archivedOnly so delete action becomes disabled with count 0', async () => {
      hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
        if (mainOnly) return { ok: true, data: [] }
        if (op === 'listSessions') {
          return {
            ok: true,
            data: [
              { id: 'sess-a', title: 'Regular Session A', archived: false },
              { id: 'sess-arch', title: 'Archived Session B', archived: true }
            ]
          }
        }
        return { ok: true, data: true }
      })

      const ui = mountSessions()
      let tree = await ui.load()

      button(tree, '批量选择').onClick()
      tree = ui.render()

      // Check session A (non-archived)
      const rowA = elements(tree).find(el => el.type === 'li' && el.key === 'sess-a')!
      control(rowA, el => el.type === 'input' && el.props.type === 'checkbox').onChange()
      tree = ui.render()
      expect(text(tree)).toContain(`已选 1/${MAX_BULK_DELETE_SESSIONS}`)
      expect(button(tree, '删除所选 (1)').disabled).toBe(false)

      // Toggle "只看归档" -> session A leaves visibleRows
      button(tree, '只看归档').onClick()
      tree = ui.render()
      expect(text(tree)).toContain(`已选 0/${MAX_BULK_DELETE_SESSIONS}`)
      const deleteBtn = button(tree, '删除所选 (0)')
      expect(deleteBtn.disabled).toBe(true)

      // Toggling back off must NOT resurrect the pruned hidden selection
      button(tree, '只看归档').onClick()
      tree = ui.render()
      expect(text(tree)).toContain(`已选 0/${MAX_BULK_DELETE_SESSIONS}`)
      expect(button(tree, '删除所选 (0)').disabled).toBe(true)
      expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'bulkDeleteSessions' }))
      ui.unmount()
    })

    it('drops a selected session when gatewayTurns marks it running so it cannot be bulk deleted', async () => {
      hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
        if (mainOnly) return { ok: true, data: [] }
        if (op === 'listSessions') {
          return {
            ok: true,
            data: [
              { id: 'sess-a', title: 'Session A' },
              { id: 'sess-b', title: 'Session B' }
            ]
          }
        }
        return { ok: true, data: true }
      })

      const ui = mountSessions()
      let tree = await ui.load()

      button(tree, '批量选择').onClick()
      tree = ui.render()

      const rowA = elements(tree).find(el => el.type === 'li' && el.key === 'sess-a')!
      control(rowA, el => el.type === 'input' && el.props.type === 'checkbox').onChange()
      tree = ui.render()
      expect(text(tree)).toContain(`已选 1/${MAX_BULK_DELETE_SESSIONS}`)
      expect(button(tree, '删除所选 (1)').disabled).toBe(false)

      // Session A transitions to running in gatewayTurns
      setMockGatewayTurns({ [hermesModelTargetKey('acc-1', 'sess-a')]: 'working' })
      tree = ui.render()

      const updatedRowA = elements(tree).find(el => el.type === 'li' && el.key === 'sess-a')!
      const checkboxA = control(updatedRowA, el => el.type === 'input' && el.props.type === 'checkbox')
      expect(checkboxA.checked).toBe(false)
      expect(checkboxA.disabled).toBe(true)
      expect(text(tree)).toContain(`已选 0/${MAX_BULK_DELETE_SESSIONS}`)
      expect(button(tree, '删除所选 (0)').disabled).toBe(true)
      expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'bulkDeleteSessions' }))
      ui.unmount()
    })

    it('calls finishHermesSessionDeletion when bot.activeSessionId switches into the bulk-deleted batch while RPC is pending', async () => {
      bots = [makeBot({ activeSessionId: 'sess-x' })]
      let resolveBulk!: (reply: unknown) => void
      const bulkPromise = new Promise(resolve => { resolveBulk = resolve })
      hermes.rpc.mockImplementation(({ op, mainOnly }) => {
        if (mainOnly) return Promise.resolve({ ok: true, data: [] })
        if (op === 'listSessions') {
          return Promise.resolve({
            ok: true,
            data: [
              { id: 'sess-y', title: 'Session Y' },
              { id: 'sess-z', title: 'Session Z' }
            ]
          })
        }
        if (op === 'bulkDeleteSessions') return bulkPromise
        return Promise.resolve({ ok: true, data: true })
      })

      const ui = mountSessions()
      let tree = await ui.load()

      button(tree, '批量选择').onClick()
      tree = ui.render()
      button(tree, '全选可删项').onClick()
      tree = ui.render()
      button(tree, '删除所选 (2)').onClick()
      tree = ui.render()

      const dlg = control(tree, el => el.type === Dialog && el.props.open)
      button(dlg.footer, '确认删除').onClick()
      expect(hermes.rpc).toHaveBeenCalledWith({
        accountId: 'acc-1',
        op: 'bulkDeleteSessions',
        ids: ['sess-y', 'sess-z']
      })

      // Switch activeSessionId into the batch (sess-y) while RPC is still in flight
      bots = [makeBot({ activeSessionId: 'sess-y' })]

      resolveBulk({
        ok: true,
        data: { supported: true, ok: true, deleted: 2, deletedIds: ['sess-y', 'sess-z'], skippedActive: [] }
      })
      await flush()

      expect(actions.finishHermesSessionDeletion).toHaveBeenCalledExactlyOnceWith('bot-1', 'acc-1', 'sess-y')
      expect(actions.clearHermesSessionCache).toHaveBeenCalledExactlyOnceWith('acc-1', 'sess-z')
      ui.unmount()
    })
  })

  describe('UI-2: HermesGatewaySettingsPanel prioritizes active bot over default profile', () => {
    it('selects the active non-default profile bot on open, and falls back to default when switching to another gateway', async () => {
      bots = [
        makeBot({ id: 'bot-default', name: 'Default Bot', accountIds: ['gw1-default'], activeAccountId: 'gw1-default' }),
        makeBot({ id: 'bot-coder', name: 'Coder Bot', accountIds: ['gw1-coder'], activeAccountId: 'gw1-coder' }),
        makeBot({ id: 'bot-gw2-work', name: 'GW2 Work', accountIds: ['gw2-work'], activeAccountId: 'gw2-work' }),
        makeBot({ id: 'bot-gw2-default', name: 'GW2 Default', accountIds: ['gw2-default'], activeAccountId: 'gw2-default' })
      ]
      selectedBotId = 'bot-coder'
      accounts = {
        'gw1-default': { id: 'gw1-default', platformId: 'hermes', displayName: 'Default', handle: '', status: 'online' },
        'gw1-coder': { id: 'gw1-coder', platformId: 'hermes', displayName: 'Coder', handle: '', status: 'online' },
        'gw2-work': { id: 'gw2-work', platformId: 'hermes', displayName: 'GW2 Work', handle: '', status: 'online' },
        'gw2-default': { id: 'gw2-default', platformId: 'hermes', displayName: 'GW2 Default', handle: '', status: 'online' }
      }
      hermes.listAccounts.mockResolvedValue([
        {
          accountId: 'gw1-default',
          signedIn: true,
          authMode: 'dashboard',
          dashboardGroup: 'gw-1',
          dashboardProfile: 'default',
          dashboardUser: 'alice',
          displayName: 'Gateway 1',
          baseUrl: 'https://gw1.invalid'
        },
        {
          accountId: 'gw1-coder',
          signedIn: true,
          authMode: 'dashboard',
          dashboardGroup: 'gw-1',
          dashboardProfile: 'coder',
          dashboardUser: 'alice',
          displayName: 'Gateway 1',
          baseUrl: 'https://gw1.invalid'
        },
        {
          accountId: 'gw2-work',
          signedIn: true,
          authMode: 'dashboard',
          dashboardGroup: 'gw-2',
          dashboardProfile: 'work',
          dashboardUser: 'bob',
          displayName: 'Gateway 2',
          baseUrl: 'https://gw2.invalid'
        },
        {
          accountId: 'gw2-default',
          signedIn: true,
          authMode: 'dashboard',
          dashboardGroup: 'gw-2',
          dashboardProfile: 'default',
          dashboardUser: 'bob',
          displayName: 'Gateway 2',
          baseUrl: 'https://gw2.invalid'
        }
      ])

      const ui = fixture(HermesGatewaySettingsPanel)
      ui.render()
      await flush()
      let tree = ui.render()

      const gatewaySelect = () => control(tree, el => el.type === Select && el.props['aria-label'] === '网关')
      const botSelect = () => control(tree, el => el.type === Select && el.props['aria-label'] === '配置 Bot')
      const activePanelAccountId = () => elements(tree).find(el => typeof el.props.accountId === 'string')?.props.accountId

      // Opens on gw-1 with active non-default profile 'gw1-coder' selected
      expect(gatewaySelect().value).toBe('gw-1')
      expect(botSelect().value).toBe('gw1-coder')
      expect(activePanelAccountId()).toBe('gw1-coder')

      // Switching gateway to gw-2 falls back to gw-2's default profile ('gw2-default'), not first item ('gw2-work')
      gatewaySelect().onValueChange('gw-2')
      tree = ui.render()
      expect(gatewaySelect().value).toBe('gw-2')
      expect(botSelect().value).toBe('gw2-default')
      expect(activePanelAccountId()).toBe('gw2-default')
      ui.unmount()
    })
  })

  describe('UI-4: HermesServerSection streamlined policy selector switches live sessions immediately and stores draft presets cleanly', () => {
    it('switches reasoning effort via setSessionPolicy on live sessions, shows errors on failure, and stores pending preset on blank drafts without redundant copy', async () => {
      let currentSessionEffort: string | undefined = undefined
      const bot = makeBot({
        id: 'bot-effort',
        activeAccountId: 'acc-effort',
        activeSessionId: 'sess-effort',
        hermesRuntime: { model: 'gpt-4.1', provider: 'openai' }
      })
      bots = [bot]
      accounts = {
        'acc-effort': { id: 'acc-effort', platformId: 'hermes', displayName: 'Effort', handle: '', status: 'online' }
      }
      hermes.authStatus.mockResolvedValue({
        accountId: 'acc-effort',
        signedIn: true,
        authMode: 'dashboard',
        baseUrl: 'https://effort.invalid'
      })
      hermes.rpc.mockImplementation(async (req: { op: string; reasoningEffort?: string }) => {
        if (req.op === 'sessionModel') {
          return {
            ok: true,
            data: { id: 'gpt-4.1', provider: 'openai', reasoningEffort: currentSessionEffort }
          }
        }
        if (req.op === 'setSessionPolicy') {
          currentSessionEffort = req.reasoningEffort
          return {
            ok: true,
            data: { id: 'gpt-4.1', provider: 'openai', reasoningEffort: req.reasoningEffort }
          }
        }
        if (req.op === 'models') {
          return {
            ok: true,
            data: { profileModel: 'gpt-4.1', profileProvider: 'openai', options: [{ id: 'gpt-4.1', provider: 'openai' }] }
          }
        }
        return { ok: true, data: {} }
      })

      const target = hermesModelTargetKey('acc-effort', 'sess-effort')
      usePrefsStore.setState({ pendingHermesReasoning: { [target]: 'low' } })
      const ui = fixture(() => HermesServerSection({ bot }))
      ui.render()
      await flush()

      const effortSelect = () => control(ui.render(), el => el.type === Select && el.props['aria-label'] === '思考深度')
      expect(effortSelect().value).toBe('low')

      // Case 1: live session -> choosing 'high' sends setSessionPolicy immediately, clears pending preset, and renders no redundant hints.
      effortSelect().onValueChange('high')
      await flush()
      expect(hermes.rpc).toHaveBeenCalledWith({
        accountId: 'acc-effort',
        op: 'setSessionPolicy',
        sessionId: 'sess-effort',
        reasoningEffort: 'high'
      })
      expect(usePrefsStore.getState().pendingHermesReasoning[target]).toBeUndefined()
      expect(effortSelect().value).toBe('high')
      const rendered = text(ui.render())
      expect(rendered).toContain('模型设置')
      expect(rendered).not.toContain('Bot 默认模型')
      expect(rendered).not.toContain('当前模型')
      expect(rendered).not.toContain('模型预设')
      expect(rendered).not.toContain('下一条消息使用')
      expect(rendered).not.toContain('取消模型预设')
      expect(rendered).not.toContain('取消选择')

      // Failure surfaces an error alert without pretending success.
      hermes.rpc.mockResolvedValueOnce({ ok: false, status: 500, message: '无法修改思考深度' })
      effortSelect().onValueChange('medium')
      await flush()
      expect(text(control(ui.render(), el => el.props.role === 'alert').children)).toBe('无法修改思考深度')
      expect(effortSelect().value).toBe('high')
      ui.unmount()

      // Case 2: blank draft session -> writes pending preset directly without calling setSessionPolicy.
      clearOverviewSnapshots()
      hermes.rpc.mockClear()
      const draftBot = makeBot({
        id: 'bot-effort',
        activeAccountId: 'acc-effort',
        activeSessionId: 'draft_effort',
        hermesRuntime: { model: 'gpt-4.1', provider: 'openai' }
      })
      bots = [draftBot]
      const draftTarget = hermesModelTargetKey('acc-effort', 'draft_effort')
      usePrefsStore.setState({ pendingHermesReasoning: {} })

      const ui2 = fixture(() => HermesServerSection({ bot: draftBot }))
      ui2.render()
      await flush()

      const effortSelect2 = () => control(ui2.render(), el => el.type === Select && el.props['aria-label'] === '思考深度')
      expect(effortSelect2().value).toBe('')
      effortSelect2().onValueChange('medium')
      expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'setSessionPolicy')).toHaveLength(0)
      expect(usePrefsStore.getState().pendingHermesReasoning[draftTarget]).toBe('medium')
      expect(effortSelect2().value).toBe('medium')
      expect(text(ui2.render())).not.toContain('下一条消息使用')
      expect(text(ui2.render())).not.toContain('取消选择')
      ui2.unmount()
    })
  })
})
