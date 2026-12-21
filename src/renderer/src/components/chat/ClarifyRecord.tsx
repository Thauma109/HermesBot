import { Fragment } from 'react'
import { Check, ChevronDown, HelpCircle, ShieldCheck, SkipForward } from 'lucide-react'
import type { HermesClarifyQuestion } from '@shared/ipc'
import type { HermesClarifyRecord } from '@/store/hermesClarifyRecords'
import { t } from '@/lib/i18n'

function formatAnswer(answers: Record<string, string | string[] | null>, question: HermesClarifyQuestion): string {
  const value = answers[question.qid]
  if (Array.isArray(value)) {
    const joined = value.filter(item => typeof item === 'string' && item.trim()).join(t('、'))
    return joined || t('未回答')
  }
  return typeof value === 'string' && value.trim() ? value : t('未回答')
}

function formatClock(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

/** Read-only receipt for a clarify the user already answered, kept in the transcript. */
export function ClarifyRecord({ record }: { record: HermesClarifyRecord }) {
  const cancelled = record.outcome === 'cancelled'
  const approval = record.kind === 'approval'
  return (
    <div
      data-clarify-record={record.id}
      className="mx-auto mt-2 mb-1 w-full max-w-[720px] rounded-xl border border-line bg-main/40 px-3 py-2 text-[12.5px] leading-[18px] text-ink-secondary"
    >
      <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-ink-muted">
        {cancelled ? <SkipForward aria-hidden className="size-3.5" /> : approval
          ? <ShieldCheck aria-hidden className="size-3.5" /> : <Check aria-hidden className="size-3.5" />}
        <span>{cancelled ? t('已跳过的提问') : approval ? t('已处理的审批') : t('已回答的提问')}</span>
        <span aria-hidden>·</span>
        <span className="tabular-nums">{formatClock(record.createdAt)}</span>
      </div>
      {record.questions.map(question => (
        <div key={question.qid} className="mt-1 flex items-start gap-1.5">
          <HelpCircle aria-hidden className="mt-0.5 size-3.5 shrink-0 text-ink-muted" />
          <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <span className="text-ink">{question.question}</span>
            {!cancelled && <span className="ml-1.5 text-ink">→ {formatAnswer(record.answers, question)}</span>}
          </div>
        </div>
      ))}
    </div>
  )
}

function isHandledApproval(record: HermesClarifyRecord): boolean {
  return record.kind === 'approval' && record.outcome === 'submitted'
}

/** Each invocation represents one contiguous position in the transcript. */
export function ClarifyRecords({ records, listItems = false }: {
  records: readonly HermesClarifyRecord[]
  listItems?: boolean
}) {
  const groups: HermesClarifyRecord[][] = []
  for (const record of records) {
    const previous = groups.at(-1)
    if (previous && isHandledApproval(previous[0]!) && isHandledApproval(record)) previous.push(record)
    else groups.push([record])
  }

  return groups.map(group => {
    const first = group[0]!
    const receipt = group.length === 1 ? <ClarifyRecord record={first} /> : (
      <details
        data-approval-record-group
        className="group/approvals mx-auto mt-2 mb-1 w-full max-w-[720px] overflow-hidden rounded-xl border border-line bg-main/40"
      >
        <summary className="flex min-w-0 cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-[12px] text-ink-secondary hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-600 [&::-webkit-details-marker]:hidden">
          <ShieldCheck aria-hidden className="size-3.5 shrink-0 text-ink-muted" />
          <span className="font-medium">{t('已处理的审批')}</span>
          <span className="tabular-nums text-ink-muted">{t('{count} 条', { count: group.length })}</span>
          <span className="ml-auto shrink-0 text-[11.5px] tabular-nums text-ink-muted">
            {formatClock(group.at(-1)!.createdAt)}
          </span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0 text-ink-muted group-open/approvals:rotate-180" />
        </summary>
        <div className="border-t border-line px-2 pb-1">
          {group.map(record => <ClarifyRecord key={record.id} record={record} />)}
        </div>
      </details>
    )
    return listItems
      ? <li key={first.id} className="shrink-0">{receipt}</li>
      : <Fragment key={first.id}>{receipt}</Fragment>
  })
}
