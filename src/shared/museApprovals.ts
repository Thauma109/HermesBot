/**
 * Shared Meta Muse / Sentinel approval parsing, normalization, and RPC payload
 * builders. Pure TypeScript (no Electron/DOM/Node deps) so main, adapters, and
 * renderer all use the exact same source of truth.
 */

export type ApprovalDecision =
  | 'allow_once'
  | 'allow_session'
  | 'allow_always'
  | 'deny'
  | 'deny_always'

export interface MuseApprovalOption {
  kind: ApprovalDecision | string
  /** Server-provided localized button label (`label_text`), if non-empty. */
  label?: string
  /** Structured label kind from `decision_options[].label.kind` (e.g. `allow_always_scoped`). */
  labelKind?: string
  /** Scope to echo in `always_scope` / `allow_always_scope` (e.g. `destination_domain`, `entity`, `connector_all_actions`, `destination`, `recipient`). */
  scope?: string
}

export interface MuseApproval {
  id: string
  status: 'pending' | 'approved' | 'denied' | 'timed_out' | string
  title: string
  /** True when `title` came from an explicit server question (e.g. `display.permission_question.text` or `display.title`). */
  hasExplicitTitle?: boolean
  detail?: string
  approvalType?: string
  /** Destination host for network/connector/upload cards, e.g. github.com. */
  host?: string
  /** Server-offered buttons (decision_options). Empty = allow_once/allow_always/deny. */
  decisionOptions?: ApprovalDecision[]
  /** Full parsed decision options (preserves per-button `label_text`, `scope`, and `opens_url`). */
  decisionOptionDetails?: MuseApprovalOption[]
  /** Server reason / explanation text for the expandable detail. */
  reason?: string
  /** Raw payload for debugging / richer UI. */
  raw?: unknown
}

function asObj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function nonEmptyStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function firstStr(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    const s = nonEmptyStr(v)
    if (s) return s
  }
  return undefined
}

function extractPayloadVariants(raw: Record<string, unknown>): Record<string, unknown>[] {
  const payload = asObj(raw['payload'])
  if (!payload) return []
  const variants: Record<string, unknown>[] = []
  for (const key of [
    'outgoing_media_payload',
    'connector_payload'
  ]) {
    const sub = asObj(payload[key])
    if (sub) variants.push(sub)
  }
  for (const [key, val] of Object.entries(payload)) {
    if (!key.endsWith('_payload')) continue
    const sub = asObj(val)
    if (sub && !variants.includes(sub)) variants.push(sub)
  }
  return variants
}

function isSpaceReaderEligible(raw: Record<string, unknown> | undefined): boolean {
  if (!raw) return false
  if (raw['space_reader_grant_eligible'] === true) return true
  for (const sub of extractPayloadVariants(raw)) {
    if (sub['space_reader_grant_eligible'] === true) return true
  }
  return false
}

/**
 * Resolve the ordered list of clickable options for an approval card, preserving
 * per-option scopes/labels and matching Muse's space-reader fallback when
 * `decision_options` is omitted.
 */
export function resolveApprovalOptions(approval: MuseApproval): MuseApprovalOption[] {
  if (approval.decisionOptionDetails?.length) return approval.decisionOptionDetails
  if (approval.decisionOptions?.length) return approval.decisionOptions.map((kind) => ({ kind }))
  const raw = asObj(approval.raw)
  if (isSpaceReaderEligible(raw)) {
    return [
      { kind: 'allow_always', scope: 'entity' },
      { kind: 'deny_always', scope: 'entity' }
    ]
  }
  return [{ kind: 'allow_once' }, { kind: 'allow_always' }, { kind: 'deny' }]
}

export function isUploadApproval(approval: MuseApproval): boolean {
  if (approval.approvalType && /outgoing_media|upload/i.test(approval.approvalType)) return true
  const raw = asObj(approval.raw)
  const payload = asObj(raw?.['payload'])
  if (payload?.['outgoing_media_payload']) return true
  const display = asObj(raw?.['display'])
  const pq = asObj(display?.['permission_question'])
  const pqKind = firstStr(pq?.['kind'])
  return Boolean(pqKind && /outgoing_media|upload/i.test(pqKind))
}

export interface ApprovalDisplayMetadata {
  method?: string
  path?: string
  scheme?: string
  serviceName?: string
  filename?: string
  preview?: unknown
  editableMessage: boolean
}

export function extractApprovalMetadata(approval: MuseApproval): ApprovalDisplayMetadata {
  const raw = asObj(approval.raw) ?? {}
  const display = asObj(raw['display']) ?? {}
  const variants = extractPayloadVariants(raw)

  let method = firstStr(raw['method'])
  let path = firstStr(raw['path'])
  let scheme = firstStr(raw['scheme'])
  let filename = firstStr(raw['filename'], raw['file_name'], raw['file_path'], raw['media_path'])
  let preview: unknown = raw['payload_preview'] ?? display['request_preview_document']

  for (const sub of variants) {
    if (!method) method = firstStr(sub['method'])
    if (!path) path = firstStr(sub['path'], sub['file_path'], sub['media_path'])
    if (!scheme) scheme = firstStr(sub['scheme'])
    if (!filename) {
      filename = firstStr(
        sub['filename'],
        sub['file_name'],
        sub['attachment_name'],
        sub['name'],
        sub['file_path'],
        sub['media_path']
      )
    }
    if (!filename && Array.isArray(sub['files']) && sub['files'].length > 0) {
      const firstFile = asObj(sub['files'][0])
      filename = firstStr(firstFile?.['filename'], firstFile?.['name'], firstFile?.['path'])
    }
    if (preview == null && sub['payload_preview'] != null) preview = sub['payload_preview']
  }

  const serviceName = firstStr(display['display_name'], raw['display_name'])
  const editableMessage = Boolean(
    raw['editable_message_available'] || raw['editable_message'] || raw['is_editable']
  )

  return { method, path, scheme, serviceName, filename, preview, editableMessage }
}
