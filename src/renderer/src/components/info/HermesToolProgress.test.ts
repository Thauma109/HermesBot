import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Bot } from '@/types'
import { HermesToolProgress } from './HermesToolProgress'

// Node-only shallow renders: preserve each component's state/refs between clicks.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], at: 0 }))
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useState(initial: unknown) {
    const i = hooks.at++
    if (!(i in hooks.slots)) hooks.slots[i] = initial
    return [hooks.slots[i], (value: unknown) => { hooks.slots[i] = value }]
  },
  useRef(initial: unknown) { return hooks.slots[hooks.at++] ??= { current: initial } },
  useMemo: (get: () => unknown) => get(), useCallback: (fn: unknown) => fn,
  useEffect: () => {}, useLayoutEffect: () => {}
}))
vi.mock('@/store/botStore', () => ({ useBotStore: (select: (state: unknown) => unknown) => select({
  typing: {}, messages: { fixture: [{ id: 'turn', createdAt: 1, role: 'assistant', tools: [
    { id: 'tool', name: 'fixture', status: 'completed', summary: 'synthetic preview' }
  ] }] }
}) }))
vi.mock('@/lib/bridge', () => ({ getBridge: () => { throw new Error('unexpected bridge access') } }))

type Props = { children?: ReactNode; 'aria-haspopup'?: string; 'aria-label'?: string; role?: string; onClick?: (event: object) => unknown }
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(nodes)
  return isValidElement<Props>(node) ? [node, ...nodes(node.props.children)] : []
}
function openPreview() {
  const listState: unknown[] = [], detailState: unknown[] = []
  const list = () => {
    hooks.slots = listState; hooks.at = 0
    return nodes(HermesToolProgress({ bot: { id: 'fixture' } as Bot }))
  }
  list().find(n => n.props['aria-haspopup'] === 'dialog')!.props.onClick!({ currentTarget: {} })
  const dialog = list().find(n => typeof n.type === 'function' && 'row' in n.props)!
  return () => {
    hooks.slots = detailState; hooks.at = 0
    const elements = nodes((dialog.type as (props: Props) => ReactNode)(dialog.props))
    const button = elements.find(n => n.props['aria-label'] === '复制预览')!
    return { click: () => button.props.onClick!({}), text: (button.props.children as ReactNode[]).at(-1),
      alert: elements.find(n => n.props.role === 'alert')?.props.children,
      output: elements.find(n => typeof n.type === 'function' && 'searchable' in n.props)! }
  }
}
function clipboard() {
  const write = vi.fn<(text: string) => Promise<void>>()
  vi.stubGlobal('navigator', { clipboard: { writeText: write } })
  return write
}
function deferred() {
  let resolve!: () => void, reject!: (e: Error) => void
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}
afterEach(() => vi.unstubAllGlobals())

it('does not keep the previous success when a copy fails and supports a successful retry', async () => {
  const retry = deferred()
  const write = clipboard().mockResolvedValueOnce().mockReturnValueOnce(retry.promise).mockResolvedValueOnce()
  const view = openPreview()
  await view().click()
  expect(view()).toMatchObject({ text: '已复制', alert: undefined })
  const pending = view().click()
  expect(view()).toMatchObject({ text: '复制', alert: undefined })
  retry.reject(new Error('fixture denial'))
  await pending
  expect(view()).toMatchObject({ text: '复制', alert: '无法复制到剪贴板' })
  await view().click()
  expect(view()).toMatchObject({ text: '已复制', alert: undefined })
  expect(write.mock.calls).toEqual(Array(3).fill(['synthetic preview']))
})

it.each([true, false])('only shows the latest attempt even when an older result arrives last (latest succeeds: %s)', async latestSucceeds => {
  const first = deferred(), latest = deferred()
  clipboard().mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise)
  const view = openPreview(), olderClick = view().click(), latestClick = view().click()
  if (latestSucceeds) latest.resolve(); else latest.reject(new Error('new denial'))
  await latestClick
  const expected = latestSucceeds ? { text: '已复制', alert: undefined } : { text: '复制', alert: '无法复制到剪贴板' }
  expect(view()).toMatchObject(expected)
  if (latestSucceeds) first.reject(new Error('old denial')); else first.resolve()
  await olderClick
  expect(view()).toMatchObject(expected)
})

it.each([
  [false, false, 13, '2/3', 1], [true, false, 13, '3/3', 1],
  [false, true, 13, '1/3', 0], [true, true, 13, '1/3', 0],
  [false, true, 229, '1/3', 0], [true, true, 229, '1/3', 0],
  [false, false, 229, '1/3', 0], [true, false, 229, '1/3', 0]
] as const)('search Enter: shift=%s composing=%s keyCode=%i → hit %s and %i preventDefault', (shiftKey, isComposing, keyCode, hit, prevented) => {
  const { output } = openPreview()()
  const slots: unknown[] = []
  const render = () => {
    hooks.slots = slots; hooks.at = 0
    const elements = nodes((output.type as (props: Props) => ReactNode)(output.props))
    const input = elements.find(n => n.type === 'input')!.props as React.JSX.IntrinsicElements['input']
    return { input, status: elements.find(n => n.props.role === 'status')?.props.children }
  }
  render().input.onChange!({ target: { value: 'e' } } as React.ChangeEvent<HTMLInputElement>)
  expect((render().status as ReactNode[]).join('')).toBe('1/3')
  const preventDefault = vi.fn()
  render().input.onKeyDown!({ key: 'Enter', shiftKey, nativeEvent: { isComposing, keyCode }, preventDefault } as unknown as React.KeyboardEvent<HTMLInputElement>)
  expect([(render().status as ReactNode[]).join(''), preventDefault.mock.calls.length]).toEqual([hit, prevented])
})
