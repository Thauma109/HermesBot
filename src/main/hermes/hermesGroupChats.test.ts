import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { HERMES_CHANNELS } from '@shared/ipc'
import { DashboardError, DashboardSocket, type JsonRecord } from './hermesDashboard'
import { clearDashboardState, setDashboardAccess } from './hermesDashboardCore'
import { registerHermesIpc } from './hermesIpc'

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (event: null, request: unknown) => Promise<unknown>>(),
  profiles: new Set<string>(),
  revision: Symbol(),
  sentEvents: [] as unknown[],
  frameListeners: new Set<(frame: JsonRecord) => void>()
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: null, request: unknown) => Promise<unknown>) => fixture.handlers.set(channel, fn),
    on: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (_channel: string, payload: unknown) => fixture.sentEvents.push(payload)
      }
    }]
  }
}))
vi.mock('../accountProxy', () => ({ loadAccountProxyUrl: async () => undefined }))
vi.mock('./hermesStore', () => ({
  credentialOwner: () => 'gateway',
  getHermesAccountRevision: () => fixture.revision,
  boundDashboardNames: () => new Set(fixture.profiles),
  getHermesAccountMetadata: (id: string) => ({
    accountId: id, baseUrl: 'https://test.invalid', authMode: id === 'api' ? 'api-key' : 'dashboard',
    dashboardGroup: 'gateway', dashboardProfile: 'math'
  }),
  listHermesAccountRecords: () => ([{
    accountId: 'acc', baseUrl: 'https://test.invalid', authMode: 'dashboard',
    dashboardGroup: 'gateway', dashboardProfile: 'math', dashboardSignedIn: true
  }])
}))

const call = vi.fn<(method: string, params: JsonRecord) => Promise<JsonRecord>>()
const rpc = (request: unknown) => fixture.handlers.get(HERMES_CHANNELS.rpc)!(null, request)
const list = { accountId: 'acc', op: 'listGroupChats' }
const log = { accountId: 'acc', op: 'getGroupChatLog', profile: 'science', roomId: 'room:1' }
const missing = new DashboardError('Method not found', -32601)
beforeAll(() => registerHermesIpc())
beforeEach(() => {
  call.mockReset()
  fixture.sentEvents = []
  fixture.frameListeners.clear()
  fixture.profiles = new Set(['math', 'science'])
  setDashboardAccess('acc', { token: 'mock', expiresAt: Date.now() + 180_000 })
  vi.spyOn(DashboardSocket, 'connect').mockResolvedValue({
    isOpen: true,
    call,
    onFrame: (fn: (frame: JsonRecord) => void) => {
      fixture.frameListeners.add(fn)
      return () => fixture.frameListeners.delete(fn)
    },
    onClose: () => () => {},
    close: vi.fn()
  } as unknown as DashboardSocket)
})
afterEach(() => {
  clearDashboardState('*')
  vi.restoreAllMocks()
})

it('pages one gateway, isolates equal room IDs by bound profile and omits disbanded rooms', async () => {
  const room = { room_id: 'same', name: '讨论', profile: 'math', updated_at: 1_700_000_000,
    members: [{ member_id: 'a', display_name: '小白', profile: 'math' }, { member_id: 'b', handle: 'Bot' }] }
  call.mockResolvedValueOnce({ rooms: [room, { ...room, profile: 'foreign' }], next_offset: 100,
    unread_profiles: ['science', 'foreign'] })
    .mockResolvedValueOnce({ rooms: [room, { ...room, profile: 'science', name: '其他' },
      { ...room, room_id: 'old', disbanded_at: 1 }], next_offset: null, unread_profiles: ['science'] })
  await expect(rpc(list)).resolves.toEqual({ ok: true, data: { rooms: [
    { roomId: 'same', profile: 'math', name: '讨论', updatedAt: 1_700_000_000_000, members: [
      { id: 'a', name: '小白', displayName: '小白', profile: 'math' }, { id: 'b', name: 'Bot', handle: 'Bot' }] },
    expect.objectContaining({ roomId: 'same', profile: 'science', name: '其他' })
  ], unreadProfiles: ['science'] } })
  expect(call.mock.calls).toEqual([0, 100].map(offset => ['groups.list_all', { profile: 'math', offset, limit: 100 }]))
})

it('falls back to per-profile pages only if list_all is unsupported and preserves failures', async () => {
  call.mockRejectedValueOnce(missing)
    .mockResolvedValueOnce({ rooms: [{ room_id: 'r', name: 'A' }, { room_id: 'x', profile: 'science' }], next_offset: 100 })
    .mockResolvedValueOnce({ rooms: [{ room_id: 's', name: 'B' }], next_offset: null })
    .mockRejectedValueOnce(new DashboardError('unavailable', 503))
  await expect(rpc(list)).resolves.toMatchObject({ ok: true, data: {
    rooms: [{ roomId: 'r', profile: 'math' }, { roomId: 's', profile: 'math' }], unreadProfiles: ['science']
  } })
  expect(call.mock.calls.slice(1)).toEqual([
    ['groups.list', { profile: 'math', offset: 0, limit: 100 }],
    ['groups.list', { profile: 'math', offset: 100, limit: 100 }],
    ['groups.list', { profile: 'science', offset: 0, limit: 100 }]
  ])
})

it('does not treat expired access or invalid pagination as an empty list or retry them on another profile', async () => {
  call.mockRejectedValueOnce(new DashboardError('expired', 401))
  await expect(rpc(list)).resolves.toMatchObject({ ok: false, status: 401 })
  call.mockResolvedValue({ rooms: [], next_offset: 0 })
  await expect(rpc(list)).resolves.toMatchObject({ ok: false, status: 502 })
  expect(call).toHaveBeenCalledTimes(2)
})

it('reads message kinds, omits attachment contents and advances across non-message events', async () => {
  call.mockResolvedValueOnce({ room_id: log.roomId, profile: log.profile, authority_epoch: 3, has_more: true, events: [
    { seq: 4, kind: 'message', payload: { text: 'already read' } },
    { seq: 5, room_id: log.roomId, kind: 'message.user', actor: { id: 'desktop', kind: 'user' },
      payload: { text: 'hello' }, created_at: 1_700_000_000.5 },
    { seq: 6, kind: 'message.member', actor: { id: 'b', kind: 'member', display_name: '乙' },
      payload: { content: '  response  ', attachments: [{ name: '/tmp/chart.png', data: 'private' }] } },
    { seq: 7, kind: 'message', actor: { display_name: '甲' }, payload: { attachments: [{ path: 'private' }] } },
    { seq: 8, kind: 'turn.tools', payload: { text: 'private' } }
  ] })
  await expect(rpc({ ...log, sinceSeq: 4 })).resolves.toEqual({ ok: true, data: {
    cursor: 8, hasMore: true, epoch: 3, messages: [
      { seq: 5, author: '我', text: 'hello', createdAt: 1_700_000_000_500 },
      { seq: 6, memberId: 'b', author: '乙', text: '  response  \n[附件] chart.png', createdAt: undefined },
      { seq: 7, author: '甲', text: '[附件]', createdAt: undefined }
    ],
    events: [
      { seq: 5, kind: 'message.user', author: '我', actorKind: 'user', text: 'hello', createdAt: 1_700_000_000_500 },
      {
        seq: 6, kind: 'message.member', author: '乙', actorKind: 'member', memberId: 'b', text: '  response  ',
        attachments: [{ attachmentId: '', kind: 'file', name: 'chart.png', mime: 'application/octet-stream' }]
      },
      { seq: 7, kind: 'message', author: '甲' },
      { seq: 8, kind: 'turn.tools' }
    ]
  } })
  expect(call.mock.calls).toEqual([['groups.log', { profile: 'science', room_id: 'room:1', since_seq: 4, limit: 100 }]])
})

it('rejects unbound profiles and invalid coordinates before opening a connection', async () => {
  for (const patch of [{ profile: 'foreign' }, { profile: '' }, { roomId: '../room' }, { sinceSeq: -1 },
    { sinceSeq: '0' }, { sinceSeq: 1.5 }]) {
    await expect(rpc({ ...log, ...patch })).resolves.toMatchObject({ ok: false })
  }
  expect(DashboardSocket.connect).not.toHaveBeenCalled()
})

it.each([
  { events: [{ seq: 2 }] }, { events: [], has_more: true }, { events: [{ seq: 1, room_id: 'other' }] },
  { events: [], profile: 'math' }, { events: [], room_id: 'other' }
])('does not move past a bad log page %o', async page => {
  call.mockResolvedValue(page)
  await expect(rpc(log)).resolves.toMatchObject({ ok: false, status: 502 })
})

it('discards stale log results on profile removal or login change', async () => {
  call.mockImplementationOnce(async () => { fixture.profiles.delete('science'); return { events: [] } })
  await expect(rpc(log)).resolves.toMatchObject({ ok: false })
  fixture.profiles.add('science')
  call.mockImplementationOnce(async () => { fixture.revision = Symbol(); return { events: [] } })
  await expect(rpc(log)).resolves.toMatchObject({ ok: false, status: 409 })
})

it.each([list, log])('reports an unsupported API key or old gateway distinctly for $op', async req => {
  const unsupported = { ok: false, status: 501, code: 'group-chats-unsupported' }
  await expect(rpc({ ...req, accountId: 'api' })).resolves.toMatchObject(unsupported)
  expect(call).not.toHaveBeenCalled()
  call.mockRejectedValue(missing)
  await expect(rpc(req)).resolves.toMatchObject(unsupported)
})

it.each([new DashboardError('unknown method', 404), new DashboardError('unavailable scope', -32602, 'invalid_params')])(
  'accepts older gateways with only the scoped listing (%o)', async error => {
    fixture.profiles = new Set(['math'])
    call.mockRejectedValueOnce(error).mockResolvedValueOnce({ rooms: [{ room_id: 'single' }] })
    await expect(rpc(list)).resolves.toMatchObject({ ok: true, data: {
      rooms: [{ profile: 'math', roomId: 'single' }], unreadProfiles: []
    } })
    expect(call.mock.calls.map(([method]) => method)).toEqual(['groups.list_all', 'groups.list'])
  }
)

it('bounds pagination even when a bad gateway never sends a terminal page', async () => {
  call.mockImplementation(async (_method, params) => ({ rooms: [], next_offset: Number(params.offset) + 100 }))
  await expect(rpc(list)).resolves.toMatchObject({ ok: false, status: 502 })
  expect(call.mock.calls.length).toBe(100)
})

it('never falls back across profiles after a permission refusal or a partial list_all stream', async () => {
  const refusal = new DashboardError('forbidden', 403, 'permission_denied')
  call.mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal)
  await expect(rpc(list)).resolves.toMatchObject({ ok: false, status: 403 })
  call.mockResolvedValueOnce({ rooms: [], next_offset: 100 }).mockRejectedValueOnce(missing)
  await expect(rpc(list)).resolves.toMatchObject({ ok: false })
  expect(call.mock.calls.map(([method]) => method)).toEqual(['groups.list_all', 'groups.list', 'groups.list_all', 'groups.list_all'])
})

it('returns only the consumed cursor for a non-message page and never opens room attachments', async () => {
  call.mockResolvedValueOnce({ events: [{ seq: 1, kind: 'room.created' }, { seq: 2, kind: 'turn.started' }],
    has_more: true, authority: { gateway_id: 'here', epoch: 7 }, latest_seq: 345 })
  await expect(rpc(log)).resolves.toMatchObject({ ok: true, data: { messages: [], cursor: 2, hasMore: true, epoch: 7 } })
  expect(call.mock.calls).toEqual([['groups.log', { room_id: log.roomId, profile: log.profile, since_seq: 0, limit: 100 }]])
})

it.each([true, false])('reads Desktop snapshots alongside a live list or without group methods (live=%s)', async live => {
  fixture.profiles = new Set(['default', 'math'])
  call.mockImplementation(async method => {
    if (method === 'profiles.list') return { profiles: [
      { name: 'default', ui_meta: { 'hermes-bots-groups': { version: 3, rooms: {
        'id:one': { name: '经典群', members: [{ name: 'math' }], log: [{ from: { name: 'math' }, text: '你好' }] }
      } } } },
      { name: 'math' }
    ] }
    if (!live) throw missing
    return { rooms: [{ room_id: 'one', name: '网关群', profile: 'math' }] }
  })
  await expect(rpc(list)).resolves.toMatchObject({ ok: true, data: {
    rooms: [...(live ? [{ roomId: 'one', name: '网关群' }] : []),
      { roomId: 'classic/id:one', name: '经典群', recentMessages: [{ text: '你好' }] }],
    unreadProfiles: []
  } })
  expect(call).toHaveBeenCalledWith('profiles.list', { include_sessions: false })
  await expect(rpc({ ...log, profile: 'default', roomId: 'classic/id:one' })).resolves.toMatchObject({ ok: false, status: 400 })
  expect(call.mock.calls.some(([method]) => method === 'groups.log')).toBe(false)
})

it('preserves live rooms and reports partial results when profile metadata is temporarily unreadable', async () => {
  fixture.profiles = new Set(['default', 'math'])
  call.mockResolvedValueOnce({ rooms: [{ room_id: 'one', profile: 'math' }] }).mockRejectedValueOnce(new DashboardError('offline', 503))
  await expect(rpc(list)).resolves.toMatchObject({ ok: true, data: {
    rooms: [{ roomId: 'one' }], unreadProfiles: [], classicUnread: true
  } })
})

it('uses only the active profile for a scoped login and never probes a sibling or the default mirror', async () => {
  fixture.profiles = new Set(['math', 'default'])
  call.mockRejectedValueOnce(new DashboardError('profile scope', -32000, 'permission_denied'))
    .mockResolvedValueOnce({ rooms: [{ room_id: 'mine' }] })
  await expect(rpc(list)).resolves.toMatchObject({ ok: true, data: {
    rooms: [{ roomId: 'mine', profile: 'math' }], unreadProfiles: []
  } })
  expect(call.mock.calls.map(([method, params]) => [method, params.profile])).toEqual([
    ['groups.list_all', 'math'], ['groups.list', 'math']
  ])
})

it('does not keep classic rooms when access to the mirror has been revoked', async () => {
  fixture.profiles.add('default')
  call.mockResolvedValueOnce({ rooms: [] }).mockRejectedValueOnce(new DashboardError('forbidden', 403))
  await expect(rpc(list)).resolves.toEqual({ ok: true, data: { rooms: [], unreadProfiles: [] } })
})

it('withdraws partial pages if access to that profile is revoked during the read', async () => {
  call.mockRejectedValueOnce(missing)
    .mockResolvedValueOnce({ rooms: [{ room_id: 'revoked' }], next_offset: 100 })
    .mockRejectedValueOnce(new DashboardError('forbidden', 403))
    .mockResolvedValueOnce({ rooms: [{ room_id: 'allowed' }] })
  await expect(rpc(list)).resolves.toMatchObject({ ok: true, data: {
    rooms: [{ roomId: 'allowed', profile: 'science' }], unreadProfiles: []
  } })
})

it('keeps refresh available when a classic mirror is empty, then reads newly synced rooms', async () => {
  fixture.profiles = new Set(['default', 'math'])
  const rooms: JsonRecord = {}
  call.mockImplementation(async method => {
    if (method !== 'profiles.list') throw missing
    return { profiles: [
      { name: 'default', ui_meta: { 'hermes-bots-groups': { version: 3, rooms } } },
      { name: 'math' }
    ] }
  })
  await expect(rpc(list)).resolves.toEqual({ ok: true, data: { rooms: [], unreadProfiles: [] } })
  rooms['id:one'] = { name: '新群', members: [{ name: 'math' }], log: [{ from: { name: 'math' }, text: '消息' }] }
  await expect(rpc(list)).resolves.toMatchObject({ ok: true, data: { rooms: [{ name: '新群' }] } })
  delete rooms['id:one']
  await expect(rpc(list)).resolves.toEqual({ ok: true, data: { rooms: [], unreadProfiles: [] } })
})

it.each([
  { name: 'default' },
  { name: 'default', ui_meta: { 'hermes-bots-groups': { rooms: [] } } },
  { name: 'default', unserved: true, ui_meta: { 'hermes-bots-groups': { rooms: {} } } }
])('keeps an unavailable classic mirror distinct from an empty directory (%o)', async profile => {
  fixture.profiles.add('default')
  call.mockImplementation(async method => {
    if (method !== 'profiles.list') throw missing
    return { profiles: [profile] }
  })
  await expect(rpc(list)).resolves.toMatchObject({ ok: false, status: 501, code: 'group-chats-unsupported' })
})

it('retains a readable profile page and unreadProfiles when continuation is unsupported, and marks classicUnread on mirror failure', async () => {
  fixture.profiles = new Set(['default', 'math'])
  call.mockRejectedValueOnce(missing)
    .mockResolvedValueOnce({ rooms: [{ room_id: 'first' }], next_offset: 100 })
    .mockRejectedValueOnce(missing)
    .mockRejectedValueOnce(missing)
    .mockResolvedValueOnce({ profiles: [{ name: 'default' }] })
  await expect(rpc(list)).resolves.toMatchObject({ ok: true, data: {
    rooms: [{ roomId: 'first', profile: 'default' }], unreadProfiles: ['default', 'math']
  } })

  call.mockReset()
  call.mockRejectedValueOnce(missing)
    .mockResolvedValueOnce({ rooms: [{ room_id: 'first' }], next_offset: 100 })
    .mockRejectedValueOnce(missing)
    .mockRejectedValueOnce(missing)
    .mockRejectedValueOnce(new DashboardError('mirror unavailable', 503))
  await expect(rpc(list)).resolves.toMatchObject({ ok: true, data: {
    rooms: [{ roomId: 'first', profile: 'default' }], unreadProfiles: ['default', 'math'], classicUnread: true
  } })
})

it('only treats status 4000 without code or with invalid_params as unsupportedListing', async () => {
  for (const error of [
    new DashboardError('draining', 4000, 'runtime_draining'),
    new DashboardError('provider failed', 4000, 'provider_error')
  ]) {
    call.mockReset()
    call.mockRejectedValueOnce(error)
    await expect(rpc(list)).resolves.toMatchObject({ ok: false, status: 4000, code: error.code })
    expect(call).toHaveBeenCalledTimes(1)
  }

  // status 4000 + permission_denied is treated as scoped denial, never probes sibling profiles
  call.mockReset()
  call.mockRejectedValueOnce(new DashboardError('scoped', 4000, 'permission_denied'))
    .mockResolvedValueOnce({ rooms: [{ room_id: 'mine' }] })
  await expect(rpc(list)).resolves.toMatchObject({ ok: true, data: {
    rooms: [{ roomId: 'mine', profile: 'math' }], unreadProfiles: []
  } })
  expect(call.mock.calls.map(([method, params]) => [method, params.profile])).toEqual([
    ['groups.list_all', 'math'], ['groups.list', 'math']
  ])

  // status 4000 with no code or invalid_params falls back to per-profile listing
  for (const error of [new DashboardError('unknown', 4000), new DashboardError('bad params', 4000, 'invalid_params')]) {
    call.mockReset()
    fixture.profiles = new Set(['math'])
    call.mockRejectedValueOnce(error).mockResolvedValueOnce({ rooms: [{ room_id: 'ok' }] })
    await expect(rpc(list)).resolves.toMatchObject({ ok: true, data: {
      rooms: [{ roomId: 'ok', profile: 'math' }], unreadProfiles: []
    } })
  }
})

it('rethrows ws-timeout and closed-socket errors in per-profile and classic mirror branches and retires the status socket', async () => {
  const closeA = vi.fn()
  const closeB = vi.fn()
  const closeC = vi.fn()
  const socketA = { isOpen: true, call, onFrame: () => () => {}, onClose: () => () => {}, close: closeA }
  const socketB = { isOpen: true, call, onFrame: () => () => {}, onClose: () => () => {}, close: closeB }
  const socketC = { isOpen: true, call, onFrame: () => () => {}, onClose: () => () => {}, close: closeC }
  vi.spyOn(DashboardSocket, 'connect')
    .mockResolvedValueOnce(socketA as unknown as DashboardSocket)
    .mockResolvedValueOnce(socketB as unknown as DashboardSocket)
    .mockResolvedValueOnce(socketC as unknown as DashboardSocket)

  // 1. Per-profile ws-timeout must rethrow and retire socketA (not swallow into unreadProfiles)
  fixture.profiles = new Set(['math', 'science'])
  call.mockRejectedValueOnce(missing)
    .mockRejectedValueOnce(new DashboardError('timeout', 408, 'ws-timeout'))
  await expect(rpc(list)).resolves.toMatchObject({ ok: false, status: 408, code: 'ws-timeout' })
  expect(closeA).toHaveBeenCalledTimes(1)
  expect(call).toHaveBeenCalledTimes(2)

  // 2. Classic mirror ws-timeout must rethrow and retire socketB (not swallow into classicUnread)
  call.mockReset()
  fixture.profiles = new Set(['default', 'math'])
  call.mockResolvedValueOnce({ rooms: [{ room_id: 'live', profile: 'math' }] })
    .mockRejectedValueOnce(new DashboardError('mirror timeout', 408, 'ws-timeout'))
  await expect(rpc(list)).resolves.toMatchObject({ ok: false, status: 408, code: 'ws-timeout' })
  expect(closeB).toHaveBeenCalledTimes(1)

  // 3. Disconnected socket (!link.isOpen) in per-profile branch must rethrow instead of probing siblings
  call.mockReset()
  fixture.profiles = new Set(['math', 'science'])
  call.mockRejectedValueOnce(missing)
    .mockImplementationOnce(async () => {
      socketC.isOpen = false
      throw new DashboardError('closed', 0)
    })
  await expect(rpc(list)).resolves.toMatchObject({ ok: false })
  expect(call).toHaveBeenCalledTimes(2)
})

it('parses group capabilities, enriched room metadata and full group state', async () => {
  call.mockResolvedValueOnce({
    driver: true,
    persistent_process: true,
    methods: ['groups.capabilities', 'groups.state', 'groups.send', 'groups.attachment.upload'],
    features: ['authority_epoch', 'idempotent_send'],
    seatable_profiles: ['math', 'science'],
    max_log_limit: 200
  })
  await expect(rpc({ accountId: 'acc', op: 'getGroupChatCapabilities', profile: 'science' })).resolves.toEqual({
    ok: true,
    data: {
      driver: true,
      persistentProcess: true,
      methods: ['groups.capabilities', 'groups.state', 'groups.send', 'groups.attachment.upload'],
      features: ['authority_epoch', 'idempotent_send'],
      seatableProfiles: ['math', 'science'],
      maxLogLimit: 200
    }
  })
  expect(call).toHaveBeenLastCalledWith('groups.capabilities', { profile: 'science' })

  await expect(rpc({ accountId: 'acc', op: 'getGroupChatCapabilities', profile: 'foreign' })).resolves.toMatchObject({
    ok: false, status: 403
  })

  call.mockResolvedValueOnce({
    rooms: [{
      room_id: 'r:meta',
      profile: 'math',
      name: '核心讨论组',
      revision: 4,
      latest_seq: 19,
      authority_epoch: 2,
      updated_at: 1_700_000_123,
      members: [
        { member_id: 'm1', display_name: '数学', handle: 'math', profile: 'math', target: { kind: 'local', profile: 'math' } },
        { member_id: 'm2', display_name: '远端', handle: 'peerbot', target: { kind: 'peer', profile: 'remote' } }
      ]
    }],
    next_offset: null
  })
  await expect(rpc(list)).resolves.toMatchObject({
    ok: true,
    data: {
      rooms: [{
        roomId: 'r:meta',
        profile: 'math',
        name: '核心讨论组',
        revision: 4,
        latestSeq: 19,
        authorityEpoch: 2,
        updatedAt: 1_700_000_123_000,
        members: [
          { id: 'm1', name: '数学', profile: 'math', handle: 'math', target: { kind: 'local', profile: 'math' } },
          { id: 'm2', name: '远端', handle: 'peerbot', target: { kind: 'peer', profile: 'remote' } }
        ]
      }]
    }
  })

  call.mockResolvedValueOnce({
    room: {
      room_id: 'room:1',
      profile: 'science',
      name: '科研群',
      revision: 3,
      latest_seq: 12,
      authority_epoch: 5,
      members: [
        { member_id: 'm1', display_name: '数学', handle: 'math', profile: 'math' },
        { member_id: 'm2', display_name: '物理', handle: 'sci', profile: 'science' }
      ]
    },
    context: {
      purpose: '一起核对公式',
      notes: '先写推导再验证',
      routing: 'lead',
      lead_member_id: 'm1'
    },
    change_events: true,
    driver_status: {
      working: true,
      blocked: false,
      member_activity: [
        { member_id: 'm1', profile: 'math', status: 'working', phase: 'tool', tool_name: 'terminal', summary: '运行验证脚本' }
      ],
      counts: { running: 1, settled: 4 },
      pending_actions: [{
        kind: 'approval',
        member_id: 'm1',
        task_id: 'task-1',
        execution_generation: 2,
        request_id: 'req-1',
        approval: {
          request_id: 'req-1',
          prompt_id: 'req-1',
          command: 'pytest -q',
          description: '运行单测',
          choices: ['once', 'deny'],
          tool_name: 'terminal'
        }
      }],
      max_rounds: 6,
      max_continues: 3,
      routing_modes: ['auto', 'everyone', 'lead']
    }
  })
  await expect(rpc({ accountId: 'acc', op: 'getGroupChatState', profile: 'science', roomId: 'room:1' })).resolves.toEqual({
    ok: true,
    data: {
      room: {
        roomId: 'room:1',
        profile: 'science',
        name: '科研群',
        revision: 3,
        latestSeq: 12,
        authorityEpoch: 5,
        members: [
          { id: 'm1', name: '数学', displayName: '数学', profile: 'math', handle: 'math' },
          { id: 'm2', name: '物理', displayName: '物理', profile: 'science', handle: 'sci' }
        ]
      },
      context: {
        purpose: '一起核对公式',
        notes: '先写推导再验证',
        routing: 'lead',
        leadMemberId: 'm1'
      },
      changeEvents: true,
      driverStatus: {
        working: true,
        blocked: false,
        memberActivity: [{
          memberId: 'm1',
          profile: 'math',
          status: 'working',
          phase: 'tool',
          toolName: 'terminal',
          summary: '运行验证脚本'
        }],
        counts: { running: 1, settled: 4 },
        pendingActions: [{
          kind: 'approval',
          memberId: 'm1',
          taskId: 'task-1',
          executionGeneration: 2,
          requestId: 'req-1',
          approval: {
            requestId: 'req-1',
            promptId: 'req-1',
            command: 'pytest -q',
            description: '运行单测',
            choices: ['once', 'deny'],
            toolName: 'terminal'
          }
        }],
        maxRounds: 6,
        maxContinues: 3,
        routingModes: ['auto', 'everyone', 'lead']
      }
    }
  })

  call.mockResolvedValueOnce({ room: { room_id: 'other-room', profile: 'science', name: '错群' } })
  await expect(rpc({ accountId: 'acc', op: 'getGroupChatState', profile: 'science', roomId: 'room:1' })).resolves.toMatchObject({
    ok: false, status: 502
  })
})

it('maps all upstream group log event kinds into structured events while preserving messages', async () => {
  call.mockResolvedValueOnce({
    room_id: 'room:1',
    profile: 'science',
    authority_epoch: 2,
    has_more: false,
    events: [
      {
        seq: 1, event_id: 'ev-1', kind: 'message.user', created_at: 1_700_000_001,
        actor: { kind: 'user', id: 'cron:daily', display_name: '日报任务' },
        payload: { text: '早报汇总', thread_id: 'ev-1' }
      },
      {
        seq: 2, event_id: 'ev-2', kind: 'room.routed',
        payload: { discussion_event_id: 'ev-1', member_ids: ['m1', 'm2'], everyone: false }
      },
      {
        seq: 3, event_id: 'ev-3', kind: 'message.member',
        actor: { kind: 'member', id: 'm1', display_name: '数学' },
        payload: {
          text: '推导完成',
          thread_id: 'ev-1',
          attachments: [{ attachment_id: 'att-1', kind: 'image', name: 'proof.png', mime: 'image/png', size: 2048 }]
        }
      },
      {
        seq: 4, event_id: 'ev-4', kind: 'turn.tools',
        payload: { message_event_id: 'ev-3', tools: [{ id: 't1', name: 'python', status: 'completed', summary: 'sympy 校验通过' }] }
      },
      {
        seq: 5, event_id: 'ev-5', kind: 'room.activity',
        payload: { status: 'bounded', discussion_event_id: 'ev-1', message_count: 12 }
      },
      {
        seq: 6, event_id: 'ev-6', kind: 'room.continued',
        payload: { discussion_event_id: 'ev-1' }
      },
      {
        seq: 7, event_id: 'ev-7', kind: 'room.members_changed',
        payload: {
          previous_members: [{ member_id: 'm1', handle: 'math', profile: 'math' }],
          members: [{ member_id: 'm1', handle: 'math', profile: 'math' }, { member_id: 'm2', handle: 'sci', profile: 'science' }]
        }
      },
      { seq: 8, event_id: 'ev-8', kind: 'turn.failed', payload: { member_id: 'm2', error: 'provider timeout' } },
      { seq: 9, event_id: 'ev-9', kind: 'turn.cancelled', payload: { member_id: 'm2', reason: 'user_stop' } },
      { seq: 10, event_id: 'ev-10', kind: 'turn.deferred', payload: { member_id: 'm2', reason: 'quota_wait' } },
      { seq: 11, event_id: 'ev-11', kind: 'member.unavailable', payload: { member_id: 'm2', reason: 'offline' } },
      { seq: 12, event_id: 'ev-12', kind: 'room.stop_requested', payload: { reason: 'manual' } },
      { seq: 13, event_id: 'ev-13', kind: 'authority.lost', payload: { reason: 'superseded' } },
      { seq: 14, event_id: 'ev-14', kind: 'room.disbanded', payload: { reason: 'owner_disbanded' } }
    ]
  })
  const res = await rpc({ ...log, limit: 50, includeDisbanded: true }) as { ok: true; data: { messages: unknown[]; events: Record<string, unknown>[]; cursor: number } }
  expect(call).toHaveBeenCalledWith('groups.log', {
    profile: 'science', room_id: 'room:1', since_seq: 0, limit: 50, include_disbanded: true
  })
  expect(res.ok).toBe(true)
  expect(res.data.cursor).toBe(14)
  expect(res.data.messages).toHaveLength(2)
  expect(res.data.events).toHaveLength(14)
  expect(res.data.events[0]).toMatchObject({ seq: 1, eventId: 'ev-1', kind: 'message.user', scheduled: true, threadId: 'ev-1', text: '早报汇总' })
  expect(res.data.events[1]).toMatchObject({ seq: 2, kind: 'room.routed', discussionEventId: 'ev-1', routedMemberIds: ['m1', 'm2'], routedEveryone: false })
  expect(res.data.events[2]).toMatchObject({
    seq: 3, kind: 'message.member', memberId: 'm1',
    attachments: [{ attachmentId: 'att-1', kind: 'image', name: 'proof.png', mime: 'image/png', size: 2048 }]
  })
  expect(res.data.events[3]).toMatchObject({
    seq: 4, kind: 'turn.tools', messageEventId: 'ev-3',
    tools: [{ id: 't1', name: 'python', status: 'completed', summary: 'sympy 校验通过' }]
  })
  expect(res.data.events[4]).toMatchObject({ seq: 5, kind: 'room.activity', activityStatus: 'bounded', discussionEventId: 'ev-1', messageCount: 12 })
  expect(res.data.events[5]).toMatchObject({ seq: 6, kind: 'room.continued', discussionEventId: 'ev-1' })
  expect(res.data.events[6]).toMatchObject({
    seq: 7, kind: 'room.members_changed',
    previousMembers: [{ id: 'm1', handle: 'math', profile: 'math' }],
    members: [{ id: 'm1', handle: 'math', profile: 'math' }, { id: 'm2', handle: 'sci', profile: 'science' }]
  })
  expect(res.data.events[7]).toMatchObject({ seq: 8, kind: 'turn.failed', memberId: 'm2', error: 'provider timeout' })
  expect(res.data.events[8]).toMatchObject({ seq: 9, kind: 'turn.cancelled', memberId: 'm2', reason: 'user_stop' })
  expect(res.data.events[9]).toMatchObject({ seq: 10, kind: 'turn.deferred', memberId: 'm2', reason: 'quota_wait' })
  expect(res.data.events[10]).toMatchObject({ seq: 11, kind: 'member.unavailable', memberId: 'm2', reason: 'offline' })
  expect(res.data.events[11]).toMatchObject({ seq: 12, kind: 'room.stop_requested', reason: 'manual' })
  expect(res.data.events[12]).toMatchObject({ seq: 13, kind: 'authority.lost', reason: 'superseded' })
  expect(res.data.events[13]).toMatchObject({ seq: 14, kind: 'room.disbanded', reason: 'owner_disbanded' })
})

const groupSend = {
  accountId: 'acc', op: 'sendGroupChatMessage', profile: 'science', roomId: 'room:1',
  eventId: 'client-1', threadId: 'root-1', text: '请阅读'
}

it.each([
  // DashboardSocket normalizes scalar and null JSON-RPC results to {}.
  {}, { driver_started: true }, { client_event_id: 'client-1' }, { accepted: 'true' },
  { ok: false }, { success: false }, { accepted: true, ok: false }, { accepted: true, success: false },
  { accepted: false }, { accepted: true, admitted: false }, { accepted: true, error: 'refused' },
  { accepted: true, client_event_id: '' }, { accepted: true, client_event_id: 'another' },
  { accepted: true, profile: 'math' }, { accepted: true, room_id: 'room:2' },
  { accepted: true, event: { seq: 1, room_id: 'room:2' } },
  { accepted: true, event: { seq: 1, profile: 'math' } },
  { accepted: true, event: { seq: 1, client_event_id: 'another' } },
  { accepted: true, event: { seq: 1, payload: { thread_id: 'another' } } },
  { accepted: true, client_event_id: 'client-1', event: { seq: 1, kind: 'message.member' } },
  { accepted: true, event: { seq: 1, kind: 'turn.failed' } },
  { accepted: true, event: { seq: 1, kind: 'message', actor: { kind: 'member' } } },
  { accepted: true, event: { seq: 1, kind: 'message.user', actor: { kind: 'system' } } },
  { accepted: true, event: { seq: 1, kind: 'message.user', actor: { kind: 'user', id: 'cron:daily' } } },
  { admitted: false, client_event_id: 'another' }
])('keeps an unconfirmed or unrelated group receipt eligible for same-ID retry: %j', async receipt => {
  call.mockResolvedValueOnce(receipt)
  const response = await rpc(groupSend)
  expect(response).toMatchObject({ ok: false, status: 502 })
  expect(response).not.toHaveProperty('admitted')
  expect(response).not.toHaveProperty('data')
  expect(call).toHaveBeenCalledTimes(1)
})

it('distinguishes a refusal before admission from an uncertain group result', async () => {
  call.mockResolvedValueOnce({ admitted: false, client_event_id: groupSend.eventId })
  await expect(rpc(groupSend)).resolves.toMatchObject({ ok: false, admitted: false })
})

it('accepts minimal group confirmations without conflating server IDs or participant profiles with the sender', async () => {
  call.mockResolvedValueOnce({ accepted: true })
  await expect(rpc(groupSend)).resolves.toMatchObject({
    ok: true, data: { accepted: true, clientEventId: groupSend.eventId }
  })
  call.mockResolvedValueOnce({ accepted: true, event: { seq: 2, kind: 'message', actor: { kind: 'user' } } })
  await expect(rpc(groupSend)).resolves.toMatchObject({
    ok: true, data: { event: { seq: 2, kind: 'message', actorKind: 'user' } }
  })
  call.mockResolvedValueOnce({
    accepted: true, client_event_id: groupSend.eventId, room_id: groupSend.roomId, profile: groupSend.profile,
    event: {
      seq: 3, kind: 'message.user', event_id: 'server-assigned-3', profile: groupSend.profile,
      room_id: groupSend.roomId, actor: { kind: 'user', profile: 'math' },
      payload: { thread_id: groupSend.threadId, text: groupSend.text, profile: 'math' }
    }
  })
  await expect(rpc(groupSend)).resolves.toMatchObject({
    ok: true, data: { clientEventId: groupSend.eventId, event: { seq: 3, eventId: 'server-assigned-3', text: groupSend.text } }
  })
})

it('sends group chat messages and preserves admitted=false vs uncertain retry semantics', async () => {
  call.mockResolvedValueOnce({
    accepted: true,
    client_event_id: 'evt-1',
    driver_started: true,
    event: { seq: 9, event_id: 'usr:evt-1', kind: 'message.user', actor: { kind: 'user', id: 'desktop' }, payload: { text: '大家好', thread_id: 'evt-1' } }
  })
  await expect(rpc({
    accountId: 'acc',
    op: 'sendGroupChatMessage',
    profile: 'science',
    roomId: 'room:1',
    eventId: 'evt-1',
    text: '大家好',
    threadId: 'evt-1',
    attachments: [{ attachmentId: 'att-1', kind: 'image', name: 'chart.png', mime: 'image/png', size: 123 }]
  })).resolves.toEqual({
    ok: true,
    data: {
      accepted: true,
      clientEventId: 'evt-1',
      driverStarted: true,
      event: { seq: 9, eventId: 'usr:evt-1', kind: 'message.user', author: '我', actorKind: 'user', text: '大家好', threadId: 'evt-1' }
    }
  })
  expect(call).toHaveBeenLastCalledWith('groups.send', {
    profile: 'science',
    room_id: 'room:1',
    event_id: 'evt-1',
    payload: {
      text: '大家好',
      thread_id: 'evt-1',
      attachments: [{ attachment_id: 'att-1', kind: 'image', name: 'chart.png', mime: 'image/png', size: 123 }]
    }
  })

  call.mockResolvedValueOnce({
    accepted: true,
    client_event_id: 'evt-top',
    driver_started: true
  })
  await expect(rpc({
    accountId: 'acc',
    op: 'sendGroupChatMessage',
    profile: 'science',
    roomId: 'room:1',
    eventId: 'evt-top',
    text: '不带 threadId 的顶层消息'
  })).resolves.toMatchObject({ ok: true, data: { accepted: true, clientEventId: 'evt-top' } })
  expect(call).toHaveBeenLastCalledWith('groups.send', {
    profile: 'science',
    room_id: 'room:1',
    event_id: 'evt-top',
    payload: {
      text: '不带 threadId 的顶层消息',
      thread_id: 'evt-top'
    }
  })

  // Gateway error with meta.admitted=false or status 4123 / 5124 forwards admitted: false
  call.mockRejectedValueOnce(new DashboardError('worker unavailable', 4123, undefined, undefined, { admitted: false }))
  await expect(rpc({
    accountId: 'acc', op: 'sendGroupChatMessage', profile: 'science', roomId: 'room:1', eventId: 'evt-2', text: 'hi'
  })).resolves.toMatchObject({ ok: false, status: 4123, admitted: false })

  call.mockRejectedValueOnce(new DashboardError('refused before commit', 5124))
  await expect(rpc({
    accountId: 'acc', op: 'sendGroupChatMessage', profile: 'science', roomId: 'room:1', eventId: 'evt-3', text: 'hi'
  })).resolves.toMatchObject({ ok: false, status: 5124, admitted: false })

  // Uncertain timeout MUST NOT include admitted: false so UI keeps eventId locked for idempotent retry
  call.mockRejectedValueOnce(new DashboardError('timeout', 408, 'ws-timeout'))
  const uncertain = await rpc({
    accountId: 'acc', op: 'sendGroupChatMessage', profile: 'science', roomId: 'room:1', eventId: 'evt-4', text: 'hi'
  }) as Record<string, unknown>
  expect(uncertain).toMatchObject({ ok: false, status: 408, code: 'ws-timeout' })
  expect(uncertain.admitted).toBeUndefined()

  // Pre-flight validation rejects classic/ rooms and empty messages with admitted: false without opening socket
  const callsBefore = call.mock.calls.length
  await expect(rpc({
    accountId: 'acc', op: 'sendGroupChatMessage', profile: 'science', roomId: 'classic/id:1', eventId: 'evt-5', text: 'hi'
  })).resolves.toMatchObject({ ok: false, status: 400, admitted: false })
  await expect(rpc({
    accountId: 'acc', op: 'sendGroupChatMessage', profile: 'science', roomId: 'room:1', eventId: 'evt-6', text: '   '
  })).resolves.toMatchObject({ ok: false, status: 400, admitted: false })
  expect(call.mock.calls.length).toBe(callsBefore)
})

it('uploads and downloads group chat attachments with strict 15 MB size enforcement', async () => {
  const sampleBase64 = Buffer.from('hello-group-file').toString('base64')
  call.mockResolvedValueOnce({
    attachment_id: 'att-99',
    kind: 'file',
    name: 'notes.txt',
    mime: 'text/plain',
    size: 16,
    sha256: 'abc123'
  })
  await expect(rpc({
    accountId: 'acc',
    op: 'uploadGroupChatAttachment',
    profile: 'science',
    roomId: 'room:1',
    uploadId: 'up-1',
    kind: 'file',
    name: 'notes.txt',
    mime: 'text/plain',
    dataBase64: sampleBase64
  })).resolves.toEqual({
    ok: true,
    data: { attachmentId: 'att-99', kind: 'file', name: 'notes.txt', mime: 'text/plain', size: 16, sha256: 'abc123' }
  })

  // PDF upload normalizes kind to 'pdf' and decimal 15_000_000 byte cap rejects 15_000_001 bytes
  call.mockResolvedValueOnce({
    attachment_id: 'att-pdf',
    kind: 'pdf',
    name: 'paper.pdf',
    mime: 'application/pdf',
    size: 16
  })
  await expect(rpc({
    accountId: 'acc',
    op: 'uploadGroupChatAttachment',
    profile: 'science',
    roomId: 'room:1',
    uploadId: 'up-pdf',
    kind: 'file',
    name: 'paper.pdf',
    mime: 'application/pdf',
    dataBase64: sampleBase64
  })).resolves.toMatchObject({ ok: true, data: { attachmentId: 'att-pdf', kind: 'pdf' } })
  expect(call).toHaveBeenLastCalledWith(
    'groups.attachment.upload',
    expect.objectContaining({ kind: 'pdf', mime: 'application/pdf' }),
    60_000,
    24 * 1024 * 1024
  )

  // > 15_000_000 bytes (even under 15 MiB = 15_728_640) rejected before opening connection
  const justOverDecimal15Mb = 'A'.repeat(20_000_004)
  const callsBefore = call.mock.calls.length
  await expect(rpc({
    accountId: 'acc',
    op: 'uploadGroupChatAttachment',
    profile: 'science',
    roomId: 'room:1',
    uploadId: 'up-2',
    kind: 'file',
    name: 'huge.bin',
    mime: 'application/octet-stream',
    dataBase64: justOverDecimal15Mb
  })).resolves.toMatchObject({ ok: false, status: 413 })
  expect(call.mock.calls.length).toBe(callsBefore)

  // sendGroupChatMessage rejects missing size, >8 attachments, or >25_000_000 total bytes
  await expect(rpc({
    accountId: 'acc',
    op: 'sendGroupChatMessage',
    profile: 'science',
    roomId: 'room:1',
    eventId: 'evt-no-size',
    text: 'pdf',
    attachments: [{ attachmentId: 'att-pdf', kind: 'pdf', name: 'paper.pdf', mime: 'application/pdf' }]
  })).resolves.toMatchObject({ ok: false, status: 400, admitted: false })
  await expect(rpc({
    accountId: 'acc',
    op: 'sendGroupChatMessage',
    profile: 'science',
    roomId: 'room:1',
    eventId: 'evt-too-many',
    text: 'many',
    attachments: Array.from({ length: 9 }, (_, i) => ({
      attachmentId: `att-${i}`, kind: 'file', name: `f${i}.txt`, mime: 'text/plain', size: 10
    }))
  })).resolves.toMatchObject({ ok: false, status: 400, admitted: false })
  await expect(rpc({
    accountId: 'acc',
    op: 'sendGroupChatMessage',
    profile: 'science',
    roomId: 'room:1',
    eventId: 'evt-too-large-total',
    text: 'big',
    attachments: [
      { attachmentId: 'a1', kind: 'file', name: 'a.bin', mime: 'application/octet-stream', size: 13_000_000 },
      { attachmentId: 'a2', kind: 'file', name: 'b.bin', mime: 'application/octet-stream', size: 13_000_000 }
    ]
  })).resolves.toMatchObject({ ok: false, status: 413, admitted: false })
  expect(call.mock.calls.length).toBe(callsBefore)

  call.mockResolvedValueOnce({
    attachment_id: 'att-99',
    kind: 'file',
    name: 'notes.txt',
    mime: 'text/plain',
    size: 16,
    data_base64: sampleBase64
  })
  await expect(rpc({
    accountId: 'acc',
    op: 'downloadGroupChatAttachment',
    profile: 'science',
    roomId: 'room:1',
    eventId: 'ev-3',
    attachmentId: 'att-99'
  })).resolves.toEqual({
    ok: true,
    data: { attachmentId: 'att-99', kind: 'file', name: 'notes.txt', mime: 'text/plain', size: 16, dataBase64: sampleBase64 }
  })
})

it('handles stop, continue, retry and approve group chat control methods', async () => {
  call.mockResolvedValueOnce({ cancelled: 2 })
  await expect(rpc({
    accountId: 'acc', op: 'stopGroupChat', profile: 'science', roomId: 'room:1', cancelId: 'cancel-1'
  })).resolves.toEqual({ ok: true, data: { cancelled: 2 } })
  expect(call).toHaveBeenLastCalledWith('groups.stop', { profile: 'science', room_id: 'room:1', cancel_id: 'cancel-1' })

  call.mockResolvedValueOnce({
    continued: true,
    event: { seq: 15, event_id: 'ev-15', kind: 'room.continued', payload: { discussion_event_id: 'ev-1' } }
  })
  await expect(rpc({
    accountId: 'acc', op: 'continueGroupChat', profile: 'science', roomId: 'room:1', discussionEventId: 'ev-1'
  })).resolves.toEqual({
    ok: true,
    data: { continued: true, event: { seq: 15, eventId: 'ev-15', kind: 'room.continued', discussionEventId: 'ev-1' } }
  })

  call.mockResolvedValueOnce({
    retried: true,
    task: { room_id: 'room:1', task_id: 't-1', thread_id: 'th-1', turn_id: 'turn-1', status: 'queued', execution_generation: 4, cancel_generation: 1 }
  })
  await expect(rpc({
    accountId: 'acc', op: 'retryGroupChatTask', profile: 'science', roomId: 'room:1', taskId: 't-1', memberId: 'm1', executionGeneration: 3
  })).resolves.toEqual({
    ok: true,
    data: {
      retried: true,
      task: { roomId: 'room:1', taskId: 't-1', threadId: 'th-1', turnId: 'turn-1', status: 'queued', executionGeneration: 4, cancelGeneration: 1 }
    }
  })

  call.mockResolvedValueOnce({ approved: true, result: { status: 'resolved' } })
  await expect(rpc({
    accountId: 'acc',
    op: 'approveGroupChatAction',
    profile: 'science',
    roomId: 'room:1',
    memberId: 'm1',
    taskId: 't-1',
    executionGeneration: 4,
    requestId: 'req-1',
    choice: 'once'
  })).resolves.toEqual({ ok: true, data: { approved: true, result: { status: 'resolved' } } })

  await expect(rpc({
    accountId: 'acc',
    op: 'approveGroupChatAction',
    profile: 'science',
    roomId: 'room:1',
    memberId: 'm1',
    taskId: 't-1',
    executionGeneration: 4,
    requestId: 'req-1',
    choice: 'always'
  })).resolves.toMatchObject({ ok: false, status: 400 })
})

it('validates and executes create, rename, members update, context update and disband methods', async () => {
  // createGroupChat validations: <2 members, reserved handle, duplicate handle, empty name
  for (const bad of [
    { name: '  ', members: [{ memberId: 'a', profile: 'math', handle: 'math' }, { memberId: 'b', profile: 'science', handle: 'sci' }] },
    { name: '群', members: [{ memberId: 'a', profile: 'math', handle: 'math' }] },
    { name: '群', members: [{ memberId: 'a', profile: 'math', handle: 'everyone' }, { memberId: 'b', profile: 'science', handle: 'sci' }] },
    { name: '群', members: [{ memberId: 'a', profile: 'math', handle: 'all' }, { memberId: 'b', profile: 'science', handle: 'sci' }] },
    { name: '群', members: [{ memberId: 'a', profile: 'math', handle: 'Bot' }, { memberId: 'b', profile: 'science', handle: 'bot' }] }
  ]) {
    await expect(rpc({ accountId: 'acc', op: 'createGroupChat', roomId: 'room:new', ...bad })).resolves.toMatchObject({
      ok: false, status: 400
    })
  }
  expect(call).not.toHaveBeenCalled()

  call.mockResolvedValueOnce({
    room: {
      room_id: 'room:new',
      profile: 'math',
      name: '数学科研群',
      revision: 1,
      members: [
        { member_id: 'm1', profile: 'math', handle: 'math', display_name: '数学' },
        { member_id: 'm2', profile: 'science', handle: 'sci', display_name: '物理' }
      ]
    }
  })
  await expect(rpc({
    accountId: 'acc',
    op: 'createGroupChat',
    roomId: 'room:new',
    name: '数学科研群',
    members: [
      { memberId: 'm1', profile: 'math', handle: 'math', displayName: '数学' },
      { memberId: 'm2', profile: 'science', handle: 'sci', displayName: '物理' }
    ]
  })).resolves.toMatchObject({
    ok: true,
    data: { room: { roomId: 'room:new', profile: 'math', name: '数学科研群', revision: 1 } }
  })

  call.mockResolvedValueOnce({
    room: { room_id: 'room:new', profile: 'math', name: '新群名', revision: 2, members: [] }
  })
  await expect(rpc({
    accountId: 'acc', op: 'renameGroupChat', profile: 'math', roomId: 'room:new', eventId: 'ren-1', name: '新群名'
  })).resolves.toMatchObject({ ok: true, data: { room: { roomId: 'room:new', name: '新群名', revision: 2 } } })

  call.mockResolvedValueOnce({
    room: {
      room_id: 'room:new',
      profile: 'math',
      name: '新群名',
      revision: 3,
      members: [
        { member_id: 'm1', profile: 'math', handle: 'math' },
        { member_id: 'm3', handle: 'peer', target: { kind: 'peer', profile: 'remote' } }
      ]
    }
  })
  await expect(rpc({
    accountId: 'acc',
    op: 'updateGroupChatMembers',
    profile: 'math',
    roomId: 'room:new',
    eventId: 'mem-1',
    expectedRevision: 2,
    members: [
      { memberId: 'm1', profile: 'math', handle: 'math' },
      { memberId: 'm3', handle: 'peer', target: { kind: 'peer', profile: 'remote' } }
    ]
  })).resolves.toMatchObject({ ok: true, data: { room: { roomId: 'room:new', revision: 3 } } })

  // updateGroupChatContext validations: purpose > 500 chars, notes > 4096 UTF-8 bytes
  await expect(rpc({
    accountId: 'acc', op: 'updateGroupChatContext', profile: 'math', roomId: 'room:new', eventId: 'ctx-1',
    purpose: 'x'.repeat(501), notes: ''
  })).resolves.toMatchObject({ ok: false, status: 400 })
  await expect(rpc({
    accountId: 'acc', op: 'updateGroupChatContext', profile: 'math', roomId: 'room:new', eventId: 'ctx-2',
    purpose: 'ok', notes: '中'.repeat(1366) // 4098 UTF-8 bytes
  })).resolves.toMatchObject({ ok: false, status: 400 })

  call.mockResolvedValueOnce({
    context: { purpose: '对齐方案', notes: '保持简洁', routing: 'auto', lead_member_id: '' }
  })
  await expect(rpc({
    accountId: 'acc', op: 'updateGroupChatContext', profile: 'math', roomId: 'room:new', eventId: 'ctx-3',
    purpose: '对齐方案', notes: '保持简洁', routing: 'auto', leadMemberId: ''
  })).resolves.toEqual({
    ok: true,
    data: { context: { purpose: '对齐方案', notes: '保持简洁', routing: 'auto' } }
  })

  // disbandGroupChat: verifies tombstone.room_id and finite disbanded_at
  call.mockResolvedValueOnce({ tombstone: { room_id: 'wrong', disbanded_at: 1_700_000_000 } })
  await expect(rpc({
    accountId: 'acc', op: 'disbandGroupChat', profile: 'math', roomId: 'room:new', cancelId: 'dis-1'
  })).resolves.toMatchObject({ ok: false, status: 502 })

  // Reject disbanded: false or mismatched tombstone profile
  call.mockResolvedValueOnce({ disbanded: false, tombstone: { room_id: 'room:new', disbanded_at: 1_700_000_000 } })
  await expect(rpc({
    accountId: 'acc', op: 'disbandGroupChat', profile: 'math', roomId: 'room:new', cancelId: 'dis-false'
  })).resolves.toMatchObject({ ok: false, status: 502 })

  call.mockResolvedValueOnce({ tombstone: { room_id: 'room:new', profile: 'other', disbanded_at: 1_700_000_000 } })
  await expect(rpc({
    accountId: 'acc', op: 'disbandGroupChat', profile: 'math', roomId: 'room:new', cancelId: 'dis-prof'
  })).resolves.toMatchObject({ ok: false, status: 502 })

  // Reject mismatched roomRow.profile on renameGroupChat
  call.mockResolvedValueOnce({ room: { room_id: 'room:new', profile: 'other', name: 'Renamed', members: [] } })
  await expect(rpc({
    accountId: 'acc', op: 'renameGroupChat', profile: 'math', roomId: 'room:new', eventId: 'ren-bad', name: 'Renamed'
  })).resolves.toMatchObject({ ok: false, status: 502 })

  // Sanitize path separators in downloadGroupChatAttachment name
  call.mockResolvedValueOnce({
    attachment_id: 'att-1',
    kind: 'file',
    name: '../../evil\\secret.txt',
    mime: 'text/plain',
    data_base64: Buffer.from('hello').toString('base64')
  })
  await expect(rpc({
    accountId: 'acc', op: 'downloadGroupChatAttachment', profile: 'math', roomId: 'room:new', eventId: 'e1', attachmentId: 'att-1'
  })).resolves.toMatchObject({
    ok: true,
    data: { name: '.._.._evil_secret.txt' }
  })

  call.mockResolvedValueOnce({ tombstone: { room_id: 'room:new', disbanded_at: 1_700_000_500 } })
  await expect(rpc({
    accountId: 'acc', op: 'disbandGroupChat', profile: 'math', roomId: 'room:new', cancelId: 'dis-2'
  })).resolves.toEqual({
    ok: true,
    data: { disbanded: true, roomId: 'room:new', disbandedAt: 1_700_000_500_000 }
  })
})

it('preserves full peer target fields, omits unset display_name, maps stopping activity to working, and rejects non-positive retry generation', async () => {
  const digest = 'a'.repeat(64)
  call.mockResolvedValueOnce({
    room: {
      room_id: 'room:peer',
      profile: 'math',
      name: '跨网关群',
      revision: 2,
      members: [
        { member_id: 'm1', profile: 'math', handle: 'math', target: { kind: 'local', profile: 'math' } },
        {
          member_id: 'm2',
          profile: 'remote-eng',
          handle: 'remote',
          target: {
            kind: 'peer',
            profile: 'remote-eng',
            peer_id: 'peer-1',
            installation_id: 'inst-1',
            capability_digest: digest
          }
        }
      ]
    },
    driver_status: {
      working: true,
      member_activity: [{ member_id: 'm1', profile: 'math', status: 'stopping' }]
    }
  })
  const stateRes = await rpc({ accountId: 'acc', op: 'getGroupChatState', profile: 'math', roomId: 'room:peer' }) as {
    ok: true; data: { room: { members: Array<Record<string, unknown>> }; driverStatus?: { memberActivity?: Array<{ status: string }> } }
  }
  expect(stateRes.ok).toBe(true)
  expect(stateRes.data.room.members[0]).toEqual({
    id: 'm1',
    name: 'math',
    profile: 'math',
    handle: 'math',
    target: { kind: 'local', profile: 'math' }
  })
  expect(stateRes.data.room.members[0]!.displayName).toBeUndefined()
  expect(stateRes.data.room.members[1]).toEqual({
    id: 'm2',
    name: 'remote',
    profile: 'remote-eng',
    handle: 'remote',
    target: {
      kind: 'peer',
      profile: 'remote-eng',
      peerId: 'peer-1',
      installationId: 'inst-1',
      capabilityDigest: digest
    }
  })
  expect(stateRes.data.driverStatus?.memberActivity?.[0]?.status).toBe('working')

  // Round-trip members via updateGroupChatMembers without fabricating display_name and keeping full peer target
  call.mockResolvedValueOnce({
    room: { room_id: 'room:peer', profile: 'math', name: '跨网关群', revision: 3, members: [] }
  })
  await expect(rpc({
    accountId: 'acc',
    op: 'updateGroupChatMembers',
    profile: 'math',
    roomId: 'room:peer',
    eventId: 'mem-peer-1',
    expectedRevision: 2,
    members: [
      { memberId: 'm1', profile: 'math', handle: 'math', target: { kind: 'local', profile: 'math' } },
      {
        memberId: 'm2',
        profile: 'remote-eng',
        handle: 'remote',
        target: {
          kind: 'peer',
          profile: 'remote-eng',
          peerId: 'peer-1',
          installationId: 'inst-1',
          capabilityDigest: digest
        }
      }
    ]
  })).resolves.toMatchObject({ ok: true })
  expect(call).toHaveBeenLastCalledWith('groups.members.update', {
    profile: 'math',
    room_id: 'room:peer',
    event_id: 'mem-peer-1',
    expected_revision: 2,
    members: [
      { member_id: 'm1', profile: 'math', handle: 'math', target: { kind: 'local', profile: 'math' } },
      {
        member_id: 'm2',
        profile: 'remote-eng',
        handle: 'remote',
        target: {
          kind: 'peer',
          profile: 'remote-eng',
          peer_id: 'peer-1',
          installation_id: 'inst-1',
          capability_digest: digest
        }
      }
    ]
  })

  // groups.retry rejects executionGeneration < 1
  await expect(rpc({
    accountId: 'acc',
    op: 'retryGroupChatTask',
    profile: 'math',
    roomId: 'room:peer',
    taskId: 't1',
    memberId: 'm1',
    executionGeneration: 0
  })).resolves.toMatchObject({ ok: false, status: 400 })
})

it('reports 501 group-chats-unsupported for all new group ops in API Key mode', async () => {
  const ops = [
    { op: 'getGroupChatCapabilities' },
    { op: 'getGroupChatState', profile: 'math', roomId: 'room:1' },
    { op: 'sendGroupChatMessage', profile: 'math', roomId: 'room:1', eventId: 'e1', text: 'hi' },
    { op: 'uploadGroupChatAttachment', profile: 'math', roomId: 'room:1', uploadId: 'u1', kind: 'file', name: 'a.txt', mime: 'text/plain', dataBase64: 'YQ==' },
    { op: 'downloadGroupChatAttachment', profile: 'math', roomId: 'room:1', eventId: 'e1', attachmentId: 'a1' },
    { op: 'stopGroupChat', profile: 'math', roomId: 'room:1' },
    { op: 'continueGroupChat', profile: 'math', roomId: 'room:1', discussionEventId: 'e1' },
    { op: 'retryGroupChatTask', profile: 'math', roomId: 'room:1', taskId: 't1', memberId: 'm1', executionGeneration: 1 },
    { op: 'approveGroupChatAction', profile: 'math', roomId: 'room:1', memberId: 'm1', taskId: 't1', executionGeneration: 1, requestId: 'r1', choice: 'once' },
    { op: 'createGroupChat', roomId: 'room:1', name: 'A', members: [{ memberId: 'a', profile: 'math', handle: 'a' }, { memberId: 'b', profile: 'science', handle: 'b' }] },
    { op: 'renameGroupChat', profile: 'math', roomId: 'room:1', eventId: 'e1', name: 'B' },
    { op: 'updateGroupChatMembers', profile: 'math', roomId: 'room:1', eventId: 'e1', expectedRevision: 1, members: [{ memberId: 'a', profile: 'math', handle: 'a' }, { memberId: 'b', profile: 'science', handle: 'b' }] },
    { op: 'updateGroupChatContext', profile: 'math', roomId: 'room:1', eventId: 'e1', purpose: 'p', notes: 'n' },
    { op: 'disbandGroupChat', profile: 'math', roomId: 'room:1' }
  ]
  for (const item of ops) {
    await expect(rpc({ accountId: 'api', ...item })).resolves.toMatchObject({
      ok: false,
      status: 501,
      code: 'group-chats-unsupported',
      ...(item.op === 'sendGroupChatMessage' ? { admitted: false } : {})
    })
  }
  expect(call).not.toHaveBeenCalled()
})

it('forwards groups.changed notifications from mock group sockets to renderer windows', async () => {
  call.mockResolvedValueOnce({ rooms: [], next_offset: null })
  await expect(rpc(list)).resolves.toMatchObject({ ok: true })
  for (const listener of fixture.frameListeners) {
    listener({
      jsonrpc: '2.0',
      method: 'event',
      params: { type: 'groups.changed', payload: { room_ids: ['room:1', '../bad'], broadcast_id: 'bc-1' } }
    })
    listener({
      jsonrpc: '2.0',
      method: 'groups.changed',
      params: { room_ids: ['room:2'], broadcast_id: 'bc-2' }
    })
  }
  expect(fixture.sentEvents).toContainEqual({
    type: 'groupsChanged',
    accountId: 'gateway',
    accountIds: ['acc'],
    roomIds: ['room:1'],
    broadcastId: 'bc-1'
  })
  expect(fixture.sentEvents).toContainEqual({
    type: 'groupsChanged',
    accountId: 'gateway',
    accountIds: ['acc'],
    roomIds: ['room:2'],
    broadcastId: 'bc-2'
  })
})
