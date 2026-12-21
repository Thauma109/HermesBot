import { afterEach, expect, it, vi } from 'vitest'
import { isValidElement, type ReactElement } from 'react'
import { sidebarBotOrder } from '@/lib/selectors'
import type { Bot } from '@/types'
import { BotList } from './BotList'
import { InlineEdit } from '../ui/InlineEdit'

// Node-only component contract. Bind refs and advance layout effects/frames explicitly;
// neither these focus spies nor the synthetic document are a browser focus test.
const h = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0, layouts: [] as (() => void)[],
  store: {} as Record<string, unknown> }))
vi.mock('react', async original => ({ ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const slots = h.slots, i = h.cursor++
    if (!(i in slots)) slots[i] = initial
    return [slots[i], (v: unknown) => { slots[i] = v }]
  },
  useRef: (value: unknown) => h.slots[h.cursor++] ??= { current: value },
  useMemo: (f: () => unknown) => f(), useEffect: () => {},
  useLayoutEffect: (f: () => void | (() => void), deps: unknown[]) => {
    const slots = h.slots, i = h.cursor++, prev = slots[i] as Effect | undefined
    if (prev && deps.every((d, n) => Object.is(prev.deps[n], d))) return
    h.layouts.push(() => { prev?.cleanup?.(); slots[i] = { deps, cleanup: f() } })
  }
}))
type Effect = { deps: unknown[]; cleanup?: () => void }
vi.mock('@/store/botStore', () => ({ useBotStore: (select: (s: unknown) => unknown) => select(h.store) }))
vi.mock('@/lib/selectors', async original => ({
  ...await original<typeof import('@/lib/selectors')>(),
  isDefaultSidebarGroup: () => false,
  sidebarLeader: () => null
}))
vi.mock('@/lib/i18n', () => ({ useT: () => (s: string) => s }))
vi.mock('../ui/Menu', () => Object.fromEntries(['Menu', 'MenuContent', 'MenuItem', 'MenuSeparator', 'MenuTrigger'].map(k => [k, k])))
vi.mock('./BotListItem', () => ({ BotListItem: () => null }))
vi.mock('@/store/hermesSessionActivity', () => ({}))
vi.mock('@/store/hermesApprovalNotices', () => ({}))
vi.mock('@/store/hermesSubagentProgress', () => ({}))
vi.mock('@/store/prefsStore', () => ({}))
vi.mock('@/hooks/useHermesBotStatus', () => ({}))
vi.mock('@/components/chat/hermesChatPresentation', () => ({}))
vi.mock('../ui/ScrollFade', () => ({ ScrollFade: 'scroll' }))

// The tree is intentionally opaque except for public props, callbacks and refs.
type Element = ReactElement<Record<string, any>>
function find(tree: unknown, match: (el: Element) => boolean): Element | undefined {
  if (Array.isArray(tree)) {
    for (const child of tree) { const found = find(child, match); if (found) return found }
  } else if (isValidElement<Record<string, any>>(tree)) {
    return match(tree) ? tree : find(tree.props.children, match)
  }
}
function render<T>(slots: unknown[], fn: () => T) {
  h.slots = slots; h.cursor = 0
  return fn()
}
function fixture() {
  const groups = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]
  const rename = vi.fn((id, name) => { groups.find(g => g.id === id)!.name = name })
  h.store = { groups, bots: [], collapsedGroups: {}, renameGroup: rename }
  h.layouts = []
  const frames = new Map<number, () => void>(); let next = 0
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.set(++next, cb); return next })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  const doc = Object.assign(new EventTarget(), { body: {}, activeElement: {} as object, hasFocus: (): boolean => true })
  const button = () => ({ ownerDocument: doc, focus: vi.fn(), isConnected: true })
  const old = button(), fresh = button(), other = button()
  const listSlots: unknown[] = [], slots: unknown[] = [], editorSlots: unknown[] = []
  function header(id: string, state: unknown[], node: ReturnType<typeof button> | null) {
    const list = render(listSlots, () => BotList({ onConfigure: vi.fn() }))
    const head = find(list, n => n.props.group?.id === id)!
    const headComponent = typeof head.type === 'function' ? head.type : (head.type as unknown as { type: Function }).type
    const tree = render(state, () => headComponent(head.props))
    const trigger = find(tree, n => n.type === 'MenuTrigger')
    if (trigger?.props.ref) trigger.props.ref.current = node
    h.layouts.splice(0).forEach(run => run())
    return tree
  }
  const bSlots: unknown[] = []
  const b = header('b', bSlots, other)
  const editOther = () => {
    find(b, n => n.type === 'MenuItem')!.props.onSelect()
    const editor = find(header('b', bSlots, null), n => n.type === InlineEdit)!
    expect(editor.props.value).toBe('B')
    doc.activeElement = editor; doc.dispatchEvent(new Event('focusin'))
  }
  const before = header('a', slots, old)
  find(before, n => n.type === 'MenuItem')!.props.onSelect()
  const oldRef = find(before, n => n.type === 'MenuTrigger')!.props.ref
  if (oldRef) oldRef.current = null
  old.isConnected = false
  const edit = () => find(header('a', slots, null), n => n.type === InlineEdit)
  const child = edit()!
  const input = () => render(editorSlots, () => (child.type as Function)(child.props)).props
  input().onChange({ target: { value: '  New A  ' } })
  const field = input()
  doc.activeElement = field
  const key = (key: string, isComposing = false, keyCode = 13) => field.onKeyDown({
    key, keyCode, nativeEvent: { isComposing }, preventDefault() {}, stopPropagation() {}
  })
  const remount = () => {
    field.onBlur() // extra blur after key completion must not commit twice
    doc.activeElement = doc.body
    const view = header('a', slots, fresh)
    expect(find(view, n => n.type === 'MenuTrigger')?.props['aria-label']).toBe(`Section actions for ${groups[0].name}`)
  }
  const remove = () => {
    groups.splice(0, 1); fresh.isConnected = false
    slots.forEach(slot => (slot as Effect | undefined)?.cleanup?.())
    expect(find(render(listSlots, () => BotList({ onConfigure: vi.fn() })), n => n.props.group?.id === 'a')).toBeUndefined()
  }
  const flush = () => { for (const [id, cb] of frames) { frames.delete(id); cb() } }
  return { doc, old, fresh, other, frames, key, edit, editOther, remount, remove, flush, field, rename }
}
afterEach(() => vi.unstubAllGlobals())

it.each([false, true])('has no sidebar entry for an unlisted Bot (compact=%s)', compact => {
  const group = { id: 'a', name: 'Workspace' }
  const live: Bot = {
    id: 'live', name: 'Live', emoji: '', description: '', platformId: 'hermes',
    groupId: group.id, accountIds: ['one'], activeAccountId: 'one', memory: [], notes: '', createdAt: 0, unread: 0
  }
  const retained: Bot = {
    ...live, id: 'retained', name: 'Retained', activeAccountId: 'two', accountIds: ['two'], pinned: true, hermesProfileMissing: true
  }
  const workspace = { bots: [retained, live], groups: [group], collapsedGroups: {} }
  h.store = { ...workspace, accounts: {} }
  expect(sidebarBotOrder(workspace)).toEqual([live])

  const tree = render([], () => BotList({ compact, onConfigure: vi.fn() }))
  expect(find(tree, el => el.props.bot?.id === live.id)).toBeDefined()
  expect(find(tree, el => el.props.bot?.id === retained.id)).toBeUndefined()
  expect(find(tree, el => el.props.children === '网关未列出' || el.props.children === retained.name)).toBeUndefined()
})

it.each(['Enter', 'Escape'])('%s returns only to the new A trigger on the next frame', key => {
  const x = fixture(); x.key(key); x.remount()
  expect(x.rename.mock.calls).toEqual(key === 'Enter' ? [['a', 'New A']] : [])
  expect(x.frames.size).toBe(1); expect(x.fresh.focus).not.toHaveBeenCalled()
  x.flush(); expect(x.fresh.focus).toHaveBeenCalledTimes(1)
  expect(x.old.focus).not.toHaveBeenCalled(); expect(x.other.focus).not.toHaveBeenCalled()
})
it('blur saves once without requesting focus', () => {
  const x = fixture(); x.field.onBlur(); x.remount()
  expect(x.rename.mock.calls).toEqual([['a', 'New A']]); expect(x.frames.size).toBe(0); x.flush()
  expect(x.fresh.focus).not.toHaveBeenCalled()
})
it.each([[true, 13], [false, 229]] as const)('composition %s / keyCode %s does not finish', (composing, code) => {
  const x = fixture(); x.key('Enter', composing, code)
  expect(x.edit()).toBeDefined(); expect(x.rename).not.toHaveBeenCalled(); expect(x.frames.size).toBe(0)
  x.key('Enter'); x.remount(); expect(x.rename.mock.calls).toEqual([['a', 'New A']]); x.flush()
})
it.each(['delete A', 'edit B', 'focus B', 'focus then blur', 'click blank', 'switch window'])('does not reclaim focus after %s', action => {
  const x = fixture(); x.key('Escape'); x.remount()
  if (action === 'delete A') x.remove()
  if (action === 'edit B') x.editOther()
  if (action === 'focus B') x.doc.activeElement = x.other
  if (action === 'focus then blur') { x.doc.activeElement = x.other; x.doc.dispatchEvent(new Event('focusin')); x.doc.activeElement = x.doc.body }
  if (action === 'click blank') x.doc.dispatchEvent(new Event('pointerdown'))
  if (action === 'switch window') x.doc.hasFocus = () => false
  x.flush(); expect(x.fresh.focus).not.toHaveBeenCalled(); expect(x.other.focus).not.toHaveBeenCalled()
})
