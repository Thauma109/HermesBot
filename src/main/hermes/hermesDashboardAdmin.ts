import type { HermesRpcRequest } from '@shared/ipc'
import type { JsonRecord } from './hermesDashboard'
import { handleCronAdminRpc, mapCronJob, type CronAdminReq } from './hermesDashboardCron'
import { handleIntegrationsAdminRpc, type IntegrationsAdminReq } from './hermesDashboardIntegrations'
import { handleMemoryAdminRpc, type MemoryAdminReq } from './hermesDashboardMemory'
import { handleOpsAdminRpc, type OpsAdminReq } from './hermesDashboardOps'
import { handleProvidersAdminRpc, type ProvidersAdminReq } from './hermesDashboardProviders'
import { handleSkillsAdminRpc, type SkillsAdminReq } from './hermesDashboardSkills'
import { handleToolsAdminRpc, type ToolsAdminReq } from './hermesDashboardTools'
import { handleWorkspaceAdminRpc, type WorkspaceAdminReq } from './hermesDashboardWorkspace'

export { mapCronJob }

export interface DashboardAdminContext {
  profile: (accountId: string) => string
  profileQuery: (accountId: string) => string
  onDashboard: <T>(
    accountId: string,
    operation: (base: string, token: string) => Promise<T>
  ) => Promise<T>
  writeProfile: (
    accountId: string,
    path: string,
    method: 'PUT' | 'POST',
    body: JsonRecord
  ) => Promise<JsonRecord>
  shortId: (sessionId: string) => string
  isEditableChannel: (channel: string) => boolean
}

export type DashboardAdminReq = Extract<
  HermesRpcRequest,
  | CronAdminReq
  | SkillsAdminReq
  | ToolsAdminReq
  | MemoryAdminReq
  | WorkspaceAdminReq
  | ProvidersAdminReq
  | IntegrationsAdminReq
  | OpsAdminReq
>

export async function handleDashboardAdminRpc(
  ctx: DashboardAdminContext,
  req: DashboardAdminReq
): Promise<unknown> {
  const profile = ctx.profile(req.accountId)
  const pq = new URLSearchParams({ profile }).toString()

  switch (req.op) {
    case 'listJobTargets':
    case 'listJobRuns':
    case 'createJob':
    case 'updateJob':
    case 'toggleJob':
    case 'runJob':
    case 'deleteJob':
    case 'cancelJob':
    case 'listJobBlueprints':
    case 'instantiateJobBlueprint':
      return handleCronAdminRpc(ctx, req, profile, pq)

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
      return handleSkillsAdminRpc(ctx, req, profile, pq)

    case 'getToolsetConfig':
    case 'getToolsetModels':
    case 'setToolsetModel':
    case 'setToolsetProvider':
    case 'setToolsetEnv':
    case 'runToolsetPostSetup':
    case 'listTerminalBackends':
    case 'setTerminalBackend':
    case 'getComputerUseStatus':
      return handleToolsAdminRpc(ctx, req, profile, pq)

    case 'getMemoryOverview':
    case 'setMemoryProvider':
    case 'saveMemoryFile':
    case 'getLearningNode':
    case 'saveLearningNode':
    case 'deleteLearningNode':
    case 'resetMemory':
    case 'getProfileSoul':
    case 'saveProfileSoul':
    case 'renameProfile':
    case 'deleteProfile':
    case 'updateProfileModel':
    case 'describeProfileAuto':
    case 'exportProfile':
    case 'importProfile':
    case 'getMemoryProviderConfig':
    case 'saveMemoryProviderConfig':
    case 'setupMemoryProvider':
      return handleMemoryAdminRpc(ctx, req, profile, pq)

    case 'transcribeAudio':
    case 'speakText':
    case 'searchSessions':
    case 'exportSession':
    case 'getSkillContent':
    case 'saveSkillContent':
    case 'createSkill':
    case 'lockSkill':
    case 'listWorkspaceFiles':
    case 'readWorkspaceFile':
    case 'writeWorkspaceFile':
    case 'createWorkspaceDir':
    case 'deleteWorkspaceFile':
    case 'renameWorkspacePath':
    case 'listCheckpoints':
    case 'pruneCheckpoints':
    case 'checkpointPruneStatus':
    case 'readGatewayLogs':
      return handleWorkspaceAdminRpc(ctx, req, profile, pq)

    case 'listProviderEnv':
    case 'setProviderEnv':
    case 'deleteProviderEnv':
    case 'listCredentialPools':
    case 'addPoolCredential':
    case 'listCustomEndpoints':
    case 'saveCustomEndpoint':
    case 'activateCustomEndpoint':
    case 'deleteCustomEndpoint':
    case 'getAnalytics':
    case 'listModelAliases':
    case 'saveModelAlias':
    case 'updateModelAlias':
    case 'deleteModelAlias':
    case 'listAuxiliaryModels':
    case 'setAuxiliaryModel':
    case 'getFallbackProviders':
    case 'saveFallbackProviders':
    case 'validateCustomEndpoint':
    case 'validateProviderCredential':
    case 'deletePoolCredential':
    case 'listProviderOAuth':
    case 'startProviderOAuth':
    case 'pollProviderOAuth':
    case 'submitProviderOAuth':
    case 'cancelProviderOAuthSession':
    case 'disconnectProviderOAuth':
    case 'pollNousOAuthHandoff':
    case 'getMoaConfig':
    case 'saveMoaConfig':
      return handleProvidersAdminRpc(ctx, req, profile, pq)

    case 'addMcpServer':
    case 'removeMcpServer':
    case 'testMcpServer':
    case 'updateMcpServerTools':
    case 'saveMessagingChannelConfig':
    case 'testMessagingChannel':
    case 'listPairings':
    case 'decidePairing':
    case 'listMcpCatalog':
    case 'installMcpCatalogEntry':
    case 'startMcpOAuth':
    case 'pollMcpOAuth':
    case 'cancelMcpOAuth':
    case 'startChannelQrOnboarding':
    case 'getChannelQrOnboardingStatus':
    case 'applyChannelQrOnboarding':
    case 'cancelChannelQrOnboarding':
      return handleIntegrationsAdminRpc(ctx, req, profile, pq)

    case 'getSystemStats':
    case 'runDoctor':
    case 'runSecurityAudit':
    case 'runBackup':
    case 'restartGateway':
    case 'checkHermesUpdate':
    case 'startHermesUpdate':
    case 'cancelHermesUpdate':
    case 'getHermesUpdateActiveWork':
    case 'getHermesUpdateReceipt':
    case 'getConfigIssues':
    case 'getCuratorStatus':
    case 'setCuratorPaused':
    case 'runCuratorNow':
    case 'listWebhooks':
    case 'enableWebhooks':
    case 'createWebhook':
    case 'toggleWebhookEnabled':
    case 'deleteWebhook':
      return handleOpsAdminRpc(ctx, req, profile, pq)
  }
}
