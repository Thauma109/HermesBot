import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { ThinkingPhrase } from './ThinkingPhrase'

vi.mock('@/store/botStore', () => ({ useBotStore: () => 1 }))
vi.mock('@/lib/i18n', () => ({ useT: () => (text: string) => text }))

const render = (compressing: boolean) =>
  renderToStaticMarkup(createElement(ThinkingPhrase, { botId: 'b', compressing }))

afterEach(() => { vi.useRealTimers() })

it('keeps the compression notice and retry timing visible throughout compression', () => {
  vi.useFakeTimers({ now: 1 })
  const first = render(true)
  expect(first).toContain('正在压缩上下文')
  expect(first).toContain('完成后再追加')
  expect(first).not.toContain('sr-only')
  vi.advanceTimersByTime(7000)
  expect(render(true)).toBe(first)
})

it('rotates only ordinary thinking phrases without attributing them to compression', () => {
  vi.useFakeTimers({ now: 1 })
  const first = render(false)
  vi.advanceTimersByTime(7000)
  const next = render(false)
  expect(next).not.toBe(first)
  expect(first + next).not.toContain('压缩')
  expect(next).toContain('class="sr-only">Thinking')
})
