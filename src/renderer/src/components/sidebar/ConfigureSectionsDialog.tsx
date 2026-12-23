import { useEffect, useState } from 'react'
import { Check, Folder, Plus, Trash2, X } from 'lucide-react'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'
import { isDefaultSidebarGroup, isVisibleHermesBot } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotGroup } from '@/types'

interface ConfigureSectionsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

function BotChipAvatar({ bot }: { bot: Bot }) {
  return (
    <BotAvatar
      hermesFace={bot.hermesFace}
      platformId={bot.platformId}
      seed={bot.id}
      avatar={bot.avatar}
      avatarShape={bot.avatarShape}
      avatarColor={bot.avatarColor}
      avatarEyeColor={bot.avatarEyeColor}
      size="xs"
      showStatusDot={false}
      isStatic
    />
  )
}

/**
 * Sidebar Bot section manager with inline Bot assignment and gateway sync.
 */
export function ConfigureSectionsDialog({ open, onOpenChange }: ConfigureSectionsDialogProps) {
  const groups = useBotStore((s) => s.groups)
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const renameGroup = useBotStore((s) => s.renameGroup)
  const removeGroup = useBotStore((s) => s.removeGroup)
  const addGroup = useBotStore((s) => s.addGroup)
  const moveBotToGroup = useBotStore((s) => s.moveBotToGroup)

  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [pickingGroupId, setPickingGroupId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')

  useEffect(() => {
    setDrafts({})
    if (!open) {
      setPickingGroupId(null)
      setCreating(false)
      setNewGroupName('')
    }
  }, [open])

  const openChange = (next: boolean) => {
    if (!next) {
      setDrafts({})
      setPickingGroupId(null)
      setCreating(false)
      setNewGroupName('')
    }
    onOpenChange(next)
  }

  const visibleBots = bots.filter((b) => isVisibleHermesBot(b, accounts))
  const defaultGroup = groups.find(isDefaultSidebarGroup)
  const customGroups = groups.filter((g) => !isDefaultSidebarGroup(g))
  const groupNameById = new Map<string, string>(groups.map((g) => [g.id, g.name]))

  const commitNewGroup = () => {
    const trimmed = newGroupName.trim()
    if (!trimmed) return
    const createdId = addGroup(trimmed)
    setNewGroupName('')
    setCreating(false)
    setPickingGroupId(createdId)
  }

  const renderCustomGroupCard = (group: BotGroup) => {
    const members = visibleBots.filter((b) => b.groupId === group.id)
    const candidates = visibleBots.filter((b) => b.groupId !== group.id)
    const isPicking = pickingGroupId === group.id
    const only = groups.length <= 1

    return (
      <li
        key={group.id}
        className="rounded-2xl border-[0.5px] border-ink/10 bg-surface p-3.5 shadow-[0_1px_2px_rgb(0_0_0/0.03)] transition-colors"
      >
        <div className="flex items-center gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-lg bg-sunken/80 text-ink-secondary">
            <Folder className="size-3.5" aria-hidden />
          </span>
          <input
            value={drafts[group.id] ?? group.name}
            aria-label={`Section name for ${group.name}`}
            maxLength={40}
            onChange={(event) => setDrafts((d) => ({ ...d, [group.id]: event.target.value }))}
            onBlur={() => {
              const next = (drafts[group.id] ?? group.name).trim()
              if (next && next !== group.name) renameGroup(group.id, next)
              setDrafts((d) => {
                if (!(group.id in d)) return d
                const { [group.id]: _drop, ...rest } = d
                return rest
              })
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent?.isComposing || event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
            className="min-w-0 flex-1 rounded-md bg-transparent px-1.5 py-0.5 text-[14px] font-semibold tracking-tight text-ink outline-none transition-colors hover:bg-hover/70 focus:bg-hover"
          />
          <span className="shrink-0 rounded-full bg-sunken/80 px-2 py-0.5 text-[11px] font-medium tabular-nums text-ink-secondary">
            {members.length}
          </span>
          {candidates.length > 0 && (
            <button
              type="button"
              onClick={() => setPickingGroupId(isPicking ? null : group.id)}
              className={cn(
                'inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition-colors',
                isPicking
                  ? 'bg-ink text-main'
                  : 'bg-hover text-ink-secondary hover:bg-active hover:text-ink'
              )}
            >
              {isPicking ? <Check className="size-3" aria-hidden /> : <Plus className="size-3" aria-hidden />}
              {isPicking ? t('完成选择') : t('添加 Bot')}
            </button>
          )}
          <IconButton
            size="sm"
            label={only ? t('Keep at least one section') : members.length > 0 ? t('Bots move to another section') : t('Delete section')}
            disabled={only}
            onClick={() => {
              if (isPicking) setPickingGroupId(null)
              removeGroup(group.id)
              setDrafts((d) => {
                if (!(group.id in d)) return d
                const { [group.id]: _drop, ...rest } = d
                return rest
              })
            }}
          >
            <Trash2 />
          </IconButton>
        </div>

        {/* Members in this group */}
        <div className="mt-2.5">
          {members.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {members.map((bot) => (
                <span
                  key={bot.id}
                  className="inline-flex items-center gap-1.5 rounded-full border-[0.5px] border-ink/10 bg-main py-0.5 pl-1 pr-1.5 text-[12.5px] font-medium text-ink"
                >
                  <BotChipAvatar bot={bot} />
                  <span className="max-w-[136px] truncate">{bot.name}</span>
                  {defaultGroup && (
                    <button
                      type="button"
                      aria-label={t('移出分组')}
                      title={t('移回默认分组')}
                      onClick={() => moveBotToGroup(bot.id, defaultGroup.id)}
                      className="grid size-4 place-items-center rounded-full text-ink-muted transition-colors hover:bg-hover hover:text-ink"
                    >
                      <X className="size-2.5" aria-hidden />
                    </button>
                  )}
                </span>
              ))}
            </div>
          ) : (
            <p className="rounded-xl border border-dashed border-ink/12 bg-main/60 px-3 py-2 text-[12px] text-ink-muted">
              {t('暂无 Bot，点击右上角「添加 Bot」归入后将自动同步到网关')}
            </p>
          )}
        </div>

        {/* Inline Bot picker tray */}
        {isPicking && candidates.length > 0 && (
          <div className="mt-3 border-t-[0.5px] border-ink/8 pt-2.5">
            <p className="mb-2 text-[11.5px] font-medium text-ink-secondary">
              {t('点击 Bot 加入当前分组')}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {candidates.map((bot) => {
                const fromCustom = bot.groupId !== defaultGroup?.id ? groupNameById.get(bot.groupId) : undefined
                return (
                  <button
                    key={bot.id}
                    type="button"
                    onClick={() => moveBotToGroup(bot.id, group.id)}
                    className="inline-flex items-center gap-1.5 rounded-full border-[0.5px] border-ink/12 bg-main py-0.5 pl-1 pr-2.5 text-[12px] text-ink transition-all hover:border-ink/25 hover:bg-hover active:scale-[0.98]"
                  >
                    <BotChipAvatar bot={bot} />
                    <span className="max-w-[120px] truncate font-medium">{bot.name}</span>
                    {fromCustom && (
                      <span className="max-w-[72px] truncate rounded-full bg-sunken px-1.5 py-0.25 text-[10px] text-ink-muted">
                        {fromCustom}
                      </span>
                    )}
                    <Plus className="size-3 text-ink-muted" aria-hidden />
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </li>
    )
  }

  const defaultMembers = defaultGroup ? visibleBots.filter((b) => b.groupId === defaultGroup.id) : []

  return (
    <Dialog
      open={open}
      onOpenChange={openChange}
      title={t('Configure sections')}
      description={t('Organize bots into sidebar sections and sync with your Hermes gateway.')}
      showDescription
      className="max-w-[520px]"
      footer={
        <div className="flex w-full items-center justify-between gap-3">
          {!creating ? (
            <Button
              type="button"
              variant={customGroups.length === 0 ? 'primary' : 'ghost'}
              onClick={() => {
                setCreating(true)
                setPickingGroupId(null)
              }}
            >
              <Plus className="size-3.5" aria-hidden />
              {t('New section')}
            </Button>
          ) : (
            <span className="text-[12px] text-ink-muted">{t('输入分组名后按 Enter 创建')}</span>
          )}
          <Button type="button" variant={customGroups.length === 0 && !creating ? 'secondary' : 'primary'} onClick={() => onOpenChange(false)}>
            {t('Done')}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        {customGroups.length > 0 && (
          <ul className="flex flex-col gap-2.5">
            {customGroups.map(renderCustomGroupCard)}
          </ul>
        )}

        {/* Inline new group creation card */}
        {creating && (
          <div className="rounded-2xl border-[0.5px] border-ink/18 bg-surface p-3.5 shadow-soft">
            <div className="flex items-center gap-2">
              <span className="grid size-6 shrink-0 place-items-center rounded-lg bg-ink/8 text-ink">
                <Folder className="size-3.5" aria-hidden />
              </span>
              <input
                autoFocus
                value={newGroupName}
                maxLength={40}
                placeholder={t('输入分组名称，如「学习」「工作」…')}
                aria-label={t('新分组名称')}
                onChange={(event) => setNewGroupName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent?.isComposing || event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    commitNewGroup()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    setCreating(false)
                    setNewGroupName('')
                  }
                }}
                className="min-w-0 flex-1 bg-transparent text-[14px] font-medium text-ink placeholder:text-ink-muted focus:outline-none"
              />
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setCreating(false)
                  setNewGroupName('')
                }}
              >
                {t('取消')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={!newGroupName.trim()}
                onClick={commitNewGroup}
              >
                {t('创建')}
              </Button>
            </div>
          </div>
        )}

        {/* Default / Ungrouped section */}
        {defaultGroup && (
          <div className="rounded-2xl border-[0.5px] border-ink/8 bg-sunken/45 p-3.5">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold text-ink-secondary">{t('默认分组')}</span>
              <span className="rounded-full bg-hover px-2 py-0.5 text-[10.5px] font-medium text-ink-muted">
                {t('未分组')}
              </span>
              <span className="ml-auto text-[11.5px] font-medium tabular-nums text-ink-muted">
                {defaultMembers.length}
              </span>
            </div>

            {defaultMembers.length > 0 ? (
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {defaultMembers.map((bot) => (
                  <span
                    key={bot.id}
                    className="inline-flex items-center gap-1.5 rounded-full border-[0.5px] border-ink/8 bg-surface/85 py-0.5 pl-1 pr-2.5 text-[12.5px] text-ink-secondary"
                  >
                    <BotChipAvatar bot={bot} />
                    <span className="max-w-[136px] truncate">{bot.name}</span>
                  </span>
                ))}
              </div>
            ) : (
              <p className="mt-2 text-[12px] text-ink-muted">{t('所有 Bot 都已归入自定义分组')}</p>
            )}

            {customGroups.length === 0 && !creating && (
              <p className="mt-3 border-t-[0.5px] border-ink/8 pt-2.5 text-[12px] text-ink-muted">
                {t('新建自定义分组，将 Bot 分类整理并同步到网关')}
              </p>
            )}
          </div>
        )}
      </div>
    </Dialog>
  )
}
