import { useLayoutEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import type { ApprovalDecision, MuseApproval, MuseApprovalOption } from '@adapters/types'
import {
  extractApprovalMetadata,
  isUploadApproval,
  resolveApprovalOptions
} from '@shared/museApprovals'
import { ArkShieldVaultSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'

/** Registrable domain for the "always" note: agent.qq.com → qq.com. Heuristic, display only. */
function baseDomain(host: string): string {
  const parts = host.split('.').filter(Boolean)
  if (parts.length <= 2) return host
  const sld = parts[parts.length - 2]!
  const twoPart = ['com', 'net', 'org', 'gov', 'edu', 'co', 'ac'].includes(sld) && parts[parts.length - 1]!.length === 2
  return parts.slice(twoPart ? -3 : -2).join('.')
}

export function formatApprovalOptionLabel(
  approval: MuseApproval,
  option: MuseApprovalOption,
  serviceName?: string
): string {
  if (option.label) return option.label
  switch (option.kind) {
    case 'allow_once':
      return t('Allow once')
    case 'allow_session':
      return t('Allow for this task')
    case 'allow_always': {
      switch (option.scope) {
        case 'connector_all_actions':
          return serviceName
            ? t('Always allow all {service} actions', { service: serviceName })
            : t('Always allow all connector actions')
        case 'entity':
          return t('Always allow for this item')
        case 'recipient':
          return t('Always allow this recipient')
        case 'destination':
          return t('Always allow this destination')
        case 'destination_domain':
          return isUploadApproval(approval)
            ? t('Always allow uploads to this site')
            : t('Always allow this site')
        default:
          if (approval.host) {
            return isUploadApproval(approval)
              ? t('Always allow uploads to this site')
              : t('Always allow this site')
          }
          return t('Always allow')
      }
    }
    case 'deny_always':
      return t('Always deny')
    case 'deny':
      return t('Deny')
    default:
      return option.kind
  }
}

export function formatApprovalTitle(approval: MuseApproval): string {
  if (approval.hasExplicitTitle) return approval.title
  if (approval.host) return t('Allow Muse to share information with {host}?', { host: approval.host })
  return approval.title
}

/** One Sentinel card, in the conversation — mirrors the official Muse permission prompt. Never auto-decides. */
export function ApprovalCard({
  approval,
  busy,
  submitting,
  enterToAllowOnce,
  navigation,
  onDecide
}: {
  approval: MuseApproval
  busy: boolean
  enterToAllowOnce?: boolean
  submitting?: ApprovalDecision
  navigation?: ReactNode
  onDecide: (option: MuseApprovalOption) => void
}) {
  const [open, setOpen] = useState(false)
  const detailsId = useId()
  const allowOnceButton = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (!enterToAllowOnce || busy) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || event.repeat || event.isComposing || event.keyCode === 229 ||
          event.defaultPrevented || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
      const composer = document.querySelector<HTMLTextAreaElement>('textarea[data-approval-shortcut-ready]')
      const target = event.target
      if (document.querySelector('[data-clarify-card]')) return
      // Leave explicit editing and approval choices to their own keyboard handlers.
      if (target instanceof Element && target !== composer &&
          target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), button, a[href], summary, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [tabindex]:not([tabindex="-1"]), [data-clarify-card]')) return
      if (!composer || composer.value ||
          document.querySelector('[role="dialog"][data-state="open"], [aria-modal="true"], [role="menu"], [role="listbox"]')) return
      const button = allowOnceButton.current
      if (!button || button.disabled) return
      event.preventDefault()
      event.stopPropagation()
      button.click()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [enterToAllowOnce, busy])
  const host = approval.host
  const meta = extractApprovalMetadata(approval)
  const options = resolveApprovalOptions(approval)
  const description = approval.detail ?? approval.reason
  const title = formatApprovalTitle(approval)
  const facts: Array<[string, string]> = []
  if (meta.filename) facts.push([t('File'), meta.filename])
  if (host) facts.push([t('Destination'), `${meta.scheme ?? 'https'}://${host}${meta.path ?? ''}`])
  if (meta.method) facts.push([t('Method'), meta.method])
  if (meta.serviceName) facts.push([t('Service'), meta.serviceName])
  if (approval.reason && approval.reason !== description) facts.push([t('Reason'), approval.reason])
  const preview = meta.preview
  const previewText = description?.trim() || facts[0]?.[1] || (typeof preview === 'string' ? preview : undefined)
  const showDomainScopeNote =
    Boolean(host) &&
    options.some((o) => o.kind === 'allow_always' && (!o.scope || o.scope === 'destination_domain'))

  return (
    <div
      role="group"
      aria-label={title}
      className="mx-auto mb-2 w-full max-w-[720px] overflow-hidden rounded-2xl border border-line-strong bg-surface"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailsId}
        aria-label={`${title} · ${t(open ? 'Hide details' : 'Show details')}`}
        className="flex w-full items-start gap-2.5 px-3.5 py-2.5 text-left outline-none hover:bg-ink/[0.03] focus-visible:bg-status-busy/10"
        onClick={event => {
          if (event.detail > 0) event.currentTarget.blur()
          setOpen(value => !value)
        }}
      >
        <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-status-attention/12 text-status-attention-ink">
          <ArkShieldVaultSvg className="size-4" />
        </span>
        <span className="min-w-0 flex-1 pt-0.5">
          <span className={cn('block text-[14px] leading-5 font-medium text-ink',
            open ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'truncate')}>{title}</span>
          {!open && previewText && previewText !== title.trim() && (
            <span className="mt-0.5 line-clamp-2 text-[12px] leading-4 text-ink-secondary [overflow-wrap:anywhere]">{previewText}</span>
          )}
        </span>
        <ChevronDown className={cn('mt-1.5 size-4 shrink-0 text-ink-muted motion-safe:transition-transform', open && 'rotate-180')} aria-hidden />
      </button>
      <div id={detailsId} hidden={!open}>
        {open && <>
          {description && description.trim() !== title.trim() && (
            <p className="mx-3.5 max-h-40 overflow-auto whitespace-pre-wrap text-[13px] leading-[19px] text-ink-secondary [overflow-wrap:anywhere]">{description}</p>
          )}
          {(facts.length > 0 || preview != null) && (
            <div className="mx-3.5 mt-1.5 rounded-lg bg-sunken px-3 py-2 text-[12px]">
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                {facts.map(([k, v]) => (
                  <div key={k} className="contents">
                    <dt className="text-ink-muted">{k}</dt>
                    <dd className="min-w-0 break-all text-ink">{v}</dd>
                  </div>
                ))}
              </dl>
              {preview != null && (
                <pre className="mt-1.5 max-h-40 overflow-auto font-mono text-[11.5px] whitespace-pre-wrap text-ink-secondary">
                  {typeof preview === 'string' ? preview : JSON.stringify(preview, null, 2)}
                </pre>
              )}
            </div>
          )}
        </>}
      </div>
      <div className={cn('flex flex-wrap items-center justify-end gap-1.5 border-t border-line px-3.5 py-2', open && 'mt-2')}>
        {navigation}
        {showDomainScopeNote && host && (
          <p className="mr-auto text-[11.5px] text-ink-muted">
            {t('“Always allow” covers {domain} and its subdomains', { domain: baseDomain(host) })}
          </p>
        )}
        {options.map((opt, idx) => (
          <Button
            key={`${opt.kind}:${opt.scope ?? idx}`}
            ref={enterToAllowOnce && opt.kind === 'allow_once' ? allowOnceButton : undefined}
            aria-keyshortcuts={enterToAllowOnce && opt.kind === 'allow_once' ? 'Enter' : undefined}
            size="sm"
            variant={
              idx === 0 && (opt.kind === 'allow_once' || opt.kind === 'allow_session' || opt.kind === 'allow_always')
                ? 'primary'
                : 'secondary'
            }
            className={cn('transition-none active:scale-100', submitting === opt.kind && 'disabled:bg-ink disabled:text-main disabled:opacity-100')}
            disabled={busy}
            aria-label={submitting === opt.kind ? t('{label}，提交中', { label: formatApprovalOptionLabel(approval, opt, meta.serviceName) }) : undefined}
            onClick={() => onDecide(opt)}
          >
            <span className="grid place-items-center">
              <span className={cn('col-start-1 row-start-1', submitting === opt.kind && 'invisible')}>
                {formatApprovalOptionLabel(approval, opt, meta.serviceName)}
              </span>
              <span aria-hidden="true" className={cn('col-start-1 row-start-1', submitting !== opt.kind && 'invisible')}>{t('提交中')}</span>
            </span>
          </Button>
        ))}
      </div>
      <span role="status" className="sr-only">{submitting && t('正在提交审批选择')}</span>
    </div>
  )
}
