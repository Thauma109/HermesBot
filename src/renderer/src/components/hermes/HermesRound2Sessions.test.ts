import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MAX_BULK_DELETE_SESSIONS } from '@shared/ipc'
import { hermesModelTargetKey } from '@/store/prefsStore'
import type { Bot, ChatMessage } from '@/types'
import { BotListItem, areBotListItemPropsEqual, previewText, sameLastPreview } from '@/components/sidebar/BotListItem'
import { HermesSessionsSection } from './HermesSessionsSection'
import { Dialog } from '@/components/ui/Dialog'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { invalidateHermesLogin } from '@/store/hermesLogin'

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

vi.mock('react', async (original) => ({
  ...await original<typeof React>(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useState: (value: unknown) => runningFixture.state(value),
  useRef: (value: unknown) => runningFixture.ref(value),
  useCallback: (callback: unknown, deps: readonly unknown[]) => runningFixture.memo(callback, deps),
  useMemo: (factory: () => unknown, deps: readonly unknown[]) => runningFixture.useMemoValue(factory, deps),
  useEffect: (callback: () => void | (() => void), deps: readonly unknown[]) => runningFixture.effect(callback, deps)
}))

const actions = vi.hoisted(() => ({
  renameBot: vi.fn(),
  removeBot: vi.fn(),
  moveBotToGroup: vi.fn(),
  togglePinBot: vi.fn(),
  selectBot: vi.fn(),
  switchHermesSession: vi.fn().mockResolvedValue(undefined),
  startNewHermesSession: vi.fn().mockResolvedValue(true),
  finishHermesSessionDeletion: vi.fn().mockResolvedValue(undefined),
  clearHermesSessionCache: vi.fn(),
  branchHermesSession: vi.fn(),
  applySidebarSessionsSnapshot: vi.fn()
}))

let bots: Array<Partial<Bot> & { id: string; activeAccountId: string }> = []
let accounts: Record<string, { id: string; platformId: 'hermes'; displayName: string; handle: string; status: 'online' | 'offline' | 'busy' | 'attention'; connectionGate?: 'manual' | 'network-lost' | 'unverified' }> = {}
let selectedBotId = 'bot'
let typingState: Record<string, boolean> = {}
let deletedMap = new Map<string, Set<string>>()

vi.mock('@/store/botStore', () => {
  const state = () => ({
    bots,
    groups: [{ id: 'g1', name: '默认' }],
    selectedBotId,
    accounts,
    deletedHermesSessions: deletedMap,
    typing: typingState,
    creatingHermesSessions: {},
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

let hermes: { rpc: ReturnType<typeof vi.fn> }
vi.mock('@/store/hermesLogin', async original => {
  const actual = await original<typeof import('@/store/hermesLogin')>()
  return { ...actual, useHermesLoginVersion: actual.hermesLoginVersion }
})
vi.mock('@/lib/bridge', async (original) => ({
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
  return control(tree, el => el.type === 'button' || (typeof el.type === 'function' && el.props.onClick)
    ? text(el.props.children).trim() === label && Boolean(el.props.onClick)
    : false)
}

const turn = () => new Promise<void>(resolve => queueMicrotask(resolve))
async function flush() { for (let i = 0; i < 12; i++) await turn() }

function mountSessions(dashboard = true, accountId = 'acc-1', botId = 'bot') {
  const entry = HermesSessionsSection({ accountId, botId, dashboard }) as Element
  const ui = fixture(() => (entry.type as (props: Props) => Element)(entry.props))
  const load = async () => {
    ui.render()
    await vi.runOnlyPendingTimersAsync()
    await flush()
    return ui.render()
  }
  return { ...ui, load }
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot',
    name: 'Hermes',
    emoji: '🤖',
    description: '',
    platformId: 'hermes',
    groupId: 'g1',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    activeSessionId: 's-active',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...overrides
  }
}

function makeMsg(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    botId: 'bot',
    accountId: 'acc-1',
    role: 'user',
    text: 'hello',
    createdAt: 100,
    ...overrides
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  vi.stubGlobal('React', React)
  actions.switchHermesSession.mockResolvedValue(undefined)
  actions.startNewHermesSession.mockResolvedValue(true)
  actions.finishHermesSessionDeletion.mockResolvedValue(undefined)
  bots = [makeBot()]
  accounts = { 'acc-1': { id: 'acc-1', platformId: 'hermes', displayName: 'Primary', handle: '', status: 'online' } }
  selectedBotId = 'bot'
  typingState = {}
  gatewayTurns = {}
  activityListeners.clear()
  deletedMap = new Map()
  hermes = { rpc: vi.fn() }
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('formats Bot-relay previews without "You:" prefix and includes botAuthor in memo comparison', () => {
  const hydratedRelay = makeMsg({
    role: 'user',
    text: '请查收日报',
    botAuthor: { name: 'Planner', handle: 'planner', isBot: true }
  })
  expect(previewText(hydratedRelay)).toBe('Planner: 请查收日报')

  const unhydratedBotRelay = makeMsg({
    role: 'user',
    text: 'Message from 🤖 ResearchBot (@research@hq): 任务已完成'
  })
  expect(previewText(unhydratedBotRelay)).toBe('ResearchBot: 任务已完成')

  const unhydratedAgentRelay = makeMsg({
    role: 'user',
    text: "[Message from agent 'Reviewer']: 通过校验"
  })
  expect(previewText(unhydratedAgentRelay)).toBe('Reviewer: 通过校验')

  const regularUser = makeMsg({ role: 'user', text: '普通用户消息' })
  expect(previewText(regularUser)).not.toContain('Bot')
  expect(previewText(regularUser)).toContain('普通用户消息')

  const BotItemRaw = (BotListItem as unknown as { type: (p: any) => Element }).type
  const botWithRelayPreview = makeBot({
    activeSessionId: 's1',
    hermesPreview: {
      sessionId: 's1',
      text: '远程摘要',
      createdAt: 200,
      botAuthor: { name: '**Markdown** `Helper`', handle: 'helper', isBot: true }
    }
  })
  const ui = fixture(() => BotItemRaw({
    bot: botWithRelayPreview,
    status: 'online',
    motion: 'idle',
    last: hydratedRelay,
    typing: false,
    selected: false,
    onSelect: vi.fn()
  }))
  const tree = ui.render()
  const md = control(tree, el => typeof el.props.text === 'string' && el.props.text.includes('远程摘要'))
  // botAuthor.name must stay in a plain React text span and never enter MarkdownPreview
  expect(md.text).toBe('远程摘要')
  expect(text(tree)).toContain('**Markdown** `Helper`: ')
  expect(text(tree)).not.toContain('You:')

  const uiLocal = fixture(() => BotItemRaw({
    bot: makeBot({ activeSessionId: 's1' }),
    status: 'online',
    motion: 'idle',
    last: hydratedRelay,
    typing: false,
    selected: false,
    onSelect: vi.fn()
  }))
  const localTree = uiLocal.render()
  expect(text(localTree)).toContain('Planner: 请查收日报')
  expect(text(localTree)).not.toContain('You:')

  const baseProps = {
    bot: botWithRelayPreview,
    status: 'online' as const,
    motion: 'idle' as const,
    last: hydratedRelay,
    typing: false,
    selected: false,
    onSelect: actions.selectBot
  }
  expect(areBotListItemPropsEqual(baseProps, { ...baseProps })).toBe(true)
  expect(areBotListItemPropsEqual(baseProps, {
    ...baseProps,
    bot: {
      ...botWithRelayPreview,
      hermesPreview: {
        ...botWithRelayPreview.hermesPreview!,
        botAuthor: { name: 'OtherBot', handle: 'other', isBot: true }
      }
    }
  })).toBe(false)
  expect(sameLastPreview(baseProps, {
    ...baseProps,
    last: { ...hydratedRelay, botAuthor: { name: 'Planner', handle: 'planner-v2', isBot: true } }
  })).toBe(false)
  expect(sameLastPreview(baseProps, {
    ...baseProps,
    last: makeMsg({ role: 'user', text: '请查收日报' })
  })).toBe(false)

  // Selecting a bot whose remote preview is newer than its stale local transcript must NOT flash back to old text.
  const botBehindRemote = makeBot({
    activeSessionId: 's1',
    hermesPreview: {
      sessionId: 's1',
      text: '最新远程回复',
      createdAt: 500
    }
  })
  const staleLocal = makeMsg({ role: 'bot', text: '旧本地消息', createdAt: 100 })
  const uiSelectedLagging = fixture(() => BotItemRaw({
    bot: botBehindRemote,
    status: 'online',
    motion: 'idle',
    last: staleLocal,
    typing: false,
    selected: true,
    onSelect: vi.fn()
  }))
  const laggingTree = uiSelectedLagging.render()
  expect(control(laggingTree, el => typeof el.props.text === 'string' && el.props.text.includes('最新远程回复')).text)
    .toBe('最新远程回复')
  expect(text(laggingTree)).not.toContain('旧本地消息')

  // Once the local transcript catches up (createdAt >= remote.createdAt), selected bot renders local last (with "You:" for user).
  const caughtUpUser = makeMsg({ role: 'user', text: '最新用户消息', createdAt: 500 })
  const uiSelectedCaughtUp = fixture(() => BotItemRaw({
    bot: botBehindRemote,
    status: 'online',
    motion: 'idle',
    last: caughtUpUser,
    typing: false,
    selected: true,
    onSelect: vi.fn()
  }))
  const caughtUpTree = uiSelectedCaughtUp.render()
  expect(text(caughtUpTree)).toContain('最新用户消息')
  expect(elements(caughtUpTree).some(el => typeof el.props.text === 'string' && el.props.text.includes('最新远程回复'))).toBe(false)
})

it('handles countEmptySessions == 0 inline vs > 0 with Cancel-focused confirmation Dialog', async () => {
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'listSessions') return { ok: true, data: [{ id: 's1', title: 'Session 1' }] }
    if (op === 'countEmptySessions') return { ok: true, data: { supported: true, count: 0 } }
    return { ok: true, data: true }
  })

  const ui = mountSessions(true)
  let tree = await ui.load()
  button(tree, '清理空会话').onClick()
  await flush()
  tree = ui.render()

  expect(text(tree)).toContain('暂无可清理的空会话')
  expect(elements(tree).some(el => el.type === Dialog && el.props.open)).toBe(false)

  let countCall = 0
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'listSessions') return { ok: true, data: [{ id: 's1', title: 'Session 1' }] }
    if (op === 'countEmptySessions') {
      countCall += 1
      return { ok: true, data: { supported: true, count: countCall === 1 ? 3 : 0 } }
    }
    if (op === 'deleteEmptySessions') return { ok: true, data: { supported: true, ok: true, deleted: 3 } }
    return { ok: true, data: true }
  })

  button(tree, '清理空会话').onClick()
  await flush()
  tree = ui.render()

  const dlg = control(tree, el => el.type === Dialog && el.props.open)
  expect(dlg.title).toBe('清理空会话？')
  expect(text(dlg.children)).toContain('3')
  // Default focus on Cancel button
  const cancelBtn = button(dlg.footer, '取消')
  expect(cancelBtn.ref).toBeDefined()
  const preventDefault = vi.fn()
  const focusSpy = vi.fn()
  cancelBtn.ref.current = { focus: focusSpy }
  dlg.onOpenAutoFocus({ preventDefault })
  expect(preventDefault).toHaveBeenCalledOnce()
  expect(focusSpy).toHaveBeenCalledOnce()

  // Confirm deleteEmptySessions
  const confirmButtons = elements(dlg.footer).filter(el => el.props.variant === 'danger')
  confirmButtons[0]!.props.onClick()
  await flush()
  await vi.runOnlyPendingTimersAsync()
  await flush()
  tree = ui.render()

  expect(text(tree)).toContain('已清理 3 个空会话')
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'deleteEmptySessions')).toHaveLength(1)
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'countEmptySessions').length).toBeGreaterThanOrEqual(2)
  ui.unmount()
})

it.each(['deleteSession', 'deleteEmptySessions'])('reports a rejected %s without clearing local data', async op => {
  hermes.rpc.mockImplementation(async req => {
    if (req.mainOnly) return { ok: true, data: [] }
    if (req.op === 'listSessions') return { ok: true, data: [{ id: 's1', title: 'Session 1' }] }
    if (req.op === 'countEmptySessions') return { ok: true, data: { supported: true, count: 1 } }
    if (req.op === op) return { ok: true, data: { supported: true, ok: false, deleted: 0 } }
    throw new Error(req.op)
  })
  const ui = mountSessions()
  const tree = await ui.load()
  if (op === 'deleteSession') control(tree, el => el.props.danger).onSelect()
  else button(tree, '清理空会话').onClick()
  await flush()
  const dlg = control(ui.render(), el => el.type === Dialog && el.props.open)
  button(dlg.footer, op === 'deleteSession' ? '删除会话' : '清理空会话').onClick()
  await flush()
  expect(text(ui.render())).toContain('网关未确认')
  expect(text(ui.render())).not.toContain('已清理')
  expect(actions.finishHermesSessionDeletion).not.toHaveBeenCalled()
  expect(actions.clearHermesSessionCache).not.toHaveBeenCalled()
  ui.unmount()
})

it('protects the root ID in a body-only search hit after discovering the compressed main session', async () => {
  hermes.rpc.mockImplementation(async ({ op }) => op === 'searchSessions'
    ? { ok: true, data: [{ id: 'root', preview: 'needle' }] }
    : { ok: true, data: [{ id: 'tip', rootId: 'root', title: 'Bot Chat' }] })
  const ui = mountSessions()
  control(await ui.load(), el => el.props.type === 'search').onChange({ target: { value: 'needle' } })
  const tree = await ui.load()
  expect(control(tree, el => el.props.danger).disabled).toBe(true)
  button(tree, '批量选择').onClick()
  expect(control(ui.render(), el => el.props.type === 'checkbox')).toMatchObject({ disabled: true, title: '主对话受保护，不可删除' })
  ui.unmount()
})

it('reaches the next page after a hidden list page and duplicate search hits', async () => {
  const repeated = Array.from({ length: 30 }, () => ({ id: 'same', title: 'Repeat' }))
  hermes.rpc.mockImplementation(async ({ op, mainOnly, limit, offset, withPageInfo }) => {
    if (mainOnly) return { ok: true, data: [] }
    expect(withPageInfo).toBe(true)
    if (op === 'searchSessions') {
      const rows = limit === 30 ? repeated : [...repeated, { id: 'hit', title: 'Another hit' }]
      return { ok: true, data: { rows, rawCount: rows.length } }
    }
    return { ok: true, data: offset === 0 ? { rows: [], rawCount: 30 }
      : { rows: [{ id: 's31', title: 'Session 31' }], rawCount: 1 } }
  })
  const ui = mountSessions()
  button(await ui.load(), '继续加载').onClick()
  const tree = await ui.load()
  expect(text(tree)).toContain('Session 31')
  control(tree, el => el.props.type === 'search').onChange({ target: { value: 'query' } })
  const hits = await ui.load()
  expect(elements(hits).filter(el => el.type === 'li')).toHaveLength(1)
  button(hits, '继续加载').onClick()
  expect(text(await ui.load())).toContain('Another hit')
  expect(text(ui.render())).not.toContain('继续加载')
  ui.unmount()
})

it('preserves skippedActive rows and skips cache cleanup for running sessions during bulkDeleteSessions', async () => {
  bots = [makeBot({ activeSessionId: 's-running' })]
  typingState = { bot: true }
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [{ id: 's-main', title: 'Bot Chat' }] }
    if (op === 'listSessions') {
      return {
        ok: true,
        data: [
          { id: 's-main', title: 'Bot Chat' },
          { id: 's-running', title: 'Running' },
          { id: 's-1', title: 'Idle 1' },
          { id: 's-2', title: 'Idle 2' },
          { id: 's-gateway-active', title: 'Gateway Active' }
        ]
      }
    }
    if (op === 'bulkDeleteSessions') {
      return {
        ok: true,
        data: { supported: true, ok: true, deleted: 2, skippedActive: ['s-gateway-active'] }
      }
    }
    return { ok: true, data: true }
  })

  const ui = mountSessions(true)
  let tree = await ui.load()

  button(tree, '批量选择').onClick()
  tree = ui.render()

  const checkboxes = elements(tree).filter(el => el.type === 'input' && el.props.type === 'checkbox')
  expect(checkboxes).toHaveLength(5)
  // Protected main and locally running sessions are disabled with explanation
  expect(checkboxes[0]!.props.disabled).toBe(true)
  expect(checkboxes[0]!.props.title).toContain('主对话受保护')
  expect(checkboxes[1]!.props.disabled).toBe(true)
  expect(checkboxes[1]!.props.title).toContain('正在运行中')
  expect(checkboxes[2]!.props.disabled).toBe(false)

  // Select all deletable (s-1, s-2, s-gateway-active)
  button(tree, '全选可删项').onClick()
  tree = ui.render()
  expect(text(tree)).toContain(`已选 3/${MAX_BULK_DELETE_SESSIONS}`)

  button(tree, '删除所选 (3)').onClick()
  tree = ui.render()
  const dlg = control(tree, el => el.type === Dialog && el.props.open)
  expect(dlg.title).toBe('删除所选会话？')

  // Simulate cache cleanup when delete completes (only s-1 and s-2, not s-gateway-active)
  actions.clearHermesSessionCache.mockImplementation((accountId: string, sessionId: string) => {
    const next = new Set(deletedMap.get(accountId))
    next.add(sessionId)
    deletedMap.set(accountId, next)
  })

  button(dlg.footer, '确认删除').onClick()
  await flush()
  await vi.runOnlyPendingTimersAsync()
  await flush()
  tree = ui.render()

  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'bulkDeleteSessions',
    ids: ['s-1', 's-2', 's-gateway-active']
  })
  expect(actions.clearHermesSessionCache).toHaveBeenCalledTimes(2)
  expect(actions.clearHermesSessionCache).toHaveBeenCalledWith('acc-1', 's-1')
  expect(actions.clearHermesSessionCache).toHaveBeenCalledWith('acc-1', 's-2')
  expect(actions.clearHermesSessionCache).not.toHaveBeenCalledWith('acc-1', 's-gateway-active')

  expect(text(tree)).toContain('已删除 2 个会话；另有 1 个正在运行中的活动会话已跳过')
  const remainingKeys = elements(tree).filter(el => el.type === 'li').map(el => el.key)
  expect(remainingKeys).toContain('s-gateway-active')
  expect(remainingKeys).not.toContain('s-1')
  expect(remainingKeys).not.toContain('s-2')
  ui.unmount()
})

it('shows partial profile errors without hiding loaded sessions and falls back cleanly on 404', async () => {
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'listSessions') return { ok: true, data: [{ id: 'single-1', title: 'Single Session' }] }
    if (op === 'getSidebarSessions') {
      return {
        ok: true,
        data: {
          supported: true,
          recents: {
            sessions: [
              {
                id: 'r1',
                title: 'Recent Alpha',
                profile: 'alpha',
                preview: 'Message from 🤖 RelayBot (@relay): 聚合预览'
              }
            ]
          },
          cron: {
            sessions: [{ id: 'c1', title: 'Nightly Cron', profile: 'ops' }]
          },
          messaging: {
            sessions: [{ id: 'm1', title: 'Slack Bridge', profile: 'slack' }]
          },
          errors: [{ profile: 'broken-prof', message: 'timeout' }],
          profilesFailed: ['broken-prof']
        }
      }
    }
    return { ok: true, data: true }
  })

  const ui = mountSessions(true)
  let tree = await ui.load()
  button(tree, '全部 Profile').onClick()
  tree = await ui.load()

  const renderedText = text(tree)
  expect(renderedText).toContain('部分 Profile 读取失败，已保留已加载条目')
  expect(renderedText).toContain('最近对话')
  expect(renderedText).toContain('定时任务')
  expect(renderedText).toContain('消息渠道')
  expect(renderedText).toContain('Recent Alpha')
  expect(renderedText).toContain('RelayBot: 聚合预览')
  expect(renderedText).not.toContain('Message from 🤖')
  expect(renderedText).toContain('Nightly Cron')
  expect(renderedText).toContain('Slack Bridge')
  expect(renderedText).toContain('alpha')
  expect(renderedText).toContain('ops')
  expect(renderedText).toContain('slack')
  expect(actions.applySidebarSessionsSnapshot).toHaveBeenCalledOnce()
  ui.unmount()

  // Now verify 404 fallback hides toggle without red alert
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'listSessions') return { ok: true, data: [{ id: 'single-1', title: 'Single Session' }] }
    if (op === 'getSidebarSessions') return { ok: false, status: 404, message: 'Not Found' }
    return { ok: true, data: true }
  })

  const fallbackUi = mountSessions(true)
  let fallbackTree = await fallbackUi.load()
  button(fallbackTree, '全部 Profile').onClick()
  fallbackTree = await fallbackUi.load()

  expect(text(fallbackTree)).not.toContain('全部 Profile')
  expect(text(fallbackTree)).toContain('Single Session')
  expect(elements(fallbackTree).some(el => el.props.role === 'alert')).toBe(false)
  fallbackUi.unmount()
})

it('branches directly from the selected row, even when it is not the active session', async () => {
  bots = [makeBot({ activeSessionId: 's1' })]
  actions.branchHermesSession.mockResolvedValue({ sessionId: 's-branch' })
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'listSessions') {
      return { ok: true, data: [{ id: 's1', title: 'Active' }, { id: 's2', title: 'Inactive' }] }
    }
    return { ok: true, data: true }
  })

  const ui = mountSessions(true)
  const tree = await ui.load()
  const row2 = elements(tree).find(el => el.type === 'li' && el.key === 's2')!
  const branchItem = control(row2, el => Boolean(el.props.onSelect) && text(el.props.children).includes('从会话分支'))
  branchItem.onSelect()
  await flush()

  expect(actions.switchHermesSession).not.toHaveBeenCalled()
  expect(actions.branchHermesSession).toHaveBeenCalledExactlyOnceWith('bot', {
    source: { accountId: 'acc-1', sessionId: 's2' }
  })
  expect(text(ui.render())).toContain('已从会话创建分支')
  ui.unmount()
})

it('prefers storedSessionId in branchRow fallback, isolates cross-gateway profiles, supports Enter in all-profile search, guards snapshot on account state, and reacts to gatewayTurns', async () => {
  // 1. branchRow fallback prefers storedSessionId over sessionId
  actions.branchHermesSession = undefined as any
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'listSessions') return { ok: true, data: [{ id: 's1', title: 'Base' }] }
    if (op === 'branchStoredSession') {
      return { ok: true, data: { sessionId: 'alias-id', storedSessionId: 'stored-99' } }
    }
    return { ok: true, data: true }
  })
  const branchUi = mountSessions(true)
  let tree = await branchUi.load()
  const row1 = elements(tree).find(el => el.type === 'li' && el.key === 's1')!
  control(row1, el => Boolean(el.props.onSelect) && text(el.props.children).includes('从会话分支')).onSelect()
  await flush()
  expect(actions.switchHermesSession).toHaveBeenCalledWith('bot', 'stored-99')
  branchUi.unmount()

  // 2. Reactive gatewayTurns updates bulk-select checkbox disabled state immediately
  const reactiveUi = mountSessions(true)
  tree = await reactiveUi.load()
  button(tree, '批量选择').onClick()
  tree = reactiveUi.render()
  expect(elements(tree).find(el => el.type === 'input' && el.props.type === 'checkbox')!.props.disabled).toBe(false)
  setMockGatewayTurns({ [hermesModelTargetKey('acc-1', 's1')]: 'working' })
  tree = reactiveUi.render()
  expect(elements(tree).find(el => el.type === 'input' && el.props.type === 'checkbox')!.props.disabled).toBe(true)
  reactiveUi.unmount()

  // 3. Cross-gateway profile isolation + all-profile search Enter/Arrow + mid-flight account gate
  bots = [
    makeBot({
      id: 'bot',
      activeAccountId: 'acc-1',
      hermesFace: { profile: 'default', group: 'gw-a', shape: 'round', color: 'blue', animated: false, title: 'Default' }
    }),
    makeBot({
      id: 'bot-foreign',
      activeAccountId: 'acc-foreign',
      hermesFace: { profile: 'research', group: 'gw-b', shape: 'round', color: 'green', animated: false, title: 'Foreign Research' }
    })
  ]
  let resolveSidebar!: (val: unknown) => void
  const sidebarPromise = new Promise(resolve => { resolveSidebar = resolve })
  hermes.rpc.mockImplementation(({ op, mainOnly }) => {
    if (mainOnly) return Promise.resolve({ ok: true, data: [] })
    if (op === 'listSessions') return Promise.resolve({ ok: true, data: [{ id: 'cur-1', title: 'Hidden Current' }] })
    if (op === 'getSidebarSessions') return sidebarPromise
    return Promise.resolve({ ok: true, data: true })
  })

  const scopeUi = mountSessions(true)
  tree = await scopeUi.load()
  button(tree, '全部 Profile').onClick()
  tree = scopeUi.render()

  // Account disconnects mid-flight before getSidebarSessions resolves -> snapshot must NOT be applied
  accounts['acc-1'] = { ...accounts['acc-1']!, connectionGate: 'network-lost' }
  resolveSidebar({
    ok: true,
    data: {
      supported: true,
      recents: {
        sessions: [
          { id: 'all-research', title: 'Research Thread', profile: 'research' },
          { id: 'all-default', title: 'Default Thread', profile: 'default' }
        ]
      },
      cron: { sessions: [] },
      messaging: { sessions: [] },
      errors: []
    }
  })
  await flush()
  tree = scopeUi.render()
  expect(actions.applySidebarSessionsSnapshot).not.toHaveBeenCalled()

  // Click foreign research row: must NOT jump to gw-b bot
  const foreignRowBtn = control(
    elements(tree).find(el => el.type === 'li' && text(el).includes('Research Thread'))!,
    el => el.type === 'button' && Boolean(el.props.onPointerMove)
  )
  foreignRowBtn.onClick({ currentTarget: { blur: vi.fn() } })
  expect(actions.selectBot).not.toHaveBeenCalled()
  expect(actions.switchHermesSession).toHaveBeenCalledTimes(1)
  expect(text(scopeUi.render())).toContain('Profile「research」尚未在桌面端创建对应 Bot')

  // Now search in all-profile mode and press ArrowDown + Enter -> opens visible all-profile row, not hidden current row
  const searchBox = control(scopeUi.render(), el => el.props.type === 'search')
  searchBox.onChange({ target: { value: 'Default' } })
  tree = scopeUi.render()
  const keyEvt = (key: string) => ({ key, nativeEvent: {}, currentTarget: { blur: vi.fn() }, preventDefault: vi.fn(), stopPropagation: vi.fn() })
  control(tree, el => el.props.type === 'search').onKeyDown(keyEvt('ArrowDown'))
  tree = scopeUi.render()
  control(tree, el => el.props.type === 'search').onKeyDown(keyEvt('Enter'))
  expect(actions.switchHermesSession).toHaveBeenLastCalledWith('bot', 'all-default')
  scopeUi.unmount()
})

async function mountSharedSessionIds(variant?: 'main' | 'aliases' | 'missingProfile' | 'sidebarMain' | 'pageMain' | 'foreignMain') {
  const profileBot = (id: string, activeAccountId: string, profile: string, group = 'gw') => makeBot({
    id, activeAccountId, accountIds: [activeAccountId],
    hermesFace: { profile, group, shape: 'round', color: 'blue', animated: false, title: profile }
  })
  const current = variant === 'missingProfile' ? 'science' : 'default'
  const other = variant === 'missingProfile' ? 'default' : 'math'
  bots = [profileBot('bot', 'acc-1', current), profileBot('wrong', 'acc-3', other, 'other'),
    profileBot('math', 'acc-2', other)]
  const local = { id: 'same', profile: current, title: 'Local' }
  const foreign = { id: 'same', profile: variant === 'missingProfile' ? undefined : other,
    title: variant === 'main' ? null : 'Foreign', pinned: true }
  const primary = { ...local, title: 'Bot Chat' }
  const mainRows = variant === 'main' ? [primary] : []
  const page = variant === 'pageMain' ? [local, primary] : [local]
  const extra = variant === 'sidebarMain' ? [primary] : variant === 'foreignMain' ? [{ ...primary, profile: other }] : []
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => op === 'getSidebarSessions' ? { ok: true, data: {
    supported: true, errors: [],
    recents: { sessions: variant === 'aliases' ? [local, { ...local }, foreign] : [local, foreign, ...extra] },
    cron: { sessions: [{ ...foreign, source: 'cron' }] },
    messaging: { sessions: [{ ...local, source: 'telegram' }, { id: 'last', title: 'Last', profile: 'default' }] }
  } } : { ok: true, data: mainOnly ? mainRows : page })
  const ui = mountSessions()
  button(await ui.load(), '全部 Profile').onClick()
  await ui.load()
  const rows = () => elements(ui.render()).filter(el => el.type === 'li')
  const key = (key: string) => control(ui.render(), el => el.props.type === 'search').onKeyDown({
    key, nativeEvent: {}, currentTarget: { blur: vi.fn() }, preventDefault: vi.fn()
  })
  return { ...ui, key, rows }
}

it('navigates distinct profiles and repeated groups one displayed row at a time', async () => {
  const ui = await mountSharedSessionIds()
  for (const [index, bot, id] of [[0, 'bot', 'same'], [1, 'math', 'same'], [2, 'math', 'same'],
    [3, 'bot', 'same'], [4, 'bot', 'last']] as const) {
    ui.key('ArrowDown')
    const rows = ui.rows()
    expect(rows.flatMap((el, i) => el.props.className.split(' ').includes('bg-hover') ? [i] : [])).toEqual([index])
    ui.key('Enter')
    expect(actions.switchHermesSession).toHaveBeenLastCalledWith(bot, id)
  }
  ui.unmount()
})

it('can move past two aliases resolved to the same ID in a single group', async () => {
  const ui = await mountSharedSessionIds('aliases')
  ui.key('ArrowDown')
  ui.key('ArrowDown')
  ui.key('ArrowDown')
  ui.key('Enter')
  expect(actions.switchHermesSession).toHaveBeenCalledWith('math', 'same')
  ui.unmount()
})

it('uses the default profile for unlabelled sidebar rows even while viewing another profile', async () => {
  const ui = await mountSharedSessionIds('missingProfile')
  deletedMap.set('acc-1', new Set(['same']))
  ui.key('ArrowDown')
  ui.key('Enter')
  expect(actions.switchHermesSession).toHaveBeenCalledWith('math', 'same')
  ui.unmount()
})

it('filters only deletions belonging to the matching profile on this gateway', async () => {
  const ui = await mountSharedSessionIds()
  const labels = () => ui.rows().map(row => text(row).match(/Local|Foreign|Last/)?.[0])
  deletedMap.set('acc-3', new Set(['same']))
  expect(labels()).toEqual(['Local', 'Foreign', 'Foreign', 'Local', 'Last'])
  deletedMap.set('acc-1', new Set(['same']))
  expect(labels()).toEqual(['Foreign', 'Foreign', 'Last'])
  deletedMap.delete('acc-1')
  deletedMap.set('acc-2', new Set(['same']))
  expect(labels()).toEqual(['Local', 'Local', 'Last'])
  ui.unmount()
})

it('edits only the pointed occurrence and applies the change only to that profile across groups', async () => {
  const ui = await mountSharedSessionIds()
  control(ui.rows()[3], el => el.props.onSelect && text(el.props.children).trim() === '重命名').onSelect()
  const editors = () => ui.rows().map(row => elements(row).find(el => el.props.label === '会话名称'))
  expect(editors().map(Boolean)).toEqual([false, false, false, true, false])
  hermes.rpc.mockResolvedValueOnce({ ok: false, message: 'Test rejection' })
  editors()[3]!.props.onCommit('Updated')
  editors()[3]!.props.onDone()
  expect(ui.rows().map(row => text(row).includes('Updated'))).toEqual([true, false, false, true, false])
  await flush()
  expect(ui.rows().map(row => text(row).includes('Local'))).toEqual([true, false, false, true, false])
  expect(hermes.rpc).toHaveBeenLastCalledWith({ op: 'updateSession', accountId: 'acc-1', sessionId: 'same', title: 'Updated' })
  ui.unmount()
})

it('shares one selection across groups without checking another profile with the same ID', async () => {
  const ui = await mountSharedSessionIds()
  button(ui.render(), '批量选择').onClick()
  const boxes = () => ui.rows().map(row => control(row, el => el.props.type === 'checkbox'))
  boxes()[0]!.onChange()
  expect(boxes().map(box => box.checked)).toEqual([true, false, false, true, false])
  expect(boxes().map(box => box.disabled)).toEqual([false, true, true, false, false])
  expect(text(ui.render())).toContain('已选 1/')
  ui.unmount()
})

it('leaves an existing pin on a sibling profile intact when a local pin fails', async () => {
  const ui = await mountSharedSessionIds()
  const pins = () => ui.rows().map(row => elements(row).some(el => el.props['aria-label'] === '已置顶'))
  hermes.rpc.mockResolvedValueOnce({ ok: false, message: 'Test rejection' })
  control(ui.rows()[0], el => el.props.onSelect && text(el.props.children).trim() === '置顶').onSelect()
  expect(pins()).toEqual([true, true, true, true, false])
  await flush()
  expect(pins()).toEqual([false, true, true, false, false])
  ui.unmount()
})

it('does not inherit the main session label from another profile', async () => {
  const ui = await mountSharedSessionIds('main')
  expect(text(ui.rows()[1])).not.toContain('Bot Chat')
  ui.unmount()
})

it.each(['current', 'all'])('uses Enter for eligible checkboxes only in %s bulk selection', async scope => {
  const ui = await mountSharedSessionIds()
  if (scope === 'current') {
    button(ui.render(), '当前会话配置').onClick()
    await ui.load()
  }
  button(ui.render(), '批量选择').onClick()
  ui.key('ArrowDown')
  ui.key('Enter')
  expect(text(ui.render())).toContain('已选 1/')
  if (scope === 'all') {
    ui.key('ArrowDown')
    ui.key('Enter')
    expect(text(ui.render())).toContain('已选 1/')
  }
  setMockGatewayTurns({ [hermesModelTargetKey('acc-1', 'same')]: 'working' })
  if (scope === 'all') ui.key('ArrowUp')
  ui.key('Enter')
  expect(text(ui.render())).toContain('已选 0/')
  expect(actions.selectBot).not.toHaveBeenCalled()
  expect(actions.switchHermesSession).not.toHaveBeenCalled()
  ui.unmount()
})

it.each(['main', 'sidebarMain', 'pageMain'] as const)('protects named aliases after filtering out the main row (%s)', async variant => {
  const ui = await mountSharedSessionIds(variant)
  if (variant !== 'sidebarMain') {
    button(ui.render(), '当前会话配置').onClick()
    await ui.load()
  }
  control(ui.render(), el => el.props.type === 'search').onChange({ target: { value: 'Local' } })
  await ui.load()
  expect(ui.rows()).toHaveLength(variant === 'sidebarMain' ? 2 : 1)
  for (const row of ui.rows()) {
    expect(text(row)).toContain('Local')
    for (const label of ['重命名', '置顶', '归档']) {
      expect(control(row, el => el.props.onSelect && text(el.props.children).trim() === label).disabled).toBe(true)
    }
    expect(control(row, el => el.props.danger).disabled).toBe(true)
  }
  button(ui.render(), '批量选择').onClick()
  ui.key('Enter')
  expect(actions.switchHermesSession).not.toHaveBeenCalled()
  for (const row of ui.rows()) {
    expect(control(row, el => el.props.type === 'checkbox')).toMatchObject({ checked: false, disabled: true })
  }
  expect(button(ui.render(), '全选可删项').disabled).toBe(true)
  ui.unmount()
})

it('does not protect a local session just because a sibling profile has a same-ID Bot Chat', async () => {
  const ui = await mountSharedSessionIds('foreignMain')
  button(ui.render(), '批量选择').onClick()
  ui.key('ArrowDown')
  ui.key('Enter')
  expect(control(ui.rows()[0], el => el.props.type === 'checkbox')).toMatchObject({ checked: true, disabled: false })
  ui.unmount()
})

it.each(['rename', 'delete'])('rechecks an open %s action when main-session discovery finishes', async action => {
  const local = { id: 'same', title: 'Local' }
  let resolve!: (result: unknown) => void
  const pending = new Promise(done => { resolve = done })
  hermes.rpc.mockImplementation(({ mainOnly }) => mainOnly ? pending : Promise.resolve({ ok: true, data: [local] }))
  const ui = mountSessions()
  const tree = await ui.load()
  control(tree, el => action === 'rename'
    ? el.props.onSelect && text(el.props.children).trim() === '重命名'
    : el.props.danger).onSelect()
  if (action === 'rename') expect(control(ui.render(), el => el.props.label === '会话名称').value).toBe('Local')
  else expect(button(ui.render(), '删除会话').disabled).toBe(false)
  resolve({ ok: true, data: [{ ...local, title: 'Bot Chat' }] })
  await flush()
  if (action === 'rename') {
    const updatedTree = ui.render()
    expect(elements(updatedTree).some(el => el.props.label === '会话名称')).toBe(false)
    const menuContent = control(updatedTree, el => typeof el.props.onCloseAutoFocus === 'function')
    const preventDefault = vi.fn()
    menuContent.onCloseAutoFocus({ preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
  } else {
    expect(button(ui.render(), '删除会话').disabled).toBe(true)
  }
  expect(hermes.rpc.mock.calls.map(([req]) => req.op)).toEqual(['listSessions', 'listSessions'])
  ui.unmount()
})

function sessionReply() {
  let resolve!: (response: unknown) => void
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

const sessionRows = (tree: React.ReactNode) => elements(tree).filter(el => el.type === 'li')
const sessionMenuItem = (tree: React.ReactNode, name: string) =>
  control(tree, el => el.props.onSelect && text(el.props.children).trim() === name)

it.each([
  { flags: {}, title: 'needle', archived: true, pinned: true },
  { flags: {}, title: 'Body hit', archived: true, pinned: true },
  { flags: { pinned: false }, title: 'needle', archived: true, pinned: false },
  { flags: { archived: false }, title: 'needle', archived: false, pinned: true }
])('uses known flags only for fields omitted from a search hit ($title, $flags)', async ({ flags, title, archived, pinned }) => {
  const row = { id: 'same', title }
  let first = true
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'searchSessions') return { ok: true, data: [{ ...row, ...flags, preview: 'Found >>>needle<<<' }] }
    if (!first) return { ok: false, message: 'Refresh failed' }
    first = false
    return { ok: true, data: [{ ...row, archived: true, pinned: true }] }
  })
  const ui = mountSessions()
  button(await ui.load(), '只看归档').onClick()
  expect(sessionRows(ui.render())).toHaveLength(1)
  control(ui.render(), el => el.props.type === 'search').onChange({ target: { value: 'needle' } })
  const tree = await ui.load()
  expect(sessionRows(tree)).toHaveLength(archived ? 1 : 0)
  button(tree, '只看归档').onClick()
  const verify = (tree: Element) => {
    const rows = sessionRows(tree)
    expect(rows).toHaveLength(1)
    expect(sessionMenuItem(rows[0], archived ? '取消归档' : '归档').disabled).toBe(false)
    expect(sessionMenuItem(rows[0], pinned ? '取消置顶' : '置顶').disabled).toBe(false)
  }
  verify(ui.render())
  expect(control(ui.render(), el => el.type === 'mark').children).toBe('needle')
  control(ui.render(), el => el.props.label === '清除会话搜索').onClick()
  const fallback = await ui.load()
  expect(text(fallback)).toContain('重试此页')
  verify(fallback)
  ui.unmount()
})

it.each(['confirmed', 'rejected', 'negative receipt'])('resolves a rename against the latest list during a search (%s)', async result => {
  const read = sessionReply()
  const write = sessionReply()
  const row = { id: 's1', title: 'Old' }
  let first = true
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly || op === 'searchSessions') return { ok: true, data: [] }
    if (op === 'updateSession') return write.promise
    if (!first) return read.promise
    first = false
    return { ok: true, data: [row] }
  })
  const ui = mountSessions()
  control(await ui.load(), el => el.type === RefreshButton).onClick()
  sessionMenuItem(await ui.load(), '重命名').onSelect()
  const edit = control(ui.render(), el => el.props.label === '会话名称')
  edit.onCommit('New')
  edit.onDone()
  expect(hermes.rpc).toHaveBeenLastCalledWith({ op: 'updateSession', accountId: 'acc-1', sessionId: 's1', title: 'New' })
  read.resolve({ ok: true, data: [{ ...row, title: 'Old refreshed', pinned: true }] })
  await flush()
  expect(text(sessionRows(ui.render()))).toContain('New')
  expect(sessionMenuItem(ui.render(), '取消置顶').disabled).toBe(false)
  control(ui.render(), el => el.props.type === 'search').onChange({ target: { value: 'Old' } })
  ui.render()
  write.resolve(result === 'rejected' ? { ok: false, message: 'Rename failed' } : { ok: true, data: { ok: result === 'confirmed' } })
  await flush()
  const tree = await ui.load()
  expect(hermes.rpc).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'searchSessions', query: 'Old' }))
  if (result === 'confirmed') {
    expect(sessionRows(tree)).toHaveLength(0)
    control(tree, el => el.props.type === 'search').onChange({ target: { value: 'New' } })
    expect(text(sessionRows(await ui.load()))).toContain('New')
  } else {
    expect(text(tree)).toContain(result === 'rejected' ? 'Rename failed' : '网关未确认更新会话')
    expect(text(sessionRows(tree))).toContain('Old refreshed')
  }
  expect(sessionMenuItem(ui.render(), '取消置顶').disabled).toBe(false)
  ui.unmount()
})

it.each(['before', 'after'])('retains a confirmed archive when a stale list finishes %s the receipt and revalidation fails', async order => {
  const read = sessionReply()
  const write = sessionReply()
  const row = { id: 's1', title: 'Local', archived: false }
  let count = 0
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'updateSession') return write.promise
    if (++count === 1) return { ok: true, data: [row] }
    if (count === 2) return read.promise
    return { ok: false, message: 'List unavailable' }
  })
  const ui = mountSessions()
  control(await ui.load(), el => el.type === RefreshButton).onClick()
  sessionMenuItem(await ui.load(), '归档').onSelect()
  const stale = { ok: true, data: [{ ...row, title: 'Old read' }] }
  if (order === 'before') read.resolve(stale)
  await flush()
  expect(text(sessionRows(ui.render()))).toContain('已归档')
  write.resolve({ ok: true, data: { archived: true } })
  await flush()
  if (order === 'after') read.resolve(stale)
  await flush()
  const tree = await ui.load()
  expect(text(tree)).toContain('重试此页')
  expect(text(sessionRows(tree))).toContain(order === 'before' ? 'Old read已归档' : 'Local已归档')
  expect(sessionMenuItem(tree, '取消归档').disabled).toBe(false)
  ui.unmount()
})

it.each([true, false])('keeps a pending pin in the correct profile across a scope change (success: %s)', async ok => {
  const write = sessionReply()
  bots = [makeBot({ hermesFace: { profile: 'science', group: 'gw', shape: 'round', color: 'blue', animated: false, title: 'science' } })]
  const local = { id: 'same', title: 'Local' }
  const foreign = { id: 'same', title: 'Foreign' }
  let reads = 0
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'updateSession') return write.promise
    if (op === 'listSessions') return { ok: true, data: [local] }
    if (++reads > 1) return { ok: false, message: 'Refresh failed' }
    return { ok: true, data: { supported: true, recents: { sessions: [
      { ...local, profile: 'science', pinned: false }, foreign
    ] }, messaging: { sessions: [{ ...local, profile: 'science' }] } } }
  })
  const ui = mountSessions()
  sessionMenuItem(await ui.load(), '置顶').onSelect()
  button(ui.render(), '全部 Profile').onClick()
  const pins = (tree: Element) => sessionRows(tree).map(row => elements(row).some(el => el.props['aria-label'] === '已置顶'))
  const tree = await ui.load()
  expect(pins(tree)).toEqual([true, false, true])
  expect(sessionMenuItem(sessionRows(tree)[1], '置顶').disabled).toBe(true)
  write.resolve(ok ? { ok: true, data: {} } : { ok: false, message: 'Pin failed' })
  await flush()
  const settled = await ui.load()
  expect(pins(settled)).toEqual([ok, false, ok])
  expect(text(settled)).toContain(ok ? 'Refresh failed' : 'Pin failed')
  button(settled, '当前会话配置').onClick()
  expect(pins(await ui.load())).toEqual([ok])
  ui.unmount()
})

it('keeps a search-only archive on a sparse readback, then respects an explicit server change', async () => {
  let archived: boolean | undefined
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'searchSessions') return { ok: true, data: [{ id: 's1', title: 'needle', archived }] }
    if (op === 'updateSession') return { ok: true, data: { archived: true } }
    return { ok: true, data: [] }
  })
  const ui = mountSessions()
  control(await ui.load(), el => el.props.type === 'search').onChange({ target: { value: 'needle' } })
  sessionMenuItem(await ui.load(), '归档').onSelect()
  await flush()
  const saved = await ui.load()
  expect(sessionMenuItem(saved, '取消归档').disabled).toBe(false)
  archived = false
  control(saved, el => el.type === RefreshButton).onClick()
  expect(sessionMenuItem(await ui.load(), '归档').disabled).toBe(false)
  ui.unmount()
})

it('isolates pending session changes and sparse hits by account and login', async () => {
  const write = sessionReply()
  const row = { id: 'same', title: 'needle' }
  let old = true
  hermes.rpc.mockImplementation(async ({ op, accountId, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'updateSession') return write.promise
    if (op === 'searchSessions') return { ok: true, data: [row] }
    return { ok: true, data: [{ ...row, archived: old && accountId === 'acc-1' }] }
  })
  const a = mountSessions()
  const pin = sessionMenuItem(await a.load(), '置顶').onSelect
  pin()
  const b = mountSessions(true, 'acc-2')
  control(await b.load(), el => el.props.type === 'search').onChange({ target: { value: 'needle' } })
  expect(sessionMenuItem(await b.load(), '归档').disabled).toBe(false)
  b.unmount()
  invalidateHermesLogin(['acc-1'])
  old = false
  const fresh = mountSessions()
  await fresh.load()
  write.resolve({ ok: true, data: { pinned: true } })
  await flush()
  pin()
  await flush()
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'updateSession')).toHaveLength(1)
  expect(sessionMenuItem(fresh.render(), '置顶').disabled).toBe(false)
  expect(sessionMenuItem(fresh.render(), '归档').disabled).toBe(false)
  fresh.unmount()
  a.unmount()
})

it.each(['escape', 'clear'])('restores all loaded pages during a failed refresh after search (%s)', async action => {
  const history = Array.from({ length: 32 }, (_, i) => ({ id: 's' + i, title: 'Row ' + i, archived: i >= 30 }))
  let phase: 'initial' | 'error' | 'retry' = 'initial'
  hermes.rpc.mockImplementation(async ({ op, offset, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [{ id: 'main', title: 'Bot Chat' }] }
    if (op === 'searchSessions') return { ok: true, data: [{ id: 'hit', title: 'Remote' }] }
    if (phase === 'error') return { ok: false, status: 404, message: 'List unavailable' }
    return { ok: true, data: phase === 'retry' ? [{ id: 'fresh' }] : history.slice(offset, offset + 30) }
  })
  const ui = mountSessions()
  const ids = () => elements(ui.render()).filter(el => el.type === 'li').map(el => el.key)
  const input = () => control(ui.render(), el => el.props.type === 'search')
  const key = (key: string) => input().onKeyDown({ key, nativeEvent: {}, preventDefault() {}, stopPropagation() {},
    currentTarget: { blur() {} } })
  button(await ui.load(), '继续加载').onClick()
  await ui.load()
  input().onChange({ target: { value: 'needle' } })
  await ui.load()
  expect(ids()).toEqual(['hit'])
  phase = 'error'
  deletedMap.set('acc-1', new Set(['s30']))
  if (action === 'escape') key('Escape')
  else control(ui.render(), el => el.props.label === '清除会话搜索').onClick()
  const cached = ['main', ...history.filter(row => row.id !== 's30').map(row => row.id)]
  expect(ids()).toEqual(cached)
  expect(text(await ui.load())).toContain('重试此页')
  expect(ids()).toEqual(cached)
  button(ui.render(), '只看归档').onClick()
  expect(ids()).toEqual(['s31'])
  key('ArrowUp')
  key('Enter')
  expect(actions.switchHermesSession).toHaveBeenCalledExactlyOnceWith('bot', 's31')
  button(ui.render(), '只看归档').onClick()
  phase = 'retry'
  button(ui.render(), '重试此页').onClick()
  await ui.load()
  expect(ids()).toEqual(['main', 'fresh'])
  expect(hermes.rpc.mock.lastCall?.[0]).toMatchObject({ op: 'listSessions', offset: 0 })
  ui.unmount()
})

it.each([404, 405, 501])('remembers successful empty list and search responses independently after %i', async status => {
  const unavailable = { ok: false, status, message: 'Temporarily unavailable' }
  let firstList = true
  hermes.rpc.mockImplementation(async ({ op, query, mainOnly }) => {
    if (mainOnly || query === 'empty') return { ok: true, data: [] }
    if (op === 'listSessions' && firstList) {
      firstList = false
      return { ok: true, data: [] }
    }
    return unavailable
  })
  const ui = mountSessions()
  const search = async (value: string) => {
    control(ui.render(), el => el.props.type === 'search').onChange({ target: { value } })
    return text(await ui.load())
  }
  await ui.load()
  expect(await search('first')).toContain('此网关不支持此会话接口')
  expect(await search('empty')).toContain('没有找到匹配的会话')
  expect(await search('next')).toContain('重试此页')
  expect(await search('')).toContain('重试此页')
  ui.unmount()

  const other = mountSessions(true, 'acc-2')
  expect(text(await other.load())).toContain('此网关不支持此会话接口')
  other.unmount()
})

it.each(['clear', 'replace'])('keeps a discovered main ID protected after a search change (%s)', async mode => {
  const alias = { id: 'same', title: 'Local alias' }
  let failing = false
  hermes.rpc.mockImplementation(async ({ mainOnly, op, query }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'searchSessions') {
      return { ok: true, data: query === 'discover' ? [{ ...alias, title: 'Bot Chat' }] : [] }
    }
    return failing ? { ok: false, status: 503, message: 'Unavailable' } : { ok: true, data: [alias] }
  })
  const ui = mountSessions()
  await ui.load()
  const search = async (value: string) => {
    control(ui.render(), el => el.props.type === 'search').onChange({ target: { value } })
    return ui.load()
  }
  expect(text(await search('discover'))).toContain('Bot Chat')
  if (mode === 'replace') await search('other')
  failing = true
  const tree = await search(mode === 'replace' ? 'alias' : '')
  expect(text(tree)).toContain('Local alias')
  expect(control(tree, el => el.props.danger).disabled).toBe(true)
  button(tree, '批量选择').onClick()
  expect(control(ui.render(), el => el.props.type === 'checkbox')).toMatchObject({ checked: false, disabled: true })
  ui.unmount()
})

it('treats default sidebar rows as local when a dashboard bot has no hermesFace', async () => {
  bots = [makeBot({ id: 'bot', activeAccountId: 'acc-1', activeSessionId: 's-active', hermesFace: undefined })]
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'listSessions') return { ok: true, data: [{ id: 's-active', title: 'Active' }] }
    if (op === 'getSidebarSessions') {
      return {
        ok: true,
        data: {
          supported: true,
          recents: {
            sessions: [
              { id: 'def-explicit', title: 'Explicit Default', profile: 'default' },
              { id: 'def-omitted', title: 'Omitted Default' },
              { id: 'foreign-row', title: 'Research Row', profile: 'research' }
            ]
          },
          cron: { sessions: [] },
          messaging: { sessions: [] },
          errors: []
        }
      }
    }
    return { ok: true, data: true }
  })

  const ui = mountSessions(true)
  let tree = await ui.load()
  button(tree, '全部 Profile').onClick()
  tree = await ui.load()

  const clickRow = (title: string) => {
    const li = elements(ui.render()).find(el => el.type === 'li' && text(el).includes(title))!
    control(li, el => el.type === 'button' && Boolean(el.props.onPointerMove))
      .onClick({ currentTarget: { blur: vi.fn() } })
  }

  clickRow('Explicit Default')
  expect(actions.switchHermesSession).toHaveBeenCalledWith('bot', 'def-explicit')
  expect(text(ui.render())).not.toContain('尚未在桌面端创建对应 Bot')

  clickRow('Omitted Default')
  expect(actions.switchHermesSession).toHaveBeenLastCalledWith('bot', 'def-omitted')
  expect(actions.switchHermesSession).toHaveBeenCalledTimes(2)
  expect(text(ui.render())).not.toContain('尚未在桌面端创建对应 Bot')

  clickRow('Research Row')
  expect(actions.switchHermesSession).toHaveBeenCalledTimes(2)
  expect(text(ui.render())).toContain('Profile「research」尚未在桌面端创建对应 Bot')
  ui.unmount()
})

it('resets page to 0 when switching back from all profiles to current scope', async () => {
  const history = Array.from({ length: 65 }, (_, i) => ({ id: `s-${i}`, title: `Row ${i}` }))
  const listOffsets: number[] = []
  hermes.rpc.mockImplementation(async ({ op, mainOnly, offset }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'listSessions') {
      listOffsets.push(offset)
      return { ok: true, data: history.slice(offset, offset + 30) }
    }
    if (op === 'getSidebarSessions') {
      return {
        ok: true,
        data: {
          supported: true,
          recents: { sessions: [{ id: 's-0', title: 'Row 0', profile: 'default' }] },
          cron: { sessions: [] },
          messaging: { sessions: [] },
          errors: []
        }
      }
    }
    return { ok: true, data: true }
  })

  const ui = mountSessions(true)
  let tree = await ui.load()
  button(tree, '继续加载').onClick()
  tree = await ui.load()
  expect(listOffsets).toEqual([0, 30])

  button(tree, '全部 Profile').onClick()
  tree = await ui.load()
  button(tree, '当前会话配置').onClick()
  tree = await ui.load()

  expect(listOffsets).toEqual([0, 30, 0])
  expect(elements(tree).filter(el => el.type === 'li')).toHaveLength(30)
  expect(text(tree)).toContain('继续加载')
  ui.unmount()
})

it('handles missing optional sidebar slices safely during optimistic update', async () => {
  hermes.rpc.mockImplementation(async ({ op, mainOnly }) => {
    if (mainOnly) return { ok: true, data: [] }
    if (op === 'listSessions') return { ok: true, data: [{ id: 's1', title: 'Local' }] }
    if (op === 'getSidebarSessions') {
      return {
        ok: true,
        data: {
          supported: true,
          recents: { sessions: [{ id: 's1', title: 'Local', profile: 'default' }] }
        }
      }
    }
    return { ok: true, data: true }
  })

  const ui = mountSessions(true)
  let tree = await ui.load()
  button(tree, '全部 Profile').onClick()
  tree = await ui.load()
  const row = elements(tree).find(el => el.type === 'li')!
  control(row, el => el.props.onSelect && text(el.props.children).trim() === '置顶').onSelect()
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({ accountId: 'acc-1', op: 'updateSession', sessionId: 's1', pinned: true })
  ui.unmount()
})
