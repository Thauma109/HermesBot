import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  HermesGroupChat,
  HermesGroupChatCapabilities,
  HermesGroupChatEvent,
  HermesGroupChatState
} from '@shared/ipc'
import { useBotStore, type SelectedGroupChat } from '@/store/botStore'
import {
  groupChatCapabilityKey,
  groupChatKey,
  useHermesGroupChats
} from '@/store/hermesGroupChats'
import { hermesLoginVersion } from '@/store/hermesLogin'
import type { Bot } from '@/types'
import { clearGroupChatDrafts, GroupChatArea } from './GroupChatArea'
import { GroupChatInfoPanel } from './GroupChatInfoPanel'

const harness = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  selectProps: new Map<string, { value: string; options: Array<{ value: string; label: string }>; onValueChange: (v: string) => void }>()
}))

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof React>()
  return {
    ...actual,
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
    useEffect: (fn: () => void | (() => void)) => {
      harness.effects.push(fn)
    }
  }
})

vi.mock('@/store/botStore', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/botStore')>()
  const current = real.useBotStore.getState
  return {
    ...real,
    useBotStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useBotStore
    )
  }
})

vi.mock('@/store/hermesGroupChats', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesGroupChats')>()
  const current = real.useHermesGroupChats.getState
  return {
    ...real,
    useHermesGroupChats: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useHermesGroupChats
    )
  }
})

vi.mock('@/components/ui/Dialog', () => ({
  Dialog: ({
    open,
    title,
    description,
    showDescription,
    children,
    footer
  }: {
    open: boolean
    title: string
    description?: string
    showDescription?: boolean
    children?: React.ReactNode
    footer?: React.ReactNode
  }) =>
    open
      ? React.createElement(
          'div',
          { role: 'dialog', 'aria-label': title },
          React.createElement('h2', null, title),
          showDescription && description ? React.createElement('p', null, description) : null,
          children,
          footer ? React.createElement('footer', null, footer) : null
        )
      : null
}))

vi.mock('@/components/ui/Menu', () => ({
  Menu: ({ children }: { children?: React.ReactNode }) => React.createElement('div', { 'data-mock-menu': '' }, children),
  MenuTrigger: ({ children }: { children?: React.ReactNode }) => children ?? null,
  MenuContent: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', { role: 'menu' }, children),
  MenuItem: ({
    disabled,
    hint,
    children,
    onSelect
  }: {
    disabled?: boolean
    hint?: React.ReactNode
    children?: React.ReactNode
    onSelect?: () => void
  }) =>
    React.createElement(
      'button',
      { type: 'button', role: 'menuitem', disabled, onClick: onSelect },
      children,
      hint ? React.createElement('span', null, hint) : null
    ),
  MenuSeparator: () => React.createElement('hr')
}))

vi.mock('@/components/ui/Select', () => ({
  Select: ({
    id,
    'aria-label': ariaLabel,
    value,
    options,
    onValueChange
  }: {
    id?: string
    'aria-label'?: string
    value: string
    options: Array<{ value: string; label: string }>
    onValueChange: (next: string) => void
  }) => {
    if (ariaLabel) {
      harness.selectProps.set(ariaLabel, { value, options, onValueChange })
    }
    return React.createElement(
      'select',
      { id, 'aria-label': ariaLabel, value, onChange: () => {} },
      options.map(opt => React.createElement('option', { key: opt.value, value: opt.value }, opt.label))
    )
  }
}))

type AnyElement = React.ReactElement<Record<string, any>>

function collectElements(node: React.ReactNode): AnyElement[] {
  if (Array.isArray(node)) return node.flatMap(collectElements)
  if (!React.isValidElement<Record<string, any>>(node)) return []
  return [node, ...collectElements(node.props.children)]
}

const sampleBots: Bot[] = [
  {
    id: 'bot-bot-d',
    name: '助手D',
    emoji: '',
    description: '',
    platformId: 'hermes',
    groupId: 'g-1',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    hermesFace: { profile: 'bot-d', group: 'gw-1', shape: 'blob', color: 'blue', title: '助手D', animated: false },
    memory: [],
    notes: '',
    createdAt: 0,
    unread: 0
  },
  {
    id: 'bot-coder',
    name: '代码助手',
    emoji: '',
    description: '',
    platformId: 'hermes',
    groupId: 'g-1',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    hermesFace: { profile: 'coder', group: 'gw-1', shape: 'hex', color: 'green', title: '代码助手', animated: false },
    memory: [],
    notes: '',
    createdAt: 0,
    unread: 0
  }
]

const fullCapabilities: HermesGroupChatCapabilities = {
  driver: true,
  persistentProcess: true,
  methods: [
    'groups.capabilities',
    'groups.state',
    'groups.log',
    'groups.send',
    'groups.stop',
    'groups.continue',
    'groups.approve',
    'groups.retry',
    'groups.rename',
    'groups.members.update',
    'groups.context',
    'groups.disband',
    'groups.attachment.upload',
    'groups.attachment.download'
  ],
  features: ['attachments', 'authority_epoch'],
  seatableProfiles: ['bot-d', 'coder', 'reviewer']
}

const sampleRoom: HermesGroupChat = {
  roomId: 'room-arch',
  profile: 'default',
  name: '架构评审群',
  revision: 3,
  members: [
    { id: 'm-1', name: '助手D', profile: 'bot-d', handle: 'bot-d', target: { kind: 'local', profile: 'bot-d' } },
    { id: 'm-2', name: '代码助手', profile: 'coder', handle: 'coder', target: { kind: 'local', profile: 'coder' } },
    { id: 'm-3', name: '审阅者', profile: 'reviewer', handle: 'reviewer', target: { kind: 'local', profile: 'reviewer' } },
    { id: 'm-4', name: '远端节点', handle: 'remote_peer', target: { kind: 'peer', profile: 'peer-1' } },
    { id: 'm-5', name: '值班员', profile: 'oncall', handle: 'oncall', target: { kind: 'local', profile: 'oncall' } }
  ]
}

const sampleEvents: HermesGroupChatEvent[] = [
  { seq: 1, eventId: 'evt-u1', kind: 'message.user', actorKind: 'user', author: '我', text: '请大家评审新方案' },
  {
    seq: 2,
    eventId: 'evt-m1',
    kind: 'message.member',
    actorKind: 'member',
    memberId: 'm-1',
    author: '助手D',
    text: '接口边界清晰，赞成推进。'
  }
]

function makeTarget(overrides: Partial<SelectedGroupChat> = {}): SelectedGroupChat {
  return {
    group: 'gw-1',
    accountId: 'acc-1',
    loginVersion: hermesLoginVersion('acc-1'),
    profile: 'default',
    roomId: 'room-arch',
    ...overrides
  }
}

function seedModernRoom(target: SelectedGroupChat, stateOverrides: Partial<HermesGroupChatState> = {}, caps = fullCapabilities) {
  const key = groupChatKey(target.group, target.profile, target.roomId)
  const capKey = groupChatCapabilityKey(target.accountId, target.profile, target.loginVersion)
  useHermesGroupChats.setState({
    roomsByKey: {
      [key]: {
        state: {
          room: sampleRoom,
          context: {
            purpose: '评审核心架构变更',
            notes: '优先保证数据一致性',
            routing: 'lead',
            leadMemberId: 'm-1'
          },
          changeEvents: true,
          driverStatus: {
            working: true,
            routingModes: ['everyone', 'lead', 'auto'],
            memberActivity: [
              { memberId: 'm-1', status: 'working', phase: 'thinking' },
              { memberId: 'm-2', status: 'queued' },
              { memberId: 'm-3', status: 'blocked' },
              { memberId: 'm-4', status: 'failed' }
            ]
          },
          ...stateOverrides
        },
        events: sampleEvents,
        cursor: 2,
        hasMore: false,
        loading: false,
        refreshing: false,
        capabilities: caps
      }
    },
    capabilitiesByKey: { [capKey]: caps }
  })
}

const originalStoreActions = {
  refreshCapabilities: useHermesGroupChats.getState().refreshCapabilities,
  refreshRoom: useHermesGroupChats.getState().refreshRoom,
  sendMessage: useHermesGroupChats.getState().sendMessage,
  clearPendingSend: useHermesGroupChats.getState().clearPendingSend,
  stopRoom: useHermesGroupChats.getState().stopRoom,
  updateContext: useHermesGroupChats.getState().updateContext
}

beforeEach(() => {
  harness.effects.length = 0
  harness.selectProps.clear()
  clearGroupChatDrafts()
  useHermesGroupChats.getState().reset()
  useHermesGroupChats.setState(originalStoreActions)
  useBotStore.setState({ bots: sampleBots, infoPanelOpen: true })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  useHermesGroupChats.setState(originalStoreActions)
  clearGroupChatDrafts()
})

describe('GroupChatArea', () => {
  it('renders modern group chat header, member status capsule, message feed, stop action, and composer', () => {
    const target = makeTarget()
    seedModernRoom(target)

    const html = renderToStaticMarkup(React.createElement(GroupChatArea, { target }))

    expect(html).toContain('架构评审群')
    expect(html).toContain('data-group-rename-btn')
    expect(html).toContain('data-group-member-capsule')
    expect(html).toContain('5 人')
    expect(html).toContain('待审批')
    expect(html).toContain('data-group-stop-btn')
    expect(html).toContain('停止')
    expect(html).toContain('刷新群聊')
    expect(html).toContain('隐藏群聊详情')
    expect(html).toContain('管理成员')
    expect(html).toContain('解散群聊')
    expect(html).toContain('请大家评审新方案')
    expect(html).toContain('接口边界清晰，赞成推进。')
    expect(html).toContain('<textarea')
    expect(html).toContain('给群聊 架构评审群 发消息')
  })

  it('syncs on mount and polls every 15s when changeEvents is true (skipping when document is hidden)', () => {
    vi.useFakeTimers()
    const target = makeTarget()
    seedModernRoom(target, { changeEvents: true })

    const refreshCapabilities = vi.fn().mockResolvedValue(fullCapabilities)
    const refreshRoom = vi.fn().mockResolvedValue(undefined)
    useHermesGroupChats.setState({ refreshCapabilities, refreshRoom })

    const docStub = {
      hidden: false,
      documentElement: { dataset: {} },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      querySelector: vi.fn(() => null)
    }
    vi.stubGlobal('document', docStub)

    renderToStaticMarkup(React.createElement(GroupChatArea, { target }))
    const cleanups: Array<() => void> = []
    for (const effect of harness.effects) {
      const cleanup = effect()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    }

    expect(refreshCapabilities).toHaveBeenCalledTimes(1)
    expect(refreshCapabilities).toHaveBeenCalledWith('acc-1', 'default')
    expect(refreshRoom).toHaveBeenCalledTimes(1)

    // Should NOT poll at 2s when changeEvents=true
    vi.advanceTimersByTime(2_500)
    expect(refreshRoom).toHaveBeenCalledTimes(1)

    // Polls at 15s when visible
    vi.advanceTimersByTime(13_000)
    expect(refreshRoom).toHaveBeenCalledTimes(2)
    expect(refreshRoom).toHaveBeenLastCalledWith(
      expect.objectContaining({ roomId: 'room-arch', profile: 'default' }),
      { silent: true }
    )

    // Skips poll when document.hidden is true
    docStub.hidden = true
    vi.advanceTimersByTime(15_000)
    expect(refreshRoom).toHaveBeenCalledTimes(2)

    for (const fn of cleanups) fn()
  })

  it('falls back to 2s polling when changeEvents is false', () => {
    vi.useFakeTimers()
    const target = makeTarget()
    seedModernRoom(target, { changeEvents: false })

    const refreshCapabilities = vi.fn().mockResolvedValue(fullCapabilities)
    const refreshRoom = vi.fn().mockResolvedValue(undefined)
    useHermesGroupChats.setState({ refreshCapabilities, refreshRoom })

    vi.stubGlobal('document', {
      hidden: false,
      documentElement: { dataset: {} },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      querySelector: vi.fn(() => null)
    })

    renderToStaticMarkup(React.createElement(GroupChatArea, { target }))
    const cleanups: Array<() => void> = []
    for (const effect of harness.effects) {
      const cleanup = effect()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    }

    expect(refreshRoom).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(2_000)
    expect(refreshRoom).toHaveBeenCalledTimes(2)

    for (const fn of cleanups) fn()
  })

  it('calls sendMessage on submit and clears draft when ok:true, preserves draft on admitted:false', async () => {
    const target = makeTarget()
    seedModernRoom(target)

    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, admitted: false, message: '房间暂不可发送' })
      .mockResolvedValueOnce({ ok: true, clientEventId: 'evt-ok' })
    useHermesGroupChats.setState({ sendMessage })

    let latestComposerProps: Record<string, any> | undefined
    function capture() {
      function Driver() {
        const tree = GroupChatArea({ target })
        const composer = collectElements(tree).find(el => typeof el.props.onSend === 'function' && 'value' in el.props)
        latestComposerProps = composer?.props
        return null
      }
      renderToStaticMarkup(React.createElement(Driver))
    }

    // Static markup doesn't subscribe to external store changes. Capture again after every edit.
    capture()
    latestComposerProps!.onChange('第一条测试消息')
    capture()
    expect(latestComposerProps?.value).toBe('第一条测试消息')

    await latestComposerProps!.onSend()
    expect(sendMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ roomId: 'room-arch', profile: 'default' }),
      { text: '第一条测试消息' }
    )

    // Draft and error must both survive a fresh view of the same room.
    capture()
    expect(latestComposerProps?.value).toBe('第一条测试消息')

    expect(latestComposerProps?.error).toBe('房间暂不可发送')

    // Second send succeeds -> draft cleared
    await latestComposerProps!.onSend()
    expect(sendMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ roomId: 'room-arch', profile: 'default' }),
      { text: '第一条测试消息' }
    )

    capture()
    expect(latestComposerProps?.value).toBe('')
  })

  it('renders classic room in read-only mode from recentMessages without polling gateway', () => {
    vi.useFakeTimers()
    const classicTarget = makeTarget({ roomId: 'classic/id:9', classic: true })
    const classicRoom: HermesGroupChat = {
      roomId: 'classic/id:9',
      profile: 'default',
      name: '经典镜像群',
      members: [{ id: '0', name: '助手D', profile: 'bot-d' }],
      recentMessages: [
        { seq: 1, author: '我', text: '历史提问' },
        { seq: 2, author: 'bot-d', text: '历史回复' }
      ]
    }

    const refreshCapabilities = vi.fn().mockResolvedValue(undefined)
    const refreshRoom = vi.fn().mockResolvedValue(undefined)
    useHermesGroupChats.setState({
      directories: {
        'gw-1': {
          source: { group: 'gw-1', accountId: 'acc-1', version: classicTarget.loginVersion },
          rooms: [classicRoom],
          loading: false,
          loaded: true,
          unreadProfiles: []
        }
      },
      refreshCapabilities,
      refreshRoom
    })

    const html = renderToStaticMarkup(React.createElement(GroupChatArea, { target: classicTarget }))
    for (const effect of harness.effects) {
      effect()
    }
    vi.advanceTimersByTime(30_000)

    expect(refreshCapabilities).not.toHaveBeenCalled()
    expect(refreshRoom).not.toHaveBeenCalled()
    expect(html).toContain('经典镜像群')
    expect(html).toContain('data-group-classic-badge')
    expect(html).toContain('历史提问')
    expect(html).toContain('历史回复')
    expect(html).toContain('data-group-readonly-bar')
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('data-group-rename-btn')
    expect(html).not.toContain('解散群聊')
  })

  it('triggers stopRoom on Escape when working and ignores Escape while composing or when a dialog is open', async () => {
    const target = makeTarget()
    seedModernRoom(target)

    const stopRoom = vi.fn().mockResolvedValue({ ok: true, data: { cancelled: 1 } })
    useHermesGroupChats.setState({ stopRoom })

    const listeners = new Map<string, Set<(event: unknown) => void>>()
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const set = listeners.get(type) ?? new Set()
        set.add(fn)
        listeners.set(type, set)
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent: vi.fn()
    })

    let dialogOpen = false
    vi.stubGlobal('document', {
      hidden: false,
      documentElement: { dataset: {} },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      querySelector: vi.fn(() => (dialogOpen ? {} : null))
    })

    renderToStaticMarkup(React.createElement(GroupChatArea, { target }))
    const cleanups: Array<() => void> = []
    for (const effect of harness.effects) {
      const cleanup = effect()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    }

    const keydownHandlers = [...(listeners.get('keydown') ?? [])]
    expect(keydownHandlers.length).toBeGreaterThan(0)

    // Composing IME Escape must be ignored
    const composingEvt = { key: 'Escape', isComposing: true, keyCode: 229, defaultPrevented: false, preventDefault: vi.fn() }
    keydownHandlers.forEach(fn => fn(composingEvt))
    expect(stopRoom).not.toHaveBeenCalled()

    // Escape while a modal/dialog is open must be ignored
    dialogOpen = true
    const dialogEvt = { key: 'Escape', isComposing: false, keyCode: 27, defaultPrevented: false, preventDefault: vi.fn() }
    keydownHandlers.forEach(fn => fn(dialogEvt))
    expect(stopRoom).not.toHaveBeenCalled()

    // Normal Escape while working calls stopRoom
    dialogOpen = false
    const normalEvt = { key: 'Escape', isComposing: false, keyCode: 27, defaultPrevented: false, preventDefault: vi.fn() }
    keydownHandlers.forEach(fn => fn(normalEvt))
    expect(normalEvt.preventDefault).toHaveBeenCalledTimes(1)
    expect(stopRoom).toHaveBeenCalledTimes(1)

    for (const fn of cleanups) fn()
  })

  it('supports retry/discard for uncertain pending sends and inserts @handle on reply', async () => {
    const target = makeTarget()
    seedModernRoom(target)
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const sendMessage = vi.fn().mockResolvedValue({ ok: true, clientEventId: 'evt-uncertain-1' })
    const clearPendingSend = vi.fn()
    useHermesGroupChats.setState({
      pendingSends: {
        [key]: {
          eventId: 'evt-uncertain-1',
          text: '未确认消息',
          threadId: 'thread-9',
          status: 'uncertain',
          error: '连接超时'
        }
      },
      sendMessage,
      clearPendingSend
    })

    let capturedComposer: Record<string, any> | undefined
    let capturedFeedDuringPending: Record<string, any> | undefined
    function Driver() {
      const tree = GroupChatArea({ target })
      const els = collectElements(tree)
      capturedComposer = els.find(el => typeof el.props.onSend === 'function' && 'pendingSend' in el.props)?.props
      capturedFeedDuringPending = els.find(el => 'events' in el.props && 'hasMore' in el.props)?.props
      return null
    }
    renderToStaticMarkup(React.createElement(Driver))

    // Reply must be gated off while a pending send is locked in the composer
    expect(capturedFeedDuringPending?.onReply).toBeUndefined()

    await capturedComposer!.onRetryPending()
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: 'room-arch', profile: 'default' }),
      expect.objectContaining({
        text: '未确认消息',
        threadId: 'thread-9',
        retryEventId: 'evt-uncertain-1'
      })
    )

    capturedComposer!.onDiscardPending()
    expect(clearPendingSend).toHaveBeenCalledWith(key)

    // Once pendingSend is cleared, replying to a member inserts @handle prefix into draft
    useHermesGroupChats.setState({ pendingSends: {} })
    let repliedComposer: Record<string, any> | undefined
    let capturedFeed: Record<string, any> | undefined
    function ReplyDriver() {
      const tree = GroupChatArea({ target })
      const els = collectElements(tree)
      const feed = els.find(el => typeof el.props.onReply === 'function' && 'events' in el.props)
      const composer = els.find(el => typeof el.props.onSend === 'function' && 'value' in el.props)
      capturedFeed = feed?.props
      repliedComposer = composer?.props
      return null
    }
    renderToStaticMarkup(React.createElement(ReplyDriver))
    expect(capturedFeed).toBeDefined()
    capturedFeed!.onReply({ eventId: 'evt-m1', threadId: 'evt-m1', author: '助手D', handle: 'bot-d', preview: '赞成推进' })
    renderToStaticMarkup(React.createElement(ReplyDriver))
    expect(repliedComposer?.value).toBe('@bot-d ')
    expect(repliedComposer?.replyTo).toMatchObject({ eventId: 'evt-m1', handle: 'bot-d' })
  })
})

describe('GroupChatInfoPanel', () => {
  it('renders member activity states, Lead badge, and disables manage members when room is working', () => {
    const target = makeTarget()
    seedModernRoom(target)

    const html = renderToStaticMarkup(React.createElement(GroupChatInfoPanel, { target }))

    expect(html).toContain('群聊详情')
    expect(html).toContain('关闭群聊详情')
    expect(html).toContain('助手D')
    expect(html).toContain('@bot-d')
    expect(html).toContain('data-group-info-lead-badge')
    expect(html).toContain('工作中')
    expect(html).toContain('排队中')
    expect(html).toContain('阻塞')
    expect(html).toContain('失败')
    expect(html).toContain('空闲')
    expect(html).toContain('讨论进行中，结束后可调整成员')
    expect(html).toMatch(/<button[^>]*data-group-manage-members-btn=""[^>]*disabled=""/)
    expect(html).toContain('解散群聊')

    // Auto routing option included when routingModes contains 'auto'
    expect(harness.selectProps.get('路由模式')?.options.map(o => o.value)).toEqual([
      'everyone',
      'lead',
      'auto'
    ])
    // Lead member selector visible when routing === 'lead'
    expect(harness.selectProps.get('Lead 成员')?.value).toBe('m-1')
  })

  it('hides auto routing option when driverStatus.routingModes does not include auto and saves context via updateContext', async () => {
    const target = makeTarget()
    seedModernRoom(target, {
      context: {
        purpose: '每日例会',
        notes: '简明同步进展',
        routing: 'everyone'
      },
      driverStatus: {
        working: false,
        routingModes: ['everyone', 'lead'],
        memberActivity: []
      }
    })

    const updateContext = vi.fn().mockResolvedValue({
      ok: true,
      data: { context: { purpose: '每日站会', notes: '简明同步进展', routing: 'everyone' } }
    })
    useHermesGroupChats.setState({ updateContext })

    let formOnSubmit: ((event: { preventDefault: () => void }) => void) | undefined
    let edited = false
    function CleanDriver() {
      const tree = GroupChatInfoPanel({ target })
      const form = collectElements(tree).find(el => el.type === 'form' && 'data-group-context-form' in el.props)
      formOnSubmit = form?.props.onSubmit
      return tree
    }

    const cleanHtml = renderToStaticMarkup(React.createElement(CleanDriver))
    expect(cleanHtml).toContain('18 / 4096')
    expect(harness.selectProps.get('路由模式')?.options.map(o => o.value)).toEqual(['everyone', 'lead'])
    // Save is disabled while form is clean (!dirty)
    expect(cleanHtml).toMatch(/<button[^>]*data-group-context-save=""[^>]*disabled=""/)
    await formOnSubmit!({ preventDefault: vi.fn() })
    expect(updateContext).not.toHaveBeenCalled()

    function DirtyDriver() {
      const tree = GroupChatInfoPanel({ target })
      const els = collectElements(tree)
      const purposeInput = els.find(el => el.type === 'textarea' && 'data-group-purpose-input' in el.props)
      const form = els.find(el => el.type === 'form' && 'data-group-context-form' in el.props)
      formOnSubmit = form?.props.onSubmit
      if (purposeInput && !edited) {
        edited = true
        purposeInput.props.onChange({ target: { value: '每日站会' } })
      }
      return tree
    }

    const dirtyHtml = renderToStaticMarkup(React.createElement(DirtyDriver))
    expect(dirtyHtml).not.toMatch(/<button[^>]*data-group-context-save=""[^>]*disabled=""/)

    expect(formOnSubmit).toBeTypeOf('function')
    await formOnSubmit!({ preventDefault: vi.fn() })

    expect(updateContext).toHaveBeenCalledTimes(1)
    expect(updateContext).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: 'room-arch', profile: 'default' }),
      {
        purpose: '每日站会',
        notes: '简明同步进展',
        routing: 'everyone'
      }
    )
  })

  it('hides editable context form and shows loading placeholder until snapshot.state loads', () => {
    const target = makeTarget()
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const capKey = groupChatCapabilityKey(target.accountId, target.profile, target.loginVersion)
    useHermesGroupChats.setState({
      roomsByKey: {
        [key]: {
          loading: true,
          refreshing: false,
          events: [],
          cursor: 0,
          hasMore: false,
          capabilities: fullCapabilities
        }
      },
      capabilitiesByKey: { [capKey]: fullCapabilities }
    })

    const html = renderToStaticMarkup(React.createElement(GroupChatInfoPanel, { target }))
    expect(html).toContain('data-group-context-loading')
    expect(html).toContain('正在加载群聊设置')
    expect(html).not.toContain('data-group-context-form')
    expect(html).not.toContain('data-group-context-save')
  })

  it('disables save and shows error when shared notes exceed 4096 UTF-8 bytes', async () => {
    const target = makeTarget()
    const oversizedNotes = '中'.repeat(1400) // 4200 UTF-8 bytes > 4096
    seedModernRoom(target, {
      context: {
        purpose: '测试上限',
        notes: oversizedNotes,
        routing: 'everyone'
      },
      driverStatus: {
        working: false,
        memberActivity: []
      }
    })

    const updateContext = vi.fn()
    useHermesGroupChats.setState({ updateContext })

    let formOnSubmit: ((event: { preventDefault: () => void }) => void) | undefined
    function Driver() {
      const tree = GroupChatInfoPanel({ target })
      const form = collectElements(tree).find(el => el.type === 'form' && 'data-group-context-form' in el.props)
      formOnSubmit = form?.props.onSubmit
      return tree
    }

    const html = renderToStaticMarkup(React.createElement(Driver))
    expect(html).toContain('4200 / 4096')
    expect(html).toContain('data-group-notes-limit-error')
    expect(html).toContain('超过 4096 字节上限')
    expect(html).toMatch(/<button[^>]*data-group-context-save=""[^>]*disabled=""/)

    await formOnSubmit!({ preventDefault: vi.fn() })
    expect(updateContext).not.toHaveBeenCalled()
  })

  it('renders classic read-only notice and hides settings and disband actions', () => {
    const classicTarget = makeTarget({ roomId: 'classic/id:9', classic: true })
    const classicRoom: HermesGroupChat = {
      roomId: 'classic/id:9',
      profile: 'default',
      name: '经典镜像群',
      members: [{ id: '0', name: '助手D', profile: 'bot-d' }],
      recentMessages: [{ seq: 1, author: '我', text: '旧消息' }]
    }

    useHermesGroupChats.setState({
      directories: {
        'gw-1': {
          source: { group: 'gw-1', accountId: 'acc-1', version: classicTarget.loginVersion },
          rooms: [classicRoom],
          loading: false,
          loaded: true,
          unreadProfiles: []
        }
      }
    })

    const html = renderToStaticMarkup(React.createElement(GroupChatInfoPanel, { target: classicTarget }))
    expect(html).toContain('群聊详情')
    expect(html).toContain('data-group-info-readonly')
    expect(html).toContain('历史镜像，仅支持查看')
    expect(html).not.toContain('data-group-context-form')
    expect(html).not.toContain('data-group-disband-btn')
    expect(html).not.toContain('管理成员')
  })

  it('shows top Stop button when only memberActivity indicates working and clears draft once uncertain pending send is confirmed in events', async () => {
    const target = makeTarget()
    const key = groupChatKey(target.group, target.profile, target.roomId)
    seedModernRoom(target, {
      driverStatus: {
        working: false,
        memberActivity: [{ memberId: 'm-1', status: 'working', toolName: 'read_file' }],
        pendingActions: []
      }
    })

    const html = renderToStaticMarkup(React.createElement(GroupChatArea, { target }))
    expect(html).toContain('data-group-stop-btn')

    let latestValue = ''
    let setDraftFn: ((next: string) => void) | undefined
    function Driver() {
      const tree = GroupChatArea({ target })
      const composer = collectElements(tree).find(el => typeof el.props.onSend === 'function' && 'value' in el.props)
      latestValue = composer?.props.value ?? ''
      setDraftFn = composer?.props.onChange
      return null
    }

    // Seed the draft before sending locks the input.
    renderToStaticMarkup(React.createElement(Driver))
    setDraftFn?.('已由轮询确认的草稿')
    let eventId = ''
    const rpc = vi.fn(async (request: Record<string, string>) => {
      if (request.op === 'sendGroupChatMessage') {
        eventId = request.eventId
        return { ok: false, message: '超时' }
      }
      if (request.op === 'getGroupChatState') {
        return { ok: true, data: { room: { ...sampleRoom, latestSeq: 3 } } }
      }
      if (request.op === 'getGroupChatLog') {
        return { ok: true, data: {
          events: [{ seq: 3, eventId, kind: 'message.user', actorKind: 'user', author: '我', text: '已由轮询确认的草稿' }],
          cursor: 3, hasMore: false
        } }
      }
      return { ok: true, data: fullCapabilities }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } }, addEventListener: vi.fn(), removeEventListener: vi.fn() })
    const store = useHermesGroupChats.getState
    await store().sendDraft(target)
    expect(store().pendingSends[key]?.status).toBe('uncertain')
    renderToStaticMarkup(React.createElement(Driver))
    expect(latestValue).toBe('已由轮询确认的草稿')

    await store().refreshRoom(target, { silent: true })
    expect(store().pendingSends[key]).toBeUndefined()
    expect(store().confirmedPendingByKey[key]?.eventId).toBe(eventId)
    harness.effects.length = 0
    renderToStaticMarkup(React.createElement(Driver))
    const cleanups = harness.effects.map(effect => effect())
    for (const cleanup of cleanups) cleanup?.()
    expect(useHermesGroupChats.getState().confirmedPendingByKey[key]).toBeUndefined()
    // The confirmed draft remains empty even on a fresh mount.
    renderToStaticMarkup(React.createElement(Driver))
    expect(latestValue).toBe('')
  })
})
