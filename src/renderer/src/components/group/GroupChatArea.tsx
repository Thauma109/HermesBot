import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent
} from 'react'
import {
  AlertCircle,
  Ellipsis,
  Loader2,
  Pencil,
  RefreshCw,
  Square,
  Trash2,
  Upload,
  Users,
  X
} from 'lucide-react'
import { createId } from '@shared/id'
import type {
  HermesGroupChat,
  HermesGroupChatAttachment,
  HermesGroupChatCapabilities,
  HermesGroupChatDownloadResult,
  HermesGroupChatMember,
  HermesGroupChatUploadResult
} from '@shared/ipc'
import { inferBrowserFileMime } from '@/components/chat/attachmentDraft'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { ArkDrawerToggleSvg } from '@/components/ui/ArkGlyphs'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { initials } from '@/lib/format'
import { localizeText, t as translateStatic } from '@/lib/i18n'
import { shortcutLabel } from '@/lib/shortcuts'
import { useBotStore, type SelectedGroupChat } from '@/store/botStore'
import {
  canUseRoomMethod,
  deriveGroupChatLiveSummary,
  roomCapabilities,
  groupChatKey,
  groupChatDisplayRoom,
  useHermesGroupChats,
  type GroupChatDraft,
  type GroupDraftAttachment,
  type GroupReplyTarget
} from '@/store/hermesGroupChats'
import { hermesLoginVersion } from '@/store/hermesLogin'
import type { Bot } from '@/types'
import { GroupComposer } from './GroupComposer'
import {
  GroupDisbandDialog,
  GroupMembersDialog,
  type GroupMemberUpdateDraft
} from './GroupDialogs'
import {
  buildGroupEventsFromClassic,
  findBotForGroupMember,
  useGroupT
} from './groupFormat'
import { GroupMessageFeed } from './GroupMessageFeed'

const MAX_GROUP_ATTACHMENT_BYTES = 15_000_000
const MAX_GROUP_ATTACHMENTS_PER_MESSAGE = 8
const MAX_GROUP_MESSAGE_ATTACHMENT_BYTES = 25_000_000
const POLL_WITH_EVENTS_MS = 15_000
const POLL_FALLBACK_MS = 2_000

function groupAttachmentKindForMime(mime: string): 'image' | 'pdf' | 'file' {
  const normalized = mime.trim().toLowerCase()
  if (normalized === 'application/pdf') return 'pdf'
  if (normalized.startsWith('image/')) return 'image'
  return 'file'
}

/** Clear all in-memory group composer drafts (used for clean teardown and tests). */
export function clearGroupChatDrafts(): void {
  useHermesGroupChats.setState({ draftsByKey: {} })
}

function hasCapabilityMethod(capabilities: HermesGroupChatCapabilities | undefined, method: string): boolean {
  return Boolean(capabilities?.methods?.includes(method))
}

function groupWriteAccess(readOnly: boolean, capabilities?: HermesGroupChatCapabilities) {
  const canSend = !readOnly && (!capabilities || hasCapabilityMethod(capabilities, 'groups.send'))
  const canUploadAttachment = canSend && (hasCapabilityMethod(capabilities, 'groups.attachment.upload') ||
    Boolean(capabilities?.features?.includes('attachments')))
  return { canSend, canUploadAttachment }
}

function withoutAutoMention({ text, replyTo }: GroupChatDraft): string {
  const prefix = replyTo?.autoMention && replyTo.handle && `@${replyTo.handle} `
  return prefix && text.startsWith(prefix) ? text.slice(prefix.length) : text
}

async function encodeBufferToBase64(buffer: ArrayBuffer): Promise<string> {
  const bytes = new Uint8Array(buffer)
  const chunkSize = 24 * 1024
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))))
  }
  return chunks.join('')
}

async function readFileAsBase64(file: File): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        const result = reader.result
        const comma = typeof result === 'string' ? result.indexOf(',') : -1
        if (typeof result === 'string' && comma >= 0) {
          resolve(result.slice(comma + 1))
        } else {
          reject(new Error(translateStatic('无法读取附件数据')))
        }
      }
      reader.onerror = () => reject(reader.error ?? new Error(translateStatic('附件读取失败')))
      reader.readAsDataURL(file)
    })
  }
  return encodeBufferToBase64(await file.arrayBuffer())
}

function HeaderMemberAvatar({
  member,
  bots,
  accountId,
  group
}: {
  member: HermesGroupChatMember
  bots: readonly Bot[]
  accountId: string
  group: string
}) {
  const bot = findBotForGroupMember(member, bots, accountId, group)
  if (bot) {
    return (
      <BotAvatar
        seed={bot.id}
        hermesFace={bot.hermesFace}
        avatar={bot.avatar}
        avatarShape={bot.avatarShape}
        avatarColor={bot.avatarColor}
        avatarEyeColor={bot.avatarEyeColor}
        platformId={bot.platformId}
        size="xs"
        showStatusDot={false}
        isStatic
      />
    )
  }
  return (
    <span
      aria-hidden
      className="grid size-6 shrink-0 place-items-center rounded-full bg-sunken text-[10px] font-semibold text-ink-secondary ring-1 ring-line select-none"
    >
      {initials(member.name || '?')}
    </span>
  )
}

export function GroupChatArea({ target }: { target: SelectedGroupChat }) {
  const t = useGroupT()
  const key = groupChatKey(target.group, target.profile, target.roomId)

  const snapshot = useHermesGroupChats(s => s.roomsByKey[key])
  const pendingSend = useHermesGroupChats(s => s.pendingSends[key])
  const confirmedPending = useHermesGroupChats(s => s.confirmedPendingByKey[key])
  const displayRoom = useHermesGroupChats(s => groupChatDisplayRoom(s, target))
  const capabilities = useHermesGroupChats(s => roomCapabilities(s, key, target))

  const bots = useBotStore(s => s.bots)
  const infoOpen = useBotStore(s => s.infoPanelOpen)
  const toggleInfoPanel = useBotStore(s => s.toggleInfoPanel)

  const room: HermesGroupChat = useMemo(
    () =>
      displayRoom ?? {
        roomId: target.roomId,
        profile: target.profile,
        name: target.roomId,
        members: []
      },
    [displayRoom, target.roomId, target.profile]
  )

  const isClassic = Boolean(
    target.classic || target.roomId.startsWith('classic/') || room.recentMessages !== undefined
  )
  const isDisbanded = room.disbandedAt !== undefined
  const driverStatus = isClassic ? undefined : snapshot?.state?.driverStatus
  const context = isClassic ? undefined : snapshot?.state?.context ?? undefined

  const liveSummary = useMemo(() => deriveGroupChatLiveSummary(driverStatus), [driverStatus])
  const isWorking = Boolean(driverStatus?.working || liveSummary.working)
  const showTopStop = !isClassic && !isDisbanded && isWorking && hasCapabilityMethod(capabilities, 'groups.stop')

  const canRename = !isClassic && !isDisbanded && hasCapabilityMethod(capabilities, 'groups.rename')
  const canStop = !isClassic && !isDisbanded && hasCapabilityMethod(capabilities, 'groups.stop')
  const canContinue = !isClassic && !isDisbanded && hasCapabilityMethod(capabilities, 'groups.continue')
  const canApprove = !isClassic && !isDisbanded && hasCapabilityMethod(capabilities, 'groups.approve')
  const canRetry = !isClassic && !isDisbanded && hasCapabilityMethod(capabilities, 'groups.retry')
  const canUpdateMembers = !isClassic && !isDisbanded && hasCapabilityMethod(capabilities, 'groups.members.update')
  const canDisband = !isClassic && !isDisbanded && hasCapabilityMethod(capabilities, 'groups.disband')
  const { canSend, canUploadAttachment } = groupWriteAccess(isClassic || isDisbanded, capabilities)
  const canDownloadAttachment =
    !isClassic &&
    (capabilities
      ? hasCapabilityMethod(capabilities, 'groups.attachment.download') ||
        Boolean(capabilities.features?.includes('attachments'))
      : true)

  const events = useMemo(
    () => (isClassic ? buildGroupEventsFromClassic(room) : snapshot?.events ?? []),
    [isClassic, room, snapshot?.events]
  )

  const draft = useHermesGroupChats(s => s.draftsByKey[key])
  const editDraft = useHermesGroupChats(s => s.editDraft)
  const [actionError, setActionError] = useState<string>()
  const [dismissedSnapshotError, setDismissedSnapshotError] = useState<string>()
  const [busyActionKey, setBusyActionKey] = useState<string>()
  const [loadingMore, setLoadingMore] = useState(false)
  const [editingName, setEditingName] = useState(false)
  const [membersDialogOpen, setMembersDialogOpen] = useState(false)
  const [disbandDialogOpen, setDisbandDialogOpen] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const [scrollToBottomSignal, setScrollToBottomSignal] = useState(0)

  const dragDepthRef = useRef(0)
  const activeScopeRef = useRef(key)
  activeScopeRef.current = key
  const prevScopeRef = useRef(key)

  // View-only controls reset on room switch. Drafts and uploads live in the room store.
  useEffect(() => {
    if (prevScopeRef.current === key) return
    prevScopeRef.current = key
    setActionError(undefined)
    setDismissedSnapshotError(undefined)
    setBusyActionKey(undefined)
    setLoadingMore(false)
    setEditingName(false)
    setMembersDialogOpen(false)
    setDisbandDialogOpen(false)
    setDragActive(false)
    dragDepthRef.current = 0
  }, [key])

  // Clear dismissed snapshot error when error changes or clears.
  useEffect(() => {
    if (!snapshot?.error || snapshot.error !== dismissedSnapshotError) {
      setDismissedSnapshotError(undefined)
    }
  }, [snapshot?.error, dismissedSnapshotError])

  useEffect(() => {
    if (confirmedPending) useHermesGroupChats.getState().consumeConfirmedPending(key, confirmedPending.eventId)
  }, [confirmedPending, key])

  const stableTarget = useMemo<SelectedGroupChat>(
    () => ({
      group: target.group,
      accountId: target.accountId,
      loginVersion: target.loginVersion,
      profile: target.profile,
      roomId: target.roomId,
      ...(target.classic !== undefined ? { classic: target.classic } : {})
    }),
    [target.group, target.accountId, target.loginVersion, target.profile, target.roomId, target.classic]
  )

  const currentWriteAccess = useCallback(() => {
    const state = useHermesGroupChats.getState()
    const room = state.roomsByKey[key]?.state?.room
    const readOnly = isClassic || isDisbanded || room?.disbandedAt !== undefined || room?.recentMessages !== undefined
    return groupWriteAccess(readOnly, roomCapabilities(state, key, stableTarget))
  }, [key, stableTarget, isClassic, isDisbanded])

  // Initial sync on mount / room switch for non-classic rooms.
  useEffect(() => {
    if (isClassic) return
    const store = useHermesGroupChats.getState()
    void store.refreshCapabilities(stableTarget.accountId, stableTarget.profile)
    void store.refreshRoom(stableTarget)
  }, [stableTarget, isClassic])

  // Adaptive background polling: 15s with changeEvents push, 2s fallback without.
  const hasChangeEvents = snapshot?.state?.changeEvents === true
  useEffect(() => {
    if (isClassic) return
    const intervalMs = hasChangeEvents ? POLL_WITH_EVENTS_MS : POLL_FALLBACK_MS
    const poll = () => {
      if (typeof document !== 'undefined' && document.hidden) return
      void useHermesGroupChats.getState().refreshRoom(stableTarget, { silent: true })
    }
    const timer = setInterval(poll, intervalMs)
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void useHermesGroupChats.getState().refreshRoom(stableTarget, { silent: true })
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    return () => {
      clearInterval(timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [stableTarget, isClassic, hasChangeEvents])

  const handleManualRefresh = useCallback(async () => {
    if (isClassic) return
    setActionError(undefined)
    setDismissedSnapshotError(undefined)
    const store = useHermesGroupChats.getState()
    await Promise.all([
      store.refreshCapabilities(stableTarget.accountId, stableTarget.profile, true),
      store.refreshRoom(stableTarget, { silent: false })
    ])
  }, [isClassic, stableTarget])

  const handleLoadMore = useCallback(async () => {
    if (isClassic || loadingMore) return
    setLoadingMore(true)
    try {
      await useHermesGroupChats.getState().loadMoreRoomEvents(stableTarget)
    } finally {
      if (activeScopeRef.current === key) {
        setLoadingMore(false)
      }
    }
  }, [isClassic, loadingMore, stableTarget, key])

  const handleStop = useCallback(async () => {
    if (!canStop || busyActionKey === 'stop') return
    setActionError(undefined)
    setBusyActionKey('stop')
    try {
      const res = await useHermesGroupChats.getState().stopRoom(stableTarget)
      if (!res.ok && activeScopeRef.current === key) {
        setActionError(res.message)
      }
    } finally {
      if (activeScopeRef.current === key) {
        setBusyActionKey(prev => (prev === 'stop' ? undefined : prev))
      }
    }
  }, [canStop, busyActionKey, stableTarget, key])

  // Escape shortcut stops active discussion when no dialog/menu/IME composition is active.
  useEffect(() => {
    if (!showTopStop || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return
      }
      if (membersDialogOpen || disbandDialogOpen || editingName) return
      if (
        typeof document !== 'undefined' &&
        document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')
      ) {
        return
      }
      event.preventDefault()
      void handleStop()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [showTopStop, membersDialogOpen, disbandDialogOpen, editingName, handleStop])

  const handleContinue = useCallback(
    async (discussionEventId: string) => {
      const actionKey = `continue:${discussionEventId}`
      if (!canContinue || busyActionKey === actionKey) return
      setActionError(undefined)
      setBusyActionKey(actionKey)
      try {
        const res = await useHermesGroupChats.getState().continueRoom(stableTarget, discussionEventId)
        if (!res.ok && activeScopeRef.current === key) {
          setActionError(res.message)
        }
      } finally {
        if (activeScopeRef.current === key) {
          setBusyActionKey(prev => (prev === actionKey ? undefined : prev))
        }
      }
    },
    [canContinue, busyActionKey, stableTarget, key]
  )

  const handleApprove = useCallback(
    async (
      action: NonNullable<NonNullable<typeof driverStatus>['pendingActions']>[number],
      choice: 'once' | 'deny'
    ) => {
      const actionKey = `approve:${action.taskId}`
      if (!canApprove || busyActionKey === actionKey) return
      setActionError(undefined)
      setBusyActionKey(actionKey)
      try {
        const res = await useHermesGroupChats.getState().approveAction(stableTarget, {
          memberId: action.memberId,
          taskId: action.taskId,
          executionGeneration: action.executionGeneration,
          requestId: action.requestId || action.approval?.requestId || action.taskId,
          choice
        })
        if (!res.ok && activeScopeRef.current === key) {
          setActionError(res.message)
        }
      } finally {
        if (activeScopeRef.current === key) {
          setBusyActionKey(prev => (prev === actionKey ? undefined : prev))
        }
      }
    },
    [canApprove, busyActionKey, stableTarget, key]
  )

  const handleRetryTask = useCallback(
    async (action: NonNullable<NonNullable<typeof driverStatus>['pendingActions']>[number]) => {
      const actionKey = `retry:${action.taskId}`
      if (!canRetry || busyActionKey === actionKey || !action.memberId || action.executionGeneration < 1) return
      setActionError(undefined)
      setBusyActionKey(actionKey)
      try {
        const res = await useHermesGroupChats.getState().retryTask(stableTarget, {
          taskId: action.taskId,
          memberId: action.memberId,
          executionGeneration: action.executionGeneration
        })
        if (!res.ok && activeScopeRef.current === key) {
          setActionError(res.message)
        }
      } finally {
        if (activeScopeRef.current === key) {
          setBusyActionKey(prev => (prev === actionKey ? undefined : prev))
        }
      }
    },
    [canRetry, busyActionKey, stableTarget, key]
  )

  const handleRename = useCallback(
    async (nextName: string) => {
      const clean = nextName.trim()
      if (!clean || clean === room.name || !canRename || !canUseRoomMethod(stableTarget, 'groups.rename')) return
      setActionError(undefined)
      const res = await useHermesGroupChats.getState().renameRoom(stableTarget, clean)
      if (!res.ok && activeScopeRef.current === key) {
        setActionError(res.message)
      }
    },
    [room.name, canRename, stableTarget, key]
  )

  const handleReply = useCallback(
    (replyTarget: GroupReplyTarget) => {
      if (pendingSend || useHermesGroupChats.getState().pendingSends[key] || !currentWriteAccess().canSend) return
      editDraft(stableTarget, current => {
        const body = withoutAutoMention(current)
        const mention = replyTarget.handle ? `@${replyTarget.handle}` : ''
        const firstToken = body.trimStart().split(/\s/, 1)[0]
        const autoMention = Boolean(mention && firstToken?.toLowerCase() !== mention.toLowerCase())
        const text = autoMention ? `${mention} ${body}` : body
        return { ...current, text, replyTo: { ...replyTarget, autoMention }, error: undefined }
      })
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('hermes-bot:focus-composer'))
      }
    },
    [currentWriteAccess, key, pendingSend, editDraft, stableTarget]
  )

  const handleDownloadAttachment = useCallback(
    async (
      eventId: string,
      attachment: HermesGroupChatAttachment
    ): Promise<HermesGroupChatDownloadResult | undefined> => {
      const rpc = getBridge()?.hermes?.rpc
      if (!rpc) {
        throw new Error(t('Hermes 桌面桥接不可用'))
      }
      if (hermesLoginVersion(stableTarget.accountId) !== stableTarget.loginVersion) {
        throw new Error(t('登录状态已变更，请刷新后重试'))
      }
      const res = await rpc({
        accountId: stableTarget.accountId,
        op: 'downloadGroupChatAttachment',
        profile: stableTarget.profile,
        roomId: stableTarget.roomId,
        eventId,
        attachmentId: attachment.attachmentId
      })
      if (!res?.ok) {
        throw new Error(res?.message ? localizeText(res.message) : t('附件下载失败'))
      }
      return res.data as HermesGroupChatDownloadResult
    },
    [stableTarget, t]
  )

  const setAttachments = useCallback((update: (items: GroupDraftAttachment[]) => GroupDraftAttachment[]) => {
    editDraft(stableTarget, current => ({ ...current, attachments: update(current.attachments), error: undefined }))
  }, [editDraft, stableTarget])

  const handleAddFiles = useCallback(
    (files: File[]) => {
      if (!files.length || !currentWriteAccess().canUploadAttachment) return
      const store = useHermesGroupChats.getState()
      if (store.pendingSends[key]) return
      const attachments = store.draftsByKey[key]?.attachments ?? []
      let activeCount = attachments.filter(item => item.status !== 'error').length
      let activeTotalBytes = attachments
        .filter(item => item.status !== 'error')
        .reduce((sum, item) => sum + (item.attachment?.size ?? item.size ?? 0), 0)

      for (const file of files) {
        const id = createId('gatt')
        const mime = inferBrowserFileMime(file)
        const attachmentKind = groupAttachmentKindForMime(mime)
        const name = file.name || `attachment.${mime.split('/')[1] || 'bin'}`

        if (file.size <= 0) {
          setAttachments(prev => [
            ...prev,
            { id, name, mime, size: 0, status: 'error', error: t('文件内容为空') }
          ])
          continue
        }
        if (file.size > MAX_GROUP_ATTACHMENT_BYTES) {
          setAttachments(prev => [
            ...prev,
            { id, name, mime, size: file.size, status: 'error', error: t('超过 15 MB 上限') }
          ])
          continue
        }
        if (activeCount >= MAX_GROUP_ATTACHMENTS_PER_MESSAGE) {
          setAttachments(prev => [
            ...prev,
            { id, name, mime, size: file.size, status: 'error', error: t('单条消息最多 {max} 个附件', { max: MAX_GROUP_ATTACHMENTS_PER_MESSAGE }) }
          ])
          continue
        }
        if (activeTotalBytes + file.size > MAX_GROUP_MESSAGE_ATTACHMENT_BYTES) {
          setAttachments(prev => [
            ...prev,
            { id, name, mime, size: file.size, status: 'error', error: t('附件总大小超过 25 MB 上限') }
          ])
          continue
        }
        activeCount += 1
        activeTotalBytes += file.size

        setAttachments(prev => [
          ...prev,
          { id, name, mime, size: file.size, status: 'uploading' }
        ])

        // The room owns the upload across view switches. Removing the item cancels
        // admission before RPC and invalidates an already dispatched upload's result.
        const stillUploading = () =>
          hermesLoginVersion(stableTarget.accountId) === stableTarget.loginVersion &&
          useHermesGroupChats.getState().draftsByKey[key]?.attachments.some(item =>
            item.id === id && item.status === 'uploading'
          )
        void (async () => {
          try {
            const rpc = getBridge()?.hermes?.rpc
            if (!rpc) throw new Error(t('Hermes 桌面桥接不可用'))
            const dataBase64 = await readFileAsBase64(file)
            if (!stillUploading()) return
            if (!currentWriteAccess().canUploadAttachment) {
              throw new Error(t('当前群聊暂不支持发送附件，请移除后重试'))
            }
            const res = await rpc({
              accountId: stableTarget.accountId,
              op: 'uploadGroupChatAttachment',
              profile: stableTarget.profile,
              roomId: stableTarget.roomId,
              uploadId: createId('gupl'),
              kind: attachmentKind,
              name,
              mime,
              dataBase64
            })
            if (!stillUploading()) return
            if (!res?.ok) {
              const msg = res?.message ? localizeText(res.message) : t('上传失败')
              setAttachments(prev =>
                prev.map(item => (item.id === id ? { ...item, status: 'error', error: msg } : item))
              )
              return
            }
            const uploaded = res.data as HermesGroupChatUploadResult
            const readyAttachment: HermesGroupChatAttachment = {
              attachmentId: uploaded.attachmentId,
              kind: uploaded.kind || attachmentKind,
              name: uploaded.name || name,
              mime: uploaded.mime || mime,
              size: uploaded.size ?? file.size
            }
            setAttachments(prev =>
              prev.map(item =>
                item.id === id ? { ...item, status: 'ready', attachment: readyAttachment, error: undefined } : item
              )
            )
          } catch (error) {
            if (!stillUploading()) return
            const msg = error instanceof Error ? localizeText(error.message) : t('上传失败')
            setAttachments(prev =>
              prev.map(item => (item.id === id ? { ...item, status: 'error', error: msg } : item))
            )
          }
        })()
      }
    },
    [currentWriteAccess, key, stableTarget, setAttachments, t]
  )

  const handleRemoveAttachment = useCallback((id: string) => {
    setAttachments(prev => prev.filter(item => item.id !== id))
  }, [setAttachments])

  const handleSend = useCallback((retryEventId?: string) => {
    if (!currentWriteAccess().canSend) return
    setScrollToBottomSignal(n => n + 1)
    return useHermesGroupChats.getState().sendDraft(stableTarget, retryEventId)
  }, [currentWriteAccess, stableTarget])

  const handleDiscardPending = useCallback(() => {
    const store = useHermesGroupChats.getState()
    if (pendingSend?.status === 'uncertain' && store.pendingSends[key] === pendingSend) {
      store.clearPendingSend(key)
    }
  }, [key, pendingSend])

  const openMembersDialog = useCallback(() => {
    void useHermesGroupChats.getState().refreshCapabilities(stableTarget.accountId, stableTarget.profile, true)
    setMembersDialogOpen(true)
  }, [stableTarget.accountId, stableTarget.profile])

  const handleUpdateMembers = useCallback(
    async (members: GroupMemberUpdateDraft[], expectedRevision: number) => {
      if (!canUpdateMembers || !canUseRoomMethod(stableTarget, 'groups.members.update')) return
      const res = await useHermesGroupChats.getState().updateMembers(stableTarget, {
        expectedRevision,
        members
      })
      if (!res.ok) {
        throw new Error(res.message)
      }
      setMembersDialogOpen(false)
    },
    [stableTarget, canUpdateMembers]
  )

  useEffect(() => {
    if (!canDisband) setDisbandDialogOpen(false)
  }, [canDisband])

  const handleDisband = useCallback(async () => {
    if (!canDisband || !canUseRoomMethod(stableTarget, 'groups.disband')) return
    const res = await useHermesGroupChats.getState().disbandRoom(stableTarget)
    if (!res.ok) {
      throw new Error(res.message)
    }
    setDisbandDialogOpen(false)
  }, [stableTarget, canDisband])

  const canDropFiles = canUploadAttachment && !pendingSend

  const hasFileTransfer = (dataTransfer: DataTransfer | null | undefined): boolean => {
    if (!dataTransfer) return false
    const types = dataTransfer.types
    if (types) {
      for (let i = 0; i < types.length; i++) {
        if (types[i] === 'Files') return true
      }
    }
    return Boolean(dataTransfer.files?.length)
  }

  useEffect(() => {
    if (!canDropFiles) {
      dragDepthRef.current = 0
      setDragActive(false)
    }
  }, [canDropFiles])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const resetDrag = () => {
      dragDepthRef.current = 0
      setDragActive(false)
    }
    window.addEventListener('dragend', resetDrag)
    window.addEventListener('drop', resetDrag)
    window.addEventListener('blur', resetDrag)
    return () => {
      window.removeEventListener('dragend', resetDrag)
      window.removeEventListener('drop', resetDrag)
      window.removeEventListener('blur', resetDrag)
    }
  }, [])

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!canDropFiles || !hasFileTransfer(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setDragActive(true)
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canDropFiles || !hasFileTransfer(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!canDropFiles) {
      dragDepthRef.current = 0
      setDragActive(false)
      return
    }
    if (dragDepthRef.current === 0) return
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragActive(false)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0
    setDragActive(false)
    if (!canDropFiles) return
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (!files.length) return
    event.preventDefault()
    handleAddFiles(files)
  }

  const visibleSnapshotError =
    snapshot?.error && snapshot.error !== dismissedSnapshotError ? snapshot.error : undefined
  const bannerError = actionError || visibleSnapshotError

  const hasMoreMenu = !isClassic && (canUpdateMembers || canDisband)
  const statusSummaryText = liveSummary.needsAttention
    ? t('待审批')
    : isWorking
      ? liveSummary.activeMembers > 0
        ? t('{count} 人工作中', { count: liveSummary.activeMembers })
        : t('讨论中')
      : liveSummary.failed
        ? t('有失败任务')
        : undefined

  return (
    <div
      data-group-chat-area={room.roomId}
      data-group-classic={isClassic ? 'true' : 'false'}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-main"
    >
      <PaneHeader className="justify-between gap-2 border-b border-line/70 pr-3">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <div className="no-drag flex min-w-0 items-center gap-1.5">
            {canRename && editingName ? (
              <InlineEdit
                value={room.name}
                maxLength={128}
                label={t('群聊名称')}
                className="h-7 w-52 text-[14px] font-semibold"
                onCommit={(name) => void handleRename(name)}
                onDone={() => setEditingName(false)}
              />
            ) : canRename ? (
              <button
                type="button"
                data-group-rename-btn=""
                onClick={() => setEditingName(true)}
                title={t('点击重命名群聊')}
                className="group/title flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-hover"
              >
                <h1 className="truncate text-[14.5px] leading-5 font-semibold text-ink">
                  {room.name}
                </h1>
                <Pencil
                  className="size-3 shrink-0 text-ink-muted opacity-0 transition-opacity group-hover/title:opacity-100 group-focus-visible/title:opacity-100"
                  aria-hidden
                />
              </button>
            ) : (
              <h1 className="truncate px-1 text-[14.5px] leading-5 font-semibold text-ink">
                {room.name}
              </h1>
            )}
            {isClassic && (
              <span
                data-group-classic-badge=""
                className="shrink-0 rounded-full bg-sunken px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary"
              >
                {t('只读')}
              </span>
            )}
            {isDisbanded && (
              <span
                data-group-disbanded-badge=""
                className="shrink-0 rounded-full bg-status-error/10 px-2 py-0.5 text-[10.5px] font-medium text-status-error-ink"
              >
                {t('已解散')}
              </span>
            )}
          </div>

          <button
            type="button"
            data-group-member-capsule=""
            onClick={toggleInfoPanel}
            aria-expanded={infoOpen}
            title={
              statusSummaryText
                ? t('群聊成员（{count} 人） · {status}', { count: room.members.length, status: statusSummaryText })
                : t('群聊成员（{count} 人）', { count: room.members.length })
            }
            className="no-drag press hidden h-8 max-w-[260px] shrink-0 items-center gap-2 rounded-full bg-composer px-2.5 text-[12px] text-ink-secondary ring-[0.5px] ring-ink/10 shadow-soft transition-colors hover:bg-composer-hover hover:text-ink sm:inline-flex"
          >
            {room.members.length > 0 && (
              <span className="flex shrink-0 items-center -space-x-1.5">
                {room.members.slice(0, 4).map(member => (
                  <span key={member.id} className="rounded-full ring-[1.5px] ring-composer">
                    <HeaderMemberAvatar member={member} bots={bots} accountId={target.accountId} group={target.group} />
                  </span>
                ))}
              </span>
            )}
            <span className="shrink-0 font-medium tabular-nums text-ink">
              {room.members.length === 1 ? t('1 人') : t('{count} 人', { count: room.members.length })}
            </span>
            {statusSummaryText && (
              <span
                data-group-header-status=""
                className={cn(
                  'inline-flex min-w-0 items-center gap-1 truncate text-[11.5px]',
                  liveSummary.needsAttention
                    ? 'text-status-attention-ink'
                    : liveSummary.failed && !isWorking
                      ? 'text-status-error-ink'
                      : 'text-accent-600'
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    'size-1.5 shrink-0 rounded-full',
                    liveSummary.needsAttention
                      ? 'bg-status-attention'
                      : liveSummary.failed && !isWorking
                        ? 'bg-status-error'
                        : 'bg-accent-500 motion-safe:animate-pulse'
                  )}
                />
                <span className="truncate">{statusSummaryText}</span>
              </span>
            )}
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {showTopStop && (
            <Button
              size="sm"
              variant="secondary"
              data-group-stop-btn=""
              disabled={busyActionKey === 'stop'}
              onClick={() => void handleStop()}
              title={t('停止当前讨论 (Esc)')}
            >
              <Square className="size-3 fill-current" aria-hidden />
              {busyActionKey === 'stop' ? t('停止中…') : t('停止')}
            </Button>
          )}
          {!isClassic && (
            <IconButton
              label={t('刷新群聊')}
              size="sm"
              disabled={Boolean(snapshot?.refreshing)}
              onClick={() => void handleManualRefresh()}
            >
              <RefreshCw className={cn(snapshot?.refreshing && 'motion-safe:animate-spin')} />
            </IconButton>
          )}
          <IconButton
            label={infoOpen ? t('隐藏群聊详情') : t('显示群聊详情')}
            active={infoOpen}
            size="sm"
            shortcut={shortcutLabel('I')}
            onClick={toggleInfoPanel}
          >
            <ArkDrawerToggleSvg active={infoOpen} />
          </IconButton>
          {hasMoreMenu && (
            <Menu>
              <MenuTrigger asChild>
                <IconButton label={t('更多群聊操作')} size="sm">
                  <Ellipsis />
                </IconButton>
              </MenuTrigger>
              <MenuContent align="end">
                {canUpdateMembers && (
                  <MenuItem
                    disabled={isWorking}
                    hint={isWorking ? t('讨论中') : undefined}
                    onSelect={openMembersDialog}
                  >
                    <Users aria-hidden />
                    {t('管理成员')}
                  </MenuItem>
                )}
                {canUpdateMembers && canDisband && <MenuSeparator />}
                {canDisband && (
                  <MenuItem danger onSelect={() => setDisbandDialogOpen(true)}>
                    <Trash2 aria-hidden />
                    {t('解散群聊')}
                  </MenuItem>
                )}
              </MenuContent>
            </Menu>
          )}
        </div>
      </PaneHeader>

      {bannerError && (
        <div
          role="alert"
          data-group-error-banner=""
          className="mx-4 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-error/25 bg-surface px-3 py-2 text-[12.5px] shadow-soft sm:mx-6"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 text-status-error-ink">
            <AlertCircle className="size-4 shrink-0 text-status-error" aria-hidden />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{localizeText(bannerError)}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {!isClassic && visibleSnapshotError && !actionError && (
              <Button size="sm" variant="secondary" onClick={() => void handleManualRefresh()}>
                {t('重试')}
              </Button>
            )}
            <IconButton
              size="sm"
              label={t('关闭错误提示')}
              onClick={() => {
                if (actionError) setActionError(undefined)
                else if (visibleSnapshotError) setDismissedSnapshotError(visibleSnapshotError)
              }}
            >
              <X aria-hidden />
            </IconButton>
          </div>
        </div>
      )}

      {!isClassic && snapshot?.loading && events.length === 0 ? (
        <div
          role="status"
          data-group-loading=""
          className="flex min-h-0 flex-1 items-center justify-center gap-2 text-[13px] text-ink-secondary"
        >
          <Loader2 className="size-4 animate-spin" aria-hidden />
          <span>{t('正在加载群聊消息…')}</span>
        </div>
      ) : (
        <GroupMessageFeed
          room={room}
          group={stableTarget.group}
          events={events}
          bots={bots}
          driverStatus={driverStatus}
          leadMemberId={context?.leadMemberId}
          hasMore={!isClassic && Boolean(snapshot?.hasMore)}
          loadingMore={loadingMore}
          classic={isClassic}
          canStop={canStop}
          canContinue={canContinue}
          canApprove={canApprove}
          canRetry={canRetry}
          busyActionKey={busyActionKey}
          scrollToBottomSignal={scrollToBottomSignal}
          onLoadMore={handleLoadMore}
          onReply={canSend && !pendingSend ? handleReply : undefined}
          onContinue={handleContinue}
          onStop={handleStop}
          onApprove={handleApprove}
          onRetryTask={handleRetryTask}
          onDownloadAttachment={canDownloadAttachment ? handleDownloadAttachment : undefined}
        />
      )}

      <GroupComposer
        room={room}
        group={stableTarget.group}
        bots={bots}
        value={draft?.text ?? ''}
        onChange={text => editDraft(stableTarget, current => {
          const reply = current.replyTo
          // Once edited, the mention belongs to the user even if later retyped.
          const replyTo = reply?.autoMention && !text.startsWith(`@${reply.handle} `)
            ? { ...reply, autoMention: false } : reply
          return { ...current, text, replyTo, error: undefined }
        })}
        classic={isClassic}
        disbanded={isDisbanded}
        canSend={canSend}
        canUploadAttachment={canUploadAttachment}
        working={isWorking}
        stopping={busyActionKey === 'stop'}
        pendingSend={pendingSend}
        replyTo={draft?.replyTo}
        onClearReply={() => editDraft(stableTarget, current => ({
          ...current, text: withoutAutoMention(current), replyTo: undefined
        }))}
        attachments={draft?.attachments ?? []}
        onAddFiles={canUploadAttachment ? handleAddFiles : undefined}
        onRemoveAttachment={handleRemoveAttachment}
        onSend={() => handleSend()}
        onRetryPending={pendingSend ? () => handleSend(pendingSend.eventId) : undefined}
        onDiscardPending={pendingSend ? handleDiscardPending : undefined}
        onStop={canStop ? () => void handleStop() : undefined}
        error={draft?.error}
      />

      {dragActive && canDropFiles && (
        <div
          aria-hidden
          data-group-drop-overlay=""
          className="pointer-events-none absolute inset-3 z-30 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-accent-500/60 bg-main/85 backdrop-blur-xs"
        >
          <Upload className="size-7 text-accent-600" />
          <p className="text-[13.5px] font-medium text-ink">{t('松开即可上传附件到当前群聊')}</p>
          <p className="text-[12px] text-ink-muted">{t('单个文件不超过 15 MB')}</p>
        </div>
      )}

      {(canUpdateMembers || membersDialogOpen) && (
        <GroupMembersDialog
          open={membersDialogOpen}
          onOpenChange={setMembersDialogOpen}
          room={room}
          group={stableTarget.group}
          seatableProfiles={capabilities?.seatableProfiles ?? []}
          bots={bots}
          busy={isWorking}
          disabledReason={!canUpdateMembers
            ? t('当前账号暂时无法编辑成员，请确认群聊权限后重试。')
            : isWorking ? t('讨论进行中，结束后可调整成员') : undefined}
          onSubmit={handleUpdateMembers}
        />
      )}

      {canDisband && (
        <GroupDisbandDialog
          open={disbandDialogOpen}
          onOpenChange={setDisbandDialogOpen}
          roomName={room.name}
          onConfirm={handleDisband}
        />
      )}
    </div>
  )
}
