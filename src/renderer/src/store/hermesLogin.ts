import { create } from 'zustand'
import { useHermesApprovalNotices } from './hermesApprovalNotices'

type LoginState = { versions: Record<string, number>; recovery: boolean }
const useVersions = create<LoginState>(() => ({ versions: {}, recovery: false }))
const versionFor = (versions: Record<string, number>, accountId: string) => versions[accountId] ?? versions['*'] ?? 0
let latestVersion = 0
const authExpiredAccounts = new Set<string>()

export function markHermesAuthExpired(accountIds: string[]): void {
  for (const id of accountIds) authExpiredAccounts.add(id)
}

export function clearHermesAuthExpired(accountIds: string[]): void {
  if (accountIds.includes('*')) {
    authExpiredAccounts.clear()
    return
  }
  for (const id of accountIds) authExpiredAccounts.delete(id)
}

export function isHermesAuthExpired(accountId: string): boolean {
  return authExpiredAccounts.has(accountId)
}

export const useHermesLoginVersion = (accountId: string) => useVersions(state => versionFor(state.versions, accountId))
export const hermesLoginVersion = (accountId: string) => versionFor(useVersions.getState().versions, accountId)

export function onHermesLoginChange(listener: (changed: (accountId: string) => boolean, recovery: boolean) => void) {
  return useVersions.subscribe((current, previous) => {
    listener(accountId => versionFor(current.versions, accountId) !== versionFor(previous.versions, accountId), current.recovery)
  })
}

export function invalidateHermesLogin(accountIds: string[], recovery = false) {
  const all = accountIds.includes('*')
  clearHermesAuthExpired(accountIds)
  useHermesApprovalNotices.getState().invalidateAccounts(all ? undefined : new Set(accountIds))
  const version = ++latestVersion
  useVersions.setState(({ versions }) => ({
    recovery: recovery && !all,
    versions: all ? { '*': version } : {
      ...versions, ...Object.fromEntries(accountIds.map(id => [id, version]))
    }
  }))
}
