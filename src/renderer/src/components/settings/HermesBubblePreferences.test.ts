import * as React from 'react'
import { describe, expect, it, vi } from 'vitest'

type Props = Record<string, any>
type Element = React.ReactElement<Props>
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
    render() {
      cursor = 0
      runningFixture = result
      return render()
    }
  }
  return result
}

vi.mock('react', async (original) => ({
  ...await original<typeof React>(),
  useState: (value: unknown) => runningFixture.state(value)
}))

let selectedPalette: any = '#ABCDEF'
const setHermesBubblePalette = vi.fn()

vi.mock('@/store/botStore', () => ({
  useBotStore: (selector: (s: any) => any) => selector({ bots: [], selectedBotId: undefined })
}))

vi.mock('@/store/prefsStore', () => ({
  usePrefsStore: (selector: (s: any) => any) => selector({
    hermesBubblePalette: selectedPalette,
    setHermesBubblePalette
  })
}))

import { HermesBubblePreferences } from './HermesBubblePreferences'

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children)]
}

describe('HermesBubblePreferences color input normalization (R3-P2-5)', () => {
  it('passes lowercase hex to <input type="color"> even when selected or drafted color is uppercase', () => {
    selectedPalette = '#ABCDEF'
    const ui = fixture(() => HermesBubblePreferences())
    let tree = ui.render()
    let colorInput = elements(tree).find(el => el.type === 'input' && el.props.type === 'color')
    expect(colorInput?.props.value).toBe('#abcdef')

    const textInput = elements(tree).find(el => el.type === 'input' && el.props.id === 'hermes-bubble-custom')
    expect(textInput).toBeDefined()
    textInput!.props.onChange({ target: { value: ' #12AB34 ' } })
    tree = ui.render()

    colorInput = elements(tree).find(el => el.type === 'input' && el.props.type === 'color')
    expect(colorInput?.props.value).toBe('#12ab34')
  })
})
