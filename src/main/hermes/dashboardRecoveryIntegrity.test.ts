import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { HERMES_CHANNELS, type HermesAuthStatus } from '@shared/ipc'
import * as dashboard from './hermesDashboard'
import { accessCache, clearDashboardState, expiredAuthOwners, withStatusSocket } from './hermesDashboardCore'
import { registerHermesIpc } from './hermesIpc'
import {
  bindDashboardProfiles, disconnectDashboardGateway, getHermesAccountRevision, listHermesAccountRecords
} from './hermesStore'

const mock = vi.hoisted(() => ({
  path: '',
  handlers: new Map<string, (event: unknown, request: unknown, force?: boolean) => Promise<HermesAuthStatus>>(),
  closing: vi.fn(),
  live: vi.fn()
}))
vi.mock('electron', () => ({
  app: { getPath: () => mock.path },
  BrowserWindow: { getAllWindows: () => [mock.closing, mock.live].map(send => ({
    isDestroyed: () => false, webContents: { isDestroyed: () => false, send }
  })) },
  ipcMain: { handle: (name: string, handler: never) => mock.handlers.set(name, handler) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (buffer: Buffer) => buffer.toString()
  }
}))
vi.mock('../accountProxy', () => ({ loadAccountProxyUrl: async () => undefined }))

const configure = (username: string) => mock.handlers.get(HERMES_CHANNELS.configure)!(null, {
  accountId: 'a', baseUrl: 'https://dashboard.example', dashboardLogin: { username, password: 'fixture' }
})
const check = (id: string, force = true) => mock.handlers.get(HERMES_CHANNELS.authStatus)!(null, id, force)

function gate() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  return { release, waiting }
}

beforeAll(() => registerHermesIpc())
beforeEach(async () => {
  mock.path = await mkdtemp(join(tmpdir(), 'hermes-recovery-'))
  mock.closing.mockReset()
  mock.live.mockReset()
  vi.spyOn(dashboard, 'loginDashboard').mockImplementation(async (_url, username) => ({
    credential: { provider: 'basic', refreshToken: 'fixture', profile: '' },
    access: { token: username, expiresAt: Date.now() + 300_000 }
  }))
  vi.spyOn(dashboard, 'dashboardGet').mockImplementation(async (_url, username) => ({ username }))
  vi.spyOn(dashboard.DashboardSocket, 'connect').mockImplementation(async () => ({
    isOpen: true, close: vi.fn(), call: async () => ({}),
    onFrame: () => () => {}, onClose: () => () => {}
  } as unknown as dashboard.DashboardSocket))
})
afterEach(async () => {
  clearDashboardState('*')
  vi.restoreAllMocks()
  await rm(mock.path, { recursive: true, force: true })
})

it('finishes a committed login and user switch when an earlier window closes mid-broadcast', async () => {
  mock.closing.mockImplementation(() => { throw new Error('closed') })
  const first = await configure('alice')
  const second = await configure('bob')
  expect(first.signedIn).toBe(true)
  expect(second.signedIn).toBe(true)
  expect(mock.live.mock.calls.map(([, event]) => [event.accountId, event.signedIn, event.loginReceipt])).toEqual([
    ['a', true, first.loginReceipt], ['a', false, undefined], [second.accountId, true, second.loginReceipt]
  ])
  expect(mock.live.mock.calls.some(([, event]) => event.recovery)).toBe(false)
  expect(listHermesAccountRecords().filter(row => row.dashboardSignedIn).map(row => row.accountId)).toEqual([second.accountId])
  expect(accessCache.has(first.dashboardGroup!)).toBe(false)
  expect(accessCache.has(second.dashboardGroup!)).toBe(true)
})

it('checks a fresh socket for manual reconnect even when a recent automatic probe used a pooled link', async () => {
  await configure('alice')
  const pooled = await withStatusSocket('a', async link => link)
  const connect = vi.mocked(dashboard.DashboardSocket.connect)
  connect.mockClear().mockRejectedValueOnce(new dashboard.DashboardError('upgrade failed', 502))
  expect((await check('a', false)).signedIn).toBe(true)
  expect(connect).not.toHaveBeenCalled()
  expect(await check('a')).toMatchObject({ signedIn: false, error: 'upgrade failed' })
  expect(connect).toHaveBeenCalledOnce()
  expect(pooled.close).not.toHaveBeenCalled()
})

it('emits a single recovery when overlapping manual checks finish in reverse order', async () => {
  const owner = (await configure('alice')).dashboardGroup!
  const ids = await bindDashboardProfiles('a', getHermesAccountRevision('a'), ['math'])
  const sibling = ids.get('math')!
  mock.live.mockClear()
  expiredAuthOwners.set(owner, { revision: getHermesAccountRevision(owner), message: 'expired' })
  const entered = gate()
  const resume = gate()
  vi.mocked(dashboard.dashboardGet).mockImplementationOnce(async () => {
    entered.release()
    await resume.waiting
    return { username: 'alice' }
  })
  const slow = check(sibling)
  await entered.waiting
  const fast = await check('a')
  resume.release()
  expect(fast.signedIn).toBe(true)
  expect((await slow).signedIn).toBe(true)
  expect(expiredAuthOwners.has(owner)).toBe(false)
  expect(mock.live).toHaveBeenCalledExactlyOnceWith(HERMES_CHANNELS.event, expect.objectContaining({
    type: 'login', signedIn: true, recovery: true, accountId: 'a',
    affectedAccountIds: expect.arrayContaining(['a', sibling])
  }))
})

it.each(['new expiry', 'disconnect', 'failed handshake'])('does not announce recovery after %s', async cause => {
  const owner = (await configure('alice')).dashboardGroup!
  const original = { revision: getHermesAccountRevision(owner), message: 'expired' }
  expiredAuthOwners.set(owner, original)
  mock.live.mockClear()
  const replacement = { ...original, message: 'expired again' }
  vi.mocked(dashboard.dashboardGet).mockImplementationOnce(async () => {
    if (cause === 'new expiry') expiredAuthOwners.set(owner, replacement)
    if (cause === 'disconnect') await disconnectDashboardGateway('a')
    return { username: 'alice' }
  })
  if (cause === 'failed handshake') {
    vi.mocked(dashboard.DashboardSocket.connect).mockRejectedValueOnce(new dashboard.DashboardError('offline', 502))
  }
  expect((await check('a')).signedIn).toBe(false)
  expect(mock.live).not.toHaveBeenCalled()
  if (cause === 'new expiry') expect(expiredAuthOwners.get(owner)).toBe(replacement)
  if (cause === 'failed handshake') expect(expiredAuthOwners.get(owner)).toBe(original)
})
