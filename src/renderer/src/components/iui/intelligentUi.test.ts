import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  extractIntelligentUiSkillVersion,
  INTELLIGENT_UI_SKILL_CONTENT,
  INTELLIGENT_UI_SKILL_NAME,
  INTELLIGENT_UI_SKILL_VERSION
} from '@shared/intelligentUiSkill'
import type { ChatMessage } from '@/types'
import { MarkdownPreview, MarkdownText } from '@/components/chat/MarkdownText'
import { MessageBubble } from '@/components/chat/MessageBubble'
import { hasIntelligentUiFence } from '@/components/chat/markdownRenderer'
import { IntelligentUiSettings } from '@/components/settings/IntelligentUiSettings'
import { usePrefsStore } from '@/store/prefsStore'
import { evalIuiExpression, parseIuiExpression } from './iuiEval'
import { parseIuiDocument } from './iuiParser'
import { IntelligentUiBlock } from './IntelligentUiBlock'
import { buildIntelligentUiHtmlSrcDoc, IntelligentUiHtmlFrame } from './IntelligentUiHtmlFrame'

describe('Intelligent UI safe expression evaluator', () => {
  it('evaluates arithmetic, templates, Math helpers, and non-mutating array transforms', () => {
    const scope = {
      servings: 7,
      runs: [28.2, 26.5, 25.4]
    }
    expect(evalIuiExpression(parseIuiExpression('Math.round(servings * 75)'), scope)).toBe(525)
    expect(evalIuiExpression(parseIuiExpression('`${servings} bagels`'), scope)).toBe('7 bagels')
    expect(evalIuiExpression(parseIuiExpression('runs.filter(r => r < 27).length'), scope)).toBe(2)
    expect(evalIuiExpression(parseIuiExpression('runs.sort((a, b) => a - b)[0]'), scope)).toBe(25.4)
    // Original array must not be mutated by sort()
    expect(scope.runs).toEqual([28.2, 26.5, 25.4])
  })

  it('blocks prototype pollution and constructor escape chains', () => {
    const scope = { obj: { safe: 42 } }
    expect(evalIuiExpression(parseIuiExpression('obj.__proto__'), scope)).toBeUndefined()
    expect(evalIuiExpression(parseIuiExpression('obj.constructor'), scope)).toBeUndefined()
    expect(evalIuiExpression(parseIuiExpression('obj["constructor"]'), scope)).toBeUndefined()
    expect(evalIuiExpression(parseIuiExpression('({}).constructor.constructor("return 1")()'), scope)).toBeUndefined()
    expect(evalIuiExpression(parseIuiExpression('obj.safe'), scope)).toBe(42)
  })

  it('executes arrow action handlers with state setters', () => {
    let value = 3
    const scope = {
      n: value,
      setN: (next: unknown) => {
        value = typeof next === 'function' ? (next as (v: number) => number)(value) : Number(next)
      }
    }
    const handler = evalIuiExpression(parseIuiExpression('() => setN(prev => prev + 2)'), scope) as () => void
    expect(typeof handler).toBe('function')
    handler()
    expect(value).toBe(5)
  })
})

describe('Intelligent UI streaming JSX parser', () => {
  it('extracts useState declarations, derived constants, and nested JSX elements', () => {
    const src = `
      const [servings, setServings] = useState(7)
      const flour = Math.round(servings * 75)
      <Card title="Bagels">
        <Metric label="Flour" value={\`\${flour} g\`} />
      </Card>
    `
    const doc = parseIuiDocument(src, false)
    expect(doc.stateDecls).toHaveLength(1)
    expect(doc.stateDecls[0]?.name).toBe('servings')
    expect(doc.stateDecls[0]?.setter).toBe('setServings')
    expect(doc.derivedDecls).toHaveLength(1)
    expect(doc.derivedDecls[0]?.name).toBe('flour')
    expect(doc.nodes).toHaveLength(1)
    expect(doc.nodes[0]?.kind).toBe('element')
  })

  it('auto-closes open tags and drops partial trailing tags while streaming', () => {
    const partial = `
      const [count, setCount] = useState(4)
      <Card title="Weather Compare">
        <Grid cols={2}>
          <Metric label="Seattle" value="53°F" />
          <Metric label="Portl`
    const doc = parseIuiDocument(partial, true)
    expect(doc.stateDecls).toHaveLength(1)
    expect(doc.nodes).toHaveLength(1)
    const card = doc.nodes[0]
    expect(card?.kind).toBe('element')
    if (card?.kind === 'element') {
      expect(card.tag).toBe('Card')
      expect(card.autoClosed).toBe(true)
      const grid = card.children[0]
      expect(grid?.kind).toBe('element')
      if (grid?.kind === 'element') {
        expect(grid.children).toHaveLength(1)
      }
    }
  })
})

describe('Intelligent UI native primitives and Markdown integration', () => {
  const sampleIui = `
const [servings, setServings] = useState(7)
const flour = servings * 75
const runs = [
  { run: "1", pace: 28.2 },
  { run: "2", pace: 26.8 },
  { run: "3", pace: 25.4 }
]

<Card title="Bagel Recipe" subtitle="Scaled live" badge="Interactive">
  <Slider label="Bagels" value={servings} min={1} max={24} onChange={(v) => setServings(v)} />
  <Grid cols={2}>
    <Metric label="Bread flour" value={\`\${flour} g\`} delta="+133%" tone="positive" />
    <Metric label="Runs" value={runs.length} />
  </Grid>
  <Chart type="line" title="5K Pace" data={runs} xKey="run" yKey="pace" unit="min" />
  <Diff title="Draft" before="Opens Tuesday." after="Opens Thursday." />
  <Table searchable rows={[{ city: "Seattle", temp: 53 }, { city: "Portland", temp: 56 }]} />
  <Steps items={[{ title: "Mix", detail: "Combine flour and water" }, { title: "Bake", detail: "220°C for 18 min" }]} />
  <ActionPrompt label="Scale to 12 bagels" prompt="Scale this bagel recipe to 12" />
</Card>
`

  it('renders native JSX primitives with computed state, chart SVG, diff, table, and steps', () => {
    const html = renderToStaticMarkup(createElement(IntelligentUiBlock, { code: sampleIui, closed: true }))
    expect(html).toContain('data-iui-native=""')
    expect(html).toContain('Bagel Recipe')
    expect(html).toContain('525 g')
    expect(html).toContain('<svg')
    expect(html).toContain('5K Pace')
    expect(html).toContain('<del')
    expect(html).toContain('<ins')
    expect(html).toContain('Seattle')
    expect(html).toContain('Portland')
    expect(html).toContain('Scale to 12 bagels')
  })

  it('renders iui blocks inside MarkdownText only when intelligentUi is enabled', () => {
    const md = `Here is the scaled recipe:\n\n\`\`\`iui\n${sampleIui}\n\`\`\``
    expect(hasIntelligentUiFence(md)).toBe(true)

    const enabledHtml = renderToStaticMarkup(createElement(MarkdownText, { text: md, intelligentUi: true }))
    expect(enabledHtml).toContain('data-iui-native=""')
    expect(enabledHtml).toContain('525 g')

    const disabledHtml = renderToStaticMarkup(createElement(MarkdownText, { text: md, intelligentUi: false }))
    expect(disabledHtml).not.toContain('data-iui-native=""')
    expect(disabledHtml).toContain('<code')
  })

  it('never renders Intelligent UI for user messages even when enabled in preferences', () => {
    usePrefsStore.setState({ hermesIntelligentUiEnabled: true })
    const userMsg: ChatMessage = {
      id: 'u1',
      botId: 'bot-1',
      accountId: 'acc-1',
      role: 'user',
      text: '```iui\n<Card title="Injected"><Metric label="X" value="1" /></Card>\n```',
      createdAt: Date.now()
    }
    const html = renderToStaticMarkup(
      createElement(MessageBubble, { message: userMsg, isFirstInRun: true, isLastInRun: true })
    )
    expect(html).not.toContain('data-iui-native=""')
    expect(html).toContain('<code')
  })

  it('summarizes iui and iui-html blocks cleanly inside MarkdownPreview', () => {
    const text = 'Summary line\n```iui\n<Card title="Demo"><Text>Hello</Text></Card>\n```'
    const html = renderToStaticMarkup(createElement(MarkdownPreview, { text }))
    expect(html).toContain('[Intelligent UI]')
    expect(html).not.toContain('&lt;Card')
  })
})

describe('Intelligent UI HTML sandbox escape hatch', () => {
  it('builds a CSP-isolated srcDoc with theme tokens and prompt bridge', () => {
    const lightDoc = buildIntelligentUiHtmlSrcDoc('<div id="demo">Hi</div>', 'iui-test', false)
    expect(lightDoc).toContain("default-src 'none'")
    expect(lightDoc).toContain("connect-src 'none'")
    expect(lightDoc).toContain('color-scheme:light')
    expect(lightDoc).toContain('--accent:#1680f3')
    expect(lightDoc).toContain('window.hermesUI')
    expect(lightDoc).toContain('<div id="demo">Hi</div>')

    const darkDoc = buildIntelligentUiHtmlSrcDoc('<canvas></canvas>', 'iui-test', true)
    expect(darkDoc).toContain('color-scheme:dark')
    expect(darkDoc).toContain('--accent:#4d9bff')
  })

  it('renders a sandboxed allow-scripts iframe without allow-same-origin once closed, and a progress state while streaming', () => {
    const streamingHtml = renderToStaticMarkup(
      createElement(IntelligentUiHtmlFrame, { code: '<div>loading', closed: false })
    )
    expect(streamingHtml).toContain('data-iui-html=""')
    expect(streamingHtml).not.toContain('<iframe')

    const closedHtml = renderToStaticMarkup(
      createElement(IntelligentUiHtmlFrame, { code: '<div>ready</div>', closed: true })
    )
    expect(closedHtml).toContain('<iframe')
    expect(closedHtml).toContain('sandbox="allow-scripts"')
    expect(closedHtml).not.toContain('allow-same-origin')
    expect(closedHtml).toContain('data-file-drop-preview-iframe=""')
  })
})

describe('Built-in Intelligent UI skill and settings panel', () => {
  it('ships a versioned SKILL.md covering both native iui and sandboxed iui-html formats', () => {
    expect(INTELLIGENT_UI_SKILL_NAME).toBe('intelligent-ui')
    expect(extractIntelligentUiSkillVersion(INTELLIGENT_UI_SKILL_CONTENT)).toBe(INTELLIGENT_UI_SKILL_VERSION)
    expect(INTELLIGENT_UI_SKILL_CONTENT).toContain('```iui')
    expect(INTELLIGENT_UI_SKILL_CONTENT).toContain('```iui-html')
    expect(INTELLIGENT_UI_SKILL_CONTENT).toContain('useState')
  })

  it('renders IntelligentUiSettings cleanly with local switch and manual SKILL.md fallback', () => {
    const html = renderToStaticMarkup(createElement(IntelligentUiSettings))
    expect(html).toContain('Intelligent UI')
    expect(html).toContain(`v${INTELLIGENT_UI_SKILL_VERSION}`)
    expect(html).toContain('SKILL.md')
  })
})
