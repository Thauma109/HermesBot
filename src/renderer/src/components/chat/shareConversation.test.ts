import { describe, expect, it } from 'vitest'
import { buildShareMarkdown, buildStandaloneShareHtml, prepareShareMessages } from './ShareConversationDialog'
import type { Bot, ChatMessage } from '@/types'

describe('ShareConversationDialog & quote reply (#33)', () => {
  const bot: Bot = {
    id: 'b1',
    platformId: 'hermes',
    name: 'Hermes · 研究员',
    description: '',
    emoji: '✦',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    groupId: 'g1',
    unread: 0,
    notes: '',
    memory: [],
    createdAt: 1700000000000
  }

  it('keeps fenced code literal while formatting the surrounding prose', () => {
    const text = [
      '**Before** `one`', '```text', '  **literal**', '', '\t`two` & <note> "hi"', '```',
      '`between`', '```', '', 'tail', '```', '**After**'
    ].join('\n')
    const messages: ChatMessage[] = [{
      id: 'example', botId: bot.id, accountId: 'acc-1', role: 'bot',
      text, createdAt: 1700000010000, delivery: 'sent'
    }]
    const html = buildStandaloneShareHtml(bot, 'Hermes', messages)
    expect(html).toContain([
      '<strong>Before</strong> <code class="inline-code">one</code><br />',
      '<div class="code-wrap"><div class="code-lang">text</div>',
      '<pre><code>  **literal**\n\n\t`two` &amp; &lt;note&gt; &quot;hi&quot;\n</code></pre></div>',
      '<br /><code class="inline-code">between</code><br />',
      '<div class="code-wrap"><pre><code>\ntail\n</code></pre></div><br /><strong>After</strong>'
    ].join(''))
    expect(buildShareMarkdown(bot, 'Hermes', messages)).toContain(text)
  })

  it.each([
    ['```', '\n', '```'],
    ['~~~~', '\n', '  ~~~~~'],
    ['````', '\r\n', '  ````` \t']
  ])('only closes %s on a standalone, sufficiently long fence line', (open, eol, close) => {
    const lines = ['const marker = "```";', '**literal**', '\t`one` & `two`', '',
      '``` followed by text', '    ```', ...(open.length > 3 ? ['```'] : [])]
    const text = ['**before**', open + 'text', ...lines, close, '**after**'].join(eol)
    const message: ChatMessage = { id: 'marker', botId: bot.id, accountId: 'acc-1',
      role: 'bot', text, createdAt: 1700000010000, delivery: 'sent' }
    const html = buildStandaloneShareHtml(bot, 'Hermes', [message])
    const body = /<pre><code>([\s\S]*?)<\/code><\/pre>/.exec(html)?.[1]
    expect(body?.replaceAll('&quot;', '"').replaceAll('&amp;', '&')).toBe(lines.join(eol) + eol)
    expect(html).toContain('<strong>before</strong>')
    expect(html).toContain('<strong>after</strong>')
    expect(buildShareMarkdown(bot, 'Hermes', [message])).toContain(text)
  })

  it.each([
    ['~~~js title=demo', '\r\n', '~~~~  ', 'js'],
    ['  ````python key=value', '\n', undefined, 'python'],
    ['\t~~~<unsafe> extra', '\n', undefined, '&lt;unsafe&gt;']
  ])('preserves literal code under %s through its closer or EOF', (open, eol, close, language) => {
    const code = ['**bold**  ', '\t`one` & <two>\t', '~~~ extra', 'final'].join(eol)
    const suffix = close === undefined ? '' : eol + close + eol + '**after**'
    const text = ['**before**', open, code].join(eol) + suffix
    const message: ChatMessage = { id: 'info', botId: bot.id, accountId: 'acc-1', role: 'bot',
      text, createdAt: 1, delivery: 'sent' }
    const html = buildStandaloneShareHtml(bot, 'Hermes', [message])
    const literal = code.replace('& <two>', '&amp; &lt;two&gt;') + (close === undefined ? '' : eol)
    expect(html).toContain(`<div class="code-lang">${language}</div><pre><code>${literal}</code></pre>`)
    expect(html).toContain('<strong>before</strong>')
    if (close !== undefined) expect(html).toContain('<strong>after</strong>')
    expect(buildShareMarkdown(bot, 'Hermes', [message])).toContain(text)
  })

  it('builds standalone HTML share pages and Markdown transcripts preserving quote replies', () => {
    const messages: ChatMessage[] = [
      {
        id: 'm1',
        botId: 'b1',
        accountId: 'acc-1',
        role: 'bot',
        text: '这是第一轮 **核心结论**。',
        createdAt: 1700000010000,
        delivery: 'sent'
      },
      {
        id: 'm2',
        botId: 'b1',
        accountId: 'acc-1',
        role: 'user',
        text: '请针对这一点展开说明',
        replyQuote: '这是第一轮 核心结论。',
        createdAt: 1700000020000,
        delivery: 'sent'
      }
    ]

    const html = buildStandaloneShareHtml(bot, 'Hermes', messages)
    expect(html).toContain('<!doctype html>')
    expect(html).toContain('Hermes · 研究员')
    expect(html).toContain('↳ 这是第一轮 核心结论。')
    expect(html).toContain('<strong>核心结论</strong>')

    const inline = '外部 **粗体**，`**bold** <tag> &amp;`，**含 `2 * 3` 的强调**'
    const exported = buildStandaloneShareHtml(bot, 'Hermes', [{ ...messages[0]!, text: inline }])
    expect(exported).toContain('外部 <strong>粗体</strong>，<code class="inline-code">&#42;&#42;bold&#42;&#42; &lt;tag&gt; &amp;amp;</code>')
    expect(exported).toContain('<strong>含 <code class="inline-code">2 &#42; 3</code> 的强调</strong>')

    const md = buildShareMarkdown(bot, 'Hermes', messages)
    expect(md).toContain('# Hermes · 研究员（Hermes）')
    expect(md).toContain('> 引用：这是第一轮 核心结论。')
  })
})

it('removes hidden reply excerpts in previews and both exports, retaining the reply and other quotations', () => {
  const base: ChatMessage = { id: 'original', text: 'private   text', accountId: 'a', botId: 'b', role: 'bot', createdAt: 1 }
  const reply: ChatMessage = { ...base, id: 'reply', role: 'user', text: 'my answer', replyToId: base.id, replyQuote: 'private text' }
  const oldReply: ChatMessage = { ...reply, id: 'hermes_historical', replyToId: undefined, replyQuote: undefined, text: '> private text\n\nmy answer' }
  const other: ChatMessage = { ...reply, id: 'other', replyToId: 'visible', replyQuote: 'public text' }
  const manual = { ...oldReply, id: 'msg_manual' }
  expect(prepareShareMessages([base, manual], [base.id])[0]?.text).toBe(manual.text)
  const withReply = { ...reply, text: manual.text }
  expect(prepareShareMessages([base, withReply], [base.id])[0]).toMatchObject({ text: manual.text, replyQuote: undefined })
  const rows = [base, reply, oldReply, other]
  const result = prepareShareMessages(rows, [base.id])
  expect(result.map(row => [row.id, row.text, row.replyQuote])).toEqual([
    ['reply', 'my answer', undefined], ['hermes_historical', 'my answer', undefined], ['other', 'my answer', 'public text']
  ])
  const bot = { name: 'Fixture' } as Bot
  for (const exportText of [buildShareMarkdown, buildStandaloneShareHtml]) {
    expect(exportText(bot, 'Hermes', result)).not.toContain('private')
    expect(exportText(bot, 'Hermes', result)).toContain('public text')
  }
  expect(prepareShareMessages(rows)).toEqual(rows)
})

it.each(['', '\ud83d', '\ufffd'])('filters hidden quotes across UTF-16 boundary formats (%#)', suffix => {
  const prefix = '中'.repeat(139)
  const source: ChatMessage = {
    id: 'source', text: prefix + '🚀尾巴', accountId: 'a', botId: 'b', role: 'bot', createdAt: 1
  }
  const quote = prefix + suffix + '…'
  const reply: ChatMessage = { ...source, id: 'hermes_1', role: 'user', text: 'reply', replyQuote: quote }
  const history = { ...reply, id: 'hermes_2', text: '> ' + quote + '\n\nanswer', replyQuote: undefined }
  const other = { ...reply, id: 'hermes_3', replyQuote: 'different' }
  const result = prepareShareMessages([source, reply, history, other], [source.id])
  expect(result.map(row => [row.text, row.replyQuote])).toEqual([
    ['reply', undefined], ['answer', undefined], ['reply', 'different']
  ])
  for (const build of [buildShareMarkdown, buildStandaloneShareHtml]) {
    expect(build({ name: 'Fixture' } as Bot, 'Hermes', result)).not.toContain(prefix)
  }
})

it('preserves attachment-only messages and exports inline raster images and file cards safely', () => {
  const bot: Bot = {
    id: 'b1',
    platformId: 'hermes',
    name: 'Hermes · 助手',
    description: '',
    emoji: '✦',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    groupId: 'g1',
    unread: 0,
    notes: '',
    memory: [],
    createdAt: 1700000000000
  }
  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const messages: ChatMessage[] = [
    {
      id: 'att-only',
      botId: 'b1',
      accountId: 'acc-1',
      role: 'user',
      text: '   ',
      createdAt: 1700000010000,
      attachments: [
        { id: 'a1', name: 'chart.png', mimeType: 'image/png', size: 68, dataBase64: pngB64 },
        { id: 'a2', name: '合同<script>.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 2048 }
      ]
    },
    {
      id: 'media-msg',
      botId: 'b1',
      accountId: 'acc-1',
      role: 'bot',
      text: '请查收结果',
      createdAt: 1700000020000,
      media: [
        { kind: 'image', path: `data:image/png;base64,${pngB64}`, name: 'output.png' },
        { kind: 'file', path: 'workspace/report.pdf', name: 'report.pdf', sizeLabel: '1.2 MB', mimeType: 'application/pdf' },
        { kind: 'file', path: 'data:text/html,<script>alert(1)</script>', name: 'evil.html', mimeType: 'text/html' }
      ]
    }
  ]

  const prepared = prepareShareMessages(messages)
  expect(prepared).toHaveLength(2)

  const html = buildStandaloneShareHtml(bot, 'Hermes', prepared)
  expect(html).toContain(`<img class="share-img" src="data:image/png;base64,${pngB64}" alt="chart.png" />`)
  expect(html).toContain(`<img class="share-img" src="data:image/png;base64,${pngB64}" alt="output.png" />`)
  expect(html).toContain('合同&lt;script&gt;.docx')
  expect(html).toContain('report.pdf')
  expect(html).not.toContain('workspace/report.pdf')
  expect(html).not.toContain('<script>alert(1)</script>')
  expect(html).not.toContain('src="data:text/html')

  const md = buildShareMarkdown(bot, 'Hermes', prepared)
  expect(md).toContain(`![chart.png](data:image/png;base64,${pngB64})`)
  expect(md).toContain('📎 合同&lt;script&gt;.docx')
  expect(md).toContain(`![output.png](data:image/png;base64,${pngB64})`)
  expect(md).toContain('📎 report.pdf (1.2 MB · application/pdf)')
})

it('exports attachment names without private directory, host or signed URL metadata', () => {
  const msg: ChatMessage = {
    id: 'share', accountId: 'a', botId: 'b', role: 'bot', text: '', createdAt: 0,
    media: [
      { kind: 'file', path: 'https://private.example/private/report.pdf?sig=private', mimeType: 'application/pdf; token=private', sizeLabel: '10 KB' },
      { kind: 'file', path: '/private/notes.md', name: 'https://private.example/private/note%20one.md%3Fsig=private' },
      { kind: 'file', path: 'C:\\private\\memo.txt', name: 'C:\\private\\memo.txt#private' }
    ]
  }
  for (const build of [buildShareMarkdown, buildStandaloneShareHtml]) {
    const output = build({ name: 'Test' } as Bot, 'Hermes', [msg])
    expect(output).toContain('report.pdf')
    expect(output).toContain('note one.md')
    expect(output).toContain('memo.txt')
    expect(output).toContain('10 KB · application/pdf')
    expect(output).not.toContain('private')
  }
})

it('exports the actual relay author and preserves literal attachment display names', () => {
  const message: ChatMessage = {
    id: 'relay', botId: 'b', accountId: 'a', role: 'user', text: 'Bot reply', createdAt: 0,
    botAuthor: { id: 'math', name: 'Math Bot', isBot: true },
    attachments: [{ id: 'f', name: '周报#2.pdf', mimeType: 'application/pdf', size: 2 }],
    media: [{ kind: 'file', name: 'Q?10%25.txt', path: 'attachments/opaque' }]
  }
  const bot = { name: 'Local' } as Bot
  const html = buildStandaloneShareHtml(bot, 'Hermes', [message], 'en')
  const md = buildShareMarkdown(bot, 'Hermes', [message], 'en')
  expect(html).toContain('class="turn turn-bot"')
  expect(html).toContain('Math Bot · ')
  expect(md).toContain('### **Math Bot**')
  for (const output of [html, md]) {
    expect(output).toContain('周报#2.pdf')
    expect(output).toContain('Q?10%25.txt')
  }
})
