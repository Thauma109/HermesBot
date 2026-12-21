import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { HERMES_CHANNELS, type HermesAuthStatus } from '@shared/ipc'
import type { HermesProfileView } from '@shared/ipc'
import { HERMES_REDIRECT_LIMIT_TEXT } from '@shared/hermesChatVisibility'
import { registerHermesIpc } from './hermesIpc'
import { getHermesAccountMetadata, getDashboardCredential, getHermesAccountRevision, updateDashboardProfileBinding } from './hermesStore'
import { setDashboardAccess } from './hermesDashboardAccount'
import { hasStructuredTranscriptAttachment } from './hermesTranscriptMapper'

const mock = vi.hoisted(() => ({
  path: '',
  handlers: new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>(),
  contents: { mainFrame: { url: 'file:///app/index.html' }, isDestroyed: () => false, send: vi.fn() },
  beforeProxyLookup: undefined as ((accountId: string) => Promise<void>) | undefined,
  downloadDestination: undefined as string | undefined,
  beforeSaveDialog: undefined as (() => Promise<void>) | undefined,
  proxy: false
}))
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: mock.contents }] },
  ipcMain: { handle: (name: string, fn: never) => mock.handlers.set(name, fn) },
  app: { getPath: () => mock.path },
  dialog: { showSaveDialog: async () => {
    await mock.beforeSaveDialog?.()
    return { canceled: !mock.downloadDestination, filePath: mock.downloadDestination }
  } },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`encrypted:${value}`),
    decryptString: (value: Buffer) => value.toString().slice('encrypted:'.length)
  }
}))
vi.mock('../accountProxy', () => ({
  clearProxyConfig: vi.fn(),
  loadAccountProxyUrl: async (accountId: string) => {
    if (mock.beforeProxyLookup) await mock.beforeProxyLookup(accountId)
    return mock.proxy ? 'http://example.com' : undefined
  }
}))

let fixture: Server
let websocket: WebSocketServer
let baseUrl: string
let authState = ''
let ticket = 0
let refreshes = 0
const scopedProfiles: unknown[] = []
const openTickets = new Set<string>()
const seen: string[] = []
const settingsWrites: unknown[] = []
let releaseSteerPrompt: (() => void) | undefined
let completeSteerTurn: (() => void) | undefined
let streamFixture: { second: () => void; finish: () => void } | undefined
let subagentFixture: { complete: () => void; finish: () => void } | undefined
let subagentRoster: unknown[] | undefined
let subagentReads = 0
type BackgroundGatewayReply = { result: object } | { error: { code: number; message?: string; data?: object } }
let backgroundGateway: ((method: string, params: Record<string, unknown>, send: (reply: BackgroundGatewayReply) => void,
  socket: import('ws').WebSocket) => void) | undefined
let backgroundHistory: ((profile: string, offset: number) => unknown[]) | undefined
let backgroundHistorySession = 'details-stored'
type RedirectedLogReply = { status?: number; body: unknown }
let redirectedLog: ((query: URLSearchParams) => RedirectedLogReply | Promise<RedirectedLogReply>) | undefined
let releaseObservedAdmission: (() => void) | undefined
let releaseStreamAck: (() => void) | undefined
let canonicalApprovalFixture: { settle: () => void; finish: () => void } | undefined
const canonicalApprovalDecisions: unknown[] = []
const steerRequests: unknown[] = []
const redirectRequests: unknown[] = []
const promptRequests: Array<{ session_id: string; text: string; queued?: boolean }> = []
const correctionEpoch = 73
let correctionRace: {
  sessionId: string; status?: 'idle' | 'working'; verdict: 'stale' | 'not-delivered' | 'rejected-no-flag' | 'unconfirmed';
  finish?: boolean; respond?: () => void; readIdle?: () => void; holdIdle?: boolean; idleReads: number; socketClosed?: boolean
} | undefined
let forwardedSteer: { start: () => void; finish: () => void; activeAdmission?: string; received: string[] } | undefined
let finishRedirectStream: (() => void) | undefined
const cancelRequests: unknown[] = []
const interruptRequests: unknown[] = []
const approvalReplies: unknown[] = []
const selectedModels: string[] = []
const reasoningChoices: string[] = []
const imageUploads: string[] = []
const sessionResumes: string[] = []
const quotaUsageCommands: unknown[] = []
const sessionQuotaRequests: unknown[] = []
let sendSocket: import('ws').WebSocket | undefined
let sendSocketCapabilities = 0
const compressionRequests: Record<string, unknown>[] = []
let noCompressionNeeded = false
let channelEnabled = true
let channelRequest: ((method: string, respond: (data: unknown, status?: number) => void) => void) | undefined
const studyNote = '/root/study/materials/复盘/807第二次大复盘 | 70分钟讲课单.md'
const studyZip = '/root/study/materials/复盘/模拟复盘_课堂资料包.zip'
const opsNotebook = '/root/ops/creative-studio-bootstrap/生成平台.ipynb'
const pngData = 'data:image/png;base64,aW1hZ2U='
let expandedRoster = false
let testTurns = 90
const testApprovalModes = new Map<string, string>()
type ApprovalWrite = { mode: string; profile: string; accept: () => void; reject: () => void }
let holdApprovalWrite: ((request: ApprovalWrite) => boolean) | undefined
let testReasoningOverrides: Record<string, unknown> = {}
let testProfileProvider = 'test-provider'
const terminalSettings = {
  backend: 'docker', timeout: 120, docker_image: 'example/terminal:stable', docker_volumes: ['/data:/data:ro'],
  vercel_runtime: 'node24', vercel_image: 'example/vercel:stable'
}
let testMcpEnabled = true
let unavailableCapability: string | undefined
let delayedTranscript: ((reply: () => void) => void) | undefined
let delayedToolPage: ((reply: () => void) => void) | undefined
let toolHistoryDeleted = false
let delayedQuota: ((reply: () => void) => void) | undefined
let delayedStats: ((reply: () => void) => void) | undefined
let catalogQuota: (() => object) | undefined
const quotaCatalogRequests: Array<{ profile: string | null; refresh: string | null }> = []
let quotaOverviewCatalog: { providers?: object[]; status?: number; receive?: (reply: () => void) => void } | undefined
let contextTurn: { compact: () => void; finish: () => void } | undefined
const issue = (index: number) => ({ access_token: `access-${index}`, refresh_token: `refresh-${index}`, expires_at: Date.now() / 1000 + 900 })

beforeAll(async () => {
  mock.path = await mkdtemp(join(tmpdir(), 'hermes-bot-dashboard-test-'))
  registerHermesIpc(() => ({ webContents: mock.contents, isDestroyed: () => false }) as never)
  fixture = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const route = url.pathname
    seen.push(route)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
    const json = (data: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (route === unavailableCapability) return json({}, 404)
    switch (route) {
      case '/api/fs/read-text': {
        const reply = await redirectedLog?.(url.searchParams)
        return reply ? json(reply.body, reply.status ?? 200) : json({}, 404)
      }
      case '/api/sessions/details-stored/messages':
        return json({ session_id: backgroundHistorySession, profile: url.searchParams.get('profile'),
          messages: backgroundHistory?.(url.searchParams.get('profile') ?? '', Number(url.searchParams.get('offset'))) ?? [] })
      case '/api/sessions/tool-cache-test/mutation-snapshot':
        return json({ exists: !toolHistoryDeleted, session_id: 'tool-cache-test', runtime_revision: 7, runtime_generation: 3 })
      case '/api/sessions/tool-cache-test':
        if (req.method !== 'DELETE') return json({}, 404)
        toolHistoryDeleted = true
        return json({ ok: true })
      case '/api/sessions/tool-cache-test/messages': {
        if (toolHistoryDeleted) return json({}, 404)
        const reply = () => json({ messages: [
          { id: 1, role: 'assistant', tool_calls: [{ id: 'tool-fixture', function: { name: 'read', arguments: '{}' } }] },
          { id: 2, role: 'tool', tool_call_id: 'tool-fixture', content: 'saved fixture output' }
        ] })
        return delayedToolPage ? delayedToolPage(reply) : reply()
      }
      case '/api/sessions/old-session/mutation-snapshot':
        return url.searchParams.get('profile') === 'math' ? json({ exists: true, session_id: 'old-session',
          runtime_revision: 7, runtime_generation: 3 }) : json({}, 400)
      case '/api/sessions/canonical-session':
      case '/api/sessions/pinned-session':
        return json({ title: 'Bot Chat', model: 'past-fallback', billing_provider: 'past-provider',
          model_config: { model: 'stale-pick', gateway_runtime: { model: 'stale-pick', provider: 'second-provider' },
            composer_override_profile: { model: route.includes('pinned') ? 'configured-model' : 'previous-config', provider: 'test-provider' },
            reasoning_config: { effort: 'xhigh' } } })
      case '/api/sessions/malformed/messages':
        return json({ messages: { unrelated: true } })
      case '/api/sessions/detached-delegation/messages':
        return json({ messages: [
          { role: 'user', display_kind: 'async_delegation_complete', content: '--- ✗ TASK 2/2: 缺少图片\n--- ✓ TASK 1/2: 核对目录',
            display_metadata: JSON.stringify({ delegation_id: 'wanted-batch', task_count: 2, completed_count: 1, failed_count: 1 }) },
          { role: 'user', display_kind: 'async_delegation_complete',
            display_metadata: { delegation_id: 'previous-batch', task_count: 1, completed_count: 1 } }
        ] })
      case '/api/sessions/delayed/messages':
        return delayedTranscript?.(() => json({ messages: [{ id: 2, role: 'assistant', content: 'delayed fixture' }] }))
      case '/api/sessions/old-session':
        return url.searchParams.get('profile') === 'math' ? json({ model: 'past-fallback', billing_provider: 'past-provider', model_config: JSON.stringify({ gateway_runtime: { model: 'active-model', provider: 'active-provider' }, provider: 'old-provider' }) }) : json({}, 400)
      case '/api/sessions/legacy-session':
      case '/api/sessions/catalog-quota':
        return url.searchParams.get('profile') === 'math' ? json({ model: 'past-fallback', billing_provider: 'past-provider',
          model_config: { gateway_runtime: { model: 'session-model', provider: route.endsWith('catalog-quota') ? 'openai-codex' : 'absent-provider' } }
        }) : json({}, 404)
      case '/api/fs/read-data-url':
        if (req.headers.authorization !== 'Bearer access-' + refreshes) return json({}, 401)
        if (url.searchParams.get('profile') !== 'math') return json({}, 400)
        if (url.searchParams.get('session_id') === 'cross-media' &&
            ['/root/.hermes/telegram/diagram.png', '/root/.hermes/profiles/math/image_cache/plot.png'].includes(url.searchParams.get('path') || ''))
          return json({ dataUrl: pngData })
        if (url.searchParams.get('session_id') === 'study-files' && url.searchParams.get('path') === '/workspace/chart (1).png')
          return json({ dataUrl: pngData })
        if (url.searchParams.get('session_id') === 'old-session' && url.searchParams.get('path') === '/root/.hermes/profiles/math/uploads/chart (1).png')
          return json({ dataUrl: pngData })
        return json({}, 400)
      case '/api/sessions/study-files/messages':
        if (url.searchParams.get('profile') !== 'math') return json({}, 404)
        return json({ messages: [
          { id: 13, role: 'assistant', content: '讲课单：' + '`' + studyNote + '`' },
          { id: 14, role: 'user', content: '`' + studyNote + '`' },
          { id: 15, role: 'assistant', content: '示例：普通代码' },
          { id: 16, role: 'assistant', content: '压缩包已打好。\nMEDIA:' + studyZip },
          { id: 17, role: 'assistant', content: '```text\nMEDIA:' + studyZip + '\n```' },
          { id: 18, role: 'user', content: 'MEDIA:' + studyZip },
          { id: 19, role: 'assistant', content: '生成好了：\nMEDIA:' + opsNotebook },
          { id: 20, role: 'assistant', content: '示例：\n```text\nMEDIA:/root/.ssh/id_rsa\n<video src="/etc/passwd"></video>\n```' },
          { id: 21, role: 'assistant', content: '图表已生成：\n![图表](/workspace/chart%20%281%29.png)' },
          { id: 22, role: 'user', content: '![spoof](/Users/victim/Desktop/secret.png)' }
        ] })
      case '/api/sessions/cross-media/messages': {
        if (req.headers.authorization !== 'Bearer access-' + refreshes || url.searchParams.get('profile') !== 'math') return json({}, 401)
        const offset = Number(url.searchParams.get('offset') || '0')
        if (offset === 500) {
          return json({ messages: [
            { id: 10, role: 'assistant', content: 'Old ref: `/root/study/materials/old/note.md`' }
          ] })
        }
        const page: Array<Record<string, unknown>> = Array.from({ length: 497 }, (_, i) => ({ id: 400 + i, role: 'assistant', content: `filler-${i}` }))
        page.push(
          { id: 903, role: 'assistant', content: [
            'MEDIA:workspace/reports/summary.pdf',
            '![曲线](/root/.hermes/profiles/math/image_cache/plot.png)',
            'MEDIA:/root/.hermes/profiles/math/cache/scratch/job/result.zip'
          ].join('\n') },
          {
            id: 901,
            role: 'user',
            author: { id: 'bot:ops', name: 'Ops', handle: 'ops', is_bot: true },
            content: '中继附件',
            attachments: [{ path: '/root/.hermes/profiles/ops/attachments/relay.pdf', name: 'relay.pdf', mime_type: 'application/pdf' }]
          },
          {
            id: 902,
            role: 'user',
            content: [
              { type: 'audio', path: '/root/.hermes/telegram/voice.ogg', name: 'voice.ogg', mime_type: 'audio/ogg' },
              { type: 'image_url', image_url: { url: '/root/.hermes/telegram/diagram.png' } }
            ]
          }
        )
        return json({ messages: page })
      }
      case '/api/sessions/other-cross/messages':
        if (req.headers.authorization !== 'Bearer access-' + refreshes) return json({}, 401)
        return json({ messages: [{ id: 901, role: 'user', content: 'unrelated session' }] })
      case '/api/files/read': {
        if (req.headers.authorization !== 'Bearer access-' + refreshes) return json({}, 401)
        if (url.searchParams.get('profile') !== 'math') return json({}, 400)
        if (url.searchParams.get('path') === '/managed/over-limit.bin') {
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(256 * 1024 * 1024) })
          res.flushHeaders()
          return
        }
        if (url.searchParams.get('path') === '/managed/photo.bin') {
          return json({
            path: '/managed/photo.bin',
            size: 4,
            mime_type: 'application/octet-stream',
            data_url: 'data:application/octet-stream;base64,' + Buffer.from([1, 2, 3, 4]).toString('base64')
          })
        }
        return json({}, 404)
      }
      case '/api/fs/download': {
        if (req.headers.authorization === 'Bearer access-' + refreshes && url.searchParams.get('profile') === 'math' &&
            url.searchParams.get('session_id') === 'cross-media') {
          const p = url.searchParams.get('path')
          if (p === '/root/.hermes/profiles/math/cache/scratch/job/result.zip') {
            res.writeHead(200, { 'content-type': 'application/zip' })
            return res.end('job-zip')
          }
          if (p === 'workspace/reports/summary.pdf') {
            res.writeHead(200, { 'content-type': 'application/pdf' })
            return res.end('workspace-pdf')
          }
          if (p === '/root/.hermes/profiles/ops/attachments/relay.pdf') {
            res.writeHead(200, { 'content-type': 'application/pdf' })
            return res.end('relay-pdf')
          }
          if (p === '/root/.hermes/telegram/voice.ogg') {
            res.writeHead(200, { 'content-type': 'audio/ogg' })
            return res.end('voice-ogg')
          }
          if (p === '/root/study/materials/old/note.md') {
            res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' })
            return res.end('# Old note')
          }
        }
        if (req.headers.authorization === 'Bearer access-' + refreshes && url.searchParams.get('profile') === 'math' &&
            url.searchParams.get('path') === '/workspace/demo/archive.bin') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' })
          return res.end(Buffer.from([0xde, 0xad, 0xbe, 0xef]))
        }
        if (req.headers.authorization === 'Bearer access-' + refreshes && url.searchParams.get('profile') === 'math' &&
            url.searchParams.get('session_id') === 'study-files' && url.searchParams.get('path') === studyNote) {
          res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' })
          return res.end('mock study note')
        }
        if (req.headers.authorization === 'Bearer access-' + refreshes && url.searchParams.get('profile') === 'math' &&
            url.searchParams.get('session_id') === 'study-files' && url.searchParams.get('path') === studyZip) {
          res.writeHead(200, { 'content-type': 'application/zip' })
          return res.end(Buffer.from([0x50, 0x4b, 0xff, 0x00]))
        }
        if (req.headers.authorization === 'Bearer access-' + refreshes && url.searchParams.get('profile') === 'math' &&
            url.searchParams.get('session_id') === 'study-files' && url.searchParams.get('path') === opsNotebook) {
          res.writeHead(200, { 'content-type': 'application/octet-stream' })
          return res.end('{"cells":[{"cell_type":"markdown","source":["# Colab"]},{"cell_type":"code","source":["print(1)"]}]}')
        }
        if (req.headers.authorization !== 'Bearer access-' + refreshes || url.searchParams.get('profile') !== 'math' ||
            url.searchParams.get('session_id') !== 'old-session') return json({}, 401)
        if (url.searchParams.get('path') === '/root/.hermes/profiles/math/cache/scratch/job/result.zip') {
          res.writeHead(200, { 'content-type': 'application/zip' })
          return res.end(Buffer.from([0x50, 0x4b, 0xff, 0x00]))
        }
        if (url.searchParams.get('path') !== '/root/.hermes/profiles/math/attachments/fixture notes.txt') return json({}, 404)
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
        return res.end('fixture file')
      }
      case '/api/messaging/platforms':
      case '/api/messaging/platforms/telegram':
      case '/api/config':
      case '/api/model/auxiliary':
      case '/api/model/set':
      case '/api/skills/toggle':
      case '/api/tools/toolsets/terminal':
      case '/api/mcp/servers':
      case '/api/mcp/servers/test-mcp/enabled': {
        if (req.headers.authorization !== 'Bearer access-' + refreshes) return json({}, 401)
        const profile = url.searchParams.get('profile') ?? ''
        if (profile !== 'math' && (route !== '/api/config' || !testApprovalModes.has(profile))) return json({}, 400)
        if (req.method !== 'GET') {
          if (payload.profile !== profile) return json({}, 400)
          settingsWrites.push({ route, payload })
        }
        if (channelRequest && route.startsWith('/api/messaging/platforms')) return channelRequest(req.method!, json)
        if (route === '/api/messaging/platforms') return json({ platforms: [
          { id: 'telegram', name: 'Telegram', configured: true, enabled: channelEnabled,
            state: channelEnabled ? 'connected' : 'disabled', env_vars: [{ value: 'fixture-channel-private' }] }
        ] })
        if (route === '/api/messaging/platforms/telegram') channelEnabled = payload.enabled
        if (route === '/api/config') {
          const currentApprovalMode = testApprovalModes.get(profile)
          if (req.method === 'GET') return json({
            agent: { max_turns: testTurns, reasoning_effort: 'medium', reasoning_overrides: testReasoningOverrides },
            approvals: currentApprovalMode === undefined ? undefined : { mode: currentApprovalMode, timeout: 120 },
            model: { default: 'configured-model', provider: testProfileProvider },
            memory: { memory_enabled: true }, terminal: terminalSettings,
            stt: { enabled: true }, provider_token: 'fixture-private-config'
          })
          if (payload.config.agent?.max_turns !== undefined) testTurns = payload.config.agent.max_turns
          const mode = payload.config.approvals?.mode
          if (typeof mode === 'string') {
            const accept = () => { testApprovalModes.set(profile, mode); json({ ok: true }) }
            if (!holdApprovalWrite?.({ mode, profile, accept, reject: () => json({ ok: false }) })) accept()
            return
          }
          Object.assign(terminalSettings, payload.config.terminal)
        }
        if (route === '/api/model/auxiliary') return json({
          tasks: [{ task: 'vision', provider: 'auto', model: '', base_url: 'fixture-private-endpoint' }]
        })
        if (route === '/api/model/set' && !payload.confirm_expensive_model) return json({
          ok: false, confirm_required: true, confirm_message: 'Confirm test model'
        })
        if (route === '/api/mcp/servers') return json({ servers: [
          { name: 'test-mcp', enabled: testMcpEnabled, env: { API_TOKEN: 'fixture-mcp-token' } }
        ] })
        if (route === '/api/mcp/servers/test-mcp/enabled') testMcpEnabled = payload.enabled
        return json({ ok: true })
      }
      case '/api/model/options': {
        if (req.headers.authorization !== 'Bearer access-' + refreshes) return json({}, 401)
        if (url.searchParams.get('profile') !== 'math') return json({}, 404)
        if (url.searchParams.get('explicit_only') !== '1') return json({}, 400)
        if (quotaOverviewCatalog) {
          quotaCatalogRequests.push({ profile: url.searchParams.get('profile'), refresh: url.searchParams.get('refresh') })
          const catalog = quotaOverviewCatalog
          const reply = () => json({
            model: 'gemini-4-hydrogen', provider: 'google-ai-ultra', providers: catalog.providers
          }, catalog.status)
          return catalog.receive ? catalog.receive(reply) : reply()
        }
        return json({ model: 'test-model', provider: 'test-provider', providers: [
          { slug: 'test-provider', name: 'Test Provider', models: ['test-model', 'not-served'], unavailable_models: ['not-served'] },
          { slug: 'second-provider', name: 'Second Provider', models: ['test-model'] },
          { slug: 'unconfigured', authenticated: false, models: ['invisible'] },
          ...(catalogQuota ? [
            { slug: 'past-provider', usage: { windows: [{ label: 'Weekly', used_percent: 8 }] } },
            { slug: 'openai-codex', ...catalogQuota() }
          ] : [])
        ] })
      }
      case '/api/auth/providers': return json({ providers: [{ name: 'basic', supports_password: true }] })
      case '/auth/native/authorize':
        authState = url.searchParams.get('state') || ''
        res.writeHead(302, { location: '/login', 'set-cookie': 'hermes_session_pkce=fixture; HttpOnly' })
        return res.end()
      case '/auth/password-login':
        if (req.headers.cookie !== 'hermes_session_pkce=fixture' || payload.username !== 'test' || payload.password !== 'fixture-only-secret')
          return json({}, 401)
        return json({ ok: true, next: `http://127.0.0.1/hermes-bot-dashboard-login?state=${authState}&code=stub-code` })
      case '/auth/native/token':
        if (payload.code !== 'stub-code') return json({}, 401)
        return json(issue(0))
      case '/auth/native/refresh':
        if (payload.refresh_token !== `refresh-${refreshes}`) return json({}, 401)
        return json(issue(++refreshes))
      case '/api/skills':
      case '/api/tools/toolsets':
        if (req.headers.authorization !== `Bearer access-${refreshes}`) return json({}, 401)
        if (url.searchParams.get('profile') !== 'math') return json({}, 400)
        return route.endsWith('skills') ? json(Array.from({ length: 43 }, (_, i) => ({ name: 'skill-' + i })))
          : json({ toolsets: [{ name: 'terminal', enabled: true, tools: ['read'] }, { name: 'optional' }] })
      case '/api/auth/me':
      case '/api/auth/ws-ticket':
      case '/api/sessions/old-session/messages':
        if (req.headers.authorization !== `Bearer access-${refreshes}`) return json({}, 401)
        if (route.endsWith('me')) return json({ provider: 'basic' })
        if (route.endsWith('messages')) return json({ messages: [{ id: 1, role: 'assistant', content: [{ type: 'text', text: 'Existing math history' }, { type: 'image_url', image_url: { url: pngData } }] }] })
        openTickets.add(String(++ticket))
        return json({ ticket: String(ticket) })
      default: return json({}, 404)
    }
  })
  websocket = new WebSocketServer({ noServer: true })
  fixture.on('upgrade', (req, sock, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/api/ws' || !openTickets.delete(url.searchParams.get('ticket') ?? '')) { sock.destroy(); return }
    websocket.handleUpgrade(req, sock, head, ws => websocket.emit('connection', ws))
  })
  websocket.on('connection', ws => ws.on('message', input => {
    const frame = JSON.parse(String(input))
    const { id, method, params } = frame
    const reply = (result: object) => ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }))
    const emit = (type: string, payload: object, execution?: object) => ws.send(JSON.stringify({
      jsonrpc: '2.0', method: 'event', params: { type, session_id: 'runtime-session', payload, ...execution }
    }))
    if (id === 'srq-fixture' && !method) {
      approvalReplies.push(frame.result)
      return
    }
    if (params?.profile) scopedProfiles.push(params.profile)
    if (backgroundGateway) return backgroundGateway(method, params, body => ws.send(JSON.stringify({ jsonrpc: '2.0', id, ...body })), ws)
    switch (method) {
      case 'profiles.list': return reply({ profiles: [
        { name: 'math', display_name: '数学老师', provider: 'test-provider', model: 'test-model' },
        { name: 'default', has_avatar: true, ui_meta: { 'dispatch-head': {
          theme: 'shape', form: 'round', look: 'sleepy', color: 'ink', eyes: true, mouth: 'none', tile: 'none'
        }, 'hermes-bots': { shape: 'cloud', color: '#efefef' } } },
        { name: 'ops', has_avatar: true, ui_meta: { 'dispatch-head': {
          theme: 'shape', form: 'pill', look: 'dots', color: 'slate', eyes: false, mouth: 'none'
        } } },
        ...(expandedRoster ? [{ name: 'added-later', display_name: 'New Bot' }] : [])
      ] })
      case 'session.list': return reply({ sessions: [{ id: 'old-session', title: 'Bot Chat' }] })
      case 'session.stats': {
        if (params.session_id === 'cache-hit-fixture') {
          return reply({ prompt_tokens: 10000, cache_read_tokens: 5067, cache_hit_pct: 51 })
        }
        if (params.session_id === 'delayed-stats') {
          if (delayedStats) return delayedStats(() => reply({ context_used: 390, context_max: 1000, calls: 7 }))
          return reply({ context_used: 110, context_max: 1000, calls: 1 })
        }
        if (params.session_id === 'legacy-session') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601 } }))
          return
        }
        const sendStats = () => reply({ last_prompt_tokens: 373500, context_length: 1000000, context_source: 'local_estimate',
          prompt_tokens: 12100000, completion_tokens: 5800, compression_count: 2,
          avg_tps: 31.2, cache_hit_pct: 83, avg_latency_s: -1 })
        if (params.session_id === 'context-fixture') {
          if (params.profile !== 'math') return reply({})
          if (delayedStats) return delayedStats(sendStats)
        }
        return sendStats()
      }
      case 'session.account_usage':
        sessionQuotaRequests.push(params)
        if (params.session_id === 'delayed-quota') {
          if (delayedQuota) return delayedQuota(() => reply({ lines: ['Session: 12% remaining (88% used)'] }))
          return reply({ lines: ['Session: 89% remaining (11% used)'] })
        }
        if (['legacy-session', 'legacy-usage', 'legacy-runtime-usage', 'legacy-mismatched-usage', 'legacy-no-quota', 'catalog-quota'].includes(params.session_id)) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601 } }))
          return
        }
        if (params.session_id === 'forbidden-quota') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 403, data: { reason: 'permission_denied' } } }))
          return
        }
        if (params.session_id === 'old-session') return reply({ lines: [
          '📈 Account usage', 'Provider: openai-codex (Plus)',
          'Session: 72% remaining (28% used) • resets in 1h 30m (2026-12-03 18:30 CST)',
          'Weekly: 0% remaining (100% used)', 'Credits balance: $1.50'
        ] })
        return reply({ lines: [] })
      case 'slash.exec':
        quotaUsageCommands.push(params)
        if (params.profile === 'math' && params.command === 'usage') {
          if (['legacy-runtime-usage', 'legacy-mismatched-usage'].includes(params.session_id)) {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 4001 } }))
            return
          }
          if (['legacy-usage', 'quota-runtime'].includes(params.session_id)) return reply({ type: 'exec', output: [
            '📊 **Session Usage**', 'Input tokens: 600', 'Output tokens: 200', '',
            '📈 **Account limits**', 'Provider: openai-codex (Plus)',
            'Session: 72% remaining (28% used) • resets in 30m', 'Weekly: 0% remaining (100% used)',
            'Credits balance: $1.50', '**Nous Portal balance (a separate account: this session runs on another provider)**',
            '📈 **Nous credits**', 'Provider: nous', 'Weekly: 100% remaining (0% used)'
          ].join('\r\n') })
          if (params.session_id === 'legacy-no-quota') return reply({ output: [
            '📊 Session Usage', 'Input tokens: 600', '', '**Nous Portal balance (a separate account)**',
            '📈 Nous credits', 'Provider: nous', 'Weekly: 100% remaining (0% used)'
          ].join('\n') })
        }
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601 } }))
        return
      case 'session.resume':
        sessionResumes.push(params.session_id)
        if (params.session_id === 'legacy-runtime-usage') return reply({ session_id: 'quota-runtime', session_key: params.session_id })
        if (params.session_id === 'legacy-mismatched-usage') return reply({ session_id: 'quota-runtime', session_key: 'different-session' })
        if (params.session_id === 'forwarded-steer' && forwardedSteer?.activeAdmission) {
          return reply({ session_id: 'forwarded-steer', stored_session_id: 'forwarded-steer', subscription_id: 'owner',
            running: true, execution_generation: 23, pending: [{ admission_id: forwardedSteer.activeAdmission,
              status: 'started', execution_generation: 23 }] })
        }
        if (params.session_id === 'reattach-runtime') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 4007 } }))
          return
        }
        if (params.session_id === 'reattach-stored') return reply({ session_id: 'reattach-runtime',
          session_key: 'reattach-stored', running: true, turn_started_at: 123.45 })
        if (params.session_id === 'external-working') return reply({ session_id: 'external-working',
          stored_session_id: 'external-working', subscription_id: 'external-subscription', running: true,
          execution_generation: 21, authority_epoch: correctionEpoch })
        if (params.session_id === 'canonical-stream' || params.session_id === 'canonical-steer') return reply({ session_id: 'runtime-session',
          stored_session_id: params.session_id, subscription_id: 'subscription', running: false,
          ...(params.session_id === 'canonical-steer' ? { authority_epoch: correctionEpoch } : {}),
          info: { reasoning_effort: 'low' } })
        return reply({ runtime: true, session_id: 'runtime-session', session_key: params.session_id, running: false })
      case 'session.create':
        return reply({ session_id: 'runtime-session', stored_session_id: 'canonical-approval', subscription_id: 'approval-subscription' })
      case 'session.mutate':
      case 'session.compress':
        compressionRequests.push({ method, ...params })
        if (noCompressionNeeded) return reply({ status: 'noop' })
        return method === 'session.compress'
          ? reply({ status: 'compressed', before_tokens: 373500, after_tokens: 120000, summary: { noop: false },
            usage: { context_used: 120000, context_max: 1000000, context_estimated: true } })
          : reply({ operation: 'compress', session_id: 'old-session', revision: 8, execution_generation: 4,
            summary: { token_line: 'Approx request size: ~380,000 → ~125,000 tokens' } })

      case 'model.options': return reply({ model: 'fallback-model', provider: 'fallback-provider', providers: [
        { slug: 'fallback-provider', models: ['fallback-model'] },
        ...(catalogQuota && params.profile === 'math' && params.explicit_only === true
          ? [{ slug: 'openai-codex', ...catalogQuota() }] : [])
      ] })
      case 'config.set':
        if (params.value === 'unknown --provider test-provider --session') {
          return reply({ key: 'model', scope: 'session', value: 'old' })
        }
        if (params.scope === 'session' && params.key === 'reasoning' && params.session_id === 'runtime-session') {
          reasoningChoices.push(params.value)
          return reply({ key: 'reasoning', value: params.value })
        }
        if (params.scope !== 'session' || params.value !== 'test-model --provider second-provider --session') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 4002 } }))
          return
        }
        selectedModels.push(params.value)
        return reply({ key: 'model', scope: 'session', value: 'test-model' })
      case 'client.capabilities':
        sendSocket = ws
        sendSocketCapabilities++
        return reply({ server_requests: ['approval'] })
      case 'session.active_list': {
        const race = correctionRace
        const replyListing = () => reply({ sessions: [
          ...(race?.sessionId !== 'external-working' || !race.respond
            ? [{ id: 'external-working', session_key: 'external-working', status: 'working' }] : []),
          ...(race?.respond && race.status ? [{ id: race.sessionId, session_key: race.sessionId, status: race.status }] : []),
          { id: 'reattach-runtime', session_key: 'reattach-stored', status: 'working' },
          { id: 'cold-steer-runtime', session_key: 'cold-steer', status: 'working' },
          ...(forwardedSteer?.activeAdmission
            ? [{ id: 'forwarded-steer', session_key: 'forwarded-steer', status: 'working' }]
            : [])
        ] })
        if (race?.respond) {
          race.idleReads++
          if (race.holdIdle) { race.readIdle = replyListing; return }
        }
        return replyListing()
      }
      case 'session.redirect': {
        redirectRequests.push(params)
        const receipt = { text: params.text, execution_generation: params.execution_generation, authority_epoch: correctionEpoch }
        const race = correctionRace
        if (params.text === 'Late correction' && race) {
          ws.once('close', () => { race.socketClosed = true })
          if (race.finish) completeSteerTurn!()
          race.respond = () => {
            if (race.verdict === 'stale') {
              ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 4001, data: { reason: 'stale_generation' } } }))
            } else if (race.verdict === 'unconfirmed') {
              reply({ status: 'rejected' })
            } else {
              reply({ ...receipt, status: 'rejected', ...(race.verdict === 'not-delivered' ? { delivered: false } : {}) })
            }
          }
          return
        }
        if (params.text === 'Owned correction' || params.text === 'Restored correction') return reply({ status: 'redirected', text: params.text })
        if (params.text === 'unsupported in tool' || params.text === 'unsupported outside tool') {
          return ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601 } }))
        }
        if (params.text === 'foreign FIFO receipt') return reply({ status: 'queued', admission_id: 'next-turn' })
        if (params.text === 'confirmed FIFO receipt') return reply({ ...receipt, status: 'queued', admission_id: 'next-turn' })
        if (params.text === 'wrong epoch FIFO receipt') return reply({ ...receipt, status: 'queued', admission_id: 'next-turn', authority_epoch: 74 })
        if (params.text === 'contradictory FIFO receipt') return reply({ ...receipt, status: 'queued', admission_id: 'next-turn', delivered: false })
        if (params.text === 'legacy queued receipt') return reply({ status: 'queued', text: params.text })
        if (params.session_id === 'forwarded-steer' && params.execution_generation === 23 && forwardedSteer?.activeAdmission) {
          if (params.text === 'missing text rejection') return reply({ status: 'rejected', execution_generation: 23 })
          if (params.text === 'echoed text rejection') return reply({ status: 'rejected', execution_generation: 23, text: params.text })
          forwardedSteer.received.push(params.text)
          return reply({ status: 'redirected', text: params.text, execution_generation: 23 })
        }
        if (params.text === 'First stream correction' || params.text === 'Second stream correction') {
          const execution = { admission_id: 'redirect-admission', execution_generation: 32 }
          if (params.text === 'First stream correction') {
            emit('message.delta', { text: '\n\nRevised text', segment: 0, offset: 'Old checkpoint'.length }, execution)
          } else {
            emit('message.delta', { text: null }, execution)
            emit('message.delta', { text: 'Old checkpoint', segment: 0, offset: 0 }, execution)
            emit('message.delta', { text: '\n\nFinal new text', segment: 0,
              offset: 'Old checkpoint\n\nRevised text'.length }, execution)
          }
          return reply({ ...receipt, status: 'redirected', execution_generation: 32 })
        }
        if (params.text === 'not delivered') return reply({ ...receipt, status: 'rejected', delivered: false })
        if (params.text === 'foreign refusal epoch') return reply({ ...receipt, status: 'rejected', delivered: false, authority_epoch: 74 })
        if (params.text === 'foreign refusal generation') return reply({ ...receipt, status: 'rejected', delivered: false, execution_generation: 999 })
        if (params.text === 'foreign refusal text') return reply({ ...receipt, status: 'rejected', delivered: false, text: 'Different correction' })
        if (params.text === 'unscoped refusal') return reply({ status: 'rejected', delivered: false })
        if (params.text === 'legacy rejection') return reply({ status: 'rejected', text: params.text })
        if (params.text === 'canonical rejection') return reply({ ...receipt, status: 'rejected' })
        if (params.text === 'contradictory rejection') return reply({ ...receipt, status: 'rejected', delivered: true })
        if (params.text === 'rpc session busy') {
          return ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 4001, data: { reason: 'session_busy' } } }))
        }
        if (params.text === 'rpc not found') {
          return ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 4001, data: { reason: 'not_found' } } }))
        }
        if (params.text === 'rpc runtime draining') {
          return ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 4001, data: { reason: 'runtime_draining' } } }))
        }
        if (params.text === 'rpc permission denied') {
          return ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 403, data: { reason: 'permission_denied' } } }))
        }
        if (params.text === 'stale generation receipt') {
          return ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 4001, data: { reason: 'stale_generation' } } }))
        }
        if (params.text === 'redirect restart limit') {
          return ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 4001, data: { reason: 'redirect_restart_limit_exceeded' } } }))
        }
        if (params.text === 'unsupported control in tool') {
          return ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 4001, data: { reason: 'unsupported_control' } } }))
        }
        if (params.text === 'wrong generation receipt') return reply({ ...receipt, status: 'redirected', execution_generation: 999 })
        return reply(params.text === 'follow this' ? { ...receipt, status: 'redirected' } : { status: 'rejected' })
      }
      case 'session.steer':
        steerRequests.push(params)
        return reply({ status: 'queued', text: params.text, execution_generation: params.execution_generation, authority_epoch: correctionEpoch })
      case 'prompt.cancel':
        cancelRequests.push(params)
        if (params.admission_id === 'queued-steer-admission') {
          emit('message.complete', { status: 'interrupted' }, { admission_id: params.admission_id })
          return setTimeout(() => reply({ status: 'terminal', admission_id: params.admission_id, outcome: 'interrupted' }), 20)
        }
        return reply({ status: 'terminal', admission_id: params.admission_id,
          outcome: params.admission_id === 'local-steer-admission' ? 'completed' : 'interrupted' })
      case 'session.interrupt':
        interruptRequests.push(params)
        return reply({ status: 'interrupted' })
      case 'approval.respond':
        canonicalApprovalDecisions.push(params)
        return reply({ status: 'resolved', prompt_id: params.prompt_id })
      case 'subagent.list':
        subagentReads++
        return reply(subagentRoster ? { subagents: subagentRoster } : {})
      case 'image.attach_bytes':
        imageUploads.push(params.filename)
        return reply({})
      case 'prompt.submit':
        promptRequests.push(params)
        if (params.text === 'lost submit receipt') return ws.close()
        if (params.text === 'submit refused') return reply({ status: 'rejected' })
        if (params.text === 'submit rate limited') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 429, data: { reason: 'rate_limited' } } }))
          return
        }
        if (params.text.startsWith('cache hit fixture')) {
          const sample = params.text.split(' ')[3]
          reply({ status: 'streaming' })
          emit('session.usage', {
            prompt_tokens: 10000, cache_read_tokens: 5067, api_calls: sample === 'conflicting' ? 1 : 2,
            model: 'test-model',
            usage: { model: 'test-model', prompt: 10000, cache_hit_pct: 51, context_used: 9000, context_max: 100000, calls: 2 }
          })
          if (params.text.endsWith(' completion')) {
            if (sample === 'partial') {
              emit('session.info', {})
              emit('session.usage', { usage: { context_used: 9500, context_max: 100000, avg_tps: 30 } })
            } else if (sample === 'switched') {
              emit('session.info', { model: 'different-model' })
            }
            emit('message.complete', { text: 'Finished', status: 'complete',
              usage: { prompt: 10000, calls: sample === 'new' ? 3 : 2, cache_hit_pct: 51 } })
            return
          }
          emit('status.update', { kind: 'compacted' })
          emit('session.usage', {
            prompt_tokens: 2000, cache_read_tokens: 0,
            usage: { prompt: 2000, context_used: 1500, context_max: 100000, calls: 1 }
          })
          emit('message.complete', { text: 'Finished', status: 'complete' })
          return
        }
        if (params.text === 'context fixture') {
          reply({ status: 'streaming' })
          emit('session.usage', { usage: { context_used: 160000, context_max: 1000000, calls: 5 } })
          contextTurn = {
            compact: () => emit('status.update', { kind: 'compacted' }),
            finish: () => emit('message.complete', { text: 'Finished', status: 'complete' })
          }
          return
        }
        if (params.text === 'Owned legacy stream') {
          reply({ status: 'streaming' })
          finishRedirectStream = () => emit('message.complete', { text: 'Finished', status: 'complete' })
          setTimeout(() => emit('message.delta', { text: 'Draft' }), 50)
          return
        }
        if (params.text === 'Original to redirect while streaming') {
          const execution = { admission_id: 'redirect-admission', execution_generation: 32 }
          reply({ status: 'started', ...execution })
          emit('message.start', {}, execution)
          emit('message.delta', { text: 'Old checkpoint', segment: 0, offset: 0 }, execution)
          finishRedirectStream = () => emit('message.complete', { text: 'Final new text', status: 'complete' }, execution)
          return
        }
        if (params.text === 'forwarded original for steer') {
          const admission = 'forwarded-original-admission'
          reply({ status: 'queued', admission_id: admission, forwarded: true })
          const received: string[] = []
          forwardedSteer = {
            start: () => {
              forwardedSteer!.activeAdmission = admission
              emit('message.start', {})
              emit('tool.start', { tool_id: 'forwarded-tool', name: 'search' })
            },
            finish: () => emit('message.complete', { text: 'Final: ' + received.join(' / '), status: 'complete' }),
            received
          }
          return
        }
        if (params.text === 'multi interim dedupe fixture') {
          reply({ status: 'streaming' })
          emit('message.interim', { text: 'First segment', segment: 0 })
          emit('message.interim', { text: 'Second segment', segment: 1 })
          emit('message.complete', { text: 'First segment\n\nSecond segment\n\nFinal segment', status: 'complete' })
          return
        }
        if (typeof params.text === 'string' && params.text.startsWith('timing milestones fixture')) {
          const execution = { admission_id: 'timing-admission', execution_generation: 24 }
          const toolFirst = params.text.endsWith('tool first')
          emit('reasoning.delta', { text: 'Buffered before acknowledgement' }, execution)
          reply({ status: 'streaming', ...execution })
          if (params.text.endsWith('background details')) {
            emit('tool.start', { tool_id: 'background-launch', name: 'terminal', args: { command: 'node run.js --steps=8' } }, execution)
            emit('tool.complete', { tool_id: 'background-launch', name: 'terminal' }, execution)
            emit('tool.complete', { tool_id: 'background-launch', name: 'terminal', result: { session_id: 'proc_456789abcdef', exit_code: 0 } }, execution)
          }
          streamFixture = {
            second: () => {
              emit('reasoning.delta', { text: toolFirst ? ' ' : 'Reasoning after acknowledgement' }, execution)
              emit('tool.start', { tool_id: 'first-tool', name: 'read_file' }, execution)
            },
            finish: () => {
              emit('message.delta', { text: 'First visible content' }, execution)
              emit('message.complete', { text: '', status: 'complete' }, execution)
            }
          }
          return
        }
        if (params.text === 'canonical approval fixture') {
          const execution = { admission_id: 'approval-admission' }
          const prompt = { kind: 'approval', command: 'pwd', description: 'Read current directory', choices: ['once', 'deny'] }
          reply({ status: 'queued', ...execution })
          emit('session.info', { execution_generation: 16, pending: [{ ...execution, status: 'queued' }] }, execution)
          emit('message.start', {}, { ...execution, execution_generation: 17 })
          emit('approval.request', { ...prompt, prompt_id: 'obsolete', execution_generation: 16 })
          emit('approval.request', { ...prompt, prompt_id: 'current-1', execution_generation: 17 })
          emit('approval.request', { ...prompt, prompt_id: 'current-2', execution_generation: 17 })
          emit('approval.settled', { prompt_id: 'current-2', execution_generation: 16 })
          canonicalApprovalFixture = {
            settle: () => emit('approval.settled', { prompt_id: 'current-2', execution_generation: 17 }),
            finish: () => emit('message.complete', { text: 'Done', status: 'complete' }, execution)
          }
          return
        }
        if (params.text === 'cancel queued fixture') return reply({ status: 'queued', admission_id: 'to-cancel' })
        if (params.text === 'queued steer fixture') {
          const execution = { admission_id: 'queued-steer-admission', execution_generation: 9 }
          reply({ status: 'queued', admission_id: execution.admission_id, execution_generation: execution.execution_generation })
          emit('message.start', {}, { admission_id: execution.admission_id })
          emit('tool.start', { tool_id: 'queued-steer-tool', name: 'grep' }, { admission_id: execution.admission_id })
          streamFixture = {
            second: () => emit('message.delta', { text: 'steered chunk' }, execution),
            finish: () => emit('message.complete', { text: 'steered chunk', status: 'complete' }, execution)
          }
          return
        }
        if (params.text === 'stream queued fixture') {
          if (!params.submission_id) return reply({ status: 'invalid' })
          const current = { admission_id: 'current-admission', execution_generation: 9 }
          const previous = { admission_id: 'previous-admission', execution_generation: 8 }
          emit('message.delta', { text: 'Previous turn' }, previous)
          reply({ status: 'queued', admission_id: current.admission_id })
          emit('message.complete', { text: 'Previous turn result' }, previous)
          emit('message.start', {}, current)
          emit('message.interim', { text: 'Commentary without deltas', already_streamed: false }, current)
          emit('message.delta', { text: 'First chunk' }, current)
          streamFixture = {
            second: () => emit('message.delta', { text: ', second chunk' }, current),
            finish: () => emit('message.complete', { text: '', status: 'complete' }, current)
          }
          return
        }
        if (typeof params.text === 'string' && params.text.startsWith('observe canonical admission before receipt')) {
          const current = { admission_id: 'new-admission', execution_generation: 20 }
          const previous = { admission_id: 'foreign-admission', execution_generation: 19 }
          const row = { input_id: params.submission_id, admission_id: current.admission_id,
            ref: { session_id: 'runtime-session' }, status: 'started', steering: false, execution_generation: 20 }
          emit('session.info', { pending: [
            { ...row, input_id: 'foreign-input', admission_id: previous.admission_id },
            { ...row, ref: { session_id: 'foreign-runtime' } },
            { ...row, steering: true }
          ] }, previous)
          emit('message.delta', { text: 'Foreign reply' }, previous)
          emit('message.complete', { text: 'Foreign final reply' }, previous)
          releaseObservedAdmission = () => {
            emit('session.info', { pending: [row] }, previous)
            emit('approval.request', { prompt_id: 'observed-approval', execution_generation: 20, kind: 'approval',
              command: 'pwd', description: 'Read current directory', choices: ['once', 'deny'] }, { admission_id: current.admission_id })
            emit('message.delta', { text: 'Current reply', segment: 1, offset: 0 }, current)
            streamFixture = {
              second: () => {
                if (params.text.endsWith('with late contradiction')) {
                  ws.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603 } }))
                }
                emit('message.delta', { text: ' Foreign text' }, previous)
                emit('message.delta', { text: ' streams', segment: 1, offset: 13 }, current)
              },
              finish: () => emit('message.complete', { text: '', status: 'complete' }, current)
            }
          }
          return // The durable admission event is sufficient even if the RPC acknowledgement is lost.
        }
        if (params.text === 'burst before stream receipt') {
          emit('message.interim', { text: 'Earlier commentary', segment: 1 })
          for (let offset = 0; offset < 270; offset++) {
            const delta = { text: String(offset % 10), segment: 2, offset }
            emit('message.delta', delta)
            if (offset === 32) emit('message.delta', delta)
          }
          emit('message.complete', { text: '', status: 'complete' })
          releaseStreamAck = () => reply({ status: 'streaming' })
          return
        }
        if (params.text === 'unmergeable stream overflow') {
          for (let segment = 0; segment < 1100; segment++) {
            emit('message.delta', { text: 'x', segment, offset: 0 })
          }
          emit('message.complete', { text: '', status: 'complete' })
          return reply({ status: 'streaming' })
        }
        if (params.text === 'stream forwarded fixture' || params.text === 'stream forwarded with final text') {
          reply({ status: 'queued', admission_id: 'forwarded-admission', forwarded: true })
          emit('message.start', {})
          const text = params.text.endsWith('text') ? 'Final passage only' : ''
          streamFixture = { second: () => undefined, finish: () => emit('message.complete', { text, status: 'complete' }) }
          return
        }
        if (params.text === 'delegate fixture') {
          reply({ status: 'streaming' })
          setImmediate(() => {
            emit('tool.start', { tool_id: 'child-call', name: 'delegate_task', args: { goal: '检查文件', context: '核对目录' } })
            emit('tool.complete', { tool_id: 'child-call', result: { status: 'completed', summary: '目录已核对' } })
            emit('message.complete', { text: 'Done', status: 'complete' })
          })
          return
        }
        if (params.text === 'ordinary turn with stale subagent usage') {
          reply({ status: 'streaming' })
          emit('session.info', { usage: { active_subagents: 3 } })
          emit('session.usage', { active_subagents: 3 })
          emit('tool.start', { tool_id: 'lookup', name: 'subagent_status' })
          emit('tool.complete', { tool_id: 'lookup', result: { status: 'ok' } })
          emit('message.complete', { text: 'Done', status: 'complete' })
          return
        }
        if (params.text === 'delegate fixture with roster') {
          reply({ status: 'streaming' })
          emit('session.usage', { active_subagents: 3 })
          emit('tool.start', { tool_id: 'child-call', name: 'delegate_task', args: { goal: '检查文件' } })
          subagentFixture = {
            complete: () => {
              emit('tool.complete', { tool_id: 'child-call', result: { status: 'dispatched', delegation_id: 'batch',
                subagent_ids: ['current-child'], goals: ['检查文件'] } })
              emit('session.usage', { active_subagents: 3 })
            },
            finish: () => emit('message.complete', { text: 'Done', status: 'complete' })
          }
          return
        }
        if (params.text === 'stream fixture') {
          reply({ status: 'streaming' })
          setTimeout(() => emit('message.delta', { text: 'An earlier interim segment', segment: 1, offset: 0 }), 25)
          setTimeout(() => {
            emit('message.delta', { text: 'New', segment: 2, offset: 0 })
            emit('message.delta', { text: 'New', segment: 2, offset: 0 })
          }, 50)
          setTimeout(() => emit('message.delta', { text: ' text', segment: 2, offset: 3 }), 75)
          setTimeout(() => {
            emit('status.update', { kind: 'compacting' })
            emit('status.update', { kind: 'compacted', text: 'private compression summary' })
            emit('status.update', { kind: 'compressing' })
            emit('status.update', { kind: 'lifecycle', text: 'Still compressing' })
            emit('status.update', { kind: 'ready' })
            emit('session.usage', { usage: { context_used: 160000, context_max: 1000000, context_estimated: true } })
            emit('message.complete', { text: 'New text done', status: 'complete',
              usage: { context_used: 170000, context_max: 1000000, context_estimated: false,
                avg_tps: 42.5, cache_hit_pct: 0, avg_latency_s: 2.1, calls: 5 } })
          }, 100)
          return
        }
        if (params.text === 'turn to steer' || params.text === 'turn for delayed correction') {
          const execution = { admission_id: 'local-steer-admission', execution_generation: 12 }
          releaseSteerPrompt = () => {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'srq-fixture', method: 'approval',
              params: { session_id: 'runtime-session', description: 'Fixture only', command: 'fixture', choices: ['once', 'deny'] } }))
            reply({ status: 'started', ...execution })
            emit('tool.start', { tool_id: 'search-1', name: 'web_search', args: { query: 'fixture private details' } }, execution)
          }
          completeSteerTurn = () => {
            emit('tool.complete', { tool_id: 'search-1', name: 'web_search' }, execution)
            emit('message.complete', { text: 'original reply finished', status: 'complete' }, execution)
          }
          if (params.text === 'turn for delayed correction') {
            reply({ status: 'started', ...execution })
            emit('message.delta', { text: 'Original reply in progress' }, execution)
          }
          return
        }
        if (params.text === 'terminal session error' || params.text === 'terminal reply error' || params.text === 'lost stream') {
          reply({ status: 'streaming' })
          setImmediate(() => {
            emit('message.delta', { text: 'Partial' })
            if (params.text === 'lost stream') return ws.close()
            if (params.text === 'terminal session error') emit('error', { message: 'Turn failed', code: 'provider_denied' })
            else emit('message.complete', { status: 'error', message: 'Turn failed', failure_reason: 'provider_limit' })
          })
          return
        }
        if (params.text === 'message complete redirect limit') {
          reply({ status: 'streaming' })
          setImmediate(() => emit('message.complete', { status: 'error', reason: 'redirect_restart_limit_exceeded' }))
          return
        }
        reply({ status: 'streaming' })
        setImmediate(() => {
          emit('reasoning.delta', { text: 'example reasoning' })
          emit('tool.start', { tool_id: 'tool-1', name: 'read_file', args: { raw: 'private arguments' } })
          emit('tool.complete', { tool_id: 'tool-1', name: 'read_file', result: { raw: 'private result' }, summary: 'Read a file' })
          emit('message.delta', { text: '<thi' })
          emit('message.delta', { text: 'nk>duplicate reasoning</think>hello' })
          emit('message.complete', { text: 'hello from Hermes', status: 'complete' })
        })
        return
      default: return reply({})
    }
  }))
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
const call = (name: string, input?: unknown, client: unknown = event) => mock.handlers.get(name)!(client, input)
const credentials = { username: 'test', password: 'fixture-only-secret', profile: 'math' }
const accountId = 'dashboard-it'

it('logs in through Desktop IPC, keeps and resumes the old profile session, and rotates a persisted refresh token', async () => {
  const result = await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }) as HermesAuthStatus
  expect(result).toMatchObject({ signedIn: true, authMode: 'dashboard', dashboardProfile: 'math', hasApiKey: false })
  expect(result.loginReceipt).toEqual(expect.any(String))
  expect(mock.contents.send).toHaveBeenCalledWith(HERMES_CHANNELS.event, expect.objectContaining({
    type: 'login', accountId, signedIn: true, loginReceipt: result.loginReceipt
  }))
  expect(JSON.stringify(result)).not.toMatch(/fixture-only-secret|access-0|refresh-0/)
  const saved = await readFile(join(mock.path, 'hermes-accounts.json'), 'utf8')
  expect(saved).toContain('dashboardAuthEnc')
  expect(saved).not.toMatch(/fixture-only-secret|access-0|refresh-0|apiKeyEnc/)
  expect(getDashboardCredential(accountId)?.refreshToken).toBe('refresh-0')
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, op, ...fields })
  expect(await rpc('listSessions')).toMatchObject({ ok: true, data: [{ id: 'old-session', title: 'Bot Chat' }] })
  expect(await rpc('getSessionMessages', { sessionId: 'old-session' })).toMatchObject({ ok: true, data: [{ text: 'Existing math history', media: [{ kind: 'image', path: pngData }] }] })
  expect(await rpc('getSessionMessages', { sessionId: 'old-session', offset: 0 })).toMatchObject({
    ok: true, data: { messages: [{ text: 'Existing math history' }], nextOffset: null }
  })
  const catalogReads = () => seen.filter(path => path === '/api/model/options').length
  const previousCatalogReads = catalogReads()
  const [catalog, secondCatalog] = await Promise.all([rpc('models'), rpc('models')])
  expect(catalog).toEqual({ ok: true, data: {
    profileModel: 'test-model', profileProvider: 'test-provider', options: [
      { id: 'test-model', provider: 'test-provider', root: 'Test Provider' },
      { id: 'test-model', provider: 'second-provider', root: 'Second Provider' }
    ]
  } })
  expect(secondCatalog).toEqual(catalog)
  expect(await rpc('models')).toEqual(catalog)
  expect(catalogReads()).toBe(previousCatalogReads + 1)
  expect(await rpc('setModel', { model: 'test-model --global', provider: 'second-provider' })).toMatchObject({ ok: false })
  expect(await rpc('setModel', { model: 'test-model', provider: 'second-provider' })).toMatchObject({
    ok: true, data: { model: 'test-model', modelProvider: 'second-provider' }
  })
  expect(await rpc('sendMessage', { sessionId: 'old-session', text: 'test chat', requestId: 'run1' })).toMatchObject({
    ok: true, data: { sessionId: 'old-session', text: 'hello from Hermes' }
  })
  const frames = mock.contents.send.mock.calls.map(([, data]) => data)
  expect(frames).toContainEqual(expect.objectContaining({
    type: 'stream', text: 'hello from Hermes', tools: [
      expect.objectContaining({ toolType: 'hermes-reasoning' }),
      expect.objectContaining({ id: 'tool-1', status: 'completed' })
    ]
  }))
  const accepted = frames.findIndex(frame => frame.type === 'accepted' && frame.requestId === 'run1')
  const firstActivity = frames.findIndex(frame => frame.type === 'activity' && frame.busy && frame.requestId === 'run1')
  expect(accepted).toBeGreaterThanOrEqual(0)
  expect(firstActivity).toBeGreaterThan(accepted)
  expect(JSON.stringify(frames)).not.toMatch(/private arguments|private result|duplicate reasoning|example reasoning|Read a file|<thi/)
  expect(await rpc('sendMessage', { sessionId: 'old-session', text: 'stream fixture', requestId: 'stream-check', dashboardModel: null }))
    .toMatchObject({ ok: true, data: { text: 'New text done' } })
  const streamed = mock.contents.send.mock.calls.map(([, frame]) => frame)
    .filter(frame => frame.type === 'stream' && frame.requestId === 'stream-check')
  const snapshots = streamed.map(frame => frame.text)
  expect(snapshots[0]).toMatch(/^An earlier interim segment/)
  // Frames are cumulative snapshots of the visible reply and the throttle window only decides how
  // many of them arrive, so assert the chain instead of the split points: every late snapshot must
  // be a prefix of the final text. A dropped, duplicated or reordered delta breaks the chain on any
  // machine, while a slower runner simply coalescing two snapshots still passes.
  for (const text of snapshots.slice(1, -1)) {
    const tail = text.includes('\n\n') ? text.slice(text.lastIndexOf('\n\n') + 2) : text
    expect('New text done'.startsWith(tail)).toBe(true)
  }
  expect(streamed.at(-1)).toMatchObject({ done: true, text: 'New text done' })
  expect(mock.contents.send.mock.calls.map(([, frame]) => frame)
    .filter(frame => frame.type === 'activity' && frame.requestId === 'stream-check')
    .map(frame => frame.activityCode)).toEqual(['thinking', 'responding', 'compacting', 'responding', 'compacting', 'responding', 'idle'])
  const observations = mock.contents.send.mock.calls.map(([, frame]) => frame)
    .filter(frame => frame.type === 'sessionDetails')
  expect(observations).toContainEqual(expect.objectContaining({ accountId, sessionId: 'old-session',
    details: { compaction: { at: expect.any(Number) } } }))
  expect(observations.at(-1)?.details).toEqual({
    usage: { used: 170000, limit: 1000000, estimated: false },
    performance: { tokensPerSecond: 42.5, cacheHitPercent: 0, averageLatencySeconds: 2.1, apiCalls: 5 }
  })
  expect(JSON.stringify(observations)).not.toContain('private compression summary')
  const selectedBefore = selectedModels.length
  expect(await rpc('sendMessage', { sessionId: 'old-session', text: 'without pending change', dashboardModel: null })).toMatchObject({ ok: true })
  expect(selectedModels).toHaveLength(selectedBefore)
  expect(await rpc('sendMessage', { sessionId: 'old-session', text: 'apply session choice', dashboardModel: {
    id: 'test-model', provider: 'second-provider'
  } })).toMatchObject({ ok: true })
  expect(selectedModels).toHaveLength(selectedBefore + 1)
  expect(await rpc('sendMessage', { sessionId: 'old-session', text: 'apply effort', dashboardModel: null,
    dashboardReasoningEffort: 'high' })).toMatchObject({ ok: true })
  expect(reasoningChoices).toEqual(['high'])
  expect(await rpc('sendMessage', { sessionId: 'old-session', text: 'invalid effort', dashboardReasoningEffort: 'global' }))
    .toMatchObject({ ok: false })
  expect(reasoningChoices).toEqual(['high'])
  expect(await rpc('sessionModel', { sessionId: 'canonical-session' })).toMatchObject({
    ok: true, data: { id: 'configured-model', provider: 'test-provider', reasoningEffort: 'medium' }
  })
  try {
    testReasoningOverrides = { 'configured-model': false }
    expect(await rpc('sessionModel', { sessionId: 'canonical-session' })).toMatchObject({
      ok: true, data: { id: 'configured-model', provider: 'test-provider', reasoningEffort: 'none' }
    })
    testReasoningOverrides = { 'another-model': 'high' }
    expect(await rpc('sessionModel', { sessionId: 'canonical-session' })).toEqual({
      ok: true, data: { id: 'configured-model', provider: 'test-provider', reasoningEffort: 'medium' }
    })
    testReasoningOverrides = { 'openai-codex/configured-model': 'high' }
    expect(await rpc('sessionModel', { sessionId: 'canonical-session' })).toMatchObject({
      ok: true, data: { reasoningEffort: 'high' }
    })
  } finally { testReasoningOverrides = {} }
  expect(await rpc('sessionModel', { sessionId: 'pinned-session' })).toMatchObject({
    ok: true, data: { id: 'stale-pick', provider: 'second-provider', reasoningEffort: 'xhigh' }
  })
  expect(await rpc('sessionModel', { sessionId: 'old-session' })).toEqual({ ok: true, data: { id: 'active-model', provider: 'active-provider' } })
  // SEC-CHAT-IMAGE: external workspace images require session provenance (403 when unreferenced, 200 when referenced by assistant)
  const beforeDeniedImageReads = seen.filter(path => path.includes('/api/fs/read-data-url')).length
  expect(await rpc('chatImage', { sessionId: 'old-session', source: '/workspace/chart%20%281%29.png' })).toMatchObject({ ok: false, status: 403 })
  expect(await rpc('chatImage', { sessionId: 'old-session', source: '/Users/victim/Desktop/secret.png' })).toMatchObject({ ok: false, status: 403 })
  expect(await rpc('chatImage', { sessionId: 'study-files', source: '/Users/victim/Desktop/secret.png' })).toMatchObject({ ok: false, status: 403 })
  expect(await rpc('chatImage', { sessionId: 'old-session', source: 'file:///Users/victim/Desktop/secret.png' })).toMatchObject({ ok: false, status: 403 })
  for (const blockedImg of ['/etc/foo.png', '/private/var/x.png', '/root/.ssh/x.png', 'file:///etc/foo.png', 'file:///private/var/x.png', 'file:///root/.ssh/x.png']) {
    expect(await rpc('chatImage', { sessionId: 'old-session', source: blockedImg })).toMatchObject({ ok: false })
  }
  expect(seen.filter(path => path.includes('/api/fs/read-data-url')).length).toBe(beforeDeniedImageReads)
  expect(await rpc('chatImage', { sessionId: 'study-files', source: '/workspace/chart%20%281%29.png' })).toEqual({ ok: true, data: { dataUrl: pngData } })
  expect(await rpc('chatImage', { sessionId: 'old-session', source: '/root/.hermes/profiles/math/uploads/chart%20%281%29.png' })).toEqual({ ok: true, data: { dataUrl: pngData } })
  const studyRequest = { sessionId: 'study-files', source: studyNote, messageId: 'hermes_13' }
  expect(await rpc('chatFile', studyRequest)).toMatchObject({ ok: true, data: {
    filename: '807第二次大复盘 | 70分钟讲课单.md', dataBase64: Buffer.from('mock study note').toString('base64')
  } })
  const downloads = () => seen.filter(path => path.includes('/api/fs/download')).length
  const beforeRejectedReads = downloads()
  for (const differentTarget of [{ sessionId: 'old-session' }, { messageId: 'hermes_14' }, { messageId: 'hermes_15' },
    { source: studyNote.replace('70分钟', '80分钟') }, { messageId: '' }]) {
    expect(await rpc('chatFile', { ...studyRequest, ...differentTarget })).toMatchObject({ ok: false })
  }
  expect(downloads()).toBe(beforeRejectedReads)
  const zipRequest = { sessionId: 'study-files', source: studyZip, messageId: 'hermes_16' }
  expect(await rpc('chatFile', zipRequest)).toEqual({ ok: true, data: {
    filename: '模拟复盘_课堂资料包.zip', mimeType: 'application/zip', dataBase64: 'UEv/AA=='
  } })
  const afterStudyZip = downloads()
  for (const differentTarget of [{ sessionId: 'old-session' }, { messageId: 'hermes_13' }, { messageId: 'hermes_17' },
    { messageId: 'hermes_18' }, { source: studyZip.replace('复盘/', '../') }, { messageId: '' }]) {
    expect(await rpc('chatFile', { ...zipRequest, ...differentTarget })).toMatchObject({ ok: false })
  }
  expect(downloads()).toBe(afterStudyZip)
  const opsRequest = { sessionId: 'study-files', source: opsNotebook, messageId: 'hermes_19' }
  expect(await rpc('chatFile', opsRequest)).toMatchObject({
    ok: true,
    data: { filename: '生成平台.ipynb', mimeType: 'application/octet-stream' }
  })
  const afterOps = downloads()
  for (const denied of [{ sessionId: 'old-session' }, { messageId: 'hermes_16' }, { messageId: '' },
    { messageId: 'hermes_20', source: '/root/.ssh/id_rsa' }, { messageId: 'hermes_20', source: '/etc/passwd' },
    { source: '/root/ops/%252e%252e/secret' }, { source: '/root/ops/../etc/passwd' }]) {
    expect(await rpc('chatFile', { ...opsRequest, ...denied })).toMatchObject({ ok: false })
  }
  expect(downloads()).toBe(afterOps)
  const chatFile = '/root/.hermes/profiles/math/attachments/fixture notes.txt'
  expect(await rpc('chatFile', { sessionId: 'old-session', source: chatFile })).toEqual({ ok: true, data: {
    dataBase64: Buffer.from('fixture file').toString('base64'), mimeType: 'text/plain; charset=utf-8', filename: 'fixture notes.txt'
  } })
  const beforeSave = downloads()
  expect(await rpc('downloadChatFile', { sessionId: 'old-session', source: chatFile })).toEqual({ ok: true, data: { saved: false } })
  expect(downloads()).toBe(beforeSave)
  const downloadDestination = join(mock.path, 'saved-notes.txt')
  mock.downloadDestination = downloadDestination
  try {
    expect(await rpc('downloadChatFile', { sessionId: 'old-session', source: chatFile })).toEqual({ ok: true, data: { saved: true } })
    expect(await readFile(downloadDestination, 'utf8')).toBe('fixture file')
    expect((await readdir(mock.path)).some(name => name.endsWith('.part'))).toBe(false)
  } finally { mock.downloadDestination = undefined }
  const scratch = '/root/.hermes/profiles/math/cache/scratch/job/result.zip'
  expect(await rpc('chatFile', { sessionId: 'old-session', source: scratch })).toEqual({ ok: true, data: {
    dataBase64: 'UEv/AA==', mimeType: 'application/zip', filename: 'result.zip'
  } })
  const reads = seen.length
  expect(await rpc('chatFile', { sessionId: 'old-session', source: scratch.replace('/math/', '/ops/') })).toMatchObject({ ok: false })
  expect(await rpc('chatImage', { sessionId: 'old-session', source: '/workspace/../secret.png' })).toMatchObject({ ok: false })
  expect(await rpc('chatImage', { sessionId: 'old-session', source: 'https://elsewhere.test/chart.png' })).toMatchObject({ ok: false })
  expect(await rpc('chatFile', { sessionId: 'old-session', source: chatFile.replace('/math/', '/ops/') })).toMatchObject({ ok: false })
  expect(await rpc('chatFile', { sessionId: 'old-session', source: 'uploads/%2e%2e/private' })).toMatchObject({ ok: false })
  expect(seen).toHaveLength(reads)
  expect(await rpc('setModel', { model: '' })).toMatchObject({ ok: true, data: { model: undefined, modelProvider: undefined } })
  expect(mock.contents.send.mock.calls.map(([, data]) => data)).toContainEqual(expect.objectContaining({
    type: 'accepted', requestId: 'run1', sessionId: 'old-session'
  }))
  expect(scopedProfiles.length).toBeGreaterThanOrEqual(4)
  expect(scopedProfiles.every(p => p === 'math')).toBe(true)
  setDashboardAccess(accountId, { token: 'expired', expiresAt: 0 })
  await Promise.all([rpc('listSessions'), rpc('getSessionMessages', { sessionId: 'old-session' })])
  expect(refreshes).toBe(1)
  expect(getDashboardCredential(accountId)?.refreshToken).toBe('refresh-1')
  expect(seen).not.toContain('/v1/models')
  await expect(call(HERMES_CHANNELS.syncProfiles, accountId, { ...event, senderFrame: {} })).rejects.toThrow('Desktop window')
  const profiles = await call(HERMES_CHANNELS.syncProfiles, accountId) as import('@shared/ipc').HermesProfileView[]
  expect(profiles.map(p => p.profile)).toEqual(['math', 'default', 'ops'])
  expect(profiles[0]).toMatchObject({ accountId, title: '数学老师', model: 'test-model', provider: 'test-provider' })
  expect(profiles[2].title).toBe('未命名 Bot')
  const skills = await rpc('skills') as { data: Array<{name: string}> }
  expect(skills.data).toHaveLength(43)
  expect(skills.data.at(-1)?.name).toBe('skill-42')
  expect(await rpc('toolsets')).toMatchObject({ ok: true, data: [{ tools: ['read'] }, { tools: [] }] })
  expect(profiles[1].head).toEqual({ form: 'round', color: 'ink' })
  expect(profiles[1].image).toBeUndefined()
  expect(profiles[2].head).toEqual({ form: 'pill', color: 'slate' })
  const sibling = profiles[2].accountId
  expect(await call(HERMES_CHANNELS.rpc, { accountId: sibling, op: 'models' })).toMatchObject({
    ok: true, data: { options: [{ id: 'fallback-model', provider: 'fallback-provider' }] }
  })
  expect(await call(HERMES_CHANNELS.syncProfiles, sibling)).toEqual(profiles)
  expect(await call(HERMES_CHANNELS.listAccounts)).toHaveLength(3)
  expect((await readFile(join(mock.path, 'hermes-accounts.json'), 'utf8')).match(/"dashboardAuthEnc"/g)).toHaveLength(1)
  setDashboardAccess(sibling, { token: 'expired', expiresAt: 0 })
  await Promise.all([rpc('listSessions'), call(HERMES_CHANNELS.rpc, { accountId: sibling, op: 'listSessions' })])
  expect(refreshes).toBe(2)
  expect(scopedProfiles).toContain('ops')

  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl }, { ...event, senderFrame: {} })).rejects.toThrow('Desktop window required')
  expect(getHermesAccountMetadata(accountId)?.authMode).toBe('dashboard')
  expandedRoster = true
  const [extended] = await Promise.all([
    call(HERMES_CHANNELS.syncProfiles, accountId), call(HERMES_CHANNELS.syncProfiles, sibling)
  ]) as import('@shared/ipc').HermesProfileView[][]
  expandedRoster = false
  const addition = extended.find(row => row.profile === 'added-later')!
  expect(addition).toMatchObject({ title: 'New Bot', group: profiles[0].group })
  expect(extended.slice(0, 3)).toEqual(profiles)
  await expect(call(HERMES_CHANNELS.clearAuth, '*', { ...event, senderFrame: {} })).rejects.toThrow('Desktop window required')
  expect(await call(HERMES_CHANNELS.disconnectGateway, accountId)).toEqual({
    ok: true, accountIds: expect.arrayContaining(extended.map(row => row.accountId))
  })
  expect(await call(HERMES_CHANNELS.listAccounts)).toEqual(expect.arrayContaining(extended.map(row =>
    expect.objectContaining({ accountId: row.accountId, signedIn: false, dashboardGroup: row.group }))))
  expect(getDashboardCredential(sibling)).toBeUndefined()
  expect(await rpc('listSessions')).toMatchObject({ ok: false })
  refreshes = 0
  const { profile: _profile, ...login } = credentials
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: login })).toMatchObject({ signedIn: true })
  expect(await call(HERMES_CHANNELS.syncProfiles, accountId)).toEqual(profiles)
  expect(await call(HERMES_CHANNELS.configure, { accountId: 'duplicate', baseUrl, dashboardLogin: login }))
    .toMatchObject({ signedIn: false, error: expect.stringContaining('已经添加') })
  await call(HERMES_CHANNELS.clearAuth, addition.accountId)
  await call(HERMES_CHANNELS.clearAuth, accountId)
  expect(getDashboardCredential(accountId)).toBeUndefined()
  expect(await call(HERMES_CHANNELS.rpc, { accountId: sibling, op: 'listSessions' })).toMatchObject({ ok: true })
  await call(HERMES_CHANNELS.clearAuth, sibling)
  await call(HERMES_CHANNELS.clearAuth, profiles[1].accountId)
  expect(await readFile(join(mock.path, 'hermes-accounts.json'), 'utf8')).toBe('{}')
})

it('never saves a session for an absent profile, embedded frame, or proxy-only account', async () => {
  const input = { accountId: 'wrong-profile', baseUrl, dashboardLogin: { ...credentials, profile: 'missing' } }
  await expect(call(HERMES_CHANNELS.configure, input, { ...event, senderFrame: {} })).rejects.toThrow('Desktop window required')
  mock.proxy = true
  try {
    const before = seen.length
    expect(await call(HERMES_CHANNELS.configure, input)).toMatchObject({ signedIn: false, error: expect.stringContaining('代理') })
    expect(seen).toHaveLength(before)
  } finally { mock.proxy = false }
  // The previous test changed the fixture's active bearer generation.
  refreshes = 0
  expect(await call(HERMES_CHANNELS.configure, input)).toMatchObject({ signedIn: false, error: expect.stringContaining('Profile') })
  expect(getHermesAccountMetadata(input.accountId)).toBeNull()
})


it('persists Manual, Smart and YOLO as scoped Profile settings', async () => {
  const accountId = 'approval-mode-settings'
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, op, ...fields })
  const settings = (mode: string) => ({ 'approvals.mode': mode })
  const start = settingsWrites.length
  testApprovalModes.set('math', 'manual')
  try {
    expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
      .toMatchObject({ signedIn: true, dashboardProfile: 'math' })
    expect(await rpc('profileSettings')).toMatchObject({ ok: true, data: settings('manual') })

    for (const [before, next] of [['manual', 'smart'], ['smart', 'off'], ['off', 'manual']] as const) {
      expect(await rpc('saveProfileSettings', { before: settings(before), changes: settings(next) }))
        .toMatchObject({ ok: true, data: settings(next) })
      expect(await rpc('profileSettings')).toMatchObject({ ok: true, data: settings(next) })
      expect(settingsWrites.at(-1)).toEqual({
        route: '/api/config', payload: { profile: 'math', config: { approvals: { mode: next } } }
      })
    }
    expect(await rpc('saveProfileSettings', { before: settings('off'), changes: settings('smart') }))
      .toMatchObject({ ok: false, status: 409 })
    expect(settingsWrites).toHaveLength(start + 3)
  } finally {
    testApprovalModes.clear()
    settingsWrites.splice(start)
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

function approvalSettingsTest(accountId: string) {
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, op, ...fields })
  const settings = (mode: string) => ({ 'approvals.mode': mode })
  const pending: Promise<unknown>[] = []
  const save = (before: string, next: string) => {
    const request = rpc('saveProfileSettings', { before: settings(before), changes: settings(next) })
    pending.push(request)
    return request
  }
  const start = settingsWrites.length
  testApprovalModes.set('math', 'manual')
  const held: ApprovalWrite[] = []
  holdApprovalWrite = request => {
    if (request.mode !== 'off' || request.profile !== 'math') return false
    held.push(request)
    return true
  }
  return {
    configure: async (profile = 'math') => {
      const login = await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: { ...credentials, profile } }) as HermesAuthStatus
      // Each Profile keeps its own Bot ID. Future reads follow the returned binding.
      if (login.signedIn) accountId = login.accountId
      return login
    },
    read: () => rpc('profileSettings'), save, settings, held,
    writes: () => settingsWrites.slice(start),
    finish: async () => {
      holdApprovalWrite = undefined
      held.splice(0).forEach(request => request.reject())
      await Promise.allSettled(pending)
      testApprovalModes.clear()
      settingsWrites.splice(start)
      await call(HERMES_CHANNELS.deleteGateway, accountId)
    }
  }
}

it('serializes overlapping approval mode saves and requires the newer choice to refresh its baseline', async () => {
  const fixture = approvalSettingsTest('approval-serial-it')
  try {
    await expect(fixture.configure()).resolves.toMatchObject({ signedIn: true, dashboardProfile: 'math' })
    const earlier = fixture.save('manual', 'off')
    await vi.waitFor(() => expect(fixture.held).toHaveLength(1))
    const later = fixture.save('manual', 'smart')
    // The older write has not been applied yet. A reopened menu still sees Manual.
    await expect(fixture.read()).resolves.toMatchObject({ ok: true, data: fixture.settings('manual') })
    expect(fixture.writes()).toHaveLength(1)

    fixture.held.shift()!.accept()
    await expect(earlier).resolves.toMatchObject({ ok: true, data: fixture.settings('off') })
    await expect(later).resolves.toMatchObject({ ok: false, status: 409 })
    expect(fixture.writes()).toHaveLength(1)

    await expect(fixture.read()).resolves.toMatchObject({ ok: true, data: fixture.settings('off') })
    await expect(fixture.save('off', 'smart')).resolves.toMatchObject({ ok: true, data: fixture.settings('smart') })
    await expect(fixture.read()).resolves.toMatchObject({ ok: true, data: fixture.settings('smart') })
    expect(fixture.writes()).toHaveLength(2)
  } finally { await fixture.finish() }
})

it('runs the next approval mode save after the previous write is rejected', async () => {
  const fixture = approvalSettingsTest('approval-rejected-it')
  try {
    await expect(fixture.configure()).resolves.toMatchObject({ signedIn: true })
    const earlier = fixture.save('manual', 'off')
    await vi.waitFor(() => expect(fixture.held).toHaveLength(1))
    const later = fixture.save('manual', 'smart')
    fixture.held.shift()!.reject()
    await expect(earlier).resolves.toMatchObject({ ok: false })
    await expect(later).resolves.toMatchObject({ ok: true, data: fixture.settings('smart') })
    await expect(fixture.read()).resolves.toMatchObject({ ok: true, data: fixture.settings('smart') })
    expect(fixture.writes()).toHaveLength(2)
  } finally { await fixture.finish() }
})

it('drops a queued approval mode save when the account logs into another Profile', async () => {
  const fixture = approvalSettingsTest('approval-rebound-it')
  testApprovalModes.set('ops', 'manual')
  try {
    await expect(fixture.configure()).resolves.toMatchObject({ signedIn: true, dashboardProfile: 'math' })
    const earlier = fixture.save('manual', 'off')
    await vi.waitFor(() => expect(fixture.held).toHaveLength(1))
    const queued = fixture.save('manual', 'smart')

    await expect(fixture.configure('ops')).resolves.toMatchObject({ signedIn: true, dashboardProfile: 'ops' })
    fixture.held.shift()!.accept()
    await expect(earlier).resolves.toMatchObject({ ok: false })
    await expect(queued).resolves.toMatchObject({ ok: false, status: 409 })
    expect(fixture.writes()).toEqual([
      { route: '/api/config', payload: { profile: 'math', config: { approvals: { mode: 'off' } } } }
    ])
    await expect(fixture.read()).resolves.toMatchObject({ ok: true, data: fixture.settings('manual') })
  } finally { await fixture.finish() }
})

it('does not dispatch an approval write if its Profile binding changes during the pre-write proxy lookup', async () => {
  const accountId = 'approval-during-route-it'
  const fixture = approvalSettingsTest(accountId)
  testApprovalModes.set('ops', 'manual')
  let resumeProxyLookup: (() => void) | undefined
  try {
    await expect(fixture.configure()).resolves.toMatchObject({ signedIn: true, dashboardProfile: 'math' })
    let lookups = 0
    mock.beforeProxyLookup = async id => {
      // Let the settings read complete, then delay routing for its matching write.
      if (id === accountId && ++lookups === 2) {
        await new Promise<void>(resolve => { resumeProxyLookup = resolve })
      }
    }
    const saving = fixture.save('manual', 'smart')
    await vi.waitFor(() => expect(resumeProxyLookup).toBeDefined())
    expect(fixture.writes()).toHaveLength(0)

    await expect(fixture.configure('ops')).resolves.toMatchObject({ signedIn: true, dashboardProfile: 'ops' })
    resumeProxyLookup!()
    const result = await saving
    expect(fixture.writes()).toHaveLength(0)
    expect(result).toMatchObject({ ok: false, status: 409 })
    await expect(fixture.read()).resolves.toMatchObject({ ok: true, data: fixture.settings('manual') })
  } finally {
    mock.beforeProxyLookup = undefined
    resumeProxyLookup?.()
    await fixture.finish()
  }
})

it('reads only editable Profile settings and writes narrow Dashboard changes to the selected Profile', async () => {
  const settingsId = 'settings-it'
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId: settingsId, op, ...fields })
  await expect(call(HERMES_CHANNELS.configure, { accountId: settingsId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true, dashboardProfile: 'math' })
  const baseline = { 'agent.max_turns': 90, 'agent.reasoning_effort': 'medium', 'memory.memory_enabled': true,
    'terminal.backend': 'docker', 'terminal.timeout': 120, 'terminal.docker_image': 'example/terminal:stable',
    'terminal.docker_volumes': '/data:/data:ro', 'terminal.vercel_runtime': 'node24', 'stt.enabled': true, 'stt.provider': '' }
  expect(await rpc('profileSettings')).toEqual({ ok: true, data: baseline })
  await expect(call(HERMES_CHANNELS.rpc, { accountId: settingsId, op: 'profileSettings' }, { ...event, senderFrame: {} }))
    .rejects.toThrow('Desktop window')
  expect(await rpc('saveProfileSettings', { before: baseline, changes: { 'agent.max_turns': 40 } }))
    .toEqual({ ok: true, data: { ...baseline, 'agent.max_turns': 40 } })
  expect(settingsWrites.at(-1)).toEqual({
    route: '/api/config', payload: { profile: 'math', config: { agent: { max_turns: 40 } } }
  })
  expect(await rpc('saveProfileSettings', { before: baseline, changes: { 'agent.max_turns': 60 } }))
    .toMatchObject({ ok: false, status: 409 })
  expect(await rpc('saveProfileSettings', { before: baseline, changes: { 'provider_token': 'unexpected' } }))
    .toMatchObject({ ok: false })
  expect(settingsWrites).toHaveLength(1)
  const terminalChanges = {
    'terminal.docker_image': 'example/terminal:new', 'terminal.docker_volumes': '/data:/data:ro\r\n\n /new:/workspace/new:ro \n'
  }
  expect(await rpc('saveProfileSettings', { before: baseline, changes: terminalChanges }))
    .toMatchObject({ ok: true, data: {
      'terminal.docker_image': 'example/terminal:new', 'terminal.docker_volumes': '/data:/data:ro\n/new:/workspace/new:ro'
    } })
  expect(settingsWrites.at(-1)).toEqual({
    route: '/api/config', payload: { profile: 'math', config: { terminal: {
      docker_image: 'example/terminal:new', docker_volumes: ['/data:/data:ro', '/new:/workspace/new:ro']
    } } }
  })
  expect(await rpc('saveProfileSettings', { before: baseline, changes: { 'terminal.docker_volumes': '' } }))
    .toMatchObject({ ok: false, status: 409 })
  const savedVolumes = { 'terminal.docker_volumes': '/data:/data:ro\n/new:/workspace/new:ro' }
  expect(await rpc('saveProfileSettings', { before: savedVolumes, changes: { 'terminal.docker_volumes': '' } }))
    .toMatchObject({ ok: true, data: { 'terminal.docker_volumes': '' } })
  expect(settingsWrites.at(-1)).toMatchObject({ payload: { config: { terminal: { docker_volumes: [] } } } })

  expect(await rpc('auxiliaryModels')).toEqual({ ok: true, data: [
    { task: 'vision', provider: 'auto', model: '', label: undefined }
  ] })
  const selection = { slot: 'auxiliary', task: 'vision', provider: 'test-provider', model: 'test-model' }
  expect(await rpc('saveProfileModel', { selection })).toEqual({
    ok: true, data: { applied: false, warning: 'Confirm test model' }
  })
  expect(await rpc('saveProfileModel', { selection: { ...selection, confirmed: true } })).toEqual({
    ok: true, data: { applied: true, provider: 'test-provider', model: 'test-model' }
  })
  expect(settingsWrites.at(-1)).toEqual({ route: '/api/model/set', payload: {
    scope: 'auxiliary', task: 'vision', provider: 'test-provider', model: 'test-model', confirm_expensive_model: true, profile: 'math'
  } })

  for (const [kind, name, route] of [
    ['skills', 'category/skill', '/api/skills/toggle'],
    ['toolsets', 'terminal', '/api/tools/toolsets/terminal'],
    ['mcp', 'test-mcp', '/api/mcp/servers/test-mcp/enabled']
  ]) {
    expect(await rpc('setProfileCapability', { kind, name, enabled: false })).toMatchObject({ ok: true })
    expect(settingsWrites.at(-1)).toEqual({ route, payload: {
      profile: 'math', enabled: false, ...(kind === 'skills' ? { name } : {})
    } })
  }
  expect(await rpc('listMessagingChannels')).toEqual({ ok: true, data: [
    { id: 'telegram', name: 'Telegram', configured: true, enabled: true, state: 'connected', canEdit: true }
  ] })
  expect(await rpc('setMessagingChannel', { channel: 'telegram', enabled: false })).toMatchObject({ ok: true, data: { enabled: false } })
  expect(settingsWrites.at(-1)).toEqual({ route: '/api/messaging/platforms/telegram', payload: { enabled: false, profile: 'math' } })
  expect(await rpc('setMessagingChannel', { channel: 'api_server', enabled: false })).toMatchObject({ ok: false })

  expect(await rpc('mcpServers')).toEqual({ ok: true, data: [{ name: 'test-mcp', enabled: false, plugin: undefined }] })
  await call(HERMES_CHANNELS.clearAuth, settingsId)
})

it.each([
  'unavailable', 'disable', 'missing', 'opposite', 'forbidden', 'precheck', 'reject', 'deny', 'unchanged', 'before', 'after'
] as const)(
  'distinguishes messaging channel writes from their readback (%s)', async scenario => {
    const accountId = 'channel-toggle'
    const configure = () => call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })
    await expect(configure()).resolves.toMatchObject({ signedIn: true })
    const requests: string[] = []
    const enabled = scenario === 'disable' || scenario === 'unchanged'
    const row = { id: 'telegram', name: 'Telegram', configured: true, enabled, state: enabled ? 'connected' : 'disabled' }
    let release: (() => void) | undefined
    channelRequest = (method, respond) => {
      requests.push(method)
      if (method === 'PUT') {
        if (scenario === 'reject') return respond({}, 503)
        return respond({ ok: scenario !== 'deny' })
      }
      if (requests.length === 1) {
        if (scenario === 'precheck') return respond({}, 503)
        if (scenario === 'before') mock.beforeProxyLookup = async id => {
          if (id !== accountId) return
          mock.beforeProxyLookup = undefined
          await new Promise<void>(resolve => { release = resolve })
        }
        return respond({ platforms: [{ ...row, env_vars: [{ value: 'not-for-client' }] }] })
      }
      if (scenario === 'after') { release = () => respond({}, 503); return }
      if (scenario === 'forbidden') return respond({}, 403)
      if (scenario === 'missing') return respond({ platforms: [] })
      if (scenario === 'opposite') return respond({ platforms: [row] })
      respond({}, 503)
    }
    try {
      const pending = call(HERMES_CHANNELS.rpc, { accountId, op: 'setMessagingChannel', channel: 'telegram', enabled: scenario !== 'disable' })
      if (scenario === 'before' || scenario === 'after') {
        await vi.waitFor(() => expect(release).toBeDefined())
        await expect(configure()).resolves.toMatchObject({ signedIn: true })
        release!()
        release = undefined
      }
      const result = await pending
      if (scenario === 'before' || scenario === 'after') {
        expect(result).toMatchObject({ ok: false, status: 409 })
      } else if (scenario === 'precheck' || scenario === 'reject' || scenario === 'deny') {
        expect(result).toMatchObject({ ok: false })
      } else if (scenario === 'forbidden') {
        expect(result).toMatchObject({ ok: false, status: 403 })
      } else if (scenario === 'unchanged' || scenario === 'opposite') {
        expect(result).toEqual({ ok: true, data: { ...row, canEdit: true } })
      } else {
        expect(result).toEqual({ ok: true, data: {
          ...row, canEdit: true, enabled: !enabled, state: '', verificationPending: true
        } })
      }
      expect(requests).toEqual(['before', 'unchanged', 'precheck'].includes(scenario) ? ['GET']
        : scenario === 'reject' || scenario === 'deny' ? ['GET', 'PUT'] : ['GET', 'PUT', 'GET'])
    } finally {
      release?.()
      channelRequest = undefined
      mock.beforeProxyLookup = undefined
      await call(HERMES_CHANNELS.clearAuth, accountId)
    }
  }
)

it('reports malformed transcripts and unavailable capability lists without presenting them as empty', async () => {
  const accountId = 'read-errors'
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, op, ...fields })
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  try {
    expect(await rpc('getSessionMessages', { sessionId: 'malformed' }))
      .toMatchObject({ ok: false, status: 502, message: 'Hermes 返回的会话消息格式无效' })
    for (const [op, path] of [['skills', '/api/skills'], ['toolsets', '/api/tools/toolsets'], ['mcpServers', '/api/mcp/servers']]) {
      unavailableCapability = path
      expect(await rpc(op!)).toMatchObject({ ok: false, status: 404, message: '当前 Hermes 网关未提供此列表接口' })
    }
  } finally {
    unavailableCapability = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it.each(['cached', 'in flight'])('discards %s tool history when its session is deleted', async state => {
  const accountId = 'tool-cache-delete'
  const sessionId = 'tool-cache-test'
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, op, sessionId, ...fields })
  const getDetail = () => rpc('getSessionToolDetail', { toolId: 'tool-fixture', historyOffset: 0 })
  toolHistoryDeleted = false
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  let release: (() => void) | undefined
  try {
    let pending: ReturnType<typeof getDetail> | undefined
    if (state === 'cached') {
      await expect(rpc('getSessionToolHistory', { offset: 0 })).resolves.toMatchObject({ ok: true })
      await expect(getDetail()).resolves.toMatchObject({ ok: true, data: { output: 'saved fixture output' } })
    } else {
      const requested = new Promise<void>(resolve => { delayedToolPage = reply => { release = reply; resolve() } })
      pending = getDetail()
      await requested
    }
    await expect(rpc('deleteSession')).resolves.toMatchObject({ ok: true })
    if (pending) {
      release?.()
      release = undefined
      await expect(pending).resolves.toMatchObject({ ok: false, status: 409 })
    }
    await expect(getDetail()).resolves.toMatchObject({ ok: false, status: 404 })
  } finally {
    release?.()
    delayedToolPage = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it.each([false, true])('scopes legacy session.delete replies and tool caches to the issuing login (relogin: %s)', async relogin => {
  const accountId = 'legacy-delete-it'
  const sessionId = 'tool-cache-test'
  const configure = () => call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, op, sessionId, ...fields })
  await expect(configure()).resolves.toMatchObject({ signedIn: true })
  toolHistoryDeleted = false
  unavailableCapability = `/api/sessions/${sessionId}/mutation-snapshot`
  const arrived = new Promise<() => void>(resolve => {
    backgroundGateway = (method, params, send) => {
      expect(method).toBe('session.delete')
      expect(params.session_id).toBe(sessionId)
      resolve(() => send({ result: { ok: true } }))
    }
  })
  try {
    const deletion = rpc('deleteSession')
    const release = await arrived
    backgroundGateway = undefined
    if (relogin) await expect(configure()).resolves.toMatchObject({ signedIn: true })
    await expect(rpc('getSessionToolHistory', { offset: 0 })).resolves.toMatchObject({ ok: true })
    // An evicted page cannot be read back from the fixture.
    toolHistoryDeleted = true
    release()
    const result = await deletion
    await expect(rpc('getSessionToolDetail', { toolId: 'tool-fixture', historyOffset: 0 })).resolves.toMatchObject(
      relogin ? { ok: true, data: { output: 'saved fixture output' } } : { ok: false, status: 404 })
    expect(result).toMatchObject(relogin ? { ok: false, status: 409 } : { ok: true })
  } finally {
    backgroundGateway = undefined
    unavailableCapability = undefined
    toolHistoryDeleted = false
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('discards a Dashboard read that finishes after the account disconnects', async () => {
  const accountId = 'delayed-read'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const arrived = new Promise<() => void>(resolve => { delayedTranscript = resolve })
  const pending = call(HERMES_CHANNELS.rpc, { accountId, op: 'getSessionMessages', sessionId: 'delayed' })
  const answer = await arrived
  try {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  } finally {
    delayedTranscript = undefined
    answer()
  }
  expect(await pending).toMatchObject({ ok: false, message: 'Hermes 登录已更改，请重试' })
})

it('distinguishes an unavailable subagent roster from a confirmed empty roster', async () => {
  const accountId = 'roster-format'
  const request = { op: 'getSessionSubagents', accountId, sessionId: 'old-session' }
  await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })
  try {
    subagentRoster = undefined
    await expect(call(HERMES_CHANNELS.rpc, request)).resolves.toMatchObject({
      ok: false, message: expect.stringContaining('子代理列表格式无效')
    })
    subagentRoster = []
    await expect(call(HERMES_CHANNELS.rpc, request)).resolves.toMatchObject({ ok: true, data: [] })
  } finally {
    subagentRoster = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('streams delegation goals and results even when subagent.list returns no details', async () => {
  const id = 'delegate-no-list'
  await call(HERMES_CHANNELS.configure, { accountId: id, baseUrl, dashboardLogin: credentials })
  try {
    const response = await call(HERMES_CHANNELS.rpc, { op: 'sendMessage', accountId: id, sessionId: 'old-session',
      text: 'delegate fixture', requestId: 'delegate-no-list', dashboardModel: null })
    expect(response).toMatchObject({ ok: true })
    const frames = mock.contents.send.mock.calls.map(([, frame]) => frame)
      .filter(frame => frame.requestId === 'delegate-no-list' && frame.type === 'activity')
    expect(frames).toEqual(expect.arrayContaining([
      expect.objectContaining({ subagentList: [expect.objectContaining({ goal: '检查文件', context: '核对目录', status: 'running' })] }),
      expect.objectContaining({ subagentList: [expect.objectContaining({ goal: '检查文件', result: '目录已核对', status: 'completed' })] })
    ]))
  } finally { await call(HERMES_CHANNELS.clearAuth, id) }
})

it('ignores stale aggregate counts and tools that only inspect subagents', async () => {
  const id = 'unrelated-subagent-count'
  await call(HERMES_CHANNELS.configure, { accountId: id, baseUrl, dashboardLogin: credentials })
  const before = subagentReads
  try {
    await expect(call(HERMES_CHANNELS.rpc, { op: 'sendMessage', accountId: id, sessionId: 'old-session',
      text: 'ordinary turn with stale subagent usage', requestId: id, dashboardModel: null })).resolves.toMatchObject({ ok: true })
    const frames = mock.contents.send.mock.calls.map(([, frame]) => frame)
      .filter(frame => frame.requestId === id && frame.type === 'activity' && frame.busy)
    expect(frames.length).toBeGreaterThan(0)
    expect(frames.every(frame => frame.subagents === 0)).toBe(true)
    expect(subagentReads).toBe(before)
  } finally { await call(HERMES_CHANNELS.clearAuth, id) }
})

it('counts only live children of the current delegation and clears the count before the parent finishes', async () => {
  const id = 'current-subagent-roster'
  await call(HERMES_CHANNELS.configure, { accountId: id, baseUrl, dashboardLogin: credentials })
  const frames = () => mock.contents.send.mock.calls.map(([, frame]) => frame)
    .filter(frame => frame.requestId === id && frame.type === 'activity' && frame.busy)
  const previous = { subagent_id: 'previous-child', delegation_id: 'previous-batch', goal: '检查文件', status: 'running' }
  const current = { subagent_id: 'current-child', delegation_id: 'batch', goal: '检查文件', status: 'running' }
  const priorReads = subagentReads
  subagentRoster = [previous]
  const sending = call(HERMES_CHANNELS.rpc, { op: 'sendMessage', accountId: id, sessionId: 'old-session',
    text: 'delegate fixture with roster', requestId: id, dashboardModel: null })
  try {
    await vi.waitFor(() => expect(subagentReads).toBeGreaterThan(priorReads))
    expect(frames().at(-1)).toMatchObject({ subagents: 0, subagentList: [{ goal: '检查文件', status: 'running' }] })
    subagentRoster = [previous, current]
    subagentFixture!.complete()
    await vi.waitFor(() => expect(frames().at(-1)).toMatchObject({ subagents: 1, subagentList: [
      { subagentId: 'current-child', status: 'running' }
    ] }), { timeout: 3500 })
    subagentRoster = []
    await vi.waitFor(() => expect(frames().at(-1)).toMatchObject({ subagents: 0, subagentList: [
      { subagentId: 'current-child', status: 'dispatched' }
    ] }), { timeout: 3500 })
    expect(frames().flatMap(frame => frame.subagentList ?? []).every(child => child.subagentId !== 'previous-child')).toBe(true)
    expect(frames().every(frame => frame.subagents <= 1)).toBe(true)
  } finally {
    subagentFixture?.finish()
    subagentFixture = undefined
    subagentRoster = undefined
    try { await expect(sending).resolves.toMatchObject({ ok: true }) }
    finally { await call(HERMES_CHANNELS.clearAuth, id) }
  }
})

it('reads an exact batch completion even when its delegation is outside the recent history page', async () => {
  const id = 'detached-delegation-outcome'
  await call(HERMES_CHANNELS.configure, { accountId: id, baseUrl, dashboardLogin: credentials })
  try {
    const request = { op: 'getSessionMessages', accountId: id, sessionId: 'detached-delegation', recentOnly: true }
    await expect(call(HERMES_CHANNELS.rpc, request)).resolves.toMatchObject({ ok: true, data: [] })
    await expect(call(HERMES_CHANNELS.rpc, { ...request, delegationIds: ['wanted-batch'] })).resolves.toMatchObject({
      ok: true, data: { tasks: [], outcomes: [{ delegationId: 'wanted-batch', statuses: ['completed', 'failed'] }] }
    })
  } finally { await call(HERMES_CHANNELS.clearAuth, id) }
})

it('prepares the Dashboard transport before sending and reconnects if it has closed', async () => {
  refreshes = 0
  const id = 'prepared-send-it'
  const rpc = (op: string, input: object = {}) => call(HERMES_CHANNELS.rpc, { accountId: id, op, ...input })
  expect(await call(HERMES_CHANNELS.configure, { accountId: id, baseUrl, dashboardLogin: credentials }))
    .toMatchObject({ signedIn: true })
  try {
    const resumes = sessionResumes.length
    const capabilities = sendSocketCapabilities
    const message = { sessionId: 'old-session', text: 'prepared send fixture', dashboardModel: null }
    expect(await rpc('prepareSend')).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(sendSocketCapabilities).toBe(capabilities + 1))
    expect(sessionResumes).toHaveLength(resumes)

    const tickets = ticket
    expect(await rpc('sendMessage', message)).toMatchObject({ ok: true, data: { sessionId: 'old-session' } })
    expect(ticket).toBe(tickets)
    expect(sendSocketCapabilities).toBe(capabilities + 1)
    expect(sessionResumes.slice(resumes)).toEqual(['old-session'])

    expect(await rpc('prepareSend')).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(sendSocketCapabilities).toBe(capabilities + 2))
    const socket = sendSocket!
    await new Promise<void>(resolve => { socket.once('close', resolve); socket.close() })
    expect(await rpc('sendMessage', message)).toMatchObject({ ok: true })
    expect(sendSocketCapabilities).toBe(capabilities + 3)
  } finally {
    await call(HERMES_CHANNELS.clearAuth, id)
  }
})

it('times only actual reasoning or tool milestones between acceptance and visible content', async () => {
  const accountId = 'timing-milestones-it'
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })).toMatchObject({ signedIn: true })
  const snapshots = () => mock.contents.send.mock.calls.map(([, frame]) => frame)
    .filter(frame => frame.accountId === accountId && frame.details?.sendTiming)
    .map(frame => frame.details.sendTiming)
  try {
    for (const kind of ['reasoning', 'tool']) {
      const before = snapshots().length
      const sending = call(HERMES_CHANNELS.rpc, {
        accountId, op: 'sendMessage', dashboardModel: null, sessionId: 'canonical-stream',
        text: `timing milestones fixture ${kind} first`, requestId: `timing-${kind}`
      })
      await vi.waitFor(() => expect(snapshots().slice(before)).toEqual([{ acceptedMs: expect.any(Number) }]))
      streamFixture!.second()
      await vi.waitFor(() => expect(snapshots().at(-1)?.firstWork).toMatchObject({ kind, elapsedMs: expect.any(Number) }))
      streamFixture!.finish()
      await expect(sending).resolves.toMatchObject({ ok: true, data: { text: 'First visible content' } })
      const timing = snapshots().at(-1)
      expect(timing.response).toBe('streamed')
      expect(timing.firstWork.elapsedMs).toBeGreaterThanOrEqual(timing.acceptedMs)
      expect(timing.firstContentMs).toBeGreaterThanOrEqual(timing.firstWork.elapsedMs)
    }
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('streams the admitted queued turn before completion and retains text when the final frame is empty', async () => {
  const accountId = 'queued-stream-it'
  refreshes = 0
  const rpc = (payload: object) => call(HERMES_CHANNELS.rpc, { accountId, op: 'sendMessage', dashboardModel: null, ...payload })
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })).toMatchObject({ signedIn: true })
  const frames = (requestId: string) => mock.contents.send.mock.calls.map(([, data]) => data)
    .filter(frame => frame.requestId === requestId && frame.type === 'stream')
  try {
    streamFixture = undefined
    const queued = rpc({ sessionId: 'canonical-stream', text: 'stream queued fixture', requestId: 'queued-stream' })
    await vi.waitFor(() => expect(frames('queued-stream').map(frame => frame.text))
      .toEqual(['Commentary without deltas', 'Commentary without deltas\n\nFirst chunk']))
    expect(await rpc({ op: 'sessionModel', sessionId: 'canonical-stream' })).toEqual({
      ok: true, data: { id: '', reasoningEffort: 'low' }
    })
    const timing = mock.contents.send.mock.calls.map(([, frame]) => frame)
      .find(frame => frame.sessionId === 'canonical-stream' && frame.details?.sendTiming?.response === 'streamed')?.details.sendTiming
    expect(timing).toEqual({ acceptedMs: expect.any(Number), firstContentMs: expect.any(Number), response: 'streamed' })
    expect(timing.firstContentMs).toBeGreaterThanOrEqual(timing.acceptedMs)
    const first = frames('queued-stream')[0].messageId
    expect(frames('queued-stream').every(frame => !frame.done && frame.messageId === first)).toBe(true)
    streamFixture!.second()
    await vi.waitFor(() => expect(frames('queued-stream').at(-1)).toMatchObject({
      done: false, messageId: first, text: 'Commentary without deltas\n\nFirst chunk, second chunk'
    }))
    streamFixture!.finish()
    await expect(queued).resolves.toMatchObject({ ok: true, data: { text: 'Commentary without deltas\n\nFirst chunk, second chunk' } })
    expect(frames('queued-stream').at(-1)).toMatchObject({ done: true, messageId: first })

    streamFixture = undefined
    const forwarded = rpc({ sessionId: 'old-session', text: 'stream forwarded fixture', requestId: 'forwarded-stream' })
    let settled = false
    void forwarded.then(() => { settled = true })
    await vi.waitFor(() => expect(streamFixture).toBeDefined())
    expect(settled).toBe(false)
    streamFixture!.finish()
    await expect(forwarded).resolves.toMatchObject({ ok: true, data: { text: '', forwarded: true } })
    expect(mock.contents.send.mock.calls.map(([, frame]) => frame)).toContainEqual(expect.objectContaining({
      sessionId: 'old-session', details: { sendTiming: { acceptedMs: expect.any(Number), response: 'empty', forwarded: true } }
    }))

    streamFixture = undefined
    const full = rpc({ sessionId: 'old-session', text: 'stream forwarded with final text', requestId: 'forwarded-final' })
    await vi.waitFor(() => expect(streamFixture).toBeDefined())
    expect(frames('forwarded-final')).toEqual([])
    streamFixture!.finish()
    await expect(full).resolves.toMatchObject({ ok: true, data: { text: 'Final passage only', forwarded: true } })
    expect(frames('forwarded-final')).toEqual([expect.objectContaining({ text: 'Final passage only', done: true })])
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it.each(['without acknowledgement', 'with late contradiction'])(
  'streams a verified admission without taking another turn’s text %s', async (scenario) => {
  const accountId = 'observed-admission-it'
  const requestId = 'observed-admission-' + scenario
  const events = () => mock.contents.send.mock.calls.map(([, frame]) => frame).filter(frame => frame.requestId === requestId)
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })).toMatchObject({ signedIn: true })
  try {
    releaseObservedAdmission = undefined
    streamFixture = undefined
    const sending = call(HERMES_CHANNELS.rpc, { accountId, op: 'sendMessage', dashboardModel: null,
      sessionId: 'canonical-stream', text: 'observe canonical admission before receipt ' + scenario, requestId })
    await vi.waitFor(() => expect(releaseObservedAdmission).toBeTypeOf('function'))
    expect(events().filter(frame => frame.type === 'accepted' || frame.type === 'stream')).toEqual([])

    releaseObservedAdmission!()
    await vi.waitFor(() => expect(events().filter(frame => frame.type === 'stream').map(frame => frame.text))
      .toEqual(['Current reply']))
    expect(events()).toContainEqual(expect.objectContaining({ type: 'approvals', pending: [
      expect.objectContaining({ id: 'observed-approval' })
    ] }))
    streamFixture!.second()
    await vi.waitFor(() => expect(events().filter(frame => frame.type === 'stream').map(frame => frame.text))
      .toEqual(['Current reply', 'Current reply streams']))
    streamFixture!.finish()
    await expect(sending).resolves.toMatchObject({ ok: true, data: { text: 'Current reply streams' } })
    expect(events().filter(frame => frame.type === 'accepted')).toHaveLength(1)
    expect(events().filter(frame => frame.done === true)).toEqual([expect.objectContaining({
      type: 'stream', text: 'Current reply streams'
    })])
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('replays a legacy burst before acknowledgement with its offsets, commentary and terminal frame intact', async () => {
  const accountId = 'legacy-stream-burst-it'
  const requestId = 'legacy-stream-burst'
  const events = () => mock.contents.send.mock.calls.map(([, frame]) => frame).filter(frame => frame.requestId === requestId)
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })).toMatchObject({ signedIn: true })
  try {
    releaseStreamAck = undefined
    const sending = call(HERMES_CHANNELS.rpc, { accountId, op: 'sendMessage', dashboardModel: null,
      sessionId: 'old-session', text: 'burst before stream receipt', requestId })
    await vi.waitFor(() => expect(releaseStreamAck).toBeTypeOf('function'))
    expect(events().filter(frame => frame.type === 'accepted' || frame.type === 'stream')).toEqual([])

    releaseStreamAck!()
    const text = 'Earlier commentary\n\n' + '0123456789'.repeat(27)
    await expect(sending).resolves.toMatchObject({ ok: true, data: { text } })
    expect(events().filter(frame => frame.type === 'accepted')).toHaveLength(1)
    expect(events().filter(frame => frame.done === true)).toEqual([expect.objectContaining({ type: 'stream', text })])
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('reports an oversized pre-acknowledgement buffer without publishing a truncated reply or resubmitting the input', async () => {
  const accountId = 'legacy-stream-limit-it'
  const requestId = 'legacy-stream-limit'
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })).toMatchObject({ signedIn: true })
  try {
    await expect(call(HERMES_CHANNELS.rpc, { accountId, op: 'sendMessage', dashboardModel: null,
      sessionId: 'old-session', text: 'unmergeable stream overflow', requestId }))
      .resolves.toMatchObject({ ok: false, code: 'stream-overflow' })
    const events = mock.contents.send.mock.calls.map(([, frame]) => frame).filter(frame => frame.requestId === requestId)
    expect(events.filter(frame => frame.type === 'accepted')).toHaveLength(1)
    expect(events.filter(frame => frame.type === 'stream')).toEqual([])
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it.each(['submit refused', 'submit rate limited'])('retains only a newly created session on explicit refusal (%s)', async text => {
  const accountId = 'created-before-refusal'
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .toMatchObject({ signedIn: true })
  try {
    const before = promptRequests.length
    for (const sessionId of ['old-session', 'draft_first', undefined]) {
      const requestId = text + '-' + sessionId
      const result = await call(HERMES_CHANNELS.rpc, { accountId, op: 'sendMessage', requestId, text,
        sessionId, sessionKey: 'fresh', dashboardModel: null })
      expect(result).toMatchObject({ ok: false })
      if (text === 'submit rate limited') expect(result).toMatchObject({ status: 429, code: 'rate_limited' })
      else expect(result).toMatchObject({ message: 'Hermes 未接收消息，请检查会话状态' })
      if (sessionId === 'old-session') expect(result).not.toHaveProperty('sessionId')
      else expect(result).toHaveProperty('sessionId', 'canonical-approval')
      expect(mock.contents.send.mock.calls.map(([, frame]) => frame)
        .filter(frame => frame.requestId === requestId && frame.type === 'accepted')).toEqual([])
    }
    expect(promptRequests.slice(before).map(request => request.text)).toEqual([text, text, text])
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('reports a confirmed creation separately from prompt acceptance when configuration fails', async () => {
  const accountId = 'created-before-config'
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .toMatchObject({ signedIn: true })
  try {
    const before = promptRequests.length
    for (const sessionId of ['draft_first', 'old-session']) {
      const requestId = 'failed-setup-' + sessionId
      const result = await call(HERMES_CHANNELS.rpc, { accountId, op: 'sendMessage', text: 'unsent', requestId,
        sessionId, dashboardModel: { id: 'unknown', provider: 'test-provider' } })
      expect(result).toMatchObject({ ok: false, code: 'model-config-rejected' })
      if (sessionId === 'draft_first') expect(result).toHaveProperty('sessionId', 'canonical-approval')
      else expect(result).not.toHaveProperty('sessionId')
      expect(promptRequests).toHaveLength(before)
      expect(mock.contents.send.mock.calls.map(([, frame]) => frame)
        .filter(frame => frame.requestId === requestId && frame.type === 'accepted')).toEqual([])
    }
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('shows generation-bound approvals in the assigned session and clears a decision made by another viewer', async () => {
  const accountId = 'canonical-approvals'
  const rpc = (op: string, input: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, op, ...input })
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .toMatchObject({ signedIn: true })
  const scope = { botId: 'fixture-bot', sessionId: 'canonical-approval', sessionKey: 'draft-selection' }
  const sending = rpc('sendMessage', { ...scope, sessionId: 'draft_approval', text: 'canonical approval fixture',
    requestId: 'canonical-run', dashboardModel: null })
  try {
    await vi.waitFor(() => expect(mock.contents.send.mock.calls.map(([, frame]) => frame)).toContainEqual(
      expect.objectContaining({ type: 'approvals', accountId, scope, pending: [
        expect.objectContaining({ id: 'current-1', detail: 'pwd', decisionOptions: ['allow_once', 'deny'] }),
        expect.objectContaining({ id: 'current-2' })
      ] })
    ))
    expect(await rpc('listApprovals', { scope, restore: true })).toMatchObject({ ok: true, data: {
      requestId: 'canonical-run', pending: [{ id: 'current-1' }, { id: 'current-2' }]
    } })
    const decision = { scope, approvalId: 'current-1', approvalRunId: 'canonical-run', decision: 'deny' }
    expect(await rpc('decideApproval', { ...decision, scope: { ...scope, sessionId: 'elsewhere' } })).toMatchObject({ ok: false })
    expect(await rpc('decideApproval', { ...decision, decision: 'allow_always' })).toMatchObject({ ok: false })
    expect(canonicalApprovalDecisions).toHaveLength(0)
    expect(await rpc('decideApproval', decision)).toMatchObject({ ok: true })
    expect(canonicalApprovalDecisions).toEqual([{ profile: 'math', session_id: 'runtime-session',
      execution_generation: 17, prompt_id: 'current-1', choice: 'deny' }])
    canonicalApprovalFixture!.settle()
    await vi.waitFor(async () => expect(await rpc('listApprovals', { scope })).toEqual({ ok: true, data: { pending: [] } }))
    canonicalApprovalFixture!.finish()
    await expect(sending).resolves.toMatchObject({ ok: true, data: { text: 'Done', sessionId: scope.sessionId } })
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
    await sending
  }
})

it('redirects the original runtime and only falls back after an unsupported error at a known tool boundary', async () => {
  refreshes = 0
  const id = 'steer-it'
  const rpc = (op: string, input: object = {}) => call(HERMES_CHANNELS.rpc, { accountId: id, op, ...input })
  expect(await call(HERMES_CHANNELS.configure, { accountId: id, baseUrl, dashboardLogin: credentials }))
    .toMatchObject({ signedIn: true })
  const scope = { botId: 'bot-1', sessionId: 'canonical-steer', sessionKey: 'selection-1' }
  const original = rpc('sendMessage', { ...scope, text: 'turn to steer', requestId: 'run-steer', dashboardModel: null })
  try {
    await vi.waitFor(() => expect(releaseSteerPrompt).toBeTypeOf('function'))
    const followup = rpc('steerMessage', { ...scope, text: 'follow this' })
    expect(await rpc('steerMessage', { ...scope, botId: 'different-bot', text: 'do not send' })).toMatchObject({ ok: false })
    expect(await rpc('steerMessage', { ...scope, sessionKey: 'different-session', text: 'do not send' })).toMatchObject({ ok: false })
    expect(redirectRequests).toHaveLength(0)
    releaseSteerPrompt!()
    expect(await followup).toMatchObject({ ok: false, code: 'steer-awaiting-approval' })
    expect(redirectRequests).toHaveLength(0)
    expect(await rpc('listApprovals', { scope })).toMatchObject({
      ok: true, data: { requestId: 'run-steer', pending: [{ id: 'srq-fixture', decisionOptions: ['allow_once', 'deny'] }] }
    })
    expect(await rpc('listApprovals', { scope: { ...scope, sessionId: 'different-session' } }))
      .toEqual({ ok: true, data: { pending: [] } })
    const decision = { scope, approvalId: 'srq-fixture', approvalRunId: 'run-steer', decision: 'deny' }
    expect(await rpc('decideApproval', { ...decision, scope: { ...scope, sessionKey: 'elsewhere' } })).toMatchObject({ ok: false })
    expect(await rpc('decideApproval', { ...decision, approvalRunId: 'previous-run' })).toMatchObject({ ok: false })
    expect(approvalReplies).toHaveLength(0)
    expect(await rpc('decideApproval', decision)).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(approvalReplies).toEqual([{ choice: 'deny' }]))
    expect(await rpc('listApprovals', { scope })).toMatchObject({ ok: true, data: { pending: [] } })
    expect(await rpc('steerMessage', { ...scope, text: 'follow this' })).toEqual({ ok: true, data: { redirected: true } })
    expect(await rpc('steerMessage', { ...scope, text: 'decline this' })).toMatchObject({ ok: false, code: 'steer-unconfirmed' })
    expect(await rpc('steerMessage', { ...scope, text: 'not delivered' })).toMatchObject({
      ok: false, code: 'steer-not-applied', message: '网关未接收这条追加消息。请等本轮结束后重试'
    })
    expect(await rpc('steerMessage', { ...scope, text: 'legacy rejection' })).toMatchObject({ ok: false, code: 'steer-unconfirmed' })
    // A scoped rejection matching execution_generation, authority_epoch and text without delivered: true
    // is a definite refusal even when the gateway omits delivered: false.
    expect(await rpc('steerMessage', { ...scope, text: 'canonical rejection' })).toMatchObject({
      ok: false, code: 'steer-not-applied', message: '网关未接收这条追加消息。请等本轮结束后重试'
    })
    expect(redirectRequests).toEqual([
      { session_id: 'runtime-session', text: 'follow this', profile: 'math', execution_generation: 12 },
      { session_id: 'runtime-session', text: 'decline this', profile: 'math', execution_generation: 12 },
      { session_id: 'runtime-session', text: 'not delivered', profile: 'math', execution_generation: 12 },
      { session_id: 'runtime-session', text: 'legacy rejection', profile: 'math', execution_generation: 12 },
      { session_id: 'runtime-session', text: 'canonical rejection', profile: 'math', execution_generation: 12 }
    ])
    expect(await rpc('steerMessage', { ...scope, text: 'contradictory rejection' }))
      .toMatchObject({ ok: false, code: 'steer-unconfirmed' })
    for (const text of ['rpc session busy', 'rpc not found', 'rpc runtime draining', 'rpc permission denied']) {
      expect(await rpc('steerMessage', { ...scope, text })).toMatchObject({ ok: false, code: 'steer-not-applied' })
    }
    expect(await rpc('steerMessage', { ...scope, text: 'wrong generation receipt' }))
      .toMatchObject({ ok: false, code: 'steer-unconfirmed' })
    for (const text of ['foreign refusal epoch', 'foreign refusal generation', 'foreign refusal text', 'unscoped refusal']) {
      expect(await rpc('steerMessage', { ...scope, text })).toMatchObject({ ok: false, code: 'steer-unconfirmed' })
    }
    expect(await rpc('steerMessage', { ...scope, text: 'legacy queued receipt' }))
      .toMatchObject({ ok: false, code: 'steer-unconfirmed' })
    expect(steerRequests).toHaveLength(0)
    expect(await rpc('steerMessage', { ...scope, text: 'unsupported in tool' })).toEqual({ ok: true, data: { steered: true } })
    expect(steerRequests).toEqual([
      { session_id: 'runtime-session', text: 'unsupported in tool', profile: 'math', execution_generation: 12 }
    ])
    const interrupts = interruptRequests.length
    expect(await rpc('interruptSession', { ...scope, sessionId: 'different-session' })).toMatchObject({ ok: false })
    expect(interruptRequests).toHaveLength(interrupts)
    expect(await rpc('interruptSession', { ...scope, requestId: 'run-steer' })).toMatchObject({ ok: true, data: { stopped: false } })
    expect(cancelRequests.at(-1)).toMatchObject({ admission_id: 'local-steer-admission' })
    expect(interruptRequests).toHaveLength(interrupts)
    completeSteerTurn!()
    expect(await original).toMatchObject({ ok: true, data: { sessionId: 'canonical-steer', text: 'original reply finished' } })
    expect(await rpc('steerMessage', { ...scope, text: 'too late' })).toMatchObject({ ok: false })
    const external = { ...scope, sessionId: 'external-working', externalTurn: true }
    expect(await rpc('steerMessage', { ...external, text: 'follow this' })).toEqual({ ok: true, data: { redirected: true } })
    expect(redirectRequests.at(-1)).toEqual({ session_id: 'external-working', profile: 'math', execution_generation: 21, text: 'follow this' })
    expect(await rpc('steerMessage', { ...external, text: 'foreign FIFO receipt' })).toMatchObject({ ok: false, code: 'steer-unconfirmed' })
    expect(await rpc('steerMessage', { ...external, text: 'wrong epoch FIFO receipt' })).toMatchObject({ ok: false, code: 'steer-unconfirmed' })
    expect(await rpc('steerMessage', { ...external, text: 'contradictory FIFO receipt' })).toMatchObject({ ok: false, code: 'steer-unconfirmed' })
    expect(await rpc('steerMessage', { ...external, text: 'confirmed FIFO receipt' })).toMatchObject({ ok: false, code: 'steer-queued' })
    const redirects = redirectRequests.length
    const prompts = promptRequests.length
    expect(await rpc('steerMessage', { ...external, sessionId: 'finished-external-turn', text: 'After completion' }))
      .toMatchObject({ ok: false, code: 'steer-turn-idle' })
    expect(redirectRequests).toHaveLength(redirects)
    expect(promptRequests).toHaveLength(prompts)
    expect(await rpc('sessionLiveStatus', { sessionId: external.sessionId, includeStopTarget: true })).toMatchObject({ ok: true, data: 'working' })
    expect(await rpc('interruptSession', { ...external, stopTarget: 'old-renderer-handle' })).toMatchObject({ ok: true, data: { stopped: false } })
    expect(interruptRequests).toHaveLength(interrupts)
  } finally {
    completeSteerTurn?.()
    await call(HERMES_CHANNELS.clearAuth, id)
  }
})


it('waits for owned legacy stream activity and distinguishes a redirect from a gateway queue', async () => {
  const accountId = 'owned-legacy-steer'
  const scope = { botId: 'owned-bot', sessionId: 'owned-session' }
  const rpc = (op: string, text: string) => call(HERMES_CHANNELS.rpc, { accountId, ...scope, op, text })
  await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })
  const before = promptRequests.length
  const send = rpc('sendMessage', 'Owned legacy stream')
  try {
    await vi.waitFor(() => expect(promptRequests).toHaveLength(before + 1))
    expect(await rpc('steerMessage', 'Owned correction')).toEqual({ ok: true, data: { redirected: true } })
    expect(await rpc('steerMessage', 'legacy queued receipt')).toMatchObject({ ok: false, code: 'steer-queued' })
    expect(promptRequests).toHaveLength(before + 1)
  } finally {
    finishRedirectStream?.()
    await send
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('reattaches using the stored ID and confirms a legacy redirect on the same active turn', async () => {
  refreshes = 0
  const accountId = 'reattach-steer-it'
  await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })
  try {
    const before = sessionResumes.length
    const response = await call(HERMES_CHANNELS.rpc, { op: 'steerMessage', accountId, botId: 'reattach-bot',
      externalTurn: true, sessionId: 'reattach-stored', text: 'Restored correction' })
    expect(response, JSON.stringify(response)).toMatchObject({
      ok: true, data: { redirected: true }
    })
    expect(sessionResumes.slice(before)).toEqual(['reattach-stored', 'reattach-stored'])
    expect(redirectRequests.at(-1)).toMatchObject({ session_id: 'reattach-runtime', text: 'Restored correction' })
  } finally { await call(HERMES_CHANNELS.clearAuth, accountId) }
})

it.each([
  { scope: 'local', verdict: 'stale', status: 'idle', code: 'steer-turn-idle', idleReads: 1 },
  { scope: 'local', verdict: 'not-delivered', status: 'idle', code: 'steer-turn-idle', idleReads: 1 },
  { scope: 'local', verdict: 'rejected-no-flag', status: 'idle', code: 'steer-turn-idle', idleReads: 1 },
  { scope: 'local', verdict: 'not-delivered', status: 'idle', logoutBeforeReceipt: true, code: 'steer-unconfirmed', idleReads: 0 },
  { scope: 'local', verdict: 'unconfirmed', status: 'idle', code: 'steer-unconfirmed', idleReads: 0 },
  { scope: 'external', verdict: 'not-delivered', status: 'idle', code: 'steer-turn-idle', idleReads: 1 },
  { scope: 'external', verdict: 'stale', status: 'working', code: 'steer-not-applied', idleReads: 1 },
  { scope: 'external', verdict: 'not-delivered', status: undefined, code: 'steer-not-applied', idleReads: 1 },
  { scope: 'external', verdict: 'not-delivered', status: 'idle', changeLogin: true, code: 'steer-not-applied', idleReads: 1 }
] as const)('handles a $scope correction with a $verdict receipt and a $status session', async scenario => {
  refreshes = 0
  const accountId = 'correction-race-it'
  const local = scenario.scope === 'local'
  const sessionId = local ? 'canonical-steer' : 'external-working'
  const scope = { botId: 'correction-bot', sessionId }
  const rpc = (op: string, input: object) => call(HERMES_CHANNELS.rpc, { accountId, ...scope, op, ...input })
  const prompts = promptRequests.length
  const redirects = redirectRequests.length
  const changeLogin = 'changeLogin' in scenario && scenario.changeLogin
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })).toMatchObject({ signedIn: true })
  const race = correctionRace = { sessionId, verdict: scenario.verdict, status: scenario.status, finish: local,
    holdIdle: changeLogin, idleReads: 0 } as NonNullable<typeof correctionRace>
  completeSteerTurn = undefined
  let original: unknown
  try {
    if (local) {
      original = rpc('sendMessage', { text: 'turn for delayed correction', requestId: 'delayed-correction', dashboardModel: null })
      await vi.waitFor(() => expect(completeSteerTurn).toBeTypeOf('function'))
    }
    const append = rpc('steerMessage', { text: 'Late correction', ...(!local ? { externalTurn: true } : {}) })
    await vi.waitFor(() => expect(race.respond).toBeTypeOf('function'))
    if (original) await expect(original).resolves.toMatchObject({ ok: true, data: { text: 'original reply finished' } })
    if ('logoutBeforeReceipt' in scenario) {
      expect(race.socketClosed).toBeUndefined()
      await call(HERMES_CHANNELS.clearAuth, accountId)
      await vi.waitFor(() => expect(race.socketClosed).toBe(true))
    } else race.respond!()
    if (changeLogin) {
      await vi.waitFor(() => expect(race.readIdle).toBeTypeOf('function'))
      await call(HERMES_CHANNELS.clearAuth, accountId)
      race.readIdle!()
    }
    await expect(append).resolves.toMatchObject({ ok: false, code: scenario.code })
    expect(race.idleReads).toBe(scenario.idleReads)
    expect(redirectRequests).toHaveLength(redirects + 1)
    expect(promptRequests).toHaveLength(prompts + Number(local))
  } finally {
    correctionRace = undefined
    completeSteerTurn = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it.each([
  { preset: 'model', image: true },
  { preset: 'reasoning', image: true },
  { preset: 'model', image: false },
  { preset: 'reasoning', image: false }
])('checks the legacy owner before applying a $preset preset without Steer (image=$image)', async ({ preset, image }) => {
  refreshes = 0
  const accountId = 'cold-preset-it'
  const effects = () => ({
    models: selectedModels.length, efforts: reasoningChoices.length, uploads: imageUploads.length,
    prompts: promptRequests.length, steers: steerRequests.length, redirects: redirectRequests.length
  })
  const send = (sessionId: string) => call(HERMES_CHANNELS.rpc, {
    op: 'sendMessage', accountId, botId: 'cold-bot', sessionId, text: 'New turn',
    ...(preset === 'model' ? { dashboardModel: { id: 'test-model', provider: 'second-provider' } }
      : { dashboardModel: null, dashboardReasoningEffort: 'none' }),
    ...(image ? { attachments: [{ name: 'fixture.png', mimeType: 'image/png', dataBase64: 'AAAA' }] } : {})
  })
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })).toMatchObject({ signedIn: true })
  try {
    const before = effects()
    // Both sessions resume as idle. Only cold-steer has an active owner in session.active_list.
    await expect.soft(send('cold-steer')).resolves.toMatchObject({
      ok: false, code: 'session-busy', status: 409, sessionId: 'cold-steer'
    })
    expect(effects()).toEqual(before)
    await expect(send('old-session')).resolves.toMatchObject({ ok: true })
    expect(effects()).toEqual({
      ...before, prompts: before.prompts + 1, uploads: before.uploads + Number(image),
      models: before.models + Number(preset === 'model'), efforts: before.efforts + Number(preset === 'reasoning')
    })
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('never sends a correction or prompt to a running legacy session whose generation cannot be fenced', async () => {
  refreshes = 0
  const accountId = 'cold-steer-it'
  const scope = { botId: 'cold-bot', sessionId: 'cold-steer' }
  const rpc = (op: string, input: object) => call(HERMES_CHANNELS.rpc, { accountId, ...scope, op, ...input })
  const promptCount = promptRequests.length
  const steerCount = steerRequests.length
  const redirectCount = redirectRequests.length
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })).toMatchObject({ signedIn: true })
  try {
    expect(await rpc('sendMessage', { text: 'Please add this to the running turn', dashboardModel: null,
      dashboardSteerOnBusy: true })).toMatchObject({ ok: false, code: 'session-busy' })
    expect(promptRequests).toHaveLength(promptCount)
    const append = (text: string) => rpc('steerMessage', { text, externalTurn: true })
    await expect(Promise.all([append('First cold correction'), append('Second cold correction')]))
      .resolves.toMatchObject([{ ok: false, code: 'steer-not-applied' }, { ok: false, code: 'steer-not-applied' }])
    expect(steerRequests).toHaveLength(steerCount)
    expect(redirectRequests).toHaveLength(redirectCount)
    expect(promptRequests).toHaveLength(promptCount)
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('redirects a started forwarded admission twice on the exact owner generation and emits one final reply', async () => {
  refreshes = 0
  const accountId = 'forwarded-steer-it'
  const requestId = 'forwarded-steer-run'
  const scope = { botId: 'forwarded-bot', sessionId: 'forwarded-steer' }
  const rpc = (op: string, input: object) => call(HERMES_CHANNELS.rpc, { accountId, ...scope, op, ...input })
  const promptCount = promptRequests.length
  const redirectCount = redirectRequests.length
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })).toMatchObject({ signedIn: true })
  const sending = rpc('sendMessage', { text: 'forwarded original for steer', dashboardModel: null, requestId })
  try {
    await vi.waitFor(() => expect(forwardedSteer).toBeDefined())
    const append = (text: string) => rpc('steerMessage', { text })
    const first = append('First change')
    const second = append('Second change')
    expect(redirectRequests).toHaveLength(redirectCount)
    forwardedSteer!.start()
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true, data: { redirected: true } }, { ok: true, data: { redirected: true } }
    ])
    expect(redirectRequests.slice(redirectCount)).toEqual([
      { profile: 'math', session_id: 'forwarded-steer', execution_generation: 23, text: 'First change' },
      { profile: 'math', session_id: 'forwarded-steer', execution_generation: 23, text: 'Second change' }
    ])
    forwardedSteer!.activeAdmission = 'different-current-admission'
    await expect(append('Never apply to another admission')).resolves.toMatchObject({ ok: false, code: 'steer-not-applied' })
    expect(redirectRequests).toHaveLength(redirectCount + 2)
    forwardedSteer!.finish()
    await expect(sending).resolves.toMatchObject({ ok: true,
      data: { text: 'Final: First change / Second change', forwarded: true } })
    expect(promptRequests.slice(promptCount)).toEqual([
      { profile: 'math', session_id: 'runtime-session', text: 'forwarded original for steer', queued: true }
    ])
    const terminal = mock.contents.send.mock.calls.map(([, event]) => event)
      .filter(event => event.type === 'stream' && event.requestId === requestId && event.done)
    expect(terminal).toEqual([expect.objectContaining({ text: 'Final: First change / Second change' })])
  } finally {
    forwardedSteer?.finish()
    forwardedSteer = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('treats legacy generation-only rejection without echoed text as steer-unconfirmed while accepting echoed text rejection', async () => {
  refreshes = 0
  const accountId = 'forwarded-steer-text-check'
  const requestId = 'forwarded-steer-text-run'
  const scope = { botId: 'forwarded-bot', sessionId: 'forwarded-steer' }
  const rpc = (op: string, input: object) => call(HERMES_CHANNELS.rpc, { accountId, ...scope, op, ...input })
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })).toMatchObject({ signedIn: true })
  const sending = rpc('sendMessage', { text: 'forwarded original for steer', dashboardModel: null, requestId })
  try {
    await vi.waitFor(() => expect(forwardedSteer).toBeDefined())
    forwardedSteer!.start()
    // authorityEpoch is undefined on forwarded-steer: a rejected reply omitting text must remain steer-unconfirmed.
    await expect(rpc('steerMessage', { text: 'missing text rejection' })).resolves.toMatchObject({
      ok: false, code: 'steer-unconfirmed'
    })
    // Echoing matching text on the same generation without delivered: true is a definite steer-not-applied.
    await expect(rpc('steerMessage', { text: 'echoed text rejection' })).resolves.toMatchObject({
      ok: false, code: 'steer-not-applied', message: '网关未接收这条追加消息。请等本轮结束后重试'
    })
    forwardedSteer!.finish()
    await expect(sending).resolves.toMatchObject({ ok: true })
  } finally {
    forwardedSteer?.finish()
    forwardedSteer = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('stops a forwarded local send only on the owner mounting its exact running admission', async () => {
  const accountId = 'forwarded-stop-it', requestId = 'forwarded-stop-request'
  const scope = { accountId, requestId, botId: 'forwarded-bot', sessionId: 'forwarded-steer' }
  const rpc = (op: string, input: object = {}) => call(HERMES_CHANNELS.rpc, { ...scope, op, ...input })
  await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })
  const sending = rpc('sendMessage', { text: 'forwarded original for steer', dashboardModel: null })
  try {
    await vi.waitFor(() => expect(forwardedSteer).toBeDefined())
    forwardedSteer!.start()
    await vi.waitFor(() => expect(mock.contents.send.mock.calls.map(([, event]) => event)).toContainEqual(
      expect.objectContaining({ type: 'activity', requestId, activityCode: 'working', busy: true })))
    const count = cancelRequests.length
    const interrupts = interruptRequests.length
    forwardedSteer!.activeAdmission = 'a-successor'
    await expect(rpc('stopRun')).resolves.toMatchObject({ ok: true, data: { stopped: false } })
    expect(cancelRequests).toHaveLength(count)
    forwardedSteer!.activeAdmission = 'forwarded-original-admission'
    await expect(rpc('stopRun')).resolves.toMatchObject({ ok: true, data: { stopped: true } })
    expect(cancelRequests.slice(count)).toEqual([
      { profile: 'math', session_id: 'forwarded-steer', admission_id: 'forwarded-original-admission' }
    ])
    expect(interruptRequests).toHaveLength(interrupts)
    await expect(sending).resolves.toMatchObject({ ok: false })
  } finally {
    forwardedSteer?.finish()
    forwardedSteer = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('keeps one streaming reply and its checkpoints across two accepted redirects', async () => {
  refreshes = 0
  const accountId = 'redirect-stream-it'
  const requestId = 'redirect-stream-run'
  const scope = { botId: 'redirect-bot', sessionId: 'canonical-steer' }
  const rpc = (op: string, input: object) => call(HERMES_CHANNELS.rpc, { accountId, ...scope, op, ...input })
  const promptCount = promptRequests.length
  const steerCount = steerRequests.length
  const frames = () => mock.contents.send.mock.calls.map(([, event]) => event)
    .filter(event => event.type === 'stream' && event.requestId === requestId)
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })).toMatchObject({ signedIn: true })
  const sending = rpc('sendMessage', { text: 'Original to redirect while streaming', dashboardModel: null, requestId })
  try {
    await vi.waitFor(() => expect(frames().at(-1)).toMatchObject({ text: 'Old checkpoint', done: false }))
    expect(await rpc('steerMessage', { text: 'unsupported outside tool' })).toMatchObject({ ok: false, code: 'steer-not-applied' })
    expect(steerRequests).toHaveLength(steerCount)
    expect(await rpc('steerMessage', { text: 'First stream correction' })).toEqual({ ok: true, data: { redirected: true } })
    await vi.waitFor(() => expect(frames().at(-1)).toMatchObject({ text: 'Old checkpoint\n\nRevised text', done: false }))
    expect(await rpc('steerMessage', { text: 'Second stream correction' })).toEqual({ ok: true, data: { redirected: true } })
    const full = 'Old checkpoint\n\nRevised text\n\nFinal new text'
    await vi.waitFor(() => expect(frames().at(-1)).toMatchObject({ text: full, done: false }))
    finishRedirectStream!()
    await expect(sending).resolves.toMatchObject({ ok: true, data: { text: full } })
    expect(new Set(frames().map(frame => frame.messageId)).size).toBe(1)
    expect(frames().filter(frame => frame.done)).toEqual([expect.objectContaining({ text: full })])
    expect(promptRequests).toHaveLength(promptCount + 1)
    expect(steerRequests).toHaveLength(steerCount)
  } finally {
    finishRedirectStream?.()
    finishRedirectStream = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('discards context replies from the previous credential owner login for the same account and session', async () => {
  const id = 'quota-relogin-it'
  const configure = () => call(HERMES_CHANNELS.configure, { accountId: id, baseUrl, dashboardLogin: credentials })
  expect(await configure()).toMatchObject({ signedIn: true })
  const profiles = await call(HERMES_CHANNELS.syncProfiles, id) as import('@shared/ipc').HermesProfileView[]
  const sibling = profiles.find(row => row.profile === 'ops')!.accountId
  const stats = () => call(HERMES_CHANNELS.rpc, { accountId: sibling, op: 'sessionContext', sessionId: 'delayed-stats' })
  const deliverOld: Array<() => void> = []
  delayedStats = reply => { deliverOld.push(reply) }
  const sameLogin = stats()
  let old: Promise<unknown> | undefined
  try {
    await vi.waitFor(() => expect(deliverOld).toHaveLength(1))
    const anotherProfile = profiles.find(row => row.profile === 'default')!.accountId
    await updateDashboardProfileBinding(anotherProfile, getHermesAccountRevision(anotherProfile), 'renamed-sibling')
    deliverOld.shift()!()
    await expect(sameLogin).resolves.toMatchObject({ ok: true, data: { usage: { used: 390, limit: 1000 }, performance: { apiCalls: 7 } } })

    old = stats()
    await vi.waitFor(() => expect(deliverOld).toHaveLength(1))
    expect(await configure()).toMatchObject({ signedIn: true })
    expect(mock.contents.send.mock.calls.at(-1)?.[1]).toMatchObject({
      type: 'login', accountId: id, affectedAccountIds: expect.arrayContaining([id, sibling])
    })
    delayedStats = undefined
    await expect(stats()).resolves.toMatchObject({ ok: true, data: { usage: { used: 110, limit: 1000 }, performance: { apiCalls: 1 } } })
    for (const reply of deliverOld.splice(0)) reply()
    const loginChanged = { ok: false, status: 409, message: 'Hermes 登录已更改，请刷新' }
    await expect(old).resolves.toMatchObject(loginChanged)
  } finally {
    delayedStats = undefined
    for (const reply of deliverOld) reply()
    await Promise.all([sameLogin, old])
    for (const row of profiles) await call(HERMES_CHANNELS.clearAuth, row.accountId)
  }
})

it('calculates the cache hit rate from complete stored counts before using the gateway percentage', async () => {
  const accountId = 'cache-hit-stats-it'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  try {
    await expect(call(HERMES_CHANNELS.rpc, { accountId, sessionId: 'cache-hit-fixture', op: 'sessionContext' }))
      .resolves.toEqual({ ok: true, data: { performance: { cacheHitPercent: 50.67 } } })
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('uses exact cache hit counts from the same live frame and publishes a known zero', async () => {
  const accountId = 'cache-hit-live-it'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  try {
    await expect(call(HERMES_CHANNELS.rpc, {
      accountId, sessionId: 'old-session', op: 'sendMessage', text: 'cache hit fixture', dashboardModel: null,
      requestId: 'cache-hit-live-turn'
    })).resolves.toMatchObject({ ok: true, data: { text: 'Finished' } })
    const readings = mock.contents.send.mock.calls.map(([, event]) => event)
      .filter(event => event.type === 'sessionDetails' && event.accountId === accountId)
      .map(event => event.details).filter(details => details.performance)
    expect(readings).toEqual([
      { usage: { used: 9000, limit: 100000, estimated: false }, performance: { cacheHitPercent: 50.67, apiCalls: 2 } },
      { usage: { used: 1500, limit: 100000, estimated: false }, performance: { cacheHitPercent: 0, apiCalls: 1 } }
    ])
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it.each([
  ['same', 50.67],
  ['new', 51],
  ['partial', 50.67],
  ['conflicting', 51],
  ['switched', 51]
])('handles a rounded cache hit rate in a completion with the %s counters', async (sample, cacheHitPercent) => {
  const accountId = `cache-hit-completion-${sample}-it`
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  try {
    await expect(call(HERMES_CHANNELS.rpc, {
      accountId, sessionId: 'old-session', op: 'sendMessage', text: `cache hit fixture ${sample} completion`,
      dashboardModel: null, requestId: `cache-hit-completion-${sample}-turn`
    })).resolves.toMatchObject({ ok: true, data: { text: 'Finished' } })
    const readings = mock.contents.send.mock.calls.map(([, event]) => event)
      .filter(event => event.type === 'sessionDetails' && event.accountId === accountId)
      .map(event => event.details.performance).filter(Boolean)
    expect(readings).toEqual([
      { cacheHitPercent: sample === 'conflicting' ? 51 : 50.67, apiCalls: 2 },
      ...(sample === 'partial' ? [{ tokensPerSecond: 30 }] : []),
      { cacheHitPercent, apiCalls: sample === 'new' ? 3 : 2 }
    ])
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('reads context without resuming and compresses only the scoped stored session when asked', async () => {
  refreshes = 0
  const id = 'context-it'
  const rpc = (op: string, sessionId: string) => call(HERMES_CHANNELS.rpc, { accountId: id, op, sessionId })
  expect(await call(HERMES_CHANNELS.configure, { accountId: id, baseUrl, dashboardLogin: credentials }))
    .toMatchObject({ signedIn: true })
  try {
    const before = sessionResumes.length
    expect(await rpc('sessionContext', 'old-session')).toEqual({ ok: true, data: {
      usage: { used: 373500, limit: 1000000, estimated: true }, compressionCount: 2,
      totals: { input: 12100000, output: 5800 },
      performance: { tokensPerSecond: 31.2, cacheHitPercent: 83 }
    } })
    expect(await rpc('sessionContext', 'legacy-session')).toEqual({ ok: true, data: {} })
    expect(sessionResumes).toHaveLength(before)
    expect(await rpc('compressSession', 'draft_example')).toMatchObject({ ok: false })
    expect(await rpc('compressSession', 'old-session')).toMatchObject({ ok: true, data: {
      status: 'compressed', compaction: { at: expect.any(Number), before: 380000, after: 125000 }
    } })
    expect(compressionRequests.at(-1)).toEqual({
      method: 'session.mutate', profile: 'math', session_id: 'old-session', request_id: expect.any(String),
      operation: 'compress', payload: {}, expected_revision: 7, expected_generation: 3
    })
    expect(sessionResumes).toHaveLength(before)
    expect(await rpc('compressSession', 'legacy-session')).toMatchObject({ ok: true, data: {
      status: 'compressed', compaction: { at: expect.any(Number), before: 373500, after: 120000 }
    } })
    expect(sessionResumes.at(-1)).toBe('legacy-session')
    expect(compressionRequests.at(-1)).toMatchObject({ method: 'session.compress', session_id: 'runtime-session', profile: 'math' })
    noCompressionNeeded = true
    expect(await rpc('compressSession', 'old-session')).toEqual({ ok: true, data: { status: 'noop' } })
  } finally {
    noCompressionNeeded = false
    await call(HERMES_CHANNELS.clearAuth, id)
  }
})

it('reads a profile quota catalog without opening a socket or consulting a session', async () => {
  refreshes = 0
  const accountId = 'quota-overview-it'
  const overview = (fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, op: 'accountQuotaOverview', ...fields })
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const windows = [{ label: 'Session', used_percent: 100 }]
  quotaOverviewCatalog = { providers: [
    { slug: 'openai-codex', name: 'Codex', authenticated: true, usage: { windows } },
    { slug: 'google-ai-ultra', name: 'Google AI Ultra', authenticated: true },
    { slug: 'openrouter', name: 'OpenRouter', authenticated: true, usage: {
      windows, accounts: [{ label: 'private fixture label', windows }]
    } },
    { slug: 'custom-api', name: 'Custom API', is_user_defined: true, usage: { windows } },
    { slug: 'unconfigured', authenticated: false, usage: { windows } },
    { slug: 'moa', auth_type: 'virtual', usage: { windows } }
  ] }
  try {
    const from = seen.length
    const catalogFrom = quotaCatalogRequests.length
    const sessionFrom = sessionQuotaRequests.length
    const commandsFrom = quotaUsageCommands.length
    const socketsFrom = ticket
    const result = await overview()
    expect(result).toEqual({ ok: true, data: {
      profileProvider: 'google-ai-ultra', providersFailed: false,
      providers: [
        { supported: true, provider: 'openai-codex', providerName: 'Codex',
          windows: [{ label: 'Session', remainingPercent: 0 }], notes: ['来自网关的额度缓存'] },
        { supported: true, provider: 'google-ai-ultra', providerName: 'Google AI Ultra', windows: [], notes: [] },
        { supported: true, provider: 'openrouter', providerName: 'OpenRouter', windows: [],
          notes: ['该供应商有多个账户，暂无统一的剩余额度。'] },
        { supported: true, provider: 'custom-api', providerName: 'Custom API', windows: [], notes: [] }
      ]
    } })
    // Extraneous session IDs from an old renderer cannot select a session for this RPC.
    await expect(overview({ sessionId: 'old-session' })).resolves.toEqual(result)
    expect(seen.slice(from).filter(path => path.startsWith('/api/model') || path.startsWith('/api/sessions')))
      .toEqual(['/api/model/options', '/api/model/options'])
    expect(quotaCatalogRequests.slice(catalogFrom)).toEqual([
      { profile: 'math', refresh: null }, { profile: 'math', refresh: null }
    ])
    expect(ticket).toBe(socketsFrom)
    expect(sessionQuotaRequests).toHaveLength(sessionFrom)
    expect(quotaUsageCommands).toHaveLength(commandsFrom)
  } finally {
    quotaOverviewCatalog = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('identifies a following session without refreshing the quota catalog when its provider is automatic', async () => {
  refreshes = 0
  const accountId = 'quota-route-it'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  testProfileProvider = 'auto'
  try {
    const from = seen.length
    await expect(call(HERMES_CHANNELS.rpc, { accountId, op: 'sessionModel', sessionId: 'canonical-session', skipCatalog: true }))
      .resolves.toMatchObject({ ok: true, data: { id: 'configured-model', provider: '' } })
    expect(seen.slice(from).filter(path => path.startsWith('/api/model') || path.startsWith('/api/sessions')))
      .toEqual(['/api/sessions/canonical-session'])
    await expect(call(HERMES_CHANNELS.rpc, { accountId, op: 'sessionModel', sessionId: 'canonical-session' }))
      .resolves.toMatchObject({ ok: true, data: { provider: 'test-provider' } })
    expect(seen.slice(from)).toContain('/api/model/options')
  } finally {
    testProfileProvider = 'test-provider'
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('gives a manual quota refresh one extra profile-scoped catalog read', async () => {
  refreshes = 0
  const accountId = 'quota-overview-manual-it'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const provider = (used: number) => ({
    slug: 'openai-codex', authenticated: true, usage: { windows: [{ label: 'Weekly', used_percent: used }] }
  })
  quotaOverviewCatalog = {
    providers: [provider(90)], receive: reply => {
      quotaOverviewCatalog = { providers: [provider(35)] }
      reply()
    }
  }
  try {
    const from = quotaCatalogRequests.length
    const socketsFrom = ticket
    await expect(call(HERMES_CHANNELS.rpc, { accountId, op: 'accountQuotaOverview', refresh: true }))
      .resolves.toMatchObject({ ok: true, data: { providersFailed: false, providers: [
        { provider: 'openai-codex', windows: [{ label: 'Weekly', remainingPercent: 65 }] }
      ] } })
    expect(quotaCatalogRequests.slice(from)).toEqual([
      { profile: 'math', refresh: null }, { profile: 'math', refresh: null }
    ])
    expect(ticket).toBe(socketsFrom)
  } finally {
    quotaOverviewCatalog = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('rejects a quota response from the old profile after the account binding changes', async () => {
  refreshes = 0
  const accountId = 'quota-overview-binding-it'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  let release: (() => void) | undefined
  const received = new Promise<void>(ready => {
    quotaOverviewCatalog = { providers: [{ slug: 'gemini', name: 'Gemini API' }], receive: reply => {
      release = () => {
        release = undefined
        reply()
      }
      ready()
    } }
  })
  try {
    const result = call(HERMES_CHANNELS.rpc, { accountId, op: 'accountQuotaOverview' })
    await received
    await updateDashboardProfileBinding(accountId, getHermesAccountRevision(accountId), 'changed-profile')
    release?.()
    await expect(result).resolves.toMatchObject({ ok: false, status: 409 })
  } finally {
    release?.()
    quotaOverviewCatalog = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('reports a failed quota catalog and uses read-only model options on a legacy gateway', async () => {
  refreshes = 0
  const accountId = 'quota-overview-fallback-it'
  const overview = () => call(HERMES_CHANNELS.rpc, { accountId, op: 'accountQuotaOverview' })
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  try {
    quotaOverviewCatalog = { status: 403 }
    const from = seen.length
    const commandsFrom = quotaUsageCommands.length
    const sessionsFrom = sessionQuotaRequests.length
    const socketsFrom = ticket
    await expect(overview()).resolves.toEqual({ ok: true, data: { providers: [], providersFailed: true } })
    expect(ticket).toBe(socketsFrom)
    unavailableCapability = '/api/model/options'
    catalogQuota = () => ({ usage: { windows: [{ label: 'Weekly', used_percent: 31 }] } })
    await expect(overview()).resolves.toMatchObject({ ok: true, data: {
      profileProvider: 'fallback-provider', providersFailed: false, providers: [
        { provider: 'fallback-provider', windows: [] },
        { provider: 'openai-codex', windows: [{ label: 'Weekly', remainingPercent: 69 }] }
      ]
    } })
    expect(ticket).toBe(socketsFrom + 1)
    expect(seen.slice(from).filter(path => path.startsWith('/api/sessions'))).toEqual([])
    expect(quotaUsageCommands).toHaveLength(commandsFrom)
    expect(sessionQuotaRequests).toHaveLength(sessionsFrom)
  } finally {
    unavailableCapability = undefined
    quotaOverviewCatalog = undefined
    catalogQuota = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('fills in missing live metrics from stored stats and keeps compressed usage cleared', async () => {
  const accountId = 'live-context-it'
  const sessionId = 'context-fixture'
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, sessionId, op, ...fields })
  const details = () => mock.contents.send.mock.calls.map(([, event]) => event)
    .filter(event => event.type === 'sessionDetails' && event.accountId === accountId)
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const sending = rpc('sendMessage', { text: 'context fixture', dashboardModel: null, requestId: 'live-context-run' })
  let releaseStats: (() => void) | undefined
  try {
    await vi.waitFor(() => expect(details()).toContainEqual(expect.objectContaining({ details: expect.objectContaining({
      usage: { used: 160000, limit: 1000000, estimated: false }
    }) })))
    const resumes = sessionResumes.length
    const tickets = ticket
    const totals = { input: 12100000, output: 5800 }
    const performance = { tokensPerSecond: 31.2, cacheHitPercent: 83, apiCalls: 5 }
    expect(await rpc('sessionContext')).toEqual({ ok: true, data: {
      usage: { used: 160000, limit: 1000000, estimated: false }, compressionCount: 2, totals, performance
    } })

    delayedStats = reply => { releaseStats = reply }
    const pending = rpc('sessionContext')
    await vi.waitFor(() => expect(releaseStats).toBeDefined())
    contextTurn!.compact()
    await vi.waitFor(() => expect(details().at(-1)?.details.compaction).toBeDefined())
    releaseStats!()
    expect(await pending).toEqual({ ok: true, data: {
      usage: undefined, compaction: { at: expect.any(Number) }, compressionCount: 2, totals, performance
    } })
    expect(sessionResumes).toHaveLength(resumes)
    expect(ticket).toBe(tickets + 1)
    contextTurn!.finish()
    await expect(sending).resolves.toMatchObject({ ok: true, data: { text: 'Finished' } })
  } finally {
    delayedStats = undefined
    contextTurn = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
    await sending
  }
})

it('discards stored session stats that arrive after the account is cleared', async () => {
  const accountId = 'delayed-context-it'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const arrived = new Promise<() => void>(resolve => { delayedStats = resolve })
  const pending = call(HERMES_CHANNELS.rpc, { accountId, op: 'sessionContext', sessionId: 'context-fixture' })
  const reply = await arrived
  try {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  } finally {
    delayedStats = undefined
    reply()
  }
  await expect(pending).resolves.toMatchObject({ ok: false, status: 409, message: 'Hermes 登录已更改，请刷新' })
})

it.each([false, true])('keeps final live usage when stored stats arrive after the reply (compressed: %s)', async compressed => {
  const accountId = 'finished-context-it'
  const sessionId = 'context-fixture'
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, sessionId, op, ...fields })
  const liveUsage = { used: 160000, limit: 1000000, estimated: false }
  const details = () => mock.contents.send.mock.calls.map(([, event]) => event)
    .filter(event => event.type === 'sessionDetails' && event.accountId === accountId)
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const sending = rpc('sendMessage', { text: 'context fixture', dashboardModel: null, requestId: 'finished-context-run' })
  let releaseStats: (() => void) | undefined
  try {
    await vi.waitFor(() => expect(details()).toContainEqual(expect.objectContaining({
      details: expect.objectContaining({ usage: liveUsage })
    })))

    delayedStats = reply => { releaseStats = reply }
    const pending = rpc('sessionContext')
    await vi.waitFor(() => expect(releaseStats).toBeDefined())
    if (compressed) {
      contextTurn!.compact()
      await vi.waitFor(() => expect(details().at(-1)?.details.compaction).toBeDefined())
    }
    contextTurn!.finish()
    await expect(sending).resolves.toMatchObject({ ok: true, data: { text: 'Finished' } })

    releaseStats!()
    releaseStats = undefined
    expect(await pending).toEqual({ ok: true, data: {
      usage: compressed ? undefined : liveUsage,
      ...(compressed && { compaction: { at: expect.any(Number) } }),
      compressionCount: 2,
      totals: { input: 12100000, output: 5800 },
      performance: { tokensPerSecond: 31.2, cacheHitPercent: 83, apiCalls: 5 }
    } })
  } finally {
    releaseStats?.()
    delayedStats = undefined
    contextTurn = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
    await sending
  }
})

it('publishes a single session change over IPC for profiles sharing the status socket', async () => {
  refreshes = 0
  const id = 'session-change-it'
  const status = (accountId: string) => call(HERMES_CHANNELS.rpc, { accountId, op: 'sessionLiveStatus', sessionId: 'external-working' })
  expect(await call(HERMES_CHANNELS.configure, { accountId: id, baseUrl, dashboardLogin: credentials }))
    .toMatchObject({ signedIn: true })
  const profiles = await call(HERMES_CHANNELS.syncProfiles, id) as import('@shared/ipc').HermesProfileView[]
  try {
    const authReads = () => seen.filter(path => path === '/api/auth/me').length
    const beforeChecks = authReads()
    const results = await Promise.all(profiles.map(profile => call(HERMES_CHANNELS.authStatus, profile.accountId)))
    expect(results).toEqual(profiles.map(profile => expect.objectContaining({ accountId: profile.accountId, signedIn: true })))
    expect(authReads()).toBe(beforeChecks + 1)
    const before = new Set(websocket.clients)
    expect(await status(id)).toEqual({ ok: true, data: 'working' })
    expect(await status(profiles[1].accountId)).toEqual({ ok: true, data: 'working' })
    const sockets = [...websocket.clients].filter(ws => !before.has(ws))
    expect(sockets).toHaveLength(1)

    const sent = () => mock.contents.send.mock.calls.filter(([channel, event]) =>
      channel === HERMES_CHANNELS.event && event.type === 'sessionsChanged')
    const previous = sent().length
    const pulse = JSON.stringify({ jsonrpc: '2.0', method: 'event',
      params: { type: 'sessions.changed', session_id: '', payload: {} } })
    sockets[0].send(pulse)
    sockets[0].send(pulse)
    await vi.waitFor(() => expect(sent()).toHaveLength(previous + 1))
    expect(sent().at(-1)?.[1]).toEqual({ type: 'sessionsChanged', accountId: profiles[0].group,
      accountIds: expect.arrayContaining(profiles.map(profile => profile.accountId)) })
    expect(sent().at(-1)?.[1].accountIds).toHaveLength(profiles.length)

    // Disconnect first, then push. A pushed frame that arrives while the 120 ms sessions-changed
    // debounce is still open is a legitimate event: on a loaded runner the disconnect itself waits
    // for the store write lock and can take longer than that window, so the account is still
    // connected when the timer fires (that is the expected 1 / received 2 flake). Once the gateway
    // is closed the frame cannot produce anything, because the socket is torn down and the handler
    // re-checks the live owner; this assertion guards that teardown, it does not time the debounce.
    await call(HERMES_CHANNELS.disconnectGateway, id)
    sockets[0].send(pulse)
    await new Promise(resolve => setTimeout(resolve, 160))
    expect(sent()).toHaveLength(previous + 1)
  } finally {
    for (const profile of profiles) await call(HERMES_CHANNELS.clearAuth, profile.accountId)
  }
})

const readBackground = (accountId: string, sessionId: string) =>
  call(HERMES_CHANNELS.rpc, { accountId, op: 'sessionBackgroundProcesses', sessionId })

const readBackgroundDetails = (accountId: string, sessionId: string) =>
  call(HERMES_CHANNELS.rpc, { accountId, op: 'sessionBackgroundProcessDetails', sessionId })

function backgroundLaunch(toolId: string, processId: string, command: string, yielded = false) {
  return [
    { role: 'assistant', tool_calls: [{ id: toolId, function: { name: 'terminal', arguments: JSON.stringify({ command }) } }] },
    { role: 'tool', tool_call_id: toolId, content: JSON.stringify({ [yielded ? 'yielded_session_id' : 'session_id']: processId, exit_code: 0 }) }
  ]
}

it('reads every currently running script in its profile across turns, without mounting', async () => {
  const accountId = 'background-details-it'
  const target = 'details-stored'
  const legacy = 'details-legacy-stored'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const profiles = await call(HERMES_CHANNELS.syncProfiles, accountId) as HermesProfileView[]
  const ops = profiles.find(row => row.profile === 'ops')!.accountId
  const requests: unknown[] = []
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const firstOutput = 'step 1\nAPI_TOKEN=***\n🚀\n'
  let output = 'step 1\nAPI_TOKEN="fixture output secret"\n🚀\n'
  let nextTurn = false
  let allFinished = false
  backgroundHistory = profile => profile === 'math' ? [
    { role: 'user', content: 'prior user turn' },
    ...backgroundLaunch('earlier-tool', 'proc_123456abcdef', 'bash old.sh'),
    { role: 'user', content: 'latest user turn' },
    ...backgroundLaunch('main-tool', 'proc_012345abcdef', 'python3 /jobs/job.py --token "fixture command secret" --steps 8'),
    { role: 'user', display_kind: 'steer', content: 'same turn' },
    ...backgroundLaunch('second-tool', 'proc_234567abcdef', 'curl https://example.test/result', true),
    ...backgroundLaunch('unretained-tool', 'proc_789abc012def', 'node fast.js'),
    { role: 'user', display_kind: 'process_complete', content: 'internal completion' },
    ...(nextTurn ? [{ role: 'user', content: 'next turn, no scripts' }] : [])
  ] : [{ role: 'user', content: 'operations user turn' },
    ...backgroundLaunch('ops-tool', 'proc_345678abcdef', 'sh maintenance.sh')]
  backgroundGateway = (method, params, send) => {
    requests.push([method, params])
    if (method === 'session.active_list') {
      return send({ result: { sessions: [
        { id: target, session_key: target, status: 'idle' },
        { id: 'other-runtime', session_key: legacy, status: 'working' }
      ] } })
    }
    if (method === 'process.list' && params.session_id === target) {
      const processes = params.profile === 'math' ? [
        { session_id: 'proc_012345abcdef', status: 'running', command: '/private/path/python3 /private/jobs/job.py',
          cwd: '/private/path', pid: 731, uptime_seconds: 0, output_tail: output },
        { session_id: 'proc_123456abcdef', status: 'running', command: 'FIXTURE_TOKEN=sensitive /usr/bin/bash',
          pid: -1, uptime_seconds: 1.5 },
        { session_id: 'proc_234567abcdef', status: 'exited', command: 'curl --header fixture-token',
          started_epoch: now / 1000 - 90, exited_at: now / 1000 - 10, uptime_seconds: 90, exit_code: -15,
          completion_reason: 'killed', output_preview: '' },
        { session_id: 'proc_6789ab012345', status: 'running', command: 'node --require=/private/fixture-value.js app.js' },
        { session_id: 'sensitive-id-not-a-process', status: 'running', command: 'bash' },
        { session_id: 'proc_012345abcdef', status: 'running', command: 'git', pid: 999 }
      ] : [{ session_id: 'proc_345678abcdef', status: 'running', command: 'sh -c fixture-private', started_epoch: now / 1000 - 12.5 }]
      return send({ result: { processes: allFinished ? processes.map(row => ({ ...row, status: 'exited' })) : processes } })
    }
    send({ error: { code: -32601 } })
  }
  try {
    await expect(readBackgroundDetails(accountId, target)).resolves.toMatchObject({ ok: true, data: [
      { id: 'proc_012345abcdef', status: 'running', command: 'python3', script: 'job.py', pid: 731, uptimeSeconds: 0,
        commandText: 'python3 /jobs/job.py --token *** --steps 8', resultText: firstOutput },
      { id: 'proc_123456abcdef', status: 'running', command: 'bash', commandText: 'bash old.sh' },
      { id: 'proc_6789ab012345', status: 'running', command: 'node',
        commandText: 'node --require=/private/fixture-value.js app.js', commandTruncated: true }
    ] })
    await expect(readBackgroundDetails(ops, target)).resolves.toMatchObject({ ok: true, data: [
      { id: 'proc_345678abcdef', status: 'running', command: 'sh', startedAt: now - 12_500, uptimeSeconds: 12, commandText: 'sh maintenance.sh' }
    ] })
    await expect(readBackgroundDetails(accountId, legacy)).resolves.toEqual({ ok: true, data: 'unsupported' })
    await expect(readBackgroundDetails(accountId, 'roster-only')).resolves.toEqual({ ok: true, data: 'unsupported' })
    await expect(readBackgroundDetails(accountId, 'draft_details')).resolves.toEqual({ ok: true, data: [] })
    expect(requests).toEqual([
      ['session.active_list', { profile: 'math' }], ['process.list', { profile: 'math', session_id: target }],
      ['session.active_list', { profile: 'ops' }], ['process.list', { profile: 'ops', session_id: target }],
      ['session.active_list', { profile: 'math' }], ['subagent.roster', { profile: 'math' }],
      ['session.active_list', { profile: 'math' }], ['subagent.roster', { profile: 'math' }]
    ])
    output = 'step 2\nactual progress\n'
    const refreshed = await readBackgroundDetails(accountId, target)
    expect(refreshed).toMatchObject({ ok: true, data: [
      { id: 'proc_012345abcdef', uptimeSeconds: 0, resultText: output }, expect.any(Object), expect.any(Object)
    ] })
    output = ["curl -H 'Authorization: Basic fixture-basic' -H 'Cookie: first=fixture-first; second=fixture-second'",
      'curl --user mock:fixture-user https://example.test/path?sig=fixture-signature&code=fixture-code&state=fixture-state',
      'curl -u mock:fixture-short https://example.test/path', 'python -u script.py',
      'API_TOKEN="fixture-line1\nfixture-line2"', 'TOKEN="fixture-unclosed'].join('\n')
    const redacted = JSON.stringify(await readBackgroundDetails(accountId, target))
    expect(redacted).toContain('curl --user *** https://example.test/path?sig=***&code=***&state=***')
    expect(redacted).toContain('python -u script.py')
    expect(redacted).not.toMatch(/fixture-(?:basic|first|second|user|short|signature|code|state|line1|line2|unclosed)/)
    // A missing historical transcript does not remove a running registry entry or its output.
    unavailableCapability = '/api/sessions/details-stored/messages'
    await expect(readBackgroundDetails(accountId, target)).resolves.toMatchObject({ ok: true, data: [
      { id: 'proc_012345abcdef', commandText: '/private/path/python3 /private/jobs/job.py', commandTruncated: true },
      { id: 'proc_123456abcdef', commandText: 'FIXTURE_TOKEN=*** /usr/bin/bash' }, { id: 'proc_6789ab012345' }
    ] })
    unavailableCapability = undefined
    backgroundHistorySession = 'rebound-session'
    await expect(readBackgroundDetails(accountId, target)).resolves.toMatchObject({ ok: false, status: 409 })
    backgroundHistorySession = target
    nextTurn = true
    expect(await readBackgroundDetails(accountId, target)).toMatchObject({ ok: true, data: [
      { id: 'proc_012345abcdef' }, { id: 'proc_123456abcdef' }, { id: 'proc_6789ab012345' }
    ] })
    allFinished = true
    await expect(readBackgroundDetails(accountId, target)).resolves.toEqual({ ok: true, data: [] })
  } finally {
    clock.mockRestore()
    unavailableCapability = undefined
    backgroundGateway = undefined
    backgroundHistory = undefined
    backgroundHistorySession = 'details-stored'
    for (const profile of profiles) await call(HERMES_CHANNELS.clearAuth, profile.accountId)
  }
})

it('reads the scoped roster and recorded commands when no live transport is attached', async () => {
  const accountId = 'background-recorded-it', target = 'details-stored', handle = 'proc_012345abcdef'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const methods: string[] = []
  let runningCount = 1
  const longCommand = 'node long.js ' + 'x'.repeat(210)
  let lastOutput = 'first output'
  let pollResult = true
  let denied = false
  backgroundGateway = (method, _params, send) => {
    methods.push(method)
    if (method === 'session.active_list') return send({ result: { sessions: [{ id: 'unattached', session_key: target }] } })
    if (method === 'subagent.roster') return denied ? send({ error: { code: 403 } })
      : send({ result: { sessions: [{ session_id: target, background: runningCount }] } })
    send({ error: { code: -32601 } })
  }
  const observe = (id: string, sid: string, result: unknown) => [
    { role: 'assistant', tool_calls: [{ id, function: { name: 'process_manage', arguments: { action: 'poll', session_id: sid } } }] },
    { role: 'tool', tool_call_id: id, content: JSON.stringify(result), timestamp: 1_800_000_000 }
  ]
  backgroundHistory = () => [
    ...backgroundLaunch('fg', '', 'foreground secret'),
    { role: 'assistant', tool_calls: [{ id: 'list', function: { name: 'process_manage', arguments: { action: 'list' } } }] },
    { role: 'tool', tool_call_id: 'list', timestamp: 1_800_000_000, content: JSON.stringify({ processes: [
      { session_id: handle, command: longCommand.slice(0, 200), status: 'running' }
    ] }) },
    ...backgroundLaunch('gone', 'proc_123456abcdef', 'node ended.js'),
    ...observe('finished', 'proc_123456abcdef', { status: 'exited' }),
    ...backgroundLaunch('notified', 'proc_345678abcdef', 'node done.js'),
    { role: 'user', display_kind: 'process_complete', content: '[IMPORTANT: Background process proc_345678abcdef completed normally (exit code 0).\nOutput:\nOK]' },
    { role: 'user', content: '[IMPORTANT: Background process proc_012345abcdef exited (exit code 1).]' },
    ...(pollResult ? observe('now', '0123', { session_id: handle, command: longCommand + ' --token fixture-secret', status: 'running', output_preview: lastOutput }) : []),
    ...observe('mismatch', handle, { session_id: 'proc_234567abcdef', status: 'running', output: 'wrong handle' })
  ]
  try {
    const expected = { id: handle, status: 'unknown', commandText: longCommand + ' --token ***', commandTruncated: false, observedAt: 1_800_000_000_000 }
    await expect(readBackgroundDetails(accountId, target)).resolves.toMatchObject({ ok: true,
      data: { source: 'transcript', runningCount: 1, processes: [{ ...expected, resultText: lastOutput }] } })
    lastOutput = 'new output API_TOKEN=fixture-secret'
    await expect(readBackgroundDetails(accountId, target)).resolves.toMatchObject({ ok: true,
      data: { source: 'transcript', runningCount: 1, processes: [{ ...expected, resultText: 'new output API_TOKEN=***' }] } })
    pollResult = false
    await expect(readBackgroundDetails(accountId, target)).resolves.toMatchObject({ ok: true,
      data: { processes: [{ id: handle, commandText: longCommand.slice(0, 200), commandTruncated: true }] } })
    backgroundHistorySession = 'other-session'
    await expect(readBackgroundDetails(accountId, target)).resolves.toMatchObject({ ok: false, status: 409 })
    backgroundHistorySession = target
    backgroundHistory = () => []
    await expect(readBackgroundDetails(accountId, target)).resolves.toEqual({ ok: true,
      data: { source: 'transcript', runningCount: 1, processes: [] } })
    runningCount = 0
    await expect(readBackgroundDetails(accountId, target)).resolves.toEqual({ ok: true, data: [] })
    denied = true
    await expect(readBackgroundDetails(accountId, target)).resolves.toMatchObject({ ok: false, status: 403 })
    expect([...new Set(methods)]).toEqual(['session.active_list', 'subagent.roster'])
  } finally {
    backgroundHistorySession = target
    backgroundHistory = undefined
    backgroundGateway = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('reads a redirected log only on request from its confirmed command and session with bounded redacted output', async () => {
  const accountId = 'background-log-it', sessionId = 'details-stored', processId = 'proc_012345abcdef'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  let command = 'bash /jobs/run.sh >/workspace/qa/deploy.log 2>&1'
  let text = 'step 1\nAPI_TOKEN=fixture-secret'
  let accessDenied = false, binary = false, truncated = false
  const requests: Array<Record<string, string>> = []
  redirectedLog = query => {
    requests.push(Object.fromEntries(query))
    return accessDenied ? { status: 403, body: {} } : { body: { text, truncated, binary } }
  }
  backgroundGateway = (method, _params, send) => {
    if (method === 'session.active_list') return send({ result: { sessions: [] } })
    if (method === 'subagent.roster') return send({ result: { sessions: [{ session_id: sessionId, background: 1 }] } })
    send({ error: { code: -32601 } })
  }
  backgroundHistory = () => backgroundLaunch('receipt', processId, command)
  const read = (extra = {}) => call(HERMES_CHANNELS.rpc, { accountId, op: 'sessionBackgroundProcessLog', sessionId, processId, ...extra })
  try {
    await readBackgroundDetails(accountId, sessionId)
    expect(requests).toEqual([])
    await expect(read()).resolves.toEqual({ ok: true, data: { text: 'step 1\nAPI_TOKEN=***', truncated: false } })
    expect(requests).toEqual([{ profile: 'math', session_id: sessionId, path: '/workspace/qa/deploy.log' }])
    text = 'first' + 'x'.repeat(40_000) + 'latest'
    const large = await read() as { data: { text: string; truncated: boolean } }
    expect(large.data.text).toHaveLength(32_768)
    expect(large.data.text.endsWith('latest')).toBe(true)
    expect(large.data.truncated).toBe(true)
    truncated = true; text = 'gateway preview'
    await expect(read()).resolves.toEqual({ ok: true, data: { text, truncated: true } })
    binary = true
    await expect(read()).resolves.toMatchObject({ ok: false, status: 415 })
    accessDenied = true
    await expect(read()).resolves.toMatchObject({ ok: false, status: 403 })
    const count = requests.length
    await expect(read({ path: '/private/other.log' })).resolves.toMatchObject({ ok: false, status: 400 })
    await expect(read({ processId: 'proc_abcdef012345' })).resolves.toMatchObject({ ok: false, status: 404 })
    command = 'bash /jobs/run.sh'
    await expect(read()).resolves.toMatchObject({ ok: false, status: 404 })
    expect(requests).toHaveLength(count)
    command = 'bash /jobs/run.sh >/workspace/qa/deploy.log 2>&1'
    let release: (() => void) | undefined
    redirectedLog = () => new Promise(resolve => { release = () => resolve({ body: { text: 'old login data' } }) })
    const pending = read()
    await vi.waitFor(() => expect(release).toBeDefined())
    await updateDashboardProfileBinding(accountId, getHermesAccountRevision(accountId), 'renamed')
    release!()
    await expect(pending).resolves.toMatchObject({ ok: false, status: 409 })
  } finally {
    backgroundHistory = undefined
    backgroundGateway = undefined
    redirectedLog = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('distinguishes empty background details, unsupported rows, and denied requests', async () => {
  const accountId = 'background-details-verdict-it'
  const target = 'details-stored'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  let projection: BackgroundGatewayReply = { result: { processes: [] } }
  backgroundGateway = (name, _params, send) => send(name === 'session.active_list'
    ? { result: { sessions: [{ id: target, session_key: target }] } }
    : projection)
  try {
    await expect(readBackgroundDetails(accountId, target)).resolves.toEqual({ ok: true, data: [] })
    projection = { result: { processes: [{ session_id: 'proc_012345abcdef', status: 'exited', uptime_seconds: 100 }] } }
    await expect(readBackgroundDetails(accountId, target)).resolves.toEqual({ ok: true, data: [] })
    projection = { result: { processes: [{ session_id: 'sensitive-id-not-a-process', status: 'running' }] } }
    await expect(readBackgroundDetails(accountId, target)).resolves.toEqual({ ok: true, data: [] })
    projection = { error: { code: -32601 } }
    await expect(readBackgroundDetails(accountId, target)).resolves.toEqual({ ok: true, data: 'unsupported' })
    projection = { error: { code: 4001, data: { reason: 'not_found' } } }
    await expect(readBackgroundDetails(accountId, target)).resolves.toMatchObject({ ok: false, status: 4001, code: 'not_found' })
    projection = { error: { code: 403, data: { reason: 'permission_denied' } } }
    await expect(readBackgroundDetails(accountId, target)).resolves.toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
  } finally {
    backgroundGateway = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('reads a local turn’s verified runtime on its original transport', async () => {
  const accountId = 'background-details-live-it'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  streamFixture = undefined
  const sending = call(HERMES_CHANNELS.rpc, { accountId, op: 'sendMessage', sessionId: 'canonical-stream',
    dashboardModel: null, requestId: 'background-details-live', text: 'timing milestones fixture background details' })
  try {
    await vi.waitFor(() => expect(streamFixture).toBeDefined())
    const requests: unknown[] = []
    backgroundGateway = (method, params, send, socket) => {
      requests.push([method, params, socket === sendSocket])
      send({ result: { processes: [{ session_id: 'proc_456789abcdef', command: 'node run.js', status: 'running' }] } })
    }
    await expect(readBackgroundDetails(accountId, 'canonical-stream')).resolves.toEqual({ ok: true, data: [
      { id: 'proc_456789abcdef', status: 'running', command: 'node', script: 'run.js', commandText: 'node run.js --steps=8' }
    ] })
    expect(requests).toEqual([['process.list', { profile: 'math', session_id: 'runtime-session' }, true]])
  } finally {
    backgroundGateway = undefined
    const stream = streamFixture as { finish: () => void } | undefined
    stream?.finish()
    await sending
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it.each(['session.active_list', 'process.list'])('discards background details when the profile changes during %s', async method => {
  const accountId = 'background-details-stale-it'
  const target = 'details-stored'
  await expect(call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const calls: string[] = []
  let release: (() => void) | undefined
  backgroundGateway = (name, _params, send) => {
    calls.push(name)
    const result = name === 'session.active_list' ? { sessions: [{ id: target, session_key: target }] } : {
      processes: [{ session_id: 'proc_012345abcdef', status: 'running', command: 'python3' }]
    }
    if (name === method) release = () => send({ result })
    else send({ result })
  }
  try {
    const pending = readBackgroundDetails(accountId, target)
    await vi.waitFor(() => expect(release).toBeDefined())
    await updateDashboardProfileBinding(accountId, getHermesAccountRevision(accountId), 'renamed')
    release!()
    await expect(pending).resolves.toMatchObject({ ok: false, status: 409 })
    expect(calls).toEqual(method === 'session.active_list' ? [method] : ['session.active_list', method])
  } finally {
    backgroundGateway = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('reads background counts for only the exact stored session in the selected profile, without mounting', async () => {
  refreshes = 0
  const account = 'background-roster-it'
  await expect(call(HERMES_CHANNELS.configure, { accountId: account, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const profiles = await call(HERMES_CHANNELS.syncProfiles, account) as HermesProfileView[]
  const ops = profiles.find(row => row.profile === 'ops')!.accountId
  const requests: unknown[] = []
  try {
    await call(HERMES_CHANNELS.rpc, { accountId: account, op: 'sessionLiveStatus', sessionId: 'background-target' })
    const before = ticket
    backgroundGateway = (method, params, send) => {
      requests.push([method, params])
      send({ result: { sessions: params.profile === 'math' ? [
        { session_id: 'background-target', background: 2, subagents: 4, tasks: [{ subagent_id: 'private', goal: 'private goal' }] },
        { session_id: 'subagent-only', background: 0, subagents: 3 },
        { session_id: 'other', session_key: 'not-stored-here', background: 19 }
      ] : [{ session_id: 'background-target', background: 1 }] } })
    }
    await expect(readBackground(account, 'background-target')).resolves.toEqual({ ok: true, data: 2 })
    await expect(readBackground(account, 'subagent-only')).resolves.toEqual({ ok: true, data: 0 })
    await expect(readBackground(account, 'not-stored-here')).resolves.toEqual({ ok: true, data: 0 })
    await expect(readBackground(account, 'draft_background')).resolves.toEqual({ ok: true, data: 0 })
    await expect(readBackground(ops, 'background-target')).resolves.toEqual({ ok: true, data: 1 })
    expect(requests).toEqual(['math', 'math', 'math', 'ops'].map(profile => ['subagent.roster', { profile }]))
    expect(ticket).toBe(before)
  } finally {
    backgroundGateway = undefined
    for (const profile of profiles) await call(HERMES_CHANNELS.clearAuth, profile.accountId)
  }
})

it('counts only running background processes on the exact transport-bound legacy runtime', async () => {
  refreshes = 0
  const account = 'background-legacy-it'
  await expect(call(HERMES_CHANNELS.configure, { accountId: account, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const requests: unknown[] = []
  backgroundGateway = (method, params, send) => {
    requests.push([method, params])
    if (method === 'session.resume') {
      return send({ result: { session_id: 'background-runtime', session_key: 'background-stored', running: false } })
    }
    if (method === 'process.list') {
      return send({ result: { processes: [
        { session_id: 'private-a', status: 'running', command: 'private command', output_tail: 'private output' },
        { session_id: 'private-b', status: 'exited' },
        { session_id: 'private-c', status: 'running' }
      ] } })
    }
    send({ error: { code: -32601 } })
  }
  try {
    await expect(readBackground(account, 'background-stored')).resolves.toEqual({ ok: true, data: 2 })
    expect(requests).toEqual([
      ['subagent.roster', { profile: 'math' }],
      ['session.resume', { profile: 'math', session_id: 'background-stored', omit_messages: true, defer_history: true }],
      ['process.list', { profile: 'math', session_id: 'background-runtime' }]
    ])
  } finally {
    backgroundGateway = undefined
    await call(HERMES_CHANNELS.clearAuth, account)
  }
})

it('does not treat denied, busy, detached, or mismatched background reads as unsupported', async () => {
  refreshes = 0
  const account = 'background-failures-it'
  await expect(call(HERMES_CHANNELS.configure, { accountId: account, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const calls: string[] = []
  let roster: BackgroundGatewayReply = { error: { code: 403, data: { reason: 'permission_denied', command: 'private' } } }
  let resume: BackgroundGatewayReply = { result: {
    session_id: 'other-runtime', stored_session_id: 'other-stored', session_key: 'background-stored'
  } }
  let processes: BackgroundGatewayReply = { error: { code: 4001 } }
  backgroundGateway = (method, _params, send) => {
    calls.push(method)
    send(method === 'subagent.roster' ? roster : method === 'session.resume' ? resume : processes)
  }
  const read = () => readBackground(account, 'background-stored')
  try {
    await expect(read()).resolves.toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
    expect(calls.splice(0)).toEqual(['subagent.roster'])
    roster = { result: { sessions: [{ session_id: 'background-stored', background: -1 }] } }
    await expect(read()).resolves.toMatchObject({ ok: false, status: 502 })
    expect(calls.splice(0)).toEqual(['subagent.roster'])
    roster = { error: { code: -32601 } }
    await expect(read()).resolves.toMatchObject({ ok: false, status: 409 })
    expect(calls.splice(0)).toEqual(['subagent.roster', 'session.resume'])
    resume = { error: { code: 4009 } }
    await expect(read()).resolves.toMatchObject({ ok: false, status: 4009 })
    expect(calls.splice(0)).toEqual(['subagent.roster', 'session.resume'])
    resume = { result: { stored_session_id: 'background-stored', session_id: 'background-runtime' } }
    await expect(read()).resolves.toMatchObject({ ok: false, status: 4001 })
    expect(calls.splice(0)).toEqual(['subagent.roster', 'session.resume', 'process.list'])
    processes = { error: { code: 5010 } }
    await expect(read()).resolves.toMatchObject({ ok: false, status: 5010 })
    processes = { error: { code: -32601 } }
    await expect(read()).resolves.toEqual({ ok: true, data: 'unsupported' })
  } finally {
    backgroundGateway = undefined
    await call(HERMES_CHANNELS.clearAuth, account)
  }
})

it('discards a legacy background mount after the account profile changes, without listing its processes', async () => {
  refreshes = 0
  const account = 'background-stale-it'
  await expect(call(HERMES_CHANNELS.configure, { accountId: account, baseUrl, dashboardLogin: credentials }))
    .resolves.toMatchObject({ signedIn: true })
  const calls: string[] = []
  let releaseResume: (() => void) | undefined
  backgroundGateway = (method, _params, send) => {
    calls.push(method)
    if (method === 'session.resume') {
      releaseResume = () => send({ result: { stored_session_id: 'background-stored', session_id: 'background-runtime' } })
      return
    }
    send({ error: { code: -32601 } })
  }
  try {
    const pending = readBackground(account, 'background-stored')
    await vi.waitFor(() => expect(releaseResume).toBeDefined())
    await updateDashboardProfileBinding(account, getHermesAccountRevision(account), 'renamed')
    releaseResume!()
    await expect(pending).resolves.toMatchObject({ ok: false, status: 409 })
    expect(calls).toEqual(['subagent.roster', 'session.resume'])
  } finally {
    backgroundGateway = undefined
    await call(HERMES_CHANNELS.clearAuth, account)
  }
})

it.each(['old-session', 'canonical-stream', 'draft_1'])('keeps the mounted session when a submit receipt is lost (%s)', async sessionId => {
  const accountId = 'lost-receipt'
  await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })
  const before = promptRequests.length
  try {
    const result = await call(HERMES_CHANNELS.rpc, { accountId, requestId: 'lost-ack', op: 'sendMessage',
      sessionId, text: 'lost submit receipt', dashboardModel: null })
    expect(result).toMatchObject({ ok: false, code: 'submit-unconfirmed',
      sessionId: sessionId === 'draft_1' ? 'canonical-approval' : sessionId })
    expect(promptRequests.slice(before)).toEqual([expect.objectContaining({ text: 'lost submit receipt' })])
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it.each([
  ['terminal session error', 'provider_denied'],
  ['terminal reply error', 'provider_limit'],
  ['lost stream', undefined]
])('distinguishes terminal failures from a lost stream after text (%s)', async (text, code) => {
  const accountId = 'terminal-reply-fixture'
  const requestId = 'terminal-' + code
  await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })
  try {
    const result = await call(HERMES_CHANNELS.rpc, { accountId, requestId, op: 'sendMessage',
      sessionId: 'old-session', text, dashboardModel: null })
    expect(mock.contents.send.mock.calls.map(([, frame]) => frame)).toContainEqual(expect.objectContaining({
      type: 'stream', requestId, text: 'Partial', done: false
    }))
    expect(result).toMatchObject({ ok: false, status: 0 })
    if (code) {
      expect(result).toMatchObject({ terminalReplyError: true, code, message: expect.stringContaining('Turn failed') })
    } else {
      expect(result).not.toHaveProperty('terminalReplyError')
    }
  } finally {
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it('preserves execution_generation from queued submissions and maps authority steer refusals cleanly', async () => {
  refreshes = 0
  const accountId = 'queued-steer-gen-it'
  const scope = { botId: 'queued-steer-bot', sessionId: 'canonical-steer', sessionKey: 'queued-steer-key' }
  const rpc = (op: string, input: object = {}) => call(HERMES_CHANNELS.rpc, { accountId, ...scope, op, ...input })
  expect(await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })).toMatchObject({ signedIn: true })
  const sending = rpc('sendMessage', { text: 'queued steer fixture', requestId: 'queued-steer-run', dashboardModel: null })
  try {
    await vi.waitFor(() => expect(streamFixture).toBeDefined())
    expect(await rpc('steerMessage', { text: 'stale generation receipt' })).toMatchObject({ ok: false, code: 'steer-not-applied' })
    expect(await rpc('steerMessage', { text: 'redirect restart limit' })).toMatchObject({
      ok: false,
      code: 'redirect_restart_limit_exceeded',
      message: HERMES_REDIRECT_LIMIT_TEXT
    })
    expect(await rpc('steerMessage', { text: 'unsupported control in tool' })).toEqual({ ok: true, data: { steered: true } })
    expect(redirectRequests.at(-1)).toMatchObject({ text: 'unsupported control in tool', execution_generation: 9 })
    expect(steerRequests.at(-1)).toMatchObject({ text: 'unsupported control in tool', execution_generation: 9 })
    // This admission is already executing (tool.start); a generation read is not control authority.
    const interrupts = interruptRequests.length
    expect(await rpc('stopRun', { requestId: 'queued-steer-run' })).toMatchObject({ ok: true, data: { stopped: true } })
    expect(cancelRequests.at(-1)).toMatchObject({ admission_id: 'queued-steer-admission' })
    expect(interruptRequests).toHaveLength(interrupts)
    await expect(sending).resolves.toMatchObject({ ok: false })
    expect(await rpc('sendMessage', { text: 'message complete redirect limit', requestId: 'redirect-limit-complete', dashboardModel: null })).toMatchObject({
      ok: false,
      status: 409,
      code: 'redirect_restart_limit_exceeded',
      message: HERMES_REDIRECT_LIMIT_TEXT
    })
  } finally {
    streamFixture?.finish()
    streamFixture = undefined
    await call(HERMES_CHANNELS.clearAuth, accountId)
  }
})

it.each(['stopRun', 'interruptSession'])('cancels an admitted draft prompt through %s', async op => {
  const accountId = 'queued-cancel-fixture'
  const requestId = 'queued-cancel-run'
  await call(HERMES_CHANNELS.configure, { accountId, baseUrl, dashboardLogin: credentials })
  const rpc = (op: string, input: object = {}) => call(HERMES_CHANNELS.rpc, {
    accountId, requestId, botId: 'bot-cancel', sessionId: 'draft_cancel', op, ...input
  })
  const sending = rpc('sendMessage', { text: 'cancel queued fixture', dashboardModel: null })
  try {
    await vi.waitFor(() => expect(mock.contents.send.mock.calls.map(([, frame]) => frame)).toContainEqual(
      expect.objectContaining({ type: 'accepted', requestId })))
    expect(await rpc(op, { sessionId: 'canonical-approval' })).toMatchObject({ ok: true })
    expect(cancelRequests.at(-1)).toEqual({ profile: 'math', session_id: 'runtime-session', admission_id: 'to-cancel' })
    await expect(sending).resolves.toMatchObject({ ok: false })
  } finally {
    await call(HERMES_CHANNELS.clearAuth, '*')
    await sending
  }
})

it('enforces assertDesktop across all Hermes IPC handlers when mainWindow is present', async () => {
  const badFrame = { ...event, senderFrame: {} }
  const badSender = { ...event, sender: {} }
  for (const badClient of [badFrame, badSender]) {
    await expect(call(HERMES_CHANNELS.detectLocal, undefined, badClient)).rejects.toThrow('Desktop window required')
    await expect(call(HERMES_CHANNELS.listAccounts, undefined, badClient)).rejects.toThrow('Desktop window required')
    await expect(call(HERMES_CHANNELS.configure, { accountId: 'x', baseUrl: 'https://x.example' }, badClient)).rejects.toThrow('Desktop window required')
    await expect(call(HERMES_CHANNELS.authStatus, 'x', badClient)).rejects.toThrow('Desktop window required')
    await expect(call(HERMES_CHANNELS.clearAuth, 'x', badClient)).rejects.toThrow('Desktop window required')
    await expect(call(HERMES_CHANNELS.syncProfiles, 'x', badClient)).rejects.toThrow('Desktop window required')
    await expect(call(HERMES_CHANNELS.disconnectGateway, 'x', badClient)).rejects.toThrow('Desktop window required')
    await expect(call(HERMES_CHANNELS.rpc, { accountId: 'x', op: 'listSessions' }, badClient)).rejects.toThrow('Desktop window required')
  }
})

it('distinguishes a gateway attachment record from a path mentioned in conversation', () => {
  const path = 'uploads/report.pdf'
  expect(hasStructuredTranscriptAttachment({ content: '@file:' + path }, path)).toBe(false)
  expect(hasStructuredTranscriptAttachment({ attachments: [{ path, filename: 'report.pdf' }] }, path)).toBe(true)
})

it('authorizes cross-platform and paginated chatFile downloads, workspace binary/downloads with path checks, and multi-interim dedup', async () => {
  const acc = 'wave1-gateway-it'
  await call(HERMES_CHANNELS.configure, { accountId: acc, baseUrl, dashboardLogin: credentials })
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId: acc, op, ...fields })
  try {
    // 1. Cross-profile botAuthor relay message requires matching messageId and session
    const relayPdf = '/root/.hermes/profiles/ops/attachments/relay.pdf'
    expect(await rpc('chatFile', { sessionId: 'cross-media', source: relayPdf })).toMatchObject({ ok: false })
    expect(await rpc('chatFile', { sessionId: 'other-cross', source: relayPdf, messageId: 'hermes_901' })).toMatchObject({ ok: false })
    expect(await rpc('chatFile', { sessionId: 'cross-media', source: relayPdf, messageId: 'hermes_901' })).toEqual({
      ok: true,
      data: { dataBase64: Buffer.from('relay-pdf').toString('base64'), mimeType: 'application/pdf', filename: 'relay.pdf' }
    })

    // 2. Cross-platform cache file works both with messageId and with omitted messageId inside authorized session
    const tgVoice = '/root/.hermes/telegram/voice.ogg'
    expect(await rpc('chatFile', { sessionId: 'cross-media', source: tgVoice, messageId: 'hermes_902' })).toEqual({
      ok: true,
      data: { dataBase64: Buffer.from('voice-ogg').toString('base64'), mimeType: 'audio/ogg', filename: 'voice.ogg' }
    })
    expect(await rpc('chatFile', { sessionId: 'cross-media', source: tgVoice })).toEqual({
      ok: true,
      data: { dataBase64: Buffer.from('voice-ogg').toString('base64'), mimeType: 'audio/ogg', filename: 'voice.ogg' }
    })
    expect(await rpc('chatFile', { sessionId: 'other-cross', source: tgVoice })).toMatchObject({ ok: false })

    expect(await rpc('chatFile', { sessionId: 'cross-media', source: 'workspace/reports/summary.pdf', messageId: 'hermes_903' }))
      .toMatchObject({ ok: true, data: { dataBase64: Buffer.from('workspace-pdf').toString('base64') } })
    expect(await rpc('chatFile', { sessionId: 'cross-media', source: 'workspace/reports/summary.pdf', messageId: 'hermes_902' }))
      .toMatchObject({ ok: false })

    expect(await rpc('chatImage', { sessionId: 'cross-media', source: '/root/.hermes/telegram/diagram.png' }))
      .toEqual({ ok: true, data: { dataUrl: pngData } })

    expect(await rpc('chatImage', { sessionId: 'cross-media', source: '/root/.hermes/profiles/math/image_cache/plot.png' }))
      .toEqual({ ok: true, data: { dataUrl: pngData } })
    expect(await rpc('chatFile', {
      sessionId: 'cross-media', source: '/root/.hermes/profiles/math/cache/scratch/job/result.zip', messageId: 'hermes_903'
    })).toMatchObject({ ok: true, data: { dataBase64: Buffer.from('job-zip').toString('base64') } })

    // 3. Paginated >500 message provenance check
    expect(await rpc('chatFile', {
      sessionId: 'cross-media',
      source: '/root/study/materials/old/note.md',
      messageId: 'hermes_10'
    })).toEqual({
      ok: true,
      data: { dataBase64: Buffer.from('# Old note').toString('base64'), mimeType: 'text/markdown; charset=utf-8', filename: 'note.md' }
    })

    // 4. Workspace binary preview & atomic download in fs and managed modes + path traversal rejection
    expect(await rpc('readWorkspaceBinaryFile', { path: '/workspace/demo/archive.bin', sessionId: 'cross-media' })).toEqual({
      ok: true,
      data: { dataBase64: Buffer.from([0xde, 0xad, 0xbe, 0xef]).toString('base64'), mimeType: 'application/octet-stream', filename: 'archive.bin' }
    })
    expect(await rpc('readWorkspaceBinaryFile', { path: '/managed/photo.bin', mode: 'managed', sessionId: 'cross-media' })).toEqual({
      ok: true,
      data: { dataBase64: Buffer.from([1, 2, 3, 4]).toString('base64'), mimeType: 'application/octet-stream', filename: 'photo.bin' }
    })
    expect(await rpc('readWorkspaceBinaryFile', { path: '/managed/over-limit.bin', mode: 'managed' }))
      .toMatchObject({ ok: false, status: 413 })
    const wsDest = join(mock.path, 'downloaded-managed.bin')
    mock.downloadDestination = wsDest
    try {
      expect(await rpc('downloadWorkspaceFile', { path: '/managed/photo.bin', mode: 'managed', sessionId: 'cross-media' })).toEqual({
        ok: true,
        data: { saved: true }
      })
      expect(await readFile(wsDest)).toEqual(Buffer.from([1, 2, 3, 4]))
      expect((await readdir(mock.path)).some(name => name.endsWith('.part'))).toBe(false)
    } finally {
      mock.downloadDestination = undefined
    }
    for (const badPath of ['/workspace/%2e%2e/secret', '/workspace/%252e/secret', 'file:///etc/passwd', '/workspace\\bad']) {
      expect(await rpc('readWorkspaceBinaryFile', { path: badPath })).toMatchObject({ ok: false })
      expect(await rpc('downloadWorkspaceFile', { path: badPath })).toMatchObject({ ok: false })
      expect(await rpc('readWorkspaceFile', { path: badPath })).toMatchObject({ ok: false })
      expect(await rpc('listWorkspaceFiles', { path: badPath })).toMatchObject({ ok: false })
    }

    // 5. Multi-interim dedupe and avif/bmp attachment upload
    const dedupeRes = await rpc('sendMessage', {
      sessionId: 'old-session',
      text: 'multi interim dedupe fixture',
      requestId: 'multi-interim-run',
      dashboardModel: null,
      attachments: [
        { name: 'pic.avif', mimeType: 'image/avif', dataBase64: 'AAAA' },
        { name: 'pic.bmp', mimeType: 'image/bmp', dataBase64: 'Qk0=' }
      ]
    }) as { ok: boolean; data: { text: string } }
    expect(dedupeRes).toMatchObject({ ok: true, data: { text: 'First segment\n\nSecond segment\n\nFinal segment' } })

    mock.downloadDestination = join(mock.path, 'changed-account.bin')
    mock.beforeSaveDialog = () => updateDashboardProfileBinding(acc, getHermesAccountRevision(acc), 'renamed')
    const changed = await rpc('downloadWorkspaceFile', { path: '/managed/photo.bin', mode: 'managed' })
    expect(changed).toMatchObject({ ok: false, status: 409 })
    await expect(readFile(mock.downloadDestination)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    mock.beforeSaveDialog = undefined
    mock.downloadDestination = undefined
    await call(HERMES_CHANNELS.clearAuth, acc)
  }
})

it('applies setSessionPolicy via canonical session.mutate + readback, rejects busy/invalid/mismatched switches, and returns 501 for API key accounts', async () => {
  const acc = 'policy-switch-it'
  await call(HERMES_CHANNELS.configure, { accountId: acc, baseUrl, dashboardLogin: credentials })
  const rpc = (op: string, fields: object = {}, accountId = acc) => call(HERMES_CHANNELS.rpc, { accountId, op, ...fields })
  const mutations: Array<Record<string, unknown>> = []
  let activeSessions: Array<Record<string, unknown>> = []
  let resumeRunning = false
  let modelInfoOverride: { model: string; provider: string; reasoning_effort?: string } = {
    model: 'claude-4',
    provider: 'anthropic',
    reasoning_effort: 'high'
  }
  let requireConfirmToken: string | undefined
  let detachedCount = 0

  backgroundGateway = (method, params, send) => {
    if (method === 'session.active_list') return send({ result: { sessions: activeSessions } })
    if (method === 'session.resume') {
      return send({
        result: {
          session_id: 'runtime-policy',
          stored_session_id: params.session_id,
          subscription_id: 'sub-policy',
          running: resumeRunning,
          revision: 5,
          execution_generation: 2,
          info: { model: 'gpt-5', provider: 'openai', reasoning_effort: 'low' }
        }
      })
    }
    if (method === 'session.mutate') {
      mutations.push(params)
      if (params.operation === 'model') {
        const payload = (params.payload ?? {}) as Record<string, unknown>
        if (requireConfirmToken && payload.confirm !== requireConfirmToken) {
          return send({
            result: {
              status: 'confirmation_required',
              confirm_required: true,
              confirm: requireConfirmToken,
              target_model: payload.model,
              target_provider: payload.provider,
              confirm_message: '!!! LARGE CONTEXT MODEL SWITCH !!!\n\nThis session holds ~125,848 tokens of context.',
              warnings: [{ kind: 'context_cache', title: 'Large Context Switch Warning', message: 'Large context warning' }]
            }
          })
        }
        return send({
          result: {
            session_id: params.session_id,
            operation: 'model',
            status: 'committed',
            revision: 6,
            execution_generation: 2
          }
        })
      }
      if (params.operation === 'reasoning') {
        const effort = (params.payload as Record<string, unknown>)?.effort
        return send({
          result: {
            session_id: params.session_id,
            operation: 'reasoning',
            status: 'committed',
            effort,
            revision: 7,
            execution_generation: 2
          }
        })
      }
    }
    if (method === 'session.info') {
      return send({
        result: {
          session_id: params.session_id,
          revision: 6,
          execution_generation: 2,
          ...modelInfoOverride
        }
      })
    }
    if (method === 'session.detach') {
      detachedCount += 1
      return send({ result: { detached: true } })
    }
    return send({ error: { code: -32601 } })
  }

  try {
    // 1. Validation failures
    await expect(rpc('setSessionPolicy', { sessionId: '', model: { id: 'claude-4', provider: 'anthropic' } }))
      .resolves.toMatchObject({ ok: false, status: 400 })
    await expect(rpc('setSessionPolicy', { sessionId: 'draft_1', model: { id: 'claude-4', provider: 'anthropic' } }))
      .resolves.toMatchObject({ ok: false, status: 400 })
    await expect(rpc('setSessionPolicy', { sessionId: 'policy-s1' }))
      .resolves.toMatchObject({ ok: false, status: 400 })

    // 2. Non-dashboard account returns 501
    await expect(rpc('setSessionPolicy', { sessionId: 'policy-s1', reasoningEffort: 'high' }, 'api-only-account'))
      .resolves.toMatchObject({ ok: false, status: 501 })

    // 3. Busy session in session.active_list returns 409
    activeSessions = [{ id: 'policy-s1', session_key: 'policy-s1', status: 'working' }]
    await expect(rpc('setSessionPolicy', {
      sessionId: 'policy-s1',
      model: { id: 'claude-4', provider: 'anthropic' }
    })).resolves.toMatchObject({
      ok: false,
      status: 409,
      code: 'session-busy',
      message: '当前会话正在回复中，结束后可切换'
    })
    activeSessions = []

    // 4. Busy session from session.resume running=true returns 409
    resumeRunning = true
    await expect(rpc('setSessionPolicy', {
      sessionId: 'policy-s1',
      reasoningEffort: 'high'
    })).resolves.toMatchObject({
      ok: false,
      status: 409,
      code: 'session-busy',
      message: '当前会话正在回复中，结束后可切换'
    })
    resumeRunning = false

    // 5. Successful canonical model + reasoningEffort switch with session.info readback
    await expect(rpc('setSessionPolicy', {
      sessionId: 'policy-s1',
      model: { id: 'claude-4', provider: 'anthropic' },
      reasoningEffort: 'high'
    })).resolves.toEqual({
      ok: true,
      data: { id: 'claude-4', provider: 'anthropic', reasoningEffort: 'high' }
    })
    expect(mutations.at(-1)).toMatchObject({
      session_id: 'policy-s1',
      operation: 'model',
      expected_revision: 5,
      expected_generation: 2,
      payload: { model: 'claude-4', provider: 'anthropic', reasoning: 'high' }
    })
    expect(detachedCount).toBeGreaterThanOrEqual(1)

    // 6. Reasoning-only switch preserves mounted model
    await expect(rpc('setSessionPolicy', {
      sessionId: 'policy-s1',
      reasoningEffort: 'xhigh'
    })).resolves.toEqual({
      ok: true,
      data: { id: 'gpt-5', provider: 'openai', reasoningEffort: 'xhigh' }
    })

    // 7. Mismatched model readback is rejected
    modelInfoOverride = { model: 'wrong-model', provider: 'anthropic' }
    await expect(rpc('setSessionPolicy', {
      sessionId: 'policy-s1',
      model: { id: 'claude-4', provider: 'anthropic' }
    })).resolves.toMatchObject({
      ok: false,
      status: 409,
      code: 'model-config-rejected'
    })

    // 8. Gateway confirmation_required returns structured confirmation + confirmToken, and resending with confirm commits the switch
    modelInfoOverride = { model: 'muse-ember-1.1', provider: 'openai-codex', reasoning_effort: 'low' }
    requireConfirmToken = 'guard-sha256-token-123'
    await expect(rpc('setSessionPolicy', {
      sessionId: 'policy-s1',
      model: { id: 'muse-ember-1.1', provider: 'openai-codex' }
    })).resolves.toEqual({
      ok: true,
      data: {
        confirmRequired: true,
        confirmToken: 'guard-sha256-token-123',
        message: '!!! LARGE CONTEXT MODEL SWITCH !!!\n\nThis session holds ~125,848 tokens of context.',
        targetModel: 'muse-ember-1.1',
        targetProvider: 'openai-codex',
        warnings: [{ kind: 'context_cache', title: 'Large Context Switch Warning', message: 'Large context warning' }]
      }
    })
    await expect(rpc('setSessionPolicy', {
      sessionId: 'policy-s1',
      model: { id: 'muse-ember-1.1', provider: 'openai-codex' },
      confirm: 'guard-sha256-token-123'
    })).resolves.toEqual({
      ok: true,
      data: { id: 'muse-ember-1.1', provider: 'openai-codex' }
    })
    expect(mutations.at(-1)).toMatchObject({
      session_id: 'policy-s1',
      operation: 'model',
      payload: { model: 'muse-ember-1.1', provider: 'openai-codex', confirm: 'guard-sha256-token-123' }
    })
    requireConfirmToken = undefined

    // 9. Malformed confirm token is rejected before calling gateway
    await expect(rpc('setSessionPolicy', {
      sessionId: 'policy-s1',
      model: { id: 'muse-ember-1.1', provider: 'openai-codex' },
      confirm: '   '
    })).resolves.toMatchObject({ ok: false, status: 400, code: 'model-config-rejected' })
  } finally {
    backgroundGateway = undefined
    await call(HERMES_CHANNELS.clearAuth, acc)
  }
})

it('forwards real WebSocket groups.changed notifications and groups.send admitted=false errors through IPC', async () => {
  const acc = 'groups-push-it'
  await call(HERMES_CHANNELS.configure, { accountId: acc, baseUrl, dashboardLogin: credentials })
  const rpc = (op: string, fields: object = {}) => call(HERMES_CHANNELS.rpc, { accountId: acc, op, ...fields })
  let activeWs: import('ws').WebSocket | undefined

  backgroundGateway = (method, _params, send, ws) => {
    activeWs = ws
    if (method === 'groups.list_all') {
      return send({ result: { rooms: [], next_offset: null } })
    }
    if (method === 'groups.send') {
      return send({
        error: {
          code: 4111,
          message: 'room is busy before commit',
          data: { reason: 'room_busy', admitted: false }
        }
      })
    }
    return send({ error: { code: -32601 } })
  }

  try {
    await expect(rpc('listGroupChats')).resolves.toEqual({ ok: true, data: { rooms: [], unreadProfiles: [] } })
    expect(activeWs).toBeDefined()

    const beforeCount = mock.contents.send.mock.calls.length
    activeWs!.send(JSON.stringify({
      jsonrpc: '2.0',
      method: 'event',
      params: { type: 'groups.changed', payload: { room_ids: ['room:alpha'], broadcast_id: 'bcast-1' } }
    }))
    activeWs!.send(JSON.stringify({
      jsonrpc: '2.0',
      method: 'groups.changed',
      params: { room_ids: ['room:beta'], broadcast_id: 'bcast-2' }
    }))

    await vi.waitFor(() => {
      const emitted = mock.contents.send.mock.calls.slice(beforeCount).map(([, payload]) => payload)
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'groupsChanged',
        accountIds: [acc],
        roomIds: ['room:alpha'],
        broadcastId: 'bcast-1'
      }))
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'groupsChanged',
        accountIds: [acc],
        roomIds: ['room:beta'],
        broadcastId: 'bcast-2'
      }))
    })

    const sendFailure = await rpc('sendGroupChatMessage', {
      profile: 'math',
      roomId: 'room:alpha',
      eventId: 'evt-admit-false',
      text: 'hello'
    })
    expect(sendFailure).toMatchObject({
      ok: false,
      status: 4111,
      code: 'room_busy',
      admitted: false
    })
  } finally {
    backgroundGateway = undefined
    await call(HERMES_CHANNELS.clearAuth, acc)
  }
})
