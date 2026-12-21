import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesModelCatalog, HermesSessionDetails } from '@shared/ipc'

const state = vi.hoisted(() => ({
  baseUrl: 'http://127.0.0.1:0',
  accountRevision: Symbol('acc-rev-1'),
  ownerRevision: Symbol('owner-rev-1'),
  owner: 'owner-1',
  profile: 'math',
  fetchImpl: vi.fn<(input: unknown, init?: RequestInit) => Promise<Response>>()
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
  credentialOwner: (id: string) => (id === 'other-acc' ? 'other-owner' : state.owner),
  getHermesAccountRevision: (id: string) => {
    if (id === state.owner) return state.ownerRevision
    return state.accountRevision
  },
  getHermesAccountMetadata: (id: string) => ({
    accountId: id,
    baseUrl: state.baseUrl,
    authMode: 'dashboard' as const,
    dashboardGroup: state.owner,
    dashboardProfile: state.profile,
    hasApiKey: false,
    updatedAtMs: 1
  }),
  listHermesAccountRecords: () => [
    {
      accountId: 'acc-1',
      baseUrl: state.baseUrl,
      authMode: 'dashboard' as const,
      dashboardGroup: state.owner,
      dashboardProfile: state.profile,
      dashboardSignedIn: true,
      hasApiKey: false,
      updatedAtMs: 1
    },
    {
      accountId: 'acc-sibling',
      baseUrl: state.baseUrl,
      authMode: 'dashboard' as const,
      dashboardGroup: state.owner,
      dashboardProfile: 'default',
      dashboardSignedIn: true,
      hasApiKey: false,
      updatedAtMs: 1
    }
  ],
  getDashboardCredential: () => ({ provider: 'password', refreshToken: 'refresh-1', profile: state.profile }),
  getDashboardCredentialAsync: async () => ({ provider: 'password', refreshToken: 'refresh-1', profile: state.profile }),
  rotateDashboardCredential: async () => {},
  bindDashboardProfiles: async () => new Map(),
  boundDashboardNames: () => [],
  updateDashboardProfileBinding: async () => {}
}))

import { DashboardError, DashboardSocket, dashboardWrite, type JsonRecord } from './hermesDashboard'
import { dashboardRpc, sendDashboardMessage } from './hermesDashboardAccount'
import { handleDashboardAdminRpc, type DashboardAdminContext } from './hermesDashboardAdmin'
import {
  clearDashboardState,
  modelCatalogs,
  readSessionBackgroundProcesses,
  setDashboardAccess,
  withMountedStatusSession
} from './hermesDashboardCore'
import { upsertModelAliasInRawYaml } from './hermesDashboardProviders'

type FakeLink = {
  isOpen: boolean
  call: ReturnType<typeof vi.fn>
  reply: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  onFrame: (fn: (frame: JsonRecord) => void) => () => void
  onClose: (fn: () => void) => () => void
  emitFrame: (frame: JsonRecord) => void
  emitClose: () => void
}

function createFakeLink(): FakeLink {
  const frameListeners = new Set<(frame: JsonRecord) => void>()
  const closeListeners = new Set<() => void>()
  const link: FakeLink = {
    isOpen: true,
    call: vi.fn(),
    reply: vi.fn(),
    close: vi.fn(() => {
      if (!link.isOpen) return
      link.isOpen = false
      for (const fn of [...closeListeners]) fn()
    }),
    onFrame: (fn) => {
      frameListeners.add(fn)
      return () => { frameListeners.delete(fn) }
    },
    onClose: (fn) => {
      closeListeners.add(fn)
      return () => { closeListeners.delete(fn) }
    },
    emitFrame: (frame) => {
      for (const fn of [...frameListeners]) fn(frame)
    },
    emitClose: () => {
      link.isOpen = false
      for (const fn of [...closeListeners]) fn()
    }
  }
  return link
}

function seedModelCatalogCaches(): void {
  const dummyCatalog: Promise<HermesModelCatalog> = Promise.resolve({ options: [] })
  modelCatalogs.set('acc-1', { owner: state.owner, current: () => true, expiresAt: Date.now() + 60_000, work: dummyCatalog })
  modelCatalogs.set('acc-sibling', { owner: state.owner, current: () => true, expiresAt: Date.now() + 60_000, work: dummyCatalog })
  modelCatalogs.set('other-acc', { owner: 'other-owner', current: () => true, expiresAt: Date.now() + 60_000, work: dummyCatalog })
}

type RouteHandler = (req: {
  method: string
  pathname: string
  searchParams: URLSearchParams
  bodyJson: unknown
  res: ServerResponse
}) => Promise<void> | void

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

describe('Post-v1 correctness & subscription cleanup (Track A)', () => {
  let server: ReturnType<typeof createServer>
  let routeHandler: RouteHandler
  let recordedHttp: Array<{ method: string; pathname: string; bodyJson: unknown }>

  const makeAdminCtx = (): DashboardAdminContext => ({
    profile: () => state.profile,
    profileQuery: () => `profile=${state.profile}`,
    onDashboard: async (_accountId, op) => op(state.baseUrl, 'tok-post-v1'),
    writeProfile: async (_accountId, path, method, body) =>
      dashboardWrite(state.baseUrl, 'tok-post-v1', `${path}?profile=${state.profile}`, method, { ...body, profile: state.profile }),
    shortId: (sid) => sid,
    isEditableChannel: () => true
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
      recordedHttp.push({ method: req.method || 'GET', pathname: url.pathname, bodyJson })
      await routeHandler({
        method: req.method || 'GET',
        pathname: url.pathname,
        searchParams: url.searchParams,
        bodyJson,
        res
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('failed to bind mock server')
    state.baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  beforeEach(() => {
    vi.restoreAllMocks()
    state.accountRevision = Symbol('acc-rev-fresh')
    state.ownerRevision = Symbol('owner-rev-fresh')
    state.owner = 'owner-1'
    state.profile = 'math'
    recordedHttp = []
    routeHandler = ({ res }) => sendJson(res, 404, { detail: 'unhandled' })
    clearDashboardState('*')
    setDashboardAccess('acc-1', { token: 'tok-post-v1', expiresAt: Date.now() + 300_000 })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearDashboardState('*')
  })

  describe('1. Shared withMountedStatusSession & statusSocket session.detach cleanup', () => {
    it('detaches on success, detaches & preserves original error on failure (even when detach rejects), and skips detach without subscription_id', async () => {
      const link = createFakeLink()
      const scope = { profile: 'math' }

      // Success path with subscription_id
      link.call
        .mockResolvedValueOnce({ session_id: 'rt-1', subscription_id: 'sub-1' })
        .mockResolvedValueOnce({ detached: true })
      const ok = await withMountedStatusSession(
        link as unknown as DashboardSocket,
        scope,
        'sess-1',
        async mounted => `got:${String(mounted.session_id)}`,
        { defer_history: true },
        8_000
      )
      expect(ok).toBe('got:rt-1')
      expect(link.call).toHaveBeenNthCalledWith(1, 'session.resume', {
        profile: 'math',
        session_id: 'sess-1',
        omit_messages: true,
        defer_history: true
      }, 8_000)
      expect(link.call).toHaveBeenNthCalledWith(2, 'session.detach', {
        profile: 'math',
        session_id: 'rt-1',
        subscription_id: 'sub-1'
      }, 4_000)

      // Error path: fn throws AND detach rejects -> original error wins
      link.call.mockReset()
      link.call
        .mockResolvedValueOnce({ session_id: 'rt-2', subscription_id: 'sub-2' })
        .mockRejectedValueOnce(new DashboardError('detach failed', 500))
      await expect(
        withMountedStatusSession(
          link as unknown as DashboardSocket,
          scope,
          'sess-2',
          async () => { throw new DashboardError('primary boom', 409, 'primary') }
        )
      ).rejects.toMatchObject({ message: 'primary boom', status: 409, code: 'primary' })
      expect(link.call).toHaveBeenCalledWith('session.detach', {
        profile: 'math',
        session_id: 'rt-2',
        subscription_id: 'sub-2'
      }, 4_000)

      // No subscription_id -> no detach
      link.call.mockReset()
      link.call.mockResolvedValueOnce({ session_id: 'rt-3' })
      await withMountedStatusSession(link as unknown as DashboardSocket, scope, 'sess-3', async () => 'done')
      expect(link.call.mock.calls.map(([m]) => m)).toEqual(['session.resume'])
    })

    it('detaches in branchStoredSession, rewindSession, and setSessionWorkspace readFence fallback (success and login-change error)', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
      // Return 404 on mutation-snapshot so all three fall back to session.resume
      routeHandler = ({ res }) => sendJson(res, 404, { detail: 'not found' })

      // 1) branchStoredSession success -> session.resume -> session.detach -> session.mutate
      link.call.mockImplementation(async (method: string) => {
        if (method === 'session.resume') return { session_id: 'rt-b', subscription_id: 'sub-b', revision: 2, execution_generation: 1 }
        if (method === 'session.detach') return { detached: true }
        if (method === 'session.mutate') return { branched_session_id: 'sess-child', stored_session_id: 'sess-child' }
        return {}
      })
      await dashboardRpc({ accountId: 'acc-1', op: 'branchStoredSession', parentSessionId: 'sess-1' })
      expect(link.call.mock.calls.map(([m]) => m)).toEqual(['session.resume', 'session.detach', 'session.mutate'])

      // 2) rewindSession success -> session.resume -> session.detach -> session.mutate
      link.call.mockClear()
      link.call.mockImplementation(async (method: string) => {
        if (method === 'session.resume') return { session_id: 'rt-r', subscription_id: 'sub-r', revision: 3, execution_generation: 1 }
        if (method === 'session.detach') return { detached: true }
        if (method === 'session.mutate') return { session_id: 'sess-1', rewound_count: 1, revision: 4, execution_generation: 1 }
        return {}
      })
      await dashboardRpc({ accountId: 'acc-1', op: 'rewindSession', sessionId: 'sess-1', targetMessageId: 5 })
      expect(link.call.mock.calls.map(([m]) => m)).toEqual(['session.resume', 'session.detach', 'session.mutate'])

      // 3) setSessionWorkspace login revision change inside readFence -> STILL calls session.detach
      link.call.mockClear()
      link.call.mockImplementation(async (method: string) => {
        if (method === 'session.resume') {
          state.accountRevision = Symbol('rev-changed-mid-workspace')
          return { session_id: 'rt-w', subscription_id: 'sub-w', revision: 4, execution_generation: 1 }
        }
        if (method === 'session.detach') return { detached: true }
        return {}
      })
      await expect(
        dashboardRpc({ accountId: 'acc-1', op: 'setSessionWorkspace', sessionId: 'sess-1', cwd: '/tmp/ws' })
      ).rejects.toMatchObject({ status: 409 })
      expect(link.call.mock.calls.map(([m]) => m)).toEqual(['session.resume', 'session.detach'])
    })

    it('detaches in withExternalTurn, forceInterruptSession, stopBackgroundProcess not_found fallback, getSessionSubagents, and readSessionBackgroundProcesses', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      // 1) withExternalTurn (steerMessage externalTurn)
      link.call.mockImplementation(async (method: string) => {
        if (method === 'session.active_list') return { sessions: [{ id: 'rt-ext', session_key: 'sess-ext', status: 'working', execution_generation: 5 }] }
        if (method === 'session.resume') return { session_id: 'rt-ext', stored_session_id: 'sess-ext', subscription_id: 'sub-ext', running: true, execution_generation: 5, authority_epoch: 1 }
        if (method === 'session.redirect') return { status: 'redirected', execution_generation: 5, authority_epoch: 1, text: 'hello' }
        if (method === 'session.detach') return { detached: true }
        return {}
      })
      await expect(dashboardRpc({
        accountId: 'acc-1', op: 'steerMessage', botId: 'bot-1', sessionId: 'sess-ext', text: 'hello', externalTurn: true
      })).resolves.toEqual({ redirected: true })
      expect(link.call.mock.calls.map(([m]) => m)).toEqual([
        'session.active_list', 'session.resume', 'session.redirect', 'session.detach'
      ])

      // 2) forceInterruptSession fetchResumeGeneration
      link.call.mockClear()
      link.call.mockImplementation(async (method: string) => {
        if (method === 'session.active_list') return { sessions: [{ id: 'rt-fi', session_key: 'sess-fi', status: 'working' }] }
        if (method === 'session.resume') return { session_id: 'rt-fi', subscription_id: 'sub-fi', running: true, execution_generation: 7 }
        if (method === 'session.interrupt') return { stopped: true }
        if (method === 'session.detach') return { detached: true }
        return {}
      })
      await expect(dashboardRpc({
        accountId: 'acc-1', op: 'forceInterruptSession', sessionId: 'sess-fi', confirmed: true
      })).resolves.toMatchObject({ stopped: true })
      expect(link.call.mock.calls.map(([m]) => m)).toEqual([
        'session.active_list', 'session.resume', 'session.detach', 'session.interrupt'
      ])

      // 3) stopBackgroundProcess not_found fallback (and error path)
      link.call.mockClear()
      let killAttempts = 0
      link.call.mockImplementation(async (method: string, params: JsonRecord) => {
        if (method === 'process.kill') {
          killAttempts += 1
          if (killAttempts === 1) throw new DashboardError('not found', 4001, 'not_found')
          expect(params.session_id).toBe('rt-bg')
          return { status: 'killed' }
        }
        if (method === 'session.resume') return { session_id: 'rt-bg', subscription_id: 'sub-bg' }
        if (method === 'session.detach') return { detached: true }
        return {}
      })
      await expect(dashboardRpc({
        accountId: 'acc-1', op: 'stopBackgroundProcess', sessionId: 'sess-bg', processId: 'proc-1'
      })).resolves.toMatchObject({ stopped: true, status: 'killed' })
      expect(link.call.mock.calls.map(([m]) => m)).toEqual([
        'process.kill', 'session.resume', 'process.kill', 'session.detach'
      ])

      // 4) getSessionSubagents (success AND mismatch error)
      link.call.mockClear()
      link.call.mockImplementation(async (method: string) => {
        if (method === 'session.resume') return { session_id: 'rt-sub', stored_session_id: 'sess-sub', subscription_id: 'sub-sub' }
        if (method === 'subagent.list') return { subagents: [] }
        if (method === 'session.detach') return { detached: true }
        return {}
      })
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'getSessionSubagents', sessionId: 'sess-sub' })).resolves.toEqual([])
      expect(link.call.mock.calls.map(([m]) => m)).toEqual(['session.resume', 'subagent.list', 'session.detach'])

      link.call.mockClear()
      link.call.mockImplementation(async (method: string) => {
        if (method === 'session.resume') return { session_id: 'rt-wrong', stored_session_id: 'other-sess', subscription_id: 'sub-wrong' }
        if (method === 'session.detach') return { detached: true }
        return {}
      })
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'getSessionSubagents', sessionId: 'sess-sub' })).rejects.toThrow('无法核对子代理所属会话')
      expect(link.call.mock.calls.map(([m]) => m)).toEqual(['session.resume', 'session.detach'])

      // 5) readSessionBackgroundProcesses legacy fallback (subagent.roster -32601)
      link.call.mockClear()
      link.call.mockImplementation(async (method: string) => {
        if (method === 'subagent.roster') throw new DashboardError('unsupported', -32601)
        if (method === 'session.resume') return { session_id: 'rt-proc', stored_session_id: 'sess-proc', subscription_id: 'sub-proc' }
        if (method === 'process.list') return { processes: [{ status: 'running' }, { status: 'exited' }] }
        if (method === 'session.detach') return { detached: true }
        return {}
      })
      await expect(readSessionBackgroundProcesses('acc-1', 'sess-proc')).resolves.toBe(1)
      expect(link.call.mock.calls.map(([m]) => m)).toEqual(['subagent.roster', 'session.resume', 'process.list', 'session.detach'])
    })

    it('detaches in decideDashboardClarify srq-* recovery even when !isCurrent() throws 409', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      link.call.mockImplementation(async (method: string) => {
        if (method === 'request.answer') return { status: 'expired' }
        if (method === 'session.resume') {
          // Mutate ownerRevision mid-flight so !isCurrent() fails immediately after session.resume
          state.ownerRevision = Symbol('owner-changed-mid-clarify')
          return {
            session_id: 'rt-clr',
            stored_session_id: 'sess-clr',
            subscription_id: 'sub-clr-leaked',
            open_requests: [{ id: 'srq-42', method: 'clarify', params: { session_id: 'rt-clr' } }]
          }
        }
        if (method === 'session.detach') return { detached: true }
        throw new Error(`unexpected method ${method}`)
      })

      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'decideClarify',
        clarifyId: 'srq-42',
        sessionId: 'sess-clr',
        outcome: 'submitted',
        answers: { q1: 'yes' }
      })).rejects.toMatchObject({ status: 409, message: 'Hermes 登录已更改，请刷新' })

      expect(link.reply).not.toHaveBeenCalled()
      expect(link.call).toHaveBeenCalledWith('session.detach', {
        profile: 'math',
        session_id: 'rt-clr',
        subscription_id: 'sub-clr-leaked'
      }, 4_000)
    })
  })

  describe('2. resumeSessionQueue runtime resolution on not_found', () => {
    it('resolves runtime session_id via withMountedStatusSession(defer_history: true) when prompt.resume_queue returns not_found, retries, and detaches', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      let attempts = 0
      link.call.mockImplementation(async (method: string, params: JsonRecord) => {
        if (method === 'prompt.resume_queue') {
          attempts += 1
          if (attempts === 1) {
            expect(params.session_id).toBe('sess-held')
            throw new DashboardError('Session not found', 4001, 'not_found')
          }
          expect(params.session_id).toBe('rt-held-99')
          return { status: 'resumed' }
        }
        if (method === 'session.resume') {
          expect(params).toEqual({ profile: 'math', session_id: 'sess-held', omit_messages: true, defer_history: true })
          return { session_id: 'rt-held-99', stored_session_id: 'sess-held', subscription_id: 'sub-held-99' }
        }
        if (method === 'session.detach') return { detached: true }
        throw new Error(`unexpected ${method}`)
      })

      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'resumeSessionQueue',
        sessionId: 'sess-held'
      })).resolves.toEqual({ resumed: true, supported: true })

      expect(link.call.mock.calls.map(([m]) => m)).toEqual([
        'prompt.resume_queue',
        'session.resume',
        'prompt.resume_queue',
        'session.detach'
      ])
      expect(link.call).toHaveBeenNthCalledWith(4, 'session.detach', {
        profile: 'math',
        session_id: 'rt-held-99',
        subscription_id: 'sub-held-99'
      }, 4_000)
    })

    it('also resolves runtime when not_found carries status 404, returns unsupported only for explicit unsupported errors, and rethrows real errors', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      // 404 with code 'not_found' -> should resolve runtime and retry (NOT silently mark unsupported)
      let calls = 0
      link.call.mockImplementation(async (method: string) => {
        if (method === 'prompt.resume_queue') {
          calls += 1
          if (calls === 1) throw new DashboardError('not found', 404, 'not_found')
          return { status: 'resumed' }
        }
        if (method === 'session.resume') return { session_id: 'rt-404', subscription_id: 'sub-404' }
        if (method === 'session.detach') return { detached: true }
        return {}
      })
      await expect(dashboardRpc({
        accountId: 'acc-1', op: 'resumeSessionQueue', sessionId: 'sess-404'
      })).resolves.toEqual({ resumed: true, supported: true })
      expect(link.call).toHaveBeenCalledWith('session.detach', {
        profile: 'math', session_id: 'rt-404', subscription_id: 'sub-404'
      }, 4_000)

      // Explicit unsupported errors (-32601, 404 without not_found, 405, 501, code 'unsupported')
      for (const err of [
        new DashboardError('Method not found', -32601),
        new DashboardError('Not found', 404),
        new DashboardError('Method not allowed', 405),
        new DashboardError('Not implemented', 501),
        new DashboardError('Unsupported', 400, 'unsupported')
      ]) {
        link.call.mockReset()
        link.call.mockRejectedValueOnce(err)
        await expect(dashboardRpc({
          accountId: 'acc-1', op: 'resumeSessionQueue', sessionId: 'sess-unsup'
        })).resolves.toEqual({ resumed: false, supported: false })
        expect(link.call.mock.calls.map(([m]) => m)).toEqual(['prompt.resume_queue'])
      }

      // Real 500 error propagates (does NOT pretend unsupported)
      link.call.mockReset()
      link.call.mockRejectedValueOnce(new DashboardError('Internal error', 500))
      await expect(dashboardRpc({
        accountId: 'acc-1', op: 'resumeSessionQueue', sessionId: 'sess-err'
      })).rejects.toMatchObject({ status: 500, message: 'Internal error' })

      // 404 with profile_not_found (or any non-empty code other than unsupported/unsupported_control) propagates
      link.call.mockReset()
      link.call.mockRejectedValueOnce(new DashboardError('Profile not found', 404, 'profile_not_found'))
      await expect(dashboardRpc({
        accountId: 'acc-1', op: 'resumeSessionQueue', sessionId: 'sess-missing-profile'
      })).rejects.toMatchObject({ status: 404, code: 'profile_not_found', message: 'Profile not found' })
    })
  })

  describe('3. Empty todo_state.todos: [] clears stale todos on session.resume and todo.updated', () => {
    it('pushes todos: [] to onSessionDetails when session.resume returns todo_state: { todos: [], revision } and on todo.updated []', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
      const detailsHistory: Array<{ sessionId: string; details: HermesSessionDetails }> = []

      link.call.mockImplementation(async (method: string) => {
        if (method === 'client.capabilities') return { server_requests: [] }
        if (method === 'session.resume') {
          return {
            session_id: 'rt-todo',
            stored_session_id: 'sess-todo',
            subscription_id: 'sub-todo',
            info: {},
            todo_state: { todos: [], revision: 4 }
          }
        }
        if (method === 'prompt.submit') {
          queueMicrotask(() => {
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-todo',
                admission_id: 'adm-todo',
                type: 'todo.updated',
                payload: { todos: [{ id: 't1', content: 'step 1', status: 'in_progress' }], revision: 5 }
              }
            })
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-todo',
                admission_id: 'adm-todo',
                type: 'todo.updated',
                payload: { todos: [], revision: 6 }
              }
            })
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                session_id: 'rt-todo',
                admission_id: 'adm-todo',
                type: 'message.complete',
                payload: { text: 'done' }
              }
            })
          })
          return { status: 'started', admission_id: 'adm-todo', execution_generation: 1 }
        }
        return {}
      })

      await sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        botId: 'bot-1',
        sessionId: 'sess-todo',
        text: 'check todos',
        requestId: 'req-todo'
      }, {
        onDelta: () => {},
        onSessionDetails: (sessionId, details) => { detailsHistory.push({ sessionId, details }) }
      })

      const todoPatches = detailsHistory.filter(entry => entry.details.todos !== undefined)
      expect(todoPatches).toEqual([
        { sessionId: 'sess-todo', details: { todos: [], todoRevision: 4 } },
        { sessionId: 'sess-todo', details: { todos: [{ id: 't1', content: 'step 1', status: 'in_progress' }], todoRevision: 5 } },
        { sessionId: 'sess-todo', details: { todos: [], todoRevision: 6 } }
      ])
    })

    it('does not emit todos when session.resume omits todo_state.todos', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
      const detailsHistory: HermesSessionDetails[] = []

      link.call.mockImplementation(async (method: string) => {
        if (method === 'client.capabilities') return { server_requests: [] }
        if (method === 'session.resume') {
          return { session_id: 'rt-notodo', stored_session_id: 'sess-notodo', subscription_id: 'sub-nt', info: {} }
        }
        if (method === 'prompt.submit') {
          queueMicrotask(() => {
            link.emitFrame({
              jsonrpc: '2.0',
              method: 'event',
              params: { session_id: 'rt-notodo', admission_id: 'adm-nt', type: 'message.complete', payload: { text: 'ok' } }
            })
          })
          return { status: 'started', admission_id: 'adm-nt', execution_generation: 1 }
        }
        return {}
      })

      await sendDashboardMessage({
        accountId: 'acc-1', op: 'sendMessage', botId: 'bot-1', sessionId: 'sess-notodo', text: 'hi', requestId: 'req-nt'
      }, {
        onDelta: () => {},
        onSessionDetails: (_sid, details) => { detailsHistory.push(details) }
      })

      expect(detailsHistory.some(d => 'todos' in d)).toBe(false)
    })
  })

  describe('4. Model aliases YAML preservation, revision fencing, write lock serialization, and modelCatalogs invalidation', () => {
    it('preserves unmanaged YAML keys (context_length, api_mode, reasoning_effort, nested blocks) and comments on edit, rename, and migration', () => {
      const rawYaml = [
        '# Global header',
        'model:',
        '  default: claude-sonnet-4',
        '  aliases:',
        '    migrated:',
        '      # Old alias comment',
        '      model: gpt-4o-mini',
        '      context_length: 64000',
        '      reasoning_effort: medium',
        '',
        'model_aliases:',
        '  opus:',
        '    # Keep this team note',
        '    model: claude-opus-4-6',
        '    provider: anthropic',
        '    context_length: 200000',
        '    api_mode: responses',
        '    reasoning_effort: high',
        '    # Extra headers comment',
        '    extra_headers:',
        '      X-Team: research',
        '    base_url: "https://api.example/v1"',
        '    api_key: "sk-keep"',
        '    key_env: OLD_ENV',
        '',
        'timezone: Asia/Shanghai'
      ].join('\n')

      // In-place update preserves unmanaged keys & comments while updating model/base_url and removing provider/key_env
      const edited = upsertModelAliasInRawYaml(rawYaml, {
        alias: 'opus',
        previousAlias: 'opus',
        source: 'model_aliases',
        model: 'claude-opus-4-7',
        baseUrl: 'https://api.example/v2'
      })
      expect(edited).toContain('    # Keep this team note')
      expect(edited).toContain('    model: "claude-opus-4-7"')
      expect(edited).toContain('    context_length: 200000')
      expect(edited).toContain('    api_mode: responses')
      expect(edited).toContain('    reasoning_effort: high')
      expect(edited).toContain('    # Extra headers comment')
      expect(edited).toContain('    extra_headers:\n      X-Team: research')
      expect(edited).toContain('    base_url: "https://api.example/v2"')
      expect(edited).toContain('    api_key: "sk-keep"')
      expect(edited).not.toContain('provider: anthropic')
      expect(edited).not.toContain('OLD_ENV')

      // Renaming alias also carries unmanaged keys & comments across
      const renamed = upsertModelAliasInRawYaml(edited, {
        alias: 'opus-prod',
        previousAlias: 'opus',
        source: 'model_aliases',
        model: 'claude-opus-4-7',
        baseUrl: 'https://api.example/v2',
        keyEnv: 'NEW_ENV'
      })
      expect(renamed).toContain('  opus-prod:')
      expect(renamed).not.toContain('  opus:\n')
      expect(renamed).toContain('    # Keep this team note')
      expect(renamed).toContain('    context_length: 200000')
      expect(renamed).toContain('    api_mode: responses')
      expect(renamed).toContain('    reasoning_effort: high')
      expect(renamed).toContain('    extra_headers:\n      X-Team: research')
      expect(renamed).toContain('    key_env: "NEW_ENV"')

      // Migrating mapping entry from model.aliases preserves unmanaged fields with re-aligned indent
      const migrated = upsertModelAliasInRawYaml(rawYaml, {
        alias: 'migrated',
        previousAlias: 'migrated',
        source: 'model.aliases',
        model: 'gpt-4.1-mini',
        provider: 'openai'
      })
      expect(migrated).toContain('    # Old alias comment')
      expect(migrated).toContain('    context_length: 64000')
      expect(migrated).toContain('    reasoning_effort: medium')
      expect(migrated).toContain('    model: "gpt-4.1-mini"')
      expect(migrated).toContain('    provider: "openai"')
    })

    it('aborts with 409 before PUT /api/config/raw when accountRevision or ownerRevision changes during updateModelAlias / deleteModelAlias', async () => {
      const ctx = makeAdminCtx()
      const baseYaml = 'model_aliases:\n  fast:\n    model: gpt-4o-mini\n'

      // 1) accountRevision changes during GET /api/config/raw in updateModelAlias
      routeHandler = ({ method, pathname, res }) => {
        if (method === 'GET' && pathname === '/api/config/raw') {
          state.accountRevision = Symbol('acc-rev-changed')
          return sendJson(res, 200, { yaml: baseYaml })
        }
        return sendJson(res, 200, { ok: true })
      }
      await expect(handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'updateModelAlias',
        alias: { alias: 'fast', previousAlias: 'fast', source: 'model_aliases', model: 'gpt-4.1-mini' }
      })).rejects.toMatchObject({ status: 409 })
      expect(recordedHttp.some(r => r.method === 'PUT' && r.pathname === '/api/config/raw')).toBe(false)

      // 2) ownerRevision changes during GET /api/config/raw in deleteModelAlias
      recordedHttp = []
      routeHandler = ({ method, pathname, res }) => {
        if (method === 'GET' && pathname === '/api/config/raw') {
          state.ownerRevision = Symbol('owner-rev-changed')
          return sendJson(res, 200, { yaml: baseYaml })
        }
        return sendJson(res, 200, { ok: true })
      }
      await expect(handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'deleteModelAlias',
        alias: 'fast',
        source: 'model_aliases'
      })).rejects.toMatchObject({ status: 409 })
      expect(recordedHttp.some(r => r.method === 'PUT' && r.pathname === '/api/config/raw')).toBe(false)
    })

    it('serializes concurrent updateModelAlias writes via profileSettingsWrites so neither update is lost', async () => {
      const ctx = makeAdminCtx()
      let currentYaml = [
        'model_aliases:',
        '  a:',
        '    model: m-a-1',
        '  b:',
        '    model: m-b-1'
      ].join('\n')
      let currentAliases: Record<string, { model: string }> = {
        a: { model: 'm-a-1' },
        b: { model: 'm-b-1' }
      }
      const events: string[] = []
      let releaseFirstPut!: () => void
      const firstPutStarted = new Promise<void>(resolve => {
        let putCount = 0
        routeHandler = async ({ method, pathname, bodyJson, res }) => {
          if (method === 'GET' && pathname === '/api/config/raw') {
            events.push('GET:raw')
            return sendJson(res, 200, { yaml: currentYaml })
          }
          if (method === 'PUT' && pathname === '/api/config/raw') {
            putCount += 1
            const idx = putCount
            events.push(`PUT:raw:${idx}:start`)
            if (idx === 1) {
              resolve()
              await new Promise<void>(r => { releaseFirstPut = r })
            }
            const nextText = String((bodyJson as JsonRecord).yaml_text || '')
            currentYaml = nextText
            // Reflect updated models for readback verification
            if (nextText.includes('m-a-2')) currentAliases.a = { model: 'm-a-2' }
            if (nextText.includes('m-b-2')) currentAliases.b = { model: 'm-b-2' }
            events.push(`PUT:raw:${idx}:end`)
            return sendJson(res, 200, { ok: true })
          }
          if (method === 'GET' && pathname === '/api/config') {
            return sendJson(res, 200, { model_aliases: currentAliases })
          }
          return sendJson(res, 404, {})
        }
      })

      const p1 = handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'updateModelAlias',
        alias: { alias: 'a', previousAlias: 'a', source: 'model_aliases', model: 'm-a-2' }
      })
      const p2 = handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'updateModelAlias',
        alias: { alias: 'b', previousAlias: 'b', source: 'model_aliases', model: 'm-b-2' }
      })

      await firstPutStarted
      // Second call must NOT have even issued GET /api/config/raw while first write is in flight
      expect(events).toEqual(['GET:raw', 'PUT:raw:1:start'])

      releaseFirstPut()
      await Promise.all([p1, p2])

      expect(events).toEqual(['GET:raw', 'PUT:raw:1:start', 'PUT:raw:1:end', 'GET:raw', 'PUT:raw:2:start', 'PUT:raw:2:end'])
      expect(currentYaml).toContain('model: "m-a-2"')
      expect(currentYaml).toContain('model: "m-b-2"')
    })

    it('serializes saveModelAlias with updateModelAlias and aborts saveModelAlias on binding revision change', async () => {
      const ctx = makeAdminCtx()
      let currentYaml = [
        'model_aliases:',
        '  existing:',
        '    model: m-old'
      ].join('\n')
      const currentAliases: Record<string, { model: string }> = {
        existing: { model: 'm-old' }
      }
      const events: string[] = []
      let releaseSavePut!: () => void
      const savePutStarted = new Promise<void>(resolve => {
        routeHandler = async ({ method, pathname, bodyJson, res }) => {
          if (method === 'PUT' && pathname === '/api/config') {
            events.push('PUT:config:start')
            resolve()
            await new Promise<void>(r => { releaseSavePut = r })
            const cfg = (bodyJson as { config?: { model_aliases?: Record<string, { model: string }> } }).config
            if (cfg?.model_aliases) {
              for (const [alias, entry] of Object.entries(cfg.model_aliases)) {
                currentAliases[alias] = { model: entry.model }
                currentYaml += `\n  ${alias}:\n    model: "${entry.model}"\n`
              }
            }
            events.push('PUT:config:end')
            return sendJson(res, 200, { ok: true })
          }
          if (method === 'GET' && pathname === '/api/config/raw') {
            events.push('GET:raw')
            return sendJson(res, 200, { yaml: currentYaml })
          }
          if (method === 'PUT' && pathname === '/api/config/raw') {
            events.push('PUT:raw')
            currentYaml = String((bodyJson as JsonRecord).yaml_text || '')
            if (currentYaml.includes('m-updated')) currentAliases.existing = { model: 'm-updated' }
            return sendJson(res, 200, { ok: true })
          }
          if (method === 'GET' && pathname === '/api/config') {
            events.push('GET:config')
            return sendJson(res, 200, { model_aliases: currentAliases })
          }
          return sendJson(res, 404, {})
        }
      })

      const saveP = handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'saveModelAlias',
        alias: { alias: 'created', model: 'm-new' }
      })
      const updateP = handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'updateModelAlias',
        alias: { alias: 'existing', previousAlias: 'existing', source: 'model_aliases', model: 'm-updated' }
      })

      await savePutStarted
      // updateModelAlias must wait until saveModelAlias completes its PUT + readback
      expect(events).toEqual(['PUT:config:start'])

      releaseSavePut()
      await Promise.all([saveP, updateP])

      expect(events).toEqual(['PUT:config:start', 'PUT:config:end', 'GET:config', 'GET:raw', 'PUT:raw', 'GET:config'])
      expect(currentYaml).toContain('created:')
      expect(currentYaml).toContain('model: "m-new"')
      expect(currentYaml).toContain('model: "m-updated"')

      // Binding change during PUT /api/config aborts before readback with 409
      recordedHttp = []
      routeHandler = ({ method, pathname, res }) => {
        if (method === 'PUT' && pathname === '/api/config') {
          state.accountRevision = Symbol('acc-rev-changed-during-save')
          return sendJson(res, 200, { ok: true })
        }
        return sendJson(res, 200, { model_aliases: currentAliases })
      }
      await expect(handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'saveModelAlias',
        alias: { alias: 'fenced', model: 'm-fenced' }
      })).rejects.toMatchObject({ status: 409 })
      expect(recordedHttp.some(r => r.method === 'GET' && r.pathname === '/api/config')).toBe(false)
    })

    it('invalidates modelCatalogs for account & same-owner siblings on all 6 endpoint/alias mutations while preserving unrelated owners', async () => {
      const ctx = makeAdminCtx()
      let currentYaml = 'model_aliases:\n  demo:\n    model: m-1\n'
      let currentAliases: Record<string, { model: string }> = { demo: { model: 'm-1' } }

      routeHandler = ({ method, pathname, bodyJson, res }) => {
        if (method === 'POST' && pathname === '/api/providers/custom-endpoints') {
          return sendJson(res, 200, { ok: true, id: 'ep-1' })
        }
        if (method === 'POST' && pathname === '/api/providers/custom-endpoints/ep-1/activate') {
          return sendJson(res, 200, { ok: true })
        }
        if (method === 'DELETE' && pathname === '/api/providers/custom-endpoints/ep-1') {
          return sendJson(res, 200, { ok: true })
        }
        if (method === 'PUT' && pathname === '/api/config') {
          const cfg = (bodyJson as { config?: { model_aliases?: Record<string, { model: string }> } }).config
          if (cfg?.model_aliases) currentAliases = { ...currentAliases, ...cfg.model_aliases }
          return sendJson(res, 200, { ok: true })
        }
        if (method === 'GET' && pathname === '/api/config/raw') {
          return sendJson(res, 200, { yaml: currentYaml })
        }
        if (method === 'PUT' && pathname === '/api/config/raw') {
          currentYaml = String((bodyJson as JsonRecord).yaml_text || '')
          if (currentYaml.includes('m-2')) currentAliases = { demo: { model: 'm-2' } }
          else currentAliases = {}
          return sendJson(res, 200, { ok: true })
        }
        if (method === 'GET' && pathname === '/api/config') {
          return sendJson(res, 200, { model_aliases: currentAliases })
        }
        return sendJson(res, 404, {})
      }

      const assertInvalidated = async (run: () => Promise<unknown>) => {
        seedModelCatalogCaches()
        expect(modelCatalogs.has('acc-1')).toBe(true)
        expect(modelCatalogs.has('acc-sibling')).toBe(true)
        expect(modelCatalogs.has('other-acc')).toBe(true)
        await run()
        expect(modelCatalogs.has('acc-1')).toBe(false)
        expect(modelCatalogs.has('acc-sibling')).toBe(false)
        expect(modelCatalogs.has('other-acc')).toBe(true)
      }

      await assertInvalidated(() => handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'saveCustomEndpoint',
        endpoint: { name: 'Local', baseUrl: 'https://ep.example/v1', model: 'm-1' }
      }))
      await assertInvalidated(() => handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'activateCustomEndpoint',
        endpointId: 'ep-1'
      }))
      await assertInvalidated(() => handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'deleteCustomEndpoint',
        endpointId: 'ep-1'
      }))
      await assertInvalidated(() => handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'saveModelAlias',
        alias: { alias: 'demo', model: 'm-1' }
      }))
      await assertInvalidated(() => handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'updateModelAlias',
        alias: { alias: 'demo', previousAlias: 'demo', source: 'model_aliases', model: 'm-2' }
      }))
      await assertInvalidated(() => handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'deleteModelAlias',
        alias: 'demo',
        source: 'model_aliases'
      }))
    })
  })

  describe('5. renameWorkspacePath rejects managed mode', () => {
    it('rejects mode === "managed" with 400 DashboardError without calling /api/fs/rename, while keeping mode === "fs" working', async () => {
      const ctx = makeAdminCtx()
      routeHandler = ({ method, pathname, res }) => {
        if (method === 'POST' && pathname === '/api/fs/rename') {
          return sendJson(res, 200, { ok: true, path: '/workspace/new.txt' })
        }
        return sendJson(res, 404, {})
      }

      await expect(handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'renameWorkspacePath',
        path: 'docs/notes.md',
        name: 'renamed.md',
        mode: 'managed'
      })).rejects.toMatchObject({ status: 400, message: '网关托管文件暂不支持重命名' })
      expect(recordedHttp).toHaveLength(0)

      await expect(handleDashboardAdminRpc(ctx, {
        accountId: 'acc-1',
        op: 'renameWorkspacePath',
        path: '/workspace/old.txt',
        name: 'new.txt',
        mode: 'fs'
      })).resolves.toEqual({ ok: true, path: '/workspace/new.txt' })
      expect(recordedHttp.some(r => r.method === 'POST' && r.pathname === '/api/fs/rename')).toBe(true)
    })
  })
})
