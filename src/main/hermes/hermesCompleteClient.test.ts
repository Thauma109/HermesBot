import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { HERMES_CHANNELS } from '@shared/ipc'
import { registerHermesIpc } from './hermesIpc'
import { bindDashboardProfiles, getHermesAccountRevision } from './hermesStore'

const mock = vi.hoisted(() => ({
  path: '',
  handlers: new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>(),
  contents: { mainFrame: { url: 'file:///app/index.html' }, isDestroyed: () => false, send: vi.fn() },
  focused: false,
  notify: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: mock.contents }] },
  ipcMain: { handle: (name: string, fn: never) => mock.handlers.set(name, fn) },
  Notification: class {
    static isSupported() { return true }
    constructor(private readonly options: { title: string; body: string }) {}
    on() {}
    show() { mock.notify(this.options) }
  },
  app: { getPath: () => mock.path },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`encrypted:${value}`),
    decryptString: (value: Buffer) => value.toString().slice('encrypted:'.length)
  }
}))
vi.mock('../accountProxy', () => ({ clearProxyConfig: vi.fn(), loadAccountProxyUrl: async () => undefined }))

let fixture: Server
let websocket: WebSocketServer
let baseUrl: string
let authState = ''
let verifierChallenge = ''
let ticket = 0
const openTickets = new Set<string>()
const attachedImages: Array<Record<string, unknown>> = []
const attachedFiles: Array<Record<string, unknown>> = []
const submittedPrompts: Array<Record<string, unknown>> = []
const approvalChoices: unknown[] = []
const replayDecisions: unknown[] = []
let replayApproval: {
  request_id: string; description: string; command?: string; kind?: 'access' | 'network'; host?: string; path?: string;
  access?: string; risk?: string; choices?: string[]; allow_session?: boolean; allow_permanent?: boolean
} | undefined
let replayGeneration = 4
let obsoleteOnResume = false
let legacyReplay = false
let replayFails = false
let openRequests: unknown[] = []
let workspaceCwd: string | undefined = '/workspace/demo'
const workspaceFiles = new Map([['/workspace/demo/README.md', '# Demo\nHello'], ['/managed/notes.txt', 'Managed draft']])
const liveStatusScopes: unknown[] = []
const liveStatusSockets = new Set<WebSocket>()
let resumeCalls = 0
const requestsLog: Array<{ method: string; route: string; query: Record<string, string>; body: unknown }> = []
let releaseToolTurn: (() => void) | undefined
let memoryProvider = ''
const mockConfigModelAliases: Record<string, unknown> = {}
let catalogInstalled = false
const legacySessionDeletes: unknown[] = []
let managedSessionRevision = 4
let managedSessionExists = true
let sessionLastReadAt: number | null = null
const poolEntries = [{
  id: 'test-pool-entry', label: 'Existing pool key', auth_type: 'api_key', request_count: 7,
  token_preview: 'fixture-redacted-preview', access_token: 'fixture-private-existing-key'
}]

beforeAll(async () => {
  mock.path = await mkdtemp(join(tmpdir(), 'hermes-bot-complete-test-'))
  registerHermesIpc(() => ({ webContents: mock.contents, isDestroyed: () => false, isVisible: () => true, isFocused: () => mock.focused }) as never)

  fixture = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const route = url.pathname
    const query = Object.fromEntries(url.searchParams.entries())
    let rawBody = ''
    for await (const chunk of req) rawBody += chunk
    const body = rawBody ? JSON.parse(rawBody) : undefined
    const json = (data: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }

    if (route === '/api/auth/providers') {
      return json({ providers: [{ name: 'password', supports_password: true }] })
    }
    if (route === '/auth/native/authorize') {
      authState = url.searchParams.get('state') ?? ''
      verifierChallenge = url.searchParams.get('code_challenge') ?? ''
      res.writeHead(302, {
        location: url.searchParams.get('redirect_uri') ?? 'http://127.0.0.1/callback',
        'set-cookie': 'hermes_session_pkce=pkce-complete; HttpOnly'
      })
      return res.end()
    }
    if (route === '/auth/password-login') {
      return json({ next: `http://127.0.0.1/hermes-bot-dashboard-login?code=code-1&state=${authState}` })
    }
    if (route === '/auth/native/token') {
      const expected = createHash('sha256').update(String(body?.code_verifier ?? '')).digest('base64url')
      if (expected !== verifierChallenge) return json({ error: 'bad verifier' }, 401)
      return json({ access_token: 'access-complete', refresh_token: 'refresh-complete', expires_at: Date.now() / 1000 + 900 })
    }
    if (route === '/auth/native/refresh' && body?.refresh_token === 'refresh-complete' && body?.provider === 'password') {
      return json({ access_token: 'access-complete', refresh_token: 'refresh-complete', expires_at: Date.now() / 1000 + 900 })
    }
    if (req.headers.authorization !== 'Bearer access-complete') {
      return json({ error: 'unauthorized' }, 401)
    }

    requestsLog.push({ method: req.method ?? 'GET', route, query, body })

    if (route === '/api/auth/me') return json({ ok: true })
    if (route === '/api/auth/ws-ticket') {
      const value = `ticket-${++ticket}`
      openTickets.add(value)
      return json({ ticket: value })
    }
    if (route === '/api/audio/transcribe') return json({ ok: true, transcript: '请帮我总结今天的改动', provider: 'openai' })
    if (route === '/api/audio/speak') return json({ ok: true, data_url: 'data:audio/mpeg;base64,SUQz', mime_type: 'audio/mpeg', provider: 'edge' })
    if (route === '/api/sessions' && url.searchParams.has('offset')) {
      return json({ sessions: [{ resolved_id: 'page-' + url.searchParams.get('offset') }] })
    }
    if (route === '/api/sessions/search') {
      return json({ results: [{ id: 'sess-search-1', title: '架构讨论', snippet: '命中关键词 hermes', message_count: 12 }] })
    }
    if (route === '/api/sessions/sess-1' && req.method === 'PATCH') {
      return json({ ok: true, id: 'sess-1', ...body })
    }
    if (route === '/api/sessions/sess-unread/messages') return json({ messages: [
      { id: 20, role: 'user', content: 'question' }, { id: 21, role: 'assistant', content: 'final reply' }
    ] })
    const mutation = /^\/api\/sessions\/(sess-managed|sess-busy|sess-wrong|sess-unread)(\/mutation-snapshot)?$/.exec(route)
    if (mutation) {
      const [, sessionId, snapshot] = mutation
      if (snapshot && req.method === 'GET' && query.profile === 'math') {
        return json({
          session_id: sessionId === 'sess-wrong' ? 'other-session' : sessionId,
          exists: sessionId !== 'sess-managed' || managedSessionExists,
          runtime_revision: managedSessionRevision,
          runtime_generation: 2
        })
      }
      if (sessionId === 'sess-unread' && !snapshot && req.method === 'GET' && query.profile === 'math') {
        return json({ id: sessionId, last_read_at: sessionLastReadAt })
      }
      if (req.method === 'PATCH' || req.method === 'DELETE') {
        const props = (req.method === 'DELETE' ? query : body) as Record<string, string | number | boolean>
        if (props.profile !== 'math' || !props.request_id || String(props.expected_generation) !== '2' ||
            String(props.expected_revision) !== String(managedSessionRevision) || sessionId === 'sess-busy') {
          return json({ error: 'session conflict' }, 409)
        }
        managedSessionRevision++
        if (req.method === 'DELETE') managedSessionExists = false
        if (sessionId === 'sess-unread' && props.unread === false) sessionLastReadAt = 1_780_000_000
        return json({ session_id: sessionId, revision: managedSessionRevision })
      }
    }
    if (route === '/api/sessions/sess-1/export') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ id: 'sess-1', title: 'Exported', messages: [{ role: 'user', content: 'hi' }] }))
    }
    if (route === '/api/sessions/sess-1/messages') {
      if (query.offset === '500') return json({ messages: [{
        id: 1, role: 'assistant', content: 'Archived activity',
        tool_calls: [{ id: 'older-terminal', function: { name: 'terminal', arguments: { command: 'pwd' } } }]
      }] })
      return json({
        messages: [
          {
            id: 10,
            role: 'assistant',
            content: '已读取文件',
            tool_calls: [{ id: 'hist-tool-1', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }]
          },
          {
            id: 11,
            role: 'tool',
            tool_call_id: 'hist-tool-1',
            tool_name: 'read_file',
            content: 'line 1\nline 2'
          },
          { id: 12, role: 'tool', tool_call_id: 'older-terminal', tool_name: 'terminal', content: '/tmp/sandbox', is_error: true },
          { id: 13, role: 'tool', tool_call_id: 'hidden-tool', display_kind: 'hidden', content: 'not visible' }
        ]
      })
    }
    if (route === '/api/cron/delivery-targets') {
      return json({ targets: [{ id: 'local', name: 'Local', home_target_set: true }, { id: 'telegram', name: 'Telegram', home_target_set: true }] })
    }
    if (route === '/api/cron/jobs' && req.method === 'POST') {
      return json({ job: { id: 'job-new', ...body, enabled: !body?.paused } })
    }
    if (route === '/api/cron/jobs' && req.method === 'GET') {
      return json({ jobs: [{ id: 'job-existing', name: 'Existing', state: 'paused', enabled: false,
        schedule: { kind: 'interval', minutes: 30, display: 'every 30 minutes' }, repeat: { times: 4, completed: 1 } }] })
    }
    if (route === '/api/cron/jobs/job-new' && req.method === 'PUT') {
      return json({ job: { id: 'job-new', name: 'Daily', schedule: '0 9 * * *', prompt: 'hi', ...(body?.updates ?? {}) } })
    }
    if (route === '/api/cron/jobs/job-new/runs') {
      return json({ runs: [{ id: 'run-1', status: 'success', summary: 'Completed cleanly', duration_ms: 420 }] })
    }
    if (route.startsWith('/api/cron/jobs/job-new')) return json({ ok: true })

    if (route === '/api/memory') {
      return json({ active: memoryProvider, builtin_files: { memory: 24, user: 18 }, providers: [
        { name: 'fixture-memory', status: 'ready', configured: true, available: true },
        { name: 'not-ready', status: 'needs_config', configured: false, available: true }
      ] })
    }
    if (route === '/api/memory/provider' && req.method === 'PUT') {
      const provider = (body as { provider?: string }).provider
      if (query.profile !== 'math') return json({ error: 'Wrong profile' }, 403)
      if (provider !== '' && provider !== 'fixture-memory') return json({ error: 'Memory provider not ready' }, 400)
      memoryProvider = provider
      return json({ ok: true, active: memoryProvider })
    }
    if (route === '/api/learning/graph') {
      return json({ nodes: [{ id: 'mem-node-1', kind: 'memory', title: '偏好中文', summary: '默认中文回答' }] })
    }
    if (route === '/api/learning/node') return json({ ok: true })
    if (route === '/api/memory/reset') return json({ ok: true, deleted: ['MEMORY.md'] })

    if (route === '/api/profiles') return json({ profiles: [{ name: 'math', description: 'Math tutor' }] })
    if (route === '/api/profiles/math/soul' && req.method === 'GET') return json({ content: 'Be clear and rigorous.' })
    if (route.startsWith('/api/profiles/math')) return json({ ok: true })

    if (route === '/api/skills/content' && req.method === 'GET') return json({ name: 'notes', content: '# Notes\nSkill body', path: 'skills/notes/SKILL.md' })
    if (route === '/api/skills/content' && req.method === 'PUT') return json({ ok: true, success: true })
    if (route === '/api/skills' && req.method === 'POST') return json({ ok: true, success: true })
    if (route === '/api/skills/lock') return json({ ok: true })

    if (route === '/api/mcp/servers' && req.method === 'POST') return json({ ok: true, bearer_token: body.bearer_token, env: body.env })
    if (route === '/api/mcp/servers/github/test') return json({ ok: true, tools: ['get_issue', 'create_pr'], latency_ms: 45 })
    if (route === '/api/mcp/servers/github' && req.method === 'DELETE') return json({ ok: true })
    if (route === '/api/config') {
      if (req.method === 'PUT') {
        Object.assign(mockConfigModelAliases, (body?.config as { model_aliases?: Record<string, unknown> })?.model_aliases ?? {})
        return json({ ok: true })
      }
      return json({
        model_aliases: mockConfigModelAliases,
        model: {
          provider: 'openrouter',
          aliases: { 'ds-flash': 'deepseek/deepseek-v4-flash', quick: { model: 'qwen-plus', api_key: 'sk-alias-secret' } }
        }
      })
    }
    if (route === '/api/mcp/catalog') {
      return json({
        entries: [{
          name: 'context7',
          description: 'Docs lookup MCP',
          connector_slug: 'context7',
          source: 'official',
          transport: 'stdio',
          auth_type: 'api_key',
          required_env: [{ name: 'CONTEXT7_API_KEY', prompt: 'Enter API Key', required: true }],
          command: 'npx',
          args: ['-y', '@upstash/context7-mcp'],
          install_url: 'https://github.com/upstash/context7.git',
          install_ref: 'main',
          bootstrap: ['npm install', 'npm run build'],
          default_enabled: ['resolve-library-id'],
          post_install: 'Ready to use',
          needs_install: true,
          installed: catalogInstalled,
          enabled: catalogInstalled
        }],
        diagnostics: []
      })
    }
    if (route === '/api/mcp/catalog/install' && req.method === 'POST') {
      catalogInstalled = body.enable !== false
      return json({ ok: true, name: body.name, background: true, action: 'mcp-install-context7' })
    }

    if (route === '/api/fs/default-cwd') return json({ path: workspaceCwd })
    if (route === '/api/fs/list') {
      if (query.path === '.') return json({ entries: [{ name: 'notes.txt' }, { name: 'src', path: './src', type: 'directory' }] })
      return json({
        entries: [
          { name: 'src', path: '/workspace/demo/src', is_directory: true },
          { name: 'README.md', path: '/workspace/demo/README.md', is_directory: false, size: 128 }
        ]
      })
    }
    if (route === '/api/fs/read-text') {
      const text = query.path?.endsWith('MEMORY.md') ? '# Memory\nFact 1'
        : query.path?.endsWith('USER.md') ? '# User\nPref 1'
          : workspaceFiles.get(query.path || '')
      return json(text === undefined ? { error: 'Not found' } :
        { path: query.path, text, binary: false, byteSize: Buffer.byteLength(text), language: 'markdown', mimeType: 'text/markdown', truncated: false },
      text === undefined ? 404 : 200)
    }
    if (route === '/api/fs/write-text') {
      workspaceFiles.set(body.path, body.content)
      return json({ ok: true })
    }
    if (route === '/api/files') return json({ path: '/managed', parent: null, entries: [
      { name: 'notes.txt', path: '/managed/notes.txt', is_directory: false, size: 13 }
    ] })
    if (route === '/api/files/read') {
      const text = workspaceFiles.get(query.path || '') || ''
      return json({ path: query.path, size: Buffer.byteLength(text), mime_type: 'text/plain',
        data_url: 'data:text/plain;base64,' + Buffer.from(text).toString('base64') })
    }
    if (route === '/api/files/upload') {
      workspaceFiles.set(body.path, Buffer.from(body.data_url.split(',')[1], 'base64').toString('utf8'))
      return json({ ok: true })
    }

    if (route === '/api/ops/checkpoints') return json({ sessions: [{ session: 'sess-1', files: 3, bytes: 4096 }], total_bytes: 4096 })
    if (route === '/api/ops/checkpoints/prune') return json({ ok: true, pid: 412 })
    if (route === '/api/actions/checkpoints-prune/status') return json({ pid: 412, running: false, exit_code: 0 })
    if (route === '/api/logs') return json({ file: query.file || 'agent', lines: ['2026-11-25 INFO gateway started', '2026-11-25 INFO tool ok'] })

    if (route === '/api/env' && req.method === 'GET') {
      // Simulate server returning metadata; client MUST NEVER echo raw value even if server sent one.
      return json({ vars: [{ key: 'OPENAI_API_KEY', label: 'OpenAI', provider: 'openai', configured: true, value: 'sk-should-never-leak' }] })
    }
    if (route === '/api/env') return json({ ok: true, value: body?.value })
    if (route === '/api/credentials/pool') {
      if (query.profile !== 'math') return json({}, 403)
      if (req.method === 'GET') return json({ providers: [{ provider: 'fixture', entries: poolEntries }] })
      poolEntries.push({
        id: 'new-pool-entry', label: body.label, auth_type: 'api_key', request_count: 0,
        token_preview: 'fixture-redacted-preview', access_token: body.api_key
      })
      return json({ ok: true, provider: body.provider, count: poolEntries.length, api_key: body.api_key })
    }
    if (route === '/api/providers/custom-endpoints' && req.method === 'GET') {
      return json({ endpoints: [{ id: 'ep-1', name: 'Local vLLM', base_url: 'https://vllm.local/v1', model: 'qwen-32b', api_mode: 'chat_completions', active: true, has_api_key: true }] })
    }
    if (route.startsWith('/api/providers/custom-endpoints')) return json({ ok: true, api_key: body?.api_key })

    if (route === '/api/messaging/platforms/telegram' && req.method === 'PUT') return json({ ok: true, env: body.env })
    if (route === '/api/messaging/platforms/telegram/test') return json({ ok: true, bot_username: '@hermes_test_bot' })
    if (route === '/api/pairing') return json({ pending: [
      { platform: 'telegram', user_id: 'u-1', username: 'alice', code: '123456' },
      { platform: 'telegram', user_id: 'u-2', user_name: 'bob', request_id: 'pairing-2' }
    ], approved: [] })
    if (route.startsWith('/api/pairing/')) return json({ ok: true })

    if (route === '/api/analytics/usage') {
      return json({ totals: { total_input: 12000, total_output: 3400, total_cache_read: 2000, total_reasoning: 500, total_actual_cost: 0.42, total_api_calls: 18, total_sessions: 3 },
        daily: [{ day: '2026-12-09', input_tokens: 12000, output_tokens: 3400, api_calls: 18 }] })
    }
    if (route === '/api/analytics/models') {
      return json({ models: [{ model: 'claude-sonnet', billing_provider: 'anthropic', input_tokens: 12000, output_tokens: 3400, actual_cost: 0.42, api_calls: 18, sessions: 3 }] })
    }
    return json({ error: `unhandled ${route}` }, 404)
  })

  websocket = new WebSocketServer({ server: fixture })
  websocket.on('connection', (ws, req) => {
    const ticketValue = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('ticket') ?? ''
    if (!openTickets.delete(ticketValue)) return ws.close()
    ws.on('message', raw => {
      const frame = JSON.parse(String(raw))
      const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }))
      const emit = (type: string, payload: unknown) => ws.send(JSON.stringify({
        jsonrpc: '2.0', method: 'event', params: { session_id: 'rt-1', type, payload }
      }))

      if (frame.id && !frame.method) {
        approvalChoices.push(frame.result)
        return
      }
      switch (frame.method) {
        case 'profiles.list': return reply({ profiles: [{ name: 'math', display_name: '数学老师' }] })
        case 'session.list': return reply({ sessions: [{ id: 'sess-1', title: 'Bot Chat' }] })
        case 'session.delete':
          legacySessionDeletes.push(frame.params)
          return reply({ ok: true })
        case 'session.active_list':
          liveStatusScopes.push(frame.params)
          liveStatusSockets.add(ws)
          return reply({ sessions: [
            { id: 'rt-working', session_key: 'sess-1', status: 'working' },
            { id: 'rt-waiting', session_key: 'sess-waiting', status: 'waiting' },
            { id: 'rt-idle', session_key: 'sess-idle', status: 'idle' },
            { id: 'rt-starting', session_key: 'sess-queued', status: 'starting' }
          ] })
        case 'client.capabilities': return reply({ server_requests: ['approval'] })
        case 'session.events.since':
          expect(frame.params.last_seen).toBe(0)
          expect(frame.params).not.toHaveProperty('last_sequence')
          if (replayFails) {
            return ws.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'Internal error' } }))
          }
          return reply({ open_requests: openRequests })
        case 'approval.pending':
          return reply({ approvals: frame.params?.session_id === (legacyReplay ? 'rt-waiting' : 'sess-waiting') && frame.params?.profile === 'math' && replayApproval
            ? [replayApproval] : [] })
        case 'approval.respond':
          replayDecisions.push(frame.params)
          if (legacyReplay) {
            const resolved = frame.params?.session_id === 'rt-waiting' && replayApproval?.request_id === frame.params?.request_id
            if (resolved) replayApproval = undefined
            return reply({ resolved: Number(resolved) })
          }
          if (frame.params?.prompt_id !== replayApproval?.request_id) return reply({ status: 'already_resolved' })
          replayApproval = undefined
          return reply({ status: 'resolved', prompt_id: frame.params.prompt_id })
        case 'session.resume':
          resumeCalls++
          if (frame.params?.session_id === 'sess-waiting') {
            if (obsoleteOnResume) {
              replayGeneration++
              replayApproval = undefined
            }
            return reply({ session_id: 'sess-waiting', running: true, execution_generation: replayGeneration,
              prompts: replayApproval ? [{ ...replayApproval, kind: 'approval', prompt_id: replayApproval.request_id,
                execution_generation: replayGeneration }] : [] })
          }
          return reply({ runtime: true, session_id: 'rt-1', session_key: frame.params?.session_id || 'sess-1', running: false })
        case 'image.attach_bytes':
          attachedImages.push(frame.params)
          return reply({ attached: true, text: `[User attached image: ${frame.params.filename}]` })
        case 'file.attach':
          attachedFiles.push(frame.params)
          return reply({ attached: true, ref_path: 'uploads/spec.txt', ref_text: '@file:uploads/spec.txt' })
        case 'prompt.submit': {
          submittedPrompts.push(frame.params)
          if (frame.params.text === 'Queue on gateway') return reply({ status: 'queued' })
          reply({ status: 'streaming' })
          if (frame.params.text === 'Intentional silence') {
            setImmediate(() => {
              emit('message.delta', { text: '[SI' })
              emit('message.delta', { text: 'LENT]' })
              emit('message.complete', { text: '[SILENT]', status: 'complete' })
            })
            return
          }
          if (String(frame.params?.text).includes('trigger approval and tool')) {
            setImmediate(() => {
              ws.send(JSON.stringify({
                jsonrpc: '2.0', id: 'apr-4way', method: 'approval',
                params: { session_id: 'rt-1', description: 'Run shell command', command: 'rm -rf tmp', choices: ['once', 'session', 'always', 'deny'] }
              }))
              emit('tool.start', { tool_id: 'live-tool-1', name: 'terminal', args: { command: 'ls -la', secretArg: 'private_arg_val' } })
            })
            releaseToolTurn = () => {
              emit('tool.complete', { tool_id: 'live-tool-1', name: 'terminal', result: { stdout: 'file.txt', secretOut: 'private_out_val' } })
              emit('message.delta', { text: 'Done!' })
              emit('message.complete', { text: 'Done!', status: 'complete' })
            }
            return
          }
          setImmediate(() => {
            emit('message.delta', { text: '收到附件' })
            emit('message.complete', { text: '收到附件', status: 'complete' })
          })
          return
        }
        default: return reply({})
      }
    })
  })

  await new Promise<void>((resolve, reject) => fixture.once('error', reject).listen(0, '127.0.0.1', () => resolve()))
  baseUrl = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`
})

afterAll(async () => {
  for (const ws of websocket?.clients ?? []) ws.terminate()
  websocket?.close()
  fixture?.closeAllConnections()
  fixture?.close()
  await rm(mock.path, { recursive: true, force: true })
})

const event = { sender: mock.contents, senderFrame: mock.contents.mainFrame }
const call = (channel: string, input?: unknown) => mock.handlers.get(channel)!(event, input)

it('supports attachments, four-way approvals, on-demand tool details, and all admin modules safely', async () => {
  const accountId = 'complete-it'
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, op, ...fields }) as Promise<{ ok: boolean; data?: any; message?: string }>

  expect(await call(HERMES_CHANNELS.configure, {
    accountId, baseUrl, dashboardLogin: { username: 'tao', password: 'pw', profile: 'math' }
  })).toMatchObject({ signedIn: true, dashboardProfile: 'math' })

  expect(await rpc('sessionLiveStatus', { sessionId: 'sess-1' })).toEqual({ ok: true, data: 'working' })
  expect(await rpc('sessionLiveStatus', { sessionId: 'sess-waiting' })).toEqual({ ok: true, data: 'waiting' })
  expect(await rpc('sessionLiveStatus', { sessionId: 'sess-idle' })).toEqual({ ok: true, data: 'idle' })
  expect(await rpc('sessionLiveStatus', { sessionId: 'rt-working' })).toEqual({ ok: true, data: 'idle' })
  expect(await rpc('sessionLiveStatus', { sessionId: 'sess-queued' })).toEqual({ ok: true, data: 'working' })
  expect(liveStatusScopes).toEqual(Array.from({ length: 5 }, () => ({ profile: 'math' })))
  expect(liveStatusSockets.size).toBe(1)
  expect(resumeCalls).toBe(0)

  // 1. Send image + document attachment, and image-only message with empty text
  const mixedSend = await rpc('sendMessage', {
    sessionId: 'sess-1',
    text: '请看附件',
    requestId: 'req-att',
    dashboardModel: null,
    attachments: [
      { name: 'diagram.png', mimeType: 'image/png', dataBase64: 'aW1hZ2U=' },
      { name: 'spec.txt', mimeType: 'text/plain', dataBase64: Buffer.from('hello').toString('base64') }
    ]
  })
  expect(mixedSend).toMatchObject({ ok: true, data: { text: '收到附件' } })
  expect(attachedImages[0]).toMatchObject({ filename: 'diagram.png', content_base64: 'aW1hZ2U=' })
  expect(attachedFiles[0]).toMatchObject({ name: 'spec.txt', data_url: expect.stringMatching(/^data:text\/plain;base64,/) })
  expect(submittedPrompts[0]?.text).toBe('请看附件\n\n@file:uploads/spec.txt')

  const imageOnlySend = await rpc('sendMessage', {
    sessionId: 'sess-1',
    text: '',
    requestId: 'req-img-only',
    dashboardModel: null,
    attachments: [{ name: 'photo.jpg', mimeType: 'image/jpeg', dataBase64: 'aW1hZ2U=' }]
  })
  expect(imageOnlySend.ok).toBe(true)
  expect(String(submittedPrompts[1]?.text)).toContain('photo.jpg')

  const queued = await rpc('sendMessage', { sessionId: 'sess-1', text: 'Queue on gateway', requestId: 'req-queued' })
  expect(queued).toMatchObject({ ok: true, data: { queued: true, text: '' } })
  expect(mock.contents.send.mock.calls.some(([, data]) => data?.requestId === 'req-queued' && data.type === 'delta')).toBe(false)

  // 2. Four-way approvals + on-demand tool detail without leaking into chat stream frames
  const scope = { botId: 'bot-complete', sessionId: 'sess-1', sessionKey: 'sel-1' }
  const toolTurn = rpc('sendMessage', { ...scope, text: 'trigger approval and tool', requestId: 'req-tool', dashboardModel: null })
  await vi.waitFor(() => expect(releaseToolTurn).toBeTypeOf('function'))
  const pending = await rpc('listApprovals', { scope })
  expect(pending).toMatchObject({
    ok: true,
    data: {
      requestId: 'req-tool',
      pending: [{ id: 'apr-4way', decisionOptions: ['allow_once', 'allow_session', 'allow_always', 'deny'] }]
    }
  })
  expect(await rpc('decideApproval', { scope, approvalId: 'apr-4way', approvalRunId: 'req-tool', decision: 'allow_session' })).toMatchObject({ ok: true })
  await vi.waitFor(() => expect(approvalChoices).toEqual([{ choice: 'session' }]))

  const liveDetail = await rpc('getSessionToolDetail', { sessionId: 'sess-1', toolId: 'live-tool-1' })
  expect(liveDetail).toMatchObject({ ok: true, data: { id: 'live-tool-1', name: 'terminal', arguments: expect.stringContaining('private_arg_val') } })
  releaseToolTurn!()
  expect(await toolTurn).toMatchObject({ ok: true, data: { text: 'Done!' } })
  expect(await rpc('getSessionToolDetail', { ...scope, toolId: 'live-tool-1' }))
    .toMatchObject({ ok: true, data: { output: expect.stringContaining('private_out_val') } })
  expect(await rpc('getSessionToolDetail', { ...scope, sessionId: 'draft_other', toolId: 'live-tool-1' }))
    .toEqual({ ok: true, data: null })
  expect(mock.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Hermes 需要命令审批' }))
  expect(mock.notify).toHaveBeenCalledWith({ title: 'Hermes 回复已完成', body: 'Done!' })

  const streamFrames = mock.contents.send.mock.calls.map(([, payload]) => payload).filter(p => p?.type === 'stream')
  expect(JSON.stringify(streamFrames)).not.toMatch(/private_arg_val|private_out_val/)

  const histDetail = await rpc('getSessionToolDetail', { sessionId: 'sess-1', toolId: 'hist-tool-1' })
  expect(histDetail).toMatchObject({ ok: true, data: { id: 'hist-tool-1', name: 'read_file', arguments: expect.stringContaining('README.md'), output: 'line 1\nline 2' } })
  expect(await rpc('getSessionToolHistory', { sessionId: 'sess-1', offset: 500 }))
    .toMatchObject({ ok: true, data: { rows: [{ tools: [{ id: 'older-terminal', historyOffset: 500 }] }] } })
  expect(await rpc('getSessionToolDetail', { sessionId: 'sess-1', toolId: 'older-terminal', historyOffset: 500 }))
    .toMatchObject({ ok: true, data: { arguments: expect.stringContaining('pwd'), output: '/tmp/sandbox', status: 'errored' } })
  expect(await rpc('getSessionToolDetail', { sessionId: 'sess-1', toolId: 'hidden-tool' })).toEqual({ ok: true, data: null })

  // 3. Audio, notifications, and session search/update/export
  expect(await rpc('transcribeAudio', { dataUrl: 'data:audio/webm;base64,GkXf', mimeType: 'audio/webm' }))
    .toMatchObject({ ok: true, data: { transcript: '请帮我总结今天的改动' } })
  expect(await rpc('speakText', { text: '你好' }))
    .toMatchObject({ ok: true, data: { dataUrl: 'data:audio/mpeg;base64,SUQz' } })
  expect(await rpc('setNotificationsEnabled', { accountId: '', enabled: false })).toEqual({ ok: true, data: { enabled: false } })
  expect(await rpc('setNotificationsEnabled', { accountId: '', enabled: 'false' })).toMatchObject({ ok: false })
  mock.notify.mockClear()
  expect(await rpc('sendMessage', { sessionId: 'sess-1', text: 'Silent reply' })).toMatchObject({ ok: true })
  expect(mock.notify).not.toHaveBeenCalled()
  expect(await rpc('setNotificationsEnabled', { accountId: '', enabled: true })).toEqual({ ok: true, data: { enabled: true } })
  expect(await rpc('sendMessage', { sessionId: 'sess-1', text: 'Intentional silence', requestId: 'req-intentional-silence' }))
    .toMatchObject({ ok: true, data: { text: '', silent: true } })
  const silentFrames = mock.contents.send.mock.calls.map(([, payload]) => payload)
    .filter(payload => payload?.type === 'stream' && payload.requestId === 'req-intentional-silence')
  expect(silentFrames.map(payload => [payload.text, payload.done])).toEqual([['', true]])
  expect(mock.notify).not.toHaveBeenCalled()
  mock.focused = true
  expect(await rpc('sendMessage', { sessionId: 'sess-1', text: 'Foreground reply' })).toMatchObject({ ok: true })
  mock.focused = false
  expect(mock.notify).not.toHaveBeenCalled()
  expect(await rpc('sendMessage', { sessionId: 'sess-1', text: 'Background reply' })).toMatchObject({ ok: true })
  expect(mock.notify).toHaveBeenCalledOnce()
  expect(await rpc('listSessions', { limit: 30, offset: 30 })).toMatchObject({ ok: true, data: [{ id: 'page-30' }] })
  expect(requestsLog.at(-1)?.query).toMatchObject({ profile: 'math', limit: '30', offset: '30', archived: 'include' })
  await rpc('searchSessions', { query: 'hermes', limit: 30, offset: 30 })
  expect(requestsLog.at(-1)?.query).toMatchObject({ q: 'hermes', profile: 'math', limit: '30' })
  expect(requestsLog.at(-1)?.query).not.toHaveProperty('offset')
  expect(await rpc('searchSessions', { query: 'hermes' })).toMatchObject({ ok: true, data: [{ id: 'sess-search-1', title: '架构讨论' }] })
  expect(await rpc('updateSession', { sessionId: 'sess-1', title: '新标题', pinned: true })).toMatchObject({ ok: true })
  expect(requestsLog.at(-1)?.body).toEqual({ profile: 'math', title: '新标题', pinned: true })
  expect(await rpc('updateSession', { sessionId: 'sess-managed', title: '新标题', archived: true })).toMatchObject({ ok: true })
  expect(requestsLog.at(-1)).toMatchObject({
    method: 'PATCH', route: '/api/sessions/sess-managed',
    body: { profile: 'math', title: '新标题', archived: true, request_id: expect.any(String), expected_revision: 4, expected_generation: 2 }
  })
  expect(await rpc('deleteSession', { sessionId: 'sess-managed' })).toMatchObject({ ok: true })
  expect(requestsLog.at(-1)).toMatchObject({
    method: 'DELETE', route: '/api/sessions/sess-managed',
    query: { profile: 'math', request_id: expect.any(String), expected_revision: '5', expected_generation: '2' }
  })
  expect(await rpc('deleteSession', { sessionId: 'sess-managed' })).toMatchObject({ ok: true })
  expect(requestsLog.at(-1)?.route).toBe('/api/sessions/sess-managed/mutation-snapshot')
  expect(await rpc('deleteSession', { sessionId: 'sess-busy' })).toMatchObject({ ok: false, status: 409 })
  expect(await rpc('updateSession', { sessionId: 'sess-wrong', title: '会话不匹配' })).toMatchObject({ ok: false })
  expect(requestsLog.at(-1)?.route).toBe('/api/sessions/sess-wrong/mutation-snapshot')
  expect(legacySessionDeletes).toEqual([])
  expect(await rpc('deleteSession', { sessionId: 'sess-legacy' })).toMatchObject({ ok: true })
  expect(legacySessionDeletes).toEqual([{ profile: 'math', session_id: 'sess-legacy' }])
  expect(await rpc('getSessionMessages', { sessionId: 'sess-unread', includeReadState: true })).toMatchObject({
    ok: true, data: { messages: [{ id: 'hermes_20' }, { id: 'hermes_21' }], lastReadAt: null }
  })
  expect(await rpc('markSessionRead', { sessionId: 'sess-unread', replyId: 'hermes_19' })).toMatchObject({ ok: false, status: 409 })
  expect(requestsLog.at(-1)?.route).toBe('/api/sessions/sess-unread/messages')
  expect(await rpc('markSessionRead', { sessionId: 'sess-unread', replyId: 'hermes_21' })).toMatchObject({ ok: true })
  expect(requestsLog.at(-1)).toMatchObject({
    method: 'PATCH', route: '/api/sessions/sess-unread',
    body: { profile: 'math', unread: false, request_id: expect.any(String), expected_generation: 2 }
  })
  expect(await rpc('getSessionMessages', { sessionId: 'sess-unread', includeReadState: true })).toMatchObject({
    ok: true, data: { lastReadAt: 1_780_000_000 }
  })
  expect(await rpc('exportSession', { sessionId: 'sess-1' })).toMatchObject({ ok: true, data: { filename: 'hermes-session-sess-1.json', content: expect.stringContaining('Exported') } })

  // 4. Cron full lifecycle
  expect(await rpc('listJobs')).toMatchObject({ ok: true, data: [{ id: 'job-existing', scheduleInput: 'every 30m', paused: true, repeat: 4 }] })
  expect(await rpc('listJobTargets')).toMatchObject({ ok: true, data: [{ id: 'local' }, { id: 'telegram', homeTargetSet: true }] })
  expect(await rpc('createJob', { job: { name: 'Daily', schedule: '0 9 * * *', prompt: 'summary', deliver: 'telegram' } }))
    .toMatchObject({ ok: true, data: { id: 'job-new', name: 'Daily' } })
  expect(await rpc('updateJob', { jobId: 'job-new', updates: { name: 'Daily V2' } })).toMatchObject({ ok: true, data: { name: 'Daily V2' } })
  expect(await rpc('listJobRuns', { jobId: 'job-new' })).toMatchObject({ ok: true, data: [{ id: 'run-1', status: 'success' }] })
  expect(await rpc('toggleJob', { jobId: 'job-new', pause: true })).toMatchObject({ ok: true })
  expect(await rpc('runJob', { jobId: 'job-new' })).toMatchObject({ ok: true })
  expect(await rpc('deleteJob', { jobId: 'job-new' })).toMatchObject({ ok: true })

  // 5. Gateway Memory & Profile SOUL/Rename/Delete
  const mem = await rpc('getMemoryOverview')
  expect(mem).toMatchObject({
    ok: true,
    data: {
      active: 'built-in',
      filesEditable: true,
      providers: [{ name: 'fixture-memory', status: 'ready', available: true }, { name: 'not-ready', configured: false }],
      memoryContent: '# Memory\nFact 1',
      userContent: '# User\nPref 1',
      learningNodes: [{ id: 'mem-node-1', title: '偏好中文' }]
    }
  })
  expect(await rpc('setMemoryProvider', { provider: 'fixture-memory' })).toEqual({ ok: true, data: { active: 'fixture-memory' } })
  expect(requestsLog.slice(-2)).toMatchObject([
    { method: 'PUT', route: '/api/memory/provider', query: { profile: 'math' }, body: { provider: 'fixture-memory' } },
    { method: 'GET', route: '/api/memory', query: { profile: 'math' } }
  ])
  expect(await rpc('setMemoryProvider', { provider: 'not-ready' })).toMatchObject({ ok: false, status: 400 })
  expect(await rpc('setMemoryProvider', { provider: '../outside' })).toMatchObject({ ok: false })
  expect(await rpc('setMemoryProvider', { provider: '' })).toEqual({ ok: true, data: { active: 'built-in' } })
  expect(await rpc('saveMemoryFile', { target: 'memory', content: '# Memory\nUpdated' })).toMatchObject({ ok: true })
  expect(requestsLog.at(-1)).toMatchObject({ route: '/api/fs/write-text', body: { path: '~/.hermes/profiles/math/memories/MEMORY.md', content: '# Memory\nUpdated' } })
  const writesBeforeConflict = requestsLog.filter(row => row.route === '/api/fs/write-text').length
  expect(await rpc('saveMemoryFile', { target: 'memory', content: 'Other', expectedContent: 'stale' })).toMatchObject({ ok: false, status: 409 })
  expect(requestsLog.filter(row => row.route === '/api/fs/write-text')).toHaveLength(writesBeforeConflict)
  expect(await rpc('saveLearningNode', { id: 'mem-node-1', content: 'Prefer Chinese' })).toMatchObject({ ok: true })
  expect(await rpc('deleteLearningNode', { id: 'mem-node-1' })).toMatchObject({ ok: true })
  expect(await rpc('resetMemory', { target: 'memory' })).toMatchObject({ ok: true })
  expect(await rpc('getProfileSoul')).toMatchObject({ ok: true, data: { profile: 'math', content: 'Be clear and rigorous.', description: 'Math tutor' } })
  expect(await rpc('saveProfileSoul', { content: 'New soul', description: 'Updated role' })).toMatchObject({ ok: true })
  expect(await rpc('saveProfileSoul', { description: 'Only update the role' })).toMatchObject({ ok: true })
  expect(requestsLog.at(-1)).toMatchObject({ route: '/api/profiles/math/description' })

  // 6. Skills & MCP management
  expect(await rpc('getSkillContent', { name: 'notes' })).toMatchObject({ ok: true, data: { name: 'notes', content: '# Notes\nSkill body' } })
  expect(await rpc('saveSkillContent', { name: 'notes', content: '# Notes\nV2' })).toMatchObject({ ok: true })
  expect(await rpc('createSkill', { name: 'deploy', content: '# Deploy', category: 'ops' })).toMatchObject({ ok: true })
  expect(await rpc('lockSkill', { name: 'notes', locked: true })).toMatchObject({ ok: true })
  expect(await rpc('addMcpServer', { server: { name: 'github', url: 'https://mcp.example/sse', auth: 'header', bearerToken: 'tok-1' } }))
    .toEqual({ ok: true, data: { ok: true } })
  expect(await rpc('addMcpServer', { server: { name: 'local', command: 'node', args: ['server.js'], env: { TOOL_KEY: 'fixture-env' } } }))
    .toEqual({ ok: true, data: { ok: true } })
  expect(requestsLog.at(-1)).toMatchObject({ route: '/api/mcp/servers', body: { profile: 'math', command: 'node', args: ['server.js'] } })
  expect(await rpc('testMcpServer', { name: 'github' })).toMatchObject({ ok: true, data: { ok: true, tools: ['get_issue', 'create_pr'], latencyMs: 45 } })
  expect(await rpc('removeMcpServer', { name: 'github' })).toMatchObject({ ok: true })

  // 7. Workspace files, checkpoints, logs
  expect(await rpc('listWorkspaceFiles')).toMatchObject({ ok: true, data: { path: '/workspace/demo', entries: [{ name: 'src', isDirectory: true }, { name: 'README.md', isDirectory: false }] } })
  workspaceFiles.set('notes.txt', 'relative file')
  for (workspaceCwd of ['.', undefined]) {
    expect(await rpc('listWorkspaceFiles')).toMatchObject({ ok: true, data: { path: '.', entries: [{ path: 'notes.txt' }, { path: 'src' }] } })
    expect(await rpc('readWorkspaceFile', { path: 'notes.txt' })).toMatchObject({ ok: true, data: { text: 'relative file' } })
  }
  workspaceCwd = '/workspace/demo'
  expect(await rpc('readWorkspaceFile', { path: '/workspace/demo/README.md' })).toMatchObject({ ok: true, data: { text: '# Demo\nHello' } })
  expect(await rpc('writeWorkspaceFile', { path: '/workspace/demo/README.md', content: '# Demo\nEdited' })).toMatchObject({ ok: true })
  const literal = '/workspace/demo/Report%20A.txt'
  const spaced = '/workspace/demo/Report A.txt'
  workspaceFiles.set(literal, 'Literal name')
  workspaceFiles.set(spaced, 'Other file')
  expect(await rpc('readWorkspaceFile', { path: literal })).toMatchObject({ ok: true, data: { path: literal, text: 'Literal name' } })
  expect(await rpc('writeWorkspaceFile', { path: literal, content: 'Edited literal', expected: { path: literal, text: 'Literal name' } }))
    .toMatchObject({ ok: true, data: { path: literal, text: 'Edited literal' } })
  expect(workspaceFiles.get(spaced)).toBe('Other file')
  const file = '/workspace/demo/README.md'
  const writes = requestsLog.filter(request => request.route === '/api/fs/write-text').length
  expect(await rpc('writeWorkspaceFile', { path: file, content: 'Draft', expected: { path: file, text: 'Stale baseline' } }))
    .toMatchObject({ ok: false, status: 409 })
  expect(requestsLog.filter(request => request.route === '/api/fs/write-text')).toHaveLength(writes)
  expect(await rpc('writeWorkspaceFile', { path: file, content: 'Draft', expected: { path: file, text: '# Demo\nEdited' } }))
    .toMatchObject({ ok: true, data: { path: file, text: 'Draft' } })
  expect(await rpc('listWorkspaceFiles', { mode: 'managed' }))
    .toMatchObject({ ok: true, data: { path: '/managed', entries: [{ name: 'notes.txt' }] } })
  const managed = '/managed/notes.txt'
  expect(await rpc('readWorkspaceFile', { path: managed, mode: 'managed' }))
    .toMatchObject({ ok: true, data: { text: 'Managed draft', binary: false, truncated: false } })
  expect(await rpc('writeWorkspaceFile', { path: managed, mode: 'managed', content: '托管文件新内容',
    expected: { path: managed, text: 'Managed draft' } }))
    .toMatchObject({ ok: true, data: { path: managed, text: '托管文件新内容' } })
  expect(await rpc('listCheckpoints')).toMatchObject({ ok: true, data: { totalBytes: 4096, sessions: [{ session: 'sess-1', files: 3 }] } })
  expect(await rpc('pruneCheckpoints')).toMatchObject({ ok: true, data: { pid: 412 } })
  expect(await rpc('checkpointPruneStatus', { pid: 413 })).toMatchObject({ ok: true, data: { state: 'unknown' } })
  expect(await rpc('checkpointPruneStatus', { pid: 412 })).toMatchObject({ ok: true, data: { state: 'complete', exitCode: 0 } })
  expect(await rpc('readGatewayLogs', { file: 'agent', lines: 50, search: 'gateway' })).toMatchObject({ ok: true, data: { file: 'agent', lines: ['2026-11-25 INFO gateway started', '2026-11-25 INFO tool ok'] } })

  // 8. Provider env (never leaks secrets), custom endpoints, messaging config/test, pairing, analytics
  const envList = await rpc('listProviderEnv')
  expect(envList).toMatchObject({ ok: true, data: [{ key: 'OPENAI_API_KEY', configured: true }] })
  expect(JSON.stringify(envList)).not.toContain('sk-should-never-leak')
  expect(await rpc('setProviderEnv', { key: 'ANTHROPIC_API_KEY', value: 'sk-ant-test' })).toEqual({ ok: true, data: { ok: true } })
  expect(await rpc('deleteProviderEnv', { key: 'ANTHROPIC_API_KEY' })).toMatchObject({ ok: true })
  const poolList = await rpc('listCredentialPools')
  expect(poolList).toEqual({ ok: true, data: [{ provider: 'fixture', entries: [
    { id: 'test-pool-entry', index: 1, label: 'Existing pool key', authType: 'api_key', requestCount: 7 }
  ] }] })
  expect(await rpc('addPoolCredential', { provider: '../fixture', apiKey: 'fixture-new-private-key' })).toMatchObject({ ok: false })
  expect(await rpc('addPoolCredential', { provider: 'Fixture', label: 'Additional pool key', apiKey: 'fixture-new-private-key' }))
    .toEqual({ ok: true, data: { ok: true } })
  expect(requestsLog.at(-1)).toMatchObject({
    method: 'POST', route: '/api/credentials/pool', query: { profile: 'math' },
    body: { provider: 'fixture', label: 'Additional pool key', api_key: 'fixture-new-private-key' }
  })
  const refreshedPool = await rpc('listCredentialPools')
  expect(refreshedPool.data[0].entries).toHaveLength(2)
  expect(JSON.stringify(refreshedPool)).not.toMatch(/fixture-(?:redacted-preview|new-private-key|private-existing-key)/)

  expect(await rpc('listCustomEndpoints')).toMatchObject({ ok: true, data: [{ id: 'ep-1', name: 'Local vLLM', active: true }] })
  expect(await rpc('saveCustomEndpoint', { endpoint: { name: 'Custom', baseUrl: 'https://api.example/v1', model: 'm1', apiKey: 'k1', makeDefault: true } }))
    .toEqual({ ok: true, data: { ok: true } })
  expect(await rpc('saveCustomEndpoint', { endpoint: { id: 'ep-1', name: 'New host', baseUrl: 'https://api.example/v1', model: 'm1' } }))
    .toMatchObject({ ok: false })
  expect(requestsLog.at(-1)).toMatchObject({ route: '/api/providers/custom-endpoints', method: 'GET' })
  expect(await rpc('activateCustomEndpoint', { endpointId: 'ep-1' })).toMatchObject({ ok: true })
  expect(await rpc('deleteCustomEndpoint', { endpointId: 'ep-1' })).toMatchObject({ ok: true })

  expect(await rpc('saveMessagingChannelConfig', { channel: 'telegram', enabled: true, env: { TELEGRAM_BOT_TOKEN: 'bot-tok' } }))
    .toEqual({ ok: true, data: { ok: true } })
  expect(await rpc('testMessagingChannel', { channel: 'telegram' })).toMatchObject({ ok: true })
  expect(await rpc('listPairings')).toMatchObject({ ok: true, data: [
    { platform: 'telegram', userId: 'u-1', code: '123456', status: 'pending' },
    { platform: 'telegram', userId: 'u-2', username: 'bob', requestId: 'pairing-2', status: 'pending' }
  ] })
  expect(await rpc('decidePairing', { action: 'approve', platform: 'telegram', code: '123456' })).toMatchObject({ ok: true })
  expect(await rpc('decidePairing', { action: 'approve', platform: 'telegram', requestId: 'pairing-2' })).toMatchObject({ ok: true })
  expect(requestsLog.at(-1)?.body).toEqual({ platform: 'telegram', request_id: 'pairing-2', profile: 'math' })
  expect(await rpc('decidePairing', { action: 'revoke', platform: 'telegram', userId: 'u-1' })).toMatchObject({ ok: true })

  expect(await rpc('getAnalytics', { days: 30 })).toMatchObject({
    ok: true,
    data: {
      periodDays: 30,
      totals: { inputTokens: 12000, outputTokens: 3400, costUsd: 0.42, apiCalls: 18 },
      models: [{ model: 'claude-sonnet', provider: 'anthropic' }],
      daily: [{ date: '2026-12-09', inputTokens: 12000, outputTokens: 3400, apiCalls: 18 }]
    }
  })

  expect(await rpc('renameProfile', { newName: 'math-v2' })).toMatchObject({ ok: true, data: { name: 'math-v2' } })
  expect(await call(HERMES_CHANNELS.authStatus, accountId)).toMatchObject({ dashboardProfile: 'math-v2', signedIn: true })
  expect(await rpc('deleteProfile')).toMatchObject({ ok: true })
  expect(requestsLog.at(-1)).toMatchObject({ route: '/api/profiles/math-v2' })
  expect(await call(HERMES_CHANNELS.authStatus, accountId)).toMatchObject({ signedIn: false })
  await call(HERMES_CHANNELS.clearAuth, accountId)
})

it.each(['direct', 'legacy'] as const)('keeps confirmed %s approvals when optional replay fails', async mode => {
  const accountId = `failed-replay-${mode}`
  const rpc = (op: string, fields: object) => call(HERMES_CHANNELS.rpc, { accountId, op, ...fields }) as Promise<{
    ok: boolean
    data?: { requestId?: string }
  }>
  expect(await call(HERMES_CHANNELS.configure, {
    accountId, baseUrl, dashboardLogin: { username: 'tao', password: 'pw', profile: 'math' }
  })).toMatchObject({ signedIn: true, dashboardProfile: 'math' })
  // Match an imported Bot, whose account is already bound to the credential owner.
  await bindDashboardProfiles(accountId, getHermesAccountRevision(accountId), [])
  const scope = { botId: 'external-bot', sessionId: 'sess-waiting', sessionKey: 'selection' }
  const list = () => rpc('listApprovals', { scope, restore: true })
  const decisionsBefore = replayDecisions.length
  legacyReplay = mode === 'legacy'
  replayFails = true
  try {
    replayApproval = { request_id: 'replay-failed', command: 'pwd', description: 'List current location', choices: ['once', 'deny'] }
    const restored = await list()
    expect(restored, JSON.stringify(restored)).toMatchObject({ ok: true, data: { pending: [
      { id: 'replay-failed', detail: 'pwd', decisionOptions: ['allow_once', 'deny'] }
    ] } })
    expect(replayDecisions).toHaveLength(decisionsBefore)
    expect(await rpc('decideApproval', {
      scope, approvalRunId: restored.data?.requestId, approvalId: 'replay-failed', decision: 'allow_once'
    })).toMatchObject({ ok: true })
    expect(replayDecisions.slice(decisionsBefore)).toEqual([mode === 'legacy'
      ? { profile: 'math', session_id: 'rt-waiting', request_id: 'replay-failed', choice: 'once' }
      : { profile: 'math', session_id: 'sess-waiting', prompt_id: 'replay-failed', choice: 'once', execution_generation: replayGeneration }
    ])

    replayApproval = { request_id: 'details-only', kind: 'network', description: 'Network approval details', choices: ['deny'] }
    expect(await list()).toEqual({ ok: true, data: { pending: [], waitingActions: ['Network approval details'] } })

    replayApproval = undefined
    expect(await list()).toMatchObject({ ok: false, status: -32603 })
  } finally {
    replayDecisions.length = decisionsBefore
    replayApproval = undefined
    replayFails = false
    legacyReplay = false
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('restores scoped approvals without a local send and verifies the exact pending prompt when deciding', async () => {
  const accountId = 'restored-approvals'
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, op, ...fields }) as Promise<{
    ok: boolean
    data?: { requestId?: string; pending?: unknown[] }
  }>
  expect(await call(HERMES_CHANNELS.configure, {
    accountId, baseUrl, dashboardLogin: { username: 'tao', password: 'pw', profile: 'math' }
  })).toMatchObject({ signedIn: true, dashboardProfile: 'math' })
  const scope = { botId: 'external-bot', sessionId: 'sess-waiting', sessionKey: 'selection' }
  const submissionsBeforeBusy = submittedPrompts.length
  expect(await rpc('sendMessage', { sessionId: scope.sessionId, text: 'Would be queued', requestId: 'busy-turn' }))
    .toMatchObject({ ok: false, status: 409, code: 'session-busy' })
  expect(submittedPrompts).toHaveLength(submissionsBeforeBusy)
  const approval = { request_id: 'restored-1', command: 'pwd', description: 'List current location', choices: ['once', 'deny'] }
  replayApproval = approval
  const previousResumes = resumeCalls
  expect(await rpc('listApprovals', { scope })).toEqual({ ok: true, data: { pending: [] } })
  expect(await rpc('listApprovals', { scope: { ...scope, sessionId: 'sess-idle' }, restore: true }))
    .toEqual({ ok: true, data: { pending: [] } })
  const restored = await rpc('listApprovals', { scope, restore: true })
  expect(restored).toMatchObject({ ok: true, data: { pending: [{ id: 'restored-1', detail: 'pwd', decisionOptions: ['allow_once', 'deny'] }] } })
  expect(resumeCalls).toBe(previousResumes)
  expect(replayDecisions).toHaveLength(0)
  const decision = { scope, approvalRunId: restored.data?.requestId, approvalId: 'restored-1', decision: 'allow_once' }
  expect(await rpc('decideApproval', { ...decision, scope: { ...scope, sessionId: 'sess-idle' } })).toMatchObject({ ok: false })
  expect(await rpc('decideApproval', { ...decision, decision: 'allow_always' })).toMatchObject({ ok: false })
  expect(replayDecisions).toHaveLength(0)
  expect(await rpc('decideApproval', decision)).toMatchObject({ ok: true })
  expect(replayDecisions).toEqual([{ profile: 'math', session_id: 'sess-waiting', prompt_id: 'restored-1',
    choice: 'once', execution_generation: 4 }])
  expect(await rpc('listApprovals', { scope, restore: true })).toEqual({ ok: true, data: { pending: [] } })

  // The same scope cannot resolve a card cancelled between list and attach.
  replayApproval = { ...approval, request_id: 'restored-2' }
  const next = await rpc('listApprovals', { scope, restore: true })
  obsoleteOnResume = true
  try {
    expect(await rpc('decideApproval', { ...decision, approvalRunId: next.data?.requestId, approvalId: 'restored-2' }))
      .toMatchObject({ ok: false })
    expect(replayDecisions).toHaveLength(1)
  } finally {
    obsoleteOnResume = false
  }

  legacyReplay = true
  try {
    replayApproval = { ...approval, request_id: 'restored-legacy-1', choices: undefined, allow_session: false, allow_permanent: false }
    const resumesBeforeLegacy = resumeCalls
    const legacy = await rpc('listApprovals', { scope, restore: true })
    expect(legacy).toMatchObject({ ok: true, data: { pending: [{ id: 'restored-legacy-1', detail: 'pwd', decisionOptions: ['allow_once', 'deny'] }] } })
    expect(await rpc('decideApproval', { ...decision, approvalRunId: legacy.data?.requestId, approvalId: 'restored-legacy-1' }))
      .toMatchObject({ ok: true })
    expect(resumeCalls).toBe(resumesBeforeLegacy)
    expect(replayDecisions.at(-1)).toEqual({ profile: 'math', session_id: 'rt-waiting',
      request_id: 'restored-legacy-1', choice: 'once' })
  } finally {
    legacyReplay = false
  }

  replayApproval = { request_id: 'network-1', kind: 'network', description: 'Allow network access?',
    host: 'example.test', choices: ['once', 'deny', 'always'] }
  expect(await rpc('listApprovals', { scope, restore: true })).toMatchObject({ ok: true, data: { pending: [
    { id: 'network-1', detail: 'example.test', decisionOptions: ['allow_once', 'deny', 'allow_always'] }
  ] } })
  replayApproval = { request_id: 'folder-1', kind: 'access', description: 'Allow folder access?',
    path: '/fixture/project', access: 'read_write', risk: 'Writes may modify files', choices: ['deny', 'once'] }
  expect(await rpc('listApprovals', { scope, restore: true })).toMatchObject({ ok: true, data: { pending: [
    { id: 'folder-1', detail: '/fixture/project\n读取和写入\nWrites may modify files', decisionOptions: ['deny', 'allow_once'] }
  ] } })
  replayApproval = undefined
  expect(await rpc('listApprovals', { scope, restore: true })).toEqual({ ok: true, data: { pending: [] } })

  openRequests = [
    { method: 'clarify', params: { session_id: 'rt-waiting', questions: [{ question: 'Which file should I read?' }] } },
    { method: 'clarify', params: { session_id: 'rt-waiting', question: 'Which version?' } },
    { method: 'approval', params: { session_id: 'rt-waiting', kind: 'network', description: 'Allow network access?', host: 'example.test' } },
    { method: 'clarify', params: { session_id: 'sess-idle', questions: [{ question: 'Another session' }] } }
  ]
  expect(await rpc('listApprovals', { scope, restore: true })).toEqual({
    ok: true, data: { pending: [], waitingActions: ['Which file should I read?', 'Which version?', 'Allow network access?', 'example.test'] }
  })

  // 10. Model aliases (model_aliases + model.aliases, masked api_key) and official MCP catalog
  const initialAliases = await rpc('listModelAliases')
  expect(initialAliases).toEqual({
    ok: true,
    data: [
      { alias: 'ds-flash', source: 'model.aliases', model: 'deepseek-v4-flash', provider: 'deepseek', hasApiKey: false },
      { alias: 'quick', source: 'model.aliases', model: 'qwen-plus', provider: 'openrouter', hasApiKey: true }
    ]
  })
  expect(JSON.stringify(initialAliases)).not.toContain('sk-alias-secret')

  const savedAlias = await rpc('saveModelAlias', {
    alias: { alias: 'work-qwen', model: 'qwen-max', provider: 'custom', baseUrl: 'https://llm.local/v1', apiKey: 'sk-work-secret' }
  })
  expect(savedAlias).toMatchObject({ ok: true, data: { ok: true } })
  expect((savedAlias.data as { aliases: unknown[] }).aliases).toContainEqual(expect.objectContaining({
    alias: 'work-qwen', source: 'model_aliases', model: 'qwen-max', provider: 'custom', baseUrl: 'https://llm.local/v1', hasApiKey: true
  }))
  expect(JSON.stringify(savedAlias)).not.toContain('sk-work-secret')

  const mcpCatalog = await rpc('listMcpCatalog')
  expect(mcpCatalog).toMatchObject({
    ok: true,
    data: {
      entries: [{
        name: 'context7',
        transport: 'stdio',
        installUrl: 'https://github.com/upstash/context7.git',
        bootstrap: ['npm install', 'npm run build'],
        needsInstall: true,
        installed: false
      }],
      diagnostics: []
    }
  })
  expect(await rpc('installMcpCatalogEntry', { name: 'context7', env: { CONTEXT7_API_KEY: 'ctx-key' }, enable: true }))
    .toEqual({ ok: true, data: { ok: true, name: 'context7', background: true, action: 'mcp-install-context7' } })

})
