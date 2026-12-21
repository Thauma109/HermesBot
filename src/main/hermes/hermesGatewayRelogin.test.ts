import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { HERMES_CHANNELS, type HermesAuthStatus } from '@shared/ipc'
import * as jsonFile from '../jsonFile'
import { registerHermesIpc } from './hermesIpc'
import { accessCache, clearDashboardState, setDashboardAccess } from './hermesDashboardCore'
import {
  bindDashboardProfiles, disconnectDashboardGateway, getDashboardCredential, getHermesAccountMetadata,
  getHermesAccountRevision, listHermesAccountRecords, saveHermesAccount
} from './hermesStore'

const mock = vi.hoisted(() => ({
  path: '',
  encryption: true,
  profiles: ['default', 'math'],
  handlers: new Map<string, (event: unknown, request: unknown) => Promise<HermesAuthStatus>>(),
  session: vi.fn(),
  send: vi.fn()
}))
vi.mock('electron', () => ({
  app: { getPath: () => mock.path },
  BrowserWindow: { getAllWindows: () => [{
    isDestroyed: () => false, webContents: { isDestroyed: () => false, send: mock.send }
  }] },
  ipcMain: { handle: (name: string, handler: never) => mock.handlers.set(name, handler) },
  safeStorage: {
    isEncryptionAvailable: () => mock.encryption,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (buffer: Buffer) => buffer.toString()
  }
}))
vi.mock('../accountProxy', () => ({ loadAccountProxyUrl: async () => undefined }))
vi.mock('./hermesDashboard', async importOriginal => ({
  ...await importOriginal<typeof import('./hermesDashboard')>(),
  loginDashboard: async (_base: string, username: string) => ({
    credential: { provider: 'basic', refreshToken: 'fixture', profile: '' },
    access: { token: username, expiresAt: Date.now() + 300_000 }
  }),
  dashboardGet: async (_base: string, username: string) => ({ username }),
  DashboardSocket: {
    connect: async () => ({
      call: async (method: string, params: unknown) => method === 'profiles.list'
        ? { profiles: mock.profiles.map(name => ({ name })) }
        : mock.session(params),
      close: () => {}
    })
  }
}))

const baseUrl = 'https://dashboard.example'
const configure = (username: string, profile?: string, accountId = 'A') =>
  mock.handlers.get(HERMES_CHANNELS.configure)!(null, {
    accountId, baseUrl, dashboardLogin: { username, password: 'fixture', profile }
  })

beforeAll(() => registerHermesIpc())
beforeEach(async () => {
  mock.path = await mkdtemp(join(tmpdir(), 'hb-relogin-'))
  mock.encryption = true
  mock.profiles = ['default', 'math']
  mock.send.mockClear()
  mock.session.mockReset()
})
afterEach(async () => {
  vi.restoreAllMocks()
  clearDashboardState('*')
  await rm(mock.path, { recursive: true, force: true })
})

it('keeps unidentified legacy Bot IDs separate from the new login', async () => {
  const old = await saveHermesAccount({
    accountId: 'A', baseUrl, expectedRevision: getHermesAccountRevision('A'),
    dashboardAuth: { provider: 'basic', refreshToken: 'fixture', profile: 'default' }
  })
  const ids = await bindDashboardProfiles('A', getHermesAccountRevision('A'), ['math'])
  const result = await configure('bob')
  expect(result).toMatchObject({ signedIn: true, dashboardUser: 'bob' })
  expect(result.accountId).not.toBe('A')
  expect(result.dashboardGroup).not.toBe(old.dashboardGroup)
  for (const id of ids.values()) {
    expect(getHermesAccountMetadata(id)).toMatchObject({ dashboardGroup: old.dashboardGroup, dashboardSignedIn: false })
    expect(getDashboardCredential(id)).toBeUndefined()
    expect(mock.send).toHaveBeenCalledWith(HERMES_CHANNELS.event,
      expect.objectContaining({ accountId: id, signedIn: false, reason: 'switch-user' }))
  }
})

it.each(['keychain', 'write'])('keeps both original Bots connected when switching fails at %s', async failure => {
  const owner = (await configure('alice')).dashboardGroup!
  const revision = getHermesAccountRevision('A')
  const ids = await bindDashboardProfiles('A', revision, ['math'])
  const file = join(mock.path, 'hermes-accounts.json')
  const before = await readFile(file, 'utf8')
  const cached = accessCache.get(owner)
  mock.send.mockClear()
  if (failure === 'keychain') mock.encryption = false
  else vi.spyOn(jsonFile, 'writeJsonAtomicAsync').mockRejectedValueOnce(new Error('disk full'))
  expect(await configure('bob')).toMatchObject({ signedIn: false })
  expect(mock.send).not.toHaveBeenCalled()
  expect(await readFile(file, 'utf8')).toBe(before)
  expect(getHermesAccountRevision('A')).toBe(revision)
  expect(accessCache.get(owner)).toBe(cached)
  for (const id of ids.values()) expect(getDashboardCredential(id)?.user).toBe('alice')
})

it.each([false, true])('recovers a missing implicit Profile without repurposing its local ID (existing default %s)', async existing => {
  const owner = (await configure('alice', 'math')).dashboardGroup
  const prior = existing ? await bindDashboardProfiles('A', getHermesAccountRevision('A'), ['default']) : undefined
  await disconnectDashboardGateway('A')
  mock.profiles = ['default']
  expect(await configure('alice', 'math')).toMatchObject({ signedIn: false })
  expect(getDashboardCredential('A')).toBeUndefined()
  const recovered = await configure('alice')
  expect(recovered).toMatchObject({ signedIn: true, dashboardProfile: 'default', dashboardGroup: owner })
  expect(recovered.accountId).not.toBe('A')
  if (prior) expect(recovered.accountId).toBe(prior.get('default'))
  expect(mock.session).toHaveBeenLastCalledWith({ limit: 1 })
  expect(getHermesAccountMetadata('A')).toMatchObject({ dashboardProfile: 'math', dashboardGroup: owner })
  expect(listHermesAccountRecords()).toHaveLength(2)
})

it('discards a switch overtaken by a disconnect while waiting for session.list', async () => {
  await configure('alice')
  mock.session.mockImplementationOnce(() => disconnectDashboardGateway('A'))
  expect(await configure('bob')).toMatchObject({ signedIn: false })
  expect(listHermesAccountRecords()).toMatchObject([{ dashboardUser: 'alice', dashboardSignedIn: false }])
})

it('retains the destination user’s original Bot when switching to another Profile', async () => {
  await configure('alice')
  const bob = await configure('bob', 'default', 'B')
  const switched = await configure('bob', 'math')
  expect(switched).toMatchObject({ signedIn: true, dashboardProfile: 'math', dashboardGroup: bob.dashboardGroup })
  expect(switched.accountId).not.toBe('B')
  expect(getHermesAccountMetadata('B')).toMatchObject({ dashboardProfile: 'default', dashboardGroup: bob.dashboardGroup })
  expect(getDashboardCredential('A')).toBeUndefined()
})

it('ignores only disconnected unidentified records when switching again or adding an account', async () => {
  await saveHermesAccount({
    accountId: 'A', baseUrl, expectedRevision: getHermesAccountRevision('A'),
    dashboardAuth: { provider: 'basic', refreshToken: 'fixture', profile: 'default' }
  })
  expect(await configure('bob', undefined, 'B')).toMatchObject({ signedIn: false })
  const bob = await configure('bob')
  expect(bob.signedIn).toBe(true)
  const carol = await configure('carol', undefined, bob.accountId)
  expect(carol).toMatchObject({ signedIn: true, dashboardUser: 'carol' })
  expect(await configure('dana', undefined, 'D')).toMatchObject({ signedIn: true })
  expect(await configure('bob', undefined, 'B')).toMatchObject({ signedIn: false })
  expect(getHermesAccountMetadata('A')?.dashboardSignedIn).toBe(false)
})

it.each([false, true])('preserves the source Bot when the same user chooses a different Profile (sibling %s)', async existing => {
  const owner = (await configure('alice', 'math')).dashboardGroup
  const prior = existing ? await bindDashboardProfiles('A', getHermesAccountRevision('A'), ['default']) : undefined
  const result = await configure('alice', 'default')
  expect(result).toMatchObject({ signedIn: true, dashboardGroup: owner, dashboardProfile: 'default' })
  expect(result.accountId).not.toBe('A')
  if (prior) expect(result.accountId).toBe(prior.get('default'))
  expect(getHermesAccountMetadata('A')).toMatchObject({ dashboardGroup: owner, dashboardProfile: 'math' })
  expect(listHermesAccountRecords()).toHaveLength(2)
})

it('drops the original access cache when a flat legacy login is migrated on switch', async () => {
  await writeFile(join(mock.path, 'hermes-accounts.json'), JSON.stringify({
    A: { baseUrl, dashboardAuthEnc: 'opaque-fixture', updatedAtMs: 1 }
  }))
  setDashboardAccess('A', { token: 'fixture', expiresAt: Date.now() + 300_000 })
  expect(accessCache.has('A')).toBe(true)
  const result = await configure('bob')
  expect(result.signedIn).toBe(true)
  expect(result.accountId).not.toBe('A')
  expect(accessCache.has('A')).toBe(false)
  expect(getHermesAccountMetadata('A')?.dashboardSignedIn).toBe(false)
})
