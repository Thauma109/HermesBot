import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@/types'
import { selectTurnDelegateToolsFlat } from './HermesSubagentPanel'
import { formatHermesImageDirectives, MarkdownText } from './MarkdownText'
import { parseMarkdownBlocks, parseMarkdownBlocksCached, renderInline, type MarkdownParseCache } from './markdownRenderer'
import RenderMath, { clearKatexCacheForTest, getKatexCacheSizeForTest, renderKatexCached } from './RenderMath'

describe('renderer performance & streaming invariants', () => {
  it('caches KaTeX output with bounded 512-entry LRU eviction and speeds up repeated renders', () => {
    clearKatexCacheForTest()
    expect(getKatexCacheSizeForTest()).toBe(0)

    const inlineHtml = renderKatexCached('\\frac{1}{2}', false)
    const displayHtml = renderKatexCached('\\frac{1}{2}', true)
    expect(inlineHtml).toContain('katex')
    expect(displayHtml).toContain('katex-display')
    expect(inlineHtml).not.toBe(displayHtml)
    expect(getKatexCacheSizeForTest()).toBe(2)

    // Invalid LaTeX caches null and falls back to original markup
    expect(renderKatexCached('\\invalidcommand{', false)).toBeNull()
    expect(renderToStaticMarkup(createElement(RenderMath, { source: '\\invalidcommand{', original: '$\\invalidcommand{$', display: false }))).toBe('$\\invalidcommand{$')

    // Fill cache to capacity (512) and check LRU refresh/eviction
    clearKatexCacheForTest()
    for (let i = 0; i < 512; i++) {
      renderKatexCached(`x_{${i}}`, false)
    }
    expect(getKatexCacheSizeForTest()).toBe(512)
    // Touch x_{0} so x_{1} becomes least recently used
    renderKatexCached('x_{0}', false)
    renderKatexCached('x_{512}', false)
    expect(getKatexCacheSizeForTest()).toBe(512)

    // Benchmark 500 repeated renders: uncached (clear each iteration) vs cached
    const formulas = Array.from({ length: 10 }, (_, i) => `\\int_0^${i + 1} x^2 \\, dx = \\frac{${(i + 1) ** 3}}{3}`)
    const coldStart = performance.now()
    for (let i = 0; i < 500; i++) {
      clearKatexCacheForTest()
      renderKatexCached(formulas[i % formulas.length]!, true)
    }
    const coldMs = performance.now() - coldStart

    clearKatexCacheForTest()
    for (const f of formulas) renderKatexCached(f, true)
    const warmStart = performance.now()
    for (let i = 0; i < 500; i++) {
      renderKatexCached(formulas[i % formulas.length]!, true)
    }
    const warmMs = performance.now() - warmStart

    console.info(`[perf] KaTeX 500 renders: cold=${coldMs.toFixed(2)}ms, warm=${warmMs.toFixed(2)}ms (${(coldMs / Math.max(warmMs, 0.001)).toFixed(1)}x)`)
    expect(warmMs).toBeLessThan(coldMs)
  })

  it('fast-paths formatHermesImageDirectives without MEDIA: and keeps incremental blank-line-free streaming 100% identical', () => {
    const plainStreamingText = '这是普通流式回复，不包含媒体指令。\n第二行内容继续输出。'
    expect(Object.is(formatHermesImageDirectives(plainStreamingText), plainStreamingText)).toBe(true)
    expect(formatHermesImageDirectives('media: /workspace/chart.png')).toBe('![图片](/workspace/chart.png)')

    // Blank-line-free multi-block document with headings, ul, task list, ol, table, quote, code, math, hr, and CRLF
    const doc = [
      '# Section 1',
      '- item one',
      '- [x] done item',
      '1. ordered one',
      '2. ordered two',
      '> quoted line',
      '| colA | colB |',
      '| --- | --- |',
      '| v1 | v2 |',
      '| v3 | v4 |',
      '---',
      '```ts',
      'const a = 1',
      '```',
      '$$',
      'x^2 + y^2 = z^2',
      '$$',
      'Final paragraph line 1',
      'Final paragraph line 2'
    ].join('\r\n')

    let cache: MarkdownParseCache | undefined
    let maxPrefixLen = 0
    for (let len = 1; len <= doc.length; len++) {
      const prefix = doc.slice(0, len)
      const cached = parseMarkdownBlocksCached(prefix, false, undefined, cache)
      cache = cached.cache
      maxPrefixLen = Math.max(maxPrefixLen, cache.prefixText.length)
      expect(cached.blocks).toEqual(parseMarkdownBlocks(prefix, false, undefined))
    }
    // Even without blank lines, safeLine must advance past completed headings/lists/tables/code/math
    expect(maxPrefixLen).toBeGreaterThan(0)

    // Render inline without `[` avoids link scanner issues and renders cleanly
    const inlineNodes = renderInline('纯文本 **加粗** 与 $x^2$ 以及 https://example.test/a', 'test')
    expect(inlineNodes.length).toBeGreaterThan(1)

    // Study ref fast-skip when there is no `/` or `\` still renders ordinary text properly
    const htmlNoSlash = renderToStaticMarkup(createElement(MarkdownText, {
      text: '没有路径的普通回复 **重点**',
      hermesImages: { accountId: 'acc', sessionId: 'sess' },
      assistantMessageId: 'msg-1'
    }))
    expect(htmlNoSlash).toContain('<strong class="font-semibold">重点</strong>')
    expect(htmlNoSlash).not.toContain('aria-label="下载 ')

    // Benchmark streaming 120-line blank-line-free markdown: uncached vs incremental cache
    const longDoc = Array.from({ length: 30 }, (_, i) => [
      `## Heading ${i}`,
      `- list item ${i}a`,
      `- list item ${i}b`,
      `Paragraph line for section ${i} without media or links`
    ].join('\n')).join('\n')

    const uncachedStart = performance.now()
    for (let i = 1; i <= 120; i++) {
      const end = Math.floor((longDoc.length * i) / 120)
      parseMarkdownBlocks(formatHermesImageDirectives(longDoc.slice(0, end)), false)
    }
    const uncachedMs = performance.now() - uncachedStart

    let benchCache: MarkdownParseCache | undefined
    const cachedStart = performance.now()
    for (let i = 1; i <= 120; i++) {
      const end = Math.floor((longDoc.length * i) / 120)
      const normalized = formatHermesImageDirectives(longDoc.slice(0, end))
      benchCache = parseMarkdownBlocksCached(normalized, false, undefined, benchCache).cache
    }
    const cachedMs = performance.now() - cachedStart

    console.info(`[perf] 120-step streaming parse: uncached=${uncachedMs.toFixed(2)}ms, cached=${cachedMs.toFixed(2)}ms (${(uncachedMs / Math.max(cachedMs, 0.001)).toFixed(1)}x)`)
    expect(cachedMs).toBeLessThan(uncachedMs)
  })

  it('keeps HermesSubagentPanel turn-tool projection stable across text-only streaming updates', () => {
    const delegations = [{ id: 'd1', goal: 'inspect', status: 'running' as const }]
    const sharedTools = [
      { id: 't-other', name: 'bash', status: 'completed' as const },
      { id: 't-del', name: 'delegate_task', status: 'running' as const, delegations }
    ]
    const userMsg: ChatMessage = {
      id: 'u1', botId: 'b1', accountId: 'a1', role: 'user', text: 'go', createdAt: 1
    }
    const assistantMsg: ChatMessage = {
      id: 'm1', botId: 'b1', accountId: 'a1', role: 'bot', text: 'Working', createdAt: 2, tools: sharedTools
    }

    // No delegate_task in turn -> returns stable empty singleton
    const noToolMsgs: ChatMessage[] = [userMsg, { ...assistantMsg, tools: [{ id: 't-other', name: 'bash', status: 'completed' }] }]
    expect(selectTurnDelegateToolsFlat(noToolMsgs, 'a1')).toBe(selectTurnDelegateToolsFlat(noToolMsgs, 'a1'))
    expect(selectTurnDelegateToolsFlat(noToolMsgs, 'a1')).toEqual([])

    const initial = selectTurnDelegateToolsFlat([userMsg, assistantMsg], 'a1')
    expect(initial).toEqual(['t-del', 'running', delegations])

    // Simulate 50 text-only streaming updates
    for (let i = 0; i < 50; i++) {
      const nextAssistant: ChatMessage = { ...assistantMsg, text: `${assistantMsg.text} token${i}` }
      const next = selectTurnDelegateToolsFlat([userMsg, nextAssistant], 'a1')
      expect(next.length).toBe(initial.length)
      for (let j = 0; j < initial.length; j++) {
        expect(Object.is(next[j], initial[j])).toBe(true)
      }
    }

    // Status change or new delegations ref IS reflected
    const updatedTools = [{ id: 't-del', name: 'delegate_task', status: 'completed' as const, delegations: [{ id: 'd1', goal: 'inspect', status: 'completed' as const }] }]
    const updated = selectTurnDelegateToolsFlat([userMsg, { ...assistantMsg, tools: updatedTools }], 'a1')
    expect(updated[1]).toBe('completed')
    expect(Object.is(updated[2], delegations)).toBe(false)
  })
})
