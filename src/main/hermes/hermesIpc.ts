import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import * as electron from 'electron'
import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import {
  HERMES_CHANNELS,
  validateAccountId,
  validateAttachments,
  validateApplyChannelQrOnboardingRequest,
  validateBranchStoredSessionRequest,
  validateBulkDeleteSessionsRequest,
  validateCancelChannelQrOnboardingRequest,
  validateCancelHermesUpdateRequest,
  validateCancelJobRequest,
  validateCancelMcpOAuthRequest,
  validateCancelProviderOAuthSessionRequest,
  validateCheckHermesUpdateRequest,
  validateCountEmptySessionsRequest,
  validateCreateWebhookRequest,
  validateCreateWorkspaceDirRequest,
  validateDecideClarifyRequest,
  validateDeleteEmptySessionsRequest,
  validateDeleteModelAliasRequest,
  validateDeletePoolCredentialRequest,
  validateDeleteWebhookRequest,
  validateDeleteWorkspaceFileRequest,
  validateDescribeProfileAutoRequest,
  validateDisconnectProviderOAuthRequest,
  validateDownloadBackupRequest,
  validateEnableWebhooksRequest,
  validateExportProfileRequest,
  validateForceInterruptSessionRequest,
  validateGetChannelQrOnboardingStatusRequest,
  validateGetComputerUseStatusRequest,
  validateGetConfigIssuesRequest,
  validateGetCuratorStatusRequest,
  validateGetFallbackProvidersRequest,
  validateGetGatewayActionStatusRequest,
  validateGetHermesUpdateActiveWorkRequest,
  validateGetHermesUpdateReceiptRequest,
  validateGetLearningNodeRequest,
  validateGetMemoryProviderConfigRequest,
  validateGetMoaConfigRequest,
  validateGetSessionLatestDescendantRequest,
  validateGetSessionMessagesAroundRequest,
  validateGetSessionTimelineRequest,
  validateGetSidebarSessionsRequest,
  validateGetSystemStatsRequest,
  validateGetToolsetConfigRequest,
  validateGetToolsetModelsRequest,
  validateImportProfileRequest,
  validateInstallSkillHubRequest,
  validateInstantiateJobBlueprintRequest,
  validateListAuxiliaryModelsRequest,
  validateListJobBlueprintsRequest,
  validateListOfficialSkillsRequest,
  validateListProviderOAuthRequest,
  validateListSkillHubSourcesRequest,
  validateListSkillHubUpdatesRequest,
  validateListTerminalBackendsRequest,
  validateListWebhooksRequest,
  validatePollMcpOAuthRequest,
  validatePollNousOAuthHandoffRequest,
  validatePollProviderOAuthRequest,
  validatePreviewSkillHubRequest,
  validateReadGatewayLogsRequest,
  validateRenameWorkspacePathRequest,
  validateRestartGatewayRequest,
  validateRunBackupRequest,
  validateRunCuratorNowRequest,
  validateRunDoctorRequest,
  validateRunSecurityAuditRequest,
  validateRunToolsetPostSetupRequest,
  validateSaveCustomEndpointRequest,
  validateSaveFallbackProvidersRequest,
  validateSaveMemoryProviderConfigRequest,
  validateSaveMoaConfigRequest,
  validateScanSkillHubRequest,
  validateSearchSkillHubRequest,
  validateSetAuxiliaryModelRequest,
  validateSetCuratorPausedRequest,
  validateSetTerminalBackendRequest,
  validateSetToolsetEnvRequest,
  validateSetToolsetModelRequest,
  validateSetToolsetProviderRequest,
  validateSetupMemoryProviderRequest,
  validateStartChannelQrOnboardingRequest,
  validateStartHermesUpdateRequest,
  validateStartMcpOAuthRequest,
  validateStartProviderOAuthRequest,
  validateSubmitProviderOAuthRequest,
  validateToggleWebhookEnabledRequest,
  validateUninstallSkillHubRequest,
  validateUpdateMcpServerToolsRequest,
  validateUpdateModelAliasRequest,
  validateUpdateProfileModelRequest,
  validateUpdateSkillHubRequest,
  validateValidateCustomEndpointRequest,
  validateValidateProviderCredentialRequest,
  validateVoiceChunkPayload,
  validateVoiceStreamControlRequest,
  validateVoiceStreamStartRequest,
  validateSideChatSendRequest,
  validateSideChatStopRequest,
  validateSetProfileBotGroupRequest,
  type HermesAuthStatus,
  type HermesClarifyView,
  type HermesConfigureRequest,
  type HermesLocalDetection,
  type HermesRpcRequest,
  type HermesRpcResponse,
  type HermesVoiceTranscriptEvent
} from '@shared/ipc'
import {
  loginDashboard,
  normalizeDashboardUrl,
  normalizeDashboardUserKey,
  extractDashboardUser,
  dashboardGet,
  DashboardError,
  DashboardSocket,
  sanitizeErrorDetail
} from './hermesDashboard'
import { syncDashboardProfiles, checkDashboardDirect, clearDashboardState, dashboardModelArguments, dashboardRpc, sendDashboardMessage, setDashboardAccess, verifyDashboardAccount } from './hermesDashboardAccount'
import { DashboardTurnError } from './hermesDashboardSend'
import { dispatchVoiceChunk, expiredAuthOwners, resetIdleDashboardTransports, setDashboardAuthExpiredListener, setDashboardVoiceTranscriptListener } from './hermesDashboardCore'
import { setDashboardGroupsChangedListener, setDashboardSessionsChangedListener } from './hermesDashboardSessionChanges'
import { cancelSideChatRunsForAccount, sendSideChatMessage, stopSideChatRun } from './hermesSideChat'
import type { HermesTurnEvent } from '../../adapters/hermes/events'
import * as accountProxy from '../accountProxy'
import { isAllowedRendererOrigin } from '../rendererOrigin'
import {
  cancelAllHermesRuns,
  createHermesSession,
  decideHermesApproval,
  deleteHermesJob,
  deleteHermesSession,
  getHermesSessionMessages,
  HermesApiError,
  listHermesApprovals,
  listScopedHermesApprovals,
  listHermesJobs,
  listHermesModels,
  listHermesSessions,
  listHermesSkills,
  listHermesToolsets,
  probeHermesServer,
  runHermesJob,
  sendHermesMessage,
  stopHermesRun,
  toggleHermesJob
} from './hermesClient'
import {
  clearHermesAccount,
  credentialOwner,
  deleteDashboardGateway,
  disconnectDashboardGateway,
  getHermesAccountAsync,
  getHermesAccountMetadata,
  getHermesAccountRevision,
  hermesHandleFromUrl,
  listHermesAccountRecords,
  normalizeHermesBaseUrl,
  readLocalHermesEnv,
  resumePendingGatewayDeletions,
  sameHermesOrigin,
  saveHermesAccount,
  updateHermesAccountModel
} from './hermesStore'

let notificationsEnabled = true

export function completedReplyPreview(payload: { done: boolean; text: string; media?: readonly unknown[] }) {
  if (!payload.done) return
  return payload.text?.trim().slice(0, 120) || (payload.media?.length ? '收到媒体或附件' : undefined)
}

function notifyDesktop(mainWindow: (() => BrowserWindow | null) | undefined, title: string, body: string): void {
  if (!notificationsEnabled || !mainWindow) return
  try {
    const win = mainWindow()
    if (!win || typeof win.isVisible !== 'function' || typeof win.isFocused !== 'function') return
    if (win.isVisible() && win.isFocused()) return
    const NativeNotification = (electron as { Notification?: typeof electron.Notification }).Notification
    if (!NativeNotification || typeof NativeNotification.isSupported !== 'function' || !NativeNotification.isSupported()) return
    const note = new NativeNotification({ title, body })
    note.on('click', () => {
      const target = mainWindow()
      if (!target || target.isDestroyed?.()) return
      if (target.isMinimized?.()) target.restore?.()
      target.show?.()
      target.focus?.()
    })
    note.show()
  } catch {
    /* ignore notification errors */
  }
}

function broadcast(payload: HermesTurnEvent): boolean {
  let sent = false
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (win.isDestroyed() || win.webContents.isDestroyed()) continue
      win.webContents.send(HERMES_CHANNELS.event, payload)
      sent = true
    } catch {
      // A closing window must not abort a committed login or skip the next recipient.
    }
  }
  return sent
}

const gatewayDeletionEffects = {
  stop(owner: string, accounts: string[]) {
    cancelSideChatRunsForAccount(owner, owner)
    clearDashboardState(owner, owner, true)
    for (const accountId of accounts) {
      cancelAllHermesRuns(accountId)
      cancelSideChatRunsForAccount(accountId, owner)
      clearDashboardState(accountId, owner, true)
    }
  },
  async clearProxy(id: string) {
    try {
      await accountProxy.clearProxyConfig(id)
    } catch (cause) {
      throw new Error('网关已从本机移除，代理清理未完成。请重试或重新打开应用。', { cause })
    }
  },
  notify(accountId: string) {
    try {
      if (broadcast({ type: 'login', accountId, signedIn: false, reason: 'delete' })) return
    } catch {
      // A window may close between the liveness check and webContents.send.
    }
    throw new Error('网关已从本机移除，删除通知尚未发出。请重试或重新打开应用。')
  }
}

export function handleHermesSystemResume(): void {
  resetIdleDashboardTransports()
  broadcast({ type: 'systemResume' })
}

function broadcastVoiceTranscript(payload: HermesVoiceTranscriptEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    win.webContents.send(HERMES_CHANNELS.voiceTranscript, payload)
  }
}

async function statusFor(
  accountId: string,
  verifyLive = true,
  prefetched?: { account?: ReturnType<typeof getHermesAccountMetadata>; hasProxy?: boolean },
  forceRefresh = false
): Promise<HermesAuthStatus> {
  const hasProxy = prefetched?.hasProxy !== undefined
    ? prefetched.hasProxy
    : Boolean(await accountProxy.loadAccountProxyUrl(accountId).catch(() => false))
  let acc: ReturnType<typeof getHermesAccountMetadata>
  let apiKey: string | undefined
  try {
    if (verifyLive) {
      const resolved = await getHermesAccountAsync(accountId)
      acc = resolved
      apiKey = resolved?.apiKey
    } else {
      acc = prefetched?.account !== undefined ? prefetched.account : getHermesAccountMetadata(accountId)
    }
  } catch (error) {
    const fallbackMeta = getHermesAccountMetadata(accountId)
    return {
      accountId,
      signedIn: false,
      ...(fallbackMeta ? {
        baseUrl: fallbackMeta.baseUrl,
        handle: hermesHandleFromUrl(fallbackMeta.baseUrl, fallbackMeta.model),
        displayName: fallbackMeta.displayName || 'Hermes',
        model: fallbackMeta.model,
        modelProvider: fallbackMeta.modelProvider,
        hasApiKey: fallbackMeta.hasApiKey,
        authMode: fallbackMeta.authMode,
        dashboardProfile: fallbackMeta.dashboardProfile,
        dashboardGroup: fallbackMeta.dashboardGroup,
        ...(fallbackMeta.dashboardUser ? { dashboardUser: fallbackMeta.dashboardUser } : {})
      } : {}),
      hasProxy,
      error: error instanceof Error ? error.message : String(error)
    }
  }
  if (!acc) {
    return { accountId, signedIn: false, hasProxy }
  }
  const handle = hermesHandleFromUrl(acc.baseUrl, acc.model)
  if (!verifyLive) {
    const owner = acc.dashboardGroup || accountId
    const expired = acc.authMode === 'dashboard' && acc.dashboardSignedIn && expiredAuthOwners.get(owner)
    return {
      ...(expired && expired.revision === getHermesAccountRevision(owner) ? { authExpired: true } : {}),
      accountId,
      signedIn: acc.dashboardSignedIn ?? true,
      baseUrl: acc.baseUrl,
      handle,
      displayName: acc.displayName || 'Hermes',
      model: acc.model,
      modelProvider: acc.modelProvider,
      hasApiKey: acc.hasApiKey,
      authMode: acc.authMode,
      dashboardProfile: acc.dashboardProfile,
      dashboardGroup: acc.dashboardGroup,
      ...(acc.dashboardUser ? { dashboardUser: acc.dashboardUser } : {}),
      hasProxy
    }
  }
  if (acc.authMode === 'dashboard') {
    const common = {
      accountId,
      baseUrl: acc.baseUrl,
      handle,
      displayName: acc.displayName || 'Hermes',
      model: acc.model,
      modelProvider: acc.modelProvider,
      authMode: acc.authMode,
      dashboardProfile: acc.dashboardProfile,
      dashboardGroup: acc.dashboardGroup,
      ...(acc.dashboardUser ? { dashboardUser: acc.dashboardUser } : {}),
      hasProxy,
      supportsSessions: true
    }
    // An explicit disconnect has no credential to refresh and must not emit authExpired.
    if (acc.dashboardSignedIn === false) return { ...common, signedIn: false, error: '网关已断开，请重新登录' }
    try {
      await verifyDashboardAccount(accountId, !forceRefresh, owner => {
        const affectedAccountIds = listHermesAccountRecords()
          .filter(row => row.accountId === owner || row.dashboardGroup === owner)
          .map(row => row.accountId)
        broadcast({
          type: 'login',
          accountId,
          signedIn: true,
          recovery: true,
          authMode: 'dashboard',
          baseUrl: acc.baseUrl,
          dashboardGroup: acc.dashboardGroup,
          dashboardProfile: acc.dashboardProfile,
          ...(acc.dashboardUser ? { dashboardUser: acc.dashboardUser } : {}),
          handle,
          displayName: common.displayName,
          affectedAccountIds: affectedAccountIds.length ? affectedAccountIds : [accountId]
        })
      })
      return { ...common, signedIn: true }
    } catch (error) {
      return { ...common, signedIn: false, error: error instanceof Error ? error.message : 'Hermes Dashboard 登录已失效' }
    }
  }
  const probe = await probeHermesServer({
    accountId,
    baseUrl: acc.baseUrl,
    apiKey
  })
  return {
    accountId,
    signedIn: probe.authenticated,
    baseUrl: acc.baseUrl,
    handle,
    displayName: acc.displayName || 'Hermes',
    model: acc.model || probe.defaultModel,
    version: probe.version,
    hasApiKey: acc.hasApiKey,
    hasProxy,
    supportsSessions: probe.supportsSessions,
    error: probe.error
  }
}

export function validateHermesRpcInput(
  req: HermesRpcRequest & { requestId?: string }
): HermesRpcRequest & { requestId?: string } {
  if (req.op === 'sessionBackgroundProcessLog' && Object.keys(req).some(key => !['accountId', 'op', 'sessionId', 'processId'].includes(key))) {
    throw new DashboardError('后台脚本日志请求参数无效', 400)
  }
  if (req.op === 'forceInterruptSession') {
    try {
      const validated = validateForceInterruptSessionRequest(req)
      const holdQueue = (req as { holdQueue?: unknown }).holdQueue
      if (holdQueue !== undefined && typeof holdQueue !== 'boolean') {
        throw new DashboardError('Invalid forceInterruptSession holdQueue', 400)
      }
      return { ...validated, ...(holdQueue === true ? { holdQueue: true } : {}) }
    } catch (error) {
      throw new DashboardError(error instanceof Error ? error.message : 'Invalid forceInterruptSession request', 400)
    }
  }
  if (req.op === 'rewindSession') {
    const accountId = validateAccountId(req.accountId)
    if (accountId.startsWith(':')) throw new DashboardError('Invalid accountId', 400)
    if (typeof req.sessionId !== 'string' || !req.sessionId.trim()) throw new DashboardError('回退会话 ID 无效', 400)
    if (typeof req.targetMessageId !== 'number' || !Number.isSafeInteger(req.targetMessageId) || req.targetMessageId < 1) {
      throw new DashboardError('回退目标消息行号无效', 400)
    }
    if (req.preserveCompactionHandoff !== undefined && typeof req.preserveCompactionHandoff !== 'boolean') {
      throw new DashboardError('回退参数 preserveCompactionHandoff 无效', 400)
    }
    return req
  }
  if (req.op === 'setSessionWorkspace') {
    const accountId = validateAccountId(req.accountId)
    if (accountId.startsWith(':')) throw new DashboardError('Invalid accountId', 400)
    if (typeof req.sessionId !== 'string' || !req.sessionId.trim()) throw new DashboardError('工作目录会话 ID 无效', 400)
    if (typeof req.cwd !== 'string' || !req.cwd.trim() || req.cwd.length > 1024) {
      throw new DashboardError('工作目录路径无效', 400)
    }
    return req
  }
  if (req.op === 'replaceQueuedPrompt') {
    const accountId = validateAccountId(req.accountId)
    if (accountId.startsWith(':')) throw new DashboardError('Invalid accountId', 400)
    if (typeof req.sessionId !== 'string' || !req.sessionId.trim()) throw new DashboardError('排队会话 ID 无效', 400)
    if (typeof req.admissionId !== 'string' || !req.admissionId.trim()) throw new DashboardError('排队消息标识无效', 400)
    if (typeof req.text !== 'string' || !req.text.trim() || req.text.length > 200_000) {
      throw new DashboardError('请输入有效的消息内容', 400)
    }
    return req
  }
  if (req.op === 'resumeSessionQueue') {
    const accountId = validateAccountId(req.accountId)
    if (accountId.startsWith(':')) throw new DashboardError('Invalid accountId', 400)
    if (typeof req.sessionId !== 'string' || !req.sessionId.trim()) throw new DashboardError('恢复队列会话 ID 无效', 400)
    return req
  }
  if (req.op === 'stopBackgroundProcess') {
    const accountId = validateAccountId(req.accountId)
    if (accountId.startsWith(':')) throw new DashboardError('Invalid accountId', 400)
    if (typeof req.sessionId !== 'string' || !req.sessionId.trim()) throw new DashboardError('后台脚本会话 ID 无效', 400)
    if (req.processId !== undefined && (typeof req.processId !== 'string' || !req.processId.trim() || req.processId.length > 256)) {
      throw new DashboardError('后台脚本 ID 无效', 400)
    }
    return req
  }
  if (req.op === 'decideClarify') {
    try {
      return validateDecideClarifyRequest(req)
    } catch (error) {
      throw new DashboardError(error instanceof Error ? error.message : 'Invalid decideClarify request', 400)
    }
  }
  if (req.op === 'startVoiceTranscribeStream') {
    try {
      return validateVoiceStreamStartRequest(req)
    } catch (error) {
      throw new DashboardError(error instanceof Error ? error.message : 'Invalid startVoiceTranscribeStream request', 400)
    }
  }
  if (req.op === 'finishVoiceTranscribeStream' || req.op === 'cancelVoiceTranscribeStream') {
    try {
      return validateVoiceStreamControlRequest(req)
    } catch (error) {
      throw new DashboardError(error instanceof Error ? error.message : `Invalid ${req.op} request`, 400)
    }
  }
  const roundValidator = ((): ((raw: unknown) => HermesRpcRequest) | undefined => {
    switch (req.op) {
      case 'getSidebarSessions':
        return validateGetSidebarSessionsRequest
      case 'getSessionTimeline':
        return validateGetSessionTimelineRequest
      case 'getSessionMessagesAround':
        return validateGetSessionMessagesAroundRequest
      case 'getSessionLatestDescendant':
        return validateGetSessionLatestDescendantRequest
      case 'branchStoredSession':
        return validateBranchStoredSessionRequest
      case 'countEmptySessions':
        return validateCountEmptySessionsRequest
      case 'deleteEmptySessions':
        return validateDeleteEmptySessionsRequest
      case 'bulkDeleteSessions':
        return validateBulkDeleteSessionsRequest
      case 'cancelJob':
        return validateCancelJobRequest
      case 'listJobBlueprints':
        return validateListJobBlueprintsRequest
      case 'instantiateJobBlueprint':
        return validateInstantiateJobBlueprintRequest
      case 'listSkillHubSources':
        return validateListSkillHubSourcesRequest
      case 'listOfficialSkills':
        return validateListOfficialSkillsRequest
      case 'searchSkillHub':
        return validateSearchSkillHubRequest
      case 'previewSkillHub':
        return validatePreviewSkillHubRequest
      case 'scanSkillHub':
        return validateScanSkillHubRequest
      case 'installSkillHub':
        return validateInstallSkillHubRequest
      case 'uninstallSkillHub':
        return validateUninstallSkillHubRequest
      case 'updateSkillHub':
        return validateUpdateSkillHubRequest
      case 'listSkillHubUpdates':
        return validateListSkillHubUpdatesRequest
      case 'getGatewayActionStatus':
        return validateGetGatewayActionStatusRequest
      case 'validateProviderCredential':
        return validateValidateProviderCredentialRequest
      case 'deletePoolCredential':
        return validateDeletePoolCredentialRequest
      case 'listProviderOAuth':
        return validateListProviderOAuthRequest
      case 'startProviderOAuth':
        return validateStartProviderOAuthRequest
      case 'pollProviderOAuth':
        return validatePollProviderOAuthRequest
      case 'submitProviderOAuth':
        return validateSubmitProviderOAuthRequest
      case 'cancelProviderOAuthSession':
        return validateCancelProviderOAuthSessionRequest
      case 'disconnectProviderOAuth':
        return validateDisconnectProviderOAuthRequest
      case 'pollNousOAuthHandoff':
        return validatePollNousOAuthHandoffRequest
      case 'saveCustomEndpoint':
        return validateSaveCustomEndpointRequest
      case 'updateMcpServerTools':
        return validateUpdateMcpServerToolsRequest
      case 'startMcpOAuth':
        return validateStartMcpOAuthRequest
      case 'pollMcpOAuth':
        return validatePollMcpOAuthRequest
      case 'cancelMcpOAuth':
        return validateCancelMcpOAuthRequest
      case 'getSystemStats':
        return validateGetSystemStatsRequest
      case 'runDoctor':
        return validateRunDoctorRequest
      case 'runSecurityAudit':
        return validateRunSecurityAuditRequest
      case 'runBackup':
        return validateRunBackupRequest
      case 'downloadBackup':
        return validateDownloadBackupRequest
      case 'restartGateway':
        return validateRestartGatewayRequest
      case 'checkHermesUpdate':
        return validateCheckHermesUpdateRequest
      case 'listWebhooks':
        return validateListWebhooksRequest
      case 'enableWebhooks':
        return validateEnableWebhooksRequest
      case 'createWebhook':
        return validateCreateWebhookRequest
      case 'toggleWebhookEnabled':
        return validateToggleWebhookEnabledRequest
      case 'deleteWebhook':
        return validateDeleteWebhookRequest
      case 'updateProfileModel':
        return validateUpdateProfileModelRequest
      case 'describeProfileAuto':
        return validateDescribeProfileAutoRequest
      case 'exportProfile':
        return validateExportProfileRequest
      case 'importProfile':
        return validateImportProfileRequest
      case 'getMoaConfig':
        return validateGetMoaConfigRequest
      case 'saveMoaConfig':
        return validateSaveMoaConfigRequest
      case 'getLearningNode':
        return validateGetLearningNodeRequest
      case 'getMemoryProviderConfig':
        return validateGetMemoryProviderConfigRequest
      case 'saveMemoryProviderConfig':
        return validateSaveMemoryProviderConfigRequest
      case 'setupMemoryProvider':
        return validateSetupMemoryProviderRequest
      case 'getToolsetConfig':
        return validateGetToolsetConfigRequest
      case 'getToolsetModels':
        return validateGetToolsetModelsRequest
      case 'setToolsetModel':
        return validateSetToolsetModelRequest
      case 'setToolsetProvider':
        return validateSetToolsetProviderRequest
      case 'setToolsetEnv':
        return validateSetToolsetEnvRequest
      case 'runToolsetPostSetup':
        return validateRunToolsetPostSetupRequest
      case 'listTerminalBackends':
        return validateListTerminalBackendsRequest
      case 'setTerminalBackend':
        return validateSetTerminalBackendRequest
      case 'getComputerUseStatus':
        return validateGetComputerUseStatusRequest
      case 'updateModelAlias':
        return validateUpdateModelAliasRequest
      case 'deleteModelAlias':
        return validateDeleteModelAliasRequest
      case 'listAuxiliaryModels':
        return validateListAuxiliaryModelsRequest
      case 'setAuxiliaryModel':
        return validateSetAuxiliaryModelRequest
      case 'getFallbackProviders':
        return validateGetFallbackProvidersRequest
      case 'saveFallbackProviders':
        return validateSaveFallbackProvidersRequest
      case 'startHermesUpdate':
        return validateStartHermesUpdateRequest
      case 'cancelHermesUpdate':
        return validateCancelHermesUpdateRequest
      case 'getHermesUpdateActiveWork':
        return validateGetHermesUpdateActiveWorkRequest
      case 'getHermesUpdateReceipt':
        return validateGetHermesUpdateReceiptRequest
      case 'getConfigIssues':
        return validateGetConfigIssuesRequest
      case 'validateCustomEndpoint':
        return validateValidateCustomEndpointRequest
      case 'getCuratorStatus':
        return validateGetCuratorStatusRequest
      case 'setCuratorPaused':
        return validateSetCuratorPausedRequest
      case 'runCuratorNow':
        return validateRunCuratorNowRequest
      case 'readGatewayLogs':
        return validateReadGatewayLogsRequest
      case 'createWorkspaceDir':
        return validateCreateWorkspaceDirRequest
      case 'deleteWorkspaceFile':
        return validateDeleteWorkspaceFileRequest
      case 'renameWorkspacePath':
        return validateRenameWorkspacePathRequest
      case 'startChannelQrOnboarding':
        return validateStartChannelQrOnboardingRequest
      case 'getChannelQrOnboardingStatus':
        return validateGetChannelQrOnboardingStatusRequest
      case 'applyChannelQrOnboarding':
        return validateApplyChannelQrOnboardingRequest
      case 'cancelChannelQrOnboarding':
        return validateCancelChannelQrOnboardingRequest
      case 'sideChatSend':
        return validateSideChatSendRequest
      case 'sideChatStop':
        return validateSideChatStopRequest
      case 'setProfileBotGroup':
        return validateSetProfileBotGroupRequest
      default:
        return undefined
    }
  })()
  if (roundValidator) {
    try {
      return roundValidator(req)
    } catch (error) {
      throw new DashboardError(error instanceof Error ? error.message : `Invalid ${req.op} request`, 400)
    }
  }
  return req
}

export function sanitizeDownloadFilename(raw: unknown): string {
  if (typeof raw !== 'string') return 'attachment'
  const normalized = raw.replace(/[\x00-\x1f\x7f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/g, '').replace(/\\/g, '/').trim()
  const base = basename(normalized).trim()
  if (!base || base === '.' || base === '..' || /^[\s.]+$/.test(base)) {
    return 'attachment'
  }
  return base.slice(0, 255)
}

async function runHermesRpc(
  input: HermesRpcRequest & { requestId?: string },
  mainWindow?: () => BrowserWindow | null
): Promise<HermesRpcResponse> {
  try {
    const req = validateHermesRpcInput(input)
    if (req.op === 'setNotificationsEnabled') {
      if (typeof req.enabled !== 'boolean') throw new DashboardError('桌面通知设置无效')
      notificationsEnabled = req.enabled
      return { ok: true, data: { enabled: notificationsEnabled } }
    }
    if (req.op === 'sideChatStop') {
      return { ok: true, data: await stopSideChatRun(req.accountId, req.requestId) }
    }
    if (req.op === 'sideChatSend') {
      const result = await sendSideChatMessage(req, (delta) => {
        broadcast({
          type: 'sideChatStream',
          accountId: req.accountId,
          requestId: req.requestId,
          sessionId: delta.sessionId,
          messageId: delta.messageId,
          text: delta.text,
          done: delta.done,
          ...(delta.tools?.length ? { tools: delta.tools } : {})
        })
      })
      return { ok: true, data: result }
    }
    const dashboard = getHermesAccountMetadata(req.accountId)?.authMode === 'dashboard'
    if (dashboard && req.op !== 'sendMessage' && req.op !== 'setModel') {
      return { ok: true, data: await dashboardRpc(req, async filename => {
        const win = mainWindow?.()
        if (!win || win.isDestroyed()) throw new DashboardError('无法打开附件保存窗口')
        const result = await electron.dialog.showSaveDialog(win, {
          title: '保存附件', buttonLabel: '保存',
          defaultPath: join(electron.app.getPath('downloads'), sanitizeDownloadFilename(filename))
        })
        return result.canceled ? undefined : result.filePath
      }) }
    }
    switch (req.op) {
      case 'prepareSend':
        return { ok: true, data: null }
      case 'sendGroupChatMessage':
        throw new DashboardError('群聊功能需要连接 Hermes Dashboard', 501, 'group-chats-unsupported', undefined, { admitted: false })
      case 'listGroupChats':
      case 'getGroupChatCapabilities':
      case 'getGroupChatState':
      case 'getGroupChatLog':
      case 'uploadGroupChatAttachment':
      case 'downloadGroupChatAttachment':
      case 'stopGroupChat':
      case 'continueGroupChat':
      case 'retryGroupChatTask':
      case 'approveGroupChatAction':
      case 'createGroupChat':
      case 'renameGroupChat':
      case 'updateGroupChatMembers':
      case 'updateGroupChatContext':
      case 'disbandGroupChat':
        throw new DashboardError('群聊功能需要连接 Hermes Dashboard', 501, 'group-chats-unsupported')
      case 'setSessionPolicy':
        throw new DashboardError('切换会话模型与思考深度需要连接 Hermes Dashboard', 501)
      case 'createProfileBot':
        throw new DashboardError('新建 Bot 需要连接 Hermes Dashboard', 501)
      case 'setProfileBotGroup':
        throw new DashboardError('同步 Bot 分组需要连接 Hermes Dashboard', 501)
      case 'getSidebarSessions':
      case 'getSessionTimeline':
      case 'getSessionMessagesAround':
      case 'getSessionLatestDescendant':
      case 'branchStoredSession':
      case 'rewindSession':
      case 'setSessionWorkspace':
      case 'replaceQueuedPrompt':
      case 'resumeSessionQueue':
      case 'stopBackgroundProcess':
      case 'countEmptySessions':
      case 'deleteEmptySessions':
      case 'bulkDeleteSessions':
        throw new DashboardError('此会话操作需要连接 Hermes Dashboard', 501)
      case 'accountQuotaOverview':
      case 'cancelJob':
      case 'listJobBlueprints':
      case 'instantiateJobBlueprint':
      case 'listSkillHubSources':
      case 'listOfficialSkills':
      case 'searchSkillHub':
      case 'previewSkillHub':
      case 'scanSkillHub':
      case 'installSkillHub':
      case 'uninstallSkillHub':
      case 'updateSkillHub':
      case 'listSkillHubUpdates':
      case 'getGatewayActionStatus':
      case 'validateProviderCredential':
      case 'deletePoolCredential':
      case 'listProviderOAuth':
      case 'startProviderOAuth':
      case 'pollProviderOAuth':
      case 'submitProviderOAuth':
      case 'cancelProviderOAuthSession':
      case 'disconnectProviderOAuth':
      case 'pollNousOAuthHandoff':
      case 'updateMcpServerTools':
      case 'startMcpOAuth':
      case 'pollMcpOAuth':
      case 'cancelMcpOAuth':
      case 'getSystemStats':
      case 'runDoctor':
      case 'runSecurityAudit':
      case 'runBackup':
      case 'downloadBackup':
      case 'restartGateway':
      case 'checkHermesUpdate':
      case 'listWebhooks':
      case 'enableWebhooks':
      case 'createWebhook':
      case 'toggleWebhookEnabled':
      case 'deleteWebhook':
      case 'updateProfileModel':
      case 'describeProfileAuto':
      case 'exportProfile':
      case 'importProfile':
      case 'getMoaConfig':
      case 'saveMoaConfig':
      case 'getLearningNode':
      case 'getMemoryProviderConfig':
      case 'saveMemoryProviderConfig':
      case 'setupMemoryProvider':
      case 'getToolsetConfig':
      case 'getToolsetModels':
      case 'setToolsetModel':
      case 'setToolsetProvider':
      case 'setToolsetEnv':
      case 'runToolsetPostSetup':
      case 'listTerminalBackends':
      case 'setTerminalBackend':
      case 'getComputerUseStatus':
      case 'updateModelAlias':
      case 'deleteModelAlias':
      case 'listAuxiliaryModels':
      case 'setAuxiliaryModel':
      case 'getFallbackProviders':
      case 'saveFallbackProviders':
      case 'startHermesUpdate':
      case 'cancelHermesUpdate':
      case 'getHermesUpdateActiveWork':
      case 'getHermesUpdateReceipt':
      case 'getConfigIssues':
      case 'validateCustomEndpoint':
      case 'getCuratorStatus':
      case 'setCuratorPaused':
      case 'runCuratorNow':
      case 'readGatewayLogs':
      case 'createWorkspaceDir':
      case 'deleteWorkspaceFile':
      case 'renameWorkspacePath':
      case 'startChannelQrOnboarding':
      case 'getChannelQrOnboardingStatus':
      case 'applyChannelQrOnboarding':
      case 'cancelChannelQrOnboarding':
        throw new DashboardError('当前为 API Key 模式，需要登录 Hermes Dashboard 才能使用此功能', 501)
      case 'models':
        return { ok: true, data: await listHermesModels(req.accountId) }
      case 'skills':
        return { ok: true, data: await listHermesSkills(req.accountId) }
      case 'toolsets':
        return { ok: true, data: await listHermesToolsets(req.accountId) }
      case 'listJobs':
        return { ok: true, data: await listHermesJobs(req.accountId) }
      case 'toggleJob':
        return { ok: true, data: await toggleHermesJob(req.accountId, req.jobId, Boolean(req.pause)) }
      case 'runJob':
        return { ok: true, data: await runHermesJob(req.accountId, req.jobId) }
      case 'deleteJob':
        return { ok: true, data: await deleteHermesJob(req.accountId, req.jobId) }
      case 'listSessions':
        return { ok: true, data: await listHermesSessions(req.accountId, req.limit ?? 50, req.offset) }
      case 'sessionBackgroundProcessLog':
        throw new DashboardError('读取脚本日志需要登录 Hermes Dashboard', 501)
      case 'sessionBackgroundProcesses':
      case 'sessionBackgroundProcessDetails':
        return { ok: true, data: 'unsupported' }
      case 'createSession':
        return { ok: true, data: await createHermesSession(req.accountId, { title: req.title, model: req.model }) }
      case 'deleteSession':
        return { ok: true, data: await deleteHermesSession(req.accountId, req.sessionId) }
      case 'getSessionMessages':
        return { ok: true, data: await getHermesSessionMessages(req.accountId, req.sessionId) }
      case 'setModel': {
        const model = dashboard && req.model === 'hermes-agent' ? '' : req.model
        const provider = dashboard && model ? req.provider : undefined
        if (dashboard && model) dashboardModelArguments(model, provider)
        const updated = await updateHermesAccountModel(req.accountId, model, provider)
        return {
          ok: true,
          data: {
            accountId: updated.accountId,
            model: updated.model,
            modelProvider: updated.modelProvider,
            handle: hermesHandleFromUrl(updated.baseUrl, updated.model)
          }
        }
      }
      case 'listApprovals':
        return { ok: true, data: req.scope ? listScopedHermesApprovals(req.accountId, req.scope) : listHermesApprovals(req.accountId) }
      case 'decideApproval':
        await decideHermesApproval(req.accountId, req.approvalId, req.decision, req.scope, req.approvalRunId)
        return { ok: true, data: { ok: true } }
      case 'decideClarify':
        throw new DashboardError('交互问答需要通过 Hermes Dashboard 连接')
      case 'startVoiceTranscribeStream':
        return { ok: true, data: { active: false, reason: 'dashboard-required' } }
      case 'finishVoiceTranscribeStream':
        return { ok: true, data: { transcript: '', fallbackRequired: true, reason: 'dashboard-required' } }
      case 'cancelVoiceTranscribeStream':
        return { ok: true, data: { cancelled: true } }
      case 'steerMessage':
        throw new DashboardError('运行中追加需要通过 Hermes Dashboard 连接')
      case 'interruptSession':
        throw new DashboardError('停止并发送需要通过 Hermes Dashboard 连接')
      case 'forceInterruptSession':
        throw new DashboardError('强制停止需要通过 Hermes Dashboard 连接')
      case 'stopRun': {
        await stopHermesRun(req.accountId, req.requestId)
        return { ok: true, data: { ok: true } }
      }
      case 'sendMessage': {
        if (!dashboard && (typeof req.text !== 'string' || req.text.length > 200_000)) {
          throw new HermesApiError('消息内容无效或超过长度上限', 400)
        }
        const attachments = validateAttachments(req.attachments)
        const turn = { accountId: req.accountId, requestId: req.requestId }
        const sendArgs: Parameters<typeof sendHermesMessage>[0] = {
          ...turn,
          botId: req.botId,
          sessionId: req.sessionId,
          sessionKey: req.sessionKey,
          text: req.text,
          model: req.model,
          attachments,
          callbacks: {
            onSessionDetails: (sessionId, details) => {
              broadcast({ type: 'sessionDetails', accountId: req.accountId, sessionId, details })
            },
            onAccepted: (sessionId) => {
              if (req.requestId) broadcast({ type: 'accepted', accountId: req.accountId, requestId: req.requestId, sessionId })
            },
            onDelta: (payload) => {
              broadcast({
                type: 'stream',
                ...turn,
                conversationId: req.botId,
                sessionId: payload.sessionId,
                messageId: payload.messageId,
                ...(payload.replacesMessageId ? { replacesMessageId: payload.replacesMessageId } : {}),
                text: payload.text,
                done: payload.done,
                ...(payload.tools ? { tools: payload.tools } : {}),
                ...(payload.media ? { media: payload.media } : {})
              })
              const preview = completedReplyPreview(payload)
              if (preview) notifyDesktop(mainWindow, 'Hermes 回复已完成', preview)
            },
            onActivity: (act, sessionId) => {
              broadcast({
                type: 'activity',
                ...turn,
                sessionId,
                activityCode: act.code,
                activityText: act.text,
                activityEmoji: act.emoji,
                ...(act.subagents !== undefined ? { subagents: act.subagents } : {}),
                ...(act.subagentList ? { subagentList: act.subagentList } : {}),
                busy: act.busy
              })
            },
            onApprovals: (pending, sessionId, clarifies?: HermesClarifyView[]) => {
              broadcast({
                type: 'approvals',
                ...turn,
                sessionId,
                ...(req.botId ? { scope: { botId: req.botId, sessionId: sessionId ?? req.sessionId,
                  sessionKey: req.sessionKey } } : {}),
                pending,
                ...(clarifies?.length ? { clarifies } : {})
              })
              if (pending.length > 0) {
                notifyDesktop(mainWindow, 'Hermes 需要命令审批', pending[0]?.title || '有待处理的命令审批')
              } else if (clarifies && clarifies.length > 0) {
                notifyDesktop(mainWindow, 'Hermes 需要确认信息', clarifies[0]?.questions[0]?.question || '有待回答的问题')
              }
            }
          }
        }
        const result = dashboard
          ? await sendDashboardMessage({ ...req, attachments }, sendArgs.callbacks)
          : await sendHermesMessage(sendArgs)
        return { ok: true, data: result }
      }
      default:
        return { ok: false, status: 400, message: 'Unknown Hermes RPC op' }
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      const abortSessionId = typeof (error as Error & { sessionId?: unknown }).sessionId === 'string'
        ? (error as Error & { sessionId?: string }).sessionId
        : undefined
      return {
        ok: false,
        status: 0,
        code: 'aborted',
        message: error.message,
        ...(abortSessionId ? { sessionId: abortSessionId } : {})
      }
    }
    if (error instanceof DashboardError) {
      const sanitized = sanitizeErrorDetail(error.message)
      return {
        ok: false,
        status: error.status,
        message: sanitized || (error.message ? 'Hermes 请求失败' : ''),
        ...(error instanceof DashboardTurnError ? { terminalReplyError: true as const } : {}),
        ...(error.meta?.submissionId ? { submissionId: error.meta.submissionId } : {}),
        ...(error.meta?.admitted !== undefined ? { admitted: error.meta.admitted } : {}),
        ...(error.code ? { code: error.code } : {}),
        ...(error.sessionId ? { sessionId: error.sessionId } : {})
      }
    }
    if (error instanceof HermesApiError) {
      const sanitized = sanitizeErrorDetail(error.message) || (error.status ? `Hermes HTTP ${error.status}` : 'Hermes 请求失败')
      return {
        ok: false,
        status: error.status,
        ...(error.code ? { code: error.code } : {}),
        message: sanitized
      }
    }
    const rawMessage = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      status: 0,
      message: sanitizeErrorDetail(rawMessage) || 'Hermes 请求失败'
    }
  }
}

let registered = false

export function registerHermesIpc(mainWindow?: () => BrowserWindow | null): void {
  if (registered) return
  registered = true
  setDashboardSessionsChangedListener(broadcast)
  setDashboardGroupsChangedListener(broadcast)
  setDashboardVoiceTranscriptListener(broadcastVoiceTranscript)
  setDashboardAuthExpiredListener(broadcast)
  const assertDesktop = (event: IpcMainInvokeEvent | IpcMainEvent) => {
    if (!mainWindow) return // unit tests inject their renderer boundary separately.
    const win = mainWindow()
    if (
      !win ||
      win.isDestroyed() ||
      !event?.senderFrame ||
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      !isAllowedRendererOrigin(event.senderFrame.url, {
        isPackaged: electron.app?.isPackaged ?? true,
        devRendererUrl: process.env['ELECTRON_RENDERER_URL']
      })
    ) {
      throw new Error('Desktop window required')
    }
  }

  ipcMain.handle(HERMES_CHANNELS.detectLocal, async (event, customBaseUrl?: unknown): Promise<HermesLocalDetection> => {
    assertDesktop(event)
    const local = readLocalHermesEnv()
    const targetUrl = typeof customBaseUrl === 'string' && customBaseUrl.trim()
      ? normalizeHermesBaseUrl(customBaseUrl)
      : local.baseUrl
    const matchesLocal = sameHermesOrigin(targetUrl, local.baseUrl)
    const probe = await probeHermesServer({
      baseUrl: targetUrl,
      apiKey: matchesLocal ? local.apiKey : undefined
    })
    return {
      reachable: probe.reachable,
      baseUrl: targetUrl,
      version: probe.version,
      platform: probe.platform,
      hasLocalEnvKey: matchesLocal && local.hasApiKey,
      localEnvHost: local.host,
      localEnvPort: local.port,
      requiresAuth: probe.requiresAuth
    }
  })

  ipcMain.handle(HERMES_CHANNELS.configure, async (event, request: unknown): Promise<HermesAuthStatus> => {
    assertDesktop(event)
    if (typeof request !== 'object' || request === null) {
      throw new TypeError('Invalid hermes configure request')
    }
    const req = request as HermesConfigureRequest
    const accountId = validateAccountId(req.accountId)
    if (accountId.startsWith(':')) throw new TypeError('Invalid accountId')
    const expectedRevision = getHermesAccountRevision(accountId)
    if (req.dashboardLogin !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(accountId)) {
        throw new TypeError('Invalid accountId')
      }
      try {
        const form = req.dashboardLogin
        if (!form || typeof form.username !== 'string' || typeof form.password !== 'string' ||
            (form.profile !== undefined && typeof form.profile !== 'string')) {
          throw new DashboardError('请输入有效的 Hermes 用户名和密码')
        }
        const baseUrl = normalizeDashboardUrl(req.baseUrl)
        const existing = getHermesAccountMetadata(accountId)
        const formUserKey = normalizeDashboardUserKey(form.username)
        const hasDashboardConflict = (userKey: string) =>
          listHermesAccountRecords().some(row => {
            if (row.authMode !== 'dashboard' || row.baseUrl !== baseUrl) return false
            const existingKey = normalizeDashboardUserKey(row.dashboardUser)
            if (!existingKey && row.dashboardSignedIn === false) return false
            return !existingKey || !userKey || existingKey === userKey
          })
        if ((!existing || existing.authMode !== 'dashboard') && formUserKey && hasDashboardConflict(formUserKey)) {
          throw new DashboardError('这个网关已经添加，可在设置 → 网关中重新登录')
        }
        await checkDashboardDirect(accountId)
        if (existing?.authMode === 'dashboard' && existing.baseUrl !== baseUrl) {
          throw new DashboardError('如需更改此网关的地址，请添加新的网关')
        }
        const requestedProfile = form.profile?.trim()
        const initialProfile = requestedProfile ?? (existing?.dashboardProfile === 'default' ? '' : existing?.dashboardProfile ?? '')
        const { credential, access } = await loginDashboard(baseUrl, form.username.trim(), form.password, initialProfile)
        const me = await dashboardGet(baseUrl, access.token, '/api/auth/me')
        const dashboardUser = extractDashboardUser(me, form.username.trim())
        const newUserKey = normalizeDashboardUserKey(dashboardUser)
        if (!newUserKey) throw new DashboardError('无法确认此次登录的网关账号，请重试')
        credential.user = dashboardUser
        if (existing?.authMode !== 'dashboard' && hasDashboardConflict(newUserKey)) {
          throw new DashboardError('这个网关已经添加，可在设置 → 网关中重新登录')
        }

        // Legacy records without an identity cannot establish continuity with this login.
        const isUserSwitch = existing?.authMode === 'dashboard' &&
          normalizeDashboardUserKey(existing.dashboardUser) !== newUserKey
        const candidates = isUserSwitch
          ? listHermesAccountRecords().filter(row =>
              row.authMode === 'dashboard' && row.baseUrl === baseUrl &&
              normalizeDashboardUserKey(row.dashboardUser) === newUserKey)
          : []
        const target = isUserSwitch
          ? candidates.find(row => (row.dashboardProfile || 'default') === (requestedProfile || 'default')) ??
            candidates.find(row => (row.dashboardProfile || 'default') === 'default') ?? candidates[0]
          : existing
        const targetId = isUserSwitch ? target?.accountId ?? 'acc_' + randomUUID() : accountId
        const targetExpectedRevision = isUserSwitch ? getHermesAccountRevision(targetId) : expectedRevision
        const previousOwner = target?.dashboardGroup ?? targetId
        if (isUserSwitch && target) await checkDashboardDirect(targetId)

        let profile = (requestedProfile ?? target?.dashboardProfile) || 'default'
        // Switching to a new Profile on an existing destination must preserve its other Bots.
        let recoverProfile = target?.authMode === 'dashboard' && profile !== (target.dashboardProfile || 'default')
        const link = await DashboardSocket.connect(baseUrl, access.token)
        try {
          if (profile !== 'default') {
            const { profiles } = await link.call('profiles.list', { include_sessions: false })
            const names = Array.isArray(profiles) ? profiles.map(p => p?.name) : []
            if (!names.includes(profile)) {
              // Only an implicit stale binding can fall back. Explicit choices must be honored.
              if (requestedProfile !== undefined || !names.includes('default')) {
                throw new DashboardError('Hermes Dashboard 没有这个 Profile，或当前账号无权访问')
              }
              profile = 'default'
              recoverProfile = true
            }
          }
          await link.call('session.list', { ...(profile === 'default' ? {} : { profile }), limit: 1 })
        } finally { link.close() }

        const saved = await saveHermesAccount({
          accountId: targetId,
          baseUrl,
          expectedRevision: targetExpectedRevision,
          dashboardAuth: { ...credential, profile },
          ...(isUserSwitch ? { switchFrom: { accountId, expectedRevision } } : {}),
          recoverProfile,
          displayName: req.displayName?.trim() || target?.displayName || 'Hermes',
          model: req.model?.trim()
        })
        // A failed write must leave the existing login, active runs and cached access usable.
        if (saved.disconnected) {
          const { owner, accounts } = saved.disconnected
          // A flat legacy record gets a separate credential owner only during disconnect.
          if (existing?.dashboardGroup && existing.dashboardGroup !== owner) {
            clearDashboardState(existing.dashboardGroup, existing.dashboardGroup, true)
          }
          clearDashboardState(owner, owner, true)
          for (const oldId of accounts) {
            cancelAllHermesRuns(oldId)
            clearDashboardState(oldId, owner, true)
            broadcast({ type: 'login', accountId: oldId, signedIn: false, reason: 'switch-user' })
          }
        }
        const targetAccountId = saved.accountId
        const savedOwner = saved.dashboardGroup || credentialOwner(targetAccountId)
        const groupAccounts = listHermesAccountRecords()
          .filter(row => row.dashboardGroup === savedOwner)
          .map(row => row.accountId)
        const affectedAccountIds = groupAccounts.length ? groupAccounts : [targetAccountId]
        clearDashboardState(savedOwner, savedOwner, true)
        if (previousOwner && previousOwner !== savedOwner) {
          clearDashboardState(previousOwner, previousOwner, true)
        }
        for (const id of affectedAccountIds) {
          cancelAllHermesRuns(id)
          clearDashboardState(id, savedOwner, true)
        }
        setDashboardAccess(targetAccountId, access)
        const handle = hermesHandleFromUrl(saved.baseUrl, saved.model)
        const displayName = saved.displayName || 'Hermes'
        const loginReceipt = randomUUID()
        broadcast({
          type: 'login',
          accountId: targetAccountId,
          signedIn: true,
          authMode: 'dashboard',
          baseUrl: saved.baseUrl,
          dashboardGroup: saved.dashboardGroup,
          dashboardProfile: saved.dashboardProfile,
          ...(saved.dashboardUser ? { dashboardUser: saved.dashboardUser } : {}),
          handle,
          displayName,
          loginReceipt,
          affectedAccountIds
        })
        return {
          accountId: targetAccountId,
          signedIn: true,
          handle,
          displayName,
          baseUrl: saved.baseUrl,
          authMode: 'dashboard',
          loginReceipt,
          dashboardGroup: saved.dashboardGroup,
          dashboardProfile: saved.dashboardProfile,
          ...(saved.dashboardUser ? { dashboardUser: saved.dashboardUser } : {}),
          model: saved.model,
          hasApiKey: false,
          hasProxy: false,
          supportsSessions: true
        }
      } catch (error) {
        return { accountId, signedIn: false, authMode: 'dashboard',
          error: error instanceof DashboardError || error instanceof Error && /^(账号密码登录|Hermes Dashboard 地址|请输入 Hermes|验证期间|系统钥匙串)/.test(error.message)
            ? error.message : 'Hermes Dashboard 登录失败，请检查服务器配置' }
      }
    }
    const baseUrl = normalizeHermesBaseUrl(req.baseUrl)

    const suppliedKey = typeof req.apiKey === 'string' ? req.apiKey.trim() : ''
    let effectiveKey = suppliedKey
    if (!suppliedKey && req.useLocalKey) {
      const local = readLocalHermesEnv()
      if (local.apiKey && sameHermesOrigin(baseUrl, local.baseUrl)) effectiveKey = local.apiKey
    }
    let keepExistingKey = false
    if (!effectiveKey && req.keepExistingKey) {
      const prev = getHermesAccountMetadata(accountId)
      if (prev?.hasApiKey && sameHermesOrigin(baseUrl, prev.baseUrl)) {
        effectiveKey = (await getHermesAccountAsync(accountId))?.apiKey || ''
        keepExistingKey = Boolean(effectiveKey)
      }
    }

    const probe = await probeHermesServer({
      accountId,
      baseUrl,
      apiKey: effectiveKey || undefined
    })
    if (!probe.reachable || !probe.authenticated) {
      return {
        accountId,
        signedIn: false,
        baseUrl,
        version: probe.version,
        hasApiKey: Boolean(effectiveKey),
        error: probe.error || '无法验证 Hermes API Server 连接'
      }
    }

    const saved = await saveHermesAccount({
      accountId,
      baseUrl,
      expectedRevision,
      apiKey: keepExistingKey ? undefined : effectiveKey || undefined,
      keepExistingKey,
      displayName: req.displayName?.trim() || 'Hermes',
      model: req.model?.trim() || probe.defaultModel
    })

    cancelAllHermesRuns(accountId)
    clearDashboardState(accountId)
    const handle = hermesHandleFromUrl(saved.baseUrl, saved.model)
    broadcast({
      type: 'login',
      accountId,
      signedIn: true,
      authMode: 'api-key',
      handle,
      displayName: saved.displayName || 'Hermes'
    })

    const hasProxy = Boolean(await accountProxy.loadAccountProxyUrl(accountId).catch(() => false))
    return {
      accountId,
      signedIn: true,
      baseUrl: saved.baseUrl,
      handle,
      displayName: saved.displayName || 'Hermes',
      model: saved.model,
      version: probe.version,
      hasApiKey: saved.hasApiKey,
      hasProxy,
      supportsSessions: probe.supportsSessions
    }
  })

  ipcMain.handle(HERMES_CHANNELS.authStatus, async (event, accountId: unknown, forceRefresh?: unknown): Promise<HermesAuthStatus> => {
    assertDesktop(event)
    const id = validateAccountId(accountId)
    if (id.startsWith(':')) throw new TypeError('Invalid accountId')
    return statusFor(id, true, undefined, forceRefresh === true)
  })

  ipcMain.handle(HERMES_CHANNELS.syncProfiles, async (event, rawId: unknown, all = true) => {
    assertDesktop(event)
    const id = validateAccountId(rawId)
    if (getHermesAccountMetadata(id)?.authMode !== 'dashboard') {
      throw new DashboardError('请先连接 Hermes Dashboard')
    }
    return syncDashboardProfiles(id, all === true)
  })

  ipcMain.handle(HERMES_CHANNELS.listAccounts, async (event): Promise<HermesAuthStatus[]> => {
    assertDesktop(event)
    // The renderer can receive deletion events now, unlike at IPC registration on startup.
    await resumePendingGatewayDeletions(gatewayDeletionEffects)
    const records = listHermesAccountRecords()
    const proxyPresence = Object.hasOwn(accountProxy, 'getAccountProxyPresence') &&
      typeof accountProxy.getAccountProxyPresence === 'function'
      ? await accountProxy.getAccountProxyPresence(records.map((r) => r.accountId))
      : undefined
    return Promise.all(
      records.map((r) => statusFor(r.accountId, false, {
        account: r,
        ...(proxyPresence ? { hasProxy: proxyPresence.get(r.accountId) ?? false } : {})
      }))
    )
  })

  ipcMain.handle(HERMES_CHANNELS.disconnectGateway, async (event, rawId: unknown) => {
    assertDesktop(event)
    const id = validateAccountId(rawId)
    if (getHermesAccountMetadata(id)?.authMode !== 'dashboard') throw new DashboardError('网关未连接')
    const preOwner = credentialOwner(id)
    const preAccounts = listHermesAccountRecords()
      .filter(row => row.accountId === id || row.dashboardGroup === preOwner)
      .map(row => row.accountId)
    clearDashboardState(preOwner, preOwner, true)
    for (const accountId of preAccounts) {
      cancelAllHermesRuns(accountId)
      clearDashboardState(accountId, preOwner, true)
    }
    const { owner, accounts } = await disconnectDashboardGateway(id)
    clearDashboardState(owner, owner, true)
    if (preOwner !== owner) clearDashboardState(preOwner, preOwner, true)
    for (const accountId of accounts) {
      cancelAllHermesRuns(accountId)
      clearDashboardState(accountId, owner, true)
      broadcast({ type: 'login', accountId, signedIn: false, reason: 'disconnect' })
    }
    return { ok: true, accountIds: accounts }
  })

  ipcMain.handle(HERMES_CHANNELS.deleteGateway, async (event, rawId: unknown) => {
    assertDesktop(event)
    const id = validateAccountId(rawId)
    const { accounts } = await deleteDashboardGateway(id, gatewayDeletionEffects)
    return { ok: true as const, accountIds: accounts }
  })

  ipcMain.handle(HERMES_CHANNELS.clearAuth, async (event, accountId: unknown): Promise<HermesAuthStatus> => {
    assertDesktop(event)
    const id = typeof accountId === 'string' && accountId.trim() === '*'
      ? '*'
      : validateAccountId(accountId)
    if (id.startsWith(':')) throw new TypeError('Invalid accountId')
    const owner = id === '*' ? id : credentialOwner(id)
    const proxyAccounts = id === '*' ? listHermesAccountRecords().map(row => row.accountId) : [id]
    cancelAllHermesRuns(id)
    clearDashboardState(id, owner)
    for (const targetId of proxyAccounts) await accountProxy.clearProxyConfig(targetId)
    await clearHermesAccount(id)
    clearDashboardState(id, owner)
    broadcast({
      type: 'login',
      accountId: id,
      signedIn: false,
      reason: 'clear',
      ...(id === '*' && proxyAccounts.length ? { affectedAccountIds: proxyAccounts } : {})
    })
    return { accountId: id, signedIn: false }
  })

  ipcMain.handle(HERMES_CHANNELS.rpc, async (event, request: unknown): Promise<HermesRpcResponse> => {
    assertDesktop(event)
    if (typeof request !== 'object' || request === null) {
      return { ok: false, status: 0, message: 'Invalid hermes rpc request' }
    }
    const req = request as HermesRpcRequest & { requestId?: string }
    if (typeof req.op !== 'string') {
      return { ok: false, status: 0, message: 'accountId and op required' }
    }
    if (req.op !== 'setNotificationsEnabled') {
      try {
        const cleanId = validateAccountId(req.accountId)
        if (cleanId.startsWith(':')) throw new TypeError('Invalid accountId')
        req.accountId = cleanId
      } catch (error) {
        return { ok: false, status: 0, message: error instanceof Error ? error.message : 'Invalid accountId' }
      }
    }
    return runHermesRpc(req, mainWindow)
  })

  if (typeof ipcMain.on === 'function') {
    ipcMain.on(HERMES_CHANNELS.voiceChunk, (event, payload: unknown) => {
      try {
        assertDesktop(event)
        const validated = validateVoiceChunkPayload(payload)
        dispatchVoiceChunk(validated)
      } catch {
        // Drop unauthorized or malformed high-frequency PCM chunks without crashing main.
      }
    })
  }
}
