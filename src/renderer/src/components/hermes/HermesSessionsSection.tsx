import { useCallback, useEffect, useRef, useState } from 'react'
import { Archive, ArchiveRestore, Download, Ellipsis, GitBranch, MessageSquarePlus, Pencil, Pin, PinOff, Search, Trash2, X } from 'lucide-react'
import { formatHermesBotRelaySummary } from '@shared/hermesChatVisibility'
import {
  MAX_BULK_DELETE_SESSIONS,
  sessionDeletionRejected,
  type HermesSessionPage,
  type HermesBranchStoredResult,
  type HermesBulkDeleteSessionsResult,
  type HermesEmptySessionsCountResult,
  type HermesEmptySessionsDeleteResult,
  type HermesSessionSummary,
  type HermesSidebarSessionsResult
} from '@shared/ipc'
import { EmptyLine, Section } from '@/components/info/Section'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { IconButton } from '@/components/ui/IconButton'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { Dialog } from '@/components/ui/Dialog'
import { Button } from '@/components/ui/Button'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { localizeText, t } from '@/lib/i18n'
import { canSendFromAccount, isVisibleHermesBot } from '@/lib/selectors'
import { cleanSidebarError } from '@/lib/sidebarCompat'
import { downloadHermesSession } from '@/services/hermesSessionExport'
import { useHermesSessionCreationReason } from '@/hooks/useHermesSessionCreationReason'
import { isHermesSessionCreationBlocked, useBotStore } from '@/store/botStore'
import { hermesLoginVersion, useHermesLoginVersion } from '@/store/hermesLogin'
import {
  applySessionChange, mergeSessionRead, saveSessionChange, sidebarProfile,
  type SessionChange, type SessionListData, type SessionPatch
} from '@/store/hermesSessionList'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { hermesModelTargetKey } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'

const MAIN_SESSION_TITLE = 'Bot Chat'
const SESSION_PAGE_SIZE = 30
const SEARCH_MAX_LIMIT = 100
const REVALIDATE_SESSIONS_MS = 30_000
const UNSUPPORTED_STATUSES = [404, 405, 501]

type SessionListProps = { accountId: string; botId: string; dashboard: boolean; visible?: boolean }
type PageStatus = 'loading' | 'ready' | 'unsupported' | { error: string }
type ScopeMode = 'current' | 'all'
type SidebarSliceKey = 'recents' | 'cron' | 'messaging'

type SessionRow = { row: HermesSessionSummary; rowKey: string }

function profileTargets(current: Bot | undefined, bots: Bot[], accounts: Record<string, BotAccount>) {
  const targets = new Map<string, Bot>()
  const group = current?.hermesFace?.group
  if (!group) return targets
  for (const bot of bots) {
    if (bot.hermesFace?.group !== group || !isVisibleHermesBot(bot, accounts)) continue
    const profile = bot.hermesFace.profile
    if (!targets.has(profile) || bot.activeAccountId === current.activeAccountId) targets.set(profile, bot)
  }
  return targets
}

// Multiple aliases in one slice can resolve to the same stored session.
// Number occurrences before filtering so a search never changes a row's key.
function sidebarRows(slice: SidebarSliceKey, rows: HermesSessionSummary[]): SessionRow[] {
  const counts = new Map<string, number>()
  return rows.map(row => {
    const key = JSON.stringify([slice, sidebarProfile(row), row.id])
    const index = counts.get(key) ?? 0
    counts.set(key, index + 1)
    return { row, rowKey: key + index }
  })
}

const SIDEBAR_SLICES: Array<{ key: SidebarSliceKey; label: string }> = [
  { key: 'recents', label: '最近对话' },
  { key: 'cron', label: '定时任务' },
  { key: 'messaging', label: '消息渠道' }
]

export function HermesSessionsSection(props: SessionListProps) {
  const loginVersion = useHermesLoginVersion(props.accountId)
  return <SessionList key={JSON.stringify([props.accountId, props.botId, loginVersion])}
    loginVersion={loginVersion} {...props} />
}

function isMainSession(row: HermesSessionSummary) {
  return row?.title === MAIN_SESSION_TITLE && !row.archived && !['cron', 'kanban', 'tool'].includes(row.source || '')
}

function isUnsupportedRpc(response: { ok: boolean; status?: number } | undefined): boolean {
  return Boolean(response && !response.ok && typeof response.status === 'number' && UNSUPPORTED_STATUSES.includes(response.status))
}

export function cleanSessionPreview(row: Pick<HermesSessionSummary, 'preview' | 'botAuthor'>): string {
  const raw = row.preview?.trim()
  if (!raw) return ''
  const summary = formatHermesBotRelaySummary(raw, row.botAuthor)
  return summary.labeledText ?? summary.text
}

function hasSidebarPartialFailure(data: HermesSidebarSessionsResult): boolean {
  const slices = [data.recents, data.cron, data.messaging]
  return Boolean(
    (Array.isArray(data.errors) && data.errors.length > 0) ||
    (Array.isArray(data.profilesFailed) && data.profilesFailed.length > 0) ||
    slices.some(slice =>
      (Array.isArray(slice?.errors) && slice.errors.length > 0) ||
      (Array.isArray(slice?.profilesFailed) && slice.profilesFailed.length > 0)
    )
  )
}

function matchesSessionFilter(row: HermesSessionSummary, term: string): boolean {
  if (!term) return true
  const needle = term.toLowerCase()
  const preview = cleanSessionPreview(row).toLowerCase()
  return Boolean(
    row.title?.toLowerCase().includes(needle) ||
    preview.includes(needle) ||
    row.profile?.toLowerCase().includes(needle) ||
    row.id.toLowerCase().includes(needle)
  )
}

function mergeSessionPage(previous: HermesSessionSummary[], page: HermesSessionSummary[]) {
  const rows = new Map<string, HermesSessionSummary>()
  for (const row of [...previous, ...page]) if (row?.id && !rows.has(row.id)) rows.set(row.id, row)
  return [...rows.values()]
}

export function sessionListRows(sessions: HermesSessionSummary[], main: HermesSessionSummary | undefined, archived: boolean, term = '') {
  const rows = mergeSessionPage(sessions, main && !term ? [main] : [])
  const mainId = main?.id ?? sessions.find(isMainSession)?.id
  return rows.filter(row => !archived || row.archived).sort((a, b) =>
    Number(b.id === mainId) - Number(a.id === mainId) ||
    Number(Boolean(a.archived)) - Number(Boolean(b.archived)) ||
    Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
}

function SessionList({ accountId, botId, dashboard, visible = true, loginVersion }: SessionListProps & { loginVersion: number }) {
  const visibleRef = useRef(visible)
  const visibilityGeneration = useRef(0)
  const lastPageRead = useRef<{ list?: number; search?: number }>({})
  const lastSidebarReadAt = useRef<number | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [composing, setComposing] = useState(false)
  const searchInput = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const groupedList = useRef<HTMLDivElement>(null)
  const [pointed, setPointed] = useState<string>()
  const [mainSession, setMainSession] = useState<HermesSessionSummary>()
  const [mainIds, setMainIds] = useState<ReadonlySet<string>>(() => new Set())
  const [pages, setPages] = useState<SessionListData>({ recent: [] })
  const [pending, setPending] = useState<SessionChange>()
  const { recent, result, sidebarData } = pending ? applySessionChange(pages, pending) : pages
  const [page, setPage] = useState(0)
  const [archivedOnly, setArchivedOnly] = useState(false)
  const [deleting, setDeleting] = useState<HermesSessionSummary>()
  const cancelButton = useRef<HTMLButtonElement>(null)
  const [revision, setRevision] = useState(0)
  const [retryAttempt, setRetryAttempt] = useState(0)
  const [pageStatus, setPageStatus] = useState<PageStatus>('loading')
  const pageGeneration = useRef(0)
  const [actionError, setActionError] = useState<string>()
  const [editingKey, setEditingKey] = useState<string>()
  const [working, setWorking] = useState(false)
  const busy = useRef(false)
  const [scopeMode, setScopeMode] = useState<ScopeMode>('current')
  const [sidebarSupported, setSidebarSupported] = useState(true)
  const [sidebarStatus, setSidebarStatus] = useState<'idle' | 'loading' | 'ready' | { error: string }>('idle')
  const sidebarGeneration = useRef(0)
  const [selectionMode, setSelectionMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [bulkConfirmIds, setBulkConfirmIds] = useState<string[]>()
  const bulkCancelButton = useRef<HTMLButtonElement>(null)
  const [emptyDeleteCount, setEmptyDeleteCount] = useState<number>()
  const emptyCancelButton = useRef<HTMLButtonElement>(null)
  const [actionNotice, setActionNotice] = useState<string>()
  const currentBot = useBotStore(s => s.bots.find(bot => bot.id === botId))
  const activeSessionId = currentBot?.activeSessionId
  const currentProfile = currentBot?.hermesFace?.profile ?? 'default'
  const bots = useBotStore(s => scopeMode === 'all' ? s.bots : undefined)
  const accounts = useBotStore(s => scopeMode === 'all' ? s.accounts : undefined)
  const targets = bots && accounts ? profileTargets(currentBot, bots, accounts) : undefined
  const deleted = useBotStore(s => s.deletedHermesSessions)
  const isForeignProfileRow = (row: HermesSessionSummary) =>
    scopeMode === 'all' && sidebarProfile(row) !== currentProfile
  const switchSession = useBotStore(s => s.switchHermesSession)
  const startNewSession = useBotStore(s => s.startNewHermesSession)
  const creationBlocked = useBotStore(s => isHermesSessionCreationBlocked(s, botId))
  const creationReason = useHermesSessionCreationReason(currentBot?.activeAccountId === accountId ? currentBot : undefined)
  const creationHint = working ? t('请等待当前管理操作完成') : (creationReason ? localizeText(creationReason) : undefined)
  const finishDeletion = useBotStore(s => s.finishHermesSessionDeletion)
  const term = dashboard ? query.trim() : ''
  const pageKind = term ? 'search' : 'list'
  // A search may be the only read that identifies a cached alias as Bot Chat.
  // Remember its ID, not its text, for this account, bot and login version.
  const rememberMain = useCallback((rows: HermesSessionSummary[], sidebar = false) => {
    const ids = rows.filter(row => isMainSession(row) &&
      ((!sidebar && !row.profile) || sidebarProfile(row) === currentProfile)).flatMap(row => row.rootId ? [row.id, row.rootId] : [row.id])
    if (!ids.length) return
    setMainIds(previous => ids.some(id => !previous.has(id)) ? new Set([...previous, ...ids]) : previous)
    setEditingKey(previous => previous && ids.some(id =>
      previous === id || SIDEBAR_SLICES.some(({ key }) => previous.startsWith(JSON.stringify([key, currentProfile, id])))
    ) ? undefined : previous)
  }, [currentProfile])
  const beginPageLoad = () => {
    // Invalidate a stale response immediately, including before the effect cleanup runs.
    pageGeneration.current += 1
    setPageStatus('loading')
  }
  const refresh = () => {
    // The user can change scope while a write is pending. Invalidate both
    // reads before a late reply can replace a confirmed change.
    sidebarGeneration.current += 1
    setSidebarStatus('loading')
    beginPageLoad()
    setPage(0)
    setRevision(value => value + 1)
  }

  useEffect(() => {
    const wasVisible = visibleRef.current
    visibleRef.current = visible
    if (!visible) {
      visibilityGeneration.current += 1
      setDeleting(undefined)
      setEmptyDeleteCount(undefined)
      setBulkConfirmIds(undefined)
      setEditingKey(undefined)
      setComposing(false)
      return
    }
    // Reuse paged results across tabs. A stale first page or sidebar summary can be
    // replaced in place without discarding an already loaded range.
    const lastRead = scopeMode === 'all' ? lastSidebarReadAt.current : lastPageRead.current[pageKind]
    if (!wasVisible && !busy.current && (scopeMode === 'all' || page === 0) &&
        lastRead !== undefined && Date.now() - lastRead >= REVALIDATE_SESSIONS_MS) {
      setRevision(value => value + 1)
    }
  }, [visible, page, scopeMode, pageKind])

  useEffect(() => {
    if (!dashboard) return
    let current = true
    void getBridge()?.hermes?.rpc({ accountId, op: 'listSessions', mainOnly: true }).then(reply => {
      if (current && hermesLoginVersion(accountId) === loginVersion && reply.ok && Array.isArray(reply.data)) {
        const removed = useBotStore.getState().deletedHermesSessions.get(accountId)
        rememberMain(reply.data)
        setMainSession(reply.data.find(row => isMainSession(row) && !removed?.has(row.id)))
      }
    }).catch(() => undefined)
    return () => { current = false }
  }, [accountId, dashboard, revision, loginVersion, rememberMain])

  useEffect(() => {
    if (!dashboard || scopeMode !== 'all') return
    const hermes = getBridge()?.hermes
    if (!hermes) { setSidebarStatus({ error: t('网关连接不可用') }); return }
    const generation = ++sidebarGeneration.current
    const current = () => generation === sidebarGeneration.current && hermesLoginVersion(accountId) === loginVersion
    const canUpdatePreview = useBotStore.getState().captureHermesSidebarRead?.()
    setSidebarStatus('loading')
    void hermes.rpc({ accountId, op: 'getSidebarSessions' }).then(response => {
      if (!current()) return
      if (!response.ok) {
        if (isUnsupportedRpc(response) && lastSidebarReadAt.current === undefined) {
          setSidebarSupported(false)
          setScopeMode('current')
          setSidebarStatus('idle')
          return
        }
        setSidebarStatus({ error: cleanSidebarError(response.message) ?? t('读取全部 Profile 会话失败，请重试') })
        return
      }
      const data = response.data as HermesSidebarSessionsResult | null | undefined
      if (!data || data.supported === false) {
        if (lastSidebarReadAt.current !== undefined) {
          setSidebarStatus({ error: t('暂时无法刷新全部 Profile 会话') })
          return
        }
        setSidebarSupported(false)
        setScopeMode('current')
        setSidebarStatus('idle')
        return
      }
      lastSidebarReadAt.current = Date.now()
      for (const { key } of SIDEBAR_SLICES) rememberMain(data[key]?.sessions ?? [], true)
      setPages(previous => mergeSessionRead(previous, currentProfile, { sidebarData: data }))
      setSidebarStatus('ready')
      if (canSendFromAccount(useBotStore.getState().accounts?.[accountId])) {
        useBotStore.getState().applySidebarSessionsSnapshot?.(accountId, data, canUpdatePreview)
      }
    }).catch(err => {
      if (current()) setSidebarStatus({ error: cleanSidebarError(err) ?? t('读取全部 Profile 会话失败，请重试') })
    })
    return () => { sidebarGeneration.current += 1 }
  }, [accountId, dashboard, scopeMode, revision, loginVersion, currentProfile, rememberMain])

  useEffect(() => {
    if (scopeMode !== 'current' || composing) return
    const hermes = getBridge()?.hermes
    if (!hermes) { setPageStatus({ error: t('网关连接不可用') }); return }
    const generation = pageGeneration.current
    const current = () => generation === pageGeneration.current && hermesLoginVersion(accountId) === loginVersion
    const load = async () => {
      try {
        const nextLimit = term ? Math.min(SEARCH_MAX_LIMIT, (page + 1) * SESSION_PAGE_SIZE) : SESSION_PAGE_SIZE
        const response = await hermes.rpc(term
          ? { accountId, op: 'searchSessions', query: term, limit: nextLimit, withPageInfo: true }
          : { accountId, op: 'listSessions', limit: SESSION_PAGE_SIZE, offset: page * SESSION_PAGE_SIZE, withPageInfo: true })
        if (!current()) return
        if (!response.ok) {
          // An empty page also proves this operation is supported for the current login.
          if (page || lastPageRead.current[pageKind] !== undefined || !isUnsupportedRpc(response)) {
            throw new Error(response.message)
          }
          setPages(previous => ({ ...previous, result: { term, hits: [], hasMore: false } }))
          setPageStatus('unsupported')
          return
        }
        // API Key and legacy replies are plain arrays. Dashboard pages account
        // for raw rows even when an entire page has been filtered out.
        const pageData = response.data as HermesSessionPage | HermesSessionSummary[] | undefined
        const batch = Array.isArray(pageData) ? pageData : pageData?.rows
        const rawCount = Array.isArray(pageData) ? pageData.length : pageData?.rawCount
        if (!Array.isArray(batch) || rawCount === undefined || !Number.isSafeInteger(rawCount) || rawCount < batch.length) {
          throw new Error(t('网关返回的会话格式无效'))
        }
        const incoming = batch.filter(row => row?.id)
        rememberMain(incoming)
        setPages(previous => {
          const pageStart = batch[0]?.id
          if (term) {
            const hits = mergeSessionPage([], incoming)
            const hasMore = nextLimit < SEARCH_MAX_LIMIT && rawCount >= nextLimit
            return mergeSessionRead(previous, currentProfile, { result: { term, hits, pageStart, hasMore } })
          }
          const prior = page ? previous.recent : []
          const seen = new Set(prior.map(row => row.id))
          const hasMore = rawCount >= SESSION_PAGE_SIZE &&
            (!page || !incoming.length || incoming.some(row => !seen.has(row.id)) || previous.result?.pageStart !== pageStart)
          return mergeSessionRead(previous, currentProfile, {
            recent: [...prior, ...incoming], result: { term, hits: [], pageStart, hasMore }
          })
        })
        lastPageRead.current[pageKind] = Date.now()
        setPageStatus('ready')
      } catch (err) {
        if (current()) setPageStatus({ error: cleanSidebarError(err) ?? t('读取会话失败，请重试') })
      }
    }
    const timer = setTimeout(() => void load(), term ? 250 : 0)
    return () => {
      pageGeneration.current += 1
      clearTimeout(timer)
    }
  }, [accountId, revision, retryAttempt, term, page, pageKind, composing, scopeMode, loginVersion, currentProfile, rememberMain])

  const runAction = async (action: () => Promise<void>) => {
    if (busy.current) return
    busy.current = true
    setWorking(true)
    setActionError(undefined)
    try {
      await action()
    } catch (err) {
      setActionError(cleanSidebarError(err))
    } finally {
      setWorking(false)
      busy.current = false
    }
  }

  const update = (target: HermesSessionSummary, patch: SessionPatch) => runAction(async () => {
    if (isForeignProfileRow(target) || isMainRow(target)) return
    if (patch.title === MAIN_SESSION_TITLE) throw new Error(t('「Bot Chat」保留给主对话，请使用其它名称'))
    // Keep reads intact behind the temporary edit. On failure removing it
    // reveals the latest server rows, including any concurrent refresh.
    const change = { profile: currentProfile, sessionId: target.id, patch }
    setPending(change)
    try {
      const saved = await saveSessionChange(accountId, loginVersion, change)
      if (!saved) return
      setPages(previous => applySessionChange(previous, saved))
      refresh()
    } finally {
      setPending(undefined)
    }
  })

  // A confirmed deletion outlives the panel, but never the login that requested it.
  const deletionIsCurrent = () => hermesLoginVersion(accountId) === loginVersion

  const remove = (row: HermesSessionSummary) => runAction(async () => {
    if (!deletionIsCurrent() || isForeignProfileRow(row) || isMainRow(row)) return
    const sessionId = row.id
    const state = useBotStore.getState()
    const active = state.bots.find(bot => bot.id === botId)
    if (active?.activeAccountId === accountId && active.activeSessionId === sessionId &&
        isHermesSessionCreationBlocked(state, botId)) return
    const response = await getBridge()?.hermes?.rpc({ accountId, op: 'deleteSession', sessionId })
    if (!deletionIsCurrent()) return
    if (!response?.ok) throw new Error(response?.message ? localizeText(response.message) : t('删除会话失败'))
    if (sessionDeletionRejected(response.data)) throw new Error(t('网关未确认删除会话，请刷新后重试'))
    await finishDeletion(botId, accountId, sessionId)
    if (deletionIsCurrent()) refresh()
  })

  const handleCountEmptySessions = () => runAction(async () => {
    setActionNotice(undefined)
    const hermes = getBridge()?.hermes
    if (!hermes) throw new Error(t('网关连接不可用'))
    const generation = visibilityGeneration.current
    const response = await hermes.rpc({ accountId, op: 'countEmptySessions' })
    if (!visibleRef.current || visibilityGeneration.current !== generation || hermesLoginVersion(accountId) !== loginVersion) return
    if (!response.ok) {
      if (isUnsupportedRpc(response)) {
        setActionNotice(t('当前网关不支持清理空会话'))
        return
      }
      throw new Error(response.message ? localizeText(response.message) : t('统计空会话失败'))
    }
    const data = response.data as HermesEmptySessionsCountResult | null | undefined
    if (!data || data.supported === false) {
      setActionNotice(t('当前网关不支持清理空会话'))
      return
    }
    const count = Number.isFinite(data.count) ? Math.max(0, Math.floor(data.count)) : 0
    if (count === 0) {
      setActionNotice(t('暂无可清理的空会话'))
      return
    }
    setEmptyDeleteCount(count)
  })

  const confirmDeleteEmptySessions = () => runAction(async () => {
    if (!deletionIsCurrent()) return
    setEmptyDeleteCount(undefined)
    setActionNotice(undefined)
    const hermes = getBridge()?.hermes
    if (!hermes) throw new Error(t('网关连接不可用'))
    const response = await hermes.rpc({ accountId, op: 'deleteEmptySessions' })
    if (!deletionIsCurrent()) return
    if (!response.ok) {
      if (isUnsupportedRpc(response)) {
        setActionNotice(t('当前网关不支持清理空会话'))
        return
      }
      throw new Error(response.message ? localizeText(response.message) : t('清理空会话失败'))
    }
    const data = response.data as HermesEmptySessionsDeleteResult | null | undefined
    if (!data || data.supported === false) {
      setActionNotice(t('当前网关不支持清理空会话'))
      return
    }
    if (!data.ok) throw new Error(t('网关未确认清理空会话，请刷新后重试'))
    const deletedCount = Number.isFinite(data.deleted) ? Math.max(0, Math.floor(data.deleted)) : 0
    setActionNotice(t('已清理 {count} 个空会话', { count: deletedCount }))
    refresh()
    await hermes.rpc({ accountId, op: 'countEmptySessions' }).catch(() => undefined)
  })

  const executeBulkDelete = (rawIds: string[]) => runAction(async () => {
    if (!deletionIsCurrent()) return
    setBulkConfirmIds(undefined)
    setActionNotice(undefined)
    const ids = rawIds.slice(0, MAX_BULK_DELETE_SESSIONS)
    if (ids.length === 0) return
    const hermes = getBridge()?.hermes
    if (!hermes) throw new Error(t('网关连接不可用'))
    const response = await hermes.rpc({ accountId, op: 'bulkDeleteSessions', ids })
    if (!deletionIsCurrent()) return
    if (!response.ok) {
      if (isUnsupportedRpc(response)) {
        setActionNotice(t('当前网关不支持批量删除会话'))
        return
      }
      throw new Error(response.message ? localizeText(response.message) : t('批量删除会话失败'))
    }
    const data = response.data as HermesBulkDeleteSessionsResult | null | undefined
    if (!data || data.supported === false) {
      setActionNotice(t('当前网关不支持批量删除会话'))
      return
    }
    if (!data.ok) throw new Error(t('网关未确认批量删除'))
    const skipped = Array.isArray(data.skippedActive)
      ? data.skippedActive.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
    const skippedSet = new Set(skipped)
    const deletedCount = Number.isFinite(data.deleted) ? Math.max(0, Math.floor(data.deleted)) : 0
    const eligible = ids.filter(id => !skippedSet.has(id))
    const reportedIds = data.deletedIds && new Set(data.deletedIds)
    const deletedIds = reportedIds ? eligible.filter(id => reportedIds.has(id))
      : deletedCount === eligible.length ? eligible : []
    if (deletedIds.length > 0) {
      const state = useBotStore.getState()
      const latestActiveSessionId = state.bots.find(bot => bot.id === botId)?.activeSessionId
      const deletedSet = new Set(deletedIds)
      setPages(previous => ({
        ...previous,
        recent: previous.recent.filter(row => !deletedSet.has(row.id)),
        result: previous.result && { ...previous.result, hits: previous.result.hits.filter(row => !deletedSet.has(row.id)) }
      }))
      for (const id of deletedIds) {
        if (id === latestActiveSessionId && state.finishHermesSessionDeletion) {
          await state.finishHermesSessionDeletion(botId, accountId, id)
          if (!deletionIsCurrent()) return
        } else {
          state.clearHermesSessionCache?.(accountId, id)
        }
      }
    }
    if (skippedSet.size > 0) {
      setActionNotice(t('已删除 {deleted} 个会话；另有 {skipped} 个正在运行中的活动会话已跳过', { deleted: deletedCount, skipped: skippedSet.size }))
      setSelectedIds(new Set(skipped.filter(id => ids.includes(id))))
    } else {
      setActionNotice(t('已删除 {deleted} 个会话', { deleted: deletedCount }))
      setSelectedIds(new Set())
      setSelectionMode(false)
    }
    refresh()
  })

  const branchRow = (row: HermesSessionSummary) => runAction(async () => {
    if (hermesLoginVersion(accountId) !== loginVersion) return
    setActionNotice(undefined)
    const state = useBotStore.getState()
    const bot = state.bots.find(item => item.id === botId)
    const branchFn = state.branchHermesSession
    if (branchFn) {
      const created = await branchFn(botId, { source: { accountId, sessionId: row.id } })
      const targetSessionId = created?.storedSessionId?.trim() || created?.sessionId?.trim()
      if (!targetSessionId) {
        setActionNotice(t('未能从该会话创建分支'))
        return
      }
      setActionNotice(t('已从会话创建分支'))
      refresh()
      return
    }
    const hermes = getBridge()?.hermes
    if (!hermes) throw new Error(t('网关连接不可用'))
    const response = await hermes.rpc({ accountId, op: 'branchStoredSession', parentSessionId: row.id })
    if (!response.ok) {
      if (isUnsupportedRpc(response)) {
        setActionNotice(t('当前网关不支持会话分支'))
        return
      }
      throw new Error(response.message ? localizeText(response.message) : t('创建分支会话失败'))
    }
    const created = response.data as HermesBranchStoredResult | null | undefined
    const targetSessionId = created?.storedSessionId?.trim() || created?.sessionId?.trim()
    if (!targetSessionId) throw new Error(t('网关未返回新分支会话 ID'))
    setActionNotice(t('已从会话创建分支'))
    const latest = useBotStore.getState()
    const currentBot = latest.bots.find(item => item.id === botId)
    if (hermesLoginVersion(accountId) === loginVersion && state.selectedBotId === botId && latest.selectedBotId === botId &&
        currentBot?.activeAccountId === accountId && currentBot.activeSessionId === bot?.activeSessionId) {
      await switchSession(botId, targetSessionId)
    }
    refresh()
  })

  const switchScopeMode = (nextMode: ScopeMode) => {
    if (nextMode === scopeMode) return
    setActionError(undefined)
    setActionNotice(undefined)
    setPointed(undefined)
    setBulkConfirmIds(undefined)
    setSelectionMode(false)
    setSelectedIds(new Set())
    setEditingKey(undefined)
    if (nextMode === 'current') {
      beginPageLoad()
      setPage(0)
    } else {
      setSidebarStatus('loading')
    }
    setScopeMode(nextMode)
  }

  const hits = term && result?.term === term ? result.hits : []
  // Clearing search restores every loaded page until a new first page succeeds.
  const local = term
    ? mergeSessionPage(recent, mainSession ? [mainSession] : []).filter(row => row.title?.toLowerCase().includes(term.toLowerCase()))
    : recent
  const knownMain = dashboard ? mainSession ?? (term ? recent.find(isMainSession) : undefined) : undefined
  // Keep the raw page and offset for pagination, but never expose a confirmed deletion.
  const rows = sessionListRows([...hits, ...local], knownMain, archivedOnly, term)
    .filter(row => !deleted.get(accountId)?.has(row.id))
    .map(row => ({ row, rowKey: row.id }))
  const sidebarSlices = SIDEBAR_SLICES.map(({ key, label }) => {
    const rawRows = scopeMode === 'all' ? sidebarData?.[key]?.sessions ?? [] : []
    const sliceRows = sidebarRows(key, rawRows).filter(({ row }) => {
      const owner = isForeignProfileRow(row) ? targets?.get(sidebarProfile(row))?.activeAccountId : accountId
      return !(owner && deleted.get(owner)?.has(row.id)) &&
        (!archivedOnly || row.archived) && matchesSessionFilter(row, term)
    })
    return { key, label, rows: sliceRows }
  })
  const visibleRows = scopeMode === 'all' ? sidebarSlices.flatMap(slice => slice.rows) : rows
  const pointedIndex = visibleRows.findIndex(item => item.rowKey === pointed)
  const enterTarget = visibleRows[pointedIndex]?.row ?? (term ? visibleRows[0]?.row : undefined)
  const isMainRow = (row: HermesSessionSummary) =>
    isMainSession(row) || (!isForeignProfileRow(row) && (mainIds.has(row.id) || Boolean(row.rootId && mainIds.has(row.rootId))))
  const editQuery = (value: string) => {
    if (scopeMode === 'current' && (value.trim() !== term || page)) beginPageLoad()
    setQuery(value)
    setPointed(undefined)
    setBulkConfirmIds(undefined)
    setPage(0)
  }
  const loading = scopeMode === 'all' ? sidebarStatus === 'loading' : pageStatus === 'loading'
  const failed = scopeMode === 'all' ? typeof sidebarStatus === 'object' : typeof pageStatus === 'object'
  const loadErrorMessage = scopeMode === 'all'
    ? (typeof sidebarStatus === 'object' ? sidebarStatus.error : undefined)
    : (typeof pageStatus === 'object' ? pageStatus.error : undefined)
  const hasMore = scopeMode === 'current' && pageStatus !== 'unsupported' && result?.term === term && result.hasMore
  const advance = () => {
    if (scopeMode !== 'current' || loading || composing || (!failed && !hasMore)) return
    beginPageLoad()
    if (failed) setRetryAttempt(retryAttempt + 1)
    else setPage(page + 1)
  }
  let emptyMessage = term ? t('没有找到匹配的会话') : t('No saved sessions yet')
  if (archivedOnly) emptyMessage = hasMore ? t('已加载的会话中没有归档') : term ? t('没有匹配的归档会话') : t('没有已归档的会话')
  if (loading) emptyMessage = term ? t('正在搜索…') : t('正在读取会话…')
  if (scopeMode === 'current' && pageStatus === 'unsupported') emptyMessage = t('此网关不支持此会话接口')
  const [gatewayTurns, setGatewayTurns] = useState(
    () => useHermesSessionActivity.getState()?.gatewayTurns ?? {}
  )
  useEffect(() => {
    if (!visible) return
    setGatewayTurns(useHermesSessionActivity.getState()?.gatewayTurns ?? {})
    return useHermesSessionActivity.subscribe?.(state => {
      setGatewayTurns(prev => (prev === state.gatewayTurns ? prev : state.gatewayTurns))
    })
  }, [visible])
  const deleteBlocked = (sessionId: string) =>
    (sessionId === activeSessionId && creationBlocked) ||
    Boolean(gatewayTurns[hermesModelTargetKey(accountId, sessionId)])
  const rowProtectionReason = (row: HermesSessionSummary, main: boolean): string | undefined => {
    if (main) return t('主对话受保护，不可删除')
    if (deleteBlocked(row.id)) return t('会话正在运行中，不可删除')
    if (isForeignProfileRow(row)) return t('其他 Profile 会话请切换至对应 Bot 后操作')
    return undefined
  }
  const selectableRowIds = Array.from(new Set(
    visibleRows
      .filter(({ row }) => !rowProtectionReason(row, isMainRow(row)))
      .map(({ row }) => row.id)
  ))
  const selectableRowIdSet = new Set(selectableRowIds)
  const selectableRowIdsKey = selectableRowIds.join('\0')
  const visibleSelectedIds = selectableRowIds.filter(id => selectedIds.has(id))
  const visibleSelectedSet = new Set(visibleSelectedIds)
  useEffect(() => {
    if (!selectionMode || loading) return
    const allowed = new Set(selectableRowIds)
    setSelectedIds(prev => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (allowed.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionMode, loading, selectableRowIdsKey])
  const cappedSelectableIds = selectableRowIds.slice(0, MAX_BULK_DELETE_SESSIONS)
  const allSelectableSelected = cappedSelectableIds.length > 0 && cappedSelectableIds.every(id => visibleSelectedSet.has(id))
  const toggleSelectRow = (sessionId: string) => {
    if (!selectableRowIdSet.has(sessionId)) return
    setSelectedIds(prev => {
      const next = new Set<string>()
      for (const id of selectableRowIds) {
        if (prev.has(id)) next.add(id)
      }
      if (next.has(sessionId)) {
        next.delete(sessionId)
        return next
      }
      if (next.size >= MAX_BULK_DELETE_SESSIONS) {
        setActionNotice(t('单次最多选择 {max} 个会话', { max: MAX_BULK_DELETE_SESSIONS }))
        return next
      }
      next.add(sessionId)
      return next
    })
  }
  const handleSelectAllDeletable = () => {
    if (allSelectableSelected) {
      setSelectedIds(new Set())
      return
    }
    if (selectableRowIds.length > MAX_BULK_DELETE_SESSIONS) {
      setActionNotice(t('已按上限选择前 {max} 个可删会话', { max: MAX_BULK_DELETE_SESSIONS }))
    }
    setSelectedIds(new Set(cappedSelectableIds))
  }
  const exitSelectionMode = () => {
    setSelectionMode(false)
    setSelectedIds(new Set())
    setBulkConfirmIds(undefined)
  }
  const activateRow = (row: HermesSessionSummary, trigger: HTMLElement) => {
    clearHoverPrefetch()
    if (dashboard && selectionMode) {
      if (!working && !rowProtectionReason(row, isMainRow(row))) toggleSelectRow(row.id)
      if (trigger.tagName === 'BUTTON') trigger.blur()
      return
    }
    const state = useBotStore.getState()
    const bot = state.bots.find(item => item.id === botId)
    const botProfile = bot?.hermesFace?.profile ?? 'default'
    if (scopeMode === 'all' && sidebarProfile(row) !== botProfile) {
      const profile = sidebarProfile(row)
      const targetBot = profileTargets(bot, state.bots, state.accounts).get(profile)
      if (!targetBot) {
        setActionNotice(t('Profile「{profile}」尚未在桌面端创建对应 Bot', { profile }))
      } else if (!state.deletedHermesSessions.get(targetBot.activeAccountId)?.has(row.id)) {
        if (state.selectedBotId !== targetBot.id) state.selectBot(targetBot.id)
        if (row.id !== targetBot.activeSessionId) void switchSession(targetBot.id, row.id)
      }
      trigger.blur()
      return
    }
    if (state.selectedBotId === botId && bot?.activeAccountId === accountId && row.id !== bot.activeSessionId &&
        !state.deletedHermesSessions.get(accountId)?.has(row.id)) void switchSession(botId, row.id)
    trigger.blur()
  }
  const sessionUpdatedAtMs = (value: number | string | null | undefined): number => {
    if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000
    if (typeof value === 'string' && value.trim()) {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) return parsed
    }
    return 0
  }

  const hoverPrefetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearHoverPrefetch = () => {
    if (hoverPrefetchTimer.current !== null) {
      clearTimeout(hoverPrefetchTimer.current)
      hoverPrefetchTimer.current = null
    }
  }
  useEffect(() => {
    if (selectionMode) clearHoverPrefetch()
  }, [selectionMode])
  useEffect(() => clearHoverPrefetch, [])

  const scheduleSessionPrefetch = (row: HermesSessionSummary, active: boolean, foreignProfile: boolean) => {
    if (active || foreignProfile || selectionMode || !dashboard) return
    clearHoverPrefetch()
    hoverPrefetchTimer.current = setTimeout(() => {
      hoverPrefetchTimer.current = null
      void useBotStore.getState().prefetchHermesSession?.(botId, row.id, sessionUpdatedAtMs(row.lastActive ?? row.startedAt))
    }, 120)
  }

  const renderRow = ({ row, rowKey }: SessionRow) => {
    const active = row.id === activeSessionId && !isForeignProfileRow(row)
    const main = isMainRow(row)
    const rawPreview = row.preview ?? ''
    const cleanedPreview = cleanSessionPreview(row)
    const title = row.title || (main ? MAIN_SESSION_TITLE : cleanedPreview || row.id)
    const snippet = scopeMode === 'current' && term && hits.includes(row) && rawPreview ? cleanedPreview : ''
    const detail = snippet.replace(/>>>(.*?)<<</g, '$1') || [cleanedPreview || null, row.model, typeof row.messageCount === 'number' ? t('{count} 条消息', { count: row.messageCount }) : null]
      .filter(Boolean).join(' · ') || row.id
    const protectionReason = rowProtectionReason(row, main)
    const foreignProfile = isForeignProfileRow(row)
    const checkboxDisabled = Boolean(protectionReason) || working
    return (
      <li key={rowKey} className={cn('group flex items-center gap-1 rounded-lg border pr-1 focus-within:bg-hover hover:bg-hover',
        active ? 'border-accent-600/40 bg-accent-50' : 'border-transparent',
        pointed === rowKey && 'bg-hover')}>
        {dashboard && selectionMode && (
          <input
            type="checkbox"
            checked={!protectionReason && visibleSelectedSet.has(row.id)}
            disabled={checkboxDisabled}
            title={protectionReason ?? t('选择会话 {title}', { title })}
            aria-label={protectionReason ? t('{title}（{reason}）', { title, reason: protectionReason }) : t('选择会话 {title}', { title })}
            onChange={() => { if (!protectionReason) toggleSelectRow(row.id) }}
            className="ml-2 size-3.5 shrink-0 cursor-pointer accent-accent-600 disabled:cursor-not-allowed disabled:opacity-40"
          />
        )}
        {editingKey === rowKey && !main && !foreignProfile ? (
          <InlineEdit value={row.title || ''} label={t('会话名称')} maxLength={120} className="flex-1"
            onCommit={value => void update(row, { title: value.trim() })} onDone={() => setEditingKey(undefined)} />
        ) : (
          <button type="button" aria-current={active ? 'true' : undefined}
            onPointerEnter={event => { if (event.pointerType !== 'touch') scheduleSessionPrefetch(row, active, foreignProfile) }}
            onPointerMove={() => { if (pointed !== rowKey) setPointed(rowKey) }}
            onPointerLeave={() => {
              clearHoverPrefetch()
              setPointed(current => current === rowKey ? undefined : current)
            }}
            onClick={event => activateRow(row, event.currentTarget)}
            className="min-w-0 flex-1 cursor-pointer rounded-lg px-2 py-2 text-left">
            <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
              {(main || row.pinned) && <Pin className="size-3 shrink-0 text-ink-muted" aria-label={t('已置顶')} />}
              <span className="truncate" title={title}>{title}</span>
              {row.profile && (
                <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-[10px] font-normal text-ink-muted">
                  {row.profile}
                </span>
              )}
              {row.archived && <span className="shrink-0 text-[10px] font-normal text-ink-muted">{t('已归档')}</span>}
            </span>
            <span className="block truncate text-[11px] text-ink-muted" title={detail}>{snippet ? snippet.split(/(>>>.*?<<<)/g).map((part, index) =>
              part.startsWith('>>>') && part.endsWith('<<<')
                ? <mark key={index} className="bg-transparent font-semibold text-ink">{part.slice(3, -3)}</mark> : part) : detail}</span>
          </button>
        )}
        {visible && (dashboard ? (
          <Menu>
            <MenuTrigger asChild>
              <IconButton label={t('会话操作 · {title}', { title })} size="sm" disabled={working}><Ellipsis aria-hidden /></IconButton>
            </MenuTrigger>
            <MenuContent align="start" side="left" onCloseAutoFocus={event => {
              if (editingKey === rowKey) event.preventDefault()
            }}>
              <MenuItem disabled={main || foreignProfile} onSelect={() => setEditingKey(rowKey)}><Pencil aria-hidden /> {t('重命名')}</MenuItem>
              <MenuItem disabled={main || foreignProfile} onSelect={() => void update(row, { pinned: !row.pinned })}>
                {row.pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}{row.pinned ? t('取消置顶') : t('置顶')}
              </MenuItem>
              <MenuItem disabled={main || foreignProfile} onSelect={() => void update(row, { archived: !row.archived })}>
                {row.archived ? <ArchiveRestore aria-hidden /> : <Archive aria-hidden />}{row.archived ? t('取消归档') : t('归档')}
              </MenuItem>
              <MenuItem disabled={working || foreignProfile} onSelect={() => void branchRow(row)}>
                <GitBranch aria-hidden /> {t('从会话分支')}
              </MenuItem>
              <MenuItem disabled={foreignProfile} onSelect={() => void runAction(async () => { await downloadHermesSession(accountId, row.id) })}>
                <Download aria-hidden /> {t('导出 JSON')}
              </MenuItem>
              <MenuSeparator />
              <MenuItem danger disabled={main || deleteBlocked(row.id) || foreignProfile} onSelect={() => setDeleting(row)}><Trash2 aria-hidden /> {t('Delete')}</MenuItem>
            </MenuContent>
          </Menu>
        ) : (
          <IconButton label={t('Delete')} size="sm" disabled={working || main || deleteBlocked(row.id)} onClick={() => setDeleting(row)}>
            <Trash2 aria-hidden />
          </IconButton>
        ))}
      </li>
    )
  }
  const sidebarPartialError = Boolean(scopeMode === 'all' && sidebarData && hasSidebarPartialFailure(sidebarData))
  return (
    <Section title={t('Sessions')} count={visibleRows.length || undefined} action={
      <div className="flex items-center gap-1">
        <span title={creationHint} className="inline-flex">
          <IconButton
            label={t('新建会话')}
            aria-description={creationHint}
            size="sm"
            disabled={Boolean(creationHint)}
            onClick={() => {
              if (creationHint || !currentBot || hermesLoginVersion(accountId) !== loginVersion) return
              void startNewSession(currentBot).then(created => {
                if (created && hermesLoginVersion(accountId) === loginVersion) refresh()
              })
            }}
          >
            <MessageSquarePlus aria-hidden />
          </IconButton>
        </span>
        <RefreshButton loading={loading} onClick={refresh} />
      </div>
    }>
      {dashboard && sidebarSupported && (
        <div className="mb-2 flex flex-wrap items-center gap-1 rounded-lg bg-hover p-0.5" role="group" aria-label={t('会话范围')}>
          <button
            type="button"
            aria-pressed={scopeMode === 'current'}
            onClick={() => switchScopeMode('current')}
            className={cn(
              'flex-1 rounded-md px-2 py-1 text-[11.5px] font-medium whitespace-nowrap transition-colors',
              scopeMode === 'current' ? 'bg-surface text-ink shadow-float' : 'text-ink-secondary hover:text-ink'
            )}
          >
            {t('当前会话配置')}
          </button>
          <button
            type="button"
            aria-pressed={scopeMode === 'all'}
            onClick={() => switchScopeMode('all')}
            className={cn(
              'flex-1 rounded-md px-2 py-1 text-[11.5px] font-medium whitespace-nowrap transition-colors',
              scopeMode === 'all' ? 'bg-surface text-ink shadow-float' : 'text-ink-secondary hover:text-ink'
            )}
          >
            {t('全部 Profile')}
          </button>
        </div>
      )}
      {dashboard && (
        <div className="mb-2 flex min-h-9 items-center gap-2 rounded-lg border border-line bg-canvas px-2.5 text-ink-muted hover:border-line-strong">
          <Search aria-hidden className="size-3.5 shrink-0 cursor-text" onClick={() => searchInput.current?.focus()} />
          <input ref={searchInput} type="search" value={query} aria-label={t('搜索会话全文')} placeholder={t('搜索会话名称或消息')}
            onCompositionStart={() => { if (scopeMode === 'current') beginPageLoad(); setComposing(true) }} onCompositionEnd={() => setComposing(false)}
            className="min-w-0 flex-1 bg-transparent py-1.5 text-[12px] text-ink outline-none placeholder:text-ink-muted [&::-webkit-search-cancel-button]:hidden"
            onChange={event => editQuery(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.key === 'Escape' && query) { event.preventDefault(); event.stopPropagation(); editQuery(''); return }
              if (event.key === 'Enter' && enterTarget) { event.preventDefault(); if (!event.repeat) activateRow(enterTarget, event.currentTarget); return }
              if (!visibleRows.length || !['ArrowDown', 'ArrowUp'].includes(event.key)) return
              event.preventDefault()
              const next = pointedIndex < 0 ? (event.key === 'ArrowDown' ? 0 : visibleRows.length - 1)
                : (pointedIndex + visibleRows.length + (event.key === 'ArrowDown' ? 1 : -1)) % visibleRows.length
              setPointed(visibleRows[next].rowKey)
              const item = scopeMode === 'current' ? list.current?.children[next] : groupedList.current?.querySelectorAll('li')[next]
              item?.scrollIntoView({ block: 'nearest' })
            }} />
          {query && <IconButton label={t('清除会话搜索')} size="sm" onClick={() => { editQuery(''); searchInput.current?.focus() }}><X /></IconButton>}
        </div>
      )}
      {dashboard && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          <button type="button" aria-pressed={archivedOnly} className="rounded-md px-2 py-1 text-xs aria-pressed:bg-active hover:bg-hover"
            onClick={() => { setArchivedOnly(value => !value); setPointed(undefined); setBulkConfirmIds(undefined) }}>{t('只看归档')}</button>
          <button type="button" disabled={working} className="rounded-md px-2 py-1 text-xs hover:bg-hover disabled:opacity-40"
            onClick={() => void handleCountEmptySessions()}>{t('清理空会话')}</button>
          <button type="button" aria-pressed={selectionMode} disabled={working}
            className="rounded-md px-2 py-1 text-xs aria-pressed:bg-active hover:bg-hover disabled:opacity-40"
            onClick={() => {
              setActionNotice(undefined)
              if (selectionMode) exitSelectionMode()
              else setSelectionMode(true)
            }}>{t('批量选择')}</button>
        </div>
      )}
      {dashboard && selectionMode && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5 rounded-lg border border-line bg-canvas/70 px-2 py-1.5 text-[11.5px]">
          <span className="text-ink-secondary tabular-nums">{t('已选 {count}/{max}', { count: visibleSelectedIds.length, max: MAX_BULK_DELETE_SESSIONS })}</span>
          <button type="button" disabled={working || selectableRowIds.length === 0}
            className="rounded px-1.5 py-0.5 text-ink-secondary hover:bg-hover hover:text-ink disabled:opacity-40"
            onClick={handleSelectAllDeletable}>
            {allSelectableSelected ? t('取消全选') : t('全选可删项')}
          </button>
          <button type="button" disabled={working}
            className="rounded px-1.5 py-0.5 text-ink-secondary hover:bg-hover hover:text-ink disabled:opacity-40"
            onClick={exitSelectionMode}>
            {t('退出')}
          </button>
          <Button size="sm" variant="danger" disabled={working || visibleSelectedIds.length === 0}
            className="ml-auto h-6 px-2 text-[11.5px]"
            onClick={() => setBulkConfirmIds(visibleSelectedIds)}>
            {t('删除所选 ({count})', { count: visibleSelectedIds.length })}
          </Button>
        </div>
      )}
      {sidebarPartialError && (
        <p role="status" className="mb-2 rounded-lg border border-status-attention/30 bg-status-attention/10 px-2.5 py-1.5 text-[11.5px] text-status-attention-ink">
          {t('部分 Profile 读取失败，已保留已加载条目')}
        </p>
      )}
      {actionNotice && (
        <p role="status" className="mb-2 rounded-lg border border-line bg-hover/70 px-2.5 py-1.5 text-[11.5px] text-ink-secondary">
          {actionNotice}
        </p>
      )}
      {failed && loadErrorMessage && <p role="alert" className="pb-1 text-[12px] text-status-error-ink">{localizeText(loadErrorMessage)}</p>}
      {actionError && <p role="alert" className="pb-1 text-[12px] text-status-error-ink">{localizeText(actionError)}</p>}
      {scopeMode === 'all' ? (
        visibleRows.length === 0 && !failed ? (
          <EmptyLine>{emptyMessage}</EmptyLine>
        ) : (
          <div ref={groupedList} className="flex flex-col gap-2.5" aria-busy={loading}>
            {sidebarSlices.map(slice => slice.rows.length > 0 && (
              <div key={slice.key}>
                <div className="mb-1 flex items-center justify-between px-1 text-[11px] font-medium text-ink-muted">
                  <span>{t(slice.label)}</span>
                  <span className="tabular-nums">{slice.rows.length}</span>
                </div>
                <ul className="flex flex-col gap-1">
                  {slice.rows.map(renderRow)}
                </ul>
              </div>
            ))}
          </div>
        )
      ) : (
        <>
          {rows.length === 0 && !failed && <EmptyLine>{emptyMessage}</EmptyLine>}
          {rows.length > 0 && (
            <ul ref={list} className="flex flex-col gap-1" aria-busy={loading}>
              {rows.map(renderRow)}
            </ul>
          )}
          {(hasMore || failed) && <Button size="sm" disabled={loading || composing} onClick={advance}>
            {loading ? t('正在加载…') : failed ? t('重试此页') : t('继续加载')}
          </Button>}
        </>
      )}
      {visible && deleting && <Dialog open onOpenChange={open => { if (!open) setDeleting(undefined) }} title={t('删除会话？')}
        onOpenAutoFocus={e => { e.preventDefault(); cancelButton.current?.focus() }}
        footer={<><Button ref={cancelButton} onClick={() => setDeleting(undefined)}>{t('取消')}</Button>
          <Button variant="danger" disabled={isMainRow(deleting) || deleteBlocked(deleting.id)} onClick={() => { const row = deleting; setDeleting(undefined); void remove(row) }}>{t('删除会话')}</Button></>}>
        <p className="break-words text-sm">{t('将从网关删除「{title}」及其会话记录。', { title: deleting.title || cleanSessionPreview(deleting) || deleting.id })}</p>
      </Dialog>}
      {visible && emptyDeleteCount !== undefined && <Dialog open onOpenChange={open => { if (!open) setEmptyDeleteCount(undefined) }} title={t('清理空会话？')}
        onOpenAutoFocus={e => { e.preventDefault(); emptyCancelButton.current?.focus() }}
        footer={<><Button ref={emptyCancelButton} onClick={() => setEmptyDeleteCount(undefined)}>{t('取消')}</Button>
          <Button variant="danger" disabled={working} onClick={() => void confirmDeleteEmptySessions()}>{t('清理空会话')}</Button></>}>
        <p className="break-words text-sm">{t('将清理 {count} 个已结束的空会话（没有对话消息的会话将被移除）。', { count: emptyDeleteCount })}</p>
      </Dialog>}
      {visible && bulkConfirmIds && (() => {
        const confirmableBulkIds = bulkConfirmIds.filter(id => selectableRowIdSet.has(id))
        return (
          <Dialog open onOpenChange={open => { if (!open) setBulkConfirmIds(undefined) }} title={t('删除所选会话？')}
            onOpenAutoFocus={e => { e.preventDefault(); bulkCancelButton.current?.focus() }}
            footer={<><Button ref={bulkCancelButton} onClick={() => setBulkConfirmIds(undefined)}>{t('取消')}</Button>
              <Button variant="danger" disabled={working || confirmableBulkIds.length === 0} onClick={() => void executeBulkDelete(confirmableBulkIds)}>{t('确认删除')}</Button></>}>
            <p className="break-words text-sm">{t('将删除已选择的 {count} 个会话及其记录，正在运行中的活动会话会被自动跳过。', { count: confirmableBulkIds.length })}</p>
          </Dialog>
        )
      })()}
    </Section>
  )
}
