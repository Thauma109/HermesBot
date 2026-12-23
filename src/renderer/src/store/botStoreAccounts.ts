import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { ConnectionStatus } from '@adapters/types'
import { createId } from '@shared/id'
import { clearAccountDrafts, clearAllDrafts, clearBotDrafts } from '@/components/chat/composerDrafts'
import { createSeed } from '@/data/seed'
import { localizeText, t } from '@/lib/i18n'
import { apiAddressChange, changingApiAddress, isVisibleHermesBot, preserveSidebarLeader, sidebarBotOrder, sidebarLeader } from '@/lib/selectors'
import { gatewayGroupNameForSidebarGroup, syncBotGroupToGateway } from '@/services/hermesBotGroups'
import type { Bot, BotAccount } from '@/types'
import { materializeAccounts, nameOrPlatformDefault, uniqueGroupName } from './botNaming'
import type { BotStoreRuntime } from './botStoreRuntime'
import { clearHermesAuthExpired, invalidateHermesLogin, isHermesAuthExpired, markHermesAuthExpired } from './hermesLogin'
import { failUnsentHermesMessages } from './hermesSendScheduler'
import { useHermesApprovalNotices } from './hermesApprovalNotices'
import { useHermesClarifyRecords } from './hermesClarifyRecords'
import { useClarifySubmissions } from './hermesClarifySubmissions'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { useHermesSubagentProgress } from './hermesSubagentProgress'
import { useHermesGroupChats } from './hermesGroupChats'
import { usePrefsStore } from './prefsStore'
import { archiveInterrupted } from './interruptedTurns'
import { flushWorkspacePersistence } from './botStorePersistence'
import { safeParseKey } from './safeAuxStorage'
import {
  electronBridge,
  errorMessage,
  omitKey,
  type HermesBotState,
  type BotStoreGet,
  type BotStoreSet
} from './botStoreTypes'

// An API address reset may leave the session ID empty on both sides. Keep its
// editor generation through Bot spreads, but out of persisted JSON and IPC.
const sessionReset = Symbol('sessionReset')
export function botSessionResetVersion(bot: Bot & { [sessionReset]?: number }) {
  return bot[sessionReset] ?? 0
}

export function holdApiAddressChange(accountId: string, get: BotStoreGet, set: BotStoreSet) {
  const account = get().accounts[accountId]
  if (!account) return { current: () => !get().accounts[accountId], release: () => {} }
  if (apiAddressChange(account)) return
  const token = Symbol()
  const current = () => apiAddressChange(get().accounts[accountId]) === token
  set(state => ({ accounts: { ...state.accounts, [accountId]: { ...account, [changingApiAddress]: token } } }))
  return {
    current,
    release: () => {
      if (!current()) return
      set(state => ({ accounts: {
        ...state.accounts, [accountId]: { ...state.accounts[accountId]!, [changingApiAddress]: undefined }
      } }))
    }
  }
}

function withoutBotScopes<T>(entries: Record<string, T>, botId: string, accountId?: string) {
  // Drafts and conversation archives both key by Bot and account first.
  const owner = accountId === undefined ? [botId] : [botId, accountId]
  const prefix = JSON.stringify(owner).slice(0, -1) + ','
  return Object.fromEntries(Object.entries(entries).filter(([scope]) => !scope.startsWith(prefix)))
}

type AccountsSlice = Pick<
  HermesBotState,
  | 'toggleGroup'
  | 'addGroup'
  | 'renameGroup'
  | 'removeGroup'
  | 'moveBotToGroup'
  | 'togglePinBot'
  | 'reorderBot'
  | 'addBot'
  | 'addBots'
  | 'addAccountsToBot'
  | 'renameBot'
  | 'setBotAvatar'
  | 'setBotCharacter'
  | 'removeBot'
  | 'updateNotes'
  | 'addMemory'
  | 'removeMemory'
  | 'removeAccountFromBot'
  | 'setActiveAccount'
  | 'renameAccount'
  | 'signOutAccount'
  | 'removeAndClearAccount'
  | 'removeOrphanedAccount'
  | 'setAccountStatus'
  | 'completeAccountLogin'
  | 'syncGatewaySignedOutState'
  | 'removeGateway'
  | 'resetBotSessionState'
  | 'markAccountAuthExpired'
  | 'connectAccount'
  | 'disconnectAccount'
  | 'clearAllCredentials'
  | 'resetWorkspace'
>

export function createBotStoreAccountsSlice(
  set: BotStoreSet,
  get: BotStoreGet,
  rt: BotStoreRuntime
): AccountsSlice {
  const {
    patchBot,
    markSessionSelection,
    latestHermesHistoryRead,
    transcriptTransitions,
    accountConnections,
    withRemoval,
    getRemovingBot,
    setRemovingBot,
    accountCleanup,
    bumpWorkspaceGeneration,
    getCredentialCleanup,
    setCredentialCleanup,
    invalidateAccount,
    watchAccount,
    sendQueues,
    wakeQueue,
    hermesOutbox,
    hermesQueuedAt,
    cacheHermesTranscript,
    dropHermesSessionCache,
    accountOnlyInMissingProfiles,
    rememberFailures,
    clearedSession,
    clearAroundAndDescendantForAccount,
    patchAccount,
    cleanupAccount,
    resetRuntimeRegistries,
    cancelHermesSendsForAccount
  } = rt

  const applySyncedDesktopRevision = (accountId: string, desktopRevision: number) => {
    set((state) => {
      let changed = false
      const bots = state.bots.map((bot) => {
        if (bot.platformId !== 'hermes' || !bot.hermesFace || bot.activeAccountId !== accountId) return bot
        const prevRev = bot.hermesFace.appearanceRevisions
        if (prevRev && prevRev.desktop >= desktopRevision) return bot
        changed = true
        return {
          ...bot,
          hermesFace: {
            ...bot.hermesFace,
            appearanceRevisions: { head: prevRev?.head ?? 0, desktop: desktopRevision }
          }
        }
      })
      return changed ? { bots } : state
    })
  }

  const withOptimisticBotGroup = (bot: Bot, groupName: string | null): Bot => {
    if (bot.platformId !== 'hermes' || !bot.hermesFace) return bot
    const nextBotGroup = groupName ?? undefined
    if (bot.hermesFace.botGroup === nextBotGroup) return bot
    const { botGroup: _prev, ...restFace } = bot.hermesFace
    return {
      ...bot,
      hermesFace: nextBotGroup ? { ...restFace, botGroup: nextBotGroup } : restFace
    }
  }

  return {
    toggleGroup: (groupId) =>
      set((state) => ({
        collapsedGroups: { ...state.collapsedGroups, [groupId]: !state.collapsedGroups[groupId] }
      })),

    addGroup: (name) => {
      const id = createId('grp')
      set((state) => ({
        groups: [...state.groups, { id, name: uniqueGroupName(state.groups, name?.trim() || undefined) }],
        collapsedGroups: { ...state.collapsedGroups, [id]: false }
      }))
      return id
    },

    renameGroup: (groupId, name) => {
      const next = name.trim()
      if (!next) return
      const before = get()
      const existing = before.groups.find((g) => g.id === groupId)
      if (!existing || existing.name === next) return
      const updatedGroup = { ...existing, name: next }
      const gatewayGroupName = gatewayGroupNameForSidebarGroup(updatedGroup)
      const affectedBots = before.bots.filter(
        (b) => b.groupId === groupId && b.platformId === 'hermes' && Boolean(b.hermesFace) && !b.hermesProfileMissing
      )
      set((state) => ({
        groups: state.groups.map((g) => (g.id === groupId ? { ...g, name: next } : g)),
        bots: affectedBots.length
          ? state.bots.map((b) => (b.groupId === groupId ? withOptimisticBotGroup(b, gatewayGroupName) : b))
          : state.bots
      }))
      for (const bot of affectedBots) {
        syncBotGroupToGateway(bot, gatewayGroupName, applySyncedDesktopRevision)
      }
    },

    removeGroup: (groupId) => {
      const before = get()
      if (before.groups.length <= 1) return
      if (!before.groups.some((g) => g.id === groupId)) return
      const fallback = before.groups.find((g) => g.id !== groupId)
      if (!fallback) return
      const gatewayGroupName = gatewayGroupNameForSidebarGroup(fallback)
      const affectedBots = before.bots.filter(
        (b) => b.groupId === groupId && b.platformId === 'hermes' && Boolean(b.hermesFace) && !b.hermesProfileMissing
      )
      set((state) => {
        if (state.groups.length <= 1) return state
        if (!state.groups.some((g) => g.id === groupId)) return state
        const targetFallback = state.groups.find((g) => g.id !== groupId)
        if (!targetFallback) return state
        const { [groupId]: _collapsed, ...collapsedGroups } = state.collapsedGroups
        const nextGatewayName = gatewayGroupNameForSidebarGroup(targetFallback)
        return {
          groups: state.groups.filter((g) => g.id !== groupId),
          bots: state.bots.map((b) => (
            b.groupId === groupId
              ? withOptimisticBotGroup({ ...b, groupId: targetFallback.id }, nextGatewayName)
              : b
          )),
          collapsedGroups
        }
      })
      for (const bot of affectedBots) {
        syncBotGroupToGateway(bot, gatewayGroupName, applySyncedDesktopRevision)
      }
    },

    moveBotToGroup: (botId, groupId) => {
      const before = get()
      const targetGroup = before.groups.find((g) => g.id === groupId)
      const bot = before.bots.find((b) => b.id === botId)
      if (!targetGroup || !bot) return
      const gatewayGroupName = gatewayGroupNameForSidebarGroup(targetGroup)
      const groupChanged = bot.groupId !== groupId || (bot.hermesFace?.botGroup ?? null) !== gatewayGroupName
      set((state) => {
        if (!state.groups.some((g) => g.id === groupId)) return state
        return {
          bots: state.bots.map((b) => (
            b.id === botId
              ? withOptimisticBotGroup({ ...b, groupId }, gatewayGroupName)
              : b
          )),
          collapsedGroups: { ...state.collapsedGroups, [groupId]: false }
        }
      })
      if (groupChanged) {
        syncBotGroupToGateway(bot, gatewayGroupName, applySyncedDesktopRevision)
      }
    },

    togglePinBot: (botId) =>
      set(state => {
        if (!state.bots.some(bot => bot.id === botId && isVisibleHermesBot(bot, state.accounts))) return state
        const unpin = sidebarLeader(state.bots, state.accounts)?.id === botId
        return { bots: state.bots.map(bot => {
          if (bot.id === botId) return { ...bot, pinned: !unpin }
          return bot.platformId === 'hermes' && bot.pinned ? { ...bot, pinned: undefined } : bot
        }) }
      }),

    reorderBot: (botId, groupId, beforeId) => {
      if (botId === beforeId) return
      const before = get()
      const bot = before.bots.find((b) => b.id === botId)
      const targetGroup = before.groups.find((g) => g.id === groupId)
      if (!bot || !targetGroup) return
      const gatewayGroupName = gatewayGroupNameForSidebarGroup(targetGroup)
      const groupChanged = bot.groupId !== groupId
      set((state) => {
        if (botId === beforeId) return state
        const currentBot = state.bots.find((b) => b.id === botId)
        if (!currentBot || !state.groups.some((g) => g.id === groupId)) return state
        const rest = state.bots.filter((b) => b.id !== botId)
        const moved = groupChanged
          ? withOptimisticBotGroup({ ...currentBot, groupId }, gatewayGroupName)
          : { ...currentBot, groupId }
        let at = beforeId ? rest.findIndex((b) => b.id === beforeId) : -1
        if (at < 0) {
          const lastInGroup = rest.map((b) => b.groupId).lastIndexOf(groupId)
          at = lastInGroup < 0 ? rest.length : lastInGroup + 1
        }
        rest.splice(at, 0, moved)
        const bots = preserveSidebarLeader(rest, sidebarLeader(state.bots, state.accounts), state.accounts)
        return state.collapsedGroups[groupId]
          ? { bots, collapsedGroups: { ...state.collapsedGroups, [groupId]: false } }
          : { bots }
      })
      if (groupChanged) {
        syncBotGroupToGateway(bot, gatewayGroupName, applySyncedDesktopRevision)
      }
    },

    addBots: (inputs) => {
      if (inputs.length === 0) return []
      const state = get()
      let groups = state.groups
      let accountsPool = state.accounts
      const allCreated: Record<string, BotAccount> = {}
      const createdBots: Bot[] = []
      const connectIds: string[] = []
      let foregroundSelected: string | undefined
      const defaultSelectedGroup = state.bots.find((b) => b.id === state.selectedBotId)?.groupId

      for (const input of inputs) {
        const { ids, created } = materializeAccounts(input.platformId, input.accounts, accountsPool)
        if (ids.some(id => accountCleanup.has(id))) throw new Error(t('账号正在清理，请稍后再试。'))
        if (ids.length === 0) throw new Error('A bot needs at least one account.')
        Object.assign(allCreated, created)
        if (Object.keys(created).length > 0) accountsPool = { ...accountsPool, ...created }

        let groupId: string
        const choice = input.group
        if (choice?.kind === 'existing' && groups.some((g) => g.id === choice.groupId)) {
          groupId = choice.groupId
        } else if (choice?.kind === 'new' && choice.name.trim()) {
          const name = choice.name.trim()
          const gatewayGroup = choice.hermesGatewayGroup
          const match = gatewayGroup
            ? groups.find((g) => g.hermesGatewayGroup === gatewayGroup)
            : groups.find((g) => g.name.toLowerCase() === name.toLowerCase())
          groupId = match?.id ?? createId('grp')
          if (!match) {
            groups = [
              ...groups,
              {
                id: groupId,
                name: gatewayGroup ? uniqueGroupName(groups, name) : name,
                ...(gatewayGroup ? { hermesGatewayGroup: gatewayGroup } : {})
              }
            ]
          }
        } else {
          groupId = defaultSelectedGroup ?? groups[0]?.id ?? 'g-work'
          if (!groups.some((g) => g.id === groupId)) groups = [...groups, { id: groupId, name: 'Workspace' }]
        }

        const bot: Bot = {
          id: input.id ?? createId('bot'),
          name: nameOrPlatformDefault(input.name, input.platformId),
          emoji: input.emoji ?? '🤖',
          avatar: input.avatar,
          ...(input.hermesRuntime ? { hermesRuntime: input.hermesRuntime } : {}),
          ...(input.hermesFace ? { hermesFace: input.hermesFace } : {}),
          avatarShape: input.avatarShape ?? (input.hermesFace ? 'blob' : undefined),
          ...(input.avatarColor ? { avatarColor: input.avatarColor } : {}),
          ...(input.avatarEyeColor ? { avatarEyeColor: input.avatarEyeColor } : {}),
          description: input.description?.trim() ?? '',
          platformId: input.platformId,
          groupId,
          accountIds: ids,
          activeAccountId: ids[0]!,
          memory: [],
          notes: input.notes?.trim() ?? '',
          createdAt: Date.now(),
          unread: 0
        }
        createdBots.push(bot)
        if (!input.background) foregroundSelected = bot.id
        // The profile sync completion queues Dashboard imports alongside startup
        // probes after visibility and the current login have been checked.
        if (!(input.background && input.hermesFace)) {
          for (const id of ids) {
            if (accountsPool[id]?.status === 'offline' && !connectIds.includes(id)) connectIds.push(id)
          }
        }
      }

      set((s) => {
        const nextCollapsed = { ...s.collapsedGroups }
        const addedMessages: Record<string, []> = {}
        for (const bot of createdBots) {
          nextCollapsed[bot.groupId] = false
          addedMessages[bot.id] = []
        }
        const nextSelectedId = foregroundSelected ?? (s.selectedBotId ?? createdBots[0]!.id)
        return {
          groups,
          bots: [...s.bots, ...createdBots],
          accounts: { ...s.accounts, ...allCreated },
          messages: { ...s.messages, ...addedMessages },
          selectedBotId: nextSelectedId,
          collapsedGroups: nextCollapsed,
          addBotOpen: foregroundSelected ? false : s.addBotOpen
        }
      })

      const accounts = get().accounts
      for (const id of connectIds) if (accounts[id]?.status === 'offline') void get().connectAccount(id, 'auto')
      return createdBots.map(bot => bot.id)
    },

    addBot: (input) => get().addBots([input])[0]!,

    addAccountsToBot: (botId, drafts) => {
      const state = get()
      const bot = state.bots.find((b) => b.id === botId)
      if (!bot) return
      const { ids, created } = materializeAccounts(bot.platformId, drafts, state.accounts)
      const newIds = ids.filter((id) => !bot.accountIds.includes(id))
      if (newIds.length === 0) return
      if (getRemovingBot() === botId || newIds.some(id => accountCleanup.has(id))) throw new Error(t('账号正在清理，请稍后再试。'))

      set((s) => ({
        accounts: { ...s.accounts, ...created },
        bots: s.bots.map((b) => (b.id === botId ? { ...b, accountIds: [...b.accountIds, ...newIds] } : b))
      }))

      const accounts = get().accounts
      for (const id of newIds) if (accounts[id]?.status === 'offline') void get().connectAccount(id, 'auto')
    },

    renameBot: (botId, name) => {
      const trimmed = name.trim()
      if (trimmed) patchBot(botId, () => ({ name: trimmed }))
    },

    setBotAvatar: (botId, avatar) => patchBot(botId, () => ({ avatar })),

    setBotCharacter: (botId, character) =>
      patchBot(botId, (b) => ({
        avatarShape: character.shape ?? b.avatarShape,
        avatarColor: character.color === null ? undefined : character.color ?? b.avatarColor,
        avatarEyeColor: character.eyes === null ? undefined : character.eyes ?? b.avatarEyeColor
      })),

    removeBot: (botId) => withRemoval(async () => {
      const state = get()
      const bot = state.bots.find((b) => b.id === botId)
      if (!bot) return
      const orphaned = bot.accountIds.filter(id => !state.bots.some(other => other.id !== botId && other.accountIds.includes(id)))
      setRemovingBot(botId)
      try {
        // Keep the Bot, messages and drafts available until every credential cleanup settles.
        const results = await Promise.allSettled(orphaned.map(id => {
          invalidateAccount(id)
          return state.accounts[id] ? cleanupAccount(state.accounts[id]!) : undefined
        }))
        const failure = results.find(result => result.status === 'rejected')
        if (failure) throw failure.reason
      } finally {
        setRemovingBot(undefined)
      }
      const unreferenced = orphaned.filter(id => !get().bots.some(other => other.id !== botId && other.accountIds.includes(id)))
      markSessionSelection(botId)
      latestHermesHistoryRead.delete(botId)
      transcriptTransitions.delete(botId)
      for (const account of bot.accountIds) dropHermesSessionCache(account, undefined, botId)
      clearBotDrafts(botId)
      useHermesSessionActivity.getState().clearBots([botId])
      useHermesClarifyRecords.getState().clearBot(botId)
      usePrefsStore.getState().clearBotHiddenMessages(botId)
      for (const accountId of unreferenced) {
        useHermesSubagentProgress.getState().clear(accountId)
        useHermesClarifyRecords.getState().clearAccount(accountId)
        useHermesSessionActivity.getState().clearAccount(accountId, [botId])
      }
      if (unreferenced.length > 0) {
        usePrefsStore.getState().clearAccountPrefs(unreferenced)
      }
      const afterCleanup = get()
      const ordered = afterCleanup.groups.flatMap((g) =>
        afterCleanup.bots.filter((b) => b.groupId === g.id && (b.id === botId || isVisibleHermesBot(b, afterCleanup.accounts)))
      )
      const index = ordered.findIndex((b) => b.id === botId)
      const neighbour =
        (index >= 0 ? ordered[index + 1] ?? ordered[index - 1] : undefined) ??
        ordered.find((b) => b.id !== botId)
      set((s) => {
        const { [botId]: _messages, ...messages } = s.messages
        const turn = clearedSession(s, bot)
        const { [botId]: _sessionError, ...hermesSessionErrors } = s.hermesSessionErrors
        const replyEntries = Object.entries(s.hermesReplies)
        const remainingReplies = replyEntries.filter(([key]) => safeParseKey(key)?.[0] !== botId)
        const hermesReplies = remainingReplies.length === replyEntries.length
          ? s.hermesReplies : Object.fromEntries(remainingReplies)
        const clearActiveDocument = Boolean(s.activeDocument && unreferenced.includes(s.activeDocument.accountId))
        return {
          ...turn,
          ...(clearActiveDocument ? { activeDocument: null } : {}),
          bots: s.bots.filter((b) => b.id !== botId),
          replyingTo: withoutBotScopes(s.replyingTo, botId),
          inactiveInterrupted: Object.fromEntries(Object.entries(s.inactiveInterrupted).filter(([, rows]) => rows[0]?.botId !== botId)),
          inactiveFailedMessages: Object.fromEntries(Object.entries(s.inactiveFailedMessages)
            .filter(([, rows]) => rows[0]?.botId !== botId)),
          messages,
          hermesReplies,
          hermesSessionViews: omitKey(s.hermesSessionViews, botId),
          accounts: unreferenced.reduce(omitKey<BotAccount>, turn.accounts),
          activity: unreferenced.reduce(omitKey, turn.activity),
          hermesSessionErrors,
          selectedBotId: s.selectedBotId === botId ? (neighbour?.id ?? null) : s.selectedBotId
        }
      })
      flushWorkspacePersistence()
    }),

    updateNotes: (botId, notes) => patchBot(botId, () => ({ notes })),

    addMemory: (botId, text) => {
      const trimmed = text.trim()
      if (!trimmed) return
      patchBot(botId, (bot) => ({
        memory: [...bot.memory, { id: createId('mem'), text: trimmed, createdAt: Date.now() }]
      }))
    },

    removeMemory: (botId, memoryId) =>
      patchBot(botId, (bot) => ({ memory: bot.memory.filter((m) => m.id !== memoryId) })),

    removeAccountFromBot: (botId, accountId, options) => {
      const bot = get().bots.find((b) => b.id === botId)
      if (!bot || bot.accountIds.length <= 1 || !bot.accountIds.includes(accountId)) return
      if (bot.activeAccountId === accountId) {
        const replacement = bot.accountIds.find((id) => id !== accountId)!
        get().setActiveAccount(botId, replacement, options)
      }
      dropHermesSessionCache(accountId, undefined, botId)
      clearBotDrafts(botId, accountId)
      set(state => ({
        bots: state.bots.map(entry => entry.id === botId
          ? { ...entry, accountIds: entry.accountIds.filter(id => id !== accountId) } : entry),
        replyingTo: withoutBotScopes(state.replyingTo, botId, accountId),
        hermesReplies: withoutBotScopes(state.hermesReplies, botId, accountId),
        inactiveInterrupted: Object.fromEntries(Object.entries(state.inactiveInterrupted)
          .filter(([, rows]) => rows[0]?.botId !== botId || rows[0]?.accountId !== accountId)),
        inactiveFailedMessages: Object.fromEntries(Object.entries(state.inactiveFailedMessages)
          .filter(([, rows]) => rows[0]?.botId !== botId || rows[0]?.accountId !== accountId))
      }))
    },

    setActiveAccount: (botId, accountId, options) => {
      let switchedFrom: string | undefined
      set((state) => {
        const bot = state.bots.find((b) => b.id === botId && b.accountIds.includes(accountId))
        if (!bot) return state
        const changed = bot.activeAccountId !== accountId
        if (changed) {
          switchedFrom = bot.activeAccountId
          cacheHermesTranscript(bot, state.messages[botId] ?? [])
          markSessionSelection(botId)
          transcriptTransitions.delete(botId)
        }
        const turn = changed ? clearedSession(state, bot) : undefined
        const accounts = turn?.accounts ?? state.accounts
        const account = accounts[accountId]
        return {
          ...turn,
          ...(changed ? { inactiveInterrupted: archiveInterrupted(state.inactiveInterrupted, bot, state.messages[bot.id] ?? []),
            inactiveFailedMessages: rememberFailures(state, bot), bots: state.bots.map((b) => b.id === botId
            ? { ...b, activeAccountId: accountId, activeSessionId: undefined, hermesSessionKey: undefined, hermesPreview: undefined }
            : b), messages: { ...state.messages, [botId]: [] }, hermesSessionViews: omitKey(state.hermesSessionViews, botId) } : {}),
          accounts: !options?.passive && account?.unread ? { ...accounts, [accountId]: { ...account, unread: 0 } } : accounts
        }
      })
      if (switchedFrom) cancelHermesSendsForAccount(botId, switchedFrom)
      const acc = get().accounts[accountId]
      if (!options?.passive && acc?.status === 'offline') {
        void get().connectAccount(accountId, 'auto')
      }
    },

    renameAccount: (accountId, displayName) => {
      const trimmed = displayName.trim()
      if (!trimmed) return
      patchAccount(accountId, { displayName: trimmed, label: trimmed })
    },

    signOutAccount: async (accountId) => {
      const account = get().accounts[accountId]
      if (!account) return
      invalidateAccount(accountId)
      await cleanupAccount(account)
    },

    removeAndClearAccount: (botId, accountId) => withRemoval(async () => {
      const state = get()
      const bot = state.bots.find(item => item.id === botId)
      if (!bot || !bot.accountIds.includes(accountId) || bot.accountIds.length <= 1) return
      const shared = state.bots.some(item => item.id !== botId && item.accountIds.includes(accountId))
      if (!shared && state.accounts[accountId]) {
        invalidateAccount(accountId)
        await cleanupAccount(state.accounts[accountId]!)
      }
      get().removeAccountFromBot(botId, accountId)
      if (!get().bots.some(item => item.accountIds.includes(accountId))) {
        set(s => ({ accounts: omitKey(s.accounts, accountId), activity: omitKey(s.activity, accountId) }))
        flushWorkspacePersistence()
      }
    }),

    removeOrphanedAccount: (accountId) => withRemoval(async () => {
      const account = get().accounts[accountId]
      if (!account || get().bots.some((b) => b.accountIds.includes(accountId))) return
      invalidateAccount(accountId)
      await cleanupAccount(account)
      if (get().bots.some(b => b.accountIds.includes(accountId))) return
      set((state) => ({ accounts: omitKey(state.accounts, accountId), activity: omitKey(state.activity, accountId) }))
      flushWorkspacePersistence()
    }),

    setAccountStatus: (accountId, status, detail) => {
      const gate = get().accounts[accountId]?.connectionGate
      if (gate === 'manual' || ((gate || isHermesAuthExpired(accountId)) && status !== 'offline' && status !== 'error')) return
      patchAccount(accountId, { status, statusDetail: detail ? localizeText(detail) : detail })
      if (status === 'offline' || status === 'error') clearAroundAndDescendantForAccount(accountId)
    },

    completeAccountLogin: (accountId, signedIn, reason, recovery) => {
      const clearPending = !accountConnections.has(accountId) && !accountCleanup.has(accountId) ? { pending: false } : {}
      if (signedIn) {
        clearHermesAuthExpired([accountId])
        const existing = get().accounts[accountId]
        if (recovery && existing?.connectionGate === 'manual') return
        const keepStatus = recovery && (existing?.status === 'busy' || existing?.status === 'attention')
          ? existing.status
          : 'online'
        patchAccount(accountId, {
          status: keepStatus,
          statusDetail: keepStatus === 'attention' ? existing?.statusDetail : undefined,
          connectionGate: undefined,
          gatewaySignedOut: undefined,
          ...clearPending
        })
      } else {
        invalidateAccount(accountId)
        for (const b of get().bots) {
          if (b.activeAccountId === accountId || b.accountIds.includes(accountId)) {
            cancelHermesSendsForAccount(b.id, accountId)
          }
        }
        useHermesApprovalNotices.getState().clear(accountId)
        clearAroundAndDescendantForAccount(accountId)
        if (reason === 'disconnect' || reason === 'switch-user') {
          patchAccount(accountId, { status: 'offline', statusDetail: undefined, connectionGate: 'manual', gatewaySignedOut: true, ...clearPending })
        } else {
          patchAccount(accountId, { status: 'offline', statusDetail: undefined, ...clearPending })
        }
        set(s => {
          const selected = s.selectedBotId ? s.bots.find((b) => b.id === s.selectedBotId) : undefined
          const nextSelected = selected && !isVisibleHermesBot(selected, s.accounts)
            ? (sidebarBotOrder(s)[0]?.id ?? null)
            : s.selectedBotId
          const clearDoc = s.activeDocument?.accountId === accountId
          if (nextSelected === s.selectedBotId && !clearDoc) return s
          return {
            ...(nextSelected !== s.selectedBotId ? { selectedBotId: nextSelected } : {}),
            ...(clearDoc ? { activeDocument: null } : {})
          }
        })
      }
    },

    syncGatewaySignedOutState: (accountsList) => {
      const signedOutDashboardIds = new Set(
        accountsList
          .filter((row) => row.authMode === 'dashboard' && !row.signedIn)
          .map((row) => row.accountId)
      )
      const signedInDashboardIds = new Set(
        accountsList
          .filter((row) => row.authMode === 'dashboard' && row.signedIn)
          .map((row) => row.accountId)
      )
      if (signedOutDashboardIds.size === 0 && signedInDashboardIds.size === 0) return
      set((state) => {
        let changed = false
        const nextAccounts = { ...state.accounts }
        for (const accountId of signedOutDashboardIds) {
          const existing = nextAccounts[accountId]
          if (!existing) continue
          if (existing.status !== 'offline' || existing.connectionGate !== 'manual' || !existing.gatewaySignedOut || existing.statusDetail !== undefined) {
            nextAccounts[accountId] = {
              ...existing,
              status: 'offline',
              statusDetail: undefined,
              connectionGate: 'manual',
              gatewaySignedOut: true
            }
            changed = true
          }
        }
        for (const accountId of signedInDashboardIds) {
          const existing = nextAccounts[accountId]
          if (!existing?.gatewaySignedOut) continue
          nextAccounts[accountId] = {
            ...existing,
            gatewaySignedOut: undefined,
            ...(existing.connectionGate === 'manual' ? { connectionGate: undefined } : {})
          }
          changed = true
        }
        if (!changed) return state
        const selected = state.selectedBotId ? state.bots.find((b) => b.id === state.selectedBotId) : undefined
        const nextSelectedId =
          selected && !isVisibleHermesBot(selected, nextAccounts)
            ? (sidebarBotOrder({ ...state, accounts: nextAccounts })[0]?.id ?? null)
            : state.selectedBotId
        return {
          accounts: nextAccounts,
          ...(nextSelectedId !== state.selectedBotId ? { selectedBotId: nextSelectedId } : {})
        }
      })
    },

    removeGateway: (accountIds) => {
      const idSet = new Set(accountIds.filter(Boolean))
      if (idSet.size === 0) return
      const snapshot = get()
      const targetBots = snapshot.bots.filter(
        (b) => b.platformId === 'hermes' && b.accountIds.every((id) => idSet.has(id))
      )
      const targetBotIds = new Set(targetBots.map((b) => b.id))
      const botsByAccount = new Map<string, string[]>()
      for (const b of snapshot.bots) {
        for (const accId of b.accountIds) {
          if (!idSet.has(accId)) continue
          // Recovery emits one confirmed account at a time. A surviving Bot must no
          // longer reference the deleted account, even if more events follow later.
          if (b.platformId === 'hermes' && !targetBotIds.has(b.id)) {
            snapshot.removeAccountFromBot(b.id, accId, { passive: true })
          }
          const list = botsByAccount.get(accId)
          if (list) list.push(b.id)
          else botsByAccount.set(accId, [b.id])
        }
      }
      for (const accountId of idSet) {
        invalidateAccount(accountId)
        for (const botId of botsByAccount.get(accountId) ?? []) {
          cancelHermesSendsForAccount(botId, accountId)
        }
        dropHermesSessionCache(accountId)
        clearAccountDrafts(accountId)
        useHermesSubagentProgress.getState().clear(accountId)
        useHermesClarifyRecords.getState().clearAccount(accountId)
        useHermesSessionActivity.getState().clearAccount(accountId, botsByAccount.get(accountId))
      }
      useHermesApprovalNotices.getState().invalidateAccounts(idSet)
      usePrefsStore.getState().clearAccountPrefs([...idSet])
      invalidateHermesLogin([...idSet])
      for (const bot of targetBots) {
        markSessionSelection(bot.id)
        latestHermesHistoryRead.delete(bot.id)
        transcriptTransitions.delete(bot.id)
        clearBotDrafts(bot.id)
      }
      set((s) => {
        const remainingBots = s.bots.filter((b) => !targetBotIds.has(b.id))
        const dropAccounts = [...idSet].filter(
          (id) => !remainingBots.some((b) => b.accountIds.includes(id))
        )
        let currentState: HermesBotState = s
        let typing = s.typing
        let activity = s.activity
        let accounts = s.accounts
        let forceStopOffers = s.forceStopOffers
        let forceStopPending = s.forceStopPending
        let hermesQueueHeld = s.hermesQueueHeld
        let chatActionErrors = s.chatActionErrors
        let chatActionNotices = s.chatActionNotices
        let hermesAroundViews = s.hermesAroundViews
        let hermesLatestDescendants = s.hermesLatestDescendants
        let activeDocument = s.activeDocument
        let messages = { ...s.messages }
        let hermesSessionViews = s.hermesSessionViews
        let hermesSessionErrors = s.hermesSessionErrors
        let replyingTo = s.replyingTo

        for (const bot of targetBots) {
          const turn = clearedSession(
            {
              ...currentState,
              typing,
              activity,
              accounts,
              forceStopOffers,
              forceStopPending,
              hermesQueueHeld,
              chatActionErrors,
              chatActionNotices,
              hermesAroundViews,
              hermesLatestDescendants,
              activeDocument
            },
            bot
          )
          typing = turn.typing
          activity = turn.activity
          accounts = turn.accounts
          forceStopOffers = turn.forceStopOffers
          forceStopPending = turn.forceStopPending
          hermesQueueHeld = turn.hermesQueueHeld
          chatActionErrors = turn.chatActionErrors
          chatActionNotices = turn.chatActionNotices
          if ('hermesAroundViews' in turn) hermesAroundViews = turn.hermesAroundViews
          if ('hermesLatestDescendants' in turn) hermesLatestDescendants = turn.hermesLatestDescendants
          if ('activeDocument' in turn) activeDocument = turn.activeDocument ?? null
          delete messages[bot.id]
          hermesSessionViews = omitKey(hermesSessionViews, bot.id)
          hermesSessionErrors = omitKey(hermesSessionErrors, bot.id)
          replyingTo = withoutBotScopes(replyingTo, bot.id)
        }
        if (activeDocument && idSet.has(activeDocument.accountId)) {
          activeDocument = null
        }

        const nextAccounts = dropAccounts.reduce(omitKey<BotAccount>, accounts)
        const nextActivity = dropAccounts.reduce(omitKey, activity)
        const replyEntries = Object.entries(s.hermesReplies)
        const remainingReplies = replyEntries.filter(([key]) => {
          const parsed = safeParseKey(key)
          return !(parsed?.[0] && targetBotIds.has(parsed[0])) && !(parsed?.[1] && idSet.has(parsed[1]))
        })
        const hermesReplies =
          remainingReplies.length === replyEntries.length
            ? s.hermesReplies
            : Object.fromEntries(remainingReplies)

        const inactiveInterrupted = Object.fromEntries(
          Object.entries(s.inactiveInterrupted).filter(
            ([, rows]) => !(rows[0]?.botId && targetBotIds.has(rows[0].botId)) && !(rows[0]?.accountId && idSet.has(rows[0].accountId))
          )
        )
        const inactiveFailedMessages = Object.fromEntries(
          Object.entries(s.inactiveFailedMessages).filter(
            ([, rows]) => !(rows[0]?.botId && targetBotIds.has(rows[0].botId)) && !(rows[0]?.accountId && idSet.has(rows[0].accountId))
          )
        )

        let nextGroups = s.groups
        let nextCollapsed = s.collapsedGroups
        for (const group of s.groups) {
          if (!group.hermesGatewayGroup) continue
          if (nextGroups.length <= 1) break
          if (!remainingBots.some((b) => b.groupId === group.id)) {
            nextGroups = nextGroups.filter((g) => g.id !== group.id)
            nextCollapsed = omitKey(nextCollapsed, group.id)
          }
        }

        const selectedBot = s.selectedBotId
          ? remainingBots.find((b) => b.id === s.selectedBotId)
          : undefined
        const nextSelectedId =
          selectedBot && isVisibleHermesBot(selectedBot, nextAccounts)
            ? selectedBot.id
            : (sidebarBotOrder({
                bots: remainingBots,
                groups: nextGroups,
                collapsedGroups: nextCollapsed,
                accounts: nextAccounts
              })[0]?.id ?? null)

        return {
          groups: nextGroups,
          collapsedGroups: nextCollapsed,
          bots: remainingBots,
          accounts: nextAccounts,
          activity: nextActivity,
          typing,
          forceStopOffers,
          forceStopPending,
          hermesQueueHeld,
          chatActionErrors,
          chatActionNotices,
          ...(hermesAroundViews !== s.hermesAroundViews ? { hermesAroundViews } : {}),
          ...(hermesLatestDescendants !== s.hermesLatestDescendants ? { hermesLatestDescendants } : {}),
          ...(activeDocument !== s.activeDocument ? { activeDocument } : {}),
          messages,
          hermesReplies,
          hermesSessionViews,
          hermesSessionErrors,
          inactiveInterrupted,
          inactiveFailedMessages,
          replyingTo,
          selectedBotId: nextSelectedId
        }
      })
      flushWorkspacePersistence()
    },

    resetBotSessionState: (botId, accountId) => {
      const bot = get().bots.find((b) => b.id === botId)
      if (!bot || (accountId && !bot.accountIds.includes(accountId))) return
      const active = !accountId || accountId === bot.activeAccountId
      const targetAccountIds = accountId ? [accountId] : bot.accountIds
      if (active) {
        markSessionSelection(botId)
        latestHermesHistoryRead.delete(botId)
        transcriptTransitions.delete(botId)
      }
      for (const id of targetAccountIds) {
        cancelHermesSendsForAccount(botId, id)
        for (const [messageId, send] of [...hermesOutbox]) {
          if (send.bot.id === botId && send.bot.activeAccountId === id) {
            send.cancelled = true
            send.cancelWait?.()
            send.cancelWait = undefined
            hermesQueuedAt.delete(messageId)
            hermesOutbox.delete(messageId)
          }
        }
        dropHermesSessionCache(id, undefined, botId)
      }
      clearBotDrafts(botId, accountId)
      if (targetAccountIds.length > 0) {
        usePrefsStore.getState().clearAccountPrefs(targetAccountIds)
        useClarifySubmissions.getState().clear(new Set(targetAccountIds))
        for (const id of targetAccountIds) {
          useHermesSessionActivity.getState().clearAccount(id, active && id === bot.activeAccountId ? [botId] : [])
          useHermesClarifyRecords.getState().clearAccount(id)
          useHermesSubagentProgress.getState().clear(id)
          useHermesApprovalNotices.getState().clear(id)
        }
      }
      set((s) => ({
        inactiveInterrupted: withoutBotScopes(s.inactiveInterrupted, botId, accountId),
        inactiveFailedMessages: withoutBotScopes(s.inactiveFailedMessages, botId, accountId),
        hermesReplies: withoutBotScopes(s.hermesReplies, botId, accountId),
        replyingTo: withoutBotScopes(s.replyingTo, botId, accountId),
        ...(active ? {
          ...clearedSession(s, bot),
          bots: s.bots.map((b) => b.id === botId ? {
            ...b, [sessionReset]: botSessionResetVersion(b) + 1,
            activeSessionId: undefined, hermesSessionKey: undefined, hermesPreview: undefined
          } : b),
          messages: { ...s.messages, [botId]: [] },
          hermesSessionViews: omitKey(s.hermesSessionViews, botId),
          hermesSessionErrors: omitKey(s.hermesSessionErrors, botId)
        } : {})
      }))
      flushWorkspacePersistence()
    },

    markAccountAuthExpired: (accountIds, detail) => {
      markHermesAuthExpired(accountIds)
      for (const accountId of accountIds) {
        if (get().accounts[accountId]?.connectionGate === 'manual') continue
        patchAccount(accountId, { status: 'error', statusDetail: detail ? localizeText(detail) : detail })
        failUnsentHermesMessages(rt, accountId)
        clearAroundAndDescendantForAccount(accountId)
        useHermesApprovalNotices.getState().clear(accountId)
        useClarifySubmissions.getState().clear(new Set([accountId]))
      }
    },

    connectAccount: async (accountId, source = 'user', acceptResult) => {
      const account = get().accounts[accountId]
      const adapter = account?.platformId === 'hermes' ? hermesAdapter : undefined
      if (!account || !adapter || account.pending || accountOnlyInMissingProfiles(accountId) ||
          (source === 'auto' && account.connectionGate === 'manual') || getCredentialCleanup() ||
          accountCleanup.has(accountId) || accountConnections.has(accountId)) return
      const accountIsCurrent = watchAccount(accountId)
      const manual = source === 'user'
      const recovering = manual && isHermesAuthExpired(accountId)
      const isCurrent = () => accountIsCurrent() && (recovering || !isHermesAuthExpired(accountId)) &&
        !accountOnlyInMissingProfiles(accountId) && (!acceptResult || acceptResult())
      const connection: { transport?: Promise<ConnectionStatus> } = {}
      accountConnections.set(accountId, connection)
      patchAccount(accountId, { pending: true, ...(account.connectionGate === 'manual' ? { connectionGate: 'unverified' } : {}) })
      try {
        if (!isCurrent()) return
        // The adapter emits status before its promise settles. Guard that write too.
        // A manual reconnect must prove that a new chat connection can open.
        connection.transport = adapter.connect(accountId, isCurrent, manual || undefined)
        const status = await connection.transport
        if (!isCurrent()) return
        const isLive = status === 'online' || status === 'busy' || status === 'attention'
        if (isLive) clearHermesAuthExpired([accountId])
        const liveGate = get().accounts[accountId]?.connectionGate
        patchAccount(accountId, {
          status,
          ...(isLive && liveGate ? { connectionGate: undefined } : {}),
          ...(isLive ? { gatewaySignedOut: undefined } : {}),
          statusDetail: isLive ? undefined : get().accounts[accountId]?.statusDetail
        })
      } catch (error) {
        if (isCurrent()) {
          patchAccount(accountId, { status: 'error', statusDetail: errorMessage(error) })
          clearAroundAndDescendantForAccount(accountId)
        }
      } finally {
        if (accountConnections.get(accountId) === connection) {
          accountConnections.delete(accountId)
          if (!accountCleanup.has(accountId)) patchAccount(accountId, { pending: false })
        }
      }
    },

    disconnectAccount: async (accountId) => {
      const account = get().accounts[accountId]
      const adapter = account?.platformId === 'hermes' ? hermesAdapter : undefined
      if (!account || !adapter || accountCleanup.has(accountId)) return
      if (account.pending && !accountConnections.has(accountId)) return
      if (accountConnections.has(accountId)) {
        accountConnections.delete(accountId)
        invalidateAccount(accountId)
      }
      const current = watchAccount(accountId)
      patchAccount(accountId, { pending: true, connectionGate: 'manual' })
      try {
        await adapter.disconnect(accountId, current)
        if (current()) {
          patchAccount(accountId, { status: 'offline', statusDetail: undefined, connectionGate: 'manual', pending: false })
          clearAroundAndDescendantForAccount(accountId)
          for (const b of get().bots) {
            if (b.activeAccountId === accountId || b.accountIds.includes(accountId)) {
              cancelHermesSendsForAccount(b.id, accountId)
            }
          }
          invalidateHermesLogin([accountId])
        }
      } catch (error) {
        if (current()) {
          patchAccount(accountId, {
            connectionGate: account.connectionGate,
            pending: false,
            statusDetail: errorMessage(error)
          })
          const queue = sendQueues.get(accountId)
          if (queue) wakeQueue(queue)
        }
      } finally {
        if (current() && !accountConnections.has(accountId) && !accountCleanup.has(accountId)) {
          patchAccount(accountId, { pending: false })
        }
      }
    },

    clearAllCredentials: () => {
      const existing = getCredentialCleanup()
      if (existing) return existing
      const bridge = electronBridge()
      const allAccounts = Object.values(get().accounts)
      bumpWorkspaceGeneration()
      const work = Promise.resolve().then(async () => {
        await Promise.all(allAccounts.map((acc) => get().signOutAccount(acc.id)))
        await bridge?.hermes?.clearAuth?.('*').catch(() => undefined)
      }).finally(() => {
        setCredentialCleanup(undefined)
        flushWorkspacePersistence()
      })
      setCredentialCleanup(work)
      return work
    },

    resetWorkspace: async () => {
      await get().clearAllCredentials()
      const fresh = createSeed()
      resetRuntimeRegistries()
      invalidateHermesLogin(['*'])
      useHermesSessionActivity.getState().reset()
      useHermesSubagentProgress.getState().reset()
      useHermesGroupChats.getState().reset()
      useHermesApprovalNotices.getState().invalidateAccounts()
      useHermesClarifyRecords.getState().clearAll()
      clearAllDrafts()
      usePrefsStore.getState().clearAccountPrefs(['*'])
      set({
        groups: fresh.groups,
        bots: fresh.bots,
        accounts: fresh.accounts,
        messages: fresh.messages,
        inactiveFailedMessages: {},
        inactiveInterrupted: {},
        hermesReplies: {},
        hermesSessionViews: {},
        hermesHistoryOffsets: {},
        hermesHistoryBackfilled: {},
        hermesAroundViews: {},
        hermesLatestDescendants: {},
        typing: {},
        stopping: {},
        rewindInFlight: new Map(),
        activeDocument: null,
        activity: {},
        hermesSessionErrors: {},
        creatingHermesSessions: {},
        deletedHermesSessions: new Map(),
        chatActionErrors: {},
        chatActionNotices: {},
        forceStopOffers: {},
        forceStopPending: {},
        hermesQueueHeld: {},
        replyingTo: {},
        selectedBotId: null,
        selectedGroupChat: null,
        collapsedGroups: {}
      })
      flushWorkspacePersistence()
    }
  }
}
