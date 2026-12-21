const silenceMarkers = [
  '[SILENT]', 'SILENT', 'NO_REPLY', 'NO REPLY', '[静默]', '静默', '[沉默]', '沉默', '[审核]', '审核'
]

function silenceCandidate(text: string): string {
  if (text.length > 64) return ''
  return text.replace(/\p{Cf}/gu, '').trim()
    .replace(/^[^\P{P}\[\]]+|[^\P{P}\[\]]+$/gu, '').trim()
    .replace(/\s+/g, ' ').replace(/^\[\s+/, '[').replace(/\s+\]$/, ']').toUpperCase()
}

export function isHermesSilenceMarker(text: string): boolean {
  return silenceMarkers.includes(silenceCandidate(text.trim()))
}

export function visibleHermesReplyText(text: string, streaming = false): string {
  const trimmed = text.trimEnd()
  const lastLine = trimmed.lastIndexOf('\n')
  const candidate = silenceCandidate(trimmed.slice(lastLine + 1).trim())
  if (!candidate) return text
  const hide = streaming ? silenceMarkers.some(marker => marker.startsWith(candidate)) : silenceMarkers.includes(candidate)
  return hide ? trimmed.slice(0, Math.max(0, lastLine)).trimEnd() : text
}

export interface HermesBotAuthor {
  id?: string
  name: string
  handle?: string
  connection?: string
  isBot: true
}

const MAX_RELAY_HEADER_SCAN = 1024
const MAX_RELAY_AUTHOR_LENGTH = 128
const MAX_RELAY_PREVIEW_LENGTH = 2000

const BOT_RELAY_HEADER_RE =
  /^Message from 🤖[ \t]*([^\r\n:]{1,256}?)(?:[ \t]*\(@([^@\s)\r\n]{1,128})(?:@([^)\r\n]{1,256}))?\))?:/iu
const AGENT_RELAY_HEADER_RE =
  /^(?:\[)?Message from agent '([^'\r\n]{1,256})'(?:\])?:?/i

function cleanRelayField(raw: string | undefined, maxLen = MAX_RELAY_AUTHOR_LENGTH): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim()
  if (!cleaned) return undefined
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned
}

function cleanRelayBody(raw: string): string {
  return raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
}

export function isHermesLegacySystemPrompt(text: string): boolean {
  return /^\s*(?:\[System:|\[Background process \S+ heartbeat #\d+ )/.test(text) ||
    /^\s*\[ASYNC DELEGATION BATCH COMPLETE — deleg_[\da-f]+\](?:\r?\n|$)/.test(text) ||
    /^\s*Message from 🤖 [^\r\n]+ \(@hermes\):/u.test(text)
}

export function parseHermesBotRelayPrefix(text: string): { author: HermesBotAuthor; body: string } | undefined {
  if (typeof text !== 'string' || !text) return undefined
  const trimmed = text.trimStart()
  if (!trimmed) return undefined
  const head = trimmed.slice(0, 22).toLowerCase()
  if (!head.startsWith('message from ') && !head.startsWith('[message from ')) return undefined

  const firstNewline = trimmed.indexOf('\n')
  const headerEnd = firstNewline === -1
    ? Math.min(trimmed.length, MAX_RELAY_HEADER_SCAN)
    : Math.min(firstNewline, MAX_RELAY_HEADER_SCAN)
  const headerSlice = trimmed.slice(0, headerEnd).replace(/\r$/, '')

  if (headerSlice.includes(':')) {
    const botMatch = BOT_RELAY_HEADER_RE.exec(headerSlice)
    if (botMatch) {
      const name = cleanRelayField(botMatch[1])
      if (!name) return undefined
      const handle = cleanRelayField(botMatch[2])
      const connection = cleanRelayField(botMatch[3])
      return {
        author: {
          name,
          ...(handle ? { handle } : {}),
          ...(connection ? { connection } : {}),
          isBot: true
        },
        body: cleanRelayBody(trimmed.slice(botMatch[0].length).trimStart())
      }
    }
  }

  const agentMatch = AGENT_RELAY_HEADER_RE.exec(headerSlice)
  if (!agentMatch) return undefined
  const name = cleanRelayField(agentMatch[1])
  if (!name) return undefined
  return {
    author: { name, isBot: true },
    body: cleanRelayBody(trimmed.slice(agentMatch[0].length).trimStart())
  }
}

export function sameBotAuthor(a?: HermesBotAuthor, b?: HermesBotAuthor): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.isBot === b.isBot &&
    a.id === b.id &&
    a.name === b.name &&
    a.handle === b.handle &&
    a.connection === b.connection
  )
}

export function parseHermesStoredRowId(messageId?: string): number | undefined {
  if (typeof messageId !== 'string' || !messageId.startsWith('hermes_')) return undefined
  const raw = messageId.slice('hermes_'.length)
  if (!/^\d+$/.test(raw)) return undefined
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined
}

export function formatHermesBotRelayPreview(text: string): { botAuthor?: HermesBotAuthor; text: string } {
  if (typeof text !== 'string' || !text) return { text: '' }
  const parsed = parseHermesBotRelayPrefix(text)
  const raw = parsed ? parsed.body : text
  const cleaned = cleanRelayBody(raw).trim()
  const limited = cleaned.length > MAX_RELAY_PREVIEW_LENGTH ? cleaned.slice(0, MAX_RELAY_PREVIEW_LENGTH) : cleaned
  return parsed ? { botAuthor: parsed.author, text: limited } : { text: limited }
}

export function formatHermesBotRelaySummary(
  text: string,
  knownAuthor?: HermesBotAuthor
): { botAuthor?: HermesBotAuthor; text: string; labeledText?: string } {
  const parsed = formatHermesBotRelayPreview(text)
  const author = knownAuthor?.isBot ? knownAuthor : parsed.botAuthor
  if (!author?.isBot) return { text: parsed.text }
  return {
    botAuthor: author,
    text: parsed.text,
    labeledText: parsed.text ? `${author.name}: ${parsed.text}` : author.name
  }
}

export function sanitizeHermesRelayPreview(
  raw: string,
  maxLength = 600
): { botAuthor?: HermesBotAuthor; text: string } {
  if (typeof raw !== 'string' || !raw || isHermesLegacySystemPrompt(raw)) return { text: '' }
  const stripped = visibleHermesReplyText(stripHermesInterfaceNote(raw))
  if (!stripped || isHermesLegacySystemPrompt(stripped)) return { text: '' }
  const relay = formatHermesBotRelayPreview(stripped)
  const text = (relay.botAuthor ? relay.text : stripped).trim()
  return {
    ...(relay.botAuthor ? { botAuthor: relay.botAuthor } : {}),
    text: maxLength > 0 && text.length > maxLength ? text.slice(0, maxLength) : text
  }
}

export const HERMES_REDIRECT_LIMIT_TEXT =
  '连续多次追加打断已达单轮重定向上限，本轮已停止；请核对当前会话后再继续发送'

export function stripHermesInterfaceNote(text: string): string {
  const note = /(?:^|\r?\n)\[System: This conversation is now being answered on a different interface: [^\r\n]+ — any earlier interface guidance in this conversation is superseded — follow /.exec(text)
  return note ? text.slice(0, note.index).trimEnd() : text
}
