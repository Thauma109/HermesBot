import * as React from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { Composer } from '@/components/chat/Composer'
import { composerScope, saveComposerDraft } from '@/components/chat/composerDrafts'
import { enterBotChat, useGlobalShortcuts } from '@/lib/shortcuts'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'
import { BotListItem } from './BotListItem'

const reactMock = vi.hoisted(() => ({ immediateEffect: false }))
vi.mock('react', async original => {
  const real = await original<typeof React>()
  return {
    ...real,
    useEffect: (effect: React.EffectCallback, deps?: React.DependencyList) =>
      reactMock.immediateEffect ? (effect(), undefined) : real.useEffect(effect, deps)
  }
})

afterEach(() => {
  reactMock.immediateEffect = false
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function setup() {
  reactMock.immediateEffect = true
  const events = new EventTarget()
  const doc = { body: {}, activeElement: {}, querySelectorAll: () => [], querySelector: vi.fn((): object | null => null) }
  vi.stubGlobal('window', events)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('HTMLElement', class {})
  const bots = ['a', 'b'].map(id => ({ id, name: id, platformId: 'hermes', groupId: 'g', accountIds: [] } as unknown as Bot))
  const selectBot = vi.fn((id: string | null) => { state.selectedBotId = id })
  const state = { ...useBotStore.getState(), bots, selectBot, selectedBotId: 'a' as string | null,
    groups: [{ id: 'g', name: 'Workspace' }], selectAdjacentBot: vi.fn() }
  vi.spyOn(useBotStore, 'getState').mockReturnValue(state)
  const focused: (string | null)[] = []
  class Composer {
    value = 'unfinished'
    hasAttribute(name: string) { return name === 'data-chat-composer' }
    setSelectionRange = vi.fn()
  }
  vi.stubGlobal('HTMLTextAreaElement', Composer)
  const composer = new Composer()
  events.addEventListener('hermes-bot:focus-composer', () => {
    focused.push(state.selectedBotId)
    doc.activeElement = composer
  })
  useGlobalShortcuts()
  const press = (params = {}) => events.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }),
    { key: '2', ctrlKey: true, metaKey: true }, params))
  return { doc, state, focused, press, composer }
}

it('immediately focuses only the selected bot after a number shortcut', () => {
  const { state, focused, press } = setup()
  expect(press()).toBe(false)
  expect(focused).toEqual(['b'])
  state.selectBot.mockImplementationOnce(() => {})
  press({ key: '1' })
  expect(focused).toEqual(['b'])
})

it('resumes at the end of a restored draft and leaves a same-bot selection untouched', () => {
  const { press, composer } = setup()
  press()
  expect(composer.setSelectionRange).toHaveBeenCalledWith(composer.value.length, composer.value.length)
  press()
  expect(composer.setSelectionRange).toHaveBeenCalledOnce()
})

it('leaves menu, composition and consecutive Alt navigation alone', () => {
  const { doc, state, focused, press } = setup()
  press({ isComposing: true })
  press({ keyCode: 229 })
  doc.querySelector.mockReturnValue({})
  press()
  doc.querySelector.mockReturnValue(null)
  for (const key of ['ArrowDown', 'ArrowUp']) press({ key, altKey: true, ctrlKey: false, metaKey: false })
  expect(state.selectBot).not.toHaveBeenCalled()
  expect(state.selectAdjacentBot.mock.calls).toEqual([[1], [-1]])
  expect(focused).toEqual([])
})

it('hands focus to the chat on row activation without waiting for another frame', () => {
  const { state, focused, composer } = setup()
  let row!: React.ReactElement<React.ComponentProps<'button'>>
  function Driver() {
    const tree = BotListItem.type({ bot: state.bots[1]!, status: 'online', motion: 'idle', last: undefined,
      typing: false, selected: false, onSelect: state.selectBot }) as React.ReactElement<{ children: React.ReactNode }>
    row = React.Children.toArray(tree.props.children).find(child =>
      React.isValidElement(child) && child.type === 'button') as typeof row
    return null
  }
  renderToStaticMarkup(React.createElement(Driver))
  expect(focused).toEqual([])
  row.props.onClick!({ currentTarget: { blur: vi.fn() } } as unknown as React.MouseEvent<HTMLButtonElement>)
  expect(composer.setSelectionRange).toHaveBeenCalledWith(composer.value.length, composer.value.length)
  expect(focused).toEqual(['b'])
})

function installMiniDom() {
  class MiniNode extends EventTarget {
    nodeType: number
    nodeName: string
    ownerDocument: MiniDocument | null
    parentNode: MiniNode | null = null
    childNodes: MiniNode[] = []
    constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument | null) {
      super()
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.ownerDocument = ownerDocument
    }
    get firstChild(): MiniNode | null { return this.childNodes[0] ?? null }
    get lastChild(): MiniNode | null { return this.childNodes.at(-1) ?? null }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null
      const index = this.parentNode.childNodes.indexOf(this)
      return index >= 0 ? this.parentNode.childNodes[index + 1] ?? null : null
    }
    get previousSibling(): MiniNode | null {
      if (!this.parentNode) return null
      const index = this.parentNode.childNodes.indexOf(this)
      return index > 0 ? this.parentNode.childNodes[index - 1] ?? null : null
    }
    get isConnected() {
      let current: MiniNode | null = this
      while (current) {
        if (current === this.ownerDocument) return true
        current = current.parentNode
      }
      return false
    }
    appendChild<T extends MiniNode>(child: T): T {
      return this.insertBefore(child, null)
    }
    insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      const index = ref ? this.childNodes.indexOf(ref) : -1
      if (index >= 0) this.childNodes.splice(index, 0, child)
      else this.childNodes.push(child)
      return child
    }
    removeChild<T extends MiniNode>(child: T): T {
      const index = this.childNodes.indexOf(child)
      if (index >= 0) this.childNodes.splice(index, 1)
      child.parentNode = null
      return child
    }
    contains(other: MiniNode | null): boolean {
      let current: MiniNode | null = other
      while (current) {
        if (current === this) return true
        current = current.parentNode
      }
      return false
    }
  }

  class MiniText extends MiniNode {
    nodeValue: string
    constructor(text: string, doc: MiniDocument) {
      super(3, '#text', doc)
      this.nodeValue = text
    }
    get textContent() { return this.nodeValue }
    set textContent(value: string) { this.nodeValue = String(value) }
  }

  class MiniElement extends MiniNode {
    tagName: string
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    attributes = new Map<string, string>()
    style: Record<string, string> = {}
    className = ''
    disabled = false
    readOnly = false
    hidden = false
    constructor(tag: string, doc: MiniDocument) {
      super(1, tag.toUpperCase(), doc)
      this.tagName = tag.toUpperCase()
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name, String(value))
      if (name === 'class') this.className = String(value)
    }
    setAttributeNS(_ns: string | null, name: string, value: string) {
      this.setAttribute(name, value)
    }
    getAttribute(name: string) {
      return this.attributes.get(name) ?? null
    }
    removeAttribute(name: string) {
      this.attributes.delete(name)
      if (name === 'class') this.className = ''
    }
    hasAttribute(name: string) {
      return this.attributes.has(name)
    }
    get textContent(): string {
      return this.childNodes.map(node => ('textContent' in node ? (node as MiniElement | MiniText).textContent : '')).join('')
    }
    set textContent(value: string) {
      this.childNodes.splice(0).forEach(child => { child.parentNode = null })
      if (value) this.appendChild(new MiniText(String(value), this.ownerDocument!))
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this
    }
    blur() {
      if (this.ownerDocument && this.ownerDocument.activeElement === this) {
        this.ownerDocument.activeElement = this.ownerDocument.body
      }
    }
    getClientRects() {
      return [{ width: 100, height: 24 }]
    }
    closest() {
      return null
    }
    querySelector() {
      return null
    }
    querySelectorAll() {
      return []
    }
  }

  class MiniTextArea extends MiniElement {
    private _value = ''
    private _defaultValue = ''
    private _dirtyValue = false
    selectionStart = 0
    selectionEnd = 0
    rows = 1
    constructor(doc: MiniDocument) {
      super('textarea', doc)
    }
    get defaultValue() { return this._defaultValue }
    set defaultValue(next: string) {
      this._defaultValue = String(next)
      if (!this._dirtyValue) {
        this._value = this._defaultValue
        this.selectionStart = 0
        this.selectionEnd = 0
      }
    }
    get value() { return this._value }
    set value(next: string) {
      this._dirtyValue = true
      this._value = String(next)
      this.selectionStart = 0
      this.selectionEnd = 0
    }
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start
      this.selectionEnd = end
    }
  }

  class MiniDocument extends MiniNode {
    documentElement: MiniElement
    body: MiniElement
    activeElement: MiniElement | null
    hidden = false
    defaultView: EventTarget | null = null
    constructor() {
      super(9, '#document', null)
      this.documentElement = new MiniElement('html', this)
      this.body = new MiniElement('body', this)
      this.appendChild(this.documentElement)
      this.documentElement.appendChild(this.body)
      this.activeElement = this.body
    }
    createElement(tag: string) {
      return tag.toLowerCase() === 'textarea' ? new MiniTextArea(this) : new MiniElement(tag, this)
    }
    createElementNS(_ns: string, tag: string) {
      return this.createElement(tag)
    }
    createTextNode(text: string) {
      return new MiniText(text, this)
    }
    querySelector() { return null }
    querySelectorAll() { return [] }
    getElementById() { return null }
  }

  class MiniIFrame extends MiniElement {
    contentDocument: MiniDocument | null = null
  }
  class MiniShadowRoot extends MiniNode {}

  const doc = new MiniDocument()
  const win = new EventTarget() as EventTarget & Record<string, unknown>
  win.document = doc
  win.Node = MiniNode
  win.Element = MiniElement
  win.HTMLElement = MiniElement
  win.HTMLTextAreaElement = MiniTextArea
  win.HTMLIFrameElement = MiniIFrame
  win.ShadowRoot = MiniShadowRoot
  win.navigator = { userAgent: 'node', platform: 'MacIntel' }
  doc.defaultView = win

  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('Node', MiniNode)
  vi.stubGlobal('Element', MiniElement)
  vi.stubGlobal('HTMLElement', MiniElement)
  vi.stubGlobal('HTMLTextAreaElement', MiniTextArea)
  vi.stubGlobal('HTMLIFrameElement', MiniIFrame)
  vi.stubGlobal('ShadowRoot', MiniShadowRoot)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {}
  })
  return { doc, win, MiniTextArea }
}

it('focuses the newly mounted Composer synchronously during flushSync bot switch and places caret at draft end', async () => {
  reactMock.immediateEffect = false
  const { doc, MiniTextArea } = installMiniDom()
  const account: BotAccount = {
    id: 'acc-focus',
    platformId: 'hermes',
    handle: 'http://127.0.0.1:8642',
    displayName: 'Focus Account',
    status: 'online'
  }
  const makeBot = (id: string, sessionId: string): Bot => ({
    id,
    name: `Bot ${id}`,
    emoji: '',
    description: '',
    platformId: 'hermes',
    groupId: 'g',
    accountIds: [account.id],
    activeAccountId: account.id,
    activeSessionId: sessionId,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  })
  const botA = makeBot('bot-a', 'sess-a')
  const botB = makeBot('bot-b', 'sess-b')
  const scopeA = composerScope(botA)
  const scopeB = composerScope(botB)
  const draftB = 'unfinished draft for bot B'
  saveComposerDraft(scopeA, 'draft A')
  saveComposerDraft(scopeB, draftB)

  const originalStore = useBotStore.getState()
  useBotStore.setState({
    bots: [botA, botB],
    accounts: { [account.id]: account },
    selectedBotId: botA.id,
    messages: {},
    typing: {},
    stopping: {},
    replyingTo: {},
    hermesQueueHeld: {},
    creatingHermesSessions: {},
    deletedHermesSessions: new Map()
  })

  let setSelected!: (id: string) => void
  function Harness() {
    const [selectedId, setSelectedId] = React.useState(botA.id)
    setSelected = setSelectedId
    const bot = selectedId === botA.id ? botA : botB
    return React.createElement(Composer, {
      key: bot.id,
      bot,
      account,
      onSend: vi.fn(),
      onConnect: vi.fn()
    })
  }

  const container = doc.createElement('div')
  doc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  try {
    flushSync(() => {
      root.render(React.createElement(Harness))
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    window.dispatchEvent(new Event('hermes-bot:focus-composer'))
    const initialTextarea = doc.activeElement
    expect(initialTextarea).toBeInstanceOf(MiniTextArea)
    expect((initialTextarea as unknown as { value: string }).value).toBe('draft A')

    enterBotChat(botB.id, (id) => {
      useBotStore.setState({ selectedBotId: id })
      setSelected(id)
    })

    const active = doc.activeElement
    expect(active).toBeInstanceOf(MiniTextArea)
    expect(active).not.toBe(initialTextarea)
    expect(active?.hasAttribute('data-chat-composer')).toBe(true)
    const textarea = active as unknown as { value: string; selectionStart: number; selectionEnd: number }
    expect(textarea.value).toBe(draftB)
    expect(textarea.selectionStart).toBe(draftB.length)
    expect(textarea.selectionEnd).toBe(draftB.length)
  } finally {
    flushSync(() => root.unmount())
    await new Promise(resolve => setTimeout(resolve, 0))
    saveComposerDraft(scopeA, '')
    saveComposerDraft(scopeB, '')
    useBotStore.setState(originalStore)
  }
})
