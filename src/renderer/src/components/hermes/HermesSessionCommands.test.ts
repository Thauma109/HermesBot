import * as React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { HermesSessionCommands } from './HermesSessionCommands'
import { HermesApprovalModeMenu } from './HermesApprovalModeMenu'
import { MenuItem } from '@/components/ui/Menu'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion, invalidateHermesLogin } from '@/store/hermesLogin'
import { peekProfileSettings } from './hermesProfileSettings'
import type { Bot } from '@/types'

const state = vi.hoisted(() => ({ status: 'online', compacting: false, effects: [] as Array<() => void> }))
vi.mock('@/hooks/useHermesBotStatus', () => ({ useHermesBotStatus: () => state }))
vi.mock('react', async original => ({ ...await original<typeof React>(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useEffect: (effect: () => void) => { state.effects.push(effect) } }))
vi.mock('@/store/hermesLogin', async original => {
  const login = await original<typeof import('@/store/hermesLogin')>()
  return { ...login, useHermesLoginVersion: login.hermesLoginVersion }
})
afterEach(() => {
  vi.unstubAllGlobals()
  state.status = 'online'
  state.effects.length = 0
  invalidateHermesLogin(['*'])
})

function menu(dashboard = true, session = 'stored', connected = true, running?: string, changingConnection = false) {
  vi.stubGlobal('React', React)
  const bot = {
    id: 'bot', platformId: 'hermes', accountIds: ['profile-account'], activeAccountId: 'profile-account',
    activeSessionId: session, hermesFace: dashboard ? {} : undefined
  } as Bot
  useBotStore.setState({
    bots: [bot], selectedBotId: bot.id, typing: { [bot.id]: state.status === 'busy' },
    accounts: { [bot.activeAccountId]: {
      id: bot.activeAccountId, platformId: 'hermes', displayName: 'Test', handle: '', status: connected ? 'online' : 'offline'
    } }
  })
  const onUpload = vi.fn(), onCommand = vi.fn()
  const tree = HermesSessionCommands({ bot, connected, sending: false, running, onUpload, onCommand, changingConnection })
  state.effects.splice(0).forEach(run => run())
  function flatten(node: React.ReactNode): React.ReactElement<Record<string, any>>[] {
    if (Array.isArray(node)) return node.flatMap(flatten)
    if (!React.isValidElement<Record<string, any>>(node)) return []
    return [node, ...flatten(node.props.children)]
  }
  const elements = flatten(tree)
  const items = elements.filter(item => item.type === MenuItem)
  return { items, onUpload, onCommand, open: () => tree.props.onOpenChange(true),
    approvalMenu: elements.find(item => item.type === HermesApprovalModeMenu) }
}

it('routes upload and each dashboard action to its own entry point', () => {
  const { items, onUpload, onCommand } = menu()
  expect(items.map(i => React.Children.toArray(i.props.children).at(-1))).toEqual(['上传文件','压缩上下文','查看用量','导出会话','新会话'])
  items.forEach(i => { expect(i.props.disabled).toBeFalsy(); i.props.onSelect() })
  expect(onUpload).toHaveBeenCalledTimes(1)
  expect(onCommand.mock.calls).toEqual(['compress', 'usage', 'export', 'new'].map(name => [name, false]))
})

it('retains busy, draft, connection, running and API Key capability rules', () => {
  const enabled = (items: ReturnType<typeof menu>['items']) => items.filter(i => !i.props.disabled).map(i => i.key ?? 'upload')
  state.status = 'busy'
  expect(enabled(menu().items)).toEqual(['upload', 'usage', 'export'])
  state.status = 'online'
  expect(enabled(menu(true, 'draft_1').items)).toEqual(['upload','usage','new'])
  expect(enabled(menu(true, 'x', false).items)).toEqual(['upload'])
  expect(enabled(menu(true, 'x', true, 'usage').items)).toEqual(['upload'])
  expect(enabled(menu(false).items)).toEqual(['upload','new'])
})

it('offers the persistent approval mode for the connected Profile, including in a new chat', () => {
  const props = { botId: 'bot', accountId: 'profile-account' }
  expect(menu().approvalMenu?.props).toEqual(props)
  expect(menu(true, 'draft_1').approvalMenu?.props).toEqual(props)
  expect(menu(false).approvalMenu).toBeUndefined()
  expect(menu(true, 'stored', false).approvalMenu).toBeUndefined()
  expect(menu(true, 'stored', true, undefined, true).approvalMenu).toBeUndefined()
})

it('warms approval before opening, skips unavailable accounts, and reuses the response across sessions', async () => {
  const rpc = vi.fn(async () => ({ ok: true, data: { 'approvals.mode': 'smart' } }))
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  menu(false).open()
  menu(true, 'stored', false).open()
  menu(true, 'stored', true, undefined, true).open()
  expect(rpc).not.toHaveBeenCalled()

  const commands = menu()
  const accountId = 'profile-account'
  expect(rpc.mock.calls).toHaveLength(1)
  commands.open()
  await Promise.resolve()
  await Promise.resolve()
  expect(peekProfileSettings(accountId, hermesLoginVersion(accountId)).data).toEqual({ 'approvals.mode': 'smart' })
  menu(true, 'another-session').open()
  expect(rpc.mock.calls).toHaveLength(1)

  invalidateHermesLogin([accountId])
  const reconnected = menu()
  expect(rpc.mock.calls).toHaveLength(2)
  reconnected.open()
  expect(rpc.mock.calls).toHaveLength(2)
})
