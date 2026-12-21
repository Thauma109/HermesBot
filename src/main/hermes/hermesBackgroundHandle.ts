import { obj, str, type JsonRecord } from './hermesDashboard'

export const backgroundProcessId = /^proc_[a-f0-9]{12}$/

export function toolObject(value: unknown): JsonRecord {
  if (Array.isArray(value)) value = value.map(item => str(obj(item).text)).join('')
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return {} }
  }
  return obj(value)
}

// Only a structured launch result can establish that a terminal yielded a background process.
export function backgroundHandle(output: unknown): string | undefined {
  const result = toolObject(output)
  const id = str(result.yielded_session_id) || str(result.session_id)
  return backgroundProcessId.test(id) ? id : undefined
}
