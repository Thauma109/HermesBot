import { useEffect, useState } from 'react'
import { base64ToBytes } from '@/components/chat/chatImageFiles'

export function useBase64BlobUrl(rawBase64: string | undefined, mime: string, enabled: boolean): string | null {
  const [blob, setBlob] = useState<{ data: string; mime: string; url: string }>()
  useEffect(() => {
    if (!enabled || !rawBase64) {
      setBlob(undefined)
      return
    }
    let url: string
    try {
      url = URL.createObjectURL(new Blob([base64ToBytes(rawBase64)], { type: mime || 'application/octet-stream' }))
    } catch {
      setBlob(undefined)
      return
    }
    setBlob({ data: rawBase64, mime, url })
    return () => {
      URL.revokeObjectURL(url)
    }
  }, [rawBase64, mime, enabled])
  return enabled && blob && blob.data === rawBase64 && blob.mime === mime ? blob.url : null
}
