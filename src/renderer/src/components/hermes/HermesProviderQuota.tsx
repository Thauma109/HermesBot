import { Gauge, RefreshCw } from 'lucide-react'
import { useEffect } from 'react'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { localizeText, t } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { useHermesLoginVersion } from '@/store/hermesLogin'
import {
  normalizeQuotaProvider, refreshHermesQuota, rememberHermesQuotaSelection,
  useHermesQuotaCatalogs, useHermesQuotaSelection
} from '@/store/hermesProviderQuota'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { readHermesSessionModel, useHermesSessionProvider } from '@/store/hermesSessionModel'
import { hermesModelTargetKey, usePrefsStore, type Locale } from '@/store/prefsStore'
import { HermesQuotaBadge } from './HermesQuotaBadge'

const percentZh = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
const percentEn = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })
const resetTimeZh = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const resetTimeEn = new Intl.DateTimeFormat('en-US', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

function describeReset(reset: string, locale: Locale) {
  if (/^\d{4}-\d{2}-\d{2}T/.test(reset)) {
    const timestamp = Date.parse(reset)
    if (Number.isFinite(timestamp)) {
      const formatter = locale === 'en' ? resetTimeEn : resetTimeZh
      return t('重置 · {time}', { time: formatter.format(timestamp) })
    }
  }
  if (/^resets in\s+/i.test(reset)) {
    const rawDuration = reset.replace(/^resets in\s+/i, '')
    if (locale === 'en') return `Resets in ${rawDuration}`
    const duration = rawDuration
      .replace(/(\d+)d\b/g, '$1 天').replace(/(\d+)h\b/g, '$1 小时').replace(/(\d+)m\b/g, '$1 分钟')
    return `距重置 ${duration}`
  }
  return reset.replace(/^resets\s+/i, locale === 'en' ? 'Resets · ' : '重置 · ')
}

export function HermesSidebarQuota({ accountIds, accountId, sessionId }: {
  accountIds: readonly string[]; accountId?: string; sessionId?: string
}) {
  const locale = usePrefsStore.getState().locale
  const catalogs = useHermesQuotaCatalogs()
  const remembered = useHermesQuotaSelection(state => state.selected)
  const version = useHermesLoginVersion(accountId ?? '')
  const observed = useHermesSessionProvider(accountId ?? '', sessionId ?? '')
  const route = normalizeQuotaProvider(observed)
  const allowedKey = useBotStore(state => {
    if (!accountId) return JSON.stringify(accountIds)
    if (!accountIds.includes(accountId)) return '[]'
    const botFor = (id: string) => state.bots.find(bot =>
      bot.activeAccountId === id || bot.hermesFace?.accountId === id || bot.accountIds.includes(id)
    )
    const selectedGroup = botFor(accountId)?.hermesFace?.group
    if (!selectedGroup) return JSON.stringify([accountId])
    return JSON.stringify(accountIds.filter(id => id === accountId || botFor(id)?.hermesFace?.group === selectedGroup))
  })
  const allowedAccountIds = JSON.parse(allowedKey) as string[]
  const mayIdentify = Boolean(accountId && allowedAccountIds.includes(accountId) && sessionId && !sessionId.startsWith('draft_'))
  useEffect(() => {
    if (mayIdentify && observed === undefined && accountId && sessionId) {
      void readHermesSessionModel(accountId, sessionId, { skipCatalog: true }).catch(() => undefined)
    }
  }, [accountId, sessionId, version, mayIdentify, observed])
  const eligible = (id?: string) => Boolean(id && allowedAccountIds.includes(id))
  const readable = (id?: string, provider?: string | null) =>
    id && eligible(id) ? catalogs[id]?.overview?.providers.find(row =>
      row.windows.length > 0 && (!provider || normalizeQuotaProvider(row.provider) === provider)) : undefined
  const sessionQuota = route ? readable(accountId, route) : undefined
  const sameAccountRemembered = remembered && (!accountId || remembered.accountId === accountId)
    ? readable(remembered.accountId, remembered.provider) : undefined
  const sameGatewayRemembered = remembered ? readable(remembered.accountId, remembered.provider) : undefined
  const availableAccount = allowedAccountIds.find(id => readable(id))
  const displayAccount = sessionQuota ? accountId
    : sameAccountRemembered ? remembered?.accountId
      : readable(accountId) ? accountId
        : sameGatewayRemembered ? remembered?.accountId
          : availableAccount ?? (eligible(accountId) ? accountId : allowedAccountIds[0])
  const catalog = displayAccount ? catalogs[displayAccount] : undefined
  const defaultProvider = normalizeQuotaProvider(catalog?.overview?.profileProvider)
  const quota = sessionQuota ?? (remembered?.accountId === displayAccount ? sameGatewayRemembered : undefined)
    ?? (defaultProvider ? readable(displayAccount, defaultProvider) : undefined) ?? readable(displayAccount)
  const shownProvider = normalizeQuotaProvider(quota?.provider)
  const sourceLabel = useBotStore(state => displayAccount && displayAccount !== accountId
    ? state.bots.find(bot => bot.activeAccountId === displayAccount || bot.hermesFace?.accountId === displayAccount)?.name ?? t('其他 Bot')
    : undefined)

  // A session with no readable quota leaves the last useful selection in place.
  useEffect(() => {
    if (displayAccount && shownProvider) rememberHermesQuotaSelection(displayAccount, shownProvider)
  }, [displayAccount, shownProvider])

  return <HermesQuotaBadge quota={quota}
    otherQuotas={catalog?.overview?.providers} current={Boolean(sessionQuota)} sourceLabel={sourceLabel}
    loading={allowedAccountIds.some(id => !catalogs[id] || catalogs[id].loading)}
    failed={Boolean(catalog?.failed)}
    onRefresh={() => { for (const id of allowedAccountIds) void refreshHermesQuota(id) }}
    refreshDisabled={!allowedAccountIds.length} describeReset={reset => describeReset(reset, locale)} />
}

export function HermesProviderQuota({ accountId, sessionId, provider, connected = true }: {
  accountId: string; sessionId: string; provider?: string | null; connected?: boolean
}) {
  const locale = usePrefsStore.getState().locale
  const percent = locale === 'en' ? percentEn : percentZh
  const version = useHermesLoginVersion(accountId)
  const target = hermesModelTargetKey(accountId, sessionId)
  const completion = useHermesSessionActivity(state => provider === undefined ? state.turnCompletions[target] : undefined)
  const observed = useHermesSessionProvider(accountId, sessionId)
  const available = Boolean(sessionId && !sessionId.startsWith('draft_'))
  useEffect(() => {
    if (available && connected && provider === undefined) void readHermesSessionModel(accountId, sessionId).catch(() => undefined)
  }, [accountId, sessionId, available, connected, provider, completion, version])
  const route = normalizeQuotaProvider(provider === undefined ? observed : provider)
  const catalog = useHermesQuotaCatalogs(readings => readings[accountId])
  if (!available) return null
  const quota = route ? catalog?.overview?.providers.find(row => normalizeQuotaProvider(row.provider) === route) : undefined
  const loading = connected && Boolean(catalog?.loading)
  const failed = catalog?.failed

  const codex = quota?.provider === 'openai-codex'
  const title = codex ? t('GPT / Codex 订阅额度') : t('供应商额度')
  return (
    <section aria-label={title} aria-busy={loading} className="rounded-xl border border-line bg-surface p-3">
      <div className="flex items-center gap-2">
        <Gauge aria-hidden className="size-4 shrink-0 text-ink-secondary" />
        <div className="min-w-0 flex-1">
          <h3 className="text-[12px] font-semibold text-ink">{title}</h3>
          {(quota?.plan || (quota?.provider && !codex)) && <p className="truncate text-[11px] text-ink-secondary">
            {[codex ? 'ChatGPT' : quota?.provider, quota?.plan].filter(Boolean).join(' · ')}
          </p>}
        </div>
        <IconButton label={t('刷新订阅额度')} size="sm" disabled={loading || !connected}
          onClick={() => { void refreshHermesQuota(accountId) }}>
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
        </IconButton>
      </div>
      {quota && quota.windows.length > 0 && <div className="mt-2.5 space-y-3">
        {quota.windows.map(({ label, remainingPercent, reset }, index) => {
          const windowLabel = label === 'Session' ? t('短周期') : label === 'Weekly' ? t('每周') : label
          const remaining = `${percent.format(remainingPercent)}%`
          return (
            <div key={`${label}:${index}`}>
              <div className="mb-1 flex justify-between gap-2 text-[11.5px] text-ink">
                <span>{windowLabel}</span>
                <span className={cn('shrink-0 font-medium tabular-nums', remainingPercent <= 15 && 'text-status-error')}>
                  {t('剩余 {remaining}', { remaining })}
                </span>
              </div>
              <div role="progressbar" aria-label={t('{window}剩余额度', { window: windowLabel })} aria-valuenow={remainingPercent}
                aria-valuetext={t('剩余 {remaining}', { remaining })}
                className={cn('h-1.5 overflow-hidden rounded-full', remainingPercent === 0 ? 'bg-status-error/15' : 'bg-ink/10')}>
                <div className={cn('h-full rounded-full', remainingPercent <= 15 ? 'bg-status-error' : 'bg-accent-600')}
                  style={{ width: remaining }} />
              </div>
              {reset && <p className="mt-1 break-words text-[10.5px] leading-4 text-ink-secondary">
                {describeReset(reset, locale)}
              </p>}
            </div>
          )
        })}
      </div>}
      {quota && quota.notes.length > 0 && <ul className="mt-2 space-y-1 break-words text-[11px] leading-4 text-ink-secondary">
        {quota.notes.map((note, index) => <li key={index}>{localizeText(note)}</li>)}
      </ul>}
      {loading && !quota && <p className="mt-2 text-[11.5px] text-ink-secondary">{t('正在读取订阅额度…')}</p>}
      {connected && !loading && !failed && !quota && <p className="mt-2 text-[11.5px] text-ink-secondary">
        {catalog?.overview ? t('当前会话暂无可显示的供应商额度。') : t('等待定时刷新，也可手动读取额度。')}
      </p>}
      {failed && <p role="status" className="mt-2 text-[11.5px] text-status-error">
        {quota?.windows.length ? t('刷新失败，显示上次读数。') : t('暂时无法读取订阅额度。')}
      </p>}
      {!loading && !failed && quota && !quota.windows.length && !quota.notes.length &&
        <p className="mt-2 text-[11.5px] text-ink-secondary">
          {quota.supported ? t('当前供应商暂未返回额度。') : t('当前 Hermes 网关未提供可读取的额度。')}
        </p>}
    </section>
  )
}
