import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HERMES_CHANNELS } from '@shared/ipc'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readErrorMessage } from './hermesClientTransport'
import { registerHermesIpc } from './hermesIpc'
import { getHermesAccountRevision, saveHermesAccount } from './hermesStore'

const mock = vi.hoisted(() => ({
  dir: '',
  fetch: vi.fn<typeof fetch>(),
  handlers: new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>()
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, arg: unknown) => Promise<unknown>) => mock.handlers.set(channel, handler),
    on: vi.fn()
  },
  app: { getPath: () => mock.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  }
}))

vi.mock('../accountProxy', () => ({ clearProxyConfig: vi.fn(), loadAccountProxyUrl: async () => undefined }))
vi.mock('../proxyTransport', () => ({ proxyFetch: (_proxy: unknown, ...args: Parameters<typeof fetch>) => mock.fetch(...args) }))

describe('API Key mode error sanitization & IPC body omission (C5)', () => {
  beforeAll(() => registerHermesIpc())

  beforeEach(async () => {
    mock.dir = await mkdtemp(join(tmpdir(), 'hermes-c5-'))
    mock.fetch.mockReset()
  })

  afterEach(async () => {
    await rm(mock.dir, { recursive: true, force: true })
  })

  it('redacts secrets in JSON/text error bodies and drops raw HTML error pages in readErrorMessage', async () => {
    const jsonRes = new Response(
      JSON.stringify({
        error: {
          message: 'Upstream rejected Bearer super-secret-jwt and sk-1234567890abcdef',
          code: 'auth_failed'
        },
        raw_token: 'api_key=very-secret-key'
      }),
      { status: 401, headers: { 'content-type': 'application/json' } }
    )
    const parsed = await readErrorMessage(jsonRes)
    expect(parsed.code).toBe('auth_failed')
    expect(parsed.body).toBeUndefined()
    expect(parsed.message).not.toContain('super-secret-jwt')
    expect(parsed.message).not.toContain('sk-1234567890abcdef')
    expect(parsed.message).toContain('Bearer ***')
    expect(parsed.message).toContain('sk-***')

    const htmlRes = new Response('<!DOCTYPE html><html><body><h1>502 Bad Gateway</h1><p>nginx/1.25</p></body></html>', {
      status: 502,
      headers: { 'content-type': 'text/html' }
    })
    const htmlParsed = await readErrorMessage(htmlRes)
    expect(htmlParsed).toEqual({ message: 'Hermes HTTP 502' })
    expect(htmlParsed.body).toBeUndefined()

    // Non-<!doctype> HTML error page with Content-Type: text/html must also be dropped without buffering.
    const fragmentHtmlRes = new Response('<h1>502 Bad Gateway</h1><pre>Bearer leaked-html-secret</pre>', {
      status: 502,
      headers: { 'content-type': 'text/html; charset=utf-8' }
    })
    expect(await readErrorMessage(fragmentHtmlRes)).toEqual({ message: 'Hermes HTTP 502' })

    // Non-object JSON ("null") falls back cleanly instead of returning literal "null", and unsafe error codes are dropped.
    expect(await readErrorMessage(new Response('null', { status: 500, headers: { 'content-type': 'application/json' } })))
      .toEqual({ message: 'Hermes HTTP 500' })
    const badCodeRes = new Response(
      JSON.stringify({ error: { message: 'Bad request', code: 'Bearer leaked-secret-token '.repeat(5) } }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    )
    expect(await readErrorMessage(badCodeRes)).toEqual({ message: 'Bad request', code: undefined })
  })

  it('cancels and caps oversized streaming error responses at 64 KiB without buffering full body', async () => {
    let chunksPulled = 0
    let cancelled = false
    const chunk = new Uint8Array(16 * 1024).fill(65) // 16 KiB of 'A'
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1
        controller.enqueue(chunk)
      },
      cancel() {
        cancelled = true
      }
    })
    const hugeRes = new Response(stream, { status: 500, headers: { 'content-type': 'text/plain' } })
    const parsed = await readErrorMessage(hugeRes)
    expect(cancelled).toBe(true)
    expect(chunksPulled).toBeLessThanOrEqual(6)
    expect(parsed.message.length).toBeLessThanOrEqual(400)
  })

  it('never forwards raw error body or secrets across IPC in API Key mode', async () => {
    await saveHermesAccount({
      accountId: 'api-acct',
      baseUrl: 'https://api.hermes.example',
      apiKey: 'sk-my-secret-key-999999',
      expectedRevision: getHermesAccountRevision('api-acct')
    })
    mock.fetch.mockResolvedValueOnce(new Response(
      JSON.stringify({
        error: {
          message: 'Invalid header authorization=Bearer leaked-tok-999 at https://user:pass@proxy.internal/v1',
          code: 'invalid_key'
        },
        debug_dump: 'secret-stack-trace-body'
      }),
      { status: 401, headers: { 'content-type': 'application/json' } }
    ))

    const rpc = mock.handlers.get(HERMES_CHANNELS.rpc)!
    const result = await rpc(null, { accountId: 'api-acct', op: 'listSessions' }) as Record<string, unknown>
    expect(result.ok).toBe(false)
    expect(result.status).toBe(401)
    expect(result.code).toBe('invalid_key')
    expect(result.body).toBeUndefined()
    expect(String(result.message)).not.toContain('leaked-tok-999')
    expect(String(result.message)).not.toContain('user:pass')
    expect(String(result.message)).not.toContain('secret-stack-trace-body')
  })
})
