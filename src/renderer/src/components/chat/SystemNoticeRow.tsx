import { memo, useState } from 'react'
import {
  AlertCircle,
  Archive,
  Check,
  ChevronDown,
  Copy,
  Cpu,
  EyeOff,
  Gauge,
  Info,
  Puzzle,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  type LucideIcon
} from 'lucide-react'
import {
  HERMES_AUTOMATION_INTERRUPTED_NOTICE,
  HERMES_CONTENT_REFUSED_NOTICE,
  HERMES_FAILED_TURN_NOTICE,
  HERMES_PARTIAL_FAILED_TURN_NOTICE,
  type HermesSystemNotice,
  type HermesSystemNoticeKind,
  type HermesSystemNoticeTone
} from '@shared/hermesSystemNotices'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { cn } from '@/lib/cn'
import { formatClock } from '@/lib/format'
import { useT } from '@/lib/i18n'
import type { ChatMessage } from '@/types'

interface SystemNoticeRowProps {
  message: ChatMessage
  notice: HermesSystemNotice
  onHide?: (messageId: string) => void
}

function iconToneClass(tone: HermesSystemNoticeTone): string {
  switch (tone) {
    case 'error':
      return 'text-status-error-ink/80'
    case 'warning':
      return 'text-status-attention-ink/80'
    case 'info':
      return 'text-status-busy-ink/80'
    case 'neutral':
    default:
      return 'text-ink-muted'
  }
}

function iconForNoticeKind(kind: HermesSystemNoticeKind): LucideIcon {
  switch (kind) {
    case 'content_refused':
    case 'policy_blocked':
      return ShieldAlert
    case 'context_limit':
      return Gauge
    case 'model_switch':
      return Cpu
    case 'personality_switch':
      return Sparkles
    case 'auto_continue':
      return RotateCcw
    case 'compaction':
      return Archive
    case 'plugin_card':
      return Puzzle
    case 'runtime_notice':
      return Info
    case 'failed_turn':
    case 'turn_explainer':
    case 'provider_error':
    case 'turn_error':
    default:
      return AlertCircle
  }
}

export function resolveNoticeDisplayCopy(
  notice: HermesSystemNotice,
  fallbackText: string,
  t: (key: string, params?: Record<string, string | number>) => string
): { icon: LucideIcon; label?: string; body: string } {
  const icon = iconForNoticeKind(notice.kind)
  const rawBody = (notice.body ?? fallbackText).trim()

  switch (notice.kind) {
    case 'failed_turn': {
      if (notice.code === 'request_not_processed' || rawBody === HERMES_FAILED_TURN_NOTICE) {
        return { icon, body: t('这条请求未被处理，如需继续执行请重新发送。') }
      }
      if (notice.code === 'partial_failed_turn' || rawBody === HERMES_PARTIAL_FAILED_TURN_NOTICE) {
        return { icon, body: t('本轮未能完成，部分操作可能已经执行；重新发送前请先确认实际结果。') }
      }
      if (notice.code === 'automation_interrupted' || rawBody === HERMES_AUTOMATION_INTERRUPTED_NOTICE) {
        return { icon, body: t('一条自动任务被中断且未重新执行，部分操作可能已经运行；请先核对实际结果。') }
      }
      return { icon, body: rawBody || t('这条请求未被处理，如需继续执行请重新发送。') }
    }
    case 'content_refused':
      return {
        icon,
        body: rawBody === HERMES_CONTENT_REFUSED_NOTICE || !rawBody
          ? t('该消息被模型安全过滤器拦截，已移出后续对话上下文，不会影响你继续提问。')
          : rawBody
      }
    case 'plugin_card':
      return {
        icon,
        label: notice.pluginId || notice.title || t('插件通知'),
        body: rawBody
      }
    case 'model_switch':
      return {
        icon,
        body: notice.title ? t('已切换模型 · {model}', { model: notice.title }) : t('已切换模型')
      }
    case 'personality_switch':
      return {
        icon,
        body: notice.code === 'cleared' ? t('已重置默认对话风格') : t('已切换对话风格')
      }
    case 'auto_continue':
      return {
        icon,
        body: t('已自动恢复中断的对话')
      }
    case 'compaction':
      return {
        icon,
        label: notice.compactedMessages
          ? t('上下文已压缩 · 已归档 {count} 条消息', { count: notice.compactedMessages })
          : t('上下文已压缩'),
        body: rawBody
      }
    case 'turn_explainer':
    case 'provider_error':
    case 'policy_blocked':
    case 'context_limit':
    case 'turn_error':
    case 'runtime_notice':
    default:
      return { icon, body: rawBody }
  }
}

const GENERIC_DETAIL_CODES = new Set([
  'request_not_processed',
  'partial_failed_turn',
  'automation_interrupted',
  'failed_turn',
  'no_reply',
  'system_message',
  'interrupted_warning'
])

export const SystemNoticeRow = memo(function SystemNoticeRow({
  message,
  notice,
  onHide
}: SystemNoticeRowProps) {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const { copied, copy } = useClipboardFeedback(message.id)
  const { icon: Icon, label, body } = resolveNoticeDisplayCopy(notice, message.text, t)
  const iconClass = iconToneClass(notice.tone)
  const clock = formatClock(message.createdAt)
  const copyPayload = notice.presentation === 'refused_user'
    ? message.text
    : [body, notice.detail].filter(Boolean).join('\n\n') || message.text

  if (notice.presentation === 'pill') {
    const headline = notice.kind === 'compaction' ? (label ?? t('上下文已压缩')) : body
    const hasSummary = notice.kind === 'compaction' && Boolean(body)
    return (
      <div
        data-system-notice={notice.kind}
        data-system-notice-presentation="pill"
        role="note"
        className="my-2 flex flex-col items-center gap-1.5"
      >
        <div className="inline-flex max-w-full flex-wrap items-center justify-center gap-1.5 rounded-full bg-hover/70 px-2.5 py-0.5 text-[11.5px] leading-4 text-ink-muted">
          <Icon className={cn('size-3 shrink-0', iconClass)} aria-hidden />
          <span className="truncate">{headline}</span>
          <time dateTime={new Date(message.createdAt).toISOString()} className="tabular-nums opacity-75">
            {clock}
          </time>
          {hasSummary && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(open => !open)}
              className="inline-flex items-center gap-0.5 rounded-full px-1 text-[11px] text-ink-muted transition-colors hover:text-ink"
            >
              <span>{expanded ? t('收起摘要') : t('查看摘要')}</span>
              <ChevronDown className={cn('size-3 transition-transform', expanded && 'rotate-180')} aria-hidden />
            </button>
          )}
        </div>
        {hasSummary && expanded && (
          <div
            data-system-notice-summary=""
            className="w-fit max-w-[min(86%,540px)] rounded-xl border border-line bg-surface/75 px-3 py-2 text-[11.5px] leading-[17px] text-ink-secondary whitespace-pre-wrap [overflow-wrap:anywhere]"
          >
            {body}
          </div>
        )}
      </div>
    )
  }

  if (notice.presentation === 'refused_user') {
    return (
      <div
        data-system-notice={notice.kind}
        data-system-notice-presentation="refused_user"
        data-message-id={message.id}
        data-message-role={message.role}
        className="flex w-full flex-col items-end"
      >
        {message.text.trim() && (
          <div className="chat-text max-w-[min(78%,calc(100%-64px))] rounded-[18px] border border-dashed border-line-strong bg-sunken/50 px-3 py-[7px] text-[15px] leading-[22px] text-ink-secondary opacity-75 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {message.text}
          </div>
        )}
        <div
          role="note"
          className="mt-1 inline-flex max-w-[min(84%,520px)] items-start gap-1.5 px-1.5 text-[11.5px] leading-[16px] text-ink-muted"
        >
          <Icon className={cn('mt-0.5 size-3 shrink-0', iconClass)} aria-hidden />
          <span className="[overflow-wrap:anywhere]">{body}</span>
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 px-1.5 text-[11px] text-ink-muted opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100">
          <time dateTime={new Date(message.createdAt).toISOString()} className="tabular-nums">
            {clock}
          </time>
          {copyPayload && (
            <button
              type="button"
              onClick={() => void copy(copyPayload)}
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-hover hover:text-ink"
            >
              {copied ? <Check className="size-3" aria-hidden /> : <Copy className="size-3" aria-hidden />}
              <span>{copied ? t('已复制') : t('复制原文')}</span>
            </button>
          )}
          {onHide && (
            <button
              type="button"
              onClick={() => onHide(message.id)}
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-hover hover:text-ink"
            >
              <EyeOff className="size-3" aria-hidden />
              <span>{t('在本机隐藏')}</span>
            </button>
          )}
        </div>
      </div>
    )
  }

  const showDetailCode = Boolean(notice.code && !GENERIC_DETAIL_CODES.has(notice.code))
  const hasDetails = Boolean(notice.detail || notice.fix || showDetailCode)
  const compactSingleLine = !label && !body.includes('\n') && body.length <= 72

  return (
    <div
      data-system-notice={notice.kind}
      data-system-notice-tone={notice.tone}
      data-system-notice-presentation="card"
      role="note"
      className="my-1.5 flex flex-col items-center"
    >
      <div
        className={cn(
          'inline-flex w-fit max-w-[min(86%,540px)] items-start gap-1.5 border border-line/80 bg-hover/65 text-[12px] leading-[17px] text-ink-secondary',
          compactSingleLine ? 'rounded-full px-3 py-1' : 'rounded-xl px-3 py-1.5'
        )}
      >
        <Icon className={cn('mt-[2px] size-3.5 shrink-0', iconClass)} aria-hidden />
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          {label && (
            <span className="mr-1.5 font-medium text-ink-muted">{label}</span>
          )}
          <span className="chat-text whitespace-pre-wrap">{body}</span>
          {hasDetails && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(open => !open)}
              className="ml-1.5 inline-flex items-center gap-0.5 align-baseline text-[11px] text-ink-muted transition-colors hover:text-ink"
            >
              <span>{t('详情')}</span>
              <ChevronDown className={cn('size-2.5 transition-transform', expanded && 'rotate-180')} aria-hidden />
            </button>
          )}
        </div>
      </div>

      {hasDetails && expanded && (
        <div
          data-system-notice-detail=""
          className="mt-1.5 w-fit max-w-[min(86%,540px)] space-y-1 rounded-xl border border-line bg-surface/80 px-3 py-2 text-[11.5px] leading-[17px] text-ink-secondary"
        >
          {notice.fix && (
            <p className="[overflow-wrap:anywhere]">{t('建议：{hint}', { hint: notice.fix })}</p>
          )}
          {showDetailCode && (
            <p className="font-mono text-[11px] text-ink-muted">{notice.code}</p>
          )}
          {notice.detail && (
            <p className="font-mono text-[11px] text-ink-muted whitespace-pre-wrap [overflow-wrap:anywhere]">
              {notice.detail}
            </p>
          )}
        </div>
      )}

      <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-ink-muted opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100">
        <time dateTime={new Date(message.createdAt).toISOString()} className="tabular-nums">
          {clock}
        </time>
        {copyPayload && (
          <button
            type="button"
            title={copied ? t('已复制') : t('复制原文')}
            aria-label={copied ? t('已复制') : t('复制原文')}
            onClick={() => void copy(copyPayload)}
            className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 hover:bg-hover hover:text-ink"
          >
            {copied ? <Check className="size-2.5" aria-hidden /> : <Copy className="size-2.5" aria-hidden />}
          </button>
        )}
        {onHide && (
          <button
            type="button"
            title={t('在本机隐藏')}
            aria-label={t('在本机隐藏')}
            onClick={() => onHide(message.id)}
            className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 hover:bg-hover hover:text-ink"
          >
            <EyeOff className="size-2.5" aria-hidden />
          </button>
        )}
      </div>
    </div>
  )
})
