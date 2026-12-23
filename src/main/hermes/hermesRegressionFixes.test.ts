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

import { hermesJsonRequest } from './hermesClientTransport'
import { decideHermesApproval, listHermesApprovals, sendHermesMessage, cancelAllHermesRuns } from './hermesClientStream'
import * as hermesStore from './hermesStore'
import {
  clearDashboardState,
  onDashboard,
  profileSettingsWrites,
  externalSteers,
  readStateProbes,
  setDashboardAccess,
  verifyDashboardAccount,
  withStatusSocket
} from './hermesDashboardCore'
import { sendDashboardMessage } from './hermesDashboardAccount'
import { handleDashboardAdminRpc, type DashboardAdminContext } from './hermesDashboardAdmin'
import { dashboardSessionReadState } from './hermesDashboardSessionData'
import { DashboardError } from './hermesDashboard'

afterEach(() => {
  clearDashboardState('*')
  cancelAllHermesRuns('*')
  vi.restoreAllMocks()
})

describe('Hermes gateway & session regression fixes', () => {
  it('distinguishes HTTP request timeout (408 timeout) from external abort (AbortError)', async () => {
    const hangingFetch: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })

    await expect(hermesJsonRequest({
      baseUrl: 'http://127.0.0.1:8642',
      path: '/health',
      timeoutMs: 15,
      fetchImpl: hangingFetch
    })).rejects.toMatchObject({ status: 408, code: 'timeout' })

    const external = new AbortController()
    setTimeout(() => external.abort(new DOMException('cancelled by user', 'AbortError')), 10)
    await expect(hermesJsonRequest({
      baseUrl: 'http://127.0.0.1:8642',
      path: '/health',
      timeoutMs: 5_000,
      signal: external.signal,
      fetchImpl: hangingFetch
    })).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('matches tool.completed by tool_id before name and keeps sessionId on approval updates', async () => {
    vi.spyOn(hermesStore, 'getHermesAccountAsync').mockResolvedValue({
      accountId: 'stream-fix',
      baseUrl: 'http://127.0.0.1:8642',
      apiKey: 'k',
      hasApiKey: true,
      updatedAtMs: 1
    })
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const sse = new ReadableStream<Uint8Array>({ start: (c) => { controller = c } })
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } }))
      .mockResolvedValueOnce(Response.json({ ok: true }))

    const approvalsSeen: Array<{ count: number; sessionId?: string }> = []
    const deltas: Array<{ tools?: Array<{ id: string; status: string; summary?: string }>; done: boolean }> = []
    const sending = sendHermesMessage({
      accountId: 'stream-fix',
      sessionId: 'sess-a',
      text: 'run two tools',
      fetchImpl,
      callbacks: {
        onDelta: (d) => deltas.push({ tools: d.tools?.map(t => ({ id: t.id, status: t.status, summary: t.summary })), done: d.done }),
        onApprovals: (list, sessionId) => approvalsSeen.push({ count: list.length, sessionId })
      }
    })

    const sendEvent = (type: string, data: object) =>
      controller.enqueue(new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`))

    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    sendEvent('run.started', { run_id: 'r1', session_id: 'sess-a' })
    sendEvent('tool.started', { tool_id: 'call_1', tool_name: 'terminal', preview: 'first' })
    sendEvent('tool.started', { tool_id: 'call_2', tool_name: 'terminal', preview: 'second' })
    sendEvent('tool.completed', { tool_id: 'call_1', tool_name: 'terminal', preview: 'done-1' })
    sendEvent('approval.request', { run_id: 'r1', request_id: 'apr-1', command: 'echo ok', choices: ['once', 'deny'] })
    await vi.waitFor(() => expect(listHermesApprovals('stream-fix')).toHaveLength(1))
    await decideHermesApproval('stream-fix', 'apr-1', 'allow_once')
    expect(approvalsSeen.at(-1)).toEqual({ count: 0, sessionId: 'sess-a' })

    sendEvent('tool.failed', { tool_id: 'call_2', tool_name: 'terminal', preview: 'err-2' })
    sendEvent('assistant.completed', { message_id: 'm1', content: 'ok' })
    sendEvent('done', {})
    controller.close()

    const result = await sending
    expect(result.tools).toEqual([
      { id: 'call_1', name: 'terminal', status: 'completed', summary: 'done-1' },
      { id: 'call_2', name: 'terminal', status: 'errored', summary: 'err-2' }
    ])
  })

  it('does not retry refreshDashboard twice when refresh itself throws 401', async () => {
    const rev = Symbol()
    vi.spyOn(hermesStore, 'getHermesAccountRevision').mockReturnValue(rev)
    vi.spyOn(hermesStore, 'credentialOwner').mockReturnValue('owner-401')
    vi.spyOn(hermesStore, 'getHermesAccountMetadata').mockReturnValue({
      accountId: 'bot-401', baseUrl: 'https://dash.example', authMode: 'dashboard',
      dashboardGroup: 'owner-401', dashboardProfile: 'default', hasApiKey: false, updatedAtMs: 1
    })
    vi.spyOn(hermesStore, 'getDashboardCredentialAsync').mockResolvedValue({
      provider: 'password', refreshToken: 'dead-refresh', profile: 'default'
    })
    const hermesDash = await import('./hermesDashboard')
    const refreshSpy = vi.spyOn(hermesDash, 'refreshDashboard').mockRejectedValue(new DashboardError('expired', 401))

    await expect(onDashboard('bot-401', async () => ({ ok: true }))).rejects.toMatchObject({ status: 401 })
    expect(refreshSpy).toHaveBeenCalledTimes(1)
  })

  it('isolates verifyDashboardAccount shared probe from a sibling binding change', async () => {
    let revA = Symbol()
    let profileA: string | null = 'bot-a'
    const revB = Symbol()
    const ownerRev = Symbol()
    vi.spyOn(hermesStore, 'getHermesAccountRevision').mockImplementation((id) =>
      id === 'bot-a' ? revA : id === 'bot-b' ? revB : ownerRev
    )
    vi.spyOn(hermesStore, 'credentialOwner').mockReturnValue('shared-owner')
    vi.spyOn(hermesStore, 'getHermesAccountMetadata').mockImplementation((id) => {
      if (id === 'bot-a' && !profileA) return null
      return {
        accountId: id, baseUrl: 'https://dash.example', authMode: 'dashboard',
        dashboardGroup: 'shared-owner', dashboardProfile: id === 'bot-a' ? profileA! : id,
        hasApiKey: false, updatedAtMs: 1
      }
    })
    setDashboardAccess('bot-a', { token: 'valid-token', expiresAt: Date.now() + 120_000 })
    const hermesDash = await import('./hermesDashboard')
    vi.spyOn(hermesDash.DashboardSocket, 'connect').mockResolvedValue({ isOpen: true, close: vi.fn() } as never)
    let resolveProbe!: (v: Record<string, unknown>) => void
    vi.spyOn(hermesDash, 'dashboardGet').mockImplementation(() => new Promise(r => { resolveProbe = r }))

    const checkA = verifyDashboardAccount('bot-a', true)
    const checkB = verifyDashboardAccount('bot-b', true)
    await vi.waitFor(() => expect(resolveProbe).toBeTypeOf('function'))
    // Delete bot-a mid-flight; bot-b must still succeed!
    revA = Symbol()
    profileA = null
    resolveProbe({ provider: 'basic' })

    await expect(checkA).rejects.toThrow('Hermes 登录已更改')
    await expect(checkB).resolves.toEqual({ provider: 'basic' })
  })

  it('keeps shared owner statusSocket open when a single bot revision changes and respects inflight refcount', async () => {
    vi.useFakeTimers()
    try {
      let revA = Symbol()
      const revB = Symbol()
      const ownerRev = Symbol()
      vi.spyOn(hermesStore, 'getHermesAccountRevision').mockImplementation((id) =>
        id === 'bot-a' ? revA : id === 'bot-b' ? revB : ownerRev
      )
      vi.spyOn(hermesStore, 'credentialOwner').mockReturnValue('shared-owner')
      vi.spyOn(hermesStore, 'getHermesAccountMetadata').mockImplementation((id) => ({
        accountId: id, baseUrl: 'https://dash.example', authMode: 'dashboard',
        dashboardGroup: 'shared-owner', dashboardProfile: id, hasApiKey: false, updatedAtMs: 1
      }))
      setDashboardAccess('bot-a', { token: 'valid-token', expiresAt: Date.now() + 120_000 })
      const fakeLink = {
        isOpen: true,
        close: vi.fn(),
        onClose: vi.fn(),
        onFrame: vi.fn(),
        call: vi.fn(async () => ({}))
      }
      const hermesDash = await import('./hermesDashboard')
      let resolveConnect!: (link: never) => void
      const connectSpy = vi.spyOn(hermesDash.DashboardSocket, 'connect')
        .mockImplementation(() => new Promise(r => { resolveConnect = r as never }))

      const pA = withStatusSocket('bot-a', async () => 'a')
      const pB = withStatusSocket('bot-b', async () => {
        await new Promise(r => setTimeout(r, 35_000))
        return 'b'
      })
      await vi.waitFor(() => expect(resolveConnect).toBeTypeOf('function'))
      revA = Symbol()
      resolveConnect(fakeLink as never)

      await expect(pA).rejects.toThrow('Hermes 连接已更改')
      // Even after inflight work outlives the old 30s TTL, inflight pB must not be closed
      await vi.advanceTimersByTimeAsync(35_000)
      expect(fakeLink.close).not.toHaveBeenCalled()
      await expect(pB).resolves.toBe('b')
      // After inflight reaches 0, STATUS_SOCKET_TTL_MS idle timer closes the socket
      const { STATUS_SOCKET_TTL_MS } = await import('./hermesDashboardCore')
      await vi.advanceTimersByTimeAsync(STATUS_SOCKET_TTL_MS)
      expect(fakeLink.close).toHaveBeenCalledTimes(1)
      expect(connectSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('sendDashboardMessage: skips flushText in finally on error, skips matching config.set, buffers cancel events, and blocks >100MB attachments', async () => {
    const rev = Symbol()
    vi.spyOn(hermesStore, 'getHermesAccountRevision').mockReturnValue(rev)
    vi.spyOn(hermesStore, 'credentialOwner').mockReturnValue('owner-send')
    vi.spyOn(hermesStore, 'getHermesAccountMetadata').mockReturnValue({
      accountId: 'bot-send', baseUrl: 'https://dash.example', authMode: 'dashboard',
      dashboardGroup: 'owner-send', dashboardProfile: 'math', model: 'gpt-4o', modelProvider: 'openai',
      hasApiKey: false, updatedAtMs: 1
    })
    setDashboardAccess('bot-send', { token: 'valid-token', expiresAt: Date.now() + 120_000 })

    let onFrameCb!: (frame: Record<string, unknown>) => void
    let onCloseCb!: () => void
    const wsCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    const fakeLink = {
      isOpen: true,
      close: vi.fn(() => onCloseCb?.()),
      onClose: vi.fn((fn: () => void) => { onCloseCb = fn; return () => {} }),
      onFrame: vi.fn((fn: (frame: Record<string, unknown>) => void) => { onFrameCb = fn; return () => {} }),
      reply: vi.fn(),
      call: vi.fn(async (method: string, params: Record<string, unknown>) => {
        wsCalls.push({ method, params })
        if (method === 'session.resume') {
          return {
            session_id: 'rt-1',
            stored_session_id: 'sess-1',
            subscription_id: 'sub-1',
            info: { model: 'gpt-4o', provider: 'openai', reasoning_effort: 'medium' }
          }
        }
        if (method === 'prompt.submit') {
          onFrameCb({ method: 'event', params: { type: 'request.cancel', payload: { id: 'apr-early' } } })
          setTimeout(() => {
            onFrameCb({ method: 'event', params: { session_id: 'rt-1', admission_id: 'adm-1', type: 'message.delta', payload: { text: 'first ' } } })
            onFrameCb({ method: 'event', params: { session_id: 'rt-1', admission_id: 'adm-1', type: 'message.delta', payload: { text: 'second' } } })
            // Disconnect while 40ms debounce timer is pending
            onCloseCb()
          }, 0)
          return { status: 'started', admission_id: 'adm-1', execution_generation: 1 }
        }
        return {}
      })
    }
    const hermesDash = await import('./hermesDashboard')
    vi.spyOn(hermesDash.DashboardSocket, 'connect').mockResolvedValue(fakeLink as never)

    const deltas: Array<{ text: string; done: boolean }> = []
    await expect(sendDashboardMessage({
      accountId: 'bot-send',
      op: 'sendMessage',
      sessionId: 'sess-1',
      text: 'hello',
      dashboardReasoningEffort: 'medium'
    }, {
      onDelta: (d) => deltas.push({ text: d.text, done: d.done })
    })).rejects.toThrow('连接中断')

    // Redundant config.set calls were skipped because session.resume already matched model & reasoning
    expect(wsCalls.some(c => c.method === 'config.set')).toBe(false)
    // Only the initial unthrottled delta ('first ') was emitted; 'second' was NOT flushed in finally!
    expect(deltas).toEqual([{ text: 'first ', done: false }])

    // >100MB attachment fails fast before calling file.attach
    const oversizedB64 = 'A'.repeat(136 * 1024 * 1024)
    await expect(sendDashboardMessage({
      accountId: 'bot-send',
      op: 'sendMessage',
      sessionId: 'sess-1',
      text: 'big file',
      attachments: [{ name: 'big.bin', mimeType: 'application/octet-stream', dataBase64: oversizedB64 }]
    }, { onDelta: () => {} })).rejects.toMatchObject({ status: 413 })
    expect(wsCalls.some(c => c.method === 'file.attach')).toBe(false)
  })

  it('fixes admin bugs: analyticsCost(0), saveCustomEndpoint errors, saveModelAlias proto key, createSkill ctrl chars, saveMemoryFile atomic, readStateProbes 405/501, and deleteProfile cleanup', async () => {
    const calls: string[] = []
    const ctx: DashboardAdminContext = {
      profile: () => 'math',
      profileQuery: () => 'profile=math',
      shortId: (s) => s,
      isEditableChannel: () => true,
      writeProfile: async () => ({ ok: true }),
      onDashboard: async (_id, op) => {
        calls.push('onDashboard')
        return op('https://dash.example', 'tok')
      }
    }
    const hermesDash = await import('./hermesDashboard')
    const getSpy = vi.spyOn(hermesDash, 'dashboardGet').mockImplementation(async (_b, _t, path) => {
      if (path.startsWith('/api/analytics/usage')) {
        return { totals: { total_input: 10, total_output: 5, total_actual_cost: 0, total_estimated_cost: 9.99 } }
      }
      if (path.startsWith('/api/analytics/models')) {
        return { models: [{ model: 'free', input_tokens: 10, output_tokens: 5, actual_cost: 0, estimated_cost: 1.5 }] }
      }
      if (path.startsWith('/api/providers/custom-endpoints')) {
        return { endpoints: [{ id: 'ep-bad', name: 'bad', base_url: 'not a url', has_api_key: true }] }
      }
      if (path.startsWith('/api/fs/read-text')) {
        return { text: 'old-mem', binary: false, truncated: false }
      }
      return {}
    })
    const reqSpy = vi.spyOn(hermesDash, 'dashboardRequest').mockResolvedValue({ ok: true })

    // 1. analyticsCost with actual_cost === 0
    const analytics = await handleDashboardAdminRpc(ctx, { accountId: 'a', op: 'getAnalytics', days: 7 }) as {
      totals: { costUsd: number | null; costEstimated: boolean }
      models: Array<{ costUsd: number | null; costEstimated: boolean }>
    }
    expect(analytics.totals).toMatchObject({ costUsd: 0, costEstimated: false })
    expect(analytics.models[0]).toMatchObject({ costUsd: 0, costEstimated: false })

    // 2. saveCustomEndpoint: !existing -> 404, malformed existing URL -> asks for key
    await expect(handleDashboardAdminRpc(ctx, {
      accountId: 'a', op: 'saveCustomEndpoint',
      endpoint: { id: 'missing', name: 'x', baseUrl: 'https://x.local/v1', model: 'm' }
    })).rejects.toMatchObject({ status: 404 })
    await expect(handleDashboardAdminRpc(ctx, {
      accountId: 'a', op: 'saveCustomEndpoint',
      endpoint: { id: 'ep-bad', name: 'x', baseUrl: 'https://x.local/v1', model: 'm' }
    })).rejects.toThrow('更改端点地址需要重新填写凭据')

    // 3. saveModelAlias rejects prototype keys
    for (const badAlias of ['__proto__', 'constructor', 'prototype']) {
      await expect(handleDashboardAdminRpc(ctx, {
        accountId: 'a', op: 'saveModelAlias', alias: { alias: badAlias, model: 'gpt-4o' }
      })).rejects.toThrow('别名')
    }

    // 4. createSkill rejects control characters
    await expect(handleDashboardAdminRpc(ctx, {
      accountId: 'a', op: 'createSkill', name: 'bad\nskill', content: '# hi'
    })).rejects.toThrow('Skill 名称无效')

    // 5. saveMemoryFile performs read-check and write in a single onDashboard call
    const rev = Symbol()
    vi.spyOn(hermesStore, 'getHermesAccountRevision').mockReturnValue(rev)
    vi.spyOn(hermesStore, 'credentialOwner').mockReturnValue('owner-rs')
    vi.spyOn(hermesStore, 'getHermesAccountMetadata').mockReturnValue({
      accountId: 'bot-rs', baseUrl: 'https://dash.example', authMode: 'dashboard',
      dashboardGroup: 'owner-rs', dashboardProfile: 'math', hasApiKey: false, updatedAtMs: 1
    })
    setDashboardAccess('bot-rs', { token: 'tok', expiresAt: Date.now() + 120_000 })
    const writeSpy = vi.spyOn(hermesDash, 'dashboardWorkspaceWrite').mockResolvedValue({ ok: true })
    calls.length = 0
    await handleDashboardAdminRpc(ctx, {
      accountId: 'bot-rs', op: 'saveMemoryFile', target: 'memory', content: 'new-mem', expectedContent: 'old-mem'
    })
    expect(calls).toEqual(['onDashboard'])
    expect(writeSpy).toHaveBeenCalledWith('https://dash.example', 'tok', expect.stringContaining('/api/fs/write-text'), 'POST', expect.objectContaining({ content: 'new-mem' }))

    // 6. dashboardSessionReadState caches 405/501 in readStateProbes
    getSpy.mockRestore()
    reqSpy.mockRejectedValue(new DashboardError('not implemented', 501))
    expect(await dashboardSessionReadState('bot-rs', 'sess-1')).toBeUndefined()
    expect(readStateProbes.has('bot-rs')).toBe(true)
    const callsBefore = reqSpy.mock.calls.length
    expect(await dashboardSessionReadState('bot-rs', 'sess-1')).toBeUndefined()
    expect(reqSpy.mock.calls.length).toBe(callsBefore)

    // 7. clearDashboardState(id, owner) cleans externalSteers and profileSettingsWrites
    externalSteers.set('k1', { accountId: 'bot-rs', owner: 'owner-rs', tail: Promise.resolve() })
    profileSettingsWrites.set('k2', { accountId: 'bot-rs', owner: 'owner-rs', work: Promise.resolve({}) })
    clearDashboardState('bot-rs', 'owner-rs')
    expect(externalSteers.size).toBe(0)
    expect(profileSettingsWrites.size).toBe(0)
  })

  it('configureTurnModelAndReasoning updates run.model on config.set and rejects ok:false/error responses', async () => {
    const { active } = await import('./hermesDashboardCore')
    const { readSessionModel } = await import('./hermesDashboardSessionData')
    const hermesDash = await import('./hermesDashboard')
    const rev = Symbol()
    vi.spyOn(hermesStore, 'getHermesAccountRevision').mockReturnValue(rev)
    vi.spyOn(hermesStore, 'credentialOwner').mockReturnValue('owner-model')
    vi.spyOn(hermesStore, 'getHermesAccountMetadata').mockReturnValue({
      accountId: 'bot-model', baseUrl: 'https://dash.example', authMode: 'dashboard',
      dashboardGroup: 'owner-model', dashboardProfile: 'math', hasApiKey: false, updatedAtMs: 1
    })
    setDashboardAccess('bot-model', { token: 'valid-token', expiresAt: Date.now() + 120_000 })

    // Case 1: config.set returns ok: false -> must throw and never submit prompt.
    let promptCalled = false
    const makeFakeLink = (configSetReply: Record<string, unknown>, onPromptSubmit?: () => Promise<Record<string, unknown>>) => {
      let onFrameCb!: (frame: Record<string, unknown>) => void
      let onCloseCb!: () => void
      const link = {
        isOpen: true,
        close: vi.fn(() => onCloseCb?.()),
        onClose: vi.fn((fn: () => void) => { onCloseCb = fn; return () => {} }),
        onFrame: vi.fn((fn: (frame: Record<string, unknown>) => void) => { onFrameCb = fn; return () => {} }),
        reply: vi.fn(),
        call: vi.fn(async (method: string) => {
          if (method === 'session.resume') {
            return {
              session_id: 'rt-m1',
              stored_session_id: 'sess-m1',
              subscription_id: 'sub-m1',
              info: { model: 'old-model', provider: 'openai' }
            }
          }
          if (method === 'config.set') return configSetReply
          if (method === 'prompt.submit') {
            promptCalled = true
            if (onPromptSubmit) return onPromptSubmit()
            setTimeout(() => {
              onFrameCb({ method: 'event', params: { session_id: 'rt-m1', admission_id: 'adm-m1', type: 'message.final', payload: { text: 'ok' } } })
            }, 0)
            return { status: 'started', admission_id: 'adm-m1', execution_generation: 1 }
          }
          return {}
        })
      }
      return link
    }

    vi.spyOn(hermesDash.DashboardSocket, 'connect').mockResolvedValueOnce(
      makeFakeLink({ ok: false, error: 'provider not configured' }) as never
    )
    await expect(sendDashboardMessage({
      accountId: 'bot-model',
      op: 'sendMessage',
      sessionId: 'sess-m1',
      text: 'switch fail',
      dashboardModel: { id: 'claude-sonnet-4', provider: 'anthropic' }
    }, { onDelta: () => {} })).rejects.toThrow('provider not configured')
    expect(promptCalled).toBe(false)

    // Case 2: config.set succeeds -> run.model updates immediately so readSessionModel during active turn sees new model, not old session.resume model.
    let observedLiveModel: unknown
    vi.spyOn(hermesDash, 'dashboardGet').mockResolvedValue({
      title: 'Bot Chat',
      model_config: { model: 'old-model', provider: 'openai' }
    })
    vi.spyOn(hermesDash.DashboardSocket, 'connect').mockResolvedValueOnce(
      makeFakeLink({ key: 'model', scope: 'session', value: 'claude-sonnet-4' }, async () => {
        observedLiveModel = await readSessionModel('bot-model', 'sess-m1', false)
        expect(active.get('bot-model')?.model).toMatchObject({ id: 'claude-sonnet-4', provider: 'anthropic' })
        throw new DashboardError('stop after check')
      }) as never
    )
    await expect(sendDashboardMessage({
      accountId: 'bot-model',
      op: 'sendMessage',
      sessionId: 'sess-m1',
      text: 'switch ok',
      dashboardModel: { id: 'claude-sonnet-4', provider: 'anthropic' }
    }, { onDelta: () => {} })).rejects.toThrow('stop after check')
    expect(observedLiveModel).toMatchObject({ id: 'claude-sonnet-4', provider: 'anthropic' })
  })

  it('respects a saved reasoning choice on the followed route without reviving stale settings', async () => {
    const { readSessionModel } = await import('./hermesDashboardSessionData')
    const hermesDash = await import('./hermesDashboard')
    const revision = Symbol()
    vi.spyOn(hermesStore, 'getHermesAccountRevision').mockReturnValue(revision)
    vi.spyOn(hermesStore, 'credentialOwner').mockReturnValue('owner-depth')
    vi.spyOn(hermesStore, 'getHermesAccountMetadata').mockReturnValue({
      accountId: 'bot-depth', baseUrl: 'https://dash.example', authMode: 'dashboard',
      dashboardGroup: 'owner-depth', dashboardProfile: 'math', hasApiKey: false, updatedAtMs: 1
    })
    setDashboardAccess('bot-depth', { token: 'valid-token', expiresAt: Date.now() + 120_000 })
    const config = { provider: 'example', follow_profile_config: true, reasoning_config: { effort: 'high' } }
    const session = { title: 'Bot Chat', model: 'same', runtime_revision: 2, runtime_generation: 1, model_config: config }
    const get = vi.spyOn(hermesDash, 'dashboardGet')
    const check = async (detail: Record<string, unknown>, expected: string, resolveCatalog = false) => {
      get.mockResolvedValueOnce(detail).mockResolvedValueOnce({
        model: { default: 'same', provider: 'example' },
        agent: { reasoning_effort: 'medium', reasoning_overrides: { same: 'low' } }
      })
      await expect(readSessionModel('bot-depth', 'thread', resolveCatalog)).resolves.toEqual({
        id: 'same', provider: 'example', reasoningEffort: expected
      })
    }
    await check(session, 'high', true)
    await check({ ...session, title: 'Renamed', billing_provider: 'example',
      model_config: JSON.stringify({ ...config, reasoning_config: { enabled: false } }) }, 'none')
    await check({ ...session, model_config: { ...config, provider: undefined,
      gateway_runtime: { model: 'same', provider: 'example' } } }, 'high')
    await check({ ...session, runtime_revision: undefined }, 'low')
    await check({ ...session, runtime_generation: undefined }, 'low')
    await check({ ...session, model: 'former', model_config: { ...config, provider: undefined } }, 'low')
    await check({ ...session, billing_provider: 'other' }, 'low')
    await check({ ...session, model_config: { ...config, provider: undefined } }, 'low')
    await check({ ...session, model_config: { ...config, room_plumbing: true } }, 'low')
    await check({ ...session, model_config: { ...config, reasoning_config: { effort: 'unknown' } } }, 'low')
    await check({ ...session, model_config: { ...config, session_pins: { reasoning: false } } }, 'low')
    await check({ ...session, model_config: { ...config, model: 'same',
      composer_override_profile: { model: 'former', provider: 'example' } } }, 'low')
  })

  it('readSessionModel preserves session override when profile provider is auto or when explicit config.model has no composer_override_profile', async () => {
    const { readSessionModel } = await import('./hermesDashboardSessionData')
    const hermesDash = await import('./hermesDashboard')
    const rev = Symbol()
    vi.spyOn(hermesStore, 'getHermesAccountRevision').mockReturnValue(rev)
    vi.spyOn(hermesStore, 'credentialOwner').mockReturnValue('owner-sm')
    vi.spyOn(hermesStore, 'getHermesAccountMetadata').mockReturnValue({
      accountId: 'bot-sm', baseUrl: 'https://dash.example', authMode: 'dashboard',
      dashboardGroup: 'owner-sm', dashboardProfile: 'math', hasApiKey: false, updatedAtMs: 1
    })
    setDashboardAccess('bot-sm', { token: 'valid-token', expiresAt: Date.now() + 120_000 })

    // 1. Profile provider is 'auto', session has composer_override_profile with concrete provider matching profile model -> keep session override.
    vi.spyOn(hermesDash, 'dashboardGet').mockImplementation(async (_b, _t, path) => {
      if (path.startsWith('/api/config')) {
        return { model: { default: 'gpt-4.1', provider: 'auto' }, agent: { reasoning_effort: 'medium' } }
      }
      if (path.startsWith('/api/sessions/auto-pinned')) {
        return {
          title: 'Bot Chat',
          model_config: {
            model: 'claude-opus-4-1',
            provider: 'anthropic',
            composer_override_profile: { model: 'gpt-4.1', provider: 'openai' }
          }
        }
      }
      if (path.startsWith('/api/sessions/explicit-no-pin')) {
        return {
          title: 'Bot Chat',
          model_config: {
            model: 'claude-sonnet-4',
            provider: 'anthropic'
          }
        }
      }
      if (path.startsWith('/api/sessions/runtime-route')) {
        return {
          title: 'Bot Chat', model: 'chosen',
          model_config: JSON.stringify({ provider: 'example', gateway_runtime: { model: 'chosen', provider: 'example' } })
        }
      }
      if (path.startsWith('/api/sessions/canonical-route')) {
        return { model: 'chosen', model_config: { follow_profile_config: true, model: 'gpt-4.1', provider: 'example' } }
      }
      if (path.startsWith('/api/sessions/after-turn')) {
        return {
          title: 'Bot Chat', model: 'chosen', runtime_revision: 5, runtime_generation: 1, billing_provider: 'example',
          model_config: JSON.stringify({ provider: 'example', model: 'gpt-4.1' })
        }
      }
      if (path.startsWith('/api/sessions/same-name')) {
        return {
          title: 'Bot Chat', model: 'gpt-4.1', runtime_revision: 5, runtime_generation: 1, billing_provider: 'example',
          model_config: { provider: 'example' }
        }
      }
      if (path.startsWith('/api/sessions/billing-only')) {
        return { title: 'Bot Chat', model: 'past-fallback', billing_provider: 'past', model_config: { provider: 'example' } }
      }
      if (path.startsWith('/api/sessions/stale-pin')) {
        return {
          title: 'Bot Chat',
          model_config: {
            model: 'claude-sonnet-4',
            provider: 'anthropic',
            composer_override_profile: { model: 'older-profile-model', provider: 'openai' }
          }
        }
      }
      return {}
    })

    await expect(readSessionModel('bot-sm', 'auto-pinned', false)).resolves.toMatchObject({
      id: 'claude-opus-4-1',
      provider: 'anthropic'
    })
    // 2. No composer_override_profile, but explicit config.model differs from profile default -> keep explicit session model.
    await expect(readSessionModel('bot-sm', 'explicit-no-pin', false)).resolves.toMatchObject({
      id: 'claude-sonnet-4',
      provider: 'anthropic'
    })
    for (const sessionId of ['runtime-route', 'canonical-route', 'after-turn']) {
      await expect(readSessionModel('bot-sm', sessionId, false)).resolves.toMatchObject({ id: 'chosen', provider: 'example' })
    }
    await expect(readSessionModel('bot-sm', 'same-name', false)).resolves.toMatchObject({ id: 'gpt-4.1', provider: 'example' })
    await expect(readSessionModel('bot-sm', 'billing-only', false)).resolves.toMatchObject({ id: 'gpt-4.1', provider: '' })
    // 3. Stale composer_override_profile (profile default changed) -> still falls back to new profile default.
    await expect(readSessionModel('bot-sm', 'stale-pin', false)).resolves.toMatchObject({
      id: 'gpt-4.1',
      provider: ''
    })
  })

  it('preserves cancellation, login changes, and 401/403 when session.info readback fails during model validation', async () => {
    const { active } = await import('./hermesDashboardCore')
    const hermesDash = await import('./hermesDashboard')
    let rev = Symbol('rev-1')
    const ownerRev = Symbol('owner-rev-1')
    vi.spyOn(hermesStore, 'getHermesAccountRevision').mockImplementation((id) => (id === 'owner-info' ? ownerRev : rev))
    vi.spyOn(hermesStore, 'credentialOwner').mockReturnValue('owner-info')
    vi.spyOn(hermesStore, 'getHermesAccountMetadata').mockReturnValue({
      accountId: 'bot-info', baseUrl: 'https://dash.example', authMode: 'dashboard',
      dashboardGroup: 'owner-info', dashboardProfile: 'math', hasApiKey: false, updatedAtMs: 1
    })
    setDashboardAccess('bot-info', { token: 'valid-token', expiresAt: Date.now() + 120_000 })

    const makeLink = (onSessionInfo: () => Promise<Record<string, unknown>>) => ({
      isOpen: true,
      close: vi.fn(),
      onClose: vi.fn(() => () => {}),
      onFrame: vi.fn(() => () => {}),
      reply: vi.fn(),
      call: vi.fn(async (method: string) => {
        if (method === 'session.resume') {
          return {
            session_id: 'rt-i', stored_session_id: 'sess-i', subscription_id: 'sub-i',
            revision: 1, execution_generation: 1, info: { model: 'old', provider: 'openai' }
          }
        }
        if (method === 'session.mutate') {
          return { operation: 'model', session_id: 'sess-i', revision: 2, execution_generation: 1 }
        }
        if (method === 'session.info') return onSessionInfo()
        return {}
      })
    })

    // 1. Cancellation during session.info readback throws aborted (not model-config-unconfirmed)
    vi.spyOn(hermesDash.DashboardSocket, 'connect').mockResolvedValueOnce(makeLink(async () => {
      const run = active.get('bot-info')
      if (run) run.cancelled = true
      throw new DashboardError('connection closed', 0)
    }) as never)
    await expect(sendDashboardMessage({
      accountId: 'bot-info', op: 'sendMessage', sessionId: 'sess-i', text: 'hi',
      dashboardModel: { id: 'chosen', provider: 'anthropic' }
    }, { onDelta: () => {} })).rejects.toMatchObject({ code: 'aborted' })

    // 2. Login change during session.info readback throws 409 login-changed (not model-config-unconfirmed)
    vi.spyOn(hermesDash.DashboardSocket, 'connect').mockResolvedValueOnce(makeLink(async () => {
      rev = Symbol('rev-2')
      vi.spyOn(hermesStore, 'getHermesAccountMetadata').mockReturnValue({
        accountId: 'bot-info', baseUrl: 'https://other.example', authMode: 'dashboard',
        dashboardGroup: 'owner-info', dashboardProfile: 'math', hasApiKey: false, updatedAtMs: 2
      })
      throw new DashboardError('connection closed', 0)
    }) as never)
    await expect(sendDashboardMessage({
      accountId: 'bot-info', op: 'sendMessage', sessionId: 'sess-i', text: 'hi',
      dashboardModel: { id: 'chosen', provider: 'anthropic' }
    }, { onDelta: () => {} })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Hermes 登录已更改') })

    // 3. 403 on session.info propagates 403; transient error degrades to model-config-unconfirmed
    vi.spyOn(hermesStore, 'getHermesAccountMetadata').mockReturnValue({
      accountId: 'bot-info', baseUrl: 'https://dash.example', authMode: 'dashboard',
      dashboardGroup: 'owner-info', dashboardProfile: 'math', hasApiKey: false, updatedAtMs: 3
    })
    vi.spyOn(hermesDash.DashboardSocket, 'connect').mockResolvedValueOnce(makeLink(async () => {
      throw new DashboardError('forbidden', 403)
    }) as never)
    await expect(sendDashboardMessage({
      accountId: 'bot-info', op: 'sendMessage', sessionId: 'sess-i', text: 'hi',
      dashboardModel: { id: 'chosen', provider: 'anthropic' }
    }, { onDelta: () => {} })).rejects.toMatchObject({ status: 403 })

    vi.spyOn(hermesDash.DashboardSocket, 'connect').mockResolvedValueOnce(makeLink(async () => {
      throw new DashboardError('timeout', 408, 'ws-timeout')
    }) as never)
    await expect(sendDashboardMessage({
      accountId: 'bot-info', op: 'sendMessage', sessionId: 'sess-i', text: 'hi',
      dashboardModel: { id: 'chosen', provider: 'anthropic' }
    }, { onDelta: () => {} })).rejects.toMatchObject({ status: 409, code: 'model-config-unconfirmed' })
  })
})
