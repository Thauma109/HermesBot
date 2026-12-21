// Recognize one simple shell command and its literal stdout redirection. Never evaluate shell text.
export function hermesBackgroundLogPath(command: string | undefined): string | undefined {
  if (!command || command.length > 48_000 || /[\x00-\x08\x0b-\x1f\x7f]/.test(command)) return
  const lines = command.trim().split('\n')
  const start = lines.findIndex(line => line.trim() && !line.trimStart().startsWith('#'))
  if (start < 0 || start !== lines.length - 1) return
  const line = lines[start]!.trimStart()
  if (!/^[\w./-]/.test(line)) return

  // Scan past quoted arguments. A shell program, pipeline, nested expansion, or any
  // other redirection makes this command ineligible.
  let quote = ''
  let offset = 0
  for (; offset < line.length; offset++) {
    const char = line[offset]!
    if (quote) {
      if (char === quote) quote = ''
      else if (quote === '"' && /[\\$`]/.test(char)) return
    } else if (char === "'" || char === '"') {
      quote = char
    } else if (char === '>') {
      break
    } else if (/[;&|(){}<#\\$`]/.test(char)) return
  }
  if (offset === line.length || !/[ \t]/.test(line[offset - 1]!)) return
  const redirect = /^>>?[ \t]*(?:"([^"]+)"|'([^']+)'|([^\s'"]+))(?:[ \t]+2>&1)?$/.exec(line.slice(offset))
  const path = redirect?.[1] ?? redirect?.[2] ?? redirect?.[3]
  if (!path || !path.startsWith('/') || path.length > 4096 || !path.endsWith('.log')) return
  const segments = path.slice(1).split('/')
  if (!segments.every(segment => /^[A-Za-z0-9_-][A-Za-z0-9._ -]*$/.test(segment))) return
  if (segments.some(segment => /(?:^|[._ -])(?:credentials?|secrets?|tokens?|passw(?:or)?ds?|private[-_ ]?keys?)(?:$|[._ -])/i.test(segment))) return
  return path
}
