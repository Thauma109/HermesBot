import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { InfoPanel } from './InfoPanel'
import {
  getPlatformInspector,
  PLATFORM_INSPECTORS,
  resolveInspectorTab
} from './platformInspector'

vi.mock('@/store/botStore', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/store/botStore')>()
  return {
    ...original,
    useBotStore: Object.assign(vi.fn(original.useBotStore), original.useBotStore)
  }
})

describe('platformInspector', () => {
  it('defines Hermes inspector tabs and disables web session pane', () => {
    expect(PLATFORM_INSPECTORS.hermes.tabs.map((t) => t.id)).toEqual(['overview', 'progress', 'computer'])
    expect(PLATFORM_INSPECTORS.hermes.supportsQuickNewConversation).toBe(true)
    expect(getPlatformInspector('hermes').supportsWebSession).toBe(false)
    expect(resolveInspectorTab('hermes', 'computer')).toBe('computer')
    expect(resolveInspectorTab('hermes', 'library')).toBe('overview')
  })

  it('keeps the inspector mounted when settings opens over it', () => {
    const read = vi.fn(() => useBotStore.getState().bots)
    const state = { ...useBotStore.getState(), settingsOpen: true, infoPanelOpen: true, get bots() { return read() } }
    vi.mocked(useBotStore).mockImplementationOnce(selector => selector(state))
    renderToStaticMarkup(createElement(InfoPanel))
    expect(read).toHaveBeenCalledOnce()
  })

  it.each([
    { infoPanelOpen: false, settingsOpen: false },
    { infoPanelOpen: false, settingsOpen: true }
  ])('does not read the selected bot or render inspector sections while hidden (%j)', (visibility) => {
    const getBots = vi.fn(() => {
      throw new Error('The hidden inspector read the bot list')
    })
    const state = { ...useBotStore.getState(), ...visibility, get bots() { return getBots() } }
    vi.mocked(useBotStore).mockImplementationOnce((selector) => selector(state))

    expect(renderToStaticMarkup(createElement(InfoPanel))).toBe('')
    expect(getBots).not.toHaveBeenCalled()
  })
})
