import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { safeExternalHttpUrl } from '@shared/hermesApiUrl'
import { ArrowLeft, ExternalLink } from 'lucide-react'
import type { HermesCronBlueprint, HermesCronBlueprintField, HermesRpcRequest } from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import { Select } from '@/components/ui/Select'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { localizeText, t } from '@/lib/i18n'
import { gatewayField } from './HermesGatewayFormDialog'

const WEEKDAY_DEFAULT_OPTIONS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
const WEEKDAY_LABELS: Record<string, string> = {
  mon: '周一',
  tue: '周二',
  wed: '周三',
  thu: '周四',
  fri: '周五',
  sat: '周六',
  sun: '周日'
}

export function safeBlueprintHttpUrl(raw: string | null | undefined): string | null {
  return safeExternalHttpUrl(raw?.trim()) ?? null
}

function extractBlueprintError(message: string, body?: string): string {
  const base = message?.trim() || t('无法完成自动化蓝图操作')
  if (!body) return base
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    const detail = [parsed.detail, parsed.message, parsed.error]
      .find((item): item is string => typeof item === 'string' && item.trim().length > 0)
    if (detail && !base.includes(detail.trim())) {
      return `${base}: ${detail.trim()}`
    }
  } catch {
    const trimmedBody = body.trim()
    if (trimmedBody && !base.includes(trimmedBody) && trimmedBody.length <= 240) {
      return `${base}: ${trimmedBody}`
    }
  }
  return base
}

async function blueprintRpc<T>(request: HermesRpcRequest): Promise<T> {
  const bridge = getBridge()?.hermes
  if (!bridge) throw new Error(t('Hermes 网关连接不可用'))
  const response = await bridge.rpc(request)
  if (!response?.ok) {
    throw new Error(extractBlueprintError(response?.message || t('无法连接 Hermes 网关'), response?.body))
  }
  return response.data as T
}

function initialValuesFor(blueprint: HermesCronBlueprint): Record<string, string> {
  const next: Record<string, string> = {}
  for (const field of blueprint.fields) {
    next[field.name] = field.default ?? ''
  }
  return next
}

function parseWeekdays(raw: string): string[] {
  return raw.split(',').map(part => part.trim()).filter(Boolean)
}

function weekdayLabel(value: string): string {
  const label = WEEKDAY_LABELS[value.toLowerCase()]
  return label ? t(label) : value
}

export function HermesCronBlueprintsDialog({
  accountId,
  onClose,
  onCreated
}: {
  accountId: string
  onClose: () => void
  onCreated: () => void
}) {
  const [blueprints, setBlueprints] = useState<HermesCronBlueprint[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [revision, setRevision] = useState(0)

  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('all')
  const [selected, setSelected] = useState<HermesCronBlueprint>()
  const [values, setValues] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const submittingRef = useRef(false)

  const retry = useCallback(() => {
    setRevision(value => value + 1)
  }, [])

  useEffect(() => {
    setCategory('all')
  }, [accountId])

  useEffect(() => {
    let disposed = false
    setLoading(true)
    setLoadError('')
    setSelected(undefined)
    setValues({})
    setSubmitError('')
    void blueprintRpc<unknown>({ accountId, op: 'listJobBlueprints' }).then(data => {
      if (!Array.isArray(data)) throw new Error(t('网关返回的蓝图列表格式无效'))
      if (!disposed) setBlueprints(data as HermesCronBlueprint[])
    }).catch(err => {
      if (!disposed) setLoadError(err instanceof Error ? localizeText(err.message) : t('读取自动化蓝图失败'))
    }).finally(() => {
      if (!disposed) setLoading(false)
    })
    return () => { disposed = true }
  }, [accountId, revision])

  const categories = useMemo(() => {
    const seen = new Set<string>()
    for (const bp of blueprints) {
      if (bp.category?.trim()) seen.add(bp.category.trim())
    }
    return [...seen]
  }, [blueprints])

  const activeCategory = category !== 'all' && categories.includes(category) ? category : 'all'

  const visibleBlueprints = useMemo(() => {
    const query = search.trim().toLowerCase()
    return blueprints.filter(bp => {
      if (activeCategory !== 'all' && (bp.category?.trim() ?? '') !== activeCategory) return false
      if (!query) return true
      const haystack = `${bp.title} ${bp.description} ${bp.category} ${bp.key} ${(bp.tags ?? []).join(' ')}`.toLowerCase()
      return haystack.includes(query)
    })
  }, [blueprints, activeCategory, search])

  const pickBlueprint = (bp: HermesCronBlueprint) => {
    setSelected(bp)
    setValues(initialValuesFor(bp))
    setSubmitError('')
  }

  const setFieldValue = (name: string, value: string) => {
    setValues(current => ({ ...current, [name]: value }))
  }

  const toggleWeekday = (field: HermesCronBlueprintField, day: string) => {
    const options = field.options.length > 0 ? field.options : [...WEEKDAY_DEFAULT_OPTIONS]
    const current = parseWeekdays(values[field.name] ?? '')
    const exists = current.includes(day)
    const nextList = exists
      ? current.filter(item => item !== day)
      : [...current, day].sort((a, b) => {
          const ia = options.indexOf(a)
          const ib = options.indexOf(b)
          if (ia === -1 && ib === -1) return a.localeCompare(b)
          if (ia === -1) return 1
          if (ib === -1) return -1
          return ia - ib
        })
    setFieldValue(field.name, nextList.join(','))
  }

  const submitBlueprint = async () => {
    if (!selected || submittingRef.current) return
    submittingRef.current = true
    setSubmitting(true)
    setSubmitError('')
    try {
      const payloadValues: Record<string, string> = {}
      for (const field of selected.fields) {
        const rawValue = values[field.name] ?? ''
        if (field.optional && rawValue === '') continue
        payloadValues[field.name] = rawValue
      }
      await blueprintRpc({
        accountId,
        op: 'instantiateJobBlueprint',
        blueprint: selected.key,
        values: payloadValues
      })
      onCreated()
    } catch (err) {
      setSubmitError(err instanceof Error ? localizeText(err.message) : t('创建蓝图定时任务失败'))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  const safeAppUrl = selected ? safeBlueprintHttpUrl(selected.appUrl) : null

  return (
    <Dialog
      open
      title={selected ? selected.title : t('自动化蓝图')}
      description={selected?.description}
      showDescription={Boolean(selected?.description)}
      headerStart={selected ? (
        <IconButton
          label={t('返回蓝图列表')}
          size="sm"
          disabled={submitting}
          onClick={() => {
            setSelected(undefined)
            setSubmitError('')
          }}
        >
          <ArrowLeft aria-hidden />
        </IconButton>
      ) : undefined}
      onOpenChange={open => {
        if (!open && !submittingRef.current) onClose()
      }}
    >
      {!selected ? (
        <div className="space-y-3 text-[12.5px]">
          <input
            type="search"
            aria-label={t('搜索自动化蓝图')}
            placeholder={t('搜索蓝图名称、描述或标签')}
            value={search}
            onChange={event => setSearch(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter') return
              if (event.nativeEvent?.isComposing || event.keyCode === 229) return
              event.preventDefault()
            }}
            className={gatewayField}
          />
          {categories.length > 0 && (
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('按分类筛选蓝图')}>
              <button
                type="button"
                aria-pressed={activeCategory === 'all'}
                onClick={() => setCategory('all')}
                className={cn(
                  'rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-colors',
                  activeCategory === 'all' ? 'bg-ink text-main' : 'bg-hover text-ink-secondary hover:text-ink'
                )}
              >
                {t('全部')}
              </button>
              {categories.map(item => (
                <button
                  type="button"
                  key={item}
                  aria-pressed={activeCategory === item}
                  onClick={() => setCategory(item)}
                  className={cn(
                    'rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-colors',
                    activeCategory === item ? 'bg-ink text-main' : 'bg-hover text-ink-secondary hover:text-ink'
                  )}
                >
                  {item}
                </button>
              ))}
            </div>
          )}
          {loading && <p role="status" className="text-[12px] text-ink-secondary">{t('正在读取自动化蓝图…')}</p>}
          {loadError && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-line px-3 py-2 text-[12px]">
              <p role="alert" className="min-w-0 flex-1 break-words text-status-error-ink">{localizeText(loadError)}</p>
              <Button size="sm" variant="ghost" onClick={retry}>{t('重试')}</Button>
            </div>
          )}
          {!loading && !loadError && blueprints.length === 0 && (
            <p className="py-4 text-center text-[12px] text-ink-muted">{t('暂无可用自动化蓝图')}</p>
          )}
          {!loading && !loadError && blueprints.length > 0 && visibleBlueprints.length === 0 && (
            <p className="py-4 text-center text-[12px] text-ink-muted">{t('没有匹配的自动化蓝图')}</p>
          )}
          {!loading && !loadError && visibleBlueprints.length > 0 && (
            <ul className="grid gap-2">
              {visibleBlueprints.map(bp => (
                <li key={bp.key}>
                  <button
                    type="button"
                    onClick={() => pickBlueprint(bp)}
                    className="w-full rounded-xl border border-line bg-surface px-3 py-2.5 text-left transition-colors hover:bg-hover"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[13px] font-medium text-ink">{bp.title}</span>
                      {bp.category && (
                        <span className="rounded bg-hover px-1.5 py-0.5 text-[10.5px] text-ink-secondary">
                          {bp.category}
                        </span>
                      )}
                      {bp.source === 'plugin' && bp.plugin && (
                        <span className="rounded bg-hover px-1.5 py-0.5 text-[10.5px] text-ink-muted">
                          {t('插件 · {plugin}', { plugin: bp.plugin })}
                        </span>
                      )}
                    </div>
                    {bp.description && (
                      <p className="mt-1 line-clamp-2 text-[12px] text-ink-secondary">{bp.description}</p>
                    )}
                    {bp.tags?.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {bp.tags.map(tag => (
                          <span key={tag} className="rounded bg-canvas px-1.5 py-0.5 text-[10.5px] text-ink-muted">
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <form
          className="grid gap-3 text-[12px] text-ink-secondary"
          onSubmit={event => {
            event.preventDefault()
            void submitBlueprint()
          }}
        >
          {selected.fields.map(field => {
            const value = values[field.name] ?? ''
            const weekdayOptions = field.options.length > 0 ? field.options : [...WEEKDAY_DEFAULT_OPTIONS]
            const selectedDays = parseWeekdays(value)
            return (
              <div key={field.name} className="grid gap-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-ink">{field.label}</span>
                  {field.optional && (
                    <span className="rounded bg-hover px-1.5 py-0.5 text-[10.5px] text-ink-muted">{t('可选')}</span>
                  )}
                  {field.default != null && field.default !== '' && (
                    <span className="text-[11px] text-ink-muted">{t('默认：{value}', { value: field.default })}</span>
                  )}
                </div>
                {field.help && <p className="text-[11px] text-ink-muted">{field.help}</p>}
                {field.type === 'enum' ? (
                  <Select
                    aria-label={field.label}
                    value={value}
                    onValueChange={next => setFieldValue(field.name, next)}
                    disabled={submitting}
                    options={[
                      ...(field.optional && !field.options.includes('') ? [{ value: '', label: t('未选择（可选）') }] : []),
                      ...field.options.map(option => ({ value: option, label: option }))
                    ]}
                  />
                ) : field.type === 'weekdays' ? (
                  <div className="grid gap-1.5">
                    <div className="flex flex-wrap gap-1.5" role="group" aria-label={field.label}>
                      {weekdayOptions.map(day => {
                        const active = selectedDays.includes(day)
                        return (
                          <button
                            type="button"
                            key={day}
                            aria-pressed={active}
                            disabled={submitting}
                            onClick={() => toggleWeekday(field, day)}
                            className={cn(
                              'rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-colors',
                              active
                                ? 'border-ink bg-ink text-main'
                                : 'border-line-strong bg-surface text-ink-secondary hover:text-ink'
                            )}
                          >
                            {weekdayLabel(day)}
                          </button>
                        )
                      })}
                    </div>
                    {!field.strict && (
                      <input
                        type="text"
                        aria-label={t('{label}自定义', { label: field.label })}
                        value={value}
                        onChange={event => setFieldValue(field.name, event.target.value)}
                        disabled={submitting}
                        placeholder={t('自定义工作日，逗号分隔（如 mon,wed,fri）')}
                        className={gatewayField}
                      />
                    )}
                  </div>
                ) : field.type === 'time' ? (
                  <input
                    type="text"
                    aria-label={field.label}
                    value={value}
                    onChange={event => setFieldValue(field.name, event.target.value)}
                    disabled={submitting}
                    placeholder={field.default || t('例如 09:00')}
                    className={gatewayField}
                  />
                ) : (
                  <input
                    type="text"
                    aria-label={field.label}
                    value={value}
                    onChange={event => setFieldValue(field.name, event.target.value)}
                    disabled={submitting}
                    placeholder={field.default ?? undefined}
                    className={gatewayField}
                  />
                )}
              </div>
            )
          })}

          {selected.command && (
            <div className="grid gap-1">
              <span className="font-medium text-ink">{t('命令预览')}</span>
              <pre className="select-all break-all whitespace-pre-wrap rounded-lg border border-line bg-sunken px-3 py-2 font-mono text-[11.5px] text-ink">
                {selected.command}
              </pre>
            </div>
          )}

          {safeAppUrl && (
            <div>
              <a
                href={safeAppUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 break-all text-[12px] text-accent-600 hover:underline"
              >
                {t('打开关联应用页面')} <ExternalLink aria-hidden className="size-3.5 shrink-0" />
              </a>
            </div>
          )}

          {submitError && (
            <p role="alert" className="break-words text-[12px] text-status-error-ink">
              {localizeText(submitError)}
            </p>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button size="sm" disabled={submitting} onClick={onClose}>{t('取消')}</Button>
            <Button size="sm" type="submit" variant="primary" disabled={submitting}>
              {submitting ? t('正在创建…') : t('创建定时任务')}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  )
}
