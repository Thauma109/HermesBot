import { createElement, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { Dialog } from './Dialog'
import { MenuContent } from './Menu'

type Close = (event: Event) => void

function closeHandler(tree: ReactNode): Close | undefined {
  if (Array.isArray(tree)) return tree.map(closeHandler).find(Boolean)
  if (!isValidElement<{ children?: ReactNode; onCloseAutoFocus?: Close }>(tree)) return
  return tree.props.onCloseAutoFocus ?? closeHandler(tree.props.children)
}

afterEach(() => vi.unstubAllGlobals())

it.each(['menu', 'dialog'])('a closing %s preserves a new composer focus and normally restores its trigger', kind => {
  const body = {}
  const doc = { body, activeElement: body }
  vi.stubGlobal('document', doc)
  const restore = vi.fn()
  let close!: Close
  function Driver() {
    const tree = kind === 'menu' ? MenuContent({ onCloseAutoFocus: restore }) : Dialog({
      open: true, title: 'test', children: null, onOpenChange: vi.fn(), onCloseAutoFocus: restore
    })
    close = closeHandler(tree)!
    return null
  }
  renderToStaticMarkup(createElement(Driver))
  const dismiss = () => {
    const event = new Event('close', { cancelable: true })
    close(event)
    return event
  }
  doc.activeElement = { tagName: 'TEXTAREA' }
  expect(dismiss().defaultPrevented).toBe(true)
  expect(restore).not.toHaveBeenCalled()
  doc.activeElement = body
  expect(dismiss().defaultPrevented).toBe(false)
  expect(restore).toHaveBeenCalledOnce()
})
