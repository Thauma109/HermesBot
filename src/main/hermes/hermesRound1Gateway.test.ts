import { FormData as UndiciFormData } from 'undici'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  active,
  clearDashboardState,
  dispatchVoiceChunk,
  setDashboardAccess,
  setDashboardVoiceTranscriptListener
} from './hermesDashboardCore'
import { dashboardRpc, sendDashboardMessage } from './hermesDashboardAccount'
import {
  DashboardError,
  DashboardSocket,
  uploadDashboardChatFile,
  uploadDashboardChatImage
} from './hermesDashboard'
import { normalizeGatewayClarify } from './hermesDashboardApprovals'
import type { HermesClarifyView, HermesVoiceTranscriptEvent } from '@shared/ipc'

const state = vi.hoisted(() => ({
  revision: Symbol('rev-1'),
  ownerRevision: Symbol('owner-rev-1'),
  wsInstances: [] as Array<{
    url: string
    options: Record<string, unknown>
    sent: unknown[]
    readyState: number
    bufferedAmount: number
    terminated: boolean
    closed: boolean
    emit: (event: string, ...args: unknown[]) => boolean
  }>,
  wsBehavior: undefined as ((ws: {
    url: string
    options: Record<string, unknown>
    sent: unknown[]
    readyState: number
    bufferedAmount: number
    emit: (event: string, ...args: unknown[]) => boolean
  }) => void) | undefined,
  pooledFetchImpl: vi.fn(),
  rotateCalls: 0
}))

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  class MockWebSocket extends EventEmitter {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    readyState = 0
    bufferedAmount = 0
    sent: unknown[] = []
    terminated = false
    closed = false
    url: string
    options: Record<string, unknown>

    constructor(url: URL | string, options: Record<string, unknown> = {}) {
      super()
      this.url = String(url)
      this.options = options
      state.wsInstances.push(this)
      queueMicrotask(() => {
        if (state.wsBehavior) {
          state.wsBehavior(this)
        } else {
          this.readyState = 1
          this.emit('open')
        }
      })
    }

    send(data: unknown) {
      this.sent.push(data)
    }

    close() {
      this.closed = true
      this.readyState = 3
      this.emit('close')
    }

    terminate() {
      this.terminated = true
      this.readyState = 3
      this.emit('close')
    }
  }
  return { default: MockWebSocket }
})

vi.mock('undici', async importOriginal => {
  const actual = await importOriginal<typeof import('undici')>()
  return {
    ...actual,
    fetch: (...args: unknown[]) => state.pooledFetchImpl(...args)
  }
})

vi.mock('../accountProxy', () => ({
  loadAccountProxyUrl: async () => undefined
}))

vi.mock('./hermesDashboardSessionChanges', () => ({
  watchDashboardSessionChanges: () => {}
}))

vi.mock('./hermesStore', () => ({
  credentialOwner: () => 'owner-1',
  getHermesAccountRevision: (id: string) => (id === 'owner-1' ? state.ownerRevision : state.revision),
  getHermesAccountMetadata: () => ({
    accountId: 'acc-1',
    baseUrl: 'https://dash.example',
    authMode: 'dashboard',
    dashboardGroup: 'owner-1',
    dashboardProfile: 'math',
    hasApiKey: false,
    updatedAtMs: 1
  }),
  getDashboardCredential: () => ({ provider: 'password', refreshToken: 'refresh-1', profile: 'math' }),
  getDashboardCredentialAsync: async () => ({ provider: 'password', refreshToken: 'refresh-1', profile: 'math' }),
  rotateDashboardCredential: async () => { state.rotateCalls += 1 },
  bindDashboardProfiles: async () => new Map([['math', 'acc-1']]),
  listHermesAccountRecords: () => [{
    accountId: 'acc-1',
    baseUrl: 'https://dash.example',
    authMode: 'dashboard',
    dashboardGroup: 'owner-1',
    dashboardProfile: 'math',
    dashboardSignedIn: true,
    hasApiKey: false,
    updatedAtMs: 1
  }]
}))

interface FakeLink {
  isOpen: boolean
  call: ReturnType<typeof vi.fn<(method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>>>
  reply: ReturnType<typeof vi.fn<(id: string | number, result?: Record<string, unknown>) => void>>
  close: ReturnType<typeof vi.fn<() => void>>
  onFrame: (fn: (frame: Record<string, unknown>) => void) => () => void
  onClose: (fn: () => void) => () => void
  emitFrame: (frame: Record<string, unknown>) => void
  triggerClose: () => void
}

function createFakeLink(): FakeLink {
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>()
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
    onFrame: fn => {
      frameListeners.add(fn)
      return () => frameListeners.delete(fn)
    },
    onClose: fn => {
      closeListeners.add(fn)
      return () => closeListeners.delete(fn)
    },
    emitFrame: frame => {
      for (const cb of [...frameListeners]) cb(frame)
    },
    triggerClose: () => link.close()
  }
  return link
}

describe('Round 1 Step 1 gateway & main business logic', () => {
  beforeEach(() => {
    clearDashboardState('*')
    vi.restoreAllMocks()
    state.revision = Symbol('rev-1')
    state.ownerRevision = Symbol('owner-rev-1')
    state.wsInstances = []
    state.wsBehavior = undefined
    state.pooledFetchImpl.mockReset()
    state.rotateCalls = 0
    setDashboardVoiceTranscriptListener(undefined)
    setDashboardAccess('acc-1', { token: 'tok-1', expiresAt: Date.now() + 120_000 })
  })

  afterEach(() => {
    clearDashboardState('*')
    setDashboardVoiceTranscriptListener(undefined)
  })

  describe('1. forceInterruptSession', () => {
    it('enforces confirmed === true and skips session.interrupt when gateway reports idle', async () => {
      await expect(
        dashboardRpc({ accountId: 'acc-1', op: 'forceInterruptSession', sessionId: 'sess-1', confirmed: false as unknown as true })
      ).rejects.toMatchObject({ status: 400 })

      const link = createFakeLink()
      link.call.mockImplementation(async (method: string) => {
        if (method === 'session.active_list') {
          return { sessions: [{ id: 'rt-1', session_key: 'sess-1', status: 'idle' }] }
        }
        throw new Error('unexpected call: ' + method)
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const res = await dashboardRpc({
        accountId: 'acc-1',
        op: 'forceInterruptSession',
        botId: 'bot-1',
        sessionId: 'sess-1',
        confirmed: true
      })
      expect(res).toEqual({ stopped: false, alreadyIdle: true, reason: 'already_idle' })
      expect(link.call.mock.calls.map(([m]) => m)).toEqual(['session.active_list'])
    })

    it('interrupts active gateway session and cleans up matching local active run, approvals, and clarifies', async () => {
      const runLink = createFakeLink()
      const emit = vi.fn()
      const run = {
        botId: 'bot-1',
        sourceSessionId: 'sess-1',
        storedSessionId: 'sess-1',
        runtime: 'rt-1',
        ready: Promise.resolve(true),
        socket: runLink as unknown as DashboardSocket,
        pending: new Map([['apr-1', { id: 'apr-1', status: 'pending', title: 'cmd' }]]),
        clarifies: new Map<string, HermesClarifyView>([
          ['clar-1', { id: 'clar-1', sessionId: 'sess-1', questions: [{ qid: 'q1', question: 'Confirm?' }], source: 'live' }]
        ]),
        approvalQueueIds: new Map([['apr-1', 'q-1']]),
        approvalGenerations: new Map([['apr-1', 2]]),
        toolDetails: new Map(),
        cancelled: false,
        submitted: true,
        dispatched: true,
        emit
      }
      active.set('acc-1', run)

      const statusLink = createFakeLink()
      statusLink.call.mockImplementation(async (method: string) => {
        if (method === 'session.active_list') {
          return { sessions: [{ id: 'rt-1', session_key: 'sess-1', status: 'working' }] }
        }
        if (method === 'session.resume') {
          return { session_id: 'rt-1', stored_session_id: 'sess-1', running: true }
        }
        if (method === 'session.interrupt') {
          return { status: 'interrupted' }
        }
        throw new Error('unexpected: ' + method)
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(statusLink as unknown as DashboardSocket)

      const res = await dashboardRpc({
        accountId: 'acc-1',
        op: 'forceInterruptSession',
        botId: 'bot-1',
        sessionId: 'sess-1',
        confirmed: true
      })
      expect(res).toEqual({ stopped: true })
      expect(statusLink.call).toHaveBeenCalledWith('session.interrupt', { profile: 'math', session_id: 'rt-1' })
      expect(run.cancelled).toBe(true)
      expect(run.pending.size).toBe(0)
      expect(run.clarifies.size).toBe(0)
      expect(emit).toHaveBeenCalledOnce()
      expect(runLink.close).toHaveBeenCalledOnce()
      expect(active.has('acc-1')).toBe(false)
    })
  })

  describe('2. clarify interactive cards', () => {
    it('receives live clarify frames, replays early clarifies before accepted, clears on request.cancel, and submits answers', async () => {
      const link = createFakeLink()
      const approvalsEvents: Array<{ pending: unknown[]; sessionId?: string; clarifies?: HermesClarifyView[] }> = []
      let releaseSubmit!: (reply: Record<string, unknown>) => void

      link.call.mockImplementation(async (method: string) => {
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-1', stored_session_id: 'sess-1', subscription_id: 'sub-1', info: {} }
        }
        if (method === 'prompt.submit') {
          return new Promise(resolve => { releaseSubmit = resolve })
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const sending = sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        botId: 'bot-1',
        sessionId: 'sess-1',
        text: 'help me',
        requestId: 'req-1'
      }, {
        onDelta: () => {},
        onApprovals: (pending, sessionId, clarifies) => {
          approvalsEvents.push({ pending, sessionId, clarifies })
        }
      })

      await vi.waitFor(() => expect(releaseSubmit).toBeTypeOf('function'))

      // Early clarify frame arriving BEFORE prompt.submit resolves (must be buffered and replayed!)
      link.emitFrame({
        jsonrpc: '2.0',
        id: 'clar-early',
        method: 'clarify',
        params: {
          session_id: 'rt-1',
          owner: 'agent',
          answers: { q1: null },
          questions: [
            { qid: 'q1', question: 'Pick target?', choices: ['A', 'B'], choices_offered: ['A', 'B'], multi_select: true }
          ]
        }
      })
      // Mismatched session_id should be ignored
      link.emitFrame({
        jsonrpc: '2.0',
        id: 'clar-foreign',
        method: 'clarify',
        params: {
          session_id: 'other-rt',
          questions: [{ qid: 'q1', question: 'Foreign?' }]
        }
      })

      releaseSubmit({ status: 'started', admission_id: 'adm-1', execution_generation: 3 })

      await vi.waitFor(() => {
        const last = approvalsEvents.at(-1)
        expect(last?.clarifies).toHaveLength(1)
      })

      expect(approvalsEvents.at(-1)?.clarifies?.[0]).toEqual({
        id: 'clar-early',
        sessionId: 'sess-1',
        owner: 'agent',
        answers: { q1: null },
        source: 'live',
        questions: [
          { qid: 'q1', question: 'Pick target?', choices: ['A', 'B'], choicesOffered: ['A', 'B'], multiSelect: true }
        ]
      })

      // Live decideClarify with array answer -> JSON.stringify for multi_select
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'decideClarify',
        clarifyId: 'clar-early',
        botId: 'bot-1',
        sessionId: 'sess-1',
        outcome: 'submitted',
        answers: { q1: ['A', 'B'], q2: 'text', q3: null }
      })).resolves.toEqual({ ok: true })

      expect(link.reply).toHaveBeenCalledWith('clar-early', {
        outcome: 'submitted',
        answers: { q1: '["A","B"]', q2: 'text', q3: null }
      })
      expect(approvalsEvents.at(-1)?.clarifies).toEqual([])

      // Second live clarify cleared via request.cancel
      link.emitFrame({
        jsonrpc: '2.0',
        id: 'clar-2',
        method: 'clarify',
        params: {
          session_id: 'rt-1',
          questions: [{ qid: 'q1', question: 'Second?' }]
        }
      })
      await vi.waitFor(() => expect(approvalsEvents.at(-1)?.clarifies).toHaveLength(1))

      link.emitFrame({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          session_id: 'rt-1',
          type: 'request.cancel',
          payload: { id: 'clar-2' }
        }
      })
      await vi.waitFor(() => expect(approvalsEvents.at(-1)?.clarifies).toEqual([]))

      link.emitFrame({
        jsonrpc: '2.0',
        method: 'event',
        params: { session_id: 'rt-1', admission_id: 'adm-1', type: 'message.complete', payload: { status: 'complete', text: 'ok' } }
      })
      await sending
    })

    it('restores clarifies on waiting session even when approval.pending is empty, prioritizes live over restored, and handles decideClarify via request.answer + 409', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        if (method === 'approval.pending') return { approvals: [] }
        if (method === 'session.active_list') {
          return { sessions: [{ id: 'rt-wait', session_key: 'sess-wait', status: 'waiting' }] }
        }
        if (method === 'session.events.since') {
          return {
            open_requests: [
              {
                id: 'clar-live-dup',
                method: 'clarify',
                params: {
                  session_id: 'rt-wait',
                  questions: [{ qid: 'q1', question: 'Restored copy' }]
                }
              },
              {
                method: 'clarify',
                params: {
                  id: 'clar-restored-only',
                  session_id: 'rt-wait',
                  questions: [{ qid: 'q2', question: 'From replay', choices_offered: ['Yes', 'No'], multi_select: false }]
                }
              },
              {
                method: 'sudo',
                params: { session_id: 'rt-wait' }
              }
            ]
          }
        }
        if (method === 'request.answer') {
          if (params.id === 'clar-gone') {
            throw new DashboardError('网关未找到此会话或请求', 4001, 'not_found')
          }
          return { ok: true }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      // Inject an active live run with clar-live-dup to verify live wins over restored
      active.set('acc-1', {
        botId: 'bot-1',
        sourceSessionId: 'sess-wait',
        storedSessionId: 'sess-wait',
        requestId: 'run-wait',
        ready: Promise.resolve(true),
        pending: new Map(),
        clarifies: new Map([
          ['clar-live-dup', {
            id: 'clar-live-dup',
            sessionId: 'sess-wait',
            questions: [{ qid: 'q1', question: 'Live copy' }],
            source: 'live'
          }]
        ]),
        approvalQueueIds: new Map(),
        approvalGenerations: new Map(),
        toolDetails: new Map(),
        cancelled: false,
        submitted: true
      })

      const restored = await dashboardRpc({
        accountId: 'acc-1',
        op: 'listApprovals',
        scope: { botId: 'bot-1', sessionId: 'sess-wait' },
        restore: true
      }) as { clarifies?: HermesClarifyView[]; waitingActions?: string[] }

      expect(restored.waitingActions).toEqual(['网关正在等待系统授权。'])
      expect(restored.clarifies).toEqual([
        {
          id: 'clar-live-dup',
          sessionId: 'sess-wait',
          questions: [{ qid: 'q1', question: 'Live copy' }],
          source: 'live'
        },
        {
          id: 'clar-restored-only',
          sessionId: 'sess-wait',
          questions: [{ qid: 'q2', question: 'From replay', choicesOffered: ['Yes', 'No'], multiSelect: false }],
          source: 'restored'
        }
      ])

      active.delete('acc-1')

      // Cross-session decideClarify against restored binding is rejected with 409 before RPC
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'decideClarify',
        clarifyId: 'clar-restored-only',
        sessionId: 'other-session',
        outcome: 'submitted',
        answers: { q2: 'Yes' }
      })).rejects.toMatchObject({ status: 409 })

      // Cancelled outcome sends empty answers + cancelled without illegal session_id on request.answer
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'decideClarify',
        clarifyId: 'clar-restored-only',
        sessionId: 'sess-wait',
        outcome: 'cancelled',
        answers: { q2: 'ignored' }
      })).resolves.toEqual({ ok: true })
      expect(link.call).toHaveBeenCalledWith('request.answer', {
        profile: 'math',
        id: 'clar-restored-only',
        result: { answers: {}, outcome: 'cancelled' }
      })

      // not_found mapped to 409
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'decideClarify',
        clarifyId: 'clar-gone',
        outcome: 'submitted',
        answers: { q1: 'x' }
      })).rejects.toMatchObject({ status: 409 })
    })

    it('filters prototype-polluting qids and truncates clarify questions/choices bounds', () => {
      const manyQuestions = [
        { qid: '__proto__', question: 'bad1' },
        { qid: 'constructor', question: 'bad2' },
        { qid: 'prototype', question: 'bad3' },
        ...Array.from({ length: 20 }, (_, i) => ({
          qid: `q_${i}`,
          question: 'Q'.repeat(4500),
          choices: Array.from({ length: 40 }, (__, j) => `${j}_` + 'C'.repeat(8500)),
          choices_offered: Array.from({ length: 35 }, (__, j) => `off_${j}`)
        }))
      ]
      const normalized = normalizeGatewayClarify(
        { id: 'clar-bounds' },
        { questions: manyQuestions },
        'sess-1',
        'live'
      )
      expect(normalized).toBeDefined()
      // Only 16 raw items are inspected (.slice(0, 16)), 3 polluted ones are dropped -> 13 valid
      expect(normalized!.questions).toHaveLength(13)
      expect(normalized!.questions.map(q => q.qid)).not.toContain('__proto__')
      expect(normalized!.questions.map(q => q.qid)).not.toContain('constructor')
      expect(normalized!.questions.map(q => q.qid)).not.toContain('prototype')
      expect(normalized!.questions[0]!.question.length).toBe(4000)
      expect(normalized!.questions[0]!.choices!).toHaveLength(32)
      expect(normalized!.questions[0]!.choices![0]!.length).toBe(8000)
      expect(normalized!.questions[0]!.choicesOffered!).toHaveLength(32)
    })
  })

  describe('3. PDF & large attachment uploads', () => {
    it('uploadDashboardChatImage and uploadDashboardChatFile send expected requests and map 413/404/501', async () => {
      const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ path: '/tmp/img.png' }))
        .mockResolvedValueOnce(Response.json({ path: '/tmp/file.bin' }))
        .mockResolvedValueOnce(new Response(null, { status: 413 }))
        .mockResolvedValueOnce(new Response(null, { status: 501 }))

      await expect(uploadDashboardChatImage('https://dash.example', 'tok', 'math', 'data:image/png;base64,QQ==', 'pic.png', undefined, fetcher))
        .resolves.toEqual({ path: '/tmp/img.png' })
      expect(String(fetcher.mock.calls[0]?.[0])).toBe('https://dash.example/api/chat/image-upload?profile=math')

      await expect(uploadDashboardChatFile('https://dash.example', 'tok', 'math', Buffer.from('hello'), 'doc.pdf', 'application/pdf', undefined, fetcher))
        .resolves.toEqual({ path: '/tmp/file.bin' })
      expect(String(fetcher.mock.calls[1]?.[0])).toBe('https://dash.example/api/chat/file-upload?profile=math')
      expect(fetcher.mock.calls[1]?.[1]?.body).toBeInstanceOf(UndiciFormData)

      await expect(uploadDashboardChatImage('https://dash.example', 'tok', 'math', 'data:image/png;base64,QQ==', 'pic.png', undefined, fetcher))
        .rejects.toMatchObject({ status: 413 })
      await expect(uploadDashboardChatFile('https://dash.example', 'tok', 'math', Buffer.from('x'), 'a.bin', 'application/octet-stream', undefined, fetcher))
        .rejects.toMatchObject({ status: 501 })
    })

    it('DashboardSocket.call enforces 16 MiB default maxFrameBytes and honors expanded maxFrameBytes', async () => {
      state.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ticket: 'ws-ticket-1' }))
      const sock = await DashboardSocket.connect('https://dash.example', 'tok-1')
      const ws = state.wsInstances.at(-1)!
      const bigText = 'x'.repeat(17 * 1024 * 1024)

      await expect(sock.call('file.attach', { data_url: bigText })).rejects.toMatchObject({ status: 413 })
      expect(ws.sent).toHaveLength(0)

      const pending = sock.call('file.attach', { data_url: bigText }, 30_000, 160 * 1024 * 1024)
      await vi.waitFor(() => expect(ws.sent).toHaveLength(1))
      const frame = JSON.parse(String(ws.sent[0])) as { id: number }
      ws.emit('message', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { ref_text: '@big' } })), false)
      await expect(pending).resolves.toEqual({ ref_text: '@big' })
      sock.close()
    })

    it('routes <=50MB PDF (with 5028 fallback), 8-25MB image (with 401 refresh & WS fallback), 8-100MB files, and aborts on cancel', async () => {
      const link = createFakeLink()
      const prompts: string[] = []
      const wsCallArgs: Array<{ method: string; params: Record<string, unknown>; maxFrameBytes?: number }> = []
      link.call.mockImplementation(async (method: string, params: Record<string, unknown>, _timeout?: number, maxFrameBytes?: number) => {
        wsCallArgs.push({ method, params, maxFrameBytes })
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-1', stored_session_id: 'sess-1', info: {} }
        }
        if (method === 'pdf.attach') {
          if (params.filename === 'fallback-http.pdf' || params.filename === 'fallback-ws.pdf' || params.filename === 'mid20.pdf') {
            throw new DashboardError('pdftoppm missing', 5028)
          }
          return { ref_text: '@pdf:' + String(params.filename) }
        }
        if (method === 'image.attach') {
          return { text: '[User attached large image: ' + String(params.path) + ']' }
        }
        if (method === 'image.attach_bytes') {
          return { text: '[User attached ws image: ' + String(params.filename) + ']' }
        }
        if (method === 'file.attach') {
          if (params.path) return { ref_text: '@http-file:' + String(params.path) }
          return { ref_text: '@ws-file:' + String(params.name) }
        }
        if (method === 'prompt.submit') {
          prompts.push(String(params.text))
          setImmediate(() => link.emitFrame({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id: 'rt-1', admission_id: 'adm-1', type: 'message.complete', payload: { status: 'complete', text: 'done' } }
          }))
          return { status: 'started', admission_id: 'adm-1', execution_generation: 1 }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      let imageUploadAttempts = 0
      let fileUploadAttempts = 0
      state.pooledFetchImpl.mockImplementation(async (rawUrl: string) => {
        const url = new URL(rawUrl)
        if (url.pathname === '/auth/native/refresh') {
          return Response.json({ access_token: 'tok-2', refresh_token: 'refresh-2', expires_at: Date.now() / 1000 + 900 })
        }
        if (url.pathname === '/api/chat/image-upload') {
          imageUploadAttempts += 1
          if (imageUploadAttempts === 1) return new Response(null, { status: 401 })
          return Response.json({ path: '/uploads/big24.png' })
        }
        if (url.pathname === '/api/chat/file-upload') {
          fileUploadAttempts += 1
          if (fileUploadAttempts === 1) return Response.json({ path: '/uploads/fallback-http.pdf' })
          return new Response(null, { status: 413 })
        }
        return new Response(null, { status: 404 })
      })

      const nineMbB64 = Buffer.alloc(9 * 1024 * 1024, 65).toString('base64')
      const twentyMbB64 = Buffer.alloc(20 * 1024 * 1024, 66).toString('base64')
      const twentyFourMbB64 = Buffer.alloc(24 * 1024 * 1024, 67).toString('base64')
      const sixtyMbB64 = Buffer.alloc(60 * 1024 * 1024, 68).toString('base64')

      const res = await sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-1',
        text: 'check attachments',
        attachments: [
          { name: 'ok9.pdf', mimeType: 'application/pdf', dataBase64: nineMbB64 },
          { name: 'fallback-http.pdf', mimeType: 'application/octet-stream', dataBase64: nineMbB64 },
          { name: 'fallback-ws.pdf', mimeType: 'application/pdf', dataBase64: nineMbB64 },
          { name: 'mid20.pdf', mimeType: 'application/pdf', dataBase64: twentyMbB64 },
          { name: 'huge60.pdf', mimeType: 'application/pdf', dataBase64: sixtyMbB64 },
          { name: 'big24.png', mimeType: 'image/png', dataBase64: twentyFourMbB64 },
          { name: 'mid20.bin', mimeType: 'application/octet-stream', dataBase64: twentyMbB64 }
        ]
      }, { onDelta: () => {} })

      expect(res.text).toBe('done')
      expect(imageUploadAttempts).toBe(2)
      expect(fileUploadAttempts).toBe(2)
      expect(state.rotateCalls).toBe(1)
      expect(prompts[0]).toContain('@pdf:ok9.pdf')
      expect(prompts[0]).toContain('@http-file:/uploads/fallback-http.pdf')
      expect(prompts[0]).toContain('@ws-file:fallback-ws.pdf')
      expect(prompts[0]).toContain('@ws-file:mid20.pdf')
      expect(prompts[0]).toContain('@ws-file:huge60.pdf')
      expect(prompts[0]).toContain('@ws-file:mid20.bin')
      expect(link.call).toHaveBeenCalledWith('image.attach', { profile: 'math', session_id: 'rt-1', path: '/uploads/big24.png' })

      // Verify expanded maxFrameBytes (160 MiB) was passed for >16MB WS file.attach and <=50MB pdf.attach
      const huge60Call = wsCallArgs.find(c => c.method === 'file.attach' && c.params.name === 'huge60.pdf')
      expect(huge60Call?.maxFrameBytes).toBe(160 * 1024 * 1024)
      const mid20Call = wsCallArgs.find(c => c.method === 'file.attach' && c.params.name === 'mid20.bin')
      expect(mid20Call?.maxFrameBytes).toBe(160 * 1024 * 1024)

      // Verify >8MB image & 8-16MB file fall back smoothly to WS when HTTP upload returns 404/501/413
      const fallbackLink = createFakeLink()
      const fallbackCalls: Array<{ method: string; params: Record<string, unknown>; maxFrameBytes?: number }> = []
      fallbackLink.call.mockImplementation(async (method: string, params: Record<string, unknown>, _timeout?: number, maxFrameBytes?: number) => {
        fallbackCalls.push({ method, params, maxFrameBytes })
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-1', stored_session_id: 'sess-1', info: {} }
        }
        if (method === 'image.attach_bytes') return { text: '[ws img fallback]' }
        if (method === 'file.attach') return { ref_text: '@ws-fallback:' + String(params.name) }
        if (method === 'prompt.submit') {
          setImmediate(() => fallbackLink.emitFrame({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id: 'rt-1', admission_id: 'adm-2', type: 'message.complete', payload: { status: 'complete', text: 'fallback ok' } }
          }))
          return { status: 'started', admission_id: 'adm-2', execution_generation: 2 }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockImplementation(async () => fallbackLink as unknown as DashboardSocket)
      state.pooledFetchImpl.mockImplementation(async () => new Response(null, { status: 404 }))

      const fallbackRes = await sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-1',
        text: 'http unsupported fallback',
        attachments: [
          { name: 'img24.png', mimeType: 'image/png', dataBase64: twentyFourMbB64 },
          { name: 'doc9.bin', mimeType: 'application/octet-stream', dataBase64: nineMbB64 }
        ]
      }, { onDelta: () => {} })
      expect(fallbackRes.text).toBe('fallback ok')
      expect(fallbackCalls.find(c => c.method === 'image.attach_bytes')?.maxFrameBytes).toBe(160 * 1024 * 1024)
      expect(fallbackCalls.find(c => c.method === 'file.attach' && c.params.name === 'doc9.bin')?.maxFrameBytes).toBe(160 * 1024 * 1024)

      // Each send must mount on a new socket after the preceding one closed.
      vi.mocked(DashboardSocket.connect).mockImplementation(async () => {
        const sizeLink = createFakeLink()
        sizeLink.call.mockImplementation(async (method: string) => method === 'session.resume'
          ? { session_id: 'rt-1', stored_session_id: 'sess-1', info: {} } : {})
        return sizeLink as unknown as DashboardSocket
      })
      // Verify >25MB image and >100MB file are rejected locally with 413
      const over25MbB64 = 'A'.repeat(Math.ceil((26 * 1024 * 1024) * 4 / 3))
      await expect(sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-1',
        text: 'too big img',
        attachments: [{ name: 'huge.png', mimeType: 'image/png', dataBase64: over25MbB64 }]
      }, { onDelta: () => {} })).rejects.toMatchObject({ status: 413 })

      const over100MbB64 = 'A'.repeat(Math.ceil((101 * 1024 * 1024) * 4 / 3))
      await expect(sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-1',
        text: 'too big file',
        attachments: [{ name: 'huge.bin', mimeType: 'application/octet-stream', dataBase64: over100MbB64 }]
      }, { onDelta: () => {} })).rejects.toMatchObject({ status: 413 })

      // Verify run.cancelled aborts in-flight HTTP upload signal immediately
      const cancelLink = createFakeLink()
      cancelLink.call.mockImplementation(async (method: string) => {
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-1', stored_session_id: 'sess-1', subscription_id: 'sub-1', info: {} }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValueOnce(cancelLink as unknown as DashboardSocket)
      let capturedSignal: AbortSignal | undefined
      state.pooledFetchImpl.mockImplementationOnce((_url: string, init?: { signal?: AbortSignal }) => {
        capturedSignal = init?.signal
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        })
      })
      const cancelledSend = sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-1',
        text: 'cancel upload',
        requestId: 'req-cancel-upload',
        attachments: [{ name: 'big.bin', mimeType: 'application/octet-stream', dataBase64: nineMbB64 }]
      }, { onDelta: () => {} }).catch(err => err)

      await vi.waitFor(() => expect(capturedSignal).toBeDefined())
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'stopRun', requestId: 'req-cancel-upload' })).resolves.toEqual({ stopped: true })
      expect(capturedSignal?.aborted).toBe(true)
      await cancelledSend

      // Verify pdf.attach 5028 -> HTTP 401 short-circuits without falling back to WS file.attach
      const authErrLink = createFakeLink()
      const authErrMethods: string[] = []
      authErrLink.call.mockImplementation(async (method: string) => {
        authErrMethods.push(method)
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-1', stored_session_id: 'sess-1', info: {} }
        }
        if (method === 'pdf.attach') throw new DashboardError('pdftoppm missing', 5028)
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValueOnce(authErrLink as unknown as DashboardSocket)
      state.pooledFetchImpl.mockImplementation(async (rawUrl: string) => {
        const url = new URL(rawUrl)
        if (url.pathname === '/auth/native/refresh') {
          return Response.json({ access_token: 'tok-3', refresh_token: 'refresh-3', expires_at: Date.now() / 1000 + 900 })
        }
        return new Response(null, { status: 401 })
      })
      await expect(sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-1',
        text: 'pdf 401 short circuit',
        attachments: [{ name: 'nine.pdf', mimeType: 'application/pdf', dataBase64: nineMbB64 }]
      }, { onDelta: () => {} })).rejects.toMatchObject({ status: 401 })
      expect(authErrMethods).not.toContain('file.attach')
    })
  })

  describe('4. streaming voice STT', () => {
    async function pendingVoice(streamId: string, accountId = 'acc-1') {
      const created = new Promise<void>(resolve => { state.wsBehavior = () => resolve() })
      const result = dashboardRpc({ accountId, op: 'startVoiceTranscribeStream', streamId, sampleRate: 16000 })
      await created
      const ws = state.wsInstances.at(-1)!
      return {
        ws,
        open() {
          ws.readyState = 1
          ws.emit('open')
          return result
        },
        fail() {
          ws.emit('unexpected-response', {}, { statusCode: 404 })
          return result
        }
      }
    }

    it.each(['CAB', 'CBA', 'ABC'])('keeps the two latest starts when sockets open in order %s', async order => {
      const sibling = await pendingVoice('A', 'acc-2')
      await expect(sibling.open()).resolves.toEqual({ active: true })
      const A = await pendingVoice('A')
      const B = await pendingVoice('B')
      const C = await pendingVoice('C')
      const streams: Record<string, typeof A> = { A, B, C }
      for (const id of order) {
        const result = await streams[id]!.open()
        if (id === 'A' && order.endsWith('A')) expect(result).toMatchObject({ active: false })
        else expect(result).toEqual({ active: true })
      }
      expect(A.ws.terminated).toBe(true)
      expect(B.ws.terminated).toBe(false)
      expect(C.ws.terminated).toBe(false)
      expect(sibling.ws.terminated).toBe(false)
      const pcm = new Uint8Array([2, 4])
      dispatchVoiceChunk({ accountId: 'acc-1', streamId: 'C', pcm })
      expect(C.ws.sent.at(-1)).toBe(pcm)
      C.ws.emit('message', Buffer.from(JSON.stringify({ type: 'final', transcript: 'complete' })), false)
      await expect(dashboardRpc({
        accountId: 'acc-1', op: 'finishVoiceTranscribeStream', streamId: 'C'
      })).resolves.toEqual({ transcript: 'complete' })
    })

    it.each(['open', 'fail'] as const)('ignores a late %s for a reused stream ID', async action => {
      const old = await pendingVoice('shared')
      const current = await pendingVoice('shared')
      await expect(current.open()).resolves.toEqual({ active: true })
      await expect(old[action]()).resolves.toMatchObject({ active: false })
      expect(old.ws.terminated).toBe(true)
      expect(current.ws.terminated).toBe(false)
      const pcm = new Uint8Array([1, 3])
      dispatchVoiceChunk({ accountId: 'acc-1', streamId: 'shared', pcm })
      expect(current.ws.sent.at(-1)).toBe(pcm)
    })

    it('closes the first socket if two handshakes for one stream ID complete in start order', async () => {
      const old = await pendingVoice('shared')
      const current = await pendingVoice('shared')
      await expect(old.open()).resolves.toEqual({ active: true })
      await expect(current.open()).resolves.toEqual({ active: true })
      expect(old.ws.terminated).toBe(true)
      expect(current.ws.terminated).toBe(false)
    })

    it('handles start (with 401 refresh), binary chunk forwarding, partial/final events, finish, fallback, cancel, and logout cleanup', async () => {
      const transcripts: HermesVoiceTranscriptEvent[] = []
      setDashboardVoiceTranscriptListener(event => transcripts.push(event))

      let attempt = 0
      state.wsBehavior = ws => {
        attempt += 1
        if (attempt === 1) {
          ws.emit('unexpected-response', {}, { statusCode: 401 })
          return
        }
        ws.readyState = 1
        ws.emit('open')
      }
      state.pooledFetchImpl.mockResolvedValueOnce(
        Response.json({ access_token: 'tok-voice-2', refresh_token: 'refresh-2', expires_at: Date.now() / 1000 + 900 })
      )

      const started = await dashboardRpc({
        accountId: 'acc-1',
        op: 'startVoiceTranscribeStream',
        streamId: 'stream-1',
        sampleRate: 16000
      })
      expect(started).toEqual({ active: true })
      expect(attempt).toBe(2)

      const ws = state.wsInstances.at(-1)!
      expect(ws.url).toBe('wss://dash.example/api/audio/transcribe-stream?profile=math')
      expect((ws.options.headers as Record<string, string>)?.authorization).toBe('Bearer tok-voice-2')
      expect(ws.sent[0]).toBe(JSON.stringify({ sample_rate: 16000 }))

      const pcm = new Uint8Array([1, 2, 3, 4])
      dispatchVoiceChunk({ accountId: 'acc-1', streamId: 'stream-1', pcm })
      expect(ws.sent[1]).toBe(pcm)

      ws.emit('message', Buffer.from(JSON.stringify({ type: 'partial', text: 'hel' })), false)
      expect(transcripts).toContainEqual({ accountId: 'acc-1', streamId: 'stream-1', kind: 'partial', text: 'hel' })

      const finishing = dashboardRpc({
        accountId: 'acc-1',
        op: 'finishVoiceTranscribeStream',
        streamId: 'stream-1'
      })
      await vi.waitFor(() => expect(ws.sent.at(-1)).toBe(JSON.stringify({ eos: true })))

      ws.emit('message', Buffer.from(JSON.stringify({ type: 'final', transcript: 'hello world', provider: 'whisper' })), false)
      await expect(finishing).resolves.toEqual({ transcript: 'hello world', provider: 'whisper' })
      expect(transcripts).toContainEqual({
        accountId: 'acc-1', streamId: 'stream-1', kind: 'final', transcript: 'hello world', provider: 'whisper'
      })

      // 404 handshake returns { active: false, reason } without throwing
      state.wsBehavior = wsInstance => {
        wsInstance.emit('unexpected-response', {}, { statusCode: 404 })
      }
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'startVoiceTranscribeStream',
        streamId: 'stream-404',
        sampleRate: 16000
      })).resolves.toEqual({ active: false, reason: 'http-404' })

      // Server error during finish -> fallbackRequired: true
      state.wsBehavior = wsInstance => {
        wsInstance.readyState = 1
        wsInstance.emit('open')
      }
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'startVoiceTranscribeStream',
        streamId: 'stream-err',
        sampleRate: 16000
      })).resolves.toEqual({ active: true })
      const wsErr = state.wsInstances.at(-1)!
      const finishErr = dashboardRpc({ accountId: 'acc-1', op: 'finishVoiceTranscribeStream', streamId: 'stream-err' })
      wsErr.emit('message', Buffer.from(JSON.stringify({ type: 'error', message: 'stt crashed' })), false)
      await expect(finishErr).resolves.toEqual({ transcript: '', fallbackRequired: true, reason: 'stt crashed' })

      // Logout / clearDashboardState closes active voice streams
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'startVoiceTranscribeStream',
        streamId: 'stream-logout',
        sampleRate: 16000
      })).resolves.toEqual({ active: true })
      const wsLogout = state.wsInstances.at(-1)!
      clearDashboardState('acc-1')
      expect(wsLogout.terminated).toBe(true)

      // Cancel closes and cleans up
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'startVoiceTranscribeStream',
        streamId: 'stream-cancel',
        sampleRate: 16000
      })).resolves.toEqual({ active: true })
      const wsCancel = state.wsInstances.at(-1)!
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'cancelVoiceTranscribeStream',
        streamId: 'stream-cancel'
      })).resolves.toEqual({ cancelled: true })
      expect(wsCancel.terminated).toBe(true)

      // Backpressure (> 2 MiB bufferedAmount) aborts and cleans up stalled stream
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'startVoiceTranscribeStream',
        streamId: 'stream-bp',
        sampleRate: 16000
      })).resolves.toEqual({ active: true })
      const wsBp = state.wsInstances.at(-1)!
      wsBp.bufferedAmount = 3 * 1024 * 1024
      dispatchVoiceChunk({ accountId: 'acc-1', streamId: 'stream-bp', pcm: new Uint8Array([9, 9]) })
      expect(wsBp.terminated).toBe(true)
      expect(transcripts.at(-1)).toMatchObject({ accountId: 'acc-1', streamId: 'stream-bp', kind: 'error' })

      // A prematurely closed stream is still registered until its cleanup timer fires.
      const start = (streamId: string) => dashboardRpc({
        accountId: 'acc-1', op: 'startVoiceTranscribeStream', streamId, sampleRate: 16000
      })
      await start('disconnected')
      state.wsInstances.at(-1)!.emit('close')
      await expect(start('replacement')).resolves.toEqual({ active: true })
      const replacement = state.wsInstances.at(-1)!
      dispatchVoiceChunk({ accountId: 'acc-1', streamId: 'replacement', pcm })
      expect(replacement.sent.at(-1)).toBe(pcm)
      replacement.emit('message', Buffer.from(JSON.stringify({ type: 'final', transcript: 'replacement' })), false)
      await expect(dashboardRpc({
        accountId: 'acc-1', op: 'finishVoiceTranscribeStream', streamId: 'replacement'
      })).resolves.toEqual({ transcript: 'replacement' })

      // Per-account concurrent stream cap (max 2): opening a 3rd supersedes the oldest stream
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'startVoiceTranscribeStream',
        streamId: 'stream-cap-1',
        sampleRate: 16000
      })).resolves.toEqual({ active: true })
      const wsCap1 = state.wsInstances.at(-1)!
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'startVoiceTranscribeStream',
        streamId: 'stream-cap-2',
        sampleRate: 16000
      })).resolves.toEqual({ active: true })
      const wsCap2 = state.wsInstances.at(-1)!
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'startVoiceTranscribeStream',
        streamId: 'stream-cap-3',
        sampleRate: 16000
      })).resolves.toEqual({ active: true })
      expect(wsCap1.terminated).toBe(true)
      expect(wsCap2.terminated).toBe(false)
    })
  })
})
