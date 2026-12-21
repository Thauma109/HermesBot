import { afterEach, expect, it, vi } from 'vitest'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { hermesConversationScope, hermesModelTargetKey } from '@/store/prefsStore'
import type { Bot, BotAccount, BotGroup } from '@/types'
import { useGlobalShortcuts } from './shortcuts'

const openPalette = vi.hoisted(() => vi.fn())
const selectBot = vi.hoisted(() => vi.fn())
const storeState = vi.hoisted(() => ({
  current: {
    paletteOpen: false,
    openPalette,
    selectBot,
    selectedBotId: null as string | null,
    bots: [] as Bot[],
    groups: [] as BotGroup[],
    collapsedGroups: {} as Record<string, boolean>,
    accounts: {} as Record<string, BotAccount>,
    typing: {} as Record<string, boolean>,
    messages: {},
    hermesReplies: {} as Record<string, { id: string; unread: boolean }>
  }
}))
vi.mock('react', () => ({ useEffect: (effect: () => void) => effect() }))
vi.mock('react-dom', () => ({ flushSync: (fn: () => void) => fn() }))
vi.mock('./bridge', () => ({ runtimePlatform: 'darwin' }))
vi.mock('@/store/botStore', () => ({ useBotStore: { getState: () => storeState.current } }))

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  useHermesSessionActivity.getState().reset()
  storeState.current = {
    paletteOpen: false,
    openPalette,
    selectBot,
    selectedBotId: null,
    bots: [],
    groups: [],
    collapsedGroups: {},
    accounts: {},
    typing: {},
    messages: {},
    hermesReplies: {}
  }
})

it('leaves Command-K with the open alert dialog and restores it after dismissal', () => {
  const target = new EventTarget()
  let alertOpen = true
  vi.stubGlobal('window', target)
  vi.stubGlobal('document', {
    querySelectorAll: (selector: string) => alertOpen && selector.includes('[role="alertdialog"]') ? [{}] : []
  })
  const pressCommandK = () => target.dispatchEvent(Object.assign(new Event('keydown'), { key: 'k', metaKey: true }))
  useGlobalShortcuts()
  pressCommandK()
  expect(openPalette).not.toHaveBeenCalled()
  alertOpen = false
  pressCommandK()
  expect(openPalette).toHaveBeenCalledTimes(1)
})

it.each([false, true])('blocks default Tab focus movement with Shift=%s', shiftKey => {
  const target = new EventTarget()
  vi.stubGlobal('HTMLTextAreaElement', class {})
  vi.stubGlobal('window', target)
  useGlobalShortcuts()

  const tab = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Tab', shiftKey })
  target.dispatchEvent(tab)
  expect(tab.defaultPrevented).toBe(true)
})

it.each([{ isComposing: true, keyCode: 27 }, { isComposing: false, keyCode: 229 }])(
  'leaves Escape to the IME only in the active dialog field (%o)', composition => {
    const dialog = {}
    class Field extends EventTarget {
      closest(selector: string) {
        if (selector.includes('[role="dialog"]')) return dialog
        return selector.includes('input') ? this : null
      }
    }
    const field = new Field()
    const page = { activeElement: field as object, dialogs: [dialog], querySelectorAll: () => page.dialogs }
    vi.stubGlobal('HTMLElement', Field)
    vi.stubGlobal('window', field)
    vi.stubGlobal('document', page)
    useGlobalShortcuts()

    function press(key: string, data = composition) {
      const event = Object.assign(new Event('keydown', { cancelable: true }), { key, ...data })
      const stop = vi.spyOn(event, 'stopPropagation')
      field.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
      return stop
    }
    expect(press('Escape')).toHaveBeenCalledOnce()
    expect(press('Escape', { isComposing: false, keyCode: 27 })).not.toHaveBeenCalled()
    expect(press('Enter')).not.toHaveBeenCalled()
    page.activeElement = {}
    expect(press('Escape')).not.toHaveBeenCalled()
    page.activeElement = field
    page.dialogs = [dialog, {}]
    expect(press('Escape')).not.toHaveBeenCalled()
    page.dialogs = []
    expect(press('Escape')).not.toHaveBeenCalled()
  }
)

it('jumps Cmd+1 to pinned leader and Cmd+2 to the working bot ahead of unread and idle bots', () => {
  const groups: BotGroup[] = [
    { id: 'g-default', name: 'Workspace' },
    { id: 'g-work', name: 'Work' }
  ]
  const makeBot = (id: string, groupId: string, profile: string, extra: Partial<Bot> = {}): Bot => ({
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
  const makeAccount = (id: string): BotAccount => ({
    id: `acc-${id}`,
    platformId: 'hermes',
    displayName: id,
    handle: id,
    label: id,
    status: 'online'
  })

  const leader = makeBot('b-leader', 'g-default', 'default', { pinned: true })
  const idle = makeBot('b-idle', 'g-default', 'p1')
  const unread = makeBot('b-unread', 'g-default', 'p2')
  const working = makeBot('b-working', 'g-default', 'p3')
  const workGroupBusy = makeBot('w-working', 'g-work', 'w1')
  const bots = [leader, idle, unread, working, workGroupBusy]

  selectBot.mockImplementation((id: string) => {
    storeState.current.selectedBotId = id
  })
  storeState.current = {
    paletteOpen: false,
    openPalette,
    selectBot,
    selectedBotId: leader.id,
    bots,
    groups,
    collapsedGroups: {},
    accounts: Object.fromEntries(bots.map(b => [b.activeAccountId, makeAccount(b.id)])),
    typing: { [workGroupBusy.id]: true },
    messages: {},
    hermesReplies: {
      [hermesConversationScope(unread)]: { id: 'reply-unread', unread: true }
    }
  }
  useHermesSessionActivity.getState().observeGatewayTurn(
    hermesModelTargetKey(working.activeAccountId, working.activeSessionId),
    'working'
  )

  const target = new EventTarget()
  vi.stubGlobal('HTMLTextAreaElement', class {})
  vi.stubGlobal('window', target)
  vi.stubGlobal('document', {
    body: {},
    activeElement: null,
    querySelector: () => null,
    querySelectorAll: () => []
  })
  useGlobalShortcuts()

  const pressCmd = (digit: string) => {
    const ev = Object.assign(new Event('keydown', { cancelable: true }), { key: digit, metaKey: true })
    target.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
  }

  pressCmd('2')
  expect(selectBot).toHaveBeenLastCalledWith('b-working')
  pressCmd('1')
  expect(selectBot).toHaveBeenLastCalledWith('b-leader')
  pressCmd('3')
  expect(selectBot).toHaveBeenLastCalledWith('b-unread')
  pressCmd('4')
  expect(selectBot).toHaveBeenLastCalledWith('b-idle')
  pressCmd('5')
  expect(selectBot).toHaveBeenLastCalledWith('w-working')
})

it('ignores global shortcuts while a menu ([role="menu"][data-state="open"]) is open', () => {
  const target = new EventTarget()
  let menuOpen = true
  vi.stubGlobal('window', target)
  vi.stubGlobal('document', {
    querySelector: (selector: string) =>
      menuOpen && selector === '[role="menu"][data-state="open"]' ? {} : null,
    querySelectorAll: () => []
  })
  useGlobalShortcuts()

  const evOpen = Object.assign(new Event('keydown', { cancelable: true }), { key: 'k', metaKey: true })
  target.dispatchEvent(evOpen)
  expect(openPalette).not.toHaveBeenCalled()
  expect(evOpen.defaultPrevented).toBe(false)

  menuOpen = false
  const evClosed = Object.assign(new Event('keydown', { cancelable: true }), { key: 'k', metaKey: true })
  target.dispatchEvent(evClosed)
  expect(openPalette).toHaveBeenCalledTimes(1)
  expect(evClosed.defaultPrevented).toBe(true)
})
