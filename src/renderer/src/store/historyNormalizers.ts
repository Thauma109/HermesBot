import { shallow } from 'zustand/shallow'
import { sameBotAuthor } from '@shared/hermesChatVisibility'
import type { IncomingMessage } from '@adapters/types'
import type { Bot, ChatMediaPart, ChatMessage } from '@/types'
import { HERMES_PARTIAL_REPLY_TEXT, isSteerDeliveryNotice, isUnsentPrompt, SEND_STILL_PENDING_TEXT } from './delivery'
import { messageOutboundText } from './hermesMessageText'

type AssistantHistoryRow = Pick<ChatMessage, 'id' | 'text' | 'createdAt' | 'tools' | 'media' | 'hermesSteer' | 'botAuthor' | 'botReplyTo' | 'relayRound' | 'systemNotice'> & {
  role: 'user' | 'assistant'
  submissionId?: string
}

export function hermesHistory(data: unknown, botId: string, accountId: string): ChatMessage[] | undefined {
  if (!Array.isArray(data)) return
  return (data as AssistantHistoryRow[]).map((row) => ({
    id: row.id,
    botId,
    accountId,
    role: row.role === 'user' ? 'user' : 'bot',
    text: row.text,
    createdAt: row.createdAt,
    delivery: row.role === 'user' ? 'sent' : undefined,
    ...(row.submissionId ? { hermesSubmissionId: row.submissionId } : {}),
    ...(row.hermesSteer ? { hermesSteer: true } : {}),
    ...(row.botAuthor ? { botAuthor: row.botAuthor } : {}),
    ...(row.botReplyTo ? { botReplyTo: row.botReplyTo } : {}),
    ...(row.relayRound ? { relayRound: row.relayRound } : {}),
    ...(row.systemNotice ? { systemNotice: row.systemNotice } : {}),
    ...(row.tools?.length ? { tools: row.tools } : {}),
    ...(row.media?.length ? { media: row.media } : {})
  }))
}

/** Merge by path, keeping the previous array when incoming media adds no information. */
function prevMediaMerge(
  prev: ChatMediaPart[] | undefined,
  incoming: ChatMediaPart[] | undefined
): ChatMediaPart[] | undefined {
  if (!incoming?.length) return prev
  if (!prev?.length) return incoming
  const out = [...prev]
  const byPath = new Map<string, number>()
  for (let i = 0; i < out.length; i += 1) {
    byPath.set(out[i]!.path, i)
  }
  let changed = false
  for (const part of incoming) {
    const idx = byPath.get(part.path)
    if (idx === undefined) {
      byPath.set(part.path, out.length)
      out.push(part)
      changed = true
    } else {
      const cur = out[idx]!
      const nextKind = cur.kind === 'image' || part.kind === 'image' ? 'image' : cur.kind
      const nextName = cur.name || part.name
      const nextMime = cur.mimeType || part.mimeType
      const sizeLabel = cur.sizeLabel ?? part.sizeLabel
      const nextImgId = cur.imageId || part.imageId
      if (
        nextKind !== cur.kind ||
        nextName !== cur.name ||
        nextMime !== cur.mimeType || sizeLabel !== cur.sizeLabel ||
        nextImgId !== cur.imageId
      ) {
        out[idx] = {
          ...cur,
          kind: nextKind,
          name: nextName,
          mimeType: nextMime,
          ...(sizeLabel && { sizeLabel }),
          imageId: nextImgId
        }
        changed = true
      }
    }
  }
  return changed ? out : prev
}

function isOmittedPlaceholderText(text: string): boolean {
  return text.startsWith('[消息内容较大') || text.startsWith('[Message body omitted')
}

export function mergeIncomingReply(
  prev: ChatMessage | undefined,
  incoming: IncomingMessage,
  bot: Pick<Bot, 'id'>,
  authoritative: boolean
): ChatMessage {
  const text = authoritative
    ? incoming.text
    : incoming.text && (!prev?.text || !isOmittedPlaceholderText(incoming.text))
      ? incoming.text
      : prev?.text ?? ''
  const renderKey = prev?.renderKey && prev.renderKey !== incoming.id ? prev.renderKey : undefined
  const message: ChatMessage = {
    id: incoming.id,
    ...(renderKey ? { renderKey } : {}),
    botId: bot.id,
    accountId: incoming.accountId,
    role: 'bot',
    text,
    createdAt: prev?.createdAt ?? incoming.createdAt,
    tools: incoming.tools?.length ? incoming.tools : prev?.tools,
    media: prevMediaMerge(prev?.media, incoming.media)
  }
  return message
}

export function sameChatMessage(previous: ChatMessage, message: ChatMessage): boolean {
  return shallow(previous, message)
}

// History comes across IPC as new objects even when the stored rows are identical.
function sameHistoryValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length &&
      left.every((item, index) => sameHistoryValue(item, right[index]))
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' || Array.isArray(right)) return false
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  return Object.keys(a).every(key => sameHistoryValue(a[key], b[key])) &&
    Object.keys(b).every(key => a[key] !== undefined || b[key] === undefined)
}

type ReplyDelta = Pick<ChatMessage, 'text' | 'tools' | 'media'>

export function mergeReplyDelta(prev: ChatMessage, delta: ReplyDelta, finalized: boolean, authoritative = false): ChatMessage {
  // Reconnect can send shorter snapshots. An omitted-body placeholder may be replaced by real text.
  const canReplaceText = delta.text && (
    (!finalized && (authoritative || delta.text.length >= prev.text.length)) ||
    (isOmittedPlaceholderText(prev.text) && !isOmittedPlaceholderText(delta.text))
  )
  const text = canReplaceText ? delta.text : prev.text
  const tools = delta.tools?.length && !sameHistoryValue(prev.tools, delta.tools) ? delta.tools : prev.tools
  const media = prevMediaMerge(prev.media, delta.media)
  if (text === prev.text && tools === prev.tools && media === prev.media) {
    return prev
  }
  return { ...prev, text, tools, media }
}

/** Keep the gateway transcript sequence and insert local-only messages at their neighboring history rows. */
function mergeHermesOrder(
  history: ChatMessage[],
  existing: ChatMessage[],
  kept: ChatMessage[],
  historyIndexByLocalId: Map<string, number>
): ChatMessage[] {
  const keptIds = new Set(kept.map(message => message.id))
  const beforeNext = new Array<number>(existing.length)
  let next = history.length
  for (let i = existing.length - 1; i >= 0; i--) {
    const anchor = historyIndexByLocalId.get(existing[i]!.id)
    if (anchor !== undefined) next = anchor
    beforeNext[i] = next
  }
  const slots = Array.from({ length: history.length + 1 }, () => [] as ChatMessage[])
  const queued: ChatMessage[] = []
  let afterPrevious = 0
  for (let i = 0; i < existing.length; i++) {
    const message = existing[i]!
    const anchor = historyIndexByLocalId.get(message.id)
    if (anchor !== undefined) {
      afterPrevious = Math.max(afterPrevious, anchor + 1)
      continue
    }
    if (!keptIds.has(message.id)) continue
    if (message.delivery === 'queued') {
      queued.push(message)
      continue
    }
    const nextAnchor = beforeNext[i]!
    let slot = Math.min(afterPrevious, nextAnchor)
    if (nextAnchor < history.length) {
      slot = nextAnchor
    } else {
      while (slot < nextAnchor && history[slot]!.createdAt <= message.createdAt) slot++
      // Unanchored failed sends (such as restored inactiveFailedMessages appended to the tail)
      // should settle at their chronological position rather than staying pinned to the bottom.
      if (message.delivery === 'failed') {
        while (slot > 0 && history[slot - 1]!.createdAt > message.createdAt) slot--
      }
    }
    slots[slot]!.push(message)
  }
  return [...history.flatMap((message, i) => [...slots[i]!, message]), ...slots[history.length]!, ...queued]
}

function combineRedirectedHermesReplies(
  merged: ChatMessage[], history: ChatMessage[], local: ChatMessage[], historyIndexByLocalId: Map<string, number>
): ChatMessage[] {
  const replacements = new Map<string, ChatMessage>()
  const checkpointIds = new Set<string>()
  for (let i = 2; i < local.length; i++) {
    const reply = local[i]!
    if (reply.role !== 'bot' || !reply.text || !local[i - 1]?.hermesRedirect) continue
    let first = i - 1
    while (local[first - 1]?.hermesRedirect) first--
    const prompt = local[first - 1]
    if (prompt?.role !== 'user' || prompt.hermesSteer) continue
    const start = historyIndexByLocalId.get(prompt.id)
    const last = historyIndexByLocalId.get(local[i - 1]!.id)
    if (start === undefined || last === undefined || start >= last) continue
    const next = history.findIndex((row, index) => index > last && row.role === 'user')
    const remote = history.slice(start + 1, next < 0 ? history.length : next)
    const corrections = remote.filter(row => row.role === 'user')
    if (corrections.length !== i - first || corrections.some((row, offset) => {
      const index = historyIndexByLocalId.get(local[first + offset]!.id)
      return index === undefined || history[index]?.id !== row.id
    })) continue
    const segments = remote.filter(row => row.role === 'bot' && row.text.trim())
    const final = segments.at(-1)
    // Preserve the original bubble only when every stored part is proven by
    // the scoped local reply and acknowledged corrections in transcript order.
    if (!final || segments.length < 2 || final !== remote.at(-1) ||
        segments.map(row => row.text.trim()).join('\n\n') !== reply.text.trim()) continue
    const tools = new Map(segments.flatMap(row => row.tools ?? []).map(tool => [tool.id, tool]))
    const media = segments.reduce<ChatMessage['media']>((value, row) => prevMediaMerge(value, row.media), undefined)
    replacements.set(final.id, { ...final, text: reply.text, renderKey: reply.renderKey ?? reply.id,
      ...(tools.size ? { tools: [...tools.values()] } : {}), ...(media?.length ? { media } : {}) })
    for (const segment of segments.slice(0, -1)) checkpointIds.add(segment.id)
    if (reply.id !== final.id) checkpointIds.add(reply.id)
  }
  return replacements.size ? merged.filter(row => !checkpointIds.has(row.id)).map(row => replacements.get(row.id) ?? row) : merged
}

function mediaBasename(value: string): string {
  const clean = value.split(/[?#]/)[0] ?? value
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return slash >= 0 ? clean.slice(slash + 1) : clean
}

// The transcript embeds the quote in the text. Keep the separate local body
// only for a proven echo, including a trimmed attachment-only reply.
function matchesQuotedPrompt(local: ChatMessage, remote: ChatMessage): boolean {
  if (local.role !== 'user' || !local.replyQuote || local.botAuthor ||
      remote.role !== 'user' || remote.botAuthor || remote.replyQuote) return false
  const outbound = messageOutboundText(local)
  return remote.text === outbound || remote.text === outbound.trim()
}

function fastUnchangedHydrated(
  existing: ChatMessage[],
  hydrated: ChatMessage[],
  beforeRequest: ChatMessage[] | undefined,
  preserveOlderPage: boolean
): boolean {
  const offset = existing.length - hydrated.length
  if (offset < 0 || (offset > 0 && !preserveOlderPage)) return false
  if (beforeRequest && beforeRequest !== existing && beforeRequest.length !== existing.length) return false
  const firstE = existing[offset]!
  const firstH = hydrated[0]!
  const lastE = existing[existing.length - 1]!
  const lastH = hydrated[hydrated.length - 1]!
  if (
    firstE.id !== firstH.id || lastE.id !== lastH.id ||
    firstE.accountId !== firstH.accountId || lastE.accountId !== lastH.accountId ||
    firstE.text !== firstH.text || lastE.text !== lastH.text ||
    firstE.createdAt !== firstH.createdAt || lastE.createdAt !== lastH.createdAt ||
    !sameBotAuthor(firstE.botAuthor, firstH.botAuthor) || !sameBotAuthor(lastE.botAuthor, lastH.botAuthor)
  ) {
    return false
  }
  if (offset > 0) {
    const hydratedIds = new Set(hydrated.map((m) => m.id))
    const seenPrefix = new Set<string>()
    for (let i = 0; i < offset; i++) {
      const e = existing[i]!
      if (
        e.accountId !== firstH.accountId ||
        (firstH.agentId && e.agentId && e.agentId !== firstH.agentId) ||
        !e.id.startsWith('hermes_') ||
        hydratedIds.has(e.id) ||
        seenPrefix.has(e.id) ||
        e.hermesInterrupted ||
        e.hermesRedirect ||
        (beforeRequest && beforeRequest !== existing && beforeRequest[i] !== e)
      ) {
        return false
      }
      seenPrefix.add(e.id)
    }
  }
  for (let j = 0; j < hydrated.length; j++) {
    const e = existing[offset + j]!
    const h = hydrated[j]!
    if (
      e.id !== h.id ||
      e.accountId !== h.accountId ||
      e.agentId !== h.agentId ||
      e.role !== h.role ||
      e.hermesQuoteSeparated !== h.hermesQuoteSeparated ||
      e.text !== h.text ||
      e.createdAt !== h.createdAt ||
      e.hermesInterrupted ||
      e.hermesRedirect ||
      e.error !== undefined ||
      e.delivery !== h.delivery ||
      Boolean(e.hermesSteer) !== Boolean(h.hermesSteer) ||
      !sameBotAuthor(e.botAuthor, h.botAuthor) ||
      !sameHistoryValue(e.botReplyTo, h.botReplyTo) ||
      !sameHistoryValue(e.relayRound, h.relayRound) ||
      !sameHistoryValue(e.systemNotice, h.systemNotice) ||
      (beforeRequest && beforeRequest !== existing && beforeRequest[offset + j] !== e) ||
      (h.tools?.length ? !sameHistoryValue(e.tools, h.tools) : Boolean(e.tools?.length && h.tools && !sameHistoryValue(e.tools, h.tools))) ||
      prevMediaMerge(e.media, h.media) !== e.media
    ) {
      return false
    }
  }
  return true
}

function ordinaryReply(row: ChatMessage) {
  return row.role === 'bot' && !row.systemNotice && !row.botAuthor && !row.botReplyTo && row.relayRound?.direction !== 'received'
}

type PartialTurnIdentity = { kind: 'active' | 'settled'; sessionId: string; replyId: string }

function partialTurnIdentity(row: ChatMessage, sessionId?: string): PartialTurnIdentity | undefined {
  if (row.role !== 'user' || row.hermesSteer || row.botAuthor) return
  if (row.hermesInterrupted && row.delivery === 'no-reply') {
    if (sessionId !== undefined && row.hermesInterrupted.sessionId !== sessionId) return
    return { kind: 'active', sessionId: row.hermesInterrupted.sessionId, replyId: row.hermesInterrupted.replyId }
  }
  if (row.hermesSettledPartial) {
    if (sessionId !== undefined && row.hermesSettledPartial.sessionId !== sessionId) return
    return { kind: 'settled', sessionId: row.hermesSettledPartial.sessionId, replyId: row.hermesSettledPartial.replyId }
  }
}

function ordinaryUserPrompt(row: ChatMessage) {
  return row.role === 'user' && !row.systemNotice && !row.hermesSteer && !row.botAuthor && row.delivery !== 'queued' && row.delivery !== 'failed'
}

function interruptedReplyIds(rows: ChatMessage[], mode: 'active' | 'all' = 'active', sessionId?: string) {
  const ids = new Set<string>()
  for (const row of rows) {
    const id = partialTurnIdentity(row, sessionId)
    if (id && (mode === 'all' || id.kind === 'active')) ids.add(id.replyId)
  }
  if (!ids.size) return ids
  // A reconciled stream keeps its ID as the final segment's render key.
  // Short polls must not discard earlier contiguous segments of this turn.
  let streamId: string | undefined
  for (const [index, row] of rows.entries()) {
    if (row.role === 'user' && !row.hermesSteer) {
      const id = partialTurnIdentity(row, sessionId)
      streamId = id && (mode === 'all' || id.kind === 'active') ? id.replyId : undefined
    }
    if (row.role !== 'bot' || !row.renderKey || !ids.has(row.renderKey)) continue
    ids.add(row.id)
    if (row.renderKey === streamId) {
      for (let j = index - 1; j >= 0 && ordinaryReply(rows[j]!); j--) ids.add(rows[j]!.id)
    }
  }
  return ids
}

function settledReplyOwners(rows: ChatMessage[], sessionId?: string) {
  const owners = new Map<string, ChatMessage>()
  const byReplyId = new Map<string, ChatMessage>()
  for (const row of rows) {
    const id = partialTurnIdentity(row, sessionId)
    if (id?.kind === 'settled') {
      byReplyId.set(id.replyId, row)
      owners.set(id.replyId, row)
    }
  }
  if (!byReplyId.size) return owners
  let currentPrompt: ChatMessage | undefined
  let currentReplyId: string | undefined
  for (const [index, row] of rows.entries()) {
    if (row.role === 'user' && !row.hermesSteer) {
      const id = partialTurnIdentity(row, sessionId)
      currentPrompt = id?.kind === 'settled' ? row : undefined
      currentReplyId = id?.kind === 'settled' ? id.replyId : undefined
    }
    if (row.role !== 'bot' || !row.renderKey) continue
    const owner = byReplyId.get(row.renderKey)
    if (!owner) continue
    owners.set(row.id, owner)
    if (currentPrompt && row.renderKey === currentReplyId) {
      for (let j = index - 1; j >= 0 && ordinaryReply(rows[j]!); j--) owners.set(rows[j]!.id, currentPrompt)
    }
  }
  return owners
}

// Dashboard joins sealed segments with blank lines. A poll can end partway
// through the last segment. Keep the whole remaining live suffix on that row.
function interruptedTail(text: string, first: ChatMessage, replies: ChatMessage[], history: ChatMessage[]) {
  if (!text.startsWith(first.text + '\n\n')) return
  const start = history.indexOf(first)
  const offset = replies.indexOf(first)
  let body = text.slice(first.text.length + 2)
  let tail: { row: ChatMessage; body: string; start: number; end: number } | undefined
  for (let i = 1; i < replies.length - offset; i++) {
    const next = replies[offset + i]!
    if (!body.trim() || next !== history[start + i] || !next.text.trim()) break
    if (!next.text.startsWith(body) && !body.startsWith(next.text)) break
    tail = { row: next, body, start, end: start + i }
    if (!body.startsWith(next.text + '\n\n')) break
    body = body.slice(next.text.length + 2)
  }
  return tail
}

// A stream and its final frame can both repeat tools and files already
// attached to earlier rows. Keep that metadata on the row that owns it.
function tailPayload<T extends Pick<ChatMessage, 'text' | 'tools' | 'media'>>(source: T, text: string, sealed: ChatMessage[]): T {
  const tools = new Set(sealed.flatMap(row => row.tools?.map(tool => tool.id) ?? []))
  const media = new Set(sealed.flatMap(row => row.media?.map(part => part.path) ?? []))
  return { ...source, text,
    tools: source.tools?.filter(tool => !tools.has(tool.id)),
    media: source.media?.filter(part => !media.has(part.path)) }
}

// Called only for a terminal event matched to this interrupted request.
// Only strip a complete, contiguous prefix belonging to the same prompt.
export function interruptedFinalPayload(incoming: IncomingMessage, rows: ChatMessage[], prompt: ChatMessage, replyIndex: number) {
  const start = rows.indexOf(prompt) + 1
  if (!start || start >= replyIndex) return incoming
  const sealed = rows.slice(start, replyIndex)
  if (!sealed.every(row => ordinaryReply(row) && row.accountId === prompt.accountId && row.text.trim())) return incoming
  const prefix = sealed.map(row => row.text).join('\n\n') + '\n\n'
  if (incoming.text.startsWith(prefix)) return tailPayload(incoming, incoming.text.slice(prefix.length), sealed)
  if (prefix.startsWith(incoming.text)) return tailPayload(incoming, '', sealed)
  return incoming
}

/** Merge history while preserving turns that arrived or changed after the request began. */
export function mergeHydratedMessages(
  existing: ChatMessage[],
  hydrated: ChatMessage[],
  beforeRequest?: ChatMessage[],
  preserveHermesOrder = false,
  preserveOlderPage = false,
  options?: { isDelivering?: (id: string) => boolean; replaceNonOverlappingRemote?: boolean; sessionId?: string }
): ChatMessage[] {
  if (hydrated.length === 0) {
    if (!preserveHermesOrder) return existing
    const baseline = beforeRequest && new Set(beforeRequest)
    const activePartialReplyIds = interruptedReplyIds(existing, 'active', options?.sessionId)
    const kept = existing.filter((m) =>
      (baseline && !baseline.has(m)) ||
      activePartialReplyIds.has(m.id) ||
      m.delivery === 'queued' ||
      m.delivery === 'sending' ||
      m.delivery === 'accepted' ||
      m.delivery === 'failed' ||
      m.delivery === 'no-reply' ||
      isSteerDeliveryNotice(m.error) ||
      (!m.id.startsWith('hermes_') && m.role === 'user' && m.delivery !== 'sent')
    )
    return kept.length === existing.length ? existing : kept
  }
  if (!options?.replaceNonOverlappingRemote && fastUnchangedHydrated(existing, hydrated, beforeRequest, preserveOlderPage)) return existing
  const fallbackWindowMs = 15 * 60_000
  const { accountId, agentId } = hydrated[0]!
  // Message identity distinguishes updated turns from the request's original snapshot.
  const baseline = beforeRequest && new Set(beforeRequest)
  const liveIds = new Set<string>()
  const normalizedExisting = existing
    .filter((m) => m.accountId === accountId && (!agentId || !m.agentId || m.agentId === agentId))
    .map((m) => {
      if (baseline && !baseline.has(m)) liveIds.add(m.id)
      return m
    })
  const activePartialReplyIds = interruptedReplyIds(normalizedExisting, 'active', options?.sessionId)
  const protectedReplyIds = interruptedReplyIds(normalizedExisting, 'all', options?.sessionId)
  const settledReplyOwner = settledReplyOwners(normalizedExisting, options?.sessionId)
  const hydratedById = new Map(hydrated.map((m) => [m.id, m]))
  const firstShared = preserveOlderPage && !options?.replaceNonOverlappingRemote
    ? normalizedExisting.findIndex(row => hydratedById.has(row.id))
    : -1
  const existingById = new Map(normalizedExisting.map((m) => [m.id, m]))
  const hydratedPrompts = new Map<string, string>()
  let hydratedPromptId: string | undefined
  const fallbackRows = new Map<string, ChatMessage[]>()
  const fallbackKey = (message: ChatMessage) => {
    // Bot-relay messages must never merge with local optimistic user sends.
    if (message.botAuthor) return
    const names = message.attachments?.map(file => mediaBasename(file.name))
      ?? message.media?.map(part => mediaBasename(part.name || part.path))
    const caption = (message.role === 'user' ? messageOutboundText(message) : message.text).trim()
    if (!caption && !names?.length) return
    return JSON.stringify([message.role, caption, message.role === 'user' ? names ?? [] : []])
  }
  let earliestHydratedTs = Infinity
  let latestHydratedTs = -Infinity
  for (const message of hydratedById.values()) {
    if (preserveHermesOrder) {
      if (hydratedPromptId) hydratedPrompts.set(message.id, hydratedPromptId)
      if (message.role === 'user' && !message.hermesSteer) hydratedPromptId = message.id
    }
    earliestHydratedTs = Math.min(earliestHydratedTs, message.createdAt)
    latestHydratedTs = Math.max(latestHydratedTs, message.createdAt)
    if (existingById.has(message.id)) continue
    const key = fallbackKey(message)
    if (!key) continue
    const matches = fallbackRows.get(key)
    if (matches) matches.push(message)
    else fallbackRows.set(key, [message])
  }
  const keptLocal: ChatMessage[] = []
  const localByHistoryId = new Map<string, ChatMessage>()
  const pairedInterruptedReplies = new Set<string>()
  const retainedPrompts = new Set<ChatMessage>()
  const hydratedList = Array.from(hydratedById.values())
  const hydratedOrdinaryPrompts = hydratedList.filter(ordinaryUserPrompt)
  const sameFollowingPrompt = (localUser: ChatMessage, remoteUser: ChatMessage) => {
    if (localUser.id === remoteUser.id) return true
    const localKey = fallbackKey(localUser)
    if (!localKey || localKey !== fallbackKey(remoteUser)) return false
    return remoteUser.createdAt < 1_000_000_000 || Math.abs(remoteUser.createdAt - localUser.createdAt) < fallbackWindowMs
  }
  const pairInterrupted = (
    prompt: ChatMessage,
    identity: PartialTurnIdentity,
    rawCandidates: ChatMessage[],
    promptIndex: number
  ) => {
    const streamId = identity.replyId
    const local = existingById.get(streamId) ?? normalizedExisting.find(row => row.role === 'bot' && row.renderKey === streamId)
    if (!local || local.role !== 'bot' || (hydratedById.has(local.id) && !local.text.includes('\n\n'))) return
    let candidates = rawCandidates
    let provenBySequence = false
    if (identity.kind === 'settled' && !hydratedById.has(prompt.id)) {
      const localFollowing = normalizedExisting.slice(promptIndex + 1).filter(ordinaryUserPrompt)
      if (localFollowing.length > 0) {
        let bestShared = 0
        let proven: ChatMessage[] = []
        const consistent: ChatMessage[] = []
        for (const candidate of candidates) {
          const pos = hydratedOrdinaryPrompts.indexOf(candidate)
          const remoteFollowing = pos >= 0 ? hydratedOrdinaryPrompts.slice(pos + 1) : []
          const shared = Math.min(remoteFollowing.length, localFollowing.length)
          let ok = true
          for (let k = 0; k < shared; k++) {
            if (!sameFollowingPrompt(localFollowing[k]!, remoteFollowing[k]!)) {
              ok = false
              break
            }
          }
          if (!ok) continue
          consistent.push(candidate)
          if (shared > bestShared) {
            bestShared = shared
            proven = [candidate]
          } else if (shared > 0 && shared === bestShared) {
            proven.push(candidate)
          }
        }
        if (proven.length > 0) {
          candidates = proven
          provenBySequence = proven.length === 1
        } else {
          candidates = consistent
        }
        if (!candidates.length) return
      }
    }
    const promptIds = new Set(candidates.map(row => row.id))
    const replies = hydratedList.filter(remote =>
      ordinaryReply(remote) && !localByHistoryId.has(remote.id) && promptIds.has(hydratedPrompts.get(remote.id) ?? ''))
    // A prompt alone can arrive first. An incompatible answer, however,
    // can mean this poll only contains an older, identically worded turn.
    if (candidates.length === 1 && !replies.some(row => row.text.trim())) return candidates[0]!.id
    // Tool calls can produce several assistant rows. Never consume an
    // unrelated reply just because it was the first one after the prompt.
    const prefixes = replies.filter(row => row.text.trim() &&
      (row.text.startsWith(local.text) || local.text.startsWith(row.text)))
    // Legacy interruptions without the partial-text marker may have a
    // different final body. Retain that fallback for an unambiguous active pair only.
    const legacyPair = identity.kind === 'active' && prompt.error !== HERMES_PARTIAL_REPLY_TEXT &&
      candidates.length === 1 && replies.length === 1
    // A settled partial whose prompt is proven by formal ID or unique following user sequence
    // may accept an in-place non-prefix rewrite when there is a single unambiguous unmatched reply
    // (including a split tool turn whose tail segment changed formal ID and was rewritten).
    const unmatchedReplies = identity.kind === 'settled' &&
      (hydratedById.has(prompt.id) || provenBySequence) &&
      candidates.length === 1 && !hydratedById.has(local.id)
      ? replies.filter(row => {
        const existing = existingById.get(row.id)
        return !existing || (ordinaryReply(existing) && !existing.text.trim() && !protectedReplyIds.has(existing.id) && !liveIds.has(existing.id))
      })
      : []
    const settledCorrection = unmatchedReplies.length === 1 && Boolean(unmatchedReplies[0]!.text.trim())
      ? unmatchedReplies[0]
      : undefined
    // A very short tail can also be a prefix of the first segment. Resolve
    // that tie only inside one prompt, with an exact segment boundary.
    const heads = prefixes.length > 1 && candidates.length === 1
      ? prefixes.filter(row => local.text.startsWith(row.text + '\n\n'))
      : prefixes
    const first = heads.length === 1 ? heads[0] : legacyPair ? replies[0] : settledCorrection
    if (!first || (hydratedById.has(local.id) && first.id !== local.id)) return
    const tail = interruptedTail(local.text, first, replies, hydratedList)
    if (prefixes.length > 1 && !tail) return
    const match = tail?.row ?? first
    if (match.id === local.id) return
    // A previously empty tool row may now carry the matching body. Keep
    // its metadata along with the streamed bubble's identity.
    const prior = existingById.get(match.id)
    if (prior && (!ordinaryReply(prior) || prior.text.trim() || protectedReplyIds.has(prior.id) || liveIds.has(prior.id))) return
    const source = tail ? tailPayload(local, tail.body, hydratedList.slice(tail.start, tail.end)) : local
    localByHistoryId.set(match.id, prior
      ? { ...source, tools: prior.tools ?? source.tools, media: prevMediaMerge(source.media, prior.media) }
      : source)
    pairedInterruptedReplies.add(local.id)
    return hydratedPrompts.get(match.id)
  }
  let localPromptId: string | undefined
  let sawLocalPrompt = false
  for (const [index, localMsg] of normalizedExisting.entries()) {
    if (pairedInterruptedReplies.has(localMsg.id)) continue
    if (localMsg.delivery === 'queued') {
      keptLocal.push(localMsg)
      continue
    }
    const redirected = preserveHermesOrder && localMsg.hermesRedirect === true && localMsg.delivery === 'sent'
    const previousPrompt = localPromptId
    const startsPrompt = preserveHermesOrder && localMsg.role === 'user' && (!localMsg.hermesSteer || redirected)
    const identity = startsPrompt ? partialTurnIdentity(localMsg, options?.sessionId) : undefined
    if (startsPrompt) {
      sawLocalPrompt = true
      localPromptId = hydratedById.has(localMsg.id) ? localMsg.id : undefined
    }
    if (hydratedById.has(localMsg.id)) {
      if (startsPrompt) {
        retainedPrompts.add(localMsg)
        // A first poll may have contained just the prompt.
        if (identity) pairInterrupted(localMsg, identity, [localMsg], index)
      }
      continue
    }
    if (index < firstShared && localMsg.id.startsWith('hermes_')) {
      keptLocal.push(localMsg)
      if (startsPrompt) retainedPrompts.add(localMsg)
      continue
    }
    const live = liveIds.has(localMsg.id)
    const localHermesReply = preserveHermesOrder && localMsg.role === 'bot' && !localMsg.id.startsWith('hermes_')
    // If attachment metadata was intentionally omitted from an inactive snapshot, the
    // exact streamed reply ID still identifies its gateway prompt without matching by text alone.
    const localReply = identity
      ? existingById.get(identity.replyId) ?? normalizedExisting.find(row => row.role === 'bot' && row.renderKey === identity.replyId)
      : undefined
    const pairedPromptId = identity && (
      hydratedPrompts.get(identity.replyId) ?? (localReply ? hydratedPrompts.get(localReply.id) : undefined)
    )
    if (startsPrompt && identity && pairedPromptId && !localMsg.botAuthor) {
      const paired = hydratedById.get(pairedPromptId)
      if (
        paired?.role === 'user' &&
        !paired.botAuthor &&
        (paired.text === localMsg.text || matchesQuotedPrompt(localMsg, paired)) &&
        !localByHistoryId.has(pairedPromptId)
      ) {
        localByHistoryId.set(pairedPromptId, localMsg)
        localPromptId = pairedPromptId
        retainedPrompts.add(localMsg)
        if (localReply?.text.includes('\n\n')) pairInterrupted(localMsg, identity, [paired], index)
        continue
      }
    }
    const key = fallbackKey(localMsg)
    if (startsPrompt && identity && !pairedPromptId && !localMsg.renderKey &&
        !localMsg.botAuthor && key && localMsg.delivery !== 'failed') {
      const candidates = fallbackRows.get(key)?.filter(remote =>
        !remote.hermesSteer && !localByHistoryId.has(remote.id) &&
        (remote.createdAt < 1_000_000_000 || Math.abs(remote.createdAt - localMsg.createdAt) < fallbackWindowMs)
      )
      if (candidates?.length) {
        const promptId = pairInterrupted(localMsg, identity, candidates, index)
        if (promptId) {
          localByHistoryId.set(promptId, localMsg)
          localPromptId = promptId
          retainedPrompts.add(localMsg)
          continue
        }
      }
    }
    if (
      !protectedReplyIds.has(localMsg.id) &&
      !identity && key && localMsg.delivery !== 'failed' &&
      (live || localHermesReply || (localMsg.role === 'user' && (localMsg.id.startsWith('msg_') || localMsg.id.startsWith('opt_'))))
    ) {
      const candidates = fallbackRows.get(key)
      const unconfirmed = localMsg.delivery === 'no-reply' && isUnsentPrompt(localMsg)
      let steerPrompt: string | undefined
      if (candidates && localMsg.hermesSteer && unconfirmed) {
        const original = localMsg.hermesSteerPromptId
        if (original) {
          // A local prompt can acquire a gateway ID while its steer is still unresolved.
          // Allow small server-ahead clock skew once the original local prompt is already paired.
          steerPrompt = hydratedOrdinaryPrompts.find(row => {
            const local = existingById.get(row.id) ?? localByHistoryId.get(row.id)
            return row.id === original || (row.createdAt <= localMsg.createdAt + 5_000 &&
              (local?.id === original || local?.renderKey === original))
          })?.id
        } else {
          // Older snapshots may have only the steer. The order of a previous merge
          // is not evidence of its parent, and a later turn cannot own this append.
          const possible = hydratedOrdinaryPrompts.filter(row => row.createdAt <= localMsg.createdAt &&
            (hydratedOrdinaryPrompts.length === 1 || row.createdAt < 1_000_000_000 ||
              localMsg.createdAt - row.createdAt < fallbackWindowMs))
          if (possible.length === 1 && (!sawLocalPrompt || possible[0]!.id === previousPrompt)) steerPrompt = possible[0]!.id
        }
      }
      const match = candidates?.find((remote) => {
        if (unconfirmed) {
          if (localByHistoryId.has(remote.id) || Boolean(remote.hermesSteer) !== Boolean(localMsg.hermesSteer)) return false
          if (remote.hermesSubmissionId && localMsg.hermesSubmissionId) {
            return remote.hermesSubmissionId === localMsg.hermesSubmissionId
          }
          if (localMsg.hermesSteer && (!steerPrompt || hydratedPrompts.get(remote.id) !== steerPrompt)) return false
          // Only whole-second timestamps may be truncated by legacy gateways.
          const earliest = remote.createdAt % 1000 === 0
            ? Math.floor(localMsg.createdAt / 1000) * 1000
            : localMsg.createdAt
          if (remote.createdAt < earliest) return false
        }
        if (localMsg.hermesSteer && !remote.hermesSteer &&
            (!redirected || !previousPrompt || hydratedPrompts.get(remote.id) !== previousPrompt)) return false
        if (localByHistoryId.has(remote.id) || (remote.createdAt >= 1_000_000_000 && Math.abs(remote.createdAt - localMsg.createdAt) >= fallbackWindowMs)) return false
        if (!localHermesReply || live) return true
        return Boolean(localPromptId && hydratedPrompts.get(remote.id) === localPromptId)
      })
      if (match) {
        localByHistoryId.set(match.id, localMsg)
        if (startsPrompt) {
          localPromptId = match.id
          retainedPrompts.add(localMsg)
        }
        continue
      }
    }
    const beforeEarliestRemote = !(options?.replaceNonOverlappingRemote && localMsg.id.startsWith('hermes_')) &&
      localMsg.createdAt < earliestHydratedTs - 1000
    const settledOwner = settledReplyOwner.get(localMsg.id)
    const keepSettledReply = Boolean(settledOwner && retainedPrompts.has(settledOwner))
    if (
      live || activePartialReplyIds.has(localMsg.id) || keepSettledReply ||
      localMsg.delivery === 'sending' ||
      localMsg.delivery === 'accepted' ||
      localMsg.delivery === 'failed' ||
      localMsg.delivery === 'no-reply' ||
      isSteerDeliveryNotice(localMsg.error) ||
      beforeEarliestRemote ||
      localMsg.createdAt > latestHydratedTs + 1000
    ) {
      keptLocal.push(localMsg)
      if (startsPrompt) retainedPrompts.add(localMsg)
    }
  }

  const historyIndexByLocalId = new Map<string, number>()
  const mergedHydrated = hydratedList.map((remote, index) => {
    if (pairedInterruptedReplies.has(remote.id)) return remote
    const paired = localByHistoryId.get(remote.id)
    const local = paired && pairedInterruptedReplies.has(paired.id) ? paired : existingById.get(remote.id) ?? paired
    if (!local) return remote
    if (preserveHermesOrder) historyIndexByLocalId.set(local.id, index)
    const live = liveIds.has(local.id)
    const activeSend = local.delivery === 'sending' || local.delivery === 'accepted'
      ? (options?.isDelivering ? options.isDelivering(local.id) : true)
      : false
    const delivering = activeSend || local.error === SEND_STILL_PENDING_TEXT
    // Transcript rows confirm delivery, but carry no end-of-turn marker.
    const partialReply = preserveHermesOrder && local.delivery === 'no-reply' && local.error === HERMES_PARTIAL_REPLY_TEXT
    let baseLocal = local
    if (
      (local.botAuthor && !remote.botAuthor) ||
      (local.botReplyTo && !remote.botReplyTo) ||
      (local.relayRound && !remote.relayRound) ||
      (local.systemNotice && !remote.systemNotice)
    ) {
      const copy = { ...local }
      if (!remote.botAuthor) delete copy.botAuthor
      if (!remote.botReplyTo) delete copy.botReplyTo
      if (!remote.relayRound) delete copy.relayRound
      if (!remote.systemNotice) delete copy.systemNotice
      baseLocal = copy
    }
    const quotedEcho = matchesQuotedPrompt(local, remote)
    const keepLocalText = quotedEcho ||
      (live || protectedReplyIds.has(local.id) && local.text.startsWith(remote.text)) &&
        local.text && !isOmittedPlaceholderText(local.text)
    const merged: ChatMessage = {
      ...baseLocal,
      ...remote,
      id: delivering || live ? local.id : remote.id,
      ...(preserveHermesOrder && !live && !delivering && local.id !== remote.id
        ? { renderKey: local.renderKey ?? local.id } : {}),
      text: keepLocalText ? local.text : remote.text,
      createdAt: live ? local.createdAt : remote.createdAt,
      tools: live ? local.tools ?? remote.tools : remote.tools ?? local.tools,
      media: prevMediaMerge(local.media, remote.media),
      ...(delivering || partialReply ? { delivery: local.delivery, error: local.error } : { error: undefined })
    }
    if (quotedEcho && merged.id.startsWith('hermes_')) merged.hermesQuoteSeparated = true
    else if (local.hermesQuoteSeparated && !keepLocalText && !remote.hermesQuoteSeparated) {
      // This stored row was edited on the gateway. Do not reapply the old quote on retry.
      delete merged.hermesQuoteSeparated
      if (!remote.replyQuote) {
        delete merged.replyQuote
        delete merged.replyToId
      }
    }
    return sameHistoryValue(local, merged) ? local : merged
  })

  const combined = preserveHermesOrder
    ? combineRedirectedHermesReplies(mergeHermesOrder(mergedHydrated, normalizedExisting, keptLocal, historyIndexByLocalId),
      mergedHydrated, normalizedExisting, historyIndexByLocalId)
    : [...keptLocal, ...mergedHydrated].sort((a, b) => Number(a.delivery === 'queued') - Number(b.delivery === 'queued') || a.createdAt - b.createdAt)
  const seen = new Set<string>()
  const unique = combined.filter((m) => {
    if (seen.has(m.id)) return false
    seen.add(m.id)
    return true
  })
  return unique.length === existing.length && unique.every((message, index) =>
    sameHistoryValue(message, existing[index])) ? existing : unique
}
