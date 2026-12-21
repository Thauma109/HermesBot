import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HERMES_CHANNELS, type HermesMainEvent } from '@shared/ipc'
import {
  bindDashboardProfiles,
  clearHermesAccount,
  credentialOwner,
  getHermesAccountRevision,
  saveHermesAccount
} from './hermesStore'
import {
  clearDashboardState,
  expiredAuthOwners,
  resetIdleDashboardTransports,
  setDashboardAccess,
  setDashboardAuthExpiredListener,
  verifyDashboardAccount,
  withStatusSocket
} from './hermesDashboardCore'
import { steerExternalTurn } from './hermesDashboardControl'
import { registerHermesIpc } from './hermesIpc'
import { streamOpenAICompatTurn } from './hermesClientStream'
import { DashboardSocket } from './hermesDashboard'
import { dashboardSessionReadState } from './hermesDashboardSessionData'
import { setDashboardSessionsChangedListener, watchDashboardSessionChanges } from './hermesDashboardSessionChanges'
import { clearProxyConfig, saveProxyConfig } from '../accountProxy'
import { closeProxyDispatcher } from '../proxyTransport'

const mock = vi.hoisted(() => ({
  path: '',
  throwDecryptError: false,
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  contents: { mainFrame: {}, isDestroyed: () => false, send: vi.fn() }
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: mock.contents }] },
  ipcMain: { handle: (name: string, fn: never) => mock.handlers.set(name, fn) },
  app: { getPath: () => mock.path },
  dialog: { showSaveDialog: async () => ({ canceled: true }) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`encrypted:${value}`),
    decryptString: (value: Buffer) => {
      if (mock.throwDecryptError) throw new Error('Error while decrypting the ciphertext')
      return value.toString().slice('encrypted:'.length)
    }
  }
}))

vi.mock('../proxyTransport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../proxyTransport')>()
  return {
    ...actual,
    closeProxyDispatcher: vi.fn(actual.closeProxyDispatcher)
  }
})

let server: Server
let wss: WebSocketServer
let baseUrl = ''
let currentToken = 'tok-1'
let failRefresh401 = false
let rejectWsWith401Once = false
let wsTicketHits = 0
let wsHandler: ((method: string, params: Record<string, unknown>, send: (reply: { result?: object; error?: { code: number; message?: string; data?: object } }) => void, ws: { send: (data: string) => void }) => void) | undefined
let sessionDetailHandler: ((sessionId: string) => { status: number; body: unknown }) | undefined
let sessionMutationSnapshotHandler: ((sessionId: string) => { status: number; body: unknown }) | undefined
let configHandler: ((profile: string | null) => { status: number; body: unknown } | undefined) | undefined

async function setupDashboardAccount(accountId: string, profile = 'default') {
  await saveHermesAccount({
    accountId,
    baseUrl,
    expectedRevision: getHermesAccountRevision(accountId),
    dashboardAuth: {
      provider: 'password',
      refreshToken: 'refresh-ok',
      profile
    },
    displayName: accountId
  })
  setDashboardAccess(accountId, { token: currentToken, expiresAt: Date.now() + 300_000 })
}

beforeAll(async () => {
  mock.path = await mkdtemp(join(tmpdir(), 'hermes-hardening-test-'))
  registerHermesIpc()

  server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let body: Record<string, unknown> = {}
    try {
      body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}
    } catch {
      body = {}
    }

    if (req.method === 'POST' && reqUrl.pathname === '/auth/native/refresh') {
      if (failRefresh401 || body.refresh_token === 'expired-refresh') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ detail: 'Refresh token invalid' }))
        return
      }
      currentToken = 'tok-refreshed'
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ access_token: currentToken, refresh_token: 'refresh-next', expires_at: Math.floor(Date.now() / 1000) + 3600 }))
      return
    }

    if (req.headers.authorization !== `Bearer ${currentToken}` && reqUrl.pathname !== '/api/auth/ws-ticket') {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ detail: 'Unauthorized' }))
      return
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/auth/ws-ticket') {
      wsTicketHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ticket: `ticket-${wsTicketHits}` }))
      return
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/auth/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ username: 'admin', role: 'admin' }))
      return
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/config') {
      const custom = configHandler?.(reqUrl.searchParams.get('profile'))
      if (custom) {
        res.writeHead(custom.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(custom.body))
        return
      }
      if (reqUrl.searchParams.get('profile') === 'alias-test') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ model_aliases: { fast: { model: 'chosen', provider: 'new-provider' } } }))
        return
      }
    }

    const snapshotMatch = /^\/api\/sessions\/([^/]+)\/mutation-snapshot$/.exec(reqUrl.pathname)
    if (req.method === 'GET' && snapshotMatch && sessionMutationSnapshotHandler) {
      const out = sessionMutationSnapshotHandler(decodeURIComponent(snapshotMatch[1]!))
      res.writeHead(out.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(out.body))
      return
    }

    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(reqUrl.pathname)
    if (req.method === 'GET' && sessionMatch && sessionDetailHandler) {
      const out = sessionDetailHandler(decodeURIComponent(sessionMatch[1]!))
      res.writeHead(out.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(out.body))
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ detail: 'Not found' }))
  })

  wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    if (rejectWsWith401Once) {
      rejectWsWith401Once = false
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req)
    })
  })

  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data)) as { id?: number; method?: string; params?: Record<string, unknown> }
      if (typeof frame.id !== 'number' || typeof frame.method !== 'string') return
      const id = frame.id
      const method = frame.method
      const params = frame.params ?? {}
      const send = (reply: { result?: object; error?: { code: number; message?: string; data?: object } }) => {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, ...reply }))
      }
      if (method === 'client.capabilities') {
        send({ result: { server_requests: true } })
        return
      }
      if (wsHandler) {
        wsHandler(method, params, send, ws)
        return
      }
      send({ result: {} })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  setDashboardAuthExpiredListener(undefined)
  setDashboardSessionsChangedListener(undefined)
  resetIdleDashboardTransports()
  wss.close()
  server.closeAllConnections?.()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await clearHermesAccount('*')
  await rm(mock.path, { recursive: true, force: true })
})

beforeEach(async () => {
  mock.throwDecryptError = false
  currentToken = 'tok-1'
  failRefresh401 = false
  rejectWsWith401Once = false
  wsHandler = undefined
  sessionDetailHandler = undefined
  sessionMutationSnapshotHandler = undefined
  configHandler = undefined
  expiredAuthOwners.clear()
  resetIdleDashboardTransports()
  await clearHermesAccount('*')
  vi.clearAllMocks()
})

const invokeRpc = (arg: unknown) => mock.handlers.get(HERMES_CHANNELS.rpc)!(undefined, arg)

describe('Connection, Send & Sync Hardening (main process)', () => {
  it('surfaces JSON-RPC method + sanitized detail on unknown errors and maps session_busy/unauthorized cleanly', async () => {
    const link = await DashboardSocket.connect(baseUrl, currentToken)
    try {
      wsHandler = (method, _params, send) => {
        if (method === 'config.set') {
          send({ error: { code: -32000, message: 'model invalid token=secret123 Bearer abc.def', data: { reason: 'bad_model_choice' } } })
        } else if (method === 'prompt.submit') {
          send({ error: { code: 409, message: 'busy', data: { reason: 'session_busy' } } })
        } else if (method === 'session.list') {
          send({ error: { code: 401, message: 'expired', data: { reason: 'unauthorized' } } })
        }
      }

      await expect(link.call('config.set', {})).rejects.toMatchObject({
        message: 'Hermes Dashboard 操作失败（config.set: model invalid token=*** Bearer ***）',
        code: 'bad_model_choice'
      })
      await expect(link.call('prompt.submit', {})).rejects.toMatchObject({
        status: 409,
        code: 'session-busy'
      })
      await expect(link.call('session.list', {})).rejects.toMatchObject({
        status: 401,
        code: 'unauthorized'
      })
    } finally {
      link.close()
    }
  })

  it('evicts zombie statusSocket on ws-timeout and closes idle transports cleanly', async () => {
    await setupDashboardAccount('acc-ws', 'default')

    wsHandler = (method, _params, send) => {
      if (method === 'session.active_list') {
        send({ result: { sessions: [] } })
      }
    }

    await expect(withStatusSocket('acc-ws', link => link.call('hang.method', {}, 30))).rejects.toMatchObject({
      status: 408,
      code: 'ws-timeout'
    })
    // Subsequent call after eviction opens a fresh socket and succeeds immediately
    await expect(withStatusSocket('acc-ws', link => link.call('session.active_list', {}, 2_000))).resolves.toEqual({ sessions: [] })
    resetIdleDashboardTransports()
  })

  it('propagates WS 401 upgrade error for refresh+retry and latches 401 refresh failure with sibling notification', async () => {
    await setupDashboardAccount('acc-sib-1', 'p1')
    const bound = await bindDashboardProfiles('acc-sib-1', getHermesAccountRevision('acc-sib-1'), ['p1', 'p2'])
    const siblingId = bound.get('p2')!
    expect(siblingId).toBeTruthy()
    setDashboardAccess('acc-sib-1', { token: currentToken, expiresAt: Date.now() + 300_000 })

    // First WS upgrade fails with HTTP 401 -> onDashboard refreshes & retries cleanly
    rejectWsWith401Once = true
    await expect(withStatusSocket('acc-sib-1', link => link.call('healthy.ping', {}, 2_000))).resolves.toEqual({})

    // Expire token + fail refresh with 401 -> latches owner and emits authExpired to siblings
    const expiredEvents: Array<Extract<HermesMainEvent, { type: 'authExpired' }>> = []
    setDashboardAuthExpiredListener((ev) => expiredEvents.push(ev))
    failRefresh401 = true
    setDashboardAccess('acc-sib-1', { token: currentToken, expiresAt: Date.now() - 1_000 })

    await expect(verifyDashboardAccount('acc-sib-1', true)).rejects.toMatchObject({ status: 401 })
    expect(expiredEvents).toHaveLength(1)
    expect(expiredEvents[0]!.accountIds).toEqual(expect.arrayContaining(['acc-sib-1', siblingId]))

    // Passive verify is blocked by latch without hitting server again
    await expect(verifyDashboardAccount(siblingId, true)).rejects.toMatchObject({ status: 401, code: 'auth-expired' })

    // Manual authStatus forceRefresh clears the latch once server refresh recovers and broadcasts login unlock
    failRefresh401 = false
    const invokeAuthStatus = mock.handlers.get(HERMES_CHANNELS.authStatus)!
    await expect(invokeAuthStatus(undefined, 'acc-sib-1', true)).resolves.toMatchObject({ signedIn: true })
    expect(mock.contents.send).toHaveBeenCalledWith(
      HERMES_CHANNELS.event,
      expect.objectContaining({
        type: 'login',
        accountId: 'acc-sib-1',
        signedIn: true,
        authMode: 'dashboard',
        affectedAccountIds: expect.arrayContaining(['acc-sib-1', siblingId])
      })
    )
  })

  it('guards shared proxy dispatcher refcount when only one account switches proxy', async () => {
    const sharedCfg = { mode: 'http' as const, host: '127.0.0.1', port: 18080 }
    await saveProxyConfig('proxy-acc-1', sharedCfg)
    await saveProxyConfig('proxy-acc-2', sharedCfg)
    vi.mocked(closeProxyDispatcher).mockClear()

    // Clearing proxy for acc-1 while acc-2 still shares it must NOT tear down the dispatcher
    await saveProxyConfig('proxy-acc-1', { mode: 'direct' })
    expect(closeProxyDispatcher).not.toHaveBeenCalled()

    // Clearing the last user DOES close the dispatcher
    await saveProxyConfig('proxy-acc-2', { mode: 'direct' })
    expect(closeProxyDispatcher).toHaveBeenCalledWith('http://127.0.0.1:18080')
    await clearProxyConfig('proxy-acc-1').catch(() => undefined)
    await clearProxyConfig('proxy-acc-2').catch(() => undefined)
  })

  it('does not submit a prompt when the login expires during session.resume', async () => {
    const accountId = 'acc-mount'
    await setupDashboardAccount(accountId, 'default')
    const owner = credentialOwner(accountId)
    const calls: string[] = []
    wsHandler = (method, _params, send) => {
      calls.push(method)
      if (method === 'session.resume') {
        expiredAuthOwners.set(owner, { revision: getHermesAccountRevision(owner), message: 'expired' })
        send({ result: { session_id: 'rt-1', stored_session_id: 'sess-1', running: false } })
      } else {
        send({ result: {} })
      }
    }
    await expect(invokeRpc({ accountId, op: 'sendMessage', sessionId: 'sess-1', text: 'hello' }))
      .resolves.toMatchObject({ ok: false, code: 'auth-expired' })
    expect(calls).toContain('session.resume')
    expect(calls).not.toContain('prompt.submit')
  })

  it('tags rejected config.set model/reasoning choices and preserves detail while surfacing steer-starting-wait', async () => {
    await setupDashboardAccount('acc-cfg', 'default')

    // 1. config.set rejection for model -> code: 'model-config-rejected'
    wsHandler = (method, _params, send) => {
      if (method === 'session.resume') {
        send({ result: { session_id: 'rt-1', stored_session_id: 'sess-1', running: false } })
      } else if (method === 'config.set') {
        send({ error: { code: -32000, message: 'unknown model foo-bar' } })
      }
    }
    const modelErr = await invokeRpc({
      accountId: 'acc-cfg',
      op: 'sendMessage',
      sessionId: 'sess-1',
      text: 'hello',
      dashboardModel: { id: 'foo-bar', provider: 'openai' }
    }) as { ok: boolean; code?: string; message?: string }
    expect(modelErr.ok).toBe(false)
    expect(modelErr.code).toBe('model-config-rejected')
    expect(modelErr.message).toContain('config.set')
    expect(modelErr.message).toContain('unknown model foo-bar')

    // 2. config.set rejection for reasoning -> code: 'reasoning-config-rejected'
    wsHandler = (method, params, send) => {
      if (method === 'session.resume') {
        send({ result: { session_id: 'rt-1', stored_session_id: 'sess-1', running: false } })
      } else if (method === 'config.set' && params.key === 'reasoning') {
        send({ result: { value: 'invalid' } })
      } else if (method === 'config.set') {
        send({ result: { model: 'gpt-4o', provider: 'openai' } })
      }
    }
    const reasonErr = await invokeRpc({
      accountId: 'acc-cfg',
      op: 'sendMessage',
      sessionId: 'sess-1',
      text: 'hello',
      dashboardReasoningEffort: 'high'
    }) as { ok: boolean; code?: string }
    expect(reasonErr.ok).toBe(false)
    expect(reasonErr.code).toBe('reasoning-config-rejected')

    // 2b. Transient rate_limited error on config.set must NOT map to model-config-rejected
    wsHandler = (method, _params, send) => {
      if (method === 'session.resume') {
        send({ result: { session_id: 'rt-1', stored_session_id: 'sess-1', running: false } })
      } else if (method === 'config.set') {
        send({ error: { code: 429, message: 'slow down', data: { reason: 'rate_limited' } } })
      }
    }
    const rateLimitErr = await invokeRpc({
      accountId: 'acc-cfg',
      op: 'sendMessage',
      sessionId: 'sess-1',
      text: 'hello',
      dashboardModel: { id: 'gpt-4o', provider: 'openai' }
    }) as { ok: boolean; status?: number; code?: string }
    expect(rateLimitErr.ok).toBe(false)
    expect(rateLimitErr.status).toBe(429)
    expect(rateLimitErr.code).toBe('rate_limited')

    // 3. External steer when session status is starting -> steer-starting-wait
    wsHandler = (method, _params, send) => {
      if (method === 'session.active_list') {
        send({ result: { sessions: [{ id: 'rt-1', session_key: 'sess-start', status: 'starting' }] } })
      }
    }
    await expect(steerExternalTurn('acc-cfg', 'sess-start', 'follow up')).rejects.toMatchObject({
      status: 409,
      code: 'steer-starting-wait'
    })
  })

  it('streams normal markdown images in OpenAI compat and finishes after tool_calls + follow-up text', async () => {
    const events: string[] = []
    const sse = [
      'data: {"choices":[{"delta":{"content":"Here is a chart: ![plot](https://example.com/a.png)\\n"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n'
    ].join('')

    const res = await streamOpenAICompatTurn({
      accountId: 'api-acc',
      baseUrl: 'https://example.com',
      userContent: 'hi',
      sessionKey: 'k1',
      controller: new AbortController(),
      callbacks: {
        onDelta: (d) => { if (!d.done && d.text) events.push(d.text) }
      },
      fetchImpl: async () => new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
    })

    expect(events.some(t => t.includes('![plot](https://example.com/a.png)'))).toBe(true)
    expect(res.text).toBe('Here is a chart: ![plot](https://example.com/a.png)\nDone.')
  })

  it('preserves detail.unread when last_read_at is null and emits global sessionsChanged on session_id: null', async () => {
    vi.useFakeTimers()
    try {
      await setupDashboardAccount('acc-sync', 'default')

      sessionDetailHandler = (sid) => ({
        status: 200,
        body: { id: sid, last_read_at: null, unread: true }
      })
      await expect(dashboardSessionReadState('acc-sync', 'sess-unread')).resolves.toEqual({
        lastReadAt: null,
        unread: true
      })

      const received: unknown[] = []
      setDashboardSessionsChangedListener(ev => received.push(ev))
      let frameCb: ((frame: { method?: string; params?: Record<string, unknown> }) => void) | undefined
      watchDashboardSessionChanges(
        {
          onFrame: (cb) => { frameCb = cb as never; return () => true },
          onClose: () => () => true
        },
        'grp-sync',
        () => ['acc-sync']
      )
      frameCb?.({ method: 'event', params: { type: 'sessions.changed', session_id: null } })
      vi.advanceTimersByTime(150)
      expect(received).toEqual([
        { type: 'sessionsChanged', accountId: 'grp-sync', accountIds: ['acc-sync'] }
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['missing receipt', true, {}, 'model-config-unconfirmed'],
    ['other model', true, { status: 'committed', model: 'old', provider: 'new-provider' }, 'model-config-rejected'],
    ['other provider', true, { model: 'chosen', provider: 'old-provider' }, 'model-config-rejected'],
    ['other session', true, { session_id: 'wrong', model: 'chosen', provider: 'new-provider' }, 'model-config-rejected'],
    ['other operation', true, { operation: 'reasoning', model: 'chosen', provider: 'new-provider' }, 'model-config-rejected'],
    ['legacy deferred', false, { key: 'model', scope: 'session', value: 'chosen', deferred: true }, 'model-config-unconfirmed'],
    ['legacy conflicting value', false, { key: 'model', scope: 'session', value: 'old' }, 'model-config-rejected'],
    ['legacy rejected', false, { status: 'rejected', key: 'model', scope: 'session', value: 'chosen' }, 'model-config-rejected'],
    ['legacy wrong scope', false, { key: 'model', scope: 'global', value: 'chosen' }, 'model-config-rejected'],
    ['legacy empty', false, { scope: 'session' }, 'model-config-unconfirmed']
  ] as const)('never submits a prompt after a model switch with %s', async (_label, canonical, result, code) => {
    await setupDashboardAccount('acc-check')
    const methods: string[] = []
    wsHandler = (method, _params, send) => {
      methods.push(method)
      if (method === 'session.resume') {
        send({ result: { session_id: 'runtime', stored_session_id: 'stored',
          ...(canonical ? { subscription_id: 'sub', revision: 2, execution_generation: 1 } : {}),
          info: { model: 'old', provider: 'old-provider' } } })
      } else if (method === 'session.mutate' || method === 'config.set') send({ result })
      else if (method === 'prompt.submit') send({ error: { code: 400, message: 'unexpected submission' } })
      else send({ result: {} })
    }
    const receipt = await invokeRpc({ accountId: 'acc-check', op: 'sendMessage', sessionId: 'stored', text: 'keep this',
      dashboardModel: { id: 'chosen', provider: 'new-provider' } })
    expect(methods).toContain(canonical ? 'session.mutate' : 'config.set')
    expect(methods).not.toContain('prompt.submit')
    expect(receipt).toMatchObject({ ok: false, code, message: expect.stringContaining('未发送') })
  })

  it.each([
    ['canonical receipt without status', 'chosen', 'new-provider', 'direct', true],
    ['official provider with a matching alias', 'fast', 'new-provider', 'direct', true],
    ['provider-qualified model', 'new-provider/chosen', 'new-provider', 'direct', true],
    ['provider-backed hermes-agent model', 'hermes-agent', 'new-provider', 'direct', true],
    ['unbound hermes-agent placeholder', 'hermes-agent', '', 'placeholder', false],
    ['missing model read back from same session', 'chosen', 'new-provider', 'read', true],
    ['missing provider returned by matching event', 'chosen', 'new-provider', 'early', true],
    ['conflicting current event', 'chosen', 'new-provider', 'conflict', false],
    ['wrong session in readback', 'chosen', 'new-provider', 'other', false],
    ['stale event cannot confirm an incomplete receipt', 'chosen', 'new-provider', 'stale', false],
    ['legacy provider-only switch without confirmation', 'chosen', 'new-provider', 'legacy', false],
    ['legacy provider-only switch with live confirmation', 'chosen', 'new-provider', 'legacy-info', true]
  ] as const)('verifies a session model change with %s', async (_label, model, provider, mode, confirmed) => {
    await setupDashboardAccount('acc-proof', 'alias-test')
    const legacy = mode.startsWith('legacy')
    const calls: string[] = []
    const route = { model: model === 'hermes-agent' ? model : 'chosen', provider: 'new-provider' }
    const receipt = { operation: 'model', session_id: 'stored', revision: 3, execution_generation: 2 }
    wsHandler = (method, params, send, ws) => {
      calls.push(method)
      if (method === 'session.resume') {
        send({ result: { session_id: 'runtime', stored_session_id: 'stored',
          ...(legacy ? {} : { subscription_id: 'sub', revision: 2, execution_generation: 1 }),
          info: { model: legacy ? model : 'old', provider: 'old-provider' } } })
      } else if (method === 'session.mutate' || method === 'config.set') {
        if (['early', 'conflict', 'stale', 'legacy-info'].includes(mode)) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
            type: 'session.info', session_id: 'runtime',
            payload: { ...route, revision: mode === 'stale' ? 1 : 3, execution_generation: 2,
              provider: mode === 'conflict' ? 'old-provider' : route.provider }
          } }))
        }
        if (legacy) send({ result: { key: 'model', scope: 'session', value: model } })
        else send({ result: { ...receipt, ...(['direct', 'conflict'].includes(mode) ? route : {}) } })
      } else if (method === 'session.info') {
        expect(params).toEqual({ profile: 'alias-test', session_id: 'stored' })
        send({ result: mode === 'read' || mode === 'other'
          ? { ...route, session_id: mode === 'other' ? 'other' : 'stored' } : {} })
      } else if (method === 'prompt.submit') {
        send({ result: { status: 'started', admission_id: 'adm', execution_generation: 2 } })
        setTimeout(() => ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          session_id: 'runtime', admission_id: 'adm', type: 'message.complete', payload: { text: 'ok' }
        } })), 5)
      } else send({ result: {} })
    }
    const result = await invokeRpc({ accountId: 'acc-proof', op: 'sendMessage', sessionId: 'stored', text: 'switch',
      dashboardModel: { id: model, provider } })
    expect(result).toMatchObject({ ok: confirmed })
    expect(calls.filter(method => method === 'prompt.submit')).toHaveLength(confirmed ? 1 : 0)
    if (mode === 'direct' || mode === 'early') expect(calls).not.toContain('session.info')
    if (mode === 'placeholder') expect(calls).not.toContain('session.mutate')
  })

  it.each(['canonical', 'legacy'] as const)('reapplies an explicit effort when changing models even if the old model already used it (%s)', async mode => {
    await setupDashboardAccount('acc-switch-depth')
    const writes: Record<string, unknown>[] = []
    const calls: string[] = []
    wsHandler = (method, params, send) => {
      calls.push(method)
      if (method === 'session.resume') {
        send({ result: { session_id: 'runtime', stored_session_id: 'stored',
          ...(mode === 'legacy' ? {} : { subscription_id: 'sub', revision: 1, execution_generation: 1 }),
          info: { model: 'old', provider: 'example', reasoning_effort: 'high' } } })
      } else if (method === 'session.mutate') {
        writes.push(params)
        send({ result: { operation: 'model', session_id: 'stored', revision: 2, execution_generation: 1,
          model: 'chosen', provider: 'example', reasoning_effort: 'low' } })
      } else if (method === 'config.set') {
        writes.push(params)
        send({ result: { key: params.key, scope: 'session', value: params.key === 'model' ? 'chosen' : 'low' } })
      } else if (method === 'prompt.submit') send({ error: { code: 400, message: 'unexpected submission' } })
      else send({ result: {} })
    }
    const receipt = await invokeRpc({ accountId: 'acc-switch-depth', op: 'sendMessage', sessionId: 'stored', text: 'keep this',
      dashboardModel: { id: 'chosen', provider: 'example' }, dashboardReasoningEffort: 'high' })
    expect(calls).not.toContain('prompt.submit')
    expect(receipt).toMatchObject({ ok: false, code: 'reasoning-config-rejected' })
    if (mode === 'legacy') expect(writes).toMatchObject([{ key: 'model' }, { key: 'reasoning', value: 'high' }])
    else expect(writes).toMatchObject([{ operation: 'model', payload: { model: 'chosen', reasoning: 'high' } }])
  })

  it.each([
    ['depth-only frame', 'event', { model: undefined, provider: undefined, reasoning_effort: 'low' }, 'reasoning-config-rejected'],
    ['provider-only frame', 'event', { model: undefined, provider: 'other' }, 'model-config-rejected'],
    ['matching depth frame', 'event', { model: undefined, provider: undefined, reasoning_effort: 'high' }, null],
    ['stale depth frame', 'event', { model: undefined, provider: undefined, revision: 1, reasoning_effort: 'low' }, null],
    ['saved config conflict', 'canonical', { status: 'committed', reasoning_config: { effort: 'low' } }, 'reasoning-config-rejected'],
    ['alternate field', 'canonical', { status: 'committed', reasoning_effort: 'low' }, 'reasoning-config-rejected'],
    ['conflicting value', 'canonical', { status: 'committed', value: 'low' }, 'reasoning-config-rejected'],
    ['disabled effort', 'canonical', { status: 'committed', reasoning_effort: false }, 'reasoning-config-rejected'],
    ['structured effort', 'canonical', { status: 'committed', reasoning: { effort: 'low' } }, 'reasoning-config-rejected'],
    ['conflicting echoes', 'canonical', { effort: 'high', reasoning: 'low' }, 'reasoning-config-rejected'],
    ['other session', 'canonical', { session_id: 'other', effort: 'high' }, 'reasoning-config-rejected'],
    ['other operation', 'canonical', { operation: 'model', effort: 'high' }, 'reasoning-config-rejected'],
    ['no confirmation', 'canonical', {}, 'reasoning-config-unconfirmed'],
    ['deferred flag', 'canonical', { deferred: true, effort: 'high' }, 'reasoning-config-unconfirmed'],
    ['needs confirmation', 'canonical', { confirm_required: true, effort: 'high' }, 'reasoning-config-rejected'],
    ['legacy deferred', 'legacy', { status: 'deferred', value: 'high' }, 'reasoning-config-unconfirmed'],
    ['legacy rejection', 'legacy', { ok: false, value: 'high' }, 'reasoning-config-rejected'],
    ['legacy wrong scope', 'legacy', { scope: 'global', value: 'high' }, 'reasoning-config-rejected'],
    ['legacy other stored session', 'legacy', { stored_session_id: 'other', value: 'high' }, 'reasoning-config-rejected'],
    ['legacy other key', 'legacy', { key: 'model', value: 'high' }, 'reasoning-config-rejected'],
    ['legacy fallback', 'fallback', { status: 'rejected', value: 'high' }, 'reasoning-config-rejected'],
    ['bundled conflict', 'bundled', { reasoning: 'high', reasoning_effort: 'low' }, 'reasoning-config-rejected'],
    ['bundled readback', 'read', { reasoning_effort: 'low' }, 'reasoning-config-rejected'],
    ['bundled live event', 'event', { reasoning_effort: 'low' }, 'reasoning-config-rejected'],
    ['current depth event', 'depth-event', { revision: 2, reasoning_effort: 'low' }, 'reasoning-config-rejected'],
    ['old depth event', 'depth-event', { revision: 1, reasoning_effort: 'low' }, null],
    ['different generation', 'depth-event', { revision: 2, execution_generation: 0, reasoning_effort: 'low' }, null],
    ['other stored session', 'depth-event', { revision: 2, stored_session_id: 'other', reasoning_effort: 'low' }, null],
    ['canonical without echo', 'canonical', { session_id: 'stored', operation: 'reasoning', status: 'committed' }, null],
    ['legacy successful value', 'legacy', { value: 'high' }, null],
    ['matching bundled readback', 'read', { reasoning_effort: 'high' }, null]
  ] as const)('checks reasoning before submitting a turn with %s', async (_label, mode, result, code) => {
    await setupDashboardAccount('acc-reasoning')
    const calls: string[] = []
    const bundled = ['bundled', 'event', 'read'].includes(mode)
    const route = { model: 'chosen', provider: 'example' }
    const revision = { revision: 2, execution_generation: 1 }
    wsHandler = (method, params, send, ws) => {
      calls.push(method)
      if (method === 'session.resume') {
        send({ result: { session_id: 'runtime', stored_session_id: 'stored',
          ...(mode === 'legacy' ? {} : { subscription_id: 'sub', revision: 1, execution_generation: 1 }),
          info: { model: 'old', provider: 'example', reasoning_effort: 'low' } } })
      } else if (method === 'session.mutate' && mode === 'fallback') {
        send({ error: { code: -32601, message: 'Method not found' } })
      } else if (method === 'session.mutate' && mode === 'depth-event') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'session.info', session_id: 'runtime', payload: { ...revision, ...result }
        } }))
        send({ result: { session_id: 'stored', operation: 'reasoning', ...revision, status: 'committed' } })
      } else if (method === 'session.mutate' && bundled) {
        expect(params.payload).toMatchObject({ ...route, reasoning: 'high' })
        if (mode === 'event') ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'session.info', session_id: 'runtime', payload: { ...revision, ...route, ...result }
        } }))
        // A later partial model frame cannot erase conflicting fields for this revision.
        if (mode === 'event') ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'session.info', session_id: 'runtime', payload: { ...revision, model: route.model }
        } }))
        send({ result: { session_id: 'stored', operation: 'model', ...revision,
          ...(mode === 'read' ? {} : route), ...(mode === 'bundled' ? result : {}) } })
      } else if (method === 'session.info') send({ result: { ...revision, ...route, ...result } })
      else if (method === 'session.mutate' || method === 'config.set') send({ result })
      else if (method === 'prompt.submit') {
        send({ result: { status: 'started', admission_id: 'adm', execution_generation: 1 } })
        setTimeout(() => ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          session_id: 'runtime', admission_id: 'adm', type: 'message.complete', payload: { text: 'ok' }
        } })), 5)
      } else send({ result: {} })
    }
    const receipt = await invokeRpc({ accountId: 'acc-reasoning', op: 'sendMessage', sessionId: 'stored', text: 'keep this',
      dashboardModel: bundled ? { id: 'chosen', provider: 'example' } : null, dashboardReasoningEffort: 'high' })
    expect(calls).toContain(mode === 'legacy' || mode === 'fallback' ? 'config.set' : 'session.mutate')
    expect(calls.filter(method => method === 'prompt.submit')).toHaveLength(code ? 0 : 1)
    expect(receipt).toMatchObject(code ? { ok: false, code } : { ok: true })
  })

  it('uses canonical session.mutate for model and reasoning on v0.23+ gateways and falls back transparently on use_session_mutation_model', async () => {
    await setupDashboardAccount('acc-mutate', 'default')

    // 1. Canonical gateway returns subscription_id + revision + execution_generation on session.resume:
    //    both model and reasoning should commit atomically via a single session.mutate call (no config.set).
    const calls1: Array<{ method: string; params: Record<string, unknown> }> = []
    wsHandler = (method, params, send, ws) => {
      calls1.push({ method, params })
      if (method === 'session.resume') {
        send({
          result: {
            session_id: 'rt-1',
            stored_session_id: 'sess-mutate-1',
            subscription_id: 'sub-1',
            revision: 3,
            execution_generation: 2,
            running: false,
            info: { model: 'gpt-4o', provider: 'openai', reasoning_effort: 'low' }
          }
        })
      } else if (method === 'session.mutate') {
        send({
          result: {
            status: 'committed',
            operation: 'model',
            model: 'claude-sonnet-4-6',
            provider: 'anthropic',
            revision: 4,
            execution_generation: 2
          }
        })
      } else if (method === 'prompt.submit') {
        send({ result: { status: 'started', admission_id: 'adm-1', execution_generation: 2 } })
        setTimeout(() => {
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id: 'rt-1', admission_id: 'adm-1', type: 'message.complete', payload: { text: 'ok-1' } }
          }))
        }, 5)
      } else {
        send({ result: {} })
      }
    }
    const res1 = await invokeRpc({
      accountId: 'acc-mutate',
      op: 'sendMessage',
      sessionId: 'sess-mutate-1',
      text: 'hi',
      dashboardModel: { id: 'claude-sonnet-4-6', provider: 'anthropic' },
      dashboardReasoningEffort: 'high'
    }) as { ok: boolean; data?: { text?: string } }
    expect(res1).toMatchObject({ ok: true, data: { text: 'ok-1' } })
    expect(calls1.some(c => c.method === 'config.set')).toBe(false)
    const mutateCalls1 = calls1.filter(c => c.method === 'session.mutate')
    expect(mutateCalls1).toHaveLength(1)
    expect(mutateCalls1[0]!.params).toEqual({
      profile: 'default',
      session_id: 'sess-mutate-1',
      request_id: expect.any(String),
      expected_revision: 3,
      expected_generation: 2,
      operation: 'model',
      payload: { model: 'claude-sonnet-4-6', provider: 'anthropic', reasoning: 'high' }
    })

    // 2. Canonical gateway reasoning-only change -> session.mutate with operation: 'reasoning', payload: { effort }
    const calls2: Array<{ method: string; params: Record<string, unknown> }> = []
    wsHandler = (method, params, send, ws) => {
      calls2.push({ method, params })
      if (method === 'session.resume') {
        send({
          result: {
            session_id: 'rt-2',
            stored_session_id: 'sess-mutate-2',
            subscription_id: 'sub-2',
            revision: 5,
            execution_generation: 1,
            running: false,
            info: { model: 'claude-sonnet-4-6', provider: 'anthropic', reasoning_effort: 'low' }
          }
        })
      } else if (method === 'session.mutate') {
        send({ result: { status: 'noop', operation: 'reasoning', effort: 'medium', revision: 5, execution_generation: 1 } })
      } else if (method === 'prompt.submit') {
        send({ result: { status: 'started', admission_id: 'adm-2', execution_generation: 1 } })
        setTimeout(() => {
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id: 'rt-2', admission_id: 'adm-2', type: 'message.complete', payload: { text: 'ok-2' } }
          }))
        }, 5)
      }
    }
    const res2 = await invokeRpc({
      accountId: 'acc-mutate',
      op: 'sendMessage',
      sessionId: 'sess-mutate-2',
      text: 'hi 2',
      dashboardModel: { id: 'claude-sonnet-4-6', provider: 'anthropic' },
      dashboardReasoningEffort: 'medium'
    }) as { ok: boolean; data?: { text?: string } }
    expect(res2).toMatchObject({ ok: true, data: { text: 'ok-2' } })
    const mutateCalls2 = calls2.filter(c => c.method === 'session.mutate')
    expect(mutateCalls2).toHaveLength(1)
    expect(mutateCalls2[0]!.params).toEqual({
      profile: 'default',
      session_id: 'sess-mutate-2',
      request_id: expect.any(String),
      expected_revision: 5,
      expected_generation: 1,
      operation: 'reasoning',
      payload: { effort: 'medium' }
    })

    // 3. Fallback when session.resume omits fences and config.set returns use_session_mutation_model:
    //    fetches mutation-snapshot, hits stale_generation once, retries once with updated fences, and omits blank provider.
    let mutateAttempt = 0
    const reqIds: string[] = []
    sessionMutationSnapshotHandler = (sid) => ({
      status: 200,
      body: { session_id: sid, exists: true, runtime_revision: 9, runtime_generation: 3 }
    })
    wsHandler = (method, params, send, ws) => {
      if (method === 'session.resume') {
        send({ result: { session_id: 'rt-3', stored_session_id: 'sess-mutate-3', subscription_id: 'sub-3', running: false } })
      } else if (method === 'config.set') {
        send({ error: { code: -32000, message: 'use_session_mutation_model', data: { reason: 'use_session_mutation_model' } } })
      } else if (method === 'session.mutate') {
        mutateAttempt += 1
        reqIds.push(String(params.request_id))
        if (mutateAttempt === 1) {
          send({ error: { code: 409, message: 'stale', data: { reason: 'stale_generation', revision: 10, execution_generation: 4 } } })
        } else {
          expect(params).toEqual({
            profile: 'default',
            session_id: 'sess-mutate-3',
            request_id: expect.any(String),
            expected_revision: 10,
            expected_generation: 4,
            operation: 'model',
            payload: { model: 'gpt-5' }
          })
          send({ result: { status: 'committed', model: 'gpt-5', revision: 11, execution_generation: 4 } })
        }
      } else if (method === 'prompt.submit') {
        send({ result: { status: 'started', admission_id: 'adm-3', execution_generation: 4 } })
        setTimeout(() => {
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id: 'rt-3', admission_id: 'adm-3', type: 'message.complete', payload: { text: 'ok-3' } }
          }))
        }, 5)
      }
    }
    const res3 = await invokeRpc({
      accountId: 'acc-mutate',
      op: 'sendMessage',
      sessionId: 'sess-mutate-3',
      text: '催催她',
      dashboardModel: { id: 'gpt-5', provider: '   ' }
    }) as { ok: boolean; data?: { text?: string } }
    expect(res3).toMatchObject({ ok: true, data: { text: 'ok-3' } })
    expect(mutateAttempt).toBe(2)
    expect(reqIds[0]).not.toBe(reqIds[1])

    // 4. confirmation_required and model_resolution_failed map to model-config-rejected;
    //    deferred, double revision_conflict, session_busy, and snapshot HTTP 500 preserve transient errors (not model-config-rejected).
    wsHandler = (method, _params, send) => {
      if (method === 'session.resume') {
        send({
          result: {
            session_id: 'rt-4',
            stored_session_id: 'sess-mutate-4',
            subscription_id: 'sub-4',
            revision: 1,
            execution_generation: 0,
            running: false
          }
        })
      } else if (method === 'session.mutate') {
        send({ result: { status: 'confirmation_required', confirm_required: true, confirm_message: '需确认收费模型' } })
      }
    }
    const confirmErr = await invokeRpc({
      accountId: 'acc-mutate',
      op: 'sendMessage',
      sessionId: 'sess-mutate-4',
      text: 'hi',
      dashboardModel: { id: 'expensive-model', provider: 'openai' }
    }) as { ok: boolean; code?: string; message?: string }
    expect(confirmErr).toMatchObject({ ok: false, code: 'model-config-rejected', message: '需确认收费模型' })

    wsHandler = (method, _params, send) => {
      if (method === 'session.resume') {
        send({
          result: {
            session_id: 'rt-5',
            stored_session_id: 'sess-mutate-5',
            subscription_id: 'sub-5',
            revision: 1,
            execution_generation: 0,
            running: false
          }
        })
      } else if (method === 'session.mutate') {
        send({ error: { code: -32000, message: 'model_resolution_failed', data: { reason: 'model_resolution_failed', detail: 'Unknown model foo' } } })
      }
    }
    const resolveErr = await invokeRpc({
      accountId: 'acc-mutate',
      op: 'sendMessage',
      sessionId: 'sess-mutate-5',
      text: 'hi',
      dashboardModel: { id: 'foo', provider: 'openai' }
    }) as { ok: boolean; code?: string; message?: string }
    expect(resolveErr.ok).toBe(false)
    expect(resolveErr.code).toBe('model-config-rejected')
    expect(resolveErr.message).toContain('Unknown model foo')

    // 4b. status === 'deferred' aborts send cleanly as transient session-busy without wiping model override
    wsHandler = (method, _params, send) => {
      if (method === 'session.resume') {
        send({ result: { session_id: 'rt-6', stored_session_id: 'sess-mutate-6', subscription_id: 'sub-6', revision: 2, execution_generation: 1, running: false } })
      } else if (method === 'session.mutate') {
        send({ result: { status: 'deferred', operation: 'model' } })
      }
    }
    const deferredErr = await invokeRpc({
      accountId: 'acc-mutate',
      op: 'sendMessage',
      sessionId: 'sess-mutate-6',
      text: 'hi',
      dashboardModel: { id: 'gpt-5', provider: 'openai' }
    }) as { ok: boolean; status?: number; code?: string }
    expect(deferredErr).toMatchObject({ ok: false, status: 409, code: 'session-busy' })

    // 4c. Double revision_conflict remains transient revision_conflict; HTTP 500 on mutation-snapshot stays HTTP 500
    wsHandler = (method, _params, send) => {
      if (method === 'session.resume') {
        send({ result: { session_id: 'rt-7', stored_session_id: 'sess-mutate-7', subscription_id: 'sub-7', revision: 2, execution_generation: 1, running: false } })
      } else if (method === 'session.mutate') {
        send({ error: { code: 409, message: 'conflict', data: { reason: 'revision_conflict', revision: 3, execution_generation: 1 } } })
      }
    }
    const doubleConflictErr = await invokeRpc({
      accountId: 'acc-mutate',
      op: 'sendMessage',
      sessionId: 'sess-mutate-7',
      text: 'hi',
      dashboardModel: { id: 'gpt-5', provider: 'openai' }
    }) as { ok: boolean; status?: number; code?: string }
    expect(doubleConflictErr).toMatchObject({ ok: false, status: 409, code: 'revision_conflict' })

    sessionMutationSnapshotHandler = () => ({ status: 500, body: { detail: 'backend error' } })
    wsHandler = (method, _params, send) => {
      if (method === 'session.resume') {
        send({ result: { session_id: 'rt-8', stored_session_id: 'sess-mutate-8', subscription_id: 'sub-8', running: false } })
      } else if (method === 'config.set') {
        send({ error: { code: -32602, message: 'invalid params' } })
      }
    }
    const snapshot500Err = await invokeRpc({
      accountId: 'acc-mutate',
      op: 'sendMessage',
      sessionId: 'sess-mutate-8',
      text: 'hi',
      dashboardModel: { id: 'gpt-5', provider: 'openai' }
    }) as { ok: boolean; status?: number; code?: string }
    expect(snapshot500Err.ok).toBe(false)
    expect(snapshot500Err.status).toBe(500)
    expect(snapshot500Err.code).not.toBe('model-config-rejected')

    // 5. Fallback paths: mutateModel invalid_params unbundles to model+reasoning; -32601 falls back to config.set;
    //    config.set reasoning -32602 falls back to session.mutate.
    sessionMutationSnapshotHandler = (sid) => ({
      status: 200,
      body: { session_id: sid, exists: true, runtime_revision: 1, runtime_generation: 0 }
    })
    const ops5: Array<{ method: string; operation?: unknown; key?: unknown }> = []
    wsHandler = (method, params, send, ws) => {
      ops5.push({ method, operation: params.operation, key: params.key })
      if (method === 'session.resume') {
        send({ result: { session_id: 'rt-9', stored_session_id: 'sess-mutate-9', subscription_id: 'sub-9', revision: 1, execution_generation: 0, running: false } })
      } else if (method === 'session.mutate' && params.operation === 'model' && (params.payload as Record<string, unknown>)?.reasoning) {
        send({ error: { code: -32602, message: 'unknown field reasoning' } })
      } else if (method === 'session.mutate' && params.operation === 'model') {
        send({ result: { status: 'committed', model: 'gpt-5', provider: 'openai', revision: 2, execution_generation: 0 } })
      } else if (method === 'session.mutate' && params.operation === 'reasoning') {
        send({ result: { status: 'committed', effort: 'high', revision: 3, execution_generation: 0 } })
      } else if (method === 'prompt.submit') {
        send({ result: { status: 'started', admission_id: 'adm-9', execution_generation: 0 } })
        setTimeout(() => {
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id: 'rt-9', admission_id: 'adm-9', type: 'message.complete', payload: { text: 'ok-9' } }
          }))
        }, 5)
      }
    }
    const res5 = await invokeRpc({
      accountId: 'acc-mutate',
      op: 'sendMessage',
      sessionId: 'sess-mutate-9',
      text: 'split fallback',
      dashboardModel: { id: 'gpt-5', provider: 'openai' },
      dashboardReasoningEffort: 'high'
    }) as { ok: boolean; data?: { text?: string } }
    expect(res5).toMatchObject({ ok: true, data: { text: 'ok-9' } })
    expect(ops5.filter(o => o.method === 'session.mutate').map(o => o.operation)).toEqual(['model', 'model', 'reasoning'])

    const ops6: Array<{ method: string; key?: unknown }> = []
    wsHandler = (method, params, send, ws) => {
      ops6.push({ method, key: params.key })
      if (method === 'session.resume') {
        send({ result: { session_id: 'rt-10', stored_session_id: 'sess-mutate-10', subscription_id: 'sub-10', revision: 1, execution_generation: 0, running: false } })
      } else if (method === 'session.mutate') {
        send({ error: { code: -32601, message: 'Method not found' } })
      } else if (method === 'config.set' && params.key === 'model') {
        send({ result: { model: 'gpt-4o', provider: 'openai' } })
      } else if (method === 'config.set' && params.key === 'reasoning') {
        send({ result: { value: 'low' } })
      } else if (method === 'prompt.submit') {
        send({ result: { status: 'started', admission_id: 'adm-10', execution_generation: 0 } })
        setTimeout(() => {
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id: 'rt-10', admission_id: 'adm-10', type: 'message.complete', payload: { text: 'ok-10' } }
          }))
        }, 5)
      }
    }
    const res6 = await invokeRpc({
      accountId: 'acc-mutate',
      op: 'sendMessage',
      sessionId: 'sess-mutate-10',
      text: '32601 fallback',
      dashboardModel: { id: 'gpt-4o', provider: 'openai' },
      dashboardReasoningEffort: 'low'
    }) as { ok: boolean; data?: { text?: string } }
    expect(res6).toMatchObject({ ok: true, data: { text: 'ok-10' } })
    expect(ops6.map(o => `${o.method}:${String(o.key ?? '')}`)).toEqual([
      'session.resume:',
      'session.mutate:',
      'config.set:model',
      'config.set:reasoning',
      'prompt.submit:'
    ])

    // 6. config.set reasoning -32602 on canonical gateway (without fences on resume) falls back cleanly to session.mutate reasoning
    const ops7: Array<{ method: string; operation?: unknown; key?: unknown }> = []
    wsHandler = (method, params, send, ws) => {
      ops7.push({ method, operation: params.operation, key: params.key })
      if (method === 'session.resume') {
        send({
          result: {
            session_id: 'rt-11',
            stored_session_id: 'sess-mutate-11',
            subscription_id: 'sub-11',
            running: false,
            info: { model: 'gpt-5', provider: 'openai', reasoning_effort: 'low' }
          }
        })
      } else if (method === 'config.set' && params.key === 'reasoning') {
        send({ error: { code: -32602, message: 'invalid params' } })
      } else if (method === 'session.mutate' && params.operation === 'reasoning') {
        send({ result: { status: 'committed', effort: 'high', revision: 2, execution_generation: 0 } })
      } else if (method === 'prompt.submit') {
        send({ result: { status: 'started', admission_id: 'adm-11', execution_generation: 0 } })
        setTimeout(() => {
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id: 'rt-11', admission_id: 'adm-11', type: 'message.complete', payload: { text: 'ok-11' } }
          }))
        }, 5)
      }
    }
    const res7 = await invokeRpc({
      accountId: 'acc-mutate',
      op: 'sendMessage',
      sessionId: 'sess-mutate-11',
      text: 'reasoning fallback',
      dashboardModel: { id: 'gpt-5', provider: 'openai' },
      dashboardReasoningEffort: 'high'
    }) as { ok: boolean; data?: { text?: string } }
    expect(res7).toMatchObject({ ok: true, data: { text: 'ok-11' } })
    expect(ops7.map(o => `${o.method}:${String(o.operation ?? o.key ?? '')}`)).toEqual([
      'session.resume:',
      'config.set:reasoning',
      'session.mutate:reasoning',
      'prompt.submit:'
    ])
  })

  it('handles keychain decryption failure after app rename as auth-expired with preserved metadata', async () => {
    await setupDashboardAccount('acc-kc-1', 'default')
    // Bind sibling profile on the same gateway so both share credentialRef
    const boundIds = await bindDashboardProfiles('acc-kc-1', getHermesAccountRevision('acc-kc-1'), ['default', 'math'])
    const owner = credentialOwner('acc-kc-1')
    const mathId = boundIds.get('math')!
    expect(mathId).toBeTruthy()
    resetIdleDashboardTransports()

    const events: HermesMainEvent[] = []
    setDashboardAuthExpiredListener(ev => events.push(ev))

    // Simulate cold startup after OS keychain switch (`botark Safe Storage` -> `Hermes Bot Safe Storage`)
    const storeFile = join(mock.path, 'hermes-accounts.json')
    const persisted = JSON.parse(await readFile(storeFile, 'utf8')) as Record<string, Record<string, unknown>>
    persisted[owner] = { ...persisted[owner], dashboardAuthEnc: Buffer.from('legacy-botark-cipher').toString('base64') }
    await writeFile(storeFile, JSON.stringify(persisted))
    clearDashboardState(owner, owner, true)
    mock.throwDecryptError = true
    await expect(verifyDashboardAccount('acc-kc-1', true)).rejects.toMatchObject({
      status: 401,
      code: 'auth-expired'
    })
    expect(expiredAuthOwners.has(owner)).toBe(true)
    expect(events.some(ev => ev.type === 'authExpired' && ev.accountId === owner && ev.accountIds.includes('acc-kc-1') && ev.accountIds.includes(mathId))).toBe(true)

    const authStatusHandler = mock.handlers.get(HERMES_CHANNELS.authStatus)!
    const dashStatus = await authStatusHandler(undefined, 'acc-kc-1') as {
      signedIn: boolean
      baseUrl?: string
      displayName?: string
      authMode?: string
      error?: string
    }
    expect(dashStatus.signedIn).toBe(false)
    expect(dashStatus.baseUrl).toBe(baseUrl)
    expect(dashStatus.displayName).toBe('acc-kc-1')
    expect(dashStatus.authMode).toBe('dashboard')
    expect(dashStatus.error).toContain('Hermes Bot')

    // Auth status IPC for API-key decryption failures on cold startup preserves account metadata for 1-click re-login
    const existingStore = JSON.parse(await readFile(storeFile, 'utf8')) as Record<string, unknown>
    existingStore['acc-kc-api'] = {
      baseUrl: 'https://hermes-api.example',
      apiKeyEnc: Buffer.from('legacy-botark-cipher').toString('base64'),
      displayName: 'API Key Bot',
      model: 'gpt-4o',
      updatedAtMs: Date.now()
    }
    await writeFile(storeFile, JSON.stringify(existingStore))
    const statusRes = await authStatusHandler(undefined, 'acc-kc-api') as {
      signedIn: boolean
      baseUrl?: string
      handle?: string
      displayName?: string
      model?: string
      error?: string
    }
    expect(statusRes.signedIn).toBe(false)
    expect(statusRes.baseUrl).toBe('https://hermes-api.example')
    expect(statusRes.displayName).toBe('API Key Bot')
    expect(statusRes.model).toBe('gpt-4o')
    expect(statusRes.error).toContain('Hermes Bot')
  })

  it('ignores pre-change unversioned session.info on legacy config.set while still catching real conflicts', async () => {
    await setupDashboardAccount('acc-legacy-race')

    const completeSubmit = (ws: { send: (data: string) => void }, send: (reply: { result?: object }) => void) => {
      send({ result: { status: 'started', admission_id: 'adm-lr', execution_generation: 1 } })
      setTimeout(() => ws.send(JSON.stringify({
        jsonrpc: '2.0',
        method: 'event',
        params: { session_id: 'runtime', admission_id: 'adm-lr', type: 'message.complete', payload: { text: 'ok' } }
      })), 5)
    }

    // 1. Pre-change session.info carrying old model/provider must not trigger model-config-rejected
    wsHandler = (method, _params, send, ws) => {
      if (method === 'session.resume') {
        send({ result: { session_id: 'runtime', stored_session_id: 'stored', info: { model: 'old', provider: 'old-provider' } } })
      } else if (method === 'session.active_list') {
        send({ result: { sessions: [] } })
      } else if (method === 'config.set') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'session.info', session_id: 'runtime', payload: { model: 'old', provider: 'old-provider' }
        } }))
        send({ result: { key: 'model', scope: 'session', value: 'chosen' } })
      } else if (method === 'prompt.submit') completeSubmit(ws, send)
      else send({ result: {} })
    }
    await expect(invokeRpc({
      accountId: 'acc-legacy-race', op: 'sendMessage', sessionId: 'stored', text: 'hi',
      dashboardModel: { id: 'chosen', provider: 'new-provider' }
    })).resolves.toMatchObject({ ok: true, data: { text: 'ok' } })

    // 2. Same when session.resume omits info (unknown prior model)
    wsHandler = (method, _params, send, ws) => {
      if (method === 'session.resume') {
        send({ result: { session_id: 'runtime', stored_session_id: 'stored' } })
      } else if (method === 'session.active_list') {
        send({ result: { sessions: [] } })
      } else if (method === 'config.set') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'session.info', session_id: 'runtime', payload: { model: 'old', provider: 'old-provider' }
        } }))
        send({ result: { key: 'model', scope: 'session', value: 'chosen' } })
      } else if (method === 'prompt.submit') completeSubmit(ws, send)
      else send({ result: {} })
    }
    await expect(invokeRpc({
      accountId: 'acc-legacy-race', op: 'sendMessage', sessionId: 'stored', text: 'hi',
      dashboardModel: { id: 'chosen', provider: 'new-provider' }
    })).resolves.toMatchObject({ ok: true, data: { text: 'ok' } })

    // 3. Provider-only switch: pre-change frame + post-change frame succeeds; pre-change alone is unconfirmed (not rejected)
    wsHandler = (method, _params, send, ws) => {
      if (method === 'session.resume') {
        send({ result: { session_id: 'runtime', stored_session_id: 'stored', info: { model: 'chosen', provider: 'old-provider' } } })
      } else if (method === 'session.active_list') {
        send({ result: { sessions: [] } })
      } else if (method === 'config.set') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'session.info', session_id: 'runtime', payload: { model: 'chosen', provider: 'old-provider' }
        } }))
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'session.info', session_id: 'runtime', payload: { model: 'chosen', provider: 'new-provider' }
        } }))
        send({ result: { key: 'model', scope: 'session', value: 'chosen' } })
      } else if (method === 'prompt.submit') completeSubmit(ws, send)
      else send({ result: {} })
    }
    await expect(invokeRpc({
      accountId: 'acc-legacy-race', op: 'sendMessage', sessionId: 'stored', text: 'hi',
      dashboardModel: { id: 'chosen', provider: 'new-provider' }
    })).resolves.toMatchObject({ ok: true, data: { text: 'ok' } })

    wsHandler = (method, _params, send, ws) => {
      if (method === 'session.resume') {
        send({ result: { session_id: 'runtime', stored_session_id: 'stored', info: { model: 'chosen', provider: 'old-provider' } } })
      } else if (method === 'session.active_list') {
        send({ result: { sessions: [] } })
      } else if (method === 'config.set') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'session.info', session_id: 'runtime', payload: { model: 'chosen', provider: 'old-provider' }
        } }))
        send({ result: { key: 'model', scope: 'session', value: 'chosen' } })
      } else send({ result: {} })
    }
    await expect(invokeRpc({
      accountId: 'acc-legacy-race', op: 'sendMessage', sessionId: 'stored', text: 'hi',
      dashboardModel: { id: 'chosen', provider: 'new-provider' }
    })).resolves.toMatchObject({ ok: false, code: 'model-config-unconfirmed' })

    // 4. Real conflict: model switched to 'chosen' but provider remained 'old-provider' -> model-config-rejected
    wsHandler = (method, _params, send, ws) => {
      if (method === 'session.resume') {
        send({ result: { session_id: 'runtime', stored_session_id: 'stored', info: { model: 'old', provider: 'old-provider' } } })
      } else if (method === 'session.active_list') {
        send({ result: { sessions: [] } })
      } else if (method === 'config.set') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'session.info', session_id: 'runtime', payload: { model: 'chosen', provider: 'old-provider' }
        } }))
        send({ result: { key: 'model', scope: 'session', value: 'chosen' } })
      } else send({ result: {} })
    }
    await expect(invokeRpc({
      accountId: 'acc-legacy-race', op: 'sendMessage', sessionId: 'stored', text: 'hi',
      dashboardModel: { id: 'chosen', provider: 'new-provider' }
    })).resolves.toMatchObject({ ok: false, code: 'model-config-rejected' })
  })

  it('normalizes earlyInfo custom provider, allows runtime session_id with matching stored_session_id, and handles alias/config errors', async () => {
    await setupDashboardAccount('acc-canon-edge', 'alias-test')

    const completeSubmit = (ws: { send: (data: string) => void }, send: (reply: { result?: object }) => void) => {
      send({ result: { status: 'started', admission_id: 'adm-ce', execution_generation: 2 } })
      setTimeout(() => ws.send(JSON.stringify({
        jsonrpc: '2.0',
        method: 'event',
        params: { session_id: 'runtime-1', admission_id: 'adm-ce', type: 'message.complete', payload: { text: 'ok' } }
      })), 5)
    }

    // 1. earlyInfo with provider: 'custom' is normalized so session.info resolves named custom endpoint,
    //    and session.info returning session_id: runtime + stored_session_id: stored is accepted by checkSession.
    const calls: string[] = []
    wsHandler = (method, _params, send, ws) => {
      calls.push(method)
      if (method === 'session.resume') {
        send({ result: {
          session_id: 'runtime-1', stored_session_id: 'stored-1', subscription_id: 'sub-1',
          revision: 2, execution_generation: 2, info: { model: 'old', provider: 'openai' }
        } })
      } else if (method === 'session.mutate') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'session.info', session_id: 'runtime-1',
          payload: { model: 'my-model', provider: 'custom', revision: 3, execution_generation: 2 }
        } }))
        send({ result: {
          operation: 'model', session_id: 'runtime-1', stored_session_id: 'stored-1',
          model: 'my-model', provider: 'custom', revision: 3, execution_generation: 2
        } })
      } else if (method === 'session.info') {
        send({ result: {
          session_id: 'runtime-1', stored_session_id: 'stored-1',
          model: 'my-model', provider: 'custom:my-ep', revision: 3, execution_generation: 2
        } })
      } else if (method === 'prompt.submit') completeSubmit(ws, send)
      else send({ result: {} })
    }
    await expect(invokeRpc({
      accountId: 'acc-canon-edge', op: 'sendMessage', sessionId: 'stored-1', text: 'hi',
      dashboardModel: { id: 'my-model', provider: 'custom:my-ep' }
    })).resolves.toMatchObject({ ok: true, data: { text: 'ok' } })
    expect(calls).toContain('session.info')

    // 2. matchesSelectedModel: /api/config 500 -> model-config-unconfirmed; 403 -> propagates 403
    wsHandler = (method, _params, send) => {
      if (method === 'session.resume') {
        send({ result: {
          session_id: 'runtime-1', stored_session_id: 'stored-1', subscription_id: 'sub-1',
          revision: 2, execution_generation: 2, info: { model: 'old', provider: 'openai' }
        } })
      } else if (method === 'session.mutate') {
        send({ result: {
          operation: 'model', session_id: 'stored-1', model: 'chosen', provider: 'new-provider',
          revision: 3, execution_generation: 2
        } })
      } else send({ result: {} })
    }
    configHandler = () => ({ status: 500, body: { detail: 'config down' } })
    await expect(invokeRpc({
      accountId: 'acc-canon-edge', op: 'sendMessage', sessionId: 'stored-1', text: 'hi',
      dashboardModel: { id: 'fast', provider: 'new-provider' }
    })).resolves.toMatchObject({ ok: false, code: 'model-config-unconfirmed' })

    configHandler = () => ({ status: 403, body: { detail: 'forbidden' } })
    await expect(invokeRpc({
      accountId: 'acc-canon-edge', op: 'sendMessage', sessionId: 'stored-1', text: 'hi',
      dashboardModel: { id: 'fast', provider: 'new-provider' }
    })).resolves.toMatchObject({ ok: false, status: 403 })

    // 3. matchesSelectedModel: provider-prefixed alias actual (`new-provider/chosen`) and empty provider both match
    configHandler = undefined
    wsHandler = (method, _params, send, ws) => {
      if (method === 'session.resume') {
        send({ result: {
          session_id: 'runtime-1', stored_session_id: 'stored-1', subscription_id: 'sub-1',
          revision: 2, execution_generation: 2, info: { model: 'old', provider: 'openai' }
        } })
      } else if (method === 'session.mutate') {
        send({ result: {
          operation: 'model', session_id: 'stored-1', model: 'new-provider/chosen',
          revision: 3, execution_generation: 2
        } })
      } else if (method === 'prompt.submit') completeSubmit(ws, send)
      else send({ result: {} })
    }
    await expect(invokeRpc({
      accountId: 'acc-canon-edge', op: 'sendMessage', sessionId: 'stored-1', text: 'hi',
      dashboardModel: { id: 'fast' }
    })).resolves.toMatchObject({ ok: true, data: { text: 'ok' } })
  })

  it('rejects reasoning=true / enabled=true echoes for effort=none and probes active_list for req.model on legacy gateways', async () => {
    await setupDashboardAccount('acc-low-fixes')

    // 1. checkReasoningEcho rejects reasoning: true and reasoning_config: { enabled: true } when effort === 'none'
    for (const echo of [{ reasoning: true }, { reasoning_config: { enabled: true } }]) {
      wsHandler = (method, _params, send) => {
        if (method === 'session.resume') {
          send({ result: {
            session_id: 'rt-n', stored_session_id: 'stored-n', subscription_id: 'sub-n',
            revision: 1, execution_generation: 1, info: { model: 'chosen', provider: 'openai', reasoning_effort: 'high' }
          } })
        } else if (method === 'session.mutate') {
          send({ result: { operation: 'reasoning', session_id: 'stored-n', status: 'committed', revision: 2, execution_generation: 1, ...echo } })
        } else send({ result: {} })
      }
      await expect(invokeRpc({
        accountId: 'acc-low-fixes', op: 'sendMessage', sessionId: 'stored-n', text: 'hi',
        dashboardModel: null, dashboardReasoningEffort: 'none'
      })).resolves.toMatchObject({ ok: false, code: 'reasoning-config-rejected' })
    }

    // 2. hasTurnPreset includes req.model when dashboardModel is undefined on legacy gateways -> probes active_list and blocks if busy
    const calls: string[] = []
    wsHandler = (method, _params, send) => {
      calls.push(method)
      if (method === 'session.resume') {
        send({ result: { session_id: 'rt-busy', stored_session_id: 'stored-busy', running: false } })
      } else if (method === 'session.active_list') {
        send({ result: { sessions: [{ id: 'rt-busy', session_key: 'stored-busy', status: 'working' }] } })
      } else send({ result: {} })
    }
    await expect(invokeRpc({
      accountId: 'acc-low-fixes', op: 'sendMessage', sessionId: 'stored-busy', text: 'hi',
      model: 'gpt-5'
    })).resolves.toMatchObject({ ok: false, status: 409, code: 'session-busy' })
    expect(calls).toContain('session.active_list')
    expect(calls).not.toContain('config.set')
  })
})
