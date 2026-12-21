import type { NativeDocumentTarget } from './NativeDocumentDialog'

export function isPaneDocumentTarget(
  target: Pick<NativeDocumentTarget, 'presentation' | 'replyId'> | null | undefined
): boolean {
  return Boolean(target && (target.presentation === 'pane' || (target.presentation !== 'modal' && Boolean(target.replyId))))
}

export function nestedDocumentTarget(parent: NativeDocumentTarget, path: string, label: string): NativeDocumentTarget {
  if (!/^https?:\/\//i.test(path)) {
    path = path.split(/[?#]/, 1)[0]!
  }
  if (parent.workspaceMode) {
    // Only the link is URL-encoded. The parent directory came from the file listing.
    try { path = decodeURIComponent(path) } catch { /* Keep a literal percent sign. */ }
  }
  const directory = parent.path?.slice(0, parent.path.lastIndexOf('/') + 1) ?? ''
  const rooted = /^(?:\/|[a-z][a-z0-9+.-]*:|(?:workspace|attachments|uploads)\/)/i.test(path)
  return {
    accountId: parent.accountId,
    platformId: parent.platformId,
    sessionId: parent.sessionId,
    workspaceMode: parent.workspaceMode,
    replyId: parent.replyId,
    ...(parent.presentation ? { presentation: parent.presentation } : {}),
    hermesImages: parent.hermesImages,
    path: rooted ? path : directory + path.replace(/^(?:\.\/)+/, ''),
    title: label || path.split('/').pop() || 'Document'
  }
}
