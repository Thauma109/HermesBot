import type { ApprovalDecision } from '@adapters/types'
import type { Bot } from '@/types'
import { create } from 'zustand'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import { sameHermesApprovalScope } from '@shared/hermesApprovals'
import type { HermesApprovalScope, HermesApprovalView, HermesClarifyView } from '@shared/ipc'
import { clarifySubmissionScope, useClarifySubmissions } from './hermesClarifySubmissions'

function parseSubmissionScopeAccountId(scope: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(scope)
    return Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].length > 0
      ? parsed[0]
      : undefined
  } catch {
    return undefined
  }
}

type ApprovalEvent = Extract<HermesTurnEvent, { type: 'approvals' }>
type ApprovalNotice = NonNullable<ApprovalEvent['scope']> & {
  requestId?: string
  pending: HermesApprovalView[]
  clarifies?: HermesClarifyView[]
}
export function hasBotApproval(bot: Bot, notice?: ApprovalNotice) {
  return sameHermesApprovalScope(notice, { botId: bot.id, sessionId: bot.activeSessionId, sessionKey: bot.hermesSessionKey })
}
export function hasBotClarify(bot: Bot, notice?: ApprovalNotice) {
  return Boolean(notice?.clarifies?.length) && sameHermesApprovalScope(notice, { botId: bot.id, sessionId: bot.activeSessionId, sessionKey: bot.hermesSessionKey })
}

type ApprovalSubmission = { requestId: string; approvalId: string; decision: ApprovalDecision; state: 'sending' | 'confirmed' | 'failed'; error?: string }

export const useHermesApprovalNotices = create<{
  byAccount: Record<string, ApprovalNotice>
  submissions: Record<string, ApprovalSubmission>
  invalidateAccounts: (accountIds?: ReadonlySet<string>) => void
  submit: (scope: string, record: ApprovalSubmission) => void
  observe: (event: ApprovalEvent) => void
  resolveItem: (accountId: string, scope: HermesApprovalScope, requestId: string, approvalId: string) => void
  resolveClarify: (accountId: string, scope: HermesApprovalScope, clarifyId: string) => void
  clear: (accountId: string, scope?: HermesApprovalScope) => void
}>((set, get) => ({
  byAccount: {},
  submissions: {},
  invalidateAccounts: accountIds => {
    useClarifySubmissions.getState().clear(accountIds)
    set(state => {
      if (!accountIds) return { byAccount: {}, submissions: {} }
      return {
        byAccount: Object.fromEntries(Object.entries(state.byAccount).filter(([id]) => !accountIds.has(id))),
        submissions: Object.fromEntries(Object.entries(state.submissions).filter(([scope]) => {
          const accountId = parseSubmissionScopeAccountId(scope)
          return Boolean(accountId) && !accountIds.has(accountId!)
        }))
      }
    })
  },
  submit: (scope, record) => set(state => {
    const { [scope]: _previous, ...other } = state.submissions
    return { submissions: { ...Object.fromEntries(Object.entries(other).slice(-63)), [scope]: record } }
  }),
  observe: ({ accountId, scope, requestId, pending, clarifies }) => {
    if (!scope?.botId) return
    const items = Array.isArray(clarifies) ? clarifies : []
    // A push can end the question while its conversation is unmounted.
    if (requestId || items.length || !pending.length) {
      useClarifySubmissions.getState().reconcile(clarifySubmissionScope(accountId, scope), { requestId, pending, clarifies: items }, true)
    }
    const current = get().byAccount[accountId]
    if (!pending.length && !items.length) {
      if (current && sameHermesApprovalScope(current, scope) && (!requestId || current.requestId === requestId)) {
        get().clear(accountId, scope)
      }
      return
    }
    if (!requestId && !items.length) return
    if (
      current &&
      current.requestId === requestId &&
      sameHermesApprovalScope(current, scope) &&
      JSON.stringify(current.pending) === JSON.stringify(pending) &&
      JSON.stringify(current.clarifies ?? []) === JSON.stringify(items)
    ) return
    set(state => ({
      byAccount: {
        ...state.byAccount,
        [accountId]: {
          ...scope,
          ...(requestId ? { requestId } : {}),
          pending,
          ...(items.length ? { clarifies: items } : {})
        }
      }
    }))
  },
  resolveItem: (accountId, scope, requestId, approvalId) => set(state => {
    const current = state.byAccount[accountId]
    if (!current || current.requestId !== requestId || !sameHermesApprovalScope(current, scope)) return state
    const pending = current.pending.filter(item => item.id !== approvalId)
    if (pending.length || current.clarifies?.length) {
      return { byAccount: { ...state.byAccount, [accountId]: { ...current, pending } } }
    }
    const { [accountId]: _removed, ...byAccount } = state.byAccount
    return { byAccount }
  }),
  resolveClarify: (accountId, scope, clarifyId) => set(state => {
    const current = state.byAccount[accountId]
    if (!current || !sameHermesApprovalScope(current, scope)) return state
    const clarifies = (current.clarifies ?? []).filter(item => item.id !== clarifyId)
    if (current.pending.length || clarifies.length) {
      const { clarifies: _prev, ...rest } = current
      return {
        byAccount: {
          ...state.byAccount,
          [accountId]: { ...rest, ...(clarifies.length ? { clarifies } : {}) }
        }
      }
    }
    const { [accountId]: _removed, ...byAccount } = state.byAccount
    return { byAccount }
  }),
  clear: (accountId, scope) => set(state => {
    const notice = state.byAccount[accountId]
    if (!notice || (scope && !sameHermesApprovalScope(notice, scope))) return state
    const { [accountId]: _cleared, ...byAccount } = state.byAccount
    return { byAccount }
  })
}))
