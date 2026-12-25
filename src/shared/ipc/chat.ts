import type { HermesBotAuthor } from '../hermesChatVisibility'
import type { HermesReasoningEffort } from '../hermesSettings'
import type { HermesSystemNotice } from '../hermesSystemNotices'
import type { HermesProviderQuota } from './admin'

export type { HermesBotAuthor, HermesSystemNotice }

export type AttachmentDownloadResult = { url: string; state: 'completed' | 'cancelled' | 'interrupted' }

/** Renderer-safe option chip widget (onboarding Kai/Juno, etc.). */
export interface MuseToolCallView {
  delegations?: HermesSubagentView[]
  id: string
  name: string
  toolType?: string
  status: 'running' | 'completed' | 'errored' | 'unknown'
  summary?: string
}

export interface MuseMediaPartView {
  kind: 'image' | 'file'
  path: string
  name?: string
  imageId?: string
  sizeLabel?: string
  mimeType?: string
}

export interface HermesModelOption {
  id: string
  root?: string
  provider?: string
}

export interface HermesModelCatalog {
  options: HermesModelOption[]
  profileModel?: string
  profileProvider?: string
}

export interface HermesAccountQuotaOverview {
  profileProvider?: string
  providers: Array<HermesProviderQuota & { provider: string }>
  providersFailed: boolean
}

export interface HermesSessionModel extends HermesModelOption {
  reasoningEffort?: HermesReasoningEffort
}

export interface HermesModelSwitchWarning {
  kind?: string
  title?: string
  message: string
}

export interface HermesModelSwitchConfirmation {
  confirmRequired: true
  confirmToken: string
  message: string
  targetModel?: string
  targetProvider?: string
  warnings?: HermesModelSwitchWarning[]
}

export type HermesSessionPolicyResult = HermesSessionModel | HermesModelSwitchConfirmation

export interface HermesToolHistoryRow {
  id: string
  role: 'user' | 'assistant'
  createdAt: number
  hermesSteer?: boolean
  tools?: Array<Pick<MuseToolCallView, 'id' | 'name' | 'status' | 'summary'> & { historyOffset?: number }>
}

export interface HermesToolHistoryPage {
  rows: HermesToolHistoryRow[]
  nextOffset?: number
}

export interface HermesContextUsage {
  used: number
  limit: number
  estimated: boolean
}

export interface HermesCompaction {
  at: number
  before?: number
  after?: number
}

export interface HermesTodoItem {
  id?: string
  content: string
  status: string
}

export interface HermesSessionUpdatedNotice {
  at: number
  operation?: string
  title?: string
  cwd?: string
}

export interface HermesSessionDetails {
  usage?: HermesContextUsage
  totals?: { input: number; output: number; reasoning?: number }
  performance?: { tokensPerSecond?: number; cacheHitPercent?: number; averageLatencySeconds?: number; apiCalls?: number }
  compressionCount?: number
  compaction?: HermesCompaction
  title?: string
  cwd?: string
  todos?: HermesTodoItem[]
  todoRevision?: number
  queueHeld?: boolean
  warning?: string
  sessionUpdated?: HermesSessionUpdatedNotice
  sendTiming?: {
    localWaitMs?: number
    acceptedMs: number
    firstWork?: { kind: 'reasoning' | 'tool'; elapsedMs: number }
    firstContentMs?: number
    response?: 'streamed' | 'complete' | 'empty'
    forwarded?: true
  }
}

export interface HermesCompressionReply extends HermesSessionDetails {
  status: 'compressed' | 'noop'
}

/** One bot-to-bot exchange as a single collapsed card in the transcript. */
export interface HermesRelayRound {
  /** `sent` when this session asked the other bot, `received` when the other bot asked it. */
  direction: 'sent' | 'received'
  /** The other bot: profile id for a sent round, display name for a received one. */
  other: string
  question: string
  answer?: string
  /** False when this sent round is a one-way notification that does not expect a reply. */
  expectsReply?: boolean
  /** True once the gateway confirmed delivery finished (or failed) without a reply. */
  settled?: boolean
  /** True when the gateway reported the delivery failed or errored. */
  failed?: boolean
  /** Gateway status of the delivery, e.g. `@english answered.` or `@english notified.`. */
  status?: string
  at: number
}

export interface HermesTranscriptMessage {
  id: string
  submissionId?: string
  role: 'user' | 'assistant'
  text: string
  createdAt: number
  hermesSteer?: boolean
  botAuthor?: HermesBotAuthor
  /** The relayed bot question this reply answers, when the turn was started by another bot. */
  botReplyTo?: HermesBotAuthor
  /** Present when the row belongs to a bot-to-bot exchange that renders as one card. */
  relayRound?: HermesRelayRound
  /** Present when the row is a Hermes-authored system notice, failure boundary, or timeline event. */
  systemNotice?: HermesSystemNotice
  tools?: MuseToolCallView[]
  media?: MuseMediaPartView[]
}

// Older gateways acknowledge a successful DELETE with a revision or an empty
// body. A negative receipt must never be treated as a successful transport ack.
export function sessionDeletionRejected(result: unknown): boolean {
  if (!result || typeof result !== 'object') return result === false
  const receipt = result as Record<string, unknown>
  return receipt.ok === false || receipt.success === false || receipt.deleted === false || receipt.deleted === 0
}

export interface HermesSessionPage {
  rows: HermesSessionSummary[]
  /** Number of gateway rows before filtering hidden workers or collapsing duplicate hits. */
  rawCount: number
}

export interface HermesSessionSummary {
  id: string
  rootId?: string
  title?: string | null
  model?: string | null
  source?: string | null
  profile?: string
  startedAt?: string | number | null
  lastActive?: string | number | null
  preview?: string | null
  botAuthor?: HermesBotAuthor
  messageCount?: number
  toolCallCount?: number
  pinned?: boolean
  archived?: boolean
}

export interface HermesSidebarError {
  profile: string
  message?: string
  code?: string
}

export interface HermesSidebarProfileFailure {
  failed: boolean
  retry?: boolean
  error?: string
}

export interface HermesSidebarSessionsSlice {
  sessions: HermesSessionSummary[]
  failed?: boolean
  retry?: boolean
  total?: number
  profilesTruncated?: Record<string, boolean>
  profilesUsage?: Record<string, { tokens: number; costUsd: number }>
  profilesFailed?: string[]
  profilesFailedDetails?: Record<string, HermesSidebarProfileFailure>
  errors?: HermesSidebarError[]
}

export interface HermesSidebarSessionsResult {
  supported: boolean
  recents: HermesSidebarSessionsSlice
  cron: HermesSidebarSessionsSlice
  messaging: HermesSidebarSessionsSlice
  errors: HermesSidebarError[]
  profilesFailed?: string[]
  profilesFailedDetails?: Record<string, HermesSidebarProfileFailure>
}

export interface HermesSessionTimelineEntry {
  rowId: number
  preview: string
  timestamp: number
}

export interface HermesSessionTimelineResult {
  supported: boolean
  sessionId: string
  profile?: string
  entries: HermesSessionTimelineEntry[]
  pagination: {
    limit: number
    afterRowId: number
    returned: number
    total: number
    hasMore: boolean
    nextCursor: number | null
  }
}

export interface HermesSessionAroundResult {
  supported: boolean
  sessionId: string
  profile?: string
  messages: HermesTranscriptMessage[]
  pagination: {
    /** Raw window edges, including hidden tool calls and other non-display rows. */
    firstRowId?: number
    lastRowId?: number
    rowId: number
    limit: number
    returned: number
    order: 'oldest'
    offset: number
    total: number
    hasOlder: boolean
    hasNewer: boolean
  }
}

export interface HermesLatestDescendantResult {
  supported: boolean
  found: boolean
  requestedSessionId: string
  sessionId: string
  path: string[]
  changed: boolean
}

export interface HermesBranchStoredResult {
  sessionId: string
  storedSessionId?: string
  messageCount?: number
  messagesOmitted?: boolean
  fallbackUsed?: boolean
}

export interface HermesRewindSessionResult {
  sessionId: string
  rewoundCount: number
  targetMessageId: number
  targetText?: string
  revision?: number
  executionGeneration?: number
  newHeadId?: number | null
}

export interface HermesSetSessionWorkspaceResult {
  sessionId: string
  cwd: string
  revision?: number
  executionGeneration?: number
}

export interface HermesReplaceQueuedPromptResult {
  admissionId: string
  status: string
  sessionId?: string
}

export interface HermesResumeQueueResult {
  resumed: boolean
  supported: boolean
}

export interface HermesStopBackgroundProcessResult {
  stopped: boolean
  status?: string
  killed?: number
  delegations?: number
}

export interface HermesEmptySessionsCountResult {
  supported: boolean
  count: number
}

export interface HermesEmptySessionsDeleteResult {
  supported: boolean
  ok: boolean
  deleted: number
}

export interface HermesBulkDeleteSessionsResult {
  supported: boolean
  ok: boolean
  deleted: number
  deletedIds?: string[]
  skippedActive: string[]
}

export type HermesLiveSessionStatus = 'working' | 'waiting' | 'idle' | 'unsupported'

export interface HermesBackgroundProcess {
  id: string
  status: 'running' | 'exited' | 'unknown'
  command?: string
  commandText?: string
  commandTruncated?: boolean
  script?: string
  pid?: number
  startedAt?: number
  observedAt?: number
  exitedAt?: number
  uptimeSeconds?: number
  exitCode?: number
  completionReason?: 'exited' | 'killed' | 'lost'
  resultText?: string
  resultTruncated?: boolean
}

export interface HermesRecordedBackgroundProcesses {
  source: 'transcript'
  runningCount: number
  processes: HermesBackgroundProcess[]
}

export type HermesBackgroundProcessDetails = HermesBackgroundProcess[] | HermesRecordedBackgroundProcesses | 'unsupported'

export interface HermesToolCallDetail {
  backgroundProcessId?: string
  id: string
  name: string
  status: string
  arguments?: string
  output?: string
}

export interface HermesSubagentView {
  delegationId?: string
  subagentId?: string
  context?: string
  result?: string
  id: string
  parentId?: string
  depth?: number
  goal: string
  status: string
  model?: string
  toolCount?: number
  lastTool?: string
  childSessionId?: string
}

export interface HermesDelegationOutcome {
  delegationId: string
  statuses: ('completed' | 'failed' | null)[]
}

export interface HermesDelegationRecovery {
  tasks: HermesSubagentView[]
  outcomes: HermesDelegationOutcome[]
}

export interface HermesApprovalView {
  id: string
  status: string
  title: string
  detail?: string
  approvalType?: string
  host?: string
  decisionOptions?: Array<'allow_once' | 'allow_session' | 'allow_always' | 'deny' | 'deny_always'>
  reason?: string
  raw?: unknown
}

export interface HermesApprovalScope {
  botId: string
  sessionId?: string
  sessionKey?: string
}

export interface HermesClarifyQuestion {
  qid: string
  question: string
  choices?: string[] | null
  choicesOffered?: string[] | null
  multiSelect?: boolean
}

export interface HermesClarifyView {
  id: string
  sessionId: string
  questions: HermesClarifyQuestion[]
  answers?: Record<string, string | string[] | null> | null
  owner?: string | null
  source?: 'live' | 'restored'
}

export interface HermesPendingApprovals {
  requestId?: string
  pending: HermesApprovalView[]
  clarifies?: HermesClarifyView[]
  waitingActions?: string[]
  approvalsUnsupported?: boolean
}

export interface HermesForceInterruptResult {
  stopped: boolean
  alreadyIdle?: boolean
  reason?: string
}

export interface HermesVoiceTranscribeStartResult {
  active: boolean
  reason?: string
}

export interface HermesVoiceTranscribeFinishResult {
  transcript: string
  provider?: string
  fallbackRequired?: boolean
  reason?: string
}

export interface HermesVoiceTranscribeCancelResult {
  cancelled: boolean
}

export interface HermesVoiceChunkPayload {
  accountId: string
  streamId: string
  pcm: Uint8Array
}

export type HermesGroupChatMemberTarget =
  | { kind: 'local'; profile?: string }
  | { kind: 'peer'; profile?: string; peerId?: string; installationId?: string; capabilityDigest?: string }

/** A gateway group is distinct from a local sidebar section and a Bot session. */
export interface HermesGroupChatMember {
  id: string
  name: string
  /** Exact non-empty `display_name` stored on the gateway, omitted when unset server-side. */
  displayName?: string
  profile?: string
  handle?: string
  target?: HermesGroupChatMemberTarget
}

export interface HermesGroupChat {
  roomId: string
  profile: string
  name: string
  members: HermesGroupChatMember[]
  /** Classic Desktop rooms mirror a bounded history instead of serving groups.log. */
  recentMessages?: HermesGroupChatLog['messages']
  updatedAt?: number
  revision?: number
  latestSeq?: number
  authorityEpoch?: number
  disbandedAt?: number
}

export interface HermesGroupChatList {
  rooms: HermesGroupChat[]
  /** The classic mirror has independent freshness from the gateway list. */
  classicUnread?: boolean
  /** On a partial read, preserve the last known rooms for these profiles. */
  unreadProfiles: string[]
}

export interface HermesGroupChatAttachment {
  attachmentId: string
  kind: string
  name: string
  mime: string
  size?: number
}

export interface HermesGroupChatEventTool {
  id?: string
  name: string
  status?: string
  summary?: string
}

export interface HermesGroupChatEvent {
  seq: number
  eventId?: string
  kind: string
  author?: string
  actorKind?: 'user' | 'member' | 'system'
  memberId?: string
  text?: string
  threadId?: string
  createdAt?: number
  scheduled?: boolean
  attachments?: HermesGroupChatAttachment[]
  tools?: HermesGroupChatEventTool[]
  messageEventId?: string
  routedMemberIds?: string[]
  routedEveryone?: boolean
  discussionEventId?: string
  activityStatus?: string
  messageCount?: number
  members?: HermesGroupChatMember[]
  previousMembers?: HermesGroupChatMember[]
  reason?: string
  error?: string
}

export interface HermesGroupChatLog {
  messages: { seq: number; author: string; memberId?: string; text: string; createdAt?: number }[]
  events?: HermesGroupChatEvent[]
  /** Sequence of the last event consumed, including non-message events. */
  cursor: number
  hasMore: boolean
  epoch?: number
}

export interface HermesGroupChatCapabilities {
  driver: boolean
  persistentProcess: boolean
  methods: string[]
  features: string[]
  seatableProfiles: string[]
  maxLogLimit?: number
}

export type HermesGroupChatRouting = 'auto' | 'everyone' | 'lead'

export interface HermesGroupChatContext {
  purpose: string
  notes: string
  routing?: HermesGroupChatRouting
  leadMemberId?: string
}

export interface HermesGroupChatMemberActivity {
  memberId: string
  profile?: string
  status: 'working' | 'queued' | 'idle' | 'blocked' | 'failed'
  phase?: string
  toolName?: string
  summary?: string
}

export interface HermesGroupChatPendingAction {
  kind: 'approval' | 'retry' | 'discard'
  memberId: string
  taskId: string
  executionGeneration: number
  requestId?: string
  approval?: {
    requestId?: string
    promptId?: string
    command?: string
    description?: string
    choices?: string[]
    toolName?: string
  }
}

export interface HermesGroupChatDriverStatus {
  working?: boolean
  blocked?: boolean
  memberActivity?: HermesGroupChatMemberActivity[]
  counts?: Record<string, number>
  pendingActions?: HermesGroupChatPendingAction[]
  maxRounds?: number | null
  maxContinues?: number
  routingModes?: string[]
}

export interface HermesGroupChatState {
  room: HermesGroupChat
  context?: HermesGroupChatContext | null
  changeEvents?: boolean
  driverStatus?: HermesGroupChatDriverStatus
}

export interface HermesGroupChatSendResult {
  accepted: boolean
  clientEventId: string
  driverStarted?: boolean
  event?: HermesGroupChatEvent
}

export interface HermesGroupChatUploadResult {
  attachmentId: string
  kind: string
  name: string
  mime: string
  size?: number
  sha256?: string
}

export interface HermesGroupChatDownloadResult {
  attachmentId: string
  kind: string
  name: string
  mime: string
  size?: number
  dataBase64: string
}

export type HermesChatRpcRequest =
  | { accountId: string; op: 'listGroupChats' }
  | { accountId: string; op: 'getGroupChatCapabilities'; profile?: string }
  | { accountId: string; op: 'getGroupChatState'; profile: string; roomId: string; includeDisbanded?: boolean }
  | { accountId: string; op: 'getGroupChatLog'; profile: string; roomId: string; sinceSeq?: number; limit?: number; includeDisbanded?: boolean }
  | {
      accountId: string
      op: 'sendGroupChatMessage'
      profile: string
      roomId: string
      eventId: string
      text: string
      threadId?: string
      attachments?: HermesGroupChatAttachment[]
    }
  | {
      accountId: string
      op: 'uploadGroupChatAttachment'
      profile: string
      roomId: string
      uploadId: string
      kind: string
      name: string
      mime: string
      dataBase64: string
    }
  | { accountId: string; op: 'downloadGroupChatAttachment'; profile: string; roomId: string; eventId: string; attachmentId: string }
  | { accountId: string; op: 'stopGroupChat'; profile: string; roomId: string; cancelId?: string }
  | { accountId: string; op: 'continueGroupChat'; profile: string; roomId: string; discussionEventId: string }
  | { accountId: string; op: 'retryGroupChatTask'; profile: string; roomId: string; taskId: string; memberId: string; executionGeneration: number }
  | {
      accountId: string
      op: 'approveGroupChatAction'
      profile: string
      roomId: string
      memberId: string
      taskId: string
      executionGeneration: number
      requestId: string
      choice: 'once' | 'deny'
    }
  | {
      accountId: string
      op: 'createGroupChat'
      profile?: string
      roomId: string
      name: string
      members: Array<{ memberId: string; profile: string; handle: string; displayName?: string; target?: HermesGroupChatMemberTarget }>
    }
  | { accountId: string; op: 'renameGroupChat'; profile: string; roomId: string; eventId: string; name: string }
  | {
      accountId: string
      op: 'updateGroupChatMembers'
      profile: string
      roomId: string
      eventId: string
      expectedRevision: number
      members: Array<{ memberId: string; profile?: string; handle: string; displayName?: string; target?: HermesGroupChatMemberTarget }>
    }
  | {
      accountId: string
      op: 'updateGroupChatContext'
      profile: string
      roomId: string
      eventId: string
      purpose: string
      notes: string
      routing?: HermesGroupChatRouting
      leadMemberId?: string
    }
  | { accountId: string; op: 'disbandGroupChat'; profile: string; roomId: string; cancelId?: string }
  | {
      accountId: string
      op: 'setSessionPolicy'
      sessionId: string
      model?: { id: string; provider: string }
      reasoningEffort?: HermesReasoningEffort
      confirm?: string
    }
  | { accountId: string; op: 'prepareSend' }
  | { accountId: string; op: 'listSessions'; withPageInfo?: boolean; limit?: number; offset?: number; mainOnly?: boolean }
  | { accountId: string; op: 'searchSessions'; withPageInfo?: boolean; query: string; limit?: number; offset?: number }
  | { accountId: string; op: 'updateSession'; sessionId: string; title?: string; pinned?: boolean; archived?: boolean }
  | { accountId: string; op: 'markSessionRead'; sessionId: string; replyId: string }
  | { accountId: string; op: 'exportSession'; sessionId: string }
  | { accountId: string; op: 'createSession'; title?: string; model?: string }
  | { accountId: string; op: 'deleteSession'; sessionId: string }
  | { accountId: string; op: 'getSessionMessages'; sessionId: string; previewOnly?: boolean; recentOnly?: boolean; includeReadState?: boolean; offset?: number; beforeCursor?: string; archiveWindow?: true; delegationIds?: string[] }
  | { accountId: string; op: 'getSidebarSessions'; recentsProfile?: string; recentsLimit?: number; cronLimit?: number; messagingLimit?: number }
  | { accountId: string; op: 'getSessionTimeline'; sessionId: string; limit?: number; afterRowId?: number }
  | { accountId: string; op: 'getSessionMessagesAround'; sessionId: string; rowId: number; limit?: number }
  | { accountId: string; op: 'getSessionLatestDescendant'; sessionId: string }
  | {
      accountId: string
      op: 'branchStoredSession'
      parentSessionId: string
      idempotencyKey?: string
      throughMessageId?: number
      title?: string
      messages?: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>
    }
  | { accountId: string; op: 'countEmptySessions' }
  | { accountId: string; op: 'deleteEmptySessions' }
  | { accountId: string; op: 'bulkDeleteSessions'; ids: string[] }
  | { accountId: string; op: 'getSessionSubagents'; sessionId: string }
  | { accountId: string; op: 'getSessionToolHistory'; sessionId: string; offset: number }
  | { accountId: string; op: 'getSessionToolDetail'; sessionId?: string; sessionKey?: string; botId?: string; toolId: string; historyOffset?: number }
  | { accountId: string; op: 'transcribeAudio'; dataUrl: string; mimeType?: string }
  | { accountId: string; op: 'startVoiceTranscribeStream'; streamId: string; sampleRate: number }
  | { accountId: string; op: 'finishVoiceTranscribeStream'; streamId: string }
  | { accountId: string; op: 'cancelVoiceTranscribeStream'; streamId: string }
  | { accountId: string; op: 'speakText'; text: string }
  | { accountId: string; op: 'listApprovals'; scope?: HermesApprovalScope; restore?: boolean }
  | {
      accountId: string
      op: 'decideApproval'
      scope?: HermesApprovalScope
      approvalRunId?: string
      approvalId: string
      decision: 'allow_once' | 'allow_session' | 'allow_always' | 'deny' | 'deny_always'
    }
  | {
      accountId: string
      op: 'decideClarify'
      clarifyId: string
      botId?: string
      sessionId?: string
      sessionKey?: string
      outcome: 'submitted' | 'cancelled'
      answers: Record<string, string | string[] | null>
    }
  | { accountId: string; op: 'sessionModel'; sessionId: string; skipCatalog?: true }
  | { accountId: string; op: 'sessionContext'; sessionId: string }
  | { accountId: string; op: 'rewindSession'; sessionId: string; targetMessageId: number; preserveCompactionHandoff?: boolean; requestId?: string }
  | { accountId: string; op: 'setSessionWorkspace'; sessionId: string; cwd: string; requestId?: string }
  | { accountId: string; op: 'replaceQueuedPrompt'; sessionId: string; admissionId: string; text: string; submissionId?: string }
  | { accountId: string; op: 'resumeSessionQueue'; sessionId: string }
  | { accountId: string; op: 'stopBackgroundProcess'; sessionId: string; processId?: string }
  | { accountId: string; op: 'accountQuotaOverview'; refresh?: true }
  | { accountId: string; op: 'sessionLiveStatus'; sessionId: string; includeStopTarget?: true }
  | { accountId: string; op: 'sessionBackgroundProcesses'; sessionId: string }
  | { accountId: string; op: 'sessionBackgroundProcessDetails'; sessionId: string }
  | { accountId: string; op: 'sessionBackgroundProcessLog'; sessionId: string; processId: string }
  | { accountId: string; op: 'compressSession'; sessionId: string }
  | { accountId: string; op: 'chatImage'; sessionId?: string; source: string; messageId?: string }
  | { accountId: string; op: 'chatFile'; sessionId: string; source: string; messageId?: string }
  | { accountId: string; op: 'downloadChatFile'; sessionId: string; source: string; messageId?: string }
  | { accountId: string; op: 'steerMessage'; botId: string; sessionId?: string; sessionKey?: string; text: string; externalTurn?: true }
  | { accountId: string; op: 'interruptSession'; botId: string; sessionId?: string; sessionKey?: string; externalTurn?: true; stopTarget?: string; requestId?: string; holdQueue?: boolean }
  | {
      accountId: string
      op: 'forceInterruptSession'
      botId?: string
      sessionId?: string
      sessionKey?: string
      confirmed: true
      requestId?: string
      holdQueue?: boolean
    }
  | { accountId: string; op: 'stopRun'; requestId?: string; holdQueue?: boolean }
  | {
      accountId: string
      op: 'sendMessage'
      botId?: string
      requestId?: string
      sessionId?: string
      sessionKey?: string
      text: string
      model?: string
      dashboardModel?: { id: string; provider: string } | null
      dashboardReasoningEffort?: HermesReasoningEffort
      dashboardSteerOnBusy?: true
      localWaitMs?: number
      attachments?: Array<{ name: string; mimeType: string; dataBase64: string }>
    }
  | {
      accountId: string
      op: 'sideChatSend'
      requestId: string
      sessionId?: string
      text: string
      title?: string
      model?: string
    }
  | {
      accountId: string
      op: 'sideChatStop'
      requestId: string
    }
