import { create } from 'zustand'
import type { HermesApprovalScope, HermesClarifyQuestion, HermesClarifyView, HermesPendingApprovals } from '@shared/ipc'
import { hermesLoginVersion } from './hermesLogin'

export type ClarifyIdentity = { prompt: string; liveRequestId?: string }
export interface QuestionDraft {
  selected: string[]
  customEnabled: boolean
  customText: string
  openText: string
}

export function questionChoices(question: HermesClarifyQuestion): string[] {
  if (question.choices?.length) return question.choices
  if (question.choicesOffered?.length) return question.choicesOffered
  return []
}

// Live and restored snapshots can describe the same choices under different fields.
export function clarifyPromptKey(clarify: HermesClarifyView): string {
  return JSON.stringify([clarify.id, clarify.sessionId, clarify.questions.map(q =>
    [q.qid, q.question, questionChoices(q), Boolean(q.multiSelect)]
  )])
}

export function clarifyIdentity(
  clarify: HermesClarifyView, requestId?: string, previous?: ClarifyIdentity
): ClarifyIdentity {
  const prompt = clarifyPromptKey(clarify)
  const liveRequestId = clarify.source === 'restored' ? undefined : requestId
  return { prompt, liveRequestId: liveRequestId ?? (previous?.prompt === prompt ? previous.liveRequestId : undefined) }
}

export function matchesPrompt(
  saved: ClarifyIdentity,
  clarify: HermesClarifyView,
  requestId?: string
): boolean {
  if (saved.prompt !== clarifyPromptKey(clarify)) return false
  return clarify.source === 'restored' || !saved.liveRequestId || !requestId || saved.liveRequestId === requestId
}

export type Submission = ClarifyIdentity & {
  scope: string
  accountId: string
  sessionId?: string
  clarifyId: string
  token: symbol
  outcome: 'submitted' | 'cancelled'
  state: 'sending' | 'confirmed' | 'failed'
  drafts: Record<string, QuestionDraft>
  error?: string
  loginVersion?: number
}

export function clarifySubmissionScope(accountId: string, scope: HermesApprovalScope): string {
  return JSON.stringify([accountId, scope.botId, scope.sessionId ?? '', scope.sessionKey ?? ''])
}

// Keep the original form (including untrimmed custom answers) only in memory.
// Never evict an outstanding RPC to make room for a retry.
const MAX_INACTIVE_ANSWERS = 64
export const useClarifySubmissions = create<{
  entries: Submission[]
  put: (entry: Submission) => void
  reconcile: (scope: string, data: HermesPendingApprovals, pushed?: boolean) => void
  clear: (accounts?: ReadonlySet<string>, sessionId?: string) => void
}>(set => ({
  entries: [],
  put: entry => set(state => {
    const currentVersion = hermesLoginVersion(entry.accountId)
    if (entry.loginVersion !== undefined && entry.loginVersion !== currentVersion) return state
    const stamped = entry.loginVersion === undefined ? { ...entry, loginVersion: currentVersion } : entry
    const next = state.entries.filter(old => old.scope !== stamped.scope || old.clarifyId !== stamped.clarifyId)
    next.unshift(stamped)
    let inactive = 0
    return { entries: next.filter(item => item.state === 'sending' || ++inactive <= MAX_INACTIVE_ANSWERS) }
  }),
  reconcile: (scope, data, pushed) => set(state => {
    if (data.approvalsUnsupported && !data.clarifies) return state
    let changed = false
    const entries: Submission[] = []
    for (const entry of state.entries) {
      const unrelatedClear = pushed && !data.pending.length && !data.clarifies?.length &&
        data.requestId && data.requestId !== entry.liveRequestId
      if (entry.scope !== scope || unrelatedClear) {
        entries.push(entry)
        continue
      }
      const item = data.clarifies?.find(candidate => candidate.id === entry.clarifyId)
      if (!item || !matchesPrompt(entry, item, data.requestId)) {
        changed = true
      } else if (!entry.liveRequestId && data.requestId && item.source !== 'restored') {
        entries.push({ ...entry, liveRequestId: data.requestId })
        changed = true
      } else entries.push(entry)
    }
    return changed ? { entries } : state
  }),
  clear: (accounts, sessionId) => set(state => {
    const entries = state.entries.filter(entry =>
      (accounts && !accounts.has(entry.accountId)) || (sessionId && entry.sessionId !== sessionId)
    )
    return entries.length === state.entries.length ? state : { entries }
  })
}))
