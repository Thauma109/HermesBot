import type { HermesCapabilityKind, HermesMcpToolsFilter } from '@shared/hermesSettings'
import { t } from '@/lib/i18n'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'
import { gatewaySettingsCacheKey, readGatewaySettingsCache, saveGatewaySettingsCache } from './gatewaySettingsCache'
import { gatewayError, gatewayRpc } from './hermesGatewayData'

type Row = { name: string; enabled?: boolean; locked?: boolean }
type Change = {
  accountId: string
  version: number
  kind: HermesCapabilityKind
  rows: Row[]
  name: string
  field: 'enabled' | 'locked'
  value: boolean
}
type Write = { value: boolean; saving: boolean }

// One snapshot per in-flight list, even when the short-lived display cache expires or is
// evicted. Release it on the last completion, a superseding refresh or a login change.
const active = new Map<string, { entries: Map<string, Write>; rows: Row[] }>()
type Snapshot = { key: string; rows: unknown; notice?: string; source: 'write' | 'refresh' }
const listeners = new Set<(snapshot: Snapshot) => void>()

onHermesLoginChange(changed => {
  for (const key of active.keys()) {
    if (changed(key.slice(0, key.indexOf('\u0000')))) active.delete(key)
  }
})

export function onCapabilityChange(listener: (snapshot: Snapshot) => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// Called only for a successful read whose write revision is still current.
// A read started after confirmation supersedes any outstanding verification.
export function acceptCapabilityRead(key: string, rows: unknown) {
  const pending = active.get(key)
  if (!pending) return true
  for (const write of pending.entries.values()) if (write.saving) return false
  pending.entries.clear()
  active.delete(key)
  for (const listener of listeners) listener({ key, rows, source: 'refresh', notice: '' })
  return true
}

// Commit the filter into the same rows as enable/disable writes. A later
// successful refresh then replaces it, including when a server is recreated.
export function publishMcpTools(accountId: string, version: number, rows: Row[], name: string, tools: HermesMcpToolsFilter | null) {
  if (hermesLoginVersion(accountId) !== version) return
  const key = gatewaySettingsCacheKey(accountId, 'mcpServers')
  const pending = active.get(key)
  const current = pending?.rows ?? readGatewaySettingsCache<Row[]>(accountId, 'mcpServers')?.value ?? rows
  const next = current.map(row => row.name === name ? { ...row, tools } : row)
  if (pending) pending.rows = next
  saveGatewaySettingsCache(accountId, 'mcpServers', next)
  for (const listener of listeners) listener({ key, rows: next, source: 'write' })
}

export async function saveCapability({ accountId, version, kind, rows, name, field, value }: Change) {
  if (hermesLoginVersion(accountId) !== version) return
  const op = kind === 'mcp' ? 'mcpServers' : kind
  const key = gatewaySettingsCacheKey(accountId, op)
  const id = field + ':' + name
  const pending = active.get(key) ?? {
    entries: new Map<string, Write>(),
    rows: readGatewaySettingsCache<Row[]>(accountId, op)?.value ?? rows
  }
  const { entries } = pending
  const publish = (next: boolean | undefined, notice?: string) => {
    pending.rows = pending.rows.map(row => row.name === name ? { ...row, [field]: next } : row)
    saveGatewaySettingsCache(accountId, op, pending.rows)
    for (const listener of listeners) listener({ key, rows: pending.rows, source: 'write', notice })
  }
  const previous = entries.get(id)
  if (previous?.saving) {
    previous.value = value
    publish(value, '')
    return
  }

  const write = { value, saving: true }
  let confirmed = pending.rows.find(row => row.name === name)?.[field]
  const current = () => hermesLoginVersion(accountId) === version && entries.get(id) === write
  active.set(key, pending)
  entries.set(id, write)
  publish(value, '')
  try {
    while (current()) {
      const requested = write.value
      try {
        await gatewayRpc(field === 'locked'
          ? { accountId, op: 'lockSkill', name, locked: requested }
          : { accountId, op: 'setProfileCapability', kind, name, enabled: requested })
        confirmed = requested
      } catch (error) {
        if (!current()) return
        if (write.value !== requested) continue
        publish(confirmed, t('{name} 保存失败，{error}', { name, error: gatewayError(error) }))
        return
      }
      if (!current()) return
      if (write.value !== requested) continue

      // Invalidate reads started during the write before issuing a separate verification.
      // A reversed toggle can replace this verification immediately, using the confirmed value.
      write.saving = false
      publish(requested)
      try {
        const fresh = await gatewayRpc<Row[]>({ accountId, op })
        if (!current()) return
        const row = fresh.find(item => item.name === name)
        if (!row || (field === 'enabled' && typeof row.enabled !== 'boolean')) throw new Error(t('未读到此项的状态'))
        if (Boolean(row[field]) !== requested) {
          publish(row[field], t('{name} 的状态与所选状态不同，已显示网关返回的值', { name }))
        }
      } catch (error) {
        if (current()) publish(requested, t('{name} 已保存，暂时无法核对，请刷新重试。{error}', { name, error: gatewayError(error) }))
      }
      return
    }
  } finally {
    if (current()) {
      entries.delete(id)
      if (!entries.size) active.delete(key)
    }
  }
}
