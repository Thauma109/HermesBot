import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import {
  AlertCircle,
  ArrowDown,
  Check,
  ChevronDown,
  Clock3,
  Copy,
  CornerDownRight,
  Download,
  Image as ImageIcon,
  Loader2,
  PauseCircle,
  RotateCw,
  Wrench
} from 'lucide-react'
import type {
  HermesGroupChat,
  HermesGroupChatAttachment,
  HermesGroupChatDownloadResult,
  HermesGroupChatDriverStatus,
  HermesGroupChatEvent,
  HermesGroupChatEventTool,
  HermesGroupChatMember,
  HermesGroupChatMemberActivity,
  HermesGroupChatPendingAction
} from '@shared/ipc'
import { ArkShieldVaultSvg } from '@/components/ui/ArkGlyphs'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { ChatFileCard } from '@/components/chat/ChatFileCard'
import { ImageLightbox } from '@/components/chat/ImageLightbox'
import { hasIntelligentUiFence } from '@/components/chat/markdownRenderer'
import { MarkdownText } from '@/components/chat/MarkdownText'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { downloadBlob } from '@/lib/blobDownload'
import { cn } from '@/lib/cn'
import { formatBytes, initials } from '@/lib/format'
import { localizeText, t as translateStatic, type TFn } from '@/lib/i18n'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot } from '@/types'
import {
  activePausedDiscussions,
  findBotForGroupMember,
  formatGroupTimestamp,
  groupRoomMemberHints,
  memberHandleOf,
  resolveGroupMember,
  useGroupT
} from './groupFormat'
import type { GroupReplyTarget } from '@/store/hermesGroupChats'

export interface GroupMessageFeedProps {
  room: HermesGroupChat
  group?: string
  events: HermesGroupChatEvent[]
  bots: Bot[]
  driverStatus?: HermesGroupChatDriverStatus
  leadMemberId?: string
  hasMore?: boolean
  loadingMore?: boolean
  classic?: boolean
  canStop?: boolean
  canContinue?: boolean
  canApprove?: boolean
  canRetry?: boolean
  busyActionKey?: string
  scrollToBottomSignal?: number
  onLoadMore?: () => void
  onReply?: (target: GroupReplyTarget) => void
  onContinue?: (discussionEventId: string) => void
  onStop?: () => void
  onApprove?: (action: HermesGroupChatPendingAction, choice: 'once' | 'deny') => void
  onRetryTask?: (action: HermesGroupChatPendingAction) => void
  onDownloadAttachment?: (
    eventId: string,
    attachment: HermesGroupChatAttachment
  ) => Promise<HermesGroupChatDownloadResult | undefined>
}

const STICKY_THRESHOLD_PX = 120

function buildReplyPreview(text: string | undefined, attachments?: readonly HermesGroupChatAttachment[]): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim()
  if (clean) return clean.length > 96 ? `${clean.slice(0, 96)}…` : clean
  if (attachments?.length) {
    const first = attachments[0]?.name
    if (attachments.length === 1 && first) return translateStatic('[附件] {name}', { name: first })
    if (attachments.length === 1) return translateStatic('[1 个附件]')
    return translateStatic('[{count} 个附件]', { count: attachments.length })
  }
  return ''
}

function triggerBase64Download(result: HermesGroupChatDownloadResult): void {
  if (typeof document === 'undefined' || !result.dataBase64) return
  const mime = result.mime || 'application/octet-stream'
  const filename = result.name || 'attachment'
  if (typeof atob === 'function' && typeof Blob !== 'undefined' && typeof URL?.createObjectURL === 'function') {
    try {
      const binary = atob(result.dataBase64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i)
      }
      downloadBlob(new Blob([bytes], { type: mime }), filename, { appendToBody: true })
      return
    } catch {
      // Fall back to direct data URL download below.
    }
  }
  const link = document.createElement('a')
  link.href = `data:${mime};base64,${result.dataBase64}`
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
}

function MemberAvatarBadge({
  member,
  displayName,
  bots,
  group,
  size = 'sm'
}: {
  member?: HermesGroupChatMember
  displayName: string
  bots: readonly Bot[]
  group?: string
  size?: 'xs' | 'sm'
}) {
  const bot = findBotForGroupMember(member, bots, undefined, group)
  if (bot) {
    return (
      <BotAvatar
        seed={bot.id}
        hermesFace={bot.hermesFace}
        avatar={bot.avatar}
        avatarShape={bot.avatarShape}
        avatarColor={bot.avatarColor}
        avatarEyeColor={bot.avatarEyeColor}
        platformId={bot.platformId}
        size={size}
        showStatusDot={false}
        isStatic
      />
    )
  }
  return (
    <span
      aria-hidden
      className={cn(
        'grid shrink-0 place-items-center rounded-full bg-sunken font-semibold text-ink-secondary ring-1 ring-line select-none',
        size === 'xs' ? 'size-6 text-[10px]' : 'size-7 text-[11px]'
      )}
    >
      {initials(displayName || '?')}
    </span>
  )
}

function CollapsibleToolCalls({
  tools,
  eventKey
}: {
  tools: readonly HermesGroupChatEventTool[]
  eventKey: string
}) {
  const t = useGroupT()
  if (!tools.length) return null
  const toolPreview = tools.map(tool => tool.name).slice(0, 3).join(t('、'))
  return (
    <details
      data-group-tool-calls={eventKey}
      className="group/tools mb-2 rounded-xl border border-line bg-surface/80 px-2.5 py-1.5 text-[12px] text-ink-secondary"
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 select-none">
        <Wrench className="size-3 shrink-0 text-ink-muted" aria-hidden />
        <span className="font-medium text-ink-secondary">
          {tools.length === 1 ? t('使用了 1 个工具') : t('使用了 {count} 个工具', { count: tools.length })}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-muted">
          {tools.length > 3 ? t('{tools} 等', { tools: toolPreview }) : toolPreview}
        </span>
        <ChevronDown
          className="size-3.5 shrink-0 text-ink-muted transition-transform group-open/tools:rotate-180"
          aria-hidden
        />
      </summary>
      <ul className="mt-1.5 space-y-1 border-t border-line pt-1.5">
        {tools.map((tool, index) => {
          const errored = tool.status === 'errored' || tool.status === 'failed' || tool.status === 'error'
          const running = tool.status === 'running'
          return (
            <li
              key={tool.id ?? `${tool.name}:${index}`}
              className="flex items-start gap-1.5 text-[11.5px] leading-4"
            >
              <span
                className={cn(
                  'mt-0.5 shrink-0 font-mono text-[11px] font-medium',
                  errored ? 'text-status-error-ink' : running ? 'text-accent-600' : 'text-ink'
                )}
              >
                {tool.name}
              </span>
              {tool.status && (
                <span
                  className={cn(
                    'shrink-0 rounded-full px-1.5 py-px text-[10px]',
                    errored
                      ? 'bg-status-error/10 text-status-error-ink'
                      : running
                        ? 'bg-accent-50 text-accent-600'
                        : 'bg-sunken text-ink-muted'
                  )}
                >
                  {tool.status}
                </span>
              )}
              {tool.summary && (
                <span className="min-w-0 flex-1 text-ink-muted [overflow-wrap:anywhere]">
                  {localizeText(tool.summary)}
                </span>
              )}
            </li>
          )
        })}
      </ul>
    </details>
  )
}

function GroupAttachmentItem({
  eventId,
  attachment,
  onDownloadAttachment
}: {
  eventId?: string
  attachment: HermesGroupChatAttachment
  onDownloadAttachment?: GroupMessageFeedProps['onDownloadAttachment']
}) {
  const t = useGroupT()
  const [loading, setLoading] = useState(false)
  const [downloaded, setDownloaded] = useState(false)
  const [previewSrc, setPreviewSrc] = useState<string>()
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [error, setError] = useState<string>()
  const isImage = attachment.kind === 'image' || attachment.mime.startsWith('image/')
  const canFetch = Boolean(eventId && attachment.attachmentId && onDownloadAttachment)

  const handleLoadImage = async () => {
    if (!canFetch || !eventId || !onDownloadAttachment || loading) return
    setLoading(true)
    setError(undefined)
    try {
      const result = await onDownloadAttachment(eventId, attachment)
      if (!result?.dataBase64) {
        setError(t('未能加载图片预览'))
        return
      }
      const mime = result.mime || attachment.mime || 'image/png'
      setPreviewSrc(`data:${mime};base64,${result.dataBase64}`)
    } catch (err) {
      setError(err instanceof Error ? localizeText(err.message) : t('图片加载失败'))
    } finally {
      setLoading(false)
    }
  }

  const handleDownloadFile = async () => {
    if (!canFetch || !eventId || !onDownloadAttachment || loading) return
    setLoading(true)
    setError(undefined)
    try {
      const result = await onDownloadAttachment(eventId, attachment)
      if (!result?.dataBase64) {
        setError(t('未能下载附件'))
        return
      }
      triggerBase64Download(result)
      setDownloaded(true)
    } catch (err) {
      setError(err instanceof Error ? localizeText(err.message) : t('附件下载失败'))
    } finally {
      setLoading(false)
    }
  }

  if (isImage) {
    return (
      <div className="flex flex-col items-start gap-1">
        {previewSrc ? (
          <div className="group/img relative overflow-hidden rounded-xl border border-line bg-surface">
            <button
              type="button"
              onClick={() => setLightboxOpen(true)}
              aria-label={t('放大查看 {name}', { name: attachment.name })}
              className="block max-w-[260px] focus-visible:ring-2 focus-visible:ring-accent-500/40"
            >
              <img
                src={previewSrc}
                alt={attachment.name}
                loading="lazy"
                className="max-h-56 w-auto rounded-xl object-contain"
              />
            </button>
          </div>
        ) : (
          <div className="inline-flex max-w-full items-center gap-2 rounded-xl border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-ink">
            <ImageIcon className="size-4 shrink-0 text-ink-muted" aria-hidden />
            <span className="min-w-0 truncate" title={attachment.name}>
              {attachment.name}
            </span>
            {attachment.size !== undefined && (
              <span className="shrink-0 text-[11px] text-ink-muted tabular-nums">
                {formatBytes(attachment.size)}
              </span>
            )}
            {canFetch && (
              <button
                type="button"
                onClick={() => void handleLoadImage()}
                disabled={loading}
                className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium text-accent-600 hover:bg-hover disabled:opacity-50"
              >
                {loading ? <Loader2 className="size-3 animate-spin" aria-hidden /> : <Download className="size-3" aria-hidden />}
                {loading ? t('加载中…') : t('预览')}
              </button>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="text-[11px] text-status-error-ink">
            {localizeText(error)}
          </p>
        )}
        {lightboxOpen && previewSrc && (
          <ImageLightbox
            src={previewSrc}
            alt={attachment.name}
            filename={attachment.name}
            onClose={() => setLightboxOpen(false)}
          />
        )}
      </div>
    )
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <ChatFileCard
        name={attachment.name}
        sizeLabel={attachment.size !== undefined ? formatBytes(attachment.size) : undefined}
        download={canFetch ? () => void handleDownloadFile() : undefined}
        busy={loading}
        downloaded={downloaded}
      />
      {error && (
        <p role="alert" className="text-[11px] text-status-error-ink">
          {localizeText(error)}
        </p>
      )}
    </div>
  )
}

function GroupUserMessageRow({
  event,
  onDownloadAttachment
}: {
  event: HermesGroupChatEvent
  onDownloadAttachment?: GroupMessageFeedProps['onDownloadAttachment']
}) {
  const t = useGroupT()
  const scopeKey = event.eventId ?? `seq:${event.seq}`
  const { copy, copied } = useClipboardFeedback(scopeKey)
  const timeText = formatGroupTimestamp(event.createdAt)

  return (
    <div
      data-group-event="message.user"
      data-group-seq={event.seq}
      className="group/msg flex flex-col items-end"
    >
      {event.scheduled && (
        <span
          data-group-scheduled-badge=""
          className="mb-1 inline-flex items-center gap-1 rounded-full bg-sunken px-2 py-0.5 text-[11px] font-medium text-ink-secondary"
        >
          <Clock3 className="size-3" aria-hidden />
          {t('定时')}
        </span>
      )}
      {event.text && (
        <div className="max-w-[min(78%,calc(100%-64px))] rounded-[18px] bg-bubble-user px-3 py-[7px] text-[15px] leading-[22px] text-[var(--color-bubble-user-ink)] chat-text [overflow-wrap:anywhere]">
          <MarkdownText text={event.text} contrastBubble />
        </div>
      )}
      {event.attachments && event.attachments.length > 0 && (
        <div className="mt-1.5 flex max-w-[min(78%,calc(100%-64px))] flex-wrap justify-end gap-1.5">
          {event.attachments.map((att, idx) => (
            <GroupAttachmentItem
              key={att.attachmentId || `${att.name}:${idx}`}
              eventId={event.eventId}
              attachment={att}
              onDownloadAttachment={onDownloadAttachment}
            />
          ))}
        </div>
      )}
      <div className="mt-1 flex h-5 items-center gap-2 px-1.5 text-[11px] text-ink-muted opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100">
        {timeText && <time className="tabular-nums">{timeText}</time>}
        {event.text && (
          <button
            type="button"
            onClick={() => void copy(event.text ?? '')}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ink-secondary hover:bg-hover hover:text-ink"
          >
            {copied ? <Check className="size-3 text-status-online-ink" aria-hidden /> : <Copy className="size-3" aria-hidden />}
            {copied ? t('已复制') : t('复制')}
          </button>
        )}
      </div>
    </div>
  )
}

function GroupMemberMessageRow({
  event,
  member,
  hint,
  isLead,
  tools,
  bots,
  group,
  classic,
  onReply,
  onDownloadAttachment
}: {
  event: HermesGroupChatEvent
  member?: HermesGroupChatMember
  hint?: string
  isLead: boolean
  tools: readonly HermesGroupChatEventTool[]
  bots: readonly Bot[]
  group?: string
  classic?: boolean
  onReply?: GroupMessageFeedProps['onReply']
  onDownloadAttachment?: GroupMessageFeedProps['onDownloadAttachment']
}) {
  const t = useGroupT()
  const scopeKey = event.eventId ?? `seq:${event.seq}`
  const { copy, copied } = useClipboardFeedback(scopeKey)
  const intelligentUiEnabled = usePrefsStore((s) => s.hermesIntelligentUiEnabled)
  const hasIntelligentUi = Boolean(intelligentUiEnabled && event.text && hasIntelligentUiFence(event.text))
  const displayAuthor = event.author || member?.name || 'Bot'
  const handle = member ? memberHandleOf(member) : undefined
  const timeText = formatGroupTimestamp(event.createdAt)
  const showHint = Boolean(hint && (!handle || hint !== `@${handle}`))

  return (
    <div
      data-group-event="message.member"
      data-group-seq={event.seq}
      className="group/msg flex items-start gap-2.5"
    >
      <div className="mt-0.5 shrink-0">
        <MemberAvatarBadge member={member} displayName={displayAuthor} bots={bots} group={group} size="sm" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col items-start">
        <div className="mb-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 px-0.5 text-[12px] leading-4">
          <span className="font-medium text-ink">{displayAuthor}</span>
          {handle && <span className="text-[11.5px] text-ink-muted">@{handle}</span>}
          {showHint && (
            <span className="rounded-full bg-sunken px-1.5 py-px text-[10.5px] text-ink-secondary">
              {hint}
            </span>
          )}
          {isLead && (
            <span
              data-group-lead-badge=""
              className="rounded-full bg-accent-50 px-1.5 py-px text-[10.5px] font-medium text-accent-600"
            >
              Lead
            </span>
          )}
          {timeText && <time className="text-[11px] text-ink-muted tabular-nums">{timeText}</time>}
        </div>

        <div className={cn('max-w-[min(88%,690px)] rounded-[18px] bg-bubble px-3 py-[7px] text-[15px] leading-[22px] text-ink chat-text [overflow-wrap:anywhere]', hasIntelligentUi && 'w-full max-w-[min(92%,720px)]')}>
          {tools.length > 0 && <CollapsibleToolCalls tools={tools} eventKey={scopeKey} />}
          {event.text && <MarkdownText text={event.text} intelligentUi={intelligentUiEnabled} />}
          {event.attachments && event.attachments.length > 0 && (
            <div className={cn('flex flex-wrap gap-1.5', event.text && 'mt-2')}>
              {event.attachments.map((att, idx) => (
                <GroupAttachmentItem
                  key={att.attachmentId || `${att.name}:${idx}`}
                  eventId={event.eventId}
                  attachment={att}
                  onDownloadAttachment={onDownloadAttachment}
                />
              ))}
            </div>
          )}
        </div>

        <div className="mt-1 flex h-5 items-center gap-1.5 px-1 text-[11px] text-ink-muted opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100">
          {!classic && onReply && (
            <button
              type="button"
              onClick={() =>
                onReply({
                  eventId: event.eventId,
                  threadId: event.threadId ?? event.eventId,
                  author: displayAuthor,
                  handle,
                  preview: buildReplyPreview(event.text, event.attachments)
                })
              }
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ink-secondary hover:bg-hover hover:text-ink"
            >
              <CornerDownRight className="size-3" aria-hidden />
              {t('回复')}
            </button>
          )}
          {event.text && (
            <button
              type="button"
              onClick={() => void copy(event.text ?? '')}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ink-secondary hover:bg-hover hover:text-ink"
            >
              {copied ? <Check className="size-3 text-status-online-ink" aria-hidden /> : <Copy className="size-3" aria-hidden />}
              {copied ? t('已复制') : t('复制')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function formatSystemEventLabel(
  event: HermesGroupChatEvent,
  room: HermesGroupChat,
  t: TFn
): { text: string; tone?: 'muted' | 'error' } | null {
  const memberName = (memberId?: string) => {
    if (!memberId) return undefined
    return room.members.find(m => m.id === memberId)?.name ?? memberId
  }

  switch (event.kind) {
    case 'room.routed': {
      if (event.routedEveryone) return { text: t('已路由给全员') }
      const names = (event.routedMemberIds ?? []).map(id => memberName(id) ?? id)
      return { text: names.length ? t('已路由给 {names}', { names: names.join(t('、')) }) : t('已分配回复成员') }
    }
    case 'room.members_changed': {
      const count = event.members?.length
      return {
        text: count
          ? count === 1
            ? t('群聊成员已更新（当前 1 人）')
            : t('群聊成员已更新（当前 {count} 人）', { count })
          : t('群聊成员已更新')
      }
    }
    case 'room.stop_requested':
      return { text: t('已请求停止讨论') }
    case 'room.disbanded':
      return { text: t('群聊已解散') }
    case 'room.continued':
      return { text: t('已继续讨论') }
    case 'turn.failed': {
      const who = memberName(event.memberId) ?? event.author
      const rawDetail = event.error || event.reason
      const detail = rawDetail ? localizeText(rawDetail) : undefined
      return {
        text: who
          ? detail
            ? t('{who} 回复失败：{detail}', { who, detail })
            : t('{who} 回复失败', { who })
          : detail
            ? t('回复失败：{detail}', { detail })
            : t('回复失败'),
        tone: 'error'
      }
    }
    case 'turn.cancelled': {
      const who = memberName(event.memberId) ?? event.author
      return { text: who ? t('{who} 已取消回复', { who }) : t('已取消回复') }
    }
    case 'turn.deferred': {
      const who = memberName(event.memberId) ?? event.author
      const reason = event.reason ? localizeText(event.reason) : undefined
      return {
        text: who
          ? reason
            ? t('{who} 本轮暂缓回复（{reason}）', { who, reason })
            : t('{who} 本轮暂缓回复', { who })
          : reason
            ? t('本轮暂缓回复（{reason}）', { reason })
            : t('本轮暂缓回复')
      }
    }
    case 'member.unavailable': {
      const who = memberName(event.memberId) ?? event.author
      const rawDetail = event.reason || event.error
      const detail = rawDetail ? localizeText(rawDetail) : undefined
      return {
        text: who
          ? detail
            ? t('{who} 暂时不可用（{detail}）', { who, detail })
            : t('{who} 暂时不可用', { who })
          : detail
            ? t('暂时不可用（{detail}）', { detail })
            : t('暂时不可用'),
        tone: 'error'
      }
    }
    case 'room.activity':
      if (event.activityStatus === 'bounded') {
        return { text: t('讨论曾达本轮上限') }
      }
      return null
    default:
      return null
  }
}

function formatActivityPhase(activity: HermesGroupChatMemberActivity, t: TFn): string {
  if (activity.status === 'queued') return t('排队等待中…')
  if (activity.toolName) return t('正在思考 · 调用 {toolName}…', { toolName: activity.toolName })
  if (activity.summary) return localizeText(activity.summary)
  switch (activity.phase) {
    case 'thinking':
      return t('正在思考…')
    case 'tool':
    case 'tools':
      return t('正在调用工具…')
    case 'responding':
    case 'streaming':
      return t('正在回复…')
    default:
      return activity.phase ? t('正在{phase}…', { phase: localizeText(activity.phase) }) : t('正在思考…')
  }
}

function GroupPendingActionCard({
  action,
  room,
  canApprove,
  canRetry,
  busyActionKey,
  onApprove,
  onRetryTask
}: {
  action: HermesGroupChatPendingAction
  room: HermesGroupChat
  canApprove?: boolean
  canRetry?: boolean
  busyActionKey?: string
  onApprove?: GroupMessageFeedProps['onApprove']
  onRetryTask?: GroupMessageFeedProps['onRetryTask']
}) {
  const t = useGroupT()
  const member = room.members.find(m => m.id === action.memberId)
  const memberName = member?.name ?? action.memberId

  if (action.kind === 'approval') {
    const command = action.approval?.command?.trim()
    const description = action.approval?.description?.trim()
    const toolName = action.approval?.toolName?.trim()
    const hasReviewableContent = Boolean(command || description)
    const isBusy =
      busyActionKey === `approve:${action.taskId}` ||
      busyActionKey === action.taskId ||
      (Boolean(action.requestId) && busyActionKey === action.requestId)

    return (
      <div
        role="group"
        aria-label={t('{name} 请求执行审批', { name: memberName })}
        data-group-approval-card={action.taskId}
        className="mx-auto w-full max-w-[680px] overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-soft"
      >
        <div className="flex items-start gap-2.5 px-3.5 py-2.5">
          <span
            aria-hidden
            className="grid size-7 shrink-0 place-items-center rounded-full bg-status-attention/12 text-status-attention-ink"
          >
            <ArkShieldVaultSvg className="size-4" />
          </span>
          <div className="min-w-0 flex-1 pt-0.5">
            <p className="text-[13.5px] leading-5 font-medium text-ink">
              {toolName
                ? t('{name} 请求审批 · {toolName}', { name: memberName, toolName })
                : t('{name} 请求审批', { name: memberName })}
            </p>
            {description && (
              <p className="mt-1 whitespace-pre-wrap text-[12.5px] leading-[18px] text-ink-secondary [overflow-wrap:anywhere]">
                {localizeText(description)}
              </p>
            )}
            {command && (
              <pre className="mt-1.5 max-h-36 overflow-auto rounded-lg bg-sunken px-2.5 py-1.5 font-mono text-[12px] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                {command}
              </pre>
            )}
            {!hasReviewableContent && (
              <p role="alert" className="mt-1 text-[12px] text-status-attention-ink">
                {t('缺少可审阅的命令或操作说明，无法批准本次执行，仅可拒绝。')}
              </p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-line px-3.5 py-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={!canApprove || isBusy || !onApprove}
            onClick={() => onApprove?.(action, 'deny')}
          >
            {t('拒绝')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={!canApprove || !hasReviewableContent || isBusy || !onApprove}
            onClick={() => onApprove?.(action, 'once')}
          >
            {isBusy ? t('提交中…') : t('允许本次')}
          </Button>
        </div>
      </div>
    )
  }

  if (action.kind === 'retry') {
    const isBusy =
      busyActionKey === `retry:${action.taskId}` || busyActionKey === action.taskId
    return (
      <div
        role="group"
        aria-label={t('{name} 任务待重试', { name: memberName })}
        data-group-retry-card={action.taskId}
        className="mx-auto flex w-full max-w-[680px] flex-wrap items-center justify-between gap-2 rounded-2xl border border-line-strong bg-surface px-3.5 py-2.5 shadow-soft"
      >
        <div className="flex min-w-0 items-center gap-2 text-[13px] text-ink">
          <AlertCircle className="size-4 shrink-0 text-status-attention-ink" aria-hidden />
          <span className="truncate">{t('{name} 本轮回复未完成，可重新尝试', { name: memberName })}</span>
        </div>
        <Button
          size="sm"
          variant="secondary"
          disabled={!canRetry || isBusy || !onRetryTask}
          onClick={() => onRetryTask?.(action)}
        >
          <RotateCw className={cn('size-3.5', isBusy && 'animate-spin')} aria-hidden />
          {isBusy ? t('重试中…') : t('重试')}
        </Button>
      </div>
    )
  }

  return null
}

export const GroupMessageFeed = memo(function GroupMessageFeed({
  room,
  group,
  events,
  bots,
  driverStatus,
  leadMemberId,
  hasMore = false,
  loadingMore = false,
  classic = false,
  canStop = true,
  canContinue = true,
  canApprove = true,
  canRetry = true,
  busyActionKey,
  scrollToBottomSignal,
  onLoadMore,
  onReply,
  onContinue,
  onStop,
  onApprove,
  onRetryTask,
  onDownloadAttachment
}: GroupMessageFeedProps) {
  const t = useGroupT()
  const scrollRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const [showJumpDown, setShowJumpDown] = useState(false)
  const prevRoomIdRef = useRef(room.roomId)
  const prevFirstSeqRef = useRef<number | undefined>(events[0]?.seq)
  const prevLastSeqRef = useRef<number | undefined>(events.at(-1)?.seq)
  const prevScrollSignalRef = useRef(scrollToBottomSignal ?? 0)
  const prevScrollHeightRef = useRef(0)

  const memberHints = useMemo(() => groupRoomMemberHints(room.members), [room.members])
  const activePaused = useMemo(
    () => activePausedDiscussions(events, driverStatus?.maxContinues),
    [events, driverStatus?.maxContinues]
  )

  const { toolsByMessageEventId, messageEventIds, latestBoundedIndex } = useMemo(() => {
    const toolsMap = new Map<string, HermesGroupChatEventTool[]>()
    const msgIds = new Set<string>()
    const latestBounded = new Map<string, number>()

    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!
      if (ev.eventId && (ev.kind === 'message.member' || ev.kind === 'message.user' || ev.kind === 'message')) {
        msgIds.add(ev.eventId)
      }
      if (ev.kind === 'turn.tools' && ev.messageEventId && ev.tools?.length) {
        const list = toolsMap.get(ev.messageEventId)
        if (list) list.push(...ev.tools)
        else toolsMap.set(ev.messageEventId, [...ev.tools])
      }
      if (ev.kind === 'room.activity' && ev.activityStatus === 'bounded') {
        const discussionId = ev.discussionEventId || ev.eventId
        if (discussionId) latestBounded.set(discussionId, i)
      }
    }

    return {
      toolsByMessageEventId: toolsMap,
      messageEventIds: msgIds,
      latestBoundedIndex: latestBounded
    }
  }, [events])

  const activeMembers = useMemo(
    () =>
      (driverStatus?.memberActivity ?? []).filter(
        item => item.status === 'working' || item.status === 'queued'
      ),
    [driverStatus?.memberActivity]
  )

  const pendingActions = useMemo(
    () =>
      (driverStatus?.pendingActions ?? []).filter(
        action => action.kind === 'approval' || action.kind === 'retry'
      ),
    [driverStatus?.pendingActions]
  )

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current
    if (!el) return
    stickToBottomRef.current = true
    setShowJumpDown(false)
    if (smooth && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    } else {
      el.scrollTop = el.scrollHeight
    }
  }, [])

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distance <= STICKY_THRESHOLD_PX
    stickToBottomRef.current = nearBottom
    setShowJumpDown(!nearBottom)
  }, [])

  const lastEvent = events.at(-1)
  const lastSeq = lastEvent?.seq
  const firstSeq = events[0]?.seq
  const liveCount = activeMembers.length + pendingActions.length

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const roomChanged = prevRoomIdRef.current !== room.roomId
    if (roomChanged) {
      prevRoomIdRef.current = room.roomId
      prevFirstSeqRef.current = firstSeq
      prevLastSeqRef.current = lastSeq
      prevScrollSignalRef.current = scrollToBottomSignal ?? 0
      prevScrollHeightRef.current = el.scrollHeight
      stickToBottomRef.current = true
      setShowJumpDown(false)
      el.scrollTop = el.scrollHeight
      return
    }

    const signalTriggered =
      scrollToBottomSignal !== undefined && scrollToBottomSignal !== prevScrollSignalRef.current
    if (signalTriggered) {
      prevScrollSignalRef.current = scrollToBottomSignal
    }
    const appendedUserMessage =
      lastEvent?.kind === 'message.user' &&
      lastSeq !== undefined &&
      (prevLastSeqRef.current === undefined || lastSeq > prevLastSeqRef.current)

    const prepended =
      firstSeq !== undefined &&
      prevFirstSeqRef.current !== undefined &&
      firstSeq < prevFirstSeqRef.current
    if (signalTriggered || appendedUserMessage) {
      stickToBottomRef.current = true
      setShowJumpDown(false)
      el.scrollTop = el.scrollHeight
    } else if (prepended && !stickToBottomRef.current) {
      const delta = el.scrollHeight - prevScrollHeightRef.current
      if (delta > 0) el.scrollTop += delta
    } else if (stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight
    }
    prevFirstSeqRef.current = firstSeq
    prevLastSeqRef.current = lastSeq
    prevScrollHeightRef.current = el.scrollHeight
  }, [room.roomId, events.length, firstSeq, lastSeq, lastEvent?.kind, liveCount, scrollToBottomSignal])

  useEffect(() => {
    const listEl = listRef.current
    if (!listEl || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const scroller = scrollRef.current
      if (!scroller || !stickToBottomRef.current) return
      scroller.scrollTop = scroller.scrollHeight
    })
    observer.observe(listEl)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    prevScrollHeightRef.current = el.scrollHeight
  }, [loadingMore])

  const isEmpty = events.length === 0 && activeMembers.length === 0 && pendingActions.length === 0

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-group-message-feed=""
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pt-4 pb-6"
      >
        <div ref={listRef} className="mx-auto flex w-full max-w-[820px] flex-col gap-3 px-2">
          {isEmpty && (
            <div
              data-group-empty-state=""
              className="mx-auto my-12 flex max-w-md flex-col items-center text-center"
            >
              {room.members.length > 0 && (
                <div className="mb-3 flex items-center -space-x-1.5">
                  {room.members.slice(0, 6).map(member => (
                    <span key={member.id} className="rounded-full ring-2 ring-main">
                      <MemberAvatarBadge
                        member={member}
                        displayName={member.name}
                        bots={bots}
                        group={group}
                        size="sm"
                      />
                    </span>
                  ))}
                </div>
              )}
              <p className="text-[15px] font-medium text-ink">{room.name}</p>
              <p className="mt-1 text-[13px] text-ink-secondary">
                {classic
                  ? t('暂无历史消息。')
                  : t('在下方发消息开启群聊，输入 @ 可指定成员或 @all 通知全员。')}
              </p>
            </div>
          )}

          {events.map((event, index) => {
            const key = event.eventId ? `${event.eventId}:${event.seq}` : `seq:${event.seq}:${index}`

            // Skip turn.tools that have already been merged into a member message bubble.
            if (event.kind === 'turn.tools') {
              if (event.messageEventId && messageEventIds.has(event.messageEventId)) return null
              if (!event.tools?.length) return null
              return (
                <div key={key} className="pl-9">
                  <div className="max-w-[min(88%,690px)]">
                    <CollapsibleToolCalls tools={event.tools} eventKey={key} />
                  </div>
                </div>
              )
            }

            if (event.kind === 'message.user' || (event.kind === 'message' && event.actorKind === 'user')) {
              return (
                <GroupUserMessageRow
                  key={key}
                  event={event}
                  onDownloadAttachment={onDownloadAttachment}
                />
              )
            }

            if (event.kind === 'message.member' || (event.kind === 'message' && event.actorKind === 'member')) {
              const member = resolveGroupMember(room, event.memberId, event.author)
              const mergedTools: HermesGroupChatEventTool[] = [
                ...(event.eventId ? toolsByMessageEventId.get(event.eventId) ?? [] : []),
                ...(event.tools ?? [])
              ]
              const isLead = Boolean(
                leadMemberId && (member?.id === leadMemberId || event.memberId === leadMemberId)
              )
              return (
                <GroupMemberMessageRow
                  key={key}
                  event={event}
                  member={member}
                  hint={member ? memberHints.get(member.id) : undefined}
                  isLead={isLead}
                  tools={mergedTools}
                  bots={bots}
                  group={group}
                  classic={classic}
                  onReply={onReply}
                  onDownloadAttachment={onDownloadAttachment}
                />
              )
            }

            if (event.kind === 'room.activity' && event.activityStatus === 'bounded') {
              const discussionId = event.discussionEventId || event.eventId
              const isActivePause = Boolean(
                discussionId &&
                  activePaused.has(discussionId) &&
                  latestBoundedIndex.get(discussionId) === index
              )
              if (isActivePause && discussionId) {
                const continueBusy =
                  busyActionKey === `continue:${discussionId}` || busyActionKey === discussionId
                const stopBusy = busyActionKey === 'stop'
                return (
                  <div
                    key={key}
                    role="group"
                    aria-label={t('讨论已达本轮上限')}
                    data-group-paused-card={discussionId}
                    className="mx-auto my-1 flex w-full max-w-[640px] flex-wrap items-center justify-between gap-3 rounded-2xl border border-line-strong bg-surface px-4 py-3 shadow-soft"
                  >
                    <div className="flex min-w-0 items-start gap-2.5">
                      <PauseCircle
                        className="mt-0.5 size-4 shrink-0 text-status-attention-ink"
                        aria-hidden
                      />
                      <div className="min-w-0">
                        <p className="text-[13.5px] font-medium text-ink">{t('讨论已达本轮上限')}</p>
                        <p className="mt-0.5 text-[12px] text-ink-secondary">
                          {event.messageCount !== undefined
                            ? event.messageCount === 1
                              ? t('本轮已产生 1 条讨论，可继续下一轮或停止。')
                              : t('本轮已产生 {count} 条讨论，可继续下一轮或停止。', { count: event.messageCount })
                            : t('可选择继续下一轮讨论，或直接停止。')}
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!canStop || stopBusy || !onStop}
                        onClick={() => onStop?.()}
                      >
                        {stopBusy ? t('停止中…') : t('停止')}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={!canContinue || continueBusy || !onContinue}
                        onClick={() => onContinue?.(discussionId)}
                      >
                        {continueBusy ? t('继续中…') : t('继续讨论')}
                      </Button>
                    </div>
                  </div>
                )
              }
            }

            const sys = formatSystemEventLabel(event, room, t)
            if (!sys) return null
            return (
              <div
                key={key}
                data-group-system-event={event.kind}
                className="flex justify-center py-0.5"
              >
                <span
                  className={cn(
                    'rounded-full px-3 py-1 text-[11.5px] leading-4 [overflow-wrap:anywhere]',
                    sys.tone === 'error'
                      ? 'bg-status-error/10 text-status-error-ink'
                      : 'bg-sunken/70 text-ink-muted'
                  )}
                >
                  {sys.text}
                </span>
              </div>
            )
          })}

          {hasMore && (
            <div className="flex justify-center pt-1">
              <Button
                size="sm"
                variant="secondary"
                disabled={loadingMore || !onLoadMore}
                onClick={onLoadMore}
                data-group-load-more=""
              >
                {loadingMore && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
                {loadingMore ? t('正在加载更多消息…') : t('加载更多后续消息')}
              </Button>
            </div>
          )}

          {activeMembers.length > 0 && (
            <div
              role="status"
              aria-live="polite"
              data-group-live-activity=""
              className="flex flex-col gap-1.5 pt-1"
            >
              {activeMembers.map(activity => {
                const member = resolveGroupMember(room, activity.memberId, activity.profile)
                const name = member?.name ?? activity.profile ?? activity.memberId
                return (
                  <div
                    key={activity.memberId}
                    className="flex animate-fade-in items-center gap-2 text-[12.5px] text-ink-secondary select-none"
                  >
                    <MemberAvatarBadge member={member} displayName={name} bots={bots} group={group} size="xs" />
                    <span className="font-medium text-ink">{name}</span>
                    <span className="motion-safe:shimmer-text text-ink-secondary">
                      {formatActivityPhase(activity, t)}
                    </span>
                  </div>
                )
              })}
            </div>
          )}

          {pendingActions.length > 0 && (
            <div className="flex flex-col gap-2 pt-1" data-group-pending-actions="">
              {pendingActions.map(action => (
                <GroupPendingActionCard
                  key={`${action.kind}:${action.taskId}:${action.executionGeneration}:${action.requestId ?? ''}`}
                  action={action}
                  room={room}
                  canApprove={canApprove}
                  canRetry={canRetry}
                  busyActionKey={busyActionKey}
                  onApprove={onApprove}
                  onRetryTask={onRetryTask}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {showJumpDown && (
        <div className="pointer-events-none absolute right-6 bottom-3 z-10 flex justify-end">
          <button
            type="button"
            aria-label={t('回到底部')}
            title={t('回到底部')}
            onClick={() => scrollToBottom(true)}
            className="pointer-events-auto press-icon grid size-8 place-items-center rounded-full bg-composer text-ink-secondary ring-[0.5px] ring-ink/10 shadow-float hover:bg-composer-hover hover:text-ink"
          >
            <ArrowDown className="size-4" aria-hidden />
          </button>
        </div>
      )}
    </div>
  )
})
