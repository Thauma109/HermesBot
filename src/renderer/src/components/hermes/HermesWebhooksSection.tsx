import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import type {
  HermesRpcRequest,
  HermesWebhookCreateInput,
  HermesWebhookSubscription,
  HermesWebhooksView
} from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { Dialog } from '@/components/ui/Dialog'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { Select } from '@/components/ui/Select'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { gatewayField, gatewayTextarea } from './HermesGatewayFormDialog'
import { extractGatewayRpcError, gatewayError, gatewayRpc, useSafeHermesLoginVersion, useScopedGatewayQuery } from './hermesGatewayData'

const cardClass = 'min-w-0 overflow-hidden rounded-2xl border border-line bg-surface'
const WEBHOOK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/i
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const signatureOptions = [
  { value: 'generic', label: 'Generic (generic)' },
  { value: 'github', label: 'GitHub (github)' },
  { value: 'gitlab', label: 'GitLab (gitlab)' },
  { value: 'linear', label: 'Linear (linear)' }
] as const

type SignatureMode = (typeof signatureOptions)[number]['value']

interface EnableWebhooksResponse {
  ok?: boolean
  enabled?: boolean
  needsRestart?: boolean
  restartStarted?: boolean
  message?: string
}

interface CreateWebhookResponse {
  ok?: boolean
  name?: string
  secret?: string
  subscription?: HermesWebhookSubscription
  message?: string
}

export function parseWebhookListInput(raw: string): string[] {
  return raw.split(',').map(part => part.trim()).filter(Boolean)
}

export { extractGatewayRpcError }

async function webhookRpc<T>(request: HermesRpcRequest): Promise<T> {
  const bridge = getBridge()?.hermes
  if (!bridge) throw new Error(t('Hermes 网关连接不可用'))
  const response = await bridge.rpc(request)
  if (!response.ok) {
    throw new Error(extractGatewayRpcError(response.message, response.body))
  }
  return response.data as T
}

function CreateWebhookDialog({
  accountId,
  onClose,
  onCreated
}: {
  accountId: string
  onClose: () => void
  onCreated: (created: { name: string; secret?: string; accountId: string }) => void
}) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [eventsText, setEventsText] = useState('')
  const [deliver, setDeliver] = useState('log')
  const [deliverOnly, setDeliverOnly] = useState(false)
  const [deliverChatId, setDeliverChatId] = useState('')
  const [signature, setSignature] = useState<SignatureMode>('generic')
  const [prompt, setPrompt] = useState('')
  const [script, setScript] = useState('')
  const [skillsText, setSkillsText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const mountedRef = useRef(true)
  const accountRef = useRef(accountId)
  accountRef.current = accountId

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const submit = async () => {
    if (inFlight.current) return
    const trimmedName = name.trim()
    if (!trimmedName || PROTOTYPE_KEYS.has(trimmedName) || !WEBHOOK_NAME_RE.test(trimmedName)) {
      setError(t('Webhook 名称仅支持字母、数字、连字符 (-) 和下划线 (_)，且须以字母或数字开头。'))
      return
    }
    const targetAccount = accountId
    const versionAtStart = hermesLoginVersion(targetAccount)
    inFlight.current = true
    setSubmitting(true)
    setError('')
    try {
      const events = parseWebhookListInput(eventsText)
      const skills = parseWebhookListInput(skillsText)
      const payload: HermesWebhookCreateInput = {
        name: trimmedName,
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(events.length > 0 ? { events } : {}),
        ...(deliver.trim() ? { deliver: deliver.trim() } : {}),
        deliverOnly,
        ...(deliverChatId.trim() ? { deliverChatId: deliverChatId.trim() } : {}),
        signature,
        ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
        ...(script.trim() ? { script: script.trim() } : {}),
        ...(skills.length > 0 ? { skills } : {})
      }
      const reply = await webhookRpc<CreateWebhookResponse>({
        accountId: targetAccount,
        op: 'createWebhook',
        webhook: payload
      })
      if (!mountedRef.current || accountRef.current !== targetAccount || hermesLoginVersion(targetAccount) !== versionAtStart) return
      const secret = typeof reply?.secret === 'string' && reply.secret.trim() ? reply.secret : undefined
      onCreated({ name: reply?.subscription?.name || reply?.name || trimmedName, secret, accountId: targetAccount })
    } catch (err) {
      if (mountedRef.current && accountRef.current === targetAccount && hermesLoginVersion(targetAccount) === versionAtStart) {
        setError(gatewayError(err))
      }
    } finally {
      inFlight.current = false
      if (mountedRef.current) setSubmitting(false)
    }
  }

  return (
    <Dialog
      open
      title={t('新增 Webhook 订阅')}
      description={t('配置 Webhook 回调路由与签名验证模式。创建后网关可能返回一次性密钥。')}
      className="w-[min(94vw,580px)]"
      onOpenChange={open => {
        if (!open && !inFlight.current) onClose()
      }}
    >
      <form
        className="grid gap-3 text-[12.5px] text-ink-secondary"
        onSubmit={event => {
          event.preventDefault()
          void submit()
        }}
      >
        <fieldset disabled={submitting} className="grid min-w-0 gap-3">
          <label className="grid gap-1">
            <span className="font-medium text-ink">{t('订阅名称 *')}</span>
            <input
              type="text"
              aria-label={t('订阅名称')}
              value={name}
              onChange={event => setName(event.target.value)}
              placeholder={t('例如 github-deploy')}
              className={gatewayField}
            />
            <span className="text-[11px] text-ink-muted">{t('仅支持小写字母、数字、连字符 (-) 和下划线 (_)。')}</span>
          </label>

          <label className="grid gap-1">
            <span className="font-medium text-ink">{t('描述')}</span>
            <input
              type="text"
              aria-label={t('描述')}
              value={description}
              onChange={event => setDescription(event.target.value)}
              placeholder={t('例如 接收 GitHub 发布事件通知')}
              className={gatewayField}
            />
          </label>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1">
              <span className="font-medium text-ink">{t('事件过滤（逗号分隔）')}</span>
              <input
                type="text"
                aria-label={t('事件过滤')}
                value={eventsText}
                onChange={event => setEventsText(event.target.value)}
                placeholder={t('例如 push, release.published')}
                className={gatewayField}
              />
            </label>

            <div className="grid gap-1">
              <span className="font-medium text-ink">{t('签名验证模式')}</span>
              <Select
                aria-label={t('签名验证模式')}
                size="sm"
                options={signatureOptions}
                value={signature}
                disabled={submitting}
                onValueChange={setSignature}
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1">
              <span className="font-medium text-ink">{t('投递目标 (deliver)')}</span>
              <input
                type="text"
                aria-label={t('投递目标')}
                value={deliver}
                onChange={event => setDeliver(event.target.value)}
                placeholder={t('log 或消息渠道（如 telegram）')}
                className={gatewayField}
              />
            </label>

            <label className="grid gap-1">
              <span className="font-medium text-ink">{t('投递 Chat ID')}</span>
              <input
                type="text"
                aria-label={t('投递 Chat ID')}
                value={deliverChatId}
                onChange={event => setDeliverChatId(event.target.value)}
                placeholder={t('可选，指定群组或会话 ID')}
                className={gatewayField}
              />
            </label>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-ink">
            <input
              type="checkbox"
              aria-label={t('仅投递')}
              checked={deliverOnly}
              onChange={event => setDeliverOnly(event.target.checked)}
              className="size-4 accent-accent-600"
            />
            <span>{t('仅投递消息（deliverOnly）')}</span>
          </label>

          <label className="grid gap-1">
            <span className="font-medium text-ink">{t('提示词模板 (prompt)')}</span>
            <textarea
              aria-label={t('提示词模板')}
              value={prompt}
              onChange={event => setPrompt(event.target.value)}
              rows={2}
              placeholder={t('可选：收到回调时交给 Agent 处理的指令')}
              className={gatewayTextarea}
            />
          </label>

          <label className="grid gap-1">
            <span className="font-medium text-ink">{t('前置脚本 (script)')}</span>
            <textarea
              aria-label={t('前置脚本')}
              value={script}
              onChange={event => setScript(event.target.value)}
              rows={2}
              placeholder={t('可选：触发时执行的命令或脚本')}
              className={gatewayTextarea}
            />
          </label>

          <label className="grid gap-1">
            <span className="font-medium text-ink">{t('关联 Skills（逗号分隔）')}</span>
            <input
              type="text"
              aria-label={t('关联 Skills')}
              value={skillsText}
              onChange={event => setSkillsText(event.target.value)}
              placeholder={t('例如 deploy-helper, notify')}
              className={gatewayField}
            />
          </label>
        </fieldset>

        {error && <p role="alert" className="break-words text-xs text-status-error">{localizeText(error)}</p>}

        <div className="flex justify-end gap-2 pt-1">
          <Button size="sm" disabled={submitting} onClick={onClose}>{t('取消')}</Button>
          <Button size="sm" type="submit" variant="primary" disabled={submitting || !name.trim()}>
            {submitting ? t('正在创建…') : t('创建订阅')}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

export function HermesWebhooksSection({ accountId }: { accountId: string }) {
  const loginVersion = useSafeHermesLoginVersion(accountId)
  const read = useCallback(() => gatewayRpc<HermesWebhooksView>({ accountId, op: 'listWebhooks' }), [accountId])
  const { data, loading, error, refresh } = useScopedGatewayQuery(accountId, read)

  const [enabling, setEnabling] = useState(false)
  const [enableNotice, setEnableNotice] = useState('')
  const [actionError, setActionError] = useState('')
  const [togglingName, setTogglingName] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<string>()
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [oneTimeSecret, setOneTimeSecret] = useState<{ name: string; secret: string }>()
  const [secretCopied, setSecretCopied] = useState(false)
  const [secretCopyError, setSecretCopyError] = useState('')

  const mountedRef = useRef(true)
  const enablingRef = useRef(false)
  const togglingRef = useRef(false)
  const deletingRef = useRef(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const accountRef = useRef(accountId)
  accountRef.current = accountId
  const loginVersionRef = useRef(loginVersion)
  loginVersionRef.current = loginVersion

  const isSameLogin = (targetAccount: string, versionAtStart: number) =>
    mountedRef.current &&
    accountRef.current === targetAccount &&
    loginVersionRef.current === versionAtStart &&
    hermesLoginVersion(targetAccount) === versionAtStart

  useEffect(() => {
    setEnabling(false)
    setEnableNotice('')
    setActionError('')
    setTogglingName('')
    setCreateOpen(false)
    setDeleteTarget(undefined)
    setDeleting(false)
    setDeleteError('')
    setOneTimeSecret(undefined)
    setSecretCopied(false)
    setSecretCopyError('')
    enablingRef.current = false
    togglingRef.current = false
    deletingRef.current = false
    if (copyTimerRef.current !== undefined) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = undefined
    }
  }, [accountId, loginVersion])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = undefined
      }
    }
  }, [])

  const copySecret = async (secret: string) => {
    const targetAccount = accountId
    const versionAtStart = loginVersion
    setSecretCopyError('')
    try {
      await navigator.clipboard.writeText(secret)
      if (!isSameLogin(targetAccount, versionAtStart)) return
      setSecretCopied(true)
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = undefined
        if (isSameLogin(targetAccount, versionAtStart)) setSecretCopied(false)
      }, 1600)
    } catch {
      if (isSameLogin(targetAccount, versionAtStart)) {
        setSecretCopyError(t('无法复制密钥，请手动选中复制。'))
      }
    }
  }

  const enablePlatform = async () => {
    if (enablingRef.current) return
    const targetAccount = accountId
    const versionAtStart = loginVersion
    enablingRef.current = true
    setEnabling(true)
    setActionError('')
    setEnableNotice('')
    try {
      const reply = await webhookRpc<EnableWebhooksResponse>({ accountId: targetAccount, op: 'enableWebhooks' })
      if (!isSameLogin(targetAccount, versionAtStart)) return
      if (reply?.ok === false || reply?.enabled === false) throw new Error(reply.message ? localizeText(reply.message) : t('网关未能启用 Webhook 平台'))
      if (reply?.restartStarted) {
        setEnableNotice(reply.message ? localizeText(reply.message) : t('Webhook 平台已启用，网关已重新启动生效。'))
      } else if (reply?.needsRestart) {
        setEnableNotice(
          reply?.message
            ? t('{message}（需要重启网关才能生效）', { message: localizeText(reply.message) })
            : t('Webhook 平台已启用，需要重启网关（needsRestart）后生效。')
        )
      } else {
        setEnableNotice(reply?.message ? localizeText(reply.message) : t('Webhook 平台已启用。'))
      }
      refresh()
    } catch (err) {
      if (isSameLogin(targetAccount, versionAtStart)) setActionError(gatewayError(err))
    } finally {
      if (isSameLogin(targetAccount, versionAtStart)) {
        enablingRef.current = false
        setEnabling(false)
      }
    }
  }

  const toggleEnabled = async (name: string, enabled: boolean) => {
    if (togglingRef.current) return
    const targetAccount = accountId
    const versionAtStart = loginVersion
    togglingRef.current = true
    setTogglingName(name)
    setActionError('')
    try {
      await webhookRpc({ accountId: targetAccount, op: 'toggleWebhookEnabled', name, enabled })
      if (!isSameLogin(targetAccount, versionAtStart)) return
      refresh()
    } catch (err) {
      if (isSameLogin(targetAccount, versionAtStart)) setActionError(gatewayError(err))
    } finally {
      if (isSameLogin(targetAccount, versionAtStart)) {
        togglingRef.current = false
        setTogglingName('')
      }
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget || deletingRef.current) return
    const targetAccount = accountId
    const versionAtStart = loginVersion
    deletingRef.current = true
    setDeleting(true)
    setDeleteError('')
    try {
      await webhookRpc({ accountId: targetAccount, op: 'deleteWebhook', name: deleteTarget })
      if (!isSameLogin(targetAccount, versionAtStart)) return
      setDeleteTarget(undefined)
      refresh()
    } catch (err) {
      if (isSameLogin(targetAccount, versionAtStart)) setDeleteError(gatewayError(err))
    } finally {
      if (isSameLogin(targetAccount, versionAtStart)) {
        deletingRef.current = false
        setDeleting(false)
      }
    }
  }

  const subscriptions = data?.subscriptions ?? []

  return (
    <section className={cardClass} aria-label={t('Webhook 订阅')}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-ink">Webhooks</h2>
          {data?.enabled && data.baseUrl && (
            <p className="mt-0.5 truncate font-mono text-[11.5px] text-ink-secondary" title={data.baseUrl}>
              {data.baseUrl}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <RefreshButton loading={loading} onClick={() => { setActionError(''); refresh() }} />
          {data?.enabled && (
            <Button size="sm" variant="primary" disabled={loading} onClick={() => setCreateOpen(true)}>
              <Plus />{t('新增订阅')}
            </Button>
          )}
        </div>
      </header>

      {oneTimeSecret && (
        <div role="status" className="border-b border-line bg-accent-50/50 px-4 py-3 text-xs">
          <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
            <div className="min-w-[200px] flex-1 basis-52 space-y-1">
              <p className="font-semibold text-ink">{t('仅此次展示一次 Webhook 密钥（{name}）', { name: oneTimeSecret.name })}</p>
              <p className="text-ink-secondary">{t('请立即复制并妥善保存。关闭提示或切换账号后，此密钥将被清除且不可再次查看。')}</p>
              <pre className="overflow-x-auto rounded-lg border border-line bg-sunken px-2.5 py-1.5 font-mono text-[11.5px] text-ink select-all">
                {oneTimeSecret.secret}
              </pre>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button size="sm" variant="secondary" onClick={() => void copySecret(oneTimeSecret.secret)}>
                {secretCopied ? t('已复制') : t('复制密钥')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setOneTimeSecret(undefined)
                  setSecretCopied(false)
                  setSecretCopyError('')
                }}
              >
                {t('Close')}
              </Button>
            </div>
          </div>
          {secretCopyError && <p role="alert" className="mt-1 text-status-error">{secretCopyError}</p>}
        </div>
      )}

      {enableNotice && (
        <p role="status" className="border-b border-line bg-canvas px-4 py-2.5 text-xs text-ink-secondary">
          {enableNotice}
        </p>
      )}
      {(error || actionError) && (
        <p role="alert" className="px-4 py-3 text-xs text-status-error">
          {localizeText(actionError || error || '')}
        </p>
      )}
      {loading && !data && (
        <p role="status" className="px-4 py-3 text-xs text-ink-secondary">{t('正在读取 Webhook 配置…')}</p>
      )}

      {data && !data.enabled && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-4 text-xs">
          <div className="min-w-[200px] flex-1 basis-52 space-y-1">
            <p className="font-medium text-ink">{t('Webhook 平台尚未启用')}</p>
            <p className="text-ink-secondary">{t('启用后可为 GitHub、GitLab、Linear 或通用 HTTP 服务创建回调订阅。')}</p>
          </div>
          <Button size="sm" variant="primary" className="shrink-0" disabled={enabling} onClick={() => void enablePlatform()}>
            {enabling ? t('正在启用…') : t('启用 Webhook 平台')}
          </Button>
        </div>
      )}

      {data?.enabled && subscriptions.length === 0 && (
        <p className="px-4 py-4 text-xs text-ink-secondary">{t('暂无 Webhook 订阅。点击右上角「新增订阅」创建。')}</p>
      )}

      {data?.enabled && subscriptions.length > 0 && (
        <ul className="divide-y divide-line">
          {subscriptions.map(sub => (
            <li key={sub.name} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 px-4 py-3">
              <div className="min-w-[200px] flex-1 basis-52 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[13px] font-medium text-ink">{sub.name}</span>
                  <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary">
                    {sub.signature || 'generic'}
                  </span>
                  {sub.secretSet && (
                    <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-muted">{t('已配置密钥')}</span>
                  )}
                </div>
                {sub.description && <p className="text-xs text-ink-secondary">{sub.description}</p>}
                <p className="break-all font-mono text-[11.5px] text-ink-secondary">{sub.url}</p>
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-ink-muted">
                  <span>{t('事件：{events}', { events: sub.events.length > 0 ? sub.events.join(', ') : t('全部') })}</span>
                  <span>{t('投递：{deliver}', { deliver: sub.deliver || t('默认') })}{sub.deliverOnly ? t('（仅投递）') : ''}</span>
                  {sub.skills.length > 0 && <span>{t('Skills：{skills}', { skills: sub.skills.join(', ') })}</span>}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <label className="flex items-center gap-1.5 whitespace-nowrap text-xs text-ink-secondary">
                  <span>{sub.enabled ? t('已启用') : t('已停用')}</span>
                  <SwitchPill
                    size="sm"
                    aria-label={sub.enabled ? t('停用 {name}', { name: sub.name }) : t('启用 {name}', { name: sub.name })}
                    checked={sub.enabled}
                    disabled={Boolean(togglingName)}
                    onCheckedChange={next => void toggleEnabled(sub.name, next)}
                  />
                </label>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={togglingName === sub.name || deleting}
                  onClick={() => {
                    setDeleteError('')
                    setDeleteTarget(sub.name)
                  }}
                >
                  <Trash2 aria-hidden />{t('删除')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {createOpen && (
        <CreateWebhookDialog
          accountId={accountId}
          onClose={() => setCreateOpen(false)}
          onCreated={created => {
            if (!isSameLogin(created.accountId, loginVersion)) return
            setCreateOpen(false)
            if (created.secret) {
              setSecretCopied(false)
              setSecretCopyError('')
              setOneTimeSecret({ name: created.name, secret: created.secret })
            }
            refresh()
          }}
        />
      )}

      {deleteTarget && (
        <Dialog
          open
          title={t('删除 Webhook 订阅')}
          onOpenChange={open => {
            if (!open && !deletingRef.current) setDeleteTarget(undefined)
          }}
          footer={
            <>
              <Button size="sm" disabled={deleting} onClick={() => setDeleteTarget(undefined)}>{t('取消')}</Button>
              <Button size="sm" variant="danger" disabled={deleting} onClick={() => void confirmDelete()}>
                {deleting ? t('正在删除…') : t('确认删除')}
              </Button>
            </>
          }
        >
          <p className={cn('text-sm text-ink-secondary')}>
            {t('确认删除订阅')} <span className="font-mono text-ink">{deleteTarget}</span>{t('？删除后对应回调 URL 将立即失效。')}
          </p>
          {deleteError && <p role="alert" className="mt-3 text-xs text-status-error">{localizeText(deleteError)}</p>}
        </Dialog>
      )}
    </section>
  )
}
