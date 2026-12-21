import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as hermesDashboard from './hermesDashboard'
import type { DashboardAdminContext } from './hermesDashboardAdmin'
import { modelCatalogs } from './hermesDashboardCore'
import { handleMemoryAdminRpc } from './hermesDashboardMemory'
import { bindDashboardProfiles, credentialOwner, getHermesAccountRevision, saveHermesAccount } from './hermesStore'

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

describe('updateProfileModel modelCatalogs invalidation', () => {
  beforeEach(async () => {
    mock.dir = await mkdtemp(join(tmpdir(), 'hermes-memory-model-'))
    modelCatalogs.clear()
  })

  afterEach(async () => {
    modelCatalogs.clear()
    vi.restoreAllMocks()
    await rm(mock.dir, { recursive: true, force: true })
  })

  it('invalidates cached modelCatalogs across sibling profile accounts when updating a different profile model', async () => {
    await saveHermesAccount({
      accountId: 'acc-default',
      baseUrl: 'https://dash.example',
      dashboardAuth: { provider: 'basic', refreshToken: 'rt-1', profile: 'default' },
      expectedRevision: getHermesAccountRevision('acc-default')
    })
    const ids = await bindDashboardProfiles('acc-default', getHermesAccountRevision('acc-default'), ['default', 'coding'])
    const defaultId = ids.get('default')!
    const codingId = ids.get('coding')!
    const sharedOwner = credentialOwner(defaultId)

    const emptyCatalog = Promise.resolve({ options: [] })
    modelCatalogs.set(defaultId, {
      owner: sharedOwner,
      current: () => true,
      expiresAt: Date.now() + 60_000,
      work: emptyCatalog
    })
    modelCatalogs.set(codingId, {
      owner: sharedOwner,
      current: () => true,
      expiresAt: Date.now() + 60_000,
      work: emptyCatalog
    })
    modelCatalogs.set('unrelated-gateway', {
      owner: 'unrelated-gateway',
      current: () => true,
      expiresAt: Date.now() + 60_000,
      work: emptyCatalog
    })

    vi.spyOn(hermesDashboard, 'dashboardRequestDetail').mockResolvedValueOnce({
      ok: true,
      profile: 'coding',
      provider: 'anthropic',
      model: 'claude-opus-4-1'
    })

    const ctx: DashboardAdminContext = {
      profile: () => 'default',
      profileQuery: () => 'profile=default',
      onDashboard: async (_id, fn) => fn('https://dash.example', 'tok'),
      writeProfile: async () => ({ ok: true }),
      shortId: (v) => v,
      isEditableChannel: () => true
    }

    const res = await handleMemoryAdminRpc(
      ctx,
      {
        accountId: defaultId,
        op: 'updateProfileModel',
        profile: 'coding',
        provider: 'anthropic',
        model: 'claude-opus-4-1'
      },
      'default',
      'profile=default'
    )
    expect(res).toEqual({
      ok: true,
      profile: 'coding',
      provider: 'anthropic',
      model: 'claude-opus-4-1'
    })
    // Both sibling profile accounts on the same gateway owner are invalidated; unrelated gateway remains cached.
    expect(modelCatalogs.has(defaultId)).toBe(false)
    expect(modelCatalogs.has(codingId)).toBe(false)
    expect(modelCatalogs.has('unrelated-gateway')).toBe(true)
  })
})
