import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesApprovalView, HermesClarifyView } from '@shared/ipc'
import {
  active,
  clearLiveClarify,
  setLiveClarify,
  type Active,
  clearDashboardState,
  getDashboardSocketCapabilities,
  setDashboardAccess
} from './hermesDashboardCore'
import { dashboardRpc, sendDashboardMessage } from './hermesDashboardAccount'
import { DashboardError, DashboardSocket } from './hermesDashboard'
import { gatewayApproval, restoredClarifyBindings } from './hermesDashboardApprovals'
import { setDashboardSessionsChangedListener, watchDashboardSessionChanges } from './hermesDashboardSessionChanges'

const state = vi.hoisted(() => ({
  revision: Symbol('rev-v1'),
  ownerRevision: Symbol('owner-rev-v1'),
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

describe('Gateway v1.0.0 WS & session protocol alignment', () => {
  beforeEach(() => {
    clearDashboardState('*')
    vi.restoreAllMocks()
    vi.useRealTimers()
    state.revision = Symbol('rev-v1')
    state.ownerRevision = Symbol('owner-rev-v1')
    state.fetchImpl.mockReset()
    setDashboardSessionsChangedListener(undefined)
    setDashboardAccess('acc-1', { token: 'tok-1', expiresAt: Date.now() + 120_000 })
  })

  afterEach(() => {
    clearDashboardState('*')
    setDashboardSessionsChangedListener(undefined)
    vi.useRealTimers()
  })

  describe('1. session.list scope: stored + legacy fallback', () => {
    it('passes scope: stored by default on canonical gateways', async () => {
      const link = createFakeLink()
      link.call.mockResolvedValueOnce({
        scope: 'stored',
        sessions: [{ id: 'sess-stored-1', title: 'Stored Chat', message_count: 4 }]
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const rows = await dashboardRpc({ accountId: 'acc-1', op: 'listSessions', limit: 30 }) as Array<{ id: string }>
      expect(rows.map(r => r.id)).toEqual(['sess-stored-1'])
      expect(link.call).toHaveBeenCalledWith('session.list', {
        profile: 'math',
        limit: 30,
        include_hidden: false,
        scope: 'stored'
      })
    })

    it.each([
      new DashboardError('invalid params', -32602),
      new DashboardError('unknown key', 4000),
      new DashboardError('invalid params', 4001),
      new DashboardError('invalid params', 0, 'invalid_params')
    ])('retries session.list without scope when legacy gateway rejects scope (%s)', async (rejection) => {
      const link = createFakeLink()
      link.call
        .mockRejectedValueOnce(rejection)
        .mockResolvedValueOnce({ sessions: [{ id: 'sess-legacy', title: 'Legacy Chat' }] })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const rows = await dashboardRpc({ accountId: 'acc-1', op: 'listSessions', limit: 20 }) as Array<{ id: string }>
      expect(rows.map(r => r.id)).toEqual(['sess-legacy'])
      expect(link.call).toHaveBeenNthCalledWith(1, 'session.list', {
        profile: 'math',
        limit: 20,
        include_hidden: false,
        scope: 'stored'
      })
      expect(link.call).toHaveBeenNthCalledWith(2, 'session.list', {
        profile: 'math',
        limit: 20,
        include_hidden: false
      })
    })

    it('excludes room workers before mapping summaries without hiding visible group titles or messaging channels', async () => {
      const link = createFakeLink()
      link.call.mockResolvedValueOnce({ sessions: [
        { id: 'worker', hidden: true, model_config: { room_plumbing: true }, title: 'Group: Alpha' },
        { id: 'legacy', hidden: true, title: 'Group: Alpha' },
        { id: 'renamed', title: 'Other', model_config: '{"room_plumbing":true}' },
        { id: 'unlabelled', model_config: { room_plumbing: true } },
        { id: 'visible', title: 'Group: Alpha', hidden: false },
        { id: 'channel', source: 'telegram', chat_type: 'group', title: 'Group: Channel' },
        { id: 'ordinary', resolved_id: 'tip', title: 'Discussion' }
      ] })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const rows = await dashboardRpc({ accountId: 'acc-1', op: 'listSessions', limit: 20 }) as Array<{ id: string }>
      expect(rows.map(row => row.id)).toEqual(['visible', 'channel', 'tip'])
    })

    it('filters room_plumbing and hidden Group: rows on the REST offset pagination path too', async () => {
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        sessions: [
          { id: 'worker', hidden: true, model_config: { room_plumbing: true }, title: 'Group: Alpha' },
          { id: 'legacy-hidden', hidden: true, title: 'Group: Beta' },
          { id: 'json-plumbing', title: 'Other', model_config: '{"room_plumbing":true}' },
          { id: 'visible-group', title: 'Group: Visible', hidden: false },
          { id: 'ordinary', resolved_id: 'tip-offset', title: 'Discussion' }
        ]
      }))

      const rows = await dashboardRpc({ accountId: 'acc-1', op: 'listSessions', limit: 20, offset: 50 }) as Array<{ id: string }>
      expect(rows.map(row => row.id)).toEqual(['visible-group', 'tip-offset'])
      expect(String(state.fetchImpl.mock.calls[0]?.[0])).toContain('/api/sessions?')
      expect(String(state.fetchImpl.mock.calls[0]?.[0])).toContain('offset=50')
    })

    it('asks for hidden rows only when finding Bot Chat, even when compact summaries omit hidden flags', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (_method, params) => ({ sessions: params.include_hidden
        ? [{ id: 'worker', title: 'Group: Alpha' }, { id: 'main', title: 'Bot Chat', hidden: true }]
        : [{ id: 'ordinary', title: 'Private' }]
      }))
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const query = { accountId: 'acc-1', op: 'listSessions' } as const
      await expect(dashboardRpc({ ...query, mainOnly: true })).resolves.toMatchObject([{ id: 'main' }])
      await expect(dashboardRpc(query)).resolves.toMatchObject([{ id: 'ordinary' }])
    })

    it('keeps looking for Bot Chat past a page containing only hidden group workers', async () => {
      const link = createFakeLink()
      const workers = Array.from({ length: 200 }, (_, i) => ({ id: 'worker-' + i, hidden: true, title: 'Group: A' }))
      link.call.mockResolvedValueOnce({ sessions: workers })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
      state.fetchImpl
        .mockResolvedValueOnce(Response.json({ sessions: workers.slice(0, 100), total: 101 }))
        .mockResolvedValueOnce(Response.json({ sessions: [{ id: 'main', title: 'Bot Chat' }], total: 101 }))

      await expect(dashboardRpc({ accountId: 'acc-1', op: 'listSessions', mainOnly: true }))
        .resolves.toMatchObject([{ id: 'main' }])
      expect(String(state.fetchImpl.mock.calls[1]?.[0])).toContain('offset=100')
    })

    it('does not swallow permission_denied errors during session.list', async () => {
      const link = createFakeLink()
      link.call.mockRejectedValueOnce(new DashboardError('denied', 4001, 'permission_denied'))
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      await expect(dashboardRpc({ accountId: 'acc-1', op: 'listSessions', limit: 10 }))
        .rejects.toMatchObject({ code: 'permission_denied' })
      expect(link.call).toHaveBeenCalledTimes(1)
    })

    it('resolves live/compressed Bot Chat via canonical title lookup when scope=stored omits it', async () => {
      const link = createFakeLink()
      link.call
        .mockResolvedValueOnce({
          scope: 'stored',
          sessions: [{ id: 'phase3a', title: 'Phase 3A test', source: 'local' }]
        })
        .mockResolvedValueOnce({
          scope: 'stored',
          sessions: [{
            id: 'root-bot-chat',
            session_id: 'tip-bot-chat',
            resolved_id: 'tip-bot-chat',
            title: '',
            root_title: 'Bot Chat',
            source: 'local',
            running: true
          }]
        })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const rows = await dashboardRpc({ accountId: 'acc-1', op: 'listSessions', limit: 200, mainOnly: true }) as Array<{ id: string; title: string | null }>
      expect(rows).toEqual([expect.objectContaining({ id: 'tip-bot-chat', title: 'Bot Chat' })])
      expect(link.call).toHaveBeenNthCalledWith(2, 'session.list', {
        profile: 'math',
        title: 'Bot Chat'
      })
    })

    it('rejects non-canonical rows, Bot Chat #N branches, archived rows, denied sources, and empty byTitle without calling scope=live', async () => {
      const link = createFakeLink()
      link.call
        .mockResolvedValueOnce({ scope: 'stored', sessions: [] })
        .mockResolvedValueOnce({
          scope: 'stored',
          sessions: [
            { id: 'cont-root', resolved_id: 'cont-tip', title: '', root_title: 'Bot Chat #2', source: 'local' },
            { id: 'arch-main', title: 'Bot Chat', archived: true, source: 'local' },
            { id: 'cron-main', title: 'Bot Chat', source: 'cron' },
            { id: 'worker-main', title: 'Bot Chat', model_config: { room_plumbing: true }, source: 'local' },
            { id: 'unrelated', title: 'Phase 3A test', source: 'local' }
          ]
        })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      await expect(dashboardRpc({ accountId: 'acc-1', op: 'listSessions', limit: 200, mainOnly: true })).resolves.toEqual([])
      expect(link.call).toHaveBeenCalledTimes(2)
    })

    it('falls back to scope=live with include_hidden ONLY when canonical title lookup is unsupported', async () => {
      const link = createFakeLink()
      link.call
        .mockResolvedValueOnce({ scope: 'stored', sessions: [] })
        .mockRejectedValueOnce(new DashboardError('invalid params', 4001, 'invalid_params'))
        .mockResolvedValueOnce({
          scope: 'live',
          sessions: [{ id: 'live-main', title: 'Bot Chat', source: 'local', running: true }]
        })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const rows = await dashboardRpc({ accountId: 'acc-1', op: 'listSessions', limit: 200, mainOnly: true }) as Array<{ id: string; title: string | null }>
      expect(rows).toEqual([expect.objectContaining({ id: 'live-main', title: 'Bot Chat' })])
      expect(link.call).toHaveBeenNthCalledWith(3, 'session.list', {
        profile: 'math',
        limit: 200,
        include_hidden: true,
        scope: 'live'
      })
    })

    it('propagates permission_denied from canonical title lookup instead of falling back', async () => {
      const link = createFakeLink()
      link.call
        .mockResolvedValueOnce({ scope: 'stored', sessions: [] })
        .mockRejectedValueOnce(new DashboardError('denied', 4001, 'permission_denied'))
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      await expect(dashboardRpc({ accountId: 'acc-1', op: 'listSessions', limit: 200, mainOnly: true }))
        .rejects.toMatchObject({ code: 'permission_denied' })
      expect(link.call).toHaveBeenCalledTimes(2)
    })

    it('merges live canonical sessions ahead of stored rows with include_hidden=false and limit cap for mainOnly=false', async () => {
      const link = createFakeLink()
      link.call
        .mockResolvedValueOnce({
          scope: 'stored',
          sessions: [
            { id: 'sess-live-1', title: 'Live Chat', message_count: 5 },
            { id: 'sess-stored-2', title: 'Older Chat', message_count: 2 },
            { id: 'sess-stored-3', title: 'Oldest Chat', message_count: 1 }
          ]
        })
        .mockResolvedValueOnce({
          scope: 'live',
          sessions: [
            { id: 'sess-live-1', title: 'Live Chat', message_count: 6, running: true },
            { id: 'sess-live-2', title: 'Fresh Live', message_count: 1, running: true }
          ]
        })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const rows = await dashboardRpc({ accountId: 'acc-1', op: 'listSessions', limit: 3 }) as Array<{ id: string; messageCount?: number }>
      expect(rows.map(r => r.id)).toEqual(['sess-live-1', 'sess-live-2', 'sess-stored-2'])
      expect(rows[0]?.messageCount).toBe(6)
      expect(link.call).toHaveBeenNthCalledWith(2, 'session.list', {
        profile: 'math',
        limit: 3,
        include_hidden: false,
        scope: 'live'
      })
    })
  })

  describe('2. branchStoredSession via canonical session.mutate(operation=branch)', () => {
    it('uses mutation-snapshot + session.mutate(branch) with title & through_message_id and retries once on revision_conflict', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      state.fetchImpl
        .mockResolvedValueOnce(Response.json({
          session_id: 'sess-parent',
          exists: true,
          runtime_revision: 5,
          runtime_generation: 2
        }))
        .mockResolvedValueOnce(Response.json({
          session_id: 'sess-parent',
          exists: true,
          runtime_revision: 6,
          runtime_generation: 3
        }))

      link.call
        .mockRejectedValueOnce(new DashboardError('conflict', 409, 'revision_conflict'))
        .mockResolvedValueOnce({
          session_id: 'sess-parent',
          operation: 'branch',
          revision: 7,
          branched_session_id: 'sess-child-1',
          copied_messages: 11
        })

      const res = await dashboardRpc({
        accountId: 'acc-1',
        op: 'branchStoredSession',
        parentSessionId: 'sess-parent',
        idempotencyKey: 'req-branch-1',
        title: 'Forked Topic',
        throughMessageId: 42
      })

      expect(res).toEqual({
        sessionId: 'sess-child-1',
        storedSessionId: 'sess-child-1',
        messageCount: 11,
        messagesOmitted: false
      })
      expect(link.call).toHaveBeenNthCalledWith(1, 'session.mutate', {
        profile: 'math',
        session_id: 'sess-parent',
        request_id: 'req-branch-1',
        expected_revision: 5,
        expected_generation: 2,
        operation: 'branch',
        payload: { title: 'Forked Topic', through_message_id: 42 }
      })
      expect(link.call).toHaveBeenNthCalledWith(2, 'session.mutate', {
        profile: 'math',
        session_id: 'sess-parent',
        request_id: 'req-branch-1',
        expected_revision: 6,
        expected_generation: 3,
        operation: 'branch',
        payload: { title: 'Forked Topic', through_message_id: 42 }
      })
    })

    it('reads revision/generation from session.resume when mutation-snapshot returns 404, and falls back to session.branch_stored on -32601', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
      state.fetchImpl.mockImplementation(async () => Response.json({}, { status: 404 }))

      link.call
        .mockResolvedValueOnce({ session_id: 'sess-parent', revision: 9, execution_generation: 4 })
        .mockRejectedValueOnce(new DashboardError('Method not found', -32601))
        .mockResolvedValueOnce({ session_id: 'rt-b', stored_session_id: 'sess-b', message_count: 8 })

      const res = await dashboardRpc({
        accountId: 'acc-1',
        op: 'branchStoredSession',
        parentSessionId: 'sess-parent',
        title: 'Fallback'
      })

      expect(link.call.mock.calls.map(([m]) => m)).toEqual(['session.resume', 'session.mutate', 'session.branch_stored'])
      expect(res).toEqual({
        sessionId: 'rt-b',
        storedSessionId: 'sess-b',
        messageCount: 8,
        messagesOmitted: false
      })
    })
  })

  describe('3. Canonical clarify lifecycle & client.capabilities', () => {
    it.each([
      ['live', 'resolved'], ['live', 'already_resolved'],
      ['restored', 'resolved'], ['restored', 'already_resolved'],
      ['legacy', 'resolved'], ['legacy', 'expired']
    ])('keeps a replacement question when a late %s response is %s', async (source, status) => {
      const link = createFakeLink()
      const run: Active = {
        runtime: 'rt', storedSessionId: 'sess', executionGeneration: 1,
        ready: Promise.resolve(true), pending: new Map(), cancelled: false,
        toolDetails: new Map(), approvalQueueIds: new Map(), approvalGenerations: new Map(),
        clarifyGenerations: new Map(), emit: vi.fn()
      }
      active.set('acc-1', run)
      const key = JSON.stringify(['acc-1', 'q'])
      const binding = {
        accountId: 'acc-1', owner: 'owner-1', clarifyId: 'q', sessionId: 'sess',
        ownerRevision: state.ownerRevision, revision: state.revision, expiresAt: Date.now() + 60_000,
        canonicalPrompt: source === 'restored', executionGeneration: 1
      }
      const replacement = { ...binding, executionGeneration: 2 }
      const next: HermesClarifyView = { id: 'q', sessionId: 'sess', questions: [{ qid: '1', question: 'Next' }] }
      if (source === 'live') {
        run.socket = link as unknown as DashboardSocket
        setLiveClarify(run, { ...next, questions: [{ qid: '1', question: 'First' }] })
        run.clarifyGenerations!.set('q', 1)
      } else {
        restoredClarifyBindings.set(key, binding)
        vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
      }
      link.call.mockImplementation(async method => {
        if (method === 'session.resume') return {
          session_id: 'rt', execution_generation: 1, subscription_id: 'sub',
          open_requests: [{ id: 'q', method: 'clarify', params: { question: 'Next' } }]
        }
        if (method !== 'clarify.respond' && method !== 'request.answer') return {}
        // The next prompt can arrive before the server acknowledges the previous answer.
        clearLiveClarify(run, 'q')
        setLiveClarify(run, next)
        run.clarifyGenerations!.set('q', 2)
        restoredClarifyBindings.set(key, replacement)
        return { prompt_id: 'q', status }
      })
      const result = dashboardRpc({
        accountId: 'acc-1', op: 'decideClarify', sessionId: 'sess', clarifyId: 'q',
        outcome: 'submitted', answers: { '1': 'old answer' }
      })
      if (status === 'resolved') await expect(result).resolves.toEqual({ ok: true })
      else await expect(result).rejects.toMatchObject({ status: 409 })
      expect(link.reply).not.toHaveBeenCalled()
      expect(run.clarifies?.get('q')).toBe(next)
      expect(run.clarifyGenerations?.get('q')).toBe(2)
      expect(restoredClarifyBindings.get(key)).toBe(replacement)
      expect(run.emit).not.toHaveBeenCalled()
    })

    it.each([false, true])('checks whether the restored question changed on refresh (%s)', async changed => {
      const key = JSON.stringify(['acc-1', 'srq-1'])
      const binding = {
        accountId: 'acc-1', owner: 'owner-1', clarifyId: 'srq-1', sessionId: 'sess',
        revision: state.revision, ownerRevision: state.ownerRevision, expiresAt: Date.now() + 60_000,
        questionKey: 'original'
      }
      restoredClarifyBindings.set(key, binding)
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
      link.call.mockImplementation(async method => {
        if (method === 'request.answer') {
          const refreshed = { ...binding, questionKey: changed ? 'replacement' : binding.questionKey, expiresAt: binding.expiresAt + 5000 }
          restoredClarifyBindings.set(key, refreshed)
          return { status: 'expired' }
        }
        if (method === 'session.resume') return {
          session_id: 'rt', subscription_id: 'sub', open_requests: [{ id: 'srq-1', method: 'clarify' }]
        }
        return {}
      })
      const result = dashboardRpc({
        accountId: 'acc-1', op: 'decideClarify', sessionId: 'sess', clarifyId: 'srq-1',
        outcome: 'submitted', answers: { q1: 'answer' }
      })
      if (changed) await expect(result).rejects.toMatchObject({ status: 409 })
      else await expect(result).resolves.toEqual({ ok: true })
      expect(link.reply).toHaveBeenCalledTimes(changed ? 0 : 1)
      expect(restoredClarifyBindings.has(key)).toBe(changed)
    })

    it('declares client identity + server_requests, caches canonical_clarify_batch, handles clarify.request/settled and submits clarify.respond', async () => {
      const link = createFakeLink()
      const approvalEvents: Array<{ clarifies?: HermesClarifyView[] }> = []
      const submittedParams: Array<Record<string, unknown>> = []

      link.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        if (method === 'client.capabilities') {
          return {
            server_requests: ['clarify', 'approval'],
            canonical_clarify_batch: true,
            declines_not_shown: true,
            client_activity: true,
            project_sessions_paging: true,
            device_bridge: false
          }
        }
        if (method === 'session.resume') {
          return { session_id: 'rt-c1', stored_session_id: 'sess-c1', subscription_id: 'sub-c1', info: {} }
        }
        if (method === 'prompt.submit') {
          submittedParams.push(params)
          return { status: 'started', admission_id: 'adm-c1', execution_generation: 7 }
        }
        if (method === 'clarify.respond') {
          return { status: 'resolved', prompt_id: params.prompt_id }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const sending = sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        botId: 'bot-1',
        sessionId: 'sess-c1',
        text: 'ask me',
        requestId: 'req-c1'
      }, {
        onDelta: () => {},
        onApprovals: (_pending, _sid, clarifies) => { approvalEvents.push({ clarifies }) }
      })

      await vi.waitFor(() => expect(submittedParams).toHaveLength(1))

      // Verify client.capabilities sent client identity and cached capabilities on socket
      expect(link.call).toHaveBeenCalledWith('client.capabilities', {
        server_requests: true,
        client: expect.objectContaining({ name: 'hermes-bot', kind: 'desktop', version: expect.any(String) })
      })
      expect(getDashboardSocketCapabilities(link as unknown as DashboardSocket)).toMatchObject({
        canonicalClarifyBatch: true,
        declinesNotShown: true,
        clientActivity: true,
        projectSessionsPaging: true
      })
      expect(submittedParams[0]).toMatchObject({ clarify_batch: true })
      expect(Object.prototype.hasOwnProperty.call(submittedParams[0]!, 'attachments')).toBe(false)

      // Stale generation clarify.request must be ignored
      link.emitFrame({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          session_id: 'rt-c1',
          type: 'clarify.request',
          payload: {
            kind: 'clarify',
            prompt_id: 'clr-stale',
            execution_generation: 6,
            question: 'Old question?',
            choices: ['Yes', 'No'],
            multi_select: false
          }
        }
      })

      // Current generation clarify.request must surface
      link.emitFrame({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          session_id: 'rt-c1',
          type: 'clarify.request',
          payload: {
            kind: 'clarify',
            prompt_id: 'clr-live-1',
            execution_generation: 7,
            question: 'Which languages?',
            choices: ['TS', 'Python'],
            multi_select: true
          }
        }
      })

      await vi.waitFor(() => expect(approvalEvents.at(-1)?.clarifies).toHaveLength(1))
      expect(approvalEvents.at(-1)?.clarifies?.[0]).toEqual({
        id: 'clr-live-1',
        sessionId: 'sess-c1',
        source: 'live',
        questions: [{ qid: 'q1', question: 'Which languages?', choices: ['TS', 'Python'], multiSelect: true }]
      })

      // Submitting canonical clarify calls clarify.respond with exact gateway keys (answer as JSON string for multi_select)
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'decideClarify',
        clarifyId: 'clr-live-1',
        botId: 'bot-1',
        sessionId: 'sess-c1',
        outcome: 'submitted',
        answers: { q1: ['TS', 'Python'] }
      })).resolves.toEqual({ ok: true })

      expect(link.call).toHaveBeenCalledWith('clarify.respond', {
        profile: 'math',
        session_id: 'rt-c1',
        execution_generation: 7,
        prompt_id: 'clr-live-1',
        answer: '["TS","Python"]'
      })
      expect(link.reply).not.toHaveBeenCalled()

      // Second clarify settled externally via clarify.settled event
      link.emitFrame({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          session_id: 'rt-c1',
          type: 'clarify.request',
          payload: {
            kind: 'clarify',
            prompt_id: 'clr-live-2',
            execution_generation: 7,
            question: 'Confirm?',
            choices: ['OK'],
            multi_select: false
          }
        }
      })
      await vi.waitFor(() => expect(approvalEvents.at(-1)?.clarifies).toHaveLength(1))

      link.emitFrame({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          session_id: 'rt-c1',
          type: 'clarify.settled',
          payload: { prompt_id: 'clr-live-2', execution_generation: 7 }
        }
      })
      await vi.waitFor(() => expect(approvalEvents.at(-1)?.clarifies).toEqual([]))

      link.emitFrame({
        jsonrpc: '2.0',
        method: 'event',
        params: { session_id: 'rt-c1', admission_id: 'adm-c1', type: 'message.complete', payload: { status: 'complete', text: 'done' } }
      })
      await sending
    })

    it('falls back to server_requests-only client.capabilities on older gateways that refuse client field', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        if (method === 'client.capabilities') {
          if ('client' in params) throw new DashboardError('unknown key: client', 4000)
          return { server_requests: ['clarify'] }
        }
        if (method === 'session.resume') {
          return { session_id: 'rt-old', stored_session_id: 'sess-old', info: {} }
        }
        if (method === 'prompt.submit') {
          setImmediate(() => link.emitFrame({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id: 'rt-old', type: 'message.complete', payload: { status: 'complete', text: 'ok' } }
          }))
          return { status: 'streaming' }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const res = await sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-old',
        text: 'hello'
      }, { onDelta: () => {} })
      expect(res.text).toBe('ok')
      expect(link.call).toHaveBeenCalledWith('client.capabilities', { server_requests: true })
    })

    it('restores unsettled canonical clarify from replay.events, submits via clarify.respond, and omits session_id on request.answer', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        if (method === 'approval.pending') return { approvals: [] }
        if (method === 'session.active_list') {
          return { sessions: [{ id: 'sess-can', session_key: 'sess-can', status: 'waiting' }] }
        }
        if (method === 'session.events.since') {
          return {
            open_requests: [
              {
                id: 'srq-legacy',
                method: 'clarify',
                params: { session_id: 'sess-can', questions: [{ qid: 'q1', question: 'Server request?' }] }
              }
            ],
            events: [
              {
                type: 'clarify.request',
                session_id: 'sess-can',
                execution_generation: 11,
                payload: { kind: 'clarify', prompt_id: 'clr-settled', execution_generation: 11, question: 'Already done?' }
              },
              {
                type: 'clarify.settled',
                session_id: 'sess-can',
                payload: { prompt_id: 'clr-settled', execution_generation: 11 }
              },
              {
                type: 'clarify.request',
                session_id: 'sess-can',
                execution_generation: 11,
                payload: { kind: 'clarify', prompt_id: 'clr-restored', execution_generation: 11, question: 'Pick mode?', choices: ['Fast', 'Safe'], multi_select: false }
              }
            ]
          }
        }
        if (method === 'session.resume') {
          return {
            session_id: 'sess-can',
            stored_session_id: 'sess-can',
            running: true,
            execution_generation: 11,
            prompts: [{ kind: 'clarify', prompt_id: 'clr-restored', execution_generation: 11, question: 'Pick mode?', choices: ['Fast', 'Safe'] }]
          }
        }
        if (method === 'clarify.respond') {
          return { status: 'resolved', prompt_id: params.prompt_id }
        }
        if (method === 'request.answer') {
          expect(params).not.toHaveProperty('session_id')
          return { status: params.id === 'srq-expired' ? 'expired' : 'ok' }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const restored = await dashboardRpc({
        accountId: 'acc-1',
        op: 'listApprovals',
        scope: { botId: 'bot-1', sessionId: 'sess-can' },
        restore: true
      }) as { clarifies?: HermesClarifyView[] }

      expect(restored.clarifies?.map(c => c.id)).toEqual(['srq-legacy', 'clr-restored'])

      // Canonical restored clarify uses session.resume + clarify.respond
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'decideClarify',
        clarifyId: 'clr-restored',
        sessionId: 'sess-can',
        outcome: 'submitted',
        answers: { q1: 'Fast' }
      })).resolves.toEqual({ ok: true })
      expect(link.call).toHaveBeenCalledWith('clarify.respond', {
        profile: 'math',
        session_id: 'sess-can',
        execution_generation: 11,
        prompt_id: 'clr-restored',
        answer: 'Fast'
      })

      // Server-request clarify calls request.answer WITHOUT session_id
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'decideClarify',
        clarifyId: 'srq-legacy',
        sessionId: 'sess-can',
        outcome: 'submitted',
        answers: { q1: 'Yes' }
      })).resolves.toEqual({ ok: true })
      expect(link.call).toHaveBeenCalledWith('request.answer', {
        profile: 'math',
        id: 'srq-legacy',
        result: { answers: { q1: 'Yes' }, outcome: 'submitted' }
      })

      // Expired status from request.answer maps to 409 clarify-not-found
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'decideClarify',
        clarifyId: 'srq-expired',
        outcome: 'submitted',
        answers: { q1: 'Late' }
      })).rejects.toMatchObject({ status: 409, code: 'clarify-not-found' })
    })

    it('settles canonical srq-* clarify via session.resume(omit_messages: true) + link.reply when request.answer returns expired, and 409s when absent from open_requests', async () => {
      const link = createFakeLink()
      let openRequests: Array<Record<string, unknown>> = [
        {
          id: 'srq-123',
          method: 'clarify',
          params: {
            session_id: 'sess-can',
            questions: [{ qid: 'q1', question: 'Proceed with deploy?' }]
          }
        }
      ]
      link.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        if (method === 'request.answer') {
          expect(params).not.toHaveProperty('session_id')
          return { status: 'expired' }
        }
        if (method === 'session.resume') {
          return {
            session_id: 'sess-can',
            stored_session_id: 'sess-can',
            subscription_id: 'sub-srq-1',
            running: true,
            execution_generation: 3,
            open_requests: openRequests
          }
        }
        if (method === 'session.detach') {
          return { detached: true }
        }
        throw new Error('unexpected method: ' + method)
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'decideClarify',
        clarifyId: 'srq-123',
        sessionId: 'sess-can',
        outcome: 'submitted',
        answers: { q1: 'Yes, deploy' }
      })).resolves.toEqual({ ok: true })

      expect(link.call).toHaveBeenCalledWith(
        'session.resume',
        { profile: 'math', session_id: 'sess-can', omit_messages: true },
        12_000
      )
      expect(link.reply).toHaveBeenCalledTimes(1)
      expect(link.reply).toHaveBeenCalledWith('srq-123', {
        answers: { q1: 'Yes, deploy' },
        outcome: 'submitted'
      })
      expect(link.call).toHaveBeenCalledWith(
        'session.detach',
        { profile: 'math', session_id: 'sess-can', subscription_id: 'sub-srq-1' },
        4_000
      )

      // When srq-* is no longer in mounted.open_requests, do NOT send reply and throw 409 clarify-not-found
      link.reply.mockClear()
      openRequests = []
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'decideClarify',
        clarifyId: 'srq-999',
        sessionId: 'sess-can',
        outcome: 'submitted',
        answers: { q1: 'Too late' }
      })).rejects.toMatchObject({ status: 409, code: 'clarify-not-found' })
      expect(link.reply).not.toHaveBeenCalled()
    })
  })

  describe('4. forceInterruptDashboardSession execution_generation & reply classification', () => {
    it('passes execution_generation from session.resume and recognizes CanonicalSessionHandle', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: string) => {
        if (method === 'session.active_list') {
          return { sessions: [{ id: 'sess-run', session_key: 'sess-run', status: 'working' }] }
        }
        if (method === 'session.resume') {
          return { session_id: 'sess-run', stored_session_id: 'sess-run', running: true, execution_generation: 9 }
        }
        if (method === 'session.interrupt') {
          return {
            ref: { profile_id: 'math', session_id: 'sess-run' },
            instance_id: 'inst-1',
            authority_epoch: 2,
            revision: 12,
            execution_generation: 9,
            execution_state: 'running'
          }
        }
        throw new Error('unexpected: ' + method)
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const res = await dashboardRpc({
        accountId: 'acc-1',
        op: 'forceInterruptSession',
        sessionId: 'sess-run',
        confirmed: true
      })
      expect(res).toEqual({ stopped: true })
      expect(link.call).toHaveBeenCalledWith('session.interrupt', {
        profile: 'math',
        session_id: 'sess-run',
        execution_generation: 9
      })
    })

    it('correctly reports stopped: false on legacy { status: not_interrupted } without cleaning up local run', async () => {
      const runLink = createFakeLink()
      const run = {
        botId: 'bot-1',
        sourceSessionId: 'sess-2',
        storedSessionId: 'sess-2',
        runtime: 'rt-2',
        executionGeneration: 4,
        ready: Promise.resolve(true),
        socket: runLink as unknown as DashboardSocket,
        pending: new Map(),
        approvalQueueIds: new Map(),
        approvalGenerations: new Map(),
        toolDetails: new Map(),
        cancelled: false,
        submitted: true,
        dispatched: true
      }
      active.set('acc-1', run)

      const statusLink = createFakeLink()
      statusLink.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        if (method === 'session.active_list') {
          return { sessions: [{ id: 'rt-2', session_key: 'sess-2', status: 'working' }] }
        }
        if (method === 'session.interrupt') {
          if ('execution_generation' in params) throw new DashboardError('unknown param', 4000)
          return { status: 'not_interrupted', interrupted: false }
        }
        throw new Error('unexpected: ' + method)
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(statusLink as unknown as DashboardSocket)

      const res = await dashboardRpc({
        accountId: 'acc-1',
        op: 'forceInterruptSession',
        botId: 'bot-1',
        sessionId: 'sess-2',
        confirmed: true
      })
      expect(res).toEqual({ stopped: false, reason: 'not_interrupted' })
      expect(run.cancelled).toBe(false)
      expect(active.has('acc-1')).toBe(true)
    })
  })

  describe('5. sessions.changed nested params.payload', () => {
    it('buckets per-profile session_ids, deleted_ids, full_refresh, and payload.profiles', () => {
      vi.useFakeTimers()
      let notify!: (frame: Record<string, unknown>) => void
      const link = {
        onFrame: (fn: typeof notify) => { notify = fn; return () => true },
        onClose: () => () => true
      }
      const emit = vi.fn()
      setDashboardSessionsChangedListener(emit)
      watchDashboardSessionChanges(link, 'owner-1', (profile) => {
        if (profile === 'math') return ['acc-math']
        if (profile === 'ops') return ['acc-ops']
        if (profile === 'design') return ['acc-design']
        return ['acc-default', 'acc-math', 'acc-ops', 'acc-design']
      })

      notify({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          type: 'sessions.changed',
          session_id: '',
          payload: {
            profiles: ['math', 'ops', 'design'],
            changes: [
              { profile: 'math', seq: 10, session_ids: ['s1', '../bad'], deleted_ids: ['s2'], full_refresh: false },
              { profile: 'ops', seq: 4, session_ids: ['s9'], full_refresh: true }
            ],
            full_refresh: false,
            broadcast_id: 'bc-1'
          }
        }
      })
      vi.runAllTimers()

      expect(emit.mock.calls).toEqual([
        [{ type: 'sessionsChanged', accountId: 'owner-1', accountIds: ['acc-math'], sessionIds: ['s1', 's2'] }],
        [{ type: 'sessionsChanged', accountId: 'owner-1', accountIds: ['acc-ops'] }],
        [{ type: 'sessionsChanged', accountId: 'owner-1', accountIds: ['acc-design'] }]
      ])
    })
  })

  describe('6. sidebar failed state & /api/sessions limit <= 100', () => {
    it('parses dict profiles_failed and preserves failed/retry/errors on slices that omit sessions', async () => {
      // Case A: partial failure with dict profiles_failed
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        recents: {
          sessions: [{ id: 's1', profile: 'math', title: 'OK' }],
          profiles_failed: {
            broken: { failed: true, retry: true, error: 'sqlite busy' },
            __proto__: { failed: true }
          },
          errors: [{ profile: 'broken', error: 'sqlite busy' }]
        },
        cron: { sessions: [] },
        messaging: { sessions: [], total: 0 },
        profiles_failed: {
          broken: { failed: true, retry: true, error: 'sqlite busy' }
        },
        errors: [{ profile: 'broken', error: 'sqlite busy' }]
      }))

      const partial = await dashboardRpc({ accountId: 'acc-1', op: 'getSidebarSessions' }) as Record<string, unknown>
      expect(partial).toMatchObject({
        supported: true,
        profilesFailed: ['broken'],
        profilesFailedDetails: { broken: { failed: true, retry: true, error: 'sqlite busy' } },
        recents: {
          sessions: [expect.objectContaining({ id: 's1' })],
          profilesFailed: ['broken'],
          profilesFailedDetails: { broken: { failed: true, retry: true, error: 'sqlite busy' } },
          errors: [{ profile: 'broken', message: 'sqlite busy' }]
        }
      })

      // Case B: scoped_failed / all_failed where sessions key is omitted
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        recents: { failed: true, retry: true, errors: [{ profile: 'math', error: 'store locked' }], profiles_truncated: {}, profiles_usage: {} },
        cron: { failed: true, retry: true, errors: [{ profile: 'math', error: 'store locked' }] },
        messaging: { failed: true, retry: true, errors: [{ profile: 'math', error: 'store locked' }], total: 0 },
        errors: [{ profile: 'math', error: 'store locked' }]
      }))

      const allFailed = await dashboardRpc({ accountId: 'acc-1', op: 'getSidebarSessions', recentsProfile: 'math' }) as Record<string, unknown>
      expect(allFailed).toMatchObject({
        supported: true,
        recents: { sessions: [], failed: true, retry: true, errors: [{ profile: 'math', message: 'store locked' }] },
        cron: { sessions: [], failed: true, retry: true },
        messaging: { sessions: [], failed: true, retry: true, total: 0 }
      })
    })

    it('clamps GET /api/sessions limit to <= 100 when listing with offset', async () => {
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        sessions: [{ id: 's-page-1', title: 'Page 1' }]
      }))

      const rows = await dashboardRpc({ accountId: 'acc-1', op: 'listSessions', offset: 0, limit: 200 }) as Array<{ id: string }>
      expect(rows.map(r => r.id)).toEqual(['s-page-1'])
      const [requestedUrl] = state.fetchImpl.mock.calls[0] as [string]
      expect(new URL(requestedUrl).searchParams.get('limit')).toBe('100')
    })
  })

  describe('7. Canonical session attachments (staged_upload, PDF -> file.attach, large image -> image.attach_bytes)', () => {
    it('forwards staged_upload to file.attach for PDFs and uses image.attach_bytes for large images on canonical sessions', async () => {
      const link = createFakeLink()
      const calls: Array<{ method: string; params: Record<string, unknown>; maxFrameBytes?: number }> = []
      const stagedDescriptor = { token: 'stg-1', profile_home: '/srv/profiles/math', filename: 'report.pdf' }

      link.call.mockImplementation(async (method: string, params: Record<string, unknown>, _timeout?: number, maxFrameBytes?: number) => {
        calls.push({ method, params, maxFrameBytes })
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-att', stored_session_id: 'sess-att', subscription_id: 'sub-att', info: {} }
        }
        if (method === 'file.attach') {
          return { ref_text: '@file:' + String(params.name) }
        }
        if (method === 'image.attach_bytes') {
          return {
            attached: true,
            path: '/srv/cache/images/upload-big.png',
            mime: 'image/png',
            text: '[User attached image: big.png]'
          }
        }
        if (method === 'prompt.submit') {
          setImmediate(() => link.emitFrame({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id: 'rt-att', admission_id: 'adm-att', type: 'message.complete', payload: { status: 'complete', text: 'attached' } }
          }))
          return { status: 'started', admission_id: 'adm-att', execution_generation: 1 }
        }
        throw new Error('unexpected method: ' + method)
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      state.fetchImpl.mockImplementation(async (rawUrl: string) => {
        const url = new URL(rawUrl)
        if (url.pathname === '/api/chat/file-upload') {
          return Response.json({ ok: true, path: '/srv/uploads/report.pdf', size: 1024, staged_upload: stagedDescriptor })
        }
        throw new Error('unexpected fetch: ' + url.pathname)
      })

      const pdfB64 = Buffer.from('%PDF-1.4 sample').toString('base64')
      const largeImgB64 = Buffer.alloc(9 * 1024 * 1024, 65).toString('base64')

      const res = await sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-att',
        text: 'inspect both',
        attachments: [
          { name: 'report.pdf', mimeType: 'application/pdf', dataBase64: pdfB64 },
          { name: 'big.png', mimeType: 'image/png', dataBase64: largeImgB64 }
        ]
      }, { onDelta: () => {} })

      expect(res.text).toBe('attached')
      expect(calls.some(c => c.method === 'pdf.attach')).toBe(false)
      expect(calls.some(c => c.method === 'image.attach')).toBe(false)

      const fileAttachCall = calls.find(c => c.method === 'file.attach')
      expect(fileAttachCall?.params).toEqual({
        profile: 'math',
        session_id: 'rt-att',
        name: 'report.pdf',
        path: '/srv/uploads/report.pdf',
        staged_upload: stagedDescriptor
      })

      const imgAttachCall = calls.find(c => c.method === 'image.attach_bytes')
      expect(imgAttachCall?.params).toMatchObject({ session_id: 'rt-att', filename: 'big.png' })
      expect(imgAttachCall?.maxFrameBytes).toBe(160 * 1024 * 1024)

      const submitCall = calls.find(c => c.method === 'prompt.submit')
      expect(submitCall?.params.attachments).toEqual([
        { path: '/srv/cache/images/upload-big.png', mime: 'image/png' }
      ])
    })

    it('falls back to file.attach on 4001 invalid_params for unsupported image MIME (image/avif) and 4018, without swallowing standard PNG invalid_params', async () => {
      // Case 1: image/avif rejected with 4001 invalid_params -> falls back to file.attach and omits prompt.submit.attachments
      const link1 = createFakeLink()
      const calls1: Array<{ method: string; params: Record<string, unknown> }> = []
      link1.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        calls1.push({ method, params })
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-avif', stored_session_id: 'sess-avif', subscription_id: 'sub-avif', info: {} }
        }
        if (method === 'image.attach_bytes') {
          throw new DashboardError('invalid_params', 4001, 'invalid_params')
        }
        if (method === 'file.attach') {
          return { ref_text: '@file:' + String(params.name) }
        }
        if (method === 'prompt.submit') {
          setImmediate(() => link1.emitFrame({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id: 'rt-avif', admission_id: 'adm-avif', type: 'message.complete', payload: { status: 'complete', text: 'avif-ok' } }
          }))
          return { status: 'started', admission_id: 'adm-avif', execution_generation: 1 }
        }
        throw new Error('unexpected method: ' + method)
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValueOnce(link1 as unknown as DashboardSocket)
      state.fetchImpl.mockImplementationOnce(async () =>
        Response.json({ ok: true, path: '/srv/uploads/photo.avif', size: 64 })
      )

      const avifB64 = Buffer.from('fake-avif-bytes').toString('base64')
      const avifRes = await sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-avif',
        text: 'check avif',
        attachments: [{ name: 'photo.avif', mimeType: 'image/avif', dataBase64: avifB64 }]
      }, { onDelta: () => {} })

      expect(avifRes.text).toBe('avif-ok')
      expect(calls1.some(c => c.method === 'file.attach')).toBe(true)
      const avifSubmit = calls1.find(c => c.method === 'prompt.submit')
      expect(Object.prototype.hasOwnProperty.call(avifSubmit!.params, 'attachments')).toBe(false)

      // Case 2: 4018 on image -> falls back to file.attach and omits prompt.submit.attachments
      const link2 = createFakeLink()
      const calls2: Array<{ method: string; params: Record<string, unknown> }> = []
      link2.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        calls2.push({ method, params })
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-4018', stored_session_id: 'sess-4018', subscription_id: 'sub-4018', info: {} }
        }
        if (method === 'image.attach_bytes') {
          throw new DashboardError('payload too large', 4018)
        }
        if (method === 'file.attach') {
          return { ref_text: '@file:' + String(params.name) }
        }
        if (method === 'prompt.submit') {
          setImmediate(() => link2.emitFrame({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id: 'rt-4018', admission_id: 'adm-4018', type: 'message.complete', payload: { status: 'complete', text: '4018-ok' } }
          }))
          return { status: 'started', admission_id: 'adm-4018', execution_generation: 1 }
        }
        throw new Error('unexpected method: ' + method)
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValueOnce(link2 as unknown as DashboardSocket)
      state.fetchImpl.mockImplementationOnce(async () =>
        Response.json({ ok: true, path: '/srv/uploads/big.png', size: 128 })
      )

      const pngB64 = Buffer.from('\x89PNG\r\n\x1a\nsample').toString('base64')
      const res4018 = await sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-4018',
        text: 'check 4018',
        attachments: [{ name: 'big.png', mimeType: 'image/png', dataBase64: pngB64 }]
      }, { onDelta: () => {} })
      expect(res4018.text).toBe('4018-ok')
      expect(calls2.some(c => c.method === 'file.attach')).toBe(true)
      const submit4018 = calls2.find(c => c.method === 'prompt.submit')
      expect(Object.prototype.hasOwnProperty.call(submit4018!.params, 'attachments')).toBe(false)

      // Case 3: standard image/png (<= 25MB) rejected with 4001 invalid_params must NOT fall back to file.attach
      const link3 = createFakeLink()
      const calls3: Array<{ method: string; params: Record<string, unknown> }> = []
      link3.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        calls3.push({ method, params })
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-png-err', stored_session_id: 'sess-png-err', subscription_id: 'sub-png-err', info: {} }
        }
        if (method === 'image.attach_bytes') {
          throw new DashboardError('invalid_params', 4001, 'invalid_params')
        }
        throw new Error('unexpected method: ' + method)
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValueOnce(link3 as unknown as DashboardSocket)

      await expect(sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-png-err',
        text: 'bad png',
        attachments: [{ name: 'corrupt.png', mimeType: 'image/png', dataBase64: pngB64 }]
      }, { onDelta: () => {} })).rejects.toMatchObject({ status: 4001, code: 'invalid_params' })
      expect(calls3.some(c => c.method === 'file.attach')).toBe(false)
    })
  })

  describe('8. error_surface, session error frames, ACP edit approval & approval.received ACK', () => {
    it('extracts error_surface (data_policy_denied) and failure_reason from message.complete', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: string) => {
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-err1', stored_session_id: 'sess-err1', subscription_id: 'sub-err1', info: {} }
        }
        if (method === 'prompt.submit') {
          setImmediate(() => link.emitFrame({
            jsonrpc: '2.0',
            method: 'event',
            params: {
              session_id: 'rt-err1',
              admission_id: 'adm-err1',
              type: 'message.complete',
              payload: {
                status: 'error',
                failure_reason: 'data_policy_denied',
                error_surface: {
                  layer: 'provider',
                  code: 'data_policy_denied',
                  retryable: false,
                  provider: 'openrouter',
                  provider_label: 'OpenRouter',
                  free_model: true
                }
              }
            }
          }))
          return { status: 'started', admission_id: 'adm-err1', execution_generation: 2 }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      await expect(sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-err1',
        text: 'trigger policy error'
      }, { onDelta: () => {} })).rejects.toMatchObject({
        code: 'data_policy_denied',
        message: expect.stringContaining('OpenRouter')
      })
    })

    it('rejects active turn on session-level error event frame with error_surface summary/fix', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: string) => {
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-err2', stored_session_id: 'sess-err2', subscription_id: 'sub-err2', info: {} }
        }
        if (method === 'prompt.submit') {
          setImmediate(() => link.emitFrame({
            jsonrpc: '2.0',
            method: 'event',
            params: {
              session_id: 'rt-err2',
              type: 'error',
              payload: {
                message: 'Model init failed',
                code: 'invalid_provider',
                error_surface: {
                  layer: 'provider',
                  code: 'invalid_provider',
                  retryable: false,
                  summary: 'Provider unavailable',
                  fix: 'Switch provider in settings'
                }
              }
            }
          }))
          return { status: 'started', admission_id: 'adm-err2', execution_generation: 2 }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const caught = await sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-err2',
        text: 'trigger session error'
      }, { onDelta: () => {} }).catch(err => err)

      expect(caught).toBeInstanceOf(DashboardError)
      const err = caught as DashboardError
      expect(err.code).toBe('invalid_provider')
      expect(err.message).toContain('Provider unavailable')
      expect(err.message).toContain('Switch provider in settings')
    })

    it('renders ACP edit approvals without command and sends silent-fail approval.received ACK', async () => {
      // Unit check on gatewayApproval directly
      const directCard = gatewayApproval({
        kind: 'approval',
        command: '',
        description: '',
        choices: ['once', 'deny'],
        edit: { tool_name: 'write_file', path: 'src/main/app.ts', old_text: 'a', new_text: 'b' }
      }, 'apr-edit-direct', false)
      expect(directCard).toEqual({
        id: 'apr-edit-direct',
        status: 'pending',
        title: 'Hermes 文件编辑审批',
        approvalType: 'edit',
        detail: 'write_file: src/main/app.ts',
        decisionOptions: ['allow_once', 'deny']
      })

      // Live canonical approval.request with edit payload + approval.received ACK (even if ACK rejects -32601)
      const link = createFakeLink()
      const approvalEvents: HermesApprovalView[][] = []
      const ackCalls: Array<Record<string, unknown>> = []

      link.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-edit', stored_session_id: 'sess-edit', subscription_id: 'sub-edit', info: {} }
        }
        if (method === 'approval.received') {
          ackCalls.push(params)
          throw new DashboardError('Method not found', -32601)
        }
        if (method === 'prompt.submit') {
          return { status: 'started', admission_id: 'adm-edit', execution_generation: 5 }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const sending = sendDashboardMessage({
        accountId: 'acc-1',
        op: 'sendMessage',
        sessionId: 'sess-edit',
        text: 'edit file'
      }, {
        onDelta: () => {},
        onApprovals: (pending) => { approvalEvents.push(pending) }
      })

      await vi.waitFor(() => expect(link.call).toHaveBeenCalledWith('prompt.submit', expect.anything()))

      link.emitFrame({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          session_id: 'rt-edit',
          type: 'approval.request',
          payload: {
            kind: 'approval',
            prompt_id: 'apr-edit-1',
            execution_generation: 5,
            command: '',
            description: '',
            choices: ['once', 'deny'],
            edit: { tool_name: 'patch', paths: ['a.ts', 'b.ts'] }
          }
        }
      })

      await vi.waitFor(() => expect(approvalEvents.at(-1)).toHaveLength(1))
      expect(approvalEvents.at(-1)?.[0]).toEqual({
        id: 'apr-edit-1',
        status: 'pending',
        title: 'Hermes 文件编辑审批',
        approvalType: 'edit',
        detail: 'patch: a.ts, b.ts',
        decisionOptions: ['allow_once', 'deny']
      })
      expect(ackCalls).toEqual([{ profile: 'math', session_id: 'rt-edit', request_id: 'apr-edit-1' }])

      link.emitFrame({
        jsonrpc: '2.0',
        method: 'event',
        params: { session_id: 'rt-edit', admission_id: 'adm-edit', type: 'message.complete', payload: { status: 'complete', text: 'edited' } }
      })
      await expect(sending).resolves.toMatchObject({ text: 'edited' })
    })
  })
})
