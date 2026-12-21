import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from '@/store/botStore'

vi.mock('react', async (original) => {
  const actual = await original<typeof React>()
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => [typeof initial === 'function' ? (initial as () => T)() : initial, vi.fn()],
    useRef: <T,>(current: T) => ({ current }),
    useCallback: <T,>(fn: T) => fn,
    useMemo: <T,>(fn: () => T) => fn(),
    useEffect: () => {},
    useId: () => 'test-id',
    useSyncExternalStore: <T,>(_sub: unknown, snap: () => T) => snap()
  }
})

vi.mock('@/store/botStore', async (original) => {
  const real = await original<typeof import('@/store/botStore')>()
  return {
    ...real,
    useBotStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof real.useBotStore.getState>) => T) => select(real.useBotStore.getState()),
      real.useBotStore
    )
  }
})

vi.mock('@/store/hermesApprovalNotices', async (original) => {
  const real = await original<typeof import('@/store/hermesApprovalNotices')>()
  return {
    ...real,
    useHermesApprovalNotices: Object.assign(
      <T,>(select: (s: ReturnType<typeof real.useHermesApprovalNotices.getState>) => T) =>
        select(real.useHermesApprovalNotices.getState()),
      real.useHermesApprovalNotices
    )
  }
})

vi.mock('@/store/hermesSessionActivity', async (original) => {
  const real = await original<typeof import('@/store/hermesSessionActivity')>()
  return {
    ...real,
    useHermesSessionActivity: Object.assign(
      <T,>(select: (s: ReturnType<typeof real.useHermesSessionActivity.getState>) => T) =>
        select(real.useHermesSessionActivity.getState()),
      real.useHermesSessionActivity
    )
  }
})

vi.mock('@/store/prefsStore', async (original) => {
  const real = await original<typeof import('@/store/prefsStore')>()
  return {
    ...real,
    usePrefsStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof real.usePrefsStore.getState>) => T) =>
        select(real.usePrefsStore.getState()),
      real.usePrefsStore
    )
  }
})

vi.mock('zustand/react/shallow', () => ({
  useShallow: <T,>(fn: T) => fn
}))

vi.mock('./useHermesGatewayTurn', () => ({
  useHermesGatewayTurn: () => undefined
}))

import { ChatArea } from './ChatArea'
import { InfoPanel } from '@/components/info/InfoPanel'

function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join(' ')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Record<string, any>>(node)) return ''
  return text(node.props.children)
}

function makeBot(id: string, accountId: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    name: id,
    emoji: '',
    description: '',
    platformId: 'hermes',
    groupId: 'g-1',
    accountIds: [accountId],
    activeAccountId: accountId,
    hermesFace: {
      profile: 'default',
      group: 'gw-1',
      accountId,
      shape: 'blob',
      color: 'blue',
      title: id,
      animated: false
    },
    memory: [],
    notes: '',
    createdAt: 0,
    unread: 0,
    ...overrides
  }
}

function makeAccount(id: string, overrides: Partial<BotAccount> = {}): BotAccount {
  return {
    id,
    platformId: 'hermes',
    handle: id,
    displayName: id,
    status: 'offline',
    ...overrides
  }
}

const renderChatArea = () => (ChatArea as unknown as { type: () => React.ReactNode }).type()

describe('R5-UI-P1-3: signed-out Dashboard bot visibility in ChatArea & InfoPanel', () => {
  const initialState = useBotStore.getState()

  beforeEach(() => {
    useBotStore.setState(initialState, true)
  })

  afterEach(() => {
    useBotStore.setState(initialState, true)
  })

  it('shows Connect Hermes CTA instead of dead-end Select a bot when all bots belong to signed-out Dashboard gateways', () => {
    useBotStore.setState({
      bots: [makeBot('bot-signed-out', 'acc-out')],
      accounts: {
        'acc-out': makeAccount('acc-out', { gatewaySignedOut: true })
      },
      selectedBotId: null,
      infoPanelOpen: true
    })

    const output = text(renderChatArea())
    expect(output).toContain('连接 Hermes 网关')
    expect(output).toContain('接入 Hermes')
    expect(output).not.toContain('选择一个 Bot')
  })

  it('does not render a signed-out Dashboard bot in ChatArea or InfoPanel even if selectedBotId still points to it (no 1-frame flash)', () => {
    useBotStore.setState({
      bots: [makeBot('bot-signed-out', 'acc-out')],
      accounts: {
        'acc-out': makeAccount('acc-out', { gatewaySignedOut: true })
      },
      selectedBotId: 'bot-signed-out',
      infoPanelOpen: true
    })

    const chatOutput = text(renderChatArea())
    expect(chatOutput).toContain('接入 Hermes')
    expect(chatOutput).not.toContain('bot-signed-out')
    expect(InfoPanel()).toBeNull()
  })

  it('shows Select a bot when another visible bot exists and selectedBotId is signed-out', () => {
    useBotStore.setState({
      bots: [
        makeBot('bot-signed-out', 'acc-out'),
        makeBot('bot-visible', 'acc-live')
      ],
      accounts: {
        'acc-out': makeAccount('acc-out', { gatewaySignedOut: true }),
        'acc-live': makeAccount('acc-live', { status: 'online' })
      },
      selectedBotId: 'bot-signed-out',
      infoPanelOpen: true
    })

    const chatOutput = text(renderChatArea())
    expect(chatOutput).toContain('选择一个 Bot')
    expect(chatOutput).not.toContain('接入 Hermes')
    expect(InfoPanel()).toBeNull()
  })

  it('keeps hermesProfileMissing bot renderable in ChatArea so retained-session banner still displays', () => {
    useBotStore.setState({
      bots: [makeBot('bot-missing', 'acc-live', { hermesProfileMissing: true })],
      accounts: {
        'acc-live': makeAccount('acc-live', { status: 'online' })
      },
      selectedBotId: 'bot-missing',
      infoPanelOpen: true
    })

    const chatOutput = text(renderChatArea())
    expect(chatOutput).toContain('网关未列出此 Bot，正在查看本机保留的会话。')
    expect(InfoPanel()).not.toBeNull()
  })
})
