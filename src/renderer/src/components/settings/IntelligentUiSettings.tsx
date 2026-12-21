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
import { Select } from '@/components/ui/Select'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { downloadBlob } from '@/lib/blobDownload'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { usePrefsStore } from '@/store/prefsStore'

type SkillSyncProbe =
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

export function IntelligentUiSettings() {
  const t = useT()
  const enabled = usePrefsStore((s) => s.hermesIntelligentUiEnabled)
  const setEnabled = usePrefsStore((s) => s.setHermesIntelligentUiEnabled)
  const storeAccounts = useBotStore((s) => s.accounts)
  const { copied, copy } = useClipboardFeedback(INTELLIGENT_UI_SKILL_VERSION)

  const [dashboardAccounts, setDashboardAccounts] = useState<HermesAuthStatus[]>([])
  const [selectedAccountId, setSelectedAccountId] = useState<string>('')
  const [probe, setProbe] = useState<SkillSyncProbe>({ state: 'idle' })
  const [syncing, setSyncing] = useState(false)
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const requestSeqRef = useRef(0)

  const accountsSignature = useMemo(
    () =>
      Object.values(storeAccounts)
        .filter((a) => a.platformId === 'hermes')
        .map((a) => `${a.id}:${a.status}:${a.label}`)
        .sort()
        .join('|'),
    [storeAccounts]
  )

  useEffect(() => {
    let disposed = false
    const bridge = getBridge()?.hermes
    if (!bridge) {
      setDashboardAccounts([])
      return
    }
    bridge
      .listAccounts()
      .then((rows) => {
        if (disposed) return
        const dashboards = rows.filter((row) => row.authMode === 'dashboard')
        setDashboardAccounts(dashboards)
        setSelectedAccountId((prev) =>
          prev && dashboards.some((row) => row.accountId === prev) ? prev : (dashboards[0]?.accountId ?? '')
        )
      })
      .catch(() => {
        if (!disposed) setDashboardAccounts([])
      })
    return () => {
      disposed = true
    }
  }, [accountsSignature])

  const selectedAccount = useMemo(
    () => dashboardAccounts.find((row) => row.accountId === selectedAccountId),
    [dashboardAccounts, selectedAccountId]
  )

  const checkGatewaySkill = useCallback(async (accountId: string) => {
    if (!accountId || !getBridge()?.hermes) {
      setProbe({ state: 'idle' })
      return
    }
    const seq = ++requestSeqRef.current
    const loginVersion = hermesLoginVersion(accountId)
    setProbe({ state: 'loading' })
    setStatusMessage(null)
    try {
      const view = await gatewayRpc<HermesSkillContentView>({
        accountId,
        op: 'getSkillContent',
        name: INTELLIGENT_UI_SKILL_NAME
      })
      if (seq !== requestSeqRef.current || hermesLoginVersion(accountId) !== loginVersion) return
      const content = view?.content ?? ''
      if (!content.trim()) {
        setProbe({ state: 'missing' })
        return
      }
      const remoteVersion = extractIntelligentUiSkillVersion(content)
      if (remoteVersion === INTELLIGENT_UI_SKILL_VERSION && content.trim() === INTELLIGENT_UI_SKILL_CONTENT.trim()) {
        setProbe({ state: 'synced', version: remoteVersion })
      } else {
        setProbe({ state: 'outdated', version: remoteVersion })
      }
    } catch (err) {
      if (seq !== requestSeqRef.current || hermesLoginVersion(accountId) !== loginVersion) return
      if (isNotFoundSkillError(err)) {
        setProbe({ state: 'missing' })
      } else {
        const message = err instanceof Error ? err.message : t('检查网关 Skill 状态失败')
        setProbe({ state: 'error', message })
      }
    }
  }, [t])

  useEffect(() => {
    if (!selectedAccountId) {
      setProbe({ state: 'idle' })
      setStatusMessage(null)
      return
    }
    void checkGatewaySkill(selectedAccountId)
  }, [selectedAccountId, checkGatewaySkill])

  const syncSkillToGateway = useCallback(async () => {
    if (!selectedAccountId || syncing) return
    const accountId = selectedAccountId
    const seq = ++requestSeqRef.current
    const loginVersion = hermesLoginVersion(accountId)
    setSyncing(true)
    setStatusMessage(null)
    try {
      const exists = probe.state === 'synced' || probe.state === 'outdated'
      if (exists) {
        try {
          await gatewayRpc({
            accountId,
            op: 'saveSkillContent',
            name: INTELLIGENT_UI_SKILL_NAME,
            content: INTELLIGENT_UI_SKILL_CONTENT
          })
        } catch (err) {
          if (!isNotFoundSkillError(err)) throw err
          await gatewayRpc({
            accountId,
            op: 'createSkill',
            name: INTELLIGENT_UI_SKILL_NAME,
            content: INTELLIGENT_UI_SKILL_CONTENT
          })
        }
      } else {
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
      if (seq !== requestSeqRef.current || hermesLoginVersion(accountId) !== loginVersion) return
      setProbe({ state: 'synced', version: INTELLIGENT_UI_SKILL_VERSION })
      setStatusMessage({ kind: 'ok', text: t('已同步 Intelligent UI Skill 到所选网关。') })
    } catch (err) {
      if (seq !== requestSeqRef.current || hermesLoginVersion(accountId) !== loginVersion) return
      const msg = err instanceof Error ? err.message : t('同步 Skill 失败，请重试。')
      setStatusMessage({ kind: 'error', text: msg })
    } finally {
      if (seq === requestSeqRef.current) setSyncing(false)
    }
  }, [selectedAccountId, syncing, probe.state, t])

  const exportSkillFile = useCallback(() => {
    const blob = new Blob([INTELLIGENT_UI_SKILL_CONTENT], { type: 'text/markdown;charset=utf-8' })
    downloadBlob(blob, 'SKILL.md')
  }, [])

  const accountOptions = useMemo(
    () =>
      dashboardAccounts.map((row) => {
        const base = row.displayName || row.baseUrl || row.accountId
        const profile = row.dashboardProfile
        return {
          value: row.accountId,
          label: profile && profile !== 'default' ? `${base} (${profile})` : base
        }
      }),
    [dashboardAccounts]
  )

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
              {t('将内置的 intelligent-ui Skill 同步到所选 Profile，引导模型按需生成交互界面。')}
            </p>
          </div>
          <span className="shrink-0 rounded-full border border-line bg-surface px-2 py-0.5 font-mono text-[10.5px] text-ink-muted">
            v{INTELLIGENT_UI_SKILL_VERSION}
          </span>
        </div>

        {dashboardAccounts.length > 0 ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              {accountOptions.length > 1 ? (
                <div className="min-w-[200px] flex-1">
                  <Select
                    aria-label={t('目标网关 Profile')}
                    value={selectedAccountId}
                    onValueChange={setSelectedAccountId}
                    options={accountOptions}
                  />
                </div>
              ) : (
                <span className="text-[12px] font-medium text-ink-secondary">
                  {accountOptions[0]?.label}
                </span>
              )}
              <div className="ml-auto flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!selectedAccount || probe.state === 'loading' || syncing}
                  onClick={() => selectedAccountId && void checkGatewaySkill(selectedAccountId)}
                >
                  <RefreshCw className="size-3" aria-hidden />
                  {t('检查')}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!selectedAccount || syncing}
                  onClick={() => void syncSkillToGateway()}
                >
                  <UploadCloud className="size-3.5" aria-hidden />
                  {syncing
                    ? t('同步中…')
                    : probe.state === 'outdated'
                      ? t('更新 Skill')
                      : probe.state === 'synced'
                        ? t('重新同步')
                        : t('安装到网关')}
                </Button>
              </div>
            </div>

            <div className="text-[11.5px] text-ink-muted">
              {probe.state === 'loading' && <span>{t('正在检查当前网关的 Skill 状态…')}</span>}
              {probe.state === 'synced' && (
                <span className="text-status-online-ink">
                  {t('已安装最新版本（v{version}）', { version: probe.version })}
                </span>
              )}
              {probe.state === 'outdated' && (
                <span className="text-status-attention-ink">
                  {probe.version
                    ? t('网关已安装 v{version}，可更新到 v{latest}', {
                        version: probe.version,
                        latest: INTELLIGENT_UI_SKILL_VERSION
                      })
                    : t('网关已有同名 Skill，点击可同步为内置版本。')}
                </span>
              )}
              {probe.state === 'missing' && <span>{t('当前网关尚未安装 intelligent-ui Skill。')}</span>}
              {probe.state === 'error' && (
                <span className="text-status-error-ink">{t(probe.message)}</span>
              )}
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
