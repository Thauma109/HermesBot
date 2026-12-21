import { useEffect, type ReactNode } from 'react'
import { ChartNoAxesColumnIncreasing, Download, FileUp, MessageSquarePlus, Minimize2, Plus } from 'lucide-react'
import { IconButton } from '@/components/ui/IconButton'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { useHermesSessionCreationReason } from '@/hooks/useHermesSessionCreationReason'
import { useHermesBotStatus } from '@/hooks/useHermesBotStatus'
import { localizeText, t } from '@/lib/i18n'
import { useHermesLoginVersion } from '@/store/hermesLogin'
import type { Bot } from '@/types'
import { HermesApprovalModeMenu } from './HermesApprovalModeMenu'
import { prefetchProfileSettings } from './hermesProfileSettings'

interface Props {
  bot: Bot
  sending: boolean
  connected: boolean
  running?: string
  sendPaused?: boolean
  sendActions?: ReactNode
  onOpenChange?: (open: boolean) => void
  onCloseAutoFocus?: (event: Event) => void
  changingConnection?: boolean
  onUpload: () => void
  onCommand: (name: string, busy: boolean) => void
}

export function HermesSessionCommands({ bot, sending, connected, running, sendPaused, sendActions, onOpenChange, onCloseAutoFocus, changingConnection, onUpload, onCommand }: Props) {
  const creationReason = useHermesSessionCreationReason(bot)
  const { status, compacting } = useHermesBotStatus(bot)
  const busy = status === 'busy' || status === 'attention' || status === 'unconfirmed' || sending
  const offline = !connected || status === 'offline' || status === 'error'
  const accountId = bot.activeAccountId
  const loginVersion = useHermesLoginVersion(accountId)
  const approvalAvailable = Boolean(bot.hermesFace && !offline && !changingConnection)
  useEffect(() => {
    if (approvalAvailable) prefetchProfileSettings(accountId, loginVersion)
  }, [accountId, approvalAvailable, loginVersion])
  const stored = Boolean(bot.activeSessionId && !bot.activeSessionId.startsWith('draft_'))
  const commands = [
    ...(bot.hermesFace ? [
      { name: 'compress', label: compacting || running === 'compress' ? t('压缩中…') : t('压缩上下文'), icon: Minimize2, disabled: !stored || busy },
      { name: 'usage', label: t('查看用量'), icon: ChartNoAxesColumnIncreasing, disabled: false },
      { name: 'export', label: t('导出会话'), icon: Download, disabled: !stored }
    ] : []),
    { name: 'new', label: t('新会话'), icon: MessageSquarePlus, disabled: Boolean(creationReason) }
  ]
  return (
    <Menu onOpenChange={open => {
      onOpenChange?.(open)
      if (open && approvalAvailable) prefetchProfileSettings(accountId, loginVersion)
    }}>
      <MenuTrigger asChild>
        <IconButton label={t('附件与常用命令')}
          className="size-7 rounded-full bg-ink/[0.06] ring-[0.5px] ring-ink/[0.08] text-ink-muted hover:bg-ink/[0.09] hover:text-ink [&_svg]:size-4">
          <Plus />
        </IconButton>
      </MenuTrigger>
      <MenuContent side="top" align="start" aria-label={t('附件与常用命令')} onCloseAutoFocus={onCloseAutoFocus}>
        <MenuItem onSelect={onUpload}><FileUp aria-hidden />{t('上传文件')}</MenuItem>
        <MenuSeparator />
        {commands.map(({ name, label, icon: Icon, disabled }) => (
          <MenuItem key={name} disabled={disabled || offline || Boolean(running) || Boolean(sendPaused)}
            hint={name === 'new' && creationReason ? localizeText(creationReason) : undefined} onSelect={() => onCommand(name, busy)}>
            <Icon aria-hidden />{label}
          </MenuItem>
        ))}
        {bot.hermesFace && (
          <>
            <MenuSeparator />
            {approvalAvailable ? <HermesApprovalModeMenu botId={bot.id} accountId={accountId} />
              : <MenuLabel>{t('连接网关后可切换审批模式')}</MenuLabel>}
          </>
        )}
        {sendActions && !sendPaused && (
          <>
            <MenuSeparator />
            <MenuLabel>{t('本条消息的发送方式')}</MenuLabel>
            {sendActions}
          </>
        )}
      </MenuContent>
    </Menu>
  )
}
