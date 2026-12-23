import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_SIDE_CHAT_TEXT_LENGTH,
  validateSideChatSendRequest,
  validateSideChatStopRequest
} from '@shared/ipc'

const {
  mockOpenFreshSendSocket,
  mockWatchDashboardBinding,
  mockAssertLoginActive,
  mockAccount,
  mockGetMetadata,
  mockCredentialOwner,
  mockRequireAccount,
  mockCurrentAccountRevision,
  mockAssertAccountRevisionCurrent,
  mockCreateSession,
  mockStreamNativeSessionTurn,
  mockLoadAccountProxyUrl
} = vi.hoisted(() => ({
  mockOpenFreshSendSocket: vi.fn(),
  mockWatchDashboardBinding: vi.fn(() => () => true),
  mockAssertLoginActive: vi.fn(),
  mockAccount: vi.fn(() => ({ dashboardProfile: 'default', dashboardGroup: 'grp-1' })),
  mockGetMetadata: vi.fn(() => ({ authMode: 'dashboard' })),
  mockCredentialOwner: vi.fn(() => 'grp-1'),
  mockRequireAccount: vi.fn(),
  mockCurrentAccountRevision: vi.fn(() => 'rev-1'),
  mockAssertAccountRevisionCurrent: vi.fn(),
  mockCreateSession: vi.fn(),
  mockStreamNativeSessionTurn: vi.fn(),
  mockLoadAccountProxyUrl: vi.fn(async () => undefined)
}))

vi.mock('./hermesDashboardCore', async () => {
  const actual = await vi.importActual<typeof import('./hermesDashboardCore')>('./hermesDashboardCore')
  return {
    ...actual,
    openFreshSendSocket: mockOpenFreshSendSocket,
    watchDashboardBinding: mockWatchDashboardBinding,
    assertLoginActive: mockAssertLoginActive,
    account: mockAccount
  }
})

vi.mock('./hermesStore', async () => {
  const actual = await vi.importActual<typeof import('./hermesStore')>('./hermesStore')
  return {
    ...actual,
    getHermesAccountMetadata: mockGetMetadata,
    credentialOwner: mockCredentialOwner
  }
})

vi.mock('./hermesClientTransport', async () => {
  const actual = await vi.importActual<typeof import('./hermesClientTransport')>('./hermesClientTransport')
  return {
    ...actual,
    requireAccount: mockRequireAccount,
    currentAccountRevision: mockCurrentAccountRevision,
    assertAccountRevisionCurrent: mockAssertAccountRevisionCurrent,
    createSession: mockCreateSession
  }
})

vi.mock('./hermesClientStream', async () => {
  const actual = await vi.importActual<typeof import('./hermesClientStream')>('./hermesClientStream')
  return {
    ...actual,
    streamNativeSessionTurn: mockStreamNativeSessionTurn
  }
})

vi.mock('../accountProxy', () => ({
  loadAccountProxyUrl: mockLoadAccountProxyUrl
}))

import { active } from './hermesDashboardCore'
import { cancelSideChatRunsForAccount, sendSideChatMessage, stopSideChatRun } from './hermesSideChat'

function createFakeSocket() {
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>()
  const closeListeners = new Set<() => void>()
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const replies: string[] = []
  let isOpen = true

  const socket = {
    get isOpen() {
      return isOpen
    },
    calls,
    replies,
    call: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params })
      if (method === 'session.create') {
        return { session_id: 'rt-side-1', stored_session_id: 'stored-side-1', subscription_id: 'sub-1' }
      }
      if (method === 'session.resume') {
        return { session_id: 'rt-side-2', stored_session_id: params.session_id, subscription_id: 'sub-2' }
      }
      if (method === 'prompt.submit') {
        return { status: 'started', admission_id: 'adm-1' }
      }
      if (method === 'prompt.cancel') {
        return { stopped: true }
      }
      return {}
    }),
    reply: vi.fn((id: string) => {
      replies.push(id)
    }),
    onFrame: vi.fn((fn: (frame: Record<string, unknown>) => void) => {
      frameListeners.add(fn)
      return () => frameListeners.delete(fn)
    }),
    onClose: vi.fn((fn: () => void) => {
      closeListeners.add(fn)
      return () => closeListeners.delete(fn)
    }),
    close: vi.fn(() => {
      if (!isOpen) return
      isOpen = false
      for (const fn of closeListeners) fn()
    }),
    emitFrame(frame: Record<string, unknown>) {
      for (const fn of frameListeners) fn(frame)
    }
  }
  return socket
}

describe('hermesSideChat validators', () => {
  it('validates sideChatSend and sideChatStop payloads', () => {
    expect(validateSideChatSendRequest({
      accountId: ' acc-1 ',
      op: 'sideChatSend',
      requestId: ' req-1 ',
      sessionId: ' sess-1 ',
      text: 'Explain this snippet',
      title: ' 侧边追问 '
    })).toEqual({
      accountId: 'acc-1',
      op: 'sideChatSend',
      requestId: 'req-1',
      sessionId: 'sess-1',
      text: 'Explain this snippet',
      title: '侧边追问'
    })

    expect(() => validateSideChatSendRequest({
      accountId: 'acc-1',
      op: 'sideChatSend',
      requestId: 'req-1',
      text: '   '
    })).toThrow(TypeError)

    expect(() => validateSideChatSendRequest({
      accountId: 'acc-1',
      op: 'sideChatSend',
      requestId: 'req-1',
      text: 'x'.repeat(MAX_SIDE_CHAT_TEXT_LENGTH + 1)
    })).toThrow(RangeError)

    expect(validateSideChatStopRequest({
      accountId: ' acc-1 ',
      op: 'sideChatStop',
      requestId: ' req-1 '
    })).toEqual({
      accountId: 'acc-1',
      op: 'sideChatStop',
      requestId: 'req-1'
    })
  })
})

describe('hermesSideChat isolated runner', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    active.clear()
    mockGetMetadata.mockReturnValue({ authMode: 'dashboard' })
    mockWatchDashboardBinding.mockReturnValue(() => true)
    mockAccount.mockReturnValue({ dashboardProfile: 'default', dashboardGroup: 'grp-1' })
    mockCredentialOwner.mockReturnValue('grp-1')
  })

  afterEach(() => {
    cancelSideChatRunsForAccount('*')
    active.clear()
  })

  it('streams a Dashboard side chat turn concurrently without touching main active map', async () => {
    const fakeMainRun = { requestId: 'main-req', cancelled: false } as unknown as NonNullable<ReturnType<typeof active.get>>
    active.set('acc-1', fakeMainRun)

    const socket = createFakeSocket()
    mockOpenFreshSendSocket.mockResolvedValue(socket)

    const deltas: Array<{ text: string; done: boolean; sessionId?: string }> = []
    const sendPromise = sendSideChatMessage(
      {
        accountId: 'acc-1',
        op: 'sideChatSend',
        requestId: 'sc-req-1',
        text: 'What does this mean?',
        title: '侧边追问'
      },
      (delta) => deltas.push({ text: delta.text, done: delta.done, sessionId: delta.sessionId })
    )

    // Wait for prompt.submit to complete so frame subscription is active.
    await vi.waitFor(() => {
      expect(socket.calls.some((c) => c.method === 'prompt.submit')).toBe(true)
    })

    // Main chat's active run must remain completely untouched.
    expect(active.get('acc-1')).toBe(fakeMainRun)

    // Simulate an approval request (should fail closed cleanly without hanging).
    socket.emitFrame({ id: 'srv-approval-1', method: 'approval', params: { session_id: 'rt-side-1' } })
    expect(socket.replies).toContain('srv-approval-1')

    // Emit streaming deltas and completion.
    socket.emitFrame({
      method: 'event',
      params: { type: 'message.delta', session_id: 'rt-side-1', admission_id: 'adm-1', payload: { text: 'Hello ' } }
    })
    socket.emitFrame({
      method: 'event',
      params: { type: 'message.delta', session_id: 'rt-side-1', admission_id: 'adm-1', payload: { text: 'world!' } }
    })
    socket.emitFrame({
      method: 'event',
      params: { type: 'message.complete', session_id: 'rt-side-1', admission_id: 'adm-1', payload: { text: 'Hello world!' } }
    })

    const result = await sendPromise
    expect(result.sessionId).toBe('stored-side-1')
    expect(result.text).toBe('Hello world!')
    expect(deltas.at(-1)).toEqual({ text: 'Hello world!', done: true, sessionId: 'stored-side-1' })
    expect(active.get('acc-1')).toBe(fakeMainRun)
  })

  it('cancels an active Dashboard side chat turn via stopSideChatRun', async () => {
    const socket = createFakeSocket()
    mockOpenFreshSendSocket.mockResolvedValue(socket)

    const sendPromise = sendSideChatMessage(
      {
        accountId: 'acc-1',
        op: 'sideChatSend',
        requestId: 'sc-req-stop',
        text: 'Long explanation'
      },
      () => undefined
    )

    await vi.waitFor(() => {
      expect(socket.calls.some((c) => c.method === 'prompt.submit')).toBe(true)
    })

    const stopRes = await stopSideChatRun('acc-1', 'sc-req-stop')
    expect(stopRes).toEqual({ stopped: true })
    await expect(sendPromise).rejects.toMatchObject({ code: 'aborted' })
    expect(socket.calls.some((c) => c.method === 'prompt.cancel')).toBe(true)
  })

  it('streams and aborts API Key side chat turns with an isolated AbortController', async () => {
    mockGetMetadata.mockReturnValue({ authMode: 'api-key' })
    mockRequireAccount.mockResolvedValue({ baseUrl: 'https://hermes.example', apiKey: 'k', model: 'm1' })
    mockCreateSession.mockResolvedValue({ id: 'api-side-1' })
    mockStreamNativeSessionTurn.mockImplementation(async (args) => {
      args.callbacks.onDelta({ messageId: 'm-1', sessionId: args.sessionId, text: 'API reply', done: true })
      return { messageId: 'm-1', sessionId: args.sessionId, text: 'API reply' }
    })

    const deltas: string[] = []
    const result = await sendSideChatMessage(
      {
        accountId: 'acc-api',
        op: 'sideChatSend',
        requestId: 'sc-api-1',
        text: 'Quick question'
      },
      (delta) => deltas.push(delta.text)
    )

    expect(result.sessionId).toBe('api-side-1')
    expect(result.text).toBe('API reply')
    expect(deltas).toEqual(['API reply'])
  })

  it('fails immediately on gateway error events and fails closed on canonical approval/clarify events', async () => {
    const socket = createFakeSocket()
    mockOpenFreshSendSocket.mockResolvedValue(socket)

    const sendPromise = sendSideChatMessage(
      {
        accountId: 'acc-1',
        op: 'sideChatSend',
        requestId: 'sc-req-err',
        text: 'Trigger error'
      },
      () => undefined
    )

    await vi.waitFor(() => {
      expect(socket.calls.some((c) => c.method === 'prompt.submit')).toBe(true)
    })

    // Canonical approval and clarify events must fail closed immediately instead of hanging.
    socket.emitFrame({
      method: 'event',
      params: {
        type: 'approval.request',
        session_id: 'rt-side-1',
        admission_id: 'adm-1',
        payload: { prompt_id: 'ap-1', execution_generation: 3, choices: ['allow_once', 'deny'] }
      }
    })
    socket.emitFrame({
      method: 'event',
      params: {
        type: 'clarify.request',
        session_id: 'rt-side-1',
        admission_id: 'adm-1',
        payload: { prompt_id: 'cl-1', execution_generation: 3 }
      }
    })

    expect(socket.calls).toContainEqual({
      method: 'approval.respond',
      params: {
        profile: 'default',
        session_id: 'rt-side-1',
        execution_generation: 3,
        prompt_id: 'ap-1',
        choice: 'deny'
      }
    })
    expect(socket.calls).toContainEqual({
      method: 'clarify.respond',
      params: {
        profile: 'default',
        session_id: 'rt-side-1',
        execution_generation: 3,
        prompt_id: 'cl-1',
        answer: ''
      }
    })

    // Gateway error event must reject promptly with the created storedSessionId attached.
    socket.emitFrame({
      method: 'event',
      params: {
        type: 'error',
        session_id: 'rt-side-1',
        admission_id: 'adm-1',
        payload: { code: 'provider_error', message: 'Upstream quota exceeded' }
      }
    })

    await expect(sendPromise).rejects.toMatchObject({
      code: 'provider_error',
      sessionId: 'stored-side-1'
    })
  })
})
