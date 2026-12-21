import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Check,
  ChevronRight,
  Copy,
  Cpu,
  Database,
  Download,
  FileText,
  Pencil,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload
} from 'lucide-react'
import type {
  HermesMemoryOverview,
  HermesModelCatalog,
  HermesModelOption,
  HermesProfileDescribeAutoResult,
  HermesProfileExportResult,
  HermesProfileImportResult,
  HermesProfileSoulView
} from '@shared/ipc'
import { EmptyLine, Section } from '@/components/info/Section'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import { Select } from '@/components/ui/Select'
import { getBridge } from '@/lib/bridge'
import { localizeText, t } from '@/lib/i18n'
import { gatewayError, gatewayRpc, useGatewayQuery, useScopedGatewayQuery } from './hermesGatewayData'
import { GatewayFormDialog, gatewayField, gatewayTextarea } from './HermesGatewayFormDialog'
import { HermesModelPicker } from './HermesModelPicker'
import { HermesMemoryProviderConfigDialog } from './HermesMemoryProviderConfigDialog'
import { invalidateOverviewSnapshot } from './overviewReadCache'
import { editWorkspaceText, textareaText } from './workspaceTextDraft'
import { syncHermesProfiles } from '@/services/hermesProfiles'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { forgetHermesSessionProvider } from '@/store/hermesSessionModel'
import { usePrefsStore } from '@/store/prefsStore'

const memoryFiles = { memory: 'MEMORY.md', user: 'USER.md' } as const
const builtinMemoryAliases = ['built-in', 'builtin', 'none']
const UNSUPPORTED_NODE_STATUSES = [404, 405, 501]
type MemoryFile = keyof typeof memoryFiles
type LearningNode = HermesMemoryOverview['learningNodes'][number]
type LearningNodeContent = { id: string; content: string; editable?: boolean; kind?: string; label?: string }

function ReadError({ error, refresh }: { error: string; refresh: () => void }) {
  return <div className="flex flex-wrap items-center justify-between gap-2">
    <p role="alert" className="min-w-0 flex-1 break-words text-[12px] text-status-error">{localizeText(error)}</p>
    <Button size="sm" variant="ghost" onClick={refresh}>{t('重试')}</Button>
  </div>
}

function ProfileRow({ label, detail, onClick }: { label: string; detail?: string; onClick: () => void }) {
  return (
    <button type="button" className="flex w-full min-w-0 items-center gap-2.5 px-3 py-2.5 text-left text-[12px] hover:bg-hover" onClick={onClick}>
      <FileText className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-ink">{label}</span>
        {detail && <span className="block truncate text-ink-secondary">{detail}</span>}
      </span>
      <ChevronRight className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
    </button>
  )
}

type MemoryAction =
  | { type: 'file'; file: MemoryFile; original: string }
  | { type: 'reset'; file: MemoryFile }
  | { type: 'reset-all' }
  | { type: 'node' | 'delete-node'; node: LearningNode }

function MemoryDialog({ accountId, profile, action, overview, onClose, onSaved }: {
  accountId: string; profile: string; action: MemoryAction; overview: HermesMemoryOverview
  onClose: () => void; onSaved: () => void
}) {
  const file = 'file' in action ? action.file : undefined
  const node = 'node' in action ? action.node : undefined
  const isNodeEdit = action.type === 'node'
  const nodeId = isNodeEdit ? action.node.id : undefined
  const nodeFallbackContent = isNodeEdit && typeof action.node.content === 'string' ? action.node.content : undefined
  const [loadedInitial, setLoadedInitial] = useState(() => (action.type === 'file' ? action.original : ''))
  const [draft, setDraft] = useState(() => (action.type === 'file' ? action.original : ''))
  const [nodeLoadState, setNodeLoadState] = useState<'loading' | 'ready' | 'error'>(() => (isNodeEdit ? 'loading' : 'ready'))
  const [nodeLoadError, setNodeLoadError] = useState<string>()
  const [nodeEditable, setNodeEditable] = useState(true)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!isNodeEdit || !nodeId) return
    const seq = ++loadSeqRef.current
    const versionAtStart = hermesLoginVersion(accountId)
    const isCurrent = () =>
      mountedRef.current &&
      loadSeqRef.current === seq &&
      hermesLoginVersion(accountId) === versionAtStart
    setNodeLoadState('loading')
    setNodeLoadError(undefined)
    setNodeEditable(true)
    void (async () => {
      try {
        const bridge = getBridge()?.hermes
        if (!bridge) throw new Error(t('Hermes 网关连接不可用'))
        const result = await bridge.rpc({
          accountId,
          op: 'getLearningNode',
          id: nodeId
        })
        if (!isCurrent()) return
        if (!result.ok) {
          if (
            typeof result.status === 'number' &&
            UNSUPPORTED_NODE_STATUSES.includes(result.status) &&
            nodeFallbackContent !== undefined
          ) {
            setLoadedInitial(nodeFallbackContent)
            setDraft(nodeFallbackContent)
            setNodeEditable(true)
            setNodeLoadState('ready')
            return
          }
          setNodeLoadError(result.message ? localizeText(result.message) : t('读取学习节点内容失败'))
          setNodeLoadState('error')
          return
        }
        const data = result.data as LearningNodeContent | null | undefined
        if (!data || typeof data.content !== 'string') {
          setNodeLoadError(t('网关返回的学习节点内容格式无效'))
          setNodeLoadState('error')
          return
        }
        setLoadedInitial(data.content)
        setDraft(data.content)
        setNodeEditable(data.editable !== false)
        setNodeLoadState('ready')
      } catch (err) {
        if (!isCurrent()) return
        setNodeLoadError(gatewayError(err))
        setNodeLoadState('error')
      }
    })()
  }, [accountId, isNodeEdit, nodeId, nodeFallbackContent, loadAttempt])

  const initial = action.type === 'file' ? action.original : loadedInitial
  const removing = action.type === 'reset' || action.type === 'reset-all' || action.type === 'delete-node'
  const nodeBlocked = isNodeEdit && (nodeLoadState !== 'ready' || !nodeEditable)
  const fileBlocked = action.type === 'file' && (!overview.filesEditable || overview.incompleteFiles?.includes(action.file) === true)
  const title = action.type === 'reset-all' ? t('全部重置记忆') : file ? memoryFiles[file] : node!.title
  const submit = async () => {
    switch (action.type) {
      case 'file':
        if (fileBlocked) throw new Error(t('当前无法确认文件内容，请保留草稿后重新读取'))
        await gatewayRpc({ accountId, op: 'saveMemoryFile', target: action.file, content: draft, expectedContent: initial })
        break
      case 'reset':
        await gatewayRpc({ accountId, op: 'resetMemory', target: action.file })
        break
      case 'reset-all':
        await gatewayRpc({ accountId, op: 'resetMemory', target: 'all' })
        break
      case 'node':
        if (nodeBlocked) return
        await gatewayRpc({ accountId, op: 'saveLearningNode', id: action.node.id, content: draft })
        break
      case 'delete-node':
        await gatewayRpc({ accountId, op: 'deleteLearningNode', id: action.node.id })
        break
    }
    onSaved()
  }
  const label = action.type === 'reset-all'
    ? t('确认全部重置')
    : removing
      ? file ? t('清空文件') : t('删除节点')
      : t('保存到网关')
  return (
    <GatewayFormDialog
      title={action.type === 'reset-all' ? title : removing ? `${label} · ${title}` : title}
      scope={`Profile · ${profile}`}
      label={label}
      danger={removing}
      disabled={!removing && (nodeBlocked || draft === initial || fileBlocked)}
      submit={submit}
      onClose={onClose}
    >
      {action.type === 'reset-all' ? (
        <p className="break-words">
          {t('将清空当前 Profile 在网关上的')} <strong>MEMORY.md</strong>{t('、')}<strong>USER.md</strong> {t('以及当前激活记忆内容。此操作无法撤销。')}
        </p>
      ) : removing ? (
        <p className="break-words">{t('将清除当前 Profile 在网关上保存的这项内容。此操作无法撤销。')}</p>
      ) : (
        <div className="grid gap-2">
          {fileBlocked && <p role="alert">{t('当前无法确认文件内容，请保留草稿后重新读取。')}</p>}
          {isNodeEdit && nodeLoadState === 'loading' && (
            <p role="status" className="text-[12px] text-ink-secondary">{t('正在读取节点内容…')}</p>
          )}
          {isNodeEdit && nodeLoadState === 'error' && (
            <ReadError
              error={nodeLoadError || t('读取学习节点内容失败')}
              refresh={() => setLoadAttempt(value => value + 1)}
            />
          )}
          <label className="grid gap-1.5">
            {t('内容')}
            <textarea
              rows={10}
              className={gatewayTextarea}
              value={action.type === 'file' ? textareaText(draft) : draft}
              onChange={event => {
                const { value, selectionEnd } = event.target
                if (action.type === 'file') setDraft(previous => editWorkspaceText(previous, value, selectionEnd))
                else setDraft(value)
              }}
              disabled={isNodeEdit && nodeLoadState !== 'ready'}
              readOnly={fileBlocked || (isNodeEdit && !nodeEditable)}
              spellCheck={false}
            />
          </label>
        </div>
      )}
    </GatewayFormDialog>
  )
}

function MemoryProviderDialog({ accountId, profile, overview, onClose, onSaved }: {
  accountId: string; profile: string; overview: HermesMemoryOverview; onClose: () => void; onSaved: () => void
}) {
  const active = builtinMemoryAliases.includes(overview.active) ? '' : overview.active
  const [selection, setSelection] = useState(active)
  const [configuringProvider, setConfiguringProvider] = useState<string>()
  const externalProviders = overview.providers.filter(provider => !builtinMemoryAliases.includes(provider.name))
  const options = [
    { value: '', label: t('仅使用内置记忆') },
    ...externalProviders.map(provider => ({
      value: provider.name,
      label: provider.label || provider.name,
      disabled: provider.status ? provider.status !== 'ready' : provider.configured !== true || provider.available === false
    }))
  ]
  if (active && !options.some(option => option.value === active)) {
    options.push({ value: active, label: active, disabled: true })
  }

  if (configuringProvider) {
    const target = externalProviders.find(provider => provider.name === configuringProvider)
    return (
      <HermesMemoryProviderConfigDialog
        accountId={accountId}
        providerName={configuringProvider}
        providerLabel={target?.label}
        profile={profile}
        onClose={() => setConfiguringProvider(undefined)}
        onSaved={onSaved}
      />
    )
  }

  return (
    <GatewayFormDialog title={t('更改记忆供应商')} scope={`Profile · ${profile}`} label={t('保存到网关')}
      disabled={active === selection} onClose={onClose} submit={async () => {
        await gatewayRpc({ accountId, op: 'setMemoryProvider', provider: selection })
        onSaved()
      }}>
      <Select aria-label={t('记忆供应商')} className="w-64 max-w-full" value={selection} options={options} onValueChange={setSelection} />
      {externalProviders.length > 0 && (
        <ul className="divide-y divide-line rounded-xl border border-line bg-canvas">
          {externalProviders.map(provider => (
            <li key={provider.name} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 px-3 py-2.5 text-xs">
              <div className="min-w-[200px] flex-1 basis-52 break-words">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-ink">{provider.label || provider.name}</span>
                  {(provider.health || provider.status) && (
                    <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                      {provider.health || provider.status}
                    </span>
                  )}
                  {!provider.health && !provider.status && (
                    <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                      {provider.configured ? t('已配置') : t('未配置')}
                    </span>
                  )}
                  {provider.supportsSetup && (
                    <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                      {t('支持初始化')}
                    </span>
                  )}
                </div>
                {provider.description && (
                  <p className="mt-1 break-words text-ink-secondary">{provider.description}</p>
                )}
                {provider.error && (
                  <p role="alert" className="mt-1 break-words text-status-error">{localizeText(provider.error)}</p>
                )}
              </div>
              <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setConfiguringProvider(provider.name)}>
                {t('配置')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </GatewayFormDialog>
  )
}

function MemoryContents({ accountId, profile }: { accountId: string; profile: string }) {
  const query = useGatewayQuery(useCallback(() => gatewayRpc<HermesMemoryOverview>({ accountId, op: 'getMemoryOverview' }), [accountId, profile]))
  const [action, setAction] = useState<MemoryAction>()
  const [choosingProvider, setChoosingProvider] = useState(false)
  const [configuringProvider, setConfiguringProvider] = useState<string>()
  if (query.error) return <div className="p-3"><ReadError error={query.error} refresh={query.refresh} /></div>
  const overview = query.data
  if (!overview) return <div className="p-3"><EmptyLine>{t('正在读取网关记忆…')}</EmptyLine></div>

  const isBuiltin = builtinMemoryAliases.includes(overview.active)
  const activeProvider = overview.providers.find(provider => provider.name === overview.active)
  const externalProviders = overview.providers.filter(provider => !builtinMemoryAliases.includes(provider.name))
  const configurableTarget = !isBuiltin
    ? (activeProvider ?? (overview.active ? { name: overview.active, label: overview.active } : undefined))
    : externalProviders[0]
  const activeStatusBadge = activeProvider?.health || activeProvider?.status

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-2 px-3 py-2 text-[11px] text-ink-secondary">
        <div className="min-w-0 flex-1 break-words">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="min-w-0 truncate">
              {t('记忆来源 · {source}', { source: isBuiltin ? t('内置') : activeProvider?.label ?? overview.active })}
            </span>
            {activeStatusBadge && (
              <span className="min-w-0 truncate rounded bg-hover px-1.5 py-0.5 text-[10.5px] text-ink-secondary">
                {activeStatusBadge}
              </span>
            )}
          </div>
          {activeProvider?.description && (
            <p className="mt-0.5 break-words text-[11px] text-ink-muted">{activeProvider.description}</p>
          )}
          {activeProvider?.error && (
            <p role="alert" className="mt-0.5 break-words text-[11px] text-status-error">{localizeText(activeProvider.error)}</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <IconButton size="sm" label={t('更改记忆供应商')} onClick={() => setChoosingProvider(true)}><Database /></IconButton>
          <RefreshButton loading={query.loading} onClick={query.refresh} />
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-1 border-t border-line px-2 py-1.5">
        {configurableTarget && (
          <Button size="sm" variant="ghost" onClick={() => setConfiguringProvider(configurableTarget.name)}>
            <SlidersHorizontal />{t('配置记忆后端')}
          </Button>
        )}
        <Button size="sm" variant="danger" onClick={() => setAction({ type: 'reset-all' })}>
          <Trash2 />{t('全部重置记忆')}
        </Button>
      </div>
      {overview.filesEditable ? (
        <ul className="divide-y divide-line border-y border-line">
          {(['memory', 'user'] as const).map(file => overview.incompleteFiles?.includes(file) ? (
            <li key={file} className="px-3 py-2">
              <ReadError error={t('未能完整读取 {file}，暂时无法编辑。', { file: memoryFiles[file] })} refresh={query.refresh} />
            </li>
          ) : (
            <li key={file} className="flex min-w-0 items-center pr-2">
              <ProfileRow label={memoryFiles[file]} detail={file === 'memory' ? t('Bot 长期记忆') : t('用户偏好')} onClick={() => setAction({ type: 'file', file, original: overview[file === 'memory' ? 'memoryContent' : 'userContent'] })} />
              <IconButton label={t('清空 {file}', { file: memoryFiles[file] })} size="sm" onClick={() => setAction({ type: 'reset', file })}
                disabled={!overview[file === 'memory' ? 'memoryContent' : 'userContent']}><Trash2 /></IconButton>
            </li>
          ))}
        </ul>
      ) : <div className="border-y border-line px-3 py-2"><EmptyLine>{t('此网关限制了记忆文件访问')}</EmptyLine></div>}
      <div className="px-3 pt-2 text-[11px] font-medium text-ink-secondary">{t('学习节点')}</div>
      {overview.learningError ? <div className="px-3 pb-2"><EmptyLine>{localizeText(overview.learningError)}</EmptyLine></div>
        : !overview.learningNodes.length ? <div className="px-3 pb-2"><EmptyLine>{t('暂无学习节点')}</EmptyLine></div>
        : <ul className="max-h-64 divide-y divide-line overflow-y-auto">
          {overview.learningNodes.map(node => (
            <li key={node.id} className="flex min-w-0 items-center pr-2">
              {node.editable ? <>
                <ProfileRow label={node.title} detail={node.summary || node.kind} onClick={() => setAction({ type: 'node', node })} />
                <IconButton label={t('删除 {title}', { title: node.title })} size="sm" onClick={() => setAction({ type: 'delete-node', node })}><Trash2 /></IconButton>
              </> : <p className="min-w-0 break-words px-3 py-2 text-[12px]">
                {node.title}{node.summary && <span className="block text-ink-secondary">{node.summary}</span>}
              </p>}
            </li>
          ))}
        </ul>}
      {action && (
        <MemoryDialog
          key={
            action.type === 'node' || action.type === 'delete-node'
              ? `${action.type}:${action.node.id}`
              : action.type === 'file' || action.type === 'reset'
                ? `${action.type}:${action.file}`
                : action.type
          }
          accountId={accountId}
          profile={profile}
          action={action}
          overview={overview}
          onClose={() => setAction(undefined)}
          onSaved={query.refresh}
        />
      )}
      {choosingProvider && <MemoryProviderDialog accountId={accountId} profile={profile} overview={overview}
        onClose={() => setChoosingProvider(false)} onSaved={query.refresh} />}
      {configuringProvider && (
        <HermesMemoryProviderConfigDialog
          accountId={accountId}
          providerName={configuringProvider}
          providerLabel={overview.providers.find(provider => provider.name === configuringProvider)?.label}
          profile={profile}
          onClose={() => setConfiguringProvider(undefined)}
          onSaved={query.refresh}
        />
      )}
    </>
  )
}

export function HermesMemorySection({ accountId, profile }: { accountId: string; profile: string }) {
  return <Section title={t('网关记忆')} flush><MemoryContents key={JSON.stringify([accountId, profile])} accountId={accountId} profile={profile} /></Section>
}

type ProfileAction = 'edit' | 'model' | 'export' | 'import' | 'rename' | 'delete'

function ProfileDialog({ accountId, botId, data, action, onClose, onSaved, onApplied }: {
  accountId: string; botId: string; data: HermesProfileSoulView; action: 'edit' | 'rename' | 'delete'
  onClose: () => void; onSaved: () => void
  onApplied: (patch: Partial<HermesProfileSoulView>) => void
}) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState(data.description)
  const [soul, setSoul] = useState(data.content)
  const [savedSoul, setSavedSoul] = useState(data.content)
  const [autoDescribing, setAutoDescribing] = useState(false)
  const [describeError, setDescribeError] = useState<string>()
  const autoDescribeInFlight = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const changed = soul !== savedSoul || description !== data.description
  const [remoteDeleted, setRemoteDeleted] = useState(false)
  const renamed = name.trim()
  const label = action === 'edit' ? t('保存到网关') : action === 'rename' ? t('确认改名') : remoteDeleted ? t('重试本地清理') : t('删除 Profile')

  const handleAutoDescribe = async () => {
    if (autoDescribeInFlight.current) return
    const versionAtStart = hermesLoginVersion(accountId)
    autoDescribeInFlight.current = true
    setAutoDescribing(true)
    setDescribeError(undefined)
    try {
      const result = await gatewayRpc<HermesProfileDescribeAutoResult>({
        accountId,
        op: 'describeProfileAuto',
        profile: data.profile,
        overwrite: Boolean(description.trim() || data.description.trim())
      })
      if (!mountedRef.current || hermesLoginVersion(accountId) !== versionAtStart) return
      if (!result.ok) {
        setDescribeError(result.reason ? localizeText(result.reason) : t('自动生成描述失败'))
        return
      }
      setDescription(result.description)
      // The action already returned the saved description. Refreshing the
      // whole section can unmount this editor and discard its SOUL.md draft.
      onApplied({ description: result.description, descriptionAuto: result.descriptionAuto })
    } catch (error) {
      if (mountedRef.current && hermesLoginVersion(accountId) === versionAtStart) {
        setDescribeError(gatewayError(error))
      }
    } finally {
      autoDescribeInFlight.current = false
      if (mountedRef.current) setAutoDescribing(false)
    }
  }

  const submit = async () => {
    const versionAtStart = hermesLoginVersion(accountId)
    if (action === 'edit') {
      // These are independent gateway writes. Keep the acknowledged baseline
      // even when the second write fails and the user edits again before retry.
      const writingSoul = soul !== savedSoul
      if (writingSoul) {
        await gatewayRpc({ accountId, op: 'saveProfileSoul', content: soul })
        if (!mountedRef.current || hermesLoginVersion(accountId) !== versionAtStart) return
        setSavedSoul(soul)
        onApplied({ content: soul })
      }
      if (description !== data.description) {
        try {
          await gatewayRpc({ accountId, op: 'saveProfileSoul', description })
        } catch (error) {
          if (writingSoul) throw new Error(t('SOUL.md 已保存，角色描述保存失败。{error}', { error: gatewayError(error) }))
          throw error
        }
      }
      if (hermesLoginVersion(accountId) !== versionAtStart) return
    } else if (action === 'rename') {
      await gatewayRpc({ accountId, op: 'renameProfile', newName: renamed })
      if (hermesLoginVersion(accountId) !== versionAtStart) return
      useBotStore.setState(state => ({ bots: state.bots.map(bot => bot.id === botId && bot.activeAccountId === accountId && bot.hermesFace
        ? { ...bot, hermesFace: { ...bot.hermesFace, profile: renamed } } : bot) }))
      void syncHermesProfiles(accountId).catch(() => undefined)
    } else {
      if (!remoteDeleted) {
        await gatewayRpc({ accountId, op: 'deleteProfile' })
        if (hermesLoginVersion(accountId) !== versionAtStart) return
        setRemoteDeleted(true)
      }
      await useBotStore.getState().removeBot(botId)
      if (hermesLoginVersion(accountId) !== versionAtStart) return
    }
    onSaved()
  }

  return (
    <GatewayFormDialog title={action === 'edit' ? t('编辑 Bot 人格') : action === 'rename' ? t('重命名 Profile') : label} scope={`Profile · ${data.profile}`}
      label={label} danger={action === 'delete'} submit={submit} onClose={onClose}
      disabled={action === 'edit' ? !changed || autoDescribing : action === 'rename' ? !renamed || renamed === data.profile : !remoteDeleted && name !== data.profile}>
      {action === 'edit' ? <>
        <div className="grid gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="hermes-profile-description">{t('角色描述')}</label>
            <Button size="sm" variant="secondary" disabled={autoDescribing} onClick={() => void handleAutoDescribe()}>
              <Sparkles />{autoDescribing ? t('生成中…') : t('自动生成描述')}
            </Button>
          </div>
          <input
            id="hermes-profile-description"
            aria-label={t('角色描述')}
            value={description}
            disabled={autoDescribing}
            className={gatewayField}
            onChange={event => {
              setDescription(event.target.value)
              setDescribeError(undefined)
            }}
          />
          {describeError && <p role="alert" className="break-words text-[12px] text-status-error">{localizeText(describeError)}</p>}
        </div>
        <label className="grid gap-1.5">SOUL.md
          <textarea rows={10} value={soul} className={gatewayTextarea} onChange={event => setSoul(event.target.value)} spellCheck={false} />
        </label>
      </> : remoteDeleted ? <p>{t('网关上的 Profile 已删除。本地清理尚未完成，可重试。')}</p> : (
        <>
          {action === 'delete' && <p>{t('此操作会删除网关上的 Profile 和本机对应的 Bot。请输入')} <strong>{data.profile}</strong> {t('确认。')}</p>}
          <label className="grid gap-1.5">{action === 'rename' ? t('新名称') : t('确认名称')}
            <input value={name} className={gatewayField} onChange={event => setName(event.target.value)} autoComplete="off" required />
          </label>
        </>
      )}
    </GatewayFormDialog>
  )
}

function ProfileModelDialog({ accountId, data, onClose, onSaved }: {
  accountId: string; data: HermesProfileSoulView; onClose: () => void; onSaved: () => void
}) {
  const [provider, setProvider] = useState(data.provider ?? '')
  const [model, setModel] = useState(data.model ?? '')
  const [catalogModels, setCatalogModels] = useState<HermesModelOption[]>([])
  const [catalogError, setCatalogError] = useState<string>()
  const dirtyRef = useRef(false)

  useEffect(() => {
    let disposed = false
    const versionAtStart = hermesLoginVersion(accountId)
    void gatewayRpc<HermesModelCatalog | HermesModelOption[]>({ accountId, op: 'models' }).then(res => {
      if (disposed || hermesLoginVersion(accountId) !== versionAtStart) return
      const options = Array.isArray(res) ? res : res.options ?? []
      setCatalogModels(options)
      if (!Array.isArray(res) && !dirtyRef.current) {
        if (!data.provider && res.profileProvider) setProvider(current => current || res.profileProvider || '')
        if (!data.model && res.profileModel) setModel(current => current || res.profileModel || '')
      }
    }).catch(() => {
      if (!disposed && hermesLoginVersion(accountId) === versionAtStart) {
        setCatalogError(t('未能读取模型目录，可直接手动填写供应商与模型 ID。'))
      }
    })
    return () => { disposed = true }
  }, [accountId, data.model, data.provider])

  const trimmedProvider = provider.trim()
  const trimmedModel = model.trim()
  const selected = trimmedModel ? { id: trimmedModel, provider: trimmedProvider || undefined } : undefined

  return (
    <GatewayFormDialog
      title={t('修改 Profile 模型')}
      scope={`Profile · ${data.profile}`}
      label={t('保存模型')}
      disabled={!trimmedProvider || !trimmedModel}
      onClose={onClose}
      submit={async () => {
        const versionAtStart = hermesLoginVersion(accountId)
        const res = await gatewayRpc<{
          ok?: boolean
          confirmRequired?: boolean
          confirm_required?: boolean
          reason?: string
          error?: string
          message?: string
        } | null>({
          accountId,
          op: 'updateProfileModel',
          profile: data.profile,
          provider: trimmedProvider,
          model: trimmedModel
        })
        if (hermesLoginVersion(accountId) !== versionAtStart) return
        if (res && (res.ok === false || res.confirmRequired || res.confirm_required)) {
          const detail = (res.reason || res.error || res.message || '').trim()
          throw new Error(
            res.confirmRequired || res.confirm_required
              ? (detail ? localizeText(detail) : t('该模型需要在 Hermes Dashboard 中确认后才能生效'))
              : (detail ? localizeText(detail) : t('网关未确认修改 Profile 模型'))
          )
        }
        const prefs = usePrefsStore.getState()
        for (const key of Object.keys(prefs.pendingHermesModels)) {
          try {
            const parsed = JSON.parse(key) as [string, string]
            if (Array.isArray(parsed) && parsed[0] === accountId) {
              prefs.setPendingHermesModel(key)
            }
          } catch {
            // ignore malformed preference keys
          }
        }
        invalidateOverviewSnapshot(accountId)
        for (const bot of useBotStore.getState().bots) {
          if (bot.activeAccountId === accountId && bot.activeSessionId) {
            forgetHermesSessionProvider(accountId, bot.activeSessionId)
          }
        }
        onSaved()
        void syncHermesProfiles(accountId).catch(() => undefined)
      }}
    >
      <div className="grid gap-1.5">
        <span>{t('从模型目录选择')}</span>
        <HermesModelPicker
          label={t('选择 Profile 模型')}
          models={catalogModels}
          selected={selected}
          disabled={!catalogModels.length}
          onPick={picked => {
            dirtyRef.current = true
            setProvider(picked.provider || '')
            setModel(picked.id)
          }}
        />
        {catalogError && <p className="text-[11.5px] text-ink-muted">{catalogError}</p>}
      </div>
      <label className="grid gap-1.5">
        <span>{t('供应商')}</span>
        <input
          aria-label={t('供应商')}
          value={provider}
          placeholder={t('例如 openai / anthropic / openrouter')}
          className={gatewayField}
          onChange={event => {
            dirtyRef.current = true
            setProvider(event.target.value)
          }}
        />
      </label>
      <label className="grid gap-1.5">
        <span>{t('模型 ID')}</span>
        <input
          aria-label={t('模型 ID')}
          value={model}
          placeholder={t('例如 gpt-4.1 / claude-sonnet-4')}
          className={gatewayField}
          onChange={event => {
            dirtyRef.current = true
            setModel(event.target.value)
          }}
        />
      </label>
    </GatewayFormDialog>
  )
}

function ProfileExportDialog({ accountId, profile, onClose }: {
  accountId: string; profile: string; onClose: () => void
}) {
  const [output, setOutput] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const [archivePath, setArchivePath] = useState<string>()
  const [copied, setCopied] = useState(false)
  const inFlight = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const submit = async () => {
    if (inFlight.current) return
    inFlight.current = true
    setSaving(true)
    setError(undefined)
    try {
      const trimmed = output.trim()
      const result = await gatewayRpc<HermesProfileExportResult>({
        accountId,
        op: 'exportProfile',
        profile,
        ...(trimmed ? { output: trimmed } : {})
      })
      if (!mountedRef.current) return
      if (!result.ok) {
        setError(t('导出 Profile 失败'))
        return
      }
      setArchivePath(result.archive)
    } catch (err) {
      if (mountedRef.current) setError(gatewayError(err))
    } finally {
      inFlight.current = false
      if (mountedRef.current) setSaving(false)
    }
  }

  const copyArchive = async () => {
    if (!archivePath) return
    try {
      await navigator.clipboard.writeText(archivePath)
      if (mountedRef.current) setCopied(true)
    } catch {
      if (mountedRef.current) setCopied(false)
    }
  }

  return (
    <Dialog
      open
      title={t('导出 Profile')}
      description={`Profile · ${profile}`}
      showDescription
      onOpenChange={open => { if (!open && !inFlight.current) onClose() }}
    >
      {archivePath ? (
        <div className="grid gap-3 text-[13px] text-ink-secondary">
          <div className="grid gap-2 rounded-xl border border-line bg-canvas p-3">
            <span className="font-medium text-ink">{t('已导出 Profile 归档')}</span>
            <code className="break-all font-mono text-xs text-ink">{archivePath}</code>
            <div className="flex justify-end">
              <Button size="sm" variant="secondary" onClick={() => void copyArchive()}>
                {copied ? <Check /> : <Copy />}
                {copied ? t('已复制') : t('复制路径')}
              </Button>
            </div>
          </div>
          <div className="flex justify-end">
            <Button size="sm" variant="primary" onClick={onClose}>{t('完成')}</Button>
          </div>
        </div>
      ) : (
        <form onSubmit={event => { event.preventDefault(); void submit() }} className="grid gap-3 text-[13px] text-ink-secondary">
          <label className="grid gap-1.5">
            <span>{t('导出路径（可选）')}</span>
            <input
              aria-label={t('导出路径（可选）')}
              value={output}
              disabled={saving}
              placeholder={t('留空则保存在网关 HERMES_HOME 默认目录')}
              className={gatewayField}
              onChange={event => setOutput(event.target.value)}
            />
          </label>
          <p className="text-[11.5px] text-ink-muted">{t('归档将生成在网关主机上，留空将使用网关默认输出路径。')}</p>
          {error && <p role="alert" className="break-words text-status-error">{localizeText(error)}</p>}
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={onClose} disabled={saving}>{t('取消')}</Button>
            <Button size="sm" type="submit" variant="primary" disabled={saving}>
              {saving ? t('导出中…') : t('导出 Profile')}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  )
}

function ProfileImportDialog({ accountId, onClose, onSaved }: {
  accountId: string; onClose: () => void; onSaved: () => void
}) {
  const [archive, setArchive] = useState('')
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const [syncWarning, setSyncWarning] = useState<string>()
  const [result, setResult] = useState<HermesProfileImportResult>()
  const inFlight = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const trimmedArchive = archive.trim()
  const trimmedName = name.trim()
  const invalidExtension = Boolean(trimmedArchive) && !trimmedArchive.toLowerCase().endsWith('.tar.gz')

  const submit = async () => {
    if (inFlight.current || !trimmedArchive || invalidExtension) return
    const versionAtStart = hermesLoginVersion(accountId)
    inFlight.current = true
    setSaving(true)
    setError(undefined)
    setSyncWarning(undefined)
    try {
      const imported = await gatewayRpc<HermesProfileImportResult>({
        accountId,
        op: 'importProfile',
        archive: trimmedArchive,
        ...(trimmedName ? { name: trimmedName } : {})
      })
      if (!mountedRef.current || hermesLoginVersion(accountId) !== versionAtStart) return
      if (!imported.ok) {
        setError(t('导入 Profile 失败'))
        return
      }
      try {
        await syncHermesProfiles(accountId)
      } catch {
        if (mountedRef.current && hermesLoginVersion(accountId) === versionAtStart) {
          setSyncWarning(t('Profile 已导入，但同步本地 Bot 列表失败，请稍后刷新。'))
        }
      }
      if (!mountedRef.current || hermesLoginVersion(accountId) !== versionAtStart) return
      onSaved()
      setResult(imported)
    } catch (err) {
      if (mountedRef.current && hermesLoginVersion(accountId) === versionAtStart) setError(gatewayError(err))
    } finally {
      inFlight.current = false
      if (mountedRef.current) setSaving(false)
    }
  }

  return (
    <Dialog
      open
      title={t('导入 Profile')}
      onOpenChange={open => { if (!open && !inFlight.current) onClose() }}
    >
      {result ? (
        <div className="grid gap-3 text-[13px] text-ink-secondary">
          <div className="grid gap-2 rounded-xl border border-line bg-canvas p-3">
            <span className="font-medium text-ink">{t('已导入 Profile · {name}', { name: result.name })}</span>
            <div className="grid gap-1 text-xs">
              <span>{t('网关目录：')}</span>
              <code className="break-all font-mono text-ink">{result.path}</code>
            </div>
            {result.desktop && Object.keys(result.desktop).length > 0 ? (
              <div className="grid gap-1 rounded-lg border border-line bg-surface p-2 text-xs">
                <span className="font-medium text-ink">{t('桌面外观覆盖提示（desktop）')}</span>
                <p className="break-words text-ink-secondary">
                  {t('归档包含桌面配置覆盖项，已在同步后应用到本机：')}
                </p>
                <code className="break-all font-mono text-[11px] text-ink">{JSON.stringify(result.desktop)}</code>
              </div>
            ) : (
              <p className="text-xs text-ink-muted">{t('桌面外观覆盖（desktop）：无额外覆盖项。')}</p>
            )}
            {syncWarning && <p role="status" className="text-xs text-status-error">{syncWarning}</p>}
          </div>
          <div className="flex justify-end">
            <Button size="sm" variant="primary" onClick={onClose}>{t('完成')}</Button>
          </div>
        </div>
      ) : (
        <form onSubmit={event => { event.preventDefault(); void submit() }} className="grid gap-3 text-[13px] text-ink-secondary">
          <label className="grid gap-1.5">
            <span>{t('网关归档路径（.tar.gz）')}</span>
            <input
              aria-label={t('网关归档路径')}
              value={archive}
              disabled={saving}
              placeholder={t('例如 exports/research.tar.gz')}
              className={gatewayField}
              onChange={event => {
                setArchive(event.target.value)
                setError(undefined)
              }}
              required
            />
          </label>
          {invalidExtension && (
            <p role="alert" className="text-[12px] text-status-error">{t('归档路径需以 .tar.gz 结尾。')}</p>
          )}
          <label className="grid gap-1.5">
            <span>{t('新 Profile 名称（可选）')}</span>
            <input
              aria-label={t('新 Profile 名称')}
              value={name}
              disabled={saving}
              placeholder={t('留空则使用归档内原名称')}
              className={gatewayField}
              onChange={event => setName(event.target.value)}
            />
          </label>
          {error && <p role="alert" className="break-words text-status-error">{localizeText(error)}</p>}
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={onClose} disabled={saving}>{t('取消')}</Button>
            <Button size="sm" type="submit" variant="primary" disabled={saving || !trimmedArchive || invalidExtension}>
              {saving ? t('导入中…') : t('导入 Profile')}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  )
}

function ProfileContents({ accountId, botId, profile }: { accountId: string; botId: string; profile: string }) {
  const query = useScopedGatewayQuery(accountId, useCallback(() => gatewayRpc<HermesProfileSoulView>({ accountId, op: 'getProfileSoul' }), [accountId, profile]))
  const [action, setAction] = useState<ProfileAction>()
  useEffect(() => { setAction(undefined) }, [query.loginVersion])
  if (query.error) return <div className="p-3"><ReadError error={query.error} refresh={query.refresh} /></div>
  if (!query.data || query.loading) return <div className="p-3"><EmptyLine>{t('正在读取 Bot 人格…')}</EmptyLine></div>
  const data = query.data
  const modelBadge = data.provider && data.model
    ? `${data.provider} / ${data.model}`
    : data.model || data.provider
  return (
    <>
      <div className="flex min-w-0 items-center justify-between gap-2 px-3 py-2 text-[11px] text-ink-secondary">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <span className="truncate">Profile · {data.profile}</span>
          {modelBadge && (
            <span
              className="min-w-0 max-w-full truncate rounded bg-hover px-1.5 py-0.5 text-[10.5px] text-ink-secondary"
              title={modelBadge}
            >
              {modelBadge}
            </span>
          )}
        </div>
        <RefreshButton loading={query.loading} onClick={query.refresh} />
      </div>
      <div className="border-t border-line">
        <ProfileRow label={t('编辑 Bot 人格')} detail={data.description || t('角色描述与 SOUL.md')} onClick={() => setAction('edit')} />
      </div>
      <div className="flex flex-wrap items-center gap-1 border-t border-line px-2 py-1.5">
        <Button size="sm" variant="ghost" onClick={() => setAction('model')}><Cpu />{t('修改模型')}</Button>
        <Button size="sm" variant="ghost" onClick={() => setAction('export')}><Download />{t('导出')}</Button>
        <Button size="sm" variant="ghost" onClick={() => setAction('import')}><Upload />{t('导入')}</Button>
      </div>
      {data.profile !== 'default' && (
        <div className="flex flex-wrap justify-between gap-1 border-t border-line px-2 py-1.5">
          <Button size="sm" variant="ghost" onClick={() => setAction('rename')}><Pencil />{t('重命名')}</Button>
          <Button size="sm" variant="danger" onClick={() => setAction('delete')}><Trash2 />{t('删除 Profile')}</Button>
        </div>
      )}
      {(action === 'edit' || action === 'rename' || action === 'delete') && (
        <ProfileDialog data={data} accountId={accountId} botId={botId} action={action}
          onApplied={patch => query.updateData(current => ({ ...current, ...patch }))}
          onSaved={query.refresh} onClose={() => setAction(undefined)} />
      )}
      {action === 'model' && (
        <ProfileModelDialog data={data} accountId={accountId} onSaved={query.refresh} onClose={() => setAction(undefined)} />
      )}
      {action === 'export' && (
        <ProfileExportDialog accountId={accountId} profile={data.profile} onClose={() => setAction(undefined)} />
      )}
      {action === 'import' && (
        <ProfileImportDialog accountId={accountId} onSaved={query.refresh} onClose={() => setAction(undefined)} />
      )}
    </>
  )
}

export function HermesProfileSection(props: { accountId: string; botId: string; profile: string }) {
  return <Section title={t('Bot 人格')} flush><ProfileContents key={JSON.stringify([props.accountId, props.profile])} {...props} /></Section>
}
