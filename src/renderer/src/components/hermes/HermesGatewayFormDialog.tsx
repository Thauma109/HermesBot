import { useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { localizeText, t } from '@/lib/i18n'
import { gatewayError } from './hermesGatewayData'

export const gatewayField = 'input-surface w-full min-w-0 px-3 py-2 text-[13px]'
export const gatewayTextarea = gatewayField + ' resize-y font-mono leading-6'

export function GatewayFormDialog({ title, scope, submit, label, danger, disabled, onClose, children }: {
  title: string; scope?: string; submit: () => Promise<void>; label: string
  danger?: boolean; disabled?: boolean; onClose: () => void; children: ReactNode
}) {
  const inFlight = useRef(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const run = async () => {
    if (inFlight.current || disabled) return
    inFlight.current = true
    setSaving(true)
    setError(undefined)
    try {
      await submit()
      onClose()
    } catch (error) {
      setError(gatewayError(error))
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  return (
    <Dialog open title={title} description={scope} showDescription={Boolean(scope)} onOpenChange={open => {
      if (!open && !inFlight.current) onClose()
    }}>
      <form onSubmit={event => { event.preventDefault(); void run() }} className="grid gap-3 text-[13px] text-ink-secondary">
        <fieldset disabled={saving} className="grid min-w-0 gap-3">{children}</fieldset>
        {error && <p role="alert" className="text-status-error">{localizeText(error)}</p>}
        <div className="flex justify-end gap-2">
          <Button size="sm" onClick={onClose} disabled={saving}>{t('取消')}</Button>
          <Button size="sm" type="submit" variant={danger ? 'danger-confirm' : 'primary'} disabled={saving || disabled}>
            {saving ? t('处理中…') : label}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
