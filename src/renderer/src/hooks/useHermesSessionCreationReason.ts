import { useSyncExternalStore } from 'react'
import { useBotStore } from '@/store/botStore'
import { useHermesApprovalNotices } from '@/store/hermesApprovalNotices'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { hermesSessionCreationReason } from '@/store/hermesSessionCreation'
import { useHermesSubagentProgress } from '@/store/hermesSubagentProgress'
import type { Bot } from '@/types'

function subscribe(listener: () => void) {
  const unsubscribe = [
    useBotStore.subscribe(listener),
    useHermesSessionActivity.subscribe(listener),
    useHermesApprovalNotices.subscribe(listener),
    useHermesSubagentProgress.subscribe(listener)
  ]
  return () => unsubscribe.forEach(stop => stop())
}

export function useHermesSessionCreationReason(bot?: Bot) {
  const read = () => hermesSessionCreationReason(useBotStore.getState(), bot)
  return useSyncExternalStore(subscribe, read, read)
}
