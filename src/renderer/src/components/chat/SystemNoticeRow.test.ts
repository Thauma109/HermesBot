import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HERMES_FAILED_TURN_NOTICE,
  HERMES_PARTIAL_FAILED_TURN_NOTICE,
  type HermesSystemNotice
} from '@shared/hermesSystemNotices'
import { mapHermesTranscriptMessages, isHermesTranscriptTurnStart } from '../../../../main/hermes/hermesTranscriptMapper'
import { usePrefsStore } from '@/store/prefsStore'
import { hermesHistory, mergeHydratedMessages } from '@/store/historyNormalizers'
import { hermesRewindRow, isHermesRegenerationReply } from '@/store/hermesRewind'
import { deriveBotLastMessageMeta } from '@/lib/selectors'
import { buildLocalTimelineEntries } from './HermesTimelineRail'
import { sameRun } from './MessageList'
import { SystemNoticeRow } from './SystemNoticeRow'
import type { ChatMessage } from '@/types'

function makeMessage(overrides: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role' | 'text'>): ChatMessage {
  return {
    botId: 'bot-1',
    accountId: 'acc-1',
    createdAt: 1_700_000_000_000,
    ...overrides
  }
}

afterEach(() => {
  usePrefsStore.setState({ locale: 'zh' })
})

describe('SystemNoticeRow UI and transcript integration', () => {
  it('renders failed_turn notice as a localized card in zh-CN and en', () => {
    const notice: HermesSystemNotice = {
      kind: 'failed_turn',
      tone: 'warning',
      presentation: 'card',
      displayKind: 'failed_turn',
      code: 'request_not_processed',
      body: HERMES_FAILED_TURN_NOTICE,
      fix: 'Try again in a moment.',
      detail: 'HTTP 503: upstream unavailable',
      retryable: true
    }
    const msg = makeMessage({ id: 'hermes_2', role: 'bot', text: HERMES_FAILED_TURN_NOTICE, systemNotice: notice })

    usePrefsStore.setState({ locale: 'zh' })
    const zhHtml = renderToStaticMarkup(createElement(SystemNoticeRow, { message: msg, notice }))
    expect(zhHtml).toContain('data-system-notice="failed_turn"')
    expect(zhHtml).toContain('data-system-notice-presentation="card"')
    expect(zhHtml).toContain('这条请求未被处理，如需继续执行请重新发送。')
    expect(zhHtml).toContain('详情')
    // Technical details stay tucked behind the disclosure toggle by default
    expect(zhHtml).not.toContain('HTTP 503: upstream unavailable')

    usePrefsStore.setState({ locale: 'en' })
    const enHtml = renderToStaticMarkup(createElement(SystemNoticeRow, { message: msg, notice }))
    expect(enHtml).toContain(HERMES_FAILED_TURN_NOTICE)
    expect(enHtml).toContain('Details')

    // Bare machine codes (like loop_error) without real detail/fix must not render an empty Details toggle
    usePrefsStore.setState({ locale: 'zh' })
    const bareCodeNotice: HermesSystemNotice = {
      kind: 'failed_turn',
      tone: 'warning',
      presentation: 'card',
      displayKind: 'failed_turn',
      code: 'loop_error',
      body: HERMES_FAILED_TURN_NOTICE,
      retryable: true
    }
    const bareHtml = renderToStaticMarkup(createElement(SystemNoticeRow, {
      message: makeMessage({ id: 'hermes_2b', role: 'bot', text: HERMES_FAILED_TURN_NOTICE, systemNotice: bareCodeNotice }),
      notice: bareCodeNotice
    }))
    expect(bareHtml).toContain('这条请求未被处理，如需继续执行请重新发送。')
    expect(bareHtml).not.toContain('详情')
    expect(bareHtml).not.toContain('loop_error')
  })

  it('renders model_switch and compaction notices as compact centered pills', () => {
    const modelNotice: HermesSystemNotice = {
      kind: 'model_switch',
      tone: 'neutral',
      presentation: 'pill',
      displayKind: 'model_switch',
      title: 'gpt-5 · openai'
    }
    const modelHtml = renderToStaticMarkup(createElement(SystemNoticeRow, {
      message: makeMessage({ id: 'hermes_3', role: 'bot', text: '', systemNotice: modelNotice }),
      notice: modelNotice
    }))
    expect(modelHtml).toContain('data-system-notice-presentation="pill"')
    expect(modelHtml).toContain('已切换模型 · gpt-5 · openai')

    const compactNotice: HermesSystemNotice = {
      kind: 'compaction',
      tone: 'neutral',
      presentation: 'pill',
      body: 'Summarized earlier work.',
      compactedMessages: 18
    }
    const compactHtml = renderToStaticMarkup(createElement(SystemNoticeRow, {
      message: makeMessage({ id: 'hermes_4', role: 'bot', text: 'Summarized earlier work.', systemNotice: compactNotice }),
      notice: compactNotice
    }))
    expect(compactHtml).toContain('上下文已压缩 · 已归档 18 条消息')
    expect(compactHtml).toContain('查看摘要')
  })

  it('renders content_refused as a muted refused user bubble with attached warning notice', () => {
    const notice: HermesSystemNotice = {
      kind: 'content_refused',
      tone: 'warning',
      presentation: 'refused_user',
      displayKind: 'content_refused',
      code: 'content_refused',
      body: "This message was refused by the model's safety filter — try a different query.",
      retryable: false
    }
    const html = renderToStaticMarkup(createElement(SystemNoticeRow, {
      message: makeMessage({ id: 'hermes_5', role: 'user', text: 'Original user ask', systemNotice: notice }),
      notice
    }))
    expect(html).toContain('data-system-notice-presentation="refused_user"')
    expect(html).toContain('Original user ask')
    expect(html).toContain('该消息被模型安全过滤器拦截，已移出后续对话上下文，不会影响你继续提问。')
  })

  it('maps protocol-typed and untyped Hermes system rows end-to-end without leaking hidden rows', () => {
    const mapped = mapHermesTranscriptMessages([
      { id: 1, role: 'user', content: 'Run the report', timestamp: 1000 },
      { id: 2, role: 'user', display_kind: 'hidden', content: 'model-only scaffold', timestamp: 1001 },
      { id: 3, role: 'user', display_kind: 'model_switch', content: '[System: The active model for this chat has changed to claude-sonnet via provider anthropic. From this point forward, use this runtime metadata.]', timestamp: 1002 },
      { id: 4, role: 'assistant', display_kind: 'failed_turn', content: HERMES_FAILED_TURN_NOTICE, timestamp: 1003 },
      { id: 5, role: 'user', display_kind: 'content_refused', content: 'blocked prompt', display_metadata: { content_refused: { notice: "This message was refused by the model's safety filter — try a different query." } }, timestamp: 1004 },
      { id: 6, role: 'assistant', content: HERMES_PARTIAL_FAILED_TURN_NOTICE, timestamp: 1005 }
    ], true)

    expect(mapped.map(m => ({ id: m.id, role: m.role, kind: m.systemNotice?.kind, presentation: m.systemNotice?.presentation }))).toEqual([
      { id: 'hermes_1', role: 'user', kind: undefined, presentation: undefined },
      { id: 'hermes_3', role: 'assistant', kind: 'model_switch', presentation: 'pill' },
      { id: 'hermes_4', role: 'assistant', kind: 'failed_turn', presentation: 'card' },
      { id: 'hermes_5', role: 'user', kind: 'content_refused', presentation: 'refused_user' },
      { id: 'hermes_6', role: 'assistant', kind: 'failed_turn', presentation: 'card' }
    ])

    expect(isHermesTranscriptTurnStart({ role: 'user', content: 'Run the report' })).toBe(true)
    expect(isHermesTranscriptTurnStart({ role: 'user', display_kind: 'model_switch', content: '[System: ...]' })).toBe(false)
    expect(isHermesTranscriptTurnStart({ role: 'user', display_kind: 'content_refused', content: 'blocked' })).toBe(false)
    expect(isHermesTranscriptTurnStart({ role: 'system', row_kind: 'compaction', text: 'summary' })).toBe(false)
  })

  it('keeps system notices isolated from sender runs, rewind, regenerate, timeline rail, and lastUserId', () => {
    const userMsg = makeMessage({ id: 'hermes_1', role: 'user', text: 'Hello', delivery: 'sent' })
    const failedNotice = makeMessage({
      id: 'hermes_2',
      role: 'bot',
      text: HERMES_FAILED_TURN_NOTICE,
      systemNotice: {
        kind: 'failed_turn',
        tone: 'warning',
        presentation: 'card',
        code: 'request_not_processed',
        body: HERMES_FAILED_TURN_NOTICE
      }
    })
    const botReply = makeMessage({ id: 'hermes_3', role: 'bot', text: 'Hi there!' })
    const refusedUser = makeMessage({
      id: 'hermes_4',
      role: 'user',
      text: 'refused',
      delivery: 'sent',
      systemNotice: {
        kind: 'content_refused',
        tone: 'warning',
        presentation: 'refused_user',
        displayKind: 'content_refused',
        code: 'content_refused'
      }
    })

    expect(sameRun(failedNotice, botReply)).toBe(false)
    expect(sameRun(userMsg, refusedUser)).toBe(false)
    expect(isHermesRegenerationReply(failedNotice)).toBe(false)
    expect(isHermesRegenerationReply(botReply)).toBe(true)
    expect(hermesRewindRow(userMsg)).toBe(1)
    expect(hermesRewindRow(refusedUser)).toBeUndefined()
    expect(buildLocalTimelineEntries([userMsg, failedNotice, botReply, refusedUser]).map(e => e.messageId)).toEqual(['hermes_1'])
    expect(deriveBotLastMessageMeta([userMsg, failedNotice, refusedUser]).lastUserId).toBe('hermes_1')
  })

  it('preserves and updates systemNotice through hermesHistory and mergeHydratedMessages', () => {
    const notice: HermesSystemNotice = {
      kind: 'failed_turn',
      tone: 'warning',
      presentation: 'card',
      displayKind: 'failed_turn',
      code: 'request_not_processed',
      body: HERMES_FAILED_TURN_NOTICE
    }
    const hydrated = hermesHistory([
      { id: 'hermes_10', role: 'assistant', text: HERMES_FAILED_TURN_NOTICE, createdAt: 2000, systemNotice: notice }
    ], 'bot-1', 'acc-1')!
    expect(hydrated[0]?.systemNotice).toEqual(notice)

    const existingWithoutNotice = [
      makeMessage({ id: 'hermes_10', role: 'bot', text: HERMES_FAILED_TURN_NOTICE, createdAt: 2000 })
    ]
    const merged = mergeHydratedMessages(existingWithoutNotice, hydrated, undefined, true)
    expect(merged[0]?.systemNotice).toEqual(notice)
  })
})
