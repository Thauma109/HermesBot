import type { AttachmentMeta } from '@adapters/types'
import { inferHermesFileMime } from '@shared/hermesChatImages'
import { MAX_IPC_ATTACHMENTS } from '@shared/ipc/validators'
import { createId } from '@shared/id'

export const MAX_IMAGE_ATTACHMENT_BYTES = 25 * 1024 * 1024
export const MAX_FILE_ATTACHMENT_BYTES = 100 * 1024 * 1024
export const DRAFT_ATTACHMENT_BYTES = 100 * 1024 * 1024

export type DraftAttachment = {
  file: AttachmentMeta
  status: 'reading' | 'ready' | 'too-large' | 'empty' | 'read-failed'
  previewUrl?: string
}

export function attachmentBytes(entries: readonly DraftAttachment[]) {
  return entries.reduce((bytes, entry) => entry.status === 'too-large' ? bytes : bytes + entry.file.size, 0)
}

export function inferBrowserFileMime(file: File): string {
  if (file.type && file.type !== 'application/octet-stream') return file.type
  return inferHermesFileMime(file.name) || file.type || 'application/octet-stream'
}

function queueFile(file: File): DraftAttachment {
  const mimeType = inferBrowserFileMime(file)
  const limit = mimeType.startsWith('image/') ? MAX_IMAGE_ATTACHMENT_BYTES : MAX_FILE_ATTACHMENT_BYTES
  return {
    file: {
      id: createId('att'),
      name: file.name || `attachment.${mimeType.split('/')[1] || 'bin'}`,
      size: file.size,
      mimeType
    },
    status: file.size === 0 ? 'empty' : file.size > limit ? 'too-large' : 'reading'
  }
}

async function readFile(file: File, entry: DraftAttachment, signal: AbortSignal): Promise<DraftAttachment> {
  try {
    const dataBase64 = typeof FileReader !== 'undefined'
      ? await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          const data = reader.result
          const comma = typeof data === 'string' ? data.indexOf(',') : -1
          if (typeof data === 'string' && comma >= 0) resolve(data.slice(comma + 1))
          else reject(new Error('Invalid attachment data URL'))
        }
        reader.onerror = () => reject(reader.error)
        reader.onabort = () => reject(new Error('Attachment read aborted'))
        signal.addEventListener('abort', () => reader.abort(), { once: true })
        reader.readAsDataURL(file)
      })
      : await encodeAttachmentChunks(await file.arrayBuffer(), signal)
    if (!dataBase64) return { ...entry, status: 'empty' }
    return { file: { ...entry.file, dataBase64 }, status: 'ready' }
  } catch {
    return { ...entry, status: 'read-failed' }
  }
}

// Non-DOM runtimes can read File but lack FileReader. Chunk on multiples of
// three so joined base64 has padding only at the end.
async function encodeAttachmentChunks(buffer: ArrayBuffer, signal: AbortSignal): Promise<string> {
  const bytes = new Uint8Array(buffer)
  const chunkSize = 24 * 1024
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    if (offset > 0 && offset % (chunkSize * 16) === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    signal.throwIfAborted()
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))))
  }
  return chunks.join('')
}

/** Keeps file selection synchronous so a submit in the same event turn sees it. */
export function createAttachmentDraft(onChange: (entries: DraftAttachment[], cleared?: boolean) => void, canAttach = () => true,
  withinWorkspaceBudget = (_bytes: number) => true) {
  let entries: DraftAttachment[] = []
  const listeners = new Set<() => void>()
  const update = (next: DraftAttachment[], cleared = false) => {
    for (const entry of entries) {
      if (entry.previewUrl && !next.includes(entry)) URL.revokeObjectURL(entry.previewUrl)
    }
    entries = next
    onChange(next, cleared)
    listeners.forEach(listener => listener())
  }

  const originals = new WeakMap<DraftAttachment, File>()
  const reads = new Map<string, AbortController>()
  const waiting: (() => void)[] = []
  let running = 0
  const load = async (file: File, entry: DraftAttachment) => {
    if (entry.status !== 'reading') return
    if (running >= 3) await new Promise<void>(resolve => waiting.push(resolve))
    else running++
    try {
      if (!entries.includes(entry)) return
      const controller = new AbortController()
      reads.set(entry.file.id, controller)
      const result = await readFile(file, entry, controller.signal)
      if (!entries.includes(entry)) return
      if (result.status === 'read-failed') originals.set(result, file)
      if (result.status === 'ready' && result.file.mimeType.startsWith('image/') && typeof URL.createObjectURL === 'function') {
        result.previewUrl = URL.createObjectURL(file)
      }
      update(entries.map(item => item === entry ? result : item))
    } finally {
      reads.delete(entry.file.id)
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
  return {
    snapshot: () => entries,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    add(files: FileList | File[]): Promise<void> | 'draft-limit' | 'byte-limit' | 'file-limit' {
      if (!files.length) return Promise.resolve()
      // Reject the whole batch before allocating entries or starting a file read.
      if (!canAttach()) return 'draft-limit'
      if (entries.length + files.length > MAX_IPC_ATTACHMENTS) return 'file-limit'
      const batch = Array.from(files, (file) => ({ file, entry: queueFile(file) }))
      const next = [...entries, ...batch.map(({ entry }) => entry)]
      const bytes = attachmentBytes(next)
      if (bytes > DRAFT_ATTACHMENT_BYTES || !withinWorkspaceBudget(bytes)) return 'byte-limit'
      update(next)
      return Promise.all(batch.map(({ file, entry }) => load(file, entry))).then(() => undefined)
    },
    async retry(id: string) {
      const failed = entries.find(item => item.file.id === id && item.status === 'read-failed')
      const file = failed && originals.get(failed)
      if (!file || !failed) return
      const entry: DraftAttachment = { file: failed.file, status: 'reading' }
      update(entries.map(item => item === failed ? entry : item))
      await load(file, entry)
    },
    remove(id: string) {
      reads.get(id)?.abort()
      update(entries.filter(entry => entry.file.id !== id))
    },
    replace(next: DraftAttachment[]) {
      if (next.length > MAX_IPC_ATTACHMENTS) return false
      const bytes = attachmentBytes(next)
      if (next.length && (!canAttach() || bytes > DRAFT_ATTACHMENT_BYTES || !withinWorkspaceBudget(bytes))) return false
      for (const entry of entries) {
        if (!next.includes(entry)) reads.get(entry.file.id)?.abort()
      }
      update(next)
    },
    clear() {
      for (const reader of reads.values()) reader.abort()
      update([], true)
    },
    forSend(): AttachmentMeta[] | null {
      return entries.every((entry) => entry.status === 'ready') ? entries.map((entry) => entry.file) : null
    }
  }
}

/** The draft handle returned by createAttachmentDraft, named at its owner. */
export type AttachmentDraft = ReturnType<typeof createAttachmentDraft>
