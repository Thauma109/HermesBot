import { syncHermesProfiles } from '@/services/hermesProfiles'
import { normalizeHermesBaseUrl } from '@shared/hermesApiUrl'
import { blankHermesLogin, HermesDashboardLoginFields, HermesSignInMethod, type HermesSignInMode } from './HermesSignInFields'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createId } from '@shared/id'
import type { HermesAuthStatus } from '@shared/ipc'
import { CheckCircle2, LogOut, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { getPlatform } from '@adapters/platforms'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { SwitchPill } from '@/components/ui/Controls'
import { PlatformGlyph } from '@/components/ui/PlatformGlyph'
import { StatusDot } from '@/components/ui/Status'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { localizeText, t } from '@/lib/i18n'
import { apiAddressChange, canUseDashboardLogin, isVisibleHermesBot } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { holdApiAddressChange } from '@/store/botStoreAccounts'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'

function addressFor(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined
  try {
    return normalizeHermesBaseUrl(value)
  } catch {
    return undefined
  }
}

function originFor(value: string | undefined) {
  const address = addressFor(value)
  return address && new URL(address).origin
}

export function HermesAccountsSettingsPanel() {
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const addBot = useBotStore((s) => s.addBot)
  const selectBot = useBotStore((s) => s.selectBot)
  const connectAccount = useBotStore((s) => s.connectAccount)
  const signOutAccount = useBotStore((s) => s.signOutAccount)
  const removeBot = useBotStore((s) => s.removeBot)

  const hermesAccounts = Object.values(accounts).filter((a) => a.platformId === 'hermes')
  const hermesBots = bots.filter((b) => b.platformId === 'hermes')
  const missingAccounts = new Set(hermesBots.filter(bot => bot.hermesProfileMissing).flatMap(bot => bot.accountIds))

  const [metaMap, setMetaMap] = useState<Record<string, HermesAuthStatus>>({})
  const [metaError, setMetaError] = useState<string>()
  const [metaLoaded, setMetaLoaded] = useState(false)
  const metaRevision = useRef(0)
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null)
  const [addressChange, setAddressChange] = useState<{ accountId: string; version: number; from?: string; to: string }>()
  const cancelAddressChange = useRef<HTMLButtonElement>(null)
  const [deleteTargetGroup, setDeleteTargetGroup] = useState<string>()
  const [nameInput, setNameInput] = useState('')
  const [baseUrlInput, setBaseUrlInput] = useState('')
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [mode, setMode] = useState<HermesSignInMode>('dashboard')
  const [dashboardLogin, setDashboardLogin] = useState(blankHermesLogin)
  const [modelInput, setModelInput] = useState('')
  const [useLocalKey, setUseLocalKey] = useState(false)
  const [localKeyOrigin, setLocalKeyOrigin] = useState<string>()
  const urlRevision = useRef(0)
  const [localVersion, setLocalVersion] = useState<string>()
  const [localReachable, setLocalReachable] = useState(false)
  const operating = useRef(false)
  const refreshPending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [detecting, setDetecting] = useState(false)
  const [hint, setHint] = useState<string>()
  const [error, setError] = useState<string>()
  const currentOrigin = originFor(baseUrlInput)
  const savedAccount = editingAccountId ? metaMap[editingAccountId] : undefined
  const canReuseSavedKey = Boolean(savedAccount?.hasApiKey && currentOrigin && currentOrigin === originFor(savedAccount.baseUrl))
  const canUseLocalKey = Boolean(currentOrigin && currentOrigin === localKeyOrigin)
  const savedAddress = addressFor(savedAccount?.baseUrl)
  const editingApiKeyUrlChanged = Boolean(editingAccountId && mode === 'api-key' && baseUrlInput.trim() &&
    (!savedAddress || addressFor(baseUrlInput) !== savedAddress))
  const addressWarning = savedAddress
    ? t('更换地址成功后，会清空此 Bot 的本地会话和草稿（含附件）。如需保留旧记录，请先取消编辑，再添加新网关。')
    : t('无法确认新地址是否与原地址相同。更换地址成功后，会清空此 Bot 的本地会话和草稿（含附件）。如需保留旧记录，请先取消编辑，再添加新网关。')

  const refreshMeta = useCallback(async () => {
    const hermes = getBridge()?.hermes
    if (!hermes?.listAccounts) return
    refreshPending.current = false
    const revision = ++metaRevision.current
    try {
      const list = await hermes.listAccounts()
      if (revision !== metaRevision.current) return
      const next: Record<string, HermesAuthStatus> = {}
      for (const item of list) next[item.accountId] = item
      setMetaMap(next)
      setMetaLoaded(true)
      setMetaError(undefined)
      return next
    } catch (err) {
      if (revision !== metaRevision.current) return
      setMetaError(t('读取网关列表失败：{reason}', { reason: localizeText(err instanceof Error ? err.message : String(err)) }))
    }
  }, [])

  const detectLocal = useCallback(async (fillUrl: boolean) => {
    const hermes = getBridge()?.hermes
    if (!hermes?.detectLocal) return
    const revision = urlRevision.current
    setDetecting(true)
    try {
      const info = await hermes.detectLocal()
      setLocalReachable(info.reachable)
      setLocalVersion(info.version)
      setLocalKeyOrigin(info.hasLocalEnvKey ? originFor(info.baseUrl) : undefined)
      if (fillUrl && info.baseUrl && revision === urlRevision.current) {
        setBaseUrlInput(info.baseUrl)
        setUseLocalKey(false)
      }
    } catch {
      /* ignore */
    } finally {
      setDetecting(false)
    }
  }, [])

  useEffect(() => {
    void refreshMeta()
  }, [refreshMeta])

  useEffect(() => {
    const refreshIfIdle = () => {
      if (operating.current) refreshPending.current = true
      else void refreshMeta()
    }
    const stopLogin = onHermesLoginChange(refreshIfIdle)
    const stopEvents = getBridge()?.hermes?.onEvent?.(event => {
      if (event.type === 'login' || event.type === 'authExpired') refreshIfIdle()
    })
    return () => {
      stopLogin()
      stopEvents?.()
    }
  }, [refreshMeta])

  const handleSave = async () => {
    if (operating.current) return
    const hermes = getBridge()?.hermes
    if (!hermes?.configure) {
      setError(t('需要在 Electron 桌面端中配置 Hermes'))
      return
    }
    operating.current = true
    setBusy(true)
    setError(undefined)
    setHint(undefined)
    let loginSucceeded = false
    let addressHold: ReturnType<typeof holdApiAddressChange>
    let stopWatching: (() => void) | undefined
    try {
      const isEdit = Boolean(editingAccountId)
      const accountId = editingAccountId || createId('acc')
      const displayName = nameInput.trim() || savedAccount?.displayName || 'Hermes'
      // The main process broadcasts this save's login before configure resolves.
      // Keep watching until the reply even if the settings panel is closed.
      let version = hermesLoginVersion(accountId)
      if (editingApiKeyUrlChanged) {
        addressHold = holdApiAddressChange(accountId, useBotStore.getState, useBotStore.setState)
      }
      if (editingApiKeyUrlChanged ? !addressHold : apiAddressChange(useBotStore.getState().accounts[accountId])) {
        setError(t('正在更换 API Server 地址，请稍候。'))
        return
      }
      if (editingApiKeyUrlChanged) {
        stopWatching = hermes.onEvent?.(event => {
          if (event.type === 'login' && event.signedIn && event.authMode === 'api-key' && event.accountId === accountId) {
            version = hermesLoginVersion(accountId)
            stopWatching?.()
            stopWatching = undefined
          }
        })
      }
      const st = await hermes.configure({
        accountId,
        baseUrl: baseUrlInput.trim(),
        ...(mode === 'dashboard' ? { dashboardLogin } : {
          apiKey: apiKeyInput.trim() || undefined,
          keepExistingKey: canReuseSavedKey && !apiKeyInput.trim() && !useLocalKey,
          useLocalKey: canUseLocalKey && !apiKeyInput.trim() && useLocalKey
        }),
        model: mode === 'api-key' ? modelInput.trim() || undefined : undefined,
        displayName
      })
      if (!st.signedIn) {
        setError(st.error ? localizeText(st.error) : t('无法连接 Hermes API Server，请检查服务地址和 API_SERVER_KEY'))
        return
      }
      if (editingApiKeyUrlChanged && (!addressHold?.current() || st.authMode === 'dashboard' || st.accountId !== accountId ||
          hermesLoginVersion(accountId) !== version || !st.baseUrl || addressFor(st.baseUrl) !== addressFor(baseUrlInput))) {
        setError(t('网关配置已变化，请重新检查地址后再试。'))
        return
      }
      loginSucceeded = true
      if (st.authMode === 'dashboard') {
        // The saved login can be rendered even when refreshing the account list fails.
        metaRevision.current++
        setMetaMap(previous => {
          const next: Record<string, HermesAuthStatus> = {
            ...previous,
            [st.accountId]: { ...previous[st.accountId], authExpired: undefined, ...st }
          }
          if (st.dashboardGroup) {
            for (const [id, entry] of Object.entries(next)) {
              if (entry.dashboardGroup === st.dashboardGroup && id !== st.accountId) {
                next[id] = { ...entry, signedIn: true, authExpired: undefined }
              }
            }
          }
          if (editingAccountId && editingAccountId !== st.accountId && next[editingAccountId] &&
              (!st.dashboardGroup || next[editingAccountId].dashboardGroup !== st.dashboardGroup)) {
            next[editingAccountId] = { ...next[editingAccountId], signedIn: false }
          }
          return next
        })
        setHint(t('网关已登录'))
        let importError: { message: string } | undefined
        try {
          const { total } = await syncHermesProfiles(st.accountId)
          setHint(t('网关已登录，已同步 {total} 个 Bot', { total }))
        } catch (error) {
          importError = { message: error instanceof Error ? error.message : String(error) }
        }
        const latest = await refreshMeta()
        if (importError) {
          const account = latest?.[st.accountId]
          const action = latest && !account
            ? t('该网关已从列表移除，请重新添加。')
            : account?.authExpired
              ? t('登录已过期，请重新登录。')
              : account?.signedIn === false
                ? t('该网关已断开，请重新登录。')
                : t('可在下方网关列表点「同步 Bot」重试。若登录已过期，请重新登录。')
          if (latest && (!account?.signedIn || account.authExpired)) setHint(undefined)
          setError(t('同步 Bot 失败：{message}。{action}', { message: localizeText(importError.message), action }))
        }
      } else if (!isEdit) {
        addBot({
          id: createId('bot'),
          platformId: 'hermes',
          name: displayName,
          accounts: [
            {
              key: accountId,
              accountId,
              displayName: st.displayName || displayName,
              handle: st.handle || st.baseUrl || ''
            }
          ]
        })
        setHint(t('已接入 Hermes 实例「{name}」（{url}）', { name: displayName, url: st.baseUrl ?? '' }))
      } else {
        if (editingApiKeyUrlChanged) {
          // If listAccounts fails, the next edit still compares against the saved URL.
          metaRevision.current++
          setMetaMap(previous => ({ ...previous, [accountId]: { ...st, authMode: 'api-key' } }))
          const state = useBotStore.getState()
          for (const bot of state.bots) {
            if (bot.platformId === 'hermes' && bot.accountIds.includes(accountId)) {
              state.resetBotSessionState(bot.id, accountId)
            }
          }
          addressHold?.release()
        }
        await connectAccount(accountId)
        setHint(t('已更新 Hermes 实例配置（{url}）', { url: st.baseUrl ?? '' }))
      }
      setEditingAccountId(null)
      setNameInput('')
      setApiKeyInput('')
      setModelInput('')
      setUseLocalKey(false)
      if (st.authMode !== 'dashboard') await refreshMeta()
    } catch (err) {
      setError(localizeText(err instanceof Error ? err.message : String(err)))
    } finally {
      addressHold?.release()
      stopWatching?.()
      if (loginSucceeded) setDashboardLogin(v => ({ ...v, password: '' }))
      operating.current = false
      setBusy(false)
      if (refreshPending.current) void refreshMeta()
    }
  }

  const resetEditor = () => {
    urlRevision.current++
    setEditingAccountId(null)
    setNameInput('')
    setApiKeyInput('')
    setMode('dashboard')
    setBaseUrlInput('')
    setDashboardLogin(blankHermesLogin)
    setModelInput('')
    setUseLocalKey(false)
    setError(undefined)
    setHint(undefined)
  }

  const startEdit = (accountId: string) => {
    const meta = metaMap[accountId]
    const acc = accounts[accountId]
    urlRevision.current += 1
    setEditingAccountId(accountId)
    setNameInput(meta?.displayName || acc?.displayName || 'Hermes')
    setBaseUrlInput(meta?.baseUrl || 'http://127.0.0.1:8642')
    setApiKeyInput('')
    setMode(meta?.authMode === 'dashboard' ? 'dashboard' : 'api-key')
    setDashboardLogin(blankHermesLogin)
    setModelInput(meta?.model || '')
    setUseLocalKey(false)
    setError(undefined)
    setHint(undefined)
  }

  const gatewayGroups = Object.values(metaMap).reduce((groups, item) => {
    const key = item.dashboardGroup || item.accountId
    const members = groups.get(key) ?? []
    members.push(item)
    groups.set(key, members)
    return groups
  }, new Map<string, HermesAuthStatus[]>())
  if (metaLoaded) {
    for (const account of hermesAccounts) {
      if (!metaMap[account.id] && !gatewayGroups.has(account.id)) {
        gatewayGroups.set(account.id, [{ accountId: account.id, displayName: account.displayName, signedIn: false }])
      }
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[18px] font-semibold tracking-tight text-ink">{t('网关')}</h2>
          <p className="mt-0.5 text-[13px] text-ink-secondary">
            {t('登录一个 Hermes 网关，自动同步网关上的所有 Bot。')}
          </p>
        </div>
        {mode === 'api-key' && <Button size="sm" variant="secondary" disabled={busy || detecting} onClick={() => void detectLocal(!editingAccountId)}>
          <RefreshCw className={cn('size-3.5', detecting && 'animate-spin')} />
          {t('检测本机服务')}
        </Button>}
      </div>

      {hint && (
        <div className="flex items-center gap-2 rounded-xl border border-status-online/30 bg-status-online/8 px-3.5 py-2.5 text-[12.5px] text-status-online-ink">
          <CheckCircle2 className="size-4 shrink-0" />
          <span>{localizeText(hint)}</span>
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-status-error/30 bg-status-error/8 px-3.5 py-2.5 text-[12.5px] text-status-error">
          {localizeText(error)}
        </div>
      )}

      {/* Add / Edit Hermes Instance Form */}
      <form
        onSubmit={event => {
          event.preventDefault()
          if (operating.current || addressChange) return
          if (editingApiKeyUrlChanged && editingAccountId) {
            setAddressChange({
              accountId: editingAccountId, version: hermesLoginVersion(editingAccountId),
              from: savedAddress, to: baseUrlInput
            })
          } else void handleSave()
        }}
      >
        <fieldset disabled={busy} className="card-surface flex min-w-0 flex-col gap-3 p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <PlatformGlyph platform={getPlatform('hermes')} size="sm" className="size-4" />
            <h3 className="text-[14px] font-semibold text-ink">
              {editingAccountId ? (mode === 'dashboard' ? t('重新登录网关') : t('编辑 API Server')) : t('添加网关')}
            </h3>
          </div>
          {mode === 'api-key' && localReachable && (
            <span className="rounded-full bg-status-online/12 px-2.5 py-0.5 text-[11px] font-medium text-status-online-ink">
              {t('本机服务在线')}{localVersion ? ` · v${localVersion}` : ''}
            </span>
          )}
        </div>

        <div className={cn('grid gap-3', mode === 'api-key' && 'grid-cols-1 sm:grid-cols-2')}>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] font-medium text-ink-secondary">{t('网关名称')}</span>
            <input
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              placeholder={t('例如：Hermes Local / VPS Agent')}
              className="input-surface h-9 px-3 text-[13px]"
            />
          </label>
          {mode === 'api-key' && <label className="flex flex-col gap-1">
            <span className="text-[12px] font-medium text-ink-secondary">{t('模型别名（可选）')}</span>
            <input
              value={modelInput}
              onChange={(e) => setModelInput(e.target.value)}
              placeholder="hermes-agent"
              spellCheck={false}
              className="input-surface h-9 px-3 font-mono text-[12.5px]"
            />
          </label>}
        </div>

        <HermesSignInMethod mode={mode} disabled={busy || Boolean(editingAccountId)} onChange={next => {
          urlRevision.current++
          setMode(next)
          setDashboardLogin(blankHermesLogin)
          setUseLocalKey(false)
          setApiKeyInput('')
          setBaseUrlInput(next === 'dashboard' ? '' : 'http://127.0.0.1:8642')
          setError(undefined)
        }} />
        <div className={cn('grid gap-3', mode === 'api-key' && 'grid-cols-1 sm:grid-cols-2')}>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] font-medium text-ink-secondary">{mode === 'dashboard' ? t('Dashboard 地址') : t('API Server 地址')}</span>
            <input
              value={baseUrlInput}
              readOnly={savedAccount?.authMode === 'dashboard'}
              onChange={(e) => {
                urlRevision.current += 1
                setBaseUrlInput(e.target.value)
                setUseLocalKey(false)
              }}
              placeholder={mode === 'dashboard' ? 'https://hermes.example.com' : 'http://127.0.0.1:8642'}
              spellCheck={false}
              required
              className="input-surface h-9 px-3 font-mono text-[12.5px]"
            />
          </label>
          {mode === 'dashboard' ? <HermesDashboardLoginFields value={dashboardLogin} disabled={busy} onChange={setDashboardLogin} /> : (
          <label className="flex flex-col gap-1">
            <span className="text-[12px] font-medium text-ink-secondary">API Key (API_SERVER_KEY)</span>
            <input
              type="password"
              value={apiKeyInput}
              onChange={(e) => {
                setApiKeyInput(e.target.value)
                if (e.target.value.trim()) setUseLocalKey(false)
              }}
              placeholder={
                useLocalKey && canUseLocalKey
                  ? t('自动读取 ~/.hermes/.env')
                  : canReuseSavedKey
                  ? t('留空保留当前已加密密钥')
                  : t('无鉴权服务可留空')
              }
              spellCheck={false}
              className="input-surface h-9 px-3 font-mono text-[12.5px]"
            />
          </label>
          )}
        </div>

        {editingApiKeyUrlChanged && (
          <p role="note" className="rounded-xl border border-line bg-main px-3 py-2 text-[12px] text-ink-secondary">
            {addressWarning}
          </p>
        )}

        {mode === 'api-key' && canUseLocalKey && !apiKeyInput.trim() && (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-main px-3 py-2 ring-1 ring-line/50">
            <span className="text-[12px] text-ink-secondary">
              {t('自动读取本机')} <code className="font-mono text-[11px] text-ink">~/.hermes/.env</code> {t('密钥')}
            </span>
            <SwitchPill aria-label={t('自动读取本机 ~/.hermes/.env 密钥')} checked={useLocalKey} onCheckedChange={setUseLocalKey} />
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="rounded-md bg-main px-2 py-1 font-mono text-[11px] text-ink-muted ring-1 ring-line/50">
            {mode === 'dashboard' ? 'hermes dashboard' : 'hermes gateway'}
          </span>
          <div className="flex items-center gap-2">
            {editingAccountId && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={resetEditor}
              >
                {t('取消编辑')}
              </Button>
            )}
            <Button type="submit" size="sm" variant="primary" disabled={busy || !baseUrlInput.trim()}>
              <Plus className="size-3.5" />
              {busy ? t('连接并同步中…') : mode === 'dashboard' ? t('登录网关') : editingAccountId ? t('保存并重连') : t('连接 API Server')}
            </Button>
          </div>
        </div>
        </fieldset>
      </form>

      <Dialog open={Boolean(addressChange)}
        onOpenChange={open => { if (!open) setAddressChange(undefined) }}
        onOpenAutoFocus={event => { event.preventDefault(); cancelAddressChange.current?.focus() }}
        title={t('更换 API Server 地址？')}
        description={addressWarning} showDescription>
        <div className="flex justify-end gap-2">
          <Button ref={cancelAddressChange} size="sm" onClick={() => setAddressChange(undefined)}>{t('取消')}</Button>
          <Button size="sm" variant="danger-confirm" disabled={busy} onClick={() => {
            if (!addressChange) return
            setAddressChange(undefined)
            if (addressChange.accountId !== editingAccountId || addressChange.version !== hermesLoginVersion(editingAccountId) ||
                addressChange.from !== savedAddress || addressChange.to !== baseUrlInput) {
              setError(t('网关配置已变化，请重新检查地址后再试。'))
              return
            }
            void handleSave()
          }}>{t('确认更换')}</Button>
        </div>
      </Dialog>

      {metaError && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-error/30 bg-status-error/8 px-3.5 py-2.5 text-[12.5px] text-status-error">
          <span>{localizeText(metaError)}</span>
          <Button size="sm" variant="secondary" onClick={() => void refreshMeta()}>
            {t('重试')}
          </Button>
        </div>
      )}

      {/* Connected Hermes Accounts List */}
      {gatewayGroups.size === 0 ? (
        <div className="rounded-[14px] border border-dashed border-ink/12 bg-surface/50 px-6 py-10 text-center text-[13px] text-ink-muted">
          {!metaLoaded ? (metaError ? t('网关列表暂不可用') : t('正在读取网关列表…')) : t('还没有已连接的网关')}
        </div>
      ) : (
        <div className="card-surface overflow-hidden">
          <ul className="divide-y-[0.5px] divide-[var(--settings-edge,var(--color-line))]">
            {[...gatewayGroups].map(([group, members]) => {
              const activeMembers = members.filter(member => !missingAccounts.has(member.accountId))
              const retained = members.length - activeMembers.length
              const meta = activeMembers.find(member => member.dashboardProfile === 'default') || activeMembers[0] || members[0]!
              const ownerBot = hermesBots.find(bot => !bot.hermesProfileMissing && bot.accountIds.includes(meta.accountId))
              const account = accounts[meta.accountId]
              const dashboard = meta.authMode === 'dashboard'
              const dashboardUser = meta.dashboardUser || members.find(member => member.dashboardUser)?.dashboardUser
              const allMemberAccountIds = [...new Set(members.map(member => member.accountId))]
              const memberAccountSet = new Set(allMemberAccountIds)
              // A Bot can use more than one gateway. Its other accounts are not members.
              const groupBots = hermesBots.filter(bot =>
                bot.accountIds.length > 0 && bot.accountIds.every(id => memberAccountSet.has(id))
              )
              const gatewayName = meta.displayName || 'Hermes'
              const isApiKeyWithOwner = !dashboard && Boolean(ownerBot)
              const deleteButtonTitle = isApiKeyWithOwner
                ? t('删除本地 Bot「{name}」', { name: ownerBot!.name })
                : t('删除网关「{name}」', { name: gatewayName })
              const deleteDialogTitle = isApiKeyWithOwner
                ? t('删除本地 Bot「{name}」？', { name: ownerBot!.name })
                : t('删除网关「{name}」？', { name: gatewayName })
              const deleteDialogDescription = isApiKeyWithOwner
                ? t('这会移除这个 Bot 的本地消息、草稿，以及仅由它使用的连接。')
                : dashboard
                  ? t('这会移除此网关的登录凭据、本机聊天记录和草稿，并删除只使用此网关的 {count} 个 Bot。其他网关和服务器上的数据不受影响。', { count: groupBots.length })
                  : t('这会移除此网关的登录凭据以及本机残留数据，不会删除网关服务器上的数据。')
              const perform = async (operation: () => Promise<void>) => {
                if (operating.current) return
                operating.current = true
                setBusy(true)
                setError(undefined)
                setHint(undefined)
                try { await operation() }
                catch (e) { setError(e instanceof Error ? localizeText(e.message) : t('网关操作失败')) }
                finally {
                  operating.current = false
                  setBusy(false)
                  await refreshMeta()
                }
              }
              return (
                <li key={group} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <StatusDot status={meta.authExpired ? 'error' : meta.signedIn ? account?.status || 'online' : 'offline'} className="size-2.5 shrink-0" />
                    <div className="min-w-0">
                      <p className="truncate text-[13.5px] font-semibold text-ink">{gatewayName}</p>
                      <p className="mt-0.5 truncate text-[11px] text-ink-muted">
                        {meta.authExpired && <span className="text-status-error">{t('登录已过期 · ')}</span>}
                        {meta.baseUrl || t('连接失效')}
                        {dashboard
                          ? `${dashboardUser ? t(' · 账号 {user}', { user: dashboardUser }) : ''}${t(' · {count} 个 Bot', { count: activeMembers.length })}${retained ? t(' · 本机保留 {count} 个', { count: retained }) : ''}`
                          : ' · API Key'}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {canUseDashboardLogin(meta) && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void perform(async () => {
                      const { added, total } = await syncHermesProfiles(meta.accountId)
                      setHint(added ? t('已同步 {total} 个 Bot，新增 {added} 个', { total, added }) : t('已同步 {total} 个 Bot', { total }))
                    })}>{t('同步 Bot')}</Button>}
                    {ownerBot && (!dashboard || (meta.signedIn && isVisibleHermesBot(ownerBot, accounts))) && <Button size="sm" variant="ghost" onClick={() => selectBot(ownerBot.id)}>{t('打开对话')}</Button>}
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => startEdit(meta.accountId)}>
                      <Pencil className="size-3.5" />{dashboard ? t('重新登录') : t('编辑')}
                    </Button>
                    {meta.signedIn && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void perform(async () => {
                      if (dashboard) await getBridge()?.hermes?.disconnectGateway?.(meta.accountId)
                      else await signOutAccount(meta.accountId)
                    })}><LogOut className="size-3.5" />{t('断开网关')}</Button>}
                    <Button size="sm" variant="ghost" disabled={busy}
                      onClick={() => setDeleteTargetGroup(group)}
                      title={deleteButtonTitle}>
                      <Trash2 className="size-3.5 text-status-error" />
                    </Button>
                    <Dialog open={deleteTargetGroup === group}
                      onOpenChange={open => { if (!open) setDeleteTargetGroup(undefined) }}
                      title={deleteDialogTitle}
                      description={deleteDialogDescription} showDescription>
                      <div className="flex justify-end gap-2">
                        <Button size="sm" onClick={() => setDeleteTargetGroup(undefined)}>{t('取消')}</Button>
                        <Button size="sm" variant="danger-confirm" disabled={busy} onClick={() => {
                          setDeleteTargetGroup(undefined)
                          void perform(async () => {
                            if (isApiKeyWithOwner && ownerBot) {
                              await removeBot(ownerBot.id)
                              if (editingAccountId && ownerBot.accountIds.includes(editingAccountId)) resetEditor()
                              return
                            }
                            const hermes = getBridge()?.hermes
                            const versions = new Map(allMemberAccountIds.map(id => [id, hermesLoginVersion(id)]))
                            let removedIds = allMemberAccountIds
                            let storeRemovalIds = allMemberAccountIds
                            if (dashboard && hermes?.deleteGateway) {
                              const result = await hermes.deleteGateway(meta.accountId)
                              removedIds = result.accountIds
                              // Explicit delete events may already have handled these IDs.
                              // A late response must not reapply the deletion after a new login.
                              storeRemovalIds = removedIds.filter(id => versions.get(id) === hermesLoginVersion(id))
                            } else if (hermes?.clearAuth) {
                              await Promise.all(allMemberAccountIds.map(id => hermes.clearAuth(id)))
                            } else {
                              throw new Error(t('网关连接不可用'))
                            }
                            if (storeRemovalIds.length) useBotStore.getState().removeGateway?.(storeRemovalIds)
                            if (editingAccountId && removedIds.includes(editingAccountId)) resetEditor()
                          })
                        }}>{t('确认删除')}</Button>
                      </div>
                    </Dialog>
                  </div>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
