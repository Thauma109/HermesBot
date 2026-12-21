import { lazy, Suspense, useEffect, useId, useState, type KeyboardEvent } from 'react'
import { Pencil, Settings, X } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { PaneHeader } from '@/components/layout/PaneHeader'
import {
  HermesServerSection,
  HermesSkillsSection,
  HermesToolsetsSection
} from '@/components/hermes/HermesInfoSections'
import { BotAvatar } from '@/components/ui/Avatar'
import { CompressionGlyph } from '@/components/chat/CompressionGlyph'
import { HERMES_COMPACTING_LABEL } from '@/components/chat/hermesChatPresentation'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { ScrollFade } from '@/components/ui/ScrollFade'
import { getStatusLabel } from '@/components/ui/Status'
import { useHermesBotStatus } from '@/hooks/useHermesBotStatus'
import { cn } from '@/lib/cn'
import { getBotAccounts } from '@/lib/selectors'
import { shortcutLabel } from '@/lib/shortcuts'
import { useBotStore } from '@/store/botStore'
import { useHermesLoginVersion } from '@/store/hermesLogin'
import type { Bot } from '@/types'
import { Section, SectionsCollapsed } from './Section'
import {
  getPlatformInspector,
  resolveInspectorTab,
  type InspectorTabId,
  type InspectorTabSpec
} from './platformInspector'
import { useT } from '@/lib/i18n'

const HermesWorkspaceSection = lazy(() =>
  import('@/components/hermes/HermesWorkspaceSection').then(({ HermesWorkspaceSection }) => ({ default: HermesWorkspaceSection }))
)
const HermesMemorySection = lazy(() =>
  import('@/components/hermes/HermesProfileSections').then(({ HermesMemorySection }) => ({ default: HermesMemorySection }))
)
const HermesProfileSection = lazy(() =>
  import('@/components/hermes/HermesProfileSections').then(({ HermesProfileSection }) => ({ default: HermesProfileSection }))
)
const HermesJobsSection = lazy(() =>
  import('@/components/hermes/HermesJobsSection').then(({ HermesJobsSection }) => ({ default: HermesJobsSection }))
)
const HermesSessionsSection = lazy(() =>
  import('@/components/hermes/HermesSessionsSection').then(({ HermesSessionsSection }) => ({ default: HermesSessionsSection }))
)
const ProxySection = lazy(() =>
  import('@/components/hermes/ProxySection').then(({ ProxySection }) => ({ default: ProxySection }))
)
const BotAvatarEditorDialog = lazy(() =>
  import('@/components/ui/BotAvatarEditorDialog').then(({ BotAvatarEditorDialog }) => ({ default: BotAvatarEditorDialog }))
)
const AccountList = lazy(() =>
  import('./AccountList').then(({ AccountList }) => ({ default: AccountList }))
)
const HermesToolProgress = lazy(() =>
  import('./HermesToolProgress').then(({ HermesToolProgress }) => ({ default: HermesToolProgress }))
)
const MemoryEditor = lazy(() =>
  import('./MemoryEditor').then(({ MemoryEditor }) => ({ default: MemoryEditor }))
)

function BotIdentity({ bot }: { bot: Bot }) {
  const t = useT()
  const renameBot = useBotStore((s) => s.renameBot)
  const [editing, setEditing] = useState(false)
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const [hasOpenedAvatarEditor, setHasOpenedAvatarEditor] = useState(false)
  useEffect(() => {
    if (avatarEditorOpen) setHasOpenedAvatarEditor(true)
  }, [avatarEditorOpen])
  const { status, compacting } = useHermesBotStatus(bot)


  return (
    <div className="flex w-full min-w-0 flex-col items-center gap-2">
      <button
        type="button"
        onClick={() => setAvatarEditorOpen(true)}
        aria-label={t('Bot appearance')}
        title={t('Bot appearance')}
        className="no-drag press-icon flex shrink-0 items-center justify-center rounded-full"
      >
        <span key={`${bot.avatar ?? 'mark'}:${bot.avatarShape ?? ''}:${bot.avatarColor ?? ''}`} className="inline-flex">
          <BotAvatar
            emoji={bot.emoji}
            seed={bot.id}
            hermesFace={bot.hermesFace}
            avatar={bot.avatar}
            avatarShape={bot.avatarShape}
            avatarColor={bot.avatarColor}
            avatarEyeColor={bot.avatarEyeColor}
            platformId={bot.platformId}
            status={status}
            hermesMotion="still"
            size="profile"
            showStatusDot={false}
          />
        </span>
      </button>
      {(avatarEditorOpen || hasOpenedAvatarEditor) && (
        <Suspense fallback={null}>
          <BotAvatarEditorDialog bot={bot} open={avatarEditorOpen} onOpenChange={setAvatarEditorOpen} />
        </Suspense>
      )}
      <div className="no-drag flex min-w-0 max-w-full flex-col items-center">
        {editing ? (
          <InlineEdit
            value={bot.name}
            label={t('Bot name')}
            className="h-5 text-[13px] font-semibold"
            onCommit={(name) => renameBot(bot.id, name)}
            onDone={() => setEditing(false)}
          />
        ) : (
          <button type="button" onClick={() => setEditing(true)} title={t('Rename')}
            className="group relative flex max-w-full items-center gap-1.5 rounded-md text-left text-[13px] leading-5 font-semibold text-ink hover:bg-hover">
            <span className="truncate">{bot.name}</span>
            <Pencil className="absolute -right-4 size-3 text-ink-muted opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" aria-hidden />
          </button>
        )}
        {(compacting || (status !== 'busy' && status !== 'online')) && <p role="status" className={cn(
          'flex items-center gap-1 text-[11px] leading-4 text-ink-secondary',
          compacting && 'gap-1.5 rounded-full bg-hover px-2 py-0.5',
          status === 'attention' && 'text-status-attention-ink',
          status === 'error' && 'text-status-error-ink'
        )}>
          {compacting && <CompressionGlyph className="size-3" />}
          <span className="truncate">{compacting ? HERMES_COMPACTING_LABEL : getStatusLabel(status)}</span>
        </p>}
      </div>
    </div>
  )
}

function Tabs({
  idPrefix,
  tabs,
  tab,
  onChange
}: {
  idPrefix: string
  tabs: ReadonlyArray<InspectorTabSpec>
  tab: InspectorTabId
  onChange: (tab: InspectorTabId) => void
}) {
  const t = useT()
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const selected = tabs.findIndex((item) => item.id === tab)
    let next: number
    switch (event.key) {
      case 'ArrowLeft':
        next = (selected + tabs.length - 1) % tabs.length
        break
      case 'ArrowRight':
        next = (selected + 1) % tabs.length
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = tabs.length - 1
        break
      default:
        return
    }
    event.preventDefault()
    const nextTab = tabs[next]!.id
    onChange(nextTab)
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-tab="${nextTab}"]`)?.focus()
  }

  return (
    <div
      role="tablist"
      aria-label={t('Details panels')}
      className="grid w-full grid-cols-3 gap-0.5 rounded-lg bg-hover p-0.5"
      onKeyDown={onKeyDown}
    >
      {tabs.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          role="tab"
          id={`${idPrefix}-tab-${id}`}
          data-tab={id}
          aria-controls={`${idPrefix}-panel-${id}`}
          aria-selected={tab === id}
          tabIndex={tab === id ? 0 : -1}
          onClick={() => onChange(id)}
          className={cn(
            'press h-7 min-w-0 truncate rounded-md px-2.5 text-[12px] font-medium transition-colors',
            tab === id ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
          )}
        >
          {t(label)}
        </button>
      ))}
    </div>
  )
}

function ManageTab({ bot, active }: { bot: Bot; active: boolean }) {
  const [opened, setOpened] = useState(active)
  useEffect(() => {
    if (active) setOpened(true)
  }, [active])
  if (!active && !opened) return null

  return (
    <ScrollFade visible={active} fadeColor="main" viewportClassName="pb-4">
      <div className="pt-3">
        {active && bot.hermesFace && <GatewaySettingsButton />}
        {bot.activeAccountId && (
          <Suspense fallback={null}>
            <HermesSessionsSection accountId={bot.activeAccountId} botId={bot.id}
              dashboard={Boolean(bot.hermesFace)} visible={active} />
          </Suspense>
        )}
        {active && <Suspense fallback={null}><ManageBot bot={bot} /></Suspense>}
      </div>
    </ScrollFade>
  )
}

function GatewaySettingsButton() {
  const t = useT()
  const openSettings = useBotStore(s => s.setSettingsOpen)
  return (
    <div className="px-3 pb-1">
      <Button size="sm" className="w-full" onClick={() => openSettings(true, 'hermes-gateway')}>
        <Settings aria-hidden />{t('网关配置')}
      </Button>
    </div>
  )
}

function ManageBot({ bot }: { bot: Bot }) {
  const t = useT()
  const accounts = useBotStore(useShallow(s => getBotAccounts(bot, s.accounts)))
  const updateNotes = useBotStore((s) => s.updateNotes)
  const accountId = bot.activeAccountId

  return (
    <SectionsCollapsed>
      {accountId && <>
        {bot.hermesFace && <HermesWorkspaceSection accountId={accountId} />}
        <HermesJobsSection accountId={accountId} dashboard={Boolean(bot.hermesFace)} />
        {bot.hermesFace && <>
          <HermesMemorySection accountId={accountId} profile={bot.hermesFace.profile} />
          <HermesProfileSection accountId={accountId} botId={bot.id} profile={bot.hermesFace.profile} />
        </>}
        <HermesSkillsSection accountId={accountId} />
        <HermesToolsetsSection accountId={accountId} />
      </>}
      {!bot.hermesFace && <>
        <Section title={t('Connection')} flush><AccountList bot={bot} accounts={accounts} /></Section>
        {accountId && <ProxySection accountId={accountId} />}
      </>}
      <Section title={t('Notes')} count={(bot.memory ?? []).length || undefined}>
        <div className="flex flex-col gap-2">
          <MemoryEditor bot={bot} />
          <textarea
            value={bot.notes}
            onChange={(event) => updateNotes(bot.id, event.target.value)}
            placeholder={t('Private notes')}
            aria-label={t('Notes')}
            rows={2}
            className="block w-full resize-none border-t border-line pt-2 bg-transparent text-[12.5px] leading-[18px] text-ink outline-none placeholder:text-ink-muted"
          />
        </div>
      </Section>
    </SectionsCollapsed>
  )
}

export function InfoPanel() {
  const bot = useBotStore((s) =>
    s.infoPanelOpen
      ? s.bots.find(
          (b) =>
            b.platformId === 'hermes' &&
            b.id === s.selectedBotId &&
            !(b.hermesFace && s.accounts[b.activeAccountId]?.gatewaySignedOut === true)
        )
      : undefined
  )
  const [requestedTab, setTab] = useState<InspectorTabId>('overview')

  return bot ? <OpenInfoPanel bot={bot} requestedTab={requestedTab} setTab={setTab} /> : null
}

function OpenInfoPanel({
  bot,
  requestedTab,
  setTab
}: {
  bot: Bot
  requestedTab: InspectorTabId
  setTab: (tab: InspectorTabId) => void
}) {
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const inspector = getPlatformInspector('hermes')
  const activeTab = resolveInspectorTab('hermes', requestedTab)
  const loginVersion = useHermesLoginVersion(bot.activeAccountId)
  const manageKey = JSON.stringify([bot.id, bot.activeAccountId, loginVersion, Boolean(bot.hermesFace)])
  const idPrefix = useId()

  const t = useT()
  return (
    <>
      <PaneHeader className="relative h-auto justify-center px-10 pt-7 pb-3">
        <BotIdentity key={bot.id} bot={bot} />
        <IconButton
          label={t('Close details')}
          className="absolute top-3 right-3"
          size="sm"
          shortcut={shortcutLabel('I')}
          onClick={toggleInfoPanel}
        >
          <X />
        </IconButton>
      </PaneHeader>

      <div className="shrink-0 border-b border-line px-4 pb-3">
        <Tabs idPrefix={idPrefix} tabs={inspector.tabs} tab={activeTab} onChange={setTab} />
      </div>

      {inspector.tabs.map(({ id }) => (
        <div
          key={id}
          id={`${idPrefix}-panel-${id}`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-${id}`}
          hidden={id !== activeTab}
          tabIndex={0}
          className={id === activeTab ? 'flex min-h-0 min-w-0 flex-1 flex-col' : undefined}
        >
          {id === 'computer' && <ManageTab key={manageKey} bot={bot} active={id === activeTab} />}
          {id === 'progress' && id === activeTab && (
            <Suspense fallback={null}>
              <HermesToolProgress key={JSON.stringify([bot.id, bot.activeAccountId, loginVersion, bot.activeSessionId, bot.hermesSessionKey])} bot={bot} />
            </Suspense>
          )}
          {id === 'overview' && id === activeTab && (
            <ScrollFade key={`${bot.id}:${bot.activeAccountId}:${loginVersion}`} fadeColor="main" viewportClassName="pb-4">
              <div>{bot.activeAccountId && <HermesServerSection bot={bot} />}</div>
            </ScrollFade>
          )}
        </div>
      ))}
    </>
  )
}
