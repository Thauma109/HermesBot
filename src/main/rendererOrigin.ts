export function isAllowedRendererOrigin(
  rawOriginOrUrl: string | undefined,
  opts: { isPackaged: boolean; devRendererUrl?: string }
): boolean {
  if (typeof rawOriginOrUrl !== 'string') return false
  const trimmed = rawOriginOrUrl.trim()
  if (!trimmed) return false
  if (trimmed === 'file://' || trimmed === 'file:///') return true
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'file:') return parsed.hostname === ''
    if (!opts.isPackaged && opts.devRendererUrl) {
      const devOrigin = new URL(opts.devRendererUrl).origin
      return devOrigin !== 'null' && parsed.origin === devOrigin
    }
  } catch {
    return false
  }
  return false
}
