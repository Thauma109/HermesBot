import { afterEach, expect, it, vi } from 'vitest'

// Restart simulation: a fresh module registry over the same localStorage
// stub. Text drafts survive (persisted), attachment bytes never do (memory
// only) - the persisted metadata must say what was lost.
function stubStorage(initial = new Map<string, string>()) {
  const values = new Map(initial)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, String(value)) },
    removeItem: (key: string) => { values.delete(key) }
  })
  return values
}

// Dynamic import is the point: resetModules + re-import simulates a process
// restart, which a static import (bound to the first registry) cannot do.
async function fresh() {
  vi.resetModules()
  return import('./composerDrafts')
}

const bot = (sessionId: string | null, key: string | null = null) =>
  ({ id: 'bot1', activeAccountId: 'acc1', activeSessionId: sessionId, hermesSessionKey: key }) as never
// Text persistence is debounced 180ms: enable fake timers BEFORE saving,
// then advance past the debounce (a timer queued on the real clock cannot
// be driven by the fake clock afterwards).
afterEach(() => vi.unstubAllGlobals())

it('restart: text is restored, lost attachments are reported by name/size/type, and clearing drops the metadata', async () => {
  const storage = stubStorage()
  vi.useFakeTimers()
  const first = await fresh()
  const scope = first.composerScope(bot('sess1'))
  first.saveComposerDraft(scope, '草稿正文')
  await first.attachmentDraftFor(scope).add([
    new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    new File(['x'], 'photo.png', { type: 'image/png' })
  ])
  // In-process the live slot exists, so nothing is "lost".
  expect(first.lostAttachmentDraftFor(scope)).toEqual([])
  // Metadata only: no base64 bytes ever reach localStorage.
  expect([...storage.values()].join('\n')).not.toContain('aGVsbG8=')
  vi.advanceTimersByTime(200)
  vi.useRealTimers()

  const second = await fresh()
  expect(second.composerDrafts.get(scope)).toBe('草稿正文')
  expect(second.attachmentDraftFor(scope).snapshot()).toEqual([])
  expect(second.lostAttachmentDraftFor(scope)).toEqual([
    { name: 'notes.txt', size: 5, type: 'text/plain' },
    { name: 'photo.png', size: 1, type: 'image/png' }
  ])
  second.clearLostAttachmentDraft(scope)
  expect(second.lostAttachmentDraftFor(scope)).toEqual([])

  const third = await fresh()
  expect(third.lostAttachmentDraftFor(scope)).toEqual([])
})

it('restart: removing files rewrites the metadata and clear() (send consumption) removes it', async () => {
  stubStorage()
  const first = await fresh()
  const scope = first.composerScope(bot('sess1'))
  const draft = first.attachmentDraftFor(scope)
  await draft.add([
    new File(['a'], 'keep.txt', { type: 'text/plain' }),
    new File(['b'], 'drop.txt', { type: 'text/plain' })
  ])
  draft.remove(draft.snapshot()[1]!.file.id)

  const second = await fresh()
  expect(second.lostAttachmentDraftFor(scope)).toEqual([
    { name: 'keep.txt', size: 1, type: 'text/plain' }
  ])
  // A fresh live attachment replaces the lost metadata; sending (clear)
  // then consumes it entirely, with nothing left after another restart.
  const live = second.attachmentDraftFor(scope)
  await live.add([new File(['c'], 'live.txt', { type: 'text/plain' })])
  live.clear()
  expect(second.lostAttachmentDraftFor(scope)).toEqual([])
  const third = await fresh()
  expect(third.lostAttachmentDraftFor(scope)).toEqual([])
})

it('restart: deleting a session or bot with only persisted metadata still clears it', async () => {
  stubStorage()
  const first = await fresh()
  const scopeA = first.composerScope(bot('sessA'))
  const scopeB = first.composerScope(bot('sessB'))
  await first.attachmentDraftFor(scopeA).add([new File(['a'], 'a.txt')])
  await first.attachmentDraftFor(scopeB).add([new File(['b'], 'b.txt')])

  const second = await fresh()
  second.clearSessionDrafts('acc1', 'sessA')
  expect(second.lostAttachmentDraftFor(scopeA)).toEqual([])
  expect(second.lostAttachmentDraftFor(scopeB)).toHaveLength(1)
  second.clearBotDrafts('bot1')
  expect(second.lostAttachmentDraftFor(scopeB)).toEqual([])
})

it('adopt: moveComposerDraft migrates the persisted metadata with the draft', async () => {
  stubStorage()
  const first = await fresh()
  const temporary = first.composerScope(bot(null, 'temp-key'))
  const assigned = first.composerScope(bot('sess9'))
  await first.attachmentDraftFor(temporary).add([new File(['a'], 'adopted.txt')])
  first.moveComposerDraft(temporary, assigned)
  expect(first.lostAttachmentDraftFor(assigned)).toEqual([]) // live slot moved
  expect(first.lostAttachmentDraftFor(temporary)).toEqual([])

  const second = await fresh()
  expect(second.lostAttachmentDraftFor(assigned)).toEqual([
    { name: 'adopted.txt', size: 1, type: 'text/plain' }
  ])
  expect(second.lostAttachmentDraftFor(temporary)).toEqual([])
  // Metadata-only move (no live slot after a restart) follows the same path.
  const moved = second.composerScope(bot('sess10'))
  second.moveComposerDraft(assigned, moved)
  expect(second.lostAttachmentDraftFor(moved)).toHaveLength(1)
  expect(second.lostAttachmentDraftFor(assigned)).toEqual([])
})

it('restart: persisted metadata keeps at most the latest 64 scopes and ignores malformed entries', async () => {
  const metaKey = 'hermes-composer-attachment-meta-v1'
  const scopes = Array.from({ length: 65 }, (_, i) => JSON.stringify([`bot${i}`, 'acc', 'sess', null]))
  const entries: unknown[] = scopes.map((scope, i) => [scope, [{ name: `f${i}.txt`, size: 1, type: 'text/plain' }]])
  entries.push([JSON.stringify(['bad', 'acc', 'sess', null]), 'not-an-array'])
  entries.push([JSON.stringify(['partial', 'acc', 'sess', null]), [{ name: 'ok.txt', size: 2, type: 'text/plain' }, { nope: true }, null]])
  stubStorage(new Map([[metaKey, JSON.stringify(entries)]]))

  const loaded = await fresh()
  expect(loaded.lostAttachmentDraftFor(scopes[0]!)).toEqual([])
  expect(loaded.lostAttachmentDraftFor(scopes[64]!)).toEqual([
    { name: 'f64.txt', size: 1, type: 'text/plain' }
  ])
  expect(loaded.lostAttachmentDraftFor(JSON.stringify(['partial', 'acc', 'sess', null]))).toEqual([
    { name: 'ok.txt', size: 2, type: 'text/plain' }
  ])
})

const textKey = 'hermes-composer-drafts-v1'
const metaKey = 'hermes-composer-attachment-meta-v1'

function limitedStorage(key: string, limit: number) {
  const disk = stubStorage()
  const write = localStorage.setItem
  const attempts = vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
    if (name === key && value.length > limit) throw new DOMException('full', 'QuotaExceededError')
    write(name, value)
  })
  return { disk, attempts, restore: () => attempts.mockRestore() }
}

it.each(['send', 'delete', 'disconnect'])('a large draft cannot resurrect a different draft after %s', async action => {
  const { restore } = limitedStorage(textKey, 250)
  const first = await fresh()
  const clear = first.composerScope(bot('old'))
  const keep = first.composerScope({ id: 'b2', activeAccountId: 'acc2', activeSessionId: 'other' })
  first.saveComposerDraft(clear, 'remove me')
  first.saveComposerDraft(keep, 'retained')
  first.saveComposerDraft('flush', '')
  first.saveComposerDraft('large', '大'.repeat(500))
  first.saveComposerDraft('small', 'another')
  if (action === 'send') first.saveComposerDraft(clear, '')
  else if (action === 'delete') first.clearSessionDrafts('acc1', 'old')
  else first.clearAccountDrafts('acc1')
  expect(first.composerDrafts.get('large')).toHaveLength(500)
  const second = await fresh()
  expect(second.composerDrafts.has(clear)).toBe(false)
  expect(second.composerDrafts.get(keep)).toBe('retained')
  expect(second.composerDrafts.get('small')).toBe('another')
  restore()
})

it('retries an interrupted save at pagehide without requiring another edit', async () => {
  const events = new EventTarget()
  vi.stubGlobal('window', events)
  vi.stubGlobal('document', new EventTarget())
  const { restore } = limitedStorage(textKey, 10)
  const first = await fresh()
  first.saveComposerDraft('pending', 'keep after restart')
  first.saveComposerDraft('flush', '')
  restore()
  events.dispatchEvent(new Event('pagehide'))
  expect((await fresh()).composerDrafts.get('pending')).toBe('keep after restart')
})

it('does not restore cleared attachment names when another scope exceeds quota', async () => {
  const { restore } = limitedStorage(metaKey, 240)
  const first = await fresh()
  const cleared = first.composerScope(bot('sent'))
  await first.attachmentDraftFor(cleared).add([new File(['a'], 'sent.txt')])
  await first.attachmentDraftFor('other').add([new File(['b'], 'x'.repeat(256))])
  first.attachmentDraftFor(cleared).clear()
  expect(first.attachmentDraftFor('other').snapshot()).toHaveLength(1)
  const second = await fresh()
  expect(second.lostAttachmentDraftFor(cleared)).toEqual([])
  restore()
})

it('preserves a saved revision when its edit cannot fit, and retries only from the current map', async () => {
  const { disk, restore } = limitedStorage(textKey, 128)
  const drafts = await fresh()
  drafts.saveComposerDraft('old', 'previous')
  drafts.saveComposerDraft('flush', '')
  drafts.saveComposerDraft('old', 'a'.repeat(256))
  drafts.saveComposerDraft('new', 'small edit')
  drafts.saveComposerDraft('flush', '')
  expect(drafts.draftSaveFailed('old')).toBe(true)
  expect(drafts.draftSaveFailed('new')).toBe(false)
  expect(JSON.parse(disk.get(textKey)!)).toEqual([['old', 'previous'], ['new', 'small edit']])
  expect(drafts.composerDrafts.get('old')).toHaveLength(256)
  restore()
  drafts.saveComposerDraft('new', '')
  expect(drafts.draftSaveFailed('old')).toBe(false)
  expect([...(await fresh()).composerDrafts]).toEqual([['old', 'a'.repeat(256)]])
})

it('retries clearing the last persisted draft after a transient storage failure', async () => {
  stubStorage()
  const drafts = await fresh()
  drafts.saveComposerDraft('only', 'cleared')
  drafts.saveComposerDraft('flush', '')
  const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('storage unavailable') })
  drafts.clearAllDrafts()
  expect(write).toHaveBeenCalledOnce()
  drafts.retryDraftPersistence()
  expect((await fresh()).composerDrafts.size).toBe(0)
})

it('tracks outstanding attachments one at a time while live replacements are edited and reloaded', async () => {
  stubStorage()
  const first = await fresh()
  const scope = first.composerScope(bot('A'))
  const files = ['a', 'a', 'b'].map(id => new File([id], id + '.txt', { type: 'text/plain' }))
  await first.attachmentDraftFor(scope).add(files)
  const second = await fresh()
  const draft = second.attachmentDraftFor(scope)
  const missing = () => second.lostAttachmentDraftFor(scope).map(file => file.name)
  await draft.add(files.slice(0, 1))
  expect(missing()).toEqual(['a.txt', 'b.txt'])
  await draft.add([new File(['changed'], 'b.txt', { type: 'text/plain' })])
  expect(missing()).toEqual(['a.txt', 'b.txt'])
  const third = await fresh()
  expect(third.lostAttachmentDraftFor(scope).map(file => file.size).sort()).toEqual([1, 1, 1, 7])
  draft.remove(draft.snapshot()[0]!.file.id)
  expect(missing()).toEqual(['a.txt', 'a.txt', 'b.txt'])
  await draft.add(files)
  expect(missing()).toEqual([])
  draft.clear()
  expect((await fresh()).lostAttachmentDraftFor(scope)).toEqual([])
})

it('keeps missing files during session assignment and dismisses only the missing part', async () => {
  stubStorage()
  const first = await fresh()
  const from = first.composerScope(bot('draft_a'))
  const to = first.composerScope(bot('s1'))
  const files = ['a', 'b'].map(id => new File([id], id + '.txt'))
  await first.attachmentDraftFor(from).add(files)
  const second = await fresh()
  const draft = second.attachmentDraftFor(from)
  await draft.add(files.slice(0, 1))
  second.moveComposerDraft(from, to)
  expect(second.lostAttachmentDraftFor(from)).toEqual([])
  expect(second.lostAttachmentDraftFor(to).map(file => file.name)).toEqual(['b.txt'])
  second.clearLostAttachmentDraft(to)
  expect(second.lostAttachmentDraftFor(to)).toEqual([])
  expect(draft.forSend()?.map(file => file.name)).toEqual(['a.txt'])
  expect((await fresh()).lostAttachmentDraftFor(to).map(file => file.name)).toEqual(['a.txt'])
})

it.each([true, false])('keeps reminders at both ends of session assignment (partly replaced: %s)', async replaced => {
  stubStorage()
  const first = await fresh()
  const from = first.composerScope(bot(null, 'pending'))
  const to = first.composerScope(bot('existing'))
  const files = ['a', 'b', 'c'].map(name => new File([name], name + '.txt'))
  await first.attachmentDraftFor(from).add(files.slice(0, 2))
  await first.attachmentDraftFor(to).add(files.slice(2))
  const second = await fresh()
  if (replaced) await second.attachmentDraftFor(from).add(files.slice(0, 1))
  second.moveComposerDraft(from, to)
  expect(second.lostAttachmentDraftFor(from)).toEqual([])
  expect(second.lostAttachmentDraftFor(to).map(item => item.name).sort())
    .toEqual(replaced ? ['b.txt', 'c.txt'] : ['a.txt', 'b.txt', 'c.txt'])
  const third = await fresh()
  expect(third.lostAttachmentDraftFor(from)).toEqual([])
  expect(third.lostAttachmentDraftFor(to).map(item => item.name).sort()).toEqual(['a.txt', 'b.txt', 'c.txt'])
})

it('notifies persistence subscribers when attachment metadata or missing-file state changes', async () => {
  stubStorage()
  const first = await fresh()
  const scopeA = first.composerScope(bot('sessA'))
  const scopeB = first.composerScope(bot('sessB'))
  const scopeC = first.composerScope(bot('sessC'))
  const scopeD = first.composerScope(bot('sessD'))
  const fileA = new File(['a'], 'a.txt', { type: 'text/plain' })
  await first.attachmentDraftFor(scopeA).add([fileA])
  await first.attachmentDraftFor(scopeB).add([new File(['b'], 'b.txt', { type: 'text/plain' })])
  await first.attachmentDraftFor(scopeC).add([new File(['c'], 'c.txt', { type: 'text/plain' })])
  await first.attachmentDraftFor(scopeD).add([new File(['d'], 'd.txt', { type: 'text/plain' })])

  const second = await fresh()
  const onChange = vi.fn()
  const unsubscribe = second.subscribeDraftPersistence(onChange)
  try {
    // External clearSessionDrafts notifies subscribers even when localStorage succeeds.
    second.clearSessionDrafts('acc1', 'sessA')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(second.lostAttachmentDraftFor(scopeA)).toEqual([])

    // External clearBotDrafts clears persisted metadata and notifies subscribers.
    second.clearBotDrafts('bot1')
    expect(onChange).toHaveBeenCalledTimes(2)
    expect(second.lostAttachmentDraftFor(scopeB)).toEqual([])
    expect(second.lostAttachmentDraftFor(scopeC)).toEqual([])
    expect(second.lostAttachmentDraftFor(scopeD)).toEqual([])
  } finally {
    unsubscribe()
  }

  // Re-seed and verify clearAllDrafts, moveComposerDraft, and syncAttachmentMeta notifications.
  await second.attachmentDraftFor(scopeA).add([fileA])
  await second.attachmentDraftFor(scopeB).add([new File(['b'], 'b.txt', { type: 'text/plain' })])
  const third = await fresh()
  const onThirdChange = vi.fn()
  const unsubscribeThird = third.subscribeDraftPersistence(onThirdChange)
  try {
    // Re-adding the exact missing file resolves slot.missing and notifies subscribers.
    await third.attachmentDraftFor(scopeA).add([fileA])
    expect(onThirdChange).toHaveBeenCalled()
    expect(third.lostAttachmentDraftFor(scopeA)).toEqual([])

    const beforeMove = onThirdChange.mock.calls.length
    const scopeMoved = third.composerScope(bot('sessMoved'))
    third.moveComposerDraft(scopeB, scopeMoved)
    expect(onThirdChange.mock.calls.length).toBeGreaterThan(beforeMove)
    expect(third.lostAttachmentDraftFor(scopeB)).toEqual([])
    expect(third.lostAttachmentDraftFor(scopeMoved)).toHaveLength(1)

    const beforeClearAll = onThirdChange.mock.calls.length
    third.clearAllDrafts()
    expect(onThirdChange.mock.calls.length).toBeGreaterThan(beforeClearAll)
    expect(third.lostAttachmentDraftFor(scopeMoved)).toEqual([])
  } finally {
    unsubscribeThird()
  }
})

it('keeps a conflicting provisional draft separate through restart, including its missing-file notice', async () => {
  const disk = stubStorage()
  const first = await fresh()
  const source = first.composerScope(bot(null))
  const target = first.composerScope(bot('main'))
  first.saveComposerDraft(target, 'existing')
  first.saveComposerDraft(source, 'typed before discovery')
  await first.attachmentDraftFor(source).add([new File(['hello'], 'new.txt')])
  expect(first.moveComposerDraft(source, target)).toBe(false)
  first.retryDraftPersistence()
  expect([...disk.values()].join('')).not.toContain('aGVsbG8=')
  const second = await fresh()
  expect(second.composerDrafts.get(target)).toBe('existing')
  expect(second.lostAttachmentDraftFor(target)).toEqual([])
  expect(second.composerDrafts.get(source)).toBe('typed before discovery')
  expect(second.lostAttachmentDraftFor(source).map(item => item.name)).toEqual(['new.txt'])
  second.saveComposerDraft(target, '')
  expect(second.moveComposerDraft(source, target)).toBe(true)
  second.retryDraftPersistence()
  const third = await fresh()
  expect(third.composerDrafts.get(target)).toBe('typed before discovery')
  expect(third.lostAttachmentDraftFor(target).map(item => item.name)).toEqual(['new.txt'])
  expect(third.hasComposerDraft(source)).toBe(false)
})

it('offers abandoned Dashboard drafts after restart and preserves missing-file reminders when restoring', async () => {
  stubStorage()
  const first = await fresh()
  const source = first.composerScope(bot('draft_1'))
  const target = first.composerScope(bot('main'))
  first.saveComposerDraft(source, 'pending text')
  await first.attachmentDraftFor(source).add([new File(['a'], 'pending.txt')])
  first.retryDraftPersistence()
  const second = await fresh()
  expect(second.temporaryDraftScopes(bot('main'))).toEqual([source])
  expect(second.draftPreview(source)).toContain('pending.txt')
  expect(second.moveComposerDraft(source, target)).toBe(true)
  expect(second.temporaryDraftScopes(bot('main'))).toEqual([])
  expect(second.composerDrafts.get(target)).toBe('pending text')
  expect(second.lostAttachmentDraftFor(target).map(item => item.name)).toEqual(['pending.txt'])
  second.retryDraftPersistence()
})
