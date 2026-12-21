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
})
