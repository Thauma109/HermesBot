import type { HermesProviderQuota } from '@shared/ipc'

const providerLine = /^Provider: ([\w.-]+)(?: \(([^)]+)\))?$/i

export function parseHermesCatalogQuota(provider: string, usage: unknown): HermesProviderQuota {
  const quota: HermesProviderQuota = { supported: true, provider, windows: [], notes: [] }
  if (!usage || typeof usage !== 'object') return quota
  const { accounts, windows } = usage as { accounts?: unknown; windows?: unknown }
  // The model catalog cannot identify which credential a session uses in a pool.
  if (Array.isArray(accounts) || !Array.isArray(windows)) return quota
  for (const window of windows.slice(0, 40)) {
    if (!window || typeof window !== 'object') continue
    const { label, used_percent: used, resets_at: reset } = window
    if (typeof label !== 'string' || !label.trim() || typeof used !== 'number' || !Number.isFinite(used) || used < 0) continue
    quota.windows.push({ label: label.trim().slice(0, 120), remainingPercent: Math.max(0, 100 - used),
      ...(typeof reset === 'string' && reset.length <= 40 && /^\d{4}-\d{2}-\d{2}T/.test(reset) &&
        Number.isFinite(Date.parse(reset)) && { reset }) })
  }
  if (quota.windows.length) quota.notes.push('来自网关的额度缓存')
  return quota
}

/** The gateway returns its CLI account-usage lines rather than a structured quota response. */
export function parseHermesProviderQuota(lines: unknown): HermesProviderQuota {
  const quota: HermesProviderQuota = { supported: true, windows: [], notes: [] }
  if (!Array.isArray(lines)) return quota
  for (const line of lines.slice(0, 40)) {
    if (typeof line !== 'string') continue
    const text = line.trim().slice(0, 400)
    if (!text || text.startsWith('📈')) continue
    const provider = providerLine.exec(text)
    if (provider) {
      quota.provider = provider[1]
      quota.plan = provider[2]
      continue
    }
    const window = /^([^:]+): (\d+(?:\.\d+)?)% remaining \(\d+(?:\.\d+)?% used\)(?:\s*•\s*(.+))?$/i.exec(text)
    if (!window) {
      quota.notes.push(text)
      continue
    }
    const remainingPercent = Number(window[2])
    if (remainingPercent <= 100) {
      quota.windows.push({ label: window[1]!.trim(), remainingPercent, ...(window[3] && { reset: window[3] }) })
    }
  }
  return quota
}

/** Bare /usage includes session statistics and may also report a separate Nous account. */
export function parseHermesUsageCommand(output: string): HermesProviderQuota {
  const lines = output.split(/\r?\n/).map(line => line.trim())
  const separateAccount = lines.findIndex(line => /^(?:\*\*)?Nous Portal balance\b/i.test(line))
  const sessionLines = separateAccount === -1 ? lines : lines.slice(0, separateAccount)
  const start = sessionLines.findIndex(line => providerLine.test(line))
  if (start === -1) return parseHermesProviderQuota(undefined)
  const end = sessionLines.findIndex((line, index) => index > start && (!line || line.startsWith('📈')))
  return parseHermesProviderQuota(sessionLines.slice(start, end === -1 ? undefined : end))
}
