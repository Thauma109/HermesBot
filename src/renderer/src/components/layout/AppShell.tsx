import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { cn } from '@/lib/cn'
import {
  INFO_PANEL_MIN, READING_PANE_MIN, RIGHT_PANE_MAX,
  SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN, useBotStore
} from '@/store/botStore'
import { useT } from '@/lib/i18n'

interface AppShellProps {
  sidebar: (collapsed: boolean) => ReactNode
  main: ReactNode
  aside: ReactNode
  asideOpen: boolean
  readingPane?: ReactNode
}

// Leave a margin after the native macOS window controls in the compact rail.
const COLLAPSED_SIDEBAR_WIDTH = 88
const COLLAPSE_AT = 176
const MIN_CHAT_WIDTH = 290
const DEFAULT_READER_WIDTH = 'clamp(360px, 48%, 680px)'
export const PANE_RESIZE_EVENT = 'hermes-bot:before-pane-resize'

interface PaneGripProps {
  panel: RefObject<HTMLElement | null>
  side: 'left' | 'right'
  label: string
  min: number
  max: number
  available?: () => number
  snap?: (width: number) => number
  onCommit: (width: number, keyboard?: boolean) => void
  onReset: () => void
  onDraggingChange: (dragging: boolean) => void
}

function PaneGrip({ panel, side, label, min, max, available, snap, onCommit, onReset, onDraggingChange }: PaneGripProps) {
  const [dragging, setDragging] = useState(false)
  const grip = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointerId: number; x: number; width: number; next: number; limit: number } | null>(null)
  const frame = useRef<number | null>(null)
  const settling = useRef<Animation | null>(null)
  const direction = side === 'right' ? 1 : -1
  const limit = () => Math.max(min, Math.min(max, available?.() ?? max))
  const clamp = (width: number) => Math.round(Math.max(min, Math.min(limit(), width)))

  const finish = (commit: boolean) => {
    const current = drag.current
    const element = panel.current
    if (!current || !element) return
    drag.current = null
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = null
    const end = () => {
      if (commit) {
        window.dispatchEvent(new Event(PANE_RESIZE_EVENT))
        onCommit(current.next)
      }
      element.style.removeProperty('--pane-preview-width')
      settling.current?.cancel()
      settling.current = null
      onDraggingChange(false)
      setDragging(false)
    }
    const target = snap?.(current.next) ?? current.next
    if (commit && Math.abs(target - current.next) > 1 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const animation = element.animate([{ width: `${current.next}px` }, { width: `${target}px` }],
        { duration: 190, easing: 'cubic-bezier(.22,.65,.28,1)', fill: 'forwards' })
      settling.current = animation
      void animation.finished.then(end, () => undefined)
      return
    }
    end()
  }

  useLayoutEffect(() => {
    const element = panel.current
    if (!element) return
    const sync = () => grip.current?.setAttribute('aria-valuenow', String(Math.round(element.getBoundingClientRect().width)))
    const resize = new ResizeObserver(sync)
    resize.observe(element)
    sync()
    return () => {
      resize.disconnect()
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      if (!drag.current && !settling.current) return
      drag.current = null
      settling.current?.cancel()
      settling.current = null
      element.style.removeProperty('--pane-preview-width')
      onDraggingChange(false)
    }
  }, [panel, onDraggingChange])

  return (
    <div
      ref={grip}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={(event) => {
        const element = panel.current
        if (event.button !== 0 || !event.isPrimary || drag.current || settling.current || !element) return
        event.preventDefault()
        event.currentTarget.focus({ preventScroll: true })
        event.currentTarget.setPointerCapture(event.pointerId)
        const width = Math.round(element.getBoundingClientRect().width)
        drag.current = { pointerId: event.pointerId, x: event.clientX, width, next: width, limit: limit() }
        onDraggingChange(true)
        setDragging(true)
      }}
      onPointerMove={(event) => {
        const current = drag.current
        if (!current || event.pointerId !== current.pointerId) return
        current.next = Math.round(Math.max(min, Math.min(current.limit, current.width + direction * (event.clientX - current.x))))
        if (frame.current !== null) return
        frame.current = requestAnimationFrame(() => {
          frame.current = null
          panel.current?.style.setProperty('--pane-preview-width', `${current.next}px`)
        })
      }}
      onPointerUp={(event) => {
        const current = drag.current
        if (!current || event.pointerId !== current.pointerId) return
        current.next = Math.round(Math.max(min, Math.min(current.limit, current.width + direction * (event.clientX - current.x))))
        finish(Math.abs(event.clientX - current.x) > 1)
      }}
      onLostPointerCapture={(event) => { if (drag.current?.pointerId === event.pointerId) finish(false) }}
      onPointerCancel={(event) => { if (drag.current?.pointerId === event.pointerId) finish(false) }}
      onDoubleClick={() => {
        if (drag.current || settling.current) return
        window.dispatchEvent(new Event(PANE_RESIZE_EVENT))
        onReset()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && drag.current) {
          event.preventDefault()
          finish(false)
          return
        }
        const element = panel.current
        if (!element || drag.current || settling.current || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        const width = element.getBoundingClientRect().width
        const next = event.key === 'Home' ? min : event.key === 'End' ? limit()
          : clamp(width + (event.key === 'ArrowRight' ? 16 : -16) * direction)
        window.dispatchEvent(new Event(PANE_RESIZE_EVENT))
        onCommit(next, event.key.startsWith('Arrow'))
      }}
      className={cn(
        'no-drag group absolute inset-y-0 z-20 w-2 touch-none cursor-col-resize outline-none',
        side === 'right' ? '-right-1' : '-left-1'
      )}
    >
      <span
        data-pane-guide
        aria-hidden
        className={cn(
          'absolute inset-y-0 left-1/2 w-[2px] -translate-x-1/2 rounded-full bg-transparent transition-colors duration-150',
          'group-hover:bg-line-strong',
          dragging && 'bg-accent-600 group-hover:bg-accent-600'
        )}
      />
    </div>
  )
}

export function AppShell({ sidebar, main, aside, asideOpen, readingPane }: AppShellProps) {
  const t = useT()
  const sidebarRef = useRef<HTMLElement>(null)
  const rightRef = useRef<HTMLElement>(null)
  const chatLayoutRef = useRef<HTMLDivElement>(null)
  const sidebarWidth = useBotStore((s) => s.sidebarWidth)
  const sidebarCollapsed = useBotStore((s) => s.sidebarCollapsed)
  const infoWidth = useBotStore((s) => s.infoPanelWidth)
  const readingWidth = useBotStore((s) => s.readingPaneWidth)
  const setSidebarLayout = useBotStore((s) => s.setSidebarLayout)
  const setRightPaneWidth = useBotStore((s) => s.setRightPaneWidth)
  const [dragging, setDragging] = useState(false)
  const setPaneDragging = useCallback((active: boolean) => {
    const layout = chatLayoutRef.current
    if (active && layout) layout.style.width = `${layout.getBoundingClientRect().width}px`
    else layout?.style.removeProperty('width')
    setDragging(active)
  }, [])
  const collapsed = sidebarCollapsed
  const rightPaneOpen = asideOpen || Boolean(readingPane)
  const pane = readingPane ? 'reading' : 'details'
  const rightWidth = !rightPaneOpen ? 0 : readingPane ? readingWidth ?? DEFAULT_READER_WIDTH : infoWidth

  const commitSidebar = (width: number, keyboard?: boolean) => {
    const threshold = keyboard ? (sidebarCollapsed ? COLLAPSED_SIDEBAR_WIDTH + 1 : SIDEBAR_MIN) : COLLAPSE_AT
    const collapse = width < threshold
    const next = keyboard && sidebarCollapsed ? sidebarWidth : Math.max(width, SIDEBAR_MIN)
    setSidebarLayout(collapse, next)
  }

  return (
    <div data-panel-resizing={dragging || undefined} className="flex h-full w-full overflow-hidden bg-canvas text-ink">
      <nav
        ref={sidebarRef}
        aria-label={t('Bots')}
        data-sidebar-compact={collapsed}
        style={{ width: `var(--pane-preview-width, ${sidebarCollapsed ? COLLAPSED_SIDEBAR_WIDTH : sidebarWidth}px)` }}
        className="relative flex shrink-0 flex-col border-r-[0.5px] border-ink/10 bg-canvas"
      >
        <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', dragging && 'overflow-hidden')}>
          {sidebar(collapsed)}
        </div>
        <PaneGrip panel={sidebarRef} side="right" label={t('Resize sidebar')} min={COLLAPSED_SIDEBAR_WIDTH} max={SIDEBAR_MAX}
          snap={width => width < COLLAPSE_AT ? COLLAPSED_SIDEBAR_WIDTH : Math.max(width, SIDEBAR_MIN)}
          onCommit={commitSidebar}
          onReset={() => setSidebarLayout(false, SIDEBAR_DEFAULT)}
          onDraggingChange={setPaneDragging} />
      </nav>

      <div className="flex min-w-0 flex-1 overflow-hidden bg-main">
        <main className={cn('flex min-w-0 flex-1 flex-col', dragging && 'overflow-hidden')}>
          <div ref={chatLayoutRef} className={cn('flex min-h-0 min-w-0 flex-1 flex-col', dragging && 'relative left-1/2 -translate-x-1/2')}>
            {main}
          </div>
        </main>
        <aside
          ref={rightRef}
          aria-label={readingPane ? t('右侧阅读') : t('Bot details')}
          aria-hidden={!rightPaneOpen}
          inert={!rightPaneOpen}
          style={{ minWidth: asideOpen && !readingPane ? INFO_PANEL_MIN : undefined, width: `var(--pane-preview-width, ${typeof rightWidth === 'number' ? rightWidth + 'px' : rightWidth})`, maxWidth: `max(0px, calc(100% - ${MIN_CHAT_WIDTH}px))` }}
          className={cn(
            'relative flex shrink-0 flex-col border-ink/10 bg-main',
            rightPaneOpen && 'border-l-[0.5px]'
          )}
        >
          <div className={cn('flex min-h-0 flex-1 flex-col overflow-hidden', rightPaneOpen && 'motion-safe:animate-fade-in')}>
            <div className={cn('flex h-full min-w-0 flex-col', (readingPane || !asideOpen) && 'hidden')}>
              {aside}
            </div>
            {readingPane && <div className="flex h-full min-w-0 flex-col">{readingPane}</div>}
          </div>
          {rightPaneOpen && <PaneGrip key={pane} panel={rightRef} side="left" label={t('Resize right panel')}
            min={readingPane ? READING_PANE_MIN : INFO_PANEL_MIN} max={RIGHT_PANE_MAX}
            available={() => (rightRef.current?.parentElement?.clientWidth ?? RIGHT_PANE_MAX) - MIN_CHAT_WIDTH}
            onCommit={width => setRightPaneWidth(pane, width)}
            onReset={() => setRightPaneWidth(pane)}
            onDraggingChange={setPaneDragging} />}
        </aside>
      </div>
    </div>
  )
}
