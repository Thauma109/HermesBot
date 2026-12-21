import { localizeText, t } from '@/lib/i18n'
import { isLiveAccountStatus } from '@/lib/selectors'
import { HERMES_REDIRECT_LIMIT_TEXT } from '@shared/hermesChatVisibility'
import type { Bot, BotAccount, ChatMessage } from "@/types"
import { isQuotaExceededError, safeParseKey } from './safeAuxStorage'

/**
 * Upper bound for one adapter `sendMessage` call. Adapters wait for the reply
 * inside that call (Muse up to ~10 min, Dot 5 min, Grok/Hark 90 s), so this
 * only catches a call that never settles at all.
 */
export const SEND_HARD_TIMEOUT_MS = 12 * 60_000

export const SEND_TIMEOUT_TEXT = "发送超时，可能已经送达；重试前先确认对方是否收到"
export const SEND_STILL_PENDING_TEXT = "发送超时，可能已经送达；正在等待原发送完成"
export { HERMES_REDIRECT_LIMIT_TEXT }
export const HERMES_STEER_UNCONFIRMED_TEXT = "网关未确认这条追加消息是否送达，请核对当前会话"
export const HERMES_STEER_QUEUED_TEXT = "网关已将追加排入队列，请查看下轮回复"
export function isSteerDeliveryNotice(value?: string) {
  return value === HERMES_STEER_UNCONFIRMED_TEXT || value === HERMES_STEER_QUEUED_TEXT || value === HERMES_REDIRECT_LIMIT_TEXT
}
export const HERMES_STREAM_OVERFLOW_TEXT = "消息已送达，回复暂未完整同步。请查看会话历史。"
export const HERMES_SUBMIT_UNCONFIRMED_TEXT = "未收到网关回执，消息可能已送达。请先核对会话记录，避免重复发送。"
export const HERMES_PARTIAL_REPLY_TEXT = "消息已送达，但回复未收完。已保留收到的内容。"
// A partial reply proves delivery. Keep the internal interruption for recovery and duplicate-send protection.
// Legacy persisted snapshots with HERMES_STEER_UNCONFIRMED_TEXT are presented as failed rather than uncertain.
export function deliveryForDisplay({ delivery, error }: Pick<ChatMessage, 'delivery' | 'error'>) {
  if (delivery === 'no-reply' && error === HERMES_PARTIAL_REPLY_TEXT) return 'sent'
  if (delivery === 'no-reply' && error === HERMES_STEER_UNCONFIRMED_TEXT) return 'failed'
  return delivery
}

export function isNonRetryableHermesNotice(value?: string) {
  return value === HERMES_STEER_QUEUED_TEXT ||
    value === HERMES_SUBMIT_UNCONFIRMED_TEXT ||
    value === HERMES_STREAM_OVERFLOW_TEXT ||
    value === HERMES_PARTIAL_REPLY_TEXT ||
    value === HERMES_REDIRECT_LIMIT_TEXT
}
export const INTERRUPTED_SEND_TEXT = "应用关闭时还没确认送达，可能已经发出；重试前先确认"
export const INTERRUPTED_REPLY_TEXT = "已送达，但应用关闭时回复还没收完"
export const INTERRUPTED_QUEUE_TEXT = "应用关闭时，这条排队消息尚未发送"
export const ACCEPTED_THEN_FAILED_TEXT = "已送达，但等待回复时出错；重发前先确认对方是否已回复"

/**
 * Delivery state after `sendMessage` failed. Once the platform accepted the
 * message it is never "failed" (Retry would double-send), only "no-reply".
 */
export function deliveryAfterError(
  accepted: boolean,
  kind: "no-reply" | "timeout" | "other",
  detail: string
): { delivery: "failed" | "no-reply"; error: string } {
  if (kind === "no-reply") return { delivery: "no-reply", error: localizeText(detail) }
  if (accepted) {
    return {
      delivery: "no-reply",
      error: kind === "timeout"
        ? t(ACCEPTED_THEN_FAILED_TEXT)
        : t('已送达，但等待回复时出错；重发前先确认对方是否已回复（{detail}）', { detail: localizeText(detail) })
    }
  }
  return { delivery: "failed", error: localizeText(detail) }
}

export const ATTACHMENTS_LOST_TEXT = "附件在重启后已不在内存中，请重新添加后再发送"

/** Attachments whose bytes were not persisted cannot be re-sent after a restart. */
export function hasLostAttachments(message: Pick<ChatMessage, "attachments">): boolean {
  return Boolean(message.attachments?.some((a) => !a.dataBase64))
}

/** Hold the send slot until the transport settles, including after a UI timeout. */
export function createDeliveryAttempts() {
  const attempts = new Map<string, symbol>()
  return {
    begin(key: string) {
      if (attempts.has(key)) return
      const id = Symbol()
      attempts.set(key, id)
      return id
    },
    isCurrent: (key: string, id: symbol) => attempts.get(key) === id,
    finish(key: string, id: symbol) {
      if (attempts.get(key) === id) attempts.delete(key)
    }
  }
}

export class SendTimeoutError extends Error {
  constructor() {
    super(SEND_TIMEOUT_TEXT)
    this.name = "SendTimeoutError"
  }
}

/**
 * Race `promise` against a timer. If the timer wins, reject with
 * SendTimeoutError; a late result still reaches `onLate` so the caller can
 * correct the state it already showed.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onLate?: (outcome: { ok: true; value: T } | { ok: false; error: unknown }) => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      reject(new SendTimeoutError())
    }, ms)
    promise.then(
      (value) => {
        if (timedOut) return onLate?.({ ok: true, value })
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        if (timedOut) return onLate?.({ ok: false, error })
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * Give up waiting on `promise` after `ms` and resolve `undefined` instead of rejecting. Background
 * preview reads use it so one hung gateway cannot hold a queue slot forever; the abandoned request
 * keeps its own staleness guards, so a late result is dropped by the caller rather than applied.
 */
export function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  // Executor form is required here: this target's lib does not expose Promise.withResolvers.
  return new Promise<T | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      () => { clearTimeout(timer); resolve(undefined) }
    )
  })
}

/**
 * Clean state loaded from disk: nothing can still be in flight after a
 * restart, so a persisted `sending` message or `pending` account would
 * otherwise stay stuck forever (connectAccount bails while `pending`).
 */
export function sanitizePersisted<
  S extends { messages?: Record<string, ChatMessage[]>; accounts?: Record<string, BotAccount> }
>(state: S): S {
  let messages = state.messages
  if (messages) {
    let changed = false
    const next: Record<string, ChatMessage[]> = {}
    for (const [botId, list] of Object.entries(messages)) {
      if (!Array.isArray(list)) continue
      const fixed = list.map((m) => {
        let row = m
        if (Object.hasOwn(row, "hermesSettledPartial")) {
          changed = true
          const { hermesSettledPartial: _settled, ...rest } = row
          row = rest
        }
        if (row.delivery === "queued") {
          changed = true
          return { ...row, delivery: "failed" as const, error: INTERRUPTED_QUEUE_TEXT }
        }
        if (row.delivery === "accepted") {
          changed = true
          return { ...row, delivery: "no-reply" as const, error: INTERRUPTED_REPLY_TEXT }
        }
        if (row.delivery === "no-reply" && row.error === SEND_STILL_PENDING_TEXT) {
          changed = true
          return { ...row, error: INTERRUPTED_SEND_TEXT }
        }
        if (row.delivery === "no-reply" && row.error === HERMES_STEER_UNCONFIRMED_TEXT) {
          changed = true
          return { ...row, delivery: "failed" as const, error: t("消息未送达") }
        }
        if (row.delivery !== "sending") return row
        changed = true
        return { ...row, delivery: "failed" as const, error: INTERRUPTED_SEND_TEXT }
      })
      next[botId] = fixed
    }
    if (changed || Object.keys(next).length !== Object.keys(messages).length) messages = next
  }
  let accounts = state.accounts
  if (accounts) {
    let changed = false
    const next: Record<string, BotAccount> = {}
    for (const [id, acc] of Object.entries(accounts)) {
      if (acc?.platformId === 'hermes') {
        // A previous failed probe may have saved error/offline. A late event must not unlock it on restart.
        changed = true
        next[id] = { ...acc, ...(isLiveAccountStatus(acc.status) ? { status: 'offline', statusDetail: undefined } : {}),
          pending: false, connectionGate: 'unverified' }
      } else if (acc && (acc.connectionGate || acc.pending || acc.status === "busy")) {
        changed = true
        const { connectionGate: _gate, ...saved } = acc
        next[id] = { ...saved, pending: false, status: acc.status === "busy" ? "offline" : acc.status }
      } else if (acc) {
        next[id] = acc
      }
    }
    if (changed) accounts = next
  }
  if (messages === state.messages && accounts === state.accounts) return state
  return { ...state, messages, accounts }
}

/** Recent history window per bot. Unsent local prompts cannot be reloaded from the platform. */
export const PERSISTED_MESSAGES_PER_BOT = 400

// A null session is reserved for manual recovery. No real chat (including a
// newly created one with a provisional key) can hydrate these rows by mistake.
export function unassignedFailureScope(botId: string, accountId: string) {
  return JSON.stringify([botId, accountId, null])
}

// Dashboard drafts have a local ID but never appear in gateway history.
// Keep the original archive key so dismissing one copy cannot affect another.
export function recoverableLocalMessages(saved: Record<string, ChatMessage[]>,
  { id, activeAccountId, activeSessionId }: Pick<Bot, 'id' | 'activeAccountId' | 'activeSessionId'>) {
  const unassigned = unassignedFailureScope(id, activeAccountId)
  const result: { key: string; row: ChatMessage }[] = []
  for (const [key, rows] of Object.entries(saved)) {
    if (key !== unassigned) {
      const parts = safeParseKey(key)
      if (parts?.length !== 3 || parts[0] !== id || parts[1] !== activeAccountId ||
          !parts[2]?.startsWith('draft_') || parts[2] === activeSessionId) continue
    }
    if (!Array.isArray(rows)) continue
    for (const row of rows) {
      if (row?.botId === id && row.accountId === activeAccountId && isUnsentPrompt(row)) result.push({ key, row })
    }
  }
  return result
}

/** Retain potentially local-only text. A transport timeout does not establish delivery either way. */
export function isUnsentPrompt({ role, delivery, error }: ChatMessage): boolean {
  return role === 'user' && (
    delivery === 'failed' || delivery === 'queued' || delivery === 'sending' ||
    (delivery === 'no-reply' && (error === SEND_STILL_PENDING_TEXT || error === INTERRUPTED_SEND_TEXT ||
      error === SEND_TIMEOUT_TEXT || error === HERMES_SUBMIT_UNCONFIRMED_TEXT))
  )
}

export function rowsForPersistence(list: ChatMessage[], max = PERSISTED_MESSAGES_PER_BOT): ChatMessage[] {
  const start = list.length - max
  return start <= 0 ? list : list.filter((row, index) => index >= start || isUnsentPrompt(row))
}

export function toPersistedMessageList(list: ChatMessage[], max = PERSISTED_MESSAGES_PER_BOT): ChatMessage[] {
  return rowsForPersistence(list, max).map(message => {
    const hasBytes = Boolean(message.attachments?.some(attachment => attachment.dataBase64))
    const hasSettled = Object.hasOwn(message, 'hermesSettledPartial')
    if (!hasBytes && !hasSettled) return message
    const { hermesSettledPartial: _settled, ...rest } = message
    return hasBytes && rest.attachments
      ? { ...rest, attachments: rest.attachments.map(({ dataBase64: _bytes, ...att }) => att) }
      : rest
  })
}

/**
 * What goes to localStorage: no attachment bytes (a single 5 MB image used
 * to blow the ~5 MB quota, making every later save throw), recent messages
 * and any older unsent prompts.
 */
export function toPersistedMessages(
  messages: Record<string, ChatMessage[]>,
  maxPerBot = PERSISTED_MESSAGES_PER_BOT
): Record<string, ChatMessage[]> {
  return Object.fromEntries(Object.entries(messages).map(([id, list]) => [id, toPersistedMessageList(list, maxPerBot)]))
}

const QUOTA_FALLBACK_BYTES = 4 * 1024 * 1024
const OMITTED_BODY = '[Message body omitted from local history]'

function tryCompactWorkspace(rawJson: string, write: (value: string) => void): boolean {
  try {
    const parsed = JSON.parse(rawJson) as {
      state?: { messages?: Record<string, ChatMessage[]>; inactiveFailedMessages?: Record<string, ChatMessage[]> }
      version?: number
    }
    if (!parsed?.state?.messages || typeof parsed.state.messages !== 'object') return false
    const histories = Object.entries(parsed.state.messages)
    const limits = [
      { count: Infinity, text: 64 * 1024, bytes: QUOTA_FALLBACK_BYTES },
      { count: 120, text: 8 * 1024, bytes: QUOTA_FALLBACK_BYTES / 2 },
      { count: 30, text: 2048, bytes: QUOTA_FALLBACK_BYTES / 4 },
      { count: 30, text: 256, bytes: 128 * 1024 },
      { count: 1, text: 0, bytes: 32 * 1024 },
      { count: 0, text: 0, bytes: QUOTA_FALLBACK_BYTES }
    ]
    for (const limit of limits) {
      const messages: Record<string, ChatMessage[]> = {}
      for (const [botId, list] of histories) {
        if (!Array.isArray(list)) continue
        const keepFrom = Math.max(0, list.length - limit.count)
        const kept = list.flatMap((m, index) => {
          // A pending or failed local send can be the only copy of its text.
          if (isUnsentPrompt(m)) return [m]
          if (index < keepFrom) return []
          const rawText = typeof m.text === 'string' ? m.text : ''
          return [{
            ...m,
            text: rawText.length > limit.text ? `${OMITTED_BODY}\n${rawText.slice(0, limit.text)}` : rawText,
            media: m.media?.filter((part) => !/^data:/i.test(part.path))
          }]
        })
        if (kept.length || limit.count > 0) messages[botId] = kept
      }
      // Inactive failed sends are also local-only. If even this minimal
      // snapshot cannot fit, leave the previously committed workspace intact.
      const value = JSON.stringify({ ...parsed, state: { ...parsed.state, messages } })
      // Budget the entire serialized snapshot across bots, including JSON escaping.
      if ((limit.count > 0 && value.length * 2 > limit.bytes) || value === rawJson) continue
      try {
        write(value)
        return true
      } catch {
        /* try the next smaller snapshot */
      }
    }
  } catch {
    /* The value is not a workspace snapshot. */
  }
  return false
}

/**
 * localStorage that never throws out of Zustand's writes. A deferred value
 * lets the debounced path coalesce serialization as well as storage writes.
 */
export function createSafeStorage(
  backing: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined,
  onError: (error: unknown) => void = () => undefined,
  { debounceMs = 0 }: { debounceMs?: number } = {}
) {
  type Value = string | (() => string)
  const pending = new Map<string, Value>()
  let timer: ReturnType<typeof setTimeout> | undefined

  const write = (name: string, value: Value) => {
    try {
      const store = backing()
      if (!store) return
      const serialized = typeof value === 'string' ? value : value()
      try {
        store.setItem(name, serialized)
      } catch (error) {
        if (!isQuotaExceededError(error) || !tryCompactWorkspace(serialized, (snapshot) => store.setItem(name, snapshot))) throw error
      }
    } catch (error) {
      onError(error)
    }
  }
  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    for (const [name, value] of pending) {
      pending.delete(name)
      write(name, value)
    }
  }
  return {
    flush,
    getItem: (name: string) => {
      try {
        const queued = pending.get(name)
        if (queued !== undefined) {
          pending.delete(name)
          write(name, queued)
        }
        return backing()?.getItem(name) ?? null
      } catch (error) {
        onError(error)
        return null
      }
    },
    setItem: (name: string, value: Value) => {
      if (debounceMs <= 0) return write(name, value)
      pending.set(name, value)
      clearTimeout(timer)
      timer = setTimeout(flush, debounceMs)
    },
    removeItem: (name: string) => {
      pending.delete(name)
      if (pending.size === 0) clearTimeout(timer)
      try {
        backing()?.removeItem(name)
      } catch (error) {
        onError(error)
      }
    }
  }
}

/**
 * A bot reply arrived: the newest user message still flagged `no-reply`
 * did get an answer after all. `clearNoReplyFlag` also drops an older
 * partial-reply notice once a later user prompt in the same list has been
 * answered — the user continued the conversation, so the stale warning
 * must not outlive the new turn. The interrupted mark goes with it, so
 * archive/hydration cannot resurrect the notice. With no later user
 * prompt, the partial notice is kept (an unrelated reply is no final
 * frame for that turn).
 */
export function clearNoReplyFlag(list: ChatMessage[], accountId?: string): ChatMessage[] {
  let next: ChatMessage[] | undefined
  let seenLaterUser = false
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]!
    if (m.role !== "user" || m.delivery === "queued" || (accountId !== undefined && m.accountId !== accountId)) continue
    if (m.error === HERMES_PARTIAL_REPLY_TEXT) {
      if (!seenLaterUser) return list
      const settled = m.hermesInterrupted
        ? { sessionId: m.hermesInterrupted.sessionId, replyId: m.hermesInterrupted.replyId }
        : m.hermesSettledPartial
      ;(next ??= list.slice())[i] = {
        ...m,
        delivery: "sent",
        error: undefined,
        hermesInterrupted: undefined,
        ...(settled ? { hermesSettledPartial: settled } : {})
      }
      continue
    }
    if (m.error === HERMES_REDIRECT_LIMIT_TEXT && !m.hermesSteer) {
      if (!seenLaterUser) return list
      continue
    }
    if (m.error === HERMES_SUBMIT_UNCONFIRMED_TEXT) break
    if (isSteerDeliveryNotice(m.error)) continue
    if (seenLaterUser) continue
    seenLaterUser = true
    if (m.delivery !== "no-reply" && m.delivery !== "accepted") continue
    ;(next ??= list.slice())[i] = { ...m, delivery: "sent", error: undefined }
  }
  return next ?? list
}
