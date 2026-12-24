import { hasStructuredTranscriptAttachment } from './hermesTranscriptMapper'
import { hasHermesStudyFileReference, hermesAssistantFilePath, hermesGatewayChatFilePath, hermesGatewayImagePath, isHermesImageData } from '@shared/hermesChatImages'
import { createDashboardProfileBot, readDashboardProfiles, setDashboardProfileGroup } from './hermesProfiles'
import { randomUUID } from 'node:crypto'
import { rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { HermesChannelToggleResult } from '@shared/hermesSettings'
import { HERMES_RECENT_HISTORY_LIMIT } from '@shared/ipc'
import type { HermesBackupDownloadResult, HermesDelegationRecovery, HermesRpcRequest, HermesToolHistoryPage } from '@shared/ipc'
import { hermesDelegationCompletions, mapApprovalDecisionToHermesChoice, mapHermesTranscriptMessages } from './hermesClient'
import { handleDashboardAdminRpc, mapCronJob, type DashboardAdminContext, type DashboardAdminReq } from './hermesDashboardAdmin'
import { dashboardFileData, dashboardGet, dashboardImageData, dashboardList, DashboardError, streamDashboardFile } from './hermesDashboard'
import { boundDashboardNames, bindDashboardProfiles, credentialOwner, getHermesAccountRevision, updateDashboardProfileBinding } from './hermesStore'
import {
  account,
  active,
  arr,
  checkDashboardDirect,
  clearDashboardState,
  clearLiveApproval,
  confirmCorrectionTurnIdle,
  count,
  drafts,
  listLiveClarifies,
  liveApprovalRun,
  liveStudyFiles,
  manualCompressions,
  matchesLiveApprovalScope,
  obj,
  onDashboard,
  options,
  prepareSend,
  profileQuery,
  readSessionBackgroundProcessDetails,
  readSessionBackgroundProcesses,
  readSessionLiveStatus,
  setDashboardAccess,
  shortId,
  str,
  TOOL_HISTORY_PAGE_SIZE,
  usingSocket,
  verifyDashboardAccount,
  watchDashboardBinding,
  withCurrentDashboardLogin,
  withExistingStatusSocketOrTransient,
  withMountedStatusSession,
  withStatusSocket
} from './hermesDashboardCore'
import { decideDashboardClarify,
  decideRestoredApproval,
  listRestoredApprovals,
  reconcileLiveApprovals } from './hermesDashboardApprovals'
import { forceInterruptDashboardSession,
  hydrateRunningGeneration,
  redirectRunningDashboardTurn,
  replaceQueuedPrompt,
  resumeSessionQueue,
  steerExternalTurn,
  stopBackgroundProcess,
  stopLocalDashboardTurn,
  withExternalTurn } from './hermesDashboardControl'
import {
  cancelDashboardVoiceStream,
  downloadWorkspaceFile,
  finishDashboardVoiceStream,
  readWorkspaceBinary,
  readBackgroundProcessLog,
  startDashboardVoiceStream
} from './hermesDashboardWorkspace'

import {
  newDraft,
  listSessions,
  mapSessionPage,
  dashboardModelArguments,
  dashboardModels,
  readProfileSettings,
  writeProfile,
  saveProfileSettings,
  readAuxiliaryModels,
  saveProfileModel,
  listGatewayMcp,
  readCapabilityList,
  setProfileCapability,
  readSessionModel,
  readSessionContext,
  readAccountQuotaOverview,
  assertSessionGateway,
  updateDashboardSession,
  dashboardSessionReadState,
  markDashboardSessionRead,
  deleteDashboardSession,
  compressSession,
  editableChannels,
  listMessagingChannels,
  readToolPage,
  extractToolHistoryRows,
  mapDashboardSubagents,
  readSessionToolDetail
} from './hermesDashboardSessionData'
import {
  branchStoredSession,
  bulkDeleteSessions,
  countEmptySessions,
  deleteEmptySessions,
  getSessionLatestDescendant,
  getSessionMessagesAround,
  getSessionTimeline,
  getSidebarSessions,
  rewindSession,
  setSessionWorkspace
} from './hermesDashboardSessionParity'
import { applyDashboardSessionPolicy, sendDashboardMessage } from './hermesDashboardSend'
import {
  approveGroupChatAction,
  continueGroupChat,
  createGroupChat,
  disbandGroupChat,
  downloadGroupChatAttachment,
  getGroupChatCapabilities,
  getGroupChatLog,
  getGroupChatState,
  listGroupChats,
  renameGroupChat,
  retryGroupChatTask,
  sendGroupChatMessage,
  stopGroupChat,
  updateGroupChatContext,
  updateGroupChatMembers,
  uploadGroupChatAttachment
} from './hermesGroupChats'

export { checkDashboardDirect, clearDashboardState, setDashboardAccess, verifyDashboardAccount, dashboardModelArguments, sendDashboardMessage }

export async function syncDashboardProfiles(id: string, all = true) {
  const revision = getHermesAccountRevision(id)
  const profiles = await withExistingStatusSocketOrTransient(id, link => readDashboardProfiles(link, all ? undefined : boundDashboardNames(id)))
  const ids = await bindDashboardProfiles(id, revision, profiles.map(row => row.profile))
  const group = credentialOwner(id)
  return profiles.map(row => ({ ...row, group, accountId: ids.get(row.profile)! }))
}

const adminContext: DashboardAdminContext = {
  profile: id => account(id).dashboardProfile || 'default',
  profileQuery,
  onDashboard,
  writeProfile,
  shortId,
  isEditableChannel: channel => editableChannels.has(channel)
}

export async function dashboardRpc(req: Exclude<HermesRpcRequest, { op: 'sendMessage' } | { op: 'setModel' } | { op: 'setNotificationsEnabled' }> & { requestId?: string },
  chooseDownload?: (filename: string) => Promise<string | undefined>): Promise<unknown> {
  const id = req.accountId
  switch (req.op) {
    case 'prepareSend': prepareSend(id); return null
    case 'createProfileBot': {
      const result = await usingSocket(id, link => createDashboardProfileBot(link, req.name))
      return { ...result, group: credentialOwner(id) }
    }
    case 'setProfileBotGroup':
      return usingSocket(id, link => setDashboardProfileGroup(link, account(id).dashboardProfile || 'default', req.group))
    case 'profileSettings': return readProfileSettings(id)
    case 'saveProfileSettings': return saveProfileSettings(id, req.before, req.changes)
    case 'auxiliaryModels': return readAuxiliaryModels(id)
    case 'saveProfileModel': return saveProfileModel(id, req.selection)
    case 'mcpServers': return listGatewayMcp(id)
    case 'setProfileCapability': return setProfileCapability(id, req.kind, req.name, req.enabled)
    case 'models': return dashboardModels(id)
    case 'chatImage':
    case 'chatFile':
    case 'downloadChatFile': {
      const scope = options(id)
      const imagePath = req.op === 'chatImage' ? hermesGatewayImagePath(req.source) : undefined
      const source = imagePath ?? req.source
      const assistantFile = req.op === 'chatImage' ? undefined : hermesAssistantFilePath(source)
      const sameProfileFile = !assistantFile ? hermesGatewayChatFilePath(source, scope.profile) : undefined
      const crossPlatformFile = !assistantFile && !sameProfileFile
        ? hermesGatewayChatFilePath(source, scope.profile, { allowCrossProfile: true })
        : undefined
      const path = req.op === 'chatImage' ? imagePath : assistantFile ?? sameProfileFile ?? crossPlatformFile
      if (!path || !req.sessionId || req.sessionId.startsWith('draft_')) throw new DashboardError('无法解析此会话附件')
      const explicitProfileMatch = /(?:^|\/)\.hermes\/profiles\/([a-zA-Z0-9_-]+)\//.exec(path)
      const isExplicitCrossProfile = Boolean(explicitProfileMatch && explicitProfileMatch[1] !== scope.profile)
      const isCrossPlatformCache = Boolean(
        (sameProfileFile || crossPlatformFile) &&
        /(?:^|\/)(?:\.hermes(?:\/profiles\/[a-zA-Z0-9_-]+)?\/)?(?:document_cache|image_cache|audio_cache|video_cache|media|downloads|messaging|telegram|feishu|discord|slack|whatsapp|signal|matrix|dingtalk|wecom)\//.test(path)
      )
      const rawMessageId = 'messageId' in req ? req.messageId : undefined
      const hasMessageIdField = rawMessageId !== undefined
      const messageId = typeof rawMessageId === 'string' ? rawMessageId.trim() : ''
      if (hasMessageIdField && (!messageId || messageId.length > 256)) throw new DashboardError('缺少文件所属回复')
      if (isExplicitCrossProfile && req.op !== 'chatImage' && !messageId) throw new DashboardError('无法解析此会话附件')
      if (assistantFile && !messageId) throw new DashboardError('缺少文件所属回复')

      const sessionId = shortId(req.sessionId)
      const revision = getHermesAccountRevision(id)
      const owner = credentialOwner(id)
      const ownerRevision = getHermesAccountRevision(owner)
      const query = new URLSearchParams({ ...scope, path, session_id: sessionId })
      const isExternalChatImage = req.op === 'chatImage' && !sameProfileFile
      const needsStructuredProof = Boolean(isExplicitCrossProfile || crossPlatformFile || isCrossPlatformCache)
      const needsHistoryCheck = Boolean(
        assistantFile || needsStructuredProof || isExternalChatImage || (req.op !== 'chatImage' && messageId)
      )
      const endpoint = req.op === 'chatImage' ? '/api/fs/read-data-url' : '/api/fs/download'
      const fileUrl = `${endpoint}?${query}`
      const matchesLiveStudy = (live: ReturnType<typeof liveStudyFiles.get>) => {
        return Boolean(
          live &&
            live.accountId === id &&
            live.owner === owner &&
            live.revision === revision &&
            live.ownerRevision === ownerRevision &&
            live.sessionId === sessionId &&
            live.paths.includes(path)
        )
      }
      const isMessageProvingFile = (raw: unknown) => {
        const row = obj(raw)
        if (row.role !== 'user' && row.role !== 'assistant') return false
        if (hasStructuredTranscriptAttachment(row, path)) return true
        if (needsStructuredProof && (!sameProfileFile || row.role !== 'assistant')) return false
        return mapHermesTranscriptMessages([row], true).some(msg =>
          (!needsStructuredProof && sameProfileFile && msg.media?.some(media => media.path === path)) ||
          (row.role === 'assistant' && msg.role === 'assistant' && hasHermesStudyFileReference(msg.text ?? '', path, scope.profile)))
      }

      const authorizedPath = async (base: string, token: string) => {
        if (!needsHistoryCheck) return fileUrl
        let proven = false
        if (assistantFile || sameProfileFile || (isExternalChatImage && !needsStructuredProof)) {
          proven = messageId
            ? matchesLiveStudy(liveStudyFiles.get(messageId))
            : Array.from(liveStudyFiles.values()).some(matchesLiveStudy)
        }
        if (!proven) {
          const PAGE_LIMIT = 500
          const MAX_PAGES = 10
          let offset = 0
          let beforeCursor: string | undefined
          const seenPages = new Set<string>()
          for (let page = 0; page < MAX_PAGES; page += 1) {
            const sw = new URLSearchParams({
              ...scope,
              limit: String(PAGE_LIMIT),
              order: 'latest',
              inline_images: 'false',
              include_compacted: 'true',
              ...(beforeCursor ? { before_cursor: beforeCursor } : offset ? { offset: String(offset) } : {})
            })
            let history: Record<string, unknown>
            try {
              history = await dashboardGet(base, token, `/api/sessions/${sessionId}/messages?${sw}`)
            } catch (error) {
              if (beforeCursor && error instanceof DashboardError && error.status === 400) {
                beforeCursor = undefined
                const fallbackSw = new URLSearchParams({
                  ...scope,
                  limit: String(PAGE_LIMIT),
                  order: 'latest',
                  inline_images: 'false',
                  include_compacted: 'true',
                  ...(offset ? { offset: String(offset) } : {})
                })
                history = await dashboardGet(base, token, `/api/sessions/${sessionId}/messages?${fallbackSw}`)
              } else {
                throw error
              }
            }
            const rows = history.messages ?? history.data
            if (!Array.isArray(rows) || rows.length === 0) break
            const firstEntry = obj(rows[0])
            const lastEntry = obj(rows[rows.length - 1])
            const pageSig = `${rows.length}:${String(firstEntry.id ?? '')}:${String(lastEntry.id ?? '')}`
            if (seenPages.has(pageSig)) break
            seenPages.add(pageSig)

            if (messageId) {
              const sourceRows = rows.filter(row => {
                const entry = obj(row)
                const role = String(entry.role ?? '').toLowerCase()
                return (role === 'user' || role === 'assistant') && entry.id != null && 'hermes_' + String(entry.id) === messageId
              })
              if (sourceRows.length > 0) {
                proven = sourceRows.some(isMessageProvingFile)
                break
              }
            } else {
              if (rows.some(isMessageProvingFile)) {
                proven = true
                break
              }
            }
            const pagination = obj(history.pagination)
            const nextCursor = str(pagination.next_cursor ?? pagination.nextCursor).trim()
            if (pagination.has_more === false) break
            if (nextCursor) {
              beforeCursor = nextCursor
              offset += rows.length
            } else {
              if (rows.length < PAGE_LIMIT) break
              beforeCursor = undefined
              offset += rows.length
            }
          }
        }
        if (!proven) throw new DashboardError('未在此会话的原回复中找到该文件', 403)
        assertSessionGateway(id, revision)
        assertSessionGateway(owner, ownerRevision)
        return fileUrl
      }
      if (req.op === 'chatImage') {
        const image = await onDashboard(id, async (base, token) =>
          dashboardImageData(base, token, await authorizedPath(base, token)))
        assertSessionGateway(id, revision)
        assertSessionGateway(owner, ownerRevision)
        if (!isHermesImageData(image.dataUrl)) throw new DashboardError('网关返回的图片格式无法内联预览')
        return { dataUrl: image.dataUrl }
      }
      const filename = path.split('/').at(-1) || 'attachment'
      if (req.op === 'downloadChatFile') {
        if (!chooseDownload) throw new DashboardError('需要桌面端保存附件')
        const destination = await chooseDownload(filename)
        if (!destination) return { saved: false }
        const temporary = join(dirname(destination), `.hermes-${randomUUID()}.part`)
        const assertCurrent = () => { assertSessionGateway(id, revision); assertSessionGateway(owner, ownerRevision) }
        try {
          await onDashboard(id, async (base, token) =>
            streamDashboardFile(base, token, await authorizedPath(base, token), temporary), undefined, assertCurrent)
          assertCurrent()
          await rename(temporary, destination)
          return { saved: true }
        } finally {
          await rm(temporary, { force: true }).catch(() => undefined)
        }
      }
      const data = await onDashboard(id, async (base, token) => dashboardFileData(base, token, await authorizedPath(base, token)))
      if (needsHistoryCheck) {
        assertSessionGateway(id, revision)
        assertSessionGateway(owner, ownerRevision)
      }
      return { ...data, filename }
    }
    case 'listMessagingChannels': return listMessagingChannels(id)
    case 'setMessagingChannel': {
      if (typeof req.enabled !== 'boolean' || !editableChannels.has(req.channel)) throw new DashboardError('此渠道目前不可在客户端修改')
      return withCurrentDashboardLogin<HermesChannelToggleResult>(id, async assertCurrent => {
        const read = async () => (await listMessagingChannels(id, assertCurrent)).find(channel => channel.id === req.channel)
        const existing = await read()
        assertCurrent()
        if (!existing?.canEdit || (req.enabled && !existing.configured)) throw new DashboardError('请先在 Hermes Dashboard 完成此渠道的连接配置')
        if (existing.enabled === req.enabled) return existing

        // Check this same login again after proxy lookup and before sending the PUT.
        const saved = await writeProfile(id, '/api/messaging/platforms/' + req.channel, 'PUT',
          { enabled: req.enabled }, assertCurrent)
        if (saved.ok === false || saved.success === false) throw new DashboardError('网关未保存渠道状态')

        // A failed verification must not roll back an accepted write. Only a
        // fresh row can supply a connection state or override the requested value.
        try {
          const refreshed = await read()
          if (refreshed) return refreshed
        } catch (error) {
          if (error instanceof DashboardError && (error.status === 401 || error.status === 403)) throw error
        }
        return { ...existing, enabled: req.enabled, state: '', verificationPending: true }
      })
    }
    case 'sessionContext': return readSessionContext(id, shortId(req.sessionId))
    case 'rewindSession': return rewindSession(id, req)
    case 'setSessionWorkspace': return setSessionWorkspace(id, req)
    case 'replaceQueuedPrompt': return replaceQueuedPrompt(id, req)
    case 'resumeSessionQueue': return resumeSessionQueue(id, req)
    case 'stopBackgroundProcess': return stopBackgroundProcess(id, req)
    case 'accountQuotaOverview': return readAccountQuotaOverview(id, req.refresh === true)
    case 'sessionLiveStatus': return readSessionLiveStatus(id, shortId(req.sessionId))
    case 'sessionBackgroundProcesses': return readSessionBackgroundProcesses(id, shortId(req.sessionId))
    case 'sessionBackgroundProcessLog': return readBackgroundProcessLog(id, shortId(req.sessionId), req.processId)
    case 'sessionBackgroundProcessDetails': return readSessionBackgroundProcessDetails(id, shortId(req.sessionId))
    case 'compressSession': return compressSession(id, req.sessionId)
    case 'sessionModel': return readSessionModel(id, shortId(req.sessionId), req.skipCatalog !== true)
    case 'setSessionPolicy': return applyDashboardSessionPolicy(id, req)
    case 'listGroupChats': return listGroupChats(id)
    case 'getGroupChatCapabilities': return getGroupChatCapabilities(id, req)
    case 'getGroupChatState': return getGroupChatState(id, req)
    case 'getGroupChatLog': return getGroupChatLog(id, req)
    case 'sendGroupChatMessage': return sendGroupChatMessage(id, req)
    case 'uploadGroupChatAttachment': return uploadGroupChatAttachment(id, req)
    case 'downloadGroupChatAttachment': return downloadGroupChatAttachment(id, req)
    case 'stopGroupChat': return stopGroupChat(id, req)
    case 'continueGroupChat': return continueGroupChat(id, req)
    case 'retryGroupChatTask': return retryGroupChatTask(id, req)
    case 'approveGroupChatAction': return approveGroupChatAction(id, req)
    case 'createGroupChat': return createGroupChat(id, req)
    case 'renameGroupChat': return renameGroupChat(id, req)
    case 'updateGroupChatMembers': return updateGroupChatMembers(id, req)
    case 'updateGroupChatContext': return updateGroupChatContext(id, req)
    case 'disbandGroupChat': return disbandGroupChat(id, req)
    case 'listSessions': {
      const limit = Math.max(1, Math.min(200, Math.floor(Number(req.limit) || 50)))
      if (req.offset !== undefined && !req.mainOnly) {
        const offset = Math.max(0, Math.floor(Number(req.offset) || 0))
        const httpLimit = Math.min(100, limit)
        const params = new URLSearchParams({ ...options(id), offset: String(offset), limit: String(httpLimit), archived: 'include', order: 'recent' })
        try {
          const page = await onDashboard(id, (base, token) => dashboardGet(base, token, `/api/sessions?${params}`))
          if (!Array.isArray(page.sessions)) throw new DashboardError('Hermes 返回的会话分页格式无效')
          return mapSessionPage(page.sessions, req.withPageInfo)
        } catch (error) {
          if (!(error instanceof DashboardError) || ![404, 405, 501].includes(error.status)) throw error
          // WS has no offset. Slice a consistent, bounded visible prefix even when
          // the first page contains hidden workers or duplicate live and stored rows.
          const rows = await withStatusSocket(id, link => listSessions(id, link, req.withPageInfo ? 200 : Math.min(200, offset + httpLimit)))
          return rows.slice(offset, offset + httpLimit)
        }
      }
      return withStatusSocket(id, link => listSessions(id, link, req.mainOnly ? 200 : limit, req.mainOnly))
    }
    case 'createSession': return newDraft(id, req.title, req.model)
    case 'getSessionSubagents': {
      const sessionId = shortId(req.sessionId)
      return withStatusSocket(id, async link => {
        const scope = options(id)
        return withMountedStatusSession(link, scope, sessionId, async mounted => {
          if ((str(mounted.stored_session_id) || str(mounted.session_key)) !== sessionId || !str(mounted.session_id)) {
            throw new DashboardError('无法核对子代理所属会话')
          }
          const result = await link.call('subagent.list', { ...scope, session_id: mounted.session_id })
          if (!Array.isArray(result.subagents)) throw new DashboardError('Hermes 返回的子代理列表格式无效', 502)
          return mapDashboardSubagents(result.subagents)
        })
      })
    }
    case 'getSessionToolHistory': {
      const sessionId = shortId(req.sessionId)
      const offset = count(req.offset)
      if (offset === undefined) throw new DashboardError('工具历史页码无效')
      if (drafts.get(id)?.has(sessionId)) return { rows: [] } satisfies HermesToolHistoryPage
      const limit = TOOL_HISTORY_PAGE_SIZE
      const raw = await readToolPage(id, sessionId, offset)
      const rows = extractToolHistoryRows(raw, offset)
      return { rows, ...(raw.length === limit ? { nextOffset: offset + limit } : {}) } satisfies HermesToolHistoryPage
    }
    case 'getSessionMessages': {
      if (drafts.get(id)?.has(req.sessionId)) return []
      const sessionId = shortId(req.sessionId)
      const offset = count(req.offset)
      if (req.offset !== undefined && offset === undefined) throw new DashboardError('会话历史页码无效')
      const beforeCursor = typeof req.beforeCursor === 'string' && req.beforeCursor.trim()
        ? req.beforeCursor.trim()
        : undefined
      if (beforeCursor && (beforeCursor.length > 512 || /[\x00-\x1f\x7f]/.test(beforeCursor))) {
        throw new DashboardError('会话历史游标无效', 400)
      }
      const recoverDelegations = req.recentOnly && Array.isArray(req.delegationIds)
      const limit = req.previewOnly ? 20 : req.archiveWindow ? 500 : req.recentOnly || offset !== undefined || beforeCursor !== undefined ? HERMES_RECENT_HISTORY_LIMIT : 500
      const buildQuery = (useCursor: boolean) => new URLSearchParams({
        ...options(id),
        limit: String(limit),
        order: 'latest',
        ...(useCursor && beforeCursor ? { before_cursor: beforeCursor } : offset ? { offset: String(offset) } : {}),
        ...(!req.previewOnly && { include_compacted: 'true' }),
        ...(req.previewOnly || recoverDelegations ? { inline_images: 'false' } : {})
      })
      const readTimeoutMs = req.archiveWindow ? 30_000 : 15_000
      let cursorFallback = false
      const fetchMessages = async () => {
        try {
          return await onDashboard(id, (base, token) =>
            dashboardGet(base, token, `/api/sessions/${sessionId}/messages?${buildQuery(Boolean(beforeCursor))}`, undefined, readTimeoutMs)
          )
        } catch (error) {
          if (beforeCursor && error instanceof DashboardError && error.status === 400 && offset !== undefined) {
            cursorFallback = true
            return onDashboard(id, (base, token) =>
              dashboardGet(base, token, `/api/sessions/${sessionId}/messages?${buildQuery(false)}`, undefined, readTimeoutMs)
            )
          }
          throw error
        }
      }
      const [data, readState] = await Promise.all([
        fetchMessages(),
        req.includeReadState ? dashboardSessionReadState(id, sessionId).catch(() => undefined) : undefined
      ])
      const rows = data.messages ?? data.data
      if (!Array.isArray(rows)) throw new DashboardError('Hermes 返回的会话消息格式无效', 502)
      const messages = mapHermesTranscriptMessages(rows, true)
      if (recoverDelegations) {
        const ids = new Set((req.delegationIds ?? []).slice(0, 64).filter(id => typeof id === 'string' && id.length <= 256))
        return {
          tasks: messages.flatMap(message => message.tools?.flatMap(tool => tool.delegations ?? []) ?? []),
          outcomes: hermesDelegationCompletions(rows, ids)
        } satisfies HermesDelegationRecovery
      }
      const pagination = obj(data.pagination)
      const hasPaginationCursor = 'next_cursor' in pagination || 'nextCursor' in pagination || typeof pagination.has_more === 'boolean'
      const nextCursor = hasPaginationCursor
        ? (str(pagination.next_cursor ?? pagination.nextCursor).trim() || null)
        : undefined
      const hasMore = typeof pagination.has_more === 'boolean' ? pagination.has_more : undefined
      if (offset !== undefined || beforeCursor !== undefined || req.archiveWindow) {
        const nextOffset = hasMore === false
          ? null
          : (rows.length === limit || (hasMore === true && Boolean(nextCursor)))
            ? (offset ?? 0) + rows.length
            : null
        return {
          ...readState,
          messages,
          nextOffset,
          ...(cursorFallback ? { cursorFallback: true } : {}),
          ...(nextCursor !== undefined ? { nextCursor } : {})
        }
      }
      return readState ? { messages, ...readState } : messages
    }
    case 'updateSession': return updateDashboardSession(req)
    case 'markSessionRead': return markDashboardSessionRead(id, req.sessionId, req.replyId)
    case 'deleteSession': return deleteDashboardSession(id, req.sessionId)
    case 'getSidebarSessions': return getSidebarSessions(id, req)
    case 'getSessionTimeline': return getSessionTimeline(id, req)
    case 'getSessionMessagesAround': return getSessionMessagesAround(id, req)
    case 'getSessionLatestDescendant': return getSessionLatestDescendant(id, req)
    case 'branchStoredSession': return branchStoredSession(id, req)
    case 'countEmptySessions': return countEmptySessions(id)
    case 'deleteEmptySessions': return deleteEmptySessions(id)
    case 'bulkDeleteSessions': return bulkDeleteSessions(id, req)
    case 'skills': {
      const rows = await readCapabilityList(id, '/api/skills', 'skills')
      return rows.filter(row => str(row.name)).map(row => ({
        name: str(row.name), description: str(row.description), category: str(row.category), enabled: row.enabled !== false, locked: row.locked === true
      }))
    }
    case 'toolsets': {
      const rows = await readCapabilityList(id, '/api/tools/toolsets', 'toolsets')
      return rows.filter(row => str(row.name)).map(row => ({
        name: str(row.name), label: str(row.label), description: str(row.description),
        enabled: row.enabled === true, configured: row.configured === true, tools: arr(row.tools).filter(tool => typeof tool === 'string')
      }))
    }
    case 'listJobs': {
      const params = new URLSearchParams({ profile: account(id).dashboardProfile || 'default' })
      const data = await onDashboard(id, (base, token) => dashboardList(base, token, `/api/cron/jobs?${params}`, 'jobs'))
      return data.map(mapCronJob).filter(job => job.id)
    }
    case 'getSessionToolDetail': return readSessionToolDetail(req)
    case 'toggleJob':
    case 'runJob':
    case 'deleteJob':
      return handleDashboardAdminRpc(adminContext, req)
    case 'listApprovals': {
      const run = active.get(id)
      const pending = [...(run?.pending.values() ?? [])]
      if (!req.scope) return pending
      const local = liveApprovalRun(id, req.scope)
      const liveClarifies = listLiveClarifies(local)
      if (local && (pending.length || liveClarifies.length)) {
        if (req.restore) {
          if (pending.length) {
            await reconcileLiveApprovals(id, local)
            if (liveApprovalRun(id, req.scope) === local && local.pending.size) {
              const currentClarifies = listLiveClarifies(local)
              return {
                requestId: local.requestId,
                pending: [...local.pending.values()],
                ...(currentClarifies.length ? { clarifies: currentClarifies } : {})
              }
            }
          }
        } else {
          return {
            requestId: local.requestId,
            pending,
            ...(liveClarifies.length ? { clarifies: liveClarifies } : {})
          }
        }
      }
      return req.restore ? listRestoredApprovals(id, req.scope) : { pending: [] }
    }
    case 'decideClarify':
      return decideDashboardClarify(id, req)
    case 'decideApproval': {
      const run = active.get(id)
      if (req.scope && req.approvalRunId && run?.requestId !== req.approvalRunId) return decideRestoredApproval(id, req)
      if (!run?.pending.has(req.approvalId) || !run.socket || !run.submitted || run.cancelled) {
        throw new DashboardError('此审批已结束或无效')
      }
      if (req.scope && (!run.requestId || run.requestId !== req.approvalRunId || !matchesLiveApprovalScope(run, req.scope))) {
        throw new DashboardError('此审批已结束或不属于当前会话', 409)
      }
      if (!run.pending.get(req.approvalId)?.decisionOptions?.includes(req.decision)) throw new DashboardError('此审批不支持该选择')
      const choice = mapApprovalDecisionToHermesChoice(req.decision)
      const generation = run.approvalGenerations.get(req.approvalId)
      if (generation === undefined) {
        run.socket.reply(req.approvalId, { choice })
      } else {
        if (!run.runtime || generation !== run.executionGeneration) throw new DashboardError('此审批已结束或无效', 409)
        const result = await run.socket.call('approval.respond', { ...options(id), session_id: run.runtime,
          execution_generation: generation, prompt_id: req.approvalId, choice })
        if (result.prompt_id !== req.approvalId || !['resolved', 'already_resolved'].includes(str(result.status))) {
          throw new DashboardError('网关未确认审批结果，请重新检查', 409)
        }
        if (result.status === 'already_resolved') {
          if (clearLiveApproval(run, req.approvalId)) run.emit?.()
          throw new DashboardError('此审批已结束', 409)
        }
      }
      if (clearLiveApproval(run, req.approvalId)) run.emit?.()
      return { ok: true }
    }
    case 'steerMessage': {
      const text = typeof req.text === 'string' ? req.text : ''
      if (!text.trim() || text.length > 200_000) throw new DashboardError('请输入有效的追加消息')
      const run = active.get(id)
      if (!run && req.externalTurn === true && typeof req.sessionId === 'string' && !req.sessionId.startsWith('draft_')) {
        try {
          const steered = await steerExternalTurn(id, req.sessionId, text)
          if (steered) return steered
        } catch (error) {
          if (!(error instanceof DashboardError) || error.code !== 'turn-control-unavailable') throw error
        }
      }
      if (!run && req.externalTurn !== true && typeof req.sessionId === 'string' && !req.sessionId.startsWith('draft_')) {
        await confirmCorrectionTurnIdle(id, shortId(req.sessionId), watchDashboardBinding(id))
      }
      if (!run || !matchesLiveApprovalScope(run, { botId: req.botId, sessionId: req.sessionId, sessionKey: req.sessionKey })) {
        throw new DashboardError('此会话已没有可引导的任务', 409, 'steer-not-applied')
      }
      const steering = (run.steerTail ?? Promise.resolve()).then(async () => {
        if (!(await run.ready) || active.get(id) !== run || run.cancelled || !run.runtime || !run.socket) {
          if (run.storedSessionId && active.get(id) !== run) {
            await confirmCorrectionTurnIdle(id, run.storedSessionId, () => run.detailsLoginCurrent?.() === true, run)
          }
          throw new DashboardError('此会话已没有可引导的任务', 409, 'steer-not-applied')
        }
        if (run.compacting) throw new DashboardError('会话正在压缩，追加尚未发送', 409, 'steer-not-applied')
        if (run.forwarded) {
          const steered = run.storedSessionId && run.admissionId && await withExternalTurn(id, run.storedSessionId, 'steer',
            (link, runtime, generation, _startedAt, authorityEpoch) => redirectRunningDashboardTurn(id, run, link,
              { ...options(id), session_id: runtime, execution_generation: generation }, text, authorityEpoch), run)
          if (steered) return steered
          throw new DashboardError('网关未提供本轮转发的运行归属，追加尚未发送', 409, 'steer-not-applied')
        }
        if (run.firstLegacyActivity && !run.legacyStreaming) {
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([run.firstLegacyActivity, new Promise<void>(resolve => { timer = setTimeout(resolve, 12_000) })])
          } finally { clearTimeout(timer) }
          if (!run.legacyStreaming) throw new DashboardError('本轮尚未进入可追加阶段，消息尚未发送', 409, 'steer-not-applied')
        } else if (run.executionGeneration === undefined && run.runtime && !run.legacyStreaming) {
          await hydrateRunningGeneration(id, run)
        }
        return redirectRunningDashboardTurn(id, run, run.socket, { ...options(id), session_id: run.runtime,
          ...(run.executionGeneration === undefined ? {} : { execution_generation: run.executionGeneration }) }, text)
      })
      run.steerTail = steering.catch(() => undefined)
      return steering
    }
    case 'interruptSession': {
      const run = active.get(id)
      if (req.externalTurn === true) {
        if (run) throw new DashboardError('会话已开始本地回复，旧停止请求未执行', 409)
        // Dashboard exposes no guarantee that session.interrupt compares and stops atomically.
        // Reject stale renderer handles too; never probe that property with a mutating request.
        return { stopped: false }
      }
      if (!run || !req.requestId || req.requestId !== run.requestId ||
          !matchesLiveApprovalScope(run, { botId: req.botId, sessionId: req.sessionId, sessionKey: req.sessionKey })) {
        throw new DashboardError('无法确认点击时的本地回复，未发送停止请求', 409)
      }
      return { stopped: await stopLocalDashboardTurn(id, run, req.holdQueue) }
    }
    case 'forceInterruptSession':
      return forceInterruptDashboardSession(id, req)
    case 'startVoiceTranscribeStream':
      return startDashboardVoiceStream(id, req.streamId, req.sampleRate)
    case 'finishVoiceTranscribeStream':
      return finishDashboardVoiceStream(id, req.streamId)
    case 'cancelVoiceTranscribeStream':
      return cancelDashboardVoiceStream(id, req.streamId)
    case 'stopRun': {
      const run = active.get(id)
      if (!run || (req.requestId && req.requestId !== run.requestId)) return { stopped: false }
      return { stopped: await stopLocalDashboardTurn(id, run, req.holdQueue) }
    }
    case 'renameProfile':
    case 'deleteProfile': {
      if (active.has(id) || manualCompressions.has(id)) throw new DashboardError('当前 Bot 仍在处理任务，请稍后操作', 409)
      const revision = getHermesAccountRevision(id)
      const owner = credentialOwner(id)
      const result = obj(await handleDashboardAdminRpc(adminContext, req))
      await updateDashboardProfileBinding(id, revision, req.op === 'renameProfile' ? str(result.name) : undefined)
      clearDashboardState(id, owner)
      return result
    }
    case 'downloadBackup': {
      if (!chooseDownload) throw new DashboardError('需要桌面端保存备份文件')
      const profile = account(id).dashboardProfile || 'default'
      const revision = getHermesAccountRevision(id)
      const owner = credentialOwner(id)
      const ownerRevision = getHermesAccountRevision(owner)
      const assertCurrent = () => {
        assertSessionGateway(id, revision)
        assertSessionGateway(owner, ownerRevision)
      }
      const rawBase = basename(req.archive.replace(/\\/g, '/'))
      const safeBase = rawBase.replace(/[^a-zA-Z0-9._-]/g, '_')
      const filename = safeBase && safeBase !== '.' && safeBase !== '..'
        ? (safeBase.toLowerCase().endsWith('.zip') ? safeBase : `${safeBase}.zip`)
        : 'hermes-backup.zip'
      const destination = await chooseDownload(filename)
      if (!destination) return { canceled: true } satisfies HermesBackupDownloadResult
      const temporary = join(dirname(destination), `.hermes-backup-${randomUUID()}.part`)
      const path = `/api/ops/backup/download?archive=${encodeURIComponent(req.archive)}&profile=${encodeURIComponent(profile)}`
      try {
        await onDashboard(
          id,
          (base, token) => streamDashboardFile(base, token, path, temporary, 60_000),
          undefined,
          assertCurrent
        )
        assertCurrent()
        await rename(temporary, destination)
        return { canceled: false, savedPath: destination } satisfies HermesBackupDownloadResult
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined)
      }
    }
    case 'readWorkspaceBinaryFile':
      return readWorkspaceBinary(id, req)
    case 'downloadWorkspaceFile':
      return downloadWorkspaceFile(id, req, chooseDownload)
    default:
      return handleDashboardAdminRpc(adminContext, req as DashboardAdminReq)
  }
}
