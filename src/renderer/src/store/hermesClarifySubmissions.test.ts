import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { HermesClarifyView, HermesPendingApprovals } from '@shared/ipc'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from './botStore'
import { clarifyIdentity, clarifySubmissionScope, useClarifySubmissions, type Submission } from './hermesClarifySubmissions'
import { hermesLoginVersion, invalidateHermesLogin } from './hermesLogin'

const accA = 'acc-clarify-a'
const accB = 'acc-clarify-b'

const makeAccount = (id: string): BotAccount => ({
  id,
  platformId: 'hermes',
  displayName: id,
  handle: '',
  status: 'online'
})

const makeBot = (id: string, accountIds: string[], activeSessionId?: string): Bot => ({
  id,
  name: id,
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g-work',
  accountIds,
  activeAccountId: accountIds[0]!,
  activeSessionId,
  hermesFace: {
    profile: 'default',
    group: 'fixture',
    title: id,
    shape: 'round',
    color: 'ink',
    animated: false
  },
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
})

const makeClarify = (
  id: string,
  sessionId: string,
  question = 'Pick one',
  source: HermesClarifyView['source'] = 'live'
): HermesClarifyView => ({
  id,
  sessionId,
  source,
  questions: [{ qid: 'q1', question, choices: ['A', 'B'] }]
})

const makeSubmission = (
  accountId: string,
  botId: string,
  sessionId: string,
  clarify: HermesClarifyView,
  patch: Partial<Submission> = {}
): Submission => ({
  ...clarifyIdentity(clarify, 'req-1'),
  scope: clarifySubmissionScope(accountId, { botId, sessionId }),
  accountId,
  sessionId,
  clarifyId: clarify.id,
  token: Symbol('sub'),
  outcome: 'submitted',
  state: 'confirmed',
  drafts: {},
  ...patch
})

describe('hermesClarifySubmissions', () => {
  beforeEach(() => {
    useClarifySubmissions.getState().clear()
    useBotStore.setState({
      bots: [makeBot('bot-a', [accA, accB], 'sess-1')],
      accounts: { [accA]: makeAccount(accA), [accB]: makeAccount(accB) },
      messages: { 'bot-a': [] },
      deletedHermesSessions: new Map(),
      selectedBotId: 'bot-a'
    })
  })

  afterEach(() => {
    useClarifySubmissions.getState().clear()
    invalidateHermesLogin(['*'])
  })

  it('retains confirmed submission while server snapshot still returns the same clarify and clears once removed', () => {
    const clarify = makeClarify('c-1', 'sess-1')
    const sub = makeSubmission(accA, 'bot-a', 'sess-1', clarify, { state: 'confirmed' })
    useClarifySubmissions.getState().put(sub)

    // Server still returns the same clarify (eventual consistency) -> keep confirmed entry to hide UI & block duplicates.
    const stillPresent: HermesPendingApprovals = { requestId: 'req-1', pending: [], clarifies: [clarify] }
    useClarifySubmissions.getState().reconcile(sub.scope, stillPresent)
    expect(useClarifySubmissions.getState().entries).toHaveLength(1)
    expect(useClarifySubmissions.getState().entries[0]).toMatchObject({ clarifyId: 'c-1', state: 'confirmed' })

    // Server removes the clarify -> confirmed entry is cleaned up.
    useClarifySubmissions.getState().reconcile(sub.scope, { requestId: 'req-1', pending: [], clarifies: [] })
    expect(useClarifySubmissions.getState().entries).toHaveLength(0)
  })

  it('clears confirmed submission when the same clarify ID reappears with a different prompt', () => {
    const original = makeClarify('c-1', 'sess-1', 'First question')
    const replaced = makeClarify('c-1', 'sess-1', 'Brand new question')
    const sub = makeSubmission(accA, 'bot-a', 'sess-1', original, { state: 'confirmed' })
    useClarifySubmissions.getState().put(sub)

    useClarifySubmissions.getState().reconcile(sub.scope, { requestId: 'req-1', pending: [], clarifies: [replaced] })
    expect(useClarifySubmissions.getState().entries).toHaveLength(0)
  })

  it('stamps current loginVersion on put and ignores writes carrying a stale loginVersion', () => {
    const clarify = makeClarify('c-1', 'sess-1')
    const currentVersion = hermesLoginVersion(accA)
    const sending = makeSubmission(accA, 'bot-a', 'sess-1', clarify, { state: 'sending' })
    useClarifySubmissions.getState().put(sending)

    const stored = useClarifySubmissions.getState().entries[0]!
    expect(stored.loginVersion).toBe(currentVersion)

    // Simulate re-login bumping loginVersion (which also clears prior submissions).
    invalidateHermesLogin([accA])
    expect(useClarifySubmissions.getState().entries).toHaveLength(0)

    // A stale RPC callback trying to put the old entry (carrying the previous loginVersion) is ignored.
    useClarifySubmissions.getState().put({ ...stored, state: 'confirmed' })
    expect(useClarifySubmissions.getState().entries).toHaveLength(0)

    // Explicit wrong loginVersion is also ignored.
    const staleExplicit = makeSubmission(accA, 'bot-a', 'sess-1', clarify, {
      state: 'confirmed',
      loginVersion: currentVersion
    })
    useClarifySubmissions.getState().put(staleExplicit)
    expect(useClarifySubmissions.getState().entries).toHaveLength(0)

    // Matching current loginVersion succeeds.
    const fresh = makeSubmission(accA, 'bot-a', 'sess-1', clarify, {
      state: 'confirmed',
      loginVersion: hermesLoginVersion(accA)
    })
    useClarifySubmissions.getState().put(fresh)
    expect(useClarifySubmissions.getState().entries).toHaveLength(1)
  })

  it('clears entries on clearHermesSessionCache (session, account, and global)', () => {
    const c1 = makeClarify('c-1', 'sess-1')
    const c2 = makeClarify('c-2', 'sess-2')
    const c3 = makeClarify('c-3', 'sess-1')
    const seed = () => {
      useClarifySubmissions.getState().clear()
      useClarifySubmissions.getState().put(makeSubmission(accA, 'bot-a', 'sess-1', c1))
      useClarifySubmissions.getState().put(makeSubmission(accA, 'bot-a', 'sess-2', c2))
      useClarifySubmissions.getState().put(makeSubmission(accB, 'bot-a', 'sess-1', c3))
    }

    // Specific (accountId, sessionId)
    seed()
    useBotStore.getState().clearHermesSessionCache(accA, 'sess-1')
    expect(useClarifySubmissions.getState().entries.map(e => e.clarifyId).sort()).toEqual(['c-2', 'c-3'])

    // Account-wide (no sessionId)
    seed()
    useBotStore.getState().clearHermesSessionCache(accA)
    expect(useClarifySubmissions.getState().entries.map(e => e.clarifyId)).toEqual(['c-3'])

    // Global (no accountId)
    seed()
    useBotStore.getState().clearHermesSessionCache()
    expect(useClarifySubmissions.getState().entries).toEqual([])
  })

  it('clears entries on removeGateway, markAccountAuthExpired, and resetBotSessionState', () => {
    const cA = makeClarify('c-a', 'sess-1')
    const cB = makeClarify('c-b', 'sess-1')

    // markAccountAuthExpired clears only expired account
    useClarifySubmissions.getState().put(makeSubmission(accA, 'bot-a', 'sess-1', cA))
    useClarifySubmissions.getState().put(makeSubmission(accB, 'bot-a', 'sess-1', cB))
    useBotStore.getState().markAccountAuthExpired([accA], 'expired')
    expect(useClarifySubmissions.getState().entries.map(e => e.accountId)).toEqual([accB])

    // resetBotSessionState with explicit accountId clears only that account
    useClarifySubmissions.getState().put(makeSubmission(accA, 'bot-a', 'sess-1', cA))
    useBotStore.getState().resetBotSessionState('bot-a', accA)
    expect(useClarifySubmissions.getState().entries.map(e => e.accountId)).toEqual([accB])

    // resetBotSessionState omitting accountId clears all bot.accountIds
    useClarifySubmissions.getState().put(makeSubmission(accA, 'bot-a', 'sess-1', cA))
    useBotStore.getState().resetBotSessionState('bot-a')
    expect(useClarifySubmissions.getState().entries).toEqual([])

    // removeGateway clears removed gateway accounts while keeping unrelated accounts
    const accC = 'acc-clarify-c'
    useBotStore.setState({
      bots: [makeBot('bot-a', [accA], 'sess-1'), makeBot('bot-c', [accC], 'sess-1')],
      accounts: { [accA]: makeAccount(accA), [accC]: makeAccount(accC) },
      messages: { 'bot-a': [], 'bot-c': [] }
    })
    useClarifySubmissions.getState().put(makeSubmission(accA, 'bot-a', 'sess-1', cA))
    useClarifySubmissions.getState().put(makeSubmission(accC, 'bot-c', 'sess-1', makeClarify('c-c', 'sess-1')))
    useBotStore.getState().removeGateway([accA])
    expect(useClarifySubmissions.getState().entries.map(e => e.accountId)).toEqual([accC])
  })
})
