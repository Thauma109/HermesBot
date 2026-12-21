import { getPlatform } from '@adapters/platforms'
import type { PlatformId } from '@adapters/types'
import { createId } from '@shared/id'
import type { AccountDraft, BotAccount, BotGroup } from '@/types'

function nextAvailableName(taken: ReadonlySet<string>, base: string): string {
  if (!taken.has(base.toLowerCase())) return base
  for (let n = 2; ; n++) {
    const candidate = `${base} ${n}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
}

export function uniqueGroupName(groups: readonly BotGroup[], base = 'New section'): string {
  return nextAvailableName(new Set(groups.map((group) => group.name.toLowerCase())), base)
}

export function uniqueBotName(bots: ReadonlyArray<{ name: string }>, baseName: string): string {
  const base = baseName.trim() || 'Bot'
  return nextAvailableName(new Set(bots.map((bot) => bot.name.trim().toLowerCase())), base)
}

export function nameOrPlatformDefault(name: string, platformId: PlatformId): string {
  return name.trim() || getPlatform(platformId).name
}

/** Turn form drafts into account ids, creating BotAccounts for new ones. */
export function materializeAccounts(
  platformId: PlatformId,
  drafts: AccountDraft[],
  existing: Record<string, BotAccount>
): { ids: string[]; created: Record<string, BotAccount> } {
  const ids: string[] = []
  const created: Record<string, BotAccount> = {}
  for (const draft of drafts) {
    const displayName = draft.displayName.trim() || draft.handle.trim()
    if (!displayName && !draft.accountId) continue
    if (draft.accountId && existing[draft.accountId]) {
      if (!ids.includes(draft.accountId)) ids.push(draft.accountId)
      continue
    }
    const id = draft.accountId ?? createId('acc')
    created[id] = {
      id,
      platformId,
      displayName: nameOrPlatformDefault(displayName, platformId),
      handle: draft.handle.trim(),
      status: 'offline',
      ...(draft.importKey ? { importKey: draft.importKey } : {})
    }
    ids.push(id)
  }
  return { ids, created }
}
