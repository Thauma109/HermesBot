import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HERMES_CHANNELS } from '@shared/ipc'
import { clearDashboardState, setDashboardAccess } from './hermesDashboardCore'
import { registerHermesIpc } from './hermesIpc'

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
  revision: Symbol('rev-v1'),
  ownerRevision: Symbol('owner-rev-v1'),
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
  dialog: {
    showSaveDialog: vi.fn()
  },
  app: { getPath: () => tmpdir() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString()
  },
  shell: {
    openExternal: vi.fn(async () => undefined)
  }
}))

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
      baseUrl: state.baseUrl,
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
    baseUrl: state.baseUrl,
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
  normalizeHermesBaseUrl: (url: string) => url,
  readLocalHermesEnv: () => ({ baseUrl: 'http://127.0.0.1:8642', hasApiKey: false }),
  sameHermesOrigin: () => false,
  saveHermesAccount: async () => {},
  updateHermesAccountModel: async () => ({ accountId: 'acc-1', baseUrl: state.baseUrl, model: 'm' }),
  updateDashboardProfileBinding: async () => {},
  boundDashboardNames: () => [],
  deleteDashboardGateway: async () => ({ owner: 'owner-1', accounts: [] })
}))

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(body)
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

describe('Gateway v1.0.0 REST configuration & management alignment', () => {
  let server: ReturnType<typeof createServer>
  let routeHandler: RouteHandler = ({ res }) => sendJson(res, 404, { detail: 'unhandled route' })
  let recordedRequests: Array<{ method: string; pathname: string; search: string; bodyJson: unknown }> = []

  const rpc = async (req: unknown) => {
    const handler = state.handlers.get(HERMES_CHANNELS.rpc)
    if (!handler) throw new Error('RPC handler not registered')
    return handler({}, req)
  }

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const bodyText = await readBody(req)
      let bodyJson: unknown
      if (bodyText) {
        try {
          bodyJson = JSON.parse(bodyText)
        } catch {
          bodyJson = bodyText
        }
      }
      recordedRequests.push({
        method: req.method ?? 'GET',
        pathname: url.pathname,
        search: url.search,
        bodyJson
      })
      try {
        await routeHandler({
          method: req.method ?? 'GET',
          pathname: url.pathname,
          searchParams: url.searchParams,
          headers: req.headers,
          bodyText,
          bodyJson,
          res
        })
      } catch (error) {
        sendJson(res, 500, { detail: error instanceof Error ? error.message : String(error) })
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('failed to bind loopback server')
    state.baseUrl = `http://127.0.0.1:${address.port}`
    registerHermesIpc()
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  beforeEach(() => {
    recordedRequests = []
    clearDashboardState('acc-1', 'owner-1')
    setDashboardAccess('owner-1', { token: 'tok-v1', expiresAt: Date.now() + 3_600_000 })
  })

  afterEach(() => {
    routeHandler = ({ res }) => sendJson(res, 404, { detail: 'unhandled route' })
  })

  it('1. GET /api/env reads is_set in dict shape, preserves redacted metadata, and never leaks raw secrets', async () => {
    routeHandler = ({ method, pathname, res }) => {
      expect(method).toBe('GET')
      expect(pathname).toBe('/api/env')
      sendJson(res, 200, {
        OPENAI_API_KEY: {
          is_set: true,
          redacted_value: 'sk-…9a',
          description: 'OpenAI API key',
          category: 'llm',
          provider: 'openai',
          provider_label: 'OpenAI',
          channel_managed: false,
          custom: false,
          value: 'sk-live-secret-must-never-leak'
        },
        UNSET_KEY: {
          is_set: false,
          redacted_value: '',
          description: 'Unused key',
          category: 'tools',
          channel_managed: false,
          custom: false
        },
        MY_CUSTOM_TOKEN: {
          is_set: true,
          redacted_value: 'tok…zz',
          category: 'custom',
          channel_managed: false,
          custom: true
        },
        TELEGRAM_BOT_TOKEN: {
          is_set: true,
          channel_managed: true,
          custom: false
        }
      })
    }

    const res = await rpc({ accountId: 'acc-1', op: 'listProviderEnv' }) as { ok: boolean; data: unknown[] }
    expect(res.ok).toBe(true)
    expect(JSON.stringify(res)).not.toContain('sk-live-secret-must-never-leak')
    expect(res.data).toEqual([
      {
        key: 'OPENAI_API_KEY',
        configured: true,
        provider: 'openai',
        providerLabel: 'OpenAI',
        description: 'OpenAI API key',
        category: 'llm',
        redactedValue: 'sk-…9a',
        channelManaged: false,
        custom: false
      },
      {
        key: 'UNSET_KEY',
        configured: false,
        description: 'Unused key',
        category: 'tools',
        channelManaged: false,
        custom: false
      },
      {
        key: 'MY_CUSTOM_TOKEN',
        configured: true,
        category: 'custom',
        redactedValue: 'tok…zz',
        channelManaged: false,
        custom: true
      },
      {
        key: 'TELEGRAM_BOT_TOKEN',
        configured: true,
        channelManaged: true,
        custom: false
      }
    ])
  })

  it('2. PUT /api/cron/jobs/{id} maps paused/enabled strictly to updates.enabled and never sends paused', async () => {
    const receivedUpdates: Array<Record<string, unknown>> = []
    routeHandler = ({ method, pathname, bodyJson, res }) => {
      expect(method).toBe('PUT')
      expect(pathname).toBe('/api/cron/jobs/job-42')
      const updates = (bodyJson as { updates: Record<string, unknown> }).updates
      receivedUpdates.push(updates)
      expect(Object.prototype.hasOwnProperty.call(updates, 'paused')).toBe(false)
      sendJson(res, 200, {
        job: {
          id: 'job-42',
          name: 'Morning Brief',
          schedule: '0 9 * * *',
          enabled: updates.enabled !== false,
          state: updates.enabled === false ? 'paused' : 'scheduled'
        }
      })
    }

    await expect(rpc({ accountId: 'acc-1', op: 'updateJob', jobId: 'job-42', updates: { paused: true } }))
      .resolves.toMatchObject({ ok: true, data: { id: 'job-42', paused: true, enabled: false } })
    await expect(rpc({ accountId: 'acc-1', op: 'updateJob', jobId: 'job-42', updates: { paused: false } }))
      .resolves.toMatchObject({ ok: true, data: { id: 'job-42', paused: false, enabled: true } })
    await expect(rpc({ accountId: 'acc-1', op: 'updateJob', jobId: 'job-42', updates: { enabled: false } }))
      .resolves.toMatchObject({ ok: true, data: { id: 'job-42', paused: true, enabled: false } })

    expect(receivedUpdates).toEqual([
      { enabled: false },
      { enabled: true },
      { enabled: false }
    ])
  })

  it('3. Custom endpoints map is_current/context_length/models/preview and support clearApiKey & contextLength null/number/omitted', async () => {
    const savedBodies: Array<Record<string, unknown>> = []
    routeHandler = ({ method, pathname, bodyJson, res }) => {
      if (method === 'GET' && pathname === '/api/providers/custom-endpoints') {
        return sendJson(res, 200, {
          endpoints: [
            {
              id: 'local-vllm',
              name: 'Local vLLM',
              base_url: 'https://vllm.local/v1',
              model: 'qwen-32b',
              models: ['qwen-32b', 'qwen-72b'],
              api_mode: 'chat_completions',
              context_length: 65536,
              discover_models: false,
              has_api_key: true,
              api_key_preview: '${LOCAL_VLLM_API_KEY}',
              is_current: true,
              source: 'providers'
            }
          ]
        })
      }
      if (method === 'POST' && pathname === '/api/providers/custom-endpoints') {
        savedBodies.push(bodyJson as Record<string, unknown>)
        return sendJson(res, 200, { ok: true })
      }
      return sendJson(res, 404, { detail: 'not found' })
    }

    const listed = await rpc({ accountId: 'acc-1', op: 'listCustomEndpoints' })
    expect(listed).toEqual({
      ok: true,
      data: [{
        id: 'local-vllm',
        name: 'Local vLLM',
        baseUrl: 'https://vllm.local/v1',
        model: 'qwen-32b',
        models: ['qwen-32b', 'qwen-72b'],
        apiMode: 'chat_completions',
        contextLength: 65536,
        discoverModels: false,
        active: true,
        hasApiKey: true,
        apiKeyPreview: '${LOCAL_VLLM_API_KEY}',
        source: 'providers'
      }]
    })

    // Explicit clearApiKey: true -> sends api_key: "" (allowed even on origin change), contextLength: null -> sends context_length: null
    await expect(rpc({
      accountId: 'acc-1',
      op: 'saveCustomEndpoint',
      endpoint: {
        id: 'local-vllm',
        name: 'Local vLLM',
        baseUrl: 'https://new-host.local/v1',
        model: 'qwen-72b',
        clearApiKey: true,
        contextLength: null,
        discoverModels: true,
        models: ['qwen-72b']
      }
    })).resolves.toEqual({ ok: true, data: { ok: true } })

    // Explicit contextLength number, omitting apiKey/clearApiKey
    await expect(rpc({
      accountId: 'acc-1',
      op: 'saveCustomEndpoint',
      endpoint: {
        name: 'Gateway Proxy',
        baseUrl: 'https://proxy.example/v1',
        model: 'gpt-4o',
        contextLength: 131072,
        discoverModels: false,
        models: ['gpt-4o', 'gpt-4o-mini'],
        makeDefault: true
      }
    })).resolves.toEqual({ ok: true, data: { ok: true } })

    // Omitting contextLength leaves it out of payload
    await expect(rpc({
      accountId: 'acc-1',
      op: 'saveCustomEndpoint',
      endpoint: {
        name: 'Minimal',
        baseUrl: 'https://min.example/v1',
        model: 'm1'
      }
    })).resolves.toEqual({ ok: true, data: { ok: true } })

    expect(savedBodies[0]).toEqual({
      id: 'local-vllm',
      name: 'Local vLLM',
      base_url: 'https://new-host.local/v1',
      model: 'qwen-72b',
      api_key: '',
      context_length: null,
      discover_models: true,
      models: ['qwen-72b'],
      make_default: false
    })
    expect(savedBodies[1]).toEqual({
      name: 'Gateway Proxy',
      base_url: 'https://proxy.example/v1',
      model: 'gpt-4o',
      context_length: 131072,
      discover_models: false,
      models: ['gpt-4o', 'gpt-4o-mini'],
      make_default: true
    })
    expect(Object.prototype.hasOwnProperty.call(savedBodies[2]!, 'api_key')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(savedBodies[2]!, 'context_length')).toBe(false)

    // Invalid contextLength rejected by IPC validator
    await expect(rpc({
      accountId: 'acc-1',
      op: 'saveCustomEndpoint',
      endpoint: { name: 'Bad', baseUrl: 'https://x.test/v1', model: 'm1', contextLength: 0 }
    })).resolves.toMatchObject({ ok: false, status: 400 })
  })

  it('4. Memory provider defaults to full v1.0.0 config (without surface), parses real setup shape, supports explicit declared surface, and parses sync setup results[]', async () => {
    let seenSaveBody: unknown
    const seenSurfaces: Array<{ method: string; surface: string | null }> = []
    routeHandler = ({ method, pathname, searchParams, bodyJson, res }) => {
      if (method === 'GET' && pathname === '/api/memory/providers/honcho/config') {
        const surface = searchParams.get('surface')
        seenSurfaces.push({ method, surface })
        if (surface === 'declared') {
          return sendJson(res, 200, {
            name: 'honcho',
            label: 'Honcho',
            docs_url: 'https://docs.honcho.dev',
            fields: [
              { key: 'enabled', label: 'Enabled', kind: 'bool', value: 'true', is_set: true }
            ]
          })
        }
        return sendJson(res, 200, {
          name: 'honcho',
          label: 'Honcho',
          setup: {
            python_dependencies_declared: true,
            pip_dependencies: ['honcho-ai>=1.0'],
            external_dependencies: [{ name: 'honcho-cli', install: 'uv tool install honcho', check: 'honcho --version' }],
            required_env: ['HONCHO_API_KEY'],
            dependencies_installed: false
          },
          fields: [
            { key: 'enabled', label: 'Enabled', kind: 'boolean', value: true, is_set: true, required: true },
            {
              key: 'top_k',
              label: 'Top K',
              kind: 'integer',
              value: 8,
              is_set: true,
              minimum: 1,
              maximum: 50,
              step: 1,
              url: 'https://docs.honcho.dev/topk',
              when: { enabled: true }
            },
            {
              key: 'unsafe_link',
              label: 'Unsafe',
              kind: 'text',
              value: 'x',
              is_set: true,
              url: 'javascript:alert(1)'
            }
          ]
        })
      }
      if (method === 'PUT' && pathname === '/api/memory/providers/honcho/config') {
        seenSurfaces.push({ method, surface: searchParams.get('surface') })
        seenSaveBody = bodyJson
        return sendJson(res, 200, { ok: true, active: 'honcho' })
      }
      if (method === 'POST' && pathname === '/api/memory/providers/honcho/setup') {
        const fail = (bodyJson as { values?: { mode?: string } })?.values?.mode === 'fail'
        if (fail) {
          return sendJson(res, 200, {
            ok: false,
            provider: 'honcho',
            results: [
              {
                kind: 'external_install',
                name: 'honcho-cli',
                status: 'failed',
                command: 'uv tool install honcho --token super-secret-tok',
                returncode: 1,
                stdout: 'Downloading...',
                stderr: 'permission denied with super-secret-tok'
              }
            ],
            status: { name: 'honcho', available: false, status: 'unavailable' }
          })
        }
        return sendJson(res, 200, {
          ok: true,
          provider: 'honcho',
          results: [
            {
              kind: 'pip',
              name: 'honcho',
              status: 'installed',
              command: 'hermes pm install',
              returncode: 0,
              stdout: 'Installed honcho-ai 1.2.3',
              stderr: ''
            }
          ],
          status: { name: 'honcho', available: true, status: 'ready' }
        })
      }
      return sendJson(res, 404, { detail: 'not found' })
    }

    // Default call without surface returns full v1.0.0 schema + real setup object
    const cfg = await rpc({ accountId: 'acc-1', op: 'getMemoryProviderConfig', provider: 'honcho' })
    expect(cfg).toEqual({
      ok: true,
      data: {
        name: 'honcho',
        label: 'Honcho',
        setup: {
          supported: true,
          installed: false,
          packageName: 'honcho-ai>=1.0',
          detail: '外部依赖：honcho-cli (uv tool install honcho)'
        },
        fields: [
          {
            key: 'enabled',
            label: 'Enabled',
            kind: 'bool',
            value: 'true',
            isSet: true,
            required: true,
            options: []
          },
          {
            key: 'top_k',
            label: 'Top K',
            kind: 'number',
            value: '8',
            isSet: true,
            url: 'https://docs.honcho.dev/topk',
            when: { enabled: true },
            minimum: 1,
            maximum: 50,
            step: 1,
            options: []
          },
          {
            key: 'unsafe_link',
            label: 'Unsafe',
            kind: 'text',
            value: 'x',
            isSet: true,
            options: []
          }
        ]
      }
    })

    // Explicit surface='declared' still forwards query param and parses declared payload
    const declaredCfg = await rpc({
      accountId: 'acc-1',
      op: 'getMemoryProviderConfig',
      provider: 'honcho',
      surface: 'declared'
    })
    expect(declaredCfg).toEqual({
      ok: true,
      data: {
        name: 'honcho',
        label: 'Honcho',
        docsUrl: 'https://docs.honcho.dev/',
        fields: [
          {
            key: 'enabled',
            label: 'Enabled',
            kind: 'bool',
            value: 'true',
            isSet: true,
            options: []
          }
        ]
      }
    })

    // Mixed native value types are preserved (not dropped) and `active` is returned
    const saved = await rpc({
      accountId: 'acc-1',
      op: 'saveMemoryProviderConfig',
      provider: 'honcho',
      values: {
        enabled: true,
        top_k: 12,
        nullable_key: null,
        extra: { nested: [1, 'a'] },
        note: 'hello'
      }
    })
    expect(seenSaveBody).toEqual({
      values: {
        enabled: true,
        top_k: 12,
        nullable_key: null,
        extra: { nested: [1, 'a'] },
        note: 'hello'
      }
    })
    expect(saved).toEqual({
      ok: true,
      data: { ok: true, name: 'honcho', active: 'honcho' }
    })
    expect(seenSurfaces).toEqual([
      { method: 'GET', surface: null },
      { method: 'GET', surface: 'declared' },
      { method: 'PUT', surface: null }
    ])

    // Sync setup success
    const setupOk = await rpc({ accountId: 'acc-1', op: 'setupMemoryProvider', provider: 'honcho' }) as {
      ok: boolean
      data: { ok: boolean; provider: string; output: string; results: unknown[]; status: Record<string, unknown> }
    }
    expect(setupOk.ok).toBe(true)
    expect(setupOk.data.ok).toBe(true)
    expect(setupOk.data.provider).toBe('honcho')
    expect(setupOk.data.output).toContain('Installed honcho-ai 1.2.3')
    expect(setupOk.data.results).toHaveLength(1)
    expect(setupOk.data.status).toEqual({ name: 'honcho', available: true, status: 'ready' })

    // Sync setup failure surfaces stderr while scrubbing submitted secrets
    const setupFail = await rpc({
      accountId: 'acc-1',
      op: 'setupMemoryProvider',
      provider: 'honcho',
      values: { mode: 'fail', api_key: 'super-secret-tok' }
    }) as { ok: boolean; data: { ok: boolean; error: string; output: string } }
    expect(setupFail.ok).toBe(true)
    expect(setupFail.data.ok).toBe(false)
    expect(setupFail.data.error).toContain('permission denied')
    expect(setupFail.data.error).not.toContain('super-secret-tok')
    expect(setupFail.data.output).not.toContain('super-secret-tok')
  })

  it('5. Handles 410 MCP catalog deprecation gracefully and wires PUT /api/mcp/servers/{name}/tools', async () => {
    const seenToolBodies: unknown[] = []
    routeHandler = ({ method, pathname, bodyJson, res }) => {
      if (method === 'GET' && pathname === '/api/mcp/catalog') {
        return sendJson(res, 410, { detail: 'The MCP catalog was removed.' })
      }
      if (method === 'POST' && pathname === '/api/mcp/catalog/install') {
        return sendJson(res, 410, { detail: 'The MCP catalog was removed.' })
      }
      if (method === 'GET' && pathname === '/api/mcp/servers') {
        return sendJson(res, 200, {
          servers: [
            { name: 'locked', enabled: true, command: 'npx', args: ['-y', 'locked-mcp'], tools: { include: [] } },
            { name: 'github', enabled: true, url: 'https://mcp.github.example', tools: { include: ['read_file'] } },
            { name: 'open', enabled: true, command: 'node', tools: { exclude: [] } }
          ]
        })
      }
      if (method === 'PUT' && pathname === '/api/mcp/servers/github/tools') {
        seenToolBodies.push(bodyJson)
        const body = bodyJson as { include?: string[] | null; exclude?: string[] | null }
        const tools = body.include ? { include: body.include } : body.exclude ? { exclude: body.exclude } : null
        return sendJson(res, 200, { ok: true, name: 'github', tools })
      }
      return sendJson(res, 404, { detail: 'not found' })
    }

    await expect(rpc({ accountId: 'acc-1', op: 'listMcpCatalog' }))
      .resolves.toEqual({ ok: true, data: { entries: [], diagnostics: [] } })
    await expect(rpc({ accountId: 'acc-1', op: 'installMcpCatalogEntry', name: 'notion' }))
      .resolves.toMatchObject({ ok: false, status: 410, message: expect.stringContaining('下线') })

    // listGatewayMcp preserves empty allowlist tools: { include: [] }
    await expect(rpc({ accountId: 'acc-1', op: 'mcpServers' })).resolves.toEqual({
      ok: true,
      data: [
        { name: 'locked', enabled: true, command: 'npx', args: ['-y', 'locked-mcp'], tools: { include: [] } },
        { name: 'github', enabled: true, url: 'https://mcp.github.example', tools: { include: ['read_file'] } },
        { name: 'open', enabled: true, command: 'node' }
      ]
    })

    await expect(rpc({
      accountId: 'acc-1',
      op: 'updateMcpServerTools',
      name: 'github',
      include: ['read_file', 'search_issues', 'read_file'],
      exclude: null
    })).resolves.toEqual({
      ok: true,
      data: { ok: true, name: 'github', tools: { include: ['read_file', 'search_issues'] } }
    })

    await expect(rpc({
      accountId: 'acc-1',
      op: 'updateMcpServerTools',
      name: 'github',
      include: null,
      exclude: null
    })).resolves.toEqual({
      ok: true,
      data: { ok: true, name: 'github', tools: null }
    })

    expect(seenToolBodies).toEqual([
      { profile: 'math', include: ['read_file', 'search_issues'], exclude: null },
      { profile: 'math', include: null, exclude: null }
    ])

    // Validator rejects invalid tool list and API-key mode rejects with 501
    await expect(rpc({
      accountId: 'acc-1',
      op: 'updateMcpServerTools',
      name: '../bad',
      include: ['a']
    })).resolves.toMatchObject({ ok: false, status: 400 })
    await expect(rpc({
      accountId: 'acc-1',
      op: 'updateMcpServerTools',
      name: 'github',
      include: ['']
    })).resolves.toMatchObject({ ok: false, status: 400 })
    await expect(rpc({
      accountId: 'api-key-acc',
      op: 'updateMcpServerTools',
      name: 'github',
      include: ['a']
    })).resolves.toMatchObject({ ok: false, status: 501 })
  })

  it('6. Aligns P1 REST drifts: nous/handoff, MoA slot.enabled, update/check epoch at & ahead_of_release, messaging test/PUT, actions status', async () => {
    let seenMoaBody: unknown
    routeHandler = ({ method, pathname, searchParams, bodyJson, res }) => {
      if (method === 'GET' && pathname === '/api/providers/oauth/nous/handoff') {
        expect(searchParams.get('since')).toBe('2026-12-01T00:00:00Z')
        return sendJson(res, 200, {
          state: 'claimed',
          account_email: 'user@example.com',
          connectors_kind: 'moved',
          moved_toolkits: ['github', 'linear'],
          dropped_toolkits: ['slack'],
          probably_moved: false,
          error: null,
          retry_after: 0,
          updated_at: '2026-12-11T10:00:00+00:00',
          lines: ['Your apps moved to user@example.com: GitHub, Linear.', 'Reconnect in user@example.com: Slack.']
        })
      }
      if (method === 'PUT' && pathname === '/api/model/moa') {
        seenMoaBody = bodyJson
        return sendJson(res, 200, { ok: true, ...(bodyJson as Record<string, unknown>) })
      }
      if (method === 'GET' && pathname === '/api/hermes/update/check') {
        return sendJson(res, 200, {
          install_method: 'git',
          current_version: '1.0.0',
          behind: 2,
          update_available: true,
          can_apply: true,
          channel: 'stable',
          branch: 'main',
          source_version: '1.0.1',
          ahead_of_release: true,
          commits: [
            { sha: 'abc1234', summary: 'Fix WS', author: 'dev', at: 1733900000 }
          ]
        })
      }
      if (method === 'PUT' && pathname === '/api/messaging/platforms/telegram') {
        const env = (bodyJson as { env?: Record<string, string> })?.env
        if (env?.TELEGRAM_BOT_TOKEN === 'reject-ok-false') {
          return sendJson(res, 200, { ok: false, detail: 'invalid bot token' })
        }
        if (env?.TELEGRAM_BOT_TOKEN === 'reject-success-false') {
          return sendJson(res, 200, { success: false, message: 'persist failed' })
        }
        return sendJson(res, 200, {
          ok: true,
          platform: 'telegram',
          hot_served: true,
          live: { applied: true, state: 'connected' }
        })
      }
      if (method === 'POST' && pathname === '/api/messaging/platforms/telegram/test') {
        return sendJson(res, 200, {
          ok: true,
          state: 'connected',
          message: 'Telegram is connected, but no users are authorized yet — set TELEGRAM_ALLOWED_USERS.',
          auth_posture: 'deny_all'
        })
      }
      if (method === 'GET' && pathname === '/api/actions/hermes-update/status') {
        expect(searchParams.get('lines')).toBe('1500')
        expect(searchParams.get('action_id')).toBe('upd-99')
        return sendJson(res, 200, {
          name: 'hermes-update',
          running: true,
          exit_code: null,
          pid: 8821,
          lines: ['Waiting for active turns...'],
          action_id: 'upd-99',
          waiting_for_idle: true,
          can_cancel: true,
          cancelling: false,
          cancelled: false,
          wait_remaining_s: 45,
          active_work: [{ kind: 'turn', session_id: 's-1' }],
          receipt: {
            outcome: 'running',
            started_at: '2026-12-11T10:00:00Z',
            finished_at: null,
            action_id: 'upd-99',
            pre_sha: '111aaaa',
            post_sha: null,
            post_version: null,
            fleet_states: ['running'],
            followups: [{ step: 'restart', reason: 'pending' }],
            user_action: null
          }
        })
      }
      return sendJson(res, 404, { detail: 'not found' })
    }

    // 6a. nous/handoff
    const handoff = await rpc({
      accountId: 'acc-1',
      op: 'pollNousOAuthHandoff',
      since: '2026-12-01T00:00:00Z',
      waitSeconds: 0
    })
    expect(handoff).toEqual({
      ok: true,
      data: {
        state: 'claimed',
        updatedAt: '2026-12-11T10:00:00+00:00',
        accountEmail: 'user@example.com',
        connectorsKind: 'moved',
        movedToolkits: ['github', 'linear'],
        droppedToolkits: ['slack'],
        probablyMoved: false,
        error: null,
        retryAfter: 0,
        lines: ['Your apps moved to user@example.com: GitHub, Linear.', 'Reconnect in user@example.com: Slack.'],
        status: 'claimed',
        handoff: 'Your apps moved to user@example.com: GitHub, Linear. Reconnect in user@example.com: Slack.'
      }
    })

    // 6b. MoA slot.enabled & no base_url
    const moaSaved = await rpc({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: {
        defaultPreset: 'default',
        activePreset: 'default',
        presets: {
          default: {
            referenceModels: [
              { provider: 'openai', model: 'gpt-5', enabled: false },
              { provider: 'anthropic', model: 'claude-sonnet-4-5' }
            ],
            aggregator: { provider: 'openai', model: 'gpt-5' },
            enabled: true
          }
        }
      }
    })
    expect(moaSaved).toMatchObject({
      ok: true,
      data: {
        presets: {
          default: {
            referenceModels: [
              { provider: 'openai', model: 'gpt-5', enabled: false },
              { provider: 'anthropic', model: 'claude-sonnet-4-5', enabled: true }
            ]
          }
        }
      }
    })
    const sentPreset = (seenMoaBody as { presets: { default: { reference_models: Array<Record<string, unknown>> } } })
      .presets.default
    expect(sentPreset.reference_models[0]).toEqual({ provider: 'openai', model: 'gpt-5', enabled: false })
    expect(sentPreset.reference_models[1]).toEqual({ provider: 'anthropic', model: 'claude-sonnet-4-5', enabled: true })
    expect(Object.prototype.hasOwnProperty.call(sentPreset.reference_models[0]!, 'base_url')).toBe(false)

    // 6c. update/check epoch at -> ISO string & aheadOfRelease
    const updateRes = await rpc({ accountId: 'acc-1', op: 'checkHermesUpdate', force: true })
    expect(updateRes).toMatchObject({
      ok: true,
      data: {
        aheadOfRelease: true,
        commits: [
          {
            sha: 'abc1234',
            summary: 'Fix WS',
            author: 'dev',
            at: new Date(1733900000 * 1000).toISOString()
          }
        ]
      }
    })

    // 6d. Messaging PUT hot_served/live & POST test auth_posture
    await expect(rpc({
      accountId: 'acc-1',
      op: 'saveMessagingChannelConfig',
      channel: 'telegram',
      enabled: true,
      env: { TELEGRAM_BOT_TOKEN: 'bot-tok-1' }
    })).resolves.toEqual({
      ok: true,
      data: {
        ok: true,
        platform: 'telegram',
        hotServed: true,
        live: { applied: true, state: 'connected' }
      }
    })

    // { ok: false } / { success: false } must throw DashboardError instead of succeeding silently
    await expect(rpc({
      accountId: 'acc-1',
      op: 'saveMessagingChannelConfig',
      channel: 'telegram',
      enabled: true,
      env: { TELEGRAM_BOT_TOKEN: 'reject-ok-false' }
    })).resolves.toMatchObject({ ok: false, message: 'invalid bot token' })
    await expect(rpc({
      accountId: 'acc-1',
      op: 'saveMessagingChannelConfig',
      channel: 'telegram',
      enabled: true,
      env: { TELEGRAM_BOT_TOKEN: 'reject-success-false' }
    })).resolves.toMatchObject({ ok: false, message: 'persist failed' })

    await expect(rpc({
      accountId: 'acc-1',
      op: 'testMessagingChannel',
      channel: 'telegram'
    })).resolves.toEqual({
      ok: true,
      data: {
        ok: true,
        state: 'connected',
        message: 'Telegram is connected, but no users are authorized yet — set TELEGRAM_ALLOWED_USERS.',
        authPosture: 'deny_all'
      }
    })

    // 6e. Actions status with actionId, lines up to 2000, wait/cancel/receipt fields
    const actionStatus = await rpc({
      accountId: 'acc-1',
      op: 'getGatewayActionStatus',
      name: 'hermes-update',
      lines: 1500,
      actionId: 'upd-99'
    })
    expect(actionStatus).toEqual({
      ok: true,
      data: {
        name: 'hermes-update',
        running: true,
        exitCode: null,
        pid: 8821,
        lines: ['Waiting for active turns...'],
        actionId: 'upd-99',
        waitingForIdle: true,
        canCancel: true,
        cancelling: false,
        cancelled: false,
        waitRemainingSeconds: 45,
        activeWork: [{ kind: 'turn', session_id: 's-1' }],
        receipt: {
          outcome: 'running',
          startedAt: '2026-12-11T10:00:00Z',
          finishedAt: null,
          actionId: 'upd-99',
          preSha: '111aaaa',
          postSha: null,
          postVersion: null,
          fleetStates: ['running'],
          followups: [{ step: 'restart', reason: 'pending' }],
          userAction: null
        }
      }
    })

    // Lines > 2000 rejected by validator
    await expect(rpc({
      accountId: 'acc-1',
      op: 'getGatewayActionStatus',
      name: 'hermes-update',
      lines: 2001
    })).resolves.toMatchObject({ ok: false, status: 400 })
  })
})
