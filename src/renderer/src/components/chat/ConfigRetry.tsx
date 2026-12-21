import { useRef, useState } from 'react'
import { RotateCw } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { t } from '@/lib/i18n'
import { hermesLoginVersion, useHermesLoginVersion } from '@/store/hermesLogin'
import { pendingHermesTurnSettings } from '@/store/hermesTurnPresets'
import { hermesModelTargetKey, usePrefsStore } from '@/store/prefsStore'
import type { ChatMessage } from '@/types'

interface RetryProps {
  message: ChatMessage
  botActiveSessionId?: string | null
  onRetry: (messageId: string, fallback?: 'current-settings') => void
}

// An explicit rejection clears the preset for future messages. Retrying
// this bubble must not silently fall back to the previous model or effort.
export function ConfigRetry({ message, botActiveSessionId, onRetry }: RetryProps) {
  const version = useHermesLoginVersion(message.accountId)
  const [confirmVersion, setConfirmVersion] = useState<number>()
  const cancel = useRef<HTMLButtonElement>(null)
  const model = message.hermesRejectedSetting === 'model'
  const retry = () => {
    if (hermesLoginVersion(message.accountId) !== version) return
    const target = hermesModelTargetKey(message.accountId, botActiveSessionId ?? undefined)
    const settings = pendingHermesTurnSettings(usePrefsStore.getState(), target)
    if (model ? settings.dashboardModel : settings.dashboardReasoningEffort) onRetry(message.id)
    else setConfirmVersion(version)
  }
  const preview = message.text.trim()
    ? message.text
    : message.attachments?.length
      ? t('{count} 个附件', { count: message.attachments.length })
      : t('（空消息）')
  return (
    <>
      <button type="button" onClick={retry} className="inline-flex shrink-0 items-center gap-1 rounded px-1 font-medium hover:underline">
        <RotateCw className="size-3" aria-hidden /> {t('Retry')}
      </button>
      <Dialog key={version} open={confirmVersion === version} onOpenChange={open => { if (!open) setConfirmVersion(undefined) }}
        title={t('按当前会话设置重试？')}
        description={model
          ? t('上次选择的模型未生效，继续发送可能使用原来的模型。你也可以取消后在右侧重新选择会话模型。')
          : t('上次选择的思考深度未生效，继续发送将使用当前设置。你也可以取消后在右侧重新选择思考深度。')}
        showDescription
        onOpenAutoFocus={event => { event.preventDefault(); cancel.current?.focus() }}
        footer={<>
          <Button ref={cancel} size="sm" variant="secondary" onClick={() => setConfirmVersion(undefined)}>{t('取消')}</Button>
          <Button size="sm" onClick={() => {
            setConfirmVersion(undefined)
            if (confirmVersion === hermesLoginVersion(message.accountId)) onRetry(message.id, 'current-settings')
          }}>{t('按当前设置重试')}</Button>
        </>}>
        <p className="truncate rounded-lg bg-sunken px-3 py-2 text-[12.5px] text-ink-secondary">{preview}</p>
      </Dialog>
    </>
  )
}
