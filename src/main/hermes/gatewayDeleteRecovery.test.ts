import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HERMES_CHANNELS } from '@shared/ipc'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { registerHermesIpc } from './hermesIpc'

const mock = vi.hoisted(() => ({
  path: '',
  handlers: new Map<string, (event: unknown, id?: string) => Promise<unknown>>(),
  send: vi.fn(),
  clear: vi.fn<(_: string) => Promise<void>>()
}))
vi.mock('electron', () => ({
  app: { getPath: () => mock.path },
  BrowserWindow: { getAllWindows: () => [{
    isDestroyed: () => false, webContents: { isDestroyed: () => false, send: mock.send }
  }] },
  ipcMain: { handle: (name: string, handler: never) => mock.handlers.set(name, handler), on: vi.fn() }
}))
vi.mock('../accountProxy', () => ({
  loadAccountProxyUrl: async () => undefined,
  clearProxyConfig: mock.clear
}))

async function restart() {
  vi.resetModules()
  mock.handlers.clear()
  const { registerHermesIpc } = await import('./hermesIpc')
  registerHermesIpc()
}

const remove = (id = 'A') => mock.handlers.get(HERMES_CHANNELS.deleteGateway)!(null, id)
const list = () => mock.handlers.get(HERMES_CHANNELS.listAccounts)!(null)
const file = () => join(mock.path, 'hermes-accounts.json')
const baseUrl = 'https://group.example'
const owner = ':auth:group'
const other = {
  ':auth:other': { baseUrl, credentialOnly: true, updatedAtMs: 1 },
  D: { baseUrl, credentialRef: ':auth:other', updatedAtMs: 1 }
}

beforeAll(() => registerHermesIpc())
beforeEach(async () => {
  mock.path = await mkdtemp(join(tmpdir(), 'hermes-delete-'))
  mock.clear.mockReset().mockResolvedValue(undefined)
  mock.send.mockReset()
  await writeFile(file(), JSON.stringify({
    [owner]: { baseUrl, credentialOnly: true, updatedAtMs: 1, dashboardAuthEnc: 'opaque-test-ciphertext' },
    ...Object.fromEntries(['A', 'B', 'C'].map(id => [id, { baseUrl, credentialRef: owner, updatedAtMs: 1 }])),
    ...other
  }))
})
afterEach(async () => { await rm(mock.path, { recursive: true, force: true }) })

function failAt(id: string) {
  mock.clear.mockImplementation(async key => {
    if (key === id) throw new Error('proxy unavailable')
  })
}
function expectNotifications(ids: string[]) {
  expect(mock.send.mock.calls).toEqual(ids.map(accountId =>
    [HERMES_CHANNELS.event, { type: 'login', accountId, signedIn: false, reason: 'delete' }]))
}

it.each([
  { failed: 'A', attempts: ['A', 'A', 'B', 'C'] },
  { failed: 'B', attempts: ['A', 'B', 'B', 'C'] }
])('resumes a group after proxy $failed fails, exactly once per remaining member', async ({ failed, attempts }) => {
  failAt(failed)
  await expect(remove()).rejects.toThrow('代理清理未完成')
  expect(JSON.parse(await readFile(file(), 'utf8'))).toEqual({
    ...other,
    ':gateway-deletions': [{ accounts: ['A', 'B', 'C'], cleared: failed === 'A' ? 0 : 1, notified: 0 }]
  })
  mock.clear.mockResolvedValue(undefined)
  const result = await remove()
  expect(mock.clear.mock.calls.flat()).toEqual(attempts)
  expect(result).toEqual({ ok: true, accountIds: ['A', 'B', 'C'] })
  expectNotifications(['A', 'B', 'C'])
  expect(JSON.parse(await readFile(file(), 'utf8'))).toEqual(other)
})

it.each(['A', 'B'])('resumes on first account list after restart when %s failed', async failed => {
  failAt(failed)
  await expect(remove()).rejects.toThrow('代理清理未完成')
  mock.clear.mockResolvedValue(undefined)
  await restart()
  await list()
  await list()
  expect(mock.clear.mock.calls.flat()).toEqual(failed === 'A' ? ['A', 'A', 'B', 'C'] : ['A', 'B', 'B', 'C'])
  expectNotifications(['A', 'B', 'C'])
  expect(JSON.parse(await readFile(file(), 'utf8'))).toEqual(other)
})

it.each(['A', 'B'])('protects account %s if its ID was reused before a retry', async reused => {
  failAt('A')
  await expect(remove()).rejects.toThrow('代理清理未完成')
  const store = await import('./hermesStore')
  await store.saveHermesAccount({
    accountId: reused, baseUrl: 'https://new.example', expectedRevision: store.getHermesAccountRevision(reused)
  })
  const revision = store.getHermesAccountRevision(reused)
  mock.clear.mockResolvedValue(undefined)
  await expect(remove()).rejects.toThrow('已保留新登录')
  const remaining = ['A', 'B', 'C'].filter(id => id !== reused)
  expect(mock.clear.mock.calls.flat()).toEqual(['A', ...remaining])
  expectNotifications(remaining)
  expect(store.getHermesAccountMetadata(reused)?.baseUrl).toBe('https://new.example')
  expect(store.getHermesAccountRevision(reused)).toBe(revision)
  expect(store.listHermesAccountRecords().map(row => row.accountId)).toEqual(['D', reused])
})

it('resumes notifications alone if the window closes after the first event', async () => {
  mock.send.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('closed') })
  await expect(remove()).rejects.toThrow('删除通知尚未发出')
  expect(mock.send.mock.calls.map(([, event]) => event.accountId)).toEqual(['A', 'B'])
  mock.send.mockClear()
  await restart()
  await list()
  expect(mock.clear.mock.calls.flat()).toEqual(['A', 'B', 'C'])
  expectNotifications(['B', 'C'])
  expect(JSON.parse(await readFile(file(), 'utf8'))).toEqual(other)
})

it('serializes concurrent retries from different members and a refresh', async () => {
  failAt('B')
  await expect(remove()).rejects.toThrow('代理清理未完成')
  await expect(list()).resolves.toEqual([expect.objectContaining({ accountId: 'D' })])
  mock.clear.mockResolvedValue(undefined)
  await Promise.all([remove('C'), remove(), list()])
  expect(mock.clear.mock.calls.flat()).toEqual(['A', 'B', 'B', 'B', 'C'])
  expectNotifications(['A', 'B', 'C'])
  expect(JSON.parse(await readFile(file(), 'utf8'))).toEqual(other)
})

it('does not reinterpret a queued retry as permission to remove a reused ID', async () => {
  failAt('A')
  await expect(remove()).rejects.toThrow('代理清理未完成')
  const store = await import('./hermesStore')
  await store.saveHermesAccount({
    accountId: 'A', baseUrl: 'https://new.example', expectedRevision: store.getHermesAccountRevision('A')
  })
  mock.clear.mockResolvedValue(undefined)
  await Promise.all([list(), expect(remove()).rejects.toThrow('已保留新登录')])
  expect(store.getHermesAccountMetadata('A')?.baseUrl).toBe('https://new.example')
  expect(mock.clear.mock.calls.flat()).toEqual(['A', 'B', 'C'])
  expectNotifications(['B', 'C'])
})
