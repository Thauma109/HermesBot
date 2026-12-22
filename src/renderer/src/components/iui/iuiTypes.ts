export type IuiTone = 'neutral' | 'accent' | 'positive' | 'warning' | 'danger'

export type IuiNode =
  | { kind: 'element'; tag: string; props: Record<string, IuiPropValue>; children: IuiNode[]; autoClosed?: boolean }
  | { kind: 'text'; value: string }
  | { kind: 'expr'; expr: IuiExpr }

export type IuiPropValue =
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'expr'; expr: IuiExpr }

export type IuiExpr =
  | { kind: 'literal'; value: string | number | boolean | null | undefined }
  | { kind: 'ident'; name: string }
  | { kind: 'template'; quasis: string[]; exprs: IuiExpr[] }
  | { kind: 'array'; items: Array<{ spread: boolean; expr: IuiExpr }> }
  | { kind: 'object'; entries: Array<{ spread: true; expr: IuiExpr } | { spread: false; key: string; expr: IuiExpr }> }
  | { kind: 'member'; object: IuiExpr; property: string | IuiExpr; computed: boolean; optional: boolean }
  | { kind: 'unary'; op: '-' | '+' | '!' | 'typeof'; argument: IuiExpr }
  | {
      kind: 'binary'
      op: '+' | '-' | '*' | '/' | '%' | '**' | '<' | '<=' | '>' | '>=' | '===' | '!==' | '==' | '!=' | '&&' | '||' | '??'
      left: IuiExpr
      right: IuiExpr
    }
  | { kind: 'ternary'; test: IuiExpr; consequent: IuiExpr; alternate: IuiExpr }
  | { kind: 'call'; callee: IuiExpr; args: IuiExpr[]; optional: boolean }
  | { kind: 'arrow'; params: string[]; body: IuiExpr | IuiStmt[] }
  | { kind: 'jsx'; node: IuiNode }

export type IuiStmt =
  | { kind: 'const'; name: string; init: IuiExpr }
  | { kind: 'return'; argument?: IuiExpr }
  | { kind: 'expr'; expr: IuiExpr }
  | { kind: 'if'; test: IuiExpr; consequent: IuiStmt[]; alternate?: IuiStmt[] }

export interface IuiStateDecl {
  name: string
  setter: string
  initial: IuiExpr
}

export interface IuiDerivedDecl {
  name: string
  expr: IuiExpr
}

export interface IuiDocument {
  stateDecls: IuiStateDecl[]
  derivedDecls: IuiDerivedDecl[]
  nodes: IuiNode[]
  warnings: string[]
  streaming: boolean
}

export interface IuiJsxMarker {
  __iuiJsx: true
  node: IuiNode
  scope: Record<string, unknown>
}

export function isIuiJsxMarker(value: unknown): value is IuiJsxMarker {
  return Boolean(value && typeof value === 'object' && (value as { __iuiJsx?: unknown }).__iuiJsx === true)
}

export function normalizeTone(raw: unknown, fallback: IuiTone = 'neutral'): IuiTone {
  if (typeof raw !== 'string') return fallback
  const value = raw.trim().toLowerCase()
  if (value === 'positive' || value === 'success' || value === 'green' || value === 'good') return 'positive'
  if (value === 'warning' || value === 'warn' || value === 'amber' || value === 'yellow' || value === 'caution') return 'warning'
  if (value === 'danger' || value === 'error' || value === 'destructive' || value === 'red' || value === 'negative') return 'danger'
  if (value === 'accent' || value === 'info' || value === 'primary' || value === 'blue') return 'accent'
  if (value === 'neutral' || value === 'default' || value === 'muted' || value === 'secondary') return 'neutral'
  return fallback
}
