import { expect, it } from 'vitest'
import { editWorkspaceText, textareaText } from './workspaceTextDraft'

it.each(['one\r\ntwo\nthree', 'one\rtwo\rthree', 'one\r\ntwo\r\nthree', 'one\ntwo\nthree'])(
  'keeps untouched separators when editing the last word', original => {
    const draft = textareaText(original).replace('three', 'LAST')
    expect(editWorkspaceText(original, draft, draft.length)).toBe(original.replace('three', 'LAST'))
  })

it('preserves the suffix after multiline insertion and deletion in a mixed file', () => {
  const original = 'header\r\none\rtwo\nend'
  const next = 'header\nNEW\nLINE\none\ntwo\nend'
  const inserted = editWorkspaceText(original, next, 'header\nNEW\nLINE\n'.length)
  expect(inserted).toBe('header\r\nNEW\r\nLINE\r\none\rtwo\nend')
  expect(editWorkspaceText(inserted, textareaText(original), 'header\n'.length)).toBe(original)
})

it.each([
  ['甲\r乙\n丙', '甲\n\n丙', 2],
  ['甲\r乙\n丙\r丁\n尾', '甲\n\n丙\n丁\n尾', 2],
  ['a\rb\nc', 'a\n\n\nc', 3],
  ['a\r\nb\nc', 'a\n\nc', 2]
] as const)('preserves the number of visible lines when separators meet in %j', (raw, next, caret) => {
  const edited = editWorkspaceText(raw, next, caret)
  expect(textareaText(edited)).toBe(next)
  expect(editWorkspaceText(edited, next, caret)).toBe(edited)
  if (raw.endsWith('丁\n尾')) expect(edited.endsWith('丙\r丁\n尾')).toBe(true)
})
