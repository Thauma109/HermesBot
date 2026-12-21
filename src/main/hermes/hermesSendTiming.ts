import type { HermesSessionDetails } from '@shared/ipc'

type SendTiming = NonNullable<HermesSessionDetails['sendTiming']>
export type HermesSendWork = NonNullable<SendTiming['firstWork']>['kind']

export function withFirstHermesSendWork(timing: SendTiming | undefined, kind: HermesSendWork, elapsedMs?: number) {
  if (!timing || timing.firstWork || timing.response || timing.forwarded ||
      elapsedMs === undefined || elapsedMs < timing.acceptedMs) return timing
  return { ...timing, firstWork: { kind, elapsedMs } }
}
