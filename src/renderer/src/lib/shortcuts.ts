import { sidebarBotOrder } from '@/lib/selectors'
import { readSidebarBotActivitySnapshot } from '@/lib/sidebarBotActivity'
import { useEffect } from 'react'
import { flushSync } from 'react-dom'
import { useBotStore } from '@/store/botStore'
import { useSideChatStore } from '@/store/sideChatStore'
import { isPaneDocumentTarget } from '@/components/chat/nestedDocumentTarget'
import { runtimePlatform } from './bridge'

const isMac = runtimePlatform === 'darwin' || (runtimePlatform === 'web' && /Mac/.test(globalThis.navigator?.platform ?? ''))

/** "⌘K" on macOS, "Ctrl+K" elsewhere. */
export function shortcutLabel(key: string, { alt = false }: { alt?: boolean } = {}): string {
  if (isMac) return `${alt ? '⌥' : '⌘'}${key}`
  return `${alt ? 'Alt' : 'Ctrl'}+${key}`
}

function isEditable(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && !!target.closest('input, textarea, select, [contenteditable="true"]')
}

const OPEN_DIALOG = ':is([role="dialog"], [role="alertdialog"])[data-state="open"]'

function activeDialog() {
  return Array.from(document.querySelectorAll(OPEN_DIALOG)).at(-1)
}

function isFocusTraversal(event: KeyboardEvent) {
  return event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && event.keyCode !== 229
}

// Only explicit chat entry should move focus. Alt browsing, message search
// and background selection changes have different focus destinations.
export function enterBotChat(botId: string, select: (id: string) => void): void {
  const overlay = ':is([role="menu"], [role="dialog"], [role="alertdialog"], [aria-modal="true"]):not([data-state="closed"])'
  if (document.querySelector(overlay)) return
  const state = useBotStore.getState()
  const changed = state.selectedBotId !== botId || Boolean(state.selectedGroupChat)
  const previous = document.activeElement
  // The composer is keyed by conversation. Mount its focus listener before
  // the next keystroke, without scheduling a later focus steal.
  flushSync(() => select(botId))
  const after = useBotStore.getState()
  if (after.selectedBotId !== botId || after.selectedGroupChat || document.querySelector(overlay)) return
  if (document.activeElement === previous || document.activeElement === document.body) {
    focusChatComposer(changed)
  }
}

// Returning to the same bot preserves its selection. A newly mounted
// composer starts at the beginning of a restored draft by default.
export function focusChatComposer(changedBot: boolean) {
  window.dispatchEvent(new Event('hermes-bot:focus-composer'))
  const field = document.activeElement
  if (changedBot && field instanceof HTMLTextAreaElement && field.hasAttribute('data-chat-composer')) {
    field.setSelectionRange(field.value.length, field.value.length)
  }
}

/**
 * App-wide keys:
 * ⌘K search · ⌘N create menu · ⌘I details · ⌘1–9 jump to a bot · ⌥↑/⌥↓ previous/next bot.
 * Dialogs own their shortcuts while open. The palette can also close with ⌘K.
 */
export function useGlobalShortcuts(): void {
  useEffect(() => {
    const onKeyDownCapture = (event: KeyboardEvent) => {
      // Radix dismisses on document capture, before an input can handle Esc.
      // Stop it at the window but leave the IME's native cancel action intact.
      if (event.key === 'Escape' && (event.isComposing || event.keyCode === 229)) {
        const field = document.activeElement
        const dialog = field && event.target === field && isEditable(field) && field.closest(OPEN_DIALOG)
        if (dialog && dialog === activeDialog()) event.stopPropagation()
        return
      }
      if (!isFocusTraversal(event)) return
      // The composer handles slash-menu completion before the window's bubble listener.
      if (typeof HTMLTextAreaElement !== 'undefined' && event.target instanceof HTMLTextAreaElement &&
          event.target.hasAttribute('data-chat-composer')) return
      // Dialog focus traps can move focus themselves before the default browser action.
      event.preventDefault()
      event.stopPropagation()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (isFocusTraversal(event)) {
        event.preventDefault()
        return
      }
      if (document.querySelector?.('[role="menu"][data-state="open"]')) return
      const store = useBotStore.getState()
      const mod = isMac ? event.metaKey : event.ctrlKey
      const plainMod = mod && !event.shiftKey && !event.altKey
      if (!plainMod && !event.altKey) return
      const key = event.key.toLowerCase()

      const modal = activeDialog()
      if (plainMod && key === ',') {
        if (modal && !modal.hasAttribute('data-settings-look')) return
        event.preventDefault()
        store.setSettingsOpen(!store.settingsOpen)
        return
      }
      if (plainMod && key === 'k') {
        event.preventDefault()
        if (store.paletteOpen) store.closePalette()
        else if (!modal) store.openPalette()
        return
      }
      if (modal) return

      if (plainMod && key === 'n') {
        event.preventDefault()
        window.dispatchEvent(new Event('hermes-bot:open-create-menu'))
      } else if (plainMod && key === 'i') {
        event.preventDefault()
        if (useSideChatStore.getState().open) {
          useSideChatStore.getState().closeSideChat()
          if (!store.infoPanelOpen) store.toggleInfoPanel()
        } else {
          store.toggleInfoPanel()
        }
      } else if (plainMod && key === 'l') {
        if (store.selectedGroupChat) return
        const activeBot = store.bots.find((b) => b.id === store.selectedBotId && !b.hermesProfileMissing && b.activeAccountId)
        if (!activeBot?.activeAccountId) return
        event.preventDefault()
        const side = useSideChatStore.getState()
        if (side.open && side.botId === activeBot.id && !isPaneDocumentTarget(store.activeDocument)) {
          side.closeSideChat()
        } else {
          if (store.activeDocument) store.setActiveDocument(null)
          side.openSideChat({
            botId: activeBot.id,
            accountId: activeBot.activeAccountId,
            preserveIfSameBot: true
          })
        }
      } else if (plainMod && /^[1-9]$/.test(event.key)) {
        const ordered = sidebarBotOrder(store, readSidebarBotActivitySnapshot(store))
        const bot = ordered[Number(event.key) - 1]
        if (bot) {
          event.preventDefault()
          enterBotChat(bot.id, store.selectBot)
        }
      } else if (
        event.altKey &&
        !mod &&
        !event.shiftKey &&
        (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
        !isEditable(event.target)
      ) {
        event.preventDefault()
        store.selectAdjacentBot(event.key === 'ArrowUp' ? -1 : 1)
        const after = useBotStore.getState()
        if ((after.selectedBotId !== store.selectedBotId || after.selectedGroupChat !== store.selectedGroupChat) && event.target instanceof HTMLElement) event.target.blur()
      }
    }
    // Pointer-operated controls should leave typing and Enter with the chat.
    // Controls inside dialogs and menus own their focus.
    const keepChatFocus = (event: MouseEvent) => {
      if (event.button !== 0 || event.defaultPrevented || !(event.target instanceof Element)) return
      if (event.target.closest('[data-clarify-card], [data-inline-message-editor], [data-edit-queued-message], [data-selection-side-chat]')) return
      const control = event.target.closest('button, summary, [role="button"], [role="tab"]')
      if (!control || event.target.closest('input, textarea, select, [contenteditable="true"], aside, nav, [role="tablist"], [data-reading-pane], [data-side-chat-pane]') ||
          document.querySelector('[aria-modal="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) return
      const composer = document.querySelector<HTMLTextAreaElement>('textarea[data-chat-composer]:enabled')
      if (!composer || !composer.getClientRects().length) return
      event.preventDefault()
      composer.focus({ preventScroll: true })
    }
    window.addEventListener('mousedown', keepChatFocus, true)
    window.addEventListener('keydown', onKeyDownCapture, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', keepChatFocus, true)
      window.removeEventListener('keydown', onKeyDownCapture, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])
}
