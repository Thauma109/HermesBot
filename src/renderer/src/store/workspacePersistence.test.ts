import { afterEach, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@/types'
import { PERSISTED_MESSAGES_PER_BOT } from './delivery'
import { createWorkspacePersistence } from './workspacePersistence'
import { createAuxPersistStorage } from './safeAuxStorage'

const name = 'fixture-workspace'
const message = (id: string, text: string): ChatMessage => ({
  id, text, botId: id, accountId: 'account', role: 'bot', createdAt: 1
})
const snapshot = (messages: Record<string, ChatMessage[]>) => ({ version: 0, state: { messages, inactiveFailedMessages: {} } })

afterEach(() => vi.unstubAllGlobals())

it('migrates an inline workspace and writes only the changed history on the next save', () => {
  const initial = snapshot({ a: [message('a', 'A')], b: [message('b', 'B')] })
  const values = new Map([[name, JSON.stringify(initial)]])
  const writes = vi.fn((key: string, value: string) => { values.set(key, value) })
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key),
    setItem: writes,
    removeItem: (key: string) => values.delete(key)
  })
  const onError = vi.fn()
  const storage = createWorkspacePersistence(onError)
  expect(storage.getItem(name)).toEqual(initial)
  storage.setItem(name, initial)
  storage.flush()
  writes.mockClear()

  const changed = snapshot({ a: [message('a', 'Updated')], b: initial.state.messages.b! })
  storage.setItem(name, changed)
  storage.flush()
  expect(writes.mock.calls.map(([key]) => key)).toEqual([`${name}:history:a:b`, name])
  expect(createWorkspacePersistence(onError).getItem(name)).toEqual(changed)
  expect(values.has(`${name}:history:a:a`)).toBe(false)
  expect(onError).not.toHaveBeenCalled()
})

it('keeps the previous histories if the manifest cannot be committed', () => {
  const initial = snapshot({ a: [message('a', 'Before')] })
  const values = new Map<string, string>()
  let fail = false
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key),
    setItem: (key: string, value: string) => {
      if (fail && key === name) throw Error('fixture write failure')
      values.set(key, value)
    },
    removeItem: (key: string) => values.delete(key)
  })
  const onError = vi.fn()
  const storage = createWorkspacePersistence(onError)
  storage.setItem(name, initial)
  storage.flush()
  fail = true
  storage.setItem(name, snapshot({ a: [message('a', 'After')] }))
  storage.flush()
  expect(onError).toHaveBeenCalledOnce()
  expect(createWorkspacePersistence(onError).getItem(name)).toEqual(initial)
  expect(values.has(`${name}:history:a:b`)).toBe(false)
})

function useLimitedStorage(maxTotalChars: number) {
  const values = new Map<string, string>()
  const totalChars = () => [...values.entries()].reduce((sum, [k, v]) => sum + k.length + v.length, 0)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      const prev = values.get(key)
      const prevLen = prev ? key.length + prev.length : 0
      if (totalChars() - prevLen + key.length + value.length > maxTotalChars) {
        throw new DOMException('QuotaExceededError', 'QuotaExceededError')
      }
      values.set(key, value)
    },
    removeItem: (key: string) => values.delete(key)
  })
  return values
}

const recentHistory = () => Array.from({ length: PERSISTED_MESSAGES_PER_BOT }, (_, i) =>
  ({ ...message(String(i), 'reply'), botId: 'bot', createdAt: i + 2 }))

it('persists edits and removals of queued prompts even when the entire recent tail is unchanged', () => {
  useLimitedStorage(1_000_000)
  const onError = vi.fn()
  const storage = createWorkspacePersistence(onError)
  const recent = recentHistory()
  const queued: ChatMessage = { ...message('q', 'original'), botId: 'bot', role: 'user', delivery: 'queued' }
  const save = (rows: ChatMessage[]) => {
    storage.setItem(name, snapshot({ bot: [...rows, ...recent] }))
    storage.flush()
    return createWorkspacePersistence(onError).getItem(name)?.state.messages.bot
  }
  expect(save([queued])?.[0]).toEqual(queued)
  const edited = { ...queued, text: 'edited' }
  expect(save([edited])?.[0]).toEqual(edited)
  expect(save([])).toEqual(recent)
  expect(onError).not.toHaveBeenCalled()
})

it('keeps the only copy of an older failed send when quota compaction drops recent history', () => {
  useLimitedStorage(1500)
  const onError = vi.fn()
  const storage = createWorkspacePersistence(onError)
  const failed: ChatMessage = { ...message('failed', 'prompt'.repeat(90)), botId: 'bot', role: 'user', delivery: 'failed' }
  storage.setItem(name, snapshot({ bot: [failed, ...recentHistory()] }))
  storage.flush()
  const rows = createWorkspacePersistence(onError).getItem(name)?.state.messages.bot
  expect(rows?.[0]).toEqual(failed)
  expect(onError).not.toHaveBeenCalled()
})

it('commits a single changed history in its existing slot when staging exceeds quota', () => {
  const values = useLimitedStorage(1600)
  const onError = vi.fn()
  const storage = createWorkspacePersistence(onError)
  const first = snapshot({ a: Array.from({ length: 8 }, (_, i) => message(`m${i}`, 'hello world ' + i)) })
  storage.setItem(name, first)
  storage.flush()
  expect(values.has(`${name}:history:a:a`)).toBe(true)

  const second = snapshot({ a: Array.from({ length: 10 }, (_, i) => message(`n${i}`, 'new message ' + i)) })
  storage.setItem(name, second)
  storage.flush()

  expect(onError).not.toHaveBeenCalled()
  expect(values.has(`${name}:history:a:a`)).toBe(true)
  const restored = createWorkspacePersistence(onError).getItem(name)
  expect(restored?.state.messages.a?.length).toBe(10)
})

it('restores the committed workspace after all quota fallbacks fail', () => {
  const values = new Map<string, string>()
  let full = false
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key),
    setItem: (key: string, value: string) => {
      if (full) throw new DOMException('QuotaExceededError', 'QuotaExceededError')
      values.set(key, value)
    },
    removeItem: (key: string) => values.delete(key)
  })
  const onError = vi.fn()
  const storage = createWorkspacePersistence(onError)
  const original = snapshot({ a: [message('a', 'Only existing copy')] })
  storage.setItem(name, original)
  storage.flush()
  full = true
  storage.setItem(name, { ...original, version: 1 })
  storage.flush()
  expect(onError).toHaveBeenCalledOnce()
  expect(createWorkspacePersistence(onError).getItem(name)).toEqual(original)
})


it('preserves exact failed sends and metadata as the workspace fills, restarts, and shrinks', () => {
  useLimitedStorage(1600)
  const onError = vi.fn()
  const row: ChatMessage = {
    id: 'u', botId: 'b', accountId: 'a', role: 'user', text: 'local-draft-'.repeat(55), delivery: 'failed', createdAt: 1
  }
  const initial = { version: 1, state: { bots: ['b'], messages: { bot: [row] }, inactiveFailedMessages: {} } }
  const storage = createWorkspacePersistence<typeof initial.state>(onError)
  storage.setItem(name, initial)
  storage.flush()

  const update = { ...initial, state: { ...initial.state, bots: ['b', 'other'.repeat(60)],
    messages: { bot: [{ ...row, text: row.text + '!' }] } } }
  storage.setItem(name, update)
  storage.flush()
  const reopened = createWorkspacePersistence<typeof initial.state>(onError)
  expect(reopened.getItem(name)).toEqual(update)
  expect(onError).not.toHaveBeenCalled()

  // Truncating the only copy would fit; saving this larger intact text cannot.
  const oversized = { ...update, state: { ...update.state, messages: { bot: [{ ...row, text: 'x'.repeat(2000) }] } } }
  reopened.setItem(name, oversized)
  reopened.flush()
  expect(onError).toHaveBeenCalledOnce()
  expect(createWorkspacePersistence(onError).getItem(name)).toEqual(update)

  reopened.setItem(name, { ...initial, state: { ...initial.state, messages: { bot: [] } } })
  reopened.flush()
  expect(createWorkspacePersistence(onError).getItem(name)?.state.messages.bot).toEqual([])
})

it('migrates legacy bothub-workspace-v1 and bothub-prefs-v1 keys seamlessly to hermes-bot keys', async () => {
  const legacyWs = 'bothub-workspace-v1'
  const newWs = 'hermes-bot-workspace-v1'
  const msg = message('m1', 'legacy history')
  const values = new Map<string, string>([
    [`${legacyWs}:history:b1:a`, JSON.stringify([msg])],
    [legacyWs, JSON.stringify({
      version: 0,
      state: { messages: {}, inactiveFailedMessages: {}, bots: [{ id: 'b1' }] },
      history: { b1: `${legacyWs}:history:b1:a` }
    })],
    ['bothub-prefs-v1', JSON.stringify({ version: 0, state: { theme: 'dark', hermesTimelineColor: 'bot' } })]
  ])
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => values.delete(key)
  })

  const onError = vi.fn()
  const wsStorage = createWorkspacePersistence<{ bots?: Array<{ id: string }>; messages: Record<string, ChatMessage[]>; inactiveFailedMessages: Record<string, ChatMessage[]> }>(
    onError,
    [legacyWs]
  )
  const restored = wsStorage.getItem(newWs)
  expect(restored?.state.messages.b1).toEqual([msg])
  expect(restored?.state.bots).toEqual([{ id: 'b1' }])

  wsStorage.setItem(newWs, restored!)
  wsStorage.flush()
  expect(values.has(newWs)).toBe(true)
  expect(values.has(`${newWs}:history:b1:a`)).toBe(true)
  expect(values.has(legacyWs)).toBe(false)
  expect(values.has(`${legacyWs}:history:b1:a`)).toBe(false)

  const aux = createAuxPersistStorage<{ theme: string; hermesTimelineColor?: string }>({
    debounceMs: 0,
    legacyNames: ['bothub-prefs-v1']
  })
  const restoredPrefs = await aux.getItem('hermes-bot-prefs-v1')
  expect(restoredPrefs?.state).toEqual({ theme: 'dark', hermesTimelineColor: 'bot' })
  expect(values.has('hermes-bot-prefs-v1')).toBe(true)
  expect(values.has('bothub-prefs-v1')).toBe(false)
  expect(onError).not.toHaveBeenCalled()
})

it('validates manifest shape and signals read errors cleanly without locking empty storage', () => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => values.delete(key)
  })
  const onError = vi.fn()
  const onReadError = vi.fn()
  const throwingStorage = createWorkspacePersistence(onError, [], { onReadError, throwOnReadError: true })
  const silentStorage = createWorkspacePersistence(onError, [])

  // Empty storage returns null cleanly
  expect(throwingStorage.getItem(name)).toBeNull()
  expect(onError).not.toHaveBeenCalled()
  expect(onReadError).not.toHaveBeenCalled()

  // Invalid shape { state: null } triggers read error
  values.set(name, JSON.stringify({ version: 0, state: null }))
  expect(silentStorage.getItem(name)).toBeNull()
  expect(() => throwingStorage.getItem(name)).toThrow('Invalid persisted workspace manifest')
  expect(onReadError).toHaveBeenCalledTimes(1)

  // Corrupted JSON triggers read error
  values.set(name, '{broken')
  expect(() => throwingStorage.getItem(name)).toThrow()
  expect(onReadError).toHaveBeenCalledTimes(2)
})
