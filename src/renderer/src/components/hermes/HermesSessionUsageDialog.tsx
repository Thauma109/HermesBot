import { Activity, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { t } from '@/lib/i18n'
import { canSendFromAccount } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion, useHermesLoginVersion } from '@/store/hermesLogin'
import { hermesModelTargetKey, usePrefsStore } from '@/store/prefsStore'
import { refreshHermesSessionDetails, useHermesSessionDetails } from '@/store/hermesSessionDetails'
import { HermesUsageMetrics } from './HermesContextOverview'
import { HermesProviderQuota } from './HermesProviderQuota'
import { HermesUsagePanel } from './HermesUsagePanel'

const countZh = new Intl.NumberFormat('zh-CN')
const countEn = new Intl.NumberFormat('en-US')
const views = [{ value: 'history', label: '历史用量' }, { value: 'session', label: '当前会话' }] as const

export function HermesSessionUsageDialog({ accountId, sessionId, onClose }: {
  accountId: string; sessionId?: string; onClose: () => void
}) {
  const connected = useBotStore(s => canSendFromAccount(s.accounts[accountId]) && !s.accounts[accountId]?.pending)
  const [view, setView] = useState<(typeof views)[number]['value']>('history')

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }} title={t('用量')}
      description={t('查看当前 Bot 的历史用量，以及当前会话的上下文和运行指标')}
      className="w-[min(94vw,680px)]">
      <SegmentedControl className="mb-4" aria-label={t('用量范围')} value={view}
        options={views.map(item => ({ value: item.value, label: t(item.label) }))} onValueChange={setView} />
      <div hidden={view !== 'history'}>
        {connected ? <HermesUsagePanel key={accountId} accountId={accountId} />
          : <p className="text-[13px] text-ink-secondary">{t('连接 Hermes 后可读取当前 Bot 的历史用量。')}</p>}
      </div>
      {view === 'session' && (sessionId ? (
        <HermesSessionUsageDetails key={JSON.stringify([accountId, sessionId])} accountId={accountId} sessionId={sessionId} connected={connected} />
      ) : <p className="text-[13px] text-ink-secondary">{t('当前会话还没有用量数据。')}</p>)}
    </Dialog>
  )
}

export function HermesSessionUsageDetails({ accountId, sessionId, connected }: { accountId: string; sessionId: string; connected: boolean }) {
  const locale = usePrefsStore.getState().locale
  const count = locale === 'en' ? countEn : countZh
  const version = useHermesLoginVersion(accountId)
  const target = hermesModelTargetKey(accountId, sessionId)
  const details = useHermesSessionDetails(s => s.sessions[target])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const mountedRef = useRef(true)
  const reqSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reqSeqRef.current += 1
    }
  }, [])

  const refresh = useCallback(async () => {
    const seq = ++reqSeqRef.current
    const current = () =>
      mountedRef.current &&
      reqSeqRef.current === seq &&
      hermesLoginVersion(accountId) === version
    if (!current()) return
    setFailed(false)
    setLoading(connected)
    if (!connected) return
    try {
      await refreshHermesSessionDetails(accountId, sessionId)
    } catch {
      if (current()) setFailed(true)
    } finally {
      if (current()) setLoading(false)
    }
  }, [accountId, sessionId, connected, version])
  useEffect(() => { void refresh() }, [refresh])

  const { usage, totals, performance, compressionCount } = details ?? {}
  const percent = usage ? Math.min(100, Math.round(usage.used / usage.limit * 100)) : 0
  const tokenTotals = [
    { label: t('输入'), value: totals?.input },
    { label: t('输出'), value: totals?.output },
    { label: t('推理'), value: totals?.reasoning }
  ]

  return (
    <div className="space-y-4" aria-busy={loading}>
      <div className="flex justify-end">
        <Button size="sm" variant="secondary" disabled={!connected || loading} onClick={() => void refresh()}>
          <RefreshCw aria-hidden className={loading ? 'animate-spin' : undefined} />
          {loading ? t('正在刷新') : t('刷新用量')}
        </Button>
      </div>
      <section className="rounded-2xl border border-line bg-surface p-4 sm:p-5">
        <h3 className="flex items-center gap-2 text-[13px] font-medium text-ink-secondary">
          <Activity aria-hidden className="size-4 text-accent-600" />{t('上下文窗口')}
        </h3>
        {usage ? (
          <>
            <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <p className="text-3xl font-semibold tracking-tight tabular-nums">{percent}%</p>
              <p className="text-[12px] tabular-nums text-ink-secondary">
                {usage.estimated ? t('约 ') : ''}{count.format(usage.used)} / {count.format(usage.limit)} Token
              </p>
            </div>
            <div role="progressbar" aria-label={t('上下文占用')} aria-valuenow={percent} className="mt-3 h-2 rounded-full bg-ink/10">
              <div className="h-full rounded-full bg-accent-600" style={{ width: `${percent}%` }} />
            </div>
            <p className="mt-2 text-[12px] text-ink-secondary">
              {t('剩余 {count} Token', { count: count.format(Math.max(0, usage.limit - usage.used)) })}
              {compressionCount !== undefined && t(' · 已压缩 {count} 次', { count: count.format(compressionCount) })}
            </p>
          </>
        ) : <p className="mt-2 text-[13px] text-ink-secondary">{!connected ? t('连接 Hermes 后可读取会话用量') : loading ? t('正在读取网关用量…') : t('网关暂未提供上下文读数')}</p>}
      </section>
      <HermesProviderQuota accountId={accountId} sessionId={sessionId} connected={connected} />
      {totals && <section className="space-y-2">
        <h3 className="text-[13px] font-semibold">{t('累计 Token')}</h3>
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(100px,1fr))] gap-2">
          {tokenTotals.map(({ label, value }) => value === undefined ? null : (
            <div key={label} className="rounded-xl border border-line px-3 py-2.5">
              <dt className="text-[12px] text-ink-secondary">{label}</dt>
              <dd className="mt-0.5 text-[18px] leading-6 font-semibold tabular-nums">{count.format(value)}</dd>
            </div>
          ))}
        </dl>
      </section>}
      {performance && <section className="space-y-2">
        <h3 className="text-[13px] font-semibold">{t('运行指标')}</h3>
        <HermesUsageMetrics performance={performance} className="sm:grid-cols-4" />
      </section>}
      {failed && <p role="alert" className="text-[12px] text-status-error">{t('暂时无法刷新用量，请稍后重试。')}</p>}
    </div>
  )
}
