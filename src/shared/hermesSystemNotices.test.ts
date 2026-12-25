import { describe, expect, it } from 'vitest'
import {
  classifyHermesTranscriptNotice,
  classifyUntypedHermesAssistantNotice,
  formatHermesSystemPreview,
  HERMES_AUTOMATION_INTERRUPTED_NOTICE,
  HERMES_CONTENT_REFUSED_NOTICE,
  HERMES_FAILED_TURN_NOTICE,
  HERMES_PARTIAL_FAILED_TURN_NOTICE,
  resolveHermesSystemNotice,
  splitLegacyCompactionContent
} from './hermesSystemNotices'

describe('hermesSystemNotices', () => {
  describe('protocol-typed transcript rows', () => {
    it('classifies display_kind=failed_turn with error_surface metadata', () => {
      const notice = classifyHermesTranscriptNotice({
        role: 'assistant',
        text: HERMES_FAILED_TURN_NOTICE,
        displayKind: 'failed_turn',
        meta: {
          error: 'HTTP 429: Too Many Requests',
          error_surface: {
            code: 'rate_limit',
            summary: 'OpenRouter rate limit reached',
            fix: 'Wait a minute and send /retry.',
            retryable: true
          }
        }
      })

      expect(notice).toEqual({
        kind: 'failed_turn',
        tone: 'warning',
        presentation: 'card',
        displayKind: 'failed_turn',
        code: 'rate_limit',
        body: HERMES_FAILED_TURN_NOTICE,
        fix: 'Wait a minute and send /retry.',
        detail: 'OpenRouter rate limit reached\nHTTP 429: Too Many Requests',
        retryable: true
      })
    })

    it('uses error tone for auth/billing/policy failed_turn error_surface codes', () => {
      const notice = classifyHermesTranscriptNotice({
        role: 'assistant',
        text: HERMES_FAILED_TURN_NOTICE,
        displayKind: 'failed_turn',
        meta: {
          error_surface: {
            code: 'auth',
            summary: 'OpenAI rejected your API key',
            retryable: false
          }
        }
      })

      expect(notice?.kind).toBe('failed_turn')
      expect(notice?.tone).toBe('error')
      expect(notice?.retryable).toBe(false)
    })

    it('classifies display_kind=content_refused as refused_user with stored notice', () => {
      const notice = classifyHermesTranscriptNotice({
        role: 'user',
        text: 'some prompt',
        displayKind: 'content_refused',
        meta: {
          content_refused: {
            notice: HERMES_CONTENT_REFUSED_NOTICE
          }
        }
      })

      expect(notice).toEqual({
        kind: 'content_refused',
        tone: 'warning',
        presentation: 'refused_user',
        displayKind: 'content_refused',
        code: 'content_refused',
        body: HERMES_CONTENT_REFUSED_NOTICE,
        retryable: false
      })
    })

    it('classifies model_switch, personality_switch, auto_continue, and compaction pills', () => {
      expect(classifyHermesTranscriptNotice({
        role: 'user',
        displayKind: 'model_switch',
        text: '[System: The active model for this chat has changed to gpt-5 via provider openai. From this point forward, use this runtime metadata when answering questions about what model/provider is active.]'
      })).toEqual({
        kind: 'model_switch',
        tone: 'neutral',
        presentation: 'pill',
        displayKind: 'model_switch',
        title: 'gpt-5 · openai'
      })

      expect(classifyHermesTranscriptNotice({
        role: 'user',
        displayKind: 'personality_switch',
        text: '[System: The user has cleared the personality overlay. From this point forward, respond in your normal default style.]'
      })).toEqual({
        kind: 'personality_switch',
        tone: 'neutral',
        presentation: 'pill',
        displayKind: 'personality_switch',
        code: 'cleared'
      })

      expect(classifyHermesTranscriptNotice({
        role: 'user',
        displayKind: 'auto_continue',
        text: '[System note: Your previous turn was interrupted mid-run.]'
      })).toEqual({
        kind: 'auto_continue',
        tone: 'info',
        presentation: 'pill',
        displayKind: 'auto_continue',
        code: 'auto_continue'
      })

      expect(classifyHermesTranscriptNotice({
        role: 'system',
        rowKind: 'compaction',
        text: 'Summary of earlier discussion.',
        compactedMessages: 14
      })).toEqual({
        kind: 'compaction',
        tone: 'neutral',
        presentation: 'pill',
        body: 'Summary of earlier discussion.',
        compactedMessages: 14
      })
    })

    it('classifies plugin_card using display_metadata.display_text and plugin_id', () => {
      expect(classifyHermesTranscriptNotice({
        role: 'user',
        displayKind: 'plugin_card',
        text: '[weather posted a card forecast-1]',
        meta: {
          display_text: 'Shanghai: 22°C, clear skies.',
          plugin_card: { plugin_id: 'weather', card_id: 'forecast-1' }
        }
      })).toEqual({
        kind: 'plugin_card',
        tone: 'info',
        presentation: 'card',
        displayKind: 'plugin_card',
        pluginId: 'weather',
        title: 'weather',
        body: 'Shanghai: 22°C, clear skies.'
      })
    })

    it('classifies explicit role=system rows as runtime_notice cards', () => {
      expect(classifyHermesTranscriptNotice({
        role: 'system',
        text: 'Gateway restarted cleanly.'
      })).toEqual({
        kind: 'runtime_notice',
        tone: 'info',
        presentation: 'card',
        code: 'system_message',
        body: 'Gateway restarted cleanly.'
      })
    })
  })

  describe('untyped / legacy assistant notices', () => {
    it('recognizes all three exact failed-turn boundary notices', () => {
      expect(classifyUntypedHermesAssistantNotice(HERMES_FAILED_TURN_NOTICE)).toMatchObject({
        kind: 'failed_turn',
        code: 'request_not_processed',
        presentation: 'card',
        tone: 'warning',
        retryable: true
      })
      expect(classifyUntypedHermesAssistantNotice(HERMES_PARTIAL_FAILED_TURN_NOTICE)).toMatchObject({
        kind: 'failed_turn',
        code: 'partial_failed_turn',
        retryable: false
      })
      expect(classifyUntypedHermesAssistantNotice(HERMES_AUTOMATION_INTERRUPTED_NOTICE)).toMatchObject({
        kind: 'failed_turn',
        code: 'automation_interrupted',
        retryable: false
      })
    })

    it('recognizes EN and ZH turn-completion explainers', () => {
      expect(classifyUntypedHermesAssistantNotice(
        '⚠️ No reply: the maximum tool-iteration limit was reached before a final answer. Send `continue` to keep going, or raise `max_iterations`.'
      )).toMatchObject({
        kind: 'turn_explainer',
        tone: 'warning',
        body: 'the maximum tool-iteration limit was reached before a final answer. Send `continue` to keep going, or raise `max_iterations`.'
      })

      expect(classifyUntypedHermesAssistantNotice(
        '⚠️ 无回复：在得出最终答案之前已达到工具迭代次数上限。发送 `continue` 继续，或提高 `max_iterations`。'
      )).toMatchObject({
        kind: 'turn_explainer',
        tone: 'warning',
        body: '在得出最终答案之前已达到工具迭代次数上限。发送 `continue` 继续，或提高 `max_iterations`。'
      })

      expect(classifyUntypedHermesAssistantNotice(
        "gpt-5 didn't produce a reply this time, even after retries. Send `continue` to try again, or switch models with /model."
      )).toMatchObject({
        kind: 'turn_explainer',
        code: 'empty_response'
      })
    })

    it('recognizes turn_failure_copy errors and splits trailing Provider said / Details', () => {
      const rateLimit = classifyUntypedHermesAssistantNotice(
        'OpenRouter rate-limited every one of 3 attempts — it looks temporarily unavailable. Wait a minute and send /retry, or switch models with /model. To avoid this in future, add a backup provider with `hermes fallback add`.\n\nProvider said: 429 Too Many Requests'
      )
      expect(rateLimit).toMatchObject({
        kind: 'provider_error',
        tone: 'error',
        code: 'rate_limit',
        retryable: true,
        detail: 'Provider said: 429 Too Many Requests'
      })
      expect(rateLimit?.body).not.toContain('Provider said:')

      const auth = classifyUntypedHermesAssistantNotice(
        "Anthropic rejected your API key, so the model can't be reached. Update it in Settings → Providers.\n\nProvider said: invalid x-api-key"
      )
      expect(auth).toMatchObject({
        kind: 'provider_error',
        tone: 'error',
        code: 'auth',
        retryable: false,
        detail: 'Provider said: invalid x-api-key'
      })

      const policy = classifyUntypedHermesAssistantNotice(
        "This chat holds a result from a connected app, and Hermes only sends that to models that do not train on your data. 'gpt-4o:free' on OpenRouter may train on it, so nothing was sent."
      )
      expect(policy).toMatchObject({
        kind: 'policy_blocked',
        tone: 'error',
        code: 'data_policy_denied'
      })

      const overflow = classifyUntypedHermesAssistantNotice(
        "This conversation has grown too long for claude-sonnet to read, and Hermes couldn't shrink it enough automatically. Start a new session with /new."
      )
      expect(overflow).toMatchObject({
        kind: 'context_limit',
        tone: 'warning',
        code: 'context_overflow'
      })

      const loopErr = classifyUntypedHermesAssistantNotice(
        'Hermes hit repeated errors and stopped this turn so it wouldn\'t keep retrying. Your message is saved.\n\nDetails: RuntimeError: boom'
      )
      expect(loopErr).toMatchObject({
        kind: 'turn_error',
        tone: 'error',
        code: 'loop_error',
        detail: 'Details: RuntimeError: boom'
      })
    })

    it('recognizes Hermes runtime status notices and live interrupt warning blockquotes', () => {
      expect(classifyUntypedHermesAssistantNotice(
        '✅ Primary model restored: claude-sonnet via anthropic; fallback gpt-4o via openai is no longer active.'
      )).toMatchObject({
        kind: 'runtime_notice',
        tone: 'info',
        code: 'primary_restored'
      })

      expect(classifyUntypedHermesAssistantNotice('> ⚠️ Stream stopped early because the gateway restarted.')).toMatchObject({
        kind: 'runtime_notice',
        tone: 'warning',
        code: 'interrupted_warning',
        body: 'Stream stopped early because the gateway restarted.'
      })
    })

    it('does not misclassify ordinary assistant replies quoting Hermes notices', () => {
      expect(classifyUntypedHermesAssistantNotice(
        `When a turn fails, Hermes inserts "${HERMES_FAILED_TURN_NOTICE}" in the transcript.`
      )).toBeUndefined()
      expect(classifyUntypedHermesAssistantNotice(
        'Sure! Here is how to handle HTTP 429 rate limits in Python.'
      )).toBeUndefined()
      expect(classifyUntypedHermesAssistantNotice(
        '> ⚠️ Note: make sure you back up your database.\n\nHere are the migration steps...'
      )).toBeUndefined()
    })
  })

  describe('legacy compaction split, renderer fallback, and sidebar preview', () => {
    it('splits legacy compaction carriers preserving merged remainder', () => {
      const split = splitLegacyCompactionContent(
        '[CONTEXT COMPACTION — REFERENCE ONLY]\nEarlier summary.\nThe 12 compacted message(s) remain fully preserved.\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nActual reply text.'
      )
      expect(split).toEqual({
        summary: 'Earlier summary.\nThe 12 compacted message(s) remain fully preserved.',
        remainder: 'Actual reply text.',
        compactedMessages: 12
      })
    })

    it('resolves notices for cached messages lacking systemNotice while ignoring relays', () => {
      expect(resolveHermesSystemNotice({
        role: 'bot',
        text: HERMES_FAILED_TURN_NOTICE
      })).toMatchObject({
        kind: 'failed_turn',
        code: 'request_not_processed'
      })

      expect(resolveHermesSystemNotice({
        role: 'bot',
        text: HERMES_FAILED_TURN_NOTICE,
        botAuthor: { name: 'Peer', isBot: true }
      })).toBeUndefined()
    })

    it('formats concise sidebar previews for known system notices', () => {
      expect(formatHermesSystemPreview(HERMES_FAILED_TURN_NOTICE)).toBe('[系统提醒] 请求未处理')
      expect(formatHermesSystemPreview(HERMES_PARTIAL_FAILED_TURN_NOTICE)).toBe('[系统提醒] 本轮未完成')
      expect(formatHermesSystemPreview('[CONTEXT COMPACTION — REFERENCE ONLY]\nSummary')).toBe('[系统] 上下文已压缩')
      expect(formatHermesSystemPreview('Hello! How can I help?')).toBeUndefined()
    })
  })
})
