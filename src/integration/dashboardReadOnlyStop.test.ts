import { afterEach, expect, it, vi } from 'vitest'
import { clearDashboardState, dashboardRpc, setDashboardAccess } from '../main/hermes/hermesDashboardAccount'
import { useBotStore } from '@/store/botStore'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { hermesModelTargetKey } from '@/store/prefsStore'
import type { HermesRpcRequest } from '@shared/ipc'

const wire = vi.hoisted(() => vi.fn())
vi.mock('../main/accountProxy', () => ({ loadAccountProxyUrl: () => undefined }))
vi.mock('../main/hermes/hermesStore', () => ({ credentialOwner: () => 'owner', getHermesAccountRevision: () => 'revision',
  getHermesAccountMetadata: () => ({ authMode: 'dashboard', baseUrl: 'fixture' }) }))
vi.mock('../main/hermes/hermesDashboardSessionChanges', () => ({ watchDashboardSessionChanges: () => {} }))
vi.mock('../main/hermes/hermesDashboard', () => ({ DashboardError: class extends Error {}, DashboardSocket: { connect: async () => ({
  isOpen: true, call: wire, close: () => {}, onClose: () => {} }) } }))
afterEach(() => { clearDashboardState('*'); vi.unstubAllGlobals(); vi.clearAllMocks() })

it.each(['working', 'waiting'] as const)('Dashboard %s snapshot cannot authorize a stop: no IPC, no new-round interruption, no false idle', async status => {
  let generation = 1, stopped: number | undefined
  const who = { accountId: 'acct', botId: 'bot', sessionId: 'chat' }
  const key = hermesModelTargetKey(who.accountId, who.sessionId)
  setDashboardAccess('acct', { token: 'fixture', expiresAt: Date.now() + 120_000 })
  wire.mockImplementation(async method => {
    if (method === 'session.active_list') return { sessions: [{ session_key: 'chat', id: 'reused-slot', execution_generation: generation, status }] }
    if (method === 'session.resume') {
      const mounted = { session_id: 'reused-slot', running: true, subscription_id: 'sub', execution_generation: generation }
      generation = 2 // B can start after the last observation but before an interrupt is consumed.
      return mounted
    }
    if (method === 'session.interrupt') { stopped = generation; return { stopped: true } }
    throw new Error('unexpected operation: ' + method)
  })
  const rpc = vi.fn(async (req: HermesRpcRequest) => req.op === 'getSessionMessages' ? { ok: true, data: [] } : { ok: true, data: await dashboardRpc(req) })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  useBotStore.setState({ bots: [{ id: 'bot', name: 'Test', emoji: '', description: '', platformId: 'hermes', groupId: 'g', accountIds: ['acct'],
    activeAccountId: 'acct', activeSessionId: 'chat', memory: [], notes: [], createdAt: 0, unread: 0,
    hermesFace: { profile: 'default', group: 'g', title: 'Test', shape: 'round', color: 'ink', animated: true } }],
    selectedBotId: 'bot', typing: {}, stopping: {}, messages: {}, chatActionErrors: {} })
  useHermesSessionActivity.setState({ gatewayTurns: {}, gatewayStopTargets: {}, turnCompletions: {} })
  const snapshot = await dashboardRpc({ op: 'sessionLiveStatus', ...who, includeStopTarget: true }) as typeof status | { status: typeof status; stopTarget: string }
  useHermesSessionActivity.getState().observeGatewayTurn(key, typeof snapshot === 'string' ? snapshot : snapshot.status,
    typeof snapshot === 'string' ? undefined : snapshot.stopTarget)
  await useBotStore.getState().cancelGeneration('bot')
  // If no reattach was attempted, the next turn still starts naturally on the very same slot.
  generation = 2
  const shown = useHermesSessionActivity.getState().gatewayTurns[key], feedback = useBotStore.getState().chatActionErrors.bot
  console.log(JSON.stringify({ status, next: generation, stopped: stopped ?? null, shown: shown ?? 'idle', feedback, ipc: rpc.mock.calls.map(([r]) => r.op), wire: wire.mock.calls.map(([method]) => method) }))
  expect(stopped).toBeUndefined(); expect(shown).toBe(status); expect(feedback).toContain('未发送停止请求')
  expect(rpc).not.toHaveBeenCalled(); expect(wire.mock.calls.map(([method]) => method)).toEqual(['session.active_list'])
})
