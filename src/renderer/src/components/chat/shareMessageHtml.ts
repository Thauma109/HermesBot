export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function formatProseHtml(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`\n]+)`/g, (_match, code: string) =>
      `<code class="inline-code">${code.replaceAll('*', '&#42;')}</code>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br />')
}

export function formatMessageHtml(text: string): string {
  const html: string[] = []
  let start = 0
  let open: { marker: string; language: string } | undefined
  const writeCode = (language: string, code: string) => {
    const tag = language ? `<div class="code-lang">${escapeHtml(language)}</div>` : ''
    html.push(`<div class="code-wrap">${tag}<pre><code>${escapeHtml(code)}</code></pre></div>`)
  }
  // Keep original offsets so code retains its indentation, trailing spaces and line endings.
  const fenceLine = /^([^\S\r\n]*)(`{3,}|~{3,})([^\r\n]*)(\r?\n|$)/gm
  for (const match of text.matchAll(fenceLine)) {
    const [line, indent, marker, info, eol] = match
    if (!open) {
      html.push(formatProseHtml(text.slice(start, match.index)))
      open = { marker, language: info.trim().split(/\s+/, 1)[0] ?? '' }
      start = match.index + line.length
    } else if (/^ {0,3}$/.test(indent) && marker[0] === open.marker[0] &&
        marker.length >= open.marker.length && !info.trim()) {
      // Four spaces or a tab are significant code indentation in existing exports.
      writeCode(open.language, text.slice(start, match.index))
      start = match.index + line.length - eol.length
      open = undefined
    }
  }
  if (open) writeCode(open.language, text.slice(start))
  else html.push(formatProseHtml(text.slice(start)))
  return html.join('')
}
