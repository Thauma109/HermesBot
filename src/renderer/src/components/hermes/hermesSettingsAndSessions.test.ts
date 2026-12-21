import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HermesSessionsSection } from './HermesSessionsSection'
import { renderToStaticMarkup } from 'react-dom/server'
import { ConfigureSectionsDialog } from '@/components/sidebar/ConfigureSectionsDialog'
import { Select } from '@/components/ui/Select'
import { HermesServerSection } from './HermesInfoSections'
import { HermesGatewaySettingsPanel } from './HermesGatewaySettingsPanel'
import { CreateHermesBotDialog } from './CreateHermesBotDialog'
import { HermesAccountsSettingsPanel } from './HermesAccountsSettingsPanel'
import { HermesDashboardLoginFields } from './HermesSignInFields'
import { syncHermesProfiles } from '@/services/hermesProfiles'
import { useGatewayData } from './useGatewayData'
import { canSendFromAccount } from '@/lib/selectors'
import {
  clearGatewaySettingsCache,
  readGatewaySettingsCache,
  saveGatewaySettingsCache
} from './gatewaySettingsCache'
import { HermesMemorySection, HermesProfileSection } from './HermesProfileSections'
import { HermesMessagingPanel } from './HermesMessagingPanel'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { Dialog } from '@/components/ui/Dialog'
type Props = Record<string, any>
type Element = React.ReactElement<Props>
type Effect = { deps?: readonly unknown[]; cleanup?: () => void }
let runningFixture: ReturnType<typeof fixture>

// Node-only fixture: exercise the components' real callbacks, state and effects without DOM/Electron.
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

vi.mock('react', async (original) => ({
  ...await original<typeof React>(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useState: (value: unknown) => runningFixture.state(value),
  useMemo: (calculate: () => unknown) => calculate(),
  useRef: (value: unknown) => runningFixture.ref(value),
  useCallback: (callback: unknown, deps: readonly unknown[]) => runningFixture.memo(callback, deps),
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
  removeBot: vi.fn(),
  removeGateway: vi.fn(),
  resetBotSessionState: vi.fn(),
  connectAccount: vi.fn().mockResolvedValue(undefined),
  switchHermesSession: vi.fn(),
  startNewHermesSession: vi.fn(),
  finishHermesSessionDeletion: vi.fn()
}))
let bots: { id: string; name?: string; accountIds?: string[]; activeAccountId: string; activeSessionId: string; platformId?: 'hermes' }[]
let selectedBotId: string
let sessionStore: (typeof import('@/store/botStore'))['useBotStore'] | undefined
vi.mock('@/store/botStore', async original => {
  const actual = await original<typeof import('@/store/botStore')>()
  const state = () => sessionStore?.getState() ?? { bots, selectedBotId, accounts: {}, messages: {}, typing: {}, creatingHermesSessions: {}, deletedHermesSessions: new Map(), ...actions }
  return {
    useBotStore: Object.assign((select: (s: ReturnType<typeof state>) => unknown) => select(state()), { getState: state, setState: actual.useBotStore.setState }),
    isHermesSessionCreationBlocked: actual.isHermesSessionCreationBlocked
  }
})

let hermes: Record<string, ReturnType<typeof vi.fn>>
vi.mock('@/store/hermesLogin', async original => {
  const actual = await original<typeof import('@/store/hermesLogin')>()
  return { ...actual, useHermesLoginVersion: actual.hermesLoginVersion }
})
vi.mock('@/lib/bridge', async (original) => ({ ...await original<typeof import('@/lib/bridge')>(), getBridge: () => ({ hermes }) }))
vi.mock('@/services/hermesProfiles', () => ({ syncHermesProfiles: vi.fn() }))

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
  if (!match) throw new Error(`Control not found: ${text(tree)}`)
  return match.props
}
function button(tree: React.ReactNode, label: string) {
  return control(tree, element => text(element.props.children).trim() === label && !!element.props.onClick)
}
function dashboardInput(tree: React.ReactNode, autoComplete: string) {
  const fields = elements(tree).find(el => el.type === HermesDashboardLoginFields)
  if (!fields) throw new Error(`Dashboard login fields not found: ${text(tree)}`)
  const rendered = (fields.type as (props: Props) => Element)(fields.props)
  return control(rendered, el => el.type === 'input' && el.props.autoComplete === autoComplete)
}
const turn = () => new Promise<void>(resolve => queueMicrotask(resolve))
async function flush() { for (let i = 0; i < 12; i++) await turn() }
const rows = (offset: number, count = 30) => Array.from({ length: count }, (_, i) => ({ id: `session-${offset + i}`, title: `Title ${offset + i}` }))
function sessions(dashboard: boolean, accountId = 'fixture', botId = 'bot') {
  const entry = HermesSessionsSection({ accountId, botId, dashboard }) as Element
  let visible = true
  const render = fixture(() => (entry.type as (props: Props) => Element)({ ...entry.props, visible }))
  const load = async () => {
    render.render()
    await vi.runOnlyPendingTimersAsync()
    return render.render()
  }
  return { ...render, load, setVisible: (next: boolean) => { visible = next; return render.render() } }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  vi.stubGlobal('React', React)
  bots = []
  selectedBotId = 'bot'
  sessionStore = undefined
  hermes = { rpc: vi.fn() }
  clearGatewaySettingsCache()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('preserves filtered pages across tab switches and advances search limit without offset', async () => {
  const requests: Array<{ limit?: number; offset?: number }> = []
  hermes.rpc.mockImplementation(async ({ op, mainOnly, limit, offset }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op !== 'searchSessions') return { ok: true, data: [] }
    requests.push({ limit, offset })
    const count = Math.min(limit ?? 30, 61)
    return { ok: true, data: rows(0, count).map(row => ({ ...row, archived: true })) }
  })
  const ui = sessions(true)
  let tree = await ui.load()
  control(tree, el => el.props.type === 'search').onChange({ target: { value: 'Title' } })
  tree = await ui.load()
  button(tree, '只看归档').onClick()
  tree = ui.render()
  button(tree, '继续加载').onClick()
  tree = await ui.load()
  expect(text(tree)).toContain('Title 59')

  ui.setVisible(false)
  await vi.advanceTimersByTimeAsync(31_000)
  tree = ui.setVisible(true)
  expect(control(tree, el => el.props.type === 'search').value).toBe('Title')
  expect(text(tree)).toContain('Title 59')
  expect(requests).toEqual([{ limit: 30, offset: undefined }, { limit: 60, offset: undefined }])
  button(tree, '继续加载').onClick()
  tree = await ui.load()
  expect(text(tree)).toContain('Title 60')
  expect(text(tree)).not.toContain('继续加载')
  expect(requests).toEqual([
    { limit: 30, offset: undefined },
    { limit: 60, offset: undefined },
    { limit: 90, offset: undefined }
  ])
  ui.unmount()
})

it('reaches search matches 31-100 via limit cap and hides Load More at 100 or when no new rows arrive', async () => {
  const limits: number[] = []
  hermes.rpc.mockImplementation(async ({ op, mainOnly, limit, offset }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op !== 'searchSessions') return { ok: true, data: [] }
    expect(offset).toBeUndefined()
    limits.push(limit)
    return { ok: true, data: rows(0, limit) }
  })
  const ui = sessions(true)
  let tree = await ui.load()
  control(tree, el => el.props.type === 'search').onChange({ target: { value: 'Title' } })
  tree = await ui.load()
  expect(text(tree)).toContain('Title 29')
  expect(text(tree)).toContain('继续加载')

  button(tree, '继续加载').onClick()
  tree = await ui.load()
  expect(text(tree)).toContain('Title 59')
  expect(text(tree)).toContain('继续加载')

  button(tree, '继续加载').onClick()
  tree = await ui.load()
  expect(text(tree)).toContain('Title 89')
  expect(text(tree)).toContain('继续加载')

  button(tree, '继续加载').onClick()
  tree = await ui.load()
  expect(text(tree)).toContain('Title 99')
  expect(text(tree)).not.toContain('继续加载')
  expect(limits).toEqual([30, 60, 90, 100])
  ui.unmount()

  // Also stops offering Load More if a wider limit returns no new rows.
  const staleLimits: number[] = []
  hermes.rpc.mockImplementation(async ({ op, mainOnly, limit, offset }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op !== 'searchSessions') return { ok: true, data: [] }
    expect(offset).toBeUndefined()
    staleLimits.push(limit)
    return { ok: true, data: rows(0, 30) }
  })
  const ui2 = sessions(true)
  let tree2 = await ui2.load()
  control(tree2, el => el.props.type === 'search').onChange({ target: { value: 'Exact30' } })
  tree2 = await ui2.load()
  expect(text(tree2)).toContain('继续加载')
  button(tree2, '继续加载').onClick()
  tree2 = await ui2.load()
  expect(text(tree2)).not.toContain('继续加载')
  expect(staleLimits).toEqual([30, 60])
  ui2.unmount()
})

it('keeps the last first page when a refresh after reopening gets a temporary 404', async () => {
  let reads = 0
  hermes.rpc.mockImplementation(async ({ mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    reads++
    return reads === 1 ? { ok: true, data: rows(0) } : { ok: false, status: 404, message: 'Temporary view unavailable' }
  })
  const ui = sessions(true)
  let tree = await ui.load()
  expect(text(tree)).toContain('Title 29')

  ui.setVisible(false)
  await vi.advanceTimersByTimeAsync(31_000)
  ui.setVisible(true)
  tree = await ui.load()
  expect(reads).toBe(2)
  expect(text(tree)).toContain('Title 29')
  expect(text(elements(tree).find(el => el.props.role === 'alert'))).toBe('读取会话失败，请重试')
  expect(text(tree)).toContain('重试此页')
  ui.unmount()
})

it('drops an old cleanup confirmation if the user left and reopened the tab', async () => {
  let completeCount!: (result: unknown) => void
  const delayedCount = new Promise<unknown>(resolve => { completeCount = resolve })
  hermes.rpc.mockImplementation(async ({ op }) =>
    op === 'countEmptySessions' ? delayedCount : { ok: true, data: [] })
  const ui = sessions(true)
  const tree = await ui.load()
  button(tree, '清理空会话').onClick()
  expect(hermes.rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'countEmptySessions' }))
  ui.setVisible(false)
  ui.setVisible(true)
  completeCount({ ok: true, data: { supported: true, count: 2 } })
  await flush()

  expect(elements(ui.render()).some(el => el.props.title === '清理空会话？')).toBe(false)
  ui.unmount()
})

it.each([
  { dashboard: false, term: '', message: '503 Service Unavailable', alert: '读取会话失败，请重试' },
  { dashboard: true, term: '', message: '模拟网关繁忙', alert: '模拟网关繁忙' },
  { dashboard: true, term: 'needle', message: '503 Service Unavailable', alert: '读取会话失败，请重试' }
])('retries the failed page before advancing ($dashboard, $term)', async ({ dashboard, term, message, alert }) => {
  const cursors: number[] = []
  let failed = false
  hermes.rpc.mockImplementation(async ({ op, mainOnly, offset, limit }) => {
    if (mainOnly) return { ok: true, data: [{ id: 'main', title: 'Bot Chat' }] }
    if (op !== (term ? 'searchSessions' : 'listSessions')) return { ok: true, data: [] }
    if (term) {
      expect(offset).toBeUndefined()
      cursors.push(limit)
      if (limit === 60 && !failed) {
        failed = true
        return { ok: false, status: 503, message }
      }
      return { ok: true, data: rows(0, Math.min(limit, 61)) }
    }
    cursors.push(offset)
    if (offset === 30 && !failed) {
      failed = true
      return { ok: false, status: 503, message }
    }
    return { ok: true, data: rows(offset, offset === 60 ? 1 : 30) }
  })
  const ui = sessions(dashboard)
  let tree = await ui.load()
  if (term) {
    control(tree, el => el.props.type === 'search').onChange({ target: { value: term } })
    tree = await ui.load()
  }
  button(tree, '继续加载').onClick()
  tree = await ui.load()
  expect(text(tree)).toContain('Title 0')
  expect(text(tree)).toContain(alert)
  expect(cursors).toEqual(term ? [30, 60] : [0, 30])
  button(tree, '重试此页').onClick()
  tree = await ui.load()
  expect(cursors).toEqual(term ? [30, 60, 60] : [0, 30, 30])
  expect(text(tree)).not.toContain(alert)
  expect(text(tree)).toContain('Title 30')
  button(tree, '继续加载').onClick()
  tree = await ui.load()
  expect(cursors).toEqual(term ? [30, 60, 60, 90] : [0, 30, 30, 60])
  expect(text(tree)).toContain('Title 60')
  expect(hermes.rpc.mock.calls.filter(([request]) => request.mainOnly)).toHaveLength(dashboard ? 1 : 0)
  ui.unmount()
})

it('retries a failed first page without needing a previous result', async () => {
  hermes.rpc.mockResolvedValueOnce({ ok: false, status: 503, message: '503 Service Unavailable' })
    .mockResolvedValueOnce({ ok: true, data: rows(0, 1) })
  const ui = sessions(false)
  const tree = await ui.load()
  expect(text(tree)).toContain('读取会话失败，请重试')
  button(tree, '重试此页').onClick()
  expect(text(await ui.load())).toContain('Title 0')
  expect(hermes.rpc.mock.calls.map(([request]) => request.offset)).toEqual([0, 0])
  ui.unmount()
})

it.each([false, true])('distinguishes another archive page from the last result (archived: %s)', async archived => {
  hermes.rpc.mockImplementation(async ({ mainOnly, offset }) => ({ ok: true,
    data: mainOnly ? [] : offset ? [{ id: 'last-row', title: '最后一页会话', archived }] : rows(0) }))
  const ui = sessions(true)
  let tree = await ui.load()
  button(tree, '只看归档').onClick()
  tree = ui.render()
  expect(text(tree)).toContain('已加载的会话中没有归档')
  button(tree, '继续加载').onClick()
  tree = await ui.load()
  expect(text(tree)).toContain(archived ? '最后一页会话' : '没有已归档的会话')
  expect(text(tree)).not.toContain('当前页')
  expect(text(tree)).not.toContain('继续加载')
  ui.unmount()
})

it.each(['search', 'refresh'] as const)('ignores a failed old page when starting a new %s', async mode => {
  let failOldPage!: (response: unknown) => void
  const oldPage = new Promise(resolve => { failOldPage = resolve })
  hermes.rpc.mockImplementation(async ({ op, mainOnly, offset }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'searchSessions') return { ok: true, data: [{ id: 'new', title: 'needle' }] }
    if (offset === 30) return oldPage
    return { ok: true, data: rows(0) }
  })
  const ui = sessions(true)
  let tree = await ui.load()
  button(tree, '继续加载').onClick()
  tree = await ui.load()
  if (mode === 'search') control(tree, el => el.props.type === 'search').onChange({ target: { value: 'needle' } })
  else control(tree, el => el.type === RefreshButton).onClick()
  failOldPage({ ok: false, status: 503, message: '过期的分页错误' })
  await flush()
  expect(text(ui.render())).not.toContain('过期的分页错误')
  tree = await ui.load()
  expect(text(tree)).not.toContain('过期的分页错误')
  expect(text(tree)).toContain(mode === 'search' ? 'needle' : 'Title 0')
  expect(hermes.rpc.mock.calls.filter(([request]) => !request.mainOnly).map(([request]) => request.offset))
    .toEqual(mode === 'search' ? [0, 30, undefined] : [0, 30, 0])
  ui.unmount()
})

it('disables the new-session button while a creation is still in flight', async () => {
  const actual = await vi.importActual<typeof import('@/store/botStore')>('@/store/botStore')
  sessionStore = actual.useBotStore
  const onlineAccount = { id: 'fixture', platformId: 'hermes' as const, handle: 'fixture', displayName: 'fixture', status: 'online' as const }
  sessionStore.setState({ bots: [{ id: 'bot', name: 'bot', platformId: 'hermes', groupId: 'fixture',
    accountIds: ['fixture'], activeAccountId: 'fixture', activeSessionId: 'kept', emoji: '', description: '',
    memory: [], notes: '', createdAt: 1, unread: 0 }], accounts: { fixture: onlineAccount }, selectedBotId: 'bot', messages: {},
    deletedHermesSessions: new Map(), typing: {}, creatingHermesSessions: {} })
  hermes.rpc.mockImplementation(async ({ mainOnly }) => mainOnly
    ? { ok: true, data: [] } : { ok: true, data: rows(0, 1) })
  const ui = sessions(true)
  let tree = await ui.load()
  const newSession = () => elements(tree).find(el => el.props.label === '新建会话')
  expect(newSession()?.props.disabled).toBe(false)
  sessionStore.setState(state => ({
    creatingHermesSessions: { ...state.creatingHermesSessions, bot: Symbol('pending') }
  }))
  tree = ui.render()
  expect(newSession()?.props.disabled).toBe(true)
  sessionStore.setState({ creatingHermesSessions: {}, typing: { bot: true } })
  tree = ui.render()
  expect(newSession()?.props.disabled).toBe(true)
  sessionStore.setState({ typing: {}, accounts: { fixture: { ...onlineAccount, status: 'offline' } } })
  tree = ui.render()
  expect(newSession()?.props.disabled).toBe(true)
  sessionStore.setState({ accounts: { fixture: { ...onlineAccount, connectionGate: 'network-lost' } } })
  tree = ui.render()
  expect(newSession()?.props.disabled).toBe(true)
  ui.unmount()
})

it.each(['page', 'search', 'failure'] as const)('reconciles a slow delete with the remounted account list (%s)', async mode => {
  const actual = await vi.importActual<typeof import('@/store/botStore')>('@/store/botStore')
  sessionStore = actual.useBotStore
  const makeBot = (id: string, account: string) => ({ id, name: id, platformId: 'hermes' as const,
    groupId: 'fixture', accountIds: [account], activeAccountId: account, activeSessionId: 'kept',
    emoji: '', description: '', memory: [], notes: '', createdAt: 1, unread: 0 })
  sessionStore.setState({ bots: [makeBot('bot', 'fixture'), makeBot('other', 'second')], accounts: {},
    selectedBotId: 'bot', messages: {}, deletedHermesSessions: new Map(), typing: {}, creatingHermesSessions: {} })
  vi.stubGlobal('window', { electron: { hermes } })
  const gate = () => {
    let resolve!: (reply: unknown) => void
    const promise = new Promise(done => { resolve = done })
    return { promise, resolve }
  }
  const deletion = gate(), lateBatch = gate(), lateMain = gate()
  let returned = false
  const firstPage = rows(0)
  hermes.rpc.mockImplementation(({ op, mainOnly, accountId, offset }) => {
    if (op === 'deleteSession') return deletion.promise
    if (op === 'getSessionMessages') return Promise.resolve({ ok: true, data: [] })
    if (mainOnly) return returned && accountId === 'fixture' ? lateMain.promise : Promise.resolve({ ok: true, data: [] })
    if (offset === 30 || op === 'searchSessions') return lateBatch.promise
    return Promise.resolve({ ok: true, data: firstPage })
  })
  const hasRow = (tree: Element, id: string) => elements(tree).some(el => el.type === 'li' && el.key === id)
  const rowClick = (tree: Element) => control(control(tree, el => el.type === 'li' && el.key === 'session-0').children,
    el => el.type === 'button' && !!el.props.onPointerMove).onClick
  const clickEvent = { currentTarget: { blur() {} } }
  const a = sessions(true)
  let tree = await a.load()
  control(tree, el => el.props.danger && !!el.props.onSelect).onSelect()
  button(a.render(), '删除会话').onClick()
  expect(hermes.rpc).toHaveBeenCalledWith({ accountId: 'fixture', op: 'deleteSession', sessionId: 'session-0' })
  a.unmount()
  sessionStore.getState().selectBot('other')
  const b = sessions(true, 'second', 'other')
  expect(hasRow(await b.load(), 'session-0')).toBe(true)
  b.unmount()
  sessionStore.getState().selectBot('bot')
  returned = true
  const back = sessions(true)
  tree = await back.load()
  expect(hasRow(tree, 'session-0')).toBe(true)
  const staleClick = rowClick(tree)
  if (mode === 'search') control(tree, el => el.props.type === 'search').onChange({ target: { value: 'Title' } })
  else button(tree, '继续加载').onClick()
  tree = await back.load()
  expect(hasRow(tree, 'session-0')).toBe(true)
  expect(hermes.rpc).toHaveBeenCalledWith({ accountId: 'fixture', ...(mode === 'search'
    ? { op: 'searchSessions', query: 'Title' } : { op: 'listSessions', offset: 30 }), limit: 30, withPageInfo: true })
  deletion.resolve(mode === 'failure' ? { ok: false, status: 503, message: 'fixture failure' } : { ok: true, data: true })
  await flush()
  expect(hasRow(back.render(), 'session-0')).toBe(mode === 'failure')
  staleClick(clickEvent)
  expect(sessionStore.getState().bots[0]?.activeSessionId).toBe(mode === 'failure' ? 'session-0' : 'kept')
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'getSessionMessages')).toHaveLength(mode === 'failure' ? 1 : 0)
  lateBatch.resolve({ ok: true, data: [firstPage[0], { id: 'survivor', title: 'Another match' }] })
  lateMain.resolve({ ok: true, data: [{ id: 'session-0', title: 'Bot Chat' }, { id: 'live-main', title: 'Bot Chat' }] })
  await flush()
  tree = back.render()
  expect(hasRow(tree, 'session-0')).toBe(mode === 'failure')
  expect(hasRow(tree, 'survivor')).toBe(true)
  if (mode === 'page') expect(hasRow(tree, 'live-main')).toBe(true)
  back.unmount()
  sessionStore.getState().selectBot('other')
  const otherAgain = sessions(true, 'second', 'other')
  tree = await otherAgain.load()
  expect(hasRow(tree, 'session-0')).toBe(true)
  rowClick(tree)(clickEvent)
  expect(sessionStore.getState().bots[1]?.activeSessionId).toBe('session-0')
  expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'createSession' }))
  otherAgain.unmount()
})

it.each([
  ['deleteSession', 'same'], ['deleteSession', 'relogin'],
  ['bulkDeleteSessions', 'same'], ['bulkDeleteSessions', 'relogin'], ['bulkDeleteSessions', 'during recovery']
] as const)('applies %s after unmount only to the issuing login (%s)', async (op, mode) => {
  const { invalidateHermesLogin } = await import('@/store/hermesLogin')
  sessionStore = (await vi.importActual<typeof import('@/store/botStore')>('@/store/botStore')).useBotStore
  const accountId = 'delete-scope'
  const bot = { id: 'bot', name: 'bot', platformId: 'hermes' as const, groupId: accountId, accountIds: [accountId],
    activeAccountId: accountId, activeSessionId: 'session-0', emoji: '', description: '', memory: [], notes: '', createdAt: 1, unread: 0 }
  const account = { id: accountId, platformId: 'hermes' as const, handle: accountId, displayName: accountId, status: 'online' as const }
  sessionStore.setState({ bots: [bot], accounts: { [accountId]: account }, selectedBotId: 'bot', messages: {},
    deletedHermesSessions: new Map(), typing: {}, creatingHermesSessions: {} })
  vi.stubGlobal('window', { electron: { hermes } })
  const bulk = op === 'bulkDeleteSessions'
  const ids = bulk ? ['session-0', 'session-1'] : ['session-0']
  let release!: () => void
  const deletion = new Promise<void>(resolve => { release = resolve })
  let recover!: () => void
  const recovery = new Promise<void>(resolve => { recover = resolve })
  hermes.rpc.mockImplementation(async request => {
    if (request.op === op) {
      await deletion
      return { ok: true, data: bulk ? { supported: true, ok: true, deleted: 2, deletedIds: ids, skippedActive: [] } : true }
    }
    if (request.op === 'createSession') {
      await recovery
      return { ok: true, data: { id: 'replacement' } }
    }
    return { ok: true, data: request.mainOnly ? [] : rows(0, 2) }
  })
  const ui = sessions(true, accountId)
  const tree = await ui.load()
  if (bulk) {
    button(tree, '批量选择').onClick()
    button(ui.render(), '全选可删项').onClick()
    button(ui.render(), '删除所选 (2)').onClick()
  } else {
    control(tree, el => el.props.danger && !!el.props.onSelect).onSelect()
  }
  const confirm = button(ui.render(), bulk ? '确认删除' : '删除会话').onClick
  confirm()
  expect(hermes.rpc).toHaveBeenCalledWith(bulk ? { accountId, op, ids } : { accountId, op, sessionId: ids[0] })
  ui.unmount()
  if (mode === 'during recovery') {
    release()
    await flush()
    expect(hermes.rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'createSession' }))
  }
  const incoming = { id: 'new', accountId, botId: bot.id, role: 'user' as const, text: 'new login', createdAt: 2 }
  if (mode !== 'same') {
    invalidateHermesLogin([accountId])
    sessionStore.setState({ bots: [bot], messages: { bot: [incoming] }, deletedHermesSessions: new Map() })
  }
  release()
  recover()
  await flush()
  const state = sessionStore.getState()
  expect(state.bots[0]?.activeSessionId).toBe(mode === 'same' ? 'replacement' : bot.activeSessionId)
  expect([...state.deletedHermesSessions.get(accountId) ?? []]).toEqual(mode === 'same' ? ids : [])
  if (mode !== 'same') expect(state.messages.bot).toEqual([incoming])
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'createSession')).toHaveLength(mode === 'relogin' ? 0 : 1)
  if (mode === 'relogin') {
    confirm()
    expect(hermes.rpc.mock.calls.filter(([req]) => req.op === op)).toHaveLength(1)
  }
})

it.each([true, false])('keeps the account’s main identity on a body-only hit (mainOnly supplied: %s)', async mainOnlySupplied => {
  const main = { id: 'old', title: 'Bot Chat' }
  const hits = [{ id: 'other', preview: 'other >>>needle<<<' }, { id: 'old', preview: 'main >>>needle<<<' }]
  hermes.rpc.mockImplementation(async ({ accountId, op, mainOnly }) => {
    if (op === 'searchSessions') return { ok: true, data: hits }
    if (op === 'listSessions') return { ok: true, data: accountId !== 'A' || (mainOnly && !mainOnlySupplied) ? [] : [main] }
    throw new Error(`Unexpected operation: ${op}`)
  })
  const mount = (accountId: string) => {
    bots = [{ id: 'bot', activeAccountId: accountId, activeSessionId: 'elsewhere' }]
    return sessions(true, accountId)
  }
  const input = (tree: Element) => control(tree, el => el.props.type === 'search')
  const list = (tree: Element) => elements(tree).filter(el => el.type === 'li')
  const identity = (row: Element) => ({
    title: control(row, el => el.type === 'span' && el.props.className === 'truncate').title,
    pinned: elements(row).some(el => el.props['aria-label'] === '已置顶'),
    disabled: elements(row).filter(el => el.props.onSelect && el.props.disabled).map(el => el.props.danger ? 'delete' : text(el).trim())
  })
  const expected = { title: 'Bot Chat', pinned: true, disabled: ['重命名', '置顶', '归档', 'delete'] }
  const key = (key: string) => ({ key, nativeEvent: {}, currentTarget: { blur: vi.fn() }, preventDefault: vi.fn(), stopPropagation: vi.fn() })
  const search = async (ui: ReturnType<typeof sessions>, tree: Element) => {
    input(tree).onChange({ target: { value: 'needle' } })
    return ui.load()
  }
  const a = mount('A')
  let tree = await a.load()
  expect(identity(list(tree)[0])).toEqual(expected)
  tree = await search(a, tree)
  const [first, ordinary] = list(tree)
  expect(list(tree).map(row => row.key)).toEqual(['old', 'other'])
  expect(identity(first)).toEqual(expected)
  expect(control(first, el => el.type === 'mark').children).toBe('needle')
  expect(control(first, el => el.props.title === 'main needle').title).toBe('main needle')
  expect(identity(ordinary)).toEqual({ title: hits[0].preview, pinned: false, disabled: [] })
  expect(actions.switchHermesSession).not.toHaveBeenCalled()
  input(tree).onKeyDown(key('Enter'))
  expect(actions.switchHermesSession).toHaveBeenCalledExactlyOnceWith('bot', 'old')
  input(tree).onKeyDown(key('Escape'))
  tree = await a.load()
  expect(input(tree).value).toBe('')
  expect(list(tree).map(row => row.key)).toEqual(['old'])
  expect(identity(list(tree)[0])).toEqual(expected)
  expect(elements(tree).some(el => el.type === 'mark')).toBe(false)
  expect(actions.switchHermesSession).toHaveBeenCalledTimes(1)
  a.unmount()

  const accountKey = (accountId: string) => HermesSessionsSection({ dashboard: true, botId: 'bot', accountId }).key
  expect(accountKey('B')).not.toEqual(accountKey('A'))
  const b = mount('B')
  tree = await search(b, await b.load())
  expect(list(tree).map(row => row.key)).toEqual(['other', 'old'])
  expect(identity(list(tree)[1])).toEqual({ title: hits[1].preview, pinned: false, disabled: [] })
  expect(hermes.rpc.mock.calls.every(([req]) => ['listSessions', 'searchSessions'].includes(req.op))).toBe(true)
  b.unmount()
})

it('requires confirmation for the named local Bot before deleting it from gateway settings', async () => {
  bots = ['one', 'two'].map(id => ({
    id, name: id, accountIds: [id], activeAccountId: id, activeSessionId: '', platformId: 'hermes'
  }))
  hermes.listAccounts = vi.fn().mockResolvedValue(bots.map(bot => ({
    accountId: bot.id, signedIn: true, authMode: 'api-key'
  })))
  const ui = fixture(HermesAccountsSettingsPanel)
  ui.render()
  await flush()
  const open = (id: string) => control(ui.render(), e => e.props.title === `删除本地 Bot「${id}」`).onClick()
  const dialog = () => control(ui.render(), e => e.type === Dialog && e.props.open)
  open('one')
  expect(dialog().title).toContain('one')
  button(dialog().children, '取消').onClick()
  expect(actions.removeBot).not.toHaveBeenCalled()
  expect(elements(ui.render()).some(e => e.type === Dialog && e.props.open)).toBe(false)
  open('two')
  expect(dialog().title).toContain('two')
  const confirm = button(dialog().children, '确认删除').onClick
  confirm()
  confirm()
  await flush()
  expect(actions.removeBot.mock.calls).toEqual([['two']])
})

it('does not silently create on another gateway if the selected login expired', async () => {
  hermes.listAccounts = vi.fn().mockResolvedValue([
    { accountId: 'a', authMode: 'dashboard', signedIn: true, authExpired: true },
    { accountId: 'b', authMode: 'dashboard', signedIn: true }
  ])
  const ui = fixture(() => CreateHermesBotDialog({ accountId: 'a', onClose: vi.fn() }))
  ui.render()
  await flush()
  const tree = ui.render()
  expect(text(tree)).toContain('当前网关登录已过期')
  expect(control(tree, el => el.props.type === 'submit').disabled).toBe(true)
  ui.unmount()
})

it('refreshes an expiry received while a different login fails', async () => {
  const account = { accountId: 'a', authMode: 'dashboard', signedIn: true }
  hermes.listAccounts = vi.fn().mockResolvedValueOnce([account]).mockResolvedValue([{ ...account, authExpired: true }])
  let notify!: (event: { type: 'authExpired' }) => void
  hermes.onEvent = vi.fn(listener => { notify = listener })
  hermes.configure = vi.fn(async () => {
    notify({ type: 'authExpired' })
    return { signedIn: false, error: '登录失败' }
  })
  const ui = fixture(HermesAccountsSettingsPanel)
  ui.render()
  await flush()
  control(ui.render(), el => el.type === 'form').onSubmit({ preventDefault: vi.fn() })
  await flush()
  expect(text(ui.render())).toContain('登录已过期')
  expect(text(ui.render())).toContain('登录失败')
  ui.unmount()
})

it('offers re-login instead of sync when a saved login expires during sync', async () => {
  const account = { accountId: 'gw', authMode: 'dashboard', signedIn: true, displayName: 'Gateway' }
  hermes.listAccounts = vi.fn().mockResolvedValueOnce([account]).mockResolvedValue([{ ...account, authExpired: true }])
  vi.mocked(syncHermesProfiles).mockReset().mockRejectedValueOnce(new Error('认证失败'))
  const ui = fixture(HermesAccountsSettingsPanel)
  ui.render()
  await flush()
  button(ui.render(), '同步 Bot').onClick()
  await flush()
  const tree = ui.render()
  expect(text(tree)).toContain('登录已过期')
  expect(button(tree, '重新登录').disabled).toBe(false)
  expect(button(tree, '断开网关').disabled).toBe(false)
  expect(elements(tree).find(el => text(el.props.children) === '同步 Bot')).toBeUndefined()
})

it.each(['connected', 'list unavailable', 'disconnected'] as const)(
  'keeps the proper in-place import recovery when the account list is %s',
  async status => {
    const sync = vi.mocked(syncHermesProfiles)
    sync.mockReset().mockRejectedValueOnce(new Error('网关繁忙'))
    let savedAccountId = ''
    hermes.configure = vi.fn(async ({ accountId }) => {
      savedAccountId = accountId
      return { signedIn: true, authMode: 'dashboard', accountId, baseUrl: 'https://gw.example.com', displayName: 'Gateway' }
    })
    let completeInitialList!: (rows: []) => void
    const initialList = new Promise<[]>(resolve => { completeInitialList = resolve })
    hermes.listAccounts = vi.fn()
      .mockReturnValueOnce(initialList)
      .mockImplementation(async () => {
        if (status === 'list unavailable') throw new Error('account list unavailable')
        return [{ accountId: savedAccountId, signedIn: status === 'connected', authMode: 'dashboard',
          dashboardGroup: savedAccountId, dashboardProfile: 'default', displayName: 'Gateway', baseUrl: 'https://gw.example.com' }]
      })
    const ui = fixture(HermesAccountsSettingsPanel)
    ui.render()
    control(ui.render(), el => el.props.placeholder === 'https://hermes.example.com').onChange({ target: { value: 'https://gw.example.com' } })
    control(ui.render(), el => el.type === 'form').onSubmit({ preventDefault: vi.fn() })
    await flush()
    completeInitialList([])
    await flush()
    let tree = ui.render()

    expect(hermes.configure).toHaveBeenCalledTimes(1)
    expect(sync.mock.calls).toEqual([[savedAccountId]])
    expect(text(tree)).toContain('同步 Bot 失败：网关繁忙')
    if (status === 'disconnected') {
      expect(text(tree)).toContain('该网关已断开，请重新登录')
      expect(text(tree)).not.toContain('网关已登录')
      expect(elements(tree).find(el => text(el.props.children) === '同步 Bot')).toBeUndefined()
      return
    }
    expect(text(tree)).toContain('网关已登录')
    expect(text(tree)).not.toContain('还没有已连接的网关')

    sync.mockResolvedValueOnce({ added: 2, total: 2, group: savedAccountId, accountIds: [savedAccountId] })
    button(tree, '同步 Bot').onClick()
    await flush()
    tree = ui.render()
    expect(sync.mock.calls).toEqual([[savedAccountId], [savedAccountId]])
    expect(hermes.configure).toHaveBeenCalledTimes(1)
    expect(text(tree)).toContain('已同步 2 个 Bot')
    expect(text(tree)).not.toContain('同步 Bot 失败')
  }
)

it('shows a retryable error instead of offline rows when the gateway list fails to load', async () => {
  sessionStore = (await vi.importActual<typeof import('@/store/botStore')>('@/store/botStore')).useBotStore
  sessionStore.setState({ bots: [], accounts: { fixture: { id: 'fixture', platformId: 'hermes',
    displayName: 'Fixture Gateway', handle: '', status: 'online' } }, typing: {} })
  hermes.listAccounts = vi.fn()
    .mockRejectedValueOnce(new Error('gateway boom'))
    .mockResolvedValue([{ accountId: 'fixture', signedIn: true, authMode: 'api-key',
      displayName: 'Fixture Gateway', baseUrl: 'http://127.0.0.1:8642' }])
  const ui = fixture(HermesAccountsSettingsPanel)
  ui.render()
  await flush()
  let tree = ui.render()
  expect(text(tree)).toContain('读取网关列表失败')
  expect(text(tree)).toContain('网关列表暂不可用')
  expect(text(tree)).not.toContain('连接失效')
  expect(text(tree)).not.toContain('还没有已连接的网关')
  const retries = elements(tree).filter(el => text(el.props.children).trim() === '重试' && !!el.props.onClick)
  expect(retries).toHaveLength(1)
  button(tree, '重试').onClick()
  await flush()
  tree = ui.render()
  expect(text(tree)).not.toContain('读取网关列表失败')
  expect(text(tree)).toContain('Fixture Gateway')
  expect(text(tree)).toContain('http://127.0.0.1:8642')
  expect(text(tree)).not.toContain('连接失效')
})

it('retains the typed dashboard password when configure rejects', async () => {
  hermes.listAccounts = vi.fn().mockResolvedValue([])
  hermes.configure = vi.fn().mockRejectedValue(new Error('登录网关失败'))
  const ui = fixture(HermesAccountsSettingsPanel)
  ui.render()
  await flush()
  control(ui.render(), el => el.props.placeholder === 'https://hermes.example.com').onChange({ target: { value: 'https://gw.example.com' } })
  dashboardInput(ui.render(), 'username').onChange({ target: { value: 'alice' } })
  dashboardInput(ui.render(), 'current-password').onChange({ target: { value: 'secret-pw' } })
  expect(dashboardInput(ui.render(), 'current-password').value).toBe('secret-pw')
  control(ui.render(), el => el.type === 'form').onSubmit({ preventDefault: vi.fn() })
  await flush()
  const tree = ui.render()
  expect(text(tree)).toContain('登录网关失败')
  expect(dashboardInput(tree, 'current-password').value).toBe('secret-pw')
})

it('retains the typed dashboard password when signedIn is false', async () => {
  hermes.listAccounts = vi.fn().mockResolvedValue([])
  hermes.configure = vi.fn().mockResolvedValue({ signedIn: false, error: '凭证不正确', accountId: 'acc-denied',
    authMode: 'dashboard', baseUrl: 'https://gw.example.com', displayName: 'Gateway' })
  const ui = fixture(HermesAccountsSettingsPanel)
  ui.render()
  await flush()
  control(ui.render(), el => el.props.placeholder === 'https://hermes.example.com').onChange({ target: { value: 'https://gw.example.com' } })
  dashboardInput(ui.render(), 'username').onChange({ target: { value: 'alice' } })
  dashboardInput(ui.render(), 'current-password').onChange({ target: { value: 'secret-pw' } })
  control(ui.render(), el => el.type === 'form').onSubmit({ preventDefault: vi.fn() })
  await flush()
  const tree = ui.render()
  expect(text(tree)).toContain('凭证不正确')
  expect(dashboardInput(tree, 'current-password').value).toBe('secret-pw')
})

it('clears the dashboard password after a successful dashboard login', async () => {
  const sync = vi.mocked(syncHermesProfiles)
  sync.mockReset().mockResolvedValue({ added: 1, total: 1, group: 'acc-new', accountIds: ['acc-new'] })
  hermes.listAccounts = vi.fn().mockResolvedValue([{ accountId: 'acc-new', signedIn: true, authMode: 'dashboard',
    dashboardGroup: 'acc-new', dashboardProfile: 'default', displayName: 'Gateway', baseUrl: 'https://gw.example.com' }])
  hermes.configure = vi.fn().mockResolvedValue({ signedIn: true, authMode: 'dashboard', accountId: 'acc-new',
    baseUrl: 'https://gw.example.com', displayName: 'Gateway' })
  const ui = fixture(HermesAccountsSettingsPanel)
  ui.render()
  await flush()
  control(ui.render(), el => el.props.placeholder === 'https://hermes.example.com').onChange({ target: { value: 'https://gw.example.com' } })
  dashboardInput(ui.render(), 'username').onChange({ target: { value: 'alice' } })
  dashboardInput(ui.render(), 'current-password').onChange({ target: { value: 'secret-pw' } })
  control(ui.render(), el => el.type === 'form').onSubmit({ preventDefault: vi.fn() })
  await flush()
  const tree = ui.render()
  expect(text(tree)).toContain('网关已登录')
  expect(dashboardInput(tree, 'current-password').value).toBe('')
})

const compositionKeys = [
  { isComposing: true, keyCode: 13 },
  { isComposing: false, keyCode: 229 }
]
const normalEnter = { isComposing: false, keyCode: 13 }

it('keeps section names focused while Enter confirms an IME candidate', async () => {
  sessionStore = (await vi.importActual<typeof import('@/store/botStore')>('@/store/botStore')).useBotStore
  sessionStore.setState({ groups: [{ id: 'fixture', name: '分组' }], bots: [] })
  const ui = fixture(() => ConfigureSectionsDialog({ open: true, onOpenChange: vi.fn() }))
  const input = control(ui.render(), el => el.type === 'input')
  const currentTarget = { blur: vi.fn() }
  for (const nativeEvent of compositionKeys) input.onKeyDown({ key: 'Enter', nativeEvent, currentTarget })
  expect(currentTarget.blur).not.toHaveBeenCalled()
  input.onKeyDown({ key: 'Enter', nativeEvent: normalEnter, currentTarget })
  expect(currentTarget.blur).toHaveBeenCalledOnce()
})

it('guards custom model input during composition and pending writes, and keeps the draft on failure', async () => {
  sessionStore = (await vi.importActual<typeof import('@/store/botStore')>('@/store/botStore')).useBotStore
  const bot = { id: 'bot', name: 'bot', platformId: 'hermes' as const, groupId: 'fixture',
    accountIds: ['fixture'], activeAccountId: 'fixture', emoji: '', description: '', memory: [],
    notes: '', createdAt: 1, unread: 0 }
  sessionStore.setState({ bots: [bot], accounts: { fixture: { id: 'fixture', platformId: 'hermes',
    displayName: 'fixture', handle: '', status: 'online' } }, typing: {} })
  // Use the real Zustand preference selector inside a React server render.
  let tree: React.ReactNode
  function Capture() { tree = HermesServerSection({ bot }); return null }
  const ui = fixture(() => { renderToStaticMarkup(React.createElement(Capture)); return tree })
  hermes.authStatus = vi.fn().mockResolvedValue({ accountId: 'fixture', signedIn: true, authMode: 'api-key' })
  hermes.rpc.mockResolvedValueOnce({ ok: true, data: [] })
  ui.render()
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({ accountId: 'fixture', op: 'models' })
  const add = button(ui.render(), '+ 自定义')
  expect(add.disabled).toBe(false)
  add.onClick()
  const field = () => control(ui.render(), el => el.props.placeholder === '输入已配置的模型 ID')
  field().onChange({ target: { value: 'model-a' } })
  hermes.rpc.mockClear()
  for (const nativeEvent of compositionKeys) field().onKeyDown({ key: 'Enter', nativeEvent })
  expect(hermes.rpc).not.toHaveBeenCalled()

  let reply!: (value: unknown) => void
  hermes.rpc.mockReturnValueOnce(new Promise(done => { reply = done }))
  field().onKeyDown({ key: 'Enter', nativeEvent: normalEnter })
  expect(hermes.rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'setModel', model: 'model-a' }))
  expect(field().disabled).toBe(true)
  reply({ ok: false, message: 'fixture failure' })
  await flush()
  expect(field()).toMatchObject({ disabled: false, value: 'model-a' })
  field().onChange({ target: { value: 'model-b' } })
  hermes.rpc.mockResolvedValueOnce({ ok: true, data: { model: 'model-b' } })
  button(ui.render(), '应用').onClick()
  await flush()
  expect(hermes.rpc).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'setModel', model: 'model-b' }))
  expect(elements(ui.render()).some(el => el.props.placeholder === '输入已配置的模型 ID')).toBe(false)
})

it('reuses cached gateway settings across tab remounts and revalidates only when stale', async () => {
  vi.setSystemTime(new Date('2026-12-08T00:00:00Z'))
  hermes.rpc.mockResolvedValue({ ok: true, data: ['skill-a'] })
  const first = fixture(() => useGatewayData<string[]>('fixture', 'skills'))
  expect(first.render().loading).toBe(true)
  await flush()
  expect(first.render()).toMatchObject({ data: ['skill-a'], loading: false })
  expect(hermes.rpc).toHaveBeenCalledExactlyOnceWith({ accountId: 'fixture', op: 'skills' })
  first.unmount()

  hermes.rpc.mockClear()
  const fresh = fixture(() => useGatewayData<string[]>('fixture', 'skills'))
  expect(fresh.render()).toMatchObject({ data: ['skill-a'], loading: false })
  expect(hermes.rpc).not.toHaveBeenCalled()
  fresh.unmount()

  vi.setSystemTime(new Date('2026-12-08T00:00:11Z'))
  hermes.rpc.mockResolvedValue({ ok: true, data: ['skill-b'] })
  const stale = fixture(() => useGatewayData<string[]>('fixture', 'skills'))
  expect(stale.render()).toMatchObject({ data: ['skill-a'], loading: false })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledExactlyOnceWith({ accountId: 'fixture', op: 'skills' })
  expect(stale.render()).toMatchObject({ data: ['skill-b'], loading: false })
  stale.unmount()

  vi.setSystemTime(new Date('2026-12-08T00:00:42Z'))
  hermes.rpc.mockClear()
  const expired = fixture(() => useGatewayData<string[]>('fixture', 'skills'))
  expect(expired.render()).toMatchObject({ data: undefined, loading: true })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledExactlyOnceWith({ accountId: 'fixture', op: 'skills' })
  expect(expired.render()).toMatchObject({ data: ['skill-b'], loading: false })

  vi.setSystemTime(new Date('2026-12-08T00:00:53Z'))
  hermes.rpc.mockClear()
  hermes.rpc.mockResolvedValue({ ok: false, status: 503, message: 'fixture failure' })
  const failed = fixture(() => useGatewayData<string[]>('fixture', 'skills'))
  expect(failed.render()).toMatchObject({ data: ['skill-b'], loading: false, error: '', staleError: '' })
  await flush()
  // A failed revalidation keeps the rows usable: the blocking error stays empty, the notice is advisory.
  expect(failed.render()).toMatchObject({ data: ['skill-b'], error: '', staleError: 'fixture failure' })
  failed.unmount()

  // With nothing cached there is nothing to show, so the failure must stay a blocking error.
  clearGatewaySettingsCache()
  hermes.rpc.mockClear()
  const empty = fixture(() => useGatewayData<string[]>('fixture', 'toolsets'))
  expect(empty.render()).toMatchObject({ data: undefined, loading: true })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledTimes(1)
  expect(empty.render()).toMatchObject({ data: undefined, error: 'fixture failure', staleError: '' })
})

it('keeps an optimistic write when a revalidation was already in flight', async () => {
  vi.setSystemTime(new Date('2026-12-08T00:00:00Z'))
  saveGatewaySettingsCache('fixture', 'skills', ['skill-a'])
  vi.setSystemTime(new Date('2026-12-08T00:00:11Z'))
  let release!: (value: unknown) => void
  hermes.rpc.mockReturnValueOnce(new Promise(done => { release = done }))
  const ui = fixture(() => useGatewayData<string[]>('fixture', 'skills'))
  // Cached rows paint at once, so the user can toggle while the background check is still in flight.
  expect(ui.render()).toMatchObject({ data: ['skill-a'], loading: false })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledExactlyOnceWith({ accountId: 'fixture', op: 'skills' })
  ui.render().setData(['skill-a', 'skill-b'])
  expect(ui.render()).toMatchObject({ data: ['skill-a', 'skill-b'] })
  // The server already accepted the toggle; the pre-toggle snapshot must not overwrite it or the cache.
  release({ ok: true, data: ['skill-a'] })
  await flush()
  expect(ui.render()).toMatchObject({ data: ['skill-a', 'skill-b'], error: '', staleError: '' })
  expect(readGatewaySettingsCache<string[]>('fixture', 'skills')?.value).toEqual(['skill-a', 'skill-b'])
})

it('reports a manual refresh failure as advisory when rows are on screen', async () => {
  vi.setSystemTime(new Date('2026-12-08T00:00:00Z'))
  saveGatewaySettingsCache('fixture', 'skills', ['skill-a'])
  const ui = fixture(() => useGatewayData<string[]>('fixture', 'skills'))
  expect(ui.render()).toMatchObject({ data: ['skill-a'], loading: false, staleError: '' })
  hermes.rpc.mockResolvedValueOnce({ ok: false, status: 503, message: 'fixture failure' })
  const pending = ui.render().reload()
  expect(ui.render()).toMatchObject({ loading: true, data: ['skill-a'] })
  await pending
  expect(ui.render()).toMatchObject({ data: ['skill-a'], loading: false, error: '', staleError: 'fixture failure' })
})

it('writes an optimistic update back into the settings cache', () => {
  vi.setSystemTime(new Date('2026-12-08T00:00:00Z'))
  saveGatewaySettingsCache('fixture', 'skills', ['skill-a'])
  const ui = fixture(() => useGatewayData<string[]>('fixture', 'skills'))
  ui.render()
  ui.render().setData(current => [...(current ?? []), 'skill-b'])
  expect(ui.render()).toMatchObject({ data: ['skill-a', 'skill-b'] })
  expect(readGatewaySettingsCache<string[]>('fixture', 'skills')?.value).toEqual(['skill-a', 'skill-b'])
})

it('exposes exactly one checked menu option across grouped and ungrouped choices', () => {
  const onValueChange = vi.fn()
  const ui = fixture(() => Select({ value: 'high', onValueChange, options: [{ value: 'low', label: '低' }],
    groups: [{ id: 'more', label: '其他', options: [{ value: 'high', label: '高' }] }] }))
  const items = elements(ui.render()).filter(el => el.props.role === 'menuitemradio')
  expect(items.map(el => [text(el.props.children), el.props['aria-checked']])).toEqual([['低', false], ['高', true]])
  items[0]!.props.onSelect()
  expect(onValueChange).toHaveBeenCalledExactlyOnceWith('low')
})

it('keeps the other memory file available and restores editing after a complete retry', async () => {
  const overview = { memoryContent: '', userContent: 'prefs', filesEditable: true, learningNodes: [], providers: [] }
  hermes.rpc.mockResolvedValueOnce({ ok: true, data: { ...overview, incompleteFiles: ['memory'] } })
    .mockResolvedValueOnce({ ok: true, data: { ...overview, memoryContent: 'complete' } })
  const entry = HermesMemorySection({ accountId: 'fixture', profile: 'demo' }).props.children as Element
  const panel = fixture(() => (entry.type as (p: Props) => Element)(entry.props))
  panel.render()
  await flush()
  const tree = panel.render()
  expect(elements(tree).some(el => el.props.label === 'MEMORY.md')).toBe(false)
  expect(control(tree, el => el.props.label === 'USER.md').onClick).toBeDefined()
  control(tree, el => el.props.error?.includes('未能完整读取 MEMORY.md')).refresh()
  panel.render()
  await flush()
  control(panel.render(), el => el.props.label === 'MEMORY.md').onClick()
  expect(control(panel.render(), el => el.props.action?.type === 'file').action.original).toBe('complete')
})

it.each([
  { target: 'memory', name: 'MEMORY.md', original: 'one\r\ntwo\r\nthree' },
  { target: 'user', name: 'USER.md', original: '\ufeff中文🚀\r\na\nb\rthree' }
])('preserves the original line endings when editing $name in an LF textarea', async ({ target, name, original }) => {
  const overview = { memoryContent: '', userContent: '', filesEditable: true, learningNodes: [], providers: [],
    [target + 'Content']: original }
  hermes.rpc.mockImplementation(async ({ op }) => ({ ok: true, data: op === 'getMemoryOverview' ? overview : {} }))
  const entry = HermesMemorySection({ accountId: 'fixture', profile: 'demo' }).props.children as Element
  const panel = fixture(() => (entry.type as (p: Props) => Element)(entry.props))
  panel.render()
  await flush()
  control(panel.render(), el => el.props.label === name).onClick()
  const modal = elements(panel.render()).find(el => el.props.action?.type === 'file')!
  const editor = fixture(() => (modal.type as (p: Props) => Element)(modal.props))
  const input = control(editor.render(), el => el.type === 'textarea')
  const value = original.replace(/\r\n?/g, '\n') + '!'
  input.onChange({ target: { value, selectionEnd: value.length } })
  await editor.render().props.submit()
  expect(hermes.rpc).toHaveBeenCalledWith({ accountId: 'fixture', op: 'saveMemoryFile',
    target, content: original + '!', expectedContent: original })
})

it('compares a memory edit against the version visible when the file was opened', async () => {
  const overview = { memoryContent: 'old', userContent: '', filesEditable: true, learningNodes: [], providers: [] }
  let finishRefresh!: (value: unknown) => void
  const ok = (data: unknown) => ({ ok: true, data })
  hermes.rpc.mockResolvedValueOnce(ok(overview))
    .mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve }))
    .mockResolvedValueOnce({ ok: false, message: 'Conflict' })
  const entry = HermesMemorySection({ accountId: 'fixture', profile: 'demo' }).props.children as Element
  const panel = fixture(() => (entry.type as (p: Props) => Element)(entry.props))
  panel.render()
  await flush()
  control(panel.render(), el => el.type === RefreshButton).onClick()
  const loading = panel.render()
  control(loading, el => el.props.label === 'MEMORY.md').onClick()
  const edit = () => elements(panel.render()).find(el => el.props.action?.type === 'file')!
  let modal = edit()
  const editor = fixture(() => (modal.type as (p: Props) => Element)(modal.props))
  control(editor.render(), el => el.type === 'textarea').onChange({ target: { value: 'edited old' } })
  finishRefresh(ok({ ...overview, memoryContent: 'external' }))
  await flush()
  modal = edit()
  await expect(editor.render().props.submit()).rejects.toThrow('Conflict')
  expect(hermes.rpc).toHaveBeenLastCalledWith({ accountId: 'fixture', op: 'saveMemoryFile',
    target: 'memory', content: 'edited old', expectedContent: 'old' })
  expect(control(editor.render(), el => el.type === 'textarea').value).toBe('edited old')
})

it('keeps the confirmed state of both channels when their readbacks arrive out of order', async () => {
  const channel = (id: string, enabled = false) => ({ id, enabled, canEdit: true, configured: true })
  const off = [channel('A'), channel('B')], on = [channel('A', true), channel('B', true)]
  const readbacks: ((value: unknown) => void)[] = []
  let listReads = 0
  hermes.rpc.mockImplementation(({ op }) => {
    if (op === 'listMessagingChannels') {
      if (listReads++ === 0) return Promise.resolve({ ok: true, data: off })
      return new Promise(resolve => readbacks.push(resolve))
    }
    return Promise.resolve({ ok: true, data: [] })
  })
  const panel = fixture(() => HermesMessagingPanel({ accountId: 'fixture' }))
  panel.render()
  await flush()
  const rows = () => elements(panel.render()).filter(el => el.type === 'li')
  button(rows()[0], '启用渠道').onClick()
  await flush()
  button(rows()[1], '启用渠道').onClick()
  await flush()
  readbacks[1]!({ ok: true, data: on })
  await flush()
  readbacks[0]!({ ok: true, data: [channel('A', true), channel('B')] })
  await flush()
  expect(rows().map(row => text(row))).toEqual([expect.stringContaining('关闭渠道'), expect.stringContaining('关闭渠道')])
  // A legacy ack (data: []) still needs each readback. Verify the independent manual refresh too.
  expect(listReads).toBe(3)
  control(panel.render(), el => el.type === RefreshButton).onClick()
  panel.render()
  await flush()
  readbacks[2]!({ ok: true, data: on })
  await flush()
  expect(rows().every(row => !button(row, '关闭渠道').disabled)).toBe(true)
})

it('retries only local cleanup after the remote profile was deleted successfully', async () => {
  hermes.rpc.mockResolvedValueOnce({ ok: true, data: { profile: 'demo', content: '', description: '' } })
    .mockResolvedValueOnce({ ok: true, data: {} })
  actions.removeBot.mockRejectedValueOnce(new Error('local cleanup failed')).mockResolvedValueOnce(undefined)
  const entry = HermesProfileSection({ accountId: 'fixture', botId: 'bot', profile: 'demo' }).props.children as Element
  const panel = fixture(() => (entry.type as (p: Props) => Element)(entry.props))
  panel.render()
  await flush()
  button(panel.render(), '删除 Profile').onClick()
  const modal = elements(panel.render()).find(el => el.props.action === 'delete')!
  const editor = fixture(() => (modal.type as (p: Props) => Element)(modal.props))
  control(editor.render(), el => el.type === 'input').onChange({ target: { value: 'demo' } })
  await expect(editor.render().props.submit()).rejects.toThrow('local cleanup failed')
  expect(editor.render().props.label).toBe('重试本地清理')
  await editor.render().props.submit()
  expect(actions.removeBot).toHaveBeenCalledTimes(2)
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'deleteProfile')).toHaveLength(1)
})

it('locks sign-in method, uses clear heading, and warns on URL change when editing an API-Key gateway', async () => {
  hermes.listAccounts = vi.fn().mockResolvedValue([{
    accountId: 'ak-1',
    signedIn: true,
    authMode: 'api-key',
    displayName: 'Local Hermes',
    baseUrl: 'http://127.0.0.1:8642',
    hasApiKey: true
  }])
  const ui = fixture(HermesAccountsSettingsPanel)
  ui.render()
  await flush()

  // Click 编辑 on the API-Key gateway row
  button(ui.render(), '编辑').onClick()
  let tree = ui.render()
  expect(text(tree)).toContain('编辑 API Server')
  expect(text(tree)).not.toContain('重新登录网关')

  // Sign-in method toggle must be disabled while editing any existing gateway
  const signInToggle = elements(tree).find(el => typeof el.props.mode === 'string' && typeof el.props.onChange === 'function' && 'disabled' in el.props)
  expect(signInToggle?.props.disabled).toBe(true)

  // Same URL shows no context-boundary warning
  expect(elements(tree).some(el => el.props.role === 'note')).toBe(false)

  // Changing URL surfaces the local session/draft boundary warning
  control(tree, el => el.props.placeholder === 'http://127.0.0.1:8642').onChange({
    target: { value: 'https://other-gateway.example:8642' }
  })
  tree = ui.render()
  const note = text(control(tree, el => el.props.role === 'note').children)
  expect(note).toMatch(/清空.*本地会话.*草稿.*附件/)
  expect(note).toMatch(/取消编辑.*添加.*网关/)
})

async function editServerAddress(baseUrl: string | undefined, next: string) {
  bots = [{ id: 'api', accountIds: ['ak'], activeAccountId: 'ak', activeSessionId: 's', platformId: 'hermes' }]
  const account = { accountId: 'ak', signedIn: true, authMode: 'api-key', displayName: 'Local', baseUrl }
  hermes.listAccounts = vi.fn().mockResolvedValue([account])
  hermes.configure = vi.fn().mockResolvedValue({ ...account, baseUrl: next })
  const ui = fixture(HermesAccountsSettingsPanel)
  ui.render()
  await flush()
  button(ui.render(), '编辑').onClick()
  const address = () => control(ui.render(), el => el.props.placeholder === 'http://127.0.0.1:8642')
  address().onChange({ target: { value: next } })
  const submit = () => control(ui.render(), el => el.type === 'form').onSubmit({ preventDefault: vi.fn() })
  const dialog = () => control(ui.render(), el => el.type === Dialog && el.props.open)
  return { ...ui, address, submit, dialog }
}

it.each(['https://server.example/a', undefined])('confirms a new API path from %s before configure and preserves edits on cancellation', async original => {
  const next = 'https://server.example/b'
  const ui = await editServerAddress(original, next)
  ui.submit()
  expect(hermes.configure).not.toHaveBeenCalled()
  const dialog = ui.dialog()
  expect(dialog.showDescription).toBe(true)
  expect(dialog.description).toMatch(/清空.*本地会话.*草稿.*附件/)
  expect(dialog.description).toMatch(/取消编辑.*添加.*网关/)
  if (!original) expect(dialog.description).toContain('无法确认')
  const cancel = button(dialog.children, '取消')
  const focus = vi.fn()
  cancel.ref.current = { focus }
  dialog.onOpenAutoFocus({ preventDefault: vi.fn() })
  expect(focus).toHaveBeenCalledOnce()
  cancel.onClick()
  expect(ui.address().value).toBe(next)
  ui.submit()
  ui.dialog().onOpenChange(false)
  expect(ui.address().value).toBe(next)
  expect(hermes.configure).not.toHaveBeenCalled()
  expect(actions.connectAccount).not.toHaveBeenCalled()
  expect(actions.resetBotSessionState).not.toHaveBeenCalled()
  ui.submit()
  const confirm = button(ui.dialog().children, '确认更换')
  confirm.onClick()
  confirm.onClick()
  expect(actions.resetBotSessionState).not.toHaveBeenCalled()
  await flush()
  expect(hermes.configure).toHaveBeenCalledTimes(1)
  expect(actions.resetBotSessionState).toHaveBeenCalledExactlyOnceWith('api', 'ak')
  expect(actions.connectAccount).toHaveBeenCalledExactlyOnceWith('ak')
  ui.unmount()
})

it('reconnects a normalized equivalent API address without a reset or dialog', async () => {
  const ui = await editServerAddress('https://server.example/a', 'https://SERVER.example:443/a/v1/')
  ui.submit()
  await flush()
  expect(actions.connectAccount).toHaveBeenCalledExactlyOnceWith('ak')
  expect(actions.resetBotSessionState).not.toHaveBeenCalled()
  ui.unmount()
})

it('remembers a successfully changed address even if refreshing account metadata fails', async () => {
  const ui = await editServerAddress('https://old.example', 'https://new.example')
  hermes.listAccounts.mockRejectedValueOnce(new Error('列表读取失败'))
  ui.submit()
  button(ui.dialog().children, '确认更换').onClick()
  await flush()
  button(ui.render(), '编辑').onClick()
  expect(ui.address().value).toBe('https://new.example')
  ui.address().onChange({ target: { value: 'https://old.example' } })
  ui.submit()
  expect(hermes.configure).toHaveBeenCalledTimes(1)
  expect(ui.dialog().open).toBe(true)
  ui.unmount()
})

it.each(['before', 'after', 'own'] as const)('only accepts the confirmed API login (%s)', async when => {
  const { invalidateHermesLogin } = await import('@/store/hermesLogin')
  const listeners = new Set<(event: any) => void>()
  hermes.onEvent = vi.fn((listener: (event: any) => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  })
  const ui = await editServerAddress('https://old.example', 'https://new.example')
  ui.submit()
  if (when === 'before') invalidateHermesLogin(['ak'])
  button(ui.dialog().children, '确认更换').onClick()
  ui.unmount()
  if (when !== 'before') {
    invalidateHermesLogin(['ak'])
    for (const notify of listeners) notify({ type: 'login', accountId: 'ak', signedIn: true, authMode: 'api-key' })
    if (when === 'after') invalidateHermesLogin(['ak'])
  }
  await flush()
  expect(hermes.configure).toHaveBeenCalledTimes(when === 'before' ? 0 : 1)
  expect(actions.resetBotSessionState).toHaveBeenCalledTimes(when === 'own' ? 1 : 0)
  expect(actions.connectAccount).toHaveBeenCalledTimes(when === 'own' ? 1 : 0)
  expect(listeners.size).toBe(0)
})

it.each([false, true])('pauses only the editing account until configure settles after closing settings (ok=%s)', async ok => {
  const store = (await vi.importActual<typeof import('@/store/botStore')>('@/store/botStore')).useBotStore
  const previous = store.getState()
  sessionStore = store
  const account = (id: string) => ({ id, handle: id, displayName: id, platformId: 'hermes' as const, status: 'online' as const })
  const canSend = (id: string) => canSendFromAccount(store.getState().accounts[id])
  const duringReset = vi.fn(() => canSend('ak'))
  store.setState({
    accounts: { ak: account('ak'), other: account('other') },
    bots: [{ id: 'bot', name: 'bot', platformId: 'hermes', groupId: 'g',
      accountIds: ['ak'], activeAccountId: 'ak', emoji: '', description: '', memory: [], notes: '', createdAt: 1, unread: 0 }],
    resetBotSessionState: duringReset, connectAccount: actions.connectAccount
  })
  try {
    const next = 'https://new.example'
    const ui = await editServerAddress('https://old.example', next)
    ui.submit()
    expect(canSend('ak')).toBe(true)
    hermes.configure.mockResolvedValueOnce({ accountId: 'ak', signedIn: ok, baseUrl: next })
    button(ui.dialog().children, '确认更换').onClick()
    ui.unmount()
    expect(canSend('ak')).toBe(false)
    if (ok) store.getState().completeAccountLogin('ak', true)
    expect(canSend('ak')).toBe(false)
    expect(canSend('other')).toBe(true)
    await flush()
    if (ok) expect(duringReset).toHaveReturnedWith(false)
    else expect(duringReset).not.toHaveBeenCalled()
    expect(canSend('ak')).toBe(true)
  } finally {
    store.setState(previous)
  }
})

it.each(['reject', 'denied'])('keeps drafts and allows another confirmed API address change after %s', async failure => {
  const next = 'https://new.example'
  const ui = await editServerAddress('https://old.example', next)
  if (failure === 'reject') hermes.configure.mockRejectedValueOnce(new Error('连接失败'))
  else hermes.configure.mockResolvedValueOnce({ signedIn: false, error: '连接失败' })
  ui.submit()
  button(ui.dialog().children, '确认更换').onClick()
  await flush()
  expect(text(ui.render())).toContain('连接失败')
  expect(ui.address().value).toBe(next)
  expect(actions.resetBotSessionState).not.toHaveBeenCalled()
  expect(actions.connectAccount).not.toHaveBeenCalled()
  ui.submit()
  expect(hermes.configure).toHaveBeenCalledTimes(1)
  button(ui.dialog().children, '确认更换').onClick()
  await flush()
  expect(actions.resetBotSessionState).toHaveBeenCalledExactlyOnceWith('api', 'ak')
  ui.unmount()
})

it.each(['confirmed', 'already removed', 'replaced'] as const)(
  'limits dashboard deletion to confirmed IDs of the original login (%s)', async scenario => {
    const { invalidateHermesLogin } = await import('@/store/hermesLogin')
    bots = [
      { id: 'mixed', name: 'Mixed', activeSessionId: 'a', accountIds: ['A', 'C'], activeAccountId: 'A', platformId: 'hermes' },
      { id: 'keep', name: 'Keep', activeSessionId: 'c', accountIds: ['C'], activeAccountId: 'C', platformId: 'hermes' }
    ]
    hermes.listAccounts = vi.fn().mockResolvedValue(['A', 'C'].map(id => ({
      accountId: id, signedIn: true, authMode: 'dashboard', dashboardGroup: id,
      dashboardProfile: 'default', displayName: id, baseUrl: 'https://' + id + '.example'
    })))
    hermes.deleteGateway = vi.fn(async () => {
      if (scenario === 'replaced') invalidateHermesLogin(['A'])
      return { ok: true, accountIds: scenario === 'already removed' ? [] : ['A'] }
    })
    const ui = fixture(HermesAccountsSettingsPanel)
    ui.render()
    await flush()
    control(ui.render(), e => e.props.title === '删除网关「A」').onClick()
    const dialog = control(ui.render(), e => e.type === Dialog && e.props.open)
    button(dialog.children, '确认删除').onClick()
    await flush()
    expect(hermes.deleteGateway).toHaveBeenCalledExactlyOnceWith('A')
    expect(actions.removeGateway.mock.calls).toEqual(scenario === 'confirmed' ? [[['A']]] : [])
    expect(dialog.description).not.toContain('1 个 Bot')
    ui.unmount()
  }
)

it('displays dashboardUser, deletes dashboard and orphan gateways with confirmation, resets sessions on api-key URL change, and refreshes on login/authExpired events', async () => {
  const { invalidateHermesLogin } = await import('@/store/hermesLogin')
  bots = [
    { id: 'bot-d1', name: 'Alpha', accountIds: ['dash-1'], activeAccountId: 'dash-1', activeSessionId: 's1', platformId: 'hermes' },
    { id: 'bot-d2', name: 'Beta', accountIds: ['dash-2'], activeAccountId: 'dash-2', activeSessionId: 's2', platformId: 'hermes' },
    { id: 'bot-ak', name: 'ApiBot', accountIds: ['ak-edit'], activeAccountId: 'ak-edit', activeSessionId: 's3', platformId: 'hermes' }
  ]
  const eventListeners = new Set<(event: any) => void>()
  hermes.onEvent = vi.fn((listener: (event: any) => void) => {
    eventListeners.add(listener)
    return () => { eventListeners.delete(listener) }
  })
  hermes.deleteGateway = vi.fn().mockResolvedValue({ ok: true, accountIds: ['dash-1', 'dash-2'] })
  hermes.clearAuth = vi.fn().mockResolvedValue(undefined)
  hermes.configure = vi.fn().mockResolvedValue({
    accountId: 'ak-edit', signedIn: true, authMode: 'api-key', baseUrl: 'https://new-host.example:8642', displayName: 'API'
  })
  hermes.listAccounts = vi.fn().mockResolvedValue([
    {
      accountId: 'dash-1', signedIn: true, authMode: 'dashboard', dashboardGroup: 'gw-1',
      dashboardProfile: 'default', dashboardUser: 'alice', displayName: 'Alpha GW', baseUrl: 'https://gw1.test'
    },
    {
      accountId: 'dash-2', signedIn: true, authMode: 'dashboard', dashboardGroup: 'gw-1',
      dashboardProfile: 'research', dashboardUser: 'alice', displayName: 'Alpha GW', baseUrl: 'https://gw1.test'
    },
    {
      accountId: 'orphan-1', signedIn: false, authMode: 'api-key', displayName: 'Orphan GW', baseUrl: 'http://127.0.0.1:9999'
    },
    {
      accountId: 'ak-edit', signedIn: true, authMode: 'api-key', displayName: 'API', baseUrl: 'http://127.0.0.1:8642', hasApiKey: true
    }
  ])

  const ui = fixture(HermesAccountsSettingsPanel)
  ui.render()
  await flush()
  let tree = ui.render()

  // Shows dashboardUser in subtitle
  expect(text(tree)).toContain('账号 alice')
  expect(text(tree)).toContain('2 个 Bot')

  // Open delete confirmation for Dashboard gateway
  control(tree, e => e.props.title === '删除网关「Alpha GW」').onClick()
  let dlg = control(ui.render(), e => e.type === Dialog && e.props.open)
  expect(dlg.title).toContain('Alpha GW')
  expect(dlg.description).toContain('2 个 Bot')
  button(dlg.children, '确认删除').onClick()
  await flush()
  expect(hermes.deleteGateway).toHaveBeenCalledExactlyOnceWith('dash-1')
  expect(actions.removeGateway).toHaveBeenCalledWith(expect.arrayContaining(['dash-1', 'dash-2']))

  // Delete orphan API-Key gateway (no ownerBot)
  control(ui.render(), e => e.props.title === '删除网关「Orphan GW」').onClick()
  dlg = control(ui.render(), e => e.type === Dialog && e.props.open)
  expect(dlg.title).toContain('Orphan GW')
  button(dlg.children, '确认删除').onClick()
  await flush()
  expect(hermes.clearAuth).toHaveBeenCalledWith('orphan-1')
  expect(actions.removeGateway).toHaveBeenLastCalledWith(['orphan-1'])

  // Editing API-Key gateway URL resets bound bot session state
  const apiRow = elements(ui.render()).find(el => el.type === 'li' && text(el).includes('http://127.0.0.1:8642'))!
  button(apiRow, '编辑').onClick()
  tree = ui.render()
  control(tree, el => el.props.placeholder === 'http://127.0.0.1:8642').onChange({
    target: { value: 'https://new-host.example:8642' }
  })
  control(ui.render(), el => el.type === 'form').onSubmit({ preventDefault: vi.fn() })
  expect(hermes.configure).not.toHaveBeenCalled()
  dlg = control(ui.render(), e => e.type === Dialog && e.props.open)
  button(dlg.children, '确认更换').onClick()
  await flush()
  expect(actions.resetBotSessionState).toHaveBeenCalledExactlyOnceWith('bot-ak', 'ak-edit')

  // External login / authExpired events trigger refreshMeta
  const callsBeforeEvents = hermes.listAccounts.mock.calls.length
  expect(eventListeners.size).toBe(1)
  for (const notify of eventListeners) notify({ type: 'authExpired', accountId: 'dash-1', accountIds: ['dash-1'], message: 'expired' })
  await flush()
  expect(hermes.listAccounts.mock.calls.length).toBeGreaterThan(callsBeforeEvents)

  const callsBeforeVersion = hermes.listAccounts.mock.calls.length
  invalidateHermesLogin(['dash-1'])
  await flush()
  expect(hermes.listAccounts.mock.calls.length).toBeGreaterThan(callsBeforeVersion)
  ui.unmount()
})

it('applies dashboard model changes immediately on live sessions, handles same-name providers, draft presets, failures, fallback and stale guards', async () => {
  sessionStore = (await vi.importActual<typeof import('@/store/botStore')>('@/store/botStore')).useBotStore
  const { usePrefsStore, hermesModelTargetKey } = await import('@/store/prefsStore')
  const { invalidateHermesLogin } = await import('@/store/hermesLogin')
  const { onHermesSessionModelChange } = await import('@/store/hermesSessionModel')
  const { clearOverviewSnapshots, readOverviewSnapshot, writeOverviewSnapshot } = await import('./overviewReadCache')
  const { HermesModelPicker } = await import('./HermesModelPicker')
  clearOverviewSnapshots()
  const accountId = 'model-fixture'
  const bot: import('@/types').Bot = {
    id: 'b', name: 'B', platformId: 'hermes', groupId: 'g', accountIds: [accountId],
    activeAccountId: accountId, activeSessionId: 'A', emoji: '', description: '', memory: [], notes: '', createdAt: 1, unread: 0,
    hermesFace: { profile: 'default', group: 'g', title: 'B', shape: 'round', color: 'ink', animated: false }
  }
  sessionStore.setState({
    bots: [bot], typing: {}, accounts: { [accountId]: { id: accountId, platformId: 'hermes', displayName: 'B', handle: '', status: 'online' } }
  })
  const first = { id: 'same', provider: 'first' }
  const second = { id: 'same', provider: 'second' }
  const key = hermesModelTargetKey(accountId, 'A')
  const pending = () => usePrefsStore.getState().pendingHermesModels[key]
  usePrefsStore.setState({
    hermesModelPickerEnabled: true,
    disabledHermesModels: {},
    pendingHermesModels: { [key]: { ...first, preferenceKey: JSON.stringify(['', 'first', 'same']) } },
    pendingHermesReasoning: {}
  })
  const authStatus = { accountId, signedIn: true, authMode: 'dashboard' as const }
  hermes.authStatus = vi.fn().mockResolvedValue(authStatus)
  let currentRemoteModel = first
  hermes.rpc.mockImplementation(async (req: any) => {
    if (req.op === 'sessionModel') return { ok: true, data: currentRemoteModel }
    if (req.op === 'setSessionPolicy') {
      currentRemoteModel = req.model
      return { ok: true, data: req.model }
    }
    return { ok: true, data: { profileModel: first.id, profileProvider: first.provider, options: [first, second] } }
  })
  const invalidations: Array<[string, string]> = []
  const unsub = onHermesSessionModelChange((acc, sess) => invalidations.push([acc, sess]))
  const ui = fixture(() => HermesServerSection({ bot }))
  const picker = () => control(ui.render(), el => el.type === HermesModelPicker)
  try {
    ui.render()
    await flush()
    writeOverviewSnapshot(accountId, { status: authStatus, models: [], catalog: { options: [first, second] } })

    // Live session switches immediately via setSessionPolicy, clears pending preset, invalidates caches, and renders streamlined UI.
    picker().onPick(second)
    expect(picker().disabled).toBe(true)
    // Duplicate pick while saving is ignored.
    picker().onPick(first)
    await flush()
    expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'setSessionPolicy')).toEqual([
      [{ accountId, op: 'setSessionPolicy', sessionId: 'A', model: second }]
    ])
    expect(pending()).toBeUndefined()
    expect(picker().selected).toMatchObject(second)
    expect(picker().disabled).toBe(false)
    expect(invalidations).toContainEqual([accountId, 'A'])
    expect(readOverviewSnapshot(accountId)).toBeUndefined()

    const renderedText = text(ui.render())
    expect(renderedText).toContain('模型设置')
    expect(renderedText).not.toContain('Bot 默认模型')
    expect(renderedText).not.toContain('当前模型')
    expect(renderedText).not.toContain('模型预设')
    expect(renderedText).not.toContain('下一条消息使用')
    expect(renderedText).not.toContain('取消模型预设')
    expect(renderedText).not.toContain('取消选择')

    // Real setSessionPolicy failure shows red error and keeps the confirmed model without writing a pending preset.
    hermes.rpc.mockImplementationOnce(async () => ({ ok: false, status: 500, message: '模型不可用' }))
    picker().onPick(first)
    await flush()
    expect(text(control(ui.render(), el => el.props.role === 'alert').children)).toBe('模型不可用')
    expect(picker().selected).toMatchObject(second)
    expect(pending()).toBeUndefined()

    // Gateway confirmation_required opens confirm/cancel Dialog with full message, keeps model on cancel, and resends with confirm token on confirm.
    const { Dialog } = await import('@/components/ui/Dialog')
    const longGuardMsg = '!!! LARGE CONTEXT MODEL SWITCH !!!\n\nThis session holds ~125,848 tokens of context.\nSwitching to muse-ember-1.1 makes the next reply re-read all of it uncached — a one-time full-price input cost.'
    hermes.rpc.mockImplementationOnce(async () => ({
      ok: true,
      data: {
        confirmRequired: true,
        confirmToken: 'guard-tok-1',
        message: longGuardMsg,
        targetModel: first.id,
        targetProvider: first.provider,
        warnings: [{ kind: 'context_cache', title: 'Large Context Switch Warning', message: longGuardMsg }]
      }
    }))
    picker().onPick(first)
    await flush()
    expect(elements(ui.render()).some(el => el.props.role === 'alert')).toBe(false)
    expect(picker().selected).toMatchObject(second)
    const confirmDialog = control(ui.render(), el => el.type === Dialog && el.props.open === true)
    expect(confirmDialog.title).toBe('确认大上下文切换模型')
    expect(text(confirmDialog.children)).toContain('one-time full-price input cost.')
    // Clicking cancel closes dialog without switching model or sending a second RPC
    const cancelBtn = control(confirmDialog.footer, el => text(el.props.children) === '取消')
    cancelBtn.onClick()
    await flush()
    expect(elements(ui.render()).some(el => el.type === Dialog && el.props.open === true)).toBe(false)
    expect(picker().selected).toMatchObject(second)

    // Re-trigger confirmation and click 确认切换 -> sends setSessionPolicy with confirm token and applies model
    hermes.rpc.mockImplementationOnce(async () => ({
      ok: true,
      data: {
        confirmRequired: true,
        confirmToken: 'guard-tok-2',
        message: longGuardMsg,
        targetModel: first.id,
        targetProvider: first.provider,
        warnings: [{ kind: 'context_cache', title: 'Large Context Switch Warning', message: longGuardMsg }]
      }
    }))
    picker().onPick(first)
    await flush()
    const confirmDialog2 = control(ui.render(), el => el.type === Dialog && el.props.open === true)
    const okBtn = control(confirmDialog2.footer, el => text(el.props.children) === '确认切换')
    okBtn.onClick()
    await flush()
    expect(hermes.rpc.mock.calls.at(-1)?.[0]).toEqual({
      accountId,
      op: 'setSessionPolicy',
      sessionId: 'A',
      model: first,
      confirm: 'guard-tok-2'
    })
    expect(elements(ui.render()).some(el => el.type === Dialog && el.props.open === true)).toBe(false)
    expect(picker().selected).toMatchObject(first)

    // Switch back to second so subsequent assertions keep their expected baseline
    picker().onPick(second)
    await flush()
    expect(picker().selected).toMatchObject(second)

    // Unsupported legacy gateway (400 Unknown Hermes RPC op / 501) falls back cleanly to pending preset without error.
    hermes.rpc.mockImplementationOnce(async () => ({ ok: false, status: 400, message: 'Unknown Hermes RPC op' }))
    picker().onPick(first)
    await flush()
    expect(elements(ui.render()).some(el => el.props.role === 'alert')).toBe(false)
    expect(pending()).toMatchObject(first)
    expect(picker().selected).toMatchObject(first)

    // Clear pending and verify typing -> idle does not adopt an in-flight read from before the model change.
    usePrefsStore.setState({ pendingHermesModels: {} })
    let finish!: () => void
    const slow = new Promise(resolve => { finish = () => resolve({ ok: true, data: first }) })
    hermes.rpc.mockImplementation(async () => sessionStore!.getState().typing.b ? slow : { ok: true, data: second })
    sessionStore.setState({ typing: { b: true } })
    ui.render()
    await flush()
    sessionStore.setState({ typing: {} })
    ui.render()
    await flush()
    finish()
    await flush()
    expect(picker().selected).toMatchObject(second)

    // Stale callback after login invalidation neither calls setSessionPolicy nor writes pending.
    hermes.rpc.mockClear()
    const stale = picker()
    invalidateHermesLogin([accountId])
    stale.onPick(first)
    await flush()
    expect(hermes.rpc).not.toHaveBeenCalled()
    expect(pending()).toBeUndefined()
  } finally {
    unsub()
    ui.unmount()
  }
})

it('HermesServerSection switches live sessions via setSessionPolicy, saves draft presets without RPC, disables while typing, handles missing provider fallback/error, and refreshes on profile runtime change', async () => {
  sessionStore = (await vi.importActual<typeof import('@/store/botStore')>('@/store/botStore')).useBotStore
  const { usePrefsStore, hermesModelTargetKey } = await import('@/store/prefsStore')
  const { clearOverviewSnapshots } = await import('./overviewReadCache')
  const { HermesModelPicker } = await import('./HermesModelPicker')
  clearOverviewSnapshots()
  usePrefsStore.setState({ hermesModelPickerEnabled: true, disabledHermesModels: {}, pendingHermesModels: {}, pendingHermesReasoning: {} })

  let bot: import('@/types').Bot = {
    id: 'bot-dash',
    name: 'Dash',
    platformId: 'hermes',
    groupId: 'g1',
    accountIds: ['dash-1'],
    activeAccountId: 'dash-1',
    activeSessionId: 'sess-1',
    hermesFace: { profile: 'default', group: 'g1', title: 'Dash', shape: 'round', color: 'ink', animated: false },
    hermesRuntime: { model: 'gpt-4.1', provider: 'openai' },
    emoji: '',
    description: '',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
  sessionStore.setState({
    bots: [bot],
    accounts: { 'dash-1': { id: 'dash-1', platformId: 'hermes', displayName: 'Dash', handle: '', status: 'online' } },
    typing: {}
  })

  hermes.authStatus = vi.fn().mockResolvedValue({
    accountId: 'dash-1', signedIn: true, authMode: 'dashboard', baseUrl: 'https://dash.test'
  })
  let sessionModelReads = 0
  hermes.rpc.mockImplementation(async (req: any) => {
    if (req.op === 'sessionModel') {
      sessionModelReads += 1
      return { ok: true, data: { id: 'gpt-4.1', provider: 'openai' } }
    }
    if (req.op === 'setSessionPolicy') {
      return { ok: true, data: { ...req.model, reasoningEffort: req.reasoningEffort } }
    }
    if (req.op === 'models') {
      return {
        ok: true,
        data: {
          profileModel: 'gpt-4.1',
          profileProvider: 'openai',
          options: [
            { id: 'gpt-4.1', provider: 'openai' },
            { id: 'claude-sonnet-4', provider: 'anthropic' },
            { id: 'providerless-model' }
          ]
        }
      }
    }
    return { ok: true, data: {} }
  })

  const ui = fixture(() => HermesServerSection({ bot }))
  ui.render()
  await flush()

  const picker = () => control(ui.render(), el => el.type === HermesModelPicker)
  expect(picker().selected).toMatchObject({ id: 'gpt-4.1', provider: 'openai' })
  expect(picker().disabled).toBe(false)

  // Selecting a new model on a real session calls setSessionPolicy and updates picker.selected directly.
  picker().onPick({ id: 'claude-sonnet-4', provider: 'anthropic' })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'dash-1',
    op: 'setSessionPolicy',
    sessionId: 'sess-1',
    model: { id: 'claude-sonnet-4', provider: 'anthropic' }
  })
  expect(picker().selected).toMatchObject({ id: 'claude-sonnet-4', provider: 'anthropic' })
  expect(text(ui.render())).not.toContain('下一条消息使用')

  // Picking a model without provider falls back to catalog.profileProvider ('openai') when sending setSessionPolicy.
  picker().onPick({ id: 'providerless-model' })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'dash-1',
    op: 'setSessionPolicy',
    sessionId: 'sess-1',
    model: { id: 'providerless-model', provider: 'openai' }
  })
  expect(picker().selected).toMatchObject({ id: 'providerless-model', provider: 'openai' })

  // Blank draft session (draft_*) does NOT call setSessionPolicy; writes pending preset and shows it in picker directly.
  hermes.rpc.mockClear()
  bot = { ...bot, activeSessionId: 'draft_new' }
  sessionStore.setState({ bots: [bot] })
  ui.render()
  await flush()
  const draftTarget = hermesModelTargetKey('dash-1', 'draft_new')
  picker().onPick({ id: 'claude-sonnet-4', provider: 'anthropic' })
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'setSessionPolicy')).toHaveLength(0)
  expect(usePrefsStore.getState().pendingHermesModels[draftTarget]).toMatchObject({
    id: 'claude-sonnet-4',
    provider: 'anthropic'
  })
  expect(picker().selected).toMatchObject({ id: 'claude-sonnet-4', provider: 'anthropic' })
  expect(text(ui.render())).not.toContain('下一条消息使用')
  expect(text(ui.render())).not.toContain('模型预设')

  // Restore real session and check typing guard.
  bot = { ...bot, activeSessionId: 'sess-1' }
  sessionStore.setState({ bots: [bot], typing: { 'bot-dash': true } })
  expect(picker().disabled).toBe(true)
  expect(picker().title).toBe('回复进行中，结束后可切换模型')
  sessionStore.setState({ typing: {} })

  // Updating bot.hermesRuntime triggers a fresh sessionModel read.
  const readsBeforeRuntimeChange = sessionModelReads
  bot = { ...bot, hermesRuntime: { model: 'claude-sonnet-4', provider: 'anthropic' } }
  sessionStore.setState({ bots: [bot] })
  ui.render()
  await flush()
  expect(sessionModelReads).toBeGreaterThan(readsBeforeRuntimeChange)

  // If no fallback provider exists anywhere, show a clear alert instead of calling setSessionPolicy.
  clearOverviewSnapshots()
  bot = { ...bot, activeAccountId: 'dash-no-prov', hermesRuntime: undefined }
  sessionStore.setState({
    bots: [bot],
    accounts: { 'dash-no-prov': { id: 'dash-no-prov', platformId: 'hermes', displayName: 'NoProv', handle: '', status: 'online' } },
    typing: {}
  })
  hermes.authStatus = vi.fn().mockResolvedValue({
    accountId: 'dash-no-prov', signedIn: true, authMode: 'dashboard', baseUrl: 'https://dash.test'
  })
  hermes.rpc.mockImplementation(async ({ op }: { op: string }) => {
    if (op === 'sessionModel') return { ok: true, data: { id: 'bare-model', provider: '' } }
    if (op === 'models') return { ok: true, data: { options: [{ id: 'bare-model' }] } }
    return { ok: true, data: {} }
  })
  ui.render()
  await flush()
  picker().onPick({ id: 'bare-model' })
  expect(text(ui.render())).toContain('该模型缺少供应商信息，无法切换')
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'setSessionPolicy')).toHaveLength(0)
  ui.unmount()
})

function sameHostAccounts() {
  return ['alice', 'bob'].map(accountId => ({
    accountId, dashboardUser: accountId, displayName: 'Hermes', dashboardGroup: 'owner-' + accountId,
    dashboardProfile: 'default', authMode: 'dashboard', signedIn: true, baseUrl: 'https://shared.invalid'
  }))
}

it('keeps the selected dashboard and unmounts its editors while offline, expired or removed', async () => {
  sessionStore = (await vi.importActual<typeof import('@/store/botStore')>('@/store/botStore')).useBotStore
  const account = (id: string) => ({ id, platformId: 'hermes' as const, handle: id, displayName: id, status: 'online' as const })
  const online = { alice: account('alice'), bob: account('bob') }
  sessionStore.setState({ accounts: online, bots: [], selectedBotId: null })
  let rows = sameHostAccounts()
  hermes.listAccounts = vi.fn(async () => rows)
  let notify!: (event: { type: string }) => void
  hermes.onEvent = vi.fn(listener => { notify = listener })
  const ui = fixture(HermesGatewaySettingsPanel)
  const picker = () => control(ui.render(), el => el.type === Select && el.props['aria-label'] === '网关')
  const target = () => elements(ui.render()).find(el => el.props.accountId)?.props.accountId
  const reload = async (type: string) => {
    notify({ type })
    ui.render()
    await flush()
  }
  ui.render()
  await flush()
  expect(picker().options.map((row: Props) => row.label)).toEqual(['alice · Hermes', 'bob · Hermes'])
  picker().onValueChange('owner-bob')
  expect(target()).toBe('bob')
  expect(text(ui.render())).toContain('bob')
  sessionStore.setState({ accounts: { ...online, bob: { ...online.bob, status: 'error' } } })
  expect(picker().value).toBe('owner-bob')
  expect(target()).toBeUndefined()
  expect(text(ui.render())).toContain('重新连接')
  sessionStore.setState({ accounts: online })
  expect(target()).toBe('bob')
  rows = rows.map(row => ({ ...row, authExpired: row.accountId === 'bob' }))
  await reload('authExpired')
  expect(text(ui.render())).toContain('登录已过期')
  expect(target()).toBeUndefined()
  rows = sameHostAccounts()
  await reload('login')
  expect(target()).toBe('bob')
  rows = rows.slice(0, 1)
  await reload('login')
  expect(target()).toBeUndefined()
  expect(text(ui.render())).toContain('原连接已移除')
  picker().onValueChange('owner-alice')
  expect(target()).toBe('alice')
  ui.unmount()
})

it.each([undefined, 'api-key'])('selects a Dashboard when the active Bot uses an API key (authMode %s)', async authMode => {
  hermes.listAccounts = vi.fn().mockResolvedValue([
    { accountId: 'key', authMode, hasApiKey: true, signedIn: true, baseUrl: 'https://local.invalid' },
    ...sameHostAccounts()
  ])
  const ui = fixture(() => CreateHermesBotDialog({ accountId: 'key', onClose: vi.fn() }))
  ui.render()
  await flush()
  expect(control(ui.render(), el => el.type === Select).value).toBe('alice')
  expect(text(ui.render())).not.toContain('原网关已移除')
  ui.unmount()
})

it('identifies the creation target and blocks stale submissions until that account reconnects', async () => {
  let rows = sameHostAccounts()
  hermes.listAccounts = vi.fn(async () => rows)
  let notify!: (event: { type: string }) => void
  hermes.onEvent = vi.fn(listener => { notify = listener })
  hermes.rpc.mockResolvedValue({ ok: false, message: 'fixture' })
  const ui = fixture(() => CreateHermesBotDialog({ accountId: 'alice', onClose: vi.fn() }))
  const submit = async () => {
    control(ui.render(), el => el.type === 'form').onSubmit({ preventDefault: vi.fn() })
    await flush()
  }
  ui.render()
  await flush()
  const picker = control(ui.render(), el => el.type === Select)
  expect(picker.options.map((row: Props) => row.label)).toEqual(['alice · https://shared.invalid', 'bob · https://shared.invalid'])
  picker.onValueChange('bob')
  control(ui.render(), el => el.type === 'input').onChange({ target: { value: 'New Bot' } })
  rows = rows.map(row => ({ ...row, signedIn: row.accountId !== 'bob' }))
  await submit()
  expect(hermes.rpc).not.toHaveBeenCalled()
  notify({ type: 'login' })
  await flush()
  expect(control(ui.render(), el => el.props.type === 'submit').disabled).toBe(true)
  expect(text(ui.render())).toContain('重新连接')
  rows = sameHostAccounts()
  notify({ type: 'login' })
  await flush()
  expect(control(ui.render(), el => el.type === Select).value).toBe('bob')
  await submit()
  expect(hermes.rpc).toHaveBeenCalledExactlyOnceWith({ op: 'createProfileBot', accountId: 'bob', name: 'New Bot' })
  ui.unmount()
})

it.each([
  { name: 'disconnected', signedIn: false, authExpired: undefined },
  { name: 'expired', signedIn: true, authExpired: true }
])('updates same-group sibling entries when relogin from $name returns another profile', async ({ signedIn, authExpired }) => {
  const sync = vi.mocked(syncHermesProfiles)
  sync.mockReset().mockResolvedValue({ added: 0, total: 2, group: 'owner-alice', accountIds: ['alice-default', 'alice-math'] })
  hermes.listAccounts = vi.fn()
    .mockResolvedValueOnce([{
      accountId: 'alice-default', signedIn, ...(authExpired ? { authExpired } : {}),
      authMode: 'dashboard', dashboardGroup: 'owner-alice',
      dashboardProfile: 'default', dashboardUser: 'alice', displayName: 'Gateway', baseUrl: 'https://shared.invalid'
    }])
    .mockRejectedValueOnce(new Error('list unavailable'))
  hermes.configure = vi.fn().mockResolvedValue({
    signedIn: true, authMode: 'dashboard', accountId: 'alice-math', dashboardGroup: 'owner-alice',
    dashboardProfile: 'math', dashboardUser: 'alice', displayName: 'Gateway', baseUrl: 'https://shared.invalid'
  })
  const ui = fixture(HermesAccountsSettingsPanel)
  ui.render()
  await flush()
  button(ui.render(), '重新登录').onClick()
  dashboardInput(ui.render(), 'username').onChange({ target: { value: 'alice' } })
  dashboardInput(ui.render(), 'current-password').onChange({ target: { value: 'secret-pw' } })
  control(ui.render(), el => el.type === 'form').onSubmit({ preventDefault: vi.fn() })
  await flush()
  const tree = ui.render()
  expect(text(tree)).toContain('同步 Bot')
  expect(text(tree)).toContain('断开网关')
  expect(text(tree)).not.toContain('登录已过期')
  expect(text(tree)).toContain('网关已登录，已同步 2 个 Bot')
  ui.unmount()
})

it('uses the same provider labels for grouped picks, model search and management switches', async () => {
  const { HermesModelPicker } = await import('./HermesModelPicker')
  const { modelKey } = await import('./providerModelGroups')
  const north = { id: 'beta', provider: 'north', root: 'Open  AI' }
  const south = { id: 'beta', provider: 'south', root: 'Open AI' }
  const models = [north, south]
  const onPick = vi.fn()
  const onToggle = vi.fn()
  const ui = fixture(() => HermesModelPicker({ label: '选择会话模型', models, onPick }))
  const search = (tree: React.ReactNode, value: string) =>
    control(tree, el => el.props.type === 'search').onChange({ target: { value } })
  const options = (tree: React.ReactNode) => elements(tree).filter(el => el.type === 'li')
  const labels = ['Open AI · north', 'Open AI · south']
  const providers = options(ui.render())
  expect(providers.map(text)).toEqual(labels.map(name => name + '1'))
  control(providers[1], el => el.type === 'button').onClick()
  expect(text(ui.render())).toContain(labels[1])
  button(ui.render(), 'beta').onClick()
  expect(onPick).toHaveBeenCalledWith(south)
  control(ui.render(), el => el.props['aria-haspopup'] === 'dialog').onClick()
  search(ui.render(), 'beta')
  expect(options(ui.render()).map(text)).toEqual(labels.map(name => 'beta' + name))
  search(ui.render(), 'Open AI · north')
  const filtered = options(ui.render())
  expect(filtered).toHaveLength(1)
  control(filtered, el => el.type === 'button').onClick()
  expect(onPick).toHaveBeenLastCalledWith(north)
  ui.unmount()

  const managed = fixture(() => HermesModelPicker({
    label: '管理可选模型', models, onToggle, disabledKeys: { [modelKey(south)]: true }
  }))
  search(managed.render(), 'beta')
  const rows = options(managed.render())
  expect(rows.map(text)).toEqual(labels.map(name => 'beta' + name))
  const switches = rows.map(row => control(row, el => el.props.onCheckedChange))
  expect(switches.map(item => item['aria-label'])).toEqual(labels.map(name => '启用 beta · ' + name))
  expect(switches.map(item => item.checked)).toEqual([true, false])
  switches[1].onCheckedChange(true)
  expect(onToggle).toHaveBeenCalledWith(south, true)
  managed.unmount()
})

it('finds canonically equivalent model names while sending the original ID', async () => {
  const { HermesModelPicker } = await import('./HermesModelPicker')
  const model = { id: 'be\u0301ta', provider: 'north' }
  const onPick = vi.fn()
  const ui = fixture(() => HermesModelPicker({ label: '选择会话模型', models: [model], onPick }))
  control(ui.render(), el => el.props.type === 'search').onChange({ target: { value: 'béta' } })
  button(ui.render(), model.id + 'north').onClick()
  expect(onPick).toHaveBeenCalledWith(model)
  ui.unmount()
})

it('keeps per-model root names searchable and displays the API Server model root', async () => {
  const { HermesModelPicker } = await import('./HermesModelPicker')
  const api = { id: 'ft-42', root: 'Llama' }
  const models = [api, { id: 'ft-70', provider: 'north', root: 'North' }, { id: 'ft-80', provider: 'north', root: 'Other' }]
  const onPick = vi.fn()
  const ui = fixture(() => HermesModelPicker({ label: '模型', models, onPick }))
  const search = (value: string) => control(ui.render(), el => el.props.type === 'search').onChange({ target: { value } })
  search('other')
  expect(text(ui.render())).toContain('ft-80')
  search('llama')
  button(ui.render(), 'ft-42Llama').onClick()
  expect(onPick).toHaveBeenCalledWith(api)
  ui.unmount()
})

it('starts a refined model search at the first result and keeps scroll when toggling availability', async () => {
  const { HermesModelPicker } = await import('./HermesModelPicker')
  const models = Array.from({ length: 100 }, (_, i) => ({ id: 'test-' + (1000 + i), provider: 'north' }))
  const onToggle = vi.fn()
  const ui = fixture(() => HermesModelPicker({ label: '管理可选模型', models, onToggle }))
  const search = (value: string) => control(ui.render(), el => el.props.type === 'search').onChange({ target: { value } })
  search('test')
  const scroller = { scrollTop: 4100 }
  const list = control(ui.render(), el => el.type === 'ul')
  if (list.ref) list.ref.current = scroller
  search('test-100')
  const refined = ui.render()
  expect(scroller.scrollTop).toBe(0)
  expect(elements(refined).filter(el => el.type === 'li')).toHaveLength(10)
  scroller.scrollTop = 100
  control(refined, el => el.props.onCheckedChange).onCheckedChange(false)
  ui.render()
  expect(onToggle).toHaveBeenCalledWith(models[0], false)
  expect(scroller.scrollTop).toBe(100)
  ui.unmount()
})

it('applies reasoning effort immediately on live sessions and guards against failures, target switches, typing, and stale logins', async () => {
  sessionStore = (await vi.importActual<typeof import('@/store/botStore')>('@/store/botStore')).useBotStore
  const { usePrefsStore, hermesModelTargetKey } = await import('@/store/prefsStore')
  const { invalidateHermesLogin } = await import('@/store/hermesLogin')
  const { clearOverviewSnapshots } = await import('./overviewReadCache')
  clearOverviewSnapshots()
  const accountId = 'effort-fixture'
  let bot: import('@/types').Bot = {
    id: 'b-effort', name: 'EffortBot', platformId: 'hermes', groupId: 'g', accountIds: [accountId],
    activeAccountId: accountId, activeSessionId: 'S1', emoji: '', description: '', memory: [], notes: '', createdAt: 1, unread: 0,
    hermesFace: { profile: 'default', group: 'g', title: 'EffortBot', shape: 'round', color: 'ink', animated: false }
  }
  sessionStore.setState({
    bots: [bot], typing: {}, accounts: { [accountId]: { id: accountId, platformId: 'hermes', displayName: 'EffortBot', handle: '', status: 'online' } }
  })
  const key = hermesModelTargetKey(accountId, 'S1')
  const pending = () => usePrefsStore.getState().pendingHermesReasoning[key]
  usePrefsStore.setState({
    hermesModelPickerEnabled: true,
    disabledHermesModels: {},
    pendingHermesModels: {},
    pendingHermesReasoning: { [key]: 'low' }
  })
  hermes.authStatus = vi.fn().mockResolvedValue({ accountId, signedIn: true, authMode: 'dashboard' })
  hermes.rpc.mockImplementation(async (req: any) => {
    if (req.op === 'sessionModel') return { ok: true, data: { id: 'gpt-4.1', provider: 'openai', reasoningEffort: 'medium' } }
    if (req.op === 'setSessionPolicy') {
      return { ok: true, data: { id: 'gpt-4.1', provider: 'openai', reasoningEffort: req.reasoningEffort } }
    }
    return { ok: true, data: { options: [{ id: 'gpt-4.1', provider: 'openai' }] } }
  })
  const ui = fixture(() => HermesServerSection({ bot }))
  const effortSelectEl = () => elements(ui.render()).find(el => el.type === Select && el.props['aria-label'] === '思考深度')!
  try {
    ui.render()
    await flush()
    const initialKey = effortSelectEl().key
    expect(initialKey).toBeTruthy()

    // Live session sends setSessionPolicy immediately, clears pending effort, and updates displayed value.
    effortSelectEl().props.onValueChange('high')
    expect(effortSelectEl().props.disabled).toBe(true)
    await flush()
    expect(hermes.rpc).toHaveBeenCalledWith({
      accountId,
      op: 'setSessionPolicy',
      sessionId: 'S1',
      reasoningEffort: 'high'
    })
    expect(pending()).toBeUndefined()
    expect(effortSelectEl().props.value).toBe('high')
    expect(text(ui.render())).not.toContain('下一条消息使用')
    expect(text(ui.render())).not.toContain('取消选择')

    // Real failure shows red error and keeps the confirmed value instead of pretending success.
    hermes.rpc.mockImplementationOnce(async () => ({ ok: false, status: 500, message: '思考深度切换失败' }))
    effortSelectEl().props.onValueChange('low')
    await flush()
    expect(text(control(ui.render(), el => el.props.role === 'alert').children)).toBe('思考深度切换失败')
    expect(effortSelectEl().props.value).toBe('high')
    expect(pending()).toBeUndefined()

    // 501 unsupported gateway falls back gracefully to pending reasoning preset.
    hermes.rpc.mockImplementationOnce(async () => ({ ok: false, status: 501, message: 'Not Implemented' }))
    effortSelectEl().props.onValueChange('low')
    await flush()
    expect(elements(ui.render()).some(el => el.props.role === 'alert')).toBe(false)
    expect(pending()).toBe('low')
    expect(effortSelectEl().props.value).toBe('low')
    usePrefsStore.setState({ pendingHermesReasoning: {} })

    // In-flight setSessionPolicy response is ignored if the user switched sessions before it settled.
    let resolveInFlight!: (value: unknown) => void
    hermes.rpc.mockImplementationOnce(() => new Promise(resolve => { resolveInFlight = resolve }))
    effortSelectEl().props.onValueChange('minimal')
    bot = { ...bot, activeSessionId: 'S2' }
    sessionStore.setState({ bots: [bot] })
    ui.render()
    resolveInFlight({ ok: true, data: { id: 'gpt-4.1', provider: 'openai', reasoningEffort: 'minimal' } })
    await flush()
    expect(effortSelectEl().props.value).toBe('medium')

    // Blank draft (no liveSessionId) saves directly to pending without calling setSessionPolicy.
    hermes.rpc.mockClear()
    bot = { ...bot, activeSessionId: undefined }
    sessionStore.setState({ bots: [bot] })
    ui.render()
    await flush()
    const blankKey = hermesModelTargetKey(accountId, undefined)
    effortSelectEl().props.onValueChange('max')
    expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'setSessionPolicy')).toHaveLength(0)
    expect(usePrefsStore.getState().pendingHermesReasoning[blankKey]).toBe('max')
    expect(effortSelectEl().props.value).toBe('max')

    // Restore live session S1 and verify typing guard blocks writes even via an already-open Select callback.
    bot = { ...bot, activeSessionId: 'S1' }
    sessionStore.setState({ bots: [bot] })
    ui.render()
    await flush()
    hermes.rpc.mockClear()
    const openSelect = effortSelectEl().props
    sessionStore.setState({ typing: { 'b-effort': true } })
    openSelect.onValueChange('high')
    await flush()
    expect(hermes.rpc).not.toHaveBeenCalled()
    expect(pending()).toBeUndefined()
    sessionStore.setState({ typing: {} })

    // Invalidating login bumps the Select key and blocks stale callbacks.
    const staleSelect = effortSelectEl().props
    invalidateHermesLogin([accountId])
    expect(effortSelectEl().key).not.toBe(initialKey)
    await flush()
    hermes.rpc.mockClear()
    staleSelect.onValueChange('high')
    await flush()
    expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'setSessionPolicy')).toHaveLength(0)
    expect(pending()).toBeUndefined()

    // Fallback to hermesStatusSessionId (hermesPreview.sessionId) when activeSessionId is absent.
    bot = {
      ...bot,
      activeSessionId: undefined,
      hermesPreview: { sessionId: 'preview-sess', text: 'hi', createdAt: 1 }
    }
    sessionStore.setState({ bots: [bot] })
    ui.render()
    await flush()
    hermes.rpc.mockClear()
    effortSelectEl().props.onValueChange('high')
    await flush()
    expect(hermes.rpc).toHaveBeenCalledWith({
      accountId,
      op: 'setSessionPolicy',
      sessionId: 'preview-sess',
      reasoningEffort: 'high'
    })
  } finally {
    ui.unmount()
  }
})
