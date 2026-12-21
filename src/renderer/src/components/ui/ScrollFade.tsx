import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { cn } from '@/lib/cn'

type FadeState = 'start' | 'end' | 'both' | null

function computeFade(el: HTMLElement): FadeState {
  const start = el.scrollTop > 2
  const end = el.scrollTop < el.scrollHeight - el.clientHeight - 2
  return start && end ? 'both' : start ? 'start' : end ? 'end' : null
}

/**
 * Wraps a scrollable list with soft top/bottom fade masks when overflowing.
 */
export function ScrollFade({
  children,
  fadeColor = 'canvas',
  className,
  viewportClassName,
  onKeyDown,
  visible
}: {
  children: ReactNode
  fadeColor?: 'canvas' | 'main'
  className?: string
  viewportClassName?: string
  visible?: boolean
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>
}) {
  const frameRef = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const scrollTop = useRef(0)

  useLayoutEffect(() => {
    const frame = frameRef.current
    const scroller = scrollerRef.current
    if (visible === false || !frame || !scroller) return
    if (visible === true) scroller.scrollTop = scrollTop.current

    const sync = () => {
      const next = computeFade(scroller)
      if (next) frame.setAttribute('data-scroll-fade', next)
      else frame.removeAttribute('data-scroll-fade')
    }

    sync()
    const onScroll = () => {
      if (visible === true && scroller.getClientRects().length) scrollTop.current = scroller.scrollTop
      sync()
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync)
    ro?.observe(scroller)
    for (const child of Array.from(scroller.children)) ro?.observe(child)

    return () => {
      scroller.removeEventListener('scroll', onScroll)
      ro?.disconnect()
      frame.removeAttribute('data-scroll-fade')
    }
  }, [visible])

  const topGrad = fadeColor === 'main' ? 'from-main' : 'from-canvas'
  return (
    <div ref={frameRef} className={cn('group/fade relative min-h-0 flex-1', className)}>
      <div ref={scrollerRef} onKeyDown={onKeyDown} className={cn('h-full overflow-y-auto', viewportClassName)}>
        {children}
      </div>
      <div
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-x-0 top-0 z-10 h-5 bg-gradient-to-b to-transparent opacity-0 transition-opacity duration-150 group-data-[scroll-fade=both]/fade:opacity-100 group-data-[scroll-fade=start]/fade:opacity-100',
          topGrad
        )}
      />
      <div
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-x-0 bottom-0 z-10 h-5 bg-gradient-to-t to-transparent opacity-0 transition-opacity duration-150 group-data-[scroll-fade=both]/fade:opacity-100 group-data-[scroll-fade=end]/fade:opacity-100',
          topGrad
        )}
      />
    </div>
  )
}
