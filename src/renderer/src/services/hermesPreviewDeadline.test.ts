import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HermesBotState } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'
import { withDeadline } from '@/store/delivery'
import { HERMES_PREVIEW_DEADLINE_MS, createHermesSessionChanges } from './hermesSessionChanges'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('gives up on a read that never answers, and only holds its timer while waiting', async () => {
  const pending = withDeadline(new Promise<string>(() => undefined), 1_000)
  await vi.advanceTimersByTimeAsync(999)
  expect(vi.getTimerCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(1)
  await expect(pending).resolves.toBeUndefined()
  expect(vi.getTimerCount()).toBe(0)
})

it('passes an answer through and clears its timer', async () => {
  await expect(withDeadline(Promise.resolve('rows'), 1_000)).resolves.toBe('rows')
  expect(vi.getTimerCount()).toBe(0)
})

function bot(id: string, owner: string, activeSessionId: string): Bot {
  return {
    id, name: id, activeAccountId: id, accountIds: [id], groupId: owner, activeSessionId,
    platformId: 'hermes', emoji: '', description: '', memory: [], notes: '', createdAt: 0, unread: 0,
    hermesFace: { profile: id, group: owner, title: id, shape: 'circle', color: 'blue', animated: true }
  }
}

it('does not let one hung gateway preview hold back the rest of the queue', async () => {
  const bots = [bot('a', 'owner-a', 'one'), bot('b', 'owner-a', 'two'),
    bot('c', 'owner-a', 'three'), bot('d', 'owner-a', 'four')]
  const accounts = Object.fromEntries(bots.map(({ id }): [string, BotAccount] => [id, {
    id, handle: id, displayName: id, platformId: 'hermes', status: 'online'
  }]))
  const hung = new Promise<void>(() => undefined)
  const refresh = vi.fn<HermesBotState['refreshHermesChat']>().mockImplementation(async (id) => {
    // The first bot's gateway accepted the socket and never answered.
    if (id === 'a') await hung
  })
  const state = { bots, accounts, selectedBotId: null as string | null,
    typing: {} as HermesBotState['typing'], settingsOpen: false, refreshHermesChat: refresh }
  const changes = createHermesSessionChanges(() => state)

  changes.observe({ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['a', 'b', 'c', 'd'] })
  expect(refresh.mock.calls.map(call => call[0])).toEqual(['a', 'b'])

  // The stuck batch would previously keep c and d waiting forever.
  await vi.advanceTimersByTimeAsync(HERMES_PREVIEW_DEADLINE_MS)
  expect(refresh.mock.calls.map(call => call[0])).toEqual(['a', 'b', 'c', 'd'])
  changes.dispose()
})
