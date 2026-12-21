import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent
} from 'react'
import {
  AlertCircle,
  ArrowUp,
  CornerDownRight,
  FileText,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  RotateCw,
  Square,
  Users,
  X
} from 'lucide-react'
import type {
  HermesGroupChat,
  HermesGroupChatMember
} from '@shared/ipc'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { formatBytes, initials } from '@/lib/format'
import { localizeText, t as translateStatic } from '@/lib/i18n'
import type { Bot } from '@/types'
import { findBotForGroupMember, memberHandleOf, useGroupT } from './groupFormat'
import type { GroupDraftAttachment, GroupReplyTarget } from '@/store/hermesGroupChats'

export interface GroupPendingSend {
  eventId: string
  text: string
  status: 'sending' | 'uncertain'
  error?: string
}

export interface GroupComposerProps {
  room: HermesGroupChat
  group?: string
  bots: Bot[]
  value: string
  onChange: (next: string) => void
  disabled?: boolean
  classic?: boolean
  disbanded?: boolean
  canSend?: boolean
  canUploadAttachment?: boolean
  working?: boolean
  stopping?: boolean
  pendingSend?: GroupPendingSend
  replyTo?: GroupReplyTarget | null
  onClearReply?: () => void
  attachments?: GroupDraftAttachment[]
  onAddFiles?: (files: File[]) => void
  onRemoveAttachment?: (id: string) => void
  onSend: () => void
  onRetryPending?: () => void
  onDiscardPending?: () => void
  onStop?: () => void
  error?: string
}

export interface GroupMentionOption {
  id: string
  handle: string
  label: string
  subtitle: string
  isAll?: boolean
  member?: HermesGroupChatMember
}

export interface MentionMatch {
  start: number
  end: number
  query: string
  existingHandle?: string
}

const MENTION_BOUNDARY = /[\s([{"'，。、：；！？]/

/** Detect an active `@query` mention token directly preceding the caret. */
export function detectMentionQuery(
  text: string, caret: number, members: readonly HermesGroupChatMember[] = []
): MentionMatch | null {
  const clamped = Math.max(0, Math.min(caret, text.length))
  const before = text.slice(0, clamped)
  const atIndex = before.lastIndexOf('@')
  if (atIndex < 0) return null
  if (atIndex > 0 && !MENTION_BOUNDARY.test(before[atIndex - 1]!)) return null
  const query = before.slice(atIndex + 1)
  if (/\s/.test(query) || query.includes('@')) return null
  // In an existing mention replace the full handle, never consume unrelated text after the caret.
  const handles = ['all', ...members.map(memberHandleOf)].sort((a, b) => b.length - a.length)
  const existingHandle = handles.find(handle => {
    const end = atIndex + 1 + handle.length
    return handle && end >= clamped && text.slice(atIndex + 1, end).toLowerCase() === handle.toLowerCase() &&
      (end === text.length || /[\s\p{P}]/u.test(text[end]!))
  })
  if (!existingHandle) return { start: atIndex, end: clamped, query }
  const end = atIndex + 1 + existingHandle.length
  return { start: atIndex, end, query, existingHandle }
}

/** Build and filter `@` mention candidates (`@all` + room members). */
export function filterGroupMentionOptions(
  members: readonly HermesGroupChatMember[],
  query: string
): GroupMentionOption[] {
  const needle = query.trim().toLowerCase()
  const options: GroupMentionOption[] = []

  const allMatches =
    !needle ||
    'all'.includes(needle) ||
    'everyone'.includes(needle) ||
    'all members'.includes(needle) ||
    '全部成员'.includes(needle) ||
    '全员'.includes(needle)
  if (allMatches) {
    options.push({
      id: '__all__',
      handle: 'all',
      label: translateStatic('全部成员'),
      subtitle: '@all',
      isAll: true
    })
  }

  for (const member of members) {
    const handle = memberHandleOf(member)
    if (!handle) continue
    const matches =
      !needle ||
      handle.toLowerCase().includes(needle) ||
      member.name.toLowerCase().includes(needle) ||
      (member.profile?.toLowerCase().includes(needle) ?? false)
    if (!matches) continue
    options.push({
      id: member.id,
      handle,
      label: member.name,
      subtitle: `@${handle}`,
      member
    })
  }

  return options
}

/** Replace the detected `@query` range with `@handle ` and compute next caret position. */
export function insertMentionText(
  text: string,
  range: Pick<MentionMatch, 'start' | 'end' | 'existingHandle'>,
  handle: string
): { nextText: string; nextCaret: number } {
  const keepSeparator = range.existingHandle && range.end < text.length
  const inserted = `@${handle}${keepSeparator ? '' : ' '}`
  const nextText = text.slice(0, range.start) + inserted + text.slice(range.end)
  const skipSpace = keepSeparator && text[range.end] === ' ' ? 1 : 0
  return { nextText, nextCaret: range.start + inserted.length + skipSpace }
}

export function GroupComposer({
  room,
  group,
  bots,
  value,
  onChange,
  disabled = false,
  classic = false,
  disbanded = false,
  canSend = true,
  canUploadAttachment = true,
  working = false,
  stopping = false,
  pendingSend,
  replyTo,
  onClearReply,
  attachments = [],
  onAddFiles,
  onRemoveAttachment,
  onSend,
  onRetryPending,
  onDiscardPending,
  onStop,
  error
}: GroupComposerProps) {
  const t = useGroupT()
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const mentionMenuId = useId()

  const [focused, setFocused] = useState(false)
  const [multiline, setMultiline] = useState(false)
  const [caret, setCaret] = useState<number>(value.length)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [dismissedAt, setDismissedAt] = useState<number | null>(null)
  const pendingCaretRef = useRef<number | null>(null)

  const readOnly = classic || disbanded || !canSend
  const uncertainPending = pendingSend?.status === 'uncertain'
  const sendingPending = pendingSend?.status === 'sending'
  const inputLocked = disabled || uncertainPending || sendingPending

  const effectiveCaret = Math.min(caret, value.length)
  const mentionMatch = useMemo(() => {
    if (readOnly || inputLocked || !focused) return null
    const match = detectMentionQuery(value, effectiveCaret, room.members)
    if (!match || dismissedAt === match.start) return null
    return match
  }, [readOnly, inputLocked, focused, value, effectiveCaret, dismissedAt, room.members])

  const mentionOptions = useMemo(() => {
    if (!mentionMatch) return []
    const options = filterGroupMentionOptions(room.members, mentionMatch.query)
    // Keep the current recipient selected when the caret is immediately after @.
    const index = options.findIndex(option => option.handle === mentionMatch.existingHandle)
    if (index > 0) options.unshift(...options.splice(index, 1))
    return options
  }, [mentionMatch, room.members, t])
  const activeMention = mentionOptions[mentionIndex] ?? mentionOptions[0]
  const mentionOpen = Boolean(mentionMatch && mentionOptions.length > 0 && activeMention)

  // Reset mention selection when room changes or query changes.
  useEffect(() => {
    setMentionIndex(0)
  }, [room.roomId, mentionMatch?.query, mentionMatch?.start, mentionMatch?.existingHandle])

  // Restore caret right after inserting a mention.
  useLayoutEffect(() => {
    if (pendingCaretRef.current === null) return
    const nextCaret = pendingCaretRef.current
    pendingCaretRef.current = null
    const el = textareaRef.current
    if (el && typeof el.setSelectionRange === 'function') {
      el.focus()
      el.setSelectionRange(nextCaret, nextCaret)
    }
    setCaret(nextCaret)
  }, [value])

  // Focus composer when requested globally (matching private Composer.tsx).
  useLayoutEffect(() => {
    if (readOnly || typeof window === 'undefined') return
    const focus = () => textareaRef.current?.focus()
    window.addEventListener('hermes-bot:focus-composer', focus)
    return () => window.removeEventListener('hermes-bot:focus-composer', focus)
  }, [readOnly])

  // Observe textarea height to adjust composer shell corner radius.
  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) {
        setMultiline((entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height) > 40)
      }
    })
    observer.observe(textarea, { box: 'border-box' })
    return () => observer.disconnect()
  }, [readOnly])

  useEffect(() => {
    if (activeMention && typeof document !== 'undefined') {
      document.getElementById(`${mentionMenuId}-${activeMention.id}`)?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [activeMention, mentionMenuId])

  if (readOnly) {
    return (
      <div
        data-group-readonly-bar=""
        className="relative z-10 shrink-0 border-t border-line bg-main px-6 py-3.5"
      >
        <div className="mx-auto flex max-w-[820px] items-center justify-center gap-2 rounded-xl border border-line bg-surface/80 px-4 py-2 text-[13px] text-ink-secondary">
          <span>
            {disbanded
              ? t('该群聊已解散，当前仅可查看历史消息。')
              : classic
                ? t('经典只读群聊，仅支持查看镜像历史消息。')
                : t('当前网关不支持在此群聊发送消息。')}
          </span>
        </div>
      </div>
    )
  }

  const hasReadyAttachments = attachments.some(att => att.status === 'ready')
  const hasUploadingAttachments = attachments.some(att => att.status === 'uploading')
  const hasErrorAttachments = attachments.some(att => att.status === 'error')
  const hasContent = value.trim().length > 0 || hasReadyAttachments
  const canSubmit = Boolean(
    canSend &&
      !inputLocked &&
      hasContent &&
      !hasUploadingAttachments &&
      !hasErrorAttachments
  )
  const expanded = multiline || attachments.length > 0 || Boolean(replyTo)

  const chooseMention = (option: GroupMentionOption) => {
    if (!mentionMatch) return
    const { nextText, nextCaret } = insertMentionText(value, mentionMatch, option.handle)
    if (value === nextText) {
      textareaRef.current?.setSelectionRange(nextCaret, nextCaret)
      setCaret(nextCaret)
      setDismissedAt(mentionMatch.start)
      return
    }
    pendingCaretRef.current = nextCaret
    setDismissedAt(null)
    setMentionIndex(0)
    onChange(nextText)
  }

  const syncCaretFromElement = (el: HTMLTextAreaElement) => {
    setCaret(el.selectionStart ?? el.value.length)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.nativeEvent?.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.keyCode === 229 ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey
    ) {
      return
    }

    if (mentionOpen && activeMention) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        const currentIdx = mentionOptions.indexOf(activeMention)
        setMentionIndex((currentIdx + step + mentionOptions.length) % mentionOptions.length)
        return
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
        event.preventDefault()
        chooseMention(activeMention)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setDismissedAt(mentionMatch?.start ?? null)
        return
      }
    }

    if (event.key === 'Escape' && replyTo && onClearReply) {
      event.preventDefault()
      onClearReply()
      return
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (event.repeat || !canSubmit) return
      onSend()
    }
  }

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!canUploadAttachment || !onAddFiles || inputLocked) return
    const files = Array.from(event.clipboardData?.files ?? [])
    if (files.length > 0) {
      onAddFiles(files)
      if (!event.clipboardData?.getData('text/plain')) {
        event.preventDefault()
      }
    }
  }

  return (
    <div className="relative z-10 -mt-3 shrink-0 px-6 pt-5 pb-5 before:pointer-events-none before:absolute before:inset-x-0 before:top-0 before:h-6 before:bg-gradient-to-b before:from-transparent before:via-main/88 before:to-main">
      <div className="relative mx-auto max-w-[820px] px-2">
        {mentionOpen && (
          <ul
            role="listbox"
            id={mentionMenuId}
            aria-label={t('提及群聊成员')}
            data-group-mention-menu=""
            className="absolute inset-x-2 bottom-full z-20 mb-2 max-h-60 overflow-y-auto rounded-xl border border-line bg-main p-1 shadow-pop"
          >
            {mentionOptions.map(option => {
              const selected = option === activeMention
              const bot = option.member ? findBotForGroupMember(option.member, bots, undefined, group) : undefined
              return (
                <li
                  key={option.id}
                  role="option"
                  id={`${mentionMenuId}-${option.id}`}
                  aria-selected={selected}
                >
                  <button
                    type="button"
                    tabIndex={-1}
                    onPointerDown={event => event.preventDefault()}
                    onClick={() => chooseMention(option)}
                    className={cn(
                      'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-hover',
                      selected && 'bg-hover'
                    )}
                  >
                    {option.isAll ? (
                      <span
                        aria-hidden
                        className="grid size-6 shrink-0 place-items-center rounded-full bg-accent-50 text-accent-600"
                      >
                        <Users className="size-3.5" />
                      </span>
                    ) : bot ? (
                      <BotAvatar
                        seed={bot.id}
                        hermesFace={bot.hermesFace}
                        avatar={bot.avatar}
                        avatarShape={bot.avatarShape}
                        avatarColor={bot.avatarColor}
                        avatarEyeColor={bot.avatarEyeColor}
                        platformId={bot.platformId}
                        size="xs"
                        showStatusDot={false}
                        isStatic
                      />
                    ) : (
                      <span
                        aria-hidden
                        className="grid size-6 shrink-0 place-items-center rounded-full bg-sunken text-[10px] font-semibold text-ink-secondary ring-1 ring-line"
                      >
                        {initials(option.label)}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                      {option.label}
                    </span>
                    <span className="shrink-0 font-mono text-[11.5px] text-ink-muted">
                      {option.subtitle}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}

        {uncertainPending && (
          <div
            role="alert"
            data-group-pending-send="uncertain"
            className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-attention/30 bg-status-attention/10 px-3 py-2 text-[12.5px] text-ink"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertCircle
                className="mt-0.5 size-4 shrink-0 text-status-attention-ink"
                aria-hidden
              />
              <div className="min-w-0">
                <p className="font-medium text-ink">
                  {t('上一条消息发送结果尚未确认，已锁定输入以防重复发送')}
                </p>
                {pendingSend?.error && (
                  <p className="mt-0.5 text-[11.5px] text-ink-secondary [overflow-wrap:anywhere]">
                    {localizeText(pendingSend.error)}
                  </p>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {onDiscardPending && (
                <Button size="sm" variant="secondary" onClick={onDiscardPending}>
                  {t('放弃')}
                </Button>
              )}
              {onRetryPending && (
                <Button size="sm" variant="primary" onClick={onRetryPending}>
                  <RotateCw className="size-3.5" aria-hidden />
                  {t('原 ID 重试')}
                </Button>
              )}
            </div>
          </div>
        )}

        {sendingPending && (
          <p role="status" data-group-pending-send="sending" className="mb-2 px-2 text-[12px] text-ink-secondary">
            {t('正在发送消息…')}
          </p>
        )}

        {error && (
          <p role="alert" data-group-composer-error="" className="mb-2 px-2 text-[12px] text-status-error [overflow-wrap:anywhere]">
            {localizeText(error)}
          </p>
        )}

        <div
          className={cn(
            'composer-shell bg-composer p-2 ring-[0.5px] ring-ink/10 shadow-composer transition-[border-radius,box-shadow] duration-200',
            expanded ? 'rounded-[18px]' : 'rounded-[22px]',
            'hover:ring-ink/[0.22] focus-within:ring-ink/[0.22]',
            inputLocked && 'opacity-75'
          )}
        >
          {replyTo && (
            <div
              data-group-reply-banner=""
              className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-line bg-sunken/50 px-2.5 py-1.5 text-[12px]"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <CornerDownRight className="size-3.5 shrink-0 text-accent-600" aria-hidden />
                <span className="shrink-0 font-medium text-ink-secondary">
                  {replyTo.handle
                    ? t('回复 {author} (@{handle})：', { author: replyTo.author, handle: replyTo.handle })
                    : t('回复 {author}：', { author: replyTo.author })}
                </span>
                <span className="truncate text-ink">{replyTo.preview}</span>
              </div>
              {onClearReply && (
                <button
                  type="button"
                  aria-label={t('取消回复')}
                  disabled={inputLocked}
                  onClick={onClearReply}
                  className="press-icon grid size-5 shrink-0 place-items-center rounded-md text-ink-muted hover:bg-active hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <X className="size-3" />
                </button>
              )}
            </div>
          )}

          {attachments.length > 0 && (
            <ul
              aria-label={t('待发送附件')}
              data-group-composer-attachments=""
              className="flex max-h-[min(26vh,12rem)] flex-wrap gap-1.5 overflow-y-auto overscroll-contain px-1 pt-0.5 pb-1.5"
            >
              {attachments.map(att => {
                const isImage = att.mime.startsWith('image/')
                const isError = att.status === 'error'
                const isUploading = att.status === 'uploading'
                return (
                  <li
                    key={att.id}
                    className={cn(
                      'flex min-w-0 max-w-full items-center gap-2 rounded-xl border border-line/70 bg-hover/80 py-1 pr-1.5 pl-2 text-[12px]',
                      isError && 'border-status-error/40 bg-status-error/5'
                    )}
                  >
                    <span className="grid size-6 shrink-0 place-items-center rounded-lg bg-surface text-ink-secondary">
                      {isUploading ? (
                        <Loader2 className="size-3.5 animate-spin text-accent-600" aria-hidden />
                      ) : isImage ? (
                        <ImageIcon className="size-3.5 text-accent-600" aria-hidden />
                      ) : (
                        <FileText className="size-3.5" aria-hidden />
                      )}
                    </span>
                    <div className="min-w-0">
                      <span title={att.name} className="block max-w-40 truncate font-medium text-ink">
                        {att.name}
                      </span>
                      <span
                        className={cn(
                          'block text-[11px] tabular-nums',
                          isError ? 'text-status-error' : 'text-ink-muted'
                        )}
                      >
                        {isUploading
                          ? t('上传中…')
                          : isError
                            ? att.error ? localizeText(att.error) : t('上传失败')
                            : formatBytes(att.size)}
                      </span>
                    </div>
                    {onRemoveAttachment && (
                      <button
                        type="button"
                        aria-label={t('移除 {name}', { name: att.name })}
                        disabled={inputLocked}
                        onClick={() => onRemoveAttachment(att.id)}
                        className="press-icon grid size-5 shrink-0 place-items-center rounded-md text-ink-muted hover:bg-active hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <X className="size-3" />
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          )}

          <div className="flex items-end gap-1">
            {canUploadAttachment && onAddFiles && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  disabled={inputLocked}
                  onChange={event => {
                    const files = Array.from(event.target.files ?? [])
                    if (files.length) onAddFiles(files)
                    event.target.value = ''
                  }}
                />
                <IconButton
                  label={t('添加附件')}
                  size="sm"
                  disabled={inputLocked}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Paperclip />
                </IconButton>
              </>
            )}

            <textarea
              ref={textareaRef}
              data-chat-composer=""
              role="combobox"
              aria-expanded={mentionOpen}
              aria-autocomplete="list"
              aria-controls={mentionOpen ? mentionMenuId : undefined}
              aria-activedescendant={
                mentionOpen && activeMention ? `${mentionMenuId}-${activeMention.id}` : undefined
              }
              aria-label={t('给群聊 {name} 发消息', { name: room.name })}
              value={value}
              rows={1}
              disabled={inputLocked}
              onChange={event => {
                setDismissedAt(null)
                syncCaretFromElement(event.target)
                onChange(event.target.value)
              }}
              onSelect={event => syncCaretFromElement(event.currentTarget)}
              onClick={event => syncCaretFromElement(event.currentTarget)}
              onFocus={event => {
                setFocused(true)
                syncCaretFromElement(event.currentTarget)
              }}
              onBlur={() => setFocused(false)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder={
                uncertainPending
                  ? t('请先确认上一条消息的重试或放弃…')
                  : working
                    ? t('输入新消息，或点击右侧停止讨论…')
                    : t('在 {name} 发消息，输入 @ 可提及成员…', { name: room.name })
              }
              className="block max-h-[200px] min-h-7 min-w-0 flex-1 resize-none bg-transparent px-1.5 py-[3px] text-[14.5px] leading-[22px] text-ink outline-none [field-sizing:content] placeholder:text-ink-muted disabled:cursor-not-allowed"
            />

            {working && onStop && (
              <button
                type="button"
                disabled={stopping}
                onClick={onStop}
                aria-label={t('停止讨论')}
                title={t('停止讨论')}
                className="composer-action press-icon grid size-7 shrink-0 place-items-center rounded-full disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Square className="size-3 fill-current" />
              </button>
            )}

            {(hasContent || !working || !onStop) && (
              <button
                type="button"
                onClick={() => {
                  if (canSubmit) onSend()
                }}
                disabled={!canSubmit}
                aria-label={t('发送群聊消息')}
                title={t('发送 (Enter)')}
                className="composer-action press-icon grid size-7 shrink-0 place-items-center rounded-full"
              >
                <ArrowUp className="size-3.5" strokeWidth={2.25} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
