import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HERMES_CHANNELS } from '@shared/ipc'
import { DashboardError, DashboardSocket } from './hermesDashboard'
import { dashboardRpc, setDashboardAccess } from './hermesDashboardAccount'
import {
  active,
  clearDashboardState,
  drafts,
  manualCompressions,
  modelCatalogs,
  onDashboard,
  withStatusSocket
} from './hermesDashboardCore'
import { mapCronJob } from './hermesDashboardCron'
import { decideDashboardClarify } from './hermesDashboardApprovals'
import { replaceQueuedPrompt, resumeSessionQueue, stopBackgroundProcess } from './hermesDashboardControl'
import { branchStoredSession, bulkDeleteSessions, rewindSession, setSessionWorkspace } from './hermesDashboardSessionParity'
import { activeMcpOAuthListenerCount, startMcpOAuth } from './hermesMcpOAuth'
import { profileSettingsFrom } from './hermesProfileSettings'
import { extractInlineDataUrlImages, extractJsonObjects, HermesApiError } from './hermesTranscriptMapper'
import { sendHermesMessage, stopHermesRun, streamNativeSessionTurn, streamOpenAICompatTurn } from './hermesClientStream'
import { registerHermesIpc } from './hermesIpc'
import { getHermesAccountRevision, saveHermesAccount } from './hermesStore'

const mock = vi.hoisted(() => ({
  dir: '',
  pooledFetchImpl: vi.fn<(...args: unknown[]) => Promise<Response>>(),
  openExternal: vi.fn(),
  beforeProxyLookup: undefined as ((accountId: string) => Promise<void>) | undefined,
  ipcHandlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  mainFrame: { url: 'file:///app/index.html' },
  windowDestroyed: false,
  contents: {
    mainFrame: { url: 'file:///app/index.html' },
    isDestroyed: () => false,
    send: vi.fn()
  }
}))

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>()
  return {
    ...actual,
    fetch: (...args: unknown[]) => mock.pooledFetchImpl(...args)
  }
})

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => mock.windowDestroyed, webContents: mock.contents }]
  },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
      mock.ipcHandlers.set(channel, fn)
    },
    on: vi.fn()
  },
  app: { getPath: () => mock.dir, isPackaged: true },
  shell: { openExternal: (...args: unknown[]) => mock.openExternal(...args) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString()
  }
}))

vi.mock('../accountProxy', () => ({
  clearProxyConfig: vi.fn(async () => undefined),
  loadAccountProxyUrl: async (accountId: string) => {
    if (mock.beforeProxyLookup) await mock.beforeProxyLookup(accountId)
    return undefined
  }
}))

const ACC = 'acc-hardening'
const API_ACC = 'acc-apikey'

let refreshTokenSeq = 0

async function seedDashboardAccount(accountId = ACC, baseUrl = 'https://dash.example') {
  refreshTokenSeq += 1
  await saveHermesAccount({
    accountId,
    baseUrl,
    dashboardAuth: { provider: 'password', refreshToken: `rt-${refreshTokenSeq}`, profile: 'default' },
    expectedRevision: getHermesAccountRevision(accountId)
  })
  setDashboardAccess(accountId, { token: `tok-${refreshTokenSeq}`, expiresAt: Date.now() + 600_000 })
}

async function seedApiKeyAccount(accountId = API_ACC, baseUrl = 'https://api.example') {
  await saveHermesAccount({
    accountId,
    baseUrl,
    apiKey: 'sk-test-key',
    expectedRevision: getHermesAccountRevision(accountId)
  })
}

function seedModelCatalog(accountId = ACC) {
  modelCatalogs.set(accountId, {
    owner: accountId,
    current: () => true,
    expiresAt: Date.now() + 60_000,
    work: Promise.resolve({ models: [], providers: [] } as never)
  })
}

describe('Main process hardening regressions (all 24 audit items)', () => {
  beforeEach(async () => {
    mock.dir = await mkdtemp(join(tmpdir(), 'hermes-hardening-'))
    mock.pooledFetchImpl.mockReset()
    mock.openExternal.mockReset()
    mock.beforeProxyLookup = undefined
    mock.windowDestroyed = false
    mock.contents.mainFrame.url = 'file:///app/index.html'
    clearDashboardState('*')
    await seedDashboardAccount()
    await seedApiKeyAccount()
  })

  afterEach(async () => {
    clearDashboardState('*')
    vi.restoreAllMocks()
    await rm(mock.dir, { recursive: true, force: true })
  })

  it('1. R2-P0-1: serializes saveFallbackProviders and rejects stale binding before readback/return', async () => {
    let releaseFirstWrite!: () => void
    const events: string[] = []
    mock.pooledFetchImpl.mockImplementation(async (rawUrl, init) => {
      const url = String(rawUrl)
      const method = ((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase()
      if (url.includes('/api/config') && method === 'PUT') {
        events.push(`put:${events.length}`)
        if (events.length === 1) {
          await new Promise<void>((resolve) => { releaseFirstWrite = resolve })
        }
        return Response.json({ ok: true })
      }
      if (url.includes('/api/config') && method === 'GET') {
        events.push(`get:${events.length}`)
        return Response.json({ fallback_providers: [{ provider: 'openai', model: 'gpt-4.1' }] })
      }
      return Response.json({ ok: true })
    })

    const first = dashboardRpc({
      accountId: ACC,
      op: 'saveFallbackProviders',
      entries: [{ provider: 'openai', model: 'gpt-4.1' }]
    })
    await vi.waitFor(() => expect(events).toEqual(['put:0']))
    const second = dashboardRpc({
      accountId: ACC,
      op: 'saveFallbackProviders',
      entries: [{ provider: 'anthropic', model: 'claude-3-7-sonnet' }]
    })
    // Second write must wait behind the serialized queue until first finishes readback
    await Promise.resolve()
    expect(events).toEqual(['put:0'])
    releaseFirstWrite()
    const [matched, stale] = await Promise.all([first, second])
    expect(matched).toMatchObject({ ok: true })
    expect(stale).toMatchObject({ ok: false })
    expect(events).toEqual(['put:0', 'get:1', 'put:2', 'get:3'])

    // Mutate account revision mid-flight during PUT -> must abort with 409 before readback
    let readbackCalled = false
    mock.pooledFetchImpl.mockImplementation(async (rawUrl, init) => {
      const url = String(rawUrl)
      const method = ((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase()
      if (url.includes('/api/config') && method === 'PUT') {
        await seedDashboardAccount(ACC)
        return Response.json({ ok: true })
      }
      readbackCalled = true
      return Response.json({ fallback_providers: [] })
    })
    await expect(
      dashboardRpc({
        accountId: ACC,
        op: 'saveFallbackProviders',
        entries: [{ provider: 'openai', model: 'gpt-4.1' }]
      })
    ).rejects.toThrow(/Hermes (?:登录|连接)已更改/)
    expect(readbackCalled).toBe(false)
  })

  it('2. R2-P0-2 + R4-Sec-1 + R4-Sec-3: extractInlineDataUrlImages runs linearly without ReDoS and enforces MIME/size caps', () => {
    const start1 = performance.now()
    const evilHtml = '<video src="a" '.repeat(2000)
    const r1 = extractInlineDataUrlImages(evilHtml)
    expect(performance.now() - start1).toBeLessThan(100)
    expect(r1.media).toEqual([])

    const start2 = performance.now()
    const evilHtmlClosed = '<video src="a" '.repeat(2000) + '>'
    const r2 = extractInlineDataUrlImages(evilHtmlClosed)
    expect(performance.now() - start2).toBeLessThan(100)
    expect(r2.media).toEqual([])

    const start3 = performance.now()
    const evilMd = '![alt'.repeat(5000) + 'data:image/png;base64,AAAA=='
    const r3 = extractInlineDataUrlImages(evilMd)
    expect(performance.now() - start3).toBeLessThan(100)
    expect(r3.media).toEqual([])

    // Rejects SVG, non-raster image, and non-allowlisted video/audio MIMEs
    const unsafe = extractInlineDataUrlImages([
      '![xss](data:image/svg+xml;base64,PHN2Zy8+)',
      '![tiff](data:image/tiff;base64,AAAA==)',
      '![badvid](data:video/x-evil;base64,AAAA==)',
      '<video src="data:video/x-evil;base64,AAAA=="></video>',
      '<audio src="data:image/svg+xml;base64,PHN2Zy8+"></audio>'
    ].join('\n'))
    expect(unsafe.media).toEqual([])

    // Rejects oversized image (> 12 MB isHermesImageData cap)
    const hugePng = `![huge](data:image/png;base64,${'A'.repeat(12 * 1024 * 1024 + 8)})`
    expect(extractInlineDataUrlImages(hugePng).media).toEqual([])

    // Accepts allowlisted raster image & audio/video data URLs
    const valid = extractInlineDataUrlImages([
      '![ok](data:image/png;base64,AAAA==)',
      '![clip](data:audio/mpeg;base64,AAAA==)',
      '<video src="data:video/webm;base64,AAAA=="></video>'
    ].join('\n'))
    expect(valid.media.map(m => [m.kind, m.mimeType])).toEqual([
      ['image', 'image/png'],
      ['file', 'audio/mpeg'],
      ['file', 'video/webm']
    ])
  })

  it('3. R2-P2-8 + R4-Sec-4: extractJsonObjects handles 40,000 unbalanced braces in <50ms while preserving valid JSON extraction', () => {
    const t0 = performance.now()
    expect(extractJsonObjects('{'.repeat(40_000))).toEqual([])
    expect(performance.now() - t0).toBeLessThan(50)

    const t1 = performance.now()
    expect(extractJsonObjects('{'.repeat(40_000) + '{"ok":true,"n":7}')).toEqual([{ ok: true, n: 7 }])
    expect(performance.now() - t1).toBeLessThan(50)

    expect(extractJsonObjects('prose "quote {"a": {"b": 1}} non-json { foo {"c": 2} bar }')).toEqual([
      { a: { b: 1 } },
      { c: 2 }
    ])
    expect(extractJsonObjects('prose "hello { world" {"status": "ok"}')).toEqual([{ status: 'ok' }])
    expect(extractJsonObjects('{ foo "bar } {"ok": 1}')).toEqual([{ ok: 1 }])
    expect(extractJsonObjects('{"a": "unterminated\n{"ok": 2}')).toEqual([{ ok: 2 }])
  })

  it('4 & 16. R2-P1-12 + R4-Contract-4/5: provider mutations invalidate model catalog only on success and throw on ok:false', async () => {
    // Success paths invalidate modelCatalogs
    const successOps: Array<{ req: Parameters<typeof dashboardRpc>[0]; response: Record<string, unknown> }> = [
      { req: { accountId: ACC, op: 'setProviderEnv', key: 'OPENAI_API_KEY', value: 'sk-123456' }, response: { ok: true } },
      { req: { accountId: ACC, op: 'deleteProviderEnv', key: 'OPENAI_API_KEY' }, response: { ok: true } },
      { req: { accountId: ACC, op: 'addPoolCredential', provider: 'openai', apiKey: 'sk-123456' }, response: { ok: true, provider: 'openai' } },
      { req: { accountId: ACC, op: 'deletePoolCredential', provider: 'openai', index: 1 }, response: { ok: true, provider: 'openai', count: 0 } },
      { req: { accountId: ACC, op: 'submitProviderOAuth', providerId: 'openai', sessionId: 's1', code: 'code-123' }, response: { ok: true, status: 'approved' } },
      { req: { accountId: ACC, op: 'pollProviderOAuth', providerId: 'openai', sessionId: 's1' }, response: { session_id: 's1', status: 'approved' } },
      { req: { accountId: ACC, op: 'disconnectProviderOAuth', providerId: 'openai' }, response: { ok: true, provider: 'openai' } },
      {
        req: {
          accountId: ACC,
          op: 'saveMoaConfig',
          config: { defaultPreset: 'default', activePreset: 'default', presets: {} }
        },
        response: { ok: true, config: { default_preset: 'default', active_preset: 'default', presets: {} } }
      }
    ]
    for (const entry of successOps) {
      seedModelCatalog()
      mock.pooledFetchImpl.mockResolvedValueOnce(Response.json(entry.response))
      await dashboardRpc(entry.req)
      expect(modelCatalogs.has(ACC)).toBe(false)
    }

    // pollProviderOAuth when still pending must NOT invalidate cache
    seedModelCatalog()
    mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ session_id: 's1', status: 'pending' }))
    await dashboardRpc({ accountId: ACC, op: 'pollProviderOAuth', providerId: 'openai', sessionId: 's1' })
    expect(modelCatalogs.has(ACC)).toBe(true)

    // ok:false / success:false failures throw DashboardError and do NOT invalidate cache
    const failOps: Array<Parameters<typeof dashboardRpc>[0]> = [
      { accountId: ACC, op: 'deletePoolCredential', provider: 'openai', index: 1 },
      { accountId: ACC, op: 'disconnectProviderOAuth', providerId: 'openai' },
      { accountId: ACC, op: 'deleteProviderEnv', key: 'OPENAI_API_KEY' },
      { accountId: ACC, op: 'activateCustomEndpoint', endpointId: 'ep1' },
      { accountId: ACC, op: 'deleteCustomEndpoint', endpointId: 'ep1' }
    ]
    for (const req of failOps) {
      seedModelCatalog()
      mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: false, detail: 'gateway rejected' }))
      await expect(dashboardRpc(req)).rejects.toThrow('gateway rejected')
      expect(modelCatalogs.has(ACC)).toBe(true)
    }
  })

  it('5 & 6. R2-P1-15 + R2-P1-17 + R4-Contract-3: webhook ok:false throws, ops forwards actionId, action status forwards archive', async () => {
    mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: false, detail: 'bad secret my-super-secret' }))
    await expect(
      dashboardRpc({
        accountId: ACC,
        op: 'createWebhook',
        webhook: { name: 'wh1', secret: 'my-super-secret' }
      })
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(DashboardError)
      expect((err as DashboardError).message).not.toContain('my-super-secret')
      return true
    })

    mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ success: false, message: 'toggle failed' }))
    await expect(
      dashboardRpc({ accountId: ACC, op: 'toggleWebhookEnabled', name: 'wh1', enabled: false })
    ).rejects.toThrow('toggle failed')

    mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: false, error: 'delete failed' }))
    await expect(
      dashboardRpc({ accountId: ACC, op: 'deleteWebhook', name: 'wh1' })
    ).rejects.toThrow('delete failed')

    // action_id forwarded on runBackup
    mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: true, pid: 101, name: 'backup', action_id: 'act-99', archive: '/tmp/b.tar.gz' }))
    await expect(dashboardRpc({ accountId: ACC, op: 'runBackup' })).resolves.toMatchObject({
      ok: true,
      actionId: 'act-99',
      archive: '/tmp/b.tar.gz'
    })

    // archive forwarded on getGatewayActionStatus
    mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({
      name: 'backup',
      running: false,
      exit_code: 0,
      pid: 101,
      lines: ['done'],
      action_id: 'act-99',
      archive: '  /var/backups/hermes.tar.gz  '
    }))
    await expect(
      dashboardRpc({ accountId: ACC, op: 'getGatewayActionStatus', name: 'backup', actionId: 'act-99' })
    ).resolves.toMatchObject({
      actionId: 'act-99',
      archive: '/var/backups/hermes.tar.gz'
    })
  })

  it('7. R2-P1-18: startMcpOAuth accepts immediate approved/error without sessionId/authUrl and closes loopback cleanly', async () => {
    const fakeLink = {
      isOpen: true,
      call: vi.fn(),
      close: vi.fn(),
      onFrame: vi.fn(() => () => undefined),
      onClose: vi.fn(() => () => undefined)
    }
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(fakeLink as unknown as DashboardSocket)

    fakeLink.call.mockResolvedValueOnce({ ok: true, status: 'approved' })
    await expect(startMcpOAuth(ACC, 'notion')).resolves.toEqual({
      ok: true,
      sessionId: '',
      authUrl: '',
      flow: 'oauth',
      status: 'approved'
    })
    expect(activeMcpOAuthListenerCount()).toBe(0)
    expect(mock.openExternal).not.toHaveBeenCalled()

    fakeLink.call.mockResolvedValueOnce({ ok: false, status: 'error' })
    await expect(startMcpOAuth(ACC, 'notion')).resolves.toEqual({
      ok: false,
      sessionId: '',
      authUrl: '',
      flow: 'oauth',
      status: 'error'
    })
    expect(activeMcpOAuthListenerCount()).toBe(0)

    // Still throws 502 if pending lacks sessionId or authUrl
    fakeLink.call.mockResolvedValueOnce({ ok: true, status: 'pending' })
    await expect(startMcpOAuth(ACC, 'notion')).rejects.toMatchObject({ status: 502 })
    expect(activeMcpOAuthListenerCount()).toBe(0)
  })

  it('8. R3-P1-7 + R4-Sec-7(#3): Cron mutations assert ok, preserve 422 detail, require id, and mapCronJob omits raw extra fields', async () => {
    const mapped = mapCronJob({
      id: 'job-1',
      name: 'Digest',
      schedule: '0 9 * * *',
      internal_secret: 'SHOULD_NOT_LEAK',
      raw_token: 'abc'
    })
    expect(mapped.id).toBe('job-1')
    expect('internal_secret' in mapped).toBe(false)
    expect('raw_token' in mapped).toBe(false)

    // HTTP 422 detail preserved via dashboardRequestDetail
    mock.pooledFetchImpl.mockResolvedValueOnce(
      Response.json({ detail: 'invalid cron expression' }, { status: 422 })
    )
    await expect(
      dashboardRpc({ accountId: ACC, op: 'createJob', job: { name: 'Bad', schedule: 'bad', prompt: 'hi' } })
    ).rejects.toThrow('invalid cron expression')

    // Missing mapped.id on createJob / updateJob / instantiateJobBlueprint throws 502
    mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: true, job: { name: 'NoId' } }))
    await expect(
      dashboardRpc({ accountId: ACC, op: 'createJob', job: { name: 'NoId', schedule: '0 9 * * *', prompt: 'hi' } })
    ).rejects.toMatchObject({ status: 502 })

    mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: true, job: { name: 'NoId' } }))
    await expect(
      dashboardRpc({ accountId: ACC, op: 'updateJob', jobId: 'job-1', updates: { name: 'NoId' } })
    ).rejects.toMatchObject({ status: 502 })

    mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: true, job: { name: 'NoId' } }))
    await expect(
      dashboardRpc({ accountId: ACC, op: 'instantiateJobBlueprint', blueprint: 'daily', values: {} })
    ).rejects.toMatchObject({ status: 502 })

    // HTTP 200 { ok: false } throws across toggleJob (pause/resume), runJob, deleteJob
    for (const req of [
      { accountId: ACC, op: 'toggleJob' as const, jobId: 'job-1', pause: true },
      { accountId: ACC, op: 'toggleJob' as const, jobId: 'job-1', pause: false },
      { accountId: ACC, op: 'runJob' as const, jobId: 'job-1' },
      { accountId: ACC, op: 'deleteJob' as const, jobId: 'job-1' }
    ]) {
      mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: false, detail: 'cron rejected' }))
      await expect(dashboardRpc(req)).rejects.toThrow('cron rejected')
    }
  })

  it('9. R3-P1-8 + R3-P2-10: streamOpenAICompatTurn validates JSON fallback, caps stream text & tools, and resets responseReceived on 404 retry', async () => {
    const noopCallbacks = { onDelta: vi.fn() }

    // Non-object / invalid JSON fallback throws 502
    for (const body of ['not-json', '[]', '"hello"']) {
      await expect(
        streamOpenAICompatTurn({
          accountId: API_ACC,
          baseUrl: 'https://api.example',
          sessionKey: 'k1',
          userContent: 'hi',
          controller: new AbortController(),
          callbacks: noopCallbacks,
          fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
        })
      ).rejects.toMatchObject({ status: 502 })
    }

    // Caps HermesStreamText.raw at 2 MB and tools.length at 500
    const sseChunks: string[] = []
    for (let i = 0; i < 510; i++) {
      sseChunks.push(`event: tool.started\ndata: ${JSON.stringify({ tool_id: `t_${i}`, tool_name: 'bash' })}\n\n`)
    }
    const halfMb = 'x'.repeat(600 * 1024)
    for (let i = 0; i < 5; i++) {
      sseChunks.push(`event: assistant.delta\ndata: ${JSON.stringify({ delta: halfMb })}\n\n`)
    }
    sseChunks.push('event: done\ndata: {}\n\n')
    const sseBody = sseChunks.join('')
    const streamRes = await streamNativeSessionTurn({
      accountId: API_ACC,
      baseUrl: 'https://api.example',
      sessionId: 's-1',
      sessionKey: 'k1',
      userContent: 'hi',
      controller: new AbortController(),
      callbacks: noopCallbacks,
      fetchImpl: async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    expect(streamRes.tools?.length).toBe(500)
    expect(streamRes.text.length).toBe(2 * 1024 * 1024)

    // 404 retry resets responseReceived so stopHermesRun before second response aborts cleanly without stop_unconfirmed
    let callNum = 0
    let secondFetchPending!: () => void
    const sendPromise = sendHermesMessage({
      accountId: API_ACC,
      sessionId: 'stale-sess',
      text: 'hello',
      callbacks: noopCallbacks,
      fetchImpl: async (url, init) => {
        const href = String(url)
        if (href.endsWith('/api/sessions')) {
          return Response.json({ id: 'fresh-sess' })
        }
        callNum += 1
        if (callNum === 1) {
          return Response.json({ error: { code: 'session_not_found', message: 'gone' } }, { status: 404 })
        }
        secondFetchPending()
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
      }
    })
    await new Promise<void>((resolve) => { secondFetchPending = resolve })
    await expect(stopHermesRun(API_ACC)).resolves.toBeUndefined()
    await expect(sendPromise).rejects.toThrow()
  })

  it('10. R3-P1-9 + R3-P2-9: onDashboard/acquireStatusSocket detect revision change during checkDashboardDirect & clearDashboardState deletes manualCompressions', async () => {
    const ctrl = new AbortController()
    manualCompressions.set(ACC, ctrl)
    clearDashboardState(ACC)
    expect(ctrl.signal.aborted).toBe(true)
    expect(manualCompressions.has(ACC)).toBe(false)

    // Revision changes while awaiting checkDashboardDirect(id)
    mock.beforeProxyLookup = async () => {
      await seedDashboardAccount(ACC)
    }
    await expect(onDashboard(ACC, async () => 'ok')).rejects.toThrow('Hermes 登录已更改')

    mock.beforeProxyLookup = async () => {
      await seedDashboardAccount(ACC)
    }
    await expect(withStatusSocket(ACC, async () => 'ok')).rejects.toThrow('Hermes 登录已更改')
  })

  it('11. R3-P1-10: session parity mutations abort on revision change mid-flight without corrupting new caches', async () => {
    const fakeLink = {
      isOpen: true,
      call: vi.fn(),
      close: vi.fn(),
      onFrame: vi.fn(() => () => undefined),
      onClose: vi.fn(() => () => undefined)
    }
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(fakeLink as unknown as DashboardSocket)

    // bulkDeleteSessions: revision changes during POST -> must throw and NOT delete drafts
    const accDrafts = new Map([['draft_1', { id: 'draft_1', title: 'Keep' } as never]])
    drafts.set(ACC, accDrafts)
    mock.pooledFetchImpl.mockImplementationOnce(async () => {
      await seedDashboardAccount(ACC)
      return Response.json({ ok: true, deleted: 1, deleted_ids: ['sess-1'], skipped_active: [] })
    })
    await expect(
      bulkDeleteSessions(ACC, { accountId: ACC, op: 'bulkDeleteSessions', ids: ['sess-1', 'draft_1'] })
    ).rejects.toThrow('Hermes')
    expect(accDrafts.has('draft_1')).toBe(true)

    // branchStoredSession fallback: revision changes during session.branch_stored -> throws
    mock.pooledFetchImpl.mockResolvedValueOnce(new Response('not found', { status: 404 }))
    fakeLink.call.mockImplementation(async (method: string) => {
      if (method === 'session.resume') throw new DashboardError('unsupported', -32601)
      if (method === 'session.branch_stored') {
        await seedDashboardAccount(ACC)
        return { session_id: 'branched-1' }
      }
      return {}
    })
    await expect(
      branchStoredSession(ACC, { accountId: ACC, op: 'branchStoredSession', parentSessionId: 'sess-1' })
    ).rejects.toThrow('Hermes')

    // rewindSession: revision changes while session.mutate resolves -> throws
    mock.pooledFetchImpl.mockResolvedValueOnce(
      Response.json({ session_id: 'sess-1', exists: true, runtime_revision: 1, runtime_generation: 1 })
    )
    fakeLink.call.mockImplementationOnce(async () => {
      await seedDashboardAccount(ACC)
      return { session_id: 'sess-1', rewound_count: 1 }
    })
    await expect(
      rewindSession(ACC, { accountId: ACC, op: 'rewindSession', sessionId: 'sess-1', targetMessageId: 2 })
    ).rejects.toThrow('Hermes')

    // setSessionWorkspace: revision changes while session.mutate resolves -> throws
    mock.pooledFetchImpl.mockResolvedValueOnce(
      Response.json({ session_id: 'sess-1', exists: true, runtime_revision: 1, runtime_generation: 1 })
    )
    fakeLink.call.mockImplementationOnce(async () => {
      await seedDashboardAccount(ACC)
      return { session_id: 'sess-1', cwd: '/tmp' }
    })
    await expect(
      setSessionWorkspace(ACC, { accountId: ACC, op: 'setSessionWorkspace', sessionId: 'sess-1', cwd: '/tmp' })
    ).rejects.toThrow('Hermes')
  })

  it('12. R3-P1-11: setToolsetModel, setToolsetProvider, setTerminalBackend serialize and reject binding changes', async () => {
    let releaseFirst!: () => void
    const order: string[] = []
    mock.pooledFetchImpl.mockImplementation(async (rawUrl) => {
      const url = String(rawUrl)
      if (url.includes('/model')) {
        order.push('model-start')
        await new Promise<void>((resolve) => { releaseFirst = resolve })
        order.push('model-end')
        return Response.json({ ok: true, name: 'web', model: 'gpt-4.1' })
      }
      order.push('backend-run')
      return Response.json({ ok: true, backend: 'docker' })
    })
    const first = dashboardRpc({ accountId: ACC, op: 'setToolsetModel', name: 'web', model: 'gpt-4.1' })
    await vi.waitFor(() => expect(order).toEqual(['model-start']))
    const second = dashboardRpc({ accountId: ACC, op: 'setTerminalBackend', backend: 'docker' })
    await Promise.resolve()
    expect(order).toEqual(['model-start'])
    releaseFirst()
    await Promise.all([first, second])
    expect(order).toEqual(['model-start', 'model-end', 'backend-run'])

    for (const req of [
      { accountId: ACC, op: 'setToolsetModel' as const, name: 'web', model: 'gpt-4.1' },
      { accountId: ACC, op: 'setToolsetProvider' as const, name: 'web', provider: 'firecrawl' },
      { accountId: ACC, op: 'setTerminalBackend' as const, backend: 'docker' }
    ]) {
      mock.pooledFetchImpl.mockImplementationOnce(async () => {
        await seedDashboardAccount(ACC)
        return Response.json({ ok: true })
      })
      await expect(dashboardRpc(req)).rejects.toThrow(/Hermes (?:登录|连接)已更改/)
    }
  })

  it('13. R3-P1-12: decideDashboardClarify throws DashboardError on ok:false, success:false, answered:false, or error/rejected/not_found status', async () => {
    const fakeLink = {
      isOpen: true,
      call: vi.fn(),
      close: vi.fn(),
      onFrame: vi.fn(() => () => undefined),
      onClose: vi.fn(() => () => undefined)
    }
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(fakeLink as unknown as DashboardSocket)

    for (const reply of [
      { ok: false, detail: 'nope' },
      { success: false, message: 'failed' },
      { answered: false },
      { status: 'not_found' },
      { status: 'error', error: 'boom' },
      { status: 'rejected' }
    ]) {
      fakeLink.call.mockResolvedValueOnce(reply)
      await expect(
        decideDashboardClarify(ACC, {
          accountId: ACC,
          op: 'decideClarify',
          clarifyId: 'cl-1',
          outcome: 'submitted',
          answers: { q1: 'yes' }
        })
      ).rejects.toBeInstanceOf(DashboardError)
    }
  })

  it('14. R3-P1-13: skill hub spawn mutations throw DashboardError with sanitized detail on ok:false / success:false', async () => {
    for (const req of [
      { accountId: ACC, op: 'installSkillHub' as const, identifier: 'demo/skill' },
      { accountId: ACC, op: 'uninstallSkillHub' as const, name: 'demo-skill' },
      { accountId: ACC, op: 'updateSkillHub' as const }
    ]) {
      mock.pooledFetchImpl.mockResolvedValueOnce(
        Response.json({ ok: false, detail: 'failed with Authorization: Bearer secret-tok' })
      )
      await expect(dashboardRpc(req)).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(DashboardError)
        expect((err as DashboardError).message).not.toContain('secret-tok')
        return true
      })
    }
  })

  it('15. R3-P1-14: control ops skip forwarded/cancelled/stale active run sockets and assert isCurrent() after await', async () => {
    const staleSocket = { isOpen: true, call: vi.fn(), close: vi.fn() }
    const statusSocket = {
      isOpen: true,
      call: vi.fn(),
      close: vi.fn(),
      onFrame: vi.fn(() => () => undefined),
      onClose: vi.fn(() => () => undefined)
    }
    vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(statusSocket as unknown as DashboardSocket)

    active.set(ACC, {
      ready: Promise.resolve(true),
      socket: staleSocket as unknown as DashboardSocket,
      runtime: 'rt-1',
      storedSessionId: 'sess-1',
      forwarded: true,
      cancelled: false,
      detailsLoginCurrent: () => true,
      pending: new Map(),
      approvalQueueIds: new Map(),
      approvalGenerations: new Map(),
      toolDetails: new Map()
    })

    // Forwarded run socket must NOT be reused; status socket is used instead
    statusSocket.call.mockImplementationOnce(async () => ({ ok: true }))
    await expect(
      resumeSessionQueue(ACC, { accountId: ACC, op: 'resumeSessionQueue', sessionId: 'sess-1' })
    ).resolves.toEqual({ resumed: true, supported: true })
    expect(staleSocket.call).not.toHaveBeenCalled()

    // Non-forwarded active run socket whose login changes mid-flight must throw 409 after await
    active.get(ACC)!.forwarded = false
    staleSocket.call.mockImplementationOnce(async () => {
      await seedDashboardAccount(ACC)
      return { status: 'killed' }
    })
    await expect(
      stopBackgroundProcess(ACC, { accountId: ACC, op: 'stopBackgroundProcess', sessionId: 'sess-1', processId: 'p1' })
    ).rejects.toMatchObject({ status: 409 })

    // Cancelled active run socket must NOT be reused by replaceQueuedPrompt
    active.get(ACC)!.cancelled = true
    staleSocket.call.mockReset()
    statusSocket.call.mockImplementation(async (method: string) => {
      if (method === 'session.resume') return { session_id: 'rt-2' }
      if (method === 'prompt.replace_queued') return { admission_id: 'adm-1', status: 'queued' }
      return {}
    })
    await expect(
      replaceQueuedPrompt(ACC, { accountId: ACC, op: 'replaceQueuedPrompt', sessionId: 'sess-1', admissionId: 'adm-1', text: 'updated' })
    ).resolves.toMatchObject({ admissionId: 'adm-1', status: 'queued' })
    expect(staleSocket.call).not.toHaveBeenCalled()
  })

  it('16. R4-Contract-4 + R4-Contract-5 + R2-P2-6: Memory, Workspace, and Integration mutations reject HTTP 200 ok:false/success:false', async () => {
    // saveMemoryProviderConfig scrubs secrets on ok:false
    mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ok: false, detail: 'bad api key my-mem-secret-999' }))
    await expect(
      dashboardRpc({
        accountId: ACC,
        op: 'saveMemoryProviderConfig',
        provider: 'mem0',
        values: { api_key: 'my-mem-secret-999' }
      })
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(DashboardError)
      expect((err as DashboardError).message).not.toContain('my-mem-secret-999')
      return true
    })

    // saveProfileSoul checks BOTH /soul and /description responses
    mock.pooledFetchImpl
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: false, detail: 'description rejected' }))
    await expect(
      dashboardRpc({ accountId: ACC, op: 'saveProfileSoul', content: 'soul', description: 'desc' })
    ).rejects.toThrow('description rejected')

    const mutations: Array<Parameters<typeof dashboardRpc>[0]> = [
      { accountId: ACC, op: 'saveMemoryFile', target: 'memory', content: 'hi' },
      { accountId: ACC, op: 'saveLearningNode', id: 'n1', content: 'x' },
      { accountId: ACC, op: 'deleteLearningNode', id: 'n1' },
      { accountId: ACC, op: 'resetMemory', target: 'memory' },
      { accountId: ACC, op: 'saveSkillContent', name: 'my-skill', content: '# Skill' },
      { accountId: ACC, op: 'createSkill', name: 'my-skill', content: '# Skill' },
      { accountId: ACC, op: 'lockSkill', name: 'my-skill', locked: true },
      { accountId: ACC, op: 'removeMcpServer', name: 'notion' },
      { accountId: ACC, op: 'updateMcpServerTools', name: 'notion', include: ['search'] }
    ]
    for (const req of mutations) {
      if (req.op === 'saveMemoryFile') {
        mock.pooledFetchImpl
          .mockResolvedValueOnce(Response.json({ profiles: [{ name: 'default' }] }))
          .mockResolvedValueOnce(Response.json({ terminal: { backend: 'local' } }))
          .mockResolvedValueOnce(Response.json({ text: 'old' }))
      }
      mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ success: false, message: `${req.op} rejected` }))
      await expect(dashboardRpc(req)).rejects.toThrow(`${req.op} rejected`)
    }

    // Skill endpoints preserve sanitized HTTP 400/404 JSON detail from Hermes Dashboard
    mock.pooledFetchImpl.mockResolvedValueOnce(
      Response.json({ detail: 'Description is 222 chars; a skill description must fit the 60-char skill index.' }, { status: 400 })
    )
    await expect(
      dashboardRpc({ accountId: ACC, op: 'createSkill', name: 'intelligent-ui', content: '# Skill' })
    ).rejects.toThrow(/60-char skill index/)
    mock.pooledFetchImpl.mockResolvedValueOnce(
      Response.json({ detail: "Skill 'intelligent-ui' not found." }, { status: 404 })
    )
    await expect(
      dashboardRpc({ accountId: ACC, op: 'getSkillContent', name: 'intelligent-ui' })
    ).rejects.toThrow(/not found/i)
  })

  it.each([
    { op: 'createWorkspaceDir', mode: 'managed', path: 'docs/sub' },
    { op: 'deleteWorkspaceFile', mode: 'managed', path: 'docs/note.txt' },
    { op: 'renameWorkspacePath', mode: 'fs', path: 'docs/note.txt', name: 'new.txt' },
    { op: 'writeWorkspaceFile', mode: 'fs', path: 'docs/note.txt', content: 'new' }
  ] as const)('rejects explicit $op refusals and accepts legacy receipts', async operation => {
    const req = { accountId: ACC, ...operation }
    for (const receipt of [false, { ok: false }, { success: false, message: 'refused' }]) {
      mock.pooledFetchImpl.mockResolvedValueOnce(Response.json(receipt))
      await expect(dashboardRpc(req)).rejects.toThrow(DashboardError)
    }
    for (const receipt of [Response.json({ success: true }), Response.json({}), new Response(null, { status: 204 })]) {
      mock.pooledFetchImpl.mockResolvedValueOnce(receipt)
      await expect(dashboardRpc(req)).resolves.toBeDefined()
    }
  })

  describe.each(['memory', 'user'] as const)('memory file %s', target => {
    const save = { accountId: ACC, op: 'saveMemoryFile', target, content: 'updated' } as const
    const name = target === 'memory' ? 'MEMORY.md' : 'USER.md'
    const other = target === 'memory' ? 'user' : 'memory'

    it.each([{ byteSize: 14, truncated: false }, { truncated: true }])('isolates an incomplete file %j and refuses to overwrite it', async metadata => {
      const writes: string[] = []
      mock.pooledFetchImpl.mockImplementation(async input => {
        const { pathname, searchParams } = new URL(String(input))
        if (pathname === '/api/learning/graph') return Response.json({ nodes: [{ id: 'node' }] })
        if (pathname === '/api/fs/read-text') {
          return Response.json(searchParams.get('path')?.endsWith(name)
            ? { text: 'head', ...metadata } : { text: '备注🌙', byteSize: 10 })
        }
        if (pathname === '/api/fs/write-text') writes.push(pathname)
        return Response.json({})
      })
      await expect(dashboardRpc({ accountId: ACC, op: 'getMemoryOverview' })).resolves.toMatchObject({
        filesEditable: true, incompleteFiles: [target], [target + 'Content']: '', [other + 'Content']: '备注🌙',
        learningNodes: [{ id: 'node' }]
      })
      await expect(dashboardRpc({ ...save, expectedContent: 'head' })).rejects.toThrow('无法读取完整记忆文件')
      await expect(dashboardRpc(save)).rejects.toThrow('无法读取完整记忆文件')
      expect(writes).toEqual([])
    })

    it('rejects explicit refusals and accepts legacy reads, empty files and missing files', async () => {
      for (const [read, receipt, accepted] of [
        [Response.json({ text: 'old' }), Response.json(false), false],
        [Response.json({ text: 'old' }), Response.json({ ok: false }), false],
        [Response.json({ text: 'old' }), new Response(null, { status: 204 }), true],
        [Response.json({ text: '', byteSize: 0 }), Response.json({}), true],
        [new Response(null, { status: 404 }), Response.json({ ok: true }), true]
      ] as const) {
        mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({}))
          .mockResolvedValueOnce(read).mockResolvedValueOnce(receipt)
        const result = dashboardRpc(save)
        if (accepted) await expect(result).resolves.toBeDefined()
        else await expect(result).rejects.toThrow('保存记忆文件失败')
      }
    })

    it('does not post after a login change during the preflight read', async () => {
      mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({}))
        .mockImplementationOnce(async () => {
          await seedDashboardAccount()
          return Response.json({ text: 'old' })
        })
      await expect(dashboardRpc({ ...save, expectedContent: 'old' })).rejects.toThrow('登录已更改')
      expect(mock.pooledFetchImpl).toHaveBeenCalledTimes(3)
    })
  })

  describe('workspace fs text completeness', () => {
    const file = { accountId: ACC, mode: 'fs', path: 'note.txt' } as const

    it.each([
      { text: 'head\n', byteSize: 16 },
      { text: 'head\n', byteSize: 16, truncated: false },
      { text: '', byteSize: 16, truncated: false },
      { text: 'head', byteSize: 0 },
      { text: 'head', byteSize: 3 },
      { text: 'head', byteSize: 4, truncated: true }
    ])('makes an incomplete preview read-only and blocks a repeated partial read %j', async data => {
      mock.pooledFetchImpl.mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(Response.json(data))
      await expect(dashboardRpc({ ...file, op: 'readWorkspaceFile' }))
        .resolves.toMatchObject({ text: data.text, truncated: true })
      await expect(dashboardRpc({
        ...file, op: 'writeWorkspaceFile', content: data.text + 'x', expected: { path: file.path, text: data.text }
      })).rejects.toThrow('无法安全编辑')
      expect(mock.pooledFetchImpl).toHaveBeenCalledTimes(2)
    })

    it('does not confirm a save when only the readback has a byte length mismatch', async () => {
      mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ text: 'old', byteSize: 3 }))
        .mockResolvedValueOnce(Response.json({ ok: true }))
        .mockResolvedValueOnce(Response.json({ text: 'new', byteSize: 10, truncated: false }))
      await expect(dashboardRpc({
        ...file, op: 'writeWorkspaceFile', content: 'new', expected: { path: file.path, text: 'old' }
      })).rejects.toThrow('回读未能确认')
      expect(mock.pooledFetchImpl).toHaveBeenCalledTimes(3)
    })

    it.each([
      { text: '', byteSize: 0 },
      { text: '\ufeff中文🚀\r\na\rb\n', byteSize: 19 },
      { text: 'legacy' }
    ])('keeps complete and legacy previews editable %j', async data => {
      const content = data.text + 'x'
      mock.pooledFetchImpl.mockResolvedValueOnce(Response.json(data))
        .mockResolvedValueOnce(Response.json({ ok: true }))
        .mockResolvedValueOnce(Response.json({ text: content, byteSize: Buffer.byteLength(content) }))
      await expect(dashboardRpc({
        ...file, op: 'writeWorkspaceFile', content, expected: { path: file.path, text: data.text }
      })).resolves.toMatchObject({ text: content, truncated: false })
      expect(mock.pooledFetchImpl).toHaveBeenCalledTimes(3)
    })
  })

  describe.each(['fs', 'managed'] as const)('workspace save in %s mode', mode => {
    const path = 'note.txt'
    const req = {
      accountId: ACC, op: 'writeWorkspaceFile', mode, path, content: 'new', expected: { path, text: 'old' }
    } as const
    const read = (text: string) => Response.json(mode === 'managed'
      ? { path, size: Buffer.byteLength(text), data_url: 'data:text/plain;base64,' + Buffer.from(text).toString('base64') }
      : { path, byteSize: Buffer.byteLength(text), text })

    it.each([1, 2, 3])('stops after step %i when the user logs in again', async changedAt => {
      let step = 0
      mock.pooledFetchImpl.mockImplementation(async () => {
        if (++step === changedAt) await seedDashboardAccount()
        return step === 1 ? read('old') : step === 2 ? Response.json({ ok: true }) : read('new')
      })
      await expect(dashboardRpc(req)).rejects.toThrow('登录已更改')
      expect(mock.pooledFetchImpl).toHaveBeenCalledTimes(changedAt)
    })

    it('rechecks the baseline when the write requires a refresh', async () => {
      mock.pooledFetchImpl.mockResolvedValueOnce(read('old'))
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(Response.json({ access_token: 'access', refresh_token: 'next', expires_at: Date.now() / 1000 + 600 }))
        .mockResolvedValueOnce(read('changed'))
      await expect(dashboardRpc(req)).rejects.toThrow('已有新修改')
      expect(mock.pooledFetchImpl).toHaveBeenCalledTimes(4)
    })

    it('refreshes a 401 at readback without replaying the accepted write', async () => {
      mock.pooledFetchImpl.mockResolvedValueOnce(read('old'))
        .mockResolvedValueOnce(Response.json({ ok: true }))
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(Response.json({ access_token: 'access', refresh_token: 'next', expires_at: Date.now() / 1000 + 600 }))
        .mockResolvedValueOnce(read('new'))
      await expect(dashboardRpc(req)).resolves.toMatchObject({ text: 'new' })
      expect(mock.pooledFetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname))
        .toEqual(mode === 'managed'
          ? ['/api/files/read', '/api/files/upload', '/api/files/read', '/auth/native/refresh', '/api/files/read']
          : ['/api/fs/read-text', '/api/fs/write-text', '/api/fs/read-text', '/auth/native/refresh', '/api/fs/read-text'])
    })
  })

  it.each([false, { success: false }])('stops before verification on an explicit managed upload refusal %j', async receipt => {
    mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ size: 3, data_url: 'data:text/plain;base64,YWJj' }))
      .mockResolvedValueOnce(Response.json(receipt))
    await expect(dashboardRpc({
      accountId: ACC, op: 'writeWorkspaceFile', mode: 'managed', path: 'note.txt', content: 'new',
      expected: { path: 'note.txt', text: 'abc' }
    })).rejects.toThrow('网关未保存文件')
    expect(mock.pooledFetchImpl).toHaveBeenCalledTimes(2)
  })

  it.each([
    { size: 9 }, { size: 1 }, { size: 0 }, { size: 3, truncated: true }
  ])('leaves the original file intact on an incomplete managed download %j', async metadata => {
    const destination = join(mock.dir, 'old.txt')
    await writeFile(destination, 'original')
    const req = { accountId: ACC, mode: 'managed', path: 'docs/note.txt' } as const
    const payload = { ...metadata, data_url: 'data:text/plain;base64,YWJj' }
    mock.pooledFetchImpl.mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json(payload))
      .mockResolvedValueOnce(Response.json(payload))
    await expect(dashboardRpc({ ...req, op: 'downloadWorkspaceFile' }, async () => destination))
      .rejects.toThrow('文件内容')
    expect(await readFile(destination, 'utf8')).toBe('original')
    expect((await readdir(mock.dir)).filter(name => name.endsWith('.part'))).toEqual([])
    await expect(dashboardRpc({ ...req, op: 'readWorkspaceBinaryFile' })).rejects.toThrow('文件内容')
  })

  it.each(['', '正常'])('allows a complete managed fallback download of %j', async content => {
    const destination = join(mock.dir, 'out.txt')
    const bytes = Buffer.from(content)
    mock.pooledFetchImpl.mockResolvedValueOnce(new Response(null, { status: 405 }))
      .mockResolvedValueOnce(Response.json({ size: bytes.length, data_url: 'data:text/plain;base64,' + bytes.toString('base64') }))
    await expect(dashboardRpc({ accountId: ACC, mode: 'managed', path: 'note.txt', op: 'downloadWorkspaceFile' },
      async () => destination)).resolves.toEqual({ saved: true })
    expect(await readFile(destination, 'utf8')).toBe(content)
  })

  it.each([{ size: 9 }, { size: 1 }, { size: 3, truncated: true }])('keeps a partial managed text preview read-only %j', async metadata => {
    mock.pooledFetchImpl.mockResolvedValueOnce(Response.json({ ...metadata, data_url: 'data:text/plain;base64,YWJj' }))
    await expect(dashboardRpc({ accountId: ACC, mode: 'managed', path: 'note.txt', op: 'readWorkspaceFile' }))
      .resolves.toMatchObject({ text: 'abc', truncated: true })
  })

  it('20. R3-P2-12: profileSettingsFrom maps null -> "" for choice fields allowing "" and false -> "none" for delegation.reasoning_effort', () => {
    const settings = profileSettingsFrom({
      agent: { service_tier: null, text_verbosity: null },
      terminal: { vercel_runtime: null },
      delegation: { reasoning_effort: null }
    })
    expect(settings['agent.service_tier']).toBe('')
    expect(settings['agent.text_verbosity']).toBe('')
    expect(settings['terminal.vercel_runtime']).toBe('')
    expect(settings['delegation.reasoning_effort']).toBe('')

    const disabledDelegation = profileSettingsFrom({
      delegation: { reasoning_effort: false }
    })
    expect(disabledDelegation['delegation.reasoning_effort']).toBe('none')
  })

  it('22. R4-Sec-7(#1/#2): transcribeAudio validation, API-key sendMessage text validation, and hermesIpc assertDesktop hardening', async () => {
    // transcribeAudio rejects non-audio, oversized, and invalid mimeType
    await expect(
      dashboardRpc({ accountId: ACC, op: 'transcribeAudio', dataUrl: 'data:text/html;base64,AAAA' })
    ).rejects.toBeInstanceOf(DashboardError)
    await expect(
      dashboardRpc({
        accountId: ACC,
        op: 'transcribeAudio',
        dataUrl: `data:audio/webm;base64,${'A'.repeat(25 * 1024 * 1024 + 10)}`
      })
    ).rejects.toBeInstanceOf(DashboardError)
    await expect(
      dashboardRpc({
        accountId: ACC,
        op: 'transcribeAudio',
        dataUrl: 'data:audio/webm;base64,AAAA',
        mimeType: 'audio/webm\r\nX-Injected: 1'
      })
    ).rejects.toBeInstanceOf(DashboardError)

    // API-key sendMessage rejects non-string and >200_000 char text
    await expect(
      sendHermesMessage({
        accountId: API_ACC,
        text: 123 as unknown as string,
        callbacks: { onDelta: vi.fn() }
      })
    ).rejects.toBeInstanceOf(HermesApiError)
    await expect(
      sendHermesMessage({
        accountId: API_ACC,
        text: 'a'.repeat(200_001),
        callbacks: { onDelta: vi.fn() }
      })
    ).rejects.toMatchObject({ status: 400 })

    // hermesIpc assertDesktop rejects destroyed window and disallowed senderFrame origin
    registerHermesIpc(() => ({
      webContents: mock.contents,
      isDestroyed: () => mock.windowDestroyed
    }) as never)
    const rpcHandler = mock.ipcHandlers.get(HERMES_CHANNELS.rpc)
    expect(rpcHandler).toBeTypeOf('function')

    const validEvent = { sender: mock.contents, senderFrame: mock.contents.mainFrame }
    mock.contents.mainFrame.url = 'https://evil.example/page.html'
    await expect(rpcHandler!(validEvent, { accountId: API_ACC, op: 'sendMessage', text: 'hi' })).rejects.toThrow('Desktop window required')

    mock.contents.mainFrame.url = 'file:///app/index.html'
    mock.windowDestroyed = true
    await expect(rpcHandler!(validEvent, { accountId: API_ACC, op: 'sendMessage', text: 'hi' })).rejects.toThrow('Desktop window required')
    mock.windowDestroyed = false

    // API-key sendMessage via IPC also rejects >200_000 text
    await expect(
      rpcHandler!(validEvent, { accountId: API_ACC, op: 'sendMessage', text: 'a'.repeat(200_001) })
    ).resolves.toMatchObject({ ok: false, status: 400 })
  })
})
