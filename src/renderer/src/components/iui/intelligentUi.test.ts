import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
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
import { filterActiveDashboardAccounts, IntelligentUiSettings } from '@/components/settings/IntelligentUiSettings'
import { usePrefsStore } from '@/store/prefsStore'
import { evalIuiExpression, parseIuiExpression } from './iuiEval'
import { parseIuiDocument } from './iuiParser'
import { IntelligentUiBlock } from './IntelligentUiBlock'
import {
  buildIntelligentUiHtmlSrcDoc,
  createIuiProtocolHandshake,
  IntelligentUiHtmlFrame
} from './IntelligentUiHtmlFrame'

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
    expect(evalIuiExpression(parseIuiExpression('obj.__lookupGetter__'), scope)).toBeUndefined()
    expect(evalIuiExpression(parseIuiExpression('typeof obj.safe === "number" && Number.isFinite(obj.safe)'), scope)).toBe(true)
    expect(String(evalIuiExpression(parseIuiExpression('"x".repeat(999999)'), scope)).length).toBeLessThanOrEqual(200)
    expect(String(evalIuiExpression(parseIuiExpression('"x".padStart(999999, "0")'), scope)).length).toBeLessThanOrEqual(500)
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
    expect(html).not.toContain('Intelligent UI')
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

  it('tolerates LLM import/function wrappers and constants referenced by useState initializers', () => {
    const wrapped = [
      "import { useState } from 'react'",
      'export default function Pricing() {',
      '  const DEFAULT_MONTHS = 6',
      '  const [months, setMonths] = useState(DEFAULT_MONTHS)',
      '  const total = months * 10',
      '  return (',
      '    <Card title="Pricing">',
      '      <Metric label="Total" value={`$${total}`} />',
      '    </Card>',
      '  )',
      '}'
    ].join('\n')
    const html = renderToStaticMarkup(createElement(IntelligentUiBlock, { code: wrapped, closed: true }))
    expect(html).toContain('Pricing')
    expect(html).toContain('$60')
  })

  it('supports common component aliases, inline HTML formatting, TextInput, and Chart prefix', () => {
    const code = `
const [q, setQ] = useState("Pro")
<Card title="Aliases">
  <Row>
    <Tag tone="positive">New</Tag>
    <Stat label="MRR" value="$420" />
  </Row>
  <Alert title="Heads up">Check <strong>important</strong> <code>v1.1.0</code> notes.</Alert>
  <TextInput label="Plan" value={q} placeholder="Search..." onChange={(v) => setQ(v)} />
  <Chart type="bar" title="Cost" prefix="$" data={[{ plan: "A", cost: 10 }, { plan: "B", cost: 25 }]} series={["cost"]} />
</Card>
`
    const html = renderToStaticMarkup(createElement(IntelligentUiBlock, { code, closed: true }))
    expect(html).toContain('New')
    expect(html).toContain('$420')
    expect(html).toContain('<strong')
    expect(html).toContain('<code')
    expect(html).toContain('Search...')
    expect(html).toContain('$25')
  })

  it('diffs CJK text at character granularity instead of replacing whole sentences', () => {
    const html = renderToStaticMarkup(
      createElement(IntelligentUiBlock, {
        code: '<Diff title="中文修订" before="明天上午去上海出差。" after="明天下午去北京出差。" />',
        closed: true
      })
    )
    expect(html).toContain('<del')
    expect(html).toContain('上</del>')
    expect(html).toContain('下</ins>')
    expect(html).toContain('上海</del>')
    expect(html).toContain('北京</ins>')
    expect(html).toContain('<span>明天</span>')
  })

  it('renders Steps pills with fixed-height centered alignment and supports initial active without onChange', () => {
    const code = `
<Steps active={1} items={[
  { title: "额度预检", detail: "检查账户配额" },
  { title: "Oracle 选型", detail: "2 OCPU · 12 GB" },
  { title: "创建实例", detail: "完成开机" }
]} />
`
    const html = renderToStaticMarkup(createElement(IntelligentUiBlock, { code, closed: true }))
    expect(html).toContain('h-7')
    expect(html).toContain('leading-none')
    expect(html).toContain('2. Oracle 选型')
    expect(html).toContain('2 / 3')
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
    expect(darkDoc).toContain('id="hermes-iui-root"')

    const fullDoc = buildIntelligentUiHtmlSrcDoc(
      '<!doctype html><html><head><style>.box{color:var(--ink)}</style></head><body><div class="box">Unwrapped</div></body></html>',
      'iui-full',
      false
    )
    expect(fullDoc).toContain('.box{color:var(--ink)}')
    expect(fullDoc).toContain('<div class="box">Unwrapped</div>')
    expect((fullDoc.match(/<html\b/gi) ?? []).length).toBe(1)
    expect((fullDoc.match(/<body\b/gi) ?? []).length).toBe(1)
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

  it('prevents blank-iframe reload race by gating protocol render on exact ready contentWindow identity', () => {
    const handshake = createIuiProtocolHandshake()
    const win1 = { postMessage: vi.fn() }
    const win2 = { postMessage: vi.fn() }
    const payload = { type: 'hermes-iui:render', id: 'iui-1', bodyHtml: '<p>ok</p>' }

    // Initial mount before ready: must not post to an unready about:blank window.
    expect(handshake.postRenderIfReady(win1, '0\0<p>ok</p>', payload)).toBe(false)
    expect(win1.postMessage).not.toHaveBeenCalled()

    // Ready arrives -> posts exactly once; subsequent onLoad duplicate for same window+key is ignored.
    handshake.markReady(win1)
    expect(handshake.postRenderIfReady(win1, '0\0<p>ok</p>', payload)).toBe(true)
    expect(handshake.postRenderIfReady(win1, '0\0<p>ok</p>', payload)).toBe(false)
    expect(win1.postMessage).toHaveBeenCalledTimes(1)

    // Remount (e.g. clicking "Reset Sandbox"): even if effect fires before reset/ready with new window,
    // it must never post to unready win2 or poison the new renderKey.
    expect(handshake.isReadyFor(win2)).toBe(false)
    expect(handshake.postRenderIfReady(win2, '1\0<p>ok</p>', payload)).toBe(false)
    expect(win2.postMessage).not.toHaveBeenCalled()

    // Explicit reset + win2 sends hermes-iui:ready -> renders cleanly once on win2.
    handshake.reset()
    handshake.markReady(win2)
    expect(handshake.postRenderIfReady(win2, '1\0<p>ok</p>', payload)).toBe(true)
    expect(handshake.postRenderIfReady(win2, '1\0<p>ok</p>', payload)).toBe(false)
    expect(win2.postMessage).toHaveBeenCalledTimes(1)

    // If postMessage throws transiently, dedup key rolls back so the next attempt can succeed.
    const flakyWin = {
      postMessage: vi.fn()
        .mockImplementationOnce(() => { throw new Error('not attached yet') })
        .mockImplementationOnce(() => undefined)
    }
    handshake.reset()
    handshake.markReady(flakyWin)
    expect(handshake.postRenderIfReady(flakyWin, '2\0<p>ok</p>', payload)).toBe(false)
    expect(handshake.postRenderIfReady(flakyWin, '2\0<p>ok</p>', payload)).toBe(true)
    expect(flakyWin.postMessage).toHaveBeenCalledTimes(2)
  })
})

describe('Built-in Intelligent UI skill and settings panel', () => {
  it('ships a versioned SKILL.md covering both native iui and sandboxed iui-html formats', () => {
    expect(INTELLIGENT_UI_SKILL_NAME).toBe('intelligent-ui')
    expect(extractIntelligentUiSkillVersion(INTELLIGENT_UI_SKILL_CONTENT)).toBe(INTELLIGENT_UI_SKILL_VERSION)
    // Hermes Agent enforces SKILL_PROMPT_DESC_LIMIT = 60 on create/edit via /api/skills
    const descMatch = /^description:\s*(.+)$/m.exec(INTELLIGENT_UI_SKILL_CONTENT)
    expect(descMatch).toBeTruthy()
    const desc = descMatch![1].trim().replace(/^["']|["']$/g, '')
    expect(desc.length).toBeGreaterThan(0)
    expect(desc.length).toBeLessThanOrEqual(60)
    expect(INTELLIGENT_UI_SKILL_CONTENT).toContain('```iui')
    expect(INTELLIGENT_UI_SKILL_CONTENT).toContain('```iui-html')
    expect(INTELLIGENT_UI_SKILL_CONTENT).toContain('useState')
    expect(INTELLIGENT_UI_SKILL_CONTENT).toContain('render_ui')
  })

  it('renders IntelligentUiSettings cleanly with local switch and manual SKILL.md fallback', () => {
    const html = renderToStaticMarkup(createElement(IntelligentUiSettings))
    expect(html).toContain('Intelligent UI')
    expect(html).toContain(`v${INTELLIGENT_UI_SKILL_VERSION}`)
    expect(html).toContain('SKILL.md')
  })

  it('filters out deleted, missing-profile, and signed-out bots from gateway skill sync', () => {
    const rows = [
      { accountId: 'acc-live', authMode: 'dashboard' as const, signedIn: true, dashboardProfile: 'default', displayName: 'Hermes' },
      { accountId: 'acc-missing', authMode: 'dashboard' as const, signedIn: true, dashboardProfile: 'audit', displayName: 'Hermes' },
      { accountId: 'acc-deleted', authMode: 'dashboard' as const, signedIn: true, dashboardProfile: 'code', displayName: 'Hermes' },
      { accountId: 'acc-signedout', authMode: 'dashboard' as const, signedIn: true, dashboardProfile: 'ops', displayName: 'Hermes' },
      { accountId: 'acc-apikey', authMode: 'api-key' as const, signedIn: true, displayName: 'API' }
    ]
    const face = (profile: string) => ({ group: 'g1', profile, title: profile, shape: 'round' as const, color: 'ink' as const, animated: false })
    const baseBot = { emoji: '🤖', description: '', memory: [], notes: '', unread: 0, platformId: 'hermes' as const, groupId: 'g', createdAt: 1 }
    const bots = [
      { ...baseBot, id: 'b1', name: 'Alpha', activeAccountId: 'acc-live', accountIds: ['acc-live'], hermesFace: face('default') },
      { ...baseBot, id: 'b2', name: 'LegacyAudit', activeAccountId: 'acc-missing', accountIds: ['acc-missing'], hermesProfileMissing: true as const, hermesFace: face('audit') },
      { ...baseBot, id: 'b3', name: 'OfflineBot', activeAccountId: 'acc-signedout', accountIds: ['acc-signedout'], hermesFace: face('ops') }
    ]
    const baseAcc = { platformId: 'hermes' as const, label: 'Hermes', displayName: 'Hermes', handle: '@hermes' }
    const accounts = {
      'acc-live': { ...baseAcc, id: 'acc-live', status: 'online' as const },
      'acc-missing': { ...baseAcc, id: 'acc-missing', status: 'online' as const },
      'acc-signedout': { ...baseAcc, id: 'acc-signedout', status: 'offline' as const, gatewaySignedOut: true as const }
    }
    const filtered = filterActiveDashboardAccounts(rows, bots, accounts)
    expect(filtered).toHaveLength(1)
    expect(filtered[0]?.row.accountId).toBe('acc-live')
    expect(filtered[0]?.botName).toBe('Alpha')
  })
})
