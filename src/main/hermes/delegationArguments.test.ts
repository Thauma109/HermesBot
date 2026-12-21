import { expect, it, vi } from 'vitest'
import { sendDashboardMessage, setDashboardAccess } from './hermesDashboardAccount'

const { connect, revision } = vi.hoisted(() => ({ connect: vi.fn(), revision: Symbol() }))
vi.mock('./hermesDashboard', async importOriginal => ({ ...await importOriginal<typeof import('./hermesDashboard')>(),
  DashboardSocket: { connect } }))
vi.mock('../accountProxy', () => ({ loadAccountProxyUrl: async () => undefined }))
vi.mock('./hermesStore', () => ({ credentialOwner: () => 'owner', getHermesAccountRevision: () => revision,
  getHermesAccountMetadata: () => ({ authMode: 'dashboard', baseUrl: 'https://example.invalid' }) }))

const prose = '{"count":2} 是预期格式，请核对返回值并列出缺失字段。'
const longProse = prose + '请核对。'.repeat(13_000)
const receipt = '校验样例'
const object = { goal: '原完整目标', context: '合成'.repeat(25_000) }
const cases = [
  { name: 'inline JSON example, not clipped', args: prose, want: prose },
  { name: 'clipped prose with inline JSON', args: longProse, want: longProse.slice(0, 8000) },
  { name: 'prose exactly filling cache', args: longProse.slice(0, 48_000), want: longProse.slice(0, 8000) },
  { name: 'clipped structured object', args: object, want: receipt },
  { name: 'clipped string-encoded structured object', args: JSON.stringify(object), want: receipt },
  { name: 'complete structured object', args: { goal: '完整目标', context: '说明' }, want: '完整目标' },
  { name: 'fresh complete-event prose replaces clipped object', args: object, fresh: prose, want: prose }
]

it.each(cases)('tool.start → cached detail → tool.complete: $name', async ({ args, fresh, want }) => {
  type Frame = { method: string; params: { session_id: string; type: string; payload: unknown } }
  let frame!: (value: Frame) => void
  const emit = (type: string, payload: unknown) => frame({ method: 'event', params: { session_id: 'runtime', type, payload } })
  connect.mockResolvedValue({ onFrame: (cb: typeof frame) => { frame = cb }, onClose: () => {}, close: () => {},
    call: async (method: string) => {
      if (method === 'client.capabilities' || method === 'subagent.list') return {}
      if (method === 'session.resume') return { session_id: 'runtime', stored_session_id: 'session' }
      if (method !== 'prompt.submit') throw Error(method)
      setImmediate(() => {
        emit('tool.start', { tool_id: 'slot', name: 'delegate_task', args })
        const complete = { tool_id: 'slot', ...(fresh ? { args_text: fresh } : {}),
          result: { status: 'dispatched', goals: [receipt], subagent_ids: ['child'] } }
        emit('tool.complete', complete)
        emit('tool.complete', { ...complete, args_text: undefined })
        emit('message.complete', { text: 'done', status: 'complete' })
      })
      return { status: 'streaming' }
    } })
  setDashboardAccess('account', { token: 'fixture', expiresAt: Date.now() + 600_000 })
  const seen: string[] = []
  await sendDashboardMessage({ op: 'sendMessage', accountId: 'account', sessionId: 'session', text: 'fixture' }, {
    onDelta: () => {}, onActivity: event => {
      const row = event.subagentList?.find(r => r.subagentId === 'child')
      if (row) seen.push(row.goal)
    }
  })
  expect(seen.length).toBeGreaterThanOrEqual(2)
  for (const title of seen) expect(title).toBe(want)
})
