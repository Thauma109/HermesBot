import { memo } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { cn } from '@/lib/cn'

const KATEX_CACHE_LIMIT = 512
const katexHtmlCache = new Map<string, string | null>()

export function clearKatexCacheForTest(): void {
  katexHtmlCache.clear()
}

export function getKatexCacheSizeForTest(): number {
  return katexHtmlCache.size
}

export function renderKatexCached(source: string, display: boolean): string | null {
  const key = `${display ? '1' : '0'}\0${source}`
  const cached = katexHtmlCache.get(key)
  if (cached !== undefined) {
    katexHtmlCache.delete(key)
    katexHtmlCache.set(key, cached)
    return cached
  }
  let html: string | null = null
  try {
    html = katex.renderToString(source, { displayMode: display, trust: false, maxExpand: 250, maxSize: 30, strict: 'ignore' })
  } catch {
    html = null
  }
  if (katexHtmlCache.size >= KATEX_CACHE_LIMIT) {
    const oldest = katexHtmlCache.keys().next().value
    if (oldest !== undefined) katexHtmlCache.delete(oldest)
  }
  katexHtmlCache.set(key, html)
  return html
}

const RenderMath = memo(function RenderMath({ source, original, display }: { source: string; original: string; display: boolean }) {
  const html = renderKatexCached(source, display)
  if (html === null) return <>{original}</>
  return (
    <span
      className={cn(
        'max-w-full overflow-x-auto overscroll-x-contain px-[0.2em]',
        // Leave room for tall inline glyphs without increasing the surrounding line height.
        display ? 'block' : 'inline-block align-middle py-[0.5em] -my-[0.5em]'
      )}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
})

export default RenderMath
