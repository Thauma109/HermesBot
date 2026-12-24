import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'
import { BotListItem } from './BotListItem'
import { BotList } from './BotList'
import { hermesConversationScope, usePrefsStore } from '@/store/prefsStore'

// SSR normally reads the initial snapshot. Exercise changes to the live preferences too.
vi.mock('@/store/prefsStore', async original => {
  const real = await original<typeof import('@/store/prefsStore')>()
  const current = real.usePrefsStore.getState
  return { ...real, usePrefsStore: Object.assign(
    <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()), real.usePrefsStore
  ) }
})

vi.mock('@/store/botStore', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/botStore')>()
  const current = real.useBotStore.getState
  return {
    ...real,
    useBotStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useBotStore
    )
  }
})

vi.mock('@/components/ui/Menu', () => ({
  Menu: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  MenuTrigger: ({ children }: { children?: React.ReactNode }) => children ?? null,
  MenuContent: ({ children }: { children?: React.ReactNode }) => React.createElement('div', { role: 'menu' }, children),
  MenuItem: ({ children }: { children?: React.ReactNode }) => React.createElement('button', { type: 'button', role: 'menuitem' }, children),
  MenuLabel: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  MenuSeparator: () => React.createElement('hr')
}))

function makeBot(id: string, accountId: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    name: id,
    description: '',
    platformId: 'hermes',
    groupId: 'grp-1',
    emoji: '🤖',
    memory: [],
    notes: '',
    unread: 0,
    createdAt: 1,
    accountIds: [accountId],
    activeAccountId: accountId,
    hermesFace: { group: 'gw', profile: 'default', title: id, shape: 'round', color: 'ink', animated: false },
    ...overrides
  }
}

function makeAccount(id: string, overrides: Partial<BotAccount> = {}): BotAccount {
  return {
    id,
    platformId: 'hermes',
    label: id,
    displayName: id,
    handle: `@${id}`,
    status: 'online',
    ...overrides
  }
}

describe('BotListItem pinned leader context menu', () => {
  const initialState = useBotStore.getState()

  afterEach(() => {
    useBotStore.setState(initialState, true)
  })

  it('shows only visible messages and never falls back to a hidden gateway preview', () => {
    const bot = makeBot('b', 'a', {
      pinned: false, activeSessionId: 'session',
      hermesPreview: { sessionId: 'session', text: 'hidden body', createdAt: 2 }
    })
    const scope = hermesConversationScope(bot)
    useBotStore.setState({
      bots: [bot], accounts: { a: makeAccount('a') }, groups: [{ id: bot.groupId, name: 'group' }],
      messages: { b: ['previous body', 'hidden body'].map((text, index) => ({
        botId: bot.id, accountId: 'a', role: 'user', text, id: String(index), createdAt: index + 1
      })) }
    })
    const render = () => renderToStaticMarkup(React.createElement(BotList, { onConfigure: vi.fn() }))
    const prefs = usePrefsStore.getState()
    try {
      expect(render()).toContain('hidden body')
      prefs.setHermesMessageHidden(scope, '1')
      expect(render()).toContain('previous body')
      expect(render()).not.toContain('hidden body')
      prefs.setHermesMessageHidden(scope, '0')
      expect(render()).not.toMatch(/previous body|hidden body/)
    } finally {
      prefs.restoreHermesMessages(scope)
    }
    expect(render()).toContain('hidden body')
  })

  it('passes state.accounts to sidebarLeader so signed-out pinned bots do not shadow the visible leader', () => {
    const signedOutPinned = makeBot('bot-signed-out', 'acc-signed-out', { pinned: true })
    const visibleDefault = makeBot('bot-visible', 'acc-visible', { pinned: undefined })

    useBotStore.setState({
      bots: [signedOutPinned, visibleDefault],
      accounts: {
        'acc-signed-out': makeAccount('acc-signed-out', { gatewaySignedOut: true }),
        'acc-visible': makeAccount('acc-visible')
      },
      groups: [{ id: 'grp-1', name: 'Workspace' }]
    })

    const html = renderToStaticMarkup(
      React.createElement(BotListItem, {
        bot: visibleDefault,
        status: 'online',
        motion: 'idle',
        last: undefined,
        typing: false,
        selected: false,
        onSelect: () => {}
      })
    )

    // Since signedOutPinned is excluded by accounts.gatewaySignedOut, visibleDefault is the leader
    // and its context menu must show "取消置顶" rather than "置顶到顶部".
    expect(html).toContain('取消置顶')
    expect(html).not.toContain('置顶到顶部')
  })

  it('falls back to local latest message instead of rendering an empty remote preview anchor', () => {
    const bot = makeBot('b-anchor', 'a', {
      activeSessionId: 'sess-1',
      hermesPreview: { sessionId: 'sess-1', text: '', createdAt: 5000 }
    })
    const html = renderToStaticMarkup(
      React.createElement(BotListItem, {
        bot,
        status: 'online',
        motion: 'idle',
        last: {
          id: 'hermes_2',
          botId: bot.id,
          accountId: 'a',
          role: 'bot',
          text: '最新回复内容',
          createdAt: 4000
        },
        typing: false,
        selected: false,
        onSelect: () => {}
      })
    )
    expect(html).toContain('最新回复内容')
  })

  it('keeps the same sidebar preview when switching away from a merged pre-tool reply', () => {
    const merged = '涛哥，我现查一遍全场 29 个品种——哪些贴边、哪些已收盘突破但还没站稳。\n\n涛哥，结论先说：有几个贴边的观察位，但没有已经确认、能直接下的机会。'
    const finalOnly = '涛哥，结论先说：有几个贴边的观察位，但没有已经确认、能直接下的机会。'
    const bot = makeBot('b-albrooks', 'a', {
      activeSessionId: 'sess-ab',
      hermesPreview: { sessionId: 'sess-ab', text: finalOnly, createdAt: 100_000 }
    })
    const last = {
      id: 'hermes_664',
      botId: bot.id,
      accountId: 'a',
      role: 'bot' as const,
      text: merged,
      createdAt: 100_000
    }
    const selectedHtml = renderToStaticMarkup(
      React.createElement(BotListItem, {
        bot,
        status: 'online',
        motion: 'idle',
        last,
        typing: false,
        selected: true,
        onSelect: () => {}
      })
    )
    const unselectedHtml = renderToStaticMarkup(
      React.createElement(BotListItem, {
        bot,
        status: 'online',
        motion: 'idle',
        last,
        typing: false,
        selected: false,
        onSelect: () => {}
      })
    )
    expect(selectedHtml).toContain('涛哥，我现查一遍全场 29 个品种')
    expect(unselectedHtml).toContain('涛哥，我现查一遍全场 29 个品种')
  })
})
