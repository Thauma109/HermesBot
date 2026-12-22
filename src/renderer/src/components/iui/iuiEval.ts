import type { IuiExpr, IuiJsxMarker, IuiNode, IuiStmt } from './iuiTypes'

const BLOCKED_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__'
])
const MAX_STEPS = 2500
const MAX_DEPTH = 40

export interface JsxSubparser {
  parseJsx: (source: string, start: number) => { node: IuiNode; end: number } | null
}

class ExprParser {
  private pos: number
  private depth = 0
  constructor(
    private readonly src: string,
    start = 0,
    private readonly jsx?: JsxSubparser
  ) {
    this.pos = start
  }

  get index(): number {
    return this.pos
  }

  private skipWs(): void {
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

  private match(token: string): boolean {
    const saved = this.pos
    this.skipWs()
    if (!this.src.startsWith(token, this.pos)) {
      this.pos = saved
      return false
    }
    // Avoid matching '=' when '==' or '=>' is present, etc.
    if (
      (token === '=' && (this.src[this.pos + 1] === '=' || this.src[this.pos + 1] === '>')) ||
      (token === '&' && this.src[this.pos + 1] === '&') ||
      (token === '|' && this.src[this.pos + 1] === '|') ||
      (token === '?' && (this.src[this.pos + 1] === '?' || this.src[this.pos + 1] === '.')) ||
      (token === '<' && this.src[this.pos + 1] === '=') ||
      (token === '>' && this.src[this.pos + 1] === '=') ||
      (token === '*' && this.src[this.pos + 1] === '*') ||
      (token === '!' && this.src[this.pos + 1] === '=') ||
      (token === '==' && this.src[this.pos + 2] === '=') ||
      (token === '!=' && this.src[this.pos + 2] === '=')
    ) {
      this.pos = saved
      return false
    }
    this.pos += token.length
    return true
  }

  private matchKeyword(kw: string): boolean {
    const saved = this.pos
    this.skipWs()
    if (!this.src.startsWith(kw, this.pos)) {
      this.pos = saved
      return false
    }
    const next = this.src[this.pos + kw.length]
    if (next && /[a-zA-Z0-9_$]/.test(next)) {
      this.pos = saved
      return false
    }
    this.pos += kw.length
    return true
  }

  parseExpression(): IuiExpr {
    if (++this.depth > MAX_DEPTH) throw new Error('Expression nesting too deep')
    try {
      return this.parseArrowOrTernary()
    } finally {
      this.depth--
    }
  }

  private parseArrowOrTernary(): IuiExpr {
    const saved = this.pos
    const arrow = this.tryParseArrow()
    if (arrow) return arrow
    this.pos = saved
    return this.parseTernary()
  }

  private tryParseArrow(): IuiExpr | null {
    this.skipWs()
    const params: string[] = []
    if (this.src[this.pos] === '(') {
      this.pos++
      this.skipWs()
      if (this.src[this.pos] !== ')') {
        while (this.pos < this.src.length) {
          const ident = this.readIdent()
          if (!ident) return null
          params.push(ident)
          this.skipWs()
          if (this.src[this.pos] === ',') {
            this.pos++
            this.skipWs()
            if (this.src[this.pos] === ')') break
            continue
          }
          break
        }
      }
      this.skipWs()
      if (this.src[this.pos] !== ')') return null
      this.pos++
    } else {
      const ident = this.readIdent()
      if (!ident || ident === 'true' || ident === 'false' || ident === 'null' || ident === 'undefined') return null
      params.push(ident)
    }
    this.skipWs()
    if (!this.src.startsWith('=>', this.pos)) return null
    this.pos += 2
    this.skipWs()
    if (this.src[this.pos] === '{') {
      const body = this.parseBlockStatements()
      return { kind: 'arrow', params, body }
    }
    const body = this.parseExpression()
    return { kind: 'arrow', params, body }
  }

  parseBlockStatements(): IuiStmt[] {
    this.skipWs()
    if (this.src[this.pos] !== '{') throw new Error('Expected {')
    this.pos++
    const stmts: IuiStmt[] = []
    while (this.pos < this.src.length) {
      this.skipWs()
      if (this.src[this.pos] === '}') {
        this.pos++
        return stmts
      }
      if (this.src[this.pos] === ';') {
        this.pos++
        continue
      }
      stmts.push(this.parseStatement())
    }
    return stmts
  }

  private parseStatement(): IuiStmt {
    if (this.matchKeyword('const') || this.matchKeyword('let')) {
      const name = this.readIdent()
      if (!name) throw new Error('Expected variable name')
      this.skipWs()
      if (this.src[this.pos] !== '=') throw new Error('Expected =')
      this.pos++
      const init = this.parseExpression()
      this.match(';')
      return { kind: 'const', name, init }
    }
    if (this.matchKeyword('return')) {
      this.skipWs()
      if (this.src[this.pos] === ';' || this.src[this.pos] === '}') {
        this.match(';')
        return { kind: 'return' }
      }
      const argument = this.parseExpression()
      this.match(';')
      return { kind: 'return', argument }
    }
    if (this.matchKeyword('if')) {
      this.skipWs()
      if (this.src[this.pos] !== '(') throw new Error('Expected (')
      this.pos++
      const test = this.parseExpression()
      this.skipWs()
      if (this.src[this.pos] === ')') this.pos++
      this.skipWs()
      const consequent = this.src[this.pos] === '{' ? this.parseBlockStatements() : [this.parseStatement()]
      let alternate: IuiStmt[] | undefined
      if (this.matchKeyword('else')) {
        this.skipWs()
        alternate = this.src[this.pos] === '{' ? this.parseBlockStatements() : [this.parseStatement()]
      }
      return { kind: 'if', test, consequent, alternate }
    }
    const expr = this.parseExpression()
    this.match(';')
    return { kind: 'expr', expr }
  }

  private parseTernary(): IuiExpr {
    const test = this.parseNullish()
    if (this.match('?')) {
      const consequent = this.parseExpression()
      if (!this.match(':')) throw new Error('Expected : in ternary')
      const alternate = this.parseExpression()
      return { kind: 'ternary', test, consequent, alternate }
    }
    return test
  }

  private parseNullish(): IuiExpr {
    let left = this.parseOr()
    while (this.match('??')) {
      left = { kind: 'binary', op: '??', left, right: this.parseOr() }
    }
    return left
  }

  private parseOr(): IuiExpr {
    let left = this.parseAnd()
    while (this.match('||')) {
      left = { kind: 'binary', op: '||', left, right: this.parseAnd() }
    }
    return left
  }

  private parseAnd(): IuiExpr {
    let left = this.parseEquality()
    while (this.match('&&')) {
      left = { kind: 'binary', op: '&&', left, right: this.parseEquality() }
    }
    return left
  }

  private parseEquality(): IuiExpr {
    let left = this.parseComparison()
    while (true) {
      if (this.match('===')) left = { kind: 'binary', op: '===', left, right: this.parseComparison() }
      else if (this.match('!==')) left = { kind: 'binary', op: '!==', left, right: this.parseComparison() }
      else if (this.match('==')) left = { kind: 'binary', op: '==', left, right: this.parseComparison() }
      else if (this.match('!=')) left = { kind: 'binary', op: '!=', left, right: this.parseComparison() }
      else break
    }
    return left
  }

  private parseComparison(): IuiExpr {
    let left = this.parseAdditive()
    while (true) {
      const beforeWs = this.pos
      this.skipWs()
      if (
        this.src[this.pos] === '<' &&
        this.src.slice(beforeWs, this.pos).includes('\n') &&
        /^<(?:[A-Za-z_][A-Za-z0-9_.-]*|>)/.test(this.src.slice(this.pos))
      ) {
        this.pos = beforeWs
        break
      }
      if (this.match('<=')) left = { kind: 'binary', op: '<=', left, right: this.parseAdditive() }
      else if (this.match('>=')) left = { kind: 'binary', op: '>=', left, right: this.parseAdditive() }
      else if (this.match('<')) left = { kind: 'binary', op: '<', left, right: this.parseAdditive() }
      else if (this.match('>')) left = { kind: 'binary', op: '>', left, right: this.parseAdditive() }
      else break
    }
    return left
  }

  private parseAdditive(): IuiExpr {
    let left = this.parseMultiplicative()
    while (true) {
      if (this.match('+')) left = { kind: 'binary', op: '+', left, right: this.parseMultiplicative() }
      else if (this.match('-')) left = { kind: 'binary', op: '-', left, right: this.parseMultiplicative() }
      else break
    }
    return left
  }

  private parseMultiplicative(): IuiExpr {
    let left = this.parseExponent()
    while (true) {
      if (this.match('*')) left = { kind: 'binary', op: '*', left, right: this.parseExponent() }
      else if (this.match('/')) left = { kind: 'binary', op: '/', left, right: this.parseExponent() }
      else if (this.match('%')) left = { kind: 'binary', op: '%', left, right: this.parseExponent() }
      else break
    }
    return left
  }

  private parseExponent(): IuiExpr {
    const left = this.parseUnary()
    if (this.match('**')) {
      return { kind: 'binary', op: '**', left, right: this.parseExponent() }
    }
    return left
  }

  private parseUnary(): IuiExpr {
    if (this.match('!')) return { kind: 'unary', op: '!', argument: this.parseUnary() }
    if (this.match('-')) return { kind: 'unary', op: '-', argument: this.parseUnary() }
    if (this.match('+')) return { kind: 'unary', op: '+', argument: this.parseUnary() }
    if (this.matchKeyword('typeof')) return { kind: 'unary', op: 'typeof', argument: this.parseUnary() }
    return this.parsePostfix()
  }

  private parsePostfix(): IuiExpr {
    let expr = this.parsePrimary()
    while (true) {
      const beforeWs = this.pos
      this.skipWs()
      if (this.src.startsWith('?.(', this.pos)) {
        this.pos += 3
        const args = this.parseArgList()
        expr = { kind: 'call', callee: expr, args, optional: true }
        continue
      }
      if (this.src.startsWith('?.[', this.pos)) {
        this.pos += 3
        const prop = this.parseExpression()
        this.skipWs()
        if (this.src[this.pos] === ']') this.pos++
        expr = { kind: 'member', object: expr, property: prop, computed: true, optional: true }
        continue
      }
      if (this.src.startsWith('?.', this.pos)) {
        this.pos += 2
        const prop = this.readIdent()
        if (!prop) throw new Error('Expected property name after ?.')
        expr = { kind: 'member', object: expr, property: prop, computed: false, optional: true }
        continue
      }
      if (this.src[this.pos] === '.') {
        this.pos++
        const prop = this.readIdent()
        if (!prop) throw new Error('Expected property name after .')
        expr = { kind: 'member', object: expr, property: prop, computed: false, optional: false }
        continue
      }
      if (this.src[this.pos] === '[') {
        this.pos++
        const prop = this.parseExpression()
        this.skipWs()
        if (this.src[this.pos] === ']') this.pos++
        expr = { kind: 'member', object: expr, property: prop, computed: true, optional: false }
        continue
      }
      if (this.src[this.pos] === '(') {
        this.pos++
        const args = this.parseArgList()
        expr = { kind: 'call', callee: expr, args, optional: false }
        continue
      }
      this.pos = beforeWs
      break
    }
    return expr
  }

  private parseArgList(): IuiExpr[] {
    const args: IuiExpr[] = []
    this.skipWs()
    if (this.src[this.pos] === ')') {
      this.pos++
      return args
    }
    while (this.pos < this.src.length) {
      args.push(this.parseExpression())
      this.skipWs()
      if (this.src[this.pos] === ',') {
        this.pos++
        this.skipWs()
        if (this.src[this.pos] === ')') {
          this.pos++
          return args
        }
        continue
      }
      if (this.src[this.pos] === ')') {
        this.pos++
        return args
      }
      throw new Error('Expected ) after arguments')
    }
    return args
  }

  private parsePrimary(): IuiExpr {
    this.skipWs()
    const ch = this.src[this.pos]
    if (!ch) throw new Error('Unexpected end of expression')

    // Embedded JSX element inside expression (e.g. `{cond && <Badge>Hi</Badge>}`)
    if (ch === '<' && this.jsx && /^<(?:[A-Za-z_][A-Za-z0-9_.-]*|>)/.test(this.src.slice(this.pos))) {
      const parsed = this.jsx.parseJsx(this.src, this.pos)
      if (parsed) {
        this.pos = parsed.end
        return { kind: 'jsx', node: parsed.node }
      }
    }

    if (ch === '(') {
      this.pos++
      const inner = this.parseExpression()
      this.skipWs()
      if (this.src[this.pos] === ')') this.pos++
      return inner
    }

    if (ch === '[') return this.parseArray()
    if (ch === '{') return this.parseObject()
    if (ch === '"' || ch === "'") return { kind: 'literal', value: this.readString(ch) }
    if (ch === '`') return this.parseTemplate()

    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(this.src[this.pos + 1] ?? ''))) {
      return { kind: 'literal', value: this.readNumber() }
    }

    if (this.matchKeyword('true')) return { kind: 'literal', value: true }
    if (this.matchKeyword('false')) return { kind: 'literal', value: false }
    if (this.matchKeyword('null')) return { kind: 'literal', value: null }
    if (this.matchKeyword('undefined')) return { kind: 'literal', value: undefined }

    const ident = this.readIdent()
    if (ident) return { kind: 'ident', name: ident }

    throw new Error(`Unexpected token "${ch}"`)
  }

  private parseArray(): IuiExpr {
    this.pos++ // '['
    const items: Array<{ spread: boolean; expr: IuiExpr }> = []
    while (this.pos < this.src.length) {
      this.skipWs()
      if (this.src[this.pos] === ']') {
        this.pos++
        return { kind: 'array', items }
      }
      const spread = this.src.startsWith('...', this.pos)
      if (spread) this.pos += 3
      items.push({ spread, expr: this.parseExpression() })
      this.skipWs()
      if (this.src[this.pos] === ',') {
        this.pos++
        continue
      }
      if (this.src[this.pos] === ']') {
        this.pos++
        return { kind: 'array', items }
      }
      throw new Error('Expected ] in array')
    }
    return { kind: 'array', items }
  }

  private parseObject(): IuiExpr {
    this.pos++ // '{'
    const entries: Array<{ spread: true; expr: IuiExpr } | { spread: false; key: string; expr: IuiExpr }> = []
    while (this.pos < this.src.length) {
      this.skipWs()
      if (this.src[this.pos] === '}') {
        this.pos++
        return { kind: 'object', entries }
      }
      if (this.src.startsWith('...', this.pos)) {
        this.pos += 3
        entries.push({ spread: true, expr: this.parseExpression() })
      } else {
        let key: string
        const ch = this.src[this.pos]
        if (ch === '"' || ch === "'") {
          key = this.readString(ch)
        } else if (ch && /[0-9]/.test(ch)) {
          key = String(this.readNumber())
        } else {
          const id = this.readIdent()
          if (!id) throw new Error('Expected object key')
          key = id
        }
        this.skipWs()
        if (this.src[this.pos] === ':') {
          this.pos++
          entries.push({ spread: false, key, expr: this.parseExpression() })
        } else {
          entries.push({ spread: false, key, expr: { kind: 'ident', name: key } })
        }
      }
      this.skipWs()
      if (this.src[this.pos] === ',') {
        this.pos++
        continue
      }
      if (this.src[this.pos] === '}') {
        this.pos++
        return { kind: 'object', entries }
      }
      throw new Error('Expected } in object')
    }
    return { kind: 'object', entries }
  }

  private parseTemplate(): IuiExpr {
    this.pos++ // '`'
    const quasis: string[] = []
    const exprs: IuiExpr[] = []
    let buf = ''
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!
      if (ch === '\\') {
        buf += this.readEscape()
        continue
      }
      if (ch === '`') {
        this.pos++
        quasis.push(buf)
        return { kind: 'template', quasis, exprs }
      }
      if (ch === '$' && this.src[this.pos + 1] === '{') {
        this.pos += 2
        quasis.push(buf)
        buf = ''
        exprs.push(this.parseExpression())
        this.skipWs()
        if (this.src[this.pos] === '}') this.pos++
        continue
      }
      buf += ch
      this.pos++
    }
    quasis.push(buf)
    return { kind: 'template', quasis, exprs }
  }

  private readString(quote: string): string {
    this.pos++ // opening quote
    let out = ''
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!
      if (ch === '\\') {
        out += this.readEscape()
        continue
      }
      if (ch === quote) {
        this.pos++
        return out
      }
      out += ch
      this.pos++
    }
    return out
  }

  private readEscape(): string {
    this.pos++ // '\\'
    const ch = this.src[this.pos] ?? ''
    this.pos++
    if (ch === 'n') return '\n'
    if (ch === 'r') return '\r'
    if (ch === 't') return '\t'
    return ch
  }

  private readNumber(): number {
    const start = this.pos
    while (this.pos < this.src.length && /[0-9._]/.test(this.src[this.pos]!)) this.pos++
    if (this.src[this.pos] === 'e' || this.src[this.pos] === 'E') {
      this.pos++
      if (this.src[this.pos] === '+' || this.src[this.pos] === '-') this.pos++
      while (this.pos < this.src.length && /[0-9]/.test(this.src[this.pos]!)) this.pos++
    }
    const raw = this.src.slice(start, this.pos).replaceAll('_', '')
    const num = Number(raw)
    if (!Number.isFinite(num)) throw new Error(`Invalid number "${raw}"`)
    return num
  }

  private readIdent(): string | null {
    this.skipWs()
    const start = this.pos
    const first = this.src[start]
    if (!first || !/[a-zA-Z_$]/.test(first)) return null
    this.pos++
    while (this.pos < this.src.length && /[a-zA-Z0-9_$]/.test(this.src[this.pos]!)) this.pos++
    return this.src.slice(start, this.pos)
  }
}

export function parseIuiExpression(source: string, jsx?: JsxSubparser): IuiExpr {
  const parser = new ExprParser(source, 0, jsx)
  return parser.parseExpression()
}

export function parseIuiExpressionAt(
  source: string,
  start: number,
  jsx?: JsxSubparser
): { expr: IuiExpr; end: number } {
  const parser = new ExprParser(source, start, jsx)
  const expr = parser.parseExpression()
  return { expr, end: parser.index }
}

const SAFE_MATH = Object.freeze({
  abs: Math.abs,
  ceil: Math.ceil,
  cos: Math.cos,
  exp: Math.exp,
  floor: Math.floor,
  log: Math.log,
  log10: Math.log10,
  max: Math.max,
  min: Math.min,
  PI: Math.PI,
  E: Math.E,
  pow: Math.pow,
  round: Math.round,
  sign: Math.sign,
  sin: Math.sin,
  sqrt: Math.sqrt,
  tan: Math.tan,
  trunc: Math.trunc
})

const SAFE_OBJECT = Object.freeze({
  keys: (obj: unknown) => (obj && typeof obj === 'object' ? Object.keys(obj) : []),
  values: (obj: unknown) => (obj && typeof obj === 'object' ? Object.values(obj) : []),
  entries: (obj: unknown) => (obj && typeof obj === 'object' ? Object.entries(obj) : [])
})

const SAFE_ARRAY = Object.freeze({
  isArray: Array.isArray,
  from: (value: unknown, mapFn?: (item: unknown, idx: number) => unknown) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      const len = Math.max(0, Math.min(200, Math.floor(value)))
      const out = Array.from({ length: len }, (_, i) => i)
      return mapFn ? out.map(mapFn) : out
    }
    if (value && typeof value === 'object' && 'length' in value) {
      const len = Math.max(0, Math.min(200, Number((value as { length: unknown }).length) || 0))
      const out = Array.from({ length: len }, (_, i) => (value as Record<number, unknown>)[i])
      return mapFn ? out.map(mapFn) : out
    }
    return []
  }
})

const SAFE_NUMBER = Object.assign((v: unknown) => Number(v), {
  isFinite: (v: unknown) => Number.isFinite(v),
  isNaN: (v: unknown) => Number.isNaN(v),
  isInteger: (v: unknown) => Number.isInteger(v),
  parseInt: (v: unknown, radix?: number) => Number.parseInt(String(v), radix),
  parseFloat: (v: unknown) => Number.parseFloat(String(v))
})

const SAFE_GLOBALS: Record<string, unknown> = {
  Math: SAFE_MATH,
  Object: SAFE_OBJECT,
  Array: SAFE_ARRAY,
  Number: SAFE_NUMBER,
  String: (v: unknown) => String(v ?? ''),
  Boolean: (v: unknown) => Boolean(v),
  parseInt: (v: unknown, radix?: number) => Number.parseInt(String(v), radix),
  parseFloat: (v: unknown) => Number.parseFloat(String(v)),
  isNaN: (v: unknown) => Number.isNaN(Number(v)),
  isFinite: (v: unknown) => Number.isFinite(Number(v))
}

const STRING_METHODS = new Set([
  'trim', 'toLowerCase', 'toUpperCase', 'slice', 'substring', 'includes',
  'startsWith', 'endsWith', 'replace', 'replaceAll', 'split', 'padStart',
  'padEnd', 'repeat', 'indexOf', 'at'
])

const NUMBER_METHODS = new Set(['toFixed', 'toPrecision', 'toLocaleString', 'toString'])

const ARRAY_METHODS = new Set([
  'slice', 'concat', 'includes', 'indexOf', 'join', 'flat', 'at',
  'map', 'filter', 'find', 'findIndex', 'some', 'every', 'reduce', 'sort', 'reverse'
])

interface EvalBudget {
  steps: number
  depth: number
}

function tick(budget: EvalBudget): void {
  if (++budget.steps > MAX_STEPS) throw new Error('Evaluation step limit exceeded')
}

function callSafeMethod(
  target: unknown,
  prop: string,
  args: unknown[],
  budget: EvalBudget
): unknown {
  if (BLOCKED_KEYS.has(prop)) return undefined
  if (typeof target === 'string' && STRING_METHODS.has(prop)) {
    if (prop === 'repeat') {
      const count = Math.max(0, Math.min(200, Math.floor(Number(args[0]) || 0)))
      return target.repeat(count)
    }
    if (prop === 'padStart' || prop === 'padEnd') {
      const len = Math.max(0, Math.min(500, Math.floor(Number(args[0]) || 0)))
      const fill = args[1] === undefined ? undefined : String(args[1]).slice(0, 64)
      return prop === 'padStart' ? target.padStart(len, fill) : target.padEnd(len, fill)
    }
    const fn = (String.prototype as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]
    return typeof fn === 'function' ? fn.apply(target, args) : undefined
  }
  if (typeof target === 'number' && NUMBER_METHODS.has(prop)) {
    const fn = (Number.prototype as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]
    return typeof fn === 'function' ? fn.apply(target, args) : undefined
  }
  if (Array.isArray(target) && ARRAY_METHODS.has(prop)) {
    // Non-mutating wrappers for sort/reverse so state arrays are never mutated in place.
    if (prop === 'sort') {
      const copy = [...target]
      const cmp = typeof args[0] === 'function' ? (args[0] as (a: unknown, b: unknown) => number) : undefined
      return cmp ? copy.sort(cmp) : copy.sort()
    }
    if (prop === 'reverse') return [...target].reverse()
    if (prop === 'map' || prop === 'filter' || prop === 'find' || prop === 'findIndex' || prop === 'some' || prop === 'every') {
      const cb = args[0]
      if (typeof cb !== 'function') return prop === 'map' || prop === 'filter' ? [] : undefined
      const limited = target.slice(0, 200)
      const wrapped = (item: unknown, idx: number) => {
        tick(budget)
        return (cb as (...a: unknown[]) => unknown)(item, idx, limited)
      }
      return (limited as unknown as Record<string, (fn: typeof wrapped) => unknown>)[prop]!(wrapped)
    }
    if (prop === 'reduce') {
      const cb = args[0]
      if (typeof cb !== 'function') return undefined
      const limited = target.slice(0, 200)
      const wrapped = (acc: unknown, item: unknown, idx: number) => {
        tick(budget)
        return (cb as (...a: unknown[]) => unknown)(acc, item, idx, limited)
      }
      return args.length >= 2 ? limited.reduce(wrapped, args[1]) : limited.reduce(wrapped)
    }
    const fn = (Array.prototype as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]
    return typeof fn === 'function' ? fn.apply(target, args) : undefined
  }
  if (target && (typeof target === 'object' || target === SAFE_NUMBER)) {
    const rec = target as unknown as Record<string, unknown>
    if (Object.hasOwn(rec, prop) && typeof rec[prop] === 'function') {
      return (rec[prop] as (...a: unknown[]) => unknown).apply(target, args)
    }
  }
  return undefined
}

function evalStatements(
  stmts: readonly IuiStmt[],
  scope: Record<string, unknown>,
  budget: EvalBudget
): { returned: boolean; value: unknown } {
  const local: Record<string, unknown> = { ...scope }
  for (const stmt of stmts) {
    tick(budget)
    if (stmt.kind === 'const') {
      if (!BLOCKED_KEYS.has(stmt.name)) {
        local[stmt.name] = evalExprInner(stmt.init, local, budget)
      }
    } else if (stmt.kind === 'return') {
      return { returned: true, value: stmt.argument ? evalExprInner(stmt.argument, local, budget) : undefined }
    } else if (stmt.kind === 'if') {
      const cond = Boolean(evalExprInner(stmt.test, local, budget))
      const branch = cond ? stmt.consequent : stmt.alternate
      if (branch) {
        const res = evalStatements(branch, local, budget)
        if (res.returned) return res
      }
    } else {
      evalExprInner(stmt.expr, local, budget)
    }
  }
  return { returned: false, value: undefined }
}

function evalExprInner(expr: IuiExpr, scope: Record<string, unknown>, budget: EvalBudget): unknown {
  tick(budget)
  if (++budget.depth > MAX_DEPTH) throw new Error('Evaluation depth limit exceeded')
  try {
    switch (expr.kind) {
      case 'literal':
        return expr.value
      case 'ident':
        if (BLOCKED_KEYS.has(expr.name)) return undefined
        if (Object.hasOwn(scope, expr.name)) return scope[expr.name]
        if (Object.hasOwn(SAFE_GLOBALS, expr.name)) return SAFE_GLOBALS[expr.name]
        return undefined
      case 'template': {
        let out = expr.quasis[0] ?? ''
        for (let i = 0; i < expr.exprs.length; i++) {
          const val = evalExprInner(expr.exprs[i]!, scope, budget)
          out += val == null ? '' : String(val)
          out += expr.quasis[i + 1] ?? ''
        }
        return out
      }
      case 'array': {
        const out: unknown[] = []
        for (const item of expr.items) {
          const val = evalExprInner(item.expr, scope, budget)
          if (item.spread && Array.isArray(val)) out.push(...val)
          else out.push(val)
        }
        return out
      }
      case 'object': {
        const out: Record<string, unknown> = {}
        for (const entry of expr.entries) {
          if (entry.spread) {
            const val = evalExprInner(entry.expr, scope, budget)
            if (val && typeof val === 'object' && !Array.isArray(val)) {
              for (const [k, v] of Object.entries(val)) {
                if (!BLOCKED_KEYS.has(k)) out[k] = v
              }
            }
          } else if (!BLOCKED_KEYS.has(entry.key)) {
            out[entry.key] = evalExprInner(entry.expr, scope, budget)
          }
        }
        return out
      }
      case 'member': {
        const obj = evalExprInner(expr.object, scope, budget)
        if (obj == null) return undefined
        const key = expr.computed
          ? String(evalExprInner(expr.property as IuiExpr, scope, budget))
          : (expr.property as string)
        if (BLOCKED_KEYS.has(key)) return undefined
        if (Array.isArray(obj)) {
          if (key === 'length') return obj.length
          const idx = Number(key)
          return Number.isInteger(idx) ? obj[idx] : undefined
        }
        if (typeof obj === 'string') {
          if (key === 'length') return obj.length
          const idx = Number(key)
          return Number.isInteger(idx) ? obj[idx] : undefined
        }
        if (typeof obj === 'object') {
          const rec = obj as Record<string, unknown>
          return Object.hasOwn(rec, key) ? rec[key] : undefined
        }
        return undefined
      }
      case 'unary': {
        const val = evalExprInner(expr.argument, scope, budget)
        if (expr.op === '!') return !val
        if (expr.op === '-') return -Number(val)
        if (expr.op === 'typeof') return typeof val
        return +Number(val)
      }
      case 'binary': {
        if (expr.op === '&&') {
          const left = evalExprInner(expr.left, scope, budget)
          return left ? evalExprInner(expr.right, scope, budget) : left
        }
        if (expr.op === '||') {
          const left = evalExprInner(expr.left, scope, budget)
          return left ? left : evalExprInner(expr.right, scope, budget)
        }
        if (expr.op === '??') {
          const left = evalExprInner(expr.left, scope, budget)
          return left != null ? left : evalExprInner(expr.right, scope, budget)
        }
        const left = evalExprInner(expr.left, scope, budget)
        const right = evalExprInner(expr.right, scope, budget)
        switch (expr.op) {
          case '+':
            return typeof left === 'string' || typeof right === 'string'
              ? String(left ?? '') + String(right ?? '')
              : Number(left) + Number(right)
          case '-': return Number(left) - Number(right)
          case '*': return Number(left) * Number(right)
          case '/': return Number(right) === 0 ? 0 : Number(left) / Number(right)
          case '%': return Number(right) === 0 ? 0 : Number(left) % Number(right)
          case '**': return Number(left) ** Number(right)
          case '<': return (left as number) < (right as number)
          case '<=': return (left as number) <= (right as number)
          case '>': return (left as number) > (right as number)
          case '>=': return (left as number) >= (right as number)
          case '===': return left === right
          case '!==': return left !== right
          case '==': return left == right
          case '!=': return left != right
        }
        return undefined
      }
      case 'ternary':
        return evalExprInner(expr.test, scope, budget)
          ? evalExprInner(expr.consequent, scope, budget)
          : evalExprInner(expr.alternate, scope, budget)
      case 'call': {
        const args = expr.args.map((arg) => evalExprInner(arg, scope, budget))
        if (expr.callee.kind === 'member') {
          const target = evalExprInner(expr.callee.object, scope, budget)
          if (target == null) return undefined
          const prop = expr.callee.computed
            ? String(evalExprInner(expr.callee.property as IuiExpr, scope, budget))
            : (expr.callee.property as string)
          return callSafeMethod(target, prop, args, budget)
        }
        const fn = evalExprInner(expr.callee, scope, budget)
        if (typeof fn === 'function') return (fn as (...a: unknown[]) => unknown)(...args)
        return undefined
      }
      case 'arrow': {
        const captured = { ...scope }
        return (...callArgs: unknown[]) => {
          const callBudget: EvalBudget = { steps: 0, depth: 0 }
          const nextScope: Record<string, unknown> = { ...captured }
          expr.params.forEach((param, idx) => {
            if (!BLOCKED_KEYS.has(param)) nextScope[param] = callArgs[idx]
          })
          if (Array.isArray(expr.body)) {
            return evalStatements(expr.body, nextScope, callBudget).value
          }
          return evalExprInner(expr.body, nextScope, callBudget)
        }
      }
      case 'jsx': {
        const marker: IuiJsxMarker = { __iuiJsx: true, node: expr.node, scope: { ...scope } }
        return marker
      }
    }
  } finally {
    budget.depth--
  }
}

export function evalIuiExpression(expr: IuiExpr, scope: Record<string, unknown>): unknown {
  try {
    return evalExprInner(expr, scope, { steps: 0, depth: 0 })
  } catch {
    return undefined
  }
}
