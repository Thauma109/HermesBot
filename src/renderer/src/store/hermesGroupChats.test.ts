import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  HermesGroupChat,
  HermesGroupChatCapabilities,
  HermesGroupChatEvent,
  HermesGroupChatLog,
  HermesGroupChatState
} from '@shared/ipc'
import type { RoomSource } from '@/components/sidebar/groupChatDirectory'
import { isBotForeground } from '@/lib/selectors'
import { pollBackgroundSidebarSessions } from '@/services/hermesProfiles'
import type { Bot, BotAccount, BotGroup } from '@/types'
import { useBotStore, type SelectedGroupChat } from './botStore'
import { hermesLoginVersion, invalidateHermesLogin } from './hermesLogin'
import {
  deriveGroupChatLiveSummary,
  groupChatCapabilityKey,
  groupChatKey,
  useHermesGroupChats
} from './hermesGroupChats'

function makeAccount(id: string, extra: Partial<BotAccount> = {}): BotAccount {
  return {
    id,
    platformId: 'hermes',
    displayName: id,
    handle: id,
    status: 'online',
    ...extra
  }
}

function makeBot(id: string, accountId: string, group: string, profile: string, extra: Partial<Bot> = {}): Bot {
  return {
    id,
    name: id,
    emoji: '🤖',
    description: '',
    platformId: 'hermes',
    groupId: 'g-work',
    accountIds: [accountId],
    activeAccountId: accountId,
    activeSessionId: `sess-${id}`,
    hermesFace: {
      group,
      accountId,
      profile,
      title: id,
      shape: 'circle',
      color: '#4488ff',
      animated: false
    },
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...extra
  }
}

function makeSource(group = 'gw-1', accountId = 'acc-1'): RoomSource {
  return { group, accountId, version: hermesLoginVersion(accountId) }
}

function makeTarget(group = 'gw-1', accountId = 'acc-1', profile = 'default', roomId = 'room-1'): SelectedGroupChat {
  return {
    group,
    accountId,
    loginVersion: hermesLoginVersion(accountId),
    profile,
    roomId
  }
}

function makeRoom(roomId = 'room-1', profile = 'default', extra: Partial<HermesGroupChat> = {}): HermesGroupChat {
  return {
    roomId,
    profile,
    name: '研发讨论组',
    members: [
      { id: 'm1', name: '规划师', profile: 'default', handle: 'planner' },
      { id: 'm2', name: '写手', profile: 'writer', handle: 'writer' }
    ],
    revision: 1,
    latestSeq: 2,
    authorityEpoch: 1,
    updatedAt: 1000,
    ...extra
  }
}

function makeRoomState(room: HermesGroupChat, extra: Partial<HermesGroupChatState> = {}): HermesGroupChatState {
  return {
    room,
    context: { purpose: '对齐架构', notes: '注意兼容', routing: 'auto' },
    changeEvents: true,
    ...extra
  }
}

function makeEvent(seq: number, extra: Partial<HermesGroupChatEvent> = {}): HermesGroupChatEvent {
  return {
    seq,
    eventId: `evt-${seq}`,
    kind: seq % 2 === 1 ? 'message.user' : 'message.member',
    author: seq % 2 === 1 ? '我' : '规划师',
    actorKind: seq % 2 === 1 ? 'user' : 'member',
    text: `message ${seq}`,
    createdAt: 1_700_000_000_000 + seq * 1000,
    ...extra
  }
}

function makeLog(events: HermesGroupChatEvent[], extra: Partial<HermesGroupChatLog> = {}): HermesGroupChatLog {
  return {
    messages: events.map((ev) => ({
      seq: ev.seq,
      author: ev.author ?? '我',
      ...(ev.memberId ? { memberId: ev.memberId } : {}),
      text: ev.text ?? '',
      createdAt: ev.createdAt
    })),
    events,
    cursor: extra.cursor ?? (events.at(-1)?.seq ?? 0),
    hasMore: extra.hasMore ?? false,
    epoch: extra.epoch ?? 1
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const initialBotStore = useBotStore.getState()

describe('useHermesGroupChats & foreground isolation', () => {
  const rpc = vi.fn()
  const clearAuth = vi.fn().mockResolvedValue(undefined)

  beforeEach(() => {
    rpc.mockReset()
    clearAuth.mockClear()
    vi.stubGlobal('window', {
      electron: {
        hermes: { rpc, clearAuth }
      }
    })
    useHermesGroupChats.getState().reset()
    const groups: BotGroup[] = [{ id: 'g-work', name: 'Workspace' }]
    const bot1 = makeBot('bot-1', 'acc-1', 'gw-1', 'default')
    const bot2 = makeBot('bot-2', 'acc-2', 'gw-2', 'default')
    useBotStore.setState({
      ...initialBotStore,
      groups,
      bots: [bot1, bot2],
      accounts: {
        'acc-1': makeAccount('acc-1'),
        'acc-2': makeAccount('acc-2')
      },
      messages: { 'bot-1': [], 'bot-2': [] },
      selectedBotId: 'bot-1',
      selectedGroupChat: null,
      settingsOpen: false,
      activeDocument: null,
      infoPanelOpen: true
    })
  })

  afterEach(() => {
    useHermesGroupChats.getState().reset()
    useBotStore.setState(initialBotStore)
    vi.unstubAllGlobals()
  })

  it('does not let a list started before creation evict the new selection and draft', async () => {
    const store = useHermesGroupChats.getState
    const target = makeTarget()
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const old = deferred<unknown>()
    const followUp = deferred<unknown>()
    const started = deferred<void>()
    const room = makeRoom()
    rpc.mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ ok: true, data: { room } })
      .mockImplementationOnce(() => { started.resolve(); return followUp.promise })
    store().syncSources([makeSource()])
    const result = await store().createRoom({
      ...target, name: room.name, members: room.members.map(m => ({ memberId: m.id, profile: m.profile!, handle: m.handle! }))
    })
    expect(result.ok).toBe(true)
    useBotStore.getState().selectGroupChat(target)
    store().editDraft(target, draft => ({ ...draft, text: 'keep' }))
    old.resolve({ ok: true, data: { rooms: [], unreadProfiles: [] } })
    await started.promise
    expect(store().directories[target.group]?.rooms).toEqual([room])
    followUp.resolve({ ok: true, data: { rooms: [room], unreadProfiles: [] } })
    await vi.waitFor(() => expect(store().directories[target.group]?.loaded).toBe(true))
    expect(useBotStore.getState().selectedGroupChat).toEqual(target)
    expect(store().draftsByKey[key]?.text).toBe('keep')
    rpc.mockResolvedValueOnce({ ok: true, data: { rooms: [], unreadProfiles: [] } })
    await store().refreshDirectory(target.group)
    expect(store().draftsByKey[key]).toBeUndefined()
  })

  it.each(['sending', 'uncertain'])('retains the %s draft through same-login recovery and reconciles its original ID', async status => {
    const store = useHermesGroupChats.getState
    const target = makeTarget()
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const gate = deferred<unknown>()
    const dispatched = deferred<string>()
    rpc.mockImplementationOnce(req => { dispatched.resolve(req.eventId); return gate.promise })
    useBotStore.getState().selectGroupChat(target)
    useBotStore.setState({ settingsOpen: true })
    store().editDraft(target, draft => ({ ...draft, text: 'keep' }))
    const sending = store().sendDraft(target)
    const eventId = await dispatched.promise
    if (status === 'uncertain') {
      gate.resolve({ ok: false, message: 'timeout' })
      await sending
    }
    invalidateHermesLogin(['acc-2'], true)
    expect(store().pendingSends[key]).toMatchObject({ status, eventId })
    invalidateHermesLogin([target.accountId], true)
    const current = makeTarget()
    expect(useBotStore.getState().selectedGroupChat).toEqual(current)
    expect(useBotStore.getState().settingsOpen).toBe(true)
    gate.resolve({ ok: true, data: { accepted: true, clientEventId: eventId } })
    await sending
    expect(store().pendingSends[key]).toMatchObject({ status: 'uncertain', eventId })
    expect(store().draftsByKey[key]).toMatchObject({ text: 'keep' })
    expect(rpc).toHaveBeenCalledTimes(1)
    rpc.mockResolvedValueOnce({ ok: true, data: makeRoomState(makeRoom()) })
      .mockResolvedValueOnce({ ok: true, data: makeLog([makeEvent(1, { eventId })]) })
    await store().refreshRoom(current)
    expect(store().pendingSends[key]).toBeUndefined()
    expect(store().draftsByKey[key]).toBeUndefined()
    expect(store().confirmedPendingByKey[key]?.eventId).toBe(eventId)
    store().editDraft(current, draft => ({ ...draft, text: 'another' }))
    invalidateHermesLogin([target.accountId])
    expect(store().draftsByKey[key]).toBeUndefined()
    expect(useBotStore.getState().selectedGroupChat).toBeNull()
  })

  it('keeps a draft through marked auth expiry but retires the old upload on recovery', async () => {
    const store = useHermesGroupChats.getState
    const target = makeTarget()
    const key = groupChatKey(target.group, target.profile, target.roomId)
    store().editDraft(target, draft => ({ ...draft, text: 'keep', attachments: [
      { id: 'f', name: 'f', mime: 'text/plain', size: 1, status: 'uploading' }
    ] }))
    useBotStore.getState().markAccountAuthExpired([target.accountId], 'expired')
    rpc.mockResolvedValueOnce({ ok: false, status: 401, code: 'auth-expired' })
    await store().refreshRoom(target)
    invalidateHermesLogin([target.accountId], true)
    expect(store().draftsByKey[key]).toMatchObject({ text: 'keep', attachments: [{ status: 'error' }] })
    rpc.mockResolvedValueOnce({ ok: false, status: 403, code: 'permission_denied' })
    await store().refreshRoom(makeTarget())
    expect(store().draftsByKey[key]).toBeUndefined()
  })

  it('honors an explicit 403 even when the account is also marked expired', async () => {
    const store = useHermesGroupChats.getState
    const target = makeTarget()
    const key = groupChatKey(target.group, target.profile, target.roomId)
    store().editDraft(target, draft => ({ ...draft, text: 'not accessible' }))
    useBotStore.getState().markAccountAuthExpired([target.accountId], 'expired')
    rpc.mockResolvedValueOnce({ ok: false, status: 403 })
    await store().refreshRoom(target)
    expect(store().draftsByKey[key]).toBeUndefined()
    invalidateHermesLogin([target.accountId])
  })

  it('keeps a confirmed event while an older log page fills the gap and verification goes offline', async () => {
    const store = useHermesGroupChats.getState
    const target = makeTarget()
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const log = deferred<unknown>()
    const started = deferred<void>()
    rpc.mockResolvedValueOnce({ ok: true, data: makeRoomState(makeRoom('room-1', 'default', { latestSeq: 1 })) })
      .mockResolvedValueOnce({ ok: true, data: makeLog([makeEvent(1)]) })
      .mockResolvedValueOnce({ ok: true, data: { methods: [] } })
      .mockResolvedValueOnce({ ok: true, data: makeRoomState(makeRoom()) })
      .mockImplementationOnce(() => { started.resolve(); return log.promise })
      .mockImplementationOnce(req => ({ ok: true, data: {
        clientEventId: req.eventId, accepted: true, event: makeEvent(3, { text: 'confirmed' })
      } }))
      .mockResolvedValueOnce({ ok: false, message: 'offline' })
    await store().refreshRoom(target)
    const poll = store().refreshRoom(target)
    await started.promise
    store().editDraft(target, draft => ({ ...draft, text: 'confirmed' }))
    await store().sendDraft(target)
    expect(store().roomsByKey[key]?.events.map(e => e.seq)).toEqual([1, 3])
    log.resolve({ ok: true, data: makeLog([makeEvent(2)]) })
    await poll
    await vi.waitFor(() => expect(store().roomsByKey[key]?.error).toBe('offline'))
    expect(store().roomsByKey[key]?.events.map(e => e.seq)).toEqual([1, 2, 3])
    expect(store().draftsByKey[key]).toBeUndefined()
  })

  it('does not infer a rewind from a poll begun before a receipt advanced the cursor', async () => {
    const store = useHermesGroupChats.getState
    const target = makeTarget()
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const old = deferred<unknown>()
    const original = makeRoomState(makeRoom())
    rpc.mockResolvedValueOnce({ ok: true, data: original })
      .mockResolvedValueOnce({ ok: true, data: makeLog([makeEvent(1), makeEvent(2)]) })
      .mockResolvedValueOnce({ ok: true, data: { methods: [] } })
      .mockReturnValueOnce(old.promise)
      .mockImplementationOnce(req => ({ ok: true, data: {
        clientEventId: req.eventId, accepted: true, event: makeEvent(3)
      } }))
      .mockResolvedValue({ ok: false, message: 'offline' })
    await store().refreshRoom(target)
    const poll = store().refreshRoom(target)
    await store().sendMessage(target, { text: 'message 3' })
    old.resolve({ ok: true, data: original })
    await poll
    await vi.waitFor(() => expect(store().roomsByKey[key]?.error).toBe('offline'))
    expect(store().roomsByKey[key]?.events.map(e => e.seq)).toEqual([1, 2, 3])
    expect(store().roomsByKey[key]?.cursor).toBe(3)
  })

  it('does not roll back saved context when an older poll finishes before a failed verification', async () => {
    const store = useHermesGroupChats.getState
    const target = makeTarget()
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const old = deferred<unknown>()
    const context = { notes: 'saved', purpose: 'purpose' }
    rpc.mockResolvedValueOnce({ ok: true, data: makeRoomState(makeRoom()) })
      .mockResolvedValueOnce({ ok: true, data: makeLog([makeEvent(1), makeEvent(2)]) })
      .mockResolvedValueOnce({ ok: true, data: { methods: [] } })
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ ok: true, data: { context } })
      .mockResolvedValueOnce({ ok: false, message: 'offline' })
    await store().refreshRoom(target)
    const poll = store().refreshRoom(target)
    expect((await store().updateContext(target, context)).ok).toBe(true)
    expect(store().roomsByKey[key]?.state?.context).toEqual(context)
    old.resolve({ ok: true, data: makeRoomState(makeRoom()) })
    await poll
    await vi.waitFor(() => expect(store().roomsByKey[key]?.error).toBe('offline'))
    expect(store().roomsByKey[key]?.state?.context).toEqual(context)
  })

  it('does not replace newer settings when a previous save settles late', async () => {
    const store = useHermesGroupChats.getState
    const target = makeTarget()
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const write = deferred<unknown>()
    const saved = { purpose: 'my purpose', notes: 'earlier notes' }
    const latest = { purpose: 'my purpose', notes: 'later notes' }
    rpc.mockResolvedValueOnce({ ok: true, data: makeRoomState(makeRoom()) })
      .mockResolvedValueOnce({ ok: true, data: makeLog([makeEvent(1), makeEvent(2)]) })
      .mockResolvedValueOnce({ ok: true, data: { methods: ['groups.context'] } })
      .mockReturnValueOnce(write.promise)
      .mockResolvedValueOnce({ ok: true, data: makeRoomState(makeRoom(), { context: latest }) })
      .mockResolvedValueOnce({ ok: false, message: 'offline' })
    await store().refreshRoom(target)
    const save = store().updateContext(target, saved)
    await store().refreshRoom(target)
    expect(store().roomsByKey[key]?.state?.context).toEqual(latest)
    write.resolve({ ok: true, data: { context: saved } })
    expect(await save).toMatchObject({ ok: false, stale: true })
    await vi.waitFor(() => expect(store().roomsByKey[key]?.error).toBe('offline'))
    expect(store().roomsByKey[key]?.state?.context).toEqual(latest)
  })

  it('rejects a late confirmation naming a lead who left before the response', async () => {
    const store = useHermesGroupChats.getState
    const target = makeTarget()
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const write = deferred<unknown>()
    const initial = makeRoomState(makeRoom())
    const remaining = initial.room.members.filter(member => member.id !== 'm1')
    const saved = { ...initial.context!, routing: 'lead', leadMemberId: 'm1' } as const
    rpc.mockResolvedValueOnce({ ok: true, data: initial })
      .mockResolvedValueOnce({ ok: true, data: makeLog([makeEvent(1), makeEvent(2)]) })
      .mockResolvedValueOnce({ ok: true, data: { methods: ['groups.context'] } })
      .mockReturnValueOnce(write.promise)
      .mockResolvedValueOnce({ ok: true, data: makeRoomState({ ...initial.room, members: remaining }) })
      .mockResolvedValueOnce({ ok: false, message: 'offline' })
    await store().refreshRoom(target)
    const save = store().updateContext(target, saved)
    await store().refreshRoom(target)
    expect(store().roomsByKey[key]?.state?.room.members).toEqual(remaining)
    write.resolve({ ok: true, data: { context: saved } })
    expect(await save).toMatchObject({ ok: false, stale: true })
    await vi.waitFor(() => expect(store().roomsByKey[key]?.error).toBe('offline'))
    expect(store().roomsByKey[key]?.state?.context).toEqual(initial.context)
  })

  it('rejecting a later log page after logout cannot restore the first page or its live state', async () => {
    const store = useHermesGroupChats.getState
    const target = makeTarget()
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const log = deferred<unknown>()
    const started = deferred<void>()
    rpc.mockResolvedValueOnce({ ok: true, data: makeRoomState(makeRoom()) })
      .mockResolvedValueOnce({ ok: true, data: makeLog([makeEvent(1)], { hasMore: true }) })
      .mockImplementationOnce(() => { started.resolve(); return log.promise })
    const poll = store().refreshRoom(target)
    await started.promise
    invalidateHermesLogin([target.accountId])
    log.reject(new Error('offline'))
    await poll
    expect(store().roomsByKey[key]).toBeUndefined()
    expect(store().liveByKey[key]).toBeUndefined()
  })

  it('merges directory updates, preserves unreadProfiles rooms without surfacing an error, and clears denied gateways', async () => {
    const writerRoom = makeRoom('room-w', 'writer', { name: '写作小组', updatedAt: 2000 })
    const defaultRoom = makeRoom('room-d', 'default', { name: '默认小组', updatedAt: 1000 })
    const source = makeSource('gw-1', 'acc-1')

    rpc
      .mockResolvedValueOnce({ ok: true, data: { rooms: [writerRoom, defaultRoom], unreadProfiles: [] } })
      .mockResolvedValueOnce({ ok: true, data: { rooms: [defaultRoom], unreadProfiles: ['writer'] } })
      .mockResolvedValueOnce({ ok: false, status: 403, code: 'permission_denied', message: 'Forbidden' })

    useHermesGroupChats.getState().syncSources([source])
    await vi.waitFor(() => {
      expect(useHermesGroupChats.getState().directories['gw-1']?.loaded).toBe(true)
    })
    expect(useHermesGroupChats.getState().directories['gw-1']?.rooms.map((r) => r.roomId)).toEqual(['room-w', 'room-d'])
    expect(useHermesGroupChats.getState().directories['gw-1']?.issue).toBeUndefined()

    // Partial read: writer profile unreadable -> cached writerRoom stays, issue stays undefined
    await useHermesGroupChats.getState().refreshDirectory('gw-1')
    const afterPartial = useHermesGroupChats.getState().directories['gw-1']!
    expect(afterPartial.rooms.map((r) => r.roomId)).toEqual(['room-w', 'room-d'])
    expect(afterPartial.unreadProfiles).toEqual(['writer'])
    expect(afterPartial.issue).toBeUndefined()

    // Select a room in gw-1, then get 403 -> clears rooms, snapshots and selection
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-d')
    useBotStore.getState().selectGroupChat(target)
    await useHermesGroupChats.getState().refreshDirectory('gw-1')
    const afterDenied = useHermesGroupChats.getState().directories['gw-1']!
    expect(afterDenied.rooms).toEqual([])
    expect(afterDenied.issue).toBe('failed')
    expect(useBotStore.getState().selectedGroupChat).toBeNull()
  })

  it('resets cursor and reloads from seq 0 when authorityEpoch changes or latestSeq rewinds, and updates liveSummary', async () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-1')
    const key = groupChatKey('gw-1', 'default', 'room-1')
    const roomV1 = makeRoom('room-1', 'default', { authorityEpoch: 1, latestSeq: 2 })
    const roomV1Inc = makeRoom('room-1', 'default', { authorityEpoch: 1, latestSeq: 4 })
    const roomV2 = makeRoom('room-1', 'default', { authorityEpoch: 2, latestSeq: 1 })

    rpc.mockImplementation(async (req: { op: string; sinceSeq?: number }) => {
      if (req.op === 'getGroupChatState') {
        const count = rpc.mock.calls.filter((c) => c[0].op === 'getGroupChatState').length
        if (count === 1) {
          return {
            ok: true,
            data: makeRoomState(roomV1, {
              driverStatus: {
                working: true,
                memberActivity: [
                  { memberId: 'm1', status: 'working', phase: 'thinking' },
                  { memberId: 'm2', status: 'blocked' }
                ],
                pendingActions: [
                  { kind: 'approval', memberId: 'm2', taskId: 't1', executionGeneration: 1, requestId: 'req-1' }
                ]
              }
            })
          }
        }
        if (count === 2) {
          return {
            ok: true,
            data: makeRoomState(roomV1Inc, {
              driverStatus: {
                working: false,
                memberActivity: [{ memberId: 'm1', status: 'failed' }]
              }
            })
          }
        }
        return {
          ok: true,
          data: makeRoomState(roomV2, { driverStatus: { working: false, memberActivity: [] } })
        }
      }
      if (req.op === 'getGroupChatLog') {
        const logCalls = rpc.mock.calls.filter((c) => c[0].op === 'getGroupChatLog').length
        if (logCalls === 1) return { ok: true, data: makeLog([makeEvent(1), makeEvent(2)], { cursor: 2, epoch: 1 }) }
        if (logCalls === 2) return { ok: true, data: makeLog([makeEvent(2), makeEvent(4), makeEvent(3)], { cursor: 4, epoch: 1 }) }
        return { ok: true, data: makeLog([makeEvent(1, { text: 'new epoch msg' })], { cursor: 1, epoch: 2 }) }
      }
      return { ok: true, data: {} }
    })

    // 1. Initial load
    await useHermesGroupChats.getState().refreshRoom(target)
    const snap1 = useHermesGroupChats.getState().roomsByKey[key]!
    expect(snap1.cursor).toBe(2)
    expect(snap1.epoch).toBe(1)
    expect(snap1.events.map((e) => e.seq)).toEqual([1, 2])
    expect(useHermesGroupChats.getState().liveByKey[key]).toEqual({
      working: true,
      needsAttention: true,
      failed: false,
      activeMembers: 1
    })

    // 2. Incremental load from sinceSeq=2, deduplicated & ordered
    await useHermesGroupChats.getState().refreshRoom(target)
    const logCall2 = rpc.mock.calls.filter((c) => c[0].op === 'getGroupChatLog')[1]![0]
    expect(logCall2.sinceSeq).toBe(2)
    const snap2 = useHermesGroupChats.getState().roomsByKey[key]!
    expect(snap2.cursor).toBe(4)
    expect(snap2.events.map((e) => e.seq)).toEqual([1, 2, 3, 4])
    expect(useHermesGroupChats.getState().liveByKey[key]).toEqual({
      working: false,
      needsAttention: false,
      failed: true,
      activeMembers: 0
    })

    // 3. Authority epoch changed (1 -> 2): resets cursor to 0 and drops old events
    await useHermesGroupChats.getState().refreshRoom(target)
    const logCall3 = rpc.mock.calls.filter((c) => c[0].op === 'getGroupChatLog')[2]![0]
    expect(logCall3.sinceSeq).toBe(0)
    const snap3 = useHermesGroupChats.getState().roomsByKey[key]!
    expect(snap3.epoch).toBe(2)
    expect(snap3.cursor).toBe(1)
    expect(snap3.events).toHaveLength(1)
    expect(snap3.events[0]!.text).toBe('new epoch msg')
  })

  it('enforces single-flight serial queue (1 in-flight + at most 1 queued) for concurrent refreshRoom calls', async () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-1')
    const key = groupChatKey('gw-1', 'default', 'room-1')
    const firstState = deferred<{ ok: true; data: HermesGroupChatState }>()
    let stateCount = 0

    rpc.mockImplementation(async (req: { op: string; sinceSeq?: number }) => {
      if (req.op === 'getGroupChatState') {
        stateCount += 1
        if (stateCount === 1) return firstState.promise
        return { ok: true, data: makeRoomState(makeRoom('room-1', 'default', { latestSeq: 3 })) }
      }
      if (req.op === 'getGroupChatLog') {
        return {
          ok: true,
          data: makeLog(
            req.sinceSeq === 0
              ? [makeEvent(1), makeEvent(2), makeEvent(3)]
              : [makeEvent(3)],
            { cursor: 3, epoch: 1 }
          )
        }
      }
      return { ok: true, data: {} }
    })

    const p1 = useHermesGroupChats.getState().refreshRoom(target)
    const p2 = useHermesGroupChats.getState().refreshRoom(target, { silent: true })
    const p3 = useHermesGroupChats.getState().refreshRoom(target, { forceReset: true })
    const p4 = useHermesGroupChats.getState().refreshRoom(target, { silent: true })

    expect(stateCount).toBe(1)
    firstState.resolve({ ok: true, data: makeRoomState(makeRoom('room-1', 'default', { latestSeq: 2 })) })
    await Promise.all([p1, p2, p3, p4])

    // 4 calls coalesced into exactly 2 executions (1 in-flight + 1 queued follow-up)
    expect(stateCount).toBe(2)
    // Follow-up merged forceReset=true so second log read started from sinceSeq=0
    const logCalls = rpc.mock.calls.filter((c) => c[0].op === 'getGroupChatLog')
    expect(logCalls).toHaveLength(2)
    expect(logCalls[1]![0].sinceSeq).toBe(0)
    expect(useHermesGroupChats.getState().roomsByKey[key]?.cursor).toBe(3)
  })

  it('handles groups.send idempotency journal: success, admitted=false draft return, and uncertain timeout retry with same eventId', async () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-1')
    const key = groupChatKey('gw-1', 'default', 'room-1')

    // 1. admitted: false -> clears pendingSends and returns admitted: false for draft restore
    rpc.mockResolvedValueOnce({
      ok: false,
      status: 4123,
      code: 'worker_unavailable',
      message: '房间工作进程暂不可用',
      admitted: false
    })
    const rejected = await useHermesGroupChats.getState().sendMessage(target, { text: '未受理草稿' })
    expect(rejected).toEqual({
      ok: false,
      admitted: false,
      message: '房间工作进程暂不可用'
    })
    expect(useHermesGroupChats.getState().pendingSends[key]).toBeUndefined()

    // 2. Uncertain timeout (no admitted: false) -> locks original eventId in pendingSends
    rpc.mockResolvedValueOnce({
      ok: false,
      status: 504,
      code: 'ws-timeout',
      message: '请求超时'
    })
    const uncertain = await useHermesGroupChats.getState().sendMessage(target, { text: '需要幂等重试的消息' })
    expect(uncertain.ok).toBe(false)
    expect('uncertain' in uncertain && uncertain.uncertain).toBe(true)
    const locked = useHermesGroupChats.getState().pendingSends[key]!
    expect(locked.status).toBe('uncertain')
    expect(locked.text).toBe('需要幂等重试的消息')
    const lockedEventId = locked.eventId

    // 3. Retry with same eventId -> succeeds, clears pendingSends, triggers refreshRoom
    rpc.mockImplementation(async (req: { op: string; eventId?: string }) => {
      if (req.op === 'sendGroupChatMessage') {
        return {
          ok: true,
          data: {
            accepted: true,
            clientEventId: req.eventId,
            driverStarted: true
          }
        }
      }
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(makeRoom('room-1', 'default', { latestSeq: 1 })) }
      }
      if (req.op === 'getGroupChatLog') {
        return {
          ok: true,
          data: makeLog([makeEvent(1, { eventId: lockedEventId, text: '需要幂等重试的消息' })], { cursor: 1, epoch: 1 })
        }
      }
      return { ok: true, data: {} }
    })

    const retried = await useHermesGroupChats.getState().sendMessage(target, {
      text: '需要幂等重试的消息',
      retryEventId: lockedEventId
    })
    expect(retried).toMatchObject({ ok: true, clientEventId: lockedEventId, driverStarted: true })
    expect(useHermesGroupChats.getState().pendingSends[key]).toBeUndefined()
    const sendCalls = rpc.mock.calls.filter((c) => c[0].op === 'sendGroupChatMessage')
    expect(sendCalls[1]![0].eventId).toBe(lockedEventId)
    expect(sendCalls[2]![0].eventId).toBe(lockedEventId)

    await vi.waitFor(() => {
      expect(useHermesGroupChats.getState().roomsByKey[key]?.events[0]?.eventId).toBe(lockedEventId)
    })
  })

  it('deduplicates groups.changed broadcasts with a 64-entry LRU and refreshes matching directory and open room', async () => {
    const source = makeSource('gw-1', 'acc-1')
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-1')

    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'listGroupChats') {
        return { ok: true, data: { rooms: [makeRoom('room-1', 'default')], unreadProfiles: [] } }
      }
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(makeRoom('room-1', 'default', { latestSeq: 1 })) }
      }
      if (req.op === 'getGroupChatLog') {
        return { ok: true, data: makeLog([makeEvent(1)], { cursor: 1, epoch: 1 }) }
      }
      return { ok: true, data: {} }
    })

    useHermesGroupChats.getState().syncSources([source])
    await vi.waitFor(() => {
      expect(useHermesGroupChats.getState().directories['gw-1']?.loaded).toBe(true)
    })
    useBotStore.getState().selectGroupChat(target)
    rpc.mockClear()

    // Same broadcastId twice -> only triggers one refresh pair
    useHermesGroupChats.getState().handleGroupsChangedEvent('acc-1', ['room-1'], 'b-1')
    useHermesGroupChats.getState().handleGroupsChangedEvent('acc-1', ['room-1'], 'b-1')
    await vi.waitFor(() => {
      expect(rpc.mock.calls.some((c) => c[0].op === 'listGroupChats')).toBe(true)
      expect(rpc.mock.calls.some((c) => c[0].op === 'getGroupChatState')).toBe(true)
    })
    expect(rpc.mock.calls.filter((c) => c[0].op === 'listGroupChats')).toHaveLength(1)
    expect(rpc.mock.calls.filter((c) => c[0].op === 'getGroupChatState')).toHaveLength(1)

    // Broadcast for another roomId refreshes directory but NOT the currently open room
    rpc.mockClear()
    useHermesGroupChats.getState().handleGroupsChangedEvent('acc-1', ['room-other'], 'b-other')
    await vi.waitFor(() => {
      expect(rpc.mock.calls.filter((c) => c[0].op === 'listGroupChats')).toHaveLength(1)
    })
    expect(rpc.mock.calls.filter((c) => c[0].op === 'getGroupChatState')).toHaveLength(0)

    // Evict oldest after 64 unique broadcasts: push b-2..b-65 (with b-other already pushed, b-1 is evicted)
    for (let i = 2; i <= 65; i += 1) {
      useHermesGroupChats.getState().handleGroupsChangedEvent('acc-1', ['room-other'], `b-${i}`)
    }
    await useHermesGroupChats.getState().refreshDirectory('gw-1', { silent: true })
    rpc.mockClear()

    // b-65 is still in LRU -> ignored
    useHermesGroupChats.getState().handleGroupsChangedEvent('acc-1', ['room-1'], 'b-65')
    await Promise.resolve()
    expect(rpc).not.toHaveBeenCalled()

    // b-1 was evicted -> accepted again
    useHermesGroupChats.getState().handleGroupsChangedEvent('acc-1', ['room-1'], 'b-1')
    await vi.waitFor(() => {
      expect(rpc.mock.calls.some((c) => c[0].op === 'getGroupChatState')).toBe(true)
    })
  })

  it('invalidates capabilities, snapshots, pendingSends, directories and selectedGroupChat on onHermesLoginChange without affecting other accounts', async () => {
    const src1 = makeSource('gw-1', 'acc-1')
    const src2 = makeSource('gw-2', 'acc-2')
    const target1 = makeTarget('gw-1', 'acc-1', 'default', 'room-1')
    const target2 = makeTarget('gw-2', 'acc-2', 'default', 'room-2')
    const key1 = groupChatKey('gw-1', 'default', 'room-1')
    const key2 = groupChatKey('gw-2', 'default', 'room-2')
    const caps: HermesGroupChatCapabilities = {
      driver: true,
      persistentProcess: true,
      methods: ['groups.send'],
      features: ['attachments'],
      seatableProfiles: ['default']
    }

    rpc.mockImplementation(async (req: { op: string; roomId?: string }) => {
      if (req.op === 'listGroupChats') {
        return { ok: true, data: { rooms: [makeRoom(req.roomId ?? 'room-1')], unreadProfiles: [] } }
      }
      if (req.op === 'getGroupChatCapabilities') return { ok: true, data: caps }
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(makeRoom(req.roomId ?? 'room-1', 'default', { latestSeq: 1 })) }
      }
      if (req.op === 'getGroupChatLog') {
        return { ok: true, data: makeLog([makeEvent(1)], { cursor: 1, epoch: 1 }) }
      }
      if (req.op === 'sendGroupChatMessage') {
        return { ok: false, status: 504, message: 'timeout' }
      }
      return { ok: true, data: {} }
    })

    useHermesGroupChats.getState().syncSources([src1, src2])
    await useHermesGroupChats.getState().refreshCapabilities('acc-1', 'default')
    await useHermesGroupChats.getState().refreshCapabilities('acc-2', 'default')
    await useHermesGroupChats.getState().refreshRoom(target1)
    await useHermesGroupChats.getState().refreshRoom(target2)
    await useHermesGroupChats.getState().sendMessage(target1, { text: 'pending on acc-1' })
    useBotStore.getState().selectGroupChat(target1)

    const capKey1 = groupChatCapabilityKey('acc-1', 'default', target1.loginVersion)
    const capKey2 = groupChatCapabilityKey('acc-2', 'default', target2.loginVersion)
    expect(useHermesGroupChats.getState().capabilitiesByKey[capKey1]).toEqual(caps)
    expect(useHermesGroupChats.getState().capabilitiesByKey[capKey2]).toEqual(caps)
    expect(useHermesGroupChats.getState().pendingSends[key1]?.status).toBe('uncertain')

    // Invalidate acc-1 only (logout / relogin / gateway switch)
    invalidateHermesLogin(['acc-1'])

    const after = useHermesGroupChats.getState()
    expect(after.directories['gw-1']).toBeUndefined()
    expect(after.roomsByKey[key1]).toBeUndefined()
    expect(after.liveByKey[key1]).toBeUndefined()
    expect(after.pendingSends[key1]).toBeUndefined()
    expect(after.capabilitiesByKey[capKey1]).toBeUndefined()
    expect(useBotStore.getState().selectedGroupChat).toBeNull()

    // acc-2 remains completely untouched
    expect(after.directories['gw-2']).toBeDefined()
    expect(after.roomsByKey[key2]).toBeDefined()
    expect(after.capabilitiesByKey[capKey2]).toEqual(caps)
  })

  it('preserves selectedBotId anchor on selectGroupChat, clears selectedGroupChat on selectBot, and isolates foreground state', async () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-1')
    expect(isBotForeground(useBotStore.getState(), 'bot-1')).toBe(true)

    // Enter group chat: preserves selectedBotId, closes settings & activeDocument
    useBotStore.setState({ settingsOpen: true })
    useBotStore.getState().selectGroupChat(target)
    expect(useBotStore.getState().selectedBotId).toBe('bot-1')
    expect(useBotStore.getState().selectedGroupChat).toEqual(target)
    expect(useBotStore.getState().settingsOpen).toBe(false)
    expect(useBotStore.getState().activeDocument).toBeNull()
    expect(isBotForeground(useBotStore.getState(), 'bot-1')).toBe(false)

    // Incoming private message to anchor bot-1 while viewing group chat MUST increment unread
    useBotStore.getState().receiveMessage({
      id: 'reply-while-in-group',
      text: '私聊新回复',
      accountId: 'acc-1',
      conversationId: 'bot-1',
      sessionId: 'sess-bot-1',
      createdAt: Date.now()
    })
    expect(useBotStore.getState().bots.find((b) => b.id === 'bot-1')?.unread).toBe(1)

    // toggleInfoPanel works in group chat even if anchor selectedBotId is hermesProfileMissing
    useBotStore.setState((s) => ({
      infoPanelOpen: true,
      bots: s.bots.map((b) => (b.id === 'bot-1' ? { ...b, hermesProfileMissing: true as const } : b))
    }))
    useBotStore.getState().toggleInfoPanel()
    expect(useBotStore.getState().infoPanelOpen).toBe(false)

    // Restore bot-1 visibility so pollBackgroundSidebarSessions includes it while viewing group chat
    useBotStore.setState((s) => ({
      bots: s.bots.map((b) => (b.id === 'bot-1' ? { ...b, hermesProfileMissing: undefined } : b))
    }))
    rpc.mockResolvedValue({ ok: true, data: { supported: false } })
    await pollBackgroundSidebarSessions({
      ids: ['bot-1'],
      lastRead: new Map(),
      wake: false,
      isDisposed: () => false
    })
    expect(rpc.mock.calls.some((c) => c[0].accountId === 'acc-1')).toBe(true)

    // selectBot exits group chat and restores foreground state
    useBotStore.getState().selectBot('bot-1')
    expect(useBotStore.getState().selectedGroupChat).toBeNull()
    expect(useBotStore.getState().selectedBotId).toBe('bot-1')
    expect(isBotForeground(useBotStore.getState(), 'bot-1')).toBe(true)
  })

  it('clears selectedGroupChat when removeGateway removes its available accounts', () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-1')
    useBotStore.getState().selectGroupChat(target)
    expect(useBotStore.getState().selectedGroupChat).toEqual(target)

    useBotStore.getState().removeGateway(['acc-1'])
    expect(useBotStore.getState().selectedGroupChat).toBeNull()
  })

  it('executes room helper actions with loginVersion guard and disband cleanup', async () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-1')
    const key = groupChatKey('gw-1', 'default', 'room-1')
    useBotStore.getState().selectGroupChat(target)

    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'stopGroupChat') return { ok: true, data: { cancelled: 2 } }
      if (req.op === 'disbandGroupChat') return { ok: true, data: { disbanded: true, roomId: 'room-1', disbandedAt: 9999 } }
      if (req.op === 'getGroupChatState') return { ok: true, data: makeRoomState(makeRoom('room-1', 'default', { latestSeq: 0 })) }
      if (req.op === 'getGroupChatLog') return { ok: true, data: makeLog([], { cursor: 0, epoch: 1 }) }
      if (req.op === 'listGroupChats') return { ok: true, data: { rooms: [], unreadProfiles: [] } }
      return { ok: true, data: {} }
    })

    const stopped = await useHermesGroupChats.getState().stopRoom(target)
    expect(stopped).toEqual({ ok: true, data: { cancelled: 2 } })

    const disbanded = await useHermesGroupChats.getState().disbandRoom(target)
    expect(disbanded).toEqual({ ok: true, data: { disbanded: true, roomId: 'room-1', disbandedAt: 9999 } })
    expect(useHermesGroupChats.getState().roomsByKey[key]).toBeUndefined()
    expect(useBotStore.getState().selectedGroupChat).toBeNull()

    // Stale loginVersion rejects immediately without hitting RPC
    rpc.mockClear()
    const staleTarget: SelectedGroupChat = { ...target, loginVersion: target.loginVersion + 99 }
    const staleRes = await useHermesGroupChats.getState().stopRoom(staleTarget)
    expect(staleRes).toMatchObject({ ok: false, stale: true })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('derives live summary accurately from driverStatus', () => {
    expect(deriveGroupChatLiveSummary(undefined)).toEqual({
      working: false,
      needsAttention: false,
      failed: false,
      activeMembers: 0
    })
    expect(
      deriveGroupChatLiveSummary({
        memberActivity: [
          { memberId: 'a', status: 'working' },
          { memberId: 'b', status: 'queued' },
          { memberId: 'c', status: 'failed' }
        ],
        pendingActions: [{ kind: 'approval', memberId: 'a', taskId: 't1', executionGeneration: 1 }]
      })
    ).toEqual({
      working: true,
      needsAttention: true,
      failed: true,
      activeMembers: 2
    })
  })

  it('synchronously updates roomsByKey state.context on updateContext success before refreshRoom resolves', async () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-1')
    const key = groupChatKey('gw-1', 'default', 'room-1')
    const room = makeRoom('room-1', 'default', {
      members: [{ id: 'm-1', name: '规划师' }, { id: 'm-2', name: '写手' }]
    })

    useHermesGroupChats.setState({
      roomsByKey: {
        [key]: {
          state: {
            ...makeRoomState(room),
            context: { purpose: '旧目标', notes: '旧备注', routing: 'everyone' }
          },
          events: [],
          cursor: 0,
          hasMore: false,
          loading: false,
          refreshing: false
        }
      }
    })

    // Hold getGroupChatState pending to prove context updates synchronously on updateContext resolve
    let releaseRefresh!: () => void
    const refreshPending = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })

    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'updateGroupChatContext') {
        return {
          ok: true,
          data: {
            context: {
              purpose: '新目标',
              notes: '新备注',
              routing: 'lead',
              leadMemberId: 'm-1'
            }
          }
        }
      }
      if (req.op === 'getGroupChatState') {
        await refreshPending
        return {
          ok: true,
          data: {
            ...makeRoomState(room),
            context: { purpose: '新目标', notes: '新备注', routing: 'lead', leadMemberId: 'm-1' }
          }
        }
      }
      if (req.op === 'getGroupChatLog') {
        return { ok: true, data: makeLog([], { cursor: 0, epoch: 1 }) }
      }
      return { ok: true, data: {} }
    })

    const res = await useHermesGroupChats.getState().updateContext(target, {
      purpose: '新目标',
      notes: '新备注',
      routing: 'lead',
      leadMemberId: 'm-1'
    })
    expect(res.ok).toBe(true)
    // Must already be updated in store BEFORE background refreshRoom finishes
    expect(useHermesGroupChats.getState().roomsByKey[key]?.state?.context).toEqual({
      purpose: '新目标',
      notes: '新备注',
      routing: 'lead',
      leadMemberId: 'm-1'
    })

    releaseRefresh()
    await Promise.resolve()
  })

  it('routes groups.changed by accountIds for synthetic :auth owners, isolates broadcast LRU per gateway, and clears LRU on login change', async () => {
    const src1 = makeSource('gw-1', 'acc-1')
    const src2 = makeSource('gw-2', 'acc-2')
    const target1 = makeTarget('gw-1', 'acc-1', 'default', 'room-1')

    rpc.mockImplementation(async (req: { op: string; roomId?: string }) => {
      if (req.op === 'listGroupChats') {
        return { ok: true, data: { rooms: [makeRoom(req.roomId || 'room-1', 'default')], unreadProfiles: [] } }
      }
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(makeRoom('room-1', 'default', { latestSeq: 1 })) }
      }
      if (req.op === 'getGroupChatLog') {
        return { ok: true, data: makeLog([makeEvent(1)], { cursor: 1, epoch: 1 }) }
      }
      return { ok: true, data: {} }
    })

    useHermesGroupChats.getState().syncSources([src1, src2])
    await vi.waitFor(() => {
      expect(useHermesGroupChats.getState().directories['gw-1']?.loaded).toBe(true)
      expect(useHermesGroupChats.getState().directories['gw-2']?.loaded).toBe(true)
    })
    useBotStore.getState().selectGroupChat(target1)
    rpc.mockClear()

    // Synthetic :auth owner with real accountIds=['acc-1'] must match gw-1 directory and open room-1
    useHermesGroupChats.getState().handleGroupsChangedEvent(':auth:gw1', ['room-1'], 'shared-bcast', ['acc-1'])
    await vi.waitFor(() => {
      expect(rpc.mock.calls.some((c) => c[0].op === 'listGroupChats' && c[0].accountId === 'acc-1')).toBe(true)
      expect(rpc.mock.calls.some((c) => c[0].op === 'getGroupChatState' && c[0].accountId === 'acc-1')).toBe(true)
    })

    // Same broadcastId on a second gateway (:auth:gw2 / acc-2) must NOT be swallowed by gw-1's LRU
    rpc.mockClear()
    useHermesGroupChats.getState().handleGroupsChangedEvent(':auth:gw2', ['room-2'], 'shared-bcast', ['acc-2'])
    await vi.waitFor(() => {
      expect(rpc.mock.calls.some((c) => c[0].op === 'listGroupChats' && c[0].accountId === 'acc-2')).toBe(true)
    })

    // Login change on acc-1 clears gw-1's broadcast LRU so shared-bcast is accepted after relogin
    invalidateHermesLogin(['acc-1'])
    useHermesGroupChats.getState().syncSources([makeSource('gw-1', 'acc-1')])
    await vi.waitFor(() => {
      expect(useHermesGroupChats.getState().directories['gw-1']?.loaded).toBe(true)
    })
    rpc.mockClear()
    useHermesGroupChats.getState().handleGroupsChangedEvent(':auth:gw1', ['room-1'], 'shared-bcast', ['acc-1'])
    await vi.waitFor(() => {
      expect(rpc.mock.calls.some((c) => c[0].op === 'listGroupChats' && c[0].accountId === 'acc-1')).toBe(true)
    })
  })

  it('serializes loadMoreRoomEvents behind in-flight refreshRoom and handles disbanded/404 cleanup synchronously', async () => {
    const source = makeSource('gw-1', 'acc-1')
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-1')
    const key = groupChatKey('gw-1', 'default', 'room-1')
    useHermesGroupChats.getState().syncSources([source])
    useBotStore.getState().selectGroupChat(target)

    // Seed initial room with cursor=1, hasMore=true
    useHermesGroupChats.setState({
      directories: {
        'gw-1': {
          source,
          rooms: [makeRoom('room-1', 'default', { latestSeq: 3 })],
          loading: false,
          loaded: true,
          unreadProfiles: []
        }
      },
      roomsByKey: {
        [key]: {
          state: makeRoomState(makeRoom('room-1', 'default', { latestSeq: 3 })),
          events: [makeEvent(1)],
          cursor: 1,
          hasMore: true,
          epoch: 1,
          loading: false,
          refreshing: false,
          lastSyncedAt: Date.now()
        }
      }
    })

    let releaseRefreshLog!: () => void
    const refreshLogGate = new Promise<void>((r) => { releaseRefreshLog = r })
    const logSinceSeqs: number[] = []

    rpc.mockImplementation(async (req: { op: string; sinceSeq?: number }) => {
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(makeRoom('room-1', 'default', { latestSeq: 3 })) }
      }
      if (req.op === 'getGroupChatLog') {
        logSinceSeqs.push(req.sinceSeq ?? -1)
        if (req.sinceSeq === 1) {
          await refreshLogGate
          return { ok: true, data: makeLog([makeEvent(2)], { cursor: 2, hasMore: true, epoch: 1 }) }
        }
        return { ok: true, data: makeLog([makeEvent(3)], { cursor: 3, hasMore: false, epoch: 1 }) }
      }
      if (req.op === 'listGroupChats') {
        return { ok: true, data: { rooms: [], unreadProfiles: [] } }
      }
      return { ok: true, data: {} }
    })

    // Start refreshRoom (cursor 1 -> 2), then immediately invoke loadMoreRoomEvents while refresh is in-flight
    const refreshWork = useHermesGroupChats.getState().refreshRoom(target, { silent: true })
    const loadMoreWork = useHermesGroupChats.getState().loadMoreRoomEvents(target)
    releaseRefreshLog()
    await Promise.all([refreshWork, loadMoreWork])

    // loadMoreRoomEvents must have waited for refreshRoom and requested sinceSeq=2 (NOT stale 1!)
    expect(logSinceSeqs).toEqual([1, 2])
    const finalSnap = useHermesGroupChats.getState().roomsByKey[key]!
    expect(finalSnap.error).toBeUndefined()
    expect(finalSnap.cursor).toBe(3)
    expect(finalSnap.hasMore).toBe(false)

    // Disbanded room returned by getGroupChatState must drop snapshot & clear selection
    rpc.mockResolvedValueOnce({
      ok: true,
      data: makeRoomState(makeRoom('room-1', 'default', { disbandedAt: 1_700_000_000_000 }))
    })
    await useHermesGroupChats.getState().refreshRoom(target, { silent: true })
    expect(useHermesGroupChats.getState().roomsByKey[key]).toBeUndefined()
    expect(useBotStore.getState().selectedGroupChat).toBeNull()
    expect(useHermesGroupChats.getState().directories['gw-1']?.rooms).toEqual([])
  })

  it('auto-confirms uncertain pendingSend when real gateway log returns hashed user:<sha256> event_id', async () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-hash')
    const key = groupChatKey('gw-1', 'default', 'room-hash')
    const room = makeRoom('room-hash', 'default', { latestSeq: 1 })
    const clientEventId = 'gmsg-real-gw-1'
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(clientEventId))
    const serverEventId = `user:${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')}`

    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'sendGroupChatMessage') {
        return { ok: false, status: 408, code: 'ws-timeout', message: '请求超时' }
      }
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(room) }
      }
      if (req.op === 'getGroupChatLog') {
        return {
          ok: true,
          data: makeLog(
            [
              {
                seq: 1,
                eventId: serverEventId,
                kind: 'message.user',
                actorKind: 'user',
                author: '我',
                text: '实测消息',
                threadId: 'reply-thread-9'
              }
            ],
            { cursor: 1, epoch: 1 }
          )
        }
      }
      return { ok: true, data: {} }
    })

    const outcome = await useHermesGroupChats.getState().sendMessage(target, {
      text: '实测消息',
      threadId: 'reply-thread-9',
      retryEventId: clientEventId
    })
    expect(outcome).toMatchObject({ ok: false, uncertain: true, eventId: clientEventId })
    expect(useHermesGroupChats.getState().pendingSends[key]?.serverEventId).toBe(serverEventId)

    await useHermesGroupChats.getState().refreshRoom(target, { silent: true })
    expect(useHermesGroupChats.getState().pendingSends[key]).toBeUndefined()
    expect(useHermesGroupChats.getState().confirmedPendingByKey[key]).toEqual({
      eventId: clientEventId,
      text: '实测消息'
    })
  })

  it('catches up multiple forward log pages on room open so rooms with >100 events show the latest messages immediately', async () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-long')
    const key = groupChatKey('gw-1', 'default', 'room-long')
    const room = makeRoom('room-long', 'default', { latestSeq: 3 })
    const logSinceSeqs: number[] = []

    rpc.mockImplementation(async (req: { op: string; sinceSeq?: number }) => {
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(room) }
      }
      if (req.op === 'getGroupChatLog') {
        logSinceSeqs.push(req.sinceSeq ?? -1)
        if (req.sinceSeq === 0) return { ok: true, data: makeLog([makeEvent(1)], { cursor: 1, hasMore: true, epoch: 1 }) }
        if (req.sinceSeq === 1) return { ok: true, data: makeLog([makeEvent(2)], { cursor: 2, hasMore: true, epoch: 1 }) }
        return { ok: true, data: makeLog([makeEvent(3)], { cursor: 3, hasMore: false, epoch: 1 }) }
      }
      if (req.op === 'getGroupChatCapabilities') {
        return { ok: true, data: { methods: ['groups.send'], seatableProfiles: ['default'] } }
      }
      return { ok: true, data: {} }
    })

    await useHermesGroupChats.getState().refreshRoom(target)
    expect(logSinceSeqs).toEqual([0, 1, 2])
    const snap = useHermesGroupChats.getState().roomsByKey[key]!
    expect(snap.events.map((e) => e.seq)).toEqual([1, 2, 3])
    expect(snap.cursor).toBe(3)
    expect(snap.hasMore).toBe(false)
    // Also retries missing capabilities after successful room load
    await vi.waitFor(() => {
      expect(rpc.mock.calls.some((c) => c[0].op === 'getGroupChatCapabilities')).toBe(true)
    })
  })

  it('upserts newly created room into directory synchronously and merges confirmed sendMessage event immediately', async () => {
    const source = makeSource('gw-1', 'acc-1')
    const newRoom = makeRoom('room-fresh', 'default', { latestSeq: 0 })
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-fresh')
    const key = groupChatKey('gw-1', 'default', 'room-fresh')

    let releaseRefreshDir!: () => void
    const dirGate = new Promise<void>((r) => { releaseRefreshDir = r })
    let releaseRefreshRoom!: () => void
    const roomGate = new Promise<void>((r) => { releaseRefreshRoom = r })

    useHermesGroupChats.setState({
      directories: {
        'gw-1': { source, rooms: [], loading: false, loaded: true, unreadProfiles: [] }
      }
    })

    rpc.mockImplementation(async (req: { op: string; eventId?: string }) => {
      if (req.op === 'createGroupChat') {
        return { ok: true, data: { room: newRoom } }
      }
      if (req.op === 'listGroupChats') {
        await dirGate
        return { ok: true, data: { rooms: [newRoom], unreadProfiles: [] } }
      }
      if (req.op === 'sendGroupChatMessage') {
        return {
          ok: true,
          data: {
            accepted: true,
            clientEventId: req.eventId,
            event: { seq: 1, eventId: 'user:abc', kind: 'message.user', actorKind: 'user', author: '我', text: '马上可见' }
          }
        }
      }
      if (req.op === 'getGroupChatState') {
        await roomGate
        return { ok: true, data: makeRoomState({ ...newRoom, latestSeq: 1 }) }
      }
      return { ok: true, data: {} }
    })

    const created = await useHermesGroupChats.getState().createRoom({
      group: 'gw-1',
      accountId: 'acc-1',
      name: '新群',
      members: [
        { memberId: 'a', profile: 'default', handle: 'a' },
        { memberId: 'b', profile: 'math', handle: 'b' }
      ]
    })
    expect(created.ok).toBe(true)
    expect(useHermesGroupChats.getState().directories['gw-1']?.rooms.map((r) => r.roomId)).toContain('room-fresh')

    // Selecting the new room and running syncSources immediately must NOT kick user out
    useBotStore.getState().selectGroupChat(target)
    useHermesGroupChats.getState().syncSources([source])
    expect(useBotStore.getState().selectedGroupChat?.roomId).toBe('room-fresh')

    // Confirmed sendMessage event appears immediately in roomsByKey[key].events even while refreshRoom is pending
    useHermesGroupChats.setState((s) => ({
      roomsByKey: {
        ...s.roomsByKey,
        [key]: {
          state: makeRoomState(newRoom),
          events: [],
          cursor: 0,
          hasMore: false,
          epoch: 1,
          loading: false,
          refreshing: false,
          lastSyncedAt: Date.now()
        }
      }
    }))
    const sent = await useHermesGroupChats.getState().sendMessage(target, { text: '马上可见' })
    expect(sent.ok).toBe(true)
    expect(useHermesGroupChats.getState().roomsByKey[key]?.events.map((e) => e.text)).toContain('马上可见')
    expect(useHermesGroupChats.getState().roomsByKey[key]?.cursor).toBe(1)

    releaseRefreshDir()
    releaseRefreshRoom()
  })

  it('rebinds selectedGroupChat on same-gateway representative handover and survives transient reconnect blips', async () => {
    const srcA = makeSource('gw-1', 'acc-a')
    const srcB = makeSource('gw-1', 'acc-b')
    const room = makeRoom('room-keep', 'default')
    const targetA = makeTarget('gw-1', 'acc-a', 'default', 'room-keep')
    const key = groupChatKey('gw-1', 'default', 'room-keep')

    useBotStore.setState({
      bots: [
        {
          id: 'bot-a',
          name: 'A',
          emoji: '🤖',
          description: '',
          groupId: 'g-work',
          platformId: 'hermes',
          accountIds: ['acc-a'],
          activeAccountId: 'acc-a',
          memory: [],
          notes: '',
          hermesFace: {
            group: 'gw-1',
            profile: 'math',
            accountId: 'acc-a',
            title: 'A',
            shape: 'blob',
            color: '#3b82f6',
            animated: true
          },
          unread: 0,
          createdAt: 1
        },
        {
          id: 'bot-b',
          name: 'B',
          emoji: '🤖',
          description: '',
          groupId: 'g-work',
          platformId: 'hermes',
          accountIds: ['acc-b'],
          activeAccountId: 'acc-b',
          memory: [],
          notes: '',
          hermesFace: {
            group: 'gw-1',
            profile: 'default',
            accountId: 'acc-b',
            title: 'B',
            shape: 'blob',
            color: '#22c55e',
            animated: true
          },
          unread: 0,
          createdAt: 2
        }
      ],
      accounts: {
        'acc-a': { id: 'acc-a', platformId: 'hermes', label: 'A', displayName: 'A', handle: '@math', status: 'online' },
        'acc-b': { id: 'acc-b', platformId: 'hermes', label: 'B', displayName: 'B', handle: '@default', status: 'online' }
      }
    })
    useHermesGroupChats.setState({
      directories: {
        'gw-1': { source: srcA, rooms: [room], loading: false, loaded: true, unreadProfiles: [] }
      },
      roomsByKey: {
        [key]: {
          state: makeRoomState(room),
          events: [makeEvent(1)],
          cursor: 1,
          hasMore: false,
          epoch: 1,
          loading: false,
          refreshing: false,
          lastSyncedAt: Date.now()
        }
      }
    })
    useBotStore.getState().selectGroupChat(targetA)

    rpc.mockResolvedValue({ ok: true, data: { rooms: [room], unreadProfiles: [] } })

    // 1. Representative switches from acc-a to acc-b on same gateway without login invalidation
    useHermesGroupChats.getState().syncSources([srcB])
    expect(useBotStore.getState().selectedGroupChat?.accountId).toBe('acc-b')
    expect(useBotStore.getState().selectedGroupChat?.roomId).toBe('room-keep')
    expect(useHermesGroupChats.getState().roomsByKey[key]?.events).toHaveLength(1)

    // 2. Transient reconnect blip removes gw-1 from live roomSources while accounts are still bound & signed in
    useHermesGroupChats.getState().syncSources([])
    expect(useBotStore.getState().selectedGroupChat?.roomId).toBe('room-keep')
  })

  it('clears refreshing flag when loadMoreRoomEvents returns early after cursor advances concurrently', async () => {
    const source = makeSource('gw-1', 'acc-1')
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-lm')
    const key = groupChatKey('gw-1', 'default', 'room-lm')
    const room = makeRoom('room-lm', 'default', { latestSeq: 5 })

    useHermesGroupChats.setState({
      directories: { 'gw-1': { source, rooms: [room], loading: false, loaded: true, unreadProfiles: [] } },
      roomsByKey: {
        [key]: {
          state: makeRoomState(room),
          events: [makeEvent(1)],
          cursor: 1,
          hasMore: true,
          epoch: 1,
          loading: false,
          refreshing: false,
          lastSyncedAt: Date.now()
        }
      }
    })

    rpc.mockImplementation(async () => {
      // Simulate concurrent cursor advancement while getGroupChatLog was in flight
      useHermesGroupChats.setState((s) => ({
        roomsByKey: {
          ...s.roomsByKey,
          [key]: { ...s.roomsByKey[key]!, cursor: 3 }
        }
      }))
      return { ok: true, data: makeLog([makeEvent(2)], { cursor: 2, hasMore: true, epoch: 1 }) }
    })

    await useHermesGroupChats.getState().loadMoreRoomEvents(target)
    expect(useHermesGroupChats.getState().roomsByKey[key]?.refreshing).toBe(false)
  })

  it('does not skip intermediate log pages when sendMessage merges a future-seq event before multi-page catchup', async () => {
    const source = makeSource('gw-1', 'acc-1')
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-gap')
    const key = groupChatKey('gw-1', 'default', 'room-gap')
    const room = makeRoom('room-gap', 'default', { latestSeq: 14 })

    useHermesGroupChats.setState({
      directories: { 'gw-1': { source, rooms: [room], loading: false, loaded: true, unreadProfiles: [] } },
      roomsByKey: {
        [key]: {
          state: makeRoomState({ ...room, latestSeq: 10 }),
          events: [makeEvent(10)],
          cursor: 10,
          hasMore: false,
          epoch: 1,
          loading: false,
          refreshing: false,
          lastSyncedAt: Date.now()
        }
      }
    })

    const logSinceSeqs: number[] = []
    let capCalls = 0
    rpc.mockImplementation(async (req: { op: string; sinceSeq?: number; eventId?: string }) => {
      if (req.op === 'sendGroupChatMessage') {
        return {
          ok: true,
          data: {
            accepted: true,
            clientEventId: req.eventId,
            event: { seq: 14, eventId: 'user:14', kind: 'message.user', actorKind: 'user', author: '我', text: '最新一条' }
          }
        }
      }
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(room) }
      }
      if (req.op === 'getGroupChatLog') {
        logSinceSeqs.push(req.sinceSeq ?? -1)
        if (req.sinceSeq === 10) {
          return { ok: true, data: makeLog([makeEvent(11), makeEvent(12)], { cursor: 12, hasMore: true, epoch: 1 }) }
        }
        if (req.sinceSeq === 12) {
          return {
            ok: true,
            data: makeLog(
              [
                makeEvent(13),
                { seq: 14, eventId: 'user:14', kind: 'message.user', actorKind: 'user', author: '我', text: '最新一条' }
              ],
              { cursor: 14, hasMore: false, epoch: 1 }
            )
          }
        }
        return { ok: true, data: makeLog([], { cursor: req.sinceSeq ?? 0, hasMore: false, epoch: 1 }) }
      }
      if (req.op === 'getGroupChatCapabilities') {
        capCalls += 1
        return { ok: false, status: 500, message: 'boom' }
      }
      return { ok: true, data: {} }
    })

    const outcome = await useHermesGroupChats.getState().sendMessage(target, { text: '最新一条' })
    expect(outcome.ok).toBe(true)

    await vi.waitFor(() => {
      expect(logSinceSeqs).toEqual([10, 12])
    })
    const snap = useHermesGroupChats.getState().roomsByKey[key]!
    expect(snap.events.map((e) => e.seq)).toEqual([10, 11, 12, 13, 14])
    expect(snap.cursor).toBe(14)
    expect(snap.hasMore).toBe(false)

    // Capabilities failure backoff prevents repeated RPC storms on silent polls, while force=true bypasses cooldown
    await vi.waitFor(() => expect(capCalls).toBe(1))
    await useHermesGroupChats.getState().refreshCapabilities('acc-1', 'default')
    expect(capCalls).toBe(1)
    await useHermesGroupChats.getState().refreshCapabilities('acc-1', 'default', true)
    expect(capCalls).toBe(2)
  })

  it('clears pendingSends and resolves ok:true when sendMessage times out or throws after push/poll already delivered the event', async () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-race')
    const key = groupChatKey('gw-1', 'default', 'room-race')
    const clientEventId1 = 'gmsg-race-timeout'
    const digest1 = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(clientEventId1))
    const serverEventId1 = `user:${Array.from(new Uint8Array(digest1), (b) => b.toString(16).padStart(2, '0')).join('')}`
    const confirmed1 = makeEvent(1, {
      eventId: serverEventId1,
      kind: 'message.user',
      actorKind: 'user',
      author: '我',
      text: '先推后超时的消息'
    })

    const sendGate1 = deferred<{ ok: false; status: number; code: string; message: string }>()
    rpc.mockImplementation(async (req: { op: string; eventId?: string }) => {
      if (req.op === 'sendGroupChatMessage' && req.eventId === clientEventId1) {
        return sendGate1.promise
      }
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(makeRoom('room-race', 'default', { latestSeq: 1 })) }
      }
      if (req.op === 'getGroupChatLog') {
        return { ok: true, data: makeLog([confirmed1], { cursor: 1, epoch: 1 }) }
      }
      return { ok: true, data: {} }
    })

    const sendPromise1 = useHermesGroupChats.getState().sendMessage(target, {
      text: '先推后超时的消息',
      retryEventId: clientEventId1
    })
    await vi.waitFor(() => {
      expect(useHermesGroupChats.getState().pendingSends[key]?.status).toBe('sending')
      expect(useHermesGroupChats.getState().pendingSends[key]?.serverEventId).toBe(serverEventId1)
    })

    // Push/poll arrives while sendGroupChatMessage is still in flight
    await useHermesGroupChats.getState().refreshRoom(target, { silent: true })
    expect(useHermesGroupChats.getState().roomsByKey[key]?.events).toEqual([confirmed1])
    // Still 'sending' until the in-flight send settles
    expect(useHermesGroupChats.getState().pendingSends[key]?.status).toBe('sending')

    // Now sendGroupChatMessage returns a timeout error -> must reconcile against roomsByKey[key].events
    sendGate1.resolve({ ok: false, status: 504, code: 'ws-timeout', message: '请求超时' })
    const outcome1 = await sendPromise1
    expect(outcome1).toEqual({ ok: true, clientEventId: clientEventId1, event: confirmed1 })
    expect(useHermesGroupChats.getState().pendingSends[key]).toBeUndefined()

    // Also verify the catch (rejected RPC) branch
    const clientEventId2 = 'gmsg-race-throw'
    const confirmed2 = makeEvent(2, {
      eventId: clientEventId2,
      kind: 'message.user',
      actorKind: 'user',
      author: '我',
      text: '先推后抛错的消息'
    })
    const sendGate2 = deferred<never>()
    let send2InFlight!: () => void
    const send2Started = new Promise<void>((resolve) => { send2InFlight = resolve })
    rpc.mockImplementation(async (req: { op: string; eventId?: string }) => {
      if (req.op === 'sendGroupChatMessage' && req.eventId === clientEventId2) {
        send2InFlight()
        return sendGate2.promise
      }
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(makeRoom('room-race', 'default', { latestSeq: 2 })) }
      }
      if (req.op === 'getGroupChatLog') {
        return { ok: true, data: makeLog([confirmed2], { cursor: 2, epoch: 1 }) }
      }
      return { ok: true, data: {} }
    })

    const sendPromise2 = useHermesGroupChats.getState().sendMessage(target, {
      text: '先推后抛错的消息',
      retryEventId: clientEventId2
    })
    await send2Started
    await useHermesGroupChats.getState().refreshRoom(target, { silent: true })
    sendGate2.reject(new Error('socket closed'))
    const outcome2 = await sendPromise2
    expect(outcome2).toEqual({ ok: true, clientEventId: clientEventId2, event: confirmed2 })
    expect(useHermesGroupChats.getState().pendingSends[key]).toBeUndefined()
  })

  it.each(['before', 'after'])('honors the original delivery logged %s an idempotent retry is rejected', async order => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-retry')
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const store = useHermesGroupChats.getState
    const retry = deferred<unknown>()
    const sentIds: string[] = []
    rpc.mockImplementation(async (req: { op: string; eventId: string }) => {
      if (req.op === 'sendGroupChatMessage') {
        sentIds.push(req.eventId)
        if (sentIds.length === 1) return { ok: false, status: 504, message: 'timeout' }
        return retry.promise
      }
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(makeRoom(target.roomId, 'default', { latestSeq: 1 })) }
      }
      if (req.op === 'getGroupChatLog') {
        return { ok: true, data: makeLog([makeEvent(1, { eventId: sentIds[0], text: 'test' })]) }
      }
      return { ok: true, data: {} }
    })
    store().editDraft(target, draft => ({ ...draft, text: 'test' }))
    await store().sendDraft(target)
    const eventId = sentIds[0]!
    expect(store().pendingSends[key]).toMatchObject({ status: 'uncertain', eventId })
    const sending = store().sendDraft(target, eventId)
    await vi.waitFor(() => expect(sentIds).toEqual([eventId, eventId]))
    if (order === 'before') {
      await store().refreshRoom(target, { silent: true })
      expect(store().roomsByKey[key]?.events[0]?.eventId).toBe(eventId)
    }
    retry.resolve({ ok: false, admitted: false, status: 4123, message: '重试未受理' })
    await sending
    if (order === 'after') {
      expect(store().pendingSends[key]).toMatchObject({ status: 'uncertain', eventId })
      expect(store().draftsByKey[key]?.text).toBe('test')
      await store().sendDraft(target)
      expect(sentIds).toHaveLength(2)
      await store().refreshRoom(target, { silent: true })
    }
    expect(store().pendingSends[key]).toBeUndefined()
    expect(store().draftsByKey[key]).toBeUndefined()
    await store().sendDraft(target)
    expect(sentIds).toHaveLength(2)
  })

  it('keeps an in-flight draft retryable after a room reset and clears it only on matching confirmation', async () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-reset')
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const gate = deferred<unknown>()
    let eventId = ''
    let confirmed = false
    rpc.mockImplementation(async (req: { op: string; eventId: string }) => {
      if (req.op === 'sendGroupChatMessage') {
        eventId = req.eventId
        return gate.promise
      }
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(makeRoom(target.roomId, 'default', { latestSeq: confirmed ? 1 : 0 })) }
      }
      if (req.op === 'getGroupChatLog') {
        const events = confirmed ? [makeEvent(1, { eventId, kind: 'message.user', actorKind: 'user', text: 'test' })] : []
        return { ok: true, data: makeLog(events, { cursor: events.length, epoch: 1 }) }
      }
      return { ok: true, data: {} }
    })
    const store = useHermesGroupChats.getState
    store().editDraft(target, draft => ({ ...draft, text: 'test' }))
    const sending = store().sendDraft(target)
    await vi.waitFor(() => expect(eventId).not.toBe(''))
    await store().refreshRoom(target, { forceReset: true })
    gate.resolve({ ok: true, data: { clientEventId: eventId, accepted: true } })
    await sending
    expect(store().pendingSends[key]).toMatchObject({ status: 'uncertain', eventId })
    expect(store().draftsByKey[key]?.text).toBe('test')
    confirmed = true
    await store().refreshRoom(target, { silent: true })
    expect(store().pendingSends[key]).toBeUndefined()
    expect(store().draftsByKey[key]).toBeUndefined()
    expect(store().confirmedPendingByKey[key]?.eventId).toBe(eventId)
    store().editDraft(target, draft => ({ ...draft, text: 'test' }))
    store().consumeConfirmedPending(key, eventId)
    expect(store().draftsByKey[key]?.text).toBe('test')
  })

  it('reconciles uncertain pendingSends during !needsLogRead refreshRoom and loadMoreRoomEvents', async () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-reconcile')
    const key = groupChatKey('gw-1', 'default', 'room-reconcile')
    const room = makeRoom('room-reconcile', 'default', { latestSeq: 2 })
    const confirmedEvent = makeEvent(2, {
      eventId: 'user:confirmed-no-log-read',
      kind: 'message.user',
      actorKind: 'user',
      author: '我',
      text: '已在本地事件里的消息'
    })

    // Seed snapshot with cursor === latestSeq, hasMore === false, lastSyncedAt set -> triggers !needsLogRead
    useHermesGroupChats.setState({
      roomsByKey: {
        [key]: {
          state: makeRoomState(room),
          events: [makeEvent(1), confirmedEvent],
          cursor: 2,
          hasMore: false,
          epoch: 1,
          loading: false,
          refreshing: false,
          lastSyncedAt: Date.now()
        }
      },
      pendingSends: {
        [key]: {
          eventId: 'gmsg-stuck-1',
          serverEventId: 'user:confirmed-no-log-read',
          text: '已在本地事件里的消息',
          status: 'uncertain',
          error: 'timeout'
        }
      }
    })

    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: makeRoomState(room) }
      }
      if (req.op === 'getGroupChatCapabilities') {
        return { ok: true, data: { methods: ['groups.send'], seatableProfiles: ['default'] } }
      }
      throw new Error(`Unexpected RPC ${req.op}`)
    })

    await useHermesGroupChats.getState().refreshRoom(target, { silent: true })
    expect(rpc.mock.calls.some((c) => c[0].op === 'getGroupChatLog')).toBe(false)
    expect(useHermesGroupChats.getState().pendingSends[key]).toBeUndefined()
    expect(useHermesGroupChats.getState().confirmedPendingByKey[key]).toEqual({
      eventId: 'gmsg-stuck-1',
      text: '已在本地事件里的消息'
    })

    // Also verify loadMoreRoomEvents reconciles an uncertain pending send
    const loadedEvent = makeEvent(3, {
      eventId: 'gmsg-load-more',
      kind: 'message.user',
      actorKind: 'user',
      author: '我',
      text: '分页拉回的待确认消息'
    })
    useHermesGroupChats.setState((s) => ({
      roomsByKey: {
        ...s.roomsByKey,
        [key]: {
          ...s.roomsByKey[key]!,
          hasMore: true
        }
      },
      pendingSends: {
        [key]: {
          eventId: 'gmsg-load-more',
          text: '分页拉回的待确认消息',
          status: 'uncertain',
          error: 'timeout'
        }
      },
      confirmedPendingByKey: {}
    }))

    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'getGroupChatLog') {
        return { ok: true, data: makeLog([loadedEvent], { cursor: 3, hasMore: false, epoch: 1 }) }
      }
      return { ok: true, data: {} }
    })

    await useHermesGroupChats.getState().loadMoreRoomEvents(target)
    expect(useHermesGroupChats.getState().pendingSends[key]).toBeUndefined()
    expect(useHermesGroupChats.getState().confirmedPendingByKey[key]).toEqual({
      eventId: 'gmsg-load-more',
      text: '分页拉回的待确认消息'
    })
  })

  it('does not flag stale when an initial undefined context is refreshed as empty strings during save', async () => {
    const target = makeTarget('gw-1', 'acc-1', 'default', 'room-empty-ctx')
    const key = groupChatKey('gw-1', 'default', 'room-empty-ctx')
    const room = makeRoom('room-empty-ctx', 'default', {
      members: [{ id: 'm-1', name: '规划师' }]
    })
    useHermesGroupChats.setState({
      roomsByKey: {
        [key]: {
          state: { ...makeRoomState(room), context: undefined },
          events: [],
          cursor: 0,
          hasMore: false,
          loading: false,
          refreshing: false
        }
      }
    })

    let resolveSave!: (res: unknown) => void
    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'updateGroupChatContext') {
        return new Promise((resolve) => {
          resolveSave = resolve
        })
      }
      if (req.op === 'getGroupChatState') {
        return { ok: true, data: { ...makeRoomState(room), context: { purpose: '新用途', notes: '', routing: 'everyone' } } }
      }
      if (req.op === 'getGroupChatLog') {
        return { ok: true, data: makeLog([], { cursor: 0, epoch: 1 }) }
      }
      return { ok: true, data: {} }
    })

    const saving = useHermesGroupChats.getState().updateContext(target, {
      purpose: '新用途',
      notes: '',
      routing: 'everyone'
    })
    await Promise.resolve()
    // Simulate a background poll normalizing undefined context into empty strings mid-save
    useHermesGroupChats.setState((s) => ({
      roomsByKey: {
        ...s.roomsByKey,
        [key]: {
          ...s.roomsByKey[key]!,
          state: { ...s.roomsByKey[key]!.state!, context: { purpose: '', notes: '' } }
        }
      }
    }))
    resolveSave({ ok: true, data: { context: { purpose: '新用途', notes: '', routing: 'everyone' } } })

    const res = await saving
    expect(res.ok).toBe(true)
    expect(useHermesGroupChats.getState().roomsByKey[key]?.state?.context).toEqual({
      purpose: '新用途',
      notes: '',
      routing: 'everyone'
    })
  })
})
