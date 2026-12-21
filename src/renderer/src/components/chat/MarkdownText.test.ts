import { createElement } from 'react'
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { hermesStudyMarkdownPath, hermesStudyFileReferences, hasHermesStudyFileReference } from '@shared/hermesChatImages'
import type { ChatMessage } from '@/types'
import { formatHermesImageDirectives, MarkdownPreview, MarkdownText } from './MarkdownText'
import { MediaPreview, UserAttachmentItem } from './MediaPreview'
import { MessageBubble } from './MessageBubble'
import { isDangerousUrlScheme, parseMarkdownBlocks, parseMarkdownBlocksCached, renderInline, type MarkdownParseCache } from './markdownRenderer'
import { mergePersistedWorkspace } from '@/store/botStorePersistence'
import { useBotStore } from '@/store/botStore'

it('shows emphasis and link labels in a sidebar preview without mounting links or media', () => {
  const text = '## **第 8 题**\n写好了。[错题记录](workspace/notes.md) ![分析图](https://example.test/chart.png) `x` *提示*'
  const html = renderToStaticMarkup(createElement(MarkdownPreview, { text }))
  expect(html).toContain('<strong class="font-normal">')
  expect(html).toContain('>第 8 题</strong>')
  expect(html).toContain('写好了。错题记录 分析图')
  expect(html).toContain('>x</code>')
  expect(html).toContain('>提示</em>')
  expect(html).not.toMatch(/\*\*|##|workspace\/|https:\/\/|<(?:img|a|button)\b/)
})

it('renders strong text containing a single star, triple emphasis and bullet-only lists', () => {
  const render = (text: string) => renderToStaticMarkup(createElement(MarkdownText, { text }))
  expect(render('**2 * 3**')).toContain('>2 * 3</strong>')
  expect(render('***both***')).toMatch(/<strong[^>]*><em[^>]*>both<\/em><\/strong>/)
  expect(render('• first\n• second').match(/<li\b/g)).toHaveLength(2)
})

it('renders inline and multiline LaTeX while preserving prices and code', async () => {
  const source = [
    String.raw`行内 $x^2$ 与 \(\frac{1}{2}\)，价格 $5 和 $10`,
    String.raw`\[`, String.raw`\begin{aligned}`, String.raw`a &= b \\`, String.raw`c &= d`, String.raw`\end{aligned}`, String.raw`\]`,
    '```txt', '$skip$', '```', '内联 `$code$`',
    '$$', String.raw`\sum_{i=1}^n i`, '$$'
  ].join('\n')
  const stream = await renderToReadableStream(createElement(MarkdownText, { text: source }))
  await stream.allReady
  const html = await new Response(stream).text()
  expect(html.match(/class="katex"/g)).toHaveLength(4)
  expect(html.match(/class="katex-display"/g)).toHaveLength(2)
  expect(html).toContain('$5 和 $10')
  expect(html).toContain('$skip$')
  expect(html).toContain('$code$')
})

it('scrolls wide formulas at the wrapper without clipping underbrace annotations inside KaTeX', async () => {
  const formula = String.raw`\underbrace{\sigma_{环}\sin^2\theta+\sigma_{轴}\cos^2\theta}_{\text{焊缝实际承受的拉应力}}`
  const text = ['$$' + formula + '$$', '行内 $' + formula + '$'].join('\n\n')
  const stream = await renderToReadableStream(createElement(MarkdownText, { text }))
  await stream.allReady
  const html = await new Response(stream).text()
  const display = html.match(/<span class="([^"]+)"><span class="katex-display">/)?.[1]?.split(' ')
  const inline = html.match(/<span class="([^"]*inline-block[^"]*)"><span class="katex">/)?.[1]?.split(' ')
  const scroll = ['max-w-full', 'overflow-x-auto']
  expect(display).toEqual(expect.arrayContaining([...scroll, 'block']))
  expect(inline).toEqual(expect.arrayContaining([...scroll, expect.stringMatching(/^py-\[/)]))

  const { readFileSync } = await vi.importActual<{ readFileSync(path: URL, encoding: 'utf8'): string }>('node:fs')
  const css = readFileSync(new URL('../../styles/globals.css', import.meta.url), 'utf8')
  const displayRule = css.match(/\.chat-md \.katex-display\s*\{([^}]+)\}/)?.[1]
  expect(displayRule).toContain('width: max-content')
  expect(displayRule).toContain('min-width: 100%')
  expect(displayRule).not.toMatch(/overflow/)
})

it('does not render an unclosed delimiter or an external image command', () => {
  const source = String.raw`<text> $unfinished and \(\includegraphics{https://example.test/image.png}\)`
  const html = renderToStaticMarkup(createElement(MarkdownText, { text: source }))
  expect(html).toContain('$unfinished')
  expect(html).not.toContain('<img')
})

it('renders public HTTPS pictures and recognizes session image directives outside code', () => {
  const source = [
    '![Plot](https://example.test/result.png)', 'MEDIA: /workspace/chart (1).png',
    '```text', 'MEDIA: /workspace/code.png', '```',
    'MEDIA: /workspace/../secret.png'
  ].join('\n')
  const prepared = formatHermesImageDirectives(source)
  expect(prepared).toContain('![图片](/workspace/chart %281%29.png)')
  expect(prepared).toContain('MEDIA: /workspace/code.png')
  expect(prepared).toContain('MEDIA: /workspace/../secret.png')
  const html = renderToStaticMarkup(createElement(MarkdownText, {
    text: source, hermesImages: { accountId: 'fake', sessionId: 'old' }
  }))
  expect(html).toContain('src="https://example.test/result.png"')
  expect(html).toContain('referrerPolicy="no-referrer"')
  expect(html).toContain('加载图片…')
  expect(html).not.toContain('src="/workspace/')
})

it('keeps literal content in tilde and longer backtick fences', () => {
  const source = ['~~~~text', '   two spaces  ', '~~~', '[[hatch_widget:example]]', '~~~~',
    '````markdown', '```javascript', '  const x = 1', '```', '````'].join('\n')
  const html = renderToStaticMarkup(createElement(MarkdownText, { text: source }))
  expect(html.match(/aria-label="复制代码"/g)).toHaveLength(2)
  expect(html).toContain('   two spaces  \n~~~\n[[hatch_widget:example]]')
  expect(html).toContain('```javascript\n  const x = 1\n```')
})

it('inherits bubble contrast colors for bold, headings, and links on colored user bubbles', () => {
  const source = '### 选择第4题\n- **首做情况**：参考 `ln x` 与 [题解](https://example.test/sol)'
  const html = renderToStaticMarkup(createElement(MarkdownText, { text: source, contrastBubble: true }))
  expect(html).not.toContain('text-ink')
  expect(html).not.toContain('text-accent-600')
  expect(html).toContain('<strong class="font-semibold">')
  expect(html).toContain('text-inherit underline')
})

it('renders scratch ZIP and upload directives as download buttons while preserving code examples', () => {
  const source = '/root/.hermes/cache/scratch/grok-bot-ios.KpH5gZ/Grok-Bot-iOS-UI.zip'
  const text = ['打包好了', 'MEDIA:' + source, 'MEDIA: "uploads/笔记 (1).pdf"',
    '~~~', 'MEDIA:' + source, '~~~', 'MEDIA:uploads/%2e%2e/private'].join('\n')
  const html = renderToStaticMarkup(createElement(MarkdownText, {
    text, hermesImages: { accountId: 'fake', sessionId: 'old', onOpenFile: () => {} }
  }))
  expect(html).toContain('aria-label="打开 Grok-Bot-iOS-UI.zip"')
  expect(html).toContain('aria-label="下载 Grok-Bot-iOS-UI.zip"')
  expect(html).toContain('aria-label="打开 笔记 (1).pdf"')
  expect(html).toContain('aria-label="下载 笔记 (1).pdf"')
  expect(html.split(source)).toHaveLength(2)
  expect(html).toContain('MEDIA:uploads/%2e%2e/private')
})

it('renders a single numbered item at the beginning as an ordered list', () => {
  const html = renderToStaticMarkup(createElement(MarkdownText, { text: '1. Item' }))
  expect(html).toContain('<ol')
  expect(html).toMatch(/<li[^>]*>.*Item/)
})

it('keeps escaped pipes in their cells and preserves the following column', () => {
  const text = String.raw`| First | Second |
| --- | --- |
| a\|b | c |
| a\\| d |
| a\\\|b | e |`
  const html = renderToStaticMarkup(createElement(MarkdownText, { text }))
  expect([...html.matchAll(/<td\b[^>]*>(.*?)<\/td>/g)].map(match => match[1]))
    .toEqual(['a|b', 'c', String.raw`a\\`, 'd', String.raw`a\\|b`, 'e'])
})

it('preserves the first ordered-list marker including zero', () => {
  for (const start of [0, 3]) {
    const html = renderToStaticMarkup(createElement(MarkdownText, { text: `${start}. A\n1. B` }))
    expect(html).toMatch(new RegExp(`<ol\\b[^>]* start="${start}"`))
    expect(html.match(/<li\b/g)).toHaveLength(2)
  }
})

it('keeps balanced and escaped parentheses in link destinations', () => {
  const text = String.raw`[A](https://example.test/F_(a(b)))、[B](https://example.test/b\)c) [C](https://example.test/c)`
  const html = renderToStaticMarkup(createElement(MarkdownText, { text }))
  expect([...html.matchAll(/href="([^"]+)"/g)].map(match => match[1])).toEqual([
    'https://example.test/F_(a(b))', 'https://example.test/b)c', 'https://example.test/c'
  ])
  expect(renderToStaticMarkup(createElement(MarkdownPreview, { text }))).toBe('A、B C')
})


const studyFolder = '/root/study/materials/复盘/'
const studyNames = ['807第二次大复盘｜70分钟讲课单.md', '807第二次大复盘｜11–21–11–30.md']
const studyZip = studyFolder + '模拟复盘_课堂资料包.zip'
const fileSpan = (path: string) => '`' + path + '`'

it('renders the two backtick study files on the assistant reply and preserves their exact spellings', () => {
  const names = [...studyNames, '807第二次大复盘 | 11-21-11-30.md']
  const paths = names.map(name => studyFolder + name)
  const text = paths.map((path, i) => (i + 1) + '. ' + fileSpan(path)).join('\n')
  const render = (sessionId: string, assistant = true) => renderToStaticMarkup(createElement(MarkdownText, {
    text, hermesImages: { accountId: 'fixture', sessionId }, assistantMessageId: assistant ? 'reply' : undefined
  }))
  const html = render('stored')
  expect(hermesStudyFileReferences(text)).toEqual(paths)
  for (const name of names) expect(html).toContain('aria-label="下载 ' + name + '"')
  expect(render('draft_pending')).not.toContain('aria-label="下载 ')
  expect(render('stored', false)).not.toContain('aria-label="下载 ')
  expect(html).not.toMatch(/<a\b|file:\/\//i)
})

it('accepts ordinary Markdown paths in the shared study directory without changing their spelling', () => {
  const path = studyFolder + studyNames[0]
  expect(hermesStudyMarkdownPath(path)).toBe(path)
  expect(hermesStudyMarkdownPath('/root/study/math/a.md')).toBe('/root/study/math/a.md')
  expect(hasHermesStudyFileReference(fileSpan(path), path.replace('｜', '|'))).toBe(false)
  for (const source of ['/etc/config.md', 'file://' + path, path + '.png', path + '?raw=true', '/root/study/.private/a.md',
    studyFolder + '../a.md', studyFolder + '.keys/a.md', studyFolder + 'a//b.md', studyFolder + 'a%252fb.md',
    studyFolder + 'a%2fb.md', studyFolder + 'a\\b.md', studyFolder + 'x\u202ey.md']) {
    expect(hermesStudyMarkdownPath(source)).toBeUndefined()
  }
})

it('renders explicit study ZIPs as download cards from stored assistant replies', () => {
  const rootZip = '/root/study/补充材料.zip'
  const text = '压缩包已打好。\nMEDIA:' + studyZip + '\nMEDIA: <' + rootZip + '>'
  const render = (sessionId: string, assistantMessageId?: string) => renderToStaticMarkup(createElement(MarkdownText, {
    text, hermesImages: { accountId: 'fixture', sessionId }, assistantMessageId
  }))
  const html = render('stored', 'assistant')
  expect(hermesStudyFileReferences(text)).toEqual([studyZip, rootZip])
  expect(html).toContain('aria-label="下载 模拟复盘_课堂资料包.zip"')
  expect(html).toContain('aria-label="下载 补充材料.zip"')
  expect(html).not.toContain('MEDIA:')
  expect(render('stored')).toContain('MEDIA:')
  expect(render('draft_pending', 'assistant')).toContain('MEDIA:')
})

it('renders assistant MEDIA directives for any safe server file (e.g. .ipynb, .pdf) with both preview and download actions', () => {
  const ipynb = '/root/ops/creative-studio-bootstrap/生成平台.ipynb'
  const studyPdf = '/root/study/materials/notes.pdf'
  const text = ['已经准备好，点击即可预览或下载：', 'MEDIA:' + ipynb, 'MEDIA:' + studyPdf].join('\n')
  const render = (sessionId: string, assistantMessageId?: string, onFileLinkClick?: (p: string, l: string) => void) =>
    renderToStaticMarkup(createElement(MarkdownText, {
      text, hermesImages: { accountId: 'fixture', sessionId }, assistantMessageId, onFileLinkClick
    }))
  const html = render('stored', 'assistant', () => {})
  expect(hermesStudyFileReferences(text)).toEqual([ipynb, studyPdf])
  expect(html).toContain('aria-label="打开 生成平台.ipynb"')
  expect(html).toContain('aria-label="下载 生成平台.ipynb"')
  expect(html).toContain('aria-label="打开 notes.pdf"')
  expect(html).toContain('aria-label="下载 notes.pdf"')
  expect(html).not.toContain('MEDIA:')
  expect(render('stored')).toContain('MEDIA:')
  expect(render('draft_pending', 'assistant')).toContain('MEDIA:')
  const draftGatewayHtml = renderToStaticMarkup(createElement(MarkdownText, {
    text: 'MEDIA:/root/.hermes/cache/scratch/a/b.zip',
    hermesImages: { accountId: 'fixture', sessionId: 'draft_pending' },
    onFileLinkClick: () => {}
  }))
  expect(draftGatewayHtml).toMatch(/<button[^>]*disabled=""[^>]*aria-label="下载 b\.zip"/)
  expect(draftGatewayHtml).not.toContain('aria-label="打开 b.zip"')
  const workspaceAndHttpsHtml = renderToStaticMarkup(createElement(MarkdownText, {
    text: 'MEDIA:workspace/reports/summary.pdf\nMEDIA:https://example.com/demo.mp4',
    hermesImages: { accountId: 'fixture', sessionId: 'stored' },
    onFileLinkClick: () => {}
  }))
  expect(workspaceAndHttpsHtml).toContain('aria-label="打开 summary.pdf"')
  expect(workspaceAndHttpsHtml).toContain('aria-label="下载 summary.pdf"')
  expect(workspaceAndHttpsHtml).toContain('aria-label="打开 demo.mp4"')
  const draftWorkspaceHtml = renderToStaticMarkup(createElement(MarkdownText, {
    text: 'MEDIA:workspace/reports/summary.pdf',
    hermesImages: { accountId: 'fixture', sessionId: 'draft_pending' },
    onFileLinkClick: () => {}
  }))
  expect(draftWorkspaceHtml).toMatch(/<button[^>]*disabled=""[^>]*aria-label="下载 summary\.pdf"/)
  expect(draftWorkspaceHtml).not.toContain('aria-label="打开 summary.pdf"')
})

it('leaves study ZIP and server MEDIA paths in examples, other formats and disallowed dotfiles/directories as text', () => {
  const directive = 'MEDIA:' + studyZip
  const examples = [
    studyZip, fileSpan(studyZip), '示例：' + directive, '```text\n' + directive + '\n```', '    ' + directive,
    '[显示摘要](https://example.test/\n' + directive + '\n)', '$$\n' + directive + '\n$$',
    '[[hatch_widget:example]]' + directive, 'MEDIA:/root/study/materials/../notes.zip',
    'MEDIA:/root/study/materials/.private/notes.zip', 'MEDIA:/root/study/materials/a%2fb.zip',
    'MEDIA:/root/ops/%252e%252e/secret', 'MEDIA:/root/.ssh/id_rsa', 'MEDIA:/root/.env',
    'MEDIA:/root/study/notes.zip?raw=true', 'MEDIA:/root/ops/'
  ]
  for (const text of examples) {
    expect(hermesStudyFileReferences(text)).toEqual([])
    expect(renderToStaticMarkup(createElement(MarkdownText, { text, assistantMessageId: 'reply',
      hermesImages: { accountId: 'fixture', sessionId: 'stored' } }))).not.toContain('aria-label="下载 ')
  }
})

it('keeps fenced and unquoted examples out of study file authorization and rendering', () => {
  const path = studyFolder + studyNames[0]
  const text = ['~~~sh', fileSpan(path), '~~~', '    ' + fileSpan(path), 'a literal: ' + path,
    'double: ' + fileSpan(fileSpan(path)), 'escaped: ' + String.fromCharCode(92) + fileSpan(path)].join('\n')
  expect(hermesStudyFileReferences(text)).toEqual([])
  const html = renderToStaticMarkup(createElement(MarkdownText, { text, hermesImages: { accountId: 'fixture', sessionId: 's' },
    assistantMessageId: 'm' }))
  expect(html).not.toContain('aria-label="下载 ')
})


it('does not authorize hidden link destinations, widgets or math as study file references', () => {
  const path = studyFolder + studyNames[0]
  const cited = fileSpan(path)
  const examples = [
    '[显示摘要](https://example.test/' + cited + ')',
    '![图](https://example.test/nested(' + cited + '))',
    '[跨行目的地](https://example.test/\n' + cited + ')',
    '[[hatch_widget:' + cited + ']]',
    '公式：$\\phantom{' + cited + '}$',
    '~~~text\n' + cited + '\n~~~'
  ]
  for (const source of examples) {
    expect(hasHermesStudyFileReference(source, path)).toBe(false)
    expect(renderToStaticMarkup(createElement(MarkdownText, { text: source, assistantMessageId: 'message',
      hermesImages: { accountId: 'account', sessionId: 'session' } }))).not.toContain('aria-label="下载 ')
  }
  expect(hermesStudyFileReferences(examples[0] + ' 完成后请看 ' + cited)).toEqual([path])
})

it('supports double-backtick code, recursive emphasis/strike, balanced bare URLs, semantic headings and disabled task checkboxes', () => {
  const source = [
    '# 主标题',
    '### 三级标题',
    '行内 ``double `tick` code`` 与 *斜体 **加粗** 和 `x`*，还有 ~~删除 **重点** `y` 与 a~b~~',
    '括号链接：(https://example.test/F_(a(b))). 中文句末：https://example.test/doc，下一句',
    '- [x] 已完成任务',
    '- [ ] 待办任务'
  ].join('\n')
  const html = renderToStaticMarkup(createElement(MarkdownText, { text: source }))
  expect(html).toContain('<h1 class="md-heading')
  expect(html).toContain('<h3 class="md-heading')
  expect(html).toContain('>double `tick` code</code>')
  expect(html).toMatch(/<em class="italic">斜体 <strong[^>]*>加粗<\/strong> 和 <code[^>]*>x<\/code><\/em>/)
  expect(html).toMatch(/<del[^>]*>删除 <strong[^>]*>重点<\/strong> <code[^>]*>y<\/code> 与 a~b<\/del>/)
  expect(html).toContain('href="https://example.test/F_(a(b))"')
  expect(html).toContain('href="https://example.test/doc"')
  expect(html).toContain('). 中文句末：')
  expect(html).toContain('，下一句')
  expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*disabled=""[^>]*aria-label="已完成任务"/)
  expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*disabled=""[^>]*aria-label="待办任务"/)
})

it('produces identical blocks during incremental streaming cache updates including unclosed math with blank lines', () => {
  const full = [
    '# Title',
    '',
    '```ts',
    'const x = 1',
    '```',
    '',
    '$$',
    'a = 1',
    '',
    'b = 2',
    '$$',
    '',
    'tail paragraph'
  ].join('\n')
  let cache: MarkdownParseCache | undefined
  for (let len = 1; len <= full.length; len++) {
    const prefix = full.slice(0, len)
    const next = parseMarkdownBlocksCached(prefix, false, undefined, cache)
    cache = next.cache
    expect(next.blocks).toEqual(parseMarkdownBlocks(prefix, false, undefined))
  }
})

it('blocks dangerous URL schemes in links, images and backtick file spans while accepting extended file types', () => {
  const clicked: string[] = []
  const source = [
    '[bad1](javascript:alert(1).md)',
    '[bad2](vbscript:msgbox(1).png)',
    '[bad3](file:///etc/passwd.md)',
    '[bad4](data:text/html,<script>alert(1)</script>.png)',
    '![badimg](javascript:alert(1).png)',
    '![badfile](file:///etc/passwd.png)',
    '`javascript:alert(1).md`',
    '`../secret.md`',
    '`.env.json`',
    '`www.example.md`',
    '`example.com/report.md`',
    '`workspace/复盘 材料 (2026).docx`',
    '`表格.xlsx` `幻灯片.pptx` `图表.svg` `音频.mp3` `视频.mp4` `数据.tsv` `配置.toml` `日志.log`',
    '[查看表格](workspace/指标.csv?v=1)'
  ].join('\n')
  const html = renderToStaticMarkup(createElement(MarkdownText, {
    text: source,
    onFileLinkClick: (path) => clicked.push(path)
  }))
  expect(html).not.toMatch(/href="javascript:|href="vbscript:|href="file:|href="data:text\/html/i)
  expect(html).not.toMatch(/<img[^>]*src="(?:javascript:|file:|data:text\/html)/i)
  expect(html).not.toContain('title="点击原生打开预览">javascript:alert(1).md')
  expect(html).not.toContain('title="点击原生打开预览">../secret.md')
  expect(html).not.toContain('title="点击原生打开预览">.env.json')
  expect(html).not.toContain('title="点击原生打开预览">www.example.md')
  expect(html).not.toContain('title="点击原生打开预览">example.com/report.md')
  for (const okFile of ['workspace/复盘 材料 (2026).docx', '表格.xlsx', '幻灯片.pptx', '图表.svg', '音频.mp3', '视频.mp4', '数据.tsv', '配置.toml', '日志.log']) {
    expect(html).toContain(`>${okFile}</button>`)
  }
  expect(html).toContain('📄 查看表格</button>')
})

it('supports safe MEDIA directives inside lists and blockquotes without weakening study scope checks', () => {
  const source = [
    '- MEDIA: workspace/reports/list-item.pdf',
    '1. MEDIA: /root/.hermes/cache/scratch/a/ordered.zip',
    '> 说明文字',
    '> MEDIA: workspace/quote.csv',
    '    MEDIA: /workspace/indented.png'
  ].join('\n')
  const formatted = formatHermesImageDirectives('- MEDIA: /workspace/a.png\n> MEDIA: /workspace/b.png\n    MEDIA: /workspace/c.png')
  expect(formatted).toContain('- ![图片](/workspace/a.png)')
  expect(formatted).toContain('> ![图片](/workspace/b.png)')
  expect(formatted).toContain('    MEDIA: /workspace/c.png')

  const authorizedHtml = renderToStaticMarkup(createElement(MarkdownText, {
    text: source,
    hermesImages: { accountId: 'acc', sessionId: 'sess-1' },
    assistantMessageId: 'hermes_9',
    onFileLinkClick: () => {}
  }))
  expect(authorizedHtml).toContain('aria-label="打开 list-item.pdf"')
  expect(authorizedHtml).toContain('aria-label="下载 list-item.pdf"')
  expect(authorizedHtml).toContain('aria-label="打开 ordered.zip"')
  expect(authorizedHtml).toContain('aria-label="下载 ordered.zip"')
  expect(authorizedHtml).toContain('aria-label="打开 quote.csv"')
  expect(authorizedHtml).toContain('aria-label="下载 quote.csv"')

  const unauthorizedHtml = renderToStaticMarkup(createElement(MarkdownText, {
    text: '> MEDIA: /root/study/807/复盘.zip',
    hermesImages: { accountId: 'acc', sessionId: 'sess-1' }
  }))
  expect(unauthorizedHtml).not.toContain('aria-label="下载 复盘.zip"')
  expect(unauthorizedHtml).toContain('MEDIA: /root/study/807/复盘.zip')
})

it('renders Markdown and file cards for outgoing and bot-relay MessageBubbles and preserves MediaPreview/UserAttachment actions', () => {
  const apiKeyMine: ChatMessage = {
    id: 'msg_1',
    botId: 'b1',
    accountId: 'acc-1',
    role: 'user',
    text: '请看 **重点** 与 [文档](https://example.test/doc) 及 `workspace/notes.md`',
    createdAt: 1_700_000_000_000,
    delivery: 'sent'
  }
  const apiKeyMineHtml = renderToStaticMarkup(createElement(MessageBubble, {
    message: apiKeyMine,
    botPlatform: 'hermes',
    hasHermesFace: false,
    botActiveSessionId: 'sess-1',
    isFirstInRun: true,
    isLastInRun: true
  }))
  expect(apiKeyMineHtml).toContain('<strong class="font-semibold">重点</strong>')
  expect(apiKeyMineHtml).toContain('href="https://example.test/doc"')
  expect(apiKeyMineHtml).toContain('notes.md</button>')

  const syncedUserHtml = renderToStaticMarkup(createElement(MessageBubble, {
    message: {
      ...apiKeyMine,
      id: 'hermes_51',
      text: 'MEDIA:/root/study/807/补充材料.zip'
    },
    botPlatform: 'hermes',
    hasHermesFace: true,
    botActiveSessionId: 'sess-1',
    isFirstInRun: true,
    isLastInRun: true
  }))
  expect(syncedUserHtml).toContain('aria-label="下载 补充材料.zip"')

  const queuedUserHtml = renderToStaticMarkup(createElement(MessageBubble, {
    message: {
      ...apiKeyMine,
      id: 'msg_q',
      delivery: 'queued',
      text: 'MEDIA:/root/study/807/补充材料.zip'
    },
    botPlatform: 'hermes',
    hasHermesFace: true,
    botActiveSessionId: 'sess-1',
    isFirstInRun: true,
    isLastInRun: true
  }))
  expect(queuedUserHtml).not.toContain('aria-label="下载 补充材料.zip"')

  const previewHtml = renderToStaticMarkup(createElement(MediaPreview, {
    accountId: 'acc-1',
    sessionId: 'sess-1',
    messageId: 'hermes_52',
    resizable: true,
    alignEnd: true,
    onOpenDoc: () => {},
    parts: [
      { kind: 'file', path: '/root/.hermes/attachments/合同.docx', name: '合同.docx' },
      { kind: 'file', path: '/Users/u/.hermes/telegram/100%完成.pdf', name: '100%完成.pdf' },
      { kind: 'file', path: 'workspace/导出.csv', name: '导出.csv' },
      { kind: 'file', path: 'https://example.com/ref.pdf', name: 'ref.pdf' },
      { kind: 'file', path: '/root/.hermes/attachments/voice.mp3', name: 'voice.mp3', mimeType: 'audio/mpeg' }
    ]
  }))
  expect(previewHtml).toContain('aria-label="打开 合同.docx"')
  expect(previewHtml).toContain('aria-label="下载 合同.docx"')
  expect(previewHtml).toContain('aria-label="打开 100%完成.pdf"')
  expect(previewHtml).toContain('aria-label="下载 100%完成.pdf"')
  expect(previewHtml).toContain('导出.csv')
  expect(previewHtml).toContain('打开链接')
  expect(previewHtml).toContain('voice.mp3')

  const crossPlatformMdHtml = renderToStaticMarkup(createElement(MarkdownText, {
    text: 'MEDIA:/root/.hermes/document_cache/总结 100%.pdf\n[飞书文件](/root/.hermes/feishu/table.xlsx)',
    hermesImages: { accountId: 'acc-1', sessionId: 'sess-1' },
    assistantMessageId: 'hermes_53',
    onFileLinkClick: () => {}
  }))
  expect(crossPlatformMdHtml).toContain('aria-label="打开 总结 100%.pdf"')
  expect(crossPlatformMdHtml).toContain('aria-label="下载 总结 100%.pdf"')
  expect(crossPlatformMdHtml).toContain('📄 飞书文件</button>')

  const attachmentHtml = renderToStaticMarkup(createElement(UserAttachmentItem, {
    resizable: true,
    file: {
      id: 'att-docx',
      name: '附件.docx',
      mimeType: 'application/octet-stream',
      size: 1024,
      dataBase64: 'UEsDBBQ='
    }
  }))
  expect(attachmentHtml).toContain('aria-label="打开 附件.docx"')
  expect(attachmentHtml).toContain('aria-label="下载 附件.docx"')
})

it('strips bot-relay prefix before extracting persisted sent attachments in mergePersistedWorkspace', () => {
  const base = useBotStore.getState()
  const persisted = {
    bots: [{
      id: 'hermes-relay-bot',
      name: 'Hermes',
      emoji: '',
      description: '',
      platformId: 'hermes' as const,
      groupId: 'g1',
      accountIds: ['acc-1'],
      activeAccountId: 'acc-1',
      activeSessionId: 'sess-1',
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }],
    accounts: {
      'acc-1': { id: 'acc-1', platformId: 'hermes' as const, displayName: 'GW', handle: 'h', status: 'online' as const }
    },
    messages: {
      'hermes-relay-bot': [
        {
          id: 'hermes_99',
          botId: 'hermes-relay-bot',
          accountId: 'acc-1',
          role: 'user' as const,
          text: 'Message from 🤖 Alice (@alice): 请看文件\n@file:/root/.hermes/attachments/a.pdf',
          createdAt: 1000
        }
      ]
    }
  }
  const merged = mergePersistedWorkspace(persisted, base)
  const msg = merged.messages['hermes-relay-bot']?.[0]
  expect(msg?.botAuthor).toEqual({ name: 'Alice', handle: 'alice', isBot: true })
  expect(msg?.text).toBe('请看文件')
  expect(msg?.media).toEqual([
    expect.objectContaining({ kind: 'file', path: '/root/.hermes/attachments/a.pdf', name: 'a.pdf' })
  ])
})

it('offers local PDF and CSV previews but explains ID-only attachments without offering actions', () => {
  const render = (parts: NonNullable<ChatMessage['media']>) => renderToStaticMarkup(createElement(MediaPreview, {
    parts, accountId: 'acc', resizable: true, onOpenDoc: () => {}
  }))
  const html = render([
    { kind: 'file', path: 'data:application/pdf;base64,cGRm', name: 'report.pdf' },
    { kind: 'file', path: 'data:text/csv;base64,YSxi', name: 'list.csv' }
  ])
  expect(html).toContain('aria-label="打开 report.pdf"')
  expect(html).toContain('aria-label="打开 list.csv"')
  expect(html).not.toMatch(/base64|cGRm|YSxi/)
  const idOnly = render([{ kind: 'file', path: 'hermes-file:abcdef', name: 'remote.mp3', mimeType: 'audio/mpeg' }])
  expect(idOnly).toContain('网关仅返回了文件 ID，无法预览或下载')
  expect(idOnly).not.toMatch(/<button|hermes-file:|<audio/)
})

it('blocks SVG and XML data URLs in markdownRenderer and MediaPreview while allowing valid raster data URLs', () => {
  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  expect(isDangerousUrlScheme('data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Lz48L3N2Zz4=')).toBe(true)
  expect(isDangerousUrlScheme('data:text/xml,<root/>')).toBe(true)
  expect(isDangerousUrlScheme('data:application/xml,<root/>')).toBe(true)
  expect(isDangerousUrlScheme(`data:image/png;base64,${pngB64}`)).toBe(false)

  const svgMarkdown = renderToStaticMarkup(createElement(MarkdownText, {
    text: '![evil](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=) ![raw](data:image/png,not-base64)'
  }))
  expect(svgMarkdown).not.toContain('<img')

  const validMarkdown = renderToStaticMarkup(createElement(MarkdownText, {
    text: `![ok](data:image/png;base64,${pngB64})`
  }))
  expect(validMarkdown).toContain('<img')
  expect(validMarkdown).toContain(`data:image/png;base64,${pngB64}`)

  const svgMediaHtml = renderToStaticMarkup(createElement(MediaPreview, {
    parts: [{ kind: 'image', path: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', name: 'evil.svg' }]
  }))
  expect(svgMediaHtml).not.toContain('<img')

  const pngMediaHtml = renderToStaticMarkup(createElement(MediaPreview, {
    parts: [{ kind: 'image', path: `data:image/png;base64,${pngB64}`, name: 'ok.png' }]
  }))
  expect(pngMediaHtml).toContain('<img')
})

it('strips query and hash fragments before invoking onFileLinkClick', () => {
  const clicked: Array<[string, string]> = []
  const nodes = renderInline(
    '[Report](workspace/report.md?raw=1#section-2) ![Chart](workspace/chart.png?v=3#top)',
    'k',
    (path, label) => clicked.push([path, label])
  )
  const buttons = nodes.filter(
    (node): node is React.ReactElement<{ onClick?: () => void }> =>
      Boolean(node && typeof node === 'object' && 'type' in node && (node as { type: unknown }).type === 'button')
  )
  expect(buttons).toHaveLength(2)
  buttons.forEach(btn => btn.props.onClick?.())
  expect(clicked).toEqual([
    ['workspace/report.md', 'Report'],
    ['workspace/chart.png', 'Chart']
  ])
})
