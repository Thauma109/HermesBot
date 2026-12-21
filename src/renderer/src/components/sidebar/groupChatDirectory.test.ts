import { afterEach, expect, it, vi } from 'vitest'
import type { HermesGroupChat, HermesGroupChatLog } from '@shared/ipc'
import type { Bot, BotAccount } from '@/types'
import { hermesLoginVersion, invalidateHermesLogin } from '@/store/hermesLogin'
import {
  createRoomDirectory, duplicateRoomNumbers, mergeRooms, readGroupLog, roomMemberHints, roomSources, type RoomDirectory
} from './groupChatDirectory'

function account(id: string): BotAccount {
  return { id, platformId: 'hermes', status: 'online', displayName: id, handle: '' }
}
function bot(accountId: string, group: string, profile: string): Bot {
  return {
    id: accountId, name: accountId, platformId: 'hermes', accountIds: [accountId], activeAccountId: accountId,
    groupId: 'g', description: '', unread: 0, createdAt: 1, memory: [], emoji: '', notes: '',
    hermesFace: { group, accountId, profile, title: profile, shape: 'round', color: 'blue', animated: false }
  }
}
const room: HermesGroupChat = { roomId: 'same', profile: 'writer', name: '读书会', members: [] }
const source = (accountId = 'a') => ({ group: 'one', accountId, version: hermesLoginVersion(accountId) })
function rpcMock() {
  const rpc = vi.fn()
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  return rpc
}
const ok = (data: unknown) => ({ ok: true, data })
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
afterEach(() => { vi.unstubAllGlobals() })

it('uses a visible face owner once per gateway, preferring default even if another account is active', () => {
  const bots = [bot('a', 'one', 'reader'), bot('b', 'one', 'default'), bot('c', 'two', 'reader')]
  bots[1].accountIds.push('other')
  bots[1].activeAccountId = 'other'
  const accounts = { a: account('a'), b: account('b'), c: account('c'), other: account('other') }
  expect(roomSources(bots, accounts)).toEqual([source('b'), { ...source('c'), group: 'two' }])
  accounts.b.connectionGate = 'manual'
  accounts.c.status = 'offline'
  expect(roomSources(bots, accounts)).toEqual([source()])
  accounts.a.gatewaySignedOut = true
  expect(roomSources(bots, accounts)).toEqual([])
})

it('ignores removed connections, API keys, missing profiles, pending accounts and unbound owners', () => {
  const bots = [bot('a', 'one', 'default')]
  const a = account('a')
  expect(roomSources(bots, { a }, new Map())).toEqual([])
  expect(roomSources(bots, { a }, new Map([['a', { name: 'API' }]]))).toEqual([])
  expect(roomSources(bots, { a }, new Map([['a', { group: 'other' }]]))).toEqual([])
  expect(roomSources(bots, { a: { ...a, pending: true } })).toEqual([])
  expect(roomSources([{ ...bots[0], hermesProfileMissing: true }], { a })).toEqual([])
  expect(roomSources([{ ...bots[0], accountIds: ['other'] }], { a })).toEqual([])
  delete bots[0].hermesFace!.accountId
  expect(roomSources(bots, { a })).toEqual([source()])
  bots[0].accountIds.push('other')
  expect(roomSources(bots, { a })).toEqual([])
})

it('keeps only unread profiles, separates equal IDs and numbers same-name rooms consistently across reordering', () => {
  const old = room
  const other = { ...room, profile: 'default', updatedAt: 10 }
  const merged = mergeRooms([old, { ...room, profile: 'gone' }], { rooms: [other], unreadProfiles: ['writer'] })
  expect(merged).toEqual([other, old])
  const duplicate = { ...other, roomId: 'third' }
  const labels = duplicateRoomNumbers([...merged, duplicate])
  expect(labels.get(other)).toBe(1)
  expect(labels.get(duplicate)).toBe(2)
  expect(labels.has(old)).toBe(false)
  expect(duplicateRoomNumbers([duplicate, other]).get(other)).toBe(1)
  expect(mergeRooms(merged, { rooms: [], unreadProfiles: [] })).toEqual([])
})

it('numbers rooms whose titles render alike without changing their names or identities', () => {
  const a = { ...room, roomId: 'a', name: '讨论 Café' }
  const b = { ...room, roomId: 'b', name: '讨论  Cafe\u0301' }
  const c = { ...room, roomId: 'c', name: '讨论 Café 2' }
  const labels = duplicateRoomNumbers([b, c, a])
  expect([labels.get(a), labels.get(b), labels.get(c)]).toEqual([1, 2, undefined])
  expect(b.name).toBe('讨论  Cafe\u0301')
})

it('keeps classic snapshots and gateway history separate even for equal IDs and profiles', () => {
  const classic = { ...room, recentMessages: [] }
  const previous = [room, classic]
  expect(mergeRooms(previous, { rooms: [], unreadProfiles: ['writer'] })).toEqual([room])
  expect(mergeRooms(previous, { rooms: [], unreadProfiles: [], classicUnread: true })).toEqual([classic])
  expect(mergeRooms([], { rooms: previous, unreadProfiles: [] })).toEqual(previous)
  expect(mergeRooms(previous, { rooms: [], unreadProfiles: [] })).toEqual([])
})

it('coalesces reads, keeps snapshots through failure and removes unsupported gateways', async () => {
  let entries: RoomDirectory[] = []
  const directory = createRoomDirectory(next => { entries = next })
  const rpc = rpcMock()
    .mockResolvedValueOnce(ok({ rooms: [room], unreadProfiles: [] }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(ok({ rooms: [], unreadProfiles: ['writer'] }))
    .mockResolvedValueOnce({ ok: false, status: 501, code: 'group-chats-unsupported' })
  directory.sync([source()])
  directory.clear()
  directory.sync([source()])
  directory.sync([source()])
  directory.refresh()
  await tick()
  expect(rpc.mock.calls).toEqual([[{ op: 'listGroupChats', accountId: 'a' }]])
  expect(entries[0].rooms).toEqual([room])
  directory.refresh('other')
  expect(entries[0].loading).toBe(false)
  directory.refresh()
  await tick()
  expect(entries[0]).toMatchObject({ issue: 'failed', rooms: [room] })
  directory.refresh('one')
  await tick()
  expect(entries[0]).toMatchObject({ unreadProfiles: ['writer'], rooms: [room] })
  directory.refresh()
  await tick()
  expect(entries[0]).toMatchObject({ issue: 'unsupported', rooms: [] })
})

it.each(['login', 'switch', 'remove'])('drops a delayed directory after %s', async change => {
  let entries: RoomDirectory[] = []
  const directory = createRoomDirectory(next => { entries = next })
  let finish!: (value: unknown) => void
  rpcMock().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(ok({ rooms: [{ ...room, name: '新群' }], unreadProfiles: [] }))
  directory.sync([source()])
  await tick()
  if (change === 'login') invalidateHermesLogin(['a'])
  if (change === 'remove') directory.sync([])
  directory.sync([source(change === 'switch' ? 'b' : 'a')])
  await tick()
  finish(ok({ rooms: [room], unreadProfiles: [] }))
  await tick()
  expect(entries[0].rooms.map(item => item.name)).toEqual(['新群'])
})

function page(cursor: number, epoch: number, ...seqs: number[]): HermesGroupChatLog {
  return { cursor, epoch, hasMore: false, messages: seqs.map(seq => ({ seq, author: '小明', text: String(seq) })) }
}

it('uses the gateway owner, original room profile and event cursor, preserving sequence order across overlaps', async () => {
  const rpc = rpcMock().mockResolvedValueOnce(ok(page(9, 1, 9, 7, 2))).mockResolvedValueOnce(ok(page(11, 1)))
  const next = await readGroupLog(source(), room, page(6, 1, 1, 2), () => true, vi.fn())
  expect(rpc).toHaveBeenCalledWith({ op: 'getGroupChatLog', accountId: 'a', profile: 'writer', roomId: 'same', sinceSeq: 6 })
  expect(next.messages.map(item => item.seq)).toEqual([1, 2, 7, 9])
  expect((await readGroupLog(source(), room, next, () => true, vi.fn())).cursor).toBe(11)
})

it('on an epoch change drops the previous log and reads again without a cursor', async () => {
  const rpc = rpcMock().mockResolvedValueOnce(ok(page(10, 2, 10))).mockResolvedValueOnce(ok(page(2, 2, 1)))
  const reset = vi.fn()
  const next = await readGroupLog(source(), room, page(9, 1, 8), () => true, reset)
  expect(reset).toHaveBeenCalledExactlyOnceWith('stale')
  expect(rpc.mock.calls[1][0]).not.toHaveProperty('sinceSeq')
  expect(next).toEqual(page(2, 2, 1))
})

it('does not continue invalid pagination or follow a reset after closing a dialog', async () => {
  const rpc = rpcMock().mockResolvedValueOnce(ok({ ...page(3, 1), hasMore: true })).mockResolvedValueOnce(ok(page(2, 2)))
  await expect(readGroupLog(source(), room, page(3, 1), () => true, vi.fn())).rejects.toThrow('未推进')
  let open = true
  const reset = vi.fn()
  const result = readGroupLog(source(), room, page(3, 1), () => open, reset)
  open = false
  await expect(result).rejects.toThrow()
  expect(reset).not.toHaveBeenCalled()
  expect(rpc).toHaveBeenCalledTimes(2)
})

it.each([{ status: 401 }, { status: 403 }, { code: 'permission_denied' }])('drops cached groups and logs when access is denied with %o', async denial => {
  let entries: RoomDirectory[] = []
  const directory = createRoomDirectory(next => { entries = next })
  rpcMock().mockResolvedValueOnce(ok({ rooms: [room], unreadProfiles: [] }))
    .mockResolvedValue({ ok: false, ...denial })
  directory.sync([source()])
  await tick()
  expect(entries[0].rooms).toEqual([room])
  directory.refresh()
  await tick()
  expect(entries[0]).toMatchObject({ issue: 'failed', rooms: [] })
  const clear = vi.fn()
  await expect(readGroupLog(source(), room, page(2, 1, 1), () => true, clear)).rejects.toThrow()
  expect(clear).toHaveBeenCalledExactlyOnceWith('denied')
})

it('skips emit on no-op refresh and skips unsupported gateways until login version changes', async () => {
  const publish = vi.fn()
  const directory = createRoomDirectory(publish)
  const rpc = rpcMock()
    .mockResolvedValueOnce({ ok: false, status: 501, code: 'group-chats-unsupported' })
    .mockResolvedValueOnce(ok({ rooms: [room], unreadProfiles: [] }))

  directory.sync([source()])
  await tick()
  expect(rpc).toHaveBeenCalledTimes(1)
  const emitsAfterUnsupported = publish.mock.calls.length

  // No-op refreshes for unknown group or unsupported gateway must neither emit nor invoke RPC.
  directory.refresh('unknown')
  directory.refresh('one')
  directory.refresh()
  await tick()
  expect(publish).toHaveBeenCalledTimes(emitsAfterUnsupported)
  expect(rpc).toHaveBeenCalledTimes(1)

  // Relogin bumps version so sync re-probes the previously unsupported gateway.
  invalidateHermesLogin(['a'])
  directory.sync([source()])
  await tick()
  expect(rpc).toHaveBeenCalledTimes(2)
  expect(publish.mock.lastCall?.[0][0]).toMatchObject({ issue: undefined, rooms: [room] })
})

it('preserves the displayed log after a transient error', async () => {
  const clear = vi.fn()
  rpcMock().mockResolvedValueOnce({ ok: false, status: 503 })
  await expect(readGroupLog(source(), room, page(2, 1, 1), () => true, clear)).rejects.toThrow()
  expect(clear).not.toHaveBeenCalled()
})

it('coalesces startup syncs before reading and follows an in-flight read with one pending refresh', async () => {
  let entries: RoomDirectory[] = []
  const directory = createRoomDirectory(next => { entries = next })
  let finish!: (value: unknown) => void
  const rpc = rpcMock().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(ok({ rooms: [room], unreadProfiles: [] }))
  directory.sync([source()])
  await Promise.resolve()
  directory.refresh('one')
  await tick()
  expect(rpc).toHaveBeenCalledOnce()
  directory.refresh('one')
  directory.refresh('one')
  finish(ok({ rooms: [], unreadProfiles: [] }))
  await tick()
  expect(rpc).toHaveBeenCalledTimes(2)
  expect(entries[0].rooms).toEqual([room])
})

it('distinguishes same-name authors by profile without annotating unique or unknown authors', () => {
  const hints = roomMemberHints([
    { id: 'a', name: '小  助理', profile: 'writer' },
    { id: 'b', name: '小 助理', profile: 'default' },
    { id: 'c', name: '策划', profile: 'default' }
  ])
  expect(hints).toEqual(new Map([['a', 'writer'], ['b', 'default']]))
})

it('keeps same-profile numbers stable across directory refreshes and handles missing profiles', () => {
  const members = [
    { id: 'opaque-c', name: 'Cafe\u0301' },
    { id: 'opaque-b', name: 'Café', profile: 'writer' },
    { id: 'opaque-a', name: 'Café', profile: 'writer' }
  ]
  const hints = roomMemberHints(members)
  expect(hints).toEqual(new Map([
    ['opaque-a', '#1 · writer'], ['opaque-b', '#2 · writer'], ['opaque-c', '#3']
  ]))
  expect(roomMemberHints([...members].reverse())).toEqual(hints)
  expect(roomMemberHints([members[0]])).toEqual(new Map())
})
