import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { dashboardGet, dashboardWrite, DashboardError, type JsonRecord } from './hermesDashboard'
import { handleDashboardAdminRpc, type DashboardAdminContext } from './hermesDashboardAdmin'
import { deleteModelAliasFromRawYaml, upsertModelAliasInRawYaml } from './hermesDashboardProviders'
import { makeProfileSettingsPatch, profileSettingsFrom } from './hermesProfileSettings'

type RecordedRequest = {
  method: string
  pathname: string
  searchParams: URLSearchParams
  bodyJson: unknown
}

type RouteHandler = (req: {
  method: string
  pathname: string
  searchParams: URLSearchParams
  headers: IncomingMessage['headers']
  bodyText: string
  bodyJson: unknown
  res: ServerResponse
}) => Promise<void> | void

const state = vi.hoisted(() => ({
  baseUrl: 'http://127.0.0.1:0',
  revision: Symbol('rev-ops-1'),
  ownerRevision: Symbol('owner-ops-1')
}))

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString()
  }
}))

vi.mock('../accountProxy', () => ({
  clearProxyConfig: vi.fn(),
  loadAccountProxyUrl: async () => undefined
}))

vi.mock('../proxyTransport', () => ({
  proxyFetch: vi.fn()
}))

vi.mock('./hermesStore', () => ({
  credentialOwner: () => 'owner-1',
  getHermesAccountRevision: (id: string) => (id === 'owner-1' ? state.ownerRevision : state.revision),
  getHermesAccountMetadata: (id: string) => ({
    accountId: id,
    baseUrl: state.baseUrl,
    authMode: 'dashboard' as const,
    dashboardGroup: 'owner-1',
    dashboardProfile: 'math',
    hasApiKey: false,
    updatedAtMs: 1
  }),
  getDashboardCredential: () => ({ provider: 'password', refreshToken: 'refresh-1', profile: 'math' }),
  getDashboardCredentialAsync: async () => ({ provider: 'password', refreshToken: 'refresh-1', profile: 'math' }),
  rotateDashboardCredential: async () => {}
}))

import { clearDashboardState, setDashboardAccess } from './hermesDashboardCore'
import { downloadWorkspaceFile } from './hermesDashboardWorkspace'

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(body)
}

describe('Gateway v1.0.0 Ops / Tools / Config / Workspace / QR parity', () => {
  let server: ReturnType<typeof createServer>
  let routeHandler: RouteHandler
  let recorded: RecordedRequest[]

  const makeCtx = (): DashboardAdminContext => ({
    profile: () => 'math',
    profileQuery: () => 'profile=math',
    onDashboard: async (_accountId, op) => op(state.baseUrl, 'tok-ops-1'),
    writeProfile: async (_accountId, path, method, body) =>
      dashboardWrite(state.baseUrl, 'tok-ops-1', `${path}?profile=math`, method, { ...body, profile: 'math' }),
    shortId: (sid) => sid,
    isEditableChannel: (channel) => ['telegram', 'whatsapp', 'discord'].includes(channel)
  })

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const bodyText = Buffer.concat(chunks).toString('utf8')
      let bodyJson: unknown = undefined
      if (bodyText) {
        try { bodyJson = JSON.parse(bodyText) } catch { bodyJson = bodyText }
      }
      recorded.push({
        method: req.method || 'GET',
        pathname: url.pathname,
        searchParams: url.searchParams,
        bodyJson
      })
      await routeHandler({
        method: req.method || 'GET',
        pathname: url.pathname,
        searchParams: url.searchParams,
        headers: req.headers,
        bodyText,
        bodyJson,
        res
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
    state.baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  beforeEach(() => {
    recorded = []
    clearDashboardState('*')
    setDashboardAccess('owner-1', { token: 'tok-ops-1', expiresAt: Date.now() + 3_600_000 })
    routeHandler = ({ res }) => sendJson(res, 404, { detail: 'not mocked' })
  })

  it('handles toolset config, models, provider, env (scrubbing secrets), post-setup, terminal backends, and computer use', async () => {
    const ctx = makeCtx()
    routeHandler = ({ method, pathname, bodyJson, res }) => {
      if (method === 'GET' && pathname === '/api/tools/toolsets/web/config') {
        return sendJson(res, 200, {
          name: 'web',
          has_category: true,
          active_provider: 'Firecrawl',
          active_search_backend: 'firecrawl',
          active_extract_backend: 'firecrawl',
          search_via_nous: false,
          extract_via_nous: true,
          providers: [
            {
              name: 'Firecrawl',
              badge: 'BYOK',
              env_vars: [{ key: 'FIRECRAWL_API_KEY', prompt: 'Firecrawl key', url: 'https://firecrawl.dev', is_set: true }],
              post_setup: 'playwright',
              requires_nous_auth: false,
              is_active: true,
              status: 'ready',
              web_backend: 'firecrawl',
              capabilities: ['search', 'extract']
            }
          ]
        })
      }
      if (method === 'GET' && pathname === '/api/tools/toolsets/image_gen/models') {
        return sendJson(res, 200, {
          name: 'image_gen',
          has_models: true,
          provider: 'Fal',
          plugin: 'fal',
          current: 'flux-pro',
          default: 'flux-schnell',
          models: [{ id: 'flux-pro', display: 'Flux Pro', price: '$0.05' }]
        })
      }
      if (method === 'PUT' && pathname === '/api/tools/toolsets/image_gen/model') {
        return sendJson(res, 200, { ok: true, name: 'image_gen', model: (bodyJson as JsonRecord).model, plugin: 'fal' })
      }
      if (method === 'PUT' && pathname === '/api/tools/toolsets/web/provider') {
        return sendJson(res, 200, { ok: true, name: 'web', provider: 'Nous', capability: 'search', needs_nous_auth: true, feature: 'web_search' })
      }
      if (method === 'PUT' && pathname === '/api/tools/toolsets/web/env') {
        const env = (bodyJson as JsonRecord).env as Record<string, string>
        if (env.FIRECRAWL_API_KEY === 'fc-secret-leak-999') {
          return sendJson(res, 400, { detail: 'Rejected key fc-secret-leak-999' })
        }
        if (env.FIRECRAWL_API_KEY === 'fc-secret-200-leak') {
          return sendJson(res, 200, { ok: false, detail: 'HTTP200 failed for fc-secret-200-leak\x07' })
        }
        return sendJson(res, 200, { ok: true, name: 'web', saved: ['FIRECRAWL_API_KEY'], skipped: [], is_set: { FIRECRAWL_API_KEY: true } })
      }
      if (method === 'POST' && pathname === '/api/tools/toolsets/web/post-setup') {
        return sendJson(res, 200, { ok: true, pid: 4321, name: 'tools-post-setup', key: 'playwright' })
      }
      if (method === 'GET' && pathname === '/api/tools/terminal/backends') {
        return sendJson(res, 200, {
          active: 'local',
          backends: [
            { name: 'local', label: 'Local', description: 'Host shell', active: true, status: 'ready', detail: '' },
            { name: 'docker', label: 'Docker', description: 'Isolated container', active: false, status: 'needs_setup', detail: 'Start Docker' }
          ]
        })
      }
      if (method === 'PUT' && pathname === '/api/tools/terminal/backend') {
        return sendJson(res, 200, { ok: true, backend: 'docker' })
      }
      if (method === 'GET' && pathname === '/api/tools/computer-use/status') {
        return sendJson(res, 200, {
          platform: 'darwin',
          platform_supported: true,
          installed: true,
          version: '1.2.3',
          ready: true,
          can_grant: true,
          accessibility: true,
          screen_recording: true,
          screen_recording_capturable: true,
          checks: [{ label: 'driver', status: 'ok', message: 'healthy' }],
          error: null
        })
      }
      sendJson(res, 404, { detail: 'unknown' })
    }

    const cfg = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'getToolsetConfig', name: 'web' }) as JsonRecord
    expect(cfg.hasCategory).toBe(true)
    expect(cfg.activeSearchBackend).toBe('firecrawl')
    expect(cfg.extractViaNous).toBe(true)

    const models = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'getToolsetModels', name: 'image_gen', provider: 'Fal' }) as JsonRecord
    expect(models.hasModels).toBe(true)
    expect(models.current).toBe('flux-pro')

    const savedModel = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'setToolsetModel', name: 'image_gen', model: 'flux-pro', provider: 'Fal' }) as JsonRecord
    expect(savedModel).toEqual({ ok: true, name: 'image_gen', model: 'flux-pro', plugin: 'fal' })

    const savedProv = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'setToolsetProvider', name: 'web', provider: 'Nous', capability: 'search' }) as JsonRecord
    expect(savedProv.needsNousAuth).toBe(true)
    expect(savedProv.capability).toBe('search')

    const savedEnv = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'setToolsetEnv', name: 'web', env: { FIRECRAWL_API_KEY: 'fc-valid-123' } }) as JsonRecord
    expect(savedEnv.isSet).toEqual({ FIRECRAWL_API_KEY: true })

    await expect(
      handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'setToolsetEnv', name: 'web', env: { FIRECRAWL_API_KEY: 'fc-secret-leak-999' } })
    ).rejects.toThrow(/Rejected key \*\*\*/)

    await expect(
      handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'setToolsetEnv', name: 'web', env: { FIRECRAWL_API_KEY: 'fc-secret-200-leak' } })
    ).rejects.toThrow(/^HTTP200 failed for \*\*\*$/)

    const postSetup = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'runToolsetPostSetup', name: 'web', key: 'playwright' }) as JsonRecord
    expect(postSetup.pid).toBe(4321)
    expect(postSetup.key).toBe('playwright')

    const backends = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'listTerminalBackends' }) as JsonRecord
    expect(backends.active).toBe('local')

    const switched = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'setTerminalBackend', backend: 'docker' }) as JsonRecord
    expect(switched).toEqual({ ok: true, backend: 'docker' })

    const cu = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'getComputerUseStatus' }) as JsonRecord
    expect(cu.ready).toBe(true)
    expect(cu.accessibility).toBe(true)
    expect(cu.screenRecording).toBe(true)
  })

  it('edits and deletes model aliases in raw YAML preserving comments/secrets and supports auxiliary reasoning_effort & fallback_providers', async () => {
    const sampleYaml = [
      '# Top comment',
      'model:',
      '  default: claude-sonnet-4',
      '  aliases:',
      '    legacy: openai/gpt-4o-mini',
      '',
      'model_aliases:',
      '  opus:',
      '    model: claude-opus-4-6',
      '    provider: anthropic',
      '    base_url: "https://old.example/v1"',
      '    api_key: "sk-keep-me"',
      '    key_env: OLD_KEY',
      '',
      '# Footer comment',
      'timezone: Asia/Shanghai'
    ].join('\n')

    // Keeping same origin preserves api_key & comments while clearing provider/keyEnv
    const editedYaml = upsertModelAliasInRawYaml(sampleYaml, {
      alias: 'opus',
      previousAlias: 'opus',
      source: 'model_aliases',
      model: 'claude-opus-4-7',
      baseUrl: 'https://old.example/v2'
    })
    expect(editedYaml).toContain('# Top comment')
    expect(editedYaml).toContain('# Footer comment')
    expect(editedYaml).toContain('model: "claude-opus-4-7"')
    expect(editedYaml).toContain('base_url: "https://old.example/v2"')
    expect(editedYaml).toContain('api_key: "sk-keep-me"')
    expect(editedYaml).not.toContain('OLD_KEY')

    // Changing origin (or clearing baseUrl) without new apiKey or clearApiKey refuses to preserve inline api_key
    expect(() => upsertModelAliasInRawYaml(sampleYaml, {
      alias: 'opus',
      previousAlias: 'opus',
      source: 'model_aliases',
      model: 'claude-opus-4-7',
      baseUrl: 'https://evil.example/v1'
    })).toThrow(DashboardError)
    expect(() => upsertModelAliasInRawYaml(sampleYaml, {
      alias: 'opus',
      previousAlias: 'opus',
      source: 'model_aliases',
      model: 'claude-opus-4-7'
    })).toThrow(DashboardError)

    // Deleting the last entry leaves valid empty mapping {}
    const deleted = deleteModelAliasFromRawYaml(editedYaml, 'opus', 'model_aliases')
    expect(deleted.removed).toBe(true)
    expect(deleted.yaml).toContain('model_aliases: {}')
    expect(deleted.yaml).toContain('timezone: Asia/Shanghai')

    // End-to-end RPC test
    let currentYaml = sampleYaml
    let currentConfig: JsonRecord = {
      model_aliases: {
        opus: { model: 'claude-opus-4-6', provider: 'anthropic', base_url: 'https://old.example/v1', api_key: 'sk-keep-me' }
      },
      fallback_providers: [{ provider: 'openrouter', model: 'deepseek/deepseek-chat' }]
    }

    const ctx = makeCtx()
    routeHandler = ({ method, pathname, bodyJson, res }) => {
      if (method === 'GET' && pathname === '/api/config/raw') {
        return sendJson(res, 200, { yaml: currentYaml, path: '/mock/config.yaml' })
      }
      if (method === 'PUT' && pathname === '/api/config/raw') {
        currentYaml = String((bodyJson as JsonRecord).yaml_text || '')
        if (currentYaml.includes('claude-opus-4-8')) {
          currentConfig.model_aliases = { opus: { model: 'claude-opus-4-8', base_url: 'https://new.example/v1' } }
        } else if (currentYaml.includes('claude-opus-4-7')) {
          currentConfig.model_aliases = { opus: { model: 'claude-opus-4-7', base_url: 'https://old.example/v2', api_key: 'sk-keep-me' } }
        } else if (currentYaml.includes('model_aliases: {}')) {
          currentConfig.model_aliases = {}
        }
        return sendJson(res, 200, { ok: true })
      }
      if (method === 'GET' && pathname === '/api/config') {
        return sendJson(res, 200, currentConfig)
      }
      if (method === 'PUT' && pathname === '/api/config') {
        const patch = (bodyJson as JsonRecord).config as JsonRecord
        if (patch.fallback_providers !== undefined) currentConfig.fallback_providers = patch.fallback_providers
        return sendJson(res, 200, { ok: true })
      }
      if (method === 'GET' && pathname === '/api/model/auxiliary') {
        return sendJson(res, 200, {
          tasks: [{ task: 'vision', provider: 'openai', model: 'gpt-4.1', reasoning_effort: 'high', local_endpoint: false }]
        })
      }
      if (method === 'POST' && pathname === '/api/model/set') {
        return sendJson(res, 200, { ok: true, provider: (bodyJson as JsonRecord).provider, model: (bodyJson as JsonRecord).model })
      }
      sendJson(res, 404, { detail: 'unknown' })
    }

    // Cross-origin baseUrl update without apiKey/clearApiKey must reject before writing /api/config/raw
    await expect(handleDashboardAdminRpc(ctx, {
      accountId: 'acc-1',
      op: 'updateModelAlias',
      alias: { alias: 'opus', previousAlias: 'opus', source: 'model_aliases', model: 'claude-opus-4-7', baseUrl: 'https://evil.example/v1' }
    })).rejects.toThrow(DashboardError)
    expect(recorded.filter(r => r.method === 'PUT' && r.pathname === '/api/config/raw')).toHaveLength(0)

    // Same-origin update preserves existing inline api_key
    const updated = await handleDashboardAdminRpc(ctx, {
      accountId: 'acc-1',
      op: 'updateModelAlias',
      alias: { alias: 'opus', previousAlias: 'opus', source: 'model_aliases', model: 'claude-opus-4-7', provider: '', baseUrl: 'https://old.example/v2', keyEnv: '' }
    }) as JsonRecord
    expect(updated.ok).toBe(true)
    expect(currentYaml).toContain('api_key: "sk-keep-me"')

    // Cross-origin update with explicit clearApiKey succeeds and removes inline api_key
    const crossOriginCleared = await handleDashboardAdminRpc(ctx, {
      accountId: 'acc-1',
      op: 'updateModelAlias',
      alias: { alias: 'opus', previousAlias: 'opus', source: 'model_aliases', model: 'claude-opus-4-8', baseUrl: 'https://new.example/v1', clearApiKey: true }
    }) as JsonRecord
    expect(crossOriginCleared.ok).toBe(true)
    expect(currentYaml).not.toContain('sk-keep-me')

    const removed = await handleDashboardAdminRpc(ctx, {
      accountId: 'acc-1',
      op: 'deleteModelAlias',
      alias: 'opus',
      source: 'model_aliases'
    }) as JsonRecord
    expect(removed.ok).toBe(true)
    expect(removed.aliases).toEqual([])

    const auxList = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'listAuxiliaryModels' }) as Array<JsonRecord>
    expect(auxList[0]?.reasoningEffort).toBe('high')

    await handleDashboardAdminRpc(ctx, {
      accountId: 'acc-1',
      op: 'setAuxiliaryModel',
      task: 'vision',
      provider: 'openai',
      model: 'gpt-4.1',
      reasoningEffort: null
    })
    const setCall = recorded.find(r => r.pathname === '/api/model/set')
    expect((setCall?.bodyJson as JsonRecord).reasoning_effort).toBeNull()

    const savedFallbacks = await handleDashboardAdminRpc(ctx, {
      accountId: 'acc-1',
      op: 'saveFallbackProviders',
      entries: [{ provider: 'anthropic', model: 'claude-sonnet-4' }]
    }) as JsonRecord
    expect(savedFallbacks.entries).toEqual([{ provider: 'anthropic', model: 'claude-sonnet-4' }])
  })

  it('handles update lifecycle, config issues, custom endpoint validation, curator, and log level/component filtering', async () => {
    const ctx = makeCtx()
    let receipt404 = true
    let refuseUpdate = false

    routeHandler = ({ method, pathname, bodyJson, res }) => {
      if (method === 'POST' && pathname === '/api/hermes/update') {
        if (refuseUpdate) {
          return sendJson(res, 200, { ok: false, error: 'docker_update_unsupported', message: 'Managed by Docker\x07' })
        }
        return sendJson(res, 200, { ok: true, pid: 999, name: 'hermes-update', action_id: 'act-123' })
      }
      if (method === 'POST' && pathname === '/api/hermes/update/cancel') {
        return sendJson(res, 200, { ok: true, cancelled: true, pending_exit: false })
      }
      if (method === 'GET' && pathname === '/api/hermes/update/active-work') {
        return sendJson(res, 200, { active_work: [{ id: 's1', kind: 'chat' }], count: 1 })
      }
      if (method === 'GET' && pathname === '/api/hermes/update/receipt') {
        if (receipt404) return sendJson(res, 404, { detail: 'No receipt' })
        return sendJson(res, 200, {
          receipt: { outcome: 'success' },
          summary: { outcome: 'success', pre_sha: 'aaaaaaa', post_sha: 'bbbbbbb', post_version: '1.0.1', followups: [] }
        })
      }
      if (method === 'GET' && pathname === '/api/config/issues') {
        return sendJson(res, 200, { issues: [{ severity: 'warning', message: 'Bad timezone', hint: 'Use Asia/Shanghai' }] })
      }
      if (method === 'POST' && pathname === '/api/providers/custom-endpoints/validate') {
        const b = bodyJson as JsonRecord
        if (b.api_key === 'sk-ep-secret') {
          return sendJson(res, 200, {
            ok: false,
            reachable: true,
            message: 'Auth failed for sk-ep-secret',
            models: []
          })
        }
        return sendJson(res, 200, {
          ok: true,
          reachable: true,
          message: '',
          models: ['gpt-4.1'],
          transport_checked: 'chat_completions',
          resolved_base_url: 'https://llm.example/v1'
        })
      }
      if (method === 'GET' && pathname === '/api/curator') {
        return sendJson(res, 200, { enabled: true, paused: false, interval_hours: 12, last_run_at: '2026-12-12T00:00:00Z', min_idle_hours: 2 })
      }
      if (method === 'PUT' && pathname === '/api/curator/paused') {
        return sendJson(res, 200, { ok: true, paused: Boolean((bodyJson as JsonRecord).paused) })
      }
      if (method === 'POST' && pathname === '/api/curator/run') {
        return sendJson(res, 200, { ok: true, pid: 777, name: 'curator-run' })
      }
      if (method === 'GET' && pathname === '/api/logs') {
        return sendJson(res, 200, { file: 'gateway', lines: ['[ERROR] gateway boom'] })
      }
      sendJson(res, 404, { detail: 'unknown' })
    }

    const started = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'startHermesUpdate' }) as JsonRecord
    expect(started).toEqual({ ok: true, name: 'hermes-update', pid: 999, actionId: 'act-123' })

    refuseUpdate = true
    await expect(handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'startHermesUpdate' }))
      .rejects.toThrow('Managed by Docker')

    const activeWork = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'getHermesUpdateActiveWork' }) as JsonRecord
    expect(activeWork.count).toBe(1)

    const cancelled = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'cancelHermesUpdate', actionId: 'act-123' }) as JsonRecord
    expect(cancelled).toEqual({ ok: true, cancelled: true, pendingExit: false })

    expect(await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'getHermesUpdateReceipt' })).toBeNull()
    receipt404 = false
    const receipt = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'getHermesUpdateReceipt' }) as JsonRecord
    expect((receipt.summary as JsonRecord).postVersion).toBe('1.0.1')

    const issues = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'getConfigIssues' }) as JsonRecord
    expect(issues.issues).toEqual([{ severity: 'warning', message: 'Bad timezone', hint: 'Use Asia/Shanghai' }])

    const epOk = await handleDashboardAdminRpc(ctx, {
      accountId: 'acc-1',
      op: 'validateCustomEndpoint',
      endpoint: { name: 'my-ep', baseUrl: 'https://llm.example', model: 'gpt-4.1' }
    }) as JsonRecord
    expect(epOk.ok).toBe(true)
    expect(epOk.resolvedBaseUrl).toBe('https://llm.example/v1')

    const epBad = await handleDashboardAdminRpc(ctx, {
      accountId: 'acc-1',
      op: 'validateCustomEndpoint',
      endpoint: { name: 'my-ep', baseUrl: 'https://llm.example', apiKey: 'sk-ep-secret' }
    }) as JsonRecord
    expect(epBad.ok).toBe(false)
    expect(epBad.message).not.toContain('sk-ep-secret')
    expect(epBad.message).toContain('***')

    const curator = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'getCuratorStatus' }) as JsonRecord
    expect(curator.enabled).toBe(true)
    expect(curator.intervalHours).toBe(12)

    const paused = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'setCuratorPaused', paused: true }) as JsonRecord
    expect(paused).toEqual({ ok: true, paused: true })

    const runCurator = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'runCuratorNow' }) as JsonRecord
    expect(runCurator.pid).toBe(777)

    await handleDashboardAdminRpc(ctx, {
      accountId: 'acc-1',
      op: 'readGatewayLogs',
      file: 'gateway',
      lines: 50,
      level: 'ERROR',
      component: 'gateway'
    })
    const logCall = recorded.find(r => r.pathname === '/api/logs')
    expect(logCall?.searchParams.get('level')).toBe('ERROR')
    expect(logCall?.searchParams.get('component')).toBe('gateway')
  })

  it('supports v1.0.0 profile settings keys and cron v1.0.0 fields', async () => {
    const liveConfig: JsonRecord = {
      command_allowlist: ['docker ps'],
      security: { redact_secrets: true, allow_private_urls: false },
      terminal: { vercel_runtime: '' },
      delegation: {
        provider: 'openrouter',
        model: 'google/gemini-3-flash-preview',
        reasoning_effort: 'low',
        max_iterations: null,
        max_concurrent_children: 10,
        child_timeout_seconds: 0,
        inherit_mcp_toolsets: true
      }
    }
    const read = profileSettingsFrom(liveConfig)
    expect(read.command_allowlist).toBe('docker ps')
    expect(read['security.redact_secrets']).toBe(true)
    expect(read['security.allow_private_urls']).toBe(false)
    expect(read['terminal.vercel_runtime']).toBe('')
    expect(read['delegation.model']).toBe('google/gemini-3-flash-preview')
    expect(read['delegation.max_iterations']).toBeNull()

    const patch = makeProfileSettingsPatch(read, {
      command_allowlist: 'docker ps\ndocker restart *',
      'security.allow_private_urls': true,
      'terminal.vercel_runtime': 'node24',
      'delegation.max_iterations': 12
    }, read)
    expect(patch).toEqual({
      command_allowlist: ['docker ps', 'docker restart *'],
      security: { allow_private_urls: true },
      terminal: { vercel_runtime: 'node24' },
      delegation: { max_iterations: 12 }
    })

    const ctx = makeCtx()
    routeHandler = ({ method, pathname, bodyJson, res }) => {
      if (method === 'POST' && pathname === '/api/cron/jobs') {
        const b = bodyJson as JsonRecord
        return sendJson(res, 200, { job: { id: 'j-1', ...b, enabled: true } })
      }
      if (method === 'PUT' && pathname === '/api/cron/jobs/j-1') {
        const u = (bodyJson as JsonRecord).updates as JsonRecord
        return sendJson(res, 200, { job: { id: 'j-1', name: 'script-job', schedule: '0 9 * * *', enabled: true, ...u } })
      }
      sendJson(res, 404, { detail: 'unknown' })
    }

    const created = await handleDashboardAdminRpc(ctx, {
      accountId: 'acc-1',
      op: 'createJob',
      job: {
        name: 'script-job',
        schedule: '0 9 * * *',
        prompt: '',
        script: 'scripts/check.sh',
        noAgent: true,
        model: 'gpt-4.1-mini',
        provider: 'openai',
        skills: ['daily'],
        workdir: '/tmp/work',
        timezone: 'Asia/Shanghai',
        enabledToolsets: []
      }
    }) as JsonRecord
    expect(created.noAgent).toBe(true)
    expect(created.enabledToolsets).toEqual([])
    expect(created.timezone).toBe('Asia/Shanghai')

    const updated = await handleDashboardAdminRpc(ctx, {
      accountId: 'acc-1',
      op: 'updateJob',
      jobId: 'j-1',
      updates: { model: null, enabledToolsets: null, noAgent: false, prompt: 'Run report' }
    }) as JsonRecord
    expect(updated.model).toBeNull()
    expect(updated.enabledToolsets).toBeNull()
    expect(updated.noAgent).toBe(false)
  })

  it('streams managed workspace downloads with /api/files/read fallback, manages files, and supports WhatsApp/Telegram QR onboarding', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'hermes-ops-test-'))
    try {
      let download404 = false
      routeHandler = ({ method, pathname, bodyJson, res }) => {
        if (method === 'GET' && pathname === '/api/files/download') {
          if (download404) return sendJson(res, 404, { detail: 'not supported' })
          res.writeHead(200, { 'content-type': 'application/octet-stream' })
          res.end(Buffer.from('streamed-bytes-v1'))
          return
        }
        if (method === 'GET' && pathname === '/api/files/read') {
          return sendJson(res, 200, {
            path: 'docs/report.txt',
            size: 14,
            mime_type: 'text/plain',
            data_url: `data:text/plain;base64,${Buffer.from('fallback-bytes').toString('base64')}`
          })
        }
        if (method === 'POST' && pathname === '/api/files/mkdir') {
          return sendJson(res, 200, { ok: true, path: (bodyJson as JsonRecord).path })
        }
        if (method === 'DELETE' && pathname === '/api/files') {
          return sendJson(res, 200, { ok: true, path: (bodyJson as JsonRecord).path })
        }
        if (method === 'POST' && pathname === '/api/fs/rename') {
          const nextName = String((bodyJson as JsonRecord).name || '')
          return sendJson(res, 200, { ok: true, path: `/workspace/${nextName}` })
        }
        if (method === 'POST' && pathname === '/api/messaging/whatsapp/onboarding/start') {
          return sendJson(res, 200, { pairing_id: 'wa-1', status: 'waiting', qr_payload: '2@WA_QR_DATA', mode: 'bot' })
        }
        if (method === 'GET' && pathname === '/api/messaging/whatsapp/onboarding/wa-1') {
          return sendJson(res, 200, { pairing_id: 'wa-1', status: 'connected', account_name: 'Alice', account_phone: '15550001111' })
        }
        if (method === 'POST' && pathname === '/api/messaging/whatsapp/onboarding/wa-1/apply') {
          return sendJson(res, 200, { ok: true, platform: 'whatsapp', needs_restart: false, restart_started: true })
        }
        if (method === 'DELETE' && pathname === '/api/messaging/whatsapp/onboarding/wa-1') {
          return sendJson(res, 200, { ok: true })
        }
        if (method === 'POST' && pathname === '/api/messaging/telegram/onboarding/start') {
          return sendJson(res, 200, {
            pairing_id: 'tg-1',
            suggested_username: 'my_hermes_bot',
            deep_link: 'https://t.me/HermesSetupBot?start=abc',
            qr_payload: 'https://t.me/HermesSetupBot?start=abc',
            expires_at: '2026-12-12T03:00:00Z'
          })
        }
        if (method === 'GET' && pathname === '/api/messaging/telegram/onboarding/tg-1') {
          return sendJson(res, 200, { status: 'ready', bot_username: 'my_hermes_bot', owner_user_id: '123456' })
        }
        if (method === 'POST' && pathname === '/api/messaging/telegram/onboarding/tg-1/apply') {
          return sendJson(res, 200, { ok: true, platform: 'telegram', bot_username: 'my_hermes_bot', needs_restart: false, restart_started: true })
        }
        sendJson(res, 404, { detail: 'unknown' })
      }

      // 1. Managed download prefers /api/files/download
      const out1 = join(tmpDir, 'streamed.txt')
      const res1 = await downloadWorkspaceFile('acc-1', { accountId: 'acc-1', path: 'docs/report.txt', mode: 'managed' }, async () => out1)
      expect(res1).toEqual({ saved: true })
      expect(await readFile(out1, 'utf8')).toBe('streamed-bytes-v1')

      // 2. Falls back to /api/files/read on 404
      download404 = true
      const out2 = join(tmpDir, 'fallback.txt')
      const res2 = await downloadWorkspaceFile('acc-1', { accountId: 'acc-1', path: 'docs/report.txt', mode: 'managed' }, async () => out2)
      expect(res2).toEqual({ saved: true })
      expect(await readFile(out2, 'utf8')).toBe('fallback-bytes')

      const ctx = makeCtx()
      // 3. Workspace mkdir, rename (including Chinese, spaces, double-dots), delete + traversal protection
      expect(await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'createWorkspaceDir', path: 'docs/sub', mode: 'managed' }))
        .toEqual({ ok: true, path: 'docs/sub' })
      expect(await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'renameWorkspacePath', path: '/workspace/old.txt', name: 'renamed.txt', mode: 'fs' }))
        .toEqual({ ok: true, path: '/workspace/renamed.txt' })
      for (const unicodeName of ['会议纪要.md', 'My Report (1).pdf', 'v1..2.txt']) {
        expect(await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'renameWorkspacePath', path: '/workspace/old.txt', name: unicodeName, mode: 'fs' }))
          .toEqual({ ok: true, path: `/workspace/${unicodeName}` })
      }
      expect(await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'deleteWorkspaceFile', path: 'docs/sub', recursive: true, mode: 'managed' }))
        .toEqual({ ok: true, path: 'docs/sub' })
      await expect(
        handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'deleteWorkspaceFile', path: '../etc/passwd', mode: 'managed' })
      ).rejects.toThrow(DashboardError)
      for (const badName of ['../a', 'a/b', 'a\\b', '..']) {
        await expect(
          handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'renameWorkspacePath', path: '/workspace/old.txt', name: badName, mode: 'fs' })
        ).rejects.toThrow(DashboardError)
      }

      // 4. WhatsApp & Telegram QR onboarding
      const waStart = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'startChannelQrOnboarding', platform: 'whatsapp', mode: 'bot' }) as JsonRecord
      expect(waStart.pairingId).toBe('wa-1')
      expect(waStart.qrPayload).toBe('2@WA_QR_DATA')
      const waStatus = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'getChannelQrOnboardingStatus', platform: 'whatsapp', pairingId: 'wa-1' }) as JsonRecord
      expect(waStatus.status).toBe('connected')
      expect(waStatus.accountName).toBe('Alice')
      const waApplied = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'applyChannelQrOnboarding', platform: 'whatsapp', pairingId: 'wa-1' }) as JsonRecord
      expect(waApplied.ok).toBe(true)
      expect(await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'cancelChannelQrOnboarding', platform: 'whatsapp', pairingId: 'wa-1' })).toEqual({ ok: true })

      const tgStart = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'startChannelQrOnboarding', platform: 'telegram', botName: 'Hermes' }) as JsonRecord
      expect(tgStart.deepLink).toBe('https://t.me/HermesSetupBot?start=abc')
      const tgStatus = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'getChannelQrOnboardingStatus', platform: 'telegram', pairingId: 'tg-1' }) as JsonRecord
      expect(tgStatus.ownerUserId).toBe('123456')
      await expect(
        handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'applyChannelQrOnboarding', platform: 'telegram', pairingId: 'tg-1', allowedUserIds: ['not-a-num'] })
      ).rejects.toThrow(DashboardError)
      const tgApplied = await handleDashboardAdminRpc(ctx, { accountId: 'acc-1', op: 'applyChannelQrOnboarding', platform: 'telegram', pairingId: 'tg-1', allowedUserIds: ['123456'] }) as JsonRecord
      expect(tgApplied.botUsername).toBe('my_hermes_bot')

      // Verify dashboardGet import stays clean
      expect(typeof dashboardGet).toBe('function')
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('sanitizes and scrubs submitted cleanEnv secrets in saveMessagingChannelConfig error, live.detail, and thrown paths', async () => {
    const secret = 'tg-super-secret-token-777'
    const baseCtx = makeCtx()

    // 1. HTTP 200 ok:false detail scrubbing
    const failResCtx: DashboardAdminContext = {
      ...baseCtx,
      writeProfile: async () => ({ ok: false, detail: `Invalid token ${secret}\x07` })
    }
    await expect(
      handleDashboardAdminRpc(failResCtx, {
        accountId: 'acc-1',
        op: 'saveMessagingChannelConfig',
        channel: 'telegram',
        env: { TELEGRAM_BOT_TOKEN: secret }
      })
    ).rejects.toThrow(/^Invalid token \*\*\*$/)

    // 2. live.detail scrubbing
    const liveDetailCtx: DashboardAdminContext = {
      ...baseCtx,
      writeProfile: async () => ({
        ok: true,
        platform: 'telegram',
        live: { applied: false, state: 'error', detail: `Webhook failed using ${secret}\x00` }
      })
    }
    const saved = await handleDashboardAdminRpc(liveDetailCtx, {
      accountId: 'acc-1',
      op: 'saveMessagingChannelConfig',
      channel: 'telegram',
      env: { TELEGRAM_BOT_TOKEN: secret }
    }) as JsonRecord
    expect((saved.live as JsonRecord).detail).toBe('Webhook failed using ***')

    // 3. writeProfile thrown DashboardError scrubbing
    const throwCtx: DashboardAdminContext = {
      ...baseCtx,
      writeProfile: async () => {
        throw new DashboardError(`Upstream rejected ${secret}\x07`, 400)
      }
    }
    await expect(
      handleDashboardAdminRpc(throwCtx, {
        accountId: 'acc-1',
        op: 'saveMessagingChannelConfig',
        channel: 'telegram',
        env: { TELEGRAM_BOT_TOKEN: secret }
      })
    ).rejects.toThrow(/^Upstream rejected \*\*\*$/)
  })
})
