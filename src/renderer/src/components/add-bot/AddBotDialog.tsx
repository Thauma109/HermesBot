import { subscribeHermesProfileSync, syncHermesProfiles } from '@/services/hermesProfiles'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { getPlatform } from '@adapters/platforms'
import { normalizeHermesBaseUrl } from '@shared/hermesApiUrl'
import { createId } from '@shared/id'
import { Camera, RefreshCw } from 'lucide-react'
import { blankHermesLogin, HermesDashboardLoginFields, HermesSignInMethod, type HermesSignInMode } from '@/components/hermes/HermesSignInFields'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { Dialog } from '@/components/ui/Dialog'
import { PlatformGlyph } from '@/components/ui/PlatformGlyph'
import { avatarFromFile } from '@/lib/avatarImage'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { localizeText, useT, t as tStatic } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'

const NAME_MAX = 40

function errorMessage(error: unknown): string {
  return error instanceof Error ? localizeText(error.message) : tStatic('Something went wrong.')
}

function freshName(base: string, taken: readonly string[]): string {
  const lower = new Set(taken.map((name) => name.toLowerCase()))
  if (!lower.has(base.toLowerCase())) return base
  for (let n = 2; ; n++) if (!lower.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`
}

export function AddBotDialog() {
  const open = useBotStore((s) => s.addBotOpen)
  const key = useBotStore((s) => s.addBotKey)
  if (key === 0) return null
  return <AddHermesConnection key={key} wizardId={key} open={open} />
}

function AddHermesConnection({ open, wizardId }: { open: boolean; wizardId: number }) {
  const [botId] = useState(() => createId('bot'))
  const [accountId] = useState(() => createId('acc_hermes'))
  const [connected, setConnected] = useState<{ handle: string; displayName: string; dashboard?: boolean } | null>(null)
  const created = useRef(false)
  const importing = useRef(false)
  const [importBusy, setImportBusy] = useState(false)
  const [importError, setImportError] = useState('')
  const bots = useBotStore((state) => state.bots)
  const t = useT()
  const names = bots.filter((bot) => bot.platformId === 'hermes').map((bot) => bot.name)
  const isCurrentWizard = () => {
    const state = useBotStore.getState()
    return state.addBotOpen && state.addBotKey === wizardId
  }
  // The periodic import may succeed while the wizard is showing a retry.
  // Claim the successful import before a close event can roll it back.
  useLayoutEffect(() => {
    if (!open || !connected?.dashboard) return
    return subscribeHermesProfileSync(result => {
      if (!result.accountIds.includes(accountId) || !isCurrentWizard() || created.current) return
      created.current = true
      useBotStore.getState().setAddBotOpen(false)
    })
  }, [open, connected?.dashboard, accountId, wizardId])
  const close = () => {
    if (importing.current || !isCurrentWizard()) return
    if (connected && !created.current) {
      const hermes = getBridge()?.hermes
      const cleanup = connected.dashboard && hermes?.deleteGateway
        ? hermes.deleteGateway(accountId)
        : hermes?.clearAuth(accountId)
      void cleanup?.catch(() => undefined)
    }
    useBotStore.getState().setAddBotOpen(false)
  }
  const finish = (name: string, avatar?: string) => {
    if (!connected || !isCurrentWizard() || created.current) return
    created.current = true
    useBotStore.getState().addBot({
      id: botId,
      platformId: 'hermes',
      name,
      avatar,
      accounts: [{ key: accountId, accountId, ...connected }]
    })
    close()
  }

  const synchronize = async () => {
    if (importing.current) return
    importing.current = true
    setImportBusy(true)
    setImportError('')
    try {
      await syncHermesProfiles(accountId)
      if (!isCurrentWizard() || created.current) return
      created.current = true
      useBotStore.getState().setAddBotOpen(false)
    } catch (e) {
      setImportError(errorMessage(e))
    } finally {
      importing.current = false
      setImportBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!next) close() }}
      title={connected?.dashboard ? t('同步网关') : connected ? t('为连接命名') : t('连接 Hermes 网关')}
      className="w-[min(92vw,440px)]"
      onCloseAutoFocus={(event) => {
        if (!created.current) return
        event.preventDefault()
        window.dispatchEvent(new Event('hermes-bot:focus-composer'))
      }}
    >
      {connected?.dashboard ? (
        <div className="space-y-3">
          {importBusy && <p role="status" className="text-[13px] text-ink-secondary">{t('正在同步网关上的 Bot…')}</p>}
          {importError && <>
            <p role="alert" className="text-[13px] text-status-error">{importError}</p>
            <Button variant="primary" onClick={() => void synchronize()}>{t('重试同步')}</Button>
          </>}
        </div>
      ) : connected ? (
        <NameStep isCurrentWizard={isCurrentWizard} defaultName={freshName(connected.displayName, names)}
          takenNames={names} onDone={finish} />
      ) : (
        <HermesConnectStep accountId={accountId} isCurrentWizard={isCurrentWizard} onConnected={info => {
          setConnected(info)
          if (info.dashboard) void synchronize()
        }} />
      )}
    </Dialog>
  )
}

function NameStep({
  isCurrentWizard,
  defaultName,
  takenNames,
  onDone
}: {
  isCurrentWizard: () => boolean
  defaultName: string
  takenNames: readonly string[]
  onDone: (name: string, avatar: string | undefined) => void
}) {
  const [name, setName] = useState('')
  const [avatar, setAvatar] = useState<string | undefined>()
  const [decoding, setDecoding] = useState(false)
  const [error, setError] = useState('')
  const selectionId = useRef(0)
  const fileRef = useRef<HTMLInputElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const finalName = name.trim() || defaultName
  const t = useT()
  const isDuplicateName = takenNames.some(
    (existing) => existing.trim().toLowerCase() === finalName.toLowerCase()
  )

  useEffect(() => inputRef.current?.focus(), [])
  useLayoutEffect(() => () => {
    selectionId.current++
  }, [])

  const pickFile = async (file: File | undefined) => {
    if (!file) return
    const selection = ++selectionId.current
    const isCurrent = () => selectionId.current === selection && isCurrentWizard()
    setDecoding(true)
    setError('')
    try {
      const nextAvatar = await avatarFromFile(file)
      if (isCurrent()) setAvatar(nextAvatar)
    } catch (failure) {
      if (isCurrent()) setError(errorMessage(failure))
    } finally {
      if (isCurrent()) setDecoding(false)
    }
  }

  return (
    <form
      className="flex animate-step-in flex-col items-center gap-5 pt-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (!decoding && !isDuplicateName) onDone(finalName, avatar)
      }}
    >
      <div className="relative">
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          aria-label={avatar ? t('Change photo') : t('Add a photo')}
          title={avatar ? t('Change photo') : t('Add a photo')}
          className="group press-icon relative block rounded-full"
        >
          <span key={avatar ?? 'mark'} className="inline-flex animate-mark-pop">
            <BotAvatar emoji="⚕" seed="hermes" avatar={avatar} platformId="hermes" size="xl" />
          </span>
          <span className="absolute -right-1 -bottom-1 grid size-7 place-items-center rounded-full border-[0.5px] border-line-strong bg-main text-ink-secondary shadow-float transition-colors group-hover:text-ink">
            <Camera className="size-3.5" aria-hidden />
          </span>
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            void pickFile(file)
          }}
        />
      </div>

      <div className="flex w-full flex-col gap-1.5">
        <input
          ref={inputRef}
          value={name}
          maxLength={NAME_MAX}
          onChange={(event) => setName(event.target.value)}
          placeholder={defaultName}
          aria-label={t('Bot name')}
          className="h-10 w-full rounded-lg border border-line-strong bg-surface px-3 text-center text-[14px] text-ink outline-none transition-[border-color,box-shadow] duration-100 placeholder:text-ink-muted"
        />
        {isDuplicateName && (
          <div className="flex items-center justify-center gap-2 text-[11.5px] text-status-attention-ink">
            <span>{t('该名称已使用')}</span>
            <button
              type="button"
              onClick={() => setName(freshName(finalName, takenNames))}
              className="font-medium text-accent-600 hover:underline"
            >
              {t('自动区分')}
            </button>
          </div>
        )}
        {error && (
          <p className="text-center text-[12px] text-status-error" role="alert">
            {error}
          </p>
        )}
      </div>

      <div className="flex w-full items-center justify-end gap-2">
        {(avatar || decoding) && (
          <Button variant="ghost" className="mr-auto -ml-2" onClick={() => {
            selectionId.current++
            setDecoding(false)
            setError('')
            setAvatar(undefined)
          }}>
            {t('Remove photo')}
          </Button>
        )}
        <Button variant="primary" type="submit" disabled={decoding || isDuplicateName}>
          {t('Done')}
        </Button>
      </div>
    </form>
  )
}

function isLocalHermesUrl(raw: string): boolean {
  try {
    return ['127.0.0.1', '[::1]'].includes(new URL(normalizeHermesBaseUrl(raw)).hostname)
  } catch {
    return false
  }
}

function HermesConnectStep({
  accountId,
  isCurrentWizard,
  onConnected
}: {
  accountId: string
  isCurrentWizard: () => boolean
  onConnected: (info: { handle: string; displayName: string; dashboard?: boolean }) => void
}) {
  const platform = getPlatform('hermes')
  const t = useT()
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [mode, setMode] = useState<HermesSignInMode>('dashboard')
  const [dashboardLogin, setDashboardLogin] = useState(blankHermesLogin)
  const [model, setModel] = useState('')
  const [useLocalKey, setUseLocalKey] = useState(false)
  const [detecting, setDetecting] = useState(false)
  const [detected, setDetected] = useState<{
    reachable: boolean
    version?: string
    hasLocalEnvKey: boolean
    requiresAuth?: boolean
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const detectionId = useRef(0)
  const connectionId = useRef(0)
  const localUrl = isLocalHermesUrl(baseUrl)

  useLayoutEffect(() => () => {
    detectionId.current++
    connectionId.current++
  }, [])

  const runDetect = async (overrideUrl?: string) => {
    const hermes = getBridge()?.hermes
    if (!hermes?.detectLocal || (overrideUrl !== undefined && !isLocalHermesUrl(overrideUrl))) return
    const detection = ++detectionId.current
    const isCurrent = () => detectionId.current === detection && isCurrentWizard()
    setDetecting(true)
    setError('')
    try {
      const info = await hermes.detectLocal(overrideUrl)
      if (!isCurrent()) return
      const hasLocalEnvKey = isLocalHermesUrl(overrideUrl ?? info.baseUrl) && info.hasLocalEnvKey
      setDetected({
        reachable: info.reachable,
        version: info.version,
        hasLocalEnvKey,
        requiresAuth: info.requiresAuth
      })
      if (!overrideUrl && info.baseUrl) setBaseUrl(info.baseUrl)
      setUseLocalKey(hasLocalEnvKey)
    } catch {
      /* ignore */
    } finally {
      if (isCurrent()) setDetecting(false)
    }
  }

  const handleConnect = async (event: React.FormEvent) => {
    event.preventDefault()
    if (busy) return
    const hermes = getBridge()?.hermes
    if (!hermes?.configure) {
      setError(t('需要在 Electron 桌面端中连接 Hermes'))
      return
    }
    const connection = ++connectionId.current
    const isCurrent = () => connectionId.current === connection && isCurrentWizard()
    detectionId.current++
    setDetecting(false)
    setBusy(true)
    setError('')
    try {
      const st = await hermes.configure({
        accountId,
        baseUrl: baseUrl.trim(),
        ...(mode === 'dashboard' ? { dashboardLogin } : {
          apiKey: apiKey.trim() || undefined,
          ...(localUrl && !apiKey.trim() && useLocalKey ? { useLocalKey: true } : {})
        }),
        model: mode === 'api-key' ? model.trim() || undefined : undefined,
        displayName: 'Hermes'
      })
      if (!isCurrent()) {
        if (st.signedIn) {
          const cleanupId = st.accountId || accountId
          if (st.authMode === 'dashboard' && hermes.deleteGateway) {
            await hermes.deleteGateway(cleanupId).catch(() => hermes.clearAuth?.(cleanupId))
          } else {
            await hermes.clearAuth?.(cleanupId)
          }
        }
        return
      }
      if (!st.signedIn) {
        setError(st.error ? localizeText(st.error) : t('无法连接 Hermes，请检查地址和登录信息'))
        return
      }
      onConnected({
        dashboard: st.authMode === 'dashboard',
        handle: st.handle || st.baseUrl || 'hermes',
        displayName: st.displayName || 'Hermes'
      })
    } catch (e) {
      if (isCurrent()) setError(errorMessage(e))
    } finally {
      if (isCurrent()) {
        setDashboardLogin(v => ({ ...v, password: '' }))
        setBusy(false)
      }
    }
  }

  return (
    <form onSubmit={(e) => void handleConnect(e)} className="flex animate-step-in flex-col gap-3 pt-1">
      <div className="flex items-center gap-3 rounded-xl border border-line bg-surface p-3">
        <PlatformGlyph platform={platform} size="md" />
        <div className="min-w-0 flex-1">
          <p className="text-[13.5px] font-medium text-ink">Hermes</p>
          <p className="text-[11.5px] text-ink-secondary">
            {detected?.reachable
              ? (detected.version
                ? t('已检测到本机服务在线 (v{version})', { version: detected.version })
                : t('已检测到本机服务在线'))
              : mode === 'dashboard' ? t('连接后自动同步该网关下全部 Bot') : t('Connect local or remote Hermes API Server')}
          </p>
        </div>
        {mode === 'api-key' && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={detecting || busy || !localUrl}
            onClick={() => void runDetect(baseUrl.trim())}
          >
            <RefreshCw className={cn('size-3.5', detecting && 'animate-spin')} />
            {t('Detect')}
          </Button>
        )}
      </div>

      <HermesSignInMethod mode={mode} disabled={busy} onChange={next => {
        detectionId.current++
        setMode(next)
        setDashboardLogin(blankHermesLogin)
        setApiKey('')
        setDetected(null)
        setUseLocalKey(false)
        setDetecting(false)
        setError('')
        setBaseUrl(next === 'dashboard' ? '' : 'http://127.0.0.1:8642')
      }} />
      <div className="flex flex-col gap-2">
        <label className="flex flex-col gap-1">
          <span className="text-[12px] font-medium text-ink-secondary">{mode === 'dashboard' ? t('Dashboard 地址') : t('Server URL')}</span>
          <input
            value={baseUrl}
            disabled={busy}
            onChange={(e) => {
              detectionId.current++
              setBaseUrl(e.target.value)
              setUseLocalKey(false)
              setDetected(null)
              setDetecting(false)
            }}
            placeholder={mode === 'dashboard' ? 'https://hermes.example.com' : 'http://127.0.0.1:8642'}
            spellCheck={false}
            required
            className="h-9 w-full rounded-lg border border-line-strong bg-surface px-3 font-mono text-[12.5px] text-ink outline-none"
          />
        </label>

        {mode === 'dashboard' ? <HermesDashboardLoginFields value={dashboardLogin} disabled={busy} onChange={setDashboardLogin} /> : (
        <label className="flex flex-col gap-1">
          <span className="text-[12px] font-medium text-ink-secondary">
            API Key <span className="font-normal text-ink-muted">(API_SERVER_KEY)</span>
          </span>
          <input
            type="password"
            value={apiKey}
            disabled={busy}
            onChange={(e) => {
              setApiKey(e.target.value)
              if (e.target.value.trim()) setUseLocalKey(false)
            }}
            placeholder={
              useLocalKey
                ? t('将自动从本机 ~/.hermes/.env 读取（可留空）')
                : t('粘贴 API_SERVER_KEY（无鉴权本地服务可留空）')
            }
            spellCheck={false}
            className="h-9 w-full rounded-lg border border-line bg-surface px-3 font-mono text-[12.5px] text-ink outline-none"
          />
        </label>
        )}

        {mode === 'api-key' && localUrl && detected?.hasLocalEnvKey && !apiKey.trim() && (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-sunken/50 px-3 py-2">
            <span className="text-[12px] text-ink-secondary">{t('自动读取 ~/.hermes/.env 密钥')}</span>
            <SwitchPill aria-label={t('自动读取本机 ~/.hermes/.env 密钥')} checked={useLocalKey} disabled={busy} onCheckedChange={setUseLocalKey} />
          </div>
        )}

        {mode === 'api-key' && <label className="flex flex-col gap-1">
          <span className="text-[12px] font-medium text-ink-secondary">
            {t('Model')} <span className="font-normal text-ink-muted">({t('optional')})</span>
          </span>
          <input
            value={model}
            disabled={busy}
            onChange={(e) => setModel(e.target.value)}
            placeholder="hermes-agent"
            spellCheck={false}
            className="h-9 w-full rounded-lg border border-line bg-surface px-3 font-mono text-[12.5px] text-ink outline-none"
          />
        </label>}
      </div>

      {mode === 'api-key' && !detected?.reachable && (
        <div className="rounded-lg border border-line bg-hover/50 px-3 py-2 text-[11.5px] leading-[17px] text-ink-secondary">
          <p className="font-medium text-ink">{t('如何启动 Hermes API Server：')}</p>
          <pre className="mt-1 overflow-x-auto font-mono text-[11px] text-ink-secondary">
            {`hermes config set API_SERVER_ENABLED true\nhermes gateway`}
          </pre>
        </div>
      )}

      {error && (
        <p className="text-[12px] text-status-error" role="alert">
          {error}
        </p>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button type="submit" variant="primary" disabled={busy || !baseUrl.trim()}>
          {busy ? t('Connecting…') : mode === 'dashboard' ? t('登录网关') : t('Connect & Continue')}
        </Button>
      </div>
    </form>
  )
}
