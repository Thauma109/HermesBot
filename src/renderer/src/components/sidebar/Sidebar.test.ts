import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import type { Bot, BotAccount } from '@/types'
import { shouldTriggerSidebarSearch, Sidebar } from './Sidebar'

const h = vi.hoisted(() => ({
  byLabel: new Map<string, () => void>(),
  menuItems: [] as Array<{ disabled?: boolean; text: string; onSelect?: () => void }>,
  closeAutoFocus: undefined as ((event: Event) => void) | undefined,
  trigger: { id: 'create' }
}))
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
vi.mock('@/components/ui/IconButton', () => ({
  IconButton: ({ label, onClick, ref }: { label: string; onClick?: () => void; ref?: { current: unknown } }) => {
    if (label === '新建' && ref) ref.current = h.trigger
    if (onClick) h.byLabel.set(label, onClick)
    return createElement('button', { type: 'button', 'aria-label': label })
  }
}))
vi.mock('@/components/ui/Menu', () => ({
  Menu: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  MenuTrigger: ({ children }: { children?: React.ReactNode }) => children ?? null,
  MenuContent: ({ children, onCloseAutoFocus }: { children?: React.ReactNode; onCloseAutoFocus?: (event: Event) => void }) => {
    h.closeAutoFocus = onCloseAutoFocus
    return createElement('div', null, children)
  },
  MenuItem: ({ disabled, children, onSelect }: { disabled?: boolean; children?: React.ReactNode; onSelect?: () => void }) => {
    const text = Array.isArray(children)
      ? children.filter(c => typeof c === 'string').join('').trim()
      : typeof children === 'string' ? children.trim() : ''
    h.menuItems.push({ disabled, text, onSelect })
    return null
  }
}))
vi.mock('./BotList', () => ({ BotList: () => null }))
vi.mock('./ConfigureSectionsDialog', () => ({ ConfigureSectionsDialog: () => null }))
vi.mock('@/components/hermes/CreateHermesBotDialog', () => ({ CreateHermesBotDialog: () => null }))
vi.mock('@/components/hermes/HermesProviderQuota', () => ({ HermesSidebarQuota: () => null }))

const originalCreate = useBotStore.getState().startNewHermesSession

beforeEach(() => {
  h.closeAutoFocus = undefined
  h.byLabel.clear()
  h.menuItems.length = 0
})
afterEach(() => {
  vi.unstubAllGlobals()
  useBotStore.setState({
    bots: [], accounts: {}, selectedBotId: null, typing: {}, creatingHermesSessions: {}, messages: {},
    startNewHermesSession: originalCreate
  })
})

it('disables temporary chat creation while session creation is in flight or account is offline (P-5)', () => {
  const bot: Bot = {
    id: 'bot-s',
    name: 'Study',
    emoji: '',
    description: '',
    platformId: 'hermes',
    groupId: 'g',
    accountIds: ['acc-s'],
    activeAccountId: 'acc-s',
    activeSessionId: 'sess-1',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
  const onlineAcc: BotAccount = { id: 'acc-s', platformId: 'hermes', handle: 'study', displayName: 'Study', status: 'online' }
  const offlineAcc: BotAccount = { ...onlineAcc, status: 'offline' }

  const tempDisabled = () => {
    h.menuItems.length = 0
    renderToStaticMarkup(createElement(Sidebar, { collapsed: false }))
    return h.menuItems.find(item => item.text === '临时对话')?.disabled
  }

  useBotStore.setState({ bots: [bot], accounts: { 'acc-s': onlineAcc }, selectedBotId: bot.id, typing: {}, creatingHermesSessions: {}, messages: {} })
  expect(tempDisabled()).toBe(false)

  useBotStore.setState({ creatingHermesSessions: { [bot.id]: Symbol() } })
  expect(tempDisabled()).toBe(true)

  useBotStore.setState({ creatingHermesSessions: {}, accounts: { 'acc-s': offlineAcc } })
  expect(tempDisabled()).toBe(true)
})

function temporaryChat(collapsed: boolean) {
  const bot: Bot = {
    id: 'bot', name: 'Bot', emoji: '', description: '', platformId: 'hermes', groupId: 'g',
    accountIds: ['a'], activeAccountId: 'a', activeSessionId: 'initial', memory: [], notes: '', createdAt: 1, unread: 0
  }
  const account: BotAccount = { id: 'a', platformId: 'hermes', displayName: 'Account', handle: '', status: 'online' }
  let resolve!: (ok: boolean) => void
  const created = new Promise<boolean>(finish => { resolve = finish })
  useBotStore.setState({
    bots: [bot], accounts: { a: account }, selectedBotId: bot.id, startNewHermesSession: () => created
  })
  renderToStaticMarkup(createElement(Sidebar, { collapsed }))
  const body = { id: 'body' }
  const page = { body, activeElement: body }
  const frames: Array<() => void> = []
  const focus = vi.fn((event: Event) => {
    if (event.type === 'hermes-bot:focus-composer') page.activeElement = { id: 'composer' }
  })
  vi.stubGlobal('document', page)
  vi.stubGlobal('window', { dispatchEvent: focus })
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback))
  return {
    page, focus,
    choose: () => h.menuItems.find(item => item.text === '临时对话')!.onSelect!(),
    complete: async (ok = true) => {
      if (ok) useBotStore.setState({ bots: [{ ...bot, activeSessionId: 'new' }] })
      resolve(ok)
      await created
    },
    close: () => {
      // Radix restores trigger focus at the end of the exit animation unless prevented.
      const event = new Event('close', { cancelable: true })
      h.closeAutoFocus?.(event)
      if (!event.defaultPrevented) page.activeElement = h.trigger
    },
    frame: () => frames.splice(0).forEach(callback => callback())
  }
}

it.each([false, true])('keeps the composer focused when creation resolves before menu exit (collapsed=%s)', async collapsed => {
  const ui = temporaryChat(collapsed)
  ui.choose()
  await ui.complete()
  ui.frame()
  ui.close()
  ui.frame()
  expect(ui.page.activeElement.id).toBe('composer')
  expect(ui.focus).toHaveBeenCalledOnce()
})

it.each([false, true])('hands off trigger focus after slow success only if focus stayed there (moved=%s)', async moved => {
  const ui = temporaryChat(false)
  ui.choose()
  ui.close()
  expect(ui.page.activeElement).toBe(h.trigger)
  if (moved) ui.page.activeElement = { id: 'search' }
  await ui.complete()
  ui.frame()
  expect(ui.page.activeElement.id).toBe(moved ? 'search' : 'composer')
  expect(ui.focus).toHaveBeenCalledTimes(moved ? 0 : 1)
})

it.each(['exit', 'frame', 'other-bot', 'relogin', 'other-session'])('does not steal focus after a user change during %s', async stage => {
  const ui = temporaryChat(true)
  ui.choose()
  await ui.complete()
  if (stage === 'exit') ui.page.activeElement = { id: 'search' }
  ui.close()
  if (stage === 'frame') ui.page.activeElement = { id: 'search' }
  if (stage === 'other-bot') useBotStore.setState({ selectedBotId: 'other' })
  if (stage === 'relogin') invalidateHermesLogin(['a'])
  if (stage === 'other-session') {
    useBotStore.setState(state => ({ bots: [{ ...state.bots[0]!, activeSessionId: 'other' }] }))
  }
  ui.frame()
  expect(ui.focus).not.toHaveBeenCalled()
  if (stage === 'exit' || stage === 'frame') expect(ui.page.activeElement.id).toBe('search')
})

it.each(['cancel', 'failure'])('preserves normal menu focus on %s', async action => {
  const ui = temporaryChat(true)
  if (action === 'failure') {
    ui.choose()
    await ui.complete(false)
  }
  ui.close()
  ui.frame()
  expect(ui.page.activeElement).toBe(h.trigger)
  expect(ui.focus).not.toHaveBeenCalled()
})

it('ignores IME keyCode 229, select, and contenteditable targets in typeToSearch (NEW-3)', () => {
  const base = { defaultPrevented: false, key: 'a', keyCode: 65, metaKey: false, ctrlKey: false, altKey: false, nativeEvent: { isComposing: false } }
  expect(shouldTriggerSidebarSearch(base)).toBe(true)
  expect(shouldTriggerSidebarSearch({ ...base, keyCode: 229 })).toBe(false)
  expect(shouldTriggerSidebarSearch({ ...base, nativeEvent: { isComposing: true } })).toBe(false)
  expect(shouldTriggerSidebarSearch({ ...base, target: { closest: (sel: string) => sel.includes('select') ? ({} as Element) : null } as unknown as EventTarget })).toBe(false)
  expect(shouldTriggerSidebarSearch({ ...base, target: { closest: (sel: string) => sel.includes('contenteditable') ? ({} as Element) : null } as unknown as EventTarget })).toBe(false)
})
