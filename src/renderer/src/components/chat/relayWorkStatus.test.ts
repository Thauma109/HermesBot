import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@/types'
import { useBotStore } from '@/store/botStore'
import { mergeHydratedMessages } from '@/store/historyNormalizers'
import { hermesActivityLabel } from './hermesChatPresentation'
import { RelayRoundCard } from './RelayRoundCard'
import { RelayRoundDialog } from '@/components/hermes/RelayRoundDialog'
import { pendingRelayRound, RELAY_WAIT_TTL_MS, startHermesRelayWaitExpiry } from '@/store/hermesRelayWork'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'

vi.mock('@/store/botStore', async importOriginal => {
  const real = await importOriginal<typeof import('@/store/botStore')>()
  const current = real.useBotStore.getState
  return {
    ...real,
    useBotStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useBotStore
    )
  }
})

vi.mock('@/components/ui/Dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children: ReactNode }) => (open ? children : null)
}))

const base = { id: 'm1', botId: 'b', accountId: 'a', role: 'bot' as const, createdAt: 1 }

function round(at: number, overrides?: Partial<NonNullable<ChatMessage['relayRound']>>): ChatMessage {
  return {
    ...base,
    text: '',
    relayRound: {
      direction: 'sent',
      other: 'english',
      question: '用户问今天英语做什么',
      at,
      ...overrides
    }
  }
}

afterEach(() => {
  vi.useRealTimers()
})

it('reports a bot as working while a dispatched relay has no answer back', () => {
  const now = Date.now()
  expect(pendingRelayRound([round(now - 60_000)], now)?.other).toBe('english')
  expect(hermesActivityLabel([round(now - 60_000)], false, undefined, undefined, undefined, undefined, undefined, now)).toBe('等 english 回复')
})

it('drops the waiting state once the answer arrives, the round is notify-only/settled, or the round is stale', () => {
  const now = Date.now()
  expect(pendingRelayRound([round(now - 60_000, { answer: '答完了' })], now)).toBeUndefined()
  expect(pendingRelayRound([round(now - 60_000, { expectsReply: false })], now)).toBeUndefined()
  expect(pendingRelayRound([round(now - 60_000, { settled: true, status: '@english notified.' })], now)).toBeUndefined()
  expect(pendingRelayRound([round(now - 60_000, { direction: 'received' })], now)).toBeUndefined()
  expect(pendingRelayRound([round(now - RELAY_WAIT_TTL_MS - 1)], now)).toBeUndefined()
  expect(hermesActivityLabel([round(now - 60_000, { expectsReply: false })], false, undefined, undefined, undefined, undefined, undefined, now)).toBeUndefined()
  expect(hermesActivityLabel([round(now - 60_000, { settled: true })], false, undefined, undefined, undefined, undefined, undefined, now)).toBeUndefined()
})

it('keeps hard states ahead of the relay wait', () => {
  expect(hermesActivityLabel([round(Date.now())], false, 'waiting')).toBe('等待操作')
})

it('propagates relayRound settlement and removal through mergeHydratedMessages even when text and ids are unchanged', () => {
  const now = Date.now()
  const pending = round(now - 30_000)
  const existing = [pending]
  const settled = round(now - 30_000, { settled: true, expectsReply: false, status: '@english notified.' })
  const merged = mergeHydratedMessages(existing, [settled], undefined, true)
  expect(merged).not.toBe(existing)
  expect(merged[0]?.relayRound).toMatchObject({ settled: true, expectsReply: false, status: '@english notified.' })
  expect(pendingRelayRound(merged, now)).toBeUndefined()

  const clearedRemote: ChatMessage = { ...base, text: '' }
  const withReplyTo: ChatMessage = { ...settled, botReplyTo: { name: '助手A', isBot: true } }
  const cleared = mergeHydratedMessages([withReplyTo], [clearedRemote], undefined, true)
  expect(cleared[0]?.relayRound).toBeUndefined()
  expect(cleared[0]?.botReplyTo).toBeUndefined()
})

it('renders notify-only, failed, settled, and stale relay cards and dialogs accurately', () => {
  const now = Date.now()
  const notifyRound = round(now - 10_000, { expectsReply: false }).relayRound!
  const failedNotifyRound = round(now - 10_000, { expectsReply: false, settled: true, failed: true, status: 'target_offline' }).relayRound!
  const settledRound = round(now - 10_000, { settled: true, status: '@english finished without replying.' }).relayRound!
  const settledNoStatusRound = round(now - 10_000, { settled: true }).relayRound!
  const staleRound = round(now - RELAY_WAIT_TTL_MS - 60_000).relayRound!
  const activeRound = round(now - 10_000).relayRound!

  const notifyCardHtml = renderToStaticMarkup(createElement(RelayRoundCard, { rounds: [notifyRound] }))
  expect(notifyCardHtml).toContain('给 english 发了通知')
  expect(notifyCardHtml).not.toContain('对话了')

  const failedCardHtml = renderToStaticMarkup(createElement(RelayRoundCard, { rounds: [failedNotifyRound] }))
  expect(failedCardHtml).toContain('与 english 对话了 1 轮')

  const chatCardHtml = renderToStaticMarkup(createElement(RelayRoundCard, { rounds: [activeRound] }))
  expect(chatCardHtml).toContain('与 english 对话了 1 轮')

  const notifyDialogHtml = renderToStaticMarkup(createElement(RelayRoundDialog, { rounds: [notifyRound], open: true, onOpenChange: () => {} }))
  expect(notifyDialogHtml).toContain('已通知')
  expect(notifyDialogHtml).toContain('单向通知，无需回复')
  expect(notifyDialogHtml).not.toContain('等待对方回答')
  expect(notifyDialogHtml).not.toContain('还没有回来')
  expect(notifyDialogHtml).not.toContain('animate-pulse')

  const failedDialogHtml = renderToStaticMarkup(createElement(RelayRoundDialog, { rounds: [failedNotifyRound], open: true, onOpenChange: () => {} }))
  expect(failedDialogHtml).toContain('发送失败')
  expect(failedDialogHtml).toContain('target_offline')
  expect(failedDialogHtml).not.toContain('已通知')
  expect(failedDialogHtml).not.toContain('单向通知，无需回复')
  expect(failedDialogHtml).not.toContain('animate-pulse')

  const settledDialogHtml = renderToStaticMarkup(createElement(RelayRoundDialog, { rounds: [settledRound], open: true, onOpenChange: () => {} }))
  expect(settledDialogHtml).toContain('已结束')
  expect(settledDialogHtml).toContain('@english finished without replying.')
  expect(settledDialogHtml).not.toContain('等待对方回答')
  expect(settledDialogHtml).not.toContain('animate-pulse')

  const settledNoStatusHtml = renderToStaticMarkup(createElement(RelayRoundDialog, { rounds: [settledNoStatusRound], open: true, onOpenChange: () => {} }))
  expect(settledNoStatusHtml).toContain('已结束')
  expect(settledNoStatusHtml).toContain('对方未回复')
  expect(settledNoStatusHtml).not.toContain('未收到回复')

  const staleDialogHtml = renderToStaticMarkup(createElement(RelayRoundDialog, { rounds: [staleRound], open: true, onOpenChange: () => {} }))
  expect(staleDialogHtml).toContain('未收到回复')
  expect(staleDialogHtml).not.toContain('等待对方回答')
  expect(staleDialogHtml).not.toContain('animate-pulse')

  const activeDialogHtml = renderToStaticMarkup(createElement(RelayRoundDialog, { rounds: [activeRound], open: true, onOpenChange: () => {} }))
  expect(activeDialogHtml).toContain('等待对方回答')
  expect(activeDialogHtml).toContain('还没有回来')
  expect(activeDialogHtml).toContain('animate-pulse')

  // When bot messages moved on after an unanswered round, the dialog with botId clears waiting even within TTL.
  const prevMessages = useBotStore.getState().messages
  try {
    useBotStore.setState({ messages: { b: [round(now - 10_000), { ...base, id: 'm2', role: 'user', text: '继续聊别的' }] } })
    const movedOnHtml = renderToStaticMarkup(createElement(RelayRoundDialog, { rounds: [activeRound], botId: 'b', open: true, onOpenChange: () => {} }))
    expect(movedOnHtml).toContain('未收到回复')
    expect(movedOnHtml).not.toContain('等待对方回答')
    expect(movedOnHtml).not.toContain('animate-pulse')
  } finally {
    useBotStore.setState({ messages: prevMessages })
  }
})

it('automatically bumps relayClockTick once a pending relay hits RELAY_WAIT_TTL_MS, even if another bot updates right after the deadline', () => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
  const prevMessages = useBotStore.getState().messages
  const startTick = useHermesSessionActivity.getState().relayClockTick
  const stop = startHermesRelayWaitExpiry()
  try {
    useBotStore.setState({ messages: { b: [round(1_000_000)] } })
    expect(pendingRelayRound(useBotStore.getState().messages.b)).toBeDefined()
    vi.advanceTimersByTime(RELAY_WAIT_TTL_MS - 1_000)
    expect(useHermesSessionActivity.getState().relayClockTick).toBe(startTick)
    vi.advanceTimersByTime(1_100)
    expect(useHermesSessionActivity.getState().relayClockTick).toBe(startTick + 1)
    expect(pendingRelayRound(useBotStore.getState().messages.b)).toBeUndefined()

    // Simulate another bot's messages changing after bot b's deadline passed but before the +50ms timer fired.
    const t2 = Date.now()
    useBotStore.setState({ messages: { b: [round(t2)] } })
    const tickBefore = useHermesSessionActivity.getState().relayClockTick
    vi.advanceTimersByTime(RELAY_WAIT_TTL_MS + 10)
    useBotStore.setState(state => ({ messages: { ...state.messages, other: [{ ...base, id: 'o1', botId: 'other', text: 'ping' }] } }))
    expect(useHermesSessionActivity.getState().relayClockTick).toBe(tickBefore + 1)
    expect(pendingRelayRound(useBotStore.getState().messages.b)).toBeUndefined()
  } finally {
    stop()
    useBotStore.setState({ messages: prevMessages })
  }
})
