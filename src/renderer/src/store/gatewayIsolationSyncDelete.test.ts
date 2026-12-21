import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { composerDrafts, composerScope, saveComposerDraft } from '@/components/chat/composerDrafts'
import { canSendFromAccount, findPeerBotInGateway, isVisibleHermesBot, sidebarBotOrder } from '@/lib/selectors'
import type { Bot, BotAccount, BotGroup } from '@/types'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import { useHermesApprovalNotices } from './hermesApprovalNotices'
import { clarifyRecordScope, useHermesClarifyRecords } from './hermesClarifyRecords'
import { holdApiAddressChange, botSessionResetVersion } from './botStoreAccounts'
import { mergePersistedWorkspace, partializeWorkspace } from './botStorePersistence'
import { invalidateHermesLogin } from './hermesLogin'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { useHermesSubagentProgress } from './hermesSubagentProgress'
import { hermesConversationScope, hermesModelTargetKey, usePrefsStore } from './prefsStore'

const originalStore = useBotStore.getState()

function makeDashboardBot(
  id: string,
  accountId: string,
  groupId: string,
  gatewayGroup: string,
  profile: string,
  extra?: Partial<Bot>
): Bot {
  return {
    id,
    name: extra?.name ?? profile,
    emoji: '🤖',
    description: '',
    platformId: 'hermes',
    groupId,
    accountIds: [accountId],
    activeAccountId: accountId,
    activeSessionId: `sess-${id}`,
    hermesFace: {
      accountId,
      group: gatewayGroup,
      profile,
      title: extra?.name ?? profile,
      shape: 'round',
      color: 'blue',
      animated: false
    },
    memory: [],
    notes: '',
    createdAt: 0,
    unread: 0,
    ...extra
  }
}

function makeAccount(id: string, extra?: Partial<BotAccount>): BotAccount {
  return {
    id,
    platformId: 'hermes',
    displayName: id,
    handle: id,
    status: 'online',
    ...extra
  }
}

beforeEach(() => {
  vi.stubGlobal('window', {
    electron: {
      hermes: {
        onEvent: () => () => {},
        authStatus: vi.fn(async () => ({ signedIn: true, authMode: 'dashboard' })),
        rpc: vi.fn(async () => ({ ok: true, data: {} })),
        clearAuth: vi.fn(async () => {})
      }
    }
  })
  useHermesSessionActivity.getState().reset()
  useHermesSubagentProgress.getState().reset()
  useHermesApprovalNotices.getState().invalidateAccounts()
  useHermesClarifyRecords.getState().clearAll()
  usePrefsStore.getState().clearAccountPrefs(['*'])
})

afterEach(() => {
  flushWorkspacePersistence()
  useBotStore.setState(originalStore)
  vi.unstubAllGlobals()
})

it('hides disconnected dashboard bots, switches selectedBotId to visible bot, and restores on relogin', () => {
  const groups: BotGroup[] = [
    { id: 'g1', name: 'Workspace' },
    { id: 'g2', name: 'gw-b.example.com', hermesGatewayGroup: 'gw-b' }
  ]
  const botA1 = makeDashboardBot('bot-a1', 'acc-a1', 'g1', 'gw-a', 'default', { name: 'Alpha' })
  const botA2 = makeDashboardBot('bot-a2', 'acc-a2', 'g1', 'gw-a', 'coder', { name: 'Coder A' })
  const botB1 = makeDashboardBot('bot-b1', 'acc-b1', 'g2', 'gw-b', 'default', { name: 'Beta' })

  useBotStore.setState({
    groups,
    bots: [botA1, botA2, botB1],
    accounts: {
      'acc-a1': makeAccount('acc-a1'),
      'acc-a2': makeAccount('acc-a2'),
      'acc-b1': makeAccount('acc-b1')
    },
    messages: { 'bot-a1': [], 'bot-a2': [], 'bot-b1': [] },
    selectedBotId: 'bot-a1',
    collapsedGroups: {}
  })

  // Disconnect acc-a1 with reason 'disconnect'
  useBotStore.getState().completeAccountLogin('acc-a1', false, 'disconnect')
  let state = useBotStore.getState()
  expect(state.accounts['acc-a1']).toMatchObject({ status: 'offline', connectionGate: 'manual', gatewaySignedOut: true })
  expect(isVisibleHermesBot(botA1, state.accounts)).toBe(false)
  expect(sidebarBotOrder(state).map((b) => b.id)).toEqual(['bot-b1', 'bot-a2'])
  // selectedBotId automatically moves away from the hidden bot
  expect(state.selectedBotId).toBe('bot-b1')

  // Single-account manual disconnect (without gatewaySignedOut) keeps bot visible so user can reconnect
  useBotStore.setState((s) => ({
    accounts: { ...s.accounts, 'acc-a2': { ...s.accounts['acc-a2']!, status: 'offline', connectionGate: 'manual' } }
  }))
  expect(isVisibleHermesBot(botA2, useBotStore.getState().accounts)).toBe(true)

  // syncGatewaySignedOutState marks remaining signed-out dashboard account as gatewaySignedOut/manual/offline
  useBotStore.getState().syncGatewaySignedOutState([
    { accountId: 'acc-a2', authMode: 'dashboard', signedIn: false },
    { accountId: 'acc-b1', authMode: 'dashboard', signedIn: true }
  ])
  state = useBotStore.getState()
  expect(state.accounts['acc-a2']).toMatchObject({ status: 'offline', connectionGate: 'manual', gatewaySignedOut: true })
  expect(sidebarBotOrder(state).map((b) => b.id)).toEqual(['bot-b1'])

  // Relogin restores visibility
  useBotStore.getState().completeAccountLogin('acc-a1', true)
  state = useBotStore.getState()
  expect(state.accounts['acc-a1']).toMatchObject({ status: 'online', connectionGate: undefined, gatewaySignedOut: undefined })
  expect(isVisibleHermesBot(botA1, state.accounts)).toBe(true)
  expect(sidebarBotOrder(state).map((b) => b.id)).toContain('bot-a1')
})

it('removeGateway completely purges visible + hidden bots, accounts, drafts, empty gateway group, and auxiliary stores', () => {
  const groups: BotGroup[] = [
    { id: 'g1', name: 'Workspace' },
    { id: 'g2', name: 'gw-b.example.com', hermesGatewayGroup: 'gw-b' }
  ]
  const botA = makeDashboardBot('bot-a', 'acc-a', 'g1', 'gw-a', 'default')
  const botB1 = makeDashboardBot('bot-b1', 'acc-b1', 'g2', 'gw-b', 'default')
  const botBHidden = makeDashboardBot('bot-b-hidden', 'acc-b2', 'g2', 'gw-b', 'retired', {
    hermesProfileMissing: true
  })

  useBotStore.setState({
    groups,
    bots: [botA, botB1, botBHidden],
    accounts: {
      'acc-a': makeAccount('acc-a'),
      'acc-b1': makeAccount('acc-b1'),
      'acc-b2': makeAccount('acc-b2')
    },
    messages: { 'bot-a': [], 'bot-b1': [], 'bot-b-hidden': [] },
    hermesSessionErrors: { 'bot-b1': 'err', 'bot-a': 'keep' },
    selectedBotId: 'bot-b1',
    collapsedGroups: {}
  })

  // Seed drafts and auxiliary stores for gw-b and gw-a
  const scopeB1 = composerScope(botB1)
  const scopeA = composerScope(botA)
  saveComposerDraft(scopeB1, 'draft for B1')
  saveComposerDraft(scopeA, 'draft for A')

  const modelKeyB1 = hermesModelTargetKey('acc-b1', 'sess-bot-b1')
  const modelKeyA = hermesModelTargetKey('acc-a', 'sess-bot-a')
  usePrefsStore.getState().setPendingHermesModel(modelKeyB1, { id: 'm1', provider: 'p1', preferenceKey: 'k1' })
  usePrefsStore.getState().setPendingHermesModel(modelKeyA, { id: 'm2', provider: 'p2', preferenceKey: 'k2' })
  usePrefsStore.getState().setPendingHermesReasoning(modelKeyB1, 'high')
  usePrefsStore.getState().setHermesMessageHidden(hermesConversationScope(botB1), 'msg-1')

  useHermesSessionActivity.getState().observeGatewayTurn(modelKeyB1, 'working')
  useHermesSessionActivity.getState().observeGatewayTurn(modelKeyA, 'working')
  useHermesSubagentProgress.getState().observe({
    type: 'activity',
    accountId: 'acc-b1',
    sessionId: 'sess-bot-b1',
    requestId: 'req-1',
    activityCode: 'tool',
    busy: true,
    subagents: 1
  })
  useHermesClarifyRecords.getState().record(clarifyRecordScope(botB1), {
    id: 'cl-1',
    outcome: 'submitted',
    questions: [],
    answers: {},
    createdAt: 1
  })
  useHermesClarifyRecords.getState().record(clarifyRecordScope(botA), {
    id: 'cl-a',
    outcome: 'submitted',
    questions: [],
    answers: {},
    createdAt: 1
  })

  try {
    useBotStore.getState().removeGateway(['acc-b1', 'acc-b2'])

    const state = useBotStore.getState()
    expect(state.bots.map((b) => b.id)).toEqual(['bot-a'])
    expect(Object.keys(state.accounts)).toEqual(['acc-a'])
    expect(state.groups.map((g) => g.id)).toEqual(['g1'])
    expect(state.selectedBotId).toBe('bot-a')
    expect(state.messages['bot-b1']).toBeUndefined()
    expect(state.messages['bot-b-hidden']).toBeUndefined()
    expect(state.hermesSessionErrors).toEqual({ 'bot-a': 'keep' })

    expect(composerDrafts.has(scopeB1)).toBe(false)
    expect(composerDrafts.get(scopeA)).toBe('draft for A')

    expect(usePrefsStore.getState().pendingHermesModels[modelKeyB1]).toBeUndefined()
    expect(usePrefsStore.getState().pendingHermesReasoning[modelKeyB1]).toBeUndefined()
    expect(usePrefsStore.getState().hiddenHermesMessages[hermesConversationScope(botB1)]).toBeUndefined()
    expect(usePrefsStore.getState().pendingHermesModels[modelKeyA]).toBeDefined()

    expect(useHermesSessionActivity.getState().gatewayTurns[modelKeyB1]).toBeUndefined()
    expect(useHermesSessionActivity.getState().gatewayTurns[modelKeyA]).toBe('working')
    expect(useHermesSubagentProgress.getState().bySession[modelKeyB1]).toBeUndefined()
    expect(useHermesClarifyRecords.getState().byScope[clarifyRecordScope(botB1)]).toBeUndefined()
    expect(useHermesClarifyRecords.getState().byScope[clarifyRecordScope(botA)]).toHaveLength(1)
  } finally {
    composerDrafts.delete(scopeA)
    composerDrafts.delete(scopeB1)
  }
})

it('holds only the changing API account through login and releases it on failure', () => {
  const { getState, setState } = useBotStore
  setState({ accounts: { a: makeAccount('a'), b: makeAccount('b') } })
  const hold = holdApiAddressChange('a', getState, setState)!
  expect(holdApiAddressChange('a', getState, setState)).toBeUndefined()
  expect(canSendFromAccount(getState().accounts.a)).toBe(false)
  expect(canSendFromAccount(getState().accounts.b)).toBe(true)
  getState().completeAccountLogin('a', true)
  expect(canSendFromAccount(getState().accounts.a)).toBe(false)
  expect(canSendFromAccount(JSON.parse(JSON.stringify(getState().accounts.a)))).toBe(true)
  hold.release()
  expect(canSendFromAccount(getState().accounts.a)).toBe(true)
  const next = holdApiAddressChange('a', getState, setState)!
  hold.release()
  expect(canSendFromAccount(getState().accounts.a)).toBe(false)
  next.release()
})

it.each(['a', 'b'])('removes only the previous endpoint’s archives and drafts across restart (active=%s)', activeAccountId => {
  const old = makeDashboardBot('bot', 'a', 'g', 'gw', 'default', { accountIds: ['a', 'b'], activeSessionId: 'A' })
  const kept = { ...old, activeAccountId: 'b' }
  const peer = { ...old, id: 'peer', activeAccountId: 'c', accountIds: ['c'] }
  const active = { ...old, activeAccountId, activeSessionId: 'B', hermesPreview: { sessionId: 'B', text: 'preview', createdAt: 1 } }
  const rows = [old, kept, peer].map(bot => ({
    id: 'msg_' + bot.activeAccountId, text: bot.activeAccountId, botId: bot.id, accountId: bot.activeAccountId,
    role: 'user' as const, delivery: 'failed' as const, createdAt: 1
  }))
  const scopes = [old, kept, peer].map(hermesConversationScope)
  const archived = Object.fromEntries(scopes.map((scope, i) => [scope, [rows[i]!]]))
  const drafts = [old, kept, peer].map(composerScope)
  drafts.forEach(scope => saveComposerDraft(scope, 'draft'))
  try {
    useBotStore.setState({
      bots: [active, peer], accounts: { a: makeAccount('a'), b: makeAccount('b'), c: makeAccount('c') },
      messages: { bot: [rows[activeAccountId === 'a' ? 0 : 1]!], peer: [rows[2]!] },
      inactiveFailedMessages: archived, inactiveInterrupted: archived,
      hermesReplies: Object.fromEntries(scopes.map(scope => [scope, { id: 'r', unread: true }]))
    })
    useBotStore.getState().resetBotSessionState('bot', 'a')
    const state = useBotStore.getState()
    const reboot = mergePersistedWorkspace(JSON.parse(JSON.stringify(partializeWorkspace(state))), originalStore)
    for (const snapshot of [state, reboot]) {
      expect(Object.keys(snapshot.inactiveFailedMessages)).toEqual(scopes.slice(1))
      expect(Object.keys(snapshot.inactiveInterrupted)).toEqual(scopes.slice(1))
      expect(Object.keys(snapshot.hermesReplies)).toEqual(scopes.slice(1))
      expect(snapshot.bots[0]?.hermesPreview).toEqual(activeAccountId === 'b' ? active.hermesPreview : undefined)
      expect(snapshot.messages.bot?.map(row => row.text)).toEqual(activeAccountId === 'b' ? ['b'] : [])
      expect(snapshot.messages.peer?.[0]?.text).toBe('c')
    }
    expect(drafts.map(scope => composerDrafts.has(scope))).toEqual([false, true, true])
  } finally { drafts.forEach(scope => saveComposerDraft(scope, '')) }
})

it('invalidates the unnamed editor only on an explicit reset, even when its draft key stays the same', () => {
  const bot = makeDashboardBot('blank', 'account', 'g', 'gw', 'default', { activeSessionId: undefined })
  useBotStore.setState({ bots: [bot], accounts: { account: makeAccount('account') }, selectedBotId: bot.id })
  const version = () => botSessionResetVersion(useBotStore.getState().bots[0]!)
  const initial = version()
  useBotStore.getState().setAccountStatus('account', 'online')
  expect(version()).toBe(initial)
  useBotStore.getState().resetBotSessionState(bot.id)
  expect(composerScope(useBotStore.getState().bots[0]!)).toBe(composerScope(bot))
  expect(version()).not.toBe(initial)
  const next = version()
  const updated = useBotStore.getState().bots[0]!
  expect(botSessionResetVersion({ ...updated })).toBe(next)
  expect(botSessionResetVersion(JSON.parse(JSON.stringify(updated)))).toBe(initial)
  expect(botSessionResetVersion(structuredClone(updated))).toBe(initial)
  useBotStore.getState().resetBotSessionState(bot.id)
  expect(version()).not.toBe(next)
})

it('resetBotSessionState clears session state, messages, drafts, and errors for a single bot', () => {
  const botA = makeDashboardBot('bot-a', 'acc-a', 'g1', 'gw-a', 'default', {
    activeSessionId: 's-old',
    hermesSessionKey: 'k-old',
    hermesPreview: { sessionId: 's-old', text: 'hello', createdAt: 10 }
  })
  useBotStore.setState({
    groups: [{ id: 'g1', name: 'Workspace' }],
    bots: [botA],
    accounts: { 'acc-a': makeAccount('acc-a') },
    messages: {
      'bot-a': [{ id: 'm1', botId: 'bot-a', accountId: 'acc-a', role: 'user', text: 'hi', createdAt: 1 }]
    },
    hermesSessionErrors: { 'bot-a': 'sync error' },
    hermesSessionViews: { 'bot-a': { accountId: 'acc-a', sessionId: 's-old' } },
    selectedBotId: 'bot-a'
  })
  const scope = composerScope(botA)
  saveComposerDraft(scope, 'unsent')

  useBotStore.getState().resetBotSessionState('bot-a')

  const state = useBotStore.getState()
  const updated = state.bots.find((b) => b.id === 'bot-a')!
  expect(updated.activeSessionId).toBeUndefined()
  expect(updated.hermesSessionKey).toBeUndefined()
  expect(updated.hermesPreview).toBeUndefined()
  expect(state.messages['bot-a']).toEqual([])
  expect(state.hermesSessionErrors['bot-a']).toBeUndefined()
  expect(state.hermesSessionViews['bot-a']).toBeUndefined()
  expect(composerDrafts.has(scope)).toBe(false)
})

it('findPeerBotInGateway scopes peer lookup strictly to the same visible gateway and avoids cross-gateway collisions', () => {
  const botADefault = makeDashboardBot('a-def', 'acc-a1', 'g1', 'gw-a', 'default', { name: 'Leader A' })
  const botACoder = makeDashboardBot('a-coder', 'acc-a2', 'g1', 'gw-a', 'coder', { name: 'Coder' })
  const botBDefault = makeDashboardBot('b-def', 'acc-b1', 'g2', 'gw-b', 'default', { name: 'Leader B' })
  const botBCoder = makeDashboardBot('b-coder', 'acc-b2', 'g2', 'gw-b', 'coder', { name: 'Coder' })
  const botBHidden = makeDashboardBot('b-hid', 'acc-b3', 'g2', 'gw-b', 'reviewer', { name: 'Reviewer' })

  const bots = [botADefault, botACoder, botBDefault, botBCoder, botBHidden]
  const accounts: Record<string, BotAccount> = {
    'acc-a1': makeAccount('acc-a1'),
    'acc-a2': makeAccount('acc-a2'),
    'acc-b1': makeAccount('acc-b1'),
    'acc-b2': makeAccount('acc-b2'),
    'acc-b3': makeAccount('acc-b3', { status: 'offline', connectionGate: 'manual', gatewaySignedOut: true })
  }

  // Same profile/name in different gateways must resolve to the current bot's own gateway
  expect(findPeerBotInGateway(bots, botADefault, 'coder', accounts)?.id).toBe('a-coder')
  expect(findPeerBotInGateway(bots, botBDefault, 'coder', accounts)?.id).toBe('b-coder')
  expect(findPeerBotInGateway(bots, botADefault, 'Coder', accounts)?.id).toBe('a-coder')
  // Cannot cross into gateway A from gateway B
  expect(findPeerBotInGateway(bots, botBDefault, 'Leader A', accounts)).toBeUndefined()
  // Disconnected peer is hidden and must not be matched
  expect(findPeerBotInGateway(bots, botBDefault, 'reviewer', accounts)).toBeUndefined()
})

it('clears auxiliary stores (clarify, subagent, prefs pending model/reasoning) on login invalidation', () => {
  const botA = makeDashboardBot('bot-a', 'acc-a', 'g1', 'gw-a', 'default')
  const modelKeyA = hermesModelTargetKey('acc-a', 'sess-bot-a')
  usePrefsStore.getState().setPendingHermesModel(modelKeyA, { id: 'm1', provider: 'p1', preferenceKey: 'k1' })
  usePrefsStore.getState().setPendingHermesReasoning(modelKeyA, 'medium')
  useHermesClarifyRecords.getState().record(clarifyRecordScope(botA), {
    id: 'cl-1',
    outcome: 'submitted',
    questions: [],
    answers: {},
    createdAt: 1
  })
  useHermesSubagentProgress.getState().observe({
    type: 'activity',
    accountId: 'acc-a',
    sessionId: 'sess-bot-a',
    requestId: 'req-1',
    activityCode: 'tool',
    busy: true,
    subagents: 2
  })

  invalidateHermesLogin(['acc-a'])

  expect(usePrefsStore.getState().pendingHermesModels[modelKeyA]).toBeUndefined()
  expect(usePrefsStore.getState().pendingHermesReasoning[modelKeyA]).toBeUndefined()
  expect(useHermesClarifyRecords.getState().byScope[clarifyRecordScope(botA)]).toBeUndefined()
  expect(useHermesSubagentProgress.getState().bySession[modelKeyA]).toBeUndefined()
})

it('opens preview session when mainOnly discovery finds no Bot Chat, and clears stale preview on 404 instead of hanging', async () => {
  const botWithPreview = makeDashboardBot('bot-bot-d', 'acc-bot-d', 'g1', 'gw-a', 'bot-d', {
    activeSessionId: undefined,
    hermesPreview: { sessionId: 'sess-custom', text: '旧卡又挂回去', createdAt: 1000 }
  })
  const rpc = vi.fn(async (req: { op: string; sessionId?: string }) => {
    if (req.op === 'listSessions') return { ok: true, data: [] }
    if (req.op === 'getSessionMessages' && req.sessionId === 'sess-custom') {
      return { ok: true, data: { messages: [{ id: 'm1', role: 'assistant', text: '旧卡又挂回去', createdAt: 1000 }] } }
    }
    return { ok: true, data: {} }
  })
  vi.stubGlobal('window', { electron: { hermes: { onEvent: () => () => {}, rpc } } })
  useBotStore.setState({
    groups: [{ id: 'g1', name: '学习' }],
    bots: [botWithPreview],
    accounts: { 'acc-bot-d': makeAccount('acc-bot-d') },
    messages: { 'bot-bot-d': [] },
    selectedBotId: 'bot-bot-d'
  })

  await useBotStore.getState().refreshHermesChat('bot-bot-d')
  expect(useBotStore.getState().bots[0]?.activeSessionId).toBe('sess-custom')
  expect(useBotStore.getState().messages['bot-bot-d']?.map((m) => m.text)).toEqual(['旧卡又挂回去'])
  expect(useHermesSessionActivity.getState().historyReads[hermesModelTargetKey('acc-bot-d', 'sess-custom')]).toBeDefined()

  // Stale preview session returning 404 clears hermesPreview and marks discoveredEmpty so ChatArea never hangs
  const botWithStalePreview = makeDashboardBot('bot-stale', 'acc-stale', 'g1', 'gw-a', 'stale', {
    activeSessionId: undefined,
    hermesPreview: { sessionId: 'sess-gone', text: 'gone', createdAt: 500 }
  })
  const staleRpc = vi.fn(async (req: { op: string }) => {
    if (req.op === 'listSessions') return { ok: true, data: [] }
    if (req.op === 'getSessionMessages') return { ok: false, status: 404 }
    return { ok: true, data: {} }
  })
  vi.stubGlobal('window', { electron: { hermes: { onEvent: () => () => {}, rpc: staleRpc } } })
  useBotStore.setState({
    bots: [botWithStalePreview],
    accounts: { 'acc-stale': makeAccount('acc-stale') },
    messages: { 'bot-stale': [] },
    selectedBotId: 'bot-stale'
  })

  await useBotStore.getState().refreshHermesChat('bot-stale')
  expect(useBotStore.getState().bots[0]?.hermesPreview).toBeUndefined()
  expect(useHermesSessionActivity.getState().discoveredEmpty['bot-stale']).toBe(true)
})

it('falls back to latest non-archived conversation when Bot Chat is absent and marks uncovered bots unmatched in sidebar snapshot', async () => {
  const botBotE = makeDashboardBot('bot-bot-e', 'acc-bot-e', 'g1', 'gw-a', 'bot-e', {
    activeSessionId: undefined,
    hermesPreview: undefined
  })
  const botBotD = makeDashboardBot('bot-bot-d', 'acc-bot-d', 'g1', 'gw-a', 'bot-d', {
    activeSessionId: undefined,
    hermesPreview: undefined
  })
  const rpc = vi.fn(async (req: { op: string; mainOnly?: boolean; sessionId?: string }) => {
    if (req.op === 'listSessions' && req.mainOnly) return { ok: true, data: [] }
    if (req.op === 'listSessions') {
      return {
        ok: true,
        data: [
          { id: 'cron-1', title: 'Scheduled', source: 'cron', archived: false },
          { id: 'sess-real', title: '数学复盘', archived: false }
        ]
      }
    }
    if (req.op === 'getSessionMessages' && req.sessionId === 'sess-real') {
      return { ok: true, data: { messages: [{ id: 'm1', role: 'assistant', text: '复盘内容', createdAt: 2000 }] } }
    }
    return { ok: true, data: {} }
  })
  vi.stubGlobal('window', { electron: { hermes: { onEvent: () => () => {}, rpc } } })
  useBotStore.setState({
    groups: [{ id: 'g1', name: '学习' }],
    bots: [botBotE, botBotD],
    accounts: {
      'acc-bot-e': makeAccount('acc-bot-e'),
      'acc-bot-d': makeAccount('acc-bot-d')
    },
    messages: { 'bot-bot-e': [], 'bot-bot-d': [] },
    selectedBotId: 'bot-bot-e'
  })

  // Sidebar snapshot only covers bot-d -> bot-e (without activeSessionId or preview) must be flagged unmatched
  const outcome = useBotStore.getState().applySidebarSessionsSnapshot?.('acc-bot-d', {
    supported: true,
    recents: { sessions: [{ id: 's-bot-d', profile: 'bot-d', title: '自定义对话', preview: 'hello', lastActive: 3000 }] },
    cron: { sessions: [] },
    messaging: { sessions: [] },
    errors: []
  })
  expect(outcome?.unmatchedBotIds).toContain('bot-bot-e')

  // Refreshing bot-e falls back to latest non-archived non-cron session
  await useBotStore.getState().refreshHermesChat('bot-bot-e')
  expect(useBotStore.getState().bots.find((b) => b.id === 'bot-bot-e')?.activeSessionId).toBe('sess-real')
  expect(useBotStore.getState().messages['bot-bot-e']?.map((m) => m.text)).toEqual(['复盘内容'])

  // Dashboard bots without activeSessionId whose sidebar snapshot only has non-"Bot Chat" sessions
  // must stay unmatched (so mainOnly discovery can find hidden Bot Chat) without overwriting preview.
  expect(outcome?.unmatchedBotIds).toContain('bot-bot-d')
  expect(useBotStore.getState().bots.find((b) => b.id === 'bot-bot-d')?.hermesPreview).toBeUndefined()

  // Existing hidden Bot Chat preview is preserved (never clobbered by non-main side sessions)
  const existingMainPreview = { sessionId: 'hidden-main-id', text: '真实主对话内容', createdAt: 1000 }
  useBotStore.setState((s) => ({
    bots: s.bots.map((b) => b.id === 'bot-bot-d' ? { ...b, hermesPreview: existingMainPreview } : b)
  }))
  const secondOutcome = useBotStore.getState().applySidebarSessionsSnapshot?.('acc-bot-d', {
    supported: true,
    recents: { sessions: [{ id: 'phase-3a', profile: 'bot-d', title: 'Phase 3A 补测', preview: '测试内容', lastActive: 9000 }] },
    cron: { sessions: [] },
    messaging: { sessions: [] },
    errors: []
  })
  expect(secondOutcome?.unmatchedBotIds).toContain('bot-bot-d')
  expect(useBotStore.getState().bots.find((b) => b.id === 'bot-bot-d')?.hermesPreview).toEqual(existingMainPreview)
})
