import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString()
  }
}))
vi.mock('../accountProxy', () => ({ loadAccountProxyUrl: async () => undefined }))

import * as hermesStore from './hermesStore'
import { DashboardError, DashboardSocket } from './hermesDashboard'
import {
  accessCache,
  clearDashboardState,
  externalSteers,
  liveStudyFiles,
  modelCatalogs,
  profileSettingsWrites,
  recentToolPages,
  restoredApprovals,
  setDashboardAccess,
  socketsAwaitingCorrection,
  toolPageReads
} from './hermesDashboardCore'
import { listRestoredApprovals, restoredClarifyBindings } from './hermesDashboardApprovals'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(() => {
  clearDashboardState('*')
  vi.restoreAllMocks()
})

describe('GW-1: clearDashboardState respects ownerStale for sibling profiles', () => {
  const owner = ':gateway:group-1'
  const accA = 'acc-a'
  const accB = 'acc-b'

  function seedSharedGroupState(ownerRev: symbol, revA: symbol, revB: symbol) {
    setDashboardAccess(accA, { token: 'shared-token', expiresAt: Date.now() + 300_000 })

    modelCatalogs.set(accA, {
      owner,
      current: () => true,
      expiresAt: Date.now() + 60_000,
      work: Promise.resolve({ options: [] })
    })
    modelCatalogs.set(accB, {
      owner,
      current: () => true,
      expiresAt: Date.now() + 60_000,
      work: Promise.resolve({ options: [] })
    })

    recentToolPages.set('tp-a', {
      accountId: accA, owner, sessionId: 's-a', current: () => true, until: Date.now() + 60_000, rows: [], length: 0
    })
    recentToolPages.set('tp-b', {
      accountId: accB, owner, sessionId: 's-b', current: () => true, until: Date.now() + 60_000, rows: [], length: 0
    })

    toolPageReads.set('tpr-a', {
      accountId: accA, owner, sessionId: 's-a', current: () => true, work: Promise.resolve([])
    })
    toolPageReads.set('tpr-b', {
      accountId: accB, owner, sessionId: 's-b', current: () => true, work: Promise.resolve([])
    })

    liveStudyFiles.set('msg-a', {
      accountId: accA, owner, revision: revA, ownerRevision: ownerRev, sessionId: 's-a', paths: ['/a.md']
    })
    liveStudyFiles.set('msg-b', {
      accountId: accB, owner, revision: revB, ownerRevision: ownerRev, sessionId: 's-b', paths: ['/b.md']
    })

    const sockA = { close: vi.fn() } as unknown as DashboardSocket
    const sockB = { close: vi.fn() } as unknown as DashboardSocket
    socketsAwaitingCorrection.set(sockA, { accountId: accA, owner })
    socketsAwaitingCorrection.set(sockB, { accountId: accB, owner })

    externalSteers.set('steer-a', { accountId: accA, owner, tail: Promise.resolve() })
    externalSteers.set('steer-b', { accountId: accB, owner, tail: Promise.resolve() })

    profileSettingsWrites.set('write-a', { accountId: accA, owner, work: Promise.resolve() })
    profileSettingsWrites.set('write-b', { accountId: accB, owner, work: Promise.resolve() })

    restoredApprovals.set('ra-a', {
      accountId: accA, owner, requestId: 'req-a', scope: { botId: 'bot-a', sessionId: 's-a' },
      revision: revA, ownerRevision: ownerRev, expiresAt: Date.now() + 60_000
    })
    restoredApprovals.set('ra-b', {
      accountId: accB, owner, requestId: 'req-b', scope: { botId: 'bot-b', sessionId: 's-b' },
      revision: revB, ownerRevision: ownerRev, expiresAt: Date.now() + 60_000
    })

    return { sockA, sockB }
  }

  it('preserves sibling account B state when clearing account A with an active sibling in the same dashboardGroup', () => {
    const ownerRev = Symbol('owner-rev')
    const revA = Symbol('rev-a')
    const revB = Symbol('rev-b')
    vi.spyOn(hermesStore, 'credentialOwner').mockImplementation(id => (id === accA || id === accB ? owner : id))
    vi.spyOn(hermesStore, 'getHermesAccountRevision').mockImplementation(id =>
      id === owner ? ownerRev : id === accA ? revA : revB
    )
    vi.spyOn(hermesStore, 'listHermesAccountRecords').mockReturnValue([
      {
        accountId: accB,
        baseUrl: 'https://dash.example',
        authMode: 'dashboard',
        dashboardGroup: owner,
        dashboardProfile: 'beta',
        hasApiKey: false,
        updatedAtMs: 1
      }
    ])

    const { sockA, sockB } = seedSharedGroupState(ownerRev, revA, revB)

    clearDashboardState(accA, owner)

    // Account A state must be completely cleared.
    expect(modelCatalogs.has(accA)).toBe(false)
    expect(recentToolPages.has('tp-a')).toBe(false)
    expect(toolPageReads.has('tpr-a')).toBe(false)
    expect(liveStudyFiles.has('msg-a')).toBe(false)
    expect(socketsAwaitingCorrection.has(sockA)).toBe(false)
    expect(sockA.close).toHaveBeenCalledOnce()
    expect(externalSteers.has('steer-a')).toBe(false)
    expect(profileSettingsWrites.has('write-a')).toBe(false)
    expect(restoredApprovals.has('ra-a')).toBe(false)

    // Sibling account B and shared owner access must remain intact.
    expect(accessCache.has(owner)).toBe(true)
    expect(modelCatalogs.has(accB)).toBe(true)
    expect(recentToolPages.has('tp-b')).toBe(true)
    expect(toolPageReads.has('tpr-b')).toBe(true)
    expect(liveStudyFiles.has('msg-b')).toBe(true)
    expect(socketsAwaitingCorrection.has(sockB)).toBe(true)
    expect(sockB.close).not.toHaveBeenCalled()
    expect(externalSteers.has('steer-b')).toBe(true)
    expect(profileSettingsWrites.has('write-b')).toBe(true)
    expect(restoredApprovals.has('ra-b')).toBe(true)
  })

  it.each(['forceOwner', 'idEqualsOwner', 'noActiveSiblings', 'ownerRevisionChanged'] as const)(
    'clears all group entries including sibling B when %s triggers ownerStale',
    mode => {
      let ownerRev = Symbol('owner-rev-1')
      const revA = Symbol('rev-a')
      const revB = Symbol('rev-b')
      vi.spyOn(hermesStore, 'credentialOwner').mockImplementation(id => (id === accA || id === accB ? owner : id))
      vi.spyOn(hermesStore, 'getHermesAccountRevision').mockImplementation(id =>
        id === owner ? ownerRev : id === accA ? revA : revB
      )
      vi.spyOn(hermesStore, 'listHermesAccountRecords').mockReturnValue(
        mode === 'noActiveSiblings'
          ? []
          : [
              {
                accountId: accB,
                baseUrl: 'https://dash.example',
                authMode: 'dashboard',
                dashboardGroup: owner,
                dashboardProfile: 'beta',
                hasApiKey: false,
                updatedAtMs: 1
              }
            ]
      )

      const { sockA, sockB } = seedSharedGroupState(ownerRev, revA, revB)

      if (mode === 'ownerRevisionChanged') {
        ownerRev = Symbol('owner-rev-2')
      }

      if (mode === 'forceOwner') {
        clearDashboardState(accA, owner, true)
      } else if (mode === 'idEqualsOwner') {
        clearDashboardState(owner, owner)
      } else {
        clearDashboardState(accA, owner)
      }

      expect(accessCache.has(owner)).toBe(false)
      expect(modelCatalogs.size).toBe(0)
      expect(recentToolPages.size).toBe(0)
      expect(toolPageReads.size).toBe(0)
      expect(liveStudyFiles.size).toBe(0)
      expect(socketsAwaitingCorrection.size).toBe(0)
      expect(sockA.close).toHaveBeenCalledOnce()
      expect(sockB.close).toHaveBeenCalledOnce()
      expect(externalSteers.size).toBe(0)
      expect(profileSettingsWrites.size).toBe(0)
      expect(restoredApprovals.size).toBe(0)
    }
  )

  it('triggers ownerStale and clears owner shared state when only the cleared account accA remains in listHermesAccountRecords', () => {
    const ownerRev = Symbol('owner-rev-last')
    const revA = Symbol('rev-a-last')
    const revB = Symbol('rev-b-last')
    vi.spyOn(hermesStore, 'credentialOwner').mockImplementation(id => (id === accA || id === accB ? owner : id))
    vi.spyOn(hermesStore, 'getHermesAccountRevision').mockImplementation(id =>
      id === owner ? ownerRev : id === accA ? revA : revB
    )
    // accA is the sole remaining record in the dashboard group (not yet removed from store).
    vi.spyOn(hermesStore, 'listHermesAccountRecords').mockReturnValue([
      {
        accountId: accA,
        baseUrl: 'https://dash.example',
        authMode: 'dashboard',
        dashboardGroup: owner,
        dashboardProfile: 'alpha',
        hasApiKey: false,
        updatedAtMs: 1
      }
    ])

    const { sockA, sockB } = seedSharedGroupState(ownerRev, revA, revB)

    clearDashboardState(accA, owner)

    expect(accessCache.has(owner)).toBe(false)
    expect(modelCatalogs.size).toBe(0)
    expect(recentToolPages.size).toBe(0)
    expect(toolPageReads.size).toBe(0)
    expect(liveStudyFiles.size).toBe(0)
    expect(socketsAwaitingCorrection.size).toBe(0)
    expect(sockA.close).toHaveBeenCalledOnce()
    expect(sockB.close).toHaveBeenCalledOnce()
    expect(externalSteers.size).toBe(0)
    expect(profileSettingsWrites.size).toBe(0)
    expect(restoredApprovals.size).toBe(0)
  })
})

describe('GW-5: listRestoredApprovals rejects stale responses after account revision changes', () => {
  const accountId = 'acc-approvals'
  const owner = ':gateway:approvals'
  const scope = { botId: 'bot-1', sessionId: 'sess-1', sessionKey: 'key-1' }

  function setupMockAccount(getRev: () => symbol, getOwnerRev: () => symbol) {
    vi.spyOn(hermesStore, 'credentialOwner').mockReturnValue(owner)
    vi.spyOn(hermesStore, 'getHermesAccountRevision').mockImplementation(id =>
      id === owner ? getOwnerRev() : getRev()
    )
    vi.spyOn(hermesStore, 'getHermesAccountMetadata').mockReturnValue({
      accountId,
      baseUrl: 'https://dash.example',
      authMode: 'dashboard',
      dashboardGroup: owner,
      dashboardProfile: 'default',
      hasApiKey: false,
      updatedAtMs: 1
    })
    vi.spyOn(hermesStore, 'listHermesAccountRecords').mockReturnValue([
      {
        accountId,
        baseUrl: 'https://dash.example',
        authMode: 'dashboard',
        dashboardGroup: owner,
        dashboardProfile: 'default',
        hasApiKey: false,
        updatedAtMs: 1
      }
    ])
  }

  it('throws and leaves new-login restoredApprovals and restoredClarifyBindings untouched when revision changes mid-flight', async () => {
    let accountRev = Symbol('rev-v1')
    let ownerRev = Symbol('owner-rev-v1')
    setupMockAccount(() => accountRev, () => ownerRev)
    setDashboardAccess(accountId, { token: 'tok-v1', expiresAt: Date.now() + 300_000 })

    const approvalGate = deferred<Record<string, unknown>>()
    const fakeSocket = {
      open: true,
      isOpen: true,
      call: vi.fn(async (method: string) => {
        if (method === 'approval.pending') return approvalGate.promise
        if (method === 'session.active_list') {
          return { sessions: [{ id: 'sess-1', session_key: 'sess-1', status: 'waiting' }] }
        }
        if (method === 'session.events.since') {
          return {
            events: [
              {
                type: 'clarify.request',
                session_id: 'sess-1',
                payload: {
                  prompt_id: 'old-clarify',
                  kind: 'clarify',
                  questions: [{ qid: 'q1', question: 'Old question?' }]
                }
              }
            ]
          }
        }
        return {}
      }),
      close: vi.fn(),
      onClose: vi.fn(() => () => {}),
      onFrame: vi.fn(() => () => {}),
      onEvent: vi.fn(() => () => {})
    } as unknown as DashboardSocket
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(fakeSocket)

    const inFlight = listRestoredApprovals(accountId, scope)
    await vi.waitFor(() => {
      expect(fakeSocket.call).toHaveBeenCalledWith('approval.pending', expect.objectContaining({ session_id: 'sess-1' }), 8_000)
    })

    // Simulate re-login: bump revision and seed fresh login's restored approval + clarify state.
    accountRev = Symbol('rev-v2')
    ownerRev = Symbol('owner-rev-v2')
    const approvalKey = JSON.stringify([accountId, scope.botId, scope.sessionId, scope.sessionKey])
    const freshApproval = {
      accountId,
      owner,
      requestId: 'fresh-req-v2',
      scope,
      revision: accountRev,
      ownerRevision: ownerRev,
      expiresAt: Date.now() + 60_000
    }
    restoredApprovals.set(approvalKey, freshApproval)
    const freshClarifyKey = JSON.stringify([accountId, 'fresh-clarify-v2'])
    const freshClarify = {
      accountId,
      owner,
      clarifyId: 'fresh-clarify-v2',
      sessionId: scope.sessionId,
      revision: accountRev,
      ownerRevision: ownerRev,
      expiresAt: Date.now() + 60_000
    }
    restoredClarifyBindings.set(freshClarifyKey, freshClarify)

    // Release stale v1 response containing approvals: [] and old clarify replay.
    approvalGate.resolve({ approvals: [] })

    await expect(inFlight).rejects.toThrow(DashboardError)
    await expect(inFlight).rejects.toThrow('Hermes 连接已更改，请刷新')

    // Old clarify must NOT be written; fresh login's bindings must remain intact.
    expect(restoredClarifyBindings.has(JSON.stringify([accountId, 'old-clarify']))).toBe(false)
    expect(restoredClarifyBindings.get(freshClarifyKey)).toBe(freshClarify)
    expect(restoredApprovals.get(approvalKey)).toBe(freshApproval)
  })

  it('records restoredClarifyBindings and clears empty restoredApprovals normally when revision stays current', async () => {
    const accountRev = Symbol('rev-steady')
    const ownerRev = Symbol('owner-rev-steady')
    setupMockAccount(() => accountRev, () => ownerRev)
    setDashboardAccess(accountId, { token: 'tok-steady', expiresAt: Date.now() + 300_000 })

    const fakeSocket = {
      open: true,
      isOpen: true,
      call: vi.fn(async (method: string) => {
        if (method === 'approval.pending') return { approvals: [] }
        if (method === 'session.active_list') {
          return { sessions: [{ id: 'sess-1', session_key: 'sess-1', status: 'waiting' }] }
        }
        if (method === 'session.events.since') {
          return {
            events: [
              {
                type: 'clarify.request',
                session_id: 'sess-1',
                payload: {
                  prompt_id: 'current-clarify',
                  kind: 'clarify',
                  questions: [{ qid: 'q1', question: 'Pick one?' }]
                }
              }
            ]
          }
        }
        return {}
      }),
      close: vi.fn(),
      onClose: vi.fn(() => () => {}),
      onFrame: vi.fn(() => () => {}),
      onEvent: vi.fn(() => () => {})
    } as unknown as DashboardSocket
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(fakeSocket)

    const approvalKey = JSON.stringify([accountId, scope.botId, scope.sessionId, scope.sessionKey])
    restoredApprovals.set(approvalKey, {
      accountId,
      owner,
      requestId: 'stale-empty-req',
      scope,
      revision: accountRev,
      ownerRevision: ownerRev,
      expiresAt: Date.now() + 60_000
    })

    const result = await listRestoredApprovals(accountId, scope)

    expect(result.pending).toEqual([])
    expect(result.clarifies?.map(item => item.id)).toEqual(['current-clarify'])
    expect(restoredApprovals.has(approvalKey)).toBe(false)
    expect(restoredClarifyBindings.get(JSON.stringify([accountId, 'current-clarify']))).toMatchObject({
      accountId,
      owner,
      clarifyId: 'current-clarify',
      revision: accountRev,
      ownerRevision: ownerRev
    })
  })
})
