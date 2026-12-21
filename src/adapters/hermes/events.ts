import type { HermesMainEvent } from '@shared/ipc'

// `HermesAdapter.handleMainEvent` checks `event.requestId` before narrowing `event.type`;
// `login`, `sessionDetails`, and `sessionsChanged` variants of `HermesMainEvent` omit `requestId`.
export type HermesTurnEvent = HermesMainEvent & { requestId?: string }
