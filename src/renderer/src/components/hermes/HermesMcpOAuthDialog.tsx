import { useCallback, useEffect, useRef, useState } from 'react'
import { ExternalLink, Loader2 } from 'lucide-react'
import type { HermesMcpOAuthPollResult, HermesMcpOAuthStartResult } from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { safeExternalUrl } from './HermesProviderOAuthSection'
import { gatewayError, gatewayRpc } from './hermesGatewayData'

const MCP_OAUTH_POLL_MS = 1500
export const MCP_OAUTH_LOOPBACK_TTL_MS = 5 * 60_000

export function HermesMcpOAuthDialog({
  accountId,
  serverName,
  onClose,
  onAuthorized
}: {
  accountId: string
  serverName: string
  onClose: () => void
  onAuthorized?: () => void
}) {
  const [phase, setPhase] = useState<'starting' | 'pending' | 'approved' | 'error'>('starting')
  const [authUrl, setAuthUrl] = useState<string>()
  const [tools, setTools] = useState<Array<{ name: string; description?: string }>>([])
  const [error, setError] = useState<string>()
  const [attempt, setAttempt] = useState(0)

  const sessionRef = useRef<string | undefined>(undefined)
  const phaseRef = useRef<'starting' | 'pending' | 'approved' | 'error'>('starting')
  const cancelledRef = useRef(false)
  const versionAtStartRef = useRef(hermesLoginVersion(accountId))
  const pollTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  const onAuthorizedRef = useRef(onAuthorized)
  onAuthorizedRef.current = onAuthorized

  const cancelPending = useCallback(() => {
    const sid = sessionRef.current
    if (sid && phaseRef.current === 'pending' && !cancelledRef.current) {
      cancelledRef.current = true
      if (hermesLoginVersion(accountId) === versionAtStartRef.current) {
        void gatewayRpc({ accountId, op: 'cancelMcpOAuth', name: serverName, sessionId: sid }).catch(() => {})
      }
    }
  }, [accountId, serverName])

  useEffect(() => {
    let disposed = false
    const versionAtStart = hermesLoginVersion(accountId)
    versionAtStartRef.current = versionAtStart
    clearTimeout(pollTimerRef.current)
    sessionRef.current = undefined
    cancelledRef.current = false
    phaseRef.current = 'starting'
    setPhase('starting')
    setAuthUrl(undefined)
    setTools([])
    setError(undefined)

    const isStale = () => disposed || hermesLoginVersion(accountId) !== versionAtStart
    let deadline = 0

    const failTimeout = () => {
      cancelPending()
      phaseRef.current = 'error'
      setPhase('error')
      setError(t('MCP OAuth 授权等待超时（已超过 5 分钟），请重试。'))
    }

    const schedulePoll = (sessionId: string) => {
      if (isStale() || phaseRef.current !== 'pending') return
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        failTimeout()
        return
      }
      pollTimerRef.current = setTimeout(() => { void pollOnce(sessionId) }, Math.min(MCP_OAUTH_POLL_MS, remaining))
    }

    const pollOnce = async (sessionId: string) => {
      if (isStale() || phaseRef.current !== 'pending') return
      if (Date.now() >= deadline) {
        failTimeout()
        return
      }
      try {
        const res = await gatewayRpc<HermesMcpOAuthPollResult>({
          accountId,
          op: 'pollMcpOAuth',
          name: serverName,
          sessionId
        })
        if (isStale() || phaseRef.current !== 'pending') return
        if (res.authUrl) setAuthUrl(res.authUrl)
        if (!res.ok || res.status === 'error') {
          phaseRef.current = 'error'
          setPhase('error')
          setError(res.errorMessage ? localizeText(res.errorMessage) : t('MCP OAuth 授权失败'))
          return
        }
        if (res.status === 'approved') {
          phaseRef.current = 'approved'
          setPhase('approved')
          setTools(res.tools ?? [])
          onAuthorizedRef.current?.()
          return
        }
        schedulePoll(sessionId)
      } catch (err) {
        if (isStale() || phaseRef.current !== 'pending') return
        phaseRef.current = 'error'
        setPhase('error')
        setError(gatewayError(err))
      }
    }

    void gatewayRpc<HermesMcpOAuthStartResult>({
      accountId,
      op: 'startMcpOAuth',
      name: serverName
    }).then(started => {
      if (disposed) {
        if (started.sessionId && hermesLoginVersion(accountId) === versionAtStart) {
          void gatewayRpc({ accountId, op: 'cancelMcpOAuth', name: serverName, sessionId: started.sessionId }).catch(() => {})
        }
        return
      }
      if (hermesLoginVersion(accountId) !== versionAtStart) return
      sessionRef.current = started.sessionId
      if (started.authUrl) setAuthUrl(started.authUrl)
      if (!started.ok || started.status === 'error') {
        phaseRef.current = 'error'
        setPhase('error')
        setError(t('未能启动 MCP OAuth 授权流程'))
        return
      }
      if (started.status === 'approved') {
        phaseRef.current = 'approved'
        setPhase('approved')
        onAuthorizedRef.current?.()
        return
      }
      deadline = Date.now() + MCP_OAUTH_LOOPBACK_TTL_MS
      phaseRef.current = 'pending'
      setPhase('pending')
      schedulePoll(started.sessionId)
    }).catch(err => {
      if (isStale()) return
      phaseRef.current = 'error'
      setPhase('error')
      setError(gatewayError(err))
    })

    return () => {
      disposed = true
      clearTimeout(pollTimerRef.current)
      cancelPending()
    }
  }, [accountId, serverName, attempt, cancelPending])

  const handleClose = () => {
    clearTimeout(pollTimerRef.current)
    cancelPending()
    onClose()
  }

  const safeAuthUrl = safeExternalUrl(authUrl)

  return (
    <Dialog
      open
      title={t('MCP OAuth 授权')}
      description={serverName}
      showDescription
      onOpenChange={open => { if (!open) handleClose() }}
    >
      <div className="grid gap-3 text-[13px] text-ink-secondary">
        {phase === 'starting' && (
          <p role="status" className="flex items-center gap-2 text-ink">
            <Loader2 className="size-4 animate-spin" />
            {t('正在发起 MCP OAuth 授权…')}
          </p>
        )}

        {phase === 'pending' && (
          <div className="grid gap-3">
            <p role="status" className="flex items-center gap-2 text-ink">
              <Loader2 className="size-4 animate-spin" />
              {t('正在等待浏览器授权完成…')}
            </p>
            {safeAuthUrl && (
              <div className="grid gap-1.5 rounded-xl border border-line bg-canvas p-3">
                <span className="text-xs text-ink-secondary">{t('如浏览器未自动打开，可手动访问以下授权地址：')}</span>
                <a
                  href={safeAuthUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 break-all text-accent-600 underline hover:text-accent-500"
                >
                  <ExternalLink className="size-3.5 shrink-0" />
                  {safeAuthUrl}
                </a>
              </div>
            )}
          </div>
        )}

        {error && <p role="alert" className="break-words text-status-error">{localizeText(error)}</p>}

        {phase === 'approved' && (
          <div className="grid gap-2">
            <p role="status" className="font-medium text-ink">{t('授权成功，MCP 服务已完成连接。')}</p>
            {tools.length > 0 ? (
              <ul className="max-h-60 divide-y divide-line overflow-auto rounded-lg border border-line">
                {tools.map((tool, index) => (
                  <li key={`${tool.name}:${index}`} className="px-3 py-2">
                    <p className="break-all font-mono text-[12px] text-ink">{tool.name}</p>
                    {tool.description && <p className="mt-0.5 break-words text-[11.5px] text-ink-secondary">{tool.description}</p>}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-ink-secondary">{t('服务暂未返回可用工具列表。')}</p>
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
