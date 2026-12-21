export function safeExternalHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || /[\x00-\x20\x7f\s]/.test(raw)) return undefined
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (!raw.toLowerCase().startsWith(`${parsed.protocol}//`)) return undefined
  if (!parsed.hostname || parsed.username || parsed.password) return undefined
  const afterScheme = raw.slice(parsed.protocol.length + 2)
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? ''
  if (authority.includes('@')) return undefined
  return parsed.href
}

function isLiteralLoopbackAuthority(authority: string): boolean {
  return /^(127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority)
}

export function parseHermesApiUrl(input: string): URL {
  if (/[\x00-\x20\x7f\\]/.test(input)) throw new Error('Hermes API Server 地址格式无效')
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(input)?.[1]
  if (!authority) throw new Error('Hermes API Server 地址格式无效')

  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new Error('Hermes API Server 地址格式无效')
  }
  if (url.username || url.password) throw new Error('请在单独的 API Key 字段填写凭据')
  if (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && isLiteralLoopbackAuthority(authority))) {
    throw new Error('Hermes API Server 需要 HTTPS，仅本机 127.0.0.1 或 [::1] 可用 HTTP')
  }
  return url
}

/** Default remote addresses to HTTPS and preserve the gateway's profile prefix. */
export function normalizeHermesBaseUrl(raw: string): string {
  const input = (raw ?? '').trim()
  if (!input) throw new Error('请输入 Hermes API Server 地址')
  const scheme = isLiteralLoopbackAuthority(input.split(/[/?#]/, 1)[0] ?? '') ? 'http' : 'https'
  const url = parseHermesApiUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `${scheme}://${input}`)
  const path = url.pathname
    .replace(/\/+$/, '')
    .replace(/\/v1(?:\/chat\/completions)?$/i, '')
    .replace(/\/+$/, '')
  return url.origin + path
}
