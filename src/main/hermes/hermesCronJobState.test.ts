import { expect, it, vi } from 'vitest'
import { deleteHermesJob, listHermesJobs, runHermesJob, toggleHermesJob } from './hermesClient'
import { hermesJsonRequest } from './hermesClientTransport'
import * as dashboard from './hermesDashboard'
import { handleCronAdminRpc, mapCronJob } from './hermesDashboardCron'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' }, BrowserWindow: { getAllWindows: () => [] } }))
vi.mock('./hermesClientTransport', () => ({
  hermesJsonRequest: vi.fn(),
  currentAccountRevision: () => 1,
  requireAccount: async () => ({ baseUrl: 'mock' }),
  assertAccountRevisionCurrent: () => {}
}))

it('preserves API job execution indicators with the same running semantics as Dashboard', async () => {
  const jobs = [
    { id: '1', running: true },
    { id: '2', state: 'running' },
    { id: '3', live_execution: { status: 'claimed' } },
    { id: '4', latest_execution: { status: 'running' } },
    { id: '5', state: 'scheduled', latest_execution: { status: 'completed' } },
    { id: '6', enabled: false }
  ]
  vi.mocked(hermesJsonRequest).mockResolvedValue({ jobs })
  const api = await listHermesJobs('acc')
  expect(api.map(job => job.running)).toEqual([true, true, true, true, false, false])
  expect(api.map(job => job.state)).toEqual(jobs.map(job => job.state))
  expect(api.map(job => job.running)).toEqual(jobs.map(row => mapCronJob(row).running))
  expect(api[5]).toMatchObject({ paused: true, enabled: false })
})

it.each([
  ['pause', () => toggleHermesJob('acc', 'job', true)],
  ['resume', () => toggleHermesJob('acc', 'job', false)],
  ['run', () => runHermesJob('acc', 'job')],
  ['delete', () => deleteHermesJob('acc', 'job')]
] as const)('checks API %s receipts before reporting success', async (action, write) => {
  const request = vi.mocked(hermesJsonRequest)
  for (const receipt of [false, { ok: false }, { success: false }, { job_id: 'other' }, { job: { id: 'other' } }]) {
    request.mockResolvedValueOnce(receipt)
    await expect(write()).rejects.toMatchObject({ status: 502 })
  }
  request.mockResolvedValueOnce({})
  await expect(write()).resolves.toEqual({})
  const receipt = { id: action === 'run' ? 'execution' : 'job', job_id: 'job' }
  request.mockResolvedValueOnce(receipt)
  await expect(write()).resolves.toEqual(receipt)
})

it('sends an explicit prompt clear to Dashboard only for script-only updates', async () => {
  const wire = vi.spyOn(dashboard, 'dashboardRequestDetail').mockResolvedValue({ job: { id: 'job' } })
  try {
    for (const noAgent of [true, false]) {
      await handleCronAdminRpc({
        onDashboard: (_id, operation) => operation('mock', 'mock'),
        profile: vi.fn(), profileQuery: vi.fn(), writeProfile: vi.fn(), shortId: vi.fn(), isEditableChannel: vi.fn()
      }, {
        accountId: 'acc', op: 'updateJob', jobId: 'job', updates: { noAgent, prompt: '' }
      }, 'default', 'profile=default')
      expect(wire.mock.calls.at(-1)![4]).toEqual({
        updates: noAgent ? { no_agent: true, prompt: '' } : { no_agent: false }
      })
    }
  } finally {
    wire.mockRestore()
  }
})
