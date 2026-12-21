export const DEFAULT_ERROR_MAX_LENGTH = 400
const MIN_EXPLICIT_SECRET_LENGTH = 3

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^/\s@?#"']+@/gi
const BEARER_TOKEN_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi
const AUTH_SCHEME_KV_RE =
  /((?:\\?["'])?\bauthorization\b(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?(?:Bearer|Basic|Token)\s+)[^\s,;}\]"'\\]+/gi
const SK_TOKEN_RE = /\bsk-[A-Za-z0-9._-]{12,}/g
const QUERY_SECRET_RE =
  /([?&](?:code|state|access_token|refresh_token|id_token|api[_-]?key|token|ticket|secret|client_secret|password)=)[^&#\s"'<>)}\]]+/gi

const SECRET_KEY_PATTERN =
  '(?:(?:x-)?api[_\\s-]?key|access[_\\s-]?token|refresh[_\\s-]?token|id[_\\s-]?token|client[_\\s-]?secret|secret[_\\s-]?key|token|password|secret|authorization)'

const ESCAPED_JSON_SECRET_RE = new RegExp(
  `(\\\\"\\b${SECRET_KEY_PATTERN}\\b\\\\"\\s*[:=]\\s*\\\\")[^\\\\"]+((?:\\\\")?)`,
  'gi'
)
const DOUBLE_QUOTED_SECRET_RE = new RegExp(
  `(["']?\\b${SECRET_KEY_PATTERN}\\b["']?\\s*[:=]\\s*")[^"]+("?)`,
  'gi'
)
const SINGLE_QUOTED_SECRET_RE = new RegExp(
  `(["']?\\b${SECRET_KEY_PATTERN}\\b["']?\\s*[:=]\\s*')[^']+('?)`,
  'gi'
)
const UNQUOTED_SECRET_RE = new RegExp(
  `(["']?\\b${SECRET_KEY_PATTERN}\\b["']?\\s*[:=]\\s*)([^\\s,;}\\]"'&#]+)`,
  'gi'
)

function collectSecretCandidates(secrets?: readonly (string | undefined)[]): string[] {
  if (!secrets || secrets.length === 0) return []
  const candidates = new Set<string>()
  for (const raw of secrets) {
    if (typeof raw !== 'string') continue
    const variants = [raw]
    const trimmed = raw.trim()
    if (trimmed && trimmed !== raw) variants.push(trimmed)
    for (const variant of variants) {
      if (variant.length < MIN_EXPLICIT_SECRET_LENGTH) continue
      candidates.add(variant)
      try {
        const encoded = encodeURIComponent(variant)
        if (encoded.length >= MIN_EXPLICIT_SECRET_LENGTH) {
          candidates.add(encoded)
        }
      } catch {
        /* ignore malformed surrogate pairs */
      }
    }
  }
  return [...candidates].sort((a, b) => b.length - a.length)
}

/**
 * Redacts explicit secret values and common credential patterns BEFORE truncating,
 * so long error messages never leak secret prefixes across the truncation boundary.
 */
export function sanitizeErrorDetail(
  raw: string,
  secrets?: readonly (string | undefined)[],
  maxLength = DEFAULT_ERROR_MAX_LENGTH
): string {
  if (typeof raw !== 'string' || !raw) return ''
  let text = raw
  for (const candidate of collectSecretCandidates(secrets)) {
    if (text.includes(candidate)) {
      text = text.split(candidate).join('***')
    }
  }
  text = text
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(URL_USERINFO_RE, '$1***@')
    .replace(BEARER_TOKEN_RE, '$1***')
    .replace(AUTH_SCHEME_KV_RE, '$1***')
    .replace(SK_TOKEN_RE, 'sk-***')
    .replace(QUERY_SECRET_RE, '$1***')
    .replace(ESCAPED_JSON_SECRET_RE, '$1***$2')
    .replace(DOUBLE_QUOTED_SECRET_RE, '$1***$2')
    .replace(SINGLE_QUOTED_SECRET_RE, '$1***$2')
    .replace(UNQUOTED_SECRET_RE, '$1***')
    .trim()

  if (typeof maxLength === 'number' && Number.isFinite(maxLength) && maxLength >= 0) {
    return text.slice(0, Math.floor(maxLength))
  }
  return text
}

export function scrubSecretText(
  raw: string,
  secrets?: readonly (string | undefined)[],
  maxLength = DEFAULT_ERROR_MAX_LENGTH
): string {
  return sanitizeErrorDetail(raw, secrets, maxLength)
}
