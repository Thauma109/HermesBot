import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { createId } from '@shared/id'
import type { HermesMainEvent, MuseToolCallView } from '@shared/ipc'
import { getBridge } from '@/lib/bridge'
import { hermesLoginVersion, onHermesLoginChange } from './hermesLogin'

export type SideChatContextMode = 'snippet' | 'branch'

export interface SideChatAnchor {
  messageId?: string
  storedRowId?: number
  quote: string
  messageText?: string
  role?: 'user' | 'bot'
  sourceSessionId?: string
  canBranch?: boolean
}

export interface SideChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: number
  tools?: MuseToolCallView[]
  streaming?: boolean
}

export interface OpenSideChatOptions {
  botId: string
  accountId: string
  anchor?: SideChatAnchor
  /** Keep existing conversation if already open for the same bot without a new anchor. */
  preserveIfSameBot?: boolean
}

interface SideChatState {
  open: boolean
  botId: string | null
  accountId: string | null
  loginVersion: number
  generation: number
  anchor?: SideChatAnchor
  contextMode: SideChatContextMode
  sessionId?: string
  promoted: boolean
  messages: SideChatMessage[]
  streaming: boolean
  branching: boolean
  activeRequestId?: string
  activeAssistantId?: string
  draft: string
  error?: string
  notice?: string
  focusTick: number

  openSideChat: (options: OpenSideChatOptions) => void
  closeSideChat: () => void
  clearSideChat: () => void
  clearAnchor: () => void
  setContextMode: (mode: SideChatContextMode) => void
  setDraft: (draft: string) => void
  sendMessage: (rawText?: string) => Promise<boolean>
  stopStreaming: () => Promise<void>
  promoteSession: () => Promise<string | undefined>
  resetForTests: () => void
}

const MAX_SNIPPET_CHARS = 4_000
const MAX_MESSAGE_CONTEXT_CHARS = 4_000
const MAX_WHOLE_MESSAGE_CHARS = 6_000

function clipText(value: string, max: number): string {
  const trimmed = value.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, max - 1).trimEnd()}…`
}

export function buildSideChatPrompt(
  question: string,
  anchor: SideChatAnchor | undefined,
  contextMode: SideChatContextMode,
  isFirstTurn: boolean
): string {
  const cleanQuestion = question.trim()
  if (!isFirstTurn || contextMode === 'branch' || !anchor) {
    return cleanQuestion
  }
  const quote = clipText(anchor.quote, MAX_SNIPPET_CHARS)
  const fullMessage = anchor.messageText?.trim()
  const hasDistinctContext = Boolean(
    fullMessage &&
    fullMessage.length > quote.length + 24 &&
    fullMessage !== anchor.quote.trim()
  )
  const lines: string[] = [
    '[Side Chat Context — answer concisely and directly based on the referenced excerpt below]'
  ]
  if (hasDistinctContext && fullMessage) {
    lines.push('', 'Referenced message excerpt:', '```', clipText(fullMessage, MAX_MESSAGE_CONTEXT_CHARS), '```')
    lines.push('', 'Selected passage:', '>', quote.replace(/\n/g, '\n> '))
  } else if (quote) {
    lines.push('', 'Referenced passage:', '```', clipText(anchor.quote, MAX_WHOLE_MESSAGE_CHARS), '```')
  }
  lines.push('', 'User question:', cleanQuestion)
  return lines.join('\n')
}

export function deriveSideChatTitle(messages: readonly SideChatMessage[], anchor?: SideChatAnchor): string {
  const firstUser = messages.find((m) => m.role === 'user' && m.text.trim())?.text.trim()
  const seed = firstUser || anchor?.quote.trim() || '侧边追问'
  const singleLine = seed.replace(/\s+/g, ' ').trim()
  return singleLine.length > 48 ? `${singleLine.slice(0, 47).trimEnd()}…` : singleLine
}

function bestEffortStop(accountId: string | null, requestId: string | undefined): void {
  if (!accountId || !requestId) return
  void getBridge()?.hermes?.rpc({
    accountId,
    op: 'sideChatStop',
    requestId
  }).catch(() => undefined)
}

function bestEffortDeleteTempSession(
  accountId: string | null,
  sessionId: string | undefined,
  promoted: boolean,
  loginVersion: number
): void {
  if (!accountId || !sessionId || promoted) return
  if (hermesLoginVersion(accountId) !== loginVersion) return
  void getBridge()?.hermes?.rpc({
    accountId,
    op: 'deleteSession',
    sessionId
  }).catch(() => undefined)
}

function sameAnchor(a: SideChatAnchor | undefined, b: SideChatAnchor | undefined): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.messageId === b.messageId &&
    a.storedRowId === b.storedRowId &&
    a.quote === b.quote &&
    a.sourceSessionId === b.sourceSessionId
  )
}

let eventsSubscribed = false
let unsubscribeHermesEvents: (() => void) | undefined
let unsubscribeLoginEvents: (() => void) | undefined

function handleSideChatEvent(event: HermesMainEvent): void {
  if (event.type !== 'sideChatStream') return
  const state = useSideChatStore.getState()
  if (
    !state.open ||
    !state.activeRequestId ||
    state.activeRequestId !== event.requestId ||
    state.accountId !== event.accountId ||
    hermesLoginVersion(event.accountId) !== state.loginVersion
  ) {
    return
  }

  useSideChatStore.setState((current) => {
    if (current.activeRequestId !== event.requestId) return current
    const assistantId = current.activeAssistantId || event.messageId
    const existingIndex = current.messages.findIndex((m) => m.id === assistantId)
    const nextMessage: SideChatMessage = {
      id: assistantId,
      role: 'assistant',
      text: event.text,
      createdAt: existingIndex >= 0 ? current.messages[existingIndex]!.createdAt : Date.now(),
      ...(event.tools?.length ? { tools: event.tools } : {}),
      streaming: !event.done
    }
    const messages = existingIndex >= 0
      ? current.messages.map((m, i) => (i === existingIndex ? nextMessage : m))
      : [...current.messages, nextMessage]
    return {
      messages,
      activeAssistantId: assistantId,
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      ...(event.done ? { streaming: false } : {})
    }
  })
}

export function ensureSideChatEventSubscription(): void {
  if (eventsSubscribed) return
  const bridge = getBridge()?.hermes
  if (bridge?.onEvent) {
    unsubscribeHermesEvents = bridge.onEvent(handleSideChatEvent)
    eventsSubscribed = true
  }
  if (!unsubscribeLoginEvents) {
    unsubscribeLoginEvents = onHermesLoginChange((changed, recovery) => {
      const state = useSideChatStore.getState()
      if (!state.accountId || !changed(state.accountId)) return
      if (recovery) {
        useSideChatStore.setState({ loginVersion: hermesLoginVersion(state.accountId) })
        return
      }
      bestEffortStop(state.accountId, state.activeRequestId)
      useSideChatStore.setState({
        open: false,
        botId: null,
        accountId: null,
        loginVersion: 0,
        generation: state.generation + 1,
        anchor: undefined,
        contextMode: 'snippet',
        sessionId: undefined,
        promoted: false,
        messages: [],
        streaming: false,
        branching: false,
        activeRequestId: undefined,
        activeAssistantId: undefined,
        draft: '',
        error: undefined,
        notice: undefined
      })
    })
  }
}

export const useSideChatStore = create<SideChatState>((set, get) => ({
  open: false,
  botId: null,
  accountId: null,
  loginVersion: 0,
  generation: 0,
  anchor: undefined,
  contextMode: 'snippet',
  sessionId: undefined,
  promoted: false,
  messages: [],
  streaming: false,
  branching: false,
  activeRequestId: undefined,
  activeAssistantId: undefined,
  draft: '',
  error: undefined,
  notice: undefined,
  focusTick: 0,

  openSideChat(options) {
    ensureSideChatEventSubscription()
    const current = get()
    const nextLogin = hermesLoginVersion(options.accountId)
    const isSameBot =
      current.open &&
      current.botId === options.botId &&
      current.accountId === options.accountId &&
      current.loginVersion === nextLogin

    // If re-opening for the same bot without a new anchor (e.g. header button or Cmd+L),
    // keep the active side thread intact and just focus it.
    if (isSameBot && options.preserveIfSameBot && !options.anchor) {
      set({ focusTick: current.focusTick + 1 })
      return
    }

    // If the user clicks Side Chat on the exact same anchor while already open, just focus.
    if (isSameBot && options.anchor && sameAnchor(current.anchor, options.anchor)) {
      set({ focusTick: current.focusTick + 1 })
      return
    }

    // Replacing an existing side chat: stop any in-flight stream and clean up temp session.
    bestEffortStop(current.accountId, current.activeRequestId)
    bestEffortDeleteTempSession(current.accountId, current.sessionId, current.promoted, current.loginVersion)

    set({
      open: true,
      botId: options.botId,
      accountId: options.accountId,
      loginVersion: nextLogin,
      generation: current.generation + 1,
      anchor: options.anchor,
      contextMode: 'snippet',
      sessionId: undefined,
      promoted: false,
      messages: [],
      streaming: false,
      branching: false,
      activeRequestId: undefined,
      activeAssistantId: undefined,
      draft: '',
      error: undefined,
      notice: undefined,
      focusTick: current.focusTick + 1
    })
  },

  closeSideChat() {
    const current = get()
    bestEffortStop(current.accountId, current.activeRequestId)
    bestEffortDeleteTempSession(current.accountId, current.sessionId, current.promoted, current.loginVersion)
    set({
      open: false,
      botId: null,
      accountId: null,
      loginVersion: 0,
      generation: current.generation + 1,
      anchor: undefined,
      contextMode: 'snippet',
      sessionId: undefined,
      promoted: false,
      messages: [],
      streaming: false,
      branching: false,
      activeRequestId: undefined,
      activeAssistantId: undefined,
      draft: '',
      error: undefined,
      notice: undefined
    })
  },

  clearSideChat() {
    const current = get()
    bestEffortStop(current.accountId, current.activeRequestId)
    bestEffortDeleteTempSession(current.accountId, current.sessionId, current.promoted, current.loginVersion)
    set({
      generation: current.generation + 1,
      anchor: undefined,
      contextMode: 'snippet',
      sessionId: undefined,
      promoted: false,
      messages: [],
      streaming: false,
      branching: false,
      activeRequestId: undefined,
      activeAssistantId: undefined,
      draft: '',
      error: undefined,
      notice: undefined,
      focusTick: current.focusTick + 1
    })
  },

  clearAnchor() {
    const current = get()
    if (current.messages.length > 0 || current.streaming || current.branching) return
    set({
      anchor: undefined,
      contextMode: 'snippet'
    })
  },

  setContextMode(mode) {
    const current = get()
    if (current.messages.length > 0 || current.streaming || current.branching) return
    if (mode === 'branch' && !current.anchor?.canBranch) return
    set({ contextMode: mode, error: undefined })
  },

  setDraft(draft) {
    set({ draft })
  },

  async sendMessage(rawText) {
    ensureSideChatEventSubscription()
    const state = get()
    if (!state.open || !state.accountId || !state.botId) return false
    if (state.streaming || state.branching) return false

    const text = (rawText ?? state.draft).trim()
    if (!text) return false

    const bridge = getBridge()?.hermes
    if (!bridge?.rpc) {
      set({ error: 'Hermes 连接不可用，请检查网关状态' })
      return false
    }

    const accountId = state.accountId
    const loginVersion = state.loginVersion
    if (hermesLoginVersion(accountId) !== loginVersion) {
      set({ error: 'Hermes 登录状态已变更，请重新打开侧边追问' })
      return false
    }

    const generation = state.generation
    const isCurrent = () => {
      const latest = get()
      return (
        latest.open &&
        latest.generation === generation &&
        latest.accountId === accountId &&
        hermesLoginVersion(accountId) === loginVersion
      )
    }

    const isFirstTurn = state.messages.length === 0
    const userMsgId = createId('sc_u')
    const assistantMsgId = createId('sc_a')
    const requestId = createId('sc_req')
    const userMessage: SideChatMessage = {
      id: userMsgId,
      role: 'user',
      text,
      createdAt: Date.now()
    }
    const placeholderAssistant: SideChatMessage = {
      id: assistantMsgId,
      role: 'assistant',
      text: '',
      createdAt: Date.now(),
      streaming: true
    }

    const needsBranch = Boolean(
      isFirstTurn &&
      state.contextMode === 'branch' &&
      !state.sessionId &&
      state.anchor?.canBranch &&
      state.anchor.sourceSessionId
    )

    set({
      messages: [...state.messages, userMessage, placeholderAssistant],
      draft: rawText === undefined ? '' : state.draft,
      streaming: true,
      branching: needsBranch,
      activeRequestId: requestId,
      activeAssistantId: assistantMsgId,
      error: undefined,
      notice: undefined
    })

    let targetSessionId = state.sessionId
    if (needsBranch && state.anchor?.sourceSessionId) {
      try {
        const branchRes = await bridge.rpc({
          accountId,
          op: 'branchStoredSession',
          parentSessionId: state.anchor.sourceSessionId,
          ...(state.anchor.storedRowId !== undefined ? { throughMessageId: state.anchor.storedRowId } : {}),
          title: '侧边追问'
        })
        const branchedId = branchRes?.ok
          ? (branchRes.data as { sessionId?: string } | undefined)?.sessionId
          : undefined
        if (!isCurrent()) {
          if (branchedId) bestEffortDeleteTempSession(accountId, branchedId, false, loginVersion)
          return false
        }
        if (!branchRes?.ok || !branchedId) {
          const message = !branchRes?.ok && branchRes?.message ? branchRes.message : '继承完整上下文失败，请改用轻量片段重试'
          set((cur) => ({
            messages: cur.messages.filter((m) => m.id !== userMsgId && m.id !== assistantMsgId),
            draft: cur.draft || text,
            streaming: false,
            branching: false,
            activeRequestId: undefined,
            activeAssistantId: undefined,
            error: message
          }))
          return false
        }
        targetSessionId = branchedId
        set({ sessionId: branchedId, branching: false })
      } catch (error) {
        if (!isCurrent()) return false
        set((cur) => ({
          messages: cur.messages.filter((m) => m.id !== userMsgId && m.id !== assistantMsgId),
          draft: cur.draft || text,
          streaming: false,
          branching: false,
          activeRequestId: undefined,
          activeAssistantId: undefined,
          error: error instanceof Error ? error.message : '继承完整上下文失败，请重试'
        }))
        return false
      }
    }

    const promptText = buildSideChatPrompt(text, state.anchor, state.contextMode, isFirstTurn)
    const title = isFirstTurn ? `侧边追问 · ${deriveSideChatTitle([userMessage], state.anchor)}` : undefined

    try {
      const response = await bridge.rpc({
        accountId,
        op: 'sideChatSend',
        requestId,
        text: promptText,
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        ...(title ? { title } : {})
      })

      if (!isCurrent()) {
        const createdId = response?.ok
          ? (response.data as { sessionId?: string } | undefined)?.sessionId
          : response?.sessionId
        if (createdId && !targetSessionId) {
          bestEffortDeleteTempSession(accountId, createdId, false, loginVersion)
        }
        return false
      }

      if (!response?.ok) {
        const createdId = response?.sessionId
        const isAborted = response?.code === 'aborted'
        set((cur) => {
          const updatedMessages = cur.messages
            .map((m) => (m.id === assistantMsgId ? { ...m, streaming: false } : m))
            .filter((m) => !(m.id === assistantMsgId && !m.text.trim() && !m.tools?.length))
          return {
            messages: isAborted
              ? updatedMessages
              : updatedMessages.filter((m) => m.id !== userMsgId || updatedMessages.some((x) => x.id === assistantMsgId)),
            ...(createdId ? { sessionId: createdId } : {}),
            draft: !isAborted && !cur.draft && !updatedMessages.some((x) => x.id === assistantMsgId) ? text : cur.draft,
            streaming: false,
            branching: false,
            activeRequestId: undefined,
            activeAssistantId: undefined,
            error: isAborted ? undefined : (response?.message || '侧边追问发送失败，请重试')
          }
        })
        return false
      }

      const data = (response.data ?? {}) as { messageId?: string; sessionId?: string; text?: string; tools?: MuseToolCallView[] }
      set((cur) => {
        const messages = cur.messages.map((m) =>
          m.id === assistantMsgId
            ? {
                ...m,
                text: data.text !== undefined && data.text !== '' ? data.text : m.text,
                ...(data.tools?.length ? { tools: data.tools } : {}),
                streaming: false
              }
            : m
        )
        return {
          messages,
          ...(data.sessionId ? { sessionId: data.sessionId } : {}),
          streaming: false,
          branching: false,
          activeRequestId: undefined,
          activeAssistantId: undefined,
          error: undefined
        }
      })
      return true
    } catch (error) {
      if (!isCurrent()) return false
      set((cur) => ({
        messages: cur.messages
          .map((m) => (m.id === assistantMsgId ? { ...m, streaming: false } : m))
          .filter((m) => !(m.id === assistantMsgId && !m.text.trim())),
        streaming: false,
        branching: false,
        activeRequestId: undefined,
        activeAssistantId: undefined,
        error: error instanceof Error ? error.message : '侧边追问发送失败，请重试'
      }))
      return false
    }
  },

  async stopStreaming() {
    const state = get()
    if (!state.streaming || !state.accountId || !state.activeRequestId) return
    const { accountId, activeRequestId, activeAssistantId } = state
    bestEffortStop(accountId, activeRequestId)
    set((cur) => ({
      streaming: false,
      branching: false,
      activeRequestId: undefined,
      activeAssistantId: undefined,
      messages: cur.messages
        .map((m) => (m.id === activeAssistantId ? { ...m, streaming: false } : m))
        .filter((m) => !(m.id === activeAssistantId && !m.text.trim() && !m.tools?.length))
    }))
  },

  async promoteSession() {
    const state = get()
    if (!state.open || !state.accountId || !state.sessionId) return undefined
    if (state.promoted) return state.sessionId
    const { accountId, sessionId, loginVersion, messages, anchor } = state
    set({ promoted: true, notice: '已保留到历史会话，关闭不会删除' })
    const bridge = getBridge()?.hermes
    if (bridge?.rpc && hermesLoginVersion(accountId) === loginVersion) {
      const title = deriveSideChatTitle(messages, anchor)
      void bridge.rpc({
        accountId,
        op: 'updateSession',
        sessionId,
        title
      }).catch(() => undefined)
    }
    return sessionId
  },

  resetForTests() {
    unsubscribeHermesEvents?.()
    unsubscribeHermesEvents = undefined
    eventsSubscribed = false
    set({
      open: false,
      botId: null,
      accountId: null,
      loginVersion: 0,
      generation: 0,
      anchor: undefined,
      contextMode: 'snippet',
      sessionId: undefined,
      promoted: false,
      messages: [],
      streaming: false,
      branching: false,
      activeRequestId: undefined,
      activeAssistantId: undefined,
      draft: '',
      error: undefined,
      notice: undefined,
      focusTick: 0
    })
  }
}))

export function useSafeSideChatOpen(botId?: string): boolean {
  const read = () => {
    const state = useSideChatStore.getState()
    return Boolean(state.open && (botId === undefined || state.botId === botId))
  }
  const [open, setOpen] = useState(read)
  useEffect(() => {
    setOpen(read())
    return useSideChatStore.subscribe(() => {
      setOpen(read())
    })
  }, [botId])
  const live = read()
  return open === live ? open : live
}
