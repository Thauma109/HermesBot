import type { ConnectionStatus } from '@adapters/types'
import { cn } from '@/lib/cn'
import { t, useT } from '@/lib/i18n'

export type BotStatus = ConnectionStatus | 'unread' | 'unconfirmed'

const STATUS_LABEL: Record<BotStatus, string> = {
  online: 'Idle',
  unconfirmed: '状态暂未确认',
  unread: 'New message',
  busy: 'Running',
  attention: 'Action required',
  offline: 'Offline',
  error: 'Error'
}

export function getStatusLabel(status: BotStatus): string {
  return t(STATUS_LABEL[status])
}

const DOT: Record<BotStatus, string> = {
  online: 'bg-status-online',
  unconfirmed: 'bg-ink-muted',
  unread: 'bg-status-online',
  busy: 'bg-status-busy',
  attention: 'bg-status-attention-dot',
  offline: 'bg-status-offline',
  error: 'bg-status-error'
}

interface StatusDotProps {
  status: BotStatus
  className?: string
}

export function StatusDot({ status, className }: StatusDotProps) {
  const translate = useT()
  return (
    <span
      role="img"
      aria-label={translate(STATUS_LABEL[status])}
      data-status-dot={status}
      className={cn('inline-block size-2 shrink-0 rounded-full', DOT[status], className)}
    />
  )
}
