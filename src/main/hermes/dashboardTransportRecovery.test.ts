import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as dashboard from './hermesDashboard'
import { DashboardError, DashboardSocket, type JsonRecord } from './hermesDashboard'
import * as store from './hermesStore'
import {
  access, clearDashboardState, expiredAuthOwners, openFreshSendSocket, prepareSend, readSessionLiveStatus,
  resetIdleDashboardTransports, setDashboardAccess, STATUS_SOCKET_TTL_MS, takeSendSocketWithInfo,
  verifyDashboardAccount, withExistingStatusSocketOrTransient, withStatusSocket
} from './hermesDashboardCore'
import { setDashboardSessionsChangedListener } from './hermesDashboardSessionChanges'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }))
vi.mock('../accountProxy', () => ({ loadAccountProxyUrl: async () => undefined }))

const owner = 'gateway'
const login = { token: 'fresh', expiresAt: Number.MAX_SAFE_INTEGER }
const credential = { provider: 'password', refreshToken: 'test', profile: 'default' }
const connections: ReturnType<typeof createConnection>[] = []

function createConnection() {
  const closing = new Set<() => void>()
  const listeners = new Set<(frame: JsonRecord) => void>()
  const link = {
    isOpen: true,
    call: vi.fn(async (): Promise<JsonRecord> => ({ sessions: [] })),
    onClose: (fn: () => void) => { closing.add(fn); return () => closing.delete(fn) },
    onFrame: (fn: (frame: JsonRecord) => void) => { listeners.add(fn); return () => listeners.delete(fn) },
    close: vi.fn(() => {
      if (!link.isOpen) return
      link.isOpen = false
      for (const fn of closing) fn()
    }),
    probeLiveness: vi.fn(),
    push() {
      for (const fn of listeners) fn({ method: 'event', params: { type: 'sessions.changed', session_id: 's' } })
    }
  }
  return link
}

beforeEach(() => {
  vi.spyOn(store, 'getHermesAccountRevision').mockReturnValue(Symbol())
  vi.spyOn(store, 'credentialOwner').mockReturnValue(owner)
  vi.spyOn(store, 'getHermesAccountMetadata').mockImplementation(accountId => ({
    accountId, baseUrl: 'https://dashboard.example', authMode: 'dashboard', dashboardGroup: owner,
    dashboardProfile: accountId, updatedAtMs: 0, hasApiKey: false
  }))
  vi.spyOn(store, 'listHermesAccountRecords').mockReturnValue([
    { accountId: 'a', dashboardGroup: owner, dashboardSignedIn: true, hasApiKey: false, baseUrl: 'https://dashboard.example', updatedAtMs: 0 }
  ])
  vi.spyOn(store, 'getDashboardCredentialAsync').mockResolvedValue(credential)
  vi.spyOn(store, 'rotateDashboardCredential').mockResolvedValue()
  vi.spyOn(dashboard, 'dashboardGet').mockResolvedValue({ username: 'test' })
  vi.spyOn(dashboard, 'refreshDashboard').mockResolvedValue({ credential, access: login })
  vi.spyOn(DashboardSocket, 'connect').mockImplementation(async () => {
    const link = createConnection()
    connections.push(link)
    return link as unknown as DashboardSocket
  })
  setDashboardAccess('a', login)
})

afterEach(() => {
  setDashboardSessionsChangedListener()
  clearDashboardState('*')
  connections.length = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('keeps the expiry latch across failed manual probes and drops warm sends and recent positive health', async () => {
  await verifyDashboardAccount('a', true)
  prepareSend('a')
  await vi.waitFor(() => expect(connections[1]?.call).toHaveBeenCalled())
  vi.mocked(dashboard.refreshDashboard)
    .mockRejectedValueOnce(new DashboardError('expired', 401))
    .mockRejectedValueOnce(new DashboardError('offline', 503))
  await expect(access('a', true)).rejects.toMatchObject({ status: 401 })
  expect(connections[1].isOpen).toBe(false)
  await expect(takeSendSocketWithInfo('a')).rejects.toMatchObject({ code: 'auth-expired' })
  await expect(verifyDashboardAccount('b', true)).rejects.toMatchObject({ code: 'auth-expired' })
  await expect(verifyDashboardAccount('a')).rejects.toMatchObject({ status: 503 })
  expect(expiredAuthOwners.has(owner)).toBe(true)
  vi.mocked(DashboardSocket.connect).mockRejectedValueOnce(new DashboardError('upgrade failed', 502))
  await expect(verifyDashboardAccount('a')).rejects.toMatchObject({ status: 502 })
  await expect(access('b')).rejects.toMatchObject({ code: 'auth-expired' })
  await verifyDashboardAccount('a')
  expect(expiredAuthOwners.has(owner)).toBe(false)
  await expect(access('b')).resolves.toEqual(login)
})

it('shares one HTTP and WebSocket probe and releases its connection', async () => {
  await Promise.all(['a', 'b'].map(id => verifyDashboardAccount(id, true)))
  expect(dashboard.dashboardGet).toHaveBeenCalledTimes(1)
  expect(connections).toHaveLength(1)
  expect(connections[0].isOpen).toBe(false)
})

it('takes ownership of an in-progress prewarm instead of reopening it', async () => {
  prepareSend('a')
  const { link, reused } = await takeSendSocketWithInfo('a')
  expect(reused).toBe(true)
  expect(connections).toHaveLength(1)
  expect(link.isOpen).toBe(true)
  link.close()
})

it.each(['resume', 'timeout', 'rotation'])('drains a pending sibling write on %s without replaying it', async mode => {
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const writing = new Promise<void>(resolve => { started = resolve })
  const write = vi.fn(async () => { started(); await gate; return 'receipt' })
  const pending = withStatusSocket('a', write)
  await writing
  if (mode === 'resume') resetIdleDashboardTransports()
  if (mode === 'timeout') {
    const timeout = new DashboardError('timeout', 408, 'ws-timeout')
    await expect(withStatusSocket('b', async () => { throw timeout })).rejects.toBe(timeout)
  }
  if (mode === 'rotation') await access('a', true)
  expect(connections[0].isOpen).toBe(true)
  await withStatusSocket('b', async () => undefined)
  expect(connections).toHaveLength(2)
  release()
  await expect(pending).resolves.toBe('receipt')
  expect(write).toHaveBeenCalledTimes(1)
  expect(connections[0].isOpen).toBe(false)
  expect(connections[1].isOpen).toBe(true)
})

it('retries an unauthorized live status read once but never retries a write', async () => {
  await readSessionLiveStatus('a', 's')
  const expired = new DashboardError('expired', 401, 'unauthorized')
  connections[0].call.mockRejectedValueOnce(expired)
  await expect(readSessionLiveStatus('b', 's')).resolves.toBe('idle')
  expect(connections).toHaveLength(2)
  const write = vi.fn(async () => { throw expired })
  await expect(withStatusSocket('a', write)).rejects.toBe(expired)
  expect(write).toHaveBeenCalledTimes(1)
  await readSessionLiveStatus('a', 's')
  expect(connections).toHaveLength(3)
})

it.each(['idle', 'timeout'])('signals loss of push on local %s eviction exactly once', async mode => {
  vi.useFakeTimers()
  const emit = vi.fn()
  setDashboardSessionsChangedListener(emit)
  await withStatusSocket('a', async () => undefined)
  connections[0].push()
  await vi.advanceTimersByTimeAsync(150)
  if (mode === 'idle') await vi.advanceTimersByTimeAsync(STATUS_SOCKET_TTL_MS)
  else {
    const timeout = new DashboardError('timeout', 408, 'ws-timeout')
    await expect(withStatusSocket('a', async () => { throw timeout })).rejects.toBe(timeout)
  }
  expect(emit.mock.calls.map(([event]) => event.type)).toEqual(['sessionsChanged', 'sessionsPushClosed'])
})

it.each(['status', 'prewarm'])('replaces a %s connection opened across a token rotation before dispatch', async mode => {
  const stale = createConnection()
  let finish!: () => void
  const handshake = new Promise<void>(resolve => { finish = resolve })
  vi.mocked(DashboardSocket.connect).mockImplementationOnce(async () => {
    await handshake
    return stale as unknown as DashboardSocket
  })
  vi.mocked(dashboard.refreshDashboard).mockResolvedValueOnce({ credential, access: { ...login, token: 'rotated' } })
  const write = vi.fn(async (link: DashboardSocket) => link.call('session.mutate'))
  if (mode === 'prewarm') prepareSend('a')
  const pending = mode === 'prewarm' ? takeSendSocketWithInfo('a').then(({ link }) => link) : withStatusSocket('a', write)
  await vi.waitFor(() => expect(DashboardSocket.connect).toHaveBeenCalledTimes(1))
  await access('a', true)
  finish()
  const result = await pending
  expect(stale.isOpen).toBe(false)
  expect(stale.call).not.toHaveBeenCalled()
  expect(vi.mocked(DashboardSocket.connect).mock.calls.map(([, token]) => token)).toEqual(['fresh', 'rotated'])
  if (mode === 'prewarm') {
    expect(result).toBe(connections[0])
    connections[0].close()
  } else {
    expect(write).toHaveBeenCalledExactlyOnceWith(connections[0])
    await withStatusSocket('b', async link => expect(link).toBe(connections[0]))
  }
})

it('does not retire a handshake that refreshed its own rejected ticket', async () => {
  vi.mocked(DashboardSocket.connect).mockRejectedValueOnce(new DashboardError('expired', 401))
  vi.mocked(dashboard.refreshDashboard).mockResolvedValueOnce({ credential, access: { ...login, token: 'rotated' } })
  const write = vi.fn(async (link: DashboardSocket) => link.call('session.mutate'))
  await withStatusSocket('a', write)
  expect(write).toHaveBeenCalledExactlyOnceWith(connections[0])
  expect(vi.mocked(DashboardSocket.connect).mock.calls.map(([, token]) => token)).toEqual(['fresh', 'rotated'])
})

it('bounds retries when every handshake spans another rotation', async () => {
  vi.mocked(DashboardSocket.connect).mockImplementation(async () => {
    if (connections.length > 2) throw new Error('too many attempts')
    const link = createConnection()
    connections.push(link)
    setDashboardAccess('a', { ...login, token: 'changed-' + connections.length })
    return link as unknown as DashboardSocket
  })
  const write = vi.fn(async () => undefined)
  await expect(withStatusSocket('a', write)).rejects.toMatchObject({ status: 409 })
  expect(write).not.toHaveBeenCalled()
  expect(DashboardSocket.connect).toHaveBeenCalledTimes(2)
  expect(connections.every(link => !link.isOpen)).toBe(true)
})

it('reuses an open status socket in withExistingStatusSocketOrTransient without opening a new connection', async () => {
  await withStatusSocket('a', async () => undefined)
  expect(connections).toHaveLength(1)
  const reused = await withExistingStatusSocketOrTransient('b', async link => link)
  expect(reused).toBe(connections[0])
  expect(connections).toHaveLength(1)
  expect(connections[0].isOpen).toBe(true)
})

it('reacquires a fresh send socket once when a token refresh lands during handshake', async () => {
  const stale = createConnection()
  let finish!: () => void
  const handshake = new Promise<void>(resolve => { finish = resolve })
  vi.mocked(DashboardSocket.connect).mockImplementationOnce(async () => {
    await handshake
    return stale as unknown as DashboardSocket
  })
  vi.mocked(dashboard.refreshDashboard).mockResolvedValueOnce({ credential, access: { ...login, token: 'rotated' } })
  const opening = openFreshSendSocket('a')
  await vi.waitFor(() => expect(DashboardSocket.connect).toHaveBeenCalledTimes(1))
  await access('a', true)
  finish()
  const link = await opening
  expect(stale.isOpen).toBe(false)
  expect(stale.call).not.toHaveBeenCalled()
  expect(link).toBe(connections[0])
  expect(vi.mocked(DashboardSocket.connect).mock.calls.map(([, token]) => token)).toEqual(['fresh', 'rotated'])
  link.close()
})
