import type {
  HermesAdminRpcRequest,
  HermesChannelQrPlatform,
  HermesCustomEndpointInput,
  HermesCustomEndpointValidateInput,
  HermesMemoryProviderValue,
  HermesMoaModelSlot,
  HermesMoaPreset,
  HermesMoaSaveInput,
  HermesWebhookCreateInput,
  HermesWorkspaceMode
} from './admin'
import type { HermesFallbackProviderEntry, HermesModelAliasUpdateInput } from '../hermesSettings'
import type { HermesChatRpcRequest } from './chat'
import type { MuseProxyConfigInput, MuseProxyMode } from './proxy'

const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const PROXY_MODES = new Set<MuseProxyMode>(['direct', 'http', 'https', 'socks5', 'socks5h'])

export const MAX_IPC_ATTACHMENTS = 10
export const MAX_IPC_IMAGE_ATTACHMENT_BYTES = 25 * 1024 * 1024
export const MAX_IPC_ATTACHMENT_BYTES = 100 * 1024 * 1024
const MAX_BASE64_INPUT_LENGTH = 140 * 1024 * 1024

export const MAX_CLARIFY_ID_LENGTH = 256
export const MAX_CLARIFY_KEY_LENGTH = 256
export const MAX_CLARIFY_ANSWERS = 16
export const MAX_CLARIFY_ANSWER_ARRAY_LENGTH = 16
export const MAX_CLARIFY_ANSWER_TEXT_LENGTH = 8000

export const MAX_VOICE_STREAM_ID_LENGTH = 128
export const MIN_VOICE_SAMPLE_RATE = 8000
export const MAX_VOICE_SAMPLE_RATE = 48000
export const MAX_VOICE_CHUNK_BYTES = 256 * 1024

const MAX_RPC_IDENTIFIER_LENGTH = 512

export const MAX_SESSION_PARITY_LIMIT = 500
export const MAX_SESSION_MESSAGES_AROUND_LIMIT = 120
export const MAX_BULK_DELETE_SESSIONS = 500
export const MAX_BRANCH_MESSAGES = 500
export const MAX_BRANCH_TITLE_LENGTH = 500
export const MAX_BRANCH_MESSAGE_CONTENT_LENGTH = 200_000
export const MAX_BRANCH_MESSAGES_TOTAL_CHARS = 12_000_000
const MESSAGE_CONTENT_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/

export const MAX_BLUEPRINT_VALUES = 64
export const MAX_BLUEPRINT_KEY_LENGTH = 256
export const MAX_BLUEPRINT_VALUE_LENGTH = 8000
export const MAX_SKILL_HUB_IDENTIFIER_LENGTH = 512
export const MAX_SKILL_HUB_QUERY_LENGTH = 256
export const MAX_SKILL_HUB_SOURCE_LENGTH = 64
export const MAX_SKILL_HUB_LIMIT = 50
export const MAX_GATEWAY_ACTION_NAME_LENGTH = 128
export const MAX_GATEWAY_ACTION_LINES = 2000
export const MAX_MCP_TOOL_FILTER_ITEMS = 500
export const MAX_MCP_TOOL_NAME_LENGTH = 256
export const MAX_CUSTOM_ENDPOINT_MODELS = 500
export const MAX_CUSTOM_ENDPOINT_CONTEXT_LENGTH = 100_000_000
export const MAX_PROVIDER_CREDENTIAL_KEY_LENGTH = 128
export const MAX_PROVIDER_CREDENTIAL_VALUE_LENGTH = 8192
export const MAX_POOL_CREDENTIAL_INDEX = 10_000
export const MAX_OAUTH_CODE_LENGTH = 4096
export const MAX_OAUTH_WAIT_SECONDS = 25

export const MAX_ARCHIVE_PATH_LENGTH = 1024
export const MAX_PROFILE_NAME_LENGTH = 64
export const MAX_PROFILE_MODEL_FIELD_LENGTH = 256
export const MAX_WEBHOOK_NAME_LENGTH = 128
export const MAX_WEBHOOK_ARRAY_ITEMS = 50
export const MAX_WEBHOOK_ITEM_LENGTH = 256
export const MAX_WEBHOOK_DESCRIPTION_LENGTH = 1024
export const MAX_WEBHOOK_TEXT_LENGTH = 32_768
export const MAX_WEBHOOK_SECRET_LENGTH = 4096
export const MAX_MOA_PRESETS = 32
export const MAX_MOA_PRESET_NAME_LENGTH = 64
export const MAX_MOA_REFERENCE_MODELS = 16
export const MAX_MOA_TEMPERATURE = 2
export const MIN_MOA_TIMEOUT_SECONDS = 1
export const MAX_MOA_TIMEOUT_SECONDS = 600
export const MAX_MEMORY_PROVIDER_VALUES = 64
export const MAX_MEMORY_PROVIDER_KEY_LENGTH = 256
export const MAX_MEMORY_PROVIDER_VALUE_LENGTH = 16_384

export interface HermesAttachmentPayload {
  name: string
  mimeType: string
  dataBase64: string
}

/** Rejects non-strings, empty/whitespace keys, control characters, and prototype-pollution property names. */
export function isSafeRecordKey(key: unknown): key is string {
  if (typeof key !== 'string') return false
  const trimmed = key.trim()
  if (trimmed.length === 0) return false
  if (CONTROL_CHARS_RE.test(key)) return false
  if (PROTOTYPE_POLLUTION_KEYS.has(key) || PROTOTYPE_POLLUTION_KEYS.has(trimmed)) return false
  return true
}

/** Validates and trims an IPC account identifier before any store lookup or `.trim()`. */
export function validateAccountId(id: unknown): string {
  if (!isSafeRecordKey(id)) {
    throw new TypeError('Invalid accountId')
  }
  return id.trim()
}

function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

function optionalSafeString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new TypeError(`Invalid proxy ${field}`)
  if (CONTROL_CHARS_RE.test(value)) throw new TypeError(`Invalid proxy ${field}`)
  return value
}

/** Validates an untrusted IPC proxy configuration object, rejecting arrays and non-string fields. */
export function validateProxyConfig(raw: unknown): MuseProxyConfigInput {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid proxy config')
  }
  const mode = raw['mode']
  if (typeof mode !== 'string' || !PROXY_MODES.has(mode as MuseProxyMode)) {
    throw new TypeError('Invalid proxy mode')
  }

  const host = optionalSafeString(raw['host'], 'host')
  const username = optionalSafeString(raw['username'], 'username')
  const password = optionalSafeString(raw['password'], 'password')
  const rawPort = raw['port']
  if (rawPort !== undefined && typeof rawPort !== 'number') {
    throw new TypeError('Invalid proxy port')
  }

  if (mode === 'direct') {
    return { mode: 'direct' }
  }

  if (rawPort !== undefined && (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535)) {
    throw new TypeError('Invalid proxy port')
  }

  return {
    mode: mode as MuseProxyMode,
    ...(host !== undefined ? { host } : {}),
    ...(rawPort !== undefined ? { port: rawPort } : {}),
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {})
  }
}

const CLEAN_BASE64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/
const BODY_WITH_WS_RE = /^[A-Za-z0-9+/_\s-]+$/
const WHITESPACE_CHUNK_SIZE = 65_536
const WHITESPACE_RE = /\s/

function isWhitespaceCode(raw: string, index: number): boolean {
  const code = raw.charCodeAt(index)
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12 ||
    (code >= 128 && WHITESPACE_RE.test(raw[index]!))
}

export function estimateBase64Bytes(raw: string): number {
  if (raw.length === 0 || raw.length > MAX_BASE64_INPUT_LENGTH) {
    throw new RangeError('Attachment payload exceeds maximum allowed size or is empty')
  }
  let start = 0
  if (raw.startsWith('data:')) {
    const commaIdx = raw.indexOf(',')
    if (commaIdx < 0) throw new TypeError('Invalid attachment data URL')
    start = commaIdx + 1
  }
  const payload = start === 0 ? raw : raw.slice(start)
  if (CLEAN_BASE64_RE.test(payload)) {
    const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
    if (payload.length <= padding) {
      throw new TypeError('Invalid attachment base64 payload')
    }
    return Math.floor((payload.length * 3) / 4) - padding
  }

  let end = raw.length
  let padding = 0
  while (end > start) {
    const code = raw.charCodeAt(end - 1)
    if (code === 61) {
      padding += 1
      if (padding > 2) throw new TypeError('Invalid attachment base64 payload')
      end -= 1
    } else if (isWhitespaceCode(raw, end - 1)) {
      end -= 1
    } else {
      break
    }
  }

  const body = raw.slice(start, end)
  if (body.length > 0 && !BODY_WITH_WS_RE.test(body)) {
    throw new TypeError('Invalid attachment base64 payload')
  }
  let cleanLen = padding
  for (let pos = 0; pos < body.length; pos += WHITESPACE_CHUNK_SIZE) {
    const chunk = body.slice(pos, pos + WHITESPACE_CHUNK_SIZE)
    cleanLen += chunk.replace(/\s+/g, '').length
  }
  if (cleanLen <= padding) {
    throw new TypeError('Invalid attachment base64 payload')
  }
  return Math.floor((cleanLen * 3) / 4) - padding
}

/** Validates attachment list bounds (<= 10 items, string types, <= 25 MB per image, <= 100 MB decoded per item). */
export function validateAttachments(attachments: unknown): HermesAttachmentPayload[] | undefined {
  if (attachments === undefined) return undefined
  if (!Array.isArray(attachments)) {
    throw new TypeError('Attachments must be an array')
  }
  if (attachments.length > MAX_IPC_ATTACHMENTS) {
    throw new RangeError(`单次最多附加 ${MAX_IPC_ATTACHMENTS} 个文件`)
  }
  const validated: HermesAttachmentPayload[] = []
  for (const item of attachments) {
    if (!isPlainRecord(item)) {
      throw new TypeError('Invalid attachment entry')
    }
    const name = item['name']
    const mimeType = item['mimeType']
    const dataBase64 = item['dataBase64']
    if (typeof name !== 'string' || !name.trim() || CONTROL_CHARS_RE.test(name)) {
      throw new TypeError('Invalid attachment name')
    }
    if (typeof mimeType !== 'string' || CONTROL_CHARS_RE.test(mimeType)) {
      throw new TypeError('Invalid attachment mimeType')
    }
    if (typeof dataBase64 !== 'string') {
      throw new TypeError('Invalid attachment dataBase64')
    }
    const decodedBytes = estimateBase64Bytes(dataBase64)
    const isImage = mimeType.trim().toLowerCase().startsWith('image/')
    if (isImage && decodedBytes > MAX_IPC_IMAGE_ATTACHMENT_BYTES) {
      throw new RangeError('单张图片大小不能超过 25 MB')
    }
    if (decodedBytes > MAX_IPC_ATTACHMENT_BYTES) {
      throw new RangeError('单个附件大小不能超过 100 MB')
    }
    validated.push({ name, mimeType, dataBase64 })
  }
  return validated
}

function optionalIdentifierString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > MAX_RPC_IDENTIFIER_LENGTH ||
    CONTROL_CHARS_RE.test(value)
  ) {
    throw new TypeError(`Invalid ${field}`)
  }
  return value
}

export interface ValidatedForceInterruptSessionRequest {
  accountId: string
  op: 'forceInterruptSession'
  botId?: string
  sessionId?: string
  sessionKey?: string
  confirmed: true
  requestId?: string
}

/** Validates forceInterruptSession RPC payloads, requiring explicit `confirmed === true`. */
export function validateForceInterruptSessionRequest(raw: unknown): ValidatedForceInterruptSessionRequest {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid forceInterruptSession request')
  }
  const accountId = validateAccountId(raw['accountId'])
  if (accountId.startsWith(':')) {
    throw new TypeError('Invalid accountId')
  }
  if (raw['op'] !== 'forceInterruptSession') {
    throw new TypeError('Invalid forceInterruptSession op')
  }
  if (raw['confirmed'] !== true) {
    throw new TypeError('forceInterruptSession requires confirmed === true')
  }
  const botId = optionalIdentifierString(raw['botId'], 'botId')
  const sessionId = optionalIdentifierString(raw['sessionId'], 'sessionId')
  const sessionKey = optionalIdentifierString(raw['sessionKey'], 'sessionKey')
  const requestId = optionalIdentifierString(raw['requestId'], 'requestId')
  return {
    accountId,
    op: 'forceInterruptSession',
    confirmed: true,
    ...(botId !== undefined ? { botId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(sessionKey !== undefined ? { sessionKey } : {}),
    ...(requestId !== undefined ? { requestId } : {})
  }
}

export interface ValidatedDecideClarifyRequest {
  accountId: string
  op: 'decideClarify'
  clarifyId: string
  botId?: string
  sessionId?: string
  sessionKey?: string
  outcome: 'submitted' | 'cancelled'
  answers: Record<string, string | string[] | null>
}

/** Validates decideClarify RPC payloads, enforcing outcome, clarifyId, and answer bounds. */
export function validateDecideClarifyRequest(raw: unknown): ValidatedDecideClarifyRequest {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid decideClarify request')
  }
  const accountId = validateAccountId(raw['accountId'])
  if (accountId.startsWith(':')) {
    throw new TypeError('Invalid accountId')
  }
  if (raw['op'] !== 'decideClarify') {
    throw new TypeError('Invalid decideClarify op')
  }
  const clarifyId = raw['clarifyId']
  if (
    typeof clarifyId !== 'string' ||
    clarifyId.trim().length === 0 ||
    clarifyId.length > MAX_CLARIFY_ID_LENGTH ||
    CONTROL_CHARS_RE.test(clarifyId)
  ) {
    throw new TypeError('Invalid clarifyId')
  }
  const outcome = raw['outcome']
  if (outcome !== 'submitted' && outcome !== 'cancelled') {
    throw new TypeError('Invalid clarify outcome')
  }
  const rawAnswers = raw['answers']
  if (!isPlainRecord(rawAnswers)) {
    throw new TypeError('Clarify answers must be a plain object')
  }
  const entries = Object.entries(rawAnswers)
  if (entries.length > MAX_CLARIFY_ANSWERS) {
    throw new RangeError(`Clarify answers exceed maximum of ${MAX_CLARIFY_ANSWERS} entries`)
  }
  const answers: Record<string, string | string[] | null> = {}
  for (const [key, value] of entries) {
    if (!isSafeRecordKey(key) || key.length > MAX_CLARIFY_KEY_LENGTH) {
      throw new TypeError('Invalid clarify answer key')
    }
    if (value === null) {
      answers[key] = null
      continue
    }
    if (typeof value === 'string') {
      if (value.length > MAX_CLARIFY_ANSWER_TEXT_LENGTH) {
        throw new RangeError(`Clarify answer text exceeds ${MAX_CLARIFY_ANSWER_TEXT_LENGTH} characters`)
      }
      answers[key] = value
      continue
    }
    if (Array.isArray(value)) {
      if (value.length > MAX_CLARIFY_ANSWER_ARRAY_LENGTH) {
        throw new RangeError(`Clarify answer selections exceed ${MAX_CLARIFY_ANSWER_ARRAY_LENGTH} items`)
      }
      const items: string[] = []
      for (const item of value) {
        if (typeof item !== 'string') {
          throw new TypeError('Invalid clarify answer array item')
        }
        if (item.length > MAX_CLARIFY_ANSWER_TEXT_LENGTH) {
          throw new RangeError(`Clarify answer text exceeds ${MAX_CLARIFY_ANSWER_TEXT_LENGTH} characters`)
        }
        items.push(item)
      }
      answers[key] = items
      continue
    }
    throw new TypeError('Invalid clarify answer value')
  }
  const botId = optionalIdentifierString(raw['botId'], 'botId')
  const sessionId = optionalIdentifierString(raw['sessionId'], 'sessionId')
  const sessionKey = optionalIdentifierString(raw['sessionKey'], 'sessionKey')
  return {
    accountId,
    op: 'decideClarify',
    clarifyId: clarifyId.trim(),
    outcome,
    answers,
    ...(botId !== undefined ? { botId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(sessionKey !== undefined ? { sessionKey } : {})
  }
}

export function validateVoiceStreamId(raw: unknown): string {
  if (!isSafeRecordKey(raw) || raw.trim().length > MAX_VOICE_STREAM_ID_LENGTH) {
    throw new TypeError('Invalid streamId')
  }
  return raw.trim()
}

export function validateVoiceSampleRate(raw: unknown): number {
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < MIN_VOICE_SAMPLE_RATE ||
    raw > MAX_VOICE_SAMPLE_RATE
  ) {
    throw new RangeError(`sampleRate must be an integer between ${MIN_VOICE_SAMPLE_RATE} and ${MAX_VOICE_SAMPLE_RATE}`)
  }
  return raw
}

export function validateVoiceStreamStartRequest(raw: unknown): {
  accountId: string
  op: 'startVoiceTranscribeStream'
  streamId: string
  sampleRate: number
} {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid startVoiceTranscribeStream request')
  }
  const accountId = validateAccountId(raw['accountId'])
  if (accountId.startsWith(':')) {
    throw new TypeError('Invalid accountId')
  }
  if (raw['op'] !== 'startVoiceTranscribeStream') {
    throw new TypeError('Invalid startVoiceTranscribeStream op')
  }
  return {
    accountId,
    op: 'startVoiceTranscribeStream',
    streamId: validateVoiceStreamId(raw['streamId']),
    sampleRate: validateVoiceSampleRate(raw['sampleRate'])
  }
}

export function validateVoiceStreamControlRequest(raw: unknown): {
  accountId: string
  op: 'finishVoiceTranscribeStream' | 'cancelVoiceTranscribeStream'
  streamId: string
} {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid voice stream control request')
  }
  const accountId = validateAccountId(raw['accountId'])
  if (accountId.startsWith(':')) {
    throw new TypeError('Invalid accountId')
  }
  const op = raw['op']
  if (op !== 'finishVoiceTranscribeStream' && op !== 'cancelVoiceTranscribeStream') {
    throw new TypeError('Invalid voice stream control op')
  }
  return {
    accountId,
    op,
    streamId: validateVoiceStreamId(raw['streamId'])
  }
}

export function validateVoiceChunkPayload(raw: unknown): {
  accountId: string
  streamId: string
  pcm: Uint8Array
} {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid voice chunk payload')
  }
  const accountId = validateAccountId(raw['accountId'])
  if (accountId.startsWith(':')) {
    throw new TypeError('Invalid accountId')
  }
  const streamId = validateVoiceStreamId(raw['streamId'])
  const pcm = raw['pcm']
  if (!(pcm instanceof Uint8Array)) {
    throw new TypeError('Voice chunk pcm must be a Uint8Array or Buffer')
  }
  if (pcm.byteLength === 0 || pcm.byteLength > MAX_VOICE_CHUNK_BYTES) {
    throw new RangeError(`Voice chunk size must be between 1 and ${MAX_VOICE_CHUNK_BYTES} bytes`)
  }
  return { accountId, streamId, pcm }
}

function validateNonColonAccountId(raw: unknown): string {
  const accountId = validateAccountId(raw)
  if (accountId.startsWith(':')) {
    throw new TypeError('Invalid accountId')
  }
  return accountId
}

function requireSafeIdentifier(value: unknown, field: string): string {
  if (!isSafeRecordKey(value)) {
    throw new TypeError(`Invalid ${field}`)
  }
  const trimmed = value.trim()
  if (trimmed.length > MAX_RPC_IDENTIFIER_LENGTH) {
    throw new RangeError(`${field} exceeds maximum length of ${MAX_RPC_IDENTIFIER_LENGTH}`)
  }
  return trimmed
}

function optionalSafeIdentifier(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  return requireSafeIdentifier(value, field)
}

function validateSafeIntRange(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`Invalid ${field}`)
  }
  if (value < min || value > max) {
    throw new RangeError(`${field} must be between ${min} and ${max}`)
  }
  return value
}

function optionalSafeIntRange(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  return validateSafeIntRange(value, field, min, max)
}

export function validateGetSidebarSessionsRequest(
  raw: unknown
): Extract<HermesChatRpcRequest, { op: 'getSidebarSessions' }> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid getSidebarSessions request')
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== 'getSidebarSessions') {
    throw new TypeError('Invalid getSidebarSessions op')
  }
  const recentsProfile = optionalSafeIdentifier(raw['recentsProfile'], 'recentsProfile')
  const recentsLimit = optionalSafeIntRange(raw['recentsLimit'], 'recentsLimit', 1, MAX_SESSION_PARITY_LIMIT)
  const cronLimit = optionalSafeIntRange(raw['cronLimit'], 'cronLimit', 1, MAX_SESSION_PARITY_LIMIT)
  const messagingLimit = optionalSafeIntRange(raw['messagingLimit'], 'messagingLimit', 1, MAX_SESSION_PARITY_LIMIT)
  return {
    accountId,
    op: 'getSidebarSessions',
    ...(recentsProfile !== undefined ? { recentsProfile } : {}),
    ...(recentsLimit !== undefined ? { recentsLimit } : {}),
    ...(cronLimit !== undefined ? { cronLimit } : {}),
    ...(messagingLimit !== undefined ? { messagingLimit } : {})
  }
}

export function validateGetSessionTimelineRequest(
  raw: unknown
): Extract<HermesChatRpcRequest, { op: 'getSessionTimeline' }> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid getSessionTimeline request')
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== 'getSessionTimeline') {
    throw new TypeError('Invalid getSessionTimeline op')
  }
  const sessionId = requireSafeIdentifier(raw['sessionId'], 'sessionId')
  const limit = optionalSafeIntRange(raw['limit'], 'limit', 1, MAX_SESSION_PARITY_LIMIT)
  const afterRowId = optionalSafeIntRange(raw['afterRowId'], 'afterRowId', 0, Number.MAX_SAFE_INTEGER)
  return {
    accountId,
    op: 'getSessionTimeline',
    sessionId,
    ...(limit !== undefined ? { limit } : {}),
    ...(afterRowId !== undefined ? { afterRowId } : {})
  }
}

export function validateGetSessionMessagesAroundRequest(
  raw: unknown
): Extract<HermesChatRpcRequest, { op: 'getSessionMessagesAround' }> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid getSessionMessagesAround request')
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== 'getSessionMessagesAround') {
    throw new TypeError('Invalid getSessionMessagesAround op')
  }
  const sessionId = requireSafeIdentifier(raw['sessionId'], 'sessionId')
  const rowId = validateSafeIntRange(raw['rowId'], 'rowId', 1, Number.MAX_SAFE_INTEGER)
  const limit = optionalSafeIntRange(raw['limit'], 'limit', 1, MAX_SESSION_MESSAGES_AROUND_LIMIT)
  return {
    accountId,
    op: 'getSessionMessagesAround',
    sessionId,
    rowId,
    ...(limit !== undefined ? { limit } : {})
  }
}

export function validateGetSessionLatestDescendantRequest(
  raw: unknown
): Extract<HermesChatRpcRequest, { op: 'getSessionLatestDescendant' }> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid getSessionLatestDescendant request')
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== 'getSessionLatestDescendant') {
    throw new TypeError('Invalid getSessionLatestDescendant op')
  }
  return {
    accountId,
    op: 'getSessionLatestDescendant',
    sessionId: requireSafeIdentifier(raw['sessionId'], 'sessionId')
  }
}

export function validateBranchStoredSessionRequest(
  raw: unknown
): Extract<HermesChatRpcRequest, { op: 'branchStoredSession' }> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid branchStoredSession request')
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== 'branchStoredSession') {
    throw new TypeError('Invalid branchStoredSession op')
  }
  const parentSessionId = requireSafeIdentifier(raw['parentSessionId'], 'parentSessionId')
  const idempotencyKey = optionalSafeIdentifier(raw['idempotencyKey'], 'idempotencyKey')
  const throughMessageId = optionalSafeIntRange(raw['throughMessageId'], 'throughMessageId', 1, Number.MAX_SAFE_INTEGER)

  let title: string | undefined
  if (raw['title'] !== undefined) {
    if (typeof raw['title'] !== 'string' || CONTROL_CHARS_RE.test(raw['title']) || !raw['title'].trim()) {
      throw new TypeError('Invalid branch title')
    }
    const trimmed = raw['title'].trim()
    if (trimmed.length > MAX_BRANCH_TITLE_LENGTH) {
      throw new RangeError(`Branch title exceeds maximum length of ${MAX_BRANCH_TITLE_LENGTH}`)
    }
    title = trimmed
  }

  let messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }> | undefined
  if (raw['messages'] !== undefined) {
    if (!Array.isArray(raw['messages'])) {
      throw new TypeError('Branch messages must be an array')
    }
    if (raw['messages'].length < 1 || raw['messages'].length > MAX_BRANCH_MESSAGES) {
      throw new RangeError(`Branch messages must contain between 1 and ${MAX_BRANCH_MESSAGES} items`)
    }
    let totalContentChars = 0
    messages = raw['messages'].map((entry) => {
      if (!isPlainRecord(entry)) {
        throw new TypeError('Invalid branch message entry')
      }
      const role = entry['role']
      if (role !== 'user' && role !== 'assistant' && role !== 'system') {
        throw new TypeError('Invalid branch message role')
      }
      const content = entry['content']
      if (
        typeof content !== 'string' ||
        MESSAGE_CONTENT_CONTROL_CHARS_RE.test(content) ||
        content.trim().length === 0
      ) {
        throw new TypeError('Invalid branch message content')
      }
      if (content.length > MAX_BRANCH_MESSAGE_CONTENT_LENGTH) {
        throw new RangeError(`Branch message content exceeds ${MAX_BRANCH_MESSAGE_CONTENT_LENGTH} characters`)
      }
      totalContentChars += content.length
      if (totalContentChars > MAX_BRANCH_MESSAGES_TOTAL_CHARS) {
        throw new RangeError(`Branch messages total content exceeds ${MAX_BRANCH_MESSAGES_TOTAL_CHARS} characters`)
      }
      return { role, content }
    })
  }

  return {
    accountId,
    op: 'branchStoredSession',
    parentSessionId,
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    ...(throughMessageId !== undefined ? { throughMessageId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(messages !== undefined ? { messages } : {})
  }
}

export function validateCountEmptySessionsRequest(
  raw: unknown
): Extract<HermesChatRpcRequest, { op: 'countEmptySessions' }> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid countEmptySessions request')
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== 'countEmptySessions') {
    throw new TypeError('Invalid countEmptySessions op')
  }
  return { accountId, op: 'countEmptySessions' }
}

export function validateDeleteEmptySessionsRequest(
  raw: unknown
): Extract<HermesChatRpcRequest, { op: 'deleteEmptySessions' }> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid deleteEmptySessions request')
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== 'deleteEmptySessions') {
    throw new TypeError('Invalid deleteEmptySessions op')
  }
  return { accountId, op: 'deleteEmptySessions' }
}

export function validateBulkDeleteSessionsRequest(
  raw: unknown
): Extract<HermesChatRpcRequest, { op: 'bulkDeleteSessions' }> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid bulkDeleteSessions request')
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== 'bulkDeleteSessions') {
    throw new TypeError('Invalid bulkDeleteSessions op')
  }
  const rawIds = raw['ids']
  if (!Array.isArray(rawIds)) {
    throw new TypeError('bulkDeleteSessions ids must be an array')
  }
  if (rawIds.length < 1 || rawIds.length > MAX_BULK_DELETE_SESSIONS) {
    throw new RangeError(`bulkDeleteSessions ids must contain between 1 and ${MAX_BULK_DELETE_SESSIONS} items`)
  }
  const ids = rawIds.map((id) => requireSafeIdentifier(id, 'sessionId'))
  return { accountId, op: 'bulkDeleteSessions', ids }
}

const PROVIDER_ID_RE = /^[a-zA-Z0-9._-]+$/
const BLUEPRINT_KEY_RE = /^[a-zA-Z0-9._:-]+$/
const ACTION_NAME_RE = /^[a-zA-Z0-9._-]{1,128}$/
const CREDENTIAL_KEY_RE = /^[A-Z0-9_]{1,128}$/
const POOL_PROVIDER_RE = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i
const SKILL_HUB_SOURCE_RE = /^[a-zA-Z0-9._-]+$/

function assertAdminRequestOp<Op extends HermesAdminRpcRequest['op']>(
  raw: unknown,
  op: Op
): { record: Record<string, unknown>; accountId: string } {
  if (!isPlainRecord(raw)) {
    throw new TypeError(`Invalid ${op} request`)
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== op) {
    throw new TypeError(`Invalid ${op} op`)
  }
  return { record: raw, accountId }
}

function validateSingleSegmentIdentifier(
  value: unknown,
  field: string,
  maxLength = MAX_RPC_IDENTIFIER_LENGTH
): string {
  const trimmed = requireSafeIdentifier(value, field)
  if (trimmed.length > maxLength) {
    throw new RangeError(`${field} exceeds maximum length of ${maxLength}`)
  }
  if (trimmed === '.' || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new TypeError(`Invalid ${field}`)
  }
  return trimmed
}

function validateProviderId(value: unknown): string {
  const trimmed = validateSingleSegmentIdentifier(value, 'providerId', 128)
  if (!PROVIDER_ID_RE.test(trimmed)) {
    throw new TypeError('Invalid providerId')
  }
  return trimmed
}

function validateBlueprintKey(value: unknown): string {
  const trimmed = validateSingleSegmentIdentifier(value, 'blueprint', 256)
  if (!BLUEPRINT_KEY_RE.test(trimmed) || trimmed.startsWith(':') || trimmed.endsWith(':')) {
    throw new TypeError('Invalid blueprint')
  }
  return trimmed
}

function validateSkillHubTarget(value: unknown, field: 'identifier' | 'name'): string {
  const trimmed = requireSafeIdentifier(value, field)
  if (trimmed.length > MAX_SKILL_HUB_IDENTIFIER_LENGTH) {
    throw new RangeError(`${field} exceeds maximum length of ${MAX_SKILL_HUB_IDENTIFIER_LENGTH}`)
  }
  if (trimmed === '.' || trimmed.includes('..') || trimmed.includes('\\')) {
    throw new TypeError(`Invalid ${field}`)
  }
  return trimmed
}

function optionalFiniteNumberRange(
  value: unknown,
  field: string,
  min: number,
  max: number
): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`Invalid ${field}`)
  }
  if (value < min || value > max) {
    throw new RangeError(`${field} must be between ${min} and ${max}`)
  }
  return value
}

export function validateCancelJobRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'cancelJob' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'cancelJob')
  return {
    accountId,
    op: 'cancelJob',
    jobId: validateSingleSegmentIdentifier(record['jobId'], 'jobId')
  }
}

export function validateListJobBlueprintsRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'listJobBlueprints' }> {
  const { accountId } = assertAdminRequestOp(raw, 'listJobBlueprints')
  return { accountId, op: 'listJobBlueprints' }
}

export function validateInstantiateJobBlueprintRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'instantiateJobBlueprint' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'instantiateJobBlueprint')
  const blueprint = validateBlueprintKey(record['blueprint'])
  const rawValues = record['values']
  if (!isPlainRecord(rawValues)) {
    throw new TypeError('Blueprint values must be a plain object')
  }
  const entries = Object.entries(rawValues)
  if (entries.length > MAX_BLUEPRINT_VALUES) {
    throw new RangeError(`Blueprint values exceed maximum of ${MAX_BLUEPRINT_VALUES} entries`)
  }
  const values: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (!isSafeRecordKey(key) || key.trim().length > MAX_BLUEPRINT_KEY_LENGTH) {
      throw new TypeError('Invalid blueprint value key')
    }
    if (typeof value !== 'string' || MESSAGE_CONTENT_CONTROL_CHARS_RE.test(value)) {
      throw new TypeError('Invalid blueprint value')
    }
    if (value.length > MAX_BLUEPRINT_VALUE_LENGTH) {
      throw new RangeError(`Blueprint value exceeds ${MAX_BLUEPRINT_VALUE_LENGTH} characters`)
    }
    values[key.trim()] = value
  }
  return {
    accountId,
    op: 'instantiateJobBlueprint',
    blueprint,
    values
  }
}

export function validateListSkillHubSourcesRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'listSkillHubSources' }> {
  const { accountId } = assertAdminRequestOp(raw, 'listSkillHubSources')
  return { accountId, op: 'listSkillHubSources' }
}

export function validateListOfficialSkillsRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'listOfficialSkills' }> {
  const { accountId } = assertAdminRequestOp(raw, 'listOfficialSkills')
  return { accountId, op: 'listOfficialSkills' }
}

export function validateSearchSkillHubRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'searchSkillHub' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'searchSkillHub')
  const rawQuery = record['query']
  if (typeof rawQuery !== 'string' || CONTROL_CHARS_RE.test(rawQuery)) {
    throw new TypeError('Invalid search query')
  }
  const query = rawQuery.trim()
  if (query.length === 0) {
    throw new TypeError('Invalid search query')
  }
  if (query.length > MAX_SKILL_HUB_QUERY_LENGTH) {
    throw new RangeError(`Search query exceeds maximum length of ${MAX_SKILL_HUB_QUERY_LENGTH}`)
  }

  let source: string | undefined
  if (record['source'] !== undefined) {
    const rawSource = validateSingleSegmentIdentifier(record['source'], 'source', MAX_SKILL_HUB_SOURCE_LENGTH)
    if (!SKILL_HUB_SOURCE_RE.test(rawSource)) {
      throw new TypeError('Invalid source')
    }
    source = rawSource
  }

  const limit = optionalSafeIntRange(record['limit'], 'limit', 1, MAX_SKILL_HUB_LIMIT)
  return {
    accountId,
    op: 'searchSkillHub',
    query,
    ...(source !== undefined ? { source } : {}),
    ...(limit !== undefined ? { limit } : {})
  }
}

export function validatePreviewSkillHubRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'previewSkillHub' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'previewSkillHub')
  return {
    accountId,
    op: 'previewSkillHub',
    identifier: validateSkillHubTarget(record['identifier'], 'identifier')
  }
}

export function validateScanSkillHubRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'scanSkillHub' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'scanSkillHub')
  return {
    accountId,
    op: 'scanSkillHub',
    identifier: validateSkillHubTarget(record['identifier'], 'identifier')
  }
}

export function validateInstallSkillHubRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'installSkillHub' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'installSkillHub')
  return {
    accountId,
    op: 'installSkillHub',
    identifier: validateSkillHubTarget(record['identifier'], 'identifier')
  }
}

export function validateUninstallSkillHubRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'uninstallSkillHub' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'uninstallSkillHub')
  return {
    accountId,
    op: 'uninstallSkillHub',
    name: validateSkillHubTarget(record['name'], 'name')
  }
}

export function validateUpdateSkillHubRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'updateSkillHub' }> {
  const { accountId } = assertAdminRequestOp(raw, 'updateSkillHub')
  return { accountId, op: 'updateSkillHub' }
}

export function validateListSkillHubUpdatesRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'listSkillHubUpdates' }> {
  const { accountId } = assertAdminRequestOp(raw, 'listSkillHubUpdates')
  return { accountId, op: 'listSkillHubUpdates' }
}

export function validateGetGatewayActionStatusRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getGatewayActionStatus' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'getGatewayActionStatus')
  const name = validateSingleSegmentIdentifier(record['name'], 'name', MAX_GATEWAY_ACTION_NAME_LENGTH)
  if (!ACTION_NAME_RE.test(name)) {
    throw new TypeError('Invalid action name')
  }
  const lines = optionalSafeIntRange(record['lines'], 'lines', 1, MAX_GATEWAY_ACTION_LINES)
  const actionId = optionalSafeIdentifier(record['actionId'], 'actionId')
  return {
    accountId,
    op: 'getGatewayActionStatus',
    name,
    ...(lines !== undefined ? { lines } : {}),
    ...(actionId !== undefined ? { actionId } : {})
  }
}

function validateCredentialSecretText(raw: unknown, field: 'value' | 'apiKey'): string {
  if (typeof raw !== 'string' || CONTROL_CHARS_RE.test(raw)) {
    throw new TypeError(`Invalid credential ${field}`)
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new TypeError(`Invalid credential ${field}`)
  }
  if (trimmed.length > MAX_PROVIDER_CREDENTIAL_VALUE_LENGTH) {
    throw new RangeError(`Credential ${field} exceeds maximum length of ${MAX_PROVIDER_CREDENTIAL_VALUE_LENGTH}`)
  }
  return trimmed
}

export function validateValidateProviderCredentialRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'validateProviderCredential' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'validateProviderCredential')
  const key = validateSingleSegmentIdentifier(record['key'], 'key', MAX_PROVIDER_CREDENTIAL_KEY_LENGTH)
  if (!CREDENTIAL_KEY_RE.test(key)) {
    throw new TypeError('Invalid credential key')
  }
  const value = validateCredentialSecretText(record['value'], 'value')
  const apiKey =
    record['apiKey'] === undefined ? undefined : validateCredentialSecretText(record['apiKey'], 'apiKey')
  return {
    accountId,
    op: 'validateProviderCredential',
    key,
    value,
    ...(apiKey !== undefined ? { apiKey } : {})
  }
}

export function validateDeletePoolCredentialRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'deletePoolCredential' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'deletePoolCredential')
  const provider = validateSingleSegmentIdentifier(record['provider'], 'provider', 128)
  if (!POOL_PROVIDER_RE.test(provider)) {
    throw new TypeError('Invalid provider')
  }
  const index = validateSafeIntRange(record['index'], 'index', 1, MAX_POOL_CREDENTIAL_INDEX)
  return {
    accountId,
    op: 'deletePoolCredential',
    provider,
    index
  }
}

export function validateListProviderOAuthRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'listProviderOAuth' }> {
  const { accountId } = assertAdminRequestOp(raw, 'listProviderOAuth')
  return { accountId, op: 'listProviderOAuth' }
}

export function validateStartProviderOAuthRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'startProviderOAuth' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'startProviderOAuth')
  return {
    accountId,
    op: 'startProviderOAuth',
    providerId: validateProviderId(record['providerId'])
  }
}

export function validatePollProviderOAuthRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'pollProviderOAuth' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'pollProviderOAuth')
  const providerId = validateProviderId(record['providerId'])
  const sessionId = validateSingleSegmentIdentifier(record['sessionId'], 'sessionId')
  const waitSeconds = optionalFiniteNumberRange(record['waitSeconds'], 'waitSeconds', 0, MAX_OAUTH_WAIT_SECONDS)
  return {
    accountId,
    op: 'pollProviderOAuth',
    providerId,
    sessionId,
    ...(waitSeconds !== undefined ? { waitSeconds } : {})
  }
}

export function validateSubmitProviderOAuthRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'submitProviderOAuth' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'submitProviderOAuth')
  const providerId = validateProviderId(record['providerId'])
  const sessionId = validateSingleSegmentIdentifier(record['sessionId'], 'sessionId')
  const rawCode = record['code']
  if (typeof rawCode !== 'string' || CONTROL_CHARS_RE.test(rawCode)) {
    throw new TypeError('Invalid OAuth code')
  }
  const code = rawCode.trim()
  if (code.length === 0) {
    throw new TypeError('Invalid OAuth code')
  }
  if (code.length > MAX_OAUTH_CODE_LENGTH) {
    throw new RangeError(`OAuth code exceeds maximum length of ${MAX_OAUTH_CODE_LENGTH}`)
  }
  return {
    accountId,
    op: 'submitProviderOAuth',
    providerId,
    sessionId,
    code
  }
}

export function validateCancelProviderOAuthSessionRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'cancelProviderOAuthSession' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'cancelProviderOAuthSession')
  return {
    accountId,
    op: 'cancelProviderOAuthSession',
    sessionId: validateSingleSegmentIdentifier(record['sessionId'], 'sessionId')
  }
}

export function validateDisconnectProviderOAuthRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'disconnectProviderOAuth' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'disconnectProviderOAuth')
  const providerId = validateProviderId(record['providerId'])
  const rawMode = record['mode']
  let mode: 'disconnect' | 'sign_out' | undefined
  if (rawMode !== undefined) {
    if (rawMode !== 'disconnect' && rawMode !== 'sign_out') {
      throw new TypeError('Invalid disconnect mode')
    }
    mode = rawMode
  }
  const sub = optionalSafeIdentifier(record['sub'], 'sub')
  return {
    accountId,
    op: 'disconnectProviderOAuth',
    providerId,
    ...(mode !== undefined ? { mode } : {}),
    ...(sub !== undefined ? { sub } : {})
  }
}

export function validatePollNousOAuthHandoffRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'pollNousOAuthHandoff' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'pollNousOAuthHandoff')
  const since = optionalSafeIdentifier(record['since'], 'since')
  const waitSeconds = optionalFiniteNumberRange(record['waitSeconds'], 'waitSeconds', 0, MAX_OAUTH_WAIT_SECONDS)
  return {
    accountId,
    op: 'pollNousOAuthHandoff',
    ...(since !== undefined ? { since } : {}),
    ...(waitSeconds !== undefined ? { waitSeconds } : {})
  }
}

export function validateStartMcpOAuthRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'startMcpOAuth' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'startMcpOAuth')
  return {
    accountId,
    op: 'startMcpOAuth',
    name: validateSingleSegmentIdentifier(record['name'], 'name')
  }
}

export function validatePollMcpOAuthRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'pollMcpOAuth' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'pollMcpOAuth')
  return {
    accountId,
    op: 'pollMcpOAuth',
    name: validateSingleSegmentIdentifier(record['name'], 'name'),
    sessionId: validateSingleSegmentIdentifier(record['sessionId'], 'sessionId')
  }
}

export function validateCancelMcpOAuthRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'cancelMcpOAuth' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'cancelMcpOAuth')
  return {
    accountId,
    op: 'cancelMcpOAuth',
    name: validateSingleSegmentIdentifier(record['name'], 'name'),
    sessionId: validateSingleSegmentIdentifier(record['sessionId'], 'sessionId')
  }
}

function optionalMcpToolNameList(
  value: unknown,
  field: 'include' | 'exclude'
): string[] | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (!Array.isArray(value)) {
    throw new TypeError(`MCP tools ${field} must be an array or null`)
  }
  if (value.length > MAX_MCP_TOOL_FILTER_ITEMS) {
    throw new RangeError(`MCP tools ${field} exceed maximum of ${MAX_MCP_TOOL_FILTER_ITEMS} items`)
  }
  const seen = new Set<string>()
  const cleaned: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || CONTROL_CHARS_RE.test(item)) {
      throw new TypeError(`Invalid MCP tools ${field} entry`)
    }
    const trimmed = item.trim()
    if (!trimmed) {
      throw new TypeError(`Invalid MCP tools ${field} entry`)
    }
    if (trimmed.length > MAX_MCP_TOOL_NAME_LENGTH) {
      throw new RangeError(`MCP tools ${field} entry exceeds maximum length of ${MAX_MCP_TOOL_NAME_LENGTH}`)
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      cleaned.push(trimmed)
    }
  }
  return cleaned
}

export function validateUpdateMcpServerToolsRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'updateMcpServerTools' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'updateMcpServerTools')
  const name = validateSingleSegmentIdentifier(record['name'], 'name', 256)
  const include = optionalMcpToolNameList(record['include'], 'include')
  const exclude = optionalMcpToolNameList(record['exclude'], 'exclude')
  return {
    accountId,
    op: 'updateMcpServerTools',
    name,
    ...(include !== undefined ? { include } : {}),
    ...(exclude !== undefined ? { exclude } : {})
  }
}

const CUSTOM_ENDPOINT_API_MODES = new Set<NonNullable<HermesCustomEndpointInput['apiMode']>>([
  '',
  'chat_completions',
  'codex_responses',
  'anthropic_messages'
])

export function validateSaveCustomEndpointRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'saveCustomEndpoint' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'saveCustomEndpoint')
  const rawEndpoint = record['endpoint']
  if (!isPlainRecord(rawEndpoint)) {
    throw new TypeError('Invalid custom endpoint payload')
  }
  const id = rawEndpoint['id'] === undefined
    ? undefined
    : typeof rawEndpoint['id'] === 'string' && !CONTROL_CHARS_RE.test(rawEndpoint['id']) && rawEndpoint['id'].trim().length <= 128
      ? rawEndpoint['id'].trim()
      : (() => { throw new TypeError('Invalid endpoint id') })()
  const name = typeof rawEndpoint['name'] === 'string' && !CONTROL_CHARS_RE.test(rawEndpoint['name'])
    ? rawEndpoint['name']
    : (() => { throw new TypeError('Invalid endpoint name') })()
  const baseUrl = typeof rawEndpoint['baseUrl'] === 'string' && !CONTROL_CHARS_RE.test(rawEndpoint['baseUrl'])
    ? rawEndpoint['baseUrl']
    : (() => { throw new TypeError('Invalid endpoint baseUrl') })()
  const model = typeof rawEndpoint['model'] === 'string' && !CONTROL_CHARS_RE.test(rawEndpoint['model'])
    ? rawEndpoint['model']
    : (() => { throw new TypeError('Invalid endpoint model') })()

  let apiKey: string | undefined
  if (rawEndpoint['apiKey'] !== undefined) {
    if (typeof rawEndpoint['apiKey'] !== 'string' || CONTROL_CHARS_RE.test(rawEndpoint['apiKey'])) {
      throw new TypeError('Invalid endpoint apiKey')
    }
    if (rawEndpoint['apiKey'].length > MAX_PROVIDER_CREDENTIAL_VALUE_LENGTH) {
      throw new RangeError(`Endpoint apiKey exceeds maximum length of ${MAX_PROVIDER_CREDENTIAL_VALUE_LENGTH}`)
    }
    apiKey = rawEndpoint['apiKey']
  }
  const clearApiKey = validateOptionalBoolean(rawEndpoint['clearApiKey'], 'clearApiKey')

  let apiMode: HermesCustomEndpointInput['apiMode']
  if (rawEndpoint['apiMode'] !== undefined) {
    if (
      typeof rawEndpoint['apiMode'] !== 'string' ||
      !CUSTOM_ENDPOINT_API_MODES.has(rawEndpoint['apiMode'] as NonNullable<HermesCustomEndpointInput['apiMode']>)
    ) {
      throw new TypeError('Invalid endpoint apiMode')
    }
    apiMode = rawEndpoint['apiMode'] as NonNullable<HermesCustomEndpointInput['apiMode']>
  }

  let contextLength: number | null | undefined
  if (rawEndpoint['contextLength'] !== undefined) {
    if (rawEndpoint['contextLength'] === null) {
      contextLength = null
    } else {
      contextLength = validateSafeIntRange(
        rawEndpoint['contextLength'],
        'contextLength',
        1,
        MAX_CUSTOM_ENDPOINT_CONTEXT_LENGTH
      )
    }
  }

  const discoverModels = validateOptionalBoolean(rawEndpoint['discoverModels'], 'discoverModels')
  const makeDefault = validateOptionalBoolean(rawEndpoint['makeDefault'], 'makeDefault')

  let models: string[] | undefined
  if (rawEndpoint['models'] !== undefined) {
    if (!Array.isArray(rawEndpoint['models'])) {
      throw new TypeError('Endpoint models must be an array')
    }
    if (rawEndpoint['models'].length > MAX_CUSTOM_ENDPOINT_MODELS) {
      throw new RangeError(`Endpoint models exceed maximum of ${MAX_CUSTOM_ENDPOINT_MODELS} items`)
    }
    models = rawEndpoint['models'].map((entry) => {
      if (typeof entry !== 'string' || CONTROL_CHARS_RE.test(entry) || !entry.trim()) {
        throw new TypeError('Invalid endpoint model entry')
      }
      if (entry.trim().length > MAX_PROFILE_MODEL_FIELD_LENGTH) {
        throw new RangeError(`Endpoint model entry exceeds maximum length of ${MAX_PROFILE_MODEL_FIELD_LENGTH}`)
      }
      return entry.trim()
    })
  }

  const endpoint: HermesCustomEndpointInput = {
    ...(id ? { id } : {}),
    name,
    baseUrl,
    model,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(clearApiKey !== undefined ? { clearApiKey } : {}),
    ...(apiMode !== undefined ? { apiMode } : {}),
    ...(contextLength !== undefined ? { contextLength } : {}),
    ...(discoverModels !== undefined ? { discoverModels } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(makeDefault !== undefined ? { makeDefault } : {})
  }
  return { accountId, op: 'saveCustomEndpoint', endpoint }
}

const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const WEBHOOK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/i
const WEBHOOK_SIGNATURES = new Set<NonNullable<HermesWebhookCreateInput['signature']>>([
  'generic',
  'github',
  'gitlab',
  'linear'
])
const MOA_EVERY_N_FANOUT_RE = /^every_n:([1-9]\d{0,2})$/
const MEMORY_PROVIDER_SURFACES = new Set<'declared' | 'raw'>(['declared', 'raw'])

function validateOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new TypeError(`Invalid ${field}`)
  }
  return value
}

function validateProfileName(value: unknown, field: 'profile' | 'name' = 'profile'): string {
  if (!isSafeRecordKey(value)) {
    throw new TypeError(`Invalid ${field}`)
  }
  const trimmed = value.trim()
  if (trimmed.length > MAX_PROFILE_NAME_LENGTH) {
    throw new RangeError(`${field} exceeds maximum length of ${MAX_PROFILE_NAME_LENGTH}`)
  }
  if (!PROFILE_NAME_RE.test(trimmed)) {
    throw new TypeError(`Invalid ${field}`)
  }
  return trimmed
}

function validateArchivePath(value: unknown, field: 'archive' | 'output', requireZip = false): string {
  if (typeof value !== 'string' || CONTROL_CHARS_RE.test(value)) {
    throw new TypeError(`Invalid ${field}`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new TypeError(`Invalid ${field}`)
  }
  if (trimmed.length > MAX_ARCHIVE_PATH_LENGTH) {
    throw new RangeError(`${field} exceeds maximum length of ${MAX_ARCHIVE_PATH_LENGTH}`)
  }
  if (trimmed.split(/[\\/]/).includes('..')) {
    throw new TypeError(`Invalid ${field}`)
  }
  if (requireZip && !trimmed.toLowerCase().endsWith('.zip')) {
    throw new TypeError(`Invalid ${field}`)
  }
  return trimmed
}

function validateWebhookName(value: unknown): string {
  if (!isSafeRecordKey(value)) {
    throw new TypeError('Invalid webhook name')
  }
  const trimmed = value.trim()
  if (trimmed.length > MAX_WEBHOOK_NAME_LENGTH) {
    throw new RangeError(`Webhook name exceeds maximum length of ${MAX_WEBHOOK_NAME_LENGTH}`)
  }
  if (trimmed.includes('..') || !WEBHOOK_NAME_RE.test(trimmed)) {
    throw new TypeError('Invalid webhook name')
  }
  return trimmed
}

function optionalWebhookString(
  value: unknown,
  field: string,
  maxLength: number,
  allowMultiline: boolean
): string | undefined {
  if (value === undefined) return undefined
  const re = allowMultiline ? MESSAGE_CONTENT_CONTROL_CHARS_RE : CONTROL_CHARS_RE
  if (typeof value !== 'string' || re.test(value)) {
    throw new TypeError(`Invalid webhook ${field}`)
  }
  if (value.length > maxLength) {
    throw new RangeError(`Webhook ${field} exceeds maximum length of ${maxLength}`)
  }
  return value
}

function optionalWebhookStringArray(value: unknown, field: 'events' | 'skills'): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new TypeError(`Webhook ${field} must be an array`)
  }
  if (value.length > MAX_WEBHOOK_ARRAY_ITEMS) {
    throw new RangeError(`Webhook ${field} exceed maximum of ${MAX_WEBHOOK_ARRAY_ITEMS} entries`)
  }
  return value.map((item) => {
    if (!isSafeRecordKey(item)) {
      throw new TypeError(`Invalid webhook ${field} entry`)
    }
    const trimmed = item.trim()
    if (trimmed.length > MAX_WEBHOOK_ITEM_LENGTH) {
      throw new RangeError(`Webhook ${field} entry exceeds maximum length of ${MAX_WEBHOOK_ITEM_LENGTH}`)
    }
    if (field === 'skills' && trimmed.split(/[\\/]/).includes('..')) {
      throw new TypeError('Invalid webhook skills entry')
    }
    return trimmed
  })
}

function validateBoundedModelField(value: unknown, field: 'provider' | 'model'): string {
  if (!isSafeRecordKey(value)) {
    throw new TypeError(`Invalid ${field}`)
  }
  const trimmed = value.trim()
  if (trimmed.length > MAX_PROFILE_MODEL_FIELD_LENGTH) {
    throw new RangeError(`${field} exceeds maximum length of ${MAX_PROFILE_MODEL_FIELD_LENGTH}`)
  }
  return trimmed
}

function optionalMoaSlotString(
  value: unknown,
  field: string,
  maxLength: number,
  rejectPrototypeKeys = false
): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || CONTROL_CHARS_RE.test(value)) {
    throw new TypeError(`Invalid MoA ${field}`)
  }
  const trimmed = value.trim()
  if (trimmed.length > maxLength) {
    throw new RangeError(`MoA ${field} exceeds maximum length of ${maxLength}`)
  }
  if (rejectPrototypeKeys && PROTOTYPE_POLLUTION_KEYS.has(trimmed)) {
    throw new TypeError(`Invalid MoA ${field}`)
  }
  return trimmed
}

function validateMoaModelSlot(raw: unknown, field: string): HermesMoaModelSlot {
  if (!isPlainRecord(raw)) {
    throw new TypeError(`Invalid MoA ${field}`)
  }
  const provider = optionalMoaSlotString(raw['provider'], `${field}.provider`, MAX_PROFILE_MODEL_FIELD_LENGTH, true)
  const model = optionalMoaSlotString(raw['model'], `${field}.model`, MAX_PROFILE_MODEL_FIELD_LENGTH, true)
  const reasoningEffort = optionalMoaSlotString(raw['reasoningEffort'], `${field}.reasoningEffort`, 64)
  const enabled = validateOptionalBoolean(raw['enabled'], `${field}.enabled`)
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(enabled !== undefined ? { enabled } : {})
  }
}

function validateMoaReferenceModels(raw: unknown, field: string): HermesMoaModelSlot[] {
  if (!Array.isArray(raw)) {
    throw new TypeError(`MoA ${field} must be an array`)
  }
  if (raw.length > MAX_MOA_REFERENCE_MODELS) {
    throw new RangeError(`MoA ${field} exceed maximum of ${MAX_MOA_REFERENCE_MODELS} entries`)
  }
  return raw.map((slot, index) => validateMoaModelSlot(slot, `${field}[${index}]`))
}

function optionalMoaTimeout(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  return optionalFiniteNumberRange(raw, 'referenceTimeout', MIN_MOA_TIMEOUT_SECONDS, MAX_MOA_TIMEOUT_SECONDS)
}

function optionalMoaDegradedPolicy(raw: unknown): 'loud' | 'silent' | undefined {
  if (raw === undefined) return undefined
  if (raw !== 'loud' && raw !== 'silent') {
    throw new TypeError('Invalid degradedReferencePolicy')
  }
  return raw
}

function optionalMoaFanout(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || CONTROL_CHARS_RE.test(raw)) {
    throw new TypeError('Invalid MoA fanout')
  }
  const trimmed = raw.trim()
  if (trimmed === 'user_turn' || trimmed === 'per_iteration' || MOA_EVERY_N_FANOUT_RE.test(trimmed)) {
    return trimmed
  }
  throw new TypeError('Invalid MoA fanout')
}

function validateMoaPresetKey(raw: unknown, field: string): string {
  if (!isSafeRecordKey(raw)) {
    throw new TypeError(`Invalid MoA ${field}`)
  }
  const trimmed = raw.trim()
  if (trimmed.length > MAX_MOA_PRESET_NAME_LENGTH) {
    throw new RangeError(`MoA ${field} exceeds maximum length of ${MAX_MOA_PRESET_NAME_LENGTH}`)
  }
  return trimmed
}

function validateMoaPreset(raw: unknown): HermesMoaPreset {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid MoA preset')
  }
  const referenceModels = validateMoaReferenceModels(raw['referenceModels'], 'referenceModels')
  const aggregator = validateMoaModelSlot(raw['aggregator'], 'aggregator')
  const referenceTemperature = optionalFiniteNumberRange(
    raw['referenceTemperature'],
    'referenceTemperature',
    0,
    MAX_MOA_TEMPERATURE
  )
  const aggregatorTemperature = optionalFiniteNumberRange(
    raw['aggregatorTemperature'],
    'aggregatorTemperature',
    0,
    MAX_MOA_TEMPERATURE
  )
  const referenceTimeout = optionalMoaTimeout(raw['referenceTimeout'])
  const degradedReferencePolicy = optionalMoaDegradedPolicy(raw['degradedReferencePolicy'])
  const fanout = optionalMoaFanout(raw['fanout'])
  if (typeof raw['enabled'] !== 'boolean') {
    throw new TypeError('Invalid MoA preset enabled')
  }
  return {
    referenceModels,
    aggregator,
    ...(referenceTemperature !== undefined ? { referenceTemperature } : {}),
    ...(aggregatorTemperature !== undefined ? { aggregatorTemperature } : {}),
    ...(referenceTimeout !== undefined ? { referenceTimeout } : {}),
    ...(degradedReferencePolicy !== undefined ? { degradedReferencePolicy } : {}),
    ...(fanout !== undefined ? { fanout } : {}),
    enabled: raw['enabled']
  }
}

function optionalMemoryProviderSurface(raw: unknown): 'declared' | 'raw' | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !MEMORY_PROVIDER_SURFACES.has(raw as 'declared' | 'raw')) {
    throw new TypeError('Invalid memory provider surface')
  }
  return raw as 'declared' | 'raw'
}

function sanitizeMemoryProviderNestedValue(value: unknown, depth: number): HermesMemoryProviderValue {
  if (depth > 6) {
    throw new RangeError('Memory provider value nesting depth exceeded')
  }
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Invalid memory provider number value')
    return value
  }
  if (typeof value === 'string') {
    if (MESSAGE_CONTENT_CONTROL_CHARS_RE.test(value)) {
      throw new TypeError('Invalid memory provider value')
    }
    if (value.length > MAX_MEMORY_PROVIDER_VALUE_LENGTH) {
      throw new RangeError(
        `Memory provider value exceeds maximum length of ${MAX_MEMORY_PROVIDER_VALUE_LENGTH}`
      )
    }
    return value
  }
  if (Array.isArray(value)) {
    const out = value.map((item) => sanitizeMemoryProviderNestedValue(item, depth + 1))
    if (JSON.stringify(out).length > MAX_MEMORY_PROVIDER_VALUE_LENGTH) {
      throw new RangeError(
        `Memory provider value exceeds maximum length of ${MAX_MEMORY_PROVIDER_VALUE_LENGTH}`
      )
    }
    return out
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const [k, v] of Object.entries(value)) {
      if (!isSafeRecordKey(k) || k.trim().length > MAX_MEMORY_PROVIDER_KEY_LENGTH) {
        throw new TypeError('Invalid memory provider nested key')
      }
      out[k.trim()] = sanitizeMemoryProviderNestedValue(v, depth + 1)
    }
    if (JSON.stringify(out).length > MAX_MEMORY_PROVIDER_VALUE_LENGTH) {
      throw new RangeError(
        `Memory provider value exceeds maximum length of ${MAX_MEMORY_PROVIDER_VALUE_LENGTH}`
      )
    }
    return out
  }
  throw new TypeError('Invalid memory provider value')
}

function validateMemoryProviderValues(raw: unknown): Record<string, HermesMemoryProviderValue> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Memory provider values must be a plain object')
  }
  const entries = Object.entries(raw)
  if (entries.length > MAX_MEMORY_PROVIDER_VALUES) {
    throw new RangeError(`Memory provider values exceed maximum of ${MAX_MEMORY_PROVIDER_VALUES} entries`)
  }
  const values: Record<string, HermesMemoryProviderValue> = {}
  for (const [key, value] of entries) {
    if (!isSafeRecordKey(key)) {
      throw new TypeError('Invalid memory provider value key')
    }
    const trimmedKey = key.trim()
    if (trimmedKey.length > MAX_MEMORY_PROVIDER_KEY_LENGTH) {
      throw new RangeError(
        `Memory provider value key exceeds maximum length of ${MAX_MEMORY_PROVIDER_KEY_LENGTH}`
      )
    }
    values[trimmedKey] = sanitizeMemoryProviderNestedValue(value, 0)
  }
  return values
}

export function validateGetSystemStatsRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getSystemStats' }> {
  const { accountId } = assertAdminRequestOp(raw, 'getSystemStats')
  return { accountId, op: 'getSystemStats' }
}

export function validateRunDoctorRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'runDoctor' }> {
  const { accountId } = assertAdminRequestOp(raw, 'runDoctor')
  return { accountId, op: 'runDoctor' }
}

export function validateRunSecurityAuditRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'runSecurityAudit' }> {
  const { accountId } = assertAdminRequestOp(raw, 'runSecurityAudit')
  return { accountId, op: 'runSecurityAudit' }
}

export function validateRunBackupRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'runBackup' }> {
  const { accountId } = assertAdminRequestOp(raw, 'runBackup')
  return { accountId, op: 'runBackup' }
}

export function validateDownloadBackupRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'downloadBackup' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'downloadBackup')
  return {
    accountId,
    op: 'downloadBackup',
    archive: validateArchivePath(record['archive'], 'archive', true)
  }
}

export function validateRestartGatewayRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'restartGateway' }> {
  const { accountId } = assertAdminRequestOp(raw, 'restartGateway')
  return { accountId, op: 'restartGateway' }
}

export function validateCheckHermesUpdateRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'checkHermesUpdate' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'checkHermesUpdate')
  const force = validateOptionalBoolean(record['force'], 'force')
  return {
    accountId,
    op: 'checkHermesUpdate',
    ...(force !== undefined ? { force } : {})
  }
}

export function validateListWebhooksRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'listWebhooks' }> {
  const { accountId } = assertAdminRequestOp(raw, 'listWebhooks')
  return { accountId, op: 'listWebhooks' }
}

export function validateEnableWebhooksRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'enableWebhooks' }> {
  const { accountId } = assertAdminRequestOp(raw, 'enableWebhooks')
  return { accountId, op: 'enableWebhooks' }
}

export function validateCreateWebhookRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'createWebhook' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'createWebhook')
  const rawWebhook = record['webhook']
  if (!isPlainRecord(rawWebhook)) {
    throw new TypeError('Invalid webhook payload')
  }
  const name = validateWebhookName(rawWebhook['name'])
  const description = optionalWebhookString(
    rawWebhook['description'],
    'description',
    MAX_WEBHOOK_DESCRIPTION_LENGTH,
    true
  )
  const events = optionalWebhookStringArray(rawWebhook['events'], 'events')
  const prompt = optionalWebhookString(rawWebhook['prompt'], 'prompt', MAX_WEBHOOK_TEXT_LENGTH, true)
  const script = optionalWebhookString(rawWebhook['script'], 'script', MAX_WEBHOOK_TEXT_LENGTH, true)
  const skills = optionalWebhookStringArray(rawWebhook['skills'], 'skills')
  const deliver = optionalWebhookString(rawWebhook['deliver'], 'deliver', MAX_WEBHOOK_ITEM_LENGTH, false)
  const deliverOnly = validateOptionalBoolean(rawWebhook['deliverOnly'], 'deliverOnly')
  const deliverChatId = optionalWebhookString(
    rawWebhook['deliverChatId'],
    'deliverChatId',
    MAX_WEBHOOK_ITEM_LENGTH,
    false
  )
  const secret = optionalWebhookString(rawWebhook['secret'], 'secret', MAX_WEBHOOK_SECRET_LENGTH, false)
  const rawSignature = rawWebhook['signature']
  let signature: HermesWebhookCreateInput['signature']
  if (rawSignature !== undefined) {
    if (
      typeof rawSignature !== 'string' ||
      !WEBHOOK_SIGNATURES.has(rawSignature as NonNullable<HermesWebhookCreateInput['signature']>)
    ) {
      throw new TypeError('Invalid webhook signature')
    }
    signature = rawSignature as NonNullable<HermesWebhookCreateInput['signature']>
  }

  const webhook: HermesWebhookCreateInput = {
    name,
    ...(description !== undefined ? { description } : {}),
    ...(events !== undefined ? { events } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(script !== undefined ? { script } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(deliver !== undefined ? { deliver } : {}),
    ...(deliverOnly !== undefined ? { deliverOnly } : {}),
    ...(deliverChatId !== undefined ? { deliverChatId } : {}),
    ...(secret !== undefined ? { secret } : {}),
    ...(signature !== undefined ? { signature } : {})
  }
  return { accountId, op: 'createWebhook', webhook }
}

export function validateToggleWebhookEnabledRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'toggleWebhookEnabled' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'toggleWebhookEnabled')
  const name = validateWebhookName(record['name'])
  if (typeof record['enabled'] !== 'boolean') {
    throw new TypeError('Invalid enabled')
  }
  return {
    accountId,
    op: 'toggleWebhookEnabled',
    name,
    enabled: record['enabled']
  }
}

export function validateDeleteWebhookRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'deleteWebhook' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'deleteWebhook')
  return {
    accountId,
    op: 'deleteWebhook',
    name: validateWebhookName(record['name'])
  }
}

export function validateUpdateProfileModelRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'updateProfileModel' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'updateProfileModel')
  const profile = record['profile'] === undefined ? undefined : validateProfileName(record['profile'], 'profile')
  const provider = validateBoundedModelField(record['provider'], 'provider')
  const model = validateBoundedModelField(record['model'], 'model')
  return {
    accountId,
    op: 'updateProfileModel',
    ...(profile !== undefined ? { profile } : {}),
    provider,
    model
  }
}

export function validateDescribeProfileAutoRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'describeProfileAuto' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'describeProfileAuto')
  const profile = record['profile'] === undefined ? undefined : validateProfileName(record['profile'], 'profile')
  const overwrite = validateOptionalBoolean(record['overwrite'], 'overwrite')
  return {
    accountId,
    op: 'describeProfileAuto',
    ...(profile !== undefined ? { profile } : {}),
    ...(overwrite !== undefined ? { overwrite } : {})
  }
}

export function validateExportProfileRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'exportProfile' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'exportProfile')
  const profile = record['profile'] === undefined ? undefined : validateProfileName(record['profile'], 'profile')
  const output = record['output'] === undefined ? undefined : validateArchivePath(record['output'], 'output')
  return {
    accountId,
    op: 'exportProfile',
    ...(profile !== undefined ? { profile } : {}),
    ...(output !== undefined ? { output } : {})
  }
}

export function validateImportProfileRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'importProfile' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'importProfile')
  const archive = validateArchivePath(record['archive'], 'archive')
  const name = record['name'] === undefined ? undefined : validateProfileName(record['name'], 'name')
  return {
    accountId,
    op: 'importProfile',
    archive,
    ...(name !== undefined ? { name } : {})
  }
}

export function validateGetMoaConfigRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getMoaConfig' }> {
  const { accountId } = assertAdminRequestOp(raw, 'getMoaConfig')
  return { accountId, op: 'getMoaConfig' }
}

export function validateSaveMoaConfigRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'saveMoaConfig' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'saveMoaConfig')
  const rawConfig = record['config']
  if (!isPlainRecord(rawConfig)) {
    throw new TypeError('Invalid MoA config')
  }
  const defaultPreset = validateMoaPresetKey(rawConfig['defaultPreset'], 'defaultPreset')
  const activePreset = validateMoaPresetKey(rawConfig['activePreset'], 'activePreset')

  const rawPresets = rawConfig['presets']
  if (!isPlainRecord(rawPresets)) {
    throw new TypeError('MoA presets must be a plain object')
  }
  const presetEntries = Object.entries(rawPresets)
  if (presetEntries.length < 1 || presetEntries.length > MAX_MOA_PRESETS) {
    throw new RangeError(`MoA presets must contain between 1 and ${MAX_MOA_PRESETS} entries`)
  }
  const presets: Record<string, HermesMoaPreset> = {}
  for (const [presetKey, presetValue] of presetEntries) {
    const safeKey = validateMoaPresetKey(presetKey, 'preset key')
    presets[safeKey] = validateMoaPreset(presetValue)
  }

  const referenceModels =
    rawConfig['referenceModels'] === undefined
      ? undefined
      : validateMoaReferenceModels(rawConfig['referenceModels'], 'referenceModels')
  const aggregator =
    rawConfig['aggregator'] === undefined ? undefined : validateMoaModelSlot(rawConfig['aggregator'], 'aggregator')
  const referenceTemperature = optionalFiniteNumberRange(
    rawConfig['referenceTemperature'],
    'referenceTemperature',
    0,
    MAX_MOA_TEMPERATURE
  )
  const aggregatorTemperature = optionalFiniteNumberRange(
    rawConfig['aggregatorTemperature'],
    'aggregatorTemperature',
    0,
    MAX_MOA_TEMPERATURE
  )
  const referenceTimeout = optionalMoaTimeout(rawConfig['referenceTimeout'])
  const degradedReferencePolicy = optionalMoaDegradedPolicy(rawConfig['degradedReferencePolicy'])
  const fanout = optionalMoaFanout(rawConfig['fanout'])
  const enabled = validateOptionalBoolean(rawConfig['enabled'], 'enabled')

  const config: HermesMoaSaveInput = {
    defaultPreset,
    activePreset,
    presets,
    ...(referenceModels !== undefined ? { referenceModels } : {}),
    ...(aggregator !== undefined ? { aggregator } : {}),
    ...(referenceTemperature !== undefined ? { referenceTemperature } : {}),
    ...(aggregatorTemperature !== undefined ? { aggregatorTemperature } : {}),
    ...(referenceTimeout !== undefined ? { referenceTimeout } : {}),
    ...(degradedReferencePolicy !== undefined ? { degradedReferencePolicy } : {}),
    ...(fanout !== undefined ? { fanout } : {}),
    ...(enabled !== undefined ? { enabled } : {})
  }
  return { accountId, op: 'saveMoaConfig', config }
}

export function validateGetMemoryProviderConfigRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getMemoryProviderConfig' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'getMemoryProviderConfig')
  const provider = validateProviderId(record['provider'])
  const surface = optionalMemoryProviderSurface(record['surface'])
  return {
    accountId,
    op: 'getMemoryProviderConfig',
    provider,
    ...(surface !== undefined ? { surface } : {})
  }
}

export function validateSaveMemoryProviderConfigRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'saveMemoryProviderConfig' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'saveMemoryProviderConfig')
  const provider = validateProviderId(record['provider'])
  const values = validateMemoryProviderValues(record['values'])
  const surface = optionalMemoryProviderSurface(record['surface'])
  return {
    accountId,
    op: 'saveMemoryProviderConfig',
    provider,
    values,
    ...(surface !== undefined ? { surface } : {})
  }
}

export function validateSetupMemoryProviderRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'setupMemoryProvider' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'setupMemoryProvider')
  const provider = validateProviderId(record['provider'])
  const values = record['values'] === undefined ? undefined : validateMemoryProviderValues(record['values'])
  return {
    accountId,
    op: 'setupMemoryProvider',
    provider,
    ...(values !== undefined ? { values } : {})
  }
}

const MAX_WORKSPACE_PATH_LENGTH = 4096
const MAX_WORKSPACE_WRITE_BYTES = 10 * 1024 * 1024
const WORKSPACE_UNSAFE_PERCENT_RE = /%(?:00|25|2e|2f|5c)/i
const WORKSPACE_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

function isStrictPlainObject(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const proto = Object.getPrototypeOf(raw)
  return proto === Object.prototype || proto === null
}

function validateWorkspaceRelativePath(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`Invalid ${field}`)
  }
  if (value.includes('\0') || CONTROL_CHARS_RE.test(value)) {
    throw new TypeError(`Invalid ${field}`)
  }
  const trimmed = value.trim()
  if (!trimmed) {
    throw new TypeError(`Invalid ${field}`)
  }
  if (value.length > MAX_WORKSPACE_PATH_LENGTH) {
    throw new RangeError(`${field} exceeds maximum length of ${MAX_WORKSPACE_PATH_LENGTH}`)
  }
  if (
    WORKSPACE_UNSAFE_PERCENT_RE.test(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    WORKSPACE_SCHEME_RE.test(trimmed)
  ) {
    throw new TypeError(`Invalid ${field}`)
  }
  const segments = trimmed.split('/')
  if (
    segments.some((segment) => {
      const clean = segment.trim()
      return !segment || !clean || segment === '.' || segment === '..' || clean === '.' || clean === '..'
    })
  ) {
    throw new TypeError(`Invalid ${field}`)
  }
  return trimmed
}

function optionalWorkspaceMode(value: unknown): HermesWorkspaceMode | undefined {
  if (value === undefined) return undefined
  if (value !== 'fs' && value !== 'managed') {
    throw new TypeError('Invalid workspace mode')
  }
  return value
}

function assertStrictWorkspaceRequest<
  Op extends
    | 'listWorkspaceFiles'
    | 'readWorkspaceFile'
    | 'readWorkspaceBinaryFile'
    | 'downloadWorkspaceFile'
    | 'writeWorkspaceFile'
>(raw: unknown, op: Op): { record: Record<string, unknown>; accountId: string } {
  if (!isStrictPlainObject(raw)) {
    throw new TypeError(`Invalid ${op} request`)
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== op) {
    throw new TypeError(`Invalid ${op} op`)
  }
  return { record: raw, accountId }
}

export function validateListWorkspaceFilesRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'listWorkspaceFiles' }> {
  const { record, accountId } = assertStrictWorkspaceRequest(raw, 'listWorkspaceFiles')
  const path = record['path'] === undefined ? undefined : validateWorkspaceRelativePath(record['path'], 'path')
  const mode = optionalWorkspaceMode(record['mode'])
  return {
    accountId,
    op: 'listWorkspaceFiles',
    ...(path !== undefined ? { path } : {}),
    ...(mode !== undefined ? { mode } : {})
  }
}

export function validateReadWorkspaceFileRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'readWorkspaceFile' }> {
  const { record, accountId } = assertStrictWorkspaceRequest(raw, 'readWorkspaceFile')
  const path = validateWorkspaceRelativePath(record['path'], 'path')
  const sessionId = optionalSafeIdentifier(record['sessionId'], 'sessionId')
  const mode = optionalWorkspaceMode(record['mode'])
  return {
    accountId,
    op: 'readWorkspaceFile',
    path,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(mode !== undefined ? { mode } : {})
  }
}

export function validateReadWorkspaceBinaryFileRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'readWorkspaceBinaryFile' }> {
  const { record, accountId } = assertStrictWorkspaceRequest(raw, 'readWorkspaceBinaryFile')
  const path = validateWorkspaceRelativePath(record['path'], 'path')
  const sessionId = optionalSafeIdentifier(record['sessionId'], 'sessionId')
  const mode = optionalWorkspaceMode(record['mode'])
  return {
    accountId,
    op: 'readWorkspaceBinaryFile',
    path,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(mode !== undefined ? { mode } : {})
  }
}

export function validateDownloadWorkspaceFileRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'downloadWorkspaceFile' }> {
  const { record, accountId } = assertStrictWorkspaceRequest(raw, 'downloadWorkspaceFile')
  const path = validateWorkspaceRelativePath(record['path'], 'path')
  const sessionId = optionalSafeIdentifier(record['sessionId'], 'sessionId')
  const mode = optionalWorkspaceMode(record['mode'])
  return {
    accountId,
    op: 'downloadWorkspaceFile',
    path,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(mode !== undefined ? { mode } : {})
  }
}

export function validateWriteWorkspaceFileRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'writeWorkspaceFile' }> {
  const { record, accountId } = assertStrictWorkspaceRequest(raw, 'writeWorkspaceFile')
  const path = validateWorkspaceRelativePath(record['path'], 'path')
  const content = record['content']
  if (typeof content !== 'string' || content.includes('\0')) {
    throw new TypeError('Invalid workspace file content')
  }
  if (content.length > MAX_WORKSPACE_WRITE_BYTES) {
    throw new RangeError(`Workspace file content exceeds ${MAX_WORKSPACE_WRITE_BYTES} characters`)
  }
  const sessionId = optionalSafeIdentifier(record['sessionId'], 'sessionId')
  const mode = optionalWorkspaceMode(record['mode'])
  let expected: { path: string; text: string } | undefined
  if (record['expected'] !== undefined) {
    const rawExpected = record['expected']
    if (!isStrictPlainObject(rawExpected)) {
      throw new TypeError('Invalid workspace expected baseline')
    }
    const expectedPath = validateWorkspaceRelativePath(rawExpected['path'], 'expected.path')
    const expectedText = rawExpected['text']
    if (typeof expectedText !== 'string' || expectedText.includes('\0')) {
      throw new TypeError('Invalid workspace expected text')
    }
    if (expectedText.length > MAX_WORKSPACE_WRITE_BYTES) {
      throw new RangeError(`Workspace expected text exceeds ${MAX_WORKSPACE_WRITE_BYTES} characters`)
    }
    expected = { path: expectedPath, text: expectedText }
  }
  return {
    accountId,
    op: 'writeWorkspaceFile',
    path,
    content,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(expected !== undefined ? { expected } : {})
  }
}

export const MAX_TOOLSET_ENV_ENTRIES = 64
export const MAX_FALLBACK_PROVIDERS = 32
const TOOLSET_CAPABILITIES = new Set<'search' | 'extract'>(['search', 'extract'])
const LOG_FILES = new Set<'agent' | 'gateway' | 'errors'>(['agent', 'gateway', 'errors'])
const LOG_LEVELS = new Set(['ALL', 'DEBUG', 'INFO', 'WARNING', 'WARN', 'ERROR', 'CRITICAL'])
const LOG_COMPONENTS = new Set(['all', 'gateway', 'agent', 'tools', 'cli', 'cron', 'gui'])
const CHANNEL_QR_PLATFORMS = new Set<HermesChannelQrPlatform>(['whatsapp', 'telegram'])
const MODEL_ALIAS_SOURCES = new Set<'model_aliases' | 'model.aliases'>(['model_aliases', 'model.aliases'])
const AUX_REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const ENV_KEY_RE = /^[A-Z0-9_]{1,128}$/
const ALIAS_KEY_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

function validateWorkspaceOpPath(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`Invalid ${field}`)
  }
  if (value.includes('\0') || CONTROL_CHARS_RE.test(value)) {
    throw new TypeError(`Invalid ${field}`)
  }
  const trimmed = value.trim()
  if (!trimmed) {
    throw new TypeError(`Invalid ${field}`)
  }
  if (value.length > MAX_WORKSPACE_PATH_LENGTH) {
    throw new RangeError(`${field} exceeds maximum length of ${MAX_WORKSPACE_PATH_LENGTH}`)
  }
  if (
    WORKSPACE_UNSAFE_PERCENT_RE.test(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.startsWith('//') ||
    WORKSPACE_SCHEME_RE.test(trimmed) ||
    trimmed === '/' ||
    trimmed.endsWith('/')
  ) {
    throw new TypeError(`Invalid ${field}`)
  }
  const body = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed
  const segments = body.split('/')
  if (
    segments.some((segment) => {
      const clean = segment.trim()
      return !segment || !clean || segment === '.' || segment === '..' || clean === '.' || clean === '..'
    })
  ) {
    throw new TypeError(`Invalid ${field}`)
  }
  // Delete and rename receive an existing directory entry. Whitespace is part of its identity.
  return value
}

function validateChannelQrPlatform(value: unknown): HermesChannelQrPlatform {
  if (typeof value !== 'string' || !CHANNEL_QR_PLATFORMS.has(value as HermesChannelQrPlatform)) {
    throw new TypeError('Invalid channel QR onboarding platform')
  }
  return value as HermesChannelQrPlatform
}

function optionalBoundedText(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || CONTROL_CHARS_RE.test(value)) {
    throw new TypeError(`Invalid ${field}`)
  }
  const trimmed = value.trim()
  if (trimmed.length > maxLength) {
    throw new RangeError(`${field} exceeds maximum length of ${maxLength}`)
  }
  return trimmed
}

export function validateGetToolsetConfigRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getToolsetConfig' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'getToolsetConfig')
  const name = validateSingleSegmentIdentifier(record['name'], 'name', 128)
  return { accountId, op: 'getToolsetConfig', name }
}

export function validateGetToolsetModelsRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getToolsetModels' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'getToolsetModels')
  const name = validateSingleSegmentIdentifier(record['name'], 'name', 128)
  const provider = optionalBoundedText(record['provider'], 'provider', 128)
  return {
    accountId,
    op: 'getToolsetModels',
    name,
    ...(provider ? { provider } : {})
  }
}

export function validateSetToolsetModelRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'setToolsetModel' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'setToolsetModel')
  const name = validateSingleSegmentIdentifier(record['name'], 'name', 128)
  const model = optionalBoundedText(record['model'], 'model', 256)
  if (!model) {
    throw new TypeError('Invalid toolset model')
  }
  const provider = optionalBoundedText(record['provider'], 'provider', 128)
  return {
    accountId,
    op: 'setToolsetModel',
    name,
    model,
    ...(provider ? { provider } : {})
  }
}

export function validateSetToolsetProviderRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'setToolsetProvider' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'setToolsetProvider')
  const name = validateSingleSegmentIdentifier(record['name'], 'name', 128)
  const provider = optionalBoundedText(record['provider'], 'provider', 128)
  if (!provider) {
    throw new TypeError('Invalid toolset provider')
  }
  let capability: 'search' | 'extract' | undefined
  if (record['capability'] !== undefined) {
    if (typeof record['capability'] !== 'string' || !TOOLSET_CAPABILITIES.has(record['capability'] as 'search' | 'extract')) {
      throw new TypeError('Invalid toolset capability')
    }
    capability = record['capability'] as 'search' | 'extract'
  }
  return {
    accountId,
    op: 'setToolsetProvider',
    name,
    provider,
    ...(capability !== undefined ? { capability } : {})
  }
}

export function validateSetToolsetEnvRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'setToolsetEnv' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'setToolsetEnv')
  const name = validateSingleSegmentIdentifier(record['name'], 'name', 128)
  const rawEnv = record['env']
  if (!isPlainRecord(rawEnv)) {
    throw new TypeError('Invalid toolset env object')
  }
  const entries = Object.entries(rawEnv)
  if (entries.length === 0 || entries.length > MAX_TOOLSET_ENV_ENTRIES) {
    throw new RangeError(`Toolset env must contain between 1 and ${MAX_TOOLSET_ENV_ENTRIES} keys`)
  }
  const env: Record<string, string> = {}
  for (const [key, val] of entries) {
    if (!isSafeRecordKey(key) || !ENV_KEY_RE.test(key)) {
      throw new TypeError(`Invalid toolset env key: ${key}`)
    }
    if (typeof val !== 'string' || CONTROL_CHARS_RE.test(val)) {
      throw new TypeError(`Invalid toolset env value for ${key}`)
    }
    if (val.length > MAX_PROVIDER_CREDENTIAL_VALUE_LENGTH) {
      throw new RangeError(`Toolset env value for ${key} exceeds maximum length`)
    }
    env[key] = val
  }
  return { accountId, op: 'setToolsetEnv', name, env }
}

export function validateRunToolsetPostSetupRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'runToolsetPostSetup' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'runToolsetPostSetup')
  const name = validateSingleSegmentIdentifier(record['name'], 'name', 128)
  const key = validateSingleSegmentIdentifier(record['key'], 'key', 128)
  return { accountId, op: 'runToolsetPostSetup', name, key }
}

export function validateListTerminalBackendsRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'listTerminalBackends' }> {
  const { accountId } = assertAdminRequestOp(raw, 'listTerminalBackends')
  return { accountId, op: 'listTerminalBackends' }
}

export function validateSetTerminalBackendRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'setTerminalBackend' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'setTerminalBackend')
  const backend = validateSingleSegmentIdentifier(record['backend'], 'backend', 128)
  return { accountId, op: 'setTerminalBackend', backend }
}

export function validateGetComputerUseStatusRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getComputerUseStatus' }> {
  const { accountId } = assertAdminRequestOp(raw, 'getComputerUseStatus')
  return { accountId, op: 'getComputerUseStatus' }
}

export function validateUpdateModelAliasRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'updateModelAlias' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'updateModelAlias')
  const rawAlias = record['alias']
  if (!isPlainRecord(rawAlias)) {
    throw new TypeError('Invalid model alias payload')
  }
  const aliasName = optionalBoundedText(rawAlias['alias'], 'alias', 64)
  if (!aliasName || /\s/.test(aliasName) || !isSafeRecordKey(aliasName)) {
    throw new TypeError('Invalid model alias name')
  }
  const model = optionalBoundedText(rawAlias['model'], 'model', 256)
  if (!model) {
    throw new TypeError('Invalid model alias model')
  }
  const previousAlias = optionalBoundedText(rawAlias['previousAlias'], 'previousAlias', 64)
  if (previousAlias !== undefined && previousAlias !== '' && (/\s/.test(previousAlias) || !isSafeRecordKey(previousAlias))) {
    throw new TypeError('Invalid previousAlias')
  }
  let source: 'model_aliases' | 'model.aliases' | undefined
  if (rawAlias['source'] !== undefined) {
    if (typeof rawAlias['source'] !== 'string' || !MODEL_ALIAS_SOURCES.has(rawAlias['source'] as 'model_aliases' | 'model.aliases')) {
      throw new TypeError('Invalid model alias source')
    }
    source = rawAlias['source'] as 'model_aliases' | 'model.aliases'
  }
  const provider = optionalBoundedText(rawAlias['provider'], 'provider', 128)
  const baseUrl = optionalBoundedText(rawAlias['baseUrl'], 'baseUrl', 2048)
  const keyEnv = optionalBoundedText(rawAlias['keyEnv'], 'keyEnv', 128)
  if (keyEnv && !ALIAS_KEY_ENV_RE.test(keyEnv)) {
    throw new TypeError('Invalid model alias keyEnv')
  }
  const apiKey = optionalBoundedText(rawAlias['apiKey'], 'apiKey', MAX_PROVIDER_CREDENTIAL_VALUE_LENGTH)
  const clearApiKey = validateOptionalBoolean(rawAlias['clearApiKey'], 'clearApiKey')

  const alias: HermesModelAliasUpdateInput = {
    alias: aliasName,
    model,
    ...(previousAlias ? { previousAlias } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(keyEnv !== undefined ? { keyEnv } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(clearApiKey !== undefined ? { clearApiKey } : {})
  }
  return { accountId, op: 'updateModelAlias', alias }
}

export function validateDeleteModelAliasRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'deleteModelAlias' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'deleteModelAlias')
  const alias = optionalBoundedText(record['alias'], 'alias', 64)
  if (!alias || /\s/.test(alias) || !isSafeRecordKey(alias)) {
    throw new TypeError('Invalid model alias name')
  }
  let source: 'model_aliases' | 'model.aliases' | undefined
  if (record['source'] !== undefined) {
    if (typeof record['source'] !== 'string' || !MODEL_ALIAS_SOURCES.has(record['source'] as 'model_aliases' | 'model.aliases')) {
      throw new TypeError('Invalid model alias source')
    }
    source = record['source'] as 'model_aliases' | 'model.aliases'
  }
  return {
    accountId,
    op: 'deleteModelAlias',
    alias,
    ...(source !== undefined ? { source } : {})
  }
}

export function validateListAuxiliaryModelsRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'listAuxiliaryModels' }> {
  const { accountId } = assertAdminRequestOp(raw, 'listAuxiliaryModels')
  return { accountId, op: 'listAuxiliaryModels' }
}

export function validateSetAuxiliaryModelRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'setAuxiliaryModel' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'setAuxiliaryModel')
  const task = optionalBoundedText(record['task'], 'task', 128)
  if (!task || task === '__reset__' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(task)) {
    throw new TypeError('Invalid auxiliary task')
  }
  const provider = optionalBoundedText(record['provider'], 'provider', 256)
  if (!provider || /\s/.test(provider)) {
    throw new TypeError('Invalid auxiliary provider')
  }
  const model = optionalBoundedText(record['model'], 'model', 256)
  if (model === undefined || /\s/.test(model) || (!model && provider !== 'auto')) {
    throw new TypeError('Invalid auxiliary model')
  }
  let reasoningEffort: string | null | undefined
  if (record['reasoningEffort'] !== undefined) {
    if (record['reasoningEffort'] === null) {
      reasoningEffort = null
    } else if (typeof record['reasoningEffort'] === 'string') {
      const normalized = record['reasoningEffort'].trim().toLowerCase()
      if (!AUX_REASONING_EFFORTS.has(normalized)) {
        throw new TypeError('Invalid reasoningEffort')
      }
      reasoningEffort = normalized
    } else {
      throw new TypeError('Invalid reasoningEffort')
    }
  }
  const confirmed = validateOptionalBoolean(record['confirmed'], 'confirmed')
  return {
    accountId,
    op: 'setAuxiliaryModel',
    task,
    provider,
    model,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(confirmed !== undefined ? { confirmed } : {})
  }
}

export function validateGetFallbackProvidersRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getFallbackProviders' }> {
  const { accountId } = assertAdminRequestOp(raw, 'getFallbackProviders')
  return { accountId, op: 'getFallbackProviders' }
}

export function validateSaveFallbackProvidersRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'saveFallbackProviders' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'saveFallbackProviders')
  const rawEntries = record['entries']
  if (!Array.isArray(rawEntries)) {
    throw new TypeError('Fallback providers must be an array')
  }
  if (rawEntries.length > MAX_FALLBACK_PROVIDERS) {
    throw new RangeError(`Fallback providers exceed maximum of ${MAX_FALLBACK_PROVIDERS}`)
  }
  const entries: HermesFallbackProviderEntry[] = rawEntries.map((item) => {
    if (!isPlainRecord(item)) {
      throw new TypeError('Invalid fallback provider entry')
    }
    const provider = optionalBoundedText(item['provider'], 'provider', 256)
    const model = optionalBoundedText(item['model'], 'model', 256)
    if (!provider || /\s/.test(provider) || !model || /\s/.test(model)) {
      throw new TypeError('Fallback provider entry requires non-empty provider and model')
    }
    return { provider, model }
  })
  return { accountId, op: 'saveFallbackProviders', entries }
}

export function validateStartHermesUpdateRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'startHermesUpdate' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'startHermesUpdate')
  const force = validateOptionalBoolean(record['force'], 'force')
  const escalate = validateOptionalBoolean(record['escalate'], 'escalate')
  const actionId = optionalSafeIdentifier(record['actionId'], 'actionId')
  return {
    accountId,
    op: 'startHermesUpdate',
    ...(force !== undefined ? { force } : {}),
    ...(escalate !== undefined ? { escalate } : {}),
    ...(actionId !== undefined ? { actionId } : {})
  }
}

export function validateCancelHermesUpdateRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'cancelHermesUpdate' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'cancelHermesUpdate')
  const actionId = optionalSafeIdentifier(record['actionId'], 'actionId')
  return {
    accountId,
    op: 'cancelHermesUpdate',
    ...(actionId !== undefined ? { actionId } : {})
  }
}

export function validateGetHermesUpdateActiveWorkRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getHermesUpdateActiveWork' }> {
  const { accountId } = assertAdminRequestOp(raw, 'getHermesUpdateActiveWork')
  return { accountId, op: 'getHermesUpdateActiveWork' }
}

export function validateGetHermesUpdateReceiptRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getHermesUpdateReceipt' }> {
  const { accountId } = assertAdminRequestOp(raw, 'getHermesUpdateReceipt')
  return { accountId, op: 'getHermesUpdateReceipt' }
}

export function validateGetConfigIssuesRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getConfigIssues' }> {
  const { accountId } = assertAdminRequestOp(raw, 'getConfigIssues')
  return { accountId, op: 'getConfigIssues' }
}

export function validateValidateCustomEndpointRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'validateCustomEndpoint' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'validateCustomEndpoint')
  const rawEndpoint = record['endpoint']
  if (!isPlainRecord(rawEndpoint)) {
    throw new TypeError('Invalid custom endpoint payload')
  }
  const name = optionalBoundedText(rawEndpoint['name'], 'name', 128)
  const baseUrl = optionalBoundedText(rawEndpoint['baseUrl'], 'baseUrl', 2048)
  if (!baseUrl) {
    throw new TypeError('Invalid endpoint baseUrl')
  }
  const model = optionalBoundedText(rawEndpoint['model'], 'model', 256)
  const apiKey = optionalBoundedText(rawEndpoint['apiKey'], 'apiKey', MAX_PROVIDER_CREDENTIAL_VALUE_LENGTH)
  let apiMode: HermesCustomEndpointValidateInput['apiMode']
  if (rawEndpoint['apiMode'] !== undefined) {
    if (typeof rawEndpoint['apiMode'] !== 'string' || !CUSTOM_ENDPOINT_API_MODES.has(rawEndpoint['apiMode'] as NonNullable<HermesCustomEndpointInput['apiMode']>)) {
      throw new TypeError('Invalid endpoint apiMode')
    }
    apiMode = rawEndpoint['apiMode'] as HermesCustomEndpointValidateInput['apiMode']
  }
  return {
    accountId,
    op: 'validateCustomEndpoint',
    endpoint: {
      ...(name !== undefined ? { name } : {}),
      baseUrl,
      ...(model !== undefined ? { model } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(apiMode !== undefined ? { apiMode } : {})
    }
  }
}

export function validateGetCuratorStatusRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getCuratorStatus' }> {
  const { accountId } = assertAdminRequestOp(raw, 'getCuratorStatus')
  return { accountId, op: 'getCuratorStatus' }
}

export function validateSetCuratorPausedRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'setCuratorPaused' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'setCuratorPaused')
  if (typeof record['paused'] !== 'boolean') {
    throw new TypeError('Curator paused flag must be a boolean')
  }
  return { accountId, op: 'setCuratorPaused', paused: record['paused'] }
}

export function validateRunCuratorNowRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'runCuratorNow' }> {
  const { accountId } = assertAdminRequestOp(raw, 'runCuratorNow')
  return { accountId, op: 'runCuratorNow' }
}

export function validateReadGatewayLogsRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'readGatewayLogs' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'readGatewayLogs')
  let file: 'agent' | 'gateway' | 'errors' | undefined
  if (record['file'] !== undefined) {
    if (typeof record['file'] !== 'string' || !LOG_FILES.has(record['file'] as 'agent' | 'gateway' | 'errors')) {
      throw new TypeError('Invalid gateway log file')
    }
    file = record['file'] as 'agent' | 'gateway' | 'errors'
  }
  const lines = optionalSafeIntRange(record['lines'], 'lines', 1, 500)
  const search = optionalBoundedText(record['search'], 'search', 256)
  let level: string | undefined
  if (record['level'] !== undefined && record['level'] !== '') {
    if (typeof record['level'] !== 'string' || !LOG_LEVELS.has(record['level'].trim().toUpperCase())) {
      throw new TypeError('Invalid log level')
    }
    level = record['level'].trim().toUpperCase()
  }
  let component: string | undefined
  if (record['component'] !== undefined && record['component'] !== '') {
    if (typeof record['component'] !== 'string' || !LOG_COMPONENTS.has(record['component'].trim().toLowerCase())) {
      throw new TypeError('Invalid log component')
    }
    component = record['component'].trim().toLowerCase()
  }
  return {
    accountId,
    op: 'readGatewayLogs',
    ...(file !== undefined ? { file } : {}),
    ...(lines !== undefined ? { lines } : {}),
    ...(search !== undefined ? { search } : {}),
    ...(level !== undefined ? { level } : {}),
    ...(component !== undefined ? { component } : {})
  }
}

export function validateCreateWorkspaceDirRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'createWorkspaceDir' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'createWorkspaceDir')
  const rawPath = validateWorkspaceOpPath(record['path'], 'path')
  const mode = optionalWorkspaceMode(record['mode'])
  // Only the new basename is user input. Preserve the listed managed parent verbatim.
  const start = mode === 'managed' ? rawPath.lastIndexOf('/') + 1 : 0
  const path = rawPath.slice(0, start) + rawPath.slice(start).trim()
  return {
    accountId,
    op: 'createWorkspaceDir',
    path,
    ...(mode !== undefined ? { mode } : {})
  }
}

export function validateDeleteWorkspaceFileRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'deleteWorkspaceFile' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'deleteWorkspaceFile')
  const path = validateWorkspaceOpPath(record['path'], 'path')
  const recursive = validateOptionalBoolean(record['recursive'], 'recursive')
  const mode = optionalWorkspaceMode(record['mode'])
  return {
    accountId,
    op: 'deleteWorkspaceFile',
    path,
    ...(recursive !== undefined ? { recursive } : {}),
    ...(mode !== undefined ? { mode } : {})
  }
}

export function validateRenameBasename(value: unknown, field = 'name'): string {
  if (typeof value !== 'string') {
    throw new TypeError(`Invalid ${field}`)
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new TypeError(`Invalid ${field}`)
  }
  const trimmed = value.trim()
  if (!trimmed) {
    throw new TypeError(`Invalid ${field}`)
  }
  if (trimmed.length > 255) {
    throw new RangeError(`${field} exceeds maximum length of 255`)
  }
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new TypeError(`Invalid ${field}`)
  }
  return trimmed
}

export function validateRenameWorkspacePathRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'renameWorkspacePath' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'renameWorkspacePath')
  const path = validateWorkspaceOpPath(record['path'], 'path')
  const name = validateRenameBasename(record['name'], 'name')
  const mode = optionalWorkspaceMode(record['mode'])
  return {
    accountId,
    op: 'renameWorkspacePath',
    path,
    name,
    ...(mode !== undefined ? { mode } : {})
  }
}

export function validateStartChannelQrOnboardingRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'startChannelQrOnboarding' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'startChannelQrOnboarding')
  const platform = validateChannelQrPlatform(record['platform'])
  const mode = optionalBoundedText(record['mode'], 'mode', 32)
  const allowedUsers = optionalBoundedText(record['allowedUsers'], 'allowedUsers', 1024)
  const resetSession = validateOptionalBoolean(record['resetSession'], 'resetSession')
  const botName = optionalBoundedText(record['botName'], 'botName', 128)
  return {
    accountId,
    op: 'startChannelQrOnboarding',
    platform,
    ...(mode !== undefined ? { mode } : {}),
    ...(allowedUsers !== undefined ? { allowedUsers } : {}),
    ...(resetSession !== undefined ? { resetSession } : {}),
    ...(botName !== undefined ? { botName } : {})
  }
}

export function validateGetChannelQrOnboardingStatusRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getChannelQrOnboardingStatus' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'getChannelQrOnboardingStatus')
  const platform = validateChannelQrPlatform(record['platform'])
  const pairingId = validateSingleSegmentIdentifier(record['pairingId'], 'pairingId', 256)
  return { accountId, op: 'getChannelQrOnboardingStatus', platform, pairingId }
}

export function validateApplyChannelQrOnboardingRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'applyChannelQrOnboarding' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'applyChannelQrOnboarding')
  const platform = validateChannelQrPlatform(record['platform'])
  const pairingId = validateSingleSegmentIdentifier(record['pairingId'], 'pairingId', 256)
  const mode = optionalBoundedText(record['mode'], 'mode', 32)
  const allowedUsers = optionalBoundedText(record['allowedUsers'], 'allowedUsers', 1024)
  let allowedUserIds: string[] | undefined
  if (record['allowedUserIds'] !== undefined) {
    if (!Array.isArray(record['allowedUserIds']) || record['allowedUserIds'].length > 100) {
      throw new TypeError('Invalid allowedUserIds')
    }
    allowedUserIds = record['allowedUserIds'].map((entry) => {
      if (typeof entry !== 'string' || !/^\d{1,32}$/.test(entry.trim())) {
        throw new TypeError('Allowed Telegram user IDs must be numeric')
      }
      return entry.trim()
    })
  }
  return {
    accountId,
    op: 'applyChannelQrOnboarding',
    platform,
    pairingId,
    ...(mode !== undefined ? { mode } : {}),
    ...(allowedUsers !== undefined ? { allowedUsers } : {}),
    ...(allowedUserIds !== undefined ? { allowedUserIds } : {})
  }
}

export function validateCancelChannelQrOnboardingRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'cancelChannelQrOnboarding' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'cancelChannelQrOnboarding')
  const platform = validateChannelQrPlatform(record['platform'])
  const pairingId = validateSingleSegmentIdentifier(record['pairingId'], 'pairingId', 256)
  return { accountId, op: 'cancelChannelQrOnboarding', platform, pairingId }
}

export function validateGetLearningNodeRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'getLearningNode' }> {
  const { record, accountId } = assertAdminRequestOp(raw, 'getLearningNode')
  const id = requireSafeIdentifier(record['id'], 'id')
  return { accountId, op: 'getLearningNode', id }
}

export const MAX_SIDE_CHAT_TEXT_LENGTH = 100_000
export const MAX_SIDE_CHAT_TITLE_LENGTH = 200

export function validateSideChatSendRequest(
  raw: unknown
): Extract<HermesChatRpcRequest, { op: 'sideChatSend' }> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid sideChatSend request')
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== 'sideChatSend') {
    throw new TypeError('Invalid sideChatSend op')
  }
  const requestId = requireSafeIdentifier(raw['requestId'], 'requestId')
  const sessionId = optionalSafeIdentifier(raw['sessionId'], 'sessionId')
  const rawText = raw['text']
  if (typeof rawText !== 'string' || !rawText.trim() || MESSAGE_CONTENT_CONTROL_CHARS_RE.test(rawText)) {
    throw new TypeError('Invalid sideChatSend text')
  }
  if (rawText.length > MAX_SIDE_CHAT_TEXT_LENGTH) {
    throw new RangeError(`Side chat text exceeds maximum length of ${MAX_SIDE_CHAT_TEXT_LENGTH}`)
  }
  let title: string | undefined
  if (raw['title'] !== undefined) {
    if (typeof raw['title'] !== 'string' || CONTROL_CHARS_RE.test(raw['title']) || !raw['title'].trim()) {
      throw new TypeError('Invalid sideChatSend title')
    }
    const trimmed = raw['title'].trim()
    if (trimmed.length > MAX_SIDE_CHAT_TITLE_LENGTH) {
      throw new RangeError(`Side chat title exceeds maximum length of ${MAX_SIDE_CHAT_TITLE_LENGTH}`)
    }
    title = trimmed
  }
  let model: string | undefined
  if (raw['model'] !== undefined) {
    if (typeof raw['model'] !== 'string' || CONTROL_CHARS_RE.test(raw['model']) || !raw['model'].trim() || raw['model'].trim().length > 256) {
      throw new TypeError('Invalid sideChatSend model')
    }
    model = raw['model'].trim()
  }
  return {
    accountId,
    op: 'sideChatSend',
    requestId,
    text: rawText,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(model !== undefined ? { model } : {})
  }
}

export function validateSideChatStopRequest(
  raw: unknown
): Extract<HermesChatRpcRequest, { op: 'sideChatStop' }> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid sideChatStop request')
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== 'sideChatStop') {
    throw new TypeError('Invalid sideChatStop op')
  }
  const requestId = requireSafeIdentifier(raw['requestId'], 'requestId')
  return { accountId, op: 'sideChatStop', requestId }
}

export const MAX_BOT_GROUP_NAME_LENGTH = 64

export function validateSetProfileBotGroupRequest(
  raw: unknown
): Extract<HermesAdminRpcRequest, { op: 'setProfileBotGroup' }> {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Invalid setProfileBotGroup request')
  }
  const accountId = validateNonColonAccountId(raw['accountId'])
  if (raw['op'] !== 'setProfileBotGroup') {
    throw new TypeError('Invalid setProfileBotGroup op')
  }
  const rawGroup = raw['group']
  if (rawGroup === null) {
    return { accountId, op: 'setProfileBotGroup', group: null }
  }
  if (typeof rawGroup !== 'string' || CONTROL_CHARS_RE.test(rawGroup)) {
    throw new TypeError('Invalid setProfileBotGroup group')
  }
  const trimmed = rawGroup.trim()
  if (!trimmed) {
    return { accountId, op: 'setProfileBotGroup', group: null }
  }
  if (trimmed.length > MAX_BOT_GROUP_NAME_LENGTH) {
    throw new RangeError(`Bot group name exceeds maximum length of ${MAX_BOT_GROUP_NAME_LENGTH}`)
  }
  return { accountId, op: 'setProfileBotGroup', group: trimmed }
}
