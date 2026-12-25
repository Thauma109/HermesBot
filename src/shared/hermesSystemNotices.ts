export type HermesSystemNoticeKind =
  | 'failed_turn'
  | 'content_refused'
  | 'turn_explainer'
  | 'provider_error'
  | 'policy_blocked'
  | 'context_limit'
  | 'turn_error'
  | 'model_switch'
  | 'personality_switch'
  | 'auto_continue'
  | 'compaction'
  | 'plugin_card'
  | 'runtime_notice'

export type HermesSystemNoticeTone = 'neutral' | 'info' | 'warning' | 'error'
export type HermesSystemNoticePresentation = 'pill' | 'card' | 'refused_user'

export interface HermesSystemNotice {
  kind: HermesSystemNoticeKind
  tone: HermesSystemNoticeTone
  presentation: HermesSystemNoticePresentation
  /** Source protocol display_kind if stamped by Hermes (e.g. 'failed_turn', 'content_refused', 'model_switch'). */
  displayKind?: string
  /** Machine-readable sub-code (e.g. 'request_not_processed', 'partial_failed_turn', 'rate_limit'). */
  code?: string
  /** Optional contextual title/value (e.g. switched model name, plugin label). */
  title?: string
  /** Primary notice text (for refused_user, the refusal reason while message.text keeps the user's message). */
  body?: string
  /** Optional raw technical detail (e.g. "Provider said: ...", "Details: ...", or error_surface details). */
  detail?: string
  /** Optional actionable fix guidance (e.g. from display_metadata.error_surface.fix). */
  fix?: string
  /** True when Hermes indicates the turn is safe to resend/retry. */
  retryable?: boolean
  /** Number of messages summarized by a compaction handoff, when reported. */
  compactedMessages?: number
  /** Plugin identifier for plugin_card notices. */
  pluginId?: string
}

/** Canonical Hermes failed-turn transcript boundary strings (agent/turn_failure_copy.py). */
export const HERMES_FAILED_TURN_NOTICE =
  'Your request was not processed. Send it again if you still want me to carry it out.'
export const HERMES_PARTIAL_FAILED_TURN_NOTICE =
  'This turn did not complete. Some actions may already have run; verify their effects before resending.'
export const HERMES_AUTOMATION_INTERRUPTED_NOTICE =
  'An automated delivery was interrupted and was not run again. Some actions may already have run; verify their effects.'
export const HERMES_CONTENT_REFUSED_NOTICE =
  "This message was refused by the model's safety filter — try a different query."

const AUTO_CONTINUE_NOTE_PREFIX = '[System note: Your previous turn was interrupted mid-run'
const COMPACTION_PREFIXES = [
  '[CONTEXT COMPACTION — REFERENCE ONLY]',
  '[CONTEXT COMPACTION - REFERENCE ONLY]',
  '[CONTEXT SUMMARY]:'
] as const
const COMPACTION_END_MARKER =
  '--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---'

const MODEL_SWITCH_PATTERNS = [
  /^\[System:\s*The active model for this chat has changed to\s+([^\].\r\n]+?)(?:\s+via provider\s+([^\].\r\n]+?))?(?:\.\s*From this point forward[\s\S]*)?\]$/i,
  /^\[System:\s*model changed to\s+([^\].\r\n]+?)(?:\s+via(?:\s+provider)?\s+([^\].\r\n]+?))?\]$/i
]

const PERSONALITY_CLEARED_RE = /cleared the personality overlay/i

const NO_REPLY_PREFIX_RE = /^⚠️\s*(?:No reply:\s*|无回复：\s*)/
const EMPTY_RESPONSE_EN_RE = /^[^\r\n]{1,160} didn't produce a reply this time, even after retries\. Send `continue` to try again, or switch models with \/model\.$/
const EMPTY_RESPONSE_ZH_RE = /^[^\r\n]{1,160} 这次即使重试后也没有生成回复。发送 `continue` 重试，或用 \/model 切换模型。$/

const DETAIL_SPLIT_RE = /\r?\n\r?\n(Provider said|Details):\s*([\s\S]+)$/

const MAX_DETAIL_LEN = 2000
const MAX_BODY_LEN = 4000

function trimBounded(value: unknown, maxLen = MAX_BODY_LEN): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function splitTrailingDetail(text: string): { body: string; detail?: string } {
  const match = DETAIL_SPLIT_RE.exec(text)
  if (!match) return { body: text.trim() }
  const body = text.slice(0, match.index).trim()
  const label = match[1]!
  const detailText = trimBounded(match[2], MAX_DETAIL_LEN)
  return {
    body: body || text.trim(),
    ...(detailText ? { detail: `${label}: ${detailText}` } : {})
  }
}

export interface LegacyCompactionSplit {
  summary: string
  remainder: string
  compactedMessages?: number
}

const COMPACTED_COUNT_RE = /The (\d+) compacted message\(s\) remain fully preserved/

/**
 * Detect a legacy/unprojected compaction handoff carrier (`[CONTEXT COMPACTION ...]`),
 * splitting out any real user/assistant remainder merged after the end marker.
 */
export function splitLegacyCompactionContent(text: string): LegacyCompactionSplit | undefined {
  if (!text) return undefined
  const trimmed = text.trimStart()
  if (!COMPACTION_PREFIXES.some(prefix => trimmed.startsWith(prefix))) return undefined
  const markerIdx = text.indexOf(COMPACTION_END_MARKER)
  const rawSummary = markerIdx < 0 ? text : text.slice(0, markerIdx)
  const remainder = markerIdx < 0 ? '' : text.slice(markerIdx + COMPACTION_END_MARKER.length).replace(/^\s+/, '')
  const countMatch = COMPACTED_COUNT_RE.exec(rawSummary)
  const compactedMessages = countMatch ? Number(countMatch[1]) : undefined
  let summary = rawSummary.trim()
  for (const prefix of COMPACTION_PREFIXES) {
    if (summary.startsWith(prefix)) {
      summary = summary.slice(prefix.length).trim()
      break
    }
  }
  return {
    summary,
    remainder,
    ...(Number.isSafeInteger(compactedMessages) && (compactedMessages ?? 0) > 0 ? { compactedMessages } : {})
  }
}

function extractErrorSurfaceMeta(meta?: Record<string, unknown>): {
  code?: string
  summary?: string
  fix?: string
  detail?: string
  retryable?: boolean
} {
  if (!meta) return {}
  const surface = asRecord(meta.error_surface)
  const usageLimit = asRecord(surface?.usage_limit)
  const code = trimBounded(surface?.code, 120)
  const summaryParts: string[] = []
  const pushSummary = (value: unknown) => {
    const s = trimBounded(value, 600)
    if (s && !summaryParts.some(existing => existing === s || existing.includes(s))) {
      summaryParts.push(s)
    }
  }
  pushSummary(surface?.summary)
  pushSummary(surface?.message)
  pushSummary(usageLimit?.message)
  const fix = trimBounded(surface?.fix, 600)
  const rawError = trimBounded(meta.error, MAX_DETAIL_LEN)
  const summary = summaryParts.length ? summaryParts.join(' · ') : undefined
  const detail = rawError && rawError !== summary ? rawError : undefined
  const retryable = typeof surface?.retryable === 'boolean' ? surface.retryable : undefined
  return {
    ...(code ? { code } : {}),
    ...(summary ? { summary } : {}),
    ...(fix ? { fix } : {}),
    ...(detail ? { detail } : {}),
    ...(retryable !== undefined ? { retryable } : {})
  }
}

function failedTurnSubcode(text: string): 'request_not_processed' | 'partial_failed_turn' | 'automation_interrupted' | undefined {
  const trimmed = text.trim()
  if (trimmed === HERMES_FAILED_TURN_NOTICE) return 'request_not_processed'
  if (trimmed === HERMES_PARTIAL_FAILED_TURN_NOTICE) return 'partial_failed_turn'
  if (trimmed === HERMES_AUTOMATION_INTERRUPTED_NOTICE) return 'automation_interrupted'
  return undefined
}

function parseModelSwitchTitle(text: string): string | undefined {
  const trimmed = text.trim()
  for (const re of MODEL_SWITCH_PATTERNS) {
    const match = re.exec(trimmed)
    if (!match) continue
    const model = trimBounded(match[1], 160)
    const provider = trimBounded(match[2], 80)
    if (model && provider) return `${model} · ${provider}`
    if (model) return model
  }
  return undefined
}

interface AssistantPatternRule {
  kind: HermesSystemNoticeKind
  tone: HermesSystemNoticeTone
  code: string
  retryable?: boolean
  pattern: RegExp
}

/**
 * Anchored patterns matching Hermes Agent's deterministic `agent/turn_failure_copy.py`
 * and `agent/turn_explainers.py` output. Anchored to full-body shape so normal assistant
 * prose discussing errors is never misclassified.
 */
const ASSISTANT_SYSTEM_COPY_RULES: readonly AssistantPatternRule[] = [
  // Content policy refusal (full copy or stock notice)
  {
    kind: 'content_refused',
    tone: 'warning',
    code: 'content_policy_blocked',
    retryable: false,
    pattern: /^[^\r\n]{1,120}'s safety filter refused this request, so the model didn't answer\./
  },
  {
    kind: 'content_refused',
    tone: 'warning',
    code: 'content_policy_blocked',
    retryable: false,
    pattern: /^This message was refused by the model's safety filter(?:\s*[—-]\s*try a different query\.)?$/
  },
  // Context limits
  {
    kind: 'context_limit',
    tone: 'warning',
    code: 'context_overflow',
    retryable: false,
    pattern: /^This conversation has grown too long for [^\r\n]{1,160} to read, and Hermes couldn't shrink it enough automatically\./
  },
  {
    kind: 'context_limit',
    tone: 'warning',
    code: 'payload_too_large',
    retryable: false,
    pattern: /^This conversation \(including attachments\) has grown too large to send to [^\r\n]{1,160}, and Hermes couldn't shrink it enough automatically\./
  },
  {
    kind: 'context_limit',
    tone: 'warning',
    code: 'compression_disabled',
    retryable: false,
    pattern: /^This conversation is too long for [^\r\n]{1,160} and automatic shrinking is turned off in your settings/
  },
  {
    kind: 'context_limit',
    tone: 'warning',
    code: 'server_context_rejection',
    retryable: true,
    pattern: /^The model server rejected this request as too large, but this conversation is only about [\d,]+ tokens/
  },
  // Policy / guardrail / firewall / region blocks
  {
    kind: 'policy_blocked',
    tone: 'error',
    code: 'data_policy_denied',
    retryable: false,
    pattern: /^This chat holds a result from a connected app, and Hermes only sends that to models that do not train on your data\./
  },
  {
    kind: 'policy_blocked',
    tone: 'error',
    code: 'provider_policy_blocked',
    retryable: false,
    pattern: /^[^\r\n]{1,120} refused this request because of a policy on your account /
  },
  {
    kind: 'policy_blocked',
    tone: 'error',
    code: 'guardrail_blocked',
    retryable: false,
    pattern: /^[^\r\n]{1,120}'s prompt-injection guardrail rejected this request before it reached any model/
  },
  {
    kind: 'policy_blocked',
    tone: 'error',
    code: 'upstream_blocked',
    retryable: false,
    pattern: /^A firewall\/CDN in front of [^\r\n]{1,120} blocked the request before it reached the model/
  },
  {
    kind: 'policy_blocked',
    tone: 'error',
    code: 'region_blocked',
    retryable: false,
    pattern: /^[^\r\n]{1,120} doesn't serve requests from the region this one came from/
  },
  // Provider auth / rate-limit / server / model / TLS / retries exhausted
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'auth',
    retryable: false,
    pattern: /^[^\r\n]{1,120} rejected your (?:sign-in|API key|saved sign-in), so the model can't be reached\./
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'model_not_found',
    retryable: false,
    pattern: /^Model '[^\r\n']{1,160}' isn't available on [^\r\n]{1,120}\. Pick a different model with \/model/
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'reasoning_configuration',
    retryable: false,
    pattern: /^[^\r\n]{1,120} rejected the configured reasoning level for [^\r\n]{1,160}\./
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'format_error',
    retryable: false,
    pattern: /^[^\r\n]{1,120} rejected this request as malformed, so the model didn't answer\./
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'role_alternation',
    retryable: false,
    pattern: /^[^\r\n]{1,120} requires user and assistant turns to strictly alternate and rejected this conversation's shape\./
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'ssl_cert_verification',
    retryable: false,
    pattern: /^Hermes couldn't verify [^\r\n]{1,120}'s security certificate, so the connection was refused\./
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'rate_limit',
    retryable: true,
    pattern: /^[^\r\n]{1,120} (?:rate-limited every one of \d+ attempts|is rate-limiting requests right now) — /
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'overloaded',
    retryable: true,
    pattern: /^[^\r\n]{1,120} reported it was overloaded on all \d+ attempts — /
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'server_error',
    retryable: true,
    pattern: /^[^\r\n]{1,120} returned a server error on all \d+ attempts — /
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'timeout',
    retryable: true,
    pattern: /^[^\r\n]{1,120} didn't respond in time on any of \d+ attempts — /
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'retries_exhausted',
    retryable: true,
    pattern: /^[^\r\n]{1,120} didn't answer after \d+ attempts — /
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'stream_max_lifetime',
    retryable: false,
    pattern: /^The response was still streaming when agent\.stream_max_lifetime \([^)\r\n]+\) cut it, on all \d+ attempts\./
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'invalid_response',
    retryable: true,
    pattern: /^[^\r\n]{1,120} sent back an empty or broken reply \d+ times — it is probably overloaded or rate-limiting you\./
  },
  {
    kind: 'provider_error',
    tone: 'error',
    code: 'provider_rejected',
    retryable: false,
    pattern: /^[^\r\n]{1,120} rejected the request and retrying won't help\. Pick another model with \/model/
  },
  // Turn execution errors / truncations / shutdowns / max iterations
  {
    kind: 'turn_error',
    tone: 'warning',
    code: 'truncated',
    retryable: true,
    pattern: /^The model's reply was cut off before it finished \(it hit its output length limit\), so Hermes didn't run the incomplete action\./
  },
  {
    kind: 'turn_error',
    tone: 'warning',
    code: 'truncated',
    retryable: true,
    pattern: /^The model's action arrived cut off partway through, so Hermes didn't run it\. Nothing was changed\./
  },
  {
    kind: 'turn_error',
    tone: 'warning',
    code: 'stream_dropped',
    retryable: true,
    pattern: /^The connection to [^\r\n]{1,120} kept dropping while the model was writing a large action, so nothing was run\./
  },
  {
    kind: 'turn_error',
    tone: 'warning',
    code: 'stream_closed',
    retryable: true,
    pattern: /^[^\r\n]{1,120} kept closing the stream before the model finished writing its action, without reporting an error, so nothing was run\./
  },
  {
    kind: 'turn_error',
    tone: 'error',
    code: 'loop_error',
    retryable: true,
    pattern: /^Hermes hit repeated errors and stopped this turn so it wouldn't keep retrying\./
  },
  {
    kind: 'turn_error',
    tone: 'error',
    code: 'local_processing_error',
    retryable: false,
    pattern: /^Hermes hit an internal error while handling the model's reply and stopped this turn\./
  },
  {
    kind: 'turn_error',
    tone: 'warning',
    code: 'interpreter_shutdown',
    retryable: true,
    pattern: /^Hermes was shutting down and stopped this turn\. Your conversation is saved/
  },
  {
    kind: 'turn_error',
    tone: 'warning',
    code: 'max_iterations',
    retryable: true,
    pattern: /^I ran out of steps for this turn \(\d+ tool calls\) before finishing, and couldn't produce a summary\./
  }
]

/**
 * Classify an untyped assistant message by content only.
 * Conservative by design: only matches exact Hermes boundary notices, Hermes
 * explainer prefixes, and anchored `turn_failure_copy.py` / runtime notices.
 */
export function classifyUntypedHermesAssistantNotice(rawText: string): HermesSystemNotice | undefined {
  const trimmed = rawText.trim()
  if (!trimmed) return undefined

  // 1. Exact failed-turn boundary notices (matches agent/turn_failure_copy.py::untyped_failed_turn_display_kind)
  const failedCode = failedTurnSubcode(trimmed)
  if (failedCode) {
    return {
      kind: 'failed_turn',
      tone: 'warning',
      presentation: 'card',
      code: failedCode,
      body: trimmed,
      retryable: failedCode === 'request_not_processed'
    }
  }

  // 2. Turn-completion explainers (agent/turn_explainers.py)
  if (NO_REPLY_PREFIX_RE.test(trimmed)) {
    const stripped = trimmed.replace(NO_REPLY_PREFIX_RE, '').trim()
    const { body, detail } = splitTrailingDetail(stripped || trimmed)
    return {
      kind: 'turn_explainer',
      tone: 'warning',
      presentation: 'card',
      code: 'no_reply',
      body,
      ...(detail ? { detail } : {}),
      retryable: true
    }
  }
  if (EMPTY_RESPONSE_EN_RE.test(trimmed) || EMPTY_RESPONSE_ZH_RE.test(trimmed)) {
    return {
      kind: 'turn_explainer',
      tone: 'warning',
      presentation: 'card',
      code: 'empty_response',
      body: trimmed,
      retryable: true
    }
  }

  // 3. Hermes runtime status notices (fallback restore, Codex autoraise, live interrupt warning blockquote)
  if (/^✅ Primary model restored:\s+/.test(trimmed)) {
    return {
      kind: 'runtime_notice',
      tone: 'info',
      presentation: 'card',
      code: 'primary_restored',
      body: trimmed.replace(/^✅\s*/, '').trim()
    }
  }
  if (/^ℹ Codex [^\r\n]+ caps context at [^\r\n]+, so auto-compaction was raised/.test(trimmed)) {
    return {
      kind: 'runtime_notice',
      tone: 'info',
      presentation: 'card',
      code: 'codex_autoraise',
      body: trimmed.replace(/^ℹ\s*/, '').trim()
    }
  }
  if (/^>\s*⚠️\s+[^\r\n]+$/.test(trimmed)) {
    return {
      kind: 'runtime_notice',
      tone: 'warning',
      presentation: 'card',
      code: 'interrupted_warning',
      body: trimmed.replace(/^>\s*⚠️\s*/, '').trim()
    }
  }

  // 4. Anchored Hermes terminal copy (turn_failure_copy.py)
  const { body, detail } = splitTrailingDetail(trimmed)
  for (const rule of ASSISTANT_SYSTEM_COPY_RULES) {
    if (rule.pattern.test(body)) {
      return {
        kind: rule.kind,
        tone: rule.tone,
        presentation: 'card',
        code: rule.code,
        body,
        ...(detail ? { detail } : {}),
        ...(rule.retryable !== undefined ? { retryable: rule.retryable } : {})
      }
    }
  }

  return undefined
}

export interface RawHermesRowForNotice {
  role: string
  text: string
  displayKind?: string
  rowKind?: string
  compactedMessages?: number
  meta?: Record<string, unknown>
}

/**
 * Primary classifier for raw Hermes transcript rows (main process).
 * Prefers structured protocol metadata (`display_kind`, `row_kind`, `display_metadata`),
 * falling back to conservative content matching for untyped/legacy rows.
 */
export function classifyHermesTranscriptNotice(row: RawHermesRowForNotice): HermesSystemNotice | undefined {
  const role = row.role.toLowerCase()
  const displayKind = typeof row.displayKind === 'string' && row.displayKind.trim()
    ? row.displayKind.trim()
    : undefined
  const text = row.text.trim()
  const meta = row.meta

  // Compaction handoff row (`session.transcript` row_kind='compaction')
  if (row.rowKind === 'compaction') {
    const compactedMessages =
      typeof row.compactedMessages === 'number' && Number.isSafeInteger(row.compactedMessages) && row.compactedMessages > 0
        ? row.compactedMessages
        : undefined
    return {
      kind: 'compaction',
      tone: 'neutral',
      presentation: 'pill',
      ...(displayKind ? { displayKind } : {}),
      ...(text ? { body: text } : {}),
      ...(compactedMessages !== undefined ? { compactedMessages } : {})
    }
  }

  // Protocol-typed failed_turn boundary row
  if (displayKind === 'failed_turn') {
    const subcode = failedTurnSubcode(text)
    const surface = extractErrorSurfaceMeta(meta)
    const retryable = surface.retryable ?? (subcode === 'request_not_processed' ? true : undefined)
    const detailParts = [surface.summary, surface.detail].filter(Boolean)
    return {
      kind: 'failed_turn',
      tone: surface.code && ['auth', 'auth_permanent', 'billing', 'billing_unverified', 'policy_blocked', 'provider_policy_blocked', 'data_policy_denied', 'guardrail_blocked'].includes(surface.code)
        ? 'error'
        : 'warning',
      presentation: 'card',
      displayKind,
      code: surface.code ?? subcode ?? 'failed_turn',
      body: text || HERMES_FAILED_TURN_NOTICE,
      ...(surface.fix ? { fix: surface.fix } : {}),
      ...(detailParts.length ? { detail: detailParts.join('\n') } : {}),
      ...(retryable !== undefined ? { retryable } : {})
    }
  }

  // Protocol-typed safety-refused user row
  if (displayKind === 'content_refused') {
    const refusedMeta = asRecord(meta?.content_refused)
    const notice = trimBounded(refusedMeta?.notice) ?? trimBounded(meta?.notice) ?? HERMES_CONTENT_REFUSED_NOTICE
    return {
      kind: 'content_refused',
      tone: 'warning',
      presentation: 'refused_user',
      displayKind,
      code: 'content_refused',
      body: notice,
      retryable: false
    }
  }

  // Timeline event pills stamped by Hermes gateway
  if (displayKind === 'model_switch') {
    const title = parseModelSwitchTitle(text)
    return {
      kind: 'model_switch',
      tone: 'neutral',
      presentation: 'pill',
      displayKind,
      ...(title ? { title } : {})
    }
  }

  if (displayKind === 'personality_switch') {
    const cleared = PERSONALITY_CLEARED_RE.test(text)
    return {
      kind: 'personality_switch',
      tone: 'neutral',
      presentation: 'pill',
      displayKind,
      code: cleared ? 'cleared' : 'changed'
    }
  }

  if (displayKind === 'auto_continue' || (role === 'user' && text.startsWith(AUTO_CONTINUE_NOTE_PREFIX))) {
    return {
      kind: 'auto_continue',
      tone: 'info',
      presentation: 'pill',
      ...(displayKind ? { displayKind } : {}),
      code: 'auto_continue'
    }
  }

  // Plugin-authored card (`ctx.post_card`)
  if (displayKind === 'plugin_card') {
    const pluginCard = asRecord(meta?.plugin_card)
    const pluginId = trimBounded(pluginCard?.plugin_id, 120)
    const displayText = trimBounded(meta?.display_text) ?? text
    return {
      kind: 'plugin_card',
      tone: 'info',
      presentation: 'card',
      displayKind,
      ...(pluginId ? { pluginId, title: pluginId } : {}),
      ...(displayText ? { body: displayText } : {})
    }
  }

  // Explicit `role: 'system'` transcript rows (non-hidden)
  if (role === 'system') {
    if (!text) return undefined
    return {
      kind: 'runtime_notice',
      tone: 'info',
      presentation: 'card',
      ...(displayKind ? { displayKind } : {}),
      code: 'system_message',
      body: text
    }
  }

  // Untyped assistant notices (legacy gateways, API-key mode, live stream notices)
  if (role === 'assistant' || role === 'bot') {
    return classifyUntypedHermesAssistantNotice(text)
  }

  return undefined
}

/**
 * Resolve a system notice for a renderer `ChatMessage` (including messages cached in
 * localStorage before `systemNotice` was persisted or streamed live without rehydration).
 */
export function resolveHermesSystemNotice(message: {
  role: 'user' | 'bot'
  text: string
  systemNotice?: HermesSystemNotice
  botAuthor?: unknown
  relayRound?: unknown
}): HermesSystemNotice | undefined {
  if (message.systemNotice) return message.systemNotice
  if (message.botAuthor || message.relayRound) return undefined
  if (message.role === 'bot') {
    return classifyUntypedHermesAssistantNotice(message.text)
  }
  const trimmed = message.text.trimStart()
  if (trimmed.startsWith(AUTO_CONTINUE_NOTE_PREFIX)) {
    return {
      kind: 'auto_continue',
      tone: 'info',
      presentation: 'pill',
      code: 'auto_continue'
    }
  }
  const compaction = splitLegacyCompactionContent(message.text)
  if (compaction && !compaction.remainder) {
    return {
      kind: 'compaction',
      tone: 'neutral',
      presentation: 'pill',
      ...(compaction.summary ? { body: compaction.summary } : {}),
      ...(compaction.compactedMessages !== undefined ? { compactedMessages: compaction.compactedMessages } : {})
    }
  }
  return undefined
}

/** Short label for sidebar previews when the raw preview text is a known Hermes system notice. */
export function formatHermesSystemPreview(rawPreview: string): string | undefined {
  const trimmed = rawPreview.trim()
  if (!trimmed) return undefined
  if (splitLegacyCompactionContent(trimmed)) return '[系统] 上下文已压缩'
  if (trimmed.startsWith(AUTO_CONTINUE_NOTE_PREFIX)) return '[系统] 已自动恢复中断的对话'
  const notice = classifyUntypedHermesAssistantNotice(trimmed)
  if (!notice) return undefined
  switch (notice.kind) {
    case 'failed_turn':
      if (notice.code === 'partial_failed_turn') return '[系统提醒] 本轮未完成'
      if (notice.code === 'automation_interrupted') return '[系统提醒] 自动任务已中断'
      return '[系统提醒] 请求未处理'
    case 'content_refused':
      return '[系统提醒] 消息被安全策略拦截'
    case 'turn_explainer':
      return '[系统提醒] 无回复说明'
    case 'context_limit':
      return '[系统提醒] 上下文长度受限'
    case 'policy_blocked':
      return '[系统提醒] 策略或访问受限'
    case 'provider_error':
      return '[系统提醒] 模型服务异常'
    case 'turn_error':
      return '[系统提醒] 本轮执行异常'
    case 'runtime_notice':
      return '[系统通知]'
    default:
      return undefined
  }
}
