import * as React from 'react'
import type { HermesGroupChatContext } from '@shared/ipc'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { groupChatKey, useHermesGroupChats } from '@/store/hermesGroupChats'
import { useBotStore, type SelectedGroupChat } from '@/store/botStore'
import { hermesLoginVersion, invalidateHermesLogin } from '@/store/hermesLogin'
import { GroupComposer } from './GroupComposer'
import { GroupMessageFeed } from './GroupMessageFeed'
import { GroupDisbandDialog, GroupMembersDialog, type GroupMembersDialogProps } from './GroupDialogs'
import { GroupChatInfoPanel } from './GroupChatInfoPanel'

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
  useId: () => 'group-test',
  useLayoutEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps),
  useState: (value: unknown) => runningFixture.state(value),
  useRef: (value: unknown) => runningFixture.ref(value),
  useCallback: (callback: unknown, deps: readonly unknown[]) => runningFixture.memo(callback, deps),
  useMemo: (factory: () => unknown, deps: readonly unknown[]) => runningFixture.useMemoValue(factory, deps),
  useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps)
}))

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

vi.mock('@/store/hermesGroupChats', async (original) => {
  const real = await original<typeof import('@/store/hermesGroupChats')>()
  return {
    ...real,
    useHermesGroupChats: Object.assign(
      <T,>(select: (s: ReturnType<typeof real.useHermesGroupChats.getState>) => T) => select(real.useHermesGroupChats.getState()),
      real.useHermesGroupChats
    )
  }
})

import { clearGroupChatDrafts, GroupChatArea } from './GroupChatArea'

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children)]
}

describe('GroupChatArea', () => {
  const initialBotState = useBotStore.getState()
  const initialGroupState = useHermesGroupChats.getState()
  const listeners = new Map<string, Set<() => void>>()

  beforeEach(() => {
    clearGroupChatDrafts()
    listeners.clear()
    vi.stubGlobal('window', {
      addEventListener: (event: string, fn: () => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set())
        listeners.get(event)!.add(fn)
      },
      removeEventListener: (event: string, fn: () => void) => {
        listeners.get(event)?.delete(fn)
      },
      dispatchEvent: vi.fn()
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    useBotStore.setState(initialBotState, true)
    useHermesGroupChats.getState().reset()
    useHermesGroupChats.setState(initialGroupState, true)
  })

  it('clears drag overlay on window blur/dragend/drop and when canDropFiles becomes false', () => {
    const target: SelectedGroupChat = {
      group: 'gw',
      accountId: 'acc-1',
      loginVersion: hermesLoginVersion('acc-1'),
      profile: 'default',
      roomId: 'room-drop'
    }
    const key = groupChatKey(target.group, target.profile, target.roomId)
    useHermesGroupChats.setState({
      roomsByKey: {
        [key]: {
          loading: false,
          refreshing: false,
          events: [],
          cursor: 0,
          hasMore: false,
          capabilities: {
            driver: true,
            persistentProcess: true,
            methods: ['groups.send', 'groups.attachment.upload'],
            features: ['attachments'],
            seatableProfiles: ['default']
          },
          state: {
            room: { roomId: 'room-drop', profile: 'default', name: 'Drop Room', members: [] },
            changeEvents: true
          }
        }
      },
      pendingSends: {},
      refreshRoom: vi.fn().mockResolvedValue(undefined)
    })

    const ui = fixture(() => GroupChatArea({ target }))
    let tree = ui.render()
    const hasOverlay = (t: React.ReactNode) => elements(t).some(el => 'data-group-drop-overlay' in el.props)
    const rootDiv = (t: React.ReactNode) => elements(t).find(el => 'data-group-chat-area' in el.props)!

    expect(hasOverlay(tree)).toBe(false)

    // Drag enter with DOMStringList-like types activates overlay
    rootDiv(tree).props.onDragEnter({
      preventDefault: vi.fn(),
      dataTransfer: { types: { length: 1, 0: 'Files' } }
    })
    tree = ui.render()
    expect(hasOverlay(tree)).toBe(true)

    // Window blur resets drag depth & overlay
    for (const fn of listeners.get('blur') ?? []) fn()
    tree = ui.render()
    expect(hasOverlay(tree)).toBe(false)

    // Enter twice, then pendingSend turns canDropFiles -> false, then pendingSend clears: overlay stays off
    rootDiv(tree).props.onDragEnter({
      preventDefault: vi.fn(),
      dataTransfer: { types: ['Files'] }
    })
    rootDiv(tree).props.onDragEnter({
      preventDefault: vi.fn(),
      dataTransfer: { types: ['Files'] }
    })
    tree = ui.render()
    expect(hasOverlay(tree)).toBe(true)

    useHermesGroupChats.setState({
      pendingSends: {
        [key]: { eventId: 'e1', text: 'hi', status: 'sending' }
      }
    })
    tree = ui.render()
    expect(hasOverlay(tree)).toBe(false)

    // Clearing pendingSend must NOT bring back the stale overlay
    useHermesGroupChats.setState({ pendingSends: {} })
    tree = ui.render()
    expect(hasOverlay(tree)).toBe(false)

    ui.unmount()
  })

  it('preserves draft, reply target, and open dialog across same-gateway representative handover and prunes drafts on group login change', () => {
    invalidateHermesLogin(['acc-a', 'acc-other'])
    invalidateHermesLogin(['acc-b'])
    const targetA: SelectedGroupChat = {
      group: 'gw-1',
      accountId: 'acc-a',
      loginVersion: hermesLoginVersion('acc-a'),
      profile: 'default',
      roomId: 'room-handover'
    }
    const targetB: SelectedGroupChat = {
      group: 'gw-1',
      accountId: 'acc-b',
      loginVersion: hermesLoginVersion('acc-b'),
      profile: 'default',
      roomId: 'room-handover'
    }
    const otherRoom: SelectedGroupChat = {
      group: 'gw-2',
      accountId: 'acc-other',
      loginVersion: hermesLoginVersion('acc-other'),
      profile: 'default',
      roomId: 'room-other'
    }
    const key1 = groupChatKey(targetA.group, targetA.profile, targetA.roomId)
    const key2 = groupChatKey(otherRoom.group, otherRoom.profile, otherRoom.roomId)

    useBotStore.setState({
      bots: [
        {
          id: 'bot-a',
          name: 'Bot A',
          emoji: '',
          description: '',
          platformId: 'hermes',
          groupId: 'g1',
          accountIds: ['acc-a'],
          activeAccountId: 'acc-a',
          hermesFace: { profile: 'default', group: 'gw-1', accountId: 'acc-a', shape: 'blob', color: 'blue', title: 'Bot A', animated: false },
          memory: [],
          notes: '',
          createdAt: 0,
          unread: 0
        },
        {
          id: 'bot-b',
          name: 'Bot B',
          emoji: '',
          description: '',
          platformId: 'hermes',
          groupId: 'g1',
          accountIds: ['acc-b'],
          activeAccountId: 'acc-b',
          hermesFace: { profile: 'coder', group: 'gw-1', accountId: 'acc-b', shape: 'hex', color: 'green', title: 'Bot B', animated: false },
          memory: [],
          notes: '',
          createdAt: 0,
          unread: 0
        },
        {
          id: 'bot-other',
          name: 'Bot Other',
          emoji: '',
          description: '',
          platformId: 'hermes',
          groupId: 'g2',
          accountIds: ['acc-other'],
          activeAccountId: 'acc-other',
          hermesFace: { profile: 'default', group: 'gw-2', accountId: 'acc-other', shape: 'blob', color: 'red', title: 'Bot Other', animated: false },
          memory: [],
          notes: '',
          createdAt: 0,
          unread: 0
        }
      ]
    })

    const makeSnapshot = (roomId: string) => ({
      loading: false,
      refreshing: false,
      events: [],
      cursor: 0,
      hasMore: false,
      capabilities: {
        driver: true,
        persistentProcess: true,
        methods: ['groups.send', 'groups.members.update', 'groups.rename'],
        features: [],
        seatableProfiles: ['default', 'coder']
      },
      state: {
        room: { roomId, profile: 'default', name: roomId, members: [] },
        changeEvents: true
      }
    })

    useHermesGroupChats.setState({
      roomsByKey: {
        [key1]: makeSnapshot('room-handover'),
        [key2]: makeSnapshot('room-other')
      },
      pendingSends: {},
      refreshRoom: vi.fn().mockResolvedValue(undefined),
      refreshCapabilities: vi.fn().mockResolvedValue(undefined)
    })

    let currentTarget = targetA
    const ui = fixture(() => GroupChatArea({ target: currentTarget }))
    let tree = ui.render()

    const composer = (t: React.ReactNode) => elements(t).find(el => el.type === GroupComposer)!
    const feed = (t: React.ReactNode) => elements(t).find(el => el.type === GroupMessageFeed)!
    const membersDialog = (t: React.ReactNode) => elements(t).find(el => el.type === GroupMembersDialog)!

    // Type draft, set reply target, and open members dialog while on representative acc-a
    composer(tree).props.onChange('未发送的群聊草稿')
    feed(tree).props.onReply({ eventId: 'evt-1', threadId: 't-1', authorName: 'Bot A', excerpt: 'hi' })
    membersDialog(tree).props.onOpenChange(true)
    tree = ui.render()

    expect(composer(tree).props.value).toBe('未发送的群聊草稿')
    expect(composer(tree).props.replyTo?.eventId).toBe('evt-1')
    expect(membersDialog(tree).props.open).toBe(true)

    // Same-gateway representative handover: accountId acc-a -> acc-b, loginVersion 1 -> 2
    currentTarget = targetB
    tree = ui.render()

    expect(composer(tree).props.value).toBe('未发送的群聊草稿')
    expect(composer(tree).props.replyTo?.eventId).toBe('evt-1')
    expect(membersDialog(tree).props.open).toBe(true)

    // Switch to another group's room and save a draft there too
    currentTarget = otherRoom
    ui.render()
    tree = ui.render()
    composer(tree).props.onChange('其他网关的草稿')
    tree = ui.render()

    // Invalidate acc-b (belongs to gw-1) -> prunes gw-1 draft, preserves gw-2 draft
    invalidateHermesLogin(['acc-b'])

    currentTarget = targetB
    ui.render()
    tree = ui.render()
    expect(composer(tree).props.value).toBe('')

    currentTarget = otherRoom
    ui.render()
    tree = ui.render()
    expect(composer(tree).props.value).toBe('其他网关的草稿')

    // Wildcard login invalidation clears all remaining drafts
    invalidateHermesLogin(['*'])
    currentTarget = targetB
    ui.render()
    currentTarget = otherRoom
    ui.render()
    tree = ui.render()
    expect(composer(tree).props.value).toBe('')

    ui.unmount()
  })

  function roomFixture() {
    const target: SelectedGroupChat = {
      group: 'gw-test', accountId: 'acc-test', loginVersion: hermesLoginVersion('acc-test'),
      profile: 'default', roomId: 'room-a'
    }
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const rpc = vi.fn<(request: Props) => Promise<unknown>>()
    Object.assign(window, { electron: { hermes: { rpc } } })
    const setRoom = (revision: number, profiles: string[]) => {
      const members = profiles.map(id => ({ id, name: id, handle: id, profile: id }))
      useHermesGroupChats.setState({
        roomsByKey: {
          [key]: {
            loading: false, refreshing: false, events: [], cursor: 0, hasMore: false,
            capabilities: {
              driver: true, persistentProcess: true,
              methods: ['groups.send', 'groups.members.update', 'groups.attachment.upload'],
              features: ['attachments'], seatableProfiles: ['alice', 'bob', 'carol', 'dan']
            },
            state: { room: { roomId: target.roomId, profile: target.profile, name: 'Alpha', members, revision } }
          }
        },
        refreshRoom: vi.fn().mockResolvedValue(undefined),
        refreshCapabilities: vi.fn().mockResolvedValue(undefined)
      })
    }
    setRoom(10, ['alice', 'bob'])
    const mount = (roomId = target.roomId) => {
      const ui = fixture(() => GroupChatArea({ target: { ...target, roomId } }))
      const composer = () => elements(ui.render()).find(el => el.type === GroupComposer)!.props
      const reply = () => elements(ui.render()).find(el => el.type === GroupMessageFeed)!.props.onReply({
        handle: 'alice', author: 'Alice', preview: 'hello', eventId: 'evt-1', threadId: 'thread-1'
      })
      return { composer, reply, unmount: ui.unmount }
    }
    return { target, key, rpc, setRoom, mount }
  }

  function contextFixture() {
    const { target, key, rpc } = roomFixture()
    const snapshot = useHermesGroupChats.getState().roomsByKey[key]!
    const update = (context: HermesGroupChatContext) => useHermesGroupChats.setState({
      roomsByKey: {
        [key]: {
          ...snapshot,
          capabilities: { ...snapshot.capabilities!, methods: ['groups.context'] },
          state: { ...snapshot.state!, context }
        }
      }
    })
    update({ purpose: 'original', notes: 'original notes', routing: 'everyone' })
    const panel = fixture(() => GroupChatInfoPanel({ target }))
    const props = (attribute: string) => elements(panel.render()).find(el => attribute in el.props)?.props
    const field = (name: 'purpose' | 'notes') => props(`data-group-${name}-input`)!
    const submit = () => props('data-group-context-form')!.onSubmit({ preventDefault: vi.fn() })
    const choose = (label: string) => elements(panel.render()).find(el => el.props.children === label)!.props.onClick()
    return { rpc, update, panel, props, field, submit, choose, target, key }
  }

  it('saves a purpose with the latest notes and routing even before React renders the refresh', async () => {
    const { panel, rpc, update, field, props } = contextFixture()
    field('purpose').onChange({ target: { value: 'my purpose' } })
    const submit = props('data-group-context-form')!.onSubmit
    const latest = { purpose: 'original', notes: 'updated notes', routing: 'lead', leadMemberId: 'bob' } as const
    update(latest)
    const saved = { ...latest, purpose: 'my purpose' }
    rpc.mockResolvedValue({ ok: true, data: { context: saved } })
    submit({ preventDefault: vi.fn() })
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'updateGroupChatContext', ...saved }))
    await vi.waitFor(() => expect(props('data-group-context-saved')).toBeDefined())
    expect(field('purpose').value).toBe(saved.purpose)
    expect(field('notes').value).toBe(latest.notes)
    expect(props('data-group-context-save')!.disabled).toBe(true)
    panel.unmount()
  })

  it.each([false, true])('merges or blocks a save while group logs are still loading, conflict=%s', async conflict => {
    const { panel, rpc, field, props, submit, target, key } = contextFixture()
    const store = useHermesGroupChats.getState
    const room = store().roomsByKey[key]!.state!.room
    const context = { purpose: conflict ? 'other' : 'original', notes: 'new notes', routing: 'lead', leadMemberId: 'bob' }
    let resolveLog!: (response: unknown) => void
    const log = new Promise(resolve => { resolveLog = resolve })
    rpc.mockResolvedValueOnce({ ok: true, data: { room: { ...room, latestSeq: 1 }, context } })
      .mockReturnValueOnce(log)
      .mockResolvedValueOnce({ ok: false, message: 'offline' })
    field('purpose').onChange({ target: { value: 'mine' } })
    const poll = initialGroupState.refreshRoom(target, { silent: true })
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'getGroupChatLog' })))
    expect(field('notes').value).toBe('new notes')
    expect(props('data-group-context-save')!.disabled).toBe(conflict)
    submit()
    if (conflict) {
      expect(props('data-group-context-conflict')).toBeDefined()
      expect(rpc).toHaveBeenCalledTimes(2)
    } else {
      expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({
        ...context, op: 'updateGroupChatContext', purpose: 'mine'
      }))
    }
    resolveLog({ ok: true, data: { events: [{ seq: 1, kind: 'message.user' }], cursor: 1, hasMore: false } })
    await poll
    expect(store().roomsByKey[key]?.cursor).toBe(1)
    expect(field('purpose').value).toBe('mine')
    panel.unmount()
  })

  it('requires another lead choice when only membership changes while the log is loading', async () => {
    const { panel, rpc, props, target, key, submit } = contextFixture()
    const { room, context } = useHermesGroupChats.getState().roomsByKey[key]!.state!
    const select = (label: string) => elements(panel.render()).find(el => el.props['aria-label'] === label)!.props
    select('路由模式').onValueChange('lead')
    expect(select('Lead 成员').value).toBe('alice')
    const oldSubmit = props('data-group-context-form')!.onSubmit
    let resolveLog!: (response: unknown) => void
    const log = new Promise(resolve => { resolveLog = resolve })
    const latestRoom = { ...room, members: room.members.filter(m => m.id !== 'alice'), latestSeq: 1 }
    rpc.mockResolvedValueOnce({ ok: true, data: { room: latestRoom, context } })
      .mockReturnValueOnce(log)
      .mockResolvedValueOnce({ ok: false, message: 'offline' })
    const poll = initialGroupState.refreshRoom(target, { silent: true })
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'getGroupChatLog' })))
    oldSubmit({ preventDefault: vi.fn() })
    expect(select('Lead 成员').value).toBe('')
    expect(props('data-group-context-save')!.disabled).toBe(true)
    expect(rpc).toHaveBeenCalledTimes(2)
    resolveLog({ ok: true, data: { events: [], cursor: 0, hasMore: false } })
    await poll
    select('Lead 成员').onValueChange('bob')
    expect(props('data-group-context-save')!.disabled).toBe(false)
    submit()
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'updateGroupChatContext', leadMemberId: 'bob' }))
    panel.unmount()
  })

  it.each(['保留我的修改', '使用最新内容'])('keeps unrelated edits and retries after resolving a conflict with %s', async choice => {
    const { panel, rpc, update, field, props, submit, choose } = contextFixture()
    field('purpose').onChange({ target: { value: 'my purpose' } })
    field('notes').onChange({ target: { value: 'my notes' } })
    const oldSubmit = props('data-group-context-form')!.onSubmit
    update({ purpose: 'original', notes: 'other notes' })
    oldSubmit({ preventDefault: vi.fn() })
    expect(props('data-group-context-conflict')).toBeDefined()
    expect(props('data-group-context-save')!.disabled).toBe(true)
    expect(field('notes').value).toBe('my notes')
    submit()
    expect(rpc).not.toHaveBeenCalled()
    choose(choice)
    expect(props('data-group-context-conflict')).toBeUndefined()
    expect(props('data-group-context-save')!.disabled).toBe(false)
    const notes = choice === '保留我的修改' ? 'my notes' : 'other notes'
    const saved = { purpose: 'my purpose', notes, routing: 'everyone' }
    rpc.mockResolvedValueOnce({ ok: false, message: 'offline' }).mockResolvedValueOnce({ ok: true, data: { context: saved } })
    submit()
    await vi.waitFor(() => expect(props('data-group-context-error')?.children).toBe('offline'))
    expect(field('notes').value).toBe(notes)
    expect(field('purpose').value).toBe('my purpose')
    submit()
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'updateGroupChatContext', ...saved }))
    await vi.waitFor(() => expect(props('data-group-context-saved')).toBeDefined())
    panel.unmount()
  })

  it('treats lead and routing changes as one setting and never silently picks another lead', () => {
    const { panel, rpc, update, props, submit } = contextFixture()
    const route = () => elements(panel.render()).find(el => el.props['aria-label'] === '路由模式')!.props
    route().onValueChange('lead')
    update({ purpose: 'original', notes: 'original notes', routing: 'lead', leadMemberId: 'bob' })
    expect(props('data-group-context-conflict')).toBeDefined()
    submit()
    expect(rpc).not.toHaveBeenCalled()
    panel.unmount()
  })

  it('shows the current classic directory in chat and details after broadcasts, polling and reopening', async () => {
    const target = {
      group: 'gw', accountId: 'acc', loginVersion: hermesLoginVersion('acc'),
      profile: 'default', roomId: 'classic/demo', classic: true
    }
    const store = useHermesGroupChats.getState
    let count = 1
    const rpc = vi.fn(async (_request: Props) => ({
      ok: true,
      data: {
        unreadProfiles: [],
        rooms: [{
          roomId: target.roomId, profile: target.profile, name: 'Mirror',
          members: [{ id: '1', name: 'member-' + count }],
          recentMessages: Array.from({ length: count }, (_, index) => ({
            seq: index + 1, author: 'Alice', text: 'message-' + (index + 1)
          }))
        }]
      }
    }))
    Object.assign(window, { electron: { hermes: { rpc } } })
    store().syncSources([{ group: target.group, accountId: target.accountId, version: target.loginVersion }])
    await store().refreshDirectory()
    useBotStore.setState({ selectedGroupChat: target })
    const mount = () => fixture(() => GroupChatArea({ target }))
    const details = fixture(() => GroupChatInfoPanel({ target }))
    let chat = mount()
    const messages = () => elements(chat.render()).find(el => el.type === GroupMessageFeed)!.props.events
    expect(messages()).toHaveLength(1)
    count++
    store().handleGroupsChangedEvent(target.accountId)
    await store().refreshDirectory()
    expect(messages().at(-1).text).toBe('message-2')
    count++
    await store().refreshDirectory(undefined, { silent: true })
    expect(messages().at(-1).text).toBe('message-3')
    expect(elements(details.render()).some(el => el.props.children === 'member-3')).toBe(true)
    chat.unmount()
    chat = mount()
    expect(messages().at(-1).text).toBe('message-3')
    expect(rpc.mock.calls.every(([req]) => req.op === 'listGroupChats')).toBe(true)
    chat.unmount()
    details.unmount()
  })

  it('prevents drops and replies in a room with uploads but no send capability', async () => {
    const { target, key, rpc } = roomFixture()
    const snapshot = useHermesGroupChats.getState().roomsByKey[key]!
    useHermesGroupChats.setState({
      roomsByKey: {
        [key]: { ...snapshot, capabilities: { ...snapshot.capabilities!, methods: ['groups.attachment.upload'] } }
      }
    })
    const ui = fixture(() => GroupChatArea({ target }))
    const tree = elements(ui.render())
    const root = tree.find(el => 'data-group-chat-area' in el.props)!
    root.props.onDrop({ preventDefault: vi.fn(), dataTransfer: { files: [new File(['abc'], 'a.txt')] } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rpc).not.toHaveBeenCalled()
    expect(useHermesGroupChats.getState().draftsByKey[key]).toBeUndefined()
    expect(tree.find(el => el.type === GroupMessageFeed)?.props.onReply).toBeUndefined()
    expect(tree.find(el => el.type === GroupComposer)?.props.onAddFiles).toBeUndefined()
    ui.unmount()
  })

  it('checks group permissions again after reading a file and before uploading', async () => {
    const { mount, key, rpc } = roomFixture()
    const current = mount()
    current.composer().onAddFiles([new File(['abc'], 'a.txt')])
    const snapshot = useHermesGroupChats.getState().roomsByKey[key]!
    useHermesGroupChats.setState({
      roomsByKey: {
        [key]: { ...snapshot, capabilities: { ...snapshot.capabilities!, methods: ['groups.attachment.upload'] } }
      }
    })
    await vi.waitFor(() => expect(current.composer().attachments[0]?.status).toBe('error'))
    expect(rpc).not.toHaveBeenCalled()
    current.unmount()
  })

  it('replaces only auto-added reply mentions and clears them in the sent payload after remount', async () => {
    const { target, rpc, mount } = roomFixture()
    rpc.mockImplementation(async request => ({ ok: true, data: { accepted: true, clientEventId: request.eventId } }))
    const ui = fixture(() => GroupChatArea({ target }))
    const composer = () => elements(ui.render()).find(el => el.type === GroupComposer)!.props
    const reply = (handle: string) => elements(ui.render()).find(el => el.type === GroupMessageFeed)!.props.onReply({
      handle, author: handle, eventId: 'evt-' + handle, preview: 'hello'
    })
    composer().onChange('check @bob')
    reply('alice')
    composer().onChange('@alice check @bob please')
    reply('bob')
    expect(composer().value).toBe('@bob check @bob please')
    reply('alice')
    expect(composer().value).toBe('@alice check @bob please')
    ui.unmount()
    const current = mount()
    current.composer().onClearReply()
    await current.composer().onSend()
    expect(rpc.mock.calls[0]?.[0]).toMatchObject({ op: 'sendGroupChatMessage', text: 'check @bob please' })
    expect(rpc.mock.calls[0]?.[0]).not.toHaveProperty('threadId')
    current.unmount()
  })

  it('preserves manually typed and retyped mentions on cancel', () => {
    const room = roomFixture().mount()
    room.composer().onChange('@alice hi')
    room.reply()
    room.composer().onClearReply()
    expect(room.composer().value).toBe('@alice hi')
    room.composer().onChange('hello')
    room.reply()
    room.composer().onChange('hello')
    room.composer().onChange('@alice hello')
    room.composer().onClearReply()
    expect(room.composer().value).toBe('@alice hello')
    room.unmount()
  })

  it.each([
    [1, '@alice check'], [4, '@alice check'], [1, '@alice: check'], [2, '(@alice) check'], [1, '@alice.']
  ] as const)('completes a mention at caret %i in %s without retargeting @all or keeping suffixes', (position, initial) => {
    const { target, key } = roomFixture()
    const room = useHermesGroupChats.getState().roomsByKey[key]!.state!.room
    let value: string = initial
    const onSend = vi.fn()
    const ui = fixture(() => GroupComposer({
      room, group: target.group, bots: [], value, onChange: text => { value = text }, onSend
    }))
    const input = () => elements(ui.render()).find(el => el.type === 'textarea')!.props
    input().onFocus({ currentTarget: { selectionStart: position, value } })
    expect(input()['aria-expanded']).toBe(true)
    input().onKeyDown({ key: 'Enter', preventDefault: vi.fn(), nativeEvent: {} })
    expect(value).toBe(initial)
    expect(input()['aria-expanded']).toBe(false)
    expect(onSend).not.toHaveBeenCalled()
    ui.unmount()
  })

  it.each([['chat', GroupChatArea], ['details', GroupChatInfoPanel]] as const)('protects the member edit baseline in %s', async (_, View) => {
    const { target, rpc, setRoom } = roomFixture()
    rpc.mockResolvedValue({ ok: false, message: 'save rejected' })
    const view = fixture(() => View({ target }))
    const props = () => elements(view.render()).find(el => el.type === GroupMembersDialog)!.props as GroupMembersDialogProps
    props().onOpenChange(true)
    let input = props()
    const dialog = fixture(() => GroupMembersDialog(input))
    const checkboxes = () => elements(dialog.render()).filter(el => el.props.type === 'checkbox')
    const submit = () => elements(dialog.render()).find(el => el.type === 'form')!.props.onSubmit({ preventDefault: vi.fn() })
    checkboxes()[2]!.props.onChange()
    expect(checkboxes().map(el => el.props.checked)).toEqual([true, true, true, false])
    setRoom(11, ['alice', 'bob', 'dan'])
    // A submit dispatched before React renders the refresh must still use the original revision.
    await expect(input.onSubmit([
      { memberId: 'alice', handle: 'alice', profile: 'alice' },
      { memberId: 'bob', handle: 'bob', profile: 'bob' }
    ], 10)).rejects.toThrow('群聊信息已更新')
    input = props()
    expect(elements(dialog.render()).find(el => el.props.role === 'alert')?.props.children).toContain('群聊信息已更新')
    expect(elements(dialog.render().props.footer).find(el => el.props.type === 'submit')!.props.disabled).toBe(true)
    submit()
    expect(rpc).not.toHaveBeenCalled()
    input.onOpenChange(false)
    input = props()
    dialog.render()
    input.onOpenChange(true)
    input = props()
    dialog.render()
    expect(checkboxes().map(el => el.props.checked)).toEqual([true, true, false, true])
    checkboxes()[2]!.props.onChange()
    submit()
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
    const request = rpc.mock.calls[0]![0]
    expect(request).toMatchObject({ op: 'updateGroupChatMembers', expectedRevision: 11 })
    expect(request.members.map((member: Props) => member.profile)).toEqual(['alice', 'bob', 'dan', 'carol'])
    dialog.unmount()
    view.unmount()
  })

  it.each([true, false])('settles a send after remount in the original room only (accepted=%s)', async accepted => {
    const { mount, rpc } = roomFixture()
    let release!: () => void
    const ack = new Promise<void>(resolve => { release = resolve })
    const sends: Props[] = []
    rpc.mockImplementation(async request => {
      if (request.op === 'uploadGroupChatAttachment') return { ok: true, data: { attachmentId: 'uploaded' } }
      sends.push(request)
      await ack
      if (!accepted && sends.length === 1) return { ok: false, admitted: false, message: '群聊未受理' }
      return { ok: true, data: { accepted: true, clientEventId: request.eventId } }
    })
    const original = mount()
    original.composer().onChange('@alice-2 check')
    original.reply()
    expect(original.composer().value).toBe('@alice @alice-2 check')
    original.reply()
    expect(original.composer().value).toBe('@alice @alice-2 check')
    original.composer().onAddFiles([new File(['abc'], 'sample.txt', { type: 'text/plain' })])
    original.unmount()
    const other = mount('room-b')
    expect(other.composer()).toMatchObject({ value: '', attachments: [], replyTo: undefined })
    other.composer().onChange('other draft')
    const sending = mount()
    await vi.waitFor(() => expect(sending.composer().attachments[0]?.status).toBe('ready'))
    expect(sending.composer().replyTo?.threadId).toBe('thread-1')
    const completed = sending.composer().onSend()
    await vi.waitFor(() => expect(sends).toHaveLength(1))
    sending.unmount()
    const current = mount()
    expect(current.composer().pendingSend?.status).toBe('sending')
    release()
    await completed
    if (!accepted) {
      expect(current.composer()).toMatchObject({
        error: '群聊未受理', value: '@alice @alice-2 check',
        attachments: [{ status: 'ready' }], replyTo: { threadId: 'thread-1' }
      })
      await current.composer().onSend()
    }
    expect(current.composer()).toMatchObject({ value: '', attachments: [], replyTo: undefined, error: undefined })
    await current.composer().onSend()
    expect(sends).toHaveLength(accepted ? 1 : 2)
    for (const request of sends) {
      expect(request).toMatchObject({
        op: 'sendGroupChatMessage', roomId: 'room-a', text: '@alice @alice-2 check',
        threadId: 'thread-1', attachments: [{ attachmentId: 'uploaded' }]
      })
    }
    expect(other.composer()).toMatchObject({ value: 'other draft', error: undefined })
    current.unmount()
    other.unmount()
  })

  it.each([true, false])('does not settle a fresh draft from an old login response (accepted=%s)', async accepted => {
    const { target, rpc, mount } = roomFixture()
    let release!: () => void
    const ack = new Promise<void>(resolve => { release = resolve })
    rpc.mockImplementation(async request => {
      await ack
      return accepted ? { ok: true, data: { accepted, clientEventId: request.eventId } }
        : { ok: false, admitted: false, message: '旧登录失败' }
    })
    const view = mount()
    view.composer().onChange('same text')
    const sent = view.composer().onSend()
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
    view.unmount()
    invalidateHermesLogin([target.accountId])
    const fresh = roomFixture().mount()
    expect(fresh.composer().value).toBe('')
    fresh.composer().onChange('same text')
    release()
    await sent
    expect(fresh.composer()).toMatchObject({ value: 'same text', error: undefined, pendingSend: undefined })
    fresh.unmount()
  })

  it.each(['remove', 'logout', 'reset'])('does not start an upload after %s while reading', async action => {
    const { target, rpc, mount } = roomFixture()
    const view = mount()
    let finish!: (value: ArrayBuffer) => void
    const read = new Promise<ArrayBuffer>(resolve => { finish = resolve })
    const file = new File(['x'], 'file.txt', { type: 'text/plain' })
    vi.spyOn(file, 'arrayBuffer').mockReturnValue(read)
    view.composer().onAddFiles([file])
    const item = view.composer().attachments[0]
    expect(item.status).toBe('uploading')
    if (action === 'remove') view.composer().onRemoveAttachment(item.id)
    if (action === 'logout') invalidateHermesLogin([target.accountId])
    if (action === 'reset') useHermesGroupChats.getState().reset()
    finish(new ArrayBuffer(1))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rpc).not.toHaveBeenCalled()
    expect(view.composer().attachments).toEqual([])
    view.unmount()
  })

  it.each([['chat', GroupChatArea], ['details', GroupChatInfoPanel]] as const)('preserves member selections while rechecking an uncached representative in %s', async (_, View) => {
    const { target, key, rpc } = roomFixture()
    const store = useHermesGroupChats.getState
    const room = store().roomsByKey[key]!.state!.room
    const source = (accountId: string) => ({ group: target.group, accountId, version: hermesLoginVersion(accountId) })
    const second = source('other')
    const editable = { ...store().roomsByKey[key]!.capabilities!, methods: ['groups.members.update', 'groups.disband'] }
    const readOnly = { ...editable, methods: ['groups.create'] }
    let reply!: (response: unknown) => void
    const gate = new Promise(resolve => { reply = resolve })
    rpc.mockImplementation(async req => {
      if (req.op === 'listGroupChats') return { ok: true, data: { rooms: [room], unreadProfiles: [] } }
      if (req.op === 'getGroupChatState') return { ok: true, data: { room } }
      if (req.op === 'getGroupChatLog') return { ok: true, data: { events: [], cursor: 0, hasMore: false } }
      if (req.op === 'getGroupChatCapabilities') return req.accountId === target.accountId ? { ok: true, data: editable } : gate
      return { ok: false, message: 'offline' }
    })
    store().syncSources([source(target.accountId)])
    await initialGroupState.refreshCapabilities(target.accountId, target.profile)
    await initialGroupState.refreshRoom(target)
    let current = target
    const ui = fixture(() => View({ target: current }))
    const props = () => elements(ui.render()).find(el => el.type === GroupMembersDialog)!.props as GroupMembersDialogProps
    const confirm = () => elements(ui.render()).find(el => el.type === GroupDisbandDialog)!.props.onConfirm
    props().onOpenChange(true)
    let input = props()
    const dialog = fixture(() => GroupMembersDialog(input))
    const checkboxes = () => elements(dialog.render()).filter(el => el.props.type === 'checkbox')
    checkboxes()[2]!.props.onChange()
    const saves = () => rpc.mock.calls.filter(([r]) => ['updateGroupChatMembers', 'disbandGroupChat'].includes(r.op))
    const oldConfirm = confirm()
    store().syncSources([second])
    await input.onSubmit([], 10)
    await oldConfirm()
    current = { ...target, accountId: second.accountId, loginVersion: second.version }
    const refresh = initialGroupState.refreshCapabilities(current.accountId, current.profile)
    await initialGroupState.refreshRoom(current)
    input = props()
    expect(input.open).toBe(true)
    expect(checkboxes()[2]!.props.checked).toBe(true)
    expect(elements(dialog.render().props.footer).find(el => el.props.type === 'submit')!.props.disabled).toBe(true)
    await input.onSubmit([], 10)
    expect(saves()).toHaveLength(0)
    reply({ ok: true, data: editable })
    await refresh
    input = props()
    expect(checkboxes().map(el => el.props.checked)).toEqual([true, true, true, false])
    elements(dialog.render()).find(el => el.type === 'form')!.props.onSubmit({ preventDefault: vi.fn() })
    expect(saves().map(([r]) => [r.accountId, r.members.map((m: Props) => m.profile)])).toEqual([['other', ['alice', 'bob', 'carol']]])
    const currentConfirm = confirm()
    rpc.mockResolvedValueOnce({ ok: true, data: readOnly })
    await initialGroupState.refreshCapabilities(current.accountId, current.profile, true)
    await input.onSubmit([], 10)
    await currentConfirm()
    expect(saves()).toHaveLength(1)
    input = props()
    expect(input.disabledReason).toBeTruthy()
    dialog.unmount()
    ui.unmount()
  })

  it.each([
    [true, false], [true, true], [false, false], [false, true]
  ] as const)('keeps plain text available only for legacy rooms across handover (legacy=%s, reconnect=%s)', async (legacy, reconnect) => {
    const { target, key, rpc } = roomFixture()
    const store = useHermesGroupChats.getState
    const room = store().roomsByKey[key]!.state!.room
    const source = (accountId: string) => ({ group: target.group, accountId, version: hermesLoginVersion(accountId) })
    const second = source('other')
    const next = { ...target, accountId: second.accountId, loginVersion: second.version }
    const result = legacy ? { ok: false, status: 501, message: 'unsupported' } : { ok: true, data: { methods: ['groups.create'] } }
    rpc.mockImplementation(async req => {
      if (req.op === 'listGroupChats') return { ok: true, data: { rooms: [room], unreadProfiles: [] } }
      if (req.op === 'getGroupChatState') return { ok: true, data: { room } }
      if (req.op === 'getGroupChatLog') return { ok: true, data: { events: [], cursor: 0, hasMore: false } }
      if (req.op === 'getGroupChatCapabilities') return result
      if (req.op === 'sendGroupChatMessage') return { ok: true, data: { accepted: true, clientEventId: req.eventId } }
      return { ok: false, message: 'offline' }
    })
    const ids = [target.accountId, second.accountId]
    useBotStore.setState({
      bots: ids.map(id => ({
        id, name: id, emoji: '', description: '', platformId: 'hermes', groupId: 'work',
        accountIds: [id], activeAccountId: id, memory: [], notes: '', unread: 0, createdAt: 1,
        hermesFace: { group: target.group, profile: id, accountId: id, title: id, shape: 'blob', color: 'blue', animated: false }
      })),
      accounts: Object.fromEntries(ids.map(id => [id, {
        id, platformId: 'hermes', displayName: id, handle: id, status: 'online'
      }]))
    })
    useHermesGroupChats.setState({ roomsByKey: {} })
    store().syncSources([source(target.accountId)])
    await initialGroupState.refreshCapabilities(target.accountId, target.profile)
    await initialGroupState.refreshRoom(target)
    useBotStore.getState().selectGroupChat(target)
    const view = fixture(() => GroupChatArea({ target: useBotStore.getState().selectedGroupChat! }))
    const composer = () => elements(view.render()).find(el => el.type === GroupComposer)!.props
    expect(composer().canSend).toBe(legacy)
    if (legacy) composer().onChange('keep this draft')
    if (reconnect) store().syncSources([])
    store().syncSources([second])
    expect(useBotStore.getState().selectedGroupChat).toEqual(next)
    await initialGroupState.refreshRoom(next)
    expect(composer().canSend).toBe(legacy)
    const sends = () => rpc.mock.calls.filter(([r]) => r.op === 'sendGroupChatMessage')
    if (!legacy) {
      composer().onChange('keep this draft')
      await composer().onSend()
    }
    expect(sends()).toHaveLength(0)
    await initialGroupState.refreshCapabilities(next.accountId, next.profile, true)
    await initialGroupState.refreshRoom(next)
    expect(composer().canSend).toBe(legacy)
    if (legacy) {
      expect(composer().value).toBe('keep this draft')
      await composer().onSend()
      expect(sends().map(([r]) => [r.accountId, r.text])).toEqual([['other', 'keep this draft']])
    }
    view.unmount()
  })

  it('keeps retrying the original event after a read-only create-dialog probe, but respects a room downgrade', async () => {
    const { target, rpc, mount } = roomFixture()
    const caps = { methods: ['groups.send', 'groups.attachment.upload'] }
    const readOnly = { methods: ['groups.create'] }
    let writable = true
    rpc.mockImplementation(async req => req.op === 'getGroupChatCapabilities'
      ? { ok: true, data: writable && req.profile === target.profile ? caps : readOnly }
      : { ok: false, message: 'timeout' })
    const refresh = initialGroupState.refreshCapabilities
    await refresh(target.accountId, target.profile)
    const ui = mount()
    ui.composer().onChange('first')
    await ui.composer().onSend()
    const pending = ui.composer().pendingSend
    expect(pending.status).toBe('uncertain')
    ui.unmount()
    await refresh(target.accountId, undefined, true)
    const next = mount()
    expect(next.composer()).toMatchObject({ canSend: true, canUploadAttachment: true })
    await next.composer().onRetryPending()
    const retry = next.composer().onRetryPending
    writable = false
    await refresh(target.accountId, target.profile, true)
    expect(next.composer()).toMatchObject({ canSend: false, canUploadAttachment: false })
    await retry()
    expect(rpc.mock.calls.filter(([req]) => req.op === 'sendGroupChatMessage').map(([req]) => req.eventId))
      .toEqual([pending.eventId, pending.eventId])
    next.unmount()
  })

  it('ignores an upload reply after removal even if the file was added again', async () => {
    const { rpc, mount } = roomFixture()
    let release!: (result: unknown) => void
    rpc.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      .mockResolvedValueOnce({ ok: true, data: { attachmentId: 'new' } })
    const view = mount()
    const file = new File(['x'], 'file.txt', { type: 'text/plain' })
    view.composer().onAddFiles([file])
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
    view.composer().onRemoveAttachment(view.composer().attachments[0].id)
    view.composer().onAddFiles([file])
    await vi.waitFor(() => expect(view.composer().attachments[0].attachment?.attachmentId).toBe('new'))
    release({ ok: true, data: { attachmentId: 'obsolete' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(view.composer().attachments).toMatchObject([{ attachment: { attachmentId: 'new' } }])
    view.unmount()
  })
})
