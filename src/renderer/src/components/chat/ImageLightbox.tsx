import { useRef, useState } from 'react'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { t } from '@/lib/i18n'
import { copyImage, saveDataOrUrlToDisk } from './chatImageFiles'

export function ImageLightbox({ src, alt, filename, mimeType, onClose }: {
  src: string; alt: string; filename: string; mimeType?: string; onClose: () => void
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState(1)
  const [width, setWidth] = useState(0)
  const [ratio, setRatio] = useState(1)
  const { copy, copied, copyFailed } = useClipboardFeedback(src)
  const change = (step: number) => setZoom(n => Math.max(0.5, Math.min(3, n + step)))
  return <Dialog open onOpenChange={open => { if (!open) onClose() }} title={filename}
    onOpenAutoFocus={event => { if (viewport.current) { event.preventDefault(); viewport.current.focus() } }}
    className="w-[min(92vw,1100px)]" description={t('图片预览')}>
    <div onKeyDown={event => {
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (event.key === '+' || event.key === '=') change(.25)
      else if (event.key === '-') change(-.25)
      else if (event.key === '0') setZoom(1)
      else return
      event.preventDefault()
    }}>
      <div className="mb-2 flex flex-wrap items-center gap-1">
        <Button size="sm" aria-label={t('缩小')} onClick={() => change(-.25)} disabled={zoom <= .5}>−</Button>
        <Button size="sm" aria-label={t('重置缩放')} onClick={() => setZoom(1)}>{zoom * 100}%</Button>
        <Button size="sm" aria-label={t('放大')} onClick={() => change(.25)} disabled={zoom >= 3}>＋</Button>
        <Button size="sm" onClick={() => void copy(() => copyImage(src))}>{copied ? t('已复制') : t('复制图片')}</Button>
        <Button size="sm" onClick={() => saveDataOrUrlToDisk(src, filename, mimeType)}>{t('保存图片')}</Button>
        {copyFailed && <span role="alert" className="text-xs text-status-error-ink">{t('复制失败，可重试')}</span>}
      </div>
      <div ref={viewport} tabIndex={0} aria-label={t('缩放图片')} className="max-h-[60vh] overflow-auto rounded-lg bg-sunken/50">
        <img src={src} alt={alt} referrerPolicy="no-referrer" onLoad={({ currentTarget: img }) => {
          setWidth(img.naturalWidth)
          setRatio(img.naturalWidth / Math.max(1, img.naturalHeight))
        }} style={{ width: width ? `calc(min(100%, ${width}px, ${60 * ratio}vh) * ${zoom})` : '100%' }}
          className="mx-auto block h-auto max-w-none" />
      </div>
    </div>
  </Dialog>
}
