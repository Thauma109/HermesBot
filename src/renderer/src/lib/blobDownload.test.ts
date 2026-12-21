import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BLOB_DOWNLOAD_BRIDGE_FALLBACK_MS,
  BLOB_DOWNLOAD_WEB_FALLBACK_MS,
  downloadBlob
} from './blobDownload'
import { downloadHermesSession } from '@/services/hermesSessionExport'

describe('downloadBlob', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('subscribes to muse.onDownloadResult before clicking and revokes only on matching url', () => {
    const events: string[] = []
    let listener: ((result: { url: string; state: 'completed' | 'cancelled' | 'interrupted' }) => void) | undefined
    const unsubscribe = vi.fn(() => events.push('unsubscribe'))
    const click = vi.fn(() => events.push('click'))
    const revokeObjectURL = vi.fn(() => events.push('revoke'))

    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:test-1'),
      revokeObjectURL
    })
    vi.stubGlobal('document', {
      createElement: () => ({ href: '', download: '', click, remove: vi.fn() })
    })
    vi.stubGlobal('window', {
      electron: {
        muse: {
          onDownloadResult: (cb: typeof listener) => {
            events.push('subscribe')
            listener = cb
            return unsubscribe
          }
        }
      }
    })

    downloadBlob(new Blob(['hello']), 'hello.txt')
    expect(events).toEqual(['subscribe', 'click'])
    expect(revokeObjectURL).not.toHaveBeenCalled()

    // Unrelated download result must not revoke our blob URL
    listener?.({ url: 'blob:other', state: 'completed' })
    expect(revokeObjectURL).not.toHaveBeenCalled()

    // Matching download result revokes once and unsubscribes
    listener?.({ url: 'blob:test-1', state: 'completed' })
    expect(revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-1')
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    // Advancing past fallback timer does not double-revoke
    vi.advanceTimersByTime(BLOB_DOWNLOAD_BRIDGE_FALLBACK_MS + 1000)
    expect(revokeObjectURL).toHaveBeenCalledTimes(1)
  })

  it('falls back to web timeout when Electron bridge is absent', () => {
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:web-1'),
      revokeObjectURL
    })
    vi.stubGlobal('document', {
      createElement: () => ({ href: '', download: '', click: vi.fn(), remove: vi.fn() })
    })
    vi.stubGlobal('window', {})

    downloadBlob(new Blob(['web']), 'web.html')
    vi.advanceTimersByTime(BLOB_DOWNLOAD_WEB_FALLBACK_MS - 1)
    expect(revokeObjectURL).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:web-1')
  })

  it('cleans up listener and revokes URL immediately when anchor.click throws', () => {
    const unsubscribe = vi.fn()
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:err-1'),
      revokeObjectURL
    })
    vi.stubGlobal('document', {
      createElement: () => ({
        href: '',
        download: '',
        click: () => { throw new Error('click failed') },
        remove: vi.fn()
      })
    })
    vi.stubGlobal('window', {
      electron: {
        muse: {
          onDownloadResult: () => unsubscribe
        }
      }
    })

    expect(() => downloadBlob(new Blob(['err']), 'err.txt')).toThrow('click failed')
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:err-1')
  })

  it('downloadHermesSession revokes via onDownloadResult without premature timer revocation', async () => {
    let listener: ((result: { url: string; state: 'completed' | 'cancelled' | 'interrupted' }) => void) | undefined
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:session-1'),
      revokeObjectURL
    })
    vi.stubGlobal('document', {
      createElement: () => ({ href: '', download: '', click: vi.fn(), remove: vi.fn() })
    })
    vi.stubGlobal('window', {
      electron: {
        hermes: {
          rpc: vi.fn().mockResolvedValue({ ok: true, data: { filename: 's1.json', content: '{}' } })
        },
        muse: {
          onDownloadResult: (cb: typeof listener) => {
            listener = cb
            return vi.fn()
          }
        }
      }
    })

    const filename = await downloadHermesSession('acc-1', 's1')
    expect(filename).toBe('s1.json')
    vi.advanceTimersByTime(60_000)
    expect(revokeObjectURL).not.toHaveBeenCalled()

    listener?.({ url: 'blob:session-1', state: 'cancelled' })
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:session-1')
  })
})
