import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  HermesAnalyticsOverview,
  HermesClarifyView,
  HermesLearningNodeContent,
  HermesMemoryOverview,
  HermesPendingApprovals,
  HermesSessionDetails
} from '@shared/ipc'
import { DashboardError, DashboardSocket } from './hermesDashboard'
import {
  active,
  clearDashboardState,
  drafts,
  restoredApprovals,
  setDashboardAccess,
  type Active
} from './hermesDashboardCore'
import { dashboardRpc, sendDashboardMessage } from './hermesDashboardAccount'
import { matchesProfileId, stopLocalDashboardTurn } from './hermesDashboardControl'
import { restoredClarifyBindings } from './hermesDashboardApprovals'
import { listMessagingChannels, listSessions, newDraft } from './hermesDashboardSessionData'

const state = vi.hoisted(() => ({
  revision: Symbol('rev-r5'),
  ownerRevision: Symbol('owner-rev-r5'),
  profile: 'math',
  fetchImpl: vi.fn<typeof fetch>()
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '/tmp', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString()
  }
}))

vi.mock('../accountProxy', () => ({
  loadAccountProxyUrl: vi.fn(async () => undefined)
}))

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>()
  return {
    ...actual,
    fetch: (...args: Parameters<typeof fetch>) => state.fetchImpl(...args)
  }
})

vi.mock('./hermesStore', () => ({
  credentialOwner: () => 'owner-r5',
  getHermesAccountRevision: (id: string) => (id === 'owner-r5' ? state.ownerRevision : state.revision),
  getHermesAccountMetadata: () => ({
    accountId: 'acc-r5',
    authMode: 'dashboard',
    baseUrl: 'https://dash.example',
    dashboardProfile: state.profile,
    dashboardGroup: 'owner-r5'
  }),
  getDashboardCredential: () => ({ provider: 'basic', refreshToken: 'rt-r5', profile: state.profile }),
  getDashboardCredentialAsync: async () => ({ provider: 'basic', refreshToken: 'rt-r5', profile: state.profile }),
  listHermesAccountRecords: () => [
    {
      accountId: 'acc-r5',
      authMode: 'dashboard',
      baseUrl: 'https://dash.example',
      dashboardProfile: state.profile,
      dashboardGroup: 'owner-r5'
    }
  ],
  rotateDashboardCredential: vi.fn(async () => undefined),
  bindDashboardProfiles: vi.fn(async () => new Map()),
  boundDashboardNames: () => new Set([state.profile])
}))

function createFakeLink() {
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>()
  const closeListeners = new Set<() => void>()
  const link = {
    isOpen: true,
    call: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    reply: vi.fn(),
    close: vi.fn(() => {
      link.isOpen = false
      for (const fn of closeListeners) fn()
    }),
    onFrame: vi.fn((fn: (frame: Record<string, unknown>) => void) => {
      frameListeners.add(fn)
      return () => frameListeners.delete(fn)
    }),
    onClose: vi.fn((fn: () => void) => {
      closeListeners.add(fn)
      return () => closeListeners.delete(fn)
    }),
    emitFrame(frame: Record<string, unknown>) {
      for (const fn of frameListeners) fn(frame)
    }
  }
  return link
}

beforeEach(() => {
  vi.restoreAllMocks()
  state.revision = Symbol('rev-r5')
  state.ownerRevision = Symbol('owner-rev-r5')
  state.profile = 'math'
  state.fetchImpl.mockReset()
  clearDashboardState('*')
  restoredApprovals.clear()
  restoredClarifyBindings.clear()
  setDashboardAccess('acc-r5', { token: 'tok-r5', expiresAt: Date.now() + 300_000 })
})

afterEach(() => {
  clearDashboardState('*')
  restoredApprovals.clear()
  restoredClarifyBindings.clear()
})

describe('R5 Main Process & Shared Protocol Alignment (16 items)', () => {
  describe('1. WS-P0-1 + WS-P1-3: session.create omits title for ordinary/attachment-only chats, keeps Bot Chat, always passes source=gui', () => {
    it('omits title and sends source: gui for ordinary new drafts and attachment-only sends', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: unknown) => {
        if (method === 'client.capabilities') return { server_requests: [] }
        if (method === 'session.create') {
          return {
            session_id: 'sess-new',
            stored_session_id: 'sess-new',
            subscription_id: 'sub-1',
            info: {}
          }
        }
        if (method === 'file.attach') return { text: '[Attached: report.txt]' }
        if (method === 'prompt.submit') {
          setTimeout(() => {
            link.emitFrame({
              method: 'event',
              params: {
                type: 'message.complete',
                session_id: 'sess-new',
                admission_id: 'adm-1',
                execution_generation: 1,
                payload: { status: 'complete', text: 'done' }
              }
            })
          }, 0)
          return { status: 'started', admission_id: 'adm-1', execution_generation: 1 }
        }
        return {}
      })
      state.fetchImpl.mockResolvedValue(Response.json({ detail: 'not found' }, { status: 404 }))
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      // Ordinary draft with arbitrary title must NOT pass title on session.create
      const draft1 = newDraft('acc-r5', 'My Ordinary Chat')
      const res1 = await sendDashboardMessage(
        { accountId: 'acc-r5', op: 'sendMessage', sessionId: draft1.id, text: 'hello' },
        { onDelta: () => {} }
      )
      expect(res1.text).toBe('done')
      const createCall1 = link.call.mock.calls.find(([m]) => m === 'session.create')
      expect(createCall1?.[1]).toEqual({ profile: 'math', source: 'gui', follow_profile_config: true })
      expect(createCall1?.[1]).not.toHaveProperty('title')

      // Attachment-only send on a fresh draft must NOT send title: "" and MUST send source: 'gui'
      link.isOpen = true
      link.call.mockClear()
      const draft2 = newDraft('acc-r5')
      const res2 = await sendDashboardMessage(
        {
          accountId: 'acc-r5',
          op: 'sendMessage',
          sessionId: draft2.id,
          text: '',
          attachments: [{ name: 'report.txt', mimeType: 'text/plain', dataBase64: Buffer.from('abc').toString('base64') }]
        },
        { onDelta: () => {} }
      )
      expect(res2.text).toBe('done')
      const createCall2 = link.call.mock.calls.find(([m]) => m === 'session.create')
      expect(createCall2?.[1]).toEqual({ profile: 'math', source: 'gui', follow_profile_config: true })
      expect(createCall2?.[1]).not.toHaveProperty('title')

      // Explicit 'Bot Chat' draft preserves title: 'Bot Chat' and passes source: 'gui'
      link.isOpen = true
      link.call.mockClear()
      const botChatDraft = newDraft('acc-r5', 'Bot Chat')
      await sendDashboardMessage(
        { accountId: 'acc-r5', op: 'sendMessage', sessionId: botChatDraft.id, text: 'hi' },
        { onDelta: () => {} }
      )
      const createCall3 = link.call.mock.calls.find(([m]) => m === 'session.create')
      expect(createCall3?.[1]).toEqual({
        profile: 'math',
        source: 'gui',
        title: 'Bot Chat',
        follow_profile_config: true
      })
      expect(drafts.get('acc-r5')?.has(botChatDraft.id)).toBe(false)
    })

    it('passes title: Bot Chat when creating a Bot’s initial main conversation without a draft or legacy sessionKey', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: unknown) => {
        if (method === 'client.capabilities') return { server_requests: [] }
        if (method === 'session.list') return { scope: 'stored', sessions: [] }
        if (method === 'session.create') {
          return {
            session_id: 'sess-main-1',
            stored_session_id: 'sess-main-1',
            subscription_id: 'sub-main-1',
            info: {}
          }
        }
        if (method === 'prompt.submit') {
          setTimeout(() => {
            link.emitFrame({
              method: 'event',
              params: {
                type: 'message.complete',
                session_id: 'sess-main-1',
                admission_id: 'adm-main-1',
                execution_generation: 1,
                payload: { status: 'complete', text: 'first reply' }
              }
            })
          }, 0)
          return { status: 'started', admission_id: 'adm-main-1', execution_generation: 1 }
        }
        return {}
      })
      state.fetchImpl.mockResolvedValue(Response.json({ detail: 'not found' }, { status: 404 }))
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const res = await sendDashboardMessage(
        { accountId: 'acc-r5', op: 'sendMessage', text: 'hello new bot' },
        { onDelta: () => {} }
      )
      expect(res.text).toBe('first reply')
      const createCall = link.call.mock.calls.find(([m]) => m === 'session.create')
      expect(createCall?.[1]).toEqual({
        profile: 'math',
        source: 'gui',
        title: 'Bot Chat',
        follow_profile_config: true
      })

      // Legacy sessionKey send must still omit title so it does not claim Bot Chat
      link.isOpen = true
      link.call.mockClear()
      await sendDashboardMessage(
        { accountId: 'acc-r5', op: 'sendMessage', sessionKey: 'legacy-key-1', text: 'legacy side' },
        { onDelta: () => {} }
      )
      const legacyCreate = link.call.mock.calls.find(([m]) => m === 'session.create')
      expect(legacyCreate?.[1]).toEqual({
        profile: 'math',
        source: 'gui',
        follow_profile_config: true
      })
      expect(legacyCreate?.[1]).not.toHaveProperty('title')
    })
  })

  describe('2. WS-P0-2: matchesProfileId handles filesystem paths and rejects mismatched profiles', () => {
    it('matches undefined, direct names, default home paths, and named profile paths while rejecting mismatches', () => {
      expect(matchesProfileId(undefined, 'default')).toBe(true)
      expect(matchesProfileId(undefined, 'math')).toBe(true)
      expect(matchesProfileId('default', 'default')).toBe(true)
      expect(matchesProfileId('math', 'math')).toBe(true)
      expect(matchesProfileId('other', 'math')).toBe(false)

      // Default home paths
      expect(matchesProfileId('/Users/alice/.hermes', 'default')).toBe(true)
      expect(matchesProfileId('/Users/alice/.hermes/', 'default')).toBe(true)
      expect(matchesProfileId('C:\\Users\\alice\\.hermes', 'default')).toBe(true)
      expect(matchesProfileId('/Users/alice/.hermes', 'math')).toBe(false)

      // Named profile paths & dot-prefixed / relative path edge cases
      expect(matchesProfileId('/Users/alice/.hermes/profiles/math', 'math')).toBe(true)
      expect(matchesProfileId('/Users/alice/.hermes/profiles/math/', 'math')).toBe(true)
      expect(matchesProfileId('C:\\Users\\alice\\.hermes\\profiles\\math', 'math')).toBe(true)
      expect(matchesProfileId('profiles/math', 'math')).toBe(true)
      expect(matchesProfileId('profiles/math', 'default')).toBe(false)
      expect(matchesProfileId('/Users/alice/profiles/.hermes', 'default')).toBe(true)
      expect(matchesProfileId('/Users/alice/profiles/.hermes', '.hermes')).toBe(false)
      expect(matchesProfileId('/Users/alice/.hermes/profiles/math', 'default')).toBe(false)
      expect(matchesProfileId('/Users/alice/.hermes/profiles/other', 'math')).toBe(false)

      // Invalid values
      expect(matchesProfileId('', 'default')).toBe(false)
      expect(matchesProfileId('/', 'default')).toBe(false)
      expect(matchesProfileId(123, 'default')).toBe(false)
    })

    it('accepts path-style ref.profile_id in stopLocalDashboardTurn and rejects a different profile path', async () => {
      const link = createFakeLink()
      link.call.mockResolvedValueOnce({
        status: 'interrupted',
        interrupted: true,
        admission_id: 'adm-stop',
        execution_generation: 3,
        ref: { session_id: 'sess-stop', profile_id: '/Users/alice/.hermes/profiles/math' }
      })
      const run: Active = {
        ready: Promise.resolve(true),
        socket: link as unknown as DashboardSocket,
        runtime: 'sess-stop',
        storedSessionId: 'sess-stop',
        admissionId: 'adm-stop',
        executionGeneration: 3,
        submitted: true,
        cancelled: false,
        pending: new Map(),
        approvalQueueIds: new Map(),
        approvalGenerations: new Map(),
        toolDetails: new Map()
      }
      active.set('acc-r5', run)
      expect(await stopLocalDashboardTurn('acc-r5', run)).toBe(true)

      // Mismatched profile path must be rejected
      const link2 = createFakeLink()
      link2.call
        .mockResolvedValueOnce({
          status: 'interrupted',
          interrupted: true,
          admission_id: 'adm-stop-2',
          ref: { session_id: 'sess-stop', profile_id: '/Users/alice/.hermes/profiles/other' }
        })
        .mockResolvedValueOnce({
          status: 'interrupted',
          admission_id: 'adm-stop-2',
          ref: { session_id: 'sess-stop', profile_id: '/Users/alice/.hermes/profiles/other' }
        })
      const run2: Active = {
        ready: Promise.resolve(true),
        socket: link2 as unknown as DashboardSocket,
        runtime: 'sess-stop',
        storedSessionId: 'sess-stop',
        admissionId: 'adm-stop-2',
        executionGeneration: 3,
        submitted: true,
        cancelled: false,
        pending: new Map(),
        approvalQueueIds: new Map(),
        approvalGenerations: new Map(),
        toolDetails: new Map()
      }
      active.set('acc-r5', run2)
      expect(await stopLocalDashboardTurn('acc-r5', run2)).toBe(false)
    })
  })

  describe('3. WS-P1-4 + WS-P1-5: restored canonical clarifies and edit approvals read mounted.prompts and decide cleanly', () => {
    it('restores edit approvals dropped by approval.pending and clarifies when snapshot_required is true, then decides edit approval via mounted.prompts', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: unknown, params: unknown) => {
        const p = (params ?? {}) as Record<string, unknown>
        if (method === 'approval.pending') {
          // Canonical approval.pending omits edit payload and leaves command empty
          return {
            approvals: [{ request_id: 'apr-edit-1', command: '', description: '', choices: ['once', 'deny'] }]
          }
        }
        if (method === 'session.events.since') {
          return { events: [], snapshot_required: true }
        }
        if (method === 'session.resume') {
          expect(p.omit_messages).toBe(true)
          return {
            session_id: 'sess-can',
            stored_session_id: 'sess-can',
            subscription_id: 'sub-snap',
            running: true,
            execution_generation: 7,
            prompts: [
              {
                kind: 'approval',
                prompt_id: 'apr-edit-1',
                execution_generation: 7,
                command: '',
                description: 'Edit main.ts',
                choices: ['once', 'deny'],
                edit: { tool_name: 'patch', path: 'src/main/app.ts' }
              },
              {
                kind: 'clarify',
                prompt_id: 'clr-can-1',
                execution_generation: 7,
                question: 'Deploy to staging?',
                choices: ['Yes', 'No'],
                multi_select: false
              }
            ]
          }
        }
        if (method === 'session.detach') return { detached: true }
        if (method === 'approval.respond') {
          return { status: 'resolved', prompt_id: p.prompt_id }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const restored = await dashboardRpc({
        accountId: 'acc-r5',
        op: 'listApprovals',
        scope: { botId: 'bot-1', sessionId: 'sess-can' },
        restore: true
      }) as HermesPendingApprovals

      expect(restored.pending).toEqual([
        expect.objectContaining({
          id: 'apr-edit-1',
          approvalType: 'edit',
          title: 'Edit main.ts',
          detail: 'patch: src/main/app.ts',
          decisionOptions: ['allow_once', 'deny']
        })
      ])
      expect(restored.clarifies).toEqual([
        expect.objectContaining<Partial<HermesClarifyView>>({
          id: 'clr-can-1',
          source: 'restored',
          questions: [{ qid: 'q1', question: 'Deploy to staging?', choices: ['Yes', 'No'], multiSelect: false }]
        })
      ])
      expect(restored.waitingActions).toBeUndefined()
      expect(link.call).toHaveBeenCalledWith(
        'session.detach',
        expect.objectContaining({ session_id: 'sess-can', subscription_id: 'sub-snap' }),
        4_000
      )

      // Deciding the restored edit approval succeeds even though approval.pending dropped it!
      const decided = await dashboardRpc({
        accountId: 'acc-r5',
        op: 'decideApproval',
        scope: { botId: 'bot-1', sessionId: 'sess-can' },
        approvalRunId: restored.requestId,
        approvalId: 'apr-edit-1',
        decision: 'allow_once'
      })
      expect(decided).toEqual({ ok: true })
      expect(link.call).toHaveBeenCalledWith('approval.respond', {
        profile: 'math',
        session_id: 'sess-can',
        execution_generation: 7,
        prompt_id: 'apr-edit-1',
        choice: 'once'
      })

      // Disallowed choice ('allow_always' not in ['once', 'deny']) is rejected with 409 before mounting
      link.call.mockClear()
      await expect(dashboardRpc({
        accountId: 'acc-r5',
        op: 'decideApproval',
        scope: { botId: 'bot-1', sessionId: 'sess-can' },
        approvalRunId: restored.requestId,
        approvalId: 'apr-edit-1',
        decision: 'allow_always'
      })).rejects.toMatchObject({ status: 409 })
      expect(link.call).not.toHaveBeenCalledWith('session.resume', expect.anything(), expect.anything())

      // Gone approval (approval.pending returns empty) and dead session (4001 not_found) reject 409 without mounting session.resume
      link.call.mockClear()
      link.call.mockImplementationOnce(async () => ({ approvals: [] }))
      await expect(dashboardRpc({
        accountId: 'acc-r5',
        op: 'decideApproval',
        scope: { botId: 'bot-1', sessionId: 'sess-can' },
        approvalRunId: restored.requestId,
        approvalId: 'apr-edit-1',
        decision: 'allow_once'
      })).rejects.toMatchObject({ status: 409 })
      expect(link.call).not.toHaveBeenCalledWith('session.resume', expect.anything(), expect.anything())

      link.call.mockClear()
      link.call.mockImplementationOnce(async () => {
        throw new DashboardError('not found', 4001, 'not_found')
      })
      await expect(dashboardRpc({
        accountId: 'acc-r5',
        op: 'decideApproval',
        scope: { botId: 'bot-1', sessionId: 'sess-can' },
        approvalRunId: restored.requestId,
        approvalId: 'apr-edit-1',
        decision: 'allow_once'
      })).rejects.toMatchObject({ status: 409 })
      expect(link.call).not.toHaveBeenCalledWith('session.resume', expect.anything(), expect.anything())
    })
  })

  describe('4 & 5. WS-P1-6 + WS-P1-7: message.complete interrupted/cancelled/warning and top-level queue_held', () => {
    it('flushes partial text and throws aborted with sanitized warning on interrupted/cancelled, and reads top-level queue_held', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: unknown) => {
        if (method === 'client.capabilities') return { server_requests: [] }
        if (method === 'session.resume') {
          return {
            session_id: 'sess-int',
            stored_session_id: 'sess-int',
            subscription_id: 'sub-int',
            queue_held: true,
            info: { queue_held: false }
          }
        }
        if (method === 'prompt.submit') {
          setTimeout(() => {
            link.emitFrame({
              method: 'event',
              params: {
                type: 'message.delta',
                session_id: 'sess-int',
                admission_id: 'adm-int',
                execution_generation: 1,
                payload: { text: 'Partial answer' }
              }
            })
            link.emitFrame({
              method: 'event',
              params: {
                type: 'message.complete',
                session_id: 'sess-int',
                admission_id: 'adm-int',
                execution_generation: 1,
                payload: {
                  status: 'interrupted',
                  text: 'Partial answer...',
                  warning: 'Gateway restarting: this turn was interrupted'
                }
              }
            })
          }, 0)
          return { status: 'started', admission_id: 'adm-int', execution_generation: 1 }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const deltas: Array<{ text: string; done: boolean }> = []
      const details: HermesSessionDetails[] = []
      await expect(sendDashboardMessage(
        { accountId: 'acc-r5', op: 'sendMessage', sessionId: 'sess-int', text: 'hi' },
        {
          onDelta: p => deltas.push({ text: p.text, done: p.done }),
          onSessionDetails: (_sid, d) => details.push(d)
        }
      )).rejects.toMatchObject({
        code: 'aborted',
        message: 'Gateway restarting: this turn was interrupted'
      })

      // Top-level queue_held: true takes precedence over info.queue_held: false, and warning is published
      expect(details.some(d => d.queueHeld === true)).toBe(true)
      expect(details.some(d => d.warning === 'Gateway restarting: this turn was interrupted')).toBe(true)
      // Partial text was flushed cleanly with the gateway warning blockquote and done: false
      expect(deltas.some(d =>
        d.text === 'Partial answer...\n\n> ⚠️ Gateway restarting: this turn was interrupted' && d.done === false
      )).toBe(true)
      expect(deltas.some(d => d.done === true)).toBe(false)

      // outcome === 'cancelled' without warning falls back to '已取消发送' with code 'aborted'
      const linkCancel = createFakeLink()
      linkCancel.call.mockImplementation(async (method: unknown) => {
        if (method === 'client.capabilities') return { server_requests: [] }
        if (method === 'session.resume') {
          return { session_id: 'sess-can2', stored_session_id: 'sess-can2', subscription_id: 'sub-can2', info: {} }
        }
        if (method === 'prompt.submit') {
          setTimeout(() => {
            linkCancel.emitFrame({
              method: 'event',
              params: {
                type: 'message.complete',
                session_id: 'sess-can2',
                admission_id: 'adm-c2',
                execution_generation: 1,
                payload: { status: 'terminal', outcome: 'cancelled', text: '' }
              }
            })
          }, 0)
          return { status: 'started', admission_id: 'adm-c2', execution_generation: 1 }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValueOnce(linkCancel as unknown as DashboardSocket)
      await expect(sendDashboardMessage(
        { accountId: 'acc-r5', op: 'sendMessage', sessionId: 'sess-can2', text: 'hi' },
        { onDelta: () => {} }
      )).rejects.toMatchObject({ code: 'aborted', message: '已取消发送' })
    })

    it('surfaces non-empty warning on normal complete without silently dropping it', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: unknown) => {
        if (method === 'client.capabilities') return { server_requests: [] }
        if (method === 'session.resume') {
          return {
            session_id: 'sess-warn',
            stored_session_id: 'sess-warn',
            subscription_id: 'sub-warn',
            info: { queue_held: true }
          }
        }
        if (method === 'prompt.submit') {
          setTimeout(() => {
            link.emitFrame({
              method: 'event',
              params: {
                type: 'message.complete',
                session_id: 'sess-warn',
                admission_id: 'adm-w',
                execution_generation: 2,
                payload: {
                  status: 'complete',
                  text: 'Here is the reply.',
                  warning: 'Disk full: reply could not be saved to session history.'
                }
              }
            })
          }, 0)
          return { status: 'started', admission_id: 'adm-w', execution_generation: 2 }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const details: HermesSessionDetails[] = []
      const result = await sendDashboardMessage(
        { accountId: 'acc-r5', op: 'sendMessage', sessionId: 'sess-warn', text: 'hi' },
        { onDelta: () => {}, onSessionDetails: (_sid, d) => details.push(d) }
      )
      expect(result.warning).toBe('Disk full: reply could not be saved to session history.')
      expect(result.text).toContain('Here is the reply.')
      expect(result.text).toContain('Disk full: reply could not be saved to session history.')
      expect(details.some(d => d.warning === 'Disk full: reply could not be saved to session history.')).toBe(true)
      // Fallback to info.queue_held when top-level queue_held is absent
      expect(details.some(d => d.queueHeld === true)).toBe(true)
    })
  })

  describe('6. WS-P2-8: group pendingActions never fabricate generation 0; retry & approve require valid memberId and executionGeneration >= 1', () => {
    it('skips pending actions missing execution_generation or < 1, and rejects invalid retry/approve params', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: unknown) => {
        if (method === 'groups.state') {
          return {
            room: {
              room_id: 'room:1',
              name: 'Team',
              members: [{ member_id: 'm1', profile: 'math', handle: 'math' }]
            },
            driver_status: {
              working: false,
              blocked: true,
              pending_actions: [
                { kind: 'retry', member_id: 'm1', task_id: 't-missing' },
                { kind: 'approval', member_id: 'm1', task_id: 't-zero', execution_generation: 0 },
                { kind: 'retry', member_id: 'm1', task_id: 't-valid', execution_generation: 2 }
              ]
            }
          }
        }
        return {}
      })
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const groupState = await dashboardRpc({
        accountId: 'acc-r5',
        op: 'getGroupChatState',
        profile: 'math',
        roomId: 'room:1'
      }) as { driverStatus?: { pendingActions?: Array<{ taskId: string; executionGeneration: number }> } }

      expect(groupState.driverStatus?.pendingActions).toEqual([
        { kind: 'retry', memberId: 'm1', taskId: 't-valid', executionGeneration: 2 }
      ])

      link.call.mockClear()
      await expect(dashboardRpc({
        accountId: 'acc-r5',
        op: 'retryGroupChatTask',
        profile: 'math',
        roomId: 'room:1',
        taskId: 't1',
        memberId: '',
        executionGeneration: 1
      })).rejects.toMatchObject({ status: 400, code: 'invalid_params' })

      await expect(dashboardRpc({
        accountId: 'acc-r5',
        op: 'retryGroupChatTask',
        profile: 'math',
        roomId: 'room:1',
        taskId: 't1',
        memberId: 'm1',
        executionGeneration: 0
      })).rejects.toMatchObject({ status: 400, code: 'invalid_params' })

      await expect(dashboardRpc({
        accountId: 'acc-r5',
        op: 'approveGroupChatAction',
        profile: 'math',
        roomId: 'room:1',
        memberId: 'm1',
        taskId: 't1',
        executionGeneration: 0,
        requestId: 'req-1',
        choice: 'once'
      })).rejects.toMatchObject({ status: 400, code: 'invalid_params' })

      expect(link.call).not.toHaveBeenCalled()
    })
  })

  describe('7 & 8. WS-P2-9 + WS-P2-10: session.branch_stored omits title; listSessions clamps limit to 1..200', () => {
    it('omits title on session.branch_stored and clamps WS session.list limit to 200', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: unknown) => {
        if (method === 'session.resume') return { session_id: 'rt-p', stored_session_id: 'sess-p' }
        if (method === 'session.branch_stored') return { session_id: 'sess-b', stored_session_id: 'sess-b' }
        if (method === 'session.list') return { scope: 'stored', sessions: [] }
        return {}
      })
      state.fetchImpl.mockResolvedValue(Response.json({ detail: 'not found' }, { status: 404 }))
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      await dashboardRpc({
        accountId: 'acc-r5',
        op: 'branchStoredSession',
        parentSessionId: 'sess-p',
        title: 'Should Not Be Sent To branch_stored'
      })
      const branchCall = link.call.mock.calls.find(([m]) => m === 'session.branch_stored')
      expect(branchCall?.[1]).toEqual({ profile: 'math', parent_session_id: 'sess-p' })
      expect(branchCall?.[1]).not.toHaveProperty('title')

      // Direct listSessions clamps > 200 to 200
      link.call.mockClear()
      await listSessions('acc-r5', link as unknown as DashboardSocket, 500)
      expect(link.call).toHaveBeenCalledWith('session.list', expect.objectContaining({ limit: 200 }))

      // HTTP-404 fallback in dashboardRpc('listSessions') clamps offset + httpLimit to 200
      link.call.mockClear()
      await dashboardRpc({ accountId: 'acc-r5', op: 'listSessions', offset: 180, limit: 80 })
      expect(link.call).toHaveBeenCalledWith('session.list', expect.objectContaining({ limit: 200 }))
    })
  })

  describe('9 & 11. REST-P1-1 + REST-P1-3: getLearningNode, memoryBodyById summary without content, profile path resolution, SSH backend guard', () => {
    it('fetches full learning node content via GET /api/learning/node and maps memory bodies to read-only summary only', async () => {
      const seenUrls: string[] = []
      state.fetchImpl.mockImplementation(async (input) => {
        const url = new URL(String(input))
        seenUrls.push(`${url.pathname}${url.search}`)
        if (url.pathname === '/api/profiles') {
          return Response.json({
            profiles: [{ name: 'math', path: '/srv/custom-hermes/profiles/math' }]
          })
        }
        if (url.pathname === '/api/config') {
          return Response.json({ terminal: { backend: 'local' } })
        }
        if (url.pathname === '/api/memory') {
          return Response.json({ active: 'built-in', builtin_files: { memory: 12, user: 8 }, providers: [] })
        }
        if (url.pathname === '/api/fs/read-text') {
          return Response.json({ text: '# File content', binary: false, truncated: false })
        }
        if (url.pathname === '/api/fs/write-text') {
          return Response.json({ ok: true })
        }
        if (url.pathname === '/api/learning/graph') {
          return Response.json({
            nodes: [
              { id: 'memory:memory:0:deadbeef1234', kind: 'memory', label: 'User prefers concise replies' },
              { id: 'deploy-skill', kind: 'skill', label: 'deploy-skill' }
            ],
            memory: [
              { source: 'memory', title: 'User prefers concise replies', body: 'Truncated preview body...', fingerprint: 'deadbeef1234' }
            ]
          })
        }
        if (url.pathname === '/api/learning/node') {
          return Response.json({
            ok: true,
            id: url.searchParams.get('id'),
            kind: 'memory',
            label: 'User prefers concise replies',
            content: 'Full untruncated memory chunk content for editor prefill'
          })
        }
        return Response.json({}, { status: 404 })
      })

      const overview = await dashboardRpc({ accountId: 'acc-r5', op: 'getMemoryOverview' }) as HermesMemoryOverview
      expect(overview.filesEditable).toBe(true)
      expect(seenUrls.some(u => u.includes('/api/fs/read-text') && u.includes(encodeURIComponent('/srv/custom-hermes/profiles/math/memories/MEMORY.md')))).toBe(true)
      expect(overview.learningNodes).toEqual([
        {
          id: 'memory:memory:0:deadbeef1234',
          kind: 'memory',
          title: 'User prefers concise replies',
          summary: 'Truncated preview body...',
          editable: true
        },
        {
          id: 'deploy-skill',
          kind: 'skill',
          title: 'deploy-skill',
          summary: undefined,
          editable: true
        }
      ])
      // Truncated body must NEVER populate editable content
      expect(overview.learningNodes[0]).not.toHaveProperty('content')

      const detail = await dashboardRpc({
        accountId: 'acc-r5',
        op: 'getLearningNode',
        id: 'memory:memory:0:deadbeef1234'
      }) as HermesLearningNodeContent
      expect(detail).toEqual({
        id: 'memory:memory:0:deadbeef1234',
        kind: 'memory',
        label: 'User prefers concise replies',
        content: 'Full untruncated memory chunk content for editor prefill'
      })
      expect(seenUrls.some(u => u === '/api/learning/node?id=memory%3Amemory%3A0%3Adeadbeef1234&profile=math')).toBe(true)
    })

    it('marks filesEditable=false and skips /api/fs/read-text and /api/fs/write-text on SSH terminal backend', async () => {
      const seenPaths: string[] = []
      state.fetchImpl.mockImplementation(async (input) => {
        const url = new URL(String(input))
        seenPaths.push(url.pathname)
        if (url.pathname === '/api/profiles') return Response.json({ profiles: [{ name: 'math', path: '/home/u/.hermes/profiles/math' }] })
        if (url.pathname === '/api/config') return Response.json({ terminal: { backend: 'ssh' } })
        if (url.pathname === '/api/memory') return Response.json({ active: 'built-in', builtin_files: { memory: 10, user: 5 }, providers: [] })
        if (url.pathname === '/api/learning/graph') return Response.json({ nodes: [] })
        return Response.json({}, { status: 404 })
      })

      const overview = await dashboardRpc({ accountId: 'acc-r5', op: 'getMemoryOverview' }) as HermesMemoryOverview
      expect(overview.filesEditable).toBe(false)
      expect(overview.memoryContent).toBe('')
      expect(overview.userContent).toBe('')
      expect(seenPaths).not.toContain('/api/fs/read-text')

      await expect(dashboardRpc({
        accountId: 'acc-r5',
        op: 'saveMemoryFile',
        target: 'memory',
        content: 'test'
      })).rejects.toMatchObject({ status: 403 })
      expect(seenPaths).not.toContain('/api/fs/write-text')
    })
  })

  describe('10. REST-P1-2: uploadFilePreferringHttp falls back to WS file.attach data_url on HTTP upload-unsupported, rethrows WS -32601', () => {
    it('falls back to WS file.attach data_url when HTTP /api/chat/file-upload returns 404/405/501', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: unknown) => {
        if (method === 'client.capabilities') return { server_requests: [] }
        if (method === 'session.resume') return { session_id: 'sess-up', stored_session_id: 'sess-up', subscription_id: 'sub-up', info: {} }
        if (method === 'file.attach') return { text: '[User attached file: notes.txt]' }
        if (method === 'prompt.submit') {
          setTimeout(() => {
            link.emitFrame({
              method: 'event',
              params: {
                type: 'message.complete',
                session_id: 'sess-up',
                admission_id: 'adm-up',
                execution_generation: 1,
                payload: { status: 'complete', text: 'received' }
              }
            })
          }, 0)
          return { status: 'started', admission_id: 'adm-up', execution_generation: 1 }
        }
        return {}
      })
      state.fetchImpl.mockResolvedValue(Response.json({ detail: 'Not Found' }, { status: 404 }))
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      const res = await sendDashboardMessage(
        {
          accountId: 'acc-r5',
          op: 'sendMessage',
          sessionId: 'sess-up',
          text: 'check this',
          attachments: [{ name: 'notes.txt', mimeType: 'text/plain', dataBase64: Buffer.from('hello world').toString('base64') }]
        },
        { onDelta: () => {} }
      )
      expect(res.text).toBe('received')
      expect(link.call).toHaveBeenCalledWith(
        'file.attach',
        expect.objectContaining({
          session_id: 'sess-up',
          name: 'notes.txt',
          data_url: expect.stringMatching(/^data:text\/plain;base64,/)
        })
      )
    })

    it('rethrows when WS file.attach itself returns -32601 after HTTP upload without retrying data_url', async () => {
      const link = createFakeLink()
      link.call.mockImplementation(async (method: unknown) => {
        if (method === 'client.capabilities') return { server_requests: [] }
        if (method === 'session.resume') return { session_id: 'sess-up2', stored_session_id: 'sess-up2', subscription_id: 'sub-up2', info: {} }
        if (method === 'file.attach') throw new DashboardError('Method not found', -32601)
        return {}
      })
      state.fetchImpl.mockResolvedValue(Response.json({ ok: true, path: '/tmp/u1' }, { status: 200 }))
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)

      await expect(sendDashboardMessage(
        {
          accountId: 'acc-r5',
          op: 'sendMessage',
          sessionId: 'sess-up2',
          text: 'check this',
          attachments: [{ name: 'notes.txt', mimeType: 'text/plain', dataBase64: Buffer.from('hello').toString('base64') }]
        },
        { onDelta: () => {} }
      )).rejects.toMatchObject({ status: -32601 })
      expect(link.call.mock.calls.filter(([m]) => m === 'file.attach')).toHaveLength(1)
    })
  })

  describe('12-16. REST-P2-4, REST-P2-5, REST-P2-6, REST-P2-7, REST-P2-8', () => {
    it('REST-P2-4: searchSessions omits offset and clamps limit to 1..100', async () => {
      let seenUrl = ''
      state.fetchImpl.mockImplementation(async (input) => {
        seenUrl = String(input)
        return Response.json({ results: [{ session_id: 's1', title: 'Hit' }] })
      })
      await dashboardRpc({ accountId: 'acc-r5', op: 'searchSessions', query: 'foo', limit: 999, offset: 50 })
      const url = new URL(seenUrl)
      expect(url.pathname).toBe('/api/sessions/search')
      expect(url.searchParams.get('limit')).toBe('100')
      expect(url.searchParams.has('offset')).toBe(false)
    })

    it('REST-P2-5: activateCustomEndpoint and deleteCustomEndpoint accept colon endpoint IDs and reject traversal', async () => {
      const paths: string[] = []
      state.fetchImpl.mockImplementation(async (input) => {
        paths.push(new URL(String(input)).pathname)
        return Response.json({ ok: true })
      })
      await dashboardRpc({ accountId: 'acc-r5', op: 'activateCustomEndpoint', endpointId: 'custom:my-ep_1.0' })
      await dashboardRpc({ accountId: 'acc-r5', op: 'deleteCustomEndpoint', endpointId: 'custom:my-ep_1.0' })
      expect(paths).toEqual([
        '/api/providers/custom-endpoints/custom%3Amy-ep_1.0/activate',
        '/api/providers/custom-endpoints/custom%3Amy-ep_1.0'
      ])
      await expect(dashboardRpc({ accountId: 'acc-r5', op: 'deleteCustomEndpoint', endpointId: '..' })).rejects.toThrow()
      await expect(dashboardRpc({ accountId: 'acc-r5', op: 'deleteCustomEndpoint', endpointId: 'bad/id' })).rejects.toThrow()
    })

    it('REST-P2-6: listMessagingChannels falls back env var label -> prompt -> description', async () => {
      state.fetchImpl.mockResolvedValue(Response.json({
        platforms: [
          {
            id: 'telegram',
            name: 'Telegram',
            enabled: true,
            configured: true,
            state: 'connected',
            env_vars: [
              { key: 'K1', label: 'Explicit Label', prompt: 'Prompt 1', configured: true },
              { key: 'K2', prompt: 'Enter Bot Token', description: 'Desc 2', configured: false },
              { key: 'K3', description: 'Webhook Secret', configured: false }
            ]
          }
        ]
      }))
      const channels = await listMessagingChannels('acc-r5')
      expect(channels[0]?.envKeys).toEqual([
        { key: 'K1', configured: true, label: 'Explicit Label' },
        { key: 'K2', configured: false, label: 'Enter Bot Token' },
        { key: 'K3', configured: false, label: 'Webhook Secret' }
      ])
    })

    it('REST-P2-7: getAnalytics sums models.models[*].tool_calls or usage.tools when totals.tool_calls is absent', async () => {
      state.fetchImpl.mockImplementation(async (input) => {
        const url = new URL(String(input))
        if (url.pathname === '/api/analytics/usage') {
          return Response.json({
            totals: { total_input: 100, total_output: 50, total_api_calls: 4, total_sessions: 2 },
            tools: [{ tool: 'bash', count: 5 }, { tool: 'read', count: 3 }]
          })
        }
        if (url.pathname === '/api/analytics/models') {
          return Response.json({
            models: [
              { model: 'm1', input_tokens: 60, output_tokens: 30, api_calls: 2, sessions: 1, tool_calls: 7 },
              { model: 'm2', input_tokens: 40, output_tokens: 20, api_calls: 2, sessions: 1, tool_calls: 4 }
            ]
          })
        }
        return Response.json({}, { status: 404 })
      })
      const a1 = await dashboardRpc({ accountId: 'acc-r5', op: 'getAnalytics', days: 30 }) as HermesAnalyticsOverview
      expect(a1.totals.toolCalls).toBe(11)

      // Fallback to usage.tools when models.models is unavailable
      state.fetchImpl.mockImplementation(async (input) => {
        const url = new URL(String(input))
        if (url.pathname === '/api/analytics/usage') {
          return Response.json({
            totals: { total_input: 100, total_output: 50 },
            tools: { bash: 6, grep: 4 }
          })
        }
        return Response.json({}, { status: 404 })
      })
      const a2 = await dashboardRpc({ accountId: 'acc-r5', op: 'getAnalytics', days: 7 }) as HermesAnalyticsOverview
      expect(a2.totals.toolCalls).toBe(10)
    })

    it('REST-P2-8: cancelProviderOAuthSession derives cancelled from ok when omitted and preserves explicit boolean', async () => {
      state.fetchImpl
        .mockResolvedValueOnce(Response.json({ ok: false }))
        .mockResolvedValueOnce(Response.json({ ok: true }))
        .mockResolvedValueOnce(Response.json({ ok: true, cancelled: false }))

      expect(await dashboardRpc({ accountId: 'acc-r5', op: 'cancelProviderOAuthSession', sessionId: 's1' }))
        .toEqual({ ok: false, cancelled: false })
      expect(await dashboardRpc({ accountId: 'acc-r5', op: 'cancelProviderOAuthSession', sessionId: 's2' }))
        .toEqual({ ok: true, cancelled: true })
      expect(await dashboardRpc({ accountId: 'acc-r5', op: 'cancelProviderOAuthSession', sessionId: 's3' }))
        .toEqual({ ok: true, cancelled: false })
    })
  })
})
