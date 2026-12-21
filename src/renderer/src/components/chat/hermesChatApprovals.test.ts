import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import type { HermesPendingApprovals, HermesRpcRequest } from '@shared/ipc'
import type { Bot, BotAccount } from '@/types'
import { startAdapterBridge } from '@/services/adapterBridge'
import { useBotStore } from '@/store/botStore'
import { useClarifySubmissions } from '@/store/hermesClarifySubmissions'
import { readClarifyRecords, useHermesClarifyRecords } from '@/store/hermesClarifyRecords'
import { useHermesApprovalNotices } from '@/store/hermesApprovalNotices'
import { buildApprovalReceiptScope, HermesChatApprovals } from './HermesChatApprovals'

type View = { snapshot: HermesPendingApprovals; state: Map<number, unknown> }
const hooks = vi.hoisted(() => ({
  view: undefined as View | undefined, stateIndex: 0, effects: [] as Array<() => void | (() => void)>
}))
const card = vi.hoisted(() => vi.fn<(props: { onDecide: (option: { kind: string }) => void }) => null>(() => null))
vi.mock('./ApprovalCard', () => ({ ApprovalCard: card }))
const clarifyCard = vi.hoisted(() => vi.fn<(props: {
  clarify: { id: string }
  busy?: boolean
  error?: string
  drafts?: Record<string, { selected: string[]; customEnabled: boolean; customText: string; openText: string }>
  onDraftsChange?: (drafts: Record<string, { selected: string[]; customEnabled: boolean; customText: string; openText: string }>) => void
  onDecide: (outcome: 'submitted' | 'cancelled', answers: Record<string, string | string[] | null>) => void
  navigation?: React.ReactNode
}) => null>(() => null))
vi.mock('./ClarifyCard', async (importOriginal) => {
  const real = await importOriginal<typeof import('./ClarifyCard')>()
  return { ...real, ClarifyCard: clarifyCard }
})
vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  const create = (initializer?: import('zustand').StateCreator<unknown>) => {
    if (!initializer) return create
    const store = createStore(initializer)
    return Object.assign((select: (state: unknown) => unknown) => select(store.getState()), store)
  }
  return { create }
})
vi.mock('react', async original => {
  const react = await original<typeof React>()
  return { ...react,
    useEffect: (effect: () => void | (() => void)) => hooks.effects.push(effect),
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
    useRef: (initial: unknown) => {
      const view = hooks.view
      if (!view) return react.useRef(initial)
      const index = hooks.stateIndex++
      if (!view.state.has(index)) view.state.set(index, { current: initial })
      return view.state.get(index)
    },
    useState: (initial: unknown) => {
      const state = react.useState(initial)
      const view = hooks.view
      if (!view) return state
      const index = hooks.stateIndex++
      if (!initial || typeof initial !== 'object' || !('pending' in initial)) {
        const value = view.state.has(index) ? view.state.get(index) : state[0]
        return [value, (next: React.SetStateAction<unknown>) => {
          view.state.set(index, typeof next === 'function' ? next(view.state.get(index)) : next)
        }]
      }
      return [view.snapshot, (next: React.SetStateAction<HermesPendingApprovals>) => {
        view.snapshot = typeof next === 'function' ? next(view.snapshot) : next
      }]
    } }
})

const bot: Bot = { id: 'unit-bot', name: 'Fixture', emoji: '', description: '', platformId: 'hermes', groupId: 'unit',
  accountIds: ['local-account', 'other-account'], activeAccountId: 'local-account', memory: [], notes: '', createdAt: 0, unread: 0 }
const { activeAccountId: accountId, id: botId } = bot
const account = (id: string): BotAccount => ({ id, platformId: 'hermes', handle: id, displayName: id, status: 'online' })
const stored = 'stored-session'
const pending: HermesPendingApprovals = { requestId: 'fixture-run', pending: [
  { id: 'fixture-approval', title: 'Fixture approval', status: 'pending', decisionOptions: ['allow_once', 'deny'] }
] }
const listeners = new Set<(event: HermesTurnEvent) => void>()
const emit = (event: HermesTurnEvent) => listeners.forEach(fn => fn(event))
const state = useBotStore.getState
const approvals = useHermesApprovalNotices.getState
const decisions = vi.fn(async (_req: HermesRpcRequest) => ({ ok: true }))
const lookup = vi.fn<() => Promise<unknown>>()
const answer = vi.fn<() => Promise<unknown>>()
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const cleanups: Array<() => void> = []

beforeEach(() => {
  answer.mockReset().mockResolvedValue({ ok: true })
  lookup.mockReset().mockResolvedValue({ ok: true, data: pending })
  decisions.mockClear()
  card.mockClear()
  approvals().invalidateAccounts()
  useHermesClarifyRecords.getState().clearAll()
  useBotStore.setState({ bots: [bot], accounts: { [accountId]: account(accountId), 'other-account': account('other-account') },
    selectedBotId: botId, typing: {}, messages: {}, chatActionErrors: {} })
  vi.stubGlobal('React', React)
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), electron: { hermes: {
    authStatus: async () => ({ accountId, signedIn: true, authMode: 'api-key' }),
    onEvent: (listener: Parameters<typeof listeners.add>[0]) => { listeners.add(listener); return () => listeners.delete(listener) },
    rpc: async (req: HermesRpcRequest) => {
      if (req.op === 'decideApproval') return decisions(req)
      if (req.op === 'listApprovals') return lookup()
      if (req.op === 'decideClarify') return answer()
      if (req.op === 'listSessions') return { ok: true, data: [{ id: stored, title: 'Bot Chat' }] }
      return { ok: true, data: [] }
    }
  } } })
  cleanups.push(startAdapterBridge())
})

afterEach(() => {
  cleanups.splice(0).reverse().forEach(cleanup => cleanup())
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const activeBot = () => state().bots[0]!

function renderApprovals(view: View, restore = false) {
  const active = activeBot()
  hooks.view = view
  hooks.stateIndex = 0
  const html = renderToStaticMarkup(React.createElement(HermesChatApprovals, { accountId: active.activeAccountId, botId,
    sessionId: active.activeSessionId, sessionKey: active.hermesSessionKey, dashboard: restore, restore }))
  hooks.view = undefined
  const [syncPoll, subscribe] = hooks.effects.splice(0)
  return { html, mount: () => {
    syncPoll!()
    const cleanup = subscribe!()
    if (cleanup) cleanups.push(cleanup)
  } }
}

async function readPendingApprovals() {
  const view: View = { snapshot: { pending: [] }, state: new Map() }
  renderApprovals(view).mount()
  await tick()
  expect(view.snapshot).toEqual(pending)
  renderApprovals(view)
}

it('shows pending approvals in a discovered Bot Chat and sends allow_once only when selected', async () => {
  await state().refreshHermesChat(botId)
  expect(activeBot().activeSessionId).toBe(stored)
  await readPendingApprovals()
  expect(decisions).not.toHaveBeenCalled()
  card.mock.lastCall![0].onDecide({ kind: 'allow_once' })
  expect(decisions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    decision: 'allow_once', scope: { botId, sessionId: stored }
  }))
})

it.each(['relogin', 'credential owner rebinding'])('ignores stale approval reads after %s', async transition => {
  await state().switchHermesSession(botId, stored)
  let release!: (reply: unknown) => void
  lookup.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  const oldView: View = { snapshot: { pending: [] }, state: new Map() }
  renderApprovals(oldView).mount()

  if (transition === 'relogin') {
    emit({ type: 'login', accountId, signedIn: false })
    emit({ type: 'login', accountId, signedIn: true })
  } else {
    emit({ type: 'login', accountId: 'other-account', signedIn: true, affectedAccountIds: ['other-account', accountId] })
  }
  emit({ type: 'approvals', accountId, scope: { botId, sessionId: stored }, requestId: pending.requestId!, pending: pending.pending })
  release({ ok: true, data: pending })
  await tick()
  expect(oldView.snapshot).toEqual({ pending: [] })

  await readPendingApprovals()
  expect(decisions).not.toHaveBeenCalled()
  card.mock.lastCall![0].onDecide({ kind: 'deny' })
  expect(decisions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ decision: 'deny' }))
})

it.each([
  ['failed', { ok: false, status: 502, message: '网关暂不可达' }, '网关暂不可达'],
  ['empty', { ok: true, data: { pending: [] } }, '未返回可处理的审批或问题'],
  ['unsupported', { ok: true, data: { pending: [], approvalsUnsupported: true } }, '当前网关不支持读取审批'],
  ['invalid', { ok: true, data: {} }, '网关返回的审批列表格式无效']
] as const)('explains a %s lookup with no card and recovers when waiting', async (_case, first, detail) => {
  await state().switchHermesSession(botId, stored)
  vi.stubGlobal('document', { hidden: false })
  vi.useFakeTimers()
  lookup.mockResolvedValueOnce(first)
  const view: View = { snapshot: { pending: [] }, state: new Map() }
  const initial = renderApprovals(view, true)
  expect(initial.html).toContain('正在检查待处理的审批或问题')
  initial.mount()
  await vi.advanceTimersByTimeAsync(0)

  const { html } = renderApprovals(view, true)
  expect(html).toContain(detail)
  expect(html).toContain('重新检查')
  expect(html).not.toContain('data-chat-approvals')
  expect(renderApprovals(view).html).toBe('')
  expect(decisions).not.toHaveBeenCalled()

  await vi.advanceTimersByTimeAsync(5_000)
  const recovered = renderApprovals(view, true).html
  expect(recovered).toContain('data-chat-approvals')
  expect(recovered).not.toContain('重新检查')
  expect(decisions).not.toHaveBeenCalled()
  card.mock.lastCall![0].onDecide({ kind: 'deny' })
  expect(decisions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    decision: 'deny', approvalId: pending.pending[0]!.id, scope: { botId, sessionId: stored }
  }))
})
function navButton(node: unknown, label: string): { disabled?: boolean; onClick?: () => void } {
  if (Array.isArray(node)) {
    for (const child of node) {
      try { return navButton(child, label) } catch { continue }
    }
  }
  if (React.isValidElement(node)) {
    const props = node.props as { label?: string; disabled?: boolean; onClick?: () => void; children?: unknown }
    if (props.label === label) return { disabled: props.disabled, onClick: props.onClick }
    return navButton(props.children, label)
  }
  throw new Error(`nav button ${label} not found`)
}

function navClick(node: unknown, label: string): () => void {
  const btn = navButton(node, label)
  if (btn.onClick) return btn.onClick
  throw new Error(`nav button ${label} missing onClick`)
}

it('keeps each clarify draft by id across navigation and clears it after submit', async () => {
  await state().switchHermesSession(botId, stored)
  const c1 = { id: 'c-switch-1', sessionId: stored, questions: [
    { qid: 'q1', question: 'Mode?', choices: ['Fast', 'Safe'] },
    { qid: 'q2', question: 'Note?', choices: ['A', 'B'] }
  ] }
  const c2 = { id: 'c-switch-2', sessionId: stored, questions: [
    { qid: 'q1', question: 'Other?', choices: ['X', 'Y'] }
  ] }
  lookup.mockResolvedValue({ ok: true, data: { pending: [], clarifies: [c1, c2] } })
  const view: View = { snapshot: { pending: [] }, state: new Map() }
  renderApprovals(view).mount()
  await tick()
  const captured = () => {
    clarifyCard.mockClear()
    renderApprovals(view)
    return clarifyCard.mock.lastCall![0]
  }
  const first = captured()
  expect(first.clarify.id).toBe('c-switch-1')
  const edited = {
    q1: { selected: ['Fast'], customEnabled: false, customText: '', openText: '' },
    q2: { selected: [], customEnabled: true, customText: '自定义答案XYZ', openText: '' }
  }
  first.onDraftsChange!(edited)
  expect(captured().drafts).toEqual(edited)
  navClick(first.navigation, '下一条问题')()
  const second = captured()
  expect(second.clarify.id).toBe('c-switch-2')
  expect(second.drafts?.q1?.selected).toEqual([])
  expect(second.drafts?.q1?.customText).toBe('')
  navClick(second.navigation, '上一条问题')()
  expect(captured().drafts).toEqual(edited)
  lookup.mockResolvedValueOnce({ ok: true, data: { pending: [], clarifies: [c2] } })
  captured().onDecide('submitted', { q1: 'Fast', q2: '自定义答案XYZ' })
  await tick()
  await tick()
  expect(captured().clarify.id).toBe('c-switch-2')
  emit({ type: 'approvals', accountId, scope: { botId, sessionId: stored }, pending: [], clarifies: [c1 as never, c2 as never] })
  await tick()
  await tick()
  const revived = captured()
  expect(revived.clarify.id).toBe('c-switch-1')
  expect(revived.drafts?.q1?.selected).toEqual([])
  expect(revived.drafts?.q2?.customText).toBe('')
  expect(revived.drafts?.q2?.customEnabled).toBe(false)
})

async function editedClarify() {
  await state().switchHermesSession(botId, stored)
  const prompt = { id: 'same', sessionId: stored, source: 'live' as const, questions: [
    { qid: 'text', question: 'Name?' },
    { qid: 'choice', question: 'Mode?', choices: ['A', 'B'] }
  ] }
  const initial = { pending: [], requestId: 'run', clarifies: [prompt] }
  const view: View = { snapshot: initial, state: new Map() }
  const read = () => {
    clarifyCard.mockClear()
    renderApprovals(view)
    return clarifyCard.mock.lastCall![0]
  }
  const edited = {
    text: { selected: [], customEnabled: false, customText: '', openText: 'old text' },
    choice: { selected: ['A'], customEnabled: false, customText: '', openText: '' }
  }
  read().onDraftsChange!(edited)
  expect(read().drafts).toEqual(edited)
  const push = (data: HermesPendingApprovals) => emit({
    type: 'approvals', accountId, scope: { botId, sessionId: stored }, ...data
  })
  const mount = () => renderApprovals(view).mount()
  return { initial, prompt, edited, read, push, mount, view }
}

it.each(['omitted', 'empty', 'push'] as const)('drops drafts after a confirmed empty list (%s), even if the same question returns', async kind => {
  const { mount, push, initial, read } = await editedClarify()
  lookup.mockResolvedValueOnce({ ok: true, data: kind === 'empty' ? { pending: [], clarifies: [] } : { pending: [] } })
  mount()
  if (kind === 'push') push({ pending: [], requestId: 'run' })
  else await tick()
  push(initial)
  expect(read().drafts?.text?.openText).toBe('')
  expect(read().drafts?.choice?.selected).toEqual([])
})

it.each(['text', 'choices', 'mode', 'run'])('does not carry answers into a new prompt with reused IDs and different %s', async change => {
  const { initial, prompt, mount, push, read } = await editedClarify()
  mount()
  const questions = structuredClone(prompt.questions)
  if (change === 'text') questions[0]!.question = 'Other?'
  if (change === 'choices') questions[1]!.choices = ['C', 'D']
  if (change === 'mode') Object.assign(questions[1]!, { multiSelect: true })
  push({ ...initial, requestId: change === 'run' ? 'next-run' : 'run', clarifies: [{ ...prompt, questions }] })
  expect(read().drafts?.text?.openText).toBe('')
  expect(read().drafts?.choice?.selected).toEqual([])
  push(initial)
  expect(read().drafts?.text?.openText).toBe('')
})

it('preserves drafts through a stale empty lookup, unrelated clear, lookup failure and restored equivalent question', async () => {
  const { initial, prompt, edited, mount, push, read } = await editedClarify()
  let release!: () => void
  lookup.mockReturnValueOnce(new Promise(resolve => { release = () => resolve({ ok: true, data: { pending: [] } }) }))
    .mockResolvedValue({ ok: false, status: 502, message: 'lookup failed' })
  mount()
  push(initial)
  push({ pending: [], requestId: 'older-run' })
  release()
  await tick()
  expect(read().drafts).toEqual(edited)
  push({ pending: [], clarifies: [{ ...prompt, source: 'restored', questions: [
    prompt.questions[0]!, { qid: 'choice', question: 'Mode?', choicesOffered: ['A', 'B'], multiSelect: false }
  ] }] })
  expect(read().drafts).toEqual(edited)
})

it.each(['restored-edit', 'restored-first'])('keeps a known live request ID through %s', async change => {
  const { initial, prompt, edited, mount, push, read } = await editedClarify()
  mount()
  if (change === 'restored-first') push({ pending: [] })
  push({ pending: [], clarifies: [{ ...prompt, source: 'restored' }] })
  read().onDraftsChange!(edited)
  push(initial)
  expect(read().drafts).toEqual(edited)
  push({ ...initial, requestId: 'next' })
  expect(read().drafts?.text?.openText).toBe('')
})

it.each([
  ['new prompt', 200], ['new prompt', 409], ['new prompt', 503],
  ['gone and back', 200], ['gone and back', 503], ['new run', 409]
] as const)('ignores a late reply for a reused clarify ID (%s, %i)', async (change, status) => {
  const { initial, prompt, edited, mount, push, read } = await editedClarify()
  let release!: () => void
  answer.mockReturnValueOnce(new Promise(resolve => { release = () => resolve({ ok: status === 200, status, message: 'old error' }) }))
  lookup.mockResolvedValue({ ok: false, message: 'lookup unavailable' })
  mount()
  push(initial)
  read().onDecide('submitted', { text: 'old text' })
  expect(read().busy).toBe(true)
  if (change === 'gone and back') push({ pending: [] })
  push({
    ...initial,
    requestId: change === 'new run' ? 'next' : initial.requestId,
    clarifies: change === 'new prompt' ? [{ ...prompt, questions: [{ qid: 'text', question: 'Other?' }] }] : [prompt]
  })
  expect(read().busy).toBe(false)
  const fresh = { text: { ...edited.text, openText: 'new text' } }
  read().onDraftsChange!(fresh)
  release()
  await tick()
  expect(read().drafts).toEqual(fresh)
  expect(read().error).toBeUndefined()
  expect(approvals().byAccount[accountId]?.clarifies?.[0]?.id).toBe(prompt.id)
})

it('ignores draft and submit callbacks from a rendered card after a replacement push', async () => {
  const { initial, read, edited, mount, push } = await editedClarify()
  mount()
  const stale = read()
  push({ ...initial, requestId: 'new-turn' })
  const fresh = { text: { ...edited.text, openText: 'new text' } }
  read().onDraftsChange!(fresh)
  stale.onDraftsChange!(edited)
  stale.onDecide('submitted', { text: 'old text' })
  expect(answer).not.toHaveBeenCalled()
  expect(read().drafts).toEqual(fresh)
})

it.each(['edited', 'prefilled', 'cancelled'])('rejects the old %s card after a clear and identical push in one task', async mode => {
  const { initial, prompt, mount, push, read, edited } = await editedClarify()
  mount()
  push({ pending: [] })
  const same = { ...initial, clarifies: [{ ...prompt, answers: { text: 'prefilled' } }] }
  push(same)
  if (mode === 'edited') read().onDraftsChange!(edited)
  const stale = read()
  push({ pending: [], requestId: initial.requestId })
  push(same)
  stale.onDraftsChange!(edited)
  stale.onDecide(mode === 'cancelled' ? 'cancelled' : 'submitted', { text: stale.drafts!.text!.openText })
  expect(answer).not.toHaveBeenCalled()
  expect(read().drafts?.text?.openText).toBe('prefilled')
})

it('accepts clicks on a continuously visible question through an equivalent push', async () => {
  const { initial, mount, push, read } = await editedClarify()
  mount()
  push(initial)
  const visible = read()
  push(structuredClone(initial))
  visible.onDecide('submitted', { text: 'old text' })
  expect(answer).toHaveBeenCalledTimes(1)
})

it('records a successful answer when the live clear arrives before the RPC response', async () => {
  const { initial, mount, push, read } = await editedClarify()
  lookup.mockResolvedValue({ ok: false, message: 'lookup unavailable' })
  mount()
  push(initial)
  read().onDecide('submitted', { text: 'old text' })
  push({ pending: [] })
  await tick()
  expect(readClarifyRecords(buildApprovalReceiptScope(botId, accountId, stored))).toMatchObject([
    { id: 'same', answers: { text: 'old text' } }
  ])
})

it('does not let an earlier success overwrite a later answer for a reused ID', async () => {
  const { initial, mount, push, read } = await editedClarify()
  let release!: () => void
  answer.mockReturnValueOnce(new Promise(resolve => { release = () => resolve({ ok: true }) }))
  lookup.mockResolvedValue({ ok: false, message: 'lookup unavailable' })
  mount()
  push(initial)
  read().onDecide('submitted', { text: 'old text' })
  push({ ...initial, requestId: 'new-turn' })
  read().onDecide('submitted', { text: 'new text' })
  await tick()
  release()
  await tick()
  expect(readClarifyRecords(buildApprovalReceiptScope(botId, accountId, stored))).toMatchObject([
    { id: 'same', answers: { text: 'new text' } }
  ])
})

it('keeps the current draft when the gateway reports a concurrent submission', async () => {
  const { initial, edited, mount, push, read } = await editedClarify()
  const message = '该问答正在提交中，请勿重复操作'
  lookup.mockResolvedValue({ ok: false, message: 'lookup unavailable' })
  answer.mockResolvedValueOnce({ ok: false, status: 409, message })
  mount()
  push(initial)
  read().onDecide('submitted', { text: 'old text' })
  await tick()
  expect(read().drafts).toEqual(edited)
  expect(read().error).toBe(message)
  expect(approvals().byAccount[accountId]?.clarifies).toEqual(initial.clarifies)
})

it('retains a pending answer through an equivalent refresh, then reports errors and permits retry', async () => {
  const { initial, prompt, edited, mount, push, read } = await editedClarify()
  lookup.mockResolvedValue({ ok: false, message: 'lookup unavailable' })
  answer.mockResolvedValueOnce({ ok: false, status: 503, message: 'submit unavailable' })
  mount()
  push(initial)
  read().onDecide('submitted', { text: 'old text' })
  push({ pending: [], clarifies: [{ ...prompt, source: 'restored' }] })
  expect(read().busy).toBe(true)
  push(initial)
  await tick()
  expect(read().error).toBe('submit unavailable')
  expect(read().drafts).toEqual(edited)
  read().onDecide('submitted', { text: 'old text' })
  await tick()
  expect(answer).toHaveBeenCalledTimes(2)
  expect(approvals().byAccount[accountId]).toBeUndefined()
})

async function remountWhileSubmitting(outcome: 'submitted' | 'cancelled' = 'submitted') {
  const { initial, edited, read } = await editedClarify()
  let release!: (ok: boolean) => void
  answer.mockReturnValueOnce(new Promise(resolve => {
    release = ok => resolve(ok ? { ok: true } : { ok: false, status: 503, message: 'try again' })
  }))
  read().onDecide(outcome, outcome === 'submitted' ? { text: 'old text', choice: 'A' } : {})
  const returnToQuestion = async () => {
    const remounted: View = { snapshot: { pending: [] }, state: new Map() }
    lookup.mockResolvedValue({ ok: true, data: initial })
    renderApprovals(remounted).mount()
    await tick()
    return () => {
      clarifyCard.mockClear()
      renderApprovals(remounted)
      return clarifyCard.mock.lastCall?.[0]
    }
  }
  return { initial, edited, release, returnToQuestion }
}

it.each(['submitted', 'cancelled'] as const)('keeps the %s answer locked after remount and resolves the visible card once', async outcome => {
  const { edited, release, returnToQuestion } = await remountWhileSubmitting(outcome)
  const read = await returnToQuestion()
  const visible = read()!
  expect(visible.busy).toBe(true)
  expect(visible.drafts).toEqual(edited)
  visible.onDecide('submitted', {})
  visible.onDecide('cancelled', {})
  expect(answer).toHaveBeenCalledTimes(1)
  release(true)
  await tick()
  expect(read()).toBeUndefined()
  expect(readClarifyRecords(buildApprovalReceiptScope(botId, accountId, stored))).toMatchObject([{ id: 'same', outcome }])
})

it.each(['before', 'after'])('restores the exact draft and error when a reply fails %s remount', async timing => {
  const { edited, release, returnToQuestion } = await remountWhileSubmitting()
  if (timing === 'before') release(false)
  const read = await returnToQuestion()
  if (timing === 'after') release(false)
  await tick()
  expect(read()!.busy).toBe(false)
  expect(read()!.drafts).toEqual(edited)
  expect(read()!.error).toBe('try again')
  const changed = { ...edited, text: { ...edited.text, openText: 'retry' } }
  read()!.onDraftsChange!(changed)
  const again = await returnToQuestion()
  expect(again()!.drafts).toEqual(changed)
  lookup.mockResolvedValue({ ok: true, data: { pending: [] } })
  again()!.onDecide('submitted', { text: 'retry' })
  await tick()
  expect(answer).toHaveBeenCalledTimes(2)
  expect(readClarifyRecords(buildApprovalReceiptScope(botId, accountId, stored))).toMatchObject([{ answers: { text: 'retry' } }])
})

it('returns to the actual pending question if it is no longer the first card', async () => {
  const { initial, edited, release } = await remountWhileSubmitting()
  const other = { ...initial.clarifies[0]!, id: 'other' }
  lookup.mockResolvedValue({ ok: true, data: { ...initial, clarifies: [other, ...initial.clarifies] } })
  const remounted: View = { snapshot: { pending: [] }, state: new Map() }
  renderApprovals(remounted).mount()
  await tick()
  renderApprovals(remounted)
  expect(clarifyCard.mock.lastCall![0]).toMatchObject({ clarify: { id: 'same' }, busy: true, drafts: edited })
  release(false)
  await tick()
  renderApprovals(remounted)
  expect(clarifyCard.mock.lastCall![0]).toMatchObject({ clarify: { id: 'same' }, error: 'try again', drafts: edited })
})

it('clears an unmounted attempt on a matching push and ignores its late failure after identical reuse', async () => {
  const { release, returnToQuestion } = await remountWhileSubmitting()
  const clear = (requestId: string) => emit({
    type: 'approvals', accountId, scope: { botId, sessionId: stored }, pending: [], requestId
  })
  clear('older')
  expect(useClarifySubmissions.getState().entries).toHaveLength(1)
  clear('run')
  expect(useClarifySubmissions.getState().entries).toHaveLength(0)
  const read = await returnToQuestion()
  release(false)
  await tick()
  expect(read()!.drafts?.text?.openText).toBe('')
  expect(read()!.error).toBeUndefined()
  expect(read()!.busy).toBe(false)
})

it('forgets a hidden answer on login replacement, without affecting other accounts', async () => {
  const { release } = await remountWhileSubmitting()
  emit({ type: 'login', accountId: 'other-account', signedIn: false })
  expect(useClarifySubmissions.getState().entries).toHaveLength(1)
  emit({ type: 'login', accountId, signedIn: false })
  expect(useClarifySubmissions.getState().entries).toHaveLength(0)
  release(true)
  await tick()
  expect(readClarifyRecords(buildApprovalReceiptScope(botId, accountId, stored))).toEqual([])
})

it('drops an unmounted submission on confirmed session deletion and ignores its late success', async () => {
  const { release } = await remountWhileSubmitting()
  state().clearHermesSessionCache(accountId, stored)
  release(true)
  await tick()
  expect(readClarifyRecords(buildApprovalReceiptScope(botId, accountId, stored))).toEqual([])
})

it('shows retry alert and keeps clarify navigation enabled when live and restored clarifies coexist with a lookup error (C3)', async () => {
  await state().switchHermesSession(botId, stored)
  const liveClarify = { id: 'c-live', sessionId: stored, questions: [{ qid: 'q1', question: 'Live?', choices: ['Yes', 'No'] }] }
  const restoredClarify = { id: 'c-restored', sessionId: stored, source: 'restored' as const, questions: [{ qid: 'q1', question: 'Restored?', choices: ['A', 'B'] }] }
  lookup.mockResolvedValue({ ok: false, status: 503, message: '网关暂不可用' })

  const view: View = {
    snapshot: { pending: [], clarifies: [liveClarify as never, restoredClarify as never] },
    state: new Map()
  }
  renderApprovals(view, true).mount()
  await tick()

  const capture = () => {
    clarifyCard.mockClear()
    const { html } = renderApprovals(view, true)
    return { html, props: clarifyCard.mock.lastCall![0] }
  }

  // On live clarify: lookup error stays hidden so options are not pushed down, card is interactive, next nav works.
  const onLive = capture()
  expect(onLive.props.clarify.id).toBe('c-live')
  expect(onLive.props.busy).toBe(false)
  expect(onLive.html).not.toContain('重新检查')
  const nextBtn = navButton(onLive.props.navigation, '下一条问题')
  expect(nextBtn.disabled).toBe(false)

  // Switch to restored clarify: lookup error + retry button MUST be shown, card submit is busy,
  // AND previous navigation MUST remain enabled (no deadlock).
  nextBtn.onClick!()
  const onRestored = capture()
  expect(onRestored.props.clarify.id).toBe('c-restored')
  expect(onRestored.props.busy).toBe(true)
  expect(onRestored.html).toContain('重新检查')
  const prevBtn = navButton(onRestored.props.navigation, '上一条问题')
  expect(prevBtn.disabled).toBe(false)

  // Navigate back to live clarify cleanly.
  prevBtn.onClick!()
  const backOnLive = capture()
  expect(backOnLive.props.clarify.id).toBe('c-live')
  expect(backOnLive.props.busy).toBe(false)

  // Negative case: while submitting a clarify answer (`sending`), navigation MUST be disabled.
  let releaseDecide!: () => void
  const prevRpc = (window as unknown as { electron: { hermes: { rpc: (req: HermesRpcRequest) => Promise<unknown> } } }).electron.hermes.rpc
  ;(window as unknown as { electron: { hermes: { rpc: (req: HermesRpcRequest) => Promise<unknown> } } }).electron.hermes.rpc = async (req: HermesRpcRequest) => {
    if (req.op === 'decideClarify') return new Promise(resolve => { releaseDecide = () => resolve({ ok: true }) })
    return prevRpc(req)
  }
  backOnLive.props.onDecide('submitted', { q1: 'Yes' })
  const whileSending = capture()
  expect(whileSending.props.busy).toBe(true)
  expect(navButton(whileSending.props.navigation, '下一条问题').disabled).toBe(true)
  releaseDecide()
  await tick()
})

it('does not re-render a confirmed clarify as a zombie card when listApprovals still returns it (including after remount)', async () => {
  const { initial, mount, read, view } = await editedClarify()
  lookup.mockResolvedValue({ ok: true, data: initial })
  mount()
  await tick()

  // Submit and confirm while listApprovals continues returning the same clarify (eventual consistency).
  read().onDecide('submitted', { text: 'old text', choice: 'A' })
  await tick()
  await tick()

  expect(useClarifySubmissions.getState().entries).toMatchObject([{ clarifyId: 'same', state: 'confirmed' }])
  clarifyCard.mockClear()
  const afterRefresh = renderApprovals(view)
  expect(clarifyCard).not.toHaveBeenCalled()
  expect(afterRefresh.html).not.toContain('data-chat-approvals')

  // Unmount and remount into the same session while listApprovals still returns the stale clarify.
  const remounted: View = { snapshot: { pending: [] }, state: new Map() }
  renderApprovals(remounted).mount()
  await tick()
  clarifyCard.mockClear()
  const afterRemount = renderApprovals(remounted)
  expect(clarifyCard).not.toHaveBeenCalled()
  expect(afterRemount.html).not.toContain('data-chat-approvals')

  // Once the gateway stops returning it or emits a new run with the same ID, a new prompt can render again.
  lookup.mockResolvedValueOnce({ ok: true, data: { ...initial, requestId: 'next-run' } })
  const nextMount: View = { snapshot: { pending: [] }, state: new Map() }
  renderApprovals(nextMount).mount()
  await tick()
  clarifyCard.mockClear()
  renderApprovals(nextMount)
  expect(clarifyCard).toHaveBeenCalledTimes(1)
  expect(clarifyCard.mock.lastCall![0].clarify.id).toBe('same')
})
