export const MAX_API_TEXT_ATTACHMENT_BYTES = 64 * 1024
const TEXT_LIKE_MIME_RE =
  /^(?:text\/|application\/(?:json|xml|javascript|typescript|x-yaml|yaml|toml|csv|sql|x-sh|x-python|xhtml\+xml)|[^\s;]+\+(?:json|xml)(?:\s*;|$))/i
const BINARY_ATTACHMENT_MIME_RE =
  /^(?:application\/(?:pdf|zip|gzip|x-tar|x-7z-compressed|x-rar-compressed|octet-stream|msword|vnd\.|wasm)|audio\/|video\/|font\/)/i
const TEXT_ATTACHMENT_EXT_RE =
  /\.(?:txt|md|markdown|json|jsonl|csv|tsv|html?|xml|ya?ml|toml|ini|cfg|conf|log|py|js|mjs|cjs|ts|tsx|jsx|css|scss|less|sql|sh|bash|zsh|go|rs|java|c|cc|cpp|h|hpp|rb|php|swift|kt|env|gitignore|dockerfile)$/i

function cleanAttachmentBase64Body(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  let body = trimmed
  if (trimmed.startsWith('data:')) {
    const comma = trimmed.indexOf(',')
    if (comma < 0) return ''
    body = trimmed.slice(comma + 1)
  }
  const normalized = body.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  if (!normalized) return ''
  const rem = normalized.length % 4
  if (rem === 2) return `${normalized}==`
  if (rem === 3) return `${normalized}=`
  return normalized
}

interface ApiFile { name: string; mimeType?: string; dataBase64?: string }

export function apiFileContent(file: ApiFile) {
  const name = file.name.trim()
  const mime = file.mimeType?.trim() ?? ''
  const b64 = cleanAttachmentBase64Body(file.dataBase64 || '')
  if (!b64) {
    return { kind: 'missing' as const }
  }
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  const totalBytes = Math.max(0, Math.floor((b64.length * 3) / 4) - padding)
  const lowerMime = mime.toLowerCase()
  const textCandidate =
    TEXT_LIKE_MIME_RE.test(lowerMime) ||
    ((!lowerMime || lowerMime === 'application/octet-stream') && TEXT_ATTACHMENT_EXT_RE.test(name)) ||
    (!BINARY_ATTACHMENT_MIME_RE.test(lowerMime) && TEXT_ATTACHMENT_EXT_RE.test(name))

  if (textCandidate) {
    const maxB64Chars = Math.ceil((MAX_API_TEXT_ATTACHMENT_BYTES + 16) / 3) * 4
    try {
      const prefix = atob(b64.slice(0, maxB64Chars))
      const rawBytes = Uint8Array.from(prefix, char => char.charCodeAt(0))
      const truncated = totalBytes > MAX_API_TEXT_ATTACHMENT_BYTES
      const preview = rawBytes.subarray(0, MAX_API_TEXT_ATTACHMENT_BYTES)
      const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(preview, { stream: truncated })
      if (!/[\x00-\x08\x0e-\x1f]/.test(decoded)) {
        return { kind: 'text' as const, decoded, truncated, totalBytes }
      }
    } catch { /* Non-text and malformed data are represented by a file description. */ }
  }
  return { kind: 'metadata' as const, totalBytes }
}
