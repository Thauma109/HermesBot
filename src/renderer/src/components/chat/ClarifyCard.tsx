import { useId, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, HelpCircle } from 'lucide-react'
import type { HermesClarifyQuestion, HermesClarifyView } from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'
import { clarifyIdentity, matchesPrompt, questionChoices, type ClarifyIdentity, type QuestionDraft } from '@/store/hermesClarifySubmissions'

export { questionChoices, type QuestionDraft } from '@/store/hermesClarifySubmissions'

export const CLARIFY_CUSTOM_MAX_LENGTH = 4000

function parseMultiValues(raw: string | string[] | null | undefined): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string' && item.length > 0)
  }
  if (typeof raw !== 'string') return []
  const trimmed = raw.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
      }
    } catch {
      /* treat as plain string */
    }
  }
  return [raw]
}

export function initClarifyDrafts(clarify: HermesClarifyView): Record<string, QuestionDraft> {
  const drafts: Record<string, QuestionDraft> = {}
  for (const question of clarify.questions) {
    const choices = questionChoices(question)
    const raw = clarify.answers?.[question.qid]
    if (!choices.length) {
      const openText = Array.isArray(raw)
        ? raw.filter((item): item is string => typeof item === 'string').join('\n')
        : typeof raw === 'string'
          ? raw
          : ''
      drafts[question.qid] = { selected: [], customEnabled: false, customText: '', openText }
      continue
    }
    if (question.multiSelect) {
      const values = parseMultiValues(raw)
      const selected: string[] = []
      const customParts: string[] = []
      for (const value of values) {
        if (choices.includes(value)) {
          if (!selected.includes(value)) selected.push(value)
        } else if (value.trim()) {
          customParts.push(value)
        }
      }
      const customText = customParts.join(', ')
      drafts[question.qid] = {
        selected,
        customEnabled: Boolean(customText),
        customText,
        openText: ''
      }
      continue
    }
    const singleValue = Array.isArray(raw)
      ? (typeof raw[0] === 'string' ? raw[0] : '')
      : typeof raw === 'string'
        ? raw
        : ''
    if (singleValue && choices.includes(singleValue)) {
      drafts[question.qid] = { selected: [singleValue], customEnabled: false, customText: '', openText: '' }
    } else if (singleValue.trim()) {
      drafts[question.qid] = { selected: [], customEnabled: true, customText: singleValue, openText: '' }
    } else {
      drafts[question.qid] = { selected: [], customEnabled: false, customText: '', openText: '' }
    }
  }
  return drafts
}

/** Unsubmitted clarify drafts keyed by clarify id; memory only, never persisted. */
export type ClarifyDraftsById = Record<string, ClarifyIdentity & {
  drafts: Record<string, QuestionDraft>
}>

export function clarifyDraftFor(
  byId: ClarifyDraftsById | undefined,
  clarify: HermesClarifyView,
  requestId?: string
): Record<string, QuestionDraft> {
  const saved = byId?.[clarify.id]
  return saved && matchesPrompt(saved, clarify, requestId) ? saved.drafts : initClarifyDrafts(clarify)
}

export function withClarifyDraft(
  byId: ClarifyDraftsById | undefined,
  clarify: HermesClarifyView,
  drafts: Record<string, QuestionDraft>,
  requestId?: string
): ClarifyDraftsById {
  const identity = clarifyIdentity(clarify, requestId, byId?.[clarify.id])
  return { ...byId, [clarify.id]: { ...identity, drafts } }
}

export function withoutClarifyDraft(
  byId: ClarifyDraftsById | undefined,
  clarifyId: string
): ClarifyDraftsById {
  if (!byId) return {}
  if (!(clarifyId in byId)) return byId
  const next = { ...byId }
  delete next[clarifyId]
  return next
}

export function pruneClarifyDrafts(
  byId: ClarifyDraftsById | undefined,
  clarifies: HermesClarifyView[],
  requestId?: string
): ClarifyDraftsById {
  if (!byId) return {}
  const keep = new Map(clarifies.map(item => [item.id, item]))
  let changed = false
  const next: ClarifyDraftsById = {}
  for (const [id, drafts] of Object.entries(byId)) {
    const item = keep.get(id)
    if (!item || !matchesPrompt(drafts, item, requestId)) {
      changed = true
    } else if (!drafts.liveRequestId && item.source !== 'restored' && requestId) {
      next[id] = { ...drafts, liveRequestId: requestId }
      changed = true
    } else next[id] = drafts
  }
  return changed ? next : byId
}

export function buildClarifyAnswers(
  questions: HermesClarifyQuestion[],
  drafts: Record<string, QuestionDraft>
): Record<string, string | string[] | null> {
  const answers: Record<string, string | string[] | null> = {}
  for (const question of questions) {
    const draft = drafts[question.qid]
    if (!draft) continue
    const choices = questionChoices(question)
    if (!choices.length) {
      const trimmed = draft.openText.trim()
      if (trimmed) answers[question.qid] = trimmed
      continue
    }
    if (question.multiSelect) {
      const combined = [...draft.selected]
      if (draft.customEnabled && draft.customText.trim()) {
        combined.push(draft.customText.trim())
      }
      if (combined.length) answers[question.qid] = combined
      continue
    }
    if (draft.customEnabled) {
      const trimmed = draft.customText.trim()
      if (trimmed) answers[question.qid] = trimmed
    } else if (draft.selected[0] !== undefined) {
      answers[question.qid] = draft.selected[0]
    }
  }
  return answers
}

function renderChoiceLabel(choice: string): ReactNode {
  const tag = '(recommended)'
  const idx = choice.toLowerCase().indexOf(tag)
  if (idx < 0) return choice
  const before = choice.slice(0, idx).trimEnd()
  const marker = choice.slice(idx, idx + tag.length)
  const after = choice.slice(idx + tag.length)
  return (
    <>
      {before}
      <span className="ml-1 inline-block rounded bg-status-attention/14 px-1.5 py-0.5 text-[11px] font-medium text-status-attention-ink">
        {marker}
      </span>
      {after}
    </>
  )
}

const EMPTY_DRAFT: QuestionDraft = { selected: [], customEnabled: false, customText: '', openText: '' }

export function ClarifyCard({
  clarify,
  busy = false,
  submitting,
  error,
  navigation,
  drafts: controlledDrafts,
  onDraftsChange,
  onDecide
}: {
  clarify: HermesClarifyView
  busy?: boolean
  submitting?: 'submitted' | 'cancelled'
  error?: string
  navigation?: ReactNode
  /** When provided, the parent owns the draft (keyed by clarify id) so switching cards keeps it. */
  drafts?: Record<string, QuestionDraft>
  onDraftsChange?: (drafts: Record<string, QuestionDraft>) => void
  onDecide: (outcome: 'submitted' | 'cancelled', answers: Record<string, string | string[] | null>) => void
}) {
  const [localDrafts, setLocalDrafts] = useState<Record<string, QuestionDraft>>(() => initClarifyDrafts(clarify))
  const drafts = controlledDrafts ?? localDrafts
  const cardId = useId()
  const totalQuestions = clarify.questions.length
  const titleText = clarify.questions[0]?.question || t('需要补充确认信息')

  const updateDraft = (qid: string, updater: (prev: QuestionDraft) => QuestionDraft) => {
    const next = { ...drafts, [qid]: updater(drafts[qid] ?? EMPTY_DRAFT) }
    if (onDraftsChange) onDraftsChange(next)
    else setLocalDrafts(next)
  }

  const submitAnswers = () => {
    if (busy) return
    onDecide('submitted', buildClarifyAnswers(clarify.questions, drafts))
  }

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      submitAnswers()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      event.stopPropagation()
    }
  }

  const handleCardKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      submitAnswers()
      return
    }
    if (event.key === 'Escape') {
      const target = event.target
      const inInput = target instanceof Element && Boolean(target.closest('input, textarea, select, [contenteditable="true"]'))
      if (!inInput && !busy) {
        event.preventDefault()
        event.stopPropagation()
        onDecide('cancelled', {})
      }
    }
  }

  return (
    <div
      data-clarify-card="true"
      role="group"
      aria-label={titleText}
      onKeyDown={handleCardKeyDown}
      className="mx-auto mb-2 w-full max-w-[720px] overflow-hidden rounded-2xl border border-line-strong bg-surface"
    >
      <div className="flex flex-wrap items-center gap-2.5 border-b border-line px-3.5 py-2.5">
        <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-status-attention/12 text-status-attention-ink">
          <HelpCircle className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[14px] leading-5 font-medium text-ink [overflow-wrap:anywhere]">
            {t('需要你的确认')}
          </p>
        </div>
        {totalQuestions > 1 && (
          <span className="shrink-0 rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11.5px] font-medium tabular-nums text-ink-secondary">
            {t('共 {count} 题', { count: totalQuestions })}
          </span>
        )}
      </div>

      <div className="space-y-3.5 px-3.5 py-3">
        {clarify.questions.map((question, idx) => {
          const choices = questionChoices(question)
          const draft = drafts[question.qid] ?? EMPTY_DRAFT
          const fieldId = `${cardId}-${idx}`
          return (
            <section key={question.qid} className={cn(idx > 0 && 'border-t border-line pt-3')}>
              <div className="flex flex-wrap items-baseline gap-1.5">
                {totalQuestions > 1 && (
                  <span className="shrink-0 rounded-full bg-ink/[0.06] px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-ink-secondary">
                    {idx + 1} / {totalQuestions}
                  </span>
                )}
                <p className="min-w-0 flex-1 text-[13.5px] leading-5 font-medium text-ink [overflow-wrap:anywhere]">
                  {question.question}
                </p>
              </div>

              {choices.length > 0 && !question.multiSelect && (
                <div role="radiogroup" aria-label={question.question} className="mt-2 flex flex-col gap-1.5">
                  {choices.map((choice, choiceIdx) => {
                    const selected = !draft.customEnabled && draft.selected[0] === choice
                    return (
                      <button
                        key={`${choiceIdx}:${choice}`}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={busy}
                        onClick={() =>
                          updateDraft(question.qid, (prev) => ({
                            ...prev,
                            customEnabled: false,
                            selected: prev.selected[0] === choice && !prev.customEnabled ? [] : [choice]
                          }))
                        }
                        className={cn(
                          'flex w-full max-w-full items-start gap-2 rounded-xl border px-3 py-2 text-left text-[13px] leading-[18px] whitespace-normal transition-colors [overflow-wrap:anywhere] disabled:opacity-60',
                          selected
                            ? 'border-ink/40 bg-ink/[0.08] font-medium text-ink'
                            : 'border-line bg-main/60 text-ink hover:bg-ink/[0.04]'
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            'mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border',
                            selected ? 'border-ink bg-ink text-main' : 'border-ink/30'
                          )}
                        >
                          {selected && <span className="size-1.5 rounded-full bg-current" />}
                        </span>
                        <span className="min-w-0 flex-1">{renderChoiceLabel(choice)}</span>
                      </button>
                    )
                  })}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={draft.customEnabled}
                    disabled={busy}
                    onClick={() =>
                      updateDraft(question.qid, (prev) => ({
                        ...prev,
                        customEnabled: !prev.customEnabled,
                        selected: []
                      }))
                    }
                    className={cn(
                      'flex w-full max-w-full items-start gap-2 rounded-xl border px-3 py-2 text-left text-[13px] leading-[18px] whitespace-normal transition-colors [overflow-wrap:anywhere] disabled:opacity-60',
                      draft.customEnabled
                        ? 'border-ink/40 bg-ink/[0.08] font-medium text-ink'
                        : 'border-line bg-main/60 text-ink-secondary hover:bg-ink/[0.04] hover:text-ink'
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border',
                        draft.customEnabled ? 'border-ink bg-ink text-main' : 'border-ink/30'
                      )}
                    >
                      {draft.customEnabled && <span className="size-1.5 rounded-full bg-current" />}
                    </span>
                    <span className="min-w-0 flex-1">{t('其他（自定义输入）')}</span>
                  </button>
                  {draft.customEnabled && (
                    <textarea
                      id={`${fieldId}-custom`}
                      rows={2}
                      maxLength={CLARIFY_CUSTOM_MAX_LENGTH}
                      disabled={busy}
                      value={draft.customText}
                      onChange={(event) => {
                        const value = event.target.value
                        updateDraft(question.qid, (prev) => ({ ...prev, customText: value }))
                      }}
                      onKeyDown={handleTextareaKeyDown}
                      placeholder={t('输入自定义回答…')}
                      aria-label={t('{question} 自定义输入', { question: question.question })}
                      className="block max-h-36 min-h-[54px] w-full resize-none rounded-xl border border-line bg-main px-3 py-2 text-[13px] leading-[19px] text-ink outline-none [field-sizing:content] placeholder:text-ink-muted focus:border-ink/30 disabled:opacity-60"
                    />
                  )}
                </div>
              )}

              {choices.length > 0 && question.multiSelect && (
                <div role="group" aria-label={question.question} className="mt-2 flex flex-col gap-1.5">
                  {choices.map((choice, choiceIdx) => {
                    const checked = draft.selected.includes(choice)
                    return (
                      <button
                        key={`${choiceIdx}:${choice}`}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        disabled={busy}
                        onClick={() =>
                          updateDraft(question.qid, (prev) => ({
                            ...prev,
                            selected: prev.selected.includes(choice)
                              ? prev.selected.filter((item) => item !== choice)
                              : [...prev.selected, choice]
                          }))
                        }
                        className={cn(
                          'flex w-full max-w-full items-start gap-2 rounded-xl border px-3 py-2 text-left text-[13px] leading-[18px] whitespace-normal transition-colors [overflow-wrap:anywhere] disabled:opacity-60',
                          checked
                            ? 'border-ink/40 bg-ink/[0.08] font-medium text-ink'
                            : 'border-line bg-main/60 text-ink hover:bg-ink/[0.04]'
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            'mt-0.5 grid size-4 shrink-0 place-items-center rounded border',
                            checked ? 'border-ink bg-ink text-main' : 'border-ink/30'
                          )}
                        >
                          {checked && <Check className="size-3" strokeWidth={2.5} />}
                        </span>
                        <span className="min-w-0 flex-1">{renderChoiceLabel(choice)}</span>
                      </button>
                    )
                  })}
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={draft.customEnabled}
                    disabled={busy}
                    onClick={() =>
                      updateDraft(question.qid, (prev) => ({
                        ...prev,
                        customEnabled: !prev.customEnabled
                      }))
                    }
                    className={cn(
                      'flex w-full max-w-full items-start gap-2 rounded-xl border px-3 py-2 text-left text-[13px] leading-[18px] whitespace-normal transition-colors [overflow-wrap:anywhere] disabled:opacity-60',
                      draft.customEnabled
                        ? 'border-ink/40 bg-ink/[0.08] font-medium text-ink'
                        : 'border-line bg-main/60 text-ink-secondary hover:bg-ink/[0.04] hover:text-ink'
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'mt-0.5 grid size-4 shrink-0 place-items-center rounded border',
                        draft.customEnabled ? 'border-ink bg-ink text-main' : 'border-ink/30'
                      )}
                    >
                      {draft.customEnabled && <Check className="size-3" strokeWidth={2.5} />}
                    </span>
                    <span className="min-w-0 flex-1">{t('其他（自定义输入）')}</span>
                  </button>
                  {draft.customEnabled && (
                    <textarea
                      id={`${fieldId}-custom`}
                      rows={2}
                      maxLength={CLARIFY_CUSTOM_MAX_LENGTH}
                      disabled={busy}
                      value={draft.customText}
                      onChange={(event) => {
                        const value = event.target.value
                        updateDraft(question.qid, (prev) => ({ ...prev, customText: value }))
                      }}
                      onKeyDown={handleTextareaKeyDown}
                      placeholder={t('输入补充选项…')}
                      aria-label={t('{question} 自定义输入', { question: question.question })}
                      className="block max-h-36 min-h-[54px] w-full resize-none rounded-xl border border-line bg-main px-3 py-2 text-[13px] leading-[19px] text-ink outline-none [field-sizing:content] placeholder:text-ink-muted focus:border-ink/30 disabled:opacity-60"
                    />
                  )}
                </div>
              )}

              {choices.length === 0 && (
                <textarea
                  id={fieldId}
                  rows={2}
                  maxLength={CLARIFY_CUSTOM_MAX_LENGTH}
                  disabled={busy}
                  value={draft.openText}
                  onChange={(event) => {
                    const value = event.target.value
                    updateDraft(question.qid, (prev) => ({ ...prev, openText: value }))
                  }}
                  onKeyDown={handleTextareaKeyDown}
                  placeholder={t('输入回答…')}
                  aria-label={question.question}
                  className="mt-2 block max-h-40 min-h-[58px] w-full resize-none rounded-xl border border-line bg-main px-3 py-2 text-[13px] leading-[19px] text-ink outline-none [field-sizing:content] placeholder:text-ink-muted focus:border-ink/30 disabled:opacity-60"
                />
              )}
            </section>
          )
        })}
      </div>

      {error && (
        <p role="alert" className="mx-3.5 mb-2 text-[12px] text-status-error [overflow-wrap:anywhere]">
          {t(error)}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-line px-3.5 py-2">
        {navigation}
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => onDecide('cancelled', {})}
        >
          {submitting === 'cancelled' ? t('提交中') : t('跳过 / 取消')}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={busy}
          onClick={submitAnswers}
        >
          {submitting === 'submitted' ? t('提交中') : t('提交回答')}
        </Button>
      </div>
      <span role="status" className="sr-only">{submitting ? t('正在提交回答') : ''}</span>
    </div>
  )
}
