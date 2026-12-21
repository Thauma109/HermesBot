import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, Info, Trash2, Users, X } from 'lucide-react'
import type {
  HermesGroupChat,
  HermesGroupChatCapabilities,
  HermesGroupChatMember,
  HermesGroupChatMemberActivity,
  HermesGroupChatRouting
} from '@shared/ipc'
import { Section } from '@/components/info/Section'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { ScrollFade } from '@/components/ui/ScrollFade'
import { Select, type SelectOption } from '@/components/ui/Select'
import { cn } from '@/lib/cn'
import { initials } from '@/lib/format'
import { localizeText } from '@/lib/i18n'
import { shortcutLabel } from '@/lib/shortcuts'
import { useBotStore, type SelectedGroupChat } from '@/store/botStore'
import {
  canUseRoomMethod,
  deriveGroupChatLiveSummary,
  roomCapabilities,
  groupChatKey,
  groupChatDisplayRoom,
  resolveGroupContext,
  type GroupContextDraft,
  useHermesGroupChats
} from '@/store/hermesGroupChats'
import type { Bot } from '@/types'
import {
  GroupDisbandDialog,
  GroupMembersDialog,
  type GroupMemberUpdateDraft
} from './GroupDialogs'
import {
  findBotForGroupMember,
  groupNotesBytes,
  MAX_GROUP_NOTES_BYTES,
  MAX_GROUP_PURPOSE_CHARS,
  memberHandleOf,
  useGroupT
} from './groupFormat'

const MEMBER_STATUS_META: Record<
  HermesGroupChatMemberActivity['status'],
  { label: string; dotClass: string; badgeClass: string }
> = {
  working: {
    label: '工作中',
    dotClass: 'bg-accent-500 motion-safe:animate-pulse',
    badgeClass: 'bg-accent-50 text-accent-600'
  },
  queued: {
    label: '排队中',
    dotClass: 'bg-accent-400',
    badgeClass: 'bg-sunken text-ink-secondary'
  },
  blocked: {
    label: '阻塞',
    dotClass: 'bg-status-attention',
    badgeClass: 'bg-status-attention/12 text-status-attention-ink'
  },
  failed: {
    label: '失败',
    dotClass: 'bg-status-error',
    badgeClass: 'bg-status-error/10 text-status-error-ink'
  },
  idle: {
    label: '空闲',
    dotClass: 'bg-ink-muted/45',
    badgeClass: 'bg-sunken/70 text-ink-muted'
  }
}

function hasCapabilityMethod(capabilities: HermesGroupChatCapabilities | undefined, method: string): boolean {
  return Boolean(capabilities?.methods?.includes(method))
}

function MemberRowAvatar({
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
        size="sm"
        showStatusDot={false}
        isStatic
      />
    )
  }
  return (
    <span
      aria-hidden
      className="grid size-7 shrink-0 place-items-center rounded-full bg-sunken text-[11px] font-semibold text-ink-secondary ring-1 ring-line select-none"
    >
      {initials(member.name || '?')}
    </span>
  )
}

export function GroupChatInfoPanel({ target }: { target: SelectedGroupChat }) {
  const t = useGroupT()
  const key = groupChatKey(target.group, target.profile, target.roomId)
  const purposeInputId = useId()
  const notesInputId = useId()
  const routingSelectId = useId()
  const leadSelectId = useId()

  const snapshot = useHermesGroupChats(s => s.roomsByKey[key])
  const displayRoom = useHermesGroupChats(s => groupChatDisplayRoom(s, target))
  const cachedCapabilities = useHermesGroupChats(
    s => roomCapabilities(s, key, target)
  )

  const bots = useBotStore(s => s.bots)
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
  const capabilities = isClassic ? undefined : cachedCapabilities
  const driverStatus = isClassic ? undefined : snapshot?.state?.driverStatus
  const context = isClassic ? undefined : snapshot?.state?.context ?? undefined

  const liveSummary = useMemo(() => deriveGroupChatLiveSummary(driverStatus), [driverStatus])
  const isWorking = Boolean(driverStatus?.working || liveSummary.working)

  const canUpdateMembers = !isClassic && !isDisbanded && hasCapabilityMethod(capabilities, 'groups.members.update')
  const canUpdateContext = !isClassic && !isDisbanded && hasCapabilityMethod(capabilities, 'groups.context')
  const contextLoaded = Boolean(snapshot?.state)
  const canDisband = !isClassic && !isDisbanded && hasCapabilityMethod(capabilities, 'groups.disband')

  const [draft, setDraft] = useState<GroupContextDraft>({})
  const { current, value, conflicts } = resolveGroupContext(context, draft)
  const { purpose, notes, routing = 'everyone', leadMemberId } = value
  const dirty = Boolean(draft.purpose || draft.notes || draft.route)
  const [saving, setSaving] = useState(false)
  const [saveNotice, setSaveNotice] = useState<string>()
  const [saveError, setSaveError] = useState<string>()
  const [membersDialogOpen, setMembersDialogOpen] = useState(false)
  const [disbandDialogOpen, setDisbandDialogOpen] = useState(false)

  const savingRef = useRef(false)
  const prevKeyRef = useRef(key)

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

  const activeTarget = useRef(stableTarget)
  activeTarget.current = stableTarget
  useEffect(() => {
    setSaving(false)
    savingRef.current = false
    setSaveNotice(undefined)
    setSaveError(undefined)
  }, [stableTarget])

  useEffect(() => {
    if (prevKeyRef.current === key) return
    prevKeyRef.current = key
    setDraft({})
    setMembersDialogOpen(false)
    setDisbandDialogOpen(false)
  }, [key])

  const editText = (field: 'purpose' | 'notes', next: string) => {
    setDraft(prev => ({
      ...prev,
      [field]: next === current[field] ? undefined : { base: prev[field]?.base ?? current[field], value: next }
    }))
    setSaveNotice(undefined)
    setSaveError(undefined)
  }

  const editRoute = (next: HermesGroupChatRouting, lead?: string) => {
    const selection = { routing: next, leadMemberId: next === 'lead' ? lead : undefined }
    setDraft(prev => ({
      ...prev,
      route: next === (current.routing ?? 'everyone') && (next !== 'lead' || lead === current.leadMemberId)
        ? undefined
        : { base: prev.route?.base ?? current, value: selection }
    }))
    setSaveNotice(undefined)
    setSaveError(undefined)
  }

  const resolveConflict = (keepLocal: boolean) => {
    const next = { ...draft }
    for (const field of conflicts) {
      if (!keepLocal) delete next[field]
      else if (field === 'route') next.route = { base: current, value }
      else next[field] = { base: current[field], value: value[field] }
    }
    setDraft(next)
    setSaveError(undefined)
    const fieldId = conflicts[0] === 'purpose' ? purposeInputId : conflicts[0] === 'notes' ? notesInputId : routingSelectId
    if (typeof document !== 'undefined') document.getElementById(fieldId)?.focus()
  }

  useEffect(() => {
    if (!saveNotice) return
    const timer = setTimeout(() => setSaveNotice(undefined), 3_000)
    return () => clearTimeout(timer)
  }, [saveNotice])

  const notesBytes = groupNotesBytes(notes)
  const notesOverLimit = notesBytes > MAX_GROUP_NOTES_BYTES
  const purposeOverLimit = purpose.length > MAX_GROUP_PURPOSE_CHARS

  const showAutoRouting = Boolean(
    driverStatus?.routingModes?.includes('auto') ||
      context?.routing === 'auto' ||
      routing === 'auto'
  )

  const routingOptions = useMemo<SelectOption<HermesGroupChatRouting>[]>(() => {
    const opts: SelectOption<HermesGroupChatRouting>[] = [
      { value: 'everyone', label: t('全员回复'), description: t('群内成员共同响应讨论') },
      { value: 'lead', label: t('主控分工'), description: t('由指定 Lead 统筹分配') }
    ]
    if (showAutoRouting) {
      opts.push({ value: 'auto', label: t('自动路由'), description: t('由驱动自动挑选合适成员') })
    }
    return opts
  }, [showAutoRouting, t])

  const memberOptions = useMemo<SelectOption<string>[]>(
    () =>
      room.members.map(member => {
        const handle = memberHandleOf(member)
        return {
          value: member.id,
          label: member.name,
          description: handle ? `@${handle}` : undefined
        }
      }),
    [room.members]
  )

  const effectiveLeadMemberId = room.members.some(m => m.id === leadMemberId) ? leadMemberId : undefined

  const activityByMember = useMemo(() => {
    const map = new Map<string, HermesGroupChatMemberActivity>()
    for (const item of driverStatus?.memberActivity ?? []) {
      map.set(item.memberId, item)
      if (item.profile) map.set(`profile:${item.profile}`, item)
    }
    return map
  }, [driverStatus?.memberActivity])

  const canSaveContext =
    contextLoaded &&
    dirty &&
    !saving &&
    !conflicts.length &&
    !notesOverLimit &&
    !purposeOverLimit &&
    (routing !== 'lead' || Boolean(effectiveLeadMemberId))

  const handleSaveContext = async () => {
    if (savingRef.current || !canUpdateContext || !canSaveContext) return
    // A poll may finish after React rendered this submit handler.
    const store = useHermesGroupChats.getState()
    const latest = store.roomsByKey[key]?.state
    if (!latest) return
    const merged = resolveGroupContext(latest.context, draft)
    if (merged.conflicts.length) return
    const input = merged.value
    if (draft.purpose) input.purpose = input.purpose.trim()
    if (groupNotesBytes(input.notes) > MAX_GROUP_NOTES_BYTES || input.purpose.length > MAX_GROUP_PURPOSE_CHARS) return

    if (!canUseRoomMethod(stableTarget, 'groups.context')) return
    savingRef.current = true
    setSaving(true)
    setSaveError(undefined)
    setSaveNotice(undefined)
    try {
      const res = await store.updateContext(stableTarget, input)
      if (activeTarget.current !== stableTarget) return
      if (!res.ok) {
        setSaveError(res.message)
        return
      }
      setDraft({})
      setSaveNotice('已保存群聊设置')
    } finally {
      if (activeTarget.current === stableTarget) {
        savingRef.current = false
        setSaving(false)
      }
    }
  }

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

  return (
    <div
      data-group-info-panel={room.roomId}
      className="flex min-h-0 flex-1 flex-col bg-main"
    >
      <PaneHeader className="justify-between border-b border-line/70 pr-3">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-[13.5px] font-semibold text-ink">{t('群聊详情')}</h2>
          {isClassic && (
            <span className="shrink-0 rounded-full bg-sunken px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary">
              {t('只读')}
            </span>
          )}
        </div>
        <IconButton
          label={t('关闭群聊详情')}
          size="sm"
          shortcut={shortcutLabel('I')}
          onClick={toggleInfoPanel}
        >
          <X />
        </IconButton>
      </PaneHeader>

      <ScrollFade fadeColor="main" viewportClassName="pb-6">
        <div className="pb-2">
          <Section title={t('群聊成员')} count={room.members.length} defaultOpen>
            {room.members.length === 0 ? (
              <p className="py-1 text-[12px] text-ink-muted">{t('暂无成员信息')}</p>
            ) : (
              <ul className="space-y-2" data-group-info-members="">
                {room.members.map(member => {
                  const handle = memberHandleOf(member)
                  const isLead = Boolean(context?.leadMemberId && context.leadMemberId === member.id)
                  const activity =
                    activityByMember.get(member.id) ??
                    (member.profile ? activityByMember.get(`profile:${member.profile}`) : undefined)
                  const statusKey: HermesGroupChatMemberActivity['status'] = activity?.status ?? 'idle'
                  const statusMeta = MEMBER_STATUS_META[statusKey]

                  return (
                    <li
                      key={member.id}
                      data-group-info-member={member.id}
                      className="flex items-center gap-2.5"
                    >
                      <MemberRowAvatar member={member} bots={bots} accountId={target.accountId} group={target.group} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium text-ink">
                            {member.name}
                          </span>
                          {isLead && (
                            <span
                              data-group-info-lead-badge=""
                              className="shrink-0 rounded-full bg-accent-50 px-1.5 py-px text-[10px] font-medium text-accent-600"
                            >
                              Lead
                            </span>
                          )}
                        </div>
                        {handle && (
                          <p className="truncate font-mono text-[11px] text-ink-muted">
                            @{handle}
                          </p>
                        )}
                      </div>
                      {!isClassic && (
                        <span
                          data-group-member-status={statusKey}
                          className={cn(
                            'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                            statusMeta.badgeClass
                          )}
                        >
                          <span aria-hidden className={cn('size-1.5 rounded-full', statusMeta.dotClass)} />
                          {t(statusMeta.label)}
                        </span>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}

            {canUpdateMembers && (
              <div className="mt-3 space-y-1.5 border-t border-line pt-2.5">
                <Button
                  size="sm"
                  variant="secondary"
                  className="w-full justify-center"
                  data-group-manage-members-btn=""
                  disabled={isWorking}
                  onClick={openMembersDialog}
                >
                  <Users aria-hidden />
                  {t('管理成员')}
                </Button>
                {isWorking && (
                  <p role="status" data-group-members-busy-hint="" className="text-[11.5px] text-ink-muted">
                    {t('讨论进行中，结束后可调整成员')}
                  </p>
                )}
              </div>
            )}
          </Section>

          {canUpdateContext && (
            <Section title={t('群聊设置')} defaultOpen>
              {!contextLoaded ? (
                <p
                  role="status"
                  data-group-context-loading=""
                  className="text-[12px] text-ink-secondary"
                >
                  {snapshot?.loading ? t('正在加载群聊设置…') : t('群聊设置暂未就绪')}
                </p>
              ) : (
              <form
                data-group-context-form=""
                className="space-y-3"
                onSubmit={event => {
                  event.preventDefault()
                  void handleSaveContext()
                }}
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor={purposeInputId} className="text-[12px] font-medium text-ink">
                      {t('群目的')}
                    </label>
                    <span className="text-[11px] text-ink-muted tabular-nums">
                      {purpose.length} / {MAX_GROUP_PURPOSE_CHARS}
                    </span>
                  </div>
                  <textarea
                    id={purposeInputId}
                    data-group-purpose-input=""
                    rows={2}
                    maxLength={MAX_GROUP_PURPOSE_CHARS}
                    value={purpose}
                    disabled={saving}
                    placeholder={t('描述这个群聊的协作目标…')}
                    onChange={event => editText('purpose', event.target.value)}
                    className="block w-full resize-none rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-[12.5px] leading-[18px] text-ink shadow-soft outline-none placeholder:text-ink-muted focus:border-accent-500 disabled:opacity-60"
                  />
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor={notesInputId} className="text-[12px] font-medium text-ink">
                      {t('共享笔记')}
                    </label>
                    <span
                      data-group-notes-bytes=""
                      className={cn(
                        'text-[11px] tabular-nums',
                        notesOverLimit ? 'font-medium text-status-error' : 'text-ink-muted'
                      )}
                    >
                      {notesBytes} / {MAX_GROUP_NOTES_BYTES}
                    </span>
                  </div>
                  <textarea
                    id={notesInputId}
                    data-group-notes-input=""
                    rows={4}
                    value={notes}
                    disabled={saving}
                    aria-invalid={notesOverLimit || undefined}
                    placeholder={t('写入群内所有成员共享的背景约束或备忘…')}
                    onChange={event => editText('notes', event.target.value)}
                    className={cn(
                      'block w-full resize-y rounded-lg border bg-surface px-2.5 py-1.5 text-[12.5px] leading-[18px] text-ink shadow-soft outline-none placeholder:text-ink-muted disabled:opacity-60',
                      notesOverLimit
                        ? 'border-status-error/70 focus:border-status-error'
                        : 'border-line-strong focus:border-accent-500'
                    )}
                  />
                  {notesOverLimit && (
                    <p
                      role="alert"
                      data-group-notes-limit-error=""
                      className="text-[11.5px] text-status-error"
                    >
                      {t('共享笔记已超过 {max} 字节上限，请精简后再保存。', { max: MAX_GROUP_NOTES_BYTES })}
                    </p>
                  )}
                </div>

                <div className="space-y-1">
                  <label htmlFor={routingSelectId} className="block text-[12px] font-medium text-ink">
                    {t('路由模式')}
                  </label>
                  <Select<HermesGroupChatRouting>
                    id={routingSelectId}
                    aria-label={t('路由模式')}
                    size="sm"
                    value={routing}
                    disabled={saving}
                    options={routingOptions}
                    onValueChange={next => editRoute(next, effectiveLeadMemberId ?? room.members[0]?.id)}
                  />
                </div>

                {routing === 'lead' && (
                  <div className="space-y-1">
                    <label htmlFor={leadSelectId} className="block text-[12px] font-medium text-ink">
                      {t('Lead 成员')}
                    </label>
                    <Select<string>
                      id={leadSelectId}
                      aria-label={t('Lead 成员')}
                      size="sm"
                      value={effectiveLeadMemberId ?? ''}
                      disabled={saving || memberOptions.length === 0}
                      placeholder={t('选择主控成员…')}
                      options={memberOptions}
                      onValueChange={next => editRoute('lead', next)}
                    />
                  </div>
                )}

                {routing === 'lead' && !effectiveLeadMemberId && (
                  <p role="alert" className="text-[12px] text-status-error">{t('请重新选择 Lead 成员。')}</p>
                )}

                {conflicts.length > 0 && !saving && (
                  <div data-group-context-conflict="" className="space-y-2">
                    <p role="alert" className="text-[12px] text-status-error">
                      {t('以下设置已在其他地方更新。请选择保留哪一版。')}
                    </p>
                    <div className="max-h-36 overflow-auto whitespace-pre-wrap text-[12px] text-ink-secondary [overflow-wrap:anywhere]">
                      {conflicts.includes('purpose') && <p>{t('最新群目的　{value}', { value: current.purpose || t('（空）') })}</p>}
                      {conflicts.includes('notes') && <p>{t('最新共享笔记　{value}', { value: current.notes || t('（空）') })}</p>}
                      {conflicts.includes('route') && (
                        <p>
                          {t('最新路由　{value}', {
                            value:
                              (routingOptions.find(option => option.value === (current.routing ?? 'everyone'))?.label ?? '') +
                              (current.routing === 'lead'
                                ? ` · ${room.members.find(m => m.id === current.leadMemberId)?.name ?? t('成员已离开')}`
                                : '')
                          })}
                        </p>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" onClick={() => resolveConflict(false)}>{t('使用最新内容')}</Button>
                      <Button size="sm" onClick={() => resolveConflict(true)}>{t('保留我的修改')}</Button>
                    </div>
                  </div>
                )}

                {saveError && (
                  <p role="alert" data-group-context-error="" className="text-[12px] text-status-error [overflow-wrap:anywhere]">
                    {localizeText(saveError)}
                  </p>
                )}

                {saveNotice && !saveError && (
                  <p
                    role="status"
                    data-group-context-saved=""
                    className="flex items-center gap-1 text-[12px] text-status-online-ink"
                  >
                    <Check className="size-3.5 shrink-0" aria-hidden />
                    {t(saveNotice)}
                  </p>
                )}

                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  className="w-full justify-center"
                  data-group-context-save=""
                  disabled={!canSaveContext}
                >
                  {saving ? t('保存中…') : t('保存设置')}
                </Button>
              </form>
              )}
            </Section>
          )}

          {isClassic && (
            <Section title={t('只读说明')} defaultOpen>
              <div
                data-group-info-readonly=""
                className="flex items-start gap-2 text-[12px] leading-[18px] text-ink-secondary"
              >
                <Info className="mt-0.5 size-4 shrink-0 text-ink-muted" aria-hidden />
                <p>
                  {t('该群聊为经典群聊的历史镜像，仅支持查看成员与历史消息，不支持发送消息、修改设置或调整成员。')}
                </p>
              </div>
            </Section>
          )}

          {!isClassic && isDisbanded && (
            <Section title={t('群聊状态')} defaultOpen>
              <p data-group-info-disbanded="" className="text-[12px] leading-[18px] text-ink-secondary">
                {t('该群聊已解散，仅保留历史消息查看。')}
              </p>
            </Section>
          )}

          {canDisband && (
            <Section title={t('危险操作')} defaultOpen>
              <Button
                size="sm"
                variant="danger"
                className="w-full justify-center"
                data-group-disband-btn=""
                onClick={() => setDisbandDialogOpen(true)}
              >
                <Trash2 aria-hidden />
                {t('解散群聊')}
              </Button>
            </Section>
          )}
        </div>
      </ScrollFade>

      {(canUpdateMembers || membersDialogOpen) && (
        <GroupMembersDialog
          open={membersDialogOpen}
          onOpenChange={setMembersDialogOpen}
          room={room}
          group={target.group}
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
