import { afterEach, expect, it, vi } from 'vitest'
import type { Bot } from '@/types'
import { attachmentDraftFor, composerDrafts, composerScope, saveComposerDraft } from '@/components/chat/composerDrafts'
import { useBotStore } from './botStore'

const bot: Bot = { id: 'bot', name: 'Bot', emoji: '', description: '', platformId: 'hermes', groupId: 'group',
  accountIds: ['account'], activeAccountId: 'account', activeSessionId: 'initial', memory: [], notes: '', createdAt: 1, unread: 0 }
afterEach(() => vi.unstubAllGlobals())

it('keeps text and an in-flight file across adoption and a round trip through another history', async () => {
  let accept!: (result: unknown) => void
  const rpc = vi.fn((request: { op: string }) => {
    if (request.op === 'createSession') return { ok: false, status: 404 }
    if (request.op === 'sendMessage') return new Promise(resolve => { accept = resolve })
    return { ok: true, data: [] }
  })
  vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })
  const state = useBotStore.getState
  const scope = () => composerScope(state().bots[0]!)
  useBotStore.setState({ bots: [bot], selectedBotId: bot.id, accounts: { account: {
    id: 'account', displayName: '', handle: '', platformId: 'hermes', status: 'online'
  } }, messages: {}, typing: {} })
  expect(await state().startNewHermesSession(bot.id)).toBe(true)
  const temporary = scope()
  const sent = state().sendMessage(bot.id, 'first message')
  const draft = 'next message for A'
  saveComposerDraft(temporary, draft)
  const file = new File(['alpha'], 'notes.txt')
  let finishRead!: (bytes: ArrayBuffer) => void
  vi.spyOn(file, 'arrayBuffer').mockImplementation(() => new Promise(resolve => { finishRead = resolve }))
  const read = attachmentDraftFor(temporary).add([file])
  accept({ ok: true, data: { sessionId: 'A', messageId: 'first', text: 'reply' } })
  await sent
  expect(state().bots[0]?.activeSessionId).toBe('A')
  expect(attachmentDraftFor(scope()).snapshot()[0]?.status).toBe('reading')
  await state().switchHermesSession(bot.id, 'B')
  const other = scope()
  expect(composerDrafts.get(other)).toBeUndefined()
  expect(attachmentDraftFor(other).snapshot()).toEqual([])
  saveComposerDraft(other, 'separate draft for B')
  finishRead(new TextEncoder().encode('alpha').buffer)
  await read
  await state().switchHermesSession(bot.id, 'A')
  const restored = scope()
  const files = attachmentDraftFor(restored)
  expect(composerDrafts.get(restored)).toBe(draft)
  expect(files.snapshot()).toMatchObject([{ status: 'ready', file: { name: 'notes.txt', dataBase64: 'YWxwaGE=' } }])

  const followup = state().sendMessage(bot.id, draft, files.snapshot().map(entry => entry.file))
  saveComposerDraft(restored, '')
  files.clear()
  expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'sendMessage', sessionId: 'A',
    text: draft, attachments: [expect.objectContaining({ name: 'notes.txt', dataBase64: 'YWxwaGE=' })] }))
  accept({ ok: true, data: { sessionId: 'A', text: 'done' } })
  await followup
  expect(composerDrafts.has(restored)).toBe(false)
  expect(files.snapshot()).toEqual([])
  expect(composerDrafts.get(other)).toBe('separate draft for B')
})

it('restores the latest saved alias of a named session and keeps temporary drafts distinct', async () => {
  const old = (id: string | null, key: string | null) => JSON.stringify([bot.id, bot.activeAccountId, id, key])
  const entries = [[old('A', null), 'older A'], [old('A', 'legacy'), 'latest A'],
    [old('B', 'legacy'), 'older B'], [old('B', null), 'latest B'],
    [old(null, 'temporary 1'), 'first'], [old(null, 'temporary 2'), 'second']]
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify([...entries, ...Array(64).fill(null)]) })
  vi.resetModules()
  const { composerDrafts: loaded } = await import('@/components/chat/composerDrafts')
  expect([...loaded]).toEqual([[old('A', null), 'latest A'], [old('B', null), 'latest B'],
    [old(null, 'temporary 1'), 'first'], [old(null, 'temporary 2'), 'second']])
})
