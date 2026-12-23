import { getBridge } from '@/lib/bridge'
import { isDefaultSidebarGroup } from '@/lib/selectors'
import { hermesLoginVersion } from '@/store/hermesLogin'
import type { Bot, BotGroup } from '@/types'

const pendingCounts = new Map<string, number>()
const recentWriteUntil = new Map<string, number>()
const writeChains = new Map<string, Promise<void>>()

const RECENT_WRITE_GRACE_MS = 1_500

export function gatewayGroupNameForSidebarGroup(group: BotGroup | undefined): string | null {
  if (!group || isDefaultSidebarGroup(group)) return null
  const trimmed = group.name.trim()
  return trimmed || null
}

export function hasPendingBotGroupWrite(accountId: string): boolean {
  if ((pendingCounts.get(accountId) ?? 0) > 0) return true
  const until = recentWriteUntil.get(accountId)
  if (until !== undefined && Date.now() < until) return true
  if (until !== undefined) recentWriteUntil.delete(accountId)
  return false
}

export function syncBotGroupToGateway(
  bot: Pick<Bot, 'platformId' | 'hermesFace' | 'hermesProfileMissing' | 'activeAccountId'>,
  group: string | null,
  onApplied?: (accountId: string, desktopRevision: number) => void
): void {
  if (bot.platformId !== 'hermes' || !bot.hermesFace || bot.hermesProfileMissing || !bot.activeAccountId) {
    return
  }
  const rpc = getBridge()?.hermes?.rpc
  if (!rpc) return
  const accountId = bot.activeAccountId
  const loginVersion = hermesLoginVersion(accountId)

  pendingCounts.set(accountId, (pendingCounts.get(accountId) ?? 0) + 1)
  const previous = writeChains.get(accountId) ?? Promise.resolve()
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      if (hermesLoginVersion(accountId) !== loginVersion) return
      const res = await rpc({
        accountId,
        op: 'setProfileBotGroup',
        group
      })
      if (!res?.ok || hermesLoginVersion(accountId) !== loginVersion) return
      const rev = (res.data as { desktopRevision?: unknown } | undefined)?.desktopRevision
      if (typeof rev === 'number' && Number.isFinite(rev) && rev > 0) {
        onApplied?.(accountId, rev)
      }
    })
    .catch(() => undefined)
    .finally(() => {
      const remaining = (pendingCounts.get(accountId) ?? 1) - 1
      if (remaining <= 0) {
        pendingCounts.delete(accountId)
        recentWriteUntil.set(accountId, Date.now() + RECENT_WRITE_GRACE_MS)
      } else {
        pendingCounts.set(accountId, remaining)
      }
      if (writeChains.get(accountId) === next) {
        writeChains.delete(accountId)
      }
    })
  writeChains.set(accountId, next)
}

export function resetBotGroupSyncForTests(): void {
  pendingCounts.clear()
  recentWriteUntil.clear()
  writeChains.clear()
}
