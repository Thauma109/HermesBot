import { parseIuiExpressionAt, type JsxSubparser } from './iuiEval'
import type { IuiDerivedDecl, IuiDocument, IuiNode, IuiPropValue, IuiStateDecl } from './iuiTypes'

const MAX_NODES = 400
const MAX_TREE_DEPTH = 24

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

class JsxParser {
  private pos: number
  private nodeCount = 0
  private depth = 0
  readonly warnings: string[] = []

  constructor(
    private readonly src: string,
    start = 0,
    private readonly streaming = false
  ) {
    this.pos = start
  }

  get index(): number {
    return this.pos
  }

  private readonly subparser: JsxSubparser = {
    parseJsx: (source: string, start: number) => {
      const sub = new JsxParser(source, start, this.streaming)
      const node = sub.parseElement()
      if (!node) return null
      this.warnings.push(...sub.warnings)
      return { node, end: sub.index }
    }
  }

  skipWsAndComments(): void {
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!
      if (/\s/.test(ch)) {
        this.pos++
        continue
      }
      if (ch === '/' && this.src[this.pos + 1] === '/') {
        const nl = this.src.indexOf('\n', this.pos + 2)
        this.pos = nl === -1 ? this.src.length : nl + 1
        continue
      }
      if (ch === '/' && this.src[this.pos + 1] === '*') {
        const end = this.src.indexOf('*/', this.pos + 2)
        this.pos = end === -1 ? this.src.length : end + 2
        continue
      }
      break
    }
  }

  parsePrelude(): { stateDecls: IuiStateDecl[]; derivedDecls: IuiDerivedDecl[] } {
    const stateDecls: IuiStateDecl[] = []
    const derivedDecls: IuiDerivedDecl[] = []

    while (this.pos < this.src.length) {
      this.skipWsAndComments()
      if (this.pos >= this.src.length) break
      if (this.src[this.pos] === '<') break

      // Tolerate optional `import ...` lines emitted by some LLMs.
      if (/^import(?![a-zA-Z0-9_$])/.test(this.src.slice(this.pos))) {
        this.skipToNextLineOrTag()
        continue
      }

      // Tolerate optional component wrappers: `export default function App() {`, `function App() {`,
      // or `const App = () => {`.
      const fnWrapper = /^(?:export\s+default\s+|export\s+)?(?:function(?:\s+[a-zA-Z_$][a-zA-Z0-9_$]*)?\s*\([^)]*\)\s*\{|(?:const|let)\s+[A-Z][a-zA-Z0-9_$]*\s*=\s*\([^)]*\)\s*=>\s*\{)/.exec(
        this.src.slice(this.pos)
      )
      if (fnWrapper) {
        this.pos += fnWrapper[0].length
        continue
      }

      // Tolerate optional `return (` wrapper emitted by some LLMs.
      if (/^return(?![a-zA-Z0-9_$])/.test(this.src.slice(this.pos))) {
        this.pos += 6
        this.skipWsAndComments()
        if (this.src[this.pos] === '(') this.pos++
        continue
      }

      const declMatch = /^(?:const|let)\s+/.exec(this.src.slice(this.pos))
      if (!declMatch) break

      const saved = this.pos
      this.pos += declMatch[0].length
      this.skipWsAndComments()

      // Case 1: const [x, setX] = useState(init)
      if (this.src[this.pos] === '[') {
        const stateMatch = /^\[\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*,\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\]\s*=\s*(?:React\.)?useState(?:\s*<[^>]*>)?\s*\(/.exec(
          this.src.slice(this.pos)
        )
        if (!stateMatch) {
          this.pos = saved
          if (!this.streaming) this.warnings.push('Ignored malformed useState declaration')
          this.skipToNextLineOrTag()
          continue
        }
        const name = stateMatch[1]!
        const setter = stateMatch[2]!
        this.pos += stateMatch[0].length
        try {
          const parsed = parseIuiExpressionAt(this.src, this.pos, this.subparser)
          this.pos = parsed.end
          this.skipWsAndComments()
          if (this.src[this.pos] === ')') {
            this.pos++
            this.skipWsAndComments()
            if (this.src[this.pos] === ';') this.pos++
            stateDecls.push({ name, setter, initial: parsed.expr })
            continue
          }
          // Incomplete while streaming: discard partial useState cleanly.
          if (this.streaming) break
          this.warnings.push(`Unclosed useState(${name})`)
          this.skipToNextLineOrTag()
        } catch {
          if (this.streaming) break
          this.warnings.push(`Invalid initializer for ${name}`)
          this.skipToNextLineOrTag()
        }
        continue
      }

      // Case 2: const derived = expr
      const identMatch = /^([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*/.exec(this.src.slice(this.pos))
      if (!identMatch) {
        this.pos = saved
        this.skipToNextLineOrTag()
        continue
      }
      const name = identMatch[1]!
      this.pos += identMatch[0].length
      try {
        const parsed = parseIuiExpressionAt(this.src, this.pos, this.subparser)
        this.pos = parsed.end
        this.skipWsAndComments()
        if (this.src[this.pos] === ';') this.pos++
        derivedDecls.push({ name, expr: parsed.expr })
      } catch {
        if (this.streaming) break
        this.warnings.push(`Invalid expression for ${name}`)
        this.skipToNextLineOrTag()
      }
    }

    return { stateDecls, derivedDecls }
  }

  private skipToNextLineOrTag(): void {
    const nl = this.src.indexOf('\n', this.pos)
    this.pos = nl === -1 ? this.src.length : nl + 1
  }

  parseRootNodes(): IuiNode[] {
    const nodes: IuiNode[] = []
    while (this.pos < this.src.length && this.nodeCount < MAX_NODES) {
      this.skipWsAndComments()
      if (this.pos >= this.src.length) break
      if (this.src[this.pos] === ')' || this.src[this.pos] === '}' || this.src[this.pos] === ';') {
        this.pos++
        continue
      }
      if (this.src[this.pos] === '<') {
        const el = this.parseElement()
        if (el) {
          nodes.push(el)
          continue
        }
        break
      }
      if (this.src[this.pos] === '{') {
        const exprNode = this.parseBracedChild()
        if (exprNode) {
          nodes.push(exprNode)
          continue
        }
        break
      }
      // Unexpected loose text before/between root elements: skip until next '<'
      const nextTag = this.src.indexOf('<', this.pos)
      if (nextTag === -1) break
      this.pos = nextTag
    }
    return nodes
  }

  parseElement(): IuiNode | null {
    if (this.src[this.pos] !== '<' || this.nodeCount >= MAX_NODES) return null
    if (++this.depth > MAX_TREE_DEPTH) {
      this.depth--
      return null
    }
    try {
      // Closing tag encountered unexpectedly
      if (this.src[this.pos + 1] === '/') return null

      // Fragment: <>...</>
      if (this.src[this.pos + 1] === '>') {
        this.pos += 2
        this.nodeCount++
        const { children, autoClosed } = this.parseChildren('')
        return { kind: 'element', tag: 'Fragment', props: {}, children, ...(autoClosed ? { autoClosed: true } : {}) }
      }

      const startPos = this.pos
      this.pos++ // '<'
      const tagMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)/.exec(this.src.slice(this.pos))
      if (!tagMatch) {
        this.pos = startPos
        return null
      }
      const tag = tagMatch[1]!
      this.pos += tag.length

      const props: Record<string, IuiPropValue> = {}
      let selfClosing = false
      let openTagClosed = false

      while (this.pos < this.src.length) {
        this.skipWsAndComments()
        if (this.pos >= this.src.length) break

        if (this.src.startsWith('/>', this.pos)) {
          this.pos += 2
          selfClosing = true
          openTagClosed = true
          break
        }
        if (this.src[this.pos] === '>') {
          this.pos++
          openTagClosed = true
          break
        }

        const attrMatch = /^([A-Za-z_][A-Za-z0-9_-]*)/.exec(this.src.slice(this.pos))
        if (!attrMatch) {
          // Malformed attribute or incomplete streaming open tag.
          if (this.streaming) return null
          this.pos++
          continue
        }
        const attrName = attrMatch[1]!
        this.pos += attrName.length
        this.skipWsAndComments()

        if (this.src[this.pos] !== '=') {
          // Boolean shorthand attribute: <Table sortable />
          props[attrName] = { kind: 'literal', value: true }
          continue
        }

        this.pos++ // '='
        this.skipWsAndComments()
        if (this.pos >= this.src.length) {
          if (this.streaming) return null
          break
        }

        const valChar = this.src[this.pos]!
        if (valChar === '"' || valChar === "'") {
          const strVal = this.readAttrString(valChar)
          if (strVal === null) return null // incomplete string while streaming
          props[attrName] = { kind: 'literal', value: strVal }
        } else if (valChar === '{') {
          this.pos++ // '{'
          try {
            const parsed = parseIuiExpressionAt(this.src, this.pos, this.subparser)
            this.pos = parsed.end
            this.skipWsAndComments()
            if (this.src[this.pos] !== '}') {
              if (this.streaming) return null
              const closeBrace = this.src.indexOf('}', this.pos)
              if (closeBrace === -1) return null
              this.pos = closeBrace + 1
            } else {
              this.pos++
            }
            props[attrName] = { kind: 'expr', expr: parsed.expr }
          } catch {
            if (this.streaming) return null
            const closeBrace = this.src.indexOf('}', this.pos)
            if (closeBrace === -1) return null
            this.pos = closeBrace + 1
            this.warnings.push(`Skipped invalid prop ${attrName} on <${tag}>`)
          }
        } else {
          // Bare value fallback (e.g. cols=2)
          const bareMatch = /^([^\s/>]+)/.exec(this.src.slice(this.pos))
          if (!bareMatch) return null
          this.pos += bareMatch[0].length
          const raw = bareMatch[1]!
          if (raw === 'true') props[attrName] = { kind: 'literal', value: true }
          else if (raw === 'false') props[attrName] = { kind: 'literal', value: false }
          else if (/^-?\d+(?:\.\d+)?$/.test(raw)) props[attrName] = { kind: 'literal', value: Number(raw) }
          else props[attrName] = { kind: 'literal', value: raw }
        }
      }

      if (!openTagClosed) {
        // Incomplete opening tag at end of stream: drop this unfinished element cleanly.
        return null
      }

      this.nodeCount++
      if (selfClosing) {
        return { kind: 'element', tag, props, children: [] }
      }

      const { children, autoClosed } = this.parseChildren(tag)
      return { kind: 'element', tag, props, children, ...(autoClosed ? { autoClosed: true } : {}) }
    } finally {
      this.depth--
    }
  }

  private readAttrString(quote: string): string | null {
    this.pos++ // opening quote
    let out = ''
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!
      if (ch === '\\') {
        this.pos++
        const next = this.src[this.pos]
        if (next === undefined) return this.streaming ? null : out
        this.pos++
        if (next === 'n') out += '\n'
        else if (next === 't') out += '\t'
        else out += next
        continue
      }
      if (ch === quote) {
        this.pos++
        return decodeHtmlEntities(out)
      }
      out += ch
      this.pos++
    }
    return this.streaming ? null : decodeHtmlEntities(out)
  }

  private parseChildren(parentTag: string): { children: IuiNode[]; autoClosed: boolean } {
    const children: IuiNode[] = []
    while (this.pos < this.src.length && this.nodeCount < MAX_NODES) {
      if (this.src[this.pos] === '<') {
        if (this.src[this.pos + 1] === '/') {
          const closeMatch = /^<\/([A-Za-z_][A-Za-z0-9_.-]*)?\s*>/.exec(this.src.slice(this.pos))
          if (!closeMatch) {
            // Incomplete closing tag at end of stream: auto-close parent cleanly.
            this.pos = this.src.length
            return { children, autoClosed: true }
          }
          const closeName = closeMatch[1] ?? ''
          if (closeName === parentTag || (parentTag === '' && closeName === '')) {
            this.pos += closeMatch[0].length
            return { children, autoClosed: false }
          }
          // Mismatched closer: leave it for an ancestor tag and auto-close current tag.
          return { children, autoClosed: true }
        }
        const before = this.pos
        const child = this.parseElement()
        if (child) {
          children.push(child)
          continue
        }
        // Unfinished child tag while streaming: stop and auto-close parent.
        if (this.streaming) {
          this.pos = this.src.length
          return { children, autoClosed: true }
        }
        // Non-streaming stray '<': treat as text so we never infinite-loop.
        this.pos = before + 1
        children.push({ kind: 'text', value: '<' })
        continue
      }

      if (this.src[this.pos] === '{') {
        const exprNode = this.parseBracedChild()
        if (exprNode) {
          children.push(exprNode)
          continue
        }
        if (this.streaming) {
          this.pos = this.src.length
          return { children, autoClosed: true }
        }
        continue
      }

      // Plain text child up to next '<' or '{'
      const start = this.pos
      while (this.pos < this.src.length && this.src[this.pos] !== '<' && this.src[this.pos] !== '{') {
        this.pos++
      }
      const raw = this.src.slice(start, this.pos)
      // Collapse pure indentation/newline whitespace between elements while preserving spaces around inline text.
      const cleaned = raw.replace(/\r?\n\s*/g, ' ')
      if (cleaned.trim()) {
        children.push({ kind: 'text', value: decodeHtmlEntities(cleaned) })
      }
    }
    return { children, autoClosed: true }
  }

  private parseBracedChild(): IuiNode | null {
    const start = this.pos
    this.pos++ // '{'
    this.skipWsAndComments()
    if (this.src[this.pos] === '}') {
      // Empty `{}` or `{/* comment */}`
      this.pos++
      return { kind: 'text', value: '' }
    }
    try {
      const parsed = parseIuiExpressionAt(this.src, this.pos, this.subparser)
      this.pos = parsed.end
      this.skipWsAndComments()
      if (this.src[this.pos] === '}') {
        this.pos++
        this.nodeCount++
        return { kind: 'expr', expr: parsed.expr }
      }
      if (this.streaming) return null
      const closeBrace = this.src.indexOf('}', this.pos)
      this.pos = closeBrace === -1 ? this.src.length : closeBrace + 1
      return { kind: 'expr', expr: parsed.expr }
    } catch {
      if (this.streaming) {
        this.pos = start
        return null
      }
      const closeBrace = this.src.indexOf('}', this.pos)
      this.pos = closeBrace === -1 ? this.src.length : closeBrace + 1
      this.warnings.push('Skipped invalid expression inside JSX')
      return { kind: 'text', value: '' }
    }
  }
}

export function parseIuiDocument(source: string, streaming = false): IuiDocument {
  const parser = new JsxParser(source, 0, streaming)
  const { stateDecls, derivedDecls } = parser.parsePrelude()
  const nodes = parser.parseRootNodes()
  return {
    stateDecls,
    derivedDecls,
    nodes,
    warnings: parser.warnings,
    streaming
  }
}
