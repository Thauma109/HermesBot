import { HERMES_PROFILE_SETTINGS, type HermesSettingValues } from '@shared/hermesSettings'
import { DashboardError, type JsonRecord } from './hermesDashboard'

const fields = HERMES_PROFILE_SETTINGS.flatMap(section => section.fields)
const knownFields = new Map(fields.map(field => [field.key, field]))
const reasoningKey = 'display.show_reasoning'
const cliReasoningKey = 'display.platforms.cli.show_reasoning'

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {}
}

function readPath(config: JsonRecord, path: string): unknown {
  return path.split('.').reduce<unknown>((current, key) => record(current)[key], config)
}

export function profileSettingsFrom(config: JsonRecord): HermesSettingValues {
  const settings: HermesSettingValues = {}
  const vercelRuntime = readPath(config, 'terminal.vercel_runtime')
  for (const field of fields) {
    if (field.key === 'terminal.vercel_image' && typeof vercelRuntime === 'string' && vercelRuntime.trim()) continue
    const value = field.key === reasoningKey
      ? (readPath(config, cliReasoningKey) ?? readPath(config, reasoningKey))
      : readPath(config, field.key)
    if (field.kind === 'boolean' && typeof value === 'boolean') settings[field.key] = value
    if (field.kind === 'text' && typeof value === 'string') settings[field.key] = value
    if (field.kind === 'string-list' && Array.isArray(value) &&
        value.every(entry => typeof entry === 'string' && !/[\r\n\u0000]/.test(entry))) {
      settings[field.key] = value.join('\n')
    }
    if (field.kind === 'choice') {
      if (typeof value === 'string') settings[field.key] = value
      else if (value === null && field.choices.some(([option]) => option === '')) settings[field.key] = ''
    }
    if (field.key === 'agent.reasoning_effort' || field.key === 'delegation.reasoning_effort') {
      if (value === false) settings[field.key] = 'none'
      if (field.key === 'agent.reasoning_effort' && value == null && Object.hasOwn(config, 'agent')) settings[field.key] = ''
    }
    if (field.key === 'stt.provider' && value == null && Object.hasOwn(config, 'stt')) settings[field.key] = ''
    if (field.kind === 'number' && (typeof value === 'number' || (field.nullable && value === null))) {
      settings[field.key] = value
    }
    if (field.key === 'agent.max_turns' && [0, -1, 'none', 'unlimited', 'inf'].includes(value as string | number)) {
      settings[field.key] = null
    }
  }
  return settings
}

export function makeProfileSettingsPatch(before: unknown, draft: unknown, live: HermesSettingValues) {
  const expected = record(before)
  const changes = record(draft)
  const patch: JsonRecord = {}
  const write = (path: string, value: unknown) => {
    const keys = path.split('.')
    const last = keys.pop()!
    let parent = patch
    for (const key of keys) {
      if (!Object.hasOwn(parent, key)) parent[key] = {}
      parent = record(parent[key])
    }
    parent[last] = value
  }

  for (const [key, value] of Object.entries(changes)) {
    const field = knownFields.get(key)
    if (!field || !Object.hasOwn(live, key)) throw new DashboardError('网关未公开此设置')
    if (value === live[key]) continue
    if (expected[key] !== live[key]) throw new DashboardError('此设置已在另一处更新，请刷新后再保存', 409)
    if (field.kind === 'string-list') {
      if (typeof value !== 'string' || value.length > 32_768 || value.includes('\u0000')) {
        throw new DashboardError(field.label + '的值无效')
      }
      const entries = value.split(/\r\n?|\n/).map(entry => entry.trim()).filter(Boolean)
      if (entries.join('\n') !== live[key]) write(key, entries)
      continue
    }
    const valid = field.kind === 'boolean' ? typeof value === 'boolean'
      : field.kind === 'text' ? typeof value === 'string' && value.length <= 4096 && !/[\r\n\u0000]/.test(value)
      : field.kind === 'choice' ? field.choices.some(([option]) => option === value)
      : (field.nullable && value === null) || (typeof value === 'number' && Number.isFinite(value) &&
        (!field.whole || Number.isSafeInteger(value)) && value >= field.min && (field.max === undefined || value <= field.max))
    if (!valid) throw new DashboardError(field.label + '的值无效')
    write(key, value)
    if (key === reasoningKey) write(cliReasoningKey, value)
  }
  return patch
}
