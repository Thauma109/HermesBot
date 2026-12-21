import { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import type { HermesAnalyticsOverview } from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { Select } from '@/components/ui/Select'
import { localizeText, t } from '@/lib/i18n'
import { gatewayRpc, useGatewayQuery } from './hermesGatewayData'
import { readFreshUsage, readUsageCache, subscribeUsageCacheEpoch, usageCacheEpoch, usageCacheKey } from './usageReadCache'

const periods = [{ value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: '90', label: '90 天' }] as const
const scopes = [{ value: 'gateway', label: '网关全部已连接 Bot' }, { value: 'profile', label: '当前 Bot' }] as const
const breakdowns = [{ value: 'model', label: '按模型' }, { value: 'date', label: '按日期' }] as const
const count = new Intl.NumberFormat()
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })

type Amount = { costUsd: number | null; costEstimated?: boolean }
type ModelUsage = HermesAnalyticsOverview['models'][number]
type DailyUsage = NonNullable<HermesAnalyticsOverview['daily']>[number]

function formatCost(amount: Amount, approxPrefix: string) {
  return amount.costUsd === null ? '—' : `${amount.costEstimated ? approxPrefix : ''}${usd.format(amount.costUsd)}`
}

function addCost(a: Amount, b: Amount): Amount {
  return { costUsd: a.costUsd === null || b.costUsd === null ? null : a.costUsd + b.costUsd,
    costEstimated: a.costEstimated || b.costEstimated }
}

function combineUsage(reports: HermesAnalyticsOverview[]) {
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, costUsd: 0 as number | null,
    costEstimated: false as boolean | undefined, apiCalls: 0, toolCalls: 0, sessions: 0 }
  const models = new Map<string, ModelUsage>()
  const daily = new Map<string, DailyUsage>()
  for (const report of reports) {
    const row = report.totals
    totals.inputTokens += row.inputTokens
    totals.outputTokens += row.outputTokens
    totals.cacheReadTokens += row.cacheReadTokens
    totals.reasoningTokens += row.reasoningTokens
    totals.apiCalls += row.apiCalls
    totals.toolCalls += row.toolCalls
    totals.sessions += row.sessions
    Object.assign(totals, addCost(totals, row))
    for (const model of report.models) {
      const key = JSON.stringify([model.provider ?? '', model.model])
      const previous = models.get(key)
      models.set(key, previous ? {
        ...model, ...addCost(previous, model), inputTokens: previous.inputTokens + model.inputTokens,
        outputTokens: previous.outputTokens + model.outputTokens, apiCalls: previous.apiCalls + model.apiCalls,
        sessions: previous.sessions + model.sessions
      } : model)
    }
    for (const day of report.daily ?? []) {
      const previous = daily.get(day.date)
      daily.set(day.date, previous ? {
        date: day.date,
        inputTokens: previous.inputTokens + day.inputTokens,
        outputTokens: previous.outputTokens + day.outputTokens,
        apiCalls: previous.apiCalls !== undefined && day.apiCalls !== undefined ? previous.apiCalls + day.apiCalls : undefined
      } : day)
    }
  }
  return {
    totals,
    models: [...models.values()].sort((a, b) => b.inputTokens + b.outputTokens - a.inputTokens - a.outputTokens),
    ...(reports.some(report => report.modelBreakdownUnavailable) && { modelBreakdownUnavailable: true as const }),
    daily: reports.every(report => report.daily !== undefined)
      ? [...daily.values()].sort((a, b) => b.date.localeCompare(a.date)) : undefined
  }
}

export function HermesUsagePanel({ accountId, gatewayAccountIds }: { accountId: string; gatewayAccountIds?: string }) {
  const [days, setDays] = useState<(typeof periods)[number]['value']>('30')
  const [scope, setScope] = useState<(typeof scopes)[number]['value']>('gateway')
  const [breakdown, setBreakdown] = useState<(typeof breakdowns)[number]['value']>('model')
  const epoch = useSyncExternalStore(subscribeUsageCacheEpoch, usageCacheEpoch, usageCacheEpoch)
  // 时段和统计范围就是这个面板的全部读数参数；键里用原始账号列表字符串，
  // 切 Bot 或账号增减时自然失效，不必额外解析 JSON。
  const gatewayTarget = scope === 'gateway' ? gatewayAccountIds : undefined
  const cacheKey = usageCacheKey(gatewayTarget ?? accountId, Number(days))
  const cached = readUsageCache(cacheKey)
  // 「刷新用量」是用户明确要最新数字，必须穿透缓存；只有自动重读才复用读数。
  const forceRead = useRef(false)
  const read = useCallback(async () => {
    const force = forceRead.current
    forceRead.current = false
    const reusable = force ? undefined : readUsageCache(cacheKey)
    if (reusable) return reusable
    return readFreshUsage(cacheKey, epoch, async () => {
      const ids = gatewayTarget ? JSON.parse(gatewayTarget) as string[] : [accountId]
      const reports: HermesAnalyticsOverview[] = []
      for (let start = 0; start < ids.length; start += 3) {
        if (usageCacheEpoch() !== epoch) throw new Error(t('Hermes 登录已更改，请重试'))
        const batch = await Promise.all(ids.slice(start, start + 3).map(accountId =>
          gatewayRpc<HermesAnalyticsOverview>({ accountId, op: 'getAnalytics', days: Number(days) })))
        reports.push(...batch)
      }
      return combineUsage(reports)
    })
  }, [accountId, cacheKey, days, epoch, gatewayTarget])
  const { data, error, loading, refresh } = useGatewayQuery(read)
  const refreshNow = useCallback(() => {
    forceRead.current = true
    refresh()
  }, [refresh])
  // 命中缓存时首帧就有数字，不必先画一屏「正在读取用量…」再被内容顶掉。
  const shown = data ?? cached
  const totals = shown?.totals
  const approxPrefix = t('约 ')
  const metrics = totals ? [
    { label: t('输入 Token'), value: count.format(totals.inputTokens) },
    { label: t('输出 Token'), value: count.format(totals.outputTokens) },
    { label: t('费用（USD）'), value: formatCost(totals, approxPrefix) },
    { label: t('会话'), value: count.format(totals.sessions) },
    { label: t('API 调用'), value: count.format(totals.apiCalls) },
    { label: t('缓存读取 Token'), value: count.format(totals.cacheReadTokens) }
  ] : []

  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <SegmentedControl aria-label={t('用量统计时段')} size="sm" value={days}
        options={periods.map(p => ({ value: p.value, label: t(p.label) }))} onValueChange={setDays} />
      <div className="flex flex-wrap items-center gap-2">
        {gatewayAccountIds && <Select aria-label={t('统计范围')} size="sm" className="w-44" value={scope}
          options={scopes.map(s => ({ value: s.value, label: t(s.label) }))} onValueChange={setScope} />}
        <Button size="sm" variant="secondary" onClick={refreshNow} disabled={loading}>{t('刷新用量')}</Button>
      </div>
    </div>
    {error && <p role="alert" className="text-sm text-status-error-ink">{localizeText(error)}</p>}
    {loading && (!shown || data !== undefined || error !== undefined) && <p role="status" className="text-sm text-ink-secondary">{t('正在读取用量…')}</p>}
    {shown && <>
      <dl className="grid grid-cols-2 overflow-hidden rounded-2xl border border-line bg-line sm:grid-cols-3 gap-px">
        {metrics.map(metric => <div key={metric.label} className="min-w-0 bg-surface px-4 py-3">
          <dt className="text-xs text-ink-secondary">{metric.label}</dt>
          <dd className="mt-1 break-words text-lg font-semibold tracking-tight tabular-nums">{metric.value}</dd>
        </div>)}
      </dl>
      <section aria-label={t('用量明细')} className="overflow-hidden rounded-xl border border-line bg-surface">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-3 py-2">
          <SegmentedControl aria-label={t('用量明细分组')} size="xs" value={breakdown}
            options={breakdowns.map(b => ({ value: b.value, label: t(b.label) }))} onValueChange={setBreakdown} />
          {breakdown === 'date' && shown.daily !== undefined && <p className="text-xs text-ink-secondary">{t('按网关记录的会话开始日期汇总')}</p>}
        </div>
        {breakdown === 'model' ? (!shown.modelBreakdownUnavailable && shown.models.length > 0 ? <div className="overflow-x-auto">
          <table className="w-full text-left text-xs tabular-nums">
            <thead className="text-ink-secondary"><tr>
              <th scope="col" className="min-w-44 px-4 py-2">{t('模型')}</th>
              <th scope="col" className="px-3 py-2 text-right whitespace-nowrap">{t('输入 Token')}</th>
              <th scope="col" className="px-3 py-2 text-right whitespace-nowrap">{t('输出 Token')}</th>
              <th scope="col" className="px-4 py-2 text-right whitespace-nowrap">{t('费用（USD）')}</th>
            </tr></thead>
            <tbody className="divide-y divide-line border-t border-line">
              {shown.models.map(model => <tr key={JSON.stringify([model.model, model.provider])}>
                <th scope="row" className="px-4 py-2.5 font-medium [overflow-wrap:anywhere]">
                  {model.model}{model.provider && <small className="mt-0.5 block font-normal text-ink-secondary">{model.provider}</small>}
                </th>
                <td className="px-3 py-2.5 text-right">{count.format(model.inputTokens)}</td>
                <td className="px-3 py-2.5 text-right">{count.format(model.outputTokens)}</td>
                <td className="px-4 py-2.5 text-right whitespace-nowrap">{formatCost(model, approxPrefix)}</td>
              </tr>)}
            </tbody>
          </table>
        </div> : <p className="px-4 py-3 text-xs text-ink-secondary">
          {shown.modelBreakdownUnavailable ? t('网关暂未提供按模型的用量明细。') : t('该时段没有模型用量记录。')}
        </p>) : (
          shown.daily?.length ? <div className="overflow-x-auto">
            <table className="w-full text-left text-xs tabular-nums">
              <thead className="text-ink-secondary"><tr>
                <th scope="col" className="px-4 py-2">{t('日期')}</th>
                <th scope="col" className="px-3 py-2 text-right whitespace-nowrap">{t('输入 Token')}</th>
                <th scope="col" className="px-3 py-2 text-right whitespace-nowrap">{t('输出 Token')}</th>
                <th scope="col" className="px-4 py-2 text-right whitespace-nowrap">{t('API 调用')}</th>
              </tr></thead>
              <tbody className="divide-y divide-line border-t border-line">
                {shown.daily.map(day => <tr key={day.date}>
                  <th scope="row" className="whitespace-nowrap px-4 py-2.5 font-medium"><time dateTime={day.date}>{day.date}</time></th>
                  <td className="px-3 py-2.5 text-right">{count.format(day.inputTokens)}</td>
                  <td className="px-3 py-2.5 text-right">{count.format(day.outputTokens)}</td>
                  <td className="px-4 py-2.5 text-right">{day.apiCalls === undefined ? '—' : count.format(day.apiCalls)}</td>
                </tr>)}
              </tbody>
            </table>
          </div> : <p className="px-4 py-3 text-xs text-ink-secondary">
            {shown.daily === undefined ? t('网关暂未提供按日期的用量明细。') : t('该时段没有按日期的用量记录。')}
          </p>
        )}
      </section>
    </>}
  </div>
}
