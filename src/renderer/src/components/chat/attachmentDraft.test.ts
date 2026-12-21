import { decodeAttachmentText } from '../chat/chatImageFiles'
import { speechChunks } from '../chat/useHermesSpeech'
import { HERMES_SPEAK_TEXT_LIMIT } from '@shared/hermesSettings'

import { describe, expect, it, vi } from 'vitest'
import { attachmentDraftFor, composerDrafts, mapDraftOffset, moveComposerDraft, saveComposerDraft } from './composerDrafts'
import { createAttachmentDraft, inferBrowserFileMime } from './attachmentDraft'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { createInlineLinkScanner, MarkdownText } from './MarkdownText'

describe('attachment drafts', () => {
  it('rejects a whole over-count batch without losing already selected files', async () => {
    const draft = createAttachmentDraft(() => undefined)
    const files = Array.from({ length: 10 }, (_, i) => new File(['x'], `f${i}.txt`))
    await draft.add(files.slice(0, 9))
    expect(draft.add(files.slice(8))).toBe('file-limit')
    expect(draft.forSend()?.map(entry => entry.name)).toEqual(files.slice(0, 9).map(file => file.name))
    await draft.add(files.slice(9))
    expect(draft.forSend()).toHaveLength(10)
    expect(draft.add(files.slice(0, 1))).toBe('file-limit')
  })

  it('rejects a batch over the byte budget before reading any file', () => {
    const read = vi.fn()
    const files = Array.from({ length: 2 }, (_, id) => ({
      name: `file-${id}.zip`, type: 'application/zip', size: 51 * 1024 * 1024, arrayBuffer: read
    }) as unknown as File)
    const draft = createAttachmentDraft(() => undefined)
    expect(draft.add(files)).toBe('byte-limit')
    expect(draft.snapshot()).toEqual([])
    expect(read).not.toHaveBeenCalled()
  })

  it('moves unfinished drafts to the assigned session while their attachment is reading', async () => {
    const draft = attachmentDraftFor('temporary')
    const slow = new File(['a'], 'first.txt')
    let finish!: (data: ArrayBuffer) => void
    vi.spyOn(slow, 'arrayBuffer').mockReturnValue(new Promise(resolve => { finish = resolve }))
    saveComposerDraft('temporary', 'follow up')
    const reading = draft.add([slow])
    moveComposerDraft('temporary', 'assigned')
    finish(new Uint8Array([97]).buffer)
    await reading
    expect(attachmentDraftFor('assigned').forSend()).toMatchObject([{ name: 'first.txt' }])
    expect(attachmentDraftFor('temporary').forSend()).toEqual([])
    expect(composerDrafts.get('assigned')).toBe('follow up')
    expect(composerDrafts.has('temporary')).toBe(false)
  })

  it('tracks a dictation cursor when text on either side is edited', () => {
    expect(mapDraftOffset('甲乙', '前甲乙', 1)).toBe(2)
    expect(mapDraftOffset('前甲乙', '前甲乙后', 2)).toBe(2)
    expect(mapDraftOffset('前甲乙后', '后', 2)).toBe(0)
  })

  it('blocks sending immediately and preserves selection order across overlapping reads', async () => {
    const draft = createAttachmentDraft(() => undefined)
    const slow = new File(['a'], 'first.png')
    let finish!: (data: ArrayBuffer) => void
    vi.spyOn(slow, 'arrayBuffer').mockReturnValue(new Promise((resolve) => { finish = resolve }))

    const first = draft.add([slow])
    expect(draft.forSend()).toBeNull()
    await draft.add([new File(['b'], 'second.txt')])
    expect(draft.forSend()).toBeNull()
    finish(new Uint8Array([97]).buffer)
    await first

    expect(draft.forSend()).toMatchObject([
      { name: 'first.png', mimeType: 'image/png', dataBase64: 'YQ==' },
      { name: 'second.txt', dataBase64: 'Yg==' }
    ])
  })

  it('keeps files that read successfully and requires failed files to be removed before sending', async () => {
    const changed = vi.fn()
    const draft = createAttachmentDraft(changed)
    const failed = new File(['a'], 'failed.txt')
    vi.spyOn(failed, 'arrayBuffer').mockRejectedValue(new Error('unreadable'))
    const big = new File(['not really this large'], 'large.png')
    vi.spyOn(big, 'size', 'get').mockReturnValue(26 * 1024 * 1024)
    const empty = new File([], 'empty.txt')

    await draft.add([failed, big, empty, new File(['ok'], 'good.txt')])

    const entries = changed.mock.lastCall![0]
    expect(entries.map((entry: { status: string }) => entry.status)).toEqual([
      'read-failed', 'too-large', 'empty', 'ready'
    ])
    expect(draft.forSend()).toBeNull()
    for (const entry of entries.slice(0, 3)) draft.remove(entry.file.id)
    expect(draft.forSend()).toMatchObject([{ name: 'good.txt', dataBase64: 'b2s=' }])
  })

  it('does not restore a removed or cleared file when its read completes', async () => {
    const changed = vi.fn()
    const draft = createAttachmentDraft(changed)
    const slow = new File(['a'], 'old.txt')
    let finish!: (data: ArrayBuffer) => void
    vi.spyOn(slow, 'arrayBuffer').mockReturnValue(new Promise((resolve) => { finish = resolve }))

    const first = draft.add([slow])
    draft.remove(changed.mock.lastCall![0][0].file.id)
    expect(draft.forSend()).toEqual([])
    draft.clear()
    await draft.add([new File(['b'], 'new.txt')])
    const encode = vi.spyOn(globalThis, 'btoa')
    try {
      finish(new Uint8Array([97]).buffer)
      await first
      expect(encode).not.toHaveBeenCalled()
    } finally {
      encode.mockRestore()
    }

    expect(draft.forSend()).toMatchObject([{ name: 'new.txt' }])
  })

  it('uses a browser data URL read and keeps the base64 payload only', async () => {
    let finish!: () => void
    const file = new File(['audio'], 'sample.wav')
    const arrayBuffer = vi.spyOn(file, 'arrayBuffer')
    class Reader {
      result: string | null = null
      onload?: () => void
      readAsDataURL() {
        finish = () => {
          this.result = 'data:audio/wav;base64,YXVkaW8='
          this.onload?.()
        }
      }
    }
    vi.stubGlobal('FileReader', Reader)
    try {
      const draft = createAttachmentDraft(() => undefined)
      const reading = draft.add([file])
      expect(draft.forSend()).toBeNull()
      finish()
      await reading
      expect(arrayBuffer).not.toHaveBeenCalled()
      expect(draft.forSend()).toMatchObject([{ name: 'sample.wav', mimeType: 'audio/wav', dataBase64: 'YXVkaW8=' }])
    } finally {
      vi.unstubAllGlobals()
      arrayBuffer.mockRestore()
    }
  })

  it('joins multiple encoding chunks without adding padding in the middle', async () => {
    const bytes = Uint8Array.from({ length: 51_200 }, (_, i) => i % 256)
    const draft = createAttachmentDraft(() => undefined)
    await draft.add([new File([bytes], 'chunked.dat')])
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    expect(draft.forSend()?.[0]?.dataBase64).toBe(btoa(binary))
  })

  it('enforces updated 25 MB image, 100 MB file/draft, and 200 MB workspace attachment caps', () => {
    const okImg = { name: 'ok.png', type: 'image/png', size: 25 * 1024 * 1024, arrayBuffer: vi.fn(() => new Promise<ArrayBuffer>(() => {})) } as unknown as File
    const overImg = { name: 'over.png', type: 'image/png', size: 26 * 1024 * 1024, arrayBuffer: vi.fn() } as unknown as File
    const okFile = { name: 'ok.zip', type: 'application/zip', size: 100 * 1024 * 1024, arrayBuffer: vi.fn(() => new Promise<ArrayBuffer>(() => {})) } as unknown as File
    const overFile = { name: 'over.zip', type: 'application/zip', size: 101 * 1024 * 1024, arrayBuffer: vi.fn() } as unknown as File

    const d1 = createAttachmentDraft(() => undefined)
    expect(d1.add([okImg])).not.toBe('byte-limit')
    expect(d1.snapshot()[0]?.status).toBe('reading')

    const d1Over = createAttachmentDraft(() => undefined)
    void d1Over.add([overImg])
    expect(d1Over.snapshot()[0]?.status).toBe('too-large')
    expect(overImg.arrayBuffer).not.toHaveBeenCalled()

    const d2 = createAttachmentDraft(() => undefined)
    expect(d2.add([okFile])).not.toBe('byte-limit')
    expect(d2.snapshot()[0]?.status).toBe('reading')

    const d3 = createAttachmentDraft(() => undefined)
    void d3.add([overFile])
    expect(d3.snapshot()[0]?.status).toBe('too-large')
    expect(overFile.arrayBuffer).not.toHaveBeenCalled()

    // Workspace budget (200 MB) across drafts: 99 MB in slot-a + 99 MB in slot-b passes; +3 MB in slot-c fails
    const ninetyNineMbA = { name: 'a.zip', type: 'application/zip', size: 99 * 1024 * 1024, arrayBuffer: vi.fn(() => new Promise<ArrayBuffer>(() => {})) } as unknown as File
    const ninetyNineMbB = { name: 'b.zip', type: 'application/zip', size: 99 * 1024 * 1024, arrayBuffer: vi.fn(() => new Promise<ArrayBuffer>(() => {})) } as unknown as File
    const sA = attachmentDraftFor('budget-a')
    const sB = attachmentDraftFor('budget-b')
    const sC = attachmentDraftFor('budget-c')
    expect(sA.add([ninetyNineMbA])).not.toBe('byte-limit')
    expect(sB.add([ninetyNineMbB])).not.toBe('byte-limit')
    const threeMb = { name: 'extra.bin', type: 'application/octet-stream', size: 3 * 1024 * 1024, arrayBuffer: vi.fn() } as unknown as File
    expect(sC.add([threeMb])).toBe('byte-limit')
    expect(threeMb.arrayBuffer).not.toHaveBeenCalled()
    sA.clear()
    sB.clear()
    sC.clear()
  })

  it('replaces scope entries cleanly without leaking in-flight reads from the previous scope', async () => {
    const changed = vi.fn()
    const draft = createAttachmentDraft(changed)
    const slow = new File(['a'], 'scope-a.txt')
    let finish!: (data: ArrayBuffer) => void
    vi.spyOn(slow, 'arrayBuffer').mockReturnValue(new Promise((resolve) => { finish = resolve }))

    const pending = draft.add([slow])
    const savedScopeB = [{ file: { id: 'b1', name: 'scope-b.txt', size: 1, mimeType: 'text/plain', dataBase64: 'Yg==' }, status: 'ready' as const }]
    draft.replace(savedScopeB)
    finish(new Uint8Array([97]).buffer)
    await pending

    expect(draft.forSend()).toEqual([savedScopeB[0].file])
  })
})

describe('Markdown inline parsing', () => {
  it('scans 64,000 unmatched opening brackets in linear time', () => {
    const unmatched = '['.repeat(64_000)
    const markdown = (text: string) => renderToStaticMarkup(createElement(MarkdownText, { text }))
    markdown('**bold** [link](https://example.test)')
    const start = performance.now()
    const link = createInlineLinkScanner(unmatched)(0)
    const markup = markdown(unmatched)
    const elapsed = performance.now() - start
    expect(link).toBeNull()
    expect(elapsed).toBeLessThan(250)
    expect(markup).toContain(unmatched)
  })

  it('preserves link and image rendering alongside code, emphasis, tables, lists and quotes', () => {
    const text = [
      '`[literal](https://literal.test)` and **[link](https://example.test)** and *italic* ~~strike~~',
      '`[` [outside](https://outside.test)',
      '',
      '![image](https://example.test/a.png) ![](https://example.test/b.png) []() [unfinished',
      'drop [[hatch_widget:hidden]] keep [[hatch_widget:unfinished',
      '',
      '| Heading |',
      '| --- |',
      '| table value |',
      '',
      '> quoted',
      '',
      '- listed',
      '',
      '```ts',
      'const val = 1',
      '```'
    ].join('\n')
    const markup = renderToStaticMarkup(createElement(MarkdownText, { text }))
    expect(markup).toContain('[literal](https://literal.test)')
    expect(markup).not.toContain('href="https://literal.test"')
    expect(markup).toContain('href="https://example.test"')
    expect(markup).toContain('href="https://outside.test"')
    expect(markup).toContain('>outside</a>')
    expect(markup).toContain('<strong')
    expect(markup).toContain('<em')
    expect(markup).toContain('<del')
    expect(markup).toContain('alt="image"')
    expect(markup).toContain('alt=""')
    expect(markup).toContain('[]() [unfinished')
    expect(markup).toContain('drop  keep [[hatch_widget:unfinished')
    expect(markup).toContain('<table')
    expect(markup).toContain('<blockquote')
    expect(markup).toContain('<ul')
    expect(markup).toContain('<code>const val = 1</code>')
  })
})

it('retries a failed read in place without losing its order or adding the file twice', async () => {
  const draft = createAttachmentDraft(() => undefined)
  const file = new File(['retry'], '课程.MD')
  vi.spyOn(file, 'arrayBuffer').mockRejectedValueOnce(Error('busy'))
  await draft.add([file, new File(['last'], 'last.aac')])
  const id = draft.snapshot()[0].file.id
  await Promise.all([draft.retry(id), draft.retry(id)])
  expect(draft.forSend()?.map(f => [f.id === id, f.mimeType, f.dataBase64])).toEqual([
    [true, 'text/markdown', 'cmV0cnk='], [false, 'audio/aac', 'bGFzdA==']
  ])
})

it('bounds concurrent reads even across batches and skips removed waiting files', async () => {
  const draft = createAttachmentDraft(() => undefined)
  const unblock: (() => void)[] = []
  const files = Array.from({ length: 5 }, (_, index) => new File(['x'], index + '.txt'))
  for (const file of files) vi.spyOn(file, 'arrayBuffer').mockImplementation(() =>
    new Promise(resolve => unblock.push(() => resolve(new Uint8Array([120]).buffer))))
  const first = draft.add(files.slice(0, 3))
  const next = draft.add(files.slice(3))
  expect(unblock).toHaveLength(3)
  draft.remove(draft.snapshot()[3].file.id)
  unblock.forEach(finish => finish())
  await first
  await vi.waitFor(() => expect(unblock).toHaveLength(4))
  unblock[3]()
  await next
  expect(files[3].arrayBuffer).not.toHaveBeenCalled()
  expect(draft.forSend()?.map(f => f.name)).toEqual(['0.txt', '1.txt', '2.txt', '4.txt'])
})

it('decodes BOM and declared text encodings and falls back for unknown labels', () => {
  expect(decodeAttachmentText(' ' + btoa(String.fromCharCode(0xfe, 0xff, 0x4e, 0x2d)))).toBe('中')
  expect(decodeAttachmentText(btoa(String.fromCharCode(0xd6, 0xd0)), 'text/plain; charset=gbk')).toBe('中')
  expect(decodeAttachmentText('T0s=', 'text/plain; charset=unknown')).toBe('OK')
})

it('starts a new speech request at a Chinese sentence boundary without losing text', () => {
  const first = '文'.repeat(HERMES_SPEAK_TEXT_LIMIT - 80) + '。'
  const text = first + '继续'.repeat(125)
  const chunks = [...speechChunks(text)]
  expect(chunks[0]).toBe(first)
  expect(chunks.join('')).toBe(text)
})

it('aborts an active browser read when its attachment is removed', async () => {
  let aborted = 0
  class Reader {
    onabort?: () => void
    readAsDataURL() {}
    abort() { aborted++; this.onabort?.() }
  }
  vi.stubGlobal('FileReader', Reader)
  try {
    const draft = createAttachmentDraft(() => undefined)
    const reading = draft.add([new File(['payload'], 'video.mp4')])
    draft.remove(draft.snapshot()[0].file.id)
    await reading
    expect(aborted).toBe(1)
    expect(draft.forSend()).toEqual([])
  } finally { vi.unstubAllGlobals() }
})

it('infers browser MIME types for notebooks, web, data, office, code, and vector/raster image files', () => {
  const cases: Array<[string, string, string]> = [
    ['analysis.ipynb', '', 'application/x-ipynb+json'],
    ['index.html', '', 'text/html'],
    ['page.htm', '', 'text/html'],
    ['table.csv', '', 'text/csv'],
    ['table.tsv', '', 'text/tab-separated-values'],
    ['script.py', '', 'text/plain'],
    ['app.ts', '', 'text/plain'],
    ['view.tsx', '', 'text/plain'],
    ['bundle.js', '', 'text/javascript'],
    ['run.sh', '', 'text/plain'],
    ['config.yaml', '', 'application/yaml'],
    ['config.yml', '', 'application/yaml'],
    ['data.json', '', 'application/json'],
    ['doc.docx', 'application/octet-stream', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['sheet.xlsx', 'application/octet-stream', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['slides.pptx', '', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['icon.svg', '', 'image/svg+xml'],
    ['photo.avif', '', 'image/avif'],
    ['bitmap.bmp', '', 'image/bmp'],
    ['explicit.bin', 'application/x-custom', 'application/x-custom']
  ]
  for (const [name, type, expected] of cases) {
    expect(inferBrowserFileMime(new File(['x'], name, { type }))).toBe(expected)
  }
})
