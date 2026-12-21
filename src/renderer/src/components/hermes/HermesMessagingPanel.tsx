import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  HermesChannelQrApplyResult,
  HermesChannelQrPlatform,
  HermesChannelQrStartResult,
  HermesChannelQrStatusResult,
  HermesMessagingChannelSaveResult,
  HermesMessagingChannelTestResult,
  HermesPairingItem
} from '@shared/ipc'
import type { HermesGatewayChannel } from '@shared/hermesSettings'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { Select } from '@/components/ui/Select'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { useMessagingChannels } from './useMessagingChannels'
import { GatewayFormDialog, gatewayField } from './HermesGatewayFormDialog'
import { safeExternalUrl } from './HermesProviderOAuthSection'
import { gatewayError, gatewayRpc, useSafeHermesLoginVersion, useScopedGatewayQuery } from './hermesGatewayData'

const channelStates: Record<string, string> = {
  disabled: '已关闭', not_configured: '未配置', pending_restart: '等待网关重载', gateway_stopped: '网关已停止',
  startup_failed: '网关启动失败', connected: '在线', running: '在线', connecting: '连接中', fatal: '连接异常'
}

function ChannelConfig({ accountId, channel, onClose, onSaved }: {
  accountId: string; channel: HermesGatewayChannel; onClose: () => void; onSaved: (result: HermesMessagingChannelSaveResult) => void
}) {
  const [values, setValues] = useState<Record<string, string>>({})
  const [cleared, setCleared] = useState<Record<string, boolean>>({})
  const clearEnv = Object.keys(cleared).filter(key => cleared[key])
  const env = Object.fromEntries(Object.entries(values).filter(([key, value]) => value.trim() && !cleared[key]))
  return (
    <GatewayFormDialog title={t('配置消息渠道')} scope={channel.name || channel.id} label={t('保存配置')} onClose={onClose}
      disabled={!Object.keys(env).length && !clearEnv.length}
      submit={async () => {
        const result = await gatewayRpc<HermesMessagingChannelSaveResult>({ accountId, op: 'saveMessagingChannelConfig', channel: channel.id, env, clearEnv })
        onSaved(result)
      }}>
      {channel.envKeys?.map(field => (
        <div key={field.key} className="grid gap-1.5">
          <label className="grid gap-1.5">
            <span>{field.label || field.key}{field.configured && <span className="ml-2 text-[11px] text-ink-muted">{t('已配置')}</span>}</span>
            <input type="password" value={values[field.key] ?? ''} disabled={cleared[field.key]} autoComplete="new-password"
              className={gatewayField} onChange={event => setValues(current => ({ ...current, [field.key]: event.target.value }))}
              placeholder={field.configured ? t('留空保留当前值') : undefined} />
          </label>
          {field.configured && <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={Boolean(cleared[field.key])} onChange={event => setCleared(current => ({ ...current, [field.key]: event.target.checked }))} />
            {t('清除 {name}', { name: field.label || field.key })}
          </label>}
        </div>
      ))}
    </GatewayFormDialog>
  )
}

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i
const QR_POLL_INTERVAL_MS = 2_000
const QR_STATUS_LABELS: Record<string, string> = {
  installing: '正在初始化桥接环境…',
  starting: '正在启动配对会话…',
  waiting: '等待扫码确认…',
  connected: '已连接 WhatsApp 账号',
  ready: '已就绪，请确认并保存配置',
  cancelled: '已取消',
  expired: '会话已过期',
  error: '引导出错'
}

function ChannelQrOnboardingDialog({
  accountId,
  platform,
  onClose,
  onApplied
}: {
  accountId: string
  platform: HermesChannelQrPlatform
  onClose: () => void
  onApplied: (result: HermesChannelQrApplyResult) => void
}) {
  const loginVersion = useSafeHermesLoginVersion(accountId)
  const [waMode, setWaMode] = useState<'bot' | 'self-chat'>('bot')
  const [waAllowedUsers, setWaAllowedUsers] = useState('')
  const [waResetSession, setWaResetSession] = useState(false)
  const [tgBotName, setTgBotName] = useState('Hermes Agent')
  const [tgAllowedIds, setTgAllowedIds] = useState('')
  const [session, setSession] = useState<HermesChannelQrStartResult>()
  const [busy, setBusy] = useState(false)
  const [applying, setApplying] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')

  const pairingId = session?.pairingId
  const status = session?.status ?? ''
  const isPollingStatus = Boolean(pairingId && ['installing', 'starting', 'waiting'].includes(status))

  const cancellingRef = useRef(false)
  const appliedRef = useRef(false)
  const unmountedRef = useRef(false)
  const cancelledPairingRef = useRef<string | undefined>(undefined)
  const activePairingRef = useRef<{ accountId: string; platform: HermesChannelQrPlatform; pairingId: string; loginVersion: number } | undefined>(undefined)
  activePairingRef.current = pairingId ? { accountId, platform, pairingId, loginVersion } : undefined

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      const active = activePairingRef.current
      if (
        active &&
        !appliedRef.current &&
        cancelledPairingRef.current !== active.pairingId &&
        hermesLoginVersion(active.accountId) === active.loginVersion
      ) {
        cancelledPairingRef.current = active.pairingId
        void gatewayRpc({
          accountId: active.accountId,
          op: 'cancelChannelQrOnboarding',
          platform: active.platform,
          pairingId: active.pairingId
        }).catch(() => undefined)
      }
    }
  }, [])

  useEffect(() => {
    setSession(undefined)
    setError('')
    setBusy(false)
    setApplying(false)
    setCancelling(false)
    cancellingRef.current = false
    appliedRef.current = false
  }, [accountId, platform, loginVersion])

  useEffect(() => {
    if (!isPollingStatus || !pairingId) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const versionAtStart = loginVersion

    const poll = async () => {
      try {
        const next = await gatewayRpc<HermesChannelQrStatusResult>({
          accountId,
          op: 'getChannelQrOnboardingStatus',
          platform,
          pairingId
        })
        if (disposed || hermesLoginVersion(accountId) !== versionAtStart) return
        setSession(cur => cur ? {
          ...cur,
          ...next,
          qrPayload: next.qrPayload ?? cur.qrPayload
        } : { ...next })
        if (platform === 'telegram' && next.ownerUserId) {
          setTgAllowedIds(cur => cur.trim() ? cur : next.ownerUserId!)
        }
        if (['installing', 'starting', 'waiting'].includes(next.status)) {
          timer = setTimeout(() => { void poll() }, QR_POLL_INTERVAL_MS)
        }
      } catch (err) {
        if (disposed || hermesLoginVersion(accountId) !== versionAtStart) return
        setError(gatewayError(err))
      }
    }

    timer = setTimeout(() => { void poll() }, QR_POLL_INTERVAL_MS)
    return () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [accountId, platform, pairingId, isPollingStatus, loginVersion])

  const startOnboarding = async () => {
    if (busy || applying || cancellingRef.current) return
    const versionAtStart = loginVersion
    setBusy(true)
    setError('')
    setCopied(false)
    try {
      const started = await gatewayRpc<HermesChannelQrStartResult>({
        accountId,
        op: 'startChannelQrOnboarding',
        platform,
        ...(platform === 'whatsapp'
          ? { mode: waMode, allowedUsers: waAllowedUsers.trim(), resetSession: waResetSession }
          : { botName: tgBotName.trim() || 'Hermes Agent' })
      })
      const versionChanged = hermesLoginVersion(accountId) !== versionAtStart
      if (unmountedRef.current || cancellingRef.current || versionChanged) {
        if (!versionChanged && started?.pairingId) {
          void gatewayRpc({
            accountId,
            op: 'cancelChannelQrOnboarding',
            platform,
            pairingId: started.pairingId
          }).catch(() => undefined)
        }
        return
      }
      appliedRef.current = false
      setSession(started)
    } catch (err) {
      if (!unmountedRef.current && hermesLoginVersion(accountId) === versionAtStart) setError(gatewayError(err))
    } finally {
      if (!unmountedRef.current && hermesLoginVersion(accountId) === versionAtStart) setBusy(false)
    }
  }

  const cancelOnboarding = async () => {
    if (applying || cancellingRef.current) return
    cancellingRef.current = true
    setCancelling(true)
    try {
      const active = activePairingRef.current
      if (active && !appliedRef.current && cancelledPairingRef.current !== active.pairingId) {
        cancelledPairingRef.current = active.pairingId
        await gatewayRpc({
          accountId: active.accountId,
          op: 'cancelChannelQrOnboarding',
          platform: active.platform,
          pairingId: active.pairingId
        }).catch(() => undefined)
      }
      activePairingRef.current = undefined
      onClose()
    } finally {
      if (!unmountedRef.current) {
        cancellingRef.current = false
        setCancelling(false)
      }
    }
  }

  const applyOnboarding = async () => {
    if (!pairingId || applying || cancellingRef.current) return
    const versionAtStart = loginVersion
    setApplying(true)
    setError('')
    try {
      const allowedUserIds = tgAllowedIds
        .split(/[\s,]+/)
        .map(v => v.trim())
        .filter(Boolean)
      const res = await gatewayRpc<HermesChannelQrApplyResult>({
        accountId,
        op: 'applyChannelQrOnboarding',
        platform,
        pairingId,
        ...(platform === 'whatsapp'
          ? { mode: waMode, allowedUsers: waAllowedUsers.trim() }
          : { allowedUserIds })
      })
      if (unmountedRef.current || hermesLoginVersion(accountId) !== versionAtStart) return
      appliedRef.current = true
      activePairingRef.current = undefined
      onApplied(res)
      onClose()
    } catch (err) {
      if (!unmountedRef.current && hermesLoginVersion(accountId) === versionAtStart) setError(gatewayError(err))
    } finally {
      if (!unmountedRef.current && hermesLoginVersion(accountId) === versionAtStart) setApplying(false)
    }
  }

  const canApply = Boolean(
    pairingId && ((platform === 'whatsapp' && status === 'connected') || (platform === 'telegram' && status === 'ready'))
  )
  const safeDeepLink = session?.deepLink ? safeExternalUrl(session.deepLink) : undefined
  const qrPayload = session?.qrPayload ?? ''
  const isDataImage = Boolean(qrPayload && SAFE_DATA_IMAGE_RE.test(qrPayload))

  return (
    <Dialog
      open
      title={platform === 'whatsapp' ? t('WhatsApp 扫码引导') : t('Telegram 扫码引导')}
      className="w-[min(92vw,540px)]"
      onOpenChange={open => { if (!open && !applying && !cancelling) void cancelOnboarding() }}
      footer={
        <>
          <Button size="sm" disabled={applying || cancelling} onClick={() => void cancelOnboarding()}>
            {cancelling ? t('正在取消…') : pairingId ? t('取消引导') : t('关闭')}
          </Button>
          {!pairingId ? (
            <Button size="sm" variant="primary" disabled={busy || cancelling} onClick={() => void startOnboarding()}>
              {busy ? t('启动中…') : t('开始扫码引导')}
            </Button>
          ) : canApply ? (
            <Button size="sm" variant="primary" disabled={applying || cancelling} onClick={() => void applyOnboarding()}>
              {applying ? t('正在保存…') : t('保存并启用')}
            </Button>
          ) : (
            <Button size="sm" variant="secondary" disabled={busy || applying || cancelling} onClick={() => void startOnboarding()}>
              {t('重新生成二维码')}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-3 text-[13px] text-ink-secondary">
        {!pairingId && platform === 'whatsapp' && (
          <div className="grid gap-2.5">
            <div className="grid gap-1">
              <span>{t('运行模式')}</span>
              <Select
                aria-label={t('WhatsApp 模式')}
                value={waMode}
                onValueChange={val => { if (val === 'bot' || val === 'self-chat') setWaMode(val) }}
                options={[
                  { value: 'bot', label: t('专用机器人模式 (bot)') },
                  { value: 'self-chat', label: t('个人自聊模式 (self-chat)') }
                ]}
              />
            </div>
            <label className="grid gap-1">
              <span>{t('允许用户（可选，逗号分隔号码）')}</span>
              <input
                className={gatewayField}
                value={waAllowedUsers}
                placeholder={t('留空可在连接后通过配对批准')}
                onChange={event => setWaAllowedUsers(event.target.value)}
              />
            </label>
            <label className="flex items-center gap-2 text-xs text-ink">
              <input
                type="checkbox"
                checked={waResetSession}
                onChange={event => setWaResetSession(event.target.checked)}
              />
              {t('重置已有 WhatsApp 会话并重新扫码')}
            </label>
          </div>
        )}

        {!pairingId && platform === 'telegram' && (
          <label className="grid gap-1">
            <span>{t('Bot 显示名称')}</span>
            <input
              className={gatewayField}
              value={tgBotName}
              placeholder="Hermes Agent"
              onChange={event => setTgBotName(event.target.value)}
            />
          </label>
        )}

        {session && (
          <div className="space-y-2.5 rounded-xl border border-line bg-canvas p-3 text-xs">
            <p role="status" className="font-medium text-ink">
              {t('状态：{status}', { status: QR_STATUS_LABELS[status] ? t(QR_STATUS_LABELS[status]) : status })}
            </p>
            {session.error && <p role="alert" className="text-status-error">{localizeText(session.error)}</p>}
            {session.expiresAt && <p className="text-[11px] text-ink-muted">{t('有效期至：{time}', { time: session.expiresAt })}</p>}

            {qrPayload && (
              <div className="space-y-2">
                {isDataImage ? (
                  <img src={qrPayload} alt={t('渠道配对二维码')} className="mx-auto size-48 rounded-lg border border-line bg-white p-2" />
                ) : (
                  <div className="space-y-1.5">
                    <p className="text-[11px] text-ink-muted">{t('二维码数据（请使用对应客户端或二维码工具扫码）：')}</p>
                    <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-line bg-sunken p-2 font-mono text-[11px] text-ink select-all">
                      {qrPayload}
                    </pre>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        void navigator.clipboard?.writeText(qrPayload).then(() => setCopied(true)).catch(() => undefined)
                      }}
                    >
                      {copied ? t('已复制二维码数据') : t('复制二维码数据')}
                    </Button>
                  </div>
                )}
              </div>
            )}

            {safeDeepLink && (
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={safeDeepLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs font-medium text-accent-600 underline hover:opacity-80"
                >
                  {t('打开 Telegram 配对链接')}
                </a>
                {session.suggestedUsername && (
                  <span className="text-[11px] text-ink-muted">{t('建议用户名：@{name}', { name: session.suggestedUsername })}</span>
                )}
              </div>
            )}

            {platform === 'whatsapp' && status === 'connected' && (
              <p className="text-emerald-700 dark:text-emerald-300">
                {t('已关联账号：{account}', { account: [session.accountName, session.accountPhone || session.accountId].filter(Boolean).join(' · ') || 'WhatsApp' })}
              </p>
            )}

            {platform === 'telegram' && status === 'ready' && (
              <label className="grid gap-1">
                <span>{t('允许的 Telegram 数字用户 ID（逗号分隔）')}</span>
                <input
                  aria-label={t('允许的 Telegram 用户 ID')}
                  className={gatewayField}
                  value={tgAllowedIds}
                  placeholder={t('例如 123456789')}
                  onChange={event => setTgAllowedIds(event.target.value)}
                />
              </label>
            )}
          </div>
        )}

        {error && <p role="alert" className="text-xs text-status-error">{localizeText(error)}</p>}
      </div>
    </Dialog>
  )
}

export function HermesMessagingPanel({ accountId }: { accountId: string }) {
  const channels = useMessagingChannels(accountId)
  const pairings = useScopedGatewayQuery(accountId, useCallback(() => gatewayRpc<HermesPairingItem[]>({ accountId, op: 'listPairings' }), [accountId]))
  const [testing, setTesting] = useState('')
  const [edit, setEdit] = useState<HermesGatewayChannel>()
  const [qrPlatform, setQrPlatform] = useState<HermesChannelQrPlatform>()
  const [decision, setDecision] = useState<{ item: HermesPairingItem; action: 'approve' | 'revoke' }>()
  const [notice, setNotice] = useState<{ tone: 'info' | 'warn' | 'error'; text: string }>()
  const testChannel = async (channel: HermesGatewayChannel) => {
    if (testing) return
    setTesting(channel.id)
    setNotice(undefined)
    try {
      const result = await gatewayRpc<HermesMessagingChannelTestResult>({ accountId, op: 'testMessagingChannel', channel: channel.id })
      const label = channel.name || channel.id
      if (result.ok && result.authPosture === 'deny_all') {
        setNotice({
          tone: 'warn',
          text: result.message
            ? t('{label} 已连接，但当前未授权任何用户（deny_all）：{message}', { label, message: localizeText(result.message) })
            : t('{label} 已连接，但当前未授权任何用户（deny_all），请配置允许用户列表或在下方批准配对请求。', { label })
        })
      } else if (result.ok) {
        setNotice({
          tone: 'info',
          text: result.message
            ? t('{label}：{message}', { label, message: localizeText(result.message) })
            : t('{label} 连接测试通过', { label })
        })
      } else {
        setNotice({
          tone: 'error',
          text: result.message
            ? t('{label}：{message}', { label, message: localizeText(result.message) })
            : t('{label} 连接测试失败，请核对渠道配置', { label })
        })
      }
    } catch (error) { setNotice({ tone: 'error', text: localizeText(gatewayError(error)) }) }
    finally { setTesting('') }
  }

  return (
    <div className="grid gap-4">
      <section className="card-surface overflow-hidden">
        <header className="flex items-center justify-between border-b-[0.5px] border-line px-4 py-2.5">
          <h2 className="text-[13px] font-semibold">{t('渠道连接')}</h2>
          <RefreshButton loading={channels.loading || Boolean(channels.saving?.size)} onClick={channels.refresh} />
        </header>
        {channels.error && <p role="alert" className="px-4 py-3 text-[13px] text-status-error">{localizeText(channels.error)}</p>}
        {notice && (
          <p
            role={notice.tone === 'info' ? 'status' : 'alert'}
            className={`px-4 py-3 text-[13px] ${
              notice.tone === 'error'
                ? 'text-status-error'
                : notice.tone === 'warn'
                  ? 'bg-amber-500/10 text-amber-800 dark:text-amber-200'
                  : 'text-ink-secondary'
            }`}
          >
            {localizeText(notice.text)}
          </p>
        )}
        {channels.data?.length === 0 && <p className="px-4 py-3 text-[13px] text-ink-secondary">{t('网关未返回消息渠道')}</p>}
        <ul className="divide-y-[0.5px] divide-line">
          {channels.data?.map(row => {
            const enabled = channels.saving?.get(row.id) ?? row.enabled
            const stateLabel = enabled === row.enabled
              ? (channelStates[row.state] ? t(channelStates[row.state]) : (enabled ? t('已开启') : t('已关闭')))
              : (enabled ? t('已开启') : t('已关闭'))
            return (
              <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                <div>
                  <p className="text-sm font-medium">{row.name || row.id}</p>
                  <p className="text-xs text-ink-secondary">{stateLabel}</p>
                  {channels.notices?.has(row.id) && (
                    <p role="alert" className="text-xs text-status-attention-ink">{localizeText(channels.notices.get(row.id) || '')}</p>
                  )}
                </div>
                {(row.canEdit || row.id === 'whatsapp' || row.id === 'telegram') && <div className="flex gap-1">
                  {(row.id === 'whatsapp' || row.id === 'telegram') && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={Boolean(testing)}
                      onClick={() => setQrPlatform(row.id as HermesChannelQrPlatform)}
                    >
                      {t('扫码引导')}
                    </Button>
                  )}
                  {row.canEdit && !!row.envKeys?.length && <Button size="sm" variant="ghost" disabled={Boolean(testing)} onClick={() => setEdit(row)}>{t('配置')}</Button>}
                  {row.canEdit && row.configured && <Button size="sm" variant="ghost" disabled={Boolean(testing)} onClick={() => void testChannel(row)}>
                    {testing === row.id ? t('测试中…') : t('连接测试')}
                  </Button>}
                  {row.canEdit && (row.configured || enabled) && <Button size="sm" disabled={channels.loading || channels.saving?.has(row.id)} onClick={() => { setNotice(undefined); channels.toggle(row) }}>
                    {enabled ? t('关闭渠道') : t('启用渠道')}
                  </Button>}
                </div>}
              </li>
            )
          })}
        </ul>
      </section>
      <section className="card-surface overflow-hidden">
        <header className="flex items-center justify-between border-b-[0.5px] border-line px-4 py-2.5">
          <h2 className="text-[13px] font-semibold">{t('消息配对')}</h2>
          <RefreshButton loading={pairings.loading} onClick={pairings.refresh} />
        </header>
        {pairings.error && <p role="alert" className="px-4 py-3 text-[13px] text-status-error">{localizeText(pairings.error)}</p>}
        {pairings.data?.length === 0 && <p className="px-4 py-3 text-[13px] text-ink-secondary">{t('暂无配对记录')}</p>}
        <ul className="divide-y-[0.5px] divide-line">
          {pairings.data?.map(item => {
            const pending = item.status === 'pending'
            const approved = item.status === 'approved'
            const action = pending ? 'approve' : 'revoke'
            const actionable = pending ? Boolean(item.requestId || item.code) : approved && Boolean(item.userId)
            return (
              <li key={JSON.stringify([item.platform, item.status, item.requestId || item.code || item.userId])}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                <div className="min-w-0">
                  <p className="break-words text-sm font-medium">{item.username || item.userId || item.platform}</p>
                  <p className="text-xs text-ink-secondary">{item.platform} · {pending ? t('待批准') : approved ? t('已配对') : item.status}</p>
                </div>
                {actionable && <Button size="sm" variant={pending ? 'secondary' : 'danger'} onClick={() => setDecision({ item, action })}>
                  {pending ? t('批准配对') : t('撤销配对')}
                </Button>}
              </li>
            )
          })}
        </ul>
      </section>
      {edit && (
        <ChannelConfig
          accountId={accountId}
          channel={edit}
          onSaved={result => {
            const label = edit.name || edit.id
            if (result.hotServed === true) {
              setNotice({
                tone: 'info',
                text: result.live?.detail
                  ? t('{label} 配置已保存并热加载生效（{detail}）。', { label, detail: result.live.detail })
                  : t('{label} 配置已保存并热加载生效。', { label })
              })
            } else if (result.hotServed === false) {
              setNotice({
                tone: 'warn',
                text: result.live?.detail
                  ? t('{label} 配置已保存，需要重启网关后生效：{detail}', { label, detail: result.live.detail })
                  : t('{label} 配置已保存，需要重启网关后生效。', { label })
              })
            }
            channels.refresh()
          }}
          onClose={() => setEdit(undefined)}
        />
      )}
      {qrPlatform && (
        <ChannelQrOnboardingDialog
          accountId={accountId}
          platform={qrPlatform}
          onClose={() => setQrPlatform(undefined)}
          onApplied={result => {
            const label = result.platform === 'whatsapp' ? 'WhatsApp' : 'Telegram'
            setNotice({
              tone: result.needsRestart ? 'warn' : 'info',
              text: result.needsRestart
                ? t('{label} 扫码配置已保存，请重启网关使其生效。', { label })
                : result.botUsername
                  ? t('{label} 扫码配置已保存（@{username}）。', { label, username: result.botUsername })
                  : t('{label} 扫码配置已保存。', { label })
            })
            channels.refresh()
          }}
        />
      )}
      {decision && <GatewayFormDialog title={decision.action === 'approve' ? t('批准消息配对') : t('撤销消息配对')}
        scope={decision.item.username || decision.item.userId || decision.item.platform} label={decision.action === 'approve' ? t('批准配对') : t('撤销配对')}
        danger={decision.action === 'revoke'} onClose={() => setDecision(undefined)} submit={async () => {
          const { item, action } = decision
          const result = await gatewayRpc<{ ok?: boolean }>({ accountId, op: 'decidePairing', action, platform: item.platform,
            ...(action === 'approve' ? { requestId: item.requestId, code: item.code } : { userId: item.userId }) })
          if (result.ok === false) throw new Error(t('网关未确认配对变更，请刷新后重试'))
          pairings.refresh()
        }}>
        <p>{decision.action === 'approve' ? t('此账号将可以向当前 Profile 发送消息。') : t('此账号将失去向当前 Profile 发送消息的权限。')}</p>
      </GatewayFormDialog>}
    </div>
  )
}
