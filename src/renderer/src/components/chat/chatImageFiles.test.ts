import { afterEach, expect, it, vi } from 'vitest'
import { decodeAttachmentText, downloadAttachment, saveDataOrUrlToDisk } from './chatImageFiles'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each([
  ['data:application/octet-stream,%00%FF%80', [0, 255, 128]],
  ['data:application/octet-stream;base64,AP+A', [0, 255, 128]],
  ['data:text/plain;charset=utf-8,%E7%B1%B3', [231, 177, 179]]
])('saves the original bytes of %s', async (source, expected) => {
  let notify: (result: { url: string; state: string }) => void
  const unsubscribe = vi.fn()
  const subscribe = (listener: typeof notify) => { notify = listener; return unsubscribe }
  vi.stubGlobal('window', { electron: { muse: { onDownloadResult: subscribe } } })
  let saved: Promise<ArrayBuffer> | undefined
  const link = {
    href: '', download: '',
    click() {
      saved = fetch(this.href).then(response => response.arrayBuffer())
      notify({ url: this.href, state: 'completed' })
    }
  }
  vi.stubGlobal('document', { createElement: () => link })
  expect(await downloadAttachment(source as string, 'sample')).toBe(true)
  expect([...new Uint8Array((await saved)!)]).toEqual(expected)
  expect(unsubscribe).toHaveBeenCalledOnce()
})

it('rejects binary payloads with NUL bytes or invalid UTF-8 in decodeAttachmentText', () => {
  expect(() => decodeAttachmentText('AP+A')).toThrow('此文件为二进制或非文本编码，无法按纯文本预览')
  expect(() => decodeAttachmentText(btoa(String.fromCharCode(0x80, 0x81, 0xfe)))).toThrow(
    '此文件为二进制或非文本编码，无法按纯文本预览'
  )
  expect(decodeAttachmentText(btoa(String.fromCharCode(0xfe, 0xff, 0x00, 0x4f, 0x00, 0x4b)))).toBe('OK')
})

it('times out hanging downloadAttachment calls after 30s and cleans up listener and object URL', async () => {
  vi.useFakeTimers()
  const unsubscribe = vi.fn()
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  vi.stubGlobal('window', { electron: { muse: { onDownloadResult: () => unsubscribe } } })
  vi.stubGlobal('document', { createElement: () => ({ href: '', download: '', click() {} }) })

  const pending = downloadAttachment('data:text/plain;base64,T0s=', 'sample.txt')
  const handled = expect(pending).rejects.toThrow('下载超时，请重试')
  await vi.advanceTimersByTimeAsync(30_000)
  await handled
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(revoke).toHaveBeenCalledOnce()
})

it('cleans up blob URL on download result in saveDataOrUrlToDisk and avoids _blank for http(s) downloads', () => {
  vi.useFakeTimers()
  let notify!: (result: { url: string; state: string }) => void
  const unsubscribe = vi.fn()
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  vi.stubGlobal('window', {
    electron: {
      muse: {
        onDownloadResult: (listener: typeof notify) => {
          notify = listener
          return unsubscribe
        }
      }
    }
  })

  const links: Array<{ href: string; download: string; target?: string; click: () => void }> = []
  vi.stubGlobal('document', {
    createElement: () => {
      const el = { href: '', download: '', click: vi.fn() }
      links.push(el)
      return el
    }
  })

  saveDataOrUrlToDisk('data:application/pdf;base64,JVBERi0=', 'report.pdf')
  expect(links[0]?.download).toBe('report.pdf')
  expect(revoke).not.toHaveBeenCalled()
  notify({ url: links[0]!.href, state: 'completed' })
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(revoke).toHaveBeenCalledWith(links[0]!.href)

  saveDataOrUrlToDisk('https://example.com/demo.mp4', 'demo.mp4')
  expect(links[1]?.download).toBe('demo.mp4')
  expect(links[1]?.target).toBeUndefined()
  expect(links[1]?.click).toHaveBeenCalledOnce()
})

it('routes http(s) downloads through muse.downloadUrl when available in Electron', () => {
  const downloadUrl = vi.fn(async () => undefined)
  const createElement = vi.fn(() => ({ href: '', download: '', click: vi.fn() }))
  vi.stubGlobal('window', {
    electron: {
      muse: {
        downloadUrl
      }
    }
  })
  vi.stubGlobal('document', { createElement })

  saveDataOrUrlToDisk('https://cdn.example.com/chart.png', 'chart.png', 'image/png')
  expect(downloadUrl).toHaveBeenCalledWith('https://cdn.example.com/chart.png', 'chart.png')
  expect(createElement).not.toHaveBeenCalled()
})
