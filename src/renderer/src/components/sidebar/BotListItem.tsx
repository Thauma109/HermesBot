import { memo, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { formatHermesBotRelaySummary, sameBotAuthor } from '@shared/hermesChatVisibility'
import type { BotStatus } from '@/components/ui/Status'
import type { HermesAvatarMotion } from '@/components/hermes/GatewayFace'
import { FolderInput, Pin, PinOff, Palette, MoreHorizontal, Pencil, ShieldAlert, Trash2 } from 'lucide-react'
import { computeGazeFromRect } from '@/components/ui/hermesFace'
import { BotAvatar } from '@/components/ui/Avatar'
import { ThinkingPhrase } from '@/components/chat/ThinkingPhrase'
import { MarkdownPreview } from '@/components/chat/MarkdownText'
import { BotAvatarEditorDialog } from '@/components/ui/BotAvatarEditorDialog'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { cn } from '@/lib/cn'
import { sidebarLeader } from '@/lib/selectors'
import { enterBotChat } from '@/lib/shortcuts'
import { useBotStore } from '@/store/botStore'
import { previewTextMatchesMessage } from '@/store/botStoreHermesSessions'
import type { Bot, BotActivity, ChatMessage } from '@/types'
import * as i18n from '@/lib/i18n'
import { useT, type TFn } from '@/lib/i18n'

const fallbackT: TFn = (text, vars) => {
  if (Object.prototype.hasOwnProperty.call(i18n, 't') && typeof i18n.t === 'function') {
    return i18n.t(text, vars)
  }
  return vars
    ? text.replace(/\{([^{}]+)\}/g, (placeholder, key: string) =>
        Object.hasOwn(vars, key) ? String(vars[key]) : placeholder
      )
    : text
}

// Reach full turn at the edge of the face, even when the pointer moves over the row label.
const ROW_GAZE_SPAN = 0.5

export type BotRowLayout = 'expanded' | 'pinned' | 'collapsed'

interface BotListItemProps {
  bot: Bot
  source?: string
  status: BotStatus
  motion: HermesAvatarMotion
  last: ChatMessage | undefined
  localPreviewOnly?: boolean
  typing: boolean
  activity?: BotActivity
  liveLabel?: string
  approvalPending?: boolean
  subagentCount?: number
  selected: boolean
  layout?: BotRowLayout
  onSelect: (botId: string) => void
}

function activityPhrase(activity: BotActivity | undefined, translate: TFn = fallbackT): string {
  if (!activity) return ''
  const emoji = activity.emoji ? `${activity.emoji} ` : ''
  if (activity.text) return `${emoji}${translate(activity.text)}`
  if (activity.busy) return `${emoji}${translate('Working…')}`
  return ''
}

function previewParts(
  last: ChatMessage | undefined,
  translate: TFn = fallbackT
): { authorName?: string; body: string; isRelay: boolean } {
  if (!last) return { body: '', isRelay: false }
  const raw = last.text.trim()
  const summary = formatHermesBotRelaySummary(raw, last.botAuthor)
  const fallback =
    (last.attachments?.length ? `📎 ${last.attachments[0]!.name}` : '') ||
    (last.media?.length ? translate('图片或附件') : '')
  if (summary.botAuthor?.isBot) {
    return {
      authorName: summary.botAuthor.name,
      body: summary.text || fallback,
      isRelay: true
    }
  }
  const body = raw || fallback
  return {
    body: last.role === 'user' ? translate('You: {text}', { text: body }) : body,
    isRelay: false
  }
}

/** One line under the name: latest message or attachment preview. */
export function previewText(last: ChatMessage | undefined): string {
  const parts = previewParts(last)
  if (parts.isRelay && parts.authorName) {
    return parts.body ? `${parts.authorName}: ${parts.body}` : parts.authorName
  }
  return parts.body
}

function showTipPopover(el: HTMLElement | null, source: HTMLElement): void {
  if (!el) return
  try {
    if (el.isConnected && !el.matches(':popover-open')) {
      el.showPopover({ source } as Parameters<HTMLElement['showPopover']>[0])
    }
  } catch {
    // Ignore unsupported or detached popover state errors.
  }
}

function hideTipPopover(el: HTMLElement | null): void {
  if (!el) return
  try {
    if (el.matches(':popover-open')) el.hidePopover()
  } catch {
    // Ignore unsupported or detached popover state errors.
  }
}

function sameBotVisual(a: Bot, b: Bot): boolean {
  if (a === b) return true
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.emoji === b.emoji &&
    a.avatar === b.avatar &&
    a.avatarShape === b.avatarShape &&
    a.avatarColor === b.avatarColor &&
    a.avatarEyeColor === b.avatarEyeColor &&
    a.platformId === b.platformId &&
    a.groupId === b.groupId &&
    a.activeAccountId === b.activeAccountId &&
    a.activeSessionId === b.activeSessionId &&
    a.createdAt === b.createdAt &&
    a.hermesFace === b.hermesFace &&
    a.hermesPreview?.sessionId === b.hermesPreview?.sessionId &&
    a.hermesPreview?.text === b.hermesPreview?.text &&
    a.hermesPreview?.createdAt === b.hermesPreview?.createdAt &&
    sameBotAuthor(a.hermesPreview?.botAuthor, b.hermesPreview?.botAuthor)
  )
}

export function sameLastPreview(prev: BotListItemProps, next: BotListItemProps): boolean {
  if (prev.last === next.last) return true
  if ((next.layout ?? 'expanded') !== 'expanded') return true
  const prevActive = Boolean(prev.liveLabel || (prev.subagentCount ?? 0) > 0)
  const nextActive = Boolean(next.liveLabel || (next.subagentCount ?? 0) > 0)
  if (prevActive && nextActive) return true
  return (
    prev.last?.role === next.last?.role &&
    prev.last?.createdAt === next.last?.createdAt &&
    sameBotAuthor(prev.last?.botAuthor, next.last?.botAuthor) &&
    Boolean(prev.last?.text.trim()) === Boolean(next.last?.text.trim()) &&
    previewText(prev.last).slice(0, 600) === previewText(next.last).slice(0, 600)
  )
}

export function areBotListItemPropsEqual(prev: BotListItemProps, next: BotListItemProps): boolean {
  return (
    prev.source === next.source &&
    prev.localPreviewOnly === next.localPreviewOnly &&
    prev.status === next.status &&
    prev.motion === next.motion &&
    prev.typing === next.typing &&
    prev.liveLabel === next.liveLabel &&
    prev.approvalPending === next.approvalPending &&
    (prev.subagentCount ?? 0) === (next.subagentCount ?? 0) &&
    prev.selected === next.selected &&
    (prev.layout ?? 'expanded') === (next.layout ?? 'expanded') &&
    prev.onSelect === next.onSelect &&
    (prev.activity === next.activity || (
      prev.activity?.emoji === next.activity?.emoji &&
      prev.activity?.text === next.activity?.text &&
      prev.activity?.busy === next.activity?.busy
    )) &&
    sameBotVisual(prev.bot, next.bot) &&
    sameBotAuthor(prev.bot.hermesPreview?.botAuthor, next.bot.hermesPreview?.botAuthor) &&
    sameLastPreview(prev, next)
  )
}

export const BotListItem = memo(function BotListItem({
  bot,
  source,
  status,
  motion,
  last,
  localPreviewOnly,
  typing,
  activity,
  liveLabel,
  approvalPending,
  subagentCount = 0,
  selected,
  layout = 'expanded',
  onSelect
}: BotListItemProps) {
  const t = useT()
  const renameBot = useBotStore((s) => s.renameBot)
  const removeBot = useBotStore((s) => s.removeBot)
  const groups = useBotStore((s) => s.groups)
  const moveBotToGroup = useBotStore((s) => s.moveBotToGroup)
  const pinned = useBotStore(state => sidebarLeader(state.bots, state.accounts)?.id === bot.id)
  const togglePinBot = useBotStore((s) => s.togglePinBot)
  const [menuOpen, setMenuOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [deleteError, setDeleteError] = useState<string>()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const [avatarEditorMounted, setAvatarEditorMounted] = useState(false)
  const [pokeSignal, setPokeSignal] = useState(0)
  const gazeHandlerRef = useRef<((next: [number, number] | null) => void) | null>(null)
  const lastGazeRef = useRef<[number, number] | null>(null)
  const markRectRef = useRef<DOMRect | null>(null)
  const detachRectInvalidationRef = useRef<(() => void) | null>(null)
  const rowRef = useRef<HTMLButtonElement>(null)
  const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearPrefetchTimer = () => {
    if (prefetchTimerRef.current !== null) {
      clearTimeout(prefetchTimerRef.current)
      prefetchTimerRef.current = null
    }
  }

  const detachRectInvalidation = () => {
    detachRectInvalidationRef.current?.()
    detachRectInvalidationRef.current = null
  }

  const attachRectInvalidation = () => {
    if (detachRectInvalidationRef.current || typeof window === 'undefined') return
    const invalidate = () => { markRectRef.current = null }
    window.addEventListener('scroll', invalidate, { capture: true, passive: true })
    window.addEventListener('resize', invalidate, { passive: true })
    detachRectInvalidationRef.current = () => {
      window.removeEventListener('scroll', invalidate, true)
      window.removeEventListener('resize', invalidate)
    }
  }

  useEffect(() => {
    if (selected) clearPrefetchTimer()
  }, [selected])

  useEffect(() => {
    markRectRef.current = null
  }, [layout])

  useEffect(() => () => {
    clearPrefetchTimer()
    detachRectInvalidation()
  }, [])

  const focusTip = useRef<HTMLSpanElement>(null)
  const rowName = source ? `${bot.name} · ${source}` : bot.name
  const sourceLine = source && <span className="block w-full text-[11px] leading-4 text-ink-secondary wrap-anywhere">{source}</span>

  // A remote summary lacks a message ID, so it cannot prove it is visible.
  const remote = localPreviewOnly ? undefined : bot.hermesPreview
  const subagentNote = subagentCount > 0 ? t('{count} 项子代理任务', { count: subagentCount }) : undefined
  const localizedLiveLabel = liveLabel && liveLabel !== 'Thinking' && liveLabel !== 'Compressing' ? t(liveLabel) : liveLabel
  const activeLabel = localizedLiveLabel && subagentNote ? `${localizedLiveLabel} · ${subagentNote}` : localizedLiveLabel ?? subagentNote
  const hasRemoteContent = Boolean(remote && (remote.text.trim() || remote.botAuthor?.isBot))
  const remoteMatchesLast = Boolean(
    hasRemoteContent &&
    remote &&
    last &&
    remote.createdAt === last.createdAt &&
    sameBotAuthor(remote.botAuthor, last.botAuthor) &&
    previewTextMatchesMessage(remote.text, last)
  )
  const remoteNewerThanLast = Boolean(hasRemoteContent && remote && last && remote.createdAt > last.createdAt)
  const showRemote = Boolean(hasRemoteContent && remote && !remoteMatchesLast && (!selected || !last || remoteNewerThanLast) && !activeLabel && !typing && !activityPhrase(activity, t) &&
    (!bot.activeSessionId || remote.sessionId === bot.activeSessionId)
    && (!last || remote.createdAt >= last.createdAt))
  const previewModel = useMemo(() => {
    if (activeLabel) return { authorName: undefined, bodyText: activeLabel }
    if (showRemote && remote) {
      const summary = formatHermesBotRelaySummary(remote.text, remote.botAuthor)
      return {
        authorName: summary.botAuthor?.name,
        bodyText: summary.botAuthor ? summary.text : remote.text
      }
    }
    const parts = previewParts(last, t)
    return {
      authorName: parts.isRelay ? parts.authorName : undefined,
      bodyText: parts.body
    }
  }, [activeLabel, showRemote, remote, last, t])
  const { authorName, bodyText } = previewModel
  const useMarkdownPreview = !activeLabel && Boolean((showRemote && bodyText.trim()) || (last?.role === 'bot' && bodyText.trim()))
  const previewSnippet = useMemo(
    () => (useMarkdownPreview ? bodyText.slice(0, 600) : ''),
    [useMarkdownPreview, bodyText]
  )
  const markdownPreview = useMemo(
    () => (useMarkdownPreview ? <MarkdownPreview text={previewSnippet} /> : null),
    [useMarkdownPreview, previewSnippet]
  )
  const hasPreview = Boolean(activeLabel || authorName || bodyText)
  const live = Boolean(activityPhrase(activity, t))
  const isWorking = typing || live
  // Only a bot created a moment ago rises into the list; startup stays still.
  const [fresh] = useState(() => Date.now() - bot.createdAt < 3000)

  // The canvas jumps. Its inline-flex parent stays at the landing position.
  const faceRect = (row: HTMLElement) => {
    const mark = row.querySelector('.hermes-face')
    return (mark?.parentElement ?? mark)?.getBoundingClientRect() ?? null
  }

  const handlePointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === 'touch') return
    const handler = gazeHandlerRef.current
    if (!handler) return
    let rect = markRectRef.current
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      rect = faceRect(e.currentTarget)
      if (!rect) return
      markRectRef.current = rect
    }
    const next = computeGazeFromRect(rect, { x: e.clientX, y: e.clientY }, ROW_GAZE_SPAN)
    const previous = lastGazeRef.current
    if (previous && previous[0] === next[0] && previous[1] === next[1]) return
    lastGazeRef.current = next
    handler(next)
  }

  const handlePointerEnter = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType !== 'touch') {
      markRectRef.current = faceRect(e.currentTarget)
      attachRectInvalidation()
    }
    if (e.pointerType === 'touch' || selected || bot.platformId !== 'hermes' || !bot.hermesFace || bot.hermesProfileMissing) return
    clearPrefetchTimer()
    prefetchTimerRef.current = setTimeout(() => {
      prefetchTimerRef.current = null
      void useBotStore.getState().prefetchHermesSession?.(bot.id)
    }, 120)
  }

  // Releasing or cancelling the pointer lets the face settle back into the sidebar resting pose.
  const handlePointerLeave = () => {
    clearPrefetchTimer()
    detachRectInvalidation()
    markRectRef.current = null
    if (lastGazeRef.current !== null) {
      lastGazeRef.current = null
      gazeHandlerRef.current?.(null)
    }
  }

  const handleSelect = () => {
    clearPrefetchTimer()
    setPokeSignal((n) => n + 1)
    enterBotChat(bot.id, onSelect)
  }

  const isPinnedTile = layout === 'pinned'
  const isCollapsedRail = layout === 'collapsed'
  const approvalNotice = approvalPending && status !== 'offline' && status !== 'error' ? (
    <span className={cn('inline-flex w-fit items-center gap-0.5 whitespace-nowrap rounded-md bg-status-attention/15 px-1.5 font-medium text-status-attention-ink',
      isCollapsedRail ? 'text-[10px] leading-4' : 'text-[11px] leading-[17px]')}>
      {!isCollapsedRail && <ShieldAlert className="size-3" aria-hidden />}
      {t('待审批')}
    </span>
  ) : null

  const body = isPinnedTile ? (
    <>
      <div className="relative flex shrink-0 items-center justify-center pt-1">
        <BotAvatar
          emoji={bot.emoji}
          seed={bot.id}
          hermesFace={bot.hermesFace}
          avatar={bot.avatar}
          avatarShape={bot.avatarShape}
          avatarColor={bot.avatarColor}
          avatarEyeColor={bot.avatarEyeColor}
          platformId={bot.platformId}
          status={status}
          hermesMotion={motion}
          isWorking={isWorking}
          gazeHandlerRef={gazeHandlerRef}
          pokeSignal={pokeSignal}
          size="xl"
          ringClassName="ring-canvas"
        />
      </div>
      <span className="mt-1.5 block w-full shrink-0 truncate text-center text-[12px] leading-5 font-medium text-ink">
        {bot.name}
      </span>
      {sourceLine}
      {approvalNotice}
    </>
  ) : isCollapsedRail ? (
    <>
      <div className="relative flex items-center justify-center">
        <BotAvatar
          emoji={bot.emoji}
          seed={bot.id}
          hermesFace={bot.hermesFace}
          avatar={bot.avatar}
          avatarShape={bot.avatarShape}
          avatarColor={bot.avatarColor}
          avatarEyeColor={bot.avatarEyeColor}
          platformId={bot.platformId}
          status={status}
          hermesMotion={motion}
          isWorking={isWorking}
          gazeHandlerRef={gazeHandlerRef}
          pokeSignal={pokeSignal}
          size="md"
          ringClassName="ring-canvas"
        />
      </div>
      {approvalNotice}
    </>
  ) : (
    <>
      <BotAvatar
        emoji={bot.emoji}
        seed={bot.id}
        hermesFace={bot.hermesFace}
        avatar={bot.avatar}
        avatarShape={bot.avatarShape}
        avatarColor={bot.avatarColor}
        avatarEyeColor={bot.avatarEyeColor}
        platformId={bot.platformId}
        status={status}
        hermesMotion={motion}
        isWorking={isWorking}
        gazeHandlerRef={gazeHandlerRef}
        pokeSignal={pokeSignal}
        size="md"
        ringClassName="ring-canvas"
      />
      <span className="min-w-0 flex-1">
        {renaming ? (
          <InlineEdit
            value={bot.name}
            label={t('Bot name')}
            className="-ml-1.5 text-[14px]"
            onCommit={(name) => renameBot(bot.id, name)}
            onDone={restoreFocus => {
              setRenaming(false)
              if (restoreFocus) requestAnimationFrame(() => rowRef.current?.focus())
            }}
          />
        ) : (
          <span className="block truncate text-[13.5px] leading-5 font-medium text-ink">{bot.name}</span>
        )}
        {sourceLine}
        {(!liveLabel ? approvalNotice : null) ?? (hasPreview ? (
          <span
            data-bot-activity={activeLabel ? '' : undefined}
            className={cn(
              'block truncate text-[12px] leading-[17px]',
              status === 'attention' && activeLabel ? 'text-status-attention-ink' : 'text-ink-muted'
            )}
          >
            {activeLabel ? (
              liveLabel === 'Thinking' || liveLabel === 'Compressing'
                ? <><ThinkingPhrase botId={bot.id} compressing={liveLabel === 'Compressing'} />{subagentNote && ` · ${subagentNote}`}</>
                : activeLabel
            ) : (
              <>
                {authorName && (
                  <span className="font-medium text-ink-secondary">
                    {bodyText ? `${authorName}: ` : authorName}
                  </span>
                )}
                {useMarkdownPreview ? markdownPreview : bodyText}
              </>
            )}
          </span>
        ) : status === 'offline' ? (
          <span className="block truncate text-[12px] leading-[17px] text-ink-faint">
            {t('Offline')}
          </span>
        ) : null)}
      </span>
    </>
  )

  const rowHover = selected ? 'bg-raised' : 'group-hover:bg-ink/[0.05]'
  const rowClass = isPinnedTile
    ? cn(
        'press flex min-h-[92px] w-full flex-col items-center justify-center rounded-xl bg-[var(--tile)] px-2 pb-1 pt-1.5 transition-colors duration-150',
        selected
          ? '[--tile:var(--color-raised)]'
          : '[--tile:var(--color-panel)] hover:[--tile:color-mix(in_srgb,var(--color-ink)_6%,var(--color-panel))]',
        menuOpen && !selected && '[--tile:var(--color-raised)]'
      )
    : isCollapsedRail
      ? cn(
          'press flex min-h-11 w-11 flex-col items-center justify-center gap-0.5 rounded-xl py-1 transition-colors duration-[120ms]',
          rowHover
        )
      : cn(
          'flex min-h-[49px] w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 pr-3 text-left transition-colors duration-150',
          rowHover,
          menuOpen && !selected && 'bg-ink/[0.05]'
        )

  return (
    <div
      className={cn('group relative', isCollapsedRail && 'flex w-full justify-center', fresh && 'animate-step-in')}
      onPointerEnter={handlePointerEnter}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onPointerCancel={handlePointerLeave}
      onContextMenu={(event) => {
        if (renaming) return
        event.preventDefault()
        setMenuOpen(true)
      }}
    >
      {renaming && !isPinnedTile && !isCollapsedRail ? (
        <div className={rowClass}>{body}</div>
      ) : (
        <button
          ref={rowRef}
          type="button"
          data-bot-row
          title={isCollapsedRail ? `${rowName}${approvalNotice ? ` · ${t('待审批')}` : ''}` : undefined}
          aria-label={isCollapsedRail ? (approvalNotice ? t('{name}，待审批', { name: rowName }) : rowName) : undefined}
          onFocus={event => {
            if (event.currentTarget.matches(':focus-visible')) showTipPopover(focusTip.current, event.currentTarget)
          }}
          onBlur={() => hideTipPopover(focusTip.current)}
          onKeyDown={event => { if (event.key === 'Escape') hideTipPopover(focusTip.current) }}
          onClick={handleSelect}
          aria-current={selected ? 'page' : undefined}
          className={rowClass}
        >
          {body}
        </button>
      )}

      {isCollapsedRail && source && (
        <span ref={focusTip} popover="manual" aria-hidden="true"
          className="pointer-events-none fixed inset-auto m-0 ml-2 max-w-48 rounded-md bg-ink px-2 py-1 text-xs text-canvas shadow-pop wrap-anywhere [position-area:right]">
          {rowName}
        </span>
      )}

      {!renaming && (
        <Menu
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open)
            if (!open) setConfirmDelete(false)
          }}
        >
          <MenuTrigger
            aria-label={`Actions for ${rowName}`}
            className={cn(
              'press-icon absolute grid size-6 place-items-center rounded-full text-ink-secondary',
              isCollapsedRail && 'sr-only focus-visible:not-sr-only',
              isPinnedTile ? 'top-1.5 right-1.5' : 'top-1/2 right-2 size-7 -translate-y-1/2',
              'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100',
              'hover:bg-active hover:text-ink data-[state=open]:bg-active'
            )}
          >
            <MoreHorizontal className="size-3.5" />
          </MenuTrigger>
          <MenuContent align="start" side="bottom" className="min-w-48">
            <MenuItem onSelect={() => togglePinBot(bot.id)}>
              {pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />} {pinned ? t('Unpin') : t('Pin')}
            </MenuItem>
            {!isCollapsedRail && !isPinnedTile && <MenuItem onSelect={() => setRenaming(true)}>
              <Pencil aria-hidden /> {t('Rename')}
            </MenuItem>}
            <MenuItem onSelect={() => {
              setAvatarEditorMounted(true)
              setAvatarEditorOpen(true)
            }}>
              <Palette aria-hidden /> {t('Bot appearance')}
            </MenuItem>
            {groups.length > 1 && (
              <>
                <MenuSeparator />
                <MenuLabel>{t('Move to section')}</MenuLabel>
                {groups
                  .filter((g) => g.id !== bot.groupId)
                  .map((g) => (
                    <MenuItem key={g.id} onSelect={() => moveBotToGroup(bot.id, g.id)}>
                      <FolderInput aria-hidden /> {g.name || t('Unallocated')}
                    </MenuItem>
                  ))}
              </>
            )}
            <MenuSeparator />
            <MenuItem
              danger
              className={cn(confirmDelete && 'bg-status-error/10 data-[highlighted]:bg-status-error/15')}
              onSelect={(event) => {
                if (!confirmDelete) {
                  event.preventDefault()
                  setConfirmDelete(true)
                  return
                }
                setDeleteError(undefined)
                void removeBot(bot.id).catch(() => setDeleteError(t('本地凭据清理失败，Bot 已保留，请重试删除。')))
              }}
            >
              <Trash2 aria-hidden /> {confirmDelete ? t('Click again to delete') : t('Delete bot')}
            </MenuItem>
          </MenuContent>
        </Menu>
      )}

      {deleteError && <p role="alert" className="px-2 text-xs text-status-error">{deleteError}</p>}
      {(avatarEditorOpen || avatarEditorMounted) && (
        <BotAvatarEditorDialog bot={bot} open={avatarEditorOpen} onOpenChange={setAvatarEditorOpen} onCloseAutoFocus={event => {
          event.preventDefault()
          rowRef.current?.focus()
        }} />
      )}
    </div>
  )
}, areBotListItemPropsEqual)
