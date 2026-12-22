import type { HermesReasoningEffort } from '@shared/hermesSettings'
import type { HermesModelOption } from '@shared/ipc'
import type { Bot } from '@/types'
import { getBridge } from '@/lib/bridge'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { onHermesLoginChange } from './hermesLogin'
import { createAuxPersistStorage, safeParseKey, trimRecordOldest } from './safeAuxStorage'

export type ThemePref = 'system' | 'light' | 'dark'
export type Locale = 'zh' | 'en'
export type HermesBubblePreset = 'default' | 'face' | 'mint' | 'cobalt' | 'coral' | 'slate'
export type HermesBubblePalette = HermesBubblePreset | `#${string}`
export type HermesTimelineColor = 'neutral' | 'bot'
export const HERMES_TIMELINE_COLORS: readonly { value: HermesTimelineColor; label: string }[] = [
  { value: 'neutral', label: '黑白灰' },
  { value: 'bot', label: '跟随 Bot' }
]
export type HermesBusySendMode = 'steer' | 'queue' | 'stop-and-send'
export const HERMES_BUSY_SEND_MODES: { value: HermesBusySendMode; label: string }[] = [
  { value: 'steer', label: '追加（Steer）' },
  { value: 'queue', label: '排队' },
  { value: 'stop-and-send', label: '停止并发送' }
]

export type PendingHermesModel = HermesModelOption & { preferenceKey: string }

export interface PrefsState {
  theme: ThemePref
  locale: Locale
  hermesModelPickerEnabled: boolean
  hermesNotificationsEnabled: boolean
  setHermesNotificationsEnabled: (enabled: boolean) => void
  hermesIntelligentUiEnabled: boolean
  setHermesIntelligentUiEnabled: (enabled: boolean) => void
  disabledHermesModels: Record<string, boolean>
  pendingHermesReasoning: Record<string, HermesReasoningEffort>
  reasoningWrites: Record<string, { version: number; superseded: boolean }>
  setPendingHermesReasoning: (key: string, effort?: HermesReasoningEffort) => void
  hiddenHermesMessages: Record<string, string[]>
  hermesBubblePalette: HermesBubblePalette
  hermesTimelineColor: HermesTimelineColor
  hermesBusySendMode: HermesBusySendMode
  setHermesBusySendMode: (mode: HermesBusySendMode) => void
  setHermesBubblePalette: (palette: HermesBubblePalette) => void
  setHermesTimelineColor: (color: HermesTimelineColor) => void
  setHermesMessageHidden: (key: string, messageId: string) => void
  restoreHermesMessages: (key: string) => void
  clearBotHiddenMessages: (botId: string) => void
  pendingHermesModels: Record<string, PendingHermesModel>
  setHermesModelPickerEnabled: (enabled: boolean) => void
  setHermesModelEnabled: (key: string, enabled: boolean) => void
  setPendingHermesModel: (key: string, model?: PendingHermesModel) => void
  clearAccountPrefs: (accountIds: readonly string[]) => void
  setTheme: (theme: ThemePref) => void
  setLocale: (locale: Locale) => void
}

type PersistedPrefs = Pick<
  PrefsState,
  | 'theme'
  | 'locale'
  | 'hermesModelPickerEnabled'
  | 'hermesNotificationsEnabled'
  | 'hermesIntelligentUiEnabled'
  | 'disabledHermesModels'
  | 'pendingHermesReasoning'
  | 'hiddenHermesMessages'
  | 'hermesBubblePalette'
  | 'hermesTimelineColor'
  | 'hermesBusySendMode'
  | 'pendingHermesModels'
>

const prefsStorage = createAuxPersistStorage<PersistedPrefs>({
  debounceMs: 300,
  legacyNames: ['bothub-prefs-v1'],
  *evict(state) {
    yield { ...state, hiddenHermesMessages: trimRecordOldest(state.hiddenHermesMessages, 16) }
    yield {
      ...state,
      hiddenHermesMessages: {},
      pendingHermesReasoning: trimRecordOldest(state.pendingHermesReasoning, 8),
      pendingHermesModels: trimRecordOldest(state.pendingHermesModels, 8)
    }
    yield { ...state, hiddenHermesMessages: {}, pendingHermesReasoning: {}, pendingHermesModels: {} }
  }
})

export function detectInitialLocale(languageOverride?: string, isElectronOverride?: boolean): Locale {
  const isTestEnv =
    (typeof import.meta !== 'undefined' && import.meta.env?.MODE === 'test') ||
    Boolean((globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.VITEST)
  const isElectron = isElectronOverride ?? (!isTestEnv && typeof window !== 'undefined' && Boolean((window as { electron?: unknown }).electron))
  if (isElectron) {
    const lang = (languageOverride ?? globalThis.navigator?.language ?? '').toLowerCase()
    return lang.startsWith('zh') ? 'zh' : 'en'
  }
  return 'zh'
}

/** UI preferences (local only). Light theme + OS language in Electron (Chinese fallback in tests). */
export const usePrefsStore = create<PrefsState>()(
  persist(
    (set) => ({
      theme: 'light',
      hermesModelPickerEnabled: true,
      hermesNotificationsEnabled: true,
      setHermesNotificationsEnabled: hermesNotificationsEnabled => set({ hermesNotificationsEnabled }),
      hermesIntelligentUiEnabled: true,
      setHermesIntelligentUiEnabled: hermesIntelligentUiEnabled => set({ hermesIntelligentUiEnabled }),
      disabledHermesModels: {},
      hiddenHermesMessages: {},
      hermesBubblePalette: 'face',
      hermesTimelineColor: 'neutral',
      hermesBusySendMode: 'steer',
      setHermesBusySendMode: hermesBusySendMode => set({ hermesBusySendMode }),
      setHermesBubblePalette: hermesBubblePalette => set({ hermesBubblePalette }),
      setHermesTimelineColor: hermesTimelineColor => set({ hermesTimelineColor }),
      setHermesMessageHidden: (key, messageId) => set(state => ({
        hiddenHermesMessages: {
          ...state.hiddenHermesMessages,
          [key]: [...new Set([...(state.hiddenHermesMessages[key] ?? []), messageId])]
        }
      })),
      restoreHermesMessages: key => set(state => {
        const hiddenHermesMessages = { ...state.hiddenHermesMessages }
        delete hiddenHermesMessages[key]
        return { hiddenHermesMessages }
      }),
      clearBotHiddenMessages: (botId) => {
        let flushed = false
        set(state => {
          let dirty = false
          const hiddenHermesMessages: Record<string, string[]> = {}
          for (const [key, value] of Object.entries(state.hiddenHermesMessages)) {
            const parsed = safeParseKey(key)
            if (parsed?.[0] === botId) dirty = true
            else hiddenHermesMessages[key] = value
          }
          if (!dirty) return state
          flushed = true
          return { hiddenHermesMessages }
        })
        if (flushed) prefsStorage.flush()
      },
      pendingHermesModels: {},
      pendingHermesReasoning: {},
      reasoningWrites: {},
      setPendingHermesReasoning: (key, effort) => set(state => {
        const pendingHermesReasoning = { ...state.pendingHermesReasoning }
        if (effort) pendingHermesReasoning[key] = effort
        else delete pendingHermesReasoning[key]
        // A new /reasoning command can repeat the exact value that was pending before the save.
        const write = state.reasoningWrites[key]
        if (effort && write) return {
          pendingHermesReasoning,
          reasoningWrites: { ...state.reasoningWrites, [key]: { ...write, superseded: true } }
        }
        return { pendingHermesReasoning }
      }),
      setHermesModelPickerEnabled: (hermesModelPickerEnabled) => set(state => ({
        hermesModelPickerEnabled,
        pendingHermesModels: hermesModelPickerEnabled ? state.pendingHermesModels : {}
      })),
      setHermesModelEnabled: (key, enabled) => set(state => {
        const disabledHermesModels = { ...state.disabledHermesModels }
        if (enabled) delete disabledHermesModels[key]
        else disabledHermesModels[key] = true
        return {
          disabledHermesModels,
          pendingHermesModels: enabled ? state.pendingHermesModels : Object.fromEntries(
            Object.entries(state.pendingHermesModels).filter(([, model]) => model.preferenceKey !== key))
        }
      }),
      setPendingHermesModel: (key, model) => set(state => {
        const pendingHermesModels = { ...state.pendingHermesModels }
        if (model) pendingHermesModels[key] = model
        else delete pendingHermesModels[key]
        return { pendingHermesModels }
      }),
      clearAccountPrefs: (accountIds) => set(state => {
        if (accountIds.length === 0) return state
        const clearAll = accountIds.includes('*')
        const idSet = clearAll ? undefined : new Set(accountIds)
        const matches = (accountId: string | undefined) => clearAll || Boolean(accountId && idSet?.has(accountId))
        let dirty = false
        const filterRecord = <T,>(record: Record<string, T>, index: 0 | 1): Record<string, T> => {
          let changed = false
          const next: Record<string, T> = {}
          for (const [key, value] of Object.entries(record)) {
            const parsed = safeParseKey(key)
            if (matches(parsed?.[index])) changed = true
            else next[key] = value
          }
          if (changed) dirty = true
          return changed ? next : record
        }
        const pendingHermesModels = filterRecord(state.pendingHermesModels, 0)
        const pendingHermesReasoning = filterRecord(state.pendingHermesReasoning, 0)
        const hiddenHermesMessages = filterRecord(state.hiddenHermesMessages, 1)
        return dirty ? { pendingHermesModels, pendingHermesReasoning, hiddenHermesMessages } : state
      }),
      locale: detectInitialLocale(),
      setTheme: (theme) => set({ theme }),
      setLocale: (locale) => set({ locale })
    }),
    {
      name: 'hermes-bot-prefs-v1',
      storage: prefsStorage,
      partialize: (state): PersistedPrefs => ({
        theme: state.theme,
        locale: state.locale,
        hermesModelPickerEnabled: state.hermesModelPickerEnabled,
        hermesNotificationsEnabled: state.hermesNotificationsEnabled,
        hermesIntelligentUiEnabled: state.hermesIntelligentUiEnabled,
        disabledHermesModels: state.disabledHermesModels,
        pendingHermesReasoning: state.pendingHermesReasoning,
        hiddenHermesMessages: state.hiddenHermesMessages,
        hermesBubblePalette: state.hermesBubblePalette,
        hermesTimelineColor: state.hermesTimelineColor,
        hermesBusySendMode: state.hermesBusySendMode,
        pendingHermesModels: state.pendingHermesModels
      })
    }
  )
)

function resolve(theme: ThemePref): 'light' | 'dark' {
  if (theme !== 'system') return theme
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** Apply saved theme and language synchronously before the first React render. */
export function applyPrefsToDocument(): void {
  const root = document.documentElement
  const { theme, locale } = usePrefsStore.getState()
  root.dataset.theme = resolve(theme)
  root.lang = locale === 'zh' ? 'zh-CN' : 'en'
}

/** Keep <html data-theme> and lang in sync with prefs and the OS setting. */
export function startPrefsSync(): () => void {
  const syncNotifications = (enabled: boolean) => {
    // The setting applies to the desktop app, including before any gateway is added.
    void getBridge()?.hermes?.rpc?.({ accountId: '', op: 'setNotificationsEnabled', enabled }).catch(() => undefined)
  }
  applyPrefsToDocument()
  syncNotifications(usePrefsStore.getState().hermesNotificationsEnabled)
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
  mq?.addEventListener?.('change', applyPrefsToDocument)
  const unsub = usePrefsStore.subscribe((current, previous) => {
    applyPrefsToDocument()
    if (current.hermesNotificationsEnabled !== previous.hermesNotificationsEnabled) {
      syncNotifications(current.hermesNotificationsEnabled)
    }
  })
  return () => {
    mq?.removeEventListener?.('change', applyPrefsToDocument)
    unsub()
  }
}

export function hermesModelTargetKey(accountId: string, sessionId?: string) {
  return JSON.stringify([accountId, sessionId ?? ''])
}

// The overview can remount during a save. Keep one in-flight write per session and login,
// independent of which Bot is visible. Only the next-turn choice is persisted.
export function beginHermesReasoningWrite(key: string, version: number) {
  const { reasoningWrites } = usePrefsStore.getState()
  if (reasoningWrites[key]?.version === version) return
  usePrefsStore.setState({ reasoningWrites: { ...reasoningWrites, [key]: { version, superseded: false } } })
  return {
    canReplacePreset() {
      const write = usePrefsStore.getState().reasoningWrites[key]
      return write?.version === version && !write.superseded
    },
    finish() {
      const writes = usePrefsStore.getState().reasoningWrites
      if (writes[key]?.version !== version) return
      const next = { ...writes }
      delete next[key]
      usePrefsStore.setState({ reasoningWrites: next })
    }
  }
}

export function hermesConversationScope(bot: Bot) {
  return JSON.stringify([bot.id, bot.activeAccountId, bot.activeSessionId ?? bot.hermesSessionKey ?? ''])
}

export function hermesModelPreferenceKey(baseUrl: string, model: HermesModelOption) {
  return JSON.stringify([baseUrl, model.provider ?? '', model.id])
}

onHermesLoginChange((changed, recovery) => {
  // A credential refresh keeps the same account and its unconsumed session choices.
  if (recovery) return
  let flushed = false
  usePrefsStore.setState(state => {
    let dirty = false
    const filter = <T,>(record: Record<string, T>, index: 0 | 1): Record<string, T> => {
      let localDirty = false
      const next: Record<string, T> = {}
      for (const [key, value] of Object.entries(record)) {
        const parsed = safeParseKey(key)
        if (parsed?.[index] && changed(parsed[index])) localDirty = true
        else next[key] = value
      }
      if (localDirty) dirty = true
      return localDirty ? next : record
    }
    const pendingHermesModels = filter(state.pendingHermesModels, 0)
    const pendingHermesReasoning = filter(state.pendingHermesReasoning, 0)
    const hiddenHermesMessages = filter(state.hiddenHermesMessages, 1)
    if (!dirty) return state
    flushed = true
    return { pendingHermesModels, pendingHermesReasoning, hiddenHermesMessages }
  })
  if (flushed) prefsStorage.flush()
})
