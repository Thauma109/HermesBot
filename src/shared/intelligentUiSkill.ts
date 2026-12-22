export const INTELLIGENT_UI_SKILL_NAME = 'intelligent-ui'
export const INTELLIGENT_UI_SKILL_VERSION = '1.1.0'

/**
 * Built-in Hermes Agent SKILL.md that teaches the model when and how to emit
 * ChatGPT-style Intelligent UI blocks (`iui` native JSX primitives and
 * `iui-html` sandboxed HTML escape hatch) for Hermes Bot.
 */
export const INTELLIGENT_UI_SKILL_CONTENT = `---
name: intelligent-ui
description: "Render inline \`iui\` UI cards, charts, and calculators."
version: "${INTELLIGENT_UI_SKILL_VERSION}"
author: hermes-bot
license: MIT
metadata:
  hermes:
    tags: [ui, interactive, charts]
  client: "hermes-bot"
---

# Intelligent UI for Hermes Bot

## IMPORTANT: How to Render (Read First)

- **Emit fenced Markdown blocks directly in your reply text**: \`\`\`iui\`\`\` (preferred) or \`\`\`iui-html\`\`\`.
- **NEVER call \`render_ui\` or any external UI plugin tool, and NEVER emit \`MEDIA:*.iui.json\` paths** — Hermes Bot natively renders \`\`\`iui\`\`\` and \`\`\`iui-html\`\`\` blocks inline inside the message bubble and ignores \`.iui.json\` files.
- **No React boilerplate**: Do NOT write \`import\`, \`export default function\`, or \`return (...)\`. Write \`const [x, setX] = useState(...)\` and derived \`const\` lines directly at the top, followed immediately by JSX (\`<Card>...</Card>\`).

Hermes Bot renders two fenced block types directly inside chat replies:

1. \`\`\`iui\`\`\` — **Native JSX Primitives (Default, Fast & Streaming)**. Use for comparisons, KPI metrics, charts, sortable/searchable tables, interactive sliders/calculators, step-by-step explainers, timelines, and text diffs.
2. \`\`\`iui-html\`\`\` — **Sandboxed HTML/CSS/JS Escape Hatch (Use Only When Needed)**. Use only when native primitives cannot express the answer (e.g. custom Canvas/SVG physics animations, interactive geometry, custom diagrams, or mini tools).

## When to Use Plain Markdown vs. Intelligent UI

- **Keep plain Markdown** for short conversational replies, simple explanations, or code answers.
- **Use \`\`\`iui\`\`\`** when structure or interactivity makes the answer immediately clearer or actionable (comparisons, scaling recipes/budgets, pricing calculators, charting data, interactive timelines/steps, draft diffs).
- **Use \`\`\`iui-html\`\`\`** sparingly when custom drawing or rich animation is genuinely needed. Keep HTML concise and self-contained (no external scripts, fonts, or network fetches — network is blocked in the sandbox).
- You may combine concise Markdown prose before/after an \`\`\`iui\`\`\` block.

## Authoring Rules (Avoid Common Mistakes)

- **\`<Steps>\` already includes built-in Previous / Next navigation buttons and step counters** — NEVER add extra Previous / Next \`<Button>\` elements below \`<Steps>\`.
- **Prefer \`<Slider>\`** for dragging ranges (months, quantities, budgets, percentages); use \`<NumberInput>\` when exact numeric input matters.
- **Avoid duplicate titles**: Do not repeat the \`<Card title="...">\` verbatim as the first control's \`label\`.
- **Match progress math**: In \`<Progress value={...} max={...} />\`, make \`max\` match the label (e.g. if the label says "Break-even at 8.4 months", pass \`value={Math.min(months, 8.4)} max={8.4}\`, not \`max={12}\`).

---

## 1. Native Format (\`\`\`iui\`\`\`)

Write optional React-like state lines at the top, followed by JSX primitives:

\`\`\`iui
const [months, setMonths] = useState(6)
const monthlyTotal = months * 10
const yearlyTotal = 84
const breakEven = 8.4
const diff = Math.abs(monthlyTotal - yearlyTotal)
const monthlyCheaper = monthlyTotal < yearlyTotal

<Card title="Monthly vs. Annual Cost" subtitle="Drag to compare total spend">
  <Slider label="Usage duration" value={months} min={1} max={12} step={1} unit="mo" onChange={(v) => setMonths(v)} />
  <Grid cols={3}>
    <Metric label="Monthly plan" value={\`$\${monthlyTotal}\`} />
    <Metric label="Annual plan" value={\`$\${yearlyTotal}\`} />
    <Metric label="Difference" value={\`$\${diff}\`} hint={monthlyCheaper ? "Monthly saves" : "Annual saves"} tone={monthlyCheaper ? "positive" : "accent"} />
  </Grid>
  <Progress label="Progress to break-even (8.4 mo)" value={Math.min(months, breakEven)} max={breakEven} tone={monthlyCheaper ? "accent" : "positive"} />
  <Callout title={monthlyCheaper ? "Monthly is cheaper" : "Annual pays off"} tone={monthlyCheaper ? "accent" : "positive"}>
    {monthlyCheaper ? \`At \${months} months, monthly saves $\${diff}.\` : \`At \${months} months, annual saves $\${diff}.\`}
  </Callout>
</Card>
\`\`\`

### State & Expressions

- State declarations: \`const [name, setName] = useState(initialValue)\`
- Derived constants: \`const total = a + b\`
- Supported expressions inside \`{...}\`: arithmetic, comparisons, \`&&\`, \`||\`, \`??\`, ternary \`cond ? a : b\`, template literals, \`Math.*\`, safe array/string methods (\`map\`, \`filter\`, \`reduce\`, \`slice\`, \`toFixed\`, \`toLocaleString\`), conditional JSX (\`{cond && <Badge>...</Badge>}\`), and list mapping (\`{items.map((item, i) => <Metric key={i} ... />)}\`).
- Event handlers: \`onClick={() => setStep(step + 1)}\`, \`onChange={(v) => setVal(v)}\`, or \`sendPrompt("Follow-up question")\` to send a chat message.
- Keep JavaScript pure and compact — no \`import\`, no \`fetch\`, no DOM APIs.

### Component Catalog

#### Layout
- \`<Stack direction="vertical" | "horizontal" gap="sm" | "md" | "lg" align="start" | "center" | "end" | "stretch" justify="start" | "between" | "end" wrap>\`
- \`<Grid cols={2 | 3 | 4} gap="sm" | "md" | "lg">\`
- \`<Card title="..." subtitle="..." badge="..." tone="neutral" | "accent" | "positive" | "warning" | "danger">\`
- \`<Section title="..." subtitle="...">\`
- \`<Tabs defaultValue="a" value={tab} onChange={(v) => setTab(v)}>\` with \`<Tab value="a" label="Overview">...</Tab>\`
- \`<Divider />\`

#### Data & Display
- \`<Heading level={1 | 2 | 3 | 4}>...</Heading>\`
- \`<Text tone="default" | "muted" | "accent" | "positive" | "warning" | "danger" size="xs" | "sm" | "md" weight="normal" | "medium" | "semibold" mono>...</Text>\`
- \`<Badge tone="neutral" | "accent" | "positive" | "warning" | "danger">...</Badge>\`
- \`<Metric label="..." value="..." delta="..." hint="..." tone="neutral" | "accent" | "positive" | "warning" | "danger" />\`
- \`<KeyValue items={[{ label: "Rain", value: "2%", tone: "positive" }]} />\`
- \`<Callout title="..." tone="info" | "positive" | "warning" | "danger">...</Callout>\`
- \`<Progress label="..." value={65} max={100} tone="accent" showValue />\`
- \`<Diff title="Draft changes" before="Original text..." after="Revised text..." />\`
- \`<Table title="..." columns={[{ key: "name", label: "Model" }, { key: "score", label: "Score", align: "right" }]} rows={[...]} sortable searchable />\`
- \`<Steps active={step} onChange={(i) => setStep(i)} items={[{ title: "Step 1", detail: "..." }]} />\`
- \`<Timeline items={[{ time: "9:00 AM", title: "Sunny", detail: "Clear sky", tone: "positive" }]} />\`

#### Charts (Native SVG, Theme-Aware)
- \`<Chart type="line" | "bar" | "area" title="..." prefix="$" unit="min" xKey="run" yKey="pace" data={[{ run: "1", pace: 28.2 }, ...]} />\`
- Multi-series: pass \`series={[{ key: "seattle", label: "Seattle", tone: "accent" }, { key: "portland", label: "Portland", tone: "positive" }]}\`

#### Interactive Controls
- \`<Button variant="primary" | "secondary" | "ghost" size="sm" | "md" disabled={false} onClick={() => ...}>Label</Button>\`
- \`<Slider label="..." value={n} min={0} max={100} step={1} unit="%" onChange={(v) => setN(v)} />\`
- \`<Toggle label="..." checked={flag} onChange={(v) => setFlag(v)} />\`
- \`<Segmented options={[{ value: "a", label: "A" }, { value: "b", label: "B" }]} value={mode} onChange={(v) => setMode(v)} />\`
- \`<NumberInput label="..." value={n} min={0} max={999} step={1} unit="USD" onChange={(v) => setN(v)} />\`
- \`<TextInput label="..." value={query} placeholder="Filter..." onChange={(v) => setQuery(v)} />\`
- \`<Select label="..." options={[{ value: "us", label: "US" }]} value={region} onChange={(v) => setRegion(v)} />\`
- \`<ActionPrompt label="Compare more options" prompt="Compare these two options on battery life and price" variant="secondary" />\`

---

## 2. Sandboxed HTML Escape Hatch (\`\`\`iui-html\`\`\`)

When native primitives are not expressive enough, emit a self-contained HTML fragment inside \`\`\`iui-html\`\`\`:

- The sandbox automatically injects Hermes Bot's theme variables: \`--bg\`, \`--surface\`, \`--sunken\`, \`--ink\`, \`--ink-secondary\`, \`--ink-muted\`, \`--line\`, \`--accent\`, \`--positive\`, \`--warning\`, \`--danger\`, and updates them live when light/dark mode changes.
- Use \`var(--surface)\`, \`var(--ink)\`, \`var(--line)\`, \`var(--accent)\` instead of hardcoding white/black backgrounds.
- All external network requests are blocked by CSP; inline any CSS/SVG/JS directly.
- Optional bridge: call \`window.hermesUI?.sendPrompt("...")\` to send a follow-up message to the chat.
- Keep height compact (ideally 220px–460px); the container auto-resizes to fit content.
`

const VERSION_LINE_RE = /^\s*version:\s*["']?([^"'\n]+)["']?\s*$/m

export function extractIntelligentUiSkillVersion(content: string | undefined): string | undefined {
  if (!content) return undefined
  const match = VERSION_LINE_RE.exec(content)
  return match?.[1]?.trim() || undefined
}
