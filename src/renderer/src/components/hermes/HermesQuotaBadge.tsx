import { ChartNoAxesColumn, RefreshCw } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { HermesProviderQuota } from '@shared/ipc'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { localizeText, t } from '@/lib/i18n'
import { usePrefsStore } from '@/store/prefsStore'

const percentZh = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
const percentEn = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })

export function HermesQuotaBadge({ quota, otherQuotas, current = true, loading, failed, providersFailed,
  onRefresh, refreshDisabled, describeReset, sourceLabel }: {
  quota?: HermesProviderQuota
  otherQuotas?: readonly HermesProviderQuota[]
  current?: boolean
  loading?: boolean
  failed: boolean
  providersFailed?: boolean
  onRefresh?: () => void
  refreshDisabled?: boolean
  sourceLabel?: string
  describeReset: (reset: string) => string
}) {
  const locale = usePrefsStore.getState().locale
  const percent = locale === 'en' ? percentEn : percentZh
  const windowLabel = (label: string) => label === 'Session' ? t('短周期') : label === 'Weekly' ? t('每周') : label
  const detailsId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const [mode, setMode] = useState<'closed' | 'preview' | 'pinned'>('closed')
  const open = mode !== 'closed'
  const primary = quota?.windows.find(window => window.label === 'Session') ?? quota?.windows[0]
  const provider = quota?.provider?.toLowerCase()
  const otherProviders = otherQuotas?.filter(item => !provider || item.provider?.toLowerCase() !== provider) ?? []
  const providers = quota && (quota.provider || primary || quota.notes.length) ? [quota, ...otherProviders] : otherProviders

  useEffect(() => {
    if (!open) return
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (rootRef.current?.contains(document.activeElement)) {
        buttonRef.current?.focus()
      }
      setMode('closed')
    }
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setMode('closed')
      }
    }
    document.addEventListener('keydown', dismiss)
    document.addEventListener('pointerdown', dismissOutside)
    return () => {
      document.removeEventListener('keydown', dismiss)
      document.removeEventListener('pointerdown', dismissOutside)
    }
  }, [open])

  const showPreview = () => setMode(current => current === 'closed' ? 'preview' : current)
  const closePreview = () => setMode(current => current === 'preview' ? 'closed' : current)
  const reading = primary ? percent.format(primary.remainingPercent) : undefined
  const low = primary !== undefined && primary.remainingPercent <= 15
  const label = primary ? t('{window}剩余额度 {reading}%', { window: windowLabel(primary.label), reading: reading! })
    : loading ? t('正在读取订阅额度') : failed && !providers.length ? t('暂时无法读取订阅额度') : t('查看供应商额度')

  return (
    <div ref={rootRef} className="relative shrink-0"
      onPointerEnter={showPreview}
      onPointerLeave={event => { if (!event.currentTarget.querySelector(':focus-visible')) closePreview() }}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget) && !event.currentTarget.matches(':hover')) closePreview()
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        data-hermes-quota-badge
        aria-label={label}
        aria-busy={loading}
        aria-expanded={open}
        aria-controls={detailsId}
        onFocus={showPreview}
        onClick={() => setMode(current => current === 'pinned' ? 'closed' : 'pinned')}
        className={cn(
          'no-drag press grid h-9 w-11 place-items-center rounded-lg transition-colors duration-150',
          'hover:bg-sunken focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-600',
          open && 'bg-sunken'
        )}
      >
        {primary ? <span aria-hidden className="flex w-8 flex-col items-center gap-1">
          <span className={cn(
            'flex items-baseline gap-px text-[12px] font-semibold leading-none tracking-tight tabular-nums',
            low ? 'text-status-error-ink' : 'text-ink'
          )}>{reading}<span className="text-[8px] font-medium">%</span></span>
          <span className={cn(
            'h-[3px] w-full overflow-hidden rounded-full',
            low ? 'bg-status-error/15' : 'bg-line-strong'
          )}>
            <span className={cn('block h-full rounded-full', low ? 'bg-status-error-ink' : 'bg-ink-secondary')}
              style={{ width: `${primary.remainingPercent}%` }} />
          </span>
        </span> : <ChartNoAxesColumn aria-hidden className="size-4 text-ink-secondary" />}
      </button>

      <div id={detailsId} hidden={!open} className="absolute bottom-full left-0 z-40 w-64 pb-2">
        <div role="region" aria-label={t('供应商额度')} tabIndex={mode === 'pinned' ? 0 : -1}
          className="max-h-[min(22rem,70vh)] overflow-auto overscroll-contain rounded-xl border border-line bg-surface p-3 text-[11.5px] text-ink shadow-pop focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-600">
          <header className="flex min-h-7 items-center justify-between gap-2">
            <div className="min-w-0">
              <h3 className="text-[12px] font-semibold">{t('供应商额度')}</h3>
              {sourceLabel && <p className="truncate text-[10.5px] text-ink-secondary" title={sourceLabel}>{sourceLabel}</p>}
            </div>
            {onRefresh && <IconButton size="sm" label={t('刷新额度')} data-hermes-quota-refresh className="rounded-md aria-disabled:opacity-35"
              disabled={refreshDisabled} aria-disabled={loading || undefined} onClick={() => {
                if (loading || refreshDisabled) return
                setMode('pinned')
                onRefresh()
              }}>
              <RefreshCw aria-hidden className={cn(loading && 'motion-safe:animate-spin')} />
            </IconButton>}
          </header>
          {providers.length > 0 && <div className="mt-2">
            {providers.map((item, index) => {
              const providerName = item.provider === 'openai-codex' ? 'GPT / Codex' : item.providerName ?? item.provider ?? t('未识别供应商')
              return (
                <section key={`${item.provider ?? 'unknown'}:${index}`}
                  className="border-t border-line py-2.5 first:border-t-0 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <h4 className="min-w-0 break-words font-semibold">{providerName}</h4>
                    {item === quota && (current || primary) && <span className="text-[10.5px] text-ink-secondary">
                      {current ? t('当前会话') : t('上次读数')}
                    </span>}
                  </div>
                  {item.plan && <p className="mt-0.5 break-words text-ink-secondary">{item.plan}</p>}
                  {item.windows.length > 0 && <dl className="mt-1.5 space-y-1.5">
                    {item.windows.map((window, index) => (
                      <div key={`${window.label}:${index}`} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2">
                        <dt className="min-w-0 break-words">{windowLabel(window.label)}</dt>
                        <dd className={cn('font-medium tabular-nums', window.remainingPercent <= 15 && 'text-status-error-ink')}>
                          {t('剩余 {percent}%', { percent: percent.format(window.remainingPercent) })}
                        </dd>
                        {window.reset && <dd className="col-span-2 break-words text-[10.5px] text-ink-secondary">
                          {describeReset(window.reset)}
                        </dd>}
                      </div>
                    ))}
                  </dl>}
                  {item.notes.length > 0 && <ul className="mt-1.5 space-y-1 break-words text-[10.5px] text-ink-secondary">
                    {item.notes.map((note, index) => <li key={index}>{localizeText(note)}</li>)}
                  </ul>}
                  {item.windows.length === 0 && item.notes.length === 0 && <p className="mt-1 text-[10.5px] text-ink-secondary">
                    {item.supported ? t('暂未返回额度读数。') : t('当前网关未提供可查询的额度。')}
                  </p>}
                </section>
              )
            })}
          </div>}
          {loading && <p role="status" className="mt-2 text-ink-secondary">{primary ? t('正在刷新额度…') : t('正在读取订阅额度…')}</p>}
          {!providers.length && !loading && !failed && !providersFailed && <p className="mt-2 text-ink-secondary">{t('网关未返回供应商额度。')}</p>}
          {failed && <p className="mt-2 text-status-error-ink">
            {primary ? t('刷新失败，显示上次读数。') : t('暂时无法读取当前供应商额度。')}
          </p>}
          {providersFailed && <p className="mt-2 text-status-error-ink">
            {otherProviders.length ? t('供应商列表刷新失败，显示上次列表。') : t('暂时无法读取供应商列表。')}
          </p>}
        </div>
      </div>
    </div>
  )
}
