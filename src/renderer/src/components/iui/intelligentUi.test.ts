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
import { useBotStore } from '@/store/botStore'
import { mergeHydratedMessages } from '@/store/historyNormalizers'
import { usePrefsStore } from '@/store/prefsStore'
import { chatRowKey } from '@/components/chat/useChatWindow'
import { evalIuiExpression, parseIuiExpression } from './iuiEval'
import { extractSafePartialCss, parseStreamingIuiHtml } from './iuiHtmlStream'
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

  it('renders native JSX progressively with a live badge while streaming and removes it once closed', () => {
    const partial = `<Card title="Live Metrics"><Metric label="Latency" value="18 ms" /><Metric label="Incomp`
    const streamingHtml = renderToStaticMarkup(createElement(IntelligentUiBlock, { code: partial, closed: false }))
    expect(streamingHtml).toContain('Live Metrics')
    expect(streamingHtml).toContain('18 ms')
    expect(streamingHtml).toContain('data-iui-stream-badge=""')

    const closedHtml = renderToStaticMarkup(createElement(IntelligentUiBlock, { code: '<Card title="Live Metrics"><Metric label="Latency" value="18 ms" /></Card>', closed: true }))
    expect(closedHtml).toContain('Live Metrics')
    expect(closedHtml).not.toContain('data-iui-stream-badge=""')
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

  it('extracts only complete top-level CSS rules while streaming partial styles', () => {
    const partialCss = `
      .card { color: var(--ink); content: "}"; }
      @media (max-width: 600px) {
        .card { padding: 8px; }
      }
      /* trailing comment */
      .pending { background: re`
    const safe = extractSafePartialCss(partialCss)
    expect(safe).toContain('.card { color: var(--ink); content: "}"; }')
    expect(safe).toContain('@media (max-width: 600px)')
    expect(safe).not.toContain('.pending')
  })

  it('parses streaming HTML incrementally without leaking partial tags, head titles, or scripts', () => {
    // Stage 1: only document head and partial style arrived -> wait for first visible element
    const styleOnly = parseStreamingIuiHtml(
      '<!doctype html><html><head><title>Demo App</title><style>.box{color:red} .next{pad',
      false
    )
    expect(styleOnly.hasRenderableContent).toBe(false)
    expect(styleOnly.phase).toBe('style')
    expect(styleOnly.headStyles).toContain('.box{color:red}')
    expect(styleOnly.headStyles).not.toContain('.next')
    expect(styleOnly.bodyHtml).not.toContain('Demo App')

    // Stage 2: visible markup + SVG streaming -> keeps complete nodes, drops trailing half-tag/comment/entity
    const markupStreaming = parseStreamingIuiHtml(
      '<style>.box{padding:8px}</style><div class="box"><h3>Title &amp</h3><svg viewBox="0 0 100 100"><circle cx="10" cy="10" r="5" /><rect x="20',
      false
    )
    expect(markupStreaming.hasRenderableContent).toBe(true)
    expect(markupStreaming.phase).toBe('markup')
    expect(markupStreaming.headStyles).toContain('.box{padding:8px}')
    expect(markupStreaming.bodyHtml).toContain('<div class="box"><h3>Title &amp</h3>')
    expect(markupStreaming.bodyHtml).toContain('<circle cx="10" cy="10" r="5" />')
    expect(markupStreaming.bodyHtml).not.toContain('<rect x="20')

    // Trailing partial entity & comment stripped cleanly while streaming
    const trailingNoise = parseStreamingIuiHtml('<p>Hello &amp', false)
    expect(trailingNoise.bodyHtml).toBe('<p>Hello ')
    const trailingComment = parseStreamingIuiHtml('<p>Hello</p><!-- draft', false)
    expect(trailingComment.bodyHtml).toBe('<p>Hello</p>')

    // Stage 3: script streaming -> strips scripts while keeping already-rendered markup visible
    const scriptStreaming = parseStreamingIuiHtml(
      '<div class="box">Ready</div><script>const btn = document.querySelector(',
      false
    )
    expect(scriptStreaming.hasRenderableContent).toBe(true)
    expect(scriptStreaming.hasScript).toBe(true)
    expect(scriptStreaming.streamingScript).toBe(true)
    expect(scriptStreaming.phase).toBe('script')
    expect(scriptStreaming.bodyHtml).toBe('<div class="box">Ready</div>')

    // Stage 4: closed -> retains complete script for single clean activation
    const closedDoc = parseStreamingIuiHtml(
      '<style>.box{color:red}</style><div class="box">Ready</div><script>window.ok = 1;</script>',
      true
    )
    expect(closedDoc.phase).toBe('ready')
    expect(closedDoc.hasScript).toBe(true)
    expect(closedDoc.streamingScript).toBe(false)
    expect(closedDoc.bodyHtml).toContain('<script>window.ok = 1;</script>')
  })

  it('mounts sandboxed live-streaming iframe as soon as visible markup arrives and upgrades cleanly on close', () => {
    // Still inside <style> with no visible markup yet -> compact waiting state, no empty iframe
    const styleOnlyHtml = renderToStaticMarkup(
      createElement(IntelligentUiHtmlFrame, { code: '<style>.card { padding: 12px; }', closed: false })
    )
    expect(styleOnlyHtml).toContain('data-iui-html=""')
    expect(styleOnlyHtml).toContain('data-iui-streaming=""')
    expect(styleOnlyHtml).not.toContain('<iframe')

    // Visible markup arrived while still streaming -> mounts sandboxed iframe immediately with live badge
    const streamingHtml = renderToStaticMarkup(
      createElement(IntelligentUiHtmlFrame, { code: '<div>loading', closed: false })
    )
    expect(streamingHtml).toContain('data-iui-html=""')
    expect(streamingHtml).toContain('data-iui-streaming=""')
    expect(streamingHtml).toContain('<iframe')
    expect(streamingHtml).toContain('sandbox="allow-scripts"')
    expect(streamingHtml).not.toContain('allow-same-origin')
    expect(streamingHtml).toContain('data-iui-stream-badge=""')

    // Streaming script stage keeps iframe mounted and updates badge copy
    const scriptPhaseHtml = renderToStaticMarkup(
      createElement(IntelligentUiHtmlFrame, {
        code: '<div>Interactive</div><script>const x = ',
        closed: false
      })
    )
    expect(scriptPhaseHtml).toContain('<iframe')
    expect(scriptPhaseHtml).toContain('data-iui-stream-badge=""')

    // Closed frame drops streaming attributes/badge and renders full sandboxed iframe
    const closedHtml = renderToStaticMarkup(
      createElement(IntelligentUiHtmlFrame, { code: '<div>ready</div>', closed: true })
    )
    expect(closedHtml).toContain('<iframe')
    expect(closedHtml).toContain('sandbox="allow-scripts"')
    expect(closedHtml).not.toContain('allow-same-origin')
    expect(closedHtml).not.toContain('data-iui-stream-badge=""')
    expect(closedHtml).toContain('data-file-drop-preview-iframe=""')
  })

  it('supports in-place streaming patches followed by clean script activation without reloading', () => {
    const handshake = createIuiProtocolHandshake()
    const win = { postMessage: vi.fn() }

    handshake.markReady(win)
    // Stream patch #1 and dedup check
    expect(
      handshake.postStreamPatchIfReady(win, '0\0\0<div>1</div>', {
        type: 'hermes-iui:stream-patch',
        bodyHtml: '<div>1</div>'
      })
    ).toBe(true)
    expect(
      handshake.postStreamPatchIfReady(win, '0\0\0<div>1</div>', {
        type: 'hermes-iui:stream-patch',
        bodyHtml: '<div>1</div>'
      })
    ).toBe(false)
    expect(handshake.hasExecutedScriptsFor(win)).toBe(false)

    // Stream patch #2 arrives
    expect(
      handshake.postStreamPatchIfReady(win, '0\0\0<div>12</div>', {
        type: 'hermes-iui:stream-patch',
        bodyHtml: '<div>12</div>'
      })
    ).toBe(true)
    expect(handshake.hasExecutedScriptsFor(win)).toBe(false)

    // Fence closes -> final render activates scripts in-place on the same ready window
    expect(
      handshake.postRenderIfReady(
        win,
        '0\0\0<div>12</div><script>run()</script>',
        { type: 'hermes-iui:render', bodyHtml: '<div>12</div><script>run()</script>' },
        { executesScripts: true }
      )
    ).toBe(true)
    expect(handshake.hasExecutedScriptsFor(win)).toBe(true)
    expect(win.postMessage).toHaveBeenCalledTimes(3)

    // Reset clears script-executed state
    handshake.reset()
    expect(handshake.hasExecutedScriptsFor(win)).toBe(false)
  })

  it('preserves stable chatRowKey across stream-to-final replacesMessageId handoff and history sync so IUI iframes never remount', () => {
    const prev = useBotStore.getState()
    const botId = 'bot-iui-handoff'
    const accountId = 'acc-iui-handoff'
    useBotStore.setState({
      bots: [
        ...prev.bots,
        {
          id: botId,
          name: 'Hermes',
          emoji: '🤖',
          description: '',
          memory: [],
          notes: '',
          unread: 0,
          platformId: 'hermes',
          groupId: 'g-iui',
          createdAt: 1,
          activeAccountId: accountId,
          accountIds: [accountId],
          activeSessionId: 'sess-1'
        }
      ],
      accounts: {
        ...prev.accounts,
        [accountId]: {
          id: accountId,
          platformId: 'hermes',
          label: 'Hermes',
          displayName: 'Hermes',
          handle: '@hermes',
          status: 'online'
        }
      },
      messages: { ...prev.messages, [botId]: [] }
    })

    try {
      const iuiCode = '```iui-html\n<div>Live</div><script>window.x=1</script>\n```'
      useBotStore.getState().applyMessageDelta('stream_tmp_1', botId, accountId, '```iui-html\n<div>Li', undefined, undefined, 'sess-1')
      const streamingMsg = useBotStore.getState().messages[botId]?.[0]
      expect(streamingMsg?.id).toBe('stream_tmp_1')
      expect(streamingMsg && chatRowKey(streamingMsg)).toBe('stream_tmp_1')

      // Stream ends with canonical gateway ID replacing provisional stream ID
      useBotStore.getState().receiveMessage({
        id: 'hermes_42',
        replacesMessageId: 'stream_tmp_1',
        conversationId: botId,
        accountId,
        sessionId: 'sess-1',
        text: iuiCode,
        createdAt: Date.now()
      })
      const finalMsg = useBotStore.getState().messages[botId]?.[0]
      expect(finalMsg?.id).toBe('hermes_42')
      expect(finalMsg?.renderKey).toBe('stream_tmp_1')
      expect(finalMsg && chatRowKey(finalMsg)).toBe('stream_tmp_1')

      // Subsequent history hydration returns the stored row without renderKey -> must still keep stable chatRowKey
      const merged = mergeHydratedMessages(
        useBotStore.getState().messages[botId] ?? [],
        [
          {
            id: 'hermes_42',
            botId,
            accountId,
            role: 'bot',
            text: iuiCode,
            createdAt: finalMsg!.createdAt
          }
        ],
        undefined,
        true,
        false,
        { sessionId: 'sess-1' }
      )
      expect(merged[0]?.id).toBe('hermes_42')
      expect(merged[0]?.renderKey).toBe('stream_tmp_1')
      expect(merged[0] && chatRowKey(merged[0])).toBe('stream_tmp_1')
    } finally {
      useBotStore.setState({
        bots: prev.bots,
        accounts: prev.accounts,
        messages: prev.messages,
        hermesReplies: prev.hermesReplies
      })
    }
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
