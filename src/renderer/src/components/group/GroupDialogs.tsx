import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, Lock, Search } from 'lucide-react'
import type { HermesGroupChat, HermesGroupChatMember, HermesGroupChatMemberTarget } from '@shared/ipc'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Field, TextInput } from '@/components/ui/Field'
import { Select } from '@/components/ui/Select'
import { cn } from '@/lib/cn'
import { initials } from '@/lib/format'
import { localizeText, t as translateStatic } from '@/lib/i18n'
import type { Bot } from '@/types'
import {
  findBotByProfile,
  MAX_GROUP_MEMBERS,
  memberHandleOf,
  MIN_GROUP_MEMBERS,
  RESERVED_GROUP_HANDLES,
  useGroupT
} from './groupFormat'

const CONTROL_CHARS = /[\x00-\x1f\x7f]/

export interface GroupGatewayOption {
  accountId: string
  group?: string
  label: string
  description?: string
  profile?: string
  seatableProfiles: string[]
  disabled?: boolean
}

export interface CreateGroupChatMemberDraft {
  memberId: string
  profile: string
  handle: string
  displayName?: string
}

export interface GroupMemberUpdateDraft {
  memberId: string
  profile?: string
  handle: string
  displayName?: string
  target?: HermesGroupChatMemberTarget
}

/** Sanitize and deduplicate handles when creating a room from selected profile names. */
export function buildCreateMembersFromProfiles(
  selectedProfiles: readonly string[],
  bots: readonly Bot[],
  accountId?: string,
  group?: string
): CreateGroupChatMemberDraft[] {
  const usedHandles = new Set<string>()
  const usedIds = new Set<string>()
  return selectedProfiles.map((profile, idx) => {
    const cleanProfile = profile.trim()
    const bot = findBotByProfile(cleanProfile, bots, accountId, group)
    let baseHandle = cleanProfile.replace(/^@+/, '').replace(/\s+/g, '-')
    if (!baseHandle || CONTROL_CHARS.test(baseHandle) || RESERVED_GROUP_HANDLES.has(baseHandle.toLowerCase())) {
      baseHandle = `bot-${idx + 1}`
    }
    let handle = baseHandle
    let suffix = 2
    while (usedHandles.has(handle.toLowerCase()) || RESERVED_GROUP_HANDLES.has(handle.toLowerCase())) {
      handle = `${baseHandle}-${suffix++}`
    }
    usedHandles.add(handle.toLowerCase())

    let memberId = cleanProfile || `member-${idx + 1}`
    let idSuffix = 2
    while (usedIds.has(memberId.toLowerCase())) {
      memberId = `${cleanProfile || 'member'}-${idSuffix++}`
    }
    usedIds.add(memberId.toLowerCase())

    const displayName = bot?.name?.trim()
    return {
      memberId,
      profile: cleanProfile,
      handle,
      ...(displayName ? { displayName } : {})
    }
  })
}

/** Pure validation for CreateGroupChatDialog draft state. */
export function validateGroupCreateSelection(input: {
  accountId?: string
  name: string
  selectedProfiles: readonly string[]
}): string | null {
  if (!input.accountId?.trim()) {
    return translateStatic('请先选择可用的网关。')
  }
  const cleanName = input.name.trim()
  if (!cleanName) {
    return translateStatic('请输入群聊名称。')
  }
  if (cleanName.length > 128 || CONTROL_CHARS.test(cleanName)) {
    return translateStatic('群聊名称无效，请控制在 128 字以内且不要包含控制字符。')
  }
  if (input.selectedProfiles.length < MIN_GROUP_MEMBERS) {
    return translateStatic('请至少选择 {min} 位群聊成员（最多 {max} 位）。', { min: MIN_GROUP_MEMBERS, max: MAX_GROUP_MEMBERS })
  }
  if (input.selectedProfiles.length > MAX_GROUP_MEMBERS) {
    return translateStatic('最多只能选择 {max} 位群聊成员。', { max: MAX_GROUP_MEMBERS })
  }
  return null
}

/** Pure validation for GroupMembersDialog draft state. */
export function validateGroupMembersDraft(
  members: readonly GroupMemberUpdateDraft[]
): string | null {
  if (members.length < MIN_GROUP_MEMBERS || members.length > MAX_GROUP_MEMBERS) {
    return translateStatic('群聊成员数量须为 {min}–{max} 人。', { min: MIN_GROUP_MEMBERS, max: MAX_GROUP_MEMBERS })
  }
  const seenHandles = new Set<string>()
  for (const member of members) {
    const handle = member.handle.trim()
    if (!handle) {
      return translateStatic('成员「{name}」的代号不能为空。', { name: member.displayName || member.memberId })
    }
    if (handle.length > 64 || /\s/.test(handle) || handle.startsWith('@') || CONTROL_CHARS.test(handle)) {
      return translateStatic('成员代号「{handle}」不能包含空格、@ 前缀或控制字符。', { handle })
    }
    const key = handle.toLowerCase()
    if (RESERVED_GROUP_HANDLES.has(key)) {
      return translateStatic('成员代号不能使用保留词「{handle}」。', { handle })
    }
    if (seenHandles.has(key)) {
      return translateStatic('成员代号「@{handle}」重复，请保持唯一。', { handle })
    }
    seenHandles.add(key)
    const isPeer = member.target?.kind === 'peer'
    if (!isPeer && !member.profile?.trim() && !member.target?.profile?.trim()) {
      return translateStatic('本地成员「{name}」缺少所属 Profile。', { name: member.displayName || member.memberId })
    }
  }
  return null
}

export interface CreateGroupChatDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  gateways: GroupGatewayOption[]
  defaultAccountId?: string
  bots: Bot[]
  loading?: boolean
  loadError?: string
  onSubmit: (input: {
    accountId: string
    profile?: string
    name: string
    members: CreateGroupChatMemberDraft[]
  }) => Promise<void> | void
}

export function CreateGroupChatDialog({
  open,
  onOpenChange,
  gateways,
  defaultAccountId,
  bots,
  loading = false,
  loadError,
  onSubmit
}: CreateGroupChatDialogProps) {
  const t = useGroupT()
  const formId = useId()
  const nameInputId = useId()
  const initialGatewayId = useMemo(
    () =>
      (defaultAccountId && gateways.some(g => g.accountId === defaultAccountId)
        ? defaultAccountId
        : gateways.find(g => !g.disabled)?.accountId ?? gateways[0]?.accountId ?? ''),
    [defaultAccountId, gateways]
  )

  const [accountId, setAccountId] = useState(initialGatewayId)
  const [name, setName] = useState('')
  const [query, setQuery] = useState('')
  const [selectedProfiles, setSelectedProfiles] = useState<string[]>([])
  const [error, setError] = useState<string>()
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const prevOpenRef = useRef(open)

  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setAccountId(initialGatewayId)
      setName('')
      setQuery('')
      setSelectedProfiles([])
      setError(undefined)
      setSubmitting(false)
      submittingRef.current = false
    }
    prevOpenRef.current = open
  }, [open, initialGatewayId])

  useEffect(() => {
    if (!accountId && initialGatewayId) {
      setAccountId(initialGatewayId)
    }
  }, [accountId, initialGatewayId])

  const selectedGateway = gateways.find(g => g.accountId === accountId)
  const seatableProfiles = selectedGateway?.seatableProfiles ?? []
  const selectedSet = useMemo(() => new Set(selectedProfiles), [selectedProfiles])

  const filteredProfiles = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return seatableProfiles
    return seatableProfiles.filter(profile => {
      const bot = findBotByProfile(profile, bots, accountId, selectedGateway?.group)
      return (
        profile.toLowerCase().includes(needle) ||
        (bot?.name.toLowerCase().includes(needle) ?? false)
      )
    })
  }, [seatableProfiles, query, bots, accountId, selectedGateway?.group])

  const validationError = validateGroupCreateSelection({
    accountId: selectedGateway && !selectedGateway.disabled ? selectedGateway.accountId : '',
    name,
    selectedProfiles
  })

  const toggleProfile = (profile: string) => {
    if (submitting) return
    setError(undefined)
    setSelectedProfiles(prev => {
      if (prev.includes(profile)) {
        return prev.filter(item => item !== profile)
      }
      if (prev.length >= MAX_GROUP_MEMBERS) {
        setError(t('最多只能选择 {max} 位群聊成员。', { max: MAX_GROUP_MEMBERS }))
        return prev
      }
      return [...prev, profile]
    })
  }

  const handleSubmit = async () => {
    if (submittingRef.current || loading) return
    const check = validateGroupCreateSelection({
      accountId: selectedGateway && !selectedGateway.disabled ? selectedGateway.accountId : '',
      name,
      selectedProfiles
    })
    if (check) {
      setError(check)
      return
    }
    if (!selectedGateway) return

    submittingRef.current = true
    setSubmitting(true)
    setError(undefined)
    try {
      const members = buildCreateMembersFromProfiles(
        selectedProfiles,
        bots,
        selectedGateway.accountId,
        selectedGateway.group
      )
      await Promise.resolve(
        onSubmit({
          accountId: selectedGateway.accountId,
          profile: selectedGateway.profile,
          name: name.trim(),
          members
        })
      )
    } catch (err) {
      setError(err instanceof Error ? localizeText(err.message) : t('创建群聊失败，请重试。'))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  const countOutOfRange =
    selectedProfiles.length < MIN_GROUP_MEMBERS || selectedProfiles.length > MAX_GROUP_MEMBERS

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!next && submittingRef.current) return
        onOpenChange(next)
      }}
      title={t('新建群聊')}
      description={t('选择网关、填写群聊名称，并勾选 2–6 位成员加入群聊。')}
      className="max-w-[460px]"
      footer={
        <>
          <Button
            size="sm"
            variant="secondary"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            {t('取消')}
          </Button>
          <Button
            type="submit"
            form={formId}
            size="sm"
            variant="primary"
            disabled={submitting || loading || Boolean(validationError)}
          >
            {submitting ? t('正在创建…') : t('创建群聊')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={event => {
          event.preventDefault()
          void handleSubmit()
        }}
      >
        {gateways.length > 1 ? (
          <Field label={t('所属网关')}>
            <Select
              aria-label={t('选择群聊所属网关')}
              value={accountId}
              onValueChange={nextId => {
                setAccountId(nextId)
                setSelectedProfiles([])
                setError(undefined)
              }}
              disabled={submitting || loading}
              options={gateways.map(gw => ({
                value: gw.accountId,
                label: gw.label,
                description: gw.description,
                disabled: gw.disabled
              }))}
            />
          </Field>
        ) : selectedGateway ? (
          <p className="text-[12px] text-ink-secondary [overflow-wrap:anywhere]">
            {t('网关：{label}', { label: selectedGateway.label })}
            {selectedGateway.description ? ` · ${selectedGateway.description}` : ''}
          </p>
        ) : !loading ? (
          <p role="status" className="text-[13px] text-ink-secondary">
            {t('暂无支持群聊的可用网关。')}
          </p>
        ) : null}

        <Field label={t('群聊名称')} htmlFor={nameInputId}>
          <TextInput
            id={nameInputId}
            autoFocus
            value={name}
            maxLength={128}
            disabled={submitting || loading}
            placeholder={t('例如：架构评审组')}
            onChange={event => {
              setName(event.target.value)
              setError(undefined)
            }}
          />
        </Field>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-ui font-medium text-ink">{t('选择成员')}</span>
            <span
              data-group-member-count=""
              className={cn(
                'text-[12px] tabular-nums',
                countOutOfRange ? 'text-ink-muted' : 'text-status-online-ink font-medium'
              )}
            >
              {t('已选 {count} / {min}–{max} 人', { count: selectedProfiles.length, min: MIN_GROUP_MEMBERS, max: MAX_GROUP_MEMBERS })}
            </span>
          </div>

          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted"
              aria-hidden
            />
            <input
              type="search"
              value={query}
              disabled={submitting || loading}
              onChange={event => setQuery(event.target.value)}
              placeholder={t('搜索 Bot 或 Profile…')}
              aria-label={t('搜索可选群聊成员')}
              className="h-8 w-full rounded-lg border border-line-strong bg-surface pr-3 pl-8 text-[13px] text-ink shadow-soft outline-none placeholder:text-ink-muted focus:border-accent-500"
            />
          </div>

          {loading ? (
            <p className="py-4 text-center text-[12.5px] text-ink-muted">{t('正在读取可用成员…')}</p>
          ) : seatableProfiles.length === 0 ? (
            <p className="rounded-xl border border-line bg-sunken/40 px-3 py-4 text-center text-[12.5px] text-ink-muted">
              {t('当前网关没有可入座的 Bot Profile。')}
            </p>
          ) : filteredProfiles.length === 0 ? (
            <p className="py-4 text-center text-[12.5px] text-ink-muted">{t('没有匹配的成员')}</p>
          ) : (
            <ul
              aria-label={t('可选群聊成员列表')}
              className="max-h-56 space-y-1 overflow-y-auto rounded-xl border border-line bg-surface p-1.5"
            >
              {filteredProfiles.map(profile => {
                const bot = findBotByProfile(profile, bots, accountId, selectedGateway?.group)
                const checked = selectedSet.has(profile)
                const atMax = !checked && selectedProfiles.length >= MAX_GROUP_MEMBERS
                const displayName = bot?.name || profile
                return (
                  <li key={profile}>
                    <label
                      className={cn(
                        'flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-hover',
                        checked && 'bg-accent-50/60',
                        (submitting || atMax) && 'cursor-not-allowed opacity-55'
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={submitting || atMax}
                        onChange={() => toggleProfile(profile)}
                        className="sr-only"
                      />
                      <span
                        aria-hidden
                        className={cn(
                          'grid size-4 shrink-0 place-items-center rounded border transition-colors',
                          checked
                            ? 'border-accent-600 bg-accent-600 text-white'
                            : 'border-line-strong bg-main'
                        )}
                      >
                        {checked && <Check className="size-3" strokeWidth={2.5} />}
                      </span>
                      {bot ? (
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
                      ) : (
                        <span
                          aria-hidden
                          className="grid size-6 shrink-0 place-items-center rounded-full bg-sunken text-[10px] font-semibold text-ink-secondary ring-1 ring-line"
                        >
                          {initials(displayName)}
                        </span>
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium text-ink">
                          {displayName}
                        </span>
                        <span className="block truncate font-mono text-[11px] text-ink-muted">
                          @{profile}
                        </span>
                      </span>
                    </label>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        {(loadError || error) && (
          <p role="alert" data-group-dialog-error="" className="text-[12.5px] text-status-error [overflow-wrap:anywhere]">
            {localizeText((error || loadError)!)}
          </p>
        )}
      </form>
    </Dialog>
  )
}

export interface GroupMembersDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  room: HermesGroupChat
  group?: string
  seatableProfiles: string[]
  bots: Bot[]
  busy?: boolean
  disabledReason?: string
  onSubmit: (members: GroupMemberUpdateDraft[], expectedRevision: number) => Promise<void> | void
}

function memberToUpdateDraft(member: HermesGroupChatMember): GroupMemberUpdateDraft {
  return {
    memberId: member.id,
    profile: member.profile,
    handle: memberHandleOf(member),
    ...(member.displayName !== undefined ? { displayName: member.displayName } : {}),
    ...(member.target ? { target: member.target } : {})
  }
}

export function GroupMembersDialog({
  open,
  onOpenChange,
  room,
  group,
  seatableProfiles,
  bots,
  busy = false,
  disabledReason,
  onSubmit
}: GroupMembersDialogProps) {
  const t = useGroupT()
  const formId = useId()
  // An edit is based on the revision seen when the dialog opened. A background
  // refresh may replace room while the user is still choosing members.
  const [baseRoom, setBaseRoom] = useState(room)
  const [drafts, setDrafts] = useState<GroupMemberUpdateDraft[]>(() =>
    room.members.map(memberToUpdateDraft)
  )
  const [query, setQuery] = useState('')
  const [error, setError] = useState<string>()
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const prevOpenRef = useRef(open)

  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setBaseRoom(room)
      setDrafts(room.members.map(memberToUpdateDraft))
      setQuery('')
      setError(undefined)
      setSubmitting(false)
      submittingRef.current = false
    }
    prevOpenRef.current = open
  }, [open, room])

  const changed = baseRoom.revision !== room.revision ||
    JSON.stringify(baseRoom.members.map(memberToUpdateDraft)) !== JSON.stringify(room.members.map(memberToUpdateDraft))
  const editDisabled = busy || Boolean(disabledReason) || submitting || changed

  const initialMemberIds = useMemo(
    () => new Set(room.members.map(member => member.id)),
    [room.members]
  )
  const initialLocalDraftByProfile = useMemo(() => {
    const map = new Map<string, GroupMemberUpdateDraft>()
    for (const member of room.members) {
      if (member.target?.kind === 'peer') continue
      const key = member.profile || (member.target?.kind === 'local' ? member.target.profile : undefined)
      if (key) map.set(key, memberToUpdateDraft(member))
    }
    return map
  }, [room.members])

  const peerDrafts = useMemo(
    () => drafts.filter(item => item.target?.kind === 'peer'),
    [drafts]
  )
  const localDraftByProfile = useMemo(() => {
    const map = new Map<string, GroupMemberUpdateDraft>()
    for (const item of drafts) {
      if (item.target?.kind === 'peer') continue
      const key = item.profile || item.target?.profile
      if (key) map.set(key, item)
    }
    return map
  }, [drafts])

  // Union of seatable profiles + any initially or currently seated local member profiles.
  const allLocalProfiles = useMemo(() => {
    const set = new Set<string>(seatableProfiles)
    for (const profile of initialLocalDraftByProfile.keys()) {
      set.add(profile)
    }
    for (const item of drafts) {
      if (item.target?.kind === 'peer') continue
      const profile = item.profile || item.target?.profile
      if (profile) {
        set.add(profile)
      }
    }
    return [...set]
  }, [seatableProfiles, initialLocalDraftByProfile, drafts])

  const filteredLocalProfiles = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return allLocalProfiles
    return allLocalProfiles.filter(profile => {
      const bot = findBotByProfile(profile, bots, undefined, group)
      const draft = localDraftByProfile.get(profile) ?? initialLocalDraftByProfile.get(profile)
      return (
        profile.toLowerCase().includes(needle) ||
        (bot?.name.toLowerCase().includes(needle) ?? false) ||
        (draft?.handle.toLowerCase().includes(needle) ?? false)
      )
    })
  }, [allLocalProfiles, query, bots, group, localDraftByProfile, initialLocalDraftByProfile])

  const validationError = useMemo(() => validateGroupMembersDraft(drafts), [drafts, t])

  const toggleLocalProfile = (profile: string) => {
    if (editDisabled) return
    setError(undefined)
    const existing = localDraftByProfile.get(profile)
    if (existing) {
      setDrafts(prev => prev.filter(item => item !== existing))
      return
    }
    if (drafts.length >= MAX_GROUP_MEMBERS) {
      setError(t('群聊成员最多为 {max} 人。', { max: MAX_GROUP_MEMBERS }))
      return
    }
    const originalSeat = initialLocalDraftByProfile.get(profile)
    if (originalSeat) {
      setDrafts(prev => [...prev, originalSeat])
      return
    }
    const bot = findBotByProfile(profile, bots, undefined, group)
    const usedHandles = new Set([
      ...drafts.map(d => d.handle.trim().toLowerCase()),
      ...room.members.map(m => memberHandleOf(m).toLowerCase()).filter(Boolean)
    ])
    const usedIds = new Set([
      ...drafts.map(d => d.memberId.toLowerCase()),
      ...room.members.map(m => m.id.toLowerCase())
    ])
    let baseHandle = profile.trim().replace(/^@+/, '').replace(/\s+/g, '-')
    if (!baseHandle || RESERVED_GROUP_HANDLES.has(baseHandle.toLowerCase())) {
      baseHandle = 'member'
    }
    let handle = baseHandle
    let suffix = 2
    while (usedHandles.has(handle.toLowerCase()) || RESERVED_GROUP_HANDLES.has(handle.toLowerCase())) {
      handle = `${baseHandle}-${suffix++}`
    }
    let memberId = profile
    let idSuffix = 2
    while (usedIds.has(memberId.toLowerCase())) {
      memberId = `${profile}-${idSuffix++}`
    }
    const botDisplayName = bot?.name?.trim()
    setDrafts(prev => [
      ...prev,
      {
        memberId,
        profile,
        handle,
        ...(botDisplayName ? { displayName: botDisplayName } : {}),
        target: { kind: 'local', profile }
      }
    ])
  }

  const updateHandle = (memberId: string, nextHandle: string) => {
    if (editDisabled || initialMemberIds.has(memberId)) return
    setError(undefined)
    setDrafts(prev =>
      prev.map(item =>
        item.memberId === memberId && item.target?.kind !== 'peer'
          ? { ...item, handle: nextHandle }
          : item
      )
    )
  }

  const handleSubmit = async () => {
    if (submittingRef.current || editDisabled) return
    const check = validateGroupMembersDraft(drafts)
    if (check) {
      setError(check)
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    setError(undefined)
    try {
      await Promise.resolve(
        onSubmit(
          drafts.map(item => ({
            ...item,
            handle: item.handle.trim()
          })),
          baseRoom.revision ?? 0
        )
      )
    } catch (err) {
      setError(err instanceof Error ? localizeText(err.message) : t('保存成员变更失败，请重试。'))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!next && submittingRef.current) return
        onOpenChange(next)
      }}
      title={t('编辑群聊成员')}
      description={t('增减群聊本地成员或调整 @代号（须保持 2–6 人且代号唯一）。')}
      className="max-w-[500px]"
      footer={
        <>
          <Button
            size="sm"
            variant="secondary"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            {t('取消')}
          </Button>
          <Button
            type="submit"
            form={formId}
            size="sm"
            variant="primary"
            disabled={editDisabled || Boolean(validationError)}
          >
            {submitting ? t('正在保存…') : t('保存成员')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-3.5"
        onSubmit={event => {
          event.preventDefault()
          void handleSubmit()
        }}
      >
        {changed && !submitting && (
          <p role="alert" className="text-[12.5px] text-status-error">
            {t('群聊信息已更新。请取消后重新打开成员列表，核对最新成员再保存。')}
          </p>
        )}
        {(busy || disabledReason) && (
          <p
            role="status"
            data-group-members-busy-notice=""
            className="rounded-xl border border-line bg-sunken/60 px-3 py-2 text-[12.5px] text-ink-secondary"
          >
            {disabledReason ? localizeText(disabledReason) : t('群聊正在讨论中，请等待空闲或停止讨论后再编辑成员。')}
          </p>
        )}

        <div className="flex items-center justify-between text-[12.5px]">
          <span className="font-medium text-ink">
            {t('成员总数：{count} / {min}–{max} 人', { count: drafts.length, min: MIN_GROUP_MEMBERS, max: MAX_GROUP_MEMBERS })}
          </span>
          {peerDrafts.length > 0 && (
            <span className="text-[11.5px] text-ink-muted">
              {peerDrafts.length === 1
                ? t('含 1 位远程节点成员（已锁定）')
                : t('含 {count} 位远程节点成员（已锁定）', { count: peerDrafts.length })}
            </span>
          )}
        </div>

        {peerDrafts.length > 0 && (
          <div className="space-y-1">
            <p className="text-[11.5px] font-medium text-ink-secondary">{t('远程节点成员（不可修改）')}</p>
            <ul className="space-y-1 rounded-xl border border-line bg-sunken/35 p-1.5">
              {peerDrafts.map(member => (
                <li
                  key={member.memberId}
                  data-group-peer-member={member.memberId}
                  className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 opacity-80"
                >
                  <input
                    type="checkbox"
                    checked
                    readOnly
                    disabled
                    aria-label={t('{name}（远程节点不可修改）', { name: member.displayName || member.memberId })}
                    className="sr-only"
                  />
                  <span
                    aria-hidden
                    className="grid size-4 shrink-0 place-items-center rounded border border-line-strong bg-sunken text-ink-muted"
                  >
                    <Lock className="size-2.5" />
                  </span>
                  <span
                    aria-hidden
                    className="grid size-6 shrink-0 place-items-center rounded-full bg-sunken text-[10px] font-semibold text-ink-secondary ring-1 ring-line"
                  >
                    {initials(member.displayName || member.handle)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-ink">
                      {member.displayName || member.memberId}
                    </span>
                    <span className="block truncate font-mono text-[11px] text-ink-muted">
                      @{member.handle}
                    </span>
                  </span>
                  <span className="shrink-0 rounded-full bg-sunken px-2 py-0.5 text-[10.5px] text-ink-muted">
                    {t('远程节点')}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="space-y-1.5">
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted"
              aria-hidden
            />
            <input
              type="search"
              value={query}
              disabled={editDisabled}
              onChange={event => setQuery(event.target.value)}
              placeholder={t('搜索本地成员…')}
              aria-label={t('搜索本地成员')}
              className="h-8 w-full rounded-lg border border-line-strong bg-surface pr-3 pl-8 text-[13px] text-ink shadow-soft outline-none placeholder:text-ink-muted focus:border-accent-500"
            />
          </div>

          <ul
            aria-label={t('本地群聊成员列表')}
            className="max-h-60 space-y-1 overflow-y-auto rounded-xl border border-line bg-surface p-1.5"
          >
            {filteredLocalProfiles.map(profile => {
              const bot = findBotByProfile(profile, bots, undefined, group)
              const draft = localDraftByProfile.get(profile)
              const checked = Boolean(draft)
              const atMax = !checked && drafts.length >= MAX_GROUP_MEMBERS
              const displayName = draft?.displayName || initialLocalDraftByProfile.get(profile)?.displayName || bot?.name || profile
              return (
                <li
                  key={profile}
                  className={cn(
                    'flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors',
                    checked ? 'bg-accent-50/55' : 'hover:bg-hover'
                  )}
                >
                  <label
                    className={cn(
                      'flex min-w-0 flex-1 cursor-pointer items-center gap-2.5',
                      (editDisabled || atMax) && 'cursor-not-allowed opacity-55'
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={editDisabled || atMax}
                      onChange={() => toggleLocalProfile(profile)}
                      className="sr-only"
                    />
                    <span
                      aria-hidden
                      className={cn(
                        'grid size-4 shrink-0 place-items-center rounded border transition-colors',
                        checked
                          ? 'border-accent-600 bg-accent-600 text-white'
                          : 'border-line-strong bg-main'
                      )}
                    >
                      {checked && <Check className="size-3" strokeWidth={2.5} />}
                    </span>
                    {bot ? (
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
                    ) : (
                      <span
                        aria-hidden
                        className="grid size-6 shrink-0 place-items-center rounded-full bg-sunken text-[10px] font-semibold text-ink-secondary ring-1 ring-line"
                      >
                        {initials(displayName)}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                      {displayName}
                    </span>
                  </label>
                  {draft && (() => {
                    const isExistingSeat = initialMemberIds.has(draft.memberId)
                    return (
                      <div
                        className={cn(
                          'flex shrink-0 items-center rounded-md border border-line-strong bg-main px-1.5 py-0.5 text-[12px]',
                          isExistingSeat && 'border-line bg-sunken/70 text-ink-secondary'
                        )}
                        title={isExistingSeat ? t('已有成员的代号不可修改') : undefined}
                      >
                        <span className="text-ink-muted select-none">@</span>
                        <input
                          type="text"
                          value={draft.handle}
                          disabled={editDisabled || isExistingSeat}
                          aria-label={t('{name} 的代号', { name: displayName })}
                          onChange={event => {
                            if (isExistingSeat) return
                            updateHandle(draft.memberId, event.target.value)
                          }}
                          className={cn(
                            'w-24 bg-transparent font-mono text-[12px] text-ink outline-none',
                            isExistingSeat && 'cursor-not-allowed text-ink-secondary'
                          )}
                        />
                      </div>
                    )
                  })()}
                </li>
              )
            })}
          </ul>
        </div>

        {(error || validationError) && (
          <p role="alert" data-group-members-error="" className="text-[12.5px] text-status-error [overflow-wrap:anywhere]">
            {localizeText((error || validationError)!)}
          </p>
        )}
      </form>
    </Dialog>
  )
}

export interface GroupDisbandDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  roomName: string
  onConfirm: () => Promise<void> | void
}

export function GroupDisbandDialog({
  open,
  onOpenChange,
  roomName,
  onConfirm
}: GroupDisbandDialogProps) {
  const t = useGroupT()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const submittingRef = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string>()
  const prevOpenRef = useRef(open)

  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setError(undefined)
      setSubmitting(false)
      submittingRef.current = false
    }
    prevOpenRef.current = open
  }, [open])

  const handleConfirm = async () => {
    if (submittingRef.current) return
    submittingRef.current = true
    setSubmitting(true)
    setError(undefined)
    try {
      await Promise.resolve(onConfirm())
    } catch (err) {
      setError(err instanceof Error ? localizeText(err.message) : t('解散群聊失败，请重试。'))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!next && submittingRef.current) return
        onOpenChange(next)
      }}
      onOpenAutoFocus={event => {
        event.preventDefault()
        cancelRef.current?.focus()
      }}
      title={t('解散群聊「{name}」？', { name: roomName })}
      description={t('解散后将立即停止群内进行中的讨论，群聊无法恢复，仅保留历史只读状态。')}
      showDescription
      className="max-w-[420px]"
      footer={
        <>
          <Button
            ref={cancelRef}
            size="sm"
            variant="secondary"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            {t('取消')}
          </Button>
          <Button
            size="sm"
            variant="danger-confirm"
            disabled={submitting}
            onClick={() => void handleConfirm()}
          >
            {submitting ? t('正在解散…') : t('确认解散')}
          </Button>
        </>
      }
    >
      <div className="rounded-xl border border-status-error/25 bg-status-error/5 px-3 py-2.5 text-[12.5px] leading-5 text-status-error-ink">
        {t('此操作不可撤销。解散后所有成员将不再响应本群消息，也无法重新加入或恢复该群聊。')}
      </div>
      {error && (
        <p role="alert" data-group-disband-error="" className="mt-2.5 text-[12.5px] text-status-error [overflow-wrap:anywhere]">
          {localizeText(error)}
        </p>
      )}
    </Dialog>
  )
}
