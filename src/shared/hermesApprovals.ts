import type { HermesApprovalScope } from './ipc'

export function sameHermesApprovalScope(a: HermesApprovalScope | undefined, b: HermesApprovalScope | undefined): boolean {
  return Boolean(a?.botId && b && a.botId === b.botId &&
    a.sessionId === b.sessionId && a.sessionKey === b.sessionKey)
}
