import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowDown, Check, CheckCircle2, ChevronDown, ChevronUp, Circle, ListTodo, Loader2 } from 'lucide-react'
import { parseHermesStoredRowId } from '@shared/hermesChatVisibility'
import { resolveHermesSystemNotice } from '@shared/hermesSystemNotices'
import type { HermesTodoItem } from '@shared/ipc'
import { PANE_RESIZE_EVENT } from '@/components/layout/AppShell'
import { cn } from '@/lib/cn'
import { formatClock, formatDayLabel, isSameDay } from '@/lib/format'
import { canSendFromAccount, findPeerBotInGateway, isBotForeground } from '@/lib/selectors'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { HermesChatApprovals } from './HermesChatApprovals'
import {
  HermesTimelineRail,
  resolveTimelineVisibleMessageId,
  selectStableLocalTimelineEntries,
  type TimelineRailEntry
} from './HermesTimelineRail'
import { getHermesBubbleStyle } from '@/components/settings/HermesBubblePreferences'
import { RelayRoundCard } from './RelayRoundCard'
import { MessageBubble } from './MessageBubble'
import { SystemNoticeRow } from './SystemNoticeRow'
import { SelectionSideChatPopover } from './SelectionSideChatPopover'
import { ChatDownloadMessage, ChatDownloadsProvider } from './chatDownloads'
import { HERMES_COMPACTING_LABEL, chatSearchOffsets, hermesActivityLabel, isHermesChatMessage, latestHermesTurn } from './hermesChatPresentation'
import { hermesRewindRow, isHermesRegenerationReply } from '@/store/hermesRewind'
import { pendingRelayRound } from '@/store/hermesRelayWork'
import { TypingIndicator } from './TypingIndicator'
import { useHermesSpeech } from './useHermesSpeech'
import { chatRowKey, useChatWindow } from './useChatWindow'
import { animateTimelineJump, transcriptTargetTop } from './timelineScroll'
import { useHermesSessionDetails } from '@/store/hermesSessionDetails'
import { useHermesApprovalNotices } from '@/store/hermesApprovalNotices'
import { clarifyRecordScope, useHermesClarifyRecords, type HermesClarifyRecord } from '@/store/hermesClarifyRecords'
import { ClarifyRecords } from './ClarifyRecord'
import { composerScope } from './composerDrafts'
import { hermesStatusSessionId, isHermesSessionCompressing, useHermesSessionActivity, type PresentedGatewayTurn } from '@/store/hermesSessionActivity'
import { hermesConversationScope, hermesModelTargetKey, usePrefsStore } from '@/store/prefsStore'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'
import { INTERRUPTED_QUEUE_TEXT } from '@/store/delivery'
import { plural, t, useT } from '@/lib/i18n'

interface MessageListProps {
  bot: Bot
  messages: ChatMessage[]
  accounts: BotAccount[]
  typing: boolean
  gatewayTurn?: PresentedGatewayTurn
  restoreWaiting: boolean
  onRetry?: (messageId: string, fallback?: 'current-settings') => void
}

// Mount the recent exchanges first. Older rows are prepended when the reader approaches them.
const INITIAL_WINDOW_SIZE = 24
const WINDOW_SIZE = 80
/** Messages closer than this (same sender & account) render as one run. */
const RUN_GAP_MS = 5 * 60 * 1000
/** Auto-scroll only if the reader is already near the bottom. */
const STICKY_THRESHOLD_PX = 120

/** Unseen bot ids whose rows are not yet fully inside the viewport. */
export function remainingUnseenIds(
  unseenIds: readonly string[],
  rows: readonly { id: string; top: number; bottom: number }[],
  viewportTop: number,
  viewportBottom: number
): string[] {
  if (!unseenIds.length) return []
  const visible = new Set(
    rows
      .filter(row => (row.top >= viewportTop && row.bottom <= viewportBottom) ||
        (row.top <= viewportTop && row.bottom >= viewportBottom))
      .map(row => row.id)
  )
  return unseenIds.filter(id => !visible.has(id))
}

/** Pick the message row at the viewport's 50% center baseline. */
export function pickVisibleTimelineMessageId(
  rows: readonly { id: string; top: number; bottom: number }[],
  viewportTop: number,
  viewportHeight: number
): string | undefined {
  if (rows.length === 0) return undefined
  const baselineY = viewportTop + viewportHeight * 0.5
  let chosenId: string | undefined
  for (const row of rows) {
    if (row.top <= baselineY) {
      chosenId = row.id
      if (row.bottom > baselineY) return chosenId
    } else {
      if (!chosenId) chosenId = row.id
      break
    }
  }
  return chosenId
}

const EMPTY_CLARIFY_GROUPS: Readonly<{
  anchoredClarifyRecords: ReadonlyMap<string, readonly HermesClarifyRecord[]>
  trailingClarifyRecords: readonly HermesClarifyRecord[]
}> = Object.freeze({
  anchoredClarifyRecords: new Map<string, readonly HermesClarifyRecord[]>(),
  trailingClarifyRecords: Object.freeze([])
})

const FOCUS_MESSAGE_EVENT = 'hermes-bot:focus-message'
interface MessageFocus {
  scope?: string
  botId: string
  messageId: string
  matchText?: string
  smooth: boolean
}
let pendingMessageFocus: MessageFocus | undefined

export function focusChatMessage(botId: string, messageId: string, matchText?: string, scope?: string, smooth = !matchText): void {
  // Selecting a different bot or closing its web session can mount the list after this event.
  pendingMessageFocus = { botId, messageId, matchText, scope, smooth }
  window.dispatchEvent(new Event(FOCUS_MESSAGE_EVENT))
}

function findTextMatchRange(root: ParentNode, query: string): Range | null {
  const needle = query.trim().toLowerCase()
  if (!needle) return null
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node: Node | null
  while ((node = walker.nextNode())) {
    const content = node.textContent
    if (!content) continue
    const offsets = chatSearchOffsets(content, needle)
    if (!offsets) continue
    const range = document.createRange()
    range.setStart(node, offsets[0])
    range.setEnd(node, offsets[1])
    return range
  }
  return null
}

export function sameRun(a: ChatMessage | undefined, b: ChatMessage | undefined): boolean {
  if (!a || !b) return false
  if (resolveHermesSystemNotice(a) || resolveHermesSystemNotice(b)) return false
  const aAuthor = a.botAuthor ? `${a.botAuthor.isBot ? '1' : '0'}:${a.botAuthor.id ?? a.botAuthor.name}` : undefined
  const bAuthor = b.botAuthor ? `${b.botAuthor.isBot ? '1' : '0'}:${b.botAuthor.id ?? b.botAuthor.name}` : undefined
  return (
    a.role === b.role &&
    a.accountId === b.accountId &&
    aAuthor === bAuthor &&
    Math.abs(b.createdAt - a.createdAt) < RUN_GAP_MS &&
    isSameDay(a.createdAt, b.createdAt)
  )
}

export interface TranscriptRow {
  message: ChatMessage
  tailMessage: ChatMessage
  bubble?: ChatMessage
  messages: ChatMessage[]
  relayRounds?: NonNullable<ChatMessage['relayRound']>[]
}

function relayRunKey(message: ChatMessage | undefined) {
  const round = message?.relayRound
  return round ? `${round.direction}\u0000${round.other}` : undefined
}

export function computeHiddenCount(
  messages: readonly ChatMessage[],
  visibleCount: number,
  focusCount: number,
  isAroundMode: boolean
): number {
  if (isAroundMode) return 0
  let hidden = Math.max(0, messages.length - Math.max(visibleCount, focusCount))
  // Keep consecutive same-peer relay rounds together so the card count and scroll anchor stay stable.
  while (hidden > 0) {
    const currentKey = relayRunKey(messages[hidden])
    if (!currentKey || relayRunKey(messages[hidden - 1]) !== currentKey) break
    hidden -= 1
  }
  return hidden
}

function transcriptBubble(message: ChatMessage): ChatMessage | undefined {
  // A sent round is attached to the local assistant's own reply. Only a received
  // round uses the message text as the answer in the dialog, which has no media.
  if (message.relayRound?.direction !== 'received') return message
  if (message.media?.length || message.attachments?.length) return { ...message, text: '' }
}

/** Share one card per consecutive peer/direction, keeping a row for each visible reply. */
export function buildTranscriptRows(messages: readonly ChatMessage[]): TranscriptRow[] {
  const rows: TranscriptRow[] = []
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!
    const head: TranscriptRow = { message, tailMessage: message, messages: [message], bubble: transcriptBubble(message) }
    rows.push(head)
    const key = relayRunKey(message)
    if (!key) continue
    head.relayRounds = [message.relayRound!]
    while (i + 1 < messages.length && relayRunKey(messages[i + 1]) === key) {
      const next = messages[++i]!
      head.relayRounds.push(next.relayRound!)
      const bubble = transcriptBubble(next)
      if (bubble) {
        rows.push({ message: next, tailMessage: next, messages: [next], bubble })
      } else {
        // Only folded IDs resolve to the card for search and read receipts.
        head.messages.push(next)
        rows[rows.length - 1]!.tailMessage = next
      }
    }
  }
  return rows
}

function isDoneTodoStatus(status?: string): boolean {
  const normalized = status?.trim().toLowerCase()
  return normalized === 'completed' || normalized === 'done'
}

function isTerminalTodoStatus(status?: string): boolean {
  const normalized = status?.trim().toLowerCase()
  return normalized === 'completed' || normalized === 'done' || normalized === 'cancelled' || normalized === 'canceled'
}

export function LiveTodoProgressBar({ todos }: { todos: readonly HermesTodoItem[] }) {
  const [expanded, setExpanded] = useState(false)
  if (!todos.length) return null
  const completedCount = todos.filter(item => isDoneTodoStatus(item.status)).length
  const activeItem = todos.find(item => item.status === 'in_progress') ?? todos.find(item => !isTerminalTodoStatus(item.status))
  return (
    <div
      data-live-todo-progress=""
      role="status"
      aria-live="polite"
      className="mt-2 rounded-xl border border-line bg-surface/90 px-3 py-2 text-[12px] text-ink-secondary shadow-soft"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(prev => !prev)}
        className="flex w-full items-center gap-2 text-left"
      >
        <ListTodo className="size-3.5 shrink-0 text-accent-600" aria-hidden />
        <span className="shrink-0 font-medium text-ink tabular-nums">
          {t('任务进度 {completed}/{total}', { completed: completedCount, total: todos.length })}
        </span>
        {activeItem && (
          <span className="min-w-0 flex-1 truncate text-ink-muted">
            {activeItem.content}
          </span>
        )}
        {expanded
          ? <ChevronUp className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
          : <ChevronDown className="size-3.5 shrink-0 text-ink-muted" aria-hidden />}
      </button>
      {expanded && (
        <ul data-live-todo-items="" className="mt-2 space-y-1 border-t border-line pt-2">
          {todos.map((item, idx) => {
            const done = item.status === 'completed' || item.status === 'done'
            const running = item.status === 'in_progress'
            return (
              <li key={item.id ?? `${idx}:${item.content}`} className="flex items-start gap-1.5 text-[11.5px] leading-4">
                {done ? (
                  <CheckCircle2 className="mt-0.5 size-3 shrink-0 text-accent-600" aria-hidden />
                ) : running ? (
                  <Loader2 className="mt-0.5 size-3 shrink-0 animate-spin text-accent-600" aria-hidden />
                ) : (
                  <Circle className="mt-0.5 size-3 shrink-0 text-ink-muted" aria-hidden />
                )}
                <span className={cn('min-w-0 flex-1 [overflow-wrap:anywhere]', done && 'line-through text-ink-muted')}>
                  {item.content}
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

const subscribeHermesLogin = (listener: () => void) => onHermesLoginChange(() => listener())

export const MessageList = memo(function MessageList(props: MessageListProps) {
  const { bot } = props
  const loginVersion = useSyncExternalStore(
    subscribeHermesLogin,
    () => hermesLoginVersion(bot.activeAccountId),
    () => hermesLoginVersion(bot.activeAccountId)
  )
  const sessionViewId = useBotStore(state => {
    const adopted = state.hermesSessionViews[bot.id]
    return adopted && adopted.sessionId === bot.activeSessionId && adopted.accountId === bot.activeAccountId
      ? adopted.viewId : bot.activeSessionId
  })
  const sessionKey = `${bot.id}:${bot.activeAccountId}:${loginVersion}:${sessionViewId ?? ''}:${bot.hermesSessionKey ?? ''}`
  return <ChatDownloadsProvider key={sessionKey}><Transcript {...props} /></ChatDownloadsProvider>
})

function Transcript({ bot, messages: allMessages, accounts, typing, gatewayTurn, restoreWaiting, onRetry }: MessageListProps) {
  const hasHermesFace = Boolean(bot.hermesFace)
  const scope = hermesConversationScope(bot)
  const palette = usePrefsStore(state => state.hermesBubblePalette)
  const avatarColor = bot.avatarColor
  const hermesFace = bot.hermesFace
  const userBubbleStyle = useMemo(
    () => getHermesBubbleStyle(palette, { avatarColor, hermesFace }),
    [palette, avatarColor, hermesFace]
  )
  const sessionTarget = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
  const olderOffset = useBotStore(state => bot.hermesProfileMissing ? undefined : state.hermesHistoryOffsets[scope])
  const loadOlderHistory = useBotStore(state => state.loadEarlierHermesChat)
  const lastCompression = useHermesSessionDetails(s => s.sessions[sessionTarget]?.compaction?.at)
  const liveTodos = useHermesSessionDetails(s => s.sessions[sessionTarget]?.todos)
  const compressionTarget = hermesModelTargetKey(bot.activeAccountId, hermesStatusSessionId(bot))
  const manualCompression = useHermesSessionActivity(s => isHermesSessionCompressing(s, compressionTarget, gatewayTurn))
  const relayClockTick = useHermesSessionActivity(s => s.relayClockTick)
  const hiddenMessageIds = usePrefsStore(state => state.hiddenHermesMessages[scope])
  const hideMessage = usePrefsStore(state => state.setHermesMessageHidden)
  const hideInConversation = useCallback((id: string) => hideMessage(scope, id), [hideMessage, scope])
  const handleQueueAction = useCallback((id: string, action: 'next' | 'stop-and-send' | 'cancel') => {
    const store = useBotStore.getState()
    if (action === 'cancel') store.cancelQueuedMessage(bot.id, id)
    else if (action === 'next') store.moveQueuedMessageNext(bot.id, id)
    else void store.prioritizeQueuedMessage(bot.id, id)
  }, [bot.id])
  const handleBeginEditQueued = useCallback(
    (id: string) => useBotStore.getState().beginQueuedMessageEdit(bot.id, id),
    [bot.id]
  )
  const handleEditQueued = useCallback(
    (id: string, newText: string) => useBotStore.getState().editQueuedMessage(bot.id, id, newText),
    [bot.id]
  )
  const rawAroundView = useBotStore(state => state.hermesAroundViews?.[bot.id])
  const aroundView = rawAroundView && !bot.hermesProfileMissing && bot.activeSessionId &&
    rawAroundView.accountId === bot.activeAccountId &&
    rawAroundView.sessionId === bot.activeSessionId
    ? rawAroundView
    : undefined
  const isAroundMode = Boolean(aroundView)
  const sourceMessages = aroundView ? aroundView.messages : allMessages
  const restoreMessages = usePrefsStore(state => state.restoreHermesMessages)
  const messages = useMemo(() => {
    const hidden = new Set(hiddenMessageIds)
    return sourceMessages.filter(message => isHermesChatMessage(message) && !hidden.has(message.id))
  }, [sourceMessages, hiddenMessageIds])
  const regenerableAssistantIds = useMemo(() => {
    const set = new Set<string>()
    let canRegenFromPrevUser = false
    for (const msg of sourceMessages) {
      const rowId = hermesRewindRow(msg)
      if (rowId !== undefined) {
        canRegenFromPrevUser = rowId !== 'unsynced' && Boolean(msg.text.trim()) && !msg.attachments?.length && !msg.media?.length
      } else if (canRegenFromPrevUser && isHermesRegenerationReply(msg)) {
        set.add(msg.id)
      }
    }
    return set
  }, [sourceMessages])
  const phase = useBotStore(s => bot.hermesFace ? s.activity[bot.activeAccountId]?.code : undefined)
  const approvalPending = useHermesApprovalNotices(state => {
    const notice = state.byAccount[bot.activeAccountId]
    return notice?.botId === bot.id && notice.sessionId === bot.activeSessionId && notice.sessionKey === bot.hermesSessionKey
  })
  const { speech, toggleSpeech } = useHermesSpeech()
  const latestTurn = typing ? latestHermesTurn(allMessages) : undefined
  const activeAccount = accounts.find(account => account.id === bot.activeAccountId)
  const canWriteGateway = canSendFromAccount(activeAccount)
  const speechAccountStatus = activeAccount?.status
  const canSpeak = bot.hermesFace && (speechAccountStatus === 'online' || speechAccountStatus === 'busy' || speechAccountStatus === 'attention')
  // The approval card owns waiting feedback once the gateway supplies a concrete request.
  void relayClockTick
  const pendingRelayPeer = !approvalPending && gatewayTurn !== 'waiting'
    ? pendingRelayRound(allMessages)?.other
    : undefined
  const pendingRelayPeerName = useBotStore(s => {
    if (!pendingRelayPeer) return undefined
    return findPeerBotInGateway(s.bots, bot, pendingRelayPeer, s.accounts)?.name ?? pendingRelayPeer
  })
  const activityLabel = !approvalPending && gatewayTurn !== 'waiting'
    ? hermesActivityLabel(allMessages, typing, gatewayTurn, phase, manualCompression, undefined,
        peer => peer === pendingRelayPeer && pendingRelayPeerName ? pendingRelayPeerName : peer) : undefined
  const compacting = activityLabel === HERMES_COMPACTING_LABEL
  const t = useT()
  const scrollRef = useRef<HTMLDivElement>(null)
  const transcriptRef = useRef<HTMLOListElement>(null)
  const scrollFrame = useRef<number | null>(null)
  const timelineFrameRef = useRef<number | null>(null)
  const stickToBottom = useRef(!isAroundMode)
  const manualScrollLock = useRef(false)
  const wasAroundMode = useRef(isAroundMode)
  const isAroundModeRef = useRef(isAroundMode)
  isAroundModeRef.current = isAroundMode
  const lastAroundAnchorRef = useRef<number | undefined>(aroundView?.anchorRowId)
  const lastFollowedTop = useRef<number | undefined>(undefined)
  const [timelineAnchor, setTimelineAnchor] = useState<{
    visibleRowId?: number
    visibleMessageId?: string
    atBottom: boolean
  }>(() => ({
    visibleRowId: aroundView?.anchorRowId,
    visibleMessageId: aroundView ? `hermes_${aroundView.anchorRowId}` : undefined,
    atBottom: !isAroundMode
  }))
  const accountNames = useMemo(() => new Map(accounts.map((a) => [a.id, a.displayName])), [accounts])
  const showAccount = bot.accountIds.length > 1
  const lastMessage = messages.at(-1)
  const foreground = useBotStore(state => isBotForeground(state, bot.id))
  const unread = useBotStore(state => state.hermesReplies[scope])
  const unreadId = unread?.unread ? unread.id : undefined
  const unreadReply = unreadId
    ? messages.find(message => message.role === 'bot' && (message.id === unreadId || message.renderKey === unreadId))
    : undefined
  const unreadHidden = Boolean(
    unreadId &&
    !isAroundMode &&
    !unreadReply &&
    hiddenMessageIds?.length &&
    (hiddenMessageIds.includes(unreadId) ||
      sourceMessages.some(message =>
        message.role === 'bot' &&
        (message.id === unreadId || message.renderKey === unreadId) &&
        hiddenMessageIds.includes(message.id)
      ))
  )

  const lastOutgoing = messages.findLast(message => message.role === 'user' && !message.botAuthor)
  // Answered questions live in the transcript, anchored under the message they were asked on.
  const clarifyScope = clarifyRecordScope(bot)
  const clarifyRecords = useHermesClarifyRecords(state => state.byScope[clarifyScope])
  const { anchoredClarifyRecords, trailingClarifyRecords } = useMemo(() => {
    if (!clarifyRecords?.length) return EMPTY_CLARIFY_GROUPS
    const anchored = new Map<string, HermesClarifyRecord[]>()
    const trailing: HermesClarifyRecord[] = []
    const ids = new Set(messages.flatMap(message => [message.id, message.renderKey ?? message.id]))
    for (const record of clarifyRecords) {
      const anchor = record.afterMessageId
      if (anchor && ids.has(anchor)) {
        const rows = anchored.get(anchor) ?? []
        rows.push(record)
        anchored.set(anchor, rows)
      } else {
        trailing.push(record)
      }
    }
    return { anchoredClarifyRecords: anchored, trailingClarifyRecords: trailing }
  }, [clarifyRecords, messages])

  const [away, setAway] = useState(false)
  const [unseenIds, setUnseenIds] = useState<string[]>([])
  const unseenIdsRef = useRef<string[]>(unseenIds)
  unseenIdsRef.current = unseenIds
  const clearUnseen = useCallback(() => {
    if (!unseenIdsRef.current.length) return
    unseenIdsRef.current = []
    setUnseenIds(prev => (prev.length ? [] : prev))
  }, [])
  const unseen = unseenIds.length
  const [editingRows, setEditingRows] = useState<ReadonlySet<string>>(() => new Set())
  const retainEditingRow = useCallback((key: string) => {
    setEditingRows(previous => new Set(previous).add(key))
    return () => setEditingRows(previous => {
      const next = new Set(previous)
      next.delete(key)
      return next
    })
  }, [])
  const [visibleCount, setVisibleCount] = useState(INITIAL_WINDOW_SIZE)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const loadingEarlierRef = useRef(false)
  const [earlierError, setEarlierError] = useState('')
  const [focusTarget, setFocusTarget] = useState<{ messageId: string; matchText?: string; fromEnd?: number; preserveFocus?: boolean }>()
  const stopMotion = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => () => {
    stopMotion.current?.()
    stopMotion.current = undefined
  }, [focusTarget])
  const focusMessageId = focusTarget?.messageId
  const focusIndex = useMemo(
    () => focusMessageId ? messages.findIndex((message) => message.id === focusMessageId) : -1,
    [focusMessageId, messages]
  )
  // Include preceding rows so a far target can center before older history auto-loads.
  const focusCount = focusIndex < 0 ? 0 : Math.min(messages.length, messages.length - focusIndex + INITIAL_WINDOW_SIZE / 2)
  const hiddenCount = useMemo(() => {
    // New replies can push the oldest editor beyond the loaded page.
    const firstEdit = editingRows.size ? messages.findIndex(message => editingRows.has(chatRowKey(message))) : -1
    const count = firstEdit < 0 ? visibleCount : Math.max(visibleCount, messages.length - firstEdit)
    return computeHiddenCount(messages, count, focusCount, isAroundMode)
  }, [messages, visibleCount, focusCount, isAroundMode, editingRows])
  const visibleMessages = useMemo(() => messages.slice(hiddenCount), [messages, hiddenCount])
  const visibleMessagesLengthRef = useRef(visibleMessages.length)
  visibleMessagesLengthRef.current = visibleMessages.length
  const stableLocalTimelineEntriesRef = useRef<readonly TimelineRailEntry[] | undefined>(undefined)
  const localTimelineEntries = useMemo(() => {
    const next = selectStableLocalTimelineEntries(messages, stableLocalTimelineEntriesRef.current)
    stableLocalTimelineEntriesRef.current = next
    return next
  }, [messages])
  const resolvedTimelineVisibleMessageId = useMemo(
    () => timelineAnchor.atBottom
      ? undefined
      : resolveTimelineVisibleMessageId(messages, localTimelineEntries, timelineAnchor.visibleMessageId),
    [messages, localTimelineEntries, timelineAnchor.atBottom, timelineAnchor.visibleMessageId]
  )
  const renderedRows = useMemo(() => buildTranscriptRows(visibleMessages), [visibleMessages])
  const windowMessages = useMemo(() => renderedRows.map(row => row.message), [renderedRows])
  const rowIdByMessageId = useMemo(() => {
    const map = new Map<string, string>()
    for (const row of renderedRows) {
      for (const item of row.messages) {
        map.set(item.id, row.message.id)
        if (item.renderKey) map.set(item.renderKey, row.message.id)
      }
    }
    return map
  }, [renderedRows])
  const rowIdByMessageIdRef = useRef(rowIdByMessageId)
  rowIdByMessageIdRef.current = rowIdByMessageId
  const focusRowIndex = useMemo(() => {
    if (!focusMessageId) return -1
    return renderedRows.findIndex(row => row.messages.some(message => message.id === focusMessageId))
  }, [focusMessageId, renderedRows])
  const {
    start: windowStart, end: windowEnd, rows: windowRows, before: beforeWindow, after: afterWindow,
    topSpacer, rowRef, sync: syncWindow, focusMeasurement, pendingFocusMeasurement
  } = useChatWindow(windowMessages, focusRowIndex, scrollRef, transcriptRef, stickToBottom, editingRows)
  const unreadRowId = unreadReply ? (rowIdByMessageId.get(unreadReply.id) ?? unreadReply.id) : undefined
  const markRead = useCallback(() => {
    if ((!unreadReply && !unreadHidden) || !unreadId || document.hidden || !document.hasFocus()) return
    const state = useBotStore.getState()
    if (!isBotForeground(state, bot.id)) return
    if (unreadHidden) {
      state.readHermesReply(scope, unreadId)
      return
    }
    const view = scrollRef.current
    const row = unreadRowId
      ? transcriptRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(unreadRowId)}"]`)
      : null
    if (!view || !row) return
    const viewport = view.getBoundingClientRect()
    const reply = row.getBoundingClientRect()
    if (reply.bottom > viewport.top && reply.top < viewport.bottom) state.readHermesReply(scope, unreadId)
  }, [bot.id, scope, unreadId, unreadReply, unreadRowId, unreadHidden])
  const markReadRef = useRef(markRead)
  markReadRef.current = markRead

  useLayoutEffect(() => {
    if ((!unreadReply && !unreadHidden) || !foreground) return
    // Follow any scroll-to-latest already scheduled by the transcript.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(markRead) })
    window.addEventListener('focus', markRead)
    document.addEventListener('visibilitychange', markRead)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('focus', markRead)
      document.removeEventListener('visibilitychange', markRead)
    }
  }, [markRead, unreadReply, unreadHidden, foreground, windowStart, windowEnd, isAroundMode])

  const compressionIndex = lastCompression && (!hiddenCount || lastCompression >= (visibleMessages[0]?.createdAt ?? 0))
    ? renderedRows.findIndex(row => row.tailMessage.createdAt > lastCompression) : undefined
  const compressionNotice = lastCompression ? (
    <div className="my-2 flex items-center justify-center" data-hermes-compaction>
      <span className="inline-flex items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-[11.5px] text-ink-secondary">
        <Check className="size-3" aria-hidden /> {t('上下文已压缩')}
        <time className="tabular-nums" title={t('最近一次收到压缩完成提示的时间')}>{formatClock(lastCompression)}</time>
      </span>
    </div>
  ) : null
  const previous = useRef({ lastOutgoing, lastKey: lastMessage && chatRowKey(lastMessage), count: messages.length })
  const unseenLabel = plural(t, unseen, 'New message', '{n} new messages')

  const scheduleTimelineAnchorSync = useCallback(() => {
    if (timelineFrameRef.current !== null || typeof requestAnimationFrame !== 'function') return
    timelineFrameRef.current = requestAnimationFrame(() => {
      timelineFrameRef.current = null
      const view = scrollRef.current
      const transcript = transcriptRef.current
      if (!view || !transcript) return
      const atBottom = !isAroundModeRef.current && (view.scrollHeight - view.scrollTop - view.clientHeight < STICKY_THRESHOLD_PX)
      if (atBottom) {
        setTimelineAnchor((prev) =>
          prev.atBottom && prev.visibleRowId === undefined && prev.visibleMessageId === undefined
            ? prev
            : { visibleRowId: undefined, visibleMessageId: undefined, atBottom: true }
        )
        return
      }
      const viewport = view.getBoundingClientRect()
      const rowEls = transcript.querySelectorAll<HTMLElement>('[data-message-id]')
      const rowMetrics: { id: string; top: number; bottom: number }[] = []
      for (const row of rowEls) {
        const id = row.getAttribute('data-message-id')
        if (!id) continue
        const rect = row.getBoundingClientRect()
        rowMetrics.push({ id, top: rect.top, bottom: rect.bottom })
      }
      const chosenId = pickVisibleTimelineMessageId(rowMetrics, viewport.top, viewport.height)
      const parsedRowId = parseHermesStoredRowId(chosenId)
      setTimelineAnchor((prev) =>
        !prev.atBottom && prev.visibleRowId === parsedRowId && prev.visibleMessageId === chosenId
          ? prev
          : { visibleRowId: parsedRowId, visibleMessageId: chosenId, atBottom: false }
      )
    })
  }, [])

  const updateScrollState = useCallback((view: HTMLDivElement) => {
    const distanceToBottom = view.scrollHeight - view.scrollTop - view.clientHeight
    if (manualScrollLock.current) {
      if (distanceToBottom <= 12) {
        manualScrollLock.current = false
      } else {
        stickToBottom.current = false
        setAway(true)
        return
      }
    }
    const atBottom = distanceToBottom < STICKY_THRESHOLD_PX
    stickToBottom.current = atBottom
    setAway(!atBottom)
    if (atBottom) {
      clearUnseen()
    } else if (unseenIdsRef.current.length) {
      const transcript = transcriptRef.current
      if (transcript) {
        const viewport = view.getBoundingClientRect()
        const rows: { id: string; top: number; bottom: number }[] = []
        for (const id of unseenIdsRef.current) {
          const domId = rowIdByMessageIdRef.current.get(id) ?? id
          const row = transcript.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(domId)}"]`)
          if (!row) continue
          const rect = row.getBoundingClientRect()
          rows.push({ id, top: rect.top, bottom: rect.bottom })
        }
        const remaining = remainingUnseenIds(unseenIdsRef.current, rows, viewport.top, viewport.bottom)
        if (remaining.length !== unseenIdsRef.current.length) {
          unseenIdsRef.current = remaining
          setUnseenIds(prev => {
            if (!prev.length) return prev
            const next = remainingUnseenIds(prev, rows, viewport.top, viewport.bottom)
            return next.length === prev.length ? prev : next
          })
        }
      }
    }
  }, [clearUnseen])

  const keepReadingPosition = useCallback(() => {
    stickToBottom.current = false
    if (scrollRef.current) syncWindow()
    requestAnimationFrame(() => {
      const view = scrollRef.current
      if (view) updateScrollState(view)
    })
  }, [updateScrollState, syncWindow])

  const scrollToLatest = useCallback((view: HTMLDivElement) => {
    if (scrollFrame.current !== null) {
      cancelAnimationFrame(scrollFrame.current)
      scrollFrame.current = null
    }
    const scrollHeight = view.scrollHeight
    const clientHeight = view.clientHeight
    const targetTop = Math.max(0, scrollHeight - clientHeight)
    if (Math.abs(view.scrollTop - targetTop) > 0.5) {
      view.scrollTop = scrollHeight
    }
    lastFollowedTop.current = view.scrollTop
    syncWindow()
  }, [syncWindow])

  const followBottom = useCallback(() => {
    if (!stickToBottom.current || scrollFrame.current !== null) return
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null
      const el = scrollRef.current
      if (el && stickToBottom.current) scrollToLatest(el)
    })
  }, [scrollToLatest])

  useLayoutEffect(() => {
    const transcript = transcriptRef.current
    const view = scrollRef.current
    let paneAnchor: { row: HTMLElement; top: number; width: number } | undefined
    let anchorFrame = 0
    const capture = () => {
      cancelAnimationFrame(anchorFrame)
      paneAnchor = undefined
      if (!view || !transcript || stickToBottom.current) return
      const top = view.getBoundingClientRect().top
      const row = Array.from(transcript.querySelectorAll<HTMLElement>('[data-message-id]'))
        .find(message => message.getBoundingClientRect().bottom > top)
      if (!row) return
      paneAnchor = { row, top: row.getBoundingClientRect().top - top, width: view.clientWidth }
      anchorFrame = requestAnimationFrame(() => {
        if (paneAnchor?.width === view.clientWidth) paneAnchor = undefined
      })
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (paneAnchor && view && view.clientWidth !== paneAnchor.width) {
        if (view.contains(paneAnchor.row)) {
          view.scrollTop += paneAnchor.row.getBoundingClientRect().top - view.getBoundingClientRect().top - paneAnchor.top
        }
        paneAnchor = undefined
      }
      // ResizeObserver runs before paint. Deferring this correction can expose earlier rows for a frame.
      if (view && stickToBottom.current) {
        scrollToLatest(view)
        markReadRef.current()
      }
    })
    window.addEventListener(PANE_RESIZE_EVENT, capture)
    if (transcript) observer?.observe(transcript)
    if (view) observer?.observe(view)
    return () => {
      cancelAnimationFrame(anchorFrame)
      window.removeEventListener(PANE_RESIZE_EVENT, capture)
      observer?.disconnect()
      if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current)
      scrollFrame.current = null
      if (timelineFrameRef.current !== null) cancelAnimationFrame(timelineFrameRef.current)
      timelineFrameRef.current = null
    }
  }, [scrollToLatest])

  useLayoutEffect(() => {
    const old = previous.current
    const lastKey = lastMessage && chatRowKey(lastMessage)
    previous.current = { lastOutgoing, lastKey, count: messages.length }
    const enteringAround = isAroundMode && !wasAroundMode.current
    const leavingAround = !isAroundMode && wasAroundMode.current
    wasAroundMode.current = isAroundMode
    if (isAroundMode) {
      stickToBottom.current = false
      if (enteringAround) {
        setAway(false)
        clearUnseen()
      }
      if (aroundView && (enteringAround || lastAroundAnchorRef.current !== aroundView.anchorRowId)) {
        lastAroundAnchorRef.current = aroundView.anchorRowId
        if (timelineFrameRef.current !== null) {
          cancelAnimationFrame(timelineFrameRef.current)
          timelineFrameRef.current = null
        }
        setTimelineAnchor({
          visibleRowId: aroundView.anchorRowId,
          visibleMessageId: `hermes_${aroundView.anchorRowId}`,
          atBottom: false
        })
      }
      return
    }
    if (leavingAround) {
      lastAroundAnchorRef.current = undefined
      if (timelineFrameRef.current !== null) {
        cancelAnimationFrame(timelineFrameRef.current)
        timelineFrameRef.current = null
      }
      setTimelineAnchor({ visibleRowId: undefined, visibleMessageId: undefined, atBottom: true })
      manualScrollLock.current = false
      stickToBottom.current = true
      setAway(false)
      clearUnseen()
      const view = scrollRef.current
      if (view) scrollToLatest(view)
      return
    }
    const added = messages.length - old.count
    const startedSend = lastOutgoing && (
      lastOutgoing.delivery === 'sending' &&
      (lastOutgoing.id !== old.lastOutgoing?.id || old.lastOutgoing.delivery !== 'sending') ||
      lastOutgoing.id.startsWith('msg_') && lastOutgoing.id !== old.lastOutgoing?.id
    )
    if (startedSend) {
      if (stopMotion.current) setFocusTarget(undefined)
      manualScrollLock.current = false
      stickToBottom.current = true
      setAway(false)
      clearUnseen()
      if (timelineFrameRef.current !== null) {
        cancelAnimationFrame(timelineFrameRef.current)
        timelineFrameRef.current = null
      }
      setTimelineAnchor({ visibleRowId: undefined, visibleMessageId: undefined, atBottom: true })
    } else if (!stickToBottom.current && old.lastKey && old.lastKey !== lastKey) {
      const previousTail = messages.findLastIndex(message => chatRowKey(message) === old.lastKey)
      if (previousTail >= 0) {
        const replyIds = messages.slice(previousTail + 1).filter(message => message.role === 'bot' && !resolveHermesSystemNotice(message)).map(message => message.id)
        if (replyIds.length) {
          const appended = replyIds.filter(id => !unseenIdsRef.current.includes(id))
          if (appended.length) unseenIdsRef.current = [...unseenIdsRef.current, ...appended]
          setUnseenIds(prev => [...prev, ...replyIds.filter(id => !prev.includes(id))])
        }
      }
    }
    const view = scrollRef.current
    if (view && stickToBottom.current && (lastFollowedTop.current === undefined || added > 0 || startedSend)) {
      // Opening a transcript or hydrating new history must land before the first paint.
      scrollToLatest(view)
    } else followBottom()
  }, [isAroundMode, aroundView, messages, lastMessage, lastOutgoing, typing, followBottom, scrollToLatest, clearUnseen])

  useLayoutEffect(() => {
    const receiveFocus = () => {
      if (pendingMessageFocus?.botId === bot.id && (!pendingMessageFocus.scope || pendingMessageFocus.scope === scope)) {
        const { messageId, matchText, smooth } = pendingMessageFocus
        const view = scrollRef.current
        const animate = smooth && view && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
        setFocusTarget({ messageId, matchText, fromEnd: animate ? view.scrollHeight - view.scrollTop : undefined })
        pendingMessageFocus = undefined
      }
    }
    receiveFocus()
    window.addEventListener(FOCUS_MESSAGE_EVENT, receiveFocus)
    return () => window.removeEventListener(FOCUS_MESSAGE_EVENT, receiveFocus)
  }, [bot.id, scope])

  useLayoutEffect(() => {
    if (!focusTarget || stopMotion.current || pendingFocusMeasurement.current) return
    const view = scrollRef.current
    const focusDomId = rowIdByMessageId.get(focusTarget.messageId) ?? focusTarget.messageId
    const row = transcriptRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(focusDomId)}"]`)
    if (row && view) {
      stickToBottom.current = false
      setVisibleCount((count) => Math.max(count, focusCount, visibleMessages.length))
      if (focusTarget.fromEnd !== undefined) {
        const previousFocus = document.activeElement
        stopMotion.current = animateTimelineJump(view, row, focusTarget.fromEnd, {
          isCurrent: () => isAroundModeRef.current === isAroundMode && row.dataset.messageId === focusDomId &&
            rowIdByMessageIdRef.current.get(focusTarget.messageId) === focusDomId,
          invalidate: () => setFocusTarget(current => current === focusTarget ? undefined : current),
          finish: () => setFocusTarget(current => current === focusTarget
            ? { messageId: current.messageId, preserveFocus: document.activeElement !== previousFocus }
            : current)
        })
        if (stopMotion.current) return
      }
      if (!focusTarget.preserveFocus) row.focus({ preventScroll: true })
      row.classList.remove('animate-[search-flash_1.8s_ease-out]')
      void row.offsetWidth
      row.classList.add('animate-[search-flash_1.8s_ease-out]')
      const matchText = focusTarget.matchText
      const longText = row.querySelector('[data-long-message-text]')
      const range = matchText ? findTextMatchRange(longText ?? row.querySelector('.chat-text') ?? row, matchText) : null
      const hit = range?.getBoundingClientRect()
      view.scrollTop = transcriptTargetTop(view, hit?.height ? hit : row.getBoundingClientRect())
      updateScrollState(view)
      syncWindow()
      if (timelineFrameRef.current !== null) {
        cancelAnimationFrame(timelineFrameRef.current)
        timelineFrameRef.current = null
      }
      setTimelineAnchor({
        visibleRowId: parseHermesStoredRowId(focusDomId),
        visibleMessageId: focusDomId,
        atBottom: false
      })
      const cssHighlights = typeof CSS !== 'undefined' ? CSS.highlights : undefined
      if (range && cssHighlights && typeof Highlight !== 'undefined') {
        const highlight = new Highlight(range)
        cssHighlights.set('search-result-text', highlight)
        setTimeout(() => {
          if (cssHighlights.get('search-result-text') === highlight) cssHighlights.delete('search-result-text')
        }, 1800)
      }
      setFocusTarget(undefined)
    }
  }, [focusTarget, focusCount, focusIndex, focusMeasurement, pendingFocusMeasurement, rowIdByMessageId, isAroundMode, updateScrollState, syncWindow])

  const loadEarlier = async () => {
    if (loadingEarlierRef.current || loadingEarlier || (!hiddenCount && typeof olderOffset !== 'number')) return
    setEarlierError('')
    const currentVisible = visibleMessages.length
    if (hiddenCount) {
      setVisibleCount((count) => Math.max(count, currentVisible) + WINDOW_SIZE)
      return
    }
    stickToBottom.current = false
    if (scrollRef.current) syncWindow()
    loadingEarlierRef.current = true
    setLoadingEarlier(true)
    try {
      const added = await loadOlderHistory(bot.id)
      if (added) setVisibleCount((count) => Math.max(count, currentVisible) + added)
    } catch {
      setEarlierError(t('暂时无法加载更早的消息，请重试。'))
    } finally {
      loadingEarlierRef.current = false
      setLoadingEarlier(false)
    }
  }

  const loadEarlierFromTimeline = useCallback(async () => {
    if (isAroundMode) {
      if (aroundView?.loading || !aroundView?.hasOlder) return
      await useBotStore.getState().pageHermesAroundMessages?.(bot.id, 'older')
      return
    }
    if (loadingEarlierRef.current || loadingEarlier || typeof olderOffset !== 'number') return
    setEarlierError('')
    const currentVisible = visibleMessagesLengthRef.current
    if (!stickToBottom.current && scrollRef.current) syncWindow()
    loadingEarlierRef.current = true
    setLoadingEarlier(true)
    try {
      const added = await loadOlderHistory(bot.id)
      if (added && !stickToBottom.current) {
        setVisibleCount((count) => Math.max(count, currentVisible) + added)
      }
    } catch {
      setEarlierError(t('暂时无法加载更早的消息，请重试。'))
    } finally {
      loadingEarlierRef.current = false
      setLoadingEarlier(false)
    }
  }, [isAroundMode, aroundView?.loading, aroundView?.hasOlder, bot.id, loadingEarlier, olderOffset, syncWindow, loadOlderHistory, t])

  const interruptMotion = () => {
    if (!stopMotion.current) return
    stopMotion.current()
    stopMotion.current = undefined
    setFocusTarget(undefined)
    const view = scrollRef.current
    if (view) updateScrollState(view)
    syncWindow()
    scheduleTimelineAnchorSync()
  }

  const jumpToLatest = () => {
    interruptMotion()
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current)
    scrollFrame.current = null
    if (timelineFrameRef.current !== null) cancelAnimationFrame(timelineFrameRef.current)
    timelineFrameRef.current = null
    manualScrollLock.current = false
    stickToBottom.current = true
    setAway(false)
    clearUnseen()
    setTimelineAnchor({ visibleRowId: undefined, visibleMessageId: undefined, atBottom: true })
    const view = scrollRef.current
    if (view) {
      scrollToLatest(view)
      markRead()
    }
  }

  return (
    <div className="relative isolate flex min-h-0 flex-1 flex-col" data-hermes-around-view={isAroundMode ? 'true' : undefined}>
      <div
        ref={scrollRef}
        onWheel={(event) => {
          interruptMotion()
          const view = event.currentTarget
          if (event.deltaY < 0 && typing && view.scrollHeight > view.clientHeight + 2) {
            manualScrollLock.current = true
            stickToBottom.current = false
            setAway(true)
          } else if (event.deltaY > 0 && manualScrollLock.current &&
            view.scrollHeight - view.scrollTop - view.clientHeight < STICKY_THRESHOLD_PX) {
            manualScrollLock.current = false
          }
        }}
        onPointerDown={interruptMotion}
        onKeyDown={interruptMotion}
        onScroll={(event) => {
          if (stopMotion.current) return
          const view = event.currentTarget
          // Image and message layout can grow before the browser dispatches our own scroll event.
          if (stickToBottom.current && lastFollowedTop.current === view.scrollTop) {
            if (view.scrollHeight - view.scrollTop - view.clientHeight > 1) followBottom()
          } else {
            updateScrollState(view)
          }
          if (!stickToBottom.current) {
            syncWindow()
            if (!isAroundMode && view.scrollTop < view.clientHeight && hiddenCount) void loadEarlier()
          }
          scheduleTimelineAnchorSync()
          markRead()
        }}
        className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-x-none scroll-pt-16 [scrollbar-width:none]"
      >
        <ol ref={transcriptRef} className="mx-auto flex w-full min-w-0 max-w-[860px] flex-col px-8 pt-[68px] pb-7 [overflow-anchor:none]" aria-label={t('Conversation with {name}', { name: bot.name })}>
          {!!hiddenMessageIds?.length && (
            <li className="mb-3 flex justify-center text-xs text-ink-secondary">
              <button type="button" onClick={() => restoreMessages(scope)} className="rounded px-2 py-1 hover:bg-hover">
                {t('恢复本机隐藏的消息')}
              </button>
            </li>
          )}
          {isAroundMode && aroundView ? (
            (aroundView.hasOlder || aroundView.error) && (
              <li className="flex flex-col items-center gap-1 pb-5 [overflow-anchor:none]">
                {aroundView.hasOlder && (
                  <button
                    type="button"
                    onClick={() => void useBotStore.getState().pageHermesAroundMessages?.(bot.id, 'older')}
                    disabled={Boolean(aroundView.loading)}
                    title={t('加载更早消息')}
                    className="press inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1.5 text-[12px] font-medium text-ink-secondary hover:bg-hover hover:text-ink disabled:opacity-50"
                  >
                    <ChevronUp className="size-3.5" aria-hidden />
                    {aroundView.loading ? t('正在加载更早的消息…') : t('加载更早消息')}
                  </button>
                )}
                {aroundView.error && <p role="status" className="text-xs text-status-error">{t(aroundView.error)}</p>}
              </li>
            )
          ) : (hiddenCount > 0 || typeof olderOffset === 'number') && (
            <li className="flex flex-col items-center gap-1 pb-5 [overflow-anchor:none]">
              <button
                type="button"
                onClick={() => void loadEarlier()}
                disabled={loadingEarlier}
                title={t('Load earlier messages')}
                className="press inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1.5 text-[12px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <ChevronUp className="size-3.5" aria-hidden />
                {loadingEarlier ? t('正在加载更早的消息…') : hiddenCount
                  ? plural(t, Math.min(hiddenCount, WINDOW_SIZE), 'Load {n} earlier message', 'Load {n} earlier messages')
                  : t('Load earlier messages')}
              </button>
              {earlierError && <p role="status" className="text-xs text-status-error">{t(earlierError)}</p>}
            </li>
          )}
          <li aria-hidden ref={topSpacer} className="shrink-0 transition-none" style={{ height: beforeWindow }} />
          {windowRows.map(({ index, gap }) => {
            const row = renderedRows[index]!
            const message = row.message
            const prev = renderedRows[index - 1]?.tailMessage
            const next = renderedRows[index + 1]?.message
            const newDay = !prev || !isSameDay(prev.createdAt, message.createdAt)
            const isFirstInRun = !sameRun(prev, message)
            const isLastInRun = !sameRun(row.tailMessage, next)
            const systemNotice = row.bubble ? resolveHermesSystemNotice(row.bubble) : undefined
            const isBotOrRelay = message.role === 'bot' || Boolean(message.botAuthor) || Boolean(systemNotice)
            const canHideMessage = message.delivery !== 'queued' && message.delivery !== 'sending' && message.delivery !== 'accepted' &&
              (message.id.startsWith('hermes_') || message.delivery === 'failed')

            return (
              <li key={chatRowKey(message)} ref={rowRef} data-transcript-row={chatRowKey(message)} data-message-id={message.id} tabIndex={-1}
                style={gap ? { marginTop: gap } : undefined}
                data-face-bubble={palette === 'face' && message.role === 'user' && !message.botAuthor && !systemNotice && message.delivery !== 'failed' ? '' : undefined}
                className="flow-root shrink-0">
                {!isAroundMode && compressionIndex === index && compressionNotice}
                {newDay && (
                  <div className={cn('my-5 flex items-center justify-center gap-3 text-caption text-ink-muted', index === 0 && 'mt-0')} role="separator">
                    {formatDayLabel(message.createdAt)} · {formatClock(message.createdAt)}
                  </div>
                )}
                <div
                  data-transcript-body
                  className={cn('group/msg rounded-lg', isFirstInRun && !newDay ? 'mt-3.5' : 'mt-1')}
                >
                  <div className="flex items-start gap-2.5">
                    <div className={cn('min-w-0 flex-1', row.relayRounds && row.bubble && 'space-y-2')}>
                      {isHermesChatMessage(message) && (
                        <ChatDownloadMessage.Provider value={JSON.stringify([message.accountId, chatRowKey(message)])}>
                          {row.relayRounds && <RelayRoundCard rounds={row.relayRounds} botId={message.botId} />}
                          {row.bubble && (systemNotice ? (
                            <SystemNoticeRow
                              message={row.bubble}
                              notice={systemNotice}
                              onHide={canHideMessage ? hideInConversation : undefined}
                            />
                          ) : (
                            <MessageBubble
                                message={row.bubble}
                                botPlatform={bot.platformId}
                                hasHermesFace={hasHermesFace}
                                botActiveSessionId={bot.activeSessionId ?? null}
                                botProfileMissing={Boolean(bot.hermesProfileMissing)}
                                canWriteGateway={canWriteGateway}
                                isFirstInRun={isFirstInRun}
                                isLastInRun={isLastInRun}
                                bubbleStyle={isBotOrRelay ? undefined : userBubbleStyle}
                                speech={speech?.messageId === message.id ? speech : undefined}
                                onToggleSpeech={message.role === 'bot' && !message.botAuthor && message.text.trim() && message.accountId === bot.activeAccountId &&
                                  (speech?.messageId === message.id || canSpeak && latestTurn !== message) ? toggleSpeech : undefined}
                                accountLabel={showAccount ? accountNames.get(message.accountId) : undefined}
                                searchMatch={focusMessageId === message.id ? focusTarget?.matchText : undefined}
                                onToggleText={keepReadingPosition}
                                onRetry={onRetry}
                                onQueueAction={message.role === 'user' && !message.botAuthor && message.accountId === bot.activeAccountId &&
                                  (message.delivery === 'queued' || (message.delivery === 'failed' && message.error === INTERRUPTED_QUEUE_TEXT)) ? handleQueueAction : undefined}
                                retainEditingRow={retainEditingRow}
                                onBeginEditQueued={handleBeginEditQueued}
                                onEditQueued={message.role === 'user' && !message.botAuthor && message.accountId === bot.activeAccountId && message.delivery === 'queued'
                                  ? handleEditQueued : undefined}
                                canRegenerate={regenerableAssistantIds.has(message.id)}
                                typing={typing}
                                streaming={Boolean(
                                  !isAroundMode &&
                                  typing &&
                                  message.role === 'bot' &&
                                  !message.botAuthor &&
                                  latestTurn &&
                                  (latestTurn === message || latestTurn.id === message.id)
                                )}
                                onHide={canHideMessage ? hideInConversation : undefined}
                              />
                          ))}
                        </ChatDownloadMessage.Provider>
                      )}
                    </div>
                  </div>
                </div>
                {anchoredClarifyRecords.size > 0 && (() => {
                  const combined: HermesClarifyRecord[] = []
                  for (const item of row.messages) {
                    const byId = anchoredClarifyRecords.get(item.id)
                    if (byId?.length) combined.push(...byId)
                    if (item.renderKey && item.renderKey !== item.id) {
                      const byKey = anchoredClarifyRecords.get(item.renderKey)
                      if (byKey?.length) combined.push(...byKey)
                    }
                  }
                  if (!combined.length) return null
                  return <ClarifyRecords records={combined} />
                })()}
              </li>
            )
          })}
          <li aria-hidden className="shrink-0 transition-none" style={{ height: afterWindow }} />
          {!isAroundMode && <ClarifyRecords records={trailingClarifyRecords} listItems />}
          {isAroundMode && aroundView && aroundView.hasNewer && (
            <li className="flex flex-col items-center gap-1 pt-5 pb-8 [overflow-anchor:none]">
              <button
                type="button"
                onClick={() => void useBotStore.getState().pageHermesAroundMessages?.(bot.id, 'newer')}
                disabled={Boolean(aroundView.loading)}
                title={t('加载更新消息')}
                className="press inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1.5 text-[12px] font-medium text-ink-secondary hover:bg-hover hover:text-ink disabled:opacity-50"
              >
                <ChevronDown className="size-3.5" aria-hidden />
                {aroundView.loading ? t('正在加载更新的消息…') : t('加载更新消息')}
              </button>
            </li>
          )}
          {!isAroundMode && compressionIndex === -1 && <li>{compressionNotice}</li>}
          {!isAroundMode && !compacting && activityLabel && (
            <li className="mt-4">
              <TypingIndicator bot={bot} label={activityLabel} />
            </li>
          )}
          {!isAroundMode && liveTodos && liveTodos.length > 0 && liveTodos.some(item => !isTerminalTodoStatus(item.status)) && (
            <li>
              <LiveTodoProgressBar todos={liveTodos} />
            </li>
          )}
          {!isAroundMode && (
            <HermesChatApprovals key={composerScope(bot)}
              accountId={bot.activeAccountId} botId={bot.id}
              sessionId={bot.activeSessionId} sessionKey={bot.hermesSessionKey} dashboard={hasHermesFace}
              restore={restoreWaiting} />
          )}
        </ol>
        <div aria-hidden="true" className="h-px [overflow-anchor:auto]" />
      </div>
      {bot.platformId === 'hermes' && !bot.hermesProfileMissing && bot.activeAccountId && (
        <SelectionSideChatPopover
          containerRef={scrollRef}
          botId={bot.id}
          accountId={bot.activeAccountId}
          activeSessionId={bot.activeSessionId}
          canBranch={hasHermesFace}
          messages={isAroundMode && aroundView ? aroundView.messages : messages}
        />
      )}
      <HermesTimelineRail
        bot={bot}
        localEntries={localTimelineEntries}
        visibleRowId={timelineAnchor.visibleRowId}
        visibleMessageId={resolvedTimelineVisibleMessageId}
        atBottom={timelineAnchor.atBottom}
        hasEarlierHistory={Boolean(isAroundMode ? aroundView?.hasOlder : typeof olderOffset === 'number')}
        loadingEarlier={Boolean(isAroundMode ? aroundView?.loading : loadingEarlier)}
        earlierError={isAroundMode ? aroundView?.error : earlierError || undefined}
        onLoadEarlier={loadEarlierFromTimeline}
      />
      {isAroundMode ? (
        <button
          type="button"
          onClick={() => {
            interruptMotion()
            useBotStore.getState().clearHermesAroundView?.(bot.id)
          }}
          aria-label={t('回到最新消息')}
          className="press absolute bottom-3 left-1/2 flex h-8 max-w-[calc(100%-2rem)] -translate-x-1/2 animate-pop-lift items-center gap-1.5 rounded-full bg-accent-600 px-3.5 text-[13px] font-medium whitespace-nowrap text-white shadow-float hover:bg-accent-700"
        >
          <ArrowDown className="size-4 shrink-0" aria-hidden />
          <span>{t('回到最新消息')}</span>
        </button>
      ) : away && (
        <button
          type="button"
          onClick={jumpToLatest}
          aria-label={unseen > 0 ? unseenLabel : t('Jump to latest')}
          className={cn(
            'press absolute left-1/2 flex h-8 -translate-x-1/2 animate-pop-lift items-center gap-1.5 rounded-full shadow-float',
            'bottom-3',
            unseen > 0
              ? 'bg-accent-600 px-3 text-[13px] text-white hover:bg-accent-700'
              : 'w-8 justify-center bg-composer ring-[0.5px] ring-ink/10 text-ink-secondary hover:bg-composer-hover hover:text-ink'
          )}
        >
          <ArrowDown className="size-4" aria-hidden />
          {unseen > 0 && <span className="tabular-nums">{unseenLabel}</span>}
        </button>
      )}
    </div>
  )
}
