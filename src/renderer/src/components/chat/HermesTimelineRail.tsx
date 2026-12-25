import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent
} from 'react'
import { ChevronDown, ChevronUp, Loader2 } from 'lucide-react'
import { parseHermesStoredRowId } from '@shared/hermesChatVisibility'
import { resolveHermesSystemNotice } from '@shared/hermesSystemNotices'
import type { HermesSessionTimelineEntry } from '@shared/ipc'
import { getHermesTimelineColor } from '@/components/settings/HermesBubblePreferences'
import { cn } from '@/lib/cn'
import { t, useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, ChatMessage } from '@/types'
import { isHermesChatMessage } from './hermesChatPresentation'
import { focusChatMessage } from './MessageList'
import {
  fetchSessionTimelineSnapshot,
  isTimelineUnsupported,
  onTimelineEvicted,
  readTimelineSnapshot
} from './timelineReadCache'

const TIMELINE_DEFAULT_WINDOW_SIZE = 24
const TIMELINE_MIN_WINDOW_SIZE = 4
const TIMELINE_MAX_WINDOW_SIZE = 28
const TIMELINE_SLOT_HEIGHT_PX = 12
const TIMELINE_WINDOW_OVERHEAD_PX = 36
const TRACK_VERTICAL_PADDING_PX = 4
const TRACK_RATIO_INSET_PX = TRACK_VERTICAL_PADDING_PX + 6
const DRAG_THRESHOLD_PX = 4
const TIMELINE_LEAVE_HIDE_MS = 60
const FALLBACK_PREVIEW_CARD_HEIGHT_PX = 68
const WHEEL_STEP_ITEMS = 2

export interface TimelineRailEntry {
  rowId: number
  messageId: string
  preview: string
  timestamp: number
}

export interface HermesTimelineRailProps {
  bot: Bot
  messages?: ChatMessage[]
  localEntries?: readonly TimelineRailEntry[]
  visibleRowId?: number
  visibleMessageId?: string
  atBottom: boolean
  hasEarlierHistory?: boolean
  loadingEarlier?: boolean
  earlierError?: string
  onLoadEarlier?: () => void | Promise<void>
}

export function normalizeTimelineTimestamp(timestamp: number): number {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return Date.now()
  return timestamp < 1e12 ? timestamp * 1000 : timestamp
}

/** Compact Chinese timestamp for timeline items: today HH:MM, yesterday 昨天 HH:MM, same year M月D日 HH:MM, else YYYY/M/D HH:MM. */
export function formatTimelineTimeZh(timestamp: number, now = new Date()): string {
  const ms = normalizeTimelineTimestamp(timestamp)
  const date = new Date(ms)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const clock = `${hh}:${mm}`

  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) return clock

  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  if (isYesterday) return t('昨天 {clock}', { clock })

  if (date.getFullYear() === now.getFullYear()) {
    return t('{month}月{day}日 {clock}', { month: date.getMonth() + 1, day: date.getDate(), clock })
  }

  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${clock}`
}

export function formatTimelineTimestamp(timestamp: number): string {
  return formatTimelineTimeZh(timestamp)
}

export function nextTimelineActiveIndex(
  key: string,
  currentIndex: number,
  count: number,
  pageStep = 5
): number | undefined {
  if (count <= 0) return undefined
  const clamped = Math.max(0, Math.min(count - 1, currentIndex))
  const step = Math.max(1, Math.floor(pageStep))
  switch (key) {
    case 'ArrowDown':
      return currentIndex < 0 ? 0 : Math.min(count - 1, clamped + 1)
    case 'ArrowUp':
      return currentIndex < 0 ? count - 1 : Math.max(0, clamped - 1)
    case 'PageDown':
      return currentIndex < 0 ? 0 : Math.min(count - 1, clamped + step)
    case 'PageUp':
      return currentIndex < 0 ? count - 1 : Math.max(0, clamped - step)
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return undefined
  }
}

function focusTimelineMessage(botId: string, messageId: string, smooth: boolean) {
  focusChatMessage(botId, messageId, undefined, undefined, smooth)
}

export async function jumpToTimelineEntry(
  botId: string,
  rowId: number,
  isCurrent?: () => boolean,
  smooth = true
): Promise<boolean> {
  if (isCurrent?.() === false) return false
  const store = useBotStore.getState()
  const targetId = `hermes_${rowId}`
  const existsInMessages = (store.messages[botId] ?? []).some((message) => message.id === targetId)
  if (existsInMessages) {
    if (isCurrent?.() === false) return false
    store.clearHermesAroundView?.(botId)
    focusTimelineMessage(botId, targetId, smooth)
    return true
  }
  if (typeof store.loadHermesAroundMessage !== 'function') return false
  await store.loadHermesAroundMessage(botId, rowId)
  if (isCurrent?.() === false) return false
  const nextStore = useBotStore.getState()
  const nextBot = nextStore.bots.find((b) => b.id === botId)
  const around = nextStore.hermesAroundViews?.[botId]
  const loaded = Boolean(
    around &&
    !around.loading &&
    !around.error &&
    around.anchorRowId === rowId &&
    around.messages.some(message => message.id === targetId) &&
    (!nextBot || (
      !nextBot.hermesProfileMissing &&
      around.accountId === nextBot.activeAccountId &&
      around.sessionId === nextBot.activeSessionId
    ))
  )
  if (!loaded || isCurrent?.() === false) return false
  focusTimelineMessage(botId, targetId, smooth)
  return true
}

/**
 * Compute a strictly consecutive 1:1 sliding window `[start, end)` of size `<= windowSize`
 * over `total` timeline items (zero sampling/skipping).
 */
export function computeTimelineWindow(
  total: number,
  windowSize: number,
  anchorIndex: number,
  currentStart?: number,
  atBottom = false
): { start: number; end: number } {
  if (total <= 0 || windowSize <= 0) return { start: 0, end: 0 }
  const size = Math.max(1, Math.floor(windowSize))
  if (total <= size) return { start: 0, end: total }

  const maxStart = total - size
  const clampedAnchor = Math.max(0, Math.min(total - 1, anchorIndex))

  if (atBottom || clampedAnchor >= total - 1) {
    return { start: maxStart, end: total }
  }

  if (currentStart !== undefined && Number.isFinite(currentStart)) {
    const prevStart = Math.max(0, Math.min(maxStart, Math.floor(currentStart)))
    const prevEnd = prevStart + size
    const comfortLow = prevStart === 0 ? 0 : prevStart + 2
    const comfortHigh = prevEnd >= total ? total - 1 : prevEnd - 3
    if (clampedAnchor >= comfortLow && clampedAnchor <= comfortHigh) {
      return { start: prevStart, end: prevEnd }
    }
  }

  const centeredStart = Math.max(0, Math.min(maxStart, clampedAnchor - Math.floor(size / 2)))
  return { start: centeredStart, end: centeredStart + size }
}

export function clampTimelineWindowSize(availHeight: number): number {
  if (!Number.isFinite(availHeight) || availHeight <= 0) return TIMELINE_DEFAULT_WINDOW_SIZE
  return Math.max(
    TIMELINE_MIN_WINDOW_SIZE,
    Math.min(TIMELINE_MAX_WINDOW_SIZE, Math.floor((availHeight - TIMELINE_WINDOW_OVERHEAD_PX) / TIMELINE_SLOT_HEIGHT_PX))
  )
}

export function resolveTimelineIndexFromRatio(ratio: number, count: number): number {
  if (count <= 0) return -1
  if (count === 1 || !Number.isFinite(ratio)) return 0
  const clamped = Math.max(0, Math.min(1, ratio))
  return Math.round(clamped * (count - 1))
}

export function resolveCurrentTimelineIndex(
  entries: readonly { rowId: number }[],
  visibleRowId: number | undefined,
  atBottom: boolean
): number {
  if (entries.length === 0) return -1
  if (atBottom) return entries.length - 1
  if (visibleRowId === undefined || !Number.isFinite(visibleRowId)) return 0
  if (visibleRowId < entries[0]!.rowId) return 0
  let lo = 0
  let hi = entries.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (entries[mid]!.rowId <= visibleRowId) lo = mid
    else hi = mid - 1
  }
  return lo
}

export function buildLocalTimelineEntries(messages: readonly ChatMessage[]): TimelineRailEntry[] {
  const entries: TimelineRailEntry[] = []
  let lastRowId = 0
  for (const message of messages) {
    if (message.role !== 'user' || message.botAuthor || resolveHermesSystemNotice(message) || !isHermesChatMessage(message)) continue
    const parsed = parseHermesStoredRowId(message.id)
    const rowId = parsed ?? (lastRowId + 1)
    lastRowId = Math.max(lastRowId, rowId)
    const trimmed = message.text.trim()
    const preview = trimmed || (message.media?.length || message.attachments?.length ? t('（图片或附件）') : t('（空消息）'))
    entries.push({
      rowId,
      messageId: message.id,
      preview,
      timestamp: message.createdAt
    })
  }
  return entries
}

export function selectStableLocalTimelineEntries(
  messages: readonly ChatMessage[],
  previous?: readonly TimelineRailEntry[]
): readonly TimelineRailEntry[] {
  if (!previous) return buildLocalTimelineEntries(messages)
  let matched = 0
  let lastRowId = 0
  let same = true
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!
    if (message.role !== 'user' || message.botAuthor || resolveHermesSystemNotice(message) || !isHermesChatMessage(message)) continue
    const parsed = parseHermesStoredRowId(message.id)
    const rowId = parsed ?? (lastRowId + 1)
    lastRowId = Math.max(lastRowId, rowId)
    const trimmed = message.text.trim()
    const preview = trimmed || (message.media?.length || message.attachments?.length ? t('（图片或附件）') : t('（空消息）'))
    const prev = previous[matched]
    if (
      !prev ||
      prev.rowId !== rowId ||
      prev.messageId !== message.id ||
      prev.preview !== preview ||
      prev.timestamp !== message.createdAt
    ) {
      same = false
      break
    }
    matched += 1
  }
  if (same && matched === previous.length) return previous
  return buildLocalTimelineEntries(messages)
}

export function resolveTimelineVisibleMessageId(
  messages: readonly ChatMessage[],
  localEntries: readonly TimelineRailEntry[],
  visibleMessageId: string | undefined
): string | undefined {
  if (!visibleMessageId) return undefined
  if (localEntries.length === 0) return visibleMessageId
  for (let i = 0; i < localEntries.length; i += 1) {
    if (localEntries[i]!.messageId === visibleMessageId) return visibleMessageId
  }
  const msgIdx = messages.findIndex((m) => m.id === visibleMessageId)
  if (msgIdx < 0) return visibleMessageId
  const entryIds = new Set<string>()
  for (let i = 0; i < localEntries.length; i += 1) {
    entryIds.add(localEntries[i]!.messageId)
  }
  for (let i = msgIdx; i >= 0; i -= 1) {
    const id = messages[i]!.id
    if (entryIds.has(id)) return id
  }
  return visibleMessageId
}

export function mergeTimelineEntries(
  remote: readonly HermesSessionTimelineEntry[] | undefined,
  local: readonly TimelineRailEntry[]
): TimelineRailEntry[] {
  if (!remote || remote.length === 0) return [...local]
  const localById = new Map<string, TimelineRailEntry>()
  for (const item of local) localById.set(item.messageId, item)

  const merged: TimelineRailEntry[] = []
  const seenIds = new Set<string>()
  let maxRemoteRowId = 0

  for (const entry of remote) {
    const messageId = `hermes_${entry.rowId}`
    if (seenIds.has(messageId)) continue
    seenIds.add(messageId)
    maxRemoteRowId = Math.max(maxRemoteRowId, entry.rowId)
    const localHit = localById.get(messageId)
    const trimmedPreview = entry.preview.trim()
    merged.push({
      rowId: entry.rowId,
      messageId,
      preview: trimmedPreview || localHit?.preview || t('（空消息）'),
      timestamp: entry.timestamp > 0 ? entry.timestamp : (localHit?.timestamp ?? 0)
    })
  }

  for (const item of local) {
    if (seenIds.has(item.messageId)) continue
    const parsed = parseHermesStoredRowId(item.messageId)
    if (parsed !== undefined && parsed <= maxRemoteRowId) continue
    seenIds.add(item.messageId)
    merged.push(item)
  }

  return merged
}

export const HermesTimelineRail = memo(function HermesTimelineRail({
  bot,
  messages,
  localEntries,
  visibleRowId,
  visibleMessageId,
  atBottom,
  hasEarlierHistory = false,
  loadingEarlier = false,
  earlierError,
  onLoadEarlier
}: HermesTimelineRailProps) {
  const t = useT()
  const timelineColorPref = usePrefsStore((s) => s.hermesTimelineColor)
  const [loginVersion, setLoginVersion] = useState<number>(() => hermesLoginVersion(bot.activeAccountId))
  useEffect(() => {
    setLoginVersion(hermesLoginVersion(bot.activeAccountId))
    return onHermesLoginChange((changed) => {
      if (changed(bot.activeAccountId)) {
        setLoginVersion(hermesLoginVersion(bot.activeAccountId))
      }
    })
  }, [bot.activeAccountId])
  const botTone = useMemo(
    () => (timelineColorPref === 'bot' ? getHermesTimelineColor(bot) : undefined),
    [timelineColorPref, bot.avatarColor, bot.hermesFace]
  )

  const canUseRemoteTimeline = Boolean(
    bot.platformId === 'hermes' &&
    bot.hermesFace &&
    !bot.hermesProfileMissing &&
    bot.activeAccountId &&
    bot.activeSessionId &&
    !bot.activeSessionId.startsWith('draft_')
  )
  const sessionKey = `${bot.id}:${bot.activeAccountId}:${bot.activeSessionId ?? ''}:${loginVersion}`

  const [remoteState, setRemoteState] = useState<{ key: string; entries: HermesSessionTimelineEntry[] } | null>(() => {
    if (!canUseRemoteTimeline || !hasEarlierHistory || !bot.activeSessionId) return null
    const snap = readTimelineSnapshot(bot.activeAccountId, bot.activeSessionId)
    return snap?.entries.length ? { key: sessionKey, entries: snap.entries } : null
  })
  const [evictionTick, setEvictionTick] = useState(0)

  const localItems = useMemo(
    () => localEntries ?? buildLocalTimelineEntries(messages ?? []),
    [localEntries, messages]
  )
  const remoteEntries = remoteState?.key === sessionKey ? remoteState.entries : undefined
  const items = useMemo(
    () => mergeTimelineEntries(remoteEntries, localItems),
    [remoteEntries, localItems]
  )
  const loadedMessageIds = useMemo(
    () => new Set(localItems.map((item) => item.messageId)),
    [localItems]
  )

  const currentIndex = useMemo(() => {
    if (items.length === 0) return -1
    if (atBottom) return items.length - 1
    if (visibleMessageId) {
      const directIdx = items.findIndex((item) => item.messageId === visibleMessageId)
      if (directIdx >= 0) return directIdx
      if (messages?.length) {
        const msgIdx = messages.findIndex((m) => m.id === visibleMessageId)
        if (msgIdx >= 0) {
          const byId = new Map<string, number>()
          for (let i = 0; i < items.length; i += 1) {
            byId.set(items[i]!.messageId, i)
          }
          for (let i = msgIdx; i >= 0; i -= 1) {
            const hit = byId.get(messages[i]!.id)
            if (hit !== undefined) return hit
          }
        }
      }
    }
    return resolveCurrentTimelineIndex(items, visibleRowId, false)
  }, [items, atBottom, visibleMessageId, visibleRowId, messages])

  const [windowSize, setWindowSize] = useState<number>(TIMELINE_DEFAULT_WINDOW_SIZE)
  const [windowStart, setWindowStart] = useState<number>(() =>
    computeTimelineWindow(items.length, TIMELINE_DEFAULT_WINDOW_SIZE, currentIndex, undefined, atBottom).start
  )
  const [resizeTick, setResizeTick] = useState(0)
  const [hovered, setHovered] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [focused, setFocused] = useState(false)
  const [keyboardPreviewOpen, setKeyboardPreviewOpen] = useState(false)
  const [edgeHover, setEdgeHover] = useState<'up' | 'down' | null>(null)
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  const [dragAnchorY, setDragAnchorY] = useState<number | null>(null)

  const outerRef = useRef<HTMLDivElement>(null)
  const navRef = useRef<HTMLElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const upBtnRef = useRef<HTMLButtonElement>(null)
  const downBtnRef = useRef<HTMLButtonElement>(null)
  const activeSessionKeyRef = useRef(sessionKey)
  activeSessionKeyRef.current = sessionKey

  // Clear remoteState immediately on timeline cache eviction (e.g. after rewind/delete)
  // and trigger a fresh fetch if the session still has unloaded earlier history.
  useEffect(() => {
    if (!canUseRemoteTimeline || !bot.activeSessionId) return
    const accountId = bot.activeAccountId
    const sessionId = bot.activeSessionId
    return onTimelineEvicted((evictedAccountId, evictedSessionId) => {
      if (
        evictedAccountId !== undefined &&
        (evictedAccountId !== accountId || (evictedSessionId !== undefined && evictedSessionId !== sessionId))
      ) {
        return
      }
      setRemoteState((prev) => (prev ? null : prev))
      setEvictionTick((n) => n + 1)
    })
  }, [canUseRemoteTimeline, bot.activeAccountId, bot.activeSessionId])

  // Fetch full remote timeline only for long sessions that still have unloaded earlier history
  // (or reuse an existing cached snapshot) so fully loaded chats incur zero extra RPC.
  useEffect(() => {
    if (!canUseRemoteTimeline || !bot.activeSessionId || isTimelineUnsupported(bot.activeAccountId)) {
      setRemoteState((prev) => (prev ? null : prev))
      return
    }
    const accountId = bot.activeAccountId
    const sessionId = bot.activeSessionId
    if (!hasEarlierHistory) {
      const activeAround = useBotStore.getState().hermesAroundViews?.[bot.id]
      const inAroundForSession = Boolean(
        activeAround &&
        activeAround.accountId === accountId &&
        activeAround.sessionId === sessionId
      )
      if (!inAroundForSession) {
        setRemoteState((prev) => (prev ? null : prev))
        return
      }
      const snap = readTimelineSnapshot(accountId, sessionId)
      if (snap) {
        setRemoteState({ key: sessionKey, entries: snap.entries })
      } else {
        setRemoteState((prev) => (prev ? null : prev))
      }
      return
    }
    const snap = readTimelineSnapshot(accountId, sessionId)
    if (snap) {
      setRemoteState({ key: sessionKey, entries: snap.entries })
      return
    }
    let cancelled = false
    void fetchSessionTimelineSnapshot(accountId, sessionId).then((fetched) => {
      if (cancelled || activeSessionKeyRef.current !== sessionKey || hermesLoginVersion(accountId) !== loginVersion) {
        return
      }
      if (fetched) {
        setRemoteState({ key: sessionKey, entries: fetched.entries })
      }
    })
    return () => {
      cancelled = true
    }
  }, [canUseRemoteTimeline, hasEarlierHistory, bot.id, bot.activeAccountId, bot.activeSessionId, sessionKey, loginVersion, evictionTick])

  const lastOuterHeightRef = useRef(0)
  const manualWindowRef = useRef(false)
  const prevFirstItemRef = useRef<string | undefined>(items[0]?.messageId)
  const prevItemsLengthRef = useRef(items.length)
  const prevFollowKeyRef = useRef<string>(`${currentIndex}:${atBottom ? 1 : 0}`)
  const draggingRef = useRef(false)
  const activePointerIdRef = useRef<number | null>(null)
  const pointerDownClientYRef = useRef<number | null>(null)
  const pointerDownIndexRef = useRef<number | null>(null)
  const pointerDraggedRef = useRef(false)
  const previewIndexRef = useRef<number | null>(previewIndex)
  previewIndexRef.current = previewIndex
  const focusedRef = useRef(false)
  focusedRef.current = focused
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearLeaveTimer = useCallback(() => {
    if (leaveTimerRef.current !== null) {
      clearTimeout(leaveTimerRef.current)
      leaveTimerRef.current = null
    }
  }, [])

  // Cleanup hide timer on unmount.
  useEffect(() => clearLeaveTimer, [clearLeaveTimer])

  // Reset transient state & window tracking when switching bot or session.
  useEffect(() => {
    clearLeaveTimer()
    manualWindowRef.current = false
    draggingRef.current = false
    activePointerIdRef.current = null
    pointerDownClientYRef.current = null
    pointerDownIndexRef.current = null
    pointerDraggedRef.current = false
    setHovered(false)
    setDragging(false)
    setKeyboardPreviewOpen(false)
    setEdgeHover(null)
    setPreviewIndex(null)
    setDragAnchorY(null)
    setWindowStart(computeTimelineWindow(items.length, windowSize, currentIndex, undefined, atBottom).start)
    prevFirstItemRef.current = items[0]?.messageId
    prevItemsLengthRef.current = items.length
    prevFollowKeyRef.current = `${currentIndex}:${atBottom ? 1 : 0}`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey, clearLeaveTimer])

  const hasItems = items.length > 0

  // Adapt window capacity to available height via ResizeObserver (zero layout reads during streaming).
  useEffect(() => {
    if (!hasItems) return
    const outer = outerRef.current
    if (!outer) return
    const syncHeight = () => {
      const rect = outer.getBoundingClientRect?.()
      if (rect && rect.height > 0) {
        const nextSize = clampTimelineWindowSize(rect.height)
        setWindowSize((prev) => (prev === nextSize ? prev : nextSize))
        if (Math.abs(rect.height - lastOuterHeightRef.current) > 0.5) {
          lastOuterHeightRef.current = rect.height
          setResizeTick((n) => n + 1)
        }
      }
    }
    syncHeight()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(syncHeight)
    observer.observe(outer)
    return () => observer.disconnect()
  }, [hasItems])

  // Keep the 1:1 sliding window synced with chat scroll, prepended earlier batches, and window size changes.
  const firstItemId = items[0]?.messageId
  useEffect(() => {
    const prevFirst = prevFirstItemRef.current
    const prevLen = prevItemsLengthRef.current
    const followKey = `${currentIndex}:${atBottom ? 1 : 0}`
    const followChanged = followKey !== prevFollowKeyRef.current
    const prependedCount = prevFirst && firstItemId && firstItemId !== prevFirst && items.length > prevLen
      ? items.length - prevLen
      : 0

    prevFirstItemRef.current = firstItemId
    prevItemsLengthRef.current = items.length
    prevFollowKeyRef.current = followKey

    const maxStart = Math.max(0, items.length - windowSize)

    if (prependedCount > 0 && manualWindowRef.current) {
      // Keep windowStart at 0 when loading earlier from the top so newly loaded dots appear immediately.
      setWindowStart((prev) => (prev === 0 ? 0 : Math.max(0, Math.min(maxStart, prev + prependedCount))))
      return
    }

    if (followChanged) {
      manualWindowRef.current = false
    }

    if (manualWindowRef.current) {
      setWindowStart((prev) => Math.max(0, Math.min(maxStart, prev)))
      return
    }

    setWindowStart((prev) => computeTimelineWindow(items.length, windowSize, currentIndex, prev, atBottom).start)
  }, [items.length, firstItemId, windowSize, currentIndex, atBottom])

  const maxStart = Math.max(0, items.length - windowSize)
  const effectiveStart = Math.max(0, Math.min(maxStart, windowStart))
  const effectiveEnd = Math.min(items.length, effectiveStart + windowSize)
  const visibleCount = Math.max(0, effectiveEnd - effectiveStart)

  const visibleIndices = useMemo(() => {
    const indices: number[] = []
    for (let i = effectiveStart; i < effectiveEnd; i += 1) {
      indices.push(i)
    }
    return indices
  }, [effectiveStart, effectiveEnd])

  const showUpButton = effectiveStart > 0 || Boolean(hasEarlierHistory && onLoadEarlier)
  const showDownButton = effectiveEnd < items.length

  const clampedPreviewIndex = previewIndex !== null && items.length > 0
    ? Math.max(0, Math.min(items.length - 1, previewIndex))
    : null
  const displayIndex = clampedPreviewIndex ?? Math.max(0, currentIndex)
  const previewItem = clampedPreviewIndex !== null ? items[clampedPreviewIndex] : undefined
  const interactive = hovered || dragging || keyboardPreviewOpen
  const showUpPreview = edgeHover === 'up' && showUpButton && !dragging
  const showDownPreview = edgeHover === 'down' && showDownButton && !dragging
  const showItemPreview = !showUpPreview && !showDownPreview && interactive && previewItem !== undefined
  const showPreview = showUpPreview || showDownPreview || showItemPreview

  const activeSlotPos = showItemPreview && clampedPreviewIndex !== null &&
    clampedPreviewIndex >= effectiveStart && clampedPreviewIndex < effectiveEnd
    ? clampedPreviewIndex - effectiveStart
    : -1

  // Refs for native non-passive wheel handler so Chromium/Electron reliably honors preventDefault().
  const wheelStateRef = useRef({
    effectiveStart,
    effectiveEnd,
    maxStart,
    windowSize,
    total: items.length
  })
  wheelStateRef.current = {
    effectiveStart,
    effectiveEnd,
    maxStart,
    windowSize,
    total: items.length
  }

  const applyWheelDelta = useCallback((deltaY: number, preventDefault: () => void) => {
    if (!Number.isFinite(deltaY) || deltaY === 0) return
    const { effectiveStart: start, effectiveEnd: end, maxStart: maxS, windowSize: winSize, total } = wheelStateRef.current
    const canScrollUp = deltaY < 0 && start > 0
    const canScrollDown = deltaY > 0 && end < total
    if (!canScrollUp && !canScrollDown) return

    preventDefault()
    const step = deltaY > 0 ? WHEEL_STEP_ITEMS : -WHEEL_STEP_ITEMS
    const nextStart = Math.max(0, Math.min(maxS, start + step))
    const actualDelta = nextStart - start
    if (actualDelta === 0) return

    manualWindowRef.current = true
    setWindowStart(nextStart)
    if (previewIndexRef.current !== null) {
      const nextPreview = Math.max(
        nextStart,
        Math.min(Math.min(total - 1, nextStart + winSize - 1), previewIndexRef.current + actualDelta)
      )
      previewIndexRef.current = nextPreview
      setPreviewIndex(nextPreview)
    }
  }, [])

  // Attach non-passive wheel listener to navRef so scrolling over the rail shifts the window smoothly without scrolling chat.
  useEffect(() => {
    if (!hasItems) return
    const navEl = navRef.current
    if (!navEl || typeof navEl.addEventListener !== 'function') return
    const onNativeWheel = (event: WheelEvent) => {
      applyWheelDelta(event.deltaY, () => event.preventDefault())
    }
    navEl.addEventListener('wheel', onNativeWheel, { passive: false })
    return () => navEl.removeEventListener('wheel', onNativeWheel)
  }, [hasItems, applyWheelDelta])

  const handleReactWheel = useCallback((event: ReactWheelEvent<HTMLElement>) => {
    if (event.defaultPrevented) return
    applyWheelDelta(event.deltaY, () => event.preventDefault())
  }, [applyWheelDelta])

  const cancelDrag = useCallback(() => {
    if (!draggingRef.current) return
    const pointerId = activePointerIdRef.current
    if (pointerId !== null) {
      try {
        trackRef.current?.releasePointerCapture?.(pointerId)
      } catch {
        // Ignore if capture was already released.
      }
    }
    draggingRef.current = false
    activePointerIdRef.current = null
    pointerDownClientYRef.current = null
    pointerDownIndexRef.current = null
    pointerDraggedRef.current = false
    setDragging(false)
    setHovered(false)
    setKeyboardPreviewOpen(false)
    setEdgeHover(null)
    setPreviewIndex(null)
    setDragAnchorY(null)
  }, [])

  // Allow Escape to cancel an active drag even if the slider did not hold focus.
  useEffect(() => {
    if (!dragging || typeof window === 'undefined') return
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      cancelDrag()
    }
    window.addEventListener('keydown', onWindowKeyDown, true)
    return () => window.removeEventListener('keydown', onWindowKeyDown, true)
  }, [dragging, cancelDrag])

  const resolvePointerTarget = useCallback((
    clientY: number,
    target: EventTarget | null,
    allowDotHit: boolean
  ): { index: number; navLocalY: number } | null => {
    if (visibleCount === 0) return null
    const track = trackRef.current
    const trackRect = track?.getBoundingClientRect?.()
    const navRect = navRef.current?.getBoundingClientRect?.()

    if (allowDotHit && typeof Element !== 'undefined' && target instanceof Element) {
      const dotEl = target.closest?.('[data-timeline-dot]')
      const attr = dotEl?.getAttribute('data-timeline-dot')
      if (attr !== null && attr !== undefined) {
        const parsed = Number(attr)
        if (Number.isInteger(parsed) && parsed >= effectiveStart && parsed < effectiveEnd) {
          const dotRect = dotEl?.getBoundingClientRect?.()
          const navLocalY = dotRect && navRect
            ? (dotRect.top + dotRect.height / 2) - navRect.top
            : (trackRect && navRect ? Math.max(0, Math.min(navRect.height, clientY - navRect.top)) : 0)
          return { index: parsed, navLocalY }
        }
      }
    }

    if (!trackRect || trackRect.height <= 0) {
      return { index: previewIndexRef.current ?? Math.max(effectiveStart, Math.min(effectiveEnd - 1, currentIndex)), navLocalY: 0 }
    }

    const trackLocalY = Math.max(0, Math.min(trackRect.height, clientY - trackRect.top))
    const usableHeight = Math.max(1, trackRect.height - TRACK_RATIO_INSET_PX * 2)
    const ratio = (trackLocalY - TRACK_RATIO_INSET_PX) / usableHeight
    const slotOffset = resolveTimelineIndexFromRatio(ratio, visibleCount)
    const index = effectiveStart + slotOffset
    const navLocalY = navRect
      ? Math.max(0, Math.min(navRect.height, clientY - navRect.top))
      : trackLocalY
    return { index, navLocalY }
  }, [visibleCount, effectiveStart, effectiveEnd, currentIndex])

  // Position the single floating preview card before paint ONLY while visible (zero reads at rest).
  useLayoutEffect(() => {
    if (!showPreview) return
    const previewEl = previewRef.current
    if (!previewEl) return
    const navRect = navRef.current?.getBoundingClientRect?.()
    const outerRect = outerRef.current?.getBoundingClientRect?.()
    const trackRect = trackRef.current?.getBoundingClientRect?.()
    const railHeight = navRect?.height || trackRect?.height || 0
    const cardHeight = previewEl.offsetHeight || FALLBACK_PREVIEW_CARD_HEIGHT_PX

    let anchorY = dragAnchorY
    if (showUpPreview) {
      const btnRect = upBtnRef.current?.getBoundingClientRect?.()
      anchorY = btnRect && navRect ? (btnRect.top + btnRect.height / 2) - navRect.top : 7
    } else if (showDownPreview) {
      const btnRect = downBtnRef.current?.getBoundingClientRect?.()
      anchorY = btnRect && navRect ? (btnRect.top + btnRect.height / 2) - navRect.top : Math.max(0, railHeight - 7)
    } else if (!dragging && activeSlotPos >= 0 && navRect) {
      const targetEntryIdx = effectiveStart + activeSlotPos
      const dotEl = trackRef.current?.querySelector?.<HTMLElement>(`[data-timeline-dot="${targetEntryIdx}"]`)
      const dotRect = dotEl?.getBoundingClientRect?.()
      if (dotRect && dotRect.height > 0) {
        anchorY = (dotRect.top + dotRect.height / 2) - navRect.top
      }
    }

    if (anchorY === null) {
      const trackOffsetInNav = trackRect && navRect ? trackRect.top - navRect.top : 0
      const trackHeight = trackRect?.height || railHeight
      if (trackHeight > 0 && visibleCount > 0) {
        const slotIdx = Math.max(0, Math.min(visibleCount - 1, displayIndex - effectiveStart))
        anchorY = visibleCount > 1
          ? trackOffsetInNav + TRACK_RATIO_INSET_PX + (slotIdx / (visibleCount - 1)) * Math.max(1, trackHeight - TRACK_RATIO_INSET_PX * 2)
          : trackOffsetInNav + trackHeight / 2
      } else {
        anchorY = 0
      }
    }

    let cardTop = 0
    if (outerRect && navRect && outerRect.height > 0) {
      const minTop = (outerRect.top + 4) - navRect.top
      const maxTop = Math.max(minTop, (outerRect.bottom - cardHeight - 4) - navRect.top)
      cardTop = Math.max(minTop, Math.min(anchorY - cardHeight / 2, maxTop))
    } else if (railHeight > 0) {
      cardTop = Math.max(4, Math.min(anchorY - cardHeight / 2, Math.max(4, railHeight - cardHeight - 4)))
    }

    if (previewEl.style) {
      previewEl.style.transform = `translateY(${Math.round(cardTop)}px)`
    }
  }, [
    showPreview,
    showUpPreview,
    showDownPreview,
    dragAnchorY,
    dragging,
    activeSlotPos,
    effectiveStart,
    visibleCount,
    displayIndex,
    previewItem?.messageId,
    previewItem?.preview,
    loadingEarlier,
    earlierError,
    resizeTick
  ])

  const jumpSequence = useRef(0)
  useLayoutEffect(() => () => { jumpSequence.current += 1 }, [sessionKey])
  const jumpToItem = useCallback((entry: TimelineRailEntry, smooth = true) => {
    const sequence = ++jumpSequence.current
    const store = useBotStore.getState()
    const existsInMainMessages = (store.messages[bot.id] ?? []).some((m) => m.id === entry.messageId)
    if (existsInMainMessages) {
      if (store.hermesAroundViews?.[bot.id]) {
        store.clearHermesAroundView?.(bot.id)
      }
      focusTimelineMessage(bot.id, entry.messageId, smooth)
      return
    }
    // During a new around request the store still displays the previous rows.
    // Reissue for the latest click so it replaces the in-flight request token.
    if (loadedMessageIds.has(entry.messageId) && !store.hermesAroundViews?.[bot.id]?.loading) {
      focusTimelineMessage(bot.id, entry.messageId, smooth)
      return
    }
    const storedRowId = parseHermesStoredRowId(entry.messageId)
    if (storedRowId !== undefined) {
      const capturedSessionKey = sessionKey
      const capturedAccountId = bot.activeAccountId
      const capturedLogin = loginVersion
      void jumpToTimelineEntry(
        bot.id,
        storedRowId,
        () => sequence === jumpSequence.current && activeSessionKeyRef.current === capturedSessionKey &&
          hermesLoginVersion(capturedAccountId) === capturedLogin,
        smooth
      )
      return
    }
    focusTimelineMessage(bot.id, entry.messageId, smooth)
  }, [bot.id, bot.activeAccountId, loadedMessageIds, sessionKey, loginVersion])

  const handleUpClick = useCallback(() => {
    if (effectiveStart > 0) {
      const step = Math.max(4, Math.floor(windowSize / 2))
      manualWindowRef.current = true
      setWindowStart(Math.max(0, effectiveStart - step))
      return
    }
    if (hasEarlierHistory && !loadingEarlier && onLoadEarlier) {
      manualWindowRef.current = true
      setWindowStart(0)
      void onLoadEarlier()
    }
  }, [effectiveStart, windowSize, hasEarlierHistory, loadingEarlier, onLoadEarlier])

  const handleDownClick = useCallback(() => {
    if (effectiveEnd >= items.length) return
    const step = Math.max(4, Math.floor(windowSize / 2))
    const nextStart = Math.min(maxStart, effectiveStart + step)
    manualWindowRef.current = nextStart < maxStart
    setWindowStart(nextStart)
  }, [effectiveEnd, items.length, windowSize, maxStart, effectiveStart])

  const handleDotEnter = useCallback((entryIndex: number) => {
    if (draggingRef.current) return
    clearLeaveTimer()
    setEdgeHover(null)
    setHovered(true)
    previewIndexRef.current = entryIndex
    setPreviewIndex(entryIndex)
    setDragAnchorY(null)
  }, [clearLeaveTimer])

  const handleTrackPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (draggingRef.current) {
      if (activePointerIdRef.current !== null && event.pointerId !== undefined && event.pointerId !== activePointerIdRef.current) {
        return
      }
      if (
        !pointerDraggedRef.current &&
        pointerDownClientYRef.current !== null &&
        Math.abs(event.clientY - pointerDownClientYRef.current) >= DRAG_THRESHOLD_PX
      ) {
        pointerDraggedRef.current = true
      }
      if (!pointerDraggedRef.current) return
      clearLeaveTimer()
      const hit = resolvePointerTarget(event.clientY, event.target, false)
      if (hit) {
        previewIndexRef.current = hit.index
        setPreviewIndex(hit.index)
        setDragAnchorY(hit.navLocalY)
      }
      return
    }
    clearLeaveTimer()
    setEdgeHover(null)
    setHovered(true)
    const hit = resolvePointerTarget(event.clientY, event.target, true)
    if (hit) {
      previewIndexRef.current = hit.index
      setPreviewIndex(hit.index)
      setDragAnchorY(hit.navLocalY)
    }
  }, [clearLeaveTimer, resolvePointerTarget])

  const handleTrackPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.isPrimary === false) return
    event.preventDefault()
    clearLeaveTimer()
    setEdgeHover(null)
    setHovered(true)
    draggingRef.current = true
    activePointerIdRef.current = event.pointerId
    pointerDownClientYRef.current = event.clientY
    pointerDraggedRef.current = false
    setDragging(true)
    try {
      event.currentTarget?.setPointerCapture?.(event.pointerId)
    } catch {
      // Ignore synthetic events where pointer capture is unavailable.
    }
    const hit = resolvePointerTarget(event.clientY, event.target, true)
    if (hit) {
      pointerDownIndexRef.current = hit.index
      previewIndexRef.current = hit.index
      setPreviewIndex(hit.index)
      setDragAnchorY(hit.navLocalY)
    } else {
      pointerDownIndexRef.current = previewIndexRef.current
    }
  }, [clearLeaveTimer, resolvePointerTarget])

  const handleTrackPointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return
    if (activePointerIdRef.current !== null && event.pointerId !== undefined && event.pointerId !== activePointerIdRef.current) {
      return
    }
    try {
      event.currentTarget?.releasePointerCapture?.(event.pointerId)
    } catch {
      // Ignore if pointer capture was not active.
    }
    const movedPastThreshold =
      pointerDraggedRef.current ||
      (pointerDownClientYRef.current !== null && Math.abs(event.clientY - pointerDownClientYRef.current) >= DRAG_THRESHOLD_PX)
    const downIndex = pointerDownIndexRef.current

    draggingRef.current = false
    activePointerIdRef.current = null
    pointerDownClientYRef.current = null
    pointerDownIndexRef.current = null
    pointerDraggedRef.current = false
    setDragging(false)

    let targetIdx: number
    if (movedPastThreshold) {
      const hit = resolvePointerTarget(event.clientY, event.target, false)
      targetIdx = hit ? hit.index : (previewIndexRef.current ?? currentIndex)
      if (hit) {
        previewIndexRef.current = hit.index
        setPreviewIndex(hit.index)
        setDragAnchorY(hit.navLocalY)
      }
    } else {
      targetIdx = downIndex ?? previewIndexRef.current ?? currentIndex
      if (targetIdx >= 0) {
        previewIndexRef.current = targetIdx
        setPreviewIndex(targetIdx)
      }
    }

    const targetEntry = targetIdx >= 0 ? items[targetIdx] : undefined
    if (targetEntry) {
      jumpToItem(targetEntry, !movedPastThreshold)
    }

    const rect = trackRef.current?.getBoundingClientRect?.()
    if (rect && rect.width > 0 && rect.height > 0) {
      const inside =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      if (!inside) {
        clearLeaveTimer()
        leaveTimerRef.current = setTimeout(() => {
          leaveTimerRef.current = null
          setHovered(false)
          if (!focusedRef.current) {
            setPreviewIndex(null)
            setDragAnchorY(null)
          }
        }, TIMELINE_LEAVE_HIDE_MS)
      }
    }
  }, [resolvePointerTarget, currentIndex, items, jumpToItem, clearLeaveTimer])

  const handleTrackPointerCancel = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== null && event.pointerId !== undefined && event.pointerId !== activePointerIdRef.current) {
      return
    }
    cancelDrag()
  }, [cancelDrag])

  const handleNavPointerLeave = useCallback(() => {
    if (draggingRef.current) return
    clearLeaveTimer()
    leaveTimerRef.current = setTimeout(() => {
      leaveTimerRef.current = null
      setHovered(false)
      setEdgeHover(null)
      if (!focusedRef.current) {
        setPreviewIndex(null)
        setDragAnchorY(null)
      }
    }, TIMELINE_LEAVE_HIDE_MS)
  }, [clearLeaveTimer])

  const handleTrackFocus = useCallback(() => {
    clearLeaveTimer()
    focusedRef.current = true
    setFocused(true)
    setEdgeHover(null)
    setKeyboardPreviewOpen(true)
    const idx = previewIndexRef.current ?? Math.max(0, currentIndex)
    previewIndexRef.current = idx
    setPreviewIndex(idx)
    setDragAnchorY(null)
  }, [clearLeaveTimer, currentIndex])

  const handleTrackBlur = useCallback(() => {
    focusedRef.current = false
    setFocused(false)
    setKeyboardPreviewOpen(false)
    if (!hovered && !draggingRef.current) {
      setPreviewIndex(null)
      setDragAnchorY(null)
    }
  }, [hovered])

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const composing =
      event.nativeEvent?.isComposing ||
      (event as unknown as { isComposing?: boolean }).isComposing ||
      event.keyCode === 229

    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (draggingRef.current) {
        cancelDrag()
      } else {
        setHovered(false)
        setEdgeHover(null)
        setKeyboardPreviewOpen(false)
        setPreviewIndex(null)
        setDragAnchorY(null)
      }
      return
    }

    if (composing) return

    const baseIndex = previewIndexRef.current ?? currentIndex
    const nextIdx = nextTimelineActiveIndex(event.key, baseIndex, items.length)
    if (nextIdx !== undefined) {
      event.preventDefault()
      setEdgeHover(null)
      previewIndexRef.current = nextIdx
      setPreviewIndex(nextIdx)
      setKeyboardPreviewOpen(true)
      setDragAnchorY(null)
      if (nextIdx < effectiveStart) {
        manualWindowRef.current = true
        setWindowStart(nextIdx)
      } else if (nextIdx >= effectiveEnd) {
        manualWindowRef.current = true
        setWindowStart(Math.max(0, Math.min(maxStart, nextIdx - windowSize + 1)))
      }
      return
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const targetIdx = previewIndexRef.current ?? currentIndex
      const targetEntry = targetIdx >= 0 ? items[targetIdx] : undefined
      if (targetEntry) {
        jumpToItem(targetEntry)
      }
    }
  }, [cancelDrag, currentIndex, items, effectiveStart, effectiveEnd, maxStart, windowSize, jumpToItem])

  if (items.length === 0) return null

  const activePreviewText = items[displayIndex]?.preview ?? t('（空消息）')

  return (
    <div
      ref={outerRef}
      data-timeline-container=""
      style={botTone ? ({ '--timeline-tone': botTone } as CSSProperties) : undefined}
      className="pointer-events-none absolute inset-x-0 top-[68px] bottom-12 z-20 flex items-center justify-end pr-2 @container"
    >
      <nav
        ref={navRef}
        aria-label={t('会话时间线')}
        data-timeline-rail=""
        onPointerLeave={handleNavPointerLeave}
        onWheel={handleReactWheel}
        className="pointer-events-auto relative flex max-h-full flex-col items-end"
      >
        {showPreview && (
          <div
            ref={previewRef}
            data-timeline-preview=""
            className="pointer-events-none absolute right-[calc(100%+8px)] top-0 z-30 w-[252px] max-w-[min(252px,calc(100cqw-44px))] rounded-xl border-[0.5px] border-ink/10 bg-surface/95 px-3 py-2 shadow-pop backdrop-blur-xl"
          >
            {showUpPreview ? (
              effectiveStart > 0 ? (
                <div className="flex flex-col gap-1">
                  <p className="text-[13px] leading-[18px] font-medium text-ink">
                    {t('查看更早消息')}
                  </p>
                  <p className="text-[11px] leading-4 text-ink-muted tabular-nums">
                    {t('上方还有 {count} 条', { count: effectiveStart })}
                  </p>
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  <p className="text-[13px] leading-[18px] font-medium text-ink">
                    {loadingEarlier ? t('正在加载更早消息…') : t('加载更早消息')}
                  </p>
                  {earlierError ? (
                    <p role="alert" className="text-[11px] leading-4 text-status-error">
                      {t(earlierError)}
                    </p>
                  ) : (
                    <p className="text-[11px] leading-4 text-ink-muted tabular-nums">
                      {t('已加载 {count} 条', { count: items.length })}
                    </p>
                  )}
                </div>
              )
            ) : showDownPreview ? (
              <div className="flex flex-col gap-1">
                <p className="text-[13px] leading-[18px] font-medium text-ink">
                  {t('查看更新消息')}
                </p>
                <p className="text-[11px] leading-4 text-ink-muted tabular-nums">
                  {t('下方还有 {count} 条', { count: items.length - effectiveEnd })}
                </p>
              </div>
            ) : previewItem && clampedPreviewIndex !== null ? (
              <>
                <p className="line-clamp-2 text-[13px] leading-[18px] font-medium text-ink [overflow-wrap:anywhere]">
                  {previewItem.preview}
                </p>
                <div className="mt-1.5 flex items-center justify-between gap-3 text-[11px] leading-4 text-ink-muted tabular-nums">
                  <span>{clampedPreviewIndex + 1} / {items.length}</span>
                  <span>{formatTimelineTimeZh(previewItem.timestamp)}</span>
                </div>
              </>
            ) : null}
          </div>
        )}

        {showUpButton && (
          <button
            ref={upBtnRef}
            type="button"
            data-timeline-window-up=""
            aria-label={effectiveStart > 0 ? t('查看更早消息（上方还有 {count} 条）', { count: effectiveStart }) : (loadingEarlier ? t('正在加载更早消息') : t('加载更早消息'))}
            disabled={effectiveStart === 0 && loadingEarlier}
            onPointerEnter={() => {
              if (draggingRef.current) return
              clearLeaveTimer()
              setHovered(true)
              setEdgeHover('up')
              setDragAnchorY(null)
            }}
            onClick={handleUpClick}
            className="no-drag flex h-[14px] w-7 shrink-0 cursor-pointer items-center justify-end pr-1 text-ink/35 transition-colors hover:text-ink focus-visible:text-ink disabled:cursor-default disabled:opacity-60"
          >
            <span className="flex w-[5px] items-center justify-center overflow-visible">
              {effectiveStart === 0 && loadingEarlier
                ? <Loader2 className="size-3 shrink-0 motion-safe:animate-spin" aria-hidden />
                : <ChevronUp className="size-3 shrink-0" aria-hidden />}
            </span>
          </button>
        )}

        <div
          ref={trackRef}
          role="slider"
          aria-label={t('会话时间线')}
          aria-orientation="vertical"
          aria-valuemin={1}
          aria-valuemax={items.length}
          aria-valuenow={displayIndex + 1}
          aria-valuetext={t('第 {current} / {total} 条：{preview}', { current: displayIndex + 1, total: items.length, preview: activePreviewText })}
          tabIndex={0}
          data-timeline-track=""
          data-dragging={dragging ? 'true' : undefined}
          onPointerMove={handleTrackPointerMove}
          onPointerDown={handleTrackPointerDown}
          onPointerUp={handleTrackPointerUp}
          onPointerCancel={handleTrackPointerCancel}
          onFocus={handleTrackFocus}
          onBlur={handleTrackBlur}
          onKeyDown={handleKeyDown}
          className="no-drag relative flex max-h-full flex-col items-end justify-center py-1 outline-none select-none touch-none focus-visible:rounded-md focus-visible:ring-1 focus-visible:ring-ink/25"
        >
          {visibleIndices.map((entryIndex, slotPos) => {
            const entry = items[entryIndex]!
            const isCurrent = entryIndex === currentIndex
            const isActive = slotPos === activeSlotPos
            const isNeighbor = activeSlotPos >= 0 && Math.abs(slotPos - activeSlotPos) === 1
            const dotStyle: CSSProperties | undefined = botTone
              ? {
                  backgroundColor: isCurrent
                    ? 'var(--timeline-tone)'
                    : isActive
                      ? 'color-mix(in srgb, var(--timeline-tone) 78%, transparent)'
                      : isNeighbor
                        ? 'color-mix(in srgb, var(--timeline-tone) 48%, transparent)'
                        : 'color-mix(in srgb, var(--timeline-tone) 26%, transparent)'
                }
              : undefined
            return (
              <div
                key={entry.messageId}
                data-timeline-dot={entryIndex}
                data-current={isCurrent ? 'true' : undefined}
                data-active={isActive ? 'true' : undefined}
                onPointerEnter={() => handleDotEnter(entryIndex)}
                className="flex h-[12px] w-7 shrink-0 cursor-pointer items-center justify-end pr-1"
              >
                <span
                  aria-hidden="true"
                  style={dotStyle}
                  className={cn(
                    'block h-[5px] rounded-full transition-[width,background-color,opacity] duration-[220ms] [transition-timing-function:var(--ease-spring-tap)] motion-reduce:transition-none',
                    isActive ? 'w-[18px]' : isNeighbor ? 'w-[9px]' : 'w-[5px]',
                    !botTone && (
                      isCurrent
                        ? 'bg-ink'
                        : isActive
                          ? 'bg-ink/80'
                          : isNeighbor
                            ? 'bg-ink/42'
                            : 'bg-ink/22'
                    )
                  )}
                />
              </div>
            )
          })}
        </div>

        {showDownButton && (
          <button
            ref={downBtnRef}
            type="button"
            data-timeline-window-down=""
            aria-label={t('查看更新消息（下方还有 {count} 条）', { count: items.length - effectiveEnd })}
            onPointerEnter={() => {
              if (draggingRef.current) return
              clearLeaveTimer()
              setHovered(true)
              setEdgeHover('down')
              setDragAnchorY(null)
            }}
            onClick={handleDownClick}
            className="no-drag flex h-[14px] w-7 shrink-0 cursor-pointer items-center justify-end pr-1 text-ink/35 transition-colors hover:text-ink focus-visible:text-ink"
          >
            <span className="flex w-[5px] items-center justify-center overflow-visible">
              <ChevronDown className="size-3 shrink-0" aria-hidden />
            </span>
          </button>
        )}
      </nav>
    </div>
  )
})
