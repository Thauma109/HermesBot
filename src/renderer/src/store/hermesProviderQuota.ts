import { create } from 'zustand'
import type { HermesAccountQuotaOverview } from '@shared/ipc'
import { getBridge } from '@/lib/bridge'
import { t } from '@/lib/i18n'
import { canSendFromAccount } from '@/lib/selectors'
import { useBotStore } from './botStore'
import { hermesLoginVersion, onHermesLoginChange } from './hermesLogin'

type QuotaReading = {
  nextAt: number
  overview?: HermesAccountQuotaOverview
  loading: boolean
  failed: boolean
}

type QuotaSelection = { accountId: string; provider: string }

export const quotaRefreshInterval = 5 * 60_000
export const useHermesQuotaCatalogs = create<Record<string, QuotaReading>>(() => ({}))
export const useHermesQuotaSelection = create<{ selected?: QuotaSelection }>(() => ({}))
const pending = new Map<string, Promise<void>>()

function canReadQuota(accountId: string) {
  const account = useBotStore.getState().accounts[accountId]
  return canSendFromAccount(account) && !account?.pending
}

export function normalizeQuotaProvider(provider?: string | null) {
  const value = provider?.trim().toLowerCase()
  return value && value !== 'auto' ? value : null
}

export function rememberHermesQuotaSelection(accountId: string, provider: string) {
  const catalog = useHermesQuotaCatalogs.getState()[accountId]?.overview
  if (!catalog?.providers.some(row => normalizeQuotaProvider(row.provider) === provider && row.windows.length > 0)) return
  const selected = useHermesQuotaSelection.getState().selected
  if (selected?.accountId !== accountId || selected.provider !== provider) {
    useHermesQuotaSelection.setState({ selected: { accountId, provider } })
  }
}

onHermesLoginChange(changed => {
  useHermesQuotaCatalogs.setState(state => {
    const entries = Object.entries(state)
    const current = entries.filter(([accountId]) => !changed(accountId))
    return entries.length === current.length ? state : Object.fromEntries(current)
  }, true)
  const selected = useHermesQuotaSelection.getState().selected
  if (selected && changed(selected.accountId)) useHermesQuotaSelection.setState({ selected: undefined })
})

export function refreshHermesQuota(accountId: string, automatic = false) {
  if (!canReadQuota(accountId)) return
  const version = hermesLoginVersion(accountId)
  const now = Date.now()
  const previous = useHermesQuotaCatalogs.getState()[accountId]
  if (automatic && previous && now < previous.nextAt) return

  // Manual reads keep the existing schedule. A due tick can share a manual read in flight.
  const origin = previous?.nextAt ?? now
  const nextAt = automatic || !previous
    ? origin + (Math.floor((now - origin) / quotaRefreshInterval) + 1) * quotaRefreshInterval
    : previous.nextAt
  const key = JSON.stringify([accountId, version])
  const inFlight = pending.get(key)
  if (inFlight) {
    if (previous && previous.nextAt !== nextAt) {
      useHermesQuotaCatalogs.setState({ [accountId]: { ...previous, nextAt } })
    }
    return inFlight
  }

  const current = () => hermesLoginVersion(accountId) === version
  const write = (update: Partial<QuotaReading>) => {
    if (!current()) return
    useHermesQuotaCatalogs.setState(state => {
      const reading = state[accountId]
      return reading ? { [accountId]: { ...reading, ...update } } : state
    })
  }
  const work = Promise.resolve().then(async () => {
    if (!current()) return
    if (!canReadQuota(accountId)) {
      if (!current()) return
      useHermesQuotaCatalogs.setState(state => {
        const reading = state[accountId]
        if (!reading) return state
        if (!reading.overview) {
          const { [accountId]: _removed, ...rest } = state
          return rest
        }
        return {
          ...state,
          [accountId]: {
            ...reading,
            nextAt: previous?.nextAt ?? Math.min(reading.nextAt, now),
            loading: false,
            failed: previous?.failed ?? reading.failed
          }
        }
      }, true)
      return
    }
    try {
      const reply = await getBridge()?.hermes?.rpc({ accountId, op: 'accountQuotaOverview', ...(!automatic && { refresh: true }) })
      if (!reply?.ok) throw new Error(t('无法读取供应商额度'))
      const overview = reply.data as HermesAccountQuotaOverview
      if (!Array.isArray(overview.providers) || overview.providersFailed) throw new Error(t('无法读取供应商额度'))
      write({ overview, loading: false, failed: false })
    } catch {
      write({ loading: false, failed: true })
    }
  }).finally(() => { if (pending.get(key) === work) pending.delete(key) })
  pending.set(key, work)
  useHermesQuotaCatalogs.setState({ [accountId]: { ...previous, nextAt, loading: true, failed: false } })
  return work
}

export function startHermesQuotaPolling(accountIds: readonly string[]) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const schedule = () => {
    clearTimeout(timer)
    const connected = accountIds.filter(canReadQuota)
    if (!connected.length) return
    for (const id of connected) void refreshHermesQuota(id, true)
    const readings = useHermesQuotaCatalogs.getState()
    const next = Math.min(...connected.map(id => readings[id]!.nextAt))
    timer = setTimeout(schedule, Math.max(1, next - Date.now()))
  }
  const unsubscribe = onHermesLoginChange(changed => {
    if (accountIds.some(changed)) schedule()
  })
  schedule()
  return () => { clearTimeout(timer); unsubscribe() }
}
