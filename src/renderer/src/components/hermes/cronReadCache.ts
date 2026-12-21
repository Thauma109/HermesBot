// 管理页签每次离开再回来都会整块重挂载，定时任务列表、投递目标和运行历史于是先画成空白，
// 再等网关回包（0.5–1.5 秒），每个 Bot 都要重新发一次 listJobs / listJobRuns。
// 这里只保存每个账号最近一次完整读取结果，用于挂载后的首帧；随后照常向网关核对。
//
// 与用量读数不同，任务状态和「下次运行」会随时间变，所以不在 TTL 内跳过请求，
// 只是让列表在核对期间留在屏幕上，不再整块闪空。
// accountId 不足以标识一台网关：把已有账号改指另一个网关会保留 accountId，
// 旧网关的列表绝不能复用。
import type { HermesRpcRequest } from '@shared/ipc'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'

export const CRON_READ_CACHE_TTL_MS = 30_000
const CACHE_LIMIT = 16

type CacheEntry = { rows: unknown[]; savedAt: number; version: number }

const entries = new Map<string, CacheEntry>()

// 同一个列表只有最新发起的请求可以写入。已确认的更改也会使所有更早的读取失效，
// 包括发起操作后切走、又在新页签中发起的后台核对。
type Listener = (rows: unknown[]) => void
const readers = new Map<string, { latest?: Listener; listeners: Set<Listener> }>()

export function cronReadCacheKey(accountId: string, op: string, jobId?: string) {
  return `${accountId}\u0000${op}\u0000${jobId ?? ''}`
}

// 操作跟随 RPC 生命周期，不随页签卸载或列表缓存过期而解锁。停止必须能与运行并行。
export type CronAction = Extract<HermesRpcRequest, { op: 'runJob' | 'toggleJob' | 'deleteJob' | 'cancelJob' }>
type ActionResult = { error?: string; notice?: string; executionId?: string }
type ActionListener = (request: CronAction, result?: ActionResult) => void
const actions = new Map<string, CronAction>()
const actionListeners = new Set<ActionListener>()

function actionKey(accountId: string, version: number, jobId: string, stop: boolean) {
  return cronReadCacheKey(accountId, (stop ? 'stop:' : 'action:') + version, jobId)
}

export function pendingCronAction(accountId: string, version: number, jobId: string, stop = false) {
  return actions.get(actionKey(accountId, version, jobId, stop))
}

export function watchCronActions(accountId: string, version: number, listener: ActionListener) {
  const scoped: ActionListener = (request, result) => {
    if (request.accountId === accountId && hermesLoginVersion(accountId) === version) listener(request, result)
  }
  actionListeners.add(scoped)
  return () => { actionListeners.delete(scoped) }
}

export function beginCronAction(request: CronAction, version: number) {
  const key = actionKey(request.accountId, version, request.jobId, request.op === 'cancelJob')
  if (hermesLoginVersion(request.accountId) !== version || actions.has(key)) return
  actions.set(key, request)
  for (const notify of actionListeners) notify(request)
  return (result: ActionResult) => {
    if (actions.get(key) !== request) return
    actions.delete(key)
    for (const notify of actionListeners) notify(request, result)
  }
}

export function beginCronRead(accountId: string, op: string, jobId: string | undefined, onRows: Listener) {
  const key = cronReadCacheKey(accountId, op, jobId)
  const group = readers.get(key) ?? { listeners: new Set<Listener>() }
  group.latest = onRows
  group.listeners.add(onRows)
  readers.set(key, group)
  return {
    current: () => readers.get(key)?.latest === onRows,
    dispose: () => {
      group.listeners.delete(onRows)
      if (group.latest === onRows) group.latest = undefined
      if (!group.listeners.size && readers.get(key) === group) readers.delete(key)
    }
  }
}

export function readCronRows<T>(accountId: string, op: string, jobId?: string, now = Date.now()): T[] | undefined {
  const key = cronReadCacheKey(accountId, op, jobId)
  const entry = entries.get(key)
  if (!entry) return undefined
  if (entry.version !== hermesLoginVersion(accountId) || now - entry.savedAt >= CRON_READ_CACHE_TTL_MS) {
    entries.delete(key)
    return undefined
  }
  // 保持最近使用顺序，容量满时先淘汰最久没打开的任务或运行历史。
  entries.delete(key)
  entries.set(key, entry)
  return entry.rows as T[]
}

export function saveCronRows(
  accountId: string,
  op: string,
  jobId: string | undefined,
  rows: unknown[],
  now = Date.now()
) {
  const key = cronReadCacheKey(accountId, op, jobId)
  entries.delete(key)
  entries.set(key, { rows, savedAt: now, version: hermesLoginVersion(accountId) })
  const group = readers.get(key)
  if (group) {
    group.latest = undefined
    for (const listener of group.listeners) listener(rows)
  }
  while (entries.size > CACHE_LIMIT) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    entries.delete(oldest)
  }
}

export function clearCronReadCache(accountId?: string) {
  if (accountId === undefined) {
    entries.clear()
    readers.clear()
    actions.clear()
    return
  }
  const prefix = `${accountId}\u0000`
  for (const key of actions.keys()) if (key.startsWith(prefix)) actions.delete(key)
  for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key)
  for (const key of readers.keys()) if (key.startsWith(prefix)) readers.delete(key)
}

// 重新登录或把账号改指别的网关会提升登录版本，旧列表立刻作废，不等下次读取才发现。
onHermesLoginChange(changed => {
  for (const [key, request] of actions) if (changed(request.accountId)) actions.delete(key)
  for (const key of readers.keys()) {
    if (changed(key.slice(0, key.indexOf('\u0000')))) readers.delete(key)
  }
  for (const key of [...entries.keys()]) {
    if (changed(key.slice(0, key.indexOf('\u0000')))) entries.delete(key)
  }
})
