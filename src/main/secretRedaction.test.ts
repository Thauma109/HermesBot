import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HERMES_CHANNELS } from '@shared/ipc'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { sanitizeErrorDetail, scrubSecretText } from './secretRedaction'
import { DashboardError, DashboardSocket } from './hermes/hermesDashboard'
import * as hermesDashboard from './hermes/hermesDashboard'
import type { DashboardAdminContext } from './hermes/hermesDashboardAdmin'
import { handleIntegrationsAdminRpc } from './hermes/hermesDashboardIntegrations'
import { pollMcpOAuth } from './hermes/hermesMcpOAuth'
import { registerHermesIpc } from './hermes/hermesIpc'
import { clearDashboardState, setDashboardAccess } from './hermes/hermesDashboardAccount'
import { getHermesAccountRevision, saveHermesAccount } from './hermes/hermesStore'

const mock = vi.hoisted(() => ({
  dir: '',
  fetch: vi.fn<typeof fetch>(),
  handlers: new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>()
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, arg: unknown) => Promise<unknown>) =>
      mock.handlers.set(channel, handler),
    on: vi.fn()
  },
  app: { getPath: () => mock.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  },
  shell: { openExternal: vi.fn() }
}))

vi.mock('./accountProxy', () => ({ clearProxyConfig: vi.fn(), loadAccountProxyUrl: async () => undefined }))
vi.mock('./proxyTransport', () => ({
  proxyFetch: (_proxy: unknown, ...args: Parameters<typeof fetch>) => mock.fetch(...args)
}))

describe('secretRedaction shared module (SEC-4)', () => {
  it('redacts explicit non-sk secrets BEFORE 400-char truncation so prefixes never leak across 380-420 boundary', () => {
    const googleFakeKey = 'AIzaSyFakeTestKey1234567890'
    const groqFakeKey = 'gsk_fake_test_secret_987654321'
    const encodedSecret = 'gsk_fake/test+secret=987654321'

    const longRaw = `${'E'.repeat(375)} failed with ${googleFakeKey} and trailing context`
    const scrubbed = scrubSecretText(longRaw, [googleFakeKey])
    expect(scrubbed.length).toBeLessThanOrEqual(400)
    expect(scrubbed).not.toContain('AIzaSy')
    expect(scrubbed).not.toContain('FakeTestKey')
    expect(scrubbed).toContain('***')

    const longGroq = `${'X'.repeat(382)} ${groqFakeKey} tail`
    const scrubbedGroq = sanitizeErrorDetail(longGroq, [groqFakeKey])
    expect(scrubbedGroq.length).toBeLessThanOrEqual(400)
    expect(scrubbedGroq).not.toContain('gsk_fake')
    expect(scrubbedGroq).toContain('***')

    const longEncoded = `${'Y'.repeat(380)} ${encodeURIComponent(encodedSecret)} end`
    const scrubbedEncoded = scrubSecretText(longEncoded, [encodedSecret])
    expect(scrubbedEncoded.length).toBeLessThanOrEqual(400)
    expect(scrubbedEncoded).not.toContain('gsk_fake')
    expect(scrubbedEncoded).not.toContain('%2Ftest')
    expect(scrubbedEncoded).toContain('***')
  })

  it('redacts regex-matched JSON values crossing the 380-420 truncation boundary', () => {
    const fakeKey = 'AIzaSyFakeTestKey1234567890'
    const longJsonErr = `${'A'.repeat(370)} {"api_key": "${fakeKey}", "ok": false}`
    const clean = sanitizeErrorDetail(longJsonErr)
    expect(clean.length).toBeLessThanOrEqual(400)
    expect(clean).not.toContain('AIzaSy')
    expect(clean).toContain('"api_key": "***"')
  })

  it('redacts JSON quoted keys/values, escaped JSON, headers, and OAuth/API query params', () => {
    const jsonMsg =
      'Gateway rejected payload {"api_key": "AIzaSyFakeTestKey1234567890", "password": "fake pass 123", "refresh_token": "rt_fake_999", "x-api-key": "gsk_fake_test_secret_987654321"}'
    const cleanJson = sanitizeErrorDetail(jsonMsg)
    expect(cleanJson).not.toContain('AIzaSyFakeTestKey1234567890')
    expect(cleanJson).not.toContain('fake pass 123')
    expect(cleanJson).not.toContain('rt_fake_999')
    expect(cleanJson).not.toContain('gsk_fake_test_secret_987654321')
    expect(cleanJson).toContain('"api_key": "***"')
    expect(cleanJson).toContain('"password": "***"')
    expect(cleanJson).toContain('"refresh_token": "***"')
    expect(cleanJson).toContain('"x-api-key": "***"')

    const escapedJson = 'Upstream: {\\"api_key\\": \\"AIzaSyFakeTestKey1234567890\\", \\"secret\\": \\"sec_fake_123\\"}'
    const cleanEscaped = sanitizeErrorDetail(escapedJson)
    expect(cleanEscaped).not.toContain('AIzaSyFakeTestKey1234567890')
    expect(cleanEscaped).not.toContain('sec_fake_123')

    const queryMsg =
      'Callback failed at https://user:fakePass@oauth.example/cb?code=fake_code_111&state=fake_state_222&access_token=at_fake_333&refresh_token=rt_fake_444&api_key=AIzaSyFakeTestKey1234567890&token=tok_fake_555&ticket=ws_ticket_666'
    const cleanQuery = sanitizeErrorDetail(queryMsg)
    for (const leaked of [
      'user:fakePass',
      'fake_code_111',
      'fake_state_222',
      'at_fake_333',
      'rt_fake_444',
      'AIzaSyFakeTestKey1234567890',
      'tok_fake_555',
      'ws_ticket_666'
    ]) {
      expect(cleanQuery).not.toContain(leaked)
    }
    expect(cleanQuery).toContain('https://***@oauth.example/cb')
    expect(cleanQuery).toContain('code=***')
    expect(cleanQuery).toContain('state=***')
    expect(cleanQuery).toContain('api_key=***')
    expect(cleanQuery).toContain('token=***')
    expect(cleanQuery).toContain('ticket=***')

    const basicHeader = 'Rejected Authorization: Basic dXNlcjpwYXNz and Bearer eyJfake.jwt.sig'
    const cleanHeader = sanitizeErrorDetail(basicHeader)
    expect(cleanHeader).not.toContain('dXNlcjpwYXNz')
    expect(cleanHeader).not.toContain('eyJfake')
  })

  it('preserves normal Chinese and technical messages without false-positive corruption', () => {
    const messages = [
      'Hermes 连接已更改，请刷新',
      'API Key 无效，请检查 Hermes 的 API_SERVER_KEY',
      '工作区文件路径不能包含无效目录段',
      'Upstream error: max_tokens: 4096 exceeded',
      'Token expired: please re-login'
    ]
    for (const msg of messages) {
      expect(sanitizeErrorDetail(msg)).toBe(msg)
    }
    // Very short (< 3 chars) explicit values are ignored to avoid corrupting normal words.
    expect(scrubSecretText('connection ok at 10ms', ['ok', 'a', ''])).toBe('connection ok at 10ms')
  })
})

describe('SEC-4 missing redaction paths (installMcpCatalogEntry, pollMcpOAuth, hermesIpc DashboardError)', () => {
  beforeAll(() => registerHermesIpc())

  beforeEach(async () => {
    mock.dir = await mkdtemp(join(tmpdir(), 'hermes-sec4-'))
    mock.fetch.mockReset()
    clearDashboardState('*')
  })

  afterEach(async () => {
    clearDashboardState('*')
    vi.restoreAllMocks()
    await rm(mock.dir, { recursive: true, force: true })
  })

  it('redacts submitted env secrets when installMcpCatalogEntry fails via response body or thrown error', async () => {
    const fakeEnvSecret = 'AIzaSyFakeTestKey1234567890'
    const reqSpy = vi.spyOn(hermesDashboard, 'dashboardRequest')

    const ctx: DashboardAdminContext = {
      profile: () => 'default',
      profileQuery: () => 'profile=default',
      onDashboard: async (_id, fn) => fn('https://dash.example', 'tok'),
      writeProfile: async () => ({ ok: true }),
      shortId: (id) => id,
      isEditableChannel: () => true
    }

    // 1) ok: false response echoing env secret across 400-char boundary
    reqSpy.mockResolvedValueOnce({
      ok: false,
      detail: `${'Z'.repeat(370)} invalid credential ${fakeEnvSecret} rejected`
    })
    await expect(
      handleIntegrationsAdminRpc(
        ctx,
        {
          accountId: 'acc-1',
          op: 'installMcpCatalogEntry',
          name: 'context7',
          env: { CONTEXT7_API_KEY: fakeEnvSecret }
        },
        'default',
        'profile=default'
      )
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(DashboardError)
      const msg = (err as Error).message
      expect(msg).not.toContain('AIzaSy')
      expect(msg).toContain('***')
      return true
    })

    // 2) Thrown DashboardError echoing env secret
    reqSpy.mockRejectedValueOnce(
      new DashboardError(`Install failed with {"api_key": "${fakeEnvSecret}"} and raw ${fakeEnvSecret}`, 500)
    )
    await expect(
      handleIntegrationsAdminRpc(
        ctx,
        {
          accountId: 'acc-1',
          op: 'installMcpCatalogEntry',
          name: 'context7',
          env: { CONTEXT7_API_KEY: fakeEnvSecret }
        },
        'default',
        'profile=default'
      )
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(DashboardError)
      const msg = (err as Error).message
      expect(msg).not.toContain('AIzaSy')
      expect(msg).toContain('***')
      return true
    })
  })

  it('redacts errorMessage returned by pollMcpOAuth while preserving null', async () => {
    await saveHermesAccount({
      accountId: 'dash-oauth',
      baseUrl: 'https://dash.example',
      dashboardAuth: { provider: 'basic', refreshToken: 'rt-fake', profile: 'default' },
      expectedRevision: getHermesAccountRevision('dash-oauth')
    })
    setDashboardAccess('dash-oauth', { token: 'access-tok', expiresAt: Date.now() + 60_000 })

    const fakeLink = {
      isOpen: true,
      call: vi.fn(),
      close: vi.fn(),
      onFrame: vi.fn(() => () => undefined),
      onClose: vi.fn(() => () => undefined)
    }
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(fakeLink as unknown as DashboardSocket)

    let pollStep = 0
    fakeLink.call.mockImplementation(async (method: string) => {
      if (method !== 'mcp.servers.oauth.poll') return { ok: true }
      pollStep += 1
      if (pollStep === 1) {
        return {
          ok: false,
          session_id: 'oauth-sess-1',
          status: 'error',
          error_message:
            'OAuth exchange failed for https://cb.example?code=secret_code_999&state=secret_state_888 {"api_key": "gsk_fake_test_secret_987654321"}'
        }
      }
      return {
        ok: true,
        session_id: 'oauth-sess-1',
        status: 'pending',
        errorMessage: null
      }
    })

    const res = await pollMcpOAuth('dash-oauth', 'notion', 'oauth-sess-1')
    expect(res.status).toBe('error')
    expect(res.errorMessage).toBeDefined()
    expect(res.errorMessage).not.toContain('secret_code_999')
    expect(res.errorMessage).not.toContain('secret_state_888')
    expect(res.errorMessage).not.toContain('gsk_fake_test_secret_987654321')
    expect(res.errorMessage).toContain('code=***')
    expect(res.errorMessage).toContain('state=***')
    expect(res.errorMessage).toContain('"api_key": "***"')

    const pendingRes = await pollMcpOAuth('dash-oauth', 'notion', 'oauth-sess-1')
    expect(pendingRes.errorMessage).toBeNull()
  })

  it('sanitizes DashboardError messages in hermesIpc catch fallback while keeping normal Chinese messages verbatim', async () => {
    await saveHermesAccount({
      accountId: 'dash-ipc',
      baseUrl: 'https://dash.example',
      dashboardAuth: { provider: 'basic', refreshToken: 'rt-fake', profile: 'default' },
      expectedRevision: getHermesAccountRevision('dash-ipc')
    })
    setDashboardAccess('dash-ipc', { token: 'access-tok', expiresAt: Date.now() + 60_000 })

    const rpc = mock.handlers.get(HERMES_CHANNELS.rpc)!

    // 1) DashboardError containing raw secret pattern is sanitized at IPC boundary
    vi.spyOn(hermesDashboard, 'dashboardGet').mockRejectedValueOnce(
      new DashboardError(
        'Gateway failed: {"api_key": "AIzaSyFakeTestKey1234567890"} Bearer super_secret_token ?code=oauth_code_123',
        500
      )
    )
    const secretRes = (await rpc(null, { accountId: 'dash-ipc', op: 'listProviderEnv' })) as Record<string, unknown>
    expect(secretRes.ok).toBe(false)
    expect(String(secretRes.message)).not.toContain('AIzaSyFakeTestKey1234567890')
    expect(String(secretRes.message)).not.toContain('super_secret_token')
    expect(String(secretRes.message)).not.toContain('oauth_code_123')
    expect(String(secretRes.message)).toContain('"api_key": "***"')
    expect(String(secretRes.message)).toContain('Bearer ***')
    expect(String(secretRes.message)).toContain('code=***')

    // 2) Normal Chinese DashboardError message passes through 100% unchanged
    vi.spyOn(hermesDashboard, 'dashboardGet').mockRejectedValueOnce(
      new DashboardError('Hermes 连接已更改，请刷新', 409)
    )
    const normalRes = (await rpc(null, { accountId: 'dash-ipc', op: 'listProviderEnv' })) as Record<string, unknown>
    expect(normalRes.ok).toBe(false)
    expect(normalRes.status).toBe(409)
    expect(normalRes.message).toBe('Hermes 连接已更改，请刷新')
  })
})
