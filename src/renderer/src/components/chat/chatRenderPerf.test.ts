import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computeWindowRange, computeWindowRows } from './useChatWindow'
import { MessageBubble } from './MessageBubble'
import { useBotStore } from '@/store/botStore'
import type { Bot, ChatMessage } from '@/types'

describe('useChatWindow computeWindowRange', () => {
  it('keeps edited rows on both sides of the viewport without expanding the intervening history', () => {
    const offsets = Array.from({ length: 4001 }, (_, i) => i * 80 + Math.floor(i / 2) * 7)
    const { rows, before, after } = computeWindowRows(offsets, 2000, 2003, [2, 2001, 3998])
    expect(rows.map(row => row.index)).toEqual([2, 2000, 2001, 2002, 3998])
    let y = before
    for (const { index, gap } of rows) {
      y += gap
      expect(y).toBe(offsets[index])
      y += offsets[index + 1]! - offsets[index]!
    }
    expect(y + after).toBe(offsets.at(-1))
    expect(computeWindowRows(offsets, 2000, 2003, []).rows.map(row => row.index)).toEqual([2000, 2001, 2002])
  })

  it('keeps the same [start, end] slice for small scroll deltas inside the overscan buffer and shifts when crossing rows', () => {
    // 100 messages, 100px each -> offsets 0, 100, 200, ..., 10000
    const offsets = Array.from({ length: 101 }, (_, i) => i * 100)
    const height = 600

    const r1 = computeWindowRange(offsets, 100, 2000, height)
    const r2 = computeWindowRange(offsets, 100, 2020, height)
    const r3 = computeWindowRange(offsets, 100, 2039, height)
    expect(r2).toEqual(r1)
    expect(r3).toEqual(r1)

    const rShifted = computeWindowRange(offsets, 100, 2500, height)
    expect(rShifted.start).toBeGreaterThan(r1.start)
    expect(rShifted.end).toBeGreaterThan(r1.end)
  })
})

describe('MessageBubble store fallback consolidation', () => {
  const bot: Bot = {
    id: 'bot-perf',
    name: 'Hermes Perf',
    emoji: '⚡',
    platformId: 'hermes',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    activeSessionId: 'sess-1',
    hermesFace: { profile: 'default' }
  } as Bot

  const msg: ChatMessage = {
    id: 'hermes_42',
    botId: 'bot-perf',
    accountId: 'acc-1',
    role: 'user',
    text: 'hello world',
    createdAt: Date.now(),
    delivery: 'sent'
  }

  beforeEach(() => {
    useBotStore.setState({ bots: [bot] })
  })

  it('produces identical markup whether bot metadata is passed via props or resolved via store fallback', () => {
    const withProps = renderToStaticMarkup(
      React.createElement(MessageBubble, {
        message: msg,
        botPlatform: 'hermes',
        hasHermesFace: true,
        botActiveSessionId: 'sess-1',
        botProfileMissing: false,
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    const withFallback = renderToStaticMarkup(
      React.createElement(MessageBubble, {
        message: msg,
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    expect(withFallback).toBe(withProps)
    expect(withProps).toContain('hello world')
  })

  it('does not scan store bots when all metadata props are provided', () => {
    const spy = vi.fn(Array.prototype.find)
    const trackedBots = [bot]
    Object.defineProperty(trackedBots, 'find', { value: spy, configurable: true })
    useBotStore.setState({ bots: trackedBots })

    renderToStaticMarkup(
      React.createElement(MessageBubble, {
        message: msg,
        botPlatform: 'hermes',
        hasHermesFace: true,
        botActiveSessionId: 'sess-1',
        botProfileMissing: false,
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    renderToStaticMarkup(
      React.createElement(MessageBubble, {
        message: msg,
        botPlatform: 'hermes',
        hasHermesFace: true,
        botActiveSessionId: null,
        botProfileMissing: false,
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    expect(spy).not.toHaveBeenCalled()
  })
})
