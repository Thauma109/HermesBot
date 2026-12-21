import { createHash } from 'node:crypto'
import type { HermesFaceRevisions, HermesProfileView, HermesShapeHead } from '@shared/ipc'
import { DashboardError, obj as object, str, type DashboardSocket, type JsonRecord } from './hermesDashboard'

const shapes = ['circle', 'squircle', 'pill', 'triangle', 'hexagon', 'cloud', 'drop']
const text = (value: unknown): string => str(value).trim()

const forms: HermesShapeHead['form'][] = ['round', 'triangle', 'cloud', 'pill', 'star', 'square', 'diamond', 'hexagon', 'blob', 'drop', 'heart']
const colors = ['ink', 'mint', 'paper', 'cobalt', 'slate', 'red']
// The additional named swatches in Hermes HQ's Shape palette, on a light background.
const extendedColors: Record<string, string> = {
  teal: '#057e93', sky: '#2770d9', lilac: '#795cdf', pink: '#cc3582', coral: '#cd422c', peach: '#c15003',
  butter: '#c15003', lime: '#03843c', grass: '#03843c', forest: '#23784e', denim: '#3a5ba8',
  grape: '#7c3aed', plum: '#8a3f96', magenta: '#d91585', rose: '#cc3582', wine: '#b03055',
  caramel: '#8a5638', cocoa: '#8a5638'
}
const desktopShapes: Partial<Record<HermesShapeHead['form'], string>> = {
  round: 'circle', triangle: 'triangle', cloud: 'cloud', pill: 'pill', square: 'squircle', hexagon: 'hexagon',
  blob: 'blob', drop: 'drop'
}

function colorLiteral(value: unknown): string | undefined {
  const color = text(value)
  if (/^(?:#(?:[a-f\d]{3}|[a-f\d]{6}|[a-f\d]{8})|hsl\(\d{1,3} \d{1,3}% \d{1,3}%\))$/i.test(color)) return color
}

function shapeHead(value: unknown, desktop: JsonRecord): HermesShapeHead | undefined {
  const h = object(value)
  const form = forms.find(form => form === h.form)
  const color = text(h.color)
  if (h.theme !== 'shape' || !form) return
  if (colors.includes(color)) return { form, color }
  const desktopForm = text(desktop.shape)
  const mirrorMatches = desktopForm === form || desktopForm === desktopShapes[form]
  const fill = Object.hasOwn(extendedColors, color) ? extendedColors[color]
    : colorLiteral(color) ?? (mirrorMatches ? colorLiteral(desktop.color) : undefined)
  return { form, color: fill ? color : 'ink', ...(fill ? { fill } : {}) }
}

const dispatchNamespace = 'dispatch-head'
const desktopNamespace = 'hermes-bots'

export async function createDashboardProfileBot(link: Pick<DashboardSocket, 'call'>, name: unknown) {
  const title = text(name)
  if (!title || title.length > 40 || /[\u0000-\u001f\u007f]/.test(title)) {
    throw new DashboardError('请输入 1–40 个字符的 Bot 名称')
  }
  const profile = 'bot-' + createHash('sha256').update(title).digest('hex').slice(0, 16)
  try {
    const result = await link.call('profiles.create', {
      name: profile, no_alias: true, share_auth: true, mirror_credentials: false
    })
    if (result.ok !== true || result.name !== profile) throw new DashboardError('网关未确认创建')
  } catch (error) {
    if (error instanceof DashboardError && error.status === -32601) throw new DashboardError('此网关版本不支持新建 Bot', 501)
    if (error instanceof DashboardError && error.status === 4062) throw new DashboardError('网关拒绝创建，可能已存在同名 Bot', 409)
    throw new DashboardError('无法确认 Bot 是否已创建，请先同步网关的 Bot 列表')
  }
  const result = await link.call('profiles.configure', {
    name: profile, ui_meta: { [desktopNamespace]: { title } },
    ui_meta_expected_revisions: { [desktopNamespace]: 0 }
  }).catch(() => undefined)
  return { profile, titleSaved: object(result?.applied).ui_meta === true }
}

function revisionsFor(row: JsonRecord): HermesFaceRevisions | undefined {
  if (row.ui_meta_revisions === undefined) return
  const revisions = object(row.ui_meta_revisions)
  return { head: Number(revisions[dispatchNamespace]) || 0, desktop: Number(revisions[desktopNamespace]) || 0 }
}

function appearance(row: JsonRecord, name: string) {
  const meta = object(object(row.ui_meta)['hermes-bots'])
  let seed = 0
  for (const ch of name) seed = (31 * seed + ch.charCodeAt(0)) >>> 0
  const shape = text(meta.shape).slice(0, 128) || (name === 'default' ? 'squircle' : shapes[seed % shapes.length])
  // Desktop stores both hex swatches and numeric HSL colors. Accept color literals only.
  const fallbackColor = name === 'default' ? '#8b5cf6' : `hsl(${seed % 360} 68% 58%)`
  const color = colorLiteral(meta.color) ?? fallbackColor
  return { title: (text(meta.title) || text(row.bot_title) || text(row.title) || text(row.display_name) || (name === 'default' ? 'Hermes' : '未命名 Bot')).slice(0, 160), shape, color, meta }
}

export async function readDashboardProfiles(link: Pick<DashboardSocket, 'call'>, include?: Set<string>): Promise<Omit<HermesProfileView, 'accountId' | 'group'>[]> {
  const { profiles } = await link.call('profiles.list', { include_sessions: false })
  if (!Array.isArray(profiles) || !profiles.length) throw new DashboardError('网关没有返回可导入的 Profile')
  const rows = new Map<string, JsonRecord>()
  for (const value of profiles) {
    const row = object(value)
    const name = text(row.name)
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new DashboardError('网关返回了无效的 Profile 名称')
    if (rows.has(name)) throw new DashboardError('网关返回了重复的 Profile 名称')
    rows.set(name, row)
  }
  const result: Omit<HermesProfileView, 'accountId' | 'group'>[] = []
  for (const [profile, row] of rows) {
    if (include && !include.has(profile)) continue
    const ui = object(row.ui_meta)
    const { title, shape, color, meta } = appearance(row, profile)
    const dispatch = ui[dispatchNamespace]
    const head = shapeHead(dispatch, meta)
    result.push({ profile, appearanceRevisions: revisionsFor(row), model: text(row.model) || undefined, provider: text(row.provider) || undefined, title, color, shape, animated: true, head })
  }
  return result
}
