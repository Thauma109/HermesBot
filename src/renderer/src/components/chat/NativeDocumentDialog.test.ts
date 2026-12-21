import { isPaneDocumentTarget, nestedDocumentTarget } from './nestedDocumentTarget'
import { createElement, isValidElement } from 'react'
import { renderInline } from './markdownRenderer'
import { createAttachmentDraft } from './attachmentDraft'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import {
  buildIsolatedHtmlSrcDoc,
  DocumentCanvasPane,
  DocumentMarkdown,
  DocumentPreviewBody,
  formatNotebookMarkdown,
  inferMimeFromName,
  loadDocument,
  parseDelimitedTable,
  triggerTargetDownload,
  type NativeDocumentTarget
} from './NativeDocumentDialog'

vi.mock('@/services/hermesChatFile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/hermesChatFile')>().catch(() => ({}))
  return {
    ...actual,
    readHermesChatFile: vi.fn(),
    downloadHermesChatFile: vi.fn(async () => true),
    readHermesWorkspaceBinaryFile: vi.fn(),
    downloadHermesWorkspaceFile: vi.fn(async () => true)
  }
})

const replyText = ['# 复盘', '`/root/study/807/复盘 材料.md`', 'MEDIA: /root/study/807/复盘 材料.zip'].join('\n')
const originalReply: NativeDocumentTarget = {
  accountId: 'account', platformId: 'hermes', sessionId: 'session', replyId: 'hermes_42',
  title: '复盘', markdown: replyText, hermesImages: { accountId: 'account', sessionId: 'session' }
}

function renderDocument(target: NativeDocumentTarget, content = replyText) {
  return renderToStaticMarkup(createElement(DocumentMarkdown, { target, content }))
}

it('renders authorized Markdown and ZIP attachments in the inline assistant reply reader', () => {
  const html = renderDocument(originalReply)
  expect(html).toContain('aria-label="下载 复盘 材料.md"')
  expect(html).toContain('aria-label="下载 复盘 材料.zip"')
})

it.each([
  ['nested document with the parent reply ID', { markdown: undefined, path: 'workspace/inner.md' }],
  ['path-bearing target with inline content', { path: 'workspace/inner.md' }],
  ['body without an original reply ID', { replyId: undefined }],
  ['different account scope', { hermesImages: { accountId: 'another', sessionId: 'session' } }],
  ['different session scope', { hermesImages: { accountId: 'account', sessionId: 'another' } }],
  ['outside Hermes', { platformId: undefined }]
] satisfies [string, Partial<NativeDocumentTarget>][])('does not authorize study files from a %s', (_name, patch) => {
  expect(renderDocument({ ...originalReply, ...patch })).not.toContain('data-chat-file-card')
})

it('keeps the original reply ID from authorizing text substituted into the reader', () => {
  expect(renderDocument(originalReply, replyText.replaceAll('复盘 材料', '另一份材料'))).not.toContain('data-chat-file-card')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it.each([
  ['workspace/%E5%A4%8D%E7%9B%98%20%E6%9D%90%E6%96%99.md', '阅读资料', '复盘 材料.md'],
  ['workspace/复盘%20资料.md', '复盘%20资料.md', '复盘 资料.md'],
  ['workspace/复盘%20资料.md', 'workspace/复盘%20资料.md', '复盘 资料.md'],
  ['workspace/复盘%20资料.md', '自定义名称.md', '自定义名称.md'],
  ['workspace/100% 完成.md', '阅读资料', '100% 完成.md'],
  ['workspace/原样%2520.md', '阅读资料', '原样%20.md'],
  ['workspace/', '阅读资料', '阅读资料.md'],
  ['https://fixture.invalid/%E8%B5%84%E6%96%99.md', '阅读资料', '阅读资料.md'],
  [undefined, '阅读资料', '阅读资料.md']
])('saves the original bytes with the expected name for %s', async (path, title, filename) => {
  vi.useFakeTimers()
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const link = { href: '', download: '', click: vi.fn() }
  vi.stubGlobal('document', { createElement: () => link })

  triggerTargetDownload({ accountId: 'account', title, path }, '备用文档内容', 'AP+A', 'text/markdown', false, true)

  expect(link.download).toBe(filename)
  expect(link.href).toBe('blob:fixture')
  expect(link.click).toHaveBeenCalledOnce()
  const blob = createUrl.mock.calls[0]?.[0]
  if (!(blob instanceof Blob)) throw new Error('Expected a download Blob')
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([0, 255, 128]))
  vi.runAllTimers()
  expect(revokeUrl).toHaveBeenCalledWith('blob:fixture')
})

it('infers text MIME types for octet-stream code/notebook downloads and renders ipynb cells safely', () => {
  expect(inferMimeFromName('/root/ops/生成平台.ipynb', 'application/octet-stream')).toBe('application/x-ipynb+json')
  expect(inferMimeFromName('/root/ops/run.py', 'application/octet-stream')).toBe('text/plain')
  const md = formatNotebookMarkdown(JSON.stringify({
    cells: [
      { cell_type: 'markdown', source: ['# 标题\n', '说明'] },
      { cell_type: 'code', source: ['print("hello")'] }
    ]
  }))
  expect(md).toContain('# 标题')
  expect(md).toContain('```python\nprint("hello")\n```')
  const html = renderToStaticMarkup(createElement(DocumentMarkdown, {
    target: { ...originalReply, markdown: 'MEDIA:/root/ops/生成平台.ipynb' },
    content: 'MEDIA:/root/ops/生成平台.ipynb',
    onFileLinkClick: () => {}
  }))
  expect(html).toContain('aria-label="打开 生成平台.ipynb"')
  expect(html).toContain('aria-label="下载 生成平台.ipynb"')
})

it('upgrades generic text/plain and octet-stream MIME types from filenames including query/hash suffixes', () => {
  expect(inferMimeFromName('workspace/report.html?raw=1#top', 'text/plain; charset=utf-8')).toBe('text/html')
  expect(inferMimeFromName('workspace/data.csv?v=2', 'text/plain')).toBe('text/csv')
  expect(inferMimeFromName('workspace/data.tsv#sheet', 'application/octet-stream')).toBe('text/tab-separated-values')
  expect(inferMimeFromName('workspace/chart.svg', 'text/plain')).toBe('image/svg+xml')
  expect(inferMimeFromName('workspace/notes.pdf?dl=1', 'application/octet-stream')).toBe('application/pdf')
  expect(inferMimeFromName('workspace/doc.docx', '')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  expect(inferMimeFromName('workspace/sheet.xlsx', 'application/octet-stream')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  expect(inferMimeFromName('workspace/slides.pptx', 'application/octet-stream')).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation')
  expect(inferMimeFromName('workspace/bundle.zip', '')).toBe('application/zip')
  expect(inferMimeFromName('workspace/readme.txt', 'text/plain; charset=utf-8')).toBe('text/plain; charset=utf-8')
})

it('renders notebook outputs (stream, text/plain, error with ANSI stripped, and valid raster images)', () => {
  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const md = formatNotebookMarkdown(JSON.stringify({
    cells: [
      {
        cell_type: 'code',
        source: ['print(1 + 1)'],
        outputs: [
          { output_type: 'stream', text: ['2\n'] },
          { output_type: 'execute_result', data: { 'image/png': [pngB64], 'text/plain': ['<Figure>'] } },
          { output_type: 'display_data', data: { 'text/plain': ['summary ```inline```'] } },
          { output_type: 'error', ename: 'ValueError', evalue: 'bad input', traceback: ['\u001b[31mValueError\u001b[0m: bad input'] }
        ]
      }
    ]
  }))
  expect(md).toContain('**Code [1]**')
  expect(md).toContain('2')
  expect(md).toContain(`![Output](data:image/png;base64,${pngB64})`)
  expect(md).toContain('````text\nsummary ```inline```\n````')
  expect(md).toContain('**Error Output**\n```text\nValueError: bad input\n```')
})

it('parses RFC 4180 CSV/TSV safely and injects strict CSP + zero-privilege sandbox for HTML', () => {
  const table = parseDelimitedTable('\ufeff"Name, Full",Score,Note\r\n"Alice ""A""",98,"line1\nline2"\r\nBob,87,ok\r\n', ',')
  expect(table).toEqual({
    headers: ['Name, Full', 'Score', 'Note'],
    rows: [
      ['Alice "A"', '98', 'line1\nline2'],
      ['Bob', '87', 'ok']
    ],
    truncated: false
  })
  const isolated = buildIsolatedHtmlSrcDoc('<html><head><title>Demo</title></head><body><h1>Hi</h1></body></html>')
  expect(isolated).toContain(`content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'none';"`)
  const htmlTarget: NativeDocumentTarget = {
    accountId: 'acc',
    platformId: 'hermes',
    sessionId: 'sess-1',
    title: 'preview.html',
    html: '<h1>Hello</h1>'
  }
  const canvasHtml = renderToStaticMarkup(createElement(DocumentCanvasPane, {
    target: htmlTarget,
    viewer: {
      targetKey: 'k-html',
      loading: false,
      ready: true,
      error: undefined,
      content: '<h1>Hello</h1>',
      rawBase64: undefined,
      mime: 'text/html',
      byteSize: 14,
      reload: async () => {},
      mode: 'rendered',
      setMode: () => {},
      copied: false,
      copyFailed: false,
      copy: async () => {},
      cleanName: 'preview.html',
      isMarkdown: false,
      isHtml: true,
      isNotebook: false,
      notebookMarkdown: undefined,
      isCsv: false,
      delimitedTable: undefined,
      isSvg: false,
      svgDataUrl: undefined,
      isImage: false,
      isVideo: false,
      isAudio: false,
      isPdf: false,
      binaryBlobUrl: null,
      isUnsupportedBinary: false
    },
    onClose: () => {}
  }))
  expect(canvasHtml).toContain('sandbox=""')
  expect(canvasHtml).toContain('排版')
  expect(canvasHtml).toContain('srcDoc=')

  const csvBodyHtml = renderToStaticMarkup(createElement(DocumentPreviewBody, {
    target: { accountId: 'acc', title: 'data.csv' },
    variant: 'dialog',
    viewer: {
      targetKey: 'k-csv',
      loading: false,
      ready: true,
      error: undefined,
      content: 'col1,col2\nv1,v2',
      rawBase64: undefined,
      mime: 'text/csv',
      byteSize: 15,
      reload: async () => {},
      mode: 'rendered',
      setMode: () => {},
      copied: false,
      copyFailed: false,
      copy: async () => {},
      cleanName: 'data.csv',
      isMarkdown: false,
      isHtml: false,
      isNotebook: false,
      notebookMarkdown: undefined,
      isCsv: true,
      delimitedTable: table,
      isSvg: false,
      svgDataUrl: undefined,
      isImage: false,
      isVideo: false,
      isAudio: false,
      isPdf: false,
      binaryBlobUrl: null,
      isUnsupportedBinary: false
    }
  }))
  expect(csvBodyHtml).toContain('<table')
  expect(csvBodyHtml).toContain('Name, Full')
  expect(csvBodyHtml).toContain('Alice &quot;A&quot;')
})

it('renders structured download card for inline non-previewable binary attachments like docx/zip', () => {
  const html = renderToStaticMarkup(createElement(DocumentPreviewBody, {
    target: {
      accountId: '',
      title: '合同终版.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: 2048,
      dataBase64: 'UEsDBBQAAAAIA'
    },
    variant: 'dialog',
    onDownload: () => {},
    downloadBusy: false,
    viewer: {
      targetKey: 'k-docx',
      loading: false,
      ready: true,
      error: undefined,
      content: '',
      rawBase64: 'UEsDBBQAAAAIA',
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      byteSize: 2048,
      reload: async () => {},
      mode: 'rendered',
      setMode: () => {},
      copied: false,
      copyFailed: false,
      copy: async () => {},
      cleanName: '合同终版.docx',
      isMarkdown: false,
      isHtml: false,
      isNotebook: false,
      notebookMarkdown: undefined,
      isCsv: false,
      delimitedTable: undefined,
      isSvg: false,
      svgDataUrl: undefined,
      isImage: false,
      isVideo: false,
      isAudio: false,
      isPdf: false,
      binaryBlobUrl: null,
      isUnsupportedBinary: true
    }
  }))
  expect(html).toContain('合同终版.docx')
  expect(html).toContain('Word 文档')
  expect(html).toContain('2.0 KB')
  expect(html).toContain('下载文件')
  expect(html).not.toContain('UEsDBBQAAAAIA')
})

it.each([
  ['records.csv', 'application/vnd.ms-excel', 'text/csv'],
  ['records.csv', 'text/plain; charset=gbk', 'text/csv'],
  ['records.csv', 'text/csv; charset=gbk', 'text/csv'],
  ['records.tsv', 'application/vnd.ms-excel; charset=gbk', 'text/tab-separated-values'],
  ['records.md', 'text/plain; charset=gbk', 'text/markdown'],
  ['records.json', 'text/plain; charset=gbk', 'application/json']
])('decodes the actual draft of %s with MIME %s', async (name, type, expectedMime) => {
  const draft = createAttachmentDraft(() => {})
  const bytes = type.includes('gbk') ? Uint8Array.of(0xd6, 0xd0, 44, 56, 52) : '中,84'
  await draft.add([new File([bytes], name, { type })])
  const file = draft.forSend()![0]!
  await expect(loadDocument({ accountId: '', title: file.name, dataBase64: file.dataBase64, mimeType: file.mimeType }))
    .resolves.toMatchObject({ mime: expectedMime, content: '中,84' })
})

it('keeps Excel workbooks binary and never displays invalid CSV bytes as an empty file', async () => {
  const target = { accountId: '', title: 'book.xls', mimeType: 'application/vnd.ms-excel', dataBase64: 'AP+A' }
  await expect(loadDocument(target)).resolves.toMatchObject({ mime: target.mimeType, rawBase64: 'AP+A' })
  await expect(loadDocument({ ...target, title: 'book.csv' })).rejects.toThrow('无法按纯文本预览')
})

it.each([
  ['/project/images/a.png?v=2#figure', '/project/images/a.png'],
  ['images/a.png', '/project/notes/images/a.png'],
  ['/fs/raw/workspace/images/a.png', 'workspace/images/a.png']
])('opens Markdown image %s using the workspace path %s', async (link, expectedPath) => {
  const parent: NativeDocumentTarget = { accountId: 'acc', title: 'notes.md', path: '/project/notes/notes.md', workspaceMode: 'fs' }
  let target: NativeDocumentTarget | undefined
  const nodes = renderInline('![图](' + link + ')', 'image', (path, title) => { target = nestedDocumentTarget(parent, path, title) })
  for (const node of nodes) {
    if (isValidElement<{ onClick: () => void }>(node) && node.type === 'button') node.props.onClick()
  }
  expect(target?.path).toBe(expectedPath)
  const { readHermesWorkspaceBinaryFile } = await import('@/services/hermesChatFile')
  vi.mocked(readHermesWorkspaceBinaryFile).mockResolvedValueOnce({ dataBase64: 'QQ==', mimeType: 'image/png' })
  await loadDocument(target!)
  expect(readHermesWorkspaceBinaryFile).toHaveBeenLastCalledWith('acc', expectedPath, 'fs', undefined)
})

it('loads Hermes HTML without downgrading to text/plain and loads workspace binaries via readHermesWorkspaceBinaryFile', async () => {
  const services = await import('@/services/hermesChatFile')
  const readChat = vi.mocked(services.readHermesChatFile)
  const readWsBin = vi.mocked(services.readHermesWorkspaceBinaryFile)
  readChat.mockResolvedValueOnce({
    dataBase64: btoa('<h1>Report</h1>'),
    mimeType: 'text/html; charset=utf-8',
    filename: 'report.html'
  })
  const chatHtmlDoc = await loadDocument({
    accountId: 'acc',
    platformId: 'hermes',
    sessionId: 'sess-1',
    title: 'report.html', replyId: 'hermes_42',
    path: '/root/.hermes/profiles/mobile/document_cache/report.html'
  })
  expect(readChat).toHaveBeenCalledWith('acc', 'sess-1', '/root/.hermes/profiles/mobile/document_cache/report.html', 'hermes_42')
  expect(chatHtmlDoc.mime).toBe('text/html')
  expect(chatHtmlDoc.content).toBe('<h1>Report</h1>')

  readWsBin.mockResolvedValueOnce({
    dataBase64: 'JVBERi0xLjQ=',
    mimeType: 'application/pdf',
    filename: 'paper.pdf'
  })
  const wsPdfDoc = await loadDocument({
    accountId: 'acc',
    platformId: 'hermes',
    sessionId: 'sess-1',
    title: 'paper.pdf', workspaceMode: 'fs',
    path: 'workspace/paper.pdf?download=0'
  })
  expect(readWsBin).toHaveBeenCalledWith('acc', 'workspace/paper.pdf?download=0', 'fs', 'sess-1')
  expect(wsPdfDoc.mime).toBe('application/pdf')
  expect(wsPdfDoc.rawBase64).toBe('JVBERi0xLjQ=')

  vi.stubGlobal('window', {
    electron: {
      hermes: {
        rpc: vi.fn(async () => ({
          ok: true,
          data: { path: 'workspace/blob.dat', text: '', binary: true, byteSize: 12, language: '', mimeType: 'application/octet-stream', truncated: false }
        }))
      }
    }
  })
  readWsBin.mockResolvedValueOnce({
    dataBase64: 'AQID',
    mimeType: 'application/octet-stream',
    filename: 'blob.dat'
  })
  const fallbackDoc = await loadDocument({
    accountId: 'acc',
    platformId: 'hermes',
    workspaceMode: 'managed',
    title: 'blob.dat',
    path: 'workspace/blob.dat'
  })
  expect(readWsBin).toHaveBeenCalledWith('acc', 'workspace/blob.dat', 'managed', undefined)
  expect(fallbackDoc.rawBase64).toBe('AQID')
})

it.each(['fs', 'managed'] as const)('keeps the %s workspace when following a relative Markdown file link', async (mode) => {
  const target = nestedDocumentTarget({
    accountId: 'acc', platformId: 'hermes', title: 'Readme', path: 'notes%20archive/README.md', workspaceMode: mode
  }, './details%20A%2520B.pdf', 'Details')
  const { readHermesWorkspaceBinaryFile } = await import('@/services/hermesChatFile')
  vi.mocked(readHermesWorkspaceBinaryFile).mockResolvedValue({ dataBase64: 'QQ==', mimeType: 'application/pdf' })
  await expect(loadDocument(target)).resolves.toMatchObject({ mime: 'application/pdf', rawBase64: 'QQ==' })
  expect(readHermesWorkspaceBinaryFile).toHaveBeenCalledWith('acc', 'notes%20archive/details A%20B.pdf', mode, undefined)
})

it('bounds wide, long and large-cell delimited previews while preserving normal quoted fields', () => {
  const wideRow = Array.from({ length: 250 }, (_, i) => String(i)).join(',')
  const table = parseDelimitedTable(Array(600).fill(wideRow).join('\n'), ',')
  expect(table?.headers).toHaveLength(32)
  expect(table?.rows).toHaveLength(200)
  expect(table?.rows.every(row => row.length <= 32)).toBe(true)
  expect(table?.truncated).toBe(true)
  const longCell = parseDelimitedTable('header\n"' + 'a'.repeat(600000) + '"', ',')
  expect(longCell?.rows[0]?.[0]).toHaveLength(4096)
  expect(longCell?.truncated).toBe(true)
})

it('rejects opaque chat paths without falling back to workspace access', async () => {
  const rpc = vi.fn()
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  await expect(loadDocument({ accountId: 'acct', platformId: 'hermes', sessionId: 'session', replyId: 'hermes_12',
    title: 'Unexpected', path: 'unlisted/notes.txt' })).rejects.toThrow()
  expect(rpc).not.toHaveBeenCalled()
})

it('recognizes current-directory Markdown links and keeps parent-directory links inactive', () => {
  const html = renderToStaticMarkup(createElement(DocumentMarkdown, {
    target: { accountId: 'acc', title: 'README.md', path: 'notes/README.md', workspaceMode: 'managed' },
    content: '[Details](./details.pdf) [Parent](../details.pdf)', onFileLinkClick: () => {}
  }))
  expect(html).toContain('📄 Details</button>')
  expect(html).not.toContain('📄 Parent')
})

it('places the HTML preview policy ahead of all source markup and retains the document body', () => {
  const input = '<!-- a document has a <head> --><html><head><title>Report</title></head><body><p>Results</p></body></html>'
  const result = buildIsolatedHtmlSrcDoc(input)
  expect(result).toMatch(/^<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"/)
  expect(result.endsWith(input)).toBe(true)
})

it('preserves explicit empty records at the end of a CSV preview', () => {
  const table = parseDelimitedTable('a,b\r\n1,2\r\n,\r\n"",""\r\n', ',')
  expect(table).toEqual({ headers: ['a', 'b'], rows: [['1', '2'], ['', ''], ['', '']], truncated: false })
  expect(parseDelimitedTable('a,b\r\n', ',')?.rows).toEqual([])
})

it('keeps truncated workspace text previews without downloading the full binary file and renders a download notice', async () => {
  const services = await import('@/services/hermesChatFile')
  const readWsBin = vi.mocked(services.readHermesWorkspaceBinaryFile)
  readWsBin.mockClear()

  vi.stubGlobal('window', {
    electron: {
      hermes: {
        rpc: vi.fn(async () => ({
          ok: true,
          data: {
            path: 'workspace/huge.log',
            text: 'line 1\nline 2\n',
            binary: false,
            byteSize: 12 * 1024 * 1024,
            language: 'text',
            mimeType: 'text/plain',
            truncated: true
          }
        }))
      }
    }
  })

  const doc = await loadDocument({
    accountId: 'acc',
    platformId: 'hermes',
    workspaceMode: 'fs',
    title: 'huge.log',
    path: 'workspace/huge.log'
  })

  expect(readWsBin).not.toHaveBeenCalled()
  expect(doc).toMatchObject({
    content: 'line 1\nline 2\n',
    mime: 'text/plain',
    byteSize: 12 * 1024 * 1024,
    truncated: true
  })

  const { DocumentPreviewBody } = await import('./NativeDocumentDialog')
  const truncatedHtml = renderToStaticMarkup(createElement(DocumentPreviewBody, {
    target: { accountId: 'acc', platformId: 'hermes', workspaceMode: 'fs', title: 'huge.log', path: 'workspace/huge.log' },
    variant: 'dialog',
    onDownload: () => {},
    viewer: {
      targetKey: 'k1',
      loading: false,
      ready: true,
      error: undefined,
      content: 'line 1\nline 2\n',
      rawBase64: undefined,
      mime: 'text/plain',
      byteSize: 12 * 1024 * 1024,
      truncated: true,
      reload: async () => {},
      mode: 'rendered',
      setMode: () => {},
      copied: false,
      copyFailed: false,
      copy: async () => {},
      cleanName: 'workspace/huge.log',
      isMarkdown: false,
      isHtml: false,
      isNotebook: false,
      notebookMarkdown: undefined,
      isCsv: false,
      delimitedTable: undefined,
      isSvg: false,
      svgDataUrl: undefined,
      isImage: false,
      isVideo: false,
      isAudio: false,
      isPdf: false,
      binaryBlobUrl: null,
      isUnsupportedBinary: false
    }
  }))
  expect(truncatedHtml).toContain('data-truncated-preview-notice')
  expect(truncatedHtml).toContain('预览内容可能不完整')
  expect(truncatedHtml).toContain('下载完整文件')
  expect(truncatedHtml).toContain('line 1')

  const errorHtml = renderToStaticMarkup(createElement(DocumentPreviewBody, {
    target: { accountId: 'acc', platformId: 'hermes', workspaceMode: 'managed', title: 'big.json', path: 'workspace/big.json' },
    variant: 'dialog',
    onDownload: () => {},
    viewer: {
      targetKey: 'k2',
      loading: false,
      ready: false,
      error: '文件较大，无法直接预览，请下载查看完整文件',
      content: '',
      rawBase64: undefined,
      mime: '',
      byteSize: undefined,
      truncated: false,
      reload: async () => {},
      mode: 'rendered',
      setMode: () => {},
      copied: false,
      copyFailed: false,
      copy: async () => {},
      cleanName: 'workspace/big.json',
      isMarkdown: false,
      isHtml: false,
      isNotebook: false,
      notebookMarkdown: undefined,
      isCsv: false,
      delimitedTable: undefined,
      isSvg: false,
      svgDataUrl: undefined,
      isImage: false,
      isVideo: false,
      isAudio: false,
      isPdf: false,
      binaryBlobUrl: null,
      isUnsupportedBinary: false
    }
  }))
  expect(errorHtml).toContain('文件较大，无法直接预览，请下载查看完整文件')
  expect(errorHtml).toContain('下载完整文件')

  // Non-downloadable workspace targets (e.g. file:// URI or missing path) must NOT show a Download button on error.
  for (const invalidTarget of [
    { accountId: 'acc', platformId: 'hermes', workspaceMode: 'fs' as const, title: 'bad', path: 'file:///etc/passwd' },
    { accountId: 'acc', platformId: 'hermes', workspaceMode: 'managed' as const, title: 'empty', path: undefined }
  ]) {
    const invalidErrorHtml = renderToStaticMarkup(createElement(DocumentPreviewBody, {
      target: invalidTarget,
      variant: 'dialog',
      onDownload: () => {},
      downloadBusy: true,
      viewer: {
        targetKey: 'k3',
        loading: false,
        ready: false,
        error: '此引用不是可读取的网关文件路径',
        content: '',
        rawBase64: undefined,
        mime: '',
        byteSize: undefined,
        truncated: false,
        reload: async () => {},
        mode: 'rendered',
        setMode: () => {},
        copied: false,
        copyFailed: false,
        copy: async () => {},
        cleanName: '',
        isMarkdown: false,
        isHtml: false,
        isNotebook: false,
        notebookMarkdown: undefined,
        isCsv: false,
        delimitedTable: undefined,
        isSvg: false,
        svgDataUrl: undefined,
        isImage: false,
        isVideo: false,
        isAudio: false,
        isPdf: false,
        binaryBlobUrl: null,
        isUnsupportedBinary: false
      }
    }))
    expect(invalidErrorHtml).toContain('此引用不是可读取的网关文件路径')
    expect(invalidErrorHtml).not.toContain('下载完整文件')
    expect(invalidErrorHtml).not.toContain('下载中…')
  }
})

it('strips query and hash from non-HTTP nestedDocumentTarget paths while preserving presentation and HTTP URLs', () => {
  const parent: NativeDocumentTarget = {
    accountId: 'acc',
    platformId: 'hermes',
    title: 'README.md',
    path: 'notes/README.md',
    workspaceMode: 'fs',
    presentation: 'pane'
  }
  const localNested = nestedDocumentTarget(parent, './guide.md?raw=1#intro', 'Guide')
  expect(localNested.path).toBe('notes/guide.md')
  expect(localNested.presentation).toBe('pane')

  const httpNested = nestedDocumentTarget(parent, 'https://example.com/doc?a=1#top', 'Remote')
  expect(httpNested.path).toBe('https://example.com/doc?a=1#top')
})

it('decouples right-pane presentation from replyId and hides collapse button on modal targets', () => {
  expect(isPaneDocumentTarget({ presentation: 'pane', replyId: undefined })).toBe(true)
  expect(isPaneDocumentTarget({ presentation: 'modal', replyId: 'hermes_1' })).toBe(false)
  expect(isPaneDocumentTarget({ replyId: 'hermes_1' })).toBe(true)
  expect(isPaneDocumentTarget({ replyId: undefined })).toBe(false)
  expect(isPaneDocumentTarget(null)).toBe(false)
})

it('registers onDownloadResult before clicking anchor and cleans up on click throw in triggerTargetDownload', () => {
  vi.useFakeTimers()
  const unsubscribe = vi.fn()
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:sync-test')
  let listener: ((result: { url: string; state: string }) => void) | undefined
  vi.stubGlobal('window', {
    electron: {
      muse: {
        onDownloadResult: (cb: (result: { url: string; state: string }) => void) => {
          listener = cb
          return unsubscribe
        }
      }
    }
  })

  // Case 1: synchronous download result fired inside click()
  vi.stubGlobal('document', {
    createElement: () => ({
      href: '',
      download: '',
      click() {
        expect(listener).toBeDefined()
        listener?.({ url: this.href, state: 'completed' })
      }
    })
  })
  triggerTargetDownload({ accountId: 'acc', title: 'doc.md' }, '# hi', undefined, 'text/markdown', false, true)
  expect(unsubscribe).toHaveBeenCalledTimes(1)
  expect(revokeUrl).toHaveBeenCalledWith('blob:sync-test')

  // Case 2: click() throws -> cleans up immediately
  unsubscribe.mockClear()
  revokeUrl.mockClear()
  vi.stubGlobal('document', {
    createElement: () => ({
      href: '',
      download: '',
      click() {
        throw new Error('click blocked')
      }
    })
  })
  expect(() =>
    triggerTargetDownload({ accountId: 'acc', title: 'doc.md' }, '# hi', undefined, 'text/markdown', false, true)
  ).toThrow('click blocked')
  expect(unsubscribe).toHaveBeenCalledTimes(1)
  expect(revokeUrl).toHaveBeenCalledWith('blob:sync-test')
})
