import { isVisibleHermesBot } from '@/lib/selectors'
import { holdSelectionProbesWhile, useBotStore } from '@/store/botStore'
import type { subscribeHermesProfileSync } from './hermesProfiles'
import { hermesLoginVersion, isHermesAuthExpired } from '@/store/hermesLogin'

// Prefer a gateway with no active work. A lone gateway can still use every slot.
export function gatewayQueue(limit: number) {
  const waiting: { group: string; start: () => void }[] = []
  const active = new Map<string, number>()
  let running = 0
  function pump() {
    while (running < limit && waiting.length) {
      const index = waiting.findIndex(item => !active.has(item.group))
      const [item] = waiting.splice(Math.max(index, 0), 1)
      running++
      active.set(item.group, (active.get(item.group) ?? 0) + 1)
      item.start()
    }
  }
  function add<T>(group: string, run: () => Promise<T>) {
    return new Promise<T>((resolve, reject) => {
      waiting.push({ group, start: async () => {
        try { resolve(await run()) }
        catch (error) { reject(error) }
        finally {
          running--
          const count = active.get(group)! - 1
          if (count) active.set(group, count)
          else active.delete(group)
          pump()
        }
      } })
    })
  }
  return { add, pump }
}

// Probes already in IPC still occupy slots if the renderer effect remounts.
const connectionQueue = gatewayQueue(3)
const probingStartup = new Set<string>()

export function startGatewayConnections(subscribeProfiles?: typeof subscribeHermesProfileSync) {
  const queue = connectionQueue
  const initial = useBotStore.getState()
  const groups = new Map<string, string>()
  const visible = new Set<string>()
  const missing = new Set<string>()
  for (const bot of initial.bots) {
    if (bot.platformId !== 'hermes') continue
    for (const id of bot.accountIds) {
      if (isVisibleHermesBot(bot, initial.accounts)) visible.add(id)
      if (bot.hermesProfileMissing) missing.add(id)
      if (bot.hermesFace?.group) groups.set(id, bot.hermesFace.group)
    }
  }

  const RETRY_DELAYS_MS = [2_500, 6_000, 15_000] as const
  let stopped = false
  let wake = 0
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const waitingForProbe = new Map<string, { version: number; attempt: number }>()
  const startup = new Set<string>()
  const probeSeq = new Map<string, number>()
  const nextSeq = (id: string) => {
    const seq = (probeSeq.get(id) ?? 0) + 1
    probeSeq.set(id, seq)
    return seq
  }
  const clearTimer = (id: string) => {
    const timer = timers.get(id)
    if (timer) {
      clearTimeout(timer)
      timers.delete(id)
    }
  }
  const eligible = (id: string) => {
    const state = useBotStore.getState()
    const acc = state.accounts[id]
    return acc && !acc.pending && !acc.gatewaySignedOut && acc.connectionGate !== 'manual' && !isHermesAuthExpired(id) &&
      (acc.status === 'error' || acc.status === 'offline' || Boolean(acc.connectionGate)) &&
      state.bots.some(b => b.hermesFace && b.accountIds.includes(id) && isVisibleHermesBot(b, state.accounts))
  }
  const scheduleRetry = (id: string, edge: number, version: number, attempt: number, seq: number) => {
    const delay = RETRY_DELAYS_MS[attempt]
    if (delay === undefined) return
    const current = () =>
      !stopped &&
      edge === wake &&
      version === hermesLoginVersion(id) &&
      probeSeq.get(id) === seq &&
      eligible(id)
    if (!current() || useBotStore.getState().accounts[id]?.status !== 'error') return
    clearTimer(id)
    timers.set(id, setTimeout(() => {
      timers.delete(id)
      if (!current()) return
      reconnect(id, attempt + 1)
      queue.pump()
    }, delay))
  }
  // A second wake replaces the intent of a queued probe without taking a second slot.
  const queued = new Map<string, { edge: number; version: number; attempt: number }>()
  const reconnect = (id: string, attempt = 0) => {
    if (startup.has(id) || !eligible(id)) return
    clearTimer(id)
    const pending = queued.has(id)
    queued.set(id, { edge: wake, version: hermesLoginVersion(id), attempt })
    if (pending) return
    void queue.add(groups.get(id) ?? id, async () => {
      const ticket = queued.get(id)!
      queued.delete(id)
      const current = () => !stopped && ticket.edge === wake &&
        ticket.version === hermesLoginVersion(id) && eligible(id)
      if (!current()) return
      const seq = nextSeq(id)
      await useBotStore.getState().connectAccount(id, 'auto').catch(() => undefined)
      scheduleRetry(id, ticket.edge, ticket.version, ticket.attempt, seq)
    })
  }
  const selected = initial.bots.find(b => b.id === initial.selectedBotId)?.activeAccountId
  const first = Object.values(initial.accounts).filter(a => a.platformId === 'hermes' && !a.pending &&
    (!missing.has(a.id) || visible.has(a.id)))
  first.sort((a, b) => Number(b.id === selected) - Number(a.id === selected))
  for (const { id } of first) {
    startup.add(id)
    const version = hermesLoginVersion(id)
    const edge = wake
    void queue.add(groups.get(id) ?? id, async () => {
      startup.delete(id)
      if (stopped || version !== hermesLoginVersion(id) || isHermesAuthExpired(id)) return
      const seq = nextSeq(id)
      probingStartup.add(id)
      try { await initial.connectAccount(id, 'auto').catch(() => undefined) }
      finally { probingStartup.delete(id) }
      scheduleRetry(id, edge, version, 0, seq)
    })
  }
  queue.pump()

  const reset = () => {
    wake++
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    waitingForProbe.clear()
  }
  // An online edge can precede the failure of the old probe. Wait until the
  // store releases pending and re-check manual disconnects and expired logins.
  const unsubscribe = useBotStore.subscribe((state, previous) => {
    if (!waitingForProbe.size || state.accounts === previous.accounts) return
    for (const [id, { version, attempt }] of waitingForProbe) {
      if (state.accounts[id]?.pending) continue
      waitingForProbe.delete(id)
      if (version === hermesLoginVersion(id)) reconnect(id, attempt)
    }
    queue.pump()
  })
  const recover = () => {
    reset()
    const state = useBotStore.getState()
    const selectedId = state.bots.find(b => b.id === state.selectedBotId)?.activeAccountId
    const bots = state.bots.filter(b => b.hermesFace && isVisibleHermesBot(b, state.accounts))
    for (const bot of bots) {
      if (bot.hermesFace?.group) for (const id of bot.accountIds) groups.set(id, bot.hermesFace.group)
    }
    const ids = new Set(bots.flatMap(b => b.accountIds))
    for (const id of [...ids].sort((a, b) => Number(b === selectedId) - Number(a === selectedId))) {
      if (state.accounts[id]?.pending) waitingForProbe.set(id, { version: hermesLoginVersion(id), attempt: 0 })
      else reconnect(id)
    }
    queue.pump()
  }
  const hasCurrentQueued = (id: string) => {
    const ticket = queued.get(id)
    return Boolean(ticket && ticket.edge === wake && ticket.version === hermesLoginVersion(id))
  }
  // A successful import can recover a failed startup without a network event.
  // Verify only returned profiles and let the next sync or wake retry failures.
  const stopProfiles = subscribeProfiles?.(({ group, accountIds }) => {
    const state = useBotStore.getState()
    for (const id of accountIds) {
      const account = state.accounts[id]
      if (account?.pending && probingStartup.has(id) && !waitingForProbe.has(id)) {
        waitingForProbe.set(id, { version: hermesLoginVersion(id), attempt: RETRY_DELAYS_MS.length })
        continue
      }
      if (!account || (account.status !== 'error' && account.status !== 'offline') ||
          hasCurrentQueued(id) || waitingForProbe.has(id)) continue
      clearTimer(id)
      groups.set(id, group)
      reconnect(id, RETRY_DELAYS_MS.length)
    }
    queue.pump()
  }, 'returned')
  const releaseSelection = holdSelectionProbesWhile(id => startup.has(id) || hasCurrentQueued(id))
  window.addEventListener('online', recover)
  window.addEventListener('offline', reset)
  window.addEventListener('hermes:system-resume', recover)
  return () => {
    stopped = true
    reset()
    unsubscribe()
    stopProfiles?.()
    releaseSelection()
    window.removeEventListener('online', recover)
    window.removeEventListener('offline', reset)
    window.removeEventListener('hermes:system-resume', recover)
  }
}
