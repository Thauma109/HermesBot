import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promoteBotInGroup, sidebarBotOrder } from '@/lib/selectors'
import {
  botSidebarActivityTier,
  readSidebarBotActivitySnapshot,
  sortGroupBotsByActivity,
  type SidebarBotActivitySnapshot
} from '@/lib/sidebarBotActivity'
import { useBotStore } from './botStore'
import { useHermesApprovalNotices } from './hermesApprovalNotices'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { useHermesSubagentProgress } from './hermesSubagentProgress'
import { hermesConversationScope, hermesModelTargetKey } from './prefsStore'
import type { Bot, BotAccount, BotGroup } from '@/types'

const groups: BotGroup[] = [
  { id: 'g-default', name: 'Workspace' },
  { id: 'g-work', name: 'Work' }
]

const makeBot = (
  id: string,
  groupId: string,
  profile: string,
  extra: Partial<Bot> = {}
): Bot => ({
  id,
  name: id,
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId,
  accountIds: [`acc-${id}`],
  activeAccountId: `acc-${id}`,
  activeSessionId: `sess-${id}`,
  hermesFace: { group: 'gw-1', profile, shape: 'circle', color: '#888', title: id, animated: false },
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0,
  ...extra
})

const makeAccount = (id: string, extra: Partial<BotAccount> = {}): BotAccount => ({
  id: `acc-${id}`,
  platformId: 'hermes',
  displayName: id,
  handle: id,
  label: id,
  status: 'online',
  ...extra
})

function seedWorkspace(bots: Bot[], accountsExtra: Record<string, Partial<BotAccount>> = {}) {
  const accounts = Object.fromEntries(bots.map(b => [b.activeAccountId, makeAccount(b.id, accountsExtra[b.id])]))
  useBotStore.setState({
    groups,
    bots,
    accounts,
    selectedBotId: bots[0]?.id ?? null,
    collapsedGroups: {},
    messages: {},
    hermesReplies: {},
    typing: {},
    activity: {},
    deletedHermesSessions: new Map()
  })
}

describe('promoteBotInGroup & auto-promote on new reply', () => {
  const rpc = vi.fn()

  beforeEach(() => {
    rpc.mockReset()
    ;(globalThis as unknown as { window?: unknown }).window = {
      electron: { hermes: { rpc } }
    }
  })

  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window
    useHermesApprovalNotices.getState().invalidateAccounts()
    useHermesSessionActivity.getState().reset()
    useHermesSubagentProgress.getState().reset()
  })

  it('moves a bot to the top of its own group without crossing groups or displacing the pinned leader', () => {
    const leader = makeBot('b-leader', 'g-default', 'default', { pinned: true })
    const b1 = makeBot('b1', 'g-default', 'p1')
    const b2 = makeBot('b2', 'g-default', 'p2')
    const b3 = makeBot('b3', 'g-default', 'p3')
    const w1 = makeBot('w1', 'g-work', 'w1')
    const w2 = makeBot('w2', 'g-work', 'w2')
    const bots = [leader, b1, b2, b3, w1, w2]

    const afterDefault = promoteBotInGroup(bots, 'b3')
    expect(afterDefault.map(b => b.id)).toEqual(['b-leader', 'b3', 'b1', 'b2', 'w1', 'w2'])
    expect(sidebarBotOrder({ bots: afterDefault, groups, collapsedGroups: {} }).map(b => b.id)).toEqual([
      'b-leader', 'b3', 'b1', 'b2', 'w1', 'w2'
    ])

    const afterWork = promoteBotInGroup(afterDefault, 'w2')
    expect(afterWork.map(b => b.id)).toEqual(['b-leader', 'b3', 'b1', 'b2', 'w2', 'w1'])

    // Leader stays pinned in place; already-first bots return the same array reference.
    expect(promoteBotInGroup(afterWork, 'b-leader')).toBe(afterWork)
    expect(promoteBotInGroup(afterWork, 'b3')).toBe(afterWork)
    expect(promoteBotInGroup(afterWork, 'w2')).toBe(afterWork)
  })

  it('skips hidden/signed-out bots when finding the first visible slot in the group', () => {
    const hidden = makeBot('b-hidden', 'g-default', 'hidden', { hermesProfileMissing: true })
    const signedOut = makeBot('b-out', 'g-default', 'out')
    const b1 = makeBot('b1', 'g-default', 'p1')
    const b2 = makeBot('b2', 'g-default', 'p2')
    const accounts = {
      'acc-b-hidden': makeAccount('b-hidden'),
      'acc-b-out': makeAccount('b-out', { gatewaySignedOut: true }),
      'acc-b1': makeAccount('b1'),
      'acc-b2': makeAccount('b2')
    }
    const next = promoteBotInGroup([hidden, signedOut, b1, b2], 'b2', accounts)
    expect(sidebarBotOrder({ bots: next, groups, collapsedGroups: {}, accounts }).map(b => b.id)).toEqual(['b2', 'b1'])
    // Hidden/signed-out target does not mutate ordering.
    expect(promoteBotInGroup(next, 'b-hidden', accounts)).toBe(next)
    expect(promoteBotInGroup(next, 'b-out', accounts)).toBe(next)
  })

  it('promotes the replying bot to the top of its group on receiveMessage and ignores duplicate receipts', () => {
    const leader = makeBot('b-leader', 'g-default', 'default', { pinned: true })
    const b1 = makeBot('b1', 'g-default', 'p1')
    const b2 = makeBot('b2', 'g-default', 'p2')
    const b3 = makeBot('b3', 'g-default', 'p3')
    const b4 = makeBot('b4', 'g-default', 'p4')
    const b5 = makeBot('b5', 'g-default', 'p5')
    seedWorkspace([leader, b1, b2, b3, b4, b5])

    // b5 receives a new reply -> jumps to index 1 (Cmd+2, right after pinned leader Cmd+1).
    useBotStore.getState().receiveMessage({
      id: 'reply-b5-1',
      text: '任务完成了',
      accountId: 'acc-b5',
      conversationId: 'b5',
      sessionId: 'sess-b5',
      createdAt: 1_700_000_000_000
    })
    expect(sidebarBotOrder(useBotStore.getState()).map(b => b.id)).toEqual([
      'b-leader', 'b5', 'b1', 'b2', 'b3', 'b4'
    ])

    // User manually moves b5 back down, then a duplicate receipt of the same reply arrives -> must not re-promote.
    useBotStore.getState().reorderBot('b5', 'g-default', null)
    expect(sidebarBotOrder(useBotStore.getState()).map(b => b.id)).toEqual([
      'b-leader', 'b1', 'b2', 'b3', 'b4', 'b5'
    ])
    useBotStore.getState().receiveMessage({
      id: 'reply-b5-1',
      text: '任务完成了',
      accountId: 'acc-b5',
      conversationId: 'b5',
      sessionId: 'sess-b5',
      createdAt: 1_700_000_000_000
    })
    expect(sidebarBotOrder(useBotStore.getState()).map(b => b.id)).toEqual([
      'b-leader', 'b1', 'b2', 'b3', 'b4', 'b5'
    ])
  })

  it('promotes on background history sync only when a new unread reply arrives, not for already-read history', async () => {
    const w1 = makeBot('w1', 'g-work', 'w1')
    const w2 = makeBot('w2', 'g-work', 'w2')
    const w3 = makeBot('w3', 'g-work', 'w3')
    seedWorkspace([w1, w2, w3])

    // 1. Already-read history sync for w3 -> order stays unchanged.
    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'getSessionMessages') {
        return {
          ok: true,
          data: {
            unread: false,
            messages: [
              { id: 'hermes_1', role: 'user', text: 'hi', createdAt: 1_700_000_001_000 },
              { id: 'hermes_2', role: 'assistant', text: 'old reply', createdAt: 1_700_000_002_000 }
            ]
          }
        }
      }
      return { ok: true, data: 'idle' }
    })
    await useBotStore.getState().refreshHermesChat('w3', true)
    expect(useBotStore.getState().bots.map(b => b.id)).toEqual(['w1', 'w2', 'w3'])

    // 2. Gateway reports a new unread reply for w3 -> w3 jumps to top of g-work.
    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'getSessionMessages') {
        return {
          ok: true,
          data: {
            unread: true,
            messages: [
              { id: 'hermes_1', role: 'user', text: 'hi', createdAt: 1_700_000_001_000 },
              { id: 'hermes_2', role: 'assistant', text: 'old reply', createdAt: 1_700_000_002_000 },
              { id: 'hermes_3', role: 'user', text: 'next', createdAt: 1_700_000_003_000 },
              { id: 'hermes_4', role: 'assistant', text: 'fresh reply', createdAt: 1_700_000_004_000 }
            ]
          }
        }
      }
      if (req.op === 'sessionLiveStatus') return { ok: true, data: 'idle' }
      return { ok: true, data: {} }
    })
    await useBotStore.getState().refreshHermesChat('w3', true)
    await vi.waitFor(() => {
      expect(useBotStore.getState().hermesReplies[hermesConversationScope(w3)]?.unread).toBe(true)
    })
    expect(useBotStore.getState().bots.map(b => b.id)).toEqual(['w3', 'w1', 'w2'])

    // 3. Legacy gateway (no unread flag): baseline then a new reply on w2 -> w2 jumps to top of g-work.
    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'getSessionMessages') {
        return {
          ok: true,
          data: {
            messages: [
              { id: 'hermes_10', role: 'user', text: 'q1', createdAt: 1_700_000_010_000 },
              { id: 'hermes_11', role: 'assistant', text: 'a1', createdAt: 1_700_000_011_000 }
            ]
          }
        }
      }
      return { ok: true, data: 'idle' }
    })
    await useBotStore.getState().refreshHermesChat('w2', true)
    // First baseline sync does not promote.
    expect(useBotStore.getState().bots.map(b => b.id)).toEqual(['w3', 'w1', 'w2'])

    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'getSessionMessages') {
        return {
          ok: true,
          data: {
            messages: [
              { id: 'hermes_10', role: 'user', text: 'q1', createdAt: 1_700_000_010_000 },
              { id: 'hermes_11', role: 'assistant', text: 'a1', createdAt: 1_700_000_011_000 },
              { id: 'hermes_12', role: 'user', text: 'q2', createdAt: 1_700_000_012_000 },
              { id: 'hermes_13', role: 'assistant', text: 'a2', createdAt: 1_700_000_013_000 }
            ]
          }
        }
      }
      if (req.op === 'sessionLiveStatus') return { ok: true, data: 'unsupported' }
      return { ok: true, data: {} }
    })
    await useBotStore.getState().refreshHermesChat('w2', true)
    await vi.waitFor(() => {
      expect(useBotStore.getState().hermesReplies[hermesConversationScope(w2)]?.id).toBe('hermes_13')
    })
    expect(useBotStore.getState().bots.map(b => b.id)).toEqual(['w2', 'w3', 'w1'])
  })

  it('does not re-promote when modern gateway history sync hydrates an already-counted live reply, but promotes on a subsequent new reply', async () => {
    const b1 = makeBot('b1', 'g-work', 'p1')
    const b2 = makeBot('b2', 'g-work', 'p2')
    const b3 = makeBot('b3', 'g-work', 'p3')
    seedWorkspace([b1, b2, b3])

    // b2 receives live reply -> promoted to top of g-work: [b2, b1, b3]
    useBotStore.getState().receiveMessage({
      id: 'live-b2-1',
      text: '已搞定',
      accountId: 'acc-b2',
      conversationId: 'b2',
      sessionId: 'sess-b2',
      createdAt: 1_700_000_010_000
    })
    expect(useBotStore.getState().bots.map(b => b.id)).toEqual(['b2', 'b1', 'b3'])

    // b3 then receives a newer live reply -> b3 becomes top: [b3, b2, b1]
    useBotStore.getState().receiveMessage({
      id: 'live-b3-1',
      text: '我最新回复',
      accountId: 'acc-b3',
      conversationId: 'b3',
      sessionId: 'sess-b3',
      createdAt: 1_700_000_020_000
    })
    expect(useBotStore.getState().bots.map(b => b.id)).toEqual(['b3', 'b2', 'b1'])

    // Background history sync hydrates b2's same reply with gateway historyId + unread: true -> must NOT overtake b3
    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'getSessionMessages') {
        return {
          ok: true,
          data: {
            unread: true,
            messages: [
              { id: 'hermes_19', role: 'user', text: 'do it', createdAt: 1_700_000_005_000 },
              { id: 'hermes_20', role: 'assistant', text: '已搞定', createdAt: 1_700_000_010_500 }
            ]
          }
        }
      }
      if (req.op === 'sessionLiveStatus') return { ok: true, data: 'idle' }
      return { ok: true, data: {} }
    })
    await useBotStore.getState().refreshHermesChat('b2', true)
    await vi.waitFor(() => {
      expect(useBotStore.getState().hermesReplies[hermesConversationScope(b2)]).toMatchObject({
        id: 'hermes_20', historyId: 'hermes_20', gateway: true, unread: true
      })
    })
    expect(useBotStore.getState().bots.map(b => b.id)).toEqual(['b3', 'b2', 'b1'])

    // Later a genuinely new reply (even with identical text) arrives for b2 -> b2 promotes to top
    rpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'getSessionMessages') {
        return {
          ok: true,
          data: {
            unread: true,
            messages: [
              { id: 'hermes_19', role: 'user', text: 'do it', createdAt: 1_700_000_005_000 },
              { id: 'hermes_20', role: 'assistant', text: '已搞定', createdAt: 1_700_000_010_500 },
              { id: 'hermes_21', role: 'user', text: 'again', createdAt: 1_700_000_030_000 },
              { id: 'hermes_22', role: 'assistant', text: '已搞定', createdAt: 1_700_000_035_000 }
            ]
          }
        }
      }
      if (req.op === 'sessionLiveStatus') return { ok: true, data: 'idle' }
      return { ok: true, data: {} }
    })
    await useBotStore.getState().refreshHermesChat('b2', true)
    await vi.waitFor(() => {
      expect(useBotStore.getState().hermesReplies[hermesConversationScope(b2)]?.historyId).toBe('hermes_22')
    })
    expect(useBotStore.getState().bots.map(b => b.id)).toEqual(['b2', 'b3', 'b1'])
  })

  it('preserves the implicit default sidebarLeader when another gateway default-profile bot is promoted', () => {
    const w1 = makeBot('w1', 'g-work', 'p1')
    const g1Default = makeBot('g1-default', 'g-default', 'default')
    const g2Default = makeBot('g2-default', 'g-work', 'default', {
      hermesFace: { group: 'gw-2', profile: 'default', shape: 'circle', color: '#444', title: 'g2', animated: false }
    })
    const bots = [w1, g1Default, g2Default]

    expect(sidebarBotOrder({ bots, groups, collapsedGroups: {} }).map(b => b.id)).toEqual([
      'g1-default', 'w1', 'g2-default'
    ])

    const promoted = promoteBotInGroup(bots, 'g2-default')
    seedWorkspace(bots)
    useBotStore.getState().reorderBot('g2-default', 'g-work', 'w1')
    expect(sidebarBotOrder(useBotStore.getState()).map(bot => bot.id)).toEqual(['g1-default', 'g2-default', 'w1'])
    // g1-default remains Cmd+1 leader; g2-default moves to top of g-work ahead of w1.
    expect(sidebarBotOrder({ bots: promoted, groups, collapsedGroups: {} }).map(b => b.id)).toEqual([
      'g1-default', 'g2-default', 'w1'
    ])
  })

  it.each(['Workspace', 'Bot 对话'])('keeps an ordinary group collapsed after renaming it to %s', name => {
    seedWorkspace([makeBot('ordinary', 'g-default', 'other')])
    const store = useBotStore.getState()
    store.renameGroup('g-default', 'Old')
    store.toggleGroup('g-default')
    expect(sidebarBotOrder(useBotStore.getState())).toEqual([])
    store.renameGroup('g-default', name)
    expect(sidebarBotOrder(useBotStore.getState())).toEqual([])
  })

  it('sorts working/approval/subagent/background bots ahead of unread and idle within each group without crossing groups or displacing leader', () => {
    const leader = makeBot('b-leader', 'g-default', 'default', { pinned: true })
    const idle1 = makeBot('idle1', 'g-default', 'idle1')
    const unread1 = makeBot('unread1', 'g-default', 'unread1')
    const typingBot = makeBot('typing1', 'g-default', 'typing1')
    const idle2 = makeBot('idle2', 'g-default', 'idle2')
    const unread2 = makeBot('unread2', 'g-default', 'unread2')
    const gwWorking = makeBot('gw-work', 'g-default', 'gw-work')
    const approvalBot = makeBot('approval1', 'g-default', 'approval1')
    const subagentBot = makeBot('subagent1', 'g-default', 'subagent1')
    const bgBot = makeBot('bg1', 'g-default', 'bg1')
    const offlineTyping = makeBot('offline1', 'g-default', 'offline1')
    const wIdle = makeBot('w-idle', 'g-work', 'w-idle')
    const wUnread = makeBot('w-unread', 'g-work', 'w-unread')
    const wWorking = makeBot('w-work', 'g-work', 'w-work')

    const bots = [
      leader,
      idle1,
      unread1,
      typingBot,
      idle2,
      unread2,
      gwWorking,
      approvalBot,
      subagentBot,
      bgBot,
      offlineTyping,
      wIdle,
      wUnread,
      wWorking
    ]
    const accounts = Object.fromEntries(
      bots.map(b => [b.activeAccountId, makeAccount(b.id, b.id === 'offline1' ? { status: 'offline' } : {})])
    )
    const gwWorkingKey = hermesModelTargetKey(gwWorking.activeAccountId, gwWorking.activeSessionId)
    const subagentKey = hermesModelTargetKey(subagentBot.activeAccountId, subagentBot.activeSessionId)
    const bgKey = hermesModelTargetKey(bgBot.activeAccountId, bgBot.activeSessionId)
    const wWorkingKey = hermesModelTargetKey(wWorking.activeAccountId, wWorking.activeSessionId)

    const snapshot: SidebarBotActivitySnapshot = {
      accounts,
      typing: {
        [typingBot.id]: true,
        [offlineTyping.id]: true
      },
      hermesReplies: {
        [hermesConversationScope(unread1)]: { id: 'r1', unread: true },
        [hermesConversationScope(unread2)]: { id: 'r2', unread: true },
        [hermesConversationScope(wUnread)]: { id: 'rw1', unread: true }
      },
      approvalsByAccount: {
        [approvalBot.activeAccountId]: {
          botId: approvalBot.id,
          sessionId: approvalBot.activeSessionId,
          sessionKey: approvalBot.hermesSessionKey,
          requestId: 'req-1',
          pending: [{ id: 'ap-1', status: 'pending', title: 'Run shell' }]
        }
      },
      sessionActivity: {
        gatewayTurns: {
          [gwWorkingKey]: 'working',
          [wWorkingKey]: 'waiting'
        }
      },
      subagentsBySession: {
        [subagentKey]: { busy: true, count: 2 }
      },
      backgroundCountBySession: {
        [bgKey]: 1
      }
    }

    // Tier classification checks
    expect(botSidebarActivityTier(typingBot, snapshot)).toBe(0)
    expect(botSidebarActivityTier(gwWorking, snapshot)).toBe(0)
    expect(botSidebarActivityTier(approvalBot, snapshot)).toBe(0)
    expect(botSidebarActivityTier(subagentBot, snapshot)).toBe(0)
    expect(botSidebarActivityTier(bgBot, snapshot)).toBe(0)
    expect(botSidebarActivityTier(wWorking, snapshot)).toBe(0)
    expect(botSidebarActivityTier(unread1, snapshot)).toBe(1)
    expect(botSidebarActivityTier(unread2, snapshot)).toBe(1)
    expect(botSidebarActivityTier(idle1, snapshot)).toBe(2)
    expect(botSidebarActivityTier(offlineTyping, snapshot)).toBe(2)

    // Group-scoped stable ordering: leader stays at index 0; tier 0 > tier 1 > tier 2;
    // relative order within each tier is preserved; g-work does not cross into g-default.
    const ordered = sidebarBotOrder({ bots, groups, collapsedGroups: {}, accounts }, snapshot)
    expect(ordered.map(b => b.id)).toEqual([
      'b-leader',
      'typing1',
      'gw-work',
      'approval1',
      'subagent1',
      'bg1',
      'unread1',
      'unread2',
      'idle1',
      'idle2',
      'offline1',
      'w-work',
      'w-unread',
      'w-idle'
    ])

    // Already-sorted slice returns the exact same array reference without unnecessary copies.
    const sortedWork = [wWorking, wUnread, wIdle]
    expect(sortGroupBotsByActivity(sortedWork, snapshot)).toBe(sortedWork)
  })

  it('aligns selectAdjacentBot (Option+Up/Down) with activity-sorted sidebar order across live auxiliary stores', () => {
    const leader = makeBot('b-leader', 'g-default', 'default', { pinned: true })
    const bIdle = makeBot('b-idle', 'g-default', 'p1')
    const bUnread = makeBot('b-unread', 'g-default', 'p2')
    const bWorking = makeBot('b-working', 'g-default', 'p3')
    const bSubagent = makeBot('b-subagent', 'g-default', 'p4')
    seedWorkspace([leader, bIdle, bUnread, bWorking, bSubagent])

    useBotStore.setState({
      selectedBotId: leader.id,
      hermesReplies: {
        [hermesConversationScope(bUnread)]: { id: 'reply-1', unread: true }
      }
    })
    useHermesSessionActivity.getState().observeGatewayTurn(
      hermesModelTargetKey(bWorking.activeAccountId, bWorking.activeSessionId),
      'working'
    )
    useHermesSubagentProgress.getState().observe({
      type: 'activity',
      accountId: bSubagent.activeAccountId,
      sessionId: bSubagent.activeSessionId,
      requestId: 'req-sub-1',
      activityCode: 'working',
      busy: true,
      subagents: 1,
      subagentList: []
    })

    const state = useBotStore.getState()
    expect(sidebarBotOrder(state, readSidebarBotActivitySnapshot(state)).map(b => b.id)).toEqual([
      'b-leader', 'b-working', 'b-subagent', 'b-unread', 'b-idle'
    ])

    useBotStore.getState().selectAdjacentBot(1)
    expect(useBotStore.getState().selectedBotId).toBe('b-working')
    useBotStore.getState().selectAdjacentBot(1)
    expect(useBotStore.getState().selectedBotId).toBe('b-subagent')
    useBotStore.getState().selectAdjacentBot(1)
    expect(useBotStore.getState().selectedBotId).toBe('b-unread')
    useBotStore.getState().selectAdjacentBot(1)
    expect(useBotStore.getState().selectedBotId).toBe('b-idle')
    useBotStore.getState().selectAdjacentBot(-1)
    expect(useBotStore.getState().selectedBotId).toBe('b-unread')
  })
})
