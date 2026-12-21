import { useEffect, useState } from 'react'
import type { HermesSessionDetails } from '@shared/ipc'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'
import { canSendFromAccount } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion, useHermesLoginVersion } from '@/store/hermesLogin'
import { hermesModelTargetKey } from '@/store/prefsStore'
import { CONTEXT_READ_FRESH_MS, formatHermesTokens, refreshHermesSessionDetails, useHermesSessionDetails } from '@/store/hermesSessionDetails'
import { HermesProviderQuota } from './HermesProviderQuota'

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })

export function HermesUsageMetrics({ performance, className }: Pick<HermesSessionDetails, 'performance'> & { className?: string }) {
  if (!performance) return null
  const { tokensPerSecond, cacheHitPercent, averageLatencySeconds, apiCalls } = performance
  const metrics = [
    { label: t('输出速度'), value: tokensPerSecond, unit: ' tok/s' },
    { label: t('缓存命中率'), value: cacheHitPercent, unit: '%' },
    { label: t('平均 API 耗时'), value: averageLatencySeconds, unit: t(' 秒') },
    { label: t('API 调用'), value: apiCalls, unit: t(' 次') }
  ]
  return (
    <dl className={cn('grid grid-cols-2 gap-1.5', className)}>
      {metrics.map(({ label, value, unit }) => value === undefined ? null : (
        <div key={label} className="min-w-0 rounded-xl bg-sunken/65 px-2.5 py-2">
          <dt className="text-[11px] text-ink-secondary">{label}</dt>
          <dd className="mt-0.5 text-[13px] font-semibold tabular-nums text-ink">{number.format(value)}{unit}</dd>
        </div>
      ))}
    </dl>
  )
}

export type ContextReadState = 'reading' | 'ready' | 'error'

/** One-line hint under the context bar; the failure case is a button so the read can be retried in place. */
export function contextReadHint(state: ContextReadState, connected: boolean): string {
  if (!connected) return t('连接 Hermes 后可读取上下文')
  if (state === 'error') return t('上下文读取失败，点击重试')
  return state === 'reading' ? t('正在读取上下文…') : t('网关暂未提供上下文读数')
}

export function HermesContextOverview({ accountId, sessionId, provider }: { accountId: string; sessionId: string; provider?: string | null }) {
  const connected = useBotStore(s => canSendFromAccount(s.accounts[accountId]) && !s.accounts[accountId]?.pending)
  const version = useHermesLoginVersion(accountId)
  const target = hermesModelTargetKey(accountId, sessionId)
  const details = useHermesSessionDetails(s => s.sessions[target])
  const usage = details?.usage
  const percent = usage ? Math.min(100, Math.round(100 * usage.used / usage.limit)) : undefined
  const canRead = connected && !sessionId.startsWith('draft_')
  const [readState, setReadState] = useState<ContextReadState>(() => canRead ? 'reading' : 'ready')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!canRead) {
      setReadState('ready')
      return
    }
    if (hermesLoginVersion(accountId) !== version) return
    let disposed = false
    setReadState('reading')
    // A tab switch back inside the freshness window reuses the last reading; failures are never cached and stay retryable.
    void refreshHermesSessionDetails(accountId, sessionId, { maxAgeMs: CONTEXT_READ_FRESH_MS })
      .then(() => { if (!disposed) setReadState('ready') })
      .catch(() => { if (!disposed) setReadState('error') })
    return () => { disposed = true }
  }, [accountId, sessionId, canRead, version, attempt])

  const contextSummary = usage
    ? t(usage.estimated ? '约 {used} / {limit} tokens · 剩余 {remaining}' : '{used} / {limit} tokens · 剩余 {remaining}', {
        used: formatHermesTokens(usage.used),
        limit: formatHermesTokens(usage.limit),
        remaining: formatHermesTokens(Math.max(0, usage.limit - usage.used))
      })
    : undefined

  return (
    <div className="mt-1 border-t border-line pt-2.5 text-[12px]">
      <div className="flex justify-between gap-2 text-ink">
        <span className="font-medium">{t('上下文')}</span>
        {percent !== undefined && <span className="tabular-nums">{percent}%</span>}
      </div>
      {usage && percent !== undefined && contextSummary ? (
        <>
          <div role="progressbar" aria-label={t('上下文用量')} aria-valuenow={percent} aria-valuetext={contextSummary}
            className="my-1.5 h-1 overflow-hidden rounded-full bg-hover">
            <div className="h-full rounded-full bg-accent-600" style={{ width: `${percent}%` }} />
          </div>
          <p className="text-[11.5px] text-ink-secondary">{contextSummary}</p>
        </>
      ) : canRead && readState === 'error' ? (
        <p className="mt-1 text-[11.5px]">
          <button type="button" onClick={() => setAttempt(value => value + 1)}
            className="text-status-error-ink underline underline-offset-2">{contextReadHint(readState, connected)}</button>
        </p>
      ) : <p className="mt-1 text-[11.5px] text-ink-secondary">{contextReadHint(readState, connected)}</p>}
      {details?.performance && <div className="mt-2"><HermesUsageMetrics performance={details.performance} /></div>}
      <div className="mt-3"><HermesProviderQuota accountId={accountId} sessionId={sessionId} provider={provider} connected={connected} /></div>
    </div>
  )
}
