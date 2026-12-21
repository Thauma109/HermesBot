import { getBridge } from '@/lib/bridge'

/** Fallback timeout when Electron download bridge is present (e.g. user leaves Save dialog open). */
export const BLOB_DOWNLOAD_BRIDGE_FALLBACK_MS = 5 * 60_000
/** Fallback timeout in plain browser mode where no download result event exists. */
export const BLOB_DOWNLOAD_WEB_FALLBACK_MS = 60_000

export interface BlobDownloadOptions {
  /** Override fallback timeout in ms. */
  fallbackTimeoutMs?: number
  /** Append anchor to document.body before clicking and remove immediately after. */
  appendToBody?: boolean
}

/**
 * Triggers a download for a Blob and revokes its `blob:` URL only after
 * Electron reports completion/failure/cancellation via `muse.onDownloadResult`,
 * or after a safe fallback timeout if the bridge is unavailable or never replies.
 */
export function downloadBlob(blob: Blob, filename: string, options?: BlobDownloadOptions): void {
  if (typeof document === 'undefined' || typeof URL?.createObjectURL !== 'function') return
  const url = URL.createObjectURL(blob)
  const subscribe = getBridge()?.muse?.onDownloadResult
  let revoked = false
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const cleanup = () => {
    if (revoked) return
    revoked = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    unsubscribe?.()
    unsubscribe = undefined
    if (typeof URL?.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url)
    }
  }

  if (subscribe) {
    unsubscribe = subscribe(result => {
      if (result.url === url) cleanup()
    })
  }

  const timeoutMs =
    options?.fallbackTimeoutMs ??
    (subscribe ? BLOB_DOWNLOAD_BRIDGE_FALLBACK_MS : BLOB_DOWNLOAD_WEB_FALLBACK_MS)
  timer = setTimeout(cleanup, timeoutMs)

  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  if (options?.appendToBody && document.body) {
    document.body.appendChild(anchor)
  }
  try {
    anchor.click()
  } catch (error) {
    cleanup()
    throw error
  } finally {
    if (options?.appendToBody) {
      anchor.remove()
    }
  }
}
