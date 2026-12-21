import * as React from 'react'
import type * as ReactDOM from 'react-dom'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import type { Bot } from '@/types'
import { Composer } from './Composer'
import { DocumentPreviewBody } from './NativeDocumentDialog'
import { attachmentDraftFor, composerScope, saveComposerDraft } from './composerDrafts'

// Node-only fixture (same harness as composerAttachmentLimit.test.ts): SSR
// never runs effects, so useEffect is captured onto a stash and the window
// file-drop effect is invoked explicitly against a fake window.
vi.mock('react', async original => ({ ...await original<typeof React>(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useEffect: (fn: () => unknown) => {
    const stash = globalThis as { __composerDropEffects?: Array<() => unknown> }
    ;(stash.__composerDropEffects ??= []).push(fn)
  }
}))
vi.mock('@/store/botStore', () => ({ useBotStore: (select: (s: unknown) => unknown) => select({ replyingTo: {}, stopping: {}, creatingHermesSessions: {} }) }))
vi.mock('react-dom', async original => ({ ...await original<typeof ReactDOM>(),
  // Record the portal container (asserted to be document.body) and render
  // the children inline, which is all the SSR harness can observe.
  createPortal: (children: React.ReactNode, container: unknown) => {
    const stash = globalThis as { __composerPortalContainer?: unknown }
    stash.__composerPortalContainer = container
    return children
  }
}))

type Props = Record<string, any>
function elements(node: React.ReactNode): React.ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children)]
}
const bot = { id: 'fake', activeAccountId: 'account', activeSessionId: 'new' } as Bot
const scope = composerScope(bot)
const file = () => new File(['x'], 'fixture.txt', { type: 'text/plain' })
const dragEvent = (files: File[] = [], types = ['Files'], target?: unknown) => ({
  preventDefault: vi.fn(), stopPropagation: vi.fn(), dataTransfer: { types, files, dropEffect: '' }, target
})
function fakeNode() {
  const ls = new Map<string, Set<(e: unknown) => void>>()
  return {
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      const set = ls.get(type) ?? new Set(); set.add(fn); ls.set(type, set)
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => { ls.get(type)?.delete(fn) },
    dispatch: (type: string, event: unknown) => { ls.get(type)?.forEach(fn => fn(event)) },
    listenerCount: (type: string) => ls.get(type)?.size ?? 0
  }
}
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  observed: unknown[] = []
  disconnected = false
  callback: () => void
  constructor(callback: () => void) { this.callback = callback; FakeResizeObserver.instances.push(this) }
  observe(target: unknown) { this.observed.push(target) }
  disconnect() { this.disconnected = true }
  trigger() { this.callback() }
}
function fakeRegion(rect: { top: number; left: number; width: number; height: number }) {
  return { rect, getBoundingClientRect: () => ({ ...rect }) }
}
function fakePreview(pointerEvents: string) {
  return { style: { pointerEvents } }
}
class FakeMutationObserver {
  static instances: FakeMutationObserver[] = []
  observed: Array<{ target: unknown; options: unknown }> = []
  disconnected = false
  callback: () => void
  constructor(callback: () => void) { this.callback = callback; FakeMutationObserver.instances.push(this) }
  observe(target: unknown, options: unknown) { this.observed.push({ target, options }) }
  disconnect() { this.disconnected = true }
  trigger() { this.callback() }
}

afterEach(() => {
  attachmentDraftFor(scope).clear()
  saveComposerDraft(scope, '')
  vi.unstubAllGlobals()
})

interface Ctx {
  tree: React.ReactElement<Props>[]
  overlay: () => React.ReactElement<Props> | undefined
  dispatch: (type: string, event: unknown) => void
  portalContainer: () => unknown
  body: unknown
  observers: FakeResizeObserver[]
  mutations: FakeMutationObserver[]
}

// Runs Composer once through renderToStaticMarkup; each step runs during a
// render pass and (except the last) refreshes so the next step sees the
// state the dispatched window event produced.
function runSteps(steps: Array<(ctx: Ctx) => void>, opts?: { region?: unknown; previews?: Array<{ style: { pointerEvents: string } }> }) {
  const listeners = new Map<string, Set<(e: unknown) => void>>()
  FakeResizeObserver.instances = []
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  FakeMutationObserver.instances = []
  vi.stubGlobal('MutationObserver', FakeMutationObserver)
  vi.stubGlobal('window', {
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      const set = listeners.get(type) ?? new Set(); set.add(fn); listeners.set(type, set)
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => { listeners.get(type)?.delete(fn) }
  })
  const body = { marker: 'fake-body' }
  vi.stubGlobal('document', {
    body,
    querySelector: (sel: string) => (sel === '[data-chat-drop-region]' ? (opts?.region ?? null) : null),
    querySelectorAll: (sel: string) => (sel === '[data-file-drop-preview-iframe]' ? (opts?.previews ?? []) : [])
  })
  const portalStash = globalThis as { __composerPortalContainer?: unknown }
  portalStash.__composerPortalContainer = undefined
  const stash = globalThis as { __composerDropEffects?: Array<() => unknown> }
  stash.__composerDropEffects = []
  let registered = false
  let cleanup: (() => void) | undefined
  const dispatch = (type: string, event: unknown) => {
    if (!registered) {
      registered = true
      const effect = stash.__composerDropEffects?.find(fn => fn.toString().includes('dragenter'))
      expect(effect, 'window drag effect').toBeDefined()
      cleanup = effect!() as (() => void) | undefined
    }
    listeners.get(type)?.forEach(fn => fn(event))
  }
  let step = 0
  function Driver() {
    vi.stubGlobal('React', React)
    const [, refresh] = React.useReducer(n => n + 1, 0)
    const tree = elements(Composer({ bot, account: undefined, onSend: vi.fn(), onConnect: vi.fn() }))
    const ctx: Ctx = {
      tree,
      overlay: () => tree.find(el => el.props['data-file-drop-overlay'] !== undefined),
      dispatch,
      portalContainer: () => portalStash.__composerPortalContainer,
      body,
      observers: FakeResizeObserver.instances,
      mutations: FakeMutationObserver.instances,
    }
    const current = steps[step++]
    current?.(ctx)
    if (step < steps.length) refresh()
    return null
  }
  renderToStaticMarkup(React.createElement(Driver))
  expect(step).toBe(steps.length)
  return { cleanup: () => cleanup?.(), listenerCount: (type: string) => listeners.get(type)?.size ?? 0 }
}

it('shows the chat-region overlay (full-window fallback without a region element) on window dragenter, keeps it until the depth counter drains, and a window drop adds exactly once', async () => {
  const a = fakeNode()
  const b = fakeNode()
  const dragover = dragEvent([], ['Files'], a)
  const dropped = file()
  const { cleanup, listenerCount } = runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], a)) },
    ctx => {
      const overlay = ctx.overlay()
      expect(overlay?.props.role).toBe('status')
      expect(overlay?.props.className).toContain('pointer-events-auto'); expect(overlay?.props.className).not.toContain('pointer-events-none'); expect(overlay?.props.className).toContain('z-[60]'); expect(ctx.portalContainer()).toBe(ctx.body)
      expect(overlay?.props.className).toContain('fixed')
      expect(overlay?.props.className).not.toContain('inset-0')
      expect(overlay?.props.style).toEqual({ top: 0, left: 0, right: 0, bottom: 0 })
      expect(overlay?.props.style).not.toHaveProperty('width')
      expect(overlay?.props.style).not.toHaveProperty('height')
      ctx.dispatch('dragenter', dragEvent([], ['Files'], b))
      a.dispatch('dragleave', dragEvent([], ['Files'], a))
    },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      b.dispatch('dragleave', dragEvent([], ['Files'], b))
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      ctx.dispatch('dragenter', dragEvent([], ['Files'], a))
      ctx.dispatch('dragover', dragover)
    },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      expect(dragover.preventDefault).toHaveBeenCalledOnce()
      expect(dragover.dataTransfer.dropEffect).toBe('copy')
      // No shell-level handlers remain: the window listener is the only path.
      expect(ctx.tree.some(el => el.props.onDrop !== undefined)).toBe(false)
      expect(ctx.tree.some(el => el.props.onDragOver !== undefined)).toBe(false)
      expect(ctx.tree.some(el => el.props.onDragLeave !== undefined)).toBe(false)
      ctx.dispatch('drop', dragEvent([dropped], ['Files'], a))
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      expect(attachmentDraftFor(scope).snapshot()).toHaveLength(1)
    }
  ])
  await vi.waitFor(() => expect(attachmentDraftFor(scope).forSend()).toMatchObject([{ name: 'fixture.txt', dataBase64: 'eA==' }]))
  expect(attachmentDraftFor(scope).snapshot()).toHaveLength(1)
  cleanup()
  expect(listenerCount('drop')).toBe(0)
  expect(listenerCount('dragenter')).toBe(0)
})

it('ignores non-file drags: no overlay and no attachment', () => {
  const plainDrop = dragEvent([file()], ['text/plain'])
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['text/plain'])) },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      ctx.dispatch('dragover', dragEvent([], ['text/plain']))
      ctx.dispatch('drop', plainDrop)
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      expect(plainDrop.preventDefault).not.toHaveBeenCalled()
      expect(attachmentDraftFor(scope).snapshot()).toHaveLength(0)
    }
  ])
})

it('hides the overlay on dragend and adds nothing', () => {
  const node = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], node)) },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      ctx.dispatch('dragend', dragEvent())
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      expect(attachmentDraftFor(scope).snapshot()).toHaveLength(0)
    }
  ])
})

it('hides the overlay when dragleave is delivered directly to a tracked node removed mid-drag', () => {
  const syncNode = fakeNode()
  const other = fakeNode()
  const { cleanup } = runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], syncNode)) },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      expect(syncNode.listenerCount('dragleave')).toBe(1)
      // Node unmounts/replaced mid-hover: Chromium sends dragleave to the
      // detached old target only; window never sees it.
      syncNode.dispatch('dragleave', dragEvent([], ['Files'], syncNode))
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      // A late duplicate window dragleave for that target must not leave
      // negative depth debt for the next drag.
      ctx.dispatch('dragleave', dragEvent([], ['Files'], syncNode))
      ctx.dispatch('dragenter', dragEvent([], ['Files'], other))
    },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      expect(syncNode.listenerCount('dragleave')).toBe(0)
      expect(other.listenerCount('dragleave')).toBe(1)
      ctx.dispatch('dragend', dragEvent([], ['Files'], other))
    },
    ctx => { expect(ctx.overlay()).toBeUndefined() }
  ])
  cleanup()
  expect(other.listenerCount('dragleave')).toBe(0)
})

it('overlay takes over as hit target over underlying content (e.g. preview iframe): symmetric counter until it leaves, drop there adds once', () => {
  const underlying = fakeNode()
  const overlayNode = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], underlying)) },
    ctx => {
      const overlay = ctx.overlay()
      expect(overlay?.props.className).toContain('pointer-events-auto')
      expect(overlay?.props.className).toContain('z-[60]')
      expect(ctx.portalContainer()).toBe(ctx.body)
      // Overlay appears on top (covering any preview iframe), hit target
      // moves to it: leave old node directly, then enter overlay.
      underlying.dispatch('dragleave', dragEvent([], ['Files'], underlying))
      ctx.dispatch('dragenter', dragEvent([], ['Files'], overlayNode))
    },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      expect(underlying.listenerCount('dragleave')).toBe(0)
      expect(overlayNode.listenerCount('dragleave')).toBe(1)
      overlayNode.dispatch('dragleave', dragEvent([], ['Files'], overlayNode))
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      // Drop with the overlay region as target: routed via window handler.
      ctx.dispatch('dragenter', dragEvent([], ['Files'], overlayNode))
      ctx.dispatch('drop', dragEvent([file()], ['Files'], overlayNode))
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      expect(attachmentDraftFor(scope).snapshot()).toHaveLength(1)
    }
  ])
})

it('keeps the departed target tracked when the next target enters first (Chromium order: enter B, then unmounted A dragleave)', () => {
  const a = fakeNode()
  const b = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], a)) },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      // Chromium dispatches dragenter on new target B before dragleave on
      // old target A; depth is now 2 and A must still be tracked.
      ctx.dispatch('dragenter', dragEvent([], ['Files'], b))
    },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      expect(a.listenerCount('dragleave')).toBe(1)
      expect(b.listenerCount('dragleave')).toBe(1)
      // A unmounts; its dragleave is delivered to the detached node itself.
      a.dispatch('dragleave', dragEvent([], ['Files'], a))
    },
    ctx => {
      // Depth 2 -> 1: overlay must still be visible, A self-removed.
      expect(ctx.overlay()).toBeDefined()
      expect(a.listenerCount('dragleave')).toBe(0)
      expect(b.listenerCount('dragleave')).toBe(1)
      b.dispatch('dragleave', dragEvent([], ['Files'], b))
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      expect(b.listenerCount('dragleave')).toBe(0)
    }
  ])
})

it('activates from a preview-iframe first hit via the forwarded signal, dedupes repeats, and a drop on the overlay adds once', () => {
  // Real path: NativeDocumentDialog's iframe element receives
  // dragenter/dragover in the parent document (its child document is
  // unreachable: sandbox="" HTML / PDF viewer plugin) and forwards a
  // 'hermes-bot:preview-file-drag' CustomEvent carrying the iframe element.
  // Here that dispatch is simulated by calling the window listener with
  // the same event shape; the iframe element is a fake node.
  const iframeNode = fakeNode()
  const overlayNode = fakeNode()
  const previewSignal = () => ({ detail: { source: iframeNode } })
  runSteps([
    ctx => { ctx.dispatch('hermes-bot:preview-file-drag', previewSignal()) },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      expect(iframeNode.listenerCount('dragleave')).toBe(1)
      // Repeated dragover forwards must not inflate the depth.
      ctx.dispatch('hermes-bot:preview-file-drag', previewSignal())
      ctx.dispatch('hermes-bot:preview-file-drag', previewSignal())
      // Overlay now covers the iframe: hit target becomes the overlay.
      ctx.dispatch('dragenter', dragEvent([], ['Files'], overlayNode))
      iframeNode.dispatch('dragleave', dragEvent([], ['Files'], iframeNode))
    },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      expect(iframeNode.listenerCount('dragleave')).toBe(0)
      ctx.dispatch('drop', dragEvent([file()], ['Files'], overlayNode))
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      expect(attachmentDraftFor(scope).snapshot()).toHaveLength(1)
      expect(overlayNode.listenerCount('dragleave')).toBe(0)
    }
  ])
})

it('counts one target once across preview signal + native enter, draining by leaves only (iframe 1 -> overlay 2 -> iframe leave 1 -> overlay leave 0)', () => {
  const iframeNode = fakeNode()
  const overlayNode = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('hermes-bot:preview-file-drag', { detail: { source: iframeNode } }) },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      expect(iframeNode.listenerCount('dragleave')).toBe(1)
      // Native enter for the same iframe element must not double-count.
      ctx.dispatch('dragenter', dragEvent([], ['Files'], iframeNode))
      // Overlay takes over as hit target: second distinct target.
      ctx.dispatch('dragenter', dragEvent([], ['Files'], overlayNode))
    },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      // Iframe element leaves: depth 2 -> 1, overlay must not hide early.
      iframeNode.dispatch('dragleave', dragEvent([], ['Files'], iframeNode))
    },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      expect(iframeNode.listenerCount('dragleave')).toBe(0)
      overlayNode.dispatch('dragleave', dragEvent([], ['Files'], overlayNode))
    },
    ctx => {
      // Drained by leaves alone (no drop to mask a leak): hidden, no files.
      expect(ctx.overlay()).toBeUndefined()
      expect(overlayNode.listenerCount('dragleave')).toBe(0)
      expect(attachmentDraftFor(scope).snapshot()).toHaveLength(0)
    }
  ])
})

it('counts repeated enters on one ordinary target once: enter x2 -> one leave hides', () => {
  const node = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], node)) },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      ctx.dispatch('dragenter', dragEvent([], ['Files'], node))
    },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      expect(node.listenerCount('dragleave')).toBe(1)
      node.dispatch('dragleave', dragEvent([], ['Files'], node))
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      expect(attachmentDraftFor(scope).snapshot()).toHaveLength(0)
    }
  ])
})

it('lands the drop on a registered target unmounted before release (direct node drop, never reaching window)', async () => {
  const node = fakeNode()
  const dropEvent = dragEvent([file()], ['Files'], node)
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], node)) },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      expect(node.listenerCount('drop')).toBe(1)
      // Node unmounts before release: Chromium delivers drop to the cached
      // detached target only; the window handler never sees this event.
      node.dispatch('drop', dropEvent)
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      expect(dropEvent.preventDefault).toHaveBeenCalled()
      expect(dropEvent.stopPropagation).toHaveBeenCalledOnce()
      expect(node.listenerCount('drop')).toBe(0)
      expect(node.listenerCount('dragleave')).toBe(0)
      expect(attachmentDraftFor(scope).snapshot()).toHaveLength(1)
    }
  ])
  await vi.waitFor(() => expect(attachmentDraftFor(scope).forSend()).toMatchObject([{ name: 'fixture.txt' }]))
  expect(attachmentDraftFor(scope).snapshot()).toHaveLength(1)
})

it('adds exactly once when a still-mounted target receives the drop (direct handler + window bubble of the same event)', async () => {
  const node = fakeNode()
  const dropEvent = dragEvent([file()], ['Files'], node)
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], node)) },
    ctx => {
      expect(ctx.overlay()).toBeDefined()
      node.dispatch('drop', dropEvent)
      // Simulate the same event still reaching window (fake dispatch
      // bypasses real stopPropagation): identity guard must dedupe.
      ctx.dispatch('drop', dropEvent)
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      expect(dropEvent.stopPropagation).toHaveBeenCalledOnce()
      expect(node.listenerCount('drop')).toBe(0)
      expect(attachmentDraftFor(scope).snapshot()).toHaveLength(1)
    }
  ])
  await vi.waitFor(() => expect(attachmentDraftFor(scope).forSend()).toMatchObject([{ name: 'fixture.txt' }]))
  expect(attachmentDraftFor(scope).snapshot()).toHaveLength(1)
})

it('positions the overlay on the chat-column rect (not the window); a drop outside it still lands exactly once via window', () => {
  const rect = { top: 10, left: 300, width: 640, height: 800 }
  const region = fakeRegion(rect)
  const outside = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], outside)) },
    ctx => {
      const overlay = ctx.overlay()
      expect(overlay?.props.style).toEqual({ top: 10, left: 300, width: 640, height: 800 })
      expect(overlay?.props.className).not.toContain('inset-0')
      expect(overlay?.props.className).not.toContain('bg-black')
      const inner = ctx.tree.find(el => typeof el.props.className === 'string' && el.props.className.includes('rounded-[20px]'))
      expect(inner?.props.className).toContain('inset-3')
      expect(inner?.props.className).toContain('border-2')
      expect(inner?.props.className).toContain('border-dashed')
      expect(inner?.props.className).toContain('border-accent-600/80')
      expect(inner?.props.className).toContain('bg-main/70')
      expect(ctx.tree.some(el => typeof el.props.className === 'string' && el.props.className.includes('bg-accent-600/[0.06]'))).toBe(true)
      const icon = ctx.tree.find(el => typeof el.props.className === 'string' && el.props.className.includes('rounded-2xl') && el.props.className.includes('bg-accent-600') && el.props.className.includes('text-white'))
      expect(icon).toBeDefined()
      const text = JSON.stringify(ctx.tree.map(el => el.props.children))
      expect(text).toMatch(/Release to add attachments|松开以添加附件/)
      expect(text).toMatch(/Added to the current conversation draft|加入当前会话草稿/)
      // Drop outside the overlay rect (sidebar/right pane): no overlay
      // hit-target involved, the window handler still lands it once.
      ctx.dispatch('drop', dragEvent([file()], ['Files'], outside))
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      expect(attachmentDraftFor(scope).snapshot()).toHaveLength(1)
    }
  ], { region })
})

it('updates the overlay rect when the chat column resizes mid-drag (ResizeObserver), and disconnects on end', () => {
  const rect = { top: 10, left: 300, width: 640, height: 800 }
  const region = fakeRegion(rect)
  const inside = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], inside)) },
    ctx => {
      expect(ctx.overlay()?.props.style).toEqual({ top: 10, left: 300, width: 640, height: 800 })
      expect(ctx.observers).toHaveLength(1)
      expect(ctx.observers[0].observed).toEqual([region])
      rect.top = 20; rect.left = 360; rect.width = 580; rect.height = 700
      ctx.observers[0].trigger()
    },
    ctx => {
      expect(ctx.overlay()?.props.style).toEqual({ top: 20, left: 360, width: 580, height: 700 })
      ctx.dispatch('dragend', dragEvent())
    },
    ctx => {
      expect(ctx.overlay()).toBeUndefined()
      expect(ctx.observers[0].disconnected).toBe(true)
    }
  ], { region })
})

it('falls back to the full-window rect without throwing when the region element has no usable rect', () => {
  const inside = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], inside)) },
    ctx => {
      const style = ctx.overlay()?.props.style
      expect(style).toEqual({ top: 0, left: 0, right: 0, bottom: 0 })
      expect(style).not.toHaveProperty('width')
      expect(style).not.toHaveProperty('height')
      ctx.dispatch('dragend', dragEvent())
    },
    ctx => { expect(ctx.overlay()).toBeUndefined() }
  ], { region: {} })
})

it('excludes preview iframes from hit-testing while a file drag is active and restores their original inline pointerEvents on drop and dragend', () => {
  const p1 = fakePreview('crosshair')
  const p2 = fakePreview('')
  const inside = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], inside)) },
    ctx => {
      expect(p1.style.pointerEvents).toBe('none')
      expect(p2.style.pointerEvents).toBe('none')
      // Parent document now receives the drop that a preview iframe
      // child document would otherwise swallow.
      ctx.dispatch('drop', dragEvent([file()], ['Files'], inside))
    },
    ctx => {
      expect(p1.style.pointerEvents).toBe('crosshair')
      expect(p2.style.pointerEvents).toBe('')
      expect(attachmentDraftFor(scope).snapshot()).toHaveLength(1)
      ctx.dispatch('dragenter', dragEvent([], ['Files'], inside))
    },
    ctx => {
      expect(p1.style.pointerEvents).toBe('none')
      ctx.dispatch('dragend', dragEvent())
    },
    () => {
      expect(p1.style.pointerEvents).toBe('crosshair')
      expect(p2.style.pointerEvents).toBe('')
    }
  ], { region: fakeRegion({ top: 0, left: 0, width: 400, height: 400 }), previews: [p1, p2] })
})

it('restores preview iframe pointerEvents on unmount (cleanup) while a drag is still active', () => {
  const p1 = fakePreview('auto')
  const inside = fakeNode()
  const { cleanup } = runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], inside)) },
    () => { expect(p1.style.pointerEvents).toBe('none') }
  ], { region: fakeRegion({ top: 0, left: 0, width: 400, height: 400 }), previews: [p1] })
  cleanup()
  expect(p1.style.pointerEvents).toBe('auto')
})

it('clips the overlay rect to the visible <main> intersection when the region sticks out of it', () => {
  const regionRect = { top: 10, left: 200, width: 800, height: 900 }
  const mainRect = { top: 0, left: 300, width: 600, height: 800 }
  const region = {
    getBoundingClientRect: () => ({ ...regionRect }),
    closest: (sel: string) => (sel === 'main' ? { getBoundingClientRect: () => ({ ...mainRect }) } : null)
  }
  const inside = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], inside)) },
    ctx => {
      expect(ctx.overlay()?.props.style).toEqual({ top: 10, left: 300, width: 600, height: 790 })
      ctx.dispatch('dragend', dragEvent())
    },
    ctx => { expect(ctx.overlay()).toBeUndefined() }
  ], { region })
})

it('falls back to the window inset (no cached width/height) when the region/main intersection is empty', () => {
  const region = {
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 100, height: 100 }),
    closest: (sel: string) => (sel === 'main' ? { getBoundingClientRect: () => ({ top: 0, left: 500, width: 100, height: 100 }) } : null)
  }
  const inside = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], inside)) },
    ctx => {
      const style = ctx.overlay()?.props.style
      expect(style).toEqual({ top: 0, left: 0, right: 0, bottom: 0 })
      expect(style).not.toHaveProperty('width')
      expect(style).not.toHaveProperty('height')
      ctx.dispatch('dragend', dragEvent())
    },
    ctx => { expect(ctx.overlay()).toBeUndefined() }
  ], { region })
})

it('suppresses a preview iframe mounted mid-drag via the MutationObserver scan and restores it on end', () => {
  const p1 = fakePreview('auto')
  const previews = [p1]
  const late = fakePreview('crosshair')
  const inside = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], inside)) },
    ctx => {
      expect(p1.style.pointerEvents).toBe('none')
      expect(ctx.mutations).toHaveLength(1)
      expect(ctx.mutations[0].observed).toEqual([{ target: ctx.body, options: { childList: true, subtree: true } }])
      // Mid-drag mount (placeholder -> iframe): in the real DOM the
      // MutationObserver callback re-runs suppressPreviewIframes(),
      // which re-scans querySelectorAll('[data-file-drop-preview-iframe]').
      // Harness equivalent: push into the same array that stub returns,
      // then invoke the observer callback via trigger() — same call path.
      previews.push(late)
      ctx.mutations[0].trigger()
    },
    ctx => {
      expect(late.style.pointerEvents).toBe('none')
      expect(p1.style.pointerEvents).toBe('none')
      ctx.dispatch('dragend', dragEvent())
    },
    ctx => {
      // Originals restored (late's own value recorded at suppression
      // time; p1 not re-recorded as 'none' by the rescan — Map guard).
      expect(p1.style.pointerEvents).toBe('auto')
      expect(late.style.pointerEvents).toBe('crosshair')
      expect(ctx.mutations[0].disconnected).toBe(true)
    }
  ], { region: fakeRegion({ top: 0, left: 0, width: 400, height: 400 }), previews })
})

it('observes <main> with the same ResizeObserver and updates the clipped rect on a main-only resize', () => {
  const regionRect = { top: 10, left: 200, width: 800, height: 900 }
  const mainRect = { top: 0, left: 300, width: 600, height: 800 }
  const mainEl = { getBoundingClientRect: () => ({ ...mainRect }) }
  const region = {
    getBoundingClientRect: () => ({ ...regionRect }),
    closest: (sel: string) => (sel === 'main' ? mainEl : null)
  }
  const inside = fakeNode()
  runSteps([
    ctx => { ctx.dispatch('dragenter', dragEvent([], ['Files'], inside)) },
    ctx => {
      expect(ctx.overlay()?.props.style).toEqual({ top: 10, left: 300, width: 600, height: 790 })
      expect(ctx.observers[0].observed).toEqual([region, mainEl])
      // Only <main> changes; the shared ResizeObserver callback
      // re-runs the same intersection measure.
      mainRect.left = 400; mainRect.width = 500
      ctx.observers[0].trigger()
    },
    ctx => {
      expect(ctx.overlay()?.props.style).toEqual({ top: 10, left: 400, width: 500, height: 790 })
      ctx.dispatch('dragend', dragEvent())
    },
    ctx => { expect(ctx.overlay()).toBeUndefined() }
  ], { region })
})

it('renders both preview iframes with an accessible title alongside the drop-suppression marker', () => {
  const baseViewer = {
    targetKey: 'k-preview',
    loading: false,
    ready: true,
    error: undefined,
    content: '',
    rawBase64: undefined,
    mime: 'application/pdf',
    byteSize: 12,
    reload: async () => {},
    mode: 'rendered' as const,
    setMode: () => {},
    copied: false,
    copyFailed: false,
    copy: async () => {},
    cleanName: 'preview.pdf',
    isMarkdown: false,
    isHtml: false,
    isNotebook: false,
    notebookMarkdown: undefined,
    isCsv: false,
    delimitedTable: undefined,
    isSvg: false,
    svgDataUrl: undefined,
    isImage: false,
    isVideo: false,
    isAudio: false,
    isPdf: true,
    binaryBlobUrl: 'blob:preview-pdf',
    isUnsupportedBinary: false
  }
  const pdfTag = renderToStaticMarkup(React.createElement(DocumentPreviewBody, {
    target: { accountId: 'acc', title: 'preview.pdf' },
    variant: 'dialog',
    viewer: baseViewer
  })).match(/<iframe[^>]*>/)?.[0] ?? ''
  expect(pdfTag).toContain('title="preview.pdf"')
  expect(pdfTag).toContain('data-file-drop-preview-iframe=""')
  const htmlTag = renderToStaticMarkup(React.createElement(DocumentPreviewBody, {
    target: { accountId: 'acc', title: 'preview.html' },
    variant: 'dialog',
    viewer: {
      ...baseViewer,
      mime: 'text/html',
      content: '<h1>Hello</h1>',
      cleanName: 'preview.html',
      isHtml: true,
      isPdf: false,
      binaryBlobUrl: null
    }
  })).match(/<iframe[^>]*>/)?.[0] ?? ''
  expect(htmlTag).toContain('title="preview.html"')
  expect(htmlTag).toContain('data-file-drop-preview-iframe=""')
  expect(htmlTag).toContain('sandbox=""')
})
