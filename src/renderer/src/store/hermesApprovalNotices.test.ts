import { expect, it } from 'vitest'
import { clarifySubmissionScope } from './hermesClarifySubmissions'
import { useHermesApprovalNotices } from './hermesApprovalNotices'

it('clears only the notice for the exact session confirmed empty by an approval read', () => {
  const scope = { botId: 'bot', sessionId: 'session-with-approval', sessionKey: 'selection' }
  const notice = { ...scope, requestId: 'request', pending: [{ id: 'ap', status: 'pending', title: 'Run ls' }] }
  useHermesApprovalNotices.setState({ byAccount: { account: notice } })
  const { clear } = useHermesApprovalNotices.getState()

  clear('account', { ...scope, sessionId: 'other-session' })
  clear('account', { ...scope, sessionKey: 'other-selection' })
  clear('another-account', scope)
  expect(useHermesApprovalNotices.getState().byAccount.account).toEqual(notice)

  clear('account', scope)
  expect(useHermesApprovalNotices.getState().byAccount).toEqual({})
})

it('keeps a notice for pending work and clears it when that request is empty', () => {
  const scope = { botId: 'other-bot', sessionId: 's-1', sessionKey: 'k-1' }
  const { observe } = useHermesApprovalNotices.getState()
  observe({
    type: 'approvals',
    accountId: 'acc-other',
    requestId: 'req-1',
    scope,
    pending: [{ id: 'ap-1', status: 'pending', title: 'Run ls' }]
  })
  expect(useHermesApprovalNotices.getState().byAccount['acc-other']).toEqual({
    ...scope,
    requestId: 'req-1',
    pending: [{ id: 'ap-1', status: 'pending', title: 'Run ls' }]
  })
  observe({ type: 'approvals', accountId: 'acc-other', requestId: 'req-1', scope, pending: [] })
  expect(useHermesApprovalNotices.getState().byAccount['acc-other']).toBeUndefined()
})

it('updates changed options and ignores a resolution from an old session or run', () => {
  const store = useHermesApprovalNotices.getState()
  const scope = { botId: 'bot', sessionId: 's' }
  const event = { type: 'approvals' as const, accountId: 'batch', requestId: 'r', scope }
  const first = { id: '1', status: 'pending', title: 'One' }
  const second = { ...first, id: '2', title: 'Two' }
  const items = () => useHermesApprovalNotices.getState().byAccount.batch?.pending
  store.observe({ ...event, pending: [first] })
  store.observe({ ...event, pending: [{ ...first, title: 'Updated', decisionOptions: ['deny'] }] })
  expect(items()?.[0]).toMatchObject({ title: 'Updated', decisionOptions: ['deny'] })
  store.observe({ ...event, scope: { ...scope, sessionId: 'other' }, pending: [] })
  expect(items()).toHaveLength(1)
  store.observe({ ...event, pending: [first, second] })
  store.resolveItem('batch', scope, 'older-run', '1')
  expect(items()).toHaveLength(2)
  store.resolveItem('batch', scope, 'r', '1')
  expect(items()).toEqual([second])
  store.resolveItem('batch', scope, 'r', '2')
  expect(items()).toBeUndefined()
})

it('does not wipe a restored notice (requestId undefined) on a requestId-scoped empty clear, but clears on unscoped empty clear', () => {
  const store = useHermesApprovalNotices.getState()
  const scope = { botId: 'bot-restored', sessionId: 's-restored' }
  const clarify = {
    id: 'cl-1',
    sessionId: 's-restored',
    questions: [{ qid: 'q-1', question: 'Which environment?', choices: ['staging', 'prod'] }]
  }

  // Restore a clarify notice with no requestId
  store.observe({
    type: 'approvals',
    accountId: 'acc-restored',
    scope,
    pending: [],
    clarifies: [clarify]
  })
  expect(useHermesApprovalNotices.getState().byAccount['acc-restored']).toMatchObject({
    ...scope,
    pending: [],
    clarifies: [clarify]
  })
  expect(useHermesApprovalNotices.getState().byAccount['acc-restored']?.requestId).toBeUndefined()

  // Live requestId-scoped empty clear must NOT wipe the restored notice
  store.observe({
    type: 'approvals',
    accountId: 'acc-restored',
    requestId: 'live-req-99',
    scope,
    pending: [],
    clarifies: []
  })
  expect(useHermesApprovalNotices.getState().byAccount['acc-restored']?.clarifies).toEqual([clarify])

  // Unscoped authoritative empty clear DOES clear the restored notice
  store.observe({
    type: 'approvals',
    accountId: 'acc-restored',
    scope,
    pending: [],
    clarifies: []
  })
  expect(useHermesApprovalNotices.getState().byAccount['acc-restored']).toBeUndefined()
})

it('serializes clarifySubmissionScope as all strings and drops matching, legacy-null, and malformed submission scopes on invalidateAccounts', () => {
  const scopeA = clarifySubmissionScope('acc-a', { botId: 'bot-a', sessionId: undefined, sessionKey: undefined })
  const scopeB = clarifySubmissionScope('acc-b', { botId: 'bot-b', sessionId: 's-b' })
  expect(JSON.parse(scopeA)).toEqual(['acc-a', 'bot-a', '', ''])
  expect(JSON.parse(scopeB)).toEqual(['acc-b', 'bot-b', 's-b', ''])

  const legacyNullScopeA = JSON.stringify(['acc-a', 'bot-a', null, null])
  const legacyNullScopeB = JSON.stringify(['acc-b', 'bot-b', null, null])
  const record = { requestId: 'req-1', approvalId: 'ap-1', decision: 'allow_once' as const, state: 'confirmed' as const }

  useHermesApprovalNotices.setState({
    byAccount: {},
    submissions: {
      [scopeA]: record,
      [scopeB]: record,
      [legacyNullScopeA]: record,
      [legacyNullScopeB]: record,
      'not-json': record,
      '[123,"bot"]': record
    }
  })

  useHermesApprovalNotices.getState().invalidateAccounts(new Set(['acc-a']))
  expect(Object.keys(useHermesApprovalNotices.getState().submissions).sort()).toEqual(
    [scopeB, legacyNullScopeB].sort()
  )
})
