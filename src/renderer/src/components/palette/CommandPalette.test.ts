import { createElement, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { useHermesGroupChats } from '@/store/hermesGroupChats'

import type { Bot, ChatMessage } from '@/types'
import type * as BotStoreModule from '@/store/botStore'
import type * as PrefsStoreModule from '@/store/prefsStore'
import { CommandPalette, PaletteBody } from './CommandPalette'

// SSR skips commit effects. Replay only the palette's own close effect after
// detaching the search input, before timers and animation frames can run.
const hooks = vi.hoisted(() => ({ capture: false, commit: undefined as (() => void) | undefined }))
vi.mock('react', async load => {
  const real = await load<typeof import('react')>()
  return { ...real, useEffect: (effect: () => void, deps?: unknown[]) => {
    if (hooks.capture) hooks.commit = effect
    else real.useEffect(effect, deps)
  } }
})

vi.mock('@/store/botStore', async load => {
  const real = await load() as typeof BotStoreModule
  return { ...real, useBotStore: Object.assign((pick: (s: BotStoreModule.HermesBotState) => unknown) => pick(real.useBotStore.getState()), real.useBotStore) }
})
vi.mock('@/store/prefsStore', async load => {
  const real = await load() as typeof PrefsStoreModule
  return { ...real, usePrefsStore: Object.assign((pick: (s: PrefsStoreModule.PrefsState) => unknown) => pick(real.usePrefsStore.getState()), real.usePrefsStore) }
})
vi.mock('@/store/hermesGroupChats', async load => {
  const real = await load() as typeof import('@/store/hermesGroupChats')
  return { ...real, useHermesGroupChats: Object.assign((pick: (s: ReturnType<typeof real.useHermesGroupChats.getState>) => unknown) => pick(real.useHermesGroupChats.getState()), real.useHermesGroupChats) }
})

const bot: Bot = {
  id: 'b', emoji: '', name: 'Bot', description: '', platformId: 'hermes', groupId: '', accountIds: ['a'],
  activeAccountId: 'a', activeSessionId: 'S', memory: [], notes: '', createdAt: 0, unread: 0
}
const rows = (count: number): ChatMessage[] =>
  Array.from({ length: count }, (_, i) => ({ id: `m${i}`, role: 'bot', text: `needle ${i}`, createdAt: i + 1, botId: 'b', accountId: 'a' } as ChatMessage))

function renderPalette(query: string, count: number): string {
  const prevBots = useBotStore.getState().bots
  const prevMessages = useBotStore.getState().messages
  const prevQuery = useBotStore.getState().paletteQuery
  const prevSelected = useBotStore.getState().selectedBotId
  try {
    useBotStore.setState({ bots: [bot], messages: { b: rows(count) }, paletteQuery: query, selectedBotId: 'b' })
    return renderToStaticMarkup(createElement(PaletteBody, { onClose: () => {} }))
  } finally {
    useBotStore.setState({ bots: prevBots, messages: prevMessages, paletteQuery: prevQuery, selectedBotId: prevSelected })
  }
}

it('shows a truncation notice with the total when message hits exceed the display limit', () => {
  const html = renderPalette('needle', 25)
  expect(html).toContain('仅显示最近 20 条，共 25 条匹配消息')
})

it('omits the truncation notice when all hits fit', () => {
  const html = renderPalette('needle', 3)
  expect(html).not.toContain('仅显示最近')
})

it('explains the two-character minimum for a single non-Han character query', () => {
  const html = renderPalette('n', 25)
  expect(html).toContain('搜索消息至少需要 2 个字符')
  expect(html).not.toContain('needle 24')
})

describe('palette focus', () => {
  const initial = useBotStore.getState()
  afterEach(() => {
    vi.unstubAllGlobals()
    useBotStore.setState(initial)
  })

  function open(query = 'Bot') {
    class Control {
      isConnected = true
      focus = vi.fn(() => { page.activeElement = this })
    }
    class Composer extends Control {
      value = '未完成草稿'
      hasAttribute(name: string) { return name === 'data-chat-composer' }
      setSelectionRange = vi.fn()
    }
    const composer = new Composer()
    vi.stubGlobal('HTMLTextAreaElement', Composer)
    const opener = new Control()
    const search = new Control()
    const page = { activeElement: opener, body: new Control() }
    const frames: FrameRequestCallback[] = []
    const events: string[] = []
    vi.stubGlobal('HTMLElement', Control)
    vi.stubGlobal('document', page)
    vi.stubGlobal('window', { dispatchEvent: (event: Event) => {
      events.push(event.type)
      if (event.type === 'hermes-bot:focus-composer') composer.focus()
    } })
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    useBotStore.setState({ bots: [bot], messages: { b: rows(1) }, selectedBotId: 'other', paletteQuery: query,
      paletteKey: 1, paletteOpen: true })
    let enter!: () => void
    let close!: () => void
    const list = { scrollTop: 1782 }
    let change!: (value: string) => void
    let clear!: () => void
    function Driver() {
      hooks.capture = true
      const root = CommandPalette({})!
      hooks.capture = false
      const dialog = root.props.children.props.children[1]
      const body = PaletteBody(dialog.props.children[1].props)
      const input = (body.props.children[0].props.children as ReactNode[]).find(node =>
        isValidElement(node) && node.type === 'input')
      if (!isValidElement<Record<string, any>>(input)) throw new Error('Missing search input')
      const props = input.props
      props.ref.current = search
      body.props.children[1].props.ref.current = list
      change = value => props.onChange({ target: { value } })
      clear = () => body.props.children[0].props.children.at(-1).props.onClick()
      if (props.autoFocus) search.focus()
      else dialog.props.onOpenAutoFocus?.({ preventDefault: vi.fn(), currentTarget: { querySelector: () => search } })
      enter = () => props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault: vi.fn() })
      close = () => dialog.props.onCloseAutoFocus({ preventDefault: vi.fn() })
      return null
    }
    renderToStaticMarkup(createElement(Driver))
    const commit = () => {
      if (page.activeElement === search) page.activeElement = page.body
      hooks.commit?.()
    }
    const finish = () => {
      commit()
      close()
      for (const frame of frames) frame(0)
    }
    return { page, search, opener, enter, commit, finish, events, composer, list, change, clear }
  }

  it('waits for the selected composer instead of focusing the previous one', () => {
    const f = open()
    f.enter()
    expect(f.events).toEqual([])
    f.commit()
    expect(useBotStore.getState().selectedBotId).toBe(bot.id)
    expect(f.events).toEqual(['hermes-bot:focus-composer'])
    expect(f.opener.focus).not.toHaveBeenCalled()
  })

  it.each([false, true])('puts the caret at the draft end only after switching bots (same bot %s)', same => {
    const f = open()
    if (same) useBotStore.setState({ selectedBotId: bot.id })
    f.enter()
    f.finish()
    expect(f.page.activeElement).toBe(f.composer)
    if (same) expect(f.composer.setSelectionRange).not.toHaveBeenCalled()
    else expect(f.composer.setSelectionRange).toHaveBeenCalledWith(f.composer.value.length, f.composer.value.length)
  })

  it.each(['button', 'keyboard', 'edit'])('reveals the first option even if the query keeps the same top result (%s)', how => {
    const f = open('Bo')
    if (how === 'button') f.clear()
    else f.change(how === 'keyboard' ? '' : 'Bot')
    expect(f.list.scrollTop).toBe(0)
    expect(f.page.activeElement).toBe(f.search)
    expect(useBotStore.getState().paletteOpen).toBe(true)
  })

  it('returns to the original control on cancellation', () => {
    const f = open()
    expect(f.page.activeElement === f.search).toBe(true)
    useBotStore.getState().closePalette()
    f.commit()
    expect(f.page.activeElement === f.opener).toBe(true)
  })

  it.each(['cancel', 'bot', 'reopened', 'detached'])('does not steal focus after another action (%s)', action => {
    const f = open()
    if (action === 'bot' || action === 'reopened') f.enter()
    else useBotStore.getState().closePalette()
    if (action === 'detached') f.opener.isConnected = false
    else if (action === 'reopened') useBotStore.getState().openPalette()
    else f.page.activeElement = { ...f.opener }
    f.finish()
    expect(f.opener.focus).not.toHaveBeenCalled()
    expect(f.events).not.toContain('hermes-bot:focus-composer')
  })

  it.each([false, true])('ignores stale choices from a closing search (reopened %s)', reopen => {
    const f = open()
    useBotStore.getState().closePalette()
    if (reopen) useBotStore.getState().openPalette()
    f.enter()
    f.finish()
    expect(useBotStore.getState().selectedBotId).toBe('other')
    expect(useBotStore.getState().paletteOpen).toBe(reopen)
  })

  it('runs a choice only once even if Enter repeats during the exit animation', () => {
    const f = open('needle')
    f.enter()
    f.enter()
    f.finish()
    expect(f.events).toEqual(['hermes-bot:focus-message'])
  })

  it('lets the selected message take focus', () => {
    const f = open('needle')
    f.enter()
    f.finish()
    expect(f.opener.focus).not.toHaveBeenCalled()
    expect(f.events).not.toContain('hermes-bot:focus-composer')
    expect(f.events).toContain('hermes-bot:focus-message')
  })
})

it('filters unsupported gateways and disbanded rooms before numbering duplicate group chat rooms', () => {
  const prevDirs = useHermesGroupChats.getState().directories
  const prevBots = useBotStore.getState().bots
  const prevQuery = useBotStore.getState().paletteQuery
  try {
    useBotStore.setState({ bots: [], paletteQuery: '' })
    useHermesGroupChats.setState({
      directories: {
        'gw-unsupported': {
          source: { group: 'gw-unsupported', accountId: 'acc-old', version: 1 },
          loading: false,
          loaded: true,
          unreadProfiles: [],
          issue: 'unsupported',
          rooms: [
            {
              roomId: 'room-u',
              profile: 'default',
              name: 'Unsupported Room',
              members: [],
              updatedAt: 1
            }
          ]
        },
        'gw-live': {
          source: { group: 'gw-live', accountId: 'acc-live', version: 1 },
          loading: false,
          loaded: true,
          unreadProfiles: [],
          rooms: [
            {
              roomId: 'room-disbanded',
              profile: 'default',
              name: 'Design Sync',
              members: [{ id: 'm1', name: 'Alice' }],
              disbandedAt: 100,
              updatedAt: 10
            },
            {
              roomId: 'room-active',
              profile: 'default',
              name: 'Design Sync',
              members: [{ id: 'm1', name: 'Alice' }],
              updatedAt: 20
            }
          ]
        }
      }
    })
    const html = renderToStaticMarkup(createElement(PaletteBody, { onClose: () => {} }))
    expect(html).toContain('Design Sync')
    expect(html).not.toContain('Unsupported Room')
    expect(html).not.toContain('Design Sync #1')
    expect(html).not.toContain('Design Sync #2')
    expect(html).not.toContain('网关 1')
  } finally {
    useHermesGroupChats.setState({ directories: prevDirs })
    useBotStore.setState({ bots: prevBots, paletteQuery: prevQuery })
  }
})
