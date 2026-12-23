import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DashboardError, DashboardSocket } from './hermesDashboard'
import { clearDashboardState, sendDashboardMessage, setDashboardAccess } from './hermesDashboardAccount'
import { getHermesAccountRevision, saveHermesAccount } from './hermesStore'

const mock = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => mock.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString()
  }
}))

describe('sendDashboardMessage finally conditional approval clear', () => {
  beforeEach(async () => {
    mock.dir = await mkdtemp(join(tmpdir(), 'hermes-send-approvals-'))
    clearDashboardState('*')
    await saveHermesAccount({
      accountId: 'acc-send',
      baseUrl: 'https://dash.example',
      dashboardAuth: { provider: 'basic', refreshToken: 'rt-1', profile: 'default' },
      expectedRevision: getHermesAccountRevision('acc-send')
    })
    setDashboardAccess('acc-send', { token: 'tok-1', expiresAt: Date.now() + 60_000 })
  })

  afterEach(async () => {
    clearDashboardState('*')
    vi.restoreAllMocks()
    await rm(mock.dir, { recursive: true, force: true })
  })

  it('does NOT wipe approvals/clarifies with onApprovals([]) when rejected with session-busy before acceptance', async () => {
    const fakeSocket = {
      isOpen: true,
      call: vi.fn(async (method: string) => {
        if (method === 'session.resume') {
          return {
            session_id: 'rt-busy',
            stored_session_id: 'sess-busy',
            subscription_id: 'sub-1',
            running: true
          }
        }
        return { ok: true }
      }),
      close: vi.fn(),
      onFrame: vi.fn(() => () => undefined),
      onClose: vi.fn(() => () => undefined)
    }
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValueOnce(fakeSocket as unknown as DashboardSocket)

    const onApprovals = vi.fn()
    const onActivity = vi.fn()
    await expect(
      sendDashboardMessage(
        {
          accountId: 'acc-send',
          op: 'sendMessage',
          sessionId: 'sess-busy',
          text: 'hello while busy',
          dashboardModel: null
        },
        {
          onDelta: vi.fn(),
          onApprovals,
          onActivity
        }
      )
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(DashboardError)
      expect((error as DashboardError).code).toBe('session-busy')
      return true
    })

    expect(onApprovals).not.toHaveBeenCalled()
    expect(onActivity).toHaveBeenCalledWith({ code: 'idle', busy: false, subagents: 0 }, 'sess-busy')
  })

  it('DOES emit onApprovals([], sessionId, []) in finally after an accepted turn completes', async () => {
    let frameHandler: ((packet: Record<string, unknown>) => void) | undefined
    const fakeSocket = {
      isOpen: true,
      call: vi.fn(async (method: string) => {
        if (method === 'session.resume') {
          return {
            session_id: 'rt-ok',
            stored_session_id: 'sess-ok',
            subscription_id: 'sub-2',
            running: false
          }
        }
        if (method === 'prompt.submit') {
          queueMicrotask(() => {
            frameHandler?.({
              method: 'event',
              params: {
                type: 'message.complete',
                session_id: 'rt-ok',
                admission_id: 'adm-1',
                payload: { text: 'done' }
              }
            })
          })
          return { ok: true, status: 'streaming', admission_id: 'adm-1' }
        }
        return { ok: true }
      }),
      close: vi.fn(),
      onFrame: vi.fn((fn: (packet: Record<string, unknown>) => void) => {
        frameHandler = fn
        return () => { frameHandler = undefined }
      }),
      onClose: vi.fn(() => () => undefined)
    }
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValueOnce(fakeSocket as unknown as DashboardSocket)

    const onApprovals = vi.fn()
    const result = await sendDashboardMessage(
      {
        accountId: 'acc-send',
        op: 'sendMessage',
        sessionId: 'sess-ok',
        text: 'hello accepted',
        dashboardModel: null
      },
      {
        onDelta: vi.fn(),
        onApprovals
      }
    )

    expect(result.text).toBe('done')
    expect(onApprovals).toHaveBeenCalledWith([], 'sess-ok', [])
  })

  it('uses a scaled dynamic timeout (>360s) when uploading a 21 MiB attachment over WS', async () => {
    let frameHandler: ((packet: Record<string, unknown>) => void) | undefined
    const recordedTimeouts: Array<{ method: string; timeoutMs?: number; maxFrameBytes?: number }> = []
    const fakeSocket = {
      isOpen: true,
      bufferedAmount: 0,
      call: vi.fn(async (method: string, _params?: Record<string, unknown>, timeoutMs?: number, maxFrameBytes?: number) => {
        recordedTimeouts.push({ method, timeoutMs, maxFrameBytes })
        if (method === 'session.resume') {
          return {
            session_id: 'rt-big',
            stored_session_id: 'sess-big',
            subscription_id: 'sub-big',
            running: false
          }
        }
        if (method === 'file.attach') {
          return { ref_text: '@file:/uploads/pack.zip' }
        }
        if (method === 'prompt.submit') {
          queueMicrotask(() => {
            frameHandler?.({
              method: 'event',
              params: {
                type: 'message.complete',
                session_id: 'rt-big',
                admission_id: 'adm-big',
                payload: { text: 'received' }
              }
            })
          })
          return { ok: true, status: 'streaming', admission_id: 'adm-big' }
        }
        return { ok: true }
      }),
      close: vi.fn(),
      onFrame: vi.fn((fn: (packet: Record<string, unknown>) => void) => {
        frameHandler = fn
        return () => { frameHandler = undefined }
      }),
      onClose: vi.fn(() => () => undefined)
    }
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValueOnce(fakeSocket as unknown as DashboardSocket)

    const twentyOneMbBase64 = Buffer.alloc(21 * 1024 * 1024, 0x41).toString('base64')
    const result = await sendDashboardMessage(
      {
        accountId: 'acc-send',
        op: 'sendMessage',
        sessionId: 'sess-big',
        text: 'check zip',
        attachments: [{ name: 'pack.zip', mimeType: 'application/zip', dataBase64: twentyOneMbBase64 }],
        dashboardModel: null
      },
      { onDelta: vi.fn() }
    )

    expect(result.text).toBe('received')
    const attachCall = recordedTimeouts.find(c => c.method === 'file.attach')
    expect(attachCall?.timeoutMs).toBeGreaterThan(360_000)
    expect(attachCall?.maxFrameBytes).toBe(160 * 1024 * 1024)
  })

  it('tolerates one transient gateway.ping timeout during streaming and closes only after two consecutive timeouts', async () => {
    vi.useFakeTimers()
    try {
      let frameHandler: ((packet: Record<string, unknown>) => void) | undefined
      let closeHandler: (() => void) | undefined
      let pingAttempts = 0
      const fakeSocket = {
        isOpen: true,
        bufferedAmount: 0,
        call: vi.fn(async (method: string) => {
          if (method === 'session.resume') {
            return {
              session_id: 'rt-hb',
              stored_session_id: 'sess-hb',
              subscription_id: 'sub-hb',
              running: false
            }
          }
          if (method === 'prompt.submit') {
            return { ok: true, status: 'streaming', admission_id: 'adm-hb' }
          }
          if (method === 'gateway.ping') {
            pingAttempts += 1
            if (pingAttempts === 1 || pingAttempts === 3 || pingAttempts === 4) {
              throw new DashboardError('Hermes Dashboard 请求超时', 408, 'ws-timeout')
            }
            return { ok: true }
          }
          return { ok: true }
        }),
        close: vi.fn(() => {
          fakeSocket.isOpen = false
          closeHandler?.()
        }),
        onFrame: vi.fn((fn: (packet: Record<string, unknown>) => void) => {
          frameHandler = fn
          return () => { frameHandler = undefined }
        }),
        onClose: vi.fn((fn: () => void) => {
          closeHandler = fn
          return () => { closeHandler = undefined }
        })
      }
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValueOnce(fakeSocket as unknown as DashboardSocket)

      const pending = sendDashboardMessage(
        {
          accountId: 'acc-send',
          op: 'sendMessage',
          sessionId: 'sess-hb',
          text: 'long turn',
          dashboardModel: null
        },
        { onDelta: vi.fn() }
      )
      const outcome = pending.catch(err => err)

      // 1st ping times out -> stays open
      await vi.advanceTimersByTimeAsync(20_000)
      expect(pingAttempts).toBe(1)
      expect(fakeSocket.close).not.toHaveBeenCalled()

      // 2nd ping succeeds -> resets counter
      await vi.advanceTimersByTimeAsync(20_000)
      expect(pingAttempts).toBe(2)
      expect(fakeSocket.close).not.toHaveBeenCalled()

      // 3rd ping times out -> stays open (first miss after reset)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(pingAttempts).toBe(3)
      expect(fakeSocket.close).not.toHaveBeenCalled()

      // 4th ping times out -> 2 consecutive misses -> closes socket
      await vi.advanceTimersByTimeAsync(20_000)
      expect(pingAttempts).toBe(4)
      expect(fakeSocket.close).toHaveBeenCalled()
      expect(fakeSocket.isOpen).toBe(false)

      const err = await outcome
      expect(err).toBeInstanceOf(Error)
      void frameHandler
    } finally {
      vi.useRealTimers()
    }
  })
})
