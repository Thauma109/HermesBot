import { isQuotaExceededError } from '@/store/safeAuxStorage'
import type { Bot } from '@/types'
import { attachmentBytes, createAttachmentDraft, type AttachmentDraft, type DraftAttachment } from './attachmentDraft'

const storageKey = 'hermes-composer-drafts-v1'
function restoredScope(scope: string): string {
  try {
    const parts: unknown = JSON.parse(scope)
    if (Array.isArray(parts) && parts.length === 4) {
      const [id, activeAccountId, activeSessionId, hermesSessionKey] = parts
      if (typeof id === 'string' && typeof activeAccountId === 'string' &&
          typeof activeSessionId === 'string' && activeSessionId && typeof hermesSessionKey === 'string') {
        return composerScope({ id, activeAccountId, activeSessionId, hermesSessionKey })
      }
    }
  } catch { /* Preserve opaque keys from older storage. */ }
  return scope
}

function readDrafts(): Map<string, string> {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    const drafts = new Map<string, string>()
    if (!Array.isArray(entries)) return drafts
    for (const entry of entries) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') continue
      const scope = restoredScope(entry[0])
      // The persisted map is ordered by last edit. Two old keys may refer to one session.
      drafts.delete(scope)
      drafts.set(scope, entry[1])
    }
    return new Map([...drafts].slice(-64))
  } catch { return new Map() }
}

export function composerScope(bot: Pick<Bot, 'id' | 'activeAccountId' | 'activeSessionId' | 'hermesSessionKey'>) {
  return JSON.stringify([bot.id, bot.activeAccountId, bot.activeSessionId, bot.activeSessionId ? null : bot.hermesSessionKey])
}

export const composerDrafts = readDrafts()
// A completed command owns only the exact draft it started from. Retyping
// the same command, including after a remount, is a new draft.
const draftOwners = new Map<string, symbol>()
export function claimCommandDraft(scope: string, text: string) {
  const owner = Symbol()
  if (composerDrafts.get(scope) === text) draftOwners.set(scope, owner)
  return () => {
    if (draftOwners.get(scope) === owner && composerDrafts.get(scope) === text) saveComposerDraft(scope, '')
  }
}
let pendingSave: ReturnType<typeof setTimeout> | undefined
let dirty = false
let lastPersistedJson: string | undefined
let unsaved = new Set<string>()
let unsavedMeta = new Set<string>()
let metaDirty = false
const listeners = new Set<() => void>()
let revision = 0
export const draftRevision = () => revision

export function subscribeDraftPersistence(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function draftSaveFailed(scope: string) {
  return unsaved.has(scope) || unsavedMeta.has(scope)
}

// Under quota pressure, never let a growing draft prevent another scope's
// deletion. Keep the last saved version of edits that don't fit. The map in
// memory remains authoritative and a later flush retries the full snapshot.
function writeSnapshot<T>(key: string, entries: Map<string, T>, serialized: string, readSaved: () => Map<string, T>) {
  const skipped = new Set<string>()
  try {
    localStorage.setItem(key, serialized)
    return skipped
  } catch (error) {
    if (!isQuotaExceededError(error)) return undefined
  }
  const saved = readSaved()
  const candidate = new Map(entries)
  const growth = [...entries].map(([scope, value]) => {
    const before = saved.get(scope)
    const extra = JSON.stringify([scope, value]).length -
      (before === undefined ? 0 : JSON.stringify([scope, before]).length)
    return { scope, extra }
  }).filter(change => change.extra > 0).sort((a, b) => b.extra - a.extra)
  // Bound retries even when all 64 drafts have grown.
  for (let i = 0; i < growth.length;) {
    const end = Math.min(growth.length, i ? i * 2 : 1)
    while (i < end) {
      const { scope } = growth[i++]
      skipped.add(scope)
      const previous = saved.get(scope)
      if (previous === undefined) candidate.delete(scope)
      else candidate.set(scope, previous)
    }
    try {
      localStorage.setItem(key, JSON.stringify([...candidate]))
      return skipped
    } catch (error) {
      if (!isQuotaExceededError(error)) break
    }
  }
  return undefined
}

function persistDrafts() {
  clearTimeout(pendingSave)
  pendingSave = undefined
  if (!dirty) return
  const serialized = JSON.stringify([...composerDrafts])
  if (serialized === lastPersistedJson) {
    dirty = false
    return
  }
  const wasUnsaved = unsaved.size > 0
  const skipped = writeSnapshot(storageKey, composerDrafts, serialized, readDrafts)
  unsaved = skipped ?? new Set(composerDrafts.keys())
  dirty = !skipped || skipped.size > 0
  lastPersistedJson = dirty ? undefined : serialized
  if (wasUnsaved || dirty) notifyListeners()
}

export function retryDraftPersistence() {
  persistDrafts()
  if (metaDirty) persistAttachmentMeta()
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', retryDraftPersistence)
  document.addEventListener('visibilitychange', () => { if (document.hidden) retryDraftPersistence() })
}

export function saveComposerDraft(scope: string, text: string) {
  draftOwners.delete(scope)
  if (!text) {
    const deleted = composerDrafts.delete(scope)
    if (deleted) {
      dirty = true
      notifyListeners()
    }
    if (deleted || pendingSave !== undefined) persistDrafts()
    return
  }
  const previous = composerDrafts.get(scope)
  composerDrafts.delete(scope)
  composerDrafts.set(scope, text)
  const oldest = composerDrafts.keys().next().value
  if (composerDrafts.size > 64 && oldest !== undefined) {
    composerDrafts.delete(oldest)
    draftOwners.delete(oldest)
  }
  if (previous !== text) {
    dirty = true
    notifyListeners()
    // Persist the latest snapshot at most once per typing burst.
    pendingSave ??= setTimeout(persistDrafts, 180)
  }
}

export const MAX_ATTACHMENT_DRAFTS = 16
export const ATTACHMENT_WORKSPACE_BYTES = 200 * 1024 * 1024
type AttachmentSlot = {
  scope: string
  draft: AttachmentDraft
  restored?: PersistedAttachmentMeta[]
  missing?: PersistedAttachmentMeta[]
}
const attachments = new Map<string, AttachmentSlot>()

// Attachment bytes stay in memory only: localStorage quota is ~5MB and a
// single image used to blow it (see delivery.ts stripping dataBase64).
// Persist name/size/type per scope (same 64-scope cap as text drafts) so a
// restart can explicitly report which draft files are gone, by name.
export type PersistedAttachmentMeta = { name: string; size: number; type: string }
const attachmentMetaKey = 'hermes-composer-attachment-meta-v1'
function readAttachmentMeta(): Map<string, PersistedAttachmentMeta[]> {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(attachmentMetaKey) ?? '[]')
    const metas = new Map<string, PersistedAttachmentMeta[]>()
    if (!Array.isArray(entries)) return metas
    for (const entry of entries) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) continue
      const scope = restoredScope(entry[0])
      const items = entry[1]
        .filter((item): item is PersistedAttachmentMeta => typeof item === 'object' && item !== null &&
          typeof (item as PersistedAttachmentMeta).name === 'string' &&
          typeof (item as PersistedAttachmentMeta).size === 'number' &&
          Number.isFinite((item as PersistedAttachmentMeta).size) && (item as PersistedAttachmentMeta).size >= 0 &&
          typeof (item as PersistedAttachmentMeta).type === 'string')
        .map(item => ({ name: item.name, size: item.size, type: item.type }))
      metas.delete(scope)
      if (items.length) metas.set(scope, items)
    }
    return new Map([...metas].slice(-64))
  } catch { return new Map() }
}
function notifyListeners() {
  revision++
  listeners.forEach(listener => listener())
}

function sameMetaList(a: readonly PersistedAttachmentMeta[] | undefined, b: readonly PersistedAttachmentMeta[] | undefined) {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((item, index) => {
    const other = b[index]!
    return item.name === other.name && item.size === other.size && item.type === other.type
  })
}

const attachmentMeta = readAttachmentMeta()
function persistAttachmentMeta(notify = false) {
  const wasUnsaved = unsavedMeta.size > 0
  const skipped = writeSnapshot(attachmentMetaKey, attachmentMeta, JSON.stringify([...attachmentMeta]), readAttachmentMeta)
  unsavedMeta = skipped ?? new Set(attachmentMeta.keys())
  metaDirty = !skipped || skipped.size > 0
  if (notify || wasUnsaved || metaDirty) notifyListeners()
}
// Match individual entries so that re-adding one of two identical files
// does not clear both reminders. Never restore bytes from persisted metadata.
function unmatched(restored: PersistedAttachmentMeta[], entries: readonly DraftAttachment[]) {
  const missing = [...restored]
  for (const { file } of entries) {
    const index = missing.findIndex(item => item.name === file.name && item.size === file.size && item.type === file.mimeType)
    if (index >= 0) missing.splice(index, 1)
  }
  return missing
}

function syncAttachmentMeta(slot: AttachmentSlot, entries: readonly DraftAttachment[], cleared = false, forceNotify = false) {
  const scope = slot.scope
  const previousMissing = slot.missing ?? attachmentMeta.get(scope) ?? noMissingFiles
  const previousMeta = attachmentMeta.get(scope)
  if (cleared) slot.restored = []
  slot.restored ??= previousMeta ?? []
  const nextMissing = unmatched(slot.restored, entries.filter(entry => entry.status === 'ready'))
  const missingChanged = !sameMetaList(previousMissing, nextMissing)
  slot.missing = missingChanged ? (nextMissing.length ? nextMissing : noMissingFiles) : previousMissing
  // A file still being read counts only once on disk, but the notice stays
  // visible until its contents actually become available in this process.
  const items = unmatched(slot.restored, entries)
  for (const { file } of entries) items.push({ name: file.name, size: file.size, type: file.mimeType })
  if (!items.length) {
    if (attachmentMeta.delete(scope)) persistAttachmentMeta(true)
    else if (missingChanged || forceNotify) notifyListeners()
    return
  }
  const metaChanged = !sameMetaList(previousMeta, items)
  attachmentMeta.delete(scope)
  attachmentMeta.set(scope, items)
  let evicted = false
  while (attachmentMeta.size > 64) {
    const oldest = attachmentMeta.keys().next().value
    if (oldest === undefined) break
    attachmentMeta.delete(oldest)
    evicted = true
  }
  persistAttachmentMeta(missingChanged || metaChanged || evicted || forceNotify)
}
function workspaceBytes(excluding?: AttachmentSlot) {
  let bytes = 0
  for (const slot of attachments.values()) if (slot !== excluding) bytes += attachmentBytes(slot.draft.snapshot())
  return bytes
}
/** Total bytes held by live in-memory attachment drafts. */
export function attachmentWorkspaceBytes() {
  return workspaceBytes()
}
const noMissingFiles: PersistedAttachmentMeta[] = []
export function lostAttachmentDraftFor(scope: string): PersistedAttachmentMeta[] {
  return attachments.get(scope)?.missing ?? attachmentMeta.get(scope) ?? noMissingFiles
}
/** Dismissing the reminder keeps the metadata for live files. */
export function clearLostAttachmentDraft(scope: string) {
  const slot = attachments.get(scope)
  if (slot) syncAttachmentMeta(slot, slot.draft.snapshot(), true)
  else if (attachmentMeta.delete(scope)) persistAttachmentMeta(true)
}
export function attachmentDraftFor(scope: string) {
  const cached = attachments.get(scope)
  if (cached) return cached.draft
  const slot: AttachmentSlot = { scope, draft: createAttachmentDraft((entries, cleared) => {
    const key = slot.scope
    if (entries.length) attachments.set(key, slot)
    else if (attachments.get(key) === slot) attachments.delete(key)
    syncAttachmentMeta(slot, entries, cleared)
    if (!entries.length) slot.restored = undefined
  }, () => {
    const owner = attachments.get(slot.scope)
    return owner ? owner === slot : attachments.size < MAX_ATTACHMENT_DRAFTS
  }, bytes => bytes + workspaceBytes(slot) <= ATTACHMENT_WORKSPACE_BYTES) }
  return slot.draft
}

function clearDrafts(matches: (parts: unknown[]) => boolean) {
  let changed = false
  let metaChanged = false
  for (const scope of new Set([...composerDrafts.keys(), ...attachments.keys(), ...attachmentMeta.keys()])) {
    // Old or malformed storage entries may have a different key format.
    let parts: unknown
    try { parts = JSON.parse(scope) } catch { continue }
    if (!Array.isArray(parts) || !matches(parts)) continue
    draftOwners.delete(scope)
    if (composerDrafts.delete(scope)) changed = true
    // draft.clear() below re-syncs (and persists) the live slot's metadata;
    // deleting here covers scopes that exist only as persisted metadata.
    if (attachmentMeta.delete(scope)) metaChanged = true
    attachments.get(scope)?.draft.clear()
  }
  if (metaChanged) persistAttachmentMeta(true)
  if (changed) {
    dirty = true
    notifyListeners()
    persistDrafts()
  }
}

export function clearSessionDrafts(accountId: string, sessionId: string) {
  clearDrafts(parts => parts[1] === accountId && parts[2] === sessionId)
}

export function clearBotDrafts(botId: string, accountId?: string) {
  clearDrafts(parts => parts[0] === botId && (accountId === undefined || parts[1] === accountId))
}

export function clearAccountDrafts(accountId: string) {
  clearDrafts(parts => parts[1] === accountId)
}

export function clearAllDrafts() {
  const hadDrafts = composerDrafts.size > 0
  const hadMeta = attachmentMeta.size > 0
  const hadSlots = attachments.size > 0
  composerDrafts.clear()
  draftOwners.clear()
  if (hadDrafts) notifyListeners()
  attachmentMeta.clear()
  for (const slot of [...attachments.values()]) {
    slot.draft.clear()
  }
  attachments.clear()
  if (hadMeta) persistAttachmentMeta(true)
  else if (hadSlots) notifyListeners()
  if (hadDrafts || pendingSave !== undefined) {
    dirty = true
    persistDrafts()
  }
}

export function hasComposerDraft(scope: string) {
  return composerDrafts.has(scope) || attachments.has(scope) || attachmentMeta.has(scope)
}

// Before the first accepted send a Dashboard conversation exists only locally.
// Keep its own key until the user explicitly selects it, including after restart.
export function temporaryDraftScopes(bot: Pick<Bot, 'id' | 'activeAccountId' | 'activeSessionId'>) {
  const { id, activeAccountId, activeSessionId } = bot
  if (!activeSessionId) return []
  const unassigned = composerScope({ id, activeAccountId })
  const scopes = hasComposerDraft(unassigned) ? [unassigned] : []
  for (const scope of new Set([...composerDrafts.keys(), ...attachments.keys(), ...attachmentMeta.keys()])) {
    let parts: unknown
    try { parts = JSON.parse(scope) } catch { continue }
    if (Array.isArray(parts) && parts.length === 4 && parts[0] === id && parts[1] === activeAccountId &&
        typeof parts[2] === 'string' && parts[2].startsWith('draft_') && parts[2] !== activeSessionId && parts[3] === null) {
      scopes.push(scope)
    }
  }
  return scopes
}

export function draftPreview(scope: string) {
  const text = composerDrafts.get(scope)?.slice(0, 60).trim().replace(/\s+/g, ' ')
  const files = attachmentMeta.get(scope)
  return [text, files?.length && files[0]?.name].filter(Boolean).join(' · ')
}

export function moveComposerDraft(before: string, after: string) {
  if (before === after) return false
  // Treat text and live files as a single draft. Missing-file reminders alone
  // can still be combined, since they block sending until explicitly resolved.
  if (composerDrafts.has(after) || attachments.has(after) ||
      (attachmentMeta.has(after) && composerDrafts.has(before))) return false
  const text = composerDrafts.get(before)
  if (text) {
    draftOwners.delete(before)
    composerDrafts.delete(before)
    saveComposerDraft(after, text)
  }
  // Keep live drafts isolated. The discovered session can already have
  // missing files from an earlier launch, even if it has no live draft.
  const slot = attachments.get(before)
  const meta = attachmentMeta.get(before)
  const previous = attachmentMeta.get(after) ?? []
  if (slot) {
    attachments.delete(before)
    slot.scope = after
    attachments.set(after, slot)
    attachmentMeta.delete(before)
    slot.restored = [...(slot.restored ?? []), ...previous]
    syncAttachmentMeta(slot, slot.draft.snapshot(), false, true)
  } else if (meta) {
    attachmentMeta.delete(before)
    attachmentMeta.set(after, [...meta, ...previous])
    persistAttachmentMeta(true)
  }
  return true
}

// Move a dictation insertion point along with edits made while the recording is pending.
export function mapDraftOffset(previous: string, next: string, offset: number) {
  let prefix = 0
  while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix]) prefix++
  let suffix = 0
  while (suffix < previous.length - prefix && suffix < next.length - prefix &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++
  if (offset <= prefix) return offset
  if (offset >= previous.length - suffix) return offset + next.length - previous.length
  return next.length - suffix
}
