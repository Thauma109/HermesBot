import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HERMES_CHANNELS } from '@shared/ipc'
import {
  clearDashboardState,
  setDashboardAccess
} from './hermesDashboardCore'
import { dashboardRpc } from './hermesDashboardAccount'
import {
  DashboardError,
  DashboardSocket,
  dashboardRequestDetail,
  safeExternalHttpUrl
} from './hermesDashboard'
import { mapCronJob } from './hermesDashboardCron'
import { activeMcpOAuthListenerCount } from './hermesMcpOAuth'
import { registerHermesIpc } from './hermesIpc'

const state = vi.hoisted(() => ({
  revision: Symbol('rev-1'),
  ownerRevision: Symbol('owner-rev-1'),
  pooledFetchImpl: vi.fn(),
  openExternal: vi.fn(async (_url: string) => undefined),
  handlers: new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>(),
  listeners: new Map<string, (event: unknown, arg: unknown) => void>()
}))

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => []
  },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, arg: unknown) => Promise<unknown>) =>
      state.handlers.set(channel, handler),
    on: (channel: string, handler: (event: unknown, arg: unknown) => void) =>
      state.listeners.set(channel, handler)
  },
  app: { getPath: () => '/tmp/hermes-r3-test' },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString()
  },
  shell: {
    openExternal: (url: string) => state.openExternal(url)
  }
}))

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>()
  return {
    ...actual,
    fetch: (...args: unknown[]) => state.pooledFetchImpl(...args)
  }
})

vi.mock('../accountProxy', () => ({
  clearProxyConfig: vi.fn(),
  loadAccountProxyUrl: async () => undefined
}))

vi.mock('../proxyTransport', () => ({
  proxyFetch: vi.fn()
}))

vi.mock('./hermesDashboardSessionChanges', () => ({
  watchDashboardSessionChanges: () => {},
  setDashboardSessionsChangedListener: () => {},
  setDashboardGroupsChangedListener: () => {}
}))

vi.mock('./hermesStore', () => ({
  credentialOwner: (id: string) => (id === 'api-key-acc' ? 'api-key-acc' : 'owner-1'),
  getHermesAccountRevision: (id: string) => (id === 'owner-1' ? state.ownerRevision : state.revision),
  getHermesAccountMetadata: (id: string) => {
    if (id === 'api-key-acc') {
      return {
        accountId: 'api-key-acc',
        baseUrl: 'https://api.example',
        authMode: 'api-key' as const,
        hasApiKey: true,
        updatedAtMs: 1
      }
    }
    return {
      accountId: id,
      baseUrl: 'https://dash.example',
      authMode: 'dashboard' as const,
      dashboardGroup: 'owner-1',
      dashboardProfile: 'math',
      hasApiKey: false,
      updatedAtMs: 1
    }
  },
  getHermesAccountAsync: async () => null,
  getDashboardCredential: () => ({ provider: 'password', refreshToken: 'refresh-1', profile: 'math' }),
  getDashboardCredentialAsync: async () => ({ provider: 'password', refreshToken: 'refresh-1', profile: 'math' }),
  rotateDashboardCredential: async () => {},
  bindDashboardProfiles: async () => new Map([['math', 'acc-1']]),
  listHermesAccountRecords: () => [{
    accountId: 'acc-1',
    baseUrl: 'https://dash.example',
    authMode: 'dashboard' as const,
    dashboardGroup: 'owner-1',
    dashboardProfile: 'math',
    dashboardSignedIn: true,
    hasApiKey: false,
    updatedAtMs: 1
  }],
  clearHermesAccount: async () => {},
  disconnectDashboardGateway: async () => ({ owner: 'owner-1', accounts: ['acc-1'] }),
  hermesHandleFromUrl: (baseUrl: string) => baseUrl,
  normalizeHermesBaseUrl: (u: string) => u,
  readLocalHermesEnv: () => ({ baseUrl: 'http://127.0.0.1:8642', host: '127.0.0.1', port: 8642, hasApiKey: false }),
  sameHermesOrigin: () => false,
  saveHermesAccount: async (input: { accountId: string; baseUrl: string }) => ({
    accountId: input.accountId,
    baseUrl: input.baseUrl,
    hasApiKey: false,
    updatedAtMs: 1
  }),
  updateHermesAccountModel: async (accountId: string, model: string, provider?: string) => ({
    accountId,
    baseUrl: 'https://api.example',
    model,
    modelProvider: provider,
    hasApiKey: true,
    updatedAtMs: 1
  })
}))

interface FakeLink {
  isOpen: boolean
  call: ReturnType<typeof vi.fn<(method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>>>
  reply: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn<() => void>>
  onFrame: (fn: (frame: Record<string, unknown>) => void) => () => void
  onClose: (fn: () => void) => () => void
}

function createFakeLink(): FakeLink {
  const closeListeners = new Set<() => void>()
  const link: FakeLink = {
    isOpen: true,
    call: vi.fn(async () => ({})),
    reply: vi.fn(),
    close: vi.fn(() => {
      if (!link.isOpen) return
      link.isOpen = false
      for (const cb of [...closeListeners]) cb()
    }),
    onFrame: () => () => {},
    onClose: (fn) => {
      closeListeners.add(fn)
      return () => closeListeners.delete(fn)
    }
  }
  return link
}

describe('Round 3 Gateway backend (Cron, Skills Hub, Providers, MCP OAuth)', () => {
  beforeAll(() => {
    registerHermesIpc()
  })

  beforeEach(() => {
    clearDashboardState('*')
    vi.restoreAllMocks()
    state.revision = Symbol('rev-1')
    state.ownerRevision = Symbol('owner-rev-1')
    state.pooledFetchImpl.mockReset()
    state.openExternal.mockReset()
    setDashboardAccess('acc-1', { token: 'tok-1', expiresAt: Date.now() + 120_000 })
  })

  afterEach(() => {
    clearDashboardState('*')
  })

  describe('1. safeExternalHttpUrl & dashboardRequestDetail', () => {
    it('accepts only clean http/https URLs without credentials, whitespace, control chars, or >2048 length', () => {
      expect(safeExternalHttpUrl('https://example.com/docs?a=1#h')).toBe('https://example.com/docs?a=1#h')
      expect(safeExternalHttpUrl('http://127.0.0.1:8080/callback')).toBe('http://127.0.0.1:8080/callback')
      expect(safeExternalHttpUrl('javascript:alert(1)')).toBeUndefined()
      expect(safeExternalHttpUrl('file:///etc/passwd')).toBeUndefined()
      expect(safeExternalHttpUrl('https://user:pass@example.com/')).toBeUndefined()
      expect(safeExternalHttpUrl('https://user@example.com/')).toBeUndefined()
      expect(safeExternalHttpUrl('https://example.com/foo bar')).toBeUndefined()
      expect(safeExternalHttpUrl('https://example.com/\n')).toBeUndefined()
      expect(safeExternalHttpUrl('https://example.com/' + 'a'.repeat(2040))).toBeUndefined()
      expect(safeExternalHttpUrl(null)).toBeUndefined()
    })

    it('preserves 400/404/409/422 JSON details cleanly without altering 401/429 and strips control chars/secrets', async () => {
      state.pooledFetchImpl.mockResolvedValueOnce(
        Response.json({ detail: 'Blueprint not found' }, { status: 404 })
      )
      await expect(dashboardRequestDetail('https://dash.example', 'tok', '/api/test', 'POST', {}))
        .rejects.toMatchObject({ status: 404, message: 'Blueprint not found' })

      state.pooledFetchImpl.mockResolvedValueOnce(
        Response.json({
          detail: [
            { loc: ['body', 'values', 'hour'], msg: 'Field\nrequired', input: 'my-secret-value' },
            { loc: ['body', 'values', 'tz'], msg: 'Invalid\tTZ' }
          ]
        }, { status: 422 })
      )
      await expect(dashboardRequestDetail('https://dash.example', 'tok', '/api/test', 'POST', {}))
        .rejects.toSatisfy((err: DashboardError) => {
          expect(err.status).toBe(422)
          expect(err.message).toBe('body.values.hour: Field required; body.values.tz: Invalid TZ')
          expect(err.message).not.toContain('my-secret-value')
          return true
        })

      state.pooledFetchImpl.mockResolvedValueOnce(
        Response.json({ detail: 'Bearer sk-secret-123 ' + 'x'.repeat(500) }, { status: 400 })
      )
      await expect(dashboardRequestDetail('https://dash.example', 'tok', '/api/test', 'POST', {}))
        .rejects.toSatisfy((err: DashboardError) => {
          expect(err.status).toBe(400)
          expect(err.message.length).toBeLessThanOrEqual(400)
          expect(err.message).not.toContain('sk-secret-123')
          expect(err.message).toContain('Bearer ***')
          return true
        })

      state.pooledFetchImpl.mockResolvedValueOnce(
        Response.json({ detail: 'Incorrect API key provided: sk-proj-supersecret12345 via http://cb?code=secretcode&state=s1' }, { status: 400 })
      )
      await expect(dashboardRequestDetail('https://dash.example', 'tok', '/api/test', 'POST', {}))
        .rejects.toSatisfy((err: DashboardError) => {
          expect(err.status).toBe(400)
          expect(err.message).not.toContain('sk-proj-supersecret12345')
          expect(err.message).not.toContain('secretcode')
          expect(err.message).toContain('sk-***')
          return true
        })

      state.pooledFetchImpl.mockResolvedValueOnce(
        Response.json({ detail: 'custom 401 detail' }, { status: 401 })
      )
      await expect(dashboardRequestDetail('https://dash.example', 'tok', '/api/test', 'GET'))
        .rejects.toMatchObject({ status: 401, message: 'Hermes 验证失败或登录已过期，请重新登录' })

      state.pooledFetchImpl.mockResolvedValueOnce(
        Response.json({ detail: 'custom 429 detail' }, { status: 429 })
      )
      await expect(dashboardRequestDetail('https://dash.example', 'tok', '/api/test', 'GET'))
        .rejects.toMatchObject({ status: 429, message: 'Hermes 登录尝试过多，请稍后重试' })
    })
  })

  describe('2. Cron live execution normalization, cancelJob, blueprints', () => {
    it('normalizes running, runningExecutionId, and lastStatus in mapCronJob', () => {
      expect(mapCronJob({
        id: 'job-1',
        name: 'Digest',
        schedule: '0 9 * * *',
        live_execution: { id: 'exec-live-1', status: 'claimed' },
        last_status: 'success'
      })).toMatchObject({
        id: 'job-1',
        running: true,
        runningExecutionId: 'exec-live-1',
        lastStatus: 'success'
      })

      expect(mapCronJob({
        id: 'job-2',
        schedule: '0 10 * * *',
        latest_execution: { id: 'exec-latest-2', status: 'running' },
        lastStatus: 'failed'
      })).toMatchObject({
        id: 'job-2',
        running: true,
        runningExecutionId: 'exec-latest-2',
        lastStatus: 'failed'
      })

      expect(mapCronJob({
        id: 'job-3',
        schedule: '0 11 * * *',
        latest_execution: { id: 'exec-done', status: 'completed' }
      })).toMatchObject({
        id: 'job-3',
        running: false,
        runningExecutionId: 'exec-done',
        lastStatus: null
      })
    })

    const target = { accountId: 'acc-1', jobId: 'job-1' }
    const actions = [
      { ...target, op: 'toggleJob', pause: true },
      { ...target, op: 'toggleJob', pause: false },
      { ...target, op: 'runJob' },
      { ...target, op: 'deleteJob' },
      { ...target, op: 'cancelJob' }
    ] as const

    it.each([
      ...actions,
      { ...target, op: 'updateJob', updates: { name: 'New' } },
      { accountId: 'acc-1', op: 'createJob', job: { name: 'New', schedule: 'every 1h', prompt: 'Digest' } },
      { accountId: 'acc-1', op: 'instantiateJobBlueprint', blueprint: 'daily-brief', values: {} }
    ] as const)('rejects HTTP 200 refusals for $op (pause=$pause)', async request => {
      state.pooledFetchImpl.mockResolvedValueOnce(Response.json(false))
      await expect(dashboardRpc(request)).rejects.toThrow(/失败/)
      for (const flag of ['ok', 'success']) {
        state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
          [flag]: false, detail: 'Denied', job: { id: target.jobId }, cancelled: true
        }))
        await expect(dashboardRpc(request)).rejects.toThrow('Denied')
      }
    })

    it.each(actions)('accepts legacy $op receipts (pause=$pause) but rejects another job', async request => {
      for (const response of [new Response(null, { status: 204 }), Response.json({})]) {
        state.pooledFetchImpl.mockResolvedValueOnce(response)
        await expect(dashboardRpc(request)).resolves.toBeDefined()
      }
      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: true, job_id: 'another' }))
      await expect(dashboardRpc(request)).rejects.toThrow('ID 不匹配')
    })

    it('checks returned job IDs without treating execution IDs or an idle cancellation as failures', async () => {
      const update = { ...target, op: 'updateJob', updates: { name: 'New' } } as const
      for (const receipt of [{ id: 'other' }, { job: { id: 'other' } }, { job_id: 'other', job: { id: target.jobId } }]) {
        state.pooledFetchImpl.mockResolvedValueOnce(Response.json(receipt))
        await expect(dashboardRpc(update)).rejects.toThrow('ID 不匹配')
      }
      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({ job: { id: target.jobId } }))
      await expect(dashboardRpc(update)).resolves.toMatchObject({ id: target.jobId })
      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({ id: 'execution', job_id: target.jobId }))
      await expect(dashboardRpc({ ...target, op: 'runJob' })).resolves.toMatchObject({ id: 'execution' })
      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({ cancelled: false, job_id: target.jobId, detail: 'Idle' }))
      await expect(dashboardRpc({ ...target, op: 'cancelJob' })).resolves.toMatchObject({ cancelled: false, detail: 'Idle' })
    })

    it('handles cancelJob, listJobBlueprints (with appUrl sanitization), and instantiateJobBlueprint (with 422 detail)', async () => {
      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        cancelled: true,
        detail: 'Cancellation requested',
        execution_id: 'exec-1',
        job_id: 'job-1'
      }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'cancelJob', jobId: 'job-1' }))
        .resolves.toEqual({
          cancelled: true,
          detail: 'Cancellation requested',
          executionId: 'exec-1',
          jobId: 'job-1'
        })

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        blueprints: [
          {
            key: 'daily-brief',
            title: 'Daily Brief',
            description: 'Summarize inbox',
            category: 'productivity',
            tags: ['daily', 'email'],
            fields: [
              { name: 'hour', type: 'enum', label: 'Hour', default: '9', options: ['8', '9', '10'], optional: false, strict: true, help: 'Pick hour' }
            ],
            command: 'hermes cron add',
            appUrl: 'https://docs.example.com/brief',
            source: 'builtin',
            plugin: null
          },
          {
            key: 'evil-bp',
            title: 'Evil',
            description: '',
            category: 'other',
            tags: [],
            fields: [],
            command: '',
            appUrl: 'javascript:alert(1)'
          }
        ]
      }))
      const blueprints = await dashboardRpc({ accountId: 'acc-1', op: 'listJobBlueprints' }) as Array<Record<string, unknown>>
      expect(blueprints).toHaveLength(2)
      expect(blueprints[0]).toMatchObject({
        key: 'daily-brief',
        appUrl: 'https://docs.example.com/brief',
        tags: ['daily', 'email'],
        source: 'builtin',
        plugin: null
      })
      expect(blueprints[1]?.appUrl).toBe('')

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        job: { id: 'job-bp-1', name: 'Daily Brief', schedule: '0 9 * * *', state: 'scheduled' }
      }))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'instantiateJobBlueprint',
        blueprint: 'daily-brief',
        values: { hour: '9' }
      })).resolves.toMatchObject({ id: 'job-bp-1', running: false })

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        detail: [{ loc: ['body', 'values', 'hour'], msg: 'Invalid hour' }]
      }, { status: 422 }))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'instantiateJobBlueprint',
        blueprint: 'daily-brief',
        values: { hour: '99' }
      })).rejects.toMatchObject({ status: 422, message: 'body.values.hour: Invalid hour' })
    })
  })

  describe('3. Skills Hub & Gateway Action Status', () => {
    it('routes all 10 Skills Hub / Action ops, sanitizes repo URLs, clamps lines, and maps policy defensively', async () => {
      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        sources: [{ id: 'skills-sh', label: 'Skills.sh', available: true, rate_limited: false, searchable: true }],
        index_available: true,
        featured: [{
          name: 'web-search',
          description: 'Search web',
          source: 'skills-sh',
          identifier: 'skills-sh/web-search',
          trust_level: 'verified',
          repo: 'https://github.com/nous/web-search',
          tags: ['search']
        }],
        installed: { 'skills-sh/web-search': { name: 'web-search', trust_level: 'verified', scan_verdict: 'safe' } }
      }))
      const sources = await dashboardRpc({ accountId: 'acc-1', op: 'listSkillHubSources' })
      expect(sources).toMatchObject({
        indexAvailable: true,
        sources: [{ id: 'skills-sh', label: 'Skills.sh', available: true, rateLimited: false, searchable: true }],
        featured: [{ identifier: 'skills-sh/web-search', repo: 'https://github.com/nous/web-search' }],
        installed: { 'skills-sh/web-search': { name: 'web-search', trustLevel: 'verified', scanVerdict: 'safe' } }
      })

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        skills: [{
          name: 'coding',
          description: 'Official',
          source: 'official',
          identifier: 'official/coding',
          trust_level: 'official',
          repo: 'javascript:bad()',
          tags: ['code'],
          category: 'dev',
          installed: true
        }]
      }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'listOfficialSkills' }))
        .resolves.toEqual([{
          name: 'coding',
          description: 'Official',
          source: 'official',
          identifier: 'official/coding',
          trustLevel: 'official',
          repo: null,
          tags: ['code'],
          category: 'dev',
          installed: true
        }])

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        results: [{ name: 'r1', description: 'd', source: 'gh', identifier: 'gh/r1', repo: 'https://user:pass@github.com/a/b', tags: [] }],
        source_counts: { gh: 1 },
        timed_out: ['clawhub'],
        installed: {}
      }))
      const searchRes = await dashboardRpc({
        accountId: 'acc-1',
        op: 'searchSkillHub',
        query: 'search',
        source: 'gh',
        limit: 10
      }) as Record<string, unknown>
      expect(String(state.pooledFetchImpl.mock.calls[2]?.[0])).toContain('/api/skills/hub/search?q=search&source=gh&limit=10&profile=math')
      expect(searchRes).toMatchObject({
        results: [{ identifier: 'gh/r1', repo: null }],
        sourceCounts: { gh: 1 },
        timedOut: ['clawhub']
      })

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        name: 'r1',
        identifier: 'gh/r1',
        source: 'gh',
        description: 'desc',
        trust_level: 'community',
        repo: 'https://github.com/a/b',
        tags: ['t'],
        skill_md: '# Skill',
        files: ['SKILL.md']
      }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'previewSkillHub', identifier: 'gh/r1' }))
        .resolves.toMatchObject({ skillMd: '# Skill', files: ['SKILL.md'], repo: 'https://github.com/a/b' })

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        name: 'r1',
        identifier: 'gh/r1',
        source: 'gh',
        trust_level: 'community',
        verdict: 'dangerous',
        summary: 'Bad script',
        policy: 'unexpected-value',
        policy_reason: 'Blocked',
        findings: [{ severity: 'high', category: 'exec', file: 'run.sh', line: 3, description: 'rm -rf' }],
        severity_counts: { high: 1 },
        tier1: { passed: false, incomplete_checks: true, findings: [{ check: 'c1', validator: 'v1', severity: 'high', message: 'fail', secrets_class: true }] }
      }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'scanSkillHub', identifier: 'gh/r1' }))
        .resolves.toMatchObject({
          policy: 'block',
          policyReason: 'Blocked',
          severityCounts: { high: 1 },
          tier1: { passed: false, incompleteChecks: true }
        })

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        ok: true,
        name: 'skill-install-1',
        pid: 4321,
        action_id: 'act-1',
        already_running: false
      }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'installSkillHub', identifier: 'gh/r1' }))
        .resolves.toEqual({ ok: true, name: 'skill-install-1', pid: 4321, actionId: 'act-1', alreadyRunning: false })

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: true, action: 'uninstall', pid: 555 }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'uninstallSkillHub', name: 'r1' }))
        .resolves.toEqual({ ok: true, name: 'uninstall', pid: 555, alreadyRunning: false })

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: true, name: 'hub-update', pid: 777, already_running: true }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'updateSkillHub' }))
        .resolves.toEqual({ ok: true, name: 'hub-update', pid: 777, alreadyRunning: true })

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        updates: [{ name: 'r1', identifier: 'gh/r1', source: 'gh' }]
      }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'listSkillHubUpdates' }))
        .resolves.toEqual([{ name: 'r1', identifier: 'gh/r1', source: 'gh' }])

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        name: 'skill-install-1',
        running: false,
        exit_code: 0,
        pid: 4321,
        lines: ['Installing...', 'Done'],
        action_id: 'act-1'
      }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'getGatewayActionStatus', name: 'skill-install-1', lines: 9999 }))
        .resolves.toEqual({
          name: 'skill-install-1',
          running: false,
          exitCode: 0,
          pid: 4321,
          lines: ['Installing...', 'Done'],
          actionId: 'act-1'
        })
      expect(String(state.pooledFetchImpl.mock.calls.at(-1)?.[0])).toContain('/api/actions/skill-install-1/status?lines=2000')
    })
  })

  describe('4. Providers validate, pool index preservation & delete, Provider OAuth & long-poll timeout', () => {
    it('preserves 1-based pool entry index before filtering out entries without id and deletes by slot index', async () => {
      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        providers: [
          {
            provider: 'openai',
            entries: [
              { label: 'orphan-without-id' },
              { id: 'slot-2', label: 'Secondary', auth_type: 'api_key', request_count: 5 },
              { id: 'slot-3', index: 7, label: 'Explicit Index', auth_type: 'oauth' }
            ]
          }
        ]
      }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'listCredentialPools' }))
        .resolves.toEqual([
          {
            provider: 'openai',
            entries: [
              { index: 2, id: 'slot-2', label: 'Secondary', authType: 'api_key', requestCount: 5 },
              { index: 7, id: 'slot-3', label: 'Explicit Index', authType: 'oauth', requestCount: undefined }
            ]
          }
        ])

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        ok: true,
        provider: 'openai',
        count: 1,
        cleaned: ['slot-2'],
        hints: ['Restart not required']
      }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'deletePoolCredential', provider: 'openai', index: 2 }))
        .resolves.toEqual({
          ok: true,
          provider: 'openai',
          count: 1,
          cleaned: ['slot-2'],
          hints: ['Restart not required']
        })
      expect(String(state.pooledFetchImpl.mock.calls[1]?.[0])).toContain('/api/credentials/pool/openai/2?profile=math')
    })

    it('validates provider credentials without echoing secrets in error messages', async () => {
      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        ok: true,
        reachable: true,
        message: 'Connected',
        models: ['gpt-4o', 'gpt-4o-mini'],
        resolved_base_url: 'https://api.openai.com/v1'
      }))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'validateProviderCredential',
        key: 'OPENAI_API_KEY',
        value: 'sk-user-secret-xyz',
        apiKey: 'sk-secondary-secret'
      })).resolves.toEqual({
        ok: true,
        reachable: true,
        message: 'Connected',
        models: ['gpt-4o', 'gpt-4o-mini'],
        resolvedBaseUrl: 'https://api.openai.com/v1'
      })

      state.pooledFetchImpl.mockResolvedValueOnce(
        Response.json({ detail: 'Rejected key sk-user-secret-xyz' }, { status: 400 })
      )
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'validateProviderCredential',
        key: 'OPENAI_API_KEY',
        value: 'sk-user-secret-xyz'
      })).rejects.toSatisfy((err: DashboardError) => {
        expect(err.status).toBe(400)
        expect(err.message).not.toContain('sk-user-secret-xyz')
        expect(err.message).toContain('***')
        return true
      })
    })

    it('handles Provider OAuth lifecycle, URL sanitization, 409 detail, and 35s long-poll timeout', async () => {
      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        providers: [
          {
            id: 'nous',
            name: 'Nous Portal',
            flow: 'device_code',
            cli_command: 'hermes auth nous',
            docs_url: 'https://docs.nous.example/oauth',
            connections_url: 'javascript:alert(1)',
            disconnect_hint: null,
            disconnect_command: null,
            disconnectable: true,
            status: { logged_in: true, source: 'oauth', token_preview: 'nk_...12', has_refresh_token: true },
            links: [
              { label: 'Docs', url: 'https://docs.nous.example' },
              { label: 'Bad', url: 'file:///etc/hosts' }
            ]
          }
        ]
      }))
      const listed = await dashboardRpc({ accountId: 'acc-1', op: 'listProviderOAuth' }) as Array<Record<string, unknown>>
      expect(listed[0]).toMatchObject({
        id: 'nous',
        docsUrl: 'https://docs.nous.example/oauth',
        links: [{ label: 'Docs', url: 'https://docs.nous.example/' }]
      })
      expect(listed[0]?.connectionsUrl).toBeUndefined()

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        session_id: 'oauth-sess-1',
        flow: 'device_code',
        user_code: 'ABCD-1234',
        verification_url: 'https://auth.nous.example/device',
        auth_url: 'javascript:evil()',
        expires_in: 600,
        poll_interval: 5
      }))
      const started = await dashboardRpc({ accountId: 'acc-1', op: 'startProviderOAuth', providerId: 'nous' })
      expect(started).toEqual({
        sessionId: 'oauth-sess-1',
        flow: 'device_code',
        userCode: 'ABCD-1234',
        verificationUrl: 'https://auth.nous.example/device',
        expiresIn: 600,
        pollInterval: 5
      })

      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        session_id: 'oauth-sess-1',
        status: 'pending',
        retryable: true,
        retry_after: 5
      }))
      await dashboardRpc({
        accountId: 'acc-1',
        op: 'pollProviderOAuth',
        providerId: 'nous',
        sessionId: 'oauth-sess-1',
        waitSeconds: 20
      })
      expect(timeoutSpy).toHaveBeenLastCalledWith(35_000)

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        status: 'approved',
        handoff: 'h-1',
        account_email: 'user@example.com'
      }))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'pollNousOAuthHandoff',
        since: '2026-12-01T00:00:00Z',
        waitSeconds: 15
      })).resolves.toMatchObject({ status: 'approved', handoff: 'h-1', accountEmail: 'user@example.com' })
      expect(timeoutSpy).toHaveBeenLastCalledWith(35_000)

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: true, status: 'approved', account_email: 'a@b.com' }))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'submitProviderOAuth',
        providerId: 'nous',
        sessionId: 'oauth-sess-1',
        code: 'auth-code-secret'
      })).resolves.toEqual({ ok: true, status: 'approved', accountEmail: 'a@b.com' })

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: true, cancelled: true }))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'cancelProviderOAuthSession',
        sessionId: 'oauth-sess-1'
      })).resolves.toEqual({ ok: true, cancelled: true })

      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({
        detail: 'Cannot disconnect inherited credential'
      }, { status: 409 }))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'disconnectProviderOAuth',
        providerId: 'nous',
        mode: 'sign_out',
        sub: 'sub-1'
      })).rejects.toMatchObject({ status: 409, message: 'Cannot disconnect inherited credential' })
      expect(String(state.pooledFetchImpl.mock.calls.at(-1)?.[0])).toContain('mode=sign_out&sub=sub-1')
    })
  })

  describe('5. MCP OAuth loopback server & callback security', () => {
    it('starts loopback listener on 127.0.0.1, serves strict no-script CSP HTML without reflection, delivers single-use callback, and tears down', async () => {
      const link = createFakeLink()
      let capturedRedirectUri = ''
      link.call.mockImplementation(async (method, params) => {
        if (method === 'mcp.servers.oauth.start') {
          capturedRedirectUri = String(params.client_redirect_uri)
          return {
            ok: true,
            session_id: 'mcp-sess-1',
            auth_url: 'https://mcp.example.com/oauth/authorize?client_id=1',
            flow: 'pkce',
            status: 'pending'
          }
        }
        if (method === 'mcp.servers.oauth.callback') {
          return { ok: true }
        }
        if (method === 'mcp.servers.oauth.poll') {
          return {
            ok: true,
            session_id: 'mcp-sess-1',
            status: 'approved',
            tools: [{ name: 'search_docs', description: 'Search docs' }]
          }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const startResult = await dashboardRpc({
        accountId: 'acc-1',
        op: 'startMcpOAuth',
        name: 'notion'
      })
      expect(startResult).toEqual({
        ok: true,
        sessionId: 'mcp-sess-1',
        authUrl: 'https://mcp.example.com/oauth/authorize?client_id=1',
        flow: 'pkce',
        status: 'pending'
      })
      expect(capturedRedirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
      expect(state.openExternal).toHaveBeenCalledWith('https://mcp.example.com/oauth/authorize?client_id=1')
      expect(activeMcpOAuthListenerCount()).toBe(1)

      // Non-callback path returns 404 without triggering callback
      const baseOrigin = new URL(capturedRedirectUri).origin
      const notFoundRes = await fetch(`${baseOrigin}/other`)
      expect(notFoundRes.status).toBe(404)

      // Hit /callback with XSS payload in query params: must NOT reflect into HTML and must send CSP sandbox header
      const xssCode = '<script>alert(1)</script>'
      const cbRes = await fetch(
        `${capturedRedirectUri}?code=${encodeURIComponent(xssCode)}&state=st-1&iss=`
      )
      expect(cbRes.status).toBe(200)
      expect(cbRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
      expect(cbRes.headers.get('x-content-type-options')).toBe('nosniff')
      const html = await cbRes.text()
      expect(html).not.toContain('<script>')
      expect(html).not.toContain('alert(1)')

      // Verify WS callback RPC received params and omitted empty `iss`
      const callbackCall = link.call.mock.calls.find(([m]) => m === 'mcp.servers.oauth.callback')
      expect(callbackCall?.[1]).toEqual({
        profile: 'math',
        name: 'notion',
        session_id: 'mcp-sess-1',
        code: xssCode,
        state: 'st-1'
      })
      expect(Object.hasOwn(callbackCall![1], 'iss')).toBe(false)

      // Listener is torn down after single-use callback
      expect(activeMcpOAuthListenerCount()).toBe(0)
      await expect(fetch(`${capturedRedirectUri}?code=reuse`)).rejects.toThrow()

      const pollResult = await dashboardRpc({
        accountId: 'acc-1',
        op: 'pollMcpOAuth',
        name: 'notion',
        sessionId: 'mcp-sess-1'
      })
      expect(pollResult).toEqual({
        ok: true,
        sessionId: 'mcp-sess-1',
        status: 'approved',
        tools: [{ name: 'search_docs', description: 'Search docs' }]
      })
    })

    it('rejects unsafe auth_url, handles -32601 unsupported gateway, drops callback on revision mismatch, and cleans up on cancel/logout', async () => {
      const link = createFakeLink()
      let capturedRedirectUri = ''
      link.call.mockImplementation(async (method, params) => {
        if (method === 'mcp.servers.oauth.start') {
          capturedRedirectUri = String(params.client_redirect_uri)
          return {
            ok: true,
            session_id: 'mcp-sess-unsafe',
            auth_url: 'javascript:alert(1)',
            status: 'pending'
          }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      await expect(dashboardRpc({ accountId: 'acc-1', op: 'startMcpOAuth', name: 'notion' }))
        .rejects.toMatchObject({ status: 502 })
      expect(state.openExternal).not.toHaveBeenCalled()
      expect(activeMcpOAuthListenerCount()).toBe(0)
      await expect(fetch(capturedRedirectUri)).rejects.toThrow()

      // -32601 unknown method -> 501 + listener closed
      link.call.mockRejectedValueOnce(new DashboardError('Hermes Dashboard 操作失败', -32601))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'startMcpOAuth', name: 'notion' }))
        .rejects.toMatchObject({ status: 501, code: 'mcp-oauth-unsupported' })
      expect(activeMcpOAuthListenerCount()).toBe(0)

      // Revision mismatch before callback arrives -> callback ignored & listener closed
      link.call.mockImplementation(async (method, params) => {
        if (method === 'mcp.servers.oauth.start') {
          capturedRedirectUri = String(params.client_redirect_uri)
          return {
            ok: true,
            session_id: 'mcp-sess-rev',
            auth_url: 'https://mcp.example.com/auth',
            status: 'pending'
          }
        }
        return {}
      })
      await dashboardRpc({ accountId: 'acc-1', op: 'startMcpOAuth', name: 'notion' })
      expect(activeMcpOAuthListenerCount()).toBe(1)
      state.revision = Symbol('rev-changed')
      const staleRes = await fetch(`${capturedRedirectUri}?code=abc&state=st`)
      expect(staleRes.status).toBe(409)
      expect(link.call.mock.calls.some(([m]) => m === 'mcp.servers.oauth.callback')).toBe(false)
      expect(activeMcpOAuthListenerCount()).toBe(0)

      // Restore revision, test cancelMcpOAuth and clearDashboardState cleanup
      state.revision = Symbol('rev-2')
      await dashboardRpc({ accountId: 'acc-1', op: 'startMcpOAuth', name: 'notion' })
      expect(activeMcpOAuthListenerCount()).toBe(1)
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'cancelMcpOAuth',
        name: 'notion',
        sessionId: 'mcp-sess-rev'
      })).resolves.toEqual({ ok: true, cancelled: true })
      expect(activeMcpOAuthListenerCount()).toBe(0)

      // Cleanup via clearDashboardState (logout / disconnect / quit)
      await dashboardRpc({ accountId: 'acc-1', op: 'startMcpOAuth', name: 'notion' })
      expect(activeMcpOAuthListenerCount()).toBe(1)
      clearDashboardState('acc-1', 'owner-1')
      expect(activeMcpOAuthListenerCount()).toBe(0)
    })
  })

  describe('6. IPC validation (400) & API-Key mode rejections (501)', () => {
    const rpc = (payload: Record<string, unknown>) =>
      state.handlers.get(HERMES_CHANNELS.rpc)!(null, payload)

    it('rejects malformed Round 3 RPC inputs with status 400', async () => {
      const invalidPayloads: Array<Record<string, unknown>> = [
        { accountId: 'acc-1', op: 'cancelJob', jobId: '../bad' },
        { accountId: 'acc-1', op: 'instantiateJobBlueprint', blueprint: 'bad/bp', values: {} },
        { accountId: 'acc-1', op: 'searchSkillHub', query: '   ' },
        { accountId: 'acc-1', op: 'previewSkillHub', identifier: '..' },
        { accountId: 'acc-1', op: 'getGatewayActionStatus', name: 'bad/name', lines: 500 },
        { accountId: 'acc-1', op: 'validateProviderCredential', key: 'bad-key', value: 'v' },
        { accountId: 'acc-1', op: 'deletePoolCredential', provider: 'openai', index: 0 },
        { accountId: 'acc-1', op: 'pollProviderOAuth', providerId: 'nous', sessionId: 's1', waitSeconds: 99 },
        { accountId: 'acc-1', op: 'submitProviderOAuth', providerId: 'nous', sessionId: 's1', code: '' },
        { accountId: 'acc-1', op: 'disconnectProviderOAuth', providerId: 'nous', mode: 'invalid' },
        { accountId: 'acc-1', op: 'startMcpOAuth', name: 'a/b' },
        { accountId: 'acc-1', op: 'pollMcpOAuth', name: 'notion', sessionId: '' }
      ]
      for (const payload of invalidPayloads) {
        await expect(rpc(payload)).resolves.toMatchObject({ ok: false, status: 400 })
      }
    })

    it('rejects all 25 Round 3 ops with status 501 in API-Key mode', async () => {
      const apiKeyPayloads: Array<Record<string, unknown>> = [
        { accountId: 'api-key-acc', op: 'cancelJob', jobId: 'job-1' },
        { accountId: 'api-key-acc', op: 'listJobBlueprints' },
        { accountId: 'api-key-acc', op: 'instantiateJobBlueprint', blueprint: 'daily-brief', values: { hour: '9' } },
        { accountId: 'api-key-acc', op: 'listSkillHubSources' },
        { accountId: 'api-key-acc', op: 'listOfficialSkills' },
        { accountId: 'api-key-acc', op: 'searchSkillHub', query: 'search' },
        { accountId: 'api-key-acc', op: 'previewSkillHub', identifier: 'gh/repo' },
        { accountId: 'api-key-acc', op: 'scanSkillHub', identifier: 'gh/repo' },
        { accountId: 'api-key-acc', op: 'installSkillHub', identifier: 'gh/repo' },
        { accountId: 'api-key-acc', op: 'uninstallSkillHub', name: 'repo' },
        { accountId: 'api-key-acc', op: 'updateSkillHub' },
        { accountId: 'api-key-acc', op: 'listSkillHubUpdates' },
        { accountId: 'api-key-acc', op: 'getGatewayActionStatus', name: 'act-1' },
        { accountId: 'api-key-acc', op: 'validateProviderCredential', key: 'OPENAI_API_KEY', value: 'sk-test' },
        { accountId: 'api-key-acc', op: 'deletePoolCredential', provider: 'openai', index: 1 },
        { accountId: 'api-key-acc', op: 'listProviderOAuth' },
        { accountId: 'api-key-acc', op: 'startProviderOAuth', providerId: 'nous' },
        { accountId: 'api-key-acc', op: 'pollProviderOAuth', providerId: 'nous', sessionId: 'sess-1' },
        { accountId: 'api-key-acc', op: 'submitProviderOAuth', providerId: 'nous', sessionId: 'sess-1', code: 'abc' },
        { accountId: 'api-key-acc', op: 'cancelProviderOAuthSession', sessionId: 'sess-1' },
        { accountId: 'api-key-acc', op: 'disconnectProviderOAuth', providerId: 'nous' },
        { accountId: 'api-key-acc', op: 'pollNousOAuthHandoff' },
        { accountId: 'api-key-acc', op: 'startMcpOAuth', name: 'notion' },
        { accountId: 'api-key-acc', op: 'pollMcpOAuth', name: 'notion', sessionId: 'sess-1' },
        { accountId: 'api-key-acc', op: 'cancelMcpOAuth', name: 'notion', sessionId: 'sess-1' }
      ]
      expect(apiKeyPayloads).toHaveLength(25)
      for (const payload of apiKeyPayloads) {
        await expect(rpc(payload)).resolves.toMatchObject({ ok: false, status: 501 })
      }
    })
  })
})
