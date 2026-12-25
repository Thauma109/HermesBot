import type { HermesAuthStatus } from '@shared/ipc'
import type { Bot, BotAccount, BotGroup, ChatMessage } from '@/types'
import type { BotLastMessageMeta } from '@/store/botStoreTypes'
import { sortGroupBotsByActivity, type SidebarBotActivitySnapshot } from './sidebarBotActivity'

export function canUseDashboardLogin(account: HermesAuthStatus) {
  return account.authMode === 'dashboard' && account.signedIn && !account.authExpired
}

export function isLiveAccountStatus(status: BotAccount['status']) {
  return status === 'online' || status === 'busy' || status === 'attention'
}

// A login broadcast can mark the new API server online before its old drafts are reset.
// Track that interval separately from ordinary reconnects, without persisting it.
export const changingApiAddress = Symbol('changingApiAddress')
export function apiAddressChange(account?: BotAccount & { [changingApiAddress]?: symbol }) {
  return account?.[changingApiAddress]
}

export function canSendFromAccount(account?: BotAccount) {
  return Boolean(account && !apiAddressChange(account) && !account.connectionGate && isLiveAccountStatus(account.status))
}

export function isBotForeground(
  state: { selectedBotId: string | null; selectedGroupChat?: unknown; settingsOpen?: boolean },
  botId: string
): boolean {
  return !state.settingsOpen && !state.selectedGroupChat && state.selectedBotId === botId
}

export function getBotAccounts(bot: Bot, accounts: Record<string, BotAccount>): BotAccount[] {
  return bot.accountIds.map((id) => accounts[id]).filter((a): a is BotAccount => a !== undefined)
}

export function lastMessage(messages: ChatMessage[] | undefined): ChatMessage | undefined {
  return messages && messages.length > 0 ? messages[messages.length - 1] : undefined
}

let lastMessageMetaCache: WeakMap<readonly ChatMessage[], BotLastMessageMeta> | undefined
function getLastMessageMetaCache(): WeakMap<readonly ChatMessage[], BotLastMessageMeta> {
  return (lastMessageMetaCache ??= new WeakMap<readonly ChatMessage[], BotLastMessageMeta>())
}

export function deriveBotLastMessageMeta(messages: readonly ChatMessage[] | undefined): BotLastMessageMeta {
  if (!messages || messages.length === 0) return { count: 0 }
  const cache = getLastMessageMetaCache()
  const cached = cache.get(messages)
  if (cached) return cached
  const tail = messages[messages.length - 1]!
  let lastUserId: string | undefined
  let lastUserDelivery: ChatMessage['delivery'] | undefined
  let lastUserCreatedAt: number | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.role === 'user' && !msg.systemNotice && !msg.botAuthor && !msg.hermesSteer && msg.delivery !== 'queued') {
      lastUserId = msg.id
      lastUserDelivery = msg.delivery
      lastUserCreatedAt = msg.createdAt
      break
    }
  }
  const meta: BotLastMessageMeta = {
    lastId: tail.id,
    lastRole: tail.role,
    lastDelivery: tail.delivery,
    lastCreatedAt: tail.createdAt,
    lastText: tail.text,
    lastUserId,
    lastUserDelivery,
    lastUserCreatedAt,
    count: messages.length
  }
  cache.set(messages, meta)
  return meta
}

export function selectBotLastMessageMeta(
  state: { messages: Record<string, ChatMessage[]>; botLastMessageMeta?: Record<string, BotLastMessageMeta> },
  botId: string
): BotLastMessageMeta {
  const list = state.messages[botId]
  const indexed = state.botLastMessageMeta?.[botId]
  if (indexed && indexed.count === (list?.length ?? 0) && indexed.lastId === list?.at(-1)?.id) {
    return indexed
  }
  return deriveBotLastMessageMeta(list)
}

/** Case-insensitive match on bot name, description, group, and account names. */
export function botMatches(
  bot: Bot,
  query: string,
  accounts: Record<string, BotAccount>,
  group: BotGroup | undefined
): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const needle = q
  if (
    bot.name.toLowerCase().includes(needle) ||
    bot.description.toLowerCase().includes(needle) ||
    (group?.name && group.name.toLowerCase().includes(needle))
  ) {
    return true
  }
  for (const id of bot.accountIds) {
    const account = accounts[id]
    if (!account) continue
    if (
      account.displayName?.toLowerCase().includes(needle) ||
      account.handle?.toLowerCase().includes(needle)
    ) {
      return true
    }
  }
  return false
}

export function isDefaultSidebarGroup(group: BotGroup) {
  return group.id === 'g-work' && !group.hermesGatewayGroup && (group.name === 'Workspace' || group.name === 'Bot 对话')
}

export function isVisibleHermesBot(bot: Bot, accounts?: Record<string, BotAccount>): boolean
export function isVisibleHermesBot(bot: Bot, index: number, array: readonly Bot[]): boolean
export function isVisibleHermesBot(
  bot: Bot,
  accounts?: Record<string, BotAccount> | number
): boolean {
  if (bot.platformId !== 'hermes' || bot.hermesProfileMissing) return false
  if (
    accounts &&
    typeof accounts === 'object' &&
    Boolean(bot.hermesFace) &&
    accounts[bot.activeAccountId]?.gatewaySignedOut === true
  ) {
    return false
  }
  return true
}

export function sidebarLeader(bots: Bot[], accounts?: Record<string, BotAccount>): Bot | undefined {
  return bots.find(bot => isVisibleHermesBot(bot, accounts) && bot.pinned) ??
    bots.find(bot => isVisibleHermesBot(bot, accounts) && bot.hermesFace?.profile === 'default' && bot.pinned !== false)
}

export function sidebarBotOrder(
  state: {
    bots: Bot[]
    groups: BotGroup[]
    collapsedGroups: Record<string, boolean>
    accounts?: Record<string, BotAccount>
  },
  activitySnapshot?: SidebarBotActivitySnapshot
) {
  const bots = state.bots.filter(bot => isVisibleHermesBot(bot, state.accounts))
  const leader = sidebarLeader(bots, state.accounts)
  const byGroup = new Map<string, Bot[]>()
  for (const bot of bots) {
    if (bot === leader) continue
    const bucket = byGroup.get(bot.groupId)
    if (bucket) bucket.push(bot)
    else byGroup.set(bot.groupId, [bot])
  }
  const snapshot = activitySnapshot
    ? (activitySnapshot.accounts !== undefined ? activitySnapshot : { ...activitySnapshot, accounts: state.accounts })
    : undefined
  const ordered: Bot[] = leader ? [leader] : []
  for (const group of state.groups) {
    if (!isDefaultSidebarGroup(group) && state.collapsedGroups[group.id]) continue
    const groupBots = byGroup.get(group.id)
    if (groupBots) {
      ordered.push(...(snapshot ? sortGroupBotsByActivity(groupBots, snapshot) : groupBots))
    }
  }
  return ordered
}

export function promoteBotInGroup(
  bots: Bot[],
  botId: string,
  accounts?: Record<string, BotAccount>
): Bot[] {
  const index = bots.findIndex(bot => bot.id === botId)
  if (index < 0) return bots
  const target = bots[index]!
  if (!isVisibleHermesBot(target, accounts)) return bots
  const leader = sidebarLeader(bots, accounts)
  if (leader?.id === target.id) return bots
  const firstInGroup = bots.findIndex(bot =>
    bot.groupId === target.groupId &&
    bot.id !== leader?.id &&
    isVisibleHermesBot(bot, accounts)
  )
  if (firstInGroup < 0 || firstInGroup >= index) return bots
  const next = bots.slice()
  next.splice(index, 1)
  next.splice(firstInGroup, 0, target)
  return preserveSidebarLeader(next, leader, accounts)
}

// A reorder inside a group must not change the implicit Cmd+1 target.
export function preserveSidebarLeader(next: Bot[], leader: Bot | undefined, accounts?: Record<string, BotAccount>) {
  if (!leader || leader.pinned) return next
  const first = sidebarLeader(next, accounts)
  if (first && first.id !== leader.id) {
    const index = next.findIndex(bot => bot.id === leader.id)
    if (index > next.indexOf(first)) {
      const ordered = next.slice()
      const [previous] = ordered.splice(index, 1)
      ordered.splice(next.indexOf(first), 0, previous!)
      return ordered
    }
  }
  return next
}

export function findPeerBotInGateway(
  bots: Bot[],
  currentBot: Bot | undefined,
  peer: string,
  accounts?: Record<string, BotAccount>
): Bot | undefined {
  if (!peer) return undefined
  const currentGroup = currentBot?.hermesFace?.group
  return bots.find((b) => {
    if (!isVisibleHermesBot(b, accounts)) return false
    if (currentGroup && b.hermesFace?.group !== currentGroup) return false
    return b.name === peer || b.hermesFace?.profile === peer
  })
}
