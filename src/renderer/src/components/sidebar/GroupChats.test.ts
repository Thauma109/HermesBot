import { isValidElement, type ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesGroupChat } from '@shared/ipc'
import { useBotStore, type SelectedGroupChat } from '@/store/botStore'
import {
  groupChatKey,
  useHermesGroupChats,
  type GroupChatDirectoryEntry,
  type GroupChatLiveSummary
} from '@/store/hermesGroupChats'
import type { SidebarConnections } from './sidebarSources'
import { SidebarGroupChats, type SidebarGroupChatsProps } from './GroupChats'

const h = vi.hoisted(() => ({
  collapsed: false,
  selectGroupChat: vi.fn<(target: SelectedGroupChat | null) => void>(),
  refreshDirectory: vi.fn<() => Promise<void>>(async () => {})
}))

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useMemo: <T,>(factory: () => T) => factory(),
    useState: (initial: unknown) => [
      typeof initial === 'boolean' ? h.collapsed : initial,
      (next: unknown) => {
        h.collapsed = typeof next === 'function' ? Boolean((next as (prev: boolean) => boolean)(h.collapsed)) : Boolean(next)
      }
    ]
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

type NodeElement = ReactElement<Record<string, any>>

function flattenNodes(tree: unknown): NodeElement[] {
  if (Array.isArray(tree)) return tree.flatMap(flattenNodes)
  if (!isValidElement<Record<string, any>>(tree)) return []
  return [tree, ...flattenNodes(tree.props.children)]
}

function collectText(tree: unknown): string {
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(collectText).join('')
  if (isValidElement<Record<string, any>>(tree)) return collectText(tree.props.children)
  return ''
}

function renderComponent(props: SidebarGroupChatsProps = {}) {
  const Component = (SidebarGroupChats as unknown as { type: (p: SidebarGroupChatsProps) => ReactElement | null }).type
  const root = Component(props)
  const nodes = flattenNodes(root)
  const text = collectText(root)
  const roomButtons = nodes.filter((node) => node.type === 'button' && typeof node.props['data-group-chat-row'] === 'string')
  const buttonByLabel = (label: string) =>
    nodes.find((node) => node.type === 'button' && node.props['aria-label'] === label)
  return { root, nodes, text, roomButtons, buttonByLabel }
}

function makeRoom(overrides: Partial<HermesGroupChat> = {}): HermesGroupChat {
  return {
    roomId: 'room-1',
    profile: 'default',
    name: '架构评审组',
    members: [
      { id: 'm1', name: 'Alpha', profile: 'alpha' },
      { id: 'm2', name: 'Beta', profile: 'beta' }
    ],
    ...overrides
  }
}

function makeEntry(overrides: Partial<GroupChatDirectoryEntry> = {}): GroupChatDirectoryEntry {
  return {
    source: { group: 'gw-a', accountId: 'acc-a', version: 1 },
    rooms: [makeRoom()],
    loading: false,
    loaded: true,
    unreadProfiles: [],
    ...overrides
  }
}

const originalSelectGroupChat = useBotStore.getState().selectGroupChat
const originalRefreshDirectory = useHermesGroupChats.getState().refreshDirectory

beforeEach(() => {
  h.collapsed = false
  h.selectGroupChat.mockReset()
  h.refreshDirectory.mockReset().mockResolvedValue(undefined)
  useBotStore.setState({
    selectedGroupChat: null,
    selectGroupChat: h.selectGroupChat
  })
  useHermesGroupChats.setState({
    directories: {},
    liveByKey: {},
    refreshDirectory: h.refreshDirectory
  })
})

afterEach(() => {
  useBotStore.setState({
    selectedGroupChat: null,
    selectGroupChat: originalSelectGroupChat
  })
  useHermesGroupChats.setState({
    directories: {},
    liveByKey: {},
    refreshDirectory: originalRefreshDirectory
  })
})

describe('SidebarGroupChats', () => {
  it('opens a room directly in the main workspace via selectGroupChat with no read-only dialog', () => {
    const liveRoom = makeRoom({ roomId: 'room-live', name: '实时讨论群', updatedAt: 200 })
    const classicRoom = makeRoom({
      roomId: 'classic/legacy',
      name: '经典镜像群',
      updatedAt: 100,
      recentMessages: [{ seq: 1, author: 'Alpha', text: 'hello' }]
    })
    useHermesGroupChats.setState({
      directories: {
        'gw-a': makeEntry({ rooms: [liveRoom, classicRoom] })
      }
    })

    const view = renderComponent({ compact: false })
    expect(view.roomButtons).toHaveLength(2)
    expect(view.nodes.some((node) => node.props['aria-haspopup'] === 'dialog')).toBe(false)
    expect(view.nodes.some((node) => node.props.role === 'dialog')).toBe(false)

    view.roomButtons[0]!.props.onClick()
    expect(h.selectGroupChat).toHaveBeenLastCalledWith({
      group: 'gw-a',
      accountId: 'acc-a',
      loginVersion: 1,
      profile: 'default',
      roomId: 'room-live',
      classic: false
    })

    view.roomButtons[1]!.props.onClick()
    expect(h.selectGroupChat).toHaveBeenLastCalledWith({
      group: 'gw-a',
      accountId: 'acc-a',
      loginVersion: 1,
      profile: 'default',
      roomId: 'classic/legacy',
      classic: true
    })
  })

  it('never renders unreadProfiles or classic failure banners in the sidebar', () => {
    useHermesGroupChats.setState({
      directories: {
        'gw-a': makeEntry({
          rooms: [makeRoom()],
          issue: 'failed',
          classicUnread: true,
          unreadProfiles: ['profile-a', 'profile-b']
        })
      }
    })

    const view = renderComponent({ compact: false })
    expect(view.text).not.toContain('未读取 Profile')
    expect(view.text).not.toContain('经典群聊')
    expect(view.text).not.toContain('暂时无法读取')
    expect(view.text).not.toContain('profile-a')
    expect(view.roomButtons).toHaveLength(1)
  })

  it('shows minimal empty state only when expanded, non-loading, and no rooms exist', () => {
    useHermesGroupChats.setState({
      directories: {
        'gw-a': makeEntry({ rooms: [], loading: false })
      }
    })
    expect(renderComponent({ compact: false }).text).toContain('暂无群聊')
    expect(renderComponent({ compact: true }).root).toBeNull()

    useHermesGroupChats.setState({
      directories: {
        'gw-a': makeEntry({ rooms: [], loading: true })
      }
    })
    expect(renderComponent({ compact: false }).text).not.toContain('暂无群聊')

    useHermesGroupChats.setState({
      directories: {
        'gw-a': makeEntry({ issue: 'unsupported', rooms: [] })
      }
    })
    expect(renderComponent({ compact: false }).root).toBeNull()
  })

  it('renders selected highlight and live working/attention status badges in both expanded and compact modes', () => {
    const workingRoom = makeRoom({ roomId: 'room-work', name: '并行开发群', updatedAt: 300 })
    const attentionRoom = makeRoom({ roomId: 'room-attn', name: '待审批群', updatedAt: 200 })
    const failedRoom = makeRoom({ roomId: 'room-fail', name: '失败群', updatedAt: 100 })
    const liveByKey: Record<string, GroupChatLiveSummary> = {
      [groupChatKey('gw-a', 'default', 'room-work')]: {
        working: true,
        needsAttention: false,
        failed: false,
        activeMembers: 2
      },
      [groupChatKey('gw-a', 'default', 'room-attn')]: {
        working: true,
        needsAttention: true,
        failed: false,
        activeMembers: 1
      },
      [groupChatKey('gw-a', 'default', 'room-fail')]: {
        working: false,
        needsAttention: false,
        failed: true,
        activeMembers: 0
      }
    }
    useHermesGroupChats.setState({
      directories: {
        'gw-a': makeEntry({ rooms: [workingRoom, attentionRoom, failedRoom] })
      },
      liveByKey
    })
    useBotStore.setState({
      selectedGroupChat: {
        group: 'gw-a',
        accountId: 'acc-a',
        loginVersion: 1,
        profile: 'default',
        roomId: 'room-attn',
        classic: false
      }
    })

    const expanded = renderComponent({ compact: false })
    expect(expanded.roomButtons).toHaveLength(3)
    expect(expanded.roomButtons[0]!.props['aria-current']).toBeUndefined()
    expect(expanded.roomButtons[1]!.props['aria-current']).toBe('page')
    expect(String(expanded.roomButtons[1]!.props.className)).toContain('bg-active')
    expect(collectText(expanded.roomButtons[0])).toContain('2 位讨论中')
    expect(collectText(expanded.roomButtons[1])).toContain('待审批')
    expect(
      expanded.nodes
        .filter((node) => typeof node.props['data-group-status'] === 'string')
        .map((node) => node.props['data-group-status'])
    ).toEqual(['working', 'attention', 'failed'])

    const compact = renderComponent({ compact: true })
    expect(compact.roomButtons).toHaveLength(3)
    expect(compact.roomButtons[1]!.props['aria-current']).toBe('page')
    expect(String(compact.roomButtons[1]!.props.className)).toContain('bg-active')
    expect(compact.roomButtons[0]!.props.title).toContain('运行中')
    expect(compact.roomButtons[1]!.props.title).toContain('待审批')
    expect(
      compact.nodes
        .filter((node) => typeof node.props['data-group-status'] === 'string')
        .map((node) => node.props['data-group-status'])
    ).toEqual(['working', 'attention', 'failed'])

    compact.roomButtons[0]!.props.onClick()
    expect(h.selectGroupChat).toHaveBeenCalledWith({
      group: 'gw-a',
      accountId: 'acc-a',
      loginVersion: 1,
      profile: 'default',
      roomId: 'room-work',
      classic: false
    })
  })

  it('disambiguates duplicate room names and multi-gateway origins and triggers refresh/create actions', () => {
    const connections: SidebarConnections = new Map([
      ['acc-a', { group: 'gw-a', name: '' }],
      ['acc-b', { group: 'gw-b', name: '网关 1' }]
    ])
    useHermesGroupChats.setState({
      directories: {
        'gw-a': makeEntry({
          source: { group: 'gw-a', accountId: 'acc-a', version: 1 },
          rooms: [
            makeRoom({ roomId: 'room-1', name: '讨论组', updatedAt: 300 }),
            makeRoom({ roomId: 'room-2', name: '讨论组', updatedAt: 200 })
          ]
        }),
        'gw-b': makeEntry({
          source: { group: 'gw-b', accountId: 'acc-b', version: 1 },
          rooms: [makeRoom({ roomId: 'room-b', name: '讨论组', updatedAt: 100 })]
        })
      }
    })

    const onCreateGroup = vi.fn()
    const view = renderComponent({ compact: false, connections, onCreateGroup })
    expect(view.roomButtons).toHaveLength(3)
    expect(collectText(view.roomButtons[0])).toContain('#1')
    expect(collectText(view.roomButtons[1])).toContain('#2')
    expect(collectText(view.roomButtons[0])).toContain('网关 2')
    expect(collectText(view.roomButtons[2])).toContain('网关 1')

    view.buttonByLabel('新建群聊')!.props.onClick()
    expect(onCreateGroup).toHaveBeenCalledTimes(1)

    view.buttonByLabel('刷新群聊')!.props.onClick()
    expect(h.refreshDirectory).toHaveBeenCalledTimes(1)

    const toggleButton = view.nodes.find((node) => node.type === 'button' && node.props['aria-controls'] === 'sidebar-group-chats-list')
    expect(toggleButton?.props['aria-expanded']).toBe(true)
    toggleButton!.props.onClick()

    const collapsedView = renderComponent({ compact: false, connections, onCreateGroup })
    expect(collapsedView.roomButtons).toHaveLength(0)
    expect(collapsedView.text).toContain('3')
  })
})
