import { useCallback, useEffect, useRef, useState } from 'react'
import type { HermesGatewayMcp } from '@shared/hermesSettings'
import { Button } from '@/components/ui/Button'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { HermesMcpOAuthDialog } from './HermesMcpOAuthDialog'
import { gatewayRpc, useSafeHermesLoginVersion, useScopedGatewayQuery } from './hermesGatewayData'

export function isMcpServerOAuthEligible(server: HermesGatewayMcp): boolean {
  return server.auth === 'oauth' && Boolean(server.url?.trim()) && !server.command && !server.plugin
}

export function HermesMcpOAuthSection({
  accountId,
  onAuthorized,
  refreshKey
}: {
  accountId: string
  onAuthorized?: () => void
  refreshKey?: number
}) {
  const loginVersion = useSafeHermesLoginVersion(accountId)
  const servers = useScopedGatewayQuery(
    accountId,
    useCallback(() => gatewayRpc<HermesGatewayMcp[]>({ accountId, op: 'mcpServers' }), [accountId])
  )
  const [activeServer, setActiveServer] = useState<string>()
  const [notice, setNotice] = useState('')
  const lastRefreshKey = useRef(refreshKey)

  useEffect(() => {
    setActiveServer(undefined)
    setNotice('')
  }, [accountId, loginVersion])

  useEffect(() => {
    if (refreshKey !== lastRefreshKey.current) {
      lastRefreshKey.current = refreshKey
      servers.refresh()
    }
  }, [refreshKey, servers.refresh])

  const oauthServers = (servers.data ?? []).filter(isMcpServerOAuthEligible)

  return (
    <section className="card-surface overflow-hidden">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold text-ink">{t('MCP OAuth 授权')}</h2>
          <p className="text-[11.5px] text-ink-secondary">{t('为使用 OAuth 认证的远程 HTTP MCP 服务完成浏览器授权。')}</p>
        </div>
        <RefreshButton loading={servers.loading} onClick={() => { setNotice(''); servers.refresh() }} />
      </header>
      {notice && <p role="status" className="border-b border-line px-4 py-2 text-xs text-ink-secondary">{localizeText(notice)}</p>}
      {servers.error && <p role="alert" className="px-4 py-3 text-[13px] text-status-error">{localizeText(servers.error)}</p>}
      {servers.data && !servers.error && oauthServers.length === 0 && (
        <p className="px-4 py-3 text-[13px] text-ink-secondary">{t('当前没有需要 OAuth 授权的 HTTP MCP 服务。')}</p>
      )}
      {oauthServers.length > 0 && (
        <ul className="divide-y divide-line">
          {oauthServers.map(server => (
            <li key={server.name} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3">
              <div className="min-w-[200px] flex-1 basis-52">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-words text-[13px] font-medium text-ink">{server.name}</span>
                  <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                    {server.enabled ? t('已启用') : t('已停用')}
                  </span>
                </div>
                {server.url && <p className="mt-0.5 break-all font-mono text-xs text-ink-secondary">{server.url}</p>}
              </div>
              <Button size="sm" variant="primary" className="shrink-0" onClick={() => setActiveServer(server.name)}>
                {t('OAuth 授权')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {activeServer && (
        <HermesMcpOAuthDialog
          key={`${accountId}:${loginVersion}:${activeServer}`}
          accountId={accountId}
          serverName={activeServer}
          onClose={() => setActiveServer(undefined)}
          onAuthorized={() => {
            if (hermesLoginVersion(accountId) !== loginVersion) return
            setNotice(t('{server} 已完成 OAuth 授权。', { server: activeServer }))
            servers.refresh()
            onAuthorized?.()
          }}
        />
      )}
    </section>
  )
}
