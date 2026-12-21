import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hookRuntime = vi.hoisted(() => ({
  active: null as null | {
    useState?: typeof React.useState
    useRef?: typeof React.useRef
    useCallback?: typeof React.useCallback
    useEffect?: typeof React.useEffect
    useLayoutEffect?: typeof React.useLayoutEffect
  }
}))

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof React>()
  const wrap = <K extends keyof NonNullable<typeof hookRuntime.active>>(name: K) =>
    ((...args: unknown[]) => {
      const fn = hookRuntime.active?.[name] ?? react[name]
      return (fn as (...a: unknown[]) => unknown)(...args)
    }) as (typeof react)[K]
  const patched = {
    ...react,
    useState: wrap('useState'),
    useRef: wrap('useRef'),
    useCallback: wrap('useCallback'),
    useEffect: wrap('useEffect'),
    useLayoutEffect: wrap('useLayoutEffect')
  }
  return { ...patched, default: patched }
})

const useHermesChatImageMock = vi.fn()

vi.mock('@/hooks/useHermesChatImage', () => ({
  useHermesChatImage: (...args: unknown[]) => useHermesChatImageMock(...args)
}))

import { ChatMarkdownImage, HermesImages } from './markdownMedia'
import { ImageLightbox } from './ImageLightbox'
import { ResizableChatImage } from './ResizableChatImage'

function collectElements(node: React.ReactNode): React.ReactElement<Record<string, any>>[] {
  if (Array.isArray(node)) return node.flatMap(collectElements)
  if (!React.isValidElement<Record<string, any>>(node)) return []
  return [node, ...collectElements(node.props.children)]
}

describe('ChatMarkdownImage', () => {
  beforeEach(() => {
    hookRuntime.active = null
    useHermesChatImageMock.mockReset()
    useHermesChatImageMock.mockReturnValue({ src: undefined, failed: false, retry: vi.fn(), fail: vi.fn() })
  })

  afterEach(() => {
    hookRuntime.active = null
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('passes scope.messageId to useHermesChatImage for gateway file images', () => {
    renderToStaticMarkup(
      React.createElement(
        HermesImages.Provider,
        { value: { accountId: 'acc-1', sessionId: 'sess-1', messageId: 'msg-42' } },
        React.createElement(ChatMarkdownImage, {
          source: '/tmp/chart.png',
          alt: 'chart',
          gatewayFile: true
        })
      )
    )

    expect(useHermesChatImageMock).toHaveBeenCalledWith('acc-1', 'sess-1', '/tmp/chart.png', 'msg-42')
  })

  it('passes real filename and mimeType through ResizableChatImage and ImageLightbox to saveDataOrUrlToDisk', () => {
    const downloadUrl = vi.fn(async () => undefined)
    vi.stubGlobal('window', { electron: { muse: { downloadUrl } } })

    let stateCall = 0
    hookRuntime.active = {
      useState: ((init: unknown) => {
        const idx = stateCall++
        if (idx === 0) return [true, vi.fn()]
        return [typeof init === 'function' ? (init as () => unknown)() : init, vi.fn()]
      }) as unknown as typeof React.useState,
      useRef: ((init: unknown) => ({ current: init })) as typeof React.useRef,
      useCallback: ((cb: unknown) => cb) as typeof React.useCallback,
      useEffect: (() => {}) as typeof React.useEffect,
      useLayoutEffect: (() => {}) as typeof React.useLayoutEffect
    }

    const resizableTree = ResizableChatImage({
      src: 'https://cdn.example.com/plot.webp',
      alt: '图片',
      filename: 'plot.webp',
      mimeType: 'image/webp'
    })
    const lightboxEl = collectElements(resizableTree).find(el => el.type === ImageLightbox)
    expect(lightboxEl?.props.filename).toBe('plot.webp')
    expect(lightboxEl?.props.mimeType).toBe('image/webp')

    stateCall = 10
    const lightboxTree = ImageLightbox({
      src: 'https://cdn.example.com/plot.webp',
      alt: '图片',
      filename: 'plot.webp',
      mimeType: 'image/webp',
      onClose: vi.fn()
    })
    const saveBtn = collectElements(lightboxTree).find(el => el.props.children === '保存图片')
    expect(saveBtn).toBeDefined()
    saveBtn!.props.onClick()
    expect(downloadUrl).toHaveBeenCalledWith('https://cdn.example.com/plot.webp', 'plot.webp')
  })
})
