import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { composerScope } from '@/components/chat/composerDrafts'
import { isPaneDocumentTarget } from '@/components/chat/nestedDocumentTarget'
import { createSeed } from '@/data/seed'
import { deriveBotLastMessageMeta, isVisibleHermesBot, sidebarBotOrder } from '@/lib/selectors'
import { readSidebarBotActivitySnapshot, registerSidebarActivityReaders } from '@/lib/sidebarBotActivity'
import { createBotStoreAccountsSlice } from './botStoreAccounts'
import { createBotStoreDeliverySlice } from './botStoreDelivery'
import { createBotStoreHermesSessionsSlice } from './botStoreHermesSessions'
import {
  clearWorkspaceHydrationFailed, flushWorkspacePersistence, markWorkspaceHydrationFailed, mergePersistedWorkspace, partializeWorkspace,
  setLastWorkspace, workspaceStorage, type WorkspaceOutbox
} from './botStorePersistence'
import { createBotStoreRuntime } from './botStoreRuntime'
import { registerGroupChatBotStoreBridge } from './hermesGroupChats'
import {
  INFO_PANEL_DEFAULT,
  INFO_PANEL_MIN,
  READING_PANE_MIN,
  RIGHT_PANE_MAX,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  infoPanelWidth,
  isHermesSessionCreationBlocked,
  type HermesBotState,
  type BotStoreSet,
  type HermesSendMode,
  type SelectedGroupChat
} from './botStoreTypes'

export { uniqueBotName } from './botNaming'
export { cancelPlatformTurn } from './platformCancel'
export {
  flushWorkspacePersistence,
  INFO_PANEL_DEFAULT,
  INFO_PANEL_MIN,
  isHermesSessionCreationBlocked,
  READING_PANE_MIN,
  RIGHT_PANE_MAX,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  type HermesBotState,
  type HermesSendMode,
  type SelectedGroupChat
}

let outbox: WorkspaceOutbox
let seedRehydratedCache: ((state: HermesBotState) => void) | undefined

// Row selection is incidental: it must not race the owner of an observed network loss.
const selectionProbeHolds = new Set<(accountId: string) => boolean>()
export function holdSelectionProbesWhile(held: (accountId: string) => boolean): () => void {
  selectionProbeHolds.add(held)
  return () => { selectionProbeHolds.delete(held) }
}

const seed = createSeed()

function withBotLastMessageMeta(
  prev: HermesBotState,
  patch: Partial<HermesBotState>
): Partial<HermesBotState> {
  if (!patch.messages || patch.messages === prev.messages || patch.botLastMessageMeta) return patch
  const nextMessages = patch.messages
  const prevMessages = prev.messages
  let metaChanged = false
  const nextMeta = { ...prev.botLastMessageMeta }
  for (const botId of Object.keys(prevMetaOrKeys(nextMeta, prevMessages))) {
    if (!(botId in nextMessages)) {
      delete nextMeta[botId]
      metaChanged = true
    }
  }
  for (const [botId, list] of Object.entries(nextMessages)) {
    if (prevMessages[botId] !== list || !nextMeta[botId]) {
      nextMeta[botId] = deriveBotLastMessageMeta(list)
      metaChanged = true
    }
  }
  return metaChanged ? { ...patch, botLastMessageMeta: nextMeta } : patch
}

function prevMetaOrKeys(
  meta: HermesBotState['botLastMessageMeta'],
  prevMessages: HermesBotState['messages']
): Record<string, unknown> {
  return Object.keys(meta).length ? meta : prevMessages
}

function hasAvailableGroupChatAccount(
  selected: SelectedGroupChat,
  bots: HermesBotState['bots'],
  accounts: HermesBotState['accounts']
): boolean {
  const bound = accounts[selected.accountId]
  if (bound && bound.platformId === 'hermes' && !bound.gatewaySignedOut) {
    if (bots.some((b) => isVisibleHermesBot(b, accounts) && b.accountIds.includes(selected.accountId))) {
      return true
    }
  }
  return bots.some((b) => {
    if (!isVisibleHermesBot(b, accounts) || b.hermesFace?.group !== selected.group) return false
    return b.accountIds.some((accId) => {
      const acc = accounts[accId]
      return acc?.platformId === 'hermes' && !acc.gatewaySignedOut
    })
  })
}

function withSelectedGroupChatGuard(
  prev: HermesBotState,
  patch: Partial<HermesBotState>
): Partial<HermesBotState> {
  const selected = 'selectedGroupChat' in patch ? patch.selectedGroupChat : prev.selectedGroupChat
  if (!selected) return patch
  if (!('bots' in patch) && !('accounts' in patch)) return patch
  const nextBots = patch.bots ?? prev.bots
  const nextAccounts = patch.accounts ?? prev.accounts
  if (hasAvailableGroupChatAccount(selected, nextBots, nextAccounts)) return patch
  const workspaceCleared = nextBots.length === 0 && Object.keys(nextAccounts).length === 0
  if (workspaceCleared || hasAvailableGroupChatAccount(selected, prev.bots, prev.accounts)) {
    return { ...patch, selectedGroupChat: null }
  }
  return patch
}

export const useBotStore = create<HermesBotState>()(
  persist(
    (rawSet, get, api) => {
      const set: BotStoreSet = (partial, replace) => {
        if (typeof partial === 'function') {
          rawSet((state) => {
            const next = partial(state)
            if (next === state) return state
            return replace
              ? (next as HermesBotState)
              : withSelectedGroupChatGuard(state, withBotLastMessageMeta(state, next as Partial<HermesBotState>))
          }, replace as never)
          return
        }
        rawSet((state) => {
          return replace
            ? (partial as HermesBotState)
            : withSelectedGroupChatGuard(state, withBotLastMessageMeta(state, partial))
        }, replace as never)
      }
      const rt = createBotStoreRuntime(set, get)
      outbox = rt
      seedRehydratedCache = rt.seedRehydratedCache
      api.subscribe((state, previous) => {
        if (state.selectedBotId !== previous?.selectedBotId || state.selectedGroupChat !== previous?.selectedGroupChat) {
          rt.bumpSelectedBotView()
        }
      })

      return {
        ...seed,
        botLastMessageMeta: {},
        getCachedHermesTranscripts: () => rt.hermesSessionCache,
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
        activity: {},
        selectedBotId: seed.bots[0]?.id ?? null,
        selectedGroupChat: null,
        collapsedGroups: {},
        infoPanelOpen: true,
        infoPanelWidth: INFO_PANEL_DEFAULT,
        readingPaneWidth: undefined,
        sidebarCollapsed: false,
        sidebarWidth: SIDEBAR_DEFAULT,
        addBotOpen: false,
        addBotInitialPlatform: null,
        addBotKey: 0,
        paletteOpen: false,
        paletteQuery: '',
        paletteKey: 0,
        settingsOpen: false,
        settingsTab: 'overview',
        activeDocument: null,
        replyingTo: {},
        hermesSessionErrors: {},
        creatingHermesSessions: {},
        deletedHermesSessions: new Map(),
        chatActionErrors: {},

        selectGroupChat: (target) =>
          set((state) => {
            if (!target) {
              return state.selectedGroupChat === null ? state : { selectedGroupChat: null }
            }
            return {
              selectedGroupChat: target,
              settingsOpen: false,
              activeDocument: null
            }
          }),

        setActiveDocument: (doc) => set({ activeDocument: doc }),

        setReplyTarget: (botId, target) =>
          set((state) => {
            const bot = state.bots.find(item => item.id === botId)
            if (!bot) return state
            const scope = composerScope(bot)
            if (!target) {
              if (!state.replyingTo[scope]) return state
              const { [scope]: _removed, ...rest } = state.replyingTo
              return { replyingTo: rest }
            }
            return { replyingTo: { ...state.replyingTo, [scope]: target } }
          }),

        deleteMessages: (botId, messageIds) =>
          set((state) => {
            const list = state.messages[botId]
            if (!list || messageIds.length === 0) return state
            const drop = new Set(messageIds)
            const nextList = list.filter((m) => !drop.has(m.id))
            if (nextList.length === list.length) return state
            const bot = state.bots.find(b => b.id === botId)
            rt.cacheHermesTranscript(bot, nextList)
            return {
              messages: { ...state.messages, [botId]: nextList },
              ...rt.reconcileDraftQuote(state, bot, id => list.some(row =>
                row.accountId === bot?.activeAccountId && drop.has(row.id) && (row.id === id || row.renderKey === id)))
            }
          }),

        toggleInfoPanel: () => set((state) => {
          if (isPaneDocumentTarget(state.activeDocument)) return { activeDocument: null, infoPanelOpen: true }
          if (!state.selectedGroupChat && state.selectedBotId && rt.profileIsMissing(state.selectedBotId)) return state
          return { infoPanelOpen: !state.infoPanelOpen }
        }),

        setSidebarLayout: (collapsed, width) => set(state => ({
          sidebarCollapsed: collapsed,
          sidebarWidth: collapsed ? state.sidebarWidth : Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, width)))
        })),

        setRightPaneWidth: (pane, width) => set(pane === 'reading'
          ? { readingPaneWidth: width === undefined ? undefined : Math.round(Math.min(RIGHT_PANE_MAX, Math.max(READING_PANE_MIN, width))) }
          : { infoPanelWidth: infoPanelWidth(width) }),

        setAddBotOpen: (open, initialPlatform = null) =>
          set((state) =>
            open
              ? {
                  addBotOpen: true,
                  addBotInitialPlatform: initialPlatform,
                  addBotKey: state.addBotKey + 1
                }
              : { addBotOpen: false, addBotInitialPlatform: null }
          ),

        setSettingsOpen: (open, tab) =>
          set((state) => ({
            settingsOpen: open,
            settingsTab: tab ?? state.settingsTab
          })),

        openPalette: (query = '') =>
          set((state) => ({ paletteOpen: true, paletteQuery: query, paletteKey: state.paletteKey + 1 })),

        closePalette: () => set({ paletteOpen: false }),

        selectAdjacentBot: (offset) => {
          const state = get()
          const ordered = sidebarBotOrder(state, readSidebarBotActivitySnapshot(state))
          if (ordered.length === 0) return
          const index = ordered.findIndex((b) => b.id === state.selectedBotId)
          const start = index < 0 && offset < 0 ? 0 : index
          const next = ordered[(start + offset + ordered.length) % ordered.length]
          if (next) get().selectBot(next.id)
        },

        ...createBotStoreDeliverySlice(set, get, api, rt),
        ...createBotStoreHermesSessionsSlice(set, get, rt, selectionProbeHolds),
        ...createBotStoreAccountsSlice(set, get, rt)
      }
    },
    {
      name: 'hermes-bot-workspace-v1',
      storage: workspaceStorage,
      // Nothing is in flight after a restart; drop stale `sending`/`pending`.
      merge: mergePersistedWorkspace,
      partialize: state => partializeWorkspace(state, outbox),
      onRehydrateStorage: () => (state, error) => {
        if (error) {
          console.error('[hermes-bot] workspace hydration failed; locking persistence to protect saved data:', error)
          markWorkspaceHydrationFailed()
          return
        }
        if (state) {
          clearWorkspaceHydrationFailed()
          setLastWorkspace(partializeWorkspace(state))
          seedRehydratedCache?.(state)
        }
      }
    }
  )
)

registerSidebarActivityReaders({
  readBotState: () => useBotStore.getState()
})

registerGroupChatBotStoreBridge({
  getBots: () => useBotStore.getState().bots,
  getAccounts: () => useBotStore.getState().accounts,
  getSelectedGroupChat: () => useBotStore.getState().selectedGroupChat,
  rebindGroupChat: target => useBotStore.setState({ selectedGroupChat: target }),
  selectGroupChat: (target) => useBotStore.getState().selectGroupChat(target)
})
