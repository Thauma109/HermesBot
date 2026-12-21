import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesSessionDetails, HermesSubagentView } from '@shared/ipc'
import {
  active,
  clearDashboardState,
  liveStudyFiles,
  setDashboardAccess
} from './hermesDashboardCore'
import { dashboardRpc, sendDashboardMessage } from './hermesDashboardAccount'
import { DashboardError, DashboardSocket } from './hermesDashboard'
import { validateHermesRpcInput } from './hermesIpc'

const state = vi.hoisted(() => ({
  revision: Symbol('rev-chat-v1'),
  ownerRevision: Symbol('owner-rev-chat-v1'),
  fetchImpl: vi.fn()
}))

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>()
  return {
    ...actual,
    fetch: (...args: unknown[]) => state.fetchImpl(...args)
  }
})

vi.mock('../accountProxy', () => ({
  loadAccountProxyUrl: async () => undefined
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
  rotateDashboardCredential: async () => {},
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
  call: ReturnType<typeof vi.fn<(method: string, params: Record<string, unknown>, timeout?: number, maxFrameBytes?: number) => Promise<Record<string, unknown>>>>
  reply: ReturnType<typeof vi.fn<(id: string | number, result?: Record<string, unknown>) => void>>
  close: ReturnType<typeof vi.fn<() => void>>
  onFrame: (fn: (frame: Record<string, unknown>) => void) => () => void
  onClose: (fn: () => void) => () => void
  emitFrame: (frame: Record<string, unknown>) => void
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
    onFrame: (fn) => {
      frameListeners.add(fn)
      return () => frameListeners.delete(fn)
    },
    onClose: (fn) => {
      closeListeners.add(fn)
      return () => closeListeners.delete(fn)
    },
    emitFrame: (frame) => {
      for (const cb of [...frameListeners]) cb(frame)
    }
  }
  return link
}

describe('Gateway v1.0.0 chat & session parity (Part 2A)', () => {
  beforeEach(() => {
    clearDashboardState('*')
    vi.restoreAllMocks()
    vi.useRealTimers()
    state.revision = Symbol('rev-chat-v1')
    state.ownerRevision = Symbol('owner-rev-chat-v1')
    state.fetchImpl.mockReset()
    setDashboardAccess('acc-1', { token: 'tok-1', expiresAt: Date.now() + 120_000 })
  })

  afterEach(() => {
    clearDashboardState('*')
    vi.useRealTimers()
  })

  describe('1. rewindSession via session.mutate(operation=rewind)', () => {
    function mockRewind() {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        session_id: 'sess-1', exists: true, runtime_revision: 10, runtime_generation: 3
      }))
      liveStudyFiles.set('attachment', {
        accountId: 'acc-1', owner: 'owner-1', revision: state.revision, ownerRevision: state.ownerRevision,
        sessionId: 'sess-1', paths: ['/example/notes.txt']
      })
      const run = () => dashboardRpc({
        accountId: 'acc-1', op: 'rewindSession', sessionId: 'sess-1', targetMessageId: 21, requestId: 'test-rewind'
      })
      return { link, run }
    }

    it.each([
      { ok: false }, { success: false }, { ok: true, applied: false }, { accepted: false }, { committed: false },
      { status: 'deferred' }, { status: 'rejected' }, { status: 'noop' }, { deferred: true }, { error: 'declined' },
      { rewound_count: -1 }, { rewound_count: 0 }, { rewound_count: 1.5 }, { new_head_id: 21 }, { new_head_id: 22 },
      { session_id: 'other' }, { profile: 'other' }, { request_id: 'other' }, { operation: 'workspace' },
      { target_message_id: 22 }, { target_message: { id: 22, content: 'other prompt' } },
      { target_message: { id: 21, role: 'assistant', content: 'not a prompt' } }
    ])('keeps cached files on a refused or mismatched rewind %j', async receipt => {
      const { link, run } = mockRewind()
      link.call.mockResolvedValueOnce({
        session_id: 'sess-1', request_id: 'test-rewind', operation: 'rewind', target_message_id: 21,
        rewound_count: 2, ...receipt
      })
      await expect(run()).rejects.toThrow('未确认回退')
      expect(link.call).toHaveBeenCalledTimes(1)
      expect(liveStudyFiles.has('attachment')).toBe(true)
    })

    it.each([
      { session_id: 'sess-1', rewound_count: 2 }, { ok: true },
      { status: 'committed', new_head_id: null }, { status: 'committed', new_head_id: 0 },
      { target_message: { id: '21', role: 'user', content: 'prompt' }, rewound_count: 1 }
    ])('accepts a compatible rewind receipt with optional fields omitted %j', async receipt => {
      const { link, run } = mockRewind()
      link.call.mockResolvedValueOnce(receipt)
      await expect(run()).resolves.toMatchObject({ sessionId: 'sess-1', targetMessageId: 21 })
      expect(liveStudyFiles.has('attachment')).toBe(false)
    })

    it.each([false, null, {}, { message: 'reply' }, { session_id: 'sess-1' }])('rejects unconfirmed socket results (%j)', async result => {
      const { run } = mockRewind()
      class MemorySocket extends EventEmitter {
        readyState = 1
        send(data: string) {
          const { id } = JSON.parse(data)
          queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result })), false))
        }
        terminate() { this.readyState = 3 }
      }
      const socket = new (DashboardSocket as unknown as new (raw: unknown) => DashboardSocket)(new MemorySocket())
      vi.mocked(DashboardSocket.connect).mockResolvedValueOnce(socket)
      try {
        await expect(run()).rejects.toThrow('未确认回退')
        expect(liveStudyFiles.has('attachment')).toBe(true)
      } finally {
        socket.close()
      }
    })

    it('propagates a 401 without replaying the mutation or clearing cached files', async () => {
      const { link, run } = mockRewind()
      link.call.mockRejectedValueOnce(new DashboardError('login expired', 401))
      await expect(run()).rejects.toMatchObject({ status: 401 })
      expect(link.call).toHaveBeenCalledTimes(1)
      expect(liveStudyFiles.has('attachment')).toBe(true)
    })

    it('fetches mutation-snapshot fence, executes rewind, retries once on revision_conflict via error.meta, and returns receipt', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      state.fetchImpl.mockResolvedValueOnce(Response.json({
        session_id: 'sess-1',
        exists: true,
        runtime_revision: 10,
        runtime_generation: 3
      }))

      const conflict = new DashboardError('revision mismatch', 409, 'revision_conflict')
      ;(conflict as DashboardError & { meta?: Record<string, unknown> }).meta = {
        revision: 11,
        executionGeneration: 4
      }
      link.call
        .mockRejectedValueOnce(conflict)
        .mockResolvedValueOnce({
          session_id: 'sess-1',
          operation: 'rewind',
          rewound_count: 3,
          new_head_id: 20,
          target_message: { id: 21, role: 'user', content: 'original user prompt' },
          revision: 12,
          execution_generation: 5
        })

      const result = await dashboardRpc({
        accountId: 'acc-1',
        op: 'rewindSession',
        sessionId: 'sess-1',
        targetMessageId: 21,
        preserveCompactionHandoff: true
      })

      expect(result).toEqual({
        sessionId: 'sess-1',
        targetMessageId: 21,
        rewoundCount: 3,
        targetText: 'original user prompt',
        newHeadId: 20,
        revision: 12,
        executionGeneration: 5
      })

      expect(link.call).toHaveBeenNthCalledWith(1, 'session.mutate', expect.objectContaining({
        profile: 'math',
        session_id: 'sess-1',
        expected_revision: 10,
        expected_generation: 3,
        operation: 'rewind',
        payload: { target_message_id: 21, preserve_compaction_handoff: true }
      }))
      expect(link.call).toHaveBeenNthCalledWith(2, 'session.mutate', expect.objectContaining({
        profile: 'math',
        session_id: 'sess-1',
        expected_revision: 11,
        expected_generation: 4,
        operation: 'rewind',
        payload: { target_message_id: 21, preserve_compaction_handoff: true }
      }))
    })

    it('maps session_busy, compacted targets, legacy -32601, and draft sessions to clear Chinese errors', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      // Draft session rejected immediately without network/WS calls
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'rewindSession',
        sessionId: 'draft_local-1',
        targetMessageId: 5
      })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('草稿会话') })
      expect(link.call).not.toHaveBeenCalled()

      // session_busy -> 409
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        session_id: 'sess-1',
        exists: true,
        runtime_revision: 2,
        runtime_generation: 1
      }))
      link.call.mockRejectedValueOnce(new DashboardError('busy', 409, 'session_busy'))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'rewindSession',
        sessionId: 'sess-1',
        targetMessageId: 5
      })).rejects.toMatchObject({ status: 409, code: 'session_busy' })

      // compacted target -> 400
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        session_id: 'sess-1',
        exists: true,
        runtime_revision: 2,
        runtime_generation: 1
      }))
      link.call.mockRejectedValueOnce(new DashboardError('target message is already compacted', 400, 'invalid_params'))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'rewindSession',
        sessionId: 'sess-1',
        targetMessageId: 2
      })).rejects.toMatchObject({ status: 400, code: 'rewind-compacted' })

      // legacy gateway -32601 -> 501 rewind-unsupported
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        session_id: 'sess-1',
        exists: true,
        runtime_revision: 2,
        runtime_generation: 1
      }))
      link.call.mockRejectedValueOnce(new DashboardError('Method not found', -32601))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'rewindSession',
        sessionId: 'sess-1',
        targetMessageId: 5
      })).rejects.toMatchObject({ status: 501, code: 'rewind-unsupported' })
    })

    it('preserves sanitized errData.detail in DashboardSocket error.meta and handles real DashboardSocket session-busy and compacted invalid_params', async () => {
      class FakeWs extends EventEmitter {
        readyState = 1
        sent: string[] = []
        send(data: string) {
          this.sent.push(data)
        }
        terminate() {
          this.readyState = 3
        }
      }
      const createRealSocket = () => {
        const ws = new FakeWs()
        const sock = new (DashboardSocket as unknown as new (raw: unknown) => DashboardSocket)(ws)
        return { ws, sock }
      }

      // 1) Real DashboardSocket invalid_params with compacted detail + secret redaction -> rewind-compacted
      {
        const { ws, sock } = createRealSocket()
        vi.spyOn(DashboardSocket, 'connect').mockResolvedValueOnce(sock)
        state.fetchImpl.mockResolvedValueOnce(Response.json({
          session_id: 'sess-1',
          exists: true,
          runtime_revision: 3,
          runtime_generation: 1
        }))
        const reqPromise = dashboardRpc({
          accountId: 'acc-1',
          op: 'rewindSession',
          sessionId: 'sess-1',
          targetMessageId: 2
        })
        await vi.waitFor(() => expect(ws.sent).toHaveLength(1))
        const frame = JSON.parse(ws.sent[0]!) as { id: number; method: string }
        expect(frame.method).toBe('session.mutate')
        ws.emit('message', Buffer.from(JSON.stringify({
          jsonrpc: '2.0',
          id: frame.id,
          error: {
            code: 4000,
            message: 'invalid_params',
            data: {
              reason: 'invalid_params',
              detail: 'compacted: target message 2 was archived Bearer secret_tok_123'
            }
          }
        })), false)
        await expect(reqPromise).rejects.toMatchObject({
          status: 400,
          code: 'rewind-compacted'
        })
        sock.close()
      }

      // 2) Verify DashboardSocket directly preserves sanitized meta.detail without altering friendly error.message
      {
        const { ws, sock } = createRealSocket()
        const callPromise = sock.call('session.mutate', { session_id: 'sess-1' })
        await vi.waitFor(() => expect(ws.sent).toHaveLength(1))
        const frame = JSON.parse(ws.sent[0]!) as { id: number }
        ws.emit('message', Buffer.from(JSON.stringify({
          jsonrpc: '2.0',
          id: frame.id,
          error: {
            code: 4000,
            message: 'invalid_params',
            data: {
              reason: 'invalid_params',
              detail: 'compacted: Bearer top_secret_value'
            }
          }
        })), false)
        await expect(callPromise).rejects.toMatchObject({
          message: '网关不接受本次请求的数据格式',
          code: 'invalid_params',
          meta: { detail: 'compacted: Bearer ***' }
        })
        sock.close()
      }

      // 3) Real DashboardSocket session_busy (produces code: 'session-busy') handled by both rewindSession and setSessionWorkspace
      for (const op of ['rewindSession', 'setSessionWorkspace'] as const) {
        const { ws, sock } = createRealSocket()
        vi.spyOn(DashboardSocket, 'connect').mockResolvedValueOnce(sock)
        state.fetchImpl.mockResolvedValueOnce(Response.json({
          session_id: 'sess-1',
          exists: true,
          runtime_revision: 3,
          runtime_generation: 1
        }))
        const reqPromise = op === 'rewindSession'
          ? dashboardRpc({ accountId: 'acc-1', op, sessionId: 'sess-1', targetMessageId: 5 })
          : dashboardRpc({ accountId: 'acc-1', op, sessionId: 'sess-1', cwd: '/Users/dev/project' })
        await vi.waitFor(() => expect(ws.sent).toHaveLength(1))
        const frame = JSON.parse(ws.sent[0]!) as { id: number }
        ws.emit('message', Buffer.from(JSON.stringify({
          jsonrpc: '2.0',
          id: frame.id,
          error: {
            code: 4009,
            message: 'session_busy',
            data: { reason: 'session_busy' }
          }
        })), false)
        await expect(reqPromise).rejects.toMatchObject({
          status: 409,
          code: 'session_busy'
        })
        sock.close()
      }
    })
  })

  it.each(['branch', 'workspace'] as const)('rejects a refused %s even with a usable result, without falling back', async operation => {
    const link = createFakeLink()
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
    state.fetchImpl.mockImplementation(async () => Response.json({
      session_id: 'sess-1', exists: true, runtime_revision: 10, runtime_generation: 3
    }))
    const run = () => operation === 'branch'
      ? dashboardRpc({ accountId: 'acc-1', op: 'branchStoredSession', parentSessionId: 'sess-1' })
      : dashboardRpc({ accountId: 'acc-1', op: 'setSessionWorkspace', sessionId: 'sess-1', cwd: '/requested' })
    const payload = operation === 'branch' ? { branched_session_id: 'child' } : { cwd: '/actual' }
    const refusals = [
      { ok: false }, { success: false }, { status: 'deferred' }, { session_id: 'other' },
      { operation: 'rewind' }, { request_id: 'other' }, { profile: 'other' },
      ...(operation === 'branch' ? [{ status: 'noop' }] : [])
    ]
    for (const refusal of refusals) {
      link.call.mockResolvedValueOnce({ ...payload, ...refusal })
      await expect(run()).rejects.toThrow('网关未确认')
    }
    if (operation === 'workspace') {
      for (const unconfirmed of [{ session_id: 'sess-1' }, { message: 'reply' }, { cwd: '   ' }]) {
        link.call.mockResolvedValueOnce(unconfirmed)
        await expect(run()).rejects.toThrow('网关未确认')
      }
    }
    link.call.mockResolvedValueOnce(payload)
    await expect(run()).resolves.toMatchObject(operation === 'branch' ? { sessionId: 'child' } : { cwd: '/actual' })
    const expectedCalls = refusals.length + (operation === 'workspace' ? 3 : 0) + 1
    expect(link.call.mock.calls.map(([method]) => method)).toEqual(Array(expectedCalls).fill('session.mutate'))
  })

  it.each(['session.branch_stored', 'session.create'])('checks refusals without confusing a %s child with its parent', async method => {
    const link = createFakeLink()
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
    state.fetchImpl.mockImplementation(async () => Response.json({
      session_id: 'parent', exists: true, runtime_revision: 10, runtime_generation: 3
    }))
    const unsupported = new DashboardError('Unsupported method', -32601)
    for (const ok of [false, true]) {
      link.call.mockClear().mockRejectedValueOnce(unsupported)
      if (method === 'session.create') link.call.mockRejectedValueOnce(unsupported)
      link.call.mockResolvedValueOnce({ ok, session_id: 'child', stored_session_id: 'child-stored' })
      const pending = dashboardRpc({ accountId: 'acc-1', op: 'branchStoredSession', parentSessionId: 'parent' })
      if (ok) await expect(pending).resolves.toMatchObject({ sessionId: 'child', storedSessionId: 'child-stored' })
      else await expect(pending).rejects.toThrow('网关未确认创建分支')
      expect(link.call.mock.lastCall?.[0]).toBe(method)
    }
  })

  describe('2. setSessionWorkspace via session.mutate(operation=workspace)', () => {
    it('validates absolute path safety and switches workspace with revision retry', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      // Rejects relative paths, parent traversal, and control characters
      for (const badPath of ['relative/dir', '/safe/../escape', '/tmp/bad\u0000path']) {
        await expect(dashboardRpc({
          accountId: 'acc-1',
          op: 'setSessionWorkspace',
          sessionId: 'sess-1',
          cwd: badPath
        })).rejects.toMatchObject({ status: 400 })
      }
      expect(link.call).not.toHaveBeenCalled()

      // Valid absolute path with one revision conflict retry via snapshot refresh
      state.fetchImpl
        .mockResolvedValueOnce(Response.json({
          session_id: 'sess-1',
          exists: true,
          runtime_revision: 4,
          runtime_generation: 2
        }))
        .mockResolvedValueOnce(Response.json({
          session_id: 'sess-1',
          exists: true,
          runtime_revision: 5,
          runtime_generation: 2
        }))

      link.call
        .mockRejectedValueOnce(new DashboardError('stale', 409, 'revision_conflict'))
        .mockResolvedValueOnce({
          session_id: 'sess-1',
          operation: 'workspace',
          cwd: '/Users/dev/project',
          revision: 6,
          execution_generation: 2
        })

      const res = await dashboardRpc({
        accountId: 'acc-1',
        op: 'setSessionWorkspace',
        sessionId: 'sess-1',
        cwd: '/Users/dev/project'
      })

      expect(res).toEqual({
        sessionId: 'sess-1',
        cwd: '/Users/dev/project',
        revision: 6,
        executionGeneration: 2
      })
      expect(link.call).toHaveBeenNthCalledWith(1, 'session.mutate', expect.objectContaining({
        operation: 'workspace',
        expected_revision: 4,
        expected_generation: 2,
        payload: { cwd: '/Users/dev/project' }
      }))
      expect(link.call).toHaveBeenNthCalledWith(2, 'session.mutate', expect.objectContaining({
        operation: 'workspace',
        expected_revision: 5,
        expected_generation: 2,
        payload: { cwd: '/Users/dev/project' }
      }))
    })

    it('returns 501 workspace-unsupported on legacy gateways without session.mutate', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
      state.fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 404 }))
      link.call.mockResolvedValueOnce({ session_id: 'sess-1' }) // no revision/generation

      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'setSessionWorkspace',
        sessionId: 'sess-1',
        cwd: '/Users/dev/project'
      })).rejects.toMatchObject({ status: 501, code: 'workspace-unsupported' })
    })
  })

  describe('3. Queue & background process controls + holdQueue', () => {
    it('resumes subscription before prompt.replace_queued and detaches in finally when no active run socket exists, and maps admission_started to 409', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      // 1) No active run.socket -> session.resume -> prompt.replace_queued (with runtime session_id) -> session.detach
      link.call
        .mockResolvedValueOnce({
          session_id: 'rt-1',
          stored_session_id: 'sess-1',
          subscription_id: 'sub-temp-1'
        })
        .mockResolvedValueOnce({
          status: 'replaced',
          admission_id: 'adm-9',
          ref: { session_id: 'sess-1' }
        })
        .mockResolvedValueOnce({ detached: true })

      const res = await dashboardRpc({
        accountId: 'acc-1',
        op: 'replaceQueuedPrompt',
        sessionId: 'sess-1',
        admissionId: 'adm-9',
        text: 'updated prompt'
      })

      expect(res).toEqual({
        admissionId: 'adm-9',
        status: 'replaced',
        sessionId: 'sess-1'
      })
      expect(link.call.mock.calls.map(([m]) => m)).toEqual([
        'session.resume',
        'prompt.replace_queued',
        'session.detach'
      ])
      expect(link.call).toHaveBeenNthCalledWith(1, 'session.resume', {
        profile: 'math',
        session_id: 'sess-1',
        omit_messages: true,
        defer_history: true
      }, 8_000)
      expect(link.call).toHaveBeenNthCalledWith(2, 'prompt.replace_queued', {
        profile: 'math',
        session_id: 'rt-1',
        admission_id: 'adm-9',
        submission_id: expect.any(String),
        text: 'updated prompt'
      })
      expect(link.call).toHaveBeenNthCalledWith(3, 'session.detach', {
        profile: 'math',
        session_id: 'rt-1',
        subscription_id: 'sub-temp-1'
      }, 4_000)

      // 2) On admission_started error, still cleans up subscription via session.detach (ignoring detach errors)
      link.call.mockReset()
      link.call
        .mockResolvedValueOnce({
          session_id: 'rt-2',
          stored_session_id: 'sess-1',
          subscription_id: 'sub-temp-2'
        })
        .mockRejectedValueOnce(new DashboardError('already started', 409, 'admission_started'))
        .mockRejectedValueOnce(new DashboardError('detach failed', 500))

      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'replaceQueuedPrompt',
        sessionId: 'sess-1',
        admissionId: 'adm-9',
        text: 'too late'
      })).rejects.toMatchObject({ status: 409, code: 'admission_started' })
      expect(link.call.mock.calls.map(([m]) => m)).toEqual([
        'session.resume',
        'prompt.replace_queued',
        'session.detach'
      ])
    })

    it('resumes held session queue via prompt.resume_queue and degrades gracefully on legacy gateways', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      link.call.mockResolvedValueOnce({ status: 'resumed' })

      const ok = await dashboardRpc({
        accountId: 'acc-1',
        op: 'resumeSessionQueue',
        sessionId: 'sess-1'
      })
      expect(ok).toEqual({
        resumed: true,
        supported: true
      })
      expect(link.call).toHaveBeenCalledWith('prompt.resume_queue', {
        profile: 'math',
        session_id: 'sess-1'
      })

      link.call.mockRejectedValueOnce(new DashboardError('Method not found', -32601))
      const legacy = await dashboardRpc({
        accountId: 'acc-1',
        op: 'resumeSessionQueue',
        sessionId: 'sess-1'
      })
      expect(legacy).toEqual({
        resumed: false,
        supported: false
      })
    })

    it('strictly uses process.kill (never process.stop) when processId is set, and process.stop only for session-wide stop', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      // 1) Session-wide stop (no processId) calls process.stop directly
      link.call.mockResolvedValueOnce({ killed: 2, delegations: 0 })
      const allStopped = await dashboardRpc({
        accountId: 'acc-1',
        op: 'stopBackgroundProcess',
        sessionId: 'sess-1'
      })
      expect(allStopped).toEqual({
        stopped: true,
        status: 'killed',
        killed: 2,
        delegations: 0
      })
      expect(link.call).toHaveBeenLastCalledWith('process.stop', {
        profile: 'math',
        session_id: 'sess-1'
      })

      // 2) Single processId calls process.kill directly and NEVER calls process.stop
      link.call.mockReset()
      link.call.mockResolvedValueOnce({ status: 'killed', process_id: 'proc-7' })
      const singleKilled = await dashboardRpc({
        accountId: 'acc-1',
        op: 'stopBackgroundProcess',
        sessionId: 'sess-1',
        processId: 'proc-7'
      })
      expect(singleKilled).toEqual({
        stopped: true,
        status: 'killed',
        killed: 1
      })
      expect(link.call).toHaveBeenCalledTimes(1)
      expect(link.call).toHaveBeenCalledWith('process.kill', {
        profile: 'math',
        session_id: 'sess-1',
        process_id: 'proc-7'
      })
      expect(link.call.mock.calls.some(([m]) => m === 'process.stop')).toBe(false)

      // 3) process_not_found from process.kill -> graceful { stopped: false, status: 'not_found' }
      link.call.mockReset()
      link.call.mockRejectedValueOnce(new DashboardError('not found', 404, 'process_not_found'))
      const notFound = await dashboardRpc({
        accountId: 'acc-1',
        op: 'stopBackgroundProcess',
        sessionId: 'sess-1',
        processId: 'proc-missing'
      })
      expect(notFound).toEqual({ stopped: false, status: 'not_found' })
      expect(link.call.mock.calls.some(([m]) => m === 'process.stop')).toBe(false)

      // 4) Unsupported RPC -> 501 process-stop-unsupported (both process.kill and process.stop)
      link.call.mockReset()
      link.call.mockRejectedValueOnce(new DashboardError('Method not found', -32601))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'stopBackgroundProcess',
        sessionId: 'sess-1',
        processId: 'proc-9'
      })).rejects.toMatchObject({ status: 501, code: 'process-stop-unsupported' })
      expect(link.call.mock.calls.some(([m]) => m === 'process.stop')).toBe(false)

      link.call.mockReset()
      link.call.mockRejectedValueOnce(new DashboardError('Method not found', -32601))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'stopBackgroundProcess',
        sessionId: 'sess-1'
      })).rejects.toMatchObject({ status: 501, code: 'process-stop-unsupported' })
    })

    it('passes hold_queue: true on stopRun and falls back without hold_queue on legacy forceInterruptSession', async () => {
      const runLink = createFakeLink()
      runLink.call.mockResolvedValueOnce({ status: 'interrupted', interrupted: true })
      active.set('acc-1', {
        requestId: 'run-hold-1',
        sourceSessionId: 'sess-hold',
        storedSessionId: 'sess-hold',
        runtime: 'rt-hold',
        executionGeneration: 3,
        admissionId: 'adm-hold',
        ready: Promise.resolve(true),
        socket: runLink as unknown as DashboardSocket,
        pending: new Map(),
        approvalQueueIds: new Map(),
        approvalGenerations: new Map(),
        toolDetails: new Map(),
        cancelled: false,
        submitted: true,
        dispatched: true
      })

      await dashboardRpc({
        accountId: 'acc-1',
        op: 'stopRun',
        requestId: 'run-hold-1',
        holdQueue: true
      })

      expect(runLink.call).toHaveBeenCalledWith('session.interrupt', {
        profile: 'math',
        session_id: 'rt-hold',
        execution_generation: 3,
        hold_queue: true
      })

      // Legacy gateway rejecting hold_queue on forceInterruptSession retries cleanly without hold_queue
      const statusLink = createFakeLink()
      statusLink.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        if (method === 'session.active_list') {
          return { sessions: [{ id: 'rt-legacy', session_key: 'sess-legacy', status: 'working', execution_generation: 2 }] }
        }
        if (method === 'session.interrupt') {
          if ('hold_queue' in params) throw new DashboardError('unknown param hold_queue', 4000, 'invalid_params')
          return { status: 'interrupted', interrupted: true }
        }
        throw new Error('unexpected: ' + method)
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(statusLink as unknown as DashboardSocket)

      const forced = await dashboardRpc({
        accountId: 'acc-1',
        op: 'forceInterruptSession',
        botId: 'bot-1',
        sessionId: 'sess-legacy',
        confirmed: true,
        holdQueue: true
      })
      expect(forced).toMatchObject({ stopped: true })
      const interruptCalls = statusLink.call.mock.calls.filter(([m]) => m === 'session.interrupt')
      expect(interruptCalls).toHaveLength(2)
      expect(interruptCalls[0]?.[1]).toMatchObject({ session_id: 'rt-legacy', hold_queue: true })
      expect(interruptCalls[1]?.[1]).not.toHaveProperty('hold_queue')
    })
  })

  describe('4. Live WS events: todo.updated, tool.progress, subagent.*, session.title, session.updated', () => {
    it('consumes live todo, tool progress, subagent, title, cwd, and session.updated events and clears tool summary on complete', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      link.call.mockImplementation(async (method: string) => {
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return {
            session_id: 'rt-live',
            stored_session_id: 'sess-live',
            subscription_id: 'sub-live',
            info: {
              cwd: '/workspace/app',
              title: 'Initial Title',
              queue_held: false
            }
          }
        }
        if (method === 'prompt.submit') {
          setImmediate(() => {
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-live',
                admission_id: 'adm-live',
                type: 'todo.updated',
                payload: {
                  revision: 3,
                  todos: [
                    { id: 't1', content: 'Inspect protocol', status: 'completed' },
                    { id: 't2', content: 'Run tests', status: 'in_progress' }
                  ]
                }
              }
            })
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-live',
                admission_id: 'adm-live',
                type: 'tool.start',
                payload: { tool_id: 'tool-1', name: 'terminal' }
              }
            })
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-live',
                admission_id: 'adm-live',
                type: 'tool.progress',
                payload: { tool_id: 'tool-1', name: 'terminal', message: 'Running vitest', percent: 50 }
              }
            })
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-live',
                admission_id: 'adm-live',
                type: 'tool.complete',
                payload: { tool_id: 'tool-1', name: 'terminal', summary: 'PRIVATE_SUMMARY_SHOULD_NOT_LEAK', duration_ms: 420 }
              }
            })
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-live',
                admission_id: 'adm-live',
                type: 'subagent.start',
                payload: {
                  subagent_id: 'child-1',
                  child_session_id: 'sess-child-1',
                  goal: 'Check UI components',
                  status: 'running',
                  tool_count: 0
                }
              }
            })
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-live',
                admission_id: 'adm-live',
                type: 'subagent.tool',
                payload: {
                  subagent_id: 'child-1',
                  tool_name: 'read_file',
                  tool_count: 2
                }
              }
            })
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-live',
                admission_id: 'adm-live',
                type: 'session.title',
                payload: { title: 'Aligned Gateway Chat' }
              }
            })
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-live',
                admission_id: 'adm-live',
                type: 'session.updated',
                payload: { operation: 'workspace', cwd: '/workspace/new-dir' }
              }
            })
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-live',
                admission_id: 'adm-live',
                type: 'message.complete',
                payload: { status: 'complete', text: 'All good.' }
              }
            })
          })
          return { status: 'started', admission_id: 'adm-live', execution_generation: 1 }
        }
        throw new Error('unexpected method: ' + method)
      })

      const streamFrames: Array<Record<string, unknown>> = []
      const detailsUpdates: HermesSessionDetails[] = []
      const activityUpdates: Array<{ code: string; subagents?: number; subagentList?: HermesSubagentView[] }> = []

      const res = await sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-live',
        text: 'check live events'
      }, {
        onDelta: (frame) => streamFrames.push(frame as unknown as Record<string, unknown>),
        onSessionDetails: (_sessionId, details) => detailsUpdates.push(details),
        onActivity: (activity) => activityUpdates.push(activity)
      })

      expect(res.text).toBe('All good.')

      // Tool progress appeared during running tool, and summary was cleared on tool.complete (no private leak)
      const toolSummaries = streamFrames
        .flatMap(f => ((f.tools as Array<{ summary?: string; status?: string }>) ?? []))
      expect(toolSummaries.some(t => t.status === 'running' && t.summary === 'Running vitest · 50%')).toBe(true)
      expect(JSON.stringify(streamFrames)).not.toContain('PRIVATE_SUMMARY_SHOULD_NOT_LEAK')
      const completedTools = toolSummaries.filter(t => t.status === 'completed')
      expect(completedTools.length).toBeGreaterThan(0)
      expect(completedTools.every(t => t.summary === undefined)).toBe(true)

      // Immediate subagent.* emission without waiting for 2s subagent.list poll
      expect(link.call.mock.calls.some(([m]) => m === 'subagent.list')).toBe(false)
      const subagentUpdates = activityUpdates.filter(a => Array.isArray(a.subagentList) && a.subagentList.length > 0)
      expect(subagentUpdates.length).toBeGreaterThanOrEqual(2)
      expect(subagentUpdates.at(-1)?.subagentList?.[0]).toMatchObject({
        subagentId: 'child-1',
        childSessionId: 'sess-child-1',
        goal: 'Check UI components',
        toolCount: 2,
        lastTool: 'read_file'
      })

      // Session details emitted incremental patches for initial info, todo.updated, session.title, and session.updated
      expect(detailsUpdates.some(d => d.cwd === '/workspace/app' && d.title === 'Initial Title')).toBe(true)
      const mergedDetails = detailsUpdates.reduce<HermesSessionDetails>((acc, patch) => ({ ...acc, ...patch }), {})
      expect(mergedDetails.title).toBe('Aligned Gateway Chat')
      expect(mergedDetails.cwd).toBe('/workspace/new-dir')
      expect(mergedDetails.todoRevision).toBe(3)
      expect(mergedDetails.todos).toEqual([
        { id: 't1', content: 'Inspect protocol', status: 'completed' },
        { id: 't2', content: 'Run tests', status: 'in_progress' }
      ])
      expect(mergedDetails.sessionUpdated).toMatchObject({ operation: 'workspace', cwd: '/workspace/new-dir' })
    })

    it('drops session.title / session.updated / request.cancel frames when top-level params.session_id is omitted but payload.session_id belongs to another session', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      link.call.mockImplementation(async (method: string) => {
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return {
            session_id: 'rt-own',
            stored_session_id: 'sess-own',
            subscription_id: 'sub-own',
            info: { cwd: '/workspace/own', title: 'Own Title' }
          }
        }
        if (method === 'prompt.submit') {
          setImmediate(() => {
            // Foreign session.title with omitted top-level params.session_id -> MUST be blocked
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                type: 'session.title',
                payload: { session_id: 'sess-foreign', title: 'Foreign Title Hijack' }
              }
            })
            // Foreign session.updated with omitted top-level params.session_id -> MUST be blocked
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                type: 'session.updated',
                payload: { session_id: 'sess-foreign', operation: 'workspace', cwd: '/workspace/foreign' }
              }
            })
            // Matching payload.session_id (storedSessionId) with omitted top-level params.session_id -> allowed
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                type: 'session.title',
                payload: { session_id: 'sess-own', title: 'Legit Own Title' }
              }
            })
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-own',
                admission_id: 'adm-own',
                type: 'message.complete',
                payload: { status: 'complete', text: 'Done.' }
              }
            })
          })
          return { status: 'started', admission_id: 'adm-own', execution_generation: 1 }
        }
        throw new Error('unexpected method: ' + method)
      })

      const detailsUpdates: HermesSessionDetails[] = []
      const res = await sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-own',
        text: 'hello'
      }, {
        onDelta: () => {},
        onSessionDetails: (_sessionId, details) => detailsUpdates.push(details)
      })

      expect(res.text).toBe('Done.')
      expect(detailsUpdates.some(d => d.title === 'Foreign Title Hijack')).toBe(false)
      expect(detailsUpdates.some(d => d.cwd === '/workspace/foreign')).toBe(false)
      expect(detailsUpdates.some(d => d.title === 'Legit Own Title')).toBe(true)
    })
  })

  describe('5. Cursor pagination (before_cursor) & dead IPC sessionAccountUsage removal', () => {
    it('sends before_cursor without offset, returns nextCursor, and falls back to offset on HTTP 400', async () => {
      // 1) Initial latest page returns next_cursor
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        messages: [{ id: 20, role: 'user', content: 'latest' }],
        pagination: { has_more: true, next_cursor: 'cur_20' }
      }))

      const first = await dashboardRpc({
        accountId: 'acc-1',
        op: 'getSessionMessages',
        sessionId: 'sess-cur',
        offset: 0
      }) as { messages: Array<{ id: string }>; nextOffset: number | null; nextCursor?: string | null }

      expect(first.nextOffset).toBe(1)
      expect(first.nextCursor).toBe('cur_20')

      // 2) Next page sends before_cursor and omits offset
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        messages: [{ id: 10, role: 'user', content: 'earlier' }],
        pagination: { has_more: true, next_cursor: 'cur_10' }
      }))

      const second = await dashboardRpc({
        accountId: 'acc-1',
        op: 'getSessionMessages',
        sessionId: 'sess-cur',
        offset: 50,
        beforeCursor: 'cur_20'
      }) as { messages: Array<{ id: string }>; nextOffset: number | null; nextCursor?: string | null }

      expect(second.messages).toHaveLength(1)
      expect(second.nextCursor).toBe('cur_10')
      const cursorUrl = new URL(state.fetchImpl.mock.calls[1]?.[0] as string)
      expect(cursorUrl.searchParams.get('before_cursor')).toBe('cur_20')
      expect(cursorUrl.searchParams.has('offset')).toBe(false)

      // 3) Legacy gateway rejects before_cursor with HTTP 400 -> retries with offset
      state.fetchImpl
        .mockResolvedValueOnce(Response.json({ detail: 'unsupported parameter before_cursor' }, { status: 400 }))
        .mockResolvedValueOnce(Response.json({
          messages: [{ id: 5, role: 'user', content: 'legacy page' }]
        }))

      const fallback = await dashboardRpc({
        accountId: 'acc-1',
        op: 'getSessionMessages',
        sessionId: 'sess-cur',
        offset: 100,
        beforeCursor: 'cur_10'
      }) as { messages: Array<{ id: string }>; nextOffset: number | null; nextCursor?: string | null }

      expect(fallback.messages).toHaveLength(1)
      expect(fallback.nextOffset).toBeNull()
      expect(fallback.nextCursor).toBeUndefined()
      expect(fallback).toMatchObject({ cursorFallback: true })
      expect(second).not.toHaveProperty('cursorFallback')
      const retryUrl = new URL(state.fetchImpl.mock.calls[3]?.[0] as string)
      expect(retryUrl.searchParams.has('before_cursor')).toBe(false)
      expect(retryUrl.searchParams.get('offset')).toBe('100')
    })

    it('cleanly ignores removed dead IPC op sessionAccountUsage without calling fetch or ws', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
      const res = await dashboardRpc({
        accountId: 'acc-1',
        op: 'sessionAccountUsage',
        sessionId: 'sess-1'
      } as unknown as Parameters<typeof dashboardRpc>[0])
      expect(res).toBeUndefined()
      expect(state.fetchImpl).not.toHaveBeenCalled()
      expect(link.call).not.toHaveBeenCalled()
    })

    it('validates new RPC inputs and preserves holdQueue in validateHermesRpcInput', () => {
      expect(() => validateHermesRpcInput({
        accountId: 'acc-1',
        op: 'rewindSession',
        sessionId: 'sess-1',
        targetMessageId: 0
      })).toThrow()

      expect(() => validateHermesRpcInput({
        accountId: 'acc-1',
        op: 'setSessionWorkspace',
        sessionId: 'sess-1',
        cwd: '   '
      })).toThrow()

      expect(() => validateHermesRpcInput({
        accountId: 'acc-1',
        op: 'replaceQueuedPrompt',
        sessionId: 'sess-1',
        admissionId: 'adm-1',
        text: '   '
      })).toThrow()

      const validatedForce = validateHermesRpcInput({
        accountId: 'acc-1',
        op: 'forceInterruptSession',
        botId: 'bot-1',
        sessionId: 'sess-1',
        confirmed: true,
        holdQueue: true
      }) as Record<string, unknown>
      expect(validatedForce.holdQueue).toBe(true)
    })

    it('caps getSessionMessagesAround limit to 120 to align with gateway le=120', async () => {
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        session_id: 'sess-1',
        profile: 'math',
        messages: [],
        pagination: { row_id: 42, limit: 120, returned: 0, order: 'oldest', offset: 0, total: 0, has_older: false, has_newer: false }
      }))

      const res = await dashboardRpc({
        accountId: 'acc-1',
        op: 'getSessionMessagesAround',
        sessionId: 'sess-1',
        rowId: 42,
        limit: 500
      })

      const [url] = state.fetchImpl.mock.calls[0] as [string]
      expect(new URL(url).searchParams.get('limit')).toBe('120')
      expect(res).toMatchObject({ supported: true, pagination: { limit: 120 } })
    })
  })
})
