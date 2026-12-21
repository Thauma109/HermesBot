import type { HermesAuthStatus } from '@shared/ipc'
import * as i18n from '@/lib/i18n'
import type { Bot, BotAccount } from '@/types'

function defaultConnectionLabel(): string {
  return Object.prototype.hasOwnProperty.call(i18n, 't') && typeof i18n.t === 'function'
    ? i18n.t('连接')
    : '连接'
}

export type SidebarConnections = ReadonlyMap<string, { group?: string; name?: string }>

// Compare what a one-line row renders, not code-unit identity; never rewrite the Bot name.
export const displayKey = (value: string) => value.normalize('NFC').replace(/[\t\n\f\r ]+/g, ' ').trim()

// Read only intentionally human-facing fields. Renderer account.displayName can be a raw handle.
function localName(value: string | undefined, ...nonLabels: (string | undefined)[]) {
  const name = value?.trim()
  if (!name || nonLabels.some(raw => raw?.trim() === name)) return undefined
  // Fail closed for addresses, query/assignment syntax, control characters and token-like text.
  return /^[\p{L}\p{M}\p{N}\p{Extended_Pictographic} ()（）·_-]{1,64}$/u.test(name) &&
    !/^(?:bearer\s|sk-|gh[pousr]_|eyJ)|[a-z\d_-]{32,}/i.test(name) ? name : undefined
}

export function sidebarConnections(rows: HermesAuthStatus[]): SidebarConnections {
  return new Map(rows.map(row => [row.accountId, {
    group: row.dashboardGroup,
    name: localName(row.displayName, row.handle, row.baseUrl, row.accountId, row.dashboardGroup)
  }]))
}

/** A short local tag derived from an opaque identity, never interpolating the identity itself. */
function tag(key: string) {
  let hash = 2166136261
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619)
  return (hash >>> 0).toString(36).toUpperCase()
}

export function sidebarSources(
  bots: Bot[],
  accounts: Record<string, BotAccount>,
  connections?: SidebarConnections,
  fallbackLabel?: string
) {
  const byName = new Map<string, Set<string>>()
  const byNameSource = new Map<string, Set<string>>()
  const profileGroups = new Map<string, string | null>()
  for (const { hermesFace: face, accountIds } of bots) {
    if (!face?.accountId || !accountIds.includes(face.accountId)) continue
    const previous = profileGroups.get(face.accountId)
    profileGroups.set(face.accountId, previous === undefined || previous === face.group ? face.group : null)
  }
  const byBot = new Map<string, string>()
  const sources = new Map<string, { aliases: Set<string>; names: Set<string> }>()
  for (const bot of bots) {
    const id = bot.activeAccountId
    const meta = connections?.get(id)
    const face = bot.hermesFace
    const boundGroup = profileGroups.get(id) ?? undefined
    const legacySingle = face && !face.accountId && bot.accountIds.length === 1 && bot.accountIds[0] === id
    // First-profile binding can change a provisional self-group. Discard the stale
    // metadata, not the row: the account-scoped sync result still identifies its group.
    const provisional = meta?.group === id && boundGroup !== undefined && boundGroup !== id
    const current = provisional ? undefined : meta
    const group = current ? current.group : boundGroup
    const key = group ? `dashboard:${group}` : `account:${id}`
    const account = accounts[id]
    const alias = localName(account?.label, id, group, account?.handle, account?.importKey)
    byBot.set(bot.id, key)
    const title = displayKey(bot.name)
    const keys = byName.get(title) ?? new Set<string>()
    // An unowned legacy face can suppress duplicate hints for unnamed accounts only.
    // Never borrow its label, or suppress a known alias of the *active* account.
    const legacyHint = legacySingle && !boundGroup && !alias && (!current || current.group === id)
    keys.add(legacyHint ? `dashboard:${face.group}` : key)
    byName.set(title, keys)
    const actual = byNameSource.get(title) ?? new Set<string>()
    actual.add(key)
    byNameSource.set(title, actual)
    const source = sources.get(key) ?? { aliases: new Set<string>(), names: new Set<string>() }
    if (alias) source.aliases.add(alias)
    if (current?.name) source.names.add(current.name)
    sources.set(key, source)
  }

  const names = new Map<string, string | undefined>()
  const counts = new Map<string, number>()
  for (const [key, { aliases, names: configured }] of sources) {
    const name = aliases.size === 1 ? [...aliases][0] : configured.size === 1 ? [...configured][0] : undefined
    names.set(key, name)
    if (name) {
      const title = displayKey(name)
      counts.set(title, (counts.get(title) ?? 0) + 1)
    }
  }
  const used = new Set<string>()
  for (const key of [...names.keys()].sort()) {
    const name = names.get(key)
    if (name && counts.get(displayKey(name)) === 1) continue
    const base = `${name ?? (fallbackLabel ?? defaultConnectionLabel())} #${tag(key)}`
    let label = base
    for (let i = 2; used.has(displayKey(label)); i++) label = `${base}-${i}`
    used.add(displayKey(label))
    names.set(key, label)
  }
  const result = new Map<string, string>()
  for (const bot of bots) {
    const source = byBot.get(bot.id)
    const title = displayKey(bot.name)
    if (source && byName.get(title)!.size > 1 && byNameSource.get(title)!.size > 1) result.set(bot.id, names.get(source)!)
  }
  return result
}
