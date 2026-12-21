type ScrollView = Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight' | 'getBoundingClientRect'>

// scrollIntoView also scrolls the chat shell (including the composer) when a
// short tail prevents centering. Only ever write the transcript's scrollTop.
export function transcriptTargetTop(view: ScrollView, target: Pick<DOMRect, 'top' | 'height'>): number {
  const offset = target.top - view.getBoundingClientRect().top + (target.height - view.clientHeight) / 2
  return Math.max(0, Math.min(view.scrollTop + offset, view.scrollHeight - view.clientHeight))
}

// The focused window mounts extra rows on both sides. For distant jumps only
// animate the approach, without racing through hundreds of unmounted rows.
export const TIMELINE_TRAVEL_SCREENS = 2

export function animateTimelineJump(
  view: HTMLElement,
  row: HTMLElement,
  previousFromEnd: number,
  callbacks: { isCurrent: () => boolean; finish: () => void; invalidate: () => void }
): (() => void) | undefined {
  const targetTop = () => transcriptTargetTop(view, row.getBoundingClientRect())
  const distance = view.scrollHeight - previousFromEnd - targetTop()
  const limit = TIMELINE_TRAVEL_SCREENS * view.clientHeight
  const travel = Math.max(-limit, Math.min(limit, distance))
  if (Math.abs(travel) < 2) return
  const duration = Math.min(360, 200 + Math.abs(travel) * 0.13)
  const start = performance.now()
  let frame: number
  const step = (now: number) => {
    if (!view.contains(row) || !callbacks.isCurrent()) {
      callbacks.invalidate()
      return
    }
    const progress = Math.max(0, Math.min(1, (now - start) / duration))
    // Re-measure the destination as the virtual spacers settle and replies grow.
    const remaining = (1 - progress) ** 3 * (1 + 3 * progress)
    view.scrollTop = targetTop() + travel * remaining
    if (progress < 1) frame = requestAnimationFrame(step)
    else callbacks.finish()
  }
  step(start)
  return () => cancelAnimationFrame(frame)
}
