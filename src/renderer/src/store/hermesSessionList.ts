import type { HermesRpcRequest, HermesSessionSummary, HermesSidebarSessionsResult, HermesSidebarSessionsSlice } from '@shared/ipc'
import { getBridge } from '@/lib/bridge'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion } from './hermesLogin'

export type SessionPatch = Pick<Extract<HermesRpcRequest, { op: 'updateSession' }>, 'title' | 'pinned' | 'archived'>
export type SessionChange = { profile: string; sessionId: string; patch: SessionPatch }
export type SessionListData = {
  recent: HermesSessionSummary[]
  result?: { term: string; hits: HermesSessionSummary[]; hasMore: boolean; pageStart?: string }
  sidebarData?: HermesSidebarSessionsResult
}

// Current-profile reads can omit their own profile. Unlabelled sidebar rows
// always belong to the default profile, even when another Bot is selected.
export function sidebarProfile(row: HermesSessionSummary) {
  return row.profile?.trim() || 'default'
}

function patchRows(data: SessionListData, profile: string, changes: Map<string, SessionPatch>): SessionListData {
  const patch = (row: HermesSessionSummary, owner: string) => {
    const fields = owner === profile && changes.get(row.id)
    if (!fields || ((fields.pinned === undefined || fields.pinned === row.pinned) &&
      (fields.archived === undefined || fields.archived === row.archived) &&
      (fields.title === undefined || fields.title === row.title))) return row
    return { ...row, ...fields }
  }
  const current = (row: HermesSessionSummary) => patch(row, row.profile?.trim() || profile)
  const sidebar = (slice: HermesSidebarSessionsSlice) => slice && ({
    ...slice, sessions: (slice.sessions ?? []).map(row => patch(row, sidebarProfile(row)))
  })
  const { recent, result, sidebarData } = data
  return {
    recent: recent.map(current),
    result: result && { ...result, hits: result.hits.map(current) },
    sidebarData: sidebarData && {
      ...sidebarData,
      recents: sidebar(sidebarData.recents),
      cron: sidebar(sidebarData.cron),
      messaging: sidebar(sidebarData.messaging)
    }
  }
}

export function applySessionChange(data: SessionListData, { profile, sessionId, patch }: SessionChange) {
  return patchRows(data, profile, new Map([[sessionId, patch]]))
}

// Only reconcile metadata across the rows already held by this Bot/login.
// Search snippets and alias titles stay attached to their own occurrence.
export function mergeSessionRead(previous: SessionListData, profile: string, read: Partial<SessionListData>) {
  const flags = new Map<string, SessionPatch>()
  const collect = ({ recent, result, sidebarData }: Partial<SessionListData>) => {
    const remember = (row: HermesSessionSummary, owner: string) => {
      if (owner !== profile || (row.pinned === undefined && row.archived === undefined)) return
      const patch = flags.get(row.id) ?? {}
      if (row.pinned !== undefined) patch.pinned = row.pinned
      if (row.archived !== undefined) patch.archived = row.archived
      flags.set(row.id, patch)
    }
    for (const row of recent ?? []) remember(row, row.profile?.trim() || profile)
    for (const row of result?.hits ?? []) remember(row, row.profile?.trim() || profile)
    if (sidebarData) {
      for (const slice of [sidebarData.recents, sidebarData.cron, sidebarData.messaging]) {
        for (const row of slice?.sessions ?? []) remember(row, sidebarProfile(row))
      }
    }
  }
  collect(previous)
  collect(read)
  const next = { ...previous, ...read }
  return flags.size ? patchRows(next, profile, flags) : next
}

export async function saveSessionChange(accountId: string, loginVersion: number, change: SessionChange) {
  if (hermesLoginVersion(accountId) !== loginVersion) return
  const { sessionId, patch } = change
  const response = await getBridge()?.hermes?.rpc({ accountId, op: 'updateSession', sessionId, ...patch })
  if (hermesLoginVersion(accountId) !== loginVersion) return
  if (!response?.ok) throw new Error(response?.message ? localizeText(response.message) : t('更新会话失败'))
  const receipt = response.data as (SessionPatch & { ok?: boolean; success?: boolean }) | boolean | null
  if (receipt === false || (receipt && typeof receipt === 'object' && (receipt.ok === false || receipt.success === false))) {
    throw new Error(t('网关未确认更新会话，请刷新后重试'))
  }
  // Older versions return only an acknowledgement. When a value is echoed
  // use it for the edited field, keeping concurrent changes to other fields.
  if (!receipt || typeof receipt !== 'object') return change
  const saved = { ...patch }
  if (patch.title !== undefined && typeof receipt.title === 'string') saved.title = receipt.title
  if (patch.pinned !== undefined && typeof receipt.pinned === 'boolean') saved.pinned = receipt.pinned
  if (patch.archived !== undefined && typeof receipt.archived === 'boolean') saved.archived = receipt.archived
  return { ...change, patch: saved }
}
