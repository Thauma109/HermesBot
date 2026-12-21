import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { recoverableLocalMessages, unassignedFailureScope } from '@/store/delivery'
import { hermesConversationScope } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import {
  attachmentDraftFor, clearAllDrafts, composerDrafts, composerScope, hasComposerDraft,
  MAX_ATTACHMENT_DRAFTS, saveComposerDraft, temporaryDraftScopes
} from './composerDrafts'
import { LocalMessageRecovery } from './LocalMessageRecovery'

// Render the actual recovery controls against the current store in Node.
vi.mock('react', async original => ({ ...await original<typeof React>(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot()
}))

vi.mock('@/store/botStore', async original => {
  const actual = await original<typeof import('@/store/botStore')>()
  const read = (selector: (state: ReturnType<typeof actual.useBotStore.getState>) => unknown) => selector(actual.useBotStore.getState())
  return { ...actual, useBotStore: Object.assign(read, actual.useBotStore) }
})

const account: BotAccount = { id: 'account', platformId: 'hermes', displayName: 'Bot', handle: '', status: 'online' }
const bot: Bot = {
  id: 'bot', platformId: 'hermes', name: 'Bot', emoji: '', description: '', groupId: 'group',
  accountIds: [account.id], activeAccountId: account.id, activeSessionId: 'main',
  hermesFace: { profile: 'default', group: 'g', title: 'Bot', shape: 'round', color: 'ink', animated: false },
  memory: [], notes: '', createdAt: 1, unread: 0
}
const store = useBotStore.getState
const current = () => store().bots[0]!
const render = () => renderToStaticMarkup(React.createElement(LocalMessageRecovery, {
  bot: current(), blocked: hasComposerDraft(composerScope(current())), onRestored: vi.fn()
}))

beforeEach(() => {
  const disk = new Map<string, string>()
  vi.stubGlobal('React', React)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, value: string) => disk.set(key, value),
    removeItem: (key: string) => disk.delete(key)
  })
  let session = 0
  const rpc = async ({ op }: { op: string }) => {
    if (op === 'createSession') return { ok: true, data: { id: 'draft_' + ++session } }
    if (op === 'listSessions') return { ok: true, data: [{ id: 'main', title: 'Bot Chat' }] }
    return { ok: true, data: [] }
  }
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  useBotStore.setState({
    bots: [bot], accounts: { [account.id]: account }, selectedBotId: bot.id,
    messages: {}, inactiveFailedMessages: {}, replyingTo: {}, typing: {}, settingsOpen: false
  })
})

afterEach(() => {
  clearAllDrafts()
  flushWorkspacePersistence()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('allows choosing each temporary draft with its files and frees the attachment slot after clearing it', async () => {
  const send = vi.spyOn(hermesAdapter, 'sendMessage')
  const sources: string[] = []
  for (let index = 0; index < MAX_ATTACHMENT_DRAFTS; index++) {
    expect(await store().startNewHermesSession(bot.id)).toBe(true)
    const source = composerScope(current())
    sources.push(source)
    if (index) saveComposerDraft(source, 'draft ' + index)
    await attachmentDraftFor(source).add([new File(['file'], index + '.txt')])
    expect(temporaryDraftScopes(current())).not.toContain(source)
    await store().openMainHermesChat(bot.id)
    expect(current().activeSessionId).toBe('main')
  }
  const target = composerScope(current())
  expect(hasComposerDraft(target)).toBe(false)
  expect(temporaryDraftScopes(current()).sort()).toEqual([...sources].sort())
  expect(render()).toContain('选择临时草稿')
  expect(attachmentDraftFor(target).add([new File(['file'], 'new.txt')])).toBe('draft-limit')
  expect(store().restoreUnassignedDraft(bot.id, target, sources[4])).toBe(true)
  expect(composerDrafts.get(target)).toBe('draft 4')
  expect(attachmentDraftFor(target).forSend()?.map(file => file.name)).toEqual(['4.txt'])
  expect(store().restoreUnassignedDraft(bot.id, target, sources[0])).toBe(false)
  expect(hasComposerDraft(sources[0]!)).toBe(true)
  saveComposerDraft(target, '')
  attachmentDraftFor(target).clear()
  expect(store().restoreUnassignedDraft(bot.id, target, sources[4])).toBe(false)
  await attachmentDraftFor(target).add([new File(['file'], 'new.txt')])
  expect(attachmentDraftFor(target).forSend()?.map(file => file.name)).toEqual(['new.txt'])
  attachmentDraftFor(target).clear()
  expect(store().restoreUnassignedDraft(bot.id, target, sources[0])).toBe(true)
  expect(attachmentDraftFor(target).forSend()?.map(file => file.name)).toEqual(['0.txt'])
  expect(send).not.toHaveBeenCalled()
})

it('rejects ordinary conversations, another bot or account, and stale recovery actions', async () => {
  const target = composerScope(bot)
  const own = composerScope({ ...bot, activeSessionId: 'draft_1' })
  const unassigned = composerScope({ id: bot.id, activeAccountId: account.id })
  const others = [
    composerScope({ ...bot, activeSessionId: 'saved' }),
    composerScope({ ...bot, id: 'other', activeSessionId: 'draft_1' }),
    composerScope({ ...bot, activeAccountId: 'other', activeSessionId: 'draft_1' })
  ]
  for (const key of [own, unassigned, ...others]) saveComposerDraft(key, key)
  expect(temporaryDraftScopes(bot)).toEqual([unassigned, own])
  for (const key of others) expect(store().restoreUnassignedDraft(bot.id, target, key)).toBe(false)
  await store().switchHermesSession(bot.id, 'elsewhere')
  expect(store().restoreUnassignedDraft(bot.id, target, own)).toBe(false)
  expect(hasComposerDraft(own)).toBe(true)
  expect(hasComposerDraft(composerScope(current()))).toBe(false)
})

it('exposes a failed first prompt for manual copy without replaying it or dismissing other sessions', async () => {
  const send = vi.spyOn(hermesAdapter, 'sendMessage').mockRejectedValue(new Error('offline before session creation'))
  expect(await store().startNewHermesSession(bot.id)).toBe(true)
  const original = current()
  await store().sendMessage(bot.id, 'first prompt')
  const row = store().messages[bot.id]![0]!
  expect(row.delivery).toBe('failed')
  await store().openMainHermesChat(bot.id)
  const source = hermesConversationScope(original)
  const recover = () => recoverableLocalMessages(store().inactiveFailedMessages, current())
  expect(store().messages[bot.id]).toEqual([])
  expect(recover()).toEqual([{ key: source, row }])
  expect(render()).toContain('查看 1 条未分配会话的本地消息')

  const unassigned = unassignedFailureScope(bot.id, account.id)
  const ordinary = hermesConversationScope(bot)
  const other = hermesConversationScope({ ...original, activeAccountId: 'other' })
  useBotStore.setState({ inactiveFailedMessages: {
    ...store().inactiveFailedMessages, [unassigned]: [row], [ordinary]: [row], [other]: [{ ...row, accountId: 'other' }]
  } })
  expect(recover().map(item => item.key)).toEqual([source, unassigned])
  expect(recoverableLocalMessages(store().inactiveFailedMessages, original).map(item => item.key)).toEqual([unassigned])
  for (const key of [ordinary, other, source]) store().dismissUnassignedFailure(bot.id, account.id, row.id, key)
  expect(Object.keys(store().inactiveFailedMessages)).toEqual([unassigned, ordinary, other])
  expect(recover().map(item => item.key)).toEqual([unassigned])
  expect(send).toHaveBeenCalledOnce()
})
