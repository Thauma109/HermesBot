import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import type { ApprovalDecision } from '@adapters/types'
import { sameHermesApprovalScope } from '@shared/hermesApprovals'
import type { HermesApprovalScope, HermesClarifyView, HermesPendingApprovals } from '@shared/ipc'
import { IconButton } from '@/components/ui/IconButton'
import { getBridge } from '@/lib/bridge'
import { t } from '@/lib/i18n'
import { canSendFromAccount } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { useHermesApprovalNotices } from '@/store/hermesApprovalNotices'
import { clarifyIdentity, clarifySubmissionScope, matchesPrompt, useClarifySubmissions } from '@/store/hermesClarifySubmissions'
import { clarifyRecordScope, readClarifyRecords, useHermesClarifyRecords } from '@/store/hermesClarifyRecords'
import { hermesLoginVersion, useHermesLoginVersion } from '@/store/hermesLogin'
import { ApprovalCard } from './ApprovalCard'
import {
  ClarifyCard, clarifyDraftFor, pruneClarifyDrafts, withClarifyDraft, withoutClarifyDraft,
  type ClarifyDraftsById
} from './ClarifyCard'

/** Readable receipt text for a decided approval. */
export function approvalDecisionLabel(decision: ApprovalDecision): string {
  switch (decision) {
    case 'allow_once': return t('允许一次')
    case 'allow_session': return t('本任务内允许')
    case 'allow_always': return t('始终允许')
    case 'deny': return t('拒绝')
    case 'deny_always': return t('始终拒绝')
    default: return decision
  }
}

type Props = HermesApprovalScope & {
  accountId: string; dashboard: boolean; restore: boolean
}

export function HermesChatApprovals(props: Props) {
  const version = useHermesLoginVersion(props.accountId)
  return <ScopedHermesChatApprovals key={version} {...props} version={version} />
}

/** Build the originating clarify/approval record scope so switching sessions mid-RPC never files receipts into the new session. */
export function buildApprovalReceiptScope(
  botId: string,
  accountId: string,
  sessionId?: string,
  sessionKey?: string
): string {
  return clarifyRecordScope({
    id: botId,
    activeAccountId: accountId,
    activeSessionId: sessionId,
    hermesSessionKey: sessionKey
  })
}

function sameReceiptSession(
  bot: { activeAccountId: string; activeSessionId?: string; hermesSessionKey?: string } | undefined,
  accountId: string,
  sessionId?: string,
  sessionKey?: string
): boolean {
  return Boolean(
    bot &&
    bot.activeAccountId === accountId &&
    (bot.activeSessionId ?? '') === (sessionId ?? '') &&
    (bot.hermesSessionKey ?? '') === (sessionKey ?? '')
  )
}

type LocalClarify = HermesClarifyView & { instance?: symbol }
type ApprovalSnapshot = Omit<HermesPendingApprovals, 'clarifies'> & {
  clarifies?: LocalClarify[]
  drafts?: ClarifyDraftsById
}

// Apply the list and invalidate expired answers and submissions together, even for batched pushes.
function receivedSnapshot(previous: ApprovalSnapshot, next: HermesPendingApprovals): ApprovalSnapshot {
  const { drafts } = previous
  // A clear followed by an identical prompt can arrive before the old DOM is replaced.
  if (next.clarifies?.length) {
    const current = new Map(previous.clarifies?.map(item => [item.id, item]))
    const clarifies = next.clarifies.map(item => {
      const prior = current.get(item.id)
      const same = prior && matchesPrompt(clarifyIdentity(prior, previous.requestId, drafts?.[item.id]), item, next.requestId)
      return { ...item, instance: same ? prior.instance : Symbol() }
    })
    next = { ...next, clarifies }
  }
  if (!drafts) return next
  if (next.approvalsUnsupported && !next.clarifies) return { ...next, drafts }
  return { ...next, drafts: pruneClarifyDrafts(drafts, next.clarifies ?? [], next.requestId) }
}

function ScopedHermesChatApprovals({ accountId, botId, sessionId, sessionKey, dashboard, restore, version }: Props & { version: number }) {
  const connected = useBotStore(s => canSendFromAccount(s.accounts[accountId]))
  const [snapshot, renderSnapshot] = useState<ApprovalSnapshot>({ pending: [] })
  // A push may replace a question before React commits the render or an older RPC settles.
  const latestSnapshot = useRef(snapshot)
  const setSnapshot = (update: (previous: ApprovalSnapshot) => ApprovalSnapshot) => {
    latestSnapshot.current = update(latestSnapshot.current)
    renderSnapshot(latestSnapshot.current)
  }
  const submissionScope = clarifySubmissionScope(accountId, { botId, sessionId, sessionKey })
  const submission = useHermesApprovalNotices(state => state.submissions[submissionScope])
  const busy = submission?.state === 'sending'
  const error = !snapshot.requestId || snapshot.requestId === submission?.requestId ? submission?.error : undefined
  const [selected, setSelected] = useState<{ requestId: string; approvalId: string }>()
  const [selectedClarifyId, setSelectedClarifyId] = useState<string>()
  const answersInScope = useClarifySubmissions(state => state.entries).filter(entry => entry.scope === submissionScope)
  // undefined before the first result; null after a successful check.
  const [lookupError, setLookupError] = useState<string | null>()
  const refreshRef = useRef<() => void>(() => {})
  const approvalRevision = useRef(0)
  const recover = Boolean(dashboard && sessionId && !sessionId.startsWith('draft_'))
  const shouldPoll = restore || snapshot.pending.length > 0 || Boolean(snapshot.clarifies?.length)
  const shouldPollRef = useRef(shouldPoll)
  useEffect(() => { shouldPollRef.current = shouldPoll }, [shouldPoll])

  useEffect(() => {
    const bridge = getBridge()?.hermes
    if (!bridge || !connected) {
      setSnapshot(previous => ({ pending: [], drafts: previous.drafts }))
      setLookupError(undefined)
      return
    }
    const scope = { botId, sessionId, sessionKey }
    let disposed = false
    const current = () => !disposed && hermesLoginVersion(accountId) === version
    let inFlight = false
    let again = false
    const refresh = async (): Promise<void> => {
      if (!current()) return
      if (inFlight) { again = true; return }
      inFlight = true
      const revision = approvalRevision.current
      try {
        const result = await bridge.rpc({ accountId, op: 'listApprovals', scope, ...(recover ? { restore: true } : {}) })
        if (current() && revision === approvalRevision.current) {
          if (result.ok) {
            const data = result.data as HermesPendingApprovals | undefined
            if (data && Array.isArray(data.pending) && (data.clarifies === undefined || Array.isArray(data.clarifies))) {
              useClarifySubmissions.getState().reconcile(submissionScope, data)
              setSnapshot(previous => receivedSnapshot(previous, data))
              const clarifies = Array.isArray(data.clarifies) ? data.clarifies : []
              if ((data.requestId && data.pending.length) || clarifies.length) {
                useHermesApprovalNotices.getState().observe({
                  type: 'approvals',
                  accountId,
                  scope,
                  requestId: data.requestId,
                  pending: data.pending,
                  ...(clarifies.length ? { clarifies } : {})
                })
              } else if (!data.pending.length && !clarifies.length && !data.approvalsUnsupported) {
                useHermesApprovalNotices.getState().clear(accountId, scope)
              }
              setLookupError(null)
            } else {
              setLookupError(t('网关返回的审批列表格式无效'))
            }
          } else {
            setLookupError(result.status ? t('{message}（{status}）', { message: t(result.message), status: result.status }) : t(result.message))
          }
        }
      } catch {
        if (current() && revision === approvalRevision.current) {
          setLookupError(t('暂时无法连接网关'))
        }
      } finally {
        inFlight = false
        if (again) { again = false; void refresh() }
      }
    }
    const unsubscribe = bridge.onEvent((event: HermesTurnEvent) => {
      if (!current() || event.type !== 'approvals' || event.accountId !== accountId || !sameHermesApprovalScope(event.scope, scope)) return
      const { requestId, pending, clarifies } = event
      const nextClarifies = Array.isArray(clarifies) ? clarifies : []
      if (requestId || nextClarifies.length || (!pending.length && !nextClarifies.length)) {
        useClarifySubmissions.getState().reconcile(submissionScope, event, true)
        // A pending read may have been sent before this live update. Its old list must not overwrite the event.
        approvalRevision.current++
        setSnapshot(previous => {
          if (pending.length || nextClarifies.length) {
            return receivedSnapshot(previous, {
              ...(requestId ? { requestId } : {}),
              pending,
              ...(nextClarifies.length ? { clarifies: nextClarifies } : {})
            })
          }
          return !requestId || previous.requestId === requestId ? { pending: [] } : previous
        })
        if (pending.length || nextClarifies.length) setLookupError(undefined)
      }
      void refresh()
    })
    // The request may belong to a previous mount of this session.
    const unsubscribeAnswers = useClarifySubmissions.subscribe((state, previous) => {
      const resolved = state.entries.find(entry => entry.scope === submissionScope && entry.state === 'confirmed' &&
        !previous.entries.includes(entry))
      if (!current() || !resolved) return
      approvalRevision.current++
      if (inFlight) again = true
      setSnapshot(before => ({
        ...before,
        drafts: withoutClarifyDraft(before.drafts, resolved.clarifyId),
        clarifies: before.clarifies?.filter(item => item.id !== resolved.clarifyId)
      }))
    })
    refreshRef.current = () => void refresh()
    void refresh()
    const timer = recover ? setInterval(() => {
      if (shouldPollRef.current && !inFlight && useHermesApprovalNotices.getState().submissions[submissionScope]?.state !== 'sending' && !document.hidden) void refresh()
    }, 5_000) : undefined
    const onFocus = () => { if (recover) void refresh() }
    window.addEventListener('focus', onFocus)
    return () => {
      disposed = true
      clearInterval(timer)
      unsubscribe()
      unsubscribeAnswers()
      window.removeEventListener('focus', onFocus)
    }
  }, [accountId, botId, sessionId, sessionKey, connected, recover, restore, submissionScope, version])

  const recordDecidedApproval = (approvalId: string, decision: ApprovalDecision) => {
    const approval = snapshot.pending.find(item => item.id === approvalId)
    const state = useBotStore.getState()
    const decidedBot = state.bots.find(candidate => candidate.id === botId)
    if (!approval || !decidedBot) return
    const lastMessage = sameReceiptSession(decidedBot, accountId, sessionId, sessionKey)
      ? state.messages[botId]?.at(-1)
      : undefined
    useHermesClarifyRecords.getState().record(
      buildApprovalReceiptScope(botId, accountId, sessionId, sessionKey),
      {
        id: `approval:${approvalId}`,
        kind: 'approval',
        outcome: 'submitted',
        questions: [{ qid: 'decision', question: approval.title || t('审批请求') }],
        answers: { decision: approvalDecisionLabel(decision) },
        ...(lastMessage?.id ? { afterMessageId: lastMessage.id } : {}),
        createdAt: Date.now()
      }
    )
  }

  const decide = async (approvalId: string, decision: ApprovalDecision, approvalRunId: string) => {
    const bridge = getBridge()?.hermes
    const current = useBotStore.getState()
    const bot = current.bots.find(candidate => candidate.id === current.selectedBotId)
    const submissions = useHermesApprovalNotices.getState()
    const active = submissions.submissions[submissionScope]
    if (!bridge || hermesLoginVersion(accountId) !== version || !canSendFromAccount(current.accounts[accountId]) ||
        active?.state === 'sending' || bot?.activeAccountId !== accountId ||
        !sameHermesApprovalScope({ botId, sessionId, sessionKey }, { botId: bot.id,
          sessionId: bot.activeSessionId, sessionKey: bot.hermesSessionKey })) return
    if (active?.state === 'confirmed' && active.requestId === approvalRunId && active.approvalId === approvalId) return
    const selected = { requestId: approvalRunId, approvalId, decision }
    submissions.submit(submissionScope, { ...selected, state: 'sending' })
    try {
      const result = await bridge.rpc({
        accountId, op: 'decideApproval', approvalId, decision, approvalRunId, scope: { botId, sessionId, sessionKey }
      })
      if (hermesLoginVersion(accountId) !== version) return
      if (!result.ok) throw new Error(result.message)
      approvalRevision.current++
      setSnapshot(previous => previous.requestId === approvalRunId
        ? { ...previous, pending: previous.pending.filter(approval => approval.id !== approvalId) }
        : previous)
      submissions.submit(submissionScope, { ...selected, state: 'confirmed' })
      submissions.resolveItem(accountId, { botId, sessionId, sessionKey }, approvalRunId, approvalId)
      recordDecidedApproval(approvalId, decision)
    } catch (err) {
      if (hermesLoginVersion(accountId) !== version) return
      submissions.submit(submissionScope, { ...selected, state: 'failed',
        error: err instanceof Error ? t(err.message) : t('暂时无法提交审批') })
    } finally {
      if (hermesLoginVersion(accountId) === version) refreshRef.current()
    }
  }

  const recordAnsweredClarify = (
    clarifyId: string,
    outcome: 'submitted' | 'cancelled',
    answers: Record<string, string | string[] | null>
  ) => {
    const questions = snapshot.clarifies?.find(item => item.id === clarifyId)?.questions
    if (!questions?.length) return
    const state = useBotStore.getState()
    const answeredBot = state.bots.find(candidate => candidate.id === botId)
    if (!answeredBot) return
    const lastMessage = sameReceiptSession(answeredBot, accountId, sessionId, sessionKey)
      ? state.messages[botId]?.at(-1)
      : undefined
    useHermesClarifyRecords.getState().record(
      buildApprovalReceiptScope(botId, accountId, sessionId, sessionKey),
      {
        id: clarifyId,
        outcome,
        questions,
        answers,
        ...(lastMessage?.id ? { afterMessageId: lastMessage.id } : {}),
        createdAt: Date.now()
      }
    )
  }

  const currentPrompt = (displayed: LocalClarify) => {
    const latest = latestSnapshot.current
    const item = latest.clarifies?.find(candidate => candidate.id === displayed.id)
    const identity = clarifyIdentity(displayed, snapshot.requestId, snapshot.drafts?.[displayed.id])
    return item && item.instance === displayed.instance && matchesPrompt(identity, item, latest.requestId) ? item : undefined
  }

  const decideClarify = async (
    displayed: LocalClarify,
    outcome: 'submitted' | 'cancelled',
    answers: Record<string, string | string[] | null>
  ) => {
    const bridge = getBridge()?.hermes
    const current = useBotStore.getState()
    const bot = current.bots.find(candidate => candidate.id === current.selectedBotId)
    const latest = latestSnapshot.current
    const clarifyId = displayed.id
    const item = currentPrompt(displayed)
    const submissions = useClarifySubmissions.getState()
    const active = submissions.entries.filter(entry => entry.scope === submissionScope)
    const prior = active.find(entry => entry.clarifyId === clarifyId)
    if (!bridge || !item || hermesLoginVersion(accountId) !== version || !canSendFromAccount(current.accounts[accountId]) ||
        active.some(entry => entry.state === 'sending') || prior?.state === 'confirmed' ||
        current.deletedHermesSessions.get(accountId)?.has(sessionId ?? '') || bot?.activeAccountId !== accountId ||
        !sameHermesApprovalScope({ botId, sessionId, sessionKey }, { botId: bot.id,
          sessionId: bot.activeSessionId, sessionKey: bot.hermesSessionKey })) return
    const token = Symbol()
    const identity = clarifyIdentity(item, latest.requestId, prior ?? latest.drafts?.[clarifyId])
    const nextSubmission = {
      ...identity, scope: submissionScope, accountId, sessionId, loginVersion: version, token, clarifyId, state: 'sending' as const, outcome,
      drafts: prior?.drafts ?? clarifyDraftFor(latest.drafts, item, latest.requestId)
    }
    submissions.put(nextSubmission)
    const pendingSubmission = () => useClarifySubmissions.getState().entries.find(entry => entry.token === token)
    // The shared submission now owns this form, including any edits after failure.
    setSnapshot(before => ({ ...before, drafts: withoutClarifyDraft(before.drafts, clarifyId) }))
    const receiptScope = buildApprovalReceiptScope(botId, accountId, sessionId, sessionKey)
    const receipt = () => readClarifyRecords(receiptScope).find(entry => entry.id === clarifyId)
    const before = receipt()
    try {
      const result = await bridge.rpc({
        accountId,
        op: 'decideClarify',
        clarifyId,
        botId,
        ...(sessionId ? { sessionId } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        outcome,
        answers
      })
      if (hermesLoginVersion(accountId) !== version) return
      if (sessionId && useBotStore.getState().deletedHermesSessions.get(accountId)?.has(sessionId)) return
      const submitted = pendingSubmission()
      if (!submitted) {
        // A successful answer can push the live clear before IPC returns.
        const notice = useHermesApprovalNotices.getState().byAccount[accountId]
        const replaced = sameHermesApprovalScope(notice, { botId, sessionId, sessionKey }) &&
          notice?.clarifies?.some(item => item.id === clarifyId)
        if (result.ok && !replaced && receipt() === before) recordAnsweredClarify(clarifyId, outcome, answers)
        return
      }
      if (!result.ok && (result.status !== 409 || result.message === '该问答正在提交中，请勿重复操作')) {
        throw new Error(result.message ? t(result.message) : t('暂时无法提交回答'))
      }
      submissions.put({ ...submitted, state: 'confirmed', drafts: {} })
      if (result.ok) recordAnsweredClarify(clarifyId, outcome, answers)
      const notices = useHermesApprovalNotices.getState()
      const notice = notices.byAccount[accountId]
      const pending = notice?.clarifies?.find(item => item.id === clarifyId)
      if (pending && matchesPrompt(submitted, pending, notice.requestId)) {
        notices.resolveClarify(accountId, { botId, sessionId, sessionKey }, clarifyId)
      }
    } catch (err) {
      const failed = pendingSubmission()
      if (hermesLoginVersion(accountId) !== version || !failed) return
      submissions.put({ ...failed, state: 'failed', error: err instanceof Error ? t(err.message) : t('暂时无法提交回答') })
    }
    refreshRef.current()
  }

  const requestId = snapshot.requestId
  const handled = submission?.state === 'confirmed'
  const pending = handled && submission.requestId === requestId
    ? snapshot.pending.filter(approval => approval.id !== submission.approvalId) : snapshot.pending
  const clarifies = (snapshot.clarifies ?? []).filter(item =>
    !answersInScope.some(entry =>
      entry.state === 'confirmed' && entry.clarifyId === item.id && matchesPrompt(entry, item, requestId)
    )
  )
  if (!connected) return null
  const lookupAlert = lookupError && (
    <p role="alert" className="text-status-error">
      {t('暂时无法核对审批是否仍有效。')}{t(lookupError)}
      <button type="button" className="ml-2 underline" onClick={() => refreshRef.current()}>{t('重新检查')}</button>
    </p>
  )
  if ((!requestId || !pending.length) && !clarifies.length) {
    const actions = snapshot.waitingActions ?? []
    const checkingWait = restore && recover
    if (!checkingWait && !error && !actions.length) return null
    return (
      <li className="mx-auto mt-2 w-full max-w-[720px] text-[12px] text-ink-secondary" data-chat-approval-status>
        {error && <p role="alert" className="text-status-error">{t(error)}</p>}
        {checkingWait && lookupAlert}
        {actions.map((action, index) => <p key={index} className="mb-1 whitespace-pre-wrap">{action}</p>)}
        {actions.length > 0 && <p>{t('请在能处理此请求的 Hermes 客户端继续。')}</p>}
        {checkingWait && !lookupError && !actions.length && (
          <p role="status">
            {lookupError === undefined
              ? t('正在检查待处理的审批或问题…')
              : snapshot.approvalsUnsupported
                ? t('当前网关不支持读取审批，请在 Hermes 原客户端检查待处理请求。')
                : t('网关报告此会话正在等待，但未返回可处理的审批或问题。')}
            {lookupError === null && <button type="button" className="ml-2 underline" onClick={() => refreshRef.current()}>{t('重新检查')}</button>}
          </p>
        )}
      </li>
    )
  }
  const hasApproval = Boolean(requestId && pending.length)
  const index = selected && selected.requestId === requestId ? pending.findIndex(item => item.id === selected.approvalId) : -1
  const position = Math.max(0, index)
  const approval = hasApproval ? pending[position]! : undefined
  const choices = approval?.decisionOptions?.length ? approval.decisionOptions : ['deny' as const]
  const currentSubmission = approval && submission?.requestId === requestId && submission.approvalId === approval.id ? submission : undefined

  const sending = answersInScope.find(entry => entry.state === 'sending')
  const preferred = sending?.clarifyId ?? selectedClarifyId ?? answersInScope.find(entry => entry.state === 'failed')?.clarifyId
  const clarifyIndex = clarifies.findIndex(item => item.id === preferred)
  const clarifyPosition = Math.max(0, clarifyIndex)
  const activeClarify = clarifies[clarifyPosition]
  const clarifySubmission = activeClarify && answersInScope.find(entry =>
    entry.clarifyId === activeClarify.id && matchesPrompt(entry, activeClarify, requestId))
  const clarifySending = Boolean(sending)
  const clarifyBusy = clarifySending || (activeClarify?.source === 'restored' && Boolean(lookupError))
  const clarifyError = activeClarify && clarifySubmission?.clarifyId === activeClarify.id ? clarifySubmission.error : undefined
  // A failed revalidation must not paint a gateway error over a live clarify: the card still
  // works, and the alert used to push the options down mid-click. Approval cards and restored
  // clarifies stay gated on a successful lookup (see `busy` below), so the failure has to stay
  // visible whenever either is active or no live request remains, otherwise the card locks with
  // no way to retry.
  const hasLiveRequest = pending.length > 0 || clarifies.some(item => item.source !== 'restored')
  const showLookupError = Boolean(lookupError) && (hasApproval || activeClarify?.source === 'restored' || !hasLiveRequest)

  return (
    <li className="mt-3" data-chat-approvals>
      {showLookupError && (
        <div className="mx-auto mb-2 max-w-[720px] text-[12px]">{lookupAlert}</div>
      )}
      {hasApproval && approval && requestId && (
        <ApprovalCard key={`${requestId}:${approval.id}`} busy={busy || Boolean(lookupError)}
          enterToAllowOnce={choices.includes('allow_once')}
          submitting={busy ? currentSubmission?.decision : undefined}
          navigation={pending.length > 1 && (
            <div className="mr-auto flex shrink-0 items-center gap-1 rounded-full border border-line px-0.5 text-ink-secondary" role="group" aria-label={t('切换待审批项')}>
              <IconButton label={t('上一项审批')} size="sm" className="size-6" disabled={busy || position === 0}
                onClick={() => setSelected({ requestId, approvalId: pending[position - 1]!.id })}>
                <ChevronLeft aria-hidden />
              </IconButton>
              <span className="text-[11.5px] tabular-nums" aria-label={t('第 {current} 项，共 {total} 项', { current: position + 1, total: pending.length })}>
                {position + 1} / {pending.length}
              </span>
              <IconButton label={t('下一项审批')} size="sm" className="size-6" disabled={busy || position === pending.length - 1}
                onClick={() => setSelected({ requestId, approvalId: pending[position + 1]!.id })}>
                <ChevronRight aria-hidden />
              </IconButton>
            </div>
          )}
          approval={{
            id: approval.id, status: approval.status, title: approval.title, detail: approval.detail,
            hasExplicitTitle: true, decisionOptions: choices
          }}
          onDecide={option => {
            const decision = choices.find(choice => choice === option.kind)
            if (decision) void decide(approval.id, decision, requestId)
          }}
        />
      )}
      {activeClarify && (
        <ClarifyCard
          key={activeClarify.id}
          clarify={activeClarify}
          busy={clarifyBusy}
          submitting={clarifySubmission?.state === 'sending' && clarifySubmission.clarifyId === activeClarify.id ? clarifySubmission.outcome : undefined}
          error={clarifyError}
          drafts={clarifySubmission?.drafts ?? clarifyDraftFor(snapshot.drafts, activeClarify, requestId)}
          onDraftsChange={next => {
            const item = currentPrompt(activeClarify)
            if (!item) return
            const submissions = useClarifySubmissions.getState()
            const prior = submissions.entries.find(entry => entry.scope === submissionScope && entry.clarifyId === item.id)
            if (prior) {
              if (prior.state === 'failed') submissions.put({ ...prior, drafts: next })
              return
            }
            setSnapshot(previous => ({
              ...previous, drafts: withClarifyDraft(previous.drafts, item, next, previous.requestId)
            }))
          }}
          navigation={clarifies.length > 1 && (
            <div className="mr-auto flex shrink-0 items-center gap-1 rounded-full border border-line px-0.5 text-ink-secondary" role="group" aria-label={t('切换待回答问题')}>
              <IconButton label={t('上一条问题')} size="sm" className="size-6" disabled={clarifySending || clarifyPosition === 0}
                onClick={() => setSelectedClarifyId(clarifies[clarifyPosition - 1]!.id)}>
                <ChevronLeft aria-hidden />
              </IconButton>
              <span className="text-[11.5px] tabular-nums" aria-label={t('第 {current} 条，共 {total} 条', { current: clarifyPosition + 1, total: clarifies.length })}>
                {clarifyPosition + 1} / {clarifies.length}
              </span>
              <IconButton label={t('下一条问题')} size="sm" className="size-6" disabled={clarifySending || clarifyPosition === clarifies.length - 1}
                onClick={() => setSelectedClarifyId(clarifies[clarifyPosition + 1]!.id)}>
                <ChevronRight aria-hidden />
              </IconButton>
            </div>
          )}
          onDecide={(outcome, answers) => {
            void decideClarify(activeClarify, outcome, answers)
          }}
        />
      )}
      {currentSubmission?.error && <p role="alert" className="mx-auto mb-2 max-w-[720px] text-[12px] text-status-error">{t(currentSubmission.error)}</p>}
    </li>
  )
}
