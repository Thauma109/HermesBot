import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DashboardError,
  dashboardFileData,
  readBoundedFileJson,
  streamDashboardFile
} from './hermesDashboard'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function slowChunkStream(chunks: string[], delayMs: number) {
  const encoder = new TextEncoder()
  let index = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index >= chunks.length) {
        controller.close()
        return
      }
      await new Promise((r) => setTimeout(r, delayMs))
      controller.enqueue(encoder.encode(chunks[index++]!))
    }
  })
}

describe('Remote file download sliding idle timeout', () => {
  it('completes steady multi-chunk stream whose total wall-clock time exceeds idleTimeoutMs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hermes-dl-'))
    tempDirs.push(dir)
    const dest = join(dir, 'steady.part')

    // 5 chunks × 45ms = ~225ms total (> 100ms idleTimeoutMs), each chunk arrives within 45ms.
    const fetcher = async () =>
      new Response(slowChunkStream(['aa', 'bb', 'cc', 'dd', 'ee'], 45), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' }
      })

    await streamDashboardFile('https://example.test', 'tok', '/api/fs/download', dest, 100, fetcher)
    expect(await readFile(dest, 'utf8')).toBe('aabbccddee')
  })

  it('aborts with 408 DashboardError when stream stalls longer than idleTimeoutMs', async () => {
    const fetcher = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('partial'))
            // Never closes or sends another chunk -> stalls.
          }
        }),
        { status: 200, headers: { 'content-type': 'application/octet-stream' } }
      )

    await expect(
      dashboardFileData('https://example.test', 'tok', '/api/fs/download', 60, fetcher)
    ).rejects.toMatchObject({ status: 408 })
  })

  it('aborts with 408 DashboardError when headers stall longer than connectTimeoutMs', async () => {
    const fetcher = async (_url: string, init?: { signal?: AbortSignal | null }) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')))
      })

    await expect(
      readBoundedFileJson('https://example.test', 'tok', '/api/files/read', 1024, 'too big', 60, fetcher)
    ).rejects.toSatisfy((err: unknown) => err instanceof DashboardError && err.status === 408)
  })

  it('completes steady readBoundedFileJson transfer whose total time exceeds idleTimeoutMs', async () => {
    const payload = JSON.stringify({ dataBase64: 'aGVsbG8=', mimeType: 'text/plain' })
    const parts = [payload.slice(0, 10), payload.slice(10, 20), payload.slice(20, 30), payload.slice(30)]
    const fetcher = async () =>
      new Response(slowChunkStream(parts, 40), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })

    const res = await readBoundedFileJson('https://example.test', 'tok', '/api/files/read', 4096, 'too big', 90, fetcher)
    expect(res).toEqual({ dataBase64: 'aGVsbG8=', mimeType: 'text/plain' })
  })
})
