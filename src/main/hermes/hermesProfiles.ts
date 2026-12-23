import { createHash } from 'node:crypto'
import type { HermesFaceRevisions, HermesProfileView, HermesShapeHead } from '@shared/ipc'
import { arr, DashboardError, obj as object, str, type DashboardSocket, type JsonRecord } from './hermesDashboard'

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
const hqSessionsNamespace = 'hermes-hq-sync.sessions'
const MAX_BOT_GROUP_NAME_LENGTH = 64

function sectionIdForName(name: string): string {
  return 'sec-' + createHash('sha256').update(name.trim().toLowerCase()).digest('hex').slice(0, 12)
}

function profileBotGroup(meta: JsonRecord): string | undefined {
  const sectionId = text(meta.sectionId)
  if (sectionId && sectionId !== 'hermes-hq-pinned') {
    const sectionName = text(meta.sectionName)
    if (sectionName && sectionName !== 'Pinned') {
      return sectionName.slice(0, MAX_BOT_GROUP_NAME_LENGTH)
    }
  } else if (!sectionId) {
    const sectionName = text(meta.sectionName)
    if (sectionName && sectionName !== 'Pinned') {
      return sectionName.slice(0, MAX_BOT_GROUP_NAME_LENGTH)
    }
  }
  // If pinned in Hermes HQ, inspect pinnedFrom so the bot stays organized in its underlying section.
  const pinnedFrom = meta.pinnedFrom
  if (typeof pinnedFrom === 'string') {
    const name = text(pinnedFrom)
    if (name && name !== 'Pinned') return name.slice(0, MAX_BOT_GROUP_NAME_LENGTH)
  } else if (pinnedFrom && typeof pinnedFrom === 'object' && !Array.isArray(pinnedFrom)) {
    const pf = object(pinnedFrom)
    const name = text(pf.sectionName || pf.name)
    if (name && name !== 'Pinned') return name.slice(0, MAX_BOT_GROUP_NAME_LENGTH)
  }
  return undefined
}

function readBotGroupOrder(rows: ReadonlyMap<string, JsonRecord>): string[] | undefined {
  const owner = rows.get('default')
  if (!owner) return undefined
  const sessionsSync = object(object(owner.ui_meta)[hqSessionsNamespace])
  const order = arr(object(sessionsSync.data).botGroupOrder)
    .map(item => text(item).slice(0, MAX_BOT_GROUP_NAME_LENGTH))
    .filter(Boolean)
  if (!order.length) return undefined
  return [...new Set(order)]
}

export async function setDashboardProfileGroup(
  link: Pick<DashboardSocket, 'call'>,
  profileName: string,
  group: string | null
): Promise<{ profile: string; group: string | null; desktopRevision?: number }> {
  const cleanGroup = group ? text(group).slice(0, MAX_BOT_GROUP_NAME_LENGTH) || null : null
  for (let attempt = 0; attempt < 2; attempt++) {
    const { profiles } = await link.call('profiles.list', { include_sessions: false })
    if (!Array.isArray(profiles)) throw new DashboardError('网关没有返回 Profile 列表')
    const allRows = profiles.map(object)
    const target = allRows.find(row => text(row.name) === profileName)
    if (!target) throw new DashboardError('网关上未找到该 Bot Profile', 404)

    // Reuse an existing sectionId if another profile already uses the same sectionName.
    let targetSectionId: string | null = null
    if (cleanGroup) {
      const lower = cleanGroup.toLowerCase()
      for (const row of allRows) {
        const meta = object(object(row.ui_meta)[desktopNamespace])
        const existingId = text(meta.sectionId)
        const existingName = text(meta.sectionName)
        if (existingId && existingId !== 'hermes-hq-pinned' && existingName.toLowerCase() === lower) {
          targetSectionId = existingId
          break
        }
      }
      targetSectionId ??= sectionIdForName(cleanGroup)
    }

    const existingMeta = object(object(target.ui_meta)[desktopNamespace])
    const expectedRevision = Number(object(target.ui_meta_revisions)[desktopNamespace]) || 0
    const isHqPinned = existingMeta.pinned === true || text(existingMeta.sectionId) === 'hermes-hq-pinned'
    // Never touch `group` / `groups`: Hermes HQ uses those for Group Chats, whereas
    // sidebar Bot sections are stored in `sectionId` / `sectionName` (and `pinnedFrom` when pinned).
    const nextMeta: JsonRecord = isHqPinned
      ? {
          ...existingMeta,
          pinnedFrom: cleanGroup ? { sectionId: targetSectionId, sectionName: cleanGroup } : null
        }
      : {
          ...existingMeta,
          sectionId: targetSectionId,
          sectionName: cleanGroup
        }
    try {
      const result = await link.call('profiles.configure', {
        name: profileName,
        ui_meta: { [desktopNamespace]: nextMeta },
        ui_meta_expected_revisions: { [desktopNamespace]: expectedRevision }
      })
      const appliedRevisions = object(result?.ui_meta_revisions)
      const nextRev = Number(appliedRevisions[desktopNamespace])
      return {
        profile: profileName,
        group: cleanGroup,
        desktopRevision: Number.isFinite(nextRev) && nextRev > 0 ? nextRev : expectedRevision + 1
      }
    } catch (error) {
      const isConflict =
        error instanceof DashboardError &&
        (error.status === 409 || error.code === 'revision_conflict' || /revision|conflict/i.test(error.message))
      if (isConflict && attempt === 0) continue
      throw error
    }
  }
  throw new DashboardError('同步 Bot 分组失败，请重试', 409)
}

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
  const botGroupOrder = readBotGroupOrder(rows)
  const result: Omit<HermesProfileView, 'accountId' | 'group'>[] = []
  for (const [profile, row] of rows) {
    if (include && !include.has(profile)) continue
    const ui = object(row.ui_meta)
    const { title, shape, color, meta } = appearance(row, profile)
    const dispatch = ui[dispatchNamespace]
    const head = shapeHead(dispatch, meta)
    const botGroup = profileBotGroup(meta)
    result.push({
      profile,
      appearanceRevisions: revisionsFor(row),
      model: text(row.model) || undefined,
      provider: text(row.provider) || undefined,
      title,
      color,
      shape,
      animated: true,
      head,
      ...(botGroup ? { botGroup } : {}),
      ...(profile === 'default' && botGroupOrder ? { botGroupOrder } : {})
    })
  }
  return result
}
