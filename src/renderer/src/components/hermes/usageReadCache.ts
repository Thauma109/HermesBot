import type { HermesAnalyticsOverview } from '@shared/ipc'
import { t } from '@/lib/i18n'
import { onHermesLoginChange } from '@/store/hermesLogin'

export const USAGE_CACHE_TTL_MS = 30_000
export const USAGE_CACHE_MAX_ENTRIES = 6

export type UsageSnapshot = {
  totals: HermesAnalyticsOverview['totals']
  models: HermesAnalyticsOverview['models']
  modelBreakdownUnavailable?: true
  daily?: HermesAnalyticsOverview['daily']
}

type Entry = { snapshot: UsageSnapshot; at: number; epoch: number }

// 用量读数按「时段 + 统计范围」保存最近一次完整结果：7/30/90 天来回对比、
// 以及在管理页签里离开用量再回来时，TTL 内直接复用，不再整块清空重拉。
const cache = new Map<string, Entry>()
const requests = new Map<string, Promise<UsageSnapshot>>()

// 读数属于产生它的那次登录：把已有账号改指到另一个网关会保留 accountId，但数字全是旧网关的。
// 登录版本一变就作废整份缓存；条目上另存 epoch，让登录前发出的请求回包也落不到新会话里。
let epoch = 0
onHermesLoginChange(() => {
  epoch += 1
  cache.clear()
  requests.clear()
})

/** Bumped on every gateway login change; a read that started before it must not be cached. */
export function usageCacheEpoch() {
  return epoch
}

export function subscribeUsageCacheEpoch(listener: () => void) {
  return onHermesLoginChange(listener)
}

export function usageCacheKey(target: string, days: number) {
  return `${days}|${target}`
}

export function readUsageCache(key: string, now = Date.now()): UsageSnapshot | undefined {
  const entry = cache.get(key)
  if (!entry) return undefined
  if (entry.epoch !== epoch || now - entry.at >= USAGE_CACHE_TTL_MS) {
    cache.delete(key)
    return undefined
  }
  // 保持最近使用顺序，容量满时先淘汰最久未用的时段。
  cache.delete(key)
  cache.set(key, entry)
  return entry.snapshot
}

export function saveUsageCache(key: string, snapshot: UsageSnapshot, now = Date.now()) {
  cache.delete(key)
  cache.set(key, { snapshot, at: now, epoch })
  while (cache.size > USAGE_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export async function readFreshUsage(key: string, version: number, fetch: () => Promise<UsageSnapshot>) {
  if (usageCacheEpoch() !== version) throw new Error(t('Hermes 登录已更改，请重试'))
  const inFlight = requests.get(key)
  if (inFlight) return inFlight
  const request = Promise.resolve().then(fetch).then(snapshot => {
    if (usageCacheEpoch() !== version) throw new Error(t('Hermes 登录已更改，请重试'))
    saveUsageCache(key, snapshot)
    return snapshot
  }).finally(() => {
    if (requests.get(key) === request) requests.delete(key)
  })
  requests.set(key, request)
  return request
}

export function clearUsageCache() {
  cache.clear()
}
