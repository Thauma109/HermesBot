import * as React from 'react'
import { describe, expect, it, vi } from 'vitest'

type Props = Record<string, any>
let runningFixture: ReturnType<typeof fixture>

function fixture<T>(render: () => T) {
  let cursor = 0
  const slots: any[] = []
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
    effect() {},
    render() {
      cursor = 0
      runningFixture = result
      return render()
    }
  }
  return result
}

vi.mock('react', async (orig) => ({
  ...await orig<typeof React>(),
  useState: (value: unknown) => runningFixture.state(value),
  useRef: (value: unknown) => runningFixture.ref(value),
  useEffect: () => runningFixture.effect()
}))

import { InlineEdit } from './InlineEdit'

describe('R5-UI-P2-5: InlineEdit Escape calls preventDefault + stopPropagation', () => {
  it('calls both preventDefault and stopPropagation on Escape so window Escape listeners do not abort active group discussions', () => {
    const onCommit = vi.fn()
    const onDone = vi.fn()
    const ui = fixture(() => InlineEdit({ value: '原名称', onCommit, onDone, label: '重命名' }))
    const input = ui.render() as React.ReactElement<Props>

    let defaultPrevented = false
    const preventDefault = vi.fn(() => { defaultPrevented = true })
    const stopPropagation = vi.fn()
    const windowAbortSpy = vi.fn()

    // Simulate InlineEdit onKeyDown followed by window's keydown listener (like GroupChatArea's Escape-to-stop)
    input.props.onKeyDown({
      key: 'Escape',
      keyCode: 27,
      nativeEvent: { isComposing: false },
      preventDefault,
      stopPropagation
    })
    if (!defaultPrevented) {
      windowAbortSpy()
    }

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(stopPropagation).toHaveBeenCalledTimes(1)
    expect(onCommit).not.toHaveBeenCalled()
    expect(onDone).toHaveBeenCalledWith(true)
    expect(windowAbortSpy).not.toHaveBeenCalled()
  })

  it('ignores Escape during IME composition', () => {
    const onCommit = vi.fn()
    const onDone = vi.fn()
    const ui = fixture(() => InlineEdit({ value: '原名称', onCommit, onDone, label: '重命名' }))
    const input = ui.render() as React.ReactElement<Props>

    const preventDefault = vi.fn()
    const stopPropagation = vi.fn()
    input.props.onKeyDown({
      key: 'Escape',
      keyCode: 229,
      nativeEvent: { isComposing: true },
      preventDefault,
      stopPropagation
    })

    expect(preventDefault).not.toHaveBeenCalled()
    expect(stopPropagation).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
  })
})
