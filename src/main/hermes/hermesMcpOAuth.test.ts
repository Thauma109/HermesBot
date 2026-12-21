import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DashboardError, DashboardSocket } from './hermesDashboard'
import { clearDashboardState, setDashboardAccess } from './hermesDashboardAccount'
import { activeMcpOAuthListenerCount, closeMcpOAuthListener, startMcpOAuth } from './hermesMcpOAuth'
import { getHermesAccountRevision, saveHermesAccount } from './hermesStore'

const mock = vi.hoisted(() => ({
  dir: '',
  openExternal: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => mock.dir },
  shell: { openExternal: (...args: unknown[]) => mock.openExternal(...args) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString()
  }
}))

describe('startMcpOAuth concurrent/cleanup race & activeListeners leak', () => {
  beforeEach(async () => {
    mock.dir = await mkdtemp(join(tmpdir(), 'hermes-mcp-oauth-'))
    mock.openExternal.mockReset()
    clearDashboardState('*')
    await saveHermesAccount({
      accountId: 'acc-oauth',
      baseUrl: 'https://dash.example',
      dashboardAuth: { provider: 'basic', refreshToken: 'rt-1', profile: 'default' },
      expectedRevision: getHermesAccountRevision('acc-oauth')
    })
    setDashboardAccess('acc-oauth', { token: 'tok-1', expiresAt: Date.now() + 60_000 })
  })

  afterEach(async () => {
    clearDashboardState('*')
    vi.restoreAllMocks()
    await rm(mock.dir, { recursive: true, force: true })
  })

  it('rejects a superseded concurrent startMcpOAuth with 409 without touching activeListeners or calling openExternal', async () => {
    let releaseFirst!: (value: Record<string, unknown>) => void
    let callCount = 0
    const fakeLink = {
      isOpen: true,
      call: vi.fn(async (method: string) => {
        if (method !== 'mcp.servers.oauth.start') return { ok: true }
        callCount += 1
        if (callCount === 1) {
          return new Promise<Record<string, unknown>>((resolve) => {
            releaseFirst = resolve
          })
        }
        return {
          ok: true,
          session_id: 'sess-second',
          auth_url: 'https://auth.example/second',
          status: 'pending'
        }
      }),
      close: vi.fn(),
      onFrame: vi.fn(() => () => undefined),
      onClose: vi.fn(() => () => undefined)
    }
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(fakeLink as unknown as DashboardSocket)

    const first = startMcpOAuth('acc-oauth', 'notion')
    // Wait until first has started its socket RPC call
    await vi.waitFor(() => expect(callCount).toBe(1))

    // Second call supersedes the first pending listener
    const second = await startMcpOAuth('acc-oauth', 'notion')
    expect(second.sessionId).toBe('sess-second')
    expect(activeMcpOAuthListenerCount()).toBe(1)
    expect(mock.openExternal).toHaveBeenCalledTimes(1)
    expect(mock.openExternal).toHaveBeenCalledWith('https://auth.example/second')

    // Now the first RPC resolves late: must throw 409, must NOT overwrite/delete second's listener, must NOT open browser
    releaseFirst({
      ok: true,
      session_id: 'sess-first',
      auth_url: 'https://auth.example/first',
      status: 'pending'
    })
    await expect(first).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(DashboardError)
      expect((error as DashboardError).status).toBe(409)
      return true
    })

    expect(activeMcpOAuthListenerCount()).toBe(1)
    expect(mock.openExternal).toHaveBeenCalledTimes(1)

    closeMcpOAuthListener('acc-oauth', 'sess-second')
    expect(activeMcpOAuthListenerCount()).toBe(0)
  })

  it('rejects startMcpOAuth with 409 without leaking activeListeners when cleanup fires mid-flight', async () => {
    let releaseRpc!: (value: Record<string, unknown>) => void
    let called = false
    const fakeLink = {
      isOpen: true,
      call: vi.fn(async (method: string) => {
        if (method !== 'mcp.servers.oauth.start') return { ok: true }
        called = true
        return new Promise<Record<string, unknown>>((resolve) => {
          releaseRpc = resolve
        })
      }),
      close: vi.fn(),
      onFrame: vi.fn(() => () => undefined),
      onClose: vi.fn(() => () => undefined)
    }
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(fakeLink as unknown as DashboardSocket)

    const pending = startMcpOAuth('acc-oauth', 'github')
    await vi.waitFor(() => expect(called).toBe(true))

    clearDashboardState('acc-oauth')
    releaseRpc({
      ok: true,
      session_id: 'sess-cleaned',
      auth_url: 'https://auth.example/cleaned',
      status: 'pending'
    })

    await expect(pending).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(DashboardError)
      expect((error as DashboardError).status).toBe(409)
      return true
    })
    expect(activeMcpOAuthListenerCount()).toBe(0)
    expect(mock.openExternal).not.toHaveBeenCalled()
  })
})
