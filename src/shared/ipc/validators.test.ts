import { describe, expect, it } from 'vitest'
import { apiFileContent } from '../hermesApiFileContent'
import {
  formatHermesBotRelayPreview,
  formatHermesBotRelaySummary,
  isHermesLegacySystemPrompt,
  parseHermesBotRelayPrefix,
  parseHermesStoredRowId,
  sameBotAuthor,
  sanitizeHermesRelayPreview
} from '../hermesChatVisibility'
import {
  estimateBase64Bytes,
  isSafeRecordKey,
  MAX_ARCHIVE_PATH_LENGTH,
  MAX_BLUEPRINT_VALUE_LENGTH,
  MAX_BLUEPRINT_VALUES,
  MAX_BRANCH_MESSAGE_CONTENT_LENGTH,
  MAX_BRANCH_MESSAGES,
  MAX_BRANCH_MESSAGES_TOTAL_CHARS,
  MAX_BRANCH_TITLE_LENGTH,
  MAX_BULK_DELETE_SESSIONS,
  MAX_CLARIFY_ANSWER_ARRAY_LENGTH,
  MAX_CLARIFY_ANSWER_TEXT_LENGTH,
  MAX_CLARIFY_ANSWERS,
  MAX_GATEWAY_ACTION_LINES,
  MAX_IPC_ATTACHMENT_BYTES,
  MAX_IPC_ATTACHMENTS,
  MAX_IPC_IMAGE_ATTACHMENT_BYTES,
  MAX_MEMORY_PROVIDER_VALUE_LENGTH,
  MAX_MEMORY_PROVIDER_VALUES,
  MAX_MOA_PRESET_NAME_LENGTH,
  MAX_MOA_PRESETS,
  MAX_MOA_REFERENCE_MODELS,
  MAX_OAUTH_CODE_LENGTH,
  MAX_OAUTH_WAIT_SECONDS,
  MAX_POOL_CREDENTIAL_INDEX,
  MAX_PROFILE_MODEL_FIELD_LENGTH,
  MAX_PROVIDER_CREDENTIAL_VALUE_LENGTH,
  MAX_SESSION_PARITY_LIMIT,
  MAX_SKILL_HUB_IDENTIFIER_LENGTH,
  MAX_SKILL_HUB_LIMIT,
  MAX_SKILL_HUB_QUERY_LENGTH,
  MAX_VOICE_CHUNK_BYTES,
  MAX_WEBHOOK_ARRAY_ITEMS,
  MAX_WEBHOOK_ITEM_LENGTH,
  MAX_WEBHOOK_SECRET_LENGTH,
  MAX_WEBHOOK_TEXT_LENGTH,
  validateAccountId,
  validateApplyChannelQrOnboardingRequest,
  validateAttachments,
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
  validateProxyConfig,
  validateReadGatewayLogsRequest,
  validateRenameBasename,
  validateRenameWorkspacePathRequest,
  validateRestartGatewayRequest,
  validateRunCuratorNowRequest,
  validateRunToolsetPostSetupRequest,
  validateSaveFallbackProvidersRequest,
  validateSetAuxiliaryModelRequest,
  validateSetCuratorPausedRequest,
  validateSetTerminalBackendRequest,
  validateSetToolsetEnvRequest,
  validateSetToolsetModelRequest,
  validateSetToolsetProviderRequest,
  validateStartChannelQrOnboardingRequest,
  validateStartHermesUpdateRequest,
  validateUpdateModelAliasRequest,
  validateValidateCustomEndpointRequest,
  validateRunBackupRequest,
  validateRunDoctorRequest,
  validateRunSecurityAuditRequest,
  validateSaveMemoryProviderConfigRequest,
  validateSaveMoaConfigRequest,
  validateScanSkillHubRequest,
  validateSearchSkillHubRequest,
  validateSetupMemoryProviderRequest,
  validateStartMcpOAuthRequest,
  validateStartProviderOAuthRequest,
  validateSubmitProviderOAuthRequest,
  validateToggleWebhookEnabledRequest,
  validateUninstallSkillHubRequest,
  validateUpdateProfileModelRequest,
  validateUpdateSkillHubRequest,
  validateValidateProviderCredentialRequest,
  validateVoiceChunkPayload,
  validateVoiceStreamControlRequest,
  validateVoiceStreamStartRequest,
  validateWriteWorkspaceFileRequest,
  validateReadWorkspaceFileRequest
} from './validators'

describe('IPC validators', () => {
  it('filters unsafe record keys including prototype pollution names and control chars', () => {
    expect(isSafeRecordKey('acc-1')).toBe(true)
    expect(isSafeRecordKey(' acc-1 ')).toBe(true)
    expect(isSafeRecordKey('')).toBe(false)
    expect(isSafeRecordKey('   ')).toBe(false)
    expect(isSafeRecordKey(null)).toBe(false)
    expect(isSafeRecordKey(123)).toBe(false)
    expect(isSafeRecordKey('acc\x001')).toBe(false)
    expect(isSafeRecordKey('acc\n1')).toBe(false)
    expect(isSafeRecordKey('__proto__')).toBe(false)
    expect(isSafeRecordKey(' __proto__ ')).toBe(false)
    expect(isSafeRecordKey('constructor')).toBe(false)
    expect(isSafeRecordKey('prototype')).toBe(false)
  })

  it('validates and trims accountId', () => {
    expect(validateAccountId('  hermes-1  ')).toBe('hermes-1')
    expect(() => validateAccountId('')).toThrow(TypeError)
    expect(() => validateAccountId('__proto__')).toThrow(TypeError)
    expect(() => validateAccountId({ id: 'a' })).toThrow(TypeError)
  })

  it('validates proxy configs strictly and strips fields on direct mode', () => {
    expect(validateProxyConfig({ mode: 'direct', host: '1.2.3.4', port: 8080 })).toEqual({ mode: 'direct' })
    expect(
      validateProxyConfig({
        mode: 'https',
        host: 'proxy.example.com',
        port: 8443,
        username: 'alice',
        password: 'secret'
      })
    ).toEqual({
      mode: 'https',
      host: 'proxy.example.com',
      port: 8443,
      username: 'alice',
      password: 'secret'
    })

    expect(() => validateProxyConfig(null)).toThrow(TypeError)
    expect(() => validateProxyConfig([])).toThrow(TypeError)
    expect(() => validateProxyConfig({ mode: 'ftp', host: 'h', port: 21 })).toThrow(TypeError)
    expect(() => validateProxyConfig({ mode: 'http', host: 123 })).toThrow(TypeError)
    expect(() => validateProxyConfig({ mode: 'http', host: 'h\n', port: 80 })).toThrow(TypeError)
    expect(() => validateProxyConfig({ mode: 'http', host: 'h', port: '80' })).toThrow(TypeError)
    expect(() => validateProxyConfig({ mode: 'http', host: 'h', port: 0 })).toThrow(TypeError)
    expect(() => validateProxyConfig({ mode: 'http', host: 'h', port: 65536 })).toThrow(TypeError)
    expect(() => validateProxyConfig({ mode: 'http', host: 'h', port: 80.5 })).toThrow(TypeError)
    expect(() => validateProxyConfig({ mode: 'http', host: 'h', username: 'u\x00' })).toThrow(TypeError)
  })

  it('validates attachment bounds, metadata, and base64 payloads', () => {
    expect(validateAttachments(undefined)).toBeUndefined()
    expect(() => validateAttachments('not-an-array')).toThrow(TypeError)

    const valid = validateAttachments([
      { name: 'note.txt', mimeType: 'text/plain', dataBase64: btoa('hello') },
      { name: 'img.png', mimeType: 'image/png', dataBase64: `data:image/png;base64,${btoa('png')}` }
    ])
    expect(valid).toHaveLength(2)

    const tooMany = Array.from({ length: MAX_IPC_ATTACHMENTS + 1 }, () => ({
      name: 'a.txt',
      mimeType: 'text/plain',
      dataBase64: 'QQ=='
    }))
    expect(() => validateAttachments(tooMany)).toThrow(RangeError)

    expect(() => validateAttachments([{ name: ' ', mimeType: 'text/plain', dataBase64: 'QQ==' }])).toThrow(TypeError)
    expect(() => validateAttachments([{ name: 'a\nb.txt', mimeType: 'text/plain', dataBase64: 'QQ==' }])).toThrow(TypeError)
    expect(() => validateAttachments([{ name: 'a.txt', mimeType: 'text/plain\r', dataBase64: 'QQ==' }])).toThrow(TypeError)
    expect(() => validateAttachments([{ name: 'a.txt', mimeType: 'text/plain', dataBase64: 'not base64!' }])).toThrow(TypeError)
    expect(() => validateAttachments([{ name: 'a.txt', mimeType: 'text/plain', dataBase64: 'data:text/plain;base64' }])).toThrow(TypeError)

    const oversizedB64 = 'A'.repeat(Math.ceil(((MAX_IPC_ATTACHMENT_BYTES + 3) * 4) / 3))
    expect(() => validateAttachments([{ name: 'big.bin', mimeType: 'application/octet-stream', dataBase64: oversizedB64 }])).toThrow('100 MB')

    const exact100MbB64 = 'A'.repeat(Math.floor((MAX_IPC_ATTACHMENT_BYTES * 4) / 3))
    expect(validateAttachments([{ name: 'archive.bin', mimeType: 'application/octet-stream', dataBase64: `data:application/octet-stream;base64,${exact100MbB64}` }])).toHaveLength(1)

    const exact25MbImgB64 = 'A'.repeat(Math.floor((MAX_IPC_IMAGE_ATTACHMENT_BYTES * 4) / 3))
    expect(validateAttachments([{ name: 'photo.png', mimeType: 'image/png', dataBase64: exact25MbImgB64 }])).toHaveLength(1)

    const overImageLimitB64 = 'A'.repeat(Math.ceil(((MAX_IPC_IMAGE_ATTACHMENT_BYTES + 3) * 4) / 3))
    expect(() => validateAttachments([{ name: 'huge.png', mimeType: 'image/png', dataBase64: overImageLimitB64 }])).toThrow('25 MB')
    const pdf30MbB64 = 'A'.repeat(Math.ceil(((30 * 1024 * 1024) * 4) / 3))
    expect(validateAttachments([{ name: 'paper.pdf', mimeType: 'application/pdf', dataBase64: pdf30MbB64 }])).toHaveLength(1)
  })

  it('validates forceInterruptSession requiring confirmed === true', () => {
    expect(validateForceInterruptSessionRequest({
      accountId: ' acc-1 ',
      op: 'forceInterruptSession',
      botId: 'bot-1',
      sessionId: 'sess-1',
      confirmed: true
    })).toEqual({
      accountId: 'acc-1',
      op: 'forceInterruptSession',
      botId: 'bot-1',
      sessionId: 'sess-1',
      confirmed: true
    })

    expect(() => validateForceInterruptSessionRequest({ accountId: 'acc-1', op: 'forceInterruptSession', confirmed: false })).toThrow(TypeError)
    expect(() => validateForceInterruptSessionRequest({ accountId: 'acc-1', op: 'forceInterruptSession', confirmed: 'true' })).toThrow(TypeError)
    expect(() => validateForceInterruptSessionRequest({ accountId: 'acc-1', op: 'forceInterruptSession' })).toThrow(TypeError)
    expect(() => validateForceInterruptSessionRequest({ accountId: 'acc-1', op: 'forceInterruptSession', confirmed: true, sessionId: 'bad\nid' })).toThrow(TypeError)
  })

  it('validates decideClarify bounds, keys, and answer types', () => {
    const valid = validateDecideClarifyRequest({
      accountId: 'acc-1',
      op: 'decideClarify',
      clarifyId: ' clar-1 ',
      outcome: 'submitted',
      answers: {
        q1: 'yes\nwith detail',
        q2: ['a', 'b'],
        q3: null
      }
    })
    expect(valid).toEqual({
      accountId: 'acc-1',
      op: 'decideClarify',
      clarifyId: 'clar-1',
      outcome: 'submitted',
      answers: { q1: 'yes\nwith detail', q2: ['a', 'b'], q3: null }
    })

    expect(() => validateDecideClarifyRequest({
      accountId: 'acc-1', op: 'decideClarify', clarifyId: 'c1', outcome: 'invalid', answers: {}
    })).toThrow(TypeError)
    expect(() => validateDecideClarifyRequest({
      accountId: 'acc-1', op: 'decideClarify', clarifyId: '   ', outcome: 'cancelled', answers: {}
    })).toThrow(TypeError)
    expect(() => validateDecideClarifyRequest({
      accountId: 'acc-1', op: 'decideClarify', clarifyId: 'c1', outcome: 'cancelled', answers: []
    })).toThrow(TypeError)

    const protoObj = JSON.parse('{"__proto__":"bad"}') as Record<string, unknown>
    expect(() => validateDecideClarifyRequest({
      accountId: 'acc-1', op: 'decideClarify', clarifyId: 'c1', outcome: 'submitted', answers: protoObj
    })).toThrow(TypeError)

    const tooManyAnswers = Object.fromEntries(Array.from({ length: MAX_CLARIFY_ANSWERS + 1 }, (_, i) => [`q${i}`, 'ok']))
    expect(() => validateDecideClarifyRequest({
      accountId: 'acc-1', op: 'decideClarify', clarifyId: 'c1', outcome: 'submitted', answers: tooManyAnswers
    })).toThrow(RangeError)

    expect(() => validateDecideClarifyRequest({
      accountId: 'acc-1', op: 'decideClarify', clarifyId: 'c1', outcome: 'submitted',
      answers: { q1: 'x'.repeat(MAX_CLARIFY_ANSWER_TEXT_LENGTH + 1) }
    })).toThrow(RangeError)

    expect(() => validateDecideClarifyRequest({
      accountId: 'acc-1', op: 'decideClarify', clarifyId: 'c1', outcome: 'submitted',
      answers: { q1: Array.from({ length: MAX_CLARIFY_ANSWER_ARRAY_LENGTH + 1 }, () => 'opt') }
    })).toThrow(RangeError)
  })

  it('validates voice stream RPCs and PCM chunks', () => {
    expect(validateVoiceStreamStartRequest({
      accountId: 'acc-1', op: 'startVoiceTranscribeStream', streamId: 'stream-1', sampleRate: 16000
    })).toEqual({ accountId: 'acc-1', op: 'startVoiceTranscribeStream', streamId: 'stream-1', sampleRate: 16000 })

    expect(() => validateVoiceStreamStartRequest({
      accountId: 'acc-1', op: 'startVoiceTranscribeStream', streamId: 'stream-1', sampleRate: 4000
    })).toThrow(RangeError)
    expect(() => validateVoiceStreamStartRequest({
      accountId: 'acc-1', op: 'startVoiceTranscribeStream', streamId: 'stream-1', sampleRate: 96000
    })).toThrow(RangeError)

    expect(validateVoiceStreamControlRequest({
      accountId: 'acc-1', op: 'finishVoiceTranscribeStream', streamId: 'stream-1'
    })).toEqual({ accountId: 'acc-1', op: 'finishVoiceTranscribeStream', streamId: 'stream-1' })

    const pcm = new Uint8Array([1, 2, 3, 4])
    expect(validateVoiceChunkPayload({ accountId: 'acc-1', streamId: 'stream-1', pcm })).toEqual({
      accountId: 'acc-1', streamId: 'stream-1', pcm
    })
    expect(() => validateVoiceChunkPayload({ accountId: 'acc-1', streamId: 'stream-1', pcm: new Uint8Array(0) })).toThrow(RangeError)
    expect(() => validateVoiceChunkPayload({
      accountId: 'acc-1', streamId: 'stream-1', pcm: new Uint8Array(MAX_VOICE_CHUNK_BYTES + 1)
    })).toThrow(RangeError)
    expect(() => validateVoiceChunkPayload({ accountId: 'acc-1', streamId: 'stream-1', pcm: [1, 2, 3] })).toThrow(TypeError)
  })

  it('estimateBase64Bytes matches reference validation and sizing across all edge cases', () => {
    const referenceEstimate = (raw: string): number => {
      let payload = raw
      if (payload.startsWith('data:')) {
        const commaIdx = payload.indexOf(',')
        if (commaIdx < 0) throw new TypeError('Invalid attachment data URL')
        payload = payload.slice(commaIdx + 1)
      }
      const clean = payload.replace(/\s+/g, '')
      if (clean.length === 0 || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(clean)) {
        throw new TypeError('Invalid attachment base64 payload')
      }
      const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
      return Math.floor((clean.length * 3) / 4) - padding
    }

    const validCases = [
      'QQ==',
      'QUI=',
      'QUJD',
      '_-+/',
      'A',
      'AB',
      'ABC',
      'ABCDE',
      'QUJD\nREVG\r\n  R0hJ\t==',
      'QUJD = =',
      'QUJD\u00a0==',
      'data:image/png;base64,iVBORw0KGgo=\n',
      'data:text/plain;base64,SGVs\nbG8h'
    ]
    for (const sample of validCases) {
      expect(estimateBase64Bytes(sample)).toBe(referenceEstimate(sample))
    }

    const invalidCases = [
      '',
      '   \n\t  ',
      '=',
      '==',
      ' = ',
      ' = = ',
      'data:text/plain;base64',
      'data:text/plain;base64,',
      'data:text/plain;base64,   ',
      'data:text/plain;base64,==',
      'QQ===',
      'QQ=A',
      'QQ= A',
      'QQ==A',
      'not!base64',
      '中==',
      'A\x00B=='
    ]
    for (const sample of invalidCases) {
      if (sample === '') {
        expect(() => estimateBase64Bytes(sample)).toThrow(RangeError)
      } else {
        expect(() => estimateBase64Bytes(sample)).toThrow(TypeError)
      }
    }
  })

  it('validates Round 2 session parity RPC requests and bounds', () => {
    expect(validateGetSidebarSessionsRequest({
      accountId: ' acc-1 ',
      op: 'getSidebarSessions',
      recentsProfile: ' work ',
      recentsLimit: 20,
      cronLimit: 10,
      messagingLimit: 15
    })).toEqual({
      accountId: 'acc-1',
      op: 'getSidebarSessions',
      recentsProfile: 'work',
      recentsLimit: 20,
      cronLimit: 10,
      messagingLimit: 15
    })
    expect(() => validateGetSidebarSessionsRequest({
      accountId: 'acc-1', op: 'getSidebarSessions', recentsProfile: '__proto__'
    })).toThrow(TypeError)
    expect(() => validateGetSidebarSessionsRequest({
      accountId: 'acc-1', op: 'getSidebarSessions', recentsLimit: 0
    })).toThrow(RangeError)
    expect(() => validateGetSidebarSessionsRequest({
      accountId: 'acc-1', op: 'getSidebarSessions', cronLimit: MAX_SESSION_PARITY_LIMIT + 1
    })).toThrow(RangeError)

    expect(validateGetSessionTimelineRequest({
      accountId: 'acc-1', op: 'getSessionTimeline', sessionId: ' sess-1 ', limit: 50, afterRowId: 0
    })).toEqual({
      accountId: 'acc-1', op: 'getSessionTimeline', sessionId: 'sess-1', limit: 50, afterRowId: 0
    })
    expect(() => validateGetSessionTimelineRequest({
      accountId: 'acc-1', op: 'getSessionTimeline', sessionId: 'bad\nid'
    })).toThrow(TypeError)
    expect(() => validateGetSessionTimelineRequest({
      accountId: 'acc-1', op: 'getSessionTimeline', sessionId: 'sess-1', afterRowId: -1
    })).toThrow(RangeError)

    expect(validateGetSessionMessagesAroundRequest({
      accountId: 'acc-1', op: 'getSessionMessagesAround', sessionId: 'sess-1', rowId: 12, limit: 40
    })).toEqual({
      accountId: 'acc-1', op: 'getSessionMessagesAround', sessionId: 'sess-1', rowId: 12, limit: 40
    })
    expect(validateGetSessionMessagesAroundRequest({
      accountId: 'acc-1', op: 'getSessionMessagesAround', sessionId: 'sess-1', rowId: 12, limit: 120
    })).toEqual({
      accountId: 'acc-1', op: 'getSessionMessagesAround', sessionId: 'sess-1', rowId: 12, limit: 120
    })
    expect(() => validateGetSessionMessagesAroundRequest({
      accountId: 'acc-1', op: 'getSessionMessagesAround', sessionId: 'sess-1', rowId: 12, limit: 121
    })).toThrow(RangeError)
    expect(() => validateGetSessionMessagesAroundRequest({
      accountId: 'acc-1', op: 'getSessionMessagesAround', sessionId: 'sess-1', rowId: 0
    })).toThrow(RangeError)
    expect(() => validateGetSessionMessagesAroundRequest({
      accountId: 'acc-1', op: 'getSessionMessagesAround', sessionId: 'sess-1', rowId: 1.5
    })).toThrow(TypeError)

    expect(validateGetSessionLatestDescendantRequest({
      accountId: 'acc-1', op: 'getSessionLatestDescendant', sessionId: ' sess-1 '
    })).toEqual({
      accountId: 'acc-1', op: 'getSessionLatestDescendant', sessionId: 'sess-1'
    })

    expect(validateBranchStoredSessionRequest({
      accountId: 'acc-1',
      op: 'branchStoredSession',
      parentSessionId: ' parent-1 ',
      idempotencyKey: ' key-1 ',
      throughMessageId: 7,
      title: ' Branch Title ',
      messages: [{ role: 'user', content: 'line 1\nline 2' }]
    })).toEqual({
      accountId: 'acc-1',
      op: 'branchStoredSession',
      parentSessionId: 'parent-1',
      idempotencyKey: 'key-1',
      throughMessageId: 7,
      title: 'Branch Title',
      messages: [{ role: 'user', content: 'line 1\nline 2' }]
    })
    expect(() => validateBranchStoredSessionRequest({
      accountId: 'acc-1', op: 'branchStoredSession', parentSessionId: 'p1', throughMessageId: 0
    })).toThrow(RangeError)
    expect(() => validateBranchStoredSessionRequest({
      accountId: 'acc-1', op: 'branchStoredSession', parentSessionId: 'p1', title: 'bad\ntitle'
    })).toThrow(TypeError)
    expect(() => validateBranchStoredSessionRequest({
      accountId: 'acc-1', op: 'branchStoredSession', parentSessionId: 'p1', title: 'x'.repeat(MAX_BRANCH_TITLE_LENGTH + 1)
    })).toThrow(RangeError)
    expect(() => validateBranchStoredSessionRequest({
      accountId: 'acc-1', op: 'branchStoredSession', parentSessionId: 'p1', messages: []
    })).toThrow(RangeError)
    expect(() => validateBranchStoredSessionRequest({
      accountId: 'acc-1',
      op: 'branchStoredSession',
      parentSessionId: 'p1',
      messages: Array.from({ length: MAX_BRANCH_MESSAGES + 1 }, () => ({ role: 'user', content: 'hi' }))
    })).toThrow(RangeError)
    expect(() => validateBranchStoredSessionRequest({
      accountId: 'acc-1', op: 'branchStoredSession', parentSessionId: 'p1', messages: [{ role: 'tool', content: 'hi' }]
    })).toThrow(TypeError)
    expect(() => validateBranchStoredSessionRequest({
      accountId: 'acc-1', op: 'branchStoredSession', parentSessionId: 'p1', messages: [{ role: 'user', content: 'bad\x00' }]
    })).toThrow(TypeError)
    const maxChunk = 'x'.repeat(MAX_BRANCH_MESSAGE_CONTENT_LENGTH)
    const oversizedCount = Math.floor(MAX_BRANCH_MESSAGES_TOTAL_CHARS / MAX_BRANCH_MESSAGE_CONTENT_LENGTH) + 1
    expect(() => validateBranchStoredSessionRequest({
      accountId: 'acc-1',
      op: 'branchStoredSession',
      parentSessionId: 'p1',
      messages: Array.from({ length: oversizedCount }, () => ({ role: 'user', content: maxChunk }))
    })).toThrow(RangeError)

    expect(validateCountEmptySessionsRequest({ accountId: ' acc-1 ', op: 'countEmptySessions' })).toEqual({
      accountId: 'acc-1', op: 'countEmptySessions'
    })
    expect(validateDeleteEmptySessionsRequest({ accountId: ' acc-1 ', op: 'deleteEmptySessions' })).toEqual({
      accountId: 'acc-1', op: 'deleteEmptySessions'
    })

    expect(validateBulkDeleteSessionsRequest({
      accountId: 'acc-1', op: 'bulkDeleteSessions', ids: [' s1 ', 's2']
    })).toEqual({
      accountId: 'acc-1', op: 'bulkDeleteSessions', ids: ['s1', 's2']
    })
    expect(() => validateBulkDeleteSessionsRequest({
      accountId: 'acc-1', op: 'bulkDeleteSessions', ids: []
    })).toThrow(RangeError)
    expect(() => validateBulkDeleteSessionsRequest({
      accountId: 'acc-1', op: 'bulkDeleteSessions', ids: Array.from({ length: MAX_BULK_DELETE_SESSIONS + 1 }, (_, i) => `s${i}`)
    })).toThrow(RangeError)
    expect(() => validateBulkDeleteSessionsRequest({
      accountId: 'acc-1', op: 'bulkDeleteSessions', ids: ['constructor']
    })).toThrow(TypeError)
  })

  it('validates Round 3 cron job cancel and blueprint RPC requests', () => {
    expect(validateCancelJobRequest({
      accountId: ' acc-1 ', op: 'cancelJob', jobId: ' job_123 '
    })).toEqual({
      accountId: 'acc-1', op: 'cancelJob', jobId: 'job_123'
    })
    expect(() => validateCancelJobRequest({ accountId: 'acc-1', op: 'cancelJob' })).toThrow(TypeError)
    expect(() => validateCancelJobRequest({ accountId: 'acc-1', op: 'cancelJob', jobId: 'job/../1' })).toThrow(TypeError)
    expect(() => validateCancelJobRequest({ accountId: 'acc-1', op: 'cancelJob', jobId: 'job/1' })).toThrow(TypeError)
    expect(() => validateCancelJobRequest({ accountId: ':bad', op: 'cancelJob', jobId: 'job-1' })).toThrow(TypeError)

    expect(validateListJobBlueprintsRequest({ accountId: ' acc-1 ', op: 'listJobBlueprints' })).toEqual({
      accountId: 'acc-1', op: 'listJobBlueprints'
    })

    expect(validateInstantiateJobBlueprintRequest({
      accountId: 'acc-1',
      op: 'instantiateJobBlueprint',
      blueprint: ' plugin-a:morning_brief ',
      values: { time: '08:30', weekdays: 'mon,fri', note: 'line1\nline2' }
    })).toEqual({
      accountId: 'acc-1',
      op: 'instantiateJobBlueprint',
      blueprint: 'plugin-a:morning_brief',
      values: { time: '08:30', weekdays: 'mon,fri', note: 'line1\nline2' }
    })

    expect(() => validateInstantiateJobBlueprintRequest({
      accountId: 'acc-1', op: 'instantiateJobBlueprint', blueprint: 'plugin:../escape', values: {}
    })).toThrow(TypeError)
    expect(() => validateInstantiateJobBlueprintRequest({
      accountId: 'acc-1', op: 'instantiateJobBlueprint', blueprint: 'plugin/brief', values: {}
    })).toThrow(TypeError)
    expect(() => validateInstantiateJobBlueprintRequest({
      accountId: 'acc-1', op: 'instantiateJobBlueprint', blueprint: ':brief', values: {}
    })).toThrow(TypeError)
    expect(() => validateInstantiateJobBlueprintRequest({
      accountId: 'acc-1', op: 'instantiateJobBlueprint', blueprint: 'brief'
    })).toThrow(TypeError)

    const protoValues = JSON.parse('{"__proto__":"pollute"}') as Record<string, unknown>
    expect(() => validateInstantiateJobBlueprintRequest({
      accountId: 'acc-1', op: 'instantiateJobBlueprint', blueprint: 'brief', values: protoValues
    })).toThrow(TypeError)
    expect(() => validateInstantiateJobBlueprintRequest({
      accountId: 'acc-1', op: 'instantiateJobBlueprint', blueprint: 'brief', values: { constructor: 'bad' }
    })).toThrow(TypeError)
    expect(() => validateInstantiateJobBlueprintRequest({
      accountId: 'acc-1', op: 'instantiateJobBlueprint', blueprint: 'brief', values: { prototype: 'bad' }
    })).toThrow(TypeError)

    const tooManyValues = Object.fromEntries(Array.from({ length: MAX_BLUEPRINT_VALUES + 1 }, (_, i) => [`k${i}`, 'v']))
    expect(() => validateInstantiateJobBlueprintRequest({
      accountId: 'acc-1', op: 'instantiateJobBlueprint', blueprint: 'brief', values: tooManyValues
    })).toThrow(RangeError)
    expect(() => validateInstantiateJobBlueprintRequest({
      accountId: 'acc-1',
      op: 'instantiateJobBlueprint',
      blueprint: 'brief',
      values: { k: 'a'.repeat(MAX_BLUEPRINT_VALUE_LENGTH + 1) }
    })).toThrow(RangeError)
    expect(() => validateInstantiateJobBlueprintRequest({
      accountId: 'acc-1', op: 'instantiateJobBlueprint', blueprint: 'brief', values: { k: 'bad\x00val' }
    })).toThrow(TypeError)
  })

  it('validates Round 3 Skills Hub RPC requests and rejects traversal/bounds violations', () => {
    expect(validateListSkillHubSourcesRequest({ accountId: 'acc-1', op: 'listSkillHubSources' })).toEqual({
      accountId: 'acc-1', op: 'listSkillHubSources'
    })
    expect(validateListOfficialSkillsRequest({ accountId: 'acc-1', op: 'listOfficialSkills' })).toEqual({
      accountId: 'acc-1', op: 'listOfficialSkills'
    })
    expect(validateUpdateSkillHubRequest({ accountId: 'acc-1', op: 'updateSkillHub' })).toEqual({
      accountId: 'acc-1', op: 'updateSkillHub'
    })
    expect(validateListSkillHubUpdatesRequest({ accountId: 'acc-1', op: 'listSkillHubUpdates' })).toEqual({
      accountId: 'acc-1', op: 'listSkillHubUpdates'
    })

    expect(validateSearchSkillHubRequest({
      accountId: 'acc-1', op: 'searchSkillHub', query: ' pdf reader ', source: ' github ', limit: 25
    })).toEqual({
      accountId: 'acc-1', op: 'searchSkillHub', query: 'pdf reader', source: 'github', limit: 25
    })
    expect(() => validateSearchSkillHubRequest({
      accountId: 'acc-1', op: 'searchSkillHub', query: '   '
    })).toThrow(TypeError)
    expect(() => validateSearchSkillHubRequest({
      accountId: 'acc-1', op: 'searchSkillHub', query: 'q'.repeat(MAX_SKILL_HUB_QUERY_LENGTH + 1)
    })).toThrow(RangeError)
    expect(() => validateSearchSkillHubRequest({
      accountId: 'acc-1', op: 'searchSkillHub', query: 'pdf', source: 'bad/src'
    })).toThrow(TypeError)
    expect(() => validateSearchSkillHubRequest({
      accountId: 'acc-1', op: 'searchSkillHub', query: 'pdf', limit: 0
    })).toThrow(RangeError)
    expect(() => validateSearchSkillHubRequest({
      accountId: 'acc-1', op: 'searchSkillHub', query: 'pdf', limit: MAX_SKILL_HUB_LIMIT + 1
    })).toThrow(RangeError)

    expect(validatePreviewSkillHubRequest({
      accountId: 'acc-1', op: 'previewSkillHub', identifier: ' anthropics/skills/pdf '
    })).toEqual({
      accountId: 'acc-1', op: 'previewSkillHub', identifier: 'anthropics/skills/pdf'
    })
    expect(validateScanSkillHubRequest({
      accountId: 'acc-1', op: 'scanSkillHub', identifier: 'anthropics/skills/pdf'
    })).toEqual({
      accountId: 'acc-1', op: 'scanSkillHub', identifier: 'anthropics/skills/pdf'
    })
    expect(validateInstallSkillHubRequest({
      accountId: 'acc-1', op: 'installSkillHub', identifier: 'anthropics/skills/pdf'
    })).toEqual({
      accountId: 'acc-1', op: 'installSkillHub', identifier: 'anthropics/skills/pdf'
    })
    expect(validateUninstallSkillHubRequest({
      accountId: 'acc-1', op: 'uninstallSkillHub', name: ' pdf-helper '
    })).toEqual({
      accountId: 'acc-1', op: 'uninstallSkillHub', name: 'pdf-helper'
    })

    expect(() => validatePreviewSkillHubRequest({
      accountId: 'acc-1', op: 'previewSkillHub', identifier: '../secret'
    })).toThrow(TypeError)
    expect(() => validateScanSkillHubRequest({
      accountId: 'acc-1', op: 'scanSkillHub', identifier: 'owner/repo\x00/skill'
    })).toThrow(TypeError)
    expect(() => validateInstallSkillHubRequest({
      accountId: 'acc-1', op: 'installSkillHub', identifier: 'a'.repeat(MAX_SKILL_HUB_IDENTIFIER_LENGTH + 1)
    })).toThrow(RangeError)
    expect(() => validateUninstallSkillHubRequest({
      accountId: 'acc-1', op: 'uninstallSkillHub', name: '..'
    })).toThrow(TypeError)
    expect(() => validateUninstallSkillHubRequest({
      accountId: 'acc-1', op: 'uninstallSkillHub'
    })).toThrow(TypeError)
  })

  it('validates Round 3 gateway action status, provider credential validation, and pool deletion', () => {
    expect(validateGetGatewayActionStatusRequest({
      accountId: 'acc-1', op: 'getGatewayActionStatus', name: ' gateway_restart.1 ', lines: 100
    })).toEqual({
      accountId: 'acc-1', op: 'getGatewayActionStatus', name: 'gateway_restart.1', lines: 100
    })
    expect(() => validateGetGatewayActionStatusRequest({
      accountId: 'acc-1', op: 'getGatewayActionStatus', name: '../restart'
    })).toThrow(TypeError)
    expect(() => validateGetGatewayActionStatusRequest({
      accountId: 'acc-1', op: 'getGatewayActionStatus', name: 'a/b'
    })).toThrow(TypeError)
    expect(() => validateGetGatewayActionStatusRequest({
      accountId: 'acc-1', op: 'getGatewayActionStatus', name: 'restart', lines: 0
    })).toThrow(RangeError)
    expect(() => validateGetGatewayActionStatusRequest({
      accountId: 'acc-1', op: 'getGatewayActionStatus', name: 'restart', lines: MAX_GATEWAY_ACTION_LINES + 1
    })).toThrow(RangeError)

    expect(validateValidateProviderCredentialRequest({
      accountId: 'acc-1',
      op: 'validateProviderCredential',
      key: ' OPENAI_BASE_URL ',
      value: ' https://api.example.com/v1 ',
      apiKey: ' sk-test-123 '
    })).toEqual({
      accountId: 'acc-1',
      op: 'validateProviderCredential',
      key: 'OPENAI_BASE_URL',
      value: 'https://api.example.com/v1',
      apiKey: 'sk-test-123'
    })
    expect(() => validateValidateProviderCredentialRequest({
      accountId: 'acc-1', op: 'validateProviderCredential', key: 'bad_lower', value: 'secret'
    })).toThrow(TypeError)

    const secretWithCtrl = 'sk-secret-value-\x07-leaked'
    let capturedValueError = ''
    try {
      validateValidateProviderCredentialRequest({
        accountId: 'acc-1', op: 'validateProviderCredential', key: 'OPENAI_API_KEY', value: secretWithCtrl
      })
    } catch (err) {
      capturedValueError = err instanceof Error ? err.message : String(err)
    }
    expect(capturedValueError).toBe('Invalid credential value')
    expect(capturedValueError).not.toContain('sk-secret-value')

    const apiKeyTooLong = `sk-secret-${'x'.repeat(MAX_PROVIDER_CREDENTIAL_VALUE_LENGTH)}`
    let capturedApiKeyError = ''
    try {
      validateValidateProviderCredentialRequest({
        accountId: 'acc-1',
        op: 'validateProviderCredential',
        key: 'OPENAI_BASE_URL',
        value: 'https://api.example.com/v1',
        apiKey: apiKeyTooLong
      })
    } catch (err) {
      capturedApiKeyError = err instanceof Error ? err.message : String(err)
    }
    expect(capturedApiKeyError).toContain('exceeds maximum length')
    expect(capturedApiKeyError).not.toContain('sk-secret')

    expect(validateDeletePoolCredentialRequest({
      accountId: 'acc-1', op: 'deletePoolCredential', provider: ' OpenAI_Codex:main ', index: 1
    })).toEqual({
      accountId: 'acc-1', op: 'deletePoolCredential', provider: 'OpenAI_Codex:main', index: 1
    })
    expect(() => validateDeletePoolCredentialRequest({
      accountId: 'acc-1', op: 'deletePoolCredential', provider: 'openai', index: 0
    })).toThrow(RangeError)
    expect(() => validateDeletePoolCredentialRequest({
      accountId: 'acc-1', op: 'deletePoolCredential', provider: 'openai', index: -1
    })).toThrow(RangeError)
    expect(() => validateDeletePoolCredentialRequest({
      accountId: 'acc-1', op: 'deletePoolCredential', provider: 'openai', index: MAX_POOL_CREDENTIAL_INDEX + 1
    })).toThrow(RangeError)
    expect(() => validateDeletePoolCredentialRequest({
      accountId: 'acc-1', op: 'deletePoolCredential', provider: 'openai', index: 1.5
    })).toThrow(TypeError)
    expect(() => validateDeletePoolCredentialRequest({
      accountId: 'acc-1', op: 'deletePoolCredential', provider: 'open..ai', index: 1
    })).toThrow(TypeError)
  })

  it('validates Round 3 Provider OAuth and MCP OAuth RPC requests', () => {
    expect(validateListProviderOAuthRequest({ accountId: 'acc-1', op: 'listProviderOAuth' })).toEqual({
      accountId: 'acc-1', op: 'listProviderOAuth'
    })
    expect(validateStartProviderOAuthRequest({
      accountId: 'acc-1', op: 'startProviderOAuth', providerId: ' openai-codex '
    })).toEqual({
      accountId: 'acc-1', op: 'startProviderOAuth', providerId: 'openai-codex'
    })
    expect(() => validateStartProviderOAuthRequest({
      accountId: 'acc-1', op: 'startProviderOAuth', providerId: '../evil'
    })).toThrow(TypeError)
    expect(() => validateStartProviderOAuthRequest({
      accountId: 'acc-1', op: 'startProviderOAuth', providerId: 'a/b'
    })).toThrow(TypeError)

    expect(validatePollProviderOAuthRequest({
      accountId: 'acc-1', op: 'pollProviderOAuth', providerId: 'nous', sessionId: ' sess-1 ', waitSeconds: 1.5
    })).toEqual({
      accountId: 'acc-1', op: 'pollProviderOAuth', providerId: 'nous', sessionId: 'sess-1', waitSeconds: 1.5
    })
    expect(() => validatePollProviderOAuthRequest({
      accountId: 'acc-1', op: 'pollProviderOAuth', providerId: 'nous', sessionId: 'sess-1', waitSeconds: -0.1
    })).toThrow(RangeError)
    expect(() => validatePollProviderOAuthRequest({
      accountId: 'acc-1', op: 'pollProviderOAuth', providerId: 'nous', sessionId: 'sess-1', waitSeconds: MAX_OAUTH_WAIT_SECONDS + 1
    })).toThrow(RangeError)
    expect(() => validatePollProviderOAuthRequest({
      accountId: 'acc-1', op: 'pollProviderOAuth', providerId: 'nous', sessionId: 'sess-1', waitSeconds: Number.NaN
    })).toThrow(TypeError)

    expect(validateSubmitProviderOAuthRequest({
      accountId: 'acc-1', op: 'submitProviderOAuth', providerId: 'openai-codex', sessionId: 'sess-1', code: ' auth_code_123 '
    })).toEqual({
      accountId: 'acc-1', op: 'submitProviderOAuth', providerId: 'openai-codex', sessionId: 'sess-1', code: 'auth_code_123'
    })
    let capturedOAuthError = ''
    try {
      validateSubmitProviderOAuthRequest({
        accountId: 'acc-1',
        op: 'submitProviderOAuth',
        providerId: 'openai-codex',
        sessionId: 'sess-1',
        code: 'oauth-secret-code\ninjected'
      })
    } catch (err) {
      capturedOAuthError = err instanceof Error ? err.message : String(err)
    }
    expect(capturedOAuthError).toBe('Invalid OAuth code')
    expect(capturedOAuthError).not.toContain('oauth-secret-code')
    expect(() => validateSubmitProviderOAuthRequest({
      accountId: 'acc-1',
      op: 'submitProviderOAuth',
      providerId: 'openai-codex',
      sessionId: 'sess-1',
      code: 'c'.repeat(MAX_OAUTH_CODE_LENGTH + 1)
    })).toThrow(RangeError)

    expect(validateCancelProviderOAuthSessionRequest({
      accountId: 'acc-1', op: 'cancelProviderOAuthSession', sessionId: ' sess-1 '
    })).toEqual({
      accountId: 'acc-1', op: 'cancelProviderOAuthSession', sessionId: 'sess-1'
    })

    expect(validateDisconnectProviderOAuthRequest({
      accountId: 'acc-1', op: 'disconnectProviderOAuth', providerId: 'nous', mode: 'sign_out', sub: ' sub-1 '
    })).toEqual({
      accountId: 'acc-1', op: 'disconnectProviderOAuth', providerId: 'nous', mode: 'sign_out', sub: 'sub-1'
    })
    expect(() => validateDisconnectProviderOAuthRequest({
      accountId: 'acc-1', op: 'disconnectProviderOAuth', providerId: 'nous', mode: 'revoke_all'
    })).toThrow(TypeError)

    expect(validatePollNousOAuthHandoffRequest({
      accountId: 'acc-1', op: 'pollNousOAuthHandoff', since: ' 2026-01-01T00:00:00Z ', waitSeconds: 0
    })).toEqual({
      accountId: 'acc-1', op: 'pollNousOAuthHandoff', since: '2026-01-01T00:00:00Z', waitSeconds: 0
    })

    expect(validateStartMcpOAuthRequest({
      accountId: 'acc-1', op: 'startMcpOAuth', name: ' linear '
    })).toEqual({
      accountId: 'acc-1', op: 'startMcpOAuth', name: 'linear'
    })
    expect(validatePollMcpOAuthRequest({
      accountId: 'acc-1', op: 'pollMcpOAuth', name: 'linear', sessionId: 'mcp-sess-1'
    })).toEqual({
      accountId: 'acc-1', op: 'pollMcpOAuth', name: 'linear', sessionId: 'mcp-sess-1'
    })
    expect(validateCancelMcpOAuthRequest({
      accountId: 'acc-1', op: 'cancelMcpOAuth', name: 'linear', sessionId: 'mcp-sess-1'
    })).toEqual({
      accountId: 'acc-1', op: 'cancelMcpOAuth', name: 'linear', sessionId: 'mcp-sess-1'
    })
    expect(() => validateStartMcpOAuthRequest({
      accountId: 'acc-1', op: 'startMcpOAuth', name: 'bad/mcp'
    })).toThrow(TypeError)
    expect(() => validatePollMcpOAuthRequest({
      accountId: 'acc-1', op: 'pollMcpOAuth', name: 'linear', sessionId: '../sess'
    })).toThrow(TypeError)
  })

  it('validates Round 4 system ops, backups, and backend updates', () => {
    expect(validateGetSystemStatsRequest({ accountId: ' acc-1 ', op: 'getSystemStats' })).toEqual({
      accountId: 'acc-1', op: 'getSystemStats'
    })
    expect(validateRunDoctorRequest({ accountId: 'acc-1', op: 'runDoctor' })).toEqual({
      accountId: 'acc-1', op: 'runDoctor'
    })
    expect(validateRunSecurityAuditRequest({ accountId: 'acc-1', op: 'runSecurityAudit' })).toEqual({
      accountId: 'acc-1', op: 'runSecurityAudit'
    })
    expect(validateRunBackupRequest({ accountId: 'acc-1', op: 'runBackup' })).toEqual({
      accountId: 'acc-1', op: 'runBackup'
    })
    expect(validateRestartGatewayRequest({ accountId: 'acc-1', op: 'restartGateway' })).toEqual({
      accountId: 'acc-1', op: 'restartGateway'
    })
    expect(() => validateGetSystemStatsRequest({ accountId: ':bad', op: 'getSystemStats' })).toThrow(TypeError)
    expect(() => validateRunDoctorRequest({ accountId: 'acc-1', op: 'runBackup' })).toThrow(TypeError)

    expect(validateDownloadBackupRequest({
      accountId: 'acc-1', op: 'downloadBackup', archive: ' backups/hermes-2026.ZIP '
    })).toEqual({
      accountId: 'acc-1', op: 'downloadBackup', archive: 'backups/hermes-2026.ZIP'
    })
    expect(() => validateDownloadBackupRequest({
      accountId: 'acc-1', op: 'downloadBackup', archive: '../secret.zip'
    })).toThrow(TypeError)
    expect(() => validateDownloadBackupRequest({
      accountId: 'acc-1', op: 'downloadBackup', archive: 'backups\\..\\secret.zip'
    })).toThrow(TypeError)
    expect(() => validateDownloadBackupRequest({
      accountId: 'acc-1', op: 'downloadBackup', archive: 'backups/hermes.tar.gz'
    })).toThrow(TypeError)
    expect(() => validateDownloadBackupRequest({
      accountId: 'acc-1', op: 'downloadBackup', archive: 'bad\x00.zip'
    })).toThrow(TypeError)
    expect(() => validateDownloadBackupRequest({
      accountId: 'acc-1', op: 'downloadBackup', archive: `${'a'.repeat(MAX_ARCHIVE_PATH_LENGTH)}.zip`
    })).toThrow(RangeError)

    expect(validateCheckHermesUpdateRequest({
      accountId: 'acc-1', op: 'checkHermesUpdate', force: true
    })).toEqual({
      accountId: 'acc-1', op: 'checkHermesUpdate', force: true
    })
    expect(validateCheckHermesUpdateRequest({
      accountId: 'acc-1', op: 'checkHermesUpdate'
    })).toEqual({
      accountId: 'acc-1', op: 'checkHermesUpdate'
    })
    expect(() => validateCheckHermesUpdateRequest({
      accountId: 'acc-1', op: 'checkHermesUpdate', force: 'yes'
    })).toThrow(TypeError)
  })

  it('validates Round 4 webhook RPC requests and rejects invalid names, signatures, and bounds', () => {
    expect(validateListWebhooksRequest({ accountId: 'acc-1', op: 'listWebhooks' })).toEqual({
      accountId: 'acc-1', op: 'listWebhooks'
    })
    expect(validateEnableWebhooksRequest({ accountId: 'acc-1', op: 'enableWebhooks' })).toEqual({
      accountId: 'acc-1', op: 'enableWebhooks'
    })

    expect(validateCreateWebhookRequest({
      accountId: 'acc-1',
      op: 'createWebhook',
      webhook: {
        name: ' GitHub_Deploy-1 ',
        description: 'Deploy trigger\nfrom CI',
        events: [' push ', 'release.published'],
        prompt: 'Summarize\ndeployment',
        script: 'echo ok\n',
        skills: [' deploy-helper '],
        deliver: 'telegram',
        deliverOnly: true,
        deliverChatId: '123456',
        secret: 'whsec_test_123',
        signature: 'github'
      }
    })).toEqual({
      accountId: 'acc-1',
      op: 'createWebhook',
      webhook: {
        name: 'GitHub_Deploy-1',
        description: 'Deploy trigger\nfrom CI',
        events: ['push', 'release.published'],
        prompt: 'Summarize\ndeployment',
        script: 'echo ok\n',
        skills: ['deploy-helper'],
        deliver: 'telegram',
        deliverOnly: true,
        deliverChatId: '123456',
        secret: 'whsec_test_123',
        signature: 'github'
      }
    })

    expect(() => validateCreateWebhookRequest({
      accountId: 'acc-1', op: 'createWebhook', webhook: null
    })).toThrow(TypeError)
    expect(() => validateCreateWebhookRequest({
      accountId: 'acc-1', op: 'createWebhook', webhook: { name: '../evil' }
    })).toThrow(TypeError)
    expect(() => validateCreateWebhookRequest({
      accountId: 'acc-1', op: 'createWebhook', webhook: { name: 'constructor' }
    })).toThrow(TypeError)
    expect(() => validateCreateWebhookRequest({
      accountId: 'acc-1', op: 'createWebhook', webhook: { name: 'hook.with.dots' }
    })).toThrow(TypeError)
    expect(() => validateCreateWebhookRequest({
      accountId: 'acc-1', op: 'createWebhook', webhook: { name: 'hook-1', signature: 'slack' }
    })).toThrow(TypeError)
    expect(() => validateCreateWebhookRequest({
      accountId: 'acc-1',
      op: 'createWebhook',
      webhook: { name: 'hook-1', events: Array.from({ length: MAX_WEBHOOK_ARRAY_ITEMS + 1 }, (_, i) => `ev-${i}`) }
    })).toThrow(RangeError)
    expect(() => validateCreateWebhookRequest({
      accountId: 'acc-1',
      op: 'createWebhook',
      webhook: { name: 'hook-1', skills: ['x'.repeat(MAX_WEBHOOK_ITEM_LENGTH + 1)] }
    })).toThrow(RangeError)
    expect(() => validateCreateWebhookRequest({
      accountId: 'acc-1',
      op: 'createWebhook',
      webhook: { name: 'hook-1', skills: ['../escape'] }
    })).toThrow(TypeError)
    expect(() => validateCreateWebhookRequest({
      accountId: 'acc-1',
      op: 'createWebhook',
      webhook: { name: 'hook-1', prompt: 'p'.repeat(MAX_WEBHOOK_TEXT_LENGTH + 1) }
    })).toThrow(RangeError)

    let capturedSecretError = ''
    try {
      validateCreateWebhookRequest({
        accountId: 'acc-1',
        op: 'createWebhook',
        webhook: { name: 'hook-1', secret: `whsec-leaked-${'s'.repeat(MAX_WEBHOOK_SECRET_LENGTH)}` }
      })
    } catch (err) {
      capturedSecretError = err instanceof Error ? err.message : String(err)
    }
    expect(capturedSecretError).toContain('exceeds maximum length')
    expect(capturedSecretError).not.toContain('whsec-leaked')

    expect(validateToggleWebhookEnabledRequest({
      accountId: 'acc-1', op: 'toggleWebhookEnabled', name: 'hook-1', enabled: false
    })).toEqual({
      accountId: 'acc-1', op: 'toggleWebhookEnabled', name: 'hook-1', enabled: false
    })
    expect(() => validateToggleWebhookEnabledRequest({
      accountId: 'acc-1', op: 'toggleWebhookEnabled', name: 'hook-1', enabled: 'true'
    })).toThrow(TypeError)

    expect(validateDeleteWebhookRequest({
      accountId: 'acc-1', op: 'deleteWebhook', name: 'hook-1'
    })).toEqual({
      accountId: 'acc-1', op: 'deleteWebhook', name: 'hook-1'
    })
    expect(() => validateDeleteWebhookRequest({
      accountId: 'acc-1', op: 'deleteWebhook', name: 'bad\x00name'
    })).toThrow(TypeError)
  })

  it('validates Round 4 profile model, auto-describe, export, and import requests', () => {
    expect(validateUpdateProfileModelRequest({
      accountId: 'acc-1',
      op: 'updateProfileModel',
      profile: ' work_1 ',
      provider: ' openai-codex ',
      model: ' gpt-5.4 '
    })).toEqual({
      accountId: 'acc-1',
      op: 'updateProfileModel',
      profile: 'work_1',
      provider: 'openai-codex',
      model: 'gpt-5.4'
    })
    expect(() => validateUpdateProfileModelRequest({
      accountId: 'acc-1', op: 'updateProfileModel', profile: '../bad', provider: 'openai', model: 'gpt-5'
    })).toThrow(TypeError)
    expect(() => validateUpdateProfileModelRequest({
      accountId: 'acc-1', op: 'updateProfileModel', provider: 'constructor', model: 'gpt-5'
    })).toThrow(TypeError)
    expect(() => validateUpdateProfileModelRequest({
      accountId: 'acc-1',
      op: 'updateProfileModel',
      provider: 'openai',
      model: 'm'.repeat(MAX_PROFILE_MODEL_FIELD_LENGTH + 1)
    })).toThrow(RangeError)
    expect(() => validateUpdateProfileModelRequest({
      accountId: 'acc-1', op: 'updateProfileModel', provider: 'openai\x00', model: 'gpt-5'
    })).toThrow(TypeError)

    expect(validateDescribeProfileAutoRequest({
      accountId: 'acc-1', op: 'describeProfileAuto', profile: 'default', overwrite: true
    })).toEqual({
      accountId: 'acc-1', op: 'describeProfileAuto', profile: 'default', overwrite: true
    })
    expect(() => validateDescribeProfileAutoRequest({
      accountId: 'acc-1', op: 'describeProfileAuto', overwrite: 1
    })).toThrow(TypeError)

    expect(validateExportProfileRequest({
      accountId: 'acc-1', op: 'exportProfile', profile: 'research', output: 'exports/research.tar.gz'
    })).toEqual({
      accountId: 'acc-1', op: 'exportProfile', profile: 'research', output: 'exports/research.tar.gz'
    })
    expect(() => validateExportProfileRequest({
      accountId: 'acc-1', op: 'exportProfile', output: '../escape.tar.gz'
    })).toThrow(TypeError)

    expect(validateImportProfileRequest({
      accountId: 'acc-1', op: 'importProfile', archive: 'exports/research.tar.gz', name: 'research-copy'
    })).toEqual({
      accountId: 'acc-1', op: 'importProfile', archive: 'exports/research.tar.gz', name: 'research-copy'
    })
    expect(() => validateImportProfileRequest({
      accountId: 'acc-1', op: 'importProfile', archive: 'a/../b.tar.gz'
    })).toThrow(TypeError)
    expect(() => validateImportProfileRequest({
      accountId: 'acc-1', op: 'importProfile', archive: 'exports/research.tar.gz', name: 'prototype'
    })).toThrow(TypeError)
  })

  it('validates Round 4 MoA config requests including preset keys, temperatures, timeouts, and fanout', () => {
    expect(validateGetMoaConfigRequest({ accountId: 'acc-1', op: 'getMoaConfig' })).toEqual({
      accountId: 'acc-1', op: 'getMoaConfig'
    })

    const validMoaPreset = {
      referenceModels: [
        { provider: 'openai', model: 'gpt-5', reasoningEffort: 'medium' },
        { provider: 'anthropic', model: 'claude-sonnet-4-5', enabled: false }
      ],
      aggregator: { provider: 'openai', model: 'gpt-5' },
      referenceTemperature: 0.7,
      aggregatorTemperature: 0.2,
      referenceTimeout: 120,
      degradedReferencePolicy: 'loud' as const,
      fanout: 'every_n:3',
      enabled: true
    }

    expect(validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: {
        defaultPreset: ' coding ',
        activePreset: ' coding ',
        presets: { ' coding ': validMoaPreset },
        referenceTimeout: null,
        fanout: 'per_iteration',
        degradedReferencePolicy: 'silent',
        enabled: true
      }
    })).toEqual({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: {
        defaultPreset: 'coding',
        activePreset: 'coding',
        presets: { coding: validMoaPreset },
        referenceTimeout: null,
        fanout: 'per_iteration',
        degradedReferencePolicy: 'silent',
        enabled: true
      }
    })

    const protoPreset = JSON.parse('{"__proto__":{}}') as Record<string, unknown>
    protoPreset['__proto__'] = validMoaPreset
    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: { defaultPreset: 'coding', activePreset: 'coding', presets: protoPreset }
    })).toThrow(TypeError)
    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: { defaultPreset: 'coding', activePreset: 'coding', presets: { constructor: validMoaPreset } }
    })).toThrow(TypeError)
    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: { defaultPreset: 'coding', activePreset: 'coding', presets: { prototype: validMoaPreset } }
    })).toThrow(TypeError)
    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: { defaultPreset: 'coding', activePreset: 'coding', presets: {} }
    })).toThrow(RangeError)

    const tooManyPresets = Object.fromEntries(
      Array.from({ length: MAX_MOA_PRESETS + 1 }, (_, i) => [`preset-${i}`, validMoaPreset])
    )
    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: { defaultPreset: 'coding', activePreset: 'coding', presets: tooManyPresets }
    })).toThrow(RangeError)

    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: {
        defaultPreset: 'coding',
        activePreset: 'coding',
        presets: { ['p'.repeat(MAX_MOA_PRESET_NAME_LENGTH + 1)]: validMoaPreset }
      }
    })).toThrow(RangeError)

    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: { defaultPreset: 'coding', activePreset: 'coding', presets: { coding: validMoaPreset }, referenceTemperature: -0.1 }
    })).toThrow(RangeError)
    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: { defaultPreset: 'coding', activePreset: 'coding', presets: { coding: validMoaPreset }, aggregatorTemperature: 2.1 }
    })).toThrow(RangeError)
    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: { defaultPreset: 'coding', activePreset: 'coding', presets: { coding: validMoaPreset }, referenceTemperature: Number.NaN }
    })).toThrow(TypeError)
    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: { defaultPreset: 'coding', activePreset: 'coding', presets: { coding: validMoaPreset }, referenceTimeout: 0 }
    })).toThrow(RangeError)
    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: { defaultPreset: 'coding', activePreset: 'coding', presets: { coding: validMoaPreset }, referenceTimeout: 601 }
    })).toThrow(RangeError)
    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: { defaultPreset: 'coding', activePreset: 'coding', presets: { coding: validMoaPreset }, degradedReferencePolicy: 'drop' }
    })).toThrow(TypeError)
    for (const badFanout of ['every_n:0', 'every_n:01', 'every_n:1000', 'every_n:-2', 'always']) {
      expect(() => validateSaveMoaConfigRequest({
        accountId: 'acc-1',
        op: 'saveMoaConfig',
        config: { defaultPreset: 'coding', activePreset: 'coding', presets: { coding: validMoaPreset }, fanout: badFanout }
      })).toThrow(TypeError)
    }
    expect(() => validateSaveMoaConfigRequest({
      accountId: 'acc-1',
      op: 'saveMoaConfig',
      config: {
        defaultPreset: 'coding',
        activePreset: 'coding',
        presets: {
          coding: {
            ...validMoaPreset,
            referenceModels: Array.from({ length: MAX_MOA_REFERENCE_MODELS + 1 }, () => ({ model: 'm' }))
          }
        }
      }
    })).toThrow(RangeError)
  })

  it('validates Round 4 memory provider config and setup requests', () => {
    expect(validateGetMemoryProviderConfigRequest({
      accountId: 'acc-1', op: 'getMemoryProviderConfig', provider: ' mem0 ', surface: 'declared'
    })).toEqual({
      accountId: 'acc-1', op: 'getMemoryProviderConfig', provider: 'mem0', surface: 'declared'
    })
    expect(() => validateGetMemoryProviderConfigRequest({
      accountId: 'acc-1', op: 'getMemoryProviderConfig', provider: '../evil'
    })).toThrow(TypeError)
    expect(() => validateGetMemoryProviderConfigRequest({
      accountId: 'acc-1', op: 'getMemoryProviderConfig', provider: 'mem0', surface: 'internal'
    })).toThrow(TypeError)

    expect(validateSaveMemoryProviderConfigRequest({
      accountId: 'acc-1',
      op: 'saveMemoryProviderConfig',
      provider: 'zep-cloud',
      values: { ' api_key ': 'secret-val', json_cfg: '{"k":1}\n' },
      surface: 'raw'
    })).toEqual({
      accountId: 'acc-1',
      op: 'saveMemoryProviderConfig',
      provider: 'zep-cloud',
      values: { api_key: 'secret-val', json_cfg: '{"k":1}\n' },
      surface: 'raw'
    })

    const protoMemValues = JSON.parse('{"__proto__":"bad"}') as Record<string, unknown>
    expect(() => validateSaveMemoryProviderConfigRequest({
      accountId: 'acc-1', op: 'saveMemoryProviderConfig', provider: 'mem0', values: protoMemValues
    })).toThrow(TypeError)
    expect(() => validateSaveMemoryProviderConfigRequest({
      accountId: 'acc-1', op: 'saveMemoryProviderConfig', provider: 'mem0', values: { constructor: 'bad' }
    })).toThrow(TypeError)
    expect(() => validateSaveMemoryProviderConfigRequest({
      accountId: 'acc-1', op: 'saveMemoryProviderConfig', provider: 'mem0', values: { prototype: 'bad' }
    })).toThrow(TypeError)

    const tooManyMemValues = Object.fromEntries(
      Array.from({ length: MAX_MEMORY_PROVIDER_VALUES + 1 }, (_, i) => [`k_${i}`, 'v'])
    )
    expect(() => validateSaveMemoryProviderConfigRequest({
      accountId: 'acc-1', op: 'saveMemoryProviderConfig', provider: 'mem0', values: tooManyMemValues
    })).toThrow(RangeError)
    expect(() => validateSaveMemoryProviderConfigRequest({
      accountId: 'acc-1',
      op: 'saveMemoryProviderConfig',
      provider: 'mem0',
      values: { k: 'v'.repeat(MAX_MEMORY_PROVIDER_VALUE_LENGTH + 1) }
    })).toThrow(RangeError)
    expect(() => validateSaveMemoryProviderConfigRequest({
      accountId: 'acc-1', op: 'saveMemoryProviderConfig', provider: 'mem0', values: { k: 'bad\x00val' }
    })).toThrow(TypeError)
    expect(validateSaveMemoryProviderConfigRequest({
      accountId: 'acc-1',
      op: 'saveMemoryProviderConfig',
      provider: 'mem0',
      values: { count: 123, enabled: true, cleared: null, meta: { tag: 'v1' } }
    })).toEqual({
      accountId: 'acc-1',
      op: 'saveMemoryProviderConfig',
      provider: 'mem0',
      values: { count: 123, enabled: true, cleared: null, meta: { tag: 'v1' } }
    })
    expect(() => validateSaveMemoryProviderConfigRequest({
      accountId: 'acc-1', op: 'saveMemoryProviderConfig', provider: 'mem0', values: { k: Number.NaN }
    })).toThrow(TypeError)
    expect(() => validateSaveMemoryProviderConfigRequest({
      accountId: 'acc-1', op: 'saveMemoryProviderConfig', provider: 'mem0', values: { nested: { constructor: 'bad' } }
    })).toThrow(TypeError)

    expect(validateSetupMemoryProviderRequest({
      accountId: 'acc-1', op: 'setupMemoryProvider', provider: 'mem0'
    })).toEqual({
      accountId: 'acc-1', op: 'setupMemoryProvider', provider: 'mem0'
    })
    expect(validateSetupMemoryProviderRequest({
      accountId: 'acc-1', op: 'setupMemoryProvider', provider: 'mem0', values: { endpoint: 'http://localhost:8000' }
    })).toEqual({
      accountId: 'acc-1', op: 'setupMemoryProvider', provider: 'mem0', values: { endpoint: 'http://localhost:8000' }
    })
    expect(() => validateSetupMemoryProviderRequest({
      accountId: 'acc-1', op: 'setupMemoryProvider', provider: 'mem0', values: 'not-an-object'
    })).toThrow(TypeError)
  })
})

describe('hermesChatVisibility bot relay helpers', () => {
  it('parses both bot relay prefix formats and preserves legacy @hermes filtering', () => {
    expect(isHermesLegacySystemPrompt('Message from 🤖 Example (@hermes): internal Bot relay')).toBe(true)
    expect(isHermesLegacySystemPrompt('Message from 🤖 Alice (@alice@vps-1): hello')).toBe(false)

    expect(parseHermesBotRelayPrefix('message from 🤖 助手A (@assistant-a@vps-1): 请看这个\n第二行')).toEqual({
      author: { name: '助手A', handle: 'assistant-a', connection: 'vps-1', isBot: true },
      body: '请看这个\n第二行'
    })
    expect(parseHermesBotRelayPrefix('Message from 🤖 Alice (@alice): hi')).toEqual({
      author: { name: 'Alice', handle: 'alice', isBot: true },
      body: 'hi'
    })
    expect(parseHermesBotRelayPrefix("[message from agent 'Kai']: Ready")).toEqual({
      author: { name: 'Kai', isBot: true },
      body: 'Ready'
    })
    expect(parseHermesBotRelayPrefix("Message from agent 'Juno'\nDone")).toEqual({
      author: { name: 'Juno', isBot: true },
      body: 'Done'
    })
    expect(parseHermesBotRelayPrefix('Plain user message')).toBeUndefined()
  })

  it('formats previews cleanly, strips control chars, and handles long non-matching lines quickly', () => {
    expect(formatHermesBotRelayPreview('Message from 🤖 Alice (@alice):  hello\x00 world  ')).toEqual({
      botAuthor: { name: 'Alice', handle: 'alice', isBot: true },
      text: 'hello world'
    })
    expect(formatHermesBotRelayPreview('  normal\x07 text  ')).toEqual({
      text: 'normal text'
    })
    const longWithoutColon = `Message from 🤖 ${' '.repeat(50_000)}no-colon`
    expect(parseHermesBotRelayPrefix(longWithoutColon)).toBeUndefined()
  })

  it('provides shared sameBotAuthor, parseHermesStoredRowId, and unified relay summary/preview helpers', () => {
    const a = { id: 'bot-1', name: 'Alice', handle: 'alice', connection: 'vps-1', isBot: true as const }
    expect(sameBotAuthor(undefined, undefined)).toBe(true)
    expect(sameBotAuthor(a, { ...a })).toBe(true)
    expect(sameBotAuthor(a, undefined)).toBe(false)
    expect(sameBotAuthor(a, { ...a, handle: 'bob' })).toBe(false)

    expect(parseHermesStoredRowId('hermes_42')).toBe(42)
    expect(parseHermesStoredRowId('hermes_1')).toBe(1)
    expect(parseHermesStoredRowId('hermes_0')).toBeUndefined()
    expect(parseHermesStoredRowId('hermes_-3')).toBeUndefined()
    expect(parseHermesStoredRowId('hermes_tool_1')).toBeUndefined()
    expect(parseHermesStoredRowId('hermes_abc')).toBeUndefined()
    expect(parseHermesStoredRowId('msg_42')).toBeUndefined()
    expect(parseHermesStoredRowId(undefined)).toBeUndefined()

    expect(formatHermesBotRelaySummary('Message from 🤖 Alice (@alice): hello')).toEqual({
      botAuthor: { name: 'Alice', handle: 'alice', isBot: true },
      text: 'hello',
      labeledText: 'Alice: hello'
    })
    expect(formatHermesBotRelaySummary('  ', { name: 'Kai', isBot: true })).toEqual({
      botAuthor: { name: 'Kai', isBot: true },
      text: '',
      labeledText: 'Kai'
    })
    expect(formatHermesBotRelaySummary('plain user text')).toEqual({ text: 'plain user text' })

    expect(sanitizeHermesRelayPreview('Message from 🤖 Alice (@alice): hello\n\nSILENT')).toEqual({
      botAuthor: { name: 'Alice', handle: 'alice', isBot: true },
      text: 'hello'
    })
    expect(sanitizeHermesRelayPreview('Message from 🤖 Example (@hermes): internal')).toEqual({ text: '' })
  })
})

describe('Gateway v1.0.0 Ops / Tools / Config / Workspace / QR validators', () => {
  it('validates toolset, terminal backend, and computer-use requests', () => {
    expect(validateGetToolsetConfigRequest({ accountId: 'acc-1', op: 'getToolsetConfig', name: 'web' })).toEqual({
      accountId: 'acc-1', op: 'getToolsetConfig', name: 'web'
    })
    expect(() => validateGetToolsetConfigRequest({ accountId: 'acc-1', op: 'getToolsetConfig', name: '../web' })).toThrow()
    expect(validateGetToolsetModelsRequest({ accountId: 'acc-1', op: 'getToolsetModels', name: 'image_gen', provider: 'Fal' })).toEqual({
      accountId: 'acc-1', op: 'getToolsetModels', name: 'image_gen', provider: 'Fal'
    })
    expect(validateSetToolsetModelRequest({ accountId: 'acc-1', op: 'setToolsetModel', name: 'image_gen', model: 'flux-pro' })).toEqual({
      accountId: 'acc-1', op: 'setToolsetModel', name: 'image_gen', model: 'flux-pro'
    })
    expect(() => validateSetToolsetModelRequest({ accountId: 'acc-1', op: 'setToolsetModel', name: 'image_gen', model: '' })).toThrow()
    expect(validateSetToolsetProviderRequest({ accountId: 'acc-1', op: 'setToolsetProvider', name: 'web', provider: 'Firecrawl', capability: 'search' }))
      .toEqual({ accountId: 'acc-1', op: 'setToolsetProvider', name: 'web', provider: 'Firecrawl', capability: 'search' })
    expect(() => validateSetToolsetProviderRequest({ accountId: 'acc-1', op: 'setToolsetProvider', name: 'web', provider: 'Firecrawl', capability: 'bad' })).toThrow()
    expect(validateSetToolsetEnvRequest({ accountId: 'acc-1', op: 'setToolsetEnv', name: 'web', env: { FIRECRAWL_API_KEY: 'abc' } }))
      .toEqual({ accountId: 'acc-1', op: 'setToolsetEnv', name: 'web', env: { FIRECRAWL_API_KEY: 'abc' } })
    expect(() => validateSetToolsetEnvRequest({ accountId: 'acc-1', op: 'setToolsetEnv', name: 'web', env: { __proto__: 'x' } })).toThrow()
    expect(() => validateSetToolsetEnvRequest({ accountId: 'acc-1', op: 'setToolsetEnv', name: 'web', env: { lowercase: 'x' } })).toThrow()
    expect(validateRunToolsetPostSetupRequest({ accountId: 'acc-1', op: 'runToolsetPostSetup', name: 'web', key: 'playwright' }))
      .toEqual({ accountId: 'acc-1', op: 'runToolsetPostSetup', name: 'web', key: 'playwright' })
    expect(validateListTerminalBackendsRequest({ accountId: 'acc-1', op: 'listTerminalBackends' })).toEqual({ accountId: 'acc-1', op: 'listTerminalBackends' })
    expect(validateSetTerminalBackendRequest({ accountId: 'acc-1', op: 'setTerminalBackend', backend: 'docker' }))
      .toEqual({ accountId: 'acc-1', op: 'setTerminalBackend', backend: 'docker' })
    expect(validateGetComputerUseStatusRequest({ accountId: 'acc-1', op: 'getComputerUseStatus' }))
      .toEqual({ accountId: 'acc-1', op: 'getComputerUseStatus' })
  })

  it('validates model alias edit/delete, auxiliary reasoningEffort, and fallback providers', () => {
    expect(validateUpdateModelAliasRequest({
      accountId: 'acc-1',
      op: 'updateModelAlias',
      alias: { alias: 'opus', previousAlias: 'opus', source: 'model_aliases', model: 'claude-opus-4-7', provider: '', clearApiKey: true }
    })).toEqual({
      accountId: 'acc-1',
      op: 'updateModelAlias',
      alias: { alias: 'opus', previousAlias: 'opus', source: 'model_aliases', model: 'claude-opus-4-7', provider: '', clearApiKey: true }
    })
    expect(() => validateUpdateModelAliasRequest({
      accountId: 'acc-1',
      op: 'updateModelAlias',
      alias: { alias: '__proto__', model: 'm' }
    })).toThrow()
    expect(validateDeleteModelAliasRequest({ accountId: 'acc-1', op: 'deleteModelAlias', alias: 'opus', source: 'model_aliases' }))
      .toEqual({ accountId: 'acc-1', op: 'deleteModelAlias', alias: 'opus', source: 'model_aliases' })

    expect(validateListAuxiliaryModelsRequest({ accountId: 'acc-1', op: 'listAuxiliaryModels' }))
      .toEqual({ accountId: 'acc-1', op: 'listAuxiliaryModels' })
    expect(validateSetAuxiliaryModelRequest({
      accountId: 'acc-1', op: 'setAuxiliaryModel', task: 'vision', provider: 'openai', model: 'gpt-4.1', reasoningEffort: null
    })).toEqual({
      accountId: 'acc-1', op: 'setAuxiliaryModel', task: 'vision', provider: 'openai', model: 'gpt-4.1', reasoningEffort: null
    })
    expect(() => validateSetAuxiliaryModelRequest({
      accountId: 'acc-1', op: 'setAuxiliaryModel', task: 'vision', provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'bogus'
    })).toThrow()

    expect(validateGetFallbackProvidersRequest({ accountId: 'acc-1', op: 'getFallbackProviders' }))
      .toEqual({ accountId: 'acc-1', op: 'getFallbackProviders' })
    expect(validateSaveFallbackProvidersRequest({
      accountId: 'acc-1', op: 'saveFallbackProviders', entries: [{ provider: 'openrouter', model: 'deepseek/deepseek-chat' }]
    })).toEqual({
      accountId: 'acc-1', op: 'saveFallbackProviders', entries: [{ provider: 'openrouter', model: 'deepseek/deepseek-chat' }]
    })
    expect(() => validateSaveFallbackProvidersRequest({
      accountId: 'acc-1', op: 'saveFallbackProviders', entries: [{ provider: '', model: 'm' }]
    })).toThrow()
  })

  it('validates update lifecycle, config issues, custom endpoint validation, curator, logs, workspace mutations, and QR onboarding', () => {
    expect(validateStartHermesUpdateRequest({ accountId: 'acc-1', op: 'startHermesUpdate', force: true, actionId: 'a1' }))
      .toEqual({ accountId: 'acc-1', op: 'startHermesUpdate', force: true, actionId: 'a1' })
    expect(validateCancelHermesUpdateRequest({ accountId: 'acc-1', op: 'cancelHermesUpdate', actionId: 'a1' }))
      .toEqual({ accountId: 'acc-1', op: 'cancelHermesUpdate', actionId: 'a1' })
    expect(validateGetHermesUpdateActiveWorkRequest({ accountId: 'acc-1', op: 'getHermesUpdateActiveWork' }))
      .toEqual({ accountId: 'acc-1', op: 'getHermesUpdateActiveWork' })
    expect(validateGetHermesUpdateReceiptRequest({ accountId: 'acc-1', op: 'getHermesUpdateReceipt' }))
      .toEqual({ accountId: 'acc-1', op: 'getHermesUpdateReceipt' })
    expect(validateGetConfigIssuesRequest({ accountId: 'acc-1', op: 'getConfigIssues' }))
      .toEqual({ accountId: 'acc-1', op: 'getConfigIssues' })
    expect(validateValidateCustomEndpointRequest({
      accountId: 'acc-1', op: 'validateCustomEndpoint', endpoint: { baseUrl: 'https://llm.example/v1', apiMode: 'chat_completions' }
    })).toEqual({
      accountId: 'acc-1', op: 'validateCustomEndpoint', endpoint: { baseUrl: 'https://llm.example/v1', apiMode: 'chat_completions' }
    })
    expect(validateGetCuratorStatusRequest({ accountId: 'acc-1', op: 'getCuratorStatus' }))
      .toEqual({ accountId: 'acc-1', op: 'getCuratorStatus' })
    expect(validateSetCuratorPausedRequest({ accountId: 'acc-1', op: 'setCuratorPaused', paused: true }))
      .toEqual({ accountId: 'acc-1', op: 'setCuratorPaused', paused: true })
    expect(() => validateSetCuratorPausedRequest({ accountId: 'acc-1', op: 'setCuratorPaused', paused: 'yes' })).toThrow()
    expect(validateRunCuratorNowRequest({ accountId: 'acc-1', op: 'runCuratorNow' }))
      .toEqual({ accountId: 'acc-1', op: 'runCuratorNow' })

    expect(validateReadGatewayLogsRequest({ accountId: 'acc-1', op: 'readGatewayLogs', file: 'gateway', lines: 100, level: 'error', component: 'Gateway' }))
      .toEqual({ accountId: 'acc-1', op: 'readGatewayLogs', file: 'gateway', lines: 100, level: 'ERROR', component: 'gateway' })
    expect(() => validateReadGatewayLogsRequest({ accountId: 'acc-1', op: 'readGatewayLogs', level: 'INVALID' })).toThrow()
    expect(() => validateReadGatewayLogsRequest({ accountId: 'acc-1', op: 'readGatewayLogs', component: 'unknown' })).toThrow()

    expect(validateCreateWorkspaceDirRequest({ accountId: 'acc-1', op: 'createWorkspaceDir', path: 'docs/sub', mode: 'managed' }))
      .toEqual({ accountId: 'acc-1', op: 'createWorkspaceDir', path: 'docs/sub', mode: 'managed' })
    expect(() => validateCreateWorkspaceDirRequest({ accountId: 'acc-1', op: 'createWorkspaceDir', path: '../escape' })).toThrow()
    expect(validateDeleteWorkspaceFileRequest({ accountId: 'acc-1', op: 'deleteWorkspaceFile', path: 'docs/sub', recursive: true, mode: 'managed' }))
      .toEqual({ accountId: 'acc-1', op: 'deleteWorkspaceFile', path: 'docs/sub', recursive: true, mode: 'managed' })
    expect(validateRenameBasename(' 会议纪要.md ')).toBe('会议纪要.md')
    expect(validateRenameBasename('My Report (1).pdf')).toBe('My Report (1).pdf')
    expect(validateRenameBasename('v1..2.txt')).toBe('v1..2.txt')
    for (const bad of ['../a', 'a/b', 'a\\b', '..', '.', '', '   ', 'bad\x00name', 'bad\nname']) {
      expect(() => validateRenameBasename(bad)).toThrow()
    }
    expect(validateRenameWorkspacePathRequest({ accountId: 'acc-1', op: 'renameWorkspacePath', path: '/workspace/a.txt', name: '会议纪要.md', mode: 'fs' }))
      .toEqual({ accountId: 'acc-1', op: 'renameWorkspacePath', path: '/workspace/a.txt', name: '会议纪要.md', mode: 'fs' })
    expect(validateRenameWorkspacePathRequest({ accountId: 'acc-1', op: 'renameWorkspacePath', path: '/workspace/a.txt', name: 'My Report (1).pdf', mode: 'fs' }))
      .toEqual({ accountId: 'acc-1', op: 'renameWorkspacePath', path: '/workspace/a.txt', name: 'My Report (1).pdf', mode: 'fs' })
    expect(validateRenameWorkspacePathRequest({ accountId: 'acc-1', op: 'renameWorkspacePath', path: '/workspace/a.txt', name: 'v1..2.txt', mode: 'fs' }))
      .toEqual({ accountId: 'acc-1', op: 'renameWorkspacePath', path: '/workspace/a.txt', name: 'v1..2.txt', mode: 'fs' })
    for (const bad of ['../a', 'a/b', 'a\\b', '..']) {
      expect(() => validateRenameWorkspacePathRequest({ accountId: 'acc-1', op: 'renameWorkspacePath', path: '/workspace/a.txt', name: bad })).toThrow()
    }

    expect(validateStartChannelQrOnboardingRequest({ accountId: 'acc-1', op: 'startChannelQrOnboarding', platform: 'whatsapp', mode: 'bot' }))
      .toEqual({ accountId: 'acc-1', op: 'startChannelQrOnboarding', platform: 'whatsapp', mode: 'bot' })
    expect(() => validateStartChannelQrOnboardingRequest({ accountId: 'acc-1', op: 'startChannelQrOnboarding', platform: 'discord' })).toThrow()
    expect(validateGetChannelQrOnboardingStatusRequest({ accountId: 'acc-1', op: 'getChannelQrOnboardingStatus', platform: 'telegram', pairingId: 'p-1' }))
      .toEqual({ accountId: 'acc-1', op: 'getChannelQrOnboardingStatus', platform: 'telegram', pairingId: 'p-1' })
    expect(validateApplyChannelQrOnboardingRequest({ accountId: 'acc-1', op: 'applyChannelQrOnboarding', platform: 'telegram', pairingId: 'p-1', allowedUserIds: ['12345'] }))
      .toEqual({ accountId: 'acc-1', op: 'applyChannelQrOnboarding', platform: 'telegram', pairingId: 'p-1', allowedUserIds: ['12345'] })
    expect(() => validateApplyChannelQrOnboardingRequest({ accountId: 'acc-1', op: 'applyChannelQrOnboarding', platform: 'telegram', pairingId: 'p-1', allowedUserIds: ['abc'] })).toThrow()
    expect(validateCancelChannelQrOnboardingRequest({ accountId: 'acc-1', op: 'cancelChannelQrOnboarding', platform: 'whatsapp', pairingId: 'p-1' }))
      .toEqual({ accountId: 'acc-1', op: 'cancelChannelQrOnboarding', platform: 'whatsapp', pairingId: 'p-1' })
  })

  it('parses bot relay headers whose display names contain parentheses (R2-P2-12)', () => {
    const withHandle = parseHermesBotRelayPrefix('Message from 🤖 Code Bot (v2) (@codebot@conn1): hello: world')
    expect(withHandle).toEqual({
      author: { name: 'Code Bot (v2)', handle: 'codebot', connection: 'conn1', isBot: true },
      body: 'hello: world'
    })
    const withoutHandle = parseHermesBotRelayPrefix('Message from 🤖 Research (Beta): findings ready')
    expect(withoutHandle).toEqual({
      author: { name: 'Research (Beta)', isBot: true },
      body: 'findings ready'
    })
  })

  it('handles whitespace/URL-safe base64 and +json/+xml charset parameters in apiFileContent (R3-P2-11)', () => {
    // URL-safe base64 with embedded whitespace and no padding
    const payload = JSON.stringify({ msg: 'hello?world>100%' })
    const urlSafe = btoa(payload)
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    const wrapped = `${urlSafe.slice(0, 8)}\r\n ${urlSafe.slice(8)}\n`

    const jsonRes = apiFileContent({
      name: 'problem.bin',
      mimeType: 'application/problem+json; charset=utf-8',
      dataBase64: wrapped
    })
    expect(jsonRes).toEqual({
      kind: 'text',
      decoded: payload,
      truncated: false,
      totalBytes: new TextEncoder().encode(payload).byteLength
    })

    const xmlPayload = '<feed><title>News</title></feed>'
    const xmlRes = apiFileContent({
      name: 'feed.bin',
      mimeType: 'application/atom+xml; charset=utf-8',
      dataBase64: btoa(xmlPayload)
    })
    expect(xmlRes).toEqual({
      kind: 'text',
      decoded: xmlPayload,
      truncated: false,
      totalBytes: new TextEncoder().encode(xmlPayload).byteLength
    })
  })

  it.each(['docs/计划.txt ', ' docs/计划.txt', '/工作区/文件夹  ', 'docs/计划.txt'])(
    'targets the literal listed path when deleting or renaming %j', path => {
      expect(validateDeleteWorkspaceFileRequest({
        accountId: 'acc-1', op: 'deleteWorkspaceFile', path, recursive: true, mode: 'managed'
      }).path).toBe(path)
      expect(validateRenameWorkspacePathRequest({
        accountId: 'acc-1', op: 'renameWorkspacePath', path, name: 'new.txt', mode: 'fs'
      }).path).toBe(path)
    }
  )

  it.each(['  ', ' .. /x ', 'dir/ . ', 'dir/  ', 'dir/../x'])('rejects ambiguous directory segments in %j', path => {
    expect(() => validateDeleteWorkspaceFileRequest({ accountId: 'acc-1', op: 'deleteWorkspaceFile', path })).toThrow()
    expect(() => validateRenameWorkspacePathRequest({ accountId: 'acc-1', op: 'renameWorkspacePath', path, name: 'new.txt' })).toThrow()
  })

  it.each([' docs', 'docs ', ' 项目 /会议  ', '/工作区/资料 '])(
    'preserves an existing managed parent %j and trims only the new name', parent => {
      expect(validateCreateWorkspaceDirRequest({
        accountId: 'acc-1', op: 'createWorkspaceDir', mode: 'managed', path: parent + '/  子目录  '
      }).path).toBe(parent + '/子目录')
    }
  )

  it('caps expected.text and enforces trimmed segment checks returning trimmed workspace paths (R3-P2-13)', () => {
    expect(validateReadWorkspaceFileRequest({ accountId: 'acc-1', op: 'readWorkspaceFile', path: '  docs/readme.md  ' }))
      .toMatchObject({ path: 'docs/readme.md' })
    expect(validateCreateWorkspaceDirRequest({ accountId: 'acc-1', op: 'createWorkspaceDir', path: '  /workspace/sub  ' }))
      .toMatchObject({ path: '/workspace/sub' })

    for (const badPath of ['docs/ .. /secret.txt', 'docs/ . /file.txt', 'docs/   /file.txt']) {
      expect(() => validateReadWorkspaceFileRequest({ accountId: 'acc-1', op: 'readWorkspaceFile', path: badPath })).toThrow()
      expect(() => validateCreateWorkspaceDirRequest({ accountId: 'acc-1', op: 'createWorkspaceDir', path: badPath })).toThrow()
    }

    const oversized = 'a'.repeat(10 * 1024 * 1024 + 1)
    expect(() =>
      validateWriteWorkspaceFileRequest({
        accountId: 'acc-1',
        op: 'writeWorkspaceFile',
        path: 'notes.md',
        content: 'ok',
        expected: { path: 'notes.md', text: oversized }
      })
    ).toThrow(RangeError)
  })

  it('validates getLearningNode requests (REST-P1-1)', () => {
    expect(validateGetLearningNodeRequest({
      accountId: ' acc-1 ',
      op: 'getLearningNode',
      id: ' memory:memory:0:abcdef123456 '
    })).toEqual({
      accountId: 'acc-1',
      op: 'getLearningNode',
      id: 'memory:memory:0:abcdef123456'
    })
    expect(validateGetLearningNodeRequest({
      accountId: 'acc-1',
      op: 'getLearningNode',
      id: 'my-skill-name'
    })).toEqual({
      accountId: 'acc-1',
      op: 'getLearningNode',
      id: 'my-skill-name'
    })
    expect(() => validateGetLearningNodeRequest({ accountId: ':bad', op: 'getLearningNode', id: 'n1' })).toThrow(TypeError)
    expect(() => validateGetLearningNodeRequest({ accountId: 'acc-1', op: 'getLearningNode', id: '   ' })).toThrow(TypeError)
    expect(() => validateGetLearningNodeRequest({ accountId: 'acc-1', op: 'getLearningNode', id: 'bad\nid' })).toThrow(TypeError)
    expect(() => validateGetLearningNodeRequest({ accountId: 'acc-1', op: 'getLearningNode', id: '__proto__' })).toThrow(TypeError)
    expect(() => validateGetLearningNodeRequest({ accountId: 'acc-1', op: 'getLearningNode', id: 'x'.repeat(513) })).toThrow(RangeError)
  })
})
