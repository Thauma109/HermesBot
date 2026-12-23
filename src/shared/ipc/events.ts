import type {
  HermesApprovalScope,
  HermesApprovalView,
  HermesClarifyView,
  HermesSessionDetails,
  HermesSubagentView,
  MuseMediaPartView,
  MuseToolCallView
} from './chat'

export interface HermesVoiceTranscriptEvent {
  accountId: string
  streamId: string
  kind: 'partial' | 'final' | 'error'
  text?: string
  transcript?: string
  provider?: string
  message?: string
}

export type HermesMainEvent =
  | { type: 'sessionDetails'; accountId: string; sessionId: string; details: HermesSessionDetails }
  | { type: 'sessionsChanged'; accountId: string; accountIds: string[]; sessionIds?: string[] }
  | { type: 'groupsChanged'; accountId: string; accountIds: string[]; roomIds?: string[]; broadcastId?: string }
  | { type: 'sessionsPushClosed'; accountId: string; accountIds: string[] }
  | { type: 'systemResume' }
  | { type: 'authExpired'; accountId: string; accountIds: string[]; message: string }
  | { type: 'accepted'; accountId: string; requestId: string; sessionId?: string }
  | {
      type: 'login'
      accountId: string
      signedIn: true
      authMode?: 'dashboard' | 'api-key'
      baseUrl?: string
      dashboardGroup?: string
      dashboardProfile?: string
      dashboardUser?: string
      loginReceipt?: string
      /** A manual probe restored the existing login without changing its identity. */
      recovery?: boolean
      affectedAccountIds?: string[]
      handle?: string
      displayName?: string
    }
  | {
      type: 'login'
      accountId: string
      signedIn: false
      affectedAccountIds?: string[]
      reason?: 'disconnect' | 'delete' | 'clear' | 'switch-user'
    }
  | {
      type: 'stream'
      accountId: string
      requestId?: string
      conversationId?: string
      sessionId?: string
      messageId: string
      replacesMessageId?: string
      text: string
      done: boolean
      tools?: MuseToolCallView[]
      media?: MuseMediaPartView[]
    }
  | {
      type: 'activity'
      accountId: string
      requestId?: string
      sessionId?: string
      activityCode: string
      activityText?: string
      activityEmoji?: string
      subagents?: number
      subagentList?: HermesSubagentView[]
      busy: boolean
    }
  | {
      type: 'approvals'
      accountId: string
      requestId?: string
      sessionId?: string
      scope?: HermesApprovalScope
      pending: HermesApprovalView[]
      clarifies?: HermesClarifyView[]
    }
  | {
      type: 'sideChatStream'
      accountId: string
      requestId: string
      sessionId?: string
      messageId: string
      text: string
      done: boolean
      tools?: MuseToolCallView[]
    }
