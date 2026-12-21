import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HERMES_CHANNELS, type HermesConfigureRequest } from '@shared/ipc'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { dashboardManagedPreviewData } from './hermesDashboard'
import {
  clearDashboardState,
  clearSidebarSessionsProbe,
  emitVoiceTranscript,
  isSidebarSessionsProbeActive,
  markSidebarSessionsProbeUnsupported,
  setVoiceChunkHandler,
  sidebarSessionsProbes
} from './hermesDashboardCore'
import { completedReplyPreview, registerHermesIpc, sanitizeDownloadFilename } from './hermesIpc'
import { clearHermesAccount, getHermesAccount, getHermesAccountRevision, saveHermesAccount, updateHermesAccountModel } from './hermesStore'

const mock = vi.hoisted(() => ({
  path: '',
  encryption: true,
  backend: 'gnome_libsecret',
  decryptCalls: 0,
  fetch: vi.fn<typeof fetch>(),
  handlers: new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>(),
  listeners: new Map<string, (event: unknown, arg: unknown) => void>(),
  sent: [] as Array<{ channel: string; payload: unknown }>
}))
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (channel: string, payload: unknown) => mock.sent.push({ channel, payload })
      }
    }]
  },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, arg: unknown) => Promise<unknown>) => mock.handlers.set(channel, handler),
    on: (channel: string, handler: (event: unknown, arg: unknown) => void) => mock.listeners.set(channel, handler)
  },
  app: { getPath: () => mock.path },
  safeStorage: {
    isEncryptionAvailable: () => mock.encryption,
    getSelectedStorageBackend: () => mock.backend,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => {
      mock.decryptCalls += 1
      return value.toString()
    }
  }
}))
vi.mock('../accountProxy', () => ({ clearProxyConfig: vi.fn(), loadAccountProxyUrl: async () => undefined }))
vi.mock('../proxyTransport', () => ({ proxyFetch: (_proxy: unknown, ...args: Parameters<typeof fetch>) => mock.fetch(...args) }))

beforeAll(() => registerHermesIpc())
beforeEach(async () => {
  mock.path = await mkdtemp(join(tmpdir(), 'hermes-ipc-test-'))
  mock.encryption = true
  mock.backend = 'gnome_libsecret'
  mock.decryptCalls = 0
  mock.sent.length = 0
  mock.fetch.mockReset()
  mock.fetch.mockImplementation(async (url) => {
    if (String(url).endsWith('/v1/models')) return Response.json({ data: [{ id: 'hermes-agent' }] })
    if (String(url).endsWith('/health')) return Response.json({ status: 'ok' })
    return new Response(null, { status: 404 })
  })
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(mock.path, { recursive: true, force: true })
})

const call = (channel: string, arg: unknown) => mock.handlers.get(channel)!(null, arg)
const configure = (request: HermesConfigureRequest) => call(HERMES_CHANNELS.configure, request)

it('notifies only completed replies and supplies a generic preview for media without a caption', () => {
  const media = [{ kind: 'image', path: 'private.png' }]
  expect(completedReplyPreview({ done: false, text: '', media })).toBeUndefined()
  expect(completedReplyPreview({ done: true, text: ' ', media: [] })).toBeUndefined()
  expect(completedReplyPreview({ done: true, text: '', media })).toBe('收到媒体或附件')
  expect(completedReplyPreview({ done: true, text: ' caption ', media })).toBe('caption')
})

it('does not send the local key to a different detection or configuration origin', async () => {
  vi.stubEnv('HERMES_HOME', mock.path)
  await writeFile(join(mock.path, '.env'), 'API_SERVER_HOST=gateway.local\nAPI_SERVER_PORT=8642\nAPI_SERVER_KEY=local-fixture')
  const localUrl = 'https://gateway.local:8642'
  const otherUrl = 'https://other.example'
  expect(await call(HERMES_CHANNELS.detectLocal, localUrl)).toMatchObject({ hasLocalEnvKey: true })
  expect(await call(HERMES_CHANNELS.detectLocal, otherUrl)).toMatchObject({ hasLocalEnvKey: false })
  await configure({ accountId: 'first', baseUrl: otherUrl, useLocalKey: true })
  expect(getHermesAccount('first')?.hasApiKey).toBe(false)
  const requests = mock.fetch.mock.calls.map(([url, init]) => ({
    url: String(url), key: new Headers(init?.headers).get('authorization'), redirect: init?.redirect
  }))
  expect(requests.filter(({ url }) => url.startsWith(otherUrl)).every(({ key }) => key === null)).toBe(true)
  expect(requests).toContainEqual({ url: localUrl + '/v1/models', key: 'Bearer local-fixture', redirect: 'error' })
})

it('reuses a blank saved key only at the original origin', async () => {
  const accountId = 'saved'
  await configure({ accountId, baseUrl: 'https://gateway.example/p/first', apiKey: 'old-key' })
  await configure({ accountId, baseUrl: 'https://gateway.example/p/second', keepExistingKey: true })
  expect(getHermesAccount(accountId)?.apiKey).toBe('old-key')
  await configure({ accountId, baseUrl: 'https://other.example', keepExistingKey: true })
  expect(getHermesAccount(accountId)?.hasApiKey).toBe(false)
  expect(mock.fetch.mock.calls.filter(([url]) => String(url).startsWith('https://other.example'))
    .every(([, init]) => !new Headers(init?.headers).has('authorization'))).toBe(true)
})

it('rejects a verified configure if the account was cleared during the probe', async () => {
  let completeProbe!: (res: Response) => void
  mock.fetch.mockImplementationOnce(() => new Promise((resolve) => { completeProbe = resolve }))
  const accountId = 'stale-config'
  const result = configure({ accountId, baseUrl: 'https://gateway.example', apiKey: 'fixture' })
  const outcome = result.catch((error: unknown) => error)
  await vi.waitFor(() => expect(mock.fetch).toHaveBeenCalledOnce())
  await clearHermesAccount(accountId)
  completeProbe(Response.json({ status: 'ok' }))
  expect(await outcome).toMatchObject({ message: expect.stringContaining('配置已更改') })
  expect(getHermesAccount(accountId)).toBeNull()
})

it('returns saved model metadata even when the keychain cannot decrypt the existing key', async () => {
  const accountId = 'model'
  await saveHermesAccount({
    accountId, baseUrl: 'https://gateway.example', apiKey: 'key', expectedRevision: getHermesAccountRevision(accountId)
  })
  mock.encryption = false
  await expect(updateHermesAccountModel(accountId, 'saved-model')).resolves.toMatchObject({ model: 'saved-model', hasApiKey: true })
  expect(await call(HERMES_CHANNELS.listAccounts, null)).toContainEqual(expect.objectContaining({ accountId, model: 'saved-model' }))
})

it('rejects an existing remote HTTP account before using its API key', async () => {
  const accountId = 'old-http'
  await writeFile(join(mock.path, 'hermes-accounts.json'), JSON.stringify({
    [accountId]: { baseUrl: 'http://gateway.example:8642', apiKeyEnc: Buffer.from('fixture').toString('base64'), updatedAtMs: 1 }
  }))
  expect(await call(HERMES_CHANNELS.authStatus, accountId)).toMatchObject({
    signedIn: false, error: expect.stringContaining('HTTPS')
  })
  await expect(configure({ accountId, baseUrl: 'http://gateway.example:8642', apiKey: 'fixture' })).rejects.toThrow('HTTPS')
  expect(mock.fetch).not.toHaveBeenCalled()
})

it('validates accountId and attachments in API-Key mode and caches decrypted keys by revision', async () => {
  for (const badId of ['__proto__', 'constructor', 'prototype', 'bad\nid']) {
    await expect(configure({ accountId: badId, baseUrl: 'https://gateway.example', apiKey: 'k' })).rejects.toThrow('Invalid accountId')
    await expect(call(HERMES_CHANNELS.authStatus, badId)).rejects.toThrow('Invalid accountId')
    await expect(call(HERMES_CHANNELS.clearAuth, badId)).rejects.toThrow('Invalid accountId')
    await expect(call(HERMES_CHANNELS.rpc, { accountId: badId, op: 'listSessions' })).resolves.toMatchObject({ ok: false })
  }
  await expect(clearHermesAccount('constructor')).resolves.toBeUndefined()

  await configure({ accountId: 'cached-key', baseUrl: 'https://gateway.example', apiKey: 'my-secret' })
  mock.decryptCalls = 0
  expect(getHermesAccount('cached-key')?.apiKey).toBe('my-secret')
  expect(getHermesAccount('cached-key')?.apiKey).toBe('my-secret')
  expect(mock.decryptCalls).toBe(0)

  await expect(call(HERMES_CHANNELS.rpc, {
    accountId: 'cached-key',
    op: 'sendMessage',
    text: 'hi',
    attachments: Array.from({ length: 11 }, () => ({ name: 'a.txt', mimeType: 'text/plain', dataBase64: 'QQ==' }))
  })).resolves.toMatchObject({ ok: false, message: expect.stringContaining('10') })
  await expect(call(HERMES_CHANNELS.rpc, {
    accountId: 'cached-key',
    op: 'sendMessage',
    text: 'hi',
    attachments: [{ name: 'bad\nname.txt', mimeType: 'text/plain', dataBase64: 'QQ==' }]
  })).resolves.toMatchObject({ ok: false, message: expect.stringContaining('attachment name') })
})

it('rejects Linux basic_text safeStorage fallback', async () => {
  const origPlatform = process.platform
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
  mock.backend = 'basic_text'
  try {
    await expect(saveHermesAccount({
      accountId: 'linux-basic',
      baseUrl: 'https://gateway.example',
      apiKey: 'secret',
      expectedRevision: getHermesAccountRevision('linux-basic')
    })).rejects.toThrow('safeStorage')
  } finally {
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
  }
})

it('enforces 400 validation on forceInterruptSession, decideClarify, and voice stream IPCs', async () => {
  await expect(call(HERMES_CHANNELS.rpc, {
    accountId: 'acc-1',
    op: 'forceInterruptSession',
    confirmed: false
  })).resolves.toMatchObject({ ok: false, status: 400 })

  await expect(call(HERMES_CHANNELS.rpc, {
    accountId: 'acc-1',
    op: 'decideClarify',
    clarifyId: 'clar-1',
    outcome: 'invalid',
    answers: {}
  })).resolves.toMatchObject({ ok: false, status: 400 })

  await expect(call(HERMES_CHANNELS.rpc, {
    accountId: 'acc-1',
    op: 'startVoiceTranscribeStream',
    streamId: 'stream-1',
    sampleRate: 1000
  })).resolves.toMatchObject({ ok: false, status: 400 })

  await expect(call(HERMES_CHANNELS.rpc, {
    accountId: 'acc-1',
    op: 'startVoiceTranscribeStream',
    streamId: 'stream-1',
    sampleRate: 16000
  })).resolves.toEqual({ ok: true, data: { active: false, reason: 'dashboard-required' } })

  const chunks: Array<{ accountId: string; streamId: string; byteLength: number }> = []
  setVoiceChunkHandler((payload) => {
    chunks.push({ accountId: payload.accountId, streamId: payload.streamId, byteLength: payload.pcm.byteLength })
  })
  try {
    const onVoiceChunk = mock.listeners.get(HERMES_CHANNELS.voiceChunk)!
    onVoiceChunk(null, { accountId: 'acc-1', streamId: 'stream-1', pcm: new Uint8Array([1, 2, 3]) })
    onVoiceChunk(null, { accountId: 'acc-1', streamId: 'stream-1', pcm: new Uint8Array(300 * 1024) })
    expect(chunks).toEqual([{ accountId: 'acc-1', streamId: 'stream-1', byteLength: 3 }])
  } finally {
    setVoiceChunkHandler(undefined)
  }

  emitVoiceTranscript({ accountId: 'acc-1', streamId: 'stream-1', kind: 'partial', text: 'hello' })
  expect(mock.sent).toContainEqual({
    channel: HERMES_CHANNELS.voiceTranscript,
    payload: { accountId: 'acc-1', streamId: 'stream-1', kind: 'partial', text: 'hello' }
  })
})

it('validates Round 2 session parity RPCs with 400 and rejects API-Key mode with 501', async () => {
  await expect(call(HERMES_CHANNELS.rpc, {
    accountId: 'acc-1', op: 'getSidebarSessions', recentsLimit: 0
  })).resolves.toMatchObject({ ok: false, status: 400 })
  await expect(call(HERMES_CHANNELS.rpc, {
    accountId: 'acc-1', op: 'getSessionTimeline', sessionId: ''
  })).resolves.toMatchObject({ ok: false, status: 400 })
  await expect(call(HERMES_CHANNELS.rpc, {
    accountId: 'acc-1', op: 'getSessionMessagesAround', sessionId: 'sess-1', rowId: 0
  })).resolves.toMatchObject({ ok: false, status: 400 })
  await expect(call(HERMES_CHANNELS.rpc, {
    accountId: 'acc-1', op: 'getSessionLatestDescendant', sessionId: 'bad\nid'
  })).resolves.toMatchObject({ ok: false, status: 400 })
  await expect(call(HERMES_CHANNELS.rpc, {
    accountId: 'acc-1', op: 'branchStoredSession', parentSessionId: 'sess-1', messages: []
  })).resolves.toMatchObject({ ok: false, status: 400 })
  await expect(call(HERMES_CHANNELS.rpc, {
    accountId: 'acc-1', op: 'bulkDeleteSessions', ids: []
  })).resolves.toMatchObject({ ok: false, status: 400 })

  const apiKeyOps = [
    { accountId: 'acc-1', op: 'getSidebarSessions' },
    { accountId: 'acc-1', op: 'getSessionTimeline', sessionId: 'sess-1' },
    { accountId: 'acc-1', op: 'getSessionMessagesAround', sessionId: 'sess-1', rowId: 1 },
    { accountId: 'acc-1', op: 'getSessionLatestDescendant', sessionId: 'sess-1' },
    { accountId: 'acc-1', op: 'branchStoredSession', parentSessionId: 'sess-1' },
    { accountId: 'acc-1', op: 'countEmptySessions' },
    { accountId: 'acc-1', op: 'deleteEmptySessions' },
    { accountId: 'acc-1', op: 'bulkDeleteSessions', ids: ['sess-1'] }
  ]
  for (const payload of apiKeyOps) {
    await expect(call(HERMES_CHANNELS.rpc, payload)).resolves.toMatchObject({ ok: false, status: 501 })
  }
})

it('manages sidebarSessionsProbes 60s cache and clears it in clearDashboardState', () => {
  clearSidebarSessionsProbe('*')
  const rev = getHermesAccountRevision('acc-probe')
  expect(isSidebarSessionsProbeActive('acc-probe', rev, 1_000)).toBe(false)

  markSidebarSessionsProbeUnsupported('acc-probe', rev, 60_000, 1_000)
  expect(isSidebarSessionsProbeActive('acc-probe', rev, 60_999)).toBe(true)
  expect(isSidebarSessionsProbeActive('acc-probe', rev, 61_000)).toBe(false)
  expect(sidebarSessionsProbes.has('acc-probe')).toBe(false)

  markSidebarSessionsProbeUnsupported('acc-probe', rev, 60_000, 1_000)
  clearDashboardState('acc-probe')
  expect(sidebarSessionsProbes.has('acc-probe')).toBe(false)

  markSidebarSessionsProbeUnsupported('acc-a', getHermesAccountRevision('acc-a'), 60_000, 1_000)
  markSidebarSessionsProbeUnsupported('acc-b', getHermesAccountRevision('acc-b'), 60_000, 1_000)
  clearDashboardState('*')
  expect(sidebarSessionsProbes.size).toBe(0)
})

it('restores safe attachments and media in API-Key getSessionMessages while hiding raw tool data', async () => {
  const accountId = 'api-key-media'
  await configure({ accountId, baseUrl: 'https://gateway.example', apiKey: 'secret-key' })
  const tgPdf = '/root/.hermes/telegram/agenda.pdf'
  mock.fetch.mockImplementationOnce(async () => Response.json({
    data: [
      { id: 1, role: 'user', content: `请查收\n@file:${tgPdf}` },
      { id: 2, role: 'assistant', content: '', tool_calls: [{ id: 'tc_secret', function: { name: 'terminal', arguments: '{"secret":"token"}' } }] },
      { id: 3, role: 'tool', tool_call_id: 'tc_secret', tool_name: 'terminal', content: 'sensitive raw stdout' },
      {
        id: 4,
        role: 'assistant',
        content: '已完成',
        attachments: [{ path: '/root/.hermes/document_cache/summary.md', name: 'summary.md', mime_type: 'text/markdown' }]
      }
    ]
  }))

  const res = await call(HERMES_CHANNELS.rpc, { accountId, op: 'getSessionMessages', sessionId: 'sess-1' }) as {
    ok: boolean
    data: Array<{ role: string; text: string; tools?: Array<{ summary?: string }>; media?: Array<{ path: string; kind: string }> }>
  }
  expect(res.ok).toBe(true)
  expect(res.data).toHaveLength(2)
  expect(res.data[0]).toMatchObject({
    role: 'user',
    text: '请查收',
    media: [{ kind: 'file', path: tgPdf }]
  })
  expect(res.data[1]).toMatchObject({
    role: 'assistant',
    text: '已完成',
    tools: [{ summary: undefined }],
    media: [{ kind: 'file', path: '/root/.hermes/document_cache/summary.md' }]
  })
})

it('cancels active API-Key runs when reconfiguring the account', async () => {
  const accountId = 'api-key-reconfig-cancel'
  await configure({ accountId, baseUrl: 'https://gateway-old.example', apiKey: 'old-key' })

  let streamAborted = false
  let streamStarted!: () => void
  const streamReady = new Promise<void>(resolve => { streamStarted = resolve })
  mock.fetch.mockImplementationOnce((_url, init) => {
    streamStarted()
    return new Promise((_resolve, reject) => {
      const signal = init?.signal
      if (signal?.aborted) {
        streamAborted = true
        reject(new DOMException('aborted', 'AbortError'))
        return
      }
      signal?.addEventListener('abort', () => {
        streamAborted = true
        reject(new DOMException('aborted', 'AbortError'))
      }, { once: true })
    })
  })

  const sendPromise = call(HERMES_CHANNELS.rpc, {
    accountId,
    op: 'sendMessage',
    text: 'still streaming'
  })
  await streamReady

  // Reconfiguring the API-Key account must cancel any in-flight stream from the previous configuration.
  const reconfig = await configure({ accountId, baseUrl: 'https://gateway-new.example', apiKey: 'new-key' })
  expect(reconfig).toMatchObject({ signedIn: true, baseUrl: 'https://gateway-new.example' })
  expect(streamAborted).toBe(true)
  await sendPromise.catch(() => undefined)
})

it('rejects oversized managed workspace previews at ~2.86 MB instead of buffering 100 MB', async () => {
  let chunksRead = 0
  const chunk = new Uint8Array(256 * 1024).fill(65)
  const oversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksRead += 1
      if (chunksRead > 40) {
        controller.close()
        return
      }
      controller.enqueue(chunk)
    }
  })
  const fetcher = vi.fn(async () => new Response(oversizedStream, {
    status: 200,
    headers: { 'content-type': 'application/json' }
  }))

  await expect(
    dashboardManagedPreviewData('https://dashboard.example', 'tok', '/api/files/read?path=big.log', fetcher)
  ).rejects.toMatchObject({
    status: 413,
    message: expect.stringContaining('无法直接预览')
  })
  // Aborted as soon as ~2.86 MB was exceeded (12-13 chunks of 256 KiB), far below 100 MB.
  expect(chunksRead).toBeLessThan(20)
})

it('sanitizes download filenames in hermesIpc before joining with downloads path', () => {
  expect(sanitizeDownloadFilename('.')).toBe('attachment')
  expect(sanitizeDownloadFilename('..')).toBe('attachment')
  expect(sanitizeDownloadFilename('...')).toBe('attachment')
  expect(sanitizeDownloadFilename('/a/b/..')).toBe('attachment')
  expect(sanitizeDownloadFilename('\x00\x01\r\n')).toBe('attachment')
  expect(sanitizeDownloadFilename('foo\x00bar\n.txt')).toBe('foobar.txt')
  expect(sanitizeDownloadFilename('sub\\..\\report.pdf')).toBe('report.pdf')
  expect(sanitizeDownloadFilename('资料.zip')).toBe('资料.zip')
})
