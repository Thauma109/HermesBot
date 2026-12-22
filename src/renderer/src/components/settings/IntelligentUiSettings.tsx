import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Copy, Download, Eye, EyeOff, RefreshCw, Sparkles, UploadCloud } from 'lucide-react'
import {
  extractIntelligentUiSkillVersion,
  INTELLIGENT_UI_SKILL_CONTENT,
  INTELLIGENT_UI_SKILL_NAME,
  INTELLIGENT_UI_SKILL_VERSION
} from '@shared/intelligentUiSkill'
import type { HermesAuthStatus, HermesSkillContentView } from '@shared/ipc'
import { gatewayRpc } from '@/components/hermes/hermesGatewayData'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { downloadBlob } from '@/lib/blobDownload'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { isVisibleHermesBot } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { usePrefsStore } from '@/store/prefsStore'

export type SkillSyncProbe =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'synced'; version: string }
  | { state: 'outdated'; version: string | undefined }
  | { state: 'missing' }
  | { state: 'error'; message: string }

function isNotFoundSkillError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /404|not\s*found|不存在|未找到/i.test(msg)
}

function isAlreadyExistsSkillError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /409|already\s*exists|已存在/i.test(msg)
}

function accountDisplayLabel(row: HermesAuthStatus, botName?: string): string {
  const base = botName || row.displayName || row.baseUrl || row.accountId
  const profile = row.dashboardProfile
  return profile && profile !== 'default' ? `${base} (${profile})` : base
}

export function filterActiveDashboardAccounts(
  rows: HermesAuthStatus[],
  bots: ReturnType<typeof useBotStore.getState>['bots'],
  accounts: ReturnType<typeof useBotStore.getState>['accounts']
): Array<{ row: HermesAuthStatus; botName?: string }> {
  const visibleBotByAccountId = new Map<string, string>()
  for (const bot of bots) {
    if (!isVisibleHermesBot(bot, accounts)) continue
    for (const accId of bot.accountIds) {
      if (!visibleBotByAccountId.has(accId)) {
        visibleBotByAccountId.set(accId, bot.name)
      }
    }
    if (bot.activeAccountId && !visibleBotByAccountId.has(bot.activeAccountId)) {
      visibleBotByAccountId.set(bot.activeAccountId, bot.name)
    }
  }
  return rows
    .filter((row) => {
      if (row.authMode !== 'dashboard') return false
      if (row.signedIn === false) return false
      if (accounts[row.accountId]?.gatewaySignedOut === true) return false
      return visibleBotByAccountId.has(row.accountId)
    })
    .map((row) => ({ row, botName: visibleBotByAccountId.get(row.accountId) }))
}

async function upsertSkillOnGateway(accountId: string, knownExists: boolean): Promise<void> {
  if (knownExists) {
    try {
      await gatewayRpc({
        accountId,
        op: 'saveSkillContent',
        name: INTELLIGENT_UI_SKILL_NAME,
        content: INTELLIGENT_UI_SKILL_CONTENT
      })
      return
    } catch (err) {
      if (!isNotFoundSkillError(err)) throw err
      await gatewayRpc({
        accountId,
        op: 'createSkill',
        name: INTELLIGENT_UI_SKILL_NAME,
        content: INTELLIGENT_UI_SKILL_CONTENT
      })
      return
    }
  }
  try {
    await gatewayRpc({
      accountId,
      op: 'createSkill',
      name: INTELLIGENT_UI_SKILL_NAME,
      content: INTELLIGENT_UI_SKILL_CONTENT
    })
  } catch (err) {
    if (!isAlreadyExistsSkillError(err)) throw err
    await gatewayRpc({
      accountId,
      op: 'saveSkillContent',
      name: INTELLIGENT_UI_SKILL_NAME,
      content: INTELLIGENT_UI_SKILL_CONTENT
    })
  }
}

export function IntelligentUiSettings() {
  const t = useT()
  const enabled = usePrefsStore((s) => s.hermesIntelligentUiEnabled)
  const setEnabled = usePrefsStore((s) => s.setHermesIntelligentUiEnabled)
  const storeBots = useBotStore((s) => s.bots)
  const storeAccounts = useBotStore((s) => s.accounts)
  const { copied, copy } = useClipboardFeedback(INTELLIGENT_UI_SKILL_VERSION)

  const [rawDashboardAccounts, setRawDashboardAccounts] = useState<HermesAuthStatus[]>([])
  const [probesByAccount, setProbesByAccount] = useState<Record<string, SkillSyncProbe>>({})
  const [syncingIds, setSyncingIds] = useState<Record<string, boolean>>({})
  const [syncingAll, setSyncingAll] = useState(false)
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)

  const probeSeqMapRef = useRef<Record<string, number>>({})
  const syncSeqMapRef = useRef<Record<string, number>>({})
  const probesRef = useRef<Record<string, SkillSyncProbe>>({})
  const mountedRef = useRef(true)
  probesRef.current = probesByAccount

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const accountsSignature = useMemo(
    () =>
      [
        ...Object.values(storeAccounts)
          .filter((a) => a.platformId === 'hermes')
          .map((a) => `${a.id}:${a.status}:${a.label}:${a.gatewaySignedOut ? 1 : 0}`)
          .sort(),
        ...storeBots
          .filter((b) => b.platformId === 'hermes')
          .map((b) => `${b.id}:${b.name}:${b.activeAccountId}:${b.hermesProfileMissing ? 1 : 0}`)
          .sort()
      ].join('|'),
    [storeAccounts, storeBots]
  )

  useEffect(() => {
    let disposed = false
    const bridge = getBridge()?.hermes
    if (!bridge) {
      setRawDashboardAccounts([])
      return
    }
    bridge
      .listAccounts()
      .then((rows) => {
        if (disposed) return
        setRawDashboardAccounts(rows.filter((row) => row.authMode === 'dashboard'))
      })
      .catch(() => {
        if (!disposed) setRawDashboardAccounts([])
      })
    return () => {
      disposed = true
    }
  }, [accountsSignature])

  const activeDashboardEntries = useMemo(
    () => filterActiveDashboardAccounts(rawDashboardAccounts, storeBots, storeAccounts),
    [rawDashboardAccounts, storeBots, storeAccounts]
  )

  const dashboardAccounts = useMemo(
    () => activeDashboardEntries.map((entry) => entry.row),
    [activeDashboardEntries]
  )

  const botNameByAccountId = useMemo(
    () => new Map(activeDashboardEntries.map((entry) => [entry.row.accountId, entry.botName])),
    [activeDashboardEntries]
  )

  const checkAccountSkill = useCallback(async (accountId: string) => {
    if (!accountId || !getBridge()?.hermes) return
    const seq = (probeSeqMapRef.current[accountId] ?? 0) + 1
    probeSeqMapRef.current[accountId] = seq
    const loginVersion = hermesLoginVersion(accountId)
    setProbesByAccount((prev) => ({ ...prev, [accountId]: { state: 'loading' } }))
    try {
      const view = await gatewayRpc<HermesSkillContentView>({
        accountId,
        op: 'getSkillContent',
        name: INTELLIGENT_UI_SKILL_NAME
      })
      if (!mountedRef.current || probeSeqMapRef.current[accountId] !== seq || hermesLoginVersion(accountId) !== loginVersion) return
      const content = view?.content ?? ''
      if (!content.trim()) {
        setProbesByAccount((prev) => ({ ...prev, [accountId]: { state: 'missing' } }))
        return
      }
      const remoteVersion = extractIntelligentUiSkillVersion(content)
      if (remoteVersion === INTELLIGENT_UI_SKILL_VERSION && content.trim() === INTELLIGENT_UI_SKILL_CONTENT.trim()) {
        setProbesByAccount((prev) => ({ ...prev, [accountId]: { state: 'synced', version: remoteVersion } }))
      } else {
        setProbesByAccount((prev) => ({ ...prev, [accountId]: { state: 'outdated', version: remoteVersion } }))
      }
    } catch (err) {
      if (!mountedRef.current || probeSeqMapRef.current[accountId] !== seq || hermesLoginVersion(accountId) !== loginVersion) return
      if (isNotFoundSkillError(err)) {
        setProbesByAccount((prev) => ({ ...prev, [accountId]: { state: 'missing' } }))
      } else {
        const message = err instanceof Error ? err.message : t('检查网关 Skill 状态失败')
        setProbesByAccount((prev) => ({ ...prev, [accountId]: { state: 'error', message } }))
      }
    }
  }, [t])

  const dashboardIdsKey = useMemo(
    () => dashboardAccounts.map((row) => row.accountId).join('\0'),
    [dashboardAccounts]
  )

  const checkAllAccounts = useCallback(async (ids?: string[]) => {
    const targets = ids ?? dashboardAccounts.map((row) => row.accountId)
    if (!targets.length) return
    setStatusMessage(null)
    await Promise.all(targets.map((id) => checkAccountSkill(id)))
  }, [dashboardAccounts, checkAccountSkill])

  useEffect(() => {
    if (!dashboardIdsKey) {
      setProbesByAccount({})
      setSyncingIds({})
      setStatusMessage(null)
      return
    }
    const ids = dashboardIdsKey.split('\0').filter(Boolean)
    const idSet = new Set(ids)
    setProbesByAccount((prev) => {
      const next: Record<string, SkillSyncProbe> = {}
      for (const id of ids) {
        if (prev[id]) next[id] = prev[id]
      }
      return next
    })
    for (const key of Object.keys(syncSeqMapRef.current)) {
      if (!idSet.has(key)) delete syncSeqMapRef.current[key]
    }
    void Promise.all(ids.map((id) => checkAccountSkill(id)))
  }, [dashboardIdsKey, checkAccountSkill])

  const syncSingleAccount = useCallback(async (accountId: string, showBanner = true): Promise<boolean> => {
    if (!accountId || !getBridge()?.hermes) return false
    const seq = (syncSeqMapRef.current[accountId] ?? 0) + 1
    syncSeqMapRef.current[accountId] = seq
    const loginVersion = hermesLoginVersion(accountId)
    const currentProbe = probesRef.current[accountId]
    const knownExists = currentProbe?.state === 'synced' || currentProbe?.state === 'outdated'

    setSyncingIds((prev) => ({ ...prev, [accountId]: true }))
    if (showBanner) setStatusMessage(null)
    try {
      await upsertSkillOnGateway(accountId, knownExists)
      if (!mountedRef.current || syncSeqMapRef.current[accountId] !== seq || hermesLoginVersion(accountId) !== loginVersion) return false
      probeSeqMapRef.current[accountId] = (probeSeqMapRef.current[accountId] ?? 0) + 1
      setProbesByAccount((prev) => ({
        ...prev,
        [accountId]: { state: 'synced', version: INTELLIGENT_UI_SKILL_VERSION }
      }))
      if (showBanner) {
        setStatusMessage({ kind: 'ok', text: t('已同步 Intelligent UI Skill 到所选网关。') })
      }
      return true
    } catch (err) {
      if (!mountedRef.current || syncSeqMapRef.current[accountId] !== seq || hermesLoginVersion(accountId) !== loginVersion) return false
      const msg = err instanceof Error ? t(err.message) : t('同步 Skill 失败，请重试。')
      setProbesByAccount((prev) => ({
        ...prev,
        [accountId]: { state: 'error', message: msg }
      }))
      if (showBanner) {
        setStatusMessage({ kind: 'error', text: msg })
      }
      return false
    } finally {
      if (mountedRef.current && syncSeqMapRef.current[accountId] === seq) {
        setSyncingIds((prev) => {
          if (!prev[accountId]) return prev
          const next = { ...prev }
          delete next[accountId]
          return next
        })
      }
    }
  }, [t])

  const summary = useMemo(() => {
    const total = dashboardAccounts.length
    let synced = 0
    let loading = 0
    const pendingIds: string[] = []
    for (const row of dashboardAccounts) {
      const p = probesByAccount[row.accountId]
      if (p?.state === 'synced') {
        synced++
      } else {
        if (p?.state === 'loading') loading++
        pendingIds.push(row.accountId)
      }
    }
    return { total, synced, loading, pendingIds }
  }, [dashboardAccounts, probesByAccount])

  const anySyncing = syncingAll || Object.keys(syncingIds).length > 0

  const syncAllAccounts = useCallback(async () => {
    if (!dashboardAccounts.length || anySyncing) return
    const targets = summary.pendingIds.length > 0
      ? summary.pendingIds
      : dashboardAccounts.map((row) => row.accountId)
    setSyncingAll(true)
    setStatusMessage(null)
    try {
      const results = await Promise.all(targets.map((id) => syncSingleAccount(id, false)))
      if (!mountedRef.current) return
      const okCount = results.filter(Boolean).length
      const failCount = targets.length - okCount
      if (failCount === 0) {
        setStatusMessage({
          kind: 'ok',
          text:
            targets.length === 1
              ? t('已同步 Intelligent UI Skill 到所选网关。')
              : t('已同步全部 {count} 个网关 Profile。', { count: okCount })
        })
      } else {
        setStatusMessage({
          kind: 'error',
          text: t('已同步 {ok}/{total} 个网关，{failed} 个失败，请查看下方详情。', {
            ok: okCount,
            total: targets.length,
            failed: failCount
          })
        })
      }
    } finally {
      if (mountedRef.current) setSyncingAll(false)
    }
  }, [dashboardAccounts, anySyncing, summary.pendingIds, syncSingleAccount, t])

  const exportSkillFile = useCallback(() => {
    const blob = new Blob([INTELLIGENT_UI_SKILL_CONTENT], { type: 'text/markdown;charset=utf-8' })
    downloadBlob(blob, 'SKILL.md')
  }, [])

  const renderProbeStatus = (probe: SkillSyncProbe | undefined) => {
    if (!probe || probe.state === 'idle') {
      return <span className="text-ink-muted">{t('待检查')}</span>
    }
    if (probe.state === 'loading') {
      return <span className="text-ink-muted">{t('检查中…')}</span>
    }
    if (probe.state === 'synced') {
      return (
        <span className="text-status-online-ink">
          {t('已安装最新版本（v{version}）', { version: probe.version })}
        </span>
      )
    }
    if (probe.state === 'outdated') {
      return (
        <span className="text-status-attention-ink">
          {probe.version
            ? t('已安装 v{version}，可更新到 v{latest}', {
                version: probe.version,
                latest: INTELLIGENT_UI_SKILL_VERSION
              })
            : t('已有同名 Skill，可同步为内置版本')}
        </span>
      )
    }
    if (probe.state === 'missing') {
      return <span className="text-ink-muted">{t('尚未安装')}</span>
    }
    return <span className="text-status-error-ink">{t(probe.message)}</span>
  }

  return (
    <div className="px-4 py-3.5 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Sparkles className="size-3.5 text-accent-600" aria-hidden />
            <p className="text-[13.5px] font-medium text-ink">Intelligent UI</p>
          </div>
          <p className="mt-0.5 text-[12px] text-ink-secondary">
            {t('本机设置。在 Bot 回复中渲染原生交互界面（iui）与隔离 HTML 沙箱（iui-html）。')}
          </p>
        </div>
        <SwitchPill
          aria-label={t('启用 Intelligent UI')}
          checked={enabled}
          onCheckedChange={setEnabled}
        />
      </div>

      <div className="rounded-xl border border-line bg-main/60 p-3 space-y-2.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[12.5px] font-medium text-ink">{t('网关 Skill 同步')}</p>
            <p className="mt-0.5 text-[11.5px] text-ink-secondary">
              {t('将内置的 intelligent-ui Skill 同步到网关 Profile，引导模型按需生成交互界面。')}
            </p>
          </div>
          <span className="shrink-0 rounded-full border border-line bg-surface px-2 py-0.5 font-mono text-[10.5px] text-ink-muted">
            v{INTELLIGENT_UI_SKILL_VERSION}
          </span>
        </div>

        {dashboardAccounts.length > 0 ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11.5px] text-ink-muted tabular-nums">
                {summary.loading > 0
                  ? t('正在检查网关状态…（{synced}/{total} 已同步）', {
                      synced: summary.synced,
                      total: summary.total
                    })
                  : t('已同步 {synced} / {total} 个网关', {
                      synced: summary.synced,
                      total: summary.total
                    })}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={summary.loading > 0 || anySyncing}
                  onClick={() => void checkAllAccounts()}
                >
                  <RefreshCw className={cn('size-3', summary.loading > 0 && 'animate-spin')} aria-hidden />
                  {dashboardAccounts.length > 1 ? t('全部检查') : t('检查')}
                </Button>
                <Button
                  size="sm"
                  variant={summary.pendingIds.length > 0 ? 'primary' : 'secondary'}
                  disabled={anySyncing}
                  onClick={() => void syncAllAccounts()}
                >
                  <UploadCloud className="size-3.5" aria-hidden />
                  {syncingAll
                    ? t('同步中…')
                    : dashboardAccounts.length > 1
                      ? summary.pendingIds.length > 0
                        ? t('一键同步全部 ({count})', { count: summary.pendingIds.length })
                        : t('全部重新同步')
                      : summary.pendingIds.length === 0
                        ? t('重新同步')
                        : probesByAccount[dashboardAccounts[0]!.accountId]?.state === 'outdated'
                          ? t('更新 Skill')
                          : t('安装到网关')}
                </Button>
              </div>
            </div>

            <div className="max-h-60 divide-y divide-line overflow-y-auto rounded-lg border border-line bg-surface">
              {dashboardAccounts.map((row) => {
                const probe = probesByAccount[row.accountId]
                const rowSyncing = Boolean(syncingIds[row.accountId])
                const rowLoading = probe?.state === 'loading'
                const label = accountDisplayLabel(row, botNameByAccountId.get(row.accountId))
                const actionLabel = rowSyncing
                  ? t('同步中…')
                  : probe?.state === 'outdated'
                    ? t('更新')
                    : probe?.state === 'synced'
                      ? t('重同步')
                      : t('安装')
                return (
                  <div
                    key={row.accountId}
                    className="flex items-center justify-between gap-2 px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[12.5px] font-medium text-ink">{label}</p>
                      <p className="mt-0.5 truncate text-[11px]" title={probe?.state === 'error' ? t(probe.message) : undefined}>
                        {renderProbeStatus(probe)}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={rowLoading || rowSyncing}
                        onClick={() => void checkAccountSkill(row.accountId)}
                        title={t('检查')}
                        aria-label={`${t('检查')} ${label}`}
                        className="grid size-6 place-items-center rounded-md text-ink-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40"
                      >
                        <RefreshCw className={cn('size-3', rowLoading && 'animate-spin')} aria-hidden />
                      </button>
                      <Button
                        size="sm"
                        variant={probe?.state === 'synced' ? 'ghost' : 'secondary'}
                        disabled={rowSyncing || syncingAll}
                        onClick={() => void syncSingleAccount(row.accountId)}
                      >
                        {actionLabel}
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ) : (
          <p className="text-[11.5px] text-ink-muted">
            {t('通过 Hermes Dashboard 连接后可一键同步到网关；API Key 模式可复制或导出 SKILL.md 手动安装。')}
          </p>
        )}

        {statusMessage && (
          <p
            role={statusMessage.kind === 'error' ? 'alert' : 'status'}
            className={
              statusMessage.kind === 'error'
                ? 'text-[12px] text-status-error-ink'
                : 'text-[12px] text-status-online-ink'
            }
          >
            {statusMessage.text}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <Button size="sm" variant="secondary" onClick={() => void copy(INTELLIGENT_UI_SKILL_CONTENT)}>
            {copied ? <Check className="size-3 text-status-online-ink" aria-hidden /> : <Copy className="size-3" aria-hidden />}
            {copied ? t('已复制 SKILL.md') : t('复制 SKILL.md')}
          </Button>
          <Button size="sm" variant="secondary" onClick={exportSkillFile}>
            <Download className="size-3" aria-hidden />
            {t('导出 SKILL.md')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setPreviewOpen((v) => !v)}>
            {previewOpen ? <EyeOff className="size-3" aria-hidden /> : <Eye className="size-3" aria-hidden />}
            {previewOpen ? t('收起预览') : t('查看 Skill 内容')}
          </Button>
        </div>

        {previewOpen && (
          <pre className="max-h-56 overflow-auto rounded-lg border border-line bg-surface p-2.5 font-mono text-[11px] leading-[1.5] text-ink-secondary">
            <code>{INTELLIGENT_UI_SKILL_CONTENT}</code>
          </pre>
        )}
      </div>
    </div>
  )
}
