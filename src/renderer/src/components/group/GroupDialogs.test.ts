import * as React from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { HermesGroupChat } from '@shared/ipc'

type Props = Record<string, any>
type Element = React.ReactElement<Props>
type Effect = { deps?: readonly unknown[]; cleanup?: () => void }
let runningFixture: ReturnType<typeof fixture>

function fixture<T>(render: () => T) {
  let cursor = 0
  const slots: any[] = []
  const effects: (() => void)[] = []
  const effectSlots = new Set<number>()
  const changed = (old: readonly unknown[] | undefined, deps?: readonly unknown[]) =>
    !old || !deps || deps.length !== old.length || deps.some((value, i) => !Object.is(value, old[i]))
  const result = {
    state(initial: any) {
      const i = cursor++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
      return [slots[i], (next: any) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }]
    },
    ref(initial: any) {
      const i = cursor++
      return slots[i] ??= { current: initial }
    },
    useMemoValue(factory: () => unknown, deps: readonly unknown[]) {
      const i = cursor++
      if (changed(slots[i]?.deps, deps)) slots[i] = { deps, value: factory() }
      return slots[i].value
    },
    effect(callback: () => void | (() => void), deps?: readonly unknown[]) {
      const i = cursor++
      effectSlots.add(i)
      const latest: Effect | undefined = slots[i]
      if (changed(latest?.deps, deps)) {
        effects.push(() => {
          latest?.cleanup?.()
          slots[i] = { deps, cleanup: callback() }
        })
      }
    },
    render() {
      cursor = 0
      runningFixture = result
      const element = render()
      effects.splice(0).forEach(run => run())
      return element
    },
    unmount() {
      for (const i of effectSlots) (slots[i] as Effect | undefined)?.cleanup?.()
    }
  }
  return result
}

vi.mock('react', async (orig) => ({
  ...await orig<typeof React>(),
  useState: (value: unknown) => runningFixture.state(value),
  useRef: (value: unknown) => runningFixture.ref(value),
  useMemo: (factory: () => unknown, deps: readonly unknown[]) => runningFixture.useMemoValue(factory, deps),
  useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps),
  useId: () => 'dialog-form-id'
}))

vi.mock('@/components/ui/Dialog', () => ({
  Dialog: ({ open, children, footer }: Props) =>
    open ? React.createElement('div', { role: 'dialog' }, children, footer) : null
}))

import { GroupMembersDialog } from './GroupDialogs'

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children)]
}

describe('R5-UI-P2-6: GroupMembersDialog retains unchecked seated local members in checklist', () => {
  it('keeps a seated local member visible after unchecking even when omitted from seatableProfiles or keyed only via target.profile', () => {
    const room: HermesGroupChat = {
      roomId: 'room-1',
      profile: 'default',
      name: '测试群',
      members: [
        {
          id: 'm-1',
          name: '本地成员 A',
          profile: 'legacy-profile',
          handle: 'legacy',
          target: { kind: 'local', profile: 'legacy-profile' }
        },
        {
          id: 'm-2',
          name: '目标成员 B',
          handle: 'target-only',
          target: { kind: 'local', profile: 'target-only-profile' }
        },
        {
          id: 'm-3',
          name: '可选成员 C',
          profile: 'seatable-c',
          handle: 'seatable-c',
          target: { kind: 'local', profile: 'seatable-c' }
        }
      ]
    }

    const ui = fixture(() =>
      GroupMembersDialog({
        open: true,
        onOpenChange: vi.fn(),
        room,
        group: 'gw-1',
        // Neither 'legacy-profile' nor 'target-only-profile' is in seatableProfiles
        seatableProfiles: ['seatable-c'],
        bots: [],
        onSubmit: vi.fn()
      })
    )

    const localListItems = (tree: React.ReactNode) => {
      const list = elements(tree).find(el => el.type === 'ul' && el.props['aria-label'] === '本地群聊成员列表')!
      return elements(list).filter(el => el.type === 'li')
    }
    const checkboxFor = (tree: React.ReactNode, profile: string) => {
      const li = localListItems(tree).find(el => el.key === profile)
      if (!li) return undefined
      return elements(li).find(el => el.type === 'input' && el.props.type === 'checkbox')
    }

    let tree = ui.render()
    expect(localListItems(tree).map(li => li.key)).toEqual([
      'seatable-c',
      'legacy-profile',
      'target-only-profile'
    ])
    expect(checkboxFor(tree, 'legacy-profile')?.props.checked).toBe(true)
    expect(checkboxFor(tree, 'target-only-profile')?.props.checked).toBe(true)

    // Uncheck legacy-profile -> row MUST NOT vanish
    checkboxFor(tree, 'legacy-profile')!.props.onChange()
    tree = ui.render()
    expect(localListItems(tree).map(li => li.key)).toContain('legacy-profile')
    expect(checkboxFor(tree, 'legacy-profile')?.props.checked).toBe(false)

    // Uncheck target-only-profile -> row MUST NOT vanish either
    checkboxFor(tree, 'target-only-profile')!.props.onChange()
    tree = ui.render()
    expect(localListItems(tree).map(li => li.key)).toContain('target-only-profile')
    expect(checkboxFor(tree, 'target-only-profile')?.props.checked).toBe(false)

    // Re-checking restores the original seated draft cleanly
    checkboxFor(tree, 'legacy-profile')!.props.onChange()
    tree = ui.render()
    expect(checkboxFor(tree, 'legacy-profile')?.props.checked).toBe(true)

    ui.unmount()
  })
})
