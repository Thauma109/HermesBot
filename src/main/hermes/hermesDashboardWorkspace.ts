import { randomUUID } from 'node:crypto'
import { rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { hermesBackgroundLogPath } from '@shared/hermesBackgroundLog'
import { HERMES_SPEAK_TEXT_LIMIT } from '@shared/hermesSettings'
import {
  validateRenameBasename,
  type HermesCheckpointsOverview,
  type HermesGatewayLogsView,
  type HermesRpcRequest,
  type HermesSessionSummary,
  type HermesSkillContentView,
  type HermesVoiceChunkPayload,
  type HermesVoiceTranscribeCancelResult,
  type HermesVoiceTranscribeFinishResult,
  type HermesVoiceTranscribeStartResult,
  type HermesWorkspaceListing,
  type HermesWorkspaceMode,
  type HermesWorkspaceMutationResult,
  type HermesWorkspaceTextFile
} from '@shared/ipc'
import WebSocket from 'ws'
import { backgroundProcessId } from './hermesBackgroundHandle'
import { redactBackgroundText } from './hermesBackgroundTurn'
import { mapSessionPage } from './hermesDashboardSessionData'
import {
  arr,
  dashboardFileData,
  dashboardGet,
  dashboardManagedFileData,
  dashboardManagedPreviewData,
  dashboardRequest,
  dashboardRequestDetail,
  dashboardText,
  dashboardVoiceFallbackError,
  dashboardWorkspaceWrite,
  DashboardError,
  isIncompleteDashboardText,
  MAX_DASHBOARD_FILE_BYTES,
  normalizeDashboardContentType,
  num,
  obj,
  openDashboardVoiceSocket,
  readBoundedFileJson,
  sanitizeErrorDetail,
  str,
  streamDashboardFile,
  type JsonRecord
} from './hermesDashboard'
import type { DashboardAdminContext } from './hermesDashboardAdmin'
import {
  account,
  emitVoiceTranscript,
  onDashboard,
  registerVoiceStreamCleanup,
  readSessionBackgroundProcessDetails,
  withCurrentDashboardLogin,
  setVoiceChunkHandler,
  shortId,
  watchDashboardBinding
} from './hermesDashboardCore'
import { credentialOwner, getHermesAccountRevision } from './hermesStore'

export type WorkspaceAdminReq = Extract<
  HermesRpcRequest,
  | { op: 'transcribeAudio' }
  | { op: 'speakText' }
  | { op: 'searchSessions' }
  | { op: 'exportSession' }
  | { op: 'getSkillContent' }
  | { op: 'saveSkillContent' }
  | { op: 'createSkill' }
  | { op: 'lockSkill' }
  | { op: 'listWorkspaceFiles' }
  | { op: 'readWorkspaceFile' }
  | { op: 'writeWorkspaceFile' }
  | { op: 'createWorkspaceDir' }
  | { op: 'deleteWorkspaceFile' }
  | { op: 'renameWorkspacePath' }
  | { op: 'listCheckpoints' }
  | { op: 'pruneCheckpoints' }
  | { op: 'checkpointPruneStatus' }
  | { op: 'readGatewayLogs' }
>

type WorkspaceRead = Extract<HermesRpcRequest, { op: 'readWorkspaceFile' }>
export interface WorkspaceBinaryRequest {
  accountId: string
  path: string
  sessionId?: string
  mode?: HermesWorkspaceMode
}
const MANAGED_TEXT_LIMIT = 512 * 1024
const MAX_TRANSCRIBE_AUDIO_DATA_URL_LEN = 25 * 1024 * 1024
const TRANSCRIBE_AUDIO_DATA_URL_PREFIX_RE = /^data:audio\/[a-z0-9.+-]+(?:;[^,]*)?;base64,/i

function assertWorkspaceWriteOk(res: JsonRecord, fallbackMessage: string): void {
  if (res.ok === false || res.success === false) {
    const detail = sanitizeErrorDetail(str(res.detail || res.message || res.error))
    throw new DashboardError(detail || fallbackMessage)
  }
}

export function normalizeWorkspacePath(
  rawPath: unknown,
  _mode?: HermesWorkspaceMode,
  allowEmpty = false
): string {
  if (rawPath === undefined || rawPath === '') {
    if (allowEmpty) return ''
    throw new DashboardError('文件路径不能为空')
  }
  if (typeof rawPath !== 'string') {
    throw new DashboardError('工作区文件路径无效')
  }
  const trimmed = rawPath.trim()
  if (!trimmed) {
    if (allowEmpty) return ''
    throw new DashboardError('文件路径不能为空')
  }
  if (rawPath.length > 4096) {
    throw new DashboardError('工作区文件路径过长')
  }
  if (/[\u0000-\u001f\u007f\\]/.test(rawPath) || /%25|%2e|%2f|%5c|%00/i.test(trimmed)) {
    throw new DashboardError('工作区文件路径包含非法字符')
  }
  let decoded: string
  try {
    decoded = trimmed.replace(/(?:%[0-9a-f]{2})+/gi, encoded => decodeURIComponent(encoded))
  } catch {
    throw new DashboardError('工作区文件路径无效')
  }
  if (
    /[\u0000-\u001f\u007f\\]/.test(decoded) ||
    /%[0-9a-f]{2}/i.test(decoded) ||
    decoded.startsWith('//') ||
    /^[a-z][a-z0-9+.-]*:/i.test(decoded)
  ) {
    throw new DashboardError('工作区文件路径包含非法字符或协议')
  }
  // Directory listings return literal paths; decoded/trimmed forms are validated alongside rawPath.
  const normalized = allowEmpty && rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath
  const normalizedTrimmed = allowEmpty && trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
  const normalizedDecoded = allowEmpty && decoded.length > 1 ? decoded.replace(/\/+$/, '') : decoded
  if (
    !allowEmpty &&
    (normalized === '/' ||
      normalized.endsWith('/') ||
      trimmed === '/' ||
      trimmed.endsWith('/') ||
      decoded === '/' ||
      decoded.endsWith('/'))
  ) {
    throw new DashboardError('工作区文件路径不能为目录')
  }
  const hasInvalidSegments = (candidate: string): boolean => {
    if (candidate === '/') return false
    const body = candidate.startsWith('/') ? candidate.slice(1) : candidate
    return body.split('/').some((part) => {
      const clean = part.trim()
      return !part || !clean || part === '.' || part === '..' || clean === '.' || clean === '..'
    })
  }
  if (
    hasInvalidSegments(normalized) ||
    hasInvalidSegments(normalizedTrimmed) ||
    hasInvalidSegments(normalizedDecoded)
  ) {
    throw new DashboardError('工作区文件路径不能包含无效目录段')
  }
  return normalized
}
const VOICE_FINAL_TIMEOUT_MS = 15_000
const VOICE_CLOSED_GC_MS = 30_000
const MAX_VOICE_BUFFERED_BYTES = 2 * 1024 * 1024
const MAX_VOICE_STREAMS_PER_ACCOUNT = 2

interface VoiceStreamSession {
  startOrder: number
  accountId: string
  owner: string
  streamId: string
  ws: WebSocket
  closed: boolean
  finalResult?: HermesVoiceTranscribeFinishResult
  errorReason?: string
  closeReason?: string
  waiters: Array<(result: HermesVoiceTranscribeFinishResult) => void>
  gcTimer?: ReturnType<typeof setTimeout>
}

const voiceStreams = new Map<string, Map<string, VoiceStreamSession>>()
let voiceCleanupRegistered = false
let voiceStartOrder = 0

function getVoiceStream(accountId: string, streamId: string): VoiceStreamSession | undefined {
  return voiceStreams.get(accountId)?.get(streamId)
}

function removeVoiceStream(session: VoiceStreamSession): void {
  clearTimeout(session.gcTimer)
  session.gcTimer = undefined
  const bucket = voiceStreams.get(session.accountId)
  if (bucket?.get(session.streamId) === session) {
    bucket.delete(session.streamId)
    if (bucket.size === 0) voiceStreams.delete(session.accountId)
  }
}

function settleVoiceWaiters(session: VoiceStreamSession, result: HermesVoiceTranscribeFinishResult): void {
  const waiters = session.waiters.splice(0)
  for (const resolve of waiters) resolve(result)
}

function destroyVoiceSession(session: VoiceStreamSession, reason = 'cancelled'): void {
  removeVoiceStream(session)
  session.closed = true
  settleVoiceWaiters(
    session,
    session.finalResult ?? { transcript: '', fallbackRequired: true, reason: session.errorReason || reason }
  )
  try {
    if (session.ws.readyState === WebSocket.OPEN || session.ws.readyState === WebSocket.CONNECTING) {
      session.ws.terminate()
    }
  } catch {
    /* ignore socket termination errors */
  }
}

function cleanupVoiceStreams(id: string, owner?: string): void {
  if (id === '*') {
    for (const bucket of [...voiceStreams.values()]) {
      for (const session of [...bucket.values()]) destroyVoiceSession(session, 'logout')
    }
    return
  }
  for (const bucket of [...voiceStreams.values()]) {
    for (const session of [...bucket.values()]) {
      if (session.accountId === id || session.owner === id || (owner && session.owner === owner)) {
        destroyVoiceSession(session, 'logout')
      }
    }
  }
}

function handleVoiceChunk(payload: HermesVoiceChunkPayload): void {
  const session = getVoiceStream(payload.accountId, payload.streamId)
  if (!session || session.closed || session.ws.readyState !== WebSocket.OPEN) return
  if (session.ws.bufferedAmount > MAX_VOICE_BUFFERED_BYTES) {
    emitVoiceTranscript({
      accountId: session.accountId,
      streamId: session.streamId,
      kind: 'error',
      message: '语音上传背压过高，已中止流式连接'
    })
    destroyVoiceSession(session, 'backpressure')
    return
  }
  try {
    session.ws.send(payload.pcm, { binary: true })
  } catch {
    /* ignore chunk send failures on closing socket */
  }
}

function ensureVoiceHandlersRegistered(): void {
  if (typeof setVoiceChunkHandler === 'function') {
    setVoiceChunkHandler(handleVoiceChunk)
  }
  if (!voiceCleanupRegistered && typeof registerVoiceStreamCleanup === 'function') {
    voiceCleanupRegistered = true
    registerVoiceStreamCleanup(cleanupVoiceStreams)
  }
}

ensureVoiceHandlersRegistered()

export async function startDashboardVoiceStream(
  accountId: string,
  streamId: string,
  sampleRate: number
): Promise<HermesVoiceTranscribeStartResult> {
  ensureVoiceHandlersRegistered()
  const startOrder = ++voiceStartOrder
  const existing = getVoiceStream(accountId, streamId)
  if (existing) destroyVoiceSession(existing, 'replaced')

  try {
    const meta = account(accountId)
    const profile = meta.dashboardProfile || 'default'
    const owner = meta.dashboardGroup || credentialOwner(accountId)
    const isCurrent = watchDashboardBinding(accountId)
    const ws = await onDashboard(
      accountId,
      (base, token) => openDashboardVoiceSocket(base, token, profile),
      opened => {
        opened.on?.('error', () => {})
        opened.terminate()
      },
      () => {
        if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
      }
    )
    const fallbackError = () => {}
    ws.on?.('error', fallbackError)
    if (!isCurrent() || ws.readyState !== WebSocket.OPEN) {
      ws.terminate()
      return { active: false, reason: 'login-changed' }
    }

    const session: VoiceStreamSession = {
      startOrder,
      accountId,
      owner,
      streamId,
      ws,
      closed: false,
      waiters: []
    }
    const bucket = voiceStreams.get(accountId) ?? new Map<string, VoiceStreamSession>()
    // Handshakes can finish out of order, including for a reused stream ID.
    const previous = bucket.get(streamId)
    if (previous && previous.startOrder > startOrder) {
      ws.terminate()
      return { active: false, reason: 'replaced' }
    }
    if (previous) destroyVoiceSession(previous, 'replaced')
    for (const stale of [...bucket.values()]) {
      if (stale.closed) removeVoiceStream(stale)
    }
    if (bucket.size >= MAX_VOICE_STREAMS_PER_ACCOUNT) {
      let oldest = session
      for (const active of bucket.values()) {
        if (active.startOrder < oldest.startOrder) oldest = active
      }
      if (oldest === session) {
        ws.terminate()
        return { active: false, reason: 'superseded' }
      }
      destroyVoiceSession(oldest, 'superseded')
    }
    bucket.set(streamId, session)
    voiceStreams.set(accountId, bucket)

    ws.on('message', (raw, isBinary) => {
      if (isBinary || getVoiceStream(accountId, streamId) !== session) return
      let frame: JsonRecord
      try { frame = obj(JSON.parse(String(raw))) } catch { return }
      const type = str(frame.type)
      if (type === 'partial') {
        emitVoiceTranscript({
          accountId,
          streamId,
          kind: 'partial',
          text: str(frame.text)
        })
      } else if (type === 'final') {
        const transcript = str(frame.transcript)
        const provider = str(frame.provider) || undefined
        const result: HermesVoiceTranscribeFinishResult = {
          transcript,
          ...(provider ? { provider } : {})
        }
        session.finalResult = result
        emitVoiceTranscript({
          accountId,
          streamId,
          kind: 'final',
          transcript,
          ...(provider ? { provider } : {})
        })
        if (session.waiters.length > 0) {
          removeVoiceStream(session)
          settleVoiceWaiters(session, result)
          try { ws.close() } catch { /* ignore */ }
        }
      } else if (type === 'error') {
        const message = str(frame.message) || '流式语音转写失败'
        session.errorReason = message
        emitVoiceTranscript({
          accountId,
          streamId,
          kind: 'error',
          message
        })
        if (session.waiters.length > 0) {
          removeVoiceStream(session)
          settleVoiceWaiters(session, { transcript: '', fallbackRequired: true, reason: message })
          try { ws.close() } catch { /* ignore */ }
        }
      }
    })

    ws.on('error', () => {
      if (!session.errorReason) session.closeReason = 'stream-error'
    })
    ws.off?.('error', fallbackError)
    ws.off?.('error', dashboardVoiceFallbackError)

    ws.on('close', () => {
      session.closed = true
      if (session.waiters.length > 0) {
        removeVoiceStream(session)
        settleVoiceWaiters(
          session,
          session.finalResult ?? {
            transcript: '',
            fallbackRequired: true,
            reason: session.errorReason || session.closeReason || 'stream-closed'
          }
        )
        return
      }
      if (!session.gcTimer && voiceStreams.get(accountId)?.get(streamId) === session) {
        session.gcTimer = setTimeout(() => {
          if (voiceStreams.get(accountId)?.get(streamId) === session) removeVoiceStream(session)
        }, VOICE_CLOSED_GC_MS)
        session.gcTimer.unref()
      }
    })

    ws.send(JSON.stringify({ sample_rate: sampleRate }))
    return { active: true }
  } catch (error) {
    const stale = getVoiceStream(accountId, streamId)
    if (stale?.startOrder === startOrder) destroyVoiceSession(stale, 'connect-failed')
    const reason = error instanceof DashboardError
      ? (error.code || (error.status ? `http-${error.status}` : error.message))
      : (error instanceof Error ? error.message : 'connect-failed')
    return { active: false, reason }
  }
}

export async function finishDashboardVoiceStream(
  accountId: string,
  streamId: string
): Promise<HermesVoiceTranscribeFinishResult> {
  const session = getVoiceStream(accountId, streamId)
  if (!session) {
    return { transcript: '', fallbackRequired: true, reason: 'stream-not-found' }
  }
  if (session.finalResult) {
    const result = session.finalResult
    destroyVoiceSession(session, 'completed')
    return result
  }
  if (session.errorReason) {
    const reason = session.errorReason
    destroyVoiceSession(session, reason)
    return { transcript: '', fallbackRequired: true, reason }
  }
  if (session.closed || session.ws.readyState !== WebSocket.OPEN) {
    const reason = session.closeReason || 'stream-closed'
    destroyVoiceSession(session, reason)
    return { transcript: '', fallbackRequired: true, reason }
  }

  return new Promise<HermesVoiceTranscribeFinishResult>(resolve => {
    let settled = false
    const done = (result: HermesVoiceTranscribeFinishResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      destroyVoiceSession(session, 'timeout')
      done({ transcript: '', fallbackRequired: true, reason: 'timeout' })
    }, VOICE_FINAL_TIMEOUT_MS)
    timer.unref()
    session.waiters.push(done)
    try {
      session.ws.send(JSON.stringify({ eos: true }))
    } catch {
      destroyVoiceSession(session, 'send-failed')
      done({ transcript: '', fallbackRequired: true, reason: 'send-failed' })
    }
  })
}

export function cancelDashboardVoiceStream(
  accountId: string,
  streamId: string
): HermesVoiceTranscribeCancelResult {
  const session = getVoiceStream(accountId, streamId)
  if (session) destroyVoiceSession(session, 'cancelled')
  return { cancelled: true }
}

async function readWorkspaceText(
  base: string,
  token: string,
  profile: string,
  request: WorkspaceRead,
  sessionId?: string
): Promise<HermesWorkspaceTextFile> {
  const path = request.path
  if (request.mode === 'managed') {
    const query = new URLSearchParams({ path, profile, ...(sessionId ? { session_id: sessionId } : {}) })
    const data = await dashboardManagedPreviewData(base, token, `/api/files/read?${query}`)
    const bytes = num(data.size)
    const mimeType = str(data.mime_type)
    const { dataBase64: base64 } = managedBinaryPayload(data, 'preview')
    const dataBytes = Buffer.from(base64.slice(0, Math.ceil((MANAGED_TEXT_LIMIT + 3) / 3) * 4), 'base64')
    const preview = dataBytes.subarray(0, MANAGED_TEXT_LIMIT)
    const truncated = data.truncated === true || dataBytes.length > preview.length ||
      (data.size !== undefined && data.size !== preview.length)
    let text = ''
    let binary = preview.includes(0)
    if (!binary) {
      try {
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(preview, { stream: truncated })
      } catch { binary = true }
    }
    return { path: str(data.path) || path, text, binary, byteSize: bytes, language: 'text', mimeType, truncated }
  }
  const query = new URLSearchParams({ path, profile, ...(sessionId ? { session_id: sessionId } : {}) })
  const data = await dashboardGet(base, token, `/api/fs/read-text?${query}`)
  if (typeof data.text !== 'string' && data.binary !== true) throw new DashboardError('网关返回的文件格式无效', 502)
  return {
    path: str(data.path) || path, text: str(data.text), binary: data.binary === true,
    byteSize: num(data.byteSize), language: str(data.language) || 'text',
    mimeType: str(data.mimeType) || 'text/plain', truncated: isIncompleteDashboardText(data)
  }
}

// Resolve the file on the trusted side from a freshly checked process in this session.
export async function readBackgroundProcessLog(id: string, sessionId: string, processId: string) {
  if (typeof processId !== 'string' || !backgroundProcessId.test(processId)) throw new DashboardError('后台进程编号无效', 400)
  return withCurrentDashboardLogin(id, async assertCurrent => {
    const details = await readSessionBackgroundProcessDetails(id, sessionId)
    assertCurrent()
    const processes = Array.isArray(details) ? details : details === 'unsupported' ? [] : details.processes
    const process = processes.find(row => row.id === processId)
    const logPath = process && !process.commandTruncated ? hermesBackgroundLogPath(process.commandText) : undefined
    if (!logPath) throw new DashboardError('此后台脚本没有可读取的日志重定向路径', 404)
    const path = normalizeWorkspacePath(logPath)
    const query = new URLSearchParams({ path, profile: account(id).dashboardProfile || 'default', session_id: sessionId })
    // read-text enforces the gateway's workspace, owner and session permissions and caps the file
    // preview to 512 KiB. Allow its JSON encoding overhead, and return only a small redacted tail.
    const data = await onDashboard(id, (base, token) => readBoundedFileJson(base, token, `/api/fs/read-text?${query}`,
      4 * 1024 * 1024, '日志预览超过大小限制'), undefined, assertCurrent)
    if (typeof data.text !== 'string' || data.binary === true || data.text.includes('\0')) throw new DashboardError('日志不是可预览的文本', 415)
    const text = redactBackgroundText(data.text)
    return { text: text.slice(-32_768), truncated: data.truncated === true || text.length > 32_768 }
  })
}

function managedBinaryPayload(data: JsonRecord, purpose: 'full' | 'preview' = 'full') {
  const dataUrl = str(data.data_url)
  const comma = dataUrl.indexOf(',')
  if (comma < 0 || comma > 1024) throw new DashboardError('网关返回的文件格式无效', 502)
  const header = dataUrl.slice(0, comma)
  if (!/^data:[^,]+;base64$/i.test(header)) throw new DashboardError('网关返回的文件格式无效', 502)
  const base64 = dataUrl.slice(comma + 1)
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const decodedSize = Math.floor(base64.length * 3 / 4) - padding
  if (num(data.size) > MAX_DASHBOARD_FILE_BYTES || decodedSize > MAX_DASHBOARD_FILE_BYTES) {
    throw new DashboardError('附件超过 100 MB 大小上限', 413)
  }
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    throw new DashboardError('网关返回的文件格式无效', 502)
  }
  // A preview may contain just a prefix. Never replace a local file with that prefix.
  if (purpose === 'full' && (data.truncated === true || (data.size !== undefined && data.size !== decodedSize))) {
    throw new DashboardError('网关返回的文件内容不完整，请重新下载', 502)
  }
  const mimeType = normalizeDashboardContentType(str(data.mime_type) || header.slice(5, -7))
  return { dataBase64: base64, mimeType }
}

export async function readWorkspaceBinary(
  accountId: string,
  req: WorkspaceBinaryRequest
): Promise<{ dataBase64: string; mimeType: string; filename?: string }> {
  const path = normalizeWorkspacePath(req.path, req.mode)
  const profile = account(accountId).dashboardProfile || 'default'
  const sessionId = req.sessionId ? shortId(req.sessionId) : undefined
  const filename = path.split('/').at(-1) || 'file'
  const query = new URLSearchParams({ path, profile, ...(sessionId ? { session_id: sessionId } : {}) })
  if (req.mode === 'managed') {
    const data = await onDashboard(accountId, (base, token) =>
      dashboardManagedFileData(base, token, `/api/files/read?${query}`)
    )
    return { ...managedBinaryPayload(data), filename }
  }
  const data = await onDashboard(accountId, (base, token) =>
    dashboardFileData(base, token, `/api/fs/download?${query}`)
  )
  return { ...data, filename }
}

export async function downloadWorkspaceFile(
  accountId: string,
  req: WorkspaceBinaryRequest,
  chooseDownload?: (filename: string) => Promise<string | undefined>
): Promise<{ saved: boolean }> {
  if (!chooseDownload) throw new DashboardError('需要桌面端保存文件')
  const path = normalizeWorkspacePath(req.path, req.mode)
  const profile = account(accountId).dashboardProfile || 'default'
  const sessionId = req.sessionId ? shortId(req.sessionId) : undefined
  const filename = path.split('/').at(-1) || 'attachment'
  const revision = getHermesAccountRevision(accountId)
  const owner = credentialOwner(accountId)
  const ownerRevision = getHermesAccountRevision(owner)
  const assertCurrent = () => {
    if (getHermesAccountRevision(accountId) !== revision || getHermesAccountRevision(owner) !== ownerRevision) {
      throw new DashboardError('Hermes 连接已更改', 409)
    }
  }
  const destination = await chooseDownload(filename)
  if (!destination) return { saved: false }

  const query = new URLSearchParams({ path, profile, ...(sessionId ? { session_id: sessionId } : {}) })
  const temporary = join(dirname(destination), `.hermes-${randomUUID()}.part`)
  try {
    if (req.mode === 'managed') {
      let streamed = false
      try {
        await onDashboard(
          accountId,
          (base, token) => streamDashboardFile(base, token, `/api/files/download?${query}`, temporary, 60_000),
          undefined,
          assertCurrent
        )
        streamed = true
      } catch (error) {
        if (!(error instanceof DashboardError) || ![404, 405, 501].includes(error.status)) {
          throw error
        }
        await rm(temporary, { force: true }).catch(() => undefined)
      }
      if (!streamed) {
        const data = await onDashboard(
          accountId,
          (base, token) => dashboardManagedFileData(base, token, `/api/files/read?${query}`),
          undefined,
          assertCurrent
        )
        const bytes = Buffer.from(managedBinaryPayload(data).dataBase64, 'base64')
        await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
      }
    } else {
      await onDashboard(
        accountId,
        (base, token) => streamDashboardFile(base, token, `/api/fs/download?${query}`, temporary, 60_000),
        undefined,
        assertCurrent
      )
    }
    assertCurrent()
    await rename(temporary, destination)
    return { saved: true }
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

export async function handleWorkspaceAdminRpc(
  ctx: DashboardAdminContext,
  req: WorkspaceAdminReq,
  profile: string,
  pq: string
): Promise<unknown> {
  const id = req.accountId
  switch (req.op) {
    case 'transcribeAudio': {
      if (
        typeof req.dataUrl !== 'string' ||
        req.dataUrl.length > MAX_TRANSCRIBE_AUDIO_DATA_URL_LEN ||
        !TRANSCRIBE_AUDIO_DATA_URL_PREFIX_RE.test(req.dataUrl)
      ) {
        throw new DashboardError('音频数据格式无效或超出大小上限')
      }
      let mimeType: string | undefined
      if (req.mimeType !== undefined) {
        if (
          typeof req.mimeType !== 'string' ||
          req.mimeType.length > 128 ||
          /[\x00-\x1f\x7f]/.test(req.mimeType) ||
          !req.mimeType.trim()
        ) {
          throw new DashboardError('音频 MIME 类型无效')
        }
        mimeType = req.mimeType.trim()
      }
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/audio/transcribe?${pq}`, 'POST', {
          data_url: req.dataUrl,
          ...(mimeType ? { mime_type: mimeType } : {})
        })
      )
      return { transcript: str(res.transcript), provider: str(res.provider) || undefined }
    }
    case 'speakText': {
      const text = typeof req.text === 'string' ? req.text.trim() : ''
      if (!text) throw new DashboardError('请输入要朗读的文本')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/audio/speak?${pq}`, 'POST', { text: text.slice(0, HERMES_SPEAK_TEXT_LIMIT) })
      )
      const dataUrl = str(res.data_url)
      if (!dataUrl.startsWith('data:audio/')) throw new DashboardError('网关未返回有效的语音音频')
      return { dataUrl, mimeType: str(res.mime_type) || 'audio/mpeg', provider: str(res.provider) || undefined }
    }
    case 'searchSessions': {
      const q = typeof req.query === 'string' ? req.query.trim() : ''
      if (!q) return [] satisfies HermesSessionSummary[]
      const limit = Math.max(1, Math.min(100, Math.floor(Number(req.limit) || 30)))
      const query = new URLSearchParams({ q, limit: String(limit), profile })
      const data = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/sessions/search?${query}`)
      )
      const rows = arr(data.results ?? data.sessions ?? data.data)
      return mapSessionPage(rows.map(raw => {
        const item = obj(raw)
        return { ...item, id: item.session_id || item.id, preview: item.snippet || item.preview }
      }), req.withPageInfo)
    }
    case 'exportSession': {
      const sessionId = ctx.shortId(req.sessionId)
      const content = await ctx.onDashboard(id, (base, token) =>
        dashboardText(base, token, `/api/sessions/${sessionId}/export?${pq}`)
      )
      return { filename: `hermes-session-${sessionId}.json`, content }
    }
    case 'getSkillContent': {
      const name = str(req.name).trim()
      if (!name || /[\x00-\x1f\x7f]/.test(name)) throw new DashboardError('Skill 名称无效')
      const query = new URLSearchParams({ name, profile })
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/skills/content?${query}`, 'GET')
      )
      return {
        name: str(res.name) || name,
        content: str(res.content),
        path: str(res.path) || undefined
      } satisfies HermesSkillContentView
    }
    case 'saveSkillContent': {
      const name = str(req.name).trim()
      if (!name || /[\x00-\x1f\x7f]/.test(name)) throw new DashboardError('Skill 名称无效')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/skills/content?${pq}`, 'PUT', {
          name,
          content: typeof req.content === 'string' ? req.content : '',
          profile
        })
      )
      assertWorkspaceWriteOk(res, '保存 Skill 内容失败')
      return res
    }
    case 'createSkill': {
      const name = str(req.name).trim()
      if (!name || /[\x00-\x1f\x7f]/.test(name)) throw new DashboardError('Skill 名称无效')
      const content = typeof req.content === 'string' ? req.content : ''
      if (!content.trim()) throw new DashboardError('请填写 Skill 名称和 SKILL.md 内容')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/skills?${pq}`, 'POST', {
          name,
          content,
          ...(req.category?.trim() ? { category: req.category.trim() } : {}),
          profile
        })
      )
      assertWorkspaceWriteOk(res, '创建 Skill 失败')
      return res
    }
    case 'lockSkill': {
      const name = str(req.name).trim()
      if (!name || /[\x00-\x1f\x7f]/.test(name)) throw new DashboardError('Skill 名称无效')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/skills/lock?${pq}`, 'PUT', {
          name,
          locked: Boolean(req.locked),
          profile
        })
      )
      assertWorkspaceWriteOk(res, '更新 Skill 锁定状态失败')
      return res
    }
    case 'listWorkspaceFiles': {
      const normalizedReqPath = normalizeWorkspacePath(req.path, req.mode, true)
      if (req.mode === 'managed') {
        const query = new URLSearchParams({ profile, ...(normalizedReqPath ? { path: normalizedReqPath } : {}) })
        const data = await ctx.onDashboard(id, (base, token) =>
          dashboardGet(base, token, `/api/files?${query}`)
        )
        if (!Array.isArray(data.entries)) throw new DashboardError('网关返回的目录格式无效', 502)
        return {
          path: str(data.path),
          parent: typeof data.parent === 'string' ? data.parent : null,
          entries: arr(data.entries).map(raw => {
            const item = obj(raw)
            return {
              name: str(item.name),
              path: str(item.path),
              isDirectory: item.is_directory === true || item.isDirectory === true,
              size: typeof item.size === 'number' ? item.size : undefined,
              modifiedAt: (item.modified_at ?? item.mtime ?? null) as string | number | null
            }
          }).filter(entry => entry.name)
        } satisfies HermesWorkspaceListing
      }
      let targetPath = normalizedReqPath
      if (!targetPath) {
        const cwdRes = await ctx.onDashboard(id, (base, token) =>
          dashboardGet(base, token, `/api/fs/default-cwd?${pq}`)
        )
        const rawDefault = str(cwdRes.path) || str(cwdRes.cwd)
        targetPath = !rawDefault || rawDefault === '.' || rawDefault === './'
          ? '.' : normalizeWorkspacePath(rawDefault, req.mode, true)
      }
      const query = new URLSearchParams({ path: targetPath, profile })
      const data = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/fs/list?${query}`)
      )
      if (typeof data.error === 'string' && data.error) {
        throw new DashboardError(`无法读取目录：${data.error}`)
      }
      if (!Array.isArray(data.entries)) throw new DashboardError('网关返回的目录格式无效', 502)
      const normalized = targetPath.replace(/\/+$/, '') || '/'
      const parent = normalized !== '/' && normalized.includes('/')
        ? (normalized.slice(0, normalized.lastIndexOf('/')) || '/')
        : null
      return {
        path: targetPath,
        parent: typeof data.parent === 'string' ? data.parent : parent ?? (normalized !== '.' && normalized !== '/' ? '.' : null),
        entries: arr(data.entries).map(raw => {
          const item = obj(raw)
          const name = str(item.name)
          const isDir = item.is_directory === true || item.isDirectory === true || item.kind === 'directory' || item.type === 'directory'
          return {
            name,
            path: (normalized === '.' ? str(item.path).replace(/^\.\/(?=[^/])/, '') : str(item.path)) ||
              (normalized === '.' ? name : normalized === '/' ? `/${name}` : `${normalized}/${name}`),
            isDirectory: isDir,
            size: typeof item.size === 'number' ? item.size : undefined,
            modifiedAt: (item.modified_at ?? item.mtime ?? null) as string | number | null
          }
        }).filter(entry => entry.name)
      } satisfies HermesWorkspaceListing
    }
    case 'readWorkspaceFile': {
      const path = normalizeWorkspacePath(req.path, req.mode)
      const sessionId = req.sessionId ? ctx.shortId(req.sessionId) : undefined
      return ctx.onDashboard(id, (base, token) => readWorkspaceText(base, token, profile, { ...req, path }, sessionId))
    }
    case 'writeWorkspaceFile': {
      const { content, expected } = req
      const path = normalizeWorkspacePath(req.path, req.mode)
      if (typeof content !== 'string') throw new DashboardError('文件内容格式无效')
      const sessionId = req.sessionId ? ctx.shortId(req.sessionId) : undefined
      return withCurrentDashboardLogin(id, async assertCurrent => {
        const read = (base: string, token: string) =>
          readWorkspaceText(base, token, profile, { ...req, path, op: 'readWorkspaceFile' }, sessionId)
        // A write retry after a 401 must recheck the same baseline before posting.
        const result = await onDashboard(id, async (base, token) => {
          if (expected) {
            const current = await read(base, token)
            assertCurrent()
            if (current.path !== expected.path || current.binary || current.truncated || current.text.includes('\ufffd')) {
              throw new DashboardError('文件已变更或无法安全编辑，请重新打开文件', 409)
            }
            if (current.text === content) return current
            if (current.text !== expected.text) throw new DashboardError('文件在网关上已有新修改，请重新打开并合并内容', 409)
          }
          let written: JsonRecord
          if (req.mode === 'managed') {
            if (!expected) throw new DashboardError('请先读取托管文件再编辑')
            if (Buffer.byteLength(content, 'utf8') > MANAGED_TEXT_LIMIT) throw new DashboardError('内容超过托管编辑大小上限', 413)
            written = await dashboardWorkspaceWrite(base, token, `/api/files/upload?${pq}`, 'POST', {
              path,
              profile,
              ...(sessionId ? { session_id: sessionId } : {}),
              data_url: 'data:text/plain;base64,' + Buffer.from(content, 'utf8').toString('base64'),
              overwrite: true
            })
          } else {
            written = await dashboardWorkspaceWrite(base, token, `/api/fs/write-text?${pq}`, 'POST', {
              path, content, ...(sessionId ? { session_id: sessionId } : {})
            })
          }
          assertWorkspaceWriteOk(written, '网关未保存文件')
          return expected ? undefined : written
        }, undefined, assertCurrent)
        if (result || !expected) return result
        // Verification has its own retry boundary so it cannot replay an accepted write.
        const verified = await onDashboard(id, read, undefined, assertCurrent).catch(() => undefined)
        if (!verified || verified.text !== content || verified.path !== expected.path || verified.binary || verified.truncated) {
          throw new DashboardError('网关已接收保存请求，回读未能确认。请重新打开文件核对。', 409)
        }
        return verified
      })
    }
    case 'createWorkspaceDir': {
      const path = normalizeWorkspacePath(req.path, req.mode)
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardWorkspaceWrite(base, token, `/api/files/mkdir?${pq}`, 'POST', { path })
      )
      assertWorkspaceWriteOk(res, '创建目录失败')
      return { ok: true, path: str(res.path) || path } satisfies HermesWorkspaceMutationResult
    }
    case 'deleteWorkspaceFile': {
      const path = normalizeWorkspacePath(req.path, req.mode)
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardWorkspaceWrite(base, token, `/api/files?${pq}`, 'DELETE', {
          path,
          recursive: req.recursive === true
        })
      )
      assertWorkspaceWriteOk(res, '删除路径失败')
      return { ok: true, path: str(res.path) || path } satisfies HermesWorkspaceMutationResult
    }
    case 'renameWorkspacePath': {
      if (req.mode === 'managed') {
        throw new DashboardError('网关托管文件暂不支持重命名', 400)
      }
      const path = normalizeWorkspacePath(req.path, req.mode)
      let name: string
      try {
        name = validateRenameBasename(req.name, '新文件名')
      } catch {
        throw new DashboardError('新文件名无效')
      }
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardWorkspaceWrite(base, token, `/api/fs/rename?${pq}`, 'POST', { path, name })
      )
      assertWorkspaceWriteOk(res, '重命名失败')
      return { ok: true, path: str(res.path) || path } satisfies HermesWorkspaceMutationResult
    }
    case 'listCheckpoints': {
      const data = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/ops/checkpoints?${pq}`)
      )
      return {
        sessions: arr(data.sessions).map(raw => {
          const item = obj(raw)
          return {
            session: str(item.session),
            files: num(item.files),
            bytes: num(item.bytes)
          }
        }).filter(item => item.session),
        totalBytes: num(data.total_bytes)
      } satisfies HermesCheckpointsOverview
    }
    case 'pruneCheckpoints': {
      return ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/ops/checkpoints/prune?${pq}`, 'POST', {})
      )
    }
    case 'checkpointPruneStatus': {
      if (!Number.isSafeInteger(req.pid) || req.pid <= 0) throw new DashboardError('检查点清理进程编号无效')
      const result = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, '/api/actions/checkpoints-prune/status?lines=1')
      )
      // Other profiles or viewers can replace the shared action record.
      if (result.pid !== req.pid) return { state: 'unknown' }
      if (result.running === true) return { state: 'running' }
      if (typeof result.exit_code !== 'number') return { state: 'unknown' }
      return { state: result.exit_code === 0 ? 'complete' : 'failed', exitCode: result.exit_code }
    }
    case 'readGatewayLogs': {
      const file = req.file && ['agent', 'gateway', 'errors'].includes(req.file) ? req.file : 'agent'
      const lines = Math.max(20, Math.min(500, Math.floor(Number(req.lines) || 150)))
      const rawLevel = typeof req.level === 'string' ? req.level.trim().toUpperCase() : ''
      const level = rawLevel && rawLevel !== 'ALL' && ['DEBUG', 'INFO', 'WARNING', 'WARN', 'ERROR', 'CRITICAL'].includes(rawLevel)
        ? rawLevel
        : ''
      const rawComponent = typeof req.component === 'string' ? req.component.trim().toLowerCase() : ''
      const component = rawComponent && rawComponent !== 'all' && ['gateway', 'agent', 'tools', 'cli', 'cron', 'gui'].includes(rawComponent)
        ? rawComponent
        : ''
      const query = new URLSearchParams({
        file,
        lines: String(lines),
        profile,
        ...(req.search?.trim() ? { search: req.search.trim() } : {}),
        ...(level ? { level } : {}),
        ...(component ? { component } : {})
      })
      const data = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/logs?${query}`)
      )
      return {
        file: str(data.file) || file,
        lines: arr(data.lines).filter((line): line is string => typeof line === 'string')
      } satisfies HermesGatewayLogsView
    }
  }
}
