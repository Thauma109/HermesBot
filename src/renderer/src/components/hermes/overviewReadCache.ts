import type { HermesAuthStatus, HermesModelCatalog, HermesModelOption } from '@shared/ipc'
import { t } from '@/lib/i18n'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'

/**
 * Last completed overview read (auth status + model catalog) for one account.
 *
 * The right panel mounts the overview tab fresh on every tab switch, so without
 * this snapshot a quick 概览 ↔ 进度 round trip re-runs `authStatus` and `models`
 * against the gateway each time. Only complete reads are stored: a partial or
 * failed read leaves the previous snapshot to expire on its own.
 */
export interface OverviewSnapshot {
  version: number
  at: number
  status: HermesAuthStatus
  models: HermesModelOption[]
  catalog?: HermesModelCatalog
}

/** Tab switches back to the overview inside this window reuse the last read. */
export const OVERVIEW_FRESH_MS = 15_000

const snapshots = new Map<string, OverviewSnapshot>()

type ApiModel = Pick<HermesAuthStatus, 'model' | 'modelProvider' | 'handle'>
type ApiModelUpdate = { saved: ApiModel; customModels?: string[] }
export interface ApiModelWrite {
  token: symbol
  version: number
  result: Promise<ApiModelUpdate>
  saved?: ApiModel
}
const apiModelWrites = new Map<string, ApiModelWrite>()

// A Bot or tab switch remounts the overview while the account-level save can still be running.
export function pendingApiModelWrite(accountId: string) {
  return apiModelWrites.get(accountId)
}

export function beginApiModelWrite(accountId: string, version: number, save: () => Promise<ApiModelUpdate>) {
  if (hermesLoginVersion(accountId) !== version || apiModelWrites.has(accountId)) return
  const token = Symbol('api-model')
  const result = save().then(update => {
    write.saved = update.saved
    const snapshot = readOverviewSnapshot(accountId)
    if (apiModelWrites.get(accountId)?.token === token && snapshot && snapshot.status.authMode !== 'dashboard') {
      // Saving a model does not extend the freshness of the list or replace newer account metadata.
      snapshots.set(accountId, { ...snapshot, status: { ...snapshot.status, ...update.saved } })
    }
    return update
  }).finally(() => {
    if (apiModelWrites.get(accountId)?.token === token) apiModelWrites.delete(accountId)
  })
  const write: ApiModelWrite = { token, version, result }
  apiModelWrites.set(accountId, write)
  return write
}

export function readOverviewSnapshot(accountId: string, now = Date.now()): OverviewSnapshot | undefined {
  const snapshot = snapshots.get(accountId)
  if (!snapshot || snapshot.version !== hermesLoginVersion(accountId) || now - snapshot.at >= OVERVIEW_FRESH_MS) return undefined
  return snapshot
}

export function writeOverviewSnapshot(accountId: string,
  snapshot: Omit<OverviewSnapshot, 'version' | 'at'>, now = Date.now()): void {
  snapshots.set(accountId, { ...snapshot, version: hermesLoginVersion(accountId), at: now })
}

export function invalidateOverviewSnapshot(accountId: string): void {
  snapshots.delete(accountId)
}

export function clearOverviewSnapshots(): void {
  snapshots.clear()
}

/** Shown under the model row when a dashboard login answered without a catalog. */
export function catalogErrorFor(status: HermesAuthStatus | null | undefined, catalog: HermesModelCatalog | undefined): string | undefined {
  return status?.authMode === 'dashboard' && !catalog ? t('暂时无法读取此 Bot 的模型目录') : undefined
}

// A re-login changes the base URL and credentials, so readings from the old login must not be reused.
onHermesLoginChange(changed => {
  for (const accountId of [...snapshots.keys()]) if (changed(accountId)) snapshots.delete(accountId)
  for (const accountId of apiModelWrites.keys()) if (changed(accountId)) apiModelWrites.delete(accountId)
})
