import { gatewayQueue } from './gatewayScheduling'
import { hasPendingBotGroupWrite } from './hermesBotGroups'
import { getBridge } from '@/lib/bridge'
import { t } from '@/lib/i18n'
import { canUseDashboardLogin, canSendFromAccount, isDefaultSidebarGroup, isVisibleHermesBot } from '@/lib/selectors'
import { createId } from '@shared/id'
import { HERMES_PREVIEW_DEADLINE_MS, hermesHistoryPollInterval } from '@/services/hermesSessionChanges'
import { withDeadline } from '@/store/delivery'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion } from '@/store/hermesLogin'
import type { Bot, BotGroup } from '@/types'
import type { HermesAuthStatus, HermesProfileView, HermesSidebarSessionsResult } from '@shared/ipc'

function sameHermesFace(a: Bot['hermesFace'], b: NonNullable<Bot['hermesFace']>): boolean {
  if (!a) return false
  return (
    a.accountId === b.accountId &&
    a.title === b.title &&
    a.profile === b.profile &&
    a.shape === b.shape &&
    a.color === b.color &&
    a.animated === b.animated &&
    a.group === b.group &&
    a.botGroup === b.botGroup &&
    a.appearanceRevisions?.head === b.appearanceRevisions?.head &&
    a.appearanceRevisions?.desktop === b.appearanceRevisions?.desktop &&
    a.head?.form === b.head?.form &&
    a.head?.color === b.head?.color &&
    a.head?.fill === b.head?.fill
  )
}

function findMatchingSidebarGroup(groups: readonly BotGroup[], name: string): BotGroup | undefined {
  const trimmed = name.trim()
  if (!trimmed) return undefined
  return (
    groups.find((g) => g.name.trim() === trimmed) ??
    groups.find((g) => g.name.trim().toLowerCase() === trimmed.toLowerCase())
  )
}

function findDefaultSidebarGroup(groups: readonly BotGroup[]): BotGroup | undefined {
  return groups.find(isDefaultSidebarGroup) ?? groups[0]
}

export type HermesProfileSyncResult = { added: number; total: number; group: string; accountIds: readonly string[] }

type Flight = {
  id: string; group: string; all: boolean; members: Set<string>; generation: number; invalidated: boolean
  result: Promise<HermesProfileSyncResult>
}
type ProfileSyncListener = (result: HermesProfileSyncResult, profiles: readonly HermesProfileView[]) => void
const completions = new Set<ProfileSyncListener>()
const snapshotListeners = new Set<(accounts: readonly HermesAuthStatus[]) => void>()
const dashboardGroup = (row: HermesAuthStatus) => row.dashboardGroup || row.accountId
const isDashboard = (row: HermesAuthStatus) => row.authMode === 'dashboard'
type HermesBridge = NonNullable<NonNullable<ReturnType<typeof getBridge>>['hermes']>
type SyncState = ReturnType<typeof trackProfileSync>
type SyncWindow = { state: SyncState; generation: number; overlapping: Flight[] }
const activeSyncs = new WeakMap<HermesBridge, SyncState>()

function trackProfileSync(bridge: HermesBridge) {
  const state = {
    users: 0,
    generation: 0,
    readSequence: 0,
    visibilityReads: new Map<string, number>(),
    changes: new Map<string, number>(),
    flights: new Set<Flight>(),
    pendingLookups: new Set<Flight[]>(),
    lookup: undefined as { generation: number; result: Promise<HermesAuthStatus[]> } | undefined,
    stop: () => { stopStore(); stopEvents?.() }
  }
  const change = (id: string) => state.changes.set(id, ++state.generation)
  const stopEvents = bridge.onEvent?.(event => {
    if (event.type === 'authExpired') {
      for (const id of event.accountIds) change(id)
      return
    }
    if (event.type !== 'login') return
    if (event.accountId === '*') {
      const known = new Set<string>([
        ...(event.affectedAccountIds ?? []),
        ...Object.keys(useBotStore.getState().accounts),
        ...state.changes.keys()
      ])
      for (const flight of state.flights) {
        for (const id of flight.members) known.add(id)
      }
      for (const id of known) change(id)
      change('*')
    } else if (event.affectedAccountIds?.length) {
      for (const id of event.affectedAccountIds) change(id)
    } else {
      change(event.accountId)
    }
  })
  const stopStore = useBotStore.subscribe((current, previous) => {
    if (current.accounts === previous.accounts) return
    for (const id of Object.keys(previous.accounts)) if (!current.accounts[id]) change(id)
  })
  return state
}

function profileAccounts(bridge: HermesBridge, state: SyncState, generation: number) {
  if (state.lookup?.generation === generation) return state.lookup.result
  const result = bridge.listAccounts().finally(() => {
    if (state.lookup?.result === result) state.lookup = undefined
  })
  state.lookup = { generation, result }
  return result
}

async function withProfileAccounts<T>(bridge: HermesBridge, run: (accounts: HermesAuthStatus[], window: SyncWindow) => Promise<T>) {
  const state = activeSyncs.get(bridge) ?? trackProfileSync(bridge)
  activeSyncs.set(bridge, state)
  state.users++
  try {
    // Keep tracking until the last waiter has finished, even if its overlapping flight has settled.
    const generation = state.generation
    const overlapping = [...state.flights]
    // Another lookup after an unrelated login can start and finish an import
    // before this lookup reveals its group. Keep that flight for this waiter only.
    state.pendingLookups.add(overlapping)
    let accounts: HermesAuthStatus[]
    try {
      accounts = await profileAccounts(bridge, state, generation)
    } finally {
      state.pendingLookups.delete(overlapping)
    }
    return await run(accounts, { state, generation, overlapping })
  } finally {
    if (--state.users === 0) {
      activeSyncs.delete(bridge)
      state.stop()
    }
  }
}

function changedSince(state: SyncState, generation: number, members: Iterable<string>) {
  if ((state.changes.get('*') ?? 0) > generation) return true
  for (const id of members) if ((state.changes.get(id) ?? 0) > generation) return true
  return false
}

function requireCurrent(state: SyncState, generation: number, members: Iterable<string>) {
  if (changedSince(state, generation, members)) throw new Error(t('Hermes 连接已更改，请重试'))
}

export function subscribeHermesProfileSync(
  listener: (result: HermesProfileSyncResult) => void,
  scope: 'gateway' | 'returned' = 'gateway'
) {
  const notify: ProfileSyncListener = (result, profiles) => listener(scope === 'gateway'
    ? result
    : { ...result, accountIds: profiles.map(row => row.accountId) })
  completions.add(notify)
  return () => { completions.delete(notify) }
}

export function subscribeHermesAccountSnapshots(listener: (accounts: readonly HermesAuthStatus[]) => void) {
  snapshotListeners.add(listener)
  return () => { snapshotListeners.delete(listener) }
}

export async function refreshDashboardProfiles(isActive = () => true, onSnapshot?: (accounts: HermesAuthStatus[]) => void) {
  const bridge = getBridge()?.hermes
  if (!bridge) return
  await withProfileAccounts(bridge, async (accounts, window) => {
    const groups = new Map<string, string>()
    for (const row of accounts) {
      if (!canUseDashboardLogin(row)) continue
      const group = dashboardGroup(row)
      if (!groups.has(group) || row.dashboardProfile === 'default') groups.set(group, row.accountId)
    }
    if (!isActive()) return
    if (window.state.generation === window.generation) onSnapshot?.(accounts)
    await Promise.all([...groups.values()].map(id => syncProfileGroup(bridge, id, true, accounts, window).catch(() => undefined)))
  })
}

export async function syncHermesProfiles(id: string, all = true): Promise<HermesProfileSyncResult> {
  const bridge = getBridge()?.hermes
  if (!bridge) throw new Error(t('需要 Hermes Bot 桌面端'))
  return withProfileAccounts(bridge, (accounts, window) => syncProfileGroup(bridge, id, all, accounts, window))
}

async function syncProfileGroup(bridge: HermesBridge, id: string, all: boolean, accounts: HermesAuthStatus[], { state, generation, overlapping }: SyncWindow) {
  const source = accounts.find(row => row.accountId === id && isDashboard(row))
  if (!source || !canUseDashboardLogin(source)) throw new Error(source ? t('Hermes Dashboard 尚未登录') : t('原网关连接已移除'))
  const group = dashboardGroup(source)
  const members = new Set(accounts.filter(row => isDashboard(row) && dashboardGroup(row) === group).map(row => row.accountId))
  const matching = [...new Set([...state.flights, ...overlapping])].filter(flight => flight.all === all &&
    (flight.group === group || (flight.group === flight.id && members.has(flight.id)) ||
      (group === id && flight.members.has(id))))
  requireCurrent(state, generation, members)
  for (const flight of matching) requireCurrent(state, generation, flight.members)
  const existing = matching.find(flight => !flight.invalidated &&
    !changedSince(state, flight.generation, flight.members) && !changedSince(state, flight.generation, members))
  if (existing) {
    const result = await existing.result
    requireCurrent(state, generation, members)
    requireCurrent(state, generation, existing.members)
    return result
  }

  const sequence = ++state.readSequence
  const flight: Flight = { id, group, all, members, generation, invalidated: false, result: Promise.resolve().then(async () => {
    const rows = await bridge.syncProfiles(id, all)
    // First import can migrate a standalone account to a credential owner. Re-read
    // local metadata before applying and validate the new owner and its members.
    const snapshotGeneration = state.generation
    const latest = await bridge.listAccounts()
    const current = latest.find(row => row.accountId === id && isDashboard(row))
    if (!current || !canUseDashboardLogin(current)) {
      flight.invalidated = true
      throw new Error(current ? t('Hermes Dashboard 尚未登录') : t('原网关连接已移除'))
    }
    const owner = dashboardGroup(current)
    const currentAccounts = latest.filter(row => isDashboard(row) && dashboardGroup(row) === owner)
    for (const row of currentAccounts) members.add(row.accountId)
    const accountIds = currentAccounts.filter(canUseDashboardLogin).map(row => row.accountId)
    const currentMembers = new Set(accountIds)
    if (changedSince(state, generation, members) || (group !== id && owner !== group) ||
        rows.some(row => row.group !== owner || !currentMembers.has(row.accountId))) {
      flight.invalidated = true
      throw new Error(t('Hermes 连接已更改，请重试'))
    }
    flight.group = owner
    const result = {
      ...applyProfiles(id, rows, all, {
        gatewayGroup: owner,
        gatewayLabel: gatewayGroupLabel(current, owner)
      }),
      group: owner,
      accountIds
    }
    if (rows.length && (state.visibilityReads.get(owner) ?? 0) < sequence) {
      state.visibilityReads.set(owner, sequence)
      updateProfileVisibility(rows, currentAccounts, all)
    }
    // A different gateway can change during listAccounts. The group result
    // is still valid, but publishing the whole snapshot would undo that login.
    if (state.generation === snapshotGeneration) {
      for (const listener of snapshotListeners) listener(latest)
    }
    if (all) for (const listener of completions) listener(result, rows)
    return result
  }) }
  state.flights.add(flight)
  for (const overlappingLookups of state.pendingLookups) overlappingLookups.push(flight)
  try {
    const result = await flight.result
    requireCurrent(state, generation, members)
    return result
  } finally {
    state.flights.delete(flight)
  }
}

function updateProfileVisibility(rows: HermesProfileView[], accounts: HermesAuthStatus[], all: boolean) {
  const returned = new Set(rows.map(row => row.accountId))
  // A filtered or scoped list can establish presence. For absence, require
  // an unfiltered read with the default Profile and preserve the local Bot.
  const canMarkMissing = all && rows.some(row => row.profile === 'default')
  const groupAccounts = new Map(accounts.map(account => [account.accountId, account]))
  useBotStore.setState(state => {
    let changed = false
    const bots = state.bots.map(bot => {
      if (bot.platformId !== 'hermes' || !bot.hermesFace) return bot
      const [accountId] = bot.accountIds
      if (bot.hermesProfileMissing &&
          (bot.accountIds.some(id => returned.has(id)) || (bot.accountIds.length !== 1 && bot.accountIds.some(id => groupAccounts.has(id))))) {
        changed = true
        const { hermesProfileMissing: _missing, ...restored } = bot
        return restored
      }
      if (!canMarkMissing || !accountId || bot.accountIds.length !== 1 ||
          !groupAccounts.has(accountId) || returned.has(accountId) || bot.hermesProfileMissing ||
          bot.hermesFace.profile === 'default' || groupAccounts.get(accountId)?.dashboardProfile === 'default') return bot
      changed = true
      return { ...bot, hermesProfileMissing: true as const }
    })
    return changed ? { bots } : state
  })
}

function gatewayGroupLabel(account: HermesAuthStatus | undefined, fallback: string): string {
  const baseUrl = account?.baseUrl?.trim()
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl)
      if (parsed.host) return parsed.host
    } catch {
      // Fall back to displayName / username / group key.
    }
  }
  const label = account?.displayName?.trim() || account?.dashboardUser?.trim()
  return label || fallback
}

function applyProfiles(
  id: string,
  rows: HermesProfileView[],
  all: boolean,
  gatewayMeta?: { gatewayLabel?: string; gatewayGroup?: string }
) {
  const initialState = useBotStore.getState()
  const gatewayGroup = gatewayMeta?.gatewayGroup ?? rows[0]?.group
  const existingSameGatewayBot = initialState.bots.find(
    (bot) => bot.accountIds.includes(id) || (gatewayGroup && bot.hermesFace?.group === gatewayGroup)
  )
  const existingGatewayGroup = gatewayGroup
    ? initialState.groups.find((g) => g.hermesGatewayGroup === gatewayGroup)
    : undefined
  const hasOtherGatewayBot = Boolean(
    gatewayGroup &&
      initialState.bots.some(
        (bot) => bot.platformId === 'hermes' && Boolean(bot.hermesFace?.group) && bot.hermesFace?.group !== gatewayGroup
      )
  )
  const groupChoice = existingSameGatewayBot?.groupId
    ? ({ kind: 'existing' as const, groupId: existingSameGatewayBot.groupId })
    : existingGatewayGroup
      ? ({ kind: 'existing' as const, groupId: existingGatewayGroup.id })
      : hasOtherGatewayBot
        ? ({
            kind: 'new' as const,
            name: gatewayMeta?.gatewayLabel || gatewayGroup || 'Hermes Gateway',
            hermesGatewayGroup: gatewayGroup
          })
        : undefined
  const initialSelected = initialState.selectedBotId
    ? initialState.bots.find((b) => b.id === initialState.selectedBotId)
    : undefined
  const initialSelectedDisconnected = Boolean(
    initialSelected?.hermesFace && initialState.accounts[initialSelected.activeAccountId]?.gatewaySignedOut === true
  )
  const hadNoVisibleSelection = !initialSelected || initialSelectedDisconnected
  const botUpdates = new Map<string, { name: string; hermesFace: NonNullable<Bot['hermesFace']>; hermesRuntime: NonNullable<Bot['hermesRuntime']>; targetGroupName?: string | null }>()
  const accountDisplayUpdates = new Map<string, string>()
  const restoredAccountIds: string[] = []
  const newRows: Array<{ row: HermesProfileView; hermesFace: NonNullable<Bot['hermesFace']>; hermesRuntime: NonNullable<Bot['hermesRuntime']> }> = []
  const gatewayGroupOrder = rows.find((row) => Array.isArray(row.botGroupOrder) && row.botGroupOrder.length > 0)?.botGroupOrder ?? []
  const neededGroupNames: string[] = []
  const rememberGroupName = (name: string | undefined) => {
    const trimmed = name?.trim()
    if (!trimmed) return
    if (!neededGroupNames.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) {
      neededGroupNames.push(trimmed)
    }
  }
  const activeGatewayGroups = new Set(
    rows
      .filter((row) => !hasPendingBotGroupWrite(row.accountId) && row.botGroup?.trim())
      .map((row) => row.botGroup!.trim().toLowerCase())
  )
  for (const orderedName of gatewayGroupOrder) {
    if (activeGatewayGroups.has(orderedName.trim().toLowerCase())) {
      rememberGroupName(orderedName)
    }
  }

  for (const row of rows) {
    const bot = initialState.bots.find(item => item.platformId === 'hermes' && item.accountIds.includes(row.accountId))
    const hermesRuntime = { model: row.model, provider: row.provider }
    const existingRevisions = bot?.hermesFace?.appearanceRevisions
    const nextRevisions = row.appearanceRevisions
    if (existingRevisions && nextRevisions && bot?.hermesFace?.group === row.group &&
        (existingRevisions.head > nextRevisions.head || existingRevisions.desktop > nextRevisions.desktop)) continue
    const writePending = hasPendingBotGroupWrite(row.accountId)
    const effectiveBotGroup = writePending ? bot?.hermesFace?.botGroup : row.botGroup
    const hermesFace = {
      accountId: row.accountId,
      head: row.head,
      appearanceRevisions: nextRevisions,
      title: row.title,
      profile: row.profile,
      shape: row.shape,
      color: row.color,
      animated: row.animated,
      group: row.group,
      ...(effectiveBotGroup ? { botGroup: effectiveBotGroup } : {})
    }
    if (bot) {
      const hasLocalName = bot.name !== bot.hermesFace?.title && bot.name !== row.profile && bot.name !== 'Hermes'
      const gatewayTitleUnchanged = Boolean(bot.hermesFace && bot.hermesFace.title === row.title)
      const name = (row.title === '未命名 Bot' || gatewayTitleUnchanged) && hasLocalName ? bot.name : row.title
      const account = initialState.accounts[row.accountId]
      if (account?.gatewaySignedOut) restoredAccountIds.push(row.accountId)

      let targetGroupName: string | null | undefined
      if (!writePending) {
        const currentGroup = initialState.groups.find((g) => g.id === bot.groupId)
        if (row.botGroup) {
          if (!currentGroup || currentGroup.name.trim().toLowerCase() !== row.botGroup.trim().toLowerCase()) {
            targetGroupName = row.botGroup.trim()
            rememberGroupName(targetGroupName)
          }
        } else if (bot.hermesFace?.botGroup) {
          // Was previously in a gateway-synced group and was ungrouped on the gateway.
          if (currentGroup && !isDefaultSidebarGroup(currentGroup)) {
            targetGroupName = null
          }
        }
      }

      if (
        targetGroupName !== undefined ||
        name !== bot.name ||
        (account && account.displayName !== name) ||
        bot.hermesRuntime?.model !== row.model ||
        bot.hermesRuntime?.provider !== row.provider ||
        !bot.avatarShape ||
        bot.avatar !== undefined ||
        !sameHermesFace(bot.hermesFace, hermesFace)
      ) {
        botUpdates.set(bot.id, { name, hermesFace, hermesRuntime, targetGroupName })
        if (account && account.displayName !== name) accountDisplayUpdates.set(row.accountId, name)
      }
    } else if (all) {
      if (row.botGroup) rememberGroupName(row.botGroup)
      newRows.push({ row, hermesFace, hermesRuntime })
    }
  }

  if (botUpdates.size > 0 || accountDisplayUpdates.size > 0 || restoredAccountIds.length > 0 || neededGroupNames.length > 0) {
    useBotStore.setState(s => {
      let groups = s.groups
      let collapsedGroups = s.collapsedGroups
      let groupsChanged = false
      for (const name of neededGroupNames) {
        if (!findMatchingSidebarGroup(groups, name)) {
          const id = createId('grp')
          groups = [...groups, { id, name }]
          collapsedGroups = { ...collapsedGroups, [id]: false }
          groupsChanged = true
        }
      }

      let accounts = s.accounts
      if (accountDisplayUpdates.size > 0 || restoredAccountIds.length > 0) {
        const nextAccounts = { ...s.accounts }
        let changed = false
        for (const [accId, displayName] of accountDisplayUpdates) {
          const existing = nextAccounts[accId]
          if (existing && existing.displayName !== displayName) {
            nextAccounts[accId] = { ...existing, displayName }
            changed = true
          }
        }
        for (const accId of restoredAccountIds) {
          const existing = nextAccounts[accId]
          if (existing?.gatewaySignedOut) {
            nextAccounts[accId] = {
              ...existing,
              status: existing.status === 'offline' ? 'online' : existing.status,
              statusDetail: undefined,
              connectionGate: undefined,
              gatewaySignedOut: undefined
            }
            changed = true
          }
        }
        if (changed) accounts = nextAccounts
      }

      const defaultGroup = findDefaultSidebarGroup(groups)
      const bots = botUpdates.size > 0
        ? s.bots.map(b => {
            const update = botUpdates.get(b.id)
            if (!update) return b
            let nextGroupId = b.groupId
            if (update.targetGroupName === null && defaultGroup) {
              nextGroupId = defaultGroup.id
            } else if (typeof update.targetGroupName === 'string') {
              const matched = findMatchingSidebarGroup(groups, update.targetGroupName)
              if (matched) nextGroupId = matched.id
            }
            return {
              ...b,
              name: update.name,
              groupId: nextGroupId,
              avatar: undefined,
              avatarShape: b.avatarShape ?? 'blob',
              hermesFace: update.hermesFace,
              hermesRuntime: update.hermesRuntime
            }
          })
        : s.bots

      return {
        accounts,
        bots,
        ...(groupsChanged ? { groups, collapsedGroups } : {})
      }
    })
  }

  let added = 0
  if (newRows.length > 0) {
    const latestGroups = useBotStore.getState().groups
    const inputs = newRows.map(({ row, hermesFace, hermesRuntime }) => {
      const matchedBotGroup = row.botGroup ? findMatchingSidebarGroup(latestGroups, row.botGroup) : undefined
      const rowGroupChoice = row.botGroup
        ? (matchedBotGroup
            ? { kind: 'existing' as const, groupId: matchedBotGroup.id }
            : { kind: 'new' as const, name: row.botGroup })
        : groupChoice
      return {
        platformId: 'hermes' as const,
        name: row.title,
        hermesFace,
        hermesRuntime,
        background: true,
        group: rowGroupChoice,
        accounts: [{ key: row.accountId, accountId: row.accountId, displayName: row.title, handle: row.profile }]
      }
    })
    const store = useBotStore.getState()
    if (typeof store.addBots === 'function') {
      added = store.addBots(inputs).length
    } else {
      for (const input of inputs) {
        store.addBot(input)
        added++
      }
    }
  }

  if (rows.length > 0 && (added > 0 || restoredAccountIds.length > 0 || all)) {
    const latest = useBotStore.getState()
    const selected = latest.selectedBotId
      ? latest.bots.find((b) => b.id === latest.selectedBotId)
      : undefined
    const selectedDisconnected = Boolean(
      selected?.hermesFace && latest.accounts[selected.activeAccountId]?.gatewaySignedOut === true
    )
    const needsSelection = hadNoVisibleSelection || !selected || selectedDisconnected
    if (needsSelection) {
      const rowAccountIds = new Set(rows.map((r) => r.accountId))
      const gatewayBots = latest.bots.filter(
        (b) =>
          b.platformId === 'hermes' &&
          b.accountIds.some((accId) => rowAccountIds.has(accId)) &&
          isVisibleHermesBot(b, latest.accounts)
      )
      const preferred =
        gatewayBots.find((b) => b.hermesFace?.profile === 'default') ?? gatewayBots[0]
      if (preferred && preferred.id !== latest.selectedBotId) {
        useBotStore.setState({ selectedBotId: preferred.id })
      }
    }
  }
  return { added, total: rows.length }
}

export async function pollBackgroundSidebarSessions({
  ids,
  lastRead,
  wake,
  queue = gatewayQueue(2),
  isDisposed
}: {
  ids: readonly string[]
  lastRead: Map<string, number>
  wake: boolean
  queue?: ReturnType<typeof gatewayQueue>
  isDisposed: () => boolean
}): Promise<void> {
  const initialState = useBotStore.getState()
  const now = Date.now()
  const dueBots: Bot[] = []
  for (const id of ids) {
    if (isDisposed()) return
    if (!initialState.selectedGroupChat && id === initialState.selectedBotId) continue
    const bot = initialState.bots.find((row) => row.id === id)
    if (!bot || bot.hermesProfileMissing) continue
    if (!canSendFromAccount(initialState.accounts[bot.activeAccountId])) continue
    const previous = lastRead.get(id) ?? -Infinity
    if (now - previous < (wake ? 5_000 : hermesHistoryPollInterval(bot.activeAccountId, true, now))) continue
    dueBots.push(bot)
  }
  if (!dueBots.length) return

  const byGroup = new Map<string, Bot[]>()
  for (const bot of dueBots) {
    const key = bot.hermesFace?.group || bot.activeAccountId
    const bucket = byGroup.get(key)
    if (bucket) bucket.push(bot)
    else byGroup.set(key, [bot])
  }

  const rpc = getBridge()?.hermes?.rpc
  await Promise.all([...byGroup].map(async ([groupKey, groupBots]) => {
    if (isDisposed()) return
    for (const bot of groupBots) lastRead.set(bot.id, now)

    const currentState = useBotStore.getState()
    const groupAllBots = currentState.bots.filter(
      (b) => isVisibleHermesBot(b, currentState.accounts) && (b.hermesFace?.group || b.activeAccountId) === groupKey
    )
    const representative =
      groupBots.find((b) => b.hermesFace?.profile === 'default' && canSendFromAccount(currentState.accounts[b.activeAccountId])) ??
      groupAllBots.find((b) => b.hermesFace?.profile === 'default' && canSendFromAccount(currentState.accounts[b.activeAccountId])) ??
      groupBots.find((b) => canSendFromAccount(currentState.accounts[b.activeAccountId])) ??
      groupBots[0]!
    const accountId = representative.activeAccountId

    let aggregatedApplied = false
    let followUpIds: string[] = []
    if (rpc) {
      const loginVersion = hermesLoginVersion(accountId)
      const canUpdatePreview = currentState.captureHermesSidebarRead?.()
      try {
        const read = queue.add(groupKey, async () => {
          if (isDisposed() || hermesLoginVersion(accountId) !== loginVersion ||
              !canSendFromAccount(useBotStore.getState().accounts[accountId])) return
          return withDeadline(rpc({
            accountId,
            op: 'getSidebarSessions',
            recentsProfile: 'all',
            recentsLimit: 50
          }), HERMES_PREVIEW_DEADLINE_MS)
        })
        queue.pump()
        const res = await read
        if (isDisposed() || hermesLoginVersion(accountId) !== loginVersion ||
            !canSendFromAccount(useBotStore.getState().accounts[accountId])) return
        const snapshot = res?.ok ? (res.data as HermesSidebarSessionsResult | undefined) : undefined
        if (snapshot && snapshot.supported === true) {
          const outcome = useBotStore.getState().applySidebarSessionsSnapshot?.(accountId, snapshot, canUpdatePreview)
          aggregatedApplied = true
          if (outcome) {
            const setIds = new Set([...outcome.unmatchedBotIds, ...outcome.advancedBotIds])
            followUpIds = groupBots.map(b => b.id).filter(id => setIds.has(id))
          }
        }
      } catch {
        // Ignore and fall back to per-bot preview refresh on legacy or unreachable gateways.
      }
    }

    const targets = aggregatedApplied
      ? groupBots.filter(b => followUpIds.includes(b.id))
      : groupBots
    if (!targets.length || isDisposed()) return

    for (let i = 0; i < targets.length && !isDisposed(); i += 2) {
      const reads = targets.slice(i, i + 2).map(entry => queue.add(groupKey, async () => {
        const latest = useBotStore.getState()
        const currentBot = latest.bots.find((row) => row.id === entry.id)
        if (isDisposed() || !currentBot || currentBot.hermesProfileMissing ||
            (!latest.selectedGroupChat && latest.selectedBotId === entry.id) ||
            currentBot.activeAccountId !== entry.activeAccountId || !canSendFromAccount(latest.accounts[entry.activeAccountId])) return
        await withDeadline(latest.refreshHermesChat(entry.id, true), HERMES_PREVIEW_DEADLINE_MS)
      }))
      queue.pump()
      await Promise.all(reads)
    }
  }))
}
