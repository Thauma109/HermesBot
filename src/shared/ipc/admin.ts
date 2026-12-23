import type {
  HermesCapabilityKind,
  HermesFallbackProviderEntry,
  HermesMcpToolsFilter,
  HermesModelAliasInput,
  HermesModelAliasUpdateInput,
  HermesProfileModelUpdate,
  HermesSettingValues
} from '../hermesSettings'

export interface HermesConfigureRequest {
  accountId: string
  baseUrl: string
  dashboardLogin?: { username: string; password: string; profile?: string }
  /** Optional API_SERVER_KEY; leave empty for unauthenticated local listener or set `useLocalKey` to read ~/.hermes/.env in main process. */
  apiKey?: string
  /** When true, keep the currently stored encrypted API key if `apiKey` is omitted. */
  keepExistingKey?: boolean
  /** When true, import API_SERVER_KEY directly from local ~/.hermes/.env inside main process (never sent to renderer). */
  useLocalKey?: boolean
  /** Optional model / route alias override (defaults to server default, e.g. hermes-agent). */
  model?: string
  displayName?: string
}

export interface HermesLocalDetection {
  reachable: boolean
  baseUrl: string
  version?: string
  platform?: string
  hasLocalEnvKey: boolean
  localEnvHost?: string
  localEnvPort?: number
  requiresAuth?: boolean
}

export interface HermesProviderQuota {
  supported: boolean
  provider?: string
  providerName?: string
  plan?: string
  windows: Array<{ label: string; remainingPercent: number; reset?: string }>
  notes: string[]
}

export interface HermesAuthStatus {
  /** Correlates a successful Dashboard configure reply with its login notification. */
  loginReceipt?: string
  accountId: string
  signedIn: boolean
  /** listAccounts keeps stored logins distinct from an explicit disconnect. */
  authExpired?: boolean
  baseUrl?: string
  handle?: string
  displayName?: string
  model?: string
  modelProvider?: string
  version?: string
  hasApiKey?: boolean
  authMode?: 'api-key' | 'dashboard'
  dashboardProfile?: string
  dashboardGroup?: string
  dashboardUser?: string
  hasProxy?: boolean
  supportsSessions?: boolean
  error?: string
}

/** Shape-style Hermes HQ heads, selected by the gateway's dispatch-head record. */
export interface HermesFaceRevisions {
  desktop: number
  head: number
}

export interface HermesShapeHead {
  form: 'round' | 'triangle' | 'cloud' | 'pill' | 'star' | 'square' | 'diamond' | 'hexagon' | 'blob' | 'drop' | 'heart'
  color: string
  fill?: string
}

export interface HermesProfileView {
  appearanceRevisions?: HermesFaceRevisions
  model?: string
  provider?: string
  head?: HermesShapeHead
  group: string
  accountId: string
  profile: string
  title: string
  shape: string
  color: string
  image?: string
  animated: boolean
  /** Bot sidebar group / section name from gateway `ui_meta['hermes-bots']`. */
  botGroup?: string
  /** Optional display order of bot groups from gateway metadata. */
  botGroupOrder?: string[]
}

export interface HermesSkillItem {
  name: string
  locked?: boolean
  description?: string
  category?: string
  enabled?: boolean
}

export interface HermesToolsetItem {
  name: string
  label?: string
  description?: string
  enabled: boolean
  configured: boolean
  tools: string[]
}

export interface HermesCronJob {
  id: string
  name: string
  schedule: string
  scheduleInput?: string
  prompt?: string
  enabled: boolean
  paused?: boolean
  state?: string
  deliver?: string
  repeat?: string | number | null
  lastRunAt?: string | number | null
  nextRunAt?: string | number | null
  running?: boolean
  runningExecutionId?: string | null
  lastStatus?: string | null
  model?: string | null
  provider?: string | null
  skills?: string[] | null
  workdir?: string | null
  timezone?: string | null
  script?: string | null
  noAgent?: boolean
  enabledToolsets?: string[] | null
}

export interface HermesCronCancelResult {
  cancelled: boolean
  detail?: string
  executionId?: string | null
  jobId: string
}

export interface HermesCronBlueprintField {
  name: string
  type: 'enum' | 'text' | 'time' | 'weekdays' | string
  label: string
  default: string | null
  options: string[]
  optional: boolean
  strict?: boolean
  help: string
}

export interface HermesCronBlueprint {
  key: string
  title: string
  description: string
  category: string
  tags: string[]
  fields: HermesCronBlueprintField[]
  command: string
  appUrl: string
  source?: 'builtin' | 'plugin'
  plugin?: string | null
}

export interface HermesCronJobRun {
  id?: string
  startedAt?: string | number | null
  finishedAt?: string | number | null
  status: string
  summary?: string
  error?: string
  durationMs?: number
}

export interface HermesCronTarget {
  id: string
  name: string
  homeTargetSet: boolean
  homeEnvVar?: string | null
}

export interface HermesCronJobInput {
  name: string
  schedule: string
  prompt: string
  deliver?: string
  paused?: boolean
  enabled?: boolean
  repeat?: string | number | null
  model?: string | null
  provider?: string | null
  skills?: string[] | null
  workdir?: string | null
  timezone?: string | null
  script?: string | null
  noAgent?: boolean
  enabledToolsets?: string[] | null
}

export interface HermesLearningNodeContent {
  id: string
  content: string
  editable?: boolean
  kind?: string
  label?: string
}

export interface HermesMemoryOverview {
  active: string
  filesEditable: boolean
  incompleteFiles?: Array<'memory' | 'user'>
  builtinFiles: {
    memoryBytes: number
    userBytes: number
  }
  memoryContent: string
  userContent: string
  learningError?: string
  providers: Array<{
    name: string
    label?: string
    status?: string
    configured?: boolean
    available?: boolean
    description?: string
    health?: string
    error?: string
    supportsSetup?: boolean
  }>
  learningNodes: Array<{
    id: string
    kind: string
    title: string
    summary?: string
    content?: string
    editable?: boolean
  }>
}

export interface HermesProfileSoulView {
  profile: string
  content: string
  description: string
  descriptionAuto?: boolean
  provider?: string
  model?: string
}

export interface HermesSkillContentView {
  name: string
  content: string
  path?: string
}

export interface HermesMcpServerInput {
  name: string
  url?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  auth?: 'none' | 'oauth' | 'header'
  bearerToken?: string
}

export interface HermesMcpTestResult {
  ok: boolean
  message?: string
  tools?: string[]
  latencyMs?: number
}

export interface HermesMcpToolsFilterResult {
  ok: boolean
  name: string
  tools: HermesMcpToolsFilter | null
}

export interface HermesMessagingLiveApply {
  applied: boolean
  state?: string | null
  detail?: string
}

export interface HermesMessagingChannelSaveResult {
  ok: boolean
  platform?: string
  hotServed?: boolean
  live?: HermesMessagingLiveApply
}

export interface HermesMessagingChannelTestResult {
  ok: boolean
  state?: string
  message?: string
  authPosture?: 'open' | 'allowlist' | 'pairing' | 'deny_all' | string
}

export type HermesWorkspaceMode = 'fs' | 'managed'

export interface HermesWorkspaceEntry {
  name: string
  path: string
  isDirectory: boolean
  size?: number
  modifiedAt?: string | number | null
}

export interface HermesWorkspaceListing {
  path: string
  parent?: string | null
  entries: HermesWorkspaceEntry[]
}

export interface HermesWorkspaceTextFile {
  path: string
  text: string
  binary: boolean
  byteSize: number
  language: string
  mimeType: string
  truncated: boolean
}

export interface HermesCheckpointsOverview {
  sessions: Array<{
    session: string
    files: number
    bytes: number
  }>
  totalBytes: number
}

export interface HermesGatewayLogsView {
  file: string
  lines: string[]
}

export interface HermesEnvKeyItem {
  key: string
  label?: string
  provider?: string
  providerLabel?: string
  description?: string
  category?: string
  redactedValue?: string
  channelManaged?: boolean
  custom?: boolean
  configured: boolean
}

export interface HermesCredentialPool {
  provider: string
  entries: Array<{
    index: number
    id: string
    label: string
    authType: string
    requestCount?: number
  }>
}

export interface HermesSkillHubSource {
  id: string
  label: string
  available?: boolean
  rateLimited?: boolean
  searchable?: boolean
}

export interface HermesSkillHubItem {
  name: string
  description: string
  source: string
  identifier: string
  trustLevel: string
  repo: string | null
  tags: string[]
}

export type HermesOfficialSkillInfo = HermesSkillHubItem & {
  category: string
  installed: boolean
}

export interface HermesSkillHubInstalledEntry {
  name: string | null
  trustLevel: string | null
  scanVerdict: string | null
}

export interface HermesSkillHubSourcesView {
  sources: HermesSkillHubSource[]
  indexAvailable: boolean
  featured: HermesSkillHubItem[]
  installed: Record<string, HermesSkillHubInstalledEntry>
}

export interface HermesSkillHubSearchView {
  results: HermesSkillHubItem[]
  sourceCounts: Record<string, number>
  timedOut: string[]
  installed: Record<string, HermesSkillHubInstalledEntry>
}

export type HermesSkillHubPreview = HermesSkillHubItem & {
  skillMd: string
  files: string[]
}

export interface HermesSkillHubScanFinding {
  severity: string
  category: string
  file: string
  line: number | null
  description: string
}

export interface HermesSkillHubScanResult {
  name: string
  identifier: string
  source: string
  trustLevel: string
  verdict: string
  summary: string
  policy: 'allow' | 'ask' | 'block'
  policyReason: string | null
  findings: HermesSkillHubScanFinding[]
  severityCounts: Record<string, number>
  tier1?: {
    passed: boolean
    incompleteChecks?: boolean
    findings: Array<{
      check: string
      validator: string
      severity: string
      message: string
      file?: string
      line?: number | null
      secretsClass?: boolean
    }>
  } | null
}

export interface HermesSkillHubUpdateItem {
  name: string
  identifier: string
  source: string
}

export interface HermesActionSpawnResult {
  ok: boolean
  name: string
  pid: number
  actionId?: string
  alreadyRunning?: boolean
}

export interface HermesGatewayActionReceipt {
  outcome?: string | null
  startedAt?: string | null
  finishedAt?: string | null
  actionId?: string | null
  preSha?: string | null
  postSha?: string | null
  postVersion?: string | null
  fleetStates?: string[]
  followups?: Array<{ step: string; reason: string }>
  userAction?: Record<string, unknown> | null
}

export interface HermesGatewayActionStatus {
  name: string
  running: boolean
  exitCode: number | null
  pid: number | null
  lines: string[]
  actionId?: string
  archive?: string
  waitingForIdle?: boolean
  canCancel?: boolean
  cancelling?: boolean
  cancelled?: boolean
  waitRemainingSeconds?: number | null
  activeWork?: Array<Record<string, unknown>>
  receipt?: HermesGatewayActionReceipt | null
}

export interface HermesProviderValidateResult {
  ok: boolean
  reachable: boolean
  message: string
  models?: string[]
  resolvedBaseUrl?: string
}

export interface HermesPoolDeleteResult {
  ok: boolean
  provider: string
  count: number
  cleaned: string[]
  hints: string[]
}

export interface HermesProviderOAuthStatus {
  loggedIn: boolean
  source?: string
  sourceLabel?: string
  tokenPreview?: string | null
  expiresAt?: string | null
  hasRefreshToken?: boolean
  lastRefresh?: string | null
  freeTier?: boolean
  accountTier?: string | null
  inherited?: boolean
  error?: string
}

export interface HermesProviderOAuthItem {
  id: string
  name: string
  flow: 'device_code' | 'pkce' | 'external' | string
  cliCommand: string
  docsUrl: string
  disconnectHint: string | null
  disconnectCommand: string | null
  disconnectable: boolean
  status: HermesProviderOAuthStatus
  subtitle?: string
  planNotice?: string
  connectionsLabel?: string
  signInLabel?: string
  signOutLabel?: string
  signOutConfirm?: string
  disconnectLabel?: string
  disconnectConfirm?: string
  splitSignOut?: boolean
  connectionsUrl?: string
  links?: Array<{ label: string; url: string }>
  completion?: string
}

export interface HermesProviderOAuthStartResult {
  sessionId: string
  flow: 'device_code' | 'pkce'
  userCode?: string
  verificationUrl?: string
  authUrl?: string
  expiresIn: number
  pollInterval: number
}

export interface HermesProviderOAuthPollResult {
  sessionId: string
  status: 'pending' | 'approved' | 'error' | 'denied' | 'expired' | 'cancelled' | string
  errorMessage?: string | null
  expiresAt?: number | null
  reason?: string | null
  accountEmail?: string | null
  model?: string | null
  handoff?: string | null
  handoffStatus?: Record<string, unknown> | null
  retryable?: boolean | null
  retryAfter?: number | null
}

export interface HermesProviderOAuthSubmitResult {
  ok: boolean
  status: string
  message?: string
  accountEmail?: string | null
}

export interface HermesNousHandoffResult {
  state: 'idle' | 'pending' | 'retrying' | 'claimed' | 'gone' | 'failed' | string
  updatedAt?: string | null
  accountEmail?: string | null
  connectorsKind?: string | null
  movedToolkits: string[]
  droppedToolkits: string[]
  probablyMoved: boolean
  error?: string | null
  retryAfter?: number | null
  lines: string[]
  /** Compatibility fields for callers reading summary text or legacy status. */
  status?: string
  handoff?: string | null
}

export interface HermesProviderOAuthDisconnectResult {
  ok: boolean
  provider: string
  mode?: string
  revoked?: boolean
  revokeError?: string | null
  connectionsUrl?: string | null
  removedSubs?: string[]
}

export interface HermesMcpOAuthStartResult {
  ok: boolean
  sessionId: string
  authUrl: string
  flow: string
  status: 'pending' | 'approved' | 'error'
}

export interface HermesMcpOAuthPollResult {
  ok: boolean
  sessionId: string
  status: 'pending' | 'approved' | 'error'
  errorMessage?: string | null
  authUrl?: string | null
  tools?: Array<{ name: string; description?: string }>
}

export interface HermesCustomEndpoint {
  id: string
  name: string
  baseUrl: string
  model: string
  models?: string[]
  apiMode?: string
  contextLength?: number | null
  discoverModels?: boolean
  active?: boolean
  hasApiKey?: boolean
  apiKeyPreview?: string | null
  source?: string
}

export interface HermesCustomEndpointInput {
  id?: string
  name: string
  baseUrl: string
  model: string
  apiKey?: string
  clearApiKey?: boolean
  apiMode?: '' | 'chat_completions' | 'codex_responses' | 'anthropic_messages'
  contextLength?: number | null
  discoverModels?: boolean
  models?: string[]
  makeDefault?: boolean
}

export interface HermesPairingItem {
  platform: string
  userId: string
  username?: string
  code?: string
  requestId?: string
  status: string
  requestedAt?: string | number | null
}

export interface HermesAnalyticsOverview {
  periodDays: number
  totals: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    reasoningTokens: number
    costUsd: number | null
    costEstimated?: boolean
    apiCalls: number
    toolCalls: number
    sessions: number
  }
  models: Array<{
    model: string
    provider?: string
    inputTokens: number
    outputTokens: number
    costUsd: number | null
    costEstimated?: boolean
    apiCalls: number
    sessions: number
  }>
  modelBreakdownUnavailable?: true
  /** Omitted when the gateway does not supply a daily breakdown. */
  daily?: Array<{
    date: string
    inputTokens: number
    outputTokens: number
    apiCalls?: number
  }>
}

export interface HermesSystemStats {
  platform: string
  release: string
  version: string
  platformLabel?: string
  arch: string
  hostname: string
  pythonVersion: string
  pythonImpl?: string
  hermesVersion: string
  cpuCount: number
  cpuPercent?: number
  loadAvg?: number[]
  uptimeSeconds?: number
  psutil: boolean
  memory?: {
    total: number
    available: number
    used: number
    percent: number
  }
  disk?: {
    total: number
    used: number
    free: number
    percent: number
  }
  process?: {
    pid: number
    rss: number
    createTime: number
    numThreads: number
  }
}

export interface HermesWebhookSubscription {
  name: string
  description: string
  events: string[]
  deliver: string
  deliverOnly: boolean
  prompt: string
  script: string
  skills: string[]
  createdAt?: string
  url: string
  signature?: 'generic' | 'github' | 'gitlab' | 'linear' | string
  secretSet: boolean
  enabled: boolean
}

export interface HermesWebhooksView {
  enabled: boolean
  baseUrl: string
  subscriptions: HermesWebhookSubscription[]
}

export interface HermesWebhookCreateInput {
  name: string
  description?: string
  events?: string[]
  prompt?: string
  script?: string
  skills?: string[]
  deliver?: string
  deliverOnly?: boolean
  deliverChatId?: string
  secret?: string
  signature?: 'generic' | 'github' | 'gitlab' | 'linear'
}

export interface HermesBackupRunResult {
  ok: boolean
  pid?: number
  name: string
  actionId?: string
  archive?: string
  message?: string
  error?: string
}

export interface HermesBackupDownloadResult {
  canceled: boolean
  savedPath?: string
}

export interface HermesBackendUpdateCommit {
  sha: string
  summary: string
  author?: string
  at?: string
}

export interface HermesBackendUpdateCheck {
  installMethod: string
  currentVersion: string
  behind: number | null
  updateAvailable: boolean
  rollbackTo?: string
  held?: 'downgrade' | string
  channel?: string
  branch?: string
  sourceVersion?: string
  aheadOfRelease?: boolean | null
  canApply: boolean
  updateCommand?: string
  message?: string
  commits?: HermesBackendUpdateCommit[]
}

export interface HermesProfileDescribeAutoResult {
  ok: boolean
  reason?: string
  description: string
  descriptionAuto: boolean
}

export interface HermesProfileExportResult {
  ok: boolean
  archive: string
}

export interface HermesProfileImportResult {
  ok: boolean
  name: string
  path: string
  desktop?: Record<string, unknown>
}

export interface HermesMoaModelSlot {
  provider?: string
  model?: string
  reasoningEffort?: string
  enabled?: boolean
}

export interface HermesMoaPreset {
  referenceModels: HermesMoaModelSlot[]
  aggregator: HermesMoaModelSlot
  referenceTemperature?: number
  aggregatorTemperature?: number
  referenceTimeout?: number | null
  degradedReferencePolicy?: 'loud' | 'silent'
  fanout?: string
  enabled: boolean
}

export interface HermesMoaConfig {
  defaultPreset: string
  activePreset: string
  presets: Record<string, HermesMoaPreset>
  referenceModels: HermesMoaModelSlot[]
  aggregator: HermesMoaModelSlot
  referenceTemperature?: number
  aggregatorTemperature?: number
  referenceTimeout?: number | null
  degradedReferencePolicy?: 'loud' | 'silent'
  fanout?: string
  enabled: boolean
}

export interface HermesMoaSaveInput {
  defaultPreset: string
  activePreset: string
  presets: Record<string, HermesMoaPreset>
  referenceModels?: HermesMoaModelSlot[]
  aggregator?: HermesMoaModelSlot
  referenceTemperature?: number
  aggregatorTemperature?: number
  referenceTimeout?: number | null
  degradedReferencePolicy?: 'loud' | 'silent'
  fanout?: string
  enabled?: boolean
}

export interface HermesMemoryProviderFieldOption {
  value: string
  label: string
  description?: string
}

export type HermesMemoryProviderValue = string | number | boolean | null | Record<string, unknown> | unknown[]

export interface HermesMemoryProviderField {
  key: string
  label: string
  kind: 'bool' | 'json' | 'number' | 'secret' | 'select' | 'text'
  value: string
  isSet: boolean
  group?: string
  info?: string
  inline?: boolean
  description?: string
  placeholder?: string
  required?: boolean
  url?: string
  when?: Record<string, string | number | boolean> | null
  minimum?: number | null
  maximum?: number | null
  step?: number | null
  options: HermesMemoryProviderFieldOption[]
}

export interface HermesMemoryProviderSetupInfo {
  supported: boolean
  installed?: boolean
  command?: string
  detail?: string
  packageName?: string
}

export interface HermesMemoryProviderConfigView {
  name: string
  label: string
  docsUrl?: string
  fields: HermesMemoryProviderField[]
  setup?: HermesMemoryProviderSetupInfo
}

export interface HermesMemoryProviderSetupStepResult {
  kind: string
  name: string
  status: string
  command?: string
  returncode?: number | null
  stdout?: string
  stderr?: string
}

export interface HermesMemoryProviderSetupResult {
  ok: boolean
  name?: string
  provider?: string
  pid?: number
  output?: string
  message?: string
  error?: string
  results?: HermesMemoryProviderSetupStepResult[]
  status?: Record<string, unknown> | null
}

export interface HermesToolsetEnvVar {
  key: string
  prompt: string
  url?: string | null
  default?: string | null
  isSet: boolean
}

export interface HermesToolsetProviderRow {
  name: string
  badge?: string
  tag?: string
  envVars: HermesToolsetEnvVar[]
  postSetup?: string | null
  requiresNousAuth: boolean
  managedNousFeature?: string | null
  isActive: boolean
  status?: string
  webBackend?: string
  capabilities?: string[]
  ttsProvider?: string
}

export interface HermesToolsetConfigView {
  name: string
  hasCategory: boolean
  providers: HermesToolsetProviderRow[]
  activeProvider: string | null
  activeSearchBackend?: string | null
  activeExtractBackend?: string | null
  searchViaNous?: boolean
  extractViaNous?: boolean
}

export interface HermesToolsetModelOption {
  id: string
  display: string
  speed?: string
  strengths?: string
  price?: string
}

export interface HermesToolsetModelsView {
  name: string
  hasModels: boolean
  provider?: string | null
  plugin?: string | null
  models: HermesToolsetModelOption[]
  current: string | null
  default: string | null
}

export interface HermesToolsetProviderSaveResult {
  ok: boolean
  name: string
  provider: string
  capability?: 'search' | 'extract'
  needsNousAuth?: boolean
  feature?: string
}

export interface HermesToolsetModelSaveResult {
  ok: boolean
  name: string
  model: string
  plugin?: string
}

export interface HermesToolsetEnvSaveResult {
  ok: boolean
  name: string
  saved: string[]
  skipped: string[]
  isSet: Record<string, boolean>
}

export interface HermesToolsetPostSetupResult extends HermesActionSpawnResult {
  key: string
}

export interface HermesTerminalBackendRow {
  name: string
  label: string
  description: string
  active: boolean
  status: 'ready' | 'needs_setup' | 'unavailable' | string
  detail: string
}

export interface HermesTerminalBackendsView {
  active: string
  backends: HermesTerminalBackendRow[]
}

export interface HermesTerminalBackendSaveResult {
  ok: boolean
  backend: string
}

export interface HermesComputerUseCheck {
  label: string
  status: string
  message: string
}

export interface HermesComputerUseStatus {
  platform: string
  platformSupported: boolean
  installed: boolean
  version: string | null
  ready: boolean | null
  canGrant: boolean
  checks: HermesComputerUseCheck[]
  error: string | null
  accessibility: boolean | null
  screenRecording: boolean | null
  screenRecordingCapturable: boolean | null
}

export interface HermesUpdateStartResult {
  ok: boolean
  name: string
  pid: number | null
  actionId?: string
  alreadyRunning?: boolean
  forced?: boolean
}

export interface HermesUpdateCancelResult {
  ok: boolean
  cancelled: boolean
  pendingExit: boolean
}

export interface HermesUpdateActiveWorkView {
  activeWork: Array<Record<string, unknown>>
  count: number
}

export interface HermesUpdateReceiptView {
  receipt: Record<string, unknown>
  summary: HermesGatewayActionReceipt | null
}

export interface HermesConfigIssue {
  severity: string
  message: string
  hint?: string
}

export interface HermesConfigIssuesView {
  issues: HermesConfigIssue[]
}

export interface HermesCustomEndpointValidateInput {
  name?: string
  baseUrl: string
  model?: string
  apiKey?: string
  apiMode?: '' | 'chat_completions' | 'codex_responses' | 'anthropic_messages'
}

export interface HermesCustomEndpointModelDetail {
  id: string
  canonicalModel?: string | null
  reasoningEffort?: string | null
}

export interface HermesCustomEndpointValidateResult {
  ok: boolean
  reachable: boolean
  message: string
  models: string[]
  modelDetails?: HermesCustomEndpointModelDetail[]
  transportChecked?: string
  resolvedBaseUrl?: string
}

export interface HermesCuratorStatus {
  enabled: boolean
  paused: boolean
  intervalHours: number | null
  lastRunAt: string | number | null
  minIdleHours: number | null
  staleAfterDays: number | null
  archiveAfterDays: number | null
}

export interface HermesCuratorPauseResult {
  ok: boolean
  paused: boolean
}

export interface HermesWorkspaceMutationResult {
  ok: boolean
  path: string
}

export type HermesChannelQrPlatform = 'whatsapp' | 'telegram'

export interface HermesChannelQrStartResult {
  platform: HermesChannelQrPlatform
  pairingId: string
  status: string
  qrPayload?: string | null
  deepLink?: string
  suggestedUsername?: string
  expiresAt?: string | null
  mode?: string
  allowedUsers?: string
  accountId?: string | null
  accountName?: string | null
  accountPhone?: string | null
  error?: string | null
}

export interface HermesChannelQrStatusResult {
  platform: HermesChannelQrPlatform
  pairingId: string
  status: string
  qrPayload?: string | null
  expiresAt?: string | null
  botUsername?: string | null
  ownerUserId?: string | null
  mode?: string
  allowedUsers?: string
  accountId?: string | null
  accountName?: string | null
  accountPhone?: string | null
  error?: string | null
}

export interface HermesChannelQrApplyResult {
  ok: boolean
  platform: HermesChannelQrPlatform
  botUsername?: string | null
  needsRestart?: boolean
  restartStarted?: boolean
  detail?: string
}

export type HermesAdminRpcRequest =
  | { accountId: string; op: 'createProfileBot'; name: string }
  | { accountId: string; op: 'setProfileBotGroup'; group: string | null }
  | { accountId: string; op: 'models' }
  | { accountId: string; op: 'profileSettings' }
  | { accountId: string; op: 'saveProfileSettings'; before: HermesSettingValues; changes: HermesSettingValues }
  | { accountId: string; op: 'auxiliaryModels' }
  | { accountId: string; op: 'saveProfileModel'; selection: HermesProfileModelUpdate }
  | { accountId: string; op: 'listModelAliases' }
  | { accountId: string; op: 'saveModelAlias'; alias: HermesModelAliasInput }
  | { accountId: string; op: 'mcpServers' }
  | { accountId: string; op: 'listMcpCatalog' }
  | { accountId: string; op: 'installMcpCatalogEntry'; name: string; env?: Record<string, string>; enable?: boolean }
  | { accountId: string; op: 'setProfileCapability'; kind: HermesCapabilityKind; name: string; enabled: boolean }
  | { accountId: string; op: 'skills' }
  | { accountId: string; op: 'toolsets' }
  | { accountId: string; op: 'listJobs' }
  | { accountId: string; op: 'createJob'; job: HermesCronJobInput }
  | { accountId: string; op: 'updateJob'; jobId: string; updates: Partial<HermesCronJobInput> }
  | { accountId: string; op: 'listJobRuns'; jobId: string; limit?: number }
  | { accountId: string; op: 'listJobTargets' }
  | { accountId: string; op: 'toggleJob'; jobId: string; pause: boolean }
  | { accountId: string; op: 'runJob'; jobId: string }
  | { accountId: string; op: 'deleteJob'; jobId: string }
  | { accountId: string; op: 'setNotificationsEnabled'; enabled: boolean }
  | { accountId: string; op: 'getMemoryOverview' }
  | { accountId: string; op: 'setMemoryProvider'; provider: string }
  | { accountId: string; op: 'saveMemoryFile'; target: 'memory' | 'user'; content: string; expectedContent?: string }
  | { accountId: string; op: 'getLearningNode'; id: string }
  | { accountId: string; op: 'saveLearningNode'; id: string; content: string }
  | { accountId: string; op: 'deleteLearningNode'; id: string }
  | { accountId: string; op: 'resetMemory'; target: 'all' | 'memory' | 'user' }
  | { accountId: string; op: 'getProfileSoul' }
  | { accountId: string; op: 'saveProfileSoul'; content?: string; description?: string }
  | { accountId: string; op: 'renameProfile'; newName: string }
  | { accountId: string; op: 'deleteProfile' }
  | { accountId: string; op: 'getSkillContent'; name: string }
  | { accountId: string; op: 'saveSkillContent'; name: string; content: string }
  | { accountId: string; op: 'createSkill'; name: string; content: string; category?: string }
  | { accountId: string; op: 'lockSkill'; name: string; locked: boolean }
  | { accountId: string; op: 'addMcpServer'; server: HermesMcpServerInput }
  | { accountId: string; op: 'removeMcpServer'; name: string }
  | { accountId: string; op: 'testMcpServer'; name: string }
  | { accountId: string; op: 'updateMcpServerTools'; name: string; include?: string[] | null; exclude?: string[] | null }
  | { accountId: string; op: 'listWorkspaceFiles'; path?: string; mode?: HermesWorkspaceMode }
  | { accountId: string; op: 'readWorkspaceFile'; path: string; sessionId?: string; mode?: HermesWorkspaceMode }
  | { accountId: string; op: 'readWorkspaceBinaryFile'; path: string; sessionId?: string; mode?: HermesWorkspaceMode }
  | { accountId: string; op: 'downloadWorkspaceFile'; path: string; sessionId?: string; mode?: HermesWorkspaceMode }
  | { accountId: string; op: 'writeWorkspaceFile'; path: string; content: string; sessionId?: string; mode?: HermesWorkspaceMode; expected?: { path: string; text: string } }
  | { accountId: string; op: 'listCheckpoints' }
  | { accountId: string; op: 'pruneCheckpoints' }
  | { accountId: string; op: 'checkpointPruneStatus'; pid: number }
  | { accountId: string; op: 'readGatewayLogs'; file?: 'agent' | 'gateway' | 'errors'; lines?: number; search?: string; level?: string; component?: string }
  | { accountId: string; op: 'listProviderEnv' }
  | { accountId: string; op: 'setProviderEnv'; key: string; value: string }
  | { accountId: string; op: 'deleteProviderEnv'; key: string }
  | { accountId: string; op: 'listCredentialPools' }
  | { accountId: string; op: 'addPoolCredential'; provider: string; label?: string; apiKey: string }
  | { accountId: string; op: 'listCustomEndpoints' }
  | { accountId: string; op: 'saveCustomEndpoint'; endpoint: HermesCustomEndpointInput }
  | { accountId: string; op: 'activateCustomEndpoint'; endpointId: string }
  | { accountId: string; op: 'deleteCustomEndpoint'; endpointId: string }
  | { accountId: string; op: 'saveMessagingChannelConfig'; channel: string; env: Record<string, string>; clearEnv?: string[]; enabled?: boolean }
  | { accountId: string; op: 'testMessagingChannel'; channel: string }
  | { accountId: string; op: 'listPairings' }
  | { accountId: string; op: 'decidePairing'; action: 'approve' | 'revoke'; platform: string; requestId?: string; code?: string; userId?: string }
  | { accountId: string; op: 'getAnalytics'; days?: number }
  | { accountId: string; op: 'setModel'; model: string; provider?: string }
  | { accountId: string; op: 'listMessagingChannels' }
  | { accountId: string; op: 'setMessagingChannel'; channel: string; enabled: boolean }
  | { accountId: string; op: 'cancelJob'; jobId: string }
  | { accountId: string; op: 'listJobBlueprints' }
  | { accountId: string; op: 'instantiateJobBlueprint'; blueprint: string; values: Record<string, string> }
  | { accountId: string; op: 'listSkillHubSources' }
  | { accountId: string; op: 'listOfficialSkills' }
  | { accountId: string; op: 'searchSkillHub'; query: string; source?: string; limit?: number }
  | { accountId: string; op: 'previewSkillHub'; identifier: string }
  | { accountId: string; op: 'scanSkillHub'; identifier: string }
  | { accountId: string; op: 'installSkillHub'; identifier: string }
  | { accountId: string; op: 'uninstallSkillHub'; name: string }
  | { accountId: string; op: 'updateSkillHub' }
  | { accountId: string; op: 'listSkillHubUpdates' }
  | { accountId: string; op: 'getGatewayActionStatus'; name: string; lines?: number; actionId?: string }
  | { accountId: string; op: 'validateProviderCredential'; key: string; value: string; apiKey?: string }
  | { accountId: string; op: 'deletePoolCredential'; provider: string; index: number }
  | { accountId: string; op: 'listProviderOAuth' }
  | { accountId: string; op: 'startProviderOAuth'; providerId: string }
  | { accountId: string; op: 'pollProviderOAuth'; providerId: string; sessionId: string; waitSeconds?: number }
  | { accountId: string; op: 'submitProviderOAuth'; providerId: string; sessionId: string; code: string }
  | { accountId: string; op: 'cancelProviderOAuthSession'; sessionId: string }
  | { accountId: string; op: 'disconnectProviderOAuth'; providerId: string; mode?: 'disconnect' | 'sign_out'; sub?: string }
  | { accountId: string; op: 'pollNousOAuthHandoff'; since?: string; waitSeconds?: number }
  | { accountId: string; op: 'startMcpOAuth'; name: string }
  | { accountId: string; op: 'pollMcpOAuth'; name: string; sessionId: string }
  | { accountId: string; op: 'cancelMcpOAuth'; name: string; sessionId: string }
  | { accountId: string; op: 'getSystemStats' }
  | { accountId: string; op: 'runDoctor' }
  | { accountId: string; op: 'runSecurityAudit' }
  | { accountId: string; op: 'runBackup' }
  | { accountId: string; op: 'downloadBackup'; archive: string }
  | { accountId: string; op: 'restartGateway' }
  | { accountId: string; op: 'checkHermesUpdate'; force?: boolean }
  | { accountId: string; op: 'listWebhooks' }
  | { accountId: string; op: 'enableWebhooks' }
  | { accountId: string; op: 'createWebhook'; webhook: HermesWebhookCreateInput }
  | { accountId: string; op: 'toggleWebhookEnabled'; name: string; enabled: boolean }
  | { accountId: string; op: 'deleteWebhook'; name: string }
  | { accountId: string; op: 'updateProfileModel'; profile?: string; provider: string; model: string }
  | { accountId: string; op: 'describeProfileAuto'; profile?: string; overwrite?: boolean }
  | { accountId: string; op: 'exportProfile'; profile?: string; output?: string }
  | { accountId: string; op: 'importProfile'; archive: string; name?: string }
  | { accountId: string; op: 'getMoaConfig' }
  | { accountId: string; op: 'saveMoaConfig'; config: HermesMoaSaveInput }
  | { accountId: string; op: 'getMemoryProviderConfig'; provider: string; surface?: 'declared' | 'raw' }
  | { accountId: string; op: 'saveMemoryProviderConfig'; provider: string; values: Record<string, HermesMemoryProviderValue>; surface?: 'declared' | 'raw' }
  | { accountId: string; op: 'setupMemoryProvider'; provider: string; values?: Record<string, HermesMemoryProviderValue> }
  | { accountId: string; op: 'getToolsetConfig'; name: string }
  | { accountId: string; op: 'getToolsetModels'; name: string; provider?: string }
  | { accountId: string; op: 'setToolsetModel'; name: string; model: string; provider?: string }
  | { accountId: string; op: 'setToolsetProvider'; name: string; provider: string; capability?: 'search' | 'extract' }
  | { accountId: string; op: 'setToolsetEnv'; name: string; env: Record<string, string> }
  | { accountId: string; op: 'runToolsetPostSetup'; name: string; key: string }
  | { accountId: string; op: 'listTerminalBackends' }
  | { accountId: string; op: 'setTerminalBackend'; backend: string }
  | { accountId: string; op: 'getComputerUseStatus' }
  | { accountId: string; op: 'updateModelAlias'; alias: HermesModelAliasUpdateInput }
  | { accountId: string; op: 'deleteModelAlias'; alias: string; source?: 'model_aliases' | 'model.aliases' }
  | { accountId: string; op: 'listAuxiliaryModels' }
  | { accountId: string; op: 'setAuxiliaryModel'; task: string; provider: string; model: string; reasoningEffort?: string | null; confirmed?: boolean }
  | { accountId: string; op: 'getFallbackProviders' }
  | { accountId: string; op: 'saveFallbackProviders'; entries: HermesFallbackProviderEntry[] }
  | { accountId: string; op: 'startHermesUpdate'; force?: boolean; escalate?: boolean; actionId?: string }
  | { accountId: string; op: 'cancelHermesUpdate'; actionId?: string }
  | { accountId: string; op: 'getHermesUpdateActiveWork' }
  | { accountId: string; op: 'getHermesUpdateReceipt' }
  | { accountId: string; op: 'getConfigIssues' }
  | { accountId: string; op: 'validateCustomEndpoint'; endpoint: HermesCustomEndpointValidateInput }
  | { accountId: string; op: 'getCuratorStatus' }
  | { accountId: string; op: 'setCuratorPaused'; paused: boolean }
  | { accountId: string; op: 'runCuratorNow' }
  | { accountId: string; op: 'createWorkspaceDir'; path: string; mode?: HermesWorkspaceMode }
  | { accountId: string; op: 'deleteWorkspaceFile'; path: string; recursive?: boolean; mode?: HermesWorkspaceMode }
  | { accountId: string; op: 'renameWorkspacePath'; path: string; name: string; mode?: HermesWorkspaceMode }
  | { accountId: string; op: 'startChannelQrOnboarding'; platform: HermesChannelQrPlatform; mode?: string; allowedUsers?: string; resetSession?: boolean; botName?: string }
  | { accountId: string; op: 'getChannelQrOnboardingStatus'; platform: HermesChannelQrPlatform; pairingId: string }
  | { accountId: string; op: 'applyChannelQrOnboarding'; platform: HermesChannelQrPlatform; pairingId: string; mode?: string; allowedUsers?: string; allowedUserIds?: string[] }
  | { accountId: string; op: 'cancelChannelQrOnboarding'; platform: HermesChannelQrPlatform; pairingId: string }
