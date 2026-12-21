import { expect, it } from 'vitest'
import type { ChatMessage } from '@/types'
import { messageOutboundText } from './hermesMessageText'
import { hermesHistory, mergeHydratedMessages } from './historyNormalizers'

const prompt: ChatMessage = {
  id: 'msg_local', botId: 'b', accountId: 'a', role: 'user', text: 'Answer', createdAt: 1,
  replyQuote: 'First\nSecond', replyToId: 'hermes_original', delivery: 'sent'
}
const prefix = '> First\n> Second\n\n'
const history = (text: string, media?: ChatMessage['media']) =>
  hermesHistory([{ id: 'hermes_saved', role: 'user', text, createdAt: 2, media }], 'b', 'a')!
const sync = (local: ChatMessage[], remote: ChatMessage[]) => mergeHydratedMessages(local, remote, local, true)

it.each(['Answer', '> manual', prefix + 'manual', '  indented\nnext  '])(
  'keeps the exact quoted body %j through ID replacement, restart and repeated sync',
  text => {
    const remote = history((prefix + text).trim())
    const saved = sync([{ ...prompt, text }], remote)
    expect(saved).toMatchObject([{ id: 'hermes_saved', renderKey: prompt.id, text,
      replyQuote: prompt.replyQuote, replyToId: prompt.replyToId }])
    const restored: ChatMessage[] = JSON.parse(JSON.stringify(saved))
    expect(sync(restored, remote)).toBe(restored)
    expect(messageOutboundText(restored[0]!)).toBe(prefix + text)
  }
)

it.each(['sending', 'accepted'] as const)('keeps the %s prompt ready for retry when history precedes the receipt', delivery => {
  const remote = history(prefix + prompt.text)
  const waiting = sync([{ ...prompt, delivery }], remote)
  expect(waiting).toEqual([{ ...prompt, delivery, createdAt: 2 }])
  expect(sync(waiting, remote)).toBe(waiting)
  expect(messageOutboundText(waiting[0]!)).toBe(prefix + prompt.text)
})

it('keeps an empty body on an attachment-only reply after the transcript trims the separator', () => {
  const attachments = [{ id: 'f', name: 'file.txt', size: 1, mimeType: 'text/plain' }]
  const media = [{ kind: 'file' as const, path: '/files/file.txt' }]
  const saved = sync([{ ...prompt, attachments, text: '' }], history(prefix.trim(), media))
  expect(saved).toMatchObject([{ id: 'hermes_saved', text: '', replyQuote: prompt.replyQuote, attachments, media }])
  expect(messageOutboundText(saved[0]!)).toBe(prefix)
})

it('leaves literal blockquotes, changed remote text and ambiguous old snapshots intact', () => {
  const remote = history(prefix + prompt.text)
  expect(sync([], remote)).toEqual(remote)
  const literal = { ...prompt, text: remote[0]!.text, replyQuote: undefined, replyToId: undefined }
  expect(sync([literal], remote)).toMatchObject([{ text: literal.text, renderKey: literal.id }])
  const prior = { ...prompt, id: remote[0]!.id }
  expect(sync([prior], history(prefix + 'edited'))[0]?.text).toBe(prefix + 'edited')
  const legacy = [{ ...prior, text: remote[0]!.text, createdAt: 2 }]
  expect(sync(legacy, remote)).toBe(legacy)
})

it.each(['Answer', 'Updated', '> Other\n\nAnswer'])('drops old quote metadata when the same stored row changes to %j', text => {
  const saved = sync([prompt], history(prefix + prompt.text))
  const edited = sync(saved, history(text))
  expect(edited).toHaveLength(1)
  const row = edited[0]!
  expect(row.hermesQuoteSeparated).toBeUndefined()
  expect(row.replyQuote).toBeUndefined()
  expect(row.replyToId).toBeUndefined()
  expect(messageOutboundText(row)).toBe(text)
})
