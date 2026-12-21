import { expect, it, vi } from 'vitest'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import {
  downloadHermesWorkspaceFile,
  readHermesChatFile,
  readHermesWorkspaceBinaryFile
} from './hermesChatFile'

it('only shares concurrent reads within the exact account, session and path, then permits retry', async () => {
  const rpc = vi.fn().mockResolvedValue({ ok: true, data: { dataBase64: 'T0s=', mimeType: 'text/plain' } })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  try {
    const read = () => readHermesChatFile('one', 'a', 'attachments/f')
    const first = read()
    expect(read()).toBe(first)
    await Promise.all([first, readHermesChatFile('two', 'a', 'attachments/f'), readHermesChatFile('one', 'b', 'attachments/f')])
    expect(rpc).toHaveBeenCalledTimes(3)
    rpc.mockRejectedValueOnce(Error('offline'))
    await expect(read()).rejects.toThrow('offline')
    await expect(read()).resolves.toMatchObject({ dataBase64: 'T0s=' })
    expect(rpc).toHaveBeenCalledTimes(5)
  } finally { vi.unstubAllGlobals() }
})

it('keeps a study file read bound to the exact reply even with concurrent identical paths', async () => {
  const rpc = vi.fn().mockResolvedValue({ ok: true, data: { dataBase64: 'T0s=', mimeType: 'text/markdown' } })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  try {
    const path = '/root/study/materials/复盘/讲课单 | 70分钟.md'
    const first = readHermesChatFile('a', 'stored', path, 'reply-one')
    expect(readHermesChatFile('a', 'stored', path, 'reply-one')).toBe(first)
    await Promise.all([first, readHermesChatFile('a', 'stored', path, 'reply-two')])
    expect(rpc.mock.calls.map(([req]) => req)).toEqual(['reply-one', 'reply-two'].map(messageId => ({
      accountId: 'a', sessionId: 'stored', source: path, op: 'chatFile', messageId
    })))
  } finally { vi.unstubAllGlobals() }
})

it('deduplicates concurrent workspace binary reads and allows retry after completion or failure', async () => {
  const rpc = vi.fn().mockResolvedValue({
    ok: true,
    data: { dataBase64: 'JVBERi0=', mimeType: 'application/pdf', filename: 'report.pdf' }
  })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  try {
    const first = readHermesWorkspaceBinaryFile('acc-1', 'reports/report.pdf', 'fs', 'sess-1')
    expect(readHermesWorkspaceBinaryFile('acc-1', 'reports/report.pdf', 'fs', 'sess-1')).toBe(first)
    await Promise.all([
      first,
      readHermesWorkspaceBinaryFile('acc-1', 'reports/report.pdf', 'fs', 'sess-2'),
      readHermesWorkspaceBinaryFile('acc-1', 'reports/report.pdf', 'managed', 'sess-1')
    ])
    expect(rpc).toHaveBeenCalledTimes(3)
    expect(rpc.mock.calls[0]?.[0]).toEqual({
      accountId: 'acc-1',
      op: 'readWorkspaceBinaryFile',
      path: 'reports/report.pdf',
      mode: 'fs',
      sessionId: 'sess-1'
    })

    rpc.mockResolvedValueOnce({ ok: false, status: 404, message: '文件不存在' })
    await expect(readHermesWorkspaceBinaryFile('acc-1', 'reports/report.pdf')).rejects.toThrow('文件不存在')
    await expect(readHermesWorkspaceBinaryFile('acc-1', 'reports/report.pdf')).resolves.toMatchObject({
      dataBase64: 'JVBERi0=',
      mimeType: 'application/pdf'
    })
  } finally {
    vi.unstubAllGlobals()
  }
})

it('deduplicates concurrent workspace downloads and returns saved flag', async () => {
  const rpc = vi.fn().mockResolvedValue({ ok: true, data: { saved: true } })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  try {
    const first = downloadHermesWorkspaceFile('acc-1', 'exports/data.xlsx', 'managed', 'sess-1')
    expect(downloadHermesWorkspaceFile('acc-1', 'exports/data.xlsx', 'managed', 'sess-1')).toBe(first)
    await expect(first).resolves.toBe(true)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0]?.[0]).toEqual({
      accountId: 'acc-1',
      op: 'downloadWorkspaceFile',
      path: 'exports/data.xlsx',
      mode: 'managed',
      sessionId: 'sess-1'
    })

    rpc.mockResolvedValueOnce({ ok: true, data: { saved: false } })
    await expect(downloadHermesWorkspaceFile('acc-1', 'exports/data.xlsx')).resolves.toBe(false)

    rpc.mockResolvedValueOnce({ ok: false, status: 500, message: '下载失败' })
    await expect(downloadHermesWorkspaceFile('acc-1', 'exports/data.xlsx')).rejects.toThrow('下载失败')
  } finally {
    vi.unstubAllGlobals()
  }
})

it('does not reuse in-flight file reads across a login version invalidation', async () => {
  let resolveOld!: (value: unknown) => void
  const rpc = vi
    .fn()
    .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
    .mockResolvedValueOnce({ ok: true, data: { dataBase64: 'TkVX', mimeType: 'text/plain' } })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  try {
    const oldReq = readHermesChatFile('acc-relog', 's1', 'attachments/a.txt')
    invalidateHermesLogin(['acc-relog'])
    const newReq = readHermesChatFile('acc-relog', 's1', 'attachments/a.txt')
    expect(newReq).not.toBe(oldReq)
    await expect(newReq).resolves.toMatchObject({ dataBase64: 'TkVX' })
    resolveOld({ ok: true, data: { dataBase64: 'T0xE', mimeType: 'text/plain' } })
    await expect(oldReq).resolves.toMatchObject({ dataBase64: 'T0xE' })
    expect(rpc).toHaveBeenCalledTimes(2)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('preserves unrelated accounts in-flight file reads and downloads when another account login changes', async () => {
  const resolvers: Array<{ op: string; resolve: (value: unknown) => void }> = []
  const rpc = vi.fn((req: { accountId: string; op: string }) => new Promise(resolve => {
    resolvers.push({ op: req.op, resolve })
  }))
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  try {
    const readA = readHermesChatFile('acc-a', 's1', 'attachments/a.txt')
    const readB = readHermesChatFile('acc-b', 's1', 'attachments/b.txt')
    const dlB = downloadHermesWorkspaceFile('acc-b', 'reports/b.pdf', 'fs', 's1')

    invalidateHermesLogin(['acc-a'])

    // acc-b's in-flight entries must still deduplicate (not wiped by numeric loginVersion failing safeParseKey)
    expect(readHermesChatFile('acc-b', 's1', 'attachments/b.txt')).toBe(readB)
    expect(downloadHermesWorkspaceFile('acc-b', 'reports/b.pdf', 'fs', 's1')).toBe(dlB)
    // acc-a's entry was evicted so a new call triggers a fresh RPC
    const readA2 = readHermesChatFile('acc-a', 's1', 'attachments/a.txt')
    expect(readA2).not.toBe(readA)
    expect(rpc).toHaveBeenCalledTimes(4)

    for (const entry of resolvers) {
      entry.resolve(entry.op === 'downloadWorkspaceFile'
        ? { ok: true, data: { saved: true } }
        : { ok: true, data: { dataBase64: 'QQ==', mimeType: 'text/plain' } })
    }
    await Promise.all([readA, readA2, readB, dlB])
  } finally {
    vi.unstubAllGlobals()
  }
})
