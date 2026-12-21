import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearDashboardState, dashboardRpc, sendDashboardMessage, setDashboardAccess } from './hermesDashboardAccount'

const wire = vi.hoisted(() => ({ call: vi.fn(), frame: vi.fn(), close: vi.fn(), revision: vi.fn() }))
vi.mock('../accountProxy', () => ({ loadAccountProxyUrl: () => undefined }))
vi.mock('./hermesStore', () => ({ credentialOwner: () => 'owner', getHermesAccountRevision: wire.revision,
  getHermesAccountMetadata: () => ({ authMode: 'dashboard', baseUrl: 'fixture' }) }))
vi.mock('./hermesDashboardSessionChanges', () => ({ watchDashboardSessionChanges: () => {} }))
vi.mock('./hermesDashboard', () => ({ DashboardError: class extends Error {}, DashboardSocket: { connect: async () => ({
  isOpen: true, call: wire.call, close: () => wire.close(), onClose: (fn: () => void) => { wire.close.mockImplementation(fn) },
  onFrame: (fn: (frame: object) => void) => { wire.frame.mockImplementation(fn) } }) } }))
const who = { accountId: 'a', botId: 'b', sessionId: 's' }
const status = () => dashboardRpc({ ...who, op: 'sessionLiveStatus', includeStopTarget: true })
const external = (stopTarget?: string) => dashboardRpc({ ...who, op: 'interruptSession', externalTurn: true, stopTarget })
const local = (requestId: string) => dashboardRpc({ ...who, op: 'stopRun', requestId })
const calls = (name: string) => wire.call.mock.calls.filter(([method]) => method === name).map(([, params]) => params)
const emit = (type: string, payload: object) => wire.frame({ method: 'event', params: { session_id: 'slot', admission_id: 'adm', type, payload } })
beforeEach(() => {
  clearDashboardState('*'); vi.clearAllMocks(); wire.close.mockReset(); wire.frame.mockReset()
  wire.revision.mockReturnValue('revision')
  setDashboardAccess('a', { token: 'fixture', expiresAt: Date.now() + 120_000 })
})
afterEach(() => clearDashboardState('*'))

it.each(['no-generation', 'observable-generation', 'reused-address', 'changed-address', 'cleared-binding'])(
  'treats external Dashboard activity as status only: %s', async mode => {
    let generation = 4, runtime = 'slot', stoppedGeneration: number | undefined
    wire.call.mockImplementation(async method => {
      if (method === 'session.active_list') return { sessions: [{ id: runtime, session_key: 's', status: 'working',
        ...(mode === 'no-generation' ? {} : { execution_generation: generation }) }] }
      if (method === 'session.resume') return { subscription_id: 'sub', session_id: runtime, running: true, execution_generation: generation }
      if (method === 'session.interrupt') { stoppedGeneration = generation; return { stopped: true } }
      throw new Error('unexpected: ' + method)
    })
    const observed = await status()
    if (mode === 'reused-address' || mode === 'changed-address') generation = 5
    if (mode === 'changed-address') runtime = 'new-slot'
    if (mode === 'cleared-binding') clearDashboardState('*')
    // Also reject old renderer handles. A local token is not a server-side control capability.
    const oldHandle = typeof observed === 'object' && observed && 'stopTarget' in observed ? String(observed.stopTarget) : 'previous-renderer-handle'
    const rejected = await external(oldHandle).catch((error: Error) => {
      if (!/未发送/.test(error.message)) throw error
      return { stopped: false }
    })
    expect(rejected).toMatchObject({ stopped: false })
    expect(observed).toBe('working'); expect(stoppedGeneration).toBeUndefined()
    expect(wire.call.mock.calls.map(([method]) => method)).toEqual(['session.active_list'])
  })

function start(status: 'started' | 'queued', canonical = true, submission?: Promise<object>) {
  const accepted = vi.fn(), delta = vi.fn(); let receipt: object = { status: 'cancelled', admission_id: 'adm' }
  let readbacks: object[] = []
  wire.call.mockImplementation(async method => {
    if (method === 'client.capabilities') return {}
    if (method === 'session.resume') return { session_id: 'slot', stored_session_id: 's', ...(canonical ? { subscription_id: 'sub' } : {}) }
    if (method === 'prompt.submit') return submission ?? { status, admission_id: 'adm', execution_generation: 4 }
    if (method === 'prompt.cancel' || method === 'session.interrupt') return receipt
    if (method === 'prompt.receipt') return readbacks.shift() ?? { status: 'unknown', admission_id: 'adm' }
    throw new Error('unexpected: ' + method)
  })
  const done = sendDashboardMessage({ ...who, op: 'sendMessage', text: 'hello', requestId: 'req' }, { onDelta: delta, onAccepted: accepted })
    .then(() => undefined, (error: unknown) => error)
  return { accepted, delta, done, receipt: (value: object) => { receipt = value }, readback: (...values: object[]) => { readbacks = values } }
}

it('does not issue a session-scoped interrupt for an unpinned local legacy run; keeps receiving', async () => {
  const f = start('started', false)
  try {
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledOnce())
    expect(await local('older')).toEqual({ stopped: false })
    await expect(local('req')).rejects.toThrow(/未发送停止请求/)
    expect(calls('session.interrupt')).toHaveLength(0); expect(calls('prompt.cancel')).toHaveLength(0)
    emit('message.delta', { text: 'continued' }); expect(f.delta.mock.calls.at(-1)?.[0]).toMatchObject({ text: 'continued' })
    emit('message.complete', { status: 'complete', text: 'continued' }); expect(await f.done).toBeUndefined()
  } finally { clearDashboardState('*'); await f.done }
})

it.each(['reply', 'event'])('waits for the exact admission after an immediate stop (%s)', async source => {
  let acknowledge!: (reply: object) => void
  const f = start('started', true, new Promise(resolve => { acknowledge = resolve }))
  try {
    await vi.waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
    const first = local('req'), duplicate = local('req')
    expect(await local('older')).toEqual({ stopped: false })
    expect(calls('prompt.cancel')).toHaveLength(0)
    if (source === 'reply') {
      acknowledge({ status: 'started', admission_id: 'adm', execution_generation: 4 })
    } else {
      const [submission] = calls('prompt.submit')
      emit('session.info', { pending: [{ status: 'started', input_id: 'older-input',
        ref: { session_id: 'slot' }, admission_id: 'older-admission', execution_generation: 3 }] })
      await Promise.resolve()
      expect(calls('prompt.cancel')).toHaveLength(0)
      emit('session.info', { pending: [{ status: 'started', input_id: submission.submission_id,
        ref: { session_id: 'slot' }, admission_id: 'adm', execution_generation: 4 }] })
    }
    expect(await first).toEqual({ stopped: true })
    expect(await duplicate).toEqual({ stopped: true })
    expect(calls('prompt.cancel')).toEqual([{ profile: 'default', session_id: 'slot', admission_id: 'adm' }])
    expect(calls('session.interrupt')).toHaveLength(0)
    expect(await f.done).toBeInstanceOf(Error)
  } finally {
    acknowledge({ status: 'terminal' })
    clearDashboardState('*')
    await f.done
  }
})

it('does not stop a turn that completed before its submit receipt', async () => {
  let acknowledge!: (reply: object) => void
  const f = start('started', true, new Promise(resolve => { acknowledge = resolve }))
  try {
    await vi.waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
    const stopping = local('req')
    emit('message.complete', { status: 'complete', text: 'already completed' })
    acknowledge({ status: 'started', admission_id: 'adm', execution_generation: 4 })
    expect(await stopping).toEqual({ stopped: false })
    expect(await f.done).toBeUndefined()
    expect(f.delta.mock.calls.at(-1)?.[0]).toMatchObject({ text: 'already completed' })
    expect(calls('prompt.cancel')).toHaveLength(0)
    expect(calls('session.interrupt')).toHaveLength(0)
  } finally {
    acknowledge({ status: 'terminal' })
    clearDashboardState('*')
    await f.done
  }
})

it('does not dispatch an early stop across a dashboard login change', async () => {
  let acknowledge!: (reply: object) => void
  const f = start('started', true, new Promise(resolve => { acknowledge = resolve }))
  try {
    await vi.waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
    const stopping = local('req')
    wire.revision.mockReturnValue('replacement login')
    acknowledge({ status: 'started', admission_id: 'adm', execution_generation: 4 })
    expect(await stopping).toEqual({ stopped: false })
    expect(calls('prompt.cancel')).toHaveLength(0)
    expect(calls('session.interrupt')).toHaveLength(0)
    emit('message.complete', { status: 'complete', text: 'original reply' })
    expect(await f.done).toBeUndefined()
  } finally {
    acknowledge({ status: 'terminal' })
    clearDashboardState('*')
    await f.done
  }
})

it('cannot stop a different turn when the in-flight submit is refused', async () => {
  let refuse!: (error: Error) => void
  const f = start('started', true, new Promise((_resolve, reject) => { refuse = reject }))
  try {
    await vi.waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
    const stopping = local('req')
    refuse(new Error('submit was refused'))
    expect(await stopping).toEqual({ stopped: false })
    expect(await f.done).toMatchObject({ message: 'submit was refused' })
    expect(calls('prompt.cancel')).toHaveLength(0)
    expect(calls('session.interrupt')).toHaveLength(0)
  } finally {
    refuse(new Error('fixture closed'))
    clearDashboardState('*')
    await f.done
  }
})

it('cancels only a specifically admitted queued prompt after an affirmative receipt', async () => {
  const f = start('queued')
  try {
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledOnce())
    expect(await local('older')).toEqual({ stopped: false }); expect(calls('prompt.cancel')).toHaveLength(0)
    for (const reply of [{}, { stopped: false }, { status: 'cancelled', admission_id: 'other' }]) {
      f.receipt(reply); expect(await local('req')).toEqual({ stopped: false })
    }
    f.receipt({ status: 'cancelled', admission_id: 'adm' }); expect(await local('req')).toEqual({ stopped: true })
    expect(calls('prompt.cancel')).toEqual(Array(4).fill({ profile: 'default', session_id: 'slot', admission_id: 'adm' }))
    expect(calls('session.interrupt')).toHaveLength(0); expect(calls('prompt.submit')).toHaveLength(1)
  } finally { clearDashboardState('*'); await f.done }
})

it('pins cancellation of a running admission, and ignores stale or unconfirmed receipts', async () => {
  const f = start('started')
  try {
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledOnce())
    expect(await local('older')).toEqual({ stopped: false })
    expect(calls('prompt.cancel')).toHaveLength(0)
    for (const receipt of [
      { status: 'terminal', admission_id: 'other', outcome: 'interrupted' },
      { status: 'terminal', admission_id: 'adm', outcome: 'completed' },
      { status: 'terminal', admission_id: 'adm', outcome: 'completed', stopped: true },
      { status: 'failed', admission_id: 'adm', stopped: true },
      { status: 'terminal', outcome: 'interrupted' },
      { status: 'started', admission_id: 'adm' }
    ]) {
      f.receipt(receipt)
      expect(await local('req')).toEqual({ stopped: false })
    }
    expect(wire.close).not.toHaveBeenCalled()
    f.receipt({ status: 'terminal', admission_id: 'adm', outcome: 'interrupted' })
    expect(await local('req')).toEqual({ stopped: true })
    expect(calls('prompt.cancel')).toEqual(Array(7).fill({ profile: 'default', session_id: 'slot', admission_id: 'adm' }))
    expect(calls('session.interrupt')).toHaveLength(0)
  } finally { clearDashboardState('*'); await f.done }
})

it('a single confirmed stop of a queued admission sends one uniquely addressed cancel', async () => {
  const f = start('queued')
  try {
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledOnce())
    expect(await local('req')).toEqual({ stopped: true })
    expect(calls('prompt.cancel')).toEqual([{ profile: 'default', session_id: 'slot', admission_id: 'adm' }])
    expect(calls('session.interrupt')).toHaveLength(0); expect(calls('prompt.submit')).toHaveLength(1)
  } finally { clearDashboardState('*'); await f.done }
})

it.each(['interrupted', 'completed'])('keeps the exact cancel receipt alive across an earlier message.complete (%s)', async outcome => {
  const f = start('started')
  let resolveReceipt!: (receipt: object) => void
  f.receipt(new Promise(resolve => { resolveReceipt = resolve }))
  try {
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledOnce())
    const stopping = local('req')
    emit('message.complete', { status: 'complete', text: 'one final frame' })
    await new Promise(resolve => setImmediate(resolve))
    resolveReceipt({ status: 'terminal', admission_id: 'adm', outcome })
    expect(await stopping).toEqual({ stopped: outcome === 'interrupted' })
    if (outcome === 'interrupted') expect(await f.done).toBeInstanceOf(Error)
    else expect(await f.done).toBeUndefined()
    expect(calls('prompt.cancel')).toHaveLength(1)
    expect(calls('session.interrupt')).toHaveLength(0)
  } finally { clearDashboardState('*'); await f.done }
})

it.each([
  { status: 'terminal', admission_id: 'adm', outcome: 'interrupted' },
  { status: 'started', admission_id: 'adm' }
])('leaves the previous connection untouched after a login change (%j)', async reply => {
  const f = start('started')
  let acknowledge!: (reply: object) => void
  f.receipt(new Promise(resolve => { acknowledge = resolve }))
  try {
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledOnce())
    const stopping = local('req')
    expect(calls('prompt.cancel')).toHaveLength(1)
    wire.revision.mockReturnValue('replacement login')
    acknowledge(reply)
    expect(await stopping).toEqual({ stopped: false })
    expect(wire.close).not.toHaveBeenCalled()
    expect(calls('prompt.receipt')).toHaveLength(0)
    expect(calls('session.interrupt')).toHaveLength(0)
    emit('message.complete', { status: 'complete', text: 'original reply' })
    expect(await f.done).toBeUndefined()
  } finally {
    acknowledge({ status: 'terminal' })
    clearDashboardState('*')
    await f.done
  }
})

it('confirms an asynchronously interrupted admission by reading its receipt without repeating the stop', async () => {
  const f = start('started')
  try {
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledOnce())
    f.receipt({ status: 'started', admission_id: 'adm' })
    f.readback({ status: 'terminal', admission_id: 'adm', outcome: 'interrupted' })
    expect(await local('req')).toEqual({ stopped: true })
    expect(calls('prompt.cancel')).toHaveLength(1)
    expect(calls('prompt.receipt')).toEqual(calls('prompt.cancel'))
  } finally { clearDashboardState('*'); await f.done }
})

it('cancels a local preflight before any prompt was dispatched', async () => {
  const f = start('started')
  expect(await local('req')).toEqual({ stopped: true }); expect(await f.done).toBeInstanceOf(Error)
  expect(calls('prompt.submit')).toHaveLength(0); expect(calls('session.interrupt')).toHaveLength(0)
})

it('keeps receiving after ambiguous or mismatched hold-queue interrupts without sending a second mutation', async () => {
  const f = start('started')
  try {
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledOnce())
    const replies = [
      {},
      { status: 'terminal', admission_id: 'other', outcome: 'interrupted' },
      { status: 'terminal', outcome: 'interrupted' },
      { status: 'interrupted', execution_generation: 5 },
      { status: 'interrupted', session_id: 'another' },
      { status: 'interrupted', session_id: 'slot', ref: { session_id: 'elsewhere' } },
      { status: 'interrupted', ref: { profile_id: 'other', session_id: 'slot' } },
      { execution_state: 'running', execution_generation: 4, ref: { session_id: 'elsewhere' } },
      { status: 'interrupted', interrupted: false },
      { stopped: false }
    ]
    for (const reply of replies) {
      f.receipt(reply)
      expect(await dashboardRpc({ ...who, op: 'stopRun', requestId: 'req', holdQueue: true })).toEqual({ stopped: false })
    }
    expect(calls('session.interrupt')).toEqual(Array(replies.length).fill({
      profile: 'default', session_id: 'slot', execution_generation: 4, hold_queue: true
    }))
    expect(calls('prompt.cancel')).toHaveLength(0)
    expect(calls('prompt.receipt')).toHaveLength(0)
    expect(wire.close).not.toHaveBeenCalled()
    emit('message.complete', { status: 'complete', text: 'continued' })
    expect(await f.done).toBeUndefined()
    expect(f.delta.mock.calls.at(-1)?.[0]).toMatchObject({ text: 'continued' })
  } finally { clearDashboardState('*'); await f.done }
})

it.each([
  { status: 'interrupted', interrupted: true },
  { status: 'interrupted', ref: { session_id: 'slot', profile_id: 'default' } },
  { status: 'terminal', admission_id: 'adm', outcome: 'interrupted', execution_generation: 4, ref: { session_id: 's' } }
])('accepts an affirmative hold-queue interrupt for the pinned turn (%j)', async receipt => {
  const f = start('started')
  try {
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledOnce())
    f.receipt(receipt)
    expect(await dashboardRpc({ ...who, op: 'interruptSession', requestId: 'req', holdQueue: true })).toEqual({ stopped: true })
    expect(calls('prompt.cancel')).toHaveLength(0)
    expect(await f.done).toBeInstanceOf(Error)
  } finally { clearDashboardState('*'); await f.done }
})

it.each(['slot', 's'])('checks the admission after an interrupt returns a canonical handle for %s', async sessionId => {
  const f = start('started')
  try {
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledOnce())
    f.receipt({ ref: { session_id: sessionId, profile_id: 'default' }, authority_epoch: 2,
      execution_state: 'running', execution_generation: 4, revision: 12 })
    f.readback({ status: 'started', admission_id: 'adm' }, { status: 'terminal', admission_id: 'adm', outcome: 'interrupted' })
    expect(await dashboardRpc({ ...who, op: 'stopRun', requestId: 'req', holdQueue: true })).toEqual({ stopped: true })
    expect(calls('prompt.receipt')).toEqual(Array(2).fill({ profile: 'default', session_id: 'slot', admission_id: 'adm' }))
    expect(calls('session.interrupt')).toHaveLength(1)
    expect(calls('prompt.cancel')).toHaveLength(0)
    expect(await f.done).toBeInstanceOf(Error)
  } finally { clearDashboardState('*'); await f.done }
})

it('does not infer a stopped turn from a handle when readback is missing, unrelated, or naturally completed', async () => {
  const f = start('started')
  try {
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledOnce())
    f.receipt({ ref: { session_id: 'slot' }, execution_state: 'idle', execution_generation: 4, authority_epoch: 2, revision: 12 })
    const replies = [
      {},
      { status: 'terminal', admission_id: 'other', outcome: 'interrupted' },
      { status: 'terminal', admission_id: 'adm', outcome: 'interrupted', execution_generation: 9 },
      { status: 'terminal', admission_id: 'adm', outcome: 'interrupted', authority_epoch: 3 },
      { status: 'terminal', admission_id: 'adm', outcome: 'completed' }
    ]
    for (const reply of replies) {
      f.readback(reply)
      expect(await dashboardRpc({ ...who, op: 'stopRun', requestId: 'req', holdQueue: true })).toEqual({ stopped: false })
    }
    expect(calls('prompt.receipt')).toHaveLength(replies.length)
    expect(calls('session.interrupt')).toHaveLength(replies.length)
    expect(calls('prompt.cancel')).toHaveLength(0)
    expect(wire.close).not.toHaveBeenCalled()
    emit('message.complete', { status: 'complete', text: 'continued' })
    expect(await f.done).toBeUndefined()
  } finally { clearDashboardState('*'); await f.done }
})
