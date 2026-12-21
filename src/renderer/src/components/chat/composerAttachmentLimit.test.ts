import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Bot, BotAccount } from '@/types'
import { Composer } from './Composer'
import { attachmentDraftFor, composerDrafts, composerScope, saveComposerDraft } from './composerDrafts'

// Node-only component fixture: use the actual hooks and handlers, substituting the
// snapshot for the browser subscription. No DOM, clipboard, bridge or real files.
vi.mock('react', async original => ({ ...await original<typeof React>(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  // SSR never runs effects; capture them so tests can invoke the window-level
  // file-drop effect (identified by its 'dragenter' listener) explicitly.
  useEffect: (fn: () => unknown) => {
    const stash = globalThis as { __composerEffects?: Array<() => unknown> }
    ;(stash.__composerEffects ??= []).push(fn)
  }
}))
vi.mock('@/store/botStore', () => ({ useBotStore: (select: (s: unknown) => unknown) => select({ replyingTo: {}, stopping: {}, creatingHermesSessions: {} }) }))

type Props = Record<string, any>
function elements(node: React.ReactNode): React.ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children)]
}
const bot = { id: 'fake', activeAccountId: 'account', activeSessionId: 'new' } as Bot
const scope = composerScope(bot)
const keys = Array.from({ length: 16 }, (_, i) => `fake-slot-${i}`)
const file = () => new File(['x'], 'fixture.txt', { type: 'text/plain' })
beforeEach(() => {
  const disk = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, value: string) => disk.set(key, value)
  })
})

afterEach(() => {
  for (const key of [...keys, scope]) attachmentDraftFor(key).clear()
  saveComposerDraft(scope, '')
  vi.unstubAllGlobals()
})

it('shows only Stop for an empty draft and Stop beside Send when a reply has a draft', async () => {
  vi.stubGlobal('React', React)
  const draft = attachmentDraftFor(scope)
  const account = { status: 'online' } as BotAccount
  const onCancel = vi.fn()
  const onSend = vi.fn()
  const renderActions = () => {
    let actions: React.ReactElement<Props>[] = []
    function Driver() {
      actions = elements(Composer({ bot, account, typing: true, onCancel, onSend, onConnect: vi.fn() }))
      return null
    }
    renderToStaticMarkup(React.createElement(Driver))
    return actions
  }

  const empty = renderActions()
  const stop = empty.find(el => el.key === 'stop')
  expect(stop?.props.disabled).toBe(false)
  stop?.props.onClick()
  expect(onCancel).toHaveBeenCalledOnce()
  expect(empty.find(el => el.key === 'send')).toBeUndefined()

  const expectStopBesideDisabledSend = (expectedText: string) => {
    const actions = renderActions()
    const stopButton = actions.find(el => el.key === 'stop')
    expect(stopButton?.props.disabled).toBe(false)
    // Pure stop: cancelling the reply must not send or clear the draft.
    onCancel.mockClear()
    stopButton?.props.onClick()
    expect(onCancel).toHaveBeenCalledOnce()
    expect(onSend).not.toHaveBeenCalled()
    expect(composerDrafts.get(scope) ?? '').toBe(expectedText)
    expect(actions.find(el => el.key === 'send')?.props.disabled).toBe(true)
  }

  saveComposerDraft(scope, '正文')
  const slow = file()
  let fail!: (error: Error) => void
  vi.spyOn(slow, 'arrayBuffer').mockReturnValue(new Promise((_, reject) => { fail = reject }))
  const reading = draft.add([slow])
  expect(draft.snapshot()[0]?.status).toBe('reading')
  expectStopBesideDisabledSend('正文')
  fail(new Error('fixture read failure'))
  await reading
  expectStopBesideDisabledSend('正文')

  draft.clear()
  saveComposerDraft(scope, '')
  await draft.add([new File([], 'empty.txt')])
  expectStopBesideDisabledSend('')

  draft.clear()
  await draft.add([file()])
  const ready = renderActions()
  const readyStop = ready.find(el => el.key === 'stop')
  expect(readyStop?.props.disabled).toBe(false)
  readyStop?.props.onClick()
  expect(onSend).not.toHaveBeenCalled()
  expect(draft.snapshot()).toHaveLength(1)
  const send = ready.find(el => el.key === 'send')
  expect(send?.props.disabled).toBe(false)
  send?.props.onClick()
  expect(onSend).toHaveBeenCalledWith('', [expect.objectContaining({ name: 'fixture.txt' })], expect.any(String))
  expect(onSend).toHaveBeenCalledOnce()
  const cleared = renderActions()
  expect(cleared.find(el => el.key === 'stop')?.props.disabled).toBe(false)
  expect(cleared.find(el => el.key === 'send')).toBeUndefined()
})

it('keeps a text draft intact when stopping a reply from the Stop button beside Send', () => {
  vi.stubGlobal('React', React)
  const account = { status: 'online' } as BotAccount
  const onCancel = vi.fn()
  const onSend = vi.fn()
  saveComposerDraft(scope, '下一条草稿')
  let actions: React.ReactElement<Props>[] = []
  function Driver() {
    actions = elements(Composer({ bot, account, typing: true, onCancel, onSend, onConnect: vi.fn() }))
    return null
  }
  renderToStaticMarkup(React.createElement(Driver))
  const stopButton = actions.find(el => el.key === 'stop')
  const sendButton = actions.find(el => el.key === 'send')
  expect(stopButton?.props.disabled).toBe(false)
  expect(sendButton?.props.disabled).toBe(false)
  stopButton?.props.onClick()
  expect(onCancel).toHaveBeenCalledOnce()
  expect(onSend).not.toHaveBeenCalled()
  expect(composerDrafts.get(scope)).toBe('下一条草稿')
})

it('checks the live attachment draft before sending with Enter', async () => {
  vi.stubGlobal('React', React)
  const draft = attachmentDraftFor(scope)
  const account = { status: 'online' } as BotAccount
  const onSend = vi.fn()
  let pressEnter!: (event: object) => void
  function Driver() {
    const tree = elements(Composer({ bot, account, onSend, onConnect: vi.fn() }))
    pressEnter = tree.find(el => el.type === 'textarea')!.props.onKeyDown
    return null
  }
  saveComposerDraft(scope, 'hello')
  await draft.add([file()])
  renderToStaticMarkup(React.createElement(Driver))
  const enter = { key: 'Enter', nativeEvent: {}, preventDefault: vi.fn() }

  pressEnter({ ...enter, nativeEvent: { isComposing: true } })
  pressEnter({ ...enter, repeat: true })
  expect(onSend).not.toHaveBeenCalled()
  await draft.add([new File([], 'invalid.txt')])
  pressEnter(enter)
  expect(onSend).not.toHaveBeenCalled()
  expect(composerDrafts.get(scope)).toBe('hello')

  renderToStaticMarkup(React.createElement(Driver))
  draft.remove(draft.snapshot()[1].file.id)
  pressEnter(enter)
  expect(onSend).toHaveBeenCalledOnce()
  expect(draft.snapshot()).toEqual([])
})

it('reserves slots while files are still reading, without reading the rejected batch', async () => {
  let finish!: (b: ArrayBuffer) => void
  const slow = file()
  vi.spyOn(slow, 'arrayBuffer').mockReturnValue(new Promise(r => { finish = r }))
  const reads = keys.map(key => attachmentDraftFor(key).add([slow]))
  try {
    const extra = file()
    const read = vi.spyOn(extra, 'arrayBuffer')
    expect(attachmentDraftFor(scope).add([extra, extra])).toBe('draft-limit')
    expect(read).not.toHaveBeenCalled()
    for (const key of keys) expect(attachmentDraftFor(key).snapshot()[0]?.status).toBe('reading')
  } finally {
    finish(Uint8Array.of(120).buffer)
    await Promise.all(reads)
  }
})

it.each(['picker', 'drop', 'paste', 'mixed paste'] as const)(
  'refuses %s with feedback and allows reselecting the same file after freeing a slot', async source => {
    vi.stubGlobal('React', React)
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => fn())
    await Promise.all(keys.map(key => attachmentDraftFor(key).add([file()])))
    const old = keys.map(key => attachmentDraftFor(key).snapshot())
    saveComposerDraft(scope, 'AoldB')
    const extra = file(), read = vi.spyOn(extra, 'arrayBuffer')
    const input = { files: [extra], value: 'fixture.txt' }
    const event = { preventDefault: vi.fn(), target: input, dataTransfer: { types: ['Files'], files: [extra] },
      clipboardData: { files: [extra], getData: () => source === 'mixed paste' ? '正文' : '' },
      currentTarget: { selectionStart: 1, selectionEnd: 4, setSelectionRange: vi.fn() } }
    // Window-level drop: fake window captures the composer's drag listeners;
    // the drop case runs the captured dragenter effect once, then dispatches
    // the drop on window (there is no shell onDrop any more).
    const listeners = new Map<string, Set<(e: unknown) => void>>()
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        const set = listeners.get(type) ?? new Set(); set.add(fn); listeners.set(type, set)
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => { listeners.get(type)?.delete(fn) }
    })
    const effectStash = globalThis as { __composerEffects?: Array<() => unknown> }
    effectStash.__composerEffects = []
    let dropEffectRegistered = false
    const dispatchWindowDrop = (dropEvent: unknown) => {
      if (!dropEffectRegistered) {
        dropEffectRegistered = true
        const effects = effectStash.__composerEffects ?? []
        const effect = effects.find(fn => fn.toString().includes('dragenter'))
        expect(effect, 'window drag effect').toBeDefined()
        effect!()
      }
      listeners.get('drop')?.forEach(fn => fn(dropEvent))
    }
    let step = 0
    function Driver() {
      const [, refresh] = React.useReducer(n => n + 1, 0)
      const tree = elements(Composer({ bot, account: undefined, onSend: vi.fn(), onConnect: vi.fn() }))
      const picker = tree.find(el => el.props.type === 'file')!.props
      const field = tree.find(el => el.type === 'textarea')!.props
      const alert = tree.find(el => el.props.role === 'alert')
      switch (step++) {
        case 0:
          if (source === 'picker') picker.onChange(event)
          else if (source === 'drop') dispatchWindowDrop(event)
          else field.onPaste(event)
          refresh()
          break
        case 1:
          expect(read).not.toHaveBeenCalled()
          expect(alert?.props.children).toMatch(/未添加附件.*16.*发送.*移除.*重试/)
          expect(field.value).toBe(source === 'mixed paste' ? 'A正文B' : 'AoldB')
          expect(composerDrafts.get(scope)).toBe(field.value)
          if (source === 'picker') expect(input.value).toBe('')
          else expect(event.preventDefault).toHaveBeenCalledOnce()
          if (source === 'mixed paste') expect(event.currentTarget.setSelectionRange).toHaveBeenCalledWith(3, 3)
          keys.forEach((key, i) => expect(attachmentDraftFor(key).snapshot()).toBe(old[i]))
          attachmentDraftFor(keys[0]).remove(old[0][0].file.id)
          input.value = 'fixture.txt'
          picker.onChange(event)
          refresh()
          break
        case 2:
          expect(alert).toBeUndefined()
          expect(input.value).toBe('')
          expect(read).toHaveBeenCalledOnce()
          break
      }
      return null
    }
    renderToStaticMarkup(React.createElement(Driver))
    expect(step).toBe(3)
    await vi.waitFor(() => expect(attachmentDraftFor(scope).forSend()).toMatchObject([{ dataBase64: 'eA==' }]))
  }
)

it('sets combobox ARIA attributes on composer textarea and skips setSelectionRange when disconnected on paste RAF', () => {
  vi.stubGlobal('React', React)
  let rafCallback: (() => void) | undefined
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => {
    rafCallback = fn
    return 1
  })
  const setSelectionRange = vi.fn()
  let ran = false
  function Driver() {
    const tree = elements(Composer({ bot, account: undefined, onSend: vi.fn(), onConnect: vi.fn() }))
    const field = tree.find(el => el.type === 'textarea')!.props
    expect(field.role).toBe('combobox')
    expect(field['aria-expanded']).toBe(false)
    expect(field['aria-autocomplete']).toBe('list')

    if (!ran) {
      ran = true
      field.onPaste({
        preventDefault: vi.fn(),
        clipboardData: { files: [file()], getData: () => 'hello' },
        currentTarget: { isConnected: false, selectionStart: 0, selectionEnd: 0, setSelectionRange }
      })
    }
    return null
  }
  renderToStaticMarkup(React.createElement(Driver))
  rafCallback?.()
  expect(setSelectionRange).not.toHaveBeenCalled()
})

function textOf(node: unknown): string {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (React.isValidElement<Props>(node)) return textOf(node.props.children)
  return typeof node === 'string' || typeof node === 'number' ? String(node) : ''
}

it('file-limit feedback names existing/attempted/limit counts and clears once removal frees room', async () => {
  vi.stubGlobal('React', React)
  const draft = attachmentDraftFor(scope)
  await draft.add(Array.from({ length: 9 }, (_, i) => new File(['x'], `f${i}.txt`)))
  let step = 0
  function Driver() {
    const [, refresh] = React.useReducer(n => n + 1, 0)
    const tree = elements(Composer({ bot, account: undefined, onSend: vi.fn(), onConnect: vi.fn() }))
    const picker = tree.find(el => el.props.type === 'file')!.props
    const alerts = tree.filter(el => el.props.role === 'alert')
    switch (step++) {
      case 0:
        picker.onChange({ target: { files: [file(), file(), file()], value: 'x' } })
        refresh()
        break
      case 1:
        expect(draft.snapshot()).toHaveLength(9)
        expect(alerts).toHaveLength(1)
        expect(textOf(alerts[0]!.props.children)).toMatch(/已有 9 个附件.*本次 3 个未添加.*上限 10 个/)
        draft.remove(draft.snapshot()[0]!.file.id) // 8 existing + 3 attempted is still over
        refresh()
        break
      case 2:
        expect(alerts).toHaveLength(1)
        draft.remove(draft.snapshot()[0]!.file.id) // 7 + 3 fits again
        refresh()
        break
      case 3:
        expect(alerts).toHaveLength(0)
        break
    }
    return null
  }
  renderToStaticMarkup(React.createElement(Driver))
  expect(step).toBe(4)
})

it('byte-limit feedback names current usage/attempted/limits and clears once removal frees room', async () => {
  vi.stubGlobal('React', React)
  const fake = (name: string, size: number) => ({
    name, type: 'application/zip', size, arrayBuffer: async () => new Uint8Array([120]).buffer
  }) as unknown as File
  const draft = attachmentDraftFor(scope)
  await draft.add([fake('big.zip', 60 * 1024 * 1024)])
  let step = 0
  function Driver() {
    const [, refresh] = React.useReducer(n => n + 1, 0)
    const tree = elements(Composer({ bot, account: undefined, onSend: vi.fn(), onConnect: vi.fn() }))
    const picker = tree.find(el => el.props.type === 'file')!.props
    const alerts = tree.filter(el => el.props.role === 'alert')
    switch (step++) {
      case 0:
        picker.onChange({ target: { files: [fake('extra.zip', 51 * 1024 * 1024)], value: 'x' } })
        refresh()
        break
      case 1:
        expect(draft.snapshot()).toHaveLength(1)
        expect(alerts).toHaveLength(1)
        expect(textOf(alerts[0]!.props.children)).toMatch(/当前占用 60 MB.*本次 1 个附件.*51 MB.*未添加.*100 MB.*200 MB/)
        draft.remove(draft.snapshot()[0]!.file.id)
        refresh()
        break
      case 2:
        expect(alerts).toHaveLength(0)
        break
    }
    return null
  }
  renderToStaticMarkup(React.createElement(Driver))
  expect(step).toBe(3)
})

it('restart notice: in-process live draft shows none; after restart text returns, the notice names the lost file, and clear dismisses it', async () => {
  vi.stubGlobal('React', React)
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, String(value)) },
    removeItem: (key: string) => { storage.delete(key) }
  })
  // Fake timers must precede the debounced text save (see composerDraftRestart.test.ts).
  vi.useFakeTimers()
  await attachmentDraftFor(scope).add([new File(['hello'], 'restart-notes.txt', { type: 'text/plain' })])
  saveComposerDraft(scope, '重启前正文')
  const liveAlerts: string[] = []
  function LiveDriver() {
    const tree = elements(Composer({ bot, account: undefined, onSend: vi.fn(), onConnect: vi.fn() }))
    for (const alert of tree.filter(el => el.props.role === 'alert')) liveAlerts.push(textOf(alert.props.children))
    return null
  }
  renderToStaticMarkup(React.createElement(LiveDriver))
  expect(liveAlerts.join('\n')).not.toContain('已失效')

  vi.advanceTimersByTime(200)
  vi.useRealTimers()
  vi.resetModules()
  // Dynamic import is the point: re-importing after resetModules simulates a
  // process restart; the static imports above stay bound to the old registry.
  const freshDrafts = await import('./composerDrafts')
  const FreshComposer = (await import('./Composer')).Composer
  expect(freshDrafts.composerDrafts.get(scope)).toBe('重启前正文')

  let step = 0
  function Driver() {
    const [, refresh] = React.useReducer(n => n + 1, 0)
    const tree = elements(FreshComposer({ bot, account: undefined, onSend: vi.fn(), onConnect: vi.fn() }))
    const alerts = tree.filter(el => el.props.role === 'alert')
    switch (step++) {
      case 0: {
        expect(alerts).toHaveLength(1)
        const text = textOf(alerts[0]!.props.children)
        expect(text).toContain('上次的附件草稿在重启后已失效')
        expect(text).toContain('restart-notes.txt')
        expect(tree.find(el => el.type === 'textarea')!.props.value).toBe('重启前正文')
        const clearer = tree.find(el => el.type === 'button' && textOf(el.props.children).includes('清除'))
        expect(clearer, 'clear-lost button').toBeDefined()
        clearer!.props.onClick()
        refresh()
        break
      }
      case 1:
        expect(tree.filter(el => el.props.role === 'alert')).toHaveLength(0)
        expect(freshDrafts.lostAttachmentDraftFor(scope)).toEqual([])
        break
    }
    return null
  }
  renderToStaticMarkup(React.createElement(Driver))
  expect(step).toBe(2)
})

it('warns about an unsaved draft and lets the user retry without changing the text', () => {
  vi.stubGlobal('React', React)
  const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError')
  })
  saveComposerDraft(scope, '保留原稿')
  saveComposerDraft('flush', '')
  let retry: (() => void) | undefined
  function Driver() {
    const nodes = elements(Composer({ bot, account: { status: 'online' } as BotAccount, onSend: vi.fn(), onConnect: vi.fn() }))
    retry = nodes.find(node => node.type === 'button' && node.props.children === '重试保存')?.props.onClick
    return null
  }
  renderToStaticMarkup(React.createElement(Driver))
  expect(retry).toBeTypeOf('function')
  write.mockRestore()
  retry!()
  renderToStaticMarkup(React.createElement(Driver))
  expect(retry).toBeUndefined()
  expect(composerDrafts.get(scope)).toBe('保留原稿')
  expect(localStorage.getItem('hermes-composer-drafts-v1')).toContain('保留原稿')
})

it.each([true, false])('bounds the draft list without hiding the last remove control (API Key %s)', async apiKeyMode => {
  vi.stubGlobal('React', React)
  const { AttachmentDraftList } = await import('./ComposerWidgets')
  const draft = attachmentDraftFor(scope)
  const batch = Array.from({ length: 10 }, (_, n) => new File(['data'], '报告'.repeat(36) + n + '.bin'))
  await draft.add(batch)
  const list = AttachmentDraftList({ attachments: draft.snapshot(), apiKeyMode, draft })
  expect(list.props.className).toMatch(/max-h-\[[^\]]*vh/)
  expect(list.props.className).toContain('overflow-y-auto')
  const controls = elements(list).filter(el => el.type === 'button')
  expect(controls).toHaveLength(batch.length)
  expect(controls.at(-1)!.props['aria-label']).toContain(batch.at(-1)!.name)
  controls.at(-1)!.props.onClick()
  expect(draft.snapshot().map(entry => entry.file.name)).toEqual(batch.slice(0, -1).map(entry => entry.name))
})

it('keeps the clear button outside the scrolling list of expired attachment names', async () => {
  vi.stubGlobal('React', React)
  const files = Array.from({ length: 10 }, (_, i) => ({ name: 'a'.repeat(160) + i, size: 1, type: 'text/plain' }))
  localStorage.setItem('hermes-composer-attachment-meta-v1', JSON.stringify([[scope, files]]))
  vi.resetModules()
  const FreshComposer = (await import('./Composer')).Composer
  function Driver() {
    const tree = elements(FreshComposer({ bot, account: undefined, onSend: vi.fn(), onConnect: vi.fn() }))
    const alert = tree.find(el => el.props.role === 'alert' && textOf(el.props.children).includes(files[9].name))!
    const names = elements(alert).find(el => el.type === 'span' && textOf(el.props.children).includes(files[0].name))!
    expect(names.props.className).toMatch(/max-h-\[[^\]]*vh/)
    expect(names.props.className).toContain('overflow-y-auto')
    expect(names.props.className).toContain('overflow-wrap:anywhere')
    expect(elements(names).some(el => el.type === 'button')).toBe(false)
    expect(elements(alert).some(el => el.type === 'button' && textOf(el.props.children).includes('清除'))).toBe(true)
    return null
  }
  renderToStaticMarkup(React.createElement(Driver))
})

it('does not send an incomplete restored draft from Enter or the button until the user dismisses the warning', async () => {
  vi.stubGlobal('React', React)
  await attachmentDraftFor(scope).add([file(), new File(['more'], 'second.txt')])
  vi.resetModules()
  const drafts = await import('./composerDrafts')
  const { Composer: RestoredComposer } = await import('./Composer')
  drafts.saveComposerDraft(scope, 'compare both')
  const onSend = vi.fn()
  const render = () => {
    let tree: React.ReactElement<Props>[] = []
    function Driver() {
      tree = elements(RestoredComposer({ bot, account: { status: 'online' } as BotAccount, onSend, onConnect: vi.fn() }))
      return null
    }
    renderToStaticMarkup(React.createElement(Driver))
    return tree
  }
  const enter = (tree: React.ReactElement<Props>[]) => tree.find(el => el.type === 'textarea')!.props.onKeyDown({
    key: 'Enter', nativeEvent: {}, preventDefault: vi.fn()
  })
  enter(render())
  await drafts.attachmentDraftFor(scope).add([file()])
  const partial = render()
  const alert = textOf(partial.find(el => el.props.role === 'alert')!.props.children)
  expect(alert).toContain('second.txt')
  expect(alert).not.toContain('fixture.txt')
  expect(partial.find(el => el.key === 'send')?.props.disabled).toBe(true)
  enter(partial)
  expect(onSend).not.toHaveBeenCalled()
  expect(drafts.composerDrafts.get(scope)).toBe('compare both')
  partial.find(el => el.props['aria-label'] === '清除失效附件草稿提示')!.props.onClick()
  const ready = render()
  expect(ready.find(el => el.key === 'send')?.props.disabled).toBe(false)
  enter(ready)
  expect(onSend).toHaveBeenCalledOnce()
  expect(onSend.mock.calls[0]?.slice(0, 2)).toEqual(['compare both', [expect.objectContaining({ name: 'fixture.txt' })]])
  expect(render().some(el => el.props.role === 'alert')).toBe(false)
})

it('keeps Enter shortcuts off for an attachment-only restored draft until dismissed', async () => {
  vi.stubGlobal('React', React)
  await attachmentDraftFor(scope).add([file()])
  vi.resetModules()
  const drafts = await import('./composerDrafts')
  const { Composer: RestoredComposer } = await import('./Composer')
  function shortcutsReady() {
    let field: React.ReactElement<Props> | undefined
    function Driver() {
      const tree = elements(RestoredComposer({ bot, account: { status: 'online' } as BotAccount, onSend: vi.fn(), onConnect: vi.fn() }))
      field = tree.find(el => el.type === 'textarea')
      return null
    }
    renderToStaticMarkup(React.createElement(Driver))
    return field!.props['data-approval-shortcut-ready']
  }
  expect(shortcutsReady()).toBeUndefined()
  drafts.clearLostAttachmentDraft(scope)
  expect(shortcutsReady()).toBe(true)
})
