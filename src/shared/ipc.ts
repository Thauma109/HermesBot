/**
 * IPC contract between the renderer (via preload) and the main process.
 * Re-exported from domain modules so all `@shared/ipc` imports remain compatible.
 */
import type { HermesAdminRpcRequest } from './ipc/admin'
import type { HermesChatRpcRequest } from './ipc/chat'

export * from './ipc/channels'
export * from './ipc/proxy'
export * from './ipc/chat'
export * from './ipc/admin'
export * from './ipc/events'
export * from './ipc/validators'

export type HermesRpcRequest = HermesChatRpcRequest | HermesAdminRpcRequest

export type HermesRpcResponse =
  | { ok: true; data: unknown }
  | { ok: false; status: number; code?: string; message: string; body?: string; sessionId?: string; submissionId?: string; terminalReplyError?: true; admitted?: boolean }
