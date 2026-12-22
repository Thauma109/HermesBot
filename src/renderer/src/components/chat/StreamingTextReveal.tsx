import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { cn } from '@/lib/cn'
import {
  createSmoothStreamDriver,
  resolveNextStreamLength,
  stepRevealViewport,
  STREAM_GROWTH_HOLD_MS,
  STREAM_MOUNT_INSTANT_THRESHOLD,
  type SmoothStreamDriver
} from './streamingReveal'

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

function readPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia(REDUCED_MOTION_QUERY).matches
}

function subscribeReducedMotion(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const media = window.matchMedia(REDUCED_MOTION_QUERY)
  if (typeof media.addEventListener === 'function') {
    media.addEventListener('change', listener)
    return () => media.removeEventListener('change', listener)
  }
  return () => {}
}

function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, readPrefersReducedMotion, () => true)
}

export interface SmoothStreamState {
  displayedText: string
  /** True while actively streaming or gliding to finish the last buffered tail. */
  isRevealing: boolean
}

/**
 * Smoothly paces streaming text arrival on the rendering layer without touching store state.
 * Historical messages (streaming=false) and reduced-motion users bypass all timers with zero overhead.
 */
export function useSmoothStreamText(
  text: string,
  streaming: boolean,
  fastForwardIui = false
): SmoothStreamState {
  const reduced = usePrefersReducedMotion()
  const computeInitialLength = () => {
    if (!streaming || reduced) return text.length
    // Switching back to an already half-streamed session should not replay history from char 0.
    if (text.length > STREAM_MOUNT_INSTANT_THRESHOLD) return text.length
    return text.length > 0
      ? resolveNextStreamLength(text, 0, Math.min(text.length, 2), fastForwardIui)
      : 0
  }

  const [displayedLength, setDisplayedLength] = useState<number>(computeInitialLength)
  const displayedRef = useRef(displayedLength)
  displayedRef.current = displayedLength
  const prevTextRef = useRef(text)

  // Detect non-append mutations (reset, rewind, edit, or reduced-motion toggle) synchronously
  // so render never flashes a stale prefix even for a single frame.
  const textReset =
    reduced ||
    text.length < displayedRef.current ||
    !text.startsWith(prevTextRef.current.slice(0, displayedRef.current))

  if (textReset && displayedRef.current !== text.length) {
    displayedRef.current = text.length
  }
  prevTextRef.current = text

  const driverRef = useRef<SmoothStreamDriver | null>(null)

  useEffect(() => {
    if (typeof requestAnimationFrame !== 'function') {
      if (displayedRef.current !== text.length) {
        displayedRef.current = text.length
        setDisplayedLength(text.length)
      }
      return
    }

    if (!driverRef.current) {
      driverRef.current = createSmoothStreamDriver({
        initialText: text,
        initialLength: displayedRef.current,
        scheduleFrame: (cb) => requestAnimationFrame(cb),
        cancelFrame: (id) => {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
        },
        onLengthChange: (next) => {
          displayedRef.current = next
          setDisplayedLength(next)
        }
      })
    }

    driverRef.current.update({ text, streaming, fastForwardIui, reduced })
  }, [text, streaming, reduced, fastForwardIui])

  useEffect(() => {
    return () => {
      driverRef.current?.stop()
    }
  }, [])

  const clampedLength = reduced || textReset ? text.length : Math.min(displayedLength, text.length)
  const hasBacklog = !reduced && clampedLength < text.length
  const isRevealing = !reduced && (streaming || hasBacklog)

  return {
    displayedText: clampedLength === text.length ? text : text.slice(0, clampedLength),
    isRevealing
  }
}

/**
 * Downward soft-feather reveal viewport ("往下放淡").
 * Smoothly expands container height pixel-by-pixel with a bottom vertical feather mask while
 * streaming, then dissolves the mask and clears clipping styles cleanly when settled without
 * remounting children (preserving interactive Intelligent UI state and sandboxed iframes).
 */
export function StreamingRevealViewport({
  active,
  children
}: {
  active: boolean
  children: ReactNode
}) {
  const reduced = usePrefersReducedMotion()
  const [engaged, setEngaged] = useState(() => active && !reduced)
  const [everEngaged, setEverEngaged] = useState(() => active && !reduced)
  const [enteredOnce] = useState(() => active && !reduced)

  const viewportRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef(active && !reduced)
  activeRef.current = active && !reduced
  const kickRef = useRef<(() => void) | null>(null)

  const motionRef = useRef({
    height: 0,
    featherPx: 0,
    lastTargetHeight: 0,
    lastGrowthTs: 0,
    initialized: false,
    hasSettledOnce: false,
    rafId: null as number | null,
    lastTs: 0
  })

  // Engage immediately when streaming activates; disengagement waits until height & feather settle.
  useLayoutEffect(() => {
    if (active && !reduced) {
      setEverEngaged(true)
      setEngaged(true)
    } else if (reduced) {
      if (viewportRef.current) {
        viewportRef.current.style.height = ''
        viewportRef.current.style.removeProperty('--stream-feather')
      }
      motionRef.current.initialized = false
      setEngaged(false)
    }
  }, [active, reduced])

  // Keep ResizeObserver & RAF lifecycle bound only to `engaged` so flipping `active: true -> false`
  // glides smoothly to settle without tearing down the observer or resetting frame timestamps.
  useLayoutEffect(() => {
    if (!engaged) {
      kickRef.current = null
      return
    }
    const viewport = viewportRef.current
    const content = contentRef.current
    if (!viewport || !content || typeof requestAnimationFrame !== 'function') {
      kickRef.current = null
      setEngaged(false)
      return
    }

    const motion = motionRef.current
    if (!motion.initialized) {
      // Seed height smoothly from current height (or 0 for brand-new bubbles).
      // If re-engaging after a previous settle, preserve current height to avoid collapsing visible content.
      const initialHeight = content.scrollHeight
      motion.height = motion.hasSettledOnce || initialHeight > 80 ? initialHeight : 0
      motion.lastTargetHeight = initialHeight
      motion.lastGrowthTs = typeof performance !== 'undefined' ? performance.now() : 0
      motion.featherPx = 0
      motion.initialized = true
      viewport.style.height = `${motion.height.toFixed(1)}px`
      viewport.style.setProperty('--stream-feather', '0px')
    }

    const stopLoop = () => {
      if (motion.rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(motion.rafId)
        motion.rafId = null
      }
    }

    const step = (ts: number) => {
      motion.rafId = null
      const vp = viewportRef.current
      const inner = contentRef.current
      if (!vp || !inner) return

      const dt = motion.lastTs ? ts - motion.lastTs : 16.7
      motion.lastTs = ts

      const targetHeight = inner.scrollHeight
      if (targetHeight > motion.lastTargetHeight + 0.5) {
        motion.lastTargetHeight = targetHeight
        motion.lastGrowthTs = ts
      } else if (targetHeight < motion.lastTargetHeight - 0.5) {
        motion.lastTargetHeight = targetHeight
      }

      const growing = activeRef.current && (
        targetHeight > motion.height + 0.5 ||
        ts - motion.lastGrowthTs < STREAM_GROWTH_HOLD_MS
      )

      const next = stepRevealViewport(
        motion.height,
        motion.featherPx,
        targetHeight,
        dt,
        activeRef.current,
        growing
      )
      motion.height = next.height
      motion.featherPx = next.featherPx

      if (next.settled) {
        vp.style.height = ''
        vp.style.removeProperty('--stream-feather')
        motion.initialized = false
        motion.hasSettledOnce = true
        setEngaged(false)
        return
      }

      vp.style.height = `${next.height.toFixed(1)}px`
      vp.style.setProperty('--stream-feather', `${next.featherPx.toFixed(1)}px`)

      const needsMoreFrames =
        growing ||
        Math.abs(targetHeight - next.height) >= 0.5 ||
        next.featherPx >= 0.5 ||
        !activeRef.current

      if (needsMoreFrames) {
        motion.rafId = requestAnimationFrame(step)
      }
    }

    const kick = () => {
      if (motion.rafId === null) {
        motion.lastTs = 0
        motion.rafId = requestAnimationFrame(step)
      }
    }
    kickRef.current = kick

    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(kick) : null
    observer?.observe(content)
    kick()

    return () => {
      kickRef.current = null
      observer?.disconnect()
      stopLoop()
    }
  }, [engaged])

  // If the RAF loop went idle during a mid-stream pause, wake it once `active` turns false so it settles cleanly.
  useLayoutEffect(() => {
    if (engaged && !active && !reduced) {
      kickRef.current?.()
    }
  }, [engaged, active, reduced])

  // Historical messages and reduced-motion mounts never wrap with extra DOM.
  // Once a message has streamed, keep the wrapper DOM node structure after settling
  // so React does not unmount/remount children (e.g. Intelligent UI iframes or widget state).
  if (!everEngaged) {
    return <>{children}</>
  }

  return (
    <div
      ref={viewportRef}
      data-streaming-reveal={engaged ? '' : undefined}
      className={cn(
        engaged && 'stream-reveal-viewport stream-reveal-feather',
        engaged && enteredOnce && 'stream-reveal-enter'
      )}
    >
      <div ref={contentRef}>{children}</div>
    </div>
  )
}
