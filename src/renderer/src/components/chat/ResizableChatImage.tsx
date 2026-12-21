import { useEffect, useRef, useState, type ComponentProps, type PointerEvent, type ReactNode } from 'react'
import { ImageLightbox } from './ImageLightbox'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'

type Edge = 'side' | 'bottom' | 'corner'
type Props = Pick<ComponentProps<'img'>, 'src' | 'alt' | 'onError' | 'loading' | 'decoding' | 'referrerPolicy'> & {
  className?: string
  alignEnd?: boolean
  filename?: string
  mimeType?: string
  children?: ReactNode
}

export function ResizableChatImage({ className, alignEnd, filename, mimeType, children, ...image }: Props) {
  const [viewing, setViewing] = useState(false)
  const frame = useRef<HTMLSpanElement>(null)
  const picture = useRef<HTMLImageElement>(null)
  const raf = useRef<number | undefined>(undefined)
  const drag = useRef<{ pointerId: number; x: number; y: number; width: number; next: number; maximum: number; ratio: number } | undefined>(undefined)
  const [width, setWidth] = useState<number>()

  const maximum = (element: HTMLSpanElement) => element.closest('[data-message-id]')?.clientWidth ?? element.parentElement?.clientWidth ?? 0
  const clamp = (value: number, max: number) => Math.max(Math.min(72, max), Math.min(max, Math.round(value)))
  const update = (event: PointerEvent<HTMLButtonElement>, edge: Edge) => {
    const active = drag.current
    if (!active || active.pointerId !== event.pointerId) return
    const dx = (event.clientX - active.x) * (alignEnd ? -1 : 1)
    const dy = (event.clientY - active.y) * active.ratio
    const delta = edge === 'side' ? dx : edge === 'bottom' ? dy : Math.abs(dx) > Math.abs(dy) ? dx : dy
    active.next = clamp(active.width + delta, active.maximum)
    if (raf.current !== undefined) return
    raf.current = requestAnimationFrame(() => {
      raf.current = undefined
      if (frame.current) {
        frame.current.dataset.imageSized = ''
        frame.current.style.width = `${active.next}px`
      }
    })
  }

  const finish = (event: PointerEvent<HTMLButtonElement>, commit: boolean, edge: Edge) => {
    if (drag.current?.pointerId !== event.pointerId) return
    if (commit) update(event, edge)
    const next = drag.current.next
    drag.current = undefined
    if (raf.current !== undefined) cancelAnimationFrame(raf.current)
    raf.current = undefined
    if (!frame.current) return
    const target = commit ? next : width
    frame.current.toggleAttribute('data-image-sized', target !== undefined)
    frame.current.style.width = target === undefined ? '' : `${target}px`
    if (commit) setWidth(next)
  }

  useEffect(() => () => { if (raf.current !== undefined) cancelAnimationFrame(raf.current) }, [])

  return (
    <span ref={frame} data-chat-image data-image-sized={width === undefined ? undefined : ''}
      style={width === undefined ? undefined : { width }} className={cn(
        'relative inline-block max-w-full overflow-hidden rounded-lg align-top', className
      )}>
      <img {...image} ref={picture} draggable={false} className="chat-resizable-image block h-auto max-w-full object-contain" />
      {image.src && <>
        <button type="button" className="absolute inset-0 cursor-zoom-in rounded-lg" aria-label={t('放大查看 {alt}', { alt: image.alt || t('图片') })} onClick={() => setViewing(true)} />
        {viewing && <ImageLightbox src={image.src} alt={image.alt || t('图片')} filename={filename || image.alt || 'image.png'} mimeType={mimeType} onClose={() => setViewing(false)} />}
      </>}
      {children}
      {(['side', 'bottom', 'corner'] as const).map(edge => (
        <button
          key={edge}
          type="button"
          tabIndex={edge === 'corner' ? 0 : -1}
          aria-label={edge === 'corner' ? t('调整图片大小') : undefined}
          aria-hidden={edge !== 'corner'}
          title={edge === 'corner' ? t('拖动调整图片大小') : undefined}
          className={cn('absolute touch-none text-white outline-none focus-visible:bg-black/45',
            edge === 'side' && cn('inset-y-3 w-2 cursor-ew-resize hover:bg-black/15', alignEnd ? 'left-0' : 'right-0'),
            edge === 'bottom' && 'inset-x-3 bottom-0 h-2 cursor-ns-resize hover:bg-black/15',
            edge === 'corner' && cn('bottom-0 grid size-5 place-items-center rounded-md bg-black/30 hover:bg-black/55',
              alignEnd ? 'left-0 cursor-nesw-resize' : 'right-0 cursor-nwse-resize'))}
          onPointerDown={event => {
            const element = frame.current
            const img = picture.current
            if (!element || !img?.naturalWidth || !img.naturalHeight || event.button !== 0 || drag.current) return
            event.preventDefault()
            event.currentTarget.setPointerCapture(event.pointerId)
            const width = element.getBoundingClientRect().width
            drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY,
              width, next: width, ratio: img.naturalWidth / img.naturalHeight, maximum: maximum(element) }
          }}
          onPointerMove={event => update(event, edge)}
          onPointerUp={event => finish(event, true, edge)}
          onPointerCancel={event => finish(event, false, edge)}
          onLostPointerCapture={event => finish(event, false, edge)}
          onDoubleClick={() => setWidth(undefined)}
          onKeyDown={event => {
            const element = frame.current
            if (!element) return
            if (event.key === 'Home') setWidth(undefined)
            else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
              const grow = event.key === 'ArrowDown' || event.key === (alignEnd ? 'ArrowLeft' : 'ArrowRight')
              setWidth(clamp(element.getBoundingClientRect().width + (grow ? 24 : -24), maximum(element)))
            } else return
            event.preventDefault()
          }}
        >
          {edge === 'corner' && <svg viewBox="0 0 12 12" className={cn('size-3', alignEnd && '-scale-x-100')} aria-hidden>
            <path d="M3 9 9 3M6 9l3-3" stroke="currentColor" strokeLinecap="round" />
          </svg>}
        </button>
      ))}
    </span>
  )
}
