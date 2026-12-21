import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Check, Copy, ExternalLink, Loader2 } from 'lucide-react'
import type {
  HermesProviderOAuthDisconnectResult,
  HermesProviderOAuthItem,
  HermesProviderOAuthPollResult,
  HermesProviderOAuthStartResult,
  HermesProviderOAuthSubmitResult
} from '@shared/ipc'
import { safeExternalHttpUrl } from '@shared/hermesApiUrl'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { localizeText, t } from '@/lib/i18n'
import { GatewayFormDialog, gatewayField } from './HermesGatewayFormDialog'
import { gatewayError, gatewayRpc, useGatewayQuery } from './hermesGatewayData'

export function safeExternalUrl(raw?: string | null): string | undefined {
  return safeExternalHttpUrl(raw?.trim())
}

function useCopyText() {
  const [copiedKey, setCopiedKey] = useState<string>()
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearTimeout(timer.current)
    }
  }, [])
  const copy = async (key: string, value: string) => {
    clearTimeout(timer.current)
    try {
      await navigator.clipboard.writeText(value)
      if (!mountedRef.current) return
      setCopiedKey(key)
      timer.current = setTimeout(() => {
        if (mountedRef.current) setCopiedKey(current => current === key ? undefined : current)
      }, 1600)
    } catch {
      if (mountedRef.current) setCopiedKey(undefined)
    }
  }
  return { copiedKey, copy }
}

function ProviderOAuthDialog({
  accountId,
  provider,
  onClose,
  onAuthorized
}: {
  accountId: string
  provider: HermesProviderOAuthItem
  onClose: () => void
  onAuthorized: () => void
}) {
  const [phase, setPhase] = useState<'starting' | 'pending' | 'approved' | 'error'>('starting')
  const [startData, setStartData] = useState<HermesProviderOAuthStartResult>()
  const [pollData, setPollData] = useState<HermesProviderOAuthPollResult>()
  const [error, setError] = useState<string>()
  const [codeInput, setCodeInput] = useState('')
  const [submittingCode, setSubmittingCode] = useState(false)
  const [handoffStatus, setHandoffStatus] = useState<string>()
  const [attempt, setAttempt] = useState(0)

  const sessionRef = useRef<string | undefined>(undefined)
  const phaseRef = useRef<'starting' | 'pending' | 'approved' | 'error'>('starting')
  const cancelledRef = useRef(false)
  const pollTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  const disposedRef = useRef(false)
  const onAuthorizedRef = useRef(onAuthorized)
  onAuthorizedRef.current = onAuthorized
  const { copiedKey, copy } = useCopyText()

  const cancelPending = useCallback(() => {
    const sid = sessionRef.current
    if (sid && phaseRef.current === 'pending' && !cancelledRef.current) {
      cancelledRef.current = true
      void gatewayRpc({ accountId, op: 'cancelProviderOAuthSession', sessionId: sid }).catch(() => {})
    }
  }, [accountId])

  const checkNousHandoff = useCallback(async () => {
    if (provider.id !== 'nous') return
    try {
      const res = await gatewayRpc<HermesProviderOAuthPollResult>({
        accountId,
        op: 'pollNousOAuthHandoff',
        waitSeconds: 0
      })
      if (disposedRef.current) return
      const status = typeof res?.handoff === 'string' && res.handoff.trim()
        ? res.handoff.trim()
        : typeof res?.status === 'string' && res.status !== 'pending'
          ? res.status
          : undefined
      if (status) setHandoffStatus(t('Nous 状态同步：{status}', { status }))
    } catch {
      // Optional handoff check should never block completed OAuth login.
    }
  }, [accountId, provider.id])

  useEffect(() => {
    disposedRef.current = false
    let disposed = false
    clearTimeout(pollTimerRef.current)
    sessionRef.current = undefined
    cancelledRef.current = false
    phaseRef.current = 'starting'
    setPhase('starting')
    setStartData(undefined)
    setPollData(undefined)
    setError(undefined)
    setHandoffStatus(undefined)

    const schedulePoll = (started: HermesProviderOAuthStartResult, delaySeconds: number) => {
      if (disposed || phaseRef.current !== 'pending') return
      const delayMs = Math.max(250, delaySeconds * 1000)
      pollTimerRef.current = setTimeout(() => { void pollOnce(started) }, delayMs)
    }

    const pollOnce = async (started: HermesProviderOAuthStartResult) => {
      if (disposed || phaseRef.current !== 'pending') return
      try {
        const res = await gatewayRpc<HermesProviderOAuthPollResult>({
          accountId,
          op: 'pollProviderOAuth',
          providerId: provider.id,
          sessionId: started.sessionId,
          waitSeconds: 25
        })
        if (disposed || phaseRef.current !== 'pending') return
        setPollData(res)
        if (res.status === 'approved') {
          phaseRef.current = 'approved'
          setPhase('approved')
          onAuthorizedRef.current()
          void checkNousHandoff()
          return
        }
        if (res.status === 'pending') {
          schedulePoll(started, res.retryAfter ?? started.pollInterval ?? 2)
          return
        }
        phaseRef.current = 'error'
        setPhase('error')
        setError(res.errorMessage || res.reason || t('授权已结束（{status}）', { status: res.status }))
      } catch (err) {
        if (disposed || phaseRef.current !== 'pending') return
        phaseRef.current = 'error'
        setPhase('error')
        setError(gatewayError(err))
      }
    }

    void gatewayRpc<HermesProviderOAuthStartResult>({
      accountId,
      op: 'startProviderOAuth',
      providerId: provider.id
    }).then(started => {
      if (disposed) {
        if (started.sessionId) {
          void gatewayRpc({ accountId, op: 'cancelProviderOAuthSession', sessionId: started.sessionId }).catch(() => {})
        }
        return
      }
      sessionRef.current = started.sessionId
      phaseRef.current = 'pending'
      setStartData(started)
      setPhase('pending')
      schedulePoll(started, started.pollInterval || 2)
    }).catch(err => {
      if (disposed) return
      phaseRef.current = 'error'
      setPhase('error')
      setError(gatewayError(err))
    })

    return () => {
      disposed = true
      disposedRef.current = true
      clearTimeout(pollTimerRef.current)
      cancelPending()
    }
  }, [accountId, provider.id, attempt, cancelPending, checkNousHandoff])

  const handleClose = () => {
    clearTimeout(pollTimerRef.current)
    cancelPending()
    onClose()
  }

  const handleSubmitCode = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = codeInput.trim()
    if (!trimmed || !startData?.sessionId || submittingCode || phaseRef.current !== 'pending') return
    setSubmittingCode(true)
    setError(undefined)
    try {
      const res = await gatewayRpc<HermesProviderOAuthSubmitResult>({
        accountId,
        op: 'submitProviderOAuth',
        providerId: provider.id,
        sessionId: startData.sessionId,
        code: trimmed
      })
      if (disposedRef.current || phaseRef.current !== 'pending') return
      if (!res.ok) {
        setError(res.message ? localizeText(res.message) : t('提交授权码失败'))
        return
      }
      if (res.status === 'approved') {
        clearTimeout(pollTimerRef.current)
        phaseRef.current = 'approved'
        setPhase('approved')
        if (res.accountEmail) {
          setPollData(prev => ({
            sessionId: startData.sessionId,
            status: 'approved',
            ...prev,
            accountEmail: res.accountEmail
          }))
        }
        onAuthorizedRef.current()
        void checkNousHandoff()
      } else if (res.status !== 'pending') {
        clearTimeout(pollTimerRef.current)
        phaseRef.current = 'error'
        setPhase('error')
        setError(res.message ? localizeText(res.message) : t('授权已结束（{status}）', { status: res.status }))
      }
    } catch (err) {
      if (disposedRef.current || phaseRef.current !== 'pending') return
      setError(gatewayError(err))
    } finally {
      if (!disposedRef.current) {
        setSubmittingCode(false)
      }
    }
  }

  const flow = startData?.flow ?? provider.flow
  const safeVerificationUrl = safeExternalUrl(startData?.verificationUrl)
  const safeAuthUrl = safeExternalUrl(startData?.authUrl)

  return (
    <Dialog
      open
      title={t('{name} OAuth 登录', { name: provider.name })}
      description={provider.subtitle}
      showDescription={Boolean(provider.subtitle)}
      onOpenChange={open => { if (!open) handleClose() }}
    >
      <div className="grid gap-3 text-[13px] text-ink-secondary">
        {phase === 'starting' && (
          <p role="status" className="flex items-center gap-2 text-ink">
            <Loader2 className="size-4 animate-spin" />
            {t('正在发起 OAuth 授权会话…')}
          </p>
        )}

        {phase === 'pending' && startData && (
          <>
            {flow === 'device_code' && (
              <div className="grid gap-3 rounded-xl border border-line bg-canvas p-3">
                {startData.userCode && (
                  <div className="grid gap-1.5">
                    <span className="text-xs text-ink-secondary">{t('一次性授权码')}</span>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <code className="select-all break-all font-mono text-base font-semibold tracking-wider text-ink">
                        {startData.userCode}
                      </code>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => void copy('user-code', startData.userCode!)}
                      >
                        {copiedKey === 'user-code' ? <Check /> : <Copy />}
                        {copiedKey === 'user-code' ? t('已复制') : t('复制授权码')}
                      </Button>
                    </div>
                  </div>
                )}
                {safeVerificationUrl && (
                  <div className="grid gap-1">
                    <span className="text-xs text-ink-secondary">{t('验证链接')}</span>
                    <a
                      href={safeVerificationUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 break-all text-accent-600 underline hover:text-accent-500"
                    >
                      <ExternalLink className="size-3.5 shrink-0" />
                      {safeVerificationUrl}
                    </a>
                  </div>
                )}
              </div>
            )}

            {flow === 'pkce' && (
              <div className="grid gap-3">
                {safeAuthUrl && (
                  <div className="grid gap-1.5 rounded-xl border border-line bg-canvas p-3">
                    <span className="text-xs text-ink-secondary">{t('步骤 1：打开浏览器完成授权')}</span>
                    <a
                      href={safeAuthUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 break-all text-accent-600 underline hover:text-accent-500"
                    >
                      <ExternalLink className="size-3.5 shrink-0" />
                      {t('打开授权页面')}
                    </a>
                  </div>
                )}
                <form onSubmit={event => { void handleSubmitCode(event) }} className="grid gap-2">
                  <label className="grid gap-1.5">
                    <span>{t('步骤 2：粘贴授权码或回调 URL')}</span>
                    <input
                      className={gatewayField}
                      value={codeInput}
                      onChange={event => {
                        setCodeInput(event.target.value)
                        setError(undefined)
                      }}
                      placeholder={t('粘贴授权码或完整回调 URL')}
                      autoComplete="off"
                      disabled={submittingCode}
                    />
                  </label>
                  <div className="flex justify-end">
                    <Button size="sm" type="submit" variant="primary" disabled={submittingCode || !codeInput.trim()}>
                      {submittingCode ? t('提交中…') : t('提交授权码')}
                    </Button>
                  </div>
                </form>
              </div>
            )}

            <p role="status" className="flex items-center gap-2 text-xs text-ink-secondary">
              <Loader2 className="size-3.5 animate-spin" />
              {t('正在等待授权完成…')}
            </p>
          </>
        )}

        {error && <p role="alert" className="break-words text-status-error">{localizeText(error)}</p>}

        {phase === 'approved' && (
          <div className="grid gap-1.5 rounded-xl border border-line bg-canvas p-3 text-ink">
            <p role="status" className="font-medium">
              {provider.completion || t('{name} OAuth 授权成功', { name: provider.name })}
            </p>
            {pollData?.accountEmail && (
              <p className="break-all text-xs text-ink-secondary">{t('账号：{email}', { email: pollData.accountEmail })}</p>
            )}
            {pollData?.model && (
              <p className="break-all text-xs text-ink-secondary">{t('模型：{model}', { model: pollData.model })}</p>
            )}
            {handoffStatus && (
              <p role="status" className="break-words text-xs text-ink-secondary">{handoffStatus}</p>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          {phase === 'error' && (
            <Button size="sm" variant="primary" onClick={() => setAttempt(count => count + 1)}>
              {t('重试')}
            </Button>
          )}
          <Button size="sm" variant={phase === 'approved' ? 'primary' : 'secondary'} onClick={handleClose}>
            {phase === 'approved' ? t('完成') : t('取消')}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

export function HermesProviderOAuthSection({
  accountId,
  onChanged
}: {
  accountId: string
  onChanged: () => void
}) {
  const oauth = useGatewayQuery(
    useCallback(() => gatewayRpc<HermesProviderOAuthItem[]>({ accountId, op: 'listProviderOAuth' }), [accountId])
  )
  const [activeLogin, setActiveLogin] = useState<HermesProviderOAuthItem>()
  const [disconnecting, setDisconnecting] = useState<{
    provider: HermesProviderOAuthItem
    mode: 'disconnect' | 'sign_out'
  }>()
  const [notice, setNotice] = useState('')
  const { copiedKey, copy } = useCopyText()

  const handleAuthorized = useCallback(() => {
    oauth.refresh()
    onChanged()
  }, [oauth.refresh, onChanged])

  return (
    <section className="overflow-hidden rounded-2xl border border-line bg-surface">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div>
          <h2 className="text-[13px] font-semibold">{t('供应商 OAuth 登录')}</h2>
          <p className="text-[11.5px] text-ink-secondary">{t('通过设备码、PKCE 或 CLI 为当前 Profile 授权供应商账号。')}</p>
        </div>
        <RefreshButton loading={oauth.loading} onClick={() => { setNotice(''); oauth.refresh() }} />
      </header>

      {notice && <p role="status" className="border-b border-line px-4 py-2 text-xs text-ink-secondary">{notice}</p>}
      {oauth.error && <p role="alert" className="px-4 py-3 text-[13px] text-status-error">{localizeText(oauth.error)}</p>}
      {oauth.data?.length === 0 && !oauth.error && (
        <p className="px-4 py-3 text-[13px] text-ink-secondary">{t('暂无可配置的 OAuth 供应商')}</p>
      )}

      {!!oauth.data?.length && (
        <ul className="divide-y divide-line">
          {oauth.data.map(provider => {
            const safeDocsUrl = safeExternalUrl(provider.docsUrl)
            const safeConnectionsUrl = safeExternalUrl(provider.connectionsUrl)
            const canInteractiveLogin = provider.flow === 'device_code' || provider.flow === 'pkce'
            const canDisconnect = provider.disconnectable && !provider.status.inherited && provider.status.loggedIn
            const showDisconnectHint = (!provider.disconnectable || provider.status.inherited)
              && (provider.disconnectHint || provider.disconnectCommand)

            return (
              <li key={provider.id} className="grid gap-2 px-4 py-3 text-[13px]">
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                  <div className="min-w-[220px] flex-1 basis-60 break-words">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-ink">{provider.name}</span>
                      <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                        {provider.status.loggedIn ? t('已登录') : t('未登录')}
                      </span>
                      {provider.status.sourceLabel && (
                        <span className="max-w-full truncate rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                          {provider.status.sourceLabel}
                        </span>
                      )}
                      {provider.status.accountTier && (
                        <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                          {provider.status.accountTier}
                        </span>
                      )}
                      {provider.status.freeTier && (
                        <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                          {t('免费层级')}
                        </span>
                      )}
                      {provider.status.inherited && (
                        <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                          {t('继承自全局配置')}
                        </span>
                      )}
                    </div>
                    {provider.subtitle && (
                      <p className="mt-0.5 break-words text-xs text-ink-secondary">{provider.subtitle}</p>
                    )}
                    {provider.planNotice && (
                      <p className="mt-0.5 break-words text-xs text-ink-secondary">{provider.planNotice}</p>
                    )}
                    {provider.status.tokenPreview && (
                      <p className="mt-1 break-all font-mono text-xs text-ink-secondary">
                        {t('凭据预览：{preview}', { preview: provider.status.tokenPreview })}
                      </p>
                    )}
                    {provider.status.error && (
                      <p role="alert" className="mt-1 break-words text-xs text-status-error">
                        {localizeText(provider.status.error)}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {canInteractiveLogin && (
                      <Button size="sm" variant="primary" onClick={() => setActiveLogin(provider)}>
                        {provider.signInLabel || (provider.status.loggedIn ? t('重新登录') : t('登录'))}
                      </Button>
                    )}
                    {canDisconnect && (
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => setDisconnecting({ provider, mode: 'disconnect' })}
                      >
                        {provider.disconnectLabel || t('断开')}
                      </Button>
                    )}
                    {canDisconnect && provider.splitSignOut && (
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => setDisconnecting({ provider, mode: 'sign_out' })}
                      >
                        {provider.signOutLabel || t('退出登录')}
                      </Button>
                    )}
                  </div>
                </div>

                {provider.flow === 'external' && provider.cliCommand && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-3 py-2 text-xs">
                    <code className="min-w-0 flex-1 break-all font-mono text-ink">{provider.cliCommand}</code>
                    <Button size="sm" variant="ghost" onClick={() => void copy(`cli:${provider.id}`, provider.cliCommand)}>
                      {copiedKey === `cli:${provider.id}` ? <Check /> : <Copy />}
                      {copiedKey === `cli:${provider.id}` ? t('已复制') : t('复制命令')}
                    </Button>
                  </div>
                )}

                {showDisconnectHint && (
                  <div className="grid gap-1 rounded-lg border border-line bg-canvas px-3 py-2 text-xs text-ink-secondary">
                    {provider.disconnectHint && <p className="break-words">{provider.disconnectHint}</p>}
                    {provider.disconnectCommand && (
                      <code className="break-all font-mono text-ink">{provider.disconnectCommand}</code>
                    )}
                  </div>
                )}

                {(() => {
                  const seen = new Set<string>()
                  const items: Array<{ key: string; href: string; label: string }> = []
                  const push = (key: string, href: string | undefined, label: string) => {
                    if (!href || seen.has(href)) return
                    seen.add(href)
                    items.push({ key, href, label })
                  }
                  push('docs', safeDocsUrl, t('文档'))
                  push('connections', safeConnectionsUrl, provider.connectionsLabel || t('管理授权连接'))
                  provider.links?.forEach((link, idx) => {
                    push(`${link.label}:${idx}`, safeExternalUrl(link.url), link.label)
                  })
                  if (!items.length) return null
                  return (
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      {items.map(item => (
                        <a
                          key={item.key}
                          href={item.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-accent-600 underline hover:text-accent-500"
                        >
                          <ExternalLink className="size-3" />
                          {item.label}
                        </a>
                      ))}
                    </div>
                  )
                })()}
              </li>
            )
          })}
        </ul>
      )}

      {activeLogin && (
        <ProviderOAuthDialog
          accountId={accountId}
          provider={activeLogin}
          onClose={() => setActiveLogin(undefined)}
          onAuthorized={handleAuthorized}
        />
      )}

      {disconnecting && (
        <GatewayFormDialog
          title={disconnecting.mode === 'sign_out'
            ? (disconnecting.provider.signOutLabel || t('退出登录'))
            : (disconnecting.provider.disconnectLabel || t('断开 OAuth 连接'))}
          scope={disconnecting.provider.name}
          label={disconnecting.mode === 'sign_out'
            ? (disconnecting.provider.signOutLabel || t('确认退出'))
            : (disconnecting.provider.disconnectLabel || t('确认断开'))}
          danger
          onClose={() => setDisconnecting(undefined)}
          submit={async () => {
            const res = await gatewayRpc<HermesProviderOAuthDisconnectResult & { error?: string; message?: string; detail?: string }>({
              accountId,
              op: 'disconnectProviderOAuth',
              providerId: disconnecting.provider.id,
              mode: disconnecting.mode
            })
            if (res && 'ok' in res && res.ok === false) {
              const detail = [res.error, res.message, res.detail].find(
                (item): item is string => typeof item === 'string' && item.trim().length > 0
              )
              throw new Error(detail ? localizeText(detail.trim()) : t('断开 OAuth 连接失败'))
            }
            const parts = [t('已断开 {name}', { name: disconnecting.provider.name })]
            if (res.revokeError) parts.push(t('吊销提示：{error}', { error: localizeText(res.revokeError) }))
            setNotice(parts.join(' · '))
            oauth.refresh()
            onChanged()
          }}
        >
          <p className="break-words">
            {disconnecting.mode === 'sign_out'
              ? (disconnecting.provider.signOutConfirm || t('确认退出 {name} 的 OAuth 登录？', { name: disconnecting.provider.name }))
              : (disconnecting.provider.disconnectConfirm || t('确认断开 {name} 的 OAuth 授权？', { name: disconnecting.provider.name }))}
          </p>
        </GatewayFormDialog>
      )}
    </section>
  )
}
