import { describe, expect, it, vi } from 'vitest'
import { hermesJsonRequest } from './hermesClientTransport'
import { HermesApiError } from './hermesTranscriptMapper'

describe('hermesClientTransport bounded streaming JSON reader', () => {
  it('aborts chunked JSON responses exceeding 64 MiB without Content-Length and cancels the stream', async () => {
    const cancel = vi.fn()
    let chunksProduced = 0
    const chunk = new Uint8Array(16 * 1024 * 1024).fill(0x61)
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksProduced === 0) {
          chunksProduced += 1
          controller.enqueue(new TextEncoder().encode('{"blob":"'))
          return
        }
        if (chunksProduced >= 10) {
          controller.close()
          return
        }
        chunksProduced += 1
        controller.enqueue(chunk)
      },
      cancel
    })
    const res = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })

    await expect(
      hermesJsonRequest({
        baseUrl: 'https://hermes.example',
        path: '/api/sessions',
        fetchImpl: async () => res
      })
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(HermesApiError)
      const apiErr = error as HermesApiError
      expect(apiErr.status).toBe(413)
      expect(apiErr.code).toBe('response_too_large')
      return true
    })
    expect(cancel).toHaveBeenCalledOnce()
    expect(chunksProduced).toBeLessThan(10)
  })

  it('supports mock Response objects without res.body in tests', async () => {
    const mockRes = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: undefined,
      text: async () => JSON.stringify({ ok: true, count: 3 })
    } as unknown as Response

    const data = await hermesJsonRequest<{ ok: boolean; count: number }>({
      baseUrl: 'https://hermes.example',
      path: '/api/sessions',
      fetchImpl: async () => mockRes
    })
    expect(data).toEqual({ ok: true, count: 3 })
  })
})
