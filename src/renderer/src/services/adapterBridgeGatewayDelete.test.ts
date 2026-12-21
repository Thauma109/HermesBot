import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import type { Bot, BotAccount } from '@/types'
import { composerDrafts, composerScope, saveComposerDraft } from '@/components/chat/composerDrafts'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { startAdapterBridge } from './adapterBridge'

const { listeners, disk } = vi.hoisted(() => {
  const listeners = new Set<(event: HermesTurnEvent) => void>()
  const disk = new Map<string, string>()
  const localStorage = {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, value: string) => disk.set(key, value),
    removeItem: (key: string) => disk.delete(key)
  }
  vi.stubGlobal('localStorage', localStorage)
  vi.stubGlobal('document', { addEventListener() {} })
  vi.stubGlobal('window', { localStorage, addEventListener() {}, removeEventListener() {}, electron: { hermes: {
    onEvent(listener: (event: HermesTurnEvent) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  } } })
  return { listeners, disk }
})

const original = useBotStore.getState()
const emit = (event: HermesTurnEvent) => { for (const listener of listeners) listener(event) }
const deleted = (accountId: string) => emit({ type: 'login', accountId, signedIn: false, reason: 'delete' })
const account = (id: string): BotAccount => ({ id, platformId: 'hermes', displayName: id, handle: '', status: 'offline' })
const bot = (id: string, ...accountIds: string[]): Bot => ({
  id, name: id, emoji: '', description: '', platformId: 'hermes', groupId: 'g', accountIds,
  activeAccountId: accountIds[0]!, activeSessionId: 's', memory: [], notes: '', createdAt: 1, unread: 0
})
const primary = bot('primary', 'A')
const hidden = { ...bot('hidden', 'B'), hermesProfileMissing: true as const }
const keep = bot('keep', 'C')
const connect = vi.fn(async () => {})
let stop: () => void

beforeEach(() => {
  connect.mockClear()
  useBotStore.setState({
    bots: [primary, hidden, keep], groups: [{ id: 'g', name: 'test' }], selectedBotId: primary.id,
    accounts: { A: account('A'), B: account('B'), C: account('C') },
    messages: { primary: [], hidden: [], keep: [] }, connectAccount: connect
  })
  for (const row of [primary, hidden, keep]) saveComposerDraft(composerScope(row), row.id)
  stop = startAdapterBridge()
})
afterEach(() => {
  stop()
  for (const scope of composerDrafts.keys()) saveComposerDraft(scope, '')
  useBotStore.setState(original)
  flushWorkspacePersistence()
})

it('persists resumed deletion without a settings callback and preserves independent drafts', () => {
  deleted('A')
  stop()
  stop = startAdapterBridge()
  deleted('B')
  const state = useBotStore.getState()
  expect(state.bots).toEqual([keep])
  expect(state.selectedBotId).toBe(keep.id)
  expect(Object.keys(state.accounts)).toEqual(['C'])
  expect(state.messages).toEqual({ keep: [] })
  expect(JSON.parse(disk.get('hermes-bot-workspace-v1')!).state.bots).toEqual([keep])
  expect(JSON.parse(disk.get('hermes-composer-drafts-v1')!)).toEqual([[composerScope(keep), keep.id]])
  expect(connect).not.toHaveBeenCalled()
})

it('removes same-group multi-account bots and detaches deleted accounts without connecting survivors', () => {
  const same = bot('same', 'A', 'B')
  const mixed = bot('mixed', 'A', 'C')
  const survivingDraft = composerScope({ ...mixed, activeAccountId: 'C' })
  saveComposerDraft(survivingDraft, 'keep me')
  const independent = { ...account('C'), unread: 3 }
  useBotStore.setState(state => ({
    bots: [same, mixed, keep], selectedBotId: same.id, accounts: { ...state.accounts, C: independent }
  }))
  deleted('A')
  expect(useBotStore.getState().bots[0]).toMatchObject({ activeAccountId: 'B', accountIds: ['B'] })
  deleted('B')
  const state = useBotStore.getState()
  expect(state.bots.map(row => row.id)).toEqual(['mixed', 'keep'])
  expect(state.bots[0]).toMatchObject({ activeAccountId: 'C', accountIds: ['C'] })
  expect(Object.keys(state.accounts)).toEqual(['C'])
  expect(state.accounts.C).toEqual(independent)
  expect(composerDrafts.get(survivingDraft)).toBe('keep me')
  expect(connect).not.toHaveBeenCalled()
})

it('does not infer deletions from disconnect, clear, missing rows or a new login omitted from recovery', () => {
  for (const reason of ['disconnect', 'clear', 'switch-user'] as const) {
    emit({ type: 'login', accountId: 'A', signedIn: false, reason })
  }
  useBotStore.getState().syncGatewaySignedOutState([])
  emit({ type: 'login', accountId: 'A', signedIn: true, authMode: 'dashboard' })
  deleted('B')
  const state = useBotStore.getState()
  expect(state.bots).toEqual([primary, keep])
  expect(state.accounts.A?.status).toBe('online')
  expect(composerDrafts.get(composerScope(primary))).toBe(primary.id)
  expect(composerDrafts.get(composerScope(keep))).toBe(keep.id)
})

it('still connects an offline replacement after an explicit account switch', () => {
  const mixed = bot('mixed', 'A', 'C')
  useBotStore.setState({ bots: [mixed], selectedBotId: mixed.id })
  useBotStore.getState().removeAccountFromBot(mixed.id, 'A')
  expect(connect.mock.calls).toEqual([['C', 'auto']])
})
