import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import type { Bot } from '@/types'
import { Composer } from './Composer'
import { attachmentDraftFor, composerDrafts, composerScope, saveComposerDraft } from './composerDrafts'

vi.mock('react', async load => ({
  ...await load<typeof React>(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot()
}))

const bot = { id: 'paste', activeAccountId: 'account', activeSessionId: 'session' } as Bot
const scope = composerScope(bot)
const original = '开头原文结尾'
afterEach(() => {
  attachmentDraftFor(scope).clear()
  saveComposerDraft(scope, '')
  vi.unstubAllGlobals()
})

type Props = React.ComponentPropsWithRef<'textarea'>
function textarea(node: React.ReactNode): Props | undefined {
  if (Array.isArray(node)) return node.map(textarea).find(Boolean)
  if (!React.isValidElement<Props>(node)) return
  return node.type === 'textarea' ? node.props : textarea(node.props.children)
}

function fixture() {
  vi.stubGlobal('React', React)
  vi.stubGlobal('requestAnimationFrame', vi.fn())
  saveComposerDraft(scope, original)
  let props!: Props
  function Driver() {
    props = textarea(Composer({ bot, account: undefined, onSend: vi.fn(), onConnect: vi.fn() }))!
    return null
  }
  renderToStaticMarkup(React.createElement(Driver))
  const ownerDocument = { activeElement: null as unknown, execCommand: vi.fn() }
  const field = {
    ownerDocument, value: original, selectionStart: 2, selectionEnd: 4, isConnected: true,
    focus: vi.fn(), setSelectionRange: vi.fn(),
    setRangeText: vi.fn((value: string, start: number, end: number) => {
      field.value = field.value.slice(0, start) + value + field.value.slice(end)
      field.selectionStart = field.selectionEnd = start + value.length
    })
  }
  ownerDocument.activeElement = field
  const ref = props.ref as React.RefObject<unknown>
  ref.current = field
  // Chromium sends an input event during insertText. React's existing onChange
  // owns the draft and the text edit; files remain independent.
  ownerDocument.execCommand.mockImplementation((_name, _ui, value) => {
    field.setRangeText(value, field.selectionStart, field.selectionEnd)
    props.onChange!({ target: field } as unknown as React.ChangeEvent<HTMLTextAreaElement>)
    return true
  })
  const paste = (value: string, files = [new File(['x'], 'mixed.txt')], isTrusted = false) => {
    const preventDefault = vi.fn()
    props.onPaste!({ currentTarget: field, target: field, preventDefault, isTrusted,
      clipboardData: { files, getData: () => value } } as unknown as React.ClipboardEvent<HTMLTextAreaElement>)
    return preventDefault
  }
  return { field, ref, ownerDocument, paste }
}

it('lets Chromium edit trusted mixed text with its own undo history while collecting files', () => {
  const { field, ownerDocument, paste } = fixture()
  ownerDocument.execCommand.mockReturnValue(false)
  expect(paste('A\r\nB', undefined, true)).not.toHaveBeenCalled()
  expect(ownerDocument.execCommand).not.toHaveBeenCalled()
  expect(field.setRangeText).not.toHaveBeenCalled()
  expect(attachmentDraftFor(scope).snapshot()).toHaveLength(1)
  // The browser edits the field after the paste handler returns.
  expect(composerDrafts.get(scope)).toBe(original)
  expect(paste('', undefined, true)).toHaveBeenCalledOnce()
  expect(attachmentDraftFor(scope).snapshot()).toHaveLength(2)
})

it('does not accept a trusted paste after focus leaves the composer', () => {
  const { field, ownerDocument, paste } = fixture()
  ownerDocument.activeElement = {}
  expect(paste('other', undefined, true)).toHaveBeenCalledOnce()
  expect(ownerDocument.execCommand).not.toHaveBeenCalled()
  expect(field.setRangeText).not.toHaveBeenCalled()
  expect(field.focus).not.toHaveBeenCalled()
  expect(attachmentDraftFor(scope).snapshot()).toHaveLength(0)
  expect(composerDrafts.get(scope)).toBe(original)
})

it('uses a native text edit on the selected range and preserves the next selection across mixed pastes', () => {
  const { field, ownerDocument, paste } = fixture()
  expect(paste('A\r\nB\rC')).toHaveBeenCalledOnce()
  expect(ownerDocument.execCommand).toHaveBeenCalledWith('insertText', false, 'A\nB\nC')
  expect(field.value).toBe('开头A\nB\nC结尾')
  expect([field.selectionStart, field.selectionEnd]).toEqual([7, 7])
  field.selectionStart = 8
  field.selectionEnd = 9
  paste('末')
  expect(field.value).toBe('开头A\nB\nC结末')
  expect(composerDrafts.get(scope)).toBe(field.value)
  expect(attachmentDraftFor(scope).snapshot()).toHaveLength(2)
  expect(requestAnimationFrame).not.toHaveBeenCalled()
})

it.each(['unsupported', 'blocked', 'other control'])('falls back to the live textarea without changing focus (%s)', mode => {
  const { field, ownerDocument, paste } = fixture()
  field.value = '开头新字结尾'
  if (mode === 'unsupported') ownerDocument.execCommand.mockReturnValue(false)
  if (mode === 'blocked') ownerDocument.execCommand.mockImplementation(() => { throw new Error('unavailable') })
  if (mode === 'other control') ownerDocument.activeElement = {}
  paste('A\r\nB')
  if (mode === 'other control') expect(ownerDocument.execCommand).not.toHaveBeenCalled()
  expect(field.focus).not.toHaveBeenCalled()
  expect(field.setRangeText).toHaveBeenCalledWith('A\nB', 2, 4, 'end')
  expect(field.value).toBe('开头A\nB结尾')
  expect(composerDrafts.get(scope)).toBe(field.value)
})

it('never inserts through a stale textarea handler', () => {
  const { field, ref, ownerDocument, paste } = fixture()
  ref.current = {}
  paste('stale')
  expect(ownerDocument.execCommand).not.toHaveBeenCalled()
  expect(field.setRangeText).not.toHaveBeenCalled()
  expect(composerDrafts.get(scope)).toBe(original)
})

it('retains native text-only paste and does not replace selected text for files alone', () => {
  const { field, ownerDocument, paste } = fixture()
  expect(paste('text', [])).not.toHaveBeenCalled()
  expect(paste('')).toHaveBeenCalledOnce()
  expect(ownerDocument.execCommand).not.toHaveBeenCalled()
  expect(field.setRangeText).not.toHaveBeenCalled()
  expect(composerDrafts.get(scope)).toBe(original)
  expect(attachmentDraftFor(scope).snapshot()).toHaveLength(1)
})
