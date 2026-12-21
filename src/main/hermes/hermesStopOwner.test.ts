import { expect, it, vi } from 'vitest'
import { dashboardRpc, sendDashboardMessage } from './hermesDashboardAccount'
import { loadAccountProxyUrl } from '../accountProxy'

vi.mock('../accountProxy', () => ({ loadAccountProxyUrl: vi.fn() }))
vi.mock('./hermesStore', () => ({ getHermesAccountMetadata: () => ({ authMode: 'dashboard' }),
  getHermesAccountRevision: () => 'fixture-revision', credentialOwner: () => 'fixture-owner' }))
vi.mock('./hermesClient', () => ({}))
vi.mock('./hermesDashboard', () => ({ DashboardError: class extends Error {} }))

it('never adopts a local run for a delayed external interrupt on the same session', async () => {
  const scope = { accountId: 'fixture-account', botId: 'fixture-bot', sessionId: 'fixture-session' }
  let finishPreflight!: (value: string) => void
  vi.mocked(loadAccountProxyUrl).mockImplementationOnce(() => new Promise(resolve => { finishPreflight = resolve }))
  const local = sendDashboardMessage({ ...scope, op: 'sendMessage', text: 'fixture', requestId: 'next' }, { onDelta: vi.fn() })
  const interrupted = dashboardRpc({ ...scope, op: 'interruptSession', externalTurn: true })
  // Stop the synthetic preflight, never create a socket or access any settings.
  finishPreflight('fixture-only')
  await expect(local).rejects.toThrow(/代理/)
  await expect(interrupted).rejects.toThrow(/本地回复/)
})
