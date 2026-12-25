import { memo, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  Copy,
  Cpu,
  EyeOff,
  Gauge,
  Info,
  MessageSquareWarning,
  OctagonAlert,
  Puzzle,
  RotateCcw,
  ServerCrash,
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

interface NoticeVisualMeta {
  icon: LucideIcon
  categoryLabel: string
  subLabel?: string
}

function noticeToneClasses(tone: HermesSystemNoticeTone): {
  card: string
  badge: string
  icon: string
  detail: string
} {
  switch (tone) {
    case 'error':
      return {
        card: 'border-status-error/25 bg-status-error/[0.06]',
        badge: 'text-status-error-ink',
        icon: 'text-status-error-ink',
        detail: 'border-status-error/15 bg-surface/75'
      }
    case 'warning':
      return {
        card: 'border-status-attention/25 bg-status-attention/[0.06]',
        badge: 'text-status-attention-ink',
        icon: 'text-status-attention-ink',
        detail: 'border-status-attention/15 bg-surface/75'
      }
    case 'info':
      return {
        card: 'border-status-busy/25 bg-status-busy/[0.05]',
        badge: 'text-status-busy-ink',
        icon: 'text-status-busy-ink',
        detail: 'border-status-busy/15 bg-surface/75'
      }
    case 'neutral':
    default:
      return {
        card: 'border-line bg-main/65',
        badge: 'text-ink-secondary',
        icon: 'text-ink-muted',
        detail: 'border-line bg-surface/75'
      }
  }
}

function iconForNoticeKind(kind: HermesSystemNoticeKind): LucideIcon {
  switch (kind) {
    case 'failed_turn':
      return AlertTriangle
    case 'content_refused':
      return ShieldAlert
    case 'turn_explainer':
      return MessageSquareWarning
    case 'provider_error':
      return ServerCrash
    case 'policy_blocked':
      return OctagonAlert
    case 'context_limit':
      return Gauge
    case 'turn_error':
      return AlertTriangle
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
    default:
      return Info
  }
}

export function resolveNoticeDisplayCopy(
  notice: HermesSystemNotice,
  fallbackText: string,
  t: (key: string, params?: Record<string, string | number>) => string
): { meta: NoticeVisualMeta; body: string } {
  const icon = iconForNoticeKind(notice.kind)
  const rawBody = (notice.body ?? fallbackText).trim()

  switch (notice.kind) {
    case 'failed_turn': {
      if (notice.code === 'request_not_processed' || rawBody === HERMES_FAILED_TURN_NOTICE) {
        return {
          meta: { icon, categoryLabel: t('系统提醒'), subLabel: t('请求未处理') },
          body: t('这条请求未被处理，如需继续执行请重新发送。')
        }
      }
      if (notice.code === 'partial_failed_turn' || rawBody === HERMES_PARTIAL_FAILED_TURN_NOTICE) {
        return {
          meta: { icon, categoryLabel: t('系统提醒'), subLabel: t('本轮未完成') },
          body: t('本轮未能完成，部分操作可能已经执行；重新发送前请先确认实际结果。')
        }
      }
      if (notice.code === 'automation_interrupted' || rawBody === HERMES_AUTOMATION_INTERRUPTED_NOTICE) {
        return {
          meta: { icon, categoryLabel: t('系统提醒'), subLabel: t('自动任务已中断') },
          body: t('一条自动任务被中断且未重新执行，部分操作可能已经运行；请先核对实际结果。')
        }
      }
      return {
        meta: { icon, categoryLabel: t('系统提醒'), subLabel: t('本轮未完成') },
        body: rawBody || t('这条请求未被处理，如需继续执行请重新发送。')
      }
    }
    case 'content_refused':
      return {
        meta: { icon, categoryLabel: t('安全策略拦截'), subLabel: notice.presentation === 'refused_user' ? t('已移出后续上下文') : undefined },
        body: rawBody === HERMES_CONTENT_REFUSED_NOTICE || !rawBody
          ? t('该消息被模型安全过滤器拦截，已移出后续对话上下文，不会影响你继续提问。')
          : rawBody
      }
    case 'turn_explainer':
      return {
        meta: { icon, categoryLabel: t('无回复说明') },
        body: rawBody
      }
    case 'provider_error':
      return {
        meta: { icon, categoryLabel: t('模型服务异常') },
        body: rawBody
      }
    case 'policy_blocked':
      return {
        meta: { icon, categoryLabel: t('策略或访问受限') },
        body: rawBody
      }
    case 'context_limit':
      return {
        meta: { icon, categoryLabel: t('上下文长度受限') },
        body: rawBody
      }
    case 'turn_error':
      return {
        meta: { icon, categoryLabel: t('本轮执行异常') },
        body: rawBody
      }
    case 'plugin_card':
      return {
        meta: { icon, categoryLabel: t('插件通知'), subLabel: notice.pluginId || notice.title },
        body: rawBody
      }
    case 'model_switch':
      return {
        meta: { icon, categoryLabel: notice.title ? t('已切换模型 · {model}', { model: notice.title }) : t('已切换模型') },
        body: ''
      }
    case 'personality_switch':
      return {
        meta: { icon, categoryLabel: notice.code === 'cleared' ? t('已重置默认对话风格') : t('已切换对话风格') },
        body: ''
      }
    case 'auto_continue':
      return {
        meta: { icon, categoryLabel: t('已自动恢复中断的对话') },
        body: ''
      }
    case 'compaction':
      return {
        meta: {
          icon,
          categoryLabel: notice.compactedMessages
            ? t('上下文已压缩 · 已归档 {count} 条消息', { count: notice.compactedMessages })
            : t('上下文已压缩')
        },
        body: rawBody
      }
    case 'runtime_notice':
    default:
      return {
        meta: { icon, categoryLabel: t('系统通知') },
        body: rawBody
      }
  }
}

export const SystemNoticeRow = memo(function SystemNoticeRow({
  message,
  notice,
  onHide
}: SystemNoticeRowProps) {
  const t = useT()
  const [summaryOpen, setSummaryOpen] = useState(false)
  const { copied, copy } = useClipboardFeedback(message.id)
  const { meta, body } = resolveNoticeDisplayCopy(notice, message.text, t)
  const Icon = meta.icon
  const toneStyles = noticeToneClasses(notice.tone)
  const clock = formatClock(message.createdAt)
  const copyPayload = notice.presentation === 'refused_user'
    ? message.text
    : [body, notice.detail].filter(Boolean).join('\n\n') || message.text

  if (notice.presentation === 'pill') {
    const hasSummary = notice.kind === 'compaction' && Boolean(body)
    return (
      <div
        data-system-notice={notice.kind}
        data-system-notice-presentation="pill"
        role="note"
        className="my-2 flex flex-col items-center gap-1.5"
      >
        <div className="inline-flex max-w-full flex-wrap items-center justify-center gap-1.5 rounded-full border border-line bg-surface/85 px-3 py-1 text-[11.5px] leading-4 text-ink-secondary shadow-soft">
          <Icon className={cn('size-3 shrink-0', toneStyles.icon)} aria-hidden />
          <span className="truncate font-medium">{meta.categoryLabel}</span>
          <time dateTime={new Date(message.createdAt).toISOString()} className="tabular-nums text-ink-muted">
            {clock}
          </time>
          {hasSummary && (
            <button
              type="button"
              aria-expanded={summaryOpen}
              onClick={() => setSummaryOpen(open => !open)}
              className="ml-0.5 inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[11px] font-medium text-ink-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <span>{summaryOpen ? t('收起摘要') : t('查看摘要')}</span>
              <ChevronDown className={cn('size-3 transition-transform', summaryOpen && 'rotate-180')} aria-hidden />
            </button>
          )}
        </div>
        {hasSummary && summaryOpen && (
          <div
            data-system-notice-summary=""
            className="w-full max-w-[680px] rounded-xl border border-line bg-main/70 px-3.5 py-2.5 text-[12px] leading-[18px] text-ink-secondary whitespace-pre-wrap [overflow-wrap:anywhere]"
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
          <div className="chat-text max-w-[min(78%,calc(100%-64px))] rounded-[18px] border border-dashed border-line-strong bg-sunken/55 px-3 py-[7px] text-[15px] leading-[22px] text-ink-secondary opacity-85 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {message.text}
          </div>
        )}
        <div
          role="note"
          className={cn(
            'mt-1.5 flex max-w-[min(84%,620px)] items-start gap-2 rounded-xl border px-3 py-2 text-[12px] leading-[17px]',
            toneStyles.card
          )}
        >
          <Icon className={cn('mt-0.5 size-3.5 shrink-0', toneStyles.icon)} aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
              <span className={cn('font-medium', toneStyles.badge)}>{meta.categoryLabel}</span>
              {meta.subLabel && <span className="text-[11px] text-ink-muted">· {meta.subLabel}</span>}
              <time dateTime={new Date(message.createdAt).toISOString()} className="ml-auto text-[11px] tabular-nums text-ink-muted">
                {clock}
              </time>
            </div>
            <p className="mt-0.5 text-ink-secondary [overflow-wrap:anywhere]">{body}</p>
          </div>
        </div>
        <div className="mt-1 flex items-center gap-1.5 px-1.5 text-[11px] text-ink-muted opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100">
          {copyPayload && (
            <button
              type="button"
              onClick={() => void copy(copyPayload)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink"
            >
              {copied ? <Check className="size-3" aria-hidden /> : <Copy className="size-3" aria-hidden />}
              <span>{copied ? t('已复制') : t('复制原文')}</span>
            </button>
          )}
          {onHide && (
            <button
              type="button"
              onClick={() => onHide(message.id)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink"
            >
              <EyeOff className="size-3" aria-hidden />
              <span>{t('在本机隐藏')}</span>
            </button>
          )}
        </div>
      </div>
    )
  }

  const showCodeBadge = Boolean(
    notice.code &&
    ![
      'request_not_processed',
      'partial_failed_turn',
      'automation_interrupted',
      'failed_turn',
      'no_reply',
      'system_message',
      'interrupted_warning'
    ].includes(notice.code)
  )

  return (
    <div
      data-system-notice={notice.kind}
      data-system-notice-tone={notice.tone}
      data-system-notice-presentation="card"
      role="note"
      className={cn(
        'mx-auto my-1.5 w-full max-w-[720px] rounded-2xl border px-3.5 py-2.5 text-[13px] leading-[19px] shadow-soft',
        toneStyles.card
      )}
    >
      <div className="flex items-center gap-2">
        <span className={cn('inline-flex items-center gap-1.5 text-[12px] font-semibold', toneStyles.badge)}>
          <Icon className="size-3.5 shrink-0" aria-hidden />
          <span>{meta.categoryLabel}</span>
        </span>
        {meta.subLabel && (
          <span className="rounded-full bg-surface/80 px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
            {meta.subLabel}
          </span>
        )}
        {showCodeBadge && (
          <code className="rounded bg-surface/75 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-muted">
            {notice.code}
          </code>
        )}
        <div className="ml-auto flex items-center gap-1 text-[11px] text-ink-muted">
          <time dateTime={new Date(message.createdAt).toISOString()} className="tabular-nums">
            {clock}
          </time>
          {copyPayload && (
            <button
              type="button"
              title={copied ? t('已复制') : t('复制原文')}
              aria-label={copied ? t('已复制') : t('复制原文')}
              onClick={() => void copy(copyPayload)}
              className="rounded-md p-1 opacity-0 transition-opacity hover:bg-hover hover:text-ink group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 focus-visible:opacity-100"
            >
              {copied ? <Check className="size-3" aria-hidden /> : <Copy className="size-3" aria-hidden />}
            </button>
          )}
          {onHide && (
            <button
              type="button"
              title={t('在本机隐藏')}
              aria-label={t('在本机隐藏')}
              onClick={() => onHide(message.id)}
              className="rounded-md p-1 opacity-0 transition-opacity hover:bg-hover hover:text-ink group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 focus-visible:opacity-100"
            >
              <EyeOff className="size-3" aria-hidden />
            </button>
          )}
        </div>
      </div>

      {body && (
        <p className="chat-text mt-1.5 text-ink whitespace-pre-wrap [overflow-wrap:anywhere]">
          {body}
        </p>
      )}

      {notice.fix && (
        <p className="mt-1.5 text-[12px] leading-[17px] text-ink-secondary [overflow-wrap:anywhere]">
          {t('建议：{hint}', { hint: notice.fix })}
        </p>
      )}

      {notice.detail && (
        <details
          data-system-notice-detail=""
          className={cn('group/sysdetail mt-2 overflow-hidden rounded-xl border', toneStyles.detail)}
        >
          <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-1.5 text-[11.5px] font-medium text-ink-muted hover:text-ink [&::-webkit-details-marker]:hidden">
            <ChevronDown className="size-3 shrink-0 transition-transform group-open/sysdetail:rotate-180" aria-hidden />
            <span>{t('查看技术详情')}</span>
          </summary>
          <div className="border-t border-line px-2.5 py-2 font-mono text-[11.5px] leading-[17px] text-ink-secondary whitespace-pre-wrap [overflow-wrap:anywhere]">
            {notice.detail}
          </div>
        </details>
      )}
    </div>
  )
})
