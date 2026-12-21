import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { Composer } from '@/components/chat/Composer'
import { composerDrafts, composerScope } from '@/components/chat/composerDrafts'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import { sanitizePersisted } from './delivery'
import { canSendFromAccount } from '@/lib/selectors'

// This renderer-only component reads client-side stores. Supply their live snapshot
// for static markup; do not mount effects, preload Electron or dispatch browser events.
vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return { ...react, useSyncExternalStore: <T,>(subscribe: (cb: () => void) => () => void, read: () => T) =>
    react.useSyncExternalStore(subscribe, read, read) }
})

const bot: Bot = { id: 'b', activeAccountId: 'a', accountIds: ['a'], activeSessionId: 's',
  name: 'Fixture', platformId: 'hermes', groupId: 'g', emoji: '', description: '', memory: [], notes: '', createdAt: 1, unread: 0 }
const account: BotAccount = { id: 'a', platformId: 'hermes', displayName: 'Fixture', handle: '', status: 'online' }
const failed: ChatMessage = { id: 'failed', botId: 'b', accountId: 'a', text: 'previous', role: 'user', delivery: 'failed', createdAt: 1 }
const state = useBotStore.getState
function composer() {
  return renderToStaticMarkup(createElement(Composer, { bot, account: state().accounts.a, onSend: vi.fn(), onConnect: vi.fn() }))
}
function sendButton() {
  const button = composer().match(/<button\b[^>]*class="composer-action press-icon[^>]+>/g)?.at(-1)
  expect(button).toBeDefined()
  return button!
}

afterEach(() => {
  flushWorkspacePersistence()
  composerDrafts.delete(composerScope(bot))
  vi.unstubAllGlobals()
})

it.each(['online', 'busy', 'attention'] as const)('revalidates cached %s without revoking other in-memory accounts', status => {
  const live = { ...account, status }
  const cached = sanitizePersisted({ accounts: { a: { ...live, statusDetail: 'old detail' } } }).accounts.a
  expect(cached).toMatchObject({ status: 'offline', connectionGate: 'unverified' })
  expect(cached.statusDetail).toBeUndefined()
  expect(canSendFromAccount(live)).toBe(true)
  for (const connectionGate of ['unverified', 'manual', 'network-lost'] as const) {
    expect(canSendFromAccount({ ...live, connectionGate })).toBe(false)
  }
})

it.each(['offline', 'error'] as const)('restores cached %s diagnostics without granting fresh send eligibility', status => {
  const cached = sanitizePersisted({ accounts: { a: { ...account, status, statusDetail: 'last check' } } }).accounts.a
  expect(cached).toMatchObject({ status, statusDetail: 'last check', connectionGate: 'unverified', pending: false })
})

it.each([true, false])('cached online never enables a cold send before the probe settles (signedIn=%s)', async signedIn => {
  const storage = new Map([['hermes-bot-workspace-v1', JSON.stringify({ version: 0, state: {
    bots: [bot], accounts: { a: account }, selectedBotId: bot.id, messages: { b: [failed] }
  } })]])
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) })
  let finish!: (result: { signedIn: boolean; baseUrl: string }) => void
  const authStatus = vi.fn(() => new Promise(resolve => { finish = resolve }))
  const rpc = vi.fn(async () => ({ ok: true, data: { sessionId: 's', silent: true } }))
  vi.stubGlobal('document', { addEventListener: vi.fn() })
  vi.stubGlobal('window', { addEventListener: vi.fn(), electron: { hermes: { onEvent: () => () => {}, authStatus, rpc } } })
  await useBotStore.persist.rehydrate()
  composerDrafts.set(composerScope(bot), 'unsent draft')
  let expectedRows = [failed]
  const assertBlocked = async () => {
    expect.soft(sendButton()).toContain('disabled')
    await state().sendMessage(bot.id, 'must not send')
    await state().retryMessage(bot.id, failed.id)
    expect.soft(rpc).not.toHaveBeenCalled()
    expect.soft(state().messages.b).toEqual(expectedRows)
    expect.soft(composerDrafts.get(composerScope(bot))).toBe('unsent draft')
  }
  await assertBlocked() // before App's initial effect
  const check = state().connectAccount(account.id, 'auto')
  expect(authStatus).toHaveBeenCalledExactlyOnceWith(account.id)
  expect(composer()).toContain('正在检查 Hermes 连接')
  state().setAccountStatus(account.id, 'attention') // unrelated live-looking notification is not this probe's result
  state().receiveMessage({ id: 'late', accountId: 'a', conversationId: bot.id, sessionId: 's', text: 'late reply', createdAt: 2 })
  expect(state().messages.b?.map(row => row.id)).toEqual(['failed', 'late'])
  expectedRows = [...state().messages.b!]
  await assertBlocked() // a late reply may populate history but cannot grant send permission
  finish({ signedIn, baseUrl: 'fixture' })
  await check
  if (!signedIn) {
    await assertBlocked()
    flushWorkspacePersistence()
    const saved = JSON.parse(storage.get('hermes-bot-workspace-v1')!).state.accounts.a
    expect(saved.status).toBe('error')
    expect(saved).not.toHaveProperty('connectionGate')
    vi.resetModules()
    const fresh = await import('./botStore')
    try {
      await fresh.useBotStore.persist.rehydrate()
      const next = fresh.useBotStore.getState
      const checkAgain = next().connectAccount('a', 'auto')
      next().receiveMessage({ id: 'tail-2', accountId: 'a', conversationId: 'b', sessionId: 's', text: 'old reply', createdAt: 3 })
      expect(next().messages.b.at(-1)?.id).toBe('tail-2')
      await next().retryMessage('b', failed.id)
      await next().sendMessage('b', 'too soon')
      expect.soft(rpc).not.toHaveBeenCalled()
      expect.soft(next().messages.b.find(m => m.id === failed.id)?.delivery).toBe('failed')
      finish({ signedIn: true, baseUrl: 'fixture' })
      await checkAgain
      expect(canSendFromAccount(next().accounts.a)).toBe(true)
      expect.soft(rpc).not.toHaveBeenCalled() // successful verification does not replay either attempt
      await next().sendMessage('b', 'explicit after second check')
      expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'sendMessage', accountId: 'a' }))
    } finally {
      fresh.flushWorkspacePersistence()
    }
  } else {
    expect(sendButton()).not.toContain('disabled')
    expect(rpc).not.toHaveBeenCalled() // no deferred/automatic send on success
    await state().sendMessage(bot.id, 'after check')
    expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'sendMessage', accountId: 'a' }))
  }
})
