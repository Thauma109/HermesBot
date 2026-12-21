import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { ChatMessage } from '@/types'
import { TIMELINE_TRAVEL_SCREENS } from './timelineScroll'

const estimatedHeight = 96
const overscan = 360
const rowSelector = '[data-transcript-row]'
const bodySelector = '[data-transcript-body]'

export function chatRowKey(message: ChatMessage) {
  return message.renderKey ?? message.id
}

function rowAt(offsets: readonly number[], top: number) {
  let first = 0
  let end = offsets.length - 1
  while (first < end) {
    const middle = first + Math.floor((end - first) / 2)
    if (offsets[middle + 1]! <= top) first = middle + 1
    else end = middle
  }
  return first
}

export function computeWindowRange(
  offsets: readonly number[],
  messageCount: number,
  top: number,
  height: number
): { start: number; end: number } {
  const start = rowAt(offsets, Math.max(0, top - overscan))
  const end = Math.min(messageCount, rowAt(offsets, Math.max(0, top + height + overscan)) + 1)
  return { start, end }
}

// Keep open editors in the same keyed list. Gaps are outside the measured row
// boxes so a distant editor never expands the window or counts its height twice.
export function computeWindowRows(offsets: readonly number[], start: number, end: number, editing: readonly number[]) {
  const rows: { index: number; gap: number }[] = []
  let cursor = Math.min(start, editing[0] ?? start)
  const before = offsets[cursor]!
  const add = (index: number) => {
    rows.push({ index, gap: offsets[index]! - offsets[cursor]! })
    cursor = index + 1
  }
  for (const index of editing) if (index < start) add(index)
  for (let index = start; index < end; index++) add(index)
  for (const index of editing) if (index >= end) add(index)
  return { rows, before, after: offsets.at(-1)! - offsets[cursor]! }
}

export function useChatWindow(messages: ChatMessage[], focus: number, scroller: RefObject<HTMLDivElement | null>,
  list: RefObject<HTMLOListElement | null>, following: RefObject<boolean>, editingRows: ReadonlySet<string>) {
  const topSpacer = useRef<HTMLLIElement>(null)
  const heights = useRef(new Map<string, number>())
  const rowNodes = useRef(new Map<string, HTMLElement>())
  const observerRef = useRef<ResizeObserver | null>(null)
  const pendingFocusMeasurement = useRef(false)
  const [measurement, setMeasurement] = useState(0)
  const [, bumpViewport] = useState(0)
  const viewportRef = useRef({ top: 0, height: 600, listStart: 0 })
  const anchor = useRef<{ key: string; top: number }>(undefined)
  const layout = useMemo(() => {
    const offsets = [0]
    const keys = messages.map(chatRowKey)
    for (const key of keys) offsets.push(offsets.at(-1)! + (heights.current.get(key) ?? estimatedHeight))
    return { offsets, keys, total: offsets.at(-1)! }
  }, [messages, measurement])
  const layoutRef = useRef(layout)
  layoutRef.current = layout
  const committed = useRef<typeof layout>(undefined)
  const previous = committed.current
  const currentViewport = viewportRef.current
  const readingTop = currentViewport.top - currentViewport.listStart
  // Keep the reading row mounted when more history is inserted above the current window.
  const previousIndex = previous && previous !== layout && !following.current && focus < 0
    ? (anchor.current ? previous.keys.indexOf(anchor.current.key) : rowAt(previous.offsets, readingTop)) : -1
  const anchorKey = previous?.keys[previousIndex]
  const anchorIndex = anchorKey === undefined ? -1 : layout.keys.indexOf(anchorKey)
  const shift = previous && anchorIndex >= 0 ? layout.offsets[anchorIndex]! - previous.offsets[previousIndex]! : 0

  const top = focus >= 0 ? (layout.offsets[focus] ?? 0) - currentViewport.height / 2
    : following.current ? layout.total - currentViewport.height : readingTop + shift
  const padding = focus >= 0 ? currentViewport.height * TIMELINE_TRAVEL_SCREENS : 0
  const { start, end } = computeWindowRange(layout.offsets, messages.length, top - padding, currentViewport.height + padding * 2)
  const editing = useMemo(() => {
    const indices: number[] = []
    if (editingRows.size) layout.keys.forEach((key, index) => { if (editingRows.has(key)) indices.push(index) })
    return indices
  }, [layout.keys, editingRows])
  const rangeRef = useRef({ start, end })
  rangeRef.current = { start, end }
  const firstKey = layout.keys[start]
  const lastKey = layout.keys[end - 1]

  const sync = useCallback((preserveAnchor = false): number | undefined => {
    const view = scroller.current
    if (!view) return undefined
    const top = view.scrollTop
    const height = view.clientHeight
    if (following.current) {
      anchor.current = undefined
      const prev = viewportRef.current
      if (prev.top !== top || prev.height !== height) {
        viewportRef.current = { ...prev, top, height }
      }
      if (prev.height !== height) bumpViewport(v => v + 1)
      return top
    }
    const spacer = topSpacer.current
    if (!spacer) return top
    const viewTop = view.getBoundingClientRect().top
    const listStart = Math.round(spacer.getBoundingClientRect().top - viewTop + top)
    if (!preserveAnchor || !anchor.current) {
      let row: HTMLElement | undefined
      let firstBottom = Infinity
      for (const node of rowNodes.current.values()) {
        const bottom = node.getBoundingClientRect().bottom
        if (bottom > viewTop && bottom < firstBottom) {
          firstBottom = bottom
          row = node
        }
      }
      if (!row) {
        row = Array.from(list.current?.querySelectorAll<HTMLElement>(rowSelector) ?? [])
          .find(node => node.getBoundingClientRect().bottom > viewTop)
      }
      const body = row?.querySelector(bodySelector)
      anchor.current = row && body ? { key: row.dataset.transcriptRow!, top: body.getBoundingClientRect().top - viewTop } : undefined
    }
    const prev = viewportRef.current
    viewportRef.current = { top, height, listStart }
    const curLayout = layoutRef.current
    const nextRange = computeWindowRange(curLayout.offsets, curLayout.keys.length, top - listStart, height)
    const rangeChanged = nextRange.start !== rangeRef.current.start || nextRange.end !== rangeRef.current.end
    if (rangeChanged || prev.height !== height || prev.listStart !== listStart) {
      bumpViewport(v => v + 1)
    }
    return top
  }, [scroller, list, following])

  const syncRef = useRef(sync)
  syncRef.current = sync

  useLayoutEffect(() => {
    if (committed.current === layout) return
    committed.current = layout
    if (heights.current.size > layout.keys.length) {
      const activeKeys = new Set(layout.keys)
      for (const key of heights.current.keys()) {
        if (!activeKeys.has(key)) heights.current.delete(key)
      }
    }
    const view = scroller.current
    if (!previous || !view || following.current || focus >= 0 || previous === layout) return
    const viewTop = view.getBoundingClientRect().top
    const saved = anchor.current
    const body = saved && list.current?.querySelector(
      `[data-transcript-row="${CSS.escape(saved.key)}"] ${bodySelector}`
    )
    if (body && saved) view.scrollTop += body.getBoundingClientRect().top - viewTop - saved.top
    else if (anchorIndex >= 0 && topSpacer.current) {
      const listStart = topSpacer.current.getBoundingClientRect().top - viewTop + view.scrollTop
      view.scrollTop += shift + listStart - currentViewport.listStart
    }
    sync()
  }, [layout, previous, anchorIndex, shift, currentViewport.listStart, scroller, list, following, focus, sync])

  useLayoutEffect(() => {
    const view = scroller.current
    if (!view || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      let changed = false
      for (const entry of entries) {
        const target = entry.target
        if (target === view || !(target instanceof HTMLElement)) continue
        const key = target.dataset.transcriptRow
        if (!key) continue
        const height = entry.borderBoxSize?.[0]?.blockSize ?? target.getBoundingClientRect().height
        if (height && Math.abs(height - (heights.current.get(key) ?? estimatedHeight)) > 0.5) {
          heights.current.set(key, height)
          changed = true
        }
      }
      if (changed) setMeasurement(value => value + 1)
      if (!changed || following.current || focus >= 0) syncRef.current(true)
    })
    observerRef.current = observer
    observer.observe(view)
    for (const node of rowNodes.current.values()) observer.observe(node)
    return () => {
      observer.disconnect()
      if (observerRef.current === observer) observerRef.current = null
    }
  }, [scroller, following, focus])

  // A jump can mount rows whose estimated heights are far from the real ones.
  // Let their measurements reach the offsets before releasing the focus window.
  const focusMeasurement = focus >= 0 ? measurement : -1
  useLayoutEffect(() => {
    let changed = false
    for (const [key, node] of rowNodes.current) {
      const height = node.getBoundingClientRect().height
      if (height && Math.abs(height - (heights.current.get(key) ?? estimatedHeight)) > 0.5) {
        heights.current.set(key, height)
        changed = true
      }
    }
    pendingFocusMeasurement.current = focus >= 0 && changed
    if (changed) setMeasurement(value => value + 1)
    if (!changed || following.current || focus >= 0) syncRef.current(true)
  }, [start, end, firstKey, lastKey, following, focus, focusMeasurement])

  const rowRef = useCallback((node: HTMLLIElement | null) => {
    if (!node) return
    const key = node.dataset.transcriptRow
    if (key) rowNodes.current.set(key, node)
    observerRef.current?.observe(node)
    return () => {
      observerRef.current?.unobserve(node)
      if (key && rowNodes.current.get(key) === node) rowNodes.current.delete(key)
    }
  }, [])

  return { start, end, ...computeWindowRows(layout.offsets, start, end, editing), topSpacer, rowRef, sync, focusMeasurement, pendingFocusMeasurement }
}
