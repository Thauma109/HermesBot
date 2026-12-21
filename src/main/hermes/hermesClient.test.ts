import { createServer } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import {
  buildHermesUserContent,
  extractInlineDataUrlImages,
  mapApprovalDecisionToHermesChoice,
  mapHermesChoicesToDecisions,
  mapHermesTranscriptMessages,
  mapSessionRow,
  probeHermesServer,
  SseParser,
  streamNativeSessionTurn,
  streamOpenAICompatTurn
} from './hermesClient'
import { MAX_DASHBOARD_FILE_BYTES, normalizeDashboardContentType } from './hermesDashboard'
import { extractToolHistoryRows } from './hermesDashboardSessionData'
import { normalizeWorkspacePath } from './hermesDashboardWorkspace'
import { hermesHandleFromUrl, normalizeHermesBaseUrl, parseDotEnvText } from './hermesStore'

describe('hermesStore helpers', () => {
  it('normalizes Hermes API server URLs and preserves profile prefixes', () => {
    expect(normalizeHermesBaseUrl('gateway.example:8642/p/work/v1')).toBe('https://gateway.example:8642/p/work')
    expect(normalizeHermesBaseUrl('[::1]:8642')).toBe('http://[::1]:8642')
    expect(normalizeHermesBaseUrl('127.0.0.1:8642')).toBe('http://127.0.0.1:8642')
    expect(normalizeHermesBaseUrl('http://127.0.0.1:8642/')).toBe('http://127.0.0.1:8642')
    expect(normalizeHermesBaseUrl('http://127.0.0.1:8642/v1')).toBe('http://127.0.0.1:8642')
    expect(normalizeHermesBaseUrl('http://127.0.0.1:8642/v1/chat/completions')).toBe('http://127.0.0.1:8642')
    expect(normalizeHermesBaseUrl('https://hermes.example.com/p/work/')).toBe('https://hermes.example.com/p/work')
    expect(normalizeHermesBaseUrl('https://hermes.example.com/p/work/v1')).toBe('https://hermes.example.com/p/work')
  })

  it('rejects empty or non-http(s) URLs', () => {
    expect(() => normalizeHermesBaseUrl('')).toThrow()
    expect(() => normalizeHermesBaseUrl('file:///etc/passwd')).toThrow()
    expect(() => normalizeHermesBaseUrl('ftp://127.0.0.1:21')).toThrow()
  })

  it('rejects remote HTTP and ambiguous loopback spellings', () => {
    for (const url of ['http://gateway.example:8642', 'http://192.168.1.10:8642', 'http://localhost', 'http://127.1', 'http://2130706433']) {
      expect(() => normalizeHermesBaseUrl(url)).toThrow('HTTPS')
    }
    expect(() => normalizeHermesBaseUrl('https://user:password@gateway.example')).toThrow('API Key')
  })

  it('formats compact handles from URL + model', () => {
    expect(hermesHandleFromUrl('http://127.0.0.1:8642', 'hermes-agent')).toBe('127.0.0.1:8642')
    expect(hermesHandleFromUrl('https://box.dev/p/dev', 'nous-coder')).toBe('nous-coder @ box.dev/p/dev')
  })

  it('parses ~/.hermes/.env safely without shell execution', () => {
    const parsed = parseDotEnvText(`
      # comment
      API_SERVER_HOST=0.0.0.0
      export API_SERVER_PORT="9000"
      API_SERVER_KEY='secret-token-123'
      PLAIN=hello # inline comment
    `)
    expect(parsed).toEqual({
      API_SERVER_HOST: '0.0.0.0',
      API_SERVER_PORT: '9000',
      API_SERVER_KEY: 'secret-token-123',
      PLAIN: 'hello'
    })
  })
})

describe('hermesClient protocol helpers', () => {
  it.each([streamNativeSessionTurn, streamOpenAICompatTurn])(
    'reports an accepted turn only after a successful gateway response (%s)',
    async (stream) => {
      const onAccepted = vi.fn()
      const args = {
        accountId: 'fixture', baseUrl: 'http://127.0.0.1:8642', userContent: 'Hello',
        sessionId: 'session', sessionKey: 'fixture', controller: new AbortController(),
        callbacks: { onAccepted, onDelta: vi.fn() }
      }
      await expect(stream({ ...args, fetchImpl: async () => new Response('Rejected', { status: 401 }) }))
        .rejects.toMatchObject({ status: 401 })
      expect(onAccepted).not.toHaveBeenCalled()

      await stream({
        ...args,
        fetchImpl: async () => new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
      })
      expect(onAccepted).toHaveBeenCalledTimes(1)
      expect(onAccepted.mock.invocationCallOrder[0]).toBeLessThan(args.callbacks.onDelta.mock.invocationCallOrder[0]!)
    }
  )

  it('builds plain text, decodes readable text attachments, marks binary files, and keeps image_url parts', () => {
    expect(buildHermesUserContent('  hello  ')).toBe('  hello  ')
    expect(buildHermesUserContent('    first()\n    second()\n')).toBe('    first()\n    second()\n')
    expect(buildHermesUserContent('  \n')).toBe('')
    const original = '    first()\n    second()\n'
    expect(mapHermesTranscriptMessages([{ id: 1, role: 'user', content: original }])).toMatchObject([{ text: original }])
    const multimodal = buildHermesUserContent('inspect this', [
      { name: 'shot.png', mimeType: 'image/png', dataBase64: 'iVBORw0=' },
      { name: 'notes.txt', mimeType: 'text/plain', dataBase64: 'aGk=' }
    ])
    expect(Array.isArray(multimodal)).toBe(true)
    expect(multimodal).toEqual([
      { type: 'text', text: 'inspect this\n\n[Attached file: notes.txt (text/plain)]\nhi' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0=' } }
    ])

    const largeText = 'A'.repeat(70 * 1024)
    const binaryPdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0x02]).toString('base64')
    const mixedTextOnly = buildHermesUserContent('check files', [
      { name: 'big.md', mimeType: 'text/markdown', dataBase64: Buffer.from(largeText, 'utf8').toString('base64') },
      { name: 'spec.pdf', mimeType: 'application/pdf', dataBase64: binaryPdf }
    ])
    expect(typeof mixedTextOnly).toBe('string')
    const strOut = mixedTextOnly as string
    expect(strOut).toContain('[Attached file: big.md (text/markdown)]')
    expect(strOut).toContain('... [truncated at 64 KB')
    expect(strOut).toContain('[Attached binary file: spec.pdf (application/pdf, 7 B) — binary attachment cannot be inlined in API-Key mode]')
  })

  it('restores historical uploaded pictures and keeps the user caption', () => {
    const path = '/profiles/study/images/upload_123.png'
    const second = '/profiles/study/images/figure one.jpg'
    const user = (content: string) => ({ id: 1, role: 'user', timestamp: 1_780_000_000, content })
    expect(mapHermesTranscriptMessages([user(`[User attached image: upload_123.png]\n@image:${path}\n[screenshot]`)], true))
      .toMatchObject([{ text: '', media: [{ kind: 'image', name: 'upload_123.png', path }] }])
    expect(mapHermesTranscriptMessages([user(`Compare the charts\n\n@image:${path}\n@image:"${second}"`)], true))
      .toMatchObject([{ text: 'Compare the charts', media: [{ path }, { path: second }] }])
    expect(mapHermesTranscriptMessages([user(`Compare the charts\n\n[User attached image: upload_123.png]\n  [Image attached at: ${path}]\n\n[screenshot]`)], true))
      .toMatchObject([{ text: 'Compare the charts', media: [{ path }] }])
    const surface = '[System: This conversation is now being answered on a different interface: desktop — any earlier interface guidance in this conversation is superseded — follow the guidance below for formatting, file delivery and any interface-specific capability.]'
    expect(mapHermesTranscriptMessages([user(`Compare the charts\n[Image attached at: ${path}]\n[Image attached at: ${second}]\n[screenshot detail=high]\n[screenshot]\n${surface}\nDesktop guidance.`)], true))
      .toMatchObject([{ text: 'Compare the charts', media: [{ path }, { path: second }] }])
    const literal = 'Unusable path\n@image:/images/../example.png\n[screenshot]'
    expect(mapHermesTranscriptMessages([user(literal)], true)).toMatchObject([{ text: literal }])
  })

  it('renders stored attachments as file cards and preserves unrelated path text', () => {
    const path = '/root/.hermes/profiles/test/attachments/聊天 上传.zip'
    const fileNote = `查看附件 @file:${path}\n\n--- Attached Context ---\n📎 @file:${path} (application/zip, 12.0 MB) — binary file.`
    const user = (content: string) => ({ id: 1, role: 'user', content })
    expect(mapHermesTranscriptMessages([user(fileNote)], true)).toMatchObject([
      { text: '查看附件', media: [{ kind: 'file', path, name: '聊天 上传.zip', mimeType: 'application/zip' }] }
    ])
    expect(mapHermesTranscriptMessages([user('只看文本\n\n@file:uploads/notes.md')], true))
      .toMatchObject([{ text: '只看文本', media: [{ kind: 'file', path: 'uploads/notes.md' }] }])
    const literal = '只是讨论这个路径\n@file:/tmp/example.txt'
    expect(mapHermesTranscriptMessages([user(literal)], true)).toMatchObject([{ text: literal }])
    expect(mapHermesTranscriptMessages([user('文字\n@file:uploads/../private.txt')], true))
      .toMatchObject([{ text: '文字\n@file:uploads/../private.txt' }])
  })

  it.each([
    ['@file:uploads/a.pdf 请帮我翻译成中文', '请帮我翻译成中文'],
    ['参考 @file:uploads/a.pdf，翻译这一段。', '参考，翻译这一段。'],
    ['参考 @file:uploads/a.pdf, translate it.', '参考, translate it.'],
    ['请帮我翻译成中文 @file:uploads/a.pdf', '请帮我翻译成中文']
  ])('keeps a caption with one attachment for %s', (caption, expected) => {
    for (const context of ['', '\n--- Attached Context ---\n📎 @file:uploads/a.pdf (application/pdf, 2 MB)']) {
      const [message] = mapHermesTranscriptMessages([{ role: 'user', id: 1, content: caption + context }], true)
      expect(message?.text).toBe(expected)
      expect(message?.media).toMatchObject([{ path: 'uploads/a.pdf', ...(context ? { sizeLabel: '2 MB' } : {}) }])
    }
  })

  it('preserves literal code and still extracts genuine attachments from the same message', () => {
    const code = ['请解释以下示例：', '````text', '@file:uploads/a.pdf', '```', 'MEDIA: uploads/a.pdf',
      '--- Attached Context ---', '📎 @file:uploads/a.pdf', '````', '~~~text', '[Document: uploads/b.pdf]', '~~~'].join('\n')
    for (const suffix of ['', '\n@file:uploads/real.pdf']) {
      const [message] = mapHermesTranscriptMessages([{ role: 'user', id: 1, content: code + suffix }], true)
      expect(message?.text).toBe(code)
      expect(message?.media?.map(part => part.path) ?? []).toEqual(suffix ? ['uploads/real.pdf'] : [])
    }
  })

  it('restores quoted Dashboard file and photo references across stored and projected history', () => {
    const path = '/root/.hermes/profiles/test/attachments/用所选项目新建的文件夹 2-3.zip'
    const ref = '@file:`' + path + '`'
    const content = ref + '\n\n--- Attached Context ---\n\n📎 ' + ref + ' (application/zip, 3.8 MB) — binary file.'
    const row = { role: 'user', id: 1, content }
    const media = [{ kind: 'file', path, sizeLabel: '3.8 MB', name: '用所选项目新建的文件夹 2-3.zip' }]
    expect(mapHermesTranscriptMessages([row], true)).toMatchObject([{ text: '', media }])
    expect(mapHermesTranscriptMessages([{ ...row, display_content: '查看这份' }], true))
      .toMatchObject([{ text: '查看这份', media }])
    const photo = '/root/.hermes/profiles/test/images/题目 照片.png'
    expect(mapHermesTranscriptMessages([{ ...row, content: [{ type: 'text', text: '见图' },
      { type: 'image_url', image_url: { url: photo } }] }], true))
      .toMatchObject([{ text: '见图', media: [{ kind: 'image', path: photo, name: '题目 照片.png' }] }])
    expect(mapHermesTranscriptMessages([{ ...row, content: '请看\n' + content + '\n@image:`' + photo + '`\n[screenshot]' }], true))
      .toMatchObject([{ text: '请看', media: [...media, { kind: 'image', path: photo }] }])
  })

  it('maps Hermes Bot approval decisions to Hermes run approval choices', () => {
    expect(mapApprovalDecisionToHermesChoice('allow_once')).toBe('once')
    expect(mapApprovalDecisionToHermesChoice('allow_session')).toBe('session')
    expect(mapApprovalDecisionToHermesChoice('allow_always')).toBe('always')
    expect(mapApprovalDecisionToHermesChoice('deny')).toBe('deny')
    expect(mapApprovalDecisionToHermesChoice('deny_always')).toBe('deny')
    expect(mapHermesChoicesToDecisions(['once', 'session', 'deny'])).toEqual([
      'allow_once',
      'allow_session',
      'deny'
    ])
  })

  it('extracts inline data:image URLs and strictly validates <video>/<audio> sources', () => {
    const res = extractInlineDataUrlImages('Here is the chart:\n\n![chart](data:image/png;base64,AAAA==)\n\nDone.')
    expect(res.text).toBe('Here is the chart:\n\nDone.')
    expect(res.media).toEqual([
      {
        kind: 'image',
        path: 'data:image/png;base64,AAAA==',
        name: 'chart',
        mimeType: 'image/png'
      }
    ])

    const av = extractInlineDataUrlImages([
      '<video src="data:video/mp4;base64,AAAA=="></video>',
      '<audio src="https://cdn.example.com/voice.mp3"></audio>',
      '<video src="/etc/passwd"></video>',
      '<audio src="http://insecure.example.com/a.mp3"></audio>',
      '<video src="file:///etc/passwd"></video>',
      '<audio src="javascript:alert(1)"></audio>'
    ].join('\n'))
    expect(av.media).toEqual([
      { kind: 'file', path: 'data:video/mp4;base64,AAAA==', name: 'hermes-video-1.mp4', mimeType: 'video/mp4' },
      { kind: 'file', path: 'https://cdn.example.com/voice.mp3', name: 'voice.mp3', mimeType: 'audio/mpeg' }
    ])
    expect(av.text).toContain('<video src="/etc/passwd"></video>')
    expect(av.text).toContain('http://insecure.example.com/a.mp3')
    expect(av.text).toContain('file:///etc/passwd')
    expect(av.text).toContain('javascript:alert(1)')
  })

  it('restores cross-platform attachments and structured media in both API-Key and Dashboard modes while rejecting unsafe paths', () => {
    const tgPdf = '/root/.hermes/telegram/report.pdf'
    const docCache = '/root/.hermes/document_cache/slides.pptx'
    const audioData = Buffer.from('audio-bytes').toString('base64')
    const rows = [
      {
        id: 101,
        role: 'user',
        display_content: '请看这份文件',
        content: [
          { type: 'text', text: '请看这份文件' },
          { type: 'document', path: tgPdf, name: 'report.pdf', mime_type: 'application/pdf', size: 2048 },
          { type: 'input_audio', input_audio: { data: audioData, format: 'mp3' }, filename: 'voice.mp3' },
          { type: 'file', file_id: 'tg_file_99', filename: 'remote.docx', mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
          { type: 'file', path: '/etc/passwd', name: 'passwd' },
          { type: 'video', url: 'http://evil.example/v.mp4' }
        ],
        attachments: [
          { path: tgPdf, name: 'report.pdf', mime_type: 'application/pdf', size: 2048 },
          { url: 'https://files.example.com/notes.csv', name: 'notes.csv', mime_type: 'text/csv' },
          { data_url: 'data:text/html;base64,PHNjcmlwdD4=' }
        ]
      },
      {
        id: 102,
        role: 'assistant',
        content: '',
        display_metadata: JSON.stringify({
          media: [
            { path: docCache, name: 'slides.pptx', size: 4096 },
            { url: 'file:///etc/shadow' }
          ]
        })
      },
      {
        id: 103,
        role: 'user',
        content: `转发附件 @file:${tgPdf}`
      }
    ]
    for (const hideRawToolData of [false, true]) {
      const mapped = mapHermesTranscriptMessages(rows, hideRawToolData)
      expect(mapped).toHaveLength(3)
      expect(mapped[0]?.media).toEqual([
        { kind: 'file', path: tgPdf, name: 'report.pdf', mimeType: 'application/pdf', sizeLabel: '2.0 KB' },
        { kind: 'file', path: `data:audio/mpeg;base64,${audioData}`, name: 'voice.mp3', mimeType: 'audio/mpeg' },
        { kind: 'file', path: 'hermes-file:tg_file_99', name: 'remote.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
        { kind: 'file', path: 'https://files.example.com/notes.csv', name: 'notes.csv', mimeType: 'text/csv' }
      ])
      expect(mapped[1]?.media).toEqual([
        { kind: 'file', path: docCache, name: 'slides.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', sizeLabel: '4.0 KB' }
      ])
      expect(mapped[2]).toMatchObject({
        text: '转发附件',
        media: [{ kind: 'file', path: tgPdf, name: 'report.pdf', mimeType: 'application/pdf' }]
      })
    }
  })

  it('parses chunked SSE frames with keepalives and CRLF cleanly', () => {
    const parser = new SseParser()
    const f1 = parser.feed(': keepalive\r\n\r\nevent: assistant.del')
    expect(f1).toEqual([])
    const f2 = parser.feed('ta\r\ndata: {"delta":"Hel"}\r\n\r\nevent: tool.started\ndata: {"tool_name":"terminal"}\n\n')
    expect(f2).toEqual([
      { event: 'assistant.delta', data: '{"delta":"Hel"}' },
      { event: 'tool.started', data: '{"tool_name":"terminal"}' }
    ])
    const f3 = parser.feed('event: done\ndata: {}')
    expect(f3).toEqual([])
    expect(parser.flush()).toEqual([{ event: 'done', data: '{}' }])
  })

  it('caps unfinished SSE frames across chunks and lines', () => {
    const parser = new SseParser()
    expect(parser.feed('data: ' + 'x'.repeat(9 * 1024 * 1024) + '\n')).toEqual([])
    expect(() => parser.feed('data: ' + 'x'.repeat(8 * 1024 * 1024))).toThrow('SSE')
  })

  it.each([
    { stream: streamNativeSessionTurn, terminal: 'event: run.completed\ndata: {}\n\n' },
    { stream: streamOpenAICompatTurn, terminal: 'data: [DONE]\n\n' },
    { stream: streamOpenAICompatTurn, terminal: 'data: {"choices":[{"finish_reason":"stop"}]}\n\n' }
  ])('settles both stream formats at their terminal markers before EOF', async ({ stream, terminal }) => {
    const cancel = vi.fn()
    const response = new Response(new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode(terminal)),
      cancel
    }))
    const onDelta = vi.fn()
    await stream({
      accountId: 'fixture', baseUrl: 'http://127.0.0.1:8642',
      sessionId: 'session', sessionKey: 'fixture', userContent: 'Hello',
      controller: new AbortController(), callbacks: { onDelta }, fetchImpl: async () => response
    })
    expect(cancel).toHaveBeenCalledOnce()
    expect(onDelta).toHaveBeenCalledWith(expect.objectContaining({ done: true, sessionId: 'session' }))
  })

  it('rejects run.failed after partial text even with an open connection', async () => {
    const cancel = vi.fn()
    const response = new Response(new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode(
        'event: assistant.delta\ndata: {"delta":"partial text"}\n\nevent: run.failed\ndata: {"message":"Fixture failed"}\n\n'
      )),
      cancel
    }))
    const onDelta = vi.fn()
    await expect(streamNativeSessionTurn({
      accountId: 'fixture', baseUrl: 'http://127.0.0.1:8642',
      sessionId: 'session', sessionKey: 'fixture', userContent: 'Hello',
      controller: new AbortController(), callbacks: { onDelta }, fetchImpl: async () => response
    })).rejects.toMatchObject({ code: 'run_failed', message: 'Fixture failed' })
    expect(cancel).toHaveBeenCalledOnce()
    expect(onDelta.mock.calls.map(([delta]) => delta.done)).toEqual([false])
  })

  it.each(['<html>Unexpected response</html>', 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'])(
    'rejects incomplete compatibility responses without emitting a final delta', async body => {
      const onDelta = vi.fn()
      await expect(streamOpenAICompatTurn({
        accountId: 'fixture', baseUrl: 'http://127.0.0.1', sessionId: 'session', sessionKey: 'fixture',
        userContent: 'Hello', controller: new AbortController(), callbacks: { onDelta },
        fetchImpl: async () => new Response(body)
      })).rejects.toMatchObject({ code: 'stream_incomplete' })
      expect(onDelta.mock.calls.some(([delta]) => delta.done)).toBe(false)
    }
  )

  it('updates the original tool call when its assistant row also has visible text', () => {
    const rows = mapHermesTranscriptMessages([
      { role: 'assistant', content: 'Checking', tool_calls: [{ id: 'lookup', function: { name: 'search' } }] },
      { role: 'tool', tool_call_id: 'lookup', content: 'Unavailable', is_error: true },
      { role: 'assistant', content: 'Finished' }
    ])
    expect(rows).toHaveLength(2)
    expect(rows[0]?.tools).toEqual([{ id: 'lookup', name: 'search', status: 'errored', summary: 'Unavailable' }])
    expect(rows[1]?.tools).toBeUndefined()
  })

  it('maps Hermes session transcript rows including tool calls', () => {
    const msgs = mapHermesTranscriptMessages([
      { id: 1, role: 'user', content: 'check disk', timestamp: 1700000000 },
      {
        id: 2,
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'tc_1', function: { name: 'terminal', arguments: '{"cmd":"df -h"}' } }],
        timestamp: 1700000001
      },
      { id: 3, role: 'tool', tool_call_id: 'tc_1', tool_name: 'terminal', content: '50% used', timestamp: 1700000002 },
      { id: 4, role: 'assistant', content: 'Disk is 50% full.', timestamp: 1700000003 }
    ])
    expect(msgs).toHaveLength(2)
    expect(msgs[0]).toMatchObject({ role: 'user', text: 'check disk' })
    expect(msgs[1]).toMatchObject({
      role: 'assistant',
      text: 'Disk is 50% full.',
      tools: [{ id: 'tc_1', name: 'terminal', status: 'completed', summary: '{"cmd":"df -h"}' }]
    })
  })

  it('hides machine-only history while retaining authored text, media and tool progress', () => {
    const items = mapHermesTranscriptMessages([
      { id: 1, role: 'user', content: '请继续' },
      { id: 2, role: 'user', content: '[System: replay scaffolding]' },
      { id: 3, role: 'user', content: '[Background process foo heartbeat #2 wake]' },
      { id: 4, role: 'user', display_kind: 'internal_notification', content: 'Injected notice payload' },
      { id: 5, role: 'user', display_kind: 'async_delegation_complete', content: 'Raw result payload' },
      { id: 6, role: 'user', display_metadata: '{"model_only":true}', content: 'Private prompt copy' },
      { id: 7, role: 'tool', tool_call_id: 'reading', tool_name: 'read_file' },
      { id: 8, role: 'assistant', content: '  [\u200b SILENT ]。 ' },
      { id: 9, role: 'assistant', content: '真实回复中可以提及 [SILENT]。\n\nNO_REPLY' },
      { id: 10, role: 'user', content: '[SILENT]' },
      { id: 11, role: 'assistant', content: [{ type: 'reasoning', text: 'Internal reasoning' }, { type: 'output_text', text: '正常正文' }] },
      { id: 12, role: 'user', content: '[System: original literal]', display_content: '[System: quoted by user]' },
      { id: 13, role: 'user', content: '[ASYNC DELEGATION BATCH COMPLETE — deleg_123abc]\nInternal task payload' },
      { id: 14, role: 'user', content: 'Message from 🤖 Example (@hermes): internal Bot relay' }
    ], true)
    expect(items.map(item => item.text)).toEqual(['请继续', '真实回复中可以提及 [SILENT]。', '[SILENT]', '正常正文', '[System: quoted by user]'])
    expect(items[1]?.tools).toMatchObject([{ id: 'reading', name: 'read_file' }])
  })
})

describe('probeHermesServer', () => {
  it.each([404, 502, 200])('requires a valid authentication endpoint response (HTTP %s)', async (status) => {
    const fetchImpl: typeof fetch = async (input) => String(input).endsWith('/health')
      ? Response.json({ status: 'ok' })
      : Response.json({}, { status })
    await expect(probeHermesServer({ baseUrl: 'http://127.0.0.1:8642', fetchImpl }))
      .resolves.toMatchObject({ reachable: true, authenticated: false })
  })
  it('succeeds against healthy authenticated Hermes API server', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization']
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok', platform: 'hermes-agent', version: '0.9.1' }), {
          status: 200
        })
      }
      if (auth !== 'Bearer top-secret') {
        return new Response(JSON.stringify({ error: { message: 'Invalid gateway API key' } }), { status: 401 })
      }
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({ object: 'list', data: [{ id: 'hermes-agent' }, { id: 'coder' }] }),
          { status: 200 }
        )
      }
      if (url.endsWith('/v1/capabilities')) {
        return new Response(
          JSON.stringify({
            platform: 'hermes-agent',
            model: 'hermes-agent',
            auth: { required: true },
            endpoints: { sessions: { method: 'GET', path: '/api/sessions' } }
          }),
          { status: 200 }
        )
      }
      return new Response('not found', { status: 404 })
    }

    const ok = await probeHermesServer({
      baseUrl: 'http://127.0.0.1:8642',
      apiKey: 'top-secret',
      fetchImpl: mockFetch
    })
    expect(ok).toMatchObject({
      reachable: true,
      authenticated: true,
      version: '0.9.1',
      models: ['hermes-agent', 'coder'],
      supportsSessions: true,
      requiresAuth: true
    })

    const badAuth = await probeHermesServer({
      baseUrl: 'http://127.0.0.1:8642',
      apiKey: 'wrong-key',
      fetchImpl: mockFetch
    })
    expect(badAuth.reachable).toBe(true)
    expect(badAuth.authenticated).toBe(false)
    expect(badAuth.requiresAuth).toBe(true)
  })
})

describe('hermesClient live HTTP/SSE streaming', () => {
  it('streams native session SSE events including deltas, tools, approvals and final reply', async () => {
    const server = createServer((req, res) => {
      expect(req.headers['authorization']).toBe('Bearer secret-key')
      expect(req.headers['x-hermes-session-key']).toBe('hermes-bot:bot1')
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'X-Hermes-Session-Id': 'sess_live_1'
      })
      res.write('event: run.started\ndata: {"run_id":"run_123","session_id":"sess_live_1"}\n\n')
      res.write('event: message.started\ndata: {"message":{"id":"m_1","role":"assistant"}}\n\n')
      res.write('event: tool.started\ndata: {"tool_name":"terminal","preview":"ls -la"}\n\n')
      res.write('event: approval.request\ndata: {"run_id":"run_123","request_id":"req_9","command":"rm -rf /tmp/test","choices":["once","deny"]}\n\n')
      res.write('event: tool.completed\ndata: {"tool_name":"terminal","preview":"ok"}\n\n')
      res.write('event: assistant.delta\ndata: {"message_id":"m_1","delta":"Hello "}\n\n')
      res.write('event: assistant.delta\ndata: {"message_id":"m_1","delta":"Hermes!"}\n\n')
      res.write('event: assistant.completed\ndata: {"message_id":"m_1","session_id":"sess_live_1","content":"Hello Hermes!"}\n\n')
      res.write('event: done\ndata: {}\n\n')
      res.end()
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const deltas: string[] = []
    let sawApprovalTitle = ''
    try {
      const result = await streamNativeSessionTurn({
        accountId: 'acc_test',
        baseUrl: `http://127.0.0.1:${addr.port}`,
        apiKey: 'secret-key',
        sessionId: 'sess_live_1',
        sessionKey: 'hermes-bot:bot1',
        userContent: 'say hi',
        controller: new AbortController(),
        fetchImpl: fetch,
        callbacks: {
          onDelta: (d) => deltas.push(d.text),
          onApprovals: (list) => {
            if (list[0]) sawApprovalTitle = list[0].title
          }
        }
      })
      expect(result.messageId).toBe('hermes_m_1')
      expect(result.sessionId).toBe('sess_live_1')
      expect(result.text).toBe('Hello Hermes!')
      expect(result.tools).toEqual([
        { id: 'hermes_tool_1', name: 'terminal', status: 'completed', summary: 'ok' }
      ])
      expect(sawApprovalTitle).toContain('rm -rf /tmp/test')
      expect(deltas[deltas.length - 1]).toBe('Hello Hermes!')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('streams OpenAI-compatible /v1/chat/completions fallback cleanly', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'X-Hermes-Session-Id': 'sess_oai_1'
      })
      res.write('data: {"id":"chatcmpl_1","choices":[{"delta":{"content":"Hi "}}]}\n\n')
      res.write('data: {"id":"chatcmpl_1","choices":[{"delta":{"content":"from fallback"}}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    try {
      const result = await streamOpenAICompatTurn({
        accountId: 'acc_test',
        baseUrl: `http://127.0.0.1:${addr.port}`,
        sessionKey: 'hermes-bot:bot1',
        userContent: 'hi',
        controller: new AbortController(),
        fetchImpl: fetch,
        callbacks: {
          onDelta: () => undefined
        }
      })
      expect(result.messageId).toBe('hermes_chatcmpl_1')
      expect(result.sessionId).toBe('sess_oai_1')
      expect(result.text).toBe('Hi from fallback')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

it('recovers batched delegate_task goals and returned summaries from Dashboard history', () => {
  const rows = mapHermesTranscriptMessages([
    { role: 'assistant', tool_calls: [{ id: 'call', function: { name: 'delegate_task',
      arguments: JSON.stringify({ tasks: [{ goal: '核对目录', context: '检查相对路径' }, { goal: '核对图片' }] }) } }] },
    { role: 'tool', tool_call_id: 'call', content: JSON.stringify({ results: [
      { status: 'completed', summary: '目录核对完成' }, { status: 'failed', error: '图片缺失' }
    ] }) },
    { role: 'assistant', content: '核对结束' }
  ], true)
  expect(rows[0]?.tools?.[0]?.delegations).toMatchObject([
    { goal: '核对目录', context: '检查相对路径', status: 'completed', result: '目录核对完成' },
    { goal: '核对图片', status: 'failed', result: '图片缺失' }
  ])
})

it('tracks background children independently of their parent response and applies the matching batch completion', () => {
  const raw = [
    { role: 'assistant', tool_calls: [{ id: 'tool-a', function: { name: 'delegate_task',
      arguments: JSON.stringify({ tasks: [{ goal: '检查 A' }, { goal: '检查 B' }] }) } }] },
    { role: 'tool', tool_call_id: 'tool-a', content: JSON.stringify({ status: 'dispatched', delegation_id: 'batch',
      subagent_ids: ['first', 'second'], goals: ['检查 A', '检查 B'] }) },
    { role: 'assistant', content: '已派出两项。' }
  ]
  const tasks = (rows: unknown[]) => mapHermesTranscriptMessages(rows, true)[0]?.tools?.[0]?.delegations
  expect(tasks(raw)).toMatchObject([{ subagentId: 'first', status: 'dispatched' }, { subagentId: 'second', status: 'dispatched' }])
  const notice = { role: 'user', display_kind: 'async_delegation_complete', display_metadata: {
    delegation_id: 'batch', task_count: 2, completed_count: 2, failed_count: 0 } }
  expect(tasks([...raw, { ...notice, display_metadata: JSON.stringify(notice.display_metadata) }]))
    .toMatchObject([{ status: 'completed' }, { status: 'completed' }])
  expect(tasks([...raw, { ...notice, display_metadata: '{' }])).toMatchObject([{ status: 'dispatched' }, { status: 'dispatched' }])
  expect(tasks([...raw, notice])).toMatchObject([{ status: 'completed' }, { status: 'completed' }])
})

describe('bot relay transcript and session row mapping', () => {
  it('parses structured and prefix-based bot relay user turns without regressing @hermes filtering', () => {
    const attachmentPath = '/root/.hermes/profiles/alice/attachments/report.pdf'
    const items = mapHermesTranscriptMessages([
      // 1. Legacy @hermes without structured author -> still hidden
      { id: 1, role: 'user', content: 'Message from 🤖 Example (@hermes): internal relay' },
      // 2. Non-@hermes bot relay prefix without structured author -> stripped + botAuthor populated
      { id: 2, role: 'user', content: 'Message from 🤖 Alice (@alice@vps-1): 请看这个\n第二行' },
      // 3. Agent relay prefix with attachment
      { id: 3, role: 'user', content: `[message from agent 'Kai']: 请查收\n\n@file:${attachmentPath}` },
      // 4. Structured author with @hermes prefix -> NOT hidden, prefix stripped, handle/connection backfilled
      {
        id: 4,
        role: 'user',
        author: { id: 'bot:helper', name: 'Helper', is_bot: true },
        content: 'Message from 🤖 Helper (@helper@hk-node): 收到任务'
      },
      // 5. Structured turn_author inside display_metadata using bot: id prefix and [System: ...] literal
      {
        id: 5,
        role: 'user',
        display_metadata: JSON.stringify({ turn_author: { id: 'bot:juno', name: 'Juno', handle: 'juno' } }),
        content: '[System: structured bot turn stays visible]'
      },
      // 6. Projected display_content with structured author backfilling handle/connection from raw content
      {
        id: 6,
        role: 'user',
        turn_author: { id: 'bot:echo', name: 'Echo', is_bot: true },
        display_content: '干净摘要',
        content: 'Message from 🤖 Echo (@echo@tokyo): 干净摘要'
      },
      // 7. Non-bot author object should not produce botAuthor
      {
        id: 7,
        role: 'user',
        author: { id: 'user:1', name: 'Human', is_bot: false },
        content: '普通用户消息'
      }
    ], true)

    expect(items).toHaveLength(6)
    expect(items[0]).toMatchObject({
      id: 'hermes_2',
      role: 'user',
      text: '请看这个\n第二行',
      botAuthor: { name: 'Alice', handle: 'alice', connection: 'vps-1', isBot: true }
    })
    expect(items[1]).toMatchObject({
      id: 'hermes_3',
      role: 'user',
      text: '请查收',
      botAuthor: { name: 'Kai', isBot: true },
      media: [{ kind: 'file', path: attachmentPath, name: 'report.pdf' }]
    })
    expect(items[2]).toMatchObject({
      id: 'hermes_4',
      role: 'user',
      text: '收到任务',
      botAuthor: { id: 'bot:helper', name: 'Helper', handle: 'helper', connection: 'hk-node', isBot: true }
    })
    expect(items[3]).toMatchObject({
      id: 'hermes_5',
      role: 'user',
      text: '[System: structured bot turn stays visible]',
      botAuthor: { id: 'bot:juno', name: 'Juno', handle: 'juno', isBot: true }
    })
    expect(items[4]).toMatchObject({
      id: 'hermes_6',
      role: 'user',
      text: '干净摘要',
      botAuthor: { id: 'bot:echo', name: 'Echo', handle: 'echo', connection: 'tokyo', isBot: true }
    })
    expect(items[5]).toMatchObject({
      id: 'hermes_7',
      role: 'user',
      text: '普通用户消息'
    })
    expect(items[5]?.botAuthor).toBeUndefined()
  })

  it('formats session row previews with botAuthor and optional profile while filtering legacy prompts', () => {
    const relayRow = mapSessionRow({
      id: 'sess-relay',
      profile: 'math',
      title: 'Cross Bot',
      preview: 'Message from 🤖 Alice (@alice@vps-1):  最新进度同步\x00  ',
      pinned: true
    })
    expect(relayRow).toMatchObject({
      id: 'sess-relay',
      profile: 'math',
      preview: '最新进度同步',
      botAuthor: { name: 'Alice', handle: 'alice', connection: 'vps-1', isBot: true },
      pinned: true
    })

    const legacyRow = mapSessionRow({
      id: 'sess-legacy',
      preview: 'Message from 🤖 Example (@hermes): internal Bot relay'
    })
    expect(legacyRow.preview).toBeNull()
    expect(legacyRow.botAuthor).toBeUndefined()
  })
})

describe('session media visibility, content-type normalization, and workspace path safety', () => {
  it('retains non-image content blocks and structured attachments in extractToolHistoryRows in parity with transcript mapper', () => {
    const tgPdf = '/root/.hermes/telegram/handout.pdf'
    const docPath = '/root/.hermes/document_cache/notes.docx'
    const fixture: unknown[] = [
      { id: 1, role: 'user', content: [{ type: 'document', path: tgPdf, name: 'handout.pdf', mime_type: 'application/pdf' }], timestamp: 1000 },
      { id: 2, role: 'user', content: '', attachments: [{ path: docPath, name: 'notes.docx' }], timestamp: 2000 },
      { id: 3, role: 'assistant', content: [{ type: 'audio', url: 'https://cdn.example.com/reply.mp3', mime_type: 'audio/mpeg' }], timestamp: 3000 },
      { id: 4, role: 'user', content: [{ type: 'file', path: '/etc/passwd' }], timestamp: 4000 }
    ]
    const mapped = mapHermesTranscriptMessages(fixture, true)
    const history = extractToolHistoryRows(fixture, 0)
    expect(mapped.map((m) => ({ id: m.id, role: m.role, createdAt: m.createdAt }))).toEqual(history)
    expect(history.map((r) => r.id)).toEqual(['hermes_1', 'hermes_2', 'hermes_3'])
  })

  it('preserves safe charset parameters in Content-Type and aligns file limit to 100 MiB', () => {
    expect(MAX_DASHBOARD_FILE_BYTES).toBe(100 * 1024 * 1024)
    expect(normalizeDashboardContentType('text/plain; charset=UTF-8')).toBe('text/plain; charset=utf-8')
    expect(normalizeDashboardContentType('text/markdown; charset="utf-8"; evil=1')).toBe('text/markdown; charset=utf-8')
    expect(normalizeDashboardContentType('application/pdf\r\nX-Inject: 1')).toBe('application/octet-stream')
    expect(normalizeDashboardContentType('invalid')).toBe('application/octet-stream')
  })

  it('normalizes valid workspace paths once and rejects traversal, double-encoding, and pseudo-schemes', () => {
    expect(normalizeWorkspacePath('/workspace/chart%20%281%29.png')).toBe('/workspace/chart%20%281%29.png')
    expect(normalizeWorkspacePath('/workspace/chart.txt ')).toBe('/workspace/chart.txt ')
    expect(() => normalizeWorkspacePath('/workspace/chart.txt' + ' '.repeat(4096))).toThrow()
    expect(normalizeWorkspacePath('/workspace/demo/', 'fs', true)).toBe('/workspace/demo')
    expect(normalizeWorkspacePath('', 'fs', true)).toBe('')
    for (const bad of [
      '',
      '   ',
      '/workspace/../secret',
      '/workspace/./secret',
      '/workspace/%2e%2e/secret',
      '/workspace/%252e%252e/secret',
      '/workspace/a%2fb',
      '/workspace/a%5cb',
      '/workspace/a%00b',
      '/workspace\\secret',
      '//evil.example/share/file',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'http://evil.example/a.txt',
      '/workspace/foo\nbar',
      '/workspace/'
    ]) {
      expect(() => normalizeWorkspacePath(bad)).toThrow()
    }
  })
})

function streamFixture(body: string) {
  return streamNativeSessionTurn({
    accountId: 'fixture', baseUrl: 'http://127.0.0.1', sessionId: 'session', sessionKey: 'fixture',
    userContent: 'Hello', controller: new AbortController(), callbacks: { onDelta: vi.fn() },
    fetchImpl: async () => new Response(body)
  })
}

it('keeps different IDs separate when two tools have the same name', async () => {
  const result = await streamFixture([
    'event: tool.started\ndata: {"tool_id":"A","tool_name":"search"}',
    'event: tool.failed\ndata: {"tool_id":"B","tool_name":"search"}',
    'event: run.completed\ndata: {}'
  ].join('\n\n') + '\n\n')
  expect(result.tools?.map(tool => [tool.id, tool.status])).toEqual([['A', 'running'], ['B', 'errored']])
})

it('retains valid history when a tool call is malformed', () => {
  const result = mapHermesTranscriptMessages([
    { id: '1', role: 'user', content: 'hello' },
    { id: '2', role: 'assistant', content: 'valid answer', tool_calls: [null] }
  ])
  expect(result.map(row => row.text)).toEqual(['hello', 'valid answer'])
})

it('uses unknown status for a stored tool call without a result', () => {
  const rows = mapHermesTranscriptMessages([
    { id: '1', role: 'assistant', content: '', tool_calls: [{ id: 'A', function: { name: 'search' } }] }
  ])
  expect(rows[0]?.tools?.[0]?.status).toBe('unknown')
})

it('streams replies with CR-only separators and accepts CRLF split between chunks', async () => {
  const body = 'event: assistant.delta\rdata: {"delta":"hello"}\r\revent: run.completed\rdata: {}\r\r'
  expect((await streamFixture(body)).text).toBe('hello')
  const parser = new SseParser()
  expect(parser.feed('event: assistant.delta\r')).toEqual([])
  expect(parser.feed('\ndata: hello\r')).toEqual([])
  expect(parser.feed('\n\r')).toEqual([{ event: 'assistant.delta', data: 'hello' }])
})

describe('streamed reply identity and interrupted progress', () => {
  const protocols = [
    { stream: streamNativeSessionTurn, frames: 'event: assistant.delta\ndata: {"delta":"first "}\n\nevent: assistant.delta\ndata: {"delta":"second"}\n\n',
      end: 'event: run.completed\ndata: {"message_id":"final"}\n\n' },
    { stream: streamOpenAICompatTurn, frames: 'data: {"choices":[{"delta":{"content":"first "}}]}\n\ndata: {"choices":[{"delta":{"content":"second"}}]}\n\n',
      end: 'data: {"id":"final","choices":[{"finish_reason":"stop"}]}\n\n' }
  ]
  const options = (wire: string, onDelta: Parameters<typeof streamNativeSessionTurn>[0]['callbacks']['onDelta']) => ({
    accountId: 'test', baseUrl: 'http://127.0.0.1', sessionId: 's', sessionKey: 's', userContent: 'hello',
    controller: new AbortController(), callbacks: { onDelta }, fetchImpl: async () => new Response(wire)
  })
  it.each(protocols)('publishes all received text without marking an interrupted turn complete', async ({ stream, frames }) => {
    const onDelta = vi.fn()
    await expect(stream(options(frames, onDelta))).rejects.toMatchObject({ code: 'stream_incomplete' })
    expect(onDelta).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'first second', done: false }))
    expect(onDelta.mock.calls.some(([delta]) => delta.done)).toBe(false)
  })
  it.each(protocols)('adopts the final server ID for the single streamed row', async ({ stream, frames, end }) => {
    const onDelta = vi.fn()
    const result = await stream(options(frames + end, onDelta))
    const [first] = onDelta.mock.calls[0]!
    expect(result).toMatchObject({ messageId: 'hermes_final', replacesMessageId: first.messageId, text: 'first second' })
    expect(onDelta).toHaveBeenLastCalledWith({ ...result, done: true })
  })
})

it('marks an assistant row authored by another bot as a relay, leaving the session bot alone', () => {
  const rows = [
    { id: 'a1', role: 'assistant', content: '这是本会话 bot 自己的回复' },
    {
      id: 'a2',
      role: 'assistant',
      content: '助手E在另一个 bot 里给出的结论',
      author: { id: 'bot:helper-e', is_bot: true, name: '助手E', handle: 'helper-e' }
    }
  ]
  const mapped = mapHermesTranscriptMessages(rows)
  expect(mapped[0]?.botAuthor).toBeUndefined()
  expect(mapped[1]?.botAuthor).toEqual({ id: 'bot:helper-e', name: '助手E', handle: 'helper-e', isBot: true })
})

it('labels the answer that follows a relayed bot question, and only that answer', () => {
  const mapped = mapHermesTranscriptMessages([
    { id: 'u1', role: 'user', content: 'Message from 🤖 助手A (@hermes): 用户想听数学现在的状况' },
    { id: 'a1', role: 'assistant', content: '结论先说：最近五套 48–51%' },
    { id: 'a2', role: 'assistant', content: '补充一句：错题集中在变限积分' },
    { id: 'u2', role: 'user', content: '用户自己说的下一句' },
    { id: 'a3', role: 'assistant', content: '普通回答' }
  ])
  expect(mapped.find(m => m.id === 'hermes_a1')?.botReplyTo).toMatchObject({ name: '助手A' })
  expect(mapped.find(m => m.id === 'hermes_a2')?.botReplyTo).toBeUndefined()
  expect(mapped.find(m => m.id === 'hermes_a3')?.botReplyTo).toBeUndefined()
})

it('labels the answer to a relayed bot question that the gateway marks as an internal notification', () => {
  const mapped = mapHermesTranscriptMessages([
    { id: 'n1', role: 'user', display_kind: 'internal_notification',
      content: 'Message from 🤖 助手A (@hermes): 用户想听数学现在的状况' },
    { id: 'a1', role: 'assistant', content: '' },
    { id: 't1', role: 'tool', tool_name: 'read_file', content: '{"output":"…"}' },
    { id: 'a2', role: 'assistant', content: '**结论先说**：最近五套 48–51%' }
  ], true)
  // The notification row itself must stay hidden.
  expect(mapped.some(m => m.id === 'hermes_n1')).toBe(false)
  expect(mapped.find(m => m.id === 'hermes_a2')?.botReplyTo).toMatchObject({ name: '助手A' })
})

it('folds a sent bot-to-bot round into one card with the delivery answer', () => {
  const mapped = mapHermesTranscriptMessages([
    { id: 'u1', role: 'user', content: '你问问助手C今天做什么' },
    { id: 'a1', role: 'assistant', content: '', tool_calls: [
      { id: 'c1', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'english', message: '用户问今天英语做什么。' }) } }
    ] },
    { id: 't1', role: 'tool', tool_name: 'message_agent', content: '{"status":"queued","delivery_id":"d1"}' },
    { id: 'a2', role: 'assistant', content: '问出去了,回来我原话转你' },
    { id: 'n1', role: 'user', display_kind: 'process_complete',
      content: '[IMPORTANT: Background process proc_1 completed (exit code 0).\nOutput:\n{"outcome": "@english answered.", "reply": "今天 12/9 英语 5 项、90 分钟"}\ntrailing line' },
    { id: 'a3', role: 'assistant', content: '助手C说了,今天 12/9 英语 5 项' }
  ], true)
  const round = mapped.find(m => m.relayRound)?.relayRound
  expect(round).toMatchObject({
    direction: 'sent',
    other: 'english',
    question: '用户问今天英语做什么。',
    answer: '今天 12/9 英语 5 项、90 分钟',
    status: '@english answered.'
  })
})

it('folds a received bot-to-bot round into one card with the question and answer', () => {
  const mapped = mapHermesTranscriptMessages([
    { id: 'n1', role: 'user', display_kind: 'internal_notification',
      content: 'Message from 🤖 助手A (@hermes): 用户想听数学现在的实际状况' },
    { id: 'a1', role: 'assistant', content: '' },
    { id: 't1', role: 'tool', tool_name: 'read_file', content: '{"output":"…"}' },
    { id: 'a2', role: 'assistant', content: '**结论先说**:最近五套 48–51%' }
  ], true)
  expect(mapped.find(m => m.id === 'hermes_n1')).toBeUndefined()
  expect(mapped.find(m => m.relayRound)?.relayRound).toMatchObject({
    direction: 'received',
    other: '助手A',
    question: '用户想听数学现在的实际状况',
    answer: '**结论先说**:最近五套 48–51%'
  })
})

it('marks one-way message_agent notifications as not expecting a reply from args, tool results, or explicit text cues', () => {
  const fromArg = mapHermesTranscriptMessages([
    { id: 'a1', role: 'assistant', content: '', tool_calls: [
      { id: 'c1', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'english', message: '今天改到 8 点开始。', expects_reply: false }) } }
    ] },
    { id: 't1', role: 'tool', tool_call_id: 'c1', tool_name: 'message_agent', content: '{"status":"queued","delivery_id":"d1"}' },
    { id: 'a2', role: 'assistant', content: '已经通知助手C了' }
  ], true)
  expect(fromArg.find(m => m.relayRound)?.relayRound).toMatchObject({
    direction: 'sent',
    other: 'english',
    expectsReply: false
  })

  const fromToolNotify = mapHermesTranscriptMessages([
    { id: 'a1', role: 'assistant', content: '已发给助手C', tool_calls: [
      { id: 'c1', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'english', message: '收到，同步一下。' }) } }
    ] },
    { id: 't1', role: 'tool', tool_call_id: 'c1', tool_name: 'message_agent', content: '{"status":"notified","expects_reply":false,"delivery_id":"d2"}' }
  ], true)
  expect(fromToolNotify.find(m => m.relayRound)?.relayRound).toMatchObject({
    direction: 'sent',
    other: 'english',
    expectsReply: false,
    settled: true,
    status: 'notified'
  })

  const fromToolError = mapHermesTranscriptMessages([
    { id: 'a1', role: 'assistant', content: '', tool_calls: [
      { id: 'c1', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'english', message: '帮我看下今天任务' }) } }
    ] },
    { id: 't1', role: 'tool', tool_call_id: 'c1', tool_name: 'message_agent', is_error: true, content: '{"status":"ambiguous","delivery_id":"d3","error":"target_offline"}' },
    { id: 'a2', role: 'assistant', content: '没发通' }
  ], true)
  expect(fromToolError.find(m => m.relayRound)?.relayRound).toMatchObject({
    direction: 'sent',
    other: 'english',
    settled: true,
    status: 'target_offline'
  })

  const fromTextCue = mapHermesTranscriptMessages([
    { id: 'a1', role: 'assistant', content: '', tool_calls: [
      { id: 'c1', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'english', message: '同步：今晚计划改到 20:00，无需回复。\nReply needed: no' }) } }
    ] },
    { id: 't1', role: 'tool', tool_call_id: 'c1', tool_name: 'message_agent', content: '{"status":"queued","delivery_id":"d4"}' },
    { id: 'a2', role: 'assistant', content: '已同步过去' }
  ], true)
  expect(fromTextCue.find(m => m.relayRound)?.relayRound?.expectsReply).toBe(false)

  // Formatting constraints, deadlines, negations, or conditional phrases must NOT suppress reply waiting.
  const stillExpectsReply = mapHermesTranscriptMessages([
    { id: 'a1', role: 'assistant', content: '', tool_calls: [
      { id: 'c1', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'english', message: '今天英语做什么？不要回复太长，Do not reply with tables。如果不用回复就直接改。' }) } }
    ] },
    { id: 't1', role: 'tool', tool_call_id: 'c1', tool_name: 'message_agent', content: '{"status":"queued","delivery_id":"d5"}' },
    { id: 'a2', role: 'assistant', content: '问出去了' }
  ], true)
  expect(stillExpectsReply.find(m => m.relayRound)?.relayRound?.expectsReply).toBeUndefined()
  expect(stillExpectsReply.find(m => m.relayRound)?.relayRound?.settled).toBeUndefined()

  const deadlineAndNegation = mapHermesTranscriptMessages([
    { id: 'a1', role: 'assistant', content: '', tool_calls: [
      { id: 'c1', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'english', message: 'Reply needed: no later than 8pm\nThis is not notify-only, please answer.\n这不是仅通知，请告诉我结果。' }) } }
    ] },
    { id: 't1', role: 'tool', tool_call_id: 'c1', tool_name: 'message_agent', content: '{"status":"queued","delivery_id":"d6"}' },
    { id: 'a2', role: 'assistant', content: '问出去了' }
  ], true)
  expect(deadlineAndNegation.find(m => m.relayRound)?.relayRound?.expectsReply).toBeUndefined()
  expect(deadlineAndNegation.find(m => m.relayRound)?.relayRound?.settled).toBeUndefined()
})

it('settles a sent relay round when process_complete finishes without a reply, ignores unrelated processes, and still accepts a late reply', () => {
  const noReplyComplete = mapHermesTranscriptMessages([
    { id: 'a1', role: 'assistant', content: '', tool_calls: [
      { id: 'c1', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'english', message: '同步一下今天的安排。' }) } }
    ] },
    { id: 't1', role: 'tool', tool_call_id: 'c1', tool_name: 'message_agent', content: '{"status":"queued","delivery_id":"d-notify"}' },
    { id: 'a2', role: 'assistant', content: '已经发过去了' },
    { id: 'n-other', role: 'user', display_kind: 'process_complete',
      content: '[IMPORTANT: Background process proc_9 completed (exit code 0).\nOutput:\nall 10 tests passed' },
    { id: 'n1', role: 'user', display_kind: 'process_complete',
      content: '[IMPORTANT: Background process proc_1 completed (exit code 0).\nOutput:\n{wrapper {"delivery_id": "d-notify", "outcome": "@english notified.", "reply": "[SILENT]"}}' }
  ], true)
  expect(noReplyComplete.find(m => m.relayRound)?.relayRound).toMatchObject({
    direction: 'sent',
    other: 'english',
    settled: true,
    expectsReply: false,
    status: '@english notified.'
  })
  expect(noReplyComplete.find(m => m.relayRound)?.relayRound?.answer).toBeUndefined()

  // Unrelated JSON with generic status ("completed"/"error") or short delivery_id must NOT settle an active round.
  const unrelatedOnly = mapHermesTranscriptMessages([
    { id: 'a1', role: 'assistant', content: '', tool_calls: [
      { id: 'c1', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'english', message: '今天英语做什么？' }) } }
    ] },
    { id: 't1', role: 'tool', tool_call_id: 'c1', tool_name: 'message_agent', content: '{"status":"queued","delivery_id":"1"}' },
    { id: 'a2', role: 'assistant', content: '问出去了' },
    { id: 'n-json-ok', role: 'user', display_kind: 'process_complete',
      content: '[IMPORTANT: Background process proc_1 completed (exit code 0).\nOutput:\n{"status":"completed"}' },
    { id: 'n-json-err', role: 'user', display_kind: 'process_complete',
      content: '[IMPORTANT: Background process proc_2 completed (exit code 1).\nOutput:\n{"status":"error","error":"ENOENT"}' }
  ], true)
  expect(unrelatedOnly.find(m => m.relayRound)?.relayRound?.settled).toBeUndefined()
  expect(unrelatedOnly.find(m => m.relayRound)?.relayRound?.expectsReply).toBeUndefined()

  // A delivery_id-less reply attaches to the earlier unsettled question, not a later settled notify-only round.
  const questionThenNotify = mapHermesTranscriptMessages([
    { id: 'a1', role: 'assistant', content: '', tool_calls: [
      { id: 'c1', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'english', message: '今天英语做什么？' }) } }
    ] },
    { id: 't1', role: 'tool', tool_call_id: 'c1', tool_name: 'message_agent', content: '{"status":"queued","delivery_id":"d-eng"}' },
    { id: 'a2', role: 'assistant', content: '问英语了' },
    { id: 'a3', role: 'assistant', content: '', tool_calls: [
      { id: 'c2', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'math', message: '同步一下进度', expects_reply: false }) } }
    ] },
    { id: 't2', role: 'tool', tool_call_id: 'c2', tool_name: 'message_agent', content: '{"status":"notified","expects_reply":false,"delivery_id":"d-math"}' },
    { id: 'a4', role: 'assistant', content: '同步数学了' },
    { id: 'n1', role: 'user', display_kind: 'process_complete',
      content: '[IMPORTANT: Background process proc_3 completed (exit code 0).\nOutput:\n{"outcome": "@english answered.", "reply": "做阅读理解"}' }
  ], true)
  const rounds = questionThenNotify.filter(m => m.relayRound).map(m => m.relayRound!)
  expect(rounds[0]).toMatchObject({ other: 'english', answer: '做阅读理解', settled: true })
  expect(rounds[1]).toMatchObject({ other: 'math', expectsReply: false, settled: true })
  expect(rounds[1]?.answer).toBeUndefined()

  // Unmatched explicit tool_call_id and tool-only turns do not corrupt previous or next rounds.
  const isolatedCalls = mapHermesTranscriptMessages([
    { id: 'a1', role: 'assistant', content: '', tool_calls: [
      { id: 'c1', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'english', message: '今天英语做什么？' }) } }
    ] },
    { id: 't1', role: 'tool', tool_call_id: 'c1', tool_name: 'message_agent', content: '{"status":"queued","delivery_id":"d-good"}' },
    { id: 'a2', role: 'assistant', content: '问出去了' },
    { id: 'a3', role: 'assistant', content: '', tool_calls: [
      { id: 'c2', function: { name: 'message_agent', arguments: '{malformed json' } }
    ] },
    { id: 't2', role: 'tool', tool_call_id: 'c2', tool_name: 'message_agent', is_error: true, content: '{"error":"invalid_args"}' },
    { id: 'a4', role: 'assistant', content: '', tool_calls: [
      { id: 'c3', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'math', message: '静默同步' }) } }
    ] },
    { id: 'u2', role: 'user', content: '下一轮用户消息' },
    { id: 'a5', role: 'assistant', content: '普通回复' }
  ], true)
  expect(isolatedCalls.find(m => m.id === 'hermes_a2')?.relayRound?.settled).toBeUndefined()
  expect(isolatedCalls.find(m => m.id === 'hermes_a2')?.relayRound?.failed).toBeUndefined()
  expect(isolatedCalls.find(m => m.id === 'hermes_a5')?.relayRound).toBeUndefined()

  const lateReply = mapHermesTranscriptMessages([
    { id: 'a1', role: 'assistant', content: '', tool_calls: [
      { id: 'c1', function: { name: 'message_agent', arguments: JSON.stringify({ target: 'english', message: '同步一下，不用回复。', expects_reply: false }) } }
    ] },
    { id: 't1', role: 'tool', tool_call_id: 'c1', tool_name: 'message_agent', content: '{"status":"queued","delivery_id":"d-late"}' },
    { id: 'a2', role: 'assistant', content: '已发过去' },
    { id: 'n1', role: 'user', display_kind: 'process_complete',
      content: '[IMPORTANT: Background process proc_2 completed (exit code 0).\nOutput:\n{"delivery_id": "d-late", "outcome": "@english answered.", "reply": "收到啦"}' }
  ], true)
  expect(lateReply.find(m => m.relayRound)?.relayRound).toMatchObject({
    answer: '收到啦',
    settled: true,
    status: '@english answered.'
  })
})
