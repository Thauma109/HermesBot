import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mock = vi.hoisted(() => ({
  dir: '',
  credentialGate: null as null | (() => Promise<void>),
  refreshDashboard: vi.fn(),
  rotateDashboardCredential: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: () => mock.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))

vi.mock('../accountProxy', () => ({
  loadAccountProxyUrl: async () => undefined
}))

vi.mock('./hermesDashboard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hermesDashboard')>()
  return {
    ...actual,
    refreshDashboard: (...args: unknown[]) => mock.refreshDashboard(...args)
  }
})

vi.mock('./hermesStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hermesStore')>()
  return {
    ...actual,
    getDashboardCredentialAsync: async (id: string) => {
      if (mock.credentialGate) await mock.credentialGate()
      return actual.getDashboardCredential(id)
    },
    rotateDashboardCredential: async (id: string, revision: symbol, next: Parameters<typeof actual.rotateDashboardCredential>[2]) => {
      mock.rotateDashboardCredential(id, next)
      return actual.rotateDashboardCredential(id, revision, next)
    }
  }
})

import { DashboardError } from './hermesDashboard'
import { access, clearDashboardState, onDashboard, setDashboardAccess } from './hermesDashboardCore'
import { getHermesAccountRevision, saveHermesAccount } from './hermesStore'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('Dashboard token refresh concurrency (C7)', () => {
  beforeEach(async () => {
    mock.dir = await mkdtemp(join(tmpdir(), 'hermes-c7-'))
    mock.credentialGate = null
    mock.refreshDashboard.mockReset()
    mock.rotateDashboardCredential.mockReset()
  })

  afterEach(async () => {
    clearDashboardState('acct-owner')
    clearDashboardState('acct-child')
    await rm(mock.dir, { recursive: true, force: true })
  })

  it('coalesces concurrent access calls even while getDashboardCredentialAsync is still awaiting', async () => {
    await saveHermesAccount({
      accountId: 'acct-owner',
      baseUrl: 'https://hermes.example',
      dashboardAuth: { provider: 'basic', refreshToken: 'rt-1', profile: 'default' },
      expectedRevision: getHermesAccountRevision('acct-owner')
    })

    const credGate = deferred<void>()
    mock.credentialGate = () => credGate.promise
    mock.refreshDashboard.mockResolvedValue({
      access: { token: 'tok-fresh', expiresAt: Date.now() + 300_000 },
      credential: { provider: 'basic', refreshToken: 'rt-2', profile: 'default' }
    })

    const p1 = access('acct-owner', false, { baseUrl: 'https://hermes.example', owner: 'acct-owner' })
    const p2 = access('acct-owner', false, { baseUrl: 'https://hermes.example', owner: 'acct-owner' })

    credGate.resolve()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.token).toBe('tok-fresh')
    expect(r2.token).toBe('tok-fresh')
    expect(mock.refreshDashboard).toHaveBeenCalledTimes(1)
  })

  it('does not trigger a second refresh when a second 401 caller enters retry after the first already rotated the token', async () => {
    await saveHermesAccount({
      accountId: 'acct-owner',
      baseUrl: 'https://hermes.example',
      dashboardAuth: { provider: 'basic', refreshToken: 'rt-1', profile: 'default' },
      expectedRevision: getHermesAccountRevision('acct-owner')
    })
    setDashboardAccess('acct-owner', { token: 'tok-stale', expiresAt: Date.now() + 300_000 })

    mock.refreshDashboard.mockResolvedValue({
      access: { token: 'tok-rotated', expiresAt: Date.now() + 300_000 },
      credential: { provider: 'basic', refreshToken: 'rt-2', profile: 'default' }
    })

    const callerBHold = deferred<void>()
    let aFinished = false

    const callerA = onDashboard('acct-owner', async (_base, token) => {
      if (token === 'tok-stale') throw new DashboardError('Unauthorized', 401)
      aFinished = true
      return `A:${token}`
    }, undefined, undefined, { baseUrl: 'https://hermes.example', owner: 'acct-owner' })

    const callerB = onDashboard('acct-owner', async (_base, token) => {
      if (token === 'tok-stale') {
        await callerBHold.promise
        throw new DashboardError('Unauthorized', 401)
      }
      return `B:${token}`
    }, undefined, undefined, { baseUrl: 'https://hermes.example', owner: 'acct-owner' })

    expect(await callerA).toBe('A:tok-rotated')
    expect(aFinished).toBe(true)
    expect(mock.refreshDashboard).toHaveBeenCalledTimes(1)

    // Caller B now fails with 401 on the old `tok-stale` AFTER Caller A already rotated to `tok-rotated`.
    callerBHold.resolve()
    expect(await callerB).toBe('B:tok-rotated')
    // Must reuse `tok-rotated` from cache without submitting `rt-2` for a redundant second refresh.
    expect(mock.refreshDashboard).toHaveBeenCalledTimes(1)
  })

  it('cleans up the in-flight refresh slot on failure so a subsequent caller can retry', async () => {
    await saveHermesAccount({
      accountId: 'acct-owner',
      baseUrl: 'https://hermes.example',
      dashboardAuth: { provider: 'basic', refreshToken: 'rt-1', profile: 'default' },
      expectedRevision: getHermesAccountRevision('acct-owner')
    })

    mock.refreshDashboard
      .mockRejectedValueOnce(new DashboardError('Temporary network failure', 502))
      .mockResolvedValueOnce({
        access: { token: 'tok-recovered', expiresAt: Date.now() + 300_000 },
        credential: { provider: 'basic', refreshToken: 'rt-2', profile: 'default' }
      })

    await expect(
      access('acct-owner', false, { baseUrl: 'https://hermes.example', owner: 'acct-owner' })
    ).rejects.toThrow('Temporary network failure')

    const recovered = await access('acct-owner', false, { baseUrl: 'https://hermes.example', owner: 'acct-owner' })
    expect(recovered.token).toBe('tok-recovered')
    expect(mock.refreshDashboard).toHaveBeenCalledTimes(2)
  })
})
