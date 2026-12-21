import type { ChatMessage } from '@/types'
import { isRelayRoundAwaitingReply, pendingRelayRound, RELAY_WAIT_TTL_MS } from '@/lib/hermesRelayPending'
import { useBotStore } from './botStore'
import { useHermesSessionActivity } from './hermesSessionActivity'

export { isRelayRoundAwaitingReply, pendingRelayRound, RELAY_WAIT_TTL_MS }

/** Starts a single wake-up timer that bumps relayClockTick when the earliest pending round expires. */
export function startHermesRelayWaitExpiry(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let scheduledDue = Infinity
  const schedule = (messagesByBot: Record<string, ChatMessage[]>) => {
    clearTimeout(timer)
    timer = undefined
    const now = Date.now()
    let earliestDue = Infinity
    for (const list of Object.values(messagesByBot)) {
      const round = pendingRelayRound(list, now)
      if (round) earliestDue = Math.min(earliestDue, round.at + RELAY_WAIT_TTL_MS)
    }
    if (scheduledDue <= now && earliestDue > scheduledDue) {
      useHermesSessionActivity.getState().bumpRelayClockTick()
    }
    scheduledDue = earliestDue
    if (!Number.isFinite(earliestDue)) return
    const delay = Math.min(2_147_483_647, Math.max(0, earliestDue - Date.now()) + 50)
    timer = setTimeout(() => {
      scheduledDue = Infinity
      useHermesSessionActivity.getState().bumpRelayClockTick()
      schedule(useBotStore.getState().messages)
    }, delay)
  }
  const wake = () => {
    if (typeof document !== 'undefined' && document.hidden) return
    schedule(useBotStore.getState().messages)
  }
  const unsubscribe = useBotStore.subscribe((state, previous) => {
    if (state.messages !== previous.messages) schedule(state.messages)
  })
  if (typeof window !== 'undefined') window.addEventListener('focus', wake)
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', wake)
  schedule(useBotStore.getState().messages)
  return () => {
    clearTimeout(timer)
    unsubscribe()
    if (typeof window !== 'undefined') window.removeEventListener('focus', wake)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', wake)
  }
}
