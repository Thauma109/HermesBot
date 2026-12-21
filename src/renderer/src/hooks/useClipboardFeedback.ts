import { useLayoutEffect, useRef, useState } from 'react'

/** A late clipboard result belongs only to the action and view that requested it. */
export function useClipboardFeedback(scope: unknown) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const revision = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useLayoutEffect(() => {
    setStatus('idle')
    return () => {
      revision.current++
      clearTimeout(timer.current)
    }
  }, [scope])

  const copy = async (text: string | (() => Promise<void>)) => {
    const attempt = ++revision.current
    clearTimeout(timer.current)
    try {
      if (typeof text === 'string') await navigator.clipboard.writeText(text)
      else await text()
      if (attempt !== revision.current) return
      setStatus('copied')
      timer.current = setTimeout(() => setStatus('idle'), 1600)
    } catch {
      if (attempt === revision.current) setStatus('failed')
    }
  }
  return { copy, copied: status === 'copied', copyFailed: status === 'failed' }
}
