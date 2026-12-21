import { expect, it, vi } from 'vitest'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import type { Bot, BotAccount } from '@/types'
import { startAdapterBridge } from '@/services/adapterBridge'
import { composerDrafts, composerScope, saveComposerDraft } from '@/components/chat/composerDrafts'
import { useBotStore } from './botStore'
import { useHermesSubagentProgress } from './hermesSubagentProgress'
import { flushAuxStorage } from './safeAuxStorage'

const { listeners, storage, clearAuth } = vi.hoisted(() => {
  const clearAuth = vi.fn(async (_id: string) => undefined)
  const storage = new Map<string, string>()
  const listeners = new Set<(event: HermesTurnEvent) => void>()
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key)
  }
  vi.stubGlobal('localStorage', localStorage)
  vi.stubGlobal('document', { addEventListener() {} })
  vi.stubGlobal('window', { localStorage, addEventListener() {}, removeEventListener() {}, electron: { hermes: {
    clearAuth,
    onEvent(listener: (event: HermesTurnEvent) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  } } })
  return { listeners, storage, clearAuth }
})

it('purges deleted private content, ignores late activity, and keeps shared scopes', async () => {
  const account: BotAccount = { id: 'shared', platformId: 'hermes', displayName: '', handle: '', status: 'offline' }
  const bot: Bot = { id: 'first', name: '', emoji: '', description: '', platformId: 'hermes', groupId: 'g',
    accountIds: ['shared', 'orphan'], activeAccountId: 'shared', activeSessionId: 's1', memory: [], notes: '', createdAt: 1, unread: 0 }
  const second = { ...bot, id: 'second', accountIds: ['shared'], activeSessionId: 's2' }
  useBotStore.setState({ bots: [bot, second], accounts: { shared: account, orphan: { ...account, id: 'orphan' } } })
  const stop = startAdapterBridge()
  const progressKey = useHermesSubagentProgress.persist.getOptions().name!
  const activity = (accountId: string, sessionId: string, goal: string) => {
    for (const listener of listeners) listener({ type: 'activity', accountId, sessionId, requestId: 'r', busy: true,
      activityCode: 'working', subagentList: [{ id: 'child', goal, status: 'running' }] })
  }
  try {
    activity('shared', 's1', 'deleted goal')
    activity('shared', 's2', 'retained goal')
    activity('orphan', 's1', 'orphan goal')
    flushAuxStorage()
    expect(storage.get(progressKey)).toContain('deleted goal')
    useBotStore.getState().clearHermesSessionCache('shared', 's1')
    activity('shared', 's1', 'late goal')
    expect(storage.get(progressKey)).not.toMatch(/deleted goal|late goal/)
    expect(storage.get(progressKey)).toContain('orphan goal')

    saveComposerDraft(composerScope({ ...bot, activeSessionId: 's2' }), 'deleted draft')
    saveComposerDraft(composerScope(second), 'retained draft')
    await useBotStore.getState().removeBot(bot.id)
    activity('orphan', 's1', 'late orphan')
    flushAuxStorage()
    const drafts = storage.get('hermes-composer-drafts-v1')
    expect(drafts).toContain('retained draft')
    expect(drafts).not.toContain('deleted draft')
    expect(storage.get(progressKey)).not.toContain('orphan')
    expect(storage.get(progressKey)).toContain('retained goal')
  } finally {
    stop()
  }
})

const account = (id: string): BotAccount => ({ id, platformId: 'hermes', displayName: id, handle: '', status: 'online' })
const fixtureBot = (id: string, ...ids: string[]): Bot => ({ id, name: id, emoji: '', description: '', platformId: 'hermes',
  groupId: 'g', accountIds: ids, activeAccountId: ids[0]!, activeSessionId: 's', memory: [], notes: '', createdAt: 1, unread: 0 })

it('keeps the Bot and its draft after a failed disk cleanup, then retries only its exclusive account', async () => {
  const bot = fixtureBot('one', 'private', 'both'), other = fixtureBot('two', 'both')
  useBotStore.setState({ bots: [bot, other], selectedBotId: bot.id, accounts: { private: account('private'), both: account('both') } })
  const scope = composerScope(bot)
  saveComposerDraft(scope, 'fixture only')
  clearAuth.mockClear().mockRejectedValueOnce(new Error('fixture write failure'))
  await expect(useBotStore.getState().removeBot(bot.id)).rejects.toThrow('清理失败')
  expect(useBotStore.getState().selectedBotId).toBe(bot.id)
  expect(useBotStore.getState().accounts.private).toMatchObject({ status: 'error', pending: false })
  expect(composerDrafts.get(scope)).toBe('fixture only')
  await useBotStore.getState().removeBot(bot.id)
  expect(clearAuth.mock.calls).toEqual([['private'], ['private']])
  expect(useBotStore.getState().bots.map(b => b.id)).toEqual([other.id])
  expect(useBotStore.getState().accounts.both).toBeDefined()
  expect(composerDrafts.has(scope)).toBe(false)
})

it('removes the shared credential once when both owners are deleted concurrently', async () => {
  const left = fixtureBot('left', 'both'), right = fixtureBot('right', 'both')
  useBotStore.setState({ bots: [left, right], accounts: { both: account('both') } })
  clearAuth.mockClear()
  const { removeBot } = useBotStore.getState()
  await Promise.all([removeBot(left.id), removeBot(right.id)])
  expect(clearAuth.mock.calls).toEqual([['both']])
  expect(useBotStore.getState().bots).toEqual([])
  expect(useBotStore.getState().accounts).toEqual({})
})

it('retains an attached account on failure and clears it on retry', async () => {
  const bot = fixtureBot('one', 'keep', 'remove')
  useBotStore.setState({ bots: [bot], accounts: { keep: account('keep'), remove: account('remove') } })
  clearAuth.mockClear().mockRejectedValueOnce(new Error('fixture write failure'))
  const { removeAndClearAccount } = useBotStore.getState()
  await expect(removeAndClearAccount(bot.id, 'remove')).rejects.toThrow('清理失败')
  expect(useBotStore.getState().bots[0]?.accountIds).toEqual(['keep', 'remove'])
  await removeAndClearAccount(bot.id, 'remove')
  expect(useBotStore.getState().bots[0]?.accountIds).toEqual(['keep'])
  expect(useBotStore.getState().accounts.remove).toBeUndefined()
  expect(clearAuth.mock.calls).toEqual([['remove'], ['remove']])
})
