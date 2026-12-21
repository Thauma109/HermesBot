import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import { getBridge } from '@/lib/bridge'
import { holdSelectionProbesWhile, useBotStore } from '@/store/botStore'
import { hermesLoginVersion, isHermesAuthExpired } from '@/store/hermesLogin'
import type { BotAccount } from '@/types'

const live = (a: BotAccount) => !a.connectionGate && (a.status === 'online' || a.status === 'busy' || a.status === 'attention')

function isApiKeyAccountRow(row: { signedIn?: boolean; authMode?: string; baseUrl?: string; hasApiKey?: boolean } | undefined): boolean {
  return Boolean(
    row?.signedIn &&
    (row.authMode === 'api-key' || (row.authMode === undefined && row.baseUrl && typeof row.hasApiKey === 'boolean'))
  )
}

// Recover the foreground API-Key account after a network edge or a failed initial probe.
// A successful verification always precedes enabling the composer.
export function startApiKeyRecovery(): () => void {
  if (typeof window === 'undefined' || !window.addEventListener) return () => {}
  // The offline edge outlives the recovery ticket if the user really changes rows.
  let offline: { accountId?: string } | undefined
  let ticket: { bot: string; id: string; ready: Promise<void>; failedStartup: boolean } | undefined
  let flight: { id: string; done?: Promise<void> } | undefined
  let disposed = false
  let networkDown = false
  let resumeVersion = 0
  const releaseSelectionHold = holdSelectionProbesWhile(id => offline?.accountId === id || ticket?.id === id)
  const read = useBotStore.getState
  const selection = () => read().bots.find(b => b.id === read().selectedBotId && b.platformId === 'hermes')
  const first = selection()
  let startup = first && { bot: first.id, id: first.activeAccountId, phase: 'initial' as 'initial' | 'pending' | 'failed', online: false }
  const unsubscribe = useBotStore.subscribe((s, prev) => {
    if (startup) {
      const b = selection(), a = s.accounts[startup.id]
      if (!a || b?.id !== startup.bot || b.activeAccountId !== startup.id || a.connectionGate === 'manual') {
        startup = undefined
      } else if (a.pending && !prev.accounts[a.id]?.pending) {
        if (startup.phase !== 'initial') startup = undefined
        else startup.phase = 'pending'
      } else if (startup.phase === 'pending' && prev.accounts[a.id]?.pending && !a.pending) {
        if (a.status !== 'error') startup = undefined
        else {
          startup.phase = 'failed'
          if (startup.online) queueMicrotask(() => { if (startup?.phase === 'failed' && startup.online) void recover() })
        }
      }
    }
    if (!ticket || (s.selectedBotId === prev.selectedBotId && s.bots === prev.bots && s.accounts === prev.accounts)) return
    const b = selection(), a = s.accounts[ticket.id]
    if (b?.id !== ticket.bot || b.activeAccountId !== ticket.id || !a || a.connectionGate === 'manual' ||
        (a.connectionGate === 'unverified' && !ticket.failedStartup) || (a.pending && !prev.accounts[ticket.id]?.pending && flight?.id !== a.id)) ticket = undefined
  })
  const unsubscribeLogin = hermesAdapter.subscribe(e => {
    if (e.type === 'login') {
      if (ticket?.id === e.accountId) ticket = undefined
      if (startup?.id === e.accountId) startup = undefined
    }
  })
  const armRecovery = (failedStartup = false) => {
    const edge: { accountId?: string } = {}
    offline = edge
    ticket = undefined // invalidates even a live reply from the preceding network
    const b = selection(), a = b && read().accounts[b.activeAccountId]
    if (!b || !a || a.platformId !== 'hermes' || (a.pending && flight?.id !== a.id) || (!failedStartup && !live(a) && a.connectionGate !== 'network-lost')) return
    startup = undefined
    const t = { bot: b.id, id: a.id, ready: Promise.resolve(), failedStartup }
    ticket = t
    edge.accountId = a.id
    t.ready = (async () => {
      // This IPC lists local account metadata only. Current API-Key records omit authMode;
      // metadata includes a base URL and a boolean hasApiKey (anonymous gateways: false).
      const rows = await getBridge()?.hermes?.listAccounts()
      if (ticket !== t) return
      const row = rows?.find(r => r.accountId === t.id)
      const current = read().accounts[t.id]
      if (!isApiKeyAccountRow(row) || !current) { edge.accountId = undefined; ticket = undefined; return }
      // A send can report a transport error while metadata is in flight: the observed
      // live → OS-offline edge, not that error, is the evidence for this ticket.
      useBotStore.setState(s => ({ accounts: { ...s.accounts, [t.id]: {
        ...current, status: 'offline', statusDetail: undefined, connectionGate: 'network-lost'
      } } }))
    })().catch(() => { edge.accountId = undefined; if (ticket === t) ticket = undefined })
  }
  const onOffline = () => {
    if (networkDown) return
    networkDown = true
    resumeVersion += 1
    if (startup) startup.online = false
    armRecovery()
  }
  const recover = async (waking = false) => {
    if (startup && startup.phase !== 'initial' && !ticket) {
      startup.online = true
      if (startup.phase === 'failed') {
        startup = undefined
        armRecovery(true)
      }
    }
    if (!offline) return
    const t = ticket
    // A wake probe can run before Wi-Fi is usable. Keep the actual online
    // edge armed until that probe succeeds, even if online races the reply.
    if (!waking || !t) offline = undefined
    if (!t) return
    await t.ready
    if (flight?.id === t.id) await flight.done
    const current = read().accounts[t.id]
    if (ticket !== t || current?.connectionGate !== 'network-lost' || current.pending) return
    const f: NonNullable<typeof flight> = { id: t.id }
    flight = f
    try {
      f.done = read().connectAccount(t.id, 'auto', () => ticket === t)
      await f.done
    } finally {
      if (flight === f) flight = undefined
      if (ticket === t && (!waking || read().accounts[t.id]?.connectionGate !== 'network-lost')) {
        ticket = undefined
        offline = undefined
      }
    }
  }
  const onOnline = () => { networkDown = false; void recover() }
  const onSystemResume = () => {
    if (globalThis.navigator?.onLine === false) return
    // Keep the foreground retry ticket separate from the OS network state.
    networkDown = false
    const hadPendingRecovery = Boolean(offline || (startup && startup.phase !== 'initial' && !ticket))
    if (hadPendingRecovery) void recover(true)
    const ticketId = ticket?.id
    // Unlock following resume shares the same network generation. A second
    // notification must not invalidate the only pending account probe.
    const version = resumeVersion
    const state = read()
    const selectedId = selection()?.activeAccountId
    const eligible = (id: string, acc: BotAccount | undefined) => Boolean(
      acc &&
      acc.platformId === 'hermes' &&
      !acc.pending &&
      !acc.gatewaySignedOut &&
      acc.connectionGate !== 'manual' &&
      !isHermesAuthExpired(id) &&
      (acc.status === 'error' || acc.status === 'offline')
    )
    const candidates = Object.entries(state.accounts)
      .filter(([id, acc]) => id !== ticketId && eligible(id, acc))
      .map(([id]) => id)
      .sort((a, b) => Number(b === selectedId) - Number(a === selectedId))
    if (!candidates.length) return
    void (async () => {
      const rows = await getBridge()?.hermes?.listAccounts().catch(() => undefined)
      if (disposed || networkDown || version !== resumeVersion || !rows?.length) return
      for (const id of candidates) {
        if (disposed || networkDown || version !== resumeVersion) return
        if (ticket?.id === id) continue
        const current = read().accounts[id]
        if (!eligible(id, current)) continue
        const row = rows.find(r => r.accountId === id)
        if (!isApiKeyAccountRow(row)) continue
        const loginVersion = hermesLoginVersion(id)
        void read().connectAccount(
          id,
          'auto',
          () => !disposed && !networkDown && version === resumeVersion && hermesLoginVersion(id) === loginVersion
        )
      }
    })()
  }
  window.addEventListener('offline', onOffline)
  window.addEventListener('online', onOnline)
  window.addEventListener('hermes:system-resume', onSystemResume)
  return () => {
    disposed = true
    resumeVersion += 1
    ticket = undefined
    startup = undefined
    window.removeEventListener('offline', onOffline)
    window.removeEventListener('online', onOnline)
    window.removeEventListener('hermes:system-resume', onSystemResume)
    releaseSelectionHold(); unsubscribeLogin(); unsubscribe()
  }
}
