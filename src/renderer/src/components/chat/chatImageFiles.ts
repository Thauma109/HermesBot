import { getBridge } from '@/lib/bridge'
import { t } from '@/lib/i18n'

const DOWNLOAD_TIMEOUT_MS = 30_000
const BINARY_PREVIEW_ERROR = '此文件为二进制或非文本编码，无法按纯文本预览'

export async function downloadAttachment(src: string, filename: string): Promise<boolean> {
  const subscribe = getBridge()?.muse?.onDownloadResult
  if (!subscribe) throw new Error(t('无法确认附件的下载状态'))
  if (!src.startsWith('data:')) throw new Error(t('附件数据格式无效'))
  const blob = await (await fetch(src)).blob()
  const url = URL.createObjectURL(blob)
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<boolean>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(t('下载超时，请重试')))
      }, DOWNLOAD_TIMEOUT_MS)
      unsubscribe = subscribe(result => {
        if (result.url !== url) return
        if (result.state === 'interrupted') reject(new Error(t('下载中断，请重试')))
        else resolve(result.state === 'completed')
      })
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.click()
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    unsubscribe?.()
    URL.revokeObjectURL(url)
  }
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64)
  const bytes = new Uint8Array(new ArrayBuffer(bin.length))
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
  return bytes
}

export function decodeAttachmentText(b64: string, mime = ''): string {
  const bytes = base64ToBytes(b64)
  const charset = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(mime)?.[1]
  const bomEncoding =
    bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be'
    : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'utf-8'
    : undefined
  const encoding = bomEncoding ?? charset
  if (!/^utf-16/i.test(encoding ?? '') && bytes.includes(0)) {
    throw new Error(t(BINARY_PREVIEW_ERROR))
  }
  const decodeStrict = (label: string) => new TextDecoder(label, { fatal: true }).decode(bytes)
  if (encoding) {
    try {
      return decodeStrict(encoding)
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw new Error(t(BINARY_PREVIEW_ERROR))
      }
    }
  }
  try {
    return decodeStrict('utf-8')
  } catch {
    throw new Error(t(BINARY_PREVIEW_ERROR))
  }
}

export function saveDataOrUrlToDisk(src: string, filename: string, mimeType?: string): void {
  const safeName = filename || 'media'
  if (src.startsWith('data:')) {
    const comma = src.indexOf(',')
    if (comma > 0) {
      const header = src.slice(5, comma)
      const detectedMime = header.split(';')[0] || mimeType || 'application/octet-stream'
      // The browser downloads percent-encoded data URLs directly, preserving binary bytes.
      if (!/;base64$/i.test(header)) {
        const link = document.createElement('a')
        link.href = src
        link.download = safeName
        link.click()
        return
      }
      const blob = new Blob([base64ToBytes(src.slice(comma + 1))], { type: detectedMime })
      const url = URL.createObjectURL(blob)
      const subscribe = getBridge()?.muse?.onDownloadResult
      let unsubscribe: (() => void) | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        unsubscribe?.()
        unsubscribe = undefined
        URL.revokeObjectURL(url)
      }
      if (subscribe) {
        unsubscribe = subscribe(result => {
          if (result.url === url) cleanup()
        })
      }
      timer = setTimeout(cleanup, DOWNLOAD_TIMEOUT_MS)
      const a = document.createElement('a')
      a.href = url
      a.download = safeName
      try {
        a.click()
      } catch (error) {
        cleanup()
        throw error
      }
      return
    }
  }
  if (/^https?:\/\//i.test(src)) {
    const downloadUrl = getBridge()?.muse?.downloadUrl
    if (downloadUrl) {
      void Promise.resolve(downloadUrl(src, safeName)).catch(() => undefined)
      return
    }
  }
  const a = document.createElement('a')
  a.href = src
  a.download = safeName
  a.click()
}

export async function copyImage(src: string): Promise<void> {
  const image = new Image()
  image.crossOrigin = 'anonymous'
  image.referrerPolicy = 'no-referrer'
  image.src = src
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = image.naturalWidth
  canvas.height = image.naturalHeight
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Image canvas unavailable')
  context.drawImage(image, 0, 0)
  const png = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG encoding failed')), 'image/png'))
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
}
