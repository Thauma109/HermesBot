import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@/types'
import { MessageBubble } from './MessageBubble'
import {
  alignStreamBoundary,
  createSmoothStreamDriver,
  fastForwardIntelligentUiFence,
  stabilizeStreamingMarkdown,
  stepRevealViewport,
  stepSmoothStreamLength,
  STREAM_FEATHER_MAX_PX
} from './streamingReveal'

describe('streamingReveal pacing and boundary helpers', () => {
  it('smoothly paces small bursts and accelerates on large backlogs without overshooting', () => {
    const smallStep = stepSmoothStreamLength(10, 18, 16.67, false)
    expect(smallStep).toBeGreaterThan(10)
    expect(smallStep).toBeLessThan(18)

    const largeStep = stepSmoothStreamLength(10, 210, 16.67, false)
    expect(largeStep - 10).toBeGreaterThan(smallStep - 10)
    expect(largeStep).toBeLessThanOrEqual(210)

    // Finalizing closes short remaining tails cleanly and finishes larger tails within ~240ms.
    expect(stepSmoothStreamLength(95, 100, 16.67, true)).toBe(100)
    let len = 0
    for (let frame = 0; frame < 18; frame += 1) {
      len = stepSmoothStreamLength(len, 180, 16.67, true)
    }
    expect(len).toBe(180)
  })

  it('produces consistent progress across 60Hz and 120Hz frame intervals', () => {
    let at60 = 0
    for (let i = 0; i < 6; i += 1) {
      at60 = stepSmoothStreamLength(at60, 120, 16.67, false)
    }
    let at120 = 0
    for (let i = 0; i < 12; i += 1) {
      at120 = stepSmoothStreamLength(at120, 120, 8.33, false)
    }
    expect(Math.abs(at60 - at120)).toBeLessThanOrEqual(4)
  })

  it('never splits UTF-16 surrogate pairs and snaps short ASCII words to word endings', () => {
    const emojiText = '你好🚀世界'
    // Index 3 lands between the high and low surrogate of 🚀.
    expect(alignStreamBoundary(emojiText, 2, 3)).toBe(4)

    const english = 'hello world test'
    // Index 3 is inside "hello" with 2 chars remaining -> snaps to end of "hello" (5).
    expect(alignStreamBoundary(english, 0, 3)).toBe(5)

    // Very long uninterrupted token does not jump far ahead.
    const longToken = 'a'.repeat(40)
    expect(alignStreamBoundary(longToken, 0, 5)).toBe(5)
  })

  it('fast-forwards Intelligent UI fences without skipping surrounding prose or normal code blocks', () => {
    const unclosedHtml = '先看效果：\n```iui-html\n<div><h1>Hello</h1></div>'
    // Prose before the fence still paces normally.
    expect(fastForwardIntelligentUiFence(unclosedHtml, 0, 3)).toBe(3)
    expect(fastForwardIntelligentUiFence(unclosedHtml, 3, 6)).toBe(6)
    // Entering the opening ```iui-html fence jumps immediately to the latest streamed offset.
    expect(fastForwardIntelligentUiFence(unclosedHtml, 6, 8)).toBe(unclosedHtml.length)

    const closedWithTail = '前面\n```iui\n<Card title="Demo" />\n```\n后面还有文字'
    const fenceEnd = closedWithTail.indexOf('后面还有文字')
    // Entering the closed ```iui fence jumps to right after the closing fence line.
    expect(fastForwardIntelligentUiFence(closedWithTail, 3, 5)).toBe(fenceEnd)
    // Trailing prose after the fence resumes normal pacing.
    expect(fastForwardIntelligentUiFence(closedWithTail, fenceEnd, fenceEnd + 2)).toBe(fenceEnd + 2)

    const regularCode = '示例：\n```ts\nconst marker = "```iui"\nconst x = 1\n```'
    // Ordinary code blocks (even mentioning ```iui in a string) keep normal pacing.
    expect(fastForwardIntelligentUiFence(regularCode, 4, 8)).toBe(8)
    expect(fastForwardIntelligentUiFence(regularCode, 10, 20)).toBe(20)
  })
})

describe('stepRevealViewport downward feather animation', () => {
  it('smoothly expands height and maintains a bounded bottom feather while growing', () => {
    let height = 0
    let feather = 0
    for (let i = 0; i < 12; i += 1) {
      const next = stepRevealViewport(height, feather, 160, 16.67, true, true)
      expect(next.height).toBeGreaterThan(height)
      expect(next.height).toBeLessThanOrEqual(160)
      expect(next.settled).toBe(false)
      height = next.height
      feather = next.featherPx
    }
    expect(feather).toBeGreaterThan(20)
    expect(feather).toBeLessThanOrEqual(STREAM_FEATHER_MAX_PX)
  })

  it('dissolves the bottom feather during mid-stream pauses so text stays legible, then settles on finish', () => {
    let height = 120
    let feather = STREAM_FEATHER_MAX_PX
    // Pause mid-stream (active=true, growing=false, height already matches target).
    for (let i = 0; i < 24; i += 1) {
      const next = stepRevealViewport(height, feather, 120, 16.67, true, false)
      height = next.height
      feather = next.featherPx
      expect(next.settled).toBe(false)
    }
    expect(feather).toBeLessThan(2)

    // Finish stream -> quickly settles to 0 feather and marks settled=true.
    let settled = false
    for (let i = 0; i < 20; i += 1) {
      const next = stepRevealViewport(height, feather, 120, 16.67, false, false)
      height = next.height
      feather = next.featherPx
      if (next.settled) {
        settled = true
        break
      }
    }
    expect(settled).toBe(true)
    expect(feather).toBe(0)
  })

  it('shrinks immediately without trailing overhang when layout height decreases', () => {
    const next = stepRevealViewport(200, 30, 140, 16.67, true, false)
    expect(next.height).toBe(140)
  })
})

describe('stabilizeStreamingMarkdown', () => {
  it('stabilizes unclosed bold, inline code, and partial links on the active trailing line', () => {
    expect(stabilizeStreamingMarkdown('这是 **重点内')).toBe('这是 **重点内**')
    expect(stabilizeStreamingMarkdown('这是 **')).toBe('这是 ')
    expect(stabilizeStreamingMarkdown('这是 *')).toBe('这是 ')
    expect(stabilizeStreamingMarkdown('运行 `npm run')).toBe('运行 `npm run`')
    expect(stabilizeStreamingMarkdown('运行 `')).toBe('运行 ')
    expect(stabilizeStreamingMarkdown('请查看 [设计文档](https://example.com/lo')).toBe('请查看 设计文档')
  })

  it('does not alter code fences, display math, image syntax, MEDIA directives, or completed syntax', () => {
    const code = '说明\n```ts\nconst x = `unclosed **bold'
    expect(stabilizeStreamingMarkdown(code)).toBe(code)

    const iuiCode = '说明\n```iui\n<Card title="**open'
    expect(stabilizeStreamingMarkdown(iuiCode)).toBe(iuiCode)

    const math = '公式\n$$\na * b + **c'
    expect(stabilizeStreamingMarkdown(math)).toBe(math)

    const media = 'MEDIA: /workspace/chart_1.png'
    expect(stabilizeStreamingMarkdown(media)).toBe(media)

    const img = '看图 ![预览](https://example.com/a'
    expect(stabilizeStreamingMarkdown(img)).toBe(img)

    const done = '价格 $5，乘法 2 * 3，以及 **已完成** 和 `done`'
    expect(stabilizeStreamingMarkdown(done)).toBe(done)
  })
})

describe('MessageBubble & CSS integration', () => {
  const botMsg: ChatMessage = {
    id: 'hermes_stream_1',
    botId: 'b1',
    accountId: 'acc1',
    role: 'bot',
    text: '第一段\n\n第二段 **重点**',
    createdAt: 1_700_000_000_000
  }

  it('omits streaming reveal wrapper for settled historical messages', () => {
    const html = renderToStaticMarkup(createElement(MessageBubble, {
      message: botMsg,
      botPlatform: 'hermes',
      hasHermesFace: true,
      botActiveSessionId: 'sess-1',
      botProfileMissing: false,
      canWriteGateway: true,
      isFirstInRun: true,
      isLastInRun: true,
      streaming: false
    }))
    expect(html).not.toContain('data-streaming-reveal')
    expect(html).toContain('第二段')
    expect(html).toContain('<strong')
  })

  it('renders Intelligent UI blocks cleanly inside MessageBubble alongside streaming reveal props', () => {
    const iuiMsg: ChatMessage = {
      ...botMsg,
      id: 'hermes_stream_iui_1',
      text: '交互卡片：\n\n```iui\n<Card title="Demo"><Text>Hello IUI</Text></Card>\n```'
    }
    const html = renderToStaticMarkup(createElement(MessageBubble, {
      message: iuiMsg,
      botPlatform: 'hermes',
      hasHermesFace: true,
      botActiveSessionId: 'sess-1',
      botProfileMissing: false,
      canWriteGateway: true,
      isFirstInRun: true,
      isLastInRun: true,
      streaming: true
    }))
    expect(html).toContain('data-iui-native')
    expect(html).toContain('Hello IUI')
  })

  it('defines downward feather mask CSS and respects prefers-reduced-motion', async () => {
    const { readFileSync } = await vi.importActual<{ readFileSync(path: URL, encoding: 'utf8'): string }>('node:fs')
    const css = readFileSync(new URL('../../styles/globals.css', import.meta.url), 'utf8')
    expect(css).toContain('.stream-reveal-viewport')
    expect(css).toContain('.stream-reveal-feather')
    expect(css).toContain('--stream-feather')
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.stream-reveal-feather/)
  })
})

describe('createSmoothStreamDriver persistent RAF scheduling', () => {
  function createMockRaf() {
    let nextId = 1
    const queue = new Map<number, (ts: number) => void>()
    const scheduleFrame = vi.fn((cb: (ts: number) => void) => {
      const id = nextId++
      queue.set(id, cb)
      return id
    })
    const cancelFrame = vi.fn((id: number) => {
      queue.delete(id)
    })
    const flushFrame = (ts: number) => {
      const entries = Array.from(queue.entries())
      queue.clear()
      for (const [, cb] of entries) cb(ts)
    }
    return { scheduleFrame, cancelFrame, flushFrame, pendingCount: () => queue.size }
  }

  it('does not cancel or starve RAF when multiple SSE chunks arrive within a single frame', () => {
    const raf = createMockRaf()
    const observed: number[] = []
    const driver = createSmoothStreamDriver({
      initialText: '',
      initialLength: 0,
      scheduleFrame: raf.scheduleFrame,
      cancelFrame: raf.cancelFrame,
      onLengthChange: (len) => observed.push(len)
    })

    // Simulate 5 rapid SSE chunks arriving before the first display frame fires.
    driver.update({ text: '你好', streaming: true, fastForwardIui: false, reduced: false })
    driver.update({ text: '你好世界', streaming: true, fastForwardIui: false, reduced: false })
    driver.update({ text: '你好世界，这是', streaming: true, fastForwardIui: false, reduced: false })
    driver.update({ text: '你好世界，这是流式', streaming: true, fastForwardIui: false, reduced: false })
    driver.update({ text: '你好世界，这是流式输出测试', streaming: true, fastForwardIui: false, reduced: false })

    expect(raf.scheduleFrame).toHaveBeenCalledTimes(1)
    expect(raf.cancelFrame).toHaveBeenCalledTimes(0)
    expect(driver.isScheduled()).toBe(true)

    raf.flushFrame(100)
    expect(observed.length).toBe(1)
    expect(driver.getDisplayedLength()).toBeGreaterThan(0)
    expect(driver.getDisplayedLength()).toBeLessThan('你好世界，这是流式输出测试'.length)
  })

  it('preserves true 120Hz frame dt across continuous incoming chunks instead of resetting lastTs', () => {
    const raf = createMockRaf()
    let text = '一'.repeat(120)
    const driver = createSmoothStreamDriver({
      initialText: text,
      initialLength: 0,
      scheduleFrame: raf.scheduleFrame,
      cancelFrame: raf.cancelFrame,
      onLengthChange: () => {}
    })

    driver.update({ text, streaming: true, fastForwardIui: false, reduced: false })
    // First frame establishes lastTs = 1000
    raf.flushFrame(1000)
    const afterFrame1 = driver.getDisplayedLength()

    // Chunk arrives between frame 1 and frame 2 on a 120Hz display (+8.33ms).
    text += '二'.repeat(10)
    driver.update({ text, streaming: true, fastForwardIui: false, reduced: false })
    expect(raf.cancelFrame).toHaveBeenCalledTimes(0)

    raf.flushFrame(1008.33)
    const expectedAt120Hz = stepSmoothStreamLength(afterFrame1, text.length, 8.33, false)
    const buggyAt60Hz = stepSmoothStreamLength(afterFrame1, text.length, 16.67, false)
    expect(driver.getDisplayedLength()).toBe(expectedAt120Hz)
    expect(driver.getDisplayedLength()).toBeLessThan(buggyAt60Hz)
  })

  it('immediately cancels RAF and snaps on reduced-motion toggle or non-append rewind, and recovers after stop()', () => {
    const raf = createMockRaf()
    const observed: number[] = []
    const driver = createSmoothStreamDriver({
      initialText: 'abcdef',
      initialLength: 2,
      scheduleFrame: raf.scheduleFrame,
      cancelFrame: raf.cancelFrame,
      onLengthChange: (len) => observed.push(len)
    })

    driver.update({ text: 'abcdef', streaming: true, fastForwardIui: false, reduced: false })
    expect(driver.isScheduled()).toBe(true)

    // Non-append rewind (already revealed "ab", then replaced with "xyz") cancels RAF and snaps immediately.
    driver.update({ text: 'xyz', streaming: true, fastForwardIui: false, reduced: false })
    expect(raf.cancelFrame).toHaveBeenCalledTimes(1)
    expect(driver.isScheduled()).toBe(false)
    expect(driver.getDisplayedLength()).toBe(3)
    expect(observed.at(-1)).toBe(3)

    // Resume streaming, then toggle reduced-motion on -> snaps immediately.
    driver.update({ text: 'xyz123456789', streaming: true, fastForwardIui: false, reduced: false })
    expect(driver.isScheduled()).toBe(true)
    driver.update({ text: 'xyz123456789', streaming: true, fastForwardIui: false, reduced: true })
    expect(driver.isScheduled()).toBe(false)
    expect(driver.getDisplayedLength()).toBe(12)

    // Explicit stop() cancels pending work (StrictMode unmount) and later update() can reschedule cleanly.
    driver.update({ text: 'xyz123456789000000', streaming: true, fastForwardIui: false, reduced: false })
    expect(driver.isScheduled()).toBe(true)
    driver.stop()
    expect(driver.isScheduled()).toBe(false)
    expect(raf.pendingCount()).toBe(0)

    driver.update({ text: 'xyz123456789000000', streaming: false, fastForwardIui: false, reduced: false })
    expect(driver.isScheduled()).toBe(true)
    for (let i = 0; i < 15 && driver.isScheduled(); i += 1) {
      raf.flushFrame(2000 + i * 16.67)
    }
    expect(driver.getDisplayedLength()).toBe('xyz123456789000000'.length)
    expect(driver.isScheduled()).toBe(false)
  })
})
