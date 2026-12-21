import { describe, expect, it } from 'vitest'
import {
  extractApprovalMetadata,
  isUploadApproval,
  resolveApprovalOptions,
  type MuseApproval
} from './museApprovals'

describe('museApprovals', () => {
  it('extracts outgoing_media metadata and decision option details', () => {
    const approval: MuseApproval = {
      id: 'appr_upload_1',
      status: 'pending',
      title: '允许Muse使用 Browser 上传这个文件?',
      hasExplicitTitle: true,
      approvalType: 'outgoing_media',
      host: 'github.com',
      decisionOptions: ['allow_once', 'allow_always', 'deny'],
      decisionOptionDetails: [
        { kind: 'allow_once', label: '允许一次', labelKind: 'allow_once' },
        { kind: 'allow_always', label: '始终允许上传到此站点', labelKind: 'allow_always_scoped', scope: 'destination_domain' },
        { kind: 'deny', label: '拒绝', labelKind: 'deny' }
      ],
      raw: {
        display: { display_name: 'Browser' },
        payload: {
          type: 'outgoing_media',
          outgoing_media_payload: {
            destination_domain: 'github.com',
            filename: 'screenshot.png'
          }
        }
      }
    }

    expect(isUploadApproval(approval)).toBe(true)
    expect(resolveApprovalOptions(approval)).toHaveLength(3)
    const meta = extractApprovalMetadata(approval)
    expect(meta.serviceName).toBe('Browser')
    expect(meta.filename).toBe('screenshot.png')
    expect(meta.editableMessage).toBe(false)
  })

  it('extracts connector payload metadata', () => {
    const approval: MuseApproval = {
      id: 'appr_conn_1',
      status: 'pending',
      title: 'Allow Muse to use GitHub?',
      approvalType: 'connector',
      raw: {
        editable_message_available: true,
        display: { display_name: 'GitHub' },
        payload: {
          type: 'connector',
          connector_payload: {
            host: 'api.github.com',
            method: 'POST',
            path: '/repos/Thauma109/HermesBot/issues/41/comments',
            scheme: 'https',
            payload_preview: { body: 'hello' }
          }
        }
      }
    }

    const meta = extractApprovalMetadata(approval)
    expect(meta.method).toBe('POST')
    expect(meta.path).toBe('/repos/Thauma109/HermesBot/issues/41/comments')
    expect(meta.editableMessage).toBe(true)
    expect(meta.preview).toEqual({ body: 'hello' })
  })

  it('detects nested space_reader_grant_eligible and falls back to entity-scoped options when omitted', () => {
    const approval: MuseApproval = {
      id: 'appr_space_1',
      status: 'pending',
      title: 'Pending approval',
      approvalType: 'connector',
      raw: {
        payload: {
          type: 'connector',
          connector_payload: {
            host: 'muse.ai',
            space_reader_grant_eligible: true
          }
        }
      }
    }

    expect(resolveApprovalOptions(approval)).toEqual([
      { kind: 'allow_always', scope: 'entity' },
      { kind: 'deny_always', scope: 'entity' }
    ])
  })
})
