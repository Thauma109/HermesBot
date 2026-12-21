import { afterEach, expect, it, vi } from 'vitest'
import { groupChatCapabilityKey, groupChatKey, useHermesGroupChats } from './hermesGroupChats'
import { hermesLoginVersion, invalidateHermesLogin } from './hermesLogin'

const store = useHermesGroupChats.getState
const accountId = 'gateway'
const profile = 'writer'
const room = { profile, roomId: 'r', members: [], name: 'Room', latestSeq: 1, authorityEpoch: 1 }
const target = () => ({ group: 'team', roomId: room.roomId, accountId, profile, loginVersion: hermesLoginVersion(accountId) })
const key = groupChatKey('team', profile, room.roomId)
const writer = { methods: ['groups.send', 'groups.attachment.upload', 'groups.context'] }
const reader = { methods: ['groups.create'] }
const ok = (data: unknown) => ({ ok: true, data })
const log = ok({ events: [{ seq: 1, kind: 'message.user' }], cursor: 1, epoch: 1, hasMore: false })
const capKey = (name?: string, id = accountId) => groupChatCapabilityKey(id, name, hermesLoginVersion(id))

function pending() {
  let resolve!: (value: unknown) => void
  let reject!: (err: Error) => void
  const work = new Promise((done, fail) => { resolve = done; reject = fail })
  return { work, resolve, reject }
}

function setup() {
  const caps = vi.fn(async (_profile?: string, _account?: string): Promise<unknown> => ok(writer))
  const read = vi.fn(async (): Promise<unknown> => log)
  const rpc = vi.fn(async (req: { op: string; accountId: string; profile?: string }) => {
    switch (req.op) {
      case 'listGroupChats': return ok({ rooms: [room], unreadProfiles: [] })
      case 'getGroupChatState': return ok({ room })
      case 'getGroupChatLog': return read()
      case 'getGroupChatCapabilities': return caps(req.profile, req.accountId)
      case 'sendGroupChatMessage': return { ok: false, message: 'timeout' }
      default: throw new Error('Unexpected operation ' + req.op)
    }
  })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  return { caps, read }
}

afterEach(() => {
  store().reset()
  vi.unstubAllGlobals()
})

it.each([true, false])('does not apply creation-dialog capabilities to a room (writable=%s)', async writable => {
  const { caps } = setup()
  const own = writable ? writer : reader
  const other = writable ? reader : writer
  caps.mockImplementation(async name => ok(name === profile ? own : other))
  await store().refreshCapabilities(accountId, profile)
  await store().refreshRoom(target())
  if (writable) await store().sendMessage(target(), { text: 'pending message' })
  const pending = store().pendingSends[key]
  await store().refreshCapabilities(accountId, undefined, true)
  await store().refreshRoom(target())
  expect(store().capabilitiesByKey[capKey()]).toEqual(other)
  expect(store().capabilitiesByKey[capKey(profile)]).toEqual(own)
  expect(store().roomsByKey[key]?.capabilities).toEqual(own)
  if (writable) {
    expect(pending?.status).toBe('uncertain')
    expect(store().pendingSends[key]).toBe(pending)
  }
})

it('loads the room profile even when the representative account is already cached', async () => {
  const { caps } = setup()
  caps.mockResolvedValueOnce(ok(writer)).mockResolvedValueOnce(ok(reader))
  await store().refreshCapabilities(accountId)
  await store().refreshRoom(target())
  await vi.waitFor(() => expect(store().roomsByKey[key]?.capabilities).toEqual(reader))
  expect(caps.mock.calls).toEqual([[undefined, accountId], [profile, accountId]])
})

it.each(['failure', 'throw', 'success'])('uses newly refreshed capabilities after a delayed log %s', async phase => {
  const { caps, read } = setup()
  const delayed = pending()
  caps.mockResolvedValueOnce(ok(reader))
  await store().refreshCapabilities(accountId, profile)
  read.mockReturnValueOnce(delayed.work)
  const poll = store().refreshRoom(target())
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
  await store().refreshCapabilities(accountId, profile, true)
  expect(store().roomsByKey[key]?.capabilities).toEqual(writer)
  if (phase === 'throw') delayed.reject(new Error('offline'))
  else delayed.resolve(phase === 'failure' ? { ok: false, message: 'offline' } : log)
  await poll
  expect(store().roomsByKey[key]?.capabilities).toEqual(writer)
  await store().refreshRoom(target())
  expect(store().roomsByKey[key]).toMatchObject({ cursor: 1, capabilities: writer })
})

it.each(['forced refresh', 'login', 'reset'])('ignores an older profile response after %s', async reason => {
  const { caps } = setup()
  const old = pending()
  caps.mockReturnValueOnce(old.work).mockResolvedValueOnce(ok(reader))
  const first = store().refreshCapabilities(accountId, profile)
  if (reason === 'login') invalidateHermesLogin([accountId])
  if (reason === 'reset') store().reset()
  await store().refreshCapabilities(accountId, profile, true)
  old.resolve(ok(writer))
  expect(await first).toBeUndefined()
  expect(store().capabilitiesByKey).toEqual({ [capKey(profile)]: reader })
})

it('rebinds a room to the new representative and ignores the old representative’s late refresh', async () => {
  const { caps } = setup()
  const source = (id: string) => ({ group: 'team', accountId: id, version: hermesLoginVersion(id) })
  store().syncSources([source(accountId)])
  await store().refreshCapabilities(accountId, profile)
  await store().refreshRoom(target())
  const old = pending()
  caps.mockReturnValueOnce(old.work).mockResolvedValueOnce(ok(reader))
  const refresh = store().refreshCapabilities(accountId, profile, true)
  await store().refreshCapabilities('sibling', profile)
  store().syncSources([source('sibling')])
  expect(store().roomsByKey[key]?.capabilities).toEqual(reader)
  old.resolve(ok(writer))
  await refresh
  expect(store().roomsByKey[key]?.capabilities).toEqual(reader)
})

it('keeps a known room permission during a poll without an exact cached value, then uses the new profile', async () => {
  const { caps, read } = setup()
  caps.mockResolvedValueOnce(ok(reader))
  await store().refreshCapabilities(accountId, profile)
  await store().refreshRoom(target())
  useHermesGroupChats.setState({ capabilitiesByKey: {} })
  const delayed = pending()
  read.mockReturnValueOnce(delayed.work)
  const poll = store().refreshRoom(target(), { forceReset: true })
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  expect(store().roomsByKey[key]?.capabilities).toEqual(reader)
  await store().refreshCapabilities(accountId, profile, true)
  delayed.resolve({ ok: false, message: 'offline' })
  await poll
  expect(store().roomsByKey[key]?.capabilities).toEqual(writer)
})

it('does not inherit the previous account’s snapshot when polling as a different representative', async () => {
  const { caps } = setup()
  await store().refreshCapabilities(accountId, profile)
  await store().refreshRoom(target())
  caps.mockResolvedValueOnce(ok(reader))
  const sibling = { ...target(), accountId: 'sibling', loginVersion: hermesLoginVersion('sibling') }
  const poll = store().refreshRoom(sibling)
  expect(store().roomsByKey[key]?.capabilities?.methods).toEqual([])
  await poll
  await vi.waitFor(() => expect(store().roomsByKey[key]?.capabilities).toEqual(reader))
})
