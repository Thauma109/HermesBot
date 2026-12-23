import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesMainEvent } from '@shared/ipc'
import { invalidateHermesLogin } from './hermesLogin'
import { buildSideChatPrompt, deriveSideChatTitle, useSideChatStore } from './sideChatStore'

describe('sideChatStore', () => {
  let rpcMock: ReturnType<typeof vi.fn>
  let eventListener: ((event: HermesMainEvent) => void) | undefined

  beforeEach(() => {
    eventListener = undefined
    rpcMock = vi.fn(async () => ({ ok: true, data: {} }))
    vi.stubGlobal('window', {
      electron: {
        hermes: {
          rpc: rpcMock,
          onEvent: vi.fn((listener: (event: HermesMainEvent) => void) => {
            eventListener = listener
            return () => {
              if (eventListener === listener) eventListener = undefined
            }
          })
        }
      }
    })
    useSideChatStore.getState().resetForTests()
  })

  afterEach(() => {
    useSideChatStore.getState().resetForTests()
    vi.unstubAllGlobals()
  })

  it('builds a concise snippet context prompt only on the first turn in snippet mode', () => {
    const anchor = {
      messageId: 'm1',
      quote: 'const x = 42',
      messageText: 'Here is a much longer message explaining how the constant works in detail:\n\nconst x = 42\n\nAnd more context afterwards.'
    }
    const first = buildSideChatPrompt('Why 42?', anchor, 'snippet', true)
    expect(first).toContain('Selected passage:')
    expect(first).toContain('const x = 42')
    expect(first).toContain('Why 42?')

    // Subsequent turns and branch mode send the bare user question.
    expect(buildSideChatPrompt('Follow up', anchor, 'snippet', false)).toBe('Follow up')
    expect(buildSideChatPrompt('Why 42?', anchor, 'branch', true)).toBe('Why 42?')
  })

  it('derives clean single-line session titles', () => {
    expect(deriveSideChatTitle([
      { id: 'u1', role: 'user', text: '  Explain   this\nregex  ', createdAt: 1 }
    ])).toBe('Explain this regex')
  })

  it('streams isolated sideChatStream deltas and keeps the sub-chat session on close', async () => {
    let resolveRpc!: (val: unknown) => void
    rpcMock.mockImplementation((req: { op: string }) => {
      if (req.op === 'sideChatSend') {
        return new Promise((resolve) => { resolveRpc = resolve })
      }
      return Promise.resolve({ ok: true, data: {} })
    })

    useSideChatStore.getState().openSideChat({
      botId: 'bot-1',
      accountId: 'acc-1',
      anchor: { messageId: 'm1', quote: 'E = mc^2', sourceSessionId: 'main-s1', canBranch: true }
    })

    const sendPromise = useSideChatStore.getState().sendMessage('Explain simply')
    const reqId = useSideChatStore.getState().activeRequestId!
    expect(reqId).toBeTruthy()
    expect(useSideChatStore.getState().streaming).toBe(true)

    // Foreign requestId events must be ignored.
    eventListener?.({
      type: 'sideChatStream',
      accountId: 'acc-1',
      requestId: 'other-req',
      sessionId: 'wrong-sess',
      messageId: 'wrong-msg',
      text: 'Should be ignored',
      done: false
    })
    expect(useSideChatStore.getState().messages.at(-1)?.text).toBe('')

    // Matching requestId updates the streaming assistant reply.
    eventListener?.({
      type: 'sideChatStream',
      accountId: 'acc-1',
      requestId: reqId,
      sessionId: 'sub-side-1',
      messageId: 'srv-msg-1',
      text: 'Energy equals mass times c squared.',
      done: false
    })
    expect(useSideChatStore.getState().messages.at(-1)?.text).toBe('Energy equals mass times c squared.')
    expect(useSideChatStore.getState().sessionId).toBe('sub-side-1')

    resolveRpc({ ok: true, data: { messageId: 'srv-msg-1', sessionId: 'sub-side-1', text: 'Energy equals mass times c squared.' } })
    expect(await sendPromise).toBe(true)
    expect(useSideChatStore.getState().streaming).toBe(false)

    // Closing keeps the gateway sub-chat session intact (never calls deleteSession).
    rpcMock.mockClear()
    useSideChatStore.getState().closeSideChat()
    expect(rpcMock).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'deleteSession' }))
  })

  it('branches parent session before first turn when contextMode is branch', async () => {
    rpcMock.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'branchStoredSession') {
        return { ok: true, data: { sessionId: 'branched-side-1' } }
      }
      if (req.op === 'sideChatSend') {
        return { ok: true, data: { messageId: 'a1', sessionId: 'branched-side-1', text: 'With full context' } }
      }
      return { ok: true, data: {} }
    })

    useSideChatStore.getState().openSideChat({
      botId: 'bot-1',
      accountId: 'acc-1',
      anchor: {
        messageId: 'hermes_42',
        storedRowId: 42,
        quote: 'step 3',
        sourceSessionId: 'main-session-1',
        canBranch: true
      }
    })
    useSideChatStore.getState().setContextMode('branch')
    expect(useSideChatStore.getState().contextMode).toBe('branch')

    const ok = await useSideChatStore.getState().sendMessage('Explain step 3 with earlier context')
    expect(ok).toBe(true)
    expect(rpcMock).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acc-1',
      op: 'branchStoredSession',
      parentSessionId: 'main-session-1',
      throughMessageId: 42,
      title: '侧边追问 · Explain step 3 with earlier context'
    }))
    expect(rpcMock).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acc-1',
      op: 'sideChatSend',
      sessionId: 'branched-side-1',
      text: 'Explain step 3 with earlier context'
    }))
  })

  it('prefers storedSessionId returned by branchStoredSession', async () => {
    rpcMock.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'branchStoredSession') {
        return { ok: true, data: { sessionId: 'runtime-1', storedSessionId: 'stored-branch-1' } }
      }
      if (req.op === 'sideChatSend') {
        return { ok: true, data: { messageId: 'a1', sessionId: 'stored-branch-1', text: 'Ok' } }
      }
      return { ok: true, data: {} }
    })

    useSideChatStore.getState().openSideChat({
      botId: 'bot-1',
      accountId: 'acc-1',
      anchor: { messageId: 'hermes_5', storedRowId: 5, quote: 'q', sourceSessionId: 'main-1', canBranch: true }
    })
    useSideChatStore.getState().setContextMode('branch')
    await useSideChatStore.getState().sendMessage('Explain')
    expect(rpcMock).toHaveBeenCalledWith(expect.objectContaining({
      op: 'sideChatSend',
      sessionId: 'stored-branch-1'
    }))
  })

  it('does not let a stopped turn clobber a newly started turn when its RPC settles late', async () => {
    let resolveFirst!: (val: unknown) => void
    let resolveSecond!: (val: unknown) => void
    let sendCount = 0
    rpcMock.mockImplementation((req: { op: string }) => {
      if (req.op === 'sideChatSend') {
        sendCount += 1
        return new Promise((resolve) => {
          if (sendCount === 1) resolveFirst = resolve
          else resolveSecond = resolve
        })
      }
      return Promise.resolve({ ok: true, data: {} })
    })

    useSideChatStore.getState().openSideChat({ botId: 'bot-1', accountId: 'acc-1' })
    const firstTurn = useSideChatStore.getState().sendMessage('First question')
    await useSideChatStore.getState().stopStreaming()
    expect(useSideChatStore.getState().streaming).toBe(false)

    // Immediately start a second turn before the first RPC settles.
    const secondTurn = useSideChatStore.getState().sendMessage('Second question')
    const secondReqId = useSideChatStore.getState().activeRequestId!
    expect(useSideChatStore.getState().streaming).toBe(true)

    // First turn finally settles as aborted.
    resolveFirst({ ok: false, code: 'aborted', sessionId: 'temp-late-1', message: '已停止回复' })
    expect(await firstTurn).toBe(false)

    // Second turn must still be active and unaffected.
    expect(useSideChatStore.getState().streaming).toBe(true)
    expect(useSideChatStore.getState().activeRequestId).toBe(secondReqId)

    eventListener?.({
      type: 'sideChatStream',
      accountId: 'acc-1',
      requestId: secondReqId,
      sessionId: 'temp-second-1',
      messageId: 'srv-2',
      text: 'Second answer',
      done: false
    })
    expect(useSideChatStore.getState().messages.at(-1)?.text).toBe('Second answer')

    resolveSecond({ ok: true, data: { messageId: 'srv-2', sessionId: 'temp-second-1', text: 'Second answer' } })
    expect(await secondTurn).toBe(true)
    expect(useSideChatStore.getState().streaming).toBe(false)
  })

  it('stops active stream without deleting the session when closing mid-stream', async () => {
    rpcMock.mockImplementation((req: { op: string }) => {
      if (req.op === 'sideChatSend') {
        return new Promise(() => undefined)
      }
      return Promise.resolve({ ok: true, data: { stopped: true } })
    })

    useSideChatStore.getState().openSideChat({ botId: 'bot-1', accountId: 'acc-1' })
    void useSideChatStore.getState().sendMessage('Streaming question')
    const reqId = useSideChatStore.getState().activeRequestId!
    eventListener?.({
      type: 'sideChatStream',
      accountId: 'acc-1',
      requestId: reqId,
      sessionId: 'sub-mid-stream',
      messageId: 'm1',
      text: 'Partial',
      done: false
    })

    useSideChatStore.getState().closeSideChat()
    expect(rpcMock).toHaveBeenCalledWith({
      accountId: 'acc-1',
      op: 'sideChatStop',
      requestId: reqId
    })
    expect(rpcMock).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'deleteSession' }))
  })

  it('closes and resets side chat cleanly when login changes', () => {
    useSideChatStore.getState().openSideChat({ botId: 'bot-1', accountId: 'acc-1' })
    expect(useSideChatStore.getState().open).toBe(true)

    invalidateHermesLogin(['acc-1'])
    expect(useSideChatStore.getState().open).toBe(false)
    expect(useSideChatStore.getState().botId).toBeNull()
  })
})
