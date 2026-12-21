import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  loginDashboard,
  openDashboardVoiceSocket,
  readBoundedFileJson,
  streamDashboardFile
} from './hermesDashboard'

describe('Dashboard transport failures', () => {
  it.each([
    [429, '登录尝试过多'],
    [503, 'HTTP 503'],
    [404, '不支持'],
    [302, '不支持']
  ] as const)('reports the authorization response %i and releases its body before password submission', async (status, text) => {
    const cancel = vi.fn()
    const authorize = new Response(new ReadableStream({ cancel }), { status })
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ providers: [{ name: 'basic', supports_password: true }] }))
      .mockResolvedValueOnce(authorize)
    await expect(loginDashboard('https://example.test', 'user', 'fixture', '', fetcher))
      .rejects.toMatchObject({ status, message: expect.stringContaining(text) })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('reports voice rejection without an uncaught error when ws aborts the handshake', async () => {
    const server = createServer()
    server.on('upgrade', (_, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('Missing server address')
      await expect(openDashboardVoiceSocket('http://127.0.0.1:' + addr.port, 'fixture'))
        .rejects.toMatchObject({ status: 403, code: 'http-403' })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('rejects a partial download before creating a temporary file and cancels the stream', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hermes-partial-'))
    const cancel = vi.fn()
    const fetcher = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ABC'))
      },
      cancel
    }), { status: 206, headers: { 'content-range': 'bytes 0-2/10', 'content-length': '3' } })
    try {
      await expect(streamDashboardFile('https://example.test', 'fixture', '/file', join(dir, 'test.part'), 200, fetcher))
        .rejects.toMatchObject({ status: 206 })
      expect(cancel).toHaveBeenCalledOnce()
      expect(await readdir(dir)).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects a partial managed-file fallback even when its JSON is complete', async () => {
    const fetcher = async () => Response.json({ dataBase64: 'QUJD' }, { status: 206 })
    await expect(readBoundedFileJson('https://example.test', 'fixture', '/file', 1024, 'too big', 200, fetcher))
      .rejects.toMatchObject({ status: 206 })
  })
})
