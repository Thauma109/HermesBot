import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type {
  HermesGroupChat,
  HermesGroupChatDriverStatus,
  HermesGroupChatEvent
} from '@shared/ipc'
import type { Bot } from '@/types'
import {
  activePausedDiscussions,
  buildGroupEventsFromClassic,
  findBotForGroupMember,
  formatGroupTimestamp,
  groupNotesBytes,
  groupRoomMemberHints,
  MAX_GROUP_NOTES_BYTES,
  MAX_GROUP_PURPOSE_CHARS,
  memberHandleOf
} from './groupFormat'
import { GroupMessageFeed } from './GroupMessageFeed'
import {
  detectMentionQuery,
  filterGroupMentionOptions,
  GroupComposer,
  insertMentionText
} from './GroupComposer'
import {
  buildCreateMembersFromProfiles,
  CreateGroupChatDialog,
  GroupDisbandDialog,
  GroupMembersDialog,
  validateGroupCreateSelection,
  validateGroupMembersDraft
} from './GroupDialogs'

vi.mock('@/components/ui/Dialog', () => ({
  Dialog: ({
    open,
    title,
    description,
    showDescription,
    children,
    footer
  }: {
    open: boolean
    title: string
    description?: string
    showDescription?: boolean
    children?: React.ReactNode
    footer?: React.ReactNode
  }) =>
    open
      ? React.createElement(
          'div',
          { role: 'dialog', 'aria-label': title },
          React.createElement('h2', null, title),
          showDescription && description ? React.createElement('p', null, description) : null,
          children,
          footer ? React.createElement('footer', null, footer) : null
        )
      : null
}))

const sampleBots: Bot[] = [
  {
    id: 'bot-bot-d',
    name: '助手D',
    emoji: '',
    description: '',
    platformId: 'hermes',
    groupId: 'g-1',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    hermesFace: { profile: 'bot-d', group: 'gw-1', shape: 'blob', color: 'blue', title: '助手D', animated: false },
    memory: [],
    notes: '',
    createdAt: 0,
    unread: 0
  },
  {
    id: 'bot-coder',
    name: '代码助手',
    emoji: '',
    description: '',
    platformId: 'hermes',
    groupId: 'g-1',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    hermesFace: { profile: 'coder', group: 'gw-1', shape: 'hex', color: 'green', title: '代码助手', animated: false },
    memory: [],
    notes: '',
    createdAt: 0,
    unread: 0
  }
]

const sampleRoom: HermesGroupChat = {
  roomId: 'room-arch',
  profile: 'default',
  name: '架构评审群',
  members: [
    { id: 'm-1', name: '助手D', profile: 'bot-d', handle: 'bot-d', target: { kind: 'local', profile: 'bot-d' } },
    { id: 'm-2', name: '代码助手', profile: 'coder', handle: 'coder', target: { kind: 'local', profile: 'coder' } },
    { id: 'm-peer', name: '远端评审', handle: 'remote_rev', target: { kind: 'peer', profile: 'peer-a' } }
  ]
}

describe('groupFormat', () => {
  it('computes UTF-8 byte lengths accurately for ASCII, CJK, and emoji', () => {
    expect(MAX_GROUP_PURPOSE_CHARS).toBe(500)
    expect(MAX_GROUP_NOTES_BYTES).toBe(4096)
    expect(groupNotesBytes('hello')).toBe(5)
    expect(groupNotesBytes('中文')).toBe(6)
    expect(groupNotesBytes('🚀')).toBe(4)
    expect(groupNotesBytes('群聊abc🚀')).toBe(6 + 3 + 4)
  })

  it('extracts canonical handles in priority order: handle -> profile -> id', () => {
    expect(memberHandleOf({ id: 'm1', name: 'A', profile: 'p1', handle: '@h1' })).toBe('h1')
    expect(memberHandleOf({ id: 'm2', name: 'B', profile: 'p2' })).toBe('p2')
    expect(memberHandleOf({ id: 'm3', name: 'C' })).toBe('m3')
  })

  it('disambiguates only duplicate-name members in groupRoomMemberHints', () => {
    const hints = groupRoomMemberHints([
      { id: 'm-a', name: '助手', profile: 'alpha', handle: 'alpha' },
      { id: 'm-b', name: '助手', profile: 'beta', handle: 'beta' },
      { id: 'm-c', name: '独一无二', profile: 'solo', handle: 'solo' }
    ])
    expect(hints.get('m-a')).toBe('@alpha')
    expect(hints.get('m-b')).toBe('@beta')
    expect(hints.has('m-c')).toBe(false)
  })

  it('evaluates activePausedDiscussions two-pass fencing and maxContinues cap', () => {
    const basePaused: HermesGroupChatEvent[] = [
      { seq: 1, eventId: 'u-1', kind: 'message.user', text: '讨论一下', threadId: 't-1' },
      { seq: 2, eventId: 'act-1', kind: 'room.activity', activityStatus: 'bounded', discussionEventId: 'disc-1', threadId: 't-1' }
    ]
    expect([...activePausedDiscussions(basePaused)]).toEqual(['disc-1'])

    // Fenced by room.stop_requested
    expect(
      activePausedDiscussions([...basePaused, { seq: 3, kind: 'room.stop_requested' }]).size
    ).toBe(0)

    // Fenced by room.members_changed
    expect(
      activePausedDiscussions([...basePaused, { seq: 3, kind: 'room.members_changed' }]).size
    ).toBe(0)

    // Fenced by room.continued for the same discussion
    expect(
      activePausedDiscussions([
        ...basePaused,
        { seq: 3, kind: 'room.continued', discussionEventId: 'disc-1' }
      ]).size
    ).toBe(0)

    // Fenced by new message.user in the SAME thread, but NOT by another thread
    expect(
      activePausedDiscussions([
        ...basePaused,
        { seq: 3, kind: 'message.user', text: 'other thread', threadId: 't-2' }
      ]).has('disc-1')
    ).toBe(true)
    expect(
      activePausedDiscussions([
        ...basePaused,
        { seq: 3, kind: 'message.user', text: 'same thread', threadId: 't-1' }
      ]).size
    ).toBe(0)

    // Re-paused after 1 continue: allowed when maxContinues=2, blocked when maxContinues=1
    const repaused: HermesGroupChatEvent[] = [
      ...basePaused,
      { seq: 3, kind: 'room.continued', discussionEventId: 'disc-1' },
      { seq: 4, eventId: 'act-2', kind: 'room.activity', activityStatus: 'bounded', discussionEventId: 'disc-1', threadId: 't-1' }
    ]
    expect(activePausedDiscussions(repaused, 2).has('disc-1')).toBe(true)
    expect(activePausedDiscussions(repaused, 1).size).toBe(0)
  })

  it('converts classic room recentMessages into unified HermesGroupChatEvent[]', () => {
    const classicRoom: HermesGroupChat = {
      roomId: 'classic/id:1',
      profile: 'default',
      name: '经典群',
      members: [{ id: '0', name: '助手D', profile: 'bot-d' }],
      recentMessages: [
        { seq: 1, author: '我', text: '你好', createdAt: 1_700_000_000_000 },
        { seq: 2, author: 'bot-d', text: '收到', createdAt: Number.NaN }
      ]
    }
    const events = buildGroupEventsFromClassic(classicRoom)
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      seq: 1,
      kind: 'message.user',
      actorKind: 'user',
      author: '我',
      text: '你好',
      createdAt: 1_700_000_000_000
    })
    expect(events[1]).toMatchObject({
      seq: 2,
      kind: 'message.member',
      actorKind: 'member',
      author: '助手D',
      memberId: '0',
      text: '收到'
    })
    expect(events[1]?.createdAt).toBeUndefined()
  })

  it('safely formats timestamps and rejects non-finite values', () => {
    expect(formatGroupTimestamp(undefined)).toBe('')
    expect(formatGroupTimestamp(Number.NaN)).toBe('')
    expect(formatGroupTimestamp(Number.POSITIVE_INFINITY)).toBe('')
    expect(formatGroupTimestamp(0)).toBe('')
    expect(formatGroupTimestamp(Date.now())).toMatch(/^\d{2}:\d{2}$/)
  })
})

describe('GroupMessageFeed', () => {
  it('renders member message with merged tool calls, paused discussion card, typing status, and approval gating', () => {
    const events: HermesGroupChatEvent[] = [
      { seq: 1, eventId: 'u-1', kind: 'message.user', actorKind: 'user', author: '我', text: '请评审方案', scheduled: true },
      { seq: 2, kind: 'room.routed', routedMemberIds: ['m-1'] },
      {
        seq: 3,
        eventId: 't-1',
        kind: 'turn.tools',
        messageEventId: 'm-evt-1',
        tools: [{ id: 'tc-1', name: 'read_file', status: 'completed', summary: 'docs/architecture.md' }]
      },
      {
        seq: 4,
        eventId: 'm-evt-1',
        kind: 'message.member',
        actorKind: 'member',
        memberId: 'm-1',
        author: '助手D',
        text: '整体架构合理。'
      },
      {
        seq: 5,
        eventId: 'act-1',
        kind: 'room.activity',
        activityStatus: 'bounded',
        discussionEventId: 'disc-1',
        messageCount: 6
      }
    ]

    const driverStatus: HermesGroupChatDriverStatus = {
      working: true,
      maxContinues: 3,
      memberActivity: [
        { memberId: 'm-2', status: 'working', toolName: 'grep_search' }
      ],
      pendingActions: [
        {
          kind: 'approval',
          memberId: 'm-1',
          taskId: 'task-ok',
          executionGeneration: 1,
          requestId: 'req-1',
          approval: { command: 'npm test', toolName: 'terminal' }
        },
        {
          kind: 'approval',
          memberId: 'm-2',
          taskId: 'task-unreviewable',
          executionGeneration: 1,
          requestId: 'req-2',
          approval: { toolName: 'terminal' }
        },
        {
          kind: 'retry',
          memberId: 'm-2',
          taskId: 'task-retry',
          executionGeneration: 2
        }
      ]
    }

    const html = renderToStaticMarkup(
      React.createElement(GroupMessageFeed, {
        room: sampleRoom,
        events,
        bots: sampleBots,
        driverStatus,
        leadMemberId: 'm-1',
        hasMore: true,
        onLoadMore: vi.fn(),
        onContinue: vi.fn(),
        onStop: vi.fn(),
        onApprove: vi.fn(),
        onRetryTask: vi.fn()
      })
    )

    expect(html).toContain('加载更多后续消息')
    expect(html.indexOf('data-group-load-more')).toBeGreaterThan(html.indexOf('data-group-seq="4"'))
    expect(html).toContain('定时')
    expect(html).toContain('已路由给 助手D')
    expect(html).toContain('使用了 1 个工具')
    expect(html).toContain('read_file')
    expect(html).toContain('整体架构合理。')
    expect(html).toContain('data-group-lead-badge')
    expect(html).toContain('@bot-d')
    expect(html).toContain('data-group-paused-card="disc-1"')
    expect(html).toContain('讨论已达本轮上限')
    expect(html).toContain('继续讨论')
    expect(html).toContain('正在思考 · 调用 grep_search…')

    // Approval card with reviewable command has enabled 允许本次
    const okCardIdx = html.indexOf('data-group-approval-card="task-ok"')
    const badCardIdx = html.indexOf('data-group-approval-card="task-unreviewable"')
    const retryCardIdx = html.indexOf('data-group-retry-card="task-retry"')
    expect(okCardIdx).toBeGreaterThan(-1)
    expect(badCardIdx).toBeGreaterThan(okCardIdx)
    expect(retryCardIdx).toBeGreaterThan(badCardIdx)

    const okCardHtml = html.slice(okCardIdx, badCardIdx)
    expect(okCardHtml).toContain('npm test')
    expect(okCardHtml).toMatch(/<button[^>]*>允许本次<\/button>/)
    expect(okCardHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>允许本次<\/button>/)

    // Approval card without command/description disables 允许本次 and shows notice
    const badCardHtml = html.slice(badCardIdx, retryCardIdx)
    expect(badCardHtml).toContain('缺少可审阅的命令或操作说明')
    expect(badCardHtml).toMatch(/<button[^>]*disabled=""[^>]*>允许本次<\/button>/)

    // Retry card renders 重试 button
    expect(html.slice(retryCardIdx)).toContain('重试')
  })

  it('hides paused action card after fence and renders system failure/unavailable pills', () => {
    // Regression: unscoped room.continued (carrying its own eventId without discussionEventId) must globally fence earlier bounded cards.
    const globalContinueActive = activePausedDiscussions([
      { seq: 1, eventId: 'act-1', kind: 'room.activity', activityStatus: 'bounded', discussionEventId: 'disc-1' },
      { seq: 2, eventId: 'cont-global-1', kind: 'room.continued' }
    ])
    expect(globalContinueActive.size).toBe(0)

    const events: HermesGroupChatEvent[] = [
      { seq: 1, eventId: 'act-old', kind: 'room.activity', activityStatus: 'bounded', discussionEventId: 'disc-old' },
      { seq: 2, kind: 'room.stop_requested' },
      { seq: 3, kind: 'room.members_changed', members: sampleRoom.members },
      { seq: 4, kind: 'turn.failed', memberId: 'm-1', error: '模型超时' },
      { seq: 5, kind: 'turn.cancelled', memberId: 'm-2' },
      { seq: 6, kind: 'turn.deferred', memberId: 'm-1', reason: '等待主责' },
      { seq: 7, kind: 'member.unavailable', memberId: 'm-peer', reason: '节点离线' },
      { seq: 8, kind: 'room.disbanded' }
    ]
    const html = renderToStaticMarkup(
      React.createElement(GroupMessageFeed, {
        room: sampleRoom,
        events,
        bots: sampleBots,
        onContinue: vi.fn(),
        onStop: vi.fn()
      })
    )
    expect(html).not.toContain('data-group-paused-card')
    expect(html).toContain('讨论曾达本轮上限')
    expect(html).toContain('已请求停止讨论')
    expect(html).toContain('群聊成员已更新（当前 3 人）')
    expect(html).toContain('助手D 回复失败：模型超时')
    expect(html).toContain('代码助手 已取消回复')
    expect(html).toContain('助手D 本轮暂缓回复（等待主责）')
    expect(html).toContain('远端评审 暂时不可用（节点离线）')
    expect(html).toContain('群聊已解散')
  })

  it('renders non-message control and error events carrying user/member actorKind as system pills instead of blank bubbles', () => {
    const events: HermesGroupChatEvent[] = [
      { seq: 1, eventId: 'ev-stop', kind: 'room.stop_requested', actorKind: 'user', author: '我' },
      { seq: 2, eventId: 'ev-cont', kind: 'room.continued', actorKind: 'user', author: '我' },
      { seq: 3, eventId: 'ev-fail', kind: 'turn.failed', actorKind: 'member', memberId: 'm-1', author: '助手D', error: 'timeout' },
      { seq: 4, eventId: 'ev-cancel', kind: 'turn.cancelled', actorKind: 'member', memberId: 'm-2', author: '代码助手' }
    ]

    const html = renderToStaticMarkup(
      React.createElement(GroupMessageFeed, {
        room: sampleRoom,
        events,
        bots: sampleBots
      })
    )

    expect(html).not.toContain('data-group-event="message.user"')
    expect(html).not.toContain('data-group-event="message.member"')
    expect(html).toContain('data-group-system-event="room.stop_requested"')
    expect(html).toContain('已请求停止讨论')
    expect(html).toContain('data-group-system-event="room.continued"')
    expect(html).toContain('已继续讨论')
    expect(html).toContain('data-group-system-event="turn.failed"')
    expect(html).toContain('助手D 回复失败：timeout')
    expect(html).toContain('data-group-system-event="turn.cancelled"')
    expect(html).toContain('代码助手 已取消回复')
  })

  it('does not attribute a former member’s message to a namesake or guess among duplicate authors', () => {
    const render = (memberId?: string, members = sampleRoom.members) => renderToStaticMarkup(
      React.createElement(GroupMessageFeed, {
        room: { ...sampleRoom, members }, bots: sampleBots, leadMemberId: 'm-1',
        events: [{ seq: 1, eventId: 'evt', kind: 'message.member', memberId, author: '助手D', text: '先前的消息' }],
        onReply: vi.fn()
      })
    )
    expect(render('departed')).toContain('先前的消息')
    expect(render('departed')).not.toMatch(/@bot-d|Lead/)
    expect(render(undefined, [...sampleRoom.members, { id: 'other', name: '助手D' }])).not.toMatch(/@bot-d|Lead/)
    expect(render()).toContain('@bot-d')
    expect(render('m-1')).toContain('Lead')
  })

  it('never falls back to another gateway for creation payloads or member avatars', () => {
    const member = sampleRoom.members[0]!
    expect(findBotForGroupMember(member, sampleBots, 'acc-2', 'gw-2')).toBeUndefined()
    expect(findBotForGroupMember(member, sampleBots, 'acc-2')).toBeUndefined()
    expect(findBotForGroupMember(member, sampleBots, 'acc-1', 'gw-2')).toBeUndefined()
    expect(buildCreateMembersFromProfiles(['bot-d', 'coder'], sampleBots, 'acc-2', 'gw-2'))
      .toEqual([{ memberId: 'bot-d', profile: 'bot-d', handle: 'bot-d' },
        { memberId: 'coder', profile: 'coder', handle: 'coder' }])
    expect(findBotForGroupMember({ ...member, target: { kind: 'peer', profile: 'bot-d' } },
      sampleBots, 'acc-1', 'gw-1')).toBeUndefined()
  })

  it('prefers matching gateway group in findBotForGroupMember when multiple gateways share a profile name', () => {
    const botsAcrossGateways: Bot[] = [
      {
        ...sampleBots[0]!,
        id: 'bot-gw1',
        name: '网关1默认',
        activeAccountId: 'acc-gw1',
        accountIds: ['acc-gw1'],
        hermesFace: {
          group: 'gw-1',
          profile: 'default',
          accountId: 'acc-gw1',
          title: '网关1默认',
          shape: 'blob',
          color: '#3b82f6',
          animated: true
        }
      },
      {
        ...sampleBots[1]!,
        id: 'bot-gw2',
        name: '网关2默认',
        activeAccountId: 'acc-gw2',
        accountIds: ['acc-gw2'],
        hermesFace: {
          group: 'gw-2',
          profile: 'default',
          accountId: 'acc-gw2',
          title: '网关2默认',
          shape: 'blob',
          color: '#ef4444',
          animated: true
        }
      }
    ]
    const member = { id: 'm-def', name: 'default', profile: 'default', handle: 'default' }
    expect(findBotForGroupMember(member, botsAcrossGateways, undefined, 'gw-2')?.id).toBe('bot-gw2')
    expect(findBotForGroupMember(member, botsAcrossGateways, undefined, 'gw-1')?.id).toBe('bot-gw1')
  })
})

describe('GroupComposer', () => {
  it('renders read-only footer instead of textarea for classic and disbanded rooms', () => {
    const classicHtml = renderToStaticMarkup(
      React.createElement(GroupComposer, {
        room: sampleRoom,
        bots: sampleBots,
        value: '',
        onChange: vi.fn(),
        onSend: vi.fn(),
        classic: true
      })
    )
    expect(classicHtml).toContain('data-group-readonly-bar')
    expect(classicHtml).toContain('经典只读群聊')
    expect(classicHtml).not.toContain('<textarea')

    const disbandedHtml = renderToStaticMarkup(
      React.createElement(GroupComposer, {
        room: sampleRoom,
        bots: sampleBots,
        value: '',
        onChange: vi.fn(),
        onSend: vi.fn(),
        disbanded: true
      })
    )
    expect(disbandedHtml).toContain('已解散')
    expect(disbandedHtml).not.toContain('<textarea')
  })

  it('locks textarea and renders retry/discard actions when pendingSend is uncertain', () => {
    const html = renderToStaticMarkup(
      React.createElement(GroupComposer, {
        room: sampleRoom,
        bots: sampleBots,
        value: '待确认草稿',
        onChange: vi.fn(),
        onSend: vi.fn(),
        onRetryPending: vi.fn(),
        onDiscardPending: vi.fn(),
        pendingSend: {
          eventId: 'evt-pending-1',
          text: '旧消息',
          status: 'uncertain',
          error: '网络超时'
        }
      })
    )
    expect(html).toContain('data-group-pending-send="uncertain"')
    expect(html).toContain('原 ID 重试')
    expect(html).toContain('放弃')
    expect(html).toContain('网络超时')
    expect(html).toMatch(/<textarea[^>]*disabled=""/)
  })

  it('detects @ mention queries, filters @all and members, and inserts @handle cleanly', () => {
    expect(detectMentionQuery('hello @cod', 10)).toEqual({ start: 6, end: 10, query: 'cod' })
    expect(detectMentionQuery('mail@example.com', 16)).toBeNull()
    expect(detectMentionQuery('@', 1)).toEqual({ start: 0, end: 1, query: '' })

    const allOptions = filterGroupMentionOptions(sampleRoom.members, '')
    expect(allOptions.map(opt => opt.handle)).toEqual(['all', 'bot-d', 'coder', 'remote_rev'])

    const filtered = filterGroupMentionOptions(sampleRoom.members, '助手D')
    expect(filtered.map(opt => opt.handle)).toEqual(['bot-d'])

    const onlyAll = filterGroupMentionOptions(sampleRoom.members, 'all')
    expect(onlyAll.map(opt => opt.handle)).toEqual(['all'])

    expect(insertMentionText('请 @bo 看下', { start: 2, end: 5 }, 'bot-d')).toEqual({
      nextText: '请 @bot-d  看下',
      nextCaret: 9
    })
  })

  it('keeps the longest known dotted handle and its trailing punctuation', () => {
    const members = ['alice', 'alice.dev'].map(handle => ({ id: handle, handle, name: handle }))
    const range = detectMentionQuery('@alice.dev: check', 1, members)
    expect(range?.existingHandle).toBe('alice.dev')
    expect(insertMentionText('@alice.dev: check', range!, 'bob').nextText).toBe('@bob: check')
  })

  it('renders reply quote strip, attachments status pills, and stop button while working', () => {
    const html = renderToStaticMarkup(
      React.createElement(GroupComposer, {
        room: sampleRoom,
        bots: sampleBots,
        value: '',
        onChange: vi.fn(),
        onSend: vi.fn(),
        onStop: vi.fn(),
        working: true,
        replyTo: { eventId: 'e-1', author: '助手D', handle: 'bot-d', preview: '这是原消息摘要' },
        onClearReply: vi.fn(),
        attachments: [
          { id: 'a-1', name: 'spec.md', mime: 'text/markdown', size: 2048, status: 'ready' },
          { id: 'a-2', name: 'big.png', mime: 'image/png', size: 1024, status: 'uploading' }
        ],
        onRemoveAttachment: vi.fn()
      })
    )
    expect(html).toContain('data-group-reply-banner')
    expect(html).toContain('回复 助手D (@bot-d)')
    expect(html).toContain('这是原消息摘要')
    expect(html).toContain('spec.md')
    expect(html).toContain('上传中…')
    expect(html).toContain('aria-label="停止讨论"')
  })
})

describe('GroupDialogs', () => {
  it('enforces 2-6 member count validation in CreateGroupChatDialog', () => {
    expect(
      validateGroupCreateSelection({ accountId: 'acc-1', name: '测试群', selectedProfiles: ['bot-d'] })
    ).toContain('至少选择 2 位')
    expect(
      validateGroupCreateSelection({
        accountId: 'acc-1',
        name: '测试群',
        selectedProfiles: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']
      })
    ).toContain('最多只能选择 6 位')
    expect(
      validateGroupCreateSelection({
        accountId: 'acc-1',
        name: '测试群',
        selectedProfiles: ['bot-d', 'coder']
      })
    ).toBeNull()

    const members = buildCreateMembersFromProfiles(['bot-d', 'all'], sampleBots, 'acc-1')
    expect(members[0]).toMatchObject({ profile: 'bot-d', handle: 'bot-d', displayName: '助手D' })
    expect(members[1]?.handle).not.toBe('all')

    const html = renderToStaticMarkup(
      React.createElement(CreateGroupChatDialog, {
        open: true,
        onOpenChange: vi.fn(),
        gateways: [{ accountId: 'acc-1', label: '本地网关', seatableProfiles: ['bot-d', 'coder'] }],
        bots: sampleBots,
        onSubmit: vi.fn()
      })
    )
    expect(html).toContain('新建群聊')
    expect(html).toContain('已选 0 / 2–6 人')
    expect(html).toContain('助手D')
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>创建群聊<\/button>/)
  })

  it('locks peer members and validates unique non-reserved handles in GroupMembersDialog', () => {
    expect(
      validateGroupMembersDraft([
        { memberId: 'm-1', profile: 'bot-d', handle: 'all' },
        { memberId: 'm-2', profile: 'coder', handle: 'coder' }
      ])
    ).toContain('保留词')

    expect(
      validateGroupMembersDraft([
        { memberId: 'm-1', profile: 'bot-d', handle: 'same' },
        { memberId: 'm-2', profile: 'coder', handle: 'SAME' }
      ])
    ).toContain('重复')

    expect(
      validateGroupMembersDraft([
        { memberId: 'm-1', profile: 'bot-d', handle: 'bot-d' }
      ])
    ).toContain('2–6')

    const html = renderToStaticMarkup(
      React.createElement(GroupMembersDialog, {
        open: true,
        onOpenChange: vi.fn(),
        room: sampleRoom,
        seatableProfiles: ['bot-d', 'coder'],
        bots: sampleBots,
        onSubmit: vi.fn()
      })
    )
    expect(html).toContain('编辑群聊成员')
    expect(html).toContain('data-group-peer-member="m-peer"')
    expect(html).toContain('远程节点')
    expect(html).toMatch(/data-group-peer-member="m-peer"[\s\S]*?<input[^>]*type="checkbox"[^>]*disabled=""[^>]*checked=""/)
  })

  it('renders irreversible warning and cancel/confirm actions in GroupDisbandDialog', () => {
    const html = renderToStaticMarkup(
      React.createElement(GroupDisbandDialog, {
        open: true,
        onOpenChange: vi.fn(),
        roomName: '架构评审群',
        onConfirm: vi.fn()
      })
    )
    expect(html).toContain('解散群聊「架构评审群」？')
    expect(html).toContain('无法恢复')
    expect(html).toContain('取消')
    expect(html).toContain('确认解散')
  })

  it('shows read-only bar when canSend is false and locks reply/attachment/stop controls while busy', () => {
    const noSendHtml = renderToStaticMarkup(
      React.createElement(GroupComposer, {
        room: sampleRoom,
        bots: sampleBots,
        value: '',
        onChange: vi.fn(),
        canSend: false,
        onSend: vi.fn()
      })
    )
    expect(noSendHtml).toContain('data-group-readonly-bar')
    expect(noSendHtml).toContain('当前网关不支持在此群聊发送消息')
    expect(noSendHtml).not.toContain('<textarea')

    const busyHtml = renderToStaticMarkup(
      React.createElement(GroupComposer, {
        room: sampleRoom,
        bots: sampleBots,
        value: '正在发送中',
        onChange: vi.fn(),
        working: true,
        stopping: true,
        pendingSend: { eventId: 'ev-1', text: '正在发送中', status: 'sending' },
        replyTo: { eventId: 'u-1', author: '助手D', preview: '原文' },
        onClearReply: vi.fn(),
        attachments: [{ id: 'a-1', name: 'spec.md', mime: 'text/markdown', size: 120, status: 'ready' }],
        onRemoveAttachment: vi.fn(),
        onSend: vi.fn(),
        onStop: vi.fn()
      })
    )
    expect(busyHtml).toMatch(/<button[^>]*aria-label="取消回复"[^>]*disabled=""/)
    expect(busyHtml).toMatch(/<button[^>]*aria-label="移除 spec\.md"[^>]*disabled=""/)
    expect(busyHtml).toMatch(/<button[^>]*disabled=""[^>]*aria-label="停止讨论"/)
  })

  it('locks existing seated member handles in GroupMembersDialog while preserving peer target metadata', () => {
    const digest = 'b'.repeat(64)
    const roomWithPeer: HermesGroupChat = {
      ...sampleRoom,
      members: [
        { id: 'm-math', name: 'math', profile: 'math', handle: 'math', target: { kind: 'local', profile: 'math' } },
        {
          id: 'm-peer',
          name: 'remote',
          profile: 'remote-eng',
          handle: 'remote',
          target: {
            kind: 'peer',
            profile: 'remote-eng',
            peerId: 'peer-9',
            installationId: 'inst-9',
            capabilityDigest: digest
          }
        }
      ]
    }
    const html = renderToStaticMarkup(
      React.createElement(GroupMembersDialog, {
        open: true,
        onOpenChange: vi.fn(),
        room: roomWithPeer,
        seatableProfiles: ['math', 'english'],
        bots: sampleBots,
        onSubmit: vi.fn()
      })
    )
    expect(html).toContain('已有成员的代号不可修改')
    expect(html).toMatch(/<input[^>]*disabled=""[^>]*aria-label="math 的代号"/)
    expect(html).toContain('@remote')
  })
})
