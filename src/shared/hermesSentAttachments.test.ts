import { describe, expect, it } from 'vitest'
import {
  decodeSafeGatewayUriComponent,
  hermesAssistantMediaFilePath,
  hermesGatewayChatFilePath,
  hermesStudyFileReferences,
  hermesStudyMarkdownPath,
  inferHermesFileMime,
  isHermesImageExtension
} from './hermesChatImages'
import {
  validateDownloadWorkspaceFileRequest,
  validateListWorkspaceFilesRequest,
  validateReadWorkspaceBinaryFileRequest,
  validateReadWorkspaceFileRequest,
  validateWriteWorkspaceFileRequest
} from './ipc/validators'
import { readHermesSentAttachments } from './hermesSentAttachments'

describe('readHermesSentAttachments', () => {
  it('restores every uploaded file in order across blank lines without consuming the caption', () => {
    const text = 'First paragraph\r\n\r\nSecond paragraph\r\n\r\n@file:uploads/a.txt\r\n \r\n@file:"uploads/b 2.txt"\r\n'
    expect(readHermesSentAttachments(text)).toEqual({
      text: 'First paragraph\n\nSecond paragraph',
      media: [
        { kind: 'file', name: 'a.txt', path: 'uploads/a.txt', mimeType: 'text/plain' },
        { kind: 'file', name: 'b 2.txt', path: 'uploads/b 2.txt', mimeType: 'text/plain' }
      ]
    })
  })

  it('parses inline @file and @image references anywhere without requiring caption.endsWith(marker)', () => {
    const text = [
      '请帮我对比 @file:uploads/report.pdf 和 @file:"~/.hermes/feishu/notes.md" 的核心结论，谢谢！',
      '附图 @image:/root/.hermes/image_cache/chart.png 请查收。',
      '',
      '--- Attached Context ---',
      '📎 @file:uploads/report.pdf (application/pdf, 2.4 MB) — binary file.',
      '📎 @file:"~/.hermes/feishu/notes.md"'
    ].join('\n')

    expect(readHermesSentAttachments(text)).toEqual({
      text: '请帮我对比 和 的核心结论，谢谢！\n附图 请查收。',
      media: [
        { kind: 'file', name: 'report.pdf', path: 'uploads/report.pdf', mimeType: 'application/pdf', sizeLabel: '2.4 MB' },
        { kind: 'file', name: 'notes.md', path: '~/.hermes/feishu/notes.md', mimeType: 'text/markdown' },
        { kind: 'image', name: 'chart.png', path: '/root/.hermes/image_cache/chart.png', mimeType: 'image/png' }
      ]
    })
  })

  it('does not discard valid attachments when another item in the batch is invalid', () => {
    const text = [
      '请看 @file:uploads/valid.ipynb 和 @file:/tmp/forbidden.txt',
      '',
      '--- Attached Context ---',
      '📎 @file:uploads/valid.ipynb (application/x-ipynb+json, 48 KB)',
      '📎 @file:/etc/passwd (text/plain, 1 KB)'
    ].join('\n')

    const parsed = readHermesSentAttachments(text)
    expect(parsed?.media).toEqual([
      { kind: 'file', name: 'valid.ipynb', path: 'uploads/valid.ipynb', mimeType: 'application/x-ipynb+json', sizeLabel: '48 KB' }
    ])
    expect(parsed?.text).toContain('@file:/tmp/forbidden.txt')
  })

  it('recognizes cross-platform bracketed tags and MEDIA directives with safe paths and infers missing MIME types', () => {
    const text = [
      '多平台附件汇总：',
      '[Attached file: ~/.hermes/telegram/100%完成.pdf]',
      '[Attached files: uploads/data.csv, ~/.hermes/discord/summary.docx]',
      '[File attached at: /root/.hermes/profiles/math/wecom/slides.pptx]',
      '[Document: /root/.hermes/document_cache/sheet.xlsx]',
      '[Audio: /root/.hermes/audio_cache/recording.mp3]',
      '[Video: /root/.hermes/video_cache/clip.mp4]',
      '[Voice: /root/.hermes/whatsapp/ptt.oga]',
      '[Media attached: /root/.hermes/media/cover.avif]',
      'MEDIA:/root/.hermes/downloads/bundle.zip'
    ].join('\n')

    expect(readHermesSentAttachments(text)).toEqual({
      text: '多平台附件汇总：',
      media: [
        { kind: 'file', name: '100%完成.pdf', path: '~/.hermes/telegram/100%完成.pdf', mimeType: 'application/pdf' },
        { kind: 'file', name: 'data.csv', path: 'uploads/data.csv', mimeType: 'text/csv' },
        {
          kind: 'file',
          name: 'summary.docx',
          path: '~/.hermes/discord/summary.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        },
        {
          kind: 'file',
          name: 'slides.pptx',
          path: '/root/.hermes/profiles/math/wecom/slides.pptx',
          mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
        },
        {
          kind: 'file',
          name: 'sheet.xlsx',
          path: '/root/.hermes/document_cache/sheet.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        },
        { kind: 'file', name: 'recording.mp3', path: '/root/.hermes/audio_cache/recording.mp3', mimeType: 'audio/mpeg' },
        { kind: 'file', name: 'clip.mp4', path: '/root/.hermes/video_cache/clip.mp4', mimeType: 'video/mp4' },
        { kind: 'file', name: 'ptt.oga', path: '/root/.hermes/whatsapp/ptt.oga', mimeType: 'audio/ogg' },
        { kind: 'image', name: 'cover.avif', path: '/root/.hermes/media/cover.avif', mimeType: 'image/avif' },
        { kind: 'file', name: 'bundle.zip', path: '/root/.hermes/downloads/bundle.zip', mimeType: 'application/zip' }
      ]
    })
  })

  it('splits lists before validating paths and strips only file metadata', () => {
    const parsed = readHermesSentAttachments([
      '对比以下文档',
      '[Attached files: uploads/a.pdf, uploads/b.pdf]',
      '[Attached files: "uploads/q, r.csv" (text/csv, 4 KB), ~/.hermes/discord/b.pdf]',
      '[Document: uploads/c.pdf (application/pdf, 2.4 MB)]',
      '[Document: "uploads/file name.txt" (text/plain, 18 B)]'
    ].join('\n'))
    expect(parsed?.text).toBe('对比以下文档')
    expect(parsed?.media).toMatchObject([
      { path: 'uploads/a.pdf' }, { path: 'uploads/b.pdf' },
      { path: 'uploads/q, r.csv', mimeType: 'text/csv', sizeLabel: '4 KB' }, { path: '~/.hermes/discord/b.pdf' },
      { path: 'uploads/c.pdf', mimeType: 'application/pdf', sizeLabel: '2.4 MB' },
      { path: 'uploads/file name.txt', sizeLabel: '18 B' }
    ])
  })

  it('retains quoted filenames, unquoted standalone spaces and rejects invalid paths', () => {
    const parsed = readHermesSentAttachments([
      '@file:uploads/my report.pdf', '@file:"uploads/part, 1.pdf" next', '@file:uploads/../bad.pdf skip',
      '[Attached files: uploads/a.pdf, uploads/../b.pdf]'
    ].join('\n'))
    expect(parsed?.media.map(part => part.path)).toEqual(['uploads/my report.pdf', 'uploads/part, 1.pdf', 'uploads/a.pdf'])
    expect(readHermesSentAttachments('@file:uploads/my report.pdf read this')).toMatchObject({
      text: 'read this', media: [{ path: 'uploads/my report.pdf' }]
    })
    expect(parsed?.text).toContain('next')
    expect(parsed?.text).toContain('@file:uploads/../bad.pdf skip')
  })

  it.each([
    ['@file:uploads/report.v2 final.pdf', 'uploads/report.v2 final.pdf', ''],
    ['@file:uploads/release1.0 notes.md', 'uploads/release1.0 notes.md', ''],
    ['@file:uploads/release1.0 notes.md 请看一下', 'uploads/release1.0 notes.md', '请看一下'],
    ['@file:uploads/file.txt 请输出 report.md', 'uploads/file.txt', '请输出 report.md'],
    ['@file:uploads/foobar.tar.gz Please help', 'uploads/foobar.tar.gz', 'Please help'],
    ['@file:uploads/notes.pdf，帮我看一下', 'uploads/notes.pdf', '，帮我看一下'],
    ['@file:uploads/test.txt?', 'uploads/test.txt', '?'],
    ['    @file:uploads/sample.txt\n@file:uploads/real.txt', 'uploads/real.txt', '    @file:uploads/sample.txt'],
    ['\n\t@file:uploads/sample.txt\n@file:uploads/real.txt', 'uploads/real.txt', '\t@file:uploads/sample.txt']
  ])('keeps the full file reference and original caption for %s', (raw, path, text) => {
    expect(readHermesSentAttachments(raw)).toMatchObject({ text, media: [{ path }] })
  })

  it('does not reinterpret a URL query or unsafe path as caption punctuation', () => {
    expect(readHermesSentAttachments('@file:uploads/test.txt?raw=1')).toBeUndefined()
    expect(readHermesSentAttachments('@file:uploads/../test.txt?')).toBeUndefined()
  })

  it('preserves plain non-safe filenames in bracketed tags without false extraction', () => {
    expect(readHermesSentAttachments('inspect this\n\n[Attached files: notes.txt]')).toBeUndefined()
    expect(readHermesSentAttachments('文字\n@file:uploads/../private.txt')).toBeUndefined()
    expect(readHermesSentAttachments('看下\nMEDIA:/etc/passwd')).toBeUndefined()
  })
})

describe('hermesChatImages Wave 1 path, reference, and MIME helpers', () => {
  it('decodes single-pass percent sequences while preserving literal % and blocking traversal/control chars', () => {
    expect(decodeSafeGatewayUriComponent('/root/.hermes/uploads/100%完成.pdf')).toBe('/root/.hermes/uploads/100%完成.pdf')
    expect(decodeSafeGatewayUriComponent('/root/.hermes/uploads/100%20%E5%AE%8C%E6%88%90.pdf')).toBe(
      '/root/.hermes/uploads/100 完成.pdf'
    )
    for (const bad of [
      '/root/a%00b.pdf',
      '/root/a%2520b.pdf',
      '/root/a%2fb.pdf',
      '/root/a%5cb.pdf',
      '/root/%2e%2e/secret.pdf',
      '/root/a\u202eb.pdf',
      '/root/a\\b.pdf',
      '/root/a.pdf?raw=1',
      '/root/a.pdf#hash',
      '/root/a//b.pdf',
      'file:///root/a.pdf',
      '/root/./a.pdf',
      '/root/../a.pdf',
      '/root/%e2%80%aeb.pdf'
    ]) {
      expect(decodeSafeGatewayUriComponent(bad)).toBeUndefined()
    }
  })

  it('validates extended gateway chat file directories, ~/ normalization, and allowCrossProfile', () => {
    expect(hermesGatewayChatFilePath('~/.hermes/telegram/100%完成.pdf')).toBe('~/.hermes/telegram/100%完成.pdf')
    expect(hermesGatewayChatFilePath('/root/.hermes/profiles/other/feishu/notes.md', 'main', { allowCrossProfile: true })).toBe(
      '/root/.hermes/profiles/other/feishu/notes.md'
    )
    expect(hermesGatewayChatFilePath('/root/.hermes/profiles/other/feishu/notes.md', 'main')).toBeUndefined()
    expect(hermesGatewayChatFilePath('document_cache/report.docx')).toBe('document_cache/report.docx')
    expect(hermesGatewayChatFilePath('~/.hermes/wecom/sub/.hidden/a.txt')).toBeUndefined()
    expect(hermesGatewayChatFilePath('~/.hermes/uploads/%FF')).toBeUndefined()
  })

  it('narrows hermesAssistantMediaFilePath against system sensitive roots and hidden segments', () => {
    expect(hermesAssistantMediaFilePath('/root/study/math/notes.pdf')).toBe('/root/study/math/notes.pdf')
    expect(hermesAssistantMediaFilePath('/root/ops/100%完成.ipynb')).toBe('/root/ops/100%完成.ipynb')
    expect(hermesAssistantMediaFilePath('/tmp/report.csv')).toBe('/tmp/report.csv')
    expect(hermesAssistantMediaFilePath('/workspace/demo/data.json')).toBe('/workspace/demo/data.json')
    for (const blocked of [
      '/etc/passwd',
      '/var/log/system.log',
      '/proc/self/environ',
      '/sys/kernel/notes',
      '/dev/null',
      '/private/etc/hosts',
      '/System/Library/CoreServices/SystemVersion.plist',
      '/Library/Preferences/com.apple.plist',
      '/root/.ssh/id_rsa',
      '/root/ops/.env'
    ]) {
      expect(hermesAssistantMediaFilePath(blocked)).toBeUndefined()
    }
  })

  it('supports :, =, @, + in study markdown paths and extracts safe Markdown link paths', () => {
    const studyPath = '/root/study/math/第1讲:极限=A@v1+补充.md'
    expect(hermesStudyMarkdownPath(studyPath)).toBe(studyPath)

    const text = [
      '请查看 [讲义](' + studyPath + ') 和 [报告](/root/ops/summary.pdf "标题")',
      '忽略 `[代码里的链接](/root/study/math/in_code.md)`',
      '```md',
      '[围栏里的链接](/root/study/math/in_fence.md)',
      '```',
      '忽略公式 $[行内](/root/study/math/in_math.md)$',
      '忽略小部件 [[hatch_widget:[小部件](/root/study/math/in_widget.md)]]',
      '忽略危险 scheme：[js](javascript:alert(1)) [file](file:///etc/passwd) [data](data:text/plain,hi) [sys](/etc/passwd)'
    ].join('\n')

    expect(hermesStudyFileReferences(text)).toEqual([studyPath, '/root/ops/summary.pdf'])
  })

  it('infers shared MIME types and image extensions consistently', () => {
    expect(inferHermesFileMime('a.ipynb')).toBe('application/x-ipynb+json')
    expect(inferHermesFileMime('a.tsv')).toBe('text/tab-separated-values')
    expect(inferHermesFileMime('a.tar')).toBe('application/x-tar')
    expect(inferHermesFileMime('a.gz')).toBe('application/gzip')
    expect(inferHermesFileMime('a.avi')).toBe('video/x-msvideo')
    expect(isHermesImageExtension('icon.svg')).toBe(true)
    expect(isHermesImageExtension('photo.avif')).toBe(true)
    expect(isHermesImageExtension('bitmap.bmp')).toBe(true)
    expect(isHermesImageExtension('doc.pdf')).toBe(false)
  })
})

describe('workspace IPC validators', () => {
  it('validates list/read/readBinary/download/write workspace requests and blocks traversal', () => {
    expect(validateListWorkspaceFilesRequest({ accountId: 'acc', op: 'listWorkspaceFiles', mode: 'fs' })).toEqual({
      accountId: 'acc',
      op: 'listWorkspaceFiles',
      mode: 'fs'
    })
    expect(
      validateReadWorkspaceFileRequest({ accountId: 'acc', op: 'readWorkspaceFile', path: 'src/index.ts', sessionId: 's1' })
    ).toEqual({
      accountId: 'acc',
      op: 'readWorkspaceFile',
      path: 'src/index.ts',
      sessionId: 's1'
    })
    expect(
      validateReadWorkspaceBinaryFileRequest({ accountId: 'acc', op: 'readWorkspaceBinaryFile', path: 'assets/logo.png' })
    ).toEqual({
      accountId: 'acc',
      op: 'readWorkspaceBinaryFile',
      path: 'assets/logo.png'
    })
    expect(
      validateDownloadWorkspaceFileRequest({ accountId: 'acc', op: 'downloadWorkspaceFile', path: 'out/report.pdf', mode: 'managed' })
    ).toEqual({
      accountId: 'acc',
      op: 'downloadWorkspaceFile',
      path: 'out/report.pdf',
      mode: 'managed'
    })
    expect(
      validateWriteWorkspaceFileRequest({
        accountId: 'acc',
        op: 'writeWorkspaceFile',
        path: 'README.md',
        content: '# Hello\n',
        expected: { path: 'README.md', text: '' }
      })
    ).toEqual({
      accountId: 'acc',
      op: 'writeWorkspaceFile',
      path: 'README.md',
      content: '# Hello\n',
      expected: { path: 'README.md', text: '' }
    })

    for (const badPath of [
      '',
      '../secret',
      'a/../b',
      './a.txt',
      'a/./b.txt',
      '/abs/path.txt',
      'a\\b.txt',
      'a%2eb.txt',
      'a%2fb.txt',
      'a%5cb.txt',
      'a%25b.txt',
      'file:///etc/passwd',
      'a\0b.txt'
    ]) {
      expect(() =>
        validateReadWorkspaceBinaryFileRequest({ accountId: 'acc', op: 'readWorkspaceBinaryFile', path: badPath })
      ).toThrow()
      expect(() =>
        validateDownloadWorkspaceFileRequest({ accountId: 'acc', op: 'downloadWorkspaceFile', path: badPath })
      ).toThrow()
      expect(() =>
        validateReadWorkspaceFileRequest({ accountId: 'acc', op: 'readWorkspaceFile', path: badPath })
      ).toThrow()
      expect(() =>
        validateWriteWorkspaceFileRequest({ accountId: 'acc', op: 'writeWorkspaceFile', path: badPath, content: 'x' })
      ).toThrow()
    }

    class NonPlain {}
    expect(() => validateReadWorkspaceBinaryFileRequest(new NonPlain())).toThrow()
    expect(() => validateReadWorkspaceBinaryFileRequest(['not', 'plain'])).toThrow()
  })
})
