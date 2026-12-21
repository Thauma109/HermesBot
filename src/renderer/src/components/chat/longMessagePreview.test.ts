import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@/types'
import { longMessagePreview } from './longMessagePreview'
import { MessageBubble } from './MessageBubble'

describe('long outgoing message preview', () => {
  it('keeps short messages and the exact length/line thresholds unchanged', () => {
    expect(longMessagePreview('普通消息')).toBeUndefined()
    expect(longMessagePreview('字'.repeat(1200))).toBeUndefined()
    expect(longMessagePreview(Array(12).fill('line').join('\n'))).toBeUndefined()
  })

  it('previews the first 280 units when a single line exceeds the threshold', () => {
    expect(longMessagePreview('字'.repeat(1201))).toBe('字'.repeat(280))
  })

  it.each(['\n', '\r\n', '\r'])('previews the first six lines with %j line endings', lineEnding => {
    const lines = Array.from({ length: 13 }, (_, index) => `line ${index + 1}`)
    expect(longMessagePreview(lines.join(lineEnding))).toBe(lines.slice(0, 6).join(lineEnding))
  })

  it('honors the line limit in a message that also exceeds the length limit', () => {
    const firstLines = Array(6).fill('开头').join('\n')
    expect(longMessagePreview(`${firstLines}\n${'字'.repeat(2000)}`)).toBe(firstLines)
  })

  it('never cuts a surrogate pair and includes one ending on the boundary', () => {
    const tail = '字'.repeat(1200)
    expect(longMessagePreview(`${'字'.repeat(279)}😀${tail}`)).toBe('字'.repeat(279))
    expect(longMessagePreview(`${'字'.repeat(278)}😀${tail}`)).toBe(`${'字'.repeat(278)}😀`)
  })
})

const outgoing: ChatMessage = {
  id: 'message', botId: 'fixture', accountId: 'account', role: 'user', createdAt: 0,
  text: `开头提示\n${'字'.repeat(1600)}\nNeedle At The End`,
  replyQuote: '已引用原消息',
  attachments: [{ id: 'file', name: 'fixture.txt', mimeType: 'text/plain', size: 4 }],
  delivery: 'queued'
}

function renderBubble(message: ChatMessage, searchMatch?: string) {
  return renderToStaticMarkup(createElement(MessageBubble, {
    message, searchMatch, isFirstInRun: true, isLastInRun: true, onQueueAction: () => {}
  }))
}

it('keeps a long outgoing tail out of the rendered markup without hiding attachment, quote or queue controls', () => {
  const html = renderBubble(outgoing)
  expect(html).toContain('展开全文')
  expect(html).toContain('aria-expanded="false"')
  const controlled = html.match(/aria-controls="([^"]+)"/)?.[1]
  expect(controlled).toBeTruthy()
  expect(html).toContain(`id="${controlled}"`)
  expect(html).toContain('开头提示')
  expect(html).not.toContain('Needle At The End')
  expect(html).toContain('已引用原消息')
  expect(html).toContain('fixture.txt')
  expect(html).toContain('取消发送')
})

it('auto-reveals the matched text only when a search hit is outside the preview', () => {
  const visibleMatch = renderBubble(outgoing, '开头提示')
  expect(visibleMatch).toContain('展开全文')
  expect(visibleMatch).not.toContain('Needle At The End')
  const hiddenMatch = renderBubble(outgoing, 'needle at the end')
  expect(hiddenMatch).toContain('收起全文')
  expect(hiddenMatch).toContain('aria-expanded="true"')
  expect(hiddenMatch).toContain('Needle At The End')
})

it('leaves short sent text and long replies alone', () => {
  const short = renderBubble({ ...outgoing, text: '短消息' })
  expect(short).toContain('短消息')
  expect(short).not.toContain('展开全文')
  const reply = renderBubble({ ...outgoing, role: 'bot', attachments: undefined, delivery: 'sent' })
  expect(reply).toContain('Needle At The End')
  expect(reply).not.toContain('展开全文')
})
