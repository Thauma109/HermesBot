import { asObj } from './parse'

export const REWIND_UNCONFIRMED = '网关未确认回退，请刷新会话后再试'

type MutationTarget = { sessionId: string; profile?: string; requestId?: string } & (
  | { operation: 'rewind'; targetMessageId: number; source: 'gateway' | 'ipc' }
  | { operation: 'branch'; fallback: boolean }
  | { operation: 'workspace' }
)

function countAtLeast(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
}

// Validate before consuming returned content or IDs. Only the IPC success
// envelope can stand alone: the socket also maps false and null results to {}.
export function matchesSessionMutationReceipt(value: unknown, expected: MutationTarget): boolean {
  const result = asObj(value)
  if (!result || result.error || result.ok === false || result.success === false || result.applied === false ||
      result.accepted === false || result.committed === false || result.deferred === true) return false
  const { operation, sessionId, requestId, profile } = expected
  if (!Object.keys(result).length) return operation === 'rewind' && expected.source === 'ipc'
  if (profile !== undefined && result.profile !== undefined && result.profile !== profile) return false

  if (operation === 'branch') {
    if (result.parent_session_id !== undefined && result.parent_session_id !== sessionId) return false
    // session.branch_stored and session.create return the child in session_id.
    if (expected.fallback) {
      return (requestId === undefined || result.idempotency_key === undefined || result.idempotency_key === requestId) &&
        result.status !== 'rejected' && result.status !== 'deferred' && result.status !== 'failed'
    }
  }
  if (result.status !== undefined && result.status !== 'committed' && result.status !== 'noop') return false
  if (result.operation !== undefined && result.operation !== operation) return false
  if (requestId !== undefined && result.request_id !== undefined && result.request_id !== requestId) return false
  if (result.session_id !== undefined && result.session_id !== sessionId &&
      !(operation === 'branch' && result.session_id === result.branched_session_id)) return false
  if (operation === 'branch') return result.status !== 'noop' // stored_session_id also identifies the child.
  if (result.stored_session_id !== undefined && result.stored_session_id !== sessionId) return false
  if (operation === 'workspace') {
    const policy = asObj(result.policy)
    return (typeof result.cwd === 'string' && result.cwd.trim().length > 0) ||
      (typeof policy?.cwd === 'string' && policy.cwd.trim().length > 0) ||
      result.status === 'committed' || result.status === 'noop' ||
      result.ok === true || result.success === true ||
      result.committed === true || result.applied === true
  }

  if (result.rewound === false || result.status === 'noop') return false
  if (result.sessionId !== undefined && result.sessionId !== sessionId) return false
  // A rewind removes the selected row itself. Older IPC replies use zero as
  // a placeholder when the gateway omitted its count.
  if (result.rewound_count !== undefined && !countAtLeast(result.rewound_count, 1)) return false
  if (result.rewoundCount !== undefined && !countAtLeast(result.rewoundCount, 0)) return false
  const { targetMessageId } = expected
  for (const head of [result.new_head_id, result.newHeadId]) {
    if (head != null && (!countAtLeast(head, 0) || head >= targetMessageId)) return false
  }
  const target = asObj(result.target_message)
  if (result.target_message != null && !target) return false
  if (target?.session_id !== undefined && target.session_id !== sessionId) return false
  if (target?.role !== undefined && target.role !== 'user') return false
  for (const id of [result.target_message_id, result.targetMessageId, target?.id]) {
    if (id !== undefined && id !== targetMessageId && id !== String(targetMessageId)) return false
  }
  return expected.source === 'ipc' || result.rewound_count !== undefined || result.status === 'committed' ||
    result.ok === true || result.success === true || result.committed === true ||
    result.applied === true || result.rewound === true
}
