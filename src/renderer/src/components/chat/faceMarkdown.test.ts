import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore, type HermesBubblePalette } from '@/store/prefsStore'
import type { Bot, ChatMessage } from '@/types'
import { MessageList } from './MessageList'

vi.mock('@/components/layout/AppShell', () => ({ PANE_RESIZE_EVENT: 'test' }))
// Zustand SSR normally returns the startup snapshot. Render each fixture's current state instead.
vi.mock('@/store/botStore', async load => {
  const real = await load<typeof import('@/store/botStore')>()
  return { ...real, useBotStore: Object.assign((pick: (s: ReturnType<typeof real.useBotStore.getState>) => unknown) => pick(real.useBotStore.getState()), real.useBotStore) }
})
vi.mock('@/store/prefsStore', async load => {
  const real = await load<typeof import('@/store/prefsStore')>()
  return { ...real, usePrefsStore: Object.assign((pick: (s: ReturnType<typeof real.usePrefsStore.getState>) => unknown) => pick(real.usePrefsStore.getState()), real.usePrefsStore) }
})
const bot: Bot = {
  id: 'one', emoji: '', name: 'One', description: '', platformId: 'hermes', groupId: '', accountIds: ['a'],
  activeAccountId: 'a', memory: [], notes: '', createdAt: 0, unread: 0,
  hermesFace: { profile: 'default', title: '', group: '', shape: 'round', color: 'unknown', animated: false }
}

function transcript(palette: HermesBubblePalette, avatarColor: string) {
  const b = { ...bot, avatarColor }
  const msg: ChatMessage = { id: 'u', role: 'user', text: '> ~~old~~ `ok`', delivery: 'sent', createdAt: 0, botId: b.id, accountId: 'a' }
  const original = useBotStore.getState().bots, prev = usePrefsStore.getState().hermesBubblePalette
  try {
    useBotStore.setState({ bots: [b] })
    usePrefsStore.setState({ hermesBubblePalette: palette })
    return renderToStaticMarkup(createElement(MessageList, { bot: b, accounts: [], typing: false, restoreWaiting: false, onRetry: () => {},
      messages: [msg, { ...msg, id: 'a', role: 'bot' }, { ...msg, id: 'f', delivery: 'failed' }] }))
  } finally {
    useBotStore.setState({ bots: original })
    usePrefsStore.setState({ hermesBubblePalette: prev })
  }
}

it.each(['magenta', 'gray', 'unknown'])('scopes face Markdown even with a neutral/fallback avatar (%s)', color => {
  const html = transcript('face', color)
  expect(html.match(/<li\b[^>]*data-face-bubble[^>]*>/g)).toEqual([expect.stringContaining('data-message-id="u"')])
  expect(html).toMatch(/<blockquote[^>]*><del[^>]*>old<\/del> <code[^>]*>ok<\/code><\/blockquote>/)
})

// The ordinary ink/fill pairs are measured in hermesBubbleContrast.test.ts. These rules
// must preserve that pair at every ancestor, not just on the innermost glyph.
it('keeps nested strikes and quotations opaque and removes only the inline-code tint', async () => {
  // Vitest stubs CSS imports in Node; load the fixture without adding Node types to the renderer.
  const { readFileSync } = await vi.importActual<{ readFileSync(path: URL, encoding: 'utf8'): string }>('node:fs')
  const css = readFileSync(new URL('../../styles/globals.css', import.meta.url), 'utf8')
  expect(css).toMatch(/\[data-face-bubble\] \.chat-md :is\(blockquote, del, span\.line-through\)\s*\{\s*opacity: 1;/)
  expect(css).toMatch(/\[data-face-bubble\] \.chat-md code:not\(pre code\)\s*\{\s*background-color: transparent;/)
})

it.each(['default', '#123456', 'mint'] as const)('does not override Markdown in the %s palette', palette => {
  expect(transcript(palette, 'magenta')).not.toContain('data-face-bubble')
})
