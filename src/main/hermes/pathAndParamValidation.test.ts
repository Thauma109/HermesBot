import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWorkspacePath } from './hermesDashboardWorkspace'
import {
  assertHermesPathSegment,
  deleteHermesJob,
  deleteHermesSession,
  getHermesSessionMessages,
  HermesApiError,
  listHermesSessions,
  runHermesJob,
  toggleHermesJob
} from './hermesClient'
import { getHermesAccountRevision, saveHermesAccount } from './hermesStore'

const mock = vi.hoisted(() => ({
  dir: '',
  fetch: vi.fn<typeof fetch>()
}))

vi.mock('electron', () => ({
  app: { getPath: () => mock.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))

vi.mock('../accountProxy', () => ({ clearProxyConfig: vi.fn(), loadAccountProxyUrl: async () => undefined }))
vi.mock('../proxyTransport', () => ({
  proxyFetch: (_proxy: unknown, ...args: Parameters<typeof fetch>) => mock.fetch(...args)
}))

describe('normalizeWorkspacePath whitespace and traversal hardening (SEC-3)', () => {
  it('rejects leading/trailing whitespace traversal and malformed directory paths', () => {
    const rejected = [
      ' ../etc/passwd',
      '/workspace/.. ',
      ' /etc/passwd/ ',
      ' ..',
      ' .',
      '/workspace/. ',
      '/workspace/ . /file.txt',
      '/workspace/ .. /file.txt',
      '/workspace/..%20',
      '%20../etc/passwd',
      ' /workspace/file.txt',
      '/workspace/a/ /b',
      ' / ',
      ' file:///etc/passwd',
      ' //evil.example/share/file'
    ]
    for (const bad of rejected) {
      expect(() => normalizeWorkspacePath(bad), `expected reject for ${JSON.stringify(bad)}`).toThrow()
    }
    // Even with allowEmpty=true, whitespace-padded traversal / malformed directory paths must be rejected
    for (const badDir of [' ../etc/passwd', '/workspace/.. ', ' /etc/passwd/ ', ' ..', ' / ']) {
      expect(() => normalizeWorkspacePath(badDir, 'fs', true), `expected reject(allowEmpty) for ${JSON.stringify(badDir)}`).toThrow()
    }
  })

  it('allows valid relative, absolute, encoded-safe, and middle-space paths', () => {
    expect(normalizeWorkspacePath('My Notes/file 1.md')).toBe('My Notes/file 1.md')
    expect(normalizeWorkspacePath('/workspace/My Notes/file 1.md')).toBe('/workspace/My Notes/file 1.md')
    expect(normalizeWorkspacePath('/workspace/chart%20%281%29.png')).toBe('/workspace/chart%20%281%29.png')
    expect(normalizeWorkspacePath('/workspace/chart.txt ')).toBe('/workspace/chart.txt ')
    expect(normalizeWorkspacePath('/workspace/demo/', 'fs', true)).toBe('/workspace/demo')
    expect(normalizeWorkspacePath('/', 'fs', true)).toBe('/')
    expect(normalizeWorkspacePath('', 'fs', true)).toBe('')
  })
})

describe('hermesClient API Key path segment & pagination validation (SEC-3)', () => {
  beforeEach(async () => {
    mock.dir = await mkdtemp(join(tmpdir(), 'hermes-sec3-'))
    mock.fetch.mockReset()
    await saveHermesAccount({
      accountId: 'api-sec3',
      baseUrl: 'https://api.hermes.example',
      apiKey: 'fake-api-key-sec3',
      expectedRevision: getHermesAccountRevision('api-sec3')
    })
  })

  afterEach(async () => {
    await rm(mock.dir, { recursive: true, force: true })
  })

  it('rejects traversal, slash, empty, whitespace, encoded, and oversized path segments without issuing requests', async () => {
    const badIds = [
      '',
      '   ',
      '.',
      '..',
      ' .. ',
      'a/b',
      'a\\b',
      '../jobs',
      '%2e%2e',
      'id?x=1',
      'id#frag',
      'id\nnext',
      'id with space',
      'a'.repeat(201)
    ]

    for (const bad of badIds) {
      expect(() => assertHermesPathSegment(bad, 'ID'), `segment ${JSON.stringify(bad)}`).toThrow(HermesApiError)
      await expect(deleteHermesSession('api-sec3', bad)).rejects.toThrow(HermesApiError)
      await expect(getHermesSessionMessages('api-sec3', bad)).rejects.toThrow(HermesApiError)
      await expect(runHermesJob('api-sec3', bad)).rejects.toThrow(HermesApiError)
      await expect(toggleHermesJob('api-sec3', bad, true)).rejects.toThrow(HermesApiError)
      await expect(deleteHermesJob('api-sec3', bad)).rejects.toThrow(HermesApiError)
    }

    expect(mock.fetch).not.toHaveBeenCalled()
  })

  it('allows valid sessionId and jobId and targets the exact expected API routes', async () => {
    mock.fetch.mockImplementation(async () => Response.json({ ok: true, data: [] }))

    await deleteHermesSession('api-sec3', 'sess-123_abc')
    await getHermesSessionMessages('api-sec3', 'sess.456')
    await runHermesJob('api-sec3', 'job-01')
    await toggleHermesJob('api-sec3', 'job_02', true)
    await deleteHermesJob('api-sec3', 'cron.daily:1')

    const calledUrls = mock.fetch.mock.calls.map(([url]) => String(url))
    expect(calledUrls).toEqual([
      'https://api.hermes.example/api/sessions/sess-123_abc',
      'https://api.hermes.example/api/sessions/sess.456/messages',
      'https://api.hermes.example/api/jobs/job-01/run',
      'https://api.hermes.example/api/jobs/job_02/pause',
      'https://api.hermes.example/api/jobs/cron.daily%3A1'
    ])
  })

  it('sanitizes non-finite and out-of-range limit/offset in listHermesSessions', async () => {
    mock.fetch.mockImplementation(async () => Response.json({ data: [] }))

    await listHermesSessions('api-sec3', Number.NaN, Number.POSITIVE_INFINITY)
    await listHermesSessions('api-sec3', Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY)
    await listHermesSessions('api-sec3', -10, -5)
    await listHermesSessions('api-sec3', 500, 12.9)
    await listHermesSessions('api-sec3', 25.8, 3)

    const calledUrls = mock.fetch.mock.calls.map(([url]) => String(url))
    expect(calledUrls).toEqual([
      'https://api.hermes.example/api/sessions?limit=50&offset=0',
      'https://api.hermes.example/api/sessions?limit=50&offset=0',
      'https://api.hermes.example/api/sessions?limit=1&offset=0',
      'https://api.hermes.example/api/sessions?limit=200&offset=12',
      'https://api.hermes.example/api/sessions?limit=25&offset=3'
    ])
    for (const url of calledUrls) {
      expect(url).not.toContain('NaN')
      expect(url).not.toContain('Infinity')
    }
  })
})
