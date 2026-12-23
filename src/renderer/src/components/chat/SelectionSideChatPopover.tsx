import { useEffect, useState, type RefObject } from 'react'
import { ArkSideChatSvg } from '@/components/ui/ArkGlyphs'
import { useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { useSideChatStore } from '@/store/sideChatStore'
import type { ChatMessage } from '@/types'

interface SelectionTarget {
  quote: string
  x: number
  y: number
  messageId?: string
  storedRowId?: number
  role?: 'user' | 'bot'
}

const MIN_SELECTION_CHARS = 2
const MAX_SELECTION_CHARS = 4_000

function isInsideEditable(node: Node | null): boolean {
  const el = node instanceof Element ? node : node?.parentElement
  return Boolean(el?.closest('input, textarea, select, [contenteditable="true"], [data-inline-message-editor], [data-edit-queued-message]'))
}

function findBubbleElement(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : node?.parentElement
  return el?.closest<HTMLElement>('[data-side-chat-bubble]') ?? null
}

/**
 * Floating "Side Chat" pill that appears near highlighted text inside main chat messages.
 * Selecting text in any bubble lets the user ask a focused side question without leaving the thread.
 */
export function SelectionSideChatPopover({
  containerRef,
  botId,
  accountId,
  activeSessionId,
  canBranch,
  messages
}: {
  containerRef: RefObject<HTMLElement | null>
  botId: string
  accountId: string
  activeSessionId?: string
  canBranch: boolean
  messages: readonly ChatMessage[]
}) {
  const t = useT()
  const [target, setTarget] = useState<SelectionTarget | null>(null)

  useEffect(() => {
    let raf = 0
    let draggingSelection = false
    const inspect = () => {
      if (draggingSelection) return
      const container = containerRef.current
      if (!container || typeof window === 'undefined') {
        setTarget(null)
        return
      }
      if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"]')) {
        setTarget(null)
        return
      }
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        setTarget(null)
        return
      }
      const quote = selection.toString().trim()
      if (quote.length < MIN_SELECTION_CHARS || quote.length > MAX_SELECTION_CHARS) {
        setTarget(null)
        return
      }
      const range = selection.getRangeAt(0)
      if (!container.contains(range.commonAncestorContainer)) {
        setTarget(null)
        return
      }
      if (isInsideEditable(range.startContainer) || isInsideEditable(range.endContainer)) {
        setTarget(null)
        return
      }
      const bubble = findBubbleElement(range.startContainer) ?? findBubbleElement(range.endContainer)
      if (!bubble || !container.contains(bubble)) {
        setTarget(null)
        return
      }
      const rect = range.getBoundingClientRect()
      if (!rect.width && !rect.height) {
        setTarget(null)
        return
      }
      const rawRowId = bubble.dataset.storedRowId
      const parsedRowId = rawRowId && /^\d+$/.test(rawRowId) ? Number(rawRowId) : undefined
      const storedRowId = parsedRowId !== undefined && Number.isSafeInteger(parsedRowId) && parsedRowId > 0 ? parsedRowId : undefined
      const role = bubble.dataset.messageRole === 'user' ? 'user' : bubble.dataset.messageRole === 'bot' ? 'bot' : undefined
      const clampedX = Math.max(88, Math.min(window.innerWidth - 88, rect.left + rect.width / 2))
      const clampedY = rect.top > 56 ? rect.top - 10 : Math.min(window.innerHeight - 24, rect.bottom + 36)
      setTarget({
        quote,
        x: clampedX,
        y: clampedY,
        messageId: bubble.dataset.messageId || undefined,
        storedRowId,
        role
      })
    }

    const scheduleInspect = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(inspect)
    }

    const dismiss = () => {
      cancelAnimationFrame(raf)
      setTarget(null)
    }

    const onMouseDown = (event: MouseEvent) => {
      const el = event.target instanceof Element ? event.target : null
      if (el?.closest('[data-selection-side-chat]')) return
      draggingSelection = true
      dismiss()
    }

    const onMouseUp = () => {
      draggingSelection = false
      scheduleInspect()
    }

    const container = containerRef.current
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('mouseup', onMouseUp)
    document.addEventListener('keyup', scheduleInspect)
    document.addEventListener('selectionchange', scheduleInspect)
    container?.addEventListener('scroll', dismiss, { passive: true })
    window.addEventListener('resize', dismiss)
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('mouseup', onMouseUp)
      document.removeEventListener('keyup', scheduleInspect)
      document.removeEventListener('selectionchange', scheduleInspect)
      container?.removeEventListener('scroll', dismiss)
      window.removeEventListener('resize', dismiss)
    }
  }, [containerRef])

  if (!target) return null

  const openFromSelection = () => {
    const matchedMessage = target.messageId
      ? messages.find((m) => m.id === target.messageId)
      : undefined
    const deliveryAllowsBranch =
      !matchedMessage?.delivery ||
      !['queued', 'sending', 'accepted', 'failed'].includes(matchedMessage.delivery)
    // Close any open right-pane reading document so Side Chat takes focus cleanly.
    const botState = useBotStore.getState()
    if (botState.activeDocument) botState.setActiveDocument(null)
    useSideChatStore.getState().openSideChat({
      botId,
      accountId,
      anchor: {
        messageId: target.messageId,
        storedRowId: target.storedRowId,
        quote: target.quote,
        messageText: matchedMessage?.text,
        role: target.role,
        sourceSessionId: activeSessionId && !activeSessionId.startsWith('draft_') ? activeSessionId : undefined,
        canBranch: Boolean(canBranch && activeSessionId && !activeSessionId.startsWith('draft_') && deliveryAllowsBranch)
      }
    })
    window.getSelection()?.removeAllRanges()
    setTarget(null)
  }

  return (
    <div
      data-selection-side-chat=""
      style={{ left: `${target.x}px`, top: `${target.y}px` }}
      className="fixed z-30 -translate-x-1/2 -translate-y-full motion-safe:animate-fade-in"
    >
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={openFromSelection}
        className="inline-flex h-7 items-center gap-1.5 rounded-full bg-ink px-2.5 text-[12px] font-medium text-main shadow-float transition-transform hover:scale-[1.02] active:scale-[0.98]"
      >
        <ArkSideChatSvg className="size-3.5 shrink-0" aria-hidden />
        <span>{t('侧边追问')}</span>
      </button>
    </div>
  )
}
